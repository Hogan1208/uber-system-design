'use strict';
/*
 * Payments: authorize when a driver is assigned, capture when the trip completes.
 *
 * The interesting failure is the TIMEOUT: our call to the PSP times out, but the PSP actually moved the money.
 * Retrying is necessary (otherwise we lose revenue) and dangerous (otherwise we double-charge). The fix is an
 * idempotency key that the PSP dedupes on (Stripe's `Idempotency-Key`, Adyen's `reference`): with it, a retry
 * returns the original result. Toggle `paymentIdempotency` to watch double charges appear/disappear.
 */
const crypto = require('node:crypto');
const { sleep } = require('../lib/util');

const IN_PROGRESS = Object.freeze({ inProgress: true });

/** A deliberately unreliable payment service provider. */
class FakePSP {
  constructor({ config, metrics }) {
    this.config = config;
    this.metrics = metrics;
    this.idem = new Map(); // PSP-side idempotency store: key -> result
    this.moneyMoved = new Map(); // "trip:op" -> number of real charges
    this.doubleCharges = 0;
  }
  async charge({ key, tripId, op, amount, useIdem }) {
    const c = this.config;
    if (c.pspOutage) {
      await sleep(30);
      const e = new Error('PSP unavailable (503)');
      e.code = 'PSP_UNAVAILABLE';
      throw e;
    }
    if (useIdem && this.idem.has(key)) {
      const prev = this.idem.get(key);
      if (prev === IN_PROGRESS) {
        // Like Stripe: a concurrent request with the same key gets 409 instead of a second charge.
        const e = new Error('a request with this idempotency key is still in progress (409)');
        e.code = 'PSP_IN_PROGRESS';
        throw e;
      }
      this.metrics.mark('psp.idempotent_replays');
      return { ...prev, replayed: true };
    }
    if (useIdem) this.idem.set(key, IN_PROGRESS);
    const slow = Math.random() < (c.pspTimeoutRate || 0);
    await sleep(slow ? 1500 : (c.pspLatencyMs || 60) * (0.5 + Math.random()));
    if (Math.random() < (c.pspFailureRate || 0)) {
      if (useIdem) this.idem.delete(key);
      const e = new Error('card declined / processor error');
      e.code = 'PSP_DECLINED';
      throw e;
    }
    // Money moves here — even if the caller already gave up waiting.
    const k = tripId + ':' + op;
    const n = (this.moneyMoved.get(k) || 0) + 1;
    this.moneyMoved.set(k, n);
    if (n > 1) {
      this.doubleCharges++;
      this.metrics.mark('psp.double_charges');
    }
    if (this.moneyMoved.size > 100000) this.moneyMoved.delete(this.moneyMoved.keys().next().value);
    const result = { pspRef: 'ch_' + crypto.randomBytes(5).toString('hex'), status: 'succeeded', amount, op };
    if (useIdem) {
      this.idem.set(key, result);
      if (this.idem.size > 100000) this.idem.delete(this.idem.keys().next().value);
    }
    return result;
  }
}

class PaymentService {
  constructor({ metrics, net, tracer, config }) {
    this.metrics = metrics;
    this.net = net;
    this.tracer = tracer;
    this.config = config;
    this.psp = new FakePSP({ config, metrics });
    this.payments = new Map(); // tripId -> record
    metrics.gauge('payments.double_charges', () => this.psp.doubleCharges);
  }

  record(tripId) {
    let p = this.payments.get(tripId);
    if (!p) {
      p = { tripId, state: 'none', authorized: 0, captured: 0, attempts: 0, refs: [] };
      this.payments.set(tripId, p);
      if (this.payments.size > 50000) this.payments.delete(this.payments.keys().next().value);
    }
    return p;
  }

  /** Call the PSP with timeout + retries (exponential backoff with jitter). */
  async callPsp(tripId, op, amount) {
    const useIdem = this.config.paymentIdempotency !== false;
    const key = `${tripId}:${op}`;
    const maxAttempts = 5;
    let lastErr;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const p = this.record(tripId);
      p.attempts++;
      const t0 = performance.now();
      try {
        const r = await this.net.call('payments', 'psp', () => this.psp.charge({ key, tripId, op, amount, useIdem }), { timeoutMs: 800 });
        this.metrics.hist('payments.psp_ms').record(performance.now() - t0);
        this.tracer.add(tripId, 'payments', `${op} ok`, `attempt ${attempt}, ${r.pspRef}${r.replayed ? ' (PSP idempotent replay)' : ''}`, performance.now() - t0);
        return r;
      } catch (e) {
        lastErr = e;
        const code = e.code || 'ERR';
        if (code === 'ETIMEDOUT') this.metrics.mark('payments.psp_timeouts');
        this.metrics.mark('payments.retries');
        this.tracer.add(tripId, 'payments', `${op} failed`, `attempt ${attempt}: ${code}${code === 'ETIMEDOUT' ? ' (outcome UNKNOWN — PSP may have charged)' : ''}`, performance.now() - t0);
        if (code === 'PSP_DECLINED' && attempt >= 2) break; // hard declines aren't worth hammering
        if (attempt < maxAttempts) await sleep(200 * 2 ** (attempt - 1) * (0.75 + Math.random() * 0.5));
      }
    }
    throw lastErr;
  }

  async authorize(tripId, amount) {
    const p = this.record(tripId);
    if (p.state === 'authorized' || p.state === 'captured' || p.state === 'authorizing') return p; // idempotent consumer
    p.state = 'authorizing';
    try {
      const r = await this.callPsp(tripId, 'authorize', amount);
      p.state = 'authorized';
      p.authorized = amount;
      p.refs.push(r.pspRef);
      this.metrics.mark('payments.ok');
      this.metrics.mark('payments.auth_ok');
    } catch (e) {
      p.state = 'auth_failed';
      this.metrics.mark('payments.failed');
      this.metrics.mark('payments.auth_failed');
    }
    return p;
  }

  async capture(tripId, amount) {
    const p = this.record(tripId);
    if (p.state === 'captured' || p.state === 'capturing') return p;
    p.state = 'capturing';
    try {
      const r = await this.callPsp(tripId, 'capture', amount);
      p.state = 'captured';
      p.captured = amount;
      p.refs.push(r.pspRef);
      this.metrics.mark('payments.ok');
      this.metrics.mark('payments.capture_ok');
    } catch (e) {
      // Production: park in a retry queue / dunning flow; the ride already happened, so never block the rider.
      p.state = 'capture_failed';
      this.metrics.mark('payments.failed');
      this.metrics.mark('payments.capture_failed');
    }
    return p;
  }

  /** trip-events consumer (group "payments"). */
  handleTripEvent(ev) {
    if (ev.type === 'DRIVER_ASSIGNED') return this.authorize(ev.tripId, Math.round(ev.fare * 1.2 * 100) / 100);
    if (ev.type === 'COMPLETED') return this.capture(ev.tripId, ev.fare);
    if (ev.type === 'CANCELLED') {
      const p = this.payments.get(ev.tripId);
      if (p && p.state === 'authorized') p.state = 'voided';
    }
  }

  successRatio() {
    const ok = this.metrics.meter('payments.ok').rate();
    const bad = this.metrics.meter('payments.failed').rate();
    return ok + bad ? ok / (ok + bad) : 1;
  }
  clear() {
    this.payments.clear();
    // psp.idem is deliberately kept: it is the PSP's state, not ours (and wiping it mid-flight would itself cause double charges).
    this.psp.moneyMoved.clear();
    this.psp.doubleCharges = 0;
  }
}

module.exports = { PaymentService, FakePSP };
