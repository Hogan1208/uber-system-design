'use strict';
/*
 * Matching / dispatch.
 *
 * Ride requests arrive on the `ride-requests` topic, keyed by pickup cell, so each matcher shard owns a set of
 * partitions = a set of geographic areas (Uber did this with Ringpop: consistent hashing of cells over dispatch
 * nodes). For each request a shard:
 *   1. searches the geo index (k-ring) for idle, fresh drivers,
 *   2. ranks the closest few by road ETA (ETA service, with a timeout budget and a straight-line fallback),
 *   3. RESERVES the best driver with compare-and-set (idle → offered, version check) — no double dispatch,
 *   4. sends an offer with a timeout; on decline/timeout it releases the driver and tries the next one,
 *   5. on accept, atomically assigns: trip MATCHING → DRIVER_ASSIGNED (trip version) + driver offered → enroute.
 *
 * Batched mode collects requests for a window (e.g. 2 s) and solves a min-cost assignment (Hungarian algorithm)
 * over all requests × drivers in the batch — lower average pickup ETA for slightly higher match latency.
 *
 * Chaos: killing a shard stops its consumer; its partitions lag until the group's session timeout triggers a
 * rebalance, then a surviving shard re-reads the uncommitted requests (at-least-once) and takes the trips over.
 * Offers that the dead shard had sent are orphaned; the driver's reservation is a lease that expires on its own.
 */
const { EventEmitter } = require('node:events');
const { newId, sleep, HttpError } = require('../lib/util');
const { EtaService } = require('./eta');

class MatchingService {
  constructor({ metrics, net, bus, location, geo, eta, trips, tracer, config }) {
    Object.assign(this, { metrics, net, bus, location, geo, eta, trips, tracer, config });
    this.events = new EventEmitter(); // the "push channel" to driver apps (offers)
    this.events.setMaxListeners(100);
    this.offers = new Map();
    this.offerByDriver = new Map();
    this.shards = [];
    const n = config.matcherShards || 4;
    for (let i = 0; i < n; i++) this.shards.push({ id: 'shard-' + i, alive: true, batch: [], active: 0, matched: 0, killedAt: 0 });
    this.group = bus.subscribe('ride-requests', 'dispatch', {
      members: this.shards.map((s) => s.id),
      handler: (msg, member) => this.handle(msg, member),
      maxInflight: 256,
      sessionTimeoutMs: config.failoverMs || 5000,
    });
    this.batchTimer = null;
    this.scheduleBatch();
    metrics.gauge('matching.pending_offers', () => this.pendingOffers());
    metrics.gauge('matching.active', () => this.shards.reduce((a, s) => a + s.active, 0));
  }

  shard(id) {
    return this.shards.find((s) => s.id === id);
  }
  pendingOffers() {
    let n = 0;
    for (const o of this.offers.values()) if (o.status === 'pending') n++;
    return n;
  }

  /** Bus handler for one ride request. Resolves when the trip is assigned / given up / taken elsewhere. */
  async handle(msg, shardId) {
    const shard = this.shard(shardId);
    const { tripId } = msg.value;
    const trip = this.trips.get(tripId);
    if (!trip || !shard || !shard.alive) return;
    const lag = Date.now() - msg.ts;
    this.metrics.hist('match.queue_wait_ms').record(lag);
    this.tracer.add(tripId, 'matching', `consumed by ${shardId}`, `partition ${msg.partition} offset ${msg.offset}, waited ${lag}ms in queue`);
    if (trip.state === 'MATCHING') {
      const owner = trip.matchingBy && this.shard(trip.matchingBy);
      if (owner && owner.alive && owner.id !== shardId) return; // another live shard is on it (duplicate delivery)
      this.metrics.mark('match.takeovers');
      this.tracer.add(tripId, 'matching', '⟳ takeover after failover', `previous owner ${trip.matchingBy || '?'} is dead; ${shardId} resumes`);
      trip.matchingBy = shardId;
    } else if (trip.state === 'REQUESTED') {
      if (Date.now() - trip.createdAt > (this.config.matchTimeoutMs || 30000)) {
        // Load shedding: the rider has long given up — don't burn matcher capacity on a request that rotted in the queue.
        try {
          this.trips.transition(tripId, 'NO_DRIVERS', { actor: 'matching', detail: `expired in queue after ${lag}ms (shed)` });
        } catch (e) {}
        this.metrics.mark('match.shed_expired');
        return;
      }
      try {
        this.trips.transition(tripId, 'MATCHING', { actor: 'matching', detail: shardId, patch: { matchingBy: shardId } });
      } catch (e) {
        return;
      }
    } else {
      this.metrics.mark('match.duplicate_skipped'); // idempotent consumer: already handled
      return;
    }
    shard.active++;
    try {
      await this.matchLoop(shard, tripId);
    } finally {
      shard.active--;
    }
  }

