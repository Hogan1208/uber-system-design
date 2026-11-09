'use strict';
/*
 * Pricing & surge.
 *
 * Surge per hex cell = f(demand / supply) over a sliding window, computed on a k-ring neighbourhood (so one busy
 * cell doesn't flicker next to a calm one), then smoothed with an EMA so prices don't oscillate every tick.
 * Quotes are signed (HMAC-SHA256) and expire (TTL): the rider is charged the price they saw, the server never
 * trusts a client-sent price, and an old quote can't be replayed after surge changes.
 */
const crypto = require('node:crypto');
const city = require('../lib/city');
const { HttpError } = require('../lib/util');

const BUCKET_MS = 5000;
const NBUCKETS = 12; // 60 s window

class PricingService {
  constructor({ metrics, location, config, secret }) {
    this.metrics = metrics;
    this.location = location;
    this.config = config;
    this.secret = secret || crypto.randomBytes(32);
    this.demand = new Map(); // cell -> {b: Float64Array, s: Float64Array}
    this.surge = new Map(); // cell -> smoothed multiplier (>1 only)
    this.supply = new Map();
    this.quoteTtlMs = 120000;
    metrics.gauge('pricing.surging_cells', () => this.surge.size);
    metrics.gauge('pricing.max_surge', () => {
      let m = 1;
      for (const v of this.surge.values()) if (v > m) m = v;
      return Math.round(m * 100) / 100;
    });
  }

  recordDemand(lat, lng, w = 1) {
    const cell = city.cellOf(lat, lng);
    const now = Date.now();
    const slot = Math.floor(now / BUCKET_MS);
    let d = this.demand.get(cell);
    if (!d) this.demand.set(cell, (d = { b: new Float64Array(NBUCKETS), s: new Float64Array(NBUCKETS).fill(-1) }));
    const i = slot % NBUCKETS;
    if (d.s[i] !== slot) {
      d.s[i] = slot;
      d.b[i] = 0;
    }
    d.b[i] += w;
  }
  demandOf(cell, slotNow) {
    const d = this.demand.get(cell);
    if (!d) return 0;
    let sum = 0;
    for (let i = 0; i < NBUCKETS; i++) if (d.s[i] > slotNow - NBUCKETS) sum += d.b[i];
    return sum;
  }

  /** Recompute every cell's multiplier (runs every ~2 s). */
  recompute() {
    const t0 = performance.now();
    const supply = new Map();
    for (const d of this.location.drivers.values()) {
      if (d.status !== 'idle' || d.stale) continue;
      const c = city.cellOf(d.lat, d.lng);
      supply.set(c, (supply.get(c) || 0) + 1);
    }
    this.supply = supply;
    const slotNow = Math.floor(Date.now() / BUCKET_MS);
    const cells = new Set(this.surge.keys());
    for (const [c, d] of this.demand) {
      let live = false;
      for (let i = 0; i < NBUCKETS; i++) if (d.s[i] > slotNow - NBUCKETS && d.b[i] > 0) live = true;
      if (live) for (const n of city.kRing(c, 1)) cells.add(n);
      else this.demand.delete(c);
    }
    const cap = this.config.surgeCap || 4;
    const sensitivity = this.config.surgeSensitivity || 0.5;
    for (const c of cells) {
      let D = 0,
        S = 0;
      for (const n of city.kRing(c, 1)) {
        D += this.demandOf(n, slotNow);
        S += supply.get(n) || 0;
      }
      // Requests per minute per available driver in the neighbourhood. >1 means demand outpaces supply.
      const ratio = D / (S + 1);
      const target = ratio <= 1 ? 1 : Math.min(cap, 1 + sensitivity * (ratio - 1));
      const prev = this.surge.get(c) || 1;
      const next = prev + 0.35 * (target - prev); // EMA smoothing
      if (next < 1.05) this.surge.delete(c);
      else this.surge.set(c, Math.round(next * 100) / 100);
    }
    this.metrics.hist('pricing.recompute_ms').record(performance.now() - t0);
  }

  multiplierAt(lat, lng) {
    const m = this.surge.get(city.cellOf(lat, lng)) || 1;
    return Math.round(m * 10) / 10 || 1;
  }

  /** Price a trip and return a signed quote. eta = {seconds, meters} for pickup → dropoff. */
  quote({ riderId, pickup, dropoff, eta }) {
    const surge = this.multiplierAt(pickup.lat, pickup.lng);
    const km = eta.meters / 1000;
    const min = eta.seconds / 60;
    const base = 2.5 + 1.25 * km + 0.35 * min;
    const fare = Math.max(7, Math.round((base * surge + 1.75) * 100) / 100);
    const now = Date.now();
    const payload = {
      qid: 'q_' + crypto.randomBytes(6).toString('hex'),
      rid: riderId || null,
      pc: city.cellOf(pickup.lat, pickup.lng),
      dc: city.cellOf(dropoff.lat, dropoff.lng),
      fare,
      surge,
      km: Math.round(km * 100) / 100,
      min: Math.round(min * 10) / 10,
      exp: now + this.quoteTtlMs,
    };
    const token = this.sign(payload);
    this.metrics.mark('pricing.quotes');
    return { quoteId: payload.qid, fare, currency: 'USD', surge, distanceKm: payload.km, durationMin: payload.min, expiresAt: payload.exp, token };
  }
  sign(payload) {
    const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
    const sig = crypto.createHmac('sha256', this.secret).update(body).digest('base64url');
    return body + '.' + sig;
  }
  /** Verify signature + expiry. Throws 400/410 on failure. */
  verify(token, pickup) {
    if (typeof token !== 'string' || !token.includes('.')) throw new HttpError(400, 'invalid_quote', 'malformed quote token');
    const [body, sig] = token.split('.');
    const expect = crypto.createHmac('sha256', this.secret).update(body).digest();
    let got;
    try {
      got = Buffer.from(sig, 'base64url');
    } catch (e) {
      got = Buffer.alloc(0);
    }
    if (got.length !== expect.length || !crypto.timingSafeEqual(got, expect)) {
      this.metrics.mark('pricing.quote_bad_signature');
      throw new HttpError(400, 'invalid_quote', 'quote signature mismatch (tampered?)');
    }
    const p = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (Date.now() > p.exp) {
      this.metrics.mark('pricing.quote_expired');
      throw new HttpError(410, 'quote_expired', 'quote expired — fetch a new fare estimate');
    }
    if (pickup) {
      const pc = city.cellOf(pickup.lat, pickup.lng);
      if (pc !== p.pc && !city.kRing(p.pc, 1).includes(pc)) throw new HttpError(400, 'quote_mismatch', 'pickup moved too far from the quoted pickup');
    }
    return p;
  }
  cells() {
    const out = [];
    for (const [c, m] of this.surge) out.push([c, m]);
    return out;
  }
  clear() {
    this.demand.clear();
    this.surge.clear();
  }
}

module.exports = { PricingService };
