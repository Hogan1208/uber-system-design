'use strict';
/*
 * City simulator: drivers that physically drive along the road graph and riders that request rides — all through
 * the public API (direct in-process dispatch or real HTTP), so every simulated action exercises the real services.
 *
 * The simulator is "the physical world": it knows where cars truly are. The services only know what drivers
 * report every `locationIntervalMs` — exactly the gap between ground truth and the system's view you get in
 * production (and the reason ETAs and dispatch decisions are made on slightly stale data).
 */
const city = require('../lib/city');
const { rng, gauss } = require('../lib/util');

const PRESETS = {
  one: { drivers: 1, riderRate: 0.05 },
  small: { drivers: 25, riderRate: 0.3 },
  city: { drivers: 300, riderRate: 2 },
  busy: { drivers: 2000, riderRate: 15 },
  mega: { drivers: 6000, riderRate: 50 },
};

class Simulator {
  constructor(app, client, opts = {}) {
    this.app = app;
    this.client = client;
    this.rand = rng(opts.seed || 42);
    this.config = {
      drivers: 300,
      riderRate: 2,
      timeScale: 8, // city seconds per real second (cars move 8× faster so trips finish while you watch)
      transport: 'direct',
      acceptRate: 0.9,
      locationIntervalMs: 1000,
      paused: false,
      riderCancelRate: 0.08,
      duplicateRequestRate: 0.03,
      useQuotes: true,
      chaseSurge: 0.4,
      ...(opts.config || {}),
    };
    this.client.transport = this.config.transport;
    this.drivers = new Map();
    this.riders = new Map();
    this.nextDriver = 0;
    this.nextRider = 0;
    this.riderDebt = 0;
    this.concertUntil = 0;
    this.concertMult = 10;
    this.inflight = 0;
    this.last = Date.now();
    this.stats = { requests: 0, errors: 0, replays: 0, cancels: 0 };
    app.matching.events.on('offer', (o) => this.onOffer(o));
    app.tripListeners.add((ev) => this.onTripEvent(ev));
    this.timer = setInterval(() => {
      try {
        this.tick();
      } catch (e) {
        console.error('[sim]', e);
      }
    }, 100);
    this.timer.unref && this.timer.unref();
  }

  /* ---------------- control ---------------- */
  configure(body) {
    const applied = {};
    const simKeys = Object.keys(this.config);
    for (const [k, v] of Object.entries(body)) {
      if (simKeys.includes(k)) {
        this.config[k] = typeof this.config[k] === 'number' ? Math.max(0, Number(v) || 0) : typeof this.config[k] === 'boolean' ? !!v : v;
        applied[k] = this.config[k];
      } else if (k in this.app.config) {
        const cur = this.app.config[k];
        this.app.config[k] = typeof cur === 'number' ? Number(v) : typeof cur === 'boolean' ? !!v : v;
        applied[k] = this.app.config[k];
        if (k === 'failoverMs') this.app.matching.setFailoverMs(this.app.config.failoverMs);
      }
    }
    this.config.drivers = Math.min(20000, Math.round(this.config.drivers));
    this.config.riderRate = Math.min(1000, this.config.riderRate);
    this.config.locationIntervalMs = Math.max(100, this.config.locationIntervalMs);
    this.client.transport = this.config.transport;
    if (Object.keys(applied).length) this.app.note('config', 'config: ' + Object.entries(applied).map(([k, v]) => `${k}=${v}`).join(', '));
    return applied;
  }
  preset(name) {
    const p = PRESETS[name];
    if (!p) return { error: 'unknown preset', presets: Object.keys(PRESETS) };
    this.configure(p);
    return { preset: name, ...p };
  }
  concert(durationSec, mult) {
    this.concertUntil = Date.now() + durationSec * 1000;
    this.concertMult = mult;
    this.app.note('chaos', `🎤 Concert ends at the Stadium — demand ×${mult} for ${durationSec}s`);
    return { concertUntil: this.concertUntil, multiplier: mult };
  }
  status() {
    return {
      ...this.config,
      simDrivers: this.drivers.size,
      waitingRiders: this.riders.size,
      concertRemainingSec: Math.max(0, Math.round((this.concertUntil - Date.now()) / 1000)),
      inflight: this.inflight,
      stats: this.stats,
    };
  }
  resetWorld() {
    this.drivers.clear();
    this.riders.clear();
  }

