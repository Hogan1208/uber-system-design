(function () {
  const { c, sim } = CA;

  const STYLE = `<style>
    .m-high-level-architecture .hl-lab1 { display: grid; grid-template-columns: minmax(0, 1.35fr) minmax(0, 1fr); gap: 14px; }
    @media (max-width: 980px) { .m-high-level-architecture .hl-lab1 { grid-template-columns: 1fr; } }
    .m-high-level-architecture .hl-panel { background: var(--bg2); border: 1px solid var(--border); border-radius: 10px; padding: 10px 12px; font-size: 0.88em; }
    .m-high-level-architecture .hl-panel h4 { margin: 2px 0 6px; font-size: 0.95em; }
    .m-high-level-architecture .hl-svcs { display: flex; flex-wrap: wrap; gap: 5px; margin: 6px 0; }
    .m-high-level-architecture .hl-svc { font-family: var(--mono); font-size: 0.78em; padding: 2px 7px; border-radius: 6px; border: 1px solid var(--border); color: var(--muted); }
    .m-high-level-architecture .hl-svc.on { color: #fff; background: #1d4ed8; border-color: #3b82f6; }
    .m-high-level-architecture .hl-svc.store.on { background: #7c2d12; border-color: #f97316; }
    .m-high-level-architecture .hl-svc.async.on { background: #4c1d95; border-color: #8b5cf6; }
    .m-high-level-architecture .hl-wire { font-family: var(--mono); font-size: 0.76em; background: #050913; border: 1px solid var(--border); border-radius: 8px; padding: 8px; white-space: pre-wrap; word-break: break-word; color: #c3e88d; max-height: 170px; overflow: auto; }
    .m-high-level-architecture .hl-budget { height: 12px; border-radius: 6px; background: #0f172a; overflow: hidden; display: flex; margin: 4px 0; }
    .m-high-level-architecture .hl-budget span { height: 100%; display: block; }
    .m-high-level-architecture .hl-phases { display: flex; flex-wrap: wrap; gap: 4px; margin: 6px 0; }
    .m-high-level-architecture .hl-phases span { font-size: 0.72em; padding: 2px 6px; border-radius: 5px; background: #0f172a; color: var(--muted); border: 1px solid var(--border); cursor: pointer; }
    .m-high-level-architecture .hl-phases span.cur { background: #2563eb; color: #fff; }
    .m-high-level-architecture .hl-phases span.done { color: #86efac; }
    .m-high-level-architecture .hl-fail { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 8px; }
    .m-high-level-architecture .hl-fail .btn { font-size: 0.8em; padding: 5px 9px; border-color: #7f1d1d; }
    .m-high-level-architecture .hl-hops { display: grid; grid-template-columns: 1.6fr 1fr 1fr 0.7fr; gap: 4px 10px; align-items: center; font-size: 0.85em; }
    .m-high-level-architecture .hl-hops input[type=range] { width: 100%; }
    .m-high-level-architecture .hl-hops .hd { font-weight: 700; color: var(--muted); font-size: 0.8em; }
    .m-high-level-architecture .hl-hops .brk { color: var(--bad); font-weight: 700; }
    .m-high-level-architecture .hl-log { max-height: 180px; }
  </style>`;

  const ARCH = `
                         ┌──────────────────────────── MOBILE CLIENTS ────────────────────────────┐
                         │  Rider app (iOS/Android/web)                 Driver app (iOS/Android)  │
                         └───────┬───────────────────────────────▲──────────────┬─────────▲─────┘
                    HTTPS/REST   │      push (gRPC stream / WS)  │   location   │  offers │
                                 ▼                               │   stream     ▼         │
  ┌──────────────────────────────────────────────────────────────┴──────────────────────────┴──────┐
  │ EDGE: GeoDNS/anycast → L4 LB → API gateway (TLS, JWT auth, rate limit, routing)  +  Push gateway │
  │       (persistent connections: ~millions, sharded by user_id; per-user outbox, acks, priorities)│
  └───┬──────────┬──────────┬──────────────┬──────────────┬───────────────┬─────────────▲─────────┘
      │ gRPC     │          │              │ ingest       │               │             │ push msgs
      ▼          ▼          ▼              ▼              ▼               ▼             │
 ┌────────┐ ┌────────┐ ┌──────────┐ ┌─────────────┐ ┌──────────┐  ┌──────────────┐ ┌───┴──────────┐
 │ Rider  │ │ Driver │ │ Pricing/ │ │  Location   │ │  Demand  │  │    Trip      │ │ Notification │
 │service │ │service │ │  Surge   │ │  ingestion  │ │ service  │  │ (state mach.)│ │   service    │
 └───┬────┘ └───┬────┘ └────┬─────┘ └──────┬──────┘ └────┬─────┘  └──────┬───────┘ └──────▲───────┘
     │          │           │ ETA          │ latest pos  │ ride req       │ CAS + outbox   │
     │          │           ▼              ▼             ▼                ▼                │
     │          │     ┌──────────┐  ┌──────────────┐ ┌──────────────────────┐  ┌───────────┴──────┐
     │          │     │ ETA /    │◄─│ Supply / geo │◄│ MATCHING / DISPATCH  │─►│  Trips DB        │
     │          │     │ Routing  │  │ index (H3,   │ │ (candidate search,   │  │ (sharded MySQL / │
     │          │     │ (road    │  │ in-memory,   │ │ ETA ranking, offers, │  │  Docstore-like)  │
     │          │     │  graph)  │  │ sharded)     │ │ atomic assignment)   │  └──────────────────┘
     │          │     └──────────┘  └──────────────┘ └──────────────────────┘
     ▼          ▼                          │                    │                 ┌──────────────┐
 ┌──────────────────┐                      │                    │                 │  Payments    │
 │ Accounts DB      │       ┌──────────────┴────────────────────┴───────────┐     │  + Ledger    │
 │ (riders/drivers) │       │ KAFKA BACKBONE  (location, trip events, offers,│────►│ (strong,     │
 └──────────────────┘       │  pricing signals, payments, analytics)        │     │  append-only)│
                            └──────┬──────────────┬──────────────┬──────────┘     └──────────────┘
                                   ▼              ▼              ▼
                           ┌──────────────┐ ┌───────────┐ ┌──────────────────────────────┐
                           │ Stream jobs  │ │ Fraud /   │ │ Data lake (HDFS/S3) → batch, │
                           │ (Flink: surge│ │ safety    │ │ ML training (Michelangelo-   │
                           │  supply/dem.)│ │ scoring   │ │ like), OLAP (Pinot-like)     │
                           └──────────────┘ └───────────┘ └──────────────────────────────┘
`;

  const LUA_ASSIGN = `-- KEYS[1] = driver:{d42}:state   KEYS[2] = offer:{d42}:o_981
-- ARGV[1] = trip_id  ARGV[2] = offer_id  ARGV[3] = now_ms
-- Atomically: offer must still be pending & unexpired, driver must still be available.
local offer = redis.call('HGETALL', KEYS[2])
if #offer == 0 then return {err = 'OFFER_UNKNOWN'} end
local o = {}
for i = 1, #offer, 2 do o[offer[i]] = offer[i + 1] end
if o.status ~= 'PENDING' then return {err = 'OFFER_' .. o.status} end
if tonumber(o.expires_ms) < tonumber(ARGV[3]) then
  redis.call('HSET', KEYS[2], 'status', 'EXPIRED')
  return {err = 'OFFER_EXPIRED'}
end
local st = redis.call('HGET', KEYS[1], 'status')
if st ~= 'OFFERED' or redis.call('HGET', KEYS[1], 'offer_id') ~= ARGV[2] then
  return {err = 'DRIVER_NOT_RESERVED'}
end
redis.call('HSET', KEYS[2], 'status', 'ACCEPTED')
redis.call('HSET', KEYS[1], 'status', 'ON_PICKUP', 'trip_id', ARGV[1])
return 'OK'`;

  const SQL_CAS = `-- Source of truth for the assignment: one conditional UPDATE on the trip row.
-- Exactly one of {driver accept, rider cancel, offer expiry} can win.
UPDATE trips
   SET status = 'DRIVER_EN_ROUTE', driver_id = :driver_id, accepted_at = NOW(6),
       version = version + 1
 WHERE trip_id = :trip_id
   AND status = 'MATCHING'
   AND version = :expected_version;      -- the version the offer was created against
-- rows_affected = 1 → we won: insert outbox event TripAccepted in the same txn
-- rows_affected = 0 → someone else won (cancel/expiry/another accept): tell the driver "no longer available"`;

  const GO_DISPATCH = `// Simplified dispatch loop for one ride request (per-request "greedy" variant).
func (d *Dispatcher) Dispatch(ctx context.Context, req RideRequest) (Assignment, error) {
    ctx, cancel := context.WithTimeout(ctx, 60*time.Second) // overall matching budget
    defer cancel()
    tried := map[DriverID]bool{}
    for ring := 1; ring <= 4; ring++ {                       // widen search: k-ring 1..4 of H3 res-8 cells
        cands, err := d.supply.Nearby(ctx, req.Pickup, ring, 50) // in-memory geo index, ~2-5 ms
        if err != nil { return Assignment{}, err }
        cands = filter(cands, req.Product, tried)            // vehicle type, status=AVAILABLE, not tried
        etas := d.eta.Batch(ctx, cands, req.Pickup, 150*time.Millisecond) // road-network ETA, hedged, haversine fallback
        for _, cand := range rankByCost(cands, etas) {       // ETA + acceptance prob + fairness
            tried[cand.ID] = true
            if !d.supply.Reserve(ctx, cand.ID, req.TripID) { continue } // CAS: AVAILABLE -> OFFERED
            res := d.offer(ctx, cand, req, 15*time.Second)   // push offer, server-owned deadline
            switch res {
            case Accepted:
                return d.trips.Assign(ctx, req.TripID, cand.ID, req.Version) // SQL CAS (see below)
            default: // Declined, Expired, NetworkLost
                d.supply.Release(ctx, cand.ID, req.TripID)
            }
            if ctx.Err() != nil { return Assignment{}, ErrNoDrivers }
        }
    }
    return Assignment{}, ErrNoDrivers
}`;

  const SEQ_REQUEST = `
 Rider app      Gateway      Demand       Dispatch       Supply idx     ETA svc     Driver app    Trip DB
    │ POST /rides  │            │             │               │             │             │            │
    │─────────────►│ auth,rl    │             │               │             │             │            │
    │              │───────────►│ validate quote, idempotent INSERT (MATCHING) ─────────────────────────►│
    │◄─ 202 {ride_id, MATCHING} │             │               │             │             │            │
    │              │            │── enqueue ─►│ Nearby(k-ring)│             │             │            │
    │              │            │             │──────────────►│             │             │            │
    │              │            │             │◄── 50 cands ──│             │             │            │
    │              │            │             │── batch ETA (≤150 ms) ─────►│             │            │
    │              │            │             │◄────────────── etas ────────│             │            │
    │              │            │             │ Reserve(d42) CAS AVAILABLE→OFFERED          │            │
    │              │            │             │── offer (push, 15 s) ──────────────────────►│            │
    │              │            │             │◄────────────── accept(offer_id) ────────────│            │
    │              │            │             │── UPDATE … WHERE status='MATCHING' AND version=v ───────►│
    │◄═════════ push: DRIVER_EN_ROUTE {driver, car, eta} ════════════════════════════════════════════════│
`;

  const SEQ_TRIP = `
 Driver app     Location ingest      Kafka           Geo index        Push gw         Rider app
    │ ping (every ~4 s, stream)│        │                 │               │                │
    │────────────────────────►│ validate, map-match?    │               │                │
    │                         │── produce loc.v1 ──►│     │               │                │
    │                         │── upsert latest pos ─────►│ (in-memory)   │                │
    │                         │                     │── consumer: trip tracker (driver on trip?) ──►│
    │                         │                     │                   │══ driver pos + eta ═════►│ (animate)
    │ "Arrived" (tap)  ───────────────── Trip svc: CAS EN_ROUTE→ARRIVED, outbox ───► push "Your driver is here"
    │ "Start trip" ─────────────────────── Trip svc: ARRIVED→ON_TRIP (client ts kept) ─► push
    │ "End trip"   ─────────────────────── Trip svc: ON_TRIP→COMPLETED ─► Kafka trip.completed
    │                                     ─► Fare calc (route distance/time, quote, tolls) ─► Payments workflow
    │                                     ─► Ledger entries ─► PSP capture ─► Receipt (email/push) ─► Rating prompt
`;

  const OUTBOX_RELAY = `# Outbox relay: CDC tail of the trips shard's binlog → Kafka (at-least-once).
# Consumers dedupe on (trip_id, seq). Partition key = trip_id keeps per-trip order.
for event in binlog_stream(table="trip_outbox", from_position=checkpoint):
    producer.send(topic="trip-events", key=event.trip_id, value=event.payload,
                  headers={"seq": event.seq, "schema": "TripStateChanged.v3"})
    if event.offset % 500 == 0:
        producer.flush()            # only advance the checkpoint after broker acks
        save_checkpoint(event.position)`;

  CA.register({
    id: 'high-level-architecture',
    section: 'framing',
    order: 30,
    title: 'High-Level Architecture & the Life of a Ride',
    level: 'Intermediate',
    minutes: 55,
    labs: 2,
    tags: ['architecture', 'dispatch', 'matching', 'kafka', 'latency budget', 'sequence', 'state machine', 'gateway'],
    summary:
      'The full service map of a ride-hailing platform and a hop-by-hop walk through the life of a ride: which calls are synchronous, where state lives, the latency budget, and how each step fails — with an animated ride simulator and a tail-latency budget builder.',
    render(root, ctx) {
      const html1 = `
<h2>From requirements to boxes (and arrows that mean something)</h2>
<p>With the requirements and numbers from <a href="#/requirements-estimation">Requirements & Estimation</a> and the contracts from
<a href="#/api-data-model">APIs & Data Model</a>, we can draw the system. A staff-level high-level design is not a list of boxes: every
arrow has a <b>protocol</b>, a <b>sync/async</b> choice, a <b>latency budget</b>, a <b>failure behaviour</b>, and every box states
<b>what state it owns</b> and <b>how it scales</b> (its partition key). This module builds that picture and then walks one ride through it.</p>
${c.callout('key', 'The three planes of a ride-hailing system', '<ol><li><b>Real-time plane</b> (seconds, in-memory, loss-tolerant): location ingestion, geo index, matching, ETA, push. Optimised for latency and throughput.</li><li><b>Transactional plane</b> (durable, strongly consistent per entity): trips, assignment, payments, ledger, accounts. Optimised for correctness.</li><li><b>Analytical plane</b> (minutes–days, append-only): Kafka → stream jobs (surge, fraud) → lake → ML/BI. Optimised for completeness and replay.</li></ol>Most design mistakes come from mixing the planes — e.g. putting location pings in the trip database, or calling the ML feature store synchronously on the accept path.')}

<h2>Interview conversation: the high-level design</h2>
${c.dialogue([
  { who: 'i', text: 'Okay, you have your numbers. Draw me the high-level architecture.' },
  { who: 'bad', text: '"We have an API gateway, a rider service, a driver service, a matching service, a database and a cache. The rider service calls matching, matching picks the closest driver from the database, and we send a notification." <i>(Boxes without data flow: no mention of where locations live, what is sync, how the driver gets the offer, or what happens when two requests race.)</i>' },
  { who: 'c', text: 'I\'ll draw it as three planes and then trace a ride through it. Real-time plane: drivers stream location every ~4 s over a persistent connection to a <b>location ingestion</b> tier, which updates an <b>in-memory geo index</b> sharded by H3 cell and also produces to Kafka for history. Transactional plane: a <b>trip service</b> owns the trip state machine in a sharded SQL store with CAS on version and an outbox to Kafka. Matching sits between them: it reads supply from the geo index, ranks candidates by road ETA from the <b>routing service</b>, sends an offer through the <b>push gateway</b>, and commits the assignment with a conditional update on the trip row.' },
  { who: 'good', text: 'Starts from data flow and ownership, names the protocol and the store per plane, and calls out the one atomic step (assignment).' },
  { who: 'i', text: 'Why not keep this simple — one service, one Postgres with PostGIS, and do a nearest-neighbour query?' },
  { who: 'c', text: 'For one city at launch, that\'s actually what I\'d do. The numbers break it later: 1M online drivers at a 4 s cadence is ~250K location writes/s — PostGIS on a primary does maybe low tens of thousands of indexed updates/s, and each update churns the spatial index and WAL. And every rider with the app open runs a nearby query every few seconds. So the location workload moves to memory first; the trip workload (~1–2K writes/s at peak) is perfectly happy in a relational store for a long time. I split by <i>workload shape</i>, not by org chart.' },
  { who: 'i', text: 'Why Kafka in the middle? It\'s another thing to run.' },
  { who: 'c', text: 'Three reasons. (1) <b>Fan-out without coupling</b>: one trip-completed event feeds payments, receipts, ratings prompt, driver earnings, fraud, analytics — the trip service shouldn\'t know them. (2) <b>Buffering</b>: a payment provider slowdown must not slow down ending a trip. (3) <b>Replay</b>: rebuild a geo index after a crash, backfill a new consumer, reprocess surge. But I keep Kafka <b>off the critical synchronous path</b> of matching — that\'s direct gRPC with deadlines.' },
  { who: 'i', text: 'Where exactly can a rider get two drivers, or a driver get two riders?' },
  { who: 'c', text: 'Two places. Supply side: two dispatchers offering the same driver — prevented by a reservation CAS on the driver\'s state (AVAILABLE → OFFERED) owned by a single shard of the supply service. Demand side: accept racing with rider cancel or offer expiry — prevented by one conditional UPDATE on the trip row: <code>WHERE status = \'MATCHING\' AND version = v</code>. Exactly one transition wins; the loser gets a deterministic "no longer available".' },
  { who: 'i', text: 'What is your latency target from "Request" to "driver assigned", and what dominates it?' },
  { who: 'c', text: 'System time should be well under a second at p99 — candidate search ~5 ms, batch ETA ~50–150 ms, offer push ~100–300 ms. What dominates the user-visible time is the <b>human</b>: the driver takes ~2–8 s to accept, and declines add whole rounds. So I\'d spend engineering on acceptance probability in ranking and on offer timeouts (~10–15 s), not on shaving the 5 ms index lookup. I\'ll also note tail amplification: a batch ETA over 50 candidates waits for the slowest call, so I cap it with a deadline and a straight-line fallback.' },
  { who: 'note', text: 'Interviewers reward: data flow first, explicit sync/async, the atomic step named, numbers that justify each split, and acknowledging the simple version is right at small scale.' },
], 'High-level design round')}

<h2>The architecture</h2>
${c.callout('tip', 'Interactive whiteboard version', 'Want this as a clickable diagram — per scaling stage, with what-changed highlighting, animated request flows and a step-by-step drawing coach? Open <a href="#/hld-whiteboard">Whiteboard HLD: every scaling stage</a>.')}
${c.diagram(ARCH, 'Ride-hailing platform: edge, real-time plane (location → geo index → matching/ETA → push), transactional plane (trips, payments/ledger), Kafka backbone and analytical plane.')}

<h3>Every box: what it owns, how it scales</h3>
${c.table(['Component', 'Responsibility', 'State it owns', 'Store', 'Scale / partition key', 'Calls (sync vs async)', 'Public Uber analog (approx.)'], [
  ['API gateway', 'TLS, auth (JWT verify), rate limits, routing, request ids', 'None (config)', '—', 'Stateless, horizontal', 'Sync to services', 'Edge gateway layers described publicly'],
  ['Push gateway', 'Hold persistent connections; deliver prioritised messages with acks/resume', 'Connection map, per-user outbox (minutes)', 'Memory + small KV', 'user_id (consistent hashing)', 'Receives from services async', 'RAMEN push platform'],
  ['Location ingestion', 'Validate, dedupe, rate-shape pings; update geo index; publish history', 'None durable', 'Kafka', 'driver_id', 'Async to Kafka, sync upsert to index', '—'],
  ['Supply / geo index', 'Who is where, status, vehicle; nearby queries; driver reservation', 'Latest position + status per driver (TTL)', 'In-memory, replicated; rebuilt from Kafka', 'H3 cell / city shard', 'Sync reads from dispatch', 'H3; Ringpop-style sharding of in-memory state'],
  ['Demand service', 'Ride requests, validation, quote check, idempotency', 'Ride request', 'Trips DB', 'trip_id', 'Sync from gateway, async to dispatch', '—'],
  ['Matching / dispatch', 'Candidate search, ranking, offers, timeouts, re-dispatch, batching', 'In-flight dispatch state', 'Memory + log', 'city / H3 region', 'Sync to supply, ETA, push; CAS on trips', 'DISCO dispatch system'],
  ['ETA / routing', 'Road-graph shortest paths + ML correction; batch ETA', 'Road graph, live traffic', 'Memory (graph), feature store', 'Region (graph partition)', 'Sync (deadline ~100–150 ms)', 'Routing engine + DeepETA'],
  ['Pricing / surge', 'Fare estimates, quotes (price lock), surge multipliers', 'Quotes (TTL), surge per cell', 'KV with TTL; stream job state', 'h3_cell / quote_id', 'Sync for estimate; surge computed async', 'Surge pricing (stream-based)'],
  ['Trip service', 'Trip state machine, transitions, outbox', 'Trip record (source of truth)', 'Sharded SQL / Docstore-like', 'trip_id', 'Sync writes; async events', 'Schemaless/Docstore; Fulfillment platform'],
  ['Payments + ledger', 'Fare finalisation, auth/capture, payouts, double-entry ledger', 'Ledger entries, payment intents', 'Strongly consistent store', 'account_id', 'Async from trip events; durable workflows', 'LedgerStore; Cadence workflows'],
  ['Notification', 'Templating, channel choice (push/SMS/email), preferences', 'Delivery log', 'KV/log', 'user_id', 'Async consumer', '—'],
  ['Maps service', 'Tiles, geocoding, map-matching, pickup points', 'Map data', 'Blob + caches', 'tile / region', 'Sync (cached heavily)', '—'],
  ['Fraud / safety', 'Account/payment risk, GPS spoofing, anomaly detection', 'Features, scores', 'Feature store', 'user_id', 'Mostly async; sync risk check at request', 'Michelangelo-served models'],
  ['Ratings', 'Collect, aggregate, enforce thresholds', 'Ratings', 'Sharded SQL + cache', 'trip_id / user_id', 'Async', '—'],
])}

<h2>The edge: what happens before your service sees a request</h2>
<ul>
<li><b>GeoDNS / anycast</b> sends the phone to the nearest healthy region/PoP (~10–40 ms RTT on good mobile networks; 100–300 ms on poor 3G). TLS 1.3 with session resumption saves a round trip on reconnect.</li>
<li><b>L4 load balancers</b> spread TCP connections; long-lived streams make "balanced" tricky — reconnect storms after a deploy can pile onto new nodes. Use connection draining, jittered client reconnects, and max-connection-age to rebalance.</li>
<li><b>API gateway</b> (L7): verifies JWT locally (no auth service hop), applies per-user/per-device token buckets, attaches a request id and trace context, routes by path and version, enforces deadlines (e.g. 2 s for ride request) and propagates them in gRPC metadata.</li>
<li><b>Push gateway</b> is separate from the API gateway because its scaling unit is <i>connections</i>, not requests: with ~1M drivers + a few million active riders, that is several million concurrent connections; at ~50–100K connections per node (memory and kernel-tuned), that is dozens to ~100+ nodes. It must survive deploys without dropping everyone at once.</li>
</ul>

<h2>The life of a ride, hop by hop</h2>
<p>Timings are <b>illustrative estimates</b> for an in-region request on a decent 4G connection; they are what you\'d budget, not measured Uber figures.</p>
${c.steps([
  { title: '1. Open app → "nearby cars" (every ~3–5 s while the app is open)', html: 'Rider app sends its location; gateway → supply service → geo index k-ring query around the rider\'s H3 cell → returns ~10 nearby driver positions (coarsened / slightly delayed for privacy) and the pickup ETA estimate (cheap: cached per cell). <b>Sync</b>, ~30–80 ms server time. This is the highest-QPS read in the system (millions of riders browsing), so it is served from memory and sampled, never from a DB.' },
  { title: '2. Enter destination → fare estimate + price lock', html: 'Pricing service calls ETA/routing for the trip route (distance, duration), reads the surge multiplier for the pickup cell, applies product rate cards, and stores a <b>quote</b> (quote_id, amount, expires_at ~2–5 min). <b>Sync</b>, ~100–300 ms (routing dominates). Estimates outnumber requests several-fold, so routing for estimates is cached per (origin cell, dest cell) for short windows.' },
  { title: '3. Tap "Request" → ride created (idempotent)', html: 'POST /v1/rides with Idempotency-Key and quote_id. Demand service validates the quote (not expired, belongs to rider), runs a fast fraud/risk check, and INSERTs the trip in MATCHING with a deterministic trip_id (+ outbox event). Returns <b>202 Accepted</b> immediately with ride_id: matching is asynchronous from the client\'s perspective. ~50–150 ms.' },
  { title: '4. Matching: candidate search', html: 'Dispatch takes the request (direct call or a partitioned queue per city/region). Candidate search over k-rings of H3 cells around pickup: ring 1 at res 8 (~0.5 km edge-to-edge region) widening to ring 3–4 if sparse; filter by product, status AVAILABLE (or finishing a trip nearby), not already offered. ~2–10 ms in memory.' },
  { title: '5. Matching: ranking by ETA', html: 'Batch road-network ETA for ~20–50 candidates (one-to-many shortest path on the routing engine, plus ML correction). <b>Sync</b> with a hard deadline (~100–150 ms); candidates without an ETA in time get a straight-line × road-factor estimate. Ranking cost = pickup ETA + penalties (low acceptance probability, driver heading away, fairness). Some systems <b>batch</b> requests over a short window (~1–2 s) and solve an assignment problem globally instead of greedily — see <a href="#/matching-dispatch">Matching & Dispatch</a>.' },
  { title: '6. Reserve driver + send offer', html: 'CAS on the driver\'s supply record: AVAILABLE → OFFERED(offer_id, trip_id). Offer pushed via the push gateway at high priority (with an APNs/FCM fallback if not acked in ~2 s). The offer has a <b>server-owned deadline</b> of ~10–15 s. ~100–300 ms to reach the phone.' },
  { title: '7. Driver accepts → atomic assignment', html: 'Accept(offer_id) → dispatch validates the offer is still PENDING and unexpired, then the trip service runs <code>UPDATE … WHERE status=\'MATCHING\' AND version=v</code>. If 1 row: driver state → ON_PICKUP, outbox event TripAccepted, pushes to both apps. If 0 rows: the trip was cancelled/expired/reassigned — driver is released and told so. Human time 2–8 s; system time ~30–80 ms.' },
  { title: '8. En route: tracking the driver', html: 'Driver keeps streaming location (perhaps faster during pickup). A trip-tracking consumer (or the ingestion tier itself) forwards the driver\'s positions to the rider\'s push connection, along with periodically refreshed ETA. The rider app <b>interpolates</b> between points along the route. End-to-end freshness target ~1–3 s beyond the ping interval.' },
  { title: '9. Arrival, start, in-trip', html: 'Driver taps Arrived (geo-fenced check vs pickup), then Start (optionally a PIN). Each is a CAS transition with client timestamps recorded. In-trip, location history is persisted (Kafka → Cassandra/lake) for fare computation, safety features and disputes; route deviations can trigger safety check-ins.' },
  { title: '10. End trip → fare → payment', html: 'End trip transition (ON_TRIP → COMPLETED) is the last synchronous step. Everything after is <b>async</b>: fare calculation from the recorded route (distance/time, tolls, quote rules — upfront price usually honoured unless the route changed materially), ledger entries, PSP capture (authorisation was placed at request time), receipts, rating prompts, driver earnings update. A durable workflow engine (Cadence/Temporal-style) drives the retries.' },
  { title: '11. Afterwards: analytics and learning', html: 'Every state change and ping lands in Kafka → lake: surge models, ETA model training (actual vs predicted), fraud features, marketplace health dashboards, driver incentives. None of it is on the critical path.' },
])}

${c.table(['Hop (request → assigned)', 'p50 (est.)', 'p99 (est.)', 'Sync?', 'Why sync / async'], [
  ['Phone → gateway (RTT + TLS resume)', '40 ms', '400 ms', 'Sync', 'User is waiting for the 202'],
  ['Gateway auth + rate limit', '1 ms', '5 ms', 'Sync', 'Local JWT verify'],
  ['Demand: quote check + INSERT + outbox', '15 ms', '80 ms', 'Sync', 'Durable before we promise a ride'],
  ['Hand-off to dispatch', '2 ms', '30 ms', 'Async (queue/stream) or direct RPC', 'Decouples API latency from matching'],
  ['Candidate search (geo index)', '3 ms', '20 ms', 'Sync', 'In-memory; part of one decision'],
  ['Batch ETA (fan-out 20–50)', '40 ms', '180 ms', 'Sync with deadline', 'Ranking needs it; fallback on timeout'],
  ['Reserve + offer push to phone', '150 ms', '1.5 s', 'Async push, sync reserve', 'Phone may be on poor network'],
  ['Driver decision (human)', '4 s', '14 s', '—', 'Bounded by offer timeout'],
  ['Accept → CAS assign → push both', '60 ms', '400 ms', 'Sync CAS, async pushes', 'One atomic step; notifications can retry'],
])}

<h3>Sequence: request → assignment</h3>
${c.diagram(SEQ_REQUEST, 'The 202 returns before matching. Everything the rider sees afterwards arrives via push (═══).')}
${c.code(GO_DISPATCH, { lang: 'go', title: 'Dispatch loop (greedy variant, simplified)' })}

<h3>Sequence: en route → trip end → payment</h3>
${c.diagram(SEQ_TRIP, 'Location flows through ingestion → Kafka/geo index → push. Transitions are CAS writes; post-trip work is event-driven.')}

<h2>Sync vs async: the decision rule</h2>
<p>Make a call synchronous only if <b>the caller cannot proceed or answer the user correctly without the result, right now</b>. Everything else
becomes an event. This keeps the critical path short and, crucially, limits the <b>blast radius</b>: an async consumer that is down just builds lag.</p>
${c.table(['Interaction', 'Choice', 'Reason', 'If it fails'], [
  ['Rider → create ride', 'Sync (202)', 'User needs a ride_id and confirmation of durability', 'Client retries with same idempotency key'],
  ['Create ride → dispatch', 'Async (partitioned queue) or direct RPC + durable state', 'Matching can take seconds–minutes; API must not hold the connection', 'Dispatch recovers in-flight requests from the trips DB (status=MATCHING) / queue'],
  ['Dispatch → geo index, ETA', 'Sync with deadlines', 'Needed for this decision', 'Fallbacks: wider ring, straight-line ETA'],
  ['Dispatch → driver offer', 'Async push + server timer', 'Phone may be slow/offline', 'Timeout → next candidate'],
  ['Accept → trip assignment', 'Sync CAS', 'Must be atomic and answer the driver', 'Driver told "no longer available"'],
  ['Trip completed → payments', 'Async (event + workflow)', 'PSP latency/outages must not block ending trips', 'Workflow retries; trip shows "payment pending"'],
  ['Trip events → receipts, ratings, analytics', 'Async', 'Fan-out, not user-blocking', 'Lag; replay from Kafka'],
  ['Location → geo index', 'Sync upsert in the ingestion tier (fire-and-forget to client)', 'Freshness', 'Next ping (4 s later) heals it'],
  ['Location → history', 'Async via Kafka', 'Volume; not user-blocking', 'Replay; small gaps acceptable'],
])}

<h2>The one atomic step: assignment</h2>
<p>Two independent races must be closed. They live in different services and they are closed by different mechanisms:</p>
${c.tabs([
  { label: 'Driver side: reservation (Redis/in-memory CAS)', html: `${c.code(LUA_ASSIGN, { lang: 'lua', title: 'Accept offer atomically (Redis Lua, keys hash-tagged to the same slot)' })}
<p>Keys share the hash tag <code>{d42}</code> so they live on one Redis shard and the script is atomic. In a custom in-memory supply service the same logic is a compare-and-set on the driver\'s record, owned by exactly one shard (consistent hashing on driver_id).</p>` },
  { label: 'Trip side: conditional UPDATE (SQL CAS)', html: `${c.code(SQL_CAS, { lang: 'sql', title: 'Single winner among accept / cancel / expiry' })}
<p>Cancellation runs the same pattern: <code>UPDATE trips SET status=\'CANCELLED_RIDER\' … WHERE trip_id=? AND status IN (\'MATCHING\',\'DRIVER_EN_ROUTE\') AND version=?</code>. Whichever commits first wins; the other sees 0 rows and reads the new state to respond correctly (e.g. "your driver had already accepted — cancellation fee may apply after 2 min").</p>` },
  { label: 'Outbox relay', html: `${c.code(OUTBOX_RELAY, { lang: 'python', title: 'CDC outbox relay (pseudo-Python)' })}
<p>The assignment and the TripAccepted event commit in one transaction; the relay publishes at-least-once with trip_id as the Kafka key, so per-trip order is preserved within the partition.</p>` },
])}
${c.callout('warn', 'Why not a distributed transaction across supply and trips?', 'Two-phase commit across an in-memory supply index and a SQL shard would put a coordinator and locks on the hottest path. Instead: reserve the driver (soft, with a TTL equal to the offer timeout), then commit the trip CAS; if the trip CAS fails, release the driver. If the process dies in between, the reservation <b>expires on its own</b> — a "lease" makes the failure self-healing. The worst case is a driver unavailable for ≤15 s, not a double booking.')}

<h2>What breaks along the way</h2>
${c.scenario({
  title: 'Driver app loses connection mid-offer',
  severity: 'high',
  context: 'Dispatch pushes an offer to driver D42 who enters a tunnel. The offer reaches the phone; the driver taps Accept 6 s later, but the accept request sits in the phone\'s retry queue until signal returns at t=17 s — after the 15 s offer deadline.',
  symptoms: ['Rider waits 15+ s with "Finding your driver"', 'Driver sees "Accepted!" then "Trip no longer available"', 'If handled badly: the late accept overwrites a newer assignment to driver D77 → two drivers heading to one rider'],
  rootCause: 'Offer lifetime decided by the phone (or not at all), and an accept that is applied without checking the offer\'s state and the trip\'s version.',
  impact: 'Slower matching in poor-coverage areas; worse, double-assignment or ghost trips when the late accept is not rejected.',
  solutions: [
    { name: 'Server-owned deadline + conditional accept', how: 'The offer has expires_at set by the server. Accept is a CAS: offer.status = PENDING and now ≤ expires_at and trip.version = offer.trip_version. A late accept gets a deterministic rejection; the driver is released.', code: { lang: 'sql', title: 'Expiry wins deterministically', code: "UPDATE offers SET status = 'EXPIRED'\n WHERE offer_id = :o AND status = 'PENDING' AND expires_at < NOW(6);\n-- accept path:\nUPDATE offers SET status = 'ACCEPTED'\n WHERE offer_id = :o AND status = 'PENDING' AND expires_at >= NOW(6);" }, pros: ['No double assignment, ever', 'Simple mental model'], cons: ['Driver occasionally loses an offer they did accept in time (network); show a clear message'], when: 'Always.' },
    { name: 'Connectivity-aware dispatch', how: 'Track per-driver connection health (last ack, RTT, recent offer delivery latency). Down-rank drivers with stale heartbeats or poor delivery stats; give them a shorter effective deadline before moving on, or offer to two drivers sequentially faster.', pros: ['Fewer wasted 15 s windows'], cons: ['Fairness concerns for drivers in poor-coverage areas'], when: 'Once offer timeouts show up in match-time p90.' },
    { name: 'Ack-based early timeout', how: 'If the push gateway hasn\'t received a delivery ack within ~2–3 s, treat the offer as undeliverable, retry once via APNs/FCM, then move to the next candidate without waiting the full 15 s.', pros: ['Cuts dead time'], cons: ['Possible double-offer if the first delivery was just slow — still safe because only one CAS can win'], when: 'High-latency markets.' },
  ],
  takeaway: 'The server owns time. Every offer has a lease; every accept is a compare-and-set against that lease and the trip version.',
})}
${c.scenario({
  title: 'Two riders matched to the same driver',
  severity: 'critical',
  context: 'Two dispatcher instances handle requests from riders R1 and R2, 200 m apart. Both read the geo index at the same moment, both see D42 as the best AVAILABLE candidate, both send offers.',
  symptoms: ['Driver gets two offers in quick succession', 'Driver accepts one; the other rider sees "assigned" for a driver who is going elsewhere', 'Trips with the same driver_id in DRIVER_EN_ROUTE simultaneously'],
  rootCause: 'Read-then-act on supply without an exclusive reservation; supply state is a cache read by many dispatchers.',
  impact: 'Broken promise to a rider (the worst kind of failure in a marketplace), cancellation churn, support cost.',
  solutions: [
    { name: 'Reservation CAS on the driver (single owner)', how: 'Before offering, dispatch calls Reserve(driver, trip): AVAILABLE → OFFERED atomically on the shard that owns the driver record. The second dispatcher\'s CAS fails and it moves to its next candidate.', code: { lang: 'lua', title: 'Accept/reserve script', code: LUA_ASSIGN }, pros: ['Closes the race at the source', 'Cheap (one in-memory op)'], cons: ['Requires a single owner per driver (consistent hashing; handoff during rebalancing)'], when: 'Always.' },
    { name: 'Partition dispatch geographically', how: 'One dispatcher owns matching for a region (city or H3 res-4/5 area) at a time, so most conflicts are resolved inside one process; batch matching within the region solves an assignment problem with no conflicts at all.', pros: ['Better global decisions (batching)', 'Fewer cross-process races'], cons: ['Border effects between regions', 'Hot regions need sub-partitioning'], when: 'At scale; combine with the CAS for safety.' },
    { name: 'Database uniqueness as last line', how: 'A table active_assignments(driver_id PK, trip_id) inserted in the same transaction as the trip CAS (same shard if keyed appropriately, or checked via the supply owner).', pros: ['Durable invariant'], cons: ['Cross-shard unless designed carefully'], when: 'Belt-and-braces.' },
  ],
  takeaway: 'Name the single owner of each mutable resource (driver availability, trip state) and make every transition a CAS on that owner.',
})}
${c.scenario({
  title: 'Payment fails after the trip has ended',
  severity: 'high',
  context: 'Trip completes at 23:58. The fare is $34.20; the card on file was authorised for $31.50 at request time, but capture fails: insufficient funds (or the PSP times out).',
  symptoms: ['Trip COMPLETED but payment state FAILED', 'Driver earnings must still be credited', 'Retries hitting the PSP during an outage amplify the outage'],
  rootCause: 'The service is delivered before payment completes — inherent to ride-hailing. Treating payment as part of the trip transaction would block trips on PSP availability.',
  impact: 'Revenue leakage, driver trust if earnings are withheld, double charges if retries aren\'t idempotent.',
  solutions: [
    { name: 'Durable payment workflow', how: 'Trip-completed event starts a workflow: compute fare → ledger: debit rider receivable, credit driver payable + platform revenue → capture (idempotency key trip_id:capture) → on decline try backup payment method → else mark rider account "outstanding balance", block new requests until settled. Driver is paid from the platform regardless.', code: { lang: 'go', title: 'Workflow (Cadence/Temporal-style)', code: 'func PaymentWorkflow(ctx workflow.Context, tripID string) error {\n    fare := workflow.ExecuteActivity(ctx, ComputeFare, tripID)\n    workflow.ExecuteActivity(ctx, PostLedger, tripID, fare)          // idempotent: trip_id:FARE\n    err := workflow.ExecuteActivity(withRetry(ctx, 5, expBackoff), Capture, tripID, fare)\n    if isDecline(err) {\n        if tryBackupMethods(ctx, tripID, fare) == nil { return nil }\n        return workflow.ExecuteActivity(ctx, MarkOutstanding, tripID, fare).Get(ctx, nil)\n    }\n    return err\n}' }, pros: ['Trips never block on payments', 'Every step retried safely', 'Full audit trail'], cons: ['Some unrecoverable debt', 'Workflow infra to run'], when: 'Always.' },
    { name: 'Risk-based authorisation', how: 'At request time, place an authorisation hold for the upfront price (+ buffer) for riskier accounts; require a verified payment method for high-risk segments; cash markets have their own flow.', pros: ['Reduces declines at capture'], cons: ['Holds annoy users; incremental auth not supported everywhere'], when: 'Risky segments / regions.' },
    { name: 'PSP circuit breaker + queue', how: 'When a PSP\'s error rate spikes, open the breaker, queue captures, and drain with rate limiting once healthy — or route to a secondary PSP.', pros: ['Prevents retry storms'], cons: ['Delayed captures; reconciliation must handle both PSPs'], when: 'Multi-PSP setups.' },
  ],
  takeaway: 'Decouple delivering the service from collecting money: an event-driven, idempotent, auditable workflow with a ledger as the source of truth.',
})}
${c.scenario({
  title: 'Rider cancels at the same instant the driver accepts',
  severity: 'medium',
  context: 'At t=0 the rider taps Cancel; at t=+40 ms the driver taps Accept. Both requests are in flight to different service instances.',
  symptoms: ['Without a single CAS: trip shows CANCELLED to the rider while the driver navigates to pickup', 'Or the cancel is lost and the rider is charged a no-show fee'],
  rootCause: 'Two writers on one entity without a serialisation point.',
  impact: 'Wasted driver time, wrong fees, support tickets — small rate, high anger.',
  solutions: [
    { name: 'Conditional UPDATE on trip version', how: 'Both operations are CAS transitions on the same trip row. Whichever commits first wins. If cancel wins, the accept sees 0 rows → driver told "rider cancelled", released, no penalty. If accept wins, cancel sees 0 rows → re-read: status DRIVER_EN_ROUTE → apply cancellation policy (free within a grace window, e.g. ~2 min).', code: { lang: 'sql', title: 'Same pattern for both writers', code: SQL_CAS }, pros: ['Deterministic outcome', 'No locks held across network calls'], cons: ['Loser needs good UX messaging'], when: 'Always.' },
    { name: 'Grace window in policy', how: 'Product policy: cancellations within N seconds of acceptance are free; this makes the race outcome low-stakes for users.', pros: ['Removes the fairness problem'], cons: ['Some abuse potential'], when: 'Together with the CAS.' },
  ],
  takeaway: 'Races are resolved by a serialisation point (one row, one version) plus a product policy that makes either outcome acceptable.',
})}
${c.scenario({
  title: 'Kafka consumer lag delays "driver arrived" notifications',
  severity: 'medium',
  context: 'A slow deploy of the notification consumer leaves it at half capacity during the evening peak. Lag on the trip-events topic grows to 90 s.',
  symptoms: ['"Your driver has arrived" pushes arrive 1–2 min late', 'Driver no-show cancellations rise (riders didn\'t come out)', 'Trip state itself is correct'],
  rootCause: 'A user-facing, latency-sensitive notification put on the same async path as bulk consumers, with no lag SLO or priority.',
  impact: 'Wait-time fees disputes, lower driver earnings, rider frustration.',
  solutions: [
    { name: 'Direct push for state-critical messages', how: 'The trip service sends the state-change push directly (async call to the push gateway right after commit, with retry) and the Kafka path is the backup/audit; the client dedupes on (trip_id, version).', pros: ['Seconds, not minutes'], cons: ['Two paths to maintain'], when: 'Arrival, assignment, cancellation.' },
    { name: 'Lag SLOs + priority topics', how: 'Alert on consumer lag in seconds (not messages), separate topics/consumer groups for real-time vs bulk, autoscale consumers on lag.', pros: ['Isolation'], cons: ['More topics/partitions'], when: 'Any consumer with a freshness requirement.' },
    { name: 'Client fallback', how: 'The rider app also watches the driver\'s distance; when the driver is within ~50 m and stationary it shows "arriving" locally and syncs with GET if no push arrives.', pros: ['Graceful degradation'], cons: ['Client complexity'], when: 'Mobile UX hardening.' },
  ],
  takeaway: 'Async is not one thing: classify every event by freshness requirement and give the urgent ones a dedicated path and an SLO.',
})}
`;

      const html2 = `
<h2>Live lab: the life of a ride</h2>
${c.lab('Animated ride simulator — services, wire messages and latency budget per phase', 'Step through (or auto-play) the 13 phases of a ride on a stylised city grid. The side panel lights up the services and stores each phase touches (blue = sync service, orange = store, purple = async/event), shows the message on the wire, and accumulates the system-time budget. Inject failures at any point and watch how the design handles them: decline, offer timeout, network drop, cancel/accept race, double dispatch and payment decline.', `
<div class="hl-lab1">
  <div>
    <canvas id="hl-city" style="height:380px"></canvas>
    <div class="hl-phases" id="hl-phases"></div>
    <div class="controls"><div class="row">
      <button class="btn" id="hl-prev">◀ Prev</button>
      <button class="btn btn-primary" id="hl-next">Next ▶</button>
      <button class="btn" id="hl-auto">▶ Auto-play</button>
      <button class="btn btn-ghost" id="hl-reset">↺ Reset</button>
      <label>Speed <input type="range" id="hl-speed" min="0.5" max="3" step="0.25" value="1"/></label>
    </div></div>
    <div class="hl-fail" id="hl-fail">
      <button class="btn" data-f="decline">Driver declines</button>
      <button class="btn" data-f="timeout">Offer times out</button>
      <button class="btn" data-f="drop">Driver network drop (en route)</button>
      <button class="btn" data-f="race">Rider cancels as driver accepts</button>
      <button class="btn" data-f="double">Two dispatchers pick same driver</button>
      <button class="btn" data-f="payfail">Card declined at capture</button>
    </div>
  </div>
  <div class="hl-panel">
    <h4 id="hl-ptitle"></h4>
    <div id="hl-pdesc" style="min-height:52px"></div>
    <div class="muted" style="font-size:0.8em;margin-top:6px">Services & stores touched</div>
    <div class="hl-svcs" id="hl-svcs"></div>
    <div class="muted" style="font-size:0.8em">On the wire</div>
    <div class="hl-wire" id="hl-wire"></div>
    <div class="muted" style="font-size:0.8em;margin-top:6px">System-time budget (request → assigned critical path)</div>
    <div class="hl-budget" id="hl-budget"></div>
    <div id="hl-btxt" style="font-size:0.82em"></div>
    <div class="log hl-log" id="hl-log"></div>
  </div>
</div>
`)}

<h2>Tail latency: why fan-out hurts</h2>
<p>If one call has a 1% chance of exceeding its p99, a request that waits for <b>N</b> independent calls exceeds that threshold with probability
<code>1 − 0.99<sup>N</sup></code>: 10 calls → 9.6%, 50 calls → 39.5%, 100 calls → 63%. Batch ETA over 50 candidates is exactly this shape: the
"p99" of one routing call becomes roughly the <b>median</b> of the batch if you wait for all of them.</p>
${c.table(['Mitigation', 'How', 'Cost'], [
  ['Deadline + partial results', 'Rank with whatever ETAs returned in 120 ms; straight-line × road factor for the rest', 'Slightly worse ranking for stragglers'],
  ['Hedged requests', 'If a call hasn\'t returned by its p95, send a duplicate to another replica; take the first answer', '~5% extra load'],
  ['One-to-many queries', 'One routing call computes ETAs from the pickup to all candidates (reverse search) instead of N separate calls', 'Routing engine must support it'],
  ['Smaller N', 'Pre-filter candidates by straight-line distance and heading; ETA only the top 10–20', 'Might miss a better driver behind a river'],
  ['Caching', 'Cell-to-cell ETA cache for short windows', 'Staleness'],
])}
${c.lab('Latency budget builder — request ride → driver assigned (system time)', 'Each hop is modelled as a lognormal distribution fitted to your p50/p99. The lab runs 20,000 Monte-Carlo requests, with the ETA hop taking the <b>max of N</b> parallel calls (fan-out), optional hedging, an ETA deadline with fallback, and an optional batching window. The histogram shows end-to-end p50/p99/p99.9 vs your SLO, and the "budget breaker" is the hop that contributes most to the slowest 1% of requests.', `
<div class="hl-hops" id="hl-hops"></div>
<div class="controls" style="margin-top:8px"><div class="row">
  <label>ETA fan-out N <input type="range" id="hl-fan" min="1" max="100" value="40"/><span class="control-val" id="hl-fan-v"></span></label>
  <label><input type="checkbox" id="hl-hedge"/> hedge ETA calls at p95</label>
  <label>ETA deadline <input type="range" id="hl-dl" min="50" max="1000" step="10" value="1000"/><span class="control-val" id="hl-dl-v"></span></label>
  <label>Batch window <input type="range" id="hl-batch" min="0" max="3000" step="100" value="0"/><span class="control-val" id="hl-batch-v"></span></label>
  <label>SLO (p99) <input type="range" id="hl-slo" min="200" max="3000" step="50" value="1000"/><span class="control-val" id="hl-slo-v"></span></label>
  <button class="btn" id="hl-preset-good">Preset: well-tuned</button>
  <button class="btn" id="hl-preset-bad">Preset: naive</button>
</div></div>
<div id="hl-lstats"></div>
<canvas id="hl-hist" style="height:240px"></canvas>
<div id="hl-lexp" style="padding:8px 12px;border:1px solid var(--border);border-radius:8px;background:var(--bg2);margin-top:8px;font-size:0.92em"></div>
`)}

<h2>How this picture evolves with scale</h2>
${c.table(['Stage', 'Shape', 'What changes'], [
  ['One city, MVP', 'Monolith + Postgres/PostGIS + a job queue + push via FCM/APNs', 'Nothing to shard; nearest-driver SQL query is fine at hundreds of drivers'],
  ['Tens of cities', 'Split location + dispatch out of the monolith; Redis GEO per city; Kafka for events', 'Location writes leave the DB; first persistent push connections'],
  ['Hundreds of cities', 'Service-oriented: trip, supply, dispatch, pricing, payments; sharded SQL; in-memory geo index sharded by cell', 'Ownership boundaries, CAS everywhere, outbox, durable workflows'],
  ['Global, multi-region', 'Region-local real-time planes; cross-region replication for trips/payments; active-active or failover per city', 'Data residency, regional failover, city-to-region mapping'],
])}
<p>Uber\'s own public history follows a similar arc — a monolith split into many microservices, later regrouped into domains (DOMA) to tame the
service sprawl — covered in <a href="#/uber-architecture-evolution">Uber Architecture Evolution</a> and, step by step with numbers, in
<a href="#/scaling-journey">The Scaling Journey</a>. Each component here gets its own deep dive: <a href="#/location-ingestion">location ingestion</a>,
<a href="#/geospatial-indexing">geospatial indexing</a>, <a href="#/matching-dispatch">matching</a>, <a href="#/eta-routing-maps">ETA</a>,
<a href="#/realtime-communication">real-time communication</a>, <a href="#/surge-pricing">surge</a>, <a href="#/trip-lifecycle">trip lifecycle</a>,
<a href="#/payments-ledger">payments</a> and <a href="#/multi-region-failover">multi-region failover</a>.</p>

<h2>Staff-level hard questions</h2>
${c.details('Q1. The geo index is in memory. A shard crashes during the evening peak. What happens, minute by minute?', `
<p><b>t=0:</b> the shard (say, cells for half of a city) disappears; dispatch queries to it fail or time out (deadline ~20 ms). Dispatch should degrade, not stall: search the replica if the index is replicated (2–3 replicas per shard is common for this reason), or widen to neighbouring shards and accept worse matches. <b>t=0–5 s:</b> membership (gossip/coordination service) marks the node dead; ownership moves to a replica or a fresh node. <b>t=5–10 s:</b> the new owner rebuilds state — it doesn\'t need a snapshot: drivers re-send location every ~4 s, so after ~2 ping intervals the index is ~complete again (optionally warm-start by replaying the last ~30 s from the Kafka location topic). Driver <b>reservations</b> held in the lost shard must be safe to lose: offers have server-side deadlines in the trip/offer store, so the worst case is a re-offer. <b>Lesson:</b> make in-memory state <i>reconstructible from the stream within seconds</i> and make reservations leases.</p>`)}
${c.details('Q2. Where do you put the "matching" decision: per request (greedy) or batched? What changes architecturally?', `
<p>Greedy: each request is matched on arrival to the best available driver — simple, lowest latency, but globally suboptimal (it grabs a driver who would have been perfect for the next request 300 m away). Batched: collect requests and available drivers in a region over a short window (~1–2 s, estimate), build a cost matrix (ETAs), solve an assignment (Hungarian / min-cost flow / auction), then offer. Architecturally batching requires: a <b>single owner per region per window</b> (to avoid conflicting solutions), a many-to-many ETA computation (a heavier routing call), and careful window tuning (adds up to the window length of latency). The public Uber dispatch talks describe optimising globally across supply and demand rather than purely greedy; details are in <a href="#/matching-dispatch">Matching & Dispatch</a>.</p>`)}
${c.details('Q3. The trip service must call the payment authorisation at request time. Isn\'t that a sync dependency on a third party on your critical path?', `
<p>Yes — so bound it. Options: (a) do the authorisation <b>asynchronously in parallel</b> with matching: create the trip, start dispatch, and authorise concurrently; if auth fails before a driver accepts, cancel quietly and ask for another method; (b) skip pre-auth for trusted accounts (risk-based) and rely on capture + outstanding balance; (c) cache "payment method recently verified" so most requests don\'t need a fresh auth. Put a circuit breaker on the PSP, and never let a PSP outage stop all ride requests — degrade to risk-based acceptance with limits.</p>`)}
${c.details('Q4. How do you keep the rider\'s and driver\'s views consistent when pushes can be lost, duplicated or reordered?', `
<p>Make every push a <b>versioned snapshot</b> (or a delta with a version), never a command: <code>{trip_id, version: 7, status: DRIVER_EN_ROUTE, driver:{...}, eta_s: 240}</code>. Clients apply only if version &gt; current; on gaps (received v9 while at v7) or on reconnect, they GET the trip (source of truth) — the push channel is an optimisation, the API is the truth. This gives idempotence (duplicates ignored), order (by version), and convergence (resync). Location updates are separate high-rate, lossy messages that never carry state transitions.</p>`)}
${c.details('Q5. Your push gateway holds 5M connections. You need to deploy a new version. How?', `
<p>Never restart everything at once: a reconnect storm of millions of TLS handshakes in seconds will overload the gateways and the auth path. Roll node by node (or ~1–5% at a time); each draining node stops accepting new connections and sends clients a "reconnect in random(0–60 s)" control message; clients reconnect with jitter to other nodes via the LB; per-user outboxes are in a shared store (or replayable from the source services) so nothing is lost; the client resumes with its last sequence. Capacity plan for N+X headroom so remaining nodes absorb the moved connections. Monitor handshake rate and connection count per node as deploy gates.</p>`)}
${c.details('Q6. Where would you put city boundaries, and what happens to a ride that crosses from one city/region shard to another?', `
<p>Matching and supply are partitioned by geography (cell → shard), so a pickup near a boundary must search cells owned by multiple shards: the query fans out to neighbouring shards for the k-ring cells it needs (the H3 k-ring tells you exactly which cells; you map them to owners). The trip itself is partitioned by trip_id, not geography, so crossing a city boundary during the ride changes nothing for the trip record — only the pricing rules (city of pickup usually governs) and the location tracking shard change, which is transparent because tracking keys on the driver. Cross-<i>region</i> (data-centre) trips are rare; the trip stays homed in the region where it was created.</p>`)}
${c.details('Q7. Which single component would you make most redundant, and which would you allow to fail?', `
<p>Most redundant: the <b>trip state and assignment path</b> (trips DB primary + replicas with fast failover, dispatch with standby) and the <b>push gateway</b> — without them, no ride can be completed. Allowed to fail with graceful degradation: surge (fall back to last multiplier or 1.0× with caps), ETA ML correction (fall back to the routing engine\'s raw ETA), nearby-cars map (stale or hidden), receipts/ratings/analytics (lag), fraud scoring (fail-open with limits). Writing this degradation matrix explicitly is a staff-level signal — see <a href="#/reliability-observability">Reliability & Observability</a>.</p>`)}

${c.quiz([
  { q: 'Why does POST /v1/rides return 202 Accepted with a ride_id instead of waiting for a driver?', options: ['Because REST requires it', 'Matching takes seconds to minutes (human acceptance); holding the connection would tie up resources and break on mobile networks — updates arrive via push', 'Because the trip is not durable yet', 'To save bandwidth'], answer: 1, explain: 'The trip is durably created; matching proceeds asynchronously and results are pushed (with GET as a resync path).' },
  { q: 'Which mechanism prevents a driver from being offered to two riders by two dispatcher instances?', options: ['Kafka ordering', 'A reservation compare-and-set on the driver\'s supply record (AVAILABLE → OFFERED) owned by one shard', 'Client-side debounce', 'A longer offer timeout'], answer: 1, explain: 'The second CAS fails, and that dispatcher moves to the next candidate.' },
  { q: 'Batch ETA calls 50 replicas in parallel; each has a 1% chance of exceeding its p99. Approximately what fraction of batches see at least one slow call?', options: ['1%', '~10%', '~40%', '~99%'], answer: 2, explain: '1 − 0.99^50 ≈ 39.5%. Fan-out turns per-call tails into batch medians — use deadlines, hedging or one-to-many queries.' },
  { q: 'Which interaction should be asynchronous?', options: ['Driver accept → trip assignment CAS', 'Trip completed → payment capture with the PSP', 'Dispatch → geo index candidate search', 'Rider → create ride'], answer: 1, explain: 'Payment must never block ending a trip; a durable workflow retries capture idempotently.' },
  { q: 'Rider cancel and driver accept arrive within 40 ms. What guarantees a single, consistent outcome?', options: ['Last write wins', 'A conditional UPDATE on the trip row guarded by status and version; the loser sees 0 rows and re-reads', 'A distributed lock held during the push', 'Ordering by client timestamps'], answer: 1, explain: 'One serialisation point (the trip row version) decides; product policy makes either outcome acceptable.' },
  { q: 'An in-memory geo index node dies. What is the fastest correct recovery?', options: ['Restore from last night\'s backup', 'Let the new owner rebuild from incoming pings (~2 intervals) and optionally replay the last seconds from Kafka', 'Read all driver positions from MySQL', 'Pause dispatch globally until it\'s back'], answer: 1, explain: 'Live location is soft state that is fully refreshed every ~4 s; design it to be reconstructible.' },
  { q: 'Why is the offer deadline owned by the server rather than the driver app?', options: ['Phones have no clocks', 'Phone clocks and delivery delays are untrusted; a server-side lease makes late accepts deterministically rejected and avoids double assignment', 'It saves battery', 'APNs requires it'], answer: 1, explain: 'Expiry and accept are both CAS on the offer, evaluated with the server clock.' },
  { q: 'Why keep Kafka off the synchronous matching path?', options: ['Kafka cannot handle the throughput', 'Queueing adds latency and variance to a sub-second decision; synchronous gRPC with deadlines is used there, Kafka for fan-out, buffering and replay', 'Kafka is not durable', 'Matching never produces events'], answer: 1, explain: 'Kafka is the backbone for events; a decision loop needs bounded, direct calls.' },
])}

${c.takeaways([
  'Design in three planes: real-time (memory, loss-tolerant), transactional (durable, CAS per entity), analytical (append-only, replayable). Don\'t mix them.',
  'Every arrow needs a protocol, sync/async choice, deadline and failure behaviour; every box needs an owner of state and a partition key.',
  'Ride request returns 202 quickly; matching is async and results flow over a persistent push channel with versioned snapshots; GET is the resync path.',
  'The atomic step is assignment: reservation CAS on the driver + conditional UPDATE on the trip version; leases (offer deadlines) make failures self-healing.',
  'System time from request to assignment is sub-second; the human (driver acceptance) dominates — optimise acceptance and timeouts, and tame tail latency from ETA fan-out with deadlines and hedging.',
  'Post-trip work (fare, ledger, capture, receipts, ratings, analytics) is event-driven via an outbox and durable workflows.',
  'Start with the simple architecture at small scale; let the numbers (250K location writes/s, millions of connections) force each split.',
])}
`;

      root.innerHTML = STYLE + html1 + html2;
      const $ = (s) => root.querySelector(s);

      /* ================================================================ */
      /* LAB 1 — animated life of a ride                                   */
      /* ================================================================ */
      const SVCS = [
        ['Gateway', 's'], ['Push GW', 's'], ['Rider svc', 's'], ['Location ingest', 's'], ['Supply/Geo idx', 's'], ['Demand', 's'],
        ['Dispatch', 's'], ['ETA/Routing', 's'], ['Pricing', 's'], ['Trip svc', 's'], ['Payments', 's'], ['Notification', 's'], ['Fraud', 's'],
        ['Trips DB', 'store'], ['Quote KV', 'store'], ['Ledger', 'store'], ['Offer store', 'store'],
        ['Kafka', 'async'], ['Stream jobs', 'async'], ['Data lake', 'async'],
      ];
      const PHASES = [
        { t: 'App open — nearby cars', d: 'Rider app sends its position every few seconds; the supply service answers from the in-memory geo index (k-ring around the rider\'s H3 cell). Driver pings keep flowing in from every online driver (~4 s cadence).', s: ['Gateway', 'Rider svc', 'Supply/Geo idx', 'Location ingest', 'Kafka'], w: 'GET /v1/nearby?lat=40.7411&lng=-73.9897&product=UBERX\n→ 200 {"drivers":[{"lat":40.7419,"lng":-73.9881,"heading":90},...],"pickup_eta_s":180}\n\n(driver → ingest, every 4 s, gRPC stream)\nLocationPing{lat_e7:407411000, lng_e7:-739897000, ts_ms:…, speed_cms:830}', ms: 0 },
        { t: 'Fare estimate & price lock', d: 'Pricing asks ETA/routing for the trip route, reads the surge multiplier for the pickup cell and stores a quote with a TTL — the upfront price is locked for a few minutes.', s: ['Gateway', 'Pricing', 'ETA/Routing', 'Quote KV', 'Stream jobs'], w: 'POST /v1/fare-estimates {"pickup":{...},"dropoff":{...}}\n→ 200 {"quote_id":"q_7Hc…","fare":{"amount":2340,"currency":"USD"},\n        "surge_multiplier":1.2,"expires_at":"…+5m"}', ms: 0 },
        { t: 'Request ride (idempotent)', d: 'Demand validates the quote, runs a fast risk check and INSERTs the trip in MATCHING with trip_id = hash(rider, idempotency key) + an outbox event — then returns 202 immediately.', s: ['Gateway', 'Demand', 'Fraud', 'Trips DB', 'Kafka'], w: 'POST /v1/rides  Idempotency-Key: 6f1c…\n{"quote_id":"q_7Hc…","payment_method_id":"pm_tok_…"}\n→ 202 {"ride_id":"r_19f…","status":"MATCHING","version":1}', ms: 100, bl: 'request + durable insert' },
        { t: 'Candidate search (H3 k-ring)', d: 'Dispatch takes the request and asks the geo index for AVAILABLE drivers in k-rings around the pickup cell (widening if sparse), filtering by product.', s: ['Dispatch', 'Supply/Geo idx'], w: 'Supply.Nearby(cell=882a100d2bfffff, k=2, product=UBERX, limit=50)\n→ 7 candidates in 19 cells (≈4 ms)', ms: 7, bl: 'hand-off + search' },
        { t: 'ETA ranking', d: 'One batch road-network ETA call for the candidates, with a 150 ms deadline and straight-line fallback. Rank by ETA + acceptance probability + fairness.', s: ['Dispatch', 'ETA/Routing'], w: 'Eta.Batch(origins=[d3,d5,d1,…], dest=pickup, deadline=150ms)\n→ [{d3: 128 s}, {d5: 205 s}, {d1: 260 s}, …]', ms: 120, bl: 'batch ETA (fan-out)' },
        { t: 'Reserve driver & send offer', d: 'CAS on the driver\'s supply record AVAILABLE → OFFERED, then a high-priority offer through the push gateway with a server-owned 15 s deadline.', s: ['Dispatch', 'Supply/Geo idx', 'Offer store', 'Push GW'], w: 'Supply.Reserve(d3, trip=r_19f…)  // CAS AVAILABLE→OFFERED  ✓\nPush → driver d3 (prio=HIGH):\n{"type":"OFFER","offer_id":"o_981","trip_id":"r_19f…","pickup_eta_s":128,\n "expires_at":"…+15s","fare_est":2340}', ms: 220, bl: 'reserve + offer push' },
        { t: 'Driver accepts — atomic assignment', d: 'Accept is validated against the offer lease and committed with a conditional UPDATE on the trip version. Both apps get a versioned snapshot push.', s: ['Gateway', 'Dispatch', 'Offer store', 'Trip svc', 'Trips DB', 'Push GW', 'Kafka'], w: 'POST /v1/offers/o_981/accept\nUPDATE trips SET status=\'DRIVER_EN_ROUTE\', driver_id=d3, version=2\n WHERE trip_id=r_19f… AND status=\'MATCHING\' AND version=1   → 1 row\nPush → rider: {"trip_id":"r_19f…","version":2,"status":"DRIVER_EN_ROUTE","eta_s":128}', ms: 80, bl: 'accept CAS + pushes', human: 4000 },
        { t: 'En route — live tracking', d: 'Driver streams location (faster on pickup); ingestion updates the geo index and forwards positions to the rider\'s push connection; the rider app interpolates along the route.', s: ['Location ingest', 'Supply/Geo idx', 'Kafka', 'Push GW', 'ETA/Routing'], w: 'driver → LocationPing{…} every 2–4 s\nPush → rider (prio=NORMAL, droppable):\n{"type":"DRIVER_POS","lat_e7":…,"lng_e7":…,"heading":180,"eta_s":96}', ms: 0 },
        { t: 'Driver arrived', d: 'Geo-fenced "Arrived" tap → CAS EN_ROUTE → ARRIVED; the "your driver is here" push goes direct (not via a lagging consumer). Wait-time clock starts.', s: ['Trip svc', 'Trips DB', 'Push GW', 'Notification'], w: 'POST /v1/trips/r_19f…/transitions {"to":"ARRIVED","expected_version":2}\n→ 200 {"version":3}\nPush → rider: {"version":3,"status":"ARRIVED"}', ms: 0 },
        { t: 'Trip started', d: 'Driver starts the trip (optional PIN). Client timestamp and location are recorded with the transition.', s: ['Trip svc', 'Trips DB', 'Push GW', 'Kafka'], w: 'POST /v1/trips/r_19f…/transitions\n{"to":"ON_TRIP","expected_version":3,"client_ts":"…","lat_e7":…}\n→ 200 {"version":4}', ms: 0 },
        { t: 'In trip', d: 'Location history is persisted (Kafka → Cassandra/lake) for fare, safety and disputes; route deviation and long stops can trigger safety check-ins.', s: ['Location ingest', 'Kafka', 'Stream jobs', 'Push GW'], w: 'loc.v1 (Kafka, key=driver_id) → trip-route builder → map-matched polyline\nsafety job: deviation > 1 km from route? → RideCheck push', ms: 0 },
        { t: 'Trip ended — fare & payment', d: 'END is the last synchronous step. A durable workflow computes the fare, writes double-entry ledger entries, and captures the payment with an idempotency key.', s: ['Trip svc', 'Trips DB', 'Kafka', 'Payments', 'Ledger'], w: 'ON_TRIP → COMPLETED (version 5)  → outbox TripCompleted\nPaymentWorkflow(r_19f…):\n  ledger: rider_receivable −23.40 | driver_payable +17.55 | platform_rev +5.85\n  PSP.capture(amount=2340, idempotency_key="r_19f…:capture") → OK', ms: 0 },
        { t: 'Receipts, ratings, analytics', d: 'Fan-out consumers: receipt email/push, rating prompts, driver earnings, ETA model feedback (predicted vs actual), surge and marketplace metrics, fraud features.', s: ['Kafka', 'Notification', 'Stream jobs', 'Data lake', 'Push GW'], w: 'trip-events → receipts-svc, ratings-svc, earnings-svc,\n               eta-training (actual 131 s vs predicted 128 s),\n               lake (hourly partitions), fraud-features', ms: 0 },
      ];
      const COLS = 14, ROWS = 8;
      const canvas = $('#hl-city');
      const lg = sim.logger($('#hl-log'), { max: 120 });
      const phasesEl = $('#hl-phases');
      phasesEl.innerHTML = PHASES.map((p, i) => `<span data-p="${i}">${i + 1}. ${p.t.split(' — ')[0]}</span>`).join('');
      $('#hl-svcs').innerHTML = SVCS.map(([n, k]) => `<span class="hl-svc ${k === 's' ? '' : k}" data-s="${n}">${n}</span>`).join('');

      let W; // world
      function newWorld() {
        const rand = sim.rng(11);
        const drivers = [];
        const spots = [[5, 2], [1, 3], [7, 6], [4, 7], [2, 1], [9, 4], [11, 7], [6, 4], [12, 1], [0, 6]];
        spots.forEach((p, i) => drivers.push({ id: 'd' + (i + 1), x: p[0], y: p[1], path: [], state: 'avail', speed: 0.9 + rand() * 0.4 }));
        return {
          rand, drivers, rider: { x: 4, y: 5 }, dest: { x: 12, y: 2 }, rider2: null, phase: 0, t: 0, queue: [], budget: [], human: 0,
          chosen: null, cands: [], offer: null, ghost: null, cancelled: false, banner: '', riding: false, routeShown: false, ring: false, etaLines: false,
          paid: null,
        };
      }
      const manhattan = (a, b) => Math.abs(a.x - b.x) + Math.abs(a.y - b.y);
      const pathTo = (d, tx, ty) => {
        const sx = d.path.length ? d.path[0].x : Math.round(d.x), sy = d.path.length ? d.path[0].y : Math.round(d.y);
        const pts = [];
        if (d.path.length) pts.push({ x: sx, y: sy });
        else if (d.x !== sx || d.y !== sy) pts.push({ x: sx, y: sy });
        pts.push({ x: tx, y: sy }, { x: tx, y: ty });
        d.path = pts;
      };
      const wander = (d) => {
        const r = W.rand;
        const tx = Math.max(0, Math.min(COLS, Math.round(d.x + (r() - 0.5) * 6)));
        const ty = Math.max(0, Math.min(ROWS, Math.round(d.y + (r() - 0.5) * 4)));
        pathTo(d, tx, ty);
      };
      const at = (delay, fn) => W.queue.push({ at: W.t + delay, fn });
      const etaMin = (d) => Math.max(1, Math.round(manhattan(d, W.rider) * 0.7 + 0.5));
      const addBudget = (label, ms, color) => W.budget.push({ label, ms, color });

      function setPanel(i) {
        const p = PHASES[i];
        $('#hl-ptitle').textContent = (i + 1) + '/' + PHASES.length + ' · ' + p.t;
        $('#hl-pdesc').innerHTML = p.d;
        $('#hl-wire').textContent = p.w;
        root.querySelectorAll('.hl-svc').forEach((el) => el.classList.toggle('on', p.s.includes(el.dataset.s)));
        phasesEl.querySelectorAll('span').forEach((el, k) => {
          el.classList.toggle('cur', k === i);
          el.classList.toggle('done', k < i);
        });
        renderBudget();
      }
      function renderBudget() {
        const sys = W.budget.reduce((s, b) => s + b.ms, 0);
        const scale = Math.max(1000, sys);
        $('#hl-budget').innerHTML = W.budget.map((b) => `<span title="${b.label}: ${b.ms} ms" style="width:${(b.ms / scale) * 100}%;background:${b.color}"></span>`).join('');
        const human = W.human;
        $('#hl-btxt').innerHTML = `System: <b style="color:${sys > 1000 ? 'var(--bad)' : 'var(--good)'}">${sys} ms</b> of a 1,000 ms budget` +
          (W.budget.length ? ' · ' + W.budget.map((b) => `<span style="color:${b.color}">■</span> ${b.label} ${b.ms}`).join(' · ') : '') +
          (human ? `<br>Human (driver decision${W.budget.length > 5 ? 's' : ''}): <b>${(human / 1000).toFixed(1)} s</b> → rider waits ≈ <b>${((human + sys) / 1000).toFixed(1)} s</b> from tap to "driver assigned"` : '');
      }
      const BCOL = ['#3b82f6', '#06b6d4', '#f59e0b', '#a855f7', '#22c55e', '#ef4444', '#eab308', '#ec4899'];

      function enter(i, instant) {
        W.phase = i;
        const p = PHASES[i];
        if (p.ms) addBudget(p.bl, p.ms, BCOL[W.budget.length % BCOL.length]);
        if (p.human) W.human += p.human;
        if (i === 1) W.routeShown = true;
        if (i === 3) {
          W.ring = true;
          W.cands = W.drivers.filter((d) => d.state === 'avail' && manhattan(d, W.rider) <= 5).sort((a, b) => manhattan(a, W.rider) - manhattan(b, W.rider)).slice(0, 4);
          W.cands.forEach((d) => { d.state = 'cand'; d.path = []; d.x = Math.round(d.x); d.y = Math.round(d.y); });
          if (!instant) lg.log(`Nearby(k=2) → ${W.cands.length} candidates: ${W.cands.map((d) => d.id).join(', ')}`, 'info');
        }
        if (i === 4) {
          W.etaLines = true;
          if (!instant) lg.log('Batch ETA: ' + W.cands.map((d) => `${d.id}=${etaMin(d)}m`).join(' '), 'info');
        }
        if (i === 5) {
          W.chosen = W.chosen || W.cands[0];
          if (W.chosen) {
            W.chosen.state = 'offered';
            W.offer = { d: W.chosen, start: W.t, dur: 15 };
            if (!instant) lg.log(`Reserve ${W.chosen.id}: AVAILABLE→OFFERED ✓; offer o_981 pushed (expires in 15 s)`, 'ok');
          }
        }
        if (i === 6) {
          W.offer = null;
          W.etaLines = false;
          W.ring = false;
          W.cands.forEach((d) => { if (d !== W.chosen) { d.state = 'avail'; } });
          if (W.chosen) W.chosen.state = 'assigned';
          if (!instant) lg.log(`${W.chosen ? W.chosen.id : '?'} accepted → UPDATE … WHERE status='MATCHING' AND version=1 → 1 row ✓`, 'hit');
        }
        if (i === 7 && W.chosen) {
          pathTo(W.chosen, W.rider.x, W.rider.y);
          if (instant) { W.chosen.x = W.rider.x; W.chosen.y = W.rider.y; W.chosen.path = []; }
        }
        if (i === 8 && W.chosen) { W.chosen.path = []; W.chosen.x = W.rider.x; W.chosen.y = W.rider.y; if (!instant) lg.log('ARRIVED (v3) — direct push to rider', 'ok'); }
        if (i === 9) { W.riding = true; if (!instant) lg.log('ON_TRIP (v4) — client_ts recorded', 'ok'); }
        if (i === 10 && W.chosen) {
          W.riding = true;
          pathTo(W.chosen, W.dest.x, W.dest.y);
          if (instant) { W.chosen.x = W.dest.x; W.chosen.y = W.dest.y; W.chosen.path = []; }
        }
        if (i === 11 && W.chosen) {
          W.chosen.path = []; W.chosen.x = W.dest.x; W.chosen.y = W.dest.y; W.riding = false; W.routeShown = false;
          if (!instant && !W.paid) { W.paid = 'ok'; lg.log('COMPLETED (v5) → PaymentWorkflow: ledger posted, capture OK ($23.40)', 'hit'); }
        }
        if (i === 12 && W.chosen) { W.chosen.state = 'avail'; if (!instant) lg.log('Fan-out: receipt, rating prompt, earnings, ETA feedback, lake', 'dim'); }
        setPanel(i);
      }
      function goTo(k) {
        W = newWorld();
        lg.clear();
        for (let i = 0; i <= k; i++) enter(i, i < k);
        lg.log(`Phase ${k + 1}: ${PHASES[k].t}`, 'dim');
      }
      const isMoving = () => W.chosen && W.chosen.path.length > 0 && (W.phase === 7 || W.phase === 10);
      function next() {
        if (W.cancelled || W.queue.length) return;
        if (isMoving()) { // skip animation
          W.chosen.path = [];
          if (W.phase === 7) { W.chosen.x = W.rider.x; W.chosen.y = W.rider.y; }
          if (W.phase === 10) { W.chosen.x = W.dest.x; W.chosen.y = W.dest.y; }
        }
        if (W.phase < PHASES.length - 1) enter(W.phase + 1, false);
      }

      // ---- failure injection scripts ----
      const FAIL = {
        decline() {
          goTo(4);
          enter(5, false);
          const first = W.chosen, second = W.cands[1];
          at(1.6, () => {
            lg.log(`${first.id} DECLINED (after ~3 s of human time) → offer o_981 = DECLINED; Release(${first.id}) → AVAILABLE`, 'miss');
            first.state = 'avail';
            W.human += 3000;
            if (!second) { lg.log('No more candidates in k=2 → widen to k=3 / keep MATCHING', 'warn'); return; }
            W.chosen = second;
            second.state = 'offered';
            W.offer = { d: second, start: W.t, dur: 15 };
            addBudget('re-offer', 220, '#ef4444');
            lg.log(`Next candidate: Reserve(${second.id}) ✓ → offer o_982 (decline penalty in ranking: acceptance prob ↓ for ${first.id})`, 'info');
            renderBudget();
          });
          at(3.4, () => { if (second) enter(6, false); });
          lg.log('Injected: first candidate declines', 'warn');
        },
        timeout() {
          goTo(4);
          enter(5, false);
          W.offer.fast = 5;
          const first = W.chosen, second = W.cands[1];
          lg.log('Injected: driver phone never answers (screen off / poor signal)', 'warn');
          at(1.0, () => lg.log('+2 s: no delivery ack from push gateway → resend via APNs/FCM fallback', 'dim'));
          at(3.0, () => {
            lg.log('+15 s: server timer fires → UPDATE offers SET status=\'EXPIRED\' WHERE status=\'PENDING\' → 1 row; Release(' + first.id + ')', 'miss');
            first.state = 'avail';
            W.human += 15000;
            addBudget('re-offer', 220, '#ef4444');
            if (second) {
              W.chosen = second;
              second.state = 'offered';
              W.offer = { d: second, start: W.t, dur: 15 };
              lg.log(`Re-dispatch → Reserve(${second.id}) ✓ → offer o_982`, 'info');
            }
            renderBudget();
          });
          at(3.8, () => lg.log(`+17 s: late Accept(o_981) from ${first.id} arrives → offer not PENDING → 409 OFFER_EXPIRED → app shows "no longer available"`, 'warn'));
          at(5.2, () => { if (second) enter(6, false); });
        },
        drop() {
          goTo(7);
          const d = W.chosen;
          W.drop = { x: d.x, y: d.y, start: W.t };
          lg.log(`Injected: ${d.id} enters a tunnel — pings stop`, 'warn');
          at(0.8, () => lg.log('Geo index: last ping ages (entry TTL ~30 s); rider app: "last update 8 s ago" → dead-reckons along the route', 'dim'));
          at(1.8, () => lg.log('Trip NOT reassigned: stale < 60–120 s threshold; ETA shown with lower confidence', 'info'));
          at(3.2, () => {
            lg.log('Reconnect: stream resumes from seq 1043 → 6 buffered points replayed as one delta-encoded batch → history gap-free; marker snaps to true position', 'ok');
            W.drop = null;
          });
        },
        race() {
          goTo(5);
          const d = W.chosen;
          const cancelWins = Math.random() < 0.5;
          lg.log('Injected: rider taps Cancel at t=0; driver taps Accept at t=+40 ms', 'warn');
          at(0.8, () => {
            if (cancelWins) {
              lg.log("Cancel: UPDATE trips SET status='CANCELLED_RIDER', version=2 WHERE status='MATCHING' AND version=1 → 1 row ✓", 'hit');
              at(1.0, () => {
                lg.log("Accept: UPDATE … WHERE status='MATCHING' AND version=1 → 0 rows → re-read: CANCELLED_RIDER → Release(" + d.id + '), driver sees "Rider cancelled" (no penalty)', 'miss');
                d.state = 'avail';
                W.offer = null; W.ring = false; W.etaLines = false;
                W.cands.forEach((x) => (x.state = 'avail'));
                W.cancelled = true;
                W.banner = 'Cancel won the race → trip CANCELLED_RIDER (free)';
              });
            } else {
              enter(6, false);
              at(1.0, () => {
                lg.log("Cancel: UPDATE … WHERE status='MATCHING' AND version=1 → 0 rows → re-read: DRIVER_EN_ROUTE (v2)", 'miss');
                lg.log("Policy: within 2-min grace window → free cancel: UPDATE … SET status='CANCELLED_RIDER' WHERE version=2 → 1 row; " + d.id + ' released', 'hit');
                d.state = 'avail';
                d.path = [];
                W.cancelled = true;
                W.banner = 'Accept won → cancel applied as a second CAS (grace window, no fee)';
              });
            }
          });
        },
        double() {
          goTo(4);
          W.rider2 = { x: 6, y: 5 };
          const a = W.cands[0], b = W.cands[1];
          lg.log(`Injected: rider R2 requests 200 m away; dispatcher B also ranks ${a.id} first`, 'warn');
          at(0.6, () => { enter(5, false); lg.log(`Dispatcher A: Reserve(${a.id}) CAS AVAILABLE→OFFERED ✓`, 'ok'); });
          at(1.3, () => {
            lg.log(`Dispatcher B: Reserve(${a.id}) CAS → FAIL (state=OFFERED, trip r_19f) → next candidate`, 'miss');
            if (b) { b.state = 'offered2'; lg.log(`Dispatcher B: Reserve(${b.id}) ✓ → offer to ${b.id} for R2`, 'ok'); }
          });
          at(2.8, () => {
            enter(6, false);
            if (b) { b.state = 'assigned2'; pathTo(b, W.rider2.x, W.rider2.y); lg.log(`${b.id} accepted R2 — each driver has exactly one trip`, 'hit'); }
          });
        },
        payfail() {
          goTo(10);
          W.paid = 'fail';
          enter(11, false);
          lg.log('Injected: card declined at capture', 'warn');
          at(0.5, () => lg.log('PSP.capture(2340, key="r_19f…:capture") → DECLINED insufficient_funds (hard decline: no blind retries)', 'err'));
          at(1.3, () => lg.log('Workflow: try backup method pm_tok_2 (key "r_19f…:capture:2") → DECLINED', 'miss'));
          at(2.1, () => lg.log('Ledger: rider_receivable +23.40 stays OPEN; driver_payable +17.55 credited anyway (platform carries the risk)', 'info'));
          at(2.9, () => {
            lg.log('Rider flagged "outstanding balance": must settle before next request; dunning retries in 24 h. PSP timeout (not decline) would retry with the SAME idempotency key → no double charge.', 'ok');
            W.banner = 'Trip COMPLETED · payment PENDING (outstanding balance)';
          });
        },
      };

      // ---- drawing ----
      const SC = { avail: '#64748b', cand: '#f59e0b', offered: '#a855f7', assigned: '#22c55e', offered2: '#ec4899', assigned2: '#ec4899' };
      function draw() {
        const p = sim.prepCanvas(canvas);
        if (!p) return;
        const g = p.ctx, w = p.w, h = p.h, pad = 16;
        const X = (x) => pad + (x * (w - 2 * pad)) / COLS;
        const Y = (y) => pad + (y * (h - 2 * pad)) / ROWS;
        const cw = (w - 2 * pad) / COLS, ch = (h - 2 * pad) / ROWS;
        g.fillStyle = '#0a1020';
        g.fillRect(0, 0, w, h);
        g.fillStyle = '#141d33';
        for (let i = 0; i < COLS; i++) for (let j = 0; j < ROWS; j++) g.fillRect(X(i) + 4, Y(j) + 4, cw - 8, ch - 8);
        g.fillStyle = '#0e3b2e';
        g.fillRect(X(8) + 4, Y(5) + 4, cw * 2 - 8, ch * 2 - 8); // park
        // route
        if (W.routeShown || W.riding) {
          g.strokeStyle = W.riding ? '#3b82f6' : 'rgba(59,130,246,0.6)';
          g.lineWidth = 3;
          g.setLineDash(W.riding ? [] : [6, 5]);
          g.beginPath();
          g.moveTo(X(W.rider.x), Y(W.rider.y));
          g.lineTo(X(W.dest.x), Y(W.rider.y));
          g.lineTo(X(W.dest.x), Y(W.dest.y));
          g.stroke();
          g.setLineDash([]);
        }
        // H3-style k-ring
        if (W.ring) {
          const R = cw * 0.95, cx = X(W.rider.x), cy = Y(W.rider.y);
          for (let q = -2; q <= 2; q++) for (let r = -2; r <= 2; r++) {
            if (Math.abs(q + r) > 2) continue;
            const k = Math.max(Math.abs(q), Math.abs(r), Math.abs(q + r));
            const hx = cx + R * 1.5 * q, hy = cy + R * Math.sqrt(3) * (r + q / 2);
            g.beginPath();
            for (let s = 0; s < 6; s++) {
              const a = (Math.PI / 3) * s;
              const px = hx + R * Math.cos(a), py = hy + R * Math.sin(a);
              if (s) g.lineTo(px, py); else g.moveTo(px, py);
            }
            g.closePath();
            g.fillStyle = k === 0 ? 'rgba(245,158,11,0.16)' : k === 1 ? 'rgba(245,158,11,0.09)' : 'rgba(245,158,11,0.04)';
            g.fill();
            g.strokeStyle = 'rgba(245,158,11,0.35)';
            g.lineWidth = 1;
            g.stroke();
          }
        }
        // ETA lines
        if (W.etaLines) {
          g.font = '11px ui-monospace, monospace';
          W.cands.forEach((d) => {
            g.strokeStyle = 'rgba(245,158,11,0.7)';
            g.setLineDash([3, 4]);
            g.beginPath();
            g.moveTo(X(d.x), Y(d.y));
            g.lineTo(X(W.rider.x), Y(W.rider.y));
            g.stroke();
            g.setLineDash([]);
            g.fillStyle = '#fde68a';
            g.fillText(etaMin(d) + 'm', (X(d.x) + X(W.rider.x)) / 2 + 4, (Y(d.y) + Y(W.rider.y)) / 2 - 4);
          });
        }
        // destination flag
        g.fillStyle = '#ef4444';
        g.beginPath();
        g.moveTo(X(W.dest.x), Y(W.dest.y));
        g.lineTo(X(W.dest.x), Y(W.dest.y) - 22);
        g.lineTo(X(W.dest.x) + 14, Y(W.dest.y) - 16);
        g.lineTo(X(W.dest.x), Y(W.dest.y) - 10);
        g.fill();
        g.strokeStyle = '#ef4444';
        g.lineWidth = 2;
        g.beginPath();
        g.moveTo(X(W.dest.x), Y(W.dest.y));
        g.lineTo(X(W.dest.x), Y(W.dest.y) - 22);
        g.stroke();
        // rider(s)
        const pulse = 0.5 + 0.5 * Math.sin(W.t * 4);
        const drawRider = (r, col, label) => {
          g.fillStyle = col;
          g.globalAlpha = 0.25 * pulse;
          g.beginPath(); g.arc(X(r.x), Y(r.y), 14 + 6 * pulse, 0, Math.PI * 2); g.fill();
          g.globalAlpha = 1;
          g.beginPath(); g.arc(X(r.x), Y(r.y), 7, 0, Math.PI * 2); g.fill();
          g.fillStyle = '#e2e8f0';
          g.font = '11px ui-monospace, monospace';
          g.fillText(label, X(r.x) + 10, Y(r.y) + 16);
        };
        if (!W.riding && !(W.phase >= 11 && !W.cancelled)) drawRider(W.rider, '#3b82f6', 'R1');
        if (W.rider2) drawRider(W.rider2, '#ec4899', 'R2');
        // drivers
        W.drivers.forEach((d) => {
          let x = d.x, y = d.y, col = SC[d.state] || '#64748b';
          if (W.drop && d === W.chosen) { x = W.drop.x; y = W.drop.y; col = '#475569'; }
          g.fillStyle = col;
          g.beginPath(); g.arc(X(x), Y(y), 6, 0, Math.PI * 2); g.fill();
          if (d === W.chosen && W.riding) { g.strokeStyle = '#3b82f6'; g.lineWidth = 3; g.beginPath(); g.arc(X(x), Y(y), 10, 0, Math.PI * 2); g.stroke(); }
          g.fillStyle = '#cbd5e1';
          g.font = '10px ui-monospace, monospace';
          g.fillText(d.id, X(x) + 8, Y(y) - 6);
          if (W.drop && d === W.chosen) {
            g.setLineDash([3, 3]); g.strokeStyle = '#94a3b8'; g.lineWidth = 1;
            g.beginPath(); g.arc(X(x), Y(y), 12, 0, Math.PI * 2); g.stroke(); g.setLineDash([]);
            g.fillStyle = '#fca5a5';
            g.fillText('stale ' + Math.round((W.t - W.drop.start) * 4 + 4) + 's', X(x) + 8, Y(y) + 14);
          }
        });
        // offer countdown
        if (W.offer && W.offer.d) {
          const d = W.offer.d;
          const el = (W.t - W.offer.start) * (W.offer.fast || 1);
          const frac = Math.max(0, 1 - el / W.offer.dur);
          g.strokeStyle = '#a855f7';
          g.lineWidth = 3;
          g.beginPath(); g.arc(X(d.x), Y(d.y), 13, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * frac); g.stroke();
          g.fillStyle = '#e9d5ff';
          g.font = '10px ui-monospace, monospace';
          g.fillText(Math.ceil(frac * W.offer.dur) + 's', X(d.x) - 6, Y(d.y) + 26);
        }
        // overlays
        g.fillStyle = 'rgba(2,6,23,0.75)';
        g.fillRect(6, 6, Math.min(w - 12, 320), 22);
        g.fillStyle = '#e2e8f0';
        g.font = '12px ui-monospace, monospace';
        g.fillText(`${W.phase + 1}. ${PHASES[W.phase].t}`, 12, 21);
        if (W.banner) {
          g.font = 'bold 12px ui-monospace, monospace';
          const tw = g.measureText(W.banner).width + 20;
          g.fillStyle = 'rgba(127,29,29,0.92)';
          g.fillRect((w - tw) / 2, h - 34, tw, 24);
          g.fillStyle = '#fff';
          g.fillText(W.banner, (w - tw) / 2 + 10, h - 18);
        }
      }

      // ---- loop ----
      let auto = false, last = 0;
      const speedEl = $('#hl-speed');
      function step(dt) {
        W.t += dt;
        const due = W.queue.filter((q) => q.at <= W.t);
        if (due.length) {
          W.queue = W.queue.filter((q) => q.at > W.t);
          due.forEach((q) => q.fn());
        }
        W.drivers.forEach((d) => {
          if (!d.path.length) {
            if (d.state === 'avail') wander(d);
            else return;
          }
          const tgt = d.path[0];
          const sp = (d === W.chosen && (W.phase === 7 || W.phase === 10)) || d.state === 'assigned2' ? 1.8 : d.state === 'avail' ? d.speed * 0.8 : 0;
          if (!sp) return;
          const dx = tgt.x - d.x, dy = tgt.y - d.y, dist = Math.hypot(dx, dy), mv = sp * dt;
          if (mv >= dist) { d.x = tgt.x; d.y = tgt.y; d.path.shift(); }
          else { d.x += (dx / dist) * mv; d.y += (dy / dist) * mv; }
        });
        if (auto && !W.queue.length && !W.cancelled && !isMoving() && W.t - (W.lastStep || 0) > 2.4) {
          if (W.phase >= PHASES.length - 1) { auto = false; $('#hl-auto').textContent = '▶ Auto-play'; }
          else { next(); W.lastStep = W.t; }
        }
      }
      ctx.raf((ts) => {
        const dt = last ? Math.min(0.05, (ts - last) / 1000) : 0;
        last = ts;
        step(dt * +speedEl.value);
        draw();
      });
      $('#hl-next').addEventListener('click', () => { next(); W.lastStep = W.t; });
      $('#hl-prev').addEventListener('click', () => goTo(Math.max(0, W.phase - 1)));
      $('#hl-reset').addEventListener('click', () => { auto = false; $('#hl-auto').textContent = '▶ Auto-play'; goTo(0); });
      $('#hl-auto').addEventListener('click', () => {
        auto = !auto;
        $('#hl-auto').textContent = auto ? '⏸ Pause' : '▶ Auto-play';
        if (auto && (W.cancelled || W.phase >= PHASES.length - 1)) goTo(0);
        W.lastStep = W.t;
      });
      phasesEl.addEventListener('click', (e) => {
        const s = e.target.closest('span[data-p]');
        if (s) goTo(+s.dataset.p);
      });
      $('#hl-fail').addEventListener('click', (e) => {
        const b = e.target.closest('button[data-f]');
        if (!b) return;
        auto = false;
        $('#hl-auto').textContent = '▶ Auto-play';
        FAIL[b.dataset.f]();
      });
      W = newWorld();
      goTo(0);

      /* ================================================================ */
      /* LAB 2 — latency budget builder (Monte Carlo, lognormal hops)     */
      /* ================================================================ */
      const HOPS = [
        { n: 'Rider phone → gateway (mobile RTT)', p50: 40, p99: 400, r50: [5, 300], r99: [20, 3000] },
        { n: 'Gateway auth + rate limit', p50: 1, p99: 5, r50: [1, 50], r99: [2, 300] },
        { n: 'Demand: quote check + INSERT + outbox', p50: 15, p99: 80, r50: [2, 200], r99: [5, 1500] },
        { n: 'Hand-off to dispatch (queue/RPC)', p50: 2, p99: 30, r50: [1, 200], r99: [2, 2000] },
        { n: 'Candidate search (geo index)', p50: 3, p99: 20, r50: [1, 200], r99: [2, 1500] },
        { n: 'ETA call (per candidate, fan-out N)', p50: 25, p99: 120, r50: [2, 300], r99: [5, 2000], eta: true },
        { n: 'Reserve driver (CAS)', p50: 1, p99: 8, r50: [1, 50], r99: [2, 300] },
        { n: 'Offer push → driver phone', p50: 150, p99: 1500, r50: [20, 1000], r99: [50, 5000] },
        { n: 'Accept → CAS assign → push', p50: 20, p99: 150, r50: [2, 300], r99: [5, 2000] },
      ];
      const hopsEl = $('#hl-hops');
      hopsEl.innerHTML = '<div class="hd">Hop</div><div class="hd">p50</div><div class="hd">p99</div><div class="hd">share of p99 tail</div>' +
        HOPS.map((hp, i) => `<div id="hl-hn-${i}">${hp.n}</div>
          <div><input type="range" data-h="${i}" data-q="p50" min="${hp.r50[0]}" max="${hp.r50[1]}" value="${hp.p50}"/><span class="control-val" id="hl-v50-${i}"></span></div>
          <div><input type="range" data-h="${i}" data-q="p99" min="${hp.r99[0]}" max="${hp.r99[1]}" value="${hp.p99}"/><span class="control-val" id="hl-v99-${i}"></span></div>
          <div id="hl-sh-${i}">—</div>`).join('');
      const Z99 = 2.326, Z95 = 1.645;
      let lastRun = null;
      function runBudget() {
        HOPS.forEach((hp, i) => {
          hp.p50 = +hopsEl.querySelector(`input[data-h="${i}"][data-q="p50"]`).value;
          hp.p99 = +hopsEl.querySelector(`input[data-h="${i}"][data-q="p99"]`).value;
          $('#hl-v50-' + i).textContent = hp.p50 + ' ms';
          $('#hl-v99-' + i).textContent = hp.p99 + ' ms';
        });
        const N = +$('#hl-fan').value, hedge = $('#hl-hedge').checked, dl = +$('#hl-dl').value, win = +$('#hl-batch').value, slo = +$('#hl-slo').value;
        $('#hl-fan-v').textContent = N;
        $('#hl-dl-v').textContent = dl >= 1000 ? 'none' : dl + ' ms';
        $('#hl-batch-v').textContent = win ? win + ' ms' : 'off';
        $('#hl-slo-v').textContent = slo + ' ms';
        const rand = sim.rng(2024);
        let spare = null;
        const gauss = () => {
          if (spare !== null) { const s = spare; spare = null; return s; }
          let u = 0, v = 0;
          while (u === 0) u = rand();
          v = rand();
          const m = Math.sqrt(-2 * Math.log(u));
          spare = m * Math.sin(2 * Math.PI * v);
          return m * Math.cos(2 * Math.PI * v);
        };
        const P = HOPS.map((hp) => {
          const p99 = Math.max(hp.p99, hp.p50 * 1.01);
          const mu = Math.log(hp.p50), sigma = (Math.log(p99) - mu) / Z99;
          return { mu, sigma, p95: Math.exp(mu + Z95 * sigma) };
        });
        const S = 20000, H = HOPS.length;
        const parts = new Float64Array(S * H);
        const tot = new Float64Array(S);
        let fallbacks = 0, hedges = 0;
        for (let s = 0; s < S; s++) {
          let sum = 0;
          for (let i = 0; i < H; i++) {
            const pp = P[i];
            let v;
            if (HOPS[i].eta) {
              let mx = 0;
              for (let k = 0; k < N; k++) {
                let t = Math.exp(pp.mu + pp.sigma * gauss());
                if (hedge && t > pp.p95) { hedges++; t = Math.min(t, pp.p95 + Math.exp(pp.mu + pp.sigma * gauss())); }
                if (t > mx) mx = t;
              }
              if (dl < 1000 && mx > dl) { mx = dl; fallbacks++; }
              v = mx;
            } else v = Math.exp(pp.mu + pp.sigma * gauss());
            if (i === 3 && win) v += rand() * win;
            parts[s * H + i] = v;
            sum += v;
          }
          tot[s] = sum;
        }
        const sorted = Array.from(tot).sort((a, b) => a - b);
        const q = (x) => sorted[Math.min(S - 1, Math.floor(x * S))];
        const p50 = q(0.5), p99 = q(0.99), p999 = q(0.999);
        const over = sorted.filter((x) => x > slo).length / S;
        // budget breaker: mean contribution per hop among the slowest 1%
        const share = new Array(H).fill(0);
        let cnt = 0;
        for (let s = 0; s < S; s++) {
          if (tot[s] < p99) continue;
          cnt++;
          for (let i = 0; i < H; i++) share[i] += parts[s * H + i];
        }
        const tailMean = share.reduce((a, b) => a + b, 0) / Math.max(1, cnt);
        let brk = 0;
        share.forEach((v, i) => { share[i] = v / Math.max(1, cnt); if (share[i] > share[brk]) brk = i; });
        HOPS.forEach((hp, i) => {
          const el = $('#hl-sh-' + i);
          el.textContent = Math.round(share[i]) + ' ms (' + sim.pct(share[i] / Math.max(1, tailMean), 0) + ')';
          el.className = i === brk ? 'brk' : '';
          $('#hl-hn-' + i).className = i === brk ? 'brk' : '';
        });
        lastRun = { sorted, p50, p99, p999, slo };
        const slowProb = 1 - Math.pow(0.99, N);
        $('#hl-lstats').innerHTML = c.stats([
          { label: 'End-to-end p50', value: sim.fmtMs(p50), tone: p50 > slo ? 'bad' : 'good' },
          { label: 'End-to-end p99', value: sim.fmtMs(p99), tone: p99 > slo ? 'bad' : p99 > slo * 0.8 ? 'warn' : 'good' },
          { label: 'End-to-end p99.9', value: sim.fmtMs(p999), tone: p999 > slo * 1.5 ? 'bad' : 'warn' },
          { label: 'Requests over SLO', value: sim.pct(over, 2), tone: over > 0.01 ? 'bad' : 'good' },
          { label: 'P(≥1 ETA call > its p99)', value: sim.pct(slowProb, 1), tone: slowProb > 0.3 ? 'bad' : slowProb > 0.1 ? 'warn' : 'good' },
          { label: 'ETA deadline fallbacks', value: sim.pct(fallbacks / S, 1), tone: fallbacks / S > 0.05 ? 'warn' : 'good' },
          { label: 'Hedged ETA calls', value: hedge ? sim.pct(hedges / (S * N), 1) + ' extra' : 'off' },
        ]);
        const etaP = P[5];
        const etaMed = Math.exp(etaP.mu + etaP.sigma * Math.SQRT2 * inverfApprox(Math.pow(0.5, 1 / N) * 2 - 1));
        const msgs = [];
        msgs.push(`<b>Budget breaker: ${HOPS[brk].n}</b> — in the slowest 1% of requests it averages ${Math.round(share[brk])} ms of ${Math.round(tailMean)} ms.`);
        if (brk === 7) msgs.push('The mobile last mile dominates; server work can\'t fix it. Mitigate with persistent connections (no handshake per offer), ack-based early timeouts, APNs/FCM fallback, and down-ranking drivers with poor connectivity.');
        if (brk === 5) msgs.push(`Fan-out tail amplification: the median of max(${N} ETA calls) is ≈ ${Math.round(etaMed)} ms, near one call\'s p${N > 1 ? (100 * Math.pow(0.5, 1 / N)).toFixed(1) : '50'}. Add a deadline with straight-line fallback, hedge at p95, cut N, or use a one-to-many routing query.`);
        if (brk === 0) msgs.push('Rider network RTT: use TLS session resumption / 0-RTT, keep the connection warm, and return 202 fast — matching continues server-side regardless.');
        if (brk === 3 && win) msgs.push(`The ${win} ms batching window adds up to ${win} ms by design — batching trades latency for better global matches; keep the window small (≈1–2 s at most) and adaptive to demand.`);
        if (dl < 1000 && fallbacks / S > 0.2) msgs.push('More than 20% of requests rank some candidates with straight-line ETAs — the deadline is too tight for this ETA distribution; ranking quality suffers.');
        if (p99 <= slo) msgs.push(`<span style="color:var(--good)">p99 ${sim.fmtMs(p99)} meets the ${slo} ms SLO.</span> Remember the human: the driver\'s 2–15 s decision dwarfs all of this.`);
        else msgs.push(`<span style="color:var(--bad)">p99 ${sim.fmtMs(p99)} breaks the ${slo} ms SLO.</span>`);
        $('#hl-lexp').innerHTML = msgs.join('<br>');
        drawHist();
      }
      // approximate inverse error function (Winitzki) for the fan-out median estimate
      function inverfApprox(x) {
        const a = 0.147, ln = Math.log(1 - x * x), t = 2 / (Math.PI * a) + ln / 2;
        return Math.sign(x) * Math.sqrt(Math.sqrt(t * t - ln / a) - t);
      }
      function drawHist() {
        if (!lastRun) return;
        const p = sim.prepCanvas($('#hl-hist'));
        if (!p) return;
        const g = p.ctx, w = p.w, h = p.h, pad = { l: 44, r: 12, t: 14, b: 26 };
        const { sorted, p50, p99, p999, slo } = lastRun;
        const xMax = Math.max(p999 * 1.15, slo * 1.1);
        const B = 70, bins = new Array(B).fill(0);
        sorted.forEach((v) => { bins[Math.min(B - 1, Math.floor((v / xMax) * B))]++; });
        const yMax = Math.max(...bins) * 1.1;
        const X = (v) => pad.l + (v / xMax) * (w - pad.l - pad.r);
        const bw = (w - pad.l - pad.r) / B;
        g.strokeStyle = '#1e293b';
        g.fillStyle = '#64748b';
        g.font = '11px ui-monospace, monospace';
        for (let i = 0; i <= 4; i++) {
          const y = h - pad.b - (i / 4) * (h - pad.t - pad.b);
          g.beginPath(); g.moveTo(pad.l, y); g.lineTo(w - pad.r, y); g.stroke();
        }
        for (let i = 0; i <= 5; i++) g.fillText(sim.fmtMs((xMax * i) / 5), X((xMax * i) / 5) - 14, h - 8);
        bins.forEach((b, i) => {
          const bh = (b / yMax) * (h - pad.t - pad.b);
          const mid = ((i + 0.5) / B) * xMax;
          g.fillStyle = mid > slo ? '#ef4444' : mid > p99 ? '#f59e0b' : '#3b82f6';
          g.fillRect(pad.l + i * bw + 0.5, h - pad.b - bh, bw - 1, bh);
        });
        const vline = (v, col, label, dash) => {
          g.strokeStyle = col; g.lineWidth = 2; g.setLineDash(dash ? [5, 4] : []);
          g.beginPath(); g.moveTo(X(v), pad.t); g.lineTo(X(v), h - pad.b); g.stroke(); g.setLineDash([]);
          g.fillStyle = col; g.fillText(label, X(v) + 4, pad.t + 10);
        };
        vline(p50, '#22c55e', 'p50');
        vline(p99, '#f59e0b', 'p99');
        vline(p999, '#ef4444', 'p99.9');
        vline(slo, '#e2e8f0', 'SLO', true);
      }
      let pending = null;
      const schedule = () => {
        if (pending) clearTimeout(pending);
        pending = setTimeout(() => { pending = null; if (!ctx.dead) runBudget(); }, 60);
      };
      ctx.onCleanup(() => { if (pending) clearTimeout(pending); });
      root.querySelectorAll('#hl-hops input, #hl-fan, #hl-hedge, #hl-dl, #hl-batch, #hl-slo').forEach((el) => {
        el.addEventListener('input', schedule);
        el.addEventListener('change', schedule);
      });
      const preset = (cfg) => {
        Object.entries(cfg.hops).forEach(([i, v]) => {
          hopsEl.querySelector(`input[data-h="${i}"][data-q="p50"]`).value = v[0];
          hopsEl.querySelector(`input[data-h="${i}"][data-q="p99"]`).value = v[1];
        });
        $('#hl-fan').value = cfg.fan;
        $('#hl-hedge').checked = cfg.hedge;
        $('#hl-dl').value = cfg.dl;
        $('#hl-batch').value = cfg.win;
        runBudget();
      };
      $('#hl-preset-good').addEventListener('click', () => preset({ hops: { 0: [30, 250], 5: [20, 100], 7: [100, 550], 8: [15, 100] }, fan: 20, hedge: true, dl: 150, win: 0 }));
      $('#hl-preset-bad').addEventListener('click', () => preset({ hops: { 0: [40, 400], 5: [60, 900], 7: [150, 1500], 8: [20, 150] }, fan: 100, hedge: false, dl: 1000, win: 0 }));
      runBudget();

      const onResize = () => { drawHist(); };
      window.addEventListener('resize', onResize);
      ctx.onCleanup(() => window.removeEventListener('resize', onResize));
    },
  });
})();
