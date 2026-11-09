'use strict';
/*
 * Composition root for single-process mode: builds every service, wires the event-bus consumers and the periodic
 * jobs, and exposes summary()/snapshot() for the API, the SSE stream and the dashboard.
 */
const city = require('./lib/city');
const { Metrics } = require('./lib/metrics');
const { Net } = require('./lib/net');
const { Bus } = require('./lib/bus');
const { Tracer } = require('./lib/trace');
const { GeoIndex } = require('./services/geo-index');
const { LocationService } = require('./services/location');
const { EtaService } = require('./services/eta');
const { PricingService } = require('./services/pricing');
const { TripService } = require('./services/trips');
const { PaymentService } = require('./services/payments');
const { MatchingService } = require('./services/matching');
const { TERMINAL: TERMINAL_STATES } = require('./services/trips');
const { createProcStats } = require('./lib/proc');

const DEFAULT_CONFIG = {
  // location
  staleMs: 15000,
  dropRate: 0,
  // matching
  matcherShards: 4,
  batchMatching: false,
  batchWindowMs: 2000,
  offerTimeoutMs: 10000,
  etaTimeoutMs: 250,
  etaCandidates: 6,
  searchK: 3,
  failoverMs: 5000,
  casEnabled: true,
  matchTimeoutMs: 30000,
  // pricing
  surgeCap: 4,
  surgeSensitivity: 0.5,
  // payments
  paymentIdempotency: true,
  pspFailureRate: 0,
  pspTimeoutRate: 0,
  pspOutage: false,
  pspLatencyMs: 60,
};

