/* Module 11 — ETA, Routing & Maps */
(function () {
  const { c, sim } = CA;

  const CODE = {
    goDijkstra: `
// Dijkstra with a binary heap: O((V + E) log V). Edge weight = travel time (seconds).
type Edge struct{ To int32; Sec float32 }
type Graph struct{ Adj [][]Edge }

func (g *Graph) Shortest(src, dst int32) (float32, []int32) {
    dist := make([]float32, len(g.Adj)); prev := make([]int32, len(g.Adj))
    for i := range dist { dist[i] = math.MaxFloat32; prev[i] = -1 }
    dist[src] = 0
    pq := &minHeap{{node: src, d: 0}}
    for pq.Len() > 0 {
        it := heap.Pop(pq).(item)
        if it.d > dist[it.node] { continue }          // stale heap entry (lazy deletion)
        if it.node == dst { break }                    // settled target: done (one-to-one)
        for _, e := range g.Adj[it.node] {
            if nd := it.d + e.Sec; nd < dist[e.To] {
                dist[e.To], prev[e.To] = nd, it.node
                heap.Push(pq, item{node: e.To, d: nd})
            }
        }
    }
    return dist[dst], walk(prev, dst)
}`,
    pyAstar: `
import heapq, math

def astar(g, src, dst, coord, vmax):
    """A*: Dijkstra ordered by g(n) + h(n). h = straight-line distance / fastest possible speed
    is ADMISSIBLE (never overestimates travel time) and CONSISTENT, so the first time dst is
    popped its cost is optimal. Use the max speed in the graph (incl. free-flowing highways)."""
    h = lambda n: math.dist(coord[n], coord[dst]) / vmax
    dist = {src: 0.0}; prev = {}
    pq = [(h(src), src)]
    while pq:
        f, u = heapq.heappop(pq)
        if u == dst:
            return dist[u], prev
        if f > dist[u] + h(u) + 1e-9:            # stale entry
            continue
        for v, sec in g[u]:
            nd = dist[u] + sec
            if nd < dist.get(v, math.inf):
                dist[v] = nd; prev[v] = u
                heapq.heappush(pq, (nd + h(v), v))
    return math.inf, prev`,
    javaBidir: `
// Bidirectional Dijkstra: forward search on G from s, backward search on reverse(G) from t.
// mu = best s-t path seen so far through any node settled/reached by both searches.
// Stop when topF + topB >= mu  (no shorter path can still exist).
double mu = Double.POSITIVE_INFINITY;
while (!fwd.isEmpty() && !bwd.isEmpty()) {
    if (fwd.peekKey() + bwd.peekKey() >= mu) break;
    Search side = fwd.peekKey() <= bwd.peekKey() ? fwdSearch : bwdSearch;   // alternate by smaller key
    int u = side.settleNext();
    for (Arc a : side.graph().arcs(u)) {
        double nd = side.dist(u) + a.seconds;
        if (nd < side.dist(a.to)) side.relax(a.to, nd, u);
        double other = side.other().dist(a.to);          // reached from the other side?
        if (other < Double.POSITIVE_INFINITY && nd + other < mu) { mu = nd + other; meet = a.to; }
    }
}`,
    pyCH: `
# Contraction Hierarchies (Geisberger et al., 2008) — the idea in 25 lines.
# PREPROCESS: order nodes by "importance" (edge difference, depth, ...). Contract them one by one:
# removing v, for every pair of neighbours (u, w) where u->v->w is the ONLY shortest u->w path
# (checked by a local "witness search"), add a shortcut u->w with weight w(u,v)+w(v,w).
def contract(G, order):
    rank = {v: i for i, v in enumerate(order)}
    for v in order:
        for u, wu in G.in_edges(v):
            for w, ww in G.out_edges(v):
                if u == w: continue
                if witness_dist(G, u, w, exclude=v, limit=wu + ww) > wu + ww:
                    G.add_shortcut(u, w, wu + ww, via=v)     # remember 'via' to unpack the path
        G.mark_contracted(v)
    return rank

# QUERY: bidirectional Dijkstra that only relaxes edges going UP in rank (forward from s,
# backward from t). Each side explores a few hundred nodes even on a continental graph.
def ch_query(G, rank, s, t):
    up = lambda u: [(w, c) for w, c in G.all_out(u) if rank[w] > rank[u]]
    down = lambda u: [(w, c) for w, c in G.all_in(u) if rank[w] > rank[u]]
    return bidirectional_dijkstra(s, t, fwd_arcs=up, bwd_arcs=down)   # then unpack shortcuts`,
    sqlSpeeds: `
-- Live traffic: the fleet is the sensor. Map-matched GPS traces -> per-segment traversal speeds.
-- (Streaming job, e.g. Flink, 1-minute tumbling windows; shown as SQL for readability.)
SELECT segment_id,
       TUMBLE_END(event_time, INTERVAL '1' MINUTE)             AS window_end,
       COUNT(*)                                                 AS n_traversals,
       APPROX_PERCENTILE(speed_mps, 0.5)                        AS p50_speed,
       -- blend with history when the sample is thin (Bayesian-style shrinkage):
       (COUNT(*) * APPROX_PERCENTILE(speed_mps, 0.5) + 5 * MAX(hist.speed_mps))
         / (COUNT(*) + 5)                                       AS blended_speed
FROM   segment_traversals t
JOIN   historical_speed hist                                    -- by segment, weekday, 15-min bucket
       ON hist.segment_id = t.segment_id AND hist.bucket = bucket_of(t.event_time)
WHERE  t.is_moving_traffic = TRUE                               -- drop drivers parked/picking up
GROUP BY segment_id, TUMBLE(event_time, INTERVAL '1' MINUTE);`,
    pyResidual: `
# ETA = routing_engine_eta + learned residual (the shape publicly described for DeepETA).
# The routing engine (graph + live speeds) gets the physics right; the model learns what the graph
# cannot see: parking/pickup time, airport curb queues, systematic bias of a segment at 6pm, etc.
def predict_eta(req, route):
    base = route.eta_seconds                                  # from the routing engine
    feats = {
        "base_eta": base, "route_km": route.km,
        "origin_cell": h3(req.origin, 8), "dest_cell": h3(req.dest, 8),   # embedded, hashed
        "hour_of_week": req.ts.hour + 24 * req.ts.weekday(),
        "request_type": req.kind,        # pickup vs dropoff vs delivery (very different residuals)
        "live_speed_ratio": route.live_speed / route.hist_speed,
    }
    residual = model(feats)                                   # few-ms model, served next to routing
    return max(30.0, base + residual)

# Asymmetric loss: under-estimating ETA (car arrives LATER than promised) hurts more than over.
def asymmetric_huber(err, delta=60.0, under_w=1.5):          # err = predicted - actual (seconds)
    a = abs(err); q = 0.5 * a * a if a <= delta else delta * (a - 0.5 * delta)
    return under_w * q if err < 0 else q`,
    goCache: `
// Cell-pair ETA cache for candidate PRUNING (not for the final promised ETA).
// Key: (H3 res-8 origin cell, res-8 dest cell, 15-min time bucket). TTL short enough to follow traffic.
type key struct{ O, D uint64; Bucket uint16 }

func (s *EtaSvc) Approx(o, d LatLng, now time.Time) (sec float32, hit bool) {
    k := key{h3.Cell(o, 8), h3.Cell(d, 8), bucket(now)}
    if v, ok := s.cache.Get(k); ok && now.Sub(v.At) < 2*time.Minute {
        return v.Sec + intraCellCorrection(o, d), true
    }
    sec = s.router.Eta(centroid(k.O), centroid(k.D))          // one exact call fills the cell pair
    s.cache.Set(k, entry{Sec: sec, At: now})
    return sec + intraCellCorrection(o, d), false
}

// Matching: approximate all ~50 candidates, exact one-to-many for the top 8.
func (s *EtaSvc) Rank(pickup LatLng, cands []Driver) []Ranked {
    approx := make([]Ranked, 0, len(cands))
    for _, d := range cands { a, _ := s.Approx(d.Pos, pickup, time.Now()); approx = append(approx, Ranked{d, a}) }
    sort.Slice(approx, func(i, j int) bool { return approx[i].Sec < approx[j].Sec })
    top := approx[:min(8, len(approx))]
    exact := s.router.ManyToOne(positions(top), pickup)      // one matrix call, not 8 calls
    for i := range top { top[i].Sec = exact[i] }
    return top
}`,
    pyHmm: `
# HMM map matching (Newson & Krumm, 2009), Viterbi over candidate road segments per GPS point.
# emission:   how likely is this GPS fix given the car is on segment s?  N(dist(fix, s); 0, sigma~5-10 m)
# transition: how likely is moving s_i -> s_j? exp(-|route_dist - great_circle_dist| / beta)
def viterbi(fixes, candidates, emit, trans):
    V = [{s: math.log(emit(fixes[0], s)) for s in candidates[0]}]; back = [{}]
    for t in range(1, len(fixes)):
        V.append({}); back.append({})
        for s in candidates[t]:
            best, arg = max((V[t-1][p] + math.log(trans(p, s, fixes[t-1], fixes[t])), p) for p in candidates[t-1])
            V[t][s] = best + math.log(emit(fixes[t], s)); back[t][s] = arg
    s = max(V[-1], key=V[-1].get); path = [s]
    for t in range(len(fixes) - 1, 0, -1):
        s = back[t][s]; path.append(s)
    return path[::-1]`,
  };

  /* ======================= routing engine (lab 1) ======================= */
  // A grid city: COLS x ROWS intersections, 150 m blocks, river between two columns crossable only at bridges,
  // arterials (faster), one-way streets, a congestible "downtown" and an optional accident jam on the north bridge.
  const V_LOCAL = 8, V_ART = 14, V_MAX = 14; // m/s (~29 and ~50 km/h)
  function buildCity(o) {
    const cols = o.cols, rows = o.rows, S = o.spacing || 150, n = cols * rows;
    const rc = Math.floor(cols / 2) - 1; // river between column rc and rc+1
    const bridges = o.bridges || [Math.round(rows * 0.2), Math.round(rows * 0.75)];
    const isArtRow = (r) => r % 5 === 2, isArtCol = (c0) => c0 % 6 === 3 || c0 === rc || c0 === rc + 1;
    const x = new Float64Array(n), y = new Float64Array(n);
    for (let r = 0; r < rows; r++) for (let c0 = 0; c0 < cols; c0++) { x[r * cols + c0] = c0 * S + (c0 > rc ? 120 : 0); y[r * cols + c0] = r * S; }
    const dt = o.down || { c0: Math.round(cols * 0.62), c1: Math.round(cols * 0.9), r0: Math.round(rows * 0.2), r1: Math.round(rows * 0.7) };
    const cong = o.congestion || 1, jam = !!o.jam, jamRow = bridges[0];
    const edges = []; // [from, to, sec, kind]
    const add = (a, b, art, kind) => {
      const ra = Math.floor(a / cols), ca = a % cols, rb = Math.floor(b / cols), cb = b % cols;
      const len = Math.hypot(x[a] - x[b], y[a] - y[b]);
      let v = art ? V_ART : V_LOCAL;
      const inDown = (r, c1) => r >= dt.r0 && r <= dt.r1 && c1 >= dt.c0 && c1 <= dt.c1;
      if (inDown(ra, ca) && inDown(rb, cb)) v /= cong;
      if (jam && ra === jamRow && rb === jamRow && Math.min(ca, cb) >= rc - 2 && Math.max(ca, cb) <= rc + 3) v /= 12;
      edges.push([a, b, len / v, kind]);
    };
    for (let r = 0; r < rows; r++) {
      for (let c0 = 0; c0 < cols - 1; c0++) {
        const a = r * cols + c0, b = a + 1;
        if (c0 === rc && bridges.indexOf(r) < 0) continue; // river
        const art = isArtRow(r) || (c0 === rc);
        const kind = c0 === rc ? 'bridge' : art ? 'art' : 'local';
        if (!art && r % 5 === 0) { if (r % 10 === 0) add(a, b, false, 'oneway'); else add(b, a, false, 'oneway'); continue; }
        add(a, b, art, kind); add(b, a, art, kind);
      }
    }
    for (let c0 = 0; c0 < cols; c0++) {
      for (let r = 0; r < rows - 1; r++) {
        const a = r * cols + c0, b = a + cols, art = isArtCol(c0);
        if (!art && c0 % 4 === 1) { if (c0 % 8 === 1) add(a, b, false, 'oneway'); else add(b, a, false, 'oneway'); continue; }
        add(a, b, art, art ? 'art' : 'local'); add(b, a, art, art ? 'art' : 'local');
      }
    }
    const csr = (rev) => {
      const off = new Int32Array(n + 1), to = new Int32Array(edges.length), w = new Float64Array(edges.length), kd = [];
      for (const e of edges) off[(rev ? e[1] : e[0]) + 1]++;
      for (let i = 0; i < n; i++) off[i + 1] += off[i];
      const pos = off.slice(0, n);
      for (const e of edges) { const u = rev ? e[1] : e[0]; const k = pos[u]++; to[k] = rev ? e[0] : e[1]; w[k] = e[2]; kd[k] = e[3]; }
      return { off, to, w, kd };
    };
    return { n, cols, rows, S, x, y, rc, bridges, down: dt, jamRow, edges, fwd: csr(false), bwd: csr(true) };
  }

  class Heap {
    constructor() { this.k = []; this.v = []; }
    get size() { return this.k.length; }
    top() { return this.k[0]; }
    push(key, val) {
      const k = this.k, v = this.v; let i = k.length; k.push(key); v.push(val);
      while (i > 0) { const p = (i - 1) >> 1; if (k[p] <= key) break; k[i] = k[p]; v[i] = v[p]; i = p; }
      k[i] = key; v[i] = val;
    }
    pop() {
      const k = this.k, v = this.v, rv = v[0], lk = k.pop(), lv = v.pop(), n = k.length;
      if (n) {
        let i = 0;
        for (;;) { let l = 2 * i + 1; if (l >= n) break; if (l + 1 < n && k[l + 1] < k[l]) l++; if (k[l] >= lk) break; k[i] = k[l]; v[i] = v[l]; i = l; }
        k[i] = lk; v[i] = lv;
      }
      return rv;
    }
  }

  /* Step-able search: algo = 'dijkstra' | 'astar' | 'wastar' (weighted, h x 2) | 'bidir' */
  class Search {
    constructor(G, s, t, algo) {
      this.G = G; this.s = s; this.t = t; this.algo = algo;
      const n = G.n;
      this.df = new Float64Array(n).fill(Infinity); this.db = new Float64Array(n).fill(Infinity);
      this.pf = new Int32Array(n).fill(-1); this.pb = new Int32Array(n).fill(-1);
      this.mark = new Uint8Array(n); // bit 1 = settled forward, bit 2 = settled backward
      this.order = []; // settle order (for animation): node | (side << 24)
      this.hf = new Heap(); this.hb = new Heap();
      this.w = algo === 'wastar' ? 2 : algo === 'astar' ? 1 : 0;
      this.df[s] = 0; this.hf.push(this.h(s), s);
      if (algo === 'bidir') { this.db[t] = 0; this.hb.push(0, t); }
      this.mu = Infinity; this.meet = -1; this.done = false; this.cost = Infinity; this.path = [];
      this.settled = 0; this.relaxed = 0; this.pushes = 1;
    }
    h(u) { if (!this.w) return 0; const G = this.G; return (this.w * Math.hypot(G.x[u] - G.x[this.t], G.y[u] - G.y[this.t])) / V_MAX; }
    step() {
      if (this.done) return false;
      if (this.algo === 'bidir') return this.stepBi();
      const G = this.G, H = this.hf, d = this.df;
      while (H.size) {
        const key = H.top(), u = H.pop();
        if (key > d[u] + this.h(u) + 1e-9) continue; // stale
        this.mark[u] |= 1; this.settled++; this.order.push(u);
        if (u === this.t) { this.finish(d[u], u, -1); return false; }
        const { off, to, w } = G.fwd;
        for (let k = off[u]; k < off[u + 1]; k++) {
          const v = to[k], nd = d[u] + w[k]; this.relaxed++;
          if (nd < d[v]) { d[v] = nd; this.pf[v] = u; H.push(nd + this.h(v), v); this.pushes++; }
        }
        return true;
      }
      this.finish(Infinity, -1, -1); return false;
    }
    stepBi() {
      const G = this.G;
      for (;;) {
        const F = this.hf, B = this.hb;
        if (!F.size || !B.size || F.top() + B.top() >= this.mu) { this.finish(this.mu, this.meet, this.meet); return false; }
        const fwd = F.top() <= B.top();
        const Hp = fwd ? F : B, d = fwd ? this.df : this.db, od = fwd ? this.db : this.df, pr = fwd ? this.pf : this.pb, gr = fwd ? G.fwd : G.bwd;
        const key = Hp.top(), u = Hp.pop();
        if (key > d[u] + 1e-9) continue;
        this.mark[u] |= fwd ? 1 : 2; this.settled++; this.order.push(u | ((fwd ? 0 : 1) << 24));
        for (let k = gr.off[u]; k < gr.off[u + 1]; k++) {
          const v = gr.to[k], nd = d[u] + gr.w[k]; this.relaxed++;
          if (nd < d[v]) { d[v] = nd; pr[v] = u; Hp.push(nd, v); this.pushes++; }
          if (od[v] < Infinity && d[v] + od[v] < this.mu) { this.mu = d[v] + od[v]; this.meet = v; }
        }
        return true;
      }
    }
    finish(cost, mf) {
      this.done = true; this.cost = cost;
      if (cost === Infinity || mf < 0) return;
      const p = []; for (let u = mf; u >= 0; u = this.pf[u]) p.push(u);
      p.reverse();
      if (this.algo === 'bidir') for (let u = this.pb[mf]; u >= 0; u = this.pb[u]) p.push(u);
      this.path = p;
    }
    run() { while (this.step()); return this; }
  }

  function pathStats(G, path) {
    let len = 0, bridges = 0, oneway = 0;
    for (let i = 1; i < path.length; i++) {
      const a = path[i - 1], b = path[i]; len += Math.hypot(G.x[a] - G.x[b], G.y[a] - G.y[b]);
      const { off, to, kd } = G.fwd;
      for (let k = off[a]; k < off[a + 1]; k++) if (to[k] === b) { if (kd[k] === 'bridge') bridges++; if (kd[k] === 'oneway') oneway++; break; }
    }
    return { len, bridges, oneway };
  }

  /* ======================= ETA serving model (lab 2) ======================= */
  const EW = 10000, EH = 5000, ERIVER = 5000, ERW = 200, EBR = [1300, 3700];
  function eRoad(ax, ay, bx, by) {
    if ((ax < ERIVER) === (bx < ERIVER)) return Math.abs(ax - bx) + Math.abs(ay - by);
    let best = Infinity; for (const b of EBR) best = Math.min(best, Math.abs(ay - b) + Math.abs(b - by));
    return Math.abs(ax - bx) + best;
  }
  const eSpeed = (x, y) => 9 * (1 - 0.45 * Math.exp(-((x - 7200) ** 2 + (y - 1900) ** 2) / (2 * 1500 * 1500)));
  function hash2(a, b) { let h = (Math.imul(a | 0, 73856093) ^ Math.imul(b | 0, 19349663)) >>> 0; h = Math.imul(h ^ (h >>> 15), 2246822507) >>> 0; return (h >>> 8) / 16777216; }
  // "truth": road distance over the river, speed of the areas traversed, fixed per-pair circuity/idiosyncrasy (±25%: lights, turns, one-ways)
  function eTrue(ax, ay, bx, by) {
    const v = (eSpeed(ax, ay) + eSpeed(bx, by) + eSpeed((ax + bx) / 2, (ay + by) / 2)) / 3;
    const noise = 1 + 0.5 * (hash2(Math.round(ax / 40) * 7919 + Math.round(ay / 40), Math.round(bx / 40) * 104729 + Math.round(by / 40)) - 0.5);
    return (eRoad(ax, ay, bx, by) / v) * noise + 25;
  }
  const eHav = (ax, ay, bx, by) => Math.hypot(ax - bx, ay - by) / 9 + 25;

  CA.register({
    id: 'eta-routing-maps',
    section: 'core',
    order: 110,
    title: 'ETA, Routing & Maps',
    level: 'Staff',
    minutes: 80,
    labs: 2,
    tags: ['routing', 'Dijkstra', 'A*', 'Contraction Hierarchies', 'CRP', 'traffic', 'DeepETA', 'map matching', 'ETA serving'],
    summary: 'How a ride-hailing platform answers "how long will it take?" hundreds of thousands of times per second: the road graph, Dijkstra → A* → bidirectional → Contraction Hierarchies / CRP, live traffic from the fleet, ML residual correction (DeepETA-style), many-to-many ETA serving for matching, caching and pruning, accuracy metrics and what breaks.',
    render(root, ctx) {
      root.innerHTML = `
<style>
  .m-eta-routing-maps .er-row { display:flex; flex-wrap:wrap; gap:10px 18px; align-items:center; margin:8px 0; }
  .m-eta-routing-maps .er-row label { display:flex; gap:6px; align-items:center; font-size:13px; }
  .m-eta-routing-maps canvas.er-map { height:430px; cursor:crosshair; }
  .m-eta-routing-maps canvas.ec-map { height:300px; }
  .m-eta-routing-maps canvas.ec-chart { height:220px; }
  .m-eta-routing-maps .er-legend { display:flex; flex-wrap:wrap; gap:14px; font-size:12px; opacity:.85; margin:4px 0 8px; }
  .m-eta-routing-maps .er-legend i { display:inline-block; width:12px; height:4px; margin-right:5px; vertical-align:2px; }
  .m-eta-routing-maps .er-note { font-size:13px; opacity:.9; margin:6px 0; }
</style>
<div class="m-eta-routing-maps">

<h2>1. Why ETA is the most-called number in the system</h2>
<p>"How long until the car arrives?" and "how long is the trip?" are asked far more often than any trip is taken. Every surface depends on it:</p>
${c.table(['Consumer', 'Question', 'Shape', 'Latency budget', 'Volume driver'], [
  ['Rider app, before request', 'Nearest car ETA per product ("3 min")', 'many-to-one (nearby cars → rider)', '~100 ms', 'Every app open / map move (polling every few s)'],
  ['Matching / dispatch', 'Pickup ETA for every candidate driver of every request', 'many-to-many (candidates × riders in batch)', '20–60 ms', 'requests × candidates (×10–50)'],
  ['Upfront pricing', 'Trip duration + distance for the fare', 'one-to-one, full route', '~100–200 ms', 'Every fare quote'],
  ['On-trip', 'Live arrival time, rerouting', 'one-to-one, refreshed every ~10–30 s', '~200 ms', 'Active trips'],
  ['Delivery (Eats)', 'Courier → restaurant → eater, prep time', 'chained legs + ML for prep', '~100 ms', 'Orders × couriers'],
  ['Supply positioning, pooling', 'Cell-to-cell travel time matrices', 'matrix, batch', 'seconds', 'Periodic jobs'],
])}
<p><b>Back-of-envelope (assumptions, not Uber figures):</b> ~30M trips/day across rides and delivery is ~350 requests/s on average; peaks run 3–5× that, so take <b>~2K requests/s globally at peak</b>, with ~50 candidates each considered by matching → <b>~100K pickup-ETA pairs/s</b> just for dispatch. Add pre-request "cars nearby" ETAs (say 50K app sessions/s × ~5 products, mostly cacheable), fare quotes and on-trip refreshes, and the routing tier serves <b>several hundred thousand ETA computations per second</b>. If each point-to-point query cost 5 ms of CPU (plain Dijkstra on a metro graph), that is ~2,500 cores just for dispatch pairs; with Contraction Hierarchies at ~0.1–0.3 ms and many-to-many batching, it is tens of cores. The algorithm choice is a <b>100× infrastructure</b> decision.</p>
${c.callout('info', 'What Uber has said publicly (and what is estimate)', 'Uber has published about its ETA work: <b>DeepETA</b> (2022 engineering blog) describes a deep-learning model that predicts the <em>residual</em> between the routing engine\'s ETA and observed outcomes, served at very high QPS with low single-digit-ms latency. Uber has referred to its in-house routing engine as <b>Gurafu</b> in some public material and has described using OpenStreetMap among its map data sources. Exact graph sizes, QPS and internal algorithms beyond those posts are not public — the numbers in this module are labelled estimates or come from the published routing literature.')}

<h2>2. Mock interview: "Design the ETA service"</h2>
${c.dialogue([
  { who: 'i', text: 'Matching needs the pickup ETA for each candidate driver. How do you compute it?' },
  { who: 'bad', text: 'Haversine distance divided by average city speed — say 30 km/h. It is fast and good enough.' },
  { who: 'note', text: 'Straight-line ETA ignores the road network: a driver 400 m away across a river with the nearest bridge 2 km away is 12+ minutes, not 1. One-ways, highways, turn restrictions, and traffic all break it. It is only good as a cheap prefilter.' },
  { who: 'good', text: 'Two layers. A <b>routing engine</b> on a directed road graph (nodes = intersections, edges = segments with travel time from live + historical speeds), answering one-to-many queries with a speed-up technique like Contraction Hierarchies — sub-millisecond per query on a metro graph. Then an <b>ML correction</b> that predicts the residual between the graph ETA and reality (pickup behaviour, curb time, systematic biases). For matching I don\'t compute exact ETAs for all candidates: haversine/cached cell-pair ETAs prune ~50 candidates to the top ~8, then one many-to-one exact call ranks those.' },
  { who: 'i', text: 'Why not just Dijkstra? It is optimal.' },
  { who: 'c', text: 'It is optimal and it explores a disc whose radius is the answer: on a city graph a 20-minute query settles hundreds of thousands of nodes — milliseconds to tens of milliseconds each. A* with a straight-line/v<sub>max</sub> heuristic settles maybe 2–3× fewer; bidirectional ~1.5–2× fewer. Neither gives the 1000× we need at hundreds of thousands of QPS. Contraction Hierarchies preprocess the graph (minutes) by adding shortcuts so queries only climb a node hierarchy: hundreds of settled nodes, well under a millisecond even on a continental graph, as published by Geisberger et al. (2008).' },
  { who: 'i', text: 'Traffic changes every minute. CH preprocessing takes minutes. Contradiction?' },
  { who: 'c', text: 'Yes — that is the key trade-off. Options: (1) <b>Customizable Route Planning (CRP)</b> / multi-level partitions: the expensive, metric-independent partition is computed rarely; the cheap "customization" with new weights runs in seconds (and per-cell in parallel), so you can apply live speeds every minute. (2) CH on free-flow/historical weights for the topology plus a <b>customizable CH</b> variant that re-weights shortcuts quickly. (3) Keep the routing weights at a time-of-day historical profile and let the ML layer correct for live conditions. In practice you combine them: live speeds feed the graph on a 1–5 minute cadence; the residual model mops up.' },
  { who: 'i', text: 'Where do live speeds come from?' },
  { who: 'c', text: 'The fleet is the sensor. ~250K location updates/s (see the ingestion module) are map-matched to road segments; each traversal gives a segment speed. Aggregate per segment per minute (median, outlier-filtered, excluding pickups/parking), and blend with the historical profile for that segment and 15-min time-of-week bucket when samples are thin. Freshness: a jam appears in ~1–3 minutes on busy roads, but quiet roads may have no samples for an hour, so history dominates there.' },
  { who: 'i', text: 'Your ETA says 4 minutes and the driver arrives in 7. Which matters more — over or underestimating?' },
  { who: 'c', text: 'Underestimating is worse for pickup: the rider walks out and waits, and trust drops. Overestimating loses conversions (the rider picks a competitor) and makes matching rank badly. So I measure both: MAE and p50/p90 absolute error, plus <b>signed bias per segment</b> (airports, downtown at 6 pm, new markets), and train with an asymmetric loss — DeepETA used an asymmetric Huber loss for exactly this. I would also track ranking quality for matching: how often the chosen driver was not the truly fastest.' },
  { who: 'i', text: 'Matching hammers you with 50 candidates × 2K requests/s, and then a concert ends. What protects the ETA tier?' },
  { who: 'c', text: 'Three layers. Reduce work: prefilter to top-k, one many-to-one call per request instead of k calls, cell-pair cache for pruning. Isolate: separate pools (or priorities) for dispatch versus pre-request "cars nearby" ETAs, so a browsing spike can\'t starve dispatch. Degrade: when saturated, drop k from 8 to 3, serve pre-request ETAs from cache only, and shed lowest-value traffic; autoscaling takes minutes, a concert lasts seconds. Lab 2 simulates exactly this.' },
])}

<h2>3. The road network as a graph</h2>
<p>Road map data (OpenStreetMap, commercial vendors, and the platform\'s own corrections) becomes a <b>directed weighted graph</b>:</p>
<ul>
<li><b>Nodes</b> = intersections (and shape points collapsed away). <b>Edges</b> = directed road segments between intersections. A two-way street is two edges; a one-way street is one.</li>
<li><b>Weights</b> = travel time, not distance: length / speed, where speed comes from road class, live traffic and historical profiles. Distances are kept as a secondary metric (fares, fuel).</li>
<li><b>Turn restrictions and turn costs</b> ("no left turn", "no U-turn", a left across traffic costs 20–40 s more than a right) cannot be expressed on a node-based graph. Use an <b>edge-based (line) graph</b> — nodes are directed segments, edges are allowed turns with turn cost — at ~2–3× the size, or handle turn tables during search.</li>
<li><b>Attributes</b>: access restrictions (bus-only, private, gated communities), time-dependent restrictions (no-entry 7–9 am), vehicle restrictions (height, trucks), toll, ferry, pickup/dropoff allowed, and road closures from incident feeds.</li>
<li><b>Size</b> (published benchmark figures, for intuition): the DIMACS road graphs — Western Europe ~18M nodes / ~42M edges, USA ~24M nodes / ~58M edges. A large metro area is ~1–3M nodes. With 4-byte IDs and weights, a metro graph plus CH shortcuts fits in a few hundred MB — the whole thing lives in RAM on every routing node, replicated per region.</li>
</ul>
${c.diagram(`  OSM / vendor data ──▶ graph build (nightly / on map edits) ──▶ base graph + attributes ──▶ preprocessing (CH / partitions)
                                                                                                │
  driver GPS (250K/s) ──▶ map matching ──▶ segment traversals ──▶ speed aggregation (1 min) ──▶ │ weights (live ⊕ historical)
                                                                                                ▼
                         ETA request ──▶ routing engine (in-memory graph, many replicas) ──▶ base ETA + route
                                                                                                │
                                                       ML residual model (features: route, time, place, type)
                                                                                                ▼
                                                                    ETA served to matching / rider / pricing`, 'ETA pipeline: map build, live weights, routing, ML correction')}

<h2>4. Shortest paths: Dijkstra, A*, bidirectional</h2>
${c.code(CODE.goDijkstra, { lang: 'go', title: 'Dijkstra (binary heap, lazy deletion, early exit at target)' })}
<p><b>Dijkstra</b> settles nodes in order of distance from the source — a growing "disc" in travel time. With a binary heap: O((V+E) log V). Early exit when the target is settled makes one-to-one cheaper, but the explored region is still proportional to the area of a disc whose radius is the answer: double the trip, ~4× the work.</p>
<p><b>A*</b> orders the queue by <code>g(n) + h(n)</code> with <code>h(n) = straight_line(n, target) / v_max</code>. This is <b>admissible</b> (never overestimates, since nothing can be faster than v<sub>max</sub> in a straight line) and <b>consistent</b>, so A* is still optimal. The catch for road networks: v<sub>max</sub> must be the fastest speed anywhere (a motorway at 110 km/h), while most of the city drives at 25 km/h, so h is a weak lower bound and A* only saves 2–3×. Better potentials come from <b>landmarks (ALT)</b>: precompute distances to ~16 landmarks; the triangle inequality gives much tighter bounds.</p>
${c.code(CODE.pyAstar, { lang: 'python', title: 'A* with an admissible heuristic' })}
<p><b>Bidirectional Dijkstra</b> searches forward from s and backward from t (on the reverse graph) and stops when <code>top_f + top_b ≥ μ</code>, μ being the best meeting path. Two discs of radius r/2 have half the area of one disc of radius r — about 2× fewer nodes. Its real importance: it is the query skeleton of CH and other hierarchical methods.</p>
${c.code(CODE.javaBidir, { lang: 'java', title: 'Bidirectional Dijkstra stopping criterion' })}
${c.table(['Algorithm', 'Optimal?', 'Settled nodes (300×300 grid, avg, measured in this page\'s JS)', 'Notes'], [
  ['Dijkstra', 'Yes', '~54,000 (~4 ms)', 'Explores everything closer than the target'],
  ['A* (h = euclid / v_max)', 'Yes', '~21,000 (~2.5 ms)', 'Weak bound when v_max ≫ typical speed'],
  ['Bidirectional Dijkstra', 'Yes', '~36,000 (~3 ms)', 'Two half-radius discs'],
  ['Weighted A* (2·h)', 'No — 10–20% longer routes measured', '~6,000–8,000', 'Inadmissible: fast but wrong. Never for fares/ETAs'],
  ['Contraction Hierarchies', 'Yes', 'hundreds (continental graphs, published)', 'Needs preprocessing; weights change → re-customize'],
])}
<p class="er-note">The first four rows are measured by the "Big-graph benchmark" button in Lab 1 (your numbers will vary by device). They demonstrate the point: goal-direction and bidirectionality give constant factors; only preprocessing-based hierarchy gives orders of magnitude.</p>

<h2>5. Speed-up techniques: CH, CRP, and friends</h2>
<h3>5.1 Contraction Hierarchies (CH)</h3>
<p>Order nodes by importance (residential corners first, motorway junctions last). <b>Contract</b> each node in turn: remove it, and for every in-neighbour u and out-neighbour w whose shortest path ran through it, add a <b>shortcut</b> u→w with the summed weight (unless a "witness" path without it is as short). A query is a bidirectional Dijkstra that only relaxes edges going <b>up</b> the hierarchy; the two searches meet at a high-ranked node. Then shortcuts are unpacked recursively to recover the real path.</p>
${c.code(CODE.pyCH, { lang: 'python', title: 'Contraction Hierarchies: preprocessing and query sketch' })}
<ul>
<li><b>Published figures</b> (Geisberger, Sanders, Schultes, Delling 2008 and follow-ups): preprocessing of a continental road graph in minutes, queries in well under a millisecond, settling a few hundred nodes; shortcuts roughly double the edge count.</li>
<li><b>Many-to-many</b> (bucket-based CH): run backward upward searches from all targets once, store "buckets" at nodes, then each forward search scans buckets — an M×N matrix costs about M+N searches instead of M·N. This is exactly what matching needs (candidates × pickups).</li>
<li><b>Weakness</b>: weights are baked into shortcuts. A full re-contraction per traffic update is too slow; <b>Customizable CH</b> keeps a metric-independent order and re-computes shortcut weights in seconds.</li>
</ul>
<h3>5.2 Customizable Route Planning (CRP) / multi-level partitions</h3>
<p>CRP (Delling, Goldberg, Pajor, Werneck, 2011) splits work into three phases: (1) <b>metric-independent preprocessing</b> — partition the graph into nested cells with few boundary nodes (hours, rare); (2) <b>customization</b> — for each cell compute boundary-to-boundary "clique" distances under the current weights (seconds for a continent, parallel per cell, and only touched cells need recomputing); (3) <b>query</b> — bidirectional search over the overlay graph (milliseconds). The open-source OSRM router offers both CH and a multi-level-Dijkstra (MLD) pipeline built on this idea; MLD is the one to use when weights update frequently.</p>
${c.table(['Technique', 'Preprocessing', 'Query (continental)', 'Weight update', 'Fit for ride-hailing'], [
  ['Dijkstra / A*', 'none', '100 ms – seconds', 'instant', 'Small graphs, debugging, ground truth'],
  ['ALT (A* + landmarks)', 'minutes', '~10–100 ms', 'landmarks stay valid-ish (lower bounds) if weights only increase', 'Moderate; robust to traffic'],
  ['Contraction Hierarchies', 'minutes', '&lt; 1 ms', 'slow (full) / seconds (customizable CH)', 'Static or slowly-changing weights; many-to-many matrices'],
  ['CRP / MLD', 'hours (partition, rare)', '~1–10 ms', 'seconds (customization)', 'Live traffic every 1–5 min'],
  ['Hub labels', 'hours, large memory', 'microseconds', 'slow', 'Static distance oracles'],
])}

<h2>6. Live traffic: the fleet is the sensor</h2>
<p>A ride-hailing fleet is one of the densest probe-vehicle networks in its cities. Turning location pings into edge weights:</p>
${c.steps([
  { title: 'Map-match', body: 'Each driver\'s 4-second GPS trail is snapped to a sequence of road segments with an HMM (Viterbi) matcher — see section 8 and <a href="#/location-ingestion">location ingestion</a>. Output: (segment, enter_ts, exit_ts) traversals.' },
  { title: 'Filter', body: 'Drop traversals that are not "traffic": the driver is stopped for a pickup, parked, waiting at the airport lot, or on a segment endpoint where turning delay dominates. Remove GPS outliers (speed > 1.5× limit, teleports).' },
  { title: 'Aggregate', body: 'Per segment per 1-minute window: robust centre (median / trimmed mean) of traversal speed and the count. Streaming job keyed by segment_id (Kafka → Flink); ~10⁷ segments in a large region, most with zero samples in any given minute.' },
  { title: 'Blend', body: 'Shrink towards the historical profile (segment × 15-min time-of-week bucket) in proportion to sample count: live dominates on busy arterials, history on quiet residential streets. Propagate jams to neighbouring unsampled segments of the same road.' },
  { title: 'Publish', body: 'Every 1–5 min, ship the new weight vector to routing nodes (only changed segments), trigger CRP/customizable-CH re-customization for affected cells, version it, and log which weight version each ETA used — so you can debug "why did it say 4 min".' },
])}
${c.code(CODE.sqlSpeeds, { lang: 'sql', title: 'Per-segment speed aggregation with historical shrinkage (illustrative)' })}
<ul>
<li><b>Freshness vs noise</b>: a 1-min window with 3 samples is noisy (one driver stopping for coffee looks like a jam). A 15-min window is smooth but late. Use short windows with shrinkage and require multiple distinct drivers before declaring congestion.</li>
<li><b>Coverage bias</b>: the fleet drives where riders are; suburbs at night have no samples — history wins there. Incident feeds (closures, accidents) and third-party traffic data fill gaps.</li>
<li><b>Feedback loop</b>: if routing sends every driver around a jam, the detour road gets jammed and the original road shows free-flow with few samples. Smoothing and the residual model limit oscillation.</li>
<li><b>Privacy</b>: segment speeds are aggregates; raw trails stay in restricted storage with retention limits.</li>
</ul>

<h2>7. From graph ETA to the number you show: ML residuals</h2>
<p>A perfect shortest path on perfect weights still misses the things a graph does not model: time to find the rider at the curb, airport pickup ramps and queues, parking-lot exits, systematic speed bias of a segment at 6 pm on Fridays, driver behaviour, weather. The industry pattern (and Uber\'s published DeepETA approach) is a <b>hybrid</b>: keep the routing engine for physics and route geometry, and train a model to predict the <b>residual</b> <code>actual − routing_eta</code>.</p>
${c.code(CODE.pyResidual, { lang: 'python', title: 'Residual model contract and an asymmetric loss (illustrative)' })}
<p>What the DeepETA post described publicly (2022), summarised: Uber had previously used gradient-boosted trees for the residual and moved to a deep model to scale to more data; they evaluated several architectures and chose a <b>Transformer-style encoder using linear attention</b> for latency; continuous features were bucketized and <b>embedded</b>, with geospatial features represented via multi-resolution grids and feature hashing; outputs were calibrated per segment (for example by request type such as pickup vs dropoff); training used an <b>asymmetric Huber loss</b>; and the model served at high QPS with low-millisecond latency. For an interview you need the shape, not the hyperparameters: <em>routing engine + learned residual + asymmetric loss + segment calibration + low-latency serving</em>.</p>
${c.table(['Metric', 'Why', 'Typical cut'], [
  ['MAE (seconds) and MAPE', 'Headline accuracy', 'By trip length bucket — 1 min error on a 3-min pickup is huge, on a 40-min trip trivial'],
  ['Signed bias (mean of predicted − actual)', 'Under vs over estimation have different costs', 'By city, hour, request type, airport/venue polygons'],
  ['p90 absolute error', 'Tail determines trust', 'By segment'],
  ['Ranking accuracy for matching', 'Matching only needs the right ORDER', '% requests where the chosen driver was not the truly fastest; extra pickup seconds'],
  ['Calibration of promised ETA ranges', '"3–5 min" should contain reality ~80–90%', 'By product'],
])}
${c.callout('warn', 'Asymmetric cost, concretely', 'Pickup ETA under-estimate: rider walks out early and waits on the curb (or cancels: "they said 2 min"). Over-estimate: rider chooses another app or product; matching ranks badly. Trip ETA under-estimate: missed flights, bad reviews. Delivery under-estimate: cold food complaints. So: optimise an asymmetric loss and still report both directions, per segment — a model can have perfect MAE and be biased by +2 min at the airport and −2 min downtown.')}

<h2>8. Map matching, pickup points and the last 50 metres</h2>
<p><b>Map matching</b> turns noisy GPS into road positions; it feeds traffic (section 6), on-trip progress (remaining route ETA), fare distance, and fraud detection. Point-wise "nearest road" snapping fails at intersections, overpasses and parallel roads (highway vs frontage road). The standard is a <b>Hidden Markov Model</b> (Newson & Krumm, 2009): hidden states are candidate segments near each fix, emission probability decays with GPS-to-segment distance, transition probability prefers moves where road distance ≈ straight-line distance; Viterbi picks the most likely sequence. Run online with a small lag (a few fixes) for live use, offline over the full trace for fares/traffic.</p>
${c.code(CODE.pyHmm, { lang: 'python', title: 'HMM map matching with Viterbi (sketch)' })}
<p><b>Pickup ETA is not "ETA to the rider\'s GPS dot".</b> The rider stands on one side of a divided road, inside a mall, or at a terminal with a specific ride-share pickup zone. Systems snap the pickup to a <b>curb-side, reachable, legal stopping point</b> on the correct side of the road (learned from historical successful pickups), route to that point (with the correct approach direction), and add a learned "find each other" time. Airports, stadiums and stations use predefined pickup zones and have their own residual corrections. Getting the side of the road wrong costs a U-turn — on a boulevard, 2–5 minutes.</p>

<h2>9. LIVE LAB 1 — Routing visualizer</h2>
${c.lab('Dijkstra vs A* vs bidirectional on a city with a river, bridges, one-ways and traffic', 'A 36 × 20 grid of 150 m blocks. Blue rows/columns are faster arterials (50 km/h) vs local streets (29 km/h); dashed streets are one-way (arrows); the river can be crossed only on the two bridges. Edge weights are travel time. <b>Click</b> to set the start, click again for the destination (alternates). Watch which nodes each algorithm settles, then make downtown congested or cause an accident on the north bridge and see the route change.', `
<div class="er-row">
  <label>Algorithm <select id="er-algo"><option value="dijkstra">Dijkstra</option><option value="astar" selected>A* (h = straight line / v_max)</option><option value="bidir">Bidirectional Dijkstra</option><option value="wastar">Weighted A* (2·h, inadmissible)</option></select></label>
  <label>Animation <input type="range" id="er-speed" min="1" max="60" step="1" value="8"><span id="er-speed-v">8 nodes/frame</span></label>
  <label>Downtown congestion <input type="range" id="er-cong" min="1" max="5" step="0.5" value="1"><span id="er-cong-v">1× (free flow)</span></label>
  <label><input type="checkbox" id="er-jam"> 🚧 Accident on the north bridge (speed ÷12)</label>
</div>
<div class="er-row">
  <button class="btn btn-primary" id="er-run">▶ Run search</button>
  <button class="btn" id="er-cmp">⚖ Compare all 4 on this query</button>
  <button class="btn" id="er-river">🌉 River trap preset</button>
  <button class="btn" id="er-bench">⏱ Big-graph benchmark (300×300 = 90K nodes)</button>
</div>
<canvas id="er-map" class="er-map"></canvas>
<div class="er-legend"><span><i style="background:#3b82f6"></i>arterial</span><span><i style="background:#475569"></i>local</span><span><i style="background:#94a3b8"></i>one-way (arrow)</span><span><i style="background:#ef4444"></i>congested / jam</span><span><i style="background:rgba(56,189,248,.8)"></i>settled (forward)</span><span><i style="background:rgba(249,115,22,.8)"></i>settled (backward)</span><span><i style="background:#22c55e"></i>route</span><span><i style="background:#facc15"></i>straight line</span></div>
${c.stats([
  { label: 'Nodes settled', value: '–', id: 'er-s-set' },
  { label: 'Edges relaxed', value: '–', id: 'er-s-rel' },
  { label: 'Route ETA (graph)', value: '–', id: 'er-s-eta' },
  { label: 'Route length', value: '–', id: 'er-s-len' },
  { label: 'Straight-line "ETA" (haversine @ 30 km/h)', value: '–', id: 'er-s-hav' },
  { label: 'Search time (full run, this browser)', value: '–', id: 'er-s-ms' },
])}
<div id="er-out"></div>
<div id="er-log" class="log"></div>
<p class="er-note"><b>Try:</b> (1) The river trap: two points 400 m apart across the water — haversine says ~1 min, the graph says much more. (2) Same query with Dijkstra vs A* vs bidirectional: identical cost, different settled counts. (3) Weighted A*: fewer nodes, but compare its cost — it is not optimal. (4) Tick the accident: the route switches to the south bridge if that is now faster. (5) Benchmark: real ms per query on a 90K-node graph — multiply by your ETA QPS to see why production uses CH/CRP.</p>
`)}

<h2>10. Serving ETAs at hundreds of thousands per second</h2>
<h3>10.1 Shape the queries before you scale the servers</h3>
${c.table(['Technique', 'What it does', 'Saves', 'Cost'], [
  ['Many-to-one / matrix queries', 'One call computes ETAs from all k candidates to the pickup (bucket CH / one backward search + k forward)', '~3–10× CPU vs k separate calls; k× fewer RPCs', 'Batching API, larger responses'],
  ['Prefilter by straight line, exact top-k', 'Rank ~50 candidates by haversine, compute exact ETA for the best ~8', '~6× fewer exact ETAs', 'Tiny ranking loss (measure it — Lab 2)'],
  ['Cell-pair cache', 'Cache travel-time factors per (origin cell, dest cell, time bucket) with a short TTL', '90–99% hit ratio in dense cities', 'Approximation error inside cells; staleness ≤ TTL'],
  ['Request coalescing', 'Identical (cell-pair, bucket) misses in flight share one computation', 'Stampede protection after TTL expiry', 'Small latency for followers'],
  ['Locality-aware routing', 'Send queries to routing nodes holding that region\'s graph partition (or the whole metro graph)', 'Memory, cache warmth', 'Cross-region trips need stitching'],
  ['Priority classes', 'Dispatch &gt; on-trip &gt; fare quote &gt; pre-request browsing', 'Protects money paths under load', 'Admission control logic'],
])}
${c.code(CODE.goCache, { lang: 'go', title: 'Approximate for pruning, exact for the decision' })}
<h3>10.2 Capacity math (worked example, estimates)</h3>
<ul>
<li>Dispatch: 2,000 requests/s × 50 candidates = 100K candidate pairs/s. Exact everything with one-to-one CH at ~0.5 ms CPU each (including RPC/serialization) → 50 CPU-seconds/s = <b>50 cores</b>, ~3 nodes of 32 cores at 60% target utilisation. Plain Dijkstra at ~20 ms on a metro graph → 2,000 cores. That is the algorithmic 40×.</li>
<li>Prefilter to top-8 + one many-to-one call per request (≈ 0.5 ms × (1 + 0.15 × 7) ≈ 1 ms) → <b>2 cores</b>. The data-structure choice (index + pruning) beats hardware by another 25×.</li>
<li>Pre-request "cars nearby" ETAs: 50K sessions/s refreshing every ~5 s × 5 products = 50K ETAs/s — but they are about the same few cells: cache at (cell, product) with a ~30 s TTL → hit ratio ~95%+, so ~2.5K computations/s.</li>
<li>The routing tier is then dominated by <b>memory and replication</b> (each node holds a metro/continent graph + CH, hundreds of MB to a few GB; weights refresh every minute), not CPU. Deploy per region, N+2 per metro, and keep spare headroom for spikes because the graph load time (tens of seconds) makes autoscaling slow.</li>
</ul>
<h3>10.3 Isolation and graceful degradation</h3>
<p>ETA is a shared dependency of matching, pricing and the rider app. A pre-request browsing spike (marketing push, big event) must not starve dispatch. Separate pools or strict priority queues per caller; per-caller rate limits; and an explicit degradation ladder: (1) shrink k for exact ETAs (8 → 3), (2) serve pre-request ETAs from cache only (stale-while-revalidate), (3) haversine × learned cell-pair factor for display-only ETAs, (4) shed browsing traffic. Never degrade fare ETAs silently — a wrong upfront price is a financial and legal issue; fail closed there (show "price unavailable, retry").</p>
<h3>10.4 Consistency between the numbers the user sees</h3>
<p>The rider sees "3 min" on the home screen (cache, approximate), "4 min" after requesting (exact, specific driver), and the driver\'s navigation says 5 (vendor navigation app, different weights). Inconsistency erodes trust more than error does. Mitigations: show ranges, compute the pre-request number from the same model family, log the weight version and model version with every ETA, and measure "promise drift" (home ETA vs post-match ETA vs actual) as a product metric.</p>

<h2>11. LIVE LAB 2 — ETA serving capacity & ranking quality</h2>
${c.lab('How many routing cores does matching need — and what do shortcuts cost in ranking quality?', 'A 10 × 5 km synthetic city (same river + two bridges, slower downtown). For 1,500 sampled ride requests, each with K candidate drivers within 3 km, the lab computes a "true" road ETA for every candidate and evaluates five strategies: exact for everyone, haversine only, haversine prefilter → exact top-k, cell-pair cache prune → exact top-k, and cache only. Cache hit ratio is computed from a 300K-pair sample of cell-pair popularity with a steady-state TTL model (each key: one miss, then hits until it expires). Capacity is shown for a region of 20 such cities. Then hit the traffic spike: with the defaults (cache prune + matrix calls) the spike fits inside headroom — switch to Exact for every candidate (or 3 ms per ETA), reset, and spike again to watch autoscaling lag, timeouts and the degradation ladder.', `
<div class="er-row">
  <label>Dispatch requests/s (this city) <input type="range" id="ec-rate" min="0" max="100" step="1" value="50"><span id="ec-rate-v"></span></label>
  <label>Candidates per request K <input type="range" id="ec-k0" min="10" max="100" step="5" value="50"><span id="ec-k0-v">50</span></label>
  <label>Exact top-k <input type="range" id="ec-k" min="1" max="20" step="1" value="8"><span id="ec-k-v">8</span></label>
</div>
<div class="er-row">
  <label>Cache cell <select id="ec-cell"><option value="122">122 m (≈ H3 res 10 area)</option><option value="325">325 m (≈ H3 res 9)</option><option value="860" selected>860 m (≈ H3 res 8)</option><option value="2270">2.27 km (≈ H3 res 7)</option></select></label>
  <label>Cache TTL <input type="range" id="ec-ttl" min="5" max="600" step="5" value="120"><span id="ec-ttl-v">120 s</span></label>
  <label>CPU per exact ETA <select id="ec-cost"><option value="0.2">0.2 ms (CH, metro)</option><option value="0.5" selected>0.5 ms (CH + RPC overhead)</option><option value="3">3 ms (CRP/MLD)</option><option value="20">20 ms (plain Dijkstra, metro)</option></select></label>
  <label><input type="checkbox" id="ec-matrix" checked> Many-to-one matrix calls</label>
</div>
<div class="er-row">
  <label>Strategy in production <select id="ec-strat"><option value="exact">Exact for every candidate</option><option value="hav">Haversine only</option><option value="pre">Haversine prefilter → exact top-k</option><option value="cpre" selected>Cache prune → exact top-k</option><option value="cache">Cache only</option></select></label>
  <label>Autoscale lag <input type="range" id="ec-lag" min="1" max="10" step="1" value="4"><span id="ec-lag-v">4 min</span></label>
  <label><input type="checkbox" id="ec-degrade" checked> Graceful degradation (k→3 + cache prune when util &gt; 85%)</label>
  <button class="btn btn-primary" id="ec-spike">🎆 Traffic spike (×5 for 10 min)</button>
  <button class="btn" id="ec-reset">Reset timeline</button>
</div>
<div id="ec-table"></div>
<div class="grid-2">
  <div><canvas id="ec-map" class="ec-map"></canvas><p class="er-note">One sampled request at a time: pickup (white), candidates (grey), haversine top-k (yellow ring), truly fastest (green), driver picked by the selected strategy (cyan, red if wrong). Faint grid = cache cells.</p></div>
  <div><canvas id="ec-bars" class="ec-chart"></canvas></div>
</div>
${c.stats([
  { label: 'Cache hit ratio', value: '–', id: 'ec-s-hit' },
  { label: 'Exact ETA calls/s per city (selected)', value: '–', id: 'ec-s-qps' },
  { label: 'Routing nodes for a 20-city region (16 cores @ 60%)', value: '–', id: 'ec-s-nodes' },
  { label: 'Wrong driver chosen', value: '–', id: 'ec-s-wrong' },
  { label: 'Avg extra pickup time', value: '–', id: 'ec-s-extra' },
  { label: 'Promised-ETA MAE / bias', value: '–', id: 'ec-s-mae' },
])}
<canvas id="ec-time" class="ec-chart"></canvas>
${c.stats([
  { label: 'Timeline', value: '–', id: 'ec-s-t' },
  { label: 'Utilisation', value: '–', id: 'ec-s-util' },
  { label: 'ETA p99 latency', value: '–', id: 'ec-s-p99' },
  { label: 'Requests shed / timed out', value: '–', id: 'ec-s-shed' },
  { label: 'Mode', value: '–', id: 'ec-s-mode' },
  { label: 'Provisioned nodes', value: '–', id: 'ec-s-prov' },
])}
<div id="ec-log" class="log"></div>
`)}

<h2>12. Scenarios: what breaks in production</h2>
${c.scenario({
  title: 'ETA says 3 minutes, but there is a river in between — the pickup takes 15',
  severity: 'high',
  context: 'A new market launches with "fast" pre-request ETAs computed as haversine distance / 25 km/h, and matching ranks candidates the same way to save routing calls. The city has a river with bridges ~2 km apart (or a motorway, rail yard, or a gated airport perimeter).',
  symptoms: ['Riders on one bank are matched to drivers 400 m away on the other bank; real pickup 12–15 min; high rider cancellations and driver cancellations ("can\'t get there").', 'ETA error has a bimodal distribution with a long underestimation tail; it clusters geographically along the river.', 'Lab 1 "River trap" and Lab 2 "Haversine only": ~20% of requests get the wrong driver.'],
  rootCause: 'Straight-line distance is not travel time. Barriers (rivers, highways, one-way grids, restricted access) make the road distance 3–10× the straight line for some pairs. Straight-line ETAs also systematically underestimate (circuity ~1.2–1.4 even without barriers).',
  impact: 'Bad matches, broken promises, wasted driver time, and cancellations concentrated in specific neighbourhoods — the launch looks like a supply problem when it is a routing problem.',
  solutions: [
    { name: 'Prefilter by haversine, decide by routing', how: 'Use straight-line only to shortlist (top-k ≈ 8 of 50), then one many-to-one routing call ranks the shortlist. Display ETAs from routing too.', pros: ['Correct decisions', '~6× fewer routing calls than exact-all'], cons: ['Rare misses when k is small (measure)'], when: 'Always for matching' },
    { name: 'Cell-pair travel-time factor cache', how: 'Cache seconds-per-straight-line-metre per (cell, cell) from real routes; barriers are captured in the factor.', pros: ['Barrier-aware approximations at ~zero cost'], cons: ['Granularity error inside cells'], when: 'Pruning and display ETAs' },
    { name: 'Barrier-aware candidate search', how: 'Search candidates by isochrone (travel time) rather than radius in barrier-heavy cities; or exclude candidates whose cell pair factor implies ETA &gt; cap.', pros: ['Fewer pointless candidates'], cons: ['More complex candidate generation'], when: 'Cities with rivers / bays / highways' },
  ],
  takeaway: 'Distance is a hint, time is the answer. Use straight lines to prune, never to decide.',
})}
${c.scenario({
  title: 'Stale traffic after an accident',
  severity: 'high',
  context: 'An accident closes two lanes of the main bridge at 17:05. Weights are refreshed every 5 minutes from 15-minute aggregated speeds; the residual model was trained on typical days.',
  symptoms: ['From 17:05 to ~17:25, ETAs across the bridge are 10–20 min too optimistic; drivers routed into the jam; on-trip ETAs keep slipping minute by minute.', 'The jam "appears" in the system long after drivers are in it; then routing sends everyone to the other bridge, which jams too.'],
  rootCause: 'Freshness pipeline: 15-min windows + 5-min publishing + no incident feed means ~20 min delay. Few samples per segment during a jam (cars not moving produce few completed traversals), so aggregation underweights it.',
  impact: 'Broken promises for every trip crossing the bridge during peak; long tail of on-trip ETA error; driver frustration.',
  solutions: [
    { name: 'Shorter windows + partial traversals', how: '1-min windows; count in-progress slow traversals (a car still on the segment after expected time is evidence); require ≥ 3 distinct drivers to flag congestion.', pros: ['Detection in 1–3 min'], cons: ['More noise; needs robust stats'], when: 'Dense fleets' },
    { name: 'Incident feeds and closures', how: 'Ingest official/third-party incident data and in-app driver reports; apply closures immediately as weight overrides with expiry.', pros: ['Immediate'], cons: ['Coverage and accuracy vary'], when: 'Always' },
    { name: 'Fast weight customization', how: 'CRP/MLD or customizable CH so a changed segment weight is live in seconds; push deltas, not full weight sets.', pros: ['Routing reacts within a minute'], cons: ['Architecture choice made upfront'], when: 'Live-traffic routing' },
    { name: 'On-trip re-routing with damping', how: 'Re-route active trips when the gain is &gt; X min; randomise/spread re-routes to avoid herding onto the alternative.', pros: ['Limits feedback oscillation'], cons: ['Complex to tune'], when: 'High-share fleets in a city' },
  ],
  takeaway: 'Traffic freshness is a pipeline latency budget: detection + aggregation + publish + customization. Measure "jam to weight" time like an SLO.',
})}
${c.scenario({
  title: 'ETA service overloaded by matching fan-out (50 candidates × every request)',
  severity: 'critical',
  context: 'A team switches matching from top-8 exact ETAs to "exact ETA for all 50 candidates" to improve ranking, plus re-ranks every 2 s in batched mode. New Year\'s Eve: requests ×5 in 10 minutes.',
  symptoms: ['ETA service p99 goes from 30 ms to 2 s; timeouts; matching falls back to "no candidates" → requests fail with "no cars" while drivers are idle.', 'Autoscaling adds nodes, but each needs ~60–90 s to load the graph — the spike peaks before capacity arrives.', 'Pre-request ETAs (browsing) also time out, causing app retries that make it worse.'],
  rootCause: 'Unbounded fan-out multiplied by demand: requests × candidates × re-ranks. No priority isolation between dispatch and browsing; no degradation path; retries amplify load.',
  impact: 'Platform-wide matching outage on the highest-demand night of the year.',
  solutions: [
    { name: 'Bound the fan-out', how: 'Prefilter (haversine or cached cell-pair factor) to top-k; one many-to-one matrix call per request; reuse ETAs across consecutive batch windows (driver moved &lt; 100 m → reuse).', code: { lang: 'go', title: 'prune then decide', code: CODE.goCache.trim().split('\n').slice(-11).join('\n') }, pros: ['10–25× less routing work'], cons: ['Small ranking loss'], when: 'Always' },
    { name: 'Isolation + priorities', how: 'Separate pools or priority queues: dispatch > on-trip > fare > browsing. Per-caller quotas; browsing served from cache when over quota.', pros: ['Spike in one caller can\'t starve dispatch'], cons: ['Capacity fragmentation'], when: 'Shared ETA tier' },
    { name: 'Degradation ladder + pre-scaling', how: 'Automatic k reduction and cache-only display ETAs at &gt; 85% utilisation; scheduled pre-scaling for known events (NYE, concerts); retry budgets with jitter.', pros: ['Graceful instead of cliff'], cons: ['Slightly worse matches during spikes'], when: 'Any service with slow cold start' },
  ],
  takeaway: 'ETA load = requests × candidates × re-evaluations. Bound every factor, isolate callers, and have a degradation plan — autoscaling is too slow for a spike that peaks in minutes (Lab 2 timeline).',
})}
${c.scenario({
  title: 'Systematic underestimation at airports',
  severity: 'medium',
  context: 'City-wide pickup ETA MAE looks healthy (~60 s), but airport pickups are consistently 4–8 minutes later than promised.',
  symptoms: ['Signed error at the airport polygon: −5 min median (predicted − actual); rider complaints "driver took forever"; drivers report circling.', 'Routing shows a short path to the terminal pin, which is on an upper-level departures road while pickups are on a lower ride-share level.'],
  rootCause: 'The graph ETA ends at the rider\'s GPS pin, not at the legal pickup zone; it ignores the staging lot → terminal loop, curb queues, multi-level roads and GPS degradation in garages. The residual model is dominated by non-airport data, so the airport bias is averaged away.',
  impact: 'Broken promises for high-value trips; missed flights on the drop side; drivers lose time.',
  solutions: [
    { name: 'Model the venue explicitly', how: 'Map the pickup zones and access roads (levels, loops); snap pickups to the designated zone; route from staging lot to zone; add measured curb dwell.', pros: ['Fixes the physics'], cons: ['Manual mapping per venue'], when: 'Top airports/stadiums' },
    { name: 'Segment-aware residual + calibration', how: 'Venue polygon features and per-segment calibration in the residual model; monitor signed bias by venue.', pros: ['Learns the rest'], cons: ['Needs enough data per venue'], when: 'Always' },
    { name: 'Slice the metrics', how: 'Dashboards and alerts on signed bias per venue/region/hour, not just global MAE.', pros: ['Catches hidden biases'], cons: ['More dashboards'], when: 'Always' },
  ],
  takeaway: 'Global accuracy hides local bias. Measure signed error per segment, and fix venues with map data first and ML second.',
})}
${c.scenario({
  title: 'Map data error routes drivers into a closed road',
  severity: 'medium',
  context: 'A street became pedestrian-only (or a new one-way direction) last month. The map source has not been updated; the routing graph still has a two-way road.',
  symptoms: ['Drivers deviate from the suggested route at the same spot; on-trip ETAs repeatedly jump up there; driver feedback "road closed".', 'Map-matched traces show no traversals of that segment for weeks, while the router keeps choosing it.'],
  rootCause: 'Map data lags reality. The fleet\'s traces contradict the map, but nothing closes the loop.',
  impact: 'Wrong ETAs and routes, bad fares (longer actual path), driver frustration; in worst cases illegal manoeuvres.',
  solutions: [
    { name: 'Detect map errors from traces', how: 'Compare routed vs driven paths at scale: segments the router uses but nobody drives (closure), or drives in an "illegal" direction (one-way flip), or new roads with traces off-map. Generate map-edit tickets with evidence.', pros: ['The fleet finds its own map bugs'], cons: ['Needs review pipeline'], when: 'Always at scale' },
    { name: 'Fast overrides', how: 'An override layer (closures, turn restrictions) on top of the base map, applied in minutes via weight customization, with expiry and audit.', pros: ['Immediate fix'], cons: ['Must reconcile with next base map build'], when: 'Ops + incident handling' },
    { name: 'Contribute upstream', how: 'Feed verified corrections back to the map source (e.g. OpenStreetMap edits where the licence/process allows) so the next build is right.', pros: ['Durable'], cons: ['Slower'], when: 'Persistent changes' },
  ],
  takeaway: 'The map is a dataset with bugs and lag. Your fleet\'s traces are the test suite — run it continuously.',
})}

<h2>13. Staff-level hard questions</h2>
${c.details('Q1. Matching needs an ETA matrix of 300 drivers × 30 riders every 2 s per shard. How do you compute it, and how fast?', `<p>9,000 pairs as 9,000 one-to-one queries is wasteful. Use a <b>many-to-many CH (bucket) query</b>: run 30 backward upward searches from riders (store distance in buckets at visited nodes), then 300 forward upward searches that scan buckets — cost ≈ 330 small searches (~0.1 ms each) ≈ 30–50 ms single-threaded, parallelisable. With CRP/MLD, run 30 one-to-many searches on the overlay. Then add the residual model on top in one batched inference. Also: prune first (top ~10 drivers per rider by cached factor) → ~300 pairs instead of 9,000.</p>`)}
${c.details('Q2. How do you evaluate a new ETA model before shipping it?', `<p>Offline: hold-out by time (not random — leakage), report MAE, signed bias and p90 error by trip-length bucket, city, hour, request type and venue; ranking metrics for matching (top-1 accuracy among candidates). Shadow mode: compute new ETAs alongside the old ones in production, compare against realised outcomes for a week. Online: switchback or rider-level A/B depending on interference (ETA display changes rider behaviour → conversion; matching changes need switchbacks). Guardrails: cancellation rate, conversion, complaints, fare accuracy. Watch for feedback effects: the promised ETA changes driver behaviour (drivers hurry when the promise is tight).</p>`)}
${c.details('Q3. Why not run the ML model end-to-end and drop the routing engine?', `<p>Because the routing engine provides things a model can\'t: a <b>route</b> (geometry for navigation, fares by distance, tolls, legal constraints), immediate reaction to closures and map edits without retraining, and physics-based generalisation to rare origin–destination pairs. The model is good at learning systematic residuals from massive data. The hybrid keeps the best of both and lets you debug: "the graph said 9 min, the residual added 2". Uber\'s published DeepETA is exactly this hybrid.</p>`)}
${c.details('Q4. Your traffic pipeline publishes new weights every minute. How do you avoid ETAs flapping for the same route?', `<p>Smooth at three levels: (1) segment speeds with exponential smoothing and shrinkage to history (no single 1-min window can swing a weight by 3×); (2) hysteresis on route choice for active trips (switch only for &gt; X min or &gt; Y% gain); (3) for display, smooth the shown ETA over time (don\'t go 5→3→6 within 30 s; change by at most ~1 min per update unless a big event). Also version every weight set and log which version produced each ETA, so flapping is diagnosable.</p>`)}
${c.details('Q5. A routing node takes 90 s to start (graph + CH loading). What does that imply for operations?', `<p>Autoscaling cannot follow minute-scale spikes, so (a) keep headroom (target ~50–60% utilisation at forecast peak), (b) pre-scale for known events, (c) build degradation into callers, (d) make startup faster: memory-mapped, pre-built graph images per region (immutable artifacts in blob storage, mmap on start), lazy loading of rarely used regions. Rolling out a new map build is a deploy: canary one node per region, compare ETAs against the old build on mirrored traffic, then roll.</p>`)}
${c.details('Q6. How would you serve ETAs for a trip that crosses two routing partitions (regions)?', `<p>Route partitions overlap at boundaries (border nodes duplicated). For cross-partition queries, the coordinator computes source→boundary nodes in partition A and boundary→target in partition B (or uses the CRP overlay, which is designed for exactly this: boundary nodes of cells form the overlay graph). In practice ride-hailing trips are mostly metro-local; long-distance trips are rare enough to route through a coarser continental graph with a slightly higher latency budget.</p>`)}
${c.details('Q7. Under- vs over-estimation: how do you encode the business asymmetry in the system, not just the loss?', `<p>Train with an asymmetric loss (penalise under-estimates more), then <b>calibrate the displayed number to a quantile</b>: show roughly the p60–p70 of the predictive distribution for pickup ETAs (so "3 min" is met most of the time), while matching ranks on the median (expected time is what minimises total wait). Different consumers want different quantiles from the same model: pricing wants the mean (fair fare), the promise wants an upper quantile, the matcher the median. Expose distribution, not a point.</p>`)}
${c.details('Q8. Where does the ETA-to-curb last-50-m logic live, and how do you learn pickup points?', `<p>In a pickup-point service that maps (rider location, venue/building) → recommended pickup spots on the correct side of a road segment with legal stopping, learned from historical successful pickups (where drivers actually stopped and riders actually boarded, from both apps\' traces) plus map attributes (no-stopping zones, bus lanes). The routing request then targets that point with an approach direction constraint, and the residual model includes a "meet time" term by venue type. This also reduces cancellations from "driver on the wrong side".</p>`)}

${c.quiz([
  { q: 'What is the weight on an edge of a routing graph for ETAs?', options: ['Straight-line distance', 'Travel time (length / speed from live + historical data), with turn costs', 'Number of lanes', 'Road name'], answer: 1, explain: 'Shortest path must minimise time; distance is kept as a secondary metric for fares.' },
  { q: 'Why is A* with h = straight_line / v_max only a modest speed-up on road networks?', options: ['It is not optimal', 'v_max must be the fastest road anywhere, so h is a weak lower bound in slow urban areas', 'It needs preprocessing', 'It cannot handle one-ways'], answer: 1, explain: 'Admissibility forces the most optimistic speed; ALT landmarks or hierarchies give the big wins.' },
  { q: 'What does Contraction Hierarchies preprocessing add to the graph?', options: ['Landmarks', 'Shortcut edges that bypass less important nodes, so queries only go "up" the hierarchy', 'Traffic weights', 'Turn restrictions'], answer: 1, explain: 'Queries become bidirectional upward searches over a few hundred nodes; shortcuts are unpacked for the full path.' },
  { q: 'Live traffic changes weights every minute. Which approach is designed for frequent weight updates?', options: ['Plain CH with full re-contraction', 'Customizable Route Planning / multi-level partitions (metric customization in seconds)', 'Hub labels', 'Floyd–Warshall'], answer: 1, explain: 'CRP separates metric-independent partitioning (rare) from fast customization (seconds).' },
  { q: 'What did Uber\'s DeepETA (as publicly described) predict?', options: ['The full route geometry', 'The residual between the routing engine ETA and the observed arrival time', 'Surge multipliers', 'Driver acceptance'], answer: 1, explain: 'Hybrid: routing engine for physics/route, deep model (linear-attention transformer) for the residual, trained with an asymmetric Huber loss.' },
  { q: 'Matching has 50 candidates per request. The most cost-effective exact-ranking approach is…', options: ['Exact one-to-one ETAs for all 50', 'Prefilter cheaply (haversine or cached cell-pair factor) to ~8, then one many-to-one exact call', 'Haversine only', 'Random sample of 5'], answer: 1, explain: 'Lab 2: prefilter → exact top-k is within ~0.1% of exact-all ranking quality at a fraction of the cost; haversine only picks the wrong driver ~20% of the time.' },
  { q: 'Which error matters more for a pickup ETA shown to a rider?', options: ['Over-estimation', 'Under-estimation (car arrives later than promised)', 'Both exactly equal', 'Neither, only MAE matters'], answer: 1, explain: 'Asymmetric cost: under-promising erodes trust and causes cancellations; train and calibrate accordingly while still monitoring both directions.' },
  { q: 'Map matching with an HMM chooses road segments using…', options: ['Only nearest segment per GPS fix', 'Emission (fix-to-segment distance) and transition (route distance vs straight-line distance) probabilities, solved with Viterbi', 'Random sampling', 'Speed limits only'], answer: 1, explain: 'Newson & Krumm (2009): robust at intersections, overpasses and parallel roads where nearest-segment snapping fails.' },
  { q: 'Why does autoscaling alone not protect the ETA tier during a New Year\'s Eve spike?', options: ['Cloud quotas', 'Nodes take tens of seconds to minutes to load graphs, and the spike peaks before capacity arrives', 'ETAs cannot be parallelised', 'Autoscaling only scales down'], answer: 1, explain: 'Headroom, pre-scaling, priority isolation and a degradation ladder are required — see the Lab 2 timeline.' },
])}

${c.takeaways([
  'ETA is the most-called number in ride-hailing: matching alone needs requests × candidates ETAs; the algorithm choice is a 10–100× infrastructure decision.',
  'Model roads as a directed graph with travel-time weights, turn costs (edge-based graph) and restrictions; keep it in RAM, replicated per region.',
  'Dijkstra → A* → bidirectional give constant factors; Contraction Hierarchies (sub-ms queries) and CRP/MLD (seconds to apply new weights) give orders of magnitude.',
  'The fleet is the traffic sensor: map-match traces, aggregate per segment per minute, shrink to history, publish deltas — measure "jam to weight" latency.',
  'Ship a hybrid: routing engine ETA + ML residual (DeepETA-style) with an asymmetric loss, segment calibration, and different quantiles for different consumers.',
  'For matching: prune cheaply (haversine or cell-pair factors), decide exactly (one many-to-one call for top-k); never decide on straight lines.',
  'Isolate callers (dispatch over browsing), bound fan-out, and keep a degradation ladder; autoscaling is too slow for event spikes.',
  'Slice accuracy by venue, city, hour and request type — global MAE hides airport and river biases; the map is a dataset with bugs, and your traces are its test suite.',
])}
</div>`;
      routingLab(root, ctx);
      etaServingLab(root, ctx);
    },
  });

  /* ===================== LAB 1: routing visualizer ===================== */
  function routingLab(root, ctx) {
    const $ = (id) => root.querySelector('#' + id);
    const canvas = $('er-map');
    if (!canvas) return;
    const set = (id, v, tone) => { const el = $(id); if (!el) return; el.querySelector('.stat-value').textContent = v; el.className = 'stat' + (tone ? ' stat-' + tone : ''); };
    const L = sim.logger($('er-log'), { max: 50 });
    const COLS = 36, ROWS = 20;
    const G0 = buildCity({ cols: COLS, rows: ROWS });
    let G = G0, S = null, src = 3 * COLS + 2, dst = 15 * COLS + 31, clickNext = 0, dirty = true, lastRoute = null;
    const node = (r, c0) => r * COLS + c0;
    const fmtT = (sec) => (sec === Infinity ? 'unreachable' : Math.floor(sec / 60) + ' min ' + String(Math.round(sec % 60)).padStart(2, '0') + ' s');
    const algoName = { dijkstra: 'Dijkstra', astar: 'A*', bidir: 'Bidirectional', wastar: 'Weighted A* (2h)' };

    const lbl = (id, f) => { const el = $(id), o = $(id + '-v'); const u = () => { if (o) o.textContent = f(el.value); }; el.addEventListener('input', u); u(); };
    lbl('er-speed', (v) => v + ' nodes/frame');
    lbl('er-cong', (v) => (+v === 1 ? '1× (free flow)' : v + '× slower'));

    function rebuild() {
      G = buildCity({ cols: COLS, rows: ROWS, congestion: +$('er-cong').value, jam: $('er-jam').checked });
      dirty = true;
    }
    function start(animate) {
      S = new Search(G, src, dst, $('er-algo').value);
      if (!animate) S.run();
      dirty = true;
      if (S.done) report();
    }
    function report() {
      const st = pathStats(G, S.path);
      set('er-s-set', String(S.settled)); set('er-s-rel', String(S.relaxed));
      set('er-s-eta', fmtT(S.cost), S.cost > 900 ? 'warn' : '');
      set('er-s-len', (st.len / 1000).toFixed(2) + ' km · ' + st.bridges + ' bridge' + (st.bridges === 1 ? '' : 's'));
      const hv = Math.hypot(G.x[src] - G.x[dst], G.y[src] - G.y[dst]) / 8.33;
      set('er-s-hav', fmtT(hv), S.cost > 2 * hv ? 'bad' : '');
      let reps = 0; const t0 = performance.now();
      while (performance.now() - t0 < 25 && reps < 500) { new Search(G, src, dst, S.algo).run(); reps++; }
      set('er-s-ms', reps ? sim.fmtMs((performance.now() - t0) / reps) : '–');
      const key = S.path.join(',');
      if (lastRoute && lastRoute.key !== key && lastRoute.src === src && lastRoute.dst === dst && S.algo !== 'wastar' && lastRoute.algo !== 'wastar') {
        L.log('Route changed: ' + fmtT(lastRoute.cost) + ' → ' + fmtT(S.cost) + ' (' + (st.bridges ? 'now via ' + (S.path.some((u) => Math.floor(u / COLS) === G.bridges[0]) ? 'north' : 'south') + ' bridge' : 'same bank') + ').', 'warn');
      }
      lastRoute = { key, cost: S.cost, src, dst, algo: S.algo };
      L.log(algoName[S.algo] + ': settled ' + S.settled + ' nodes, ETA ' + fmtT(S.cost) + ' vs straight-line ' + fmtT(hv) + (S.cost > 2 * hv ? ' — straight line is badly wrong here.' : '.'), S.cost > 2 * hv ? 'warn' : 'ok');
    }

    function geom() {
      const p = sim.prepCanvas(canvas);
      if (!p) return null;
      const mx = G.x[G.n - 1], my = G.y[G.n - 1], pad = 18;
      const k = Math.min((p.w - 2 * pad) / mx, (p.h - 2 * pad) / my);
      const ox = (p.w - mx * k) / 2, oy = (p.h - my * k) / 2;
      return Object.assign(p, { k, X: (x) => ox + x * k, Y: (y) => oy + y * k });
    }
    let gm = null;
    function draw() {
      gm = geom(); if (!gm) return;
      const { ctx: g, X, Y, k } = gm;
      g.fillStyle = '#0b1220'; g.fillRect(0, 0, gm.w, gm.h);
      const rx0 = X(G.x[G.rc] + 25), rx1 = X(G.x[G.rc + 1] - 25);
      g.fillStyle = 'rgba(56,189,248,.22)'; g.fillRect(rx0, 0, rx1 - rx0, gm.h);
      const dn = G.down;
      if (+$('er-cong').value > 1) { g.fillStyle = 'rgba(239,68,68,' + Math.min(0.18, 0.04 * $('er-cong').value) + ')'; g.fillRect(X(G.x[node(dn.r0, dn.c0)]) - 6, Y(G.y[node(dn.r0, dn.c0)]) - 6, X(G.x[node(dn.r1, dn.c1)]) - X(G.x[node(dn.r0, dn.c0)]) + 12, Y(G.y[node(dn.r1, dn.c1)]) - Y(G.y[node(dn.r0, dn.c0)]) + 12); }
      for (let i = 0; i < G.edges.length; i++) {
        const [a, b, w, kd] = G.edges[i], ratio = w / G0.edges[i][2];
        g.strokeStyle = ratio > 3 ? '#ef4444' : ratio > 1.4 ? '#f59e0b' : kd === 'art' || kd === 'bridge' ? '#3b82f6' : kd === 'oneway' ? '#94a3b8' : '#334155';
        g.lineWidth = kd === 'art' || kd === 'bridge' ? 2.2 : 1;
        g.setLineDash(kd === 'oneway' ? [4, 3] : []);
        g.beginPath(); g.moveTo(X(G.x[a]), Y(G.y[a])); g.lineTo(X(G.x[b]), Y(G.y[b])); g.stroke();
        if (kd === 'oneway') {
          const mx2 = (X(G.x[a]) + X(G.x[b])) / 2, my2 = (Y(G.y[a]) + Y(G.y[b])) / 2, ang = Math.atan2(G.y[b] - G.y[a], G.x[b] - G.x[a]);
          g.setLineDash([]); g.fillStyle = '#94a3b8'; g.beginPath();
          g.moveTo(mx2 + Math.cos(ang) * 4, my2 + Math.sin(ang) * 4);
          g.lineTo(mx2 + Math.cos(ang + 2.5) * 4, my2 + Math.sin(ang + 2.5) * 4);
          g.lineTo(mx2 + Math.cos(ang - 2.5) * 4, my2 + Math.sin(ang - 2.5) * 4); g.fill();
        }
      }
      g.setLineDash([]);
      if (S) {
        const sz = Math.max(3, k * 60);
        for (const v of S.order) {
          const u = v & 0xffffff, side = v >> 24;
          g.fillStyle = side ? 'rgba(249,115,22,.55)' : 'rgba(56,189,248,.55)';
          g.fillRect(X(G.x[u]) - sz / 2, Y(G.y[u]) - sz / 2, sz, sz);
        }
        if (S.done && S.path.length) {
          g.strokeStyle = '#22c55e'; g.lineWidth = 4; g.beginPath();
          S.path.forEach((u, i) => (i ? g.lineTo(X(G.x[u]), Y(G.y[u])) : g.moveTo(X(G.x[u]), Y(G.y[u])))); g.stroke();
        }
      }
      g.strokeStyle = '#facc15'; g.setLineDash([6, 4]); g.lineWidth = 1.5;
      g.beginPath(); g.moveTo(X(G.x[src]), Y(G.y[src])); g.lineTo(X(G.x[dst]), Y(G.y[dst])); g.stroke(); g.setLineDash([]);
      const pin = (u, col, t) => { g.fillStyle = col; g.beginPath(); g.arc(X(G.x[u]), Y(G.y[u]), 7, 0, Math.PI * 2); g.fill(); g.fillStyle = '#0b1220'; g.font = 'bold 10px ui-sans-serif, system-ui'; g.fillText(t, X(G.x[u]) - 3, Y(G.y[u]) + 4); };
      pin(src, '#22c55e', 'S'); pin(dst, '#f43f5e', 'T');
      g.font = '11px ui-monospace, monospace'; g.fillStyle = '#cbd5e1';
      const lbl2 = S ? algoName[S.algo] + (S.done ? ' — done' : ' — searching…') + '  settled ' + S.settled : 'click to place S / T';
      g.fillText(lbl2, 8, 13);
      g.fillStyle = '#7dd3fc'; g.fillText('river', rx0 + 2, gm.h - 6);
      if ($('er-jam').checked) { const r = G.bridges[0]; g.fillStyle = '#ef4444'; g.fillText('🚧 accident', X(G.x[node(r, G.rc)]) - 20, Y(G.y[node(r, G.rc)]) - 8); }
    }

    canvas.addEventListener('click', (e) => {
      if (!gm) return;
      const rect = canvas.getBoundingClientRect(), px = e.clientX - rect.left, py = e.clientY - rect.top;
      let best = 0, bd = Infinity;
      for (let u = 0; u < G.n; u++) { const d = (gm.X(G.x[u]) - px) ** 2 + (gm.Y(G.y[u]) - py) ** 2; if (d < bd) { bd = d; best = u; } }
      if (clickNext === 0) { src = best; clickNext = 1; S = null; dirty = true; L.log('Start set. Click again for the destination.', 'info'); }
      else { dst = best; clickNext = 0; start(true); }
    });
    $('er-run').addEventListener('click', () => start(true));
    $('er-algo').addEventListener('change', () => start(true));
    $('er-cong').addEventListener('change', () => { rebuild(); start(false); });
    $('er-jam').addEventListener('change', () => { rebuild(); L.log($('er-jam').checked ? 'Accident: north-bridge approach speed ÷12. Re-routing…' : 'Accident cleared.', 'info'); start(false); });
    $('er-river').addEventListener('click', () => {
      src = node(10, G.rc - 1); dst = node(10, G.rc + 2); clickNext = 0;
      $('er-algo').value = 'astar';
      L.log('River trap: S and T are ~' + Math.round(Math.hypot(G.x[src] - G.x[dst], G.y[src] - G.y[dst])) + ' m apart in a straight line, on opposite banks. Bridges are ' + (10 - G.bridges[0]) * 150 + ' m north and ' + (G.bridges[1] - 10) * 150 + ' m south.', 'warn');
      start(true);
    });
    $('er-cmp').addEventListener('click', () => {
      const rows = [], algos = ['dijkstra', 'astar', 'bidir', 'wastar'];
      const res = algos.map((a) => new Search(G, src, dst, a).run());
      const opt = res[0].cost;
      res.forEach((r, i) => {
        let reps = 0; const t0 = performance.now();
        while (performance.now() - t0 < 20 && reps < 400) { new Search(G, src, dst, algos[i]).run(); reps++; }
        const ms = reps ? (performance.now() - t0) / reps : 0;
        rows.push([algoName[algos[i]], String(r.settled), String(r.relaxed), fmtT(r.cost), r.cost > opt + 1e-6 ? '+' + ((r.cost / opt - 1) * 100).toFixed(1) + '% ❌ suboptimal' : 'optimal ✔', sim.fmtMs(ms)]);
      });
      $('er-out').innerHTML = c.table(['Algorithm', 'Settled', 'Relaxed', 'Route ETA', 'vs optimal', 'Time / query'], rows);
      L.log('Compared all four on the same S→T. Same optimal cost for Dijkstra, A* and bidirectional; different work.', 'ok');
    });

    let bigG = null, benching = false;
    $('er-bench').addEventListener('click', async () => {
      if (benching) return; benching = true;
      const btn = $('er-bench'); btn.disabled = true;
      try {
        $('er-out').innerHTML = '<p class="er-note">Building a 300 × 300 grid city (90,000 intersections, ~350K directed edges)…</p>';
        await sim.sleep(30);
        if (!bigG) bigG = buildCity({ cols: 300, rows: 300, congestion: 2 });
        const rnd = sim.rng(99), Q = 20, qs = [];
        for (let i = 0; i < Q; i++) qs.push([Math.floor(rnd() * bigG.n), Math.floor(rnd() * bigG.n)]);
        const algos = ['dijkstra', 'astar', 'bidir', 'wastar'], rows = [], opt = [];
        for (const a of algos) {
          if (ctx.dead) return;
          $('er-out').innerHTML = '<p class="er-note">Running ' + Q + ' random queries with ' + algoName[a] + '…</p>';
          await sim.sleep(20);
          let set0 = 0, ms = 0, sub = 0;
          qs.forEach(([s0, t0], i) => {
            const t1 = performance.now(), r = new Search(bigG, s0, t0, a).run(); ms += performance.now() - t1; set0 += r.settled;
            if (a === 'dijkstra') opt[i] = r.cost; else if (opt[i] > 0) sub += r.cost / opt[i] - 1;
          });
          const per = ms / Q;
          rows.push([algoName[a], Math.round(set0 / Q).toLocaleString(), sim.fmtMs(per), Math.round(1000 / Math.max(per, 1e-3)).toLocaleString(), Math.ceil((100000 * per) / 1000).toLocaleString(), a === 'wastar' ? '+' + ((sub / Q) * 100).toFixed(1) + '% avg' : 'optimal']);
        }
        rows.push(['Contraction Hierarchies (published, continental graphs)', '~hundreds', '&lt; 1 ms', '&gt; 1,000', '~50–100', 'optimal']);
        $('er-out').innerHTML = c.table(['Algorithm (90K-node graph, this browser)', 'Avg settled', 'Avg time / query', 'Queries/s per core', 'Cores for 100K ETAs/s', 'Route quality'], rows) +
          '<p class="er-note">A real metro graph is 10–30× bigger than this toy, and a Dijkstra query grows with the area it explores — so multiply these core counts accordingly. This is why production routing uses preprocessing-based techniques (CH, CRP/MLD) and why matching must prune candidates before asking for exact ETAs.</p>';
        L.log('Benchmark done on a 90K-node graph.', 'ok');
      } finally { benching = false; btn.disabled = false; }
    });

    start(true);
    let lastDraw = 0;
    const frame = () => {
      if (ctx.dead) return;
      if (S && !S.done) {
        const n = +$('er-speed').value;
        for (let i = 0; i < n && S.step(); i++);
        dirty = true;
        if (S.done) report();
      }
      if (dirty || performance.now() - lastDraw > 1000) { draw(); dirty = false; lastDraw = performance.now(); }
    };
    ctx.raf(frame);
  }
  /* ---- lab 2 model: sampled requests, strategies, cache hit ratio from key-rate distribution ---- */
  function etaSample(nReq, K, seed, posOnly) {
    const rnd = sim.rng(seed), out = [];
    const g = () => { let u = 0; while (u === 0) u = rnd(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rnd()); };
    const clamp = (p) => { p.x = Math.min(EW - 30, Math.max(30, p.x)); p.y = Math.min(EH - 30, Math.max(30, p.y)); if (Math.abs(p.x - ERIVER) < ERW) p.x = ERIVER + (p.x < ERIVER ? -ERW : ERW); return p; };
    for (let i = 0; i < nReq; i++) {
      const r = rnd(); let p;
      if (r < 0.4) p = { x: 7200 + g() * 1100, y: 1900 + g() * 800 };
      else if (r < 0.6) p = { x: 4300 + g() * 500, y: 2500 + g() * 700 };
      else if (r < 0.8) p = { x: 2500 + g() * 1000, y: 3000 + g() * 800 };
      else p = { x: rnd() * EW, y: rnd() * EH };
      clamp(p);
      const cands = [];
      for (let k = 0; k < K; k++) { const a = rnd() * Math.PI * 2, d = 3000 * Math.sqrt(rnd()); cands.push(clamp({ x: p.x + Math.cos(a) * d, y: p.y + Math.sin(a) * d })); }
      if (posOnly) { out.push({ p, cands }); continue; }
      const tru = cands.map((d) => eTrue(d.x, d.y, p.x, p.y)), hav = cands.map((d) => eHav(d.x, d.y, p.x, p.y));
      out.push({ p, cands, tru, hav });
    }
    return out;
  }
  const STRATS = [
    { id: 'exact', name: 'Exact ETA for every candidate' },
    { id: 'hav', name: 'Haversine only (no routing)' },
    { id: 'pre', name: 'Haversine prefilter → exact top-k' },
    { id: 'cpre', name: 'Cell-pair cache prune → exact top-k' },
    { id: 'cache', name: 'Cell-pair cache only' },
  ];
  // flat [dx, dy, px, py, ...] pairs drawn from the same demand/candidate model, for cache-key popularity
  function keyPairs(nPairs, seed) {
    const s0 = etaSample(Math.ceil(nPairs / 10), 10, seed, true), a = new Float64Array(s0.length * 40);
    let i = 0; for (const rq of s0) for (const d of rq.cands) { a[i++] = d.x; a[i++] = d.y; a[i++] = rq.p.x; a[i++] = rq.p.y; }
    return a;
  }
  function etaEval(sample, o) {
    // o: {k, cell, rate (req/s), ttl (s), cost (ms per call), matrix}
    const cs = o.cell, cellOf = (q) => [Math.floor(q.x / cs), Math.floor(q.y / cs)];
    const cen = (cc) => ({ x: (cc[0] + 0.5) * cs, y: (cc[1] + 0.5) * cs });
    const res = {}; STRATS.forEach((s) => (res[s.id] = { wrong: 0, extra: 0, mae: 0, bias: 0 }));
    for (const rq of sample) {
      const cp = cellOf(rq.p), pc = cen(cp), K = rq.cands.length;
      const approx = rq.cands.map((d) => {
        const cd = cellOf(d), dc = cen(cd);
        // cache the cell pair's "seconds per straight-line metre" (captures river, circuity, traffic), not an absolute ETA
        const cdist = Math.hypot(dc.x - pc.x, dc.y - pc.y);
        const ratio = cdist > cs * 0.9 ? (eTrue(dc.x, dc.y, pc.x, pc.y) - 25) / cdist : 1.3 / 9;
        return 25 + Math.hypot(d.x - rq.p.x, d.y - rq.p.y) * ratio;
      });
      let best = 0; for (let i = 1; i < K; i++) if (rq.tru[i] < rq.tru[best]) best = i;
      const idx = [...Array(K).keys()];
      const topBy = (arr, k) => idx.slice().sort((a, b) => arr[a] - arr[b]).slice(0, k);
      const pickTrue = (cands) => cands.reduce((b, i) => (rq.tru[i] < rq.tru[b] ? i : b), cands[0]);
      const choose = {
        exact: [best, rq.tru[best]],
        hav: (() => { const i = topBy(rq.hav, 1)[0]; return [i, rq.hav[i]]; })(),
        pre: (() => { const i = pickTrue(topBy(rq.hav, o.k)); return [i, rq.tru[i]]; })(),
        cpre: (() => { const i = pickTrue(topBy(approx, o.k)); return [i, rq.tru[i]]; })(),
        cache: (() => { const i = topBy(approx, 1)[0]; return [i, approx[i]]; })(),
      };
      for (const s of STRATS) {
        const [i, promised] = choose[s.id], r = res[s.id];
        if (rq.tru[i] > rq.tru[best] + 1e-9) r.wrong++;
        r.extra += rq.tru[i] - rq.tru[best]; r.mae += Math.abs(promised - rq.tru[i]); r.bias += promised - rq.tru[i];
      }
    }
    const n = sample.length, K = sample[0].cands.length;
    // steady-state TTL cache: each key is a renewal process (1 miss, then hits for ttl seconds); key popularity from a big pair sample
    const keyCount = new Map(), pairs = o.keySample.length / 4;
    for (let i = 0; i < o.keySample.length; i += 4) {
      const key = Math.floor(o.keySample[i] / cs) * 1e6 + Math.floor(o.keySample[i + 1] / cs) * 1e3 + Math.floor(o.keySample[i + 2] / cs) * 37 + Math.floor(o.keySample[i + 3] / cs);
      keyCount.set(key, (keyCount.get(key) || 0) + 1);
    }
    let hitW = 0;
    for (const cnt of keyCount.values()) { const lam = (cnt / pairs) * o.rate * K, x = lam * o.ttl; hitW += cnt * (x / (1 + x)); }
    const hit = hitW / pairs;
    const callCost = (m) => (o.matrix ? o.cost * (1 + 0.15 * (m - 1)) : o.cost * m); // ms CPU for one request's exact batch
    const cpu = { // CPU-ms per request
      exact: callCost(K), hav: 0, pre: callCost(Math.min(o.k, K)),
      cpre: K * (1 - hit) * o.cost + callCost(Math.min(o.k, K)), cache: K * (1 - hit) * o.cost,
    };
    const calls = { exact: K, hav: 0, pre: Math.min(o.k, K), cpre: K * (1 - hit) + Math.min(o.k, K), cache: K * (1 - hit) };
    for (const s of STRATS) {
      const r = res[s.id];
      r.wrong /= n; r.extra /= n; r.mae /= n; r.bias /= n;
      r.callsPerSec = calls[s.id] * o.rate; r.cpuMs = cpu[s.id]; r.cores = (cpu[s.id] * o.rate) / 1000;
    }
    return { res, hit, keys: keyCount.size };
  }

  /* ===================== LAB 2: ETA serving capacity ===================== */
  function etaServingLab(root, ctx) {
    const $ = (id) => root.querySelector('#' + id);
    const tableEl = $('ec-table');
    if (!tableEl) return;
    const set = (id, v, tone) => { const el = $(id); if (!el) return; el.querySelector('.stat-value').textContent = v; el.className = 'stat' + (tone ? ' stat-' + tone : ''); };
    const L = sim.logger($('ec-log'), { max: 60 });
    const REGION = 20, CORES = 16, TARGET = 0.6;
    const rateOf = () => Math.max(1, Math.round(Math.pow(10, +$('ec-rate').value / 25)));
    const lbl = (id, f) => { const el = $(id), o = $(id + '-v'); const u = () => { if (o) o.textContent = f(el.value); }; el.addEventListener('input', u); u(); };
    lbl('ec-rate', () => rateOf().toLocaleString() + ' req/s (region: ' + (rateOf() * REGION).toLocaleString() + ')');
    lbl('ec-k0', (v) => v); lbl('ec-k', (v) => v); lbl('ec-ttl', (v) => v + ' s'); lbl('ec-lag', (v) => v + ' min');

    let keySample = null, sample = null, sampleK = 0, R = null, Rdeg = null;
    function opts(k) {
      return { k: k == null ? +$('ec-k').value : k, cell: +$('ec-cell').value, rate: rateOf(), ttl: +$('ec-ttl').value, cost: +$('ec-cost').value, matrix: $('ec-matrix').checked, keySample };
    }
    const nodesFor = (cores) => Math.max(1, Math.ceil(cores / (CORES * TARGET)));
    function recompute() {
      if (!keySample) keySample = keyPairs(300000, 9);
      const K0 = +$('ec-k0').value;
      if (!sample || sampleK !== K0) { sample = etaSample(1500, K0, 3); sampleK = K0; }
      R = etaEval(sample, opts());
      Rdeg = etaEval(sample, opts(3)).res.cpre;
      const sel = $('ec-strat').value;
      tableEl.innerHTML = c.table(['Strategy', 'Exact ETA calls/s (city)', 'Region cores', 'Routing nodes', 'Wrong driver', 'Avg extra pickup', 'Promised ETA MAE / bias'],
        STRATS.map((s) => {
          const r = R.res[s.id], mark = s.id === sel ? '▶ ' : '';
          return [mark + s.name, Math.round(r.callsPerSec).toLocaleString(), (r.cores * REGION).toFixed(1), r.cores ? String(nodesFor(r.cores * REGION)) : '0', sim.pct(r.wrong, 1), r.extra.toFixed(1) + ' s', r.mae.toFixed(0) + ' s / ' + (r.bias >= 0 ? '+' : '') + r.bias.toFixed(0) + ' s'];
        })) + '<p class="er-note">Cache hit ratio ' + sim.pct(R.hit, 1) + ' over ' + R.keys.toLocaleString() + ' distinct cell pairs. "Wrong driver" = the chosen driver was not the truly fastest; "extra pickup" is the average cost of that mistake. Exact strategies promise the true ETA (MAE 0 here by construction — in reality the routing ETA has its own error, which the residual model attacks).</p>';
      const r = R.res[sel];
      set('ec-s-hit', sim.pct(R.hit, 1), R.hit > 0.9 ? 'good' : R.hit < 0.5 ? 'warn' : '');
      set('ec-s-qps', Math.round(r.callsPerSec).toLocaleString());
      set('ec-s-nodes', r.cores ? String(nodesFor(r.cores * REGION)) : '0', nodesFor(r.cores * REGION) > 20 ? 'bad' : '');
      set('ec-s-wrong', sim.pct(r.wrong, 1), r.wrong > 0.05 ? 'bad' : r.wrong > 0.01 ? 'warn' : 'good');
      set('ec-s-extra', r.extra.toFixed(1) + ' s', r.extra > 5 ? 'bad' : '');
      set('ec-s-mae', r.mae.toFixed(0) + ' s / ' + (r.bias >= 0 ? '+' : '') + r.bias.toFixed(0) + ' s', r.mae > 20 ? 'warn' : '');
      const cv = $('ec-bars');
      sim.barChart(cv, { labels: ['Exact all', 'Haversine', 'Prefilter+k', 'Cache+k', 'Cache only'], values: STRATS.map((s) => R.res[s.id].cores * REGION), colors: STRATS.map((s) => (s.id === sel ? '#22c55e' : '#3b82f6')), fmt: (v) => v.toFixed(1) });
      const g = cv.getContext && cv.getContext('2d'); if (g) { g.fillStyle = '#cbd5e1'; g.font = '12px ui-sans-serif, system-ui'; g.fillText('Routing CPU cores needed for the region (20 cities)', 54, 14); }
    }
    let tmr = null;
    const schedule = () => { clearTimeout(tmr); tmr = setTimeout(() => { if (!ctx.dead) recompute(); }, 120); };
    ['ec-rate', 'ec-k0', 'ec-k', 'ec-ttl'].forEach((id) => $(id).addEventListener('input', schedule));
    ['ec-cell', 'ec-cost', 'ec-matrix', 'ec-strat'].forEach((id) => $(id).addEventListener('change', schedule));
    recompute();

    // ---- sample request animation ----
    let showI = 0, lastShow = -1e9;
    function drawMap() {
      const p = sim.prepCanvas($('ec-map'));
      if (!p || !sample) return;
      const { ctx: g, w, h } = p;
      const k = Math.min(w / EW, h / EH), ox = (w - EW * k) / 2, oy = (h - EH * k) / 2, X = (x) => ox + x * k, Y = (y) => oy + y * k;
      g.fillStyle = '#0b1220'; g.fillRect(X(0), Y(0), EW * k, EH * k);
      const cs = +$('ec-cell').value;
      if (cs * k >= 4) { g.strokeStyle = 'rgba(148,163,184,.10)'; g.lineWidth = 1; for (let x = 0; x <= EW; x += cs) { g.beginPath(); g.moveTo(X(x), Y(0)); g.lineTo(X(x), Y(EH)); g.stroke(); } for (let y = 0; y <= EH; y += cs) { g.beginPath(); g.moveTo(X(0), Y(y)); g.lineTo(X(EW), Y(y)); g.stroke(); } }
      g.fillStyle = 'rgba(239,68,68,.10)'; g.beginPath(); g.arc(X(7200), Y(1900), 1500 * k, 0, Math.PI * 2); g.fill();
      g.fillStyle = 'rgba(56,189,248,.3)'; g.fillRect(X(ERIVER - ERW), Y(0), 2 * ERW * k, EH * k);
      g.fillStyle = '#94a3b8'; for (const b of EBR) g.fillRect(X(ERIVER - ERW - 60), Y(b) - 2, (2 * ERW + 120) * k, 4);
      const rq = sample[showI % sample.length], K = rq.cands.length, kk = Math.min(+$('ec-k').value, K);
      const idx = [...Array(K).keys()];
      const best = idx.reduce((b, i) => (rq.tru[i] < rq.tru[b] ? i : b), 0);
      const topH = new Set(idx.slice().sort((a, b) => rq.hav[a] - rq.hav[b]).slice(0, kk));
      const sel = $('ec-strat').value;
      let chosen = best;
      if (sel === 'hav') chosen = idx.reduce((b, i) => (rq.hav[i] < rq.hav[b] ? i : b), 0);
      else if (sel === 'pre') chosen = [...topH].reduce((b, i) => (rq.tru[i] < rq.tru[b] ? i : b));
      else if (sel === 'cpre' || sel === 'cache') {
        const cellOf = (q) => [Math.floor(q.x / cs), Math.floor(q.y / cs)], cen = (cc) => ({ x: (cc[0] + 0.5) * cs, y: (cc[1] + 0.5) * cs });
        const pc = cen(cellOf(rq.p));
        const ap = rq.cands.map((d) => { const dc = cen(cellOf(d)), cd = Math.hypot(dc.x - pc.x, dc.y - pc.y); const ratio = cd > cs * 0.9 ? (eTrue(dc.x, dc.y, pc.x, pc.y) - 25) / cd : 1.3 / 9; return 25 + Math.hypot(d.x - rq.p.x, d.y - rq.p.y) * ratio; });
        const order = idx.slice().sort((a, b) => ap[a] - ap[b]);
        chosen = sel === 'cache' ? order[0] : order.slice(0, kk).reduce((b, i) => (rq.tru[i] < rq.tru[b] ? i : b));
      }
      rq.cands.forEach((d, i) => {
        g.fillStyle = '#64748b'; g.beginPath(); g.arc(X(d.x), Y(d.y), 2.5, 0, Math.PI * 2); g.fill();
        if (topH.has(i)) { g.strokeStyle = '#facc15'; g.lineWidth = 1.2; g.beginPath(); g.arc(X(d.x), Y(d.y), 5.5, 0, Math.PI * 2); g.stroke(); }
      });
      const line = (i, col, wd) => { g.strokeStyle = col; g.lineWidth = wd; g.beginPath(); g.moveTo(X(rq.cands[i].x), Y(rq.cands[i].y)); g.lineTo(X(rq.p.x), Y(rq.p.y)); g.stroke(); };
      line(best, '#22c55e', 3);
      if (chosen !== best) line(chosen, '#ef4444', 2); else line(chosen, '#22d3ee', 1.2);
      g.fillStyle = '#fff'; g.beginPath(); g.arc(X(rq.p.x), Y(rq.p.y), 5, 0, Math.PI * 2); g.fill();
      g.font = '11px ui-monospace, monospace'; g.fillStyle = '#cbd5e1';
      g.fillText('request #' + (showI % sample.length + 1) + ': fastest ' + Math.round(rq.tru[best]) + ' s' + (chosen !== best ? ' · chosen ' + Math.round(rq.tru[chosen]) + ' s ❌' : ' · chosen = fastest ✔'), X(0) + 6, Y(0) + 13);
    }

    // ---- traffic spike timeline ----
    const T = { t: 0, prov: 0, pending: [], hist: { need: [], act: [], cap: [] }, spikeAt: -1, degraded: false, lastScale: -1e9, lastDown: 0, shedding: false, lastSample: -1e9 };
    function perReqMs(mode) { const r = mode ? Rdeg : R.res[$('ec-strat').value]; return r.cpuMs; }
    const factor = (t) => {
      let f = 1 + 0.08 * Math.sin(t / 900);
      if (T.spikeAt >= 0) { const d = t - T.spikeAt; if (d >= 0 && d < 60) f *= 1 + 4 * (d / 60); else if (d >= 60 && d < 660) f *= 5; else if (d >= 660 && d < 780) f *= 5 - 4 * ((d - 660) / 120); }
      return f;
    };
    const needCores = (mode, t) => (REGION * perReqMs(mode) * rateOf() * factor(t)) / 1000;
    function resetT() {
      T.t = 0; T.pending = []; T.hist = { need: [], act: [], cap: [] }; T.spikeAt = -1; T.degraded = false; T.lastScale = -1e9; T.shedding = false; T.lastSample = -1e9;
      T.prov = Math.max(2, nodesFor(needCores(false, 0)));
    }
    resetT();
    $('ec-reset').addEventListener('click', () => { resetT(); L.log('Timeline reset: ' + T.prov + ' routing nodes provisioned for baseline at 60% target.', 'info'); });
    $('ec-spike').addEventListener('click', () => { T.spikeAt = T.t; L.log('🎆 Spike: dispatch traffic ramps to 5× within 60 s and stays for 10 min (concert / New Year\'s Eve).', 'warn'); const pk = (5 * needCores(false, T.t)) / factor(T.t) / (T.prov * CORES); L.log('Projected peak utilisation on current capacity: ' + sim.pct(pk, 0) + (pk < 0.85 ? ' — headroom absorbs it. Try strategy "Exact for every candidate" to see the cliff.' : ' — expect queueing before new nodes arrive.'), pk < 0.85 ? 'ok' : 'err'); });
    $('ec-strat').addEventListener('change', () => { if (T.t < 60) resetT(); });

    function stepT(dt) {
      T.t += dt;
      const lagS = +$('ec-lag').value * 60;
      T.pending = T.pending.filter((p) => { if (T.t >= p.at) { T.prov += p.n; L.log('Autoscaler: +' + p.n + ' node(s) online (graph loaded) → ' + T.prov + ' nodes.', 'ok'); return false; } return true; });
      const normal = needCores(false, T.t), capCores = T.prov * CORES;
      const degradeOn = $('ec-degrade').checked;
      if (degradeOn && !T.degraded && normal / capCores > 0.85) { T.degraded = true; L.log('Degradation ON: exact top-k 8→3 with cache pruning (utilisation ' + sim.pct(normal / capCores, 0) + ').', 'warn'); }
      if (T.degraded && (!degradeOn || normal / capCores < 0.6)) { T.degraded = false; L.log('Degradation OFF: back to full-quality ranking.', 'ok'); }
      const actual = T.degraded ? Math.min(normal, needCores(true, T.t)) : normal;
      if (T.t - T.lastScale >= 60) {
        T.lastScale = T.t;
        const target = nodesFor(normal), inflight = T.pending.reduce((s, p) => s + p.n, 0);
        if (target > T.prov + inflight) { const n = target - T.prov - inflight; T.pending.push({ n, at: T.t + lagS }); L.log('Autoscaler: utilisation high → requesting ' + n + ' node(s); ready in ' + (lagS / 60) + ' min (boot + graph load).', 'info'); }
        else if (target < T.prov - 1 && T.t - T.lastDown > 300 && !T.pending.length) { T.prov--; T.lastDown = T.t; }
      }
      const util = actual / capCores;
      const shed = util > 1 ? 1 - 1 / util : 0;
      if (shed > 0 && !T.shedding) { T.shedding = true; L.log('Overload: ETA queueing → timeouts; matching sees "no candidates" for ' + sim.pct(shed, 0) + ' of requests.', 'err'); }
      if (shed === 0 && T.shedding) { T.shedding = false; L.log('Recovered: no more timeouts.', 'ok'); }
      T.cur = { util, shed, normal, actual };
      if (T.t - T.lastSample >= 30) {
        T.lastSample = T.t;
        T.hist.need.push(normal); T.hist.act.push(actual); T.hist.cap.push(capCores);
        if (T.hist.need.length > 120) { T.hist.need.shift(); T.hist.act.shift(); T.hist.cap.shift(); }
      }
    }
    function drawT() {
      sim.lineChart($('ec-time'), { series: [{ name: 'cores needed (full quality)', color: '#f59e0b', data: T.hist.need }, { name: 'cores used (after degradation)', color: '#22c55e', data: T.hist.act }, { name: 'provisioned cores', color: '#3b82f6', data: T.hist.cap }], xLabel: 'last 60 sim-min', fmtY: (v) => v.toFixed(0) });
      const u = T.cur || { util: 0, shed: 0 };
      const m = Math.floor(T.t / 60);
      set('ec-s-t', Math.floor(m / 60) + 'h ' + String(m % 60).padStart(2, '0') + 'm');
      set('ec-s-util', sim.pct(u.util, 0), u.util > 1 ? 'bad' : u.util > 0.85 ? 'warn' : 'good');
      const uu = Math.min(u.util, 0.97), base = 8 + 2 * +$('ec-cost').value;
      const p99 = u.util > 1 ? 1000 : Math.min(1000, base * (1 + (3 * uu) / (1 - uu)));
      set('ec-s-p99', u.util > 1 ? '≥ 1 s (timeouts)' : Math.round(p99) + ' ms', p99 > 200 ? 'bad' : p99 > 60 ? 'warn' : '');
      set('ec-s-shed', sim.pct(u.shed, 1), u.shed > 0 ? 'bad' : '');
      set('ec-s-mode', T.degraded ? 'DEGRADED (k=3, cache prune)' : 'normal', T.degraded ? 'warn' : '');
      set('ec-s-prov', T.prov + (T.pending.length ? ' (+' + T.pending.reduce((s, p) => s + p.n, 0) + ' booting)' : ''));
    }

    let last = performance.now(), lastUI = 0;
    const frame = (now) => {
      if (ctx.dead) return;
      const real = Math.min(0.1, (now - last) / 1000); last = now;
      if (R) { const simDt = real * 240; for (let x = 0; x < simDt; x += 5) stepT(Math.min(5, simDt - x)); }
      if (now - lastShow > 1600) { lastShow = now; showI++; drawMap(); }
      if (now - lastUI > 250 && R) { lastUI = now; drawT(); }
    };
    ctx.raf(frame);
  }
})();
