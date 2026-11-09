(function () {
  const { c, sim } = CA;
  const L = (id, t) => `<a href="#/${id}">${t || id}</a>`;

  const PROMPTS = [
    {
      key: 'uber', title: 'Design Uber (ride-hailing, end to end)',
      ask: 'Design a ride-hailing service like Uber: riders request rides, nearby drivers are matched, both see each other live, the trip is priced and paid.',
      numbers: '~20M trips/day (≈230/s avg, ~700/s peak) · ~1M drivers online at peak → ~250K location pings/s · ~7K quotes/s · ~5M concurrent connections.',
      must: ['Location ingestion off the OLTP path', 'Geo index (H3/S2) + sharding', 'Matching with a no-double-dispatch invariant', 'Trip state machine + outbox', 'Push gateway', 'Idempotent payments', 'Multi-region story'],
      deep: ['Matching correctness (CAS + fencing)', 'Geo index sharding & hot cells', 'Region failover with in-flight trips'],
      links: ['high-level-architecture', 'matching-dispatch', 'geospatial-indexing'],
    },
    {
      key: 'eats', title: 'Design Uber Eats dispatch',
      ask: 'Design courier dispatch for food delivery: restaurants prepare orders, couriers pick up and deliver; minimise food wait and courier idle time.',
      numbers: 'Assume ~10M orders/day, peaks at lunch/dinner ~2–3× average; ~300K couriers online at peak; prep times 5–40 min.',
      must: ['Three-sided marketplace (eater, restaurant, courier)', 'Prep-time prediction drives dispatch timing', 'Batching/stacking multiple orders per courier', 'Re-dispatch on courier cancel', 'ETA to restaurant vs. food-ready time', 'Order state machine & payments'],
      deep: ['When to dispatch (just-in-time vs early)', 'Order batching as a VRP', 'Handling restaurant delays'],
      links: ['matching-dispatch', 'eta-routing-maps', 'data-ml-platform'],
    },
    {
      key: 'pool', title: 'Design Lyft-style pooling (shared rides)',
      ask: 'Design shared rides: multiple riders going in similar directions share a vehicle with bounded detours, at a discount.',
      numbers: 'Assume pooling is ~10–20% of requests in big cities; up to 3–4 riders per vehicle; max detour ~+10 min (assumption).',
      must: ['Insertion of new rider into existing routes', 'Detour/wait constraints and guarantees', 'Longer batch windows', 'Per-vehicle route ownership (CAS)', 'Pricing linked to expected detour', 'Fallback to solo when no match'],
      deep: ['Insertion heuristics + ETA calls budget', 'Consistency of route plans under concurrent inserts', 'Fairness to first rider'],
      links: ['matching-dispatch', 'eta-routing-maps', 'surge-pricing'],
    },
    {
      key: 'loc', title: 'Design driver location tracking only',
      ask: 'Design the system that ingests driver locations, answers "drivers near X", and streams a driver\'s position to their rider.',
      numbers: '~1M drivers online at peak, ping every 4 s → 250K writes/s, ~50 MB/s; nearby queries ~10–50K/s.',
      must: ['Why not a relational DB with lat/lng index', 'Stateless ingestion + validation', 'In-memory geo index with TTL', 'Cell-based sharding + hot cells', 'Kafka for history/analytics', 'Rider tracking fan-out', 'Adaptive ping rates'],
      deep: ['Geohash vs H3 vs quadtree', 'Shard boundaries & moving drivers', 'Clock skew / out-of-order pings'],
      links: ['location-ingestion', 'geospatial-indexing', 'realtime-communication'],
    },
    {
      key: 'surge', title: 'Design surge (dynamic) pricing',
      ask: 'Design the system that computes area-based price multipliers from supply and demand, and applies them to quotes consistently.',
      numbers: 'Inputs: 250K pings/s + request/app-open events; ~thousands of active cells per big city; recompute every 30–60 s; ~7K quotes/s.',
      must: ['Streaming aggregation by H3 cell & window', 'Smoothing (spatial/temporal), caps', 'Versioned multiplier table pushed to quote service', 'Quote locks price with TTL', 'Staleness fallback', 'Experimentation & guardrails'],
      deep: ['Resolution choice', 'Consistency between quote and charge', 'Poison messages / late data'],
      links: ['surge-pricing', 'caching-and-queues', 'data-ml-platform'],
    },
    {
      key: 'trip', title: 'Design the trip service for 1M req/s',
      ask: 'Design the trip service (create, transition, read trip state) so it serves 1M requests/s globally with strong per-trip correctness.',
      numbers: 'Writes: ~10³–10⁴ transitions/s; reads dominate (status polls, history, internal services) → ~1M req/s total, ~99% reads (assumption).',
      must: ['Read/write split and why reads dominate', 'Sharding key = trip_id; logical shards', 'Caching trip state with invalidation from change stream', 'Push instead of polling', 'State machine CAS + outbox', 'Hot-shard handling and resharding'],
      deep: ['Read-your-writes with caches/replicas', 'Resharding without downtime', 'Reducing read load at source'],
      links: ['trip-lifecycle', 'database-scaling', 'caching-and-queues'],
    },
    {
      key: 'failover', title: 'Design multi-region failover for ride-hailing',
      ask: 'Design the system so a full region failure is survivable: riders keep requesting and in-flight trips continue.',
      numbers: '~800K concurrent trips at peak; 3–4 regions; RTO target ~minutes; RPO ~0 for trips (assumption).',
      must: ['Home region per city; routing', 'Replication of trip state & RPO trade-offs', 'Soft-state rebuild (geo index, sockets)', 'Split-brain prevention (quorum, fencing)', 'Headroom (N−1)/N', 'Drills and failback'],
      deep: ['In-flight trip continuity', 'Split brain', 'Testing failover safely'],
      links: ['multi-region-failover', 'reliability-observability'],
    },
  ];

  /* Phase plan for 45 min; scaled proportionally for other durations. */
  const PHASES = [
    { key: 'scope', name: 'Requirements & scope', min: 5, say: 'Let\'s start. What would you like to clarify?', produce: ['Functional scope in/out', 'Non-functionals per domain (latency, consistency, availability)', 'Scale assumptions stated, not asked'] },
    { key: 'est', name: 'Estimates', min: 5, say: 'Any numbers that will drive the design?', produce: ['Peak QPS for the 2–3 hottest paths', 'Storage/bandwidth order of magnitude', 'One conclusion per number ("so location can\'t go to the DB")'] },
    { key: 'api', name: 'API & data model', min: 5, say: 'What do the main APIs and entities look like?', produce: ['3–6 key APIs with idempotency keys', 'Core entities + sharding keys', 'Which store for which data'] },
    { key: 'hld', name: 'High-level design', min: 10, say: 'Walk me through the architecture.', produce: ['Diagram with sync vs async edges', 'Walk one request end to end', 'Name the invariant(s)'] },
    { key: 'deep', name: 'Deep dives', min: 15, say: 'Let\'s go deeper. Where do you think the hard parts are?', produce: ['Propose 2 deep dives yourself', 'Numbers + trade-offs + failure modes', 'Rollout/operability per dive'] },
    { key: 'wrap', name: 'Wrap-up: bottlenecks, failures, evolution', min: 5, say: 'We have a few minutes left. What would you do next?', produce: ['Top risks & mitigations', 'What changes at 10×', 'Summary in 60 seconds'] },
  ];

  const CURVEBALLS = [
    { key: 'nyc', text: 'Interviewer: "Big news — NYC traffic triples starting tomorrow. What breaks first?"',
      strong: '<p>Clarify: 3× requests and drivers, or just requests? Then walk the city-scoped bottlenecks: <b>geo shards</b> owning Manhattan cells (split hot cells, read replicas), <b>matcher partitions</b> (split by area; batching cost grows superlinearly), <b>Kafka partitions</b> if keyed by area, <b>push gateways</b> in the home region, <b>surge job</b> parallelism. Stateless tiers autoscale; DB writes scale ~3× of a small number. Say how you\'d know: per-shard CPU, per-city time-to-match, CAS failure rate. Mitigate now: pre-split, load test at 4×, consider moving NYC to its own cell.</p>',
      cat: ['scaling', 'failure'] },
    { key: 'kafka', text: 'Interviewer: "The Kafka cluster in the primary region is down. What still works?"',
      strong: '<p>Separate critical paths from async ones. Request → match → offer → trip transition should <b>not</b> depend on Kafka synchronously (DriverState CAS + trip DB). Degrades: rider live tracking (if it\'s Kafka-fed), surge (falls back to last-known multipliers with decay), analytics, notifications via outbox (outbox rows accumulate in DB and replay when Kafka returns — that\'s the outbox benefit). Producers buffer briefly then drop location history (soft). Watch the outbox table growth and replay rate on recovery to avoid a thundering herd.</p>',
      cat: ['failure', 'hld'] },
    { key: 'residency', text: 'Interviewer: "A regulator now requires that this country\'s user data stays in-country."',
      strong: '<p>Classify data (PII, trips, location, payments). Deploy an in-country cell as home for those users; residency-aware routing by account country; global services (identity, payments, ML features) either regionalised or receive only pseudonymised data. Failover target must be in-country too (second zone/provider) or accept lower availability — call out that trade-off explicitly. Analytics only from aggregated/anonymised exports. Add lineage tooling and a compliance review gate.</p>',
      cat: ['tradeoffs', 'operability'] },
    { key: 'psp', text: 'Interviewer: "The payment provider is timing out on 20% of calls."',
      strong: '<p>Payments are off the trip critical path: trips complete, charges queue. Timeout = <b>unknown</b>, not failed: retry with the <b>same idempotency key</b> and backoff behind a circuit breaker. Route new authorisations to a secondary PSP if available. Tighten risk rules for untrusted riders. Afterwards: drain backlog rate-limited, reconcile ledger vs PSP settlement to catch duplicates.</p>',
      cat: ['failure', 'deep'] },
    { key: 'matcher', text: 'Interviewer: "A matcher shard dies mid-offer. What happens to the riders and drivers it was handling?"',
      strong: '<p>Nothing correctness-critical lives only in matcher memory: open requests in a durable log, reservations in DriverState with TTL, offers in an offer log. Lease expires (~5–10 s) → new owner with epoch+1 reloads, re-arms timers, continues; any late write from the old owner is fenced by epoch. Leaked reservations expire by TTL. User impact: a few seconds extra wait; an offer may vanish from a driver\'s screen. Measure: failover time, orphaned reservations.</p>',
      cat: ['failure', 'deep'] },
    { key: 'budget', text: 'Interviewer: "Finance says infra budget is cut 30% next quarter. What do you change?"',
      strong: '<p>Attribute cost first (per trip, per component). Levers: right-sizing/bin-packing, failover headroom strategy (3 regions at 67% vs 2 at 50%, or degrade non-critical tiers during failover), adaptive ping rates, data retention/tiering, observability cardinality and sampling, cross-AZ traffic. Protect SLOs with guardrails and ship changes progressively. Name what you would <b>not</b> cut (redundancy for trip state, payments correctness).</p>',
      cat: ['tradeoffs', 'scaling'] },
    { key: 'geostate', text: 'Interviewer: "The whole geo index cluster restarts and loses all state. Now what?"',
      strong: '<p>It\'s soft state: drivers ping every ~4 s, so the index refills within 1–2 ping intervals. During that window: matching sees few candidates → hold requests briefly / widen radius / show "finding drivers". Protect against the restart stampede (all shards cold + full ping load) with admission control. Optionally warm from the Kafka location topic (last N seconds). Correctness unaffected because DriverState is the source of truth.</p>',
      cat: ['failure', 'deep'] },
    { key: 'eta', text: 'Interviewer: "Product wants 90% of pickup ETAs within 1 minute of actual. How?"',
      strong: '<p>Define the metric precisely (absolute error at quote vs at accept; segment by city/time). Measure today\'s error distribution. Levers: fresher live traffic speeds from fleet GPS, map-data fixes (pickup spots, entrances), ML residual correction on routing ETA (DeepETA-style), better driver-position freshness near pickup. Note trade-off: bias toward slight over-estimation reduces complaints but costs conversion. Ship with switchback tests since ETA feeds matching and pricing.</p>',
      cat: ['tradeoffs', 'deep'] },
  ];

  /* Rubric: weights sum to 100. Items carry module links for recommendations. */
  const RUBRIC = [
    { key: 'scope', name: 'Scoping & requirements', w: 8, items: [
      ['Stated in/out of scope explicitly within ~5 minutes', 'requirements-estimation'],
      ['Set non-functionals per domain (consistency/latency/availability differ)', 'requirements-estimation'],
      ['Stated assumptions instead of asking a long list of questions', 'mock-interview-simulator'],
    ] },
    { key: 'est', name: 'Estimation', w: 8, items: [
      ['Computed peak QPS for the hottest paths (labelled assumptions)', 'requirements-estimation'],
      ['Derived at least one design decision from a number', 'requirements-estimation'],
      ['Sized a stateful tier (connections, RAM, storage)', 'scaling-journey'],
    ] },
    { key: 'api', name: 'API & data model', w: 8, items: [
      ['Key APIs with idempotency keys and versions', 'api-data-model'],
      ['Sharding keys chosen from access patterns', 'database-scaling'],
      ['Matched store type to data (soft state vs OLTP vs ledger vs lake)', 'database-scaling'],
    ] },
    { key: 'hld', name: 'High-level design', w: 12, items: [
      ['Clear diagram with sync vs async edges', 'high-level-architecture'],
      ['Walked one request end to end', 'high-level-architecture'],
      ['Kept heavy/async work off the hot path (stream, outbox)', 'caching-and-queues'],
    ] },
    { key: 'deep', name: 'Deep-dive depth', w: 16, items: [
      ['Proposed the deep dives yourself (drove the interview)', 'deep-dive-interviews', true],
      ['Named the core invariant and how it is enforced (CAS, fencing, idempotency)', 'matching-dispatch'],
      ['Went two levels deeper under pushback without hand-waving', 'staff-hard-questions'],
      ['Used concrete mechanisms (H3 k-rings, leases, outbox, sagas) correctly', 'geospatial-indexing'],
    ] },
    { key: 'tradeoffs', name: 'Trade-offs', w: 12, items: [
      ['Compared ≥ 2 options with when-you\'d-pick-each', 'high-level-architecture'],
      ['Tied trade-offs to product/business impact', 'surge-pricing'],
      ['Discussed cost explicitly', 'staff-hard-questions', true],
    ] },
    { key: 'failure', name: 'Failure modes', w: 12, items: [
      ['Covered component failure (matcher/shard/DB) with recovery', 'reliability-observability'],
      ['Covered overload (shedding, retry storms, backpressure)', 'reliability-observability'],
      ['Covered region failure / split brain', 'multi-region-failover'],
    ] },
    { key: 'scaling', name: 'Scaling', w: 8, items: [
      ['Explained what breaks at the next order of magnitude', 'scaling-journey'],
      ['Handled skew/hot spots (cells, shards, partitions)', 'geospatial-indexing'],
      ['Multi-region capacity/headroom reasoning', 'multi-region-failover'],
    ] },
    { key: 'ops', name: 'Operability & rollout', w: 8, items: [
      ['Defined SLIs/SLOs and how you\'d alert', 'reliability-observability'],
      ['Rollout/migration plan (shadow, ramp, kill switch, switchback)', 'staff-hard-questions', true],
      ['Mentioned org/team impact or ownership', 'uber-architecture-evolution', true],
    ] },
    { key: 'comms', name: 'Communication & leadership', w: 8, items: [
      ['Stated a time plan and stayed roughly on it', 'mock-interview-simulator'],
      ['Checked in with the interviewer at transitions', 'mock-interview-simulator'],
      ['Handled curveballs/unknowns calmly with reasoning', 'deep-dive-interviews'],
      ['Closed with a crisp summary of risks and next steps', 'mock-interview-simulator'],
    ] },
  ];

  const NOTES_KEY = 'uber-sd-mock-notes';
  const HIST_KEY = 'uber-sd-mock-history';
  const lsGet = (k, d) => { try { const v = localStorage.getItem(k); return v == null ? d : v; } catch (e) { return d; } };
  const lsSet = (k, v) => { try { localStorage.setItem(k, v); } catch (e) { /* ignore */ } };
  const mmss = (s) => { s = Math.max(0, Math.round(s)); return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0'); };

  function rubricScore(checked) {
    let total = 0;
    const per = {};
    RUBRIC.forEach((cat) => {
      const n = cat.items.length;
      const got = cat.items.filter((_, i) => checked[cat.key + ':' + i]).length;
      per[cat.key] = got / n;
      total += cat.w * (got / n);
    });
    const ssItems = [];
    RUBRIC.forEach((cat) => cat.items.forEach((it, i) => { if (it[2]) ssItems.push(!!checked[cat.key + ':' + i]); }));
    const ssHit = ssItems.filter(Boolean).length;
    const score = Math.round(total);
    let level;
    if (score >= 85 && ssHit >= 3) level = 'Senior Staff signals';
    else if (score >= 70) level = 'Staff';
    else if (score >= 50) level = 'Senior';
    else level = 'Below senior bar (keep practising)';
    return { score, per, level, ssHit, ssTotal: ssItems.length };
  }


  const QUIZ = [
    { q: 'Peak driver location writes for ~1M online drivers pinging every 4 s are about:', options: ['2.5K/s', '25K/s', '250K/s', '2.5M/s'], answer: 2, explain: '1M / 4 s = 250K writes/s. That is why pings go to an in-memory index plus a stream, not the OLTP database.' },
    { q: 'Why is the live geo index NOT the source of truth for driver availability?', options: ['It is too slow', 'It is eventually consistent soft state; reservations need a linearizable per-driver CAS', 'It cannot store IDs', 'It is only for analytics'], answer: 1, explain: 'Stale index entries cost latency (a CAS fails and you try the next candidate). Correctness lives in DriverState.' },
    { q: 'H3 k-ring of radius k contains how many cells (ignoring pentagons)?', options: ['k²', '6k', '3k² + 3k + 1', '2k + 1'], answer: 2, explain: 'Rings of 6, 12, 18… around the centre: 1 + 6(1+…+k) = 3k² + 3k + 1.' },
    { q: 'A deposed matcher wakes from a GC pause and tries to reserve a driver. What stops it?', options: ['The load balancer', 'A fencing epoch checked by the DriverState store', 'TCP timeouts', 'The driver app'], answer: 1, explain: 'Leases are not enough on their own. The store rejects writes that carry a stale epoch.' },
    { q: 'Batched matching is MOST valuable when:', options: ['Supply is abundant', 'Supply is constrained and requests cluster', 'There is only one request', 'ETA service is down'], answer: 1, explain: 'With plenty of supply, greedy is close to optimal. Under scarcity, global assignment avoids stranding riders.' },
    { q: 'The correct reaction to a PSP timeout on capture is:', options: ['Charge again with a new idempotency key', 'Treat the outcome as unknown; retry or query with the SAME key', 'Refund immediately', 'Cancel the trip'], answer: 1, explain: 'A stable idempotency key makes retries safe, and reconciliation catches anomalies.' },
    { q: 'What does the transactional outbox solve?', options: ['Slow queries', 'Atomically recording a state change and the event that announces it', 'Cache invalidation', 'Leader election'], answer: 1, explain: 'The event row is written in the same local transaction. A relay or CDC publishes it at-least-once.' },
    { q: 'Best sharding key for the trip store?', options: ['city_id', 'created_at', 'trip_id (with secondary index tables by rider/driver)', 'driver rating'], answer: 2, explain: 'Uniform and single-shard for transitions. Sharding by city makes NYC a hot shard.' },
    { q: 'Read-your-writes with async replicas is best achieved by:', options: ['Synchronous replication everywhere', 'Serving reads from replicas that have applied the client\'s last write position (or primary)', 'Longer cache TTLs', 'Client retries'], answer: 1, explain: 'Session tokens / LSN-based routing. A short "read from primary after write" window is the simpler alternative.' },
    { q: 'With 4 active-active regions, each region should run at most about what fraction of capacity to survive one region loss?', options: ['25%', '50%', '75%', '100%'], answer: 2, explain: '(N−1)/N = 3/4, before adding surge margins.' },
    { q: 'Split brain between two regions is best prevented by:', options: ['Shorter timeouts', 'A quorum/witness across ≥3 locations granting leases with fencing epochs', 'Bigger links', 'DNS TTL of 0'], answer: 1, explain: 'Two parties can\'t tell "peer dead" from "link down". A third vote breaks the tie.' },
    { q: 'Three layers each retry 3 times. Worst-case amplification on the bottom service?', options: ['3×', '6×', '9×', '27×'], answer: 3, explain: '3 × 3 × 3. Retry at one layer, with budgets, jitter and deadlines.' },
    { q: 'Under overload, which should be shed LAST?', options: ['Analytics events', 'Home-screen nearby cars', 'Ride history', 'In-trip state transitions and offers'], answer: 3, explain: 'Protect in-flight trips first, then new requests. Browsing and analytics go first.' },
    { q: 'Why are rider-level A/B tests biased for matching changes?', options: ['Riders talk to each other', 'Treatment and control compete for the same drivers (interference)', 'Too few riders', 'Matching is random'], answer: 1, explain: 'Switchback tests randomise region × time so the whole market is in one arm.' },
    { q: 'Surge multipliers per cell should reach quote servers via:', options: ['A DB query per quote', 'A versioned table pushed/refreshed in memory, with a quote locking its version', 'Computing surge per request', 'Client-side calculation'], answer: 1, explain: 'In-memory lookups cost almost nothing. Versioning keeps the quoted price and the charged price consistent.' },
    { q: 'A reconnect storm after a gateway deploy is mostly prevented by:', options: ['Larger instances', 'Draining with jittered reconnect hints, client full-jitter backoff, and handshake admission control', 'Disabling TLS', 'Long polling'], answer: 1, explain: 'Spread the reconnects out in time, and make each reconnect cheap with session resumption.' },
    { q: 'Device timestamps on location pings should be used for:', options: ['Ordering pings across a clock change', 'Fare duration', 'Analysis only, sanity-checked against server time; order by per-session sequence numbers', 'Trip start time'], answer: 2, explain: 'Device clocks jump and can be manipulated. Server time and sequence numbers are authoritative.' },
    { q: 'Multi-window burn-rate alerts are preferred because they:', options: ['Fire on any single error', 'Catch fast and slow SLO budget burns with fewer false pages', 'Need no SLO', 'Are cheaper to store'], answer: 1, explain: 'For example, a fast window (1 h) catches outages and a slow window (6 h) catches gradual degradations.' },
    { q: 'Zero-downtime migration of the trip store follows:', options: ['Big-bang weekend cutover', 'Dual-write → backfill → verify → shadow reads → ramped cutover → cleanup', 'Stop writes, copy, restart', 'Rewrite all services at once'], answer: 1, explain: 'Each phase has a single source of truth and a rollback point.' },
    { q: 'Uber\'s DOMA primarily addressed:', options: ['GPS accuracy', 'Microservice sprawl, by grouping services into domains with gateways, layers and extensions', 'Payment fraud', 'Map rendering'], answer: 1, explain: 'Domain-Oriented Microservice Architecture cut coupling and sped up change across thousands of services.' },
  ];

  CA.register({
    id: 'mock-interview-simulator',
    section: 'interview',
    order: 230,
    title: 'Timed Mock Interview Simulator',
    level: 'Expert',
    minutes: 75,
    labs: 3,
    tags: ['interview', 'mock', 'timer', 'rubric', 'curveballs', 'staff', 'calibration'],
    summary: 'A timed 45-minute mock interview with 7 prompt variants, phase timers and random curveballs, and persistent notes. A weighted staff rubric calibrates your level and recommends modules. Also: senior vs staff expectations, time management, communication templates, and a 20-question final exam.',
    render(root, ctx) {
      const savedNotes = lsGet(NOTES_KEY, '');
      root.innerHTML = `
<style>
.m-mock-interview-simulator .mk-grid { display: grid; grid-template-columns: 1.3fr 1fr; gap: 14px; }
@media (max-width: 900px) { .m-mock-interview-simulator .mk-grid { grid-template-columns: 1fr; } }
.m-mock-interview-simulator .mk-panel { border: 1px solid var(--border); border-radius: 12px; padding: 12px 14px; background: var(--bg2); }
.m-mock-interview-simulator .mk-clock { font-family: var(--mono); font-size: 2.2em; font-weight: 800; letter-spacing: 0.04em; }
.m-mock-interview-simulator .mk-over { color: var(--bad); }
.m-mock-interview-simulator .mk-phases { list-style: none; padding: 0; margin: 8px 0; }
.m-mock-interview-simulator .mk-phases li { display: grid; grid-template-columns: 22px 1fr 110px; gap: 6px; padding: 4px 6px; border-radius: 6px; font-size: 0.9em; }
.m-mock-interview-simulator .mk-phases li.cur { background: #12203d; font-weight: 700; }
.m-mock-interview-simulator .mk-phases li.done { color: var(--muted); }
.m-mock-interview-simulator .mk-cb { border: 1px solid var(--warn); border-radius: 10px; padding: 10px 12px; margin: 8px 0; background: #2a2108; }
.m-mock-interview-simulator .mk-say { font-style: italic; padding: 8px 10px; border-left: 3px solid var(--accent2); background: #1a1530; border-radius: 0 8px 8px 0; margin: 8px 0; }
.m-mock-interview-simulator textarea#mk-notes { width: 100%; min-height: 260px; font-family: var(--mono); font-size: 0.85em; box-sizing: border-box; }
.m-mock-interview-simulator .rb-cat { border: 1px solid var(--border); border-radius: 10px; padding: 8px 12px; margin: 8px 0; }
.m-mock-interview-simulator .rb-cat label { display: flex; gap: 8px; align-items: flex-start; color: var(--text); margin: 4px 0; }
.m-mock-interview-simulator .rb-head { display: flex; justify-content: space-between; font-weight: 700; }
.m-mock-interview-simulator .rb-ss { font-size: 0.75em; color: var(--accent2); margin-left: 4px; }
.m-mock-interview-simulator .cd-big { font-size: 1.1em; font-weight: 700; margin: 8px 0; }
</style>
<p class="lead">Reading about interviews won't get you through one. Practising under a clock will. This simulator gives you a prompt, a phase plan and a running timer, and the interviewer interrupts with curveballs at random moments. At the end you grade yourself against a weighted staff rubric that calibrates your level and tells you which modules to review. Talk out loud, draw on paper, and type key decisions into the notes.</p>

<h2>Live Lab 1 — Timed mock interview</h2>
${c.lab('Mock interview simulator', 'Pick a prompt (or Random), a duration and the number of curveballs, then press Start. Move phases yourself with <b>Next phase</b>; the phase timer warns when you overrun. Curveballs arrive at random times in the second half. Each one has a model "strong response" you can reveal <i>after</i> you have answered out loud. Use the speed control to demo the flow quickly.', `
  <div class="controls">
    <label>Prompt <select id="mk-prompt"><option value="random">🎲 Random</option>${PROMPTS.map((p) => `<option value="${p.key}">${p.title}</option>`).join('')}</select></label>
    <label>Duration <select id="mk-dur"><option value="30">30 min</option><option value="45" selected>45 min</option><option value="60">60 min</option><option value="75">75 min</option></select></label>
    <label>Curveballs <select id="mk-cbn"><option value="0">0</option><option value="1">1</option><option value="2" selected>2</option><option value="3">3</option><option value="4">4</option></select></label>
    <label>Speed <select id="mk-speed"><option value="1" selected>1× (real)</option><option value="10">10×</option><option value="60">60×</option><option value="300">300× (demo)</option></select></label>
  </div>
  <div class="controls">
    <button class="btn btn-primary" id="mk-start">▶ Start</button>
    <button class="btn" id="mk-next" disabled>Next phase ⏭</button>
    <button class="btn btn-sm" id="mk-skip" disabled>+1 min</button>
    <button class="btn btn-sm" id="mk-cbnow" disabled>Curveball now</button>
    <button class="btn btn-sm btn-danger" id="mk-end" disabled>End interview</button>
    <button class="btn btn-sm btn-ghost" id="mk-reset">Reset</button>
  </div>
  <div class="mk-grid">
    <div>
      <div class="mk-panel" id="mk-promptcard"><p class="muted">Press Start to draw a prompt.</p></div>
      <div class="mk-panel" style="margin-top:12px">
        <div style="display:flex;justify-content:space-between;align-items:baseline;flex-wrap:wrap;gap:8px">
          <div><div class="small muted">Time remaining</div><div class="mk-clock" id="mk-clock">45:00</div></div>
          <div style="text-align:right"><div class="small muted">Current phase</div><div id="mk-phase-name"><b>—</b></div><div class="mono small" id="mk-phase-time">0:00 / 0:00</div></div>
        </div>
        <div class="meter" style="margin:6px 0"><div id="mk-bar-total" style="width:0%"></div></div>
        <div class="meter"><div id="mk-bar-phase" style="width:0%"></div></div>
        <div id="mk-status" class="small" style="margin-top:6px"></div>
        <ul class="mk-phases" id="mk-phases"></ul>
      </div>
      <div class="mk-panel" style="margin-top:12px">
        <b>Interviewer</b>
        <div id="mk-say" class="mk-say">…</div>
        <div id="mk-produce"></div>
        <div id="mk-curveballs"></div>
      </div>
    </div>
    <div class="mk-panel">
      <div style="display:flex;justify-content:space-between;align-items:center"><b>Your notes</b><span class="small muted" id="mk-saved">${savedNotes ? 'restored from last session' : 'autosaves locally'}</span></div>
      <textarea id="mk-notes" placeholder="Requirements, numbers, APIs, components, deep-dive bullets…">${c.esc(savedNotes)}</textarea>
      <div class="controls" style="margin:6px 0 0"><button class="btn btn-sm" id="mk-tmpl">Insert phase template</button><button class="btn btn-sm btn-ghost" id="mk-clear">Clear notes</button></div>
    </div>
  </div>
  <div id="mk-summary"></div>
`)}

<h2>Live Lab 2 — Staff rubric self-assessment</h2>
${c.lab('Score yourself honestly', 'Tick only what you actually did, out loud, in the interview, not what you know. Categories are weighted the way staff panels usually weigh them: deep-dive depth, trade-offs and failure modes count most. Items marked <span class="rb-ss">◆ senior-staff signal</span> separate Staff from Senior Staff. Results are saved to your local history.', `
  <div id="rb-cats">${RUBRIC.map((cat) => `<div class="rb-cat"><div class="rb-head"><span>${cat.name}</span><span class="mono small">weight ${cat.w} · <span id="rb-pct-${cat.key}">0%</span></span></div>${cat.items.map((it, i) => `<label><input type="checkbox" data-rb="${cat.key}:${i}"> <span>${it[0]}${it[2] ? '<span class="rb-ss">◆ senior-staff signal</span>' : ''}</span></label>`).join('')}</div>`).join('')}</div>
  ${c.stats([{ label: 'Score', value: '0', id: 'rb-score' }, { label: 'Level calibration', value: '—', id: 'rb-level' }, { label: 'Senior-staff signals', value: '0', id: 'rb-ss' }])}
  <canvas id="rb-chart" height="170" style="width:100%"></canvas>
  <div id="rb-recs"></div>
  <div class="controls"><button class="btn btn-primary" id="rb-save">Save result to history</button><button class="btn btn-sm btn-ghost" id="rb-clear">Clear checkboxes</button><button class="btn btn-sm btn-ghost" id="rb-hclear">Clear history</button></div>
  <div id="rb-hist"></div>
`)}

<h2>Live Lab 3 — Curveball drill</h2>
${c.lab('60-second curveball drill', 'Interviewers test adaptability by changing the problem mid-stream. Draw a curveball and answer out loud before the 60-second countdown ends. Then reveal the strong response and grade yourself.', `
  <div class="controls"><button class="btn btn-primary" id="cd-draw">Draw curveball</button><button class="btn btn-sm" id="cd-reveal" disabled>Reveal strong response</button><span class="pill" id="cd-timer">60s</span><span class="small muted" id="cd-tally">0 drilled · 0 nailed</span></div>
  <div id="cd-card"><p class="muted">No curveball yet.</p></div>
`)}

<h2>What senior vs. staff interviewers expect</h2>
${c.table(['Dimension', 'Senior (L5-ish)', 'Staff (L6-ish)', 'Senior Staff (L7-ish)'], [
  ['Scoping', 'Asks good clarifying questions', 'States assumptions, splits the problem by consistency domain, sets the agenda', 'Reframes the problem around business risk, and spots the requirement nobody stated'],
  ['Estimation', 'Computes QPS/storage', 'Uses numbers to make decisions ("so pings can\'t hit the DB")', 'Uses numbers for cost and capacity strategy (headroom, unit economics)'],
  ['Design', 'Correct component diagram', 'Clear invariants, sync vs async boundaries, data ownership', 'Shapes the architecture for team boundaries and evolution (DOMA-style)'],
  ['Depth', 'Explains how components work', 'Goes 2–3 levels deep under pushback, with mechanisms and edge cases', 'Connects depth to systemic risks and to industry patterns, with evidence'],
  ['Trade-offs', 'Lists pros/cons', 'Picks one, says when they\'d pick the other, and quantifies it', 'Weighs product, cost and org trade-offs; knows what not to build'],
  ['Failure modes', 'Mentions replicas and retries', 'Covers overload, retry storms, split brain, recovery and detection', 'Designs degradation modes, and covers drills, blast radius and cell strategy'],
  ['Operability', 'Mentions monitoring', 'SLOs, alerts, rollout/rollback, migration plans', 'Org-wide operational standards, incident leadership, cost governance'],
  ['Communication', 'Responds to the interviewer', 'Drives the interview, checks in, and manages time', 'Teaches; makes the interviewer\'s job easy; handles disagreement gracefully'],
])}

<h2>Time management strategy</h2>
${c.table(['Phase', '45 min', '60 min', 'Exit criterion (move on when…)'], PHASES.map((p) => [p.name, p.min + ' min', Math.round((p.min * 60) / 45) + ' min', p.produce[0]]))}
${c.callout('key', 'Checkpoints that save interviews', 'At <b>minute 10</b> you should be done with numbers. At <b>minute 25</b> the diagram should be complete and you should have proposed deep dives. At <b>minute 40</b> you should be summarising. If you\'re behind, say so and cut: "In the interest of time I\'ll skip the API details and go to matching correctness."')}
${c.proscons(['Saying the plan out loud makes you look like you\'re driving', 'Phase timers stop you sliding into rabbit holes', 'It leaves room for 2 real deep dives — where staff signal lives'], ['A rigid plan can ignore where the interviewer wants to go, so always follow their lead when they redirect', 'Estimation can be cut to 2–3 numbers if the interviewer seems uninterested'])}

<h2>How to drive the interview</h2>
${c.dialogue([
  { who: 'i', text: 'Design Uber.' },
  { who: 'c', text: 'Here\'s how I\'d like to use the time: ~5 minutes on scope, 5 on numbers, 5 on APIs and data, 10 on the architecture, then two deep dives. I\'d propose matching correctness and region failover, but I\'m happy to go wherever you\'d like. Sound good?' },
  { who: 'good', text: 'Sets the agenda, proposes deep dives early, and invites redirection. That is staff behaviour.' },
  { who: 'i', text: 'Sure. Actually I\'d rather you spend more time on the geo index.' },
  { who: 'c', text: 'Great, I\'ll shorten the API section and make the geo index the first deep dive.' },
  { who: 'note', text: 'Adapting without fuss is itself a signal. Don\'t defend your plan; serve the interviewer\'s goal.' },
  { who: 'bad', text: 'Candidate: "OK, so first, do we need user profiles? Ratings? Payments? Scheduled rides? What about tipping? …" (ten questions, no assumptions)' },
  { who: 'good', text: 'Better: "I\'ll assume the core loop of request, match, track and pay, and leave out ratings, scheduling and pooling unless you want them."' },
], 'Opening the interview')}
${c.steps([
  { title: 'Signpost every transition', html: '"I\'ve got the numbers I need; next, APIs." It tells the interviewer where you are and gives them a chance to redirect.' },
  { title: 'Lead with the decision, then the reasoning', html: '"I\'d shard by trip_id, because 90% of operations are by trip and it\'s uniform." Interviewers grade conclusions first.' },
  { title: 'Name the invariant', html: '"The invariant is: a driver has at most one active offer. Here\'s where it\'s enforced." This is the single strongest depth signal.' },
  { title: 'Proactively raise failure modes', html: 'Don\'t wait for "what if X fails?". After every component, add one line on how it fails and how it degrades.' },
  { title: 'Close the loop', html: 'Finish with a 60-second summary: what you built, the 3 biggest risks, and what you\'d do next at 10× scale.' },
])}

<h2>How to handle not knowing</h2>
${c.callout('tip', 'Reason out loud from first principles', 'You won\'t know everything (H3 pentagon handling, a specific Kafka config). Say what you know, reason toward what must be true, propose how you\'d verify it, and move on. Interviewers reward calibrated uncertainty. They punish bluffing.')}
${c.dialogue([
  { who: 'i', text: 'How does Ringpop handle membership?' },
  { who: 'bad', text: '"It uses Paxos." (a confident guess, and wrong)' },
  { who: 'c', text: 'I don\'t remember the internals precisely. My understanding is Ringpop is Uber\'s library for application-layer sharding: it uses a gossip-based membership protocol (SWIM-style) and consistent hashing to forward requests to the owning node. If you need exact details, I\'d check the docs. The design point I care about is that gossip membership is eventually consistent, so two nodes can briefly disagree on ownership. That\'s why I\'d still enforce dispatch correctness with a CAS on the driver record rather than trusting ownership.' },
  { who: 'good', text: 'Honest, mostly accurate, and it pivots to why the detail matters for correctness.' },
], 'Not knowing, gracefully')}

<h2>Communication templates</h2>
${c.code(`SCOPING     "I'll focus on <core loop>. I'll leave out <list> unless you'd like them.
             Non-functionals: <domain A> needs <strong consistency>, <domain B> can be eventual."
NUMBERS     "Assuming <N> at peak, that's ~<X>/s. That forces <decision>."
TRADE-OFF   "Option A gives <benefit> at the cost of <cost>; B is the reverse.
             I'd pick A because <requirement>. I'd switch to B if <condition>."
INVARIANT   "The invariant is <statement>. It's enforced at <single place> by <mechanism>."
FAILURE     "If <component> fails: <detection> → <degradation> → <recovery>. User impact: <impact>."
PUSHBACK    "That's a fair concern. You're right that <point>. Here's how I'd address it: …"
DEPTH CHECK "Should I go deeper on <X>, or move on to <Y>?"
UNKNOWN     "I don't know the specifics of <X>. Here's how I'd reason about it, and how I'd verify."
TIME        "We're at <t>. Let me wrap up <X> in one minute and move to <Y>."
SUMMARY     "To recap: <architecture in one sentence>. The top risks are <1,2,3>.
             At 10× I'd change <Z> first."`, { lang: 'text', title: 'Phrases that make you sound like a staff engineer' })}

<h2>Scenarios: where mock interviews go wrong</h2>
${c.scenario({
  title: 'The curveball derails the whole design',
  severity: 'high',
  context: 'At minute 30 the interviewer says "Kafka is down". The candidate starts redesigning everything without Kafka.',
  symptoms: ['Panic redesign', 'Deep dive abandoned', 'No statement of what still works'],
  rootCause: 'Treating the curveball as a new problem instead of a failure-mode probe.',
  impact: 'Loses time and signals brittleness.',
  solutions: [
    { name: 'Triage the blast radius', how: '"Critical path (request, match, trip state) doesn\'t depend on Kafka synchronously, so it keeps working. Degraded: live tracking, surge freshness, analytics. The outbox buffers events until Kafka recovers."', pros: ['Shows the architecture was designed for this'], cons: ['Requires that it actually was'], when: 'Any "X is down" curveball.' },
  ],
  takeaway: 'Answer curveballs as failure-mode analysis: what still works, what degrades, and how it recovers.',
})}
${c.scenario({
  title: 'You disagree with the interviewer',
  severity: 'medium',
  context: 'The interviewer insists that a Redis lock is enough to prevent double dispatch.',
  symptoms: ['Temptation to argue', 'Or to cave and drop a correct point'],
  rootCause: 'They may be testing whether you can hold a technical position respectfully.',
  impact: 'Caving loses depth signal; arguing loses collaboration signal.',
  solutions: [
    { name: 'Acknowledge, then give a concrete failure case', how: '"A lock works in the common case. The failure case is a GC pause longer than the TTL: the old holder wakes up and writes. A fencing token checked by the store closes that gap. Happy to go with the lock if we add fencing."', pros: ['Respectful and precise'], cons: [], when: 'Technical disagreement.' },
  ],
  takeaway: 'Disagree with a specific failure scenario and an offer that combines both views.',
})}

${c.quiz(QUIZ)}

${c.takeaways([
  'State a time plan in the first minute and check yourself at minutes 10, 25 and 40.',
  'Propose the deep dives yourself. That is where staff signal is earned.',
  'Answer curveballs as failure-mode or capacity analysis, not as a new design.',
  'Self-assess on the weighted rubric. Depth, trade-offs and failure modes carry the most weight.',
  'Say "I don\'t know, but here\'s how I\'d reason about it" instead of bluffing.',
])}
`;

      const $ = (s) => root.querySelector(s);
      const setStat = (id, v) => { const el = root.querySelector('#' + id + ' .stat-value'); if (el) el.textContent = v; };

      /* ---------- notes ---------- */
      const notes = $('#mk-notes');
      notes.addEventListener('input', () => { lsSet(NOTES_KEY, notes.value); $('#mk-saved').textContent = 'saved ✓'; });
      $('#mk-tmpl').addEventListener('click', () => {
        const p = S.prompt ? S.prompt.title : 'Prompt';
        const tmpl = ['# ' + p].concat(PHASES.map((ph) => '\n## ' + ph.name + '\n- ')).join('\n');
        notes.value = (notes.value ? notes.value + '\n\n' : '') + tmpl;
        lsSet(NOTES_KEY, notes.value);
        $('#mk-saved').textContent = 'saved ✓';
      });
      $('#mk-clear').addEventListener('click', () => { notes.value = ''; lsSet(NOTES_KEY, ''); $('#mk-saved').textContent = 'cleared'; });

      /* ---------- timer engine ---------- */
      const S = { running: false, started: false, ended: false, elapsed: 0, total: 2700, phases: [], idx: 0, phaseStart: 0, actual: [], curve: [], fired: [], prompt: null, rng: sim.rng(Date.now() % 100000) };
      function setButtons() {
        $('#mk-start').textContent = !S.started ? '▶ Start' : S.running ? '⏸ Pause' : '▶ Resume';
        $('#mk-start').disabled = S.ended;
        ['#mk-next', '#mk-skip', '#mk-cbnow', '#mk-end'].forEach((s) => { $(s).disabled = !S.started || S.ended; });
        ['#mk-prompt', '#mk-dur', '#mk-cbn'].forEach((s) => { $(s).disabled = S.started && !S.ended; });
      }
      function begin() {
        const dur = +$('#mk-dur').value;
        S.total = dur * 60;
        S.phases = PHASES.map((p) => Object.assign({}, p, { target: (p.min / 45) * S.total }));
        const pv = $('#mk-prompt').value;
        S.prompt = pv === 'random' ? PROMPTS[Math.floor(S.rng() * PROMPTS.length)] : PROMPTS.find((p) => p.key === pv);
        S.elapsed = 0; S.idx = 0; S.phaseStart = 0; S.actual = []; S.fired = []; S.ended = false;
        const n = +$('#mk-cbn').value;
        const pool = CURVEBALLS.slice().sort(() => S.rng() - 0.5).slice(0, n);
        S.curve = pool.map((cb, i) => ({ cb, at: S.total * (0.35 + (0.55 * (i + S.rng() * 0.8)) / Math.max(1, n)), fired: false })).sort((a, b) => a.at - b.at);
        const P = S.prompt;
        $('#mk-promptcard').innerHTML = `<div class="small muted">Prompt</div><div class="cd-big">${P.title}</div><p>${P.ask}</p>
          ${c.details('Hints: numbers to anchor on (open only if stuck)', `<p>${P.numbers}</p>`)}
          ${c.details('After the interview: what a strong answer must cover', `<ul>${P.must.map((m) => `<li>${m}</li>`).join('')}</ul><p><b>Likely deep dives:</b> ${P.deep.join(' · ')}</p><p class="small">Review: ${P.links.map((l) => L(l)).join(' · ')}</p>`)}`;
        CA.hydrate($('#mk-promptcard'));
        $('#mk-curveballs').innerHTML = '';
        $('#mk-summary').innerHTML = '';
        S.started = true; S.running = true;
        showPhase();
        setButtons();
        draw();
      }
      function showPhase() {
        const ph = S.phases[S.idx];
        $('#mk-say').textContent = '"' + ph.say + '"';
        $('#mk-produce').innerHTML = `<div class="small"><b>Produce in this phase:</b><ul>${ph.produce.map((x) => `<li>${x}</li>`).join('')}</ul></div>`;
      }
      function nextPhase() {
        if (!S.started || S.ended) return;
        S.actual[S.idx] = S.elapsed - S.phaseStart;
        if (S.idx >= S.phases.length - 1) { end('phases'); return; }
        S.idx++;
        S.phaseStart = S.elapsed;
        showPhase();
        draw();
      }
      function fire(item) {
        item.fired = true;
        S.fired.push({ cb: item.cb, t: S.elapsed });
        const cb = item.cb;
        $('#mk-curveballs').insertAdjacentHTML('afterbegin', `<div class="mk-cb" data-cb="${cb.key}"><div class="small mono">⚡ curveball at ${mmss(S.elapsed)}</div><b>${cb.text}</b>${c.details('Reveal a strong response (answer out loud first)', cb.strong)}</div>`);
        CA.hydrate($('#mk-curveballs').firstElementChild);
      }
      function injectNow() {
        if (!S.started || S.ended) return;
        const pending = S.curve.find((x) => !x.fired);
        if (pending) { fire(pending); return; }
        const used = new Set(S.fired.map((f) => f.cb.key));
        const avail = CURVEBALLS.filter((x) => !used.has(x.key));
        if (avail.length) { const it = { cb: avail[Math.floor(S.rng() * avail.length)], at: S.elapsed, fired: false }; S.curve.push(it); fire(it); }
      }
      function advance(sec) {
        if (!S.started || S.ended) return;
        S.elapsed += sec;
        S.curve.forEach((x) => { if (!x.fired && S.elapsed >= x.at) fire(x); });
        if (S.elapsed >= S.total) { S.elapsed = S.total; end('time'); return; }
        draw();
      }
      function end(reason) {
        if (S.ended) return;
        if (S.actual[S.idx] == null) S.actual[S.idx] = S.elapsed - S.phaseStart;
        S.ended = true; S.running = false;
        draw();
        setButtons();
        const rows = S.phases.map((p, i) => {
          const a = S.actual[i];
          const diff = a == null ? null : a - p.target;
          return [p.name, mmss(p.target), a == null ? '<span class="muted">not reached</span>' : mmss(a), diff == null ? '—' : diff > 60 ? `<span class="bad">+${mmss(diff)}</span>` : diff < -120 ? `<span class="warn">−${mmss(-diff)} (rushed?)</span>` : '<span class="good">on target</span>'];
        });
        const reached = S.actual.filter((a) => a != null).length;
        $('#mk-summary').innerHTML = `${c.callout(reason === 'time' ? 'warn' : 'info', reason === 'time' ? '⏰ Time is up' : 'Interview ended', `You used ${mmss(S.elapsed)} of ${mmss(S.total)} and reached ${reached}/${S.phases.length} phases. ${S.fired.length} curveball(s) were thrown. Now score yourself in <b>Live Lab 2</b> below.`)}
          ${c.table(['Phase', 'Target', 'Actual', 'Verdict'], rows)}
          ${reached < S.phases.length ? c.callout('tip', 'You ran out of time before the end', 'The most common reason is spending too long on requirements and the high-level design. Next time, check yourself at minutes 10 and 25.') : ''}`;
        S.lastResult = { prompt: S.prompt.title, dur: S.total / 60, reached, curveballs: S.fired.length };
      }
      function draw() {
        const rem = S.total - S.elapsed;
        $('#mk-clock').textContent = mmss(rem);
        $('#mk-bar-total').style.width = Math.min(100, (S.elapsed / S.total) * 100) + '%';
        if (!S.phases.length) return;
        const ph = S.phases[S.idx];
        const pe = S.elapsed - S.phaseStart;
        const over = pe > ph.target;
        $('#mk-phase-name').innerHTML = `<b>${S.idx + 1}. ${ph.name}</b>`;
        $('#mk-phase-time').textContent = mmss(pe) + ' / ' + mmss(ph.target);
        $('#mk-phase-time').classList.toggle('mk-over', over);
        const bar = $('#mk-bar-phase');
        bar.style.width = Math.min(100, (pe / ph.target) * 100) + '%';
        bar.style.background = over ? 'var(--bad)' : pe > ph.target * 0.8 ? 'var(--warn)' : '';
        let cum = 0, expected = S.phases.length - 1;
        for (let i = 0; i < S.phases.length; i++) { cum += S.phases[i].target; if (S.elapsed < cum) { expected = i; break; } }
        const st = $('#mk-status');
        if (S.ended) st.innerHTML = '<span class="muted">Interview over.</span>';
        else if (over) st.innerHTML = `<span class="bad">⚠ Over by ${mmss(pe - ph.target)}. Wrap up: "In the interest of time, let me move on to ${S.phases[Math.min(S.idx + 1, S.phases.length - 1)].name.toLowerCase()}."</span>`;
        else if (expected > S.idx) st.innerHTML = `<span class="warn">Behind schedule: by the clock you should be in "${S.phases[expected].name}".</span>`;
        else st.innerHTML = '<span class="good">On schedule.</span>';
        $('#mk-phases').innerHTML = S.phases.map((p, i) => `<li class="${i < S.idx ? 'done' : i === S.idx ? 'cur' : ''}"><span>${i < S.idx ? '✓' : i === S.idx ? '▶' : '·'}</span><span>${p.name}</span><span class="mono">${i < S.idx ? mmss(S.actual[i]) + ' / ' : ''}${mmss(p.target)}</span></li>`).join('');
      }
      function reset() {
        Object.assign(S, { running: false, started: false, ended: false, elapsed: 0, idx: 0, phaseStart: 0, actual: [], curve: [], fired: [], phases: [], prompt: null });
        S.total = +$('#mk-dur').value * 60;
        $('#mk-promptcard').innerHTML = '<p class="muted">Press Start to draw a prompt.</p>';
        $('#mk-curveballs').innerHTML = '';
        $('#mk-summary').innerHTML = '';
        $('#mk-say').textContent = '…';
        $('#mk-produce').innerHTML = '';
        $('#mk-phases').innerHTML = '';
        $('#mk-phase-name').innerHTML = '<b>—</b>';
        $('#mk-phase-time').textContent = '0:00 / 0:00';
        $('#mk-status').innerHTML = '';
        $('#mk-bar-phase').style.width = '0%';
        draw();
        setButtons();
      }
      $('#mk-start').addEventListener('click', () => {
        if (!S.started) begin();
        else if (!S.ended) { S.running = !S.running; setButtons(); }
      });
      $('#mk-next').addEventListener('click', nextPhase);
      $('#mk-skip').addEventListener('click', () => advance(60));
      $('#mk-cbnow').addEventListener('click', injectNow);
      $('#mk-end').addEventListener('click', () => end('manual'));
      $('#mk-reset').addEventListener('click', reset);
      $('#mk-dur').addEventListener('change', () => { if (!S.started) { S.total = +$('#mk-dur').value * 60; draw(); } });
      ctx.interval(() => { if (S.running && !S.ended) advance(0.25 * +$('#mk-speed').value); }, 250);
      reset();

      /* ---------- rubric ---------- */
      const HIST = () => { try { return JSON.parse(lsGet(HIST_KEY, '[]')) || []; } catch (e) { return []; } };
      function checkedMap() {
        const m = {};
        root.querySelectorAll('[data-rb]').forEach((b) => { if (b.checked) m[b.dataset.rb] = true; });
        return m;
      }
      function rbUpdate() {
        const chk = checkedMap();
        const r = rubricScore(chk);
        setStat('rb-score', r.score + ' / 100');
        setStat('rb-level', r.level);
        setStat('rb-ss', r.ssHit + ' / ' + r.ssTotal);
        RUBRIC.forEach((cat) => { $('#rb-pct-' + cat.key).textContent = Math.round(r.per[cat.key] * 100) + '%'; });
        sim.barChart($('#rb-chart'), { labels: RUBRIC.map((x) => x.key), values: RUBRIC.map((x) => Math.round(r.per[x.key] * 100)), yMax: 100, colors: RUBRIC.map((x) => (r.per[x.key] >= 0.67 ? '#22c55e' : r.per[x.key] >= 0.34 ? '#eab308' : '#ef4444')), fmt: (v) => Math.round(v) + '%' });
        const miss = {};
        RUBRIC.forEach((cat) => cat.items.forEach((it, i) => {
          if (!chk[cat.key + ':' + i]) { (miss[it[1]] = miss[it[1]] || { w: 0, why: [] }); miss[it[1]].w += cat.w / cat.items.length; miss[it[1]].why.push(it[0]); }
        }));
        const recs = Object.entries(miss).sort((a, b) => b[1].w - a[1].w).slice(0, 6);
        $('#rb-recs').innerHTML = recs.length ? `<h3>Recommended review (highest weight first)</h3>${c.table(['Module', 'Lost points', 'Because you missed'], recs.map(([m, v]) => [L(m), v.w.toFixed(1), v.why.join('; ')]))}` : c.callout('tip', 'Full marks', 'Every item is checked. Be honest, though: would the interviewer agree? Try a harder prompt with 4 curveballs.');
        return r;
      }
      function histRender() {
        const h = HIST();
        $('#rb-hist').innerHTML = h.length ? `<h3>Your history</h3>${c.table(['When', 'Prompt', 'Duration', 'Phases reached', 'Curveballs', 'Score', 'Level'], h.slice().reverse().map((x) => [x.when, x.prompt, x.dur ? x.dur + ' min' : '—', x.reached != null ? x.reached + '/6' : '—', String(x.curveballs != null ? x.curveballs : '—'), String(x.score), x.level]))}` : '<p class="small muted">No saved attempts yet.</p>';
      }
      root.querySelectorAll('[data-rb]').forEach((b) => b.addEventListener('change', rbUpdate));
      $('#rb-clear').addEventListener('click', () => { root.querySelectorAll('[data-rb]').forEach((b) => { b.checked = false; }); rbUpdate(); });
      $('#rb-save').addEventListener('click', () => {
        const r = rbUpdate();
        const lr = S.lastResult || {};
        const h = HIST();
        h.push({ when: new Date().toISOString().slice(0, 16).replace('T', ' '), prompt: lr.prompt || (S.prompt ? S.prompt.title : '(no timed run)'), dur: lr.dur, reached: lr.reached, curveballs: lr.curveballs, score: r.score, level: r.level });
        lsSet(HIST_KEY, JSON.stringify(h.slice(-30)));
        histRender();
      });
      $('#rb-hclear').addEventListener('click', () => { lsSet(HIST_KEY, '[]'); histRender(); });
      rbUpdate();
      histRender();

      /* ---------- curveball drill ---------- */
      const D = { cur: null, left: 0, n: 0, nailed: 0, revealed: false, last: -1 };
      const drillRng = sim.rng(4242);
      function tally() { $('#cd-tally').textContent = D.n + ' drilled · ' + D.nailed + ' nailed'; }
      function draw2() {
        let k;
        do { k = Math.floor(drillRng() * CURVEBALLS.length); } while (k === D.last && CURVEBALLS.length > 1);
        D.last = k;
        D.cur = CURVEBALLS[k]; D.left = 60; D.revealed = false;
        $('#cd-card').innerHTML = `<div class="mk-cb"><b>${D.cur.text}</b><p class="small muted">Answer out loud now: what still works, what breaks, how you detect it, how you mitigate it, and the trade-off.</p></div>`;
        $('#cd-reveal').disabled = false;
        $('#cd-timer').textContent = '60s';
      }
      function reveal2() {
        if (!D.cur || D.revealed) return;
        D.revealed = true;
        $('#cd-reveal').disabled = true;
        $('#cd-card').insertAdjacentHTML('beforeend', `<div class="mk-panel"><b>Strong response</b>${D.cur.strong}<div class="controls"><span>Did you hit the main points?</span><button class="btn btn-sm btn-good" data-cd="1">Nailed it</button><button class="btn btn-sm" data-cd="0">Partially / missed</button></div></div>`);
        root.querySelectorAll('[data-cd]').forEach((b) => b.addEventListener('click', () => {
          D.n++; if (b.dataset.cd === '1') D.nailed++;
          tally();
          root.querySelectorAll('[data-cd]').forEach((x) => { x.disabled = true; });
        }));
      }
      $('#cd-draw').addEventListener('click', draw2);
      $('#cd-reveal').addEventListener('click', reveal2);
      ctx.interval(() => {
        if (D.cur && !D.revealed && D.left > 0) {
          D.left--;
          $('#cd-timer').textContent = D.left + 's';
          if (D.left === 0) reveal2();
        }
      }, 1000);
    },
  });
})();