  async matchLoop(shard, tripId) {
    const excluded = new Set();
    const deadline = (this.trips.get(tripId) || { createdAt: Date.now() }).createdAt + (this.config.matchTimeoutMs || 30000); // absolute, from request time
    for (let attempt = 1; ; attempt++) {
      if (!shard.alive) return this.zombie(tripId, shard);
      const trip = this.trips.get(tripId);
      if (!trip || trip.state !== 'MATCHING' || trip.matchingBy !== shard.id) return;
      const batch = !!this.config.batchMatching;
      let choice = null;
      try {
        choice = batch ? await this.batchPick(shard, trip, excluded) : await this.greedyPick(trip, excluded);
      } catch (e) {
        this.tracer.add(tripId, 'matching', 'candidate search failed', e.message);
      }
      if (!shard.alive) return this.zombie(tripId, shard);
      if (!choice) {
        if (Date.now() > deadline) {
          try {
            this.trips.transition(tripId, 'NO_DRIVERS', { actor: 'matching', detail: `gave up after ${attempt} attempts` });
          } catch (e) {}
          this.metrics.mark('match.no_drivers');
          return;
        }
        this.metrics.mark('match.retry_no_candidates');
        await sleep(1500);
        continue;
      }
      const outcome = await this.offer(shard, trip, choice, batch ? 'batch' : 'greedy');
      if (outcome === 'accepted' || outcome === 'orphaned' || outcome === 'cancelled') return;
      excluded.add(choice.driverId);
    }
  }
  zombie(tripId, shard) {
    // The shard "crashed": stop working; the message stays uncommitted and is redelivered after failover.
    this.tracer.add(tripId, 'matching', `✕ ${shard.id} crashed mid-match`, 'request will be redelivered after the consumer-group session timeout');
  }

  /** Geo search → ETA rank. Returns {driverId, version, etaSec} or null. */
  async greedyPick(trip, excluded) {
    const cands = await this.candidates(trip, excluded, this.config.etaCandidates || 6);
    if (!cands.length) return null;
    const t0 = performance.now();
    const etas = await Promise.all(cands.map((c) => this.etaFor(c.driver, trip.pickup)));
    let best = 0;
    for (let i = 1; i < etas.length; i++) if (etas[i].seconds < etas[best].seconds) best = i;
    const fallbacks = etas.filter((e) => e.fallback).length;
    const hits = etas.filter((e) => e.cached).length;
    this.tracer.add(trip.id, 'eta', `ranked ${cands.length} candidates`, `best ${cands[best].id} ${etas[best].seconds}s · cache hits ${hits}/${etas.length}${fallbacks ? ` · ${fallbacks} FALLBACK (ETA slow)` : ''}`, performance.now() - t0);
    return { driverId: cands[best].id, version: cands[best].version, etaSec: etas[best].seconds };
  }

  async candidates(trip, excluded, limit) {
    const t0 = performance.now();
    const res = await this.net.call('matching', 'geo', () =>
      this.geo.search(trip.pickup.lat, trip.pickup.lng, (id) => this.location.get(id), {
        want: limit,
        maxK: this.config.searchK || 3,
        limit,
        filter: (d) => d.status === 'idle' && !d.stale && !excluded.has(d.id),
      })
    );
    this.tracer.add(trip.id, 'geo', 'k-ring search', `k=${res.k}, ${res.cellsVisited} cells, scanned ${res.scanned}, ${res.results.length} idle candidates`, performance.now() - t0);
    // Snapshot versions NOW: that's what makes the later reservation a real compare-and-set.
    return res.results.map((r) => ({ id: r.id, version: r.driver.version, driver: { lat: r.driver.lat, lng: r.driver.lng }, distM: r.distM }));
  }

  async etaFor(from, to) {
    try {
      return await this.net.call('matching', 'eta', () => this.eta.eta(from, to), { timeoutMs: this.config.etaTimeoutMs || 250 });
    } catch (e) {
      this.metrics.mark('eta.fallbacks');
      return EtaService.fallback(from, to);
    }
  }

