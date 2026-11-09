(function () {
  const { c, sim } = CA;
  const QS = [];
  const Q = (a, d, q, m, ans, t, f, l) => QS.push({ a, d, q, m, ans, t, f, l });
  const AREAS = [
    ['req', 'Requirements & estimation'],
    ['geo', 'Geo & indexing'],
    ['match', 'Matching & dispatch'],
    ['eta', 'ETA & routing'],
    ['rt', 'Real-time communication'],
    ['data', 'Data & storage'],
    ['cons', 'Consistency & correctness'],
    ['pay', 'Payments'],
    ['scale', 'Scaling & capacity'],
    ['region', 'Multi-region'],
    ['rel', 'Reliability'],
    ['obs', 'Observability'],
    ['org', 'Org, rollout & migration'],
    ['product', 'Product trade-offs'],
    ['cost', 'Cost'],
  ];

  /* ---------------- Requirements & estimation ---------------- */
  Q('req', 'Hard', 'Estimate the peak location-update write rate for a global ride-hailing service, and tell me which design decisions it forces.',
    ['State assumptions (online drivers at peak, ping interval) and label them', 'Arrive at ~10⁵ writes/s order of magnitude', 'Compare with trip creation rate (~10² –10³/s)', 'Conclude: not in OLTP; in-memory index + stream', 'Bandwidth and history storage per day'],
    `<p>Assume <b>~1M drivers online at global peak</b> and a <b>4 s</b> ping → <b>250K writes/s</b>. Each ping ~100–200 B → 25–50 MB/s ingress (plus TLS/framing). Compare with ~20M trips/day → ~230/s average, ~700/s peak: location is <b>~350× the trip write rate</b>.</p>
    <p>Decisions it forces: (1) pings never touch the transactional store — an in-memory, cell-sharded geo index holds "now"; (2) a durable stream (Kafka) carries history to surge, tracking, ETA training and the lake (~2 TB/day raw); (3) the ingestion tier must be stateless and horizontally scalable; (4) loss tolerance: a lost ping is replaced in 4 s, so ack before durable write. Also adaptive ping rates are a cost lever: 4 s → 2 s doubles all of the above.</p>`,
    ['Computing per-year bytes to 3 significant figures and never using them', 'Forgetting peak factor', 'Using total registered drivers instead of concurrently online'],
    ['What changes if pings go to 1 s?', 'How many Kafka partitions?', 'How big is the live index in RAM?'],
    ['requirements-estimation', 'location-ingestion']);
  Q('req', 'Hard', 'How many concurrent long-lived connections must the push tier hold, and how many machines is that?',
    ['Drivers online + riders with app foregrounded + active trips', 'Per-connection memory (TLS, buffers) ~10–50 KB', 'Per-node connection capacity ~50–100K (assumption) and headroom', 'N+1 AZ headroom and reconnect-storm capacity'],
    `<p>Drivers online at peak ~1M (all connected). Riders: app-open riders at peak maybe 2–4M (assumption) plus ~800K in active trips. Say <b>~5M concurrent connections</b>. At ~20–50 KB each (TLS session, read/write buffers, app state) that's 100–250 GB of RAM across the fleet. With <b>~50–100K connections per node</b> → 50–100 nodes steady state. Then add headroom: losing an AZ shifts ~1/3 of connections, and reconnects are CPU-heavy (TLS handshakes), so size for <b>handshake rate</b>, not just steady-state count — e.g., 1.5M reconnects over 60 s = 25K handshakes/s fleet-wide. Typical answer: ~150–200 nodes globally, across regions.</p>`,
    ['Sizing only for steady state', 'Forgetting that riders without the app open shouldn\'t hold sockets'],
    ['How do you route a message to the node holding a user\'s socket?', 'What happens during a gateway deploy?'],
    ['realtime-communication']);
  Q('req', 'Staff', 'The interviewer says "Design Uber". What do you scope in and out in the first 5 minutes, and why does the split matter?',
    ['Core flows: location, quote, request, match, track, complete, pay', 'Explicit out-of-scope list', 'Different consistency per domain', 'Clarify objective (rider wait vs efficiency) and scale', 'Time plan stated out loud'],
    `<p>In: driver location streaming, nearby cars + quote (ETA, price), request → match → offer → accept, live tracking, trip lifecycle, fare + payment. Out (unless asked): Eats, pooling, scheduling, ratings, fraud, onboarding, support. Non-functionals per domain: location (eventual, fresh within ~5 s, very high write rate), matching (low latency, <i>no double dispatch</i>), trips/payments (strong per-key consistency, exactly-once effects), availability 99.99% on request path, multi-region.</p>
    <p>Why it matters: the split is the architecture. It decides which data goes to in-memory soft state vs. a transactional store vs. a ledger, and where the hard invariants live. Finish by stating the time plan: "5 min scope, 5 numbers, 5 APIs, 10 HLD, then deep dives on matching correctness and failover."</p>`,
    ['Listing features without non-functionals', 'Asking ten clarifying questions instead of stating assumptions'],
    ['What if they add pooling later?', 'What availability target and why?'],
    ['requirements-estimation', 'deep-dive-interviews']);
  Q('req', 'Hard', 'Estimate the ETA computation load generated by dispatch and quotes. Is it a problem?',
    ['Quotes ~10× requests', 'Candidates per request ~10–20', 'Separate dispatch ETA (many-to-one) from quote ETA (route)', 'Caching/approximation opportunities'],
    `<p>Requests ~700/s peak × ~20 candidates = <b>~14K driver→pickup ETAs/s</b>. Quotes ~7K/s, each needing pickup ETA (nearest few drivers) and trip ETA/route (pickup → dropoff) for pricing: ~7K routes/s + ~35K short ETAs/s. Plus nearby-cars ETA on the home screen. Total order of <b>10⁴–10⁵ ETA computations/s</b>.</p>
    <p>It's a problem only if each ETA is a full Dijkstra on a city graph (tens of ms). With contraction hierarchies / partition-based routing, point-to-point queries take ~sub-ms to a few ms, and one-to-many queries can be batched. Further: cache cell-to-cell ETAs for a few minutes for the quote path, compute exact ETA only for top candidates, and add ML correction on top of the routing ETA.</p>`,
    ['Ignoring the multiplicative candidate fan-out', 'Assuming Google Maps API calls at this volume'],
    ['How do you incorporate live traffic into precomputed structures?', 'What\'s the fallback if ETA is down?'],
    ['eta-routing-maps']);
  Q('req', 'Staff', 'Trip storage: how much, how long, and where should each part live?',
    ['Per-trip size estimate', 'Daily/yearly volume with replication', 'Hot vs cold tiering', 'Location trail separated from trip row', 'Retention/legal constraints'],
    `<p>Trip row + events ~2 KB → 20M/day × 2 KB ≈ <b>40 GB/day ≈ 15 TB/yr</b>, ×3 replication ≈ 45 TB/yr in OLTP if kept forever. The GPS trail per trip (~20 min × 1 point/4 s × 100 B ≈ 30 KB) is 15× bigger — keep it out of the OLTP row: stream → lake (columnar, compressed ~5–10×), with a summarised polyline on the trip for receipts.</p>
    <p>Tiering: OLTP keeps active + recent (e.g., 90 days–1 year) for support and rider history; older trips go to the lake/cheap storage with an archive read path. Legal: tax/financial retention (often 7+ years) for fare/payment records, privacy constraints (deletion/pseudonymisation) for PII.</p>`,
    ['Storing GPS trails in the trip row', 'Ignoring retention law'],
    ['How do you serve a 3-year-old receipt?', 'How do you delete a user?'],
    ['database-scaling', 'data-ml-platform']);

  /* ---------------- Geo & indexing ---------------- */
  Q('geo', 'Staff', 'How would you choose H3 resolution for surge vs. matching vs. analytics?',
    ['Resolution ↔ cell size numbers (res 7 ≈ 5 km², res 8 ≈ 0.74 km², res 9 ≈ 0.1 km²)', 'Matching: fine cells + k-ring expansion', 'Surge: statistical significance vs. locality', 'Analytics: multiple resolutions, roll-ups', 'Validate empirically'],
    `<p><b>Matching</b> needs precise candidate search: res ~8–9 (≈0.74–0.1 km² average), expanding k-rings until enough candidates. Too fine → many rings and cells per query; too coarse → many irrelevant drivers per cell to filter.</p>
    <p><b>Surge</b> needs enough events per cell per window to be statistically stable while staying local enough that price reflects the neighbourhood: res ~7–8 with spatial smoothing (k-ring blending) and possibly coarser in low-density areas. Rule of thumb: choose the finest resolution where the median cell has enough requests/drivers per window to keep variance acceptable — measure it per city.</p>
    <p><b>Analytics/ML features</b> use several resolutions (e.g., 6/7/8/9) because H3 indexes are cheap to compute and roll up (approximately — children don't exactly nest). Forecasting and supply positioning often use res 6–7. Decide with data: plot variance of the demand/supply ratio vs. resolution per city.</p>`,
    ['One resolution for everything', '"Res 9 because finer is more accurate"', 'Assuming exact parent/child containment'],
    ['How do you handle low-density rural areas?', 'What about cells that span a river or highway?'],
    ['geospatial-indexing', 'surge-pricing']);
  Q('geo', 'Hard', 'Geohash vs. quadtree vs. S2 vs. H3 — compare for the "nearby drivers" query.',
    ['Query definition first', 'Geohash: prefix/Z-order, distortion, 9-cell queries, easy in any KV', 'Quadtree: adaptive density, update/rebalance cost, sharding pain', 'S2: Hilbert curve, exact hierarchy, great coverings', 'H3: uniform neighbour distance, k-rings, approximate hierarchy'],
    `<p>The query is "k nearest available drivers within ~2–3 km, then rank by road ETA", with ~250K position updates/s.</p>
    <ul><li><b>Geohash</b>: base-32 interleaved bits; prefix = containment; trivially stored as a sorted key. Cells are rectangles that distort with latitude; neighbours across a prefix boundary have unrelated prefixes → query cell + 8 neighbours.</li>
    <li><b>Quadtree</b>: splits dense areas adaptively, so each leaf holds a bounded number of drivers. But updates at 250K/s with splits/merges need careful concurrency, and sharding a tree across machines is awkward.</li>
    <li><b>S2</b>: projects the sphere onto a cube and orders cells along a Hilbert curve; hierarchy nests exactly; excellent for covering arbitrary polygons with a few cell ranges.</li>
    <li><b>H3</b>: hexagons, 6 equidistant neighbours, clean k-ring/distance semantics, 16 resolutions; hierarchy is approximate (aperture 7); 12 pentagons per resolution.</li></ul>
    <p>For radius search with frequent moves, a fixed grid (H3 or geohash/S2 cells) beats a tree: O(1) re-bucketing per move, trivially shardable by cell. I'd choose H3 for uniform rings; S2 is equally defensible, especially for polygon coverage (geofences).</p>`,
    ['Choosing "because Uber uses H3"', 'Ignoring update cost'],
    ['How do you shard it?', 'How do you handle pentagons?'],
    ['geospatial-indexing']);
  Q('geo', 'Staff', 'A driver is 50 m from a rider but never gets matched. Debug it end to end.',
    ['Follow the pipeline: app state → pings → ingestion → index → candidate gen → filters → ranking → reservation → offer delivery', 'Use the trip/driver timeline tool and traces', 'Hypotheses with evidence for each stage', 'Common causes: stale/rejected pings, wrong cell, filters, stuck state, push failure', 'Fix + prevention (alerts, invariants)'],
    `<p>Work the pipeline in order and look for where the driver drops out:</p>
    <ol><li><b>Driver state</b>: is DriverState AVAILABLE? A stuck OFFERED/ON_TRIP (leaked reservation from a crashed matcher, or a trip never completed) hides them. Check timeline.</li>
    <li><b>Pings arriving?</b> Location-service metrics/logs for that driver: received vs. accepted. Rejections from validation (accuracy, implausible speed, <b>timestamp/out-of-order guard</b> after a device clock change), auth errors, app backgrounded by OS (iOS/Android background limits).</li>
    <li><b>Index</b>: query the geo index for driver_id: present? which cell? last_seen within TTL? Wrong cell (lat/lng swapped in a new app version), wrong shard after a placement change?</li>
    <li><b>Candidate generation</b>: matcher debug log for the request: was the driver in the candidate set? If not → k-ring/radius/product-type filter (vehicle type mismatch, destination filter, driver preferences, compliance like expired documents).</li>
    <li><b>Ranking</b>: present but ranked low? Road ETA may be large (other side of a divider, one-way streets, airport rules), or acceptance-probability penalties.</li>
    <li><b>Reservation/offer</b>: CAS failures? Offer sent but not delivered (push gateway, stale registry, app killed)? Offer timed out?</li></ol>
    <p>Then generalise: add a per-stage "funnel" metric (drivers online → in index → in candidates → offered → accepted) per city so this class of bug becomes an alert, not a ticket.</p>`,
    ['Jumping to "the matching algorithm is wrong"', 'Not using a per-driver timeline'],
    ['The driver\'s pings are all rejected as stale — why might that be?', 'How would you detect leaked OFFERED reservations?'],
    ['matching-dispatch', 'location-ingestion', 'reliability-observability']);
  Q('geo', 'Hard', 'How do you shard the live geo index, and what happens at shard boundaries?',
    ['by driver_id (scatter-gather) vs by geography (skew)', 'Cell→shard placement table, load-aware', 'Boundary queries hit 2–3 shards in parallel', 'Driver moving between shards: write-new/delete-old + TTL', 'Index is candidate generator; CAS elsewhere'],
    `<p>Sharding by driver_id spreads writes evenly but turns every query into an all-shard scatter-gather (tail latency = slowest shard, fan-out cost × N). Sharding by geography keeps a query on 1–3 shards but inherits skew. I'd shard geographically using a <b>placement table</b> mapping coarse cells (res ~5–7) to shards, assigned by measured load, so dense downtown areas get dedicated shards and rural regions share.</p>
    <p>Boundaries: a k-ring may span shards → query them in parallel and merge. A moving driver is written to the new shard and deleted from the old one, with entry TTLs (~2–3 ping intervals) as a backstop; brief duplicates are deduped by driver_id. Correctness is not at risk because dispatch reserves through a CAS on DriverState sharded by driver_id. Placement changes are versioned; matchers and location services refresh the table and tolerate a short dual-write window during moves.</p>`,
    ['Making the index the source of truth for availability', 'Static placement with no load awareness'],
    ['How do you move a cell between shards live?', 'How do you detect a hot shard?'],
    ['geospatial-indexing']);
  Q('geo', 'Hard', 'Location updates double during a sports event — where does the system break first and how do you know?',
    ['Separate write volume from read amplification', 'Per-shard and per-cell metrics, not global', 'First break: hot geo shard reads / ETA fan-out / push fan-out, not ingestion', 'Kafka partition skew if keyed by area', 'Mitigations + pre-scaling from events calendar'],
    `<p>Doubling pings in one area mostly hits components that are <b>geographically concentrated</b>. Stateless ingestion scales horizontally; global Kafka throughput barely changes. What breaks first, in order of likelihood:</p>
    <ol><li><b>The geo shard owning the stadium cells</b> — reads (k-ring queries from thousands of requests) plus doubled writes; CPU saturates → query timeouts → "no cars".</li>
    <li><b>ETA fan-out</b> for that area (many requests × candidates).</li>
    <li><b>Kafka partitions</b> if the topic is keyed by city/cell (hot partition); keyed by driver_id it's fine.</li>
    <li><b>Push fan-out</b> to riders watching cars, and the surge job's task for that city.</li></ol>
    <p>How you know: per-shard CPU/QPS/latency, per-cell request heatmaps, per-partition produce rate and consumer lag, per-city time-to-match. Global averages will look fine — that's the trap. Mitigate: split hot cells, batch-match the area, replicas for reads, pre-scale using the events calendar.</p>`,
    ['Assuming ingestion breaks first', 'Looking only at global dashboards'],
    ['How would you pre-split cells before the event?', 'What do you shed first?'],
    ['geospatial-indexing', 'location-ingestion', 'scaling-journey']);
  Q('geo', 'Hard', 'GPS is noisy (urban canyons, tunnels). How does it affect matching, ETA and fares, and what do you do?',
    ['Matching tolerates noise; ETA/fare don\'t', 'Filtering: accuracy, speed plausibility, Kalman', 'Map-matching (HMM) for on-trip traces', 'Offline recomputation for fares/disputes', 'Dead reckoning for UI'],
    `<p>For candidate search, 50–100 m of error is noise. For <b>pickup ETA</b> it matters when the snapped road is wrong (driver "on" a highway above the street). For <b>fares</b> (distance-based) GPS jumps inflate distance.</p>
    <p>Online: drop points with poor reported accuracy or implausible speed/acceleration, smooth with a Kalman filter, snap to road for active trips with an HMM map-matcher (Viterbi over candidate road segments). In tunnels, interpolate along the matched route. Keep raw points in Kafka/lake; compute fare distance from the map-matched route, and recompute offline with a better matcher for disputes. UI uses dead-reckoning so cars don't jump.</p>`,
    ['Using raw GPS distance for fares', 'Dropping raw data'],
    ['How do you detect GPS spoofing by drivers?'],
    ['location-ingestion', 'eta-routing-maps']);

  /* ---------------- Matching & dispatch ---------------- */
  Q('match', 'Senior Staff', 'How do you guarantee a driver is never dispatched to two riders across matcher shard boundaries?',
    ['Ownership/leases are an optimisation, not the guarantee', 'Single serialization point per driver: DriverState sharded by driver_id', 'CAS with version; fencing epoch for stale owners', 'Offer TTL + release CAS', 'Testing: invariant checker / chaos'],
    `<p>Matchers are partitioned by geography, but a driver near a boundary is a candidate for two partitions, and during failover two matchers can believe they own the same partition. So the guarantee cannot come from partitioning.</p>
    <p>The guarantee: <b>every reservation is a compare-and-set on the driver's own record</b>, stored in a DriverState service sharded by <code>driver_id</code> — exactly one shard (leader) serialises all writes for that driver: <code>CAS(status=AVAILABLE, version=v → OFFERED{offer_id, request_id}, v+1)</code>. Exactly one CAS succeeds; the loser moves to the next candidate. Each write also carries the matcher's lease <b>epoch</b> (fencing token); the shard rejects epochs older than the latest seen for that partition so a paused, deposed matcher can't act.</p>
    <p>The reservation has a TTL equal to the offer window; accept/decline/timeout transitions are CASes keyed on offer_id. Verify continuously: an invariant checker over the trip/offer stream alerting on any driver with two active offers/trips, plus chaos tests (kill/pause matchers).</p>`,
    ['Distributed lock without fencing', '"One matcher per area, so no conflicts"', 'Check-then-act'],
    ['What if the DriverState shard leader fails mid-CAS?', 'What latency does the CAS add?'],
    ['matching-dispatch', 'deep-dive-interviews']);
  Q('match', 'Staff', 'Greedy vs. batched matching — when is each right, and how do you pick the batch window?',
    ['Concrete example where greedy loses', 'Bipartite min-cost assignment (Hungarian/auction/min-cost flow)', 'Window = latency cost; diminishing returns', 'Adaptive per area by supply/demand', 'Tune by simulation + switchback'],
    `<p>Greedy (each request takes its best driver) is optimal for one request but not for the set: it can strand the next rider with a far driver. Batching collects requests over a short window per area, builds a bipartite graph (cost = pickup ETA + penalties for fairness, acceptance probability, rider wait so far), and solves min-cost assignment — Hungarian (O(n³)) for small batches, auction or min-cost-flow for larger, or greedy-on-sorted-edges as an approximation.</p>
    <p>Window choice: every second of window is wait for the earliest rider; optimisation gain grows quickly and then flattens. When supply is abundant, greedy ≈ optimal → tiny window. When supply is constrained, the gain is largest → ~1–2 s. Make it adaptive per area, tune using replay simulation, then validate with switchback experiments on completion rate, pickup ETA and cancellations.</p>`,
    ['"Batch for as long as possible"', 'Hungarian on 5,000 × 5,000 every second without considering complexity'],
    ['How do you add fairness to drivers?', 'How do you handle pooling?'],
    ['matching-dispatch']);
  Q('match', 'Hard', 'The driver accepts at 14.9 s of a 15 s window, but the server receives it at 15.3 s after re-offering. What happens and why?',
    ['offer_id in the accept', 'Server-side CAS on (OFFERED, offer_id)', 'Server time authoritative', 'Clear UX for "offer expired"', 'Metrics on late accepts → tune window'],
    `<p>The accept carries <code>offer_id</code>. Server performs <code>CAS(driver: OFFERED ∧ offer_id = X → ON_TRIP)</code>. Because the timeout already ran <code>CAS(OFFERED ∧ offer_id = X → AVAILABLE)</code> and the driver may have been re-offered elsewhere, the accept CAS fails → 409 "offer expired" → driver app shows it. Only server time decides expiry; phone clocks are skewed and manipulable. Track the "late accept" rate: if many accepts land just after the window, network RTT is eating the window — extend the server window slightly beyond what the UI shows (e.g., UI 15 s, server 17 s).</p>`,
    ['Trusting the device timestamp', 'Accepting and silently cancelling another driver'],
    ['Should the rider see the driver before the accept is durable?'],
    ['matching-dispatch', 'trip-lifecycle']);
  Q('match', 'Staff', 'A matcher instance dies in the middle of a batch with offers outstanding. Walk through recovery.',
    ['Nothing correctness-critical only in memory', 'Durable request log / offer log', 'Lease expiry → new owner epoch+1', 'Rebuild timers, resume', 'User impact and lease sizing'],
    `<p>Design so the matcher is a deterministic worker over durable state: open requests in the trip store / request log, reservations in DriverState with TTLs, offers in a durable offer log. When the instance dies its partition lease (~5–10 s) expires; a new owner acquires it with <b>epoch+1</b>, loads open requests and outstanding offers for the partition, re-arms timers (remaining time = expiry − now), and continues. Any late write from the dead/paused owner is fenced by epoch. Reservations whose offers can't be reconstructed expire by TTL. Rider impact: a few seconds of extra search; drivers may see an offer disappear. Lease length trades failover time against false failovers from GC pauses.</p>`,
    ['Restarting matching from scratch and leaking OFFERED drivers', 'Very short leases (< 1 s) causing flapping'],
    ['How do you test this?', 'What if the lease store is unavailable?'],
    ['matching-dispatch']);
  Q('match', 'Senior Staff', 'How do you roll out a new matching algorithm safely? Switchback vs. A/B with network effects.',
    ['Interference: arms share supply', 'Switchback: randomise by area × time slice', 'Carryover effects, washout periods', 'Shadow mode and replay first', 'Guardrails, ramp, kill switch'],
    `<p>Rider-level A/B is biased in a two-sided marketplace: treatment and control riders compete for the same drivers, so if treatment grabs better drivers, control looks worse — the measured lift is inflated (or even sign-flipped) relative to a full rollout. That's SUTVA violation via interference.</p>
    <p><b>Switchback</b>: randomise the algorithm per (geographic unit × time slice, e.g., 30–60 min), so in any area at any time everyone is in the same arm. Handle carryover (drivers positioned by the previous arm) with washout windows or by excluding the first minutes of each slice; ensure enough slices for power (weeks, many cities); analyse with cluster-robust variance. Before that: offline replay/simulation, then shadow mode (compute decisions, don't act, compare). Ramp with guardrail metrics (completion rate, pickup ETA, cancellations, driver earnings) and a kill switch.</p>`,
    ['50/50 rider A/B', 'Shipping on offline simulation alone'],
    ['How long should each switchback slice be?', 'How do you get statistical power?'],
    ['matching-dispatch', 'data-ml-platform']);
  Q('match', 'Hard', 'What\'s the consistency model for driver availability, and how do you reason about stale reads?',
    ['Two views: geo index (eventual, stale ~seconds) and DriverState (linearizable per key)', 'Stale reads → wasted candidates, not incorrect dispatch', 'Bound staleness via TTL', 'Measure CAS failure rate', 'Rider-facing "nearby cars" is approximate'],
    `<p>Availability exists in two places on purpose. The <b>geo index</b> is eventually consistent and seconds stale (pings every ~4 s, TTLs ~10 s, replicas may lag). <b>DriverState</b> is the source of truth: linearizable per driver (single leader per driver_id shard, CAS).</p>
    <p>Reasoning: stale reads from the index can only cause (a) a candidate that turns out unavailable → CAS fails → next candidate (cost: latency), or (b) a missed candidate that just became available (cost: slightly worse match). Neither violates the invariant. Bound staleness with TTLs and monitor the <b>CAS failure rate</b> as the observable cost of staleness — if it rises (hot cells, replica lag), tighten. Home-screen "nearby cars" is explicitly approximate and cached.</p>`,
    ['Claiming the whole system is strongly consistent', 'Making the index synchronous with DriverState'],
    ['What if DriverState is unavailable?', 'Could you use the index without DriverState?'],
    ['matching-dispatch', 'geospatial-indexing']);

  /* ---------------- ETA & routing ---------------- */
  Q('eta', 'Hard', 'How do you compute ETAs fast enough for 10⁴–10⁵ queries/s with live traffic?',
    ['Road graph routing with precomputation (contraction hierarchies, CRP/partitioning)', 'Customisable metrics for traffic updates', 'ML correction on top (DeepETA-style)', 'Caching and one-to-many batching', 'Latency budget'],
    `<p>Plain Dijkstra on a city graph is tens of ms — too slow. Use <b>precomputation</b>: contraction hierarchies (CH) give sub-ms point-to-point queries but traffic changes require re-customisation; partition-based approaches like Customizable Route Planning (CRP) separate topology preprocessing from a fast "customisation" step when edge weights (traffic speeds) change every few minutes. One-to-many queries (many drivers to one pickup) can be batched.</p>
    <p>Then correct the routing-engine ETA with ML: Uber publicly described <b>DeepETA</b>, a model that predicts the residual between the routing engine's ETA and actual arrival using features like time, location, and trip type. Cache cell-to-cell ETAs for quotes (few minutes TTL). Budget: ETA call p99 &lt; ~50 ms within a dispatch budget of ~150 ms, with fallback to haversine × speed factor.</p>`,
    ['Calling an external maps API per candidate', 'Ignoring traffic updates'],
    ['How do you measure ETA accuracy?', 'Which matters more: mean error or tail error?'],
    ['eta-routing-maps']);
  Q('eta', 'Staff', 'How do you measure and improve ETA accuracy, and which ETA errors matter most?',
    ['Ground truth: actual arrival times', 'Metrics: MAE, MAPE, bias, p90 error, by segment', 'Asymmetric cost: under-promise vs over-promise', 'Segment by city/time/trip length', 'Feedback loop and drift monitoring'],
    `<p>Ground truth: the actual time from offer accept to arrival (pickup ETA) and pickup to drop-off (trip ETA). Metrics: MAE and MAPE, but also <b>bias</b> (systematic under-estimation angers riders) and tail error (p90 absolute error). Segment by city, hour, trip length, airport/venues — global averages hide terrible pockets.</p>
    <p>Errors are asymmetric: underestimating pickup ETA hurts trust and cancellations; overestimating hurts conversion and upfront fares. Improve via better traffic speeds (from fleet GPS), map data fixes (turn restrictions, closures), and ML residual models; monitor drift after map updates or model releases; A/B with switchbacks when ETA affects pricing/matching decisions.</p>`,
    ['Only reporting mean error', 'No segmentation'],
    ['How does an ETA change affect surge and matching?'],
    ['eta-routing-maps', 'data-ml-platform']);
  Q('eta', 'Hard', 'The ETA service slows down 5×. How do you prevent a retry storm?',
    ['Deadlines and timeouts per layer', 'Retry at one layer + budget (~10%)', 'Backoff with jitter', 'Circuit breaker + fallback ETA', 'Adaptive concurrency limits & shedding on the server'],
    `<p>The danger is multiplicative retries: 3 layers × 3 retries = 27× load on an already slow service — a metastable state that persists after the trigger is removed. Prevent it structurally:</p>
    <ul><li><b>Deadline propagation</b>: the dispatch request has ~150 ms for ranking; callees get the remaining budget and don't start work past it.</li>
    <li><b>Retry at one layer only</b> (the matcher's ETA client), within a <b>retry budget</b> (retries ≤ 10% of requests over a window) and with jittered backoff.</li>
    <li><b>Circuit breaker</b> opens on timeout rate → <b>fallback</b> ETA (haversine × city/time speed factor), and dispatch continues "degraded".</li>
    <li><b>Server-side</b>: adaptive concurrency limits; reject fast with "overloaded, don't retry" when saturated; drop requests whose deadline passed.</li></ul>
    <p>Verify with chaos tests that inject 5× latency.</p>`,
    ['Exponential backoff alone', 'Raising timeouts'],
    ['What\'s a metastable failure?', 'How do you choose the retry budget?'],
    ['reliability-observability', 'eta-routing-maps']);
  Q('eta', 'Hard', 'Upfront pricing depends on the trip ETA and route. What if the actual trip is much longer?',
    ['Quote locks a price based on predicted route/time', 'Policy for major deviations (rider-requested stops, route changes)', 'Who absorbs ETA error', 'Recompute offline for disputes', 'Model calibration'],
    `<p>The quote locks a fare using predicted distance/time. For normal variance (traffic), the platform absorbs the ETA error — that's the point of upfront pricing, and it's why calibration (low bias) of the trip-ETA model matters financially. For material changes (destination changed, added stops, major detour), the fare is recomputed under explicit policy and shown to the rider. Driver pay may be computed differently (time + distance actuals) — the platform carries the spread risk. Monitor realised vs. quoted margin per city as a model-health metric.</p>`,
    ['Silently charging the actual meter after showing an upfront price'],
    ['How do you detect drivers taking long routes?'],
    ['surge-pricing', 'eta-routing-maps']);
  Q('eta', 'Staff', 'How do you incorporate live traffic into routing at city scale?',
    ['Fleet GPS → per-segment speeds', 'Map-matching and aggregation windows', 'Privacy/sparsity handling', 'Customisable routing metrics updated every few minutes', 'Historical priors blended with live data'],
    `<p>Every driver's map-matched GPS trail gives traversal times per road segment. A streaming job aggregates segment speeds over short windows (e.g., 5 min), blending with historical speed profiles (by hour/day) when live samples are sparse. Output: a speed table per segment, published every few minutes to the routing engine, which re-runs its cheap customisation step (CRP-style) without full re-preprocessing. Handle outliers (driver stopped for pickup), sparsity at night, and incidents (sudden drops). Closures/turn restrictions come from map data pipelines.</p>`,
    ['Rebuilding contraction hierarchies from scratch each time'],
    ['How quickly must an accident show up in ETAs?'],
    ['eta-routing-maps', 'data-ml-platform']);

  /* ---------------- Real-time ---------------- */
  Q('rt', 'Hard', 'Design delivery of offers to drivers with p99 < 1 s, including when the app is backgrounded.',
    ['Persistent connection gateway + registry', 'ACK + retry for offers; seq numbers', 'Fallback to APNs/FCM', 'Push is a hint, state is pulled', 'Priority over location traffic'],
    `<p>Driver app keeps a persistent connection (WebSocket / gRPC stream) to a gateway node; a registry maps driver_id → node. Dispatch → push service → registry → gateway → socket. Offers are high priority in the per-connection queue (ahead of location frames), carry a sequence number, and require a client ACK; no ACK within ~1–2 s → resend once, then fall back to APNs/FCM with a "wake and sync" payload. On reconnect or seq gap the app calls a sync API to fetch current state (outstanding offer, trip). Measure end-to-end offer latency (sent → ACK) p99 and delivery rate per platform/app version.</p>`,
    ['Relying solely on mobile push notifications', 'Assuming delivery without ACKs'],
    ['What if the registry is stale?', 'How do you deploy gateways without dropping offers?'],
    ['realtime-communication']);
  Q('rt', 'Hard', 'A gateway deploy triggers a reconnect storm. Explain the mechanics and the fixes.',
    ['Synchronised reconnects; TLS handshake CPU; auth load', 'Drain + reconnect hints with jitter', 'Client full-jitter backoff', 'Admission control + priorities', 'Resume tokens / TLS session resumption'],
    `<p>Restarting nodes drops all their sockets at once; clients reconnect immediately → handshake CPU spikes (TLS), the auth service gets hammered, the registry churns, and healthy nodes slow down → more disconnects. Fixes: <b>drain</b> nodes (stop accepting, send "reconnect in random(0…N) s" control frames), roll small batches, <b>client exponential backoff with full jitter</b>, <b>admission control</b> on handshakes per node with retry-after, prioritise on-trip and available drivers, and make reconnect cheap with TLS session resumption and short-lived resume tokens (skip full auth).</p>`,
    ['Fixed retry intervals', 'Rolling 20% of the fleet at once'],
    ['How do you size handshake capacity?'],
    ['realtime-communication', 'reliability-observability']);
  Q('rt', 'Staff', 'How do you route a server-side message to the right socket among 100+ gateway nodes?',
    ['Registry (user → node) vs. deterministic hashing', 'TTL/heartbeats for liveness', 'Handling stale entries', 'Pub/sub alternative and its costs', 'Multi-region routing'],
    `<p>Option 1 — <b>registry</b>: on connect, gateway writes user_id → (node, conn_id, epoch) to a sharded in-memory KV with TTL refreshed by heartbeats. Senders look up and forward via RPC. Stale entries (node died) are detected by failed forwards → delete + fallback push. Flexible, any node can hold any user.</p>
    <p>Option 2 — <b>deterministic</b>: hash(user_id) → node via consistent hashing; no lookup, but the LB must route the user's connection to that node (hard with mobile reconnects and rebalancing). Option 3 — <b>pub/sub</b> (every gateway subscribes to channels for its users): simple but fan-out of every message to a broker; fine at moderate scale. I'd pick the registry, with region-local registries and city homing so cross-region lookups are rare.</p>`,
    ['Broadcasting every message to all gateways'],
    ['What consistency does the registry need?'],
    ['realtime-communication']);
  Q('rt', 'Hard', 'How do you stream the driver\'s live location to the rider during a trip efficiently and securely?',
    ['Kafka → tracking service with active-trip mapping', 'Throttle + coalesce, client interpolation', 'Authorisation tied to trip state', 'Not via the trip DB', 'Privacy after trip ends'],
    `<p>Location service publishes pings to Kafka. A tracking service consumes them, keeps <code>driver_id → rider_id</code> for active trips (built from trip events), and forwards to the rider's connection, coalescing to ~1 update/s and dropping stale frames; the rider app interpolates along the route. Authorisation: forwarding only while the trip is in DRIVER_ASSIGNED/ARRIVED/ON_TRIP; stops immediately on completion/cancel. Share-my-trip links use scoped, expiring tokens. Never fan out through the trip DB.</p>`,
    ['Polling the trip service every second from millions of riders'],
    ['How do you handle the rider being offline briefly?'],
    ['realtime-communication', 'trip-lifecycle']);
  Q('rt', 'Staff', 'WebSockets vs. gRPC streams vs. MQTT vs. long-polling for mobile — choose and justify.',
    ['Battery, NAT keepalive, mobile network changes', 'Bidirectional needs', 'Ecosystem/tooling, proxies', 'Fallbacks', 'Connection migration (QUIC)'],
    `<p>All can work; the constraints are mobile: battery, flaky networks, NAT timeouts, proxies. <b>MQTT</b> is lightweight with QoS levels, designed for constrained devices. <b>WebSockets</b> are universal and proxy-friendly. <b>gRPC bidirectional streams</b> over HTTP/2 give typed schemas, multiplexing and good server tooling (Uber described moving its push platform to gRPC streaming). <b>Long-polling</b> is the fallback where persistent connections fail. I'd use gRPC/HTTP2 streams (or WebSocket where needed) with a long-poll fallback, heartbeats tuned to carrier NAT timeouts (~25–30 s+), and consider QUIC/HTTP3 for connection migration across Wi-Fi/cell changes.</p>`,
    ['Choosing by popularity without mobile constraints'],
    ['How often do you heartbeat and why?'],
    ['realtime-communication']);


  /* ---------------- Data & storage ---------------- */
  Q('data', 'Staff', 'Pick the sharding key for the trip store and defend it against the access patterns.',
    ['List access patterns first (by trip_id, rider history, driver history, city ops)', 'trip_id (with embedded shard) as primary', 'Secondary indexes as separately sharded tables', 'Avoid city as key (hot shard)', 'Logical shards ≫ physical'],
    `<p>Access patterns: by trip_id (state transitions, ~90%+ of writes/reads), by rider (history, "my trips"), by driver (earnings), by city/time (ops, analytics → lake, not OLTP). Shard by <b>trip_id</b> — uniform, every transition single-shard. Riders' history is a separate index table sharded by rider_id (rider_id, created_at → trip_id), maintained asynchronously from the trip change stream (or transactionally via the outbox) — slightly stale, which is acceptable for history pages; read-your-writes for "my current trip" comes from the trip_id the client holds.</p>
    <p>Use many <b>logical shards</b> (e.g., 4096, like Uber's Schemaless) mapped to fewer physical hosts so rebalancing moves whole logical shards. City as key creates hot shards (NYC on New Year's Eve) and couples capacity to geography.</p>`,
    ['Sharding by city', 'Hash(trip_id) mod N with physical N'],
    ['How do you reshard?', 'How do you query "all active trips in a city"?'],
    ['database-scaling', 'api-data-model']);
  Q('data', 'Senior Staff', 'How do you migrate the trip store from Postgres to a sharded store with zero downtime?',
    ['Phased plan: dual-write → backfill → verify → shadow reads → cutover → cleanup', 'Source of truth at every phase', 'Idempotent backfill with versioning (conflict rules)', 'Per-city/percent ramp with instant rollback', 'Stop condition & org plan'],
    `<ol><li><b>Abstraction</b>: route all trip access through a data-access layer (no service reads the tables directly). Usually the longest step organisationally.</li>
    <li><b>Dual-write</b>: Postgres remains source of truth; writes also go to the new store (async via CDC/outbox to avoid coupling latency and partial failures). Each row carries a version.</li>
    <li><b>Backfill</b> historical trips in batches, idempotent, with "newer version wins" so it never clobbers live dual-writes.</li>
    <li><b>Verify</b>: continuous diff job comparing samples/all rows; fix bugs until mismatches ≈ 0.</li>
    <li><b>Shadow reads</b>: read both, serve Postgres, log diffs and latency.</li>
    <li><b>Cutover</b>: flip reads, then source of truth, per city or % of trip_ids, with a flag for instant rollback (keep reverse replication to Postgres for a period).</li>
    <li><b>Cleanup</b>: stop dual-write, decommission after a bake period.</li></ol>
    <p>Staff points: never have ambiguous ownership of a row; plan for schema differences; budget months; define success metrics and an explicit rollback point at each phase.</p>`,
    ['Big-bang cutover over a weekend', 'Synchronous dual-write to two DBs as "atomic"'],
    ['What if dual-writes diverge?', 'How do you handle in-flight trips at cutover?'],
    ['database-scaling', 'uber-architecture-evolution']);
  Q('data', 'Hard', 'A single trip shard is hot. Diagnose and fix without downtime.',
    ['Is it key skew, a hot key, or a noisy query?', 'Per-shard and per-key metrics', 'Split/move logical shards', 'Fix the access pattern (cache, batching)', 'Admission control per tenant'],
    `<p>First classify: (a) <b>many keys</b> on one shard (bad placement — logical shards unevenly mapped) → move logical shards to other hosts; (b) <b>one hot key</b> (e.g., a corporate account row, a city-level counter) → split the key, shard counters, cache reads; (c) <b>expensive query</b> (an ops dashboard scanning by city, a batch job) → move to replicas/lake, add index, rate limit. Tools: per-shard QPS/CPU, top-keys sampling, slow query log. Rebalancing: copy logical shard → catch up via log → brief write pause/fence → flip mapping.</p>`,
    ['Adding replicas to fix a write hotspot'],
    ['How do you prevent recurrence?'],
    ['database-scaling']);
  Q('data', 'Hard', 'Where does each data type live (driver state, live locations, trips, payments, analytics), and why?',
    ['Match store to access pattern & consistency', 'In-memory sharded for live location', 'Strongly consistent per-key KV for driver state', 'Sharded OLTP for trips, ledger for money', 'Kafka → lake (Hudi-style) for analytics'],
    `<table><tr><th>Data</th><th>Store</th><th>Why</th></tr>
    <tr><td>Live locations</td><td>In-memory geo index, sharded by cell; Kafka for history</td><td>250K writes/s, soft state, TTL</td></tr>
    <tr><td>Driver state</td><td>Strongly consistent KV sharded by driver_id (CAS)</td><td>Dispatch invariant</td></tr>
    <tr><td>Trips</td><td>Sharded OLTP / document store (e.g., Docstore-like) by trip_id</td><td>Per-key transactions, history</td></tr>
    <tr><td>Payments</td><td>Double-entry ledger, append-only, strongly consistent</td><td>Auditability, exactly-once effects</td></tr>
    <tr><td>Analytics</td><td>Kafka → data lake with incremental upserts (Uber built Apache Hudi)</td><td>Cheap, scalable, late data</td></tr></table>`,
    ['One database for everything', 'Analytics queries on OLTP'],
    ['What do you do about cross-store consistency?'],
    ['database-scaling', 'data-ml-platform']);
  Q('data', 'Staff', 'Rider writes a rating then refreshes and it\'s gone. Explain and fix read-your-writes under replication.',
    ['Async replica lag', 'Options: read from primary for N seconds after write; session tokens (LSN); sticky routing', 'Cost trade-offs', 'Monitoring lag'],
    `<p>The write went to the primary; the refresh read from a lagging async replica. Fixes: (1) after a write, route that user's reads to the primary for a short window (cookie/token with timestamp); (2) return the write's log position (LSN/version) to the client and only serve reads from a replica that has applied ≥ that position, else primary; (3) optimistic UI. Option 2 is precise and scales; option 1 is simplest. Monitor replica lag p99 and alert when it exceeds the window you assumed.</p>`,
    ['"Make replication synchronous everywhere"'],
    ['How does this work across regions?'],
    ['database-scaling']);

  /* ---------------- Consistency & correctness ---------------- */
  Q('cons', 'Staff', 'How does clock skew affect trip timing and fares, and how do you handle it?',
    ['Device clocks are untrusted', 'Server-assigned timestamps for state transitions', 'Monotonic sequence numbers for ordering pings', 'Fare uses server-side durations + map-matched distance', 'Cross-server skew: NTP bounds, avoid wall-clock ordering'],
    `<p>Phones can be minutes off (manual setting, NTP resync, malicious). If you use device timestamps for trip start/end, fares are wrong or gameable; if you use them to order pings ("drop older than last"), a backward clock jump makes every new ping look stale → driver disappears from the index.</p>
    <p>Handling: state transitions (accept, start, end) are timestamped by the server that commits them. Pings carry a <b>per-session monotonic sequence number</b> for ordering, plus the device timestamp (kept for analysis, sanity-checked against server receive time with a bound). Fare time = server end − server start (or sum of server-observed segments); distance from map-matched trail. Across servers, NTP keeps skew in ms, but don't rely on wall-clock ordering between machines — use versions/sequence numbers; for offline (tunnel) segments, reconstruct using device monotonic clock deltas.</p>`,
    ['Using device timestamps for fare', 'Last-write-wins on wall clock across machines'],
    ['What about offline trips where the phone queued events?'],
    ['trip-lifecycle', 'location-ingestion']);
  Q('cons', 'Hard', 'Rider cancels at the same moment the driver accepts. What happens?',
    ['Trip state machine with versioned CAS', 'Exactly one wins; the other gets a deterministic response', 'Policy (fees) based on committed order', 'Idempotency', 'Notify both'],
    `<p>Both operations are transitions on the same trip row: <code>DISPATCHING → ACCEPTED</code> and <code>DISPATCHING → CANCELLED</code>, each a CAS on (state, version). The trip shard serialises them; exactly one commits. If cancel wins, the accept CAS fails → driver gets "rider cancelled", driver state CAS back to AVAILABLE. If accept wins, cancel is evaluated as "cancel after accept" — fee policy uses committed server timestamps (often a grace period so a near-simultaneous race isn't charged). Both clients get events; retries are idempotent by request id.</p>`,
    ['Two separate tables updated without a transaction'],
    ['What if the trip and driver state live on different shards?'],
    ['trip-lifecycle']);
  Q('cons', 'Staff', 'Trip state and driver state are on different shards. How do you keep them consistent on accept?',
    ['No 2PC on hot path', 'Driver CAS first (reservation), then trip transition', 'Outbox events to propagate', 'Compensation on failure', 'Reconciler for orphans'],
    `<p>Ordering: (1) driver reservation CAS (AVAILABLE → OFFERED) at offer time; (2) on accept, driver CAS (OFFERED[offer_id] → ON_TRIP[trip_id]); (3) trip CAS (DISPATCHING → ACCEPTED, driver_id) with an outbox event in the same local transaction. If (3) fails because the rider cancelled, compensate: driver CAS back to AVAILABLE. If the process dies between steps, a <b>reconciler</b> sweeps drivers in ON_TRIP whose trip isn't ACCEPTED/active (and vice versa) and repairs using the trip as source of truth. Each step is idempotent so retries are safe. Saga, not 2PC: 2PC across hot shards adds latency and blocking on coordinator failure.</p>`,
    ['Assuming a distributed transaction is free', 'No reconciler'],
    ['How do you test the reconciler?'],
    ['trip-lifecycle', 'matching-dispatch']);
  Q('cons', 'Hard', 'Explain the transactional outbox and why "write DB then publish to Kafka" is broken.',
    ['Dual-write problem', 'Outbox row in the same transaction', 'Relay/CDC publishes, at-least-once', 'Consumers idempotent', 'Ordering per aggregate'],
    `<p>Writing the DB then publishing can crash between the two: DB updated, event lost (or published but DB rolled back if reversed). Outbox: in the same local transaction as the state change, insert an event row into an outbox table. A relay (polling or CDC from the DB log, e.g., Debezium) publishes outbox rows to Kafka and marks/advances. Delivery is at-least-once, so consumers dedupe by event_id; ordering per trip is preserved by keying Kafka on trip_id. This gives atomic "state + event" without 2PC.</p>`,
    ['Kafka transactions solving DB+Kafka atomicity'],
    ['How do you keep the outbox table small?'],
    ['trip-lifecycle', 'caching-and-queues']);
  Q('cons', 'Staff', 'What does "exactly-once" mean in your system, and where do you actually need it?',
    ['Exactly-once delivery impossible in general; effectively-once processing', 'Idempotency keys + dedupe stores', 'Where needed: charges, payouts, trip transitions, offers', 'Where not: location pings, analytics counts (approximate ok)', 'Kafka EOS scope limits'],
    `<p>Over unreliable networks you get at-least-once or at-most-once delivery; "exactly-once" means <b>effects</b> happen once, via idempotent operations and deduplication. Needed: charging a card, paying a driver, trip state transitions, sending an offer to a specific driver. Achieved with idempotency keys stored with outcomes (PSP idempotency keys, ledger entry uniqueness constraints), CAS transitions, and consumer dedupe tables. Not needed: location pings (latest wins), surge counts (approximate is fine), analytics (dedupe in batch). Kafka's exactly-once semantics cover Kafka-to-Kafka read-process-write; side effects to external systems still need idempotency.</p>`,
    ['"Kafka gives us exactly-once end to end"'],
    ['How long do you keep idempotency keys?'],
    ['payments-ledger', 'caching-and-queues']);

  /* ---------------- Payments ---------------- */
  Q('pay', 'Staff', 'Design charging at trip end so a rider is never double-charged, even with PSP timeouts.',
    ['Idempotency key derived from (trip_id, attempt-purpose), stable across retries', 'Payment state machine with intent recorded before calling PSP', 'Timeout = unknown → query/retry with same key', 'Ledger double-entry', 'Reconciliation with PSP settlement files'],
    `<p>Flow: trip COMPLETED → outbox event → payment service creates a <code>PaymentIntent(trip_id, amount, key = hash(trip_id, "fare_capture"))</code> in state PENDING <b>before</b> calling the PSP. Call PSP with that idempotency key. On success → CAPTURED + ledger entries (rider debit, platform/driver credits) in one transaction. On timeout the outcome is <b>unknown</b>: never generate a new key; retry with the same key (PSP returns the original result) or query by key. Daily reconciliation compares ledger vs. PSP settlement reports; mismatches raise alerts and auto-refund duplicates. Pre-authorise at request time to reduce declines at the end.</p>`,
    ['New idempotency key per retry', 'Treating timeout as failure and charging again'],
    ['What if the PSP itself has a bug and double-charges?', 'How do you handle partial refunds?'],
    ['payments-ledger']);
  Q('pay', 'Hard', 'Why a double-entry ledger instead of a balance column?',
    ['Immutability and audit', 'Invariant: debits = credits', 'Balances derived (and cached)', 'Corrections as new entries', 'Concurrency: append vs update'],
    `<p>A balance column loses history and makes concurrent updates (lost updates) and audits painful. A double-entry ledger records every movement as balanced entries (sum of debits = sum of credits per transaction) in an append-only log. Balances are derived (materialised with versioning for speed). Mistakes are fixed with reversing entries, never edits — critical for finance, regulators and disputes. Appends also scale well and can be partitioned by account.</p>`,
    ['Updating balances in place without history'],
    ['How do you compute a driver\'s weekly payout efficiently?'],
    ['payments-ledger']);
  Q('pay', 'Hard', 'The payment provider returns timeouts for 20% of calls. What do you do in the next 10 minutes and the next month?',
    ['Immediate: don\'t block trips; queue charges; circuit-break; failover PSP if multi-PSP', 'Keep idempotency', 'Risk policy: let trips complete, charge later', 'Long-term: multi-PSP routing, health scoring', 'Reconciliation'],
    `<p><b>Now</b>: payment is off the trip critical path — trips continue; charges queue in the payment service. Circuit breaker on the PSP to avoid retry storms; retries with the same idempotency key and backoff. If a secondary PSP exists, route new authorisations there (can't move existing auth holds). Risk team may tighten rules for new/untrusted riders (pre-auth required). Communicate status.</p>
    <p><b>Month</b>: multi-PSP routing with health/cost scoring per region and card network, regular failover drills, alerting on PSP latency/success by BIN/region, reconciliation dashboards, and capacity for a backlog drain (rate-limited so you don't trip PSP limits).</p>`,
    ['Blocking trip completion on payment', 'Retrying aggressively'],
    ['How do you avoid charging stale cards after a long backlog?'],
    ['payments-ledger', 'reliability-observability']);
  Q('pay', 'Staff', 'How do you model a trip payment as a saga (authorise, capture, tip, refund, payout)?',
    ['Steps with compensations', 'Orchestrator (Cadence/Temporal-style workflow) vs choreography', 'Durable timers (capture after N minutes, tip window)', 'Idempotent steps', 'Visibility for support'],
    `<p>Steps: pre-authorise at request (hold) → capture actual fare at completion (or adjust) → optional tip within a window → payout to driver in a batch → refunds as compensations. Use a workflow engine (Uber open-sourced <b>Cadence</b>; Temporal is its fork) so each trip's payment is a durable workflow: timers ("release hold if not captured in 7 days", "close tip window at 72 h") survive restarts, retries are configured per activity, every activity is idempotent, and support can inspect state. Choreography (events between services) works but makes end-to-end state harder to observe.</p>`,
    ['Cron jobs scanning tables for timeouts'],
    ['How do you version workflows when the code changes?'],
    ['payments-ledger', 'trip-lifecycle']);
  Q('pay', 'Hard', 'How do you split a fare among rider, driver, platform, taxes and promotions without rounding drift?',
    ['Integer minor units, currency-specific', 'Deterministic allocation of remainders', 'Ledger transaction balances exactly', 'Tax rules per jurisdiction', 'Audit trail'],
    `<p>Store money in integer minor units (and handle currencies with 0 or 3 decimals). Compute components with exact rational or decimal arithmetic, then allocate rounding remainders deterministically (e.g., largest-remainder method) so the sum equals the charged total exactly. Each split is a single balanced ledger transaction. Taxes/fees come from versioned rule tables per jurisdiction, recorded with the version used.</p>`,
    ['Floating point for money'],
    ['How do you handle currency conversion for cross-border trips?'],
    ['payments-ledger']);

  /* ---------------- Scaling & capacity ---------------- */
  Q('scale', 'Staff', 'Walk the system from 1 req/s to 1M req/s: what breaks at each order of magnitude?',
    ['10: single box fine; 100: app tier separate, LB', '1K: DB connections, read replicas, caching', '10K: DB primary writes → sharding; queues', '100K: hot keys, Kafka partitions, cell architecture', '1M: multi-region, cost, org scale'],
    `<ul><li><b>1–10/s</b>: one app + one DB. Biggest risk is being a SPOF; add backups and a second instance.</li>
    <li><b>~100/s</b>: separate stateless app tier behind an LB; DB on its own host; health checks.</li>
    <li><b>~1K/s</b>: DB connection limits (use pooling/PgBouncer), read replicas for reads, caching hot reads; async work via queues.</li>
    <li><b>~10K/s</b>: primary write throughput and storage → shard by key; location writes moved to in-memory + stream; per-service DBs.</li>
    <li><b>~100K/s</b>: hot keys/cells, Kafka partition counts and consumer parallelism, LB/connection limits, deploy and config blast radius → cells, per-city isolation.</li>
    <li><b>~1M/s</b>: multi-region active-active, global traffic steering, cost as a first-class constraint, org structure (domain teams, platform teams).</li></ul>
    <p>The meta-point: each step is driven by a measured bottleneck, not fashion.</p>`,
    ['Microservices at 10 req/s', 'Sharding before indexes and replicas'],
    ['Which step is hardest to undo?'],
    ['scaling-journey', 'application-scaling']);
  Q('scale', 'Hard', 'How would you handle a city with 10× growth in 3 months?',
    ['Forecast and capacity model per city', 'Find per-city bottlenecks: geo shards, matcher partitions, Kafka partitions, DB shards', 'Isolation: move city to its own cell', 'Ops: load tests at 12×, game days', 'Business: supply growth, pricing'],
    `<p>Treat it as a capacity project: model peak load for that city (requests, pings, connections) at 10× with headroom, then check every city-scoped component: geo index shards (split cells), matcher partitions (split by area; batching cost grows superlinearly with batch size), Kafka partitions keyed by city/area, surge job parallelism, regional DB shards and push gateways. City-specific hot spots (airport, downtown) need splitting earlier. Consider isolating the city in its own cell so growth doesn't destabilise neighbours. Validate with load tests at ~12× using replayed traffic shaped like the city, plus failover drills at the new size. And talk to the business: supply incentives, marketplace health, local regulations.</p>`,
    ['"Autoscaling handles it"'],
    ['What\'s the first thing that breaks?'],
    ['scaling-journey', 'geospatial-indexing']);
  Q('scale', 'Hard', 'How many Kafka partitions for the location topic, and what\'s the keying?',
    ['Throughput per partition (assumption ~5–10 MB/s)', 'Consumer parallelism', 'Key by driver_id for order + even spread', 'Over-provision because repartitioning changes key→partition', 'Rebalance costs'],
    `<p>250K msgs/s × ~200 B ≈ 50 MB/s. A partition comfortably handles a few MB/s to tens of MB/s, so throughput needs only ~10–20, but <b>consumer parallelism</b> dominates: the busiest consumer (e.g., tracking or surge with per-message work) may need 100+ parallel workers. Pick ~128–256 partitions per region, keyed by <b>driver_id</b> for per-driver order and even spread. Over-provision upfront because adding partitions changes key → partition mapping (ordering break) and stateful consumers must rebalance. Use cooperative rebalancing and static membership to avoid stop-the-world rebalances.</p>`,
    ['Keying by city', 'Thousands of partitions "just in case" (metadata, failover cost)'],
    ['How do you scale consumers beyond partitions?'],
    ['caching-and-queues', 'location-ingestion']);
  Q('scale', 'Hard', 'Cache stampede on a hot key (e.g., surge multipliers for downtown). Prevent it.',
    ['Request coalescing (single-flight)', 'Stale-while-revalidate', 'TTL jitter', 'Push-based refresh for small hot datasets', 'Local in-process cache'],
    `<p>When a hot key expires, thousands of concurrent misses hit the backend. Fixes: <b>single-flight</b> (one fetch per key per node, others wait), <b>stale-while-revalidate</b> (serve the stale value while one request refreshes), TTL jitter, and for small hot datasets like surge multipliers per cell, <b>push</b> the whole table to every quote node every ~30–60 s (in-process cache) so there's no miss path at all.</p>`,
    ['Just raising TTL'],
    ['What staleness is acceptable for surge?'],
    ['caching-and-queues', 'surge-pricing']);
  Q('scale', 'Staff', 'What\'s a cell-based architecture and when would you adopt it for ride-hailing?',
    ['Cell = full stack slice serving a subset of users/cities', 'Blast radius containment', 'Routing layer and cell assignment', 'Cross-cell operations', 'Costs: duplication, ops'],
    `<p>A cell is a complete, independent copy of the serving stack (services + data) handling a subset of traffic — e.g., a set of cities. A thin routing layer maps city → cell. Benefits: a bad deploy, a poison message, or overload affects one cell; capacity scales by adding cells; testing at cell size bounds the scale any component must handle. Ride-hailing fits because most interactions are local to a city. Costs: per-cell overhead, cross-cell features (global account, a trip crossing cell borders like airport-to-other-city), cell migration tooling. Adopt when blast radius and per-component scaling limits start to hurt — typically ~10⁵ req/s and many teams.</p>`,
    ['Cells with shared databases (not isolated)'],
    ['How do you move a city between cells?'],
    ['application-scaling', 'multi-region-failover']);

  /* ---------------- Multi-region ---------------- */
  Q('region', 'Senior Staff', 'Design the system so a full region loss loses zero in-flight trips.',
    ['Define "lose": trip state + rider/driver experience', 'Home region per city/trip; cross-region replication of trip state', 'Synchronous vs async trade-off (RPO)', 'Client-side state backup (driver phone)', 'Failover runbook: route, rebuild soft state, reconcile'],
    `<p>Zero loss means RPO ≈ 0 for trip state. Options: (1) <b>synchronous cross-region replication</b> for trip transitions (consensus across regions, e.g., quorum over 3 regions) — adds tens of ms per write, acceptable at ~10³ transitions/s; (2) async replication + a second copy elsewhere. Uber described (2): the <b>driver app holds an encrypted copy of the trip state</b> and, after failover, the new region reconstructs trips from phones.</p>
    <p>My design: each city has a home region; trip writes replicate asynchronously to a paired region plus the trip snapshot is pushed to the driver app after each transition. On region loss: GSLB shifts traffic; backup region promotes; soft state (geo index, connections) rebuilds within ~1–2 ping intervals; trips missing in the replica are rehydrated from driver phones; fare from server-side records if present else phone-uploaded trail. Reconcile after the old region returns (it must not resume writing — fenced by epoch). Requires (N−1)/N headroom and regular drills.</p>`,
    ['Active-active writes on the same trip in two regions', '"Just sync replicate everything" without latency cost'],
    ['How do you prevent split brain?', 'What about payments?'],
    ['multi-region-failover']);
  Q('region', 'Staff', 'What\'s your strategy for testing failover without hurting riders?',
    ['Progressive: game days in staging → shadow → partial prod drain', 'Start with one low-traffic city', 'Abort criteria and guardrails', 'Capacity verification before draining', 'Regular cadence; automation'],
    `<p>Untested failover doesn't work. Progression: (1) component chaos in staging, (2) <b>production drains</b> of a small low-traffic city at low-traffic hours with explicit guardrail metrics (request success, time-to-match, trip completion) and an abort button, (3) ramp to larger cities and peak, (4) full region drain on a regular cadence (quarterly/monthly). Pre-checks: target region headroom, replication lag, config parity. Automate the runbook so the drill exercises the same code as a real failover. Measure RTO and data loss each time; track action items.</p>`,
    ['Only tabletop exercises', 'First real test is the real outage'],
    ['How do you test the "region comes back" path?'],
    ['multi-region-failover', 'reliability-observability']);
  Q('region', 'Senior Staff', 'How do you prevent split brain when the network between regions partitions but both are alive?',
    ['Need an external arbiter/quorum (3rd region/witness)', 'Leases with fencing epochs', 'Isolated region must stop accepting writes for keys it doesn\'t own', 'Clients stick to authoritative region', 'Accept unavailability for minority'],
    `<p>With two regions you can't distinguish "peer dead" from "link down". Use a quorum service across ≥ 3 regions (or a witness) holding ownership leases per city/shard with epochs. A region may write for a city only with a valid lease; on partition, the side that can't renew stops writing (minority unavailable — CAP's choice for trip state). Writes carry epochs so storage rejects stale owners. Location/soft state can stay available on both sides because it's not authoritative. Clients are routed by GSLB to the lease holder.</p>`,
    ['Timeout-based automatic promotion on both sides'],
    ['What\'s the lease duration trade-off?'],
    ['multi-region-failover']);
  Q('region', 'Hard', 'A regulator requires that a country\'s data stays in-country. How does the architecture change?',
    ['Data classification: PII, trips, location, payments', 'In-country region/cell; residency-aware routing', 'Global services need regionalisation or pseudonymisation', 'Failover target must also be in-country (or degrade)', 'Analytics: aggregated/anonymised exports only'],
    `<p>Classify data: which categories are in scope (PII, trip history, location traces, payment data). Deploy an in-country cell (cloud region or colo) as the home for that country's users; residency-aware routing at the edge by account country. Global services (identity, payments, ML features) need in-country instances or must only receive pseudonymised data. DR: the failover target must also be in-country (a second zone/provider), or accept reduced availability. Analytics exports only aggregated/anonymised data. Org: a compliance review gate, data lineage tooling to prove where data flows.</p>`,
    ['Encrypting and storing anyway in the main region'],
    ['How do you handle a tourist from that country riding abroad?'],
    ['multi-region-failover', 'data-ml-platform']);
  Q('region', 'Hard', 'How much capacity headroom does active-active across N regions need?',
    ['(N−1)/N rule: each region can run at most (N−1)/N of capacity', 'N=2 → 50%, N=3 → 67%, N=4 → 75%', 'Soft-state rebuild + reconnect surges add extra', 'Cost vs. failover speed (warm vs. cold)', 'Autoscaling lag'],
    `<p>To absorb one region's loss, the remaining N−1 must carry total load, so each region's steady-state utilisation ≤ (N−1)/N of capacity (before other safety margins): 2 regions → 50%, 3 → 67%, 4 → 75%. Add margin for failover surges (reconnects, soft-state rebuild, queued retries) of 10–20%. Autoscaling usually can't react in time for the first minutes, so headroom must be pre-provisioned (or degrade non-critical features to free capacity).</p>`,
    ['Assuming autoscaling covers region loss'],
    ['How do you cut this cost?'],
    ['multi-region-failover', 'requirements-estimation']);


  /* ---------------- Reliability ---------------- */
  Q('rel', 'Staff', 'Design load shedding for ride-hailing. What gets dropped first when you\'re at 150% capacity?',
    ['Criticality tiers', 'Shed at the edge, early, cheaply', 'Protect in-flight trips > new requests > browsing > analytics', 'Signals: queue time, concurrency, CPU', 'Degraded modes rather than errors'],
    `<p>Define tiers and tag every request (header propagated end to end):</p>
    <ol><li><b>Tier 0</b>: in-trip operations (state transitions, driver location for active trips, safety features, offers to drivers).</li>
    <li><b>Tier 1</b>: ride requests and dispatch.</li>
    <li><b>Tier 2</b>: quotes/home-screen nearby cars (serve cached/approximate).</li>
    <li><b>Tier 3</b>: history, receipts, promos, recommendations.</li>
    <li><b>Tier 4</b>: analytics, batch, non-critical background jobs.</li></ol>
    <p>Shed from the bottom at the edge (gateway) and at each service using local signals (queueing delay — CoDel-style — or concurrency limits) rather than global coordination. Prefer degrading (cached quotes, fallback ETA, coarser surge) to failing. Rejections are "don't retry" or carry retry-after to avoid storms.</p>`,
    ['Random shedding', 'Shedding only at the backend after work is done'],
    ['How do you prevent a tier-3 dependency from taking down tier 0?'],
    ['reliability-observability']);
  Q('rel', 'Senior Staff', 'What is a metastable failure? Give a ride-hailing example and how you escape it.',
    ['Trigger + sustaining loop', 'Example: retries/reconnects/cold caches', 'Persists after trigger removed', 'Escape: drop load decisively, then ramp', 'Prevent: retry budgets, shedding, warm caches'],
    `<p>A metastable failure is when a temporary trigger (latency spike, deploy, cache flush) pushes the system into a bad state that sustains itself via a feedback loop even after the trigger is gone. Example: ETA slows → callers time out and retry → ETA load 5–10× → more timeouts → rollback of the bad deploy doesn't help because the retry load alone exceeds capacity. Another: cache cluster restart → cold misses overload DB → DB slow → cache fill never completes.</p>
    <p>Escape: cut load decisively (shed at the edge, disable retries, open breakers), let queues drain, then ramp traffic gradually. Prevent: retry budgets, deadlines, server-side admission control, cache warming, and load tests that push past capacity and back to verify recovery.</p>`,
    ['"Add more servers" as the only answer'],
    ['How would you detect metastability in metrics?'],
    ['reliability-observability']);
  Q('rel', 'Hard', 'Matching depends on 8 services. How do you keep dispatch available when one of them is down?',
    ['Classify dependencies: hard vs soft', 'Fallbacks for soft deps (ETA, ML scoring, fraud)', 'Timeouts and bulkheads', 'Static stability: keep last-known config', 'Test with dependency chaos'],
    `<p>Hard dependencies for dispatch: DriverState (CAS) and the request log. Soft: ETA (fallback to haversine speeds), ML acceptance model (fallback to simple ranking), fraud score (allow with post-check), surge (last-known value), profile/preferences (defaults). Each soft call has a deadline, a bulkhead (separate pool), a breaker, and a fallback. <b>Static stability</b>: when the config or placement service is down, keep running on the last-known version. Availability math: with 8 hard deps at 99.9% each, you get ~99.2% — so minimise hard deps. Prove it with chaos experiments per dependency.</p>`,
    ['Treating every dependency as hard'],
    ['How do you know a fallback still works if it never runs?'],
    ['reliability-observability', 'matching-dispatch']);
  Q('rel', 'Hard', 'Retries: where, how many, and how do you avoid amplification?',
    ['Retry only idempotent ops', 'One layer retries', 'Budget, jittered backoff', 'Hedging only for idempotent reads, with care', 'Deadline awareness'],
    `<p>Retry only idempotent operations (or ones with idempotency keys). Pick one layer (usually the closest caller to the failure) to retry; others fail fast. Cap with a retry budget (e.g., ≤ 10% extra requests per client), exponential backoff with full jitter, and never retry past the request deadline. Hedged requests (send a second after p95 latency) cut tail latency for idempotent reads but add load — use with a budget and cancel the loser. Server returns explicit "overloaded – do not retry" to stop cascades.</p>`,
    ['Retries at every layer', 'Retrying non-idempotent POSTs'],
    ['How do gRPC retry policies/budgets help?'],
    ['reliability-observability']);
  Q('rel', 'Staff', 'A bad config push breaks dispatch in all cities in 2 minutes. What should have prevented it?',
    ['Config is code: review, validation, tests', 'Staged rollout by cell/city with bake times', 'Automatic rollback on guardrail metrics', 'Static stability on config service failure', 'Blast radius as design goal'],
    `<p>Configs cause a large fraction of major outages because they bypass the deploy pipeline. Treat config like code: schema validation, unit tests, review, canary. Roll out progressively: one cell/city → region → global, with bake times and automated health checks (time-to-match, error rates) that auto-rollback. Separate kill switches from tuning configs. Ensure clients keep last-known-good config if the config service fails or serves invalid data. Postmortem focus: the system allowed a global change in 2 minutes — that's the bug.</p>`,
    ['Blaming the engineer'],
    ['How do you roll out an urgent fix fast but safely?'],
    ['reliability-observability', 'multi-region-failover']);

  /* ---------------- Observability ---------------- */
  Q('obs', 'Staff', 'What are your top-level SLOs for ride-hailing, and how do you alert on them?',
    ['User-centric SLIs: request success, time-to-match, ETA accuracy, trip completion, payment success', 'Per city/segment', 'Error budgets', 'Multi-window burn-rate alerts', 'Business metrics as health signals'],
    `<p>SLIs from the user's perspective: (1) ride request success rate (request accepted by system), (2) <b>time-to-match</b> p50/p95 per city, (3) offer delivery latency, (4) trip completion without system-caused cancellation, (5) payment success, (6) app API availability/latency. Targets e.g., 99.95% request success. Alert with <b>multi-window burn rates</b> (e.g., fast burn: 2% of monthly budget in 1 h; slow burn: 5% in 6 h) to avoid noisy threshold alerts. Also watch business metrics — completed trips/min vs. forecast is often the most sensitive outage detector ("trips dropped 30% in São Paulo").</p>`,
    ['CPU alerts as primary signals', 'Global-only SLOs'],
    ['How do you set the target?'],
    ['reliability-observability']);
  Q('obs', 'Hard', 'Design metrics for 4,000 microservices without exploding cardinality and cost.',
    ['Cardinality: labels × values', 'No user/trip ids in metric labels', 'Aggregation tiers, downsampling, retention', 'Metrics vs logs vs traces roles', 'Uber M3 as an example of a large-scale metrics platform'],
    `<p>Each unique label combination is a time series; adding <code>driver_id</code> creates millions. Rules: low-cardinality labels (service, endpoint, city, status), per-entity data goes to logs/traces. Downsample (10 s → 1 min → 1 h) with tiered retention; pre-aggregate at the client/agent; enforce cardinality quotas per service with alerts. Uber built and open-sourced <b>M3</b> for metrics at this scale. Traces (Uber's <b>Jaeger</b>) carry per-request detail with sampling (head + tail-based for errors/slow traces); logs are structured with trace ids.</p>`,
    ['"Log everything at debug in prod"'],
    ['How do you debug a single rider\'s bad experience then?'],
    ['reliability-observability']);
  Q('obs', 'Hard', 'Time-to-match p95 doubled in one city. What\'s your investigation path?',
    ['Scope (city, area, product, app version)', 'Supply vs demand vs system', 'Funnel metrics per stage', 'Traces for slow matches', 'Recent changes (deploys, configs, experiments)'],
    `<p>Scope first: whole city or some areas? Some products? Some app versions? Then separate <b>marketplace</b> from <b>system</b>: supply (drivers online) and demand (requests) vs. forecast — a concert can double time-to-match legitimately. System side: per-stage funnel (candidates found, CAS failures, offers sent, offer ACK latency, decline/timeout rates), per-shard latency, ETA latency, and traces of slow dispatches. Correlate with change events (deploys, config, experiments, map updates). Common finds: an experiment raising the acceptance threshold, a hot shard, offer delivery degradation on one platform.</p>`,
    ['Assuming it\'s a bug when supply simply dropped'],
    ['Which dashboard would you want to exist before this happens?'],
    ['reliability-observability', 'matching-dispatch']);
  Q('obs', 'Staff', 'How do you trace a request through async boundaries (Kafka, workflows, push)?',
    ['Context propagation in message headers', 'Span links vs parent-child', 'Business correlation ids (trip_id)', 'Sampling consistency', 'Trip timeline tool'],
    `<p>Propagate trace context (W3C traceparent) in Kafka headers and workflow metadata. Consumers start spans <b>linked</b> to the producer span (not child, since a message may be processed much later or in batches). Also tag everything with business ids (trip_id, request_id, driver_id) so you can assemble a <b>trip timeline</b> from logs/events across services even when traces are sampled out. Ensure sampling decisions propagate so traces aren't fragmented.</p>`,
    ['Only synchronous tracing'],
    ['How long do you retain traces?'],
    ['reliability-observability']);
  Q('obs', 'Hard', 'How do you know your on-call can actually operate this system at 3 a.m.?',
    ['Runbooks linked from alerts', 'Actionable alerts only', 'Dashboards per service + per city', 'Game days and incident drills', 'Toil and alert-volume metrics'],
    `<p>Every page must be actionable and link to a runbook with diagnostics and mitigations (feature kill switches, traffic drain, rollback). Track pages per shift and false-positive rate; target a handful per week. Run regular game days that page the real on-call with injected failures; measure time to mitigate. Postmortems are blameless with tracked action items. Staff signal: you design operability in (kill switches, drain buttons, safe defaults) rather than adding it after.</p>`,
    ['"We have dashboards"'],
    ['What\'s your escalation policy?'],
    ['reliability-observability']);

  /* ---------------- Org, rollout & migration ---------------- */
  Q('org', 'Senior Staff', 'Uber had thousands of microservices. How would you restructure them, and why?',
    ['Problem: dependency sprawl, unclear ownership, slow change', 'Domain-oriented architecture (DOMA): domains, layers, gateways, extensions', 'Platform vs product layers', 'Incremental migration', 'Measure outcomes'],
    `<p>Uber described <b>DOMA</b> (Domain-Oriented Microservice Architecture): group ~related services into <b>domains</b> with a single <b>gateway</b> API, organise domains into <b>layers</b> (infrastructure → business platform → product → presentation, with dependencies only downward), and let teams add logic via <b>extensions</b> instead of forking services. Why: thousands of services with arbitrary call graphs made changes, onboarding and incident debugging slow. Approach: map the call graph, define domains along business capabilities, introduce gateways incrementally, enforce layering in CI, and measure lead time, incident count and cross-team dependencies.</p>`,
    ['"Merge everything into a monolith"', 'Big-bang reorg'],
    ['How do you enforce layering?'],
    ['uber-architecture-evolution']);
  Q('org', 'Staff', 'How do you roll out a schema change on the trip table used by 40 services?',
    ['Expand/contract pattern', 'Backward-compatible changes only per step', 'Schema registry & compatibility checks for events', 'Communication plan, owners, deadlines', 'Monitoring of old-field usage'],
    `<p>Expand → migrate → contract: (1) add new field (optional), writers dual-write old + new; (2) backfill; (3) migrate readers (track usage of the old field via access logs/metrics); (4) stop writing the old field; (5) remove. For events, enforce compatibility in a schema registry (backward/forward) in CI. Socially: an RFC, an owner, a tracker of all 40 consumers, a deprecation timeline, and an escalation path. Never couple a DB schema change with a code rollout in a single step.</p>`,
    ['Renaming a column in place'],
    ['What if one consumer never migrates?'],
    ['database-scaling', 'uber-architecture-evolution']);
  Q('org', 'Senior Staff', 'You need to replace the dispatch system used in 600 cities. Plan it.',
    ['Shadow mode and offline replay', 'Per-city ramp with switchbacks', 'Parity metrics + guardrails', 'Rollback plan, dual-run period', 'Team structure, timeline, stakeholder comms'],
    `<p>Phases: (1) build with a shared interface; (2) replay historical requests and compare decisions; (3) <b>shadow</b> in production (compute but don't act) to validate latency/capacity; (4) switchback experiments in a few cities to measure marketplace outcomes; (5) ramp city by city (small → large), with guardrails (time-to-match, completion, cancellations, driver earnings) and an instant per-city fallback to the old system; (6) decommission after all cities bake. Org: a migration team with city ops liaisons, a dashboard of city status, executive sponsor, and explicit criteria for each phase. Expect quarters, not weeks.</p>`,
    ['Global flag flip'],
    ['How do you handle a city where the new system is worse?'],
    ['matching-dispatch', 'uber-architecture-evolution']);
  Q('org', 'Staff', 'Two teams disagree: Team A wants synchronous calls for simplicity, Team B wants events. How do you resolve it?',
    ['Frame by requirements (latency, coupling, consistency, failure isolation)', 'Data: dependencies, SLOs', 'Write down decision (ADR) with criteria', 'Allow both where appropriate', 'Disagree and commit'],
    `<p>Turn opinion into criteria: does the caller need the result to proceed (sync) or is it a notification (async)? What's the availability coupling (sync chains multiply failure probability)? Ordering/consistency needs? Debuggability? Then apply per interaction: request-path reads are sync with timeouts; side effects (notifications, analytics, payouts) are events. Write an ADR with the decision and revisit triggers. As a staff engineer, facilitate, decide when needed, and make the losing option's concerns part of the plan.</p>`,
    ['Picking a side by seniority'],
    ['How do you prevent drift back?'],
    ['high-level-architecture']);
  Q('org', 'Hard', 'How would you deprecate an internal API with 200 callers?',
    ['Inventory callers (tracing/logs)', 'Migration guide + tooling (codemods)', 'Deadlines, brownouts', 'Track progress publicly', 'Hard cutoff with exceptions process'],
    `<p>Find every caller via tracing/access logs (not docs). Provide the replacement with a migration guide and automated codemods where possible. Announce a timeline; track adoption on a dashboard by team; offer office hours. Use <b>brownouts</b> (scheduled short periods where the old API returns errors in non-prod, then prod off-peak) to flush out stragglers. Final cutoff with an exceptions process approved by leadership.</p>`,
    ['Announcing via email and hoping'],
    ['What if a critical caller can\'t migrate in time?'],
    ['uber-architecture-evolution']);

  /* ---------------- Product trade-offs ---------------- */
  Q('product', 'Senior Staff', 'Explain why A/B testing marketplace changes is biased and how switchback tests help.',
    ['Interference between units (shared supply)', 'Bias direction example', 'Switchback: randomise region × time', 'Carryover & power', 'Other designs: cluster randomisation, synthetic control'],
    `<p>A/B assumes one unit's treatment doesn't affect another's outcome (SUTVA). In a marketplace, riders compete for the same drivers. Example: treatment gives riders priority for nearby drivers. Treatment riders get faster pickups — partly <b>by taking drivers from control</b>, so control gets worse. The measured difference = true effect + cannibalisation, overstating the benefit; at 100% rollout there's no one to take from, so the real gain is smaller or negative.</p>
    <p>Switchbacks randomise the whole market (city or zone) between arms over time slices, so within a slice everyone experiences the same policy and the comparison is between market states. Address carryover (state from previous slice) with burn-in exclusion, choose slice length longer than the system's memory (e.g., trip durations) but short enough for many slices, and use cluster-robust inference. Alternatives: geo cluster randomisation (spatial spillover at borders), synthetic controls for city-level launches.</p>`,
    ['"Bigger sample size fixes it"'],
    ['How do you measure driver-side effects?'],
    ['data-ml-platform', 'matching-dispatch']);
  Q('product', 'Staff', 'Design the surge pipeline: streaming windows, smoothing, and quote consistency.',
    ['Inputs: demand (requests, app opens), supply (open drivers) per cell', 'Sliding windows (e.g., 1–2 min, updated every ~30–60 s)', 'Spatial + temporal smoothing, caps', 'Versioned multipliers; quote locks price with TTL', 'Fallbacks when stale'],
    `<p>Location pings and request/app-open events flow through Kafka into a stream job (Flink-style) keyed by H3 cell, computing supply/demand over sliding windows (e.g., 2-min window, 30–60 s hop). A pricing model maps the ratio (and forecasts) to a multiplier; smooth spatially (k-ring blending) and temporally (EWMA, max step change) to avoid flicker and gaming at cell borders; apply caps/regulatory limits. Publish a <b>versioned</b> multiplier table every cycle to quote services (in-memory). A quote records the multiplier version and price and is valid for a TTL (e.g., a few minutes) — the rider pays what was shown even if surge changes. If the table is stale beyond a threshold → fall back to a safe default with an alert.</p>`,
    ['Recomputing surge per request synchronously', 'Charging the current multiplier at trip end'],
    ['How do you prevent drivers gaming surge by going offline?'],
    ['surge-pricing']);
  Q('product', 'Hard', 'Rider wait time vs. driver utilisation vs. revenue — how does the system encode these trade-offs?',
    ['Objective function in matching (weights)', 'Pricing/surge as a balancing mechanism', 'Guardrail metrics', 'Experimentation to tune weights', 'Who owns the decision (product vs engineering)'],
    `<p>Matching cost combines pickup ETA (rider wait, driver dead miles), acceptance probability, fairness to drivers, and sometimes destination efficiency. Pricing balances supply/demand. These weights are product decisions expressed as config, tuned with switchback experiments against guardrails (completion rate, cancellations, driver earnings/hour, rider conversion). Staff engineers make the trade-off explicit, measurable, and owned — not hidden constants in code.</p>`,
    ['Optimising one metric only'],
    ['How do you handle a conflict between growth and driver earnings?'],
    ['matching-dispatch', 'surge-pricing']);
  Q('product', 'Hard', 'Should the "nearby cars" on the home screen be real? What are the trade-offs?',
    ['Approximate, cached, privacy-protecting', 'Cost: very high read QPS', 'Consistency with dispatch not required', 'Privacy: don\'t reveal exact driver locations', 'Degrade first under load'],
    `<p>It's a high-QPS read (every app open) whose purpose is reassurance. Serve from a coarse cache per cell refreshed every few seconds, snap/jitter positions for driver privacy, cap the count. It doesn't need to match dispatch results exactly. Under load it's tier 2–3 and can be degraded to static or hidden. Showing fake cars would mislead users and has regulatory/trust risk — approximate real data is the honest compromise.</p>`,
    ['Querying the geo index per app open at full precision'],
    ['How stale is acceptable?'],
    ['geospatial-indexing', 'caching-and-queues']);
  Q('product', 'Staff', 'How would you add pooling (shared rides) to the matching system?',
    ['Insertion heuristics into existing routes', 'Detour constraints & ETA guarantees', 'Batched matching over longer windows', 'Pricing discount ↔ wait/detour', 'Complexity: route state per vehicle'],
    `<p>Pooling turns matching into a dynamic vehicle-routing problem: each vehicle has a route with pickups/dropoffs; a new request is considered for insertion into existing routes subject to constraints (max detour for existing riders, max wait, capacity). Use insertion heuristics with fast ETA for candidate routes, batch requests over a longer window (tens of seconds) because sharing gains depend on finding compatible riders, and price the discount according to the expected detour/wait. State: per-vehicle route plans need the same CAS-style ownership to avoid conflicting inserts.</p>`,
    ['Treating it as normal matching with capacity 4'],
    ['How do you guarantee arrival time to the first rider?'],
    ['matching-dispatch']);

  /* ---------------- Cost ---------------- */
  Q('cost', 'Senior Staff', 'Cut infra cost 30% without hurting SLOs. Where do you look?',
    ['Measure first: cost per trip by component', 'Biggest levers: compute utilisation, storage tiering, data retention, ping rate, logging/metrics', 'Headroom strategy (N regions, degrade modes)', 'Guardrails: SLO monitoring during changes', 'Org: cost ownership/showback'],
    `<p>Start with attribution: cost per trip by service and by resource (compute, storage, network, observability, data platform). Typical levers:</p>
    <ul><li><b>Compute utilisation</b>: right-size, bin-pack, autoscale stateless tiers, cut idle dev/test fleets; use cheaper hardware/instance types.</li>
    <li><b>Failover headroom</b>: move from 2 to 3 regions (50% → 67% max utilisation) or use "degrade non-critical tiers on failover" to reduce reserved headroom.</li>
    <li><b>Adaptive ping rates</b>: idle/stationary drivers ping less → fewer writes everywhere downstream.</li>
    <li><b>Data</b>: retention/TTL policies, tiering hot→cold storage, compaction, dropping unused datasets and tables.</li>
    <li><b>Observability</b>: metrics cardinality, log sampling, trace sampling — often 10–20% of infra.</li>
    <li><b>Network</b>: cross-AZ/cross-region traffic reduction.</li></ul>
    <p>Run each change behind SLO guardrails and roll back if burn rates rise. Make teams own their costs via showback dashboards.</p>`,
    ['Across-the-board 30% cut per team', 'Removing redundancy blindly'],
    ['Which of these risks reliability most?'],
    ['multi-region-failover', 'reliability-observability']);
  Q('cost', 'Hard', 'What\'s the cost of a 1 s vs 4 s driver ping interval? Decide.',
    ['4× writes, bandwidth, Kafka, storage, battery', 'Benefits: fresher matching, smoother tracking', 'Adaptive rate by state', 'Measure marginal benefit (pickup ETA error)', 'Driver battery/data costs'],
    `<p>1 s pings → 4× everything: 1M writes/s, ~4× Kafka/lake storage, and more driver battery/data drain (drivers pay for data). Benefit: fresher positions; but matching quality saturates — a car moves ~50 m in 4 s at city speeds, small relative to search radius. Choose adaptively: ~4 s when available, ~1–2 s on active trips near pickup (rider is watching), slower when stationary/offline-ish. Validate via experiment on pickup ETA error and matching metrics.</p>`,
    ['Fixed 1 s "for accuracy"'],
    ['What about the rider app — should it ping?'],
    ['location-ingestion']);
  Q('cost', 'Hard', 'Your Kafka bill doubled in a year with trips up only 20%. Why, and what do you do?',
    ['Find growth source: topics, retention, replication, consumers', 'Common: new topics, debug events, long retention, cross-region mirroring', 'Compression, batching, tiered storage', 'Ownership of topics', 'Quota per team'],
    `<p>Break down by topic: bytes in, retention, replication factor, consumer fan-out, cross-region mirroring. Typical culprits: new verbose events (JSON instead of compact schemas), debug topics left on, retention set to weeks "to be safe", every topic mirrored to every region, many consumer groups re-reading. Fix: compression (zstd/lz4) and batching, schema-based encoding (Avro/Protobuf), tiered storage for long retention, mirror only what's needed, topic owners and quotas with showback.</p>`,
    ['Buying more brokers'],
    ['How do you prevent recurrence?'],
    ['caching-and-queues']);
  Q('cost', 'Staff', 'How do you decide between building a component in-house (like Uber did with Schemaless, M3, Cadence) and buying/using OSS?',
    ['Total cost of ownership incl. people', 'Differentiation vs commodity', 'Scale/requirements not met by existing options', 'Exit/migration cost', 'Timing: options change over years'],
    `<p>Build when the capability is core and existing options can't meet scale/requirements at an acceptable cost — Uber's early in-house systems were created when suitable OSS/cloud options were immature for their scale. Buy/OSS when it's commodity. Count TCO: engineers to build and operate for years, on-call, upgrades, hiring/onboarding. Revisit periodically: an in-house system may later be replaced by mature OSS/cloud (Uber has migrated some systems over time). Design abstractions so switching is possible.</p>`,
    ['Not-invented-here', '"Cloud is always cheaper"'],
    ['How do you sunset an in-house system?'],
    ['uber-architecture-evolution']);
  Q('cost', 'Hard', 'Observability costs are 20% of infra. How do you cut them in half safely?',
    ['Measure by team and signal type', 'Metrics cardinality limits, drop unused series', 'Log levels, sampling, retention tiers', 'Tail-based trace sampling', 'Keep SLO-critical signals intact'],
    `<p>Attribute spend per team and per signal type. Metrics: find series never queried in 30 days and drop them, enforce cardinality limits, downsample older data. Logs: structured, sampled info logs, keep errors; shorter hot retention with archive. Traces: tail-based sampling keeping errors and slow traces, low baseline rate. Protect SLI metrics and audit logs. Showback creates incentives.</p>`,
    ['Turning off logging globally'],
    ['What signals must never be sampled?'],
    ['reliability-observability']);

  /* ---------------- Incident puzzles (Lab 2) ---------------- */
  const INCIDENTS = [
    {
      key: 'stale', title: 'Driver 50 m away never gets matched',
      page: 'Support escalation: driver #D-88213 in Chicago is online, parked 50 m from a busy hotel, and has received no offers for 45 minutes while riders nearby wait 9+ minutes.',
      dash: [{ label: 'City time-to-match p95', value: '41 s', tone: 'good' }, { label: 'Driver app status', value: 'ONLINE' }, { label: 'Offers to driver (45m)', value: '0', tone: 'bad' }, { label: 'Similar tickets today', value: '37', tone: 'warn' }],
      ideal: 3,
      actions: [
        { label: 'Query the geo index for the driver_id', useful: true, ev: '<b>Not found</b> in any cell. Last entry expired 44 min ago (TTL 10 s). The driver is invisible to candidate search.' },
        { label: 'Check location-service accepted vs. rejected pings for the driver', useful: true, ev: 'Received 660 pings in 44 min, <b>accepted 0</b>. Rejection reason: <code>STALE_TIMESTAMP (device_ts &lt;= last_accepted_ts)</code>.' },
        { label: 'Compare driver device clock with server time', useful: true, ev: 'Device clock is <b>3 min 12 s behind</b> server time. Device log: "automatic time re-enabled" 45 min ago — the clock jumped backwards.' },
        { label: 'Check recent deploys to location service', useful: true, ev: 'Yesterday: v812 added an out-of-order guard "drop ping if device_ts ≤ last accepted device_ts per driver". 37 similar tickets since then.' },
        { label: 'Check matcher shard health for Chicago', useful: false, ev: 'All matcher partitions healthy, CAS failure rate 1.2% (normal).' },
        { label: 'Check ETA service latency', useful: false, ev: 'ETA p99 38 ms, normal.' },
        { label: 'Check driver payout/payment status', useful: false, ev: 'Irrelevant to dispatch; account in good standing.' },
        { label: 'Check driver product eligibility (vehicle type, documents)', useful: false, ev: 'UberX eligible, documents valid.' },
      ],
      causes: [
        { t: 'The new out-of-order guard compares device timestamps; after the phone clock jumped back, every new ping looks older than the last accepted one, so all pings are dropped and the index entry expires.', ok: true },
        { t: 'Matcher partition for this area is stuck and not producing candidates.', ok: false },
        { t: 'Driver\'s vehicle type was filtered out by a product configuration change.', ok: false },
        { t: 'Hot geo shard timing out k-ring queries in Chicago.', ok: false },
      ],
      fix: 'Mitigate: hotfix the guard to order by per-session monotonic sequence number (reset on new session) and to accept device_ts within a bounded skew of server receive time; force-reset last_accepted for affected drivers. Prevent: never order by untrusted device clocks; add a per-driver "accepted ping ratio" metric and an alert on drivers ONLINE but absent from the index (funnel metric).',
    },
    {
      key: 'hot', title: 'Time-to-match p99 spikes around a stadium',
      page: 'PAGE: time_to_match_p99{city="dallas"} = 48 s (SLO 20 s) for 15 min. Global dashboards green.',
      dash: [{ label: 'Global request success', value: '99.97%', tone: 'good' }, { label: 'Dallas TTM p99', value: '48 s', tone: 'bad' }, { label: 'Dallas requests/min', value: '3.1× normal', tone: 'warn' }, { label: 'Kafka lag (location)', value: '0.4 s', tone: 'good' }],
      ideal: 3,
      actions: [
        { label: 'Per-shard CPU/latency for the Dallas geo index', useful: true, ev: 'geo-shard-7: <b>CPU 97%</b>, query p99 900 ms; other Dallas shards 25–35% CPU.' },
        { label: 'Per-cell request heatmap', useful: true, ev: 'Three res-7 cells around the stadium carry 52× normal requests (concert ended 20 min ago). All three map to geo-shard-7 in the placement table.' },
        { label: 'Matcher logs for slow dispatches', useful: true, ev: 'Repeated "k-ring query timeout shard=7, retrying" — each request expands up to k=4 rings and retries twice.' },
        { label: 'ETA service latency', useful: false, ev: 'p99 42 ms, normal.' },
        { label: 'Trip DB shard metrics', useful: false, ev: 'All trip shards normal.' },
        { label: 'Push gateway delivery latency', useful: false, ev: 'Offer delivery p99 420 ms, normal.' },
        { label: 'Check recent deploys', useful: false, ev: 'No deploys in Dallas services in 48 h.' },
      ],
      causes: [
        { t: 'Hot cells around the stadium all live on one geo shard; per-request k-ring queries plus retries saturate it, causing timeouts and slow matches.', ok: true },
        { t: 'Driver supply collapsed; it\'s a marketplace issue, not a system issue.', ok: false },
        { t: 'Kafka consumer lag delaying location updates.', ok: false },
        { t: 'ETA service degradation increased ranking latency.', ok: false },
      ],
      fix: 'Mitigate: move/split the hot cells to other shards (placement table update), add read replicas for shard 7, switch the area to batched matching (one index query per batch instead of per request), cap k-ring expansion and disable inner retries. Prevent: events calendar → pre-split; load-aware automatic placement; alert on per-shard CPU skew.',
    },
    {
      key: 'retry', title: 'Match rate collapses after an ETA deploy; rollback doesn\'t fix it',
      page: 'PAGE: dispatch success rate 61% globally. ETA service v455 rolled back 12 min ago, no recovery.',
      dash: [{ label: 'Dispatch success', value: '61%', tone: 'bad' }, { label: 'ETA RPS', value: '8.4× baseline', tone: 'bad' }, { label: 'Organic ride requests', value: '1.0× baseline', tone: 'good' }, { label: 'ETA CPU', value: '100%', tone: 'bad' }],
      ideal: 3,
      actions: [
        { label: 'Break down ETA RPS by caller and attempt number', useful: true, ev: 'attempt=1: 1.0×; attempts 2–3 from matcher, 2–3 from dispatch API, plus client re-requests — <b>~89% of ETA traffic is retries</b>.' },
        { label: 'Check retry configuration across layers', useful: true, ev: 'Client: 3 retries, dispatch API: 3 retries, matcher→ETA: 3 retries; no budgets; fixed 100 ms backoff; no circuit breaker.' },
        { label: 'Check ETA queue depth and request deadlines', useful: true, ev: 'Queue full; 70% of requests processed after caller had already timed out (wasted work). No deadline propagation.' },
        { label: 'Re-check the rolled-back version', useful: false, ev: 'v454 confirmed serving everywhere — the trigger is gone.' },
        { label: 'Check the geo index', useful: false, ev: 'Healthy.' },
        { label: 'Check DB primary', useful: false, ev: 'Healthy.' },
      ],
      causes: [
        { t: 'Metastable retry storm: the slow deploy triggered timeouts; multiplicative retries (3×3×3) and no deadlines keep ETA overloaded even after rollback.', ok: true },
        { t: 'The rollback failed and v455 is still serving.', ok: false },
        { t: 'Organic demand spike exceeded ETA capacity.', ok: false },
        { t: 'Geo index returning too many candidates.', ok: false },
      ],
      fix: 'Mitigate: disable retries at the API and client layers via config, open the ETA breaker so matcher uses fallback haversine ETA, shed queued requests whose deadline passed, then re-enable traffic gradually. Prevent: retries at one layer with a ≤10% budget and jitter, deadline propagation, server-side concurrency limits, chaos tests with 5× ETA latency.',
    },
    {
      key: 'double', title: 'Riders charged twice for one trip',
      page: 'Support spike: 412 tickets "charged twice" in 3 hours, concentrated in Brazil.',
      dash: [{ label: 'Tickets "double charge"', value: '412', tone: 'bad' }, { label: 'PSP latency p99 (BR)', value: '5.2 s', tone: 'warn' }, { label: 'Ledger captures per trip', value: '1.00', tone: 'good' }, { label: 'Payment worker timeouts', value: '9.8%', tone: 'warn' }],
      ideal: 3,
      actions: [
        { label: 'Compare ledger entries vs. PSP settlement for affected trips', useful: true, ev: 'Ledger shows one capture per trip; <b>PSP shows two successful captures</b> with different idempotency keys.' },
        { label: 'Read payment worker logs for one affected trip', useful: true, ev: 'attempt 1: timeout after 3 s (PSP actually succeeded at 4.1 s); attempt 2: success with key <code>8c1f…</code> ≠ attempt 1 key <code>2a9e…</code>.' },
        { label: 'Diff the payment client code from last release', useful: true, ev: 'Refactor moved <code>key = uuid4()</code> inside the retry wrapper → <b>a new idempotency key per attempt</b>.' },
        { label: 'Check fraud system', useful: false, ev: 'No anomalies.' },
        { label: 'Check trip completion events for duplicates', useful: false, ev: 'Exactly one TRIP_COMPLETED per trip (outbox dedupe works).' },
        { label: 'Check PSP status page', useful: false, ev: 'Reports "elevated latency in BR" — explains timeouts, not duplicates.' },
      ],
      causes: [
        { t: 'Retries generate a new idempotency key per attempt; PSP timeouts (slow but successful) lead to a second, distinct charge.', ok: true },
        { t: 'Duplicate TRIP_COMPLETED events trigger two payment workflows.', ok: false },
        { t: 'PSP bug double-capturing with the same key.', ok: false },
        { t: 'Ledger double-entry imbalance.', ok: false },
      ],
      fix: 'Mitigate: roll back the client, derive the key deterministically from (trip_id, "capture"), auto-refund duplicates found by reconciliation, notify riders. Prevent: idempotency-key derivation tests, a "timeout = unknown, query by key" rule, near-real-time reconciliation alerting on PSP captures ≠ ledger captures.',
    },
    {
      key: 'reconnect', title: 'Offers not reaching drivers after a gateway deploy',
      page: 'PAGE: offer_ack_rate 72% (normal 99.5%) and auth-service error rate 31% — started 4 min after push-gateway deploy began.',
      dash: [{ label: 'Offer ACK rate', value: '72%', tone: 'bad' }, { label: 'TLS handshakes/s', value: '30× normal', tone: 'bad' }, { label: 'Auth errors', value: '31%', tone: 'bad' }, { label: 'Gateway nodes restarted', value: '20% at once', tone: 'warn' }],
      ideal: 3,
      actions: [
        { label: 'Check deploy strategy (batch size, drain)', useful: true, ev: 'Deploy restarted 20% of gateway nodes simultaneously, <b>no drain</b> — ~1M sockets dropped at once.' },
        { label: 'Look at client reconnect timing histogram', useful: true, ev: 'Reconnect attempts spike at exactly 1 s, 2 s, 3 s after disconnect — <b>fixed intervals, no jitter</b>.' },
        { label: 'Check auth service and registry load', useful: true, ev: 'Every reconnect does full token validation; auth CPU 100%; registry write rate 25×.' },
        { label: 'Check matcher health', useful: false, ev: 'Matchers producing offers normally.' },
        { label: 'Check APNs/FCM status', useful: false, ev: 'Normal — but fallback push volume is up 40×.' },
        { label: 'Check Kafka lag', useful: false, ev: 'Normal.' },
      ],
      causes: [
        { t: 'Reconnect storm: undrained mass restart + synchronised client retries overload TLS/auth/registry, so healthy gateways can\'t accept/hold connections and offers aren\'t delivered.', ok: true },
        { t: 'New gateway version has a bug in offer serialisation.', ok: false },
        { t: 'Matchers stopped producing offers.', ok: false },
        { t: 'APNs outage.', ok: false },
      ],
      fix: 'Mitigate: pause the deploy, enable handshake admission control with retry-after, prioritise drivers on trip/available, temporarily extend token validity caching. Prevent: drain with jittered reconnect hints, small batches, client full-jitter backoff, TLS session resumption/resume tokens, handshake-capacity load tests.',
    },
    {
      key: 'surge', title: 'Surge stuck at 1.0× in São Paulo for 40 minutes',
      page: 'Ops report: São Paulo multipliers 1.0× during evening peak; driver supply fell, wait times up 3×. Other cities fine.',
      dash: [{ label: 'SP multiplier age', value: '40 min', tone: 'bad' }, { label: 'Other cities multiplier age', value: '45 s', tone: 'good' }, { label: 'Surge job status', value: 'RUNNING', tone: 'good' }, { label: 'SP wait time', value: '3.1×', tone: 'bad' }],
      ideal: 3,
      actions: [
        { label: 'Check quote service logs for São Paulo', useful: true, ev: '"multiplier table stale (> 5 min) for city=sao_paulo → fallback 1.0" — every quote.' },
        { label: 'Check consumer lag per partition for the surge job', useful: true, ev: 'Partition 17 lag growing linearly since 40 min ago; all other partitions ~0. São Paulo events hash to partition 17.' },
        { label: 'Read surge job task logs for partition 17', useful: true, ev: 'Repeated <code>DeserializationException at offset 88120391: field "accuracy" expected double, got string</code> — task restarts, re-reads same offset.' },
        { label: 'Check app release notes', useful: true, ev: 'Driver app 5.2 (rolled out in Brazil first) changed the "accuracy" field to a string.' },
        { label: 'Check driver supply forecast', useful: false, ev: 'Supply is lower than normal — a consequence of no surge, not the cause.' },
        { label: 'Check pricing model service', useful: false, ev: 'Healthy; it isn\'t receiving SP inputs.' },
      ],
      causes: [
        { t: 'A poison message from a schema-incompatible app version blocks the São Paulo partition; the job retries the same offset forever, the table goes stale, and quotes fall back to 1.0×.', ok: true },
        { t: 'The pricing model predicts no imbalance in São Paulo.', ok: false },
        { t: 'Surge job crashed globally.', ok: false },
        { t: 'Quote service cache TTL misconfigured.', ok: false },
      ],
      fix: 'Mitigate: skip/park the offending messages to a dead-letter queue, let the partition catch up, consider a manual city multiplier meanwhile. Prevent: schema registry with compatibility checks in CI for producers (including mobile), tolerant deserialisation with DLQ, per-city "multiplier age" alert, and a smarter fallback (last-known multiplier with decay rather than 1.0×).',
    },
  ];

  /* ---------------- Flashcards (Lab 1) ---------------- */
  const FC_KEY = 'uber-sd-flashcards';
  const MIN = 60000, DAY = 86400000;
  function fcLoad() {
    try {
      const s = JSON.parse(localStorage.getItem(FC_KEY) || 'null');
      if (s && s.cards) return Object.assign({ log: { again: 0, hard: 0, good: 0, easy: 0 } }, s);
    } catch (e) { /* ignore */ }
    return { cards: {}, log: { again: 0, hard: 0, good: 0, easy: 0 } };
  }
  function fcSave(s) {
    try { localStorage.setItem(FC_KEY, JSON.stringify(s)); } catch (e) { /* ignore */ }
  }
  /* SM-2-lite: returns new card state; ivl in days (0 = learning). */
  function schedule(st, grade, now) {
    const s = st ? Object.assign({}, st) : { ivl: 0, ease: 2.5, reps: 0, lapses: 0 };
    if (grade === 'again') {
      if (s.reps > 0) s.lapses++;
      s.ease = Math.max(1.3, s.ease - 0.2);
      s.ivl = 0;
      s.due = now + (s.reps > 0 ? 10 * MIN : MIN);
    } else if (grade === 'hard') {
      s.ease = Math.max(1.3, s.ease - 0.15);
      if (s.ivl < 1) { s.ivl = 0; s.due = now + 10 * MIN; } else { s.ivl = Math.max(1, s.ivl * 1.2); s.due = now + s.ivl * DAY; }
    } else if (grade === 'good') {
      s.ivl = s.ivl < 1 ? 1 : s.ivl * s.ease;
      s.due = now + s.ivl * DAY;
    } else {
      s.ease += 0.15;
      s.ivl = s.ivl < 1 ? 4 : s.ivl * s.ease * 1.3;
      s.due = now + s.ivl * DAY;
    }
    s.reps++;
    s.last = now;
    return s;
  }
  function human(ms) {
    if (ms < 60 * MIN) return Math.max(1, Math.round(ms / MIN)) + 'm';
    if (ms < DAY) return Math.round(ms / (60 * MIN)) + 'h';
    const d = ms / DAY;
    return d < 30 ? Math.round(d) + 'd' : (d / 30).toFixed(1) + 'mo';
  }

  const L = (id) => `<a href="#/${id}">${id}</a>`;
  const DIFFS = ['Hard', 'Staff', 'Senior Staff'];
  const diffCls = (d) => (d === 'Hard' ? 'shq-d1' : d === 'Staff' ? 'shq-d2' : 'shq-d3');
  QS.forEach((x, i) => { x.id = 'Q' + (i + 1); });

  function card(x) {
    const area = AREAS.find((a) => a[0] === x.a)[1];
    return `<div class="shq-card" data-area="${x.a}" data-diff="${x.d}" data-text="${c.esc((x.q + ' ' + x.m.join(' ')).toLowerCase())}">
      <div class="shq-head"><span class="mono shq-num">${x.id}</span><span class="pill ${diffCls(x.d)}">${x.d}</span><span class="small muted">${area}</span></div>
      <p class="shq-q">${x.q}</p>
      <div class="shq-must"><b>A staff answer must hit:</b><ul>${x.m.map((m) => `<li>${m}</li>`).join('')}</ul></div>
      ${c.details('Model answer', x.ans)}
      <div class="grid-2 shq-tf">
        <div><b class="shq-bad">Common traps</b><ul>${x.t.map((m) => `<li>${m}</li>`).join('')}</ul></div>
        <div><b>Interviewer follow-ups</b><ul>${x.f.map((m) => `<li>${m}</li>`).join('')}</ul></div>
      </div>
      <p class="small muted">Review: ${x.l.map(L).join(' · ')}</p>
    </div>`;
  }

  CA.register({
    id: 'staff-hard-questions',
    section: 'interview',
    order: 220,
    title: 'Staff-Level Hard Questions (with Model Answers)',
    level: 'Expert',
    minutes: 120,
    labs: 2,
    tags: ['interview', 'staff', 'questions', 'flashcards', 'incident', 'debugging', 'spaced repetition'],
    summary: QS.length + ' hard questions across 15 areas, each with must-hit points, a model answer, traps and follow-ups — plus a spaced-repetition flashcard trainer and a debug-the-incident game.',
    render(root, ctx) {
      const counts = AREAS.map(([k, n]) => [`<a href="#" data-goto="shq-sec-${k}">${n}</a>`, String(QS.filter((x) => x.a === k).length), DIFFS.map((d) => QS.filter((x) => x.a === k && x.d === d).length).join(' / ')]);
      const sections = AREAS.map(([k, n]) => `<section class="shq-sec" id="shq-sec-${k}" data-area="${k}">
        <h2>${n}</h2>
        ${QS.filter((x) => x.a === k).map(card).join('')}
      </section>`).join('');

      root.innerHTML = `
<style>
.m-staff-hard-questions .shq-card { border: 1px solid var(--border); border-radius: 12px; padding: 12px 16px; margin: 14px 0; background: var(--bg2); }
.m-staff-hard-questions .shq-head { display: flex; gap: 10px; align-items: center; flex-wrap: wrap; }
.m-staff-hard-questions .shq-num { color: var(--accent); font-weight: 700; }
.m-staff-hard-questions .shq-q { font-weight: 700; font-size: 1.05em; margin: 8px 0; }
.m-staff-hard-questions .shq-must ul { margin: 4px 0 8px; }
.m-staff-hard-questions .shq-tf ul { margin: 4px 0; font-size: 0.92em; }
.m-staff-hard-questions .shq-bad { color: var(--bad); }
.m-staff-hard-questions .shq-d1 { background: #1e3a5f; } .m-staff-hard-questions .shq-d2 { background: #4c1d95; } .m-staff-hard-questions .shq-d3 { background: #7c2d12; }
.m-staff-hard-questions .shq-filter { position: sticky; top: 0; z-index: 2; background: var(--bg); padding: 8px 0; border-bottom: 1px solid var(--border); }
.m-staff-hard-questions .shq-hidden { display: none; }
.m-staff-hard-questions .fc-card { border: 1px solid var(--border); border-radius: 14px; padding: 18px; min-height: 160px; background: var(--bg2); }
.m-staff-hard-questions .fc-front { font-size: 1.1em; font-weight: 700; }
.m-staff-hard-questions .fc-back { margin-top: 12px; border-top: 1px dashed var(--border); padding-top: 10px; }
.m-staff-hard-questions .fc-grades button { min-width: 110px; }
.m-staff-hard-questions .inc-ev { border-left: 3px solid var(--accent); padding: 6px 10px; margin: 6px 0; background: var(--bg2); border-radius: 0 8px 8px 0; font-size: 0.92em; }
.m-staff-hard-questions .inc-ev.noise { border-left-color: var(--muted); opacity: 0.8; }
.m-staff-hard-questions .inc-acts { display: grid; grid-template-columns: repeat(auto-fill, minmax(260px, 1fr)); gap: 6px; }
.m-staff-hard-questions .inc-acts button, .m-staff-hard-questions .inc-causes button { text-align: left; }
.m-staff-hard-questions .inc-causes { display: grid; gap: 6px; }
.m-staff-hard-questions .inc-used { opacity: 0.45; }
</style>
<p class="lead">These are the questions that separate staff from senior: open-ended, failure-heavy, and full of trade-offs. Each one lists the points a staff answer must hit, a full model answer, the traps that sink candidates, and the follow-ups you'll get next. Practise them out loud. Then drill them with the spaced-repetition flashcards, and practise operational reasoning in the debug-the-incident game.</p>

<h2>How to use this bank</h2>
${c.callout('tip', 'Answer before you peek', 'Read the question, set a 3-minute timer and answer out loud (or write bullets). Then open the model answer and score yourself against the must-hit list. If you hit fewer than 3 of 5, flag it in the flashcards as <b>Again</b>.')}
${c.table(['Area', 'Questions', 'Hard / Staff / Senior Staff'], counts)}
${c.callout('info', 'What "staff-level" means in an answer', 'Numbers that drive decisions. Named trade-offs, with the conditions under which you\'d choose the other option. The failure modes, with how you\'d detect each one. How you\'d roll it out and operate it. Who else is affected (teams, product, compliance). A senior answer is usually correct. A staff answer is correct <i>and</i> shows judgement about cost, risk and sequencing.')}
${c.steps([
  { title: 'Restate and scope', html: '"So the goal is X under constraint Y; I\'ll assume Z." Ten seconds that keep you from answering the wrong question.' },
  { title: 'Quantify', html: 'Which order of magnitude makes this hard? Name the number and what it forces.' },
  { title: 'Mechanism + invariant', html: 'Give the core mechanism, then the invariant that makes it correct (CAS, idempotency key, fencing epoch, ledger balance).' },
  { title: 'Failure modes', html: 'What breaks, how you detect it, and how the system degrades instead of failing.' },
  { title: 'Operate and roll out', html: 'Metrics and alerts, rollout or migration plan, the teams involved, and how you\'d know it worked.' },
])}

<h2>Question bank</h2>
<div class="shq-filter controls">
  <label>Area <select id="shq-area"><option value="">All areas</option>${AREAS.map(([k, n]) => `<option value="${k}">${n}</option>`).join('')}</select></label>
  <label>Difficulty <select id="shq-diff"><option value="">All</option>${DIFFS.map((d) => `<option>${d}</option>`).join('')}</select></label>
  <label>Search <input id="shq-search" type="search" placeholder="e.g. idempotency, H3, failover"></label>
  <button class="btn btn-sm" id="shq-expand">Expand all answers</button>
  <span class="pill" id="shq-count">${QS.length} shown</span>
</div>
${sections}

<h2>Live Lab 1 — Spaced-repetition flashcards</h2>
${c.lab('Flashcard trainer', 'Every question in the bank is a card. Answer out loud, reveal, then grade yourself honestly. An SM-2-style scheduler decides when you see each card again: <b>Again</b> brings it back in minutes, <b>Easy</b> pushes it out by days. Progress is saved in this browser (localStorage key <code>uber-sd-flashcards</code>).', `
  <div class="controls">
    <label>Area <select id="fc-area"><option value="">All</option>${AREAS.map(([k, n]) => `<option value="${k}">${n}</option>`).join('')}</select></label>
    <label>Difficulty <select id="fc-diff"><option value="">All</option>${DIFFS.map((d) => `<option>${d}</option>`).join('')}</select></label>
    <label><input type="checkbox" id="fc-ahead"> Study ahead (ignore due dates)</label>
    <button class="btn btn-sm" id="fc-skip">Time travel +1 day</button>
    <button class="btn btn-sm btn-danger" id="fc-reset">Reset progress</button>
  </div>
  ${c.stats([{ label: 'Cards in filter', value: '0', id: 'fc-total' }, { label: 'Due now', value: '0', id: 'fc-due', tone: 'warn' }, { label: 'New', value: '0', id: 'fc-new' }, { label: 'Learning', value: '0', id: 'fc-learn' }, { label: 'Mature (≥21d)', value: '0', id: 'fc-mature', tone: 'good' }, { label: 'Retention', value: '—', id: 'fc-ret' }])}
  <div class="fc-card" id="fc-card"></div>
  <div class="controls fc-grades" id="fc-grades"></div>
  <canvas id="fc-chart" height="150" style="width:100%"></canvas>
  <p class="small muted">The chart shows how many cards are in each interval bucket for the current filter. Keyboard: <b>Space</b> reveals; <b>1–4</b> grades (while the lab has focus).</p>
`)}

<h2>Live Lab 2 — Debug the incident</h2>
${c.lab('Incident puzzles', 'You are the on-call staff engineer. Each puzzle starts with a page and a dashboard. Choose diagnostic actions one at a time; each reveals evidence, and some are noise. When you\'re confident, declare the root cause. Score = 100 − 6 per step beyond the optimal number − 6 per low-value action − 25 per wrong root-cause guess.', `
  <div class="controls" id="inc-picker">${INCIDENTS.map((x, i) => `<button class="btn btn-sm" data-inc="${i}">${i + 1}. ${x.title}</button>`).join('')}</div>
  <div id="inc-stage"></div>
  <h3>Your scorecard</h3>
  <div id="inc-board"></div>
`)}

<h2>Scenarios: how hard questions go wrong</h2>
${c.scenario({
  title: 'The "50 m away" question answered like a quiz',
  severity: 'high',
  context: 'Candidate answers "probably the matching algorithm has a bug" and proposes rewriting ranking.',
  symptoms: ['No hypothesis list', 'No mention of the pipeline stages', 'No data sources (logs, traces, metrics)'],
  rootCause: 'Treating a debugging question as a design question; no systematic funnel.',
  impact: 'Interviewer concludes the candidate can\'t lead an incident — a core staff expectation.',
  solutions: [
    { name: 'Funnel the pipeline', how: 'State the stages (state → pings → index → candidates → ranking → reservation → offer delivery) and the evidence that clears or implicates each.', pros: ['Systematic', 'Fast to narrow'], cons: ['Needs knowledge of the system'], when: 'Any "X never happens" question.' },
    { name: 'Generalise the fix', how: 'After root cause, propose the metric/alert that would have caught the whole class of bug.', pros: ['Staff signal'], cons: [], when: 'Always, in the last minute.' },
  ],
  takeaway: 'Debugging questions test operational leadership: hypotheses, evidence, generalisation.',
})}
${c.scenario({
  title: 'Strong mechanism, no rollout',
  severity: 'medium',
  context: 'Candidate designs a great batched matcher, but when asked "how do you ship it?" says "deploy and A/B test".',
  symptoms: ['No shadow mode', 'Rider-level A/B in a marketplace', 'No guardrails or kill switch'],
  rootCause: 'Missing the org/rollout dimension of staff work.',
  impact: 'Downlevelled: "great senior engineer".',
  solutions: [
    { name: 'Replay → shadow → switchback → ramp', how: 'Name each stage with its exit criteria and the guardrail metrics.', pros: ['Shows experience with risk'], cons: ['Takes time to explain — keep it to 60 s'], when: 'Any algorithm or migration question.' },
  ],
  takeaway: 'At staff level, "how do we get there safely" is part of the design.',
})}

${c.quiz([
  { q: 'A driver\'s pings are all rejected as "stale" after their phone\'s clock was corrected backwards. What\'s the robust ordering mechanism?', options: ['Compare device timestamps more strictly', 'Per-session monotonic sequence numbers, with device time only sanity-checked against server receive time', 'Use server receive time only and drop out-of-order packets', 'Ask drivers to enable automatic time'], answer: 1, explain: 'Device clocks are untrusted and jump. Sequence numbers give ordering within a session. Server time anchors staleness.' },
  { q: 'Why is rider-level A/B testing of a matching change biased?', options: ['Sample sizes are too small', 'Treatment and control share the same driver supply, so treatment effects spill over to control (interference)', 'Riders notice the change', 'Matching is deterministic'], answer: 1, explain: 'SUTVA is violated. Switchbacks randomise whole markets over time slices.' },
  { q: 'With 3 active-active regions, what is the maximum steady-state utilisation per region that still survives one region loss (ignoring other margins)?', options: ['33%', '50%', '67%', '90%'], answer: 2, explain: '(N−1)/N = 2/3.' },
  { q: 'Payment call times out. The correct next step?', options: ['Mark failed and charge again with a new key', 'Retry or query with the same idempotency key — outcome is unknown, not failed', 'Refund the rider', 'Ask the driver to collect cash'], answer: 1, explain: 'A timeout means the outcome is unknown. A stable idempotency key makes the retry safe.' },
  { q: 'ETA slows 5× and callers at three layers each retry 3 times. Worst-case load amplification?', options: ['3×', '9×', '27×', '5×'], answer: 2, explain: '3 × 3 × 3 = 27×. Retry at one layer, with a budget.' },
  { q: 'Which is the true guarantee against double dispatch across matcher shards?', options: ['Geographic partition ownership', 'A CAS on the driver\'s record in a store sharded by driver_id, with fencing epochs', 'A Redis lock with TTL', 'Sticky sessions'], answer: 1, explain: 'There is exactly one serialisation point per driver. Leases are an optimisation; epochs fence stale owners.' },
])}

${c.takeaways([
  'Staff answers = mechanism + invariant + numbers + failure modes + rollout/operations + people.',
  'Debugging questions: walk the pipeline, gather evidence per stage, then generalise the fix into a metric or alert.',
  'Correctness lives in single-key serialisation points (CAS, idempotency keys, ledgers), never in caches or partitions.',
  'Marketplace changes need switchbacks; migrations need dual-write → verify → shadow → ramp → cleanup.',
  'Cost and operability are design inputs, not afterthoughts.',
])}
`;

      /* ---------- question bank filter ---------- */
      const $ = (s) => root.querySelector(s);
      const fArea = $('#shq-area'), fDiff = $('#shq-diff'), fSearch = $('#shq-search');
      function applyFilter() {
        const a = fArea.value, d = fDiff.value, s = fSearch.value.trim().toLowerCase();
        let n = 0;
        root.querySelectorAll('.shq-card').forEach((el) => {
          const ok = (!a || el.dataset.area === a) && (!d || el.dataset.diff === d) && (!s || el.dataset.text.indexOf(s) >= 0);
          el.classList.toggle('shq-hidden', !ok);
          if (ok) n++;
        });
        root.querySelectorAll('.shq-sec').forEach((sec) => sec.classList.toggle('shq-hidden', !sec.querySelector('.shq-card:not(.shq-hidden)')));
        $('#shq-count').textContent = n + ' shown';
      }
      fArea.addEventListener('change', applyFilter);
      fDiff.addEventListener('change', applyFilter);
      fSearch.addEventListener('input', applyFilter);
      let expanded = false;
      $('#shq-expand').addEventListener('click', (e) => {
        expanded = !expanded;
        root.querySelectorAll('.shq-sec details').forEach((d) => { d.open = expanded; });
        e.target.textContent = expanded ? 'Collapse all answers' : 'Expand all answers';
      });
      root.querySelectorAll('[data-goto]').forEach((a) => a.addEventListener('click', (e) => {
        e.preventDefault();
        const t = root.querySelector('#' + a.dataset.goto);
        if (t && t.scrollIntoView) t.scrollIntoView({ behavior: 'smooth' });
      }));

      /* ---------- flashcards ---------- */
      let fc = fcLoad();
      let offset = 0;
      let cur = null, revealed = false;
      const now = () => Date.now() + offset;
      const setStat = (id, v) => { const el = root.querySelector('#' + id + ' .stat-value'); if (el) el.textContent = v; };
      function pool() {
        const a = $('#fc-area').value, d = $('#fc-diff').value;
        return QS.filter((x) => (!a || x.a === a) && (!d || x.d === d));
      }
      function nextCard() {
        const p = pool(), t = now();
        const due = p.filter((x) => fc.cards[x.id] && fc.cards[x.id].due <= t).sort((x, y) => fc.cards[x.id].due - fc.cards[y.id].due);
        if (due.length) return due[0];
        const fresh = p.filter((x) => !fc.cards[x.id]);
        if (fresh.length) return fresh[0];
        if ($('#fc-ahead').checked) {
          const rest = p.slice().sort((x, y) => fc.cards[x.id].due - fc.cards[y.id].due);
          return rest[0] || null;
        }
        return null;
      }
      function fcStats() {
        const p = pool(), t = now();
        let due = 0, nw = 0, learn = 0, mature = 0;
        const buckets = [0, 0, 0, 0, 0, 0];
        p.forEach((x) => {
          const s = fc.cards[x.id];
          if (!s) { nw++; buckets[0]++; return; }
          if (s.due <= t) due++;
          if (s.ivl < 1) { learn++; buckets[1]++; } else if (s.ivl < 3) buckets[2]++; else if (s.ivl < 7) buckets[3]++; else if (s.ivl < 21) buckets[4]++; else { mature++; buckets[5]++; }
        });
        const lg = fc.log, tot = lg.again + lg.hard + lg.good + lg.easy;
        setStat('fc-total', p.length);
        setStat('fc-due', due);
        setStat('fc-new', nw);
        setStat('fc-learn', learn);
        setStat('fc-mature', mature);
        setStat('fc-ret', tot ? Math.round(((tot - lg.again) / tot) * 100) + '%' : '—');
        sim.barChart($('#fc-chart'), { labels: ['new', 'learning', '1–3d', '3–7d', '7–21d', '21d+'], values: buckets, colors: ['#64748b', '#f59e0b', '#38bdf8', '#818cf8', '#a78bfa', '#22c55e'], fmt: (v) => String(Math.round(v)) });
      }
      function fcRender() {
        cur = nextCard();
        revealed = false;
        const box = $('#fc-card'), gr = $('#fc-grades');
        if (!cur) {
          box.innerHTML = `<p class="fc-front">🎉 Nothing due in this filter.</p><p class="muted">Come back later, change the filter, tick "Study ahead", or use "Time travel" to simulate tomorrow.</p>`;
          gr.innerHTML = '';
          fcStats();
          return;
        }
        const area = AREAS.find((a) => a[0] === cur.a)[1];
        const st = fc.cards[cur.id];
        box.innerHTML = `<div class="small muted"><span class="mono">${cur.id}</span> · ${area} · ${cur.d} · ${st ? 'review #' + (st.reps + 1) : 'new card'}</div><p class="fc-front">${cur.q}</p><div id="fc-back"></div>`;
        gr.innerHTML = `<button class="btn" id="fc-show">Show answer (Space)</button>`;
        $('#fc-show').addEventListener('click', reveal);
        fcStats();
      }
      function reveal() {
        if (!cur || revealed) return;
        revealed = true;
        $('#fc-back').innerHTML = `<div class="fc-back"><b>Must hit:</b><ul>${cur.m.map((m) => `<li>${m}</li>`).join('')}</ul>${c.details('Full model answer', cur.ans, false)}<p class="small"><b>Traps:</b> ${cur.t.join(' · ')}</p></div>`;
        CA.hydrate($('#fc-back'));
        const t = now(), st = fc.cards[cur.id];
        const g = ['again', 'hard', 'good', 'easy'];
        const tone = { again: 'btn-danger', hard: '', good: 'btn-primary', easy: '' };
        $('#fc-grades').innerHTML = g.map((k, i) => `<button class="btn ${tone[k]}" data-grade="${k}">${i + 1}. ${k[0].toUpperCase() + k.slice(1)} · ${human(schedule(st, k, t).due - t)}</button>`).join('');
        root.querySelectorAll('[data-grade]').forEach((b) => b.addEventListener('click', () => grade(b.dataset.grade)));
      }
      function grade(g) {
        if (!cur || !revealed) return;
        fc.cards[cur.id] = schedule(fc.cards[cur.id], g, now());
        fc.log[g]++;
        fcSave(fc);
        fcRender();
      }
      ['#fc-area', '#fc-diff', '#fc-ahead'].forEach((s) => $(s).addEventListener('change', fcRender));
      $('#fc-skip').addEventListener('click', () => { offset += DAY; fcRender(); });
      $('#fc-reset').addEventListener('click', () => {
        if (!window.confirm('Reset all flashcard progress?')) return;
        fc = { cards: {}, log: { again: 0, hard: 0, good: 0, easy: 0 } };
        offset = 0;
        fcSave(fc);
        fcRender();
      });
      const labEl = $('#fc-card').closest('.lab') || $('#fc-card').parentElement;
      labEl.setAttribute('tabindex', '0');
      labEl.addEventListener('keydown', (e) => {
        if (e.target.tagName === 'INPUT' || e.target.tagName === 'SELECT') return;
        if (e.key === ' ') { e.preventDefault(); reveal(); } else if (revealed && '1234'.indexOf(e.key) >= 0 && e.key.length === 1) grade(['again', 'hard', 'good', 'easy'][+e.key - 1]);
      });
      fcRender();

      /* ---------- incidents ---------- */
      const results = {};
      let inc = null;
      function board() {
        $('#inc-board').innerHTML = c.table(['Incident', 'Status', 'Steps (optimal)', 'Wrong guesses', 'Score'], INCIDENTS.map((x, i) => {
          const r = results[i];
          return [x.title, r ? (r.solved ? '✅ solved' : '…in progress') : '—', r ? r.steps + ' (' + x.ideal + ')' : '—', r ? String(r.wrong) : '—', r && r.solved ? `<b>${r.score}</b>` : '—'];
        }));
      }
      function score(r, x) {
        return Math.max(0, 100 - 6 * Math.max(0, r.steps - x.ideal) - 6 * r.noise - 25 * r.wrong);
      }
      function startInc(i) {
        const x = INCIDENTS[i];
        const rng = sim.rng(i * 31 + 7);
        const order = x.causes.map((cz, k) => ({ cz, k, r: rng() })).sort((a, b) => a.r - b.r);
        inc = { i, x, steps: 0, noise: 0, wrong: 0, used: {}, solved: false, order };
        results[i] = { steps: 0, wrong: 0, solved: false };
        $('#inc-stage').innerHTML = `
          ${c.callout('warn', '🚨 ' + x.title, x.page)}
          ${c.stats(x.dash)}
          <h3>Diagnostic actions</h3>
          <div class="inc-acts">${x.actions.map((a, k) => ({ a, k, r: rng() })).sort((p, q) => p.r - q.r).map(({ a, k }) => `<button class="btn btn-sm" data-act="${k}">${a.label}</button>`).join('')}</div>
          <h3>Evidence log</h3>
          <div id="inc-log"><p class="muted small">No evidence yet — pick an action.</p></div>
          <h3>Declare root cause</h3>
          <div class="inc-causes">${order.map((o) => `<button class="btn btn-sm" data-cause="${o.k}">${o.cz.t}</button>`).join('')}</div>
          <div id="inc-result"></div>`;
        root.querySelectorAll('[data-act]').forEach((b) => b.addEventListener('click', () => act(+b.dataset.act, b)));
        root.querySelectorAll('[data-cause]').forEach((b) => b.addEventListener('click', () => declare(+b.dataset.cause, b)));
        board();
      }
      function act(k, btn) {
        if (!inc || inc.solved || inc.used[k]) return;
        const a = inc.x.actions[k];
        inc.used[k] = true;
        inc.steps++;
        if (!a.useful) inc.noise++;
        btn.classList.add('inc-used');
        btn.disabled = true;
        const log = $('#inc-log');
        if (inc.steps === 1) log.innerHTML = '';
        log.insertAdjacentHTML('beforeend', `<div class="inc-ev ${a.useful ? '' : 'noise'}"><b>#${inc.steps} ${a.label}</b><br>${a.ev}</div>`);
        results[inc.i].steps = inc.steps;
        board();
      }
      function declare(k, btn) {
        if (!inc || inc.solved) return;
        const cz = inc.x.causes[k];
        const out = $('#inc-result');
        if (inc.steps === 0) {
          out.innerHTML = c.callout('warn', 'Gather evidence first', 'Staff engineers don\'t guess root causes without evidence. Take at least one diagnostic action.');
          return;
        }
        if (!cz.ok) {
          inc.wrong++;
          results[inc.i].wrong = inc.wrong;
          btn.disabled = true;
          btn.classList.add('inc-used');
          out.innerHTML = c.callout('danger', 'Not the root cause (−25)', 'The evidence doesn\'t support this. Look at which stage actually fails, and keep gathering.');
          board();
          return;
        }
        inc.solved = true;
        const s = score(inc, inc.x);
        Object.assign(results[inc.i], { solved: true, score: s, steps: inc.steps, wrong: inc.wrong });
        const optimal = inc.x.actions.filter((a) => a.useful).map((a) => a.label);
        out.innerHTML = `${c.callout('tip', `Root cause found — score ${s}/100`, `Steps: ${inc.steps} (optimal ≈ ${inc.x.ideal}), low-value actions: ${inc.noise}, wrong guesses: ${inc.wrong}.`)}
          ${c.callout('info', 'Mitigation & prevention', inc.x.fix)}
          <p class="small"><b>High-value actions:</b> ${optimal.join(' → ')}</p>`;
        root.querySelectorAll('[data-act]').forEach((b) => { b.disabled = true; });
        board();
      }
      root.querySelectorAll('[data-inc]').forEach((b) => b.addEventListener('click', () => startInc(+b.dataset.inc)));
      board();
      startInc(0);
    },
  });
})();
