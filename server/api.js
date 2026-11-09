'use strict';
/*
 * REST API for single-process mode. Every handler talks to services through app.net.call('gateway', <svc>, …) so
 * the service map shows real traffic and chaos (partitions/latency) applies to the API too.
 */
const { Router, reply, point } = require('./lib/http');
const { HttpError, newId, fnv1a } = require('./lib/util');
const city = require('./lib/city');
const { TERMINAL } = require('./services/trips');

function publicTrip(t) {
  if (!t) return null;
  return {
    id: t.id,
    riderId: t.riderId,
    state: t.state,
    version: t.version,
    driverId: t.driverId,
    pickup: t.pickup,
    dropoff: t.dropoff,
    fare: t.fare,
    surge: t.surge,
    quoteId: t.quoteId,
    pickupEtaSec: t.pickupEtaSec,
    matchMs: t.matchMs,
    createdAt: t.createdAt,
    updatedAt: t.updatedAt,
    history: t.history,
  };
}
function publicDriver(d) {
  if (!d) return null;
  return { id: d.id, lat: d.lat, lng: d.lng, seq: d.seq, ts: d.ts, status: d.status, stale: d.stale, version: d.version, tripId: d.tripId, offerId: d.offerId };
}

function buildApi(app, extra = {}) {
  const { net, location, geo, eta, pricing, trips, matching, payments, tracer, metrics, bus } = app;
  const r = new Router(metrics);
  const call = (svc, fn, opts) => net.call('gateway', svc, fn, opts);

  r.add('GET', '/api/health', () => ({ ok: true, mode: 'single', uptimeSec: Math.round(process.uptime()), pid: process.pid }));
  r.add('GET', '/api/city', () => city.describe());

  /* ---------------- drivers ---------------- */
  r.add('POST', '/api/drivers/:id/location', async ({ params, body }) => {
    const p = point(body, 'body');
    const res = await call('location', () => location.update(params.id, { lat: p.lat, lng: p.lng, seq: body.seq, ts: body.ts, heading: body.heading, source: body.source }));
    // Piggy-back any pending offer on the heartbeat response (cheap "push" for clients without a socket).
    return { ...res, offer: matching.pendingOfferFor(params.id) };
  });
  r.add('POST', '/api/locations', async ({ body }) => {
    // Batched ingestion: one request carries many pings (how a gateway or a phone with poor signal would send them).
    const ups = (body && body.updates) || [];
    if (!Array.isArray(ups) || ups.length > 1000) throw new HttpError(400, 'bad_batch', 'updates must be an array of ≤ 1000 items');
    const out = await call('location', () => ups.map((u) => (u && u.driverId && isFinite(u.lat) && isFinite(u.lng) ? location.update(String(u.driverId), u).accepted : false)));
    return { accepted: out.filter(Boolean).length, rejected: out.filter((x) => !x).length };
  });
  r.add('POST', '/api/drivers/:id/status', async ({ params, body }) => {
    const status = body && body.status;
    if (!['idle', 'online', 'offline'].includes(status)) throw new HttpError(400, 'bad_status', 'status must be online|idle|offline');
    const d = await call('location', () => location.setStatus(params.id, status));
    if (!d) throw new HttpError(404, 'driver_not_found', 'send a location update first');
    if (d.error) throw new HttpError(409, d.error, 'driver is on a trip');
    return { driver: publicDriver(d) };
  });
  r.add('GET', '/api/drivers/:id', ({ params }) => {
    const d = location.get(params.id);
    if (!d) throw new HttpError(404, 'driver_not_found');
    return { driver: publicDriver(d), offer: matching.pendingOfferFor(params.id), trip: d.tripId ? publicTrip(trips.get(d.tripId)) : null };
  });
  r.add('GET', '/api/drivers/:id/offer', ({ params }) => ({ offer: matching.pendingOfferFor(params.id), offers: matching.pendingOffersFor(params.id) }));

  r.add('GET', '/api/nearby', async ({ query }) => {
    const p = point({ lat: query.get('lat'), lng: query.get('lng') }, 'query');
    const limit = Math.min(50, Number(query.get('limit')) || 10);
    const res = await call('geo', () => geo.search(p.lat, p.lng, (id) => location.get(id), { want: limit, limit, filter: (d) => !d.stale && d.status !== 'offline' }));
    return {
      k: res.k,
      cellsVisited: res.cellsVisited,
      scanned: res.scanned,
      drivers: res.results.map((x) => ({ id: x.id, lat: x.driver.lat, lng: x.driver.lng, status: x.driver.status, distM: Math.round(x.distM) })),
    };
  });

  /* ---------------- pricing ---------------- */
  r.add('POST', '/api/fare-estimate', async ({ body }) => {
    const pickup = point(body && body.pickup, 'pickup');
    const dropoff = point(body && body.dropoff, 'dropoff');
    pricing.recordDemand(pickup.lat, pickup.lng, 0.5); // app-open / price-check is a demand signal too
    const q = await call('pricing', async () => {
      const route = await net.call('pricing', 'eta', () => eta.eta(pickup, dropoff));
      return pricing.quote({ riderId: body.riderId, pickup, dropoff, eta: route });
    });
    // "Pickup in N min": ETA of the closest idle driver.
    const near = geo.search(pickup.lat, pickup.lng, (id) => location.get(id), { want: 1, limit: 1, maxK: 2, filter: (d) => d.status === 'idle' && !d.stale });
    let pickupEtaSec = null;
    if (near.results.length) {
      try {
        pickupEtaSec = (await call('eta', () => eta.eta(near.results[0].driver, pickup), { timeoutMs: 300 })).seconds;
      } catch (e) {}
    }
    return { ...q, pickupEtaSec, availableNearby: near.results.length > 0 };
  });

  /* ---------------- rides / trips ---------------- */
  r.add('POST', '/api/rides', async ({ body, headers }) => {
    const riderId = String((body && body.riderId) || 'anon');
    const pickup = point(body && body.pickup, 'pickup');
    const dropoff = point(body && body.dropoff, 'dropoff');
    const idemKey = headers['idempotency-key'] || (body && body.idempotencyKey) || null;
    const tripId = newId('trip');
    const t0 = performance.now();
    tracer.add(tripId, 'gateway', 'POST /api/rides', `rider ${riderId}${idemKey ? `, Idempotency-Key ${idemKey}` : ' (no idempotency key!)'}`);
    let quote;
    if (body.quoteToken) {
      quote = await call('pricing', () => pricing.verify(body.quoteToken, pickup));
      tracer.add(tripId, 'pricing', 'quote verified', `HMAC ok, fare $${quote.fare}, surge ${quote.surge}x`);
    } else {
      quote = await call('pricing', async () => {
        const route = await net.call('pricing', 'eta', () => eta.eta(pickup, dropoff));
        return pricing.quote({ riderId, pickup, dropoff, eta: route });
      });
      tracer.add(tripId, 'pricing', 'priced inline (no quote token)', `fare $${quote.fare}, surge ${quote.surge}x`);
    }
    const fingerprint = fnv1a(JSON.stringify([riderId, pickup, dropoff, body.quoteToken || null]));
    const { trip, replayed } = await call('trips', () => trips.create({ riderId, pickup, dropoff, quote, idemKey, fingerprint, traceId: tripId }));
    if (replayed) tracer.traces.delete(tripId);
    else tracer.add(tripId, 'gateway', '201 Created', 'outbox → ride-requests', performance.now() - t0);
    return reply(replayed ? 200 : 201, { trip: publicTrip(trip), replayed }, replayed ? { 'Idempotent-Replayed': 'true' } : undefined);
  });

  r.add('GET', '/api/trips', ({ query }) => {
    const state = query.get('state');
    const limit = Math.min(500, Number(query.get('limit')) || 50);
    const out = [];
    for (const t of trips.trips.values()) {
      if (state && t.state !== state) continue;
      out.push(publicTrip(t));
    }
    return { count: out.length, trips: out.slice(-limit).reverse() };
  });
  r.add('GET', '/api/trips/:id', ({ params }) => {
    const t = trips.get(params.id);
    if (!t) throw new HttpError(404, 'trip_not_found');
    return { trip: publicTrip(t), payment: payments.payments.get(t.id) || null, trace: tracer.get(t.id) };
  });
  r.add('GET', '/api/rides/:id', ({ params }) => {
    const t = trips.get(params.id);
    if (!t) throw new HttpError(404, 'trip_not_found');
    return { trip: publicTrip(t) };
  });
  r.add('GET', '/api/trips/:id/trace', ({ params }) => ({ tripId: params.id, events: tracer.get(params.id) }));
  r.add('GET', '/api/riders/:id', ({ params }) => {
    const id = trips.byRider.get(params.id);
    const t = id && trips.get(id);
    if (!t) throw new HttpError(404, 'no_trip_for_rider');
    return { trip: publicTrip(t), trace: tracer.get(t.id) };
  });

  r.add('POST', '/api/offers/:id/:action', async ({ params, body }) => {
    if (params.action !== 'accept' && params.action !== 'decline') throw new HttpError(404, 'unknown_action');
    const res = await call('matching', () => matching.respond(params.id, body && body.driverId, params.action === 'accept'));
    return { offer: res.offer, trip: publicTrip(res.trip) };
  });

  r.add('POST', '/api/trips/:id/:action', async ({ params, body }) => {
    const action = params.action;
    const t = trips.get(params.id);
    if (!t) throw new HttpError(404, 'trip_not_found');
    const expectedVersion = body && body.expectedVersion != null ? Number(body.expectedVersion) : undefined;
    const by = (body && body.driverId) || null;
    if (by && t.driverId && by !== t.driverId && action !== 'cancel') throw new HttpError(403, 'not_your_trip');
    const target = { arrive: 'DRIVER_ARRIVED', start: 'IN_PROGRESS', end: 'COMPLETED', cancel: 'CANCELLED' }[action];
    if (!target) throw new HttpError(404, 'unknown_action', 'use arrive|start|end|cancel');
    const updated = await call('trips', () => trips.transition(t.id, target, { expectedVersion, actor: 'trips', detail: body && body.by ? `by ${body.by}` : undefined }));
    // Keep the driver's dispatch state in sync with the trip.
    const d = updated.driverId && location.get(updated.driverId);
    if (d) {
      if (target === 'IN_PROGRESS') location.forceStatus(d.id, 'ontrip');
      if (TERMINAL.has(target) && d.tripId === t.id) location.forceStatus(d.id, 'idle', { tripId: null });
    }
    return { trip: publicTrip(updated) };
  });

  /* ---------------- observability ---------------- */
  r.add('GET', '/api/metrics', ({ query }) => (query.get('format') === 'prom' ? reply(200, metrics.prometheus()) : metrics.snapshot()));
  r.add('GET', '/api/summary', () => app.summary());
  r.add('GET', '/api/bus', () => bus.snapshot());
  r.add('GET', '/api/state', () => {
    const drivers = [];
    for (const d of location.drivers.values()) drivers.push({ id: d.id, lat: round5(d.lat), lng: round5(d.lng), status: d.status, stale: d.stale, tripId: d.tripId });
    const active = [];
    for (const t of trips.trips.values()) if (!TERMINAL.has(t.state)) active.push(publicTrip(t));
    return {
      ts: Date.now(),
      drivers,
      riders: active.filter((t) => ['REQUESTED', 'MATCHING', 'DRIVER_ASSIGNED', 'DRIVER_ARRIVED'].includes(t.state)).map((t) => ({ riderId: t.riderId, tripId: t.id, pickup: t.pickup, state: t.state })),
      trips: active,
      surge: pricing.cells().map(([cell, m]) => ({ cell, multiplier: m, center: city.cellCenter(cell) })),
      counts: { drivers: location.counts(), trips: trips.counts() },
      config: app.config,
      sim: extra.sim ? extra.sim.config : null,
    };
  });
  r.add('GET', '/api/cluster/stats', () => ({
    mode: 'single',
    doubleDispatch: metrics.counter('trips.double_dispatch').value,
    assigned: metrics.counter('match.matched').value,
    requests: metrics.counter('trips.created').value,
    noDrivers: metrics.counter('match.no_drivers').value,
    casConflicts: metrics.counter('match.cas_conflicts').value,
    casEnabled: app.config.casEnabled,
  }));

  /* ---------------- control plane ---------------- */
  r.add('GET', '/api/chaos', () => app.chaosState());
  r.add('POST', '/api/chaos', ({ body }) => app.applyChaos(body || {}));
  r.add('GET', '/api/config', () => app.config);
  r.add('POST', '/api/config', ({ body }) => {
    // System knobs (casEnabled, batchMatching, batchWindowMs, paymentIdempotency, offerTimeoutMs, …) — works with or without the simulator.
    const applied = {};
    for (const [k, v] of Object.entries(body || {})) {
      if (!(k in app.config)) continue;
      const cur = app.config[k];
      app.config[k] = typeof cur === 'number' ? Number(v) : typeof cur === 'boolean' ? v === true || v === 'true' || v === 1 : v;
      applied[k] = app.config[k];
    }
    if ('failoverMs' in applied) matching.setFailoverMs(app.config.failoverMs);
    if (Object.keys(applied).length) app.note('config', 'config: ' + Object.entries(applied).map(([k, v]) => `${k}=${v}`).join(', '));
    return { config: app.config, applied };
  });
  r.add('POST', '/api/admin/reset', () => {
    if (extra.sim) extra.sim.resetWorld();
    app.reset();
    return { ok: true };
  });

  if (extra.sim) {
    const sim = extra.sim;
    r.add('GET', '/api/sim/config', () => ({ sim: sim.config, system: app.config }));
    r.add('POST', '/api/sim/config', ({ body }) => {
      const res = sim.configure(body || {});
      return { sim: sim.config, system: app.config, applied: res };
    });
    r.add('POST', '/api/sim/concert', ({ body }) => sim.concert((body && body.durationSec) || 60, (body && body.multiplier) || 10));
    r.add('POST', '/api/sim/preset', ({ body }) => sim.preset(body && body.name));
  }
  return r;
}

const round5 = (v) => Math.round(v * 1e5) / 1e5;

module.exports = { buildApi, publicTrip, publicDriver };