  /* ---------------- batched matching (Hungarian) ---------------- */
  batchPick(shard, trip, excluded) {
    return new Promise((resolve) => shard.batch.push({ trip, excluded, resolve }));
  }
  scheduleBatch() {
    clearTimeout(this.batchTimer);
    this.batchTimer = setTimeout(async () => {
      const work = this.shards.filter((s) => s.alive && s.batch.length).map((s) => this.runBatch(s).catch((e) => console.error('[batch]', e)));
      await Promise.all(work);
      this.scheduleBatch();
    }, this.config.batchWindowMs || 2000);
    this.batchTimer.unref && this.batchTimer.unref();
  }
  async runBatch(shard) {
    const reqs = shard.batch.splice(0, 150);
    const t0 = performance.now();
    const per = await Promise.all(reqs.map((r) => this.candidates(r.trip, r.excluded, 6)));
    const drivers = [];
    const col = new Map();
    per.forEach((list) =>
      list.forEach((c) => {
        if (!col.has(c.id)) {
          col.set(c.id, drivers.length);
          drivers.push(c);
        }
      })
    );
    if (!drivers.length) {
      reqs.forEach((r) => r.resolve(null));
      return;
    }
    const BIG = 1e7;
    const cost = reqs.map(() => new Float64Array(drivers.length).fill(BIG));
    await Promise.all(
      reqs.map(async (r, i) => {
        const etas = await Promise.all(per[i].map((c) => this.etaFor(c.driver, r.trip.pickup)));
        per[i].forEach((c, k) => (cost[i][col.get(c.id)] = etas[k].seconds));
      })
    );
    const assign = solveAssignment(cost);
    let greedySum = 0,
      batchSum = 0,
      n = 0;
    const used = new Set();
    reqs.forEach((r, i) => {
      const j = assign[i];
      if (j >= 0 && cost[i][j] < BIG) {
        batchSum += cost[i][j];
        n++;
        // What a greedy matcher (first-come-first-served) would have picked, for comparison.
        let g = -1;
        for (let k = 0; k < drivers.length; k++) if (!used.has(k) && cost[i][k] < BIG && (g < 0 || cost[i][k] < cost[i][g])) g = k;
        if (g >= 0) {
          used.add(g);
          greedySum += cost[i][g];
        }
        this.tracer.add(r.trip.id, 'matching', `batch assignment (${reqs.length}×${drivers.length})`, `driver ${drivers[j].id}, pickup ETA ${Math.round(cost[i][j])}s`);
        r.resolve({ driverId: drivers[j].id, version: drivers[j].version, etaSec: cost[i][j] });
      } else r.resolve(null);
    });
    this.metrics.hist('match.batch_size').record(reqs.length);
    this.metrics.hist('match.batch_solve_ms').record(performance.now() - t0);
    if (n) {
      this.metrics.counter('match.batch_eta_sum').inc(batchSum);
      this.metrics.counter('match.batch_greedy_eta_sum').inc(greedySum);
    }
  }

  /* ---------------- offers ---------------- */
  /** Reserve the driver (CAS) and offer the trip. Resolves 'accepted' | 'declined' | 'expired' | 'conflict' | 'orphaned' | 'cancelled'. */
  offer(shard, trip, choice, mode) {
    const id = newId('offer');
    const now = Date.now();
    const timeout = this.config.offerTimeoutMs || 10000;
    const patch = { offerId: id, offerExpiresAt: now + timeout };
    const casOn = this.config.casEnabled !== false;
    const reserved = casOn ? this.location.cas(choice.driverId, choice.version, 'idle', 'offered', patch) : this.location.forceStatus(choice.driverId, 'offered', patch);
    if (!reserved) {
      this.metrics.mark('match.cas_conflicts');
      this.tracer.add(trip.id, 'matching', 'reservation lost (CAS conflict)', `driver ${choice.driverId} changed since we looked — another matcher won; trying next`);
      return Promise.resolve('conflict');
    }
    const offer = { id, tripId: trip.id, driverId: choice.driverId, shardId: shard.id, createdAt: now, expiresAt: now + timeout, status: 'pending', etaSec: Math.round(choice.etaSec), pickup: trip.pickup, dropoff: trip.dropoff, fare: trip.fare, mode };
    this.offers.set(id, offer);
    this.offerByDriver.set(choice.driverId, id);
    this.metrics.mark('offers.sent');
    this.metrics.hist('match.time_to_offer_ms').record(now - trip.createdAt);
    this.tracer.add(trip.id, 'matching', 'offer sent', `${id} → driver ${choice.driverId} (pickup ETA ${offer.etaSec}s, ${mode}), expires in ${timeout / 1000}s`);
    return new Promise((resolve) => {
      offer.resolve = resolve;
      offer.timer = setTimeout(() => this.expire(offer), timeout);
      offer.timer.unref && offer.timer.unref();
      this.events.emit('offer', offer);
    });
  }

