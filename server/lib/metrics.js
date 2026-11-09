'use strict';
/*
 * Metrics: counters, meters (rates), gauges and sliding-window histograms.
 *
 * Histograms use log-linear buckets (≈8% relative error, like HdrHistogram at low precision) kept in a ring of
 * 1-second slots, so p50/p95/p99 always describe the last `windowSec` seconds and recording is O(1) with no
 * allocation — important when the location service records thousands of samples per second.
 */

const NB = 240; // buckets
const BASE = 0.001; // 1µs (values are in ms)
const GROWTH = 1.08;
const LOGG = Math.log(GROWTH);

function bucketOf(v) {
  if (!(v > BASE)) return 0;
  const b = 1 + Math.floor(Math.log(v / BASE) / LOGG);
  return b >= NB ? NB - 1 : b;
}
function bucketValue(b) {
  return b === 0 ? BASE : BASE * Math.pow(GROWTH, b - 0.5);
}
const nowSec = () => Math.floor(Date.now() / 1000);

class Histogram {
  constructor(windowSec = 10) {
    this.w = windowSec;
    this.slots = Array.from({ length: windowSec }, () => ({ sec: -1, counts: new Uint32Array(NB), n: 0, sum: 0, max: 0 }));
    this.total = 0;
  }
  record(v) {
    const sec = nowSec();
    const s = this.slots[sec % this.w];
    if (s.sec !== sec) {
      s.sec = sec;
      s.counts.fill(0);
      s.n = 0;
      s.sum = 0;
      s.max = 0;
    }
    s.counts[bucketOf(v)]++;
    s.n++;
    s.sum += v;
    if (v > s.max) s.max = v;
    this.total++;
  }
  snapshot() {
    const sec = nowSec();
    const merged = new Float64Array(NB);
    let n = 0,
      sum = 0,
      max = 0;
    for (const s of this.slots) {
      if (s.sec <= sec - this.w || s.n === 0) continue;
      for (let i = 0; i < NB; i++) if (s.counts[i]) merged[i] += s.counts[i];
      n += s.n;
      sum += s.sum;
      if (s.max > max) max = s.max;
    }
    const q = (p) => {
      if (!n) return 0;
      const target = Math.ceil(p * n);
      let acc = 0;
      for (let i = 0; i < NB; i++) {
        acc += merged[i];
        if (acc >= target) return Math.min(bucketValue(i), max);
      }
      return max;
    };
    return { count: n, mean: n ? sum / n : 0, p50: q(0.5), p95: q(0.95), p99: q(0.99), max, total: this.total };
  }
}

/** Events-per-second meter over a sliding window (includes the partial current second for responsiveness). */
class Meter {
  constructor(windowSec = 5) {
    this.w = windowSec + 1;
    this.secs = new Float64Array(this.w).fill(-1);
    this.counts = new Float64Array(this.w);
    this.total = 0;
  }
  mark(n = 1) {
    const sec = nowSec();
    const i = sec % this.w;
    if (this.secs[i] !== sec) {
      this.secs[i] = sec;
      this.counts[i] = 0;
    }
    this.counts[i] += n;
    this.total += n;
  }
  rate() {
    const ms = Date.now();
    const sec = Math.floor(ms / 1000);
    let c = 0;
    for (let k = 0; k < this.w; k++) {
      const s = sec - k;
      const i = s % this.w;
      if (this.secs[i] === s) c += this.counts[i];
    }
    const span = this.w - 1 + (ms % 1000) / 1000;
    return c / span;
  }
}

class Counter {
  constructor() {
    this.value = 0;
  }
  inc(n = 1) {
    this.value += n;
  }
}

