/* Module 04 — From 1 Request to 1 Million: The Scaling Journey (signature module) */
(function () {
  const { c, sim } = CA;
  const S = {}; // section builders, assembled in render()

  /* ------------------------------------------------------------------ */
  /* Styles                                                              */
  /* ------------------------------------------------------------------ */
  S.style = () => `<style>
    .m-scaling-journey .sj-stage { border-left: 4px solid var(--accent2); padding: 2px 0 2px 14px; margin: 18px 0; }
    .m-scaling-journey .sj-stage-head { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin-bottom: 6px; }
    .m-scaling-journey .sj-chip { font-family: var(--mono); font-size: 0.78em; padding: 2px 8px; border-radius: 999px; border: 1px solid var(--border); background: var(--bg2); }
    .m-scaling-journey .sj-chip.t { color: #93c5fd; } .m-scaling-journey .sj-chip.b { color: #fca5a5; } .m-scaling-journey .sj-chip.f { color: #86efac; } .m-scaling-journey .sj-chip.d { color: #fde68a; }
    .m-scaling-journey .sj-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(210px, 1fr)); gap: 6px 14px; padding: 10px 12px; background: var(--bg2); border: 1px solid var(--border); border-radius: 8px; margin: 10px 0; }
    .m-scaling-journey .sj-grid label { display: flex; gap: 6px; align-items: center; font-size: 0.9em; }
    .m-scaling-journey .sj-grid input[type=range] { width: 110px; }
    .m-scaling-journey #sj-arch { height: 380px; }
    .m-scaling-journey .sj-chal { padding: 10px 12px; border: 1px dashed #7c3aed; border-radius: 10px; background: #150d2b; margin: 10px 0; }
    .m-scaling-journey .sj-chal h4 { margin: 0 0 6px; }
    .m-scaling-journey .sj-pass { color: var(--good); font-weight: 700; } .m-scaling-journey .sj-fail { color: var(--bad); font-weight: 700; }
    .m-scaling-journey .sj-snap { font-family: var(--mono); font-size: 0.86em; }
    .m-scaling-journey .sj-opts { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; margin: 6px 0 10px; }
    .m-scaling-journey .sj-opts button { text-align: left; }
    .m-scaling-journey .sj-opts button.sel { border-color: var(--accent); background: #13294d; }
    .m-scaling-journey .sj-opts button.ok { border-color: var(--good); background: #14532d; }
    .m-scaling-journey .sj-opts button.no { border-color: var(--bad); background: #7f1d1d; }
    .m-scaling-journey .sj-type { font-size: 0.85em; }
    @media (max-width: 760px) { .m-scaling-journey .sj-opts { grid-template-columns: 1fr; } }
  </style>`;

  const stageHead = (n, name, traffic, breaks, fix, cost) => `
    <div class="sj-stage-head">
      <span class="sj-chip">Stage ${n}</span><b>${name}</b>
      <span class="sj-chip t">⚡ ${traffic}</span>
      <span class="sj-chip b">💥 ${breaks}</span>
      <span class="sj-chip f">🔧 ${fix}</span>
      <span class="sj-chip d">💰 ${cost}</span>
    </div>`;

  /* ------------------------------------------------------------------ */
  /* Intro + assumptions                                                 */
  /* ------------------------------------------------------------------ */
  S.intro = () => `
    <h2>How to read this module</h2>
    <p>Every staff-level system design interview for Uber eventually becomes the same question in disguise:
    <i>"you said Redis / Kafka / sharding — <b>why then</b>, and what did it cost you?"</i> Junior candidates draw the
    final architecture on minute three. Staff candidates <b>earn</b> every box: they show the traffic level at which the
    previous design breaks, the arithmetic that proves it breaks, the cheapest fix, and the <b>new</b> failure modes the fix
    introduces. This module walks that path six times, from one city with ten drivers to a million requests per second
    across regions, and then lets you drive the whole journey yourself in a simulator.</p>
    ${c.callout('key', 'The rule for every stage', `For each stage we answer five questions, in this order:
      <ol><li><b>Traffic</b> — what load are we at, and what is it made of?</li>
      <li><b>What breaks first</b> — which resource saturates, with the math.</li>
      <li><b>The fix</b> — the smallest change that buys ~10× headroom.</li>
      <li><b>New failure modes</b> — what the fix makes possible that was impossible before.</li>
      <li><b>Cost / complexity</b> — dollars, people, on-call pages.</li></ol>
      If you can do this out loud for each stage, you can handle any "scale it up" follow-up.`)}
    ${c.callout('tip', 'Need the diagram for each stage?', 'Every stage below has an interactive, interview-style architecture diagram in <a href="#/hld-whiteboard">Whiteboard HLD: every scaling stage</a> — with NEW/CHANGED boxes highlighted vs. the previous stage, animated request flows and a draw-it-in-order coach.')}

    <h2>The traffic model (assumptions you should state in the interview)</h2>
    <p>"Requests per second" is meaningless without the <b>mix</b>. For a ride-hailing backend the mix is dominated by
    something most candidates forget: <b>drivers' location pings</b>. Every online driver sends a GPS update every
    ~4 seconds whether or not they are on a trip. That is a write, it is high-volume, it is ephemeral, and it is the
    single biggest driver of the architecture.</p>
    ${c.table(
      ['Request type', 'Share of req/s', 'Read/Write', 'Latency budget (p99)', 'Durability needed'],
      [
        ['Driver location ping (<code>POST /v1/locations</code>, batched 1–4 fixes)', '<b>~55%</b>', 'Write (ephemeral)', '&lt; 200 ms ack', 'Low — last value wins, history async'],
        ['Rider "nearby cars" / pickup ETA (<code>GET /v1/supply?lat,lng</code>)', '~14%', 'Geo read', '&lt; 150 ms', 'None (derived)'],
        ['Other reads: trip status, profile, payment methods, history, promos', '~25%', 'Read', '&lt; 200 ms', 'Read-your-writes for trip state'],
        ['Writes: request ride, accept, arrive, start, end, rate, pay', '~6%', 'Transactional write', '&lt; 300 ms', '<b>High</b> — never lose a trip or a charge'],
      ]
    )}
    ${c.stats([
      { label: 'Ping interval per online driver', value: '4 s' },
      { label: 'Writes/s from 1M online drivers', value: '250K' },
      { label: 'Trips/day (Uber, public order of magnitude)', value: '~30M+' },
      { label: 'Avg trips/s → peak trips/s (≈3×)', value: '350 → ~1K' },
    ])}
    <p class="small muted">Numbers are interview-grade estimates. Uber publicly reports tens of millions of trips per day across
    Mobility and Delivery; concurrency figures (online drivers at peak, requests/s) are <b>our estimates</b> for reasoning, not
    published Uber numbers. The point is the <i>shape</i>: ~55% of traffic is ephemeral location writes, ~6% is the
    money-and-trips path that must never be lost.</p>
    ${c.diagram(`
 Global peak budget (estimate)            req/s       what it is
 ─────────────────────────────────────────────────────────────────────
 online drivers 2.2M × 1 ping / 4s   ≈   550,000      location writes
 riders with app open, browsing      ≈   140,000      nearby-cars / ETA
 trip status, profile, history, ...  ≈   250,000      reads
 ride lifecycle + payment writes     ≈    60,000      transactional writes
 ─────────────────────────────────────────────────────────────────────
 total                               ≈ 1,000,000 req/s at the busiest minute`, 'The million-request budget we will build toward. The proportions — not the exact totals — drive every decision.')}
    ${c.callout('tip', 'Interview move', `Say the mix out loud before you draw anything: <i>"More than half my traffic is location
      writes that I'm happy to lose individually, and ~6% is trip and payment writes I can never lose. Those two need opposite storage."</i>
      That one sentence predicts the entire architecture.`)}
  `;

  /* ------------------------------------------------------------------ */
  /* Interview dialogue                                                  */
  /* ------------------------------------------------------------------ */
  S.dialogue = () => `
    <h2>The interview: "Take it from one server to a million"</h2>
    ${c.dialogue(
      [
        { who: 'i', text: `Let's say you're the first engineer at a ride-hailing startup. One city, a handful of drivers. What do you build?` },
        { who: 'bad', text: `I'd start with microservices on Kubernetes — location service, matching service, trip service — with Kafka between them, Cassandra for locations, and Redis for caching, so we don't have to rewrite it later.` },
        { who: 'good', text: `The weak answer optimizes for a scale the company may never reach, and pays for it on day one: 6+ deployables, distributed failure modes and an on-call rotation for 10 drivers. Staff engineers design for the <b>next 10×</b>, and make the <b>path</b> to 100× cheap.` },
        { who: 'c', text: `A single Go or Rails monolith and one Postgres, on one VM. 10 drivers pinging every 4 s is <b>2.5 writes/s</b>; a Postgres on a laptop does thousands. I'd still make three choices that keep the future cheap: (1) the API contract is versioned and the mobile client batches pings and honours a server-sent <code>next_ping_interval</code>, because I can't force-upgrade phones later; (2) <code>trip_id</code> is a UUID/ULID, not a serial, so I can shard trips later without remapping ids; (3) location writes go through one function — <code>UpdateDriverLocation()</code> — so moving them out of Postgres later is a one-file change.` },
        { who: 'i', text: `Fine. You launch three more cities and you're at about a thousand requests a second. What breaks first?` },
        { who: 'c', text: `Before the app tier, the <b>database</b> — and specifically the location UPDATEs. At ~1–2.5K req/s, 55% are pings, so 550–1,400 <code>UPDATE drivers SET lat,lng</code> per second. In Postgres each one is a new MVCC tuple; if the location column is in a GiST index it's a non-HOT update, so it also inserts a new index entry. That's dead tuples at ~5M/hour on a table with a few thousand live rows, autovacuum running constantly, index bloat that makes the nearby-drivers KNN query slower every hour, and — the real killer — <b>row-lock contention</b>: dispatch does <code>SELECT … FOR UPDATE</code> on the driver row to reserve them, and the ping for that driver blocks behind it. Ping latency spikes, app threads block, the connection pool drains, and now <i>every</i> endpoint times out.` },
        { who: 'i', text: `So what do you do — just bigger box?` },
        { who: 'c', text: `Vertical scaling buys one doubling, maybe two, and it's the right first move for <i>reads</i>. For pings it's the wrong shape of storage. Live location is ephemeral, last-write-wins, and read by geo-radius — that's an in-memory geo index. I'd move it to Redis (<code>GEOADD</code>/<code>GEOSEARCH</code>, ~100K simple ops/s per instance) or an in-process index, keep only <code>status</code> and trip assignment in Postgres, and stream raw pings to an append log for history. Postgres load drops by roughly 85% in our model, because location writes and geo reads were most of its work.` },
        { who: 'i', text: `What did that just break?` },
        { who: 'c', text: `Three things. Durability: if Redis restarts, all driver positions are gone — acceptable, because they're re-populated within one ping interval (4 s), but dispatch must treat "no position in the last 30 s" as offline, not crash. Consistency: driver <i>status</i> lives in Postgres and <i>position</i> in Redis, so a driver can appear available in the index after they accepted a trip — dispatch must re-check status transactionally before offering. And a new SPOF: one Redis. I'd run a replica with Sentinel, and accept losing ~1 ping interval of data on failover.` },
        { who: 'i', text: `Skip ahead. 100K req/s. Same Redis?` },
        { who: 'c', text: `No. Our geo load is ~125K ops/s-equivalent at 100K req/s (GEOSEARCH costs ~5× a GEOADD), above one single-threaded Redis. And the trip DB primary is at ~6K writes/s with replicas absorbing reads — still OK on one primary, but we're within 2× of the ceiling with a NYE peak ahead. So I shard <b>by geography</b>: the supply index is partitioned by H3 cell (res ~5-7, depending on density) and those cells are assigned to nodes with consistent hashing — Uber did this with Ringpop, a SWIM-gossip membership + hash-ring library. Trips are sharded by <code>trip_id</code> into a fixed number of logical shards (say 4,096) mapped to physical hosts, with a rider→trips index for history.` },
        { who: 'i', text: `Why not shard trips by city too? It's all geo anyway.` },
        { who: 'c', text: `Because cities are wildly unequal — the biggest metro can be several percent of global trips, a long tail is &lt;0.01% — so city-sharding makes hot shards by construction, and NYE in one city becomes a single-shard outage. Trips are accessed by <code>trip_id</code> and by <code>rider_id</code>, rarely by "all trips in a city right now" on the OLTP path. Hash on <code>trip_id</code> spreads load uniformly. Supply is different: the query <i>is</i> geographic ("drivers within 2 km"), so locality wins and I handle hot cities by splitting them into finer cells rather than giving them one shard.` },
        { who: 'i', text: `Now a million req/s, and the CTO wants to survive losing a whole region.` },
        { who: 'c', text: `At that point one region is both a capacity limit and a blast radius. I'd go active-active across at least 3 regions, each sized so that if one dies the other two carry the full peak — so normal utilization ≤ ~60% of regional capacity. Data splits into <b>local</b> (live locations, active trips for a city — owned by that city's home region, failover by re-homing the city) and <b>global</b> (users, payment instruments, ledger — replicated, with strongly-consistent writes for money). Clients hit the nearest edge PoP, and every mobile client uses exponential backoff with full jitter and obeys server <code>Retry-After</code>, because the scariest event at this scale is not the failure — it's 3 million phones reconnecting at the same second after it.` },
        { who: 'i', text: `Last one. What would you <i>not</i> build at 1M req/s that people expect?` },
        { who: 'c', text: `Synchronous global strong consistency for everything. A driver ping in São Paulo should never wait on a quorum in Virginia. I'd keep cross-region consensus only for money and identity, and let everything else be regionally owned and asynchronously replicated. And I wouldn't build the 1M design before 100K — but I'd make sure the ids, the API versioning and the location write path don't block it.` },
        { who: 'good', text: `Every answer has a <b>number</b>, a <b>named resource that saturates</b>, a <b>fix sized to the next 10×</b>, and the <b>new failure mode</b>. The candidate also pushes back with data (hot-city skew) instead of agreeing with the interviewer's suggestion.` },
        { who: 'note', text: `If you're short on time, compress the journey to: "single box → separate DB + pooling → LB + stateless app + live locations out of the DB → replicas, cache, async, real-time gateway, service split → geo-sharding + consistent hashing + trip sharding → multi-region cells." Then let the interviewer choose where to dig.` },
      ],
      'Staff interview transcript — the whole journey in 12 minutes'
    )}
  `;

  /* ------------------------------------------------------------------ */
  /* Stage 0 + Stage 1                                                   */
  /* ------------------------------------------------------------------ */
  S.stage0 = () => `
    <h2>Stage 0 — One city, 10 drivers, one server</h2>
    <div class="sj-stage">
    ${stageHead(0, 'The single box', '~1–10 req/s · 10 drivers', 'nothing (yet) — availability is the risk', 'ship it', '≈ $50–100/month')}
    ${c.diagram(`
   Rider app            Driver app (ping every 4 s)
       \\                     /
        \\  HTTPS / JSON     /
         v                 v
   +---------------------------------------------+
   |  1 VM: 2 vCPU, 4 GB RAM                     |
   |                                             |
   |   app (Go / Rails / Django)  :443           |
   |      |  localhost socket (~50 µs RTT)       |
   |   Postgres 16  (drivers, riders, trips)     |
   |   nightly pg_dump -> object storage         |
   +---------------------------------------------+`, 'Stage 0: everything on one host. Location is just two columns on the drivers row.')}
    <p><b>Traffic.</b> 10 drivers × 1 ping / 4 s = <b>2.5 writes/s</b>. A few riders open the app: maybe 1–5 req/s total.
    One <code>UPDATE</code> on a 10-row table costs ~0.1 ms. The box is &gt; 99% idle.</p>
    ${c.code(`-- Stage 0 schema: live location is just columns on the driver row
CREATE TABLE drivers (
  id          UUID PRIMARY KEY,
  name        TEXT NOT NULL,
  status      TEXT NOT NULL DEFAULT 'offline',   -- offline | available | on_trip
  lat         DOUBLE PRECISION,
  lng         DOUBLE PRECISION,
  loc_updated TIMESTAMPTZ
);
CREATE TABLE trips (
  id         UUID PRIMARY KEY,                   -- UUID/ULID from day 1 => shardable later
  rider_id   UUID NOT NULL,
  driver_id  UUID,
  state      TEXT NOT NULL,                      -- requested | accepted | arrived | started | completed | cancelled
  fare_cents INT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- every 4 s per driver
UPDATE drivers SET lat = $1, lng = $2, loc_updated = now() WHERE id = $3;

-- rider opens app: 10 nearest available drivers (full scan + haversine; fine for 10 rows)
SELECT id, lat, lng,
       6371000 * 2 * asin(sqrt(power(sin(radians(lat - $1) / 2), 2) +
         cos(radians($1)) * cos(radians(lat)) * power(sin(radians(lng - $2) / 2), 2))) AS dist_m
FROM drivers
WHERE status = 'available' AND loc_updated > now() - interval '30 seconds'
ORDER BY dist_m
LIMIT 10;`, { lang: 'sql', title: 'stage0.sql — works perfectly at this size' })}
    <h3>What breaks first</h3>
    <p>Nothing on throughput. What breaks is <b>availability</b>: a kernel patch, a deploy, or a full disk is a full outage. A deploy
    that restarts the process drops every in-flight request (and every WebSocket, if you have them). The real risk list at Stage 0:</p>
    <ul>
      <li>No redundancy → any reboot = 100% downtime. With nightly <code>pg_dump</code>, RPO is up to 24 h of trips and payments.</li>
      <li>Disk full from logs → Postgres stops accepting writes (<code>PANIC: could not write to file "pg_wal/…"</code>).</li>
      <li>Location columns pollute the trips/driver rows with the hottest write in the system — harmless now, decisive later.</li>
    </ul>
    <h3>The cheap insurance (do this at Stage 0)</h3>
    ${c.table(
      ['Decision', 'Cost now', 'Saves you later'],
      [
        ['UUID/ULID ids for trips and users (not <code>SERIAL</code>)', '0', 'Sharding without id remapping (Stage 4)'],
        ['Mobile client batches pings, honours <code>next_ping_interval</code> and <code>Retry-After</code>', '1 day', 'Server-controlled load shedding and backoff (Stage 5); you cannot force-update phones'],
        ['All location writes go through one function / one endpoint', '0', 'Moving live location to Redis is a one-file change (Stage 2)'],
        ['Idempotency key on every write (<code>Idempotency-Key</code> header)', '½ day', 'Safe client retries; no double trips/charges once you add LBs and retries'],
        ['WAL archiving / managed PITR instead of nightly dumps', '$', 'RPO from 24 h → seconds'],
      ]
    )}
    </div>
  `;

  S.stage1 = () => `
    <h2>Stage 1 — ~100 req/s: separate the DB, pool connections, add indexes, kill N+1</h2>
    <div class="sj-stage">
    ${stageHead(1, 'One city that works', '~100–300 req/s · ~250–700 drivers', 'shared CPU/RAM, seq scans, connection churn', 'DB on its own host + PgBouncer + indexes', '≈ $500/month')}
    <p><b>Traffic.</b> One real city at Friday peak: ~500 online drivers → 125 pings/s, plus riders browsing, trip status polling and
    history. Call it 200 req/s. Every symptom you see at this stage is self-inflicted and cheap to fix.</p>
    <h3>What breaks first (with the math)</h3>
    <ol>
      <li><b>The app and DB fight for one box.</b> Postgres wants RAM for <code>shared_buffers</code> and page cache; the app wants CPU
      for JSON and TLS. At ~200 req/s on 2 vCPU, app CPU ≈ 200 × 4 ms = 0.8 cores, DB ≈ 200 × 3.8 ms(units) ≈ 0.76 cores — plus
      autovacuum and checkpoints spiking. p99 jumps from 30 ms to 400 ms whenever a checkpoint flushes.</li>
      <li><b>Sequential scans.</b> The nearby-drivers query scans all drivers and computes haversine per row. With 5,000 registered
      drivers that's 5,000 trig evaluations per rider app-open: ~2–4 ms CPU → at 30 opens/s, ~0.1 core. Trip history without
      <code>(rider_id, created_at)</code> index scans the whole trips table: 1M rows ≈ 150 ms each.</li>
      <li><b>Connection churn.</b> Postgres forks a backend process per connection (~5–10 MB RSS each, ~1–3 ms to establish with TLS).
      If each request opens a connection, 200 req/s = 200 forks/s. If you keep 1 connection per app thread × 4 app processes × 64 threads,
      you have 256 backends competing for 2 cores — throughput <i>drops</i> past ~2–4 × cores active connections.</li>
      <li><b>N+1 queries</b> — invisible on localhost, lethal across a network. A trip-history page loads 50 trips, then the driver for each,
      then the vehicle for each: 101 queries. At 0.05 ms localhost RTT that's 5 ms. <b>The moment you move the DB to its own host</b>
      (0.3–0.5 ms RTT in the same AZ) the same page is 101 × 0.4 ≈ 40 ms <i>of pure network</i>.</li>
    </ol>
    ${c.diagram(`
        Riders / Drivers
              |
              v
     +-----------------+      private network, same AZ (RTT ~0.3 ms)
     |  app VM         |----------------------------------+
     |  4 vCPU / 8 GB  |                                  v
     |  app (×4 procs) |--> PgBouncer (txn pooling) --> +---------------------+
     +-----------------+    2,000 clients -> 40 server   |  Postgres 16 VM      |
                            connections                  |  8 vCPU / 32 GB      |
                                                         |  shared_buffers 8GB  |
                                                         |  PITR (WAL archive)  |
                                                         +---------------------+`, 'Stage 1: separate DB host, transaction-mode pooling, PITR backups.')}
    ${c.tabs([
      {
        label: 'PgBouncer',
        html: c.code(`[databases]
rides = host=10.0.1.20 port=5432 dbname=rides

[pgbouncer]
listen_port        = 6432
pool_mode          = transaction    ; connection returned to pool at COMMIT
max_client_conn    = 2000           ; app side can open many cheap client conns
default_pool_size  = 40             ; ~ 2-4 x DB cores (8 vCPU) — more is slower
reserve_pool_size  = 10
reserve_pool_timeout = 2
query_wait_timeout = 2              ; fail fast instead of piling up when DB is saturated
server_idle_timeout = 60
; NOTE: transaction mode breaks session state: no SET outside txn,
; no session advisory locks, prepared statements need PgBouncer >= 1.21 (max_prepared_statements)`, { lang: 'conf', title: 'pgbouncer.ini' }),
      },
      {
        label: 'Indexes',
        html: c.code(`-- Build online: CONCURRENTLY avoids the ACCESS EXCLUSIVE lock that would block pings
CREATE EXTENSION IF NOT EXISTS postgis;

-- nearest available drivers: KNN on a partial GiST index
CREATE INDEX CONCURRENTLY idx_drivers_avail_geo
  ON drivers USING gist ((ST_SetSRID(ST_MakePoint(lng, lat), 4326)::geography))
  WHERE status = 'available';

SELECT id FROM drivers
WHERE status = 'available'
  AND ST_DWithin(ST_SetSRID(ST_MakePoint(lng, lat), 4326)::geography,
                 ST_SetSRID(ST_MakePoint($2, $1), 4326)::geography, 3000)
ORDER BY ST_SetSRID(ST_MakePoint(lng, lat), 4326)::geography
      <-> ST_SetSRID(ST_MakePoint($2, $1), 4326)::geography
LIMIT 10;

-- rider history: newest first, index-only pagination
CREATE INDEX CONCURRENTLY idx_trips_rider_created ON trips (rider_id, created_at DESC);

-- find slow queries before users do
SELECT query, calls, mean_exec_time, rows
FROM pg_stat_statements ORDER BY total_exec_time DESC LIMIT 10;`, { lang: 'sql', title: 'indexes.sql' }),
      },
      {
        label: 'N+1 fix (Go)',
        html: c.code(`// BEFORE: 1 + 2N round trips. 101 queries x 0.4 ms RTT = 40 ms of network per page.
for _, t := range trips {
    t.Driver, _ = repo.GetDriver(ctx, t.DriverID)   // N queries
    t.Vehicle, _ = repo.GetVehicle(ctx, t.VehicleID) // N queries
}

// AFTER: 1 round trip with a join (or 3 with batched IN lists).
const q = "SELECT t.id, t.state, t.fare_cents, t.created_at, d.name, v.plate " +
    "FROM trips t " +
    "LEFT JOIN drivers d  ON d.id = t.driver_id " +
    "LEFT JOIN vehicles v ON v.id = t.vehicle_id " +
    "WHERE t.rider_id = $1 AND t.created_at < $2 " +   // keyset pagination, not OFFSET
    "ORDER BY t.created_at DESC LIMIT 50"
rows, err := db.QueryContext(ctx, q, riderID, cursor)`, { lang: 'go', title: 'history.go' }),
      },
    ])}
    <h3>New failure modes introduced</h3>
    <ul>
      <li><b>The network is now in the path</b>: DB host unreachable ≠ DB down. You need timeouts on every query (<code>statement_timeout = 2s</code>, client context deadline) — before this, a hung DB hung the whole process.</li>
      <li><b>Pool exhaustion</b>: if any query holds a connection for 2 s (a lock wait), 40 pooled connections serve at most 20 req/s. One slow query class can starve all others. Watch <code>cl_waiting</code> in <code>SHOW POOLS</code>.</li>
      <li><b>Transaction-mode surprises</b>: session-level <code>SET</code>, <code>LISTEN/NOTIFY</code> and advisory locks silently misbehave behind PgBouncer.</li>
    </ul>
    ${c.callout('warn', 'What NOT to do at Stage 1', `Don't split into microservices to "fix" a CPU problem caused by a missing index. Run
      <code>EXPLAIN (ANALYZE, BUFFERS)</code> first. The fix for 90% of Stage-1 pain is an index, a pool, and a join.`)}
    </div>
  `;

  /* ------------------------------------------------------------------ */
  /* Stage 2                                                             */
  /* ------------------------------------------------------------------ */
  S.stage2 = () => `
    <h2>Stage 2 — ~1K req/s: load balancer, stateless app tier, live locations out of the DB</h2>
    <div class="sj-stage">
    ${stageHead(2, 'Multiple cities', '~1K–3K req/s · ~2K–6K drivers', 'one app node CPU, then Postgres from location UPDATEs', 'LB + N stateless nodes; Redis GEO for live supply', '≈ $3–5K/month')}
    <p><b>Traffic.</b> Four cities, ~5,000 drivers online at peak → <b>1,250 pings/s</b>, total ~2,500 req/s.</p>
    <h3>Break #1: one app server</h3>
    <p>A 4-vCPU node doing TLS termination, JSON (de)serialization, auth and business logic spends ~3 ms CPU per request →
    ~1,200 req/s at 90% CPU. At 2,500 req/s you need ≥ 3 nodes even before headroom — and a single node is a single point of failure
    for every deploy. Fix: an L7 load balancer in front of N identical, <b>stateless</b> app nodes.</p>
    ${c.tabs([
      {
        label: 'nginx upstream',
        html: c.code(`upstream app {
    least_conn;                          # better than round-robin when request costs vary
    server 10.0.2.11:8080 max_fails=3 fail_timeout=10s;   # passive health checks
    server 10.0.2.12:8080 max_fails=3 fail_timeout=10s;
    server 10.0.2.13:8080 max_fails=3 fail_timeout=10s;
    keepalive 256;                       # reuse upstream TCP connections (no handshake per request)
}

server {
    listen 443 ssl http2;
    ssl_certificate     /etc/ssl/rides.crt;
    ssl_certificate_key /etc/ssl/rides.key;

    location /v1/ {
        proxy_pass http://app;
        proxy_http_version 1.1;
        proxy_set_header Connection "";
        proxy_connect_timeout 200ms;
        proxy_read_timeout    3s;        # never longer than the client's own timeout
        proxy_next_upstream error timeout http_502 http_503;
        proxy_next_upstream_tries 2;     # bounded retry — only safe for idempotent requests!
    }
}`, { lang: 'conf', title: 'nginx.conf (L7 LB)' }),
      },
      {
        label: 'k8s probes',
        html: c.code(`# liveness = "restart me"; readiness = "send me traffic". Never make liveness depend on the DB:
# a DB blip would restart every pod at once (a self-inflicted outage).
livenessProbe:
  httpGet: { path: /healthz, port: 8080 }      # process alive, event loop not wedged
  periodSeconds: 10
  failureThreshold: 3
readinessProbe:
  httpGet: { path: /readyz, port: 8080 }       # warmed up, pools connected, not draining
  periodSeconds: 5
  failureThreshold: 2
lifecycle:
  preStop:
    exec: { command: ["sh", "-c", "sleep 15"] } # let LB deregister before SIGTERM => no 502s on deploy
terminationGracePeriodSeconds: 30`, { lang: 'yaml', title: 'deployment.yaml (excerpt)' }),
      },
      {
        label: 'Sessions out of process',
        html: `<p>Stateless means <b>any</b> node can serve <b>any</b> request. Things that must leave process memory:</p>
          <ul><li><b>Auth sessions</b> → short-lived signed JWT (15 min) + refresh token stored in DB/Redis (revocable).</li>
          <li><b>Rate-limit counters</b> → Redis (<code>INCR</code> + <code>EXPIRE</code>) or the LB.</li>
          <li><b>In-flight ride request state</b> ("searching for a driver") → DB row with state machine, not a goroutine waiting on a channel.</li>
          <li><b>Uploaded files</b> (driver documents) → object storage, never local disk.</li></ul>
          ${c.callout('danger', 'Sticky sessions are a trap here', 'Sticky sessions hide state in one node; on scale-in or crash those riders are logged out or lose their ride request. Use stickiness only for genuinely stateful shards (Stage 4), and route by shard key, not by cookie.')}`,
      },
    ])}
    <h3>Break #2: Postgres melts — and it's the location UPDATEs</h3>
    <p>Add app nodes and the DB becomes the bottleneck within days. Look at <code>pg_stat_statements</code>: the top line by total time is
    <code>UPDATE drivers SET lat=…</code>. Why is a single-row update so expensive here?</p>
    ${c.table(
      ['Mechanism', 'What happens per ping', 'At 1,250 pings/s'],
      [
        ['MVCC', 'UPDATE writes a <b>new tuple</b>; old one is dead until vacuumed', '~4.5M dead tuples/hour on a 5K-row table'],
        ['Non-HOT update', 'Location is in the GiST index → can\'t use HOT → new index entry each time', 'GiST index bloats; KNN query gets slower all day'],
        ['WAL', '~150–300 B record + full-page images after each checkpoint', '0.3–1 MB/s WAL, shipped to every replica'],
        ['Autovacuum', 'Must constantly scan/clean the hot table & index', 'Competes for IO/CPU; falls behind at peak'],
        ['Row locks', 'Dispatch does <code>SELECT … FOR UPDATE</code> on the driver row to reserve them', 'Ping waits for the dispatch txn (10–100 ms) → app threads block → pool drains'],
      ]
    )}
    <p>The last row is how this actually fails in production: not a slow disk, but <b>lock waits that turn a 1 ms write into a 100 ms write</b>.
    With 40 pooled connections, 100 ms holds means the pool serves 400 ops/s — below the 1,250 pings/s arriving. Requests queue in
    PgBouncer, hit <code>query_wait_timeout</code>, and <i>unrelated</i> endpoints (trip status, payments) fail because they share the pool.</p>
    ${c.diagram(`
          Riders / Drivers
                |
          +-----------+   L7 LB (nginx / ALB), TLS, least_conn, health checks
          |    LB     |
          +-----------+
           /    |    \\
     +------+ +------+ +------+     stateless app nodes (autoscaled 3..N)
     | app  | | app  | | app  |
     +------+ +------+ +------+
        |  \\      |       /  |
        |   \\     |      /   |
        |  +-------------------+          +-----------------------+
        |  | Redis (GEO)       |          | Postgres primary      |
        |  | GEOADD drivers:sf |          | drivers(status), trips|
        |  | ~100K ops/s       |          | riders, payments      |
        |  | + replica/Sentinel|          +-----------------------+
        |  +-------------------+
        +--> append-only ping log (file/S3 batch) for history/analytics`, 'Stage 2: stateless app tier behind an LB; ephemeral live locations live in memory; Postgres keeps durable state only.')}
    ${c.tabs([
      {
        label: 'Redis GEO',
        html: c.code(`# one sorted set per city (geohash-encoded 52-bit score), member = driver id
GEOADD drivers:sf -122.4194 37.7749 drv_81f2
SET    drvseen:drv_81f2 1 EX 30            # liveness: expires if pings stop

# rider opens app at (37.78, -122.41): 10 nearest within 3 km
GEOSEARCH drivers:sf FROMLONLAT -122.41 37.78 BYRADIUS 3 km ASC COUNT 10 WITHDIST

# remove when the driver goes offline / accepts a trip
ZREM drivers:sf drv_81f2`, { lang: 'redis', title: 'live supply in Redis' }),
      },
      {
        label: 'Go handler',
        html: c.code(`// POST /v1/locations — the ONE place location writes happen (Stage 0 decision pays off)
func (h *Handler) UpdateLocation(ctx context.Context, req *LocationBatch) error {
    last := req.Fixes[len(req.Fixes)-1]          // client batches 1-4 fixes; only the newest is "live"
    if time.Since(last.Ts) > 20*time.Second {    // stale fix (phone was offline): history only
        return h.history.Append(ctx, req)
    }
    pipe := h.redis.Pipeline()                   // 1 round trip for 3 commands
    pipe.GeoAdd(ctx, "drivers:"+req.City, &redis.GeoLocation{
        Name: req.DriverID, Longitude: last.Lng, Latitude: last.Lat})
    pipe.Set(ctx, "drvseen:"+req.DriverID, last.Ts.Unix(), 30*time.Second)
    if _, err := pipe.Exec(ctx); err != nil {
        return err                                // client retries next ping anyway; no DB fallback!
    }
    return h.history.Append(ctx, req)            // async buffered writer -> object storage / log
}`, { lang: 'go', title: 'location_handler.go' }),
      },
    ])}
    <h3>New failure modes introduced</h3>
    <ul>
      <li><b>Two sources of truth.</b> Position in Redis, status in Postgres. A driver can sit in <code>drivers:sf</code> after accepting a trip. Dispatch must
      re-verify <code>status='available'</code> in a transaction (compare-and-set) before offering.</li>
      <li><b>Redis is volatile.</b> Restart = empty supply for ~4 s (one ping interval). Acceptable if dispatch treats "no fix in 30 s" as offline and you don't fall back to Postgres (which would re-melt it).</li>
      <li><b>LB is the new SPOF</b> → run it as a managed, multi-AZ service or a pair with VRRP/keepalived.</li>
      <li><b>Deploys now cause 502s</b> unless you drain: readiness fails → LB stops routing → wait → SIGTERM.</li>
      <li><b>Retries at the LB</b> can double-submit non-idempotent POSTs (two ride requests!) → idempotency keys become mandatory.</li>
    </ul>
    </div>
  `;

  /* ------------------------------------------------------------------ */
  /* Stage 3                                                             */
  /* ------------------------------------------------------------------ */
  S.stage3 = () => `
    <h2>Stage 3 — ~10K req/s: replicas, caching, async via Kafka, real-time gateway, service split</h2>
    <div class="sj-stage">
    ${stageHead(3, 'A national player', '~10K–30K req/s · ~25K–60K drivers', 'primary CPU on reads; sync side-effects blow p99; polling; deploy coupling', 'replicas + cache + Kafka + push gateway + core services', '≈ $40–80K/month')}
    <p><b>Traffic.</b> 20+ cities. ~25K req/s at peak: ~14K pings/s (into Redis — fine, ~30% of one instance), ~3.5K geo reads/s,
    ~6K other reads/s, ~1.5K transactional writes/s. Four different things break at once, and it is important to say which one is
    <i>first</i>.</p>
    <h3>Break #1: the primary is doing everyone's reads</h3>
    <p>Trip-status polling alone: 60K active trips × rider app polling every 3 s = <b>20K reads/s</b> if you let it (this is why we add push below).
    Profile, payment methods, promotions, history: another few thousand/s. On an 8-vCPU primary that's past saturation. Writes are only
    ~1.5K/s — the primary is dying of reads.</p>
    ${c.table(
      ['Read', 'Fix', 'Consistency requirement', 'Gotcha'],
      [
        ['Trip status (my current trip)', '<b>Primary</b> (or push), never a lagging replica', 'Read-your-writes', 'Replica lag of 500 ms → "no active trip" right after request'],
        ['Trip history, receipts', 'Read replica', 'Seconds stale OK', 'Just-completed trip missing for 1 s — show from client cache'],
        ['Rider profile, payment methods', 'Cache (Redis, TTL 5–10 min, delete-on-write)', 'Stale OK except after edit', 'Invalidate on write; read primary for the editing session'],
        ['City config, product types, fares tables', 'In-process L1 cache + push invalidation', 'Minutes stale OK', 'Version the config; never cache "missing" forever'],
        ['Nearby cars', 'Already Redis GEO', 'Seconds stale by nature', '—'],
      ]
    )}
    <h3>Break #2: synchronous side effects own your p99</h3>
    <p>"Complete trip" currently does: update trip row, charge card (PSP call, p99 ~800 ms), send receipt email (p99 ~400 ms), push notification
    (p99 ~300 ms), write analytics row, update driver earnings. The request is only as fast as the slowest dependency, and ~6% of all
    requests are writes — <b>more than 1%</b>, so the slow write path <i>is</i> your global p99. Worse: when the email provider has an incident,
    trip completion fails. Fix: the request path does only what the user must wait for (state transition + idempotent charge
    authorization); everything else becomes an <b>event</b>.</p>
    ${c.code(`// Producer config for trip events — durability over latency for this topic
Properties p = new Properties();
p.put("bootstrap.servers", "kafka-1:9092,kafka-2:9092,kafka-3:9092");
p.put("acks", "all");                         // wait for all in-sync replicas (min.insync.replicas=2, RF=3)
p.put("enable.idempotence", "true");          // no duplicates from producer retries within a session
p.put("max.in.flight.requests.per.connection", "5"); // safe with idempotence; keeps per-partition order
p.put("compression.type", "zstd");
p.put("linger.ms", "5");                      // tiny batching window: 5 ms for ~3-5x throughput
p.put("delivery.timeout.ms", "30000");
KafkaProducer<String, byte[]> producer = new KafkaProducer<>(p);

// key = trip_id => all events of one trip land in one partition, in order
producer.send(new ProducerRecord<>("trip-events", tripId, TripCompleted.toBytes(evt)));
// Receipts, notifications, analytics, earnings, fraud scoring: independent consumer groups.
// To avoid "DB committed but event lost", write the event to an OUTBOX table in the same
// DB transaction and relay it (CDC / poller) — see the caching-and-queues module.`, { lang: 'java', title: 'TripEventsProducer.java' })}
    <h3>Break #3: polling for real-time</h3>
    <p>Riders watching their car approach poll <code>GET /trips/{id}</code> every 2–3 s; drivers poll for offers. That's 20K+ req/s of
    mostly "nothing changed". A <b>push / WebSocket gateway</b> holds long-lived connections (a tuned node can hold ~100K–500K idle
    connections; memory ≈ 10–50 KB each) and pushes driver position and state changes. Uber's public engineering writing describes
    moving from polling toward push-based delivery for exactly this reason. See <a href="#/realtime-communication">Real-time communication</a>.</p>
    <h3>Break #4: the monolith's blast radius and deploy coupling</h3>
    <p>With ~40 engineers in one codebase, a bad payments deploy takes down dispatch. One slow dependency exhausts the shared thread pool
    and every endpoint fails. Split along <b>failure and scaling boundaries</b>, not org chart vanity:</p>
    ${c.table(
      ['Service', 'Why it is separate', 'Scaling shape', 'State'],
      [
        ['Edge / API gateway', 'Auth, rate limits, routing, TLS', 'CPU, stateless', 'none'],
        ['Location', 'Highest QPS, loss-tolerant, must never block on others', 'write-heavy, memory', 'Redis GEO / in-memory'],
        ['Dispatch / matching', 'Latency-critical, CPU-heavy (ETA calls, optimization)', 'CPU, geo-partitioned later', 'in-memory supply + demand'],
        ['Trips', 'State machine of record', 'write, transactional', 'Postgres/MySQL'],
        ['Payments', 'PCI scope, external PSPs, strict correctness', 'low QPS, high correctness', 'ledger DB'],
        ['Notifications / receipts', 'Pure consumers of events', 'async, bursty', 'none (Kafka)'],
      ]
    )}
    ${c.diagram(`
   Riders/Drivers --HTTPS--> [ Edge LB / API gateway ] <--WS/push-- [ Push gateway ×N ]
                                 |       |        |        \\                  ^
                    +------------+       |        +------+  \\                 |
                    v                    v               v   \\                |
             [ Location svc ]    [ Dispatch svc ]   [ Trips svc ]--[ Payments svc ]
                 |    \\                |    ^            |   \\           |
           GEOADD|     \\ pings         |    | supply     |    \\ outbox   |
                 v      \\              v    |            v     \\         v
           [ Redis GEO ] \\------> [ Kafka: driver-locations, trip-events, payments ]
                                        |          |            |
                                   receipts   notifications   analytics / surge / fraud
             [ Postgres primary ] --async repl--> [ replica ] [ replica ]   [ Redis cache ]`, 'Stage 3: core services, read replicas + cache, Kafka for every side effect, push instead of polling.')}
    <h3>New failure modes introduced</h3>
    <ul>
      <li><b>Replication lag</b> → stale trip state if anyone reads trip status from a replica (route by consistency need, not by verb).</li>
      <li><b>Cache invalidation & stampedes</b> → hot keys (airport config) expiring under load; use jittered TTLs + single-flight.</li>
      <li><b>Consumer lag</b> → receipts minutes late; surge computed on stale supply. Lag is now a first-class SLO.</li>
      <li><b>At-least-once delivery</b> → duplicate receipts and, without idempotency keys at the PSP, double charges.</li>
      <li><b>Distributed failure</b>: timeouts, retries, partial failure, version skew between services; you now need tracing (Jaeger — open-sourced by Uber), deadlines and retry budgets.</li>
      <li><b>Connection-state at the push gateway</b>: a gateway deploy disconnects 200K phones at once → reconnect storm (Stage 5 problem arrives early).</li>
    </ul>
    </div>
  `;

  /* ------------------------------------------------------------------ */
  /* Stage 4                                                             */
  /* ------------------------------------------------------------------ */
  S.stage4 = () => `
    <h2>Stage 4 — ~100K req/s: geo-sharding, consistent hashing, sharded trips, hot cities</h2>
    <div class="sj-stage">
    ${stageHead(4, 'Multinational', '~100K–300K req/s · ~250K–600K drivers', 'single Redis GEO CPU; trip primary writes; one Kafka partition; hot city', 'geo-sharded supply on a hash ring; 4,096 logical trip shards; partitioned Kafka', '≈ $0.5–1.5M/month')}
    <p><b>Traffic.</b> 150K req/s: ~82K pings/s, ~21K geo searches/s, ~37K reads/s, ~9K writes/s. Everything that was "one of" is now the problem.</p>
    <h3>Break #1: the single geo index</h3>
    <p>Redis is single-threaded per shard. <code>GEOADD</code> costs ~5–10 µs; a <code>GEOSEARCH</code> radius query that touches 9 geohash
    boxes and a few hundred members costs ~30–100 µs. In our model's units: 82K × 1 + 21K × 5 ≈ <b>187K ops/s-equivalent</b> vs ~100K per
    instance. You can't add replicas to fix it — pings are writes. You must <b>partition by geography</b>.</p>
    ${c.steps([
      { title: 'Choose a geo unit', html: 'H3 cells (Uber\'s open-source hexagonal grid). Partition unit ≈ res 5 (~250 km²) for sparse areas, res 6–7 (~36 / ~5 km²) inside dense metros. See <a href="#/geospatial-indexing">Geospatial indexing</a>.' },
      { title: 'Assign cells to nodes with consistent hashing', html: 'Hash(cell) on a ring with ~100–200 virtual nodes per physical node → adding a node moves ~1/N of cells, not all of them. Membership via gossip (SWIM). Uber\'s Ringpop (open-sourced 2015) combined SWIM membership, a consistent hash ring and request forwarding, and was used by dispatch services to shard in-memory state.' },
      { title: 'Route requests to the owner', html: 'Any node can receive a ping; if it doesn\'t own the cell it forwards to the owner (1 extra hop, ~0.5 ms in-AZ). Smart clients/gateways cache the ring to skip the hop.' },
      { title: 'Queries that span cells', html: '"Drivers within 2 km" near a cell boundary needs the k-ring of neighbour cells → scatter to ≤ 7 owners (usually 1–2 distinct nodes) and merge.' },
      { title: 'Handle hot cities', html: 'NYC at NYE is a hotspot: split its cells to a finer resolution so they spread across more nodes; never "one city = one shard".' },
    ])}
    ${c.code(`// Consistent-hash ring: H3 cell -> owning supply node (Ringpop-style, simplified)
type Ring struct {
    points []uint32            // sorted virtual-node hashes
    owner  map[uint32]string   // vnode hash -> node address
}

func (r *Ring) Add(node string, vnodes int) {
    for i := 0; i < vnodes; i++ {                  // 100-200 vnodes => load within ~±10%
        h := farm32(node + "#" + strconv.Itoa(i))
        r.points = append(r.points, h)
        r.owner[h] = node
    }
    sort.Slice(r.points, func(a, b int) bool { return r.points[a] < r.points[b] })
}

func (r *Ring) Lookup(cell h3.Cell) string {
    h := farm32(cell.String())
    i := sort.Search(len(r.points), func(i int) bool { return r.points[i] >= h })
    if i == len(r.points) { i = 0 }                // wrap around the ring
    return r.owner[r.points[i]]
}

// Ping handling: compute cell at the partition resolution, forward if not mine.
func (s *Supply) HandlePing(ctx context.Context, p Ping) error {
    cell := h3.LatLngToCell(h3.LatLng{Lat: p.Lat, Lng: p.Lng}, s.partitionRes(p))
    if owner := s.ring.Lookup(cell); owner != s.self {
        return s.forward(ctx, owner, p)           // 1 extra hop; gateways cache the ring to avoid it
    }
    s.index.Upsert(cell, p.DriverID, p)           // in-memory, per-cell map; no disk
    return nil
}`, { lang: 'go', title: 'ring.go — geo-sharded supply index' })}
    <h3>Break #2: the trip database primary</h3>
    <p>~9K transactional writes/s (each 3–5 statements) plus index maintenance is near the comfortable ceiling of one MySQL/Postgres
    primary, and NYE is 2–3× a normal peak. Shard trips:</p>
    <ul>
      <li><b>Key</b>: <code>trip_id</code> hash → uniform. Not city (hot shards by construction), not rider (fine for history, but driver-side and ops queries fan out).</li>
      <li><b>Logical shards</b>: fix 4,096 logical shards at day one of sharding; map logical → physical in a directory (e.g., 64 physical hosts × 64 shards). Rebalancing moves whole logical shards; the hash function never changes.</li>
      <li><b>Secondary access</b>: "my trips" by rider → a separate <code>rider_trips(rider_id, created_at, trip_id)</code> index table sharded by <code>rider_id</code>, maintained asynchronously from trip events.</li>
      <li><b>Uber's path</b>: Uber publicly described moving from Postgres to MySQL (~2016) and building <b>Schemaless</b> (append-only cells on sharded MySQL), later <b>Docstore</b>. Details in <a href="#/database-scaling">Database scaling</a>.</li>
    </ul>
    <h3>Break #3: Kafka partitions and ordering</h3>
    <p>A topic with 12 partitions and one consumer group of 12 tops out at the slowest consumer. Rule of thumb: partitions ≥ peak msgs/s ÷
    per-consumer throughput, ×2 headroom. For <code>driver-locations</code> at 82K msgs/s and ~5K msgs/s per consumer → ≥ 17 → use 64.
    Key by <code>driver_id</code> (per-driver ordering, uniform spread) — keying by city creates a hot partition for NYC. Consumers that need
    geography (surge) re-aggregate by H3 cell downstream.</p>
    <h3>Break #4: bursts and abusers</h3>
    ${c.tabs([
      {
        label: 'Edge rate limits',
        html: c.code(`# Per-device and per-IP token buckets at the edge. Pings get their own, higher limit:
limit_req_zone $http_x_device_id zone=perdevice:50m rate=2r/s;
limit_req_zone $binary_remote_addr zone=perip:50m   rate=50r/s;
limit_req_zone $http_x_device_id zone=pings:50m     rate=1r/s;

location /v1/locations { limit_req zone=pings burst=5 nodelay;    limit_req_status 429; proxy_pass http://location; }
location /v1/          { limit_req zone=perdevice burst=20 nodelay; limit_req zone=perip burst=100;
                         limit_req_status 429; proxy_pass http://api; }
# 429 responses carry Retry-After; the mobile client honours it (Stage 0 decision).`, { lang: 'conf', title: 'edge rate limiting' }),
      },
      {
        label: 'HPA on the right metric',
        html: c.code(`apiVersion: autoscaling/v2
kind: HorizontalPodAutoscaler
metadata: { name: dispatch }
spec:
  scaleTargetRef: { apiVersion: apps/v1, kind: Deployment, name: dispatch }
  minReplicas: 60                       # floor sized for "normal peak", not for 3 a.m.
  maxReplicas: 600
  metrics:
  - type: Pods
    pods:
      metric: { name: inflight_requests }     # Little's law: concurrency tracks load before CPU does
      target: { type: AverageValue, averageValue: "40" }
  behavior:
    scaleUp:   { stabilizationWindowSeconds: 0,   policies: [{ type: Percent, value: 100, periodSeconds: 30 }] }
    scaleDown: { stabilizationWindowSeconds: 600, policies: [{ type: Percent, value: 10,  periodSeconds: 60 }] }`, { lang: 'yaml', title: 'hpa.yaml' }),
      },
    ])}
    ${c.diagram(`
                         [ GeoDNS / Anycast edge ]
                                   |
                      [ API gateway: auth, rate limit ]
                       /        |            \\
      [ Location svc ×200 ]  [ Dispatch ×300 ]  [ Trips ×150 ]   [ Payments ×40 ]
             |    (forward to cell owner)  |           |                |
             v                             v           v                v
   +------------------- hash ring (SWIM gossip) ---+  trips: 4,096 logical shards
   | supply node A: cells 8a2a10…, 8a2a13…          |      -> 64 MySQL primaries (+2 replicas each)
   | supply node B: cells 8a2a1b…, (NYC split res7) |  rider_trips index sharded by rider_id
   | supply node C: …   (~100-200 vnodes per node)  |  ledger DB (separate, strongly consistent)
   +------------------------------------------------+
             |                                       \\
   [ Kafka: driver-locations (64 partitions, key=driver_id) | trip-events (key=trip_id) ]
             |-> surge (aggregate by H3 cell)  |-> ETA features |-> history (Cassandra/HDFS)`, 'Stage 4: geography-partitioned supply, hash-partitioned trips, partitioned event log.')}
    <h3>New failure modes introduced</h3>
    <ul>
      <li><b>Ring churn</b>: a node joins → its cells' in-memory supply is empty until the next pings arrive (≤ 4 s). Matching in those cells fails or degrades unless you hand off state or warm from Kafka.</li>
      <li><b>False suspicion</b>: a 2-second GC pause makes SWIM mark a healthy node dead → ownership flaps → forwarding loops. Tune suspicion timeouts above worst-case pause.</li>
      <li><b>Cross-shard operations</b>: anything touching two trip shards (pooled rides, transfers) needs a saga, not a distributed transaction.</li>
      <li><b>Hot partitions</b>: a city-keyed partition or an airport cell can saturate one node/partition while the cluster average is 30%.</li>
      <li><b>Resharding</b> becomes an operational process (double-write, backfill, verify, cut over) that runs for days.</li>
    </ul>
    </div>
  `;

  /* ------------------------------------------------------------------ */
  /* Stage 5                                                             */
  /* ------------------------------------------------------------------ */
  S.stage5 = () => `
    <h2>Stage 5 — ~1M req/s: multi-region active-active, cells, load shedding, NYE planning</h2>
    <div class="sj-stage">
    ${stageHead(5, 'Global', '~1M req/s · ~2M drivers online (estimate)', 'one region = capacity ceiling AND blast radius; reconnect storms', 'active-active regions, cell architecture, global vs local data, edge PoPs, shedding', '≈ $5–15M/month (estimate)')}
    <p><b>Traffic.</b> 1M req/s at the global peak minute. Even if one region <i>could</i> serve that, it shouldn't: a region-wide
    incident (bad config push, network partition, a power event) would take down every city on Earth. Two rules drive Stage 5:</p>
    ${c.callout('key', 'Stage 5 rules', `<ol><li><b>N+1 regions:</b> size each of R regions so that R−1 can carry global peak. With R = 3, normal utilization ≤ 2/3 of regional capacity — in practice target ~55–60% to keep room for shedding and retries.</li>
      <li><b>Cells:</b> inside a region, split into independent cells (a full stack serving a set of cities). A bad deploy or poison message hits one cell — 1/20th of traffic, not all of it.</li></ol>`)}
    ${c.table(
      ['Data', 'Scope', 'Write path', 'On region failure', 'Why'],
      [
        ['Live driver locations / supply index', '<b>Local</b> to city\'s home region', 'In-memory, regional', 'Rebuilt from pings in ~4–10 s in the new region', 'Ephemeral; cross-region replication would cost more than rebuilding'],
        ['Active trips', 'Local (home region), replicated async to a backup region', 'Regional primary', 'Promote backup; reconcile last seconds via driver/rider app state', 'Latency-critical; RPO of seconds acceptable with client-held state'],
        ['Users, auth, payment instruments', '<b>Global</b>', 'Replicated, writes to owner region or consensus', 'Readable everywhere', 'Riders travel; login must work anywhere'],
        ['Ledger / charges', 'Global, strongly consistent', 'Consensus / single-writer per account + idempotency', 'Must not double-charge', 'Money: correctness &gt; latency'],
        ['City config, pricing tables', 'Global, read-mostly', 'Push from control plane', 'Cached locally; last-known-good', 'Must survive control-plane outage'],
        ['Analytics, ML features', 'Global lake', 'Async (Kafka replication)', 'Lag tolerated', 'Throughput, not latency'],
      ]
    )}
    <p>Uber has publicly written about running active-active across data centers with Kafka replicated between them (uReplicator, open-sourced 2016)
    and about a mobile-assisted failover technique where the driver app holds encrypted trip state so a backup region can rebuild
    in-flight trips. Treat our specific numbers as estimates; see <a href="#/multi-region-failover">Multi-region failover</a> for detail.</p>
    ${c.diagram(`
                 Phones --> nearest Edge PoP (TLS terminate, anycast/GeoDNS)
                         /                 |                 \\
              +--------------+     +--------------+     +--------------+
              |  Region US-E |     |  Region US-W |     |  Region EU   |
              |  cell 1..8   |     |  cell 9..14  |     |  cell 15..22 |
              |  ~333K rps   |     |  ~333K rps   |     |  ~333K rps   |
              +--------------+     +--------------+     +--------------+
                 |  local: supply index, dispatch, active trips (cities homed here)
                 |  global: users / payments (replicated), ledger (consensus)
                 +------- Kafka cross-region replication (uReplicator / MM2) -------+
   Failover: re-home a region's cities to the other two -> each goes 333K -> 500K rps (≤ 83% of 600K capacity)`, 'Stage 5: three active-active regions, each made of independent cells; every city has one home region at a time.')}
    <h3>The client is part of the architecture</h3>
    <p>At 2M+ connected phones, the dangerous moment is <b>recovery</b>. If a push gateway cell restarts and all phones reconnect within a second,
    you get 200K TLS handshakes/s against a fleet sized for steady-state. Every client must back off with <b>full jitter</b>, and the server must
    be able to tell clients to slow down.</p>
    ${c.code(`// Mobile reconnect / retry policy (Kotlin-style pseudocode in Java)
long backoffMs(int attempt, Long serverRetryAfterMs) {
    if (serverRetryAfterMs != null) {                      // server is in charge during incidents
        return serverRetryAfterMs + rnd.nextLong(0, serverRetryAfterMs / 2);
    }
    long cap = 60_000, base = 500;
    long exp = Math.min(cap, base * (1L << Math.min(attempt, 16)));
    return rnd.nextLong(0, exp + 1);                       // FULL jitter: uniform in [0, exp]
}
// Location pings: on 429/503 the server returns next_ping_interval (e.g. 4s -> 10s);
// the client batches fixes locally and uploads them later (history), sending only the newest as live.`, { lang: 'java', title: 'client backoff — full jitter + server override' })}
    <h3>Load shedding by priority</h3>
    <p>When demand exceeds capacity (NYE, a region failover, a partial outage) you must decide <b>what to drop</b>. Shed in this order,
    using a priority header set at the edge and enforced at every hop:</p>
    ${c.table(
      ['Priority', 'Traffic', 'Shed how', 'Why this order'],
      [
        ['P0 never', 'Trip state transitions in progress, payments capture, safety (SOS)', 'Reserved capacity', 'Breaking an active trip is worse than not starting one'],
        ['P1', 'Ride request + dispatch for new trips', 'Queue with deadline; then "no cars available"', 'Core business, but retryable by user'],
        ['P2', 'Driver pings', 'Raise <code>next_ping_interval</code> 4 s → 8–15 s', 'Halves load with mild accuracy loss'],
        ['P3', 'Nearby-cars map, ETA previews', 'Serve cached/coarser results', 'Cosmetic while browsing'],
        ['P4', 'History, promotions, ratings, analytics', '429 / degrade / async', 'Nobody is waiting on these'],
      ]
    )}
    <h3>Capacity planning for New Year's Eve</h3>
    <p>NYE is predictable — which means failing on NYE is a planning failure. A sketch of the per-city math (all numbers illustrative):</p>
    ${c.code(`NYC normal Saturday peak:            ~12K req/s  (cells 8a2a1072… … ; 4 supply nodes, 6 dispatch shards)
NYE 00:00–01:00 multiplier (history): ×3.5 requests, ×2 pings (more drivers online)
Forecast NYC peak:                   12K × ~2.6 (mix-weighted) ≈ 31K req/s
Headroom: +50% (forecast error) and N-1 region => plan for 31K × 1.5 = 47K req/s in BOTH candidate home regions
Supply index: 47K req/s × 1.25 geo-ops/req ≈ 59K ops/s => split NYC to res-7 cells across ≥ 8 nodes (≤ 60% each)
Pre-scale 2 h before (autoscalers react in minutes; the spike arrives in ~90 seconds)
Freeze deploys/config pushes from Dec 30; game-day the region failover the week before.`, { lang: 'text', title: 'nye-capacity.txt' })}
    <h3>New failure modes introduced</h3>
    <ul>
      <li><b>Split brain on city ownership</b>: two regions both believe they own Paris. Ownership needs a lease from a strongly-consistent control plane, with fencing tokens on writes.</li>
      <li><b>Failover overload</b>: survivors receive 1.5× traffic plus a retry/reconnect spike — exactly when caches in the new home region are cold.</li>
      <li><b>Cross-region data races</b>: user updates payment method in region A while a charge executes in region B → global data needs a single writer or consensus.</li>
      <li><b>Configuration as a global SPOF</b>: a bad global config push defeats regional isolation. Roll out config per cell, like code.</li>
      <li><b>Cost</b>: N+1 means ~33–50% capacity is "idle" by design; cross-region replication traffic is a real line item.</li>
    </ul>
    </div>

    <h2>The whole journey on one page</h2>
    ${c.table(
      ['Stage', 'Traffic', 'What breaks first (math)', 'Fix', 'New failure modes', 'Cost / complexity'],
      [
        ['0', '1–10 req/s', 'Nothing; availability (single box)', 'Ship; UUIDs, idempotency keys, batched pings', 'Any reboot = outage', '$ · 1 deployable'],
        ['1', '~100–300', 'App+DB share 2 cores; seq scans; conn forks; N+1 × network RTT', 'Separate DB, PgBouncer, indexes, joins', 'Network in path, pool exhaustion', '$$ · 2 hosts'],
        ['2', '~1K–3K', '1 node ≈ 1.2K req/s; Postgres location UPDATEs (MVCC, non-HOT, row locks)', 'LB + stateless nodes; live supply → Redis GEO', 'Two sources of truth; volatile supply; LB retries', '$$$ · ~6 hosts'],
        ['3', '~10K–30K', 'Primary CPU on reads; sync side-effects = p99; polling', 'Replicas, cache, Kafka, push gateway, core services', 'Lag, invalidation, consumer lag, distributed failures', '$$$$ · ~10 services'],
        ['4', '~100K–300K', 'Single GEO instance (~187K ops vs 100K); trip primary writes; hot city', 'Geo-sharding + hash ring, 4,096 logical trip shards, partitioned Kafka, rate limits', 'Ring churn, false suspicion, cross-shard, hot partitions', '$$$$$ · platform teams'],
        ['5', '~1M', 'Region ceiling & blast radius; reconnect storms', 'Active-active regions, cells, global vs local data, shedding, NYE planning', 'Split brain, failover overload, global config SPOF', '$$$$$$ · org-wide SRE'],
      ]
    )}
  `;

  /* ------------------------------------------------------------------ */
  /* Scenarios                                                           */
  /* ------------------------------------------------------------------ */
  S.scenarios = () => `
    <h2>Things that break on the way up (Problem → Solution)</h2>
    ${c.scenario({
      title: 'Location UPDATEs melt Postgres at ~1.5K req/s',
      severity: 'critical',
      context: 'Stage 2. Four cities, 5K drivers online, ~1.2K pings/s going into <code>UPDATE drivers SET lat,lng</code>. Friday 6 p.m.',
      symptoms: [
        'p99 of <b>every</b> endpoint jumps from 80 ms to 3 s, not just pings',
        '<code>pg_stat_activity</code> full of <code>wait_event_type = Lock</code> on <code>tuple</code>/<code>transactionid</code>',
        'PgBouncer <code>cl_waiting</code> in the hundreds; <code>query_wait_timeout</code> errors in app logs',
        '<code>n_dead_tup</code> on <code>drivers</code> in the millions; autovacuum always running; GiST index 20× its fresh size',
      ],
      rootCause: 'Ephemeral, high-frequency, last-write-wins data stored in an MVCC row store with a geo index, on the same rows that dispatch locks with <code>FOR UPDATE</code>. Lock waits stretch each write from ~1 ms to ~100 ms, which drains the shared connection pool.',
      impact: 'Total outage of ride requests at the busiest hour; drivers appear frozen on the map.',
      solutions: [
        {
          name: 'Move live location to Redis GEO',
          how: 'Pings write <code>GEOADD drivers:{city}</code> + a 30 s liveness key; Postgres keeps only status/assignment. Raw pings stream to an append log for history.',
          pros: ['~85% of DB load disappears', '~100K ops/s per Redis instance', 'Natural geo-radius query'],
          cons: ['Volatile: restart empties supply for ~1 ping interval', 'Two sources of truth (position vs status)'],
          when: 'Stage 2–3. The standard fix.',
        },
        {
          name: 'Stop locking driver rows during dispatch',
          how: 'Replace <code>SELECT … FOR UPDATE</code> + network calls with an atomic compare-and-set: <code>UPDATE drivers SET status=\'offered\', offer_id=$1 WHERE id=$2 AND status=\'available\'</code> (rows affected = 1 means you won).',
          code: { lang: 'sql', title: 'cas-reserve.sql', code: `UPDATE drivers
   SET status = 'offered', offer_id = $1, offered_at = now()
 WHERE id = $2 AND status = 'available';
-- 1 row => reserved; 0 rows => someone else got them, try next candidate` },
          pros: ['Lock held for microseconds', 'Removes contention even before moving locations'],
          cons: ['Doesn\'t fix MVCC/vacuum write cost'],
          when: 'Always — it is correct regardless of where location lives.',
        },
        {
          name: 'Stopgap: bigger box + tuning',
          how: 'Drop location from the GiST index (enable HOT with <code>fillfactor=70</code>), aggressive autovacuum on the table, shorter transactions.',
          pros: ['Same day', 'No new infra'],
          cons: ['Buys one doubling, maybe two', 'Geo query now needs another path'],
          when: 'Buying 4–8 weeks while you build the real fix.',
        },
      ],
      takeaway: 'Store data according to its lifecycle: ephemeral last-write-wins position belongs in memory; durable state transitions belong in the database.',
    })}
    ${c.scenario({
      title: 'Scale-out logs riders out and loses ride requests (state in process memory)',
      severity: 'high',
      context: 'Stage 2. The team added an LB with sticky sessions because sessions and "searching for driver" state lived in app memory.',
      symptoms: ['After every deploy or autoscale-in, a wave of "please log in again"', 'Ride requests stuck in "Finding your ride…" forever', 'One node at 90% CPU while others idle (stickiness pins heavy users)'],
      rootCause: 'State (sessions, in-flight dispatch loops) bound to a process. Stickiness hides it until the node goes away.',
      impact: 'Lost ride requests at peak, support tickets, riders double-requesting (and getting two cars).',
      solutions: [
        { name: 'Externalize state', how: 'JWT + refresh token store; ride request is a DB row with a state machine and a <code>deadline</code>; any node can resume it via a work queue.', pros: ['Any node can die', 'Autoscale freely'], cons: ['One more datastore round trip'], when: 'Always for request-path services.' },
        { name: 'Drain before termination', how: 'readiness → false, preStop sleep 15 s, finish in-flight work, then exit.', pros: ['No 502s during deploy'], cons: ['Slower rollouts'], when: 'Every deployment.' },
      ],
      takeaway: 'Stateless request tier first; keep stickiness only for deliberately stateful shards, routed by shard key.',
    })}
    ${c.scenario({
      title: 'Email provider incident fails trip completion (synchronous side effects)',
      severity: 'high',
      context: 'Stage 3. <code>CompleteTrip</code> synchronously sends the receipt, the push and analytics before returning.',
      symptoms: ['p99 of trip completion = p99 of the email API (~2 s during their incident)', 'App thread pool exhausted → unrelated endpoints time out', 'Drivers can\'t end trips; they keep driving "on trip"'],
      rootCause: 'Non-critical work coupled to the critical path; availability becomes the product of all dependency availabilities (0.999 × 0.995 × 0.99 ≈ 98.4%).',
      impact: 'Trip completion SLO breached because of a non-essential dependency.',
      solutions: [
        { name: 'Outbox + Kafka', how: 'Commit trip state + an outbox row in one transaction; a relay publishes <code>TripCompleted</code>; receipts/push/analytics consume independently with retries and DLQs.', pros: ['Critical path = 1 DB txn', 'Each consumer fails independently'], cons: ['Eventual: receipt arrives seconds later', 'Need idempotent consumers'], when: 'Any side effect the user is not waiting on.' },
        { name: 'Bulkheads + timeouts', how: 'Separate pools per dependency, 300 ms timeout, circuit breaker.', pros: ['Contains blast radius quickly'], cons: ['Still synchronous'], when: 'Interim, and for the calls that must stay synchronous (charge authorization).' },
      ],
      takeaway: 'Do synchronously only what the user is waiting for; publish everything else as an event.',
    })}
    ${c.scenario({
      title: 'NYC on New Year\'s Eve overloads one geo shard',
      severity: 'critical',
      context: 'Stage 4. Supply index sharded by city: each city owned by one node. At 23:55 NYC traffic goes 3.5×.',
      symptoms: ['One supply node at 100% CPU, cluster average 35%', 'Matching latency in NYC 4 s; other cities fine', 'Gossip marks the hot node suspect (it can\'t answer pings) → ownership flaps → forwarding storms'],
      rootCause: 'Partition unit = city. Zipfian city sizes make the biggest partition a fixed fraction of global traffic regardless of node count.',
      impact: 'The single most valuable hour of the year degraded in the most valuable city.',
      solutions: [
        { name: 'Finer cells for dense cities', how: 'Partition by H3 cell; use res 6–7 inside dense metros so NYC spans dozens of ring positions/nodes.', pros: ['Load spreads with node count', 'Same mechanism everywhere'], cons: ['More cross-node k-ring queries near boundaries'], when: 'Default design for supply.' },
        { name: 'Pre-scale + pin', how: 'Before NYE, add nodes and pin NYC cells to dedicated, over-provisioned nodes; raise suspicion timeout during the event.', pros: ['Predictable'], cons: ['Manual, needs runbooks'], when: 'Known peaks.' },
        { name: 'Degrade gracefully', how: 'Raise <code>next_ping_interval</code> for idle drivers in NYC to 8 s; serve nearby-cars from a 2 s cache.', pros: ['Halves write load instantly'], cons: ['Slightly staler positions'], when: 'Live incident.' },
      ],
      takeaway: 'Never let the partition unit be "a city". Use a unit whose size you control, and plan peaks per city.',
    })}
    ${c.scenario({
      title: 'Region failover triggers a reconnect storm that takes down the survivors',
      severity: 'critical',
      context: 'Stage 5. Region US-E fails; DNS/anycast moves 900K connected phones to US-W and EU within ~30 s.',
      symptoms: ['TLS handshakes/s 40× normal at the edge', 'Auth service CPU 100% (every reconnect re-validates tokens)', 'Healthy region\'s p99 goes from 120 ms to 8 s; error rate 30%'],
      rootCause: 'Synchronized clients (fixed retry intervals), cold caches, and survivors sized for steady-state, not for N-1 + spike.',
      impact: 'A single-region incident becomes a global outage.',
      solutions: [
        { name: 'Full-jitter backoff + Retry-After', how: 'Clients spread reconnects over 0..T; server returns <code>Retry-After</code> and higher <code>next_ping_interval</code>.', pros: ['Converts a spike into a ramp'], cons: ['Recovery takes longer for some users'], when: 'Always, built into the client from day 1.' },
        { name: 'Admission control at the edge', how: 'Token bucket on new connections per PoP; prioritize drivers on trip and riders on trip (P0).', pros: ['Survivors stay healthy'], cons: ['Some users wait'], when: 'Failover and mass reconnect.' },
        { name: 'Size for N-1', how: '3 regions at ≤ 60% so survivors land at ≤ 90%. Rehearse with game days.', pros: ['Failover is boring'], cons: ['~40% idle capacity'], when: 'Any multi-region active-active design.' },
      ],
      takeaway: 'Failover is a load event. Design clients and admission control for the recovery spike, not just the steady state.',
    })}
    ${c.scenario({
      title: 'Premature microservices: a distributed monolith at 200 req/s',
      severity: 'medium',
      context: 'Stage 1 team of 6 builds 9 services, Kafka and Kubernetes "to be ready for scale".',
      symptoms: ['Every feature touches 4 repos and 4 deploys', 'One user request = 7 synchronous hops; p99 300 ms at 1% CPU', 'More time on infra than on the product; outages from config drift'],
      rootCause: 'Service boundaries drawn before scaling and failure boundaries were known; synchronous chains multiply latency and failure probability.',
      impact: 'Slower delivery and lower availability than a monolith, with zero scale benefit.',
      solutions: [
        { name: 'Modular monolith first', how: 'One deployable, strict internal modules (location, dispatch, trips, payments) with interfaces you can later cut along.', pros: ['Fast iteration', 'Cheap to split later'], cons: ['Requires discipline'], when: 'Stages 0–2.' },
        { name: 'Split by evidence', how: 'Extract a service when it has a different scaling shape (location pings), failure tolerance (payments), or release cadence.', pros: ['Each split pays for itself'], cons: ['Some rework'], when: 'Stage 3+.' },
      ],
      takeaway: 'Microservices solve organizational and isolation problems at scale; they are a cost, not a feature, before that.',
    })}
  `;

  /* ------------------------------------------------------------------ */
  /* LIVE LAB 1 — Scale it up (capacity model)                          */
  /* ------------------------------------------------------------------ */
  const K = {
    appCap: 1200, // req/s per 4 vCPU monolith node at 100% (≈3.3 ms CPU/req)
    appCapSplit: 1500, // req/s per node once services are split & right-sized
    shared: 0.5, // app + DB on the same VM: each gets ~half the box
    dbCap: 8000, // DB "units"/s per primary or replica (1 unit ≈ 1 ms DB CPU incl. WAL/vacuum)
    noIdx: 5, // cost multiplier without indexes + pooling (seq scans, fork per connection)
    redisCap: 100000, // simple ops/s per single-threaded Redis instance
    geoSearchOps: 5, // a GEOSEARCH costs ~5x a GEOADD
    cacheHit: 0.85,
    cacheNodeCap: 150000,
    kafkaCap: 250000, // msgs/s per Kafka cluster (≈6 brokers) before partitions/brokers are added
    regionCap: 600000, // max req/s we allow through one region's edge (capacity + blast radius policy)
    skew: 1.25, // busiest shard / average shard with H3-cell + hash partitioning
    regions: 3,
  };
  const MIX = { loc: 0.55, near: 0.14, read: 0.25, write: 0.06 };
  const UNITS = { loc: 5, near: 4, read: 1, write: 2, side: 1.5 };
  const SVC = { net: 60, lb: 0.5, app: 5, hop: 2, dbR: 2, dbW: 4, dbGeo: 6, dbLoc: 3, redis: 0.5, geo: 2, cache: 0.5, kafka: 3, side: 220 };
  const SHARDS = [1, 2, 3, 4, 6, 8, 12, 16, 24, 32, 48, 64, 96, 128, 256];
  const TYPES = [
    ['loc', 'Driver ping'],
    ['near', 'Nearby cars'],
    ['read', 'Reads'],
    ['write', 'Trip/payment writes'],
  ];

  function qlat(comp, S) {
    if (!comp) return 0;
    if (comp.rho >= 1) return 3000;
    return Math.min(3000, S * (1 + (4.6 * comp.rho) / (1 - comp.rho)));
  }
  const shed = (comp) => (comp && comp.rho > 1 ? 1 - 1 / comp.rho : 0);

  function model(s) {
    const T = s.T;
    const R = s.multi ? K.regions : 1;
    const f = { loc: MIX.loc * T, near: MIX.near * T, read: MIX.read * T, write: MIX.write * T };
    const shards = s.geo ? s.shards : 1;
    const skew = s.geo && shards > 1 ? K.skew : 1;
    const comps = {};
    const add = (id, name, load, cap, unit, extra) =>
      (comps[id] = Object.assign({ id, name, load, cap, unit, rho: cap > 0 ? load / cap : 0 }, extra || {}));

    if (s.lb) add('lb', s.multi ? 'Edge + LB (per region)' : 'Load balancer', T / R, K.regionCap, 'req/s');
    const nodes = s.lb ? s.appN : 1;
    const per = (s.split ? K.appCapSplit : K.appCap) * (s.sepdb ? 1 : K.shared);
    add('app', s.split ? 'Services (gateway → svc)' : s.lb ? 'App monolith' : 'App (single VM)', T, per * nodes, 'req/s', { nodes });

    const dbm = s.idx ? 1 : K.noIdx;
    let prim = 0,
      rep = 0;
    if (!s.redis) prim += f.loc * UNITS.loc + f.near * UNITS.near;
    const missFrac = s.cache ? 1 - K.cacheHit : 1;
    const readsDb = f.read * missFrac;
    if (s.replicas > 0) rep += readsDb * UNITS.read;
    else prim += readsDb * UNITS.read;
    prim += f.write * (UNITS.write + (s.kafka ? 0 : UNITS.side));
    prim *= dbm;
    rep *= dbm;
    const dbCap = K.dbCap * (s.sepdb ? 1 : K.shared);
    add('db', shards > 1 ? 'DB primary (busiest shard)' : s.sepdb ? 'DB primary' : 'Postgres (same VM)', (prim * skew) / shards, dbCap, 'units/s', { shards, total: prim });
    if (s.replicas > 0) add('rep', 'Read replicas', (rep * skew) / (shards * s.replicas), K.dbCap, 'units/s', { count: s.replicas * shards });
    if (s.redis) add('redis', shards > 1 ? 'Geo index (busiest shard)' : 'Redis GEO', ((f.loc + f.near * K.geoSearchOps) * skew) / shards, K.redisCap, 'ops/s', { shards });
    if (s.cache) {
      const n = Math.max(1, Math.ceil(f.read / (K.cacheNodeCap * 0.5)));
      add('cache', 'Cache (Redis cluster)', f.read, n * K.cacheNodeCap, 'ops/s', { nodes: n });
    }
    if (s.kafka) {
      const clusters = R * (s.geo ? Math.ceil(shards / 8) : 1);
      add('kafka', 'Kafka', f.write * 4 + f.loc, clusters * K.kafkaCap, 'msg/s', { clusters });
    }

    // latency per request type (sum of per-hop p99s: conservative)
    const front = SVC.net + qlat(comps.lb, SVC.lb) + qlat(comps.app, SVC.app) + (s.split ? SVC.hop : 0);
    const geoLat = (Sredis, Sdb) => (s.redis ? qlat(comps.redis, Sredis) : qlat(comps.db, Sdb * dbm));
    const readStore = comps.rep ? qlat(comps.rep, SVC.dbR * dbm) : qlat(comps.db, SVC.dbR * dbm);
    const lat = {
      loc: front + geoLat(SVC.redis, SVC.dbLoc),
      near: front + geoLat(SVC.geo, SVC.dbGeo),
      read: front + (s.cache ? qlat(comps.cache, SVC.cache) : 0) + readStore,
      write: front + qlat(comps.db, SVC.dbW * dbm) + (s.kafka ? qlat(comps.kafka, SVC.kafka) : SVC.side),
    };
    // errors per type
    const e = {};
    for (const k in comps) e[k] = shed(comps[k]);
    const comb = (...xs) => 1 - xs.reduce((a, x) => a * (1 - (x || 0)), 1);
    const geoE = s.redis ? e.redis : e.db;
    let err = {
      loc: comb(e.lb, e.app, geoE),
      near: comb(e.lb, e.app, geoE),
      read: comb(e.lb, e.app, missFrac * (comps.rep ? e.rep : e.db)),
      write: comb(e.lb, e.app, e.db, e.kafka),
    };
    const anyOver = Object.values(comps).some((x) => x.rho >= 1);
    if (!s.split && anyOver) {
      // monolith: one saturated dependency exhausts the shared worker pool → everything suffers
      const g = comb(...Object.values(e));
      for (const k in err) {
        err[k] = Math.max(err[k], g);
        lat[k] = Math.max(lat[k], 1500);
      }
    }
    const p99 = Math.max(...TYPES.map(([k]) => lat[k]));
    const errRate = TYPES.reduce((a, [k]) => a + MIX[k] * err[k], 0);

    // toy monthly cost
    let cost = 0;
    if (!s.lb && !s.sepdb) cost += 80;
    else cost += nodes * 140;
    if (s.sepdb) cost += shards * 1800;
    cost += shards * s.replicas * 1200;
    if (s.redis) cost += shards * 2 * 500;
    if (comps.cache) cost += comps.cache.nodes * 450;
    if (comps.kafka) cost += comps.kafka.clusters * 4000;
    if (s.lb) cost += R * 600 + (T / 1000) * 25;
    if (s.split) cost += 3000 * R;
    if (s.multi) cost *= 1.15;

    // N-1 region check: regional resources absorb R/(R-1)
    let n1 = null;
    if (s.multi) {
      const fac = R / (R - 1);
      const regional = ['lb', 'app', 'kafka'].filter((k) => comps[k]);
      n1 = regional.every((k) => comps[k].rho * fac <= 1);
    }
    let bn = null;
    for (const k in comps) if (!bn || comps[k].rho > bn.rho) bn = comps[k];
    const parts = 1 + Object.keys(comps).length + (s.split ? 5 : 0) + (s.multi ? 4 : 0);
    return { T, R, f, comps, lat, err, p99, errRate, cost, n1, bn, parts, nodes, shards, missFrac };
  }

  S.lab1 = () => `
    <h2>LIVE LAB — Scale it up: drive the journey yourself</h2>
    <p>This simulator runs the capacity model from the table below on every change. Each box shows utilization (ρ = load ÷ capacity);
    green &lt; 60%, yellow &lt; 85%, red beyond. The bottleneck flashes. Animated dots are requests; red dots falling off an edge are requests
    shed by an overloaded component. Latency per hop uses an M/M/1-style tail: <code>p99 ≈ S·(1 + 4.6·ρ/(1−ρ))</code>, summed along the path
    (deliberately conservative). Then try <b>Challenge mode</b>: it locks the traffic at each stage and you must fix the bottleneck to continue.</p>
    ${c.lab(
      'Scale it up: 1 → 1,000,000 req/s',
      'Drag traffic up until something turns red, read the bottleneck, apply the cheapest fix that turns it green. Use presets to jump to each stage\'s reference architecture.',
      `<div class="controls">
         <label>Traffic <input type="range" id="sj-t" min="0" max="600" step="1" value="100" style="width:280px"> <b class="control-val mono" id="sj-tv"></b></label>
         <span class="pill" id="sj-drv"></span><span class="pill" id="sj-mix"></span>
       </div>
       <div class="row small" id="sj-presets">Presets:
         <button class="btn btn-xs" data-preset="0">Stage 0</button><button class="btn btn-xs" data-preset="1">Stage 1</button>
         <button class="btn btn-xs" data-preset="2">Stage 2</button><button class="btn btn-xs" data-preset="3">Stage 3</button>
         <button class="btn btn-xs" data-preset="4">Stage 4</button><button class="btn btn-xs" data-preset="5">Stage 5</button>
         <button class="btn btn-xs btn-ghost" data-preset="off">All fixes off</button></div>
       <div class="sj-grid" id="sj-tg">
         <label><input type="checkbox" data-k="sepdb"> ① Separate DB host</label>
         <label><input type="checkbox" data-k="idx"> ① Indexes + PgBouncer</label>
         <label><input type="checkbox" data-k="lb"> ② LB + stateless app</label>
         <label>② App nodes <input type="range" id="sj-n" min="0" max="330" value="0"> <b class="mono" id="sj-nv">1</b> <button class="btn btn-xs" id="sj-auto" title="autoscale to ~60% utilization">auto</button></label>
         <label><input type="checkbox" data-k="redis"> ② Redis GEO for live supply</label>
         <label>③ Replicas / shard <input type="range" id="sj-rep" min="0" max="5" value="0"> <b class="mono" id="sj-repv">0</b></label>
         <label><input type="checkbox" data-k="cache"> ③ Cache (85% hit)</label>
         <label><input type="checkbox" data-k="kafka"> ③ Kafka async side-effects</label>
         <label><input type="checkbox" data-k="split"> ③ Service split</label>
         <label><input type="checkbox" data-k="geo"> ④ Geo-sharding</label>
         <label>④ Shards <input type="range" id="sj-sh" min="0" max="${SHARDS.length - 1}" value="0"> <b class="mono" id="sj-shv">1</b></label>
         <label><input type="checkbox" data-k="multi"> ⑤ Multi-region (3 × active-active)</label>
       </div>
       <canvas id="sj-arch"></canvas>
       ${c.stats([
         { label: 'p99 latency (worst request type)', value: '–', id: 'sj-p99' },
         { label: 'Error / shed rate', value: '–', id: 'sj-err' },
         { label: 'Toy cost / month', value: '–', id: 'sj-cost' },
         { label: 'Bottleneck', value: '–', id: 'sj-bn' },
         { label: 'Survives losing a region?', value: '–', id: 'sj-n1' },
         { label: 'Moving parts', value: '–', id: 'sj-parts' },
       ])}
       <div class="grid-2"><div id="sj-loads"></div><div id="sj-types"></div></div>
       <div class="sj-chal" id="sj-chal">
         <h4>🎯 Challenge mode — fix each stage before traffic grows</h4>
         <div id="sj-chal-body" class="small">Start with every fix turned off. Each stage locks traffic to a target; pass criteria: every component ≤ 80% utilized, error rate &lt; 0.1%, p99 within the stage SLO (500 ms early, 250 ms from Stage 3), and at Stage 5 surviving a region loss.</div>
         <div class="row" style="margin-top:8px">
           <button class="btn btn-primary btn-sm" id="sj-cstart">Start challenge</button>
           <button class="btn btn-sm" id="sj-chint" disabled>Hint</button>
           <button class="btn btn-good btn-sm" id="sj-cnext" disabled>Next stage →</button>
           <button class="btn btn-ghost btn-sm" id="sj-cexit" disabled>Exit</button>
         </div>
       </div>
       <div id="sj-log"></div>`
    )}
    <h3>The capacity model (every constant, so you can argue with it)</h3>
    ${c.table(
      ['Component', 'Capacity constant', 'Cost per request type', 'Rationale (assumption)'],
      [
        ['App node (monolith)', `${sim.fmt(K.appCap)} req/s`, '1 per request', '4 vCPU, ~3.3 ms CPU/req (TLS, JSON, auth, logic)'],
        ['App node (split services)', `${sim.fmt(K.appCapSplit)} req/s`, '+2 ms hop latency', 'Right-sized, hot paths optimized; extra gateway hop'],
        ['Same-VM penalty', `× ${K.shared}`, 'app & DB capacity', 'They share 2 vCPU / RAM / IO'],
        ['DB primary / replica', `${sim.fmt(K.dbCap)} units/s`, `ping ${UNITS.loc} · geo query ${UNITS.near} · read ${UNITS.read} · write ${UNITS.write} (+${UNITS.side} sync side-effects)`, '1 unit ≈ 1 ms of DB CPU incl. WAL, vacuum, index maintenance on 8 vCPU'],
        ['No indexes / no pooling', `× ${K.noIdx} cost`, 'all DB work', 'Seq scans + fork per connection'],
        ['Redis GEO instance', `${sim.fmt(K.redisCap)} ops/s`, `ping 1 · GEOSEARCH ${K.geoSearchOps}`, 'Single-threaded; replicas don\'t help writes'],
        ['Cache', `${sim.fmt(K.cacheNodeCap)} ops/s/node (auto-sized)`, `${K.cacheHit * 100}% hit on reads`, 'Profiles, config, history pages'],
        ['Kafka cluster', `${sim.fmt(K.kafkaCap)} msg/s`, 'ping 1 · write 4 events', '+1 cluster per 8 geo shards and per region'],
        ['Region edge', `${sim.fmt(K.regionCap)} req/s`, '—', 'Capacity and blast-radius policy per region'],
        ['Shard skew', `× ${K.skew}`, 'busiest shard vs average', 'H3-cell + hash partitioning; city partitioning would be far worse'],
        ['Sync side effects', `+${SVC.side} ms p99`, 'writes (6% of traffic) when no Kafka', 'Email / push / analytics in request path'],
      ]
    )}
  `;

  const PRESETS = {
    off: { sepdb: false, idx: false, lb: false, appN: 1, redis: false, replicas: 0, cache: false, kafka: false, split: false, geo: false, shards: 1, multi: false },
    0: { T: 10 },
    1: { T: 200, sepdb: true, idx: true },
    2: { T: 2500, sepdb: true, idx: true, lb: true, appN: 4, redis: true },
    3: { T: 25000, sepdb: true, idx: true, lb: true, appN: 32, redis: true, replicas: 1, cache: true, kafka: true, split: true },
    4: { T: 150000, sepdb: true, idx: true, lb: true, appN: 160, redis: true, replicas: 1, cache: true, kafka: true, split: true, geo: true, shards: 8 },
    5: { T: 1000000, sepdb: true, idx: true, lb: true, appN: 1120, redis: true, replicas: 2, cache: true, kafka: true, split: true, geo: true, shards: 32, multi: true },
  };
  const STAGES = [
    { T: 10, slo: 500, name: 'Stage 0 — one city, 10 drivers (10 req/s)', why: 'At 10 req/s a single VM is >95% idle. Adding anything now is pure cost. Spend the effort on ids, idempotency keys and a batched ping API instead.' },
    { T: 200, slo: 500, name: 'Stage 1 — ~200 req/s', why: 'Seq scans and per-request connections multiply DB work ~5×, and app + DB fight over 2 cores. Indexes + pooling cut DB cost 5×; a separate DB host gives each tier the whole machine. Microservices would not have helped.' },
    { T: 2500, slo: 500, name: 'Stage 2 — ~2.5K req/s', why: 'One node handles ~1.2K req/s, so you need an LB and ≥3 stateless nodes. Then Postgres saturates: 55% of traffic is location UPDATEs (≈5 units each). Moving live supply to Redis GEO removes ~85% of DB work.' },
    { T: 25000, slo: 250, name: 'Stage 3 — ~25K req/s (SLO tightens to 250 ms)', why: 'The primary now dies of reads (25% of traffic) and the 6% of writes carry +220 ms of synchronous side effects — since 6% > 1%, that IS your p99. Cache/replicas take the reads; Kafka takes side effects off the path. Split services so one saturated dependency doesn\'t exhaust everyone\'s threads.' },
    { T: 150000, slo: 250, name: 'Stage 4 — ~150K req/s', why: 'One single-threaded Redis can\'t take ~187K geo ops/s, and you can\'t replicate your way out of writes. Partition supply by geography (H3 cells on a hash ring) and shard the trip DB; the 1.25× skew factor is why you need more shards than the average suggests.' },
    { T: 1000000, slo: 250, n1: true, name: 'Stage 5 — 1M req/s, must survive losing a region', why: 'A single region caps at 600K req/s in this model — and is a global blast radius anyway. Three active-active regions at ≤ ~60% let the remaining two absorb a region loss. Notice how much capacity is "idle" by design: that\'s the price of N+1.' },
  ];

  function wireLab1(root, ctx) {
    const $ = (sel) => root.querySelector(sel);
    const log = sim.logger($('#sj-log'));
    const st = Object.assign({ T: 10 }, PRESETS.off);
    let M = model(st);
    let chal = null; // {i, passed}
    let lastBn = '';

    const tFromV = (v) => Math.max(1, Math.round(Math.pow(10, v / 100)));
    const vFromT = (t) => Math.round(Math.log10(Math.max(1, t)) * 100);
    const nFromV = (v) => Math.max(1, Math.round(Math.pow(10, v / 100)));
    const vFromN = (n) => Math.round(Math.log10(Math.max(1, n)) * 100);
    const util = (r) => (r < 0.6 ? 'good' : r < 0.85 ? 'warn' : 'bad');
    const setStat = (id, html, tone) => {
      const el = $('#' + id);
      if (!el) return;
      el.querySelector('.stat-value').innerHTML = html;
      el.className = 'stat' + (tone ? ' stat-' + tone : '');
    };

    function syncInputs() {
      $('#sj-t').value = vFromT(st.T);
      $('#sj-n').value = vFromN(st.appN);
      $('#sj-rep').value = st.replicas;
      $('#sj-sh').value = Math.max(0, SHARDS.indexOf(st.shards));
      root.querySelectorAll('#sj-tg input[type=checkbox]').forEach((cb) => (cb.checked = !!st[cb.dataset.k]));
      $('#sj-t').disabled = !!chal;
    }

    function update() {
      M = model(st);
      $('#sj-tv').textContent = sim.fmt(st.T) + ' req/s';
      $('#sj-nv').textContent = st.lb ? st.appN : '1 (no LB)';
      $('#sj-repv').textContent = st.replicas;
      $('#sj-shv').textContent = st.geo ? st.shards : '1 (off)';
      $('#sj-drv').textContent = '≈ ' + sim.fmt((MIX.loc * st.T) * 4) + ' drivers online';
      $('#sj-mix').textContent = `pings ${sim.fmt(M.f.loc)}/s · geo ${sim.fmt(M.f.near)}/s · reads ${sim.fmt(M.f.read)}/s · writes ${sim.fmt(M.f.write)}/s`;
      setStat('sj-p99', sim.fmtMs(M.p99), M.p99 > 500 ? 'bad' : M.p99 > 250 ? 'warn' : 'good');
      setStat('sj-err', sim.pct(M.errRate, 2), M.errRate > 0.01 ? 'bad' : M.errRate > 0.001 ? 'warn' : 'good');
      setStat('sj-cost', '$' + sim.fmt(M.cost), null);
      setStat('sj-bn', M.bn ? `${c.esc(M.bn.name)} <span class="small">${Math.round(M.bn.rho * 100)}%</span>` : '–', M.bn ? util(M.bn.rho) : null);
      setStat('sj-n1', M.n1 === null ? 'n/a (1 region)' : M.n1 ? 'yes ✓' : 'no ✗', M.n1 === null ? null : M.n1 ? 'good' : 'bad');
      setStat('sj-parts', M.parts + (M.parts > 10 ? ' 😬' : ''), null);
      $('#sj-loads').innerHTML = c.table(
        ['Component', 'Load', 'Capacity', 'ρ'],
        Object.values(M.comps).map((x) => [
          c.esc(x.name) + (x.nodes > 1 ? ` <span class="dim">×${x.nodes}</span>` : '') + (x.shards > 1 ? ` <span class="dim">(${x.shards} shards)</span>` : ''),
          `<span class="mono">${sim.fmt(x.load)} ${x.unit}</span>`,
          `<span class="mono">${sim.fmt(x.cap)}</span>`,
          `<b class="${util(x.rho)}">${Math.round(x.rho * 100)}%</b>`,
        ])
      );
      $('#sj-types').innerHTML = c.table(
        ['Request type', 'Share', 'p99', 'Errors'],
        TYPES.map(([k, n]) => [n, sim.pct(MIX[k], 0), `<span class="mono ${M.lat[k] > 250 ? 'bad' : ''}">${sim.fmtMs(M.lat[k])}</span>`, `<span class="mono ${M.err[k] > 0.001 ? 'bad' : ''}">${sim.pct(M.err[k], 2)}</span>`])
      );
      const key = M.bn && M.bn.rho >= 0.85 ? M.bn.id : '';
      if (key && key !== lastBn) log.log(`💥 <b>${c.esc(M.bn.name)}</b> at ${Math.round(M.bn.rho * 100)}% with ${sim.fmt(st.T)} req/s — ${hintFor(M.bn.id)}`, 'err');
      else if (!key && lastBn) log.log(`✅ No component above 85% at ${sim.fmt(st.T)} req/s (p99 ${sim.fmtMs(M.p99)}, ${M.parts} moving parts, ~$${sim.fmt(M.cost)}/mo)`, 'ok');
      lastBn = key;
      if (chal) evalChallenge();
    }

    function hintFor(id) {
      if (id === 'app') return st.lb ? 'add app nodes (or press auto), or split services for more req/s per node.' : 'one app server can\'t take it — enable LB + stateless app tier and add nodes.';
      if (id === 'db') {
        if (!st.idx) return 'seq scans + connection forks: add indexes + PgBouncer.';
        if (!st.sepdb) return 'app and DB share one box: separate the DB host.';
        if (!st.redis) return 'location UPDATEs are melting the DB: move live supply to Redis GEO.';
        if (!st.replicas && !st.cache) return 'the primary is serving reads: add a cache and/or read replicas.';
        if (!st.kafka) return 'synchronous side-effect writes: move them to Kafka consumers.';
        return 'primary write ceiling: geo-shard / add shards.';
      }
      if (id === 'rep') return 'replicas saturated: add replicas per shard, or enable the cache.';
      if (id === 'redis') return 'single-threaded geo index: geo-shard the supply index (more shards).';
      if (id === 'kafka') return 'add partitions/brokers (more shards → more clusters) or go multi-region.';
      if (id === 'lb') return 'one region can\'t (and shouldn\'t) take this: go multi-region active-active.';
      if (id === 'cache') return 'cache cluster hot: add nodes.';
      return '';
    }

    function evalChallenge() {
      const stg = STAGES[chal.i];
      const maxRho = M.bn ? M.bn.rho : 0;
      const checks = [
        [`All components ≤ 80% (max ${Math.round(maxRho * 100)}%${M.bn ? ' — ' + c.esc(M.bn.name) : ''})`, maxRho <= 0.8],
        [`Error rate &lt; 0.1% (now ${sim.pct(M.errRate, 2)})`, M.errRate < 0.001],
        [`p99 ≤ ${stg.slo} ms (now ${sim.fmtMs(M.p99)})`, M.p99 <= stg.slo],
      ];
      if (stg.n1) checks.push(['Survives losing one region (N-1)', M.n1 === true]);
      const pass = checks.every((x) => x[1]);
      $('#sj-chal-body').innerHTML = `<b>${stg.name}</b> — traffic locked at ${sim.fmt(stg.T)} req/s<br>${checks
        .map((x) => `<span class="${x[1] ? 'sj-pass' : 'sj-fail'}">${x[1] ? '✓' : '✗'}</span> ${x[0]}`)
        .join('<br>')}${pass ? `<div style="margin-top:6px">🎉 <b class="good">Stage passed.</b> ${stg.why}</div>` : ''}`;
      $('#sj-cnext').disabled = !pass;
      if (pass && !chal.passed) {
        chal.passed = true;
        log.log(`🎉 ${stg.name} passed at ~$${sim.fmt(M.cost)}/mo with ${M.parts} moving parts.`, 'ok');
      }
      if (!pass) chal.passed = false;
    }

    function startStage(i) {
      chal = { i, passed: false };
      st.T = STAGES[i].T;
      syncInputs();
      log.log(`▶ ${STAGES[i].name}. Fix whatever is red.`, 'info');
      update();
    }

    root.querySelectorAll('#sj-tg input[type=checkbox]').forEach((cb) =>
      cb.addEventListener('change', () => {
        st[cb.dataset.k] = cb.checked;
        if (cb.dataset.k === 'geo' && cb.checked && st.shards === 1) st.shards = 4;
        syncInputs();
        update();
      })
    );
    $('#sj-t').addEventListener('input', (e) => {
      st.T = tFromV(+e.target.value);
      update();
    });
    $('#sj-n').addEventListener('input', (e) => {
      st.appN = nFromV(+e.target.value);
      update();
    });
    $('#sj-rep').addEventListener('input', (e) => {
      st.replicas = +e.target.value;
      update();
    });
    $('#sj-sh').addEventListener('input', (e) => {
      st.shards = SHARDS[+e.target.value];
      if (st.shards > 1 && !st.geo) st.geo = true;
      syncInputs();
      update();
    });
    $('#sj-auto').addEventListener('click', () => {
      if (!st.lb) {
        log.log('Autoscaling needs a load balancer and stateless nodes first (② LB + stateless app).', 'warn');
        return;
      }
      const per = (st.split ? K.appCapSplit : K.appCap) * (st.sepdb ? 1 : K.shared);
      st.appN = Math.min(1995, Math.max(2, Math.ceil(st.T / (per * 0.6))));
      log.log(`Autoscaled app tier to ${st.appN} nodes (target ~60% utilization — headroom for spikes and N-1).`, 'info');
      syncInputs();
      update();
    });
    root.querySelectorAll('#sj-presets [data-preset]').forEach((b) =>
      b.addEventListener('click', () => {
        if (chal) {
          log.log('Presets are disabled in challenge mode — that would be cheating 🙂', 'warn');
          return;
        }
        const p = b.dataset.preset;
        Object.assign(st, PRESETS.off, p === 'off' ? {} : PRESETS[p]);
        syncInputs();
        log.log(p === 'off' ? 'All fixes off.' : `Loaded Stage ${p} reference architecture at ${sim.fmt(st.T)} req/s.`, 'info');
        update();
      })
    );
    $('#sj-cstart').addEventListener('click', () => {
      Object.assign(st, PRESETS.off);
      $('#sj-chint').disabled = false;
      $('#sj-cexit').disabled = false;
      log.clear();
      startStage(0);
    });
    $('#sj-cnext').addEventListener('click', () => {
      if (!chal) return;
      if (chal.i + 1 >= STAGES.length) {
        $('#sj-chal-body').innerHTML = `🏆 <b>Journey complete.</b> You took the system from 10 to 1,000,000 req/s at ~$${sim.fmt(M.cost)}/month with ${M.parts} moving parts. Compare that to Stage 0's $80 — every box had to be earned.`;
        log.log('🏆 Challenge complete!', 'ok');
        chal = null;
        $('#sj-cnext').disabled = true;
        $('#sj-chint').disabled = true;
        syncInputs();
        return;
      }
      startStage(chal.i + 1);
    });
    $('#sj-chint').addEventListener('click', () => {
      if (!chal) return;
      const stg = STAGES[chal.i];
      let h;
      if (M.bn && M.bn.rho > 0.8) h = `${c.esc(M.bn.name)} is at ${Math.round(M.bn.rho * 100)}%: ${hintFor(M.bn.id)}`;
      else if (M.p99 > stg.slo) h = !st.kafka ? 'p99 is dominated by the write path: 6% of requests carry +220 ms of synchronous side effects. Move them to Kafka.' : 'Lower utilization on the request path (more nodes) — queueing delay grows like ρ/(1−ρ).';
      else if (M.errRate >= 0.001) h = 'Something is shedding load — look for a component above 100%.';
      else if (stg.n1 && !M.n1) h = !st.multi ? 'Enable multi-region.' : 'Regional resources must fit at 1.5× load when a region dies: run the app tier at ≤ ~65% (press auto).';
      else h = 'You are passing — press Next.';
      log.log('💡 Hint: ' + h, 'warn');
    });
    $('#sj-cexit').addEventListener('click', () => {
      chal = null;
      $('#sj-cnext').disabled = true;
      $('#sj-chint').disabled = true;
      $('#sj-cexit').disabled = true;
      $('#sj-chal-body').textContent = 'Challenge exited. Free play: the traffic slider is unlocked.';
      syncInputs();
    });

    /* ---------- canvas architecture view ---------- */
    const cv = $('#sj-arch');
    const BOX = {
      cli: { x: 0.01, y: 0.4, w: 0.1, h: 0.2, label: 'Phones' },
      lb: { x: 0.14, y: 0.4, w: 0.12, h: 0.2, label: 'Load balancer' },
      app: { x: 0.3, y: 0.3, w: 0.17, h: 0.4, label: 'App' },
      redis: { x: 0.53, y: 0.03, w: 0.19, h: 0.19, label: 'Redis GEO' },
      cache: { x: 0.53, y: 0.27, w: 0.19, h: 0.19, label: 'Cache' },
      db: { x: 0.53, y: 0.51, w: 0.19, h: 0.21, label: 'DB primary' },
      rep: { x: 0.78, y: 0.51, w: 0.2, h: 0.21, label: 'Read replicas' },
      kafka: { x: 0.53, y: 0.77, w: 0.19, h: 0.19, label: 'Kafka' },
      work: { x: 0.78, y: 0.77, w: 0.2, h: 0.19, label: 'Consumers' },
      ext: { x: 0.78, y: 0.15, w: 0.2, h: 0.19, label: 'Email/Push/PSP' },
    };
    const parts = [];
    function edges() {
      const E = [];
      const cm = M.comps;
      E.push(st.lb ? ['cli', 'lb', 1, 'lb'] : ['cli', 'app', 1, 'app']);
      if (st.lb) E.push(['lb', 'app', 1, 'app']);
      const dbW = MIX.write + (st.redis ? 0 : MIX.loc + MIX.near) + (st.replicas ? 0 : MIX.read * M.missFrac);
      if (st.redis) E.push(['app', 'redis', MIX.loc + MIX.near, 'redis']);
      if (st.cache) E.push(['app', 'cache', MIX.read, 'cache']);
      E.push(['app', 'db', dbW, 'db']);
      if (cm.rep) E.push(['app', 'rep', MIX.read * M.missFrac, 'rep']);
      if (st.kafka) {
        E.push(['app', 'kafka', MIX.write + MIX.loc * 0.3, 'kafka']);
        E.push(['kafka', 'work', 0.2, null]);
        E.push(['work', 'ext', 0.05, null]);
      } else E.push(['app', 'ext', MIX.write, null]);
      return E;
    }
    function center(b, w, h) {
      return [(b.x + b.w / 2) * w, (b.y + b.h / 2) * h];
    }
    function drawBox(g, w, h, id, comp, on, t) {
      const b = BOX[id];
      const x = b.x * w,
        y = b.y * h,
        bw = b.w * w,
        bh = b.h * h;
      g.save();
      g.fillStyle = on ? '#0f172a' : '#0b1020';
      g.fillRect(x, y, bw, bh);
      let col = '#334155';
      if (on && comp) col = comp.rho < 0.6 ? '#22c55e' : comp.rho < 0.85 ? '#eab308' : '#ef4444';
      else if (on) col = '#3b82f6';
      const isBn = comp && M.bn && M.bn.id === comp.id && comp.rho >= 0.8;
      g.lineWidth = isBn ? 2 + 2 * Math.abs(Math.sin(t / 150)) : 1.5;
      if (!on) g.setLineDash([4, 4]);
      g.strokeStyle = isBn && Math.sin(t / 150) > 0 ? '#fca5a5' : col;
      g.strokeRect(x, y, bw, bh);
      g.setLineDash([]);
      g.fillStyle = on ? '#e2e8f0' : '#475569';
      g.font = 'bold 11px ui-monospace, monospace';
      let label = comp ? comp.name : b.label;
      if (id === 'app' && !st.split && st.lb) label = 'App monolith';
      g.fillText(label.slice(0, 26), x + 5, y + 14);
      g.font = '10px ui-monospace, monospace';
      if (!on) {
        g.fillText('off', x + 5, y + 28);
      } else if (comp) {
        g.fillStyle = col;
        g.fillText(Math.round(comp.rho * 100) + '%  ' + sim.fmt(comp.load) + '/' + sim.fmt(comp.cap), x + 5, y + 28);
        g.fillStyle = '#94a3b8';
        let sub = '';
        if (id === 'app') sub = '×' + M.nodes + ' node' + (M.nodes > 1 ? 's' : '') + (st.split ? ' · loc/dispatch/trips/pay' : '');
        if (id === 'db') sub = (st.geo && st.shards > 1 ? '×' + st.shards + ' shards · ' : '') + (st.sepdb ? 'own host' : 'same VM as app');
        if (id === 'redis') sub = st.geo && st.shards > 1 ? '×' + st.shards + ' geo shards (ring)' : 'single instance';
        if (id === 'rep') sub = '×' + comp.count + ' total';
        if (id === 'cache') sub = '×' + comp.nodes + ' nodes';
        if (id === 'kafka') sub = '×' + comp.clusters + ' cluster(s)';
        if (id === 'lb' && st.multi) sub = '3 regions';
        g.fillText(sub.slice(0, 34), x + 5, y + 41);
        const bar = Math.min(1, comp.rho);
        g.fillStyle = '#1e293b';
        g.fillRect(x + 5, y + bh - 9, bw - 10, 5);
        g.fillStyle = col;
        g.fillRect(x + 5, y + bh - 9, (bw - 10) * bar, 5);
      } else {
        g.fillStyle = '#94a3b8';
        const sub = id === 'cli' ? sim.fmt(st.T) + ' req/s' : id === 'ext' ? (st.kafka ? 'async' : 'SYNC +220ms') : id === 'work' ? 'receipts, push, analytics' : '';
        g.fillText(sub, x + 5, y + 28);
      }
      g.restore();
    }
    ctx.raf((t) => {
      const P = sim.prepCanvas(cv);
      if (!P) return;
      const { ctx: g, w, h } = P;
      const E = edges();
      // edges
      E.forEach(([a, b, , , dashed]) => {
        const [x1, y1] = center(BOX[a], w, h);
        const [x2, y2] = center(BOX[b], w, h);
        g.strokeStyle = b === 'ext' && !st.kafka ? '#7f1d1d' : '#1e3a5f';
        g.lineWidth = 1.5;
        if (dashed) g.setLineDash([3, 3]);
        g.beginPath();
        g.moveTo(x1, y1);
        g.lineTo(x2, y2);
        g.stroke();
        g.setLineDash([]);
      });
      if (M.comps.rep) {
        const [x1, y1] = center(BOX.db, w, h);
        const [x2, y2] = center(BOX.rep, w, h);
        g.strokeStyle = '#334155';
        g.setLineDash([2, 4]);
        g.beginPath();
        g.moveTo(x1 + BOX.db.w * w * 0.5, y1 + 6);
        g.lineTo(x2 - BOX.rep.w * w * 0.5, y2 + 6);
        g.stroke();
        g.setLineDash([]);
      }
      // boxes
      const on = {
        cli: true, lb: st.lb, app: true, redis: st.redis, cache: st.cache, db: true, rep: !!M.comps.rep, kafka: st.kafka, work: st.kafka, ext: true,
      };
      Object.keys(BOX).forEach((id) => drawBox(g, w, h, id, M.comps[id], on[id], t));
      // region badge
      g.font = 'bold 11px ui-monospace, monospace';
      g.fillStyle = st.multi ? '#a78bfa' : '#64748b';
      g.fillText(st.multi ? '🌍 3 regions · active-active · each box = per region / busiest shard' : '1 region', 6, h - 6);
      // particles
      const rate = Math.min(5, 0.25 + Math.log10(st.T + 1) * 0.8);
      const totW = E.reduce((a, e) => a + e[2], 0) || 1;
      E.forEach((e, i) => {
        const p = (rate * e[2]) / totW * E.length * 0.35;
        if (Math.random() < p && parts.length < 400) {
          const comp = e[3] ? M.comps[e[3]] : null;
          const drop = comp && comp.rho > 1 && Math.random() < 1 - 1 / comp.rho;
          parts.push({ e: i, a: e[0], b: e[1], t: 0, drop, v: 0.012 + Math.random() * 0.01 });
        }
      });
      for (let i = parts.length - 1; i >= 0; i--) {
        const q = parts[i];
        q.t += q.v;
        if (!BOX[q.a] || !BOX[q.b]) {
          parts.splice(i, 1);
          continue;
        }
        const [x1, y1] = center(BOX[q.a], w, h);
        const [x2, y2] = center(BOX[q.b], w, h);
        let x = x1 + (x2 - x1) * Math.min(q.t, 1);
        let y = y1 + (y2 - y1) * Math.min(q.t, 1);
        let col = q.b === 'ext' && !st.kafka ? '#f97316' : '#60a5fa';
        if (q.drop && q.t > 0.6) {
          col = '#ef4444';
          y += (q.t - 0.6) * 120;
        }
        g.fillStyle = col;
        g.globalAlpha = q.drop && q.t > 0.6 ? Math.max(0, 1.4 - q.t) : 1;
        g.beginPath();
        g.arc(x, y, 2.4, 0, Math.PI * 2);
        g.fill();
        g.globalAlpha = 1;
        if (q.t >= (q.drop ? 1.3 : 1)) parts.splice(i, 1);
      }
    });

    syncInputs();
    update();
    log.log('Traffic is at 10 req/s on a single VM. Drag the slider right and watch what turns red first.', 'info');
  }

  /* ------------------------------------------------------------------ */
  /* LIVE LAB 2 — What breaks first?                                     */
  /* ------------------------------------------------------------------ */
  const ROUNDS = [
    {
      stage: 'Stage 1 · 1 VM (app + Postgres) · 180 req/s',
      metrics: [['host CPU', '97% (postgres 61%, app 30%)'], ['p99', '1.8 s'], ['pg_stat_statements #1', 'nearest drivers, <b>Seq Scan</b>, 4.1 ms × 40/s'], ['pg_stat_statements #2', 'trip history, <b>Seq Scan</b> on 1.2M rows, 180 ms'], ['connections', '210 (one per request)']],
      b: ['App CPU (JSON, TLS)', 'DB doing full scans + per-request connections', 'Network bandwidth', 'Disk full'],
      bi: 1,
      f: ['Rewrite in Rust', 'Indexes (GiST + rider_id,created_at) + PgBouncer', 'Add Kafka', 'Split into microservices'],
      fi: 1,
      why: 'Seq scans and connection forks are multiplying DB work ~5×. <code>EXPLAIN (ANALYZE, BUFFERS)</code>, two indexes and a pooler fix this in an afternoon; nothing about it needs new architecture.',
    },
    {
      stage: 'Stage 1 · DB just moved to its own host · 220 req/s',
      metrics: [['DB CPU', '14%'], ['app CPU', '22%'], ['GET /history p99', '20 ms → <b>66 ms</b> after the move'], ['queries per /history call', '<b>101</b>'], ['app↔DB RTT', '0.4 ms']],
      b: ['DB CPU', 'N+1 queries now paying network RTT', 'Missing cache', 'GC pauses'],
      bi: 1,
      f: ['Add read replica', 'Single JOIN / batched IN query + keyset pagination', 'Bigger DB instance', 'Increase pool size'],
      fi: 1,
      why: '101 × 0.4 ms = 40 ms of pure network. On localhost N+1 was hidden (0.05 ms RTT). Fix the access pattern, not the hardware.',
    },
    {
      stage: 'Stage 2 · 1 app node, separate Postgres · 2,400 req/s',
      metrics: [['app node CPU', '<b>99%</b> (4 vCPU)'], ['DB CPU', '41%'], ['run queue', '18'], ['p99', '2.2 s'], ['5xx', '3%']],
      b: ['Single app node saturated', 'Postgres', 'Load balancer', 'Client bugs'],
      bi: 0,
      f: ['Vertical scale DB', 'LB + N stateless app nodes (sessions out of process)', 'Add Redis cache', 'Sticky sessions'],
      fi: 1,
      why: 'One 4-vCPU node ≈ 1.2K req/s. Horizontal scale requires statelessness first — sessions as JWT/Redis, ride-request state in the DB — then an LB with health checks.',
    },
    {
      stage: 'Stage 2 · LB + 4 app nodes · 2,600 req/s',
      metrics: [['DB CPU', '88%'], ['pg_stat_activity', '<b>wait_event = Lock: tuple</b> ×140'], ['top statement', '<code>UPDATE drivers SET lat=…,lng=…</code>'], ['n_dead_tup(drivers)', '6.1M'], ['PgBouncer cl_waiting', '320']],
      b: ['Disk throughput', 'Location UPDATEs (MVCC + GiST + row-lock contention with dispatch)', 'Too few app nodes', 'Slow network'],
      bi: 1,
      f: ['Add read replicas', 'Live supply → Redis GEO; CAS-reserve instead of FOR UPDATE', 'VACUUM FULL nightly', 'Bigger pool'],
      fi: 1,
      why: 'Replicas cannot absorb writes, and a bigger pool makes lock contention worse. Ephemeral last-write-wins data belongs in memory; the DB keeps status transitions.',
    },
    {
      stage: 'Stage 2 · every deploy',
      metrics: [['5xx during deploy', '<b>~10 s spike of 502s</b>'], ['steady-state 5xx', '0.01%'], ['readinessProbe', 'none'], ['preStop', 'none'], ['SIGTERM handling', 'exit immediately']],
      b: ['LB algorithm', 'Pods killed while still receiving traffic (no draining)', 'DB failover', 'DNS TTL'],
      bi: 1,
      f: ['Switch to least_conn', 'Readiness probe + preStop sleep + graceful shutdown', 'Deploy at night', 'Increase replicas'],
      fi: 1,
      why: 'The LB keeps sending to a pod for a few seconds after it starts terminating. Fail readiness, wait for deregistration (preStop), finish in-flight work, then exit.',
    },
    {
      stage: 'Stage 3 · 22K req/s · Redis GEO healthy',
      metrics: [['DB primary CPU', '<b>93%</b>'], ['statement mix on primary', '<b>78% SELECT</b> (trip status, profile, history)'], ['writes/s', '1.4K'], ['rider app', 'polls GET /trips/{id} every 3 s'], ['replicas', '0']],
      b: ['Writes', 'Reads (incl. polling) on the primary', 'Kafka', 'Load balancer'],
      bi: 1,
      f: ['Shard the DB now', 'Cache + replicas for stale-tolerant reads; push gateway for trip status; RYW reads stay on primary', 'Bigger primary only', 'Drop the history feature'],
      fi: 1,
      why: 'Sharding is a write-scaling tool; this primary is dying of reads. Polling is the biggest chunk — replace it with push. Trip state must stay read-your-writes (primary or session-consistent).',
    },
    {
      stage: 'Stage 3 · trip completion',
      metrics: [['POST /trips/{id}/complete p99', '<b>1.9 s</b>'], ['email provider p99 (today)', '1.7 s'], ['writes share of traffic', '6%'], ['global p99', '1.9 s'], ['DB CPU', '45%']],
      b: ['DB', 'Synchronous side effects in the request path', 'App CPU', 'Kafka lag'],
      bi: 1,
      f: ['Add DB replicas', 'Outbox + Kafka; receipts/push/analytics as consumers', 'Retry email 3×', 'Increase timeout to 5 s'],
      fi: 1,
      why: '6% of requests > 1%, so the slow write path IS the global p99. Retries and longer timeouts make it worse. Publish an event in the same transaction (outbox) and let consumers fail independently.',
    },
    {
      stage: 'Stage 4 · 120K req/s',
      metrics: [['Redis GEO CPU', '<b>100% of 1 core</b>'], ['Redis memory', '3.1 GB of 64 GB'], ['Redis replicas', '2, idle'], ['GEOSEARCH p99', '45 ms (was 1 ms)'], ['DB primaries', '38% each']],
      b: ['Redis memory', 'Single-threaded geo index CPU', 'Network', 'DB'],
      bi: 1,
      f: ['Bigger Redis instance (more RAM)', 'Geo-shard supply by H3 cell on a consistent-hash ring', 'Read from replicas', 'Increase maxclients'],
      fi: 1,
      why: 'Memory is fine; one core is not. Replicas don\'t help because pings are writes (and reading positions from lagging replicas adds staleness). Partition the keyspace by geography.',
    },
    {
      stage: 'Stage 4 · Kafka driver-locations topic (64 partitions, key = city)',
      metrics: [['partition 7 lag', '<b>4.2M msgs</b>'], ['other partitions lag', '~0'], ['partition 7 = ', 'São Paulo'], ['surge prices in SP', '6 minutes stale'], ['consumers', '64, one at 100%']],
      b: ['Too few consumers', 'Hot partition from city key', 'Broker disk', 'Compression'],
      bi: 1,
      f: ['Add 64 more consumers', 'Key by driver_id; aggregate by H3 cell downstream', 'Increase retention', 'acks=0'],
      fi: 1,
      why: 'Extra consumers in the group sit idle — one partition is consumed by one consumer. Key by driver_id for uniform spread with per-driver ordering, and re-aggregate geographically in the surge job.',
    },
    {
      stage: 'Stage 4 · NYE 23:55 · supply sharded by city',
      metrics: [['supply node owning NYC', '<b>100% CPU</b>'], ['cluster average', '34%'], ['NYC match latency', '4.1 s'], ['gossip', 'NYC node flapping SUSPECT/ALIVE'], ['other cities', 'healthy']],
      b: ['Not enough nodes', 'Partition unit (city) too coarse — hot shard', 'Gossip bug', 'Bad deploy'],
      bi: 1,
      f: ['Add 50 nodes', 'Partition NYC into finer H3 cells spread over many nodes; pre-scale before NYE', 'Disable gossip', 'Rate-limit NYC riders'],
      fi: 1,
      why: 'Adding nodes doesn\'t split a single partition. Use a partition unit whose size you control (cells), finer in dense cities, and pre-scale for known peaks.',
    },
    {
      stage: 'Stage 4 · scaling out supply nodes',
      metrics: [['match failures', '<b>6% for ~5 s</b> after each node joins'], ['affected cells', 'exactly those moved to the new node'], ['node CPU', 'fine'], ['ring convergence', '~1.5 s'], ['ping interval', '4 s']],
      b: ['Slow gossip', 'New owner starts with an empty in-memory index', 'DB lag', 'LB'],
      bi: 1,
      f: ['Faster gossip', 'Warm the new owner (state handoff / replay last N s from Kafka) before taking ownership', 'Bigger nodes', 'Restart all nodes'],
      fi: 1,
      why: 'Ownership moved before state did. Hand off or rebuild state (from the previous owner or the location stream) and only then flip ownership — or briefly dual-serve.',
    },
    {
      stage: 'Stage 5 · 2 minutes after US-East failed over',
      metrics: [['US-West TLS handshakes/s', '<b>40× normal</b>'], ['auth service CPU', '100%'], ['US-West p99', '8 s'], ['client retry policy', 'fixed 1 s, no jitter'], ['error rate', '31%']],
      b: ['US-West undersized for steady state', 'Synchronized reconnect/retry storm', 'DNS', 'Ledger'],
      bi: 1,
      f: ['Fail back immediately', 'Full-jitter backoff + Retry-After + edge admission control by priority', 'Double timeouts', 'Disable auth'],
      fi: 1,
      why: 'Failover is a load event. Synchronized clients turn a 1.5× steady-state increase into a 40× handshake spike. Jitter + server-controlled backoff + priority admission make it a ramp.',
    },
  ];

  S.lab2 = () => `
    <h2>LIVE LAB — "What breaks first?"</h2>
    <p>Real incidents don't arrive labelled. You get a stage and a dashboard snapshot; pick the bottleneck <i>and</i> the fix. Both must be right.
    Distractors are the answers people actually give in interviews.</p>
    ${c.lab(
      'What breaks first? — diagnose the snapshot',
      'Read the metrics, choose the bottleneck, choose the fix, submit. 12 rounds.',
      `<div class="row"><span class="pill" id="sj2-prog"></span><span class="pill" id="sj2-score"></span>
         <button class="btn btn-xs btn-ghost" id="sj2-restart">Restart</button></div>
       <div id="sj2-round"></div>
       <div class="row"><button class="btn btn-primary btn-sm" id="sj2-submit">Submit</button><button class="btn btn-sm" id="sj2-next" disabled>Next round →</button></div>
       <div id="sj2-fb" style="margin-top:10px"></div>`
    )}
  `;

  function wireLab2(root) {
    const $ = (s) => root.querySelector(s);
    let i = 0,
      score = 0,
      pick = { b: -1, f: -1 },
      done = false;
    const order = ROUNDS.map((_, k) => k);
    function render() {
      const r = ROUNDS[order[i]];
      pick = { b: -1, f: -1 };
      done = false;
      $('#sj2-prog').textContent = `Round ${i + 1} / ${ROUNDS.length}`;
      $('#sj2-score').textContent = `Score ${score}`;
      $('#sj2-fb').innerHTML = '';
      $('#sj2-next').disabled = true;
      $('#sj2-submit').disabled = false;
      $('#sj2-round').innerHTML = `<h4 style="margin:8px 0">${r.stage}</h4>
        <div class="sj-snap">${c.table(['Metric', 'Value'], r.metrics)}</div>
        <div class="small muted">1. What is the bottleneck?</div>
        <div class="sj-opts" data-g="b">${r.b.map((o, k) => `<button class="btn btn-sm" data-i="${k}">${o}</button>`).join('')}</div>
        <div class="small muted">2. What is the right fix?</div>
        <div class="sj-opts" data-g="f">${r.f.map((o, k) => `<button class="btn btn-sm" data-i="${k}">${o}</button>`).join('')}</div>`;
      root.querySelectorAll('#sj2-round .sj-opts').forEach((grp) =>
        grp.addEventListener('click', (e) => {
          const btn = e.target.closest('button');
          if (!btn || done) return;
          pick[grp.dataset.g] = +btn.dataset.i;
          grp.querySelectorAll('button').forEach((x) => x.classList.toggle('sel', x === btn));
        })
      );
    }
    $('#sj2-submit').addEventListener('click', () => {
      if (done) return;
      const r = ROUNDS[order[i]];
      if (pick.b < 0 || pick.f < 0) {
        $('#sj2-fb').innerHTML = c.callout('warn', 'Pick both', 'Choose a bottleneck and a fix first.');
        return;
      }
      done = true;
      const okB = pick.b === r.bi,
        okF = pick.f === r.fi;
      score += (okB ? 1 : 0) + (okF ? 1 : 0);
      ['b', 'f'].forEach((g) => {
        const correct = g === 'b' ? r.bi : r.fi;
        root.querySelectorAll(`#sj2-round .sj-opts[data-g="${g}"] button`).forEach((x, k) => {
          x.classList.remove('sel');
          if (k === correct) x.classList.add('ok');
          else if (k === pick[g]) x.classList.add('no');
        });
      });
      $('#sj2-fb').innerHTML = c.callout(okB && okF ? 'tip' : 'warn', okB && okF ? 'Correct — both' : `Bottleneck ${okB ? '✓' : '✗'} · Fix ${okF ? '✓' : '✗'}`, r.why);
      $('#sj2-score').textContent = `Score ${score} / ${(i + 1) * 2}`;
      $('#sj2-submit').disabled = true;
      $('#sj2-next').disabled = false;
      if (i + 1 >= ROUNDS.length) {
        $('#sj2-next').disabled = true;
        $('#sj2-fb').innerHTML += c.callout('key', 'Final score', `${score} / ${ROUNDS.length * 2}. ${score >= 20 ? 'Staff-level diagnosis.' : score >= 14 ? 'Solid — revisit the rounds you missed.' : 'Re-read the stage sections, then retry.'}`);
      }
    });
    $('#sj2-next').addEventListener('click', () => {
      if (i + 1 < ROUNDS.length) {
        i++;
        render();
      }
    });
    $('#sj2-restart').addEventListener('click', () => {
      i = 0;
      score = 0;
      for (let k = order.length - 1; k > 0; k--) {
        const j = Math.floor(Math.random() * (k + 1));
        [order[k], order[j]] = [order[j], order[k]];
      }
      render();
    });
    render();
  }

  /* ------------------------------------------------------------------ */
  /* Staff-level hard questions                                          */
  /* ------------------------------------------------------------------ */
  S.hard = () => `
    <h2>Staff-level hard questions</h2>
    <p>These are the follow-ups that separate "knows the boxes" from "has operated the boxes". Try answering out loud before opening each one.</p>
    ${c.details('Q1. "Why not just shard supply by city? It\'s simple and matches the business."', `
      <p><b>Because the partition unit must be smaller than the hottest load you'll ever put on one node.</b> City size is Zipf-distributed:
      the top city can carry ~8–12% of global supply pings (estimate). At 1M pings/s that's 100K writes/s on one shard plus every nearby-drivers query for that city —
      above what one single-threaded index (≈80–100K simple ops/s for Redis) can do, and you cannot split it without a re-architecture.</p>
      <p>Better: partition by <b>H3 cell</b> (e.g. res 5–6 for ownership, ~250 km² / ~36 km²), so a hot city spans dozens of nodes, and a hot cell can be split to a finer resolution.
      Keep <i>city</i> as a <b>failure-domain / deployment</b> boundary (cells, config, rollouts) — not as the data partition key. The cost: queries near cell borders touch 2–3 owners (k-ring fan-out), which is bounded and cheap.</p>`)}
    ${c.details('Q2. "At what point do you stop scaling the DB vertically?"', `
      <p>When any of these hits, regardless of headroom on the others:</p>
      <ul><li><b>Write throughput</b> of a single primary: WAL/binlog fsync and replication apply are serial-ish; ~10–30K simple writes/s on good NVMe is a realistic ceiling for an OLTP row-store with indexes.</li>
      <li><b>Recovery time</b>: a 10 TB primary takes hours to rebuild a replica or restore; if RTO is minutes, the dataset per node must be small.</li>
      <li><b>Blast radius</b>: one primary = every city down during failover (30–60 s at best).</li>
      <li><b>Next instance size costs 2× for &lt;1.6× throughput</b> (NUMA, lock contention).</li></ul>
      <p>The staff move is to <b>remove load before adding hardware</b>: move ephemeral writes (locations) out, move stale-tolerant reads to replicas/caches, push instead of poll.
      In this module's model that buys ~20× before sharding is necessary.</p>`)}
    ${c.details('Q3. "Redis GEO vs an in-process geo index inside the matching service — which and why?"', `
      <table><tr><th></th><th>Redis GEO (stage 2–3)</th><th>In-process sharded index (stage 4+)</th></tr>
      <tr><td>Latency</td><td>0.3–1 ms network hop</td><td>~10–50 µs memory access</td></tr>
      <tr><td>Throughput</td><td>One core per instance (~80–100K ops/s)</td><td>All cores, lock-striped per cell</td></tr>
      <tr><td>Ops</td><td>Managed, simple, well known</td><td>You own membership, rebalancing, warm-up</td></tr>
      <tr><td>Data model</td><td>lat/lng + member only; status in another key → two round trips</td><td>Driver struct: position, heading, status, vehicle type, ETA hints together</td></tr></table>
      <p>Redis is right until single-core CPU or the 2-RTT "position + status" join hurts. Then co-locate state with the compute that uses it (supply/dispatch shards, Ringpop-style).
      Uber's dispatch historically did this: stateful Node.js services coordinated by Ringpop (SWIM gossip + consistent hashing + request forwarding), open-sourced in 2015.</p>`)}
    ${c.details('Q4. "A driver accepts a trip; the supply index still shows them AVAILABLE for 300 ms. How do you prevent double dispatch?"', `
      <p>The index is a <b>cache of eligibility</b>, not the source of truth. Dispatch must <b>reserve</b> with an atomic compare-and-set against the authoritative owner:</p>
      ${c.code(`-- authoritative (trip/driver state store)
UPDATE driver_state SET status='RESERVED', trip_id=$1, version=version+1
 WHERE driver_id=$2 AND status='AVAILABLE' AND version=$3;
-- 0 rows => someone else won; pick next candidate`, { lang: 'sql', title: 'Reservation via CAS' })}
      <p>If the supply shard is the owner of the driver (single-writer per driver), the CAS can be in memory on that shard and the durable write follows. Either way: <b>exactly one owner decides</b>,
      the offer has a TTL (e.g. 15 s), and an expired/declined offer releases the reservation. The index converges via the next ping or a status event.</p>`)}
    ${c.details('Q5. "Size a cell for stage 5. How many cells, how big?"', `
      <p>Assumptions (estimates): 1M req/s global peak, 3 regions, and you want any one region to absorb the loss of another (N+1 at region level).</p>
      <ul><li>Per-region design load = 1M / 2 = 500K req/s (survive one region down).</li>
      <li>Cell = full stack (gateway, supply shards, matching, trip DB shards) serving a set of cities; cap cell at ~50K req/s so a bad deploy or poison data hurts ≤5% of riders.</li>
      <li>⇒ ~10 cells per region at failover load; ~7 at normal load (≈70% utilization).</li>
      <li>Cities are assigned to cells by bin-packing on <b>peak</b> (not average) load; mega-cities can span multiple cells by H3 region.</li></ul>
      <p>The cost is ~1.5–2× hardware vs an un-celled design and a routing layer that maps city → cell. The payoff is bounded blast radius and the ability to roll out per cell.</p>`)}
    ${c.details('Q6. "Multi-region active-active: what is global and what is local, and what happens to an in-flight trip during failover?"', `
      <ul><li><b>Local (region/cell-pinned)</b>: live locations, supply index, matching state, in-flight trip state. High write, short-lived, latency-sensitive.</li>
      <li><b>Global (replicated)</b>: user accounts, payment instruments, ledger (strongly consistent, written in a home region with sync/quorum replication), city config.</li></ul>
      <p>In-flight trips: replicate trip state asynchronously to a paired region (lag ~100s of ms). On failover, the driver app keeps the trip locally, re-registers with the new region and <b>re-uploads</b> its trip state & GPS trail;
      the server reconciles by trip version. Uber has publicly described using the driver phone as a source of state during datacenter failover — the device is the replica that survives.
      Billing waits for reconciliation; fares are computed from the GPS trail, and the ledger write is idempotent on trip_id.</p>`)}
    ${c.details('Q7. "Your p99 is fine but riders complain matching is slow. What are you missing?"', `
      <p>You are measuring <b>request</b> latency, not <b>user-journey</b> latency. A match is: request → candidate search → offer → driver accept (human, 5–15 s) → confirm → push.
      Server p99 can be 80 ms while time-to-match is 40 s because offers time out, drivers decline, or the push gateway delivers late.</p>
      <p>Track journey SLIs: time-to-first-offer, accept rate, time-to-match p50/p95 per city, push delivery latency. Alert on them per city — a single city's regression vanishes in a global average.</p>`)}
    ${c.details('Q8. "New Year\'s Eve is in 3 weeks. Walk me through capacity planning."', `
      <ol><li><b>Forecast</b> per city per 5-min bucket from last year's NYE × YoY growth (e.g. NYC 4× normal Saturday peak at 00:00–00:30; estimate).</li>
      <li><b>Translate</b> into per-service load using the request mix (pings/s depend on online drivers, not riders; quotes/s spike 10× as riders refresh during surge).</li>
      <li><b>Pre-scale</b> stateful tiers (supply shards, DB, Kafka partitions) days ahead — they can't autoscale in seconds; split the hottest cells in advance.</li>
      <li><b>Load-test</b> in production with synthetic traffic tagged for drop, at 1.2× forecast, per cell.</li>
      <li><b>Code/config freeze</b> and pre-agreed <b>shed order</b>: analytics → history → quotes with cached prices → never trip state/payments.</li>
      <li>On the night: war room, per-city dashboards, kill switches tested beforehand.</li></ol>`)}
    ${c.details('Q9. "Why not go straight to the stage-5 architecture on day one?"', `
      <p>Because every stage <b>adds failure modes and fixed cost</b>: sharding adds rebalancing, cross-shard queries and hot shards; Kafka adds lag, duplicates and ordering;
      multi-region adds split-brain and reconciliation. A 10-driver launch city on a 3-region cell architecture is ~$50K+/month (estimate) and a team of 20 to operate,
      to serve traffic one VM handles. Design <b>seams</b> early (stateless app, idempotency keys, event outbox, city_id on every row, IDs that don't need a central sequence) so later stages are migrations, not rewrites.</p>`)}
  `;

  /* ------------------------------------------------------------------ */
  /* Quiz + takeaways                                                    */
  /* ------------------------------------------------------------------ */
  const QUIZ = [
    {
      q: 'At ~1K req/s the Postgres primary shows heavy "Lock: tuple" waits on UPDATE drivers SET lat/lng. Which fix addresses the cause?',
      options: ['Add two read replicas', 'Increase the PgBouncer pool size', 'Move live driver positions to an in-memory geo index (Redis GEO) and keep only status transitions in the DB', 'Run VACUUM FULL nightly'],
      answer: 2,
      explain: 'Replicas don\'t take writes; a bigger pool increases contention; VACUUM FULL locks the table. Ephemeral last-write-wins data belongs in memory.',
    },
    {
      q: 'A /history endpoint went from 20 ms to 66 ms p99 after moving the DB to a separate host. Each call issues 101 queries. Most likely cause?',
      options: ['DB CPU saturation', 'N+1 queries now each paying a ~0.4 ms network round trip', 'Missing read replica', 'GC pauses'],
      answer: 1,
      explain: '101 × 0.4 ms ≈ 40 ms extra. On localhost the RTT was ~0.05 ms, hiding the N+1.',
    },
    {
      q: 'Your Kafka topic is keyed by city. One partition has millions of messages of lag. Adding consumers to the group…',
      options: ['Fixes it linearly', 'Does nothing for that partition — one partition is consumed by at most one consumer in a group', 'Causes data loss', 'Reduces producer throughput'],
      answer: 1,
      explain: 'Parallelism is bounded by partitions; the fix is a better key (driver_id) with downstream geographic aggregation.',
    },
    {
      q: 'Why does a 6% share of slow write requests dominate global p99?',
      options: ['It doesn\'t; p99 only reflects reads', 'Any class of requests larger than 1% of traffic with slow tails sets the p99 of the mixture', 'Because writes hold locks', 'Because of TCP slow start'],
      answer: 1,
      explain: 'p99 of a mixture is ≥ the p83 of a 6% class (1% / 6%). Fix the slow class (async side effects) to fix the global tail.',
    },
    {
      q: 'Which data is the best candidate to be region-local (not globally replicated synchronously) in a multi-region design?',
      options: ['Payment ledger', 'User accounts', 'Live driver locations and the supply index', 'Promo code redemptions'],
      answer: 2,
      explain: 'Locations are high-write, ephemeral and only useful near where they were produced. Ledger/accounts need strong consistency across regions.',
    },
    {
      q: 'After a regional failover, the surviving region sees 40× normal TLS handshakes and auth melts. The best fix is…',
      options: ['Fail back immediately', 'Client full-jitter exponential backoff + Retry-After + priority admission at the edge', 'Increase client timeouts', 'Disable TLS'],
      answer: 1,
      explain: 'Synchronized retries create a thundering herd. Spread it (jitter), let the server control pace (Retry-After), and admit the most valuable traffic first.',
    },
    {
      q: 'Supply is partitioned by city. On NYE the NYC node is at 100% while the cluster average is 34%. Adding 50 nodes will…',
      options: ['Fix it, by consistent hashing', 'Not help — a single partition cannot be split across nodes; use finer H3 cells for dense cities', 'Make it worse due to gossip', 'Fix it only if nodes are bigger'],
      answer: 1,
      explain: 'Partition granularity, not node count, limits a hot key. Choose partition units you can split.',
    },
    {
      q: 'A new supply node joins the ring and match failures spike for ~5 s on the cells it took over. Root cause?',
      options: ['Gossip too slow', 'The new owner serves before it has state (empty in-memory index)', 'Consistent hashing moved all cells', 'Clock skew'],
      answer: 1,
      explain: 'Consistent hashing moves only ~1/N of keys, but those keys arrive cold. Warm (handoff or replay from Kafka) before flipping ownership.',
    },
    {
      q: 'Which statement about read replicas for trip state is correct?',
      options: ['Always read trip state from replicas to save the primary', 'Trip state reads that follow a user\'s own write need read-your-writes: primary, or a replica that has caught up to the write\'s GTID/LSN', 'Replicas are always consistent with semi-sync replication', 'Use replicas only for writes'],
      answer: 1,
      explain: 'Async replicas lag; semi-sync only guarantees receipt, not apply. Route RYW reads to the primary or wait for the position.',
    },
  ];

  const TAKEAWAYS = [
    'Scale by <b>removing work</b> before adding machines: indexes, pooling, fixing N+1, moving ephemeral writes out of the DB, push instead of poll.',
    'At each stage name <b>what breaks first with numbers</b> (capacity × utilization), the fix, and the <b>new failure modes</b> the fix introduces.',
    'Live locations are <b>ephemeral, last-write-wins</b> data — the first thing to leave the relational DB, and later the first thing to geo-shard.',
    'Sharding is a <b>write</b>-scaling tool; replicas and caches are <b>read</b>-scaling tools; queues are <b>latency</b>-decoupling tools. Don\'t mix them up.',
    'Partition by <b>units you can split</b> (H3 cells, logical shards), not by business entities with Zipf sizes (cities). Keep cities as failure/deploy domains.',
    'Stateful in-memory tiers need membership, ownership, forwarding and <b>warm handoff</b> — Ringpop-style designs trade simplicity for microsecond reads.',
    'At 1M req/s: <b>cells</b> bound blast radius, regions are active-active with local hot data and global consistent money data, and every client retries with <b>jitter</b>.',
    'Plan capacity for the <b>peak of the peak</b> (NYE per city), pre-scale stateful tiers, and agree the load-shed order before the night.',
  ];

  CA.register({
    id: 'scaling-journey',
    section: 'journey',
    order: 40,
    title: 'From 1 Request to 1 Million: The Scaling Journey',
    level: 'Advanced',
    minutes: 75,
    labs: 2,
    tags: ['scaling', 'capacity planning', 'bottlenecks', 'sharding', 'multi-region', 'cells', 'redis geo', 'kafka'],
    summary: 'Six stages from one VM to 1M req/s across regions: what breaks first (with the math), the fix, the new failure modes and the cost — plus a scale-it-up simulator and a bottleneck diagnosis game.',
    render(root, ctx) {
      root.classList.add('m-scaling-journey');
      root.innerHTML =
        S.style() +
        S.intro() +
        S.dialogue() +
        S.stage0() +
        S.stage1() +
        S.stage2() +
        S.stage3() +
        S.stage4() +
        S.stage5() +
        S.scenarios() +
        S.lab1() +
        S.lab2() +
        S.hard() +
        c.quiz(QUIZ) +
        c.takeaways(TAKEAWAYS);
      wireLab1(root, ctx);
      wireLab2(root, ctx);
    },
  });
})();