  expire(offer) {
    if (offer.status !== 'pending') return;
    offer.status = 'expired';
    this.metrics.mark('offers.timeout');
    this.release(offer);
    this.tracer.add(offer.tripId, 'matching', 'offer timed out', `driver ${offer.driverId} did not answer`);
    this.finish(offer, 'expired');
  }
  release(offer) {
    const d = this.location.get(offer.driverId);
    if (d && d.status === 'offered' && d.offerId === offer.id) this.location.cas(d.id, d.version, 'offered', 'idle', { offerId: null, offerExpiresAt: 0 });
  }
  finish(offer, outcome) {
    clearTimeout(offer.timer);
    if (this.offerByDriver.get(offer.driverId) === offer.id) this.offerByDriver.delete(offer.driverId);
    if (offer.resolve) offer.resolve(outcome);
    offer.resolve = null;
    // keep finished offers briefly so late answers get a precise error, then drop
    setTimeout(() => this.offers.delete(offer.id), 30000).unref();
  }

  pendingOfferFor(driverId) {
    const id = this.offerByDriver.get(driverId);
    const o = id && this.offers.get(id);
    return o && o.status === 'pending' ? publicOffer(o) : null;
  }

  /** Every pending offer for a driver. With CAS on there is at most one (the driver is reserved); with CAS off several
   *  matchers can push offers for different trips to the same driver at once — the double-dispatch race. */
  pendingOffersFor(driverId) {
    const out = [];
    for (const o of this.offers.values()) if (o.driverId === driverId && o.status === 'pending') out.push(publicOffer(o));
    return out;
  }

  /** Driver answers an offer (HTTP POST /api/offers/:id/accept|decline). */
  respond(offerId, driverId, accept) {
    const o = this.offers.get(offerId);
    if (!o) throw new HttpError(404, 'offer_not_found', 'unknown or long-expired offer');
    if (driverId && o.driverId !== driverId) throw new HttpError(403, 'not_your_offer');
    if (o.status !== 'pending') throw new HttpError(410, 'offer_' + o.status, `offer is ${o.status}`);
    const shard = this.shard(o.shardId);
    if (!shard.alive) {
      o.status = 'orphaned';
      this.metrics.mark('offers.orphaned');
      this.tracer.add(o.tripId, 'matching', 'driver answered an ORPHANED offer', `${o.shardId} is down; the driver's reservation lease will expire`);
      this.finish(o, 'orphaned');
      throw new HttpError(410, 'offer_orphaned', `matcher ${o.shardId} is down — this offer can no longer be honoured`);
    }
    const trip = this.trips.get(o.tripId);
    const casOn = this.config.casEnabled !== false;
    if (!accept) {
      o.status = 'declined';
      this.metrics.mark('offers.declined');
      this.release(o);
      this.tracer.add(o.tripId, 'matching', 'offer declined', `driver ${o.driverId}`);
      this.finish(o, 'declined');
      return { offer: publicOffer(o) };
    }
    if (!trip || trip.state !== 'MATCHING') {
      o.status = 'void';
      this.release(o);
      this.finish(o, 'cancelled');
      throw new HttpError(409, 'trip_unavailable', 'the rider cancelled or the trip was already assigned');
    }
    const d = this.location.get(o.driverId);
    if (casOn) {
      if (!d || d.offerId !== o.id || !this.location.cas(d.id, d.version, 'offered', 'enroute', { tripId: trip.id, offerId: null, offerExpiresAt: 0 })) {
        o.status = 'void';
        this.finish(o, 'conflict');
        throw new HttpError(409, 'reservation_lost', 'your reservation expired');
      }
    } else this.location.forceStatus(o.driverId, 'enroute', { tripId: trip.id, offerId: null, offerExpiresAt: 0 });
    const now = Date.now();
    const matchMs = now - trip.createdAt;
    this.trips.transition(trip.id, 'DRIVER_ASSIGNED', {
      expectedVersion: trip.version,
      actor: 'matching',
      patch: { driverId: o.driverId, assignedAt: now, pickupEtaSec: o.etaSec, matchMs },
      detail: `driver ${o.driverId}, matched in ${matchMs}ms`,
    });
    o.status = 'accepted';
    shard.matched++;
    this.metrics.mark('offers.accepted');
    this.metrics.mark('match.matched');
    this.metrics.hist('match.latency_ms').record(matchMs);
    this.metrics.hist('match.pickup_eta_s').record(o.etaSec);
    this.metrics.hist('match.pickup_eta_s.' + o.mode).record(o.etaSec);
    this.finish(o, 'accepted');
    return { offer: publicOffer(o), trip };
  }

