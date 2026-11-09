'use strict';
/*
 * Trip service: the source of truth for a ride.
 *   - explicit state machine (illegal transitions are rejected, not "fixed up"),
 *   - optimistic concurrency: every trip has a version; writers may pass expectedVersion and get 409 on conflict
 *     (driver taps "start" while rider taps "cancel" → exactly one wins),
 *   - idempotency keys on create: a retried POST /rides returns the original trip instead of booking twice,
 *   - transactional outbox: the state change and the event to publish are written together; a relay publishes
 *     the outbox to the bus asynchronously, so a bus outage delays events but never loses them.
 */
const { newId, HttpError } = require('../lib/util');
const city = require('../lib/city');

const TRANSITIONS = {
  REQUESTED: ['MATCHING', 'CANCELLED', 'NO_DRIVERS'],
  MATCHING: ['DRIVER_ASSIGNED', 'NO_DRIVERS', 'CANCELLED'],
  DRIVER_ASSIGNED: ['DRIVER_ARRIVED', 'CANCELLED', 'MATCHING'],
  DRIVER_ARRIVED: ['IN_PROGRESS', 'CANCELLED'],
  IN_PROGRESS: ['COMPLETED'],
  COMPLETED: [],
  CANCELLED: [],
  NO_DRIVERS: [],
};
const TERMINAL = new Set(['COMPLETED', 'CANCELLED', 'NO_DRIVERS']);

class TripService {
  constructor({ metrics, bus, net, tracer }) {
    this.metrics = metrics;
    this.bus = bus;
    this.net = net;
    this.tracer = tracer;
    this.trips = new Map();
    this.idem = new Map(); // Idempotency-Key -> {fingerprint, tripId, at}
    this.outbox = [];
    this.activeByDriver = new Map(); // driverId -> Set(tripId)
    this.byRider = new Map(); // riderId -> latest tripId
    this.dirty = new Set();
    this.relaying = false;
    this.outboxLastError = null;
    metrics.gauge('trips.outbox_depth', () => this.outbox.length);
    metrics.gauge('trips.active', () => this.activeCount());
    this.relayTimer = setInterval(() => this.relay(), 10);
    this.relayTimer.unref && this.relayTimer.unref();
  }

  activeCount() {
    let n = 0;
    for (const t of this.trips.values()) if (!TERMINAL.has(t.state)) n++;
    return n;
  }

  /** Create (idempotent). Returns {trip, replayed}. */
  create({ riderId, pickup, dropoff, quote, idemKey, fingerprint, traceId }) {
    const m = this.metrics;
    if (idemKey) {
      const prev = this.idem.get(idemKey);
      if (prev) {
        if (prev.fingerprint !== fingerprint) throw new HttpError(422, 'idempotency_key_reused', 'Idempotency-Key was used with a different request body');
        m.mark('trips.idempotent_replays');
        const t = this.trips.get(prev.tripId);
        this.tracer.add(prev.tripId, 'trips', 'idempotent replay', `key=${idemKey}`);
        return { trip: t || { id: prev.tripId, state: 'ARCHIVED' }, replayed: true };
      }
    }
    const id = traceId || newId('trip');
    const now = Date.now();
    const trip = {
      id,
      riderId,
      state: 'REQUESTED',
      version: 1,
      driverId: null,
      pickup,
      dropoff,
      pickupCell: city.cellOf(pickup.lat, pickup.lng),
      fare: quote.fare,
      surge: quote.surge,
      quoteId: quote.quoteId || quote.qid || null,
      createdAt: now,
      updatedAt: now,
      history: [{ state: 'REQUESTED', ts: now, v: 1 }],
    };
    this.trips.set(id, trip);
    if (idemKey) this.idem.set(idemKey, { fingerprint, tripId: id, at: now });
    if (riderId) this.byRider.set(riderId, id);
    // Same "transaction": state + outbox rows.
    this.outbox.push({ topic: 'trip-events', key: id, value: this.event(trip, 'REQUESTED') });
    this.outbox.push({ topic: 'ride-requests', key: String(trip.pickupCell), value: { tripId: id, pickup, cell: trip.pickupCell, ts: now } });
    this.dirty.add(id);
    m.mark('trips.created');
    this.tracer.add(id, 'trips', 'trip created', `state=REQUESTED v1 fare=$${trip.fare} surge=${trip.surge}x`);
    return { trip, replayed: false };
  }

  event(trip, type) {
    return { tripId: trip.id, type, version: trip.version, riderId: trip.riderId, driverId: trip.driverId, fare: trip.fare, ts: Date.now() };
  }

