'use strict';
/*
 * Server-Sent Events stream: GET /api/stream.
 *
 * One frame is serialised per tick and written to every client (serialise once, fan out N times). Frames are
 * deltas: only drivers/trips that changed since the last tick, with coordinates quantised to grid units ×100 —
 * thousands of drivers cost a few KB per frame. A full keyframe is sent on connect, every 5 s, and to any client
 * that fell behind (slow consumer → we skip frames instead of buffering unboundedly, then resync with a keyframe).
 */
const city = require('./lib/city');
const { CORS } = require('./lib/http');
const { TERMINAL } = require('./services/trips');

const DRIVER_CODE = { idle: 0, offered: 1, enroute: 2, ontrip: 3, offline: 4 };
const TRIP_CODE = { REQUESTED: 0, MATCHING: 1, DRIVER_ASSIGNED: 2, DRIVER_ARRIVED: 3, IN_PROGRESS: 4, COMPLETED: 5, CANCELLED: 6, NO_DRIVERS: 7 };

const qx = (lng) => Math.round(city.gx(lng) * 100);
const qy = (lat) => Math.round(city.gy(lat) * 100);

function createStream(app, { tickMs = 200, sim } = {}) {
  const clients = new Set();
  let feedCursor = app.feed.length ? app.feed[app.feed.length - 1].ts : 0;
  let lastKey = 0;

  function driverTuple(out, d) {
    out.push(d.id, qx(d.lng), qy(d.lat), d.stale ? 5 : DRIVER_CODE[d.status]);
  }
  function tripTuple(t) {
    const d = t.driverId ? app.location.get(t.driverId) : null;
    return [t.id, TRIP_CODE[t.state], t.driverId || '', qx(t.pickup.lng), qy(t.pickup.lat), qx(t.dropoff.lng), qy(t.dropoff.lat), t.riderId || '', d ? 1 : 0];
  }

  function build(full) {
    const frame = { t: Date.now(), k: full ? 1 : 0 };
    const d = [];
    if (full) for (const x of app.location.drivers.values()) driverTuple(d, x);
    else
      for (const id of app.location.dirty) {
        const x = app.location.get(id);
        if (x) driverTuple(d, x);
      }
    frame.d = d;
    if (!full && app.location.removed.size) frame.dr = [...app.location.removed];
    const tr = [];
    if (full) {
      for (const t of app.trips.trips.values()) if (!TERMINAL.has(t.state)) tr.push(tripTuple(t));
    } else
      for (const id of app.trips.dirty) {
        const t = app.trips.get(id);
        if (t) tr.push(tripTuple(t));
      }
    frame.tr = tr;
    frame.sg = app.pricing.cells();
    return frame;
  }

  function tick() {
    const wantsKey = Date.now() - lastKey > 5000;
    const needKey = wantsKey || [...clients].some((c) => c.needKey);
    const delta = build(false);
    // drain change sets
    app.location.dirty.clear();
    app.location.removed.clear();
    app.trips.dirty.clear();
    if (!clients.size) return;
    const s = app.summary();
    if (sim) s.sim = sim.status();
    const newFeed = app.feed.filter((e) => e.ts > feedCursor);
    if (newFeed.length) feedCursor = newFeed[newFeed.length - 1].ts;
    delta.m = s;
    delta.ev = newFeed.slice(-30);
    const deltaStr = 'event: tick\ndata: ' + JSON.stringify(delta) + '\n\n';
    let keyStr = null;
    if (needKey) {
      const key = build(true);
      key.m = s;
      key.ev = delta.ev;
      keyStr = 'event: tick\ndata: ' + JSON.stringify(key) + '\n\n';
      if (wantsKey) lastKey = Date.now();
    }
    app.metrics.hist('stream.frame_bytes').record(deltaStr.length);
    for (const c of clients) {
      if (c.blocked) {
        app.metrics.mark('stream.frames_skipped');
        continue;
      }
      const str = c.needKey || wantsKey ? keyStr : deltaStr;
      c.needKey = false;
      const ok = c.res.write(str);
      if (!ok) {
        c.blocked = true;
        c.res.once('drain', () => {
          c.blocked = false;
          c.needKey = true;
        });
      }
    }
  }
  const timer = setInterval(() => {
    try {
      tick();
    } catch (e) {
      console.error('[stream]', e);
    }
  }, tickMs);
  timer.unref && timer.unref();

  function handler(req, res) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
      ...CORS,
    });
    res.write(`retry: 2000\nevent: hello\ndata: ${JSON.stringify({ tickMs, mode: 'single', clients: clients.size + 1 })}\n\n`);
    const c = { res, needKey: true, blocked: false };
    clients.add(c);
    const ping = setInterval(() => res.write(': ping\n\n'), 15000);
    req.on && req.on('close', () => {
      clearInterval(ping);
      clients.delete(c);
    });
    res.on('close', () => {
      clearInterval(ping);
      clients.delete(c);
    });
  }

  app.metrics.gauge('stream.clients', () => clients.size);
  return { handler, clients, stop: () => clearInterval(timer) };
}

module.exports = { createStream, DRIVER_CODE, TRIP_CODE };