  /* ---------------- chaos ---------------- */
  killShard(i) {
    const s = this.shards[i];
    if (!s || !s.alive) return false;
    s.alive = false;
    s.killedAt = Date.now();
    this.group.setAlive(s.id, false);
    for (const o of this.offers.values())
      if (o.shardId === s.id && o.status === 'pending') {
        o.status = 'orphaned';
        this.metrics.mark('offers.orphaned');
        this.finish(o, 'orphaned');
      }
    s.batch.splice(0).forEach((r) => r.resolve(null));
    this.metrics.mark('matching.shard_kills');
    return true;
  }
  reviveShard(i) {
    const s = this.shards[i];
    if (!s || s.alive) return false;
    s.alive = true;
    this.group.setAlive(s.id, true);
    return true;
  }
  setFailoverMs(ms) {
    this.group.sessionTimeoutMs = ms;
  }
  shardStatus() {
    const lag = this.group.lag();
    return this.shards.map((s) => ({
      id: s.id,
      alive: s.alive,
      active: s.active,
      matched: s.matched,
      partitions: lag.filter((p) => p.owner === s.id).map((p) => p.partition),
      lag: lag.filter((p) => p.owner === s.id).reduce((a, p) => a + p.lag, 0),
    }));
  }
  clear() {
    for (const o of this.offers.values()) {
      clearTimeout(o.timer);
      // settle in-flight offers so their match loops (and the bus messages they hold uncommitted) finish
      if (o.resolve) o.resolve('cancelled');
      o.resolve = null;
    }
    this.offers.clear();
    this.offerByDriver.clear();
  }
}

function publicOffer(o) {
  return { id: o.id, tripId: o.tripId, driverId: o.driverId, status: o.status, etaSec: o.etaSec, expiresAt: o.expiresAt, pickup: o.pickup, dropoff: o.dropoff, fare: o.fare, shard: o.shardId };
}

/**
 * Min-cost assignment (Hungarian / Kuhn–Munkres, O(n²m)). cost: rows = requests, cols = drivers.
 * Returns row → column index (or -1). Handles rectangular matrices by transposing when rows > cols.
 */
function solveAssignment(cost) {
  const n = cost.length;
  if (!n) return [];
  const m = cost[0].length;
  if (n > m) {
    const t = Array.from({ length: m }, (_, j) => Float64Array.from(cost, (row) => row[j]));
    const colToRow = hungarian(t);
    const out = new Array(n).fill(-1);
    colToRow.forEach((i, j) => {
      if (i >= 0) out[i] = j;
    });
    return out;
  }
  return Array.from(hungarian(cost));
}
function hungarian(a) {
  const n = a.length,
    m = a[0].length;
  const INF = 1e18;
  const u = new Float64Array(n + 1),
    v = new Float64Array(m + 1);
  const p = new Int32Array(m + 1),
    way = new Int32Array(m + 1);
  for (let i = 1; i <= n; i++) {
    p[0] = i;
    let j0 = 0;
    const minv = new Float64Array(m + 1).fill(INF);
    const used = new Uint8Array(m + 1);
    do {
      used[j0] = 1;
      const i0 = p[j0];
      let delta = INF,
        j1 = 0;
      for (let j = 1; j <= m; j++)
        if (!used[j]) {
          const cur = a[i0 - 1][j - 1] - u[i0] - v[j];
          if (cur < minv[j]) {
            minv[j] = cur;
            way[j] = j0;
          }
          if (minv[j] < delta) {
            delta = minv[j];
            j1 = j;
          }
        }
      for (let j = 0; j <= m; j++)
        if (used[j]) {
          u[p[j]] += delta;
          v[j] -= delta;
        } else minv[j] -= delta;
      j0 = j1;
    } while (p[j0] !== 0);
    do {
      const j1 = way[j0];
      p[j0] = p[j1];
      j0 = j1;
    } while (j0);
  }
  const ans = new Int32Array(n).fill(-1);
  for (let j = 1; j <= m; j++) if (p[j]) ans[p[j] - 1] = j - 1;
  return ans;
}

module.exports = { MatchingService, solveAssignment };
