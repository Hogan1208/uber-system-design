'use strict';
/*
 * Geo index: hexagonal cell → Set(driverId), plus driverId → cell. This is the in-memory equivalent of what Uber
 * does with H3 cells (and of Redis GEOADD/GEOSEARCH in docker mode).
 *
 * - upsert is O(1): only touches the two cell sets when a driver crosses a cell boundary (most updates don't).
 * - search walks k-rings outward (k = 0, 1, 2 …) until it has enough candidates, then filters/sorts by distance.
 *   Searching rings instead of a radius scan is what keeps "find nearby drivers" cheap at 1M drivers.
 */
const city = require('../lib/city');
const { haversineM } = require('../lib/util');

class GeoIndex {
  constructor({ metrics }) {
    this.metrics = metrics;
    this.cells = new Map(); // cell -> Set(driverId)
    this.where = new Map(); // driverId -> cell
  }
  upsert(id, lat, lng) {
    const cell = city.cellOf(lat, lng);
    const old = this.where.get(id);
    if (old === cell) return false;
    if (old !== undefined) {
      const s = this.cells.get(old);
      if (s) {
        s.delete(id);
        if (!s.size) this.cells.delete(old);
      }
    }
    let s = this.cells.get(cell);
    if (!s) this.cells.set(cell, (s = new Set()));
    s.add(id);
    this.where.set(id, cell);
    this.metrics.mark('geo.cell_changes');
    return true;
  }
  remove(id) {
    const old = this.where.get(id);
    if (old === undefined) return;
    const s = this.cells.get(old);
    if (s) {
      s.delete(id);
      if (!s.size) this.cells.delete(old);
    }
    this.where.delete(id);
  }
  cellOf(id) {
    return this.where.get(id);
  }
  /**
   * Nearby search. getDriver(id) → {lat,lng,...}; filter(driver) → bool.
   * Expands k-rings until `want` matches are found or maxK reached.
   */
  search(lat, lng, getDriver, { want = 10, maxK = 3, filter, limit = 20 } = {}) {
    const t0 = performance.now();
    const center = city.cellOf(lat, lng);
    const out = [];
    const seen = new Set();
    let scanned = 0;
    let kUsed = 0;
    for (let k = 0; k <= maxK; k++) {
      kUsed = k;
      for (const c of city.kRing(center, k)) {
        if (seen.has(c)) continue;
        seen.add(c);
        const s = this.cells.get(c);
        if (!s) continue;
        for (const id of s) {
          scanned++;
          const d = getDriver(id);
          if (!d || (filter && !filter(d))) continue;
          out.push({ id, distM: haversineM(lat, lng, d.lat, d.lng), driver: d });
        }
      }
      if (out.length >= want) break;
    }
    out.sort((a, b) => a.distM - b.distM);
    this.metrics.hist('geo.search_ms').record(performance.now() - t0);
    this.metrics.hist('geo.scanned').record(scanned);
    return { results: out.slice(0, limit), k: kUsed, scanned, cellsVisited: seen.size };
  }
  stats() {
    let max = 0;
    for (const s of this.cells.values()) if (s.size > max) max = s.size;
    return { indexed: this.where.size, cells: this.cells.size, maxPerCell: max };
  }
  clear() {
    this.cells.clear();
    this.where.clear();
  }
}

module.exports = { GeoIndex };
