/* Module 05 — Application Tier Scaling: Nodes, Load Balancing & Stateful Services */
(function () {
  const { c, sim } = CA;
  const S = {};

  /* ------------------------------------------------------------------ */
  /* Styles                                                              */
  /* ------------------------------------------------------------------ */
  S.style = () => `<style>
    .m-application-scaling .as-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(210px, 1fr)); gap: 6px 14px; margin: 8px 0; }
    .m-application-scaling .as-grid label { font-size: 13px; display: flex; gap: 6px; align-items: center; }
    .m-application-scaling canvas.as-anim { width: 100%; height: 320px; display: block; background: var(--bg2); border: 1px solid var(--border); border-radius: 8px; }
    .m-application-scaling canvas.as-chart { width: 100%; height: 190px; display: block; background: var(--bg2); border: 1px solid var(--border); border-radius: 8px; margin-top: 8px; }
    .m-application-scaling canvas.as-ring { width: 100%; height: 400px; display: block; background: var(--bg2); border: 1px solid var(--border); border-radius: 8px; }
    .m-application-scaling .as-two { display: grid; grid-template-columns: 1.4fr 1fr; gap: 12px; }
    @media (max-width: 900px) { .m-application-scaling .as-two { grid-template-columns: 1fr; } }
    .m-application-scaling .as-tag { display: inline-block; padding: 1px 7px; border-radius: 10px; font-size: 11px; font-weight: 700; margin-right: 4px; }
    .m-application-scaling .as-tag.sl { background: #0b2a1c; color: var(--good); border: 1px solid #166534; }
    .m-application-scaling .as-tag.sf { background: #2a2108; color: var(--warn); border: 1px solid #854d0e; }
    .m-application-scaling .as-mtable td, .m-application-scaling .as-mtable th { font-size: 12px; padding: 3px 6px; }
    .m-application-scaling .as-cells { font-family: var(--mono); font-size: 11px; line-height: 1.6; word-break: break-all; }
    .m-application-scaling .as-cells span { display: inline-block; min-width: 26px; text-align: center; margin: 1px; border-radius: 3px; padding: 0 2px; }
  </style>`;

  /* ------------------------------------------------------------------ */
  /* Intro                                                               */
  /* ------------------------------------------------------------------ */
  S.intro = () => `
    <h2>Why the application tier is where Uber's scaling gets interesting</h2>
    <p>Most system-design material stops at "put a load balancer in front of stateless servers and autoscale". That is correct for maybe 70% of Uber's
    services — and completely wrong for the 30% that matter most during a surge: the <b>supply/geo index</b>, <b>dispatch/matching</b>, and the
    <b>connection gateway</b> that holds millions of open sockets to phones. Those services are <i>stateful</i>: the answer to a request depends on data that
    lives in the memory of one specific node. You cannot route a request to "any healthy pod", you cannot add a pod and expect it to help immediately, and you cannot
    kill a pod without moving its state first.</p>
    <p>This module goes through the application tier the way a staff engineer has to operate it:</p>
    <ul>
      <li><b>Routing:</b> L4 vs L7, the load-balancing algorithms that actually work under heterogeneous latency (P2C + EWMA), and why gRPC breaks naive LBs.</li>
      <li><b>Failure handling:</b> health checks, outlier ejection, draining, timeouts with deadline propagation, retry budgets, load shedding.</li>
      <li><b>Stateful services:</b> sharding in-memory state by geo cell, Ringpop-style membership (SWIM gossip) + consistent hashing + forwarding, and the <b>handoff</b> problem.</li>
      <li><b>Capacity:</b> Little's law per node, autoscaling signals and lag, predictive scaling for New Year's Eve, GC pauses and CPU throttling.</li>
      <li><b>Change:</b> blue/green, canary, per-city and per-cell rollouts.</li>
    </ul>
    ${c.callout('info', 'Assumptions used in the numbers', `Peak global edge traffic ~1M req/s (estimate, see <a href="#/scaling-journey">the scaling journey</a>); ~5M concurrently online drivers + riders holding a socket at peak (estimate);
      driver location ping every 4 s; typical stateless API pod = 4 vCPU / 8 GiB; typical service CPU cost 2–5 ms per request. Uber-specific internals are described from public talks and blog posts; where a number is not public it is labelled an estimate.`)}
  `;

  /* ------------------------------------------------------------------ */
  /* Interview dialogue                                                  */
  /* ------------------------------------------------------------------ */
  S.dialogue = () => `
    <h2>The interview: "How do you scale the dispatch tier?"</h2>
    ${c.dialogue(
      [
        { who: 'i', text: `Your matching service is at 80% CPU on 40 pods during Friday peak. What do you do?` },
        { who: 'bad', text: `Add an HPA on CPU at 70%, set maxReplicas to 400, and put it behind the Kubernetes Service. Kubernetes will spread the load.` },
        { who: 'good', text: `This is the stateless reflex applied to a stateful service. Matching holds the in-memory supply index for its geo cells; a new pod owns nothing, and a kube-proxy Service will spray requests for São Paulo at a pod that has no São Paulo drivers. Worse: kube-proxy balances <b>connections</b>, and gRPC multiplexes everything over long-lived HTTP/2 connections, so new pods may get <b>zero</b> traffic.` },
        { who: 'c', text: `First I'd ask what kind of state it holds. If matching is the stateful owner of geo cells — which is how I'd build it — scaling is a <b>re-partitioning</b> operation, not a replica count. I'd look at per-node CPU, not the average: with cell ownership the hot node is usually the one owning downtown cells. 80% average often means one node at 100% and others at 60%.` },
        { who: 'i', text: `Say it's skewed. Three pods are at 100%, the rest at 65%.` },
        { who: 'c', text: `Then adding pods doesn't help until ownership moves. Options in order of speed: (1) <b>split hot cells</b> — go from H3 res 6 to res 7 for the hot area, so one hot unit becomes 7 smaller ones that hash to different nodes; (2) <b>rebalance</b> virtual nodes / weights so the hot nodes own fewer cells; (3) add nodes, accepting that each join moves ~1/N of cells and those cells are <b>cold</b> until state is transferred. The ring only guarantees minimal movement, not warm movement.` },
        { who: 'i', text: `How long is a cell cold, and what does the rider see?` },
        { who: 'c', text: `If the new owner rebuilds from pings alone, drivers ping every 4 s, so after one interval it has ~all online drivers; ~2 intervals to be safe given dropped pings. That's 4–8 s where nearby-driver queries for those cells return too few drivers — riders see "no cars available" or worse ETAs. I'd avoid it with a <b>warm handoff</b>: the new owner snapshots from the old owner (or replays the last ~10 s of the location topic from Kafka) <i>before</i> the ring says it owns the cell; the old owner keeps serving and forwards for a grace period. Cost: a few seconds of dual-ownership and a little extra memory.` },
        { who: 'i', text: `How do nodes even know who owns what?` },
        { who: 'c', text: `Membership plus a deterministic hash. Uber's answer historically was <b>Ringpop</b>: a library that runs SWIM-style gossip for membership (ping, indirect ping-req via k peers, suspect → faulty), puts members on a consistent-hash ring, and lets any node accept a request and <b>forward</b> it to the owner of the key. So clients can talk to any instance; ownership is an internal concern. The trade-off is that membership is <b>eventually consistent</b>: during convergence two nodes can both believe they own a key, so anything that must be exactly-once — like reserving a driver — still needs a CAS in an authoritative store.` },
        { who: 'i', text: `Your gossip marks a node dead during a 2-second GC pause and the ring flaps. Now what?` },
        { who: 'bad', text: `Lower the failure-detection timeout so we detect failures faster.` },
        { who: 'good', text: `That makes flapping worse. Faster detection and false positives are the same knob. The staff answer separates <b>detection</b> from <b>action</b> and fixes the pause.` },
        { who: 'c', text: `The suspicion timeout must exceed the worst <i>healthy</i> pause — p99.99 GC pause plus scheduling jitter — so I'd measure that first. Then: (1) fix the pause: in Go set <code>GOMEMLIMIT</code> and tune <code>GOGC</code>, ensure <code>GOMAXPROCS</code> matches the CPU quota (Uber open-sourced <code>automaxprocs</code> for exactly this) and avoid CFS throttling; in Java use G1/ZGC with a pause target; (2) <b>damp</b> rebalancing: don't move cells on the first SUSPECT, require FAULTY plus a hold-down timer; (3) give the suspect a chance to refute (SWIM's incarnation number); (4) rate-limit how many cells can move per minute. A flapping ring is worse than a dead node because every flip makes cells cold.` },
        { who: 'i', text: `Let's talk about retries. A downstream gets slow. Walk me through what happens.` },
        { who: 'c', text: `With three layers each doing 3 attempts on timeout, the bottom service sees up to 3³ = <b>27×</b> the load for failed requests exactly when it's least able to handle it. That's how a 10% latency regression becomes a full outage. Rules I'd enforce in the mesh: retries only at <b>one</b> layer (usually the edge or the immediate caller), a <b>retry budget</b> (e.g. retries ≤ 10–20% of requests over a window), only on idempotent or idempotency-keyed calls, exponential backoff with jitter, and <b>deadline propagation</b> so a callee doesn't work on a request whose caller has already given up.` },
        { who: 'i', text: `New Year's Eve: traffic goes from 1× to 4× in about 15 minutes in some cities. Does the HPA handle it?` },
        { who: 'c', text: `No. HPA reaction time is metrics scrape (~15 s) + HPA sync (15 s) + pod scheduling + image pull + app warm-up (JIT, caches, connection pools) — and if the cluster needs new nodes, 1–3 more minutes. Realistically 2–5 minutes behind a ramp, and stateful tiers can't follow at all. So for known peaks we <b>pre-scale</b> on a schedule hours ahead using last year's per-city curve × growth, pre-split hot cells, and keep the HPA only for the unexpected residual. And I'd scale on <b>in-flight requests or queue depth</b>, not CPU — CPU lags and saturates late for I/O-bound services.` },
        { who: 'note', text: `What made this staff-level: distinguishing stateless from stateful scaling, quantifying cold-cell time, separating failure detection from rebalancing action, multiplying retry amplification across layers, and refusing to rely on reactive autoscaling for a predictable peak.` },
      ],
      'Interviewer ↔ staff candidate'
    )}
  `;

  /* ------------------------------------------------------------------ */
  /* Stateless vs stateful                                               */
  /* ------------------------------------------------------------------ */
  S.stateful = () => `
    <h2>Stateless vs stateful: the real dividing line</h2>
    <p>"Stateless" does not mean "has no data". It means <b>any instance can serve any request</b> because the state lives elsewhere (a database, a cache, the token in the request).
    "Stateful" means the instance holds <b>authoritative or hot state in memory</b> that other instances don't have, so routing must be key-aware.
    Uber deliberately makes some services stateful because the alternative — a network hop to Redis for every candidate driver on every match — costs latency and throughput at the hottest part of the system.</p>
    ${c.table(
      ['Service (illustrative)', 'Kind', 'What lives in memory', 'Routing', 'Scale-out cost'],
      [
        ['Edge / API gateway', '<span class="as-tag sl">stateless</span>', 'Nothing authoritative (auth caches, rate-limit token buckets — approximate)', 'Any instance (L4 → L7)', 'Seconds; new pod useful immediately'],
        ['Rider / driver app backends (BFF)', '<span class="as-tag sl">stateless</span>', 'Request-scoped only', 'Any instance', 'Seconds'],
        ['Trip service', '<span class="as-tag sl">stateless</span> over a DB', 'Nothing; trip state in sharded store', 'Any instance; DB shard by trip_id', 'Seconds (DB is the stateful part)'],
        ['Pricing / quotes', '<span class="as-tag sl">mostly stateless</span>', 'Surge multipliers per cell (pushed, read-mostly)', 'Any instance', 'Seconds + cache warm-up'],
        ['Supply / geo index', '<span class="as-tag sf">stateful</span>', 'Every online driver in owned cells: position, heading, status, vehicle', 'By H3 cell → owner', 'Minutes; moved cells are cold'],
        ['Dispatch / matching', '<span class="as-tag sf">stateful</span>', 'Open requests, offers in flight, batching windows per cell', 'By cell / city-region', 'Must hand off in-flight offers'],
        ['Connection gateway (WebSocket/push)', '<span class="as-tag sf">stateful</span>', 'Open sockets (100K–1M per node, estimate)', 'By connection; reverse lookup user → node', 'Draining takes minutes; reconnect storms'],
      ]
    )}
    <h3>What being stateful costs you</h3>
    <ul>
      <li><b>Membership:</b> every caller (or a forwarding layer) must know which node owns key K, and agree on it quickly after changes.</li>
      <li><b>Rebalancing:</b> adding/removing nodes moves keys; moved keys are cold unless state is transferred.</li>
      <li><b>Deploys are migrations:</b> a rolling restart of 100 stateful nodes is 100 small rebalances. You need surge capacity and handoff, or a rebuild source (Kafka replay).</li>
      <li><b>Durability story:</b> in-memory state dies with the process. For supply this is fine (pings rebuild it in ~4–8 s); for dispatch offers in flight it is not — they need a durable record or a client-side retry path.</li>
      <li><b>Hot keys are physical:</b> one hot cell lands on one CPU. You need splittable keys.</li>
    </ul>
    ${c.callout('key', 'Rule of thumb', `Make a service stateful only when <b>the state is hot, the read path is latency-critical, and the state can be rebuilt</b>. Supply index: yes (rebuilt from pings).
      Payment ledger: never in memory as the authority. Everything else: stateless over a store, with caches that are allowed to be wrong.`)}
    ${c.code(`// Stateless handler: everything it needs comes from the request + stores.
func (h *TripHandler) Get(ctx context.Context, req *GetTripReq) (*Trip, error) {
    claims := auth.FromContext(ctx)          // JWT verified at edge, no server session
    t, err := h.store.GetTrip(ctx, req.TripID) // sharded DB, routed by trip_id
    if err != nil { return nil, err }
    if t.RiderID != claims.UserID && t.DriverID != claims.UserID {
        return nil, status.Error(codes.PermissionDenied, "not your trip")
    }
    return t, nil
}

// Stateful handler: only correct on the node that owns the cell.
func (s *SupplyShard) Nearby(ctx context.Context, req *NearbyReq) (*NearbyResp, error) {
    cell := h3.LatLngToCell(req.Lat, req.Lng, ownershipRes) // e.g. res 6
    if owner := s.ring.Lookup(cell.String()); owner != s.self {
        return s.forward(ctx, owner, req) // Ringpop-style handleOrForward
    }
    return s.index.KNearest(req.Lat, req.Lng, req.K, req.Filter), nil
}`, { lang: 'go', title: 'The same language, two very different scaling stories' })}
  `;

  /* ------------------------------------------------------------------ */
  /* L4 vs L7                                                            */
  /* ------------------------------------------------------------------ */
  S.l4l7 = () => `
    <h2>L4 vs L7 load balancing — and the layers in front of Uber's services</h2>
    <p>A request from a rider's phone passes through several balancing decisions, each with a different granularity:</p>
    ${c.diagram(`
 phone ──DNS/GeoDNS──▶ nearest edge PoP / region
                         │
                 ┌───────▼────────┐  L4 (TCP/UDP): ECMP + consistent hashing on 5-tuple
                 │  L4 LB tier    │  (Maglev / Katran-style), no TLS, millions of pps per box
                 └───────┬────────┘
                         │  (connection-level: a TCP flow sticks to one L7 proxy)
                 ┌───────▼────────┐  L7 (HTTP/1.1, HTTP/2, gRPC): TLS termination, routing by
                 │ L7 edge proxy  │  path/header, auth, rate limits, retries, per-REQUEST balancing
                 │ (Envoy/nginx)  │
                 └───────┬────────┘
                         │  mesh: sidecar or proxyless gRPC, per-request P2C/EWMA
          ┌──────────────┼─────────────────────┐
     stateless API   trip service      supply shards (key-routed by H3 cell)
`, 'Each hop balances a different unit: flows at L4, requests at L7, keys for stateful shards.')}
    ${c.table(
      ['', 'L4 (transport)', 'L7 (application)'],
      [
        ['Unit balanced', 'TCP connection / UDP flow', 'Individual HTTP request / gRPC call'],
        ['Sees', 'IPs, ports', 'Method, path, headers, gRPC service/method, cookies'],
        ['TLS', 'Pass-through (or terminate, but no HTTP awareness)', 'Terminates; can do mTLS to backends'],
        ['Throughput / box (order of magnitude)', '10M+ packets/s (XDP/DPDK)', '50–200K req/s per proxy box, CPU-bound on TLS + parsing (estimate)'],
        ['Long-lived connections (gRPC, WebSocket)', 'Balanced once at connect → skew over time', 'gRPC: per-request; WebSocket: still per-connection'],
        ['Retries / outlier ejection', 'No (only health checks)', 'Yes'],
        ['Uber usage (public)', 'Edge L4 tier in front of proxies', 'Edge gateway + service mesh / RPC layer'],
      ]
    )}
    <h3>WebSockets are an L7 protocol balanced like L4</h3>
    <p>Once upgraded, a WebSocket is a long-lived TCP connection; an L7 proxy can only choose the backend at upgrade time. For the connection gateway this is fine — each socket is a unit of state —
    but it means <b>rebalancing requires disconnecting clients</b>. That is why the gateway needs graceful drain (send a "reconnect" frame with jittered delay) and why a gateway deploy is a reconnect wave you must budget for.</p>
    ${c.code(`upstream rider_api {
    least_conn;                       # better than RR when request costs vary
    server 10.0.1.11:8080 max_fails=3 fail_timeout=10s;
    server 10.0.1.12:8080 max_fails=3 fail_timeout=10s;
    keepalive 256;                    # reuse upstream connections (no TCP+TLS per request)
}
server {
    listen 443 ssl http2;
    location /v1/ {
        proxy_pass http://rider_api;
        proxy_http_version 1.1;
        proxy_set_header Connection "";
        proxy_connect_timeout 200ms;
        proxy_read_timeout 2s;          # <= client deadline; never longer than caller's
        proxy_next_upstream error timeout http_503;
        proxy_next_upstream_tries 2;    # ONE retry, and only here
    }
    location /ws {                      # WebSocket upgrade: chosen once, held for hours
        proxy_pass http://push_gateway;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_read_timeout 3600s;
    }
}`, { lang: 'conf', title: 'nginx: L7 edge for REST + WebSocket upgrade' })}
  `;

  /* ------------------------------------------------------------------ */
  /* LB algorithms                                                       */
  /* ------------------------------------------------------------------ */
  S.algos = () => `
    <h2>Load-balancing algorithms — what actually works when backends differ</h2>
    <p>In a lab every backend is identical. In production, at any moment some pods are in GC, some share a noisy neighbour, some are on older hardware, one is warming its JIT,
    and one is quietly broken. The algorithm's job is to <b>route around slowness without herding</b>.</p>
    ${c.table(
      ['Algorithm', 'How', 'Good at', 'Fails at'],
      [
        ['Round robin (weighted)', 'Next backend in order', 'Identical backends, uniform requests; zero state', 'A slow node gets the same share → its queue explodes → p99 = slow node'],
        ['Least connections / least outstanding', 'Pick min in-flight', 'Variable request cost', 'Fail-fast node has 0 in-flight → <b>attracts all traffic</b> (black hole); needs global view → herding when many LBs act on the same stale view'],
        ['Random', 'Uniform random', 'Stateless, no herding', 'Same as RR for slow nodes; max load ~ log n / log log n'],
        ['Power of two choices (P2C)', 'Sample 2 at random, pick the less loaded', 'Exponentially better max load (log log n) with almost no coordination; no herding', 'Still needs a load signal; with only 2 backends degenerates'],
        ['Peak-EWMA (latency-aware)', 'Score = EWMA(latency) × (in-flight+1); P2C on score', 'Heterogeneous nodes, GC, noisy neighbours (Finagle/Linkerd use this)', 'Needs warm-up / decay so a recovered node gets traffic again'],
        ['Consistent hashing (ring / Maglev / rendezvous)', 'hash(key) → owner', 'Stateful shards, cache affinity', 'Hot keys; uneven ownership without vnodes; ignores load (use <i>bounded-load</i> variant)'],
      ]
    )}
    <h3>Why P2C is the default answer</h3>
    <p>With n servers and n requests placed uniformly at random, the most loaded server has ~<code>ln n / ln ln n</code> requests. Sample <b>two</b> and choose the less loaded,
    and the maximum drops to ~<code>ln ln n / ln 2</code> — an exponential improvement (Mitzenmacher's "power of two choices"). Crucially, each balancer decides <b>locally</b>
    with slightly different random samples, so 500 Envoy sidecars don't all pile onto the same "least loaded" pod as they would with global least-conn.</p>
    ${c.code(`type backend struct {
    addr     string
    inflight atomic.Int64
    ewmaNs   atomic.Int64 // peak-EWMA of observed latency
    lastNs   atomic.Int64
}

const tau = 10 * time.Second // decay window

func (b *backend) score(now int64) float64 {
    // Decay the latency estimate toward 0 when idle so a recovered node gets probed again.
    dt := float64(now - b.lastNs.Load())
    w := math.Exp(-dt / float64(tau))
    lat := float64(b.ewmaNs.Load()) * w
    return lat * float64(b.inflight.Load()+1)
}

func (b *backend) observe(rtt time.Duration, now int64) {
    old := float64(b.ewmaNs.Load())
    x := float64(rtt)
    if x > old { // "peak": jump up immediately on a slow response
        b.ewmaNs.Store(int64(x))
    } else {
        w := math.Exp(-float64(now-b.lastNs.Load()) / float64(tau))
        b.ewmaNs.Store(int64(old*w + x*(1-w)))
    }
    b.lastNs.Store(now)
}

func pickP2C(bs []*backend, r *rand.Rand) *backend {
    a, b := bs[r.Intn(len(bs))], bs[r.Intn(len(bs))]
    now := time.Now().UnixNano()
    if a.score(now) <= b.score(now) { return a }
    return b
}`, { lang: 'go', title: 'P2C over peak-EWMA × in-flight — ~30 lines that beat most LB configs' })}
    <h3>Consistent hashing variants</h3>
    <ul>
      <li><b>Ring with virtual nodes</b> (Ringpop, Cassandra): each member gets V points (e.g. 100–200) on a 32-bit ring; key goes to the next point clockwise. Adding a node moves ~1/N of keys. Fewer vnodes → uneven ownership (standard deviation of load ∝ 1/√V).</li>
      <li><b>Maglev hashing</b> (Google): a lookup table of size M (prime, e.g. 65,537) filled by permutation; O(1) lookup, near-perfect balance, minimal disruption. Envoy supports <code>MAGLEV</code> and <code>RING_HASH</code> policies.</li>
      <li><b>Rendezvous (HRW)</b>: owner = argmax over nodes of hash(key, node). No ring, O(n) per lookup, trivially supports weights and "top-k replicas".</li>
      <li><b>Bounded-load consistent hashing</b>: cap each node at (1+ε)× average load; overflow goes to the next node on the ring. Keeps affinity while preventing a hot key from melting one node (used by Google Cloud LB and HAProxy's <code>hash-balance-factor</code>).</li>
    </ul>
    ${c.code(`clusters:
- name: supply_shards
  type: EDS
  lb_policy: MAGLEV                 # key-affinity for stateful shards
  common_lb_config:
    healthy_panic_threshold: { value: 30 }   # below 30% healthy, ignore health & spray
  outlier_detection:
    consecutive_5xx: 5
    consecutive_gateway_failure: 3
    interval: 5s
    base_ejection_time: 30s         # grows with each ejection (x number of ejections)
    max_ejection_percent: 20        # never eject more than 20% of the cluster
    success_rate_minimum_hosts: 5
    success_rate_stdev_factor: 1900 # eject if success rate < mean - 1.9 * stdev
---
# Route side: hash on the H3 cell header set by the caller
route:
  cluster: supply_shards
  hash_policy:
  - header: { header_name: "x-h3-cell" }`, { lang: 'yaml', title: 'Envoy: Maglev affinity + outlier detection for a stateful cluster' })}
  `;

  /* ------------------------------------------------------------------ */
  /* Health checks, outlier ejection, draining                          */
  /* ------------------------------------------------------------------ */
  S.health = () => `
    <h2>Health checks, outlier ejection and connection draining</h2>
    <p>There are three different questions, and conflating them causes outages:</p>
    ${c.table(
      ['Question', 'Mechanism', 'Action on failure', 'Typical numbers'],
      [
        ['Is the process alive?', 'k8s <code>livenessProbe</code>', 'Restart container', 'period 10 s, failureThreshold 3 → ~30 s. Must NOT check dependencies.'],
        ['Should it receive traffic now?', 'k8s <code>readinessProbe</code> / LB active health check', 'Remove from endpoints', 'period 2–5 s; fails during warm-up, drain, overload'],
        ['Is it behaving worse than peers?', 'Passive outlier detection (observed 5xx, latency)', 'Eject for 30 s × n, capped at ≤20% of hosts', 'Reacts in 1–5 s from real traffic'],
      ]
    )}
    ${c.callout('danger', 'The classic self-inflicted outage', `A liveness probe that checks the database. The DB has a 20-second blip; every pod's liveness fails; Kubernetes restarts <b>all</b> pods simultaneously;
      they come back cold, open thousands of connections at once (connection storm), and the DB — which had recovered — falls over again. Liveness checks <b>the process</b>. Dependencies belong in readiness (and even then, carefully: if all pods go unready together, you've built a global off switch — Envoy's <code>healthy_panic_threshold</code> exists for this).`)}
    <h3>Active vs passive health</h3>
    <p>Active checks (<code>GET /health</code> every 2 s) detect hard-down nodes but not "slow" or "returns 500 for one RPC". Passive outlier detection uses the real traffic:
    5 consecutive 5xx or a success rate 1.9σ below the cluster mean → eject. The <code>max_ejection_percent</code> cap matters: if a bad deploy of a <i>dependency</i> makes every pod fail, you don't want to eject 100% of the cluster.</p>
    <h3>Draining: the 10 seconds of 502s on every deploy</h3>
    <p>When a pod is terminated, endpoint removal propagates asynchronously (kubelet → API server → endpoints controller → every kube-proxy/Envoy via xDS). That takes 1–10 s.
    If the process exits on SIGTERM immediately, in-flight requests die and new requests still arrive at a closed port.</p>
    ${c.steps([
      { title: 'SIGTERM received / preStop hook starts', html: 'Readiness starts failing immediately (flip an atomic flag), so LBs stop sending <i>new</i> requests.' },
      { title: 'preStop sleep 5–15 s', html: 'Wait for endpoint removal to propagate through the mesh. Keep serving whatever arrives.' },
      { title: 'Graceful shutdown', html: '<code>server.Shutdown(ctx)</code>: stop accepting, finish in-flight within the deadline; for gRPC <code>GracefulStop()</code> sends GOAWAY so clients reconnect elsewhere.' },
      { title: 'Stateful extras', html: 'Supply/dispatch: hand off owned cells first. Push gateway: send "reconnect" frames to clients <b>with jitter spread over 30–120 s</b>, not all at once.' },
      { title: 'Exit before terminationGracePeriodSeconds', html: 'Otherwise SIGKILL. For a gateway with 500K sockets, the grace period may need to be minutes.' },
    ])}
    ${c.code(`apiVersion: apps/v1
kind: Deployment
metadata: { name: rider-api }
spec:
  strategy:
    rollingUpdate: { maxSurge: 25%, maxUnavailable: 0 }
  template:
    spec:
      terminationGracePeriodSeconds: 45
      containers:
      - name: app
        image: registry.internal/rider-api:2024.11.3
        resources:
          requests: { cpu: "4", memory: 8Gi }
          limits:   { memory: 8Gi }            # no CPU limit: avoid CFS throttling of latency-critical pods
        env:
        - { name: GOMEMLIMIT, value: "7GiB" }   # leave headroom below the container limit
        readinessProbe:
          httpGet: { path: /ready, port: 8080 } # fails during warm-up and drain
          periodSeconds: 2
          failureThreshold: 2
        livenessProbe:
          httpGet: { path: /live, port: 8080 }  # process only, no dependency checks
          periodSeconds: 10
          failureThreshold: 3
        startupProbe:
          httpGet: { path: /live, port: 8080 }
          failureThreshold: 30                  # up to 60 s to start, liveness paused meanwhile
          periodSeconds: 2
        lifecycle:
          preStop:
            exec: { command: ["sh", "-c", "sleep 10"] }`, { lang: 'yaml', title: 'k8s: probes + draining done right' })}
  `;

  /* ------------------------------------------------------------------ */
  /* Sticky routing                                                      */
  /* ------------------------------------------------------------------ */
  S.sticky = () => `
    <h2>Sticky routing for stateful shards</h2>
    <p>"Sticky sessions" (cookie affinity) and "shard routing" are different things. Cookie stickiness pins a <i>client</i> to whatever node it first hit — a crutch for in-process sessions, and it breaks on every deploy.
    Shard routing pins a <b>key</b> (an H3 cell, a trip_id, a driver_id) to its <b>owner</b>, deterministically, so that every caller agrees. There are three ways to get a request to the owner:</p>
    ${c.table(
      ['Pattern', 'How', 'Hops', 'Pros', 'Cons'],
      [
        ['Client-side routing', 'Caller holds the ring (from membership service / xDS) and dials the owner', '1', 'Lowest latency', 'Every caller library must implement it and react to changes'],
        ['Routing tier / proxy', 'Envoy with ring_hash/Maglev on a header (x-h3-cell)', '1 + proxy', 'Callers stay dumb', 'Proxy view of membership can lag the shards\' view'],
        ['Forwarding (Ringpop)', 'Send to <i>any</i> member; if not owner, it forwards to the owner', '1–2', 'Clients trivial; correctness lives in one library', 'Extra hop on ~(N-1)/N requests unless caller is also ring-aware'],
      ]
    )}
    <p>Mixed in practice: edge sends to any instance, the instance forwards once, and well-known internal callers use a ring-aware client. A forwarding loop guard is essential:
    forwarded requests carry a header (e.g. <code>ringpop-forwarded: true</code> or a hop count) and the receiver must <b>handle locally</b> even if its view disagrees — otherwise two nodes with different views ping-pong a request until the deadline.</p>
    ${c.callout('warn', 'Routing ≠ correctness', `During membership convergence two nodes can each believe they own cell X for a second or two. Reads during that window may be slightly stale — acceptable for "nearby drivers".
      Writes that must happen once (reserve driver D for trip T) must use a <b>compare-and-set in an authoritative store</b> or a fencing token (ownership epoch) — never just "I'm the owner, so it's safe".`)}
  `;

  /* ------------------------------------------------------------------ */
  /* Ringpop                                                             */
  /* ------------------------------------------------------------------ */
  S.ringpop = () => `
    <h2>Ringpop: how Uber coordinated stateful services</h2>
    <p><b>Ringpop</b> is a library Uber open-sourced in 2015 (originally Node.js, later <code>ringpop-go</code>) to build "application-layer sharding" for services that keep state in memory.
    It was built for and used by Uber's dispatch system, whose services at the time were largely written in Node.js. It combines three ideas:</p>
    ${c.steps([
      { title: '1. Membership via SWIM-style gossip', html: `Each member periodically (every ~200 ms in Ringpop's defaults; protocol period is configurable) <b>pings</b> one random member. If no ack within a timeout, it asks <b>k</b> other members to <code>ping-req</code> the target on its behalf (indirect probe) — this avoids declaring a node dead because of one bad network path. Still no ack → mark <b>suspect</b>. A suspect that doesn't refute within the suspicion timeout (seconds) is marked <b>faulty</b>. Membership changes are <b>piggybacked</b> on ping/ack messages (infection-style dissemination), so news spreads to all N nodes in O(log N) protocol periods without a broadcast. Each member has an <b>incarnation number</b>; a suspected node refutes by gossiping itself as alive with a higher incarnation.` },
      { title: '2. Consistent hash ring', html: `Alive members are placed on a hash ring (Ringpop uses FarmHash, with ~100 replica points per member by default). <code>lookup(key)</code> returns the owner. Because every member converges on the same membership list, every member computes the same owner — no coordinator, no ZooKeeper on the hot path. The ring "checksum" lets nodes detect divergent membership views and trigger full syncs.` },
      { title: '3. Request forwarding', html: `<code>handleOrProxy(key, req)</code>: if <code>lookup(key) == me</code>, handle it; otherwise proxy it to the owner over TChannel (Uber's RPC protocol at the time). Callers can hit any member. Forwarding retries on a changed ring and marks forwarded requests to prevent loops.` },
    ])}
    ${c.diagram(`
            ring (2^32)            membership (gossip, piggybacked on pings)
        ┌──────── A ────────┐       A: alive  inc=4
       F                     B      B: alive  inc=2
       │   key "cell:8628…"  │      C: SUSPECT inc=7   ← A's ping timed out,
       E      ↓ owner = C    C         k=3 ping-reqs also failed
        └──────── D ────────┘       D,E,F: alive

 request for cell X ──▶ any node (say E) ──lookup(X)=C──▶ forward to C ──▶ handled
 if C is declared FAULTY: X's owner becomes next point clockwise (D) → D starts COLD
`, 'Ringpop = SWIM membership + consistent hash ring + forwarding (simplified).')}
    ${c.code(`// ringpop-go style (simplified)
func (s *Supply) HandleNearby(ctx context.Context, req *NearbyReq) (*NearbyResp, error) {
    key := cellKey(req.Lat, req.Lng)
    dest, err := s.rp.Lookup(key)
    if err != nil { return nil, err }
    if dest != s.rp.WhoAmI() && !isForwarded(ctx) {
        // Forward once; mark it so the receiver handles it even if its ring view differs.
        return s.forwarder.Forward(withForwardedMark(ctx), dest, req)
    }
    return s.index.Nearby(req), nil
}

// Listen for ring changes to start/stop owning cells.
s.rp.AddListener(func(ev events.Event) {
    if _, ok := ev.(events.RingChangedEvent); ok {
        s.reconcileOwnership() // compute gained/lost cells; warm gained, hand off lost
    }
})`, { lang: 'go', title: 'handle-or-forward with a ring-change listener' })}
    <h3>What Ringpop does <i>not</i> give you</h3>
    <ul>
      <li><b>Strong consistency of ownership.</b> Gossip converges in seconds; for a moment two nodes may both claim a key. Exactly-once actions need CAS/fencing elsewhere.</li>
      <li><b>State transfer.</b> When ownership changes, the new owner has nothing. The application must warm itself (handoff or rebuild from a stream).</li>
      <li><b>Load awareness.</b> The ring places keys by hash, not by load. A hot cell is still one node's problem; you need splittable keys or weights.</li>
      <li><b>Partition safety.</b> In a network partition, each side may decide the other is faulty and take over its keys (split brain at the ownership level).</li>
    </ul>
    ${c.callout('info', 'Where this went', `Uber's later architecture moved much of the hot-path state ownership into newer platforms (e.g. its dispatch rewrite and Go services), and <code>ringpop-go</code> was also used for membership/shard ownership in Cadence (Uber's workflow engine) history service. The pattern — gossip membership + hashing + forwarding + app-level handoff — is the durable lesson, whatever library implements it.`)}
    <h3>SWIM numbers worth knowing</h3>
    ${c.table(
      ['Parameter', 'Typical', 'Effect'],
      [
        ['Protocol period', '200 ms – 1 s', 'Detection speed vs background traffic (each node sends ~1 ping/period regardless of N)'],
        ['Ping timeout', '~ 2–3× p99 RTT', 'Too low → false suspicion on load spikes'],
        ['Indirect probes k', '3', 'Robust to one bad path; cost k extra msgs only on failure'],
        ['Suspicion timeout', 'Seconds; often scaled with log N', 'Must exceed worst healthy pause (GC, CPU throttling)'],
        ['Dissemination', 'O(log N) periods', '~ 10 periods for 1,000 nodes'],
      ]
    )}
  `;

  /* ------------------------------------------------------------------ */
  /* Geo-cell sharding & handoff                                         */
  /* ------------------------------------------------------------------ */
  S.geoShard = () => `
    <h2>Sharding stateful in-memory services by geo cell</h2>
    <p>The key for supply and dispatch is geography. Using Uber's <b>H3</b> hexagonal grid: pick an <b>ownership resolution</b> (the unit that is hashed to a node) coarser than the
    <b>index resolution</b> (the unit used inside the node for KNN). Illustrative choice: ownership at res 6 (~36 km² per cell), in-node index at res 9 (~0.1 km²).</p>
    ${c.table(
      ['Decision', 'Choice (illustrative)', 'Reasoning'],
      [
        ['Ownership unit', 'H3 res 6 cells; res 7 for the densest downtowns', 'Small enough to spread a mega-city over dozens of nodes; large enough that a 3 km search touches ≤ 3 owners'],
        ['Cells per node', '~200–2,000', 'Enough units for even hashing; each move is small'],
        ['Memory per driver', '~200–500 bytes (id, lat/lng, heading, speed, status, vehicle, ts)', '1M online drivers ≈ 0.5 GB total — memory is never the problem; CPU and hot spots are'],
        ['Query', 'k-ring around rider cell, fan out to owners of those cells, merge top-K', '1 owner for most queries, 2–3 near borders'],
        ['Replication', 'Optional: secondary owner (next on ring) receives pings too', 'Failover instantly warm at 2× ingest cost'],
      ]
    )}
    <h3>The handoff protocol (warm move of a cell)</h3>
    ${c.steps([
      { title: 'Join', html: 'New node N joins gossip in a <b>warming</b> state — it is a member but has weight 0 on the ring (or isn\'t on the ring yet).' },
      { title: 'Compute plan', html: 'Every node computes the future ring (with N). Cells moving to N are known: ~1/(n+1) of all cells.' },
      { title: 'Warm', html: 'N subscribes to the location stream for those cells and/or pulls a snapshot from the current owners. With 4 s pings, ~8 s of replay gives a complete picture.' },
      { title: 'Flip', html: 'N announces itself "ready" (incarnation bump). Rings converge within a few gossip periods. Old owners keep their copy and <b>forward</b> requests for moved cells for a grace period (e.g. 30 s).' },
      { title: 'Release', html: 'Old owners drop moved cells after the grace period. In-flight dispatch offers stay with the old owner until they resolve (or are migrated explicitly).' },
    ])}
    ${c.code(`func (s *Shard) onRingChanged(newRing Ring) {
    gained, lost := diff(s.owned, newRing.CellsOwnedBy(s.self))
    for _, cell := range gained {
        if !s.index.Warm(cell) {
            // Replay the last 10 s for this cell from the location topic (keyed by driver,
            // filtered by cell) or snapshot from previous owner.
            go s.warm(cell, newRing.PreviousOwner(cell))
            s.markServing(cell, ServeViaForward) // forward to old owner until warm
        } else {
            s.markServing(cell, ServeLocal)
        }
    }
    for _, cell := range lost {
        s.markServing(cell, ServeForwardTo(newRing.Owner(cell)))
        time.AfterFunc(30*time.Second, func() { s.index.Drop(cell) })
    }
}`, { lang: 'go', title: 'Ownership reconciliation with warm-up and grace period' })}
  `;

  /* ------------------------------------------------------------------ */
  /* Autoscaling                                                         */
  /* ------------------------------------------------------------------ */
  S.autoscale = () => `
    <h2>Autoscaling: signals, lag, and why NYE is scheduled, not reactive</h2>
    <h3>Choosing the signal</h3>
    ${c.table(
      ['Signal', 'Pros', 'Cons', 'Use for'],
      [
        ['CPU utilization', 'Built in; good for CPU-bound services', 'Lags; I/O-bound services saturate at low CPU; GC inflates it', 'CPU-heavy stateless services (pricing, ETA math)'],
        ['In-flight requests / concurrency per pod', 'Directly tracks Little\'s law; reacts before latency', 'Needs custom metrics adapter', 'Most RPC services'],
        ['RPS per pod', 'Simple, predictable', 'Ignores request cost changes (a new heavy endpoint)', 'Uniform endpoints'],
        ['Queue depth / consumer lag', 'Right signal for async workers', 'Must scale on lag <i>growth rate</i> too', 'Kafka consumers (KEDA)'],
        ['Schedule / forecast', 'Ahead of the ramp', 'Needs good forecasts; wastes if wrong', 'Known peaks: Friday night, NYE, concerts, airport waves'],
      ]
    )}
    <h3>Where the minutes go</h3>
    ${c.table(
      ['Step', 'Typical time'],
      [
        ['Metric scrape + aggregation (Prometheus/custom metrics API)', '15–30 s'],
        ['HPA sync period', '15 s (default)'],
        ['Scale-up stabilization / policies', '0–60 s depending on config'],
        ['Scheduling onto existing nodes', '1–5 s'],
        ['New node provisioning (cluster autoscaler) if no room', '60–180 s'],
        ['Image pull (cached vs not)', '0–60 s'],
        ['App start + warm-up (JIT, caches, conn pools) + readiness', '10–90 s'],
        ['<b>Total</b>', '<b>~1–5 minutes</b>'],
      ]
    )}
    <p>A ramp of 4× in 15 minutes is +20% per minute. With a 3-minute lag you are ~60% short at the steepest point unless you carry headroom. That's why the target utilization for latency-critical services is ~50–60%, not 80%, and why known peaks are pre-scaled.</p>
    ${c.code(`apiVersion: autoscaling/v2
kind: HorizontalPodAutoscaler
metadata: { name: rider-api }
spec:
  scaleTargetRef: { apiVersion: apps/v1, kind: Deployment, name: rider-api }
  minReplicas: 120            # floor raised by a scheduled job before known peaks
  maxReplicas: 1200
  metrics:
  - type: Pods
    pods:
      metric: { name: inflight_requests }
      target: { type: AverageValue, averageValue: "60" }   # from Little's law, see below
  - type: Resource
    resource: { name: cpu, target: { type: Utilization, averageUtilization: 60 } }
  behavior:
    scaleUp:
      stabilizationWindowSeconds: 0
      policies:
      - { type: Percent, value: 100, periodSeconds: 30 }   # can double every 30 s
      - { type: Pods, value: 50, periodSeconds: 30 }
      selectPolicy: Max
    scaleDown:
      stabilizationWindowSeconds: 600                      # scale down slowly (10 min)
      policies:
      - { type: Percent, value: 10, periodSeconds: 60 }`, { lang: 'yaml', title: 'HPA on in-flight requests, fast up / slow down' })}
    ${c.code(`# Runs at 18:00 local on Dec 31 for each city cluster: raise floors to the forecast.
for city in forecasts:
    peak_rps = forecasts[city].p95_peak_rps * 1.25          # 25% safety margin
    pods = ceil(peak_rps / RPS_PER_POD_AT_60PCT)
    patch_hpa(city.cluster, "rider-api", min_replicas=max(current_min(city), pods))
    pre_split_hot_cells(city, threshold_drivers_per_cell=1500)   # stateful tier
    scale_kafka_consumers(city, lag_budget_s=5)`, { lang: 'python', title: 'Predictive/scheduled scaling for New Year\'s Eve' })}
    ${c.callout('warn', 'Stateful tiers don\'t autoscale on a ramp', `Every node added to the supply ring moves cells; every move is a warm-up. During a ramp you want <b>zero</b> topology changes. Size the stateful tiers for the forecast peak beforehand, and freeze membership changes (no deploys, no scale-down) through the peak.`)}
  `;

  /* ------------------------------------------------------------------ */
  /* Concurrency & Little's law                                          */
  /* ------------------------------------------------------------------ */
  S.little = () => `
    <h2>Capacity per node: Little's law, thread pools vs async</h2>
    <p><b>Little's law</b>: <code>L = λ × W</code> — average concurrency (requests in the system) = arrival rate × average time in system. It holds for any stable system, regardless of distribution, and it is the
    single most useful formula for sizing pods, pools and timeouts.</p>
    ${c.table(
      ['Example', 'λ', 'W', 'L = λW', 'Consequence'],
      [
        ['Rider API pod', '1,000 req/s', '40 ms', '40 in flight', '40 goroutines easily; 40 threads fine; DB pool needs ≥ (fraction that hits DB × L)'],
        ['Same pod when a dependency slows to 400 ms', '1,000 req/s', '400 ms', '400 in flight', 'A 200-thread pool is now exhausted → queueing → W grows further → collapse'],
        ['DB connection pool', '600 queries/s', '5 ms', '3 connections busy', 'Pool of 10 is plenty; a pool of 200 × 300 pods = 60K connections is a DB outage'],
        ['Push gateway', '5M sockets', 'hours', '5M concurrent', 'Concurrency is the capacity dimension: ~100K–1M sockets/node (memory per socket ~10–50 KB, estimate)'],
      ]
    )}
    <h3>CPU-bound capacity of a pod</h3>
    <p>If a request costs <code>s</code> CPU-ms and the pod has <code>C</code> cores, max throughput is <code>C × 1000 / s</code>. 4 cores × 1000 / 2.5 ms = <b>1,600 req/s at 100% CPU</b>.
    Queueing theory (M/M/c-ish) says latency is flat until ~60–70% and then rises steeply; at ρ = 0.9 waiting time is ~9× service time for a single server. So the <b>planning number</b> is ~60% → ~960 req/s per pod.</p>
    <h3>Thread-per-request vs async</h3>
    ${c.table(
      ['', 'Thread-per-request pools (classic Java/Tomcat)', 'Async / event loop / goroutines / virtual threads'],
      [
        ['Concurrency cost', '~0.5–1 MB stack per thread; context-switch overhead above a few thousand threads', '100K+ concurrent tasks cheaply'],
        ['Backpressure', 'Natural: pool full → reject or queue', 'None by default — unbounded concurrency hides overload until memory or the DB dies'],
        ['Sizing', 'Must size for L under a <i>slow</i> dependency, not the normal case', 'Must add explicit limits (semaphores, adaptive limiters)'],
        ['Failure mode', 'Pool exhaustion → everything queues behind one slow dependency (fix: bulkheads per dependency)', 'Node.js: one CPU-heavy handler stalls the whole loop (the old Node.js dispatch stack had to care about this)'],
      ]
    )}
    ${c.callout('key', 'Whatever the model, bound concurrency explicitly', `Put a limit at each boundary: max in-flight per pod (reject with 503 + Retry-After above it), max pool per dependency (bulkheads), max queue length.
      Better: <b>adaptive concurrency</b> (Netflix's concurrency-limits / Envoy's adaptive concurrency filter) that finds the limit by watching latency — a TCP-Vegas-like gradient: if latency rises above the no-load baseline, shrink the limit.`)}
  `;

  /* ------------------------------------------------------------------ */
  /* Backpressure, timeouts, retries                                     */
  /* ------------------------------------------------------------------ */
  S.resilience = () => `
    <h2>Backpressure, timeouts, deadline propagation and retry budgets</h2>
    <h3>Timeouts must shrink as you go down the stack</h3>
    <p>If the edge gives up at 2 s but the trip service waits 5 s on the DB, the DB keeps working for requests nobody is waiting for — <b>wasted work during overload is what turns slowness into collapse</b>.
    gRPC propagates deadlines natively (<code>grpc-timeout</code> header); each hop should pass <code>ctx</code> and subtract its own budget.</p>
    ${c.code(`func (s *Matcher) Match(ctx context.Context, req *MatchReq) (*MatchResp, error) {
    // Respect the caller's deadline and reserve 20 ms for our own work after the call.
    dl, ok := ctx.Deadline()
    if ok && time.Until(dl) < 30*time.Millisecond {
        return nil, status.Error(codes.DeadlineExceeded, "insufficient budget") // shed early
    }
    sctx, cancel := context.WithTimeout(ctx, minDur(time.Until(dl)-20*time.Millisecond, 150*time.Millisecond))
    defer cancel()
    cands, err := s.supply.Nearby(sctx, &NearbyReq{Cell: req.Cell, K: 20}) // deadline propagates over gRPC
    if err != nil { return nil, err }
    return s.rank(ctx, req, cands), nil
}`, { lang: 'go', title: 'Deadline propagation + early shedding' })}
    <h3>Retry amplification is exponential in depth</h3>
    <p>Each layer that retries up to <code>r</code> extra times multiplies worst-case load by <code>(1+r)</code>. Five layers with 2 retries each: <code>3⁵ = 243×</code> on the bottom service for a request that keeps failing.
    Even a modest timeout-triggered retry policy at 3 layers turns a dependency at 100% capacity into one receiving 3–27× — it can never recover.</p>
    ${c.table(
      ['Policy', 'Rule'],
      [
        ['Where', 'Retry at one layer only (usually the closest caller of the flaky thing, or the edge). Others: <code>retries: 0</code>.'],
        ['What', 'Only idempotent methods or requests with an idempotency key (e.g. <code>POST /trips</code> with <code>Idempotency-Key</code>).'],
        ['When', 'On connection errors, 503/UNAVAILABLE, and RESOURCE_EXHAUSTED with Retry-After. <b>Not</b> on DEADLINE_EXCEEDED deep in the stack.'],
        ['How much', 'Retry budget: retries ≤ 10–20% of requests in a 10 s window (Finagle\'s RetryBudget; Envoy <code>retry_budget.budget_percent</code>). Hedged requests only for reads, after p95.'],
        ['Backoff', 'Exponential with full jitter: sleep = rand(0, min(cap, base × 2^attempt)).'],
        ['Circuit breaker', 'Open after error rate > X% over N requests; half-open probes; fail fast while open.'],
      ]
    )}
    ${c.code(`retry_policy:
  retry_on: "connect-failure,refused-stream,unavailable,resource-exhausted"
  num_retries: 2
  per_try_timeout: 0.15s
  retry_back_off: { base_interval: 0.025s, max_interval: 0.25s }
  retry_budget:
    budget_percent: { value: 20.0 }      # retries ≤ 20% of active requests
    min_retry_concurrency: 3
  retry_host_predicate:
  - name: envoy.retry_host_predicates.previous_hosts   # retry on a DIFFERENT host
  host_selection_retry_max_attempts: 3`, { lang: 'yaml', title: 'Envoy route retry policy with a budget' })}
    <h3>Load shedding priorities</h3>
    <p>When concurrency limits trip, shed the <b>least valuable</b> work first. Illustrative priority classes for a ride-hailing edge:</p>
    ${c.table(
      ['Tier', 'Examples', 'Behaviour under overload'],
      [
        ['P0 — never shed', 'In-trip state updates, trip completion, payment auth, safety/SOS', 'Reserved capacity; separate pools'],
        ['P1 — core funnel', 'Request ride, accept offer, driver pings', 'Shed last; degrade (coarser ETAs) first'],
        ['P2 — browsing', 'Fare quotes, nearby cars on map', 'Serve cached / coarser, rate-limit refreshes'],
        ['P3 — deferrable', 'Trip history, receipts, promos, analytics beacons', 'Reject with Retry-After; client retries later'],
      ]
    )}
  `;

  /* ------------------------------------------------------------------ */
  /* Mesh & gRPC                                                         */
  /* ------------------------------------------------------------------ */
  S.grpc = () => `
    <h2>Service mesh and the gRPC load-balancing trap</h2>
    <p>gRPC runs on HTTP/2: one TCP connection carries thousands of concurrent streams, and clients keep that connection for hours. A Kubernetes <code>ClusterIP</code> Service is balanced by kube-proxy (iptables/IPVS) <b>per connection</b>.
    So each client pod picks a backend once, and every request from it goes there. Scale from 10 to 30 backends and the 20 new ones receive <b>nothing</b> until clients reconnect.</p>
    ${c.diagram(`
   client pods (50)        kube-proxy (L4, per connection)       server pods
   ┌────────┐  1 long-lived HTTP/2 conn each   ┌──────┐
   │ c1..c50│ ───────────────────────────────▶ │ s1   │ 17 conns  ███████████ 95% CPU
   └────────┘                                   │ s2   │ 16 conns  ██████████  91%
                                                │ s3   │ 17 conns  ███████████ 95%
            HPA adds s4..s10 ─────────────────▶ │ s4-10│  0 conns  ·            2%   ← "scaled", no relief
`, 'L4 balancing + long-lived HTTP/2 connections = new pods idle, old pods melting.')}
    ${c.table(
      ['Fix', 'How', 'Trade-off'],
      [
        ['L7 proxy per request', 'Envoy sidecar / mesh balances each stream (P2C/least-request)', 'Extra hop (~0.2–1 ms), sidecar CPU/memory per pod'],
        ['Client-side LB (proxyless)', 'gRPC <code>round_robin</code> or xDS-driven <code>least_request</code>; resolve headless Service to all pod IPs', 'Every language client must be configured; DNS TTL caching'],
        ['Server MaxConnectionAge', 'Server sends GOAWAY after e.g. 5 min (+ jitter); clients reconnect and re-balance', 'Small reconnect cost; bounds imbalance duration'],
        ['Subsetting', 'Each client connects to a deterministic subset of k backends (k≈20–50)', 'Needed at large N: 1,000 clients × 1,000 servers = 1M connections otherwise'],
      ]
    )}
    ${c.code(`// Server: recycle connections so new pods get traffic within minutes.
srv := grpc.NewServer(
    grpc.KeepaliveParams(keepalive.ServerParameters{
        MaxConnectionAge:      5 * time.Minute,   // jittered ±10% by grpc-go
        MaxConnectionAgeGrace: 30 * time.Second,  // let in-flight streams finish
        Time:                  30 * time.Second,  // ping idle clients
        Timeout:               10 * time.Second,
    }),
)

// Client: resolve all endpoints (headless service) and balance per call.
conn, err := grpc.Dial(
    "dns:///supply.default.svc.cluster.local:9090",
    grpc.WithDefaultServiceConfig(\`{"loadBalancingConfig":[{"round_robin":{}}]}\`),
    grpc.WithTransportCredentials(creds),
)`, { lang: 'go', title: 'gRPC: MaxConnectionAge on the server, per-call balancing on the client' })}
    <h3>Sidecar mesh at Uber scale (the cost side)</h3>
    <p>A sidecar per pod costs CPU and memory on every pod (order of 0.1–0.5 vCPU and 50–200 MB under load, estimate) and adds latency per hop. With thousands of services and hundreds of thousands of pods,
    that's a real line item, which is why large companies (Uber included, publicly) invest in shared RPC libraries and proxyless/xDS-aware clients for the hottest paths, while keeping the control plane (service discovery, routing rules, outlier config) centralized.
    Uber's RPC stack evolved from TChannel to gRPC/Protobuf-based tooling (YARPC is Uber's open-source RPC framework supporting multiple transports).</p>
  `;

  /* ------------------------------------------------------------------ */
  /* Deployments                                                         */
  /* ------------------------------------------------------------------ */
  S.deploy = () => `
    <h2>Deployments: blue/green, canary, per-city and per-cell rollouts</h2>
    <p>Most large outages are caused by changes. At thousands of deploys a day, the deployment system is a reliability system. Uber has written publicly about its deployment platforms
    (uDeploy, and later <i>Up</i> for multi-cloud/multi-zone placement); the principles below are general.</p>
    ${c.table(
      ['Strategy', 'Mechanics', 'Rollback', 'Cost', 'Good for'],
      [
        ['Rolling', 'Replace pods in batches (maxSurge/maxUnavailable)', 'Roll forward/back in batches (minutes)', 'Low', 'Default for stateless'],
        ['Blue/green', 'Full parallel fleet; switch LB weight 0→100', 'Instant (switch back)', '2× capacity during deploy', 'Risky schema-free changes, edge proxies'],
        ['Canary', '1% → 5% → 25% → 100% with automated analysis at each step', 'Stop + revert canary', 'Low', 'Everything; catches what tests miss'],
        ['Per-zone / per-city / per-cell', 'Deploy one failure domain at a time; bake time between', 'Only that domain affected', 'Slower rollouts (hours)', 'Stateful services, config changes, dispatch logic'],
      ]
    )}
    <h3>Making canaries actually catch things</h3>
    <ul>
      <li><b>Compare canary vs baseline</b> pods at the same time (not vs yesterday): error rate, p99, CPU, GC, business metrics (match rate, trip completion).</li>
      <li><b>Enough traffic for significance</b>: at 0.1% error rate, detecting a doubling needs ~tens of thousands of requests on the canary. A 1% canary of a 100 req/s service needs too long → canary by <i>city</i> instead, with real volume.</li>
      <li><b>Low-risk cities first</b>: small markets with off-peak timing; never start in the largest city at its peak.</li>
      <li><b>Bake time</b> covers slow failures: memory leaks, cache TTL expiries, daily batch jobs, timezone midnight.</li>
      <li><b>Config is code</b>: dynamic config (surge parameters, feature flags) rolls out with the same staged mechanism. Many famous outages were config pushes to 100% at once.</li>
    </ul>
    ${c.code(`stages:
  - name: canary-pod
    selector: { zone: us-east-1a, pods: 1 }
    bake: 10m
    gates: [error_rate_delta < 0.1pp, p99_ratio < 1.15, crashloops == 0]
  - name: small-cities
    selector: { cells: [cell-latam-07, cell-apac-12] }   # low-traffic, off-peak now
    bake: 30m
    gates: [match_rate_delta > -0.5pp, trip_complete_rate_delta > -0.2pp]
  - name: one-region
    selector: { region: us-west }
    bake: 1h
  - name: global
    selector: { all: true }
    batch: 20%
    bake_between_batches: 15m
auto_rollback: true
freeze_windows: ["2024-12-31T12:00Z/2025-01-01T12:00Z"]   # NYE`, { lang: 'yaml', title: 'Illustrative staged rollout spec for a dispatch service' })}
  `;

  /* ------------------------------------------------------------------ */
  /* Node sizing & GC                                                    */
  /* ------------------------------------------------------------------ */
  S.sizing = () => `
    <h2>Node sizing, GC pauses and CPU throttling</h2>
    <h3>Many small pods or few big ones?</h3>
    ${c.table(
      ['', 'Small pods (1–2 vCPU)', 'Large pods (8–16 vCPU)'],
      [
        ['Blast radius per crash', 'Tiny', 'Larger'],
        ['Per-pod overhead (sidecar, runtime, caches, connections)', 'Paid many times', 'Amortized'],
        ['Connection count to DBs / brokers', 'High (pods × pool)', 'Lower'],
        ['Stateful shards', 'More owners, finer balancing, more gossip members', 'Fewer, hotter owners; longer handoffs'],
        ['GC', 'Smaller heaps → shorter pauses', 'Bigger heaps → need concurrent GC (ZGC/Go) and GOMEMLIMIT'],
        ['Bin packing', 'Easy', 'Fragmentation'],
      ]
    )}
    <p>A reasonable default for stateless Go/Java RPC services is 2–4 vCPU per pod; stateful in-memory shards often go bigger (8–16 vCPU, 16–64 GB) to reduce membership churn and cross-node fan-out.</p>
    <h3>GC pauses</h3>
    <ul>
      <li><b>Go</b>: concurrent mark-sweep; stop-the-world phases are usually sub-millisecond, but <b>GC assist</b> steals CPU from goroutines under allocation pressure, which shows up as latency. Tune with <code>GOGC</code> (heap growth target) and <code>GOMEMLIMIT</code> (soft limit, Go 1.19+). Uber published a write-up on semi-automated large-scale Go GC tuning that reported saving tens of thousands of cores across services.</li>
      <li><b>Java</b>: G1 with <code>-XX:MaxGCPauseMillis=50</code> is a sane default; ZGC/Shenandoah give sub-10 ms pauses for large heaps at some throughput cost. Full GCs of multi-second length are what kill gossip and LB health.</li>
      <li><b>Node.js</b>: single thread; a 200 ms GC or a CPU-heavy JSON parse blocks every request and every gossip ack on that process.</li>
    </ul>
    <h3>CPU limits and CFS throttling — the invisible p99</h3>
    <p>A container with <code>limits.cpu: 4</code> gets 400 ms of CPU per 100 ms CFS period across all its threads. A Go process that sees 64 host cores runs 64 threads (<code>GOMAXPROCS=64</code>) and burns the quota in ~6 ms,
    then is <b>throttled for 94 ms</b>. Average CPU looks like 40%; p99 latency has +90 ms steps; gossip acks are late; the node gets suspected. Fixes: set <code>GOMAXPROCS</code> to the quota (Uber's open-source <code>go.uber.org/automaxprocs</code> does this at start-up),
    or drop CPU limits for latency-critical pods and rely on requests for scheduling, and alert on <code>container_cpu_cfs_throttled_periods_total</code>.</p>
    ${c.code(`import _ "go.uber.org/automaxprocs" // sets GOMAXPROCS from the cgroup CPU quota

func main() {
    // GOMEMLIMIT via env (7GiB for an 8GiB container) + GOGC=100 default;
    // raise GOGC for services with small live heaps and high allocation rates.
    debug.SetGCPercent(envInt("GOGC", 100))
    ...
}`, { lang: 'go', title: 'Go in containers: match the runtime to the quota' })}
  `;

  /* ------------------------------------------------------------------ */
  /* Scenarios                                                           */
  /* ------------------------------------------------------------------ */
  S.scenarios = () => `
    <h2>When it breaks: application-tier incident scenarios</h2>
    ${c.scenario({
      title: 'gRPC long-lived connections: one pod gets all the traffic after scale-up',
      severity: 'high',
      context: 'Friday 18:00. The ETA service (gRPC) is scaled from 20 to 60 pods by the HPA. Latency doesn\'t improve; 20 pods are at 95% CPU and 40 pods are at 2%. A few minutes later, a rolling restart of the caller makes one new pod receive a disproportionate share and fall over.',
      symptoms: ['HPA shows 60 replicas, but per-pod RPS histogram is bimodal (20 hot, 40 ~0)', 'p99 unchanged after scale-up', 'kube-proxy/IPVS connection counts per backend uneven', 'After caller restarts, the first-ready backend pods get most connections (they were the only ones ready when clients reconnected)'],
      rootCause: 'ClusterIP Service balances TCP connections (L4). gRPC clients hold one HTTP/2 connection per target for hours and multiplex all calls on it. New pods only get connections from new clients.',
      impact: 'Scaling does nothing; on caller restarts the imbalance can be worse than before (connection herding onto the first-ready pods). ETA timeouts → fallback ETAs → wrong fares/pickup estimates.',
      solutions: [
        { name: 'Per-request L7 balancing', how: 'Route through Envoy sidecars/mesh with <code>LEAST_REQUEST</code> (P2C) so each RPC is balanced independently.', pros: ['Immediate effect on new pods', 'Outlier detection for free'], cons: ['Sidecar CPU + ~0.5 ms/hop'], when: 'You already run a mesh, or the service is critical enough to pay for it.' },
        { name: 'Client-side LB + headless service', how: 'Resolve all pod IPs (headless Service / xDS) and use gRPC <code>round_robin</code> / <code>least_request</code> in the client.', code: { code: `grpc.Dial("dns:///eta-headless:9090",\n  grpc.WithDefaultServiceConfig(\`{"loadBalancingConfig":[{"round_robin":{}}]}\`))`, lang: 'go' }, pros: ['No extra hop'], cons: ['DNS caching delays discovery (30 s+)', 'Every client language must be configured'], when: 'Proxyless meshes, latency-critical hot paths.' },
        { name: 'MaxConnectionAge on servers', how: 'Servers GOAWAY connections every ~5 min (jittered) so clients re-resolve and redistribute.', pros: ['One server-side change, works with any client'], cons: ['Imbalance persists up to the max age'], when: 'Always, as a safety net in addition to the above.' },
      ],
      takeaway: 'Know what unit your load balancer balances. With multiplexed protocols, L4 balancing is balancing connections, not load.',
    })}
    ${c.scenario({
      title: 'Retry storm amplifies an outage 3× per layer',
      severity: 'critical',
      context: 'The payments-profile service (called by pricing → by rider-API → by edge) slows from 30 ms to 400 ms after a bad index change. Each layer has "3 attempts on timeout".',
      symptoms: ['payments-profile RPS jumps from 20K to 180K+ in 2 minutes', 'Error rate at the edge 60%; CPU at 100% everywhere along the path', 'After reverting the index the service still doesn\'t recover', 'Retry counters dwarf first-attempt counters'],
      rootCause: 'Retries at every layer multiply: 3 × 3 × 3 = 27× for requests that keep failing. Timeouts at upper layers were longer than lower layers, so upper layers retried while lower layers were still working on the original (wasted work). The system is in a metastable failure: the retry load alone keeps it overloaded.',
      impact: 'A 10× latency regression on a non-critical dependency becomes a full outage of quoting and requesting rides for ~20 minutes.',
      solutions: [
        { name: 'Retry budgets + single-layer retries', how: 'Only the edge (or the immediate caller) retries; others set retries=0. Budget retries to ≤ 10–20% of traffic.', code: { code: `retry_budget:\n  budget_percent: { value: 10.0 }\n  min_retry_concurrency: 3`, lang: 'yaml', title: 'Envoy' }, pros: ['Bounded amplification (≤1.1–1.2×)'], cons: ['Some transient failures surface to users'], when: 'Always.' },
        { name: 'Deadline propagation + circuit breakers', how: 'Pass gRPC deadlines; shed requests whose remaining budget is too small; open a breaker when error rate > 50% and serve a fallback (e.g., skip profile-based discount).', pros: ['Stops wasted work', 'Gives the dependency room to recover'], cons: ['Fallback logic to build and test'], when: 'Non-critical dependencies on the critical path.' },
        { name: 'Break the metastable state', how: 'Shed load at the edge (drop P2/P3 first), temporarily cap concurrency to the dependency, then ramp back up.', pros: ['Recovers in minutes'], cons: ['Manual playbook unless automated'], when: 'Incident in progress.' },
      ],
      takeaway: 'Retries are load. Without a budget, the retry policy is the outage amplifier — exponentially in the depth of the call graph.',
    })}
    ${c.scenario({
      title: 'Node joins the ring → in-memory supply index cold → matches fail',
      severity: 'high',
      context: 'An operator scales the supply tier from 40 to 48 nodes at 19:00 Friday. The ring rebalances in ~2 s.',
      symptoms: ['Spike of "no drivers nearby" for ~1/6 of cells for 4–8 s', 'Matching success rate dips from 97% to 89% in the affected cities', 'Forwarded request rate jumps (nodes disagree for a few gossip rounds)', 'New nodes report 0 drivers for their cells initially'],
      rootCause: 'Consistent hashing moved ~8/48 of cells to new owners, which start with an empty index and fill only as drivers ping (every 4 s). Ownership moved before state.',
      impact: 'Riders in moved cells see no cars or inflated ETAs; some request flows time out; drivers idle. Every scale event and every deploy repeats this.',
      solutions: [
        { name: 'Warm-before-own handoff', how: 'Join with weight 0, replay last ~10 s of the location topic for the cells you\'ll own (or snapshot from the previous owner), then announce ready. Old owner forwards for a grace period.', pros: ['Zero cold window'], cons: ['Handoff protocol complexity'], when: 'Stateful tiers on the hot path.' },
        { name: 'Secondary replicas', how: 'Next node on the ring also ingests pings for each cell (2× write cost); on change, promote the warm secondary.', pros: ['Also covers crashes'], cons: ['2× ingest CPU and memory'], when: 'When crash recovery time matters as much as scaling.' },
        { name: 'Never rebalance on the ramp', how: 'Pre-scale stateful tiers before peaks; freeze membership changes during peaks.', pros: ['Simple'], cons: ['Over-provisioning'], when: 'Always, as policy.' },
      ],
      takeaway: 'Consistent hashing minimizes how much moves; it does nothing about the fact that what moved is cold.',
    })}
    ${c.scenario({
      title: 'Autoscaler too slow for the New Year\'s Eve spike',
      severity: 'critical',
      context: 'In a large city, requests go from 1× to 4.5× normal between 23:45 and 00:10. HPA on CPU at 70%, scale-up policy +4 pods / 60 s, cluster autoscaler adds nodes on demand.',
      symptoms: ['CPU at 100% for 12 minutes while replicas climb slowly', 'Pending pods waiting for nodes (cluster autoscaler adding nodes in ~2–3 min batches)', 'New pods take 60 s to pass readiness (JIT warm-up, cache fill)', 'p99 > 5 s, error rate 15% during the busiest 15 minutes of the year'],
      rootCause: 'Reactive scaling chain lag (metrics → HPA → scheduling → node provisioning → warm-up) of 3–5 minutes, with a conservative scale-up rate, against a predictable ramp. CPU target 70% leaves too little headroom for the lag.',
      impact: 'Lost trips at the highest-value moment of the year; surge pricing spikes further; driver earnings and rider trust hit.',
      solutions: [
        { name: 'Scheduled pre-scaling', how: 'Raise <code>minReplicas</code> and node pools hours before from a per-city forecast (last year × growth × 1.25), pre-split hot cells.', pros: ['No lag at all'], cons: ['Cost for a few hours'], when: 'Any known peak (NYE, concerts, sports, airports).' },
        { name: 'Faster, better signals', how: 'Scale on in-flight requests; scale-up policy 100%/30 s; overprovisioning "pause pods" so nodes exist before pods need them.', pros: ['Handles unexpected peaks better'], cons: ['Idle capacity cost'], when: 'Residual unpredictability.' },
        { name: 'Graceful degradation', how: 'Pre-agreed shed order: analytics/history first, quotes served from cache, never trip state/payments.', pros: ['Protects the core funnel'], cons: ['Degraded UX'], when: 'Last line of defence.' },
      ],
      takeaway: 'Autoscaling is for the unpredictable residual. Predictable peaks are a capacity-planning problem, solved before the peak.',
    })}
    ${c.scenario({
      title: 'GC pause causes gossip to mark a node dead → the ring flaps',
      severity: 'high',
      context: 'A supply node (JVM, 48 GB heap, CMS/old G1 settings) hits a 2.8 s full GC. Suspicion timeout is 2 s.',
      symptoms: ['Node marked SUSPECT then FAULTY; its cells move to neighbours (cold)', 'Node resumes, refutes with higher incarnation, cells move back (cold again)', 'Pattern repeats every few minutes under allocation pressure', 'Forwarding loops and "unknown owner" errors during each flip'],
      rootCause: 'Failure-detection timeout shorter than the worst healthy pause; rebalancing triggered immediately on FAULTY; no hold-down. Each flip creates two cold windows.',
      impact: 'Matching degradation in the affected cells several times per hour; neighbours overloaded by sudden extra cells, sometimes causing cascading suspicion.',
      solutions: [
        { name: 'Fix the pause', how: 'Move to G1 with pause target / ZGC, smaller heaps per process, or Go with GOMEMLIMIT; remove CPU throttling (automaxprocs / no CPU limits).', pros: ['Removes the root cause'], cons: ['Migration effort'], when: 'Always first.' },
        { name: 'Tune detection vs action', how: 'Suspicion timeout > p99.99 healthy pause (measured); hold-down timer before moving cells; dampening (exponential back-off for nodes that flap).', code: { code: `suspicionTimeout: 5s      # > measured p99.99 pause (2.8s) + margin\nrebalanceHoldDown: 10s    # FAULTY must persist before cells move\nflapPenalty: exp-backoff  # flapping node rejoins with weight 0 for 60s`, lang: 'yaml' }, pros: ['Stops flapping'], cons: ['Slower reaction to real failures (seconds)'], when: 'Stateful rings.' },
        { name: 'Warm secondaries', how: 'Secondary owners already hold the cells, so a move is not cold.', pros: ['Real failures cheap too'], cons: ['2× ingest'], when: 'Critical cells.' },
      ],
      takeaway: 'Failure detectors trade speed for false positives. In a stateful system, a false positive costs as much as a real failure — twice.',
    })}
    ${c.scenario({
      title: 'CFS throttling: average CPU 40%, p99 +100 ms',
      severity: 'medium',
      context: 'A Go service with <code>limits.cpu: 2</code> on 96-core hosts. Dashboards show 40% average CPU, yet p99 latency has periodic 80–100 ms steps and gossip acks are late.',
      symptoms: ['<code>container_cpu_cfs_throttled_periods_total</code> increasing on most pods', 'GOMAXPROCS=96 inside a 2-CPU container', 'Latency spikes correlate with GC cycles (GC workers burn quota)'],
      rootCause: 'The runtime runs 96 OS threads; together they exhaust the 200 ms-per-100 ms quota early in each period and the cgroup is throttled for the remainder.',
      impact: 'Tail latency, false failure suspicion, and over-provisioning ("CPU looks fine, add more pods").',
      solutions: [
        { name: 'Match runtime to quota', how: 'Import <code>go.uber.org/automaxprocs</code> (or set GOMAXPROCS); for JVM use container-aware ergonomics and cap GC threads.', pros: ['One-line fix'], cons: [], when: 'Every containerized Go service.' },
        { name: 'Drop CPU limits for latency-critical pods', how: 'Keep CPU <i>requests</i> for scheduling; remove limits; protect neighbours via node-level isolation.', pros: ['No throttling'], cons: ['Noisy-neighbour risk'], when: 'Hot-path services on dedicated node pools.' },
      ],
      takeaway: 'Average CPU hides throttling. Alert on throttled periods, not just utilization.',
    })}
  `;

  /* ------------------------------------------------------------------ */
  /* LIVE LAB 1 — Load balancer simulator                                */
  /* ------------------------------------------------------------------ */
  S.lab1 = () => `
    <h2>LIVE LAB — Load balancer simulator: algorithms, slow nodes, failures, retries</h2>
    <p>A discrete-event simulation of one L7 balancer in front of N backends. Each backend has <b>4 workers</b> and a mean service time of <b>20 ms</b> (exponential),
    so ~200 req/s capacity per node. Clients use a <b>250 ms per-try timeout</b>. Things to try, in order:</p>
    <ol>
      <li>Round robin at 60% load → make node 0 <b>slow</b> (×6). Watch p99 explode though only 1/N of capacity is affected. Switch to <b>P2C</b>, then <b>EWMA</b>.</li>
      <li><b>Kill</b> node 1 in <i>fail-fast</i> mode with <b>least-connections</b>: the dead node has zero in-flight, so it attracts traffic (the black-hole effect). Turn on <b>outlier ejection</b>.</li>
      <li>Switch the failure to <i>black-hole</i> (hangs): every request to it waits the full timeout. Compare with/without ejection.</li>
      <li><b>Metastable failure:</b> P2C at ~1,000 req/s (83%), retries <b>on</b>, no budget. Press <b>Spike</b>. When the spike ends, the system <i>stays</i> broken: timeouts trigger retries, retries keep offered load above capacity. Reset, enable the <b>budget</b> and <b>server load shedding</b>, spike again: it recovers within seconds.</li>
      <li><b>Consistent hash</b> with Zipf keys: perfect affinity, poor balance — at 700 req/s one node is already near 80%; push to ~900 (75% average) and the owner of the hottest keys saturates while others idle.</li>
    </ol>
    ${c.lab(
      'Load balancer simulator',
      'Animated dots are sampled attempts (orange = retry). Bars: worker utilization (fill) and queue length (right strip). Grey = ejected/removed, red = dead.',
      `<div class="controls">
         <label>Algorithm <select id="as-alg">
           <option value="rr">Round robin</option><option value="lc">Least outstanding</option>
           <option value="p2c" selected>Power of two choices</option><option value="ewma">P2C + peak-EWMA</option>
           <option value="chash">Consistent hash (Zipf keys)</option></select></label>
         <label>Offered load <input type="range" id="as-rate" min="100" max="2000" step="20" value="700"> <b class="control-val mono" id="as-ratev"></b></label>
         <label>Nodes <input type="range" id="as-nn" min="3" max="10" value="6"> <b class="control-val mono" id="as-nnv"></b></label>
       </div>
       <div class="as-grid">
         <label><input type="checkbox" id="as-eject"> Outlier ejection (5 consecutive errors or 4× median latency)</label>
         <label><input type="checkbox" id="as-retry"> Retries (up to 2, on error/timeout)</label>
         <label><input type="checkbox" id="as-budget"> Retry budget (≤10% of requests)</label>
         <label><input type="checkbox" id="as-dl"> Server load shedding (reject if queue wait &gt; remaining deadline; drop expired work)</label>
         <label>Failure mode <select id="as-fmode"><option value="ff">fail-fast (503)</option><option value="bh">black-hole (hang)</option></select></label>
       </div>
       <div class="row">
         <button class="btn btn-sm" id="as-slow">Make node 0 slow (×6)</button>
         <button class="btn btn-sm btn-danger" id="as-kill">Kill node 1</button>
         <button class="btn btn-sm btn-danger" id="as-spike">Traffic spike ×1.6 for 5 s</button>
         <button class="btn btn-sm btn-ghost" id="as-reset">Reset</button>
         <button class="btn btn-sm btn-ghost" id="as-pause">Pause</button>
       </div>
       <canvas class="as-anim" id="as-canvas"></canvas>
       ${c.stats([
         { label: 'User-visible p99 (incl. retries)', value: '–', id: 'as-p99' },
         { label: 'User error rate', value: '–', id: 'as-err' },
         { label: 'Attempts per request (amplification)', value: '–', id: 'as-amp' },
         { label: 'Utilization (offered / capacity)', value: '–', id: 'as-rho' },
         { label: 'Wasted work (served after client gave up)', value: '–', id: 'as-waste' },
       ])}
       <div class="grid-2">
         <canvas class="as-chart" id="as-c1"></canvas>
         <canvas class="as-chart" id="as-c2"></canvas>
       </div>
       <div id="as-log" style="max-height:140px"></div>`
    )}
    ${c.callout('info', 'Model details (so you can trust what you see)', `Arrivals are Poisson. Active health checks remove a dead node after <b>10 s</b> (2 failed checks at a 5 s interval); they never detect a slow node.
      Outlier ejection removes a node for 3 s × (number of previous ejections), capped at ⅓ of nodes. EWMA treats an error as if it took the full timeout (otherwise a fail-fast node looks "fast").
      Least-outstanding uses the balancer's own in-flight counts. Consistent hash uses 300 keys with Zipf(0.9) popularity and 40 virtual nodes per backend. Queues are capped at 400 (overflow = 503).`)}
  `;

  function wireLab1(root, ctx) {
    const $ = (s) => root.querySelector(s);
    const WORKERS = 4,
      SVC = 20,
      TIMEOUT = 250,
      QCAP = 400,
      DT = 2,
      HC_DELAY = 10000;
    const log = sim.logger($('#as-log'), { max: 80 });
    const rand = sim.rng(7);
    const zipfKey = sim.zipf(300, 0.9, rand);
    let st;
    function expRand(mean) {
      return -Math.log(1 - rand()) * mean;
    }
    function buildRing(n) {
      const pts = [];
      for (let i = 0; i < n; i++) for (let v = 0; v < 40; v++) pts.push({ h: sim.hash2('node-' + i + '#' + v), i });
      pts.sort((a, b) => a.h - b.h);
      return pts;
    }
    function reset() {
      const n = +$('#as-nn').value;
      st = {
        now: 0,
        nodes: Array.from({ length: n }, (_, i) => ({ i, busy: [], queue: [], slow: 1, dead: false, deadAt: 0, hcOut: false, ejUntil: 0, ejCount: 0, consec: 0, ewma: SVC, lastObs: 0, outstanding: 0, recentLat: SVC })),
        rr: 0,
        ring: buildRing(n),
        attempts: [],
        done: [],
        frac: 0,
        reqW: 0,
        retW: 0,
        nReq: 0,
        nAtt: 0,
        nWaste: 0,
        nServed: 0,
        hist: { p99: [], err: [], amp: [] },
        bucketT: 0,
        particles: [],
        paused: false,
        spikeUntil: 0,
      };
      $('#as-slow').textContent = 'Make node 0 slow (×6)';
      $('#as-kill').textContent = 'Kill node 1';
      $('#as-pause').textContent = 'Pause';
      log.clear();
      log.log(`Reset: ${n} nodes × ${WORKERS} workers × ${SVC} ms ⇒ capacity ≈ ${sim.fmt((n * WORKERS * 1000) / SVC)} req/s`, 'info');
    }
    function eligible() {
      const out = st.nodes.filter((nd) => !nd.hcOut && nd.ejUntil <= st.now);
      return out.length ? out : st.nodes.filter((nd) => !nd.hcOut).length ? st.nodes.filter((nd) => !nd.hcOut) : st.nodes; // panic mode
    }
    function score(nd) {
      const dt = st.now - nd.lastObs;
      const w = Math.exp(-dt / 2000);
      return (nd.ewma * w + SVC * (1 - w)) * (nd.outstanding + 1);
    }
    function pick(req, avoid) {
      let E = eligible();
      if (avoid != null && E.length > 1) E = E.filter((nd) => nd.i !== avoid);
      const alg = $('#as-alg').value;
      if (alg === 'rr') return E[st.rr++ % E.length];
      if (alg === 'lc') {
        let best = E[0];
        for (const nd of E) if (nd.outstanding < best.outstanding) best = nd;
        return best;
      }
      if (alg === 'p2c' || alg === 'ewma') {
        const a = E[Math.floor(rand() * E.length)],
          b = E[Math.floor(rand() * E.length)];
        if (alg === 'p2c') return a.outstanding <= b.outstanding ? a : b;
        return score(a) <= score(b) ? a : b;
      }
      // consistent hash: walk ring from key's hash to the first eligible owner
      const ok = new Set(E.map((nd) => nd.i));
      const h = sim.hash2('key-' + req.key);
      const R = st.ring;
      let lo = 0,
        hi = R.length;
      while (lo < hi) {
        const m = (lo + hi) >> 1;
        if (R[m].h < h) lo = m + 1;
        else hi = m;
      }
      for (let k = 0; k < R.length; k++) {
        const p = R[(lo + k) % R.length];
        if (ok.has(p.i)) return st.nodes[p.i];
      }
      return E[0];
    }
    function dispatch(req, avoid) {
      const nd = pick(req, avoid);
      const a = { req, node: nd, start: st.now, deadline: st.now + TIMEOUT, done: false, timedOut: false, retry: req.attempts > 0 };
      req.attempts++;
      st.nAtt++;
      nd.outstanding++;
      st.attempts.push(a);
      if (st.particles.length < 70 && rand() < 0.12) st.particles.push({ i: nd.i, p: 0, retry: a.retry });
      if (nd.dead) {
        if ($('#as-fmode').value === 'ff') a.failAt = st.now + 1; // connection refused / 503
        // black-hole: never answers
        return;
      }
      if (nd.queue.length >= QCAP) {
        a.failAt = st.now + 1;
        return;
      }
      if ($('#as-dl').checked && (nd.queue.length * SVC * nd.slow) / WORKERS > (a.deadline - st.now) * 0.5) {
        a.failAt = st.now + 1; // fast 503: we would not finish before the caller gives up
        a.shed = true;
        return;
      }
      nd.queue.push(a);
    }
    function finish(req, ok) {
      st.done.push({ t: st.now, lat: st.now - req.t0, ok });
    }
    function observe(nd, lat) {
      const prev = nd.ewma;
      const w = Math.exp(-(st.now - nd.lastObs) / 2000);
      nd.ewma = lat > prev ? lat : prev * w + lat * (1 - w);
      nd.lastObs = st.now;
      nd.recentLat = nd.recentLat * 0.95 + lat * 0.05;
    }
    function maybeEject(nd, why) {
      if (!$('#as-eject').checked || nd.ejUntil > st.now) return;
      const ejected = st.nodes.filter((x) => x.ejUntil > st.now).length;
      if (ejected + 1 > Math.max(1, Math.floor(st.nodes.length / 3))) return;
      nd.ejCount++;
      nd.ejUntil = st.now + 3000 * nd.ejCount;
      nd.consec = 0;
      log.log(`t=${(st.now / 1000).toFixed(1)}s ejected node ${nd.i} for ${3 * nd.ejCount}s (${why})`, 'warn');
    }
    function attemptFailed(a) {
      const nd = a.node;
      if (!a.shed) {
        nd.consec++;
        observe(nd, TIMEOUT);
      }
      if (nd.consec >= 5) maybeEject(nd, '5 consecutive errors');
      const req = a.req;
      const budgetOk = !$('#as-budget').checked || st.retW < 0.1 * st.reqW + 1;
      if ($('#as-retry').checked && req.attempts < 3 && budgetOk) {
        st.retW++;
        dispatch(req, nd.i);
      } else finish(req, false);
    }
    function step() {
      st.now += DT;
      const decay = Math.exp(-DT / 1000);
      st.reqW *= decay;
      st.retW *= decay;
      // arrivals
      const rate = +$('#as-rate').value * (st.now < st.spikeUntil ? 1.6 : 1);
      st.frac += (rate * DT) / 1000;
      while (st.frac >= 1) {
        st.frac -= 1;
        if (rand() < 0.5) continue; // thin by half and double below: cheap Poisson-ish jitter
        for (let k = 0; k < 2; k++) {
          const req = { t0: st.now, attempts: 0, key: zipfKey() };
          st.nReq++;
          st.reqW++;
          dispatch(req, null);
        }
      }
      // health checks
      for (const nd of st.nodes) {
        if (nd.dead && !nd.hcOut && st.now - nd.deadAt >= HC_DELAY) {
          nd.hcOut = true;
          log.log(`t=${(st.now / 1000).toFixed(1)}s active health check removed node ${nd.i} (2 failed checks)`, 'err');
        }
      }
      // servers
      const dl = $('#as-dl').checked;
      for (const nd of st.nodes) {
        if (nd.dead) continue;
        for (let k = nd.busy.length - 1; k >= 0; k--) {
          const a = nd.busy[k];
          if (a.doneAt <= st.now) {
            nd.busy.splice(k, 1);
            st.nServed++;
            if (a.timedOut) {
              st.nWaste++;
              continue;
            }
            a.done = true;
            nd.outstanding--;
            const lat = st.now - a.start;
            observe(nd, lat);
            nd.consec = 0;
            finish(a.req, true);
          }
        }
        while (nd.busy.length < WORKERS && nd.queue.length) {
          const a = nd.queue.shift();
          if (dl && a.timedOut) continue; // deadline-aware: skip work nobody waits for
          a.doneAt = st.now + expRand(SVC * nd.slow);
          nd.busy.push(a);
        }
      }
      // client side: fast failures and timeouts
      const keep = [];
      for (const a of st.attempts) {
        if (a.done) continue;
        if (a.failAt != null && a.failAt <= st.now) {
          a.done = true;
          a.node.outstanding--;
          attemptFailed(a);
          continue;
        }
        if (st.now >= a.deadline) {
          a.done = true;
          a.timedOut = true;
          a.node.outstanding--;
          attemptFailed(a);
          continue;
        }
        keep.push(a);
      }
      st.attempts = keep;
      // bucket metrics every 250 ms
      if (st.now - st.bucketT >= 250) {
        st.bucketT = st.now;
        st.done = st.done.filter((d) => st.now - d.t <= 2000);
        const lats = st.done.map((d) => d.lat).sort((x, y) => x - y);
        const p99 = lats.length ? lats[Math.min(lats.length - 1, Math.floor(lats.length * 0.99))] : 0;
        const err = st.done.length ? st.done.filter((d) => !d.ok).length / st.done.length : 0;
        const amp = st.nReq ? st.nAtt / st.nReq : 1;
        const H = st.hist;
        H.p99.push(p99);
        H.err.push(err * 100);
        H.amp.push((amp - 1) * 100);
        if (H.p99.length > 120) ['p99', 'err', 'amp'].forEach((k) => H[k].shift());
        // latency-based ejection
        const live = st.nodes.filter((nd) => !nd.dead && !nd.hcOut);
        const med = live.map((nd) => nd.recentLat).sort((x, y) => x - y)[Math.floor(live.length / 2)] || SVC;
        for (const nd of live) if (nd.recentLat > 4 * med && nd.recentLat > 60) maybeEject(nd, `latency ${nd.recentLat.toFixed(0)} ms vs median ${med.toFixed(0)} ms`);
        st.nReq = Math.floor(st.nReq * 0.9);
        st.nAtt = Math.floor(st.nAtt * 0.9);
        updateStats(p99, err, amp);
      }
    }
    function updateStats(p99, err, amp) {
      const set = (id, v, tone) => {
        const el = $('#' + id);
        if (!el) return;
        el.querySelector('.stat-value').textContent = v;
        el.className = 'stat' + (tone ? ' stat-' + tone : '');
      };
      const cap = st.nodes.filter((nd) => !nd.dead).reduce((s, nd) => s + (WORKERS * 1000) / (SVC * nd.slow), 0);
      const rho = +$('#as-rate').value / Math.max(1, cap);
      set('as-p99', sim.fmtMs(p99), p99 > 250 ? 'bad' : p99 > 100 ? 'warn' : 'good');
      set('as-err', sim.pct(err, 2), err > 0.01 ? 'bad' : err > 0.001 ? 'warn' : 'good');
      set('as-amp', amp.toFixed(2) + '×', amp > 1.3 ? 'bad' : amp > 1.05 ? 'warn' : 'good');
      set('as-rho', sim.pct(rho, 0), rho > 0.9 ? 'bad' : rho > 0.7 ? 'warn' : 'good');
      const wr = st.nServed ? st.nWaste / st.nServed : 0;
      set('as-waste', sim.pct(wr, 1), wr > 0.05 ? 'bad' : wr > 0.01 ? 'warn' : 'good');
      sim.lineChart($('#as-c1'), { series: [{ name: 'p99 latency (ms)', color: sim.colors.miss, data: st.hist.p99 }], yLabel: '', fmtY: (v) => v.toFixed(0) + 'ms', xLabel: 'last 30 s' });
      sim.lineChart($('#as-c2'), {
        series: [
          { name: 'error %', color: sim.colors.db, data: st.hist.err },
          { name: 'retry overhead %', color: sim.colors.warn, data: st.hist.amp },
        ],
        fmtY: (v) => v.toFixed(0) + '%',
        xLabel: 'last 30 s',
      });
    }
    function draw() {
      const P = sim.prepCanvas($('#as-canvas'));
      if (!P) return;
      const { ctx: g, w, h } = P;
      const n = st.nodes.length;
      const lbX = 70,
        lbY = h / 2,
        nx = w - 260;
      const rowH = Math.min(30, (h - 20) / n);
      const y0 = (h - rowH * n) / 2;
      g.fillStyle = '#1e293b';
      g.beginPath();
      g.arc(lbX, lbY, 34, 0, Math.PI * 2);
      g.fill();
      g.strokeStyle = sim.colors.accent;
      g.lineWidth = 2;
      g.stroke();
      g.fillStyle = '#e2e8f0';
      g.font = '12px ui-monospace, monospace';
      g.fillText('LB', lbX - 8, lbY - 4);
      g.fillText($('#as-alg').value.toUpperCase(), lbX - 18, lbY + 12);
      st.nodes.forEach((nd, i) => {
        const y = y0 + i * rowH;
        const out = nd.hcOut || nd.ejUntil > st.now;
        g.strokeStyle = '#334155';
        g.lineWidth = 1;
        g.beginPath();
        g.moveTo(lbX + 34, lbY);
        g.lineTo(nx, y + rowH / 2);
        g.stroke();
        g.fillStyle = nd.dead ? '#3f0d0d' : out ? '#1f2937' : '#0f172a';
        g.fillRect(nx, y + 2, 150, rowH - 4);
        const util = nd.dead ? 0 : nd.busy.length / WORKERS;
        g.fillStyle = nd.dead ? sim.colors.db : util > 0.9 ? sim.colors.db : util > 0.7 ? sim.colors.warn : sim.colors.hit;
        if (!out) g.fillRect(nx, y + 2, 150 * util, rowH - 4);
        g.strokeStyle = nd.slow > 1 ? sim.colors.miss : nd.dead ? sim.colors.db : '#475569';
        g.lineWidth = nd.slow > 1 || nd.dead ? 2 : 1;
        if (out) g.setLineDash([4, 3]);
        g.strokeRect(nx, y + 2, 150, rowH - 4);
        g.setLineDash([]);
        const ql = Math.min(1, nd.queue.length / 60);
        g.fillStyle = '#334155';
        g.fillRect(nx + 156, y + 4, 60, rowH - 8);
        g.fillStyle = ql > 0.6 ? sim.colors.db : ql > 0.2 ? sim.colors.warn : sim.colors.cache;
        g.fillRect(nx + 156, y + 4, 60 * ql, rowH - 8);
        g.fillStyle = '#e2e8f0';
        g.font = '11px ui-monospace, monospace';
        const tag = nd.dead ? ' DEAD' : nd.hcOut ? ' HC-out' : nd.ejUntil > st.now ? ' EJECTED' : nd.slow > 1 ? ' SLOW' : '';
        g.fillText(`n${i}${tag}`, nx + 4, y + rowH / 2 + 4);
        g.fillText(`q${nd.queue.length}`, nx + 220, y + rowH / 2 + 4);
      });
      g.fillStyle = '#94a3b8';
      g.fillText('workers busy', nx, y0 - 4);
      g.fillText('queue', nx + 156, y0 - 4);
      // particles
      st.particles = st.particles.filter((pt) => pt.p < 1);
      for (const pt of st.particles) {
        pt.p += 0.035;
        const ty = y0 + pt.i * rowH + rowH / 2;
        const x = lbX + 34 + (nx - lbX - 34) * pt.p,
          y = lbY + (ty - lbY) * pt.p;
        g.fillStyle = st.nodes[pt.i] && st.nodes[pt.i].dead ? sim.colors.db : pt.retry ? sim.colors.miss : sim.colors.cache;
        g.beginPath();
        g.arc(x, y, 3, 0, Math.PI * 2);
        g.fill();
      }
    }
    let lastT = null;
    function frame(t) {
      // advance simulated time at 1× wall-clock (capped at 50 ms per frame so a background tab doesn't jump)
      const el = lastT == null ? 16 : Math.min(50, Math.max(0, t - lastT));
      lastT = t;
      if (!st.paused) for (let k = 0, n = Math.round(el / DT); k < n; k++) step();
      draw();
    }
    const lbl = () => {
      $('#as-ratev').textContent = $('#as-rate').value + ' req/s';
      $('#as-nnv').textContent = $('#as-nn').value;
    };
    $('#as-rate').addEventListener('input', lbl);
    $('#as-nn').addEventListener('input', () => {
      lbl();
      reset();
    });
    $('#as-alg').addEventListener('change', () => log.log(`t=${(st.now / 1000).toFixed(1)}s algorithm → ${$('#as-alg').selectedOptions[0].textContent}`, 'info'));
    $('#as-slow').addEventListener('click', () => {
      const nd = st.nodes[0];
      nd.slow = nd.slow > 1 ? 1 : 6;
      $('#as-slow').textContent = nd.slow > 1 ? 'Heal node 0' : 'Make node 0 slow (×6)';
      log.log(`node 0 ${nd.slow > 1 ? 'is now SLOW (service time ×6) — health checks still pass' : 'healed'}`, nd.slow > 1 ? 'warn' : 'ok');
    });
    $('#as-kill').addEventListener('click', () => {
      const nd = st.nodes[1];
      if (!nd.dead) {
        nd.dead = true;
        nd.deadAt = st.now;
        nd.busy.forEach((a) => (a.failAt = $('#as-fmode').value === 'ff' ? st.now + 1 : undefined));
        nd.queue.forEach((a) => (a.failAt = $('#as-fmode').value === 'ff' ? st.now + 1 : undefined));
        nd.busy = [];
        nd.queue = [];
        $('#as-kill').textContent = 'Revive node 1';
        log.log(`node 1 DEAD (${$('#as-fmode').value === 'ff' ? 'fail-fast: refuses instantly' : 'black-hole: accepts and hangs'})`, 'err');
      } else {
        nd.dead = false;
        nd.hcOut = false;
        nd.ejUntil = 0;
        nd.consec = 0;
        $('#as-kill').textContent = 'Kill node 1';
        log.log('node 1 revived', 'ok');
      }
    });
    $('#as-reset').addEventListener('click', reset);
    $('#as-spike').addEventListener('click', () => {
      st.spikeUntil = st.now + 5000;
      log.log(`t=${(st.now / 1000).toFixed(1)}s traffic spike: ×1.6 for 5 s`, 'warn');
    });
    $('#as-pause').addEventListener('click', () => {
      st.paused = !st.paused;
      $('#as-pause').textContent = st.paused ? 'Resume' : 'Pause';
    });
    lbl();
    reset();
    ctx.raf(frame); // ctx.raf loops until the module is left
  }

  /* ------------------------------------------------------------------ */
  /* LIVE LAB 2 — Ringpop-style ring with SWIM gossip                    */
  /* ------------------------------------------------------------------ */
  S.lab2 = () => `
    <h2>LIVE LAB — Ringpop-style ring: SWIM gossip, suspicion, ownership handoff</h2>
    <p>Each node runs the SWIM loop every protocol period ("round"): ping one random member; on no ack, ask <b>k</b> members to <code>ping-req</code> it; still nothing → <b>suspect</b>;
    suspect for longer than the <b>suspicion timeout</b> → <b>faulty</b> (removed from that node's ring). Membership updates spread by piggybacking on pings, so views converge in ~log N rounds.
    Every node computes cell ownership from <i>its own</i> view; requests enter at a random node and are forwarded once to the owner. A cell is served only if the owner has <b>warm</b> state for it
    (cold state takes 3 rounds to rebuild from pings; 1 round with warm handoff from a live previous owner).</p>
    <ol>
      <li><b>Kill</b> a node. Watch suspicion appear in one row of the matrix, then spread; red cells are unavailable until views converge; then yellow (cold) cells on the new owner.</li>
      <li><b>GC-pause</b> a node for 4 rounds with suspicion timeout 2: it's declared faulty, its cells move (cold), it comes back, refutes with a higher incarnation, cells move back (cold again) — a flap. Set the timeout to 6 and repeat.</li>
      <li>Set packet loss to 20% and k=0: false suspicions everywhere. Set k=3: indirect probes absorb the loss.</li>
      <li><b>Add</b> a node with and without <b>warm handoff</b>.</li>
    </ol>
    ${c.lab(
      'SWIM gossip + consistent hash ring + forwarding',
      'Ring: nodes (big dots, 3 virtual points each) and 48 H3 cells (small dots) coloured by request outcome. Lines: this round\'s pings (blue) and ping-reqs (orange dashed). Matrix: row = observer\'s view of each member.',
      `<div class="controls">
         <button class="btn btn-sm btn-primary" id="rp-play">Play</button>
         <button class="btn btn-sm" id="rp-step">Step 1 round</button>
         <label>Speed <input type="range" id="rp-speed" min="200" max="1500" step="100" value="700"> <b class="control-val mono" id="rp-speedv"></b></label>
         <button class="btn btn-sm btn-ghost" id="rp-reset">Reset</button>
       </div>
       <div class="controls">
         <label>Node <select id="rp-node"></select></label>
         <button class="btn btn-sm btn-danger" id="rp-kill">Kill</button>
         <button class="btn btn-sm" id="rp-gc">GC-pause 4 rounds</button>
         <button class="btn btn-sm btn-good" id="rp-add">Add node</button>
       </div>
       <div class="as-grid">
         <label>Suspicion timeout <input type="range" id="rp-sus" min="1" max="8" value="3"> <b class="mono" id="rp-susv"></b></label>
         <label>ping-req fan-out k <input type="range" id="rp-k" min="0" max="3" value="3"> <b class="mono" id="rp-kv"></b></label>
         <label>Packet loss <input type="range" id="rp-loss" min="0" max="30" value="0"> <b class="mono" id="rp-lossv"></b></label>
         <label><input type="checkbox" id="rp-warm" checked> Warm handoff (snapshot from previous owner / join at weight 0)</label>
       </div>
       <div class="as-two">
         <canvas class="as-ring" id="rp-canvas"></canvas>
         <div><div class="small muted">Membership views (A = alive, S = suspect, F = faulty, J = joining, · = unknown; superscript = incarnation)</div>
           <div id="rp-matrix" style="overflow:auto"></div>
           <div class="small muted" style="margin-top:6px">Cells (by outcome this round)</div>
           <div class="as-cells" id="rp-cells"></div></div>
       </div>
       ${c.stats([
         { label: 'Round', value: '0', id: 'rp-round' },
         { label: 'Views converged', value: '–', id: 'rp-conv' },
         { label: 'Cells unavailable now', value: '–', id: 'rp-unav' },
         { label: 'Cells cold now', value: '–', id: 'rp-cold' },
         { label: 'Requests forwarded', value: '–', id: 'rp-fwd' },
         { label: 'Failed requests (cumulative)', value: '0', id: 'rp-fail' },
       ])}
       <div id="rp-log" style="max-height:170px"></div>`
    )}
  `;

  function wireLab2(root, ctx) {
    const $ = (s) => root.querySelector(s);
    const log = sim.logger($('#rp-log'), { max: 150 });
    const NAMES = 'ABCDEFGHIJKL'.split('');
    const NCELLS = 48,
      VN = 3,
      COLD_ROUNDS = 3;
    const PREC = { alive: 0, joining: 0, suspect: 1, faulty: 2 };
    let rand, st, timer = null;
    const cellH = Array.from({ length: NCELLS }, (_, i) => sim.fnv1a('h3:8628' + (i * 7919).toString(16)) / 4294967296);
    function pointsOf(name) {
      return Array.from({ length: VN }, (_, v) => sim.hash2(name + '#' + v) / 4294967296);
    }
    function mkNode(name, joining) {
      return { name, up: true, dead: false, pauseLeft: 0, inc: 1, pts: pointsOf(name), view: {}, warm: {}, grace: {}, joining: !!joining, joinWarmAt: 0 };
    }
    function reset() {
      rand = sim.rng(42);
      st = { round: 0, nodes: [], msgs: [], fails: 0, cellOut: new Array(NCELLS).fill('ok'), fwd: 0, req: 0 };
      for (let i = 0; i < 8; i++) st.nodes.push(mkNode(NAMES[i]));
      for (const n of st.nodes) for (const m of st.nodes) n.view[m.name] = { state: 'alive', inc: 1, since: 0 };
      // initial ownership is warm
      for (const n of st.nodes) owned(n).forEach((c2) => (n.warm[c2] = 0));
      log.clear();
      log.log('8 nodes, 48 cells, all views agree, all owners warm.', 'info');
      fillSelect();
      render();
    }
    const byName = (nm) => st.nodes.find((n) => n.name === nm);
    const responsive = (n) => n && n.up && !n.dead && n.pauseLeft <= 0;
    function ringOf(view) {
      const pts = [];
      for (const [nm, e] of Object.entries(view)) if (e.state === 'alive' || e.state === 'suspect') {
        const n = byName(nm);
        if (n) n.pts.forEach((p) => pts.push({ p, nm }));
      }
      return pts.sort((a, b) => a.p - b.p);
    }
    function lookup(ring, h) {
      if (!ring.length) return null;
      for (const pt of ring) if (pt.p >= h) return pt.nm;
      return ring[0].nm;
    }
    function owned(n) {
      const ring = ringOf(n.view);
      const out = [];
      for (let ci = 0; ci < NCELLS; ci++) if (lookup(ring, cellH[ci]) === n.name) out.push(ci);
      return out;
    }
    function merge(a, b) {
      // a learns from b
      for (const [nm, eb] of Object.entries(b.view)) {
        const ea = a.view[nm];
        if (!ea || eb.inc > ea.inc || (eb.inc === ea.inc && PREC[eb.state] > PREC[ea.state])) {
          if (nm === a.name && eb.state !== 'alive' && eb.state !== 'joining') {
            // refutation: I'm being suspected — bump incarnation, declare alive
            a.inc = Math.max(a.inc, eb.inc) + 1;
            a.view[a.name] = { state: a.joining ? 'joining' : 'alive', inc: a.inc, since: st.round };
            log.log(`R${st.round}: <b>${a.name}</b> sees itself ${eb.state.toUpperCase()} → refutes with incarnation ${a.inc}`, 'ok');
            continue;
          }
          a.view[nm] = { state: eb.state, inc: eb.inc, since: st.round };
        }
      }
    }
    function round() {
      st.round++;
      st.msgs = [];
      const k = +$('#rp-k').value,
        loss = +$('#rp-loss').value / 100,
        sus = +$('#rp-sus').value;
      const order = st.nodes.filter(responsive).sort(() => rand() - 0.5);
      for (const n of order) {
        const cands = Object.entries(n.view).filter(([nm, e]) => nm !== n.name && e.state !== 'faulty').map(([nm]) => nm);
        if (!cands.length) continue;
        const tName = cands[Math.floor(rand() * cands.length)];
        const t = byName(tName);
        let ok = responsive(t) && rand() >= loss && rand() >= loss;
        st.msgs.push({ a: n.name, b: tName, kind: 'ping', ok });
        if (!ok) {
          const helpers = cands.filter((x) => x !== tName).sort(() => rand() - 0.5).slice(0, k);
          for (const hn of helpers) {
            const h = byName(hn);
            const viaOk = responsive(h) && responsive(t) && rand() >= loss && rand() >= loss && rand() >= loss && rand() >= loss;
            st.msgs.push({ a: hn, b: tName, kind: 'req', ok: viaOk });
            if (viaOk) {
              ok = true;
              break;
            }
          }
        }
        if (ok) {
          merge(n, t);
          merge(t, n);
        } else {
          const e = n.view[tName];
          if (e && (e.state === 'alive' || e.state === 'joining')) {
            n.view[tName] = { state: 'suspect', inc: e.inc, since: st.round };
            log.log(`R${st.round}: ${n.name} → ${tName}: no ack${k ? `, ${k} ping-req failed` : ''} ⇒ <b>${n.name} suspects ${tName}</b>`, 'warn');
          }
        }
      }
      // suspicion timeouts
      for (const n of st.nodes.filter(responsive)) {
        for (const [nm, e] of Object.entries(n.view)) {
          if (e.state === 'suspect' && st.round - e.since >= sus) {
            n.view[nm] = { state: 'faulty', inc: e.inc, since: st.round };
            log.log(`R${st.round}: ${n.name} declares <b>${nm} FAULTY</b> (suspect ≥ ${sus} rounds) → removed from ${n.name}'s ring`, 'err');
          }
        }
      }
      // pauses tick
      for (const n of st.nodes) if (n.pauseLeft > 0) {
        n.pauseLeft--;
        if (n.pauseLeft === 0) {
          // missed ~4 rounds of pings: in-memory positions are stale, re-sync before serving
          for (const ci of Object.keys(n.warm)) n.warm[ci] = st.round + 1;
          log.log(`R${st.round}: ${n.name} resumes after GC pause — its driver positions are stale, re-syncing 1 round`, 'info');
        }
      }
      // joining nodes become ready after pre-warm (warm handoff mode)
      for (const n of st.nodes) if (n.joining && responsive(n) && st.round >= n.joinWarmAt) {
        n.joining = false;
        n.inc++;
        n.view[n.name] = { state: 'alive', inc: n.inc, since: st.round };
        log.log(`R${st.round}: ${n.name} pre-warmed its future cells → announces ALIVE (inc ${n.inc}), joins the ring`, 'ok');
      }
      // ownership & warmth
      const warmOn = $('#rp-warm').checked;
      for (const n of st.nodes) {
        if (!responsive(n)) continue;
        const mine = new Set(owned(n));
        if (n.joining) {
          // compute what it will own once on the ring and pre-warm it
          const fake = Object.assign({}, n.view, { [n.name]: { state: 'alive', inc: n.inc } });
          const ring = ringOf(fake);
          for (let ci = 0; ci < NCELLS; ci++) if (lookup(ring, cellH[ci]) === n.name && n.warm[ci] == null) n.warm[ci] = st.round + 1;
          continue;
        }
        let gained = 0;
        for (const ci of mine) if (n.warm[ci] == null) {
          // previous owner = owner in a ring without me
          const without = Object.assign({}, n.view);
          delete without[n.name];
          const prev = byName(lookup(ringOf(without), cellH[ci]));
          const handoff = warmOn && prev && responsive(prev) && prev.warm[ci] != null && prev.warm[ci] <= st.round;
          n.warm[ci] = st.round + (handoff ? 1 : COLD_ROUNDS);
          gained++;
        }
        // lost cells: keep serving them for a 3-round grace period (forwarded requests from nodes with older views)
        for (const ci of Object.keys(n.warm)) {
          if (mine.has(+ci)) {
            delete n.grace[ci];
            continue;
          }
          if (n.grace[ci] == null) n.grace[ci] = st.round + 3;
          else if (st.round >= n.grace[ci]) {
            delete n.warm[ci];
            delete n.grace[ci];
          }
        }
        if (gained) log.log(`R${st.round}: ${n.name} now owns ${gained} new cell(s) — warming (${warmOn ? 'handoff where possible' : 'cold rebuild from pings'})`, 'info');
      }
      // requests: one per cell from a random responsive entry node
      const entries = st.nodes.filter(responsive);
      st.fwd = 0;
      st.req = 0;
      for (let ci = 0; ci < NCELLS; ci++) {
        if (!entries.length) {
          st.cellOut[ci] = 'down';
          continue;
        }
        const e = entries[Math.floor(rand() * entries.length)];
        st.req++;
        let o = lookup(ringOf(e.view), cellH[ci]);
        let target = e;
        if (o !== e.name) {
          st.fwd++;
          target = byName(o);
        }
        let out;
        if (!responsive(target)) out = 'down';
        else {
          const w = target.warm[ci];
          out = w != null && w <= st.round ? 'ok' : 'cold';
          const o2 = lookup(ringOf(target.view), cellH[ci]);
          if (o2 !== target.name && out !== 'ok') out = 'mis';
        }
        if (out !== 'ok') st.fails++;
        st.cellOut[ci] = out;
      }
      render();
    }
    function converged() {
      const live = st.nodes.filter(responsive);
      if (live.length < 2) return 1;
      const sig = (n) => st.nodes.map((m) => {
        const e = n.view[m.name];
        return e ? (e.state === 'suspect' ? 'alive' : e.state) : '-';
      }).join(',');
      const s0 = sig(live[0]);
      return live.filter((n) => sig(n) === s0).length / live.length;
    }
    const COL = { ok: sim.colors.hit, cold: sim.colors.warn, down: sim.colors.db, mis: '#ec4899' };
    function render() {
      const set = (id, v, tone) => {
        const el = $('#' + id);
        el.querySelector('.stat-value').textContent = v;
        el.className = 'stat' + (tone ? ' stat-' + tone : '');
      };
      const unav = st.cellOut.filter((x) => x === 'down' || x === 'mis').length;
      const cold = st.cellOut.filter((x) => x === 'cold').length;
      const conv = converged();
      set('rp-round', String(st.round));
      set('rp-conv', sim.pct(conv, 0), conv === 1 ? 'good' : 'warn');
      set('rp-unav', String(unav), unav ? 'bad' : 'good');
      set('rp-cold', String(cold), cold ? 'warn' : 'good');
      set('rp-fwd', st.req ? sim.pct(st.fwd / st.req, 0) : '–');
      set('rp-fail', String(st.fails), st.fails ? 'bad' : 'good');
      // matrix
      const head = '<tr><th></th>' + st.nodes.map((m) => `<th>${m.name}</th>`).join('') + '</tr>';
      const rows = st.nodes.map((n) => {
        const tag = n.dead ? ' <span class="bad">✝</span>' : n.pauseLeft > 0 ? ' <span class="warn">⏸</span>' : '';
        return `<tr><th>${n.name}${tag}</th>` + st.nodes.map((m) => {
          if (n.dead) return '<td class="dim">·</td>';
          const e = n.view[m.name];
          if (!e) return '<td class="dim">·</td>';
          const ch = { alive: 'A', suspect: 'S', faulty: 'F', joining: 'J' }[e.state];
          const cl = { alive: 'good', suspect: 'warn', faulty: 'bad', joining: '' }[e.state];
          return `<td class="mono ${cl}">${ch}<sup class="dim">${e.inc}</sup></td>`;
        }).join('') + '</tr>';
      });
      $('#rp-matrix').innerHTML = `<table class="as-mtable">${head}${rows.join('')}</table>`;
      $('#rp-cells').innerHTML = st.cellOut.map((o, i) => `<span style="background:${COL[o]}22;color:${COL[o]}" title="cell ${i}: ${o}">${i}</span>`).join('');
      draw();
    }
    function draw() {
      const P = sim.prepCanvas($('#rp-canvas'));
      if (!P) return;
      const { ctx: g, w, h } = P;
      const cx = w / 2,
        cy = h / 2,
        R = Math.min(w, h) / 2 - 40;
      const pos = (p, r) => [cx + Math.cos(p * 2 * Math.PI - Math.PI / 2) * r, cy + Math.sin(p * 2 * Math.PI - Math.PI / 2) * r];
      g.strokeStyle = '#334155';
      g.lineWidth = 2;
      g.beginPath();
      g.arc(cx, cy, R, 0, Math.PI * 2);
      g.stroke();
      cellH.forEach((p, i) => {
        const [x, y] = pos(p, R - 14);
        g.fillStyle = COL[st.cellOut[i]];
        g.beginPath();
        g.arc(x, y, 4, 0, Math.PI * 2);
        g.fill();
      });
      // majority state per node
      const live = st.nodes.filter(responsive);
      const stateOf = (m) => {
        if (m.dead && live.every((n) => (n.view[m.name] || {}).state === 'faulty')) return 'faulty';
        const cnt = { alive: 0, suspect: 0, faulty: 0, joining: 0 };
        live.forEach((n) => n.view[m.name] && cnt[n.view[m.name].state]++);
        return Object.entries(cnt).sort((a, b) => b[1] - a[1])[0][0];
      };
      const NC = { alive: sim.colors.hit, suspect: sim.colors.warn, faulty: sim.colors.db, joining: sim.colors.cache };
      const main = {};
      st.nodes.forEach((m) => {
        const s = stateOf(m);
        m.pts.forEach((p, v) => {
          const [x, y] = pos(p, R);
          if (v === 0) main[m.name] = [x, y];
          g.fillStyle = m.dead ? '#475569' : NC[s];
          g.beginPath();
          g.arc(x, y, v === 0 ? 11 : 5, 0, Math.PI * 2);
          g.fill();
          if (m.pauseLeft > 0) {
            g.strokeStyle = sim.colors.warn;
            g.lineWidth = 2;
            g.stroke();
          }
        });
        const [x, y] = main[m.name];
        g.fillStyle = '#0b1220';
        g.font = 'bold 11px ui-monospace, monospace';
        g.fillText(m.name, x - 4, y + 4);
        const [lx, ly] = pos(m.pts[0], R + 24);
        g.fillStyle = '#94a3b8';
        g.font = '10px ui-monospace, monospace';
        g.fillText(m.dead ? 'dead' : m.pauseLeft > 0 ? 'GC' : s, lx - 14, ly + 3);
      });
      st.msgs.forEach((m) => {
        const a = main[m.a],
          b = main[m.b];
        if (!a || !b) return;
        g.strokeStyle = m.kind === 'ping' ? (m.ok ? '#3b82f688' : '#ef444499') : m.ok ? '#f9731688' : '#ef444466';
        g.lineWidth = 1.5;
        if (m.kind === 'req') g.setLineDash([4, 4]);
        g.beginPath();
        g.moveTo(a[0], a[1]);
        g.quadraticCurveTo(cx, cy, b[0], b[1]);
        g.stroke();
        g.setLineDash([]);
      });
      g.fillStyle = '#94a3b8';
      g.font = '11px ui-monospace, monospace';
      g.fillText('● ok  ● cold  ● unavailable  ● misrouted', 8, h - 8);
    }
    function fillSelect() {
      $('#rp-node').innerHTML = st.nodes.filter((n) => !n.dead).map((n) => `<option>${n.name}</option>`).join('');
    }
    function stop() {
      if (timer) clearInterval(timer);
      timer = null;
      $('#rp-play').textContent = 'Play';
    }
    function play() {
      stop();
      timer = setInterval(round, +$('#rp-speed').value);
      $('#rp-play').textContent = 'Pause';
    }
    ctx.onCleanup(stop);
    $('#rp-play').addEventListener('click', () => (timer ? stop() : play()));
    $('#rp-step').addEventListener('click', round);
    $('#rp-reset').addEventListener('click', () => {
      stop();
      reset();
    });
    $('#rp-speed').addEventListener('input', () => {
      $('#rp-speedv').textContent = $('#rp-speed').value + ' ms/round';
      if (timer) play();
    });
    ['sus', 'k', 'loss'].forEach((k) => {
      const upd = () => ($('#rp-' + k + 'v').textContent = $('#rp-' + k).value + (k === 'sus' ? ' rounds' : k === 'loss' ? '%' : ''));
      $('#rp-' + k).addEventListener('input', upd);
      upd();
    });
    $('#rp-speedv').textContent = $('#rp-speed').value + ' ms/round';
    $('#rp-kill').addEventListener('click', () => {
      const n = byName($('#rp-node').value);
      if (!n || n.dead) return;
      if (st.nodes.filter((x) => !x.dead).length <= 2) return log.log('Keep at least 2 nodes alive.', 'warn');
      n.dead = true;
      n.up = false;
      log.log(`R${st.round}: <b>${n.name} killed</b> (process gone, no acks). Nobody knows yet.`, 'err');
      fillSelect();
      render();
    });
    $('#rp-gc').addEventListener('click', () => {
      const n = byName($('#rp-node').value);
      if (!n || n.dead) return;
      n.pauseLeft = 4;
      log.log(`R${st.round}: ${n.name} enters a 4-round stop-the-world GC pause`, 'warn');
      render();
    });
    $('#rp-add').addEventListener('click', () => {
      if (st.nodes.length >= NAMES.length) return log.log('Max nodes reached.', 'warn');
      const name = NAMES[st.nodes.length];
      const warmOn = $('#rp-warm').checked;
      const n = mkNode(name, warmOn);
      const seed = st.nodes.filter(responsive)[0];
      if (!seed) return;
      n.view = JSON.parse(JSON.stringify(seed.view));
      n.view[name] = { state: warmOn ? 'joining' : 'alive', inc: 1, since: st.round };
      seed.view[name] = { state: warmOn ? 'joining' : 'alive', inc: 1, since: st.round };
      n.joinWarmAt = st.round + 2;
      st.nodes.push(n);
      log.log(`R${st.round}: <b>${name} joins</b> via seed ${seed.name} ${warmOn ? 'as JOINING (weight 0, pre-warming)' : 'directly onto the ring (cold)'}`, 'ok');
      fillSelect();
      render();
    });
    reset();
  }

  /* ------------------------------------------------------------------ */
  /* LIVE LAB 3 — Little's law & autoscaling lag                         */
  /* ------------------------------------------------------------------ */
  S.lab3 = () => `
    <h2>LIVE LAB — Little's law & autoscaler lag on a New Year's Eve ramp</h2>
    <p>Size a stateless service with Little's law, then replay a 60-minute evening with a spike and watch a reactive HPA chase it. Capacity per pod = <code>cores × 1000 / CPU-ms per request</code>;
    the HPA targets your utilization, sees metrics after the <b>scrape+sync delay</b>, can grow at most by the <b>scale-up policy</b> per 30 s, and new pods serve only after <b>provisioning + warm-up</b>.
    Latency uses an M/M/c-style approximation (flat until ~70%, then steep); above 100% the excess is shed as errors.</p>
    ${c.lab(
      'Pods, in-flight, and the lag between demand and capacity',
      'Adjust the service and the spike; toggle scheduled pre-scaling. Red area = demand above capacity.',
      `<div class="as-grid">
         <label>CPU per request <input type="range" id="ll-s" min="1" max="20" value="3"> <b class="mono" id="ll-sv"></b></label>
         <label>Cores per pod <input type="range" id="ll-c" min="1" max="16" value="4"> <b class="mono" id="ll-cv"></b></label>
         <label>Target utilization <input type="range" id="ll-u" min="30" max="90" step="5" value="70"> <b class="mono" id="ll-uv"></b></label>
         <label>Baseline traffic <input type="range" id="ll-b" min="1000" max="100000" step="1000" value="20000"> <b class="mono" id="ll-bv"></b></label>
         <label>Spike multiplier <input type="range" id="ll-m" min="1" max="6" step="0.5" value="4"> <b class="mono" id="ll-mv"></b></label>
         <label>Ramp duration <input type="range" id="ll-r" min="2" max="30" value="12"> <b class="mono" id="ll-rv"></b></label>
         <label>Scrape + HPA sync <input type="range" id="ll-d" min="15" max="120" step="15" value="45"> <b class="mono" id="ll-dv"></b></label>
         <label>Provision + warm-up <input type="range" id="ll-w" min="10" max="240" step="10" value="120"> <b class="mono" id="ll-wv"></b></label>
         <label>Scale-up policy / 30 s <input type="range" id="ll-p" min="10" max="200" step="10" value="20"> <b class="mono" id="ll-pv"></b></label>
         <label><input type="checkbox" id="ll-pre"> Scheduled pre-scale to forecast × 1.25 at T-30 min</label>
       </div>
       <canvas class="as-chart" id="ll-c1" style="height:220px"></canvas>
       <canvas class="as-chart" id="ll-c2"></canvas>
       ${c.stats([
         { label: 'Capacity per pod @100% CPU', value: '–', id: 'll-cap' },
         { label: 'Pods needed at peak (target util)', value: '–', id: 'll-need' },
         { label: 'In-flight per pod at target (L = λW)', value: '–', id: 'll-L' },
         { label: 'Requests shed during the evening', value: '–', id: 'll-shed' },
         { label: 'Minutes with p99 > 500 ms', value: '–', id: 'll-slo' },
       ])}`
    )}
  `;

  function wireLab3(root) {
    const $ = (s) => root.querySelector(s);
    const ids = ['s', 'c', 'u', 'b', 'm', 'r', 'd', 'w', 'p'];
    const fmtv = { s: (v) => v + ' ms', c: (v) => v + ' vCPU', u: (v) => v + '%', b: (v) => sim.fmt(+v) + ' req/s', m: (v) => v + '×', r: (v) => v + ' min', d: (v) => v + ' s', w: (v) => v + ' s', p: (v) => '+' + v + '%' };
    function run() {
      const V = {};
      ids.forEach((k) => {
        V[k] = +$('#ll-' + k).value;
        $('#ll-' + k + 'v').textContent = fmtv[k]($('#ll-' + k).value);
      });
      const pre = $('#ll-pre').checked;
      const capPod = (V.c * 1000) / V.s;
      const target = V.u / 100;
      const T = 3600,
        dt = 5;
      const spikeStart = 1800; // 30 min in
      const demand = (t) => {
        let m = 1;
        if (t >= spikeStart) m = 1 + (V.m - 1) * Math.min(1, (t - spikeStart) / (V.r * 60));
        if (t >= spikeStart + V.r * 60 + 900) m = Math.max(1, V.m - ((t - spikeStart - V.r * 60 - 900) / 600) * (V.m - 1));
        return V.b * m * (1 + 0.03 * Math.sin(t / 47));
      };
      const peakPods = Math.ceil((V.b * V.m) / (capPod * target));
      let ready = Math.ceil(V.b / (capPod * target));
      let desired = ready;
      const pending = []; // {at, n}
      const metricBuf = [];
      const dem = [], cap = [], p99s = [];
      let shed = 0, sloBad = 0;
      for (let t = 0; t < T; t += dt) {
        if (pre && t === spikeStart - 1800) {
          const floor = Math.ceil(peakPods * 1.25);
          if (floor > desired) {
            pending.push({ at: t + V.w, n: floor - desired });
            desired = floor;
          }
        }
        const d = demand(t);
        const capNow = ready * capPod;
        const rho = d / capNow;
        metricBuf.push(Math.min(1, rho));
        // HPA sees utilization from V.d seconds ago, acts every 30 s
        if (t % 30 === 0) {
          const seen = metricBuf[Math.max(0, metricBuf.length - 1 - Math.round(V.d / dt))];
          const want = Math.ceil((ready * seen) / target);
          const maxStep = Math.max(4, Math.ceil(desired * (V.p / 100)));
          if (want > desired) {
            const add = Math.min(maxStep, want - desired);
            pending.push({ at: t + V.w, n: add });
            desired += add;
          }
        }
        for (let k = pending.length - 1; k >= 0; k--) if (pending[k].at <= t) {
          ready += pending[k].n;
          pending.splice(k, 1);
        }
        const served = Math.min(d, capNow);
        shed += (d - served) * dt;
        const r = Math.min(0.99, served / capNow);
        const p99 = rho >= 1 ? 2000 : Math.min(2000, V.s * 1.5 + (V.s * 4.6) / (1 - r) / Math.max(1, Math.sqrt(V.c)));
        if (p99 > 500) sloBad += dt;
        if (t % 30 === 0) {
          dem.push(d);
          cap.push(capNow * target);
          p99s.push(p99);
        }
      }
      sim.lineChart($('#ll-c1'), {
        series: [
          { name: 'demand req/s', color: sim.colors.db, data: dem },
          { name: 'capacity @ target util', color: sim.colors.hit, data: cap },
        ],
        xLabel: '60 min (spike at 30 min)',
      });
      sim.lineChart($('#ll-c2'), { series: [{ name: 'approx p99 (ms)', color: sim.colors.miss, data: p99s }], yMax: 2100, fmtY: (v) => v.toFixed(0) + 'ms', xLabel: '60 min' });
      const set = (id, v, tone) => {
        const el = $('#' + id);
        el.querySelector('.stat-value').textContent = v;
        el.className = 'stat' + (tone ? ' stat-' + tone : '');
      };
      const W = (V.s * (1 + target / (V.c * (1 - target)))) / 1000; // CPU-bound approx of time in system at target, seconds
      set('ll-cap', sim.fmt(capPod) + ' req/s');
      set('ll-need', String(peakPods));
      set('ll-L', (capPod * target * W).toFixed(1));
      set('ll-shed', sim.fmt(shed), shed > 0 ? 'bad' : 'good');
      set('ll-slo', (sloBad / 60).toFixed(1), sloBad > 60 ? 'bad' : sloBad > 0 ? 'warn' : 'good');
    }
    root.querySelectorAll('[id^="ll-"]').forEach((el) => {
      if (el.tagName === 'INPUT') {
        el.addEventListener('input', run);
        el.addEventListener('change', run);
      }
    });
    run();
  }

  /* ------------------------------------------------------------------ */
  /* Hard questions                                                      */
  /* ------------------------------------------------------------------ */
  S.hard = () => `
    <h2>Staff-level hard questions</h2>
    ${c.details('Q1. "Why not make the supply index stateless by putting it in Redis Cluster?"', `
      <p>You can — and below ~100–200K pings/s it's often the right call. The costs at the top end: (1) every nearby-driver query becomes N network round trips or a Lua script, and the driver's status and position live in different structures, so the matcher does 2+ hops per candidate set;
      (2) Redis is single-threaded per shard, so a hot cell is still one CPU — you've moved the hot-shard problem, not removed it; (3) the matching logic wants to filter by vehicle type, heading, ETA hints and in-flight offers <i>while</i> scanning — that's computation next to data.
      In-process state gives ~10–50 µs scans and lets you co-locate dispatch decisions with the supply they use. You pay with membership, handoff and deploy complexity. A staff answer names the crossover and keeps the store behind an interface so you can move.</p>`)}
    ${c.details('Q2. "Consistent hashing gives minimal movement. Why do you still need bounded loads or cell splitting?"', `
      <p>Minimal movement is about <b>churn</b>, not <b>balance</b>. With V virtual nodes per member the ownership imbalance shrinks like 1/√V, but load also depends on <b>key popularity</b>: one airport cell at 18:00 can be 50× the median cell.
      No hash spreads a single key. Bounded-load hashing caps a node at (1+ε)× average by overflowing to the next node (costing affinity for those requests); cell splitting turns one hot key into 7 (H3 children) that hash independently. For stateful supply, splitting is better because overflow would send requests to a node that doesn't have the state.</p>`)}
    ${c.details('Q3. "How do you deploy a stateful ring of 200 supply nodes without degrading matching?"', `
      <ol><li><b>Surge first</b>: add the new-version node, warm it (join at weight 0, replay last ~10 s of pings for the cells it will own), then flip ownership.</li>
      <li><b>Then drain</b> one old node: hand off its cells to their next owners (warm via snapshot), keep forwarding for a grace period, then terminate.</li>
      <li>Batch size bounded by a <b>cells-in-motion budget</b> (e.g. ≤ 2% of cells moving at once) and by gossip convergence time.</li>
      <li>Roll per region/cell, off-peak, with automatic halt if match rate drops &gt; 0.5 pp in affected cells.</li></ol>
      <p>200 nodes × (warm 10 s + converge 5 s + grace 30 s) in batches of 4 ≈ 40 minutes. Alternatives: blue/green the entire ring (2× capacity for the deploy) for big protocol changes.</p>`)}
    ${c.details('Q4. "Least-connections is usually better than round robin. When is it catastrophically worse?"', `
      <p>When a backend fails <b>fast</b>. A node that returns 503 in 1 ms always has ~0 outstanding requests, so least-conn sends it the majority of traffic: a single broken pod turns into a large error rate.
      Also when many independent balancers share a stale view (herding: everyone picks the same "least loaded" node at once). Fixes: count errors as expensive (EWMA penalty), P2C sampling, outlier ejection on consecutive 5xx, and slow-start for new hosts. Try it in the lab.</p>`)}
    ${c.details('Q5. "What is the right timeout for the matching → supply call?"', `
      <p>Derive it, don't guess: the edge SLO for "request ride" is, say, 1.5 s p99 for the synchronous part. Budget it down the chain: edge 1.5 s → rider-API 1.3 s → matching 800 ms → supply <b>~100–150 ms</b> per try (supply p99 is ~20–40 ms normally).
      Set the per-try timeout at ~3–5× the callee's healthy p99, allow one retry to a different replica only if the remaining deadline allows, and propagate the deadline so supply can shed requests that will expire anyway. Revisit when the callee's p99 changes — timeouts are a living config.</p>`)}
    ${c.details('Q6. "Your connection gateway holds 600K sockets per node. How do you deploy it?"', `
      <p>Draining 600K sockets at once is a self-DDoS (TLS handshakes + auth on reconnect). Instead: mark node draining (no new upgrades), then send "reconnect" control frames to clients in <b>batches spread over 5–15 minutes</b> with client-side jitter;
      clients reconnect via the LB to other nodes. Budget the cluster for +1/N extra sockets and the handshake CPU (~1–2 ms CPU per TLS handshake with ECDHE → 600K handshakes ≈ 600–1,200 CPU-seconds, so spread over 10 min ≈ 1–2 cores). Session resumption (TLS tickets) cuts this sharply.
      Messages for a user during reconnect must be durable elsewhere (e.g., a per-user mailbox) so nothing is lost — see <a href="#/realtime-communication">real-time communication</a>.</p>`)}
    ${c.details('Q7. "How do you size a pod and the HPA target for a new stateless service?"', `
      <p>Load-test one pod to find the knee: the RPS where p99 starts rising sharply (often 65–75% CPU). Take ~60–70% of that as the per-pod planning number. Set HPA target on in-flight requests = λ_pod × W at that point (Little's law).
      Minimum replicas = enough for N+2 across zones at the trough; maximum = what the DB/downstreams can take (an HPA that can out-scale its database is a DDoS generator). Then verify the reaction time against the steepest historical ramp; if lag × ramp-rate exceeds headroom, add scheduled floors.</p>`)}
    ${c.details('Q8. "Ringpop membership is eventually consistent. Isn\'t that dangerous for dispatch?"', `
      <p>It is fine for <b>routing</b> and dangerous for <b>exclusivity</b>. Two nodes briefly both owning a cell means two matchers might both offer the same driver. That's prevented one layer down: the driver reservation is a CAS on the driver's state (or a single-writer per driver keyed by driver_id), and offers carry an <b>ownership epoch</b>; the driver app / trip service rejects a stale epoch.
      Alternatively use a strongly consistent shard map (etcd/ZooKeeper leases) for ownership and gossip only for liveness hints — slower to change, but with fencing. Choose by whether the cost of a double-offer (rare, recoverable) exceeds the cost of slower failover.</p>`)}
  `;

  const QUIZ = [
    { q: 'A ClusterIP Service fronts a gRPC server. You scale from 10 to 30 pods and the new pods get almost no traffic. Why?', options: ['HPA is misconfigured', 'kube-proxy balances TCP connections; gRPC multiplexes all calls on long-lived HTTP/2 connections', 'gRPC does not support more than 10 servers', 'Readiness probes are failing'], answer: 1, explain: 'Use per-request L7 balancing (Envoy / client-side LB) and MaxConnectionAge on servers.' },
    { q: 'Three layers each retry up to 2 extra times on timeout. Worst-case load multiplier on the bottom service?', options: ['3×', '6×', '9×', '27×'], answer: 3, explain: '(1+2)³ = 27. Retry at one layer with a budget.' },
    { q: 'Which load-balancing algorithm is most robust to a slow-but-healthy node with many independent balancers?', options: ['Round robin', 'Global least connections', 'Power of two choices on a latency-weighted score (peak-EWMA)', 'Random'], answer: 2, explain: 'P2C avoids herding; EWMA routes around slowness that health checks do not see.' },
    { q: 'What does Ringpop provide out of the box?', options: ['Strongly consistent leader election and state replication', 'SWIM-style gossip membership, a consistent hash ring, and request forwarding to the key owner', 'A distributed database', 'An L4 load balancer'], answer: 1, explain: 'State transfer/handoff and exclusivity (CAS/fencing) remain the application\'s job.' },
    { q: 'A node joins the supply ring and matches fail for ~5 s in the cells it took over. Best fix?', options: ['Lower gossip interval', 'Join at weight 0, warm state (snapshot/replay) for future cells, then flip ownership; old owner forwards during a grace period', 'Use more virtual nodes', 'Restart the ring'], answer: 1, explain: 'Ownership must move after state, not before.' },
    { q: 'Little\'s law: a pod handles 800 req/s with mean latency 50 ms. Average in-flight requests?', options: ['16', '40', '400', '4,000'], answer: 1, explain: 'L = λW = 800 × 0.05 = 40.' },
    { q: 'A liveness probe checks the database. The DB blips for 20 s. What happens?', options: ['Nothing', 'All pods restart together, return cold and cause a connection storm that re-breaks the DB', 'Only readiness fails', 'Kubernetes pauses traffic gracefully'], answer: 1, explain: 'Liveness = the process only. Dependencies belong (carefully) in readiness.' },
    { q: 'Average CPU is 40% but p99 shows 90 ms steps; GOMAXPROCS=96 in a 2-CPU-limit container. Cause?', options: ['Network jitter', 'CFS throttling: threads exhaust the quota early in each 100 ms period', 'Slow disk', 'DNS'], answer: 1, explain: 'Set GOMAXPROCS to the quota (automaxprocs) or remove CPU limits for latency-critical pods.' },
    { q: 'Why is the suspicion timeout in a SWIM ring not simply "as low as possible"?', options: ['It must be a prime number', 'Lower timeouts increase false positives; in stateful systems each false positive moves cells (cold) twice — out and back', 'Lower timeouts increase gossip bandwidth', 'It doesn\'t matter'], answer: 1, explain: 'Set it above the worst healthy pause and add a hold-down before rebalancing.' },
  ];

  const TAKEAWAYS = [
    'Classify each service: <b>stateless</b> (any instance, seconds to scale) vs <b>stateful</b> (key-routed, scaling = re-partitioning with warm handoff).',
    'Know the unit your balancer balances: L4 = connections, L7 = requests. gRPC/HTTP/2 over L4 = imbalance; fix with per-request LB + MaxConnectionAge.',
    'Default to <b>P2C over peak-EWMA × in-flight</b>; penalize errors so fail-fast nodes don\'t attract traffic; add outlier ejection capped at ~20–33%.',
    'Ringpop = SWIM gossip + consistent hash ring + forwarding. It gives routing, not exclusivity or state transfer — use CAS/fencing and warm-before-own.',
    'Separate failure <b>detection</b> from rebalancing <b>action</b>: suspicion timeout > worst healthy pause, hold-down timers, fix GC/throttling.',
    'Retries are load: retry at one layer, with a budget (10–20%), jittered backoff, idempotency keys and deadline propagation.',
    'Size with Little\'s law (L = λW) and plan at ~60% of the knee; scale on in-flight/queue signals; pre-scale for predictable peaks — reactive HPA is minutes late.',
    'Deploys are the #1 change risk: canary by city/cell with business-metric gates, freeze during peaks, and treat config like code.',
  ];

  CA.register({
    id: 'application-scaling',
    section: 'journey',
    order: 50,
    title: 'Application Tier Scaling: Nodes, Load Balancing & Stateful Services',
    level: 'Advanced',
    minutes: 70,
    labs: 3,
    tags: ['load balancing', 'P2C', 'EWMA', 'consistent hashing', 'Ringpop', 'SWIM', 'autoscaling', 'gRPC', 'retries', 'Little\'s law', 'deployments'],
    summary: 'Stateless vs stateful services at Uber, L4/L7 and P2C/EWMA balancing, outlier ejection and draining, Ringpop (SWIM + hash ring + forwarding) and warm handoff, autoscaling lag, retry budgets, gRPC pitfalls, and safe rollouts — with a load-balancer simulator, a gossip ring lab and a Little\'s-law/HPA lab.',
    render(root, ctx) {
      root.innerHTML =
        S.style() +
        S.intro() +
        S.dialogue() +
        S.stateful() +
        S.l4l7() +
        S.algos() +
        S.health() +
        S.sticky() +
        S.ringpop() +
        S.geoShard() +
        S.autoscale() +
        S.little() +
        S.resilience() +
        S.grpc() +
        S.deploy() +
        S.sizing() +
        S.scenarios() +
        S.lab1() +
        S.lab2() +
        S.lab3() +
        S.hard() +
        c.quiz(QUIZ) +
        c.takeaways(TAKEAWAYS);
      wireLab1(root, ctx);
      wireLab2(root, ctx);
      wireLab3(root, ctx);
    },
  });
})();
