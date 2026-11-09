(function () {
  const { c, sim } = CA;
  const P = {};

  P.style = `<style>
    .m-uber-architecture-evolution .ev-chips { display:flex; flex-wrap:wrap; gap:6px; margin:6px 0 10px; }
    .m-uber-architecture-evolution .ev-chip { border:1px solid var(--border); background:transparent; color:inherit; border-radius:999px; padding:3px 10px; font-size:.8em; cursor:pointer; display:inline-flex; align-items:center; gap:6px; }
    .m-uber-architecture-evolution .ev-chip .dot { width:9px; height:9px; border-radius:50%; display:inline-block; }
    .m-uber-architecture-evolution .ev-chip.off { opacity:.35; }
    .m-uber-architecture-evolution .ev-years { display:flex; flex-wrap:wrap; gap:4px; margin:6px 0; }
    .m-uber-architecture-evolution .ev-years button { font-size:.75em; padding:2px 7px; }
    .m-uber-architecture-evolution .ev-years button.active { outline:2px solid var(--accent, #3b82f6); }
    .m-uber-architecture-evolution .ev-card { border:1px solid var(--border); border-radius:10px; padding:12px 14px; margin:10px 0; background:rgba(255,255,255,.02); }
    .m-uber-architecture-evolution .ev-card h4 { margin:0 0 6px; display:flex; gap:8px; align-items:center; flex-wrap:wrap; }
    .m-uber-architecture-evolution .ev-card .ev-tag { font-size:.7em; padding:1px 8px; border-radius:999px; color:#0b1222; font-weight:600; }
    .m-uber-architecture-evolution .ev-card .ev-grid { display:grid; grid-template-columns:1fr 1fr; gap:8px 16px; }
    .m-uber-architecture-evolution .ev-card .ev-grid > div { font-size:.88em; }
    .m-uber-architecture-evolution .ev-card .ev-grid b { display:block; font-size:.75em; text-transform:uppercase; letter-spacing:.05em; opacity:.7; margin-bottom:2px; }
    .m-uber-architecture-evolution .ev-card .ev-src { font-size:.78em; opacity:.75; margin-top:8px; }
    .m-uber-architecture-evolution .ev-conf { font-size:.7em; border:1px solid var(--border); border-radius:6px; padding:0 6px; opacity:.8; }
    .m-uber-architecture-evolution .ev-stack { display:grid; grid-template-columns:repeat(5, 1fr); gap:6px; font-size:.78em; }
    .m-uber-architecture-evolution .ev-stack > div { border:1px solid var(--border); border-radius:8px; padding:6px 8px; min-height:80px; }
    .m-uber-architecture-evolution .ev-stack > div b { display:block; margin-bottom:4px; font-size:.85em; }
    .m-uber-architecture-evolution .ev-stack .new { color:#22c55e; font-weight:600; }
    .m-uber-architecture-evolution .ev-stack .gone { text-decoration:line-through; opacity:.5; }
    .m-uber-architecture-evolution .ev-legend { display:flex; gap:12px; flex-wrap:wrap; font-size:.78em; opacity:.85; }
    .m-uber-architecture-evolution .ev-legend span i { display:inline-block; width:10px; height:10px; border-radius:2px; margin-right:4px; vertical-align:middle; }
    @media (max-width: 900px) {
      .m-uber-architecture-evolution .ev-card .ev-grid { grid-template-columns:1fr; }
      .m-uber-architecture-evolution .ev-stack { grid-template-columns:1fr 1fr; }
    }
  </style>`;

  /* ------------------------------------------------------------------ */
  P.intro = `
  <h2>Why study the real history?</h2>
  <p>Every system-design interview about ride-hailing implicitly asks: <i>"would your design survive what actually happened to Uber?"</i>
  Uber grew from a single city (San Francisco, 2010) to hundreds of cities on every continent in about five years, and it did so while the
  product kept changing (UberX, Pool, Eats, Freight). The architecture you see in its engineering blog posts is not a clean design — it is a
  sequence of <b>forced moves</b>: each one solved the bottleneck of the moment and created the bottleneck of the next era.</p>
  <p>That is exactly the reasoning a staff engineer is expected to show: <b>what breaks next, why, and what is the cheapest change that buys
  the next 10×</b>. This module walks through that sequence milestone by milestone. For each one you get four things:</p>
  ${c.table(['Lens', 'Question it answers', 'How to use it in an interview'], [
    ['Problem', 'What was breaking — load, people, correctness, cost?', 'Shows you can name the real bottleneck instead of a generic one.'],
    ['What they built', 'The concrete system or migration Uber described publicly.', 'Gives credibility: "this is a known-good pattern at this scale".'],
    ['What you can reuse', 'The pattern underneath the brand name.', 'Use the <i>pattern</i> in your design, not the product name.'],
    ['Caveats', 'What it cost, what was later replaced or criticised.', 'Shows judgement: every choice had a price and an expiry date.'],
  ])}
  ${c.callout('warn', 'How accurate is this history?', `
  <p>Everything here is based on Uber's public engineering blog posts and conference talks (named in prose so you can look them up).
  Where a number appears it is the order of magnitude that Uber stated publicly at the time, and it is marked <b>≈ approximate</b>.
  Internal details that were never published are described generically ("a sharded store", "a gateway") rather than guessed.
  Companies also describe systems in their best light; the caveats sections add the trade-offs that the blog posts — or the public
  discussion that followed them — made visible.</p>`)}
  ${c.diagram(
    `
  2010            2012            2014              2016              2018              2020              2022+
   │ monolith       │ Node.js        │ hyper-growth     │ platforms        │ open-source      │ consolidation     │
   │ Python "API"   │ dispatch       │ Mezzanine →      │ Schemaless,      │ H3, Jaeger, M3,  │ DOMA, Docstore,   │
   │ + PostgreSQL   │ (real-time)    │ Schemaless,      │ Postgres→MySQL,  │ Michelangelo,    │ Fulfillment on    │
   │                │                │ microservices ↑  │ Ringpop, Kafka,  │ Cadence, Hudi,   │ Spanner, K8s,     │
   │                │                │ multi-DC         │ uReplicator,RIBs │ Peloton          │ fewer, bigger     │
   ▼                ▼                ▼                  ▼                  ▼                  ▼  domains          ▼
  "make it work"   "make it real-time"  "survive growth"   "make it a platform"  "make it reusable"  "make it manageable"`,
    'The shape of the story: each era optimises a different scarce resource — speed, then capacity, then people.',
  )}
  `;

  /* ------------------------------------------------------------------ */
  P.dialogue = `
  <h2>The interview conversation</h2>
  <p>A common staff-level prompt is not "design Uber" but "<i>you are the first staff engineer at a 30-engineer ride-hailing startup — how does the
  architecture evolve to Uber's scale?</i>". The interviewer wants sequencing and judgement, not a final diagram.</p>
  ${c.dialogue(
    [
      { who: 'i', text: 'You have one city, 30 engineers, and need to ship weekly. What do you build?' },
      { who: 'bad', text: 'Microservices from day one: a user service, driver service, trip service, payment service, location service, notification service, each with its own database, Kubernetes, a service mesh, and Kafka between them so we never have to re-architect.' },
      { who: 'good', text: 'The junior answer pays the full distributed-systems tax (network failures, distributed transactions, deploy pipelines × 6, on-call × 6) before there is any scale or team-size problem to solve. With 30 engineers the bottleneck is product iteration speed, not throughput.' },
      { who: 'c', text: `A modular monolith on one relational database — that is roughly where Uber itself started: a Python application (internally called "API") over PostgreSQL. I'd keep <b>one exception</b>: the real-time dispatch path. Location pings arrive every ~4 s per driver; with, say, 2,000 drivers that's ~500 writes/s of ephemeral data that doesn't belong in the transactional DB. Uber's early dispatch system was a separate Node.js service holding supply state in memory, which is the right instinct: separate by <b>workload shape</b> (high-rate ephemeral state vs durable transactions), not by noun.` },
      { who: 'i', text: 'Fast-forward: 200 cities, 1,000 engineers. The monolith deploys twice a day and every deploy is a war room. What now?' },
      { who: 'c', text: `Two independent problems — scale of <b>data</b> and scale of <b>people</b>. Data first: the trips table on a single PostgreSQL primary is the existential risk; Uber publicly described projecting that trip storage would run out of headroom by the end of 2014 and ran "Project Mezzanine" to move trips to a new sharded store (Schemaless, on MySQL) under a hard deadline. People second: split services along team boundaries so teams deploy independently. I'd do it by strangling the monolith endpoint by endpoint behind the gateway — not a big-bang rewrite.` },
      { who: 'i', text: 'Uber then went to thousands of microservices. Was that a mistake?' },
      { who: 'bad', text: 'Yes, microservices are always a mistake, they should have stayed with the monolith.' },
      { who: 'good', text: 'Absolutist answers fail staff interviews. The decomposition bought independent deploys during hyper-growth; the cost showed up later as sprawl. The useful answer quantifies both sides.' },
      { who: 'c', text: `It was a rational trade at the time and a debt afterwards. Uber's own 2020 post on <b>Domain-Oriented Microservice Architecture (DOMA)</b> described ≈2,200 critical microservices and the pain: a single feature touching many services owned by many teams, unclear ownership, deep call chains, hard-to-reason blast radius. Their fix was not "go back to a monolith" — it was to <b>group services into ≈70 domains</b> (approximate), arrange domains in <b>layers</b> with a dependency direction, put a <b>gateway</b> in front of each domain, and let other teams add behaviour via <b>extensions</b> instead of forking or calling internals. In the interview I would say: decompose by team for velocity, then <i>re-aggregate</i> by domain once the number of edges, not the number of services, becomes the cost.` },
      { who: 'i', text: 'Give me a number. When does the edge count become the cost?' },
      { who: 'c', text: `Rough model: with N services and average fan-out k, a request touches on the order of k<sup>d</sup> services at depth d, and the chance it hits <i>some</i> dependency's p99 tail is 1 − 0.99<sup>calls</sup>. At 30 downstream calls that's ≈26% of requests experiencing at least one p99 event — tail latency becomes the median experience. On the people side, if a typical change needs coordination with services owned by 5+ other teams, lead time is dominated by coordination. Those are the two signals I'd track: <b>calls per user request</b> and <b>teams per change</b>. Lab 2 lets you play with exactly that.` },
      { who: 'i', text: 'Why did Uber move from Postgres to MySQL? Was Postgres "bad"?' },
      { who: 'c', text: `Their 2016 post "Why Uber Engineering Switched from Postgres to MySQL" listed concrete issues for <b>their</b> workload at the time: write amplification (every row update rewrote index entries for all indexes because of how Postgres tuples and indexes referenced physical locations), replication shipping those physical changes across datacenters, a replication bug they hit that caused inconsistency, MVCC interactions on replicas, painful major-version upgrades, and process-per-connection cost. The Postgres community responded that several points were version- or configuration-specific and some were improved later (e.g. HOT updates help when indexed columns don't change). The staff-level lesson: they were using the DB as a <b>key-value substrate under their own sharding layer</b> (Schemaless), so MySQL/InnoDB's behaviour (logical replication, clustered primary key, secondary indexes pointing at the primary key) fit better. It's a workload fit decision, not a ranking.` },
      { who: 'i', text: 'Last one. What would you <i>not</i> copy from Uber?' },
      { who: 'c', text: `Building bespoke infrastructure where a mature open-source or managed option now exists. Uber built many systems (Ringpop, Schemaless, Peloton, M3, Cadence, Jaeger) because nothing adequate existed <i>at that scale in 2014–2016</i>. Several were later superseded inside Uber itself — for example their fulfillment platform rewrite (publicly described in 2021) moved core trip/offer state onto Google Cloud Spanner for transactional consistency, and their compute platform moved towards Kubernetes. Copy the problem framing and the patterns; for the implementation, check what exists today.` },
    ],
    'Staff interview: "evolve the architecture"',
  )}
  ${c.callout('key', 'The meta-pattern', `Every Uber migration in this module has the same shape: <b>a hard deadline set by growth</b> (capacity runs out on a date you can compute),
  <b>a bridge</b> (dual writes, shadow reads, a gateway that can route either way) and <b>an exit</b> (old system decommissioned). In an interview,
  when you propose any migration, name all three.`)}
  `;

  /* ------------------------------------------------------------------ */
  P.era1 = `
  <h2>Era 1 (≈2010–2013): the monolith and the real-time dispatch split</h2>
  <p>The early backend Uber engineers have described had two halves:</p>
  ${c.table(['Component', 'Tech (as publicly described)', 'Workload', 'Why it was separate'], [
    ['"API" monolith', 'Python, PostgreSQL', 'Accounts, trips, billing, business logic', 'Transactional, relational, low write rate — a single DB is ideal'],
    ['Dispatch', 'Node.js, in-memory state', 'Driver locations, supply/demand matching, push to phones', 'High-rate, ephemeral, latency-sensitive, many open connections'],
  ])}
  <p>Node.js was attractive for dispatch because the workload is I/O bound with many concurrent long-lived connections (driver phones),
  and an event loop handles that well on few machines. Matt Ranney's 2015 talk "Scaling Uber's Real-time Market Platform" describes
  dispatch at that time: supply and demand services, geospatial indexing of supply (using Google's S2 cells at the time — H3 came later),
  and the problem of sharding in-memory state across a cluster of Node processes, which led to Ringpop.</p>
  ${c.steps([
    { title: 'Problem', html: 'Ship a two-sided marketplace fast in one city; location data is high-rate but disposable; trips and money must be durable.' },
    { title: 'What they built', html: 'A monolith for the durable domain + a separate real-time dispatch service for the ephemeral one.' },
    { title: 'Reuse in an interview', html: 'Split by <b>workload shape</b> early (ephemeral real-time state vs durable transactional data) — everything else can stay in a modular monolith until team size forces a split.' },
    { title: 'Caveats', html: 'Two stacks (Python + Node) from day one meant two sets of libraries, tooling and on-call skills — a polyglot tax that grew later as more languages appeared. Single PostgreSQL primary became the scaling cliff.' },
  ])}
  ${c.callout('tip', 'Capacity cliffs are computable', `A single relational primary scales roughly with its write IOPS and the size of its hot working set. If trips grow 3× per year and
  your largest table is at 30% of what the primary can handle, you have about one year — and a migration of a core table at
  hyper-growth takes 6–12 months. That arithmetic, not taste, is what forces the next era. Always compute "the date we run out".`)}

  <h2>Era 2 (≈2014–2016): hyper-growth — storage, sharding and service explosion</h2>
  <h3>Project Mezzanine and Schemaless (2014; blog series 2016)</h3>
  <p>Uber's 2016 posts "Project Mezzanine: The Great Migration" and "Designing Schemaless, Uber Engineering's Scalable Datastore Using MySQL"
  describe the move of trip data off the single PostgreSQL instance to a new datastore, done under a deadline (they described aiming to
  finish before the high-traffic Halloween period of 2014). Schemaless is a sharded layer over many MySQL instances with a deliberately
  narrow data model:</p>
  ${c.code(`# Schemaless data model (as described in Uber's 2016 blog series), illustrated
# A "cell" is immutable and addressed by three coordinates:
#   row_key      : UUID (e.g. trip_uuid)            -> picks the shard
#   column_name  : string (e.g. "BASE", "STATUS")   -> logical attribute group
#   ref_key      : integer version                  -> newest wins; old versions kept
# body           : JSON blob (compressed)

put_cell(row_key=trip_uuid, column="STATUS", ref_key=3,
         body={"status": "completed", "fare": {"amount": 1834, "currency": "USD"}})

get_cell_latest(trip_uuid, "STATUS")   # -> ref_key 3
# Writes are append-only: an update = a new cell with a higher ref_key.
# Secondary indexes are maintained asynchronously (eventually consistent).
# "Triggers": downstream consumers read the stream of new cells
#             (e.g. billing reacts when a trip's STATUS cell is written).`, { lang: 'python', title: 'Schemaless in one screen (illustrative)' })}
  ${c.table(['Design choice', 'Why it helped at the time', 'What it cost'], [
    ['Append-only immutable cells', 'No in-place update races; easy replication and auditing; natural change stream', 'Storage growth; reads must pick latest version; compaction concerns'],
    ['Shard by row key over many MySQL hosts', 'Linear write scaling by adding shards', 'No cross-row transactions; cross-shard queries need indexes'],
    ['Async secondary indexes', 'Writes stay fast and local', 'Index reads are eventually consistent'],
    ['Triggers (change stream)', 'Decouples billing/analytics from writers', 'At-least-once processing; consumers must be idempotent'],
    ['Buffered writes to a secondary cluster on master failure', 'Write availability during failover', 'Complexity; temporary read-your-writes gaps'],
  ])}
  <p><b>Reuse:</b> "append-only, versioned cells keyed by entity id, sharded by that id, with a change stream" is a strong answer for trip
  storage in an interview — it gives an audit trail, easy CDC, and horizontal write scaling. <b>Caveat:</b> Uber later evolved Schemaless
  into <b>Docstore</b> (publicly described in 2020–2021 as a distributed database on MySQL with a document model, schemas, Raft-based
  replication within partitions and stronger consistency) — because product teams wanted transactions, schemas and richer queries back.</p>

  <h3>Why Uber switched from Postgres to MySQL (2016)</h3>
  ${c.table(['Issue Uber described (2016)', 'Mechanism (simplified)', 'Counterpoint / later context'], [
    ['Write amplification', 'A row update creates a new tuple; indexes referencing tuple location must be updated for every index', 'HOT updates avoid index updates when indexed columns don\'t change and there is page space; behaviour depends on schema and fillfactor'],
    ['Replication bandwidth', 'WAL-based physical replication ships those low-level changes across datacenters', 'Logical replication matured in later Postgres versions'],
    ['Replica consistency bug', 'They reported hitting a replication bug causing inconsistent replicas in the version they ran', 'Version-specific; fixed upstream'],
    ['MVCC on replicas', 'Long-running replica queries conflict with or delay WAL replay', 'Configurable (e.g. hot_standby_feedback) with trade-offs'],
    ['Upgrades', 'Major-version upgrade with physical replication required significant downtime planning', 'Tools and logical replication improved this later'],
    ['Connections', 'Process per connection is expensive at high connection counts', 'Usually mitigated with a pooler (e.g. PgBouncer)'],
  ])}
  ${c.callout('key', 'Staff framing', `Uber used MySQL mostly as a <b>storage engine under its own sharding and data-model layer</b> (Schemaless). With that usage, InnoDB's
  clustered primary key, secondary indexes that point at the primary key (not physical location), and statement/row-based logical
  replication were a better fit. Say "workload fit + operational familiarity", never "Postgres is worse".`)}

  <h3>Ringpop and TChannel (2015): application-layer sharding</h3>
  <p>Dispatch kept state in memory (driver positions, offers). To scale it across many Node.js processes, Uber open-sourced
  <b>Ringpop</b> (2015): a library that gives a cluster of application processes (1) <b>membership</b> via a SWIM-style gossip protocol
  (ping, indirect ping-req via k peers, suspicion before declaring dead), (2) a <b>consistent-hash ring</b> over the live members, and
  (3) <b>request forwarding</b>: any node can receive a request and forward it to the owner of the key. <b>TChannel</b> was the RPC
  protocol designed alongside it (multiplexed, with tracing headers), later complemented by YARPC and gRPC-era tooling.</p>
  ${c.code(`// Ringpop-style handler (illustrative, Node.js)
ringpop.on('request', (req, res) => {
  const key = req.body.driverId;            // or an S2/H3 cell id for geo-sharding
  if (ringpop.handleOrProxy(key, req, res)) {
    // we own the key -> state is in local memory
    const d = supply.get(key) || new DriverState(key);
    d.update(req.body.lat, req.body.lng, req.body.ts);
    supply.set(key, d);
    res.end('ok');
  }
  // else: request was forwarded to the owner over TChannel
});
// Membership change (node joins/fails) -> ring rebalances -> ~1/N of keys move.
// State for moved keys must be rebuilt: drivers re-send location within seconds,
// which is why ephemeral, self-healing state is a good fit for this pattern.`, { lang: 'javascript', title: 'Application-layer sharding with Ringpop (illustrative)' })}
  ${c.proscons(
    ['No separate cache/DB hop for hot real-time state — microsecond reads', 'Horizontal scaling by adding processes', 'Self-healing when the state is re-sent by clients (driver pings every few seconds)'],
    ['Gossip convergence and false-suspicion under GC pauses / network blips cause ownership churn', 'Rebalancing loses in-memory state for moved keys', 'Hard to reason about consistency for anything that is not ephemeral', 'Every service embedding the library couples to its version'],
  )}
  <p><b>Reuse:</b> sticky ownership of keys by in-memory workers (consistent hashing + membership) for <i>ephemeral, re-derivable</i>
  state like driver locations. <b>Caveat:</b> for durable, transactional state, Uber itself later moved away from this pattern — the 2021
  fulfillment-platform rewrite publicly described replacing a Cassandra + Ringpop-style architecture with Spanner to get transactions.</p>

  <h3>The microservice explosion (≈2014–2016)</h3>
  <p>Engineering headcount grew from hundreds to thousands. Matt Ranney's 2016 talk "What I Wish I Had Known Before Scaling Uber to 1000
  Services" is the best public source on this phase: microservices let teams ship independently, but at the cost of many languages, many
  RPC styles, hard-to-trace failures, huge logging volumes, and the need to load test and fail over in production. Service count grew
  to ≈1,000 by 2016 and later ≈2,200 "critical" services by 2020 (both approximate, as stated publicly).</p>
  ${c.table(['Benefit', 'Corresponding cost', 'What Uber built in response (public)'], [
    ['Independent deploys per team', 'Thousands of deploy pipelines; dependency version skew', 'Internal deploy platform with staged, per-zone rollouts'],
    ['Polyglot freedom', 'Duplicate libraries per language; on-call knowledge fragments', 'Converged on Go and Java for backend services'],
    ['Small blast radius per service (in theory)', 'Unknown transitive dependencies; failures cascade', 'Jaeger tracing, chaos/failure testing, load shedding'],
    ['Team autonomy', 'Ownership ambiguity, duplicated functionality', 'Service catalog / ownership metadata; later DOMA'],
    ['Smaller codebases', 'Cross-service features need N teams', 'DOMA gateways and extensions'],
  ])}
  ${c.callout('info', 'Multi-datacenter at the same time', `This era also introduced active multi-datacenter operation and the failover approach where driver phones held
  encrypted trip state as a backup for replay into the surviving datacenter (described in talks around 2015–2016). That story is covered in
  depth in <a href="#/multi-region-failover">Multi-Region, Cells &amp; Datacenter Failover</a>.`)}
  `;

  /* ------------------------------------------------------------------ */
  P.era3 = `
  <h2>Era 3 (≈2015–2019): turning one-off fixes into platforms</h2>
  <p>Once thousands of engineers depended on the same problems being solved (logging, metrics, tracing, workflows, ML, geo), Uber
  built shared platforms — and open-sourced a remarkable number of them. Each is a pattern you can name in an interview.</p>

  <h3>Kafka at scale, uReplicator and auditing (2015–2016 onward)</h3>
  <p>Kafka became the backbone for logs, events, CDC and stream processing. Uber publicly described running one of the largest Kafka
  deployments, at the order of <b>trillions of messages per day</b> (≈ approximate, stated in later blog posts). Two pieces are worth knowing:</p>
  <ul>
    <li><b>uReplicator (2016):</b> Kafka's original MirrorMaker rebalanced all consumers whenever topics or workers changed, causing replication stalls. uReplicator used a controller (built on Apache Helix) to assign topic-partitions to workers explicitly, avoiding stop-the-world rebalances for cross-datacenter replication into aggregate clusters.</li>
    <li><b>Chaperone (2016):</b> an auditing system that counts messages per time bucket at each stage (producer, regional, aggregate, consumer) to detect loss and duplication end-to-end.</li>
  </ul>
  <p><b>Reuse:</b> regional Kafka clusters + replication into an aggregate cluster for global consumers; explicit partition assignment for
  replication; <b>audit counts per hop</b> as a data-quality SLI. <b>Caveat:</b> modern Kafka (cooperative rebalancing, MirrorMaker 2) addresses
  some of the original pain — check the current state before building your own.</p>

  <h3>The big-data platform generations and Apache Hudi</h3>
  <p>Uber's 2018 post "Uber's Big Data Platform: 100+ Petabytes with Minute Latency" laid out generations: (1) before ≈2014, a
  warehouse (Vertica) fed by ad-hoc ETL — fast queries but not scalable or cheap, and pipelines were brittle; (2) a Hadoop data lake with
  Parquet, Hive, Presto and Spark — scalable but with snapshot-based ingestion and ≈24 h freshness; (3) <b>incremental ingestion</b> with
  <b>Hudi</b> (Hadoop Upserts Deletes and Incrementals), which Uber started ≈2016, open-sourced in 2017 and donated to Apache (top-level
  project in 2020). Hudi made record-level upserts and incremental pulls possible on the lake, pushing freshness toward minutes or tens of minutes.</p>
  ${c.code(`# Spark job upserting CDC rows from Kafka into a Hudi table (illustrative)
df.write.format("hudi") \\
  .option("hoodie.table.name", "trips") \\
  .option("hoodie.datasource.write.recordkey.field", "trip_uuid") \\
  .option("hoodie.datasource.write.precombine.field", "updated_at") \\
  .option("hoodie.datasource.write.partitionpath.field", "city_id,datestr") \\
  .option("hoodie.datasource.write.operation", "upsert") \\
  .option("hoodie.table.type", "MERGE_ON_READ") \\
  .mode("append").save("s3://lake/trips")
# Downstream jobs read only what changed since their last commit instant:
spark.read.format("hudi") \\
  .option("hoodie.datasource.query.type", "incremental") \\
  .option("hoodie.datasource.read.begin.instanttime", last_commit) \\
  .load("s3://lake/trips")`, { lang: 'python', title: 'Hudi upsert + incremental pull' })}
  <p>Deep dive: <a href="#/data-ml-platform">Data Platform, ML &amp; Fraud</a>.</p>

  <h3>Michelangelo — ML as a platform (blog 2017)</h3>
  <p>Before Michelangelo, ML at Uber was described as ad hoc: data scientists trained models on laptops or one-off clusters and each
  team built its own serving path, so models rarely made it to production reliably. Michelangelo (described in the 2017 post "Meet
  Michelangelo: Uber's Machine Learning Platform") standardised the workflow: manage data (with a <b>shared feature store</b>, offline in
  the lake and online in a low-latency store), train, evaluate, deploy, predict (online and batch), and monitor. Horovod (distributed deep
  learning training) was open-sourced in 2017 from the same ecosystem. <b>Reuse:</b> "one feature definition, offline + online stores,
  model registry, shadow/canary deploys". <b>Caveat:</b> platform teams must keep up with fast-moving ML tooling; later public posts describe
  significant evolution (deep learning, newer serving stacks).</p>

  <h3>Observability: Jaeger and M3</h3>
  ${c.table(['System', 'Problem', 'What it is', 'Public status'], [
    ['Jaeger', 'A request crossing dozens of services; no way to see where time went', 'Distributed tracing (OpenTracing-era; Dapper-inspired) with sampling, span storage and a UI', 'Created at Uber (≈2015), open-sourced 2017, CNCF project, graduated 2019'],
    ['M3', 'Graphite/whisper-based metrics stack couldn\'t keep up with metric volume and cardinality', 'Metrics platform: M3DB time-series DB, aggregation tier, query engine; Prometheus-compatible remote storage', 'Open-sourced 2018 (blog: "M3: Uber\'s Open Source, Large-scale Metrics Platform for Prometheus")'],
  ])}
  <p>Details and how to use them in a design: <a href="#/reliability-observability">Reliability, Load Shedding &amp; Observability</a>.</p>

  <h3>Cadence — durable workflows (open-sourced ≈2017)</h3>
  <p>Long-running business processes (driver onboarding, payouts, trip post-processing, retries over hours/days) were being built with
  ad-hoc queues, cron jobs and state tables — each team reinventing timeouts, retries and idempotency. <b>Cadence</b> lets you write the
  process as ordinary code; the engine persists every step's result (event sourcing) and replays the code deterministically after a crash.
  Its creators later founded Temporal (a fork, 2019).</p>
  ${c.code(`// Cadence-style workflow (Go, illustrative): a driver payout that survives crashes and deploys
func PayoutWorkflow(ctx workflow.Context, driverID string, week string) error {
    ao := workflow.ActivityOptions{
        StartToCloseTimeout: time.Minute,
        RetryPolicy: &cadence.RetryPolicy{InitialInterval: time.Second, BackoffCoefficient: 2,
            MaximumAttempts: 10},
    }
    ctx = workflow.WithActivityOptions(ctx, ao)

    var total Money
    if err := workflow.ExecuteActivity(ctx, ComputeEarnings, driverID, week).Get(ctx, &total); err != nil {
        return err
    }
    // Hold for fraud review window -- a durable timer, not a sleeping thread
    _ = workflow.Sleep(ctx, 24*time.Hour)
    // Idempotency key = workflow ID: retries never double-pay
    return workflow.ExecuteActivity(ctx, TransferToBank, driverID, total,
        workflow.GetInfo(ctx).WorkflowExecution.ID).Get(ctx, nil)
}`, { lang: 'go', title: 'Durable workflow instead of cron + state table' })}
  <p><b>Reuse:</b> any multi-step, long-running, must-complete process (trip settlement, refunds, onboarding) → durable workflow engine with
  idempotent activities. <b>Caveat:</b> workflow code must be deterministic (no wall-clock, random or direct I/O in the workflow body), and
  versioning running workflows across code changes needs discipline.</p>

  <h3>H3 — hexagonal geospatial index (open-sourced 2018)</h3>
  <p>Pricing, supply positioning and forecasting need to aggregate the city into cells. Square grids and S2 (quadrilateral cells) have
  neighbours at different distances (edge vs corner), which distorts smoothing and gradients. <b>H3</b> tiles the globe with hexagons
  (plus 12 pentagons per resolution, from an icosahedron projection) in 16 resolutions (0–15) with aperture 7 — each parent has ≈7 children.
  All six neighbours of a hexagon are equidistant, making k-ring smoothing and flows clean. Deep dive in
  <a href="#/geospatial-indexing">Geospatial indexing</a>.</p>
  ${c.code(`import h3                                  # h3-py v4 API names
cell = h3.latlng_to_cell(37.7749, -122.4194, 8)   # ~0.7 km^2 hexagon (res 8)
ring = h3.grid_disk(cell, 1)                       # the cell + its 6 neighbours
parent = h3.cell_to_parent(cell, 6)                # coarser aggregation level
# surge smoothing: multiplier(cell) = weighted avg over grid_disk(cell, k)`, { lang: 'python', title: 'H3 basics' })}

  <h3>Compute: from Mesos-era Peloton to Kubernetes</h3>
  <p>Uber's stateless services and batch jobs ran on separate clusters with poor utilisation. <b>Peloton</b> (blog 2018, open-sourced
  ≈2019) was a unified resource scheduler built on Apache Mesos to co-locate batch, stateless and stateful workloads with elastic
  resource sharing. In the 2020s Uber publicly described migrating its compute platform to <b>Kubernetes</b>, following the industry.
  <b>Reuse:</b> "co-locate batch and online workloads with priority/preemption to raise utilisation" is a valid cost lever; the caveat is
  noisy-neighbour isolation for latency-critical services. <b>Lesson:</b> bespoke infra built ahead of the ecosystem eventually pays a
  migration cost when the ecosystem catches up.</p>

  <h3>Languages and mobile</h3>
  <ul>
    <li><b>Backend languages:</b> early Python and Node.js gave way to <b>Go and Java</b> as the primary backend languages (Go for many
    high-throughput services, a large Go monorepo; Java for many platform and data systems). Uber also open-sourced Go libraries widely used
    outside (e.g. zap logging, fx dependency injection) — illustrative of standardising on a few languages with strong shared libraries.</li>
    <li><b>Mobile — RIBs (open-sourced 2017):</b> with the 2016 rider-app rewrite, Uber introduced RIBs (Router, Interactor, Builder), a
    cross-platform (iOS/Android) architecture where the tree of <i>business logic</i> scopes drives the app rather than the view tree, so
    hundreds of mobile engineers can work on isolated features (and state like "on trip" naturally maps to a subtree).</li>
  </ul>
  `;

  /* ------------------------------------------------------------------ */
  P.era4 = `
  <h2>Era 4 (≈2020 onward): consolidation — DOMA, Docstore, Spanner, Kubernetes</h2>
  <h3>Domain-Oriented Microservice Architecture (DOMA, blog 2020)</h3>
  <p>Uber's July 2020 post "Introducing Domain-Oriented Microservice Architecture" is the most interview-relevant document in this
  history because it describes the <i>correction</i>. Its four ideas:</p>
  ${c.table(['Concept', 'Definition (paraphrased)', 'Problem it addresses'], [
    ['Domains', 'A collection of one or more microservices tied to a logical grouping of functionality (≈70 domains were mentioned for ≈2,200 services — approximate)', 'Ownership and discoverability; think in tens of domains, not thousands of services'],
    ['Layered design', 'Domains are placed in layers (from infrastructure at the bottom, through business and product layers, to presentation and edge); a layer may depend on layers below it, not above', 'Dependency direction → no cycles; failure/blast-radius reasoning by layer'],
    ['Gateways', 'Each domain exposes a single entry point (gateway API); callers never call internal services of another domain', 'Fewer cross-domain edges; internals can be re-split or merged without callers noticing'],
    ['Extensions', 'Mechanisms for other teams to extend a domain\'s behaviour (logic extensions — plugin-like hooks; data extensions — attach custom data to core entities) without modifying the domain\'s core code', 'Prevents "fork the service" and "everyone edits the core" anti-patterns'],
  ])}
  ${c.code(`// A domain gateway + logic extension point (illustrative TypeScript-ish pseudocode)
// Domain: "pricing" — internal services: fare-calc, surge-reader, promo-eval, tolls
interface PricingGateway {
  quote(req: QuoteRequest): Promise<Quote>;     // the ONLY API other domains may call
}

// Extension interface owned by the pricing domain, implemented by other teams
interface QuoteExtension {
  name: string;
  appliesTo(req: QuoteRequest): boolean;        // e.g. product == "airport-shuttle"
  adjust(q: Quote, ctx: ExtCtx): Quote;         // bounded, sandboxed, time-limited
}

// Registered by the "airports" team without touching pricing internals:
registry.register<QuoteExtension>({
  name: "airport-fee",
  appliesTo: r => r.pickup.isAirport,
  adjust: (q, ctx) => q.addLineItem("Airport fee", ctx.airportFee(ctx.request.pickup)),
});`, { lang: 'typescript', title: 'DOMA: gateway + extension' })}
  ${c.callout('tip', 'How to use DOMA in an interview', `When you draw your high-level design, group boxes into <b>domains</b> (Marketplace/Fulfillment, Pricing, Maps/ETA, Payments, Identity, Comms),
  show <b>one gateway per domain</b>, and draw arrows only <b>downward</b> through layers. Then say: "inside a domain, the team can have one
  service or ten — the gateway is the contract." This instantly answers ownership, blast radius and evolvability questions.`)}

  <h3>Docstore (≈2020–2021)</h3>
  <p>Schemaless's narrow model (immutable cells, no transactions, async indexes) pushed complexity into every application. Uber
  publicly described evolving it into <b>Docstore</b>: a general-purpose, multi-model-ish document database on MySQL with schemas,
  partitions replicated with Raft, transactions within a partition and strongly consistent reads, plus CDC streams. Later posts
  described an integrated cache layer in front of it (CacheFront, ≈2024) to serve very high read rates with cache invalidation driven by the
  change stream. <b>Reuse:</b> "partition-local transactions + CDC-driven cache invalidation" is a great answer for trip/user storage.</p>

  <h3>Fulfillment platform rewrite on Spanner (blog 2021)</h3>
  <p>Uber's post "Uber's Fulfillment Platform: Ground-up Re-architecture to Accelerate Uber's Go/Get Strategy" described the core
  system that tracks orders, trips, offers and supply state. The earlier generation (built for single-rider trips) kept state in
  Cassandra with in-memory, Ringpop-sharded application logic; new products (batching, multi-leg, deliveries, reservations) needed
  <b>multi-entity transactional consistency</b> that was hard to get from that architecture. They moved the core state onto
  <b>Google Cloud Spanner</b> (externally consistent transactions) with application logic as mostly stateless services.</p>
  ${c.table(['Before (≈2014–2020)', 'After (≈2021+)', 'Why'], [
    ['Cassandra (eventual consistency) + in-memory state sharded with Ringpop', 'Spanner (transactions across entities, external consistency)', 'Batching/multi-leg require atomic updates across trip, offer and supply'],
    ['Consistency built in application code (locks, retries, reconciliation jobs)', 'Consistency from the database; stateless app tier', 'Fewer bespoke correctness mechanisms'],
    ['Low-latency local state', 'Higher per-operation latency (tens of ms commits), mitigated by design', 'Correctness and developer velocity valued over raw latency'],
  ])}
  ${c.callout('key', 'The big lesson of the rewrite', `The 2014-era design was optimal for "one rider, one driver, one trip" at hyper-growth. When the <b>product model</b> changed
  (many entities per order), the <b>consistency model</b> had to change. In an interview, tie database choice to the invariants the
  product needs (e.g. "a driver can hold at most one active offer" across many concurrent dispatchers) rather than to throughput alone.`)}

  <h3>Cloud and Kubernetes (2020s)</h3>
  <p>Uber operated largely in its own datacenters for most of its history. In 2023 it was publicly reported that Uber signed multi-year
  agreements to move significant infrastructure to Oracle Cloud and Google Cloud, and Uber engineering posts described migrating
  stateless and batch workloads to Kubernetes. <b>Reuse:</b> owning datacenters makes sense at very high steady utilisation; cloud makes
  sense for elasticity, managed services and focus. Either way, a cell/zone-aware deployment model (see
  <a href="#/multi-region-failover">multi-region</a>) carries over.</p>
  `;

  /* ------------------------------------------------------------------ */
  P.lab1 = `
  <h2>Live lab 1 — the interactive architecture timeline</h2>
  ${c.lab('Uber architecture timeline (click a milestone)', 'Each dot is a publicly described milestone. Filter by area, click a dot or a year, or press ▶ Tour. The card shows problem → what was built → what to reuse → caveats, and the "stack snapshot" shows what the architecture looked like at that point (green = new that year, struck-through = retired/superseded).', `
    <div class="ev-chips" id="ev-chips"></div>
    <div class="controls">
      <button class="btn btn-primary btn-sm" id="ev-tour">▶ Tour</button>
      <button class="btn btn-ghost btn-sm" id="ev-stop">■ Stop</button>
      <button class="btn btn-ghost btn-sm" id="ev-prev">◀ Prev</button>
      <button class="btn btn-ghost btn-sm" id="ev-next">Next ▶</button>
      <label><input type="checkbox" id="ev-onlyhi"> only well-documented (blog/talk with date)</label>
    </div>
    <div class="ev-years" id="ev-years"></div>
    <canvas id="ev-cv" style="height:300px"></canvas>
    <div class="ev-legend"><span>● filled = dated public blog/talk</span><span>○ hollow = approximate year or details</span><span>OSS = open-sourced</span><span>⌒ curve = later superseded by</span><span>pulsing = selected</span></div>
    <div id="ev-card"></div>
    <h4 style="margin:12px 0 6px">Stack snapshot at <span id="ev-snap-year">—</span></h4>
    <div class="ev-stack" id="ev-stack"></div>
    ${c.stats([
      { label: 'Milestones shown', value: '–', id: 'ev-s-n' },
      { label: 'Open-sourced by then', value: '–', id: 'ev-s-oss' },
      { label: 'Approx. service count', value: '–', id: 'ev-s-svc' },
      { label: 'Primary backend langs', value: '–', id: 'ev-s-lang' },
    ])}
  `)}`;

  /* ------------------------------------------------------------------ */
  const AREAS = {
    architecture: { name: 'Architecture & org', color: '#a78bfa' },
    storage: { name: 'Storage', color: '#3b82f6' },
    infra: { name: 'Infra & compute', color: '#14b8a6' },
    geo: { name: 'Geo & dispatch', color: '#22c55e' },
    data: { name: 'Data & ML', color: '#f97316' },
    reliability: { name: 'Reliability & observability', color: '#ec4899' },
  };
  const LAYERS = ['Edge / apps', 'Services', 'Storage', 'Data & ML', 'Infra & ops'];
  // conf: 'doc' = described in a dated public blog/talk; 'approx' = year or detail approximate
  const MS = [
    { y: 2010, area: 'architecture', t: 'Python "API" monolith + PostgreSQL', conf: 'approx', oss: false,
      problem: 'Launch a two-sided marketplace in one city with a tiny team; iterate weekly.',
      built: 'A Python monolith (internally "API") on a single PostgreSQL database for users, trips and billing. Uber engineers have referred to this starting point in later talks/posts.',
      reuse: 'Modular monolith + one relational DB until team size or a computable capacity cliff forces a split.',
      caveat: 'Single primary = the eventual cliff; the trips table grew fastest.',
      src: 'Referenced in later Uber talks/posts (e.g. Mezzanine and Postgres→MySQL posts describe the Postgres starting point).',
      add: [['Services', 'Python monolith "API"'], ['Storage', 'PostgreSQL (single primary)'], ['Edge / apps', 'Rider & driver apps']] },
    { y: 2012, area: 'geo', t: 'Real-time dispatch in Node.js', conf: 'approx', oss: false,
      problem: 'Thousands of driver phones streaming locations; matching must be sub-second; data is ephemeral.',
      built: 'A separate dispatch system in Node.js keeping supply/demand state in memory and pushing offers to phones.',
      reuse: 'Separate the high-rate ephemeral path from the durable transactional path early.',
      caveat: 'Second language/runtime from day one; in-memory state needs sharding + failure handling later.',
      src: 'Matt Ranney, "Scaling Uber\'s Real-time Market Platform" (2015 talk).',
      add: [['Services', 'Node.js dispatch (in-memory)']] },
    { y: 2014, area: 'storage', t: 'Project Mezzanine → Schemaless', conf: 'doc', oss: false,
      problem: 'Trip data on a single PostgreSQL instance projected to run out of capacity during 2014 growth.',
      built: 'Schemaless: append-only, versioned JSON cells keyed by (row key, column, ref key), sharded over many MySQL hosts, async indexes, triggers. Trips migrated under a deadline (Project Mezzanine).',
      reuse: 'Entity-keyed sharded storage with immutable versions and a change stream; migrate with dual-writes + shadow reads + cutover.',
      caveat: 'No cross-row transactions; apps absorbed complexity — later evolved into Docstore.',
      src: 'Uber Engineering blog, "Project Mezzanine: The Great Migration" and "Designing Schemaless…" series (2016).',
      add: [['Storage', 'Schemaless on MySQL']], rm: ['PostgreSQL (single primary)'] },
    { y: 2014, area: 'data', t: 'Hadoop data lake (2nd-gen big data platform)', conf: 'approx', oss: false,
      problem: 'Warehouse-centric ETL (Vertica) was costly to scale and brittle; data needed by many teams.',
      built: 'A Hadoop lake (HDFS, Parquet) with Hive, Presto and Spark; raw data ingested in bulk.',
      reuse: 'Separate cheap scalable storage from multiple query engines.',
      caveat: 'Snapshot ingestion → ≈24 h freshness; small-files and update problems led to Hudi.',
      src: '"Uber\'s Big Data Platform: 100+ Petabytes with Minute Latency" (2018 blog) — describes the generations.',
      add: [['Data & ML', 'Hadoop lake: HDFS + Hive/Presto/Spark']] },
    { y: 2015, area: 'infra', t: 'Ringpop + TChannel (open-sourced)', conf: 'doc', oss: true,
      problem: 'Shard in-memory dispatch state across many Node processes and route requests to the owner.',
      built: 'Ringpop: SWIM-style gossip membership + consistent-hash ring + request forwarding. TChannel: multiplexed RPC protocol.',
      reuse: 'Application-layer sharding for ephemeral, re-derivable state (driver locations).',
      caveat: 'Gossip flapping and rebalancing churn; not suitable for durable transactional state — core fulfillment later moved to Spanner.',
      src: 'Uber Engineering blog / GitHub (2015); Ranney talk (2015).',
      add: [['Infra & ops', 'Ringpop / TChannel']] },
    { y: 2015, area: 'reliability', t: 'Multi-DC failover with phone-held trip state', conf: 'approx', oss: false,
      problem: 'A datacenter failure must not lose in-flight trips; cross-DC replication lags.',
      built: 'Active multi-DC; driver phones held encrypted trip state as a backup and replayed it to the surviving DC after failover (as described in talks ≈2015–2016).',
      reuse: 'Use the client as a replication source of last resort for small, critical, in-flight state.',
      caveat: 'Historical technique; requires careful encryption, versioning and conflict rules. See the multi-region module.',
      src: 'Uber conference talks ≈2015–2016 on dispatch and datacenter failover.',
      add: [['Infra & ops', 'Multi-DC active failover']] },
    { y: 2016, area: 'architecture', t: '≈1,000 microservices', conf: 'approx', oss: false,
      problem: 'Hundreds → thousands of engineers on one codebase; deploy contention.',
      built: 'Decomposition into many microservices in several languages with independent deploys.',
      reuse: 'Split along team boundaries for velocity during growth; invest early in tracing, RPC standards, ownership metadata.',
      caveat: 'Sprawl: call depth, ownership ambiguity, polyglot tax. Matt Ranney: "What I Wish I Had Known Before Scaling Uber to 1000 Services" (2016).',
      src: 'Matt Ranney talk (2016).',
      add: [['Services', '≈1,000 microservices (Go, Java, Node, Python)'], ['Storage', 'Cassandra (fulfillment state)']], rm: ['Python monolith "API"'] },
    { y: 2016, area: 'storage', t: 'Why Uber switched from Postgres to MySQL', conf: 'doc', oss: false,
      problem: 'Write amplification, physical replication bandwidth, replica issues, upgrade pain, connection cost (for Uber\'s workload/version).',
      built: 'Standardised on MySQL/InnoDB as the storage engine beneath their own sharding layers.',
      reuse: 'Choose storage by workload fit (update pattern, index count, replication method) and operational expertise.',
      caveat: 'Community rebuttals noted version/config-specific points; several improved in later Postgres versions.',
      src: 'Uber Engineering blog, "Why Uber Engineering Switched from Postgres to MySQL" (July 2016).',
      add: [['Storage', 'MySQL fleet (InnoDB)']] },
    { y: 2016, area: 'data', t: 'uReplicator & Chaperone for Kafka', conf: 'doc', oss: true,
      problem: 'MirrorMaker rebalances stalled cross-DC replication; no end-to-end loss detection.',
      built: 'uReplicator: Helix-controlled partition assignment for replication. Chaperone: per-hop message audit counts.',
      reuse: 'Regional → aggregate Kafka; audit counts per hop as a data-quality SLI.',
      caveat: 'Modern Kafka tooling (MM2, cooperative rebalancing) covers some of this now.',
      src: 'Uber Engineering blog posts on uReplicator and Chaperone (2016).',
      add: [['Data & ML', 'Kafka + uReplicator + Chaperone']] },
    { y: 2016, area: 'architecture', t: 'Rider app rewrite & RIBs (OSS 2017)', conf: 'doc', oss: true,
      problem: 'Hundreds of mobile engineers on one app; view-driven architecture couples features.',
      built: 'RIBs (Router, Interactor, Builder): business-logic tree drives the app, cross-platform iOS/Android patterns.',
      reuse: 'Scope state by app lifecycle (logged-in → on-trip) to isolate features and teams.',
      caveat: 'Framework learning curve; boilerplate (mitigated by tooling).',
      src: 'Uber Engineering blog on the rider app rewrite (2016) and RIBs open-source release (2017).',
      add: [['Edge / apps', 'RIBs mobile architecture']] },
    { y: 2017, area: 'data', t: 'Apache Hudi open-sourced (started ≈2016)', conf: 'doc', oss: true,
      problem: 'Lake freshness ≈24 h; updates required rewriting whole partitions.',
      built: 'Hudi: record-level upserts/deletes and incremental pulls on the lake (copy-on-write / merge-on-read).',
      reuse: 'Incremental CDC into the lake; GDPR deletes; incremental downstream ETL.',
      caveat: 'Table services (compaction, cleaning) need tuning; alternatives today: Iceberg, Delta.',
      src: 'Uber blog posts on Hudi (2017+); Apache top-level project (2020).',
      add: [['Data & ML', 'Apache Hudi (incremental lake)']] },
    { y: 2017, area: 'data', t: 'Michelangelo ML platform', conf: 'doc', oss: false,
      problem: 'ML built ad hoc per team; models rarely reached reliable production.',
      built: 'End-to-end platform: feature store (offline + online), training, evaluation, deployment, online/batch prediction, monitoring.',
      reuse: 'One feature definition for training and serving; model registry; shadow + canary deploys.',
      caveat: 'Must evolve with ML tooling (deep learning, new serving stacks).',
      src: '"Meet Michelangelo: Uber\'s Machine Learning Platform" (Sept 2017 blog).',
      add: [['Data & ML', 'Michelangelo (feature store, training, serving)']] },
    { y: 2017, area: 'reliability', t: 'Jaeger open-sourced', conf: 'doc', oss: true,
      problem: 'Requests across dozens of services; impossible to see where latency/errors come from.',
      built: 'Jaeger distributed tracing (created ≈2015); later a CNCF graduated project (2019).',
      reuse: 'Trace context propagation + sampling + critical-path analysis in every design.',
      caveat: 'Instrumentation coverage and sampling strategy decide usefulness; now OpenTelemetry-based.',
      src: 'Uber Engineering blog "Evolving Distributed Tracing at Uber Engineering" (2017); CNCF.',
      add: [['Infra & ops', 'Jaeger tracing']] },
    { y: 2017, area: 'infra', t: 'Cadence workflow engine', conf: 'doc', oss: true,
      problem: 'Every team reinventing retries, timers and state machines for long-running processes.',
      built: 'Cadence: durable, fault-oblivious workflow code with event-sourced history and deterministic replay.',
      reuse: 'Payouts, refunds, onboarding, trip settlement as durable workflows with idempotent activities.',
      caveat: 'Determinism constraints; workflow versioning. Forked into Temporal (2019) by its creators.',
      src: 'Cadence GitHub / Uber blog posts.',
      add: [['Infra & ops', 'Cadence workflows']] },
    { y: 2018, area: 'geo', t: 'H3 hexagonal index open-sourced', conf: 'doc', oss: true,
      problem: 'Square/quad cells distort neighbour distances for pricing, forecasting, smoothing.',
      built: 'H3: hierarchical hexagonal grid, 16 resolutions, aperture 7, equidistant neighbours.',
      reuse: 'Aggregate supply/demand per hexagon; k-ring smoothing for surge.',
      caveat: 'Children don\'t perfectly tile parents (approximate containment); pentagons exist.',
      src: '"H3: Uber\'s Hexagonal Hierarchical Spatial Index" (June 2018 blog).',
      add: [['Data & ML', 'H3 hex index']] },
    { y: 2018, area: 'reliability', t: 'M3 metrics platform open-sourced', conf: 'doc', oss: true,
      problem: 'Graphite-based metrics couldn\'t handle volume and cardinality.',
      built: 'M3: M3DB time-series storage, aggregation tier and query engine; Prometheus-compatible.',
      reuse: 'Separate metrics ingestion/aggregation/storage tiers; cardinality controls.',
      caveat: 'Operating a metrics platform is a big investment; managed options exist today.',
      src: '"M3: Uber\'s Open Source, Large-scale Metrics Platform for Prometheus" (Aug 2018 blog).',
      add: [['Infra & ops', 'M3 metrics']] },
    { y: 2018, area: 'infra', t: 'Peloton unified scheduler', conf: 'approx', oss: true,
      problem: 'Separate clusters for batch and stateless services → low utilisation.',
      built: 'Peloton on Apache Mesos: unified scheduling of batch, stateless and stateful jobs with elastic sharing (open-sourced ≈2019).',
      reuse: 'Co-locate batch + online with priority/preemption to raise utilisation.',
      caveat: 'Superseded by industry move to Kubernetes.',
      src: 'Uber Engineering blog on Peloton (2018).',
      add: [['Infra & ops', 'Peloton (Mesos)']] },
    { y: 2020, area: 'architecture', t: 'DOMA: Domain-Oriented Microservice Architecture', conf: 'doc', oss: false,
      problem: '≈2,200 critical microservices; features spanning many teams; unclear ownership and blast radius.',
      built: 'Group services into ≈70 domains, arranged in layers, each behind a gateway, extended via logic/data extensions.',
      reuse: 'Draw domains + gateways + downward-only dependencies in every large design.',
      caveat: 'Requires governance; gateways can become bottleneck teams if extension points are poor.',
      src: '"Introducing Domain-Oriented Microservice Architecture" (July 2020 blog).',
      add: [['Services', '≈2,200 services in ≈70 domains (DOMA)']], rm: ['≈1,000 microservices (Go, Java, Node, Python)'] },
    { y: 2021, area: 'storage', t: 'Docstore (evolution of Schemaless)', conf: 'approx', oss: false,
      problem: 'Applications needed schemas, transactions, consistent reads and richer queries.',
      built: 'Docstore: distributed document database on MySQL with Raft-replicated partitions and partition-local transactions, CDC.',
      reuse: 'Partition-local ACID + CDC streams + cache invalidation from CDC.',
      caveat: 'Cross-partition transactions still limited; design partition keys carefully.',
      src: '"Evolving Schemaless into a Distributed SQL Database" (Uber blog, ≈2021).',
      add: [['Storage', 'Docstore']], rm: ['Schemaless on MySQL'] },
    { y: 2021, area: 'storage', t: 'Fulfillment platform rebuilt on Spanner', conf: 'doc', oss: false,
      problem: 'New products (batching, multi-leg, deliveries) need multi-entity transactional consistency the Cassandra + in-memory design lacked.',
      built: 'Core fulfillment state moved to Google Cloud Spanner; mostly stateless application services.',
      reuse: 'Pick the consistency model from product invariants; buy correctness from the DB instead of building it in app code.',
      caveat: 'Higher commit latency than in-memory; cloud dependency; cost.',
      src: '"Uber\'s Fulfillment Platform: Ground-up Re-architecture to Accelerate Uber\'s Go/Get Strategy" (2021 blog).',
      add: [['Storage', 'Spanner (fulfillment state)']], rm: ['Cassandra (fulfillment state)'] },
    { y: 2022, area: 'geo', t: 'DeepETA (deep learning ETA)', conf: 'doc', oss: false,
      problem: 'Routing-engine ETAs miss real-world effects; a better ETA improves matching and pricing.',
      built: 'A deep model predicting a residual on top of the routing engine\'s ETA, served with low latency.',
      reuse: '"Physics + ML residual" pattern: keep the deterministic baseline as fallback.',
      caveat: 'Model in the critical path → needs fallbacks and skew monitoring.',
      src: '"DeepETA: How Uber Predicts Arrival Times Using Deep Learning" (2022 blog).',
      add: [['Data & ML', 'DeepETA residual model']] },
    { y: 2023, area: 'infra', t: 'Kubernetes & cloud migration', conf: 'approx', oss: false,
      problem: 'Bespoke compute stack vs industry ecosystem; datacenter capex and elasticity.',
      built: 'Migration of stateless/batch workloads to Kubernetes; multi-year cloud agreements publicly reported in 2023.',
      reuse: 'Standard platforms where the ecosystem has caught up; keep cells/zones as the unit of deployment.',
      caveat: 'Large migrations take years; dual-running costs.',
      src: 'Uber engineering posts on Kubernetes migration; 2023 press reports on cloud agreements.',
      add: [['Infra & ops', 'Kubernetes + public cloud']], rm: ['Peloton (Mesos)'] },
    { y: 2024, area: 'storage', t: 'Integrated cache in front of Docstore', conf: 'approx', oss: false,
      problem: 'Very high read rates on Docstore; per-team caches had inconsistent invalidation.',
      built: 'An integrated caching layer (described as CacheFront) with CDC-driven invalidation.',
      reuse: 'Cache owned by the database layer, invalidated from the change stream — not by each app.',
      caveat: 'Details beyond the public post are not covered here.',
      src: 'Uber blog on CacheFront (≈2024).',
      add: [['Storage', 'CacheFront (CDC-invalidated cache)']] },
  ];

  function lab1(root, ctx) {
    const $ = (s) => root.querySelector(s);
    const cv = $('#ev-cv');
    const st = { areas: new Set(Object.keys(AREAS)), onlyDoc: false, sel: 0, hover: -1, touring: false, tourAcc: 0, phase: 0, dots: [] };
    const Y0 = 2009.5, Y1 = 2024.5;
    const laneKeys = Object.keys(AREAS);

    function visible() {
      return MS.map((m, i) => i).filter((i) => st.areas.has(MS[i].area) && (!st.onlyDoc || MS[i].conf === 'doc'));
    }

    // filter chips
    $('#ev-chips').innerHTML = laneKeys
      .map((k) => `<button class="ev-chip" data-a="${k}"><span class="dot" style="background:${AREAS[k].color}"></span>${AREAS[k].name}</button>`)
      .join('');
    root.querySelectorAll('#ev-chips .ev-chip').forEach((b) =>
      b.addEventListener('click', () => {
        const a = b.dataset.a;
        if (st.areas.has(a) && st.areas.size > 1) st.areas.delete(a);
        else st.areas.add(a);
        b.classList.toggle('off', !st.areas.has(a));
        ensureSelVisible();
        renderAll();
      }),
    );
    $('#ev-onlyhi').addEventListener('change', (e) => {
      st.onlyDoc = e.target.checked;
      ensureSelVisible();
      renderAll();
    });

    function ensureSelVisible() {
      const v = visible();
      if (!v.length) return;
      if (!v.includes(st.sel)) {
        // pick the visible milestone closest in time
        let best = v[0];
        v.forEach((i) => { if (Math.abs(MS[i].y - MS[st.sel].y) < Math.abs(MS[best].y - MS[st.sel].y)) best = i; });
        st.sel = best;
      }
    }
    function step(dir) {
      const v = visible();
      if (!v.length) return;
      const k = v.indexOf(st.sel);
      st.sel = v[(k + dir + v.length) % v.length];
      renderAll();
    }
    $('#ev-prev').addEventListener('click', () => { st.touring = false; step(-1); });
    $('#ev-next').addEventListener('click', () => { st.touring = false; step(1); });
    $('#ev-tour').addEventListener('click', () => {
      st.touring = true;
      st.tourAcc = 0;
      const v = visible();
      if (v.length && st.sel === v[v.length - 1]) st.sel = v[0];
      renderAll();
    });
    $('#ev-stop').addEventListener('click', () => { st.touring = false; });

    function renderYears() {
      const v = visible();
      const years = [...new Set(v.map((i) => MS[i].y))].sort((a, b) => a - b);
      $('#ev-years').innerHTML = years
        .map((y) => `<button class="btn btn-ghost btn-sm${MS[st.sel].y === y ? ' active' : ''}" data-y="${y}">${y}</button>`)
        .join('');
      root.querySelectorAll('#ev-years button').forEach((b) =>
        b.addEventListener('click', () => {
          st.touring = false;
          const y = Number(b.dataset.y);
          const v2 = visible().filter((i) => MS[i].y === y);
          // clicking the same year again cycles through its milestones
          const k = v2.indexOf(st.sel);
          st.sel = v2[(k + 1) % v2.length];
          renderAll();
        }),
      );
    }

    function renderCard() {
      const m = MS[st.sel];
      const a = AREAS[m.area];
      $('#ev-card').innerHTML = `<div class="ev-card" style="border-left:4px solid ${a.color}">
        <h4>${m.y} · ${m.t}
          <span class="ev-tag" style="background:${a.color}">${a.name}</span>
          <span class="ev-conf">${m.conf === 'doc' ? 'dated public source' : '≈ approximate year/details'}</span>
          ${m.oss ? '<span class="ev-conf">open-sourced</span>' : ''}
        </h4>
        <div class="ev-grid">
          <div><b>Problem</b>${m.problem}</div>
          <div><b>What they built</b>${m.built}</div>
          <div><b>Reuse in an interview</b>${m.reuse}</div>
          <div><b>Caveats</b>${m.caveat}</div>
        </div>
        <div class="ev-src">Source (look up by title): ${m.src}</div>
      </div>`;
    }

    function renderStack() {
      const Y = MS[st.sel].y;
      const live = new Map(); // name -> {layer, yAdded}
      const goneNow = [];
      MS.filter((m) => m.y <= Y).forEach((m) => {
        (m.add || []).forEach(([layer, name]) => live.set(name, { layer, y: m.y }));
        (m.rm || []).forEach((name) => {
          const it = live.get(name);
          if (it) {
            live.delete(name);
            if (m.y === Y) goneNow.push({ name, layer: it.layer });
          }
        });
      });
      $('#ev-snap-year').textContent = 'end of ' + Y;
      $('#ev-stack').innerHTML = LAYERS.map((L) => {
        const items = [...live.entries()].filter(([, v]) => v.layer === L)
          .map(([n, v]) => `<div class="${v.y === Y ? 'new' : ''}">${v.y === Y ? '＋ ' : '• '}${n}</div>`);
        const gone = goneNow.filter((g) => g.layer === L).map((g) => `<div class="gone">${g.name}</div>`);
        return `<div><b>${L}</b>${items.join('') || '<span class="muted">—</span>'}${gone.join('')}</div>`;
      }).join('');
      const oss = MS.filter((m) => m.oss && m.y <= Y).length;
      setStat('#ev-s-n', String(visible().length));
      setStat('#ev-s-oss', oss + ' projects');
      setStat('#ev-s-svc', Y <= 2012 ? 'monolith + dispatch' : Y <= 2015 ? 'hundreds (≈)' : Y <= 2019 ? '≈1,000+' : '≈2,200 in ≈70 domains', Y <= 2015 ? 'good' : Y <= 2019 ? 'bad' : 'warn');
      setStat('#ev-s-lang', Y <= 2013 ? 'Python, Node.js' : Y <= 2016 ? 'Python, Node, Go, Java' : 'Go, Java (≈)');
    }
    function setStat(id, text, tone) {
      const el = $(id);
      if (!el) return;
      el.querySelector('.stat-value').textContent = text;
      el.className = 'stat' + (tone ? ' stat-' + tone : '');
    }

    function draw() {
      const p = sim.prepCanvas(cv);
      if (!p) return;
      const { ctx: g, w, h } = p;
      const L = 150, R = 18, T = 24, B = 24;
      const X = (y) => L + ((y - Y0) / (Y1 - Y0)) * (w - L - R);
      const laneH = (h - T - B) / laneKeys.length;
      // era bands
      const eras = [[2009.5, 2013.5, 'monolith'], [2013.5, 2016.5, 'hyper-growth'], [2016.5, 2019.5, 'platforms'], [2019.5, 2024.5, 'consolidation']];
      eras.forEach(([a, b, name], i) => {
        g.fillStyle = i % 2 ? 'rgba(255,255,255,.025)' : 'rgba(255,255,255,.05)';
        g.fillRect(X(a), T, X(b) - X(a), h - T - B);
        g.fillStyle = '#94a3b8';
        g.font = '11px sans-serif';
        g.textAlign = 'center';
        g.fillText(name, (X(a) + X(b)) / 2, 14);
      });
      // lanes
      g.textAlign = 'right';
      laneKeys.forEach((k, i) => {
        const y = T + laneH * (i + 0.5);
        g.strokeStyle = 'rgba(148,163,184,.18)';
        g.beginPath(); g.moveTo(L, y); g.lineTo(w - R, y); g.stroke();
        g.fillStyle = st.areas.has(k) ? AREAS[k].color : '#475569';
        g.font = '12px sans-serif';
        g.fillText(AREAS[k].name, L - 8, y + 4);
      });
      // years axis
      g.textAlign = 'center';
      g.fillStyle = '#94a3b8';
      g.font = '10px sans-serif';
      for (let y = 2010; y <= 2024; y++) g.fillText(String(y), X(y), h - 8);
      // selected-year cursor
      const sm = MS[st.sel];
      g.strokeStyle = 'rgba(234,179,8,.6)';
      g.setLineDash([4, 4]);
      g.beginPath(); g.moveTo(X(sm.y), T); g.lineTo(X(sm.y), h - B); g.stroke();
      g.setLineDash([]);
      // dots
      const v = visible();
      st.dots = [];
      const groups = {};
      v.forEach((i) => { const key = MS[i].y + MS[i].area; (groups[key] = groups[key] || []).push(i); });
      Object.values(groups).forEach((arr) => {
        arr.forEach((i, k) => {
          const m = MS[i];
          const x = X(m.y) + (k - (arr.length - 1) / 2) * 16;
          const y = T + laneH * (laneKeys.indexOf(m.area) + 0.5);
          st.dots.push({ i, x, y });
        });
      });
      // links: draw "superseded by" arrows between milestones that remove something added by another
      v.forEach((i) => {
        (MS[i].rm || []).forEach((name) => {
          const src = MS.findIndex((m) => (m.add || []).some(([, n]) => n === name));
          const a = st.dots.find((d) => d.i === src), b = st.dots.find((d) => d.i === i);
          if (a && b) {
            g.strokeStyle = 'rgba(148,163,184,.35)';
            g.beginPath(); g.moveTo(a.x, a.y);
            g.bezierCurveTo((a.x + b.x) / 2, a.y - 20, (a.x + b.x) / 2, b.y - 20, b.x, b.y);
            g.stroke();
          }
        });
      });
      st.dots.forEach((d) => {
        const m = MS[d.i];
        const col = AREAS[m.area].color;
        const r = d.i === st.sel ? 9 : d.i === st.hover ? 8 : 6;
        if (d.i === st.sel) {
          const pr = 10 + 8 * ((st.phase % 20) / 20);
          g.strokeStyle = col;
          g.globalAlpha = 1 - (st.phase % 20) / 20;
          g.beginPath(); g.arc(d.x, d.y, pr, 0, Math.PI * 2); g.stroke();
          g.globalAlpha = 1;
        }
        g.beginPath(); g.arc(d.x, d.y, r, 0, Math.PI * 2);
        if (m.conf === 'doc') { g.fillStyle = col; g.fill(); }
        else { g.fillStyle = '#0b1222'; g.fill(); g.strokeStyle = col; g.lineWidth = 2; g.stroke(); g.lineWidth = 1; }
        if (m.oss) { g.fillStyle = '#e2e8f0'; g.font = '9px sans-serif'; g.textAlign = 'center'; g.fillText('OSS', d.x, d.y - r - 3); }
      });
      // hover label
      const hv = st.dots.find((d) => d.i === st.hover) || st.dots.find((d) => d.i === st.sel);
      if (hv) {
        const text = MS[hv.i].y + ' · ' + MS[hv.i].t;
        g.font = '12px sans-serif';
        const tw = g.measureText(text).width + 12;
        let bx = Math.min(Math.max(hv.x - tw / 2, L), w - R - tw);
        const by = hv.y + 14 > h - B - 20 ? hv.y - 34 : hv.y + 12;
        g.fillStyle = 'rgba(15,23,42,.92)';
        g.fillRect(bx, by, tw, 20);
        g.strokeStyle = AREAS[MS[hv.i].area].color;
        g.strokeRect(bx, by, tw, 20);
        g.fillStyle = '#e2e8f0';
        g.textAlign = 'left';
        g.fillText(text, bx + 6, by + 14);
      }
    }

    function hit(ev) {
      const r = cv.getBoundingClientRect();
      const x = ev.clientX - r.left, y = ev.clientY - r.top;
      let best = -1, bd = 14 * 14;
      st.dots.forEach((d) => { const dd = (d.x - x) ** 2 + (d.y - y) ** 2; if (dd < bd) { bd = dd; best = d.i; } });
      return best;
    }
    cv.addEventListener('mousemove', (ev) => { st.hover = hit(ev); cv.style.cursor = st.hover >= 0 ? 'pointer' : 'default'; });
    cv.addEventListener('mouseleave', () => { st.hover = -1; });
    cv.addEventListener('click', (ev) => {
      const i = hit(ev);
      if (i >= 0) { st.touring = false; st.sel = i; renderAll(); }
    });

    function renderAll() {
      renderYears();
      renderCard();
      renderStack();
      draw();
    }
    renderAll();
    ctx.interval(() => {
      st.phase++;
      if (st.touring) {
        st.tourAcc += 60;
        if (st.tourAcc >= 2600) {
          st.tourAcc = 0;
          const v = visible();
          const k = v.indexOf(st.sel);
          if (k >= v.length - 1) st.touring = false;
          else { st.sel = v[k + 1]; renderAll(); return; }
        }
      }
      draw();
    }, 60);
  }

  /* ------------------------------------------------------------------ */
  P.lessons = `
  <h2>Lessons and trade-offs across the eras</h2>
  ${c.table(['Lesson', 'Evidence from the history', 'How a staff engineer applies it'], [
    ['Scarce resource changes per era', 'Speed (monolith) → capacity (Schemaless) → team autonomy (microservices) → coherence (DOMA)', 'State which resource you are optimising now and what you will re-optimise later'],
    ['Capacity cliffs set migration deadlines', 'Mezzanine ran against a projected exhaustion date in 2014', 'Compute the runway; start migrations at ≥2× the time you think they take'],
    ['Narrow primitives push complexity up', 'Schemaless (no transactions) → Docstore (transactions, schemas)', 'Give product teams the invariants they need from the platform, or they rebuild them badly'],
    ['Consistency model follows product model', 'Single-trip dispatch on Cassandra + in-memory state → multi-entity fulfillment on Spanner', 'Derive DB choice from invariants ("one active offer per driver"), not throughput alone'],
    ['Service count is not the cost — edges are', 'DOMA: domains, gateways, layers to cut cross-domain coupling', 'Track calls per request, teams per change, and cycle-free dependency direction'],
    ['Build only what doesn\'t exist yet', 'Ringpop, Peloton, Schemaless were later superseded; Jaeger, H3, Hudi, M3 became community standards', 'Before building: is it core differentiation, and will the ecosystem catch up within 2–3 years?'],
    ['Observability before decomposition', 'Ranney (2016): tracing, logging volume and RPC standards were painful to retrofit', 'Mandate trace propagation, standard RPC, ownership metadata before the 50th service'],
    ['Polyglot has a compounding tax', 'Python + Node + Go + Java → converged on Go and Java', 'Allow ≤2–3 backend languages with first-class shared libraries'],
  ])}
  ${c.callout('danger', 'Anti-lessons — don\'t over-learn from Uber', `<ul>
    <li><b>"Uber did microservices, so should we."</b> Uber had thousands of engineers and hyper-growth; your 40-person team doesn't.</li>
    <li><b>"Uber left Postgres, so Postgres doesn't scale."</b> The post was about a specific workload, version and sharding approach.</li>
    <li><b>"Build your own datastore."</b> Uber did in 2014 because the managed options for its constraints didn't exist; in 2021 it chose Spanner.</li>
  </ul>`)}
  `;

  /* ------------------------------------------------------------------ */
  P.lab2 = `
  <h2>Live lab 2 — monolith vs microservices vs DOMA</h2>
  <p>A synthetic but mechanistic model: services (or modules) get owners and call edges generated from simple rules; then the lab
  <b>simulates hundreds of requests</b> through the call graph — each call has latency, a 1% chance of a tail event, and a chance to
  propagate failures. Bad deploys are injected to measure blast radius. Rules:</p>
  <ul class="small">
    <li><b>Monolith:</b> modules call each other in-process (≈0.05 ms); one deployable; release trains twice a day carry every team's changes.</li>
    <li><b>Microservices:</b> each service calls others anywhere (popular services attract more callers; upward calls and cycles allowed — "sprawl"); every call is a network hop.</li>
    <li><b>DOMA:</b> services grouped into domains arranged in layers; cross-domain calls must go <b>down</b> a layer and only to the target domain's <b>gateway</b>; gateways contain failures with higher probability (fallbacks/bulkheads at the boundary).</li>
  </ul>
  ${c.lab('Architecture simulator', 'Pick an architecture, change teams/services, then inject a bad deploy and watch failure propagate through live request traces. The comparison chart recomputes all three architectures with the same parameters.', `
    <div class="controls">
      <button class="btn btn-sm" id="ev2-m-monolith">Monolith</button>
      <button class="btn btn-sm" id="ev2-m-micro">Microservices</button>
      <button class="btn btn-sm" id="ev2-m-doma">DOMA</button>
      <label>Teams <input type="range" id="ev2-teams" min="5" max="300" step="5" value="60"> <span class="control-val" id="ev2-teams-v">60</span></label>
      <label>Services / modules <input type="range" id="ev2-svc" min="20" max="600" step="10" value="160"> <span class="control-val" id="ev2-svc-v">160</span></label>
    </div>
    <div class="controls">
      <label>Avg calls out per service <input type="range" id="ev2-fan" min="1" max="4" step="0.2" value="2.2"> <span class="control-val" id="ev2-fan-v">2.2</span></label>
      <label>Services per domain (DOMA) <input type="range" id="ev2-dsz" min="4" max="40" step="1" value="12"> <span class="control-val" id="ev2-dsz-v">12</span></label>
      <label>Network hop <input type="range" id="ev2-hop" min="0.5" max="5" step="0.5" value="1.5"> <span class="control-val" id="ev2-hop-v">1.5 ms</span></label>
      <button class="btn btn-danger btn-sm" id="ev2-bad">💥 Bad deploy</button>
      <button class="btn btn-ghost btn-sm" id="ev2-seed">🔀 Reshuffle</button>
    </div>
    <canvas id="ev2-cv" style="height:380px"></canvas>
    ${c.stats([
      { label: 'Deployable units', value: '–', id: 'ev2-s-units' },
      { label: 'Call edges (cross-team)', value: '–', id: 'ev2-s-edges' },
      { label: 'Calls / user request', value: '–', id: 'ev2-s-calls' },
      { label: 'Latency p50 / p99', value: '–', id: 'ev2-s-lat' },
      { label: 'Requests hitting a tail', value: '–', id: 'ev2-s-tail' },
      { label: 'Avg bad-deploy blast radius', value: '–', id: 'ev2-s-blast' },
      { label: 'Releases blocked by others', value: '–', id: 'ev2-s-block' },
      { label: 'Interfaces per team', value: '–', id: 'ev2-s-cog' },
    ])}
    <div class="grid-2">
      <div><h4 style="margin:8px 0 4px">Same parameters, three architectures (relative)</h4><canvas id="ev2-cmp" style="height:250px"></canvas></div>
      <div><h4 style="margin:8px 0 4px">Event log</h4><div class="log" id="ev2-log"></div></div>
    </div>
  `)}
  ${c.callout('info', 'What to notice', `<ul>
    <li>At 60 teams the monolith's <b>releases blocked by someone else's bug</b> is ≈70% (1 − 0.99<sup>120</sup>) — that's the people-scaling wall, not CPU.</li>
    <li>Microservices fix that, but <b>calls per request</b> and <b>requests hitting a tail</b> climb with fan-out; tail latency becomes normal.</li>
    <li>DOMA keeps independent deploys while cutting <b>interfaces per team</b> (you integrate with gateways, not services), bounding depth via layers, and shrinking blast radius via containment at gateways.</li>
    <li>Turn the fan-out to 3+ in microservices mode and press 💥 a few times: a few bad deploys take out a third to half of all requests, most do almost nothing — and nothing in the service's name tells you which. In DOMA the high-impact services are <b>predictable</b>: the ones in the top (edge/presentation) layers that every request crosses — so that's where you put the strictest canaries.</li>
  </ul>`)}
  `;

  /* ------------------------------------------------------------------ */
  const LAYER_NAMES = ['edge', 'presentation', 'product', 'business', 'infrastructure'];

  function buildGraph(mode, S, T, fan, dsz, seed) {
    const rnd = sim.rng(seed);
    const nodes = [];
    const out = [];
    const edgeSet = new Set();
    const addEdge = (a, b, gw) => {
      if (a === b) return;
      const k = a + '>' + b;
      if (edgeSet.has(k)) return;
      edgeSet.add(k);
      out[a].push({ to: b, gw: !!gw });
    };
    const kOut = () => { // fan ± 1 (low variance so the graph shape is driven by the rules, not luck)
      const base = Math.floor(fan) + (rnd() < fan - Math.floor(fan) ? 1 : 0);
      const j = rnd();
      return Math.max(0, base + (j < 0.2 ? -1 : j > 0.8 ? 1 : 0));
    };
    if (mode === 'doma') {
      const D = Math.max(3, Math.round(S / dsz));
      const domains = [];
      for (let d = 0; d < D; d++) {
        const f = d / D;
        const layer = d === 0 ? 0 : f < 0.18 ? 1 : f < 0.45 ? 2 : f < 0.78 ? 3 : 4;
        domains.push({ id: d, layer, nodes: [] });
      }
      for (let i = 0; i < S; i++) {
        const d = Math.min(D - 1, Math.floor((i * D) / S));
        const local = domains[d].nodes.length;
        domains[d].nodes.push(i);
        const teamsPer = T / D;
        const size = Math.ceil(S / D);
        const team = Math.min(T - 1, Math.floor(d * teamsPer + Math.floor((local * Math.max(1, teamsPer)) / size)));
        nodes.push({ id: i, domain: d, layer: domains[d].layer, team, gw: local === 0 });
        out.push([]);
      }
      nodes.forEach((n) => {
        const dom = domains[n.domain];
        const lower = domains.filter((x) => x.layer > dom.layer);
        const inner = dom.nodes.slice(1);
        const localIdx = dom.nodes.indexOf(n.id);
        if (n.gw) {
          // the gateway fans in to its own domain's services (coarse-grained API → several internal calls)
          const k = Math.max(2, kOut());
          for (let j = 0; j < k; j++) {
            if (inner.length) addEdge(n.id, inner[Math.floor(rnd() * inner.length)], false);
            else if (lower.length) addEdge(n.id, lower[Math.floor(rnd() * lower.length)].nodes[0], true);
          }
          return;
        }
        const k = kOut();
        for (let j = 0; j < k; j++) {
          const r = rnd();
          if (r < 0.45 && lower.length) {
            // cross-domain: only DOWN a layer and only to the target domain's gateway
            addEdge(n.id, lower[Math.floor(rnd() * lower.length)].nodes[0], true);
          } else if (r < 0.7) {
            const cands = dom.nodes.slice(localIdx + 1);
            if (cands.length) addEdge(n.id, cands[Math.floor(rnd() * cands.length)], false);
          } // else: the call goes to the domain's own storage (not drawn)
        }
      });
      const entries = domains.filter((d) => d.layer === 0).map((d) => d.nodes[0]);
      return { mode, nodes, out, entries, domains, D, edges: edgeSet.size };
    }
    // monolith & microservices share the "sprawl" generator
    const nEntry = Math.max(2, Math.round(S * 0.04));
    for (let i = 0; i < S; i++) {
      const layer = i < nEntry ? 0 : 1 + Math.floor(rnd() * 4);
      nodes.push({ id: i, layer, team: Math.min(T - 1, Math.floor((i * T) / S)), gw: false, domain: -1 });
      out.push([]);
    }
    const popular = [];
    nodes.forEach((n) => {
      const k = n.layer === 0 ? Math.max(2, kOut()) : kOut();
      for (let j = 0; j < k; j++) {
        let t;
        const r = rnd();
        if (r < 0.3) {
          const same = nodes.filter((m) => m.team === n.team && m.id !== n.id && m.layer > 0);
          t = same.length ? same[Math.floor(rnd() * same.length)].id : nEntry + Math.floor(rnd() * (S - nEntry));
        } else if (r < 0.65 && popular.length) t = popular[Math.floor(rnd() * popular.length)];
        else t = nEntry + Math.floor(rnd() * (S - nEntry));
        addEdge(n.id, t, false);
        popular.push(t);
      }
    });
    const entries = nodes.filter((n) => n.layer === 0).map((n) => n.id);
    return { mode, nodes, out, entries, edges: edgeSet.size };
  }

  // Simulate one request through the graph. Returns {calls, depth, lat, tail, failed, trace:[{a,b,d,fail}]}
  function simRequest(g, rnd, hop, bad, wantTrace) {
    const local = g.mode === 'monolith';
    const hopMs = local ? 0.05 : hop;
    const visited = new Set();
    const trace = [];
    let calls = 0, maxDepth = 0, tail = false;
    const cContain = local ? 0.1 : 0.15;
    function call(u, depth) {
      visited.add(u);
      calls++;
      if (depth > maxDepth) maxDepth = depth;
      let own = 0.4 + rnd() * 0.4;
      if (rnd() < 0.01) { own += local ? 6 : 25; tail = true; }
      let failed = u === bad;
      let seq = 0, par = 0;
      if (!failed) {
        for (const e of g.out[u]) {
          if (visited.has(e.to) || depth >= 10) continue;
          if (rnd() >= 0.6) continue;
          const idx = trace.length;
          if (wantTrace && trace.length < 120) trace.push({ a: u, b: e.to, d: depth, fail: false });
          const r = call(e.to, depth + 1);
          let hl = hopMs;
          if (!local && rnd() < 0.01) { hl += 25; tail = true; }
          const cl = r.lat + hl;
          if (rnd() < 0.4) seq += cl; else par = Math.max(par, cl);
          if (r.failed) {
            const contain = e.gw ? 0.7 : cContain;
            if (rnd() >= contain) {
              failed = true;
              if (wantTrace && trace[idx]) trace[idx].fail = true;
            }
          }
          if (failed) break;
        }
      }
      return { lat: own + seq + par, failed };
    }
    const root = g.entries[Math.floor(rnd() * g.entries.length)];
    const r = call(root, 0);
    const failed = g.mode === 'monolith' && bad >= 0 ? true : r.failed;
    return { calls, depth: maxDepth, lat: r.lat, tail, failed, trace, root };
  }

  function analyse(g, T, hop, seed) {
    const rnd = sim.rng(seed * 7 + 3);
    const R = 260;
    const lats = [];
    let calls = 0, depth = 0, tails = 0;
    for (let i = 0; i < R; i++) {
      const r = simRequest(g, rnd, hop, -1, false);
      calls += r.calls; depth += r.depth; lats.push(r.lat); if (r.tail) tails++;
    }
    lats.sort((a, b) => a - b);
    // blast radius: average failure fraction over a sample of bad services
    let blast = 1;
    if (g.mode !== 'monolith') {
      const cand = g.nodes.filter((n) => !g.entries.includes(n.id));
      let sum = 0;
      const K = 24, RR = 60;
      for (let k = 0; k < K; k++) {
        const bad = cand[Math.floor(rnd() * cand.length)].id;
        let f = 0;
        for (let i = 0; i < RR; i++) if (simRequest(g, rnd, hop, bad, false).failed) f++;
        sum += f / RR;
      }
      blast = sum / K;
    }
    // cross-team edges and interfaces per team
    let cross = 0;
    const ifaces = new Map();
    g.nodes.forEach((n) => {
      g.out[n.id].forEach((e) => {
        const m = g.nodes[e.to];
        if (m.team !== n.team) {
          cross++;
          const key = g.mode === 'doma' && m.domain !== n.domain ? 'gw' + m.domain : 'svc' + m.id;
          if (!ifaces.has(n.team)) ifaces.set(n.team, new Set());
          ifaces.get(n.team).add(key);
        }
      });
    });
    let ifSum = 0;
    ifaces.forEach((s) => (ifSum += s.size));
    const changesPerRelease = g.mode === 'monolith' ? T * 2 : 2;
    return {
      units: g.mode === 'monolith' ? 1 : g.nodes.length,
      edges: g.edges,
      cross,
      calls: calls / R,
      depth: depth / R,
      p50: lats[Math.floor(R * 0.5)],
      p99: lats[Math.floor(R * 0.99)],
      tail: tails / R,
      blast,
      block: 1 - Math.pow(0.99, changesPerRelease),
      cog: ifSum / T,
    };
  }

  function lab2(root, ctx) {
    const $ = (s) => root.querySelector(s);
    const cv = $('#ev2-cv');
    const log = sim.logger($('#ev2-log'), { max: 40 });
    const st = { mode: 'micro', seed: 11, g: null, a: null, all: null, pos: [], parts: [], bad: -1, badT: 0, t: 0, nextReq: 0, failReq: 0, totReq: 0 };
    const val = (id) => Number($(id).value);

    function setStat(id, text, tone) {
      const el = $(id);
      if (!el) return;
      el.querySelector('.stat-value').textContent = text;
      el.className = 'stat' + (tone ? ' stat-' + tone : '');
    }

    function layout() {
      const g = st.g;
      const w = cv.clientWidth || 800, h = cv.clientHeight || 380;
      const rnd = sim.rng(st.seed + 99);
      st.pos = [];
      st.boxes = [];
      if (g.mode === 'doma') {
        const rows = [0, 1, 2, 3, 4].map((L) => g.domains.filter((d) => d.layer === L)).filter((r) => r.length);
        const rowH = (h - 20) / rows.length;
        rows.forEach((row, ri) => {
          const bw = (w - 20) / row.length;
          row.forEach((d, di) => {
            const bx = 10 + di * bw + 3, by = 10 + ri * rowH + 4, bW = bw - 6, bH = rowH - 8;
            st.boxes.push({ x: bx, y: by, w: bW, h: bH, d });
            const inner = d.nodes.slice(1);
            const cols = Math.max(1, Math.ceil(Math.sqrt((inner.length * bW) / Math.max(10, bH - 16))));
            const rws = Math.max(1, Math.ceil(inner.length / cols));
            st.pos[d.nodes[0]] = { x: bx + bW / 2, y: by + 6 };
            inner.forEach((id, k) => {
              const cx = k % cols, cy = Math.floor(k / cols);
              st.pos[id] = { x: bx + ((cx + 0.5) * bW) / cols, y: by + 16 + ((cy + 0.5) * (bH - 18)) / rws };
            });
          });
        });
      } else if (g.mode === 'monolith') {
        const n = g.nodes.length;
        const bx = 20, by = 26, bW = w - 40, bH = h - 40;
        st.boxes.push({ x: bx, y: by, w: bW, h: bH, d: null });
        const cols = Math.ceil(Math.sqrt((n * bW) / bH));
        const rws = Math.ceil(n / cols);
        g.nodes.forEach((nd, k) => {
          st.pos[nd.id] = { x: bx + ((k % cols) + 0.5) * (bW / cols), y: by + (Math.floor(k / cols) + 0.5) * (bH / rws) };
        });
      } else {
        const T = val('#ev2-teams');
        const cx = w / 2, cy = h / 2, R = Math.min(w, h) * 0.42;
        g.nodes.forEach((nd) => {
          if (nd.layer === 0) {
            const k = g.entries.indexOf(nd.id);
            st.pos[nd.id] = { x: 20 + ((k + 0.5) * (w - 40)) / g.entries.length, y: 12 };
            return;
          }
          const ang = (nd.team / T) * Math.PI * 2 + (rnd() - 0.5) * 0.25;
          const rr = R * (0.35 + 0.65 * Math.sqrt(rnd()));
          st.pos[nd.id] = { x: cx + Math.cos(ang) * rr * (w / h > 1.6 ? 1.6 : 1), y: cy + 10 + Math.sin(ang) * rr * 0.92 };
        });
      }
    }

    function teamColor(t) {
      const pal = sim.colors.palette;
      return pal[t % pal.length];
    }

    function rebuild() {
      const S = val('#ev2-svc'), T = val('#ev2-teams'), fan = val('#ev2-fan'), dsz = val('#ev2-dsz'), hop = val('#ev2-hop');
      $('#ev2-teams-v').textContent = T;
      $('#ev2-svc-v').textContent = S;
      $('#ev2-fan-v').textContent = fan.toFixed(1);
      $('#ev2-dsz-v').textContent = dsz;
      $('#ev2-hop-v').textContent = hop + ' ms';
      ['monolith', 'micro', 'doma'].forEach((m) => {
        const b = $('#ev2-m-' + m);
        b.className = 'btn btn-sm ' + (st.mode === m ? 'btn-primary' : 'btn-ghost');
      });
      st.all = {};
      ['monolith', 'micro', 'doma'].forEach((m) => {
        const g = buildGraph(m, S, T, fan, dsz, st.seed);
        st.all[m] = { g, a: analyse(g, T, hop, st.seed) };
      });
      st.g = st.all[st.mode].g;
      st.a = st.all[st.mode].a;
      st.parts = [];
      st.bad = -1;
      layout();
      renderStats();
      drawCmp();
      draw();
    }

    function renderStats() {
      const a = st.a, g = st.g;
      setStat('#ev2-s-units', g.mode === 'doma' ? a.units + ' svc / ' + g.D + ' domains' : String(a.units), g.mode === 'monolith' ? 'warn' : a.units > 300 ? 'warn' : 'good');
      setStat('#ev2-s-edges', a.edges + ' (' + a.cross + ')');
      setStat('#ev2-s-calls', a.calls.toFixed(1) + ' · depth ' + a.depth.toFixed(1), a.calls < 15 ? 'good' : a.calls < 40 ? 'warn' : 'bad');
      setStat('#ev2-s-lat', a.p50.toFixed(1) + ' / ' + a.p99.toFixed(0) + ' ms', a.p99 < 40 ? 'good' : a.p99 < 100 ? 'warn' : 'bad');
      setStat('#ev2-s-tail', sim.pct(a.tail), a.tail < 0.1 ? 'good' : a.tail < 0.3 ? 'warn' : 'bad');
      setStat('#ev2-s-blast', sim.pct(a.blast), a.blast < 0.05 ? 'good' : a.blast < 0.2 ? 'warn' : 'bad');
      setStat('#ev2-s-block', sim.pct(a.block), a.block < 0.1 ? 'good' : a.block < 0.4 ? 'warn' : 'bad');
      setStat('#ev2-s-cog', a.cog.toFixed(1), a.cog < 3 ? 'good' : a.cog < 8 ? 'warn' : 'bad');
    }

    function drawCmp() {
      const p = sim.prepCanvas($('#ev2-cmp'));
      if (!p) return;
      const { ctx: g, w, h } = p;
      const metrics = [
        ['calls/req', (a) => a.calls, (v) => v.toFixed(0)],
        ['p99 ms', (a) => a.p99, (v) => v.toFixed(0)],
        ['tail hit', (a) => a.tail, (v) => Math.round(v * 100) + '%'],
        ['blast', (a) => a.blast, (v) => Math.round(v * 100) + '%'],
        ['blocked rel.', (a) => a.block, (v) => Math.round(v * 100) + '%'],
        ['ifaces/team', (a) => a.cog, (v) => v.toFixed(1)],
      ];
      const modes = [['monolith', '#eab308', 'Monolith'], ['micro', '#ef4444', 'Microservices'], ['doma', '#22c55e', 'DOMA']];
      const L = 10, B = 34, T = 22;
      const gw = (w - L * 2) / metrics.length;
      const bw = Math.min(18, (gw - 12) / 3);
      metrics.forEach(([name, f, fmt], mi) => {
        const vals = modes.map(([m]) => f(st.all[m].a));
        const mx = Math.max(...vals, 1e-9);
        modes.forEach(([m, col], k) => {
          const v = vals[k];
          const bh = (v / mx) * (h - B - T);
          const x = L + mi * gw + (gw - bw * 3) / 2 + k * bw;
          g.fillStyle = col;
          g.globalAlpha = m === st.mode ? 1 : 0.55;
          g.fillRect(x, h - B - bh, bw - 2, bh);
          g.globalAlpha = 1;
          g.fillStyle = '#cbd5e1';
          g.font = '9px sans-serif';
          g.textAlign = 'center';
          g.fillText(fmt(v), x + bw / 2 - 1, h - B - bh - 3);
        });
        g.fillStyle = '#94a3b8';
        g.font = '11px sans-serif';
        g.textAlign = 'center';
        g.fillText(name, L + mi * gw + gw / 2, h - B + 14);
      });
      g.textAlign = 'left';
      modes.forEach(([, col, label], k) => {
        g.fillStyle = col; g.fillRect(L + k * 110, 6, 10, 10);
        g.fillStyle = '#cbd5e1'; g.font = '11px sans-serif'; g.fillText(label, L + k * 110 + 14, 15);
      });
      g.fillStyle = '#64748b'; g.font = '10px sans-serif';
      g.fillText('bars normalised per metric (lower is better for all)', L, h - 4);
    }

    function draw() {
      const p = sim.prepCanvas(cv);
      if (!p) return;
      const { ctx: c2, w, h } = p;
      const g = st.g;
      // boxes
      st.boxes.forEach((b) => {
        c2.strokeStyle = b.d ? 'rgba(148,163,184,.45)' : 'rgba(234,179,8,.6)';
        c2.fillStyle = b.d ? 'rgba(148,163,184,.05)' : 'rgba(234,179,8,.05)';
        c2.beginPath();
        if (c2.roundRect) c2.roundRect(b.x, b.y, b.w, b.h, 6); else c2.rect(b.x, b.y, b.w, b.h);
        c2.fill(); c2.stroke();
        c2.fillStyle = '#94a3b8';
        c2.font = '10px sans-serif';
        c2.textAlign = 'left';
        if (b.d) { if (b.w > 70) c2.fillText('D' + b.d.id + ' · ' + LAYER_NAMES[b.d.layer], b.x + 4, b.y + b.h - 4); }
        else c2.fillText('ONE deployable · in-process calls · shared release train', b.x + 6, b.y - 6);
      });
      // edges
      const n = g.nodes.length;
      c2.lineWidth = 1;
      g.nodes.forEach((nd) => {
        const a = st.pos[nd.id];
        g.out[nd.id].forEach((e) => {
          const b = st.pos[e.to];
          if (!a || !b) return;
          const crossTeam = g.nodes[e.to].team !== nd.team;
          c2.strokeStyle = e.gw ? 'rgba(34,197,94,.22)' : crossTeam ? 'rgba(239,68,68,' + (n > 300 ? 0.07 : 0.14) + ')' : 'rgba(148,163,184,.12)';
          c2.beginPath(); c2.moveTo(a.x, a.y); c2.lineTo(b.x, b.y); c2.stroke();
        });
      });
      // nodes
      const r = n > 350 ? 2.2 : n > 150 ? 3 : 4;
      g.nodes.forEach((nd) => {
        const q = st.pos[nd.id];
        if (!q) return;
        c2.beginPath();
        c2.arc(q.x, q.y, nd.gw ? r + 2.5 : nd.layer === 0 && g.mode !== 'doma' ? r + 1.5 : r, 0, Math.PI * 2);
        c2.fillStyle = nd.id === st.bad ? '#ef4444' : nd.gw ? '#22c55e' : teamColor(nd.team);
        c2.fill();
        if (nd.gw || nd.id === st.bad) { c2.strokeStyle = '#e2e8f0'; c2.stroke(); }
      });
      if (st.bad >= 0) {
        const q = st.pos[st.bad];
        const pulse = 8 + ((st.t / 40) % 14);
        c2.strokeStyle = 'rgba(239,68,68,.8)';
        c2.beginPath(); c2.arc(q.x, q.y, pulse, 0, Math.PI * 2); c2.stroke();
        if (g.mode === 'monolith') { c2.fillStyle = 'rgba(239,68,68,.12)'; const b = st.boxes[0]; c2.fillRect(b.x, b.y, b.w, b.h); }
      }
      // particles
      st.parts.forEach((pt) => {
        const f = (st.t - pt.t0) / pt.dur;
        if (f < 0 || f > 1) return;
        const a = st.pos[pt.a], b = st.pos[pt.b];
        if (!a || !b) return;
        c2.beginPath();
        c2.arc(a.x + (b.x - a.x) * f, a.y + (b.y - a.y) * f, 2.6, 0, Math.PI * 2);
        c2.fillStyle = pt.fail ? '#ef4444' : '#e2e8f0';
        c2.fill();
      });
      // header text
      c2.fillStyle = '#cbd5e1';
      c2.font = '11px sans-serif';
      c2.textAlign = 'right';
      const label = g.mode === 'micro' ? 'colour = owning team · red lines = cross-team calls' : g.mode === 'doma' ? 'green = domain gateways / gateway calls · rows = layers (calls go down)' : 'modules coloured by team';
      c2.fillText(label, w - 8, h - 4);
      if (st.totReq) {
        c2.textAlign = 'left';
        c2.fillText('live requests failed: ' + st.failReq + ' / ' + st.totReq, 8, h - 4);
      }
    }

    function spawnRequest() {
      const rnd = sim.rng(st.seed * 1000 + st.totReq + 1);
      const r = simRequest(st.g, rnd, val('#ev2-hop'), st.bad, true);
      st.totReq++;
      if (r.failed) st.failReq++;
      const stepMs = 160;
      r.trace.forEach((e) => st.parts.push({ a: e.a, b: e.b, t0: st.t + e.d * stepMs, dur: stepMs, fail: e.fail || (st.g.mode === 'monolith' && st.bad >= 0) }));
      if (st.parts.length > 600) st.parts.splice(0, st.parts.length - 600);
    }

    ['monolith', 'micro', 'doma'].forEach((m) =>
      $('#ev2-m-' + m).addEventListener('click', () => {
        st.mode = m;
        st.g = st.all[m].g;
        st.a = st.all[m].a;
        st.parts = []; st.bad = -1; st.failReq = 0; st.totReq = 0;
        ['monolith', 'micro', 'doma'].forEach((x) => ($('#ev2-m-' + x).className = 'btn btn-sm ' + (st.mode === x ? 'btn-primary' : 'btn-ghost')));
        layout(); renderStats(); drawCmp(); draw();
        const a = st.a;
        log.log(`<b>${m === 'micro' ? 'Microservices' : m === 'doma' ? 'DOMA' : 'Monolith'}</b>: ${a.calls.toFixed(1)} calls/request, p99 ${a.p99.toFixed(0)} ms, blast radius ${sim.pct(a.blast)}, blocked releases ${sim.pct(a.block)}, ${a.cog.toFixed(1)} interfaces/team.`, 'info');
      }),
    );
    ['#ev2-teams', '#ev2-svc', '#ev2-fan', '#ev2-dsz', '#ev2-hop'].forEach((id) => $(id).addEventListener('input', () => { st.failReq = 0; st.totReq = 0; rebuild(); }));
    $('#ev2-seed').addEventListener('click', () => { st.seed++; st.failReq = 0; st.totReq = 0; rebuild(); log.log('New random graph (seed ' + st.seed + ').', 'info'); });
    $('#ev2-bad').addEventListener('click', () => {
      const g = st.g;
      const cand = g.nodes.filter((n) => !g.entries.includes(n.id));
      const rnd = sim.rng(st.seed * 31 + st.t);
      const bad = cand[Math.floor(rnd() * cand.length)].id;
      st.bad = bad;
      st.badT = st.t;
      st.failReq = 0; st.totReq = 0;
      // measure this specific bad deploy
      let f = 0;
      const R = 200;
      for (let i = 0; i < R; i++) if (simRequest(g, rnd, val('#ev2-hop'), bad, false).failed) f++;
      const nd = g.nodes[bad];
      const where = g.mode === 'doma' ? `service in domain D${nd.domain} (${LAYER_NAMES[nd.layer]} layer)` : g.mode === 'monolith' ? 'module — but the whole binary ships' : `service owned by team ${nd.team}`;
      log.log(`💥 Bad deploy of ${where}: <b>${sim.pct(f / R)}</b> of user requests fail.`, f / R > 0.3 ? 'err' : f / R > 0.05 ? 'warn' : 'ok');
    });

    rebuild();
    log.log('Microservices mode: each dot is a service coloured by owning team; white dots are live request calls. Switch architectures above.', 'info');
    ctx.interval(() => {
      st.t += 40;
      if (st.t >= st.nextReq) { spawnRequest(); st.nextReq = st.t + 700; }
      if (st.bad >= 0 && st.t - st.badT > 12000) {
        st.bad = -1;
        log.log('Bad deploy rolled back after 12 s (auto-rollback on error-rate SLO).', 'ok');
      }
      st.parts = st.parts.filter((pt) => st.t - pt.t0 < pt.dur);
      draw();
    }, 40);
  }

  /* ------------------------------------------------------------------ */
  P.reuse = `
  <h2>Interview cheat sheet: turning history into design sentences</h2>
  <p>Never say "Uber uses X so I'll use X". Say the pattern, then cite the precedent briefly. Some ready-made sentences:</p>
  ${c.table(['When the interviewer asks…', 'Say (pattern first)', 'Precedent'], [
    ['"Where do trips live?"', 'Entity-keyed sharded store; trip_id as shard key; immutable versions + change stream; partition-local transactions', 'Schemaless → Docstore'],
    ['"How do drivers\' locations scale?"', 'Ephemeral in-memory state sharded by geo cell with consistent hashing; clients re-send, so rebalancing self-heals', 'Ringpop-era dispatch; H3 cells'],
    ['"How do you guarantee one driver gets one offer?"', 'Conditional writes / transactions on the offer + driver state; not eventual consistency', 'Fulfillment on Spanner (2021)'],
    ['"How do you organise 100s of services?"', 'Domains with gateways, layered dependencies, extension points', 'DOMA (2020)'],
    ['"How do you debug latency across services?"', 'Trace context propagation, tail-based sampling, critical-path analysis', 'Jaeger'],
    ['"How do you do payouts reliably?"', 'Durable workflow with idempotent activities and durable timers', 'Cadence'],
    ['"How do you aggregate demand for pricing?"', 'Hex cells, k-ring smoothing, streaming windows', 'H3, Kafka + Flink'],
    ['"How does analytics get fresh data?"', 'CDC → Kafka → incremental upserts into the lake', 'Hudi'],
    ['"How do you survive a datacenter loss?"', 'Home-region per city, async replication + client-held state for in-flight trips, rehearsed failover', 'Multi-DC failover talks (≈2015–2016)'],
  ])}
  ${c.callout('tip', 'Sequencing answer template', `"At <b>stage 1</b> (one city, &lt;50 engineers) I'd run a modular monolith + a separate real-time location/dispatch service. At <b>stage 2</b>
  (capacity cliff on the trips table within ~12 months) I shard trips by trip_id behind a storage service and migrate with dual-writes and
  shadow reads. At <b>stage 3</b> (hundreds of engineers) I split by team, but only after tracing, RPC standards and ownership metadata exist.
  At <b>stage 4</b> (sprawl) I regroup into domains with gateways and layers." — then name the one metric that triggers each transition.`)}
  `;

  /* ------------------------------------------------------------------ */
  P.scenarios = `
  <h2>Things that break: Problem → Solution</h2>
  <p>These are <b>patterns</b> that recur in hyper-growth architectures like Uber's — not claims about specific Uber incidents.</p>
  ${c.scenario({
    title: 'The single PostgreSQL primary runs out in 9 months',
    severity: 'critical',
    context: 'Trips grow 3×/year. The trips table and its indexes drive write IOPS on one primary that is at 45% of its ceiling; replicas lag during peaks.',
    symptoms: [
      'p99 write latency doubling every quarter; autovacuum can\'t keep up on hot tables',
      'Replication lag spikes on Friday nights; reads from replicas show stale trip states',
      'Vertical scaling options exhausted (largest instance class already)',
    ],
    rootCause: 'All trip writes funnel into one node; growth is exponential, capacity is linear and finite.',
    impact: 'A hard date when writes fail — during the busiest night of the year if you\'re unlucky.',
    solutions: [
      {
        name: 'Mezzanine-style migration to a sharded store',
        how: 'Put a storage service in front of trips (all code goes through it). Dual-write new trips to old + new store; backfill history; shadow-read and compare; flip reads per city; stop writes to old; decommission. Keep a kill switch to flip back at every step.',
        code: { lang: 'yaml', title: 'migration phases (illustrative runbook)', code: `
phase_1_proxy:      all trip access via trip-store service (no direct SQL)
phase_2_dual_write: write old (source of truth) + new; log mismatches
phase_3_backfill:   copy history by trip_id range, throttled to 20% IOPS
phase_4_shadow:     read both; compare 100% of reads; target mismatch < 1e-6
phase_5_cutover:    per-city flag: new store = source of truth (canary 1 city)
phase_6_cleanup:    stop old writes after 2 weeks clean; archive; drop` },
        pros: ['Incremental and reversible', 'Validates correctness on real traffic before cutover'],
        cons: ['Months of dual-running cost and complexity', 'Cross-store consistency during dual-write needs reconciliation'],
        when: 'Any core-table re-platforming under growth.',
      },
      {
        name: 'Buy time first',
        how: 'Move non-transactional reads to caches/replicas, archive completed trips older than N days to cold storage, drop unused indexes, partition the table by time.',
        pros: ['Weeks not months', 'Extends runway for the real migration'],
        cons: ['Doesn\'t change the single-writer ceiling'],
        when: 'Immediately, in parallel with the migration.',
      },
    ],
    takeaway: 'Compute the runway, buy time with cheap fixes, and run a reversible, phased migration — dual-write, backfill, shadow-read, cut over per city.',
  })}
  ${c.scenario({
    title: 'Microservice sprawl: a "simple" feature needs 14 teams',
    severity: 'high',
    context: 'Adding an "airport pickup fee" requires changes to pricing, fare estimation, receipts, driver earnings, tax, promotions, rider app, driver app… owned by 14 teams with separate backlogs.',
    symptoms: [
      'Lead time for cross-cutting features measured in quarters',
      'Teams fork services or add special cases into others\' code to avoid waiting',
      'Nobody can draw the call graph; incidents need 6 teams on the bridge',
    ],
    rootCause: 'Services were split by team convenience, not by domain; no stable contracts or extension points; callers depend on internals.',
    impact: 'Velocity, the reason for microservices, collapses; reliability suffers from tangled dependencies.',
    solutions: [
      {
        name: 'Regroup into domains with gateways, layers and extensions (DOMA)',
        how: 'Map services to ~tens of domains; one gateway per domain; enforce downward-only dependencies; provide extension points (e.g. QuoteExtension) so the airports team adds the fee without editing pricing internals.',
        pros: ['Fewer interfaces per team', 'Internals can be merged/split freely behind gateways', 'Clear ownership for incidents'],
        cons: ['Gateway teams can become bottlenecks', 'Needs architecture governance and tooling to enforce'],
        when: 'Hundreds of services, many teams per feature.',
      },
      {
        name: 'Consolidate tiny services',
        how: 'Merge services that always change together (find them from commit/deploy co-change history) into one deployable per team or domain.',
        pros: ['Fewer network hops and deploy pipelines'],
        cons: ['Bigger blast radius per deploy — rely on canaries'],
        when: 'Services that are always deployed together.',
      },
    ],
    takeaway: 'The unit of architecture at scale is the domain, not the service. Count teams per change and interfaces per team.',
  })}
  ${c.scenario({
    title: 'Gossip-based ownership flaps under GC pauses',
    severity: 'high',
    context: 'An in-memory dispatch tier uses SWIM-style gossip + consistent hashing (Ringpop-like). A JVM/Node GC pause or a brief network blip makes nodes suspect each other.',
    symptoms: [
      'Ring membership changes dozens of times a minute; keys bounce between owners',
      'Driver state rebuilt repeatedly; offers sent twice or lost; CPU spikes from forwarding',
    ],
    rootCause: 'Failure detector too aggressive for the pause distribution; every membership change moves ~1/N of keys; no damping.',
    impact: 'Dispatch errors and duplicate offers in the affected city cluster.',
    solutions: [
      {
        name: 'Tune and harden the failure detector',
        how: 'Longer suspicion timeouts scaled with cluster size, Lifeguard-style local health awareness (a slow node doubts itself before accusing others), ring change damping, and fencing tokens / generation numbers on ownership so stale owners\' writes are rejected.',
        pros: ['Keeps the low-latency in-memory design'],
        cons: ['Slower detection of real failures'],
        when: 'Ephemeral state where a few seconds of staleness is fine.',
      },
      {
        name: 'Move ownership to a shard manager or durable store',
        how: 'Assign shards via a central shard manager backed by a consensus store (leases), or keep the state in a transactional database and make the app tier stateless — the direction Uber\'s fulfillment platform publicly took in 2021.',
        pros: ['Deterministic ownership; transactions available'],
        cons: ['Extra latency/dependency; consensus store must be highly available'],
        when: 'When correctness of ownership matters more than microseconds.',
      },
    ],
    takeaway: 'Gossip membership is fine for ephemeral, self-healing state; anything with invariants needs leases/fencing or a transactional store.',
  })}
  ${c.scenario({
    title: 'Eventual consistency breaks a new product invariant',
    severity: 'critical',
    context: 'The trip system was built for one rider ↔ one driver on an eventually consistent store. Product launches batched deliveries: one courier, three orders, offers made by parallel dispatchers.',
    symptoms: [
      'Same courier assigned two conflicting batches in ~0.1% of cases',
      'Reconciliation jobs, compensating cancellations and support tickets grow every week',
    ],
    rootCause: 'Multi-entity invariant ("a courier has at most one active plan; each order in exactly one plan") cannot be enforced with last-write-wins replicas.',
    impact: 'Bad customer experience, wasted courier time, engineering time spent on bespoke locking.',
    solutions: [
      {
        name: 'Transactional store for the core state',
        how: 'Move order/offer/supply state into a database with multi-row transactions (Spanner, CockroachDB, or a partitioned SQL design where all entities in a transaction share a partition). Keep the app tier stateless.',
        code: { lang: 'sql', title: 'invariant enforced by a transaction (illustrative)', code: `
BEGIN;
SELECT plan_id FROM courier_state WHERE courier_id = @c FOR UPDATE;   -- must be NULL
UPDATE orders SET plan_id = @p WHERE order_id IN (@o1, @o2, @o3) AND plan_id IS NULL;
-- abort if fewer than 3 rows updated
UPDATE courier_state SET plan_id = @p, version = version + 1 WHERE courier_id = @c;
COMMIT;` },
        pros: ['Invariant holds by construction', 'Deletes bespoke locking/reconciliation code'],
        cons: ['Commit latency (tens of ms) and cost; must keep transactions small and hot keys spread'],
        when: 'When the product model becomes multi-entity.',
      },
    ],
    takeaway: 'Re-check your consistency model whenever the product model changes. That is what drove Uber\'s 2021 fulfillment rewrite.',
  })}
  ${c.scenario({
    title: 'A security fix must ship to 2,000 services this week',
    severity: 'high',
    context: 'A vulnerability is found in the shared RPC/TLS library. Services are in 4 languages, pinned to ~30 different library versions, many owned by teams that were reorganised.',
    symptoms: [
      'Half the services fail to build with the new version; others have no owner',
      'Week-long manual campaign tracked in spreadsheets',
    ],
    rootCause: 'Polyglot sprawl + version skew + no automated large-scale change tooling + ownership metadata rot.',
    impact: 'Exposure window measured in weeks; every future platform change costs the same.',
    solutions: [
      {
        name: 'Monorepo per language + automated large-scale changes',
        how: 'One version of each shared library per language (monorepo or strict version policy), bots that open/land changes across all services, CI per affected target, ownership metadata enforced at deploy time (no owner → no deploy).',
        pros: ['Platform changes become hours, not weeks'],
        cons: ['Monorepo tooling investment (build graph, CI scaling)'],
        when: 'Hundreds of services; mandatory once security SLAs exist.',
      },
      {
        name: 'Converge languages',
        how: 'Pick 2 backend languages with first-class platform support (Uber converged on Go and Java); others get "community support" only and a migration path.',
        pros: ['Halves platform work'],
        cons: ['Migration cost; team preferences'],
        when: 'When platform teams spend most time on per-language duplication.',
      },
    ],
    takeaway: 'At thousands of services, the ability to change everything at once is an architecture feature — design for it.',
  })}
  `;

  /* ------------------------------------------------------------------ */
  P.hard = `
  <h2>Staff-level hard questions</h2>
  ${c.details('1. You must move the trips table off a single primary with zero downtime in 6 months. Walk through the plan and the riskiest step.', `
    <ol>
      <li><b>Runway math</b>: current peak writes vs ceiling, growth rate → date of exhaustion; buy time (archive, drop indexes, cache reads) to get ≥2× the migration estimate.</li>
      <li><b>Abstraction first</b>: route every trip read/write through a trip-store service; ban direct SQL (lint + DB grants). This is often 40% of the work.</li>
      <li><b>Target design</b>: shard by trip_id (uniform), secondary indexes (by rider, by driver) maintained asynchronously or as separate sharded tables; versioned rows.</li>
      <li><b>Dual write</b> (old = source of truth), mismatch logging; <b>backfill</b> history throttled; <b>shadow reads</b> compare 100% of reads.</li>
      <li><b>Cutover per city</b> with a flag; old store kept in sync in reverse for rollback for 2 weeks.</li>
    </ol>
    <p><b>Riskiest step</b>: the cutover window where writes switch source of truth — in-flight trips may have been written to old but not new. Mitigate
    with per-trip version numbers and "last writer by version" reconciliation, and do it at the city's low-traffic hour. Uber's Mezzanine is the
    public precedent (deadline-driven, 2014).</p>`)}
  ${c.details('2. When is application-layer sharding (Ringpop-style) better than a cache cluster like Redis?', `
    <p>When (a) the state is <b>written very frequently and read by logic co-located with it</b> (e.g. each driver ping updates state and the matcher reads
    neighbours), so moving data to computation over the network would dominate latency and cost; (b) the state is <b>ephemeral and re-derivable</b>
    (clients resend within seconds); and (c) you need to run <b>computation</b> on the shard, not just get/set. Choose an external store when state must
    survive process restarts, when many different services read it, or when ownership must be strictly consistent. Numbers: an in-process map read is
    ~100 ns vs ~0.3–1 ms for a network cache hop; at 1M pings/s that difference is the entire CPU budget of a tier.</p>`)}
  ${c.details('3. How would you decide domain boundaries for a DOMA-style re-organisation of 1,500 services?', `
    <ul>
      <li><b>Business capabilities</b> first (pricing, fulfillment, maps, payments, identity, comms…), checked against <b>data ownership</b>: a domain owns its tables; nobody else writes them.</li>
      <li><b>Change coupling</b> from git/deploy history: services that change together in the same PRs/incidents belong together.</li>
      <li><b>Call-graph clustering</b> from traces: minimise cross-cluster edges weighted by QPS.</li>
      <li><b>Team topology</b>: a domain should be owned by one org (≈1–3 teams per domain area); if a domain needs 10 teams, split it.</li>
      <li>Then assign <b>layers</b> (infra → business → product → presentation → edge) and check no upward dependencies; break cycles with events or extensions.</li>
    </ul>
    <p>Success metrics: interfaces per team ↓, teams per feature ↓, cross-domain calls per request ↓, incident bridge size ↓.</p>`)}
  ${c.details('4. Leadership wants to cut 2,000 services to 500. Is that the right goal?', `
    <p>Service count is a proxy. The real costs are (1) operational overhead per deployable (pipelines, dashboards, on-call), (2) network hops per request, and
    (3) coordination per change. Merging services blindly can make things worse (bigger blast radius, merge contention). I'd reframe the goal as
    "≤N calls per core user request, ≤2 teams per typical change, every service has an owner and SLO" and merge only where co-change and co-deploy data
    say services are one unit. A modular monolith per domain is fine if canaries and per-module ownership exist.</p>`)}
  ${c.details('5. Build vs buy in 2025: metrics, tracing, workflow engine, geospatial index, core datastore. What would you build?', `
    ${c.table(['Capability', '2015 Uber', '2025 default', 'Build only if…'], [
      ['Metrics', 'Built M3', 'Prometheus-compatible managed/OSS (incl. M3, Mimir, Thanos)', 'Cardinality/scale beyond any vendor at acceptable cost'],
      ['Tracing', 'Built Jaeger', 'OpenTelemetry + Jaeger/Tempo/vendor', 'Almost never'],
      ['Workflows', 'Built Cadence', 'Temporal/Cadence, cloud step functions', 'Never — adopt'],
      ['Geo index', 'Built H3', 'H3/S2 libraries', 'Never — adopt'],
      ['Core datastore', 'Built Schemaless', 'Spanner/CockroachDB/Aurora/DynamoDB/Vitess', 'Extreme scale + specific constraints + a team to own it for 10 years'],
    ])}
    <p>The deciding questions: is it differentiating, will the ecosystem catch up within 2–3 years, and who maintains it in year 5.</p>`)}
  ${c.details('6. The fulfillment rewrite moved to Spanner. What latency trade-offs does that introduce and how do you design around them?', `
    <p>Strongly consistent commits involve consensus across replicas (and TrueTime commit-wait), so a write transaction costs on the order of
    <b>several to tens of ms</b> vs sub-ms in-memory updates. Design around it: keep high-frequency ephemeral data (location pings) <b>out</b> of the transactional
    store; transact only on state transitions (offer created/accepted, trip started/ended) which are orders of magnitude rarer; keep transactions small
    and co-located (interleave child rows with parent); spread hot keys; use stale reads (bounded staleness) for read-heavy paths like status polling;
    and choose replica placement near the cities served (regional configurations).</p>`)}
  ${c.details('7. How do you enforce layering and gateway-only access so DOMA doesn\'t decay in a year?', `
    <ul>
      <li><b>Build-time</b>: dependency rules on generated RPC clients (a service can only import clients of gateways, and only for lower layers).</li>
      <li><b>Runtime</b>: service-mesh / RPC authorization policies (caller identity → allowed callees); deny by default across domains.</li>
      <li><b>Observability</b>: trace-derived dependency graph diffed weekly; alerts on new upward or non-gateway edges.</li>
      <li><b>Process</b>: architecture review only for <i>new cross-domain edges</i>, not for internal changes — keeps it cheap.</li>
    </ul>`)}
  ${c.details('8. Uber converged on Go and Java. How do you migrate a fleet off a third language without stopping feature work?', `
    <p>Freeze new services in the deprecated language; give it "maintenance-only" platform support; migrate opportunistically when a service needs a major
    change anyway; for the long tail, run strangler proxies (new endpoints in the target language behind the same API) and retire old code paths by
    traffic. Track % of traffic, not % of services, served by the deprecated runtime. Budget 2–3 years; it is a platform programme, not a sprint.</p>`)}
  `;

  /* ------------------------------------------------------------------ */
  P.related = `
  <h2>Where this connects</h2>
  <ul>
    <li><a href="#/scaling-journey">Scaling journey</a> — the same eras, generalised from one server to millions of RPS.</li>
    <li><a href="#/high-level-architecture">High-level architecture</a> — draw domains + gateways using DOMA.</li>
    <li><a href="#/database-scaling">Database scaling</a> — sharding, migrations and the Postgres→MySQL discussion in depth.</li>
    <li><a href="#/geospatial-indexing">Geospatial indexing</a> — S2 vs H3.</li>
    <li><a href="#/matching-dispatch">Matching &amp; dispatch</a> — what Ringpop-era dispatch did and what replaced it.</li>
    <li><a href="#/multi-region-failover">Multi-region failover</a> and <a href="#/reliability-observability">reliability &amp; observability</a>.</li>
    <li><a href="#/data-ml-platform">Data platform, ML &amp; fraud</a> — Kafka, Hudi, Michelangelo.</li>
  </ul>`;

  /* ------------------------------------------------------------------ */
  P.quiz = `
  <h2>Quiz</h2>
  ${c.quiz([
    {
      q: 'According to Uber\'s 2016 posts, what forced Project Mezzanine (moving trips to Schemaless) in 2014?',
      options: ['A licensing dispute', 'Projected exhaustion of the single PostgreSQL trip store\'s capacity under growth', 'A move to the cloud', 'GDPR'],
      answer: 1,
      explain: 'The trips data on one PostgreSQL instance was projected to run out of headroom; the migration had a hard, growth-driven deadline.',
    },
    {
      q: 'Which best describes Schemaless\'s data model?',
      options: ['Relational tables with foreign keys', 'Append-only versioned JSON cells addressed by (row key, column name, ref key), sharded over MySQL', 'A graph database', 'A columnar warehouse'],
      answer: 1,
      explain: 'Cells are immutable; updates write a new version (higher ref key). Sharded by row key; async indexes; triggers for change consumption.',
    },
    {
      q: 'Ringpop combined which mechanisms?',
      options: ['Raft + range partitioning', 'SWIM-style gossip membership + consistent hashing + request forwarding', 'Two-phase commit + leader election', 'DNS round robin'],
      answer: 1,
      explain: 'Gossip-based membership, a consistent-hash ring over live members, and forwarding requests to the key owner (2015, Node.js).',
    },
    {
      q: 'Which is NOT one of the core DOMA concepts from Uber\'s 2020 post?',
      options: ['Domains', 'Layered design', 'Gateways', 'One database shared by all domains'],
      answer: 3,
      explain: 'DOMA = domains, layers, gateways and extensions. Domains own their data; a shared database contradicts it.',
    },
    {
      q: 'What was the key reason Uber\'s 2021 fulfillment re-architecture moved core state to Spanner?',
      options: ['Lower cost than Cassandra', 'Need for transactional consistency across multiple entities (orders, offers, supply) for new products', 'To use SQL for analytics', 'Spanner is faster than in-memory state'],
      answer: 1,
      explain: 'Batching, multi-leg and delivery products need multi-entity invariants that were hard with the eventually-consistent + in-memory design.',
    },
    {
      q: 'Why are hexagons (H3) preferred over squares for marketplace aggregation?',
      options: ['Hexagons have smaller area', 'All six neighbours are equidistant from the centre, which makes smoothing and gradients uniform', 'They align with streets', 'They perfectly nest into parents'],
      answer: 1,
      explain: 'Squares have edge and corner neighbours at different distances. Note: H3 children only approximately nest within parents.',
    },
    {
      q: 'In Lab 2, why does the monolith\'s "releases blocked by others" grow with team count?',
      options: ['CPU limits', 'Each release train carries every team\'s changes; P(at least one bad change) = 1 − 0.99^changes', 'The monolith has more network hops', 'Monoliths can\'t be canaried'],
      answer: 1,
      explain: 'With 60 teams × 2 changes per train, ≈70% of trains contain someone\'s bug — the people-scaling wall.',
    },
    {
      q: 'The right lesson from "Why Uber Engineering Switched from Postgres to MySQL" is…',
      options: ['Postgres doesn\'t scale', 'Choose storage by workload fit (update pattern, replication method, index design) and operational expertise', 'Always use MySQL', 'Avoid relational databases'],
      answer: 1,
      explain: 'Uber used MySQL as a storage engine beneath its own sharding layer; several Postgres points were version/config specific.',
    },
  ])}`;

  P.takeaways = `
  <h2>Takeaways</h2>
  ${c.takeaways([
    'Uber\'s architecture is a sequence of forced moves: monolith (speed) → sharded storage (capacity) → microservices (team autonomy) → domains (coherence).',
    'Separate by workload shape early: ephemeral real-time state (dispatch, locations) vs durable transactional data (trips, money).',
    'Capacity cliffs are computable; migrations take longer than you think — dual-write, backfill, shadow-read, cut over per city, keep rollback.',
    'Schemaless → Docstore and Cassandra/Ringpop → Spanner show the same lesson: when product invariants grow, buy consistency from the database.',
    'Service count isn\'t the cost; edges, call depth and teams-per-change are. DOMA fixes this with domains, layers, gateways and extensions.',
    'Uber open-sourced patterns you can cite: Jaeger (tracing), M3 (metrics), Cadence (workflows), H3 (hex index), Hudi (incremental lake), RIBs (mobile).',
    'Bespoke infra built ahead of the ecosystem (Ringpop, Peloton, Schemaless) eventually pays a migration cost — build only what\'s differentiating.',
    'Cite precedents as patterns with hedged facts; never "Uber did it so I will".',
  ])}`;

  /* ------------------------------------------------------------------ */
  CA.register({
    id: 'uber-architecture-evolution',
    section: 'global',
    order: 190,
    title: "Uber's Real Architecture Evolution",
    level: 'Expert',
    minutes: 60,
    labs: 2,
    tags: ['history', 'monolith', 'microservices', 'doma', 'schemaless', 'ringpop', 'docstore', 'spanner', 'h3', 'jaeger', 'm3', 'cadence', 'hudi'],
    summary: 'A hedged, sourced history of Uber\'s architecture — monolith, Node.js dispatch, Schemaless, Postgres→MySQL, Ringpop, microservice sprawl, DOMA, Docstore, Spanner — with an interactive timeline and a monolith vs microservices vs DOMA simulator.',
    render(root, ctx) {
      root.innerHTML = [
        P.style, P.intro, P.dialogue, P.era1, P.era3, P.lab1, P.era4, P.lessons, P.lab2, P.reuse, P.scenarios, P.hard, P.related, P.quiz, P.takeaways,
      ].join('\n');
      lab1(root, ctx);
      lab2(root, ctx);
    },
  });
})();