  /* ---------------- main loop ---------------- */
  tick() {
    const now = Date.now();
    const dt = Math.min(0.5, (now - this.last) / 1000);
    this.last = now;
    if (this.config.paused) return;
    this.reconcileDriverCount();
    const citySec = dt * this.config.timeScale;
    const interval = this.config.locationIntervalMs;
    for (const d of this.drivers.values()) {
      this.move(d, citySec);
      if (now - d.lastSent >= interval) {
        d.lastSent = now;
        this.report(d);
      }
    }
    // Rider arrivals: Poisson process at riderRate (+ concert spike at the stadium).
    let rate = this.config.riderRate;
    const concert = now < this.concertUntil;
    if (concert) rate += Math.max(3, this.config.riderRate * this.concertMult);
    this.riderDebt += rate * dt;
    let spawn = Math.floor(this.riderDebt);
    this.riderDebt -= spawn;
    spawn = Math.min(spawn, 200);
    for (let i = 0; i < spawn && this.inflight < 2000; i++) this.spawnRider(concert && this.rand() < 0.85);
    for (const r of this.riders.values()) {
      if (now > r.giveUpAt && !r.cancelling) {
        r.cancelling = true;
        this.cancelRide(r);
      }
      if (now - r.t0 > 180000) this.riders.delete(r.id);
    }
  }

  reconcileDriverCount() {
    const want = this.config.drivers;
    let n = this.drivers.size;
    let budget = 500; // ramp gradually so a jump to 10k drivers doesn't freeze the event loop
    while (n < want && budget-- > 0) {
      this.addDriver();
      n++;
    }
    if (n > want) {
      for (const d of this.drivers.values()) {
        if (n <= want || budget-- <= 0) break;
        if (d.state !== 'idle') continue;
        this.drivers.delete(d.id);
        this.app.location.remove(d.id);
        n--;
      }
    }
  }

  addDriver() {
    const id = 'sim-d' + this.nextDriver++;
    const node = this.randomNode(this.rand() < 0.5);
    const d = { id, node, next: -1, dir: -1, prog: 0, path: null, pi: 0, x: city.nodeX(node), y: city.nodeY(node), state: 'idle', tripId: null, seq: 0, lastSent: Date.now() - this.rand() * this.config.locationIntervalMs, onArrive: null, waitUntil: 0 };
    this.drivers.set(id, d);
    this.report(d);
  }

  randomNode(nearHotspot) {
    if (nearHotspot) {
      const h = this.pickHotspot();
      const x = Math.round(h.x + gauss(this.rand) * h.sigma);
      const y = Math.round(h.y + gauss(this.rand) * h.sigma);
      return city.nodeIndex(Math.max(0, Math.min(city.W - 1, x)), Math.max(0, Math.min(city.H - 1, y)));
    }
    return (this.rand() * city.N) | 0;
  }
  pickHotspot() {
    let u = this.rand();
    for (const h of city.HOTSPOTS) {
      u -= h.weight;
      if (u <= 0) return h;
    }
    return city.HOTSPOTS[0];
  }