/** Registry. Names are dotted ("match.latency_ms"); services/edges are tracked for the service map. */
class Metrics {
  constructor() {
    this.counters = new Map();
    this.meters = new Map();
    this.hists = new Map();
    this.gauges = new Map();
    this.services = new Map(); // name -> {calls: Meter, errors: Meter, lat: Histogram}
    this.edges = new Map(); // "a->b" -> Meter
    this.startedAt = Date.now();
  }
  counter(name) {
    let c = this.counters.get(name);
    if (!c) this.counters.set(name, (c = new Counter()));
    return c;
  }
  meter(name) {
    let m = this.meters.get(name);
    if (!m) this.meters.set(name, (m = new Meter()));
    return m;
  }
  hist(name) {
    let h = this.hists.get(name);
    if (!h) this.hists.set(name, (h = new Histogram()));
    return h;
  }
  /** Zero all counters (used by POST /api/admin/reset so experiments start from a clean slate). */
  resetCounters() {
    for (const c of this.counters.values()) c.value = 0;
  }
  gauge(name, fn) {
    this.gauges.set(name, fn);
  }
  /** Mark an event: counter + meter in one call. */
  mark(name, n = 1) {
    this.counter(name).inc(n);
    this.meter(name).mark(n);
  }
  service(name) {
    let s = this.services.get(name);
    if (!s) this.services.set(name, (s = { calls: new Meter(), errors: new Meter(), lat: new Histogram(), total: 0, errTotal: 0 }));
    return s;
  }
  edge(from, to) {
    const k = from + '->' + to;
    let m = this.edges.get(k);
    if (!m) this.edges.set(k, (m = new Meter()));
    return m;
  }
  snapshot() {
    const out = { ts: Date.now(), uptimeSec: Math.round((Date.now() - this.startedAt) / 1000), counters: {}, rates: {}, hists: {}, gauges: {}, services: {}, edges: {} };
    for (const [k, v] of this.counters) out.counters[k] = v.value;
    for (const [k, v] of this.meters) out.rates[k] = round(v.rate());
    for (const [k, v] of this.hists) {
      const s = v.snapshot();
      out.hists[k] = { count: s.count, mean: round(s.mean), p50: round(s.p50), p95: round(s.p95), p99: round(s.p99), max: round(s.max), total: s.total };
    }
    for (const [k, fn] of this.gauges) {
      try {
        out.gauges[k] = fn();
      } catch (e) {
        out.gauges[k] = null;
      }
    }
    for (const [k, s] of this.services) {
      const l = s.lat.snapshot();
      const q = s.calls.rate();
      out.services[k] = { qps: round(q), errRate: q ? round(Math.min(1, s.errors.rate() / q)) : 0, p50: round(l.p50), p99: round(l.p99), total: s.total, errors: s.errTotal };
    }
    for (const [k, m] of this.edges) out.edges[k] = round(m.rate());
    return out;
  }
  /** Prometheus text exposition (subset) — so you can point a real Prometheus at it. */
  prometheus() {
    const lines = [];
    const n = (k) => 'miniuber_' + k.replace(/[^a-zA-Z0-9_]/g, '_');
    for (const [k, v] of this.counters) lines.push(`${n(k)}_total ${v.value}`);
    for (const [k, h] of this.hists) {
      const s = h.snapshot();
      for (const q of ['p50', 'p95', 'p99']) lines.push(`${n(k)}{quantile="0.${q.slice(1)}"} ${s[q]}`);
      lines.push(`${n(k)}_count ${s.total}`);
    }
    for (const [k, s] of this.services) {
      lines.push(`miniuber_service_qps{service="${k}"} ${round(s.calls.rate())}`);
      lines.push(`miniuber_service_errors_total{service="${k}"} ${s.errTotal}`);
    }
    for (const [k, fn] of this.gauges) {
      let v;
      try {
        v = fn();
      } catch (e) {
        v = null;
      }
      if (typeof v === 'number') lines.push(`${n(k)} ${v}`);
    }
    return lines.join('\n') + '\n';
  }
}

function round(v) {
  return Math.round(v * 1000) / 1000;
}

module.exports = { Metrics, Histogram, Meter, Counter, bucketOf, bucketValue, NB };
