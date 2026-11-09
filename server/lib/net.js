'use strict';
/*
 * A tiny in-process "service mesh". Every cross-service call goes through net.call(from, to, fn) so that we get,
 * for free and in one place:
 *   - per-service QPS / error rate / latency (the dashboard's service map),
 *   - per-edge call rates (who talks to whom),
 *   - chaos: injected latency on a target service, network partitions between two services, timeouts.
 * In production this is what Envoy/Istio sidecars + tracing give you.
 */
const { sleep } = require('./util');

class NetError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
    this.status = 503;
  }
}

class Net {
  constructor(metrics) {
    this.metrics = metrics;
    this.partitions = new Set(); // "a|b" (stored both directions)
    this.latency = new Map(); // service -> extra ms added to each call
  }
  partition(a, b, on) {
    const k1 = a + '|' + b,
      k2 = b + '|' + a;
    if (on) {
      this.partitions.add(k1);
      this.partitions.add(k2);
    } else {
      this.partitions.delete(k1);
      this.partitions.delete(k2);
    }
  }
  isPartitioned(a, b) {
    return this.partitions.has(a + '|' + b);
  }
  setLatency(service, ms) {
    if (ms > 0) this.latency.set(service, ms);
    else this.latency.delete(service);
  }
  listPartitions() {
    const seen = new Set();
    const out = [];
    for (const k of this.partitions) {
      const [a, b] = k.split('|');
      const key = [a, b].sort().join('|');
      if (seen.has(key)) continue;
      seen.add(key);
      out.push([a, b]);
    }
    return out;
  }

  /**
   * Call `fn` as service `to` on behalf of `from`.
   * opts.timeoutMs → reject with NetError('ETIMEDOUT') if the callee is slower (the callee keeps running, exactly
   * like a real RPC whose response is lost — important for the payments idempotency experiment).
   */
  async call(from, to, fn, opts) {
    const m = this.metrics;
    const svc = m.service(to);
    m.edge(from, to).mark();
    svc.calls.mark();
    svc.total++;
    const t0 = performance.now();
    if (this.partitions.size && this.isPartitioned(from, to)) {
      svc.errors.mark();
      svc.errTotal++;
      throw new NetError('EPARTITION', `network partition: ${from} ✕ ${to}`);
    }
    const extra = this.latency.get(to) || 0;
    const timeoutMs = opts && opts.timeoutMs;
    const work = async () => {
      if (extra) await sleep(extra * (0.75 + Math.random() * 0.5));
      return fn();
    };
    try {
      let r;
      if (timeoutMs) {
        let timer;
        r = await Promise.race([
          work(),
          new Promise((_, rej) => {
            timer = setTimeout(() => rej(new NetError('ETIMEDOUT', `${from}→${to} timed out after ${timeoutMs}ms`)), timeoutMs);
          }),
        ]).finally(() => clearTimeout(timer));
      } else r = await work();
      svc.lat.record(performance.now() - t0);
      return r;
    } catch (e) {
      svc.lat.record(performance.now() - t0);
      svc.errors.mark();
      svc.errTotal++;
      throw e;
    }
  }
}

module.exports = { Net, NetError };
