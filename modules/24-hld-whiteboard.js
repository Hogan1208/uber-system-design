/* Whiteboard HLD — interactive high-level diagrams for every scaling stage (1 → 1M req/s)
   plus component deep-dive diagrams. One SVG engine: diff highlighting, animated request flows,
   draw-it-in-order mode, click-for-details, SVG export, and a blank-whiteboard recall drill. */
(function () {
  const { c, sim } = CA;
  const esc = c.esc || ((s) => String(s).replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[ch]));
  const L = (id, t) => `<a href="#/${id}">${t || id}</a>`;

  /* ------------------------------------------------------------------ */
  /* Component encyclopedia: what / why / numbers / failure / what to say */
  /* (shared across diagrams by node id; diagrams may override)          */
  /* ------------------------------------------------------------------ */
  const INFO = {
    rider: { what: 'Rider mobile app. Requests quotes and rides, shows driver on the map, pays.', why: 'The client is part of the architecture: it retries, caches the last trip state and must back off with jitter.', num: '~20M trips/day ⇒ ~230 trips/s avg, ~700/s peak; ~10–20 API calls per trip.', fail: 'Retry storms after an outage (every phone retries at once) — needs full-jitter backoff and server-driven Retry-After.', say: 'Two clients: rider and driver. Different traffic shapes — riders are bursty, drivers stream locations.' },
    driver: { what: 'Driver app. Streams GPS every ~4 s while online, receives offers, accepts/declines, drives the trip state machine.', why: 'Drivers generate >90% of write QPS (location pings), so they shape the whole ingestion design.', num: '1M drivers online at peak ÷ 4 s ⇒ ~250K pings/s, ~100 B each ⇒ ~25 MB/s.', fail: 'Flaky mobile networks: out-of-order and duplicate pings → sequence numbers + idempotent upserts.', say: 'Drivers push location every 4 seconds — that is the dominant write load, so I keep it off the transactional DB.' },
    app: { what: 'The application: REST API, matching loop and cron jobs in one deployable.', why: 'Simplest thing that works; one team, one deploy, transactions are local.', num: 'One VM handles a few hundred req/s of this workload.', fail: 'SPOF; CPU contention with the DB when co-located; every deploy is a full outage.', say: 'Start with a monolith — no reason for microservices at 1 req/s.' },
    pg: { what: 'Relational DB (Postgres/MySQL) holding drivers, riders, trips, payments.', why: 'ACID transactions make trip state transitions and payments easy to get right.', num: 'A well-tuned primary: ~10–20K simple writes/s; far less for hot-row UPDATEs with indexes.', fail: 'Location pings as UPDATEs → MVCC churn, index bloat, row-lock waits that drain the connection pool.', say: 'Postgres is the source of truth for durable state; I will move high-churn data out of it as we grow.' },
    maps: { what: 'Third-party maps API (geocoding, routing, ETA).', why: 'Buy before build at small scale.', num: 'Priced per call — at ~1K ETA calls/s this becomes a large bill and a latency dependency.', fail: 'Vendor rate limits and outages directly break matching.', say: 'Use a maps vendor for ETAs initially; build an in-house routing engine later for cost and latency.' },
    psp: { what: 'Payment service provider (Stripe, Braintree, Adyen).', why: 'PCI scope, card networks and fraud tooling are not your core business.', num: 'PSP p99 can be seconds; calls must be async and idempotent.', fail: 'Timeouts with unknown outcome → retry with the same idempotency key, reconcile against settlement files.', say: 'Charges go to an external PSP with an idempotency key, never inline with the trip-end request.' },
    pgb: { what: 'PgBouncer connection pooler (transaction pooling).', why: 'Postgres pays ~5–10 MB per connection; thousands of app connections kill it. A pooler multiplexes them.', num: '1,000 client connections → ~40 server connections.', fail: 'Long transactions (e.g. SELECT … FOR UPDATE during dispatch) hold server connections and starve unrelated endpoints.', say: 'Put a connection pooler in front of the DB and keep transactions short.' },
    bak: { what: 'Backups + continuous WAL archiving to object storage.', why: 'Point-in-time recovery; the first time someone runs a bad migration you need it.', num: 'RPO ≈ seconds with WAL streaming; RTO = restore time of the base backup.', fail: 'Untested restores. A backup you have never restored is a hope, not a backup.', say: 'Backups and WAL archiving from day one — cheap insurance.' },
    lb: { what: 'L7 load balancer (nginx / ALB / Envoy) with TLS termination and health checks.', why: 'Enables N stateless app nodes, rolling deploys and removing a sick node.', num: 'A single LB pair handles 10–50K req/s easily; use least-connections for uneven request cost.', fail: 'Health checks that only test "process is up" keep routing to a node whose DB pool is exhausted.', say: 'An LB in front of stateless app nodes; any node can serve any request.' },
    redisgeo: { what: 'Redis GEO sorted set per city: GEOADD on each ping, GEOSEARCH for nearby drivers, key TTL for liveness.', why: 'Live location is ephemeral and write-heavy — memory, not a B-tree with WAL.', num: 'One Redis shard: ~100K ops/s; a city key holds tens of thousands of drivers.', fail: 'One key per city ⇒ NYC is a hot key on one shard; GEOSEARCH cost grows with density.', say: 'Live driver locations live in memory (Redis GEO) with TTL; the DB only stores durable state.' },
    s3: { what: 'Append-only ping log batched to object storage.', why: 'History is needed for analytics, disputes and ETA training — but not on the hot path.', num: '250K pings/s × 100 B ≈ 2 TB/day compressed less.', fail: 'Writing history synchronously in the ping request couples latency to storage.', say: 'Raw pings go to a log for analytics, asynchronously.' },
    push: { what: 'APNs / FCM mobile push.', why: 'The only way to reach a backgrounded or killed app (e.g. an offer to a driver whose app is not foreground).', num: 'Delivery latency is best-effort: typically sub-second, sometimes many seconds.', fail: 'Not guaranteed or ordered — use as a wake-up signal, then fetch state over your own channel.', say: 'Mobile push is a wake-up hint; real data flows over our own socket.' },
    gw: { what: 'API gateway: TLS, authentication, rate limiting, request routing to domain services, request IDs.', why: 'Cross-cutting concerns in one place; services stay focused.', num: 'Stateless, scaled horizontally; adds ~1–3 ms.', fail: 'A gateway config push is a global change — stage it like a deploy.', say: 'Clients hit an API gateway for request/response calls: auth, rate limits, routing.' },
    ws: { what: 'Realtime gateway holding persistent WebSocket/MQTT connections to phones.', why: 'Replaces polling: server pushes offers, driver position and trip status the moment they change.', num: '~100K–500K sockets per node depending on memory; 5M phones ⇒ tens of nodes.', fail: 'Deploys and crashes cause reconnect storms — drain gradually, jitter reconnects, cap handshakes/s.', say: 'A realtime gateway keeps a socket to every active phone; that is how offers and live location reach clients.' },
    price: { what: 'Pricing & quote service: fare = base + distance + time, × surge multiplier; returns a signed quote with expiry.', why: 'The rider must pay the price they were shown — the quote is the contract.', num: '~7K quotes/s at peak (app opens, destination changes).', fail: 'Multiplier flicker between quote and request → honour the signed quote until it expires.', say: 'Pricing returns a signed quote; the ride request carries the quote id so we charge what we showed.' },
    trip: { what: 'Trip service: owns the trip state machine (REQUESTED → MATCHING → ASSIGNED → ARRIVED → IN_PROGRESS → COMPLETED).', why: 'One owner for trip state; every transition is validated and versioned.', num: '~700 new trips/s at peak, ~10 transitions each.', fail: 'Concurrent transitions (rider cancels while driver accepts) → optimistic concurrency on a version column.', say: 'Trip service is the source of truth for the trip state machine; every transition is a compare-and-set on version.' },
    disp: { what: 'Dispatch / matching: finds candidate drivers near the pickup, ranks by ETA, offers, handles accept/decline/timeout.', why: 'The core business logic. Batching requests over a short window beats greedy matching on total pickup time.', num: 'Batch window ~1–2 s per cell; top-K candidates (K≈10–20) per request.', fail: 'Double dispatch — two riders matched to one driver — prevented with a driver reservation CAS/lease.', say: 'Dispatch queries the geo index for nearby idle drivers, gets ETAs, picks the best, and reserves the driver atomically.' },
    loc: { what: 'Location service: authenticates, validates (speed/teleport checks), dedupes by sequence, updates the supply index, publishes to Kafka.', why: 'Keeps the 250K/s write firehose off every other system.', num: '~250K pings/s at peak ⇒ ~50–200 stateless instances.', fail: 'Reconnect bursts after an outage replay stale pings → drop by sequence/timestamp.', say: 'Location ingestion is a separate stateless tier; it updates the in-memory index and publishes to Kafka.' },
    eta: { what: 'ETA / routing: road graph + live traffic; shortest paths with contraction hierarchies; ML correction on top.', why: 'Every candidate ranking needs ETAs — this is the most-called service in dispatch.', num: 'N candidates × M requests per batch ⇒ tens of thousands of ETA computations/s; cached per (cell, cell, time bucket).', fail: 'Latency spike in ETA stalls matching → deadline + fallback to haversine × city factor.', say: 'ETAs come from our routing service with a cache and a fallback estimate if it is slow.' },
    tripdb: { what: 'Trips store sharded by trip_id (e.g. 4,096 logical shards on 64 MySQL primaries; Uber built Schemaless/Docstore on MySQL).', why: 'One primary cannot absorb the write rate or storage growth; logical shards let you move data without rehashing.', num: '20M trips/day × ~2 KB ⇒ ~40 GB/day of trip rows before indexes.', fail: 'Queries by rider_id would fan out to every shard → maintain a secondary index keyed by rider_id.', say: 'Trips are sharded by trip_id with many logical shards mapped to fewer physical ones.' },
    rep: { what: 'Read replicas of the trips primary (async replication).', why: 'Offload reads such as trip history and receipts.', num: 'Replication lag normally < 100 ms, seconds under load.', fail: 'Read-your-writes violations — read your own just-written trip from the primary or wait for a GTID.', say: 'Read replicas for history reads; anything right after a write reads the primary.' },
    idx: { what: 'Secondary index: rider_id → [trip_ids] (and driver_id → trips), itself sharded by rider_id.', why: 'Avoids scatter-gather to all trip shards for "my trips".', num: 'Updated asynchronously from trip events; eventual consistency of seconds is fine for history.', fail: 'Index lag → a just-finished trip missing from history for a few seconds; acceptable if documented.', say: 'A rider-keyed index avoids fanning out to every trip shard.' },
    geo: { what: 'Supply index: in-memory driver positions bucketed by H3/S2 cell, partitioned across a consistent-hash ring of nodes (Uber used Ringpop + SWIM gossip).', why: 'Nearby search touches a few cells on the owning node; no cross-node fan-out for most queries.', num: '1M drivers × ~100 B ⇒ ~100 MB of state — the challenge is throughput and ownership, not size.', fail: 'Hot cells (airport, stadium) — split them or replicate reads; node joins/leaves cause brief ownership gaps.', say: 'Supply is an in-memory geo index sharded by cell on a hash ring; dispatch runs on the node that owns the pickup cell.' },
    kafka: { what: 'Kafka: driver-locations (key=driver_id), trip-events (key=trip_id), demand events.', why: 'Decouples producers from many consumers; replayable; ordering per key.', num: 'Partitions sized for peak: 250K msgs/s ⇒ dozens to hundreds of partitions.', fail: 'Consumer lag hides behind green dashboards — alert on lag in time, not messages.', say: 'Everything that is not on the critical path goes through Kafka: surge, analytics, payments, notifications.' },
    cache: { what: 'Redis cache cluster: quotes, ETA results per cell pair, surge multipliers, sessions.', why: 'Most reads are repeat reads of slowly-changing data.', num: 'ETA cache hit ratio 80–95% with cell-level keys and short TTLs.', fail: 'Mass expiry → thundering herd on ETA service; use request coalescing and stale-while-revalidate.', say: 'Redis caches quotes, ETAs and surge multipliers with short TTLs.' },
    workers: { what: 'Kafka consumers: receipts, notifications, analytics loaders, first surge job.', why: 'Side-effects out of the request path ⇒ lower latency, independent failure.', num: 'Scale by partitions; each consumer group tracks its own offset.', fail: 'Non-idempotent consumers double-send receipts on redelivery.', say: 'Receipts and analytics are async consumers.' },
    pay: { what: 'Payment service: authorise at request, capture at trip end; idempotency key = trip_id.', why: 'Money needs exactly-once effects over at-least-once messaging.', num: '~700 captures/s peak; PSP latency dominates.', fail: 'Timeout after the PSP charged → retrying without the same key double-charges.', say: 'Payments consume trip.completed and call the PSP with an idempotency key.' },
    ledger: { what: 'Double-entry ledger: every money movement is balanced entries (rider → Uber → driver).', why: 'Auditable, append-only source of truth for balances; reconciles against the PSP.', num: 'Hot accounts (Uber revenue) → split into sub-accounts to spread writes.', fail: 'Updating a balance column in place loses history and races — append entries instead.', say: 'A separate strongly-consistent double-entry ledger, not a balance column.' },
    surge: { what: 'Surge pipeline: stream job counting supply and demand per H3 cell per minute, smoothing, writing multipliers.', why: 'Balances the marketplace in near-real time.', num: 'Updates every ~1 min per cell; tens of thousands of active cells.', fail: 'Flicker between adjacent cells/time windows → spatial and temporal smoothing, caps.', say: 'Surge is computed by a stream job from location and demand events, written to a cache that pricing reads.' },
    lake: { what: 'Analytics & ML lake: HDFS/object store, Hive/Spark, feature store.', why: 'ETA models, fraud, forecasting and business metrics all train here.', num: 'Petabytes; ingest via Kafka.', fail: 'Schema drift breaks pipelines — use schema registry and contracts.', say: 'Everything lands in the lake for ML and analytics.' },
  };
  Object.assign(INFO, {
    edgepop: { what: 'Edge points of presence: anycast/GeoDNS, TLS termination near the user, request routing to the city\'s home region, first line of load shedding.', why: 'Cuts handshake latency and lets you re-home traffic instantly during a region failure.', num: 'Dozens of PoPs; 5M+ long-lived connections terminate here or in regional gateways.', fail: 'A bad edge config is a global outage — canary per PoP.', say: 'Phones hit the nearest edge, which routes each city to its home region.' },
    users: { what: 'Global user/auth data: accounts, tokens, payment instruments (tokenised).', why: 'Riders travel; login must work in every region.', num: 'Read-heavy, replicated to every region.', fail: 'Write conflicts if two regions accept writes for the same user — single owner region per user or CRDT-free design.', say: 'User and auth data are global and replicated everywhere.' },
    kafkax: { what: 'Cross-region Kafka replication (Uber built uReplicator; MirrorMaker 2 is the OSS equivalent).', why: 'Analytics, backups and the standby copy of trip state flow between regions asynchronously.', num: 'Lag of seconds is normal; size links for failover traffic, not steady state.', fail: 'Replication lag at failover = lost recent updates unless the client replays them.', say: 'Regions exchange events asynchronously through replicated Kafka.' },
    ctrl: { what: 'Control plane: city→region/cell map, feature flags, config, deploy orchestration.', why: 'Failover is a control-plane operation: flip a city\'s home region.', num: 'Low QPS, extremely high blast radius.', fail: 'Must keep working when a region is down; data plane caches last-known-good config.', say: 'A control plane owns the city-to-region map; failover is flipping that mapping.' },
    rstore: { what: 'Regional stores: supply index and active trips for the cities homed in this region; trip state async-replicated to a backup region.', why: 'Latency-critical state stays local; only the minimum is global.', num: 'RPO of seconds, recovered by phones replaying encrypted trip state.', fail: 'Split brain if two regions both think they own a city — fence with the control plane epoch.', say: 'Supply and active trips are regional; a backup region gets them asynchronously.' },
    cell: { what: 'A cell: a complete, independent copy of the Stage-4 stack (gateway → location → supply → dispatch → trips) serving a set of cities.', why: 'Blast-radius control — a bad deploy or poison message hits one cell, not the planet.', num: '~8 cells per region in this sketch; each ~40K req/s.', fail: 'Cross-cell operations (a trip that crosses cells) need a handoff protocol.', say: 'Inside each region I use cells — independent stacks — so failures are contained.' },
    lbw: { what: 'L4 load balancer for the ingest path (TCP/QUIC passthrough).', why: 'Cheap, connection-level balancing for a firehose of tiny messages.', num: 'Millions of packets/s per LB.', fail: 'Uneven connection distribution after restarts — rebalance gently.', say: 'An L4 balancer spreads driver connections across ingest nodes.' },
    ingest: { what: 'Location ingest nodes: auth, schema/plausibility checks, dedupe by (driver_id, seq), Kalman smoothing.', why: 'Stateless, horizontally scalable front door for 250K writes/s.', num: '~2–5K pings/s per core ⇒ ~100 instances with headroom.', fail: 'Teleport/GPS-spoofed points poison the index → reject impossible speeds.', say: 'Ingest validates and dedupes, then fans out to the index and Kafka.' },
    supply: { what: 'Supply index cell owners (in-memory, ring-partitioned).', why: 'Sub-millisecond nearby queries for dispatch.', num: 'Updated on every ping; TTL ~30 s marks drivers offline.', fail: 'Owner restart → empty cells until pings arrive (≤ 4 s) or warm-up from Kafka.', say: 'The fast path updates the cell owner directly; Kafka is the durable side path.' },
    track: { what: 'Trip tracking: for drivers on a trip, map-match the point and forward to the rider\'s socket.', why: 'Riders watch the car move — this is the most visible latency in the product.', num: 'Only on-trip drivers (~40% at peak) ⇒ ~100K forwards/s.', fail: 'Out-of-order points make the car jump backwards → drop by seq, interpolate on the client.', say: 'For on-trip drivers we forward smoothed positions to the rider.' },
    hist: { what: 'History store: Cassandra (time-series by driver/day) and HDFS for bulk.', why: 'Disputes, fare recomputation, ETA training.', num: '~20 B pings/day.', fail: 'Wide partitions if keyed by driver only — bucket by day.', say: 'History goes to a wide-column store bucketed by driver and day.' },
    solver: { what: 'Matcher: builds a cost matrix (ETA, driver score, fairness) and solves assignment for the batch (Hungarian / min-cost flow / greedy fallback).', why: 'Batching avoids the greedy trap of giving the nearest driver to the first request.', num: 'Batches of tens to hundreds per cell per window; solve in < 50 ms.', fail: 'Solver timeout at peak → fall back to greedy within deadline.', say: 'Within each window, solve the assignment as a bipartite matching on ETA.' },
    lock: { what: 'Driver reservation: CAS on driver state (version) or a short lease (e.g. Redis SET NX PX 15000) before offering.', why: 'The single invariant that matters: a driver is offered to at most one rider at a time.', num: 'Lease ≈ offer timeout + slack (10 s + 5 s).', fail: 'Lease expires while an accept is in flight → fencing token checked on assign.', say: 'Before offering, reserve the driver atomically — that is what prevents double dispatch.' },
    relay: { what: 'Outbox relay / CDC (Debezium-style binlog tailing).', why: 'The trip row and its event are written in one local transaction, then published — no dual-write inconsistency.', num: 'Publish lag typically < 1 s.', fail: 'Relay at-least-once ⇒ consumers must be idempotent (dedupe by event id).', say: 'Transactional outbox: state change and event in one DB transaction, relayed to Kafka.' },
    notif: { what: 'Receipts and notifications consumer.', why: 'Side effects that can lag without hurting the trip.', num: 'Seconds of delay acceptable.', fail: 'Duplicate receipts on redelivery → dedupe by event id.', say: 'Receipts are just another consumer.' },
    recon: { what: 'Reconciliation: compares ledger entries with PSP settlement reports daily (and intraday for unknown-outcome payments).', why: 'The only way to catch money bugs that idempotency did not.', num: 'Every mismatch is a ticket; target zero.', fail: 'No reconciliation = silent revenue leaks.', say: 'A reconciliation job compares our ledger with the PSP\'s settlement files.' },
    l4: { what: 'L4 load balancer / anycast in front of the socket fleet.', why: 'Long-lived TCP connections; L7 features unnecessary.', num: 'Connection rate (handshakes/s) is the limit during storms, not throughput.', fail: 'Rebalancing after adding nodes is slow — connections are sticky until they reconnect.', say: 'L4 balancing spreads sockets across gateway nodes.' },
    g1: { what: 'Gateway node holding ~100K+ sockets.', why: 'Event-loop servers (epoll) hold many idle connections cheaply.', num: '~20–50 KB per connection (TLS + buffers).', fail: 'Node death → all its phones reconnect at once.', say: 'Each gateway node holds hundreds of thousands of sockets.' },
    g2: { what: 'Another gateway node (the fleet is N of these).', why: 'Scale horizontally by connection count.', num: 'Drain over minutes during deploys.', fail: 'Uneven load after a storm.', say: '' },
    reg: { what: 'Session registry: user_id → gateway node, with TTL heartbeats.', why: 'Publishers need to know which node holds a user\'s socket.', num: 'Millions of entries; updated on connect/disconnect.', fail: 'Stale entries after a crash → TTL + fall back to push.', say: 'A registry maps users to the gateway node holding their socket.' },
    router: { what: 'Push router: publish(user, message) → look up node → forward; fallback to APNs/FCM.', why: 'Decouples business services from connection topology.', num: 'Offers, driver position, status updates: ~100K+/s.', fail: 'Message to a reconnecting user is lost → client re-syncs state on reconnect.', say: 'Services publish to a user; the router finds the socket or falls back to push.' },
    pubs: { what: 'Publishers: dispatch (offers), tracking (positions), trip service (status).', why: '', num: '', fail: '', say: '' },
    kafkaL: { what: 'Kafka topic of driver locations.', why: 'Supply signal for surge.', num: '~250K msgs/s.', fail: '', say: 'Supply comes from the location stream.' },
    kafkaD: { what: 'Kafka topic of demand events (app opens, quotes, requests).', why: 'Demand signal for surge — app opens matter, not just requests.', num: '~10K events/s.', fail: '', say: 'Demand comes from app opens and quote requests.' },
    flink: { what: 'Stream job (Flink/Samza): per H3 cell, per 1-minute window, count supply and demand.', why: 'Near-real-time marketplace balance.', num: 'Tens of thousands of active cells.', fail: 'Late events → watermarks; window results must be idempotent.', say: 'A stream job aggregates supply and demand per cell per minute.' },
    smooth: { what: 'Multiplier model: ratio → multiplier with spatial/temporal smoothing, caps, and ML forecasts.', why: 'Raw ratios flicker and create edge effects at cell boundaries.', num: 'Caps per city/regulation.', fail: 'Feedback loops: drivers chase surge, surge collapses, repeat.', say: 'Smoothing and caps turn the raw ratio into a stable multiplier.' },
    mstore: { what: 'Multiplier store (Redis), versioned per cell.', why: 'Pricing reads the current multiplier with low latency.', num: 'Read on every quote: ~7K/s.', fail: 'Store unavailable → fall back to last-known or 1.0×.', say: 'Multipliers are written to a low-latency store that pricing reads.' },
  });

  const N = (id, x, y, kind, label, sub, o) => Object.assign({ id, x, y, kind, label, sub: sub || '', w: 172, h: 56 }, o || {});
  const E = (f, t, kind, label, o) => Object.assign({ f, t, kind: kind || 'sync', label: label || '' }, o || {});

  /* ------------------------------------------------------------------ */
  /* Scaling stages 0 → 2                                               */
  /* ------------------------------------------------------------------ */
  const D = {};
  D.s0 = {
    group: 'stage', title: 'Stage 0 — 1 server', short: '0 · 1 req/s', W: 900, H: 520,
    nodes: [
      N('rider', 100, 150, 'client', 'Rider app', 'polls status every 5 s'),
      N('driver', 100, 370, 'client', 'Driver app', 'POST location every 5 s'),
      N('app', 440, 260, 'svc', 'Monolith (1 VM)', 'REST API · matching · cron', { w: 210 }),
      N('pg', 780, 260, 'data', 'Postgres (same VM)', 'drivers · trips · users'),
      N('maps', 440, 440, 'ext', 'Maps API (vendor)', 'geocode · ETA'),
      N('psp', 780, 440, 'ext', 'Payment provider', 'Stripe / Braintree'),
    ],
    edges: [E('rider', 'app', 'sync', 'HTTPS REST'), E('driver', 'app', 'sync', 'HTTPS lat,lng'), E('app', 'pg', 'sync', 'SQL'), E('app', 'maps', 'sync', 'ETA'), E('app', 'psp', 'sync', 'charge')],
    hot: { pg: 'every ping = UPDATE' },
    order: ['rider', 'driver', 'app', 'pg', 'maps', 'psp'],
    flows: [
      { name: 'Request a ride', steps: [['rider', 'app', 'POST /rides — the server writes trip REQUESTED'], ['app', 'pg', 'SELECT idle drivers ORDER BY distance LIMIT 5 (no geo index yet)'], ['app', 'maps', 'ETA for the closest few'], ['app', 'pg', 'UPDATE trip SET driver_id=… (single transaction)'], ['driver', 'app', 'driver app polls and sees the offer, accepts'], ['rider', 'app', 'rider app polls and sees "driver assigned"']] },
      { name: 'Location ping', steps: [['driver', 'app', 'POST /location every 5 s'], ['app', 'pg', 'UPDATE drivers SET lat=…, lng=… — the write that will hurt first']] },
    ],
    notes: {
      traffic: '~1 req/s · 1 city · ≤ 50 drivers',
      say: ['Everything on one VM: API, matching loop, cron, and the database.', 'Clients poll; drivers POST their location every few seconds.', 'Matching = a SQL nearest-driver query + offer via polling.', 'This is deliberately boring — it lets me show I know <i>why</i> each later piece is added.'],
      numbers: ['50 drivers ÷ 5 s ⇒ 10 location writes/s', '1 VM ≈ $50–100/month'],
      breaks: 'Around ~100 req/s: app and DB compete for CPU/RAM on one box, there is no redundancy, and every location ping is an UPDATE on the hottest table.',
      cost: '≈ $100/month',
    },
  };
  D.s1 = {
    group: 'stage', title: 'Stage 1 — separate DB', short: '1 · 100 req/s', W: 1000, H: 520, prev: 's0',
    nodes: [
      N('rider', 100, 150, 'client', 'Rider app', 'polls status'),
      N('driver', 100, 390, 'client', 'Driver app', 'POST location every 4 s'),
      N('app', 400, 270, 'svc', 'App server (big VM)', 'API + matching · 16 vCPU'),
      N('pgb', 650, 270, 'proxy', 'PgBouncer', 'txn pooling · 40 conns'),
      N('pg', 900, 270, 'data', 'Postgres primary', 'own VM · PostGIS GiST index'),
      N('bak', 900, 450, 'store', 'Backups + WAL archive', 'S3 · point-in-time restore'),
      N('maps', 400, 450, 'ext', 'Maps API (vendor)', 'geocode · ETA'),
      N('psp', 650, 450, 'ext', 'Payment provider', 'Stripe / Braintree'),
    ],
    edges: [E('rider', 'app', 'sync', 'HTTPS'), E('driver', 'app', 'sync', 'HTTPS'), E('app', 'pgb', 'sync', 'pooled'), E('pgb', 'pg', 'sync', '40 conns'), E('pg', 'bak', 'repl', 'WAL ship'), E('app', 'maps', 'sync', 'ETA'), E('app', 'psp', 'sync', 'charge')],
    hot: { pg: 'hot rows + lock waits', app: 'SPOF' },
    order: ['rider', 'driver', 'app', 'pgb', 'pg', 'bak', 'maps', 'psp'],
    flows: [
      { name: 'Location ping', steps: [['driver', 'app', 'POST /location every 4 s'], ['app', 'pgb', 'borrow a pooled connection'], ['pgb', 'pg', 'UPDATE drivers … (GiST index can\'t use HOT updates → index churn)'], ['pg', 'bak', 'every change is WAL, archived continuously']] },
      { name: 'Request a ride', steps: [['rider', 'app', 'POST /rides'], ['app', 'pgb', 'transaction'], ['pgb', 'pg', 'KNN query on the GiST index: nearest idle drivers'], ['app', 'maps', 'ETA for candidates'], ['pgb', 'pg', 'SELECT … FOR UPDATE on the driver row, assign, commit — the lock pings now wait on']] },
    ],
    notes: {
      traffic: '~100 req/s · 1–2 cities · ~1–2K drivers',
      say: ['Move the DB to its own machine; scale the app vertically.', 'Add the indexes the queries need (PostGIS GiST on location, (status, city_id)) and kill N+1 queries.', 'Put PgBouncer in front: thousands of client connections → ~40 server connections.', 'Backups + WAL archiving from day one.'],
      numbers: ['2K drivers ÷ 4 s ⇒ ~500 pings/s, all UPDATEs', '1 DB VM: ~16 vCPU, 64 GB'],
      breaks: 'Around ~1K req/s: the drivers table churns (MVCC dead tuples, index bloat, autovacuum falls behind) and dispatch row locks make 1 ms writes wait 100 ms — the pool drains and unrelated endpoints fail. The single app server is a SPOF.',
      cost: '≈ $1–2K/month',
    },
  };
  D.s2 = {
    group: 'stage', title: 'Stage 2 — LB + stateless app + Redis GEO', short: '2 · 1K req/s', W: 1160, H: 590, prev: 's1',
    nodes: [
      N('rider', 90, 170, 'client', 'Rider app', 'polls status'),
      N('driver', 90, 430, 'client', 'Driver app', 'pings every 4 s'),
      N('lb', 290, 300, 'edge', 'L7 Load Balancer', 'TLS · least_conn · health', { w: 160 }),
      N('app', 540, 300, 'svc', 'App nodes ×3..N', 'stateless · autoscaled'),
      N('redisgeo', 800, 150, 'cache', 'Redis GEO', 'live locations · TTL 30 s'),
      N('pgb', 800, 300, 'proxy', 'PgBouncer', 'pooled'),
      N('pg', 1060, 300, 'data', 'Postgres primary', 'durable: trips · users · pay'),
      N('push', 300, 520, 'ext', 'APNs / FCM', 'offers to drivers'),
      N('maps', 530, 520, 'ext', 'Maps API (vendor)', 'ETA'),
      N('s3', 800, 520, 'store', 'Ping log → S3', 'batched history'),
      N('psp', 1060, 150, 'ext', 'Payment provider', 'charge'),
    ],
    edges: [E('rider', 'lb', 'sync', 'HTTPS'), E('driver', 'lb', 'sync', 'HTTPS'), E('lb', 'app', 'sync', 'round robin'), E('app', 'redisgeo', 'sync', 'GEOADD / GEOSEARCH'), E('app', 'pgb', 'sync'), E('pgb', 'pg', 'sync'), E('app', 's3', 'async', 'batched'), E('app', 'push', 'sync', 'offer'), E('push', 'driver', 'stream', 'notification', { lt: 0.65 }), E('app', 'maps', 'sync', 'ETA'), E('app', 'psp', 'sync', 'charge')],
    hot: { pg: 'reads + sync side-effects', redisgeo: 'one key per city' },
    order: ['rider', 'driver', 'lb', 'app', 'redisgeo', 'pgb', 'pg', 'push', 'maps', 's3', 'psp'],
    flows: [
      { name: 'Location ping', steps: [['driver', 'lb', 'POST /location'], ['lb', 'app', 'any node — no session affinity'], ['app', 'redisgeo', 'GEOADD drivers:sf lng lat id + SET seen:id EX 30'], ['app', 's3', 'append to an in-memory batch, flushed to S3 every few seconds']] },
      { name: 'Request a ride', steps: [['rider', 'lb', 'POST /rides'], ['lb', 'app', 'stateless node'], ['app', 'redisgeo', 'GEOSEARCH … BYRADIUS 3 km ASC COUNT 10'], ['app', 'maps', 'ETA for candidates'], ['app', 'pgb', 'transaction'], ['pgb', 'pg', 'INSERT trip, reserve driver with a conditional UPDATE'], ['app', 'push', 'send the offer'], ['push', 'driver', 'driver\'s phone wakes up with the offer']] },
    ],
    notes: {
      traffic: '~1K req/s · a few cities · ~5K drivers',
      say: ['Put an L7 load balancer in front of N stateless app nodes (auth in tokens, no in-memory sessions).', 'Move live locations out of Postgres into Redis GEO; liveness via key TTL.', 'Postgres keeps only durable state; raw pings are batched to S3 for history.', 'Offers reach drivers through mobile push.'],
      numbers: ['5K drivers ÷ 4 s ⇒ 1.25K pings/s → trivial for Redis (~100K ops/s)', '3–10 app nodes behind the LB'],
      breaks: 'Around ~10K req/s: one Postgres primary saturates on reads + writes; synchronous side-effects (receipts, emails, analytics) inflate latency; one deployable blocks every team; polling wastes most QPS.',
      cost: '≈ $10–20K/month',
    },
  };

  /* ------------------------------------------------------------------ */
  /* Stages 3, 4 and the interview HLD share one grid so diffs are visual */
  /* ------------------------------------------------------------------ */
  const G = { rider: [85, 210], driver: [85, 560], gw: [330, 210], ws: [330, 560], push: [330, 720], price: [610, 80], trip: [610, 210], disp: [610, 370], loc: [610, 560], ledger: [610, 720], eta: [890, 80], tripdb: [890, 210], geo: [890, 370], kafka: [890, 560], pay: [890, 720], idx: [1165, 80], cache: [1165, 210], surge: [1165, 370], lake: [1165, 560], psp: [1165, 720] };
  const at = (slot, id, kind, label, sub, o) => N(id, G[slot][0], G[slot][1], kind, label, sub, Object.assign(kind === 'client' ? { w: 150 } : {}, o || {}));
  const coreEdges = (db, geo) => [
    E('rider', 'gw', 'sync', 'HTTPS'),
    E('rider', 'ws', 'stream', 'WebSocket', { bi: true, lt: 0.3 }),
    E('driver', 'ws', 'stream', 'WebSocket', { bi: true }),
    E('driver', 'gw', 'sync', 'HTTPS trip actions', { lt: 0.3 }),
    E('gw', 'price', 'sync', 'quote'),
    E('gw', 'trip', 'sync', 'create / transition'),
    E('price', 'eta', 'sync', 'trip ETA'),
    E('price', 'cache', 'sync', 'surge multiplier'),
    E('eta', 'cache', 'sync', 'ETA cache', { lt: 0.3 }),
    E('trip', db, 'sync', 'CAS write + outbox'),
    E('trip', 'disp', 'sync', 'match / assign', { bi: true }),
    E('disp', geo, 'sync', 'nearby idle drivers'),
    E('disp', 'eta', 'sync', 'ETA matrix', { lt: 0.3 }),
    E('disp', 'ws', 'sync', 'offer / accept', { bi: true }),
    E('ws', 'loc', 'stream', 'pings / tracking', { bi: true }),
    E('loc', geo, 'sync', 'upsert'),
    E('loc', 'kafka', 'async', 'locations'),
    E(db, 'kafka', 'async', 'outbox relay', { bend: -230 }),
    E('kafka', 'pay', 'async', 'trip.completed'),
    E('pay', 'psp', 'sync', 'charge (idem key)'),
    E('ws', 'push', 'sync', 'if offline'),
    E('push', 'driver', 'stream', 'wake'),
  ];
  const rideFlow = (db, geo) => ({
    name: 'Request a ride',
    steps: [
      ['rider', 'gw', 'POST /v1/rides {quote_id} with Idempotency-Key (retries return the same trip)'],
      ['gw', 'price', 'validate the signed quote — the rider pays what they were shown'],
      ['gw', 'trip', 'create trip: REQUESTED → MATCHING'],
      ['trip', db, 'INSERT trip + outbox row in ONE transaction; return 202 to the rider'],
      ['trip', 'disp', 'match(trip) routed to the owner of the pickup cell'],
      ['disp', geo, 'k-ring search around the pickup cell: idle drivers, fresh within 30 s'],
      ['disp', 'eta', 'ETA matrix for the top-K candidates (cached per cell pair)'],
      ['disp', 'ws', 'reserve best driver atomically (CAS/lease), then send the offer'],
      ['ws', 'driver', 'offer over the socket — 10 s to accept'],
      ['driver', 'ws', 'ACCEPT'],
      ['ws', 'disp', 'accept reaches dispatch (checks the reservation is still ours)'],
      ['disp', 'trip', 'assign: UPDATE trip … WHERE version = v (loses cleanly if the rider cancelled)'],
      ['trip', db, 'commit DRIVER_ASSIGNED + outbox event'],
      ['ws', 'rider', 'push "driver assigned, 4 min away" to the rider\'s socket'],
    ],
  });
  const pingFlow = (geo) => ({
    name: 'Driver location ping',
    steps: [
      ['driver', 'ws', '{lat, lng, heading, seq, ts} every 4 s over the socket'],
      ['ws', 'loc', 'forward to location service'],
      ['loc', geo, 'drop if seq is old; upsert into the H3 cell bucket (TTL 30 s)'],
      ['loc', 'kafka', 'append to driver-locations (key = driver_id → per-driver order)'],
      ['loc', 'ws', 'driver is on a trip → forward smoothed position for the rider'],
      ['ws', 'rider', 'rider sees the car move'],
    ],
  });
  const payFlow = (db) => ({
    name: 'End trip & pay',
    steps: [
      ['driver', 'gw', 'POST /trips/{id}/end (idempotent)'],
      ['gw', 'trip', 'transition IN_PROGRESS → COMPLETED (CAS on version)'],
      ['trip', db, 'commit + outbox row "trip.completed"'],
      [db, 'kafka', 'outbox relay publishes the event (at-least-once)'],
      ['kafka', 'pay', 'payment consumer picks it up'],
      ['pay', 'psp', 'capture with idempotency key = trip_id (safe to retry)'],
    ],
  });

  D.s3 = {
    group: 'stage', title: 'Stage 3 — services, realtime, Kafka, replicas', short: '3 · 10K req/s', W: 1260, H: 760, prev: 's2',
    nodes: [
      at('rider', 'rider', 'client', 'Rider app', 'socket + HTTPS'),
      at('driver', 'driver', 'client', 'Driver app', 'socket: pings, offers'),
      at('gw', 'gw', 'edge', 'API Gateway', 'auth · rate limit · route'),
      at('ws', 'ws', 'stream', 'Realtime gateway', 'WebSocket · ~5 nodes'),
      at('push', 'push', 'ext', 'APNs / FCM', 'background wake-up'),
      at('price', 'price', 'svc', 'Pricing service', 'fare + signed quote'),
      at('trip', 'trip', 'svc', 'Trip service', 'state machine · CAS'),
      at('disp', 'disp', 'svc', 'Dispatch service', 'nearby → ETA → offer'),
      at('loc', 'loc', 'svc', 'Location service', 'validate · dedupe'),
      at('eta', 'eta', 'svc', 'ETA / routing', 'in-house road graph'),
      at('tripdb', 'pg', 'data', 'Postgres primary', 'trips · users (1 writer)'),
      at('idx', 'rep', 'data', 'Read replicas ×2', 'history · receipts'),
      at('geo', 'redisgeo', 'cache', 'Redis GEO cluster', 'key per city · TTL'),
      at('kafka', 'kafka', 'queue', 'Kafka', 'locations · trip-events'),
      at('cache', 'cache', 'cache', 'Redis cache', 'quotes · ETAs · surge'),
      at('surge', 'workers', 'svc', 'Async consumers', 'receipts · surge · analytics'),
      at('pay', 'pay', 'svc', 'Payment service', 'idempotent captures'),
      at('psp', 'psp', 'ext', 'Payment provider', 'external'),
    ],
    edges: coreEdges('pg', 'redisgeo').concat([E('pg', 'rep', 'repl', 'async', { lt: 0.3 }), E('kafka', 'workers', 'async', 'consume')]),
    hot: { pg: 'single write primary', redisgeo: 'hot city keys' },
    order: ['rider', 'driver', 'gw', 'ws', 'trip', 'pg', 'disp', 'redisgeo', 'loc', 'eta', 'price', 'cache', 'kafka', 'workers', 'pay', 'psp', 'rep', 'push'],
    flows: [rideFlow('pg', 'redisgeo'), pingFlow('redisgeo'), payFlow('pg')],
    notes: {
      traffic: '~10K req/s · tens of cities · ~50K drivers · ~500K sockets',
      say: ['Split the monolith by domain behind an API gateway: trip, dispatch, location, pricing, payments.', 'A realtime gateway (WebSocket) replaces polling; mobile push only for backgrounded apps.', 'Kafka takes every side-effect off the request path (receipts, analytics, surge, payments).', 'Read replicas for history; Redis caches quotes, ETAs and multipliers; trip writes stay on one primary with CAS.'],
      numbers: ['50K drivers ÷ 4 s ⇒ 12.5K pings/s', '~500K sockets ⇒ ~5 gateway nodes at 100K each', 'Primary at ~5K writes/s peak'],
      breaks: 'Around ~100K req/s: the single primary hits its write ceiling; one Redis key per city makes NYC a hot shard; replica lag breaks read-your-writes; one region is both the capacity ceiling and the blast radius.',
      cost: '≈ $100–300K/month',
    },
  };
  D.s4 = {
    group: 'stage', title: 'Stage 4 — sharding everything', short: '4 · 100K req/s', W: 1260, H: 760, prev: 's3',
    nodes: [
      at('rider', 'rider', 'client', 'Rider app', 'socket + HTTPS'),
      at('driver', 'driver', 'client', 'Driver app', 'socket: pings, offers'),
      at('gw', 'gw', 'edge', 'Edge LB + API Gateway', 'GeoDNS → region · ×N'),
      at('ws', 'ws', 'stream', 'Realtime gateway ×40', 'sticky by user · drained'),
      at('push', 'push', 'ext', 'APNs / FCM', 'background wake-up'),
      at('price', 'price', 'svc', 'Pricing service', 'fare + signed quote'),
      at('trip', 'trip', 'svc', 'Trip service ×150', 'state machine · CAS'),
      at('disp', 'disp', 'svc', 'Dispatch ×300', 'runs on pickup-cell owner'),
      at('loc', 'loc', 'svc', 'Location service ×200', 'forward to cell owner'),
      at('eta', 'eta', 'svc', 'ETA / routing cluster', 'CH graph + traffic'),
      at('tripdb', 'tripdb', 'data', 'Trips: 4,096 shards', '→ 64 MySQL primaries'),
      at('idx', 'idx', 'data', 'rider_trips index', 'sharded by rider_id'),
      at('geo', 'geo', 'cache', 'Supply index ring', 'H3 cells · SWIM gossip'),
      at('kafka', 'kafka', 'queue', 'Kafka (64+ partitions)', 'key = driver_id / trip_id'),
      at('cache', 'cache', 'cache', 'Redis cluster', 'quotes · ETAs · multipliers'),
      at('surge', 'surge', 'svc', 'Surge stream job', 'Flink: per cell per min'),
      at('lake', 'lake', 'analytics', 'Data lake / ML', 'HDFS · Hive · features'),
      at('pay', 'pay', 'svc', 'Payment service', 'idempotent captures'),
      at('ledger', 'ledger', 'data', 'Ledger DB', 'double-entry · strong'),
      at('psp', 'psp', 'ext', 'Payment provider', 'external'),
    ],
    edges: coreEdges('tripdb', 'geo').concat([E('tripdb', 'idx', 'async', 'index update', { lt: 0.3 }), E('kafka', 'surge', 'async', 'supply/demand'), E('surge', 'cache', 'async', 'multipliers'), E('kafka', 'lake', 'async', 'everything'), E('pay', 'ledger', 'sync', 'post entries')]),
    hot: { geo: 'hot cells: airports, NYE', gw: '1 region = blast radius' },
    order: ['rider', 'driver', 'gw', 'ws', 'trip', 'tripdb', 'idx', 'disp', 'geo', 'loc', 'eta', 'price', 'cache', 'kafka', 'surge', 'lake', 'pay', 'ledger', 'psp', 'push'],
    flows: [],
    notes: {
      traffic: '~100K req/s · hundreds of cities · ~500K drivers',
      say: ['Partition supply by geography: H3 cells on a consistent-hash ring; dispatch runs on the node that owns the pickup cell.', 'Shard trips by trip_id — 4,096 logical shards on 64 physical primaries — plus a rider_id-keyed index for history.', 'Kafka partitioned by driver_id/trip_id; a stream job computes surge per cell.', 'Split money out: a strongly-consistent double-entry ledger.'],
      numbers: ['500K drivers ÷ 4 s ⇒ 125K pings/s', '4,096 logical → 64 physical shards (move whole logical shards to rebalance)', '~200 location, ~300 dispatch instances (estimates)'],
      breaks: 'Around ~1M req/s: one region is a hard capacity ceiling and a single blast radius; reconnect storms after incidents dominate recovery; config pushes become global outages.',
      cost: '≈ $1–3M/month',
    },
  };
  D.s4.flows = [rideFlow('tripdb', 'geo'), pingFlow('geo'), payFlow('tripdb')];
  D.s4.flows[2].steps.push(['pay', 'ledger', 'post balanced entries: rider → Uber → driver']);

  /* ------------------------------------------------------------------ */
  /* Stage 5 — zoom out: regions and cells                               */
  /* ------------------------------------------------------------------ */
  D.s5 = {
    group: 'stage', title: 'Stage 5 — multi-region, cells', short: '5 · 1M req/s', W: 1260, H: 770, prev: 's4', zoomOut: true,
    groups: [
      { x: 40, y: 228, w: 390, h: 268, label: 'Region US-East · ~333K rps', color: '#60a5fa' },
      { x: 445, y: 228, w: 390, h: 268, label: 'Region US-West · ~333K rps', color: '#60a5fa' },
      { x: 850, y: 228, w: 390, h: 268, label: 'Region EU · ~333K rps', color: '#60a5fa' },
      { x: 40, y: 600, w: 1200, h: 150, label: 'Global plane (replicated / consensus)', color: '#a78bfa' },
    ],
    nodes: [
      N('phones', 470, 60, 'client', 'Phones (riders + drivers)', 'hold encrypted trip state', { w: 300 }),
      N('edgepop', 520, 165, 'edge', 'Edge PoPs (anycast / GeoDNS)', 'TLS · city → home region · shed by priority', { w: 400 }),
      N('ctrl', 1050, 165, 'svc', 'Control plane (global)', 'city→region map · flags · epochs', { w: 250 }),
      N('c1a', 140, 315, 'cell', 'Cell 1', 'NYC · full Stage-4 stack', { w: 160 }),
      N('c1b', 330, 315, 'cell', 'Cells 2..8', 'BOS · PHL · …', { w: 160 }),
      N('rd1', 235, 430, 'data', 'Regional stores', 'supply · active trips', { w: 200 }),
      N('c2a', 545, 315, 'cell', 'Cell 9', 'SF · full stack', { w: 160 }),
      N('c2b', 735, 315, 'cell', 'Cells 10..14', 'LA · SEA · …', { w: 160 }),
      N('rd2', 640, 430, 'data', 'Regional stores', 'supply · active trips', { w: 200 }),
      N('c3a', 950, 315, 'cell', 'Cell 15', 'London · full stack', { w: 160 }),
      N('c3b', 1140, 315, 'cell', 'Cells 16..22', 'Paris · Berlin · …', { w: 160 }),
      N('rd3', 1045, 430, 'data', 'Regional stores', 'supply · active trips', { w: 200 }),
      N('users', 250, 680, 'data', 'Users / auth', 'global · replicated everywhere', { w: 220 }),
      N('ledger', 630, 680, 'data', 'Ledger', 'global · consensus (strong)', { w: 220 }),
      N('kafkax', 1010, 680, 'queue', 'Kafka cross-region', 'uReplicator / MirrorMaker 2', { w: 230 }),
    ],
    edges: [
      E('phones', 'edgepop', 'stream', 'TLS / sockets', { bi: true }),
      E('ctrl', 'edgepop', 'async', 'routing map'),
      E('edgepop', 'c1a', 'sync', 'NYC → US-East', { lt: 0.25 }), E('edgepop', 'c2a', 'sync', 'SF → US-West', { lt: 0.25 }), E('edgepop', 'c3a', 'sync', 'LDN → EU', { lt: 0.25 }),
      E('c1a', 'rd1'), E('c1b', 'rd1'), E('c2a', 'rd2'), E('c2b', 'rd2'), E('c3a', 'rd3'), E('c3b', 'rd3'),
      E('rd1', 'kafkax', 'repl', 'async', { lt: 0.25 }), E('rd2', 'kafkax', 'repl', 'async'), E('rd3', 'kafkax', 'repl', 'async'),
      E('rd1', 'users', 'sync', 'auth (local replica)'), E('rd2', 'ledger', 'sync', 'charges'),
    ],
    hot: {},
    order: ['phones', 'edgepop', 'c1a', 'c1b', 'rd1', 'c2a', 'c2b', 'rd2', 'c3a', 'c3b', 'rd3', 'users', 'ledger', 'kafkax', 'ctrl'],
    flows: [
      { name: 'Normal request', steps: [['phones', 'edgepop', 'TLS terminates at the nearest PoP'], ['edgepop', 'c1a', 'NYC is homed in US-East, cell 1'], ['c1a', 'rd1', 'supply, dispatch and active trips are local to the region'], ['rd1', 'users', 'auth reads hit the local replica of the global user store'], ['rd1', 'kafkax', 'trip events replicate async to the backup region']] },
      { name: 'Region failover (US-East dies)', steps: [['ctrl', 'edgepop', 'health signals → control plane re-homes NYC to US-West (epoch++ fences the old owner)'], ['phones', 'edgepop', 'phones reconnect with full-jitter backoff (no thundering herd)'], ['edgepop', 'c2a', 'NYC traffic lands in a US-West cell; US-West goes 333K → 500K rps (sized N+1)'], ['c2a', 'rd2', 'supply index rebuilds from pings in ~4–10 s; in-flight trips restored from phone-held state + async replica'], ['rd2', 'kafkax', 'when US-East recovers: fail back city by city, not all at once']] },
    ],
    notes: {
      traffic: '~1M req/s global peak · ~2M drivers · 5M+ sockets',
      say: ['Zoom out: each cell below is the Stage-4 diagram. I draw the global picture, not every service again.', 'Edge PoPs terminate TLS near users and route each city to its home region.', '3+ active-active regions sized N+1: any region can die and the others absorb it (≤ ~60% utilised normally).', 'Data placement: users and ledger are global; supply and active trips are regional; analytics replicate async.', 'Phones hold encrypted trip state so a backup region can rebuild in-flight trips.'],
      numbers: ['3 regions × ~333K rps; on failover 2 × 500K rps', '~8 cells per region · ~40K rps per cell', 'Failover target: minutes for routing, seconds for supply rebuild'],
      breaks: 'The risks are now operational: global config pushes, retry/reconnect storms during failover, split brain on city ownership. Answers: staged rollouts per cell, full-jitter clients, priority load shedding, fencing epochs.',
      cost: '≈ $5–15M/month (estimate)',
    },
  };

  /* ------------------------------------------------------------------ */
  /* The interview answer: what you actually draw in 10 minutes          */
  /* ------------------------------------------------------------------ */
  D.hld = {
    group: 'hld', title: '⭐ Interview HLD — draw this', short: '⭐ Interview HLD', W: 1260, H: 760, prev: null,
    nodes: [
      at('rider', 'rider', 'client', 'Rider app', 'HTTPS + socket'),
      at('driver', 'driver', 'client', 'Driver app', 'socket: pings every 4 s'),
      at('gw', 'gw', 'edge', 'API Gateway / LB', 'auth · rate limit · route'),
      at('ws', 'ws', 'stream', 'Realtime gateway', 'WebSocket · push fan-out'),
      at('push', 'push', 'ext', 'APNs / FCM', 'wake backgrounded apps'),
      at('price', 'price', 'svc', 'Pricing / Quotes', 'fare × surge · signed'),
      at('trip', 'trip', 'svc', 'Trip service', 'state machine · CAS'),
      at('disp', 'disp', 'svc', 'Dispatch / Matching', 'batch per cell · reserve'),
      at('loc', 'loc', 'svc', 'Location service', 'validate · dedupe · fan-out'),
      at('eta', 'eta', 'svc', 'ETA / Routing', 'road graph + traffic'),
      at('tripdb', 'tripdb', 'data', 'Trips DB (sharded)', 'by trip_id · + outbox'),
      at('idx', 'idx', 'data', 'Rider trips index', 'by rider_id'),
      at('geo', 'geo', 'cache', 'Supply geo index', 'in-memory · H3 cells · ring'),
      at('kafka', 'kafka', 'queue', 'Kafka', 'locations · trip-events'),
      at('cache', 'cache', 'cache', 'Redis cache', 'quotes · ETAs · multipliers'),
      at('surge', 'surge', 'svc', 'Surge stream job', 'supply/demand per cell'),
      at('lake', 'lake', 'analytics', 'Data lake / ML', 'ETA, fraud, forecasting'),
      at('pay', 'pay', 'svc', 'Payment service', 'idempotency key = trip_id'),
      at('ledger', 'ledger', 'data', 'Ledger', 'double-entry'),
      at('psp', 'psp', 'ext', 'Payment provider', 'Stripe / Adyen'),
    ],
    edges: D.s4.edges,
    hot: {},
    order: ['rider', 'driver', 'gw', 'ws', 'trip', 'tripdb', 'disp', 'geo', 'loc', 'eta', 'price', 'cache', 'kafka', 'surge', 'pay', 'psp', 'ledger', 'lake', 'idx', 'push'],
    flows: D.s4.flows,
    notes: {
      traffic: 'Design target: ~20M trips/day · ~1M drivers online at peak · ~250K pings/s · ~5M sockets',
      say: ['<b>Left → right:</b> clients · edge · services · data. <b>Top → bottom:</b> request path, then the realtime/location path, then async.', 'Draw the <b>two entry points</b> first (API gateway for request/response, realtime gateway for sockets) — it shows you separated the two traffic shapes.', 'Then the core triangle: <b>Trip ↔ Dispatch ↔ Geo index</b>, fed by <b>Location</b>. Say the invariant: a driver is offered to one rider at a time.', 'Then the async spine: <b>Kafka</b> → surge, payments, lake. Then money: <b>idempotent payments + ledger</b>.', 'Label arrows with protocol and semantics (sync / async / stream) and write 3–4 numbers on the board.'],
      numbers: ['250K location writes/s (1M drivers ÷ 4 s)', '~700 trip requests/s peak · ~7K quotes/s', '~5M concurrent sockets ⇒ ~50 gateway nodes', 'Trip store ~40 GB/day before indexes'],
      breaks: 'Expect the deep dive to land on one of: geo index sharding & hot cells, matching correctness (no double dispatch), the location firehose, or region failover with in-flight trips. Each has its own diagram below.',
      cost: '',
    },
  };

  /* ------------------------------------------------------------------ */
  /* Deep-dive diagrams (what you draw when the interviewer zooms in)    */
  /* ------------------------------------------------------------------ */
  D.dloc = {
    group: 'deep', title: 'Deep dive — location ingestion', short: '📍 Location pipeline', W: 1180, H: 580,
    nodes: [
      N('rider', 90, 80, 'client', 'Rider app', 'watches the car'),
      N('ws', 500, 80, 'stream', 'Realtime gateway', 'socket to rider'),
      N('driver', 90, 300, 'client', 'Driver app', 'GPS fix every 4 s'),
      N('lbw', 290, 300, 'edge', 'L4 LB', 'TCP / QUIC', { w: 120 }),
      N('ingest', 500, 300, 'svc', 'Location ingest ×N', 'auth · validate · dedupe(seq)'),
      N('kafka', 750, 300, 'queue', 'Kafka: driver-locations', 'key = driver_id', { w: 190 }),
      N('supply', 1010, 110, 'cache', 'Supply index', 'cell owners · TTL 30 s'),
      N('track', 1010, 250, 'svc', 'Trip tracking', 'map-match · smooth'),
      N('surge', 1010, 390, 'svc', 'Surge aggregator', 'counts per H3 cell'),
      N('hist', 1010, 520, 'data', 'History store', 'Cassandra / HDFS'),
    ],
    edges: [
      E('driver', 'lbw', 'stream', 'pings'), E('lbw', 'ingest', 'stream'), E('ingest', 'supply', 'sync', 'fast path → cell owner'),
      E('ingest', 'kafka', 'async', 'produce acks=1'), E('kafka', 'supply', 'async', 'warm-up replay', { bend: -40 }), E('kafka', 'track', 'async'), E('kafka', 'surge', 'async'), E('kafka', 'hist', 'async', 'batch'),
      E('track', 'ws', 'stream', 'position for rider'), E('ws', 'rider', 'stream', 'car moves'),
    ],
    hot: { supply: 'hot cells' },
    order: ['driver', 'lbw', 'ingest', 'supply', 'kafka', 'track', 'ws', 'rider', 'surge', 'hist'],
    flows: [
      { name: 'Ping (fast path)', steps: [['driver', 'lbw', '{driver_id, seq, lat, lng, speed, ts} — ~100 B protobuf'], ['lbw', 'ingest', 'stateless node: verify token, reject impossible speed / teleport'], ['ingest', 'supply', 'forward to the owner of the driver\'s H3 cell; drop if seq ≤ last seq'], ['ingest', 'kafka', 'append (key = driver_id keeps per-driver order)']] },
      { name: 'Rider tracking', steps: [['kafka', 'track', 'consumer for on-trip drivers only'], ['track', 'ws', 'snap to road, smooth (Kalman), send'], ['ws', 'rider', 'client interpolates between points']] },
      { name: 'Supply node restart', steps: [['kafka', 'supply', 'new owner replays the last ~30 s of the partition to warm up'], ['ingest', 'supply', 'live pings fill the rest within one ping interval (~4 s)']] },
    ],
    notes: {
      traffic: '~250K pings/s at peak · ~25 MB/s · ~20B pings/day',
      say: ['Two paths: a <b>fast path</b> straight to the in-memory index (freshness), and a <b>durable path</b> through Kafka for everything else.', 'Idempotency by (driver_id, seq): duplicates and out-of-order points are dropped, not applied.', 'Adaptive rate: idle drivers ping less; on-trip drivers ping more.', 'Never write pings to the transactional DB.'],
      numbers: ['1M drivers ÷ 4 s = 250K/s', '~100 B/ping ⇒ ~25 MB/s, ~2 TB/day raw', '~100 ingest instances at ~2.5K pings/s each'],
      breaks: 'Gotchas: reconnect storms replay stale pings; hot cells (airport queues); clock skew on phones (use server receive time for freshness, device time for ordering).',
      cost: '',
    },
  };
  D.ddisp = {
    group: 'deep', title: 'Deep dive — matching & dispatch', short: '🎯 Dispatch', W: 1180, H: 520,
    nodes: [
      N('rider', 90, 220, 'client', 'Rider app', 'request'),
      N('trip', 320, 220, 'svc', 'Trip service', 'state = MATCHING'),
      N('disp', 570, 220, 'svc', 'Dispatch (cell owner)', 'batch window ~2 s'),
      N('supply', 570, 430, 'cache', 'Supply index', 'k-ring candidates'),
      N('eta', 830, 430, 'svc', 'ETA service', 'N×M matrix · cached'),
      N('solver', 830, 220, 'svc', 'Matcher', 'min-cost assignment'),
      N('lock', 830, 70, 'cache', 'Driver reservation', 'CAS version / lease 15 s'),
      N('ws', 1080, 220, 'stream', 'Realtime gateway', 'offer to driver'),
      N('driver', 1080, 430, 'client', 'Driver app', '10 s to accept'),
    ],
    edges: [
      E('rider', 'trip', 'sync', 'POST /rides'), E('trip', 'disp', 'sync', 'match / assign', { bi: true }), E('disp', 'supply', 'sync', 'candidates'), E('disp', 'eta', 'sync', 'ETA matrix'),
      E('disp', 'solver', 'sync', 'cost matrix'), E('solver', 'lock', 'sync', 'reserve (CAS)'), E('solver', 'ws', 'sync', 'offer'), E('ws', 'driver', 'stream', 'offer / accept', { bi: true }), E('ws', 'disp', 'sync', 'accept / decline / timeout', { bend: 160 }),
    ],
    hot: {},
    order: ['rider', 'trip', 'disp', 'supply', 'eta', 'solver', 'lock', 'ws', 'driver'],
    flows: [
      { name: 'Batched match', steps: [['rider', 'trip', 'request → trip MATCHING'], ['trip', 'disp', 'enqueue into the pickup cell\'s 2 s batch window'], ['disp', 'supply', 'idle drivers in k-ring(pickup, k=2), fresh < 30 s'], ['disp', 'eta', 'ETA matrix: requests × candidates (cached per cell pair)'], ['disp', 'solver', 'cost = ETA + penalties; solve the assignment for the whole batch'], ['solver', 'lock', 'reserve each chosen driver: CAS state IDLE→OFFERED (fails if someone else got there)'], ['solver', 'ws', 'send offers'], ['ws', 'driver', 'driver sees the offer'], ['driver', 'ws', 'ACCEPT'], ['ws', 'disp', 'accept carries the reservation token (fencing)'], ['disp', 'trip', 'assign: CAS on trip version → DRIVER_ASSIGNED']] },
      { name: 'Decline / timeout', steps: [['ws', 'driver', 'offer'], ['ws', 'disp', 'timeout after 10 s (or DECLINE)'], ['solver', 'lock', 'release the reservation (or let the lease expire)'], ['disp', 'supply', 'next batch: exclude this driver for this request'], ['disp', 'solver', 're-solve with the remaining candidates']] },
    ],
    notes: {
      traffic: '~700 requests/s peak · thousands of active cells · K ≈ 10–20 candidates',
      say: ['Invariant first: <b>a driver is offered to at most one request at a time</b>, and a trip has at most one driver.', 'Batch per cell for 1–2 s and solve an assignment — greedy nearest-driver is locally optimal and globally bad.', 'Reservation via CAS on driver state or a lease; the accept carries a fencing token so a late accept after the lease expired is rejected.', 'Timeouts are just commands validated by the state machine.'],
      numbers: ['Batch window 1–2 s (latency ↔ quality trade-off)', 'Solve < 50 ms per batch; greedy fallback at deadline', 'Offer timeout 10 s; lease 15 s'],
      breaks: 'Gotchas: cross-cell pickups near boundaries (query neighbouring cells, owner coordinates); solver blow-up at NYE (cap batch size); ETA service as the latency bottleneck (deadline + fallback).',
      cost: '',
    },
  };
  D.dtrip = {
    group: 'deep', title: 'Deep dive — trip state & payments', short: '💳 Trips & payments', W: 1180, H: 600,
    nodes: [
      N('driver', 90, 110, 'client', 'Driver app', 'END TRIP'),
      N('gw', 320, 110, 'edge', 'API Gateway', 'Idempotency-Key'),
      N('trip', 560, 110, 'svc', 'Trip service', 'transition + CAS'),
      N('tripdb', 800, 110, 'data', 'Trips DB shard', 'trip row + outbox (1 txn)'),
      N('relay', 1050, 110, 'svc', 'Outbox relay / CDC', 'tail binlog'),
      N('recon', 320, 490, 'svc', 'Reconciliation', 'ledger vs PSP files'),
      N('pay', 800, 300, 'svc', 'Payment service', 'idem key = trip_id'),
      N('kafka', 1050, 300, 'queue', 'Kafka: trip-events', 'key = trip_id'),
      N('psp', 560, 490, 'ext', 'Payment provider', 'capture'),
      N('ledger', 800, 490, 'data', 'Ledger', 'double-entry · append-only'),
      N('notif', 1050, 490, 'svc', 'Receipts / notifications', 'dedupe by event id', { w: 190 }),
    ],
    edges: [
      E('driver', 'gw', 'sync', 'POST /end'), E('gw', 'trip', 'sync'), E('trip', 'tripdb', 'sync', 'CAS on version'), E('tripdb', 'relay', 'async', 'binlog'), E('relay', 'kafka', 'async', 'publish'),
      E('kafka', 'pay', 'async', 'consume'), E('kafka', 'notif', 'async', 'trip.completed'), E('pay', 'psp', 'sync', 'capture (idem key)'), E('pay', 'ledger', 'sync', 'post entries'), E('recon', 'psp', 'sync', 'PSP reports'), E('recon', 'ledger', 'sync', 'compare', { bend: 90 }),
    ],
    hot: { ledger: 'hot account → sub-accounts' },
    order: ['driver', 'gw', 'trip', 'tripdb', 'relay', 'kafka', 'pay', 'psp', 'ledger', 'notif', 'recon'],
    flows: [
      { name: 'End trip → charge', steps: [['driver', 'gw', 'POST /trips/42/end, Idempotency-Key: k1'], ['gw', 'trip', 'retries with k1 return the stored response'], ['trip', 'tripdb', 'BEGIN; UPDATE trips SET state=COMPLETED, version=8 WHERE id=42 AND version=7; INSERT outbox(trip.completed); COMMIT'], ['tripdb', 'relay', 'relay tails the outbox / binlog'], ['relay', 'kafka', 'publish (at-least-once)'], ['kafka', 'pay', 'consume; dedupe by event id'], ['pay', 'psp', 'capture with idempotency key = trip_id'], ['pay', 'ledger', 'post: debit rider, credit driver payable, credit Uber revenue (sums to 0)'], ['kafka', 'notif', 'receipt email/push']] },
      { name: 'PSP timeout (unknown outcome)', steps: [['pay', 'psp', 'capture… times out after 10 s — did it charge?'], ['pay', 'psp', 'retry with the SAME key → PSP returns the original result, no double charge'], ['recon', 'psp', 'anything still unknown is settled by reconciliation against PSP reports'], ['recon', 'ledger', 'post correcting entries; never edit old ones']] },
    ],
    notes: {
      traffic: '~700 trip completions/s peak',
      say: ['Trip state machine with optimistic concurrency (version column) — concurrent cancel/accept resolve deterministically.', 'Transactional outbox: the state change and its event commit together; no dual writes.', 'Every consumer is idempotent; payments use trip_id as the PSP idempotency key.', 'Money lives in a double-entry, append-only ledger; reconciliation catches what idempotency did not.'],
      numbers: ['Outbox publish lag < 1 s', 'Ledger entries per trip: 3–6', 'Hot account split into 32+ sub-accounts'],
      breaks: 'Gotchas: dual-write (DB + Kafka separately) loses events on crash; retries without the same key double-charge; consumers that are not idempotent double-send receipts.',
      cost: '',
    },
  };
  D.drt = {
    group: 'deep', title: 'Deep dive — realtime push gateway', short: '📡 Realtime', W: 1180, H: 560,
    nodes: [
      N('rider', 90, 150, 'client', 'Rider app', 'socket'),
      N('driver', 90, 400, 'client', 'Driver app', 'socket'),
      N('l4', 300, 275, 'edge', 'L4 LB / anycast', 'TCP passthrough'),
      N('g1', 540, 150, 'stream', 'Gateway node A', '~100K+ sockets'),
      N('g2', 540, 400, 'stream', 'Gateway node B', '~100K+ sockets'),
      N('reg', 800, 275, 'cache', 'Session registry', 'user → node · TTL'),
      N('router', 1050, 275, 'svc', 'Push router', 'lookup + forward'),
      N('pubs', 1050, 90, 'svc', 'Dispatch / Trip / Tracking', 'publish(user, msg)', { w: 200 }),
      N('push', 1050, 460, 'ext', 'APNs / FCM', 'no socket → push'),
    ],
    edges: [
      E('rider', 'l4', 'stream', '', { bi: true }), E('driver', 'l4', 'stream', '', { bi: true }), E('l4', 'g1', 'stream'), E('l4', 'g2', 'stream'),
      E('g1', 'reg', 'sync', 'register'), E('g2', 'reg', 'sync', 'register'), E('pubs', 'router', 'sync', 'send(user, msg)'), E('router', 'reg', 'sync', 'where is user?'),
      E('router', 'g1', 'sync', 'forward', { bend: 50 }), E('router', 'g2', 'sync', 'forward', { bend: -50 }), E('router', 'push', 'async', 'fallback'),
    ],
    hot: {},
    order: ['rider', 'driver', 'l4', 'g1', 'g2', 'reg', 'router', 'pubs', 'push'],
    flows: [
      { name: 'Deliver an offer', steps: [['driver', 'l4', 'driver holds a socket'], ['l4', 'g2', 'socket lands on gateway B'], ['g2', 'reg', 'register driver_77 → node B (TTL heartbeat)'], ['pubs', 'router', 'dispatch: send(driver_77, offer)'], ['router', 'reg', 'lookup → node B'], ['router', 'g2', 'forward to node B'], ['g2', 'l4', 'write to the socket'], ['l4', 'driver', 'offer arrives in ~100 ms']] },
      { name: 'Node A dies → reconnect storm', steps: [['g1', 'reg', 'entries for node A expire (TTL)'], ['rider', 'l4', '100K phones reconnect — with full jitter over ~30 s, not all at once'], ['l4', 'g2', 'new sockets land on healthy nodes (handshake rate capped)'], ['router', 'push', 'meanwhile, messages fall back to push; clients re-sync state on reconnect']] },
    ],
    notes: {
      traffic: '~5M concurrent sockets · ~100K+ messages/s',
      say: ['Separate connection-holding (gateways) from routing (registry + router) so business services never know about sockets.', 'Messages are best-effort; correctness comes from clients re-syncing state on reconnect.', 'Deploys drain nodes over minutes; clients reconnect with full jitter; servers cap handshakes/s.'],
      numbers: ['~20–50 KB memory per connection', '5M sockets ÷ 100K ⇒ ~50 nodes (+ N+1 headroom)', 'TLS handshake cost dominates reconnect storms'],
      breaks: 'Gotchas: thundering-herd reconnects after a deploy or LB failover; stale registry entries; message ordering across reconnects (use per-user sequence numbers).',
      cost: '',
    },
  };
  D.dsurge = {
    group: 'deep', title: 'Deep dive — surge pricing', short: '⚡ Surge', W: 1180, H: 560,
    nodes: [
      N('driver', 90, 130, 'client', 'Driver pings', 'supply signal'),
      N('rider', 90, 400, 'client', 'Rider app', 'opens app · asks quote'),
      N('kafkaL', 330, 130, 'queue', 'Kafka: locations', '~250K/s'),
      N('kafkaD', 330, 400, 'queue', 'Kafka: demand', 'opens · quotes · requests'),
      N('flink', 580, 265, 'svc', 'Stream job (Flink)', 'per H3 cell · 1-min window'),
      N('smooth', 830, 265, 'svc', 'Multiplier model', 'smooth · cap · forecast'),
      N('mstore', 1070, 265, 'cache', 'Multiplier store', 'Redis · versioned per cell'),
      N('price', 830, 450, 'svc', 'Pricing service', 'fare × multiplier'),
    ],
    edges: [
      E('driver', 'kafkaL', 'async'), E('rider', 'kafkaD', 'async', 'demand events'), E('kafkaL', 'flink', 'async', 'supply'), E('kafkaD', 'flink', 'async', 'demand'),
      E('flink', 'smooth', 'async', 'ratio per cell'), E('smooth', 'mstore', 'async', 'write'), E('price', 'mstore', 'sync', 'read multiplier'), E('rider', 'price', 'sync', 'quote ↔ signed quote', { bi: true, bend: 110 }),
    ],
    hot: { mstore: 'stale → fall back to 1.0×' },
    order: ['driver', 'rider', 'kafkaL', 'kafkaD', 'flink', 'smooth', 'mstore', 'price'],
    flows: [
      { name: 'Compute & apply surge', steps: [['driver', 'kafkaL', 'pings tell us supply per cell'], ['rider', 'kafkaD', 'app opens and quote requests tell us demand'], ['kafkaL', 'flink', 'tumbling 1-min windows keyed by H3 cell'], ['kafkaD', 'flink', 'join supply and demand per cell'], ['flink', 'smooth', 'ratio → multiplier; smooth across neighbour cells and time'], ['smooth', 'mstore', 'write multiplier with a version'], ['rider', 'price', 'quote request'], ['price', 'mstore', 'read multiplier for the pickup cell'], ['price', 'rider', 'signed quote: fare, multiplier, expires in 2–5 min']] },
    ],
    notes: {
      traffic: '~7K quotes/s · tens of thousands of active cells · updates every ~1 min',
      say: ['Surge is a stream-processing problem: supply and demand per cell per window.', 'Smoothing (spatial + temporal) and caps prevent flicker and boundary arbitrage.', 'The quote is signed and time-limited — the rider pays what they saw even if surge changes.'],
      numbers: ['1-min windows, H3 res ~8 (~0.7 km²)', 'Quote TTL 2–5 min'],
      breaks: 'Gotchas: feedback loops (drivers chase surge), late events (watermarks), store outage (last-known or 1.0×), regulatory caps per city.',
      cost: '',
    },
  };

  const CELL = { what: 'A cell: a complete, independent copy of the Stage-4 stack (gateways, trip, dispatch, supply index, Kafka, shards) serving a set of cities.', why: 'Limits blast radius — a bad deploy or overload hits one cell, not the planet — and makes capacity a unit you can add.', num: '~40K rps per cell; ~8 cells per region.', fail: 'Cell outage → its cities are re-homed by the control plane to another cell/region.', say: 'Each cell is the whole Stage-4 diagram for a set of cities.' };
  const RSTORE = { what: 'Regional data: supply index, active trips, trip shards for the cities homed in this region.', why: 'Hot-path data stays close to users and inside one failure domain.', num: 'Replicated async to a backup region (RPO of seconds).', fail: 'Region loss → supply rebuilds from pings in seconds; in-flight trips are restored from phone-held state + replica.', say: 'Hot-path data is regional; it replicates async to the backup region.' };
  Object.assign(INFO, { phones: { what: 'Rider and driver apps; they keep an encrypted copy of in-flight trip state.', why: 'If a region dies, the phone can rehydrate the trip in the backup region.', num: '~5M+ concurrent sockets globally.', fail: 'Mass reconnect after failover → full-jitter backoff.', say: 'Phones carry encrypted trip state so a backup region can resume in-flight trips.' },
    c1a: CELL, c1b: CELL, c2a: CELL, c2b: CELL, c3a: CELL, c3b: CELL, rd1: RSTORE, rd2: RSTORE, rd3: RSTORE });

  const STAGES = ['s0', 's1', 's2', 's3', 's4', 's5'];
  const DEEP = ['dloc', 'ddisp', 'dtrip', 'drt', 'dsurge'];
  const ALL = ['hld'].concat(STAGES, DEEP);

  /* ------------------------------------------------------------------ */
  /* SVG engine                                                          */
  /* ------------------------------------------------------------------ */
  const KC = { client: '#cbd5e1', edge: '#a78bfa', proxy: '#a78bfa', svc: '#60a5fa', data: '#f97316', store: '#fb923c', cache: '#f43f5e', queue: '#eab308', stream: '#22d3ee', analytics: '#10b981', ext: '#94a3b8', cell: '#60a5fa' };
  const KLBL = { client: 'Client', edge: 'Edge / LB / gateway', proxy: 'Proxy / pooler', svc: 'Stateless service', data: 'Database (source of truth)', store: 'Object storage', cache: 'In-memory store / cache', queue: 'Log / queue', stream: 'Realtime / sockets', analytics: 'Analytics', ext: 'External vendor', cell: 'Cell (= a Stage-4 stack)' };
  const EC = { sync: '#94a3b8', async: '#eab308', stream: '#22d3ee', repl: '#f97316' };
  const EDASH = { sync: '', async: '7 5', stream: '', repl: '2 4' };
  const EW = { sync: 1.6, async: 1.6, stream: 2.6, repl: 1.8 };
  const ELBL = { sync: 'sync request (RPC / HTTP / SQL)', async: 'async (via log / queue)', stream: 'stream / long-lived socket', repl: 'replication' };
  const xe = (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const f1 = (v) => Math.round(v * 10) / 10;
  let UID = 0;

  function nmap(d) { if (!d._nm) { d._nm = {}; d.nodes.forEach((n) => { d._nm[n.id] = n; }); } return d._nm; }
  function hit(n, tx, ty) {
    const dx = tx - n.x, dy = ty - n.y;
    if (!dx && !dy) return [n.x, n.y];
    const hw = n.w / 2 + 4, hh = n.h / 2 + 4;
    const s = Math.min(dx ? hw / Math.abs(dx) : Infinity, dy ? hh / Math.abs(dy) : Infinity);
    return [n.x + dx * s, n.y + dy * s];
  }
  function geom(a, b, bend) {
    if (bend) {
      const mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2, dx = b.x - a.x, dy = b.y - a.y, L = Math.hypot(dx, dy) || 1;
      const cx = mx + (-dy / L) * bend, cy = my + (dx / L) * bend;
      const p = hit(a, cx, cy), q = hit(b, cx, cy);
      const pt = (t) => { const u = 1 - t; return [u * u * p[0] + 2 * u * t * cx + t * t * q[0], u * u * p[1] + 2 * u * t * cy + t * t * q[1]]; };
      return { p, q, pt, d: `M${f1(p[0])},${f1(p[1])} Q${f1(cx)},${f1(cy)} ${f1(q[0])},${f1(q[1])}` };
    }
    const p = hit(a, b.x, b.y), q = hit(b, a.x, a.y);
    const pt = (t) => [p[0] + (q[0] - p[0]) * t, p[1] + (q[1] - p[1]) * t];
    return { p, q, pt, d: `M${f1(p[0])},${f1(p[1])} L${f1(q[0])},${f1(q[1])}` };
  }
  function geo(d) {
    if (!d._geo) { const m = nmap(d); d._geo = d.edges.map((e) => (m[e.f] && m[e.t] ? geom(m[e.f], m[e.t], e.bend) : null)); }
    return d._geo;
  }
  // Find the edge a flow step travels on (either direction). Returns {i, rev} or null.
  function findEdge(d, f, t) {
    for (let i = 0; i < d.edges.length; i++) { const e = d.edges[i]; if (e.f === f && e.t === t) return { i, rev: false }; }
    for (let i = 0; i < d.edges.length; i++) { const e = d.edges[i]; if (e.f === t && e.t === f) return { i, rev: true }; }
    return null;
  }
  function stepPath(d, f, t) {
    const fe = findEdge(d, f, t);
    if (fe) { const g = geo(d)[fe.i]; return { i: fe.i, pt: fe.rev ? (x) => g.pt(1 - x) : g.pt }; }
    const m = nmap(d); if (!m[f] || !m[t]) return null;
    const g = geom(m[f], m[t], 0); return { i: -1, pt: g.pt, d: g.d };
  }

  // Diff vs previous stage: {nodes:{id:'new'|'chg'}, edges:{idx:true}, added[], removed[], changed[]}
  function diffOf(d) {
    const out = { nodes: {}, edges: {}, added: [], removed: [], changed: [], edgesAdded: 0 };
    const p = d.prev && D[d.prev];
    if (!p || d.zoomOut) return out;
    const pm = nmap(p), m = nmap(d);
    d.nodes.forEach((n) => {
      const o = pm[n.id];
      if (!o) { out.nodes[n.id] = 'new'; out.added.push(n); }
      else if (o.label !== n.label) { out.nodes[n.id] = 'chg'; out.changed.push([o, n]); }
    });
    p.nodes.forEach((o) => { if (!m[o.id]) out.removed.push(o); });
    const pk = {}; p.edges.forEach((e) => { pk[e.f + '>' + e.t] = 1; pk[e.t + '>' + e.f] = 1; });
    d.edges.forEach((e, i) => { if (!pk[e.f + '>' + e.t]) { out.edges[i] = true; out.edgesAdded++; } });
    return out;
  }

  function lblLayout(e, g) {
    const c = g.pt(e.lt || 0.5), Wd = (x) => x.length * 5.7 + 10;
    let lines = [e.label];
    if (!e.bend) {
      const dx = Math.abs(g.q[0] - g.p[0]), dy = Math.abs(g.q[1] - g.p[1]);
      if (dx > dy && Wd(e.label) > Math.hypot(dx, dy) - 6 && e.label.indexOf(' ') > 0) {
        let best = -1;
        for (let i = 0; i < e.label.length; i++) if (e.label[i] === ' ' && (best < 0 || Math.abs(i - e.label.length / 2) < Math.abs(best - e.label.length / 2))) best = i;
        lines = [e.label.slice(0, best), e.label.slice(best + 1)];
      }
    }
    const w = Math.max.apply(null, lines.map(Wd)), h = lines.length * 13 + 3;
    return { c, lines, w, h, r: [c[0] - w / 2, c[1] - h / 2, c[0] + w / 2, c[1] + h / 2] };
  }
  function fitText(text, maxW, base, k) { const need = String(text).length * base * k; return need > maxW ? Math.max(8, f1(base * maxW / need)) : base; }
  function pill(x, y, text, bg, fg, anchor) {
    const w = String(text).length * 6.1 + 14, x0 = anchor === 'end' ? x - w : x;
    return `<rect x="${f1(x0)}" y="${f1(y - 9)}" width="${f1(w)}" height="17" rx="8.5" fill="${bg}"/><text x="${f1(x0 + w / 2)}" y="${f1(y + 3.5)}" text-anchor="middle" font-size="10" font-weight="700" fill="${fg}">${xe(text)}</text>`;
  }

  /*
   * o: { diff, labels, revealed:Set|null, current:id, sel:id, active:edgeIdx, ghost:{d}, recall:{num:{id:n}, filled:{id:label}, checked, pick}, thumb }
   */
  function renderSVG(d, o) {
    o = o || {};
    const u = 'h' + (++UID), m = nmap(d), G = geo(d), df = o.diff ? diffOf(d) : { nodes: {}, edges: {} };
    const shown = (id) => !o.revealed || o.revealed.has(id);
    let s = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${d.W} ${d.H}" width="100%" font-family="Inter, system-ui, -apple-system, Segoe UI, sans-serif" class="hsvg">`;
    s += '<defs>';
    Object.keys(EC).concat(['hl']).forEach((k) => {
      s += `<marker id="${u}-${k}" viewBox="0 0 10 10" refX="9" refY="5" markerUnits="userSpaceOnUse" markerWidth="${k === 'stream' ? 12 : 10}" markerHeight="${k === 'stream' ? 12 : 10}" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" fill="${k === 'hl' ? '#ffffff' : EC[k]}"/></marker>`;
    });
    s += '</defs>';
    s += `<rect width="${d.W}" height="${d.H}" fill="#0b1020"/>`;
    (d.groups || []).forEach((g) => {
      s += `<rect x="${g.x}" y="${g.y}" width="${g.w}" height="${g.h}" rx="14" fill="${g.color}" fill-opacity=".05" stroke="${g.color}" stroke-opacity=".55" stroke-dasharray="6 5"/>`;
      if (!o.thumb) s += `<text x="${g.x + 12}" y="${g.y + 18}" font-size="12" font-weight="700" fill="${g.color}">${xe(g.label)}</text>`;
    });
    // edges
    d.edges.forEach((e, i) => {
      const g = G[i]; if (!g || !shown(e.f) || !shown(e.t)) return;
      const act = o.active === i, col = act ? '#ffffff' : EC[e.kind], w = act ? 3.4 : EW[e.kind];
      const mk = `url(#${u}-${act ? 'hl' : e.kind})`;
      s += `<g class="he" data-i="${i}">`;
      if (df.edges[i]) s += `<path d="${g.d}" fill="none" stroke="#22c55e" stroke-opacity=".35" stroke-width="9" stroke-linecap="round"/>`;
      s += `<path d="${g.d}" fill="none" stroke="${col}" stroke-width="${w}"${EDASH[e.kind] && !act ? ` stroke-dasharray="${EDASH[e.kind]}"` : ''} marker-end="${mk}"${e.bi ? ` marker-start="${mk}"` : ''}${act ? '' : ' stroke-opacity=".9"'}/>`;
      if (o.labels && e.label && !o.thumb) {
        const L = lblLayout(e, g);
        s += `<rect x="${f1(L.r[0])}" y="${f1(L.r[1])}" width="${f1(L.w)}" height="${L.h}" rx="4" fill="#0b1020" fill-opacity=".92" stroke="${col}" stroke-opacity=".35"/>`;
        L.lines.forEach((ln, j) => { s += `<text x="${f1(L.c[0])}" y="${f1(L.r[1] + 12 + j * 13)}" text-anchor="middle" font-size="10.5" fill="${act ? '#fff' : '#cbd5e1'}">${xe(ln)}</text>`; });
      }
      s += '</g>';
    });
    if (o.ghost) s += `<path d="${o.ghost}" fill="none" stroke="#ffffff" stroke-width="2.4" stroke-dasharray="4 4" marker-end="url(#${u}-hl)"/>`;
    // nodes
    d.nodes.forEach((n) => {
      if (!shown(n.id)) return;
      const col = KC[n.kind] || '#60a5fa', x0 = n.x - n.w / 2, y0 = n.y - n.h / 2;
      const rc = o.recall, num = rc && rc.num[n.id];
      const isCur = o.current === n.id, isSel = o.sel === n.id;
      s += `<g class="hn" data-id="${n.id}" style="cursor:pointer">`;
      if (isCur) s += `<rect x="${x0 - 6}" y="${y0 - 6}" width="${n.w + 12}" height="${n.h + 12}" rx="12" fill="none" stroke="${col}" stroke-opacity=".45" stroke-width="6"/>`;
      if (rc) {
        const fill = rc.filled[n.id];
        let st = '#475569';
        if (rc.checked && fill) st = fill === n.label ? '#22c55e' : '#ef4444';
        else if (rc.checked) st = '#ef4444';
        if (rc.pick === n.id) st = '#ffffff';
        s += `<rect x="${x0}" y="${y0}" width="${n.w}" height="${n.h}" rx="9" fill="#111a2e" stroke="${st}" stroke-width="${rc.pick === n.id ? 3 : 2}" stroke-dasharray="${fill ? '' : '5 4'}"/>`;
        s += `<circle cx="${x0 + 14}" cy="${y0 + 14}" r="10" fill="#22304d"/><text x="${x0 + 14}" y="${y0 + 18}" text-anchor="middle" font-size="11" font-weight="700" fill="#e2e8f0">${num}</text>`;
        if (fill) s += `<text x="${n.x + 8}" y="${n.y + 5}" text-anchor="middle" font-size="${fitText(fill, n.w - 36, 12.5, 0.56)}" font-weight="700" fill="#e2e8f0">${xe(fill)}</text>`;
        if (rc.checked && fill !== n.label) s += `<text x="${n.x}" y="${y0 + n.h + 14}" text-anchor="middle" font-size="10" fill="#22c55e">${xe(n.label)}</text>`;
        s += '</g>';
        return;
      }
      s += `<rect x="${x0}" y="${y0}" width="${n.w}" height="${n.h}" rx="9" fill="${col}" fill-opacity=".13" stroke="${isSel ? '#ffffff' : col}" stroke-width="${isSel ? 2.6 : 1.6}"${n.kind === 'ext' ? ' stroke-dasharray="5 4"' : ''}/>`;
      if (n.kind === 'cell') s += `<rect x="${x0 + 4}" y="${y0 + 4}" width="${n.w - 8}" height="${n.h - 8}" rx="6" fill="none" stroke="${col}" stroke-opacity=".4"/>`;
      if (n.kind === 'data' || n.kind === 'store') s += `<path d="M${x0 + 8},${y0 + 7} q${n.w / 2 - 8},8 ${n.w - 16},0" fill="none" stroke="${col}" stroke-opacity=".5"/>`;
      const ly = n.sub && !o.thumb ? n.y - 3 : n.y + 5;
      s += `<text x="${n.x}" y="${ly}" text-anchor="middle" font-size="${fitText(n.label, n.w - 14, 13, 0.58)}" font-weight="700" fill="#f1f5f9">${xe(n.label)}</text>`;
      if (n.sub && !o.thumb) s += `<text x="${n.x}" y="${n.y + 14}" text-anchor="middle" font-size="${fitText(n.sub, n.w - 12, 10.5, 0.55)}" fill="#94a3b8">${xe(n.sub)}</text>`;
      if (!o.thumb) {
        const st = df.nodes[n.id];
        if (st) s += pill(x0 - 4, y0 - 2, st === 'new' ? 'NEW' : 'CHANGED', st === 'new' ? '#16a34a' : '#ca8a04', '#fff');
        if (d.hot && d.hot[n.id]) s += pill(x0 + n.w + 4, y0 - 2, '🔥 ' + d.hot[n.id], '#b91c1c', '#fff', 'end');
      }
      s += '</g>';
    });
    s += `<circle class="hdot" r="7" cx="-20" cy="-20" fill="#ffffff" stroke="#60a5fa" stroke-width="3"/>`;
    s += '</svg>';
    return s;
  }

  function legendHTML() {
    const ks = ['client', 'edge', 'svc', 'data', 'cache', 'queue', 'stream', 'analytics', 'ext', 'cell'];
    let h = '<div class="hl-legend">';
    ks.forEach((k) => { h += `<span><i style="border-color:${KC[k]};background:${KC[k]}22${k === 'ext' ? ';border-style:dashed' : ''}"></i>${KLBL[k]}</span>`; });
    Object.keys(EC).forEach((k) => {
      h += `<span><svg width="34" height="10"><line x1="1" y1="5" x2="33" y2="5" stroke="${EC[k]}" stroke-width="${EW[k]}"${EDASH[k] ? ` stroke-dasharray="${EDASH[k]}"` : ''}/></svg>${ELBL[k]}</span>`;
    });
    h += '<span><b class="hl-b" style="background:#16a34a">NEW</b> added at this stage</span><span><b class="hl-b" style="background:#ca8a04">CHANGED</b> same box, new role</span><span><b class="hl-b" style="background:#b91c1c">🔥</b> what breaks next</span>';
    return h + '</div>';
  }

  /* ------------------------------------------------------------------ */
  /* Page sections                                                       */
  /* ------------------------------------------------------------------ */
  const STYLE = `<style>
  .m-hld .hsvg{display:block;border-radius:10px}
  .m-hld .hx-pick{display:flex;flex-wrap:wrap;gap:14px;margin:6px 0 10px}
  .m-hld .hx-grp{display:flex;flex-wrap:wrap;gap:6px;align-items:center}
  .m-hld .hx-grp>span{font-size:11px;text-transform:uppercase;letter-spacing:.06em;color:var(--muted);margin-right:2px}
  .m-hld .hx-b{background:#111a2e;border:1px solid var(--border);color:var(--text);border-radius:8px;padding:5px 10px;font-size:12.5px;cursor:pointer}
  .m-hld .hx-b:hover{border-color:var(--accent)}
  .m-hld .hx-b.on{background:var(--accent);color:#0b1020;border-color:var(--accent);font-weight:700}
  .m-hld .hx-bar{display:flex;flex-wrap:wrap;gap:14px;align-items:center;font-size:13px;color:var(--muted);margin-bottom:8px}
  .m-hld .hx-main{display:grid;grid-template-columns:minmax(0,1fr) 320px;gap:12px;align-items:start}
  @media (max-width:1100px){.m-hld .hx-main{grid-template-columns:1fr}}
  .m-hld .hx-title{font-weight:700;margin:0 0 6px;font-size:15px}
  .m-hld .hx-title small{color:var(--muted);font-weight:400;margin-left:8px}
  .m-hld .hx-side{background:var(--panel);border:1px solid var(--border);border-radius:10px;padding:12px 14px;font-size:13px;max-height:760px;overflow:auto}
  .m-hld .hx-side h4{margin:10px 0 4px;font-size:12px;text-transform:uppercase;letter-spacing:.05em;color:var(--accent)}
  .m-hld .hx-side h4:first-child{margin-top:0}
  .m-hld .hx-side ul{margin:0;padding-left:18px}
  .m-hld .hx-side li{margin:3px 0}
  .m-hld .hx-side .say{border-left:3px solid var(--good);padding:6px 10px;background:#22c55e14;border-radius:4px;font-style:italic}
  .m-hld .hx-modes{margin-top:12px;background:var(--panel);border:1px solid var(--border);border-radius:10px;padding:12px}
  .m-hld .hx-row{display:flex;flex-wrap:wrap;gap:8px;align-items:center}
  .m-hld .hx-narr{margin:10px 0 0;padding-left:22px;font-size:13px}
  .m-hld .hx-narr li{margin:3px 0;color:var(--muted)}
  .m-hld .hx-narr li.cur{color:var(--text);font-weight:600}
  .m-hld .hx-narr li.done{color:#cbd5e1}
  .m-hld .hx-narr li b{color:var(--accent)}
  .m-hld .hx-drawsay{margin-top:10px;font-size:14px;min-height:44px}
  .m-hld .hx-diff{margin-top:12px;font-size:13px}
  .m-hld .hx-diff .add{color:var(--good)} .m-hld .hx-diff .rem{color:var(--bad);text-decoration:line-through} .m-hld .hx-diff .chg{color:var(--warn)}
  .m-hld .hl-legend{display:flex;flex-wrap:wrap;gap:6px 14px;font-size:11.5px;color:var(--muted);margin-top:8px}
  .m-hld .hl-legend span{display:inline-flex;align-items:center;gap:6px}
  .m-hld .hl-legend i{display:inline-block;width:16px;height:11px;border:1.6px solid;border-radius:3px}
  .m-hld .hl-b{color:#fff;border-radius:8px;padding:0 6px;font-size:10px}
  .m-hld .hx-thumbs{display:grid;grid-template-columns:repeat(auto-fill,minmax(260px,1fr));gap:10px}
  .m-hld .hx-thumb{background:var(--panel);border:1px solid var(--border);border-radius:10px;padding:8px;cursor:pointer}
  .m-hld .hx-thumb:hover{border-color:var(--accent)}
  .m-hld .hx-thumb div{font-size:12.5px;font-weight:700;margin-bottom:6px}
  .m-hld .hx-thumb small{display:block;color:var(--muted);font-weight:400;margin-top:6px;font-size:11.5px;line-height:1.35}
  .m-hld .rc-chips{display:flex;flex-wrap:wrap;gap:6px;margin:10px 0}
  .m-hld .rc-chip{background:#111a2e;border:1px dashed #475569;color:var(--text);border-radius:14px;padding:4px 10px;font-size:12.5px;cursor:pointer}
  .m-hld .rc-chip.used{opacity:.35}
  .m-hld .rc-chip.sel{border-style:solid;border-color:var(--accent);background:#60a5fa22}
  .m-hld .rc-score{font-weight:700;margin-left:8px}
  .m-hld kbd{background:#1e293b;border:1px solid var(--border);border-radius:4px;padding:0 5px;font-size:11px}
  </style>`;

  function sIntro() {
    return `
    <h2>Why the diagram is half of the interview</h2>
    <p>In a system design round the board is the shared artefact. The interviewer grades what is <i>on the board</i>: are the two traffic shapes (request/response vs. the location firehose and sockets) visibly separated? Is the source of truth obvious? Do arrows say <b>sync vs async</b>? Can you point at the box that breaks at 10× and say why?</p>
    <p>This module gives you one consistent visual language for <b>every scaling stage</b> (0 → 5), the <b>⭐ final interview HLD</b>, and the <b>five deep-dive zoom-ins</b> interviewers usually pick. Same grid positions across stages 3 → 4 → HLD, so the “diff” between stages is literally what you add to the board.</p>
    ${c.callout('key', 'How to use this module', 'Open the explorer, pick a stage, turn on <b>Highlight what changed</b>, then press <b>✏️ Draw it</b> and say each line out loud. When you can draw the ⭐ HLD from memory in under 10 minutes, do the blank-whiteboard drill at the bottom.')}
    <h2>The drawing protocol (what to draw, in what order)</h2>
    ${c.steps([
      { title: '1 · Frame (30 s)', html: 'Write 3–4 numbers in a corner: <b>~20M trips/day</b>, <b>~1M drivers online at peak</b>, <b>~250K location pings/s</b>, <b>~5M sockets</b>. Every later box is justified by one of them.' },
      { title: '2 · Clients and two entry points (1 min)', html: 'Rider + driver on the left. An <b>API gateway</b> for request/response and a <b>realtime gateway</b> for sockets. Saying “two traffic shapes, two front doors” is a staff-level signal.' },
      { title: '3 · The core triangle (3 min)', html: '<b>Trip service ↔ Dispatch ↔ Supply geo index</b>, fed by the <b>Location service</b>. Put the trip store next to Trip. State the invariant: one driver ↔ one trip, enforced with CAS.' },
      { title: '4 · The async spine (2 min)', html: '<b>Kafka</b> in the middle-right: locations and trip events flow into surge, payments and the lake. Draw these arrows <b>dashed</b> — they are not in the request path.' },
      { title: '5 · Money (1 min)', html: 'Payment service with an <b>idempotency key</b>, the PSP, and a double-entry <b>ledger</b>. One sentence on reconciliation.' },
      { title: '6 · Annotate & point at the next bottleneck (1 min)', html: 'Label 3–4 arrows with protocol/semantics, circle the hot spot (hot H3 cell, reconnect storm, region failure) and say: “this is where I would like to deep-dive.”' },
    ])}
    <h2>Stage-by-stage cheat sheet</h2>
    <p>Generated from the same diagrams as the explorer below — click any row's stage in the explorer to see it drawn.</p>
    ${c.table(['Stage', 'Traffic', 'Boxes you add', 'What breaks next', 'Cost'], STAGES.map((k) => {
      const d = D[k], df = diffOf(d);
      const adds = d.zoomOut ? 'Zoom out: edge PoPs, 3 regions × cells, global control plane, global users + ledger' : (df.added.length ? df.added.map((n) => n.label).join(', ') : '—');
      return [`<b>${xe(d.title)}</b>`, xe(d.notes.traffic), xe(adds), d.notes.breaks, xe(d.notes.cost || '')];
    }))}`;
  }

  function sDialogue() {
    return `<h2>Mock: drawing the HLD out loud</h2>
    ${c.dialogue([
      { who: 'i', text: 'Design Uber. You have the whiteboard.' },
      { who: 'c', text: 'Before boxes, three numbers so the drawing is grounded: ~20M trips/day, which is ~700 requests/s at peak; ~1M drivers online sending a GPS fix every 4 s, so ~250K writes/s; and ~5M open sockets. The location number is 300× the trip number — that asymmetry drives the whole design.' },
      { who: 'good', text: 'Numbers first, and the candidate immediately extracts the insight (location ≫ trips) instead of just reciting them.' },
      { who: 'c', text: '<i>(draws rider, driver, API gateway, realtime gateway)</i> Two front doors: request/response through the API gateway; long-lived sockets through a realtime gateway that also pushes offers and car positions.' },
      { who: 'c', text: '<i>(draws Trip, Dispatch, Supply geo index, Location)</i> Location pings never touch a database: they update an in-memory index partitioned by H3 cell. Dispatch runs on the owner of the pickup cell, batches requests for ~2 s and solves an assignment. Trip owns the state machine; assignment is a compare-and-set on the trip version and a reservation on the driver.' },
      { who: 'bad', text: '“Drivers send their location to the API, we store it in Postgres, and when a rider requests a ride we query the nearest drivers.” — fine at Stage 1, but at 250K writes/s it melts, and it doesn\'t mention double dispatch at all.' },
      { who: 'c', text: '<i>(draws Kafka, dashed arrows to Surge, Payments, Lake)</i> Everything that isn\'t on the request path hangs off a log. Trip events come out through a transactional outbox, so a trip can\'t complete without its event being published.' },
      { who: 'c', text: '<i>(draws Payment, PSP, Ledger)</i> Payment uses trip_id as the idempotency key and writes balanced ledger entries; reconciliation against the PSP catches anything else.' },
      { who: 'i', text: 'What breaks first if traffic grows 10×?' },
      { who: 'c', text: '<i>(circles the geo index)</i> Hot cells — an airport at 6 pm concentrates load on one partition. I\'d split hot cells to finer resolution and replicate reads. After that, it\'s the blast radius of a single region — that\'s when I\'d go to cells and multiple active regions. Shall I deep-dive on either?' },
      { who: 'good', text: 'The candidate drives: they point at the next bottleneck on their own diagram and offer the deep dive. That\'s what “staff” sounds like.' },
      { who: 'note', text: 'Total: ~8 minutes, 20 boxes, every arrow labelled sync/async/stream. Don\'t draw 40 microservices; draw the ones whose failure modes you can discuss.' },
    ], '“Design Uber” — the first 10 minutes')}`;
  }

  function sMistakes() {
    return `<h2>Mistakes that cost the round</h2>
    ${c.table(['Mistake', 'Why it hurts', 'Do this instead'], [
      ['A microservice zoo (30+ boxes)', 'You can\'t defend 30 boxes; the interviewer picks the one you know least.', '~20 boxes. Merge anything you won\'t discuss into one box (“Rider profile & auth”).'],
      ['Every arrow is the same', 'Sync vs async is where availability and consistency live. Unlabelled arrows hide the design.', 'Solid = sync, dashed = async through a log, thick = socket/stream. Label the important ones.'],
      ['Location pings go to the DB', 'Shows you didn\'t do the math (250K writes/s of ephemeral data).', 'Pings → in-memory geo index (fast path) + Kafka (durable path).'],
      ['One “Redis” box doing everything', 'Geo index, cache, locks, multipliers have different durability, sharding and failure modes.', 'Name each role; they may share technology but not a box.'],
      ['No source of truth', 'Interviewer can\'t tell what happens on a crash.', 'Mark the trip store and ledger as the truth; everything else is rebuildable.'],
      ['Jumping to multi-region in minute 2', 'Complexity without justification.', 'Draw the single-region HLD, then zoom out to cells/regions when asked about 10× or failure.'],
      ['Static diagram', 'You never say what breaks.', 'End with a circled hot spot and offer a deep dive.'],
    ])}`;
  }

  function sExplorer() {
    const btn = (k) => `<button class="hx-b" data-d="${k}">${xe(D[k].short)}</button>`;
    return c.lab('Diagram explorer — every stage, the final HLD and the deep dives',
      'Pick a diagram. <b>Click any box</b> for what it does, its numbers, how it fails and the one sentence to say. Play a request flow to watch it travel the arrows, or press <b>✏️ Draw it</b> to rehearse the drawing order.',
      `<div class="hx">
        <div class="hx-pick">
          <div class="hx-grp"><span>Interview</span>${btn('hld')}</div>
          <div class="hx-grp"><span>Scaling stages</span>${STAGES.map(btn).join('')}</div>
          <div class="hx-grp"><span>Deep dives</span>${DEEP.map(btn).join('')}</div>
        </div>
        <div class="hx-bar">
          <label><input type="checkbox" id="hx-diff" checked> Highlight what changed vs. previous stage</label>
          <label><input type="checkbox" id="hx-lbl" checked> Arrow labels</label>
          <button class="btn btn-xs btn-ghost" id="hx-dl">⬇ Download SVG</button>
          <span>Keys: <kbd>←</kbd>/<kbd>→</kbd> previous / next diagram</span>
        </div>
        <div class="hx-main">
          <div><div class="hx-title" id="hx-title"></div><div id="hx-svg"></div>${legendHTML()}</div>
          <aside class="hx-side" id="hx-side"></aside>
        </div>
        <div class="hx-modes">
          <div class="hx-row">
            <b>▶ Request flow</b>
            <select id="hx-flow"></select>
            <button class="btn btn-sm" id="hx-play">▶ Play</button>
            <button class="btn btn-sm btn-ghost" id="hx-step">Step ⏭</button>
            <button class="btn btn-sm btn-ghost" id="hx-reset">Reset</button>
            <label>Speed <input type="range" id="hx-speed" min="0.4" max="3" step="0.2" value="1"></label>
            <span style="flex:1"></span>
            <b>✏️ Draw it</b>
            <button class="btn btn-sm" id="hx-dstart">Start</button>
            <button class="btn btn-sm btn-ghost" id="hx-dprev">◀ Prev</button>
            <button class="btn btn-sm btn-ghost" id="hx-dnext">Next ▶</button>
            <button class="btn btn-sm btn-ghost" id="hx-dall">Show all</button>
          </div>
          <div class="hx-drawsay" id="hx-dsay"></div>
          <ol class="hx-narr" id="hx-narr"></ol>
        </div>
        <div class="hx-diff" id="hx-diffl"></div>
      </div>`);
  }

  function sThumbs() {
    return `<h2>All six stages side by side</h2>
    <p>The evolution at a glance. Click a stage to load it into the explorer above.</p>
    <div class="hx-thumbs">${STAGES.concat(['hld']).map((k) => `<div class="hx-thumb" data-d="${k}"><div>${xe(D[k].title)}</div>${renderSVG(D[k], { thumb: true })}<small>${xe(D[k].notes.traffic)}</small></div>`).join('')}</div>`;
  }

  function sRecall() {
    return c.lab('Blank-whiteboard recall drill',
      'The boxes and arrows are drawn, the labels are gone. Click a numbered box, then click the label that belongs there (or click a label first, then a box). <b>Check</b> grades you; aim for 100% on the ⭐ HLD before your interview.',
      `<div class="hx-row">
        <label>Diagram <select id="rc-pick">${ALL.map((k) => `<option value="${k}">${xe(D[k].short)}</option>`).join('')}</select></label>
        <button class="btn btn-sm" id="rc-check">Check</button>
        <button class="btn btn-sm btn-ghost" id="rc-reveal">Reveal</button>
        <button class="btn btn-sm btn-ghost" id="rc-new">Shuffle / restart</button>
        <span class="rc-score" id="rc-score"></span>
      </div>
      <div class="rc-chips" id="rc-chips"></div>
      <div id="rc-svg"></div>`);
  }

  function sScenarios() {
    return `<h2>Diagram failure scenarios</h2>
    ${c.scenario({
      title: '“What happens at 10×?” — and the diagram has no seams',
      severity: 'high',
      context: 'You drew one “Backend” box talking to one “DB”. The interviewer asks how it scales 10×.',
      symptoms: ['You start erasing and redrawing', 'Your answer is “add more servers” without saying which', 'The interviewer takes over the board'],
      rootCause: 'The boxes don\'t follow the axes along which load grows (requests vs. pings vs. sockets vs. money), so there\'s nowhere to point.',
      impact: 'You lose the “drives the conversation” signal — the core staff-level bar.',
      solutions: [
        { name: 'Draw along scaling axes', how: 'Separate boxes for things that scale differently: trip requests (~700/s), pings (~250K/s), sockets (~5M), money (strong consistency). Then 10× is a per-box answer: shard the geo index by cell, add gateway nodes, shard trips by trip_id.', pros: ['Every follow-up has a home on the board'], cons: ['A few more boxes'], when: 'Always.' },
        { name: 'Pre-mark the hot spots', how: 'Circle in red what breaks next (as in the stage diagrams here). It invites the deep dive you\'re ready for.', pros: ['You choose the battlefield'], cons: [], when: 'Last minute of the HLD.' },
      ],
      takeaway: 'Boxes should be the units you\'d scale, shard or fail independently.',
    })}
    ${c.scenario({
      title: 'Unlabelled arrows hide a double charge',
      severity: 'medium',
      context: 'Trip → Payment is drawn as a plain arrow. The interviewer asks: “trip service crashes right after charging — what happens?”',
      symptoms: ['You can\'t say whether the charge is retried', 'You invent a distributed transaction on the spot'],
      rootCause: 'The diagram never said whether the call is sync or async, or what makes it idempotent.',
      impact: 'Correctness questions — the ones staff candidates must ace — become guesswork.',
      solutions: [
        { name: 'Outbox + idempotent consumer', how: 'Draw Trip → Trips DB (+ outbox) → Kafka - - → Payment, dashed. Write “idem key = trip_id” on the Payment box. Now the answer is visible: the event is redelivered and the PSP dedupes.', pros: ['Answer is on the board'], cons: [], when: 'Any money or state-changing side effect.' },
      ],
      takeaway: 'Arrow style is a design decision: solid = caller waits, dashed = through a log, retried, idempotent.',
    })}`;
  }

  function sQuiz() {
    return c.quiz([
      { q: 'At Stage 0 → 1, what is the first thing you add, and why?', options: ['Kafka, for decoupling', 'A separate DB host + connection pooling + the right indexes', 'Multi-region', 'A cache in front of everything'], answer: 1, explain: 'At ~100 req/s the problem is one box doing everything and missing indexes; isolate the DB, pool connections, add GiST/compound indexes. Kafka and regions are later answers.' },
      { q: 'Which box first moves location pings out of the relational database?', options: ['CDN', 'An in-memory geo index (Redis GEO, later a partitioned H3 index)', 'Data lake', 'Read replicas'], answer: 1, explain: 'Pings are ephemeral and write-heavy; an in-memory geo index with TTL serves nearest-driver queries. Replicas don\'t help write load.' },
      { q: 'Why draw two front doors (API gateway + realtime gateway)?', options: ['Security theatre', 'They scale on different axes: request rate vs. concurrent connections', 'To use two vendors', 'Because REST is deprecated'], answer: 1, explain: 'Request/response scales with QPS; sockets scale with concurrent connections and handshake rate. Separate fleets, separate failure modes.' },
      { q: 'In the HLD, Trip → Kafka → Payment is drawn dashed. What does that communicate?', options: ['The call is optional', 'Async through a durable log: retried, idempotent consumer, not on the rider\'s latency path', 'It uses UDP', 'It is a replication link'], answer: 1, explain: 'Dashed = async via a log. It implies at-least-once delivery, so the consumer must be idempotent (trip_id as the key).' },
      { q: 'Stage 5 shows cells instead of services. Why zoom out?', options: ['Services were removed', 'Each cell is the Stage-4 stack; at global scale the questions are placement, routing and blast radius', 'To save whiteboard space only', 'Cells replace Kafka'], answer: 1, explain: 'At 1M req/s the interesting decisions are which data is global vs regional, how cities are homed, and how failover works.' },
      { q: 'Which data is global and strongly consistent in the Stage-5 diagram?', options: ['Driver locations', 'Supply index', 'The ledger (and user identity, replicated)', 'Surge multipliers'], answer: 2, explain: 'Money needs strong consistency; locations and supply are regional and rebuildable within seconds.' },
      { q: 'In the dispatch deep dive, what prevents a late ACCEPT from double-assigning a driver after the lease expired?', options: ['A bigger batch window', 'A fencing token / version carried in the accept and checked with CAS', 'Retries', 'Sticky sessions'], answer: 1, explain: 'The reservation carries a version; the assignment is a CAS that fails if the version moved on.' },
      { q: 'You have 10 minutes for the HLD. What should you NOT do?', options: ['Write 3–4 numbers first', 'Label sync vs async arrows', 'Draw 35 microservices including “Promo service” and “Referral service”', 'Circle the next bottleneck'], answer: 2, explain: 'Draw the boxes whose failure modes you can discuss; collapse the rest.' },
    ]);
  }

  function sTakeaways() {
    return c.takeaways([
      'Same positions, growing diagram: each stage adds a few boxes for one reason — know the reason and the number behind it.',
      'Two traffic shapes, two front doors: API gateway for request/response, realtime gateway for sockets.',
      'Core triangle: Trip ↔ Dispatch ↔ Supply geo index, fed by Location. Pings never touch the transactional DB.',
      'Arrow style is design: solid sync, dashed async via a log, thick stream. Label the important ones.',
      'Money: outbox → Kafka → idempotent payment → double-entry ledger → reconciliation.',
      'At 1M req/s zoom out: cells, active-active regions sized N+1, global vs regional data placement, fencing epochs.',
      'Finish every diagram by circling what breaks next and offering the deep dive.',
    ]);
  }

  /* ------------------------------------------------------------------ */
  /* Wiring                                                              */
  /* ------------------------------------------------------------------ */
  function infoFor(d, id) {
    const n = nmap(d)[id], i = INFO[id] || {};
    return { n, what: i.what || n.sub, why: i.why, num: i.num, fail: i.fail, say: i.say || i.what || n.sub };
  }

  function wireExplorer(root, ctx) {
    const $ = (s) => root.querySelector(s);
    const st = { k: 'hld', sel: null, active: null, ghost: null, reveal: null, cur: null, di: -1, si: -1, playing: false, t: 0, last: 0, pt: null };
    const opts = () => ({ diff: $('#hx-diff').checked, labels: $('#hx-lbl').checked, revealed: st.reveal, current: st.cur, sel: st.sel, active: st.active, ghost: st.ghost });
    const draw = () => { $('#hx-svg').innerHTML = renderSVG(D[st.k], opts()); placeDot(); };
    const flow = () => { const d = D[st.k]; return d.flows[+$('#hx-flow').value || 0] || d.flows[0]; };

    function side() {
      const d = D[st.k], el = $('#hx-side');
      if (st.sel && nmap(d)[st.sel]) {
        const x = infoFor(d, st.sel);
        el.innerHTML = `<h4>${xe(x.n.label)}</h4><p style="margin:0;color:var(--muted)">${xe(x.n.sub)}</p>
          <h4>What it is</h4><p>${x.what || ''}</p>${x.why ? `<h4>Why it's here</h4><p>${x.why}</p>` : ''}${x.num ? `<h4>Numbers</h4><p>${x.num}</p>` : ''}${x.fail ? `<h4>How it fails</h4><p>${x.fail}</p>` : ''}
          ${x.say ? `<h4>Say it in one line</h4><div class="say">“${x.say}”</div>` : ''}${d.hot && d.hot[st.sel] ? `<h4>🔥 Hot spot</h4><p>${xe(d.hot[st.sel])}</p>` : ''}
          <p><button class="btn btn-xs btn-ghost" id="hx-back">← stage notes</button></p>`;
        return;
      }
      const nt = d.notes;
      el.innerHTML = `<h4>Traffic</h4><p>${xe(nt.traffic)}</p><h4>Say while drawing</h4><ul>${nt.say.map((x) => `<li>${x}</li>`).join('')}</ul>
        <h4>Numbers to write on the board</h4><ul>${nt.numbers.map((x) => `<li>${x}</li>`).join('')}</ul>
        <h4>${d.group === 'deep' ? 'Gotchas' : 'What breaks next'}</h4><p>${nt.breaks}</p>${nt.cost ? `<h4>Cost</h4><p>${xe(nt.cost)}</p>` : ''}
        <p style="color:var(--muted);font-size:12px">Tip: click any box for details.</p>`;
    }

    function diffList() {
      const d = D[st.k], el = $('#hx-diffl');
      if (d.group === 'hld') { el.innerHTML = c.callout('tip', 'This is the board you leave behind', 'Same grid as Stage 4 with logical names. Draw it in the order of <b>✏️ Draw it</b>; it takes 8–10 minutes. Then deep-dive with the diagrams on the right of the picker.'); return; }
      if (d.group === 'deep') { el.innerHTML = c.callout('info', 'Deep-dive board', 'When the interviewer zooms in, erase a corner and draw this. Lead with the invariant, then the flow, then the failure case (use the flow selector).'); return; }
      if (d.zoomOut) { el.innerHTML = c.callout('info', 'What changed from Stage 4', 'Zoomed out: every <b>cell</b> is a full Stage-4 stack. New: edge PoPs with city→region routing, 3 active-active regions sized N+1, a global control plane (routing map, flags, fencing epochs), and an explicit split of data into <b>global</b> (users, ledger) vs <b>regional</b> (supply, active trips).'); return; }
      const df = diffOf(d);
      if (!d.prev) { el.innerHTML = c.callout('info', 'Starting point', 'Everything on one machine. Each later stage adds a few boxes for one reason.'); return; }
      const parts = [];
      if (df.added.length) parts.push(`<div class="add">+ Added: ${df.added.map((n) => xe(n.label)).join(' · ')}</div>`);
      if (df.changed.length) parts.push(`<div class="chg">~ Changed: ${df.changed.map((p) => `${xe(p[0].label)} → <b>${xe(p[1].label)}</b> <span style="color:var(--muted)">(${xe(p[1].sub)})</span>`).join(' · ')}</div>`);
      if (df.removed.length) parts.push(`<div>− Removed: <span class="rem">${df.removed.map((n) => xe(n.label)).join('</span> · <span class="rem">')}</span></div>`);
      parts.push(`<div style="color:var(--muted)">+ ${df.edgesAdded} new arrows (green halo)</div>`);
      el.innerHTML = `<b>What changed from ${xe(D[d.prev].title)}:</b>${parts.join('')}`;
    }

    function narr() {
      const d = D[st.k], m = nmap(d), f = flow();
      $('#hx-narr').innerHTML = (f ? f.steps : []).map((s, i) => `<li class="${i === st.si ? 'cur' : i < st.si ? 'done' : ''}"><b>${xe((m[s[0]] || {}).label || s[0])} → ${xe((m[s[1]] || {}).label || s[1])}</b>: ${xe(s[2])}</li>`).join('');
    }
    function placeDot() {
      const dot = $('#hx-svg .hdot'); if (!dot) return;
      if (!st.pt) { dot.setAttribute('cx', -20); dot.setAttribute('cy', -20); return; }
      const p = st.pt(Math.min(1, st.t)); dot.setAttribute('cx', f1(p[0])); dot.setAttribute('cy', f1(p[1]));
    }
    function stepTo(i) {
      const f = flow(); if (!f || i < 0 || i >= f.steps.length) return false;
      const p = stepPath(D[st.k], f.steps[i][0], f.steps[i][1]);
      st.si = i; st.t = 0;
      st.active = p && p.i >= 0 ? p.i : null; st.ghost = p && p.i < 0 ? p.d : null; st.pt = p ? p.pt : null;
      st.reveal = null; st.cur = null;
      draw(); narr();
      return true;
    }
    function resetFlow() { st.playing = false; st.si = -1; st.active = null; st.ghost = null; st.pt = null; $('#hx-play').textContent = '▶ Play'; draw(); narr(); }

    function load(k) {
      if (!D[k]) return;
      st.k = k; st.sel = null; st.reveal = null; st.cur = null; st.di = -1;
      root.querySelectorAll('.hx-b').forEach((b) => b.classList.toggle('on', b.dataset.d === k));
      const d = D[k];
      $('#hx-title').innerHTML = `${xe(d.title)}<small>${xe(d.notes.traffic)}</small>`;
      $('#hx-flow').innerHTML = d.flows.map((f, i) => `<option value="${i}">${xe(f.name)}</option>`).join('');
      $('#hx-dsay').innerHTML = '';
      resetFlow(); side(); diffList();
    }

    // --- events
    root.querySelectorAll('.hx-b').forEach((b) => b.addEventListener('click', () => load(b.dataset.d)));
    root.querySelectorAll('.hx-thumb').forEach((t) => t.addEventListener('click', () => {
      load(t.dataset.d);
      const ex = $('.hx'); if (ex && ex.scrollIntoView) ex.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }));
    $('#hx-diff').addEventListener('change', draw);
    $('#hx-lbl').addEventListener('change', draw);
    $('#hx-svg').addEventListener('click', (ev) => {
      const g = ev.target.closest && ev.target.closest('.hn');
      st.sel = g ? g.getAttribute('data-id') : null; side(); draw();
    });
    $('#hx-side').addEventListener('click', (ev) => { if (ev.target.id === 'hx-back') { st.sel = null; side(); draw(); } });
    $('#hx-flow').addEventListener('change', resetFlow);
    $('#hx-play').addEventListener('click', () => {
      if (st.playing === true) { st.playing = false; $('#hx-play').textContent = '▶ Play'; return; }
      const f = flow(); if (!f) return;
      if (st.si < 0 || st.si >= f.steps.length - 1 && st.t >= 1) stepTo(0);
      st.playing = true; $('#hx-play').textContent = '⏸ Pause';
    });
    $('#hx-step').addEventListener('click', () => {
      const f = flow(); if (!f) return;
      if (!stepTo(st.si + 1 < f.steps.length ? st.si + 1 : 0)) return;
      st.playing = 'once'; $('#hx-play').textContent = '▶ Play';
    });
    $('#hx-reset').addEventListener('click', resetFlow);

    const order = () => { const d = D[st.k]; return d.order.filter((id) => nmap(d)[id]); };
    function drawSay() {
      const d = D[st.k], o = order();
      if (st.di < 0) { $('#hx-dsay').innerHTML = ''; return; }
      const x = infoFor(d, o[st.di]);
      $('#hx-dsay').innerHTML = `<b>${st.di + 1}/${o.length} · ${xe(x.n.label)}</b> — <span style="color:var(--muted)">${xe(x.n.sub)}</span><br>🗣️ “${x.say || ''}”${st.di === o.length - 1 ? '<br><b style="color:var(--good)">Done — now label the arrows and circle what breaks next.</b>' : ''}`;
    }
    function drawGo(i) {
      const o = order(); i = Math.max(-1, Math.min(o.length - 1, i));
      st.playing = false; st.si = -1; st.active = null; st.ghost = null; st.pt = null; narr();
      st.di = i; st.reveal = new Set(o.slice(0, i + 1)); st.cur = i >= 0 ? o[i] : null; st.sel = st.cur;
      side(); draw(); drawSay();
    }
    $('#hx-dstart').addEventListener('click', () => drawGo(0));
    $('#hx-dnext').addEventListener('click', () => drawGo(st.reveal ? st.di + 1 : 0));
    $('#hx-dprev').addEventListener('click', () => { if (st.reveal) drawGo(st.di - 1); });
    $('#hx-dall').addEventListener('click', () => { st.reveal = null; st.cur = null; st.di = -1; st.sel = null; $('#hx-dsay').innerHTML = ''; side(); draw(); });

    $('#hx-dl').addEventListener('click', () => {
      const svg = renderSVG(D[st.k], { diff: $('#hx-diff').checked, labels: $('#hx-lbl').checked });
      if (typeof Blob === 'undefined' || !window.URL || !URL.createObjectURL) return;
      const url = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml' }));
      const a = document.createElement('a'); a.href = url; a.download = `uber-${st.k}.svg`; document.body.appendChild(a); a.click(); a.remove();
      ctx.timeout(() => URL.revokeObjectURL(url), 2000);
    });

    const keys = (ev) => {
      const tg = ev.target && ev.target.tagName, ty = ev.target && ev.target.type;
      if ((tg === 'INPUT' && ty !== 'checkbox') || tg === 'SELECT' || tg === 'TEXTAREA' || (ev.target && ev.target.isContentEditable)) return;
      if (ev.key !== 'ArrowLeft' && ev.key !== 'ArrowRight') return;
      const i = ALL.indexOf(st.k), j = (i + (ev.key === 'ArrowRight' ? 1 : -1) + ALL.length) % ALL.length;
      load(ALL[j]);
    };
    document.addEventListener('keydown', keys);
    ctx.onCleanup(() => document.removeEventListener('keydown', keys));

    ctx.raf((ts) => {
      const dt = st.last ? Math.min(100, ts - st.last) : 16; st.last = ts;
      if (!st.playing || !st.pt) return;
      const speed = +$('#hx-speed').value || 1;
      st.t += dt * speed / 1100;
      placeDot();
      if (st.playing === 'once') { if (st.t >= 1) st.playing = false; return; }
      if (st.t >= 1.45) {
        if (!stepTo(st.si + 1)) { st.playing = false; $('#hx-play').textContent = '↻ Replay'; }
      }
    });

    load('hld');
  }

  function wireRecall(root) {
    const $ = (s) => root.querySelector(s);
    const rs = { k: 'hld', assign: {}, chips: [], chip: null, pick: null, checked: false, num: {} };
    function fresh() {
      const d = D[rs.k];
      rs.assign = {}; rs.chip = null; rs.pick = null; rs.checked = false; rs.num = {};
      d.nodes.slice().sort((a, b) => (a.x - b.x) || (a.y - b.y)).forEach((n, i) => { rs.num[n.id] = i + 1; });
      rs.chips = d.nodes.map((n) => n.label);
      for (let i = rs.chips.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); const t = rs.chips[i]; rs.chips[i] = rs.chips[j]; rs.chips[j] = t; }
      paint();
    }
    function paint() {
      const d = D[rs.k], filled = {}, used = {};
      Object.keys(rs.assign).forEach((id) => { filled[id] = rs.chips[rs.assign[id]]; used[rs.assign[id]] = 1; });
      $('#rc-svg').innerHTML = renderSVG(d, { labels: false, recall: { num: rs.num, filled, checked: rs.checked, pick: rs.pick } });
      $('#rc-chips').innerHTML = rs.chips.map((l, i) => `<button class="rc-chip${used[i] ? ' used' : ''}${rs.chip === i ? ' sel' : ''}" data-ci="${i}">${xe(l)}</button>`).join('');
      if (rs.checked) {
        const ok = d.nodes.filter((n) => filled[n.id] === n.label).length;
        $('#rc-score').innerHTML = `${ok} / ${d.nodes.length} correct ${ok === d.nodes.length ? '🎉' : ''}`;
        $('#rc-score').style.color = ok === d.nodes.length ? 'var(--good)' : 'var(--warn)';
      } else $('#rc-score').textContent = `${Object.keys(rs.assign).length} / ${d.nodes.length} placed`;
    }
    function place(id, ci) {
      Object.keys(rs.assign).forEach((k) => { if (rs.assign[k] === ci) delete rs.assign[k]; });
      rs.assign[id] = ci; rs.chip = null; rs.pick = null; rs.checked = false;
    }
    $('#rc-svg').addEventListener('click', (ev) => {
      const g = ev.target.closest && ev.target.closest('.hn'); if (!g) return;
      const id = g.getAttribute('data-id');
      if (rs.chip != null) place(id, rs.chip);
      else if (rs.assign[id] != null && rs.pick !== id) { delete rs.assign[id]; rs.pick = id; rs.checked = false; }
      else rs.pick = rs.pick === id ? null : id;
      paint();
    });
    $('#rc-chips').addEventListener('click', (ev) => {
      const b = ev.target.closest && ev.target.closest('.rc-chip'); if (!b) return;
      const ci = +b.dataset.ci;
      if (rs.pick) place(rs.pick, ci); else rs.chip = rs.chip === ci ? null : ci;
      paint();
    });
    $('#rc-check').addEventListener('click', () => { rs.checked = true; rs.pick = null; rs.chip = null; paint(); });
    $('#rc-reveal').addEventListener('click', () => {
      const d = D[rs.k], usedIdx = {};
      rs.assign = {};
      d.nodes.forEach((n) => { const ci = rs.chips.findIndex((l, i) => l === n.label && !usedIdx[i]); usedIdx[ci] = 1; rs.assign[n.id] = ci; });
      rs.checked = true; rs.pick = null; rs.chip = null; paint();
    });
    $('#rc-new').addEventListener('click', fresh);
    $('#rc-pick').addEventListener('change', () => { rs.k = $('#rc-pick').value; fresh(); });
    fresh();
  }

  CA.register({
    id: 'hld-whiteboard',
    section: 'framing',
    order: 35,
    title: 'Whiteboard HLD: Every Scaling Stage',
    level: 'Staff',
    minutes: 45,
    labs: 2,
    tags: ['high level design', 'architecture diagram', 'whiteboard', 'interview', 'scaling stages', 'deep dive', 'drawing'],
    summary: 'Interactive architecture diagrams for every scaling stage (1 VM → multi-region cells), the final interview HLD and five deep-dive boards — with what-changed highlighting, animated request flows, a step-by-step drawing coach and a blank-whiteboard recall drill.',
    render(root, ctx) {
      root.classList.add('m-hld');
      root.innerHTML = STYLE + sIntro() + sExplorer() + sThumbs() + sDialogue() + sMistakes() + sRecall() + sScenarios() + sQuiz() + sTakeaways();
      wireExplorer(root, ctx);
      wireRecall(root);
    },
  });
})();
