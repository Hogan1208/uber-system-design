/* Module 10 — Matching & Dispatch (DISCO-style) */
(function () {
  const { c, sim } = CA;

  const CODE = {
    luaReserve: `
-- reserve_driver.lua : atomic "offer lock" on the authoritative driver record.
-- KEYS[1] = driver:{id}   ARGV = expected_version, rider_id, offer_id, lease_ms
local state   = redis.call('HGET', KEYS[1], 'state')
local version = tonumber(redis.call('HGET', KEYS[1], 'version') or '0')
if state ~= 'OPEN' then return {0, 'NOT_OPEN', state} end
if version ~= tonumber(ARGV[1]) then return {0, 'STALE_VERSION', tostring(version)} end
redis.call('HSET', KEYS[1], 'state', 'OFFERED', 'offer_id', ARGV[3], 'rider', ARGV[2],
           'version', version + 1)
-- lease: if the matcher dies, the offer expires on its own
redis.call('SET', KEYS[1] .. ':lease', ARGV[3], 'PX', tonumber(ARGV[4]))
return {1, 'OK', tostring(version + 1)}`,
    goOffer: `
// One offer round for one rider. The matcher owns this goroutine; the *lease* owns the driver.
func (m *Matcher) offer(ctx context.Context, req *Request, cands []Candidate) (*Assignment, error) {
	for _, cand := range cands { // ranked by pickup ETA (+ penalties)
		offerID := uuid.New()
		ok, newVer, err := m.supply.Reserve(ctx, cand.DriverID, cand.Version, req.ID, offerID, 20*time.Second)
		if err != nil || !ok {
			m.metrics.Inc("reserve_conflict") // someone else got this driver: try next, no harm done
			continue
		}
		m.push.SendOffer(cand.DriverID, Offer{ID: offerID, Rider: req.ID, PickupETA: cand.ETA, ExpiresIn: 15 * time.Second})

		select {
		case resp := <-m.responses(offerID):
			if resp.Accepted && m.supply.CommitOffer(cand.DriverID, offerID, newVer) { // CAS: OFFERED(v) -> DISPATCHED
				return &Assignment{Driver: cand.DriverID, Rider: req.ID, ETA: cand.ETA}, nil
			}
			m.supply.Release(cand.DriverID, offerID, newVer) // decline: back to OPEN, version++
			req.Exclude(cand.DriverID)
		case <-time.After(15 * time.Second):
			m.supply.Release(cand.DriverID, offerID, newVer) // late "accept" will now fail the CAS
			m.metrics.Inc("offer_timeout")
		case <-ctx.Done():
			return nil, ctx.Err() // lease expiry frees the driver even if we never release
		}
	}
	return nil, ErrNoSupply // caller widens radius / re-queues into next batch
}`,
    pyHungarian: `
def hungarian(cost):
    """Min-cost assignment, rows <= cols. O(n^2 m). Returns col index for each row.
    Shortest augmenting paths with dual potentials u (rows) and v (cols)."""
    n, m, INF = len(cost), len(cost[0]), float("inf")
    u, v = [0.0] * (n + 1), [0.0] * (m + 1)
    p, way = [0] * (m + 1), [0] * (m + 1)          # p[j] = row matched to col j (1-based)
    for i in range(1, n + 1):
        p[0], j0 = i, 0
        minv, used = [INF] * (m + 1), [False] * (m + 1)
        while True:                                 # grow a shortest-path tree from row i
            used[j0] = True
            i0, delta, j1 = p[j0], INF, 0
            for j in range(1, m + 1):
                if not used[j]:
                    cur = cost[i0 - 1][j - 1] - u[i0] - v[j]   # reduced cost
                    if cur < minv[j]:
                        minv[j], way[j] = cur, j0
                    if minv[j] < delta:
                        delta, j1 = minv[j], j
            for j in range(m + 1):                  # update potentials
                if used[j]:
                    u[p[j]] += delta; v[j] -= delta
                else:
                    minv[j] -= delta
            j0 = j1
            if p[j0] == 0:
                break                               # reached a free column
        while j0:                                   # flip the augmenting path
            j1 = way[j0]; p[j0] = p[j1]; j0 = j1
    ans = [-1] * n
    for j in range(1, m + 1):
        if p[j]:
            ans[p[j] - 1] = j - 1
    return ans`,
    pyBatch: `
import numpy as np
from scipy.optimize import linear_sum_assignment

UNMATCHED = 1800.0   # seconds: cost of leaving a rider for the next batch

def match_batch(riders, drivers, eta):            # eta(d, r) -> seconds (routing engine, many-to-many)
    R, D = len(riders), len(drivers)
    cost = np.full((R, D + R), 1e9)               # extra R "dummy" columns = stay unmatched
    for i, r in enumerate(riders):
        for j, d in enumerate(drivers):
            t = eta(d, r)
            if t <= r.max_pickup_eta and d.id not in r.excluded:
                cost[i, j] = t + penalty(d, r)     # en-route, fairness, product, destination filters
        cost[i, D + i] = UNMATCHED
    rows, cols = linear_sum_assignment(cost)      # Hungarian-family (Jonker-Volgenant variant)
    return [(riders[i], drivers[j]) for i, j in zip(rows, cols) if j < D]`,
    javaFsm: `
enum TripState { REQUESTED, MATCHING, OFFERED, ACCEPTED, DRIVER_EN_ROUTE, ARRIVED, ON_TRIP, COMPLETED,
                 RIDER_CANCELLED, DRIVER_CANCELLED, NO_SUPPLY }

static final Map<TripState, Set<TripState>> ALLOWED = Map.of(
  REQUESTED,       Set.of(MATCHING, RIDER_CANCELLED),
  MATCHING,        Set.of(OFFERED, NO_SUPPLY, RIDER_CANCELLED),
  OFFERED,         Set.of(ACCEPTED, MATCHING /* decline/timeout */, RIDER_CANCELLED),
  ACCEPTED,        Set.of(DRIVER_EN_ROUTE, RIDER_CANCELLED, DRIVER_CANCELLED),
  DRIVER_EN_ROUTE, Set.of(ARRIVED, RIDER_CANCELLED, DRIVER_CANCELLED /* -> back to MATCHING */),
  ARRIVED,         Set.of(ON_TRIP, RIDER_CANCELLED /* no-show fee */),
  ON_TRIP,         Set.of(COMPLETED));

// Every transition = conditional write: UPDATE ... SET state=?, version=version+1
//                                       WHERE trip_id=? AND state=? AND version=?
boolean transition(Trip t, TripState to) {
  if (!ALLOWED.getOrDefault(t.state, Set.of()).contains(to)) throw new IllegalTransition(t.state, to);
  return store.compareAndSet(t.id, t.state, t.version, to);   // false => someone else moved it: reload
}`,
    pyInsertion: `
def best_insertion(route, pickup, dropoff, eta, max_detour=1.4):
    """route = [stops] already promised to riders on board. Try every (i <= j) position pair:
    O(n^2) candidate routes, each checked against every rider's detour constraint."""
    best, best_cost = None, float("inf")
    for i in range(1, len(route) + 1):
        for j in range(i, len(route) + 1):
            cand = route[:i] + [pickup] + route[i:j] + [dropoff] + route[j:]
            if not all(eta.trip_time(cand, r) <= max_detour * r.direct_time for r in riders(cand)):
                continue                                   # someone's ride got too long
            added = eta.route_time(cand) - eta.route_time(route)
            if added < best_cost:
                best, best_cost = cand, added
    return best, best_cost`,
    yamlDispatch: `
dispatch:
  batch_window_ms: 2000            # collect requests, solve, offer (per cell-shard)
  candidate:
    initial_k_ring: 2              # H3 res 9 ~ 0.5 km
    expand_schedule_s: [0, 10, 25, 45]   # widen search radius over time, not all at once
    max_k_ring: 12                 # ~3 km at res 9; beyond -> NO_SUPPLY / suggest other product
    max_candidates: 40             # sent to ETA service (one-to-many)
  offer:
    timeout_s: 15
    lease_s: 20                    # > timeout: offer can't outlive the lease
    max_rounds: 4
  objective:
    eta_weight: 1.0
    unmatched_penalty_s: 1800
    en_route_driver_penalty_s: 60  # prefer free drivers slightly
    fairness_wait_bonus_per_s: 0.5 # long-waiting riders get priority next round`,
  };

  /* ---------------- shared world: a 10 km x 5 km city with a river and two bridges ---------------- */
  const MW = 10000, MH = 5000, RIVER_X = 5000, RIVER_W = 220, BRIDGES = [1300, 3700];
  const SPEED = 8.5; // m/s ~ 30 km/h average urban speed incl. lights
  const side = (x) => (x < RIVER_X ? 0 : 1);
  function roadDist(ax, ay, bx, by) {
    if (side(ax) === side(bx)) return Math.abs(ax - bx) + Math.abs(ay - by); // Manhattan street grid
    let best = Infinity;
    for (const b of BRIDGES) { const d = Math.abs(ay - b) + Math.abs(ax - bx) + Math.abs(b - by); if (d < best) best = d; }
    return best;
  }
  const etaSec = (ax, ay, bx, by) => roadDist(ax, ay, bx, by) / SPEED + 20; // +20 s: turns, pulling over
  function routeWaypoints(ax, ay, bx, by) {
    if (side(ax) === side(bx)) return [{ x: bx, y: ay }, { x: bx, y: by }];
    let bb = BRIDGES[0], best = Infinity;
    for (const b of BRIDGES) { const d = Math.abs(ay - b) + Math.abs(b - by); if (d < best) { best = d; bb = b; } }
    return [{ x: ax, y: bb }, { x: bx, y: bb }, { x: bx, y: by }];
  }

  /* Hungarian algorithm (shortest augmenting path with potentials), rows <= cols. Returns col per row. */
  function hungarian(a, onRow) {
    const n = a.length, m = a[0].length, INF = 1e18;
    const u = new Float64Array(n + 1), v = new Float64Array(m + 1);
    const p = new Int32Array(m + 1), way = new Int32Array(m + 1);
    for (let i = 1; i <= n; i++) {
      p[0] = i; let j0 = 0;
      const minv = new Float64Array(m + 1).fill(INF), used = new Uint8Array(m + 1);
      do {
        used[j0] = 1;
        const i0 = p[j0]; let delta = INF, j1 = 0;
        for (let j = 1; j <= m; j++) {
          if (used[j]) continue;
          const cur = a[i0 - 1][j - 1] - u[i0] - v[j];
          if (cur < minv[j]) { minv[j] = cur; way[j] = j0; }
          if (minv[j] < delta) { delta = minv[j]; j1 = j; }
        }
        for (let j = 0; j <= m; j++) { if (used[j]) { u[p[j]] += delta; v[j] -= delta; } else minv[j] -= delta; }
        j0 = j1;
      } while (p[j0] !== 0);
      do { const j1 = way[j0]; p[j0] = p[j1]; j0 = j1; } while (j0);
      if (onRow) {
        const asg = new Array(n).fill(-1);
        for (let j = 1; j <= m; j++) if (p[j]) asg[p[j] - 1] = j - 1;
        onRow(i - 1, asg, Array.from(u.slice(1)), Array.from(v.slice(1)));
      }
    }
    const ans = new Array(n).fill(-1);
    for (let j = 1; j <= m; j++) if (p[j]) ans[p[j] - 1] = j - 1;
    return ans;
  }

  const S_IDLE = 0, S_OFFERED = 1, S_ENROUTE = 2, S_ONTRIP = 3;
  const STADIUM = { x: 2300, y: 3300 };

  /* Pure, headless dispatch simulator: the same engine drives the animation and "compare policies". */
  class MatchSim {
    constructor(o) {
      this.o = Object.assign({ policy: 'greedy', window: 5, rate: 25, drivers: 70, accept: 0.85, timeout: 15,
        workers: 2, lock: true, snapLag: 1.5, maxEta: 900, patience: 120, seed: 1 }, o);
      this.rnd = sim.rng(this.o.seed);
      this.t = 0; this.drivers = []; this.riders = []; this.rid = 0;
      this.nextArrival = this.expo(this.o.rate / 60);
      this.burst = null; this.lastBatch = 0; this.snap = null; this.snapT = -1e9;
      this.local = [];
      this.st = { requests: 0, matched: 0, cancelled: 0, offers: 0, declines: 0, timeouts: 0, late: 0, dd: 0, prevented: 0,
        etas: [], waits: [], idle: 0, total: 0, batches: 0, solveMs: 0 };
      this.events = [];
      for (let i = 0; i < this.o.drivers; i++) this.addDriver();
    }
    expo(rate) { return this.t - Math.log(1 - this.rnd()) / Math.max(rate, 1e-9); }
    gauss() { let u = 0; while (u === 0) u = this.rnd(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * this.rnd()); }
    clampX(x) { return Math.min(MW - 20, Math.max(20, x)); }
    clampY(y) { return Math.min(MH - 20, Math.max(20, y)); }
    addDriver() {
      const r = this.rnd(); let x, y;
      if (r < 0.35) { x = 7000 + this.gauss() * 1100; y = 2000 + this.gauss() * 900; }
      else if (r < 0.55) { x = 2600 + this.gauss() * 1000; y = 2800 + this.gauss() * 900; }
      else { x = this.rnd() * MW; y = this.rnd() * MH; }
      x = this.clampX(x); y = this.clampY(y);
      if (Math.abs(x - RIVER_X) < RIVER_W) x = RIVER_X + (x < RIVER_X ? -RIVER_W : RIVER_W);
      const a = this.rnd() * Math.PI * 2;
      this.drivers.push({ id: this.drivers.length, x, y, s: S_IDLE, rider: -1, vx: Math.cos(a) * 2, vy: Math.sin(a) * 2, wps: [], version: 0 });
    }
    spawnRider(at) {
      let x, y;
      if (at) { x = at.x + this.gauss() * 250; y = at.y + this.gauss() * 200; }
      else {
        const r = this.rnd();
        if (r < 0.5) { x = 7200 + this.gauss() * 900; y = 1900 + this.gauss() * 800; }
        else if (r < 0.75) { x = 2500 + this.gauss() * 900; y = 3000 + this.gauss() * 800; }
        else { x = this.rnd() * MW; y = this.rnd() * MH; }
      }
      x = this.clampX(x); y = this.clampY(y);
      if (Math.abs(x - RIVER_X) < RIVER_W) x = RIVER_X + (x < RIVER_X ? -RIVER_W : RIVER_W);
      let dx, dy;
      do { const a = this.rnd() * Math.PI * 2, L = 1200 + this.rnd() * 2800; dx = this.clampX(x + Math.cos(a) * L); dy = this.clampY(y + Math.sin(a) * L); } while (Math.abs(dx - RIVER_X) < RIVER_W);
      const id = this.rid++;
      this.riders.push({ id, x, y, dx, dy, t0: this.t, status: 'waiting', worker: id % this.o.workers, excluded: new Set(), driver: -1, phantomUntil: 0 });
      this.st.requests++;
    }
    concert() { this.burst = { until: this.t + 60, next: this.t, rate: 50 / 60 }; }
    ev(x, y, kind) { this.events.push({ x, y, t: this.t, kind }); }

    refreshSnapshot() {
      if (this.t - this.snapT < this.o.snapLag) return;
      this.snapT = this.t;
      this.snap = new Uint8Array(this.drivers.length);
      for (const d of this.drivers) this.snap[d.id] = d.s;
      this.local = []; for (let w = 0; w < this.o.workers; w++) this.local.push(new Set());
    }
    // what worker w BELIEVES is available: a stale snapshot + its own recent offers
    visibleIdle(w) {
      const out = [];
      const single = this.o.workers === 1;
      for (const d of this.drivers) {
        const s = single ? d.s : this.snap[d.id];
        if (s === S_IDLE && !this.local[w].has(d.id)) out.push(d);
      }
      return out;
    }
    tryOffer(w, r, d) {
      this.local[w].add(d.id);
      if (d.s !== S_IDLE) {
        if (this.o.lock) { this.st.prevented++; return false; }  // CAS on version failed: try the next one
        this.st.dd++; this.ev(d.x, d.y, 'dd');                  // no lock: driver gets a 2nd offer, one rider is ghosted
        r.status = 'phantom'; r.phantomUntil = this.t + this.o.timeout; r.driver = d.id;
        return true;
      }
      d.s = S_OFFERED; d.rider = r.id; d.version++;
      d.offerExpires = this.t + this.o.timeout;
      d.never = this.rnd() < 0.08;
      d.respondAt = this.t + 2 + -Math.log(1 - this.rnd()) * 4;
      d.willAccept = this.rnd() < this.o.accept;
      r.status = 'offered'; r.driver = d.id;
      this.st.offers++;
      return true;
    }
    riderById(id) { for (const r of this.riders) if (r.id === id) return r; return null; }

    resolveOffers() {
      for (const d of this.drivers) {
        if (d.s !== S_OFFERED) continue;
        const r = this.riderById(d.rider);
        if (!r) { d.s = S_IDLE; d.version++; continue; }
        if (!d.never && this.t >= d.respondAt && d.respondAt <= d.offerExpires) {
          if (d.willAccept) {
            d.s = S_ENROUTE; d.version++;
            d.wps = routeWaypoints(d.x, d.y, r.x, r.y);
            const eta = etaSec(d.x, d.y, r.x, r.y);
            this.st.etas.push([this.t, eta]); this.st.waits.push([this.t, this.t - r.t0]);
            this.st.matched++; r.status = 'matched';
          } else {
            d.s = S_IDLE; d.version++; r.excluded.add(d.id); r.status = 'waiting'; r.driver = -1; this.st.declines++;
          }
        } else if (this.t >= d.offerExpires) {
          d.s = S_IDLE; d.version++; r.excluded.add(d.id); r.status = 'waiting'; r.driver = -1; this.st.timeouts++;
          if (!d.never && d.willAccept) { this.st.late++; this.ev(d.x, d.y, 'late'); } // accept arrives after expiry → version check rejects it
        }
      }
    }

    dispatch() {
      const o = this.o;
      const waitingFor = (w) => this.riders.filter((r) => r.status === 'waiting' && r.worker === w);
      if (o.policy === 'greedy') {
        for (let w = 0; w < o.workers; w++) {
          const rs = waitingFor(w);
          if (!rs.length) continue;
          let pool = this.visibleIdle(w);
          for (const r of rs) {
            const cands = [];
            for (const d of pool) { if (r.excluded.has(d.id)) continue; const e = etaSec(d.x, d.y, r.x, r.y); if (e <= o.maxEta) cands.push([e, d]); }
            cands.sort((a, b) => a[0] - b[0]);
            for (const [, d] of cands) { if (this.tryOffer(w, r, d)) { pool = pool.filter((x) => x !== d); break; } pool = pool.filter((x) => x !== d); }
          }
        }
        return;
      }
      if (this.t - this.lastBatch < o.window) return;
      this.lastBatch = this.t; this.st.batches++;
      const t0 = (typeof performance !== 'undefined' ? performance.now() : 0);
      for (let w = 0; w < o.workers; w++) {
        const rs = waitingFor(w).sort((a, b) => a.t0 - b.t0).slice(0, 60);
        if (!rs.length) continue;
        let pool = this.visibleIdle(w);
        if (o.policy === 'batch-greedy') {
          for (const r of rs) {
            const cands = [];
            for (const d of pool) { if (r.excluded.has(d.id)) continue; const e = etaSec(d.x, d.y, r.x, r.y); if (e <= o.maxEta) cands.push([e, d]); }
            cands.sort((a, b) => a[0] - b[0]);
            for (const [, d] of cands) { const ok = this.tryOffer(w, r, d); pool = pool.filter((x) => x !== d); if (ok) break; }
          }
        } else {
          // candidate pruning: union of the 8 nearest drivers of each rider keeps the matrix small
          const keep = new Set();
          for (const r of rs) {
            const near = pool.map((d) => [etaSec(d.x, d.y, r.x, r.y), d]).filter((x) => x[0] <= o.maxEta && !r.excluded.has(x[1].id)).sort((a, b) => a[0] - b[0]).slice(0, 8);
            for (const [, d] of near) keep.add(d);
          }
          const ds = [...keep];
          if (!ds.length) continue;
          const PEN = o.maxEta * 2;
          const cost = rs.map((r, i) => {
            const row = ds.map((d) => { const e = etaSec(d.x, d.y, r.x, r.y); return e > o.maxEta || r.excluded.has(d.id) ? 1e7 : e; });
            for (let k = 0; k < rs.length; k++) row.push(k === i ? PEN : 1e7);
            return row;
          });
          const asg = hungarian(cost);
          asg.forEach((j, i) => { if (j >= 0 && j < ds.length && cost[i][j] < 1e7) this.tryOffer(w, rs[i], ds[j]); });
        }
      }
      if (typeof performance !== 'undefined') this.st.solveMs += performance.now() - t0;
    }

    move(dt) {
      for (const d of this.drivers) {
        if (d.s === S_ENROUTE || d.s === S_ONTRIP) {
          let left = SPEED * dt;
          while (left > 0 && d.wps.length) {
            const wp = d.wps[0]; const dx = wp.x - d.x, dy = wp.y - d.y; const dist = Math.hypot(dx, dy);
            if (dist <= left) { d.x = wp.x; d.y = wp.y; d.wps.shift(); left -= dist; } else { d.x += (dx / dist) * left; d.y += (dy / dist) * left; left = 0; }
          }
          if (!d.wps.length) {
            const r = this.riderById(d.rider);
            if (d.s === S_ENROUTE && r) { d.s = S_ONTRIP; r.status = 'ontrip'; d.wps = routeWaypoints(d.x, d.y, r.dx, r.dy); }
            else { d.s = S_IDLE; d.version++; if (r) this.riders.splice(this.riders.indexOf(r), 1); d.rider = -1; }
          }
        } else if (d.s === S_IDLE) {
          if (this.rnd() < 0.05 * dt) { const a = this.rnd() * Math.PI * 2; d.vx = Math.cos(a) * 2; d.vy = Math.sin(a) * 2; }
          const nx = d.x + d.vx * dt, ny = d.y + d.vy * dt;
          if (side(nx) !== side(d.x) || Math.abs(nx - RIVER_X) < RIVER_W || nx < 20 || nx > MW - 20) d.vx = -d.vx; else d.x = nx;
          if (ny < 20 || ny > MH - 20) d.vy = -d.vy; else d.y = ny;
        }
      }
    }

    step(dt) {
      this.t += dt;
      while (this.t >= this.nextArrival) { this.spawnRider(); this.nextArrival = this.expo(this.o.rate / 60); }
      if (this.burst) {
        while (this.burst && this.t >= this.burst.next) { this.spawnRider(STADIUM); this.burst.next = this.expo(this.burst.rate) - this.t + this.burst.next; if (this.burst.next > this.burst.until) this.burst = null; }
      }
      this.refreshSnapshot();
      this.resolveOffers();
      for (let i = this.riders.length - 1; i >= 0; i--) {
        const r = this.riders[i];
        if (r.status === 'phantom' && this.t >= r.phantomUntil) { r.status = 'waiting'; r.driver = -1; }
        if ((r.status === 'waiting' || r.status === 'phantom') && this.t - r.t0 > this.o.patience) {
          this.riders.splice(i, 1); this.st.cancelled++; this.ev(r.x, r.y, 'cancel');
        }
      }
      this.dispatch();
      this.move(dt);
      let idle = 0;
      for (const d of this.drivers) if (d.s === S_IDLE || d.s === S_OFFERED) idle++;
      this.st.idle += idle * dt; this.st.total += this.drivers.length * dt;
      if (this.events.length > 200) this.events = this.events.filter((e) => this.t - e.t < 6);
    }
    summary(since) {
      const sel = (arr) => arr.filter((x) => x[0] >= (since || 0)).map((x) => x[1]);
      const etas = sel(this.st.etas).sort((a, b) => a - b), waits = sel(this.st.waits);
      const avg = (a) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : 0);
      const resolved = this.st.matched + this.st.cancelled;
      return {
        avgEta: avg(etas), p90Eta: etas.length ? etas[Math.floor(etas.length * 0.9)] : 0, avgWait: avg(waits),
        matchRate: resolved ? this.st.matched / resolved : 1, unf: resolved ? this.st.cancelled / resolved : 0,
        idle: this.st.total ? this.st.idle / this.st.total : 0, n: etas.length,
      };
    }
  }

  CA.register({
    id: 'matching-dispatch',
    section: 'core',
    order: 100,
    title: 'Matching & Dispatch (DISCO-style)',
    level: 'Staff',
    minutes: 80,
    labs: 2,
    tags: ['dispatch', 'matching', 'Hungarian', 'batching', 'offers', 'CAS', 'leases', 'pooling', 'sharding'],
    summary: 'Turning "rider wants a car" into "this driver, now" in 1–3 seconds without double-dispatching anyone: objectives, candidate generation, ETA ranking, greedy vs batched assignment (Hungarian / min-cost flow), offer timeouts, CAS + leases, the dispatch state machine, pooling, airports, sharding and failure handling.',
    render(root, ctx) {
      root.innerHTML = `
<style>
  .m-matching-dispatch .md-row { display:flex; flex-wrap:wrap; gap:10px 18px; align-items:center; margin:8px 0; }
  .m-matching-dispatch .md-row label { display:flex; gap:6px; align-items:center; font-size:13px; }
  .m-matching-dispatch canvas.md-map { height:400px; }
  .m-matching-dispatch canvas.md-chart { height:200px; }
  .m-matching-dispatch canvas.mb-map { height:300px; }
  .m-matching-dispatch .md-legend { display:flex; flex-wrap:wrap; gap:14px; font-size:12px; opacity:.85; margin:4px 0 8px; }
  .m-matching-dispatch .md-legend i { display:inline-block; width:10px; height:10px; border-radius:50%; margin-right:5px; vertical-align:-1px; }
  .m-matching-dispatch .md-note { font-size:13px; opacity:.9; margin:6px 0; }
  .m-matching-dispatch table.mb-matrix { border-collapse:collapse; font-size:13px; margin:8px 0; }
  .m-matching-dispatch table.mb-matrix td, .m-matching-dispatch table.mb-matrix th { border:1px solid var(--border, #1e293b); padding:4px 8px; text-align:center; min-width:42px; }
  .m-matching-dispatch table.mb-matrix td.g { background:rgba(245,158,11,.30); }
  .m-matching-dispatch table.mb-matrix td.h { background:rgba(34,197,94,.30); }
  .m-matching-dispatch table.mb-matrix td.gh { background:linear-gradient(135deg, rgba(245,158,11,.35) 50%, rgba(34,197,94,.35) 50%); }
  .m-matching-dispatch table.mb-matrix td.chg { outline:2px solid #ef4444; }
</style>
<div class="m-matching-dispatch">

<h2>1. What "matching" is actually optimising</h2>
<p>"Give the rider the nearest car" is the answer that gets you to a phone screen, not to staff. Dispatch is a <b>continuous, online, two-sided assignment problem</b> under uncertainty (drivers may decline, riders may cancel, ETAs are predictions) with a hard latency budget, and every choice you make for one rider changes what is available for the next one.</p>
${c.table(['Objective', 'Metric', 'Pulls toward', 'Conflicts with'], [
  ['Rider wait', 'Pickup ETA p50/p90, request→accept time', 'Nearest car, match immediately', 'Global efficiency (greedy steals cars others needed)'],
  ['Completed trips (throughput)', 'Fulfilment / match rate, cancellations', 'Short pickups, keep drivers on-trip', 'Serving far-away riders who would otherwise get nothing'],
  ['Driver utilisation & earnings', 'Busy %, dead-head km, earnings/hour', 'Fewer empty km; en-route dispatch', 'Fairness between drivers'],
  ['Fairness', 'Wait-time variance; airport FIFO; offer distribution', 'Long-waiting riders/drivers first', 'Pure ETA minimisation'],
  ['Reliability of the promise', 'ETA error, accept rate, re-dispatch rate', 'Drivers likely to accept, accurate ETAs', 'Raw nearest driver (who may decline)'],
  ['System health', 'Supply in the right places later', 'Not draining a hot zone', 'Myopic minimisation of this request\'s ETA'],
])}
<p>In practice the objective is a <b>weighted cost per (rider, driver) pair</b> — dominated by pickup ETA, plus penalties/bonuses: en-route drivers (finishing a trip nearby) slightly penalised, riders who have waited long get a bonus, low acceptance probability is a penalty (expected ETA including re-dispatch), product/vehicle mismatch is infinite cost. Then you minimise the <b>total</b> cost over everyone currently waiting, not each rider\'s cost in isolation.</p>
${c.callout('info', 'DISCO, in one paragraph (public information)', `In public talks around 2015–16, Uber engineers described the dispatch system — "DISCO" (dispatch optimisation) — as matching supply and demand with goals like reducing extra driving, reducing waiting and minimising overall ETAs. It considered not only idle drivers but drivers about to finish nearby trips; supply was partitioned geographically (S2 cells) across Node.js workers coordinated by <b>Ringpop</b> (SWIM gossip membership + consistent hashing + request forwarding). Uber has also described moving many markets from instant greedy matching to <b>batched matching</b> to cut overall ETAs. Exact algorithms and weights are proprietary; everything below is the standard, interview-defensible design consistent with that public description.`)}

<h2>2. Mock interview: "Design dispatch"</h2>
${c.dialogue([
  { who: 'i', text: 'A rider taps "Request". Walk me through how you pick their driver.' },
  { who: 'bad', text: 'Query the geo index for the nearest available driver and send them the request. If they decline, send it to the next nearest.' },
  { who: 'note', text: 'Three bugs in two sentences: "nearest" by straight line (rivers, one-ways), "available" read from a stale index (two matchers pick the same driver), and greedy per-request decisions that hurt the next request. No latency budget, no timeouts, no state machine.' },
  { who: 'good', text: 'Five stages under a ~1–3 s budget to first offer. (1) Candidate generation: k-ring search in the supply index around the pickup, filtered by product, state and freshness — ~20–50 candidates. (2) Ranking: one-to-many ETA from the routing engine (~20–50 ms), because straight-line distance lies. (3) Assignment: collect requests in the same area for a short window (~2 s) and solve a min-cost assignment over the batch rather than greedily. (4) Offer: reserve the driver with a CAS on their version plus a lease, push the offer, ~15 s to respond. (5) Commit or re-dispatch: accept → CAS to DISPATCHED; decline/timeout → release, exclude, back into the next batch with a fairness bonus.' },
  { who: 'i', text: 'Why batch? You are making riders wait 2 extra seconds.' },
  { who: 'c', text: 'Because greedy is order-dependent. Rider A requests first; the nearest car to A is 2 min away, but it is also the ONLY car near rider B, who requests 1 s later; A\'s second-best car was 3 min away. Greedy gives A=2, B=15 min. Optimal gives A=3, B=2 — total 5 instead of 17. Batching over a window turns a sequence of myopic choices into one assignment problem. In my simulator (Lab 1), at high utilisation batched-optimal cuts average pickup ETA by ~10–20% and unfulfilled requests noticeably; at low utilisation it changes nothing and just adds the window to wait time. So the window should be adaptive: ~0 when supply is plentiful, a few seconds when it is tight.' },
  { who: 'i', text: 'How do you solve the batch? Hungarian is O(n³).' },
  { who: 'c', text: 'Batches are per geographic shard and per window, so n is small: tens to a few hundred riders × a pruned set of candidate drivers (each rider\'s ~10 nearest by ETA). Hungarian on 100×300 is ~10⁶–10⁷ basic ops — single-digit milliseconds. For bigger or sparse problems: min-cost flow on the sparse candidate graph, or an auction algorithm, which parallelises and gives near-optimal answers with early termination. The solver is never the bottleneck; the many-to-many ETA computation feeding it is.' },
  { who: 'i', text: 'Two matcher instances pick the same driver for two riders. What happens?' },
  { who: 'c', text: 'It must be impossible to commit both. The authoritative driver record has a version. Reserving is a compare-and-set: "state == OPEN and version == v → OFFERED, version v+1, lease 20 s". The loser\'s CAS fails and it immediately tries its next candidate — cost is one extra round trip. Alternatively, make each geo-shard single-writer for its drivers, so conflicts can only happen at shard boundaries, where we still CAS. The geo index is only a hint.' },
  { who: 'i', text: 'The driver taps Accept at 15.3 s. Your timeout was 15 s and you already offered the rider to someone else.' },
  { who: 'c', text: 'The accept carries the offer_id and the version it was issued under. On timeout I released the driver — version bumped — so the late accept fails its CAS: the server replies "offer expired" and the driver app shows that. The rider is never double-assigned. To reduce how often this happens: client-side countdown synced to server expiry minus RTT, and a small server grace (~1 s) before releasing.' },
  { who: 'i', text: 'The matcher node dies 3 seconds into an offer.' },
  { who: 'c', text: 'The driver\'s lease expires on its own (20 s), so the driver cannot be stuck. The request itself is durable — it was written to the trip store (REQUESTED/MATCHING) before matching began — so the new shard owner picks up "requests in MATCHING with no live offer" and re-dispatches. If the driver accepts during the gap, the accept goes to the trip service, which CASes OFFERED(offer_id) → ACCEPTED directly — the matcher is not needed to commit. Worst case the rider sees a few extra seconds.' },
  { who: 'i', text: '3 a.m., the only driver is 25 minutes away. What does your system do?' },
  { who: 'c', text: 'Expanding radius on a schedule, not instantly to infinity: k-ring 2 → 4 → 8 over ~45 s, with a cap (e.g. 20–25 min pickup) beyond which we say "no cars available" or offer another product. A 25-minute pickup has a high cancellation probability, ties up the driver for 25 unpaid minutes and the ETA is unreliable. Some markets pay the driver for long pickups; others prefer to show "no cars". And I would log the unmet demand for supply positioning — those signals drive incentives to move drivers there.' },
])}

<h2>3. The dispatch pipeline end to end</h2>
${c.diagram(`  Rider app ──request──▶ API gw ──▶ Trip service: create trip (REQUESTED) ── durable, idempotency key
                                            │ enqueue to the geo-shard owning pickup cell
                                            ▼
  ┌───────────────── Matcher (owner of H3 res-5/6 cells, e.g. via consistent hashing) ─────────────────┐
  │ every ~2 s window (adaptive):                                                                      │
  │  1. waiting requests in my cells  (+ re-queued declines, + boundary requests forwarded to me)        │
  │  2. candidates: supply index k-ring, filters (product, state OPEN/EN_ROUTE_ENDING, fresh, excluded)  │
  │  3. ETA matrix: routing engine one-to-many / many-to-many (pruned to ~10 drivers per rider)          │
  │  4. cost = ETA + penalties   →   min-cost assignment (Hungarian / min-cost flow / auction)          │
  │  5. for each pair: CAS reserve driver (version) + lease 20 s → push offer (15 s)                   │
  └─────────────────────────────────────────────────────────────────────────────────────────────────────┘
        │ accept (offer_id, version) ──▶ Trip service CAS: OFFERED → ACCEPTED → notify rider, start tracking
        │ decline / timeout ──▶ release driver (version++) ; exclude driver ; request back to step 1`, 'Dispatch pipeline')}
${c.table(['Stage', 'Budget (estimate)', 'Notes'], [
  ['Request accepted & persisted', '20–50 ms', 'Idempotency key: retries of the same tap never create two trips'],
  ['Wait for batch window', '0–2 s (avg ≈ half the window)', 'Adaptive: 0 when supply is plentiful'],
  ['Candidate generation (geo index)', '1–5 ms', 'k-ring over H3 res 8–9, ≤ a few hundred drivers examined'],
  ['ETA matrix', '20–80 ms', 'The expensive part; one-to-many queries, cached cell-pair priors for pruning'],
  ['Assignment solve', '1–20 ms', 'Tens–hundreds of riders per shard window'],
  ['Reserve (CAS) + push offer', '20–100 ms', 'Push over the driver\'s persistent connection'],
  ['Driver decision', '2–15 s', 'Human time dominates everything; this is why the offer path must be robust'],
])}
<p>Note the shape: <b>machine time is ~100–200 ms; human time is seconds</b>. Spending an extra 1–2 s of machine time to batch is cheap relative to a bad match that leads to a decline (another 15 s) or a 15-minute pickup.</p>

<h2>4. Candidate generation</h2>
<p>From <a href="#/geospatial-indexing">the geo index</a>: k-ring around the pickup cell, include ring 1 always (boundaries), expand until ~20–50 candidates or the cap. Filters, cheapest first:</p>
<ul>
<li><b>State</b>: OPEN, or EN_ROUTE_ENDING (on a trip whose drop-off is within ~2–3 min and near the pickup — "future supply").</li>
<li><b>Product / vehicle</b>: UberX vs XL vs Black vs WAV; seats; pet-friendly. Bitmask check.</li>
<li><b>Freshness</b>: last location &lt; ~15–30 s old (stale drivers produce wrong ETAs and timeouts).</li>
<li><b>Exclusions</b>: drivers who already declined this request, rider/driver mutual blocks, driver destination filter (driver "heading home" only takes trips toward home — requires the rider\'s destination).</li>
<li><b>Not currently holding an offer</b> (from the authoritative state — the index might lag).</li>
</ul>
${c.code(CODE.yamlDispatch, { lang: 'yaml', title: 'A plausible dispatch config (illustrative)' })}

<h2>5. Ranking: straight-line distance lies</h2>
<p>A driver 400 m away across a river with the nearest bridge 2 km south is a 12-minute pickup; a driver 1.2 km away on the same arterial is 3 minutes. One-way streets, highway on-ramps, U-turn restrictions and which side of the road the rider is on all matter. So: <b>pre-filter by straight-line</b> (cheap, from the index) to ~20–50 candidates, then rank by <b>routing-engine ETA</b> (one-to-many query: one pickup, many driver origins — computed in one search on the reverse graph). See <a href="#/eta-routing-maps">ETA &amp; routing</a> for how that ETA is computed and served at hundreds of thousands of requests per second. In both labs below the city has a river with two bridges, so you can watch straight-line choices go wrong.</p>
<p>Expected-cost ranking: if a driver accepts with probability p, the expected time-to-pickup is roughly <code>ETA + (1 − p) × (offer_timeout + ETA_next)</code>. A driver 1 minute closer but with a 40% accept rate can be the worse choice. Use acceptance-probability models carefully and transparently — they affect driver earnings and fairness.</p>

<h2>6. Greedy vs batched matching</h2>
<h3>6.1 Why greedy loses</h3>
${c.diagram(`        D1 ●───── 2 min ─────○ R_A          Greedy (first come, first served):
          \\                                  R_A takes D1 (2 min)  → R_B must take D2 (15 min)   total 17
           3 min                              
            \\                               Batched optimal over a 2 s window:
        D2 ● (far side, 15 min to R_B)        R_A takes D2?  no — R_A takes D3 (3 min), R_B takes D1 (2 min)
        D3 ●──── 3 min ────○ R_A              total 5 min, and nobody waits 15
                     R_B ○── 2 min ── D1      (D1 is the only car near R_B)`, 'The classic greedy trap (replay it in Lab 2: preset "Greedy trap")')}
<p>Greedy is optimal only when requests never compete for the same drivers. In dense, supply-constrained periods they always do. Batched matching collects requests for a window <code>W</code>, builds a cost matrix <code>C[rider][driver]</code>, and solves the <b>assignment problem</b>: choose pairs minimising total cost such that each driver and each rider is used at most once. Dummy "unmatched" columns with a penalty cost let riders stay in the queue when no candidate is good enough.</p>
<h3>6.2 Algorithms</h3>
${c.table(['Algorithm', 'Complexity', 'Strengths', 'Weaknesses'], [
  ['Greedy (per request)', 'O(k log k) per request', 'Zero added latency, trivial', 'Order-dependent; poor under contention'],
  ['Greedy over the batch (cheapest edge first)', 'O(E log E)', 'Simple; better than FCFS', 'Still no reassignment; 2-approx at best'],
  ['Hungarian (Kuhn–Munkres, potentials)', 'O(n² m) ≈ O(n³)', 'Exact; small dense batches in ms', 'Cubic; dense matrix'],
  ['Min-cost max-flow (successive shortest paths)', '~O(F · E log V)', 'Exact; sparse candidate graphs; capacities (pooling seats)', 'More code; still sequential'],
  ['Auction algorithm (Bertsekas)', 'Pseudo-polynomial; ε-optimal', 'Parallel bidding, anytime (stop early)', 'ε tuning; can be slow on ties'],
  ['LP / ILP solver', 'Varies', 'Arbitrary side constraints', 'Too slow/unpredictable for a 2 s loop'],
])}
${c.code(CODE.pyHungarian, { lang: 'python', title: 'Hungarian algorithm (shortest augmenting paths with dual potentials) — the one Lab 2 steps through' })}
${c.code(CODE.pyBatch, { lang: 'python', title: 'One batch: rectangular cost matrix with "stay unmatched" dummies' })}
<h3>6.3 Choosing the window</h3>
<ul>
<li>Added wait ≈ W/2 on average. A 2 s window is ~1 s of extra latency against a 3–8 min pickup — negligible <em>if</em> it buys a better match.</li>
<li>Gain grows with contention: (#requests per window) × (overlap of their candidate sets). At 3 a.m. there is nothing to optimise; at 6 p.m. downtown there is a lot. Make W adaptive per cell: 0 s when supply/demand ratio is high, 2–5 s when it is low.</li>
<li>Larger windows also let you see <b>future supply</b> — a driver dropping off in 40 s next to the rider — which is often better than an idle driver 6 minutes away.</li>
<li>Too large: riders feel the delay, other markets\' greedy apps look faster, and the stale-supply problem grows (drivers move during the window).</li>
</ul>
<h3>6.4 The objective is a choice, not a fact</h3>
<p>Minimising <b>sum</b> of ETAs can leave one rider with a long pickup to save others a few seconds. Minimising sum of <b>ETA²</b> (or adding a wait-time bonus) trades a little average for a lot of tail — Lab 2 lets you flip between the two and watch the assignment change. Whatever you choose, measure p90/p99 wait and cancellation, not just the mean.</p>

<h2>7. The offer flow</h2>
${c.steps([
  { title: 'Reserve', body: 'CAS the driver record OPEN(v) → OFFERED(v+1) with offer_id and a lease (TTL ≈ offer timeout + margin, e.g. 20 s). Failure = someone else has them; try the next candidate immediately.' },
  { title: 'Push', body: 'Send the offer over the driver\'s persistent connection (with fallback push notification): pickup location, ETA, rider rating, product, maybe destination direction and surge. Include offer_id and expires_at (server time).' },
  { title: 'Wait', body: 'Driver has ~15 s (varies by market/product). Typical outcomes: accept (majority), explicit decline, or no response (driver distracted, app backgrounded, connection lost).' },
  { title: 'Commit', body: 'Accept carries offer_id; trip service CASes trip OFFERED(offer_id) → ACCEPTED and driver OFFERED → DISPATCHED. Notify the rider; start live tracking (location ingestion fan-out).' },
  { title: 'Or re-dispatch', body: 'Decline/timeout: release driver (version++), add to the request\'s exclusion set, put the request into the next batch with priority. After N rounds or T seconds, expand radius or report no supply.' },
])}
${c.code(CODE.goOffer, { lang: 'go', title: 'Offer loop with reserve, timeout and release' })}
${c.callout('warn', 'Parallel offers (offer to 3 drivers, first accept wins)', `Tempting for latency, but: two drivers accept → one gets "sorry, taken", which drivers hate (and which trains them to ignore offers); every parallel offer locks drivers away from other riders for up to 15 s, reducing effective supply exactly when it is scarce. If you do it, do it only in thin supply, cap fan-out at 2, and make the losers whole (priority for their next offer). The default should be sequential offers to the best-ranked driver, with fast timeouts.`)}

<h2>8. Concurrency control: never double-dispatch</h2>
<p>Double-dispatch happens whenever two deciders act on a stale view of the same driver: two matcher instances (or two batch windows on adjacent shards), a retry racing the original, a late accept racing a re-offer, or an en-route driver whose trip just got cancelled. There are three standard tools — use at least two:</p>
${c.table(['Mechanism', 'How', 'Protects against', 'Cost'], [
  ['Optimistic CAS on a version', 'Every state change: SET state=…, version=v+1 WHERE version=v', 'Any two writers; stale reads; late accepts', 'One conditional write; losers retry'],
  ['Lease with TTL', 'Reservation expires automatically (e.g. 20 s)', 'Crashed matcher holding a driver forever', 'Clock/TTL tuning; must exceed offer timeout'],
  ['Single writer per partition', 'Only the matcher owning a cell-shard may reserve its drivers', 'Most conflicts disappear by construction', 'Boundaries & ownership changes still need CAS (fencing tokens)'],
  ['Idempotency keys', 'request_id / offer_id on every message', 'Client retries, duplicate pushes, duplicate accepts', 'Dedup table with TTL'],
])}
${c.code(CODE.luaReserve, { lang: 'lua', title: 'Atomic reserve in Redis (Lua): state + version check + lease' })}
<p><b>Fencing</b>: when shard ownership moves (rebalancing, failover), the old owner might still be running for a few seconds (GC pause, partition). Every write carries the ownership epoch; the store rejects writes from an older epoch. Versions on driver records give you the same protection at the record level.</p>

<h2>9. The dispatch state machine</h2>
${c.code(CODE.javaFsm, { lang: 'java', title: 'Explicit transitions + compare-and-set on every transition' })}
<p>Two invariants worth stating in an interview: (1) <b>a driver is in at most one active offer or trip</b> (enforced by the driver record\'s CAS), and (2) <b>a trip has at most one driver</b> (enforced by the trip record\'s CAS). Each record has a single owner service; cross-record changes (driver DISPATCHED + trip ACCEPTED) are made safe by ordering (reserve driver first, then commit trip, release driver on failure) plus a reconciler that repairs the rare half-done pair — not by a distributed transaction. See <a href="#/trip-lifecycle">trip lifecycle</a> for the full trip state machine and its events.</p>

<h2>10. LIVE LAB 1 — Dispatch simulator</h2>
${c.lab('Dispatch simulator: greedy vs batched vs batched-optimal (Hungarian)', 'A 10 km × 5 km city with a river and two bridges (ETAs follow roads, not straight lines). Riders arrive as a Poisson process concentrated downtown; drivers accept offers with your chosen probability, sometimes never answer, and need 2–20 s to respond. Two (or more) matcher instances each see a <b>slightly stale snapshot</b> of driver states (refreshed every 1.5 s) — exactly the condition that causes double dispatch. Turn the lock off to watch it happen.', `
<div class="md-row">
  <label>Policy <select id="md-policy"><option value="greedy">Greedy (instant, nearest ETA)</option><option value="batch-greedy">Batched, greedy within batch</option><option value="batch-opt" selected>Batched, optimal (Hungarian)</option></select></label>
  <label>Batch window <input type="range" id="md-window" min="1" max="20" step="1" value="4"><span id="md-window-v">4 s</span></label>
  <label>Requests <input type="range" id="md-rate" min="2" max="20" step="1" value="9"><span id="md-rate-v">9/min</span></label>
  <label>Drivers <input type="range" id="md-drivers" min="30" max="200" step="10" value="100"><span id="md-drivers-v">100</span></label>
</div>
<div class="md-row">
  <label>Accept probability <input type="range" id="md-accept" min="40" max="100" step="5" value="85"><span id="md-accept-v">85%</span></label>
  <label>Offer timeout <input type="range" id="md-timeout" min="5" max="30" step="1" value="15"><span id="md-timeout-v">15 s</span></label>
  <label>Matcher instances <select id="md-workers"><option value="1">1 (single writer)</option><option value="2" selected>2</option><option value="4">4</option></select></label>
  <label><input type="checkbox" id="md-lock" checked> CAS/version lock on reserve</label>
  <label>Speed <input type="range" id="md-speed" min="1" max="40" step="1" value="10"><span id="md-speed-v">10×</span></label>
</div>
<div class="md-row">
  <button class="btn" id="md-concert">🎤 Concert lets out (50 requests at the stadium in 60 s)</button>
  <button class="btn" id="md-reset">Reset</button>
  <button class="btn btn-primary" id="md-compare">⚖ Compare policies (4 seeds × 1 simulated hour each)</button>
</div>
<canvas id="md-map" class="md-map"></canvas>
<div class="md-legend"><span><i style="background:#22c55e"></i>idle driver</span><span><i style="background:#facc15"></i>offered</span><span><i style="background:#3b82f6"></i>en route to pickup</span><span><i style="background:#a855f7"></i>on trip</span><span><i style="background:#fff"></i>waiting rider</span><span><i style="background:#ef4444"></i>double dispatch / cancel</span></div>
${c.stats([
  { label: 'Avg pickup ETA (last 10 sim-min)', value: '–', id: 'md-s-eta' },
  { label: 'p90 pickup ETA', value: '–', id: 'md-s-p90' },
  { label: 'Request → accept', value: '–', id: 'md-s-wait' },
  { label: 'Match rate', value: '–', id: 'md-s-match' },
  { label: 'Unfulfilled (cancelled after 120 s)', value: '–', id: 'md-s-unf' },
  { label: 'Driver idle %', value: '–', id: 'md-s-idle' },
])}
${c.stats([
  { label: 'Double dispatches', value: '0', id: 'md-s-dd' },
  { label: 'Conflicts prevented by CAS', value: '0', id: 'md-s-prev' },
  { label: 'Offers / declines / timeouts', value: '–', id: 'md-s-off' },
  { label: 'Late accepts rejected', value: '0', id: 'md-s-late' },
  { label: 'Waiting riders now', value: '0', id: 'md-s-q' },
  { label: 'Sim clock', value: '0:00', id: 'md-s-clock' },
])}
<canvas id="md-chart" class="md-chart"></canvas>
<div id="md-cmp-out"></div>
<canvas id="md-cmp" class="md-chart"></canvas>
<p class="md-note"><b>Try:</b> (1) Requests 6/min: all policies look the same — batching only adds its window to the wait. (2) Requests 11–13/min with 100 drivers: compare policies; batched-optimal wins on pickup ETA and unfulfilled. (3) Untick the lock with 2–4 instances: red flashes are double dispatches; with the lock they become "conflicts prevented" (the matcher just takes the next candidate). (4) 1 instance (single writer) → conflicts vanish. (5) Timeout 5 s → more timeouts and late accepts.</p>
`)}

<h2>11. Beyond one rider, one idle driver</h2>
<h3>11.1 En-route (chained) dispatch</h3>
<p>A driver dropping off 300 m from the rider in 40 s is often a better match than an idle driver 6 minutes away. Model them as candidates with <code>ETA = remaining_trip_time + ETA(dropoff → pickup) + handoff_buffer(~30 s)</code>, and add a penalty for uncertainty: the current rider may add a stop, the dropoff may take longer, and if the current trip is cancelled or rerouted you must re-match. Constraints: only offer when the remaining time is short (e.g. &lt; 2–3 min), never chain more than one, and never show the new rider an ETA you can\'t keep. In the offer state machine this is just another driver state (<code>ON_TRIP_ACCEPTING</code>) that the CAS treats like OPEN for exactly one future trip.</p>
<h3>11.2 Pooling / shared rides</h3>
<p>Pooling turns assignment into a vehicle-routing problem with time windows. The workable production approach is an <b>insertion heuristic</b>: for each candidate vehicle that already has a route, try inserting the new pickup and dropoff at every pair of positions (O(n²) for n stops, n ≤ ~4–6), reject insertions that violate any rider\'s constraints (max detour ratio e.g. 1.3–1.5× their direct time, max pickup wait, seat capacity), and score by added route time. Batch the new requests and solve the vehicle choice as an assignment over the feasible insertions.</p>
${c.code(CODE.pyInsertion, { lang: 'python', title: 'Insertion heuristic for shared rides' })}
<ul>
<li>The ETA load is the issue: each insertion check needs several point-to-point times; 50 candidate vehicles × 15 insertion pairs × 4 legs = 3,000 ETAs per request. Use a cached cell-to-cell travel-time matrix for feasibility pruning and exact routing only for the top few.</li>
<li>Pooling batches benefit more from longer windows (a better partner may arrive in 20 s) — the classic "wait to match" trade-off, often exposed as a cheaper "wait and save" product.</li>
</ul>
<h3>11.3 Airport queues</h3>
<p>Airports flip the objective from ETA to <b>fairness</b>: drivers wait 30–90 minutes in a staging lot, and offering the nearest one (whoever just arrived) is unfair and causes gaming. Model the lot as a geofenced FIFO queue (position = time of entry, with rules for leaving and re-entering — e.g. a short grace period for a bathroom break). Dispatch from the queue head, matched to the terminal pickup zone. Fraud vectors: GPS spoofing into the lot to gain queue position (see <a href="#/location-ingestion">location ingestion</a> spoof checks), and short trips — some markets give a driver who gets a very short airport trip a priority pass back into the queue.</p>
<h3>11.4 Destination filters, preferences and eligibility</h3>
<p>Drivers heading home can set a destination; only trips whose dropoff moves them closer (e.g. reduces their remaining ETA home by at least X%) are eligible. That is a <b>filter on candidates</b>, evaluated after ETA ranking (it needs the trip destination and a second ETA). Other eligibility constraints: vehicle type and seats, pets/accessibility, wheelchair access (WAV), driver rating thresholds per product, regulatory zones (airport permits, city licensing), and rider–driver blocks. All of them are cheap boolean filters — apply them before the expensive ETA call.</p>
<h3>11.5 Supply positioning and rebalancing</h3>
<p>Matching is myopic; positioning is how you fix the future. Inputs: demand forecasts per H3 cell per 5–15 min, current supply, and en-route dropoffs that will create supply. Levers: driver heatmaps (surge/demand), explicit suggestions or incentives ("go to Downtown, 6 min"), and — inside the matcher — a small penalty for pulling the last idle driver out of a cell where demand is forecast. Measure with counterfactual simulation or switchback experiments, because A/B tests on a two-sided market leak (treatment drivers serve control riders). See <a href="#/surge-pricing">surge pricing</a> for the pricing side.</p>
<h3>11.6 Cancellations and re-matching</h3>
<ul>
<li><b>Rider cancels while offered</b>: CAS the trip to CANCELLED, release the driver (version++), push "offer withdrawn". If the driver\'s accept arrives later, the version check rejects it.</li>
<li><b>Driver cancels after accept</b>: re-match with high priority (the rider has already waited); exclude that driver; apply a fairness bonus in the next batch. Track driver cancel rates — high rates mean bad offers (too far, wrong direction), which is a matching problem, not just a driver problem.</li>
<li><b>Better match appears</b> (a closer driver just went idle 30 s after accept): some systems allow <b>re-matching before pickup</b> when the gain is large (e.g. &gt; 3 min) and the original driver has not travelled far; the original driver is compensated or gets priority. Do it rarely; it erodes trust.</li>
</ul>

<h2>12. Sharding the matcher and surviving failures</h2>
<h3>12.1 Geographic sharding</h3>
<p>Supply and demand are local, so the matcher is sharded <b>by geography</b>: each shard owns a set of cells (H3/S2), holding the supply index, the waiting requests and the batch for those cells. With consistent hashing on cell IDs (Ringpop-style membership + forwarding) any node can receive a request and forward it to the owner. Ownership is <b>single-writer</b>: only the owner reserves drivers in its cells, which removes most races by construction.</p>
<ul>
<li><b>Shard granularity</b>: too big (a whole city) → hot shard, big batches; too small (single res-9 cells) → every candidate search crosses shards. A common compromise is res 5–7 regions (~250 km² down to ~5 km²) assigned to shards, with dense downtown regions split finer.</li>
<li><b>Cross-boundary riders</b>: a rider near a boundary has candidates in two shards. Options: (a) <b>overlap/halo</b> — each shard indexes drivers within ~2 km beyond its border read-only, and reserving a non-owned driver goes through the owner\'s CAS (rare, a bit slower); (b) <b>owner of the rider\'s cell asks neighbours</b> for candidates (scatter-gather, adds a hop); (c) assign by rider cell and accept a small optimality loss at boundaries. Batching across the boundary is where it gets hard: two shards solving overlapping batches will both pick the boundary driver — CAS makes one fail and re-run.</li>
<li><b>Hot regions</b> (stadium, airport, New Year\'s Eve downtown): split the region into finer cells assigned to separate shards, or give it a dedicated, bigger node; cap batch size (e.g. 100 riders × 400 drivers) and partition the batch spatially.</li>
</ul>
<h3>12.2 Matcher node dies mid-offer</h3>
<p>The dangerous moment: driver reserved (OFFERED, lease 20 s), offer pushed, node dies before it sees the accept. Design so that <b>no in-memory state is the only copy of a commitment</b>:</p>
<ol>
<li>The reservation lives in the supply store with a lease → if nobody renews it, the driver becomes available again after ≤ 20 s automatically.</li>
<li>The offer record (offer_id, trip_id, driver_id, expires_at, version) is written to a durable store (or the trip service) <b>before</b> the push. The accept goes to the trip service, not to the matcher instance, so an accept still commits even if the matcher is gone.</li>
<li>The new shard owner (after membership change) scans unresolved trips in its cells: accepted → nothing to do; offered and unexpired → wait for lease; expired → re-queue the request with its original <code>t0</code> so its fairness bonus survives.</li>
<li>Fencing: the new owner\'s epoch is higher; any late write from the old node is rejected.</li>
</ol>
<p>The cost of a node loss is then "some riders wait up to one extra lease period", not "drivers stuck forever" or "two drivers sent".</p>
${c.code(CODE.yamlDispatch, { lang: 'yaml', title: 'Typical dispatch knobs (illustrative values)' })}

<h2>13. LIVE LAB 2 — Bipartite assignment, step by step</h2>
${c.lab('Greedy vs Hungarian on a real cost matrix', 'Riders (R) and drivers (D) are placed on the same river city; each cell of the matrix is a road-network pickup ETA in minutes (bridges matter). Step through greedy and the Hungarian algorithm (one rider added per step, shortest augmenting path with dual potentials) and watch Hungarian <b>re-assign</b> earlier riders when a later one needs their driver — the thing greedy can never do. A brute-force check (bitmask DP over all assignments) confirms Hungarian is optimal.', `
<div class="md-row">
  <label>Riders <input type="range" id="mb-n" min="3" max="8" step="1" value="6"><span id="mb-n-v">6</span></label>
  <label>Extra drivers <select id="mb-extra"><option value="0">0 (square)</option><option value="2" selected>+2</option></select></label>
  <label>Greedy order <select id="mb-order"><option value="rider">Rider arrival order (production greedy)</option><option value="edge">Cheapest edge first (global greedy)</option></select></label>
  <label>Objective <select id="mb-obj"><option value="sum">Minimise Σ ETA</option><option value="sq">Minimise Σ ETA² (protect the tail)</option></select></label>
</div>
<div class="md-row">
  <button class="btn" id="mb-new">🎲 New random instance</button>
  <button class="btn" id="mb-trap">🪤 Greedy trap preset</button>
  <button class="btn" id="mb-sg">Step greedy</button>
  <button class="btn" id="mb-sh">Step Hungarian</button>
  <button class="btn btn-primary" id="mb-all">Run both to the end</button>
</div>
<div class="grid-2">
  <div><canvas id="mb-map" class="mb-map"></canvas></div>
  <div><div id="mb-matrix"></div>
  <div class="md-legend"><span><i style="background:rgba(245,158,11,.8)"></i>greedy pick</span><span><i style="background:rgba(34,197,94,.8)"></i>Hungarian pick</span><span><i style="background:#ef4444"></i>changed by the last Hungarian step</span></div></div>
</div>
${c.stats([
  { label: 'Greedy total (min)', value: '–', id: 'mb-s-g' },
  { label: 'Hungarian total (min)', value: '–', id: 'mb-s-h' },
  { label: 'Brute-force optimum', value: '–', id: 'mb-s-b' },
  { label: 'Greedy worst pickup', value: '–', id: 'mb-s-gw' },
  { label: 'Hungarian worst pickup', value: '–', id: 'mb-s-hw' },
  { label: 'Re-assignments so far', value: '0', id: 'mb-s-re' },
])}
<div id="mb-log" class="log"></div>
`)}

<h2>14. Scenarios: what breaks in production</h2>
${c.scenario({
  title: 'Same driver offered to two riders at once',
  severity: 'critical',
  context: 'Two matcher instances serve overlapping areas (or a retry runs while the original is still in flight). Both read the driver as OPEN from a replica/cache refreshed every ~1–2 s, and both send an offer.',
  symptoms: ['Drivers see a second offer pop over the first, or accept one and the other rider is told "driver on the way" but no car moves.', 'Rider support tickets: "driver never came, app showed him assigned".', 'Metrics: offers sent > drivers reserved; accept for an offer whose trip is already assigned elsewhere.'],
  rootCause: 'Check-then-act on stale data with no atomic reservation. Reading "OPEN" and writing "OFFERED" are separate operations by separate processes; replica lag widens the race window to seconds. Lab 1 reproduces it with 2–4 matcher instances and the lock unticked.',
  impact: 'Ghosted riders who wait for a car that will never come (often until a 15 s timeout or their 2-min patience runs out), angry drivers, and broken trust in the offer system. At 1M+ trips/day even a 0.1% rate is ~1,000 incidents a day.',
  solutions: [
    { name: 'CAS on driver version + lease', how: 'Reservation is a single atomic conditional write against the authoritative supply record: state == OPEN AND version == v → OFFERED, version v+1, offer_id, lease 20 s. Losers skip to their next candidate (Lab 1 counts these as "conflicts prevented").', code: { lang: 'lua', title: 'reserve.lua', code: CODE.luaReserve.trim() }, pros: ['Correct under any number of matchers', 'cheap (one round-trip)', 'lease makes crashes self-healing'], cons: ['Contention on hot drivers → retries', 'store must be linearizable per key'], when: 'Always — the non-negotiable baseline' },
    { name: 'Single writer per cell shard', how: 'Partition supply by geography; only the owner may reserve its drivers. Cross-boundary reservations go through the owner.', pros: ['Removes most races by construction', 'batch solver sees a consistent view'], cons: ['Ownership changes need fencing epochs', 'boundary riders need a hop'], when: 'At scale, on top of CAS' },
    { name: 'Idempotent offers', how: 'offer_id on push and accept; driver app shows one offer at a time and rejects a second push for a different offer while one is live.', pros: ['Defence in depth at the edge'], cons: ['Doesn\'t fix the server race alone'], when: 'Always' },
  ],
  takeaway: 'Never decide on a read; decide on a conditional write. "Available" is a claim you must win atomically, not a fact you observed.',
})}
${c.scenario({
  title: 'Greedy matching gives rider A a 2-minute car but rider B a 15-minute car',
  severity: 'high',
  context: 'Downtown at 6 p.m.: requests arrive every few hundred milliseconds in the same blocks. The matcher handles each request instantly, giving it the nearest available driver.',
  symptoms: ['p90 pickup ETA in busy zones is 2–3× p50; some riders see 12–15 min ETAs while cars are visibly nearby on the map.', 'Cancellation rate rises with ETA tail; total fleet dead-head km is high.', 'Lab 2 "Greedy trap": greedy total 36.8 min (worst rider 19.1 min) vs optimal 14.2 min (worst 5.2 min) on a 4×4 instance.'],
  rootCause: 'Greedy is order-dependent and never revisits a decision: it hands rider A the only car that could serve rider B, although A had a near-equal alternative. Under contention the sum (and the tail) of ETAs is far from optimal.',
  impact: 'Longer average and much longer tail pickups, more cancellations, lower driver utilisation — directly lower trips/hour in the busiest hours.',
  solutions: [
    { name: 'Batched assignment', how: 'Collect requests per shard for W ≈ 2 s; build ETA cost matrix with pruned candidates (≈ 8–10 per rider); solve min-cost assignment (Hungarian / min-cost flow / auction); dummy columns for "stay unmatched".', code: { lang: 'python', title: 'batch.py', code: CODE.pyBatch.trim() }, pros: ['~10–20% lower average ETA at high utilisation in Lab 1', 'big tail improvement'], cons: ['Adds ~W/2 latency', 'no benefit at low load'], when: 'Dense markets at peak' },
    { name: 'Adaptive window', how: 'W = 0 when idle supply ≫ requests in the area; grow to 2–5 s when tight. Decide per cell-region every minute.', pros: ['Best of both'], cons: ['Another control loop to tune'], when: 'Production default' },
    { name: 'Tail-aware objective', how: 'Minimise Σ ETA² or add waiting-time bonuses so no single rider pays for everyone\'s savings.', pros: ['Protects p90/p99'], cons: ['Slightly higher mean'], when: 'When cancellation tracks long ETAs (it does)' },
  ],
  takeaway: 'Under contention, local optimality per request is global sub-optimality. Batch where requests compete; stay greedy where they don\'t.',
})}
${c.scenario({
  title: 'Driver accepts after the timeout — the trip was already re-offered',
  severity: 'high',
  context: 'Offer timeout is 15 s server-side. A driver in a weak-signal area taps Accept at 14 s; the request reaches the server at 16.5 s. The matcher already released the driver and sent the trip to the next candidate, who also accepts.',
  symptoms: ['Two drivers both believe they have the trip; both drive to the rider.', 'Or: the first driver gets "trip unavailable" after accepting, repeatedly in bad-coverage areas, and complains about lost trips.', 'Lab 1 counts these as "late accepts rejected".'],
  rootCause: 'Accept handled as "set trip.driver = me" without checking the offer is still live; or client and server disagree on the deadline (client counts 15 s from when it rendered the offer, server from when it sent it).',
  impact: 'Double-dispatched trips (two cars, one rider) or bad driver experience; both are support costs and erode acceptance rates.',
  solutions: [
    { name: 'Conditional accept with offer_id + version', how: 'Accept = CAS(trip.state == OFFERED AND trip.offer_id == X AND driver.version == v). Anything else → 409 "offer expired", app shows a clear message.', pros: ['Exactly one winner'], cons: ['Some late-but-sincere accepts are lost'], when: 'Always' },
    { name: 'Server-authoritative deadline with grace', how: 'Send expires_at in server time; client shows countdown with clock offset; server accepts until expires_at + ~2 s grace and only then re-offers.', pros: ['Fewer lost accepts in bad coverage'], cons: ['Re-offer starts ~2 s later'], when: 'Markets with flaky networks' },
    { name: 'Stop the countdown on tap', how: 'Client marks "accepting…" and retries the idempotent accept; server de-dups by offer_id.', pros: ['Retries are safe'], cons: ['None'], when: 'Always' },
  ],
  takeaway: 'An offer is a lease. Every accept must prove it holds the current lease (offer_id + version); the server clock decides when it ends.',
})}
${c.scenario({
  title: 'Matcher shard failover loses in-flight offers',
  severity: 'high',
  context: 'A matcher node owning downtown dies (OOM) with 300 pending offers and 80 queued requests held only in memory. Membership (gossip) detects it after ~3–5 s and the cells move to another node.',
  symptoms: ['Riders spin on "Finding your driver" for 1–2 minutes and then see "no drivers available".', 'Drivers who accepted get no trip details; some sit OFFERED and receive no new offers.', 'Spike in request retries from apps → duplicate requests unless idempotent.'],
  rootCause: 'Commitments (offers, queue) existed only in process memory; driver reservations had no lease, so they stayed locked; accepts were routed to the dead instance.',
  impact: 'A few minutes of broken dispatch in the busiest area; drivers locked out of the market; duplicate trips from retries.',
  solutions: [
    { name: 'Durable offers, leases, accepts to the trip service', how: 'Write the offer record before pushing; route accepts to the trip service (durable) not the matcher; reservations expire via lease.', pros: ['Accepted trips survive any matcher crash', 'stuck drivers self-heal in ≤ lease'], cons: ['One extra write per offer (~2–5 ms)'], when: 'Always' },
    { name: 'Recovery scan on ownership change', how: 'New owner loads open requests for its cells from the request store (with original t0), and expires offers past deadline.', pros: ['Riders keep their place in line'], cons: ['Warm-up of a few seconds'], when: 'Always' },
    { name: 'Idempotent request creation', how: 'Client sends request_id; server returns the existing request on retry.', pros: ['No duplicate trips from retries'], cons: ['Dedup store'], when: 'Always' },
  ],
  takeaway: 'A matcher may hold decisions in memory, but never the only copy of a commitment. Leases + durable offer records turn a crash into a short delay.',
})}
${c.scenario({
  title: 'Thin supply at 3 a.m.: expanding the search radius forever',
  severity: 'medium',
  context: 'Suburb at 3 a.m.: 2 idle drivers within 10 km. The matcher retries with a doubling radius every few seconds until it finds someone.',
  symptoms: ['Riders get a driver 25 minutes away; most cancel before pickup, driver drove 10 km for nothing.', 'The radius loop scans huge numbers of cells and calls ETA for hundreds of far candidates → CPU spikes on a quiet shard.', 'Drivers decline far pickups, causing long offer chains.'],
  rootCause: 'No upper bound on pickup ETA and no product-level decision about "no supply". Radius expansion is unbounded and time-blind.',
  impact: 'Wasted driver time, cancellations (often with fees disputes), ETA-service load from absurd queries, and poor experience instead of an honest "no cars".',
  solutions: [
    { name: 'Expansion schedule with a hard cap', how: 'k-ring grows in steps over time (0 s: k=2, 10 s: k=4, 25 s: k=8) with max pickup ETA (e.g. 15–20 min, per market) beyond which you return NO_SUPPLY with alternatives.', pros: ['Bounded work', 'honest UX'], cons: ['Some far matches that would have completed are refused'], when: 'Always' },
    { name: 'Pickup-distance compensation', how: 'If you do allow long pickups, pay drivers for them (long-pickup fee) so they accept.', pros: ['Raises acceptance'], cons: ['Cost'], when: 'Rural markets / regulated service levels' },
    { name: 'Scheduled / positioning', how: 'Suggest scheduled rides or nudge supply via incentives based on forecast night demand.', pros: ['Fixes cause'], cons: ['Forecast error'], when: 'Recurring patterns (airport early flights)' },
  ],
  takeaway: 'Every search needs a stopping rule. "No car" is a valid, fast answer; a 25-minute pickup usually isn\'t a trip.',
})}

<h2>15. Staff-level hard questions</h2>
${c.details('Q1. How big is the batch, and can Hungarian keep up at peak in a city like São Paulo?', `<p>Estimate: São Paulo peak maybe ~10–20 requests/s city-wide (assumption). Shard by region into ~20–50 regions → &lt; 1 request/s per region on average, ~5/s in hot ones. With W = 2 s, a hot region\'s batch is ~10 riders; with re-queued requests maybe 30. Candidates pruned to ~10 per rider → ≤ 300 drivers. Hungarian is O(n²m) = 30² × 300 ≈ 3×10⁵ ops — well under a millisecond. Even 200 × 2,000 is ~10⁸ (tens of ms in Java/Go). The real cost is the ETA matrix: 30 × 10 = 300 ETAs per batch → fine with a one-to-many routing call. If you ever need bigger: sparse min-cost flow, auction with ε-scaling, or decompose spatially (connected components of the candidate graph are usually small).</p>`)}
${c.details('Q2. Two shards both want the same boundary driver in the same batch window. What happens, and is the outcome still near-optimal?', `<p>Both solve; both try to reserve; the CAS lets exactly one win. The loser\'s rider goes back into its next batch (2 s later) with a waiting bonus. Optimality loss is limited to boundary riders and is measurable: log "reserve conflicts" by shard pair. If it is high, either widen shards, give boundary drivers to exactly one shard\'s batch (the owner), or run a second-pass "boundary batch" in the owner shard that includes riders from both sides. Do not try distributed consensus across shards for each batch — it costs more latency than the optimality it buys.</p>`)}
${c.details('Q3. Your batched matcher improved average ETA by 12% in simulation. How do you prove it in production?', `<p>Classic A/B fails because riders and drivers share supply: if treatment riders get better matches, control riders get worse ones (interference), inflating the effect. Use <b>switchback experiments</b>: randomise by (region, time slot), e.g. alternating 30–60 min blocks per city zone, with washout periods; compare metrics per block (pickup ETA, completion rate, cancellations, driver utilisation, earnings/hour). Pre-register guardrails (p99 wait, request→accept latency) and validate against a <b>replay simulator</b> fed with real request/supply logs.</p>`)}
${c.details('Q4. Should the cost be ETA or something else? Give the formula you would ship first.', `<p><code>cost = ETA_pickup / P(accept) − β·wait_so_far + γ·enroute_uncertainty + δ·product_mismatch + ε·supply_drain</code>. Dividing by acceptance probability approximates the expected time to an accepted match (a 3-min driver with 50% acceptance is worse than a 4-min one with 95%). The wait bonus provides fairness for re-queued riders; δ is effectively infinite for ineligible vehicles; the drain term discourages taking the last car out of a high-forecast cell. Start with ETA + wait bonus + eligibility, add acceptance and drain terms only with experiments — each term is a knob someone will mis-tune.</p>`)}
${c.details('Q5. A driver\'s app is backgrounded and misses offers for 15 s each. How do you stop wasting riders\' time on them?', `<p>Track a per-driver "responsiveness" signal: recent timeouts, last-seen heartbeat age, app foreground state reported by the client. After N consecutive timeouts, auto-switch the driver to OFFLINE (with notification) — this is standard behaviour in ride-hailing apps. In ranking, multiply by P(accept) which drops with timeouts. Reduce the timeout itself for drivers with poor connection quality only if the push confirmation (delivery receipt) never arrived: no receipt in 3 s → re-offer immediately rather than waiting 15 s.</p>`)}
${c.details('Q6. Where does the dispatch state live, and what consistency does each piece need?', `<p>(1) <b>Supply index</b> (positions, cells): in-memory per shard, eventually consistent, rebuilt from the location stream — staleness of a few seconds is fine. (2) <b>Driver dispatch state</b> (OPEN/OFFERED/DISPATCHED + version + lease): linearizable per driver key (Redis with Lua on a single primary, or a strongly consistent KV); this is the only place double-dispatch is prevented. (3) <b>Trip/offer records</b>: durable, strongly consistent per trip (e.g. a sharded SQL/NewSQL or Cassandra with LWT for the CAS — LWT costs Paxos round trips, so keep it to state transitions). (4) <b>Request queue/batches</b>: in-memory in the owner shard, recoverable from the request store. Mixing these up — e.g. reserving drivers in the eventually-consistent index — is the root of most dispatch bugs.</p>`)}
${c.details('Q7. Request→first-offer must be under 3 s p99. Break down the budget.', `<p>API + auth + request write: 50–100 ms. Forward to shard owner: 5–20 ms. Batch wait: 0–W (avg W/2 = 1 s at W=2 s). Candidate gen (in-memory k-ring): &lt; 5 ms. ETA one-to-many for ~40 candidates: 20–60 ms. Solve: 1–20 ms. Reserve CAS: 2–5 ms. Durable offer write: 5–10 ms. Push to driver: 100–500 ms (mobile network). Total ≈ 1.2–2 s typical with W=2 s, leaving headroom for p99 GC/network. If p99 is blown, the knobs are W (adaptive), ETA latency (cache/approximate for pruning) and the push path (persistent connection, not APNs/FCM).</p>`)}
${c.details('Q8. What changes for pooling at scale?', `<p>The decision becomes vehicle routes, not pairs: candidate vehicles include ones with riders already on board; feasibility = all riders\' detour and wait constraints after insertion; cost = added vehicle time minus a sharing benefit. ETA calls explode (insertions × legs), so use a precomputed travel-time cache between cells for pruning. Batches benefit from longer windows (better partners), and you must handle "partner cancelled" re-optimisation of an existing route. Matching becomes a min-cost assignment of requests to feasible (vehicle, insertion) options, solved with the same batch machinery.</p>`)}

${c.quiz([
  { q: 'Why is straight-line distance a bad ranking signal for candidate drivers?', options: ['It is too expensive to compute', 'Road network (rivers, one-ways, bridges, traffic) makes travel time differ wildly from distance', 'Drivers prefer longer trips', 'It ignores driver ratings'], answer: 1, explain: 'A car 400 m away across a river may be 12 minutes away. Use haversine only to prune; rank by routing-engine ETA.' },
  { q: 'When does batched matching help the most?', options: ['At 3 a.m. with abundant idle supply', 'When requests compete for overlapping candidate drivers (high utilisation)', 'Only for pooled rides', 'Never; it only adds latency'], answer: 1, explain: 'Batching wins when choices interact. With plenty of supply each rider\'s best driver is unique and batching only adds the window to wait time — Lab 1 shows both regimes.' },
  { q: 'What prevents double-dispatch when two matcher instances race for the same driver?', options: ['Reading driver state from a fast cache', 'An atomic conditional write (CAS on state+version) with a lease', 'Sending the offer twice and letting the driver choose', 'Sorting candidates deterministically'], answer: 1, explain: 'Only the conditional write is atomic; the loser moves to its next candidate. The lease frees drivers if the holder crashes.' },
  { q: 'The lease on a driver reservation should be…', options: ['Shorter than the offer timeout', 'Longer than the offer timeout (e.g. 20 s for a 15 s offer)', 'Infinite until explicitly released', 'Equal to the batch window'], answer: 1, explain: 'If the lease expired before the offer, another matcher could reserve a driver who is still looking at a live offer.' },
  { q: 'Hungarian algorithm complexity for an n×m (n ≤ m) cost matrix is roughly…', options: ['O(n log n)', 'O(n² m)', 'O(2ⁿ)', 'O(m)'], answer: 1, explain: 'The shortest-augmenting-path version is O(n²m) — fine for batches of tens to hundreds per shard.' },
  { q: 'A late accept arrives after the server re-offered the trip. Correct handling?', options: ['Assign the trip to whoever accepted last', 'Reject: the accept must match the live offer_id and driver version', 'Assign both drivers and let the rider pick', 'Accept it if within 60 s'], answer: 1, explain: 'Every accept proves it holds the current lease; otherwise 409 + clear UX. A small server-side grace period is fine, but only one winner.' },
  { q: 'Why do airport pickups often use a FIFO queue instead of nearest-driver?', options: ['GPS does not work at airports', 'Fairness: drivers wait a long time in the lot, so nearest-first would reward late arrivals and invite gaming', 'Airports require cash payments', 'ETAs are always zero at airports'], answer: 1, explain: 'The objective flips from pickup ETA (all drivers are about equally far) to fairness of queue position.' },
  { q: 'How should you measure a new matching algorithm\'s effect in production?', options: ['Rider-level A/B test', 'Switchback experiments by region and time block, plus replay simulation', 'Look at last week vs this week', 'Ask drivers'], answer: 1, explain: 'Two-sided markets have interference: treatment and control share supply. Switchbacks randomise whole market-time blocks.' },
  { q: 'A matcher node crashes with offers in flight. Which design makes recovery automatic?', options: ['Keeping offers only in memory for speed', 'Leases on reservations + durable offer records + accepts routed to the trip service', 'Restarting the node faster', 'Replicating the heap with shared memory'], answer: 1, explain: 'No commitment should exist only in process memory. Leases free stuck drivers; durable offers let accepts commit without the matcher.' },
])}

${c.takeaways([
  'Dispatch = candidate generation (k-ring, filters) → ETA ranking (routing, not straight line) → assignment → offer with CAS + lease → commit or re-dispatch, all within ~1–3 s.',
  'Greedy is order-dependent; batched min-cost assignment over a ~2 s window improves average and tail ETA under contention, and does nothing (except add latency) when supply is plentiful — make the window adaptive.',
  'Hungarian / min-cost flow / auction are fast at per-shard batch sizes; the ETA matrix, not the solver, is the cost.',
  'Never decide on a read: driver reservation is a conditional write on (state, version) with a lease longer than the offer timeout. Accepts must present offer_id + version.',
  'Shard the matcher by geography with single-writer ownership, fencing epochs on ownership change, and explicit handling for boundary riders.',
  'Durable offer records + leases + idempotent requests turn matcher crashes into short delays instead of stuck drivers or duplicate trips.',
  'Special cases change the objective: en-route dispatch (future supply), pooling (insertion + detour constraints), airports (FIFO fairness), destination filters (eligibility), 3 a.m. (bounded search, honest "no cars").',
  'Prove improvements with replay simulation and switchback experiments — rider-level A/B tests are biased by shared supply.',
])}
</div>`;
      lab1(root, ctx);
      lab2(root, ctx);
    },
  });

  /* ===================== LAB 1: dispatch simulator ===================== */
  function lab1(root, ctx) {
    const $ = (id) => root.querySelector('#' + id);
    const canvas = $('md-map');
    if (!canvas) return;
    const set = (id, v, tone) => { const el = $(id); if (!el) return; el.querySelector('.stat-value').textContent = v; el.className = 'stat' + (tone ? ' stat-' + tone : ''); };
    const lbl = (id, f) => { const el = $(id), o = $(id + '-v'); const u = () => { if (o) o.textContent = f(el.value); }; el.addEventListener('input', u); u(); };
    lbl('md-window', (v) => v + ' s'); lbl('md-rate', (v) => v + '/min'); lbl('md-drivers', (v) => v);
    lbl('md-accept', (v) => v + '%'); lbl('md-timeout', (v) => v + ' s'); lbl('md-speed', (v) => v + '×');

    const opts = () => ({
      policy: $('md-policy').value, window: +$('md-window').value, rate: +$('md-rate').value, drivers: +$('md-drivers').value,
      accept: +$('md-accept').value / 100, timeout: +$('md-timeout').value, workers: +$('md-workers').value, lock: $('md-lock').checked,
    });
    let s, hist, seed = 7, lastHist = 0;
    function reset() { s = new MatchSim(Object.assign(opts(), { seed: seed++ })); hist = { q: [], eta: [] }; lastHist = 0; }
    reset();
    const live = () => { const o = opts(); for (const k of ['policy', 'window', 'rate', 'accept', 'timeout', 'lock']) s.o[k] = o[k]; };
    ['md-policy', 'md-window', 'md-rate', 'md-accept', 'md-timeout', 'md-lock'].forEach((id) => { $(id).addEventListener('input', live); $(id).addEventListener('change', live); });
    $('md-drivers').addEventListener('change', reset);
    $('md-workers').addEventListener('change', () => {
      s.o.workers = +$('md-workers').value;
      for (const r of s.riders) r.worker = r.id % s.o.workers;
      s.snapT = -1e9; s.refreshSnapshot();
    });
    $('md-reset').addEventListener('click', reset);
    $('md-concert').addEventListener('click', () => s.concert());

    const COL = ['#22c55e', '#facc15', '#3b82f6', '#a855f7'];
    function draw() {
      const p = sim.prepCanvas(canvas);
      if (!p) return;
      const { ctx: g, w, h } = p;
      const k = Math.min(w / MW, h / MH), ox = (w - MW * k) / 2, oy = (h - MH * k) / 2;
      const X = (x) => ox + x * k, Y = (y) => oy + y * k;
      g.fillStyle = '#0b1220'; g.fillRect(X(0), Y(0), MW * k, MH * k);
      g.strokeStyle = 'rgba(148,163,184,.07)'; g.lineWidth = 1;
      for (let x = 0; x <= MW; x += 500) { g.beginPath(); g.moveTo(X(x), Y(0)); g.lineTo(X(x), Y(MH)); g.stroke(); }
      for (let y = 0; y <= MH; y += 500) { g.beginPath(); g.moveTo(X(0), Y(y)); g.lineTo(X(MW), Y(y)); g.stroke(); }
      g.fillStyle = 'rgba(56,189,248,.28)'; g.fillRect(X(RIVER_X - RIVER_W), Y(0), 2 * RIVER_W * k, MH * k);
      g.fillStyle = '#94a3b8';
      for (const b of BRIDGES) g.fillRect(X(RIVER_X - RIVER_W - 60), Y(b) - 3, (2 * RIVER_W + 120) * k, 6);
      g.font = '11px ui-monospace, monospace'; g.fillStyle = '#64748b';
      g.fillText('river (cross only at bridges)', X(RIVER_X) + 8, Y(MH) - 8);
      g.strokeStyle = '#f472b6'; g.lineWidth = 1.5; g.beginPath(); g.arc(X(STADIUM.x), Y(STADIUM.y), 14, 0, Math.PI * 2); g.stroke();
      g.fillStyle = '#f472b6'; g.fillText('stadium', X(STADIUM.x) + 16, Y(STADIUM.y) + 4);
      g.fillText('downtown', X(7200) - 24, Y(700));
      const byId = new Map(); for (const r of s.riders) byId.set(r.id, r);
      // en-route lines
      g.lineWidth = 1;
      for (const d of s.drivers) {
        if (d.s !== S_ENROUTE && d.s !== S_OFFERED) continue;
        const r = byId.get(d.rider); if (!r) continue;
        g.strokeStyle = d.s === S_ENROUTE ? 'rgba(59,130,246,.55)' : 'rgba(250,204,21,.5)';
        g.setLineDash(d.s === S_OFFERED ? [3, 3] : []);
        g.beginPath(); g.moveTo(X(d.x), Y(d.y));
        if (d.s === S_ENROUTE) for (const wp of d.wps) g.lineTo(X(wp.x), Y(wp.y)); else g.lineTo(X(r.x), Y(r.y));
        g.stroke();
      }
      g.setLineDash([]);
      for (const r of s.riders) {
        if (r.status === 'ontrip' || r.status === 'matched') continue;
        const wait = s.t - r.t0, rr = 3 + Math.min(10, wait / 12);
        g.strokeStyle = r.status === 'phantom' ? '#ef4444' : r.status === 'offered' ? '#facc15' : wait > 60 ? '#fb923c' : '#e2e8f0';
        g.lineWidth = 1.5; g.beginPath(); g.arc(X(r.x), Y(r.y), rr, 0, Math.PI * 2); g.stroke();
        g.fillStyle = '#fff'; g.beginPath(); g.arc(X(r.x), Y(r.y), 2, 0, Math.PI * 2); g.fill();
      }
      for (const d of s.drivers) { g.fillStyle = COL[d.s]; g.beginPath(); g.arc(X(d.x), Y(d.y), 2.8, 0, Math.PI * 2); g.fill(); }
      for (const e of s.events) {
        const age = s.t - e.t; if (age > 5 || age < 0) continue;
        const a = 1 - age / 5;
        if (e.kind === 'cancel') { g.strokeStyle = 'rgba(148,163,184,' + a + ')'; g.lineWidth = 2; const x = X(e.x), y = Y(e.y); g.beginPath(); g.moveTo(x - 5, y - 5); g.lineTo(x + 5, y + 5); g.moveTo(x + 5, y - 5); g.lineTo(x - 5, y + 5); g.stroke(); }
        else { g.strokeStyle = (e.kind === 'dd' ? 'rgba(239,68,68,' : 'rgba(251,146,60,') + a + ')'; g.lineWidth = 2.5; g.beginPath(); g.arc(X(e.x), Y(e.y), 6 + age * 6, 0, Math.PI * 2); g.stroke(); }
      }
      g.fillStyle = '#cbd5e1';
      const pol = { greedy: 'GREEDY', 'batch-greedy': 'BATCH-GREEDY', 'batch-opt': 'BATCH-OPTIMAL' }[s.o.policy];
      g.fillText(pol + (s.o.policy !== 'greedy' ? ' (W=' + s.o.window + 's)' : '') + ' · ' + s.o.workers + ' matcher' + (s.o.workers > 1 ? 's' : '') + ' · lock ' + (s.o.lock ? 'ON' : 'OFF'), X(0) + 8, Y(0) + 14);
    }

    function stats() {
      const r = s.summary(Math.max(0, s.t - 600));
      const st = s.st;
      set('md-s-eta', r.n ? (r.avgEta / 60).toFixed(1) + ' min' : '–', r.avgEta > 480 ? 'bad' : r.avgEta > 300 ? 'warn' : 'good');
      set('md-s-p90', r.n ? (r.p90Eta / 60).toFixed(1) + ' min' : '–', r.p90Eta > 720 ? 'bad' : r.p90Eta > 480 ? 'warn' : '');
      set('md-s-wait', r.n ? r.avgWait.toFixed(1) + ' s' : '–');
      set('md-s-match', sim.pct(r.matchRate, 1), r.matchRate < 0.85 ? 'bad' : r.matchRate < 0.95 ? 'warn' : 'good');
      set('md-s-unf', sim.pct(r.unf, 1), r.unf > 0.1 ? 'bad' : r.unf > 0.03 ? 'warn' : '');
      set('md-s-idle', sim.pct(r.idle, 0));
      set('md-s-dd', String(st.dd), st.dd ? 'bad' : 'good');
      set('md-s-prev', String(st.prevented), st.prevented ? 'good' : '');
      set('md-s-off', st.offers + ' / ' + st.declines + ' / ' + st.timeouts);
      set('md-s-late', String(st.late), st.late ? 'warn' : '');
      const q = s.riders.filter((x) => x.status === 'waiting' || x.status === 'offered' || x.status === 'phantom').length;
      set('md-s-q', String(q), q > 15 ? 'bad' : q > 6 ? 'warn' : '');
      const m = Math.floor(s.t / 60);
      set('md-s-clock', Math.floor(m / 60) + ':' + String(m % 60).padStart(2, '0') + ':' + String(Math.floor(s.t % 60)).padStart(2, '0'));
      if (s.t - lastHist >= 5) {
        lastHist = s.t;
        hist.q.push(q); hist.eta.push(r.n ? r.avgEta / 60 : 0);
        if (hist.q.length > 180) { hist.q.shift(); hist.eta.shift(); }
        sim.lineChart($('md-chart'), { series: [{ name: 'waiting riders', color: '#f59e0b', data: hist.q }, { name: 'avg pickup ETA (min, 10-min window)', color: '#3b82f6', data: hist.eta }], xLabel: 'last 15 sim-minutes', fmtY: (v) => v.toFixed(0) });
      }
    }

    // ---- compare policies headlessly with the same engine ----
    let busy = false;
    async function compare() {
      if (busy) return; busy = true;
      const btn = $('md-compare'), out = $('md-cmp-out');
      btn.disabled = true;
      const base = opts(), pols = ['greedy', 'batch-greedy', 'batch-opt'], names = ['Greedy', 'Batch-greedy', 'Batch-optimal'];
      const SEEDS = 4, agg = pols.map(() => ({ eta: 0, p90: 0, wait: 0, unf: 0, idle: 0, dd: 0, prev: 0, ms: 0 }));
      try {
        for (let pi = 0; pi < pols.length; pi++) {
          for (let sd = 1; sd <= SEEDS; sd++) {
            if (ctx.dead) return;
            out.innerHTML = '<p class="md-note">Simulating ' + names[pi] + ', seed ' + sd + '/' + SEEDS + ' (1 sim-hour + 10 min warm-up)…</p>';
            const m = new MatchSim(Object.assign({}, base, { policy: pols[pi], seed: 100 + sd }));
            for (let i = 0; i < 4200 * 2; i++) { m.step(0.5); if (i % 2400 === 2399) await sim.sleep(0); }
            const r = m.summary(600), a = agg[pi];
            a.eta += r.avgEta / 60 / SEEDS; a.p90 += r.p90Eta / 60 / SEEDS; a.wait += r.avgWait / SEEDS; a.unf += r.unf / SEEDS; a.idle += r.idle / SEEDS;
            a.dd += m.st.dd / SEEDS; a.prev += m.st.prevented / SEEDS; a.ms += m.st.batches ? m.st.solveMs / m.st.batches / SEEDS : 0;
          }
        }
        const best = Math.min(...agg.map((a) => a.eta));
        out.innerHTML = '<p class="md-note"><b>Same demand, same drivers, same seeds</b> — ' + base.rate + ' requests/min, ' + base.drivers + ' drivers, window ' + base.window + ' s, accept ' + Math.round(base.accept * 100) + '%, ' + base.workers + ' matcher(s), lock ' + (base.lock ? 'on' : 'off') + '. Averages over ' + SEEDS + ' simulated hours each.</p>' +
          c.table(['Policy', 'Avg pickup ETA', 'p90 ETA', 'Request→accept', 'Unfulfilled', 'Driver idle', 'Double dispatch', 'CAS conflicts', 'Solve time / batch'],
            agg.map((a, i) => [(a.eta === best ? '🏆 ' : '') + names[i], a.eta.toFixed(2) + ' min', a.p90.toFixed(2) + ' min', a.wait.toFixed(1) + ' s', sim.pct(a.unf, 1), sim.pct(a.idle, 0), a.dd.toFixed(0), a.prev.toFixed(0), i ? a.ms.toFixed(2) + ' ms' : '—'])) +
          '<p class="md-note">Read it: batching pays off only when riders compete for the same cars (high requests/min relative to drivers). At low load the batch window just adds to request→accept time. "Batch-greedy" is usually no better than greedy — the gain comes from solving the assignment, not from waiting.</p>';
        const cv = $('md-cmp');
        sim.barChart(cv, { labels: names, values: agg.map((a) => a.eta), colors: ['#f59e0b', '#94a3b8', '#22c55e'], fmt: (v) => v.toFixed(2) + ' min' });
        const g = cv.getContext && cv.getContext('2d'); if (g) { g.fillStyle = '#cbd5e1'; g.font = '12px ui-sans-serif, system-ui'; g.fillText('Average pickup ETA by policy (lower is better)', 54, 14); }
      } finally { busy = false; btn.disabled = false; }
    }
    $('md-compare').addEventListener('click', () => { compare().catch((e) => { busy = false; $('md-compare').disabled = false; $('md-cmp-out').textContent = 'Error: ' + e.message; }); });

    let last = performance.now(), lastStats = 0, acc = 0;
    const frame = (now) => {
      if (ctx.dead) return;
      const real = Math.min(0.1, (now - last) / 1000); last = now;
      acc += real * +$('md-speed').value;
      let n = 0;
      while (acc >= 0.25 && n < 200) { s.step(0.25); acc -= 0.25; n++; }
      if (n >= 200) acc = 0;
      draw();
      if (now - lastStats > 300) { stats(); lastStats = now; }
    };
    ctx.raf(frame);
  }

  /* ===================== LAB 2: bipartite assignment visualizer ===================== */
  function lab2(root, ctx) {
    const $ = (id) => root.querySelector('#' + id);
    const mat = $('mb-matrix');
    if (!mat) return;
    const set = (id, v, tone) => { const el = $(id); if (!el) return; el.querySelector('.stat-value').textContent = v; el.className = 'stat' + (tone ? ' stat-' + tone : ''); };
    const L = sim.logger($('mb-log'), { max: 40 });
    const nIn = $('mb-n'); const nOut = $('mb-n-v');
    let rnd = sim.rng(31), P = null;

    function build(riders, drivers) {
      const eta = riders.map((r) => drivers.map((d) => Math.round(etaSec(d.x, d.y, r.x, r.y) / 6) / 10));
      P = { riders, drivers, eta, g: [], gStep: 0, h: [], hStep: 0, re: 0, prevChg: new Set() };
      plan();
    }
    function randomInstance() {
      const n = +nIn.value, m = n + +$('mb-extra').value;
      const pt = () => {
        const cx = 2500 + rnd() * 5000, x0 = cx + (rnd() - 0.5) * 3000;
        let x = Math.min(MW - 300, Math.max(300, x0)); if (Math.abs(x - RIVER_X) < RIVER_W + 80) x += x < RIVER_X ? -400 : 400;
        return { x, y: 400 + rnd() * (MH - 800) };
      };
      const riders = [], drivers = [];
      for (let i = 0; i < n; i++) riders.push(pt());
      for (let j = 0; j < m; j++) drivers.push(pt());
      build(riders, drivers);
      L.log('New instance: ' + n + ' riders × ' + m + ' drivers. Costs are road ETAs in minutes (bridges at y=1.3 km and 3.7 km).', 'info');
    }
    function trap() {
      // A hand-built instance where rider-order greedy is badly myopic (2-min car stolen from the rider who had no alternative).
      nIn.value = 4; nOut.textContent = '4'; $('mb-extra').value = '0'; $('mb-order').value = 'rider';
      build(
        [{ x: 5800, y: 4450 }, { x: 4450, y: 3450 }, { x: 3300, y: 4400 }, { x: 1150, y: 1450 }],
        [{ x: 8000, y: 4150 }, { x: 4500, y: 3900 }, { x: 2250, y: 1650 }, { x: 2250, y: 3150 }]
      );
      L.log('Greedy trap: R1 requests first and grabs D2 (4.7 min, its nearest) — but D2 is the car R2 needed (1.3 min). Each later rider takes what is left and the cascade ends with R4 getting a 19-minute pickup. Press Run both: Hungarian gives R1 a car 0.5 min worse and nobody waits more than ~5 min.', 'warn');
    }
    const cost = (i, j) => { const e = P.eta[i][j]; return $('mb-obj').value === 'sq' ? e * e : e; };

    function plan() {
      const n = P.riders.length, m = P.drivers.length;
      // greedy sequence
      const used = new Set(), seq = [];
      if ($('mb-order').value === 'rider') {
        for (let i = 0; i < n; i++) { let bj = -1; for (let j = 0; j < m; j++) if (!used.has(j) && (bj < 0 || cost(i, j) < cost(i, bj))) bj = j; used.add(bj); seq.push([i, bj]); }
      } else {
        const edges = []; for (let i = 0; i < n; i++) for (let j = 0; j < m; j++) edges.push([cost(i, j), i, j]);
        edges.sort((a, b) => a[0] - b[0]); const ri = new Set();
        for (const [, i, j] of edges) { if (ri.has(i) || used.has(j)) continue; ri.add(i); used.add(j); seq.push([i, j]); }
      }
      P.g = seq; P.gStep = 0;
      // hungarian snapshots, one per added rider
      const snaps = [];
      hungarian(P.eta.map((row, i) => row.map((_, j) => cost(i, j))), (row, asg) => snaps.push(asg.slice()));
      P.h = snaps; P.hStep = 0; P.re = 0; P.prevChg = new Set();
      // brute force: DP over subsets of drivers
      const FULL = 1 << m, dp = new Float64Array(FULL).fill(Infinity), choice = new Int32Array(FULL).fill(-1);
      dp[0] = 0;
      const pop = (x) => { let c0 = 0; while (x) { x &= x - 1; c0++; } return c0; };
      let best = Infinity, bestMask = 0;
      for (let mask = 0; mask < FULL; mask++) {
        if (dp[mask] === Infinity) continue;
        const i = pop(mask);
        if (i === n) { if (dp[mask] < best) { best = dp[mask]; bestMask = mask; } continue; }
        for (let j = 0; j < m; j++) if (!(mask & (1 << j))) { const nm = mask | (1 << j), v = dp[mask] + cost(i, j); if (v < dp[nm]) { dp[nm] = v; choice[nm] = j; } }
      }
      P.brute = best;
      void bestMask;
      render();
    }
    const gAsg = () => { const a = new Array(P.riders.length).fill(-1); for (let k = 0; k < P.gStep; k++) a[P.g[k][0]] = P.g[k][1]; return a; };
    const hAsg = () => (P.hStep ? P.h[P.hStep - 1] : new Array(P.riders.length).fill(-1));
    const totals = (a) => { let s0 = 0, w = 0, c0 = 0, k = 0; a.forEach((j, i) => { if (j >= 0) { s0 += P.eta[i][j]; c0 += cost(i, j); w = Math.max(w, P.eta[i][j]); k++; } }); return { s: s0, w, c: c0, k }; };

    function render() {
      const n = P.riders.length, m = P.drivers.length, ga = gAsg(), ha = hAsg();
      let html = '<table class="mb-matrix"><tr><th></th>' + P.drivers.map((_, j) => '<th>D' + (j + 1) + '</th>').join('') + '</tr>';
      for (let i = 0; i < n; i++) {
        html += '<tr><th>R' + (i + 1) + (P.hStep && i === P.hStep - 1 ? ' ←' : '') + '</th>';
        for (let j = 0; j < m; j++) {
          const g = ga[i] === j, h = ha[i] === j;
          const cls = [g && h ? 'gh' : g ? 'g' : h ? 'h' : '', h && P.prevChg.has(i) ? 'chg' : ''].filter(Boolean).join(' ');
          html += '<td' + (cls ? ' class="' + cls + '"' : '') + '>' + P.eta[i][j].toFixed(1) + '</td>';
        }
        html += '</tr>';
      }
      mat.innerHTML = html + '</table>';
      const tg = totals(ga), th = totals(ha), obj = $('mb-obj').value === 'sq';
      const lab = (t) => t.s.toFixed(1) + (obj ? ' (Σ² ' + t.c.toFixed(1) + ')' : '');
      set('mb-s-g', P.gStep ? lab(tg) + (P.gStep < n ? ' …' : '') : '–', P.gStep === n && tg.c > P.brute + 1e-6 ? 'warn' : P.gStep === n ? 'good' : '');
      set('mb-s-h', P.hStep ? lab(th) + (P.hStep < n ? ' …' : '') : '–', P.hStep === n ? 'good' : '');
      set('mb-s-b', obj ? 'Σ² ' + P.brute.toFixed(1) : P.brute.toFixed(1) + ' min');
      set('mb-s-gw', P.gStep ? tg.w.toFixed(1) + ' min' : '–', tg.w > 10 ? 'bad' : '');
      set('mb-s-hw', P.hStep ? th.w.toFixed(1) + ' min' : '–');
      set('mb-s-re', String(P.re), P.re ? 'warn' : '');
      drawMap(ga, ha);
    }

    function drawMap(ga, ha) {
      const p = sim.prepCanvas($('mb-map'));
      if (!p) return;
      const { ctx: g, w, h } = p;
      const k = Math.min(w / MW, h / MH), ox = (w - MW * k) / 2, oy = (h - MH * k) / 2;
      const X = (x) => ox + x * k, Y = (y) => oy + y * k;
      g.fillStyle = '#0b1220'; g.fillRect(X(0), Y(0), MW * k, MH * k);
      g.fillStyle = 'rgba(56,189,248,.28)'; g.fillRect(X(RIVER_X - RIVER_W), Y(0), 2 * RIVER_W * k, MH * k);
      g.fillStyle = '#94a3b8'; for (const b of BRIDGES) g.fillRect(X(RIVER_X - RIVER_W - 60), Y(b) - 2, (2 * RIVER_W + 120) * k, 4);
      const route = (d, r, col, off, dash) => {
        g.strokeStyle = col; g.lineWidth = 2; g.setLineDash(dash);
        g.beginPath(); g.moveTo(X(d.x) + off, Y(d.y) + off);
        for (const wp of routeWaypoints(d.x, d.y, r.x, r.y)) g.lineTo(X(wp.x) + off, Y(wp.y) + off);
        g.stroke(); g.setLineDash([]);
      };
      ga.forEach((j, i) => { if (j >= 0) route(P.drivers[j], P.riders[i], 'rgba(245,158,11,.9)', -2, []); });
      ha.forEach((j, i) => { if (j >= 0) route(P.drivers[j], P.riders[i], 'rgba(34,197,94,.9)', 2, [5, 4]); });
      g.font = '11px ui-monospace, monospace';
      P.drivers.forEach((d, j) => { g.fillStyle = '#22c55e'; g.fillRect(X(d.x) - 4, Y(d.y) - 4, 8, 8); g.fillStyle = '#bbf7d0'; g.fillText('D' + (j + 1), X(d.x) + 6, Y(d.y) - 4); });
      P.riders.forEach((r, i) => { g.fillStyle = '#fff'; g.beginPath(); g.arc(X(r.x), Y(r.y), 5, 0, Math.PI * 2); g.fill(); g.fillStyle = '#e2e8f0'; g.fillText('R' + (i + 1), X(r.x) + 7, Y(r.y) + 12); });
      g.fillStyle = '#94a3b8'; g.fillText('amber = greedy · dashed green = Hungarian · routes follow roads and bridges', X(0) + 6, Y(0) + 12);
    }

    function stepG() {
      if (P.gStep >= P.g.length) return false;
      const [i, j] = P.g[P.gStep++];
      L.log('Greedy ' + P.gStep + ': R' + (i + 1) + ' → D' + (j + 1) + ' (' + P.eta[i][j].toFixed(1) + ' min) — decision is final.', '');
      if (P.gStep === P.g.length) { const t = totals(gAsg()); L.log('Greedy done: total ' + t.s.toFixed(1) + ' min, worst ' + t.w.toFixed(1) + ' min' + (t.c > P.brute + 1e-6 ? ' — ' + ((t.c / P.brute - 1) * 100).toFixed(0) + '% worse than optimal on the chosen objective.' : ' — optimal on this instance.'), t.c > P.brute + 1e-6 ? 'warn' : 'ok'); }
      return true;
    }
    function stepH() {
      if (P.hStep >= P.h.length) return false;
      const prev = hAsg().slice(); P.hStep++;
      const cur = hAsg(); P.prevChg = new Set();
      const moves = [];
      for (let i = 0; i < P.hStep - 1; i++) if (prev[i] !== cur[i]) { P.prevChg.add(i); moves.push('R' + (i + 1) + ': D' + (prev[i] + 1) + '→D' + (cur[i] + 1)); }
      P.re += moves.length;
      const i = P.hStep - 1;
      L.log('Hungarian row ' + P.hStep + ': add R' + (i + 1) + ' → D' + (cur[i] + 1) + ' (' + P.eta[i][cur[i]].toFixed(1) + ' min)' + (moves.length ? '; augmenting path re-assigns ' + moves.join(', ') : '; no re-assignment needed'), moves.length ? 'warn' : '');
      if (P.hStep === P.h.length) { const t = totals(cur); L.log('Hungarian done: total ' + t.s.toFixed(1) + ' min, worst ' + t.w.toFixed(1) + ' min; matches brute force: ' + (Math.abs(t.c - P.brute) < 1e-6 ? 'yes ✔' : 'NO'), 'ok'); }
      return true;
    }
    nIn.addEventListener('input', () => { nOut.textContent = nIn.value; });
    nIn.addEventListener('change', randomInstance);
    $('mb-extra').addEventListener('change', randomInstance);
    $('mb-order').addEventListener('change', () => { plan(); L.log('Greedy order: ' + ($('mb-order').value === 'rider' ? 'rider arrival order' : 'global cheapest edge first'), 'info'); });
    $('mb-obj').addEventListener('change', () => { plan(); L.log('Objective: ' + ($('mb-obj').value === 'sq' ? 'Σ ETA² — long pickups are penalised quadratically' : 'Σ ETA'), 'info'); });
    $('mb-new').addEventListener('click', randomInstance);
    $('mb-trap').addEventListener('click', trap);
    $('mb-sg').addEventListener('click', () => { stepG(); render(); });
    $('mb-sh').addEventListener('click', () => { stepH(); render(); });
    $('mb-all').addEventListener('click', () => { while (stepG()); while (stepH()); render(); });
    trap();
    void ctx;
  }
})();
