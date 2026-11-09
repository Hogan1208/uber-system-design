(function () {
  const { c, sim } = CA;
  const I = (t) => ({ who: 'i', text: t });
  const C = (t) => ({ who: 'c', text: t });
  const B = (t) => ({ who: 'bad', text: t });
  const G = (t) => ({ who: 'good', text: t });
  const N = (t) => ({ who: 'note', text: t });
  const L = (id, label) => `<a href="#/${id}">${label || id}</a>`;

  /* ================================================================== */
  /* PART 1 — the full 45–60 minute transcript (opening phases)          */
  /* ================================================================== */
  const PHASES = [
    {
      ts: '00:00 – 05:00',
      label: 'Requirements & scope',
      goal: 'Turn "design Uber" into a bounded problem with explicit functional scope, non-functional targets and things you will NOT build.',
      lines: [
        I('Let\'s design Uber. Riders request rides, drivers pick them up. Take it wherever you want.'),
        C('Before boxes, let me scope it so we design the right thing. I\'ll propose a scope and you correct me. <b>Core flows</b>: (1) driver goes online and streams location, (2) rider opens the app, sees nearby cars and a <b>price quote + pickup ETA</b>, (3) rider requests, we <b>match</b> a driver and send an offer, driver accepts, (4) both sides see each other <b>live on a map</b>, (5) trip starts/ends, fare is computed, rider is <b>charged</b>, driver is credited. <b>Out of scope unless you want it</b>: Eats, pooling, scheduled rides, ratings, fraud, driver onboarding, support tooling.'),
        I('Fine. Pooling might come up later. What about non-functionals?'),
        C('Different parts of this system want <i>different</i> guarantees, which is the main thing to get right: <ul><li><b>Location &amp; nearby cars</b>: high write rate, ephemeral, eventual consistency is fine, freshness target ~5 s.</li><li><b>Matching</b>: low latency (rider sees "driver found" in a few seconds; matcher decision p99 &lt; ~1 s excluding driver think-time), and a hard correctness invariant: <b>a driver is never assigned two trips</b>.</li><li><b>Trip state &amp; payments</b>: strongly consistent per trip, durable, exactly-once <i>effects</i> (no double charge, no lost trip).</li><li><b>Availability</b>: request-a-ride is the money path — target 99.99% (≈4.3 min/month). Analytics can lag minutes.</li><li><b>Global</b>: hundreds of cities, data residency in some countries, survive a region loss.</li></ul>'),
        I('Why do you separate them so explicitly?'),
        C('Because it decides the architecture. If I treat location like trip state, I end up putting 250K writes/s into a transactional database. If I treat trip state like location, I lose trips and double-charge people. The split also maps to team ownership later.'),
        G('Staff signal: requirements are tied to <i>consequences</i> (architecture and ownership), not just listed. Explicit out-of-scope list protects the time budget.'),
        B('"Riders book rides, drivers accept, we need it scalable and highly available." — no numbers, no per-component consistency, no out-of-scope. The interviewer now has to drive.'),
        I('Anything you want to clarify with me?'),
        C('Two things: is this one global market or do we need city-level isolation (I\'ll assume city-level, since marketplaces are local)? And do we optimize for rider wait time or marketplace efficiency? I\'ll assume <b>minimize pickup ETA subject to fairness to drivers</b>, and treat the objective as a tunable policy.'),
        N('Asking 1–2 crisp clarifying questions is good; asking 10 is stalling. State assumptions and move.'),
      ],
    },
    {
      ts: '05:00 – 10:00',
      label: 'Back-of-envelope estimates',
      goal: 'Derive the 4–5 numbers that drive design decisions (write QPS for location, request QPS, concurrent connections, storage/day). Label every assumption.',
      lines: [
        I('Give me some numbers.'),
        C('All assumptions, chosen to be the right order of magnitude (public figures put Uber at tens of millions of trips/day across mobility + delivery): <ul><li><b>20M rides/day</b> → 20M / 86,400 ≈ <b>230 trips/s average</b>, peak ×3 ≈ <b>~700 requests/s</b>.</li><li>Quotes/app-opens ≈ 10× requests → <b>~7K quote req/s peak</b>.</li><li><b>~1M drivers online at global peak</b>, ping every 4 s → <b>~250K location writes/s</b>. ~100–200 B per ping → 25–50 MB/s ingest (before protocol overhead).</li><li>Concurrent trips: 20M × ~20 min / 1,440 min ≈ <b>~280K average, ~800K peak</b>.</li></ul>'),
        I('Which of these matters most?'),
        C('Location writes dominate: <b>~250K/s vs ~700/s trip creates</b> — three orders of magnitude. That number alone says: location must not go through the OLTP DB. Second: <b>concurrent connections</b> — ~1M drivers + a few million riders with the app open → millions of long-lived connections, so we need a dedicated connection/push tier. Third: the matcher\'s fan-out: ~700 req/s × ~20 candidate ETA lookups ≈ <b>14K ETA computations/s</b> just for dispatch, plus ETA for quotes.'),
        I('Storage?'),
        C('Trips: 20M × ~2 KB ≈ 40 GB/day ≈ 15 TB/year before replication — sharded OLTP territory but not exotic. Location history: 250K/s × 100 B ≈ 25 MB/s ≈ <b>~2 TB/day</b> — that goes to Kafka → data lake (Hudi/Parquet-style), never to the OLTP store. Live geo index: 1M drivers × ~200 B ≈ 200 MB — <b>fits in RAM on one box</b>; we shard it for throughput and blast radius, not size.'),
        G('Every number is derived, labelled as an assumption, and immediately converted into a design decision. That is the point of estimation.'),
        B('Spending 8 minutes computing bytes per year to three significant figures, then never using the numbers again.'),
        N('Round aggressively: 86,400 ≈ 10⁵. Interviewers care about orders of magnitude and what you <i>do</i> with them.'),
      ],
    },
    {
      ts: '10:00 – 15:00',
      label: 'API & data model',
      goal: 'Define the few APIs that matter, with idempotency and versioning, and the core entities with their stores and keys.',
      lines: [
        I('What are the main APIs?'),
        C('Rider: <code>POST /v1/quotes {pickup, dropoff, product}</code> → <code>{quote_id, price, surge, eta, expires_at, signature}</code>. <code>POST /v1/trips {quote_id}</code> with an <b>Idempotency-Key</b> header → <code>{trip_id, state}</code>. <code>POST /v1/trips/{id}/cancel</code>. Driver: location over the persistent connection (batched: <code>{seq, ts, lat, lng, heading, speed, accuracy}</code>), <code>POST /v1/offers/{offer_id}/accept</code> and <code>/decline</code>, <code>POST /v1/trips/{id}/events {type: ARRIVED|STARTED|COMPLETED, expected_version}</code>. Server→client: push channel events (<code>offer</code>, <code>driver_location</code>, <code>trip_state</code>).'),
        I('Why a quote_id instead of just requesting with pickup/dropoff?'),
        C('The price the rider agreed to must be the price we honour. Surge changes every minute; if the trip API recomputed price we\'d charge something the rider never saw. The quote is a signed, expiring object (e.g., ~2–5 min TTL), so the trip service can verify it statelessly and it\'s auditable.'),
        I('Data model?'),
        C('<ul><li><b>Trip</b> (durable, sharded, strongly consistent per row): <code>trip_id, city_id, rider_id, driver_id, state, version, quote_id, pickup, dropoff, fare, timestamps</code>. Key: <code>trip_id</code> with the city/region encoded so we can route.</li><li><b>DriverState</b> (in-memory, sharded by <code>driver_id</code>, CAS-able): <code>status (OFFLINE/AVAILABLE/OFFERED/ON_TRIP), offer_id, trip_id, version, last_cell, last_seen</code>.</li><li><b>GeoIndex</b> (in-memory soft state, sharded by cell): <code>cell → {driver_id → lat, lng, ts, vehicle}</code>.</li><li><b>Quote</b> (KV with TTL), <b>Offer</b> (durable log + TTL), <b>Ledger entries</b> (append-only, double-entry).</li></ul>'),
        G('Separates source-of-truth (DriverState with CAS) from candidate-generation (GeoIndex). This one distinction pre-empts the double-dispatch deep dive.'),
        I('Trip state transitions — who can change what?'),
        C('Explicit state machine; every transition is <code>UPDATE … SET state=:to, version=version+1 WHERE trip_id=:id AND state=:from AND version=:v</code>. Driver and rider clients send <code>expected_version</code>; stale transitions fail with 409 and the client re-syncs. Transitions emit events via an <b>outbox</b> in the same transaction.'),
        B('"GET/POST /rides, and a rides table with all the columns." — no idempotency, no versioning, no separation of hot ephemeral state.'),
      ],
    },
    {
      ts: '15:00 – 25:00',
      label: 'High-level design',
      goal: 'Draw the end-to-end architecture, walk the request flow, and show where sync vs async boundaries sit.',
      lines: [
        I('Draw the high-level design.'),
        C('(draws the diagram below) Walking the <b>request flow</b>: rider app → edge LB → API gateway (auth, rate-limit, routing to the city\'s home region) → <b>Trip service</b> validates quote, creates trip <code>REQUESTED</code> (idempotent), writes outbox → <b>Dispatch/Matcher</b> (owner of that geo-partition) queries <b>Geo index</b> for candidates in a k-ring, ranks with <b>ETA service</b>, reserves the driver via CAS on <b>DriverState</b>, sends offer through the <b>Push gateway</b>. Driver accepts → CAS <code>OFFERED→ON_TRIP</code>, trip <code>DRIVER_ASSIGNED</code>, push to rider.'),
        I('And the location flow?'),
        C('Driver app → persistent connection → <b>Location service</b> (stateless): validate, dedupe by seq, drop out-of-order/implausible points → upsert into Geo index shard (sync, fast, in-memory) and append to <b>Kafka</b> <code>driver-locations</code> keyed by driver_id (async). Kafka consumers: <b>surge pipeline</b> (stream aggregation per H3 cell), <b>trip tracking</b> (forward the assigned driver\'s location to the rider via push), ETA model features, and the <b>data lake</b>.'),
        I('Where are the synchronous calls?'),
        C('Only on the user-visible critical path: gateway→trip create, matcher→geo index, matcher→ETA (with a strict deadline and fallback), matcher→DriverState CAS, push. Everything else — payments capture, receipts, analytics, surge recompute, ML features — is <b>async via Kafka/outbox</b>. Payments <i>authorization</i> is the one judgement call: I\'d do a pre-auth asynchronously right after request and block the trip start (not the match) if it fails.'),
        G('Calls out sync vs async explicitly and justifies the one ambiguous case (payment auth). Shows a mental "critical path" budget.'),
        I('How does this run across regions?'),
        C('Cell-based: each city is <b>homed</b> in one region (its "home region") — all its matching and trip writes happen there, so matching never needs cross-region coordination. Regions are active-active across different cities; trip state replicates asynchronously to a designated backup region. I\'ll go deeper on failover if you want.'),
        I('Good. Let\'s go deep. I\'ll pick a few areas.'),
        N('By minute 25 you should have a complete, drawn, end-to-end design. The remaining 30 minutes are deep dives — the interviewer picks, or you propose the riskiest component ("I\'d like to go deep on matching correctness, since double-dispatch is the scariest failure").'),
      ],
      diagram: `
 Rider app      Driver app
    │  ▲            │  ▲   (persistent conn: WS / gRPC stream / MQTT)
    ▼  │            ▼  │
 ┌──────────────────────────┐        ┌─────────────────────┐
 │ Edge LB (L4) → API GW (L7)│───────▶│ Push / Conn gateway │◀── registry (user→node)
 └──────────┬───────────────┘        └──────────▲──────────┘
            │                                   │ offers, trip events, driver loc
   ┌────────┼──────────────┬────────────────────┼───────────────┐
   ▼        ▼              ▼                    │               │
 Quote/   Trip svc ──CAS── Trip DB (sharded)    │               │
 Pricing    │ outbox                            │               │
   ▲        ▼                                   │               │
   │   Dispatch / Matcher ──▶ ETA / Routing     │               │
   │    │   │  CAS                              │               │
   │    │   └──▶ DriverState (by driver_id) ────┘               │
   │    ▼                                                       │
   │  Geo index (H3 cells, in-mem, sharded by cell) ◀── Location svc ◀── driver pings
   │                                                     │
   │                Kafka: driver-locations, trip-events  ▼
   └──── Surge (stream agg per cell) ◀──────────────── Kafka ──▶ Payments (saga) ─▶ Ledger
                                                         └────▶ Data lake / ML / analytics`,
    },
    {
      ts: '25:00 – 55:00',
      label: 'Deep dives (interviewer picks 2–3)',
      goal: 'Go two or three levels deeper with numbers, trade-offs and failure modes. All ten common deep dives are below in tabs.',
      lines: [
        I('Let\'s start with how you find nearby drivers. Then matching correctness. If we have time, region failover.'),
        C('Great. For each I\'ll give the options, pick one with the trade-off, then break it — hot spots, failures, and how we\'d operate it.'),
        N('In a real interview you will get 2–3 of the deep dives below. Practise all ten; the hard follow-ups are where levels are decided.'),
      ],
    },
    {
      ts: '55:00 – 60:00',
      label: 'Wrap-up',
      goal: 'Summarize, name the top risks, and say what you would do next. Leave the interviewer with a crisp picture.',
      lines: [
        I('We\'re almost out of time. Anything you\'d add?'),
        C('Summary: three consistency domains — ephemeral location (in-memory, eventual), driver/trip state (CAS, strongly consistent per key), money (ledger, idempotent sagas). Biggest risks and what I\'d do next: (1) <b>hot cells</b> during events — load-aware cell splitting and batch matching; (2) <b>region failover</b> of in-flight trips — needs regular game-days with real traffic; (3) <b>marketplace experimentation</b> — switchback testing infra before we change matching. Operationally I\'d define SLOs on request→match success and time-to-match per city and alert on burn rate.'),
        G('Ends with risks + next steps + operability. That is a staff close: the interviewer can see how you would lead this project, not just draw it.'),
        B('"I think that\'s it." — wastes the last chance to show judgement.'),
      ],
    },
  ];

  /* ================================================================== */
  /* PART 2 — Deep dives A–E                                             */
  /* ================================================================== */
  const DEEP = [];

  DEEP.push({
    key: 'A',
    label: 'A · Location & geo index',
    title: 'Deep dive A — Location ingestion & the geospatial index',
    context: 'The interviewer wants to see whether you can reason from the write rate and data lifetime to the storage choice, choose a spatial index for the actual query, and then break it (boundaries, hot cells, node loss).',
    lines: [
      I('Drivers send GPS every few seconds. Why not just <code>UPDATE drivers SET lat=…, lng=…</code> in Postgres with PostGIS?'),
      C('Numbers first: ~1M online drivers / 4 s ≈ <b>250K updates/s</b>, each overwriting the previous value. A well-tuned single Postgres primary does on the order of 10–30K small durable updates/s; every update writes WAL, creates an MVCC dead tuple (vacuum pressure) and churns a GiST index. And the data has a half-life of seconds — a position older than ~10 s is useless. So: <b>in-memory, sharded, soft-state index</b> for the "where is everyone now" question, and <b>Kafka → data lake</b> for durable history. The OLTP DB never sees pings.'),
      B('"Postgres with PostGIS, add read replicas if it gets slow." — replicas don\'t help a write-bound workload, and replication lag makes the "now" view stale anyway.'),
      G('Quantifies, identifies the data\'s nature (overwrite-heavy, ephemeral), and separates the live index from durable history.'),
      I('Walk me through the write path concretely.'),
      C('Driver app → persistent connection → <b>location service</b> (stateless): authenticate, validate (accuracy, plausible speed &lt; ~200 km/h, timestamp within skew window), dedupe and drop out-of-order by client <code>seq</code> → (1) upsert into the geo-index shard that owns the driver\'s cell, (2) produce to Kafka <code>driver-locations</code> keyed by <code>driver_id</code> (per-driver ordering). I ack the driver without waiting for Kafka — losing one ping is harmless, the next arrives in 4 s.'),
      I('Geohash, quadtree, S2 or H3? Pick one and defend it.'),
      C('The query is "k nearest <i>available</i> drivers of a product type within ~2–3 km, then rank by <i>road ETA</i>". <ul><li><b>Geohash</b>: Z-order rectangles, prefix = containment, trivially stored in any KV; but cell shape distorts with latitude and adjacent cells across a prefix boundary have unrelated prefixes, so you always query 9 cells.</li><li><b>Quadtree</b>: adapts to density (Manhattan vs. desert), but an in-memory tree with 250K moves/s needs locking/rebalancing and is awkward to shard.</li><li><b>S2</b>: Hilbert-curve cells on a sphere, excellent for region coverings.</li><li><b>H3</b> (Uber\'s open-source hex grid): every neighbour is equidistant, k-ring queries are clean, 16 resolutions — res 7 ≈ 5.2 km², res 8 ≈ 0.74 km², res 9 ≈ 0.1 km² average area.</li></ul> I\'d key the matching index on <b>H3 res ~8–9</b> and run expanding k-ring searches. For a uniform-neighbour radius query on a fixed grid, hexagons are the better fit.'),
      I('Hexagons don\'t nest exactly. Doesn\'t that break hierarchy?'),
      C('Correct — an H3 parent\'s 7 children only approximately cover it. For matching I don\'t use the hierarchy; I query rings at one resolution. For aggregation (surge rolls up res 9 → res 7) the small edge error is irrelevant. If I needed exact containment (e.g., legal geofences for airports or tax zones) I\'d use polygons, or S2/geohash, which nest exactly.'),
      I('Rider is standing on the edge of a cell. What happens?'),
      C('I never search only the containing cell. k-ring(1) = 7 cells; if &lt; N candidates, expand to k=2 (19 cells), k=3 (37) — ring count is 3k²+3k+1. Then exact haversine filter to the radius, then road ETA for the top ~10–20. With geohash the equivalent is "cell + 8 neighbours".'),
      B('"Compute the rider\'s geohash and return drivers with the same geohash." — misses a driver 10 m away across the boundary.'),
      I('How do you shard the index?'),
      C('Options: (a) by <b>driver_id</b> — uniform writes, but every query scatter-gathers to all shards: at thousands of queries/s × N shards that\'s a fan-out tax and tail latency is max-of-N. (b) by <b>geography</b> — a query touches 1–3 shards, but load is skewed (Manhattan vs. Montana). I pick geography: map fine cells (e.g., res 6–7) to shards via a placement table with <b>load-aware assignment</b>, so dense downtown cells get their own shards and rural areas share. k-rings that cross a shard boundary hit 2–3 shards in parallel. Historically Uber sharded this kind of in-memory state with Ringpop (consistent hashing + SWIM gossip); today a shard manager with explicit placement is the common pattern.'),
      I('Driver drives from a cell on shard 3 into one on shard 5. Race conditions?'),
      C('Location service computes the new cell, writes to shard 5 and sends a delete to shard 3; entries also carry a TTL (~2–3 ping intervals) as a safety net. For a moment the driver may be in both — the matcher dedupes by driver_id, and more importantly <b>the index is a candidate generator, not the source of truth</b>: dispatch reserves the driver with a CAS on DriverState (sharded by driver_id). A stale or duplicated index entry can cost one wasted candidate, never a double dispatch.'),
      G('This is the key staff move: correctness lives in exactly one place; everything else is allowed to be stale.'),
      I('A stadium empties: 20K riders, 3K drivers, three cells. What breaks?'),
      C('Not writes — 3K drivers / 4 s = 750 writes/s is nothing. <b>Reads</b> are the problem: thousands of k-ring queries/s on one shard plus ETA fan-out. Mitigations, in order: (1) <b>batch matching</b> for that area — one assignment solve every ~2 s instead of 20K independent greedy searches; (2) <b>split the hot cells</b> to a finer resolution and spread them over more shards (placement table update); (3) <b>read replicas</b> of the hot shard — ~1 s staleness is fine because the CAS protects correctness; (4) cache k-ring results for ~1 s. Detect it via per-shard CPU/QPS and a per-cell request heatmap; ideally pre-scale from the events calendar.'),
      I('A geo-index node dies. What do you lose and how fast do you recover?'),
      C('Only soft state for its cells. Because every online driver pings every 4 s, a replacement node is <b>fully repopulated in one or two ping intervals</b> from the live stream — I can also replay the last ~10 s from Kafka to warm it instantly. During the gap the matcher widens to neighbour shards or briefly returns "no cars nearby". If that gap matters, run primary+replica pairs per shard. No durability machinery needed.'),
      B('"We snapshot the index to disk every second so we can restore it." — restoring a 10-second-old snapshot is worse than waiting 4 s for live pings.'),
      I('Why 4 seconds? Why not 1 second for better accuracy?'),
      C('At 30 km/h a car moves ~8 m/s → ~33 m in 4 s. That error is noise relative to ETA error (minutes). 1 s pings quadruple ingest (~1M writes/s), driver battery and mobile data cost. So: <b>adaptive</b> — ~4 s when available, 1–2 s while en route to pickup (the rider is staring at the car), and client-side interpolation/dead-reckoning for smooth animation.'),
      I('GPS is noisy — tunnels, urban canyons. Does it matter?'),
      C('Yes, for ETA and fare more than for candidate search. Online: drop points with poor accuracy or impossible speed, light Kalman smoothing, snap to road (HMM map-matching) for the assigned trip. Raw points still go to Kafka so fare distance can be recomputed with better offline map-matching if disputed.'),
      I('How would you migrate from a geohash index to H3 without risking matching?'),
      C('Dual-write both indexes from the location service; <b>shadow-read</b>: generate candidates from both on live requests, log recall overlap and candidate ETA distribution, zero user impact. Then ramp per city with a kill switch, watching match rate, pickup ETA, and unfulfilled-request rate. Delete the old index only after a full weekly cycle (Friday night peaks are different from Tuesday mornings).'),
      I('Memory footprint?'),
      C('~1M drivers × ~200 B (id, lat/lng, heading, speed, status, vehicle, ts) ≈ 200 MB, ×2–3 for index overhead &lt; 1 GB. It fits on one machine; we shard for <b>throughput, blast radius and locality</b>, not memory.'),
      G('Ends with a number that reframes the problem. Interviewers remember candidates who say "it fits in RAM — the hard part is QPS and hot spots".'),
    ],
    diagram: `
 driver ping ─▶ Location svc ──upsert──▶ Geo shard (owns cells c1..cn)   ◀── matcher k-ring query
   {seq,ts,      │  validate/dedupe            │ TTL ~10s per entry           (1–3 shards)
    lat,lng}     │                             │
                 └──produce(key=driver_id)──▶ Kafka driver-locations ──▶ surge / tracking / lake

  k-ring search:  k=1 → 7 cells   k=2 → 19   k=3 → 37   (3k²+3k+1)
        ⬡ ⬡ ⬡
       ⬡ ⬢ ⬡     ⬢ = rider's cell, ⬡ = ring 1; stop expanding once ≥ N candidates
        ⬡ ⬡ ⬡`,
    caption: 'The index is a fast, stale-tolerant candidate generator; DriverState CAS is the source of truth.',
    rubric: [
      ['Numbers', '250K writes/s vs ~700 trips/s; 200 MB index fits in RAM; ring sizes; ping interval maths (33 m per 4 s).'],
      ['Trade-offs', 'geohash vs quadtree vs S2 vs H3 tied to the <i>query</i>; shard by driver_id (scatter-gather) vs by geography (skew).'],
      ['Failure modes', 'boundary misses, cell migration races, hot cells, node loss and self-healing soft state.'],
      ['Operability', 'per-shard/per-cell heatmaps, placement table changes without restarts, pre-scaling from an events calendar.'],
      ['Org / rollout', 'dual-write + shadow-read migration, per-city ramp, kill switch, full weekly cycle before cleanup.'],
    ],
    redFlags: ['Location pings into the OLTP database', 'Searching only the rider\'s own cell', 'Treating the geo index as the source of truth for availability', 'Persisting/snapshotting soft state "for durability"', 'Choosing H3 because "Uber uses it" without relating it to the query'],
    twoMore: ['Adaptive ping rates by driver state and battery', 'Map-matching and why fare distance is recomputed offline', 'Per-product indexes (XL, Comfort) vs one index with filters', 'Using an events calendar to pre-split hot cells'],
    links: ['location-ingestion', 'geospatial-indexing'],
    scenario: {
      title: 'Hot cell after a stadium event melts one geo shard',
      severity: 'high',
      context: 'A concert ends; 20K ride requests in 15 minutes concentrate in three res-8 cells owned by one geo-index shard.',
      symptoms: ['Shard 7 CPU 98%, p99 k-ring query 40 ms → 900 ms', 'Matcher timeouts in that area only; global dashboards look fine', 'Riders see "no cars available" while 3K drivers are idle nearby'],
      rootCause: 'Geographic sharding concentrates read load; placement is static and per-request greedy matching multiplies k-ring queries and ETA fan-out.',
      impact: 'Unfulfilled requests and long waits exactly when demand (and revenue) peaks; drivers idle.',
      solutions: [
        { name: 'Split hot cells', how: 'Placement service re-maps the hot parent cells to finer children spread over spare shards; matcher refreshes the placement table (versioned) within seconds.', pros: ['Fixes the root skew', 'Automatable from per-cell load'], cons: ['Re-placement churn; must be rate-limited', 'More cross-shard k-rings'], when: 'Recurring or long-lived hotspots.' },
        { name: 'Batch matching in the area', how: 'Switch the area to a 2 s batch window: one bipartite solve over all open requests and nearby drivers instead of 20K independent searches.', pros: ['Cuts query volume by orders of magnitude', 'Better global assignment'], cons: ['Adds up to one window of latency'], when: 'Dense demand bursts.' },
        { name: 'Read replicas + short cache', how: 'Serve k-ring reads from replicas and cache ring results ~1 s; CAS on DriverState still guarantees correctness.', pros: ['Quick to enable'], cons: ['Staler candidates → more CAS failures'], when: 'Immediate mitigation while splitting.' },
      ],
      takeaway: 'Geo-sharding trades uniformity for locality — you must own the skew with load-aware placement, batching and stale-tolerant reads.',
    },
  });

  DEEP.push({
    key: 'B',
    label: 'B · Matching & dispatch',
    title: 'Deep dive B — Matching & dispatch correctness',
    context: 'This is where levels are decided. The interviewer will push on global vs. greedy optimality, the double-dispatch invariant, offer timeouts and what happens when the matcher itself fails.',
    lines: [
      I('A request arrives. How does the matcher pick a driver?'),
      C('Three stages: (1) <b>candidate generation</b> — k-ring query on the geo index, filter available + product type + not already offered for this request; (2) <b>ranking</b> — road ETA for the top ~10–20 candidates from the ETA service (not straight-line distance: a driver 300 m away across a river can be 12 min out), plus penalties (driver just declined, low acceptance probability); (3) <b>dispatch</b> — reserve the best driver atomically, send an offer with a ~10–15 s accept window.'),
      I('That\'s greedy. What\'s wrong with greedy?'),
      C('Greedy is locally optimal per request. Example: R1 and R2 arrive 1 s apart; D1 is 2 min from R1 and 3 min from R2, D2 is 10 min from R1 and 12 min from R2. Greedy by arrival gives R1←D1 (2), R2←D2 (12) = 14 min total. Swapping: R1←D2 (10), R2←D1 (3) = 13 — and in denser examples the gap is large. <b>Batched matching</b>: accumulate requests for a short window (~1–2 s) per area, build a bipartite graph with edge cost = ETA (+ fairness/priority terms), solve min-cost assignment (Hungarian is O(n³); for big batches, auction algorithms or min-cost flow, or a sorted-edge greedy approximation). Uber has publicly described batched matching for exactly this reason.'),
      I('So batch everything with a 10 s window?'),
      C('No — the window is pure added latency for the first rider in it. Trade-off curve: longer window → more global optimality, but the marginal gain flattens fast while wait grows linearly. I\'d run it adaptively per area: tiny or zero window when supply is plentiful (greedy is near-optimal), ~2 s when supply-constrained. Tune with simulation on replayed demand, then switchback experiments.'),
      G('Rejects the extreme, describes the curve, and names how to tune it empirically.'),
      I('Two matcher instances both pick driver D for different riders. How do you guarantee D is never double-dispatched?'),
      C('Two layers. (1) <b>Ownership</b>: each geo-partition has one matcher owner (lease from a coordination service), so most conflicts never happen. But drivers near partition boundaries are candidates for two owners, and leases can overlap during failover — so ownership is an optimization, not the guarantee. (2) <b>The guarantee</b> is a single atomic reservation on the driver\'s own record: DriverState is sharded by <code>driver_id</code>, so exactly one shard serializes all writes for D: <code>CAS(D: status=AVAILABLE, version=v → status=OFFERED, offer_id=X, version=v+1)</code>. Exactly one CAS wins; the loser moves to its next candidate.'),
      B('"Wrap the matching in a Redis lock (SETNX) on the driver." — a lock without fencing is unsafe: a matcher that GC-pauses past the lock TTL still believes it holds the lock and dispatches.'),
      G('Separates the optimization (ownership) from the invariant (per-driver CAS on the single shard that owns D). The version is effectively a fencing token.'),
      I('Driver doesn\'t respond to the offer.'),
      C('The reservation carries a TTL equal to the offer window. On timeout or decline: <code>CAS(OFFERED, offer_id=X → AVAILABLE)</code> and re-dispatch to the next candidate (or re-batch). Timers must survive matcher restarts: either a durable timer service / workflow engine (Uber open-sourced Cadence for durable workflows and timers) or an in-memory timer wheel rebuilt from the durable offer log on failover. Track timeout and decline rates per driver for ranking.'),
      I('Driver taps Accept at 14.9 s; the request arrives at 15.2 s after you already released and re-offered. What happens?'),
      C('Accept carries <code>offer_id</code>. Server does <code>CAS(D: status=OFFERED AND offer_id=X → ON_TRIP)</code>. If the reservation was already released, CAS fails → 409 "offer expired"; the driver UI shows it. Only server time decides expiry — never the phone\'s clock. Exactly one outcome per offer; rider never sees a phantom assignment.'),
      I('A matcher shard dies in the middle of an offer.'),
      C('Nothing correctness-critical lives only in matcher memory: open requests are in the durable request log/trip store, reservations are in DriverState with TTLs. New owner acquires the lease with <b>epoch+1</b>, rebuilds open requests and in-flight offers from the log, and resumes timers. Any write from the old owner carries the old epoch and is rejected (fencing). User impact: a few seconds of extra search time for requests in that partition.'),
      I('How long is the lease and how fast is failover?'),
      C('Lease ~5–10 s with renewal every ~1–2 s; failover ≈ lease expiry + rebuild ≈ 10–15 s worst case. Shorter leases cause flapping under GC or network blips. The trade-off is availability vs. churn; with fencing, a too-short lease costs availability, not correctness.'),
      I('ETA service slows down from 20 ms to 500 ms. What does the matcher do?'),
      C('Matcher has a deadline budget (e.g., 150 ms for ranking). On ETA timeout it falls back to <b>haversine × city/time speed factor</b> ranking, marks the dispatch as "degraded" in metrics, and the ETA client has a circuit breaker and a retry budget so we don\'t amplify the slowdown. Quality drops slightly; availability holds.'),
      I('Driver about to finish a trip 1 min from the new rider vs. an idle driver 6 min away?'),
      C('Forward dispatch: include ON_TRIP drivers whose remaining-trip ETA + ETA(drop-off → pickup) is below the best idle alternative by a margin. Needs reliable remaining-trip ETA and a rule that the forward offer is only active after drop-off; it improves utilization noticeably in dense cities.'),
      I('How do you know matching is "good"?'),
      C('Rider: request→match success rate, time-to-match p50/p95, pickup ETA, pre-pickup cancellation. Driver: acceptance rate, utilization (time with rider / online time), earnings per hour. Marketplace: unfulfilled requests, deadhead miles. Per city, per hour — global averages hide everything.'),
      I('You built a better algorithm. How do you roll it out?'),
      C('Offline replay/simulation first; then shadow mode (compute but don\'t act, compare decisions); then <b>switchback experiments</b> — randomize the algorithm by (city-region × time slice, e.g., 30–60 min), because rider-level A/B is biased: treatment and control share the same drivers, so one arm steals supply from the other. Ramp with guardrail metrics and a kill switch.'),
      G('Network-effect bias in marketplace A/B tests is a classic staff discriminator.'),
    ],
    diagram: `
  requests ──▶ [batch window ~2s per area] ──▶ bipartite graph ──▶ min-cost assignment
                                               R1 ─2─ D1           R1←D2, R2←D1
                                               R1 ─10─ D2          (13 min total vs 14 greedy)
                                               R2 ─3─ D1
                                               R2 ─12─ D2
  reserve:  DriverState[D] (single owning shard by driver_id)
     CAS AVAILABLE,v ──▶ OFFERED(offer_id=X),v+1   ttl = offer window
        accept(X) ──▶ CAS OFFERED(X) ──▶ ON_TRIP     timeout ──▶ CAS OFFERED(X) ──▶ AVAILABLE
  matcher ownership: lease(partition, epoch) — writes carry epoch; stale epoch rejected`,
    caption: 'Ownership is an optimization; the per-driver CAS is the invariant.',
    rubric: [
      ['Numbers', '~700 req/s peak, ~20 candidates → ~14K ETA calls/s; offer window ~10–15 s; lease ~5–10 s.'],
      ['Trade-offs', 'greedy vs batched (latency vs optimality), lease length (availability vs flapping).'],
      ['Failure modes', 'double dispatch, late accept, timer loss, matcher crash, ETA brown-out.'],
      ['Operability', 'per-city match/ETA dashboards, degraded-mode metrics, offer timeout rates.'],
      ['Org / rollout', 'replay → shadow → switchback; guardrails; why rider A/B is biased.'],
    ],
    redFlags: ['Distributed lock without fencing', 'Relying on the phone\'s clock for offer expiry', 'Ranking by straight-line distance', 'Matcher memory as the only record of in-flight offers', 'Rider-level A/B for marketplace changes'],
    twoMore: ['Forward dispatch and chaining', 'Fairness terms (driver earnings distribution, max rider wait)', 'Pooling turns matching into a routing/insertion problem', 'Acceptance-probability models in the cost function'],
    links: ['matching-dispatch', 'eta-routing-maps', 'staff-hard-questions'],
    scenario: {
      title: 'Double dispatch during matcher failover',
      severity: 'critical',
      context: 'A matcher node GC-pauses for 12 s; its lease expires and a new owner takes the partition. The old node wakes up and sends offers it had computed before the pause.',
      symptoms: ['Two riders shown the same driver', 'Driver receives two offers within a second', 'Spike in "trip cancelled by system" events'],
      rootCause: 'Reservation enforced only by partition ownership (lease), with no fencing token checked at the driver\'s record.',
      impact: 'Riders stranded after being told a car is coming; trust and support cost; potential safety concerns.',
      solutions: [
        { name: 'Per-driver CAS + epoch fencing', how: 'All reservations go through CAS on DriverState sharded by driver_id; writes carry the matcher lease epoch and the shard rejects older epochs.', code: { lang: 'sql', title: 'Reservation (conceptual)', code: "UPDATE driver_state\n   SET status = 'OFFERED', offer_id = :offer, version = version + 1, epoch = :epoch\n WHERE driver_id = :d AND status = 'AVAILABLE' AND version = :v AND :epoch >= epoch;\n-- 1 row → we own the driver; 0 rows → pick next candidate" }, pros: ['Invariant enforced in one place', 'Works across partition boundaries'], cons: ['Extra round-trip on dispatch path (~1–2 ms in-region)'], when: 'Always — this is the baseline.' },
        { name: 'Self-fencing on pause detection', how: 'Matcher checks wall-clock vs. lease expiry before every side-effect and aborts if the lease may have expired.', pros: ['Cheap extra defence'], cons: ['Not sufficient alone (the pause can happen between check and write)'], when: 'Defence in depth.' },
      ],
      takeaway: 'Leases give you liveness; fencing tokens at the resource give you safety.',
    },
  });

  DEEP.push({
    key: 'C',
    label: 'C · 1 → 1M req/s',
    title: 'Deep dive C — Scaling from one server to a million requests per second',
    context: 'A favourite staff prompt: "start from one box and tell me what breaks at each order of magnitude". The interviewer wants the <i>first</i> bottleneck at each step, how you\'d know, and the cheapest fix — not a list of buzzwords.',
    lines: [
      I('Start with one server and one Postgres. Go.'),
      C('<b>1–100 req/s</b>: a monolith and one Postgres are correct here — simplest thing, fastest iteration. Do the boring essentials: indexes on hot lookups, connection pool, backups + PITR, health checks, one replica for failover. A single app node handles ~1–5K simple req/s, so we\'re nowhere near limits.'),
      I('1K req/s.'),
      C('First thing to break is usually <b>the app node</b> (CPU / single process) and <b>DB connections</b>. Fixes: stateless app tier behind a load balancer (sessions in signed tokens, no sticky state), autoscaling on CPU/latency, a connection pooler (PgBouncer) because 50 app nodes × 20 connections = 1,000 Postgres backends, which hurts. Move location pings <i>out</i> of Postgres now — at 1K req/s mixed traffic, pings are most of it.'),
      I('10K req/s.'),
      C('Now the <b>DB primary</b> is the wall for writes, and read load dominates. Reads: replicas for history/profile reads + a cache (Redis) for hot keys (quotes, driver profiles, product config). Writes: split by domain — trips, drivers, payments each own a store (service boundaries follow data ownership). Side effects go async through Kafka (receipts, analytics). The LB tier: a single L7 LB instance can do tens of thousands of rps but is a SPOF — use L4 (anycast/ECMP) in front of an L7 fleet.'),
      I('Replicas — what do they break?'),
      C('<b>Read-your-writes</b>: rider creates a trip, the next GET hits a replica 300 ms behind → "trip not found". Fixes: route reads for a key to the primary for N seconds after a write (session stickiness by LSN/timestamp), or carry the commit LSN in a token and have the replica wait until it has replayed past it; for trip state, just read from the primary/owner shard — it\'s cheap per key.'),
      I('100K req/s.'),
      C('A single primary per domain is gone for trips → <b>shard the trip store</b> (key discussed in the DB deep dive). Location is ~250K writes/s at global peak → already on the sharded in-memory geo index + Kafka. <b>Kafka partitions</b>: size for throughput and consumer parallelism — 50 MB/s of pings at ~5–10 MB/s per partition comfortable → ≥10 partitions minimum, but consumer parallelism ≤ partitions, so I\'d use ~100–200 partitions for headroom. <b>Connections</b>: millions of long-lived sockets → dedicated push/connection gateway tier (~50–100K connections per node depending on TLS/memory). Matching partitioned by geography.'),
      I('1M req/s.'),
      C('This is <b>multi-region, cell-based</b> architecture: each city homed in one region; each region is a set of independent cells (full stacks serving a subset of cities) so a bad deploy or overload is contained. Global traffic steering (GeoDNS/anycast + gateway routing by city). Async cross-region replication for failover. Every dependency has load shedding, deadlines and retry budgets — at this scale a 1% retry storm is 10K extra req/s. And cost becomes a design input: per-request CPU, cross-AZ traffic, Kafka retention.'),
      G('Each step names the <i>first</i> thing that breaks and the cheapest fix, with numbers. That\'s the difference between a journey and a buzzword list.'),
      B('"At 1M req/s we use microservices, Kubernetes, Kafka and Cassandra." — technologies without bottlenecks or reasons.'),
      I('Going from 10K to 100K, what breaks first for location specifically?'),
      C('Ingest fan-in at the location service is easy (stateless, horizontal). The first real break is <b>geo-shard skew</b> — the busiest city shard saturates long before average utilization is high — and the <b>Kafka producer</b> path if keyed badly (hot partitions). Second is the <b>fan-out to riders</b> watching cars: each update for an on-trip driver goes to one rider, which is fine, but "nearby cars" views multiply reads per cell.'),
      I('How do you know what breaks next before it breaks?'),
      C('Capacity model per service: requests/s per core at SLO latency, measured by load tests (and production "squeeze" tests that shift traffic onto fewer instances until latency bends). Track headroom = (capacity at SLO − peak) / peak per service and per shard, with forecasts from trip growth. The USE method (utilization, saturation, errors) on every resource; saturation signals (queue depth, connection pool waits, Kafka consumer lag) predict failure before errors do.'),
      I('At 1M req/s, what does the load-balancing tier look like?'),
      C('Layered: anycast/GeoDNS steers users to the nearest healthy region; L4 load balancers (ECMP across many instances, connection-level, very cheap per packet) spread TCP/QUIC connections onto an L7 fleet (TLS termination, HTTP/2, routing by path/city, auth offload). L7 scales horizontally — at ~20–50K rps per instance that\'s a few dozen instances per region plus headroom. Long-lived push connections go to a separate gateway fleet so a reconnect storm can\'t starve API traffic.'),
      I('And Kafka at that scale — where does it break?'),
      C('Common breakpoints: (1) <b>hot partitions</b> from skewed keys (key by driver_id, not city); (2) <b>consumer lag</b> when a consumer group can\'t keep up — parallelism is capped by partition count, so over-partition up front; (3) broker disk/network during catch-up reads after an outage (lagging consumers read from disk, evicting page cache); (4) too many partitions per broker hurting controller failover. Separate clusters per criticality: the location firehose shouldn\'t share brokers with payment events.'),
      I('Where would you deliberately NOT scale?'),
      C('Admin/back-office, onboarding, support tooling — keep them simple on a single DB with replicas. Payments throughput is low (~hundreds/s) — optimize it for <b>correctness</b>, not scale. Over-engineering the low-QPS parts costs headcount and incidents.'),
      I('What does the org look like at each stage?'),
      C('1 team → monolith. ~10 teams → domain services with owned data, a platform team for infra. ~100 teams → platform abstractions (service mesh, schema-ed RPC, standard storage tiers, deploy safety) and an architecture that lets teams ship independently — Uber publicly described reorganizing ~2,000+ microservices into domains (DOMA) for this reason.'),
      I('Cost at 1M req/s — what\'s the biggest lever?'),
      C('Usually: (1) right-sizing and autoscaling stateless tiers to actual diurnal curves (peaks are ~3× troughs), (2) cross-AZ/cross-region data transfer — keep chatty services zone-local, (3) storage tiering — hot OLTP small, history in the lake, (4) fewer redundant copies of the location stream. Always measured against SLOs so cost cuts don\'t become incidents.'),
      G('Org and cost considerations are explicit staff rubric items; mentioning them unprompted is rare and noticed.'),
    ],
    diagram: `
  req/s   first thing that breaks              cheapest fix
  ──────  ───────────────────────────────────  ──────────────────────────────────────────
  1–100   nothing (don't over-build)           monolith + Postgres + backups + 1 replica
  1K      app CPU, DB connections              stateless app fleet + LB + PgBouncer; pings out of DB
  10K     DB primary (writes), read load       replicas + cache, split DBs by domain, Kafka for side effects
  100K    single primary per domain, sockets   shard trip store, geo-sharded index, push gateway, partitions
  1M      region capacity, blast radius, cost  multi-region cells, city homing, shedding, retry budgets`,
    caption: 'Each order of magnitude has one dominant bottleneck. Name it, measure it, fix it cheaply.',
    rubric: [
      ['Numbers', 'per-node capacities (app ~1–5K rps, LB tens of K, ~50–100K sockets/gateway node), partition throughput.'],
      ['Trade-offs', 'simplicity first; replicas vs read-your-writes; where not to scale.'],
      ['Failure modes', 'replica lag, hot partitions, shard skew, retry amplification at scale.'],
      ['Operability', 'capacity models, squeeze tests, headroom tracking, saturation metrics.'],
      ['Org / rollout', 'team topology per stage, platform team, domain architecture.'],
    ],
    redFlags: ['Microservices/Kafka at 100 req/s', 'No numbers for per-node capacity', 'Ignoring replica lag', 'Treating every component as needing the same scale'],
    twoMore: ['Squeeze testing in production', 'Cell-based architecture to bound blast radius', 'Diurnal autoscaling and pre-warming before known peaks (New Year\'s Eve)'],
    links: ['scaling-journey', 'application-scaling', 'database-scaling', 'caching-and-queues'],
  });

  DEEP.push({
    key: 'D',
    label: 'D · Database scaling',
    title: 'Deep dive D — Trip store: sharding, consistency, resharding, hot shards',
    context: 'The interviewer wants a sharding key justified by access patterns, a credible read-your-writes story, a zero-downtime resharding plan and a hot-shard answer.',
    lines: [
      I('The trip store needs sharding. What\'s your key?'),
      C('Start from access patterns: (1) by <code>trip_id</code> — all state transitions, very hot; (2) rider\'s active trip and history; (3) driver\'s active trip and earnings history; (4) city-level ops queries. Options: <ul><li><b>hash(trip_id)</b>: uniform, transitions single-shard; history queries need a secondary index.</li><li><b>rider_id</b>: rider history local; driver queries scatter.</li><li><b>city_id</b>: data residency and failover by city are natural, but NYC is one giant hot shard.</li></ul> I choose <b>trip_id</b> as the shard key (with region/city encoded in the id for routing), plus <b>secondary index tables</b> <code>rider_trips(rider_id, created_at, trip_id)</code> and <code>driver_trips</code> sharded by their own keys, maintained asynchronously from the trip event stream.'),
      I('Asynchronously? So the rider might not see their trip in history.'),
      C('For history, a few seconds of lag is acceptable. For the <b>active trip</b>, the app holds the trip_id returned by the create call and reads by id — strongly consistent. That\'s why the critical path never uses the secondary index.'),
      G('Separates strongly consistent point reads from eventually consistent list reads, and justifies the lag per use case.'),
      I('How many shards?'),
      C('Use a <b>fixed, large number of logical shards</b> (e.g., 4,096 — Uber\'s Schemaless used a fixed shard count mapped onto physical MySQL clusters) mapped to a smaller number of physical clusters. Growth = move logical shards between clusters, never re-hash keys. Sizing: 40 GB/day × 365 ≈ 15 TB/yr; with replication ×3 ≈ 45 TB; keep hot OLTP to ~1 year and tier older trips to cheaper storage.'),
      B('"hash(trip_id) % N servers" — changing N remaps almost every key; resharding becomes a full migration.'),
      I('Read-your-writes with replicas?'),
      C('Trip state reads go to the shard leader (cheap point lookups). For replica reads (history, receipts) use a session token carrying the last write\'s commit position; the replica serves only if it\'s caught up, else forwards to the leader. Monitor replica lag as an SLO input.'),
      I('One logical shard is hot. Why, and what do you do?'),
      C('With hash(trip_id) a hot shard is rare — usually it\'s a bug (a non-random id generator, e.g., time-prefixed ids clustering), a hot <i>secondary</i> key (a fleet account with 50K drivers on one rider_id-like key), or a noisy scan job. Diagnose with per-shard QPS and top-keys sampling. Fixes: fix id randomness; split the logical shard; for hot secondary keys add a salt (<code>fleet_id#bucket</code>) and fan-in on read; throttle background jobs.'),
      I('Migrate trips from a single Postgres to the sharded store with zero downtime.'),
      C('<ol><li><b>Dual-write</b> behind a flag: Postgres stays source of truth; writes also go to the new store (async via CDC/outbox is safer than in-request dual writes).</li><li><b>Backfill</b> historical rows with idempotent upserts by version.</li><li><b>Verify</b>: continuous diff job comparing row hashes; shadow-read on a sample of live reads and log mismatches.</li><li><b>Flip reads</b> per city with a kill switch.</li><li><b>Flip source of truth</b> — new store primary, CDC back to Postgres for rollback.</li><li>Decommission after a stable period.</li></ol> Every step reversible, ramped per city, with mismatch rate as the gate metric.'),
      G('Reversible, observable, ramped steps with an explicit gate metric — exactly the operational maturity staff interviews probe.'),
      I('In-request dual writes — why not?'),
      C('The two writes can\'t be atomic: if the second fails you must retry or roll back, and partial failures produce silent divergence. CDC from the source of truth (or an outbox) gives ordered, replayable, at-least-once replication; idempotent upserts by version make it safe.'),
      I('SQL or NoSQL for the trip store?'),
      C('The requirement is: per-key strong consistency, conditional updates (CAS on version), secondary indexes, high write throughput, horizontal scale. Sharded MySQL/Postgres (Uber built Schemaless and later Docstore on MySQL), Spanner/CockroachDB-style NewSQL, or Cassandra with LWT for CAS all can work. I\'d pick a sharded relational store with a sharding layer — mature operations, transactions within a shard for the outbox pattern.'),
      I('Cross-shard transactions?'),
      C('Avoid them by design: a trip transition touches one trip row + its outbox row on the same shard. Cross-entity workflows (trip ↔ payment ↔ driver earnings) are sagas over events, not 2PC.'),
      I('Schema changes on 4,096 shards?'),
      C('Online schema change tooling (gh-ost/pt-osc-style or native online DDL), rolled per cluster with throttling on replica lag; additive changes first (expand), code switch, then contract. Or store a schemaless JSON body with typed indexed columns to minimize DDL.'),
      I('A rider invokes the right to be deleted (GDPR). Your append-only, sharded, replicated, lake-backed world?'),
      C('Separate PII from trip facts: trips reference rider_id; PII lives in a user-profile store that can be deleted or crypto-shredded (per-user encryption key destroyed → every copy in backups and the lake becomes unreadable). Trips are retained in pseudonymised form where law requires (tax, safety). The lake needs record-level deletes (Hudi-style upserts/deletes) or the same crypto-shredding approach. Deletion is a workflow with an audit trail and an SLA.'),
      I('Backups and restore at this size?'),
      C('Per-cluster snapshots + binlog/WAL archival for PITR; restore drills regularly with a measured RTO. Logical corruption (bad deploy writes garbage) is the scary case — PITR per shard plus the event log to replay.'),
    ],
    diagram: `
   trip_id = <region:4b><city:12b><random:48b>  ──hash──▶ logical shard (0..4095)
                                                           │ placement map (versioned)
                                     ┌──────────────┬──────┴───────┬──────────────┐
                                     ▼              ▼              ▼              ▼
                                cluster A      cluster B      cluster C      cluster D
                                (shards 0-1023)  …              …              …
   trip-events (outbox → Kafka) ──▶ rider_trips index (by rider_id), driver_trips index (by driver_id)

   Migration: dual-write(CDC) → backfill → verify(diff+shadow) → flip reads → flip SoT → decommission`,
    caption: 'Fixed logical shards decouple data placement from key hashing; secondary indexes are async projections.',
    rubric: [
      ['Numbers', '15 TB/yr raw, ×3 replication, 4,096 logical shards, ~700 creates/s + transitions.'],
      ['Trade-offs', 'trip_id vs rider_id vs city_id keys; sync vs async secondary indexes.'],
      ['Failure modes', 'replica lag, hot shards from bad ids, dual-write divergence, logical corruption.'],
      ['Operability', 'per-shard metrics, diff jobs, online schema change, restore drills.'],
      ['Org / rollout', 'per-city ramp, kill switches, expand/contract migrations.'],
    ],
    redFlags: ['hash % N with physical N', 'Synchronous in-request dual writes', 'Cross-shard 2PC on the hot path', 'Cutting over without a verification phase'],
    twoMore: ['Id design (embed region for routing, avoid time-prefix hotspots)', 'Tiering cold trips to the lake', 'Docstore/Schemaless lineage at Uber'],
    links: ['database-scaling', 'trip-lifecycle', 'api-data-model'],
  });

  DEEP.push({
    key: 'E',
    label: 'E · Real-time push',
    title: 'Deep dive E — Real-time push to millions of devices',
    context: 'Offers to drivers and live car positions to riders need a push channel. The interviewer probes connection management, routing a message to the right socket, ordering, and the dreaded reconnect storm.',
    lines: [
      I('How does an offer get to a driver\'s phone within a second?'),
      C('Persistent connection from each app to a <b>connection gateway</b> fleet (WebSocket, or gRPC bidirectional streaming over HTTP/2; Uber has publicly described its push platform RAMEN moving to gRPC streams). The gateway authenticates once, registers <code>user_id → gateway_node, conn_id</code> in a <b>connection registry</b>. To push: dispatch calls the push service → registry lookup → forward to that gateway node → write to the socket. If the app is backgrounded/disconnected, fall back to APNs/FCM with a "wake and sync" payload.'),
      I('Numbers.'),
      C('~1M drivers + a few million riders with the app foregrounded → say <b>5M concurrent connections</b> at peak (assumption). With TLS and buffers ~20–50 KB per connection, ~50–100K connections per node → <b>~50–100 gateway nodes globally</b> at steady state, ×2 for AZ/region headroom. Message rate: on-trip driver location to rider ≈ 800K trips / 4 s ≈ <b>200K msgs/s</b>, plus offers and state events.'),
      I('Registry — what store, what consistency?'),
      C('A sharded in-memory KV (Redis-like) with TTL refreshed by heartbeats, or route deterministically: hash(user_id) → gateway node via consistent hashing so no registry lookup is needed (but then the LB must route the connection to the right node, which is harder with mobile networks). I prefer the registry: flexible placement, lookups are ~1 ms. Stale entries (node died) are detected by the forward failing → fall back to push notification + delete entry.'),
      I('Ordering and delivery guarantees?'),
      C('Per-user <b>sequence numbers</b>; at-least-once delivery with client ACKs for important messages (offers, trip state); the client dedupes by seq and, on a gap, calls a <b>sync endpoint</b> to fetch current state. For location updates, only the latest matters — no ACK, drop stale. Design principle: <b>push is a hint, state is pulled</b> — the client can always reconcile from the source of truth.'),
      G('"Push is a hint; the API is the source of truth" makes every delivery failure recoverable.'),
      I('You deploy the gateway fleet. What happens?'),
      C('If you kill nodes abruptly, every connection on them reconnects at once — <b>reconnect storm</b>: TLS handshakes are CPU-expensive, auth service gets hammered, the registry churns. Mitigations: <b>drain</b> (stop accepting, send a "reconnect in X s" control frame with jittered X spread over minutes), roll a small % of nodes at a time, client <b>exponential backoff with full jitter</b>, TLS session resumption, and a short-lived resume token so reconnect skips full auth.'),
      B('"Clients just reconnect immediately when disconnected." — synchronizes millions of clients into a thundering herd.'),
      I('A whole AZ\'s gateways fail — 1.5M connections reconnect within 10 s.'),
      C('Admission control at the gateway: cap new handshakes/s per node and return a retry-after; prioritize drivers on trip and drivers available (offers are revenue) over idle riders; clients that can\'t connect degrade to polling at a slow interval. Capacity: each AZ\'s share must be absorbable by the others (N+1 AZ headroom).'),
      I('Mobile networks: NAT timeouts, flaky LTE?'),
      C('Heartbeats every ~25–30 s keep NAT mappings alive (many carrier NATs drop idle TCP after a few minutes); detect dead connections server-side with a missed-heartbeat timeout; app-level reconnect on network change. Trade-off: heartbeat frequency vs battery.'),
      I('How do you push the driver\'s location to the rider efficiently?'),
      C('Kafka <code>driver-locations</code> → tracking service, which keeps <code>driver_id → rider_id</code> for active trips (from trip events) and forwards each ping to the rider\'s connection, throttled to ~1/s with client-side interpolation. Don\'t route through the trip DB.'),
      I('What about "nearby cars" on the home screen for millions of riders?'),
      C('That\'s a read, not a push: client polls every ~5–10 s with its viewport; server answers from a per-cell, ~2–5 s-cached snapshot (cars per cell, coarsened positions for privacy). Push for millions of idle viewers would be wasteful.'),
      I('Offers and location updates on the same connection — any problem?'),
      C('Head-of-line blocking and priority: a burst of location frames must not delay an offer that expires in 15 s. Use per-message priorities in the gateway send queue (offers and trip state first, location coalesced — keep only the latest per driver), and bound per-connection queue size, dropping stale location frames first. With HTTP/2 or gRPC streams you can also use separate streams per class.'),
      I('Security — how do you stop someone from subscribing to another rider\'s driver location?'),
      C('Authorisation at subscribe time and at fan-out: the tracking service only forwards driver D\'s location to the rider_id bound to D\'s active trip (from trip state), and only while the trip is in an active state; tokens are short-lived and bound to the device; positions shown pre-match are coarsened. Rate-limit and audit any internal tool that can watch arbitrary drivers.'),
      I('Observability for this tier?'),
      C('Connections per node, handshake rate, push end-to-end latency (server send → client ACK) p50/p99, delivery success rate, fallback-to-APNs rate, reconnect rate. Alert on delivery SLO burn, not on node CPU.'),
    ],
    diagram: `
  dispatch ──▶ push svc ──lookup──▶ registry (user → gw node, conn, ttl)
                  │
                  └──forward──▶ gw-17 ──socket──▶ driver phone  ──ACK(seq)──▶ gw-17
                       (miss) └──▶ APNs/FCM "wake & sync"  ──▶ app calls GET /sync

  deploy: drain(gw-17) → control frame "reconnect in rand(0..120s)" → clients backoff+jitter
  storm guard: max handshakes/s per node, priority: on-trip > available drivers > riders`,
    caption: 'Push is a hint; state is pulled. Drain with jitter; cap handshakes.',
    rubric: [
      ['Numbers', '~5M connections, 50–100K per node, ~200K location msgs/s, heartbeat ~30 s.'],
      ['Trade-offs', 'registry vs deterministic routing; ACKed vs fire-and-forget by message type; heartbeat vs battery.'],
      ['Failure modes', 'reconnect storms, stale registry entries, NAT timeouts, gaps in seq.'],
      ['Operability', 'end-to-end push latency SLO, drain-based deploys, handshake admission control.'],
      ['Org / rollout', 'shared push platform owned by one team with per-product priorities.'],
    ],
    redFlags: ['Pushing through the trip DB', 'Immediate reconnect without jitter', 'Assuming push delivery is reliable', 'Push for idle "nearby cars" viewers'],
    twoMore: ['Message priorities and per-user rate limits', 'Resume tokens to skip full auth on reconnect', 'Using QUIC/HTTP3 for connection migration across networks'],
    links: ['realtime-communication', 'reliability-observability'],
    scenario: {
      title: 'Reconnect storm after a gateway deploy',
      severity: 'high',
      context: 'A gateway release restarts 20% of nodes at once. ~1M clients reconnect within seconds.',
      symptoms: ['Auth service p99 2 s, error rate 30%', 'Handshake CPU pegged on remaining gateways', 'Drivers miss offers; match rate drops 15% for 10 minutes'],
      rootCause: 'Abrupt restarts without draining; clients reconnect immediately with no jitter; every reconnect does a full auth.',
      impact: 'Missed offers and stale trip state across many cities simultaneously.',
      solutions: [
        { name: 'Drain + jittered reconnect', how: 'Stop accepting, send control frame with a random reconnect delay over 2–5 min, roll ≤5% of nodes per step.', pros: ['Smooths load'], cons: ['Slower deploys'], when: 'Every planned restart.' },
        { name: 'Client backoff with full jitter', how: 'delay = random(0, min(cap, base·2^attempt)).', code: { lang: 'js', title: 'Client reconnect', code: "function nextDelay(attempt) {\n  const cap = 60000, base = 500;\n  return Math.random() * Math.min(cap, base * 2 ** attempt); // full jitter\n}" }, pros: ['Protects against unplanned failures too'], cons: ['Some clients wait longer'], when: 'Always.' },
        { name: 'Handshake admission control + resume tokens', how: 'Cap new TLS handshakes/s per node, return retry-after; accept a short-lived resume token so auth is a local signature check.', pros: ['Bounds blast radius'], cons: ['Token revocation complexity'], when: 'Large fleets.' },
      ],
      takeaway: 'Any event that disconnects many clients at once will synchronize them — add jitter at both ends and cap admission.',
    },
  });

  /* ================================================================== */
  /* PART 3 — Deep dives F–J                                             */
  /* ================================================================== */
  DEEP.push({
    key: 'F',
    label: 'F · Surge pipeline',
    title: 'Deep dive F — Surge pricing pipeline',
    context: 'Surge is a streaming-analytics problem with a correctness twist: the price the rider sees must be the price they pay. Expect pushback on windowing, smoothing, staleness and manipulation.',
    lines: [
      I('How do you compute surge?'),
      C('Per area and time window, compare <b>demand</b> (requests + app-opens with intent, i.e., quote requests) with <b>supply</b> (available drivers, plus drivers about to free up). Pipeline: Kafka topics (quotes, requests, driver-state/locations) → stream processor (Flink-style) aggregates per <b>H3 cell (res ~7–8)</b> per sliding window (e.g., 2–5 min, sliding every 30–60 s) → pricing model maps the supply/demand ratio (plus ETA, conversion) to a multiplier → <b>smoothing</b> → publish versioned multipliers to a low-latency KV read by the quote service.'),
      I('Why not just demand/supply per cell?'),
      C('Raw ratios are noisy: at res 8 a cell may have 2 drivers and 3 requests — a single event swings the price. Smoothing: <b>spatial</b> (blend with k-ring neighbours, or compute at res 7 and interpolate), <b>temporal</b> (EWMA, max step change per interval), and <b>hysteresis</b> (different thresholds for raising vs lowering) to avoid flapping. Also cap the multiplier by policy and regulation.'),
      I('Event time or processing time?'),
      C('Event time with watermarks — mobile events arrive late (tunnels, reconnects). Allow bounded lateness (~30 s), drop/side-output later events; surge is a control signal so slight inaccuracy is fine, but <b>processing-time windows would make surge depend on Kafka lag</b>, which is exactly wrong during incidents.'),
      G('Ties a streaming semantic choice to a failure mode (lag-induced price swings).'),
      I('The rider saw 1.8× but surge drops to 1.2× before they hit Request. What do they pay?'),
      C('1.8× — or, more precisely, the <b>quote</b> they accepted. The quote service returns <code>{quote_id, fare, multiplier, expires_at}</code> signed (HMAC) or stored with a TTL (~2–5 min). Trip creation references the quote; the trip service verifies signature + expiry and locks the price. If expired, re-quote and show the new price. This makes surge changes and pricing consistent from the user\'s perspective without any distributed transaction.'),
      I('And if the surge pipeline stops publishing?'),
      C('The quote service reads multipliers with a version timestamp. If data is older than a staleness threshold (e.g., 5 min), degrade: decay towards 1.0× or hold last value with a cap — a business decision (revenue vs fairness) that should be pre-agreed and encoded, not decided during the incident. Alert on publication freshness per city.'),
      I('Drivers coordinate going offline to trigger surge. Thoughts?'),
      C('Supply manipulation is a known issue for surge-style systems. Signals: synchronized offline transitions in a cell, drivers going offline but staying stationary nearby. Mitigations: compute supply including recently-offline-but-nearby drivers, rate-limit multiplier increases, anomaly detection per cell, and policy enforcement. Design should make the input robust rather than trusting raw counts.'),
      I('Throughput of the pipeline?'),
      C('Inputs: ~7K quotes/s peak, ~700 requests/s, ~250K location pings/s (but surge needs supply <i>counts</i> per cell — better to consume the driver-state change stream or sample, not every ping). Aggregation state: cells × windows — ~a few million active res-8 cells globally is small. The heavy part is the location stream; pre-aggregate driver counts per cell in the geo-index service and emit every 10 s instead.'),
      I('How do you key and partition the stream?'),
      C('Key by city (or res-5 parent cell) so all cells of an area — and their neighbours for spatial smoothing — are on the same task. Hot city? Sub-partition by res-6 parent and do the neighbour blend in a second stage.'),
      I('How do you test a new surge model?'),
      C('Offline backtests on replayed demand don\'t capture behavioural response (riders wait, drivers reposition). So: <b>switchback experiments</b> by city × time slice, with guardrails on completion rate, rider conversion, driver earnings, ETA. Rider-level A/B is biased because both arms share drivers and surge itself moves drivers.'),
      I('Where is surge shown to drivers?'),
      C('A heatmap via the same multiplier store, coarsened (res 7), refreshed every ~1 min — it\'s a signal to reposition. Note the feedback loop: showing surge moves supply, which lowers surge; smoothing and hysteresis prevent oscillation (drivers chasing a moving target).'),
      I('Consistency between the multiplier shown on the driver heatmap and the rider quote?'),
      C('Both read the same versioned publication; the driver map is coarser and slightly delayed, which is acceptable. What must be exact is the rider\'s fare = the quote. Driver earnings are computed from the trip\'s locked quote, so both sides agree on that trip.'),
      I('Regulators cap surge during emergencies. How?'),
      C('Policy layer after the model: per-city/area caps with effective time windows, configured by ops with audit logs, applied in the publisher and re-checked at quote time. Feature-flag style config with review, because a wrong cap is a revenue incident and a wrong uncap is a PR/regulatory incident.'),
    ],
    diagram: `
  quotes ─┐
  requests┼─▶ Kafka ─▶ stream job (key=city) ─▶ per-cell window agg ─▶ model ─▶ smooth ─▶ policy caps
  supply ─┘            event-time, watermark      demand, supply, ETA     ratio→x   EWMA,k-ring  per city
  (counts/10s)                                                                       │
                                                                         publish v=123, ts ─▶ multiplier KV
  rider: GET quote ─▶ quote svc reads KV (check freshness) ─▶ {quote_id, fare, x, exp, sig}
  rider: POST trip {quote_id} ─▶ trip svc verifies sig+exp ─▶ fare locked on the trip`,
    caption: 'The pipeline is eventually consistent; the quote makes the price the user sees exactly the price they pay.',
    rubric: [
      ['Numbers', 'window 2–5 min sliding 30–60 s; quotes ~7K/s; quote TTL ~2–5 min; staleness threshold.'],
      ['Trade-offs', 'cell resolution vs noise; event vs processing time; smoothing vs responsiveness.'],
      ['Failure modes', 'pipeline stall, Kafka lag, oscillation, manipulation, expired quotes.'],
      ['Operability', 'freshness per city, pre-agreed degraded behaviour, audited caps.'],
      ['Org / rollout', 'switchback experiments, policy/regulatory review process.'],
    ],
    redFlags: ['Recomputing price at trip creation', 'Processing-time windows', 'No staleness handling', 'Rider-level A/B for pricing'],
    twoMore: ['Forecast-based (predictive) surge vs reactive', 'Upfront pricing vs multiplier display', 'Fairness and transparency constraints'],
    links: ['surge-pricing', 'data-ml-platform', 'caching-and-queues'],
  });

  DEEP.push({
    key: 'G',
    label: 'G · Trip & payments correctness',
    title: 'Deep dive G — Trip state & payments correctness',
    context: 'Money and state correctness: the interviewer wants idempotency at every boundary, an outbox instead of dual writes, sagas instead of 2PC, and a crisp answer to "how do you never double-charge?".',
    lines: [
      I('Rider taps Request, the network drops, the app retries. Two trips?'),
      C('No: the client generates an <b>Idempotency-Key</b> (UUID) per user intent and sends it on every retry. Trip service does <code>INSERT INTO idempotency(key, rider_id, request_hash, response) … ON CONFLICT DO NOTHING</code> in the same transaction as the trip insert; a retry with the same key returns the stored response. Same key with a different body → 422. Keys expire after ~24 h.'),
      I('Trip completes. How does payment get triggered reliably?'),
      C('<b>Transactional outbox</b>: in the same DB transaction that moves the trip to <code>COMPLETED</code> (CAS on version), insert an outbox row <code>{event_id, trip_id, type: TRIP_COMPLETED, payload}</code>. A relay (polling or CDC) publishes to Kafka; consumers are idempotent by event_id. This avoids the dual-write bug where the DB commits and the Kafka publish fails (or vice versa).'),
      B('"After updating the trip, call payments.charge() and publish to Kafka." — any crash between the steps loses or duplicates the charge.'),
      G('Names the dual-write problem and the standard fix, and makes consumers idempotent because the relay is at-least-once.'),
      I('Payment service consumes TRIP_COMPLETED. Walk me through charging.'),
      C('A <b>saga</b>: (1) at request time, async <b>authorization hold</b> for the quoted amount (+ buffer); (2) on completion, compute final fare from the locked quote + actual distance/time adjustments; (3) <b>capture</b> against the auth with idempotency key = <code>hash(trip_id, "capture", attempt_purpose)</code> passed to the PSP; (4) on success write <b>double-entry ledger</b> entries (rider payable, driver earnings, Uber fee, taxes) — append-only; (5) on failure, retry with backoff → alternate payment method → mark as debt and restrict future requests. Compensations: void auth if trip cancelled, refund if adjusted later.'),
      I('The PSP call times out. Did we charge or not?'),
      C('<b>Unknown</b> is a first-class state. Never blindly retry with a new key. Retry with the <b>same</b> idempotency key (PSPs dedupe on it), or query the PSP by our reference before retrying. The payment record moves <code>PENDING → UNKNOWN → (SUCCEEDED|FAILED)</code> via reconciliation. Final safety net: daily reconciliation against PSP settlement files, flagging mismatches.'),
      G('Treating timeouts as "unknown" rather than "failed" is the single most important payments insight.'),
      I('Where exactly could a double charge still happen?'),
      C('(1) Idempotency key regenerated per retry (bug) → the PSP sees two different charges; (2) two consumers process the same event concurrently before the dedupe record commits → guard with a unique constraint on <code>(trip_id, charge_type)</code> in the payments DB, so the second insert fails; (3) manual ops "re-charge" tools bypassing the state machine; (4) fare adjustment flows that capture instead of incremental capture/refund. Each needs a structural guard, not just careful code.'),
      I('Exactly-once with Kafka?'),
      C('End-to-end exactly-once <i>delivery</i> across external systems isn\'t achievable; I aim for <b>exactly-once effects</b>: at-least-once delivery + idempotent processing (dedupe table keyed by event_id or natural key, written in the same transaction as the effect). Kafka transactions help within Kafka-to-Kafka pipelines but not for a PSP call.'),
      I('Trip state machine — what stops illegal transitions, e.g., COMPLETED → DRIVER_ARRIVED?'),
      C('The transition table is code-reviewed data; every update is a CAS on <code>(state, version)</code>; illegal transitions are rejected with 409 and logged as a client bug metric. Late events (driver app offline then sends "arrived" after "started") are ignored if they would go backwards, but recorded for analytics.'),
      I('Clock skew: driver phone says trip started at 10:00:05, server says 10:00:20.'),
      C('Server time is authoritative for state transitions and billing windows; device time is kept as metadata. For fare time/distance, compute from server-received GPS trail (with device-relative deltas, which are reliable even if absolute clock is off). Monotonic sequence numbers order events from one device.'),
      I('Ledger design?'),
      C('Append-only, double-entry: every movement is a balanced set of entries (sum = 0) with an immutable transaction id; balances are derived (and cached/snapshotted). Corrections are new reversing entries, never updates. Partition by account; reconciliation jobs verify invariants (sum of all entries = 0, balances match snapshots).'),
      I('Rider cancels at the same moment the driver taps "Arrived". Who wins, and is there a cancellation fee?'),
      C('Both are transitions on the same trip row, so the CAS serialises them: whichever commits first wins; the other gets 409 and re-syncs. The fee policy is evaluated on the committed state and server timestamps (e.g., fee only if cancelled after the driver arrived or after a grace period). Both apps re-render from the authoritative state pushed afterwards. Edge cases go to support with a full event timeline.'),
      I('Payments provider is down in one country for an hour.'),
      C('Don\'t block trips: let trips complete, queue captures (auth may have been done earlier), possibly allow trips without a fresh auth for riders with good history (risk-scored), and drain the queue with rate limiting when the PSP recovers — avoiding a retry storm on their recovery. Multi-PSP routing where available.'),
      I('How do you prove correctness to finance?'),
      C('Daily reconciliation: our ledger vs PSP settlement vs bank; every trip completed has exactly one capture or a documented exception; dashboards for unknown/pending age; audit logs for manual actions. Correctness is an operational process, not just code.'),
    ],
    diagram: `
  POST /trips (Idempotency-Key K) ─▶ tx{ insert idem(K) ; insert trip ; insert outbox(TRIP_REQUESTED) }
  driver completes ─▶ tx{ CAS trip ON_TRIP→COMPLETED v→v+1 ; insert outbox(TRIP_COMPLETED, event_id) }
  outbox relay (CDC) ─▶ Kafka ─▶ payments consumer (dedupe event_id)
      ─▶ capture(auth, amount, idem=hash(trip,"capture")) ─▶ PSP
            ok      ─▶ ledger: rider -X | driver +0.75X | fee +0.2X | tax +0.05X   (sum = 0)
            timeout ─▶ state UNKNOWN ─▶ query PSP / retry SAME key ─▶ reconcile
            decline ─▶ retry alt method ─▶ debt + block next request`,
    caption: 'Idempotency at every hop + outbox + saga + reconciliation = no lost or double charges.',
    rubric: [
      ['Numbers', 'idempotency TTL ~24 h, ~hundreds of captures/s (low QPS, high correctness).'],
      ['Trade-offs', 'saga vs 2PC; auth at request vs at completion; blocking vs not blocking trips on PSP outage.'],
      ['Failure modes', 'timeouts (unknown), concurrent consumers, regenerated keys, manual tools.'],
      ['Operability', 'reconciliation, unknown-state ageing dashboards, audit logs.'],
      ['Org / rollout', 'finance/compliance stakeholders; country-specific PSPs and regulation.'],
    ],
    redFlags: ['Calling the PSP inside the trip transaction', 'Retrying a timed-out charge with a new key', 'Claiming exactly-once delivery', 'Mutable ledger balances'],
    twoMore: ['Incremental authorization for long trips', 'Tipping as a separate charge after completion', 'Split fares and multi-party ledgers'],
    links: ['payments-ledger', 'trip-lifecycle', 'staff-hard-questions'],
    scenario: {
      title: 'Double charges after PSP timeouts',
      severity: 'critical',
      context: 'The PSP slows down; capture calls time out at 3 s although many succeed at 4–5 s on the PSP side. The worker retries.',
      symptoms: ['Support tickets: "charged twice"', 'Ledger shows one capture, PSP settlement shows two', 'Spike in capture retries'],
      rootCause: 'The retry path generated a new idempotency key per attempt, so the PSP treated retries as new charges.',
      impact: 'Customer harm, refunds, regulatory exposure.',
      solutions: [
        { name: 'Deterministic idempotency key', how: 'Key derived from (trip_id, operation); stored before the first attempt; reused for all retries.', code: { lang: 'python', title: 'Capture with stable key', code: "key = f\"cap:{trip_id}:v1\"\nrec = payments.get_or_create(trip_id=trip_id, op='capture', idem_key=key)\nif rec.state in ('SUCCEEDED', 'FAILED'):\n    return rec\ntry:\n    res = psp.capture(auth_id, amount, idempotency_key=key, timeout=3)\n    rec.mark(res.status)\nexcept Timeout:\n    rec.mark('UNKNOWN')  # reconciler will query PSP by key" }, pros: ['Retries are safe by construction'], cons: ['Must persist the key before the call'], when: 'Always.' },
        { name: 'Unknown-state reconciler', how: 'A job queries the PSP by reference for UNKNOWN records older than N seconds and resolves them.', pros: ['Handles every ambiguous outcome'], cons: ['Adds latency to final state'], when: 'Any external money movement.' },
      ],
      takeaway: 'A timeout is not a failure. Persist intent with a stable key, then resolve unknowns by querying, not by re-sending.',
    },
  });

  DEEP.push({
    key: 'H',
    label: 'H · Multi-region failover',
    title: 'Deep dive H — Multi-region failover without losing in-flight trips',
    context: 'The interviewer will push on what "active-active" really means for a marketplace, what happens to in-flight trips, split brain, and how much capacity you must hold in reserve.',
    lines: [
      I('A whole region goes down. What happens to riders in cities served by it?'),
      C('Each city has a <b>home region</b> where its matching and trip writes happen (marketplaces are local; matching needs a single consistent view of drivers in an area). Regions are active-active <i>across different cities</i>. Trip and driver state replicates asynchronously to a designated <b>backup region</b>. On failover, the city\'s home moves to the backup: gateways route its traffic there, the backup\'s matcher takes ownership of the city\'s partitions, and the geo index rebuilds from live pings within seconds.'),
      I('Asynchronous replication means you lose the last few seconds of trip writes. Acceptable?'),
      C('For new requests, yes — the app retries with the same idempotency key. For <b>in-flight trips</b> we need more. Uber has publicly described using the <b>driver app as a backup store</b> of in-flight trip state: the server periodically sends an encrypted state digest to the driver phone; after failover, the new region asks the phone and restores the trip. Alternatively: synchronous cross-region replication only for state transitions (few per trip, ~tens of ms extra latency) while location stays async. I\'d combine both: sync-replicated transitions for durability, device state for continuity.'),
      G('Knows the RPO trade-off explicitly and offers a hybrid with costs (cross-region latency on a few writes vs. losing trips).'),
      I('Who decides to fail over, and how do you avoid split brain?'),
      C('Detection is automated (health from multiple vantage points, not a single probe); the <b>decision</b> for a full region is usually human-confirmed with a runbook, because false-positive failovers are expensive. Split-brain prevention: city ownership is a <b>lease with an epoch</b> stored in a globally consistent store (Spanner/etcd-quorum across ≥3 regions). The new home increments the epoch; all writes carry the epoch and storage rejects stale epochs, so a partitioned old region can\'t keep writing trips.'),
      I('The old region comes back with some writes the new region never saw.'),
      C('Fenced writes after the epoch change were rejected, so divergence is limited to the async-replication window before failover. Reconcile: replay the old region\'s unreplicated log into a reconciliation job; per trip, apply only if the trip\'s version/state is behind; conflicts go to a manual/automated resolution queue (e.g., fare recompute). Money operations are idempotent, so replays don\'t double-charge.'),
      I('How much spare capacity do you need?'),
      C('With N active regions sharing load evenly, losing one moves 1/N of the load onto N−1 regions. Each must run at ≤ <b>(N−1)/N</b> of capacity at peak: 2 regions → ≤50%, 3 → ≤67%, 4 → ≤75%. Plus warm-up: caches cold, autoscaling lag, connection storms — so either pre-provisioned headroom or tested fast scale-up. Cost vs RTO is a business decision.'),
      I('Drivers\' connections — 2M sockets move at once.'),
      C('Clients get a region hint via DNS/edge or a control message; reconnects with jittered backoff; gateways in the backup region admission-control handshakes and prioritize on-trip drivers. Expect minutes of degraded experience; make sure the order is: trips in progress, then available drivers, then idle riders.'),
      I('Data residency: some countries require data stays in-country.'),
      C('Then the backup region must be in-country (or a second AZ-set in-country), which constrains failover options — sometimes to AZ-level resilience only. City homing makes this tractable: residency is a placement constraint on the city\'s home and backup.'),
      I('How do you test this without hurting riders?'),
      C('Progressive drills: (1) failover a synthetic/test city; (2) a small real city during low traffic with engineers on call; (3) shift a percentage of a large city\'s traffic; (4) full-region game day on a schedule. Each drill has abort criteria (match rate, error budget burn) and produces fixes. Also continuously verify: replication lag, backup capacity, runbook automation. A failover you haven\'t practised is a failover that doesn\'t work.'),
      I('RTO and RPO targets?'),
      C('Say RTO ~ minutes for request-a-ride (DNS/edge re-route + ownership change + index rebuild), RPO ≈ 0 for trip transitions (sync-replicated or device-backed), seconds for non-critical data (history indexes, analytics) which can be rebuilt from Kafka/lake.'),
      I('What about Kafka across regions?'),
      C('Regional Kafka clusters + cross-region replication (MirrorMaker-style) for topics needed elsewhere (analytics aggregation, backup consumers). Consumers in the backup region must handle offset translation and duplicates — idempotent consumers again.'),
      I('Partial failure: a region is up but its trip DB is degraded.'),
      C('That\'s the common case. Prefer <b>smaller blast radius</b>: fail over the affected cells/cities, not the whole region; degrade non-critical features first (history, promos). Region-level failover is the big hammer.'),
      I('Org considerations?'),
      C('Failover readiness is a cross-team property: every service in the request path must support city re-homing and epoch fencing. Make it a platform contract with automated conformance tests and regular game days; publish a readiness scorecard per service.'),
    ],
    diagram: `
     Region US-East (home: NYC, BOS)              Region US-West (home: SF, LA)
     ┌─────────────────────────┐   async repl     ┌─────────────────────────┐
     │ match | trips | geo idx │ ───────────────▶ │ backup for NYC, BOS     │
     │ epoch(NYC)=41           │ ◀─────────────── │ backup for SF, LA       │
     └─────────────────────────┘   sync for trip  └─────────────────────────┘
                 ▲                transitions (opt)            ▲
                 └──── global lease store (quorum across ≥3 regions): owner(NYC), epoch ───┘
   failover NYC: epoch 41→42 owner=US-West → edge re-routes → geo idx rebuilds from pings (≈4–8 s)
                 in-flight trips restored from replicated state / driver-app digest
   headroom: N regions at ≤ (N−1)/N peak utilisation (2→50%, 3→67%, 4→75%)`,
    caption: 'City homing + epoch fencing + sync-replicated transitions + practised drills.',
    rubric: [
      ['Numbers', '(N−1)/N headroom; RTO minutes, RPO ≈ 0 for transitions; ping-based index rebuild ~4–8 s.'],
      ['Trade-offs', 'sync vs async replication cost; automatic vs human-confirmed failover; region vs cell failover.'],
      ['Failure modes', 'split brain, divergence on recovery, reconnect storms, cold caches.'],
      ['Operability', 'progressive drills with abort criteria, readiness scorecards, runbooks.'],
      ['Org / rollout', 'platform contract for re-homing; data residency and legal constraints.'],
    ],
    redFlags: ['"Active-active everywhere" with multi-master writes to the same trip', 'No fencing on ownership change', 'No headroom maths', 'Never testing failover'],
    twoMore: ['Driver-app state digests for in-flight trips', 'Cell-level failover before region-level', 'Pre-warming caches in the backup region'],
    links: ['multi-region-failover', 'reliability-observability', 'uber-architecture-evolution'],
  });

  DEEP.push({
    key: 'I',
    label: 'I · Overload & retries',
    title: 'Deep dive I — Reliability under overload: load shedding & retry storms',
    context: 'Most big outages are overload amplified by retries. The interviewer probes prioritization, admission control, retry discipline and graceful degradation.',
    lines: [
      I('New Year\'s Eve: request volume is 5× normal at midnight. What happens?'),
      C('Pre-planned: capacity forecasted and pre-scaled the day before (autoscaling is too slow for a step change at 00:00), non-critical batch jobs paused, feature freezes. At runtime, the system must degrade <b>by priority</b>, not uniformly. Tiers: <b>P0</b> in-progress trips (state transitions, location to rider, payment capture can be deferred but state cannot), <b>P1</b> new ride requests and dispatch, <b>P2</b> quotes and nearby-cars, <b>P3</b> history, promotions, receipts, analytics.'),
      I('How is priority enforced?'),
      C('Priority is set at the edge (by endpoint + client context) and propagated in RPC headers. Each service runs <b>admission control</b> with per-priority concurrency limits: when saturated, it rejects lowest priority first with a fast 503/429 + retry-after. Adaptive concurrency limits (latency-gradient / AIMD-style, like TCP congestion control) are better than static rate limits because capacity changes with dependencies.'),
      I('Why not just queue requests until capacity frees up?'),
      C('Queues hide overload and add latency until every request times out — the server does work for clients that already gave up. Bounded queues, <b>LIFO or CoDel-style</b> dropping of stale requests, and <b>deadline propagation</b> (don\'t start work whose deadline has passed) keep goodput high.'),
      G('Goodput vs throughput, deadline propagation and stale-work dropping are signature staff concepts.'),
      I('ETA service slows down 5×. Describe the retry storm and how you stop it.'),
      C('Matcher → ETA with timeout 100 ms and 3 retries; gateway → matcher with 3 retries; client → gateway with 3 retries → worst case <b>3×3×3 = 27× load</b> on an already slow ETA service, which slows further — a metastable failure that persists after the trigger is gone. Fixes: <b>retry only at one layer</b> (usually closest to the client or the caller with context), <b>retry budgets</b> (retries ≤ ~10% of requests per client, token bucket), exponential backoff with jitter, <b>circuit breakers</b> that fail fast and use fallbacks (haversine ETA), and server-side "overloaded — don\'t retry" signals.'),
      B('"Add more retries with exponential backoff so requests eventually succeed." — backoff alone still multiplies load across layers.'),
      I('Metastable — explain.'),
      C('A system that is stable at load L can get stuck in a bad state at the same load after a trigger: e.g., a brief slowdown causes timeouts → retries → more load → more timeouts. Removing the trigger doesn\'t recover it; you must shed load (drop retries, reject at the edge) to get back below the knee. That\'s why retry budgets and load shedding are designed in, not added during incidents.'),
      I('Hedged requests — good idea here?'),
      C('Hedging (send a second request after the p95 delay) cuts tail latency when the slowness is random per replica. When the whole service is overloaded it adds load. Use hedging with a budget (≤ ~5% extra) and disable it when the dependency\'s error/latency signals overload.'),
      I('Client apps are part of the problem. How?'),
      C('Millions of phones retrying is the biggest amplifier. Server-controlled client behaviour: retry-after headers honoured, jittered backoff, a remote kill switch for polling frequency, and an "outage mode" UI that stops auto-refresh. Mobile releases take weeks to propagate, so this must be built in advance.'),
      I('What\'s the difference between rate limiting and load shedding?'),
      C('Rate limiting enforces a <b>policy</b> per client/tenant (fairness, abuse protection) regardless of server health — e.g., 10 quotes/s per rider. Load shedding protects the <b>server</b> based on its current saturation, dropping by priority. You need both: rate limits stop one bad client; shedding saves the system when aggregate demand exceeds capacity. Rate limits are usually at the edge; shedding is in every service.'),
      I('How do you know shedding worked rather than broke things?'),
      C('Metrics per priority: admitted vs rejected, goodput (successful P0/P1 per second), latency of admitted requests. Success = P0 goodput flat, P1 near-normal, P3 shed. Alert on P0/P1 rejection specifically.'),
      I('Brownout options for a ride-hailing app?'),
      C('Turn off: nearby-cars animation (or slow its polling), ETA precision (coarser ETAs from cache), promotions, receipts emails, ML-ranking extras (fall back to simpler heuristics), history pages. Each is a pre-built feature flag with an owner and a runbook.'),
      I('Load testing for this?'),
      C('Regular production load tests with synthetic traffic tagged and isolated (separate test riders/drivers, no real payments), ramped beyond peak to find the knee; chaos tests that inject latency into dependencies to verify circuit breakers and budgets actually fire.'),
      I('Org angle?'),
      C('Priority definitions are a cross-org agreement (product + SRE). Retry policy should come from a shared RPC library with sane defaults so 2,000 services don\'t each invent their own. Review every incident for "did retries amplify this?"'),
    ],
    diagram: `
   client ×3 retries ─▶ gateway ×3 ─▶ matcher ×3 ─▶ ETA (slow)      worst case 27× load
   fix:   client: backoff+jitter, honour Retry-After
          gateway: no retry (or budget 10%)
          matcher: 1 retry within budget, circuit breaker → fallback ETA
          ETA:     adaptive concurrency limit, shed P3 → P2 first, drop requests past deadline
   priority tiers:  P0 in-trip │ P1 new requests/dispatch │ P2 quotes/nearby │ P3 history/promos`,
    caption: 'Shed by priority, retry at one layer within a budget, propagate deadlines.',
    rubric: [
      ['Numbers', '27× amplification, retry budget ~10%, hedge budget ~5%, NYE 5× step.'],
      ['Trade-offs', 'queueing vs shedding, hedging vs load, static vs adaptive limits.'],
      ['Failure modes', 'metastable failure, retry storms, client amplification.'],
      ['Operability', 'per-priority goodput, pre-built brownout flags, load + chaos tests.'],
      ['Org / rollout', 'shared RPC library defaults, cross-org priority agreement.'],
    ],
    redFlags: ['Unbounded queues', 'Retries at every layer', 'Uniform shedding', 'Autoscaling as the overload plan'],
    twoMore: ['Metastable failures literature', 'Server-driven client config / kill switches', 'Per-tenant fairness in shared platforms'],
    links: ['reliability-observability', 'application-scaling', 'staff-hard-questions'],
    scenario: {
      title: 'Retry storm when ETA slows down 5×',
      severity: 'critical',
      context: 'An ETA deploy adds a slow code path; p50 goes 20 ms → 100 ms. Callers time out at 100 ms and retry at three layers.',
      symptoms: ['ETA QPS 8× normal while organic traffic is flat', 'Rollback of the deploy doesn\'t recover the system', 'Match rate drops across all cities'],
      rootCause: 'Multiplicative retries across layers drive the ETA service into a metastable overloaded state.',
      impact: 'Global matching degradation for tens of minutes.',
      solutions: [
        { name: 'Retry budgets', how: 'Each client tracks retries/requests in a sliding window and refuses to retry above ~10%.', code: { lang: 'go', title: 'Retry budget (sketch)', code: "type Budget struct{ reqs, retries float64 }\nfunc (b *Budget) OnRequest() { b.reqs = b.reqs*0.99 + 1 }\nfunc (b *Budget) CanRetry() bool {\n    if b.retries < 0.1*b.reqs { b.retries = b.retries*0.99 + 1; return true }\n    return false\n}" }, pros: ['Bounds amplification to 1.1×'], cons: ['Some transient failures not retried'], when: 'Every RPC client.' },
        { name: 'Circuit breaker + fallback', how: 'Open the breaker when error/timeout rate exceeds a threshold; use haversine × speed-factor ETA.', pros: ['Instant relief'], cons: ['Lower-quality decisions while open'], when: 'Dependencies with a reasonable fallback.' },
        { name: 'Shed at the edge', how: 'Temporarily reject P2/P3 traffic and drop retries at the gateway to get below the knee.', pros: ['Breaks metastability'], cons: ['Visible to some users'], when: 'During the incident.' },
      ],
      takeaway: 'Retries are load. Budget them, do them at one layer, and have a shed switch that breaks metastable loops.',
    },
  });

  DEEP.push({
    key: 'J',
    label: 'J · Observability & ops',
    title: 'Deep dive J — Observability & operating the system',
    context: 'Staff engineers are judged on whether the system can be run. Expect questions on SLOs, what to alert on, tracing across hundreds of services, and debugging a marketplace.',
    lines: [
      I('What are your SLOs?'),
      C('User-journey SLOs, per city: (1) <b>request → driver assigned success rate</b> (excluding genuine no-supply) ≥ 99.9%; (2) <b>time-to-match</b> p95 within target; (3) <b>push delivery</b> latency p99 &lt; ~1–2 s for offers; (4) <b>trip state transition</b> success ≥ 99.99%; (5) payment capture eventually succeeds within 24 h ≥ 99.99%. Component SLOs (latency/error of services) support these but aren\'t what we page on.'),
      I('What do you alert on?'),
      C('<b>Error-budget burn rate</b> with multi-window alerts (e.g., fast burn 14× over 1 h + 5 min confirm; slow burn 6× over 6 h) on user-journey SLOs. Plus <b>business-metric anomalies</b>: trips/min per city vs forecast — a drop with no error spike often means a silent failure (e.g., app can\'t render the request button). Cause-based alerts (CPU, disk) are tickets, not pages.'),
      G('Burn-rate alerting and business-metric anomaly detection show real operational experience.'),
      I('A rider says "I requested and nothing happened". How do you debug across 30 services?'),
      C('<b>Distributed tracing</b>: trace context propagated from the app through gateway, trip, matcher, ETA, push (Uber created Jaeger for this). Search by trip_id/rider_id (trace tagged), see the span where it stalled. Then <b>structured logs</b> correlated by trace_id, and <b>metrics</b> for the aggregate picture. Also an internal "trip timeline" tool: every event for a trip_id across services in one view — support and engineers both use it.'),
      I('Tracing everything at 1M req/s is expensive.'),
      C('Head-based sampling at a low rate (e.g., 0.1–1%), plus <b>tail-based sampling</b> that keeps traces with errors or high latency, plus forced sampling for debug flags (a support agent can flag a rider). Budget storage explicitly.'),
      I('Metrics cardinality — per city, per product, per app version...'),
      C('Cardinality explodes: 1,000 cities × 20 products × 50 app versions × 100 endpoints = 100M series. Uber built M3 for metrics at this scale, but even then: keep high-cardinality dimensions (driver_id, trip_id) out of metrics — they belong in traces/logs; pre-aggregate; use exemplars to link metrics to traces.'),
      I('How do you deploy safely across hundreds of services?'),
      C('Progressive delivery: canary in one cell/zone with automated analysis (compare canary vs baseline on error/latency/business metrics), then ramp by region/city; automatic rollback on SLO regression; deploy freezes around known peaks; config changes go through the same pipeline (many outages are config pushes).'),
      I('Marketplace-specific signals?'),
      C('Supply/demand per city-hour, unfulfilled rate, pickup ETA distribution, cancellation reasons, surge levels, driver idle time. A matching bug can look healthy on every technical dashboard while riders wait 2× longer — so business metrics are first-class health signals.'),
      I('How do you run incidents?'),
      C('Clear roles (incident commander, comms, ops), severity by user impact, mitigate first (rollback, failover, shed) then diagnose, status updates on a cadence, blameless postmortems with tracked action items and a review of whether detection was by alert or by customer report.'),
      I('A dashboard shows p99 latency fine, but riders complain about slowness.'),
      C('Server p99 excludes client-side time: mobile network, TLS setup, retries, app rendering. Measure from the client (RUM-style telemetry: request button tap → driver shown), segmented by network type and app version. Often the slowness is retries or a regional network issue invisible to servers.'),
      I('Chaos engineering?'),
      C('Fault injection in production with blast-radius limits: kill instances, add latency to dependencies, drop a zone — validating timeouts, circuit breakers, failover and alerting. Start in staging, then with small traffic slices, always with an abort switch.'),
      I('Cost of observability?'),
      C('Often 10–30% of infra spend if unmanaged. Levers: sampling, log levels and retention tiers, dropping unused metrics (usage analysis), aggregation at the edge. Make each team see its observability bill.'),
      I('What would you build first for a new team taking over dispatch?'),
      C('A per-city dispatch health dashboard (match success, time-to-match, ETA error, offer timeout rate), SLOs with burn-rate alerts, a trip timeline tool, and runbooks for the top 5 failure modes (hot cell, ETA degradation, matcher failover, push degradation, surge stall).'),
    ],
    diagram: `
   user journey SLO: request ─▶ assigned (per city)     page on: burn rate (1h fast / 6h slow)
                     ├─ trace: app → gw → trip → matcher → eta → push   (Jaeger-style, tail sampling)
                     ├─ metrics: RED per service, USE per resource       (M3-style, bounded cardinality)
                     ├─ logs: structured, trace_id-correlated
                     └─ business: trips/min vs forecast per city          (anomaly detection)
   deploy: canary (1 cell) → auto-analysis → ramp by region → auto-rollback on SLO regression`,
    caption: 'Page on user-visible SLO burn and business anomalies; debug with traces + timelines.',
    rubric: [
      ['Numbers', 'SLO targets, burn-rate windows, sampling rates, cardinality maths.'],
      ['Trade-offs', 'head vs tail sampling, metrics vs traces for high-cardinality data, cost.'],
      ['Failure modes', 'silent failures, config pushes, client-side slowness invisible to servers.'],
      ['Operability', 'incident roles, runbooks, chaos testing, trip timeline tooling.'],
      ['Org / rollout', 'progressive delivery, deploy freezes, team-visible observability costs.'],
    ],
    redFlags: ['Paging on CPU', 'No business metrics', 'driver_id as a metric label', 'No client-side measurement'],
    twoMore: ['Exemplars linking metrics to traces', 'Forecast-based anomaly detection per city', 'Automated canary analysis'],
    links: ['reliability-observability', 'live-system-lab'],
  });

  /* ================================================================== */
  /* PART 4 — Branching "choose-your-answer" interview scenarios         */
  /* lvl: staff | senior | junior | wrong ; next overrides node.next     */
  /* ================================================================== */
  const SIGNALS = [
    ['scope', 'Scoping'],
    ['quant', 'Quantification'],
    ['trade', 'Trade-offs'],
    ['depth', 'Technical depth'],
    ['fail', 'Failure-mode thinking'],
    ['comm', 'Communication'],
  ];
  const LVL_PTS = { staff: 3, senior: 2, junior: 1, wrong: 0 };

  const BRANCH = [
    {
      id: 'geo',
      title: 'Geo index & location ingestion',
      intro: 'You are 25 minutes in. The interviewer wants to go deep on how you find nearby drivers.',
      start: 'g1',
      nodes: {
        g1: {
          q: 'Drivers send their location every 4 seconds. Where does that data go and why?',
          sig: ['scope', 'quant'],
          next: 'g2',
          opts: [
            { lvl: 'staff', t: '~1M online drivers / 4 s ≈ 250K writes/s of overwrite-only, seconds-lived data. Live view goes to an in-memory geo index sharded by area with TTLs; a Kafka stream keyed by driver_id carries it durably to surge, tracking and the lake. The OLTP DB never sees pings.', r: 'Good — you led with the rate and the data\'s lifetime. Let\'s talk about the index itself.', w: 'Quantified, classified the data, and split live index from durable history.' },
            { lvl: 'senior', t: 'Redis with GEOADD per city, and Kafka for history.', r: 'Redis GEO can work. What write rate are we talking about, and does one Redis keep up?', w: 'Right shape, but no numbers — the interviewer had to pull them out.', next: 'g1p' },
            { lvl: 'junior', t: 'A drivers table in Postgres with PostGIS; add read replicas when it grows.', r: 'Replicas don\'t add write capacity. How many writes per second is this?', w: 'Puts a write-heavy ephemeral stream into the OLTP primary.', next: 'g1p' },
            { lvl: 'wrong', t: 'Append every point to Cassandra and query the latest row per driver.', r: 'That\'s a history store. How do you answer "who is near this point right now"?', w: 'Optimises the wrong query; no spatial lookup at all.', next: 'g1p' },
          ],
        },
        g1p: {
          q: 'Let\'s quantify: 1M drivers online at peak, one ping every 4 s. What\'s the write rate and what does it imply?',
          sig: ['quant'],
          next: 'g2',
          opts: [
            { lvl: 'staff', t: '250K writes/s. A single relational primary does maybe 10–30K durable small updates/s, so this must be in-memory, sharded, and loss-tolerant — a lost ping is replaced 4 s later.', r: 'Right. And the loss tolerance is a nice point.', w: 'Recovered fully: number → limit → design consequence.' },
            { lvl: 'senior', t: '250K/s, so we shard Redis across ~10 nodes.', r: 'OK. The shard key will matter — hold that thought.', w: 'Correct maths, design consequence partially stated.' },
            { lvl: 'junior', t: 'About 250 per second — one database is fine.', r: 'Check the arithmetic: 1M / 4 s is 250,000 per second.', w: 'Order-of-magnitude error. Always say the division out loud.' },
            { lvl: 'wrong', t: 'We can batch pings into one write per driver per minute.', r: 'Then matching uses minute-old positions — a car moves ~500 m in a minute.', w: 'Solves load by destroying the product requirement.' },
          ],
        },
        g2: {
          q: 'How do you index locations to answer "nearest available drivers"?',
          sig: ['trade', 'depth'],
          next: 'g3',
          opts: [
            { lvl: 'staff', t: 'The query is k-nearest within ~2–3 km, then rank by road ETA. Geohash: simple prefixes but distorted cells and 9-cell queries. Quadtree: density-adaptive but painful to update at 250K/s and to shard. H3: equidistant neighbours, clean k-rings — I\'d use H3 res 8–9 with expanding rings, then ETA for the top ~20.', r: 'Nice comparison. Let me push on H3 specifically.', w: 'Options compared against the actual query, then a decision.', next: 'g2x' },
            { lvl: 'senior', t: 'Geohash at precision ~6 and query the rider\'s cell plus its 8 neighbours.', r: 'That works. Why geohash over the alternatives? …Fine, let\'s move on.', w: 'Correct and handles boundaries, but no trade-off discussion.' },
            { lvl: 'junior', t: 'Compute the distance to every driver in the city and sort.', r: 'A big city has tens of thousands of online drivers; at hundreds of queries/s that\'s millions of distance computations per second. Let\'s do better.', w: 'Brute force with no index.' },
            { lvl: 'wrong', t: 'Put B-tree indexes on latitude and longitude separately.', r: 'Two 1-D indexes give you a strip intersection — the DB scans a huge band. That\'s why spatial indexes exist.', w: 'Misunderstands why 2-D indexing needs space-filling curves or grids.' },
          ],
        },
        g2x: {
          q: '(Escalation) H3 hexagons don\'t nest exactly — a parent\'s children only approximately cover it. Does that break anything for you?',
          sig: ['depth'],
          next: 'g3',
          opts: [
            { lvl: 'staff', t: 'Not for matching — I query rings at a single resolution and never rely on containment. For surge roll-ups the edge error is negligible. Where exact containment matters (airport geofences, tax zones) I use polygons, or S2/geohash which nest exactly.', r: 'Exactly the distinction I was looking for.', w: 'Knows the limitation and where it does and doesn\'t matter.' },
            { lvl: 'senior', t: 'We\'d only use parents for aggregation, where small errors are fine.', r: 'True — and for matching?', w: 'Half the answer.' },
            { lvl: 'junior', t: 'H3 nests perfectly, so no issue.', r: 'It doesn\'t — aperture-7 children approximate the parent.', w: 'Factually wrong.' },
            { lvl: 'wrong', t: 'Then we should drop hexagons and use squares everywhere.', r: 'That\'s throwing away the reason you chose H3.', w: 'Over-reaction instead of scoping the impact.' },
          ],
        },
        g3: {
          q: 'The rider is standing right on the edge of a cell. What happens?',
          sig: ['fail', 'depth'],
          next: 'g4',
          opts: [
            { lvl: 'staff', t: 'Never search only the home cell: k-ring 1 = 7 cells, expand to k=2 (19), k=3 (37) until I have N candidates, then exact distance filter and road-ETA ranking.', r: 'Good, and I like that you know the ring sizes.', w: 'Concrete algorithm with growth numbers.' },
            { lvl: 'senior', t: 'Also query the neighbouring cells.', r: 'Right. How many, and when do you stop expanding?', w: 'Correct idea, unspecified stopping rule.' },
            { lvl: 'junior', t: 'Use a coarser resolution so cells are bigger.', r: 'A bigger cell still has an edge — you\'ve just moved the boundary.', w: 'Doesn\'t fix the boundary problem.' },
            { lvl: 'wrong', t: 'It\'s rare enough to ignore.', r: 'Every cell has edges; at city scale it happens on every request somewhere.', w: 'Dismisses a systematic error.' },
          ],
        },
        g4: {
          q: 'How do you shard the index across machines?',
          sig: ['trade', 'quant'],
          next: 'g5',
          opts: [
            { lvl: 'staff', t: 'By geography, not driver_id: by driver_id every query scatters to all shards (tail = max of N). Geography keeps a query on 1–3 shards, but load is skewed, so I map fine cells to shards via a load-aware placement table — dense downtown cells get their own shards.', r: 'Good — you named the skew problem before I did.', w: 'Both options, the cost of each, and the mitigation for the chosen one.' },
            { lvl: 'senior', t: 'Shard by city.', r: 'NYC has ~30× the load of the median city. Now what?', w: 'Reasonable default, ignores skew.', next: 'g4p' },
            { lvl: 'junior', t: 'Hash by driver_id so writes are uniform.', r: 'And every nearby query now fans out to every shard. What does that do at thousands of queries/s?', w: 'Optimises the write side, breaks the read side.', next: 'g4p' },
            { lvl: 'wrong', t: 'We don\'t need to shard; it\'s only 200 MB.', r: 'Memory isn\'t the constraint — QPS, hot spots and blast radius are.', w: 'Confuses size with throughput.', next: 'g4p' },
          ],
        },
        g4p: {
          q: '(Pushback) Downtown Manhattan alone is more load than one shard can take. What do you do?',
          sig: ['trade', 'fail'],
          next: 'g5',
          opts: [
            { lvl: 'staff', t: 'Split the hot area at a finer cell resolution and spread children over more shards via the placement table; replicas for read-heavy shards; k-rings crossing shard edges hit 2–3 shards in parallel.', r: 'That\'s the right lever.', w: 'Placement-level fix targeted at the skew.' },
            { lvl: 'senior', t: 'Give the NYC shard bigger machines and read replicas.', r: 'Buys time; what about the next 3× of growth?', w: 'Vertical scaling is a stopgap.' },
            { lvl: 'junior', t: 'Put NYC on its own cluster and hope it holds.', r: 'Hope isn\'t a capacity plan.', w: 'No mechanism.' },
            { lvl: 'wrong', t: 'Rate-limit NYC riders.', r: 'Rejecting your highest-revenue city by design?', w: 'Shedding as architecture.' },
          ],
        },
        g5: {
          q: 'A driver crosses from a cell on shard 3 into a cell on shard 5. Any races?',
          sig: ['fail', 'depth'],
          next: 'g6',
          opts: [
            { lvl: 'staff', t: 'Write new shard, delete from old, TTL as safety net; briefly the driver may be in both. That\'s fine because the index is only a candidate generator — dispatch reserves the driver with a CAS on DriverState (sharded by driver_id). Worst case a wasted candidate, never a double dispatch.', r: 'That\'s the key insight. Correctness in one place.', w: 'Moves the invariant out of the eventually consistent index.' },
            { lvl: 'senior', t: 'Delete then insert; the TTL cleans up anything missed.', r: 'OK. Can the duplicate cause a double dispatch?', w: 'Mechanically right, misses the correctness question.' },
            { lvl: 'junior', t: 'Use a cross-shard transaction for the move.', r: '2PC at 250K writes/s for a value that\'s stale in 4 s?', w: 'Heavyweight consistency for ephemeral data.' },
            { lvl: 'wrong', t: 'Make shards big enough that drivers never cross them.', r: 'Every shard has a boundary.', w: 'Not a mechanism.' },
          ],
        },
        g6: {
          q: 'A stadium empties: 20K ride requests in 15 minutes in three cells. What breaks first?',
          sig: ['fail', 'quant'],
          next: 'g7',
          opts: [
            { lvl: 'staff', t: 'Not writes — 3K drivers / 4 s is 750 writes/s. Reads: thousands of k-ring queries + ETA fan-out on one shard. I\'d batch-match the area (one solve every ~2 s), split the hot cells, serve reads from replicas (CAS keeps it correct), and pre-scale from an events calendar.', r: 'Excellent — most people say "writes".', w: 'Correctly identifies the bottleneck with numbers and layers mitigations.' },
            { lvl: 'senior', t: 'Autoscale the geo shard.', r: 'Autoscaling doesn\'t move the hot cells off their single owner, and takes minutes. What else?', w: 'Generic answer to a skew problem.' },
            { lvl: 'junior', t: 'Cache nearby-driver results for a minute.', r: 'Minute-old candidates in a fast-moving surge — lots of failed reservations.', w: 'Cache TTL wildly too long.' },
            { lvl: 'wrong', t: 'Location writes from 3K drivers will overwhelm the shard.', r: '3,000 / 4 s = 750 writes/s. That\'s nothing.', w: 'Wrong bottleneck.' },
          ],
        },
        g7: {
          q: 'A geo-index node dies. What do you lose and how do you recover?',
          sig: ['fail', 'depth'],
          next: 'g8',
          opts: [
            { lvl: 'staff', t: 'Only soft state. Every driver re-pings within 4 s, so a replacement is fully repopulated in one or two intervals; replaying the last ~10 s of Kafka warms it instantly. Meanwhile the matcher widens to neighbour shards. Replica pairs if even seconds matter.', r: 'Right — self-healing soft state.', w: 'Uses the data\'s properties to make recovery trivial.' },
            { lvl: 'senior', t: 'Fail over to its replica.', r: 'Fine. And without a replica?', w: 'Correct but standard; misses the self-healing property.' },
            { lvl: 'junior', t: 'Restore from the last snapshot.', r: 'A snapshot of positions from minutes ago is worse than waiting 4 s.', w: 'Durability thinking applied to ephemeral data.' },
            { lvl: 'wrong', t: 'Matching is down in that area until the node is repaired.', r: 'That\'s an outage you didn\'t need.', w: 'No recovery design.' },
          ],
        },
        g8: {
          q: 'You want to migrate the production index from geohash to H3. How?',
          sig: ['comm', 'trade'],
          next: 'g9',
          opts: [
            { lvl: 'staff', t: 'Dual-write both indexes; shadow-read candidates from both on live requests and compare recall and candidate ETAs; ramp per city behind a kill switch watching match rate and pickup ETA; remove the old index after a full weekly cycle.', r: 'That\'s how I\'d want my team to do it.', w: 'Reversible, measured, ramped.' },
            { lvl: 'senior', t: 'Feature flag per city and roll out gradually.', r: 'What do you compare before turning it on?', w: 'Ramp without a verification phase.' },
            { lvl: 'junior', t: 'Deploy at 3 am when traffic is low.', r: 'Low traffic hides problems that appear at Friday peak.', w: 'Timing is not a rollout strategy.' },
            { lvl: 'wrong', t: 'Rewrite it and swap in one release.', r: 'And roll back how?', w: 'Big-bang migration of a critical path.' },
          ],
        },
        g9: {
          q: 'Two minutes left. Wrap up this deep dive.',
          sig: ['scope', 'comm'],
          next: null,
          opts: [
            { lvl: 'staff', t: 'Summary: in-memory H3-sharded index as a stale-tolerant candidate generator, Kafka for durable history, CAS on DriverState for correctness. Top risks: hot cells (load-aware placement, batching) and shard loss (self-healing). Next: per-cell load heatmaps and an events-calendar pre-split.', r: 'Great summary. Thanks.', w: 'Summary + risks + next steps.' },
            { lvl: 'senior', t: 'We store locations in an in-memory H3 index and shard it geographically.', r: 'OK.', w: 'Summary without risks or next steps.' },
            { lvl: 'junior', t: 'I think we covered it.', r: 'Alright.', w: 'Wastes the close.' },
            { lvl: 'wrong', t: 'Actually, can I redesign the payments flow instead?', r: '…We\'re out of time.', w: 'Derails at the end.' },
          ],
        },
      },
    },
    {
      id: 'match',
      title: 'Matching & dispatch correctness',
      intro: 'The interviewer wants to go deep on how a driver is chosen and how you guarantee correctness.',
      start: 'm1',
      nodes: {
        m1: {
          q: 'A rider requests. How do you pick the driver?',
          sig: ['scope', 'depth'],
          next: 'm2',
          opts: [
            { lvl: 'staff', t: 'Candidate generation from the geo index (available, right product, not already offered), rank top ~20 by road ETA from the routing service plus penalties, reserve the best atomically, then send an offer with a ~15 s accept window.', r: 'Clear pipeline. Let\'s stress it.', w: 'Three explicit stages with the correctness step called out.' },
            { lvl: 'senior', t: 'Find the nearest available driver from the geo index and send them the offer.', r: 'A driver 300 m away is across a river with no bridge. Still your pick?', w: 'Straight-line distance ≠ ETA.', next: 'm1p' },
            { lvl: 'junior', t: 'Broadcast to all nearby drivers; the first to accept wins.', r: 'Ten drivers race for every request and most lose. What does that do to drivers and to matching quality?', w: 'Works in tiny markets; poor experience and no optimisation at scale.', next: 'm1p' },
            { lvl: 'wrong', t: 'Show the rider a list of drivers and let them choose.', r: 'That\'s a different product, and it makes dispatch latency human-bound.', w: 'Avoids the problem.', next: 'm1p' },
          ],
        },
        m1p: {
          q: '(Pushback) What should you actually rank candidates by, and where does that come from?',
          sig: ['depth'],
          next: 'm2',
          opts: [
            { lvl: 'staff', t: 'Road ETA from the routing engine (traffic-aware), computed only for the top ~10–20 geo candidates to bound cost — ~700 req/s × 20 ≈ 14K ETA calls/s. Add penalties for low acceptance probability.', r: 'Good — and you bounded the cost.', w: 'Correct metric plus fan-out cost.' },
            { lvl: 'senior', t: 'ETA instead of distance.', r: 'For how many candidates?', w: 'Right idea, cost not considered.' },
            { lvl: 'junior', t: 'Distance, but weighted by traffic.', r: 'Rivers and one-way streets aren\'t traffic.', w: 'Still geometric.' },
            { lvl: 'wrong', t: 'Driver rating.', r: 'That ignores pickup time entirely.', w: 'Wrong objective.' },
          ],
        },
        m2: {
          q: 'You\'re matching greedily, one request at a time. What\'s wrong with that?',
          sig: ['trade', 'quant'],
          next: 'm3',
          opts: [
            { lvl: 'staff', t: 'Locally optimal: R1 grabs the driver who was R2\'s only close option. Batched matching collects requests for ~1–2 s per area and solves min-cost bipartite assignment (Hungarian for small batches, auction/min-cost-flow or sorted greedy for large). The window is added latency, so adapt it by supply.', r: 'Good. Let me push on the window.', w: 'Example, algorithm, and the latency cost.', next: 'm2x' },
            { lvl: 'senior', t: 'We could batch requests and optimise globally.', r: 'How, and at what cost?', w: 'Correct direction, no mechanics.' },
            { lvl: 'junior', t: 'Nothing; nearest-first is optimal.', r: 'Not across multiple riders — the sum of pickup times can be much worse.', w: 'Misses global optimality.' },
            { lvl: 'wrong', t: 'Greedy is slow, so we should precompute matches.', r: 'You can\'t precompute requests that haven\'t happened.', w: 'Misidentified issue.' },
          ],
        },
        m2x: {
          q: '(Escalation) Why not batch for 10 seconds to get a better global optimum?',
          sig: ['trade', 'quant'],
          next: 'm3',
          opts: [
            { lvl: 'staff', t: 'Window time is pure wait for the first rider in it, while the optimisation gain flattens quickly. With plentiful supply greedy is near-optimal, so window ≈ 0; when supply-constrained ~2 s. Tune via replay simulation, confirm with switchback experiments.', r: 'Exactly.', w: 'Describes the curve and how to tune it empirically.' },
            { lvl: 'senior', t: '10 s is too long; 2 s is a good default.', r: 'Why 2?', w: 'Plausible number, no reasoning.' },
            { lvl: 'junior', t: 'Longer is always better for quality.', r: 'Riders feel every second of it.', w: 'Ignores latency.' },
            { lvl: 'wrong', t: 'Batch per city every minute.', r: 'A minute of extra wait per request is a product failure.', w: 'Unacceptable latency.' },
          ],
        },
        m3: {
          q: 'How do you guarantee a driver is never dispatched to two riders?',
          sig: ['fail', 'depth'],
          next: 'm4',
          opts: [
            { lvl: 'staff', t: 'Partition ownership reduces conflicts but isn\'t the guarantee (boundaries, failover overlap). The guarantee is a CAS on the driver\'s own record in DriverState, sharded by driver_id: AVAILABLE,v → OFFERED(offer_id),v+1, with the matcher\'s lease epoch as a fencing token. One CAS wins.', r: 'That\'s the answer. Ownership vs invariant — well separated.', w: 'Single serialization point per driver plus fencing.' },
            { lvl: 'senior', t: 'Each area has exactly one matcher, so there\'s no conflict.', r: 'Drivers near area boundaries are candidates for two matchers, and during failover two can believe they own an area.', w: 'Ownership alone isn\'t a guarantee.', next: 'm3p' },
            { lvl: 'junior', t: 'Take a Redis lock on the driver before sending the offer.', r: 'What happens if the lock holder pauses past the TTL?', w: 'Locks without fencing are unsafe.', next: 'm3p' },
            { lvl: 'wrong', t: 'Check the driver is available, then send the offer.', r: 'Two matchers can both check and both send.', w: 'Classic check-then-act race.', next: 'm3p' },
          ],
        },
        m3p: {
          q: '(Pushback) Matcher A holds the reservation, GC-pauses 12 s, its lease expires, matcher B reserves the driver, then A wakes up and sends its offer. What stops A?',
          sig: ['fail', 'depth'],
          next: 'm4',
          opts: [
            { lvl: 'staff', t: 'A fencing token checked at the resource: every write carries A\'s epoch/version; DriverState rejects it because B\'s write moved the version forward. The check must be at the storage, not in A.', r: 'Right — safety lives at the resource.', w: 'Correct, with the key detail of where the check happens.' },
            { lvl: 'senior', t: 'Make A check its lease before sending.', r: 'It can pause between the check and the send.', w: 'Self-fencing helps but isn\'t sufficient.' },
            { lvl: 'junior', t: 'Use a longer lock TTL.', r: 'Pauses can always exceed the TTL.', w: 'Tunes the race, doesn\'t remove it.' },
            { lvl: 'wrong', t: 'GC pauses that long don\'t happen in practice.', r: 'They do — and so do VM migrations and network partitions.', w: 'Denies the failure.' },
          ],
        },
        m4: {
          q: 'The driver doesn\'t respond to the offer. What happens?',
          sig: ['fail', 'depth'],
          next: 'm5',
          opts: [
            { lvl: 'staff', t: 'The reservation has a TTL equal to the accept window. On timeout/decline: CAS OFFERED(offer_id)→AVAILABLE and re-dispatch. Timers are durable — a workflow/timer service (Cadence-style) or a timer wheel rebuilt from the offer log — so a matcher restart doesn\'t strand offers.', r: 'Good, you thought about the restart.', w: 'TTL + CAS release + durable timers.' },
            { lvl: 'senior', t: 'An in-memory timer in the matcher re-offers after 15 s.', r: 'And if the matcher restarts during those 15 s?', w: 'Correct behaviour, fragile mechanism.' },
            { lvl: 'junior', t: 'Wait until the driver responds.', r: 'The rider waits forever?', w: 'No timeout.' },
            { lvl: 'wrong', t: 'Immediately offer to the next driver too, without releasing the first.', r: 'Now two drivers may accept the same rider.', w: 'Creates the inverse double-dispatch.' },
          ],
        },
        m5: {
          q: 'The driver taps Accept at 14.9 s but the request arrives at 15.2 s — after you re-offered. What happens?',
          sig: ['fail'],
          next: 'm6',
          opts: [
            { lvl: 'staff', t: 'Accept carries offer_id; server does CAS OFFERED(offer_id=X)→ON_TRIP. It was already released, so CAS fails → 409 "offer expired", shown to the driver. Server time only; never the phone clock.', r: 'Clean.', w: 'Idempotent, conditional, server-time based.' },
            { lvl: 'senior', t: 'Reject it because it\'s past 15 s.', r: 'Past 15 s according to which clock?', w: 'Right outcome, unclear mechanism.' },
            { lvl: 'junior', t: 'Use the phone\'s timestamp — it was 14.9 s so accept it.', r: 'Phone clocks are skewed and can be manipulated, and you already re-offered.', w: 'Trusts client time.' },
            { lvl: 'wrong', t: 'Accept it and cancel the second driver.', r: 'Now you\'ve flip-flopped two drivers.', w: 'Makes it worse.' },
          ],
        },
        m6: {
          q: 'A matcher instance dies in the middle of several offers.',
          sig: ['fail', 'depth'],
          next: 'm7',
          opts: [
            { lvl: 'staff', t: 'Nothing critical is only in its memory: open requests are in the durable log, reservations in DriverState with TTLs. New owner takes the lease with epoch+1, rebuilds open requests and offers, resumes timers; stale-epoch writes are rejected. Users see a few extra seconds of search. Lease ~5–10 s.', r: 'Great — and you sized the lease.', w: 'Stateless-ish matcher with durable state and fencing.' },
            { lvl: 'senior', t: 'Another matcher takes over the partition.', r: 'Takes over from what state?', w: 'Missing how state is recovered.' },
            { lvl: 'junior', t: 'Those riders retry their requests.', r: 'And the drivers stuck in OFFERED?', w: 'Leaks reservations.' },
            { lvl: 'wrong', t: 'Run every matcher in active-active on the same partition for redundancy.', r: 'That\'s exactly how you get double dispatch without fencing.', w: 'Redundancy that breaks the invariant.' },
          ],
        },
        m7: {
          q: 'The ETA service slows from 20 ms to 500 ms. What does the matcher do?',
          sig: ['fail', 'trade'],
          next: 'm8',
          opts: [
            { lvl: 'staff', t: 'Deadline budget (~150 ms) for ranking; on timeout fall back to haversine × city speed factor and mark dispatch "degraded"; circuit breaker and a retry budget so we don\'t amplify the slowdown.', r: 'Exactly — availability over optimality, without a retry storm.', w: 'Fallback + no amplification + observability.' },
            { lvl: 'senior', t: 'Retry with exponential backoff.', r: 'Every caller doing that triples the load on a struggling service.', w: 'Retries amplify overload.' },
            { lvl: 'junior', t: 'Increase the timeout to 2 s.', r: 'Rider waits longer and threads pile up.', w: 'Spreads the slowness.' },
            { lvl: 'wrong', t: 'Stop matching until ETA recovers.', r: 'You just turned a dependency slowdown into a full outage.', w: 'No graceful degradation.' },
          ],
        },
        m8: {
          q: 'You built a better matching algorithm. How do you prove it and roll it out?',
          sig: ['comm', 'trade'],
          next: 'm9',
          opts: [
            { lvl: 'staff', t: 'Replay/simulation, then shadow mode, then switchback experiments (randomise by area × time slice) — rider-level A/B is biased because both arms share the same drivers. Guardrails on match rate, pickup ETA, cancellations, driver earnings; ramp with a kill switch.', r: 'That\'s staff-level experimentation thinking.', w: 'Knows marketplace interference.' },
            { lvl: 'senior', t: 'A/B test 50/50 by rider.', r: 'Treatment riders take drivers from control riders. Is the comparison fair?', w: 'Misses network effects.' },
            { lvl: 'junior', t: 'Test it offline on historical data and ship.', r: 'Offline can\'t capture how drivers and riders react.', w: 'No online validation.' },
            { lvl: 'wrong', t: 'Ship it — it\'s clearly better mathematically.', r: 'Mathematically better on what objective?', w: 'No evidence.' },
          ],
        },
        m9: {
          q: 'Wrap up this deep dive.',
          sig: ['scope', 'comm'],
          next: null,
          opts: [
            { lvl: 'staff', t: 'Pipeline: candidates → ETA rank → batched assignment → CAS reservation → offer. Invariant: per-driver CAS with fencing. Risks: ETA brown-outs, matcher failover gaps, experimentation bias. Next: per-city dispatch SLOs and switchback infra.', r: 'Excellent.', w: 'Summary, invariant, risks, next steps.' },
            { lvl: 'senior', t: 'We match by ETA and use CAS to avoid double dispatch.', r: 'OK.', w: 'Correct but thin.' },
            { lvl: 'junior', t: 'That\'s about it.', r: 'Alright.', w: 'No close.' },
            { lvl: 'wrong', t: 'If I had more time I\'d switch everything to a graph database.', r: '…', w: 'Random tech pivot.' },
          ],
        },
      },
    },
    {
      id: 'failover',
      title: 'Multi-region failover',
      intro: 'The interviewer: "A region goes down at Friday peak. Convince me riders barely notice."',
      start: 'f1',
      nodes: {
        f1: {
          q: 'What\'s your multi-region model for a ride-hailing marketplace?',
          sig: ['scope', 'trade'],
          next: 'f2',
          opts: [
            { lvl: 'staff', t: 'Each city is homed in one region (matching needs one consistent view of local drivers); regions are active-active across different cities; trip/driver state replicates to a designated backup region; ownership of a city is an epoch-fenced lease in a quorum store spanning ≥3 regions.', r: 'Good. "Active-active across cities" is the right nuance.', w: 'Partitioned active-active with explicit ownership.' },
            { lvl: 'senior', t: 'Active-passive: a full standby stack in another region.', r: 'You\'re paying for an idle region. And how fast does it take over?', w: 'Valid but expensive and rarely exercised.' },
            { lvl: 'junior', t: 'Active-active everywhere: any region accepts any write.', r: 'Two regions both dispatch the same NYC driver. What breaks?', w: 'Multi-master on a marketplace breaks the invariants.', next: 'f1p' },
            { lvl: 'wrong', t: 'The cloud provider handles region failures.', r: 'They handle their infrastructure. Your state and routing are yours.', w: 'Outsourcing responsibility.', next: 'f1p' },
          ],
        },
        f1p: {
          q: '(Pushback) If two regions accept writes for the same city, what exactly goes wrong?',
          sig: ['fail', 'depth'],
          next: 'f2',
          opts: [
            { lvl: 'staff', t: 'Each region sees a stale view of driver state, so both can reserve the same driver (double dispatch) and trip transitions conflict. Fix: single writer per city at a time — home region + fenced failover.', r: 'Yes.', w: 'Ties consistency loss to the marketplace invariant.' },
            { lvl: 'senior', t: 'Conflicts — we\'d resolve with last-write-wins.', r: 'LWW on "which rider gets this driver"?', w: 'LWW silently discards one rider\'s trip.' },
            { lvl: 'junior', t: 'Some latency from replication.', r: 'It\'s correctness, not latency.', w: 'Misses the core issue.' },
            { lvl: 'wrong', t: 'Nothing, databases sync automatically.', r: '…', w: 'Magic thinking.' },
          ],
        },
        f2: {
          q: 'Async replication loses the last few seconds. What about trips in progress?',
          sig: ['trade', 'fail'],
          next: 'f3',
          opts: [
            { lvl: 'staff', t: 'Location stays async (rebuilt from pings). Trip state transitions are few per trip, so I sync-replicate those (tens of ms extra) and/or keep an encrypted trip-state digest on the driver app — Uber has described using the driver phone to restore in-flight trips after a datacenter failover. New requests retry idempotently.', r: 'Thoughtful split by data type.', w: 'RPO decided per data class with costs.' },
            { lvl: 'senior', t: 'Accept the loss; the few affected riders re-request.', r: 'A rider mid-trip at 2 am whose trip vanishes?', w: 'Underestimates impact on in-flight trips.' },
            { lvl: 'junior', t: 'Restart all in-flight trips from scratch.', r: 'Fares, driver earnings, safety — all lost.', w: 'Unacceptable for live trips.' },
            { lvl: 'wrong', t: 'Synchronously replicate everything, including locations.', r: '250K writes/s across regions at 60–80 ms RTT?', w: 'Ignores cost and latency.' },
          ],
        },
        f3: {
          q: 'Who decides to fail over, and how?',
          sig: ['fail', 'comm'],
          next: 'f4',
          opts: [
            { lvl: 'staff', t: 'Detection is automated from multiple vantage points (synthetic probes, client error rates, business metrics). Cell/city-level failovers can be automated; full-region failover is human-confirmed via a runbook because false positives are expensive. Target decision in minutes.', r: 'Balanced — automation with judgement.', w: 'Distinguishes blast radius levels.' },
            { lvl: 'senior', t: 'Automatic failover when health checks fail.', r: 'What if the health checker is the thing that\'s partitioned?', w: 'Risk of flapping/false positives.' },
            { lvl: 'junior', t: 'Wait for the cloud provider status page.', r: 'That\'s often 30+ minutes late.', w: 'Slow detection.' },
            { lvl: 'wrong', t: 'A single DNS health check flips everything.', r: 'One probe, one false positive, global failover.', w: 'Fragile.' },
          ],
        },
        f4: {
          q: 'How do you prevent split brain?',
          sig: ['fail', 'depth'],
          next: 'f5',
          opts: [
            { lvl: 'staff', t: 'City ownership is a lease with an epoch in a quorum store across ≥3 regions. Failover increments the epoch; every write carries it; storage rejects stale epochs. A partitioned old region can\'t commit trip writes.', r: 'Exactly right.', w: 'Fencing at the storage layer.' },
            { lvl: 'senior', t: 'The old region is down, so there\'s no split brain.', r: 'What if it\'s partitioned, not down?', w: 'Assumes clean failure.', next: 'f4p' },
            { lvl: 'junior', t: 'Use timestamps and last-write-wins.', r: 'Clocks skew and LWW drops real trips.', w: 'Unsafe conflict resolution.', next: 'f4p' },
            { lvl: 'wrong', t: 'Shut down the old region\'s servers remotely.', r: 'If you can\'t reach it, you can\'t shut it down.', w: 'Requires the connectivity you lost.', next: 'f4p' },
          ],
        },
        f4p: {
          q: '(Pushback) The old region is partitioned but still serving some drivers. What stops it dispatching?',
          sig: ['fail', 'depth'],
          next: 'f5',
          opts: [
            { lvl: 'staff', t: 'It can\'t renew its lease (no quorum), so it stops itself after lease expiry (self-fencing), and any write it attempts carries a stale epoch rejected by storage. Clients get redirected as they reconnect.', r: 'Good — both layers.', w: 'Self-fencing + resource fencing.' },
            { lvl: 'senior', t: 'Its lease expires and it stops.', r: 'And if its clock is wrong?', w: 'Self-fencing alone.' },
            { lvl: 'junior', t: 'Drivers will notice and switch.', r: 'Drivers can\'t see regions.', w: 'Pushes the problem to users.' },
            { lvl: 'wrong', t: 'It\'s fine if both dispatch for a few minutes.', r: 'Double dispatch at city scale is fine?', w: 'Accepts invariant violation.' },
          ],
        },
        f5: {
          q: 'How much spare capacity do you need?',
          sig: ['quant', 'trade'],
          next: 'f6',
          opts: [
            { lvl: 'staff', t: 'With N equal regions, each must peak at ≤ (N−1)/N: 2 → 50%, 3 → 67%, 4 → 75% — plus warm-up for cold caches and connection storms. Either pre-provision or prove fast scale-up in drills.', r: 'Numbers I can take to finance. They\'ll push back though.', w: 'Derives the headroom formula.', next: 'f5x' },
            { lvl: 'senior', t: 'Keep a 20–30% buffer.', r: 'With 2 regions, losing one doubles the other\'s load. Is 30% enough?', w: 'Generic buffer, not derived.' },
            { lvl: 'junior', t: 'Autoscaling will absorb it.', r: 'Autoscaling a whole region\'s load in minutes, when everyone else is also scaling?', w: 'Over-trusts elasticity.' },
            { lvl: 'wrong', t: 'None — we\'ll shed load until it recovers.', r: 'Shed half your riders indefinitely?', w: 'No capacity plan.' },
          ],
        },
        f5x: {
          q: '(Escalation) The CFO says 33% idle headroom across 3 regions is too expensive. Options?',
          sig: ['trade', 'quant'],
          next: 'f6',
          opts: [
            { lvl: 'staff', t: 'Shed by priority during failover (keep P0/P1 only → need maybe 70–80% of normal capacity), fail over at cell/city granularity to spread load across all survivors, use the headroom for preemptible batch work in steady state, and add regions (N=4 → 75%). Quantify cost vs. expected downtime cost.', r: 'That\'s a staff answer — a menu with economics.', w: 'Multiple levers with business framing.' },
            { lvl: 'senior', t: 'Use spot/preemptible instances for the spare capacity.', r: 'Will they be available when a whole region fails?', w: 'One lever, risky availability.' },
            { lvl: 'junior', t: 'Then we can\'t do failover.', r: 'That\'s giving up.', w: 'No options.' },
            { lvl: 'wrong', t: 'Run regions hotter and hope failures are rare.', r: 'Hope again.', w: 'No plan.' },
          ],
        },
        f6: {
          q: '2M driver and rider connections must move to the new region. What happens?',
          sig: ['fail', 'quant'],
          next: 'f7',
          opts: [
            { lvl: 'staff', t: 'Reconnect storm: TLS handshakes and auth spike. Clients use jittered backoff and resume tokens; gateways admission-control handshakes and prioritise on-trip drivers, then available drivers, then riders. Expect a few minutes of degradation and plan capacity for handshakes, not just steady-state connections.', r: 'Very practical.', w: 'Prioritised, rate-limited recovery.' },
            { lvl: 'senior', t: 'DNS changes and clients reconnect.', r: 'All at once?', w: 'Misses the herd.' },
            { lvl: 'junior', t: 'Use a low DNS TTL.', r: 'And when 2M clients honour it in the same 30 s?', w: 'Speeds the stampede.' },
            { lvl: 'wrong', t: 'Connections migrate transparently.', r: 'TCP connections don\'t move between regions.', w: 'Factually wrong.' },
          ],
        },
        f7: {
          q: 'The old region recovers with some writes the new region never saw.',
          sig: ['depth', 'fail'],
          next: 'f8',
          opts: [
            { lvl: 'staff', t: 'Post-epoch writes were rejected, so divergence is limited to the pre-failover replication window. Reconcile by replaying the old region\'s unreplicated log: apply per trip only if behind by version; conflicts go to a resolution queue (fare recompute, support). Payments are idempotent so replays can\'t double-charge.', r: 'Good — bounded divergence, explicit reconciliation.', w: 'Structured reconciliation with safety.' },
            { lvl: 'senior', t: 'Discard the old region\'s data.', r: 'Including completed trips that need billing?', w: 'Data loss.' },
            { lvl: 'junior', t: 'Merge everything with last-write-wins.', r: 'Overwrites newer state with older.', w: 'Unsafe merge.' },
            { lvl: 'wrong', t: 'Fail back immediately to the old region.', r: 'Now you have two failovers and the divergence.', w: 'Compounds risk.' },
          ],
        },
        f8: {
          q: 'How do you test failover without hurting riders?',
          sig: ['comm', 'fail'],
          next: 'f9',
          opts: [
            { lvl: 'staff', t: 'Progressive drills: synthetic city → small real city off-peak → % of a large city → scheduled full-region game day. Abort criteria on match rate and error-budget burn, incident roles staffed, every drill produces action items. Continuous checks on replication lag and backup capacity.', r: 'That\'s an operating model, not just a test.', w: 'Progressive, measured, repeatable.' },
            { lvl: 'senior', t: 'Run failover drills in staging.', r: 'Staging doesn\'t have production\'s traffic or data.', w: 'Insufficient realism.' },
            { lvl: 'junior', t: 'We\'ll find out when it happens.', r: 'That\'s how outages become disasters.', w: 'No testing.' },
            { lvl: 'wrong', t: 'Unplug a production region at peak to be sure.', r: 'Chaos without a blast-radius limit is just an outage.', w: 'Reckless.' },
          ],
        },
        f9: {
          q: 'Curveball: a regulator requires that riders\' data stay in-country. Impact?',
          sig: ['scope', 'trade'],
          next: null,
          opts: [
            { lvl: 'staff', t: 'Residency becomes a placement constraint on home and backup regions per city. If there\'s only one in-country region, failover degrades to AZ-level resilience or an in-country second site; analytics pipelines must keep raw PII in-country and export only aggregates. City homing makes this tractable.', r: 'Good — you connected it back to your model.', w: 'Uses the architecture to absorb a legal constraint.' },
            { lvl: 'senior', t: 'Encrypt the data so it can cross borders.', r: 'Encryption usually doesn\'t satisfy residency rules.', w: 'Misreads the requirement.' },
            { lvl: 'junior', t: 'Build a separate Uber for that country.', r: 'That\'s a fork, not a design.', w: 'Over-reaction.' },
            { lvl: 'wrong', t: 'Ignore it; failover is more important.', r: 'Legal requirements aren\'t optional.', w: 'Non-starter.' },
          ],
        },
      },
    },
  ];

  /* ================================================================== */
  /* PART 5 — Whiteboard builder data + checker                          */
  /* ================================================================== */
  const WB_TYPES = {
    rider: { label: 'Rider app', cls: 'client' },
    driver: { label: 'Driver app', cls: 'client' },
    lb: { label: 'Load balancer', cls: 'edge' },
    gw: { label: 'API gateway', cls: 'edge' },
    push: { label: 'Push gateway', cls: 'edge' },
    loc: { label: 'Location svc', cls: 'svc' },
    geo: { label: 'Geo index (H3)', cls: 'store' },
    match: { label: 'Matcher', cls: 'svc' },
    eta: { label: 'ETA / routing', cls: 'svc' },
    dstate: { label: 'DriverState (CAS)', cls: 'store' },
    quote: { label: 'Quote / pricing', cls: 'svc' },
    trip: { label: 'Trip svc', cls: 'svc' },
    tripdb: { label: 'Trip DB (sharded)', cls: 'store' },
    cache: { label: 'Cache', cls: 'store' },
    kafka: { label: 'Kafka', cls: 'stream' },
    surge: { label: 'Surge pipeline', cls: 'svc' },
    pay: { label: 'Payments', cls: 'svc' },
    ledger: { label: 'Ledger DB', cls: 'store' },
    lake: { label: 'Data lake / analytics', cls: 'stream' },
  };
  const SPOF_TYPES = ['lb', 'gw', 'push', 'loc', 'geo', 'match', 'eta', 'dstate', 'quote', 'trip', 'tripdb', 'kafka', 'pay', 'ledger'];

  function wbCheck(nodes, edges) {
    const res = [];
    const add = (status, title, detail) => res.push({ status, title, detail });
    const has = (t) => nodes.some((n) => n.type === t);
    const ids = (t) => nodes.filter((n) => n.type === t).map((n) => n.id);
    const byId = {};
    nodes.forEach((n) => (byId[n.id] = n));
    const typeOf = (id) => (byId[id] ? byId[id].type : null);
    const edgeT = (a, b, mode) => edges.some((e) => typeOf(e.from) === a && typeOf(e.to) === b && (!mode || e.mode === mode));
    const linked = (a, b) => edgeT(a, b) || edgeT(b, a);
    const reach = (fromType, toType) => {
      const start = ids(fromType);
      const seen = new Set(start);
      const q = start.slice();
      while (q.length) {
        const cur = q.shift();
        if (typeOf(cur) === toType && !start.includes(cur)) return true;
        edges.filter((e) => e.from === cur).forEach((e) => {
          if (!seen.has(e.to)) {
            seen.add(e.to);
            q.push(e.to);
          }
        });
      }
      return false;
    };

    const required = ['rider', 'driver', 'loc', 'geo', 'match', 'eta', 'trip', 'tripdb', 'push', 'kafka', 'pay', 'surge'];
    const missing = required.filter((t) => !has(t));
    if (!has('lb') && !has('gw')) missing.unshift('lb');
    if (missing.length) add('fail', 'Missing core components', 'Add: ' + missing.map((t) => WB_TYPES[t].label).join(', ') + '.');
    else add('pass', 'All core components present', 'Clients, edge, location, geo index, matcher, ETA, trips, push, Kafka, payments, surge.');
    if (!has('dstate')) add('warn', 'No source of truth for driver availability', 'Without a DriverState store (sharded by driver_id, CAS), the geo index becomes the availability source of truth → double-dispatch risk.');
    if (!has('quote')) add('warn', 'No quote/pricing service', 'Riders must be charged the price they saw: a signed, expiring quote referenced by the trip.');
    if (!has('lake')) add('warn', 'No analytics sink', 'Location history and trip events should land in a data lake via Kafka (surge models, ETA training, finance).');

    // clients go through the edge
    const direct = edges.filter((e) => {
      const a = typeOf(e.from), b = typeOf(e.to);
      return (a === 'rider' || a === 'driver') && !['lb', 'gw', 'push'].includes(b);
    });
    if (direct.length) add('fail', 'Clients call internal services directly', direct.map((e) => WB_TYPES[typeOf(e.from)].label + ' → ' + WB_TYPES[typeOf(e.to)].label).join('; ') + '. Route through LB/API gateway (auth, rate-limit, routing).');
    ['rider', 'driver'].forEach((cl) => {
      if (has(cl) && !(edgeT(cl, 'lb') || edgeT(cl, 'gw'))) add('fail', WB_TYPES[cl].label + ' has no path to the edge', 'Connect it to a load balancer / API gateway.');
      if (has(cl) && has('push') && !linked(cl, 'push')) add('fail', WB_TYPES[cl].label + ' not connected to push gateway', 'Offers, trip updates and live driver location need a persistent push channel.');
    });

    // location path
    if (has('driver') && has('loc')) {
      if (reach('driver', 'loc')) add('pass', 'Driver pings reach the location service', 'driver → edge → location svc.');
      else add('fail', 'Driver pings never reach the location service', 'Add driver → LB/gateway → Location svc.');
    }
    if (has('loc') && has('geo')) {
      if (edgeT('loc', 'geo')) add('pass', 'Location svc updates the in-memory geo index', 'Live view is in memory, sharded by cell.');
      else add('fail', 'Geo index is never updated', 'Location svc → Geo index (sync upsert).');
    }
    if (edges.some((e) => typeOf(e.from) === 'loc' && ['tripdb', 'ledger'].includes(typeOf(e.to)))) add('fail', 'Location pings written to an OLTP database', '~250K writes/s of ephemeral data will crush a transactional primary. Use the in-memory index + Kafka.');
    if (has('loc') && has('kafka')) {
      if (edgeT('loc', 'kafka')) add('pass', 'Location stream published to Kafka', 'Durable history and fan-out to surge/tracking/lake without coupling.');
      else add('fail', 'Location stream not published to Kafka', 'Surge, trip tracking and analytics need the stream; produce keyed by driver_id.');
    }
    if (edges.some((e) => typeOf(e.from) === 'loc' && ['surge', 'lake'].includes(typeOf(e.to)) && e.mode === 'sync')) add('fail', 'Synchronous call from ingestion to analytics/surge', 'Hot ingestion path must not block on downstream consumers — decouple via Kafka.');

    // matching
    if (has('match')) {
      if (has('geo') && !edgeT('match', 'geo')) add('fail', 'Matcher doesn\'t query the geo index', 'Candidate generation needs match → geo index.');
      if (has('eta') && !edgeT('match', 'eta')) add('fail', 'Matcher doesn\'t use ETA', 'Rank candidates by road ETA, not straight-line distance.');
      if (has('dstate') && !edgeT('match', 'dstate')) add('fail', 'Matcher doesn\'t reserve via DriverState', 'Reservation must be a CAS on the driver\'s record to prevent double dispatch.');
      else if (has('dstate')) add('pass', 'Reservation via DriverState CAS', 'Single serialization point per driver.');
      if (has('push') && !reach('match', 'push')) add('fail', 'Offers can\'t reach drivers', 'Matcher (or trip svc) → push gateway.');
      if (has('trip') && !(edgeT('trip', 'match') || (edgeT('trip', 'kafka') && edgeT('kafka', 'match')))) add('fail', 'Trip requests never reach the matcher', 'Trip svc → matcher (sync) or via the trip-events stream.');
    }
    if (has('trip') && has('tripdb') && !edgeT('trip', 'tripdb')) add('fail', 'Trip svc doesn\'t persist trips', 'Trip svc → Trip DB.');
    if (has('trip') && has('kafka')) {
      if (edgeT('trip', 'kafka')) add('pass', 'Trip events published (outbox → Kafka)', 'Side effects decoupled from the trip transaction.');
      else add('fail', 'No trip event stream', 'Use the outbox pattern: trip transitions → Kafka → payments, receipts, analytics.');
    }

    // payments
    if (edgeT('trip', 'pay', 'sync')) add('fail', 'Synchronous payments call on the trip hot path', 'Trip completion should not block on a PSP. Outbox → Kafka → payments saga (idempotent).');
    if (has('pay')) {
      if (has('kafka') && edgeT('kafka', 'pay')) add('pass', 'Payments driven asynchronously from events', 'Idempotent consumer + saga.');
      else if (!edgeT('trip', 'pay', 'async')) add('fail', 'Payments not triggered by trip events', 'Kafka → Payments (async).');
      if (has('ledger') && !edgeT('pay', 'ledger')) add('warn', 'Payments don\'t write a ledger', 'Append-only double-entry ledger for auditability.');
      if (!has('ledger')) add('warn', 'No ledger', 'Money movements need an append-only double-entry ledger.');
    }

    // surge
    if (has('surge')) {
      if (has('kafka') && edgeT('kafka', 'surge')) add('pass', 'Surge consumes the event stream', 'Windowed aggregation per cell.');
      else add('fail', 'Surge has no input stream', 'Kafka → Surge pipeline.');
      if (has('quote') && !reach('surge', 'quote') && !(edgeT('quote', 'cache') && edgeT('surge', 'cache')) && !edgeT('quote', 'surge')) add('warn', 'Surge multipliers don\'t reach quotes', 'Publish multipliers to a KV/cache read by the quote service.');
    }

    // analytics
    if (has('lake')) {
      if (has('kafka') && edgeT('kafka', 'lake')) add('pass', 'Analytics fed asynchronously', 'Kafka → data lake.');
      else add('fail', 'Analytics not fed from Kafka', 'Feed the lake from the stream, not from services.');
      const syncLake = edges.filter((e) => typeOf(e.to) === 'lake' && e.mode === 'sync' && typeOf(e.from) !== 'kafka');
      if (syncLake.length) add('fail', 'Synchronous writes to analytics', syncLake.map((e) => WB_TYPES[typeOf(e.from)].label).join(', ') + ' → lake is sync. Analytics must never be on a user-facing path.');
    }
    if (has('cache')) add('pass', 'Cache present', 'Good for quotes/multipliers, profiles and hot reads.');
    else add('warn', 'No cache tier', 'Quotes, surge multipliers, driver/rider profiles and config are hot reads.');

    // SPOFs
    const spofs = nodes.filter((n) => SPOF_TYPES.includes(n.type) && n.replicas < 2);
    if (spofs.length) add('fail', 'Single points of failure', spofs.map((n) => WB_TYPES[n.type].label).join(', ') + ' have ×1. Click the ×N badge to add replicas/instances (≥2, ideally across AZs).');
    else if (nodes.length) add('pass', 'No single points of failure', 'Every critical component runs ≥2 instances.');

    const score = (() => {
      const p = res.filter((r) => r.status === 'pass').length;
      const f = res.filter((r) => r.status === 'fail').length;
      const w = res.filter((r) => r.status === 'warn').length;
      return Math.max(0, Math.round((100 * p) / Math.max(1, p + f + w * 0.5)));
    })();
    return { results: res, score };
  }

  const WB_REF = {
    nodes: [
      ['rider', 20, 30], ['driver', 20, 330], ['lb', 170, 180], ['gw', 320, 180], ['push', 170, 30],
      ['quote', 470, 30], ['trip', 470, 140], ['tripdb', 640, 110], ['cache', 640, 30], ['match', 470, 250],
      ['eta', 640, 210], ['dstate', 640, 290], ['loc', 320, 380], ['geo', 470, 370], ['kafka', 470, 470],
      ['surge', 640, 450], ['pay', 790, 380], ['ledger', 790, 470], ['lake', 790, 290],
    ],
    edges: [
      ['rider', 'lb', 'sync'], ['driver', 'lb', 'sync'], ['lb', 'gw', 'sync'], ['push', 'rider', 'async'], ['push', 'driver', 'async'],
      ['gw', 'quote', 'sync'], ['gw', 'trip', 'sync'], ['gw', 'loc', 'sync'], ['quote', 'cache', 'sync'], ['trip', 'tripdb', 'sync'],
      ['trip', 'match', 'sync'], ['match', 'geo', 'sync'], ['match', 'eta', 'sync'], ['match', 'dstate', 'sync'], ['match', 'push', 'async'],
      ['loc', 'geo', 'sync'], ['loc', 'kafka', 'async'], ['trip', 'kafka', 'async'], ['kafka', 'surge', 'async'], ['surge', 'cache', 'async'],
      ['kafka', 'pay', 'async'], ['pay', 'ledger', 'sync'], ['kafka', 'lake', 'async'], ['kafka', 'push', 'async'],
    ],
    replicas: 3,
  };
  const WB_FLAWED = {
    nodes: [
      ['rider', 20, 60], ['driver', 20, 330], ['lb', 200, 190], ['trip', 400, 110], ['tripdb', 640, 190], ['loc', 400, 330],
      ['match', 400, 220], ['pay', 640, 60], ['lake', 640, 330],
    ],
    edges: [
      ['rider', 'lb', 'sync'], ['driver', 'loc', 'sync'], ['lb', 'trip', 'sync'], ['trip', 'tripdb', 'sync'], ['loc', 'tripdb', 'sync'],
      ['trip', 'match', 'sync'], ['match', 'tripdb', 'sync'], ['trip', 'pay', 'sync'], ['loc', 'lake', 'sync'],
    ],
    replicas: 1,
  };

  /* ================================================================== */
  /* Render                                                              */
  /* ================================================================== */
  function renderDeep(d) {
    return `<h3>${d.title}</h3>
      <p class="muted">${d.context}</p>
      ${c.dialogue(d.lines, 'Transcript — ' + d.label)}
      ${c.diagram(d.diagram, d.caption)}
      ${c.callout('key', 'Interviewer\'s hidden rubric — what they\'re looking for at staff level', c.table(['Signal', 'What a staff answer shows here'], d.rubric.map((r) => ['<b>' + r[0] + '</b>', r[1]])))}
      <div class="grid-2">
        ${c.callout('danger', 'Red flags', '<ul>' + d.redFlags.map((x) => '<li>' + x + '</li>').join('') + '</ul>')}
        ${c.callout('tip', 'If you have 2 more minutes, mention…', '<ul>' + d.twoMore.map((x) => '<li>' + x + '</li>').join('') + '</ul>')}
      </div>
      ${d.scenario ? c.scenario(d.scenario) : ''}
      <p class="small muted">Go deeper: ${d.links.map((l) => L(l)).join(' · ')}</p>`;
  }

  CA.register({
    id: 'deep-dive-interviews',
    section: 'interview',
    order: 210,
    title: 'Full Mock Interview Transcripts & Deep Dives',
    level: 'Expert',
    minutes: 90,
    labs: 2,
    tags: ['interview', 'mock', 'transcript', 'deep dive', 'staff', 'whiteboard', 'branching'],
    summary: 'A complete 60-minute staff-level "Design Uber" interview transcript, ten hard deep dives with rubrics and red flags, a branching choose-your-answer interview with signal scoring, and a whiteboard design checker.',
    render(root, ctx) {
      const timeline = c.table(
        ['Time', 'Phase', 'What you must produce'],
        PHASES.map((p) => [`<span class="mono">${p.ts}</span>`, `<b>${p.label}</b>`, p.goal])
      );
      root.innerHTML = `
<style>
.m-deep-dive-interviews .di-phase { border-left: 3px solid var(--accent2); padding-left: 12px; margin: 18px 0; }
.m-deep-dive-interviews .di-ts { font-family: var(--mono); color: var(--accent); font-size: 0.85em; }
.m-deep-dive-interviews .di-opts { display: grid; gap: 8px; margin: 10px 0; }
.m-deep-dive-interviews .di-opt { text-align: left; background: var(--bg2); border: 1px solid var(--border); color: var(--text); border-radius: 8px; padding: 9px 12px; cursor: pointer; font: inherit; font-size: 0.92em; }
.m-deep-dive-interviews .di-opt:hover { border-color: var(--accent); }
.m-deep-dive-interviews .di-q { font-weight: 700; padding: 10px 12px; background: #12203d; border-radius: 10px; }
.m-deep-dive-interviews .di-trans { max-height: 420px; overflow-y: auto; }
.m-deep-dive-interviews .di-sigrow { display: grid; grid-template-columns: 150px 1fr 48px; gap: 8px; align-items: center; margin: 4px 0; font-size: 0.88em; }
.m-deep-dive-interviews .lvl-staff { color: var(--good); } .m-deep-dive-interviews .lvl-senior { color: var(--accent); }
.m-deep-dive-interviews .lvl-junior { color: var(--warn); } .m-deep-dive-interviews .lvl-wrong { color: var(--bad); }
.m-deep-dive-interviews .wb-wrap { overflow: auto; border: 1px solid var(--border); border-radius: 10px; background: #070b16; }
.m-deep-dive-interviews .wb-canvas { position: relative; width: 960px; height: 540px; }
.m-deep-dive-interviews .wb-canvas svg { position: absolute; inset: 0; width: 100%; height: 100%; }
.m-deep-dive-interviews .wb-node { position: absolute; width: 128px; height: 46px; border-radius: 9px; border: 2px solid var(--border); background: var(--panel2); font-size: 0.78em; display: flex; align-items: center; justify-content: center; text-align: center; cursor: grab; user-select: none; padding: 2px 18px 2px 6px; line-height: 1.15; }
.m-deep-dive-interviews .wb-node.client { border-color: #64748b; } .m-deep-dive-interviews .wb-node.edge { border-color: #3b82f6; }
.m-deep-dive-interviews .wb-node.svc { border-color: #a78bfa; } .m-deep-dive-interviews .wb-node.store { border-color: #f97316; }
.m-deep-dive-interviews .wb-node.stream { border-color: #22c55e; }
.m-deep-dive-interviews .wb-node.sel { box-shadow: 0 0 0 3px #eab30899; }
.m-deep-dive-interviews .wb-node.spof { background: #2c0d0d; }
.m-deep-dive-interviews .wb-rep { position: absolute; right: 2px; top: 2px; font-size: 0.85em; font-family: var(--mono); background: #0b1020; border: 1px solid var(--border); border-radius: 4px; padding: 0 3px; cursor: pointer; }
.m-deep-dive-interviews .wb-del { position: absolute; right: 2px; bottom: 2px; font-size: 0.8em; cursor: pointer; color: var(--bad); }
.m-deep-dive-interviews .wb-pal { display: flex; flex-wrap: wrap; gap: 6px; margin: 8px 0; }
.m-deep-dive-interviews .wb-res li { margin: 3px 0; }
</style>

<h2>How to use this module</h2>
<p>This is the interview, end to end, at the depth expected for <b>staff and senior-staff</b> roles. Read the full transcript once to
internalise the <i>shape</i> of a strong interview: scope → numbers → APIs → architecture in 25 minutes, then two or three deep dives where the
level is actually decided. Then work through the ten deep dives (tabs) — each has a long transcript with pushback, weak-vs-strong contrasts,
the interviewer's hidden rubric, a diagram, red flags, and what to add if you have two extra minutes. Finally, practise live: the
<b>choose-your-answer interview</b> scores you on six signals, and the <b>whiteboard builder</b> checks your architecture against the requirements.</p>
${timeline}
${c.callout('key', 'What actually decides the level', `<ul>
<li><b>Senior</b>: correct, complete design; handles the standard follow-ups when asked.</li>
<li><b>Staff</b>: drives the interview; quantifies before choosing; names trade-offs and picks; finds failure modes <i>before</i> being asked; talks about operability, rollout and migration.</li>
<li><b>Senior staff</b>: all of the above plus organisational and economic reasoning — cost, team boundaries, multi-quarter migration plans, what not to build.</li></ul>`)}

<h2>The full mock interview (60 minutes)</h2>
<p>Read it as a script. Notice how the candidate converts every number into a decision and pre-empts the deep dives (e.g., separating
DriverState from the geo index during the data-model phase sets up the double-dispatch answer 20 minutes later).</p>
${PHASES.map((p) => `<div class="di-phase"><div class="di-ts">⏱ ${p.ts}</div><h3 style="margin-top:4px">${p.label}</h3>
  <p class="muted small"><b>Goal:</b> ${p.goal}</p>
  ${c.dialogue(p.lines)}${p.diagram ? c.diagram(p.diagram, 'The high-level design drawn at ~minute 18. Sync calls on the request path; everything else async via Kafka/outbox.') : ''}</div>`).join('')}

<h2>Ten deep dives (interview format)</h2>
<p>Each tab is a self-contained deep dive with at least a dozen exchanges. Practise saying the candidate lines out loud — then try the
branching lab below, where the interviewer reacts to <i>your</i> choices.</p>
${c.tabs(DEEP.map((d) => ({ label: d.label, html: renderDeep(d) })))}

<h2>Live Lab 1 — Choose-your-answer interview</h2>
${c.lab('Branching interview engine', 'Pick a scenario. At each step choose the answer you would give. The interviewer reacts to your choice — weak answers trigger pushback, strong answers trigger harder escalations. At the end you get a signal profile (radar) across scoping, quantification, trade-offs, depth, failure modes and communication, plus a level calibration.', `
  <div class="controls">
    <span>Scenario:</span>
    ${BRANCH.map((s, i) => `<button class="btn btn-sm${i === 0 ? ' btn-primary' : ''}" data-scn="${i}">${s.title}</button>`).join('')}
    <label><input type="checkbox" id="di-reveal"> reveal answer level immediately</label>
    <button class="btn btn-sm btn-ghost" id="di-restart">↺ Restart</button>
  </div>
  <div class="row small muted" id="di-progress"></div>
  <div class="dialogue di-trans" id="di-trans"></div>
  <div id="di-ask"></div>
  <div id="di-result"></div>`)}

<h2>Live Lab 2 — Whiteboard builder &amp; design checker</h2>
${c.lab('Build the architecture, then let the checker review it', 'Click a component in the palette to add it. Drag boxes to arrange them. Switch to <b>Connect</b> mode and click a source then a target to draw an arrow (sync or async). Click the <span class="mono">×N</span> badge to change instance count; click an arrow to toggle sync/async (third click deletes). Then press <b>Check design</b>. Try the flawed design first and fix it.', `
  <div class="controls">
    <label>Mode <select id="wb-mode"><option value="move">Move / select</option><option value="connect">Connect</option></select></label>
    <label>Arrow type <select id="wb-etype"><option value="sync">sync (request/response)</option><option value="async">async (stream / event)</option></select></label>
    <button class="btn btn-sm btn-primary" id="wb-check">✔ Check design</button>
    <button class="btn btn-sm" id="wb-flawed">Load flawed design</button>
    <button class="btn btn-sm" id="wb-ref">Load reference design</button>
    <button class="btn btn-sm btn-ghost" id="wb-clear">Clear</button>
  </div>
  <div class="wb-pal" id="wb-pal">${Object.keys(WB_TYPES).map((k) => `<button class="btn btn-xs" data-add="${k}">+ ${WB_TYPES[k].label}</button>`).join('')}</div>
  <div class="small muted" id="wb-hint">Mode: move. Tip: solid arrows = sync, dashed = async.</div>
  <div class="wb-wrap"><div class="wb-canvas" id="wb-canvas"><svg id="wb-svg"><defs>
    <marker id="wb-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" fill="#94a3b8"></path></marker>
  </defs><g id="wb-edges"></g></svg></div></div>
  ${c.stats([{ label: 'Design score', value: '—', id: 'wb-score' }, { label: 'Failures', value: '—', id: 'wb-fails', tone: 'bad' }, { label: 'Warnings', value: '—', id: 'wb-warns', tone: 'warn' }, { label: 'Components', value: '0', id: 'wb-count' }])}
  <ul class="wb-res" id="wb-res"><li class="muted">Press "Check design" to get feedback.</li></ul>`)}

<h2>How interviews go wrong (and how to recover)</h2>
${c.scenario({
  title: 'You reach minute 35 still drawing boxes',
  severity: 'high',
  context: 'Requirements and estimation took 15 minutes; the high-level design is half done; the interviewer starts looking at the clock.',
  symptoms: ['Interviewer asks "can we skip ahead?"', 'No deep dive started by minute 35', 'You are explaining the load balancer in detail'],
  rootCause: 'No time budget; depth spent on low-signal components.',
  impact: 'The interviewer never sees depth — the most heavily weighted staff signal. Typical outcome: "solid senior, didn\'t see staff depth".',
  solutions: [
    { name: 'Time-box with checkpoints', how: 'Say the plan out loud at minute 0 ("5 scope, 5 numbers, 5 APIs, 10 HLD, then deep dives") and check yourself at 10/25/40.', pros: ['Interviewer sees you drive'], cons: ['Must be disciplined about cutting'], when: 'Every interview.' },
    { name: 'Draw the skeleton first', how: 'Draw all boxes with one line each in 3 minutes, then walk the flow; add detail only where asked.', pros: ['Complete picture early'], cons: ['Looks shallow for a minute'], when: 'When HLD is running long.' },
    { name: 'Propose the deep dive yourself', how: '"The riskiest part is matching correctness — can I go deep there?"', pros: ['Shows judgement'], cons: ['Interviewer may redirect'], when: 'At ~minute 25.' },
  ],
  takeaway: 'Depth is scored, breadth is expected. Protect 25+ minutes for deep dives.',
})}
${c.scenario({
  title: 'Rabbit hole: 12 minutes on one detail',
  severity: 'medium',
  context: 'You start explaining Hungarian algorithm internals; the interviewer wanted the double-dispatch invariant.',
  symptoms: ['Interviewer goes quiet', 'You are deriving formulas', 'Questions start with "at a higher level…"'],
  rootCause: 'Depth chosen by comfort, not by what the interviewer is probing.',
  impact: 'Misses the signal they were testing; burns time.',
  solutions: [
    { name: 'Depth check-ins', how: 'After ~2 minutes on a subtopic: "Want me to go deeper here or move to correctness?"', pros: ['Keeps you aligned'], cons: ['Too frequent check-ins look unsure'], when: 'Every subtopic.' },
    { name: 'Answer in layers', how: 'One-sentence answer → the trade-off → the detail only if asked.', pros: ['Interviewer controls depth'], cons: [], when: 'Always.' },
  ],
  takeaway: 'Go deep where the interviewer is probing, not where you are comfortable.',
})}
${c.scenario({
  title: 'You don\'t know the answer',
  severity: 'medium',
  context: '"How exactly does H3 handle pentagons?" — you don\'t remember.',
  symptoms: ['Temptation to bluff', 'Long silence'],
  rootCause: 'Treating the interview as a knowledge exam instead of a reasoning exercise.',
  impact: 'Bluffing is caught quickly and destroys trust in everything else you said.',
  solutions: [
    { name: 'Reason from first principles', how: '"I don\'t remember the specifics. A sphere can\'t be tiled by hexagons alone, so there must be a few special cells; for matching I\'d make sure the k-ring code handles irregular neighbours and test with cells near them." (H3 does have 12 pentagons per resolution.)', pros: ['Shows reasoning'], cons: [], when: 'Factual gaps.' },
    { name: 'Bound the impact', how: 'Explain why it does or doesn\'t matter for the design and how you\'d find out.', pros: ['Staff-like judgement'], cons: [], when: 'Detail questions.' },
  ],
  takeaway: 'Saying "I don\'t know — here\'s how I\'d reason about it" is a staff signal; bluffing is a red flag.',
})}

${c.quiz([
  { q: 'Why should driver location pings not be written to the trip database?', options: ['The trip DB can\'t store floats', '~250K overwrite-only writes/s of seconds-lived data would saturate an OLTP primary; it belongs in an in-memory index + stream', 'Location data is confidential', 'Because PostGIS doesn\'t support H3'], answer: 1, explain: 'It is a write-rate and data-lifetime mismatch. Live view in memory, history via Kafka to the lake.' },
  { q: 'What actually guarantees a driver is never dispatched twice?', options: ['One matcher per partition', 'A Redis lock with TTL', 'A CAS on the driver\'s record in the store that owns that driver_id, with a fencing epoch', 'Checking driver status before sending the offer'], answer: 2, explain: 'Ownership is an optimisation; the invariant is a single serialization point per driver with fencing.' },
  { q: 'With 3 equal active regions, what is the maximum safe peak utilisation per region to survive one region loss without shedding?', options: ['33%', '50%', '~67%', '90%'], answer: 2, explain: '(N−1)/N = 2/3. With 2 regions it is 50%.' },
  { q: 'A PSP capture call times out. What is the correct next step?', options: ['Retry with a new idempotency key', 'Mark it failed and charge the backup card', 'Mark UNKNOWN; retry with the same key or query the PSP; reconcile', 'Refund immediately'], answer: 2, explain: 'A timeout is an unknown outcome, not a failure.' },
  { q: 'Why is rider-level A/B testing biased for matching changes?', options: ['Sample sizes are too small', 'Treatment and control share the same drivers, so one arm affects the other (interference)', 'Riders talk to each other', 'It isn\'t biased'], answer: 1, explain: 'Marketplace interference — switchback tests randomise by area × time instead.' },
  { q: 'Three layers each retry 3× on timeout. Worst-case load amplification on the bottom service?', options: ['3×', '9×', '27×', '6×'], answer: 2, explain: '3 × 3 × 3. Retry at one layer, within a budget.' },
])}
${c.takeaways([
  'Spend ≤25 minutes on scope, numbers, APIs and the high-level design; the level is decided in the deep dives.',
  'Separate data by consistency needs: ephemeral location (in-memory, eventual), driver/trip state (CAS per key), money (idempotent sagas + ledger).',
  'Correctness lives in one place (per-driver CAS with fencing); everything else may be stale.',
  'For each deep dive: options → decision with trade-off → numbers → failure modes → operability → rollout.',
  'Pre-empt the pushback: hot cells, retry storms, split brain, double charges, reconnect storms.',
  'Close with a summary, top risks and next steps — that is how a staff engineer leaves the room.',
])}
`;

      /* -------------------- Lab 1: branching engine -------------------- */
      const transEl = root.querySelector('#di-trans');
      const askEl = root.querySelector('#di-ask');
      const resEl = root.querySelector('#di-result');
      const progEl = root.querySelector('#di-progress');
      const revealCb = root.querySelector('#di-reveal');
      let st = null;
      const lvlLabel = { staff: 'Staff', senior: 'Senior', junior: 'Junior', wrong: 'Wrong' };
      function line(cls, who, html) {
        const d = document.createElement('div');
        d.className = 'dlg-line ' + cls;
        d.innerHTML = `<div class="dlg-who">${who}</div><div class="dlg-text">${html}</div>`;
        transEl.appendChild(d);
        transEl.scrollTop = transEl.scrollHeight;
      }
      function startScenario(i) {
        const s = BRANCH[i];
        st = { s, idx: i, node: s.start, pts: {}, max: {}, history: [], rand: sim.rng((Date.now() & 0xffff) + i * 7919) };
        SIGNALS.forEach(([k]) => { st.pts[k] = 0; st.max[k] = 0; });
        transEl.innerHTML = '';
        resEl.innerHTML = '';
        root.querySelectorAll('[data-scn]').forEach((b) => b.classList.toggle('btn-primary', Number(b.dataset.scn) === i));
        line('dlg-note', '📝 Setup', s.intro);
        askNode();
      }
      function askNode() {
        const n = st.s.nodes[st.node];
        line('dlg-i', '🧑‍💼 Interviewer', n.q);
        const order = n.opts.map((o, j) => j);
        for (let k = order.length - 1; k > 0; k--) {
          const r = Math.floor(st.rand() * (k + 1));
          [order[k], order[r]] = [order[r], order[k]];
        }
        progEl.textContent = `Decision ${st.history.length + 1} · ${st.s.title} · tests: ${n.sig.map((k) => SIGNALS.find((x) => x[0] === k)[1]).join(', ')}`;
        askEl.innerHTML = `<div class="di-opts">${order
          .map((j) => `<button class="di-opt" data-opt="${j}" data-lvl="${n.opts[j].lvl}">${String.fromCharCode(65 + order.indexOf(j))}. ${n.opts[j].t}</button>`)
          .join('')}</div>`;
        askEl.querySelectorAll('[data-opt]').forEach((b) => b.addEventListener('click', () => choose(Number(b.dataset.opt))));
      }
      function choose(j) {
        const n = st.s.nodes[st.node];
        const o = n.opts[j];
        const sigs = n.sig.includes('comm') ? n.sig : n.sig.concat('comm');
        sigs.forEach((k) => {
          const w = k === 'comm' && !n.sig.includes('comm') ? 0.5 : 1;
          st.pts[k] += LVL_PTS[o.lvl] * w;
          st.max[k] += 3 * w;
        });
        st.history.push({ q: n.q, lvl: o.lvl, w: o.w, node: st.node });
        line('dlg-c', '🙋 You' + (revealCb.checked ? ` <span class="lvl-${o.lvl}">(${lvlLabel[o.lvl]})</span>` : ''), o.t);
        line(o.lvl === 'staff' ? 'dlg-good' : o.lvl === 'wrong' || o.lvl === 'junior' ? 'dlg-bad' : 'dlg-note', o.lvl === 'staff' ? '✅ Coach' : '📝 Coach', `<span class="lvl-${o.lvl}"><b>${lvlLabel[o.lvl]}-level answer.</b></span> ${o.w}`);
        line('dlg-i', '🧑‍💼 Interviewer', o.r);
        const next = o.next !== undefined ? o.next : n.next;
        if (next && st.s.nodes[next]) {
          st.node = next;
          askNode();
        } else finish();
      }
      function finish() {
        askEl.innerHTML = '';
        progEl.textContent = `Finished · ${st.history.length} decisions`;
        const pct = {};
        SIGNALS.forEach(([k]) => (pct[k] = st.max[k] ? st.pts[k] / st.max[k] : 0));
        const vals = SIGNALS.map(([k]) => pct[k]);
        const avg = vals.reduce((a, b) => a + b, 0) / vals.length;
        const counts = { staff: 0, senior: 0, junior: 0, wrong: 0 };
        st.history.forEach((h) => counts[h.lvl]++);
        const verdict = avg >= 0.85 ? ['Strong staff signal', 'good'] : avg >= 0.7 ? ['Staff-leaning / strong senior', 'good'] : avg >= 0.5 ? ['Senior signal', 'warn'] : ['Below senior bar — review the deep dives', 'bad'];
        const weakest = SIGNALS.slice().sort((a, b) => pct[a[0]] - pct[b[0]])[0];
        resEl.innerHTML = `<h3>Your signal profile</h3>
          <div class="grid-2"><div><canvas id="di-radar" style="height:300px"></canvas></div><div>
          ${SIGNALS.map(([k, label]) => `<div class="di-sigrow"><span>${label}</span><div class="meter"><div style="width:${Math.round(pct[k] * 100)}%;background:${pct[k] >= 0.8 ? '#22c55e' : pct[k] >= 0.55 ? '#60a5fa' : pct[k] >= 0.35 ? '#eab308' : '#ef4444'}"></div></div><span class="mono" data-sig="${k}">${Math.round(pct[k] * 100)}%</span></div>`).join('')}
          <p><b>Overall:</b> <span class="mono" id="di-overall">${Math.round(avg * 100)}%</span> — <span class="${verdict[1]}" id="di-verdict">${verdict[0]}</span></p>
          <p class="small">Answers: <span class="lvl-staff">${counts.staff} staff</span> · <span class="lvl-senior">${counts.senior} senior</span> · <span class="lvl-junior">${counts.junior} junior</span> · <span class="lvl-wrong">${counts.wrong} wrong</span>. Weakest signal: <b>${weakest[1]}</b>.</p>
          </div></div>
          ${c.table(['#', 'Question', 'Your level', 'Why'], st.history.map((h, i) => [String(i + 1), h.q, `<span class="lvl-${h.lvl}">${lvlLabel[h.lvl]}</span>`, h.w]))}`;
        drawRadar(resEl.querySelector('#di-radar'), vals);
      }
      function drawRadar(canvas, vals) {
        const p = sim.prepCanvas(canvas);
        if (!p) return;
        const { ctx: g, w, h } = p;
        const cx = w / 2, cy = h / 2 + 6, R = Math.min(w, h) / 2 - 42;
        const n = vals.length;
        const ang = (i) => -Math.PI / 2 + (i * 2 * Math.PI) / n;
        g.strokeStyle = '#22304d';
        for (let r = 1; r <= 4; r++) {
          g.beginPath();
          for (let i = 0; i <= n; i++) {
            const a = ang(i % n), x = cx + (R * r / 4) * Math.cos(a), y = cy + (R * r / 4) * Math.sin(a);
            i ? g.lineTo(x, y) : g.moveTo(x, y);
          }
          g.stroke();
        }
        g.font = '11px ui-monospace, monospace';
        g.fillStyle = '#94a3b8';
        SIGNALS.forEach(([, label], i) => {
          const a = ang(i);
          g.beginPath(); g.moveTo(cx, cy); g.lineTo(cx + R * Math.cos(a), cy + R * Math.sin(a)); g.stroke();
          const tx = cx + (R + 16) * Math.cos(a), ty = cy + (R + 16) * Math.sin(a);
          g.fillText(label, tx - g.measureText(label).width / 2, ty + 4);
        });
        g.beginPath();
        vals.forEach((v, i) => {
          const a = ang(i), x = cx + R * Math.max(0.02, v) * Math.cos(a), y = cy + R * Math.max(0.02, v) * Math.sin(a);
          i ? g.lineTo(x, y) : g.moveTo(x, y);
        });
        g.closePath();
        g.fillStyle = 'rgba(167,139,250,0.35)';
        g.strokeStyle = '#a78bfa';
        g.lineWidth = 2;
        g.fill();
        g.stroke();
      }
      root.querySelectorAll('[data-scn]').forEach((b) => b.addEventListener('click', () => startScenario(Number(b.dataset.scn))));
      root.querySelector('#di-restart').addEventListener('click', () => startScenario(st ? st.idx : 0));
      startScenario(0);

      /* -------------------- Lab 2: whiteboard -------------------- */
      const canvasEl = root.querySelector('#wb-canvas');
      const edgesG = root.querySelector('#wb-edges');
      const modeSel = root.querySelector('#wb-mode');
      const etypeSel = root.querySelector('#wb-etype');
      const hint = root.querySelector('#wb-hint');
      const NW = 128, NH = 46;
      let wb = { nodes: [], edges: [], seq: 0 };
      let connectFrom = null;
      let drag = null;
      function load(design) {
        wb = { nodes: [], edges: [], seq: 0 };
        const map = {};
        design.nodes.forEach(([t, x, y]) => {
          const id = 'n' + ++wb.seq;
          map[t] = id;
          wb.nodes.push({ id, type: t, x, y, replicas: design.replicas });
        });
        design.edges.forEach(([a, b, m]) => wb.edges.push({ from: map[a], to: map[b], mode: m }));
        connectFrom = null;
        draw();
      }
      function addNode(t) {
        const k = wb.nodes.length;
        wb.nodes.push({ id: 'n' + ++wb.seq, type: t, x: 20 + (k % 6) * 150, y: 20 + Math.floor(k / 6) * 80 % 480, replicas: 1 });
        draw();
      }
      function clip(a, b) {
        const ax = a.x + NW / 2, ay = a.y + NH / 2, bx = b.x + NW / 2, by = b.y + NH / 2;
        const dx = bx - ax, dy = by - ay;
        const s = Math.min(dx ? (NW / 2 + 4) / Math.abs(dx) : Infinity, dy ? (NH / 2 + 4) / Math.abs(dy) : Infinity, 1);
        const s2 = Math.min(dx ? (NW / 2) / Math.abs(dx) : Infinity, dy ? (NH / 2) / Math.abs(dy) : Infinity, 1);
        return { x1: ax + dx * s2, y1: ay + dy * s2, x2: bx - dx * s, y2: by - dy * s };
      }
      function draw() {
        canvasEl.querySelectorAll('.wb-node').forEach((n) => n.remove());
        const byId = {};
        wb.nodes.forEach((n) => (byId[n.id] = n));
        edgesG.innerHTML = wb.edges
          .map((e, i) => {
            const a = byId[e.from], b = byId[e.to];
            if (!a || !b) return '';
            const p = clip(a, b);
            return `<g data-edge="${i}" style="cursor:pointer"><line x1="${p.x1}" y1="${p.y1}" x2="${p.x2}" y2="${p.y2}" stroke="transparent" stroke-width="12"></line>
              <line x1="${p.x1}" y1="${p.y1}" x2="${p.x2}" y2="${p.y2}" stroke="${e.mode === 'async' ? '#22c55e' : '#94a3b8'}" stroke-width="1.6" ${e.mode === 'async' ? 'stroke-dasharray="6 4"' : ''} marker-end="url(#wb-arrow)"></line></g>`;
          })
          .join('');
        const spofIds = new Set(wb.nodes.filter((n) => SPOF_TYPES.includes(n.type) && n.replicas < 2).map((n) => n.id));
        wb.nodes.forEach((n) => {
          const el = document.createElement('div');
          el.className = `wb-node ${WB_TYPES[n.type].cls}${connectFrom === n.id ? ' sel' : ''}${spofIds.has(n.id) ? ' spof' : ''}`;
          el.style.left = n.x + 'px';
          el.style.top = n.y + 'px';
          el.dataset.node = n.id;
          el.innerHTML = `${WB_TYPES[n.type].label}${n.type === 'rider' || n.type === 'driver' ? '' : `<span class="wb-rep" data-rep="${n.id}" title="instances">×${n.replicas}</span>`}<span class="wb-del" data-del="${n.id}" title="remove">✕</span>`;
          canvasEl.appendChild(el);
        });
        root.querySelector('#wb-count .stat-value').textContent = wb.nodes.length;
      }
      canvasEl.addEventListener('click', (e) => {
        const rep = e.target.closest('[data-rep]');
        if (rep) {
          const n = wb.nodes.find((x) => x.id === rep.dataset.rep);
          n.replicas = n.replicas >= 3 ? 1 : n.replicas + 1;
          return draw();
        }
        const del = e.target.closest('[data-del]');
        if (del) {
          const id = del.dataset.del;
          wb.nodes = wb.nodes.filter((x) => x.id !== id);
          wb.edges = wb.edges.filter((x) => x.from !== id && x.to !== id);
          if (connectFrom === id) connectFrom = null;
          return draw();
        }
        const eg = e.target.closest('[data-edge]');
        if (eg) {
          const ed = wb.edges[Number(eg.dataset.edge)];
          if (ed.mode === 'sync') ed.mode = 'async';
          else wb.edges.splice(Number(eg.dataset.edge), 1);
          return draw();
        }
        const nodeEl = e.target.closest('[data-node]');
        if (nodeEl && modeSel.value === 'connect') {
          const id = nodeEl.dataset.node;
          if (!connectFrom) {
            connectFrom = id;
            hint.textContent = 'Now click the target component.';
          } else if (connectFrom !== id) {
            if (!wb.edges.some((x) => x.from === connectFrom && x.to === id)) wb.edges.push({ from: connectFrom, to: id, mode: etypeSel.value });
            connectFrom = null;
            hint.textContent = 'Arrow added. Click another source, or switch to Move mode.';
          } else {
            connectFrom = null;
          }
          draw();
        }
      });
      canvasEl.addEventListener('pointerdown', (e) => {
        if (modeSel.value !== 'move' || e.target.closest('[data-rep],[data-del]')) return;
        const nodeEl = e.target.closest('[data-node]');
        if (!nodeEl) return;
        const n = wb.nodes.find((x) => x.id === nodeEl.dataset.node);
        drag = { n, el: nodeEl, sx: e.clientX, sy: e.clientY, ox: n.x, oy: n.y };
        e.preventDefault();
      });
      const onMove = (e) => {
        if (!drag) return;
        drag.n.x = Math.max(0, Math.min(960 - NW, drag.ox + e.clientX - drag.sx));
        drag.n.y = Math.max(0, Math.min(540 - NH, drag.oy + e.clientY - drag.sy));
        drag.el.style.left = drag.n.x + 'px';
        drag.el.style.top = drag.n.y + 'px';
      };
      const onUp = () => {
        if (drag) {
          drag = null;
          draw();
        }
      };
      document.addEventListener('pointermove', onMove);
      document.addEventListener('pointerup', onUp);
      ctx.onCleanup(() => {
        document.removeEventListener('pointermove', onMove);
        document.removeEventListener('pointerup', onUp);
      });
      modeSel.addEventListener('change', () => {
        connectFrom = null;
        hint.textContent = modeSel.value === 'connect' ? 'Connect mode: click a source component, then a target.' : 'Move mode: drag components to arrange them.';
        draw();
      });
      root.querySelector('#wb-pal').addEventListener('click', (e) => {
        const b = e.target.closest('[data-add]');
        if (b) addNode(b.dataset.add);
      });
      root.querySelector('#wb-ref').addEventListener('click', () => load(WB_REF));
      root.querySelector('#wb-flawed').addEventListener('click', () => load(WB_FLAWED));
      root.querySelector('#wb-clear').addEventListener('click', () => load({ nodes: [], edges: [], replicas: 1 }));
      root.querySelector('#wb-check').addEventListener('click', () => {
        const r = wbCheck(wb.nodes, wb.edges);
        const icon = { pass: '✅', warn: '⚠️', fail: '❌' };
        const order = { fail: 0, warn: 1, pass: 2 };
        root.querySelector('#wb-res').innerHTML = r.results
          .slice()
          .sort((a, b) => order[a.status] - order[b.status])
          .map((x) => `<li data-status="${x.status}">${icon[x.status]} <b>${x.title}</b> — <span class="muted">${x.detail}</span></li>`)
          .join('');
        root.querySelector('#wb-score .stat-value').textContent = r.score + '/100';
        root.querySelector('#wb-fails .stat-value').textContent = r.results.filter((x) => x.status === 'fail').length;
        root.querySelector('#wb-warns .stat-value').textContent = r.results.filter((x) => x.status === 'warn').length;
      });
      load(WB_FLAWED);
    },
  });
})();