  /* ---------------- driving ---------------- */
  setRoute(d, target, onArrive) {
    const r = city.route(d.next >= 0 && d.prog > 0.5 ? d.next : d.node, target, true);
    if (d.next >= 0 && d.prog > 0.5) {
      d.node = d.next;
      d.x = city.nodeX(d.node);
      d.y = city.nodeY(d.node);
    }
    d.next = -1;
    d.prog = 0;
    d.path = r ? r.path : [d.node];
    d.pi = 0;
    d.onArrive = onArrive || null;
  }
  move(d, citySec) {
    if (d.waitUntil > Date.now()) return;
    if (!d.path || d.pi >= d.path.length - 1) {
      if (d.path) {
        d.path = null;
        const cb = d.onArrive;
        d.onArrive = null;
        if (cb) return cb();
      }
      if (d.state === 'idle') this.cruise(d);
      return;
    }
    let remaining = citySec;
    while (remaining > 0 && d.pi < d.path.length - 1) {
      const a = d.path[d.pi],
        b = d.path[d.pi + 1];
      let dir = -1;
      for (let k = 0; k < 4; k++) if (city.nb[a * 4 + k] === b) dir = k;
      const edgeSec = dir >= 0 ? city.weight[a * 4 + dir] : 30;
      const left = (1 - d.prog) * edgeSec;
      if (remaining >= left) {
        remaining -= left;
        d.pi++;
        d.prog = 0;
        d.node = b;
      } else {
        d.prog += remaining / edgeSec;
        remaining = 0;
      }
    }
    const a = d.path[d.pi],
      b = d.path[Math.min(d.pi + 1, d.path.length - 1)];
    d.next = b;
    d.x = city.nodeX(a) + (city.nodeX(b) - city.nodeX(a)) * d.prog;
    d.y = city.nodeY(a) + (city.nodeY(b) - city.nodeY(a)) * d.prog;
  }
  /** Idle drivers wander; some head towards the highest nearby surge (supply responds to price). */
  cruise(d) {
    let target = -1;
    if (this.app.pricing.surge.size && this.rand() < this.config.chaseSurge) {
      let best = null;
      for (const [cell, m] of this.app.pricing.surge) {
        const c = city.cellCenter(cell);
        const dist = Math.hypot(city.gx(c.lng) - d.x, city.gy(c.lat) - d.y);
        if (dist < 20 && (!best || m / (1 + dist / 10) > best.score)) best = { score: m / (1 + dist / 10), c };
      }
      if (best) target = city.snap(best.c.lat, best.c.lng);
    }
    if (target < 0) {
      const x = Math.max(0, Math.min(city.W - 1, Math.round(d.x + (this.rand() - 0.5) * 16)));
      const y = Math.max(0, Math.min(city.H - 1, Math.round(d.y + (this.rand() - 0.5) * 16)));
      target = city.nodeIndex(x, y);
    }
    this.setRoute(d, target);
  }
  report(d) {
    d.seq++;
    const body = { lat: city.latOf(d.y), lng: city.lngOf(d.x), seq: d.seq, source: 'sim' };
    this.client.post(`/api/drivers/${d.id}/location`, body).catch(() => {});
  }

  /* ---------------- offers & trips (driver side) ---------------- */
  onOffer(o) {
    const d = this.drivers.get(o.driverId);
    if (!d) return;
    const think = 300 + this.rand() * 1500;
    setTimeout(async () => {
      if (!this.drivers.has(d.id)) return;
      const accept = this.rand() < this.config.acceptRate;
      const res = await this.client.post(`/api/offers/${o.id}/${accept ? 'accept' : 'decline'}`, { driverId: d.id });
      if (!accept || res.status !== 200) return;
      const trip = res.body.trip;
      if (d.state !== 'idle' && this.app.config.casEnabled !== false) return;
      d.state = 'toPickup';
      d.tripId = trip.id;
      this.setRoute(d, city.snap(trip.pickup.lat, trip.pickup.lng), () => this.arrived(d, trip));
    }, think).unref();
  }
  async arrived(d, trip) {
    if (d.tripId !== trip.id) return;
    d.state = 'waiting';
    const r1 = await this.client.post(`/api/trips/${trip.id}/arrive`, { driverId: d.id });
    if (r1.status !== 200) return this.free(d);
    const rider = this.riders.get(trip.riderId);
    d.waitUntil = Date.now() + 800 + this.rand() * 1200; // rider walks to the car
    setTimeout(async () => {
      if (d.tripId !== trip.id) return;
      const r2 = await this.client.post(`/api/trips/${trip.id}/start`, { driverId: d.id });
      if (r2.status !== 200) return this.free(d);
      if (rider) this.riders.delete(rider.id);
      d.state = 'onTrip';
      this.setRoute(d, city.snap(trip.dropoff.lat, trip.dropoff.lng), async () => {
        if (d.tripId !== trip.id) return;
        await this.client.post(`/api/trips/${trip.id}/end`, { driverId: d.id });
        this.free(d);
      });
    }, 2000).unref();
  }
  free(d) {
    d.state = 'idle';
    d.tripId = null;
    d.waitUntil = 0;
    d.path = null;
  }
  onTripEvent(ev) {
    if (ev.type === 'CANCELLED' && ev.driverId) {
      const d = this.drivers.get(ev.driverId);
      if (d && d.tripId === ev.tripId) this.free(d);
    }
    if (ev.type === 'NO_DRIVERS' || ev.type === 'CANCELLED') this.riders.delete(ev.riderId);
  }

