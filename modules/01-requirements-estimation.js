(function () {
  const { c, sim } = CA;

  /* ------------------------------------------------------------------ */
  /* Static content helpers                                              */
  /* ------------------------------------------------------------------ */
  const STYLE = `<style>
    .m-requirements-estimation .re-grid { display: grid; grid-template-columns: 1.1fr 1fr; gap: 14px; }
    @media (max-width: 900px) { .m-requirements-estimation .re-grid { grid-template-columns: 1fr; } }
    .m-requirements-estimation .re-sl { display: grid; grid-template-columns: 210px 1fr 92px; gap: 8px; align-items: center; margin: 4px 0; font-size: 0.88em; }
    .m-requirements-estimation .re-sl input { width: 100%; }
    .m-requirements-estimation .re-sl .control-val { text-align: right; }
    .m-requirements-estimation .re-impl { list-style: none; padding: 0; margin: 8px 0; }
    .m-requirements-estimation .re-impl li { padding: 7px 10px; margin: 5px 0; border-radius: 8px; border: 1px solid var(--border); font-size: 0.9em; background: var(--bg2); }
    .m-requirements-estimation .re-impl li.lvl-crit { border-color: #991b1b; background: #2c0d0d; }
    .m-requirements-estimation .re-impl li.lvl-warn { border-color: #854d0e; background: #2a2108; }
    .m-requirements-estimation .re-impl li.lvl-ok { border-color: #166534; background: #0b2a1c; }
    .m-requirements-estimation .re-tri { display: grid; grid-template-columns: 1fr auto; gap: 8px; align-items: center; padding: 8px 10px; border: 1px solid var(--border); border-radius: 8px; margin: 6px 0; background: var(--bg2); }
    .m-requirements-estimation .re-tri.ok { border-color: #166534; background: #0b2a1c; }
    .m-requirements-estimation .re-tri.no { border-color: #991b1b; background: #2c0d0d; }
    .m-requirements-estimation .re-tri .re-why { grid-column: 1 / -1; font-size: 0.86em; color: #cbd5e1; }
    .m-requirements-estimation .re-tri .btn.sel { outline: 2px solid var(--accent); }
    .m-requirements-estimation .re-score { font-family: var(--mono); font-size: 1.05em; }
    .m-requirements-estimation .re-assump td:first-child { white-space: nowrap; }
    .m-requirements-estimation .re-clock { display: grid; grid-template-columns: repeat(auto-fit, minmax(120px, 1fr)); gap: 6px; margin: 10px 0; }
    .m-requirements-estimation .re-clock div { padding: 8px; border-radius: 8px; background: var(--bg2); border: 1px solid var(--border); font-size: 0.85em; }
    .m-requirements-estimation .re-clock b { display: block; font-family: var(--mono); color: #93c5fd; }
  </style>`;

  const CODE_ESTIMATE_PY = `
# Back-of-the-envelope for Uber, written the way you'd say it out loud.
# Every constant is an ASSUMPTION — say it, write it on the board, move on.
TRIPS_PER_DAY      = 25e6     # public order of magnitude (~9-11B trips/yr in 2023-24 reports)
PEAK_TO_AVG        = 3        # Fri/Sat night, NYE, rain, concerts push this to 5x locally
DRIVERS_ONLINE_PK  = 1e6      # assumption: concurrent online drivers at global peak
LOC_INTERVAL_S     = 4        # driver app sends a GPS fix every ~4 s
LOC_WIRE_BYTES     = 200      # protobuf payload + framing + TLS + TCP/IP amortised
RIDER_SESSIONS_PK  = 2e6      # riders with the app open watching cars at peak
NEARBY_REFRESH_S   = 5
AVG_TRIP_MIN       = 18

avg_trips_s   = TRIPS_PER_DAY / 86_400                 # ~290 /s
peak_trips_s  = avg_trips_s * PEAK_TO_AVG               # ~870 /s  -> round to 1K/s
loc_writes_s  = DRIVERS_ONLINE_PK / LOC_INTERVAL_S      # 250K /s  <-- the number that shapes the design
ingest_MBps   = loc_writes_s * LOC_WIRE_BYTES / 1e6     # 50 MB/s = 400 Mbit/s
nearby_qps    = RIDER_SESSIONS_PK / NEARBY_REFRESH_S    # 400K geo reads /s
live_trips    = peak_trips_s * AVG_TRIP_MIN * 60        # ~940K concurrent trips (Little's law)
track_push_s  = live_trips / LOC_INTERVAL_S             # ~235K pushes/s driver->rider
connections   = DRIVERS_ONLINE_PK + RIDER_SESSIONS_PK   # ~3M long-lived connections

print(f"{avg_trips_s:.0f} avg/s, {peak_trips_s:.0f} peak/s, {loc_writes_s:,.0f} loc writes/s")
print(f"{ingest_MBps:.0f} MB/s ingest, {nearby_qps:,.0f} nearby qps, {live_trips:,.0f} live trips")
`;

  const CODE_LITTLE = `
Little's law:  L = λ × W
  λ (arrival rate of trips at peak)   = 870 trips/s
  W (time a trip stays "live")         = 18 min trip + ~5 min pickup = 23 min = 1,380 s
  L (concurrent live trips)            = 870 × 1,380 ≈ 1.2M live trips at peak

Use it everywhere:
  concurrent offers outstanding = offers/s × avg offer wait (≈ 1.3K/s × 6 s ≈ 8K)
  concurrent WebSockets          = sessions started/s × avg session length
  in-flight payment auths        = auths/s × p50 PSP latency (≈ 1K/s × 0.8 s ≈ 800)
`;

  const CODE_STORAGE = `
TRIPS (system of record, kept for years: tax, disputes, safety, regulators)
  trip row + state transitions + fare breakdown + route summary ≈ 4 KB
  25M/day × 365 × 4 KB = 36.5 TB/yr raw  → × 3 replicas ≈ 110 TB/yr
  → too big for one MySQL primary; shard (by trip_id) + secondary index for rider history

LOCATION HISTORY (analytics, ETA training, fraud, fare disputes)
  250K writes/s at peak, assume avg = 0.5 × peak → 125K/s × 86,400 = 10.8B points/day
  ~60 B/point compressed columnar (Parquet/ORC) → ~650 GB/day → ~235 TB/yr raw
  × 3 replicas (or erasure coding ×1.5) → 350–700 TB/yr
  Policy: ON-TRIP points kept full-res (fare = distance, disputes, safety)
          OFF-TRIP points downsampled 1-in-4 after 7 days, aggregated after 90 days

LIVE LOCATION (only the latest point per driver matters for dispatch)
  1M drivers × ~100 B (id, lat, lng, ts, heading, status, H3 cell) = 100 MB
  → fits in RAM of ONE box; we shard it for write throughput + blast radius, not size
`;

  /* Requirements triage data -------------------------------------------- */
  const TRIAGE = [
    { t: 'Rider can request a ride from current location to a destination', a: 'F', why: 'Core functional P0. Everything else exists to serve this flow.' },
    { t: 'Rider sees an upfront fare estimate before confirming', a: 'F', why: 'Functional P0 — and it implies a <b>price lock</b> (quote id + TTL) so the charged price equals the shown price.' },
    { t: 'Match a rider to a nearby driver within a few seconds', a: 'N', why: 'The <i>matching</i> is functional, but "within a few seconds" is a <b>latency SLO</b> (non-functional). Staff candidates split the two explicitly.' },
    { t: 'Driver location on rider map is at most ~5 s stale', a: 'N', why: 'Freshness SLO. Drives the 4 s update interval and the push (not poll) design for in-trip tracking.' },
    { t: 'Dispatch keeps working if one availability zone dies', a: 'N', why: 'Availability / fault tolerance (target ~99.99% for request→match). Implies N+1 per AZ and stateless or replicated dispatch state.' },
    { t: 'Driver accepts or declines a ride offer', a: 'F', why: 'Functional P0. Hidden requirement: an offer <b>timeout</b> (~10–15 s) and exactly-one-driver assignment.' },
    { t: 'Rider or driver can cancel (with cancellation fee rules)', a: 'F', why: 'Functional P0/P1. The fee rules are business logic; the race (cancel vs accept) is the interesting design problem.' },
    { t: 'Charging the rider exactly once even if the app retries', a: 'N', why: 'Correctness / idempotency guarantee — a non-functional property of the payment & ride-request APIs (idempotency keys, ledger).' },
    { t: 'Surge (dynamic) pricing when demand exceeds supply', a: 'F', why: 'Functional P1. In a 45-min interview you mention it, put a box on the board, and usually deep-dive only if asked.' },
    { t: 'UberEats restaurant menus and courier batching', a: 'O', why: 'Out of scope — different marketplace (three-sided), different matching (batching, prep time). Say so explicitly.' },
    { t: 'Driver onboarding, background checks, document upload', a: 'O', why: 'Out of scope for the real-time system. It is a CRUD + workflow (Cadence-style) problem, not the hard part.' },
    { t: 'Ride history and receipts for riders', a: 'F', why: 'Functional P1. Implies a <code>rider_id → trips</code> index — a key access pattern for the data model.' },
    { t: 'Personal data (location traces) encrypted and access-audited; GDPR delete', a: 'N', why: 'Privacy / compliance NFR. Affects retention of location history and who can query it.' },
    { t: 'Support 10× growth without re-architecture of the hot path', a: 'N', why: 'Scalability NFR — the reason we shard by geography and keep the hot path stateless or partitioned.' },
    { t: 'Ratings for driver and rider after the trip', a: 'F', why: 'Functional P2 — async, eventually consistent; mention and move on.' },
    { t: 'Autonomous vehicle fleet routing', a: 'O', why: 'Out of scope. Good to name one or two explicitly so the interviewer sees you are scoping on purpose.' },
    { t: 'Driver earnings dashboard (weekly payouts)', a: 'O', why: 'Usually out of scope (or "P2, I\'ll mention the ledger feeds it"). It reads from the payments ledger asynchronously.' },
    { t: 'Push notifications: "Your driver is arriving"', a: 'F', why: 'Functional P1. At-least-once delivery, deduplicated on device — an async side effect of trip state changes.' },
  ];

  const CONSIST = [
    { t: 'Driver live location (lat/lng every 4 s)', a: 'E', why: 'Eventual. A newer ping supersedes the old one within 4 s; losing one is harmless. Last-write-wins by device timestamp/sequence.' },
    { t: 'Driver dispatch state (available → offered → on-trip)', a: 'S', why: 'Strong (linearizable per driver). Two dispatchers must never both win the same driver → compare-and-set on a version.' },
    { t: 'Trip state machine (requested → accepted → started → completed)', a: 'S', why: 'Strong per trip. Cancel-vs-accept races are resolved by a single conditional write; the loser gets a clean error.' },
    { t: 'Payment authorization / capture and ledger entries', a: 'S', why: 'Strong + durable + idempotent. Double-entry ledger, append-only, exactly-once effect via idempotency keys.' },
    { t: 'Upfront fare quote (price lock token)', a: 'R', why: 'Read-your-writes: the quote is immutable once written (or signed); the same rider must be able to redeem it within its TTL, even if routed to another node.' },
    { t: 'Surge multiplier per hex zone', a: 'E', why: 'Eventual (seconds stale is fine). Correctness for the rider comes from the price lock, not from the surge map being fresh.' },
    { t: 'Nearby cars shown on the rider map before requesting', a: 'E', why: 'Eventual and lossy. It is a visual hint; jittered/approximate positions are even desirable for driver privacy.' },
    { t: 'Rider profile edit (home address, payment default)', a: 'R', why: 'Read-your-writes. The user who edits must see it immediately; other readers can lag.' },
    { t: 'Promo code single-use redemption', a: 'S', why: 'Strong — it is money. A conditional insert / unique constraint on (promo_id, rider_id) prevents double redemption.' },
    { t: 'Trip history list', a: 'E', why: 'Eventual (via async indexing), with read-your-writes for the trip that just ended (serve it from the trip service directly).' },
    { t: 'Driver rating average', a: 'E', why: 'Eventual. Aggregated asynchronously from rating events; minutes of lag do not matter.' },
    { t: 'City operations dashboard (supply/demand heatmap)', a: 'E', why: 'Eventual, from the streaming pipeline (Kafka → Flink → OLAP). Seconds-to-minutes lag accepted.' },
  ];

  function slider(id, label, min, max, step, val, unit) {
    return `<div class="re-sl"><label for="${id}">${label}</label><input type="range" id="${id}" min="${min}" max="${max}" step="${step}" value="${val}"/><span class="control-val" id="${id}-v"></span></div>`;
  }

  CA.register({
    id: 'requirements-estimation',
    section: 'framing',
    order: 10,
    title: 'Requirements, Scope & Back-of-the-Envelope',
    level: 'Intermediate',
    minutes: 40,
    labs: 2,
    tags: ['requirements', 'estimation', 'slo', 'capacity', 'scoping', 'consistency', 'interview'],
    summary:
      'How a staff candidate opens the Uber interview: the clarifying questions that change the design, functional vs non-functional requirements with real SLOs, consistency per data type, and back-of-the-envelope math (250K location writes/s, 3M connections) that dictates the architecture.',
    render(root, ctx) {
      const html1 = `
<h2>Why the first ten minutes decide your level</h2>
<p>In a staff-level system design interview for "Design Uber", the interviewer is not grading whether you know that Uber has a
"matching service". Everybody draws that box. They are grading whether you can <b>turn an ambiguous prompt into a scoped,
quantified problem</b> whose numbers <i>force</i> specific architecture decisions — and whether you can say what you are
<b>not</b> going to build. The opening ten minutes produce three artifacts that you keep on the board for the rest of the hour:</p>
${c.steps([
  { title: 'A scoped requirements list (P0 / P1 / out-of-scope)', html: 'Five to eight functional bullets, explicitly prioritised. The out-of-scope list is as important as the in-scope one: it shows judgement and protects your time.' },
  { title: 'Non-functional requirements as numbers, not adjectives', html: '"Low latency" is a junior phrase. "Request → driver offer sent: p99 &lt; 3 s; location freshness on rider map ≤ 5 s; dispatch availability 99.99%" is a staff phrase. Each number later justifies a design choice.' },
  { title: 'A capacity sheet with 6–10 derived numbers', html: 'Trips/s at peak, location writes/s, ingest bandwidth, concurrent connections, live trips (Little\'s law), storage/year. Then you <b>point at each number</b> and say what it rules out.' },
])}
${c.callout('key', 'The staff move', 'Every requirement and every estimate you write must <b>change a decision</b>. If a number does not change anything (e.g. "ratings per day"), skip it or mention it in one sentence. Interviewers notice candidates who compute 20 numbers and use none of them.')}
<div class="re-clock">
  <div><b>0–3 min</b>Clarify scope: product, geography, actors, what "done" means.</div>
  <div><b>3–7 min</b>Functional + non-functional requirements, consistency per data type.</div>
  <div><b>7–12 min</b>Estimates → architecture implications ("so we can't…").</div>
  <div><b>12–20 min</b>APIs + data model (see <a href="#/api-data-model">next module</a>).</div>
  <div><b>20–30 min</b>High-level architecture, life of a ride (<a href="#/high-level-architecture">module 3</a>).</div>
  <div><b>30–55 min</b>Deep dives you chose on purpose: location, geo-index, dispatch.</div>
</div>

<h2>The opening conversation (transcript)</h2>
<p>This is a realistic opening between an interviewer and a strong candidate. Note how the candidate asks questions that
<i>change the design</i>, proposes defaults instead of waiting for answers, and converts every answer into a constraint.</p>
${c.dialogue([
  { who: 'i', text: 'Let\'s design Uber.' },
  { who: 'bad', text: '"OK, so we\'ll have a rider service, a driver service, a matching service, a Postgres database and a load balancer. The rider app calls the API…" <span class="muted">(starts drawing boxes in minute one)</span>' },
  { who: 'good', text: 'The weak answer skips scoping. Ten minutes later the candidate is deep in payments while the interviewer wanted dispatch, and none of the boxes are justified by numbers.' },
  { who: 'c', text: 'Before I draw anything I want to pin down scope, because "Uber" is at least four marketplaces. My default proposal: <b>UberX-style ride-hailing only</b> — one rider, one driver, point-to-point. No Pool, no Eats, no freight. Is that the part you care about?' },
  { who: 'i', text: 'Yes, ride-hailing. Pool is interesting but let\'s leave it as an extension.' },
  { who: 'c', text: 'Good. Then the actors are riders, drivers, and internal ops. Second question: <b>global or a single city?</b> It changes whether I need geo-sharding and multi-region from the start. I\'ll assume global, many cities, but each trip is local to one city — which is a gift: dispatch state can be partitioned by geography and almost never needs cross-region coordination.' },
  { who: 'i', text: 'Global. Why is "trip is local" a gift?' },
  { who: 'c', text: 'Because the hottest write path — driver locations and matching — is naturally <b>partitionable by city / H3 region</b>. A driver in São Paulo never matches a rider in Tokyo. So I can shard the real-time state by geography, place it in the region closest to the city, and fail a city over as a unit. The only globally shared things are identity, payments, and analytics, and those tolerate higher latency.' },
  { who: 'good', text: 'The candidate turned a scoping answer into a partitioning strategy in one sentence. That is what "every requirement changes a decision" looks like.' },
  { who: 'c', text: 'Third: <b>real-time constraints</b>. I\'ll propose: a rider should get a driver assigned within a few seconds of tapping Request — say p99 under ~3 s to <i>send the first offer</i> (driver think-time is extra, up to ~15 s). And the car on the rider\'s map should be at most ~5 s stale. Reasonable?' },
  { who: 'i', text: 'Sure. What about consistency? Do we need strong consistency everywhere?' },
  { who: 'c', text: 'No — and treating it uniformly is the classic mistake. I\'d split by data type. <b>Driver location</b>: eventual, lossy, last-write-wins; a new point arrives in 4 s anyway. <b>Driver assignment and trip state</b>: strongly consistent per entity — a driver must never be assigned to two trips, and cancel-vs-accept must have exactly one winner. <b>Payments</b>: strong, durable, idempotent, append-only ledger. <b>Surge map, ETAs, ratings, history</b>: eventual. That split is why the system can be fast <i>and</i> correct: we pay for consensus only on the tiny state that needs it.' },
  { who: 'i', text: 'And regulatory stuff?' },
  { who: 'c', text: 'I\'ll keep it as constraints rather than features: <b>data residency</b> for some countries (location traces stay in-region), <b>retention</b> limits on precise location history, GDPR/CCPA deletion, PCI-DSS scope for card data — which I\'ll avoid by tokenising cards with the payment processor so raw PANs never touch our services. I won\'t design driver background checks or tax reporting.' },
  { who: 'i', text: 'OK. Now give me numbers.' },
  { who: 'note', text: 'Total elapsed: ~4 minutes. The candidate has scope, actors, two SLOs, a consistency map, and a partitioning insight — before a single box.' },
], 'Opening: "Design Uber"')}

<h2>Clarifying questions that actually change the design</h2>
<p>A long list of questions is not a virtue. Ask the ones whose answers <b>fork the architecture</b>, propose a default for
each, and move on. Here is the checklist, with the design consequence of each answer.</p>
${c.table(['Question', 'Default you propose', 'Why it matters (what it changes)'], [
  ['Which products? UberX, Pool, Eats, Freight?', 'UberX only; Pool as extension', 'Pool turns matching into a vehicle-routing problem with detour constraints; Eats adds a third party (restaurant) and prep-time prediction. Different matching algorithms, different state.'],
  ['Single city or global?', 'Global, many cities; trips are intra-city', 'Enables geo-partitioning of hot state; forces multi-region, data residency, per-city config (currency, regulations, products).'],
  ['Scale? Trips/day, drivers online?', '~25M trips/day, ~1M concurrent drivers at peak (assumptions)', 'Determines whether a single DB works (no) and which path is the bottleneck (location ingest, not trip creation).'],
  ['Latency expectations?', 'First offer p99 &lt; 3 s; nearby cars refresh ~5 s; location staleness ≤ 5 s', 'Push vs poll; in-memory geo index; batching windows for matching must fit in the budget.'],
  ['Consistency needs per data type?', 'Strong for assignment/trip/payment; eventual for location/surge/ETA', 'Where we pay for consensus or conditional writes; where we can use caches, LWW and lossy streams.'],
  ['Upfront pricing or metered?', 'Upfront price with a locked quote (TTL ~ minutes)', 'Need a FareQuote entity, quote ID passed into ride request, and price recomputation rules on route deviation.'],
  ['How is the driver chosen? Nearest? Best global match?', 'Start greedy nearest-ETA, evolve to batched matching', 'Batching adds a 1–2 s window: latency budget trade-off for better global efficiency.'],
  ['Payment methods / cash?', 'Card via tokenised PSP; cash exists in some markets', 'Cash means no auth hold; affects fraud and ledger (driver owes commission).'],
  ['Mobile network quality?', 'Assume flaky 3G/4G, frequent disconnects', 'Idempotent APIs, offline buffering on driver app, resumable streams, server-side timeouts for offers.'],
  ['Regulatory constraints?', 'Data residency, retention limits, PCI scope minimised', 'Region-pinned storage for traces, tokenisation, audit trails.'],
])}
${c.callout('tip', 'Ask, then propose, then commit', 'Interviewers rarely want to answer 10 questions. The staff pattern is: <i>"I\'ll assume X because Y — tell me if you want something else."</i> You show you know the fork, and you keep momentum.')}

<h2>Functional requirements (scoped and prioritised)</h2>
${c.table(['#', 'Requirement', 'Priority', 'Hidden sub-requirements a staff candidate names'], [
  ['F1', 'Rider sees nearby drivers and ETA to pickup', 'P0', 'Geo query every few seconds per open app; approximate positions OK; must be cheap (it is the highest-QPS read).'],
  ['F2', 'Rider gets an upfront fare estimate', 'P0', 'Route + ETA + surge + product → quote with <code>quote_id</code>, expiry (e.g. 2–5 min), signed or stored.'],
  ['F3', 'Rider requests a ride', 'P0', 'Idempotency key (double-tap / retry), validates quote, payment method pre-auth, one active trip per rider.'],
  ['F4', 'System matches rider to a driver; driver accepts/declines', 'P0', 'Offer timeout (~15 s), re-offer to next candidate, no double assignment, driver fairness.'],
  ['F5', 'Drivers stream location; rider tracks driver live', 'P0', '4 s cadence, out-of-order and duplicate points, GPS jitter/snap-to-road, background-app throttling on iOS/Android.'],
  ['F6', 'Trip lifecycle: arrived → started → ended', 'P0', 'State machine with guarded transitions; offline driver app must be able to end a trip later (reconcile).'],
  ['F7', 'Fare calculation and payment', 'P0/P1', 'Final fare = quote unless deviation; capture after trip; retries; ledger; refunds.'],
  ['F8', 'Cancellations (rider or driver) with fee rules', 'P1', 'Cancel-vs-accept race; fee only after N minutes or if driver arrived.'],
  ['F9', 'Surge pricing', 'P1', 'Per-hex supply/demand → multiplier; smoothed; locked into quote.'],
  ['F10', 'Notifications (driver arriving, receipt)', 'P1', 'At-least-once push (APNs/FCM) + in-app channel; dedupe by message id.'],
  ['F11', 'Ratings, trip history, receipts', 'P2', 'Async, eventually consistent; history needs a rider_id index.'],
])}
${c.callout('info', 'Why F1 and F5 dominate the design', 'Ride requests are ~1K/s at peak. Location updates are ~250K/s and nearby-car reads ~400K/s. The "boring" map features generate <b>99%+ of the traffic</b>. If you spend your deep-dive time on the trip table you have optimised the 0.4%.')}

<h2>Non-functional requirements as SLOs</h2>
<p>Write NFRs as measurable SLOs with a percentile and a window. These numbers are assumptions you propose — what matters is
that they are concrete, defensible, and later used.</p>
${c.table(['Dimension', 'Target (proposed)', 'Measured where', 'Design consequence'], [
  ['Request → first offer sent', 'p50 &lt; 1 s, p99 &lt; 3 s', 'Server-side, from request accepted to offer pushed', 'Geo index must be in memory; ETA fan-out must be bounded and hedged; matching batch window ≤ ~2 s.'],
  ['Request → driver assigned', 'p90 &lt; 30 s (includes human think-time)', 'Product metric', 'Offer timeout ~10–15 s, quick re-offer, possibly parallel offers in low-supply areas.'],
  ['Location freshness on rider map', '≤ 5 s staleness at p95', 'Device timestamp vs render time', '4 s update interval, push channel (not polling) for in-trip tracking, no batching delay &gt; 1 s on the server path.'],
  ['Nearby cars / fare estimate', 'p99 &lt; 300 ms server-side', 'API gateway', 'Read from in-memory index / cache; never touches the trip DB.'],
  ['Dispatch availability', '99.99% (≈ 4.3 min/month)', 'Successful request→offer ratio', 'No single points of failure; AZ-redundant; city-level failover; degrade gracefully (greedy match if optimiser down).'],
  ['Payment correctness', 'Zero double charges; zero lost captures', 'Ledger reconciliation vs PSP', 'Idempotency keys end-to-end; double-entry ledger; daily reconciliation jobs.'],
  ['Durability of trips', 'No acknowledged trip lost (RPO = 0 for trip state)', 'Write path', 'Synchronous replication / quorum writes for trip state; async is fine for location history.'],
  ['Scalability', '10× peak without hot-path redesign', 'Load tests', 'Horizontal sharding by geography; stateless services; partitioned Kafka topics.'],
  ['Privacy', 'Precise traces access-controlled, retention-bounded', 'Audits', 'Region-pinned storage, encryption at rest, field-level access, downsampling after N days.'],
])}
${c.details('Deep dive: why 99.99% for dispatch but "only" 99.9% for ratings', `
<p>Availability targets are a budget, and budgets cost money. 99.99% means ~4.3 minutes of failure per month; 99.9% means ~43 minutes.
A dispatch outage strands riders at night and costs drivers income in real time — the cost per minute is enormous and highly visible.
Ratings can be queued on the device and retried for hours with zero user-visible impact.</p>
<p>So the staff answer is <b>tiered SLOs</b>: Tier-0 (dispatch, trip state, location ingest, payments auth) gets multi-AZ active-active, aggressive
load-shedding of lower tiers, and on-call with 5-minute response. Tier-2 (ratings, history, receipts email) gets queues and retries.
During an incident you <b>shed Tier-2 to protect Tier-0</b> — e.g. stop computing nearby-car ETAs and show cars without ETA.</p>
<p>Also note serial composition: if request→offer calls 5 services each at 99.99%, the path is at most ~99.95%. That is why the critical
path must be short and why non-critical calls (analytics, notifications) are made <b>asynchronous</b>.</p>`)}

<h2>Consistency per data type</h2>
<p>The single most staff-signalling sentence in the requirements phase is: <i>"consistency is per data type, not per system."</i>
Here is the map you should be able to produce from memory.</p>
${c.table(['Data', 'Consistency', 'Durability', 'Store shape (preview)', 'Why'], [
  ['Driver live location', '<span class="pill pill-hit">eventual, LWW</span>', 'Ephemeral (seconds)', 'In-memory geo index sharded by region / H3', 'Superseded every 4 s; 250K writes/s; losing one point is harmless.'],
  ['Driver dispatch state', '<span class="pill pill-db">strong per driver</span>', 'Durable-ish (rebuildable)', 'CAS on version in memory store or DB row', 'Never assign a driver twice.'],
  ['Trip state', '<span class="pill pill-db">strong per trip</span>', 'Durable, RPO 0', 'Sharded MySQL/Docstore-like or Spanner-like store', 'Cancel vs accept race; billing depends on it.'],
  ['Payments / ledger', '<span class="pill pill-db">strong, append-only</span>', 'Durable for years', 'Strongly consistent ledger store', 'Money. Auditable. Idempotent.'],
  ['Fare quote (price lock)', '<span class="pill">read-your-writes</span>', 'TTL minutes', 'KV with TTL or signed token', 'Rider must be charged what they saw.'],
  ['Surge multipliers', '<span class="pill pill-hit">eventual</span>', 'Recomputed every ~1–2 min', 'Cache / KV per hex', 'The quote locks it; staleness only shifts which price is quoted.'],
  ['ETAs', '<span class="pill pill-hit">eventual</span>', 'None', 'Computed on demand + cached', 'Estimates by nature.'],
  ['Trip history, ratings, analytics', '<span class="pill pill-hit">eventual</span>', 'Durable', 'Async indexes, OLAP, data lake', 'Not on the critical path.'],
])}

<h2>Explicitly out of scope</h2>
<p>Say these out loud and write them in a corner of the board. It shows you can separate the real-time marketplace from the
surrounding enterprise systems, and it pre-empts the interviewer wondering whether you forgot them.</p>
<div class="grid-2">
${c.callout('warn', 'Out of scope (stated, not designed)', '<ul><li>UberEats, Freight, Pool (Pool as optional extension at the end)</li><li>Driver onboarding, background checks, document verification</li><li>Driver payouts, tax documents, invoicing</li><li>Customer-support tooling, lost &amp; found</li><li>Map data production (we consume a road graph; we don\'t build OSM)</li><li>Fraud ML models (we leave a hook: risk score call on request + payment)</li><li>Marketing, promotions engine (except single-use promo redemption correctness)</li></ul>')}
${c.callout('tip', 'In scope but shallow (one box, one sentence)', '<ul><li>Auth / identity (OAuth2, short-lived JWT; mTLS between services)</li><li>Notifications (APNs/FCM + in-app channel)</li><li>Ratings and history (async consumers)</li><li>Analytics &amp; ML platform (Kafka → lake → feature store)</li><li>Observability (metrics, tracing, logs)</li></ul>')}
</div>
`;

      const html2 = `
<h2>Back-of-the-envelope: the conversation</h2>
${c.dialogue([
  { who: 'i', text: 'Give me some numbers. How big is this?' },
  { who: 'bad', text: '"Uber has about 100 million users, so let\'s say 100M requests per second." <span class="muted">(confuses users with RPS; no time dimension; no peak factor; no breakdown by traffic type)</span>' },
  { who: 'good', text: 'Wrong by ~5 orders of magnitude, and it would justify an absurd design. Estimation is about <b>rates per traffic type</b>, not headline user counts.' },
  { who: 'c', text: 'I\'ll anchor on public order-of-magnitude figures and label the rest as assumptions. Uber\'s reports put trips at roughly 9–11 billion a year in 2023–24, so <b>~25–30M trips/day</b>. I\'ll use 25M. That\'s 25M / 86,400 ≈ <b>290 trips/s average</b>. Demand is peaky — Friday night, New Year\'s Eve, rain — so ×3 globally gives <b>~900/s, call it 1K ride requests/s at peak</b>, and individual cities can spike 5–10× their own average.' },
  { who: 'i', text: '1K/s. That sounds small.' },
  { who: 'c', text: 'It is — trip creation is <i>not</i> the scaling problem. Two things are. First, <b>driver locations</b>: assume ~1M drivers online at global peak, each sending a GPS fix every 4 s: 1M / 4 = <b>250K writes/s</b>. At ~200 bytes on the wire that\'s 50 MB/s, ~400 Mbit/s of ingest, ~4 TB/day. Second, <b>rider map reads</b>: if 2M riders have the app open and refresh nearby cars every 5 s, that\'s <b>400K geo reads/s</b>. So the hot path is a geo index taking 250K writes and 400K reads per second — that rules out a relational table with a spatial index on every ping.' },
  { who: 'i', text: 'Why exactly? Postgres with PostGIS can do a lot.' },
  { who: 'c', text: 'A single Postgres primary does maybe 10–30K small durable writes/s before WAL fsync and index maintenance dominate; each location UPDATE also rewrites a GiST index entry and creates a dead tuple for vacuum. At 250K/s we\'d need ~20+ shards just for location, all doing durable writes of data we throw away 4 s later. The right shape is: <b>durable append to a log (Kafka) for history</b>, and <b>latest-position-only in memory</b>, sharded by geography. The live state is tiny — 1M drivers × ~100 B ≈ 100 MB — so we shard for <i>throughput and blast radius</i>, not size.' },
  { who: 'good', text: 'Number → constraint → decision, and the candidate pre-empted the "isn\'t memory volatile?" follow-up by separating durable history (log) from ephemeral latest state (RAM).' },
  { who: 'i', text: 'What about connections?' },
  { who: 'c', text: '1M drivers plus ~2M foreground riders ≈ <b>3M long-lived connections</b> at peak. At a conservative ~50–100K connections per gateway node that\'s 30–60 nodes before headroom; I\'d plan ~2× for AZ failure and deploys. And by Little\'s law, 900 trips/s × ~23 min (pickup + ride) ≈ <b>1.2M live trips</b>, each pushing a driver position to a rider every 4 s → ~300K pushes/s through that gateway tier.' },
  { who: 'i', text: 'Storage?' },
  { who: 'c', text: 'Trips: 25M/day × ~4 KB with state history ≈ 100 GB/day, ~36 TB/year raw, ~110 TB with 3 replicas — sharded OLTP, not one box. Location history: ~10B points/day; in a compressed columnar format at ~60 B/point that\'s ~650 GB/day, a few hundred TB/year — so it goes to the data lake with a retention/downsampling policy, never to the OLTP store.' },
  { who: 'note', text: 'The candidate never computed "ratings per second" — it changes nothing. Pick the numbers that drive the design.' },
], 'Estimation: the numbers that matter')}

<h2>Estimation step by step (with every assumption visible)</h2>
${c.steps([
  { title: 'Demand: trips/s', html: '25M trips/day ÷ 86,400 s ≈ <b>290/s average</b>. Peak factor 3 → <b>~870/s</b> (≈1K/s). Fare estimates are requested more than rides are booked (people check prices): assume 4 estimates per request → <b>~3.5K estimates/s</b> at peak.' },
  { title: 'Supply: location writes/s', html: '1M concurrent drivers (assumption) ÷ 4 s = <b>250K writes/s</b>. Each write is tiny (~40–60 B protobuf payload) but with TLS/TCP framing ~150–250 B on the wire → ~50 MB/s ingest.' },
  { title: 'Rider map reads', html: '2M riders with app open (assumption) ÷ 5 s refresh = <b>400K reads/s</b>. Each read is a k-ring geo lookup over ~7–19 H3 cells → ~3–8M cell lookups/s against the index. This is why nearby-cars must be served from memory and may be cached per cell for ~1 s.' },
  { title: 'Concurrency: live trips and connections (Little\'s law)', html: 'Live trips L = λ·W = 870/s × 1,380 s ≈ <b>1.2M</b>. Connections ≈ drivers + foreground riders ≈ <b>3M</b>. Tracking pushes ≈ 1.2M ÷ 4 s ≈ <b>300K/s</b>.' },
  { title: 'Matching work', html: 'Each request evaluates ~10–50 candidates; ETA for each → <b>10–50K ETA computations/s</b> just for dispatch, plus one ETA per fare estimate and per nearby-cars read (often approximated). Routing engine capacity is a real cost driver.' },
  { title: 'Kafka backbone', html: 'Location 50 MB/s + trip/dispatch events (~1K/s × ~20 events × 1 KB = 20 MB/s) + app telemetry. With RF=3, brokers absorb ~200+ MB/s of disk writes at peak; consumers (history, ETA training, surge, fraud) multiply read fan-out ×5–10.' },
  { title: 'Storage per year', html: 'Trips ≈ 36 TB raw / 110 TB replicated. Location history ≈ 235 TB raw compressed (more if full-fidelity off-trip points are kept). Live state ≈ 100 MB (RAM).' },
  { title: 'Servers per tier', html: 'Divide each rate by a per-node capacity assumption and multiply by headroom (~2× for AZ loss + deploys + spikes). The calculator below does this live.' },
])}
${c.code(CODE_ESTIMATE_PY, { lang: 'python', title: 'estimate.py — the same math, runnable' })}
${c.code(CODE_LITTLE, { lang: 'text', title: "Little's law — the most underused tool in system design interviews" })}

<h2>Live lab: Uber capacity calculator</h2>
${c.lab('Estimation calculator — numbers → architecture', 'Drag the sliders. Every derived metric, the per-tier server count, the 24-hour load curve and the <b>architecture implications</b> update live. Try: shrink to a single-city startup (0.05M trips/day, 5K drivers) and watch Postgres become acceptable; then push drivers to 3M and interval to 2 s and watch which tier explodes.', `
<div class="row" style="margin-bottom:6px">
  <button class="btn btn-sm" data-preset="startup">Preset: single-city startup</button>
  <button class="btn btn-sm" data-preset="regional">Preset: regional player</button>
  <button class="btn btn-sm btn-primary" data-preset="uber">Preset: Uber-scale (default)</button>
  <button class="btn btn-sm btn-danger" data-preset="nye">Preset: New Year's Eve</button>
</div>
<div class="re-grid">
  <div class="controls" style="display:block">
    ${slider('re-trips', 'Trips per day (M)', 0.01, 60, 0.01, 25)}
    ${slider('re-peak', 'Peak / average factor', 1, 8, 0.1, 3)}
    ${slider('re-drivers', 'Drivers online at peak (K)', 1, 3000, 1, 1000)}
    ${slider('re-int', 'Location interval (s)', 1, 15, 1, 4)}
    ${slider('re-bytes', 'Bytes on wire per ping', 40, 800, 10, 200)}
    ${slider('re-riders', 'Rider apps open at peak (K)', 1, 8000, 1, 2000)}
    ${slider('re-refresh', 'Nearby-cars refresh (s)', 1, 30, 1, 5)}
    ${slider('re-est', 'Fare estimates per request', 1, 10, 0.5, 4)}
    ${slider('re-dur', 'Avg pickup + trip (min)', 5, 60, 1, 23)}
    ${slider('re-cand', 'ETA candidates per match', 1, 100, 1, 20)}
    ${slider('re-tripkb', 'Trip record size (KB)', 1, 32, 1, 4)}
    ${slider('re-down', 'Keep 1 of N off-trip points', 1, 30, 1, 4)}
    ${slider('re-head', 'Headroom multiplier', 1, 4, 0.1, 2)}
  </div>
  <div>
    <div id="re-stats"></div>
  </div>
</div>
<h4>Servers per tier (nodes, incl. headroom)</h4>
<canvas id="re-bars" style="height:240px"></canvas>
<h4>24-hour demand curve vs provisioned capacity (ride requests/s)</h4>
<canvas id="re-day" style="height:200px"></canvas>
<h4>Architecture implications (re-evaluated on every change)</h4>
<ul class="re-impl" id="re-impl"></ul>
<details class="deep"><summary>Per-node capacity assumptions used by the calculator</summary><div class="deep-body" id="re-assump"></div></details>
`)}

<h2>How the numbers drive the architecture</h2>
<p>This table is the bridge between estimation and design. In the interview you literally point at a number on the board
and say the right-hand column.</p>
${c.table(['Number', 'Value (Uber-scale)', 'What it rules out', 'What it forces'], [
  ['Location writes/s', '~250K', 'RDBMS UPDATE per ping; a single geo index node; synchronous fsync per write', 'In-memory latest-position index sharded by geography (H3 cells / city); Kafka for durable history; fire-and-forget ingestion with sequence numbers.'],
  ['Nearby-car reads/s', '~400K', 'Querying the source-of-truth for every map refresh', 'Read from the same in-memory index (replicas), per-cell response caching (~1 s), approximate/jittered results, client-side interpolation between refreshes.'],
  ['Concurrent connections', '~3M', 'Thread-per-connection servers; stateful app servers that can\'t be drained', 'Dedicated connection-gateway tier (epoll-based: Go/Netty/Erlang), connection routing table (user → gateway), graceful drain + reconnect with jitter.'],
  ['Ride requests/s', '~1K (city spikes 10×)', 'Nothing much — a sharded OLTP store handles it', 'Spend design effort on <i>correctness</i> (idempotency, CAS, state machine), not throughput.'],
  ['ETA computations/s', '~20–50K', 'Running Dijkstra on a city graph per request (100s of ms)', 'Precomputed routing (contraction hierarchies / customisable route planning), ETA caching per cell pair, ML correction on top (e.g. Uber\'s public DeepETA work).'],
  ['Live trips', '~1.2M', 'Polling the trip DB for each tracking screen', 'Push driver location to the rider via the connection tier, keyed by trip → rider subscription.'],
  ['Trip storage/year', '~36 TB raw', 'One MySQL box forever', 'Sharded store by trip_id + secondary index by rider_id; cold tiering after N months.'],
  ['Location history/year', '~hundreds of TB', 'Keeping it in OLTP', 'Data lake (HDFS/S3 + Parquet), partitioned by date/city; downsampling and retention policy.'],
  ['Peak factor (local)', '5–10× in one city', 'Global average provisioning', 'Per-city autoscaling, load shedding by tier, pre-scaling for known events (NYE, stadiums).'],
])}

<h2>Going deeper: storage and retention math</h2>
${c.code(CODE_STORAGE, { lang: 'text', title: 'Storage worksheet' })}
${c.details('Why on-trip points are kept at full resolution but off-trip points are downsampled', `
<p>On-trip GPS points are <b>evidence</b>: they determine distance-based fares (when not upfront), they are needed to resolve
disputes ("the driver took a detour"), for safety investigations, and in some jurisdictions for regulators. Typical on-trip share of
driver time is ~50–70%, so this is the bulk of valuable data.</p>
<p>Off-trip points (driver cruising, waiting at the airport) are useful for supply modelling, ETA model training and heatmaps,
but statistical uses tolerate 1-in-4 or 1-in-10 sampling. A tiered policy — <i>full fidelity 7 days → downsampled 90 days →
aggregated to H3 cell counts forever</i> — typically cuts long-term storage by 60–80% and reduces privacy exposure, which is
increasingly a legal requirement, not a nice-to-have.</p>
<p>Precision matters too: storing lat/lng as int32 micro-degrees (1e-6° ≈ 11 cm) instead of float64 halves the size with zero
practical loss; delta-encoding consecutive points in a columnar file compresses another 3–5×.</p>`)}
${c.details('Memory math for the live geo index (and why it is not the bottleneck)', `
<p>Per driver: id (8 B), lat/lng (8 B as int32 pair), timestamp (8 B), heading/speed (4 B), status/product flags (4 B), H3 cell id (8 B),
plus hash map + per-cell set overhead (~60–100 B in Go/Java) ≈ <b>~150 B</b>. 1M drivers ≈ <b>150 MB</b>. Even 10× that fits on one server.</p>
<p>So why shard? (1) <b>Write throughput</b>: 250K updates/s each moving a driver between cell sets with locking; one process can do it,
but with no headroom and GC pauses that blow the freshness SLO. (2) <b>Blast radius</b>: one crash would blank the whole planet.
(3) <b>Locality</b>: the index should live in the region serving that city. Shard by city / H3 resolution-4 or -5 cell groups,
replicate each shard 2–3×, and rebuild from the location stream on restart (the state is reconstructible within ~4 s of pings).</p>`)}

<h2>Peaks, skew and why averages lie</h2>
<p>Global averages are useful for storage, dangerous for compute. Provisioning must be driven by the <b>peak of the hottest
partition</b>, not the global mean.</p>
${c.table(['Effect', 'Typical magnitude (assumption)', 'Mitigation'], [
  ['Diurnal cycle', 'Peak hour ≈ 2–3× daily average', 'Autoscaling with predictive schedules; capacity = peak × headroom.'],
  ['Weekly cycle', 'Fri/Sat nights ≈ 1.5× weekday peak', 'Weekly forecast per city.'],
  ['Events', 'Concert / stadium exit: 20–50× normal requests in a few H3 cells for 15 minutes', 'Pre-scale; surge pricing to shape demand; queueing pickups at venues.'],
  ['New Year\'s Eve', 'Often cited as the busiest night of the year; global peak several × normal', 'Code freeze, pre-scaling, load-shedding drills, war room.'],
  ['City skew', 'Top ~10 cities can carry a large share of trips (Zipf-like)', 'Shard by geography with <b>split-able</b> partitions (H3 cells) so a hot city spans multiple shards.'],
  ['Retry storms', 'A 30 s outage can create 5–10× request spike on recovery', 'Client exponential backoff with jitter, idempotency keys, server-side admission control.'],
])}
${c.callout('danger', 'The mistake that fails real systems', 'Provisioning the location tier for <i>global average</i> drivers (say 500K) when a single region\'s Friday peak plus a retry storm after a deploy can be 2–3× its own average. Always state: <b>"capacity = peak × local skew × headroom"</b>.')}

<h2>When estimation and scoping go wrong (Problem → Solution)</h2>
${c.scenario({
  title: 'Location stored in the relational trip database',
  severity: 'critical',
  context: 'A team ships v1 with a <code>drivers</code> table in MySQL holding <code>lat, lng, updated_at</code> and a spatial index. Each driver app sends <code>PUT /drivers/me/location</code> every 4 s. It works at 5K drivers.',
  symptoms: ['p99 write latency climbs from 5 ms to 800 ms as the city grows past ~40K online drivers', 'Replication lag on read replicas grows to 30+ s → "nearby cars" shows ghost cars', 'InnoDB row-lock waits and undo/purge backlog; buffer pool churn', 'Trip creation (same DB) starts timing out — the critical path is collateral damage'],
  rootCause: 'The workload is 10K+ durable UPDATEs/s of data that is obsolete in 4 s, each also mutating a secondary spatial index, on the same primary as the business-critical trip writes. Durability and index maintenance are paid for data nobody needs durably.',
  impact: 'Ride requests fail during peak; ghost cars and wrong ETAs; a full outage when the primary saturates.',
  solutions: [
    { name: 'Split ephemeral from durable', how: 'Location pings go to an ingestion service → (a) in-memory geo index (latest position only, sharded by city/H3), (b) Kafka topic for durable history consumed asynchronously into the data lake. The trip DB never sees pings.', pros: ['Removes 99% of write load from OLTP', 'Freshness improves (no replication lag)', 'Isolation: location problems can\'t break trip creation'], cons: ['Index state is volatile — needs rebuild-from-stream on restart', 'Two systems to operate'], when: 'Always at more than a few thousand drivers.' },
    { name: 'Redis GEO as a stepping stone', how: 'Use <code>GEOADD drivers:{city} lng lat driver_id</code> and <code>GEOSEARCH ... BYRADIUS 2 km</code>. One Redis primary handles ~100K+ simple ops/s; key by city with hash tags to shard.', code: { lang: 'redis', title: 'Redis GEO prototype', code: 'GEOADD drivers:{sf} -122.4194 37.7749 driver:42\nGEOSEARCH drivers:{sf} FROMLONLAT -122.42 37.77 BYRADIUS 2 km ASC COUNT 20 WITHDIST\n# stale-driver cleanup: a parallel ZSET of last-seen timestamps\nZADD lastseen:{sf} 1730294400 driver:42\nZRANGEBYSCORE lastseen:{sf} -inf 1730294370' }, pros: ['Fast to build', 'Good to ~1 city of 50K drivers per shard'], cons: ['Per-city key = hot key for NYC-sized cities', 'No TTL per member — needs cleanup sweeps', 'Radius queries on a sorted set of geohashes; less flexible than H3 k-rings'], when: 'Startup / regional scale, or as a cache in front of a custom index.' },
  ],
  takeaway: 'The estimate (250K writes/s of ephemeral data) should have ruled out this design in minute 8 of the interview. Say it out loud.',
})}
${c.scenario({
  title: 'Provisioned for the global average; New Year\'s Eve melts one region',
  severity: 'high',
  context: 'Capacity planning used global average trips/s × 2 headroom. At 00:00 local time in a large city, requests spike ~8× the city average within 10 minutes, followed by a retry storm when the first errors appear.',
  symptoms: ['Dispatch queue depth explodes; first-offer p99 goes from 2 s to 40 s', 'Mobile clients retry ride requests; without idempotency, duplicates appear', 'Connection gateways hit file-descriptor and memory limits; reconnect storms'],
  rootCause: 'Peak is local, not global — and the local peak multiplies with retries. The plan used the wrong denominator.',
  impact: 'Riders stranded at the most valuable hour of the year; duplicate charges; brand damage.',
  solutions: [
    { name: 'Plan for local peak × skew × headroom', how: 'Forecast per city per 15-minute bucket; provision the hottest shard, not the mean. Pre-scale for known events 2 h ahead.', pros: ['Predictable'], cons: ['Costs idle capacity most of the year'], when: 'Known events and weekly cycles.' },
    { name: 'Admission control + load shedding by tier', how: 'Gateway enforces per-city concurrency limits on the request path; shed Tier-2 (history, receipts, nearby-car ETAs) first; return "high demand, try again in 30 s" with a Retry-After rather than timing out.', pros: ['Protects the core path', 'Turns overload into degraded service, not outage'], cons: ['Some users see errors by design'], when: 'Always — overload will happen anyway.' },
    { name: 'Shape demand', how: 'Surge pricing and queueing (e.g. "you are #12 in line" at venues) reduce effective request rate and route supply to hotspots.', pros: ['Economic lever, not just infra'], cons: ['Product/PR sensitivity'], when: 'Supply-constrained spikes.' },
  ],
  takeaway: 'Write "capacity = local peak × headroom, plus retry amplification" on the board. It is a one-line staff signal.',
})}
${c.scenario({
  title: 'Scope creep: 25 minutes on payments, no time for dispatch',
  severity: 'medium',
  context: 'The candidate did not prioritise. Interviewer asks one question about refunds; candidate designs chargebacks, currency conversion and a ledger schema.',
  symptoms: ['Interviewer repeatedly asks "and how do we find the driver?"', 'No time left for the real-time core'],
  rootCause: 'No explicit P0/P1 ranking and no plan for which deep dives to do.',
  impact: 'Rated "senior, not staff": breadth without judgement.',
  solutions: [
    { name: 'Announce a deep-dive plan', how: 'At minute ~12: "The three hardest parts are location ingest + geo index, matching, and trip state correctness. I\'ll go deep on those in that order unless you prefer otherwise."', pros: ['Interviewer can redirect early', 'Shows prioritisation'], cons: ['None'], when: 'Every interview.' },
    { name: 'Park and timebox', how: '"Payments is important — I\'ll put a ledger box here with idempotent capture and come back if we have time."', pros: ['Keeps momentum'], cons: ['Must actually return or explicitly drop it'], when: 'Any tangent.' },
  ],
  takeaway: 'Prioritisation is a deliverable. Say what you will deep-dive and why.',
})}
${c.scenario({
  title: 'Uniform strong consistency everywhere',
  severity: 'high',
  context: 'A design routes every write, including location pings and surge updates, through a globally consistent database "to be safe".',
  symptoms: ['Location write latency 50–150 ms (consensus round trips)', 'Cross-region commit latency for a driver update in a single city', 'Cost explodes; throughput ceiling far below 250K/s per region without massive splitting'],
  rootCause: 'Treating consistency as a system-wide property instead of a per-data-type requirement.',
  impact: 'Freshness SLO missed; huge cost; no actual correctness gain (a newer ping supersedes anyway).',
  solutions: [
    { name: 'Consistency map per data type', how: 'Strong only for assignment, trip state, payments, promo redemption; eventual / LWW for location, surge, ETA; read-your-writes for profile and quotes.', pros: ['Pay for consensus only where needed'], cons: ['Must reason carefully at the boundaries (e.g. quote → trip)'], when: 'Always.' },
  ],
  takeaway: '"Consistency is per data type" — then show the table.',
})}
`;

      const html3 = `
<h2>Live lab: requirements triage</h2>
${c.lab('Requirements triage — classify like a staff engineer', 'Part A: classify each statement as <b>Functional</b>, <b>Non-functional</b> or <b>Out of scope</b> for a 45-minute "Design Uber (UberX)" interview. Part B: choose the consistency level each data type needs. You get instant feedback and the reasoning; your score is tracked.', `
<div class="row"><span class="re-score" id="re-score">Score: 0 / 0</span>
  <button class="btn btn-sm btn-ghost" id="re-reset">Reset</button>
  <button class="btn btn-sm btn-ghost" id="re-reveal">Reveal all answers</button></div>
<h4>Part A — Functional / Non-functional / Out of scope</h4>
<div id="re-triage"></div>
<h4>Part B — Consistency level per data type</h4>
<p class="small muted">S = strong / linearizable per entity · R = read-your-writes (session) · E = eventual</p>
<div id="re-consist"></div>
<div id="re-verdict" style="margin-top:10px"></div>
`)}

<h2>Prioritising deep dives (and saying why)</h2>
<p>After requirements and estimates, a staff candidate <b>chooses</b> what to go deep on, based on risk and on the numbers —
not on what they happen to know best. A good framing: <i>"Which component, if designed naively, fails first or fails worst?"</i></p>
${c.table(['Candidate deep dive', 'Why it\'s hard', 'Risk if naive', 'Priority'], [
  ['Location ingestion + geo index (<a href="#/location-ingestion">module</a>, <a href="#/geospatial-indexing">module</a>)', '250K writes/s + 400K reads/s, freshness SLO', 'Fails first under load', '<b>1</b>'],
  ['Matching / dispatch (<a href="#/matching-dispatch">module</a>)', 'Latency budget, no double dispatch, global vs greedy optimisation', 'Wrong matches, double assignment', '<b>2</b>'],
  ['Trip state machine + races (<a href="#/trip-lifecycle">module</a>)', 'Cancel vs accept, offline drivers, idempotency', 'Money and trust bugs', '<b>3</b>'],
  ['Real-time push to apps (<a href="#/realtime-communication">module</a>)', '3M connections, reconnect storms', 'Stale maps, missed offers', '4'],
  ['ETA / routing (<a href="#/eta-routing-maps">module</a>)', 'Graph algorithms + ML at 20–50K/s', 'Bad matches, wrong quotes', '4'],
  ['Surge (<a href="#/surge-pricing">module</a>)', 'Streaming aggregation per hex', 'Pricing errors (visible)', '5'],
  ['Payments ledger (<a href="#/payments-ledger">module</a>)', 'Exactly-once effects across PSPs', 'Double charge', '5 (unless interviewer leans in)'],
  ['Multi-region failover (<a href="#/multi-region-failover">module</a>)', 'Stateful real-time systems across regions', 'City-wide outage', 'Mention; deep dive if time'],
])}
${c.dialogue([
  { who: 'i', text: 'You said 1M concurrent drivers. Where did that come from? Uber has millions of drivers.' },
  { who: 'c', text: 'It\'s an assumption, and I want to be explicit about how I\'d sanity-check it. Public figures put Uber\'s total earners (drivers + couriers) in the single-digit millions. Not everyone is online at the same moment — drivers work shifts, time zones spread the peak. If ~5M drive in a given week and a typical driver is online ~20 hours/week, the average concurrency is 5M × 20/168 ≈ 600K, and peak-hour maybe 1.5–2× that. So ~1M at peak is the right order of magnitude. If it\'s 500K or 2M, nothing in my design changes — the geo index is sharded either way.' },
  { who: 'good', text: 'Triangulates with a second method (person-hours / week-hours), states the uncertainty range, and shows the design is <b>robust to the error</b>. That last part is the staff signal.' },
  { who: 'i', text: 'Why 4 seconds? Why not 1 second for better accuracy?' },
  { who: 'c', text: 'Three costs scale linearly with frequency: server ingest (1 s would be 1M writes/s), driver battery and cellular data (each ping wakes the radio; at 1 s that\'s ~86K requests per day per driver), and downstream fan-out. The benefit is sub-linear: at 50 km/h a car moves ~55 m in 4 s, and the rider app interpolates/dead-reckons along the road between fixes, so the visual difference is small. For matching, 55 m of error is far below ETA model error. I\'d make the interval adaptive: ~4 s when available or on-trip, slower when stationary or offline-ish, faster near pickup for the "arriving" animation. Uber\'s engineers have publicly mentioned a ~4 s driver location cadence, which matches this reasoning.' },
  { who: 'i', text: 'If I tell you the business wants Pool next year, what in your requirements changes?' },
  { who: 'c', text: 'Matching changes from "assign one driver to one request" to "insert a request into an existing route with detour and seat constraints" — a much heavier computation per request, and it benefits from batching windows. The trip entity becomes many-to-one (several rider legs per vehicle trip), fare splits get complex, and ETA guarantees become probabilistic. I\'d keep the data model ready for it now — a <code>vehicle_trip</code> with N <code>rider_legs</code> — but not build the optimiser.' },
], 'Pushback on the estimates')}

<h2>Staff-level hard questions</h2>
<p>Try answering each out loud before opening the model answer.</p>
${c.details('Q1. Your estimate is off by 10× — which parts of your design survive, and which break?', `
<p><b>Model answer.</b> Designs should be <i>robust to order-of-magnitude error in the dimension you are least sure of</i>.
Sharded-by-geography components (geo index, dispatch, location ingestion) scale horizontally: 10× means 10× shards, no redesign.
What breaks: anything with a <b>single global coordinator</b> (one Kafka cluster for all regions at 10× might exceed partition
counts/controller limits; a single global ID service; a global surge computation job), anything with <b>fan-out that grows with N</b>
(ETA candidates per match grows with driver density, not just requests), and <b>connection-tier memory</b> (30M connections is a different
fleet). I would name the top two risks and the metric that would tell me early: per-shard p99 write latency and partitions-per-broker.</p>`)}
${c.details('Q2. Why not just say "Uber has X DAU" and derive QPS from that?', `
<p><b>Model answer.</b> DAU conflates very different traffic types with different rates and costs. One open rider app generates a
nearby-cars read every ~5 s (high QPS, cheap, cacheable), one ride request per several sessions (low QPS, expensive, must be correct),
and a driver generates a location write every 4 s for hours. Estimating per <b>traffic class</b> (ingest, map reads, transactional writes,
push fan-out) is what reveals that 99% of load is location, which is the design insight. DAU is a sanity check, not a driver.</p>`)}
${c.details('Q3. Is 99.99% availability for dispatch meaningful if the rider\'s phone is on 3G?', `
<p><b>Model answer.</b> Yes, but define it precisely: it is a <b>server-side SLI</b> — "of ride requests that reached our edge, the fraction
that resulted in an offer sent within 3 s" — measured per city. Client network failures are tracked separately (client-side success rate)
and addressed by client design: idempotent retries, request persistence across app restarts, and resumable streams. Mixing them into one SLO
makes it un-actionable because the team can\'t fix carrier networks. I\'d also define per-city SLOs because a global average hides a fully
down small city.</p>`)}
${c.details('Q4. What is the consistency boundary between the fare quote and the trip?', `
<p><b>Model answer.</b> The quote is created once (immutable) with an expiry, and stored or signed (HMAC over product, pickup, dropoff cell,
price, currency, surge, expiry). The ride request carries <code>quote_id</code>. The trip service validates it (not expired, belongs to this
rider, origin within N metres of quote origin) and copies the price into the trip record <b>in the same transaction</b> that creates the trip.
After that, the trip owns the price; surge changes do not affect it. If validation fails (expired), the client gets a 409 with a fresh quote to
confirm — never a silent re-price. A signed token avoids a DB read on the hot path but makes revocation harder; storing quotes in a TTL KV makes
revocation trivial. Either is defensible; say which and why.</p>`)}
${c.details('Q5. How would you estimate the cost of the location pipeline, and what is the biggest lever?', `
<p><b>Model answer.</b> Break it down: ingest compute (~250K msg/s ÷ ~20–30K msg/s per core-heavy node ≈ 10–15 nodes + headroom), Kafka
(50 MB/s × RF 3 + consumer fan-out, retention 1–3 days ≈ tens of TB of broker disk), geo index RAM (small), long-term storage (hundreds of TB/yr
compressed in object storage), and cross-AZ/region network (often the surprise line item — replication across AZs is billed per GB in public clouds).
The biggest levers: (1) <b>update interval</b> (adaptive cadence halves volume), (2) <b>payload size</b> (protobuf + delta encoding vs JSON: 3–5×),
(3) <b>retention/downsampling</b> of history, and (4) <b>AZ-local consumption</b> to avoid cross-AZ bytes.</p>`)}
${c.details('Q6. Which requirement would you push back on if product asked for it?', `
<p><b>Model answer.</b> "Show every driver\'s exact real-time position to riders at 1 s granularity." It multiplies ingest and push load ~4×,
drains driver batteries, and raises <b>privacy and safety</b> concerns (exact driver positions can be abused). I\'d offer: approximate,
jittered positions for nearby cars before a request, exact positions only for the assigned driver, 4 s updates with client-side interpolation.
Staff engineers push back with data and an alternative that meets the underlying product goal (map feels alive).</p>`)}
${c.details('Q7. How do you validate your capacity numbers before launch?', `
<p><b>Model answer.</b> (1) Synthetic load generators that replay recorded traffic shapes (diurnal + event spikes) per city, including realistic
driver movement and app reconnect behaviour; (2) shadow traffic / dark launches on production paths; (3) per-shard saturation tests to find the
real per-node capacity (the number in my estimate is a guess until measured); (4) chaos drills: kill an AZ at peak in a staging region;
(5) capacity reviews comparing forecast vs observed peak each week. The output is a per-tier capacity model with measured per-node limits — which
replaces the assumptions in my estimate. See <a href="#/live-system-lab">the live server lab</a> to do this on a toy backend.</p>`)}
${c.details('Q8. Little\'s law gives 1.2M live trips. What would make that estimate wrong in production?', `
<p><b>Model answer.</b> Little\'s law holds for long-run averages in a stable system. It goes wrong when (a) W is not stationary — trip durations
grow during congestion (rain → longer trips → more concurrent trips → less supply → longer pickups: a feedback loop), (b) arrivals are bursty
(event exits), so instantaneous L overshoots the average, and (c) you mix definitions of "live" (does it include the 15 s offer phase? post-trip
payment?). I\'d compute L per phase (offering, en-route, on-trip, settling) because each phase loads different systems.</p>`)}
`;

      const html4 = `
${c.quiz([
  { q: 'With ~1M concurrent drivers sending a location every 4 s, roughly how many location writes per second does the backend ingest?', options: ['~4K/s', '~25K/s', '~250K/s', '~4M/s'], answer: 2, explain: '1,000,000 ÷ 4 = 250,000 writes/s. This single number is what rules out a relational table with an UPDATE per ping.' },
  { q: 'Which pair correctly matches data type to consistency requirement?', options: ['Driver location: strong; trip state: eventual', 'Driver assignment: strong (CAS per driver); surge multiplier: eventual', 'Payments: eventual; nearby cars: strong', 'Everything strong to be safe'], answer: 1, explain: 'Assignment must have exactly one winner; surge can be seconds stale because the quote locks the price the rider sees.' },
  { q: '25M trips/day with a 3× peak factor gives roughly what peak ride-request rate?', options: ['~30/s', '~870/s', '~25K/s', '~290K/s'], answer: 1, explain: '25M / 86,400 ≈ 290/s average × 3 ≈ 870/s. Trip creation is not the throughput bottleneck.' },
  { q: 'By Little\'s law, 870 trips/s arriving with an average pickup+ride time of 23 minutes implies how many concurrent live trips?', options: ['~20K', '~120K', '~1.2M', '~20M'], answer: 2, explain: 'L = λ × W = 870 × 1,380 s ≈ 1.2M concurrent live trips, each needing location pushes to the rider.' },
  { q: 'Why is the live driver geo index sharded even though it fits in ~150 MB of RAM?', options: ['Because RAM is expensive', 'For write throughput headroom, blast radius and regional locality', 'Because Redis can only hold 100 MB', 'It should not be sharded'], answer: 1, explain: 'The size is trivial; the 250K updates/s, GC/lock contention, failure isolation and placing the index near each city are the reasons.' },
  { q: 'Which statement is a non-functional requirement?', options: ['Rider can cancel a ride', 'Driver can accept an offer', 'Location on the rider map is ≤ 5 s stale at p95', 'Rider can rate the driver'], answer: 2, explain: 'Freshness is a measurable quality attribute (SLO). The others are features.' },
  { q: 'An interviewer says your concurrent-driver estimate could be 2× off. The best response is:', options: ['Recompute everything precisely', 'Show the design is robust to that error and name what would break at 10×', 'Ask for the real number', 'Ignore it'], answer: 1, explain: 'Staff candidates design for uncertainty: horizontal sharding absorbs 2×; identify global coordinators and fan-out that would break at 10×.' },
  { q: 'What is the biggest lever to reduce location pipeline cost without hurting UX?', options: ['Switch Kafka to RabbitMQ', 'Adaptive update interval + compact binary payloads + history downsampling', 'Store location in MySQL', 'Use bigger servers'], answer: 1, explain: 'Volume = drivers × frequency × bytes × retention. Reduce frequency adaptively, shrink bytes (protobuf/delta), and downsample off-trip history.' },
])}
${c.takeaways([
  'Scope first: UberX ride-hailing, global but trip-local, with an explicit out-of-scope list. "Trip-local" is the insight that enables geo-partitioning.',
  'Write NFRs as SLOs with percentiles: first offer p99 &lt; 3 s, location staleness ≤ 5 s, dispatch 99.99%, zero double charges.',
  'Consistency is per data type: strong for assignment / trip / payments, read-your-writes for quotes and profiles, eventual for location / surge / ETA.',
  'The numbers that matter: ~1K ride requests/s peak, ~250K location writes/s, ~400K map reads/s, ~3M connections, ~1.2M live trips. Location and map reads are 99%+ of traffic.',
  'Every number must change a decision: 250K writes/s of ephemeral data → in-memory geo index + Kafka history, not RDBMS.',
  'Capacity = local peak × skew × headroom (+ retry amplification). Global averages are for storage, not compute.',
  'Announce your deep-dive plan (location/geo → matching → trip state) and why; prioritisation is part of the answer.',
])}
`;

      root.innerHTML = STYLE + html1 + html2 + html3 + html4;

      /* ================================================================ */
      /* LAB 1 — estimation calculator                                     */
      /* ================================================================ */
      const $ = (s) => root.querySelector(s);
      const KEYS = ['trips', 'peak', 'drivers', 'int', 'bytes', 'riders', 'refresh', 'est', 'dur', 'cand', 'tripkb', 'down', 'head'];
      const kfmt = (v) => (v >= 1000 ? (v / 1000).toFixed(2) + 'M' : v + 'K');
      const FMTV = {
        trips: (v) => (v < 1 ? (v * 1000).toFixed(0) + 'K' : v.toFixed(1) + 'M'),
        peak: (v) => v.toFixed(1) + '×',
        drivers: kfmt,
        int: (v) => v + ' s',
        bytes: (v) => v + ' B',
        riders: kfmt,
        refresh: (v) => v + ' s',
        est: (v) => v + '×',
        dur: (v) => v + ' min',
        cand: (v) => String(v),
        tripkb: (v) => v + ' KB',
        down: (v) => '1 / ' + v,
        head: (v) => v.toFixed(1) + '×',
      };
      const PRESETS = {
        startup: { trips: 0.05, peak: 3, drivers: 5, int: 4, bytes: 300, riders: 10, refresh: 5, est: 3, dur: 20, cand: 10, tripkb: 4, down: 4, head: 2 },
        regional: { trips: 2, peak: 3, drivers: 80, int: 4, bytes: 250, riders: 150, refresh: 5, est: 4, dur: 22, cand: 15, tripkb: 4, down: 4, head: 2 },
        uber: { trips: 25, peak: 3, drivers: 1000, int: 4, bytes: 200, riders: 2000, refresh: 5, est: 4, dur: 23, cand: 20, tripkb: 4, down: 4, head: 2 },
        nye: { trips: 25, peak: 7, drivers: 1600, int: 4, bytes: 200, riders: 5000, refresh: 4, est: 6, dur: 30, cand: 30, tripkb: 4, down: 4, head: 1.5 },
      };
      const CAP = {
        gw: { v: 15000, d: 'API gateway: ~15K req/s per node (TLS terminated at L4/L7 LB, auth + routing)' },
        ingest: { v: 25000, d: 'Location ingest: ~25K msgs/s per node (decode, validate, dedupe, publish to Kafka + index)' },
        geo: { v: 150000, d: 'Geo index shard: ~150K cell-ops/s per node (in-memory, H3 cell → driver set)' },
        conn: { v: 80000, d: 'Connection gateway: ~80K long-lived connections per node (epoll/Go/Netty; ~10–30 KB RAM each)' },
        connMsg: { v: 60000, d: 'Connection gateway: ~60K pushed msgs/s per node' },
        dispatch: { v: 150, d: 'Dispatch: ~150 matches/s per node (each evaluates N candidates, calls ETA, CAS assign)' },
        eta: { v: 4000, d: 'ETA/routing: ~4K route queries/s per node (contraction hierarchies, warm cache)' },
        trip: { v: 3000, d: 'Trip service: ~3K state writes/s per node (backed by sharded store)' },
        kafka: { v: 60, d: 'Kafka broker: ~60 MB/s sustained disk write budget per broker (after replication)' },
      };
      $('#re-assump').innerHTML = c.table(['Tier', 'Assumed per-node capacity'], Object.keys(CAP).map((k) => [k, CAP[k].d])) +
        '<p class="small muted">These are planning assumptions for illustration — real numbers come from load tests on your hardware and code. Headroom covers AZ loss (losing 1 of 3 AZs needs +50%), deploys (rolling restarts remove 10–25%) and forecast error.</p>';

      function readS() {
        const o = {};
        KEYS.forEach((k) => (o[k] = parseFloat($('#re-' + k).value)));
        return o;
      }
      function compute(o) {
        const r = {};
        r.avgTrips = (o.trips * 1e6) / 86400;
        r.peakTrips = r.avgTrips * o.peak;
        r.estQps = r.peakTrips * o.est;
        r.drivers = o.drivers * 1e3;
        r.locW = r.drivers / o.int;
        r.ingestBps = r.locW * o.bytes;
        r.riders = o.riders * 1e3;
        r.nearby = r.riders / o.refresh;
        r.liveTrips = r.peakTrips * o.dur * 60;
        r.pushes = r.liveTrips / o.int;
        r.conns = r.drivers + r.riders;
        r.etaCalls = r.peakTrips * o.cand + r.estQps + r.nearby * 0.25;
        r.tripWrites = r.peakTrips * 12;
        r.kafkaMBps = (r.ingestBps + r.peakTrips * 20 * 1000) / 1e6;
        r.tripYr = o.trips * 1e6 * 365 * o.tripkb * 1024;
        const pointsDay = r.locW * 0.5 * 86400;
        r.histDay = pointsDay * (0.6 + 0.4 / o.down) * 60;
        r.histYr = r.histDay * 365;
        r.driverShiftBytes = ((8 * 3600) / o.int) * o.bytes;
        const h = o.head;
        r.nodes = {
          'API gw': Math.ceil(((r.nearby + r.estQps + r.peakTrips + r.riders / 30) / CAP.gw.v) * h),
          Ingest: Math.ceil((r.locW / CAP.ingest.v) * h),
          'Geo idx': Math.ceil(((r.locW + r.nearby * 3 + r.peakTrips * 5) / CAP.geo.v) * h),
          'Conn gw': Math.ceil(Math.max(r.conns / CAP.conn.v, (r.pushes + r.locW) / CAP.connMsg.v) * h),
          Dispatch: Math.ceil((r.peakTrips / CAP.dispatch.v) * h),
          ETA: Math.ceil((r.etaCalls / CAP.eta.v) * h),
          Trip: Math.ceil((r.tripWrites / CAP.trip.v) * h),
          Kafka: Math.max(3, Math.ceil(((r.kafkaMBps * 3) / CAP.kafka.v) * h)),
        };
        r.totalNodes = Object.values(r.nodes).reduce((a, b) => a + b, 0);
        return r;
      }
      function implications(o, r) {
        const out = [];
        const add = (lvl, html) => out.push({ lvl, html });
        if (r.locW < 3000) add('ok', `<b>Location writes ${sim.fmt(r.locW)}/s:</b> a single PostGIS/MySQL primary could absorb this — but still keep pings off the trip database and out of the request path.`);
        else if (r.locW < 30000) add('warn', `<b>Location writes ${sim.fmt(r.locW)}/s:</b> past a comfortable single RDBMS. Redis GEO keyed per city (a few shards) or a small in-memory index; publish history to a log.`);
        else add('crit', `<b>Location writes ${sim.fmt(r.locW)}/s:</b> RDBMS-per-ping is out. In-memory latest-position geo index sharded by city/H3 (~${Math.ceil(r.locW / 50000)}+ shards at ~50K updates/s each), Kafka for durable history, rebuild-from-stream on restart.`);
        if (r.nearby > 100000) add('crit', `<b>Nearby-car reads ${sim.fmt(r.nearby)}/s:</b> serve from index replicas with ~1 s per-H3-cell response caching and jittered positions; never touch OLTP. Consider pushing nearby updates instead of polling.`);
        else if (r.nearby > 10000) add('warn', `<b>Nearby-car reads ${sim.fmt(r.nearby)}/s:</b> cache per cell for ~1 s; read replicas of the geo index.`);
        else add('ok', `<b>Nearby-car reads ${sim.fmt(r.nearby)}/s:</b> direct queries against the geo store are fine.`);
        if (r.conns > 500000) add('crit', `<b>${sim.fmt(r.conns)} concurrent connections:</b> dedicated connection-gateway tier (~${r.nodes['Conn gw']} nodes incl. headroom), a user → gateway routing registry, graceful drain and jittered reconnect to avoid reconnect storms.`);
        else if (r.conns > 50000) add('warn', `<b>${sim.fmt(r.conns)} connections:</b> separate WebSocket/HTTP2 tier from the API tier; sticky routing.`);
        else add('ok', `<b>${sim.fmt(r.conns)} connections:</b> a couple of WebSocket servers behind the LB is enough.`);
        if (r.peakTrips > 2000) add('warn', `<b>${sim.fmt(r.peakTrips)} ride requests/s at peak:</b> dispatch must be partitioned by city/region; consider batched matching windows per region; hot cities need sub-city partitions.`);
        else if (r.peakTrips < 30) add('ok', `<b>${sim.fmt(r.peakTrips)} requests/s:</b> one dispatch process with a hot standby is enough; focus on correctness.`);
        else add('ok', `<b>${sim.fmt(r.peakTrips)} requests/s:</b> trip creation is not the bottleneck — spend design time on correctness (idempotency, CAS, state machine), not throughput.`);
        if (r.ingestBps > 100e6) add('crit', `<b>Ingest ${sim.fmtBytes(r.ingestBps)}/s:</b> Kafka with many partitions keyed by driver_id (ordering per driver), per-region clusters, compact protobuf/delta payloads; cross-AZ bytes become a real cost.`);
        else if (r.ingestBps > 10e6) add('warn', `<b>Ingest ${sim.fmtBytes(r.ingestBps)}/s:</b> partitioned Kafka topic; binary payloads pay off.`);
        if (r.etaCalls > 20000) add('warn', `<b>${sim.fmt(r.etaCalls)} ETA computations/s:</b> precomputed routing (contraction hierarchies), ETA caching by cell pair, cheap approximations for nearby-cars, bounded candidate fan-out with hedging.`);
        if (r.tripYr * 3 > 20 * 1024 ** 4) add('warn', `<b>Trips ≈ ${sim.fmtBytes(r.tripYr)}/yr raw (${sim.fmtBytes(r.tripYr * 3)} replicated):</b> shard the trip store by trip_id, maintain a rider_id → trips index, tier cold trips to cheaper storage.`);
        else add('ok', `<b>Trips ≈ ${sim.fmtBytes(r.tripYr)}/yr:</b> one primary + replicas holds years of data.`);
        if (r.histYr > 100 * 1024 ** 4) add('crit', `<b>Location history ≈ ${sim.fmtBytes(r.histYr)}/yr (compressed):</b> data lake (object store + Parquet) partitioned by date/city, retention & downsampling policy, privacy controls.`);
        else add('ok', `<b>Location history ≈ ${sim.fmtBytes(r.histYr)}/yr:</b> manageable; still keep it out of OLTP.`);
        if (o.peak >= 5) add('warn', `<b>Peak factor ${o.peak.toFixed(1)}×:</b> spiky demand → predictive pre-scaling, per-city admission control, shed Tier-2 traffic first, idempotent retries with backoff.`);
        if (o.int <= 2) add('warn', `<b>${o.int} s interval:</b> ${sim.fmt((8 * 3600) / o.int)} pings per 8 h shift per driver — battery and data cost on the driver phone; consider adaptive cadence.`);
        return out;
      }
      function dayCurve(r, o) {
        const s = [];
        for (let i = 0; i < 48; i++) {
          const h = i / 2;
          const g = (mu, sd, a) => a * Math.exp(-((h - mu) ** 2) / (2 * sd * sd));
          s.push(0.25 + g(8.5, 1.3, 0.75) + g(18.5, 1.8, 0.95) + g(23.2, 1.2, 0.55) + g(0.5, 1, 0.35) + g(13, 2.2, 0.35));
        }
        const mean = s.reduce((a, b) => a + b, 0) / s.length;
        const n = s.map((x) => x / mean);
        const mx = Math.max(...n);
        const k = (o.peak - 1) / Math.max(0.01, mx - 1);
        return n.map((x) => Math.max(0.05, 1 + (x - 1) * k) * r.avgTrips);
      }
      function updateLab1() {
        const o = readS();
        KEYS.forEach((k) => ($('#re-' + k + '-v').textContent = FMTV[k](o[k])));
        const r = compute(o);
        $('#re-stats').innerHTML = c.stats([
          { label: 'Ride requests/s (avg → peak)', value: sim.fmt(r.avgTrips) + ' → ' + sim.fmt(r.peakTrips) },
          { label: 'Fare estimates/s (peak)', value: sim.fmt(r.estQps) },
          { label: 'Location writes/s', value: sim.fmt(r.locW), tone: r.locW > 30000 ? 'bad' : r.locW > 3000 ? 'warn' : 'good' },
          { label: 'Ingest bandwidth', value: sim.fmtBytes(r.ingestBps) + '/s', tone: r.ingestBps > 100e6 ? 'bad' : '' },
          { label: 'Nearby-car reads/s', value: sim.fmt(r.nearby), tone: r.nearby > 100000 ? 'warn' : '' },
          { label: 'Live trips (Little)', value: sim.fmt(r.liveTrips) },
          { label: 'Tracking pushes/s', value: sim.fmt(r.pushes) },
          { label: 'Concurrent connections', value: sim.fmt(r.conns), tone: r.conns > 500000 ? 'warn' : '' },
          { label: 'ETA computations/s', value: sim.fmt(r.etaCalls) },
          { label: 'Kafka ingress (×3 RF)', value: sim.fmtBytes(r.kafkaMBps * 1e6) + '/s → ' + sim.fmtBytes(r.kafkaMBps * 3e6) + '/s' },
          { label: 'Trip storage / year (raw)', value: sim.fmtBytes(r.tripYr) },
          { label: 'Location history / year', value: sim.fmtBytes(r.histYr) },
          { label: 'Data per driver per 8 h shift', value: sim.fmtBytes(r.driverShiftBytes) },
          { label: 'Total nodes (8 tiers)', value: sim.fmt(r.totalNodes), tone: 'warn' },
        ]);
        $('#re-impl').innerHTML = implications(o, r)
          .map((x) => `<li class="lvl-${x.lvl}">${x.lvl === 'crit' ? '🔴' : x.lvl === 'warn' ? '🟡' : '🟢'} ${x.html}</li>`)
          .join('');
        const labels = Object.keys(r.nodes);
        sim.barChart($('#re-bars'), {
          labels: labels.map((l) => l + ' ' + r.nodes[l]),
          values: labels.map((l) => r.nodes[l]),
          colors: sim.colors.palette,
          fmt: (v) => Math.round(v).toString(),
        });
        const curve = dayCurve(r, o);
        sim.lineChart($('#re-day'), {
          series: [
            { name: 'ride requests/s (00:00 → 24:00)', color: sim.colors.cache, data: curve },
            { name: 'provisioned = peak × headroom', color: sim.colors.miss, data: curve.map(() => r.peakTrips * o.head) },
            { name: 'average', color: sim.colors.muted, data: curve.map(() => r.avgTrips) },
          ],
          yLabel: 'req/s',
          xLabel: 'hour of day →',
        });
      }
      KEYS.forEach((k) => $('#re-' + k).addEventListener('input', updateLab1));
      root.querySelectorAll('[data-preset]').forEach((b) =>
        b.addEventListener('click', () => {
          const p = PRESETS[b.dataset.preset];
          KEYS.forEach((k) => ($('#re-' + k).value = p[k]));
          updateLab1();
        })
      );
      updateLab1();
      const onResize = () => updateLab1();
      window.addEventListener('resize', onResize);
      ctx.onCleanup(() => window.removeEventListener('resize', onResize));

      /* ================================================================ */
      /* LAB 2 — requirements triage                                       */
      /* ================================================================ */
      const TRI_OPTS = [['F', 'Functional'], ['N', 'Non-functional'], ['O', 'Out of scope']];
      const CON_OPTS = [['S', 'Strong'], ['R', 'Read-your-writes'], ['E', 'Eventual']];
      const LABEL = { F: 'Functional', N: 'Non-functional', O: 'Out of scope', S: 'Strong', R: 'Read-your-writes', E: 'Eventual' };
      let answered = {};
      let score = { ok: 0, n: 0 };
      function rowHtml(group, item, i, opts) {
        return `<div class="re-tri" data-g="${group}" data-i="${i}">
          <div>${item.t}</div>
          <div class="row">${opts.map(([v, l]) => `<button class="btn btn-xs" data-v="${v}">${l}</button>`).join('')}</div>
          <div class="re-why" hidden></div></div>`;
      }
      function renderTriage() {
        answered = {};
        score = { ok: 0, n: 0 };
        $('#re-triage').innerHTML = TRIAGE.map((it, i) => rowHtml('t', it, i, TRI_OPTS)).join('');
        $('#re-consist').innerHTML = CONSIST.map((it, i) => rowHtml('c', it, i, CON_OPTS)).join('');
        $('#re-verdict').innerHTML = '';
        updScore();
      }
      function updScore() {
        $('#re-score').textContent = `Score: ${score.ok} / ${score.n}` + (score.n ? `  (${Math.round((100 * score.ok) / score.n)}%)` : '');
        const total = TRIAGE.length + CONSIST.length;
        if (Object.keys(answered).length === total) {
          const p = score.n ? score.ok / score.n : 0;
          $('#re-verdict').innerHTML = c.callout(p >= 0.85 ? 'tip' : p >= 0.6 ? 'info' : 'warn', p >= 0.85 ? 'Staff-level scoping' : p >= 0.6 ? 'Solid — review the misses' : 'Review the reasoning',
            p >= 0.85 ? 'You separate features from quality attributes and pay for strong consistency only where money or exclusivity is at stake.' :
            'The most common misses: putting latency targets under "functional", and asking for strong consistency on location or surge data. Re-read the explanations above.');
        }
      }
      function answer(row, v, reveal) {
        const g = row.dataset.g;
        const i = Number(row.dataset.i);
        const key = g + i;
        if (answered[key]) return;
        const item = (g === 't' ? TRIAGE : CONSIST)[i];
        answered[key] = true;
        const ok = v === item.a;
        if (!reveal) {
          score.n++;
          if (ok) score.ok++;
        }
        row.classList.add(reveal ? 'ok' : ok ? 'ok' : 'no');
        row.querySelectorAll('button').forEach((b) => {
          b.disabled = true;
          if (b.dataset.v === item.a) b.classList.add('btn-good');
          if (!reveal && b.dataset.v === v && !ok) b.classList.add('btn-danger');
        });
        const why = row.querySelector('.re-why');
        why.hidden = false;
        why.innerHTML = (reveal ? '👁 ' : ok ? '✅ ' : `❌ You chose <b>${LABEL[v]}</b>. `) + `Answer: <b>${LABEL[item.a]}</b>. ${item.why}`;
        updScore();
      }
      [$('#re-triage'), $('#re-consist')].forEach((box) =>
        box.addEventListener('click', (e) => {
          const b = e.target.closest('button[data-v]');
          if (!b) return;
          answer(b.closest('.re-tri'), b.dataset.v, false);
        })
      );
      $('#re-reset').addEventListener('click', renderTriage);
      $('#re-reveal').addEventListener('click', () => {
        root.querySelectorAll('.re-tri').forEach((row) => answer(row, null, true));
      });
      renderTriage();
    },
  });
})();
