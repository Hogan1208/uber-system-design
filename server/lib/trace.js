'use strict';
/*
 * Minimal distributed-trace store. Each trip gets a timeline of spans/events emitted by the services it touched
 * (gateway → pricing → trips → bus → matching → geo → eta → offers → payments …). The dashboard renders it as a
 * waterfall, the same mental model as Jaeger/Zipkin traces keyed by a trace id that rides along with the request.
 */
class Tracer {
  constructor(maxTraces = 20000, maxEvents = 80) {
    this.traces = new Map(); // traceId -> [{ts, svc, ev, detail, ms}]
    this.maxTraces = maxTraces;
    this.maxEvents = maxEvents;
  }
  add(traceId, svc, ev, detail, ms) {
    if (!traceId) return;
    let t = this.traces.get(traceId);
    if (!t) {
      if (this.traces.size >= this.maxTraces) this.traces.delete(this.traces.keys().next().value);
      this.traces.set(traceId, (t = []));
    }
    if (t.length >= this.maxEvents) t.splice(1, 1); // keep the first event (request start)
    const e = { ts: Date.now(), svc, ev };
    if (detail !== undefined) e.detail = detail;
    if (ms !== undefined) e.ms = Math.round(ms * 100) / 100;
    t.push(e);
  }
  get(traceId) {
    return this.traces.get(traceId) || [];
  }
  clear() {
    this.traces.clear();
  }
}
module.exports = { Tracer };