  /* ---------------- riders ---------------- */
  async spawnRider(atConcert) {
    const id = 'sim-r' + this.nextRider++;
    let o;
    if (atConcert) {
      const st = city.HOTSPOTS.find((h) => h.name === 'Stadium');
      o = city.nodeIndex(Math.max(0, Math.min(city.W - 1, Math.round(st.x + gauss(this.rand) * 1.2))), Math.max(0, Math.min(city.H - 1, Math.round(st.y + gauss(this.rand) * 1.2))));
    } else o = this.randomNode(this.rand() < 0.7);
    let dst = this.randomNode(this.rand() < 0.5);
    for (let i = 0; i < 5 && Math.abs(city.nodeX(dst) - city.nodeX(o)) + Math.abs(city.nodeY(dst) - city.nodeY(o)) < 8; i++) dst = this.randomNode(false);
    const jitter = () => (this.rand() - 0.5) * 0.3;
    const pickup = { lat: city.latOf(city.nodeY(o) + jitter()), lng: city.lngOf(city.nodeX(o) + jitter()) };
    const dropoff = { lat: city.nodeLat(dst), lng: city.nodeLng(dst) };
    this.inflight++;
    this.stats.requests++;
    try {
      let quoteToken;
      if (this.config.useQuotes) {
        const est = await this.client.post('/api/fare-estimate', { riderId: id, pickup, dropoff });
        if (est.status === 200) quoteToken = est.body.token;
      }
      const key = 'idem-' + id;
      const body = { riderId: id, pickup, dropoff, quoteToken };
      const res = await this.client.post('/api/rides', body, { 'Idempotency-Key': key });
      if (res.status !== 201 && res.status !== 200) {
        this.stats.errors++;
        return;
      }
      if (this.rand() < this.config.duplicateRequestRate) {
        // A flaky mobile network makes the app retry the same request: must not create a second trip.
        setTimeout(() => this.client.post('/api/rides', body, { 'Idempotency-Key': key }).then((r) => r.status === 200 && this.stats.replays++), 300).unref();
      }
      const patience = 15000 + this.rand() * 45000;
      this.riders.set(id, { id, tripId: res.body.trip.id, t0: Date.now(), giveUpAt: this.rand() < this.config.riderCancelRate ? Date.now() + patience : Infinity });
    } catch (e) {
      this.stats.errors++;
    } finally {
      this.inflight--;
    }
  }
  async cancelRide(r) {
    const t = this.app.trips.get(r.tripId);
    if (!t || !['REQUESTED', 'MATCHING', 'DRIVER_ASSIGNED'].includes(t.state)) return;
    const res = await this.client.post(`/api/trips/${r.tripId}/cancel`, { by: 'rider' });
    if (res.status === 200) this.stats.cancels++;
    this.riders.delete(r.id);
  }
  stop() {
    clearInterval(this.timer);
  }
}

module.exports = { Simulator, PRESETS };
