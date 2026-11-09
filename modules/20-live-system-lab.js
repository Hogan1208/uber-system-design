(function () {
  const { c, sim } = CA;

  /* ------------------------------------------------------------------ static city model (mirrors server/lib/city.js) */
  const W = 48,
    H = 40;
  const RIVER = [29, 29, 30, 30, 30, 31, 31, 31, 31, 31, 31, 31, 31, 31, 31, 31, 31, 30, 30, 30, 29, 29, 28, 28, 28, 27, 27, 27, 27, 27, 27, 27, 27, 27, 27, 27, 27, 28, 28, 28];
  const BRIDGES = [4, 14, 25, 35];
  const HOT = [
    { name: 'Downtown', x: 17, y: 22, w: 3 },
    { name: 'Mission', x: 22, y: 12, w: 2 },
    { name: 'Stadium', x: 40, y: 10, w: 1 },
    { name: 'Airport', x: 44, y: 35, w: 1 },
    { name: 'Sunset', x: 6, y: 16, w: 1 },
  ];
  const STATE_COLORS = ['#22c55e', '#facc15', '#38bdf8', '#a855f7', '#475569', '#334155']; // idle, offered, en-route, on-trip, offline, stale

  const ARCH = String.raw`
                       ┌──────────────────── node server/index.js  (:7070, zero npm deps) ────────────────────┐
 browser / dashboard ──┤ static platform files            SSE /api/stream (keyframe + deltas, ~5 frames/s)      │
 loadgen (HTTP) ───────┤ Router: REST + CORS + Idempotency-Key                                                   │
 simulator (direct) ───┤   │                                                                                     │
                       │   ├─▶ location  ── seq dedupe, stale eviction ──▶ geo-index (hex cell → Set<driver>)     │
                       │   ├─▶ pricing   ── demand/supply per cell → smoothed surge; HMAC-signed quotes (TTL)     │
                       │   ├─▶ eta       ── A* on road grid (river + 4 bridges), cached per cell pair             │
                       │   ├─▶ trips     ── state machine + version (OCC) + idempotency + OUTBOX                  │
                       │   │       └──▶ bus "ride-requests" (8 partitions) ──▶ matching shard 0..3 (consumer group)│
                       │   │                 candidates → ETA rank → offer (10 s) → accept → CAS assign             │
                       │   └─▶ payments  ── authorize / capture, retries + idempotency keys, fake PSP (chaos)     │
                       │ lib/net (fake network: latency, partitions) · metrics (p50/p95/p99, QPS, lag) · traces  │
                       └─────────────────────────────────────────────────────────────────────────────────────────┘

 Docker mode:  loadgen ─▶ nginx :7080 ─┬─▶ ingest ×K  (Lua: seq check + GEOADD)  ─┐
                                       └─▶ api ×N (stateless) ─────────────────────┼─▶ Redis  (geo, locks, idempotency, surge counters)
                                                                                   └─▶ Postgres (trips with version, outbox → Redis Stream)`;

  CA.register({
    id: 'live-system-lab',
    section: 'lab',
    order: 200,
    title: 'Live Lab: Run a Mini-Uber & Scale It',
    level: 'Advanced',
    minutes: 45,
    labs: 1,
    tags: ['hands-on', 'load testing', 'chaos', 'docker', 'scaling', 'observability'],
    summary: 'Start a real mini-Uber backend with one command, watch thousands of drivers live, find the latency knee with a load ladder, break it with chaos, then scale it out with Docker.',
    render(root, ctx) {
      root.innerHTML = `
<style>
  .m-live-system-lab .ll-status { display:flex; align-items:center; gap:.6rem; flex-wrap:wrap; margin:.25rem 0 .6rem; }
  .m-live-system-lab .ll-dot { width:.7rem; height:.7rem; border-radius:50%; background:#64748b; display:inline-block; }
  .m-live-system-lab .ll-dot.on { background:#22c55e; box-shadow:0 0 8px #22c55e; }
  .m-live-system-lab .ll-dot.off { background:#f59e0b; }
  .m-live-system-lab .ll-offline { border:1px dashed #f59e0b; border-radius:8px; padding:.5rem .75rem; margin:.4rem 0; font-size:.9rem; }
  .m-live-system-lab .ll-grid { display:grid; grid-template-columns: minmax(0,3fr) minmax(0,2fr); gap:.75rem; }
  @media (max-width: 900px) { .m-live-system-lab .ll-grid { grid-template-columns: 1fr; } }
  .m-live-system-lab canvas#ll-map { height: 360px; background:#0b1220; border-radius:8px; }
  .m-live-system-lab canvas#ll-chart { height: 170px; }
  .m-live-system-lab .ll-legend { display:flex; gap:.8rem; flex-wrap:wrap; font-size:.8rem; margin:.3rem 0; }
  .m-live-system-lab .ll-legend i { display:inline-block; width:.65rem; height:.65rem; border-radius:50%; margin-right:.3rem; vertical-align:middle; }
  .m-live-system-lab .ll-btns { display:flex; flex-wrap:wrap; gap:.35rem; margin:.4rem 0; }
  .m-live-system-lab .stats .stat-value { font-size:1.05rem; }
  .m-live-system-lab #ll-log { max-height: 150px; }
</style>

<h2>Why a running system beats another diagram</h2>
<p>Every other module explains a piece of Uber. This one lets you <b>run</b> all the pieces together: a real HTTP backend with
location ingestion, a hexagonal geo index, sharded matching with offers and timeouts, A* ETAs over a city with a river,
surge pricing with signed quotes, a trip state machine with an outbox feeding a Kafka-like bus, and payments against a flaky
fake PSP. A simulator drives 1 → 6 000 cars through it, a load generator pushes it from <b>1 to 40 000 requests/s</b> until it
breaks, and a Docker mode puts nginx in front of N stateless replicas sharing Redis and Postgres.</p>
<p>Staff-level design is about <i>numbers you have seen</i>: where the knee is, what fails first, what a retry storm looks like.
These are the numbers measured on a laptop while building the lab:</p>
${c.stats([
  { label: 'single process, clean (p99 19 ms)', value: '20k req/s', tone: 'good' },
  { label: 'knee: p99 at 30k offered', value: '8.7 s', tone: 'bad' },
  { label: 'Docker 1 → 4 api replicas, saturated', value: '~11k → ~28k', tone: 'good' },
  { label: 'double dispatch: locks off vs on', value: '321 vs 0', tone: 'warn' },
  { label: 'double charges: no idempotency vs with', value: '82 vs 0', tone: 'warn' },
  { label: 'errors when an api replica is SIGKILLed', value: '0', tone: 'good' },
])}

<h2>Start it (one command)</h2>
${c.tabs([
  {
    label: 'Single process (zero deps)',
    html: `${c.code(
      `# from the repo root — Node 20+, no npm install
node server/index.js                       # http://localhost:7070  (serves this whole platform too)
open http://localhost:7070/server/dashboard.html

# variants
node server/index.js --drivers 2000 --rider-rate 20
node server/index.js --no-sim              # API only, for clean load tests
PORT=7171 node server/index.js --transport http   # simulator calls the API over real HTTP`,
      { lang: 'bash', title: 'run the mini-Uber' }
    )}
    <p>The page you are reading connects to <span class="mono">/api/stream</span> automatically when the server is up (same origin,
    or <span class="mono">http://localhost:7070</span> thanks to <span class="mono">Access-Control-Allow-Origin: *</span>).</p>`,
  },
  {
    label: 'Load generator',
    html: c.code(
      `node server/loadgen.js --drivers 5000 --riders-per-sec 200 --duration 60   # steady load
node server/loadgen.js --ladder                                              # 1 → 10 → … → 40 000 req/s, prints the knee
node server/loadgen.js --ladder --levels 100,1000,5000 --mix loc:85,nearby:8,estimate:4,ride:3
node server/loadgen.js --scenario race --drivers 20 --concurrency 400        # double-dispatch race`,
      { lang: 'bash', title: 'open-loop load, latency percentiles, knee detection' }
    ),
  },
  {
    label: 'Distributed (Docker)',
    html: c.code(
      `cd server/docker
docker compose up -d --build --scale api=1          # nginx :7080 → api×1, ingest×2, redis, postgres
docker compose run --rm loadgen --ladder --target http://lb --mix nearby:45,estimate:45,ride:10
docker compose up -d --scale api=4                  # same ladder again → compare
LOCKS=off docker compose up -d --scale api=4 api    # remove dispatch locks
docker compose run --rm loadgen --scenario race --drivers 20 --concurrency 400 --target http://lb
docker compose down -v
./run-demo.sh --down                                # or: everything above, scripted`,
      { lang: 'bash', title: 'horizontal scaling for real' }
    ),
  },
])}

<h2>Live mini-dashboard</h2>
${c.lab(
  'Mini-Uber, live',
  'Connects to the running server and streams its state over Server-Sent Events. If the server is not running, a lightweight in-browser version of the same simulation runs instead so you can still explore.',
  `<div class="ll-status"><span class="ll-dot" id="ll-dot"></span><b id="ll-mode">Connecting…</b><span class="muted small" id="ll-where"></span></div>
   <div id="ll-offline" class="ll-offline" style="display:none">
     <b>Server offline — start it with <span class="mono">node server/index.js</span></b> (then reload this page, or it reconnects automatically within a few seconds).
     Meanwhile you are looking at an <b>in-browser fallback simulation</b>: same city, same states, greedy/batched matching, surge, a killable shard — but no real HTTP, bus or PSP.
   </div>
   <div class="ll-grid">
     <div>
       <canvas id="ll-map"></canvas>
       <div class="ll-legend">
         <span><i style="background:${STATE_COLORS[0]}"></i>idle</span><span><i style="background:${STATE_COLORS[1]}"></i>offered</span>
         <span><i style="background:${STATE_COLORS[2]}"></i>en route</span><span><i style="background:${STATE_COLORS[3]}"></i>on trip</span>
         <span><i style="background:#f8fafc"></i>waiting rider</span><span><i style="background:rgba(239,68,68,.6);border-radius:2px"></i>surge</span>
       </div>
     </div>
     <div>
       ${c.stats([
         { label: 'drivers idle / busy', value: '–', id: 'll-s-drivers' },
         { label: 'ride requests/s', value: '–', id: 'll-s-req' },
         { label: 'location pings/s', value: '–', id: 'll-s-loc' },
         { label: 'match p50 / p99', value: '–', id: 'll-s-match' },
         { label: 'match rate', value: '–', id: 'll-s-rate' },
         { label: 'max surge', value: '–', id: 'll-s-surge' },
         { label: 'dispatch lag (msgs)', value: '–', id: 'll-s-lag' },
         { label: 'payment success', value: '–', id: 'll-s-pay' },
       ])}
       <canvas id="ll-chart"></canvas>
     </div>
   </div>
   <div class="ll-btns">
     <button class="btn btn-sm" data-ll="preset:small">25 drivers</button>
     <button class="btn btn-sm" data-ll="preset:city">300 drivers</button>
     <button class="btn btn-sm" data-ll="preset:busy">2 000 drivers</button>
     <button class="btn btn-sm btn-primary" data-ll="concert">🎤 Concert ends</button>
     <button class="btn btn-sm" data-ll="batch" id="ll-batch">Matching: greedy</button>
     <button class="btn btn-sm btn-danger" data-ll="kill">Kill matcher shard-1</button>
     <button class="btn btn-sm btn-good" data-ll="revive">Revive shard-1</button>
     <button class="btn btn-sm btn-danger" data-ll="psp">PSP 30% timeouts</button>
     <button class="btn btn-sm btn-danger" data-ll="eta">ETA +400 ms</button>
     <button class="btn btn-sm btn-ghost" data-ll="reset">Clear chaos</button>
   </div>
   <div id="ll-log"></div>
   <p class="small muted">Full dashboard (service map, bus lag per partition, request traces): <a id="ll-dash-link" href="http://localhost:7070/server/dashboard.html" target="_blank" rel="noopener">/server/dashboard.html</a></p>`
)}

<h2>Architecture of the mini-Uber</h2>
${c.diagram(ARCH, 'Single-process mode: every box is a separate module in server/services, talking through a fake network (lib/net) and an in-process Kafka-like bus (lib/bus). Docker mode: the same code, MODE=api / MODE=ingest, with state moved to Redis and Postgres.')}
${c.table(
  ['Server component', 'What it really does', 'Deep-dive module'],
  [
    ['<span class="mono">services/location.js</span>', 'GPS pings with per-driver sequence numbers (drops duplicates and out-of-order), evicts drivers silent &gt; 15 s, publishes to <span class="mono">driver-locations</span>.', '<a href="#/location-ingestion">Location ingestion</a>'],
    ['<span class="mono">services/geo-index.js</span>', 'Hex cells (450 m, ≈ H3 res 8): <span class="mono">cell → Set&lt;driver&gt;</span>; k-ring search grows until enough candidates.', '<a href="#/geospatial-indexing">Geospatial indexing</a>'],
    ['<span class="mono">services/matching.js</span>', '4 shards own bus partitions; candidates → ETA rank → offer with timeout → accept → CAS on driver version. Greedy or batched (Hungarian). Shard death → rebalance after a session timeout.', '<a href="#/matching-dispatch">Matching &amp; dispatch</a>'],
    ['<span class="mono">services/eta.js</span>', 'A* on a 48×40 road grid with arterials, a river and 4 bridges; cell-pair cache; straight-line fallback on timeout.', '<a href="#/eta-routing-maps">ETA, routing &amp; maps</a>'],
    ['<span class="mono">services/pricing.js</span>', 'Sliding-window demand vs idle supply per cell → smoothed, capped multiplier; HMAC-signed quotes with TTL.', '<a href="#/surge-pricing">Surge pricing</a>'],
    ['<span class="mono">services/trips.js</span>', 'State machine, optimistic concurrency, idempotency keys (same key → same trip, different body → 422), transactional outbox.', '<a href="#/trip-lifecycle">Trip lifecycle</a>'],
    ['<span class="mono">services/payments.js</span>', 'Authorize/capture with retries; idempotency keys sent to a PSP that fails, times out (charged but response lost!) or goes down.', '<a href="#/payments-ledger">Payments &amp; ledger</a>'],
    ['<span class="mono">lib/bus.js</span>, <span class="mono">stream.js</span>', 'Partitions, consumer groups, committed offsets, lag, redelivery, fencing; SSE deltas to browsers.', '<a href="#/caching-and-queues">Caching &amp; queues</a>, <a href="#/realtime-communication">Real-time</a>'],
    ['<span class="mono">loadgen.js</span>, <span class="mono">docker/</span>', 'Open-loop ladder (no coordinated omission), nginx + replicas + Redis locks + Postgres OCC.', '<a href="#/scaling-journey">Scaling journey</a>, <a href="#/application-scaling">App scaling</a>'],
  ]
)}

<h2>Guided experiments</h2>
<p>Each experiment is a question an interviewer could ask — run it, look at the number, then read the "why".</p>
${c.steps([
  {
    title: 'Find the knee with --ladder',
    html: `<p><b>Do:</b> <span class="mono">node server/index.js --drivers 1500 --rider-rate 15</span>, then <span class="mono">node server/loadgen.js --ladder</span>.</p>
    <p><b>Observe:</b> p99 stays at 2–4 ms from 1 to 10 000 req/s, is 19 ms at 20 000, and jumps to <b>8.7 s</b> at 30 000 (achieved 28.8k, 3 % errors).
    At 40 000 offered the server achieves only <b>24k</b> — <i>less</i> than at 30k — with 25 % errors. CPU ≈ one full core, event-loop delay climbing.</p>
    <p><b>Why:</b> queueing delay grows like ρ/(1−ρ): nothing visible until ~80 % utilisation, then a cliff. Past saturation, work is wasted on requests that will time out anyway, so goodput falls (congestion collapse). Plan capacity at 60–70 % of the knee and shed load explicitly beyond it.</p>`,
  },
  {
    title: 'Batch vs greedy matching',
    html: `<p><b>Do:</b> toggle <i>Matching: batch</i> (2 s window). Watch <span class="mono">batchVsGreedy</span> in <span class="mono">/api/summary</span> and time-to-offer.</p>
    <p><b>Observe:</b> on the same batches, the Hungarian assignment had <b>1.6 % lower total pickup ETA</b> than greedy (500 drivers, 10 req/s), while time-to-offer p50 went from 6 ms to ~1.1 s.</p>
    <p><b>Why:</b> greedy is optimal per request, not for the marketplace. 1–3 % of pickup time is thousands of driver-hours per day at Uber scale — worth a second of latency. The gain grows with contention, so the window can be adaptive (wider in dense, contended cells).</p>`,
  },
  {
    title: 'Kill a matcher shard mid-offer',
    html: `<p><b>Do:</b> press <i>Kill matcher shard-1</i>.</p>
    <p><b>Observe:</b> partitions 1 and 5 stall, dispatch lag climbs, 5 offers are orphaned; after the 5 s session timeout the group rebalances (<span class="mono">[0,3,6] [1,4,7] [2,5]</span>), 14 messages are <b>redelivered</b>, match p99 goes 2.9 s → 6.8 s, then recovers.</p>
    <p><b>Why:</b> at-least-once delivery means duplicates after failover, so matching must be idempotent (trip state + CAS make a redelivered request a no-op). The session timeout trades detection speed against false failovers during GC pauses.</p>`,
  },
  {
    title: 'PSP timeouts with and without idempotency',
    html: `<p><b>Do:</b> <i>PSP 30% timeouts</i>, then <span class="mono">POST /api/config {"paymentIdempotency": false}</span>.</p>
    <p><b>Observe:</b> without idempotency <b>82 double charges</b> out of 85 timeouts in ~40 s; with idempotency <b>0</b> (76 timeouts).</p>
    <p><b>Why:</b> a timeout is <i>unknown outcome</i>, not failure — the PSP may have charged the card. Retrying with the same key returns the original result instead of charging again.</p>`,
  },
  {
    title: 'Concert surge',
    html: `<p><b>Do:</b> press <i>Concert ends</i>.</p>
    <p><b>Observe:</b> requests jump to ~160/s around the stadium, surge hits ~3.9× with a ring of surging cells, idle drivers drift toward it, match p99 rises to ~6 s.</p>
    <p><b>Why:</b> surge is a feedback controller; smoothing and caps stop oscillation, signed quotes with a TTL make the price the rider accepted the price they pay.</p>`,
  },
  {
    title: 'Scale API replicas in Docker',
    html: `<p><b>Do:</b> the Docker tab above: ladder with <span class="mono">--scale api=1</span>, then <span class="mono">--scale api=4</span> (each replica limited to 1 CPU).</p>
    <p><b>Observe:</b> 1 replica: clean to 8k req/s, knee at 8–12k, saturates at ~11–13k with 10–19 % errors and the replica at 100 % CPU. 4 replicas: clean to 12k, ~27–30k at saturation with 0 errors at 24k offered, traffic split 25 % each.
    SIGKILL one replica during a 5.6k req/s run: <b>0 errors</b>, p99 &lt; 11 ms.</p>
    <p><b>Why:</b> stateless replicas scale nearly linearly until the <i>shared</i> tier (one Redis, one Postgres, the LB, the load generator) becomes the bottleneck — at 4 replicas the replicas were only ~65 % busy at the knee. The next 10× is about sharding state, not adding replicas.</p>`,
  },
  {
    title: 'Disable Redis locks → double dispatch',
    html: `<p><b>Do:</b> race 400 concurrent ride requests for 20 drivers parked on one corner, with <span class="mono">LOCKS=on</span> then <span class="mono">LOCKS=off</span>.</p>
    <p><b>Observe:</b> locks on: 20 assignments, <b>0</b> double dispatches. Locks off: 341 assignments, <b>321</b> double dispatches. Even 1 replica without locks: 279; even with zero artificial delay: 103.</p>
    <p><b>Why:</b> "read driver free → hop → write busy" is check-then-act. Async I/O interleaves requests even within one process. Make the write conditional (CAS / Lua / constraint) or hold a lock — and remember lock TTLs need fencing tokens.</p>`,
  },
])}

${c.scenario({
  title: 'Two riders, one car: double dispatch across API replicas',
  severity: 'critical',
  context: 'You scaled the dispatch API from 1 to 4 stateless replicas behind nginx. Each request reads "is this driver free?" from Redis, computes an ETA, then marks the driver busy.',
  symptoms: ['Drivers receive two trips at once; riders see a car that never comes', 'Only under load — never reproduces in a single-request test', 'In the lab: doubleDispatch = 321 with 400 requests for 20 drivers'],
  rootCause: 'Check-then-act without atomicity. Between the read and the write (a network hop, an ETA call) another request — on another replica, or the same one — reads the same "free" state.',
  impact: 'Broken trips, cancellations, support contacts, driver distrust; at peak (concert ends) the race window is hit thousands of times per minute.',
  solutions: [
    {
      name: 'Distributed lock per driver',
      how: 'SET lock:driver:{id} token NX PX 2000 before the check; release with compare-and-delete (Lua) so you never delete another holder’s lock.',
      code: { lang: 'js', title: 'server/distributed/api-mode.js (simplified)', code: `const got = await redis.set('lock:driver:' + id, token, 'PX', 2000, 'NX');
if (got !== 'OK') continue;                      // someone else is dispatching this driver
try {
  if (await redis.exists('busy:driver:' + id)) continue;
  await computeEta();                            // the race window
  const prev = await redis.set('busy:driver:' + id, tripId, 'PX', TRIP_TTL, 'GET');
  if (prev) await redis.incr('stats:double_dispatch');  // stays 0 with locks
} finally {
  await redis.compareDel('lock:driver:' + id, token);
}` },
      pros: ['Easy to add to existing code', 'Works across replicas and languages'],
      cons: ['TTL vs GC pause: a paused holder can outlive its lock — needs fencing tokens', 'Extra round trips; contention under hot spots'],
      when: 'When the critical section spans several calls and you cannot express it as one conditional write.',
    },
    {
      name: 'Conditional write (CAS) on the driver record',
      how: 'Keep a version on the driver; the assignment is UPDATE … WHERE version = v (or a Lua script / SET NX on the busy key). The loser gets 0 rows and tries the next candidate.',
      code: { lang: 'sql', title: 'optimistic concurrency', code: `UPDATE drivers SET status = 'assigned', trip_id = $2, version = version + 1
 WHERE id = $1 AND status = 'available' AND version = $3;   -- 0 rows ⇒ lost the race` },
      pros: ['No lock lifetime problems', 'One round trip; the single-process lab gets 0 double dispatch with CAS vs 389 without'],
      cons: ['Retries under heavy contention', 'Needs all writers to respect the version'],
      when: 'Default choice for "claim a resource" — Uber-style dispatch claims the driver atomically in the store that owns driver state.',
    },
  ],
  takeaway: 'Scaling out turns every hidden read-modify-write into a distributed race. Make the claim atomic; locks are the fallback, not the first tool.',
})}

${c.scenario({
  title: 'PSP timeout → retry → customer charged twice',
  severity: 'high',
  context: 'Capture at trip end calls the payment provider with a 2 s timeout and retries up to 3 times.',
  symptoms: ['Support tickets: "charged twice for one ride"', 'Spikes exactly when the PSP is slow, not when it is down', 'Lab: 82 double charges out of 85 timeouts with idempotency disabled'],
  rootCause: 'A timeout is an unknown outcome. The PSP processed the first capture; the response was lost; the retry created a second charge.',
  impact: 'Refund costs, chargebacks, regulatory exposure, brand damage.',
  solutions: [
    {
      name: 'Idempotency key per payment intent',
      how: 'Derive the key from (tripId, operation) and send it on every attempt; the PSP returns the stored result for a repeated key.',
      pros: ['Retries become safe', 'Lab: 0 double charges at 30 % timeouts'],
      cons: ['Keys must be stored and outlive the retry horizon', 'Body must not change between attempts (lab: 422 if it does)'],
      when: 'Always, for any money-moving call.',
    },
    {
      name: 'Reconciliation',
      how: 'Compare your ledger with PSP settlement reports daily and auto-refund duplicates.',
      pros: ['Catches what idempotency misses (bugs, PSP faults)'],
      cons: ['Detects after the fact — the customer already saw it'],
      when: 'In addition to idempotency, never instead of it.',
    },
  ],
  takeaway: 'Retries without idempotency turn latency incidents into money incidents.',
})}

<h2>Inside the hot paths</h2>
${c.tabs([
  {
    label: 'Ingest: one atomic Lua call per ping',
    html: c.code(
      `-- KEYS: driver:{id}, geo:drivers, drivers:lastseen   ARGV: id, lng, lat, seq, now
local last = tonumber(redis.call('HGET', KEYS[1], 'seq') or '-1')
local seq = tonumber(ARGV[4])
if seq == nil then seq = last + 1 end
if seq <= last then return {0, last} end          -- duplicate / out of order: drop
redis.call('HSET', KEYS[1], 'seq', seq, 'lat', ARGV[3], 'lng', ARGV[2], 'ts', ARGV[5])
redis.call('GEOADD', KEYS[2], ARGV[2], ARGV[3], ARGV[1])
redis.call('ZADD', KEYS[3], ARGV[5], ARGV[1])      -- for staleness eviction
return {1, seq}`,
      { lang: 'lua', title: 'server/distributed/ingest-mode.js' }
    ),
  },
  {
    label: 'nginx: failover that is safe',
    html: c.code(
      `upstream api { zone api 256k; server api:7070 resolve max_fails=1 fail_timeout=3s; keepalive 256; }
proxy_connect_timeout 500ms;
# retry on another replica — POSTs too, which is only safe because rides carry an
# Idempotency-Key and pings carry sequence numbers
proxy_next_upstream error timeout http_502 http_503 non_idempotent;
proxy_next_upstream_tries 3;`,
      { lang: 'conf', title: 'server/docker/nginx.conf' }
    ),
  },
  {
    label: 'Outbox in one statement',
    html: c.code(
      `WITH u AS (UPDATE trips SET state = $2, version = version + 1
            WHERE id = $1 AND version = $3 RETURNING *),
     e AS (INSERT INTO outbox (trip_id, type, payload)
            SELECT id, $2, jsonb_build_object('servedBy', $4::text) FROM u)
SELECT * FROM u;   -- 0 rows ⇒ 409 version_conflict; relay: SELECT … FOR UPDATE SKIP LOCKED → XADD`,
      { lang: 'sql', title: 'server/distributed/api-mode.js' }
    ),
  },
])}

<h2>What is simplified vs production</h2>
${c.table(
  ['In the lab', 'At Uber scale', 'Why it matters in the interview'],
  [
    ['One process; services are modules; <span class="mono">lib/net</span> fakes latency and partitions', 'Thousands of services, RPC, service mesh, real partial failures', 'Say which calls are on the critical path and what their timeouts/fallbacks are'],
    ['One in-memory hex index', 'H3 index sharded by cell across a ring of nodes, replicated', 'Shard by geography, but plan for hot cells (stadium, airport)'],
    ['In-process bus with partitions and consumer groups', 'Kafka clusters with replication, ISR, retention, mirroring across regions', 'Lag is the SLO of async pipelines; consumers must be idempotent'],
    ['A* on ~2 000 nodes with a pair cache', 'Contraction hierarchies on millions of edges + live traffic + ML corrections', 'ETA is the ranking signal for matching and pricing — its latency budget is tiny'],
    ['Surge from per-cell counters', 'Streaming jobs per H3 cell, forecasting, experiments, regulation', 'Control loop stability (smoothing, caps) and fairness'],
    ['Fake PSP, in-memory ledger', 'Multiple PSPs, double-entry ledger, reconciliation, PCI isolation', 'Unknown outcomes + idempotency + reconciliation'],
    ['Docker: one Redis, one Postgres, one nginx', 'Sharded, replicated stores; multi-region active-active; global LB', 'The 4-replica knee moved to the shared tier — the next 10× is sharding'],
    ['Loadgen on the same laptop', 'Dedicated load fleets, shadow traffic, region-level game days', 'Measure with open-loop load; closed-loop hides queueing'],
  ]
)}

<h2>Using these numbers in an interview</h2>
${c.dialogue(
  [
    { who: 'i', text: 'You said a single node handles the location ingest. How many updates per second is that, really?' },
    { who: 'bad', text: '"Node is fast, probably a million."' },
    { who: 'c', text: 'I have measured a toy version: one Node process doing JSON parse, seq dedupe and a hex-index move held ~20k req/s at p99 19 ms on one core, and fell over between 20 and 30k — p99 went to 8.7 s. Production code with protobuf and batching might do 3–5× better per core. For 1M drivers pinging every 4 s, that is 250k/s, so I plan for ~25–50 cores of ingest at 60 % utilisation, sharded by driver id, plus headroom for reconnect storms.' },
    { who: 'good', text: 'Grounded in a measurement, honest about the gap to production, converts to capacity with a utilisation target, and names the failure mode (reconnect storm) that sizes the headroom.' },
    { who: 'i', text: 'Two dispatchers pick the same driver. What happens?' },
    { who: 'c', text: 'Without an atomic claim, both win — in my lab 400 concurrent requests for 20 drivers produced 321 double dispatches with locks off, and 0 with a per-driver lock. I would rather make the claim itself conditional — a CAS on the driver version in the store that owns driver state — because a lock with a TTL can be outlived by a GC pause unless I add fencing tokens.' },
    { who: 'note', text: 'Interviewers love "I measured X" — but only if you then explain why production differs. Never present a laptop number as a production number.' },
    { who: 'i', text: 'Your p99 is fine at 10k QPS. Why not run at 25k?' },
    { who: 'c', text: 'Because the knee is a cliff, not a slope: at 20k p99 was 19 ms, at 30k it was 8.7 s and goodput dropped. I would cap at ~60–70 % of the measured knee, autoscale on CPU and queue depth, and shed low-priority work (nearby-car polling) before ride requests.' },
  ],
  'Turning lab numbers into staff-level answers'
)}

${c.quiz([
  {
    q: 'In the ladder, 40k req/s offered achieved only 24k — less than at 30k. What is the best explanation?',
    options: ['The load generator is broken', 'Congestion collapse: past saturation, CPU is spent on requests that time out, so goodput falls', 'Node.js garbage collection is disabled at high load', 'nginx rate-limits at 25k'],
    answer: 1,
    explain: 'Queues grow without bound past saturation; work on doomed requests lowers useful throughput. Load shedding and admission control keep goodput near the knee.',
  },
  {
    q: 'With LOCKS=off, even a single API replica produced 279 double dispatches. Why?',
    options: ['Redis is not single-threaded', 'Async I/O interleaves concurrent requests between the read and the write inside one process', 'nginx duplicated the requests', 'Postgres OCC is broken'],
    answer: 1,
    explain: 'Check-then-act is racy whenever there is an await between the check and the act — no second machine required.',
  },
  {
    q: 'Going from 1 to 4 API replicas moved saturated throughput from ~11k to ~28k, not 44k. What most likely limits it?',
    options: ['The shared tier: one Redis, one Postgres, the LB and the load generator', 'Docker networking is single-threaded', 'Replicas cannot share a port', 'JavaScript cannot use more than one core'],
    answer: 0,
    explain: 'Replica CPU was only ~65 % at the 4-replica knee. Stateless tiers scale until a shared dependency saturates — the next step is sharding state.',
  },
  {
    q: 'Why does the lab retry POST /api/rides through nginx (non_idempotent) safely?',
    options: ['POST is idempotent by HTTP spec', 'Each ride request carries an Idempotency-Key: a replay returns the original trip', 'nginx deduplicates requests', 'Postgres rejects duplicate inserts automatically'],
    answer: 1,
    explain: 'Same key → same trip (200 + Idempotent-Replayed). Same key with a different body → 422.',
  },
  {
    q: 'After killing matcher shard-1, 14 messages were redelivered. What property must the matcher have?',
    options: ['Exactly-once delivery from the bus', 'Idempotent handling: re-matching an already-assigned trip is a no-op', 'A larger partition count', 'Synchronous replication'],
    answer: 1,
    explain: 'At-least-once delivery + idempotent consumers is the practical recipe; exactly-once end-to-end is rarely available.',
  },
  {
    q: 'Batching gave 1.6 % lower pickup ETA but +1.1 s time-to-offer. When is batching clearly worth it?',
    options: ['Never — latency always wins', 'In dense, contended areas where riders compete for the same few drivers', 'Only at night', 'Only when ETA is cached'],
    answer: 1,
    explain: 'Greedy loses most when several requests compete for the same cars; with abundant supply both choose the same driver.',
  },
])}

${c.takeaways([
  'Run it: <span class="mono">node server/index.js</span> → <span class="mono">http://localhost:7070/server/dashboard.html</span>; Docker mode in <span class="mono">server/docker</span>.',
  'Latency knees are cliffs: 19 ms → 8.7 s over one ladder step. Plan at 60–70 % of the measured knee and shed load beyond it.',
  'Stateless replicas scale until the shared tier saturates (1 → 4 replicas: ~11k → ~28k req/s). The next 10× needs sharded state.',
  'Every read-modify-write becomes a race at scale: 321 double dispatches without locks, 0 with locks or CAS.',
  'Timeouts are unknown outcomes: idempotency keys took double charges from 82 to 0; failover retries are only safe with them.',
  'At-least-once buses redeliver after failover — consumers must be idempotent, and lag is the SLO to watch.',
])}
`;

      /* ================================================================== wiring */
      const $ = (s) => root.querySelector(s);
      const dot = $('#ll-dot'),
        modeEl = $('#ll-mode'),
        whereEl = $('#ll-where'),
        offlineEl = $('#ll-offline'),
        batchBtn = $('#ll-batch');
      const logEl = $('#ll-log');
      const log = logEl ? sim.logger(logEl, { max: 80 }) : { log() {}, clear() {} };
      const setStat = (id, v) => {
        const el = root.querySelector('#' + id + ' .stat-value');
        if (el) el.textContent = v;
      };
      const fmt1 = (v) => (v == null || !isFinite(v) ? '–' : v >= 100 ? String(Math.round(v)) : v.toFixed(1));
      const fmtMs = (v) => (v == null || !isFinite(v) ? '–' : v >= 1000 ? (v / 1000).toFixed(1) + ' s' : Math.round(v) + ' ms');
      const pct = (v) => (v == null || !isFinite(v) ? '–' : Math.round(v * 100) + '%');
      const series = { req: [], matched: [] };
      const pushSeries = (r, m) => {
        series.req.push(r || 0);
        series.matched.push(m || 0);
        if (series.req.length > 120) {
          series.req.shift();
          series.matched.shift();
        }
      };
      let state = 'probing'; // probing | live | offline
      let base = null;
      let es = null;
      let batchOn = false;
      ctx.onCleanup(() => {
        if (es) {
          try {
            es.close();
          } catch (e) {}
          es = null;
        }
      });

      /* -------------------------------------------------- map drawing (shared by live + offline) */
      const mapCanvas = $('#ll-map');
      const chartCanvas = $('#ll-chart');
      function drawMap(drivers, riders, trips, surge) {
        const p = sim.prepCanvas(mapCanvas);
        if (!p) return;
        const g = p.ctx;
        const s = Math.min(p.w / W, p.h / H);
        const ox = (p.w - s * W) / 2,
          oy = (p.h - s * H) / 2;
        const X = (x) => ox + (x + 0.5) * s;
        const Y = (y) => oy + (H - 0.5 - y) * s;
        // surge (cells in grid units)
        for (const c0 of surge) {
          const a = Math.min(0.55, (c0.m - 1) * 0.25);
          g.fillStyle = `rgba(239,68,68,${a})`;
          if (c0.corners) {
            g.beginPath();
            c0.corners.forEach(([x, y], i) => (i ? g.lineTo(X(x), Y(y)) : g.moveTo(X(x), Y(y))));
            g.closePath();
            g.fill();
          } else g.fillRect(X(c0.x0) - s / 2, Y(c0.y1) - s / 2, (c0.x1 - c0.x0 + 1) * s, (c0.y1 - c0.y0 + 1) * s);
        }
        // roads
        g.lineWidth = 1;
        for (let y = 0; y < H; y += 1) {
          g.strokeStyle = y % 6 === 0 ? '#1f2a44' : '#141d31';
          g.beginPath();
          g.moveTo(X(0), Y(y));
          g.lineTo(X(W - 1), Y(y));
          g.stroke();
        }
        for (let x = 0; x < W; x += 1) {
          g.strokeStyle = x % 6 === 0 ? '#1f2a44' : '#141d31';
          g.beginPath();
          g.moveTo(X(x), Y(0));
          g.lineTo(X(x), Y(H - 1));
          g.stroke();
        }
        // river + bridges
        g.strokeStyle = '#1d4ed8';
        g.lineWidth = Math.max(3, s * 0.7);
        g.beginPath();
        RIVER.forEach((rc, y) => (y ? g.lineTo(X(rc + 0.5), Y(y)) : g.moveTo(X(rc + 0.5), Y(y))));
        g.stroke();
        g.strokeStyle = '#e2e8f0';
        g.lineWidth = 2;
        for (const b of BRIDGES) {
          g.beginPath();
          g.moveTo(X(RIVER[b] - 0.2), Y(b));
          g.lineTo(X(RIVER[b] + 1.2), Y(b));
          g.stroke();
        }
        // trips in progress
        g.lineWidth = 1;
        g.strokeStyle = 'rgba(168,85,247,.35)';
        for (const t of trips) {
          g.beginPath();
          g.moveTo(X(t.px), Y(t.py));
          g.lineTo(X(t.dx), Y(t.dy));
          g.stroke();
        }
        // drivers
        const r = Math.max(1.4, Math.min(3, s * 0.3));
        for (const d of drivers) {
          g.fillStyle = STATE_COLORS[d.c] || '#94a3b8';
          g.fillRect(X(d.x) - r, Y(d.y) - r, r * 2, r * 2);
        }
        // waiting riders
        g.fillStyle = '#f8fafc';
        for (const q of riders) {
          g.beginPath();
          g.arc(X(q.x), Y(q.y), r + 1, 0, Math.PI * 2);
          g.fill();
        }
        g.fillStyle = '#94a3b8';
        g.font = '10px ui-monospace, monospace';
        for (const h of HOT) g.fillText(h.name, X(h.x) + 4, Y(h.y) - 4);
      }
      function drawChart() {
        if (!chartCanvas) return;
        sim.lineChart(chartCanvas, {
          series: [
            { name: 'ride requests/s', color: '#38bdf8', data: series.req },
            { name: 'matched/s', color: '#22c55e', data: series.matched },
          ],
          yLabel: 'per second',
        });
      }

      /* -------------------------------------------------- LIVE mode (EventSource → server) */
      const live = { drivers: new Map(), trips: new Map(), cells: new Map(), surge: [], m: null, lastDraw: 0 };
      async function postJson(path, body) {
        const r = await fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });
        return r.json();
      }
      function onFrame(f) {
        if (f.k) {
          live.drivers.clear();
          live.trips.clear();
        }
        const d = f.d || [];
        for (let i = 0; i + 3 < d.length; i += 4) live.drivers.set(d[i], { x: d[i + 1] / 100, y: d[i + 2] / 100, c: d[i + 3] });
        if (f.dr) for (const id of f.dr) live.drivers.delete(id);
        for (const t of f.tr || []) {
          if (t[1] >= 5) live.trips.delete(t[0]);
          else live.trips.set(t[0], { s: t[1], px: t[3] / 100, py: t[4] / 100, dx: t[5] / 100, dy: t[6] / 100 });
        }
        live.surge = (f.sg || []).map(([cell, m]) => ({ m, corners: live.cells.get(cell) })).filter((x) => x.corners);
        if (f.m) {
          live.m = f.m;
          updateLiveStats(f.m);
        }
        for (const e of f.ev || []) log.log(c.esc(e.text || ''), e.kind === 'chaos' ? 'err' : e.kind === 'warn' ? 'warn' : 'dim');
        const now = Date.now();
        if (now - live.lastDraw > 180) {
          live.lastDraw = now;
          const ds = [...live.drivers.values()];
          const waiting = [],
            trips = [];
          for (const t of live.trips.values()) {
            if (t.s <= 3) waiting.push({ x: t.px, y: t.py });
            else if (t.s === 4) trips.push(t);
          }
          drawMap(ds, waiting, trips, live.surge);
        }
      }
      let lastChartPush = 0;
      function updateLiveStats(m) {
        const dc = m.driverCounts || {};
        const busy = (dc.offered || 0) + (dc.enroute || 0) + (dc.ontrip || 0);
        setStat('ll-s-drivers', `${dc.idle || 0} / ${busy}`);
        setStat('ll-s-req', fmt1(m.rates && m.rates.rideRequests));
        setStat('ll-s-loc', fmt1(m.rates && m.rates.locationUpdates));
        const ml = m.latency && m.latency.match;
        setStat('ll-s-match', ml && ml.n ? `${fmtMs(ml.p50)} / ${fmtMs(ml.p99)}` : '–');
        setStat('ll-s-rate', pct(m.matchRate));
        setStat('ll-s-surge', m.gauges && m.gauges.maxSurge != null ? m.gauges.maxSurge + '×' : '–');
        let lag = 0;
        for (const b of m.bus || []) if (b.topic === 'ride-requests') for (const gr of b.groups || []) lag += gr.lag || 0;
        setStat('ll-s-lag', String(lag));
        setStat('ll-s-pay', pct(m.paymentSuccess));
        batchOn = !!(m.config && m.config.batchMatching);
        if (batchBtn) batchBtn.textContent = 'Matching: ' + (batchOn ? 'batch' : 'greedy');
        const now = Date.now();
        if (now - lastChartPush >= 1000) {
          lastChartPush = now;
          pushSeries(m.rates && m.rates.rideRequests, m.rates && m.rates.matched);
          drawChart();
        }
      }
      async function goLive(b, health) {
        base = b;
        state = 'live';
        offline.stop();
        if (dot) dot.className = 'll-dot on';
        if (modeEl) modeEl.textContent = 'LIVE — connected to the mini-Uber server';
        if (whereEl) whereEl.textContent = `${b || location.origin} · pid ${health.pid} · up ${health.uptimeSec}s`;
        if (offlineEl) offlineEl.style.display = 'none';
        const link = $('#ll-dash-link');
        if (link) link.href = (b || '') + '/server/dashboard.html';
        try {
          const cityDesc = await (await fetch(b + '/api/city')).json();
          for (const cell of cityDesc.cells || []) live.cells.set(cell.id, cell.corners);
        } catch (e) {}
        if (ctx.dead) return;
        try {
          es = new EventSource(b + '/api/stream');
          es.addEventListener('tick', (ev) => {
            try {
              onFrame(JSON.parse(ev.data));
            } catch (e) {}
          });
          es.onerror = () => {
            if (ctx.dead || state !== 'live') return;
            if (es && es.readyState === 2) {
              // closed for good → fall back and keep probing
              es = null;
              goOffline('stream closed');
            } else if (modeEl) modeEl.textContent = 'LIVE — reconnecting…';
          };
          es.onopen = () => modeEl && (modeEl.textContent = 'LIVE — connected to the mini-Uber server');
          log.log('Connected to ' + c.esc((b || location.origin) + '/api/stream'), 'ok');
        } catch (e) {
          goOffline('EventSource failed: ' + e.message);
        }
      }

      /* -------------------------------------------------- probing */
      const candidates = [];
      try {
        if (/^https?:$/.test(location.protocol)) candidates.push('');
        if (location.origin !== 'http://localhost:7070') candidates.push('http://localhost:7070');
      } catch (e) {}
      async function probe() {
        if (typeof fetch === 'undefined' || typeof EventSource === 'undefined') return null;
        for (const b of candidates) {
          try {
            const ctl = typeof AbortController !== 'undefined' ? new AbortController() : null;
            const t = setTimeout(() => ctl && ctl.abort(), 1500);
            const r = await fetch(b + '/api/health', ctl ? { signal: ctl.signal } : undefined);
            clearTimeout(t);
            if (!r.ok) continue;
            const j = await r.json();
            if (j && j.mode === 'single') return { b, j };
          } catch (e) {}
        }
        return null;
      }
      function goOffline(reason) {
        state = 'offline';
        if (dot) dot.className = 'll-dot off';
        if (modeEl) modeEl.textContent = 'OFFLINE — in-browser fallback simulation';
        if (whereEl) whereEl.textContent = reason || '';
        if (offlineEl) offlineEl.style.display = '';
        offline.start();
      }
      async function connect() {
        const found = await probe();
        if (ctx.dead) return;
        if (found) goLive(found.b, found.j);
        else if (state !== 'offline') goOffline(typeof EventSource === 'undefined' || typeof fetch === 'undefined' ? 'EventSource/fetch not available here' : 'no server on this origin or http://localhost:7070');
      }
      // Keep probing while offline so starting the server "just works".
      ctx.interval(() => {
        if (state === 'offline' && !ctx.dead) probe().then((f) => f && !ctx.dead && state === 'offline' && goLive(f.b, f.j), () => {});
      }, 5000);

      /* -------------------------------------------------- OFFLINE fallback simulation */
      const offline = (function () {
        const rand = sim.rng(42);
        let drivers = [];
        let pending = [];
        let running = false;
        let nDrivers = 300,
          riderRate = 3,
          concertUntil = 0,
          shardDeadSince = 0,
          shardFailedOver = false,
          etaExtraMs = 0,
          pspTimeout = 0,
          lastBatch = 0,
          nextId = 1;
        const lat = [];
        const recent = []; // [ts, kind] kind: req|match|expire
        const pays = []; // [ts, okFirstTry]
        let surge = new Map();
        const side = (x, y) => (x <= RIVER[Math.max(0, Math.min(H - 1, Math.round(y)))] ? 0 : 1);
        const randPoint = (hot) => {
          if (hot || rand() < 0.65) {
            let tot = 0;
            HOT.forEach((h) => (tot += h.w));
            let pick = rand() * tot,
              h = HOT[0];
            for (const hh of HOT) if ((pick -= hh.w) <= 0) {
              h = hh;
              break;
            }
            if (hot) h = hot;
            const g = () => (rand() + rand() + rand() - 1.5) * 4;
            return { x: Math.max(0, Math.min(W - 1, Math.round(h.x + g()))), y: Math.max(0, Math.min(H - 1, Math.round(h.y + g()))) };
          }
          return { x: Math.floor(rand() * W), y: Math.floor(rand() * H) };
        };
        function plan(d, tx, ty) {
          const ax = Math.round(d.x),
            ay = Math.round(d.y);
          if (side(ax, ay) !== side(tx, ty)) {
            let best = BRIDGES[0];
            for (const b of BRIDGES) if (Math.abs(ay - b) + Math.abs(ty - b) < Math.abs(ay - best) + Math.abs(ty - best)) best = b;
            d.path = [
              { x: ax, y: best },
              { x: tx, y: best },
              { x: tx, y: ty },
            ];
          } else
            d.path = [
              { x: tx, y: ay },
              { x: tx, y: ty },
            ];
        }
        function addDriver() {
          const p = randPoint();
          drivers.push({ id: nextId++, x: p.x, y: p.y, c: 0, path: [], req: null });
        }
        function resize() {
          while (drivers.length < nDrivers) addDriver();
          if (drivers.length > nDrivers) {
            const keep = drivers.filter((d) => d.c !== 0);
            const idle = drivers.filter((d) => d.c === 0).slice(0, Math.max(0, nDrivers - keep.length));
            drivers = keep.concat(idle);
          }
        }
        function assign(q, d, now) {
          d.c = 2;
          d.req = q;
          plan(d, q.x, q.y);
          lat.push(now - q.t0 + etaExtraMs + 5 + rand() * 20);
          if (lat.length > 300) lat.shift();
          recent.push([now, 'match']);
        }
        const dist = (a, b) => Math.abs(a.x - b.x) + Math.abs(a.y - b.y) + (side(a.x, a.y) !== side(b.x, b.y) ? 6 : 0);
        function eligible(q, now) {
          if (q.part === 1 && shardDeadSince && !shardFailedOver) return false;
          return now - q.t0 >= etaExtraMs;
        }
        function matchGreedy(now) {
          for (const q of pending) {
            if (q.done || !eligible(q, now)) continue;
            let best = null,
              bd = 13;
            for (const d of drivers) if (d.c === 0) {
              const dd = dist(d, q);
              if (dd < bd) {
                bd = dd;
                best = d;
              }
            }
            if (best) {
              q.done = true;
              assign(q, best, now);
            }
          }
        }
        function matchBatch(now) {
          // global greedy over all (rider, driver) pairs in the window — a cheap stand-in for the server's Hungarian solver
          const qs = pending.filter((q) => !q.done && eligible(q, now));
          const idle = drivers.filter((d) => d.c === 0);
          const pairs = [];
          for (const q of qs) for (const d of idle) {
            const dd = dist(d, q);
            if (dd < 13) pairs.push([dd, q, d]);
          }
          pairs.sort((a, b) => a[0] - b[0]);
          for (const [, q, d] of pairs) if (!q.done && d.c === 0) {
            q.done = true;
            assign(q, d, now);
          }
        }
        function step(dtMs) {
          const now = Date.now();
          resize();
          // riders arrive (Poisson)
          const rate = riderRate + (now < concertUntil ? 25 : 0);
          let k = 0;
          const lambda = (rate * dtMs) / 1000;
          let L = Math.exp(-lambda),
            pp = 1;
          do {
            k++;
            pp *= rand();
          } while (pp > L && k < 50);
          for (let i = 0; i < k - 1; i++) {
            const p = now < concertUntil && rand() < 0.8 ? randPoint(HOT[2]) : randPoint();
            const dst = randPoint();
            pending.push({ x: p.x, y: p.y, dx: dst.x, dy: dst.y, t0: now, part: Math.floor(rand() * 4), done: false });
            recent.push([now, 'req']);
          }
          if (shardDeadSince && !shardFailedOver && now - shardDeadSince > 5000) {
            shardFailedOver = true;
            log.log('Failover: shard-1 partitions reassigned to surviving shards (5 s session timeout)', 'warn');
          }
          if (!batchOn) matchGreedy(now);
          else if (now - lastBatch >= 2000) {
            lastBatch = now;
            matchBatch(now);
          }
          pending = pending.filter((q) => {
            if (q.done) return false;
            if (now - q.t0 > 30000) {
              recent.push([now, 'expire']);
              return false;
            }
            return true;
          });
          // move drivers (cells per second)
          const v = (2.2 * dtMs) / 1000;
          for (const d of drivers) {
            if (!d.path.length) {
              if (d.c === 2 && d.req) {
                d.c = 3;
                plan(d, d.req.dx, d.req.dy);
              } else if (d.c === 3) {
                d.c = 0;
                const okFirst = rand() >= pspTimeout;
                pays.push([now, okFirst]);
                d.req = null;
              } else if (rand() < 0.02) {
                const t = rand() < 0.4 ? randPoint() : { x: Math.max(0, Math.min(W - 1, Math.round(d.x + (rand() - 0.5) * 10))), y: Math.max(0, Math.min(H - 1, Math.round(d.y + (rand() - 0.5) * 10))) };
                plan(d, t.x, t.y);
              }
              continue;
            }
            let budget = v;
            while (budget > 0 && d.path.length) {
              const wp = d.path[0];
              const dx = wp.x - d.x,
                dy = wp.y - d.y;
              const dd = Math.abs(dx) + Math.abs(dy);
              if (dd <= budget) {
                d.x = wp.x;
                d.y = wp.y;
                budget -= dd;
                d.path.shift();
              } else {
                if (Math.abs(dx) > 0) d.x += Math.sign(dx) * Math.min(budget, Math.abs(dx));
                else d.y += Math.sign(dy) * Math.min(budget, Math.abs(dy));
                budget = 0;
              }
            }
          }
          // surge per 6×5 block: recent demand vs idle supply, smoothed
          const dem = new Map(),
            sup = new Map();
          const key = (x, y) => Math.floor(x / 6) + ',' + Math.floor(y / 5);
          for (const q of pending) dem.set(key(q.x, q.y), (dem.get(key(q.x, q.y)) || 0) + 1);
          for (const d of drivers) if (d.c === 0) sup.set(key(d.x, d.y), (sup.get(key(d.x, d.y)) || 0) + 1);
          const next = new Map();
          for (const [kk, dd] of dem) {
            const target = Math.min(3, Math.max(1, 1 + 0.5 * (dd / ((sup.get(kk) || 0) + 1) - 1)));
            const prev = surge.get(kk) || 1;
            const m = prev + (target - prev) * 0.2;
            if (m > 1.05) next.set(kk, m);
          }
          for (const [kk, m] of surge) if (!next.has(kk) && m > 1.06) next.set(kk, 1 + (m - 1) * 0.8);
          surge = next;
          while (recent.length && now - recent[0][0] > 5000) recent.shift();
          while (pays.length && now - pays[0][0] > 30000) pays.shift();
        }
        let lastStat = 0;
        function render() {
          const now = Date.now();
          const surgeCells = [];
          let maxS = 1;
          for (const [kk, m] of surge) {
            const [bx, by] = kk.split(',').map(Number);
            surgeCells.push({ m, x0: bx * 6, x1: bx * 6 + 5, y0: by * 5, y1: by * 5 + 4 });
            maxS = Math.max(maxS, m);
          }
          drawMap(
            drivers,
            pending.map((q) => ({ x: q.x, y: q.y })),
            drivers.filter((d) => d.c === 3 && d.req).map((d) => ({ px: d.x, py: d.y, dx: d.req.dx, dy: d.req.dy })),
            surgeCells
          );
          if (now - lastStat < 1000) return;
          lastStat = now;
          const cnt = (k) => recent.filter((r) => r[1] === k).length / 5;
          const idle = drivers.filter((d) => d.c === 0).length;
          setStat('ll-s-drivers', `${idle} / ${drivers.length - idle}`);
          setStat('ll-s-req', fmt1(cnt('req')));
          setStat('ll-s-loc', fmt1(drivers.length / 4));
          const sorted = lat.slice().sort((a, b) => a - b);
          const q = (p) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))] : null);
          setStat('ll-s-match', sorted.length ? `${fmtMs(q(0.5))} / ${fmtMs(q(0.99))}` : '–');
          const mm = cnt('match'),
            ex = cnt('expire');
          setStat('ll-s-rate', mm + ex ? pct(mm / (mm + ex)) : '–');
          setStat('ll-s-surge', maxS.toFixed(1) + '×');
          setStat('ll-s-lag', String(pending.filter((p) => p.part === 1 && shardDeadSince && !shardFailedOver).length));
          setStat('ll-s-pay', pays.length ? pct(pays.filter((p) => p[1]).length / pays.length) : '–');
          if (batchBtn) batchBtn.textContent = 'Matching: ' + (batchOn ? 'batch (2 s window)' : 'greedy');
          pushSeries(cnt('req'), mm);
          drawChart();
        }
        let timer = null;
        return {
          start() {
            if (running) return;
            running = true;
            resize();
            let last = Date.now();
            timer = setInterval(() => {
              if (!running || ctx.dead) return;
              const now = Date.now();
              step(Math.min(250, now - last));
              last = now;
              render();
            }, 100);
            ctx.onCleanup(() => clearInterval(timer));
          },
          stop() {
            running = false;
            if (timer) clearInterval(timer);
            timer = null;
          },
          act(a, arg) {
            if (a === 'preset') {
              nDrivers = { small: 25, city: 300, busy: 2000 }[arg] || 300;
              riderRate = { small: 0.5, city: 3, busy: 15 }[arg] || 3;
              log.log(`Preset ${arg}: ${nDrivers} drivers, ${riderRate} riders/s`, 'info');
            } else if (a === 'concert') {
              concertUntil = Date.now() + 30000;
              log.log('Concert ends at the Stadium: +25 riders/s for 30 s', 'warn');
            } else if (a === 'batch') {
              batchOn = !batchOn;
              log.log(batchOn ? 'Batched matching: every 2 s, best pairs first' : 'Greedy matching: each request takes the nearest idle driver', 'info');
            } else if (a === 'kill') {
              shardDeadSince = Date.now();
              shardFailedOver = false;
              log.log('Killed matcher shard-1: its partition stops being consumed until failover', 'err');
            } else if (a === 'revive') {
              shardDeadSince = 0;
              shardFailedOver = false;
              log.log('Shard-1 revived', 'ok');
            } else if (a === 'psp') {
              pspTimeout = 0.3;
              log.log('PSP: 30% of first attempts time out (idempotent retries recover them)', 'err');
            } else if (a === 'eta') {
              etaExtraMs = 400;
              log.log('ETA service +400 ms: every match waits for it', 'err');
            } else if (a === 'reset') {
              etaExtraMs = 0;
              pspTimeout = 0;
              shardDeadSince = 0;
              shardFailedOver = false;
              concertUntil = 0;
              log.log('Chaos cleared', 'ok');
            }
          },
        };
      })();

      /* -------------------------------------------------- buttons */
      root.querySelectorAll('[data-ll]').forEach((btn) =>
        btn.addEventListener('click', async () => {
          const [a, arg] = btn.getAttribute('data-ll').split(':');
          if (state !== 'live') return offline.act(a, arg);
          const calls = {
            preset: () => postJson('/api/sim/preset', { name: arg }),
            concert: () => postJson('/api/sim/concert', { durationSec: 60, multiplier: 10 }),
            batch: () => postJson('/api/sim/config', { batchMatching: !batchOn, batchWindowMs: 2000 }),
            kill: () => postJson('/api/chaos', { killShard: 'shard-1' }),
            revive: () => postJson('/api/chaos', { reviveShard: 'shard-1' }),
            psp: () => postJson('/api/chaos', { pspTimeoutRate: 0.3 }),
            eta: () => postJson('/api/chaos', { etaLatencyMs: 400 }),
            reset: () => postJson('/api/chaos', { reset: true }),
          };
          try {
            const res = await calls[a]();
            const msg = res && (res.changes ? res.changes.join('; ') : res.error ? res.error + ': ' + res.message : JSON.stringify(res).slice(0, 160));
            log.log(c.esc('→ ' + a + ': ' + msg), res && res.error ? 'err' : 'ok');
          } catch (e) {
            log.log(c.esc('request failed: ' + e.message), 'err');
          }
        })
      );

      connect().catch(() => goOffline('probe failed'));
    },
  });
})();