function createApp(opts = {}) {
  const config = { ...DEFAULT_CONFIG, ...(opts.config || {}) };
  const metrics = new Metrics();
  const net = new Net(metrics);
  const bus = new Bus(metrics);
  const tracer = new Tracer();
  const proc = createProcStats();

  bus.topic('driver-locations', 8, 20000);
  bus.topic('ride-requests', 8, 20000);
  bus.topic('trip-events', 8, 20000);

  const geo = new GeoIndex({ metrics });
  const location = new LocationService({ metrics, geo, bus, config });
  const eta = new EtaService({ metrics, config });
  const pricing = new PricingService({ metrics, location, config, secret: opts.secret });
  const trips = new TripService({ metrics, bus, net, tracer });
  const payments = new PaymentService({ metrics, net, tracer, config });
  const matching = new MatchingService({ metrics, net, bus, location, geo, eta, trips, tracer, config });

  const feed = []; // notable events for the dashboard ticker
  const note = (kind, text) => {
    feed.push({ ts: Date.now(), kind, text });
    if (feed.length > 200) feed.splice(0, feed.length - 200);
  };
  const tripListeners = new Set();

  /* ---- event-bus consumers (each is an independent consumer group, like separate microservices) ---- */
  bus.subscribe('ride-requests', 'surge-demand', {
    handler: (msg) => pricing.recordDemand(msg.value.pickup.lat, msg.value.pickup.lng, 1),
    maxInflight: 512,
  });
  bus.subscribe('trip-events', 'payments', {
    handler: (msg) => net.call('bus', 'payments', () => payments.handleTripEvent(msg.value)).catch(() => {}),
    maxInflight: 512,
  });
  bus.subscribe('trip-events', 'notifications', {
    handler: (msg) => {
      const ev = msg.value;
      for (const fn of tripListeners) fn(ev);
      if (ev.type === 'NO_DRIVERS') note('warn', `No drivers for ${ev.tripId}`);
    },
    maxInflight: 1024,
  });
  // A deliberately slow consumer (think: a batch ETL job) so you can watch consumer lag build up and drain.
  bus.subscribe('driver-locations', 'analytics', { handler: () => {}, ratePerSec: 4000, maxInflight: 4096 });
  bus.subscribe('trip-events', 'analytics', { handler: () => {}, ratePerSec: 300, maxInflight: 1024 });

  /* ---- periodic jobs ---- */
  const timers = [];
  const every = (ms, fn) => {
    const t = setInterval(() => {
      try {
        fn();
      } catch (e) {
        console.error('[job]', e);
      }
    }, ms);
    t.unref && t.unref();
    timers.push(t);
  };
  every(1000, () => location.sweep());
  every(2000, () => pricing.recompute());
  every(5000, () => {
    trips.prune();
    reapAbandoned();
  });
  /** Trips whose driver app went silent (e.g. a load-generator exited mid-trip) are closed out after 5 min. */
  function reapAbandoned() {
    const cutoff = Date.now() - (config.abandonAfterMs || 300000);
    for (const t of trips.trips.values()) {
      if (TERMINAL_STATES.has(t.state) || t.state === 'REQUESTED' || t.state === 'MATCHING' || t.updatedAt > cutoff) continue;
      try {
        trips.transition(t.id, t.state === 'IN_PROGRESS' ? 'COMPLETED' : 'CANCELLED', { actor: 'trips', detail: 'reaped: no activity for 5 min' });
        metrics.mark('trips.reaped');
      } catch (e) {}
      const d = t.driverId && location.get(t.driverId);
      if (d && d.tripId === t.id) location.forceStatus(d.id, 'idle', { tripId: null });
    }
  }
  every(15000, () => city.updateTraffic(Date.now()));

  /* ---- gauges for the dashboard ---- */
  metrics.gauge('bus.total_lag', () => bus.snapshot().reduce((a, t) => a + t.groups.reduce((b, g) => b + g.totalLag, 0), 0));

  const chaos = {
    etaLatencyMs: 0,
    dropLocationRate: 0,
    partitions: [],
  };

  function applyChaos(body) {
    const changes = [];
    if (body.reset) {
      net.latency.clear();
      net.partitions.clear();
      config.dropRate = 0;
      config.pspFailureRate = 0;
      config.pspTimeoutRate = 0;
      config.pspOutage = false;
      chaos.etaLatencyMs = 0;
      chaos.dropLocationRate = 0;
      matching.shards.forEach((s, i) => matching.reviveShard(i));
      changes.push('all chaos cleared, shards revived');
    }
    if (body.etaLatencyMs != null) {
      chaos.etaLatencyMs = Math.max(0, Number(body.etaLatencyMs) || 0);
      net.setLatency('eta', chaos.etaLatencyMs);
      changes.push(`ETA latency +${chaos.etaLatencyMs}ms`);
    }
    if (body.dropLocationRate != null) {
      config.dropRate = chaos.dropLocationRate = Math.min(1, Math.max(0, Number(body.dropLocationRate) || 0));
      changes.push(`dropping ${Math.round(config.dropRate * 100)}% of location updates`);
    }
    if (body.pspFailureRate != null) {
      config.pspFailureRate = Math.min(1, Math.max(0, Number(body.pspFailureRate) || 0));
      changes.push(`PSP failure rate ${Math.round(config.pspFailureRate * 100)}%`);
    }
    if (body.pspTimeoutRate != null) {
      config.pspTimeoutRate = Math.min(1, Math.max(0, Number(body.pspTimeoutRate) || 0));
      changes.push(`PSP timeout rate ${Math.round(config.pspTimeoutRate * 100)}%`);
    }
    if (body.pspOutage != null) {
      config.pspOutage = !!body.pspOutage;
      changes.push(config.pspOutage ? 'PSP OUTAGE' : 'PSP restored');
    }
    if (body.killShard != null) {
      const i = shardIndex(body.killShard);
      if (matching.killShard(i)) changes.push(`killed matcher shard-${i} (failover in ${config.failoverMs}ms)`);
    }
    if (body.reviveShard != null) {
      const i = shardIndex(body.reviveShard);
      if (matching.reviveShard(i)) changes.push(`revived matcher shard-${i}`);
    }
    if (body.failoverMs != null) {
      config.failoverMs = Math.max(500, Number(body.failoverMs) || 5000);
      matching.setFailoverMs(config.failoverMs);
      changes.push(`failover session timeout ${config.failoverMs}ms`);
    }
    if (body.partition) {
      const { a, b, on } = body.partition;
      if (a && b) {
        net.partition(String(a), String(b), on !== false);
        changes.push(`${on !== false ? 'PARTITION' : 'healed'} ${a} ✕ ${b}`);
      }
    }
    chaos.partitions = net.listPartitions();
    changes.forEach((c) => note('chaos', c));
    return { changes, chaos: chaosState() };
  }
  function chaosState() {
    return {
      etaLatencyMs: chaos.etaLatencyMs,
      dropLocationRate: config.dropRate,
      pspFailureRate: config.pspFailureRate,
      pspTimeoutRate: config.pspTimeoutRate,
      pspOutage: config.pspOutage,
      deadShards: matching.shards.filter((s) => !s.alive).map((s) => s.id),
      partitions: net.listPartitions(),
      failoverMs: config.failoverMs,
    };
  }

  /** Compact metrics summary for the stream/dashboard. */
  function summary() {
    const snap = metrics.snapshot();
    const r = snap.rates,
      h = snap.hists;
    const busSnap = bus.snapshot();
    const batchEta = metrics.counter('match.batch_eta_sum').value;
    const batchGreedyEta = metrics.counter('match.batch_greedy_eta_sum').value;
    return {
      ts: snap.ts,
      uptimeSec: snap.uptimeSec,
      rates: {
        http: r['http.requests'] || 0,
        locationUpdates: r['location.updates'] || 0,
        rideRequests: r['trips.created'] || 0,
        matched: r['match.matched'] || 0,
        offersSent: r['offers.sent'] || 0,
        offersTimeout: r['offers.timeout'] || 0,
        noDrivers: r['match.no_drivers'] || 0,
        casConflicts: r['match.cas_conflicts'] || 0,
        etaFallbacks: r['eta.fallbacks'] || 0,
        paymentsOk: r['payments.ok'] || 0,
        paymentsFailed: r['payments.failed'] || 0,
        droppedStaleSeq: r['location.dropped_stale_seq'] || 0,
        droppedChaos: r['location.dropped_chaos'] || 0,
        idemReplays: r['trips.idempotent_replays'] || 0,
      },
      latency: {
        http: pick(h['http.all']),
        match: pick(h['match.latency_ms']),
        timeToOffer: pick(h['match.time_to_offer_ms']),
        queueWait: pick(h['match.queue_wait_ms']),
        geoSearch: pick(h['geo.search_ms']),
        psp: pick(h['payments.psp_ms']),
        pickupEta: pick(h['match.pickup_eta_s']),
        pickupEtaGreedy: pick(h['match.pickup_eta_s.greedy']),
        pickupEtaBatch: pick(h['match.pickup_eta_s.batch']),
      },
      matchRate: ratio(r['match.matched'], (r['match.matched'] || 0) + (r['match.no_drivers'] || 0)),
      offerAcceptRate: ratio(r['offers.accepted'], (r['offers.accepted'] || 0) + (r['offers.declined'] || 0) + (r['offers.timeout'] || 0)),
      etaHitRatio: round(eta.hitRatio()),
      paymentSuccess: round(payments.successRatio()),
      batchVsGreedy: batchEta ? { batchEtaSum: Math.round(batchEta), greedyEtaSum: Math.round(batchGreedyEta) } : null,
      counters: {
        doubleDispatch: metrics.counter('trips.double_dispatch').value,
        doubleCharges: payments.psp.doubleCharges,
        casConflicts: metrics.counter('match.cas_conflicts').value,
        takeovers: metrics.counter('match.takeovers').value,
        orphanedOffers: metrics.counter('offers.orphaned').value,
        idemReplays: metrics.counter('trips.idempotent_replays').value,
        evictedStale: metrics.counter('location.evicted_stale').value,
        tripsCreated: metrics.counter('trips.created').value,
        matched: metrics.counter('match.matched').value,
        noDrivers: metrics.counter('match.no_drivers').value,
        completed: metrics.counter('trips.transitions.COMPLETED').value,
        pspTimeouts: metrics.counter('payments.psp_timeouts').value,
      },
      gauges: {
        drivers: location.drivers.size,
        activeTrips: trips.activeCount(),
        outboxDepth: trips.outbox.length,
        pendingOffers: matching.pendingOffers(),
        surgingCells: pricing.surge.size,
        maxSurge: snap.gauges['pricing.max_surge'],
        etaCacheSize: eta.cache.size,
      },
      process: proc.get(),
      driverCounts: location.counts(),
      tripCounts: trips.counts(),
      services: snap.services,
      edges: snap.edges,
      bus: busSnap.map((t) => ({
        topic: t.topic,
        groups: t.groups.map((g) => ({ group: g.group, lag: g.totalLag, maxLagMs: g.maxLagMs, redelivered: g.redelivered, partitions: g.partitions.map((p) => [p.lag, p.owner, p.ownerAlive ? 1 : 0]) })),
      })),
      shards: matching.shardStatus(),
      chaos: chaosState(),
      config: { ...config },
      outboxError: trips.outboxLastError,
    };
  }

  function reset() {
    bus.skipToEnd();
    matching.clear();
    trips.clear();
    payments.clear();
    location.clear();
    geo.clear();
    pricing.clear();
    eta.clear();
    tracer.clear();
    metrics.resetCounters();
    applyChaos({ reset: true });
    note('info', 'state reset');
  }

  function stop() {
    timers.forEach(clearInterval);
    clearInterval(trips.relayTimer);
    clearTimeout(matching.batchTimer);
    bus.stop();
    proc.stop();
  }

  return { config, metrics, net, bus, tracer, geo, location, eta, pricing, trips, payments, matching, city, feed, note, tripListeners, applyChaos, chaosState, summary, reset, stop };
}

function shardIndex(v) {
  return Number(String(v).replace(/^shard-/, ''));
}
function pick(x) {
  return x ? { p50: x.p50, p95: x.p95, p99: x.p99, n: x.count, mean: x.mean } : { p50: 0, p95: 0, p99: 0, n: 0, mean: 0 };
}
function ratio(a, b) {
  return b ? round((a || 0) / b) : null;
}
function round(v) {
  return Math.round(v * 1000) / 1000;
}

module.exports = { createApp, DEFAULT_CONFIG };
