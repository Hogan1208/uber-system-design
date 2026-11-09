'use strict';
/*
 * ETA service: A* over the synthetic city's congested road graph, with a cell-pair cache.
 *
 * Production ETA (Uber's DeepETA) = routing engine (contraction hierarchies over OSM + live traffic) + an ML
 * residual model. Dispatch asks for ETAs from ~10 candidates for every request, so the hot path is dominated by
 * cache hits keyed on (origin cell, destination cell) — ETAs are "good enough" at ~400 m resolution and the cache
 * is invalidated by TTL as traffic changes.
 */
const city = require('../lib/city');

class EtaService {
  constructor({ metrics, config }) {
    this.metrics = metrics;
    this.config = config;
    this.cache = new Map(); // cellA*2^24+cellB -> {seconds, meters, at}
    this.ttlMs = 30000;
    this.maxEntries = 200000;
    metrics.gauge('eta.cache_size', () => this.cache.size);
  }
  /** Synchronous core (called through net.call by other services). */
  eta(from, to) {
    const m = this.metrics;
    const a = city.cellOf(from.lat, from.lng);
    const b = city.cellOf(to.lat, to.lng);
    const key = a * 16777216 + b;
    const now = Date.now();
    const hit = this.cache.get(key);
    if (hit && now - hit.at < this.ttlMs) {
      m.mark('eta.cache_hit');
      return { seconds: hit.seconds, meters: hit.meters, cached: true };
    }
    m.mark('eta.cache_miss');
    const t0 = performance.now();
    const r = city.route(city.snap(from.lat, from.lng), city.snap(to.lat, to.lng));
    m.hist('eta.astar_ms').record(performance.now() - t0);
    const out = r ? { seconds: Math.round(r.seconds), meters: r.meters } : { seconds: 99999, meters: 0 };
    if (this.cache.size >= this.maxEntries) this.cache.delete(this.cache.keys().next().value);
    this.cache.set(key, { ...out, at: now });
    return { ...out, cached: false };
  }
  /** Cheap fallback when the ETA service is slow/unreachable: straight line × detour factor at city speed. */
  static fallback(from, to) {
    const { mx: ax, my: ay } = city.metersOf(from.lat, from.lng);
    const { mx: bx, my: by } = city.metersOf(to.lat, to.lng);
    const manhattan = Math.abs(ax - bx) + Math.abs(ay - by);
    return { seconds: Math.round(manhattan / 8), meters: Math.round(manhattan), cached: false, fallback: true };
  }
  hitRatio() {
    const h = this.metrics.meter('eta.cache_hit').rate();
    const m = this.metrics.meter('eta.cache_miss').rate();
    return h + m ? h / (h + m) : 0;
  }
  clear() {
    this.cache.clear();
  }
}

module.exports = { EtaService };