  get(id) {
    return this.trips.get(id);
  }

  /**
   * State transition with optimistic concurrency. Throws 404/409/422.
   * opts: {expectedVersion, patch, actor, detail}
   */
  transition(id, to, opts = {}) {
    const t = this.trips.get(id);
    if (!t) throw new HttpError(404, 'trip_not_found');
    if (opts.expectedVersion != null && opts.expectedVersion !== t.version) {
      this.metrics.mark('trips.version_conflicts');
      throw new HttpError(409, 'version_conflict', `trip is at v${t.version}, you sent v${opts.expectedVersion}`, { currentVersion: t.version, state: t.state });
    }
    if (!TRANSITIONS[t.state].includes(to)) {
      this.metrics.mark('trips.illegal_transitions');
      throw new HttpError(409, 'illegal_transition', `${t.state} → ${to} is not allowed`, { state: t.state, version: t.version });
    }
    const from = t.state;
    const prevDriver = t.driverId;
    t.state = to;
    t.version++;
    t.updatedAt = Date.now();
    if (opts.patch) Object.assign(t, opts.patch);
    t.history.push({ state: to, ts: t.updatedAt, v: t.version });
    if (t.history.length > 20) t.history.splice(1, 1);
    if (to === 'DRIVER_ASSIGNED' && t.driverId) {
      let s = this.activeByDriver.get(t.driverId);
      if (!s) this.activeByDriver.set(t.driverId, (s = new Set()));
      s.add(id);
      if (s.size > 1) {
        // Ground-truth double-dispatch detector: one driver, two live trips.
        this.metrics.mark('trips.double_dispatch');
        this.tracer.add(id, 'trips', '⚠ DOUBLE DISPATCH', `driver ${t.driverId} already has ${[...s].filter((x) => x !== id).join(',')}`);
      }
    }
    const releaseDriver = prevDriver || t.driverId;
    if ((TERMINAL.has(to) || to === 'MATCHING') && releaseDriver) {
      const s = this.activeByDriver.get(releaseDriver);
      if (s) {
        s.delete(id);
        if (!s.size) this.activeByDriver.delete(releaseDriver);
      }
    }
    this.outbox.push({ topic: 'trip-events', key: id, value: { ...this.event(t, to), from } });
    this.dirty.add(id);
    this.metrics.mark('trips.transitions.' + to);
    this.tracer.add(id, opts.actor || 'trips', `${from} → ${to}`, `v${t.version}${opts.detail ? ' · ' + opts.detail : ''}`);
    return t;
  }

  /** Outbox relay: drain to the bus. If the trips↔bus link is partitioned the outbox simply grows and drains later. */
  async relay() {
    if (this.relaying || !this.outbox.length) return;
    this.relaying = true;
    try {
      const batch = this.outbox.slice(0, 500);
      await this.net.call('trips', 'bus', () => {
        for (const e of batch) {
          const r = this.bus.publish(e.topic, e.key, e.value);
          if (e.topic === 'ride-requests') this.tracer.add(e.value.tripId, 'bus', 'published ride-requests', `partition ${r.partition} @ offset ${r.offset}`);
        }
      });
      this.outbox.splice(0, batch.length);
      this.outboxLastError = null;
    } catch (e) {
      this.outboxLastError = e.message;
      this.metrics.mark('trips.outbox_publish_errors');
    } finally {
      this.relaying = false;
    }
  }

  /** Drop finished trips/idempotency keys after a while so memory stays bounded under long load tests. */
  prune() {
    const now = Date.now();
    if (this.trips.size > 30000) {
      for (const [id, t] of this.trips) {
        if (this.trips.size <= 20000) break;
        if (TERMINAL.has(t.state) && now - t.updatedAt > 30000) this.trips.delete(id);
      }
    }
    for (const [k, v] of this.idem) {
      if (now - v.at < 10 * 60000 && this.idem.size < 200000) break;
      this.idem.delete(k);
    }
    for (const [r, id] of this.byRider) if (!this.trips.has(id)) this.byRider.delete(r);
  }

  counts() {
    const c = {};
    for (const t of this.trips.values()) c[t.state] = (c[t.state] || 0) + 1;
    return c;
  }
  clear() {
    this.trips.clear();
    this.idem.clear();
    this.outbox.length = 0;
    this.activeByDriver.clear();
    this.byRider.clear();
  }
}

module.exports = { TripService, TRANSITIONS, TERMINAL };
