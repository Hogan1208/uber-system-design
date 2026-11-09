# Mini-Uber — the practical lab server

A runnable, instrumented mini-Uber backend you can **watch, load-test, break and scale**. It is the hands-on companion to the
web platform (open it at <http://localhost:7070/> once the server is running; the guided tour is module
[`#/live-system-lab`](http://localhost:7070/#/live-system-lab)).

```
node server/index.js                      # zero npm dependencies (Node ≥ 20)
open http://localhost:7070/server/dashboard.html
```

Two ways to run it:

| Mode | Command | What it shows |
|---|---|---|
| **Single process** (zero deps) | `node server/index.js` | Every service as a separate module in one process, a city simulator with up to thousands of drivers, a live dashboard, chaos buttons, distributed-trace panel. |
| **Distributed** (Docker) | `cd server/docker && docker compose up -d --build --scale api=4` | nginx → N stateless API replicas + K ingestion replicas, Redis (geo index, locks, idempotency) and Postgres (trips, OCC, outbox). Real horizontal scaling, real failover, real distributed race conditions. |

---

## 1. Architecture (single-process mode)

```
                ┌───────────────────────────── node server/index.js (:7070) ─────────────────────────────┐
  browser ──────┤ static files (whole platform)          /server/dashboard.html  ◀── SSE /api/stream ────┤
  loadgen ──────┤                                                                                         │
  simulator ────┤  lib/http Router  (REST, CORS, X-Served-By, Idempotency-Key)                             │
  (direct or    │      │                                                                                  │
   HTTP)        │      ├─▶ location ──▶ geo-index (hex cells: cell → Set<driver>, k-ring search)          │
                │      │      │ seq dedupe, staleness eviction                                            │
                │      │      └─▶ bus: driver-locations (8 partitions)                                    │
                │      ├─▶ pricing  (per-cell demand/supply, sliding window → smoothed surge; HMAC quotes) │
                │      ├─▶ eta      (A* on the road grid, river + 4 bridges, cell-pair cache)              │
                │      ├─▶ trips    (state machine, version/CAS, idempotency keys, OUTBOX)                 │
                │      │      └─ outbox relay ─▶ bus: ride-requests ─▶ matching shards 0..3 (consumer group)│
                │      │                         bus: trip-events  ─▶ payments, analytics consumers       │
                │      ├─▶ matching (k-ring candidates → ETA rank → offer w/ timeout → accept → CAS assign; │
                │      │             greedy or batched Hungarian window; shard failover / rebalancing)      │
                │      └─▶ payments (authorize/capture, retries with idempotency keys, fake PSP w/ chaos)   │
                │  lib/net: every cross-service call goes through a fake network (latency, partitions)     │
                │  lib/metrics: counters, meters, sliding p50/p95/p99, per-service QPS/err, bus lag         │
                │  lib/trace: per-trip timeline across services (the "distributed trace" panel)           │
                └─────────────────────────────────────────────────────────────────────────────────────────┘
```

### Distributed mode (Docker)

```
 loadgen ──▶ nginx :7080 (L7 LB, DNS re-resolve, proxy_next_upstream failover)
               ├── /api/drivers/:id/location, /api/locations ──▶ ingest ×K  (MODE=ingest)
               │                                                   └─ Lua: seq check + HSET + GEOADD + ZADD (atomic)
               └── everything else ─────────────────────────────▶ api ×N     (MODE=api, stateless)
                                                                     │
          ┌──────────────────────────── Redis ───────────────────────┴───────────────── Postgres ─────────────┐
          │ geo:drivers (GEOSEARCH)   lock:driver:{id} (SET NX PX)       trips (version column → OCC)          │
          │ busy:driver:{id} (SET … GET)   idem:{key} (SET NX EX)        outbox (written in the SAME statement)│
          │ demand:{cell}:{slot} (surge)   stats:*   trip-events (XADD)  ◀── relay: FOR UPDATE SKIP LOCKED     │
          └─────────────────────────────────────────────────────────────────────────────────────────────────────┘
```

---

## 2. Services ↔ Uber design concepts

| File | What it does here | Concept in the platform |
|---|---|---|
| `services/location.js` | Ingests GPS pings, drops duplicate/out-of-order pings by per-driver `seq`, evicts drivers silent > 15 s, publishes to `driver-locations`. | [#/location-ingestion](../#/location-ingestion) |
| `services/geo-index.js` | Hexagonal cell grid (450 m hexes, ≈ H3 res 8): `cell → Set<driverId>`, moves drivers between cells, k-ring search expanding until enough candidates. | [#/geospatial-indexing](../#/geospatial-indexing) |
| `services/matching.js` | 4 matcher shards consuming `ride-requests` partitions. Candidate search → ETA rank → offer with 10 s timeout → accept/decline → **CAS assignment** (driver version) so a driver can never get two trips. Greedy or **batched** (Hungarian min-cost per window). Shard kill → partitions rebalanced after the session timeout. Load shedding when requests are older than `matchTimeoutMs`. | [#/matching-dispatch](../#/matching-dispatch) |
| `services/eta.js` | A* on a 48×40 synthetic road grid (arterials faster, a river crossable only on 4 bridges, rush-hour traffic), cached per (cell, cell). Fallback to straight-line × detour when the ETA call times out. | [#/eta-routing-maps](../#/eta-routing-maps) |
| `services/pricing.js` | Demand per cell over a sliding window vs idle supply → multiplier with exponential smoothing and cap. Quotes are **HMAC-signed** (`node:crypto`) with a TTL, so the ride request can't tamper with the price. | [#/surge-pricing](../#/surge-pricing) |
| `services/trips.js` | Trip state machine (`REQUESTED → MATCHING → DRIVER_ASSIGNED → DRIVER_ARRIVED → IN_PROGRESS → COMPLETED`), optimistic concurrency (`version`), idempotency keys (same key → same trip; same key + different body → 422), **transactional outbox** → event bus. | [#/trip-lifecycle](../#/trip-lifecycle), [#/api-data-model](../#/api-data-model) |
| `services/payments.js` | Authorize at request, capture at trip end, retries with exponential backoff, **idempotency keys to the PSP**. The fake PSP has configurable failures, timeouts (request succeeded but the response was lost!) and outage. Counts double charges. | [#/payments-ledger](../#/payments-ledger) |
| `lib/bus.js` | Kafka-like bus: topics × partitions, keyed partitioning, consumer groups with partition ownership, committed offsets, in-flight tracking, lag (messages and ms), redelivery after rebalance, fencing of zombie consumers. | [#/caching-and-queues](../#/caching-and-queues) |
| `stream.js` | SSE stream: keyframe + compact deltas (~5 frames/s, a few KB each even with 2000 drivers). | [#/realtime-communication](../#/realtime-communication) |
| `lib/metrics.js`, `lib/trace.js`, `lib/proc.js` | p50/p95/p99 over a sliding window, QPS, error rates, gauges, Prometheus text format, per-trip traces, CPU + event-loop delay. | [#/reliability-observability](../#/reliability-observability) |
| `loadgen.js` | Open-loop load generator with a ladder that finds the knee. | [#/scaling-journey](../#/scaling-journey), [#/application-scaling](../#/application-scaling) |
| `distributed/*`, `docker/*` | Stateless replicas + shared Redis/Postgres, LB failover, distributed locks. | [#/application-scaling](../#/application-scaling), [#/database-scaling](../#/database-scaling), [#/multi-region-failover](../#/multi-region-failover) |

---

## 3. Running it

```bash
node server/index.js                                  # :7070, simulator with 300 drivers ("city" preset)
PORT=7171 node server/index.js --drivers 2000 --rider-rate 20
node server/index.js --no-sim                         # API only (for load tests)
node server/index.js --transport http                 # simulator talks to the server over real HTTP instead of direct calls
SIM=off PORT=7071 node server/index.js                # same as --no-sim
```

* Platform: <http://localhost:7070/> · Dashboard: <http://localhost:7070/server/dashboard.html>
* The API sends `Access-Control-Allow-Origin: *`, so the platform served from elsewhere (e.g. `python3 -m http.server 8765`)
  can still connect to `http://localhost:7070/api/stream`.

### Load generator

```bash
node server/loadgen.js --drivers 5000 --riders-per-sec 200 --duration 60 --target http://localhost:7070
node server/loadgen.js --ladder                          # 1 → 10 → 100 → 1k → 3k → 10k → 20k → 40k req/s
node server/loadgen.js --ladder --levels 100,1000,5000 --step 10 --mix loc:85,nearby:8,estimate:4,ride:3
node server/loadgen.js --scenario race --drivers 20 --concurrency 400   # double-dispatch race
```

Open-loop (requests are sent on schedule whether or not earlier ones finished — like real users, so it doesn't hide
queueing, the "coordinated omission" trap), spread over `worker_threads`, keep-alive agent, log-bucket histograms.
The knee rule: achieved < 90 % of offered, **or** errors > 1 %, **or** p99 > max(5 × baseline p99, 50 ms).

---

## 4. API (curl)

```bash
B=http://localhost:7070
# drivers
curl -XPOST $B/api/drivers/d1/location -H 'content-type: application/json' -d '{"lat":37.77,"lng":-122.42,"seq":1}'
curl -XPOST $B/api/locations -H 'content-type: application/json' -d '{"updates":[{"id":"d2","lat":37.771,"lng":-122.421,"seq":1}]}'
curl -XPOST $B/api/drivers/d1/status   -H 'content-type: application/json' -d '{"status":"offline"}'   # online|idle|offline
curl $B/api/drivers/d1            ;  curl $B/api/drivers/d1/offer          # pending offer(s) for a driver
curl "$B/api/nearby?lat=37.771&lng=-122.421"
# rider: quote → ride (retry-safe)
curl -XPOST $B/api/fare-estimate -H 'content-type: application/json' \
     -d '{"riderId":"r1","pickup":{"lat":37.771,"lng":-122.421},"dropoff":{"lat":37.79,"lng":-122.40}}'
curl -i -XPOST $B/api/rides -H 'content-type: application/json' -H 'Idempotency-Key: ride-r1-001' \
     -d '{"riderId":"r1","pickup":{"lat":37.771,"lng":-122.421},"dropoff":{"lat":37.79,"lng":-122.40},"quoteToken":"<token>"}'
#   → 201 first time; the same request again → 200 + "Idempotent-Replayed: true" (same trip); same key, other body → 422
# offers and trip lifecycle
curl -XPOST $B/api/offers/<offerId>/accept  -H 'content-type: application/json' -d '{"driverId":"d1"}'   # or /decline
curl -XPOST $B/api/trips/<tripId>/arrive    -H 'content-type: application/json' -d '{"driverId":"d1"}'
curl -XPOST $B/api/trips/<tripId>/start     -H 'content-type: application/json' -d '{"driverId":"d1","expectedVersion":4}'
curl -XPOST $B/api/trips/<tripId>/end       -H 'content-type: application/json' -d '{"driverId":"d1"}'
curl -XPOST $B/api/trips/<tripId>/cancel    -H 'content-type: application/json' -d '{"by":"rider"}'
curl $B/api/trips/<tripId>        ;  curl $B/api/trips/<tripId>/trace   ;  curl "$B/api/trips?limit=20"
# observability
curl $B/api/metrics ; curl "$B/api/metrics?format=prom" ; curl $B/api/summary ; curl $B/api/bus ; curl $B/api/state
curl -N $B/api/stream                       # Server-Sent Events: "hello" then "tick" frames ~5/s
# simulator + system config
curl $B/api/sim/config
curl -XPOST $B/api/sim/config -H 'content-type: application/json' -d '{"drivers":2000,"riderRate":20,"batchMatching":true,"batchWindowMs":2000}'
curl -XPOST $B/api/sim/preset -H 'content-type: application/json' -d '{"name":"busy"}'     # one|small|city|busy|mega
curl -XPOST $B/api/sim/concert -H 'content-type: application/json' -d '{"durationSec":60,"multiplier":10}'
curl -XPOST $B/api/config -H 'content-type: application/json' -d '{"casEnabled":false}'   # works with --no-sim too
# chaos
curl -XPOST $B/api/chaos -H 'content-type: application/json' -d '{"etaLatencyMs":400}'
curl -XPOST $B/api/chaos -H 'content-type: application/json' -d '{"pspTimeoutRate":0.3}'          # or pspFailureRate, pspOutage:true
curl -XPOST $B/api/chaos -H 'content-type: application/json' -d '{"killShard":"shard-1"}'         # reviveShard; failoverMs
curl -XPOST $B/api/chaos -H 'content-type: application/json' -d '{"dropLocationRate":0.5}'
curl -XPOST $B/api/chaos -H 'content-type: application/json' -d '{"partition":{"a":"matching","b":"eta","on":true}}'
curl -XPOST $B/api/chaos -H 'content-type: application/json' -d '{"reset":true}'
curl $B/api/cluster/stats ; curl -XPOST $B/api/admin/reset
```

Distributed mode exposes the same paths (`/api/health`, `/api/nearby`, `/api/fare-estimate`, `/api/rides`,
`/api/trips/:id[/:action]`, `/api/drivers/:id/location`, `/api/locations`, `/api/cluster/stats`, `/api/admin/reset`,
`/api/summary`, `/api/metrics`) on `http://localhost:7080`. It **auto-assigns** the nearest free driver instead of
offer → accept, to keep the cross-replica race easy to see.

---

## 5. Experiments

Numbers below are real runs on the author's laptop (Apple Silicon, Node 26, Docker Desktop with 18 CPUs). Yours will differ — the *shape* is the lesson.

### Experiment 1 — find the knee with `--ladder`
```bash
node server/index.js --drivers 1500 --rider-rate 15     # simulator keeps running during the test
node server/loadgen.js --ladder --step 8
```
Observed (85 % location pings, 8 % nearby, 4 % estimate, 3 % rides):

| offered/s | achieved/s | p50 | p99 | errors | server CPU |
|---:|---:|---:|---:|---:|---:|
| 1 | 0.9 | 2.2 ms | 8.4 ms | 0 % | 5 % |
| 100 | 100 | 0.49 ms | 1.9 ms | 0 % | 4 % |
| 1 000 | 1 000 | 0.61 ms | 3.5 ms | 0 % | 13 % |
| 10 000 | 10 000 | 0.82 ms | 3.1 ms | 0 % | 44 % |
| 20 000 | 19 996 | 0.73 ms | 19 ms | 0 % | 79 % |
| 30 000 *(`--levels …,30000`)* | 28 783 | — | **8 655 ms** | 3.1 % | saturated |
| 40 000 | 24 276 | 1 903 ms | **9 175 ms** | 25 % | saturated |

(The 1 req/s row is noisy: a cold keep-alive connection and JIT warm-up dominate a handful of samples.)

**What to observe:** latency is flat for 4 orders of magnitude, then explodes over one step: *knee between 20k and 30k req/s*.
Throughput past the knee goes **down** (40k offered → 24k achieved, less than at 30k), because work is spent on requests that
time out anyway. CPU ≈ 100 % on one core + event-loop p99 climbing = "this process is full".
**Why (staff level):** queueing theory: waiting time ∝ ρ/(1-ρ). Capacity planning targets ~60–70 % of the knee, not
100 %, and the fix for the next 10× is horizontal (Experiment 6) plus making the hot path cheaper (batching location pings: `POST /api/locations`).

### Experiment 2 — batch vs greedy matching
Dashboard → *Matching: batch* (or `POST /api/sim/config {"batchMatching":true,"batchWindowMs":2000}`).
**Observe:** `batchVsGreedy` in `/api/summary` — for every batch the matcher also computes what greedy would have
done *on the same riders and drivers*, so the comparison is apples to apples — and the *time-to-offer* latency.
Observed with 500 drivers / 10 riders/s: Hungarian assignment gave **1.6 % lower total pickup ETA** than greedy on the
same batches (20 333 s vs 20 668 s), while time-to-offer p50 went from **6 ms to ~1.1 s** (riders wait for the window).
With 2 000 drivers (abundant supply) the gain was ~1.4 %; it grows with contention (many riders competing for few nearby cars).
**Why:** greedy is optimal per request, not globally (it can hand the only nearby car to the first rider while the
rider next door gets a car 10 minutes away). 1–3 % of pickup time sounds small — at millions of trips/day it's
thousands of driver-hours. The window is a tunable latency ↔ efficiency trade-off; Uber batches for exactly this reason.

### Experiment 3 — kill a matcher shard mid-offer
```bash
curl -XPOST $B/api/chaos -d '{"killShard":"shard-1"}' -H 'content-type: application/json'
```
Observed (1500 drivers, 15 riders/s): partitions `[1,5]` stop being consumed → dispatch lag rises (max lag 3.5 s → 7.6 s);
5 in-flight offers are orphaned; after the 5 s session timeout the group rebalances (`shard-0 [0,3,6]`, `shard-2 [1,4,7]`,
`shard-3 [2,5]`), **14 messages are redelivered**, 5 takeovers, match p99 2.9 s → 6.8 s, then lag recovers. Revive → rebalance back.
**Why:** at-least-once delivery means *redelivery* after failover; the matcher must be idempotent (trip state + CAS
make re-matching an already-assigned trip a no-op). The session timeout is a trade-off: short = faster recovery but
more false failovers (GC pauses!), long = longer stall.

### Experiment 4 — PSP timeouts with and without idempotency
```bash
curl -XPOST $B/api/chaos  -d '{"pspTimeoutRate":0.3}' -H 'content-type: application/json'
curl -XPOST $B/api/config -d '{"paymentIdempotency":false}' -H 'content-type: application/json'
```
Observed over ~40 s: **without idempotency: 82 double charges out of 85 timeouts**; **with idempotency: 0 double charges** (76 timeouts).
**Why:** a timeout does not mean "failed" — the PSP may have charged the card and the response was lost. Retrying
with the same idempotency key makes the PSP return the original result. This is the single most important payments interview point.

### Experiment 5 — concert surge
Dashboard → *Concert ends* (or `POST /api/sim/concert`).
Observed: rider requests jump to ~164 req/s around the stadium, surge reaches **3.9×** on the hottest cell with
~225 surging cells around it; idle drivers chase the surge; match rate stays ~1.0 but match p99 grows to ~6 s.
**Why:** surge is a control loop (demand ↑ → price ↑ → demand ↓ / supply ↑). Smoothing + cap stop oscillation; signed
quotes with a TTL keep the price the rider saw ≠ the price at request time from becoming a dispute.

### Experiment 6 — scale API replicas in Docker
```bash
cd server/docker
docker compose up -d --build --scale api=1
docker compose run --rm loadgen --ladder --target http://lb --levels 500,2000,4000,8000,12000,16000,24000 --mix nearby:45,estimate:45,ride:10
docker compose up -d --scale api=4
docker compose run --rm loadgen --ladder --target http://lb --levels 500,2000,4000,8000,12000,16000,24000,32000 --mix nearby:45,estimate:45,ride:10
```
Each api replica is limited to 1 CPU (`cpus: 1.0`). Observed (API-tier mix, each ride = Redis GEOSEARCH + locks + 2 Postgres writes):

| | clean (no knee) | knee | saturated throughput |
|---|---:|---:|---:|
| **1 replica** | 8 000 req/s, p99 11–23 ms | 8k → 12k | ~11 000–13 000 req/s with 10–19 % errors, p99 2.3–2.5 s, replica CPU 100 % |
| **4 replicas** | 12 000 req/s, p99 34–38 ms | 12k → 16k | ~27 000–30 000 req/s with 0 % errors at 24k offered (p99 ~0.8 s), traffic split 25/25/25/25 % |

**Observe:** `served-by` shows nginx spreading load evenly; the 1-replica knee coincides with the replica at 100 % CPU, the 4-replica
knee does **not** (replica CPU ~65 %) — the bottleneck moved to the shared tier (single Redis, single Postgres,
nginx, and the load generator itself). Scaling stateless replicas is the easy 3–4×; the next 10× needs sharding the state.

**Failover:** during a steady 5 600 req/s run, `docker stop -s SIGKILL mini-uber-api-2` at t=9 s → **0 errors**, p99 stayed < 9 ms,
the dead replica vanished from `served-by` within a second (nginx `proxy_next_upstream` retried the in-flight requests on another replica, DNS `resolve` dropped it).
Retrying POSTs (`non_idempotent`) is only safe because rides carry an Idempotency-Key and pings carry seq numbers.

### Experiment 7 — disable Redis locks → double dispatch
```bash
docker compose run --rm loadgen --scenario race --drivers 20 --concurrency 400 --target http://lb   # LOCKS=on (default)
LOCKS=off docker compose up -d --scale api=4 api
docker compose run --rm loadgen --scenario race --drivers 20 --concurrency 400 --target http://lb
```
20 drivers parked on one corner, 400 simultaneous ride requests spread over 4 replicas:

| setting | assignments | double dispatches |
|---|---:|---:|
| `LOCKS=on`, 4 replicas | 20 | **0** |
| `LOCKS=off`, 4 replicas | 341 / 359 (two runs) | **321 / 339** |
| `LOCKS=off`, 1 replica | 299 | 279 |
| `LOCKS=off`, 4 replicas, `DISPATCH_DELAY_MS=0` | 123 | 103 |

**Why:** "is the driver free? → (network hop) → mark busy" is check-then-act. Even one replica races (async I/O
interleaves requests), and even a zero-delay window is wide enough (one Redis round trip). Fixes: a lock
(`SET lock NX PX` + compare-and-delete release), or better, make the write itself conditional — a CAS (the
single-process mode uses a driver `version`; its race scenario gives 0 with CAS vs 389 without), a Lua script, or a
DB constraint. The lock TTL is a correctness hazard (GC pause > TTL ⇒ two holders) — production adds fencing tokens.

Clean up: `docker compose down -v`. Or run everything with `./server/docker/run-demo.sh --down`.

---

## 6. What's simplified vs production

| Here | Production Uber-scale |
|---|---|
| One process, services are modules; `lib/net` fakes the network | Hundreds of services, RPC (gRPC/TChannel), service mesh, real partial failures |
| Hex grid on a 48×40 synthetic city, one geo index | H3 cells, geo index sharded by cell (ringpop-style consistent hashing), replicated |
| In-process bus with partitions/consumer groups | Kafka clusters, replication, ISR, exactly-once-ish via idempotent consumers |
| A* on ~2 000 nodes with a pair cache | Contraction hierarchies on road graphs with millions of edges, live traffic, ML ETA corrections |
| Surge from demand/supply counters | Streaming jobs (Flink) per H3 cell, forecasting, experimentation, regulatory caps |
| Fake PSP, in-memory ledger | Multiple PSPs, double-entry ledger, reconciliation, PCI scope isolation |
| Distributed mode: one Redis, one Postgres | Sharded/replicated stores (Schemaless/Docstore, Cassandra), multi-region active-active |
| Redis lock with TTL | Fencing tokens or conditional writes; leases from a consensus system |
| SSE to one dashboard | Push via persistent connections to millions of phones (Uber's RAMEN), with backpressure |
| Loadgen on the same machine | Dedicated load-test fleets, production traffic replay/shadowing, region-level capacity tests |

---

## 7. File tree

```
server/
├── index.js            entry point (MODE=single|api|ingest); static server for the whole platform
├── app.js              composition root: wires services, bus, jobs, chaos, summary
├── api.js              REST routes          stream.js   SSE stream (keyframes + deltas)
├── loadgen.js          load generator (steady, --ladder, --scenario race)
├── dashboard.html/.js  live dashboard (canvas, no libs)
├── lib/                http router + static · metrics · bus · city/road graph · net (fake network) · trace · proc · util
├── services/           location · geo-index · eta · pricing · trips · payments · matching
├── sim/                simulator (drivers drive A* routes; riders via the same API) · client (direct|http transport)
├── distributed/        api-mode (Redis + Postgres) · ingest-mode (Redis GEO + Lua) · shared
└── docker/             Dockerfile · docker-compose.yml · nginx.conf · init.sql · package.json (ioredis, pg) · run-demo.sh
```
