'use strict';
/*
 * Location service: the write-heavy front door (≈ every online driver every 4 s in production → 1M+ writes/s
 * globally). Responsibilities:
 *   - ingest driver GPS pings, drop duplicates/out-of-order pings with per-driver sequence numbers,
 *   - keep the latest position per driver (the "hot" state — never a disk write per ping),
 *   - keep the geo index in sync, publish to the `driver-locations` topic for downstream consumers,
 *   - evict drivers whose last ping is too old (phone died, tunnel) so dispatch never offers a ghost,
 *   - own the driver's dispatch status with compare-and-set (version) so two matchers can't grab one driver.
 */
const STATUS = ['idle', 'offered', 'enroute', 'ontrip', 'offline'];

class LocationService {
  constructor({ metrics, geo, bus, config }) {
    this.metrics = metrics;
    this.geo = geo;
    this.bus = bus;
    this.config = config; // shared mutable config (staleMs, dropRate)
    this.drivers = new Map();
    this.dirty = new Set(); // changed since last stream frame
    this.removed = new Set();
    this.lastSweep = Date.now();
    metrics.gauge('location.drivers', () => this.drivers.size);
  }

  get(id) {
    return this.drivers.get(id);
  }

  /** Ingest one ping. Returns {accepted, reason}. */
  update(id, { lat, lng, seq, ts, heading, source }) {
    const m = this.metrics;
    m.mark('location.updates');
    if (this.config.dropRate > 0 && Math.random() < this.config.dropRate) {
      m.mark('location.dropped_chaos');
      return { accepted: false, reason: 'dropped_by_chaos' };
    }
    const now = Date.now();
    if (ts && now - ts > this.config.staleMs) {
      m.mark('location.rejected_too_old');
      return { accepted: false, reason: 'too_old' };
    }
    let d = this.drivers.get(id);
    if (!d) {
      d = { id, lat, lng, seq: -1, ts: now, status: 'idle', version: 0, tripId: null, offerId: null, offerExpiresAt: 0, source: source || 'ext', heading: 0, stale: false };
      this.drivers.set(id, d);
      m.mark('location.drivers_joined');
    }
    if (seq == null) seq = d.seq + 1;
    if (seq <= d.seq) {
      // Duplicate or reordered packet (retries, multipath mobile networks). Never move a driver backwards.
      m.mark('location.dropped_stale_seq');
      return { accepted: false, reason: 'stale_seq', lastSeq: d.seq };
    }
    d.lat = lat;
    d.lng = lng;
    d.seq = seq;
    d.ts = now;
    if (heading != null) d.heading = heading;
    if (d.stale) {
      d.stale = false;
      m.mark('location.revived');
    }
    if (d.status !== 'offline') this.geo.upsert(id, lat, lng);
    this.dirty.add(id);
    this.bus.publish('driver-locations', id, { id, lat, lng, seq, ts: now });
    return { accepted: true };
  }

  /** Driver goes online/offline (driver-initiated). */
  setStatus(id, status) {
    const d = this.drivers.get(id);
    if (!d) return null;
    if (status === 'offline') {
      if (d.status === 'enroute' || d.status === 'ontrip') return { error: 'busy' };
      d.status = 'offline';
      d.version++;
      this.geo.remove(id);
    } else if (status === 'idle' || status === 'online') {
      if (d.status === 'offline') {
        d.status = 'idle';
        d.version++;
        this.geo.upsert(id, d.lat, d.lng);
      }
    }
    this.dirty.add(id);
    return d;
  }

  /**
   * Compare-and-set on the driver's dispatch state — the in-process equivalent of
   * `UPDATE drivers SET status=$to, version=version+1 WHERE id=$id AND version=$v` or a Redis `SET NX PX` lock.
   */
  cas(id, expectedVersion, from, to, patch) {
    const d = this.drivers.get(id);
    if (!d || d.version !== expectedVersion || (from && d.status !== from)) {
      this.metrics.mark('location.cas_conflicts');
      return false;
    }
    d.status = to;
    d.version++;
    if (patch) Object.assign(d, patch);
    this.dirty.add(id);
    return true;
  }
  /** Unconditional write (used when CAS is deliberately disabled to demonstrate the race). */
  forceStatus(id, to, patch) {
    const d = this.drivers.get(id);
    if (!d) return false;
    d.status = to;
    d.version++;
    if (patch) Object.assign(d, patch);
    this.dirty.add(id);
    return true;
  }

  remove(id) {
    if (!this.drivers.has(id)) return;
    this.drivers.delete(id);
    this.geo.remove(id);
    this.dirty.delete(id);
    this.removed.add(id);
  }

  /**
   * Periodic sweep: (1) evict stale drivers from the geo index, (2) release expired offer reservations (the
   * reservation is a lease — if the matcher that made it dies, the lease expiring is what frees the driver).
   */
  sweep() {
    const now = Date.now();
    const staleMs = this.config.staleMs;
    for (const d of this.drivers.values()) {
      if (!d.stale && now - d.ts > staleMs && d.status !== 'offline') {
        d.stale = true;
        this.geo.remove(d.id);
        this.metrics.mark('location.evicted_stale');
        this.dirty.add(d.id);
      }
      if (d.status === 'offered' && d.offerExpiresAt && now > d.offerExpiresAt + 1000) {
        d.status = 'idle';
        d.version++;
        d.offerId = null;
        this.metrics.mark('location.reservations_expired');
        this.dirty.add(d.id);
      }
      if (d.stale && now - d.ts > 120000 && d.status !== 'enroute' && d.status !== 'ontrip') this.remove(d.id);
    }
  }

  counts() {
    const c = { idle: 0, offered: 0, enroute: 0, ontrip: 0, offline: 0, stale: 0 };
    for (const d of this.drivers.values()) {
      if (d.stale) c.stale++;
      else c[d.status]++;
    }
    return c;
  }
  clear() {
    for (const id of this.drivers.keys()) this.removed.add(id);
    this.drivers.clear();
    this.dirty.clear();
  }
}

module.exports = { LocationService, STATUS };
