(function () {
  const { c, sim } = CA;
  const P = {};

  P.style = `<style>
    .m-data-ml-platform .dm-wins { font-family:var(--mono); font-size:.78em; max-height:220px; overflow:auto; }
    .m-data-ml-platform .dm-wins table { width:100%; border-collapse:collapse; }
    .m-data-ml-platform .dm-wins td, .m-data-ml-platform .dm-wins th { padding:2px 6px; border-bottom:1px solid var(--border); text-align:right; }
    .m-data-ml-platform .dm-wins td:first-child, .m-data-ml-platform .dm-wins th:first-child { text-align:left; }
    .m-data-ml-platform .dm-ok { color:#22c55e; } .m-data-ml-platform .dm-late { color:#f97316; } .m-data-ml-platform .dm-bad { color:#ef4444; }
    .m-data-ml-platform .fr-budget { display:flex; height:22px; border-radius:6px; overflow:hidden; background:#0b1222; border:1px solid var(--border); position:relative; margin:6px 0; }
    .m-data-ml-platform .fr-budget div { height:100%; font-size:.7em; color:#0b1222; display:flex; align-items:center; justify-content:center; white-space:nowrap; overflow:hidden; }
    .m-data-ml-platform .fr-budget .fr-line { position:absolute; top:-3px; bottom:-3px; width:2px; background:#ef4444; }
    .m-data-ml-platform .fr-rules { display:grid; grid-template-columns:repeat(3,1fr); gap:4px 12px; font-size:.85em; }
    @media (max-width: 900px) { .m-data-ml-platform .fr-rules { grid-template-columns:1fr; } }
  </style>`;

  /* ------------------------------------------------------------------ */
  P.why = `
  <h2>Why the data platform is part of the real-time system</h2>
  <p>In a ride-hailing company, "analytics" is not a back-office afterthought. The same event streams feed things that sit
  <b>directly on the request path</b>: surge multipliers recomputed every minute per hexagon, ETA models, fraud checks before a
  trip is created, driver incentives, and the experiments that decide which matching algorithm ships. If the data platform is
  late, wrong or down, riders pay the wrong price and fraudsters get free rides.</p>
  ${c.diagram(
    `
  rider/driver apps ──► edge ──► services (dispatch, trips, pricing, payments …)
        │ location pings            │ domain events (outbox / CDC)
        ▼                           ▼
  ┌──────────────────────── Kafka (regional clusters) ────────────────────────┐
  │ topics keyed by trip_id / driver_id / h3 cell · schema registry · ACLs     │
  └───────┬───────────────────────┬───────────────────────────┬────────────────┘
          │                       │                           │ replication (cross-region / aggregate cluster)
          ▼                       ▼                           ▼
   stream processing        online feature store         lake ingestion (Hudi upserts)
   (Flink): surge,          (KV, single-digit ms)         HDFS / object storage
   ETA features, fraud      ▲          │                   │
   aggregates, alerts       │          ▼                   ▼
          │           model serving (ETA, pricing,    batch: Spark / Hive / Presto
          └──────────► fraud, matching) ◄── training ◄── offline features, labels
                              │
                     experimentation (A/B, shadow) + monitoring (drift, skew)
    `,
    'Event-driven data platform: one write path, many consumers with very different latency/correctness needs.'
  )}
  ${c.table(
    ['Consumer', 'Freshness need', 'Correctness need', 'Typical tech', 'If it breaks'],
    [
      ['Surge pricing', '≤ 1–2 min', 'Approximately right; consistent across riders in a cell', 'Flink windowed aggregates per H3 cell → KV', 'Fall back to last multiplier / cap at 1.0× after TTL'],
      ['ETA model features', 'seconds–minutes (traffic speeds)', 'Same definition online and offline', 'Flink → online feature store', 'Routing-engine ETA without ML correction'],
      ['Fraud risk at request time', 'seconds (velocity counters)', 'High recall, low false positives', 'Flink counters + graph features + model', 'Rules-only, step-up auth for risky segments'],
      ['Finance / ledger reports', 'hours–day', 'Exact, auditable', 'CDC → lake (Hudi) → Spark', 'Delayed close; never approximate'],
      ['Dashboards / city ops', 'minutes', 'Approximate OK', 'Kafka → OLAP (e.g. Pinot) / Presto', 'Stale dashboards'],
      ['Model training', 'daily', 'Point-in-time correct', 'Spark on lake, feature store offline', 'Stale models (degrade slowly)'],
    ]
  )}
  ${c.stats([
    { label: 'Kafka messages/day at Uber (publicly cited order of magnitude)', value: 'trillions' },
    { label: 'Data lake size (public talks, approx.)', value: 'hundreds of PB' },
    { label: 'Online feature read budget', value: '≤ 5–10 ms p99' },
    { label: 'Fraud decision budget at request', value: '~50 ms (est.)' },
  ])}
  `;

  /* ------------------------------------------------------------------ */
  P.dialogue = `
  <h2>The interview conversation</h2>
  ${c.dialogue(
    [
      { who: 'i', text: 'Surge pricing needs demand and supply per area per minute. Walk me through the data path from a rider opening the app to a surge multiplier.' },
      { who: 'bad', text: 'The app writes each request into the trips database, and a cron job runs <code>SELECT COUNT(*) GROUP BY area</code> every minute and writes the multiplier back.' },
      { who: 'good', text: 'The junior answer puts analytical scans on the OLTP primary (hot-path contention), has minute-plus staleness plus query time, and ignores late or duplicated events. It also couples pricing availability to the trip DB.' },
      { who: 'c', text: `Every app session open, fare estimate and request emits an event with <b>event time</b> (device clock corrected with server offset), H3 cell (res ~7–8), product and a dedupe id. Events go to Kafka keyed by H3 cell so one partition sees all events of a cell in order. A Flink job maintains <b>sliding windows</b> — say 2-minute windows sliding every 30 s — of demand signals and joins them with supply counts from the location stream. Output is a per-cell multiplier, smoothed and capped, written to a low-latency KV with a TTL; pricing reads it at quote time in ~1 ms. Volume: ~1M concurrent riders browsing at peak, a few events each per minute → tens of thousands events/s per large region — small for Flink; the hard parts are correctness and freshness, not throughput.` },
      { who: 'i', text: 'Phones lose connectivity in tunnels and send events 40 seconds late. What happens to your windows?' },
      { who: 'c', text: `That's the event-time vs processing-time problem. I use <b>bounded-out-of-orderness watermarks</b>, e.g. watermark = max event time − 10 s, so a window fires ~10 s after it closes. Events later than that but within an <b>allowed lateness</b> of, say, 60 s trigger an <i>update</i> to the already-emitted aggregate; anything later goes to a side output for the lake and isn't used for pricing. For surge, a 10 s delay and ~1% missing late events are fine — the multiplier is smoothed anyway. For finance I'd never use this path; the lake recomputes exactly.` },
      { who: 'i', text: 'Why not wait 60 seconds so the result is complete?' },
      { who: 'c', text: `Because surge is a control loop: every second of delay means we price on stale demand, and the loop oscillates. It's a <b>completeness vs latency</b> trade-off we tune by measuring: plot the fraction of events arriving within X seconds; typically p99 arrives within a few seconds and a long tail comes from offline phones. Pick the watermark lag at the knee, and emit updates for the tail. Lab 1 lets you see that curve.` },
      { who: 'i', text: 'Now ML. Your ETA model uses "average speed on this road segment in the last 5 minutes". It was great offline and is 15% worse in production. What happened?' },
      { who: 'c', text: `Classic <b>training–serving skew</b>. Likely candidates: offline the feature was computed in batch from complete data with the true 5-minute window, online it comes from a streaming job with watermark delay and dropped late events — so online values are systematically lagged and lower-coverage. Or the online job had a different definition (e.g. includes stationary pings). Fix: <b>one feature definition</b> compiled to both streaming and batch (a feature store like Michelangelo's), log the features actually served at inference time and train on <i>those</i> logs, and monitor online/offline feature distributions with alerts on divergence.` },
      { who: 'i', text: 'The feature store is down. Do rides stop?' },
      { who: 'c', text: `No. Every model on the critical path has a fallback ladder: features have defaults and freshness TTLs; if the online store times out (budget ~10 ms), ETA uses the routing engine's physics ETA without ML correction, pricing uses the last cached multiplier, and fraud degrades to rules plus step-up authentication for risky segments. Each fallback is tagged so we can measure the business impact afterwards. A model service must never be a hard dependency of "request ride".` },
      { who: 'note', text: 'Staff signal: separating paths by correctness requirements (approximate & fast vs exact & slow), naming the skew mechanism precisely, and designing degradation rather than assuming the ML stack is always up.' },
    ],
    'Data, streaming & ML — staff interview'
  )}
  `;

  /* ------------------------------------------------------------------ */
  P.kafka = `
  <h2>Event streams: Kafka as the company's nervous system</h2>
  <p>Uber has described running one of the largest Kafka deployments in the industry — public talks and blog posts cite volumes in the
  <b>trillions of messages and petabytes per day</b> (order of magnitude; exact numbers vary by year). They also built and open-sourced
  <b>uReplicator</b> (2016) to replace Kafka's MirrorMaker for cross-cluster replication, and have written about a consumer proxy for
  Kafka that lets services consume via a push/RPC model. The concepts that matter for a design interview:</p>
  ${c.table(
    ['Decision', 'Choice for ride-hailing', 'Why'],
    [
      ['Partition key', 'trip_id for trip events; driver_id for location; H3 cell for area aggregates', 'Ordering is only guaranteed within a partition; pick the entity whose order matters'],
      ['Partitions', 'Sized for peak consumer parallelism ×2 (e.g. 256–1024 for location)', 'Can\'t shrink; increasing re-maps keys and breaks per-key ordering during the transition'],
      ['Replication', 'RF=3, <code>min.insync.replicas=2</code>, <code>acks=all</code> for business events; <code>acks=1</code> for telemetry', 'Durability for money/trips, throughput for best-effort'],
      ['Regional vs aggregate clusters', 'Producers write to the local regional cluster; replicate to an aggregate cluster for global consumers', 'Producers never depend on cross-region links; global consumers see everything'],
      ['Retention', 'Hours–days in Kafka; long-term in the lake (tiered storage)', 'Kafka is a buffer and replay log, not the archive'],
      ['Schemas', 'Avro/Protobuf with registry, compatibility enforced at produce time', 'One bad producer must not break 50 consumers'],
      ['Delivery', 'At-least-once + idempotent consumers; Kafka transactions for Flink exactly-once sinks', 'Exactly-once end-to-end requires the sink to cooperate'],
    ]
  )}
  ${c.code(
    `
# Producer for business events (trip state changes)
acks=all
enable.idempotence=true            # no duplicates from producer retries within a session
max.in.flight.requests.per.connection=5
compression.type=zstd               # 3-5x on JSON-ish payloads; lz4 if CPU-bound
linger.ms=5                         # small batching delay: throughput vs latency
batch.size=131072
delivery.timeout.ms=30000

# Topic
trip-events:   partitions=512  replication.factor=3  min.insync.replicas=2
               retention.ms=259200000 (3 days)  cleanup.policy=delete
driver-state:  cleanup.policy=compact   # latest value per driver_id, used to rebuild state stores
    `,
    { lang: 'text', title: 'Kafka producer / topic config (illustrative)' }
  )}
  ${c.callout(
    'warn',
    'Hot partitions are a geography problem',
    `Keying by city puts New York in one partition and Kafka can't split a key. Key by a finer unit (H3 cell, driver_id) and aggregate
    downstream. If a single key is still hot (one airport cell on NYE), use <b>key salting</b> (cell#0..cell#7) with a second-stage merge.`
  )}
  `;

  /* ------------------------------------------------------------------ */
  P.contracts = `
  <h2>Schemas, data contracts and CDC</h2>
  <p>At thousands of services and tens of thousands of datasets, the main failure mode is not throughput — it's <b>semantic breakage</b>:
  a producer renames a field, changes units from meters to kilometers, or starts emitting nulls, and a pricing job silently computes
  garbage. Defences:</p>
  <ul>
    <li><b>Schema registry</b> with compatibility mode (BACKWARD for most topics: new schema can read old data — add optional fields only,
    never rename or change types). Producers fail at build/produce time, not consumers at 3 a.m.</li>
    <li><b>Data contracts</b>: owner, SLA (freshness, completeness), semantic docs (units, time zone, nullability), PII classification
    per field, and a deprecation policy. Contract tests run in the producer's CI.</li>
    <li><b>CDC</b> (change data capture) from OLTP binlogs (MySQL binlog / Postgres WAL via Debezium-style connectors) gives the lake an
    exact copy of operational tables without dual writes. Domain events (from the <b>transactional outbox</b>) carry business meaning;
    CDC carries the authoritative row state. Use both: events for real-time consumers, CDC for the lake's source of truth.</li>
  </ul>
  ${c.code(
    `
// Protobuf schema with explicit units and event time; field numbers are forever.
message TripEvent {
  string trip_id            = 1;
  string event_id           = 2;   // dedupe key (UUIDv7)
  TripState state           = 3;
  int64  event_time_ms      = 4;   // when it happened (device/server corrected)
  int64  ingest_time_ms     = 5;   // set by the edge; never use for business windows
  uint64 h3_cell_res8       = 6;
  int64  fare_amount_micros = 7;   // money as integer micro-units — never floats
  string currency           = 8;   // ISO 4217
  reserved 9;                       // was 'driver_name' (PII) — removed, number never reused
  int32  schema_version     = 10;
}
    `,
    { lang: 'text', title: 'trip_event.proto (illustrative)' }
  )}
  ${c.proscons(
    ['CDC: no dual-write inconsistency; captures every change including manual fixes', 'Outbox: business-level events with intent ("driver_accepted"), not just row diffs', 'Registry: breaking changes caught before deploy'],
    ['CDC exposes internal table structure → couple consumers to schema (wrap with a view/contract)', 'Outbox needs a relay and cleanup', 'Registry compatibility doesn\'t catch semantic changes (units) — contracts + tests do']
  )}
  `;

  /* ------------------------------------------------------------------ */
  P.streaming = `
  <h2>Stream processing: event time, windows, watermarks, exactly-once</h2>
  <p>Uber's real-time analytics is built heavily on <b>Apache Flink</b> (Uber open-sourced <b>AthenaX</b>, a SQL-on-Flink streaming
  platform, in 2017, and has written about Flink-based pipelines for surge, ETA features and marketplace metrics). Whatever the engine,
  the concepts are the same:</p>
  ${c.table(
    ['Concept', 'What it means', 'Ride-hailing example'],
    [
      ['Event time vs processing time', 'When it happened vs when the job saw it', 'A request made in a tunnel at 18:00:05 arrives at 18:00:47'],
      ['Tumbling window', 'Fixed, non-overlapping buckets', 'Trips completed per city per minute (billing dashboards)'],
      ['Sliding (hopping) window', 'Fixed size, overlapping, emitted every slide', 'Demand in last 2 min, every 30 s (surge input)'],
      ['Session window', 'Per key, closed after a gap of inactivity', 'A rider\'s "shopping session" of fare estimates before request'],
      ['Watermark', 'Assertion "no more events with time ≤ W expected"', 'max event time − 10 s (bounded out-of-orderness)'],
      ['Allowed lateness', 'Keep window state after firing to accept late updates', 'Accept updates for 60 s, then purge state'],
      ['Side output', 'Where too-late events go instead of being silently dropped', 'Late events → lake for batch correction'],
      ['Idle sources', 'A partition with no events holds the watermark back', 'A small city at 4 a.m. stalls a global job → idleness timeout'],
    ]
  )}
  ${c.code(
    `
// Flink (Java): per-H3-cell demand over sliding windows with watermarks and late updates
WatermarkStrategy<DemandEvent> wm = WatermarkStrategy
    .<DemandEvent>forBoundedOutOfOrderness(Duration.ofSeconds(10))
    .withTimestampAssigner((e, ts) -> e.eventTimeMs)
    .withIdleness(Duration.ofSeconds(30));          // idle partitions don't stall the job

OutputTag<DemandEvent> tooLate = new OutputTag<>("too-late") {};

SingleOutputStreamOperator<CellDemand> demand = env
    .fromSource(kafkaSource("demand-events"), wm, "demand")
    .keyBy(e -> e.h3Cell)
    .window(SlidingEventTimeWindows.of(Time.minutes(2), Time.seconds(30)))
    .allowedLateness(Time.seconds(60))              // late events re-fire the window (update)
    .sideOutputLateData(tooLate)                    // beyond that: side output, not silently lost
    .aggregate(new DistinctRiderCount(), new EmitWithWindowMeta());

demand.sinkTo(kvUpsertSink("surge-demand"));       // idempotent upsert keyed by (cell, window_end)
demand.getSideOutput(tooLate).sinkTo(kafkaSink("demand-late"));
    `,
    { lang: 'java', title: 'Flink job skeleton' }
  )}
  <h3>Exactly-once, precisely</h3>
  <p>"Exactly-once" in Flink means <b>exactly-once state updates</b>: checkpoints (Chandy–Lamport style barriers) snapshot operator state
  and source offsets atomically; on failure the job rewinds to the last checkpoint. Effects on the outside world are exactly-once only if
  the sink is either <b>transactional</b> (Kafka transactions committed on checkpoint — two-phase commit; consumers must read with
  <code>isolation.level=read_committed</code>, adding up to one checkpoint interval of latency) or <b>idempotent</b> (upsert by a
  deterministic key such as <code>(cell, window_end)</code>). For a surge KV, idempotent upserts are simpler and lower-latency.</p>
  ${c.callout(
    'key',
    'Rule of thumb',
    `Approximate + fast for control loops (surge, dispatch heuristics, dashboards); exact + slow for money (ledger, payouts, invoices),
    recomputed in batch from the lake/CDC. Never let a streaming approximation become the system of record for money.`
  )}
  `;

  /* ------------------------------------------------------------------ */
  P.lab1 = `
  <h2>Live lab: windows & watermarks</h2>
  ${c.lab(
    'Event time vs processing time — watch windows fire, update and drop',
    `Each dot is an event: x = event time (when it happened), y = processing time (when the job saw it). Dots far above the diagonal are
    late. The <span style="color:#a78bfa">purple line</span> is the watermark; when it passes a window's end, the window fires. Late events
    within <i>allowed lateness</i> re-fire the window (orange); later ones are dropped (red ✕). <b>Try:</b> (1) watermark lag 0 s with
    30% out-of-order → fast but wrong; (2) lag 15 s → correct but slow; (3) lag 5 s + allowed lateness 30 s → fast <i>and</i> eventually
    correct (at the cost of updates/state); (4) the phone-reconnect burst; (5) session windows; (6) turn off idleness and watch the last
    windows never fire when the stream goes quiet.`,
    `<div class="controls">
      <label>Window <select id="dm1-type"><option value="tumble" selected>Tumbling</option><option value="slide">Sliding (slide = size/2)</option><option value="session">Session (per driver, gap 6 s)</option></select></label>
      <label>Size <input type="range" id="dm1-size" min="5" max="30" step="1" value="10"> <span class="control-val" id="dm1-size-v">10 s</span></label>
      <label>Out-of-order <input type="range" id="dm1-ooo" min="0" max="60" step="5" value="20"> <span class="control-val" id="dm1-ooo-v">20%</span></label>
      <label>Max extra delay <input type="range" id="dm1-delay" min="0" max="40" step="1" value="15"> <span class="control-val" id="dm1-delay-v">15 s</span></label>
    </div>
    <div class="controls">
      <label>Watermark lag <input type="range" id="dm1-lag" min="0" max="30" step="1" value="5"> <span class="control-val" id="dm1-lag-v">5 s</span></label>
      <label>Allowed lateness <input type="range" id="dm1-allow" min="0" max="40" step="1" value="0"> <span class="control-val" id="dm1-allow-v">0 s</span></label>
      <label><input type="checkbox" id="dm1-burst"> phone-reconnect burst (driver C offline 40–70 s)</label>
      <label><input type="checkbox" id="dm1-idle" checked> idleness timeout</label>
      <label>Speed <input type="range" id="dm1-speed" min="1" max="6" value="2"> <span class="control-val" id="dm1-speed-v">2×</span></label>
      <button class="btn btn-primary btn-sm" id="dm1-play">▶ Replay</button>
      <button class="btn btn-ghost btn-sm" id="dm1-pause">⏸ Pause</button>
    </div>
    ${c.stats([
      { label: 'Processing time', value: '0 s', id: 'dm1-s-now' },
      { label: 'Completeness at first firing', value: '–', id: 'dm1-s-comp' },
      { label: 'Avg result latency (fire − window end)', value: '–', id: 'dm1-s-lat' },
      { label: 'Late updates emitted', value: '0', id: 'dm1-s-upd' },
      { label: 'Events dropped (too late)', value: '0', id: 'dm1-s-drop' },
      { label: 'Windows still open (state)', value: '0', id: 'dm1-s-open' },
    ])}
    <canvas id="dm1-cv" style="height:340px"></canvas>
    <div class="dm-wins" id="dm1-wins"></div>
    <div id="dm1-log" style="height:110px"></div>`
  )}
  `;

  /* ------------------------------------------------------------------ */
  P.lake = `
  <h2>The lake: Hudi, incremental processing, batch engines</h2>
  <p>Uber built <b>Apache Hudi</b> (originally "Hoodie", started at Uber around 2016, open-sourced 2017, Apache top-level project 2020)
  because its Hadoop lake could only be rewritten in bulk: a trip updated hours after completion (tip added, fare adjusted, rating)
  forced re-writing whole partitions, so the lake lagged by ~a day. Hudi adds <b>record-level upserts and deletes</b>, an index from
  record key to file group, a commit timeline, and <b>incremental queries</b> ("give me rows changed since commit X") on top of
  HDFS/object storage, cutting lake freshness from ~24 h to minutes–hours for many tables.</p>
  ${c.table(
    ['Hudi table type', 'Write path', 'Read path', 'Use when'],
    [
      ['Copy-on-Write (CoW)', 'Upsert rewrites the affected Parquet file(s)', 'Plain columnar reads, fast', 'Read-heavy tables, moderate update rate (trips fact table)'],
      ['Merge-on-Read (MoR)', 'Upserts appended to row-based log files; compaction merges later', 'Read-optimized (base only) or snapshot (merge on the fly)', 'High update rate, need fresh data (driver status, CDC of hot tables)'],
    ]
  )}
  ${c.code(
    `
// Spark: upsert a micro-batch of trip CDC into a Hudi table, then incremental pull downstream
df.write.format("hudi")
  .option("hoodie.table.name", "trips")
  .option("hoodie.datasource.write.recordkey.field", "trip_id")
  .option("hoodie.datasource.write.precombine.field", "updated_at_ms")  // latest version wins on duplicates
  .option("hoodie.datasource.write.partitionpath.field", "city_id,trip_date")
  .option("hoodie.datasource.write.operation", "upsert")
  .option("hoodie.datasource.write.table.type", "MERGE_ON_READ")
  .mode("append").save("s3://lake/raw/trips")

// Downstream job processes only what changed since its last checkpointed commit time
spark.read.format("hudi")
  .option("hoodie.datasource.query.type", "incremental")
  .option("hoodie.datasource.read.begin.instanttime", lastCommit)
  .load("s3://lake/raw/trips")
    `,
    { lang: 'text', title: 'Hudi upsert + incremental query (Scala-style, illustrative)' }
  )}
  <p><b>Engines</b>: Spark for ETL and training data; Hive metastore for table metadata; <b>Presto</b> (Uber has been a major Presto user and
  contributor) for interactive SQL; a real-time OLAP store (Uber has written about Apache Pinot) for sub-second dashboards on fresh
  Kafka data. Layers follow the usual bronze/silver/gold pattern: raw CDC/events → cleaned, deduplicated, conformed → business
  aggregates with owners and SLAs.</p>
  <h3>Data quality as a production concern</h3>
  ${c.table(
    ['Check', 'Example', 'Action on failure'],
    [
      ['Freshness', 'trips table latest commit &lt; 30 min old', 'Page owning team; mark downstream as stale'],
      ['Volume', 'rows for São Paulo today within ±25% of same weekday', 'Block publishing of gold table ("circuit breaker" for data)'],
      ['Schema / nulls', 'fare_amount null rate &lt; 0.01%', 'Quarantine partition'],
      ['Referential', 'every trip.driver_id exists in drivers', 'Ticket; join tolerance'],
      ['Distribution drift', 'avg trip distance per city vs 28-day baseline (PSI / KS test)', 'Alert ML owners (features may be broken)'],
      ['Reconciliation', 'sum(ledger entries) = sum(PSP settlements) per day', 'Finance escalation — never auto-ignore'],
    ]
  )}
  `;

  /* ------------------------------------------------------------------ */
  P.ml = `
  <h2>The ML platform: Michelangelo</h2>
  <p>Uber introduced <b>Michelangelo</b> publicly in 2017 ("Meet Michelangelo: Uber's Machine Learning Platform"). The point was to stop
  every team from building its own bespoke pipeline (notebook → hand-written serving code → no monitoring). It standardized the
  workflow: <b>manage data → train → evaluate → deploy → predict → monitor</b>. Key pieces as publicly described (details have evolved
  since; later Uber posts describe deep-learning support, Horovod for distributed training — open-sourced 2017 — and the
  platform's continued evolution):</p>
  ${c.steps([
    { title: 'Feature store (shared features)', html: 'Features defined once, computed in batch (Spark/Hive) or near-real-time (streaming), stored offline (lake) for training and online (a low-latency KV — Cassandra in the original description) for serving. Teams reuse features like "restaurant avg prep time last 1 h" or "driver acceptance rate 7 d".' },
    { title: 'Training', html: 'Distributed training jobs (trees/GBDT, linear, later deep learning) on lake data; configs versioned; hyperparameter search; every model gets an id, lineage (data + code + params) and evaluation report.' },
    { title: 'Deployment', html: 'Offline (batch scoring jobs), online (prediction service cluster behind RPC), or library/embedded. Models are deployed by id and can be rolled back like code.' },
    { title: 'Prediction', html: 'Online request: join request-time features with features fetched from the online store by entity key, score, return. Public description: single-digit to ~10 ms latency for typical models (approximate).' },
    { title: 'Monitoring', html: 'Log predictions (and features) → join with outcomes later (actual ETA, chargeback 60 days later) → accuracy dashboards, drift alerts, retraining triggers.' },
  ])}
  ${c.code(
    `
# Feature definition (illustrative DSL) — ONE definition, compiled to batch AND streaming
feature: driver_acceptance_rate_7d
entity: driver_id
type: float
sources:
  stream: kafka://dispatch-offer-events     # near-real-time path (Flink)
  batch:  hive://marketplace.offer_events   # backfill / training path (Spark)
transform: |
  SUM(accepted) / NULLIF(COUNT(*), 0)
  OVER (PARTITION BY driver_id ORDER BY event_time RANGE INTERVAL '7' DAY PRECEDING)
online:  { store: kv, ttl: 2h, default: 0.82 }  # default if missing/stale (documented!)
offline: { point_in_time_join: true }            # training rows only see values known at that time
owners: [marketplace-ml]
    `,
    { lang: 'yaml', title: 'feature spec' }
  )}
  `;

  /* ------------------------------------------------------------------ */
  P.skew = `
  <h2>Online/offline consistency and training–serving skew</h2>
  <p>A model is a function of its features. If the feature values at serving time are computed differently from training time,
  the model is effectively running on a different input distribution — accuracy drops with no error anywhere in the logs.</p>
  ${c.table(
    ['Skew source', 'Example', 'Fix'],
    [
      ['Different code paths', 'Python batch feature vs Java online re-implementation with different null handling', 'Single feature definition compiled to both; shared library'],
      ['Time travel / leakage', 'Training joins "driver rating" as of today onto trips from last month', 'Point-in-time joins (as-of joins) using event timestamps'],
      ['Freshness differences', 'Offline uses complete 5-min speed; online value is 90 s stale due to watermark + pipeline lag', 'Train on logged served features, or simulate serving lag offline'],
      ['Default values', 'Missing online features filled with 0; offline rows with missing data were dropped', 'Same default policy; track missing-rate as a feature'],
      ['Population differences', 'Training on completed trips only (survivorship) but scoring all requests', 'Sample training data from the scoring population'],
    ]
  )}
  ${c.callout(
    'key',
    'The most reliable fix: log-and-train',
    `Log the exact feature vector used for each online prediction (with the model id). Training data = logged features joined with
    later outcomes. You then train on precisely what serving sees, skew by construction ≈ 0. Cost: storage, and new features need
    some time of logging before they can be trained on (bootstrap them with point-in-time backfills).`
  )}
  <h3>Online feature store latency budget</h3>
  ${c.table(
    ['Step', 'p99 budget (estimate)', 'Notes'],
    [
      ['Request-time features (from request)', '0 ms', 'Pickup cell, time, product'],
      ['Online store multi-get (5–20 entities × 10–50 features)', '3–8 ms', 'KV in same zone; batched; hedged reads on p95'],
      ['Model inference (GBDT / small NN)', '1–5 ms', 'CPU; batch candidates (e.g. 12 drivers) in one call'],
      ['Serialization + network', '1–2 ms', 'Protobuf; co-locate model with caller for hottest paths'],
      ['<b>Total for a critical-path model</b>', '<b>~10–15 ms</b>', 'Must sit inside the caller\'s deadline with fallback on timeout'],
    ]
  )}
  `;

  /* ------------------------------------------------------------------ */
  P.critical = `
  <h2>Models in the critical path — and their fallbacks</h2>
  ${c.table(
    ['Model', 'Where it runs', 'Latency budget (est.)', 'Fallback when model/feature store is down', 'Cost of fallback'],
    [
      ['ETA (Uber\'s 2022 "DeepETA" post describes a deep model predicting a correction on top of the routing engine\'s ETA)', 'Fare quote, matching ranking, rider display', '~5–10 ms per batch', 'Routing-engine ETA without ML residual', 'Larger ETA error → worse matches, wrong upfront fares'],
      ['Pricing / surge', 'Quote time', '~5 ms (precomputed per cell)', 'Last known multiplier with TTL, then 1.0× / capped', 'Revenue / supply imbalance'],
      ['Matching scoring', 'Dispatch batch', '~10–20 ms for a batch', 'Heuristic: pure ETA ranking', 'Slightly lower match efficiency'],
      ['Fraud / risk', 'Request, payment add, sign-up, payout', '~20–50 ms', 'Rules + velocity counters; step-up auth for risky segments', 'More fraud loss or friction'],
      ['Destination / demand prediction', 'Driver positioning, heatmaps', 'async', 'Hide feature', 'Minor'],
    ]
  )}
  ${c.code(
    `
// Go: model call with deadline, fallback and explicit "degraded" marker for analytics
func (s *ETAService) Estimate(ctx context.Context, req *ETARequest) (*ETA, error) {
    base, err := s.routing.Route(ctx, req.From, req.To)        // physics ETA, must work
    if err != nil {
        return nil, err
    }
    mctx, cancel := context.WithTimeout(ctx, 8*time.Millisecond)
    defer cancel()
    feats, ferr := s.features.Get(mctx, req.Keys())             // online store
    if ferr != nil {
        metrics.Inc("eta.fallback", "reason", "features")
        return &ETA{Seconds: base.Seconds, Degraded: true}, nil
    }
    corr, merr := s.model.Predict(mctx, base, feats)            // residual correction
    if merr != nil || math.Abs(corr) > 0.5*base.Seconds {      // guardrail against crazy outputs
        metrics.Inc("eta.fallback", "reason", "model")
        return &ETA{Seconds: base.Seconds, Degraded: true}, nil
    }
    return &ETA{Seconds: base.Seconds + corr, ModelID: s.model.ID()}, nil
}
    `,
    { lang: 'go', title: 'critical-path model with fallback + guardrail' }
  )}
  <h3>Shipping models safely: shadow, canary, A/B, switchback</h3>
  <ul>
    <li><b>Shadow</b>: new model scores live traffic in parallel; results logged, not used. Compares predictions and latency with zero user risk.</li>
    <li><b>Canary</b>: 1% of requests in a few cities; automated guardrails (latency, error, business metrics); roll back by model id.</li>
    <li><b>A/B tests</b>: Uber has written about its experimentation platform (XP) — staged rollouts, statistical engines, guardrail metrics.
    Randomization unit matters: rider-level for UI changes.</li>
    <li><b>Marketplace interference</b>: riders and drivers share a pool, so treatment riders can steal supply from control riders and bias the
    result. Marketplace experiments commonly use <b>switchback</b> designs (randomize whole city × time-slot) or geo-cluster randomization.</li>
  </ul>
  `;

  /* ------------------------------------------------------------------ */
  P.fraud = `
  <h2>Fraud and risk: real-time scoring under a latency budget</h2>
  <p>A two-sided marketplace with instant payouts, promotions and cash payments attracts organised fraud. Uber has published on
  several aspects (e.g. relational-graph learning to detect collusion between riders and drivers, and GPS spoofing detection);
  the patterns below are well known industry-wide.</p>
  ${c.table(
    ['Fraud type', 'How it works', 'Real-time signals', 'Offline / graph signals'],
    [
      ['Account takeover (ATO)', 'Credential stuffing, SIM swap → rides/eats on victim\'s card', 'New device + new location + password reset in last hour; impossible travel', 'Device reputation, breached-credential lists'],
      ['Payment fraud', 'Stolen cards; chargebacks arrive 30–90 days later', 'Card BIN country ≠ phone country; many cards per device (velocity)', 'Chargeback labels, card ↔ account graph'],
      ['Promo / referral abuse', 'Mass-created accounts redeem new-user promos', 'Account age &lt; 1 day + promo + shared device/IP/payment', 'Clusters of accounts sharing device fingerprints'],
      ['GPS spoofing (driver)', 'Fake location apps to inflate distance or game surge/airport queues', 'Teleport: speed between pings &gt; 200 km/h; mock-location flag; GPS vs network/sensor mismatch', 'Route vs map-matched path deviation history'],
      ['Collusion (rider + driver)', 'Fake trips to farm incentives or launder stolen cards', 'Same device seen as rider and driver; trips with near-zero movement', 'Graph communities of riders/drivers/devices/cards'],
    ]
  )}
  ${c.steps([
    { title: 'Request arrives (budget ~50 ms, estimate)', html: 'Risk service gets the event (sign-up, add card, request ride, payout) with the entity keys: account, device fingerprint, card token, IP, location.' },
    { title: 'Feature fetch in parallel (~10 ms)', html: 'Velocity counters from Flink (cards per device 24 h, requests per account 1 h), graph features precomputed (connected-component size of device↔account graph), account features from the online store.' },
    { title: 'Rules + model (~5–15 ms)', html: 'Hard rules for known-bad (blocked device, sanctioned region) + GBDT/NN risk score. Rules are explainable and fast to deploy during an attack; models generalise.' },
    { title: 'Decision with friction ladder', html: 'allow → allow + monitor → step-up (3-D Secure, selfie / ID check, card re-verification) → hold payout → block. Friction is cheaper than blocking a good user.' },
    { title: 'Fail-open vs fail-closed', html: 'If the risk service times out: fail-open for low-value actions (ride request from a long-tenured account), fail-closed/step-up for high-risk actions (instant payout to a new bank account).' },
    { title: 'Labels and feedback', html: 'Chargebacks, manual reviews, user reports arrive days later → join with logged decisions → retrain; beware selection bias (you never see outcomes for blocked users — keep a small random holdout).' },
  ])}
  ${c.code(
    `
-- Graph feature (batch, hourly): size of each account's device-sharing component
-- Edges: account -- device fingerprint, account -- card token, account -- phone number
WITH edges AS (
  SELECT account_id, 'dev:'  || device_fp  AS node FROM sessions   WHERE ts > now() - INTERVAL '30' DAY
  UNION ALL
  SELECT account_id, 'card:' || card_token AS node FROM payment_methods
)
-- connected components computed with Spark GraphFrames / iterative label propagation,
-- then published to the online store as features:
--   account_component_size, component_chargeback_rate, component_new_account_ratio
SELECT account_id, component_id, component_size FROM components;
    `,
    { lang: 'sql', title: 'device/card graph features' }
  )}
  `;

  /* ------------------------------------------------------------------ */
  P.lab2 = `
  <h2>Live lab: real-time fraud scoring</h2>
  ${c.lab(
    'Tune rules, threshold and latency budget against injected fraud patterns',
    `A stream of ride/payment events: mostly legit, plus fraud patterns you inject. Each enabled signal adds to a risk score; events
    with score ≥ threshold get the chosen action. Labels are known here (in reality chargebacks arrive weeks later). The graph shows
    recent accounts (dots) around devices (squares): rings appear as dense clusters. <b>Try:</b> (1) inject the 1,000-account device ring
    and enable the graph signal; (2) lower the threshold until false-positive cost overtakes fraud loss; (3) enable every signal
    sequentially and watch the latency budget blow — timeouts fail open and recall drops; (4) switch to parallel fetch; (5) use
    step-up instead of block.`,
    `<div class="controls">
      <button class="btn btn-danger btn-sm" id="fr-ring">🕸 Device ring (shared devices)</button>
      <button class="btn btn-danger btn-sm" id="fr-gps">🛰 GPS teleport drivers</button>
      <button class="btn btn-danger btn-sm" id="fr-promo">🎟 Promo abuse wave</button>
      <button class="btn btn-danger btn-sm" id="fr-card">💳 Stolen cards</button>
      <button class="btn btn-ghost btn-sm" id="fr-stop">Stop attacks</button>
      <button class="btn btn-ghost btn-sm" id="fr-pause">⏸ Pause</button>
    </div>
    <div class="fr-rules">
      <label><input type="checkbox" id="fr-r-graph" checked> device-graph component size (8 ms)</label>
      <label><input type="checkbox" id="fr-r-vel" checked> card velocity per device (3 ms)</label>
      <label><input type="checkbox" id="fr-r-gps" checked> GPS speed / mock-location (2 ms)</label>
      <label><input type="checkbox" id="fr-r-promo" checked> new account + promo (1 ms)</label>
      <label><input type="checkbox" id="fr-r-bin"> card BIN country check (external, 35 ms)</label>
      <label><input type="checkbox" id="fr-r-ml" checked> ML risk model (12 ms)</label>
    </div>
    <div class="controls">
      <label>Threshold <input type="range" id="fr-th" min="0.05" max="0.95" step="0.05" value="0.6"> <span class="control-val" id="fr-th-v">0.60</span></label>
      <label>Action <select id="fr-act"><option value="block">Block</option><option value="step" selected>Step-up (3DS / selfie)</option></select></label>
      <label><input type="checkbox" id="fr-par" checked> fetch features in parallel</label>
      <label>Budget <input type="range" id="fr-budget" min="20" max="100" step="5" value="50"> <span class="control-val" id="fr-budget-v">50 ms</span></label>
    </div>
    <div class="small muted">Latency budget (p99 at request time) — beyond the red line requests time out and fail open</div>
    <div class="fr-budget" id="fr-bar"></div>
    ${c.stats([
      { label: 'Precision', value: '–', id: 'fr-s-prec' },
      { label: 'Recall', value: '–', id: 'fr-s-rec' },
      { label: 'False-positive rate (legit hit)', value: '–', id: 'fr-s-fpr' },
      { label: 'Fraud loss ($/min)', value: '–', id: 'fr-s-loss' },
      { label: 'Friction / FP cost ($/min)', value: '–', id: 'fr-s-fp' },
      { label: 'p99 decision latency', value: '–', id: 'fr-s-lat' },
    ])}
    <div class="grid-2">
      <div><div class="small muted">Device ↔ account graph (recent events). Red = actioned, ring = true fraud</div><canvas id="fr-graph" style="height:260px"></canvas></div>
      <div><div class="small muted">Total cost ($/min) vs threshold on the last 2,000 events — ● current</div><canvas id="fr-cost" style="height:260px"></canvas></div>
    </div>
    <div class="small muted">Precision / recall over time</div>
    <canvas id="fr-pr" style="height:150px"></canvas>
    <div id="fr-log" style="height:100px"></div>`
  )}
  `;

  /* ------------------------------------------------------------------ */
  P.privacy = `
  <h2>Privacy, PII and access control</h2>
  <p>Trip data is location history of real people — among the most sensitive data a company can hold. Regulations (GDPR, CCPA/CPRA,
  data-localization laws) and trust require privacy by design in the data platform, not as an afterthought:</p>
  ${c.table(
    ['Control', 'Implementation', 'Gotcha'],
    [
      ['Classification', 'Every field tagged (PII / sensitive location / financial / public) in the schema registry', 'Untagged fields default to "restricted"'],
      ['Minimisation', 'Analytics tables store H3 cells or truncated coordinates instead of exact pickup/drop-off where possible', 'Exact home/work addresses can be inferred from repeated trips even with IDs removed'],
      ['Pseudonymisation / tokenization', 'User ids replaced by per-dataset tokens; raw mapping in a vault service', 'Joining across datasets must go through approved paths'],
      ['Access control', 'Purpose-based access, column/row-level policies, short-lived grants, all queries audited', 'Broad "analyst" roles are how privacy incidents happen'],
      ['Retention', 'Raw location history TTL (e.g. months), aggregates longer', 'Kafka retention + lake + backups + derived tables + ML training sets all need TTLs'],
      ['Right to erasure', 'Deletion requests propagate as events; Hudi-style record-level deletes on the lake; models retrained on schedule', 'Immutable files / old snapshots keep data unless compacted/expired'],
      ['Residency', 'EU rider data processed/stored in-region (see <a href="#/multi-region-failover">multi-region</a>)', 'Global aggregate clusters must exclude or anonymise restricted data'],
    ]
  )}
  `;

  /* ------------------------------------------------------------------ */
  function lab1(root, ctx) {
    const $ = (s) => root.querySelector(s);
    const TE_MAX = 120,
      TP_MAX = 175,
      GAP = 6;
    const KEYS = ['A', 'B', 'C'];
    const KCOL = ['#3b82f6', '#22c55e', '#eab308'];
    const log = sim.logger($('#dm1-log'), { max: 60 });
    let p, events, truthAll, st, now = 0, paused = false, quiet = false;

    function readParams() {
      p = {
        type: $('#dm1-type').value,
        size: Number($('#dm1-size').value),
        ooo: Number($('#dm1-ooo').value) / 100,
        delay: Number($('#dm1-delay').value),
        lag: Number($('#dm1-lag').value),
        allow: Number($('#dm1-allow').value),
        burst: $('#dm1-burst').checked,
        idle: $('#dm1-idle').checked,
        speed: Number($('#dm1-speed').value),
      };
    }
    function genEvents() {
      const rand = sim.rng(7);
      const ev = [];
      KEYS.forEach((k, ki) => {
        let t = rand() * 4;
        while (t < TE_MAX) {
          const end = Math.min(TE_MAX, t + 8 + rand() * 14);
          while (t < end) {
            ev.push({ te: t, key: k, ki });
            t += 0.6 + rand() * 1.4;
          }
          t += 7 + rand() * 10;
        }
      });
      const r2 = sim.rng(99);
      ev.forEach((e) => {
        const u1 = r2(),
          u2 = r2(),
          u3 = r2();
        let d = 0.2 + -Math.log(1 - u1) * 0.6;
        if (u2 < p.ooo) d += u3 * p.delay;
        if (p.burst && e.key === 'C' && e.te >= 40 && e.te < 70) d = Math.max(d, 72 - e.te + u3 * 2);
        e.tp = e.te + d;
        e.status = null;
      });
      ev.sort((a, b) => a.tp - b.tp);
      return ev;
    }
    function windowsFor(te) {
      if (p.type === 'tumble') {
        const s = Math.floor(te / p.size) * p.size;
        return [[s, s + p.size]];
      }
      const slide = p.size / 2;
      const out = [];
      for (let s = Math.floor(te / slide) * slide; s > te - p.size; s -= slide) if (s >= 0 || s + p.size > 0) out.push([s, s + p.size]);
      return out;
    }
    function truthCount(key, s, e) {
      let n = 0;
      events.forEach((ev) => {
        if ((key == null || ev.key === key) && ev.te >= s && ev.te < e) n++;
      });
      return n;
    }
    function resetState() {
      st = { t: 0, idx: 0, maxTe: -Infinity, wm: -Infinity, wmHist: [], wins: new Map(), sess: { A: [], B: [], C: [] }, drops: 0, updates: 0, lastArrival: 0, firedOrder: [] };
    }
    function allWins() {
      if (p.type === 'session') return [].concat(st.sess.A, st.sess.B, st.sess.C);
      return Array.from(st.wins.values());
    }
    function arrive(e, tp) {
      st.lastArrival = tp;
      if (p.type === 'session') arriveSession(e, tp);
      else {
        let acc = 0,
          late = false;
        windowsFor(e.te).forEach(([s, end]) => {
          if (st.wm >= end + p.allow) return;
          let w = st.wins.get(s);
          if (!w) {
            w = { s, e: end, key: null, count: 0, fired: false, first: null, fireTp: null, upd: 0 };
            st.wins.set(s, w);
          }
          w.count++;
          acc++;
          if (w.fired) {
            w.upd++;
            st.updates++;
            late = true;
          }
        });
        e.status = acc === 0 ? 'drop' : late ? 'late' : 'ok';
        if (acc === 0) {
          st.drops++;
          if (!quiet && st.drops <= 6) log.log(`t=${tp.toFixed(1)}s ✕ event (event time ${e.te.toFixed(1)} s, ${(tp - e.te).toFixed(1)} s late) dropped: watermark ${st.wm.toFixed(1)} already past window end + allowed lateness → side output`, 'err');
        } else if (late && !quiet && st.updates <= 6) log.log(`t=${tp.toFixed(1)}s ↻ late event updates an already-emitted window (re-fire with corrected count)`, 'warn');
      }
      st.maxTe = Math.max(st.maxTe, e.te);
      st.wm = Math.max(st.wm, st.maxTe - p.lag);
    }
    function arriveSession(e, tp) {
      const list = st.sess[e.key];
      if (st.wm >= e.te + GAP + p.allow) {
        e.status = 'drop';
        st.drops++;
        return;
      }
      let ns = { s: e.te, e: e.te + GAP, key: e.key, count: 1, fired: false, first: null, fireTp: null, upd: 0 };
      const keep = [];
      let mergedFired = false;
      list.forEach((w) => {
        if (w.s <= ns.e && e.te < w.e) {
          ns.s = Math.min(ns.s, w.s);
          ns.e = Math.max(ns.e, w.e);
          ns.count += w.count;
          ns.upd += w.upd;
          if (w.fired) {
            mergedFired = true;
            ns.first = (ns.first || 0) + w.first;
            ns.fireTp = ns.fireTp == null ? w.fireTp : Math.min(ns.fireTp, w.fireTp);
          }
        } else keep.push(w);
      });
      if (mergedFired) {
        ns.fired = true;
        ns.upd++;
        st.updates++;
        e.status = 'late';
      } else e.status = 'ok';
      keep.push(ns);
      keep.sort((a, b) => a.s - b.s);
      st.sess[e.key] = keep;
    }
    function fireReady(tp) {
      allWins().forEach((w) => {
        if (!w.fired && st.wm >= w.e) {
          w.fired = true;
          w.first = w.count;
          w.fireTp = tp;
          st.firedOrder.push(w);
        }
      });
    }
    function advance(to) {
      while (st.t < to - 1e-9) {
        const t1 = Math.min(to, st.t + 0.25);
        while (st.idx < events.length && events[st.idx].tp <= t1) {
          arrive(events[st.idx], events[st.idx].tp);
          st.idx++;
        }
        if (p.idle && t1 - st.lastArrival > 5 && st.idx > 0) st.wm = Math.max(st.wm, t1 - 5 - p.lag);
        fireReady(t1);
        st.wmHist.push([t1, st.wm]);
        st.t = t1;
      }
    }
    function rebuild() {
      readParams();
      events = genEvents();
      truthAll = events.length;
      resetState();
      quiet = true;
      advance(now);
      quiet = false;
      draw();
    }

    function setStat(id, text, tone) {
      const el = $(id);
      if (!el) return;
      el.querySelector('.stat-value').textContent = text;
      el.className = 'stat' + (tone ? ' stat-' + tone : '');
    }
    function draw() {
      const wins = allWins().slice().sort((a, b) => a.s - b.s || (a.key || '').localeCompare(b.key || ''));
      const fired = wins.filter((w) => w.fired);
      let firstSum = 0,
        truthSum = 0,
        latSum = 0;
      fired.forEach((w) => {
        const tr = truthCount(w.key, w.s, p.type === 'session' ? w.e - GAP + 1e-9 : w.e);
        w.truth = tr;
        firstSum += w.first;
        truthSum += Math.max(tr, w.first);
        latSum += w.fireTp - w.e;
      });
      wins.forEach((w) => {
        if (w.truth == null) w.truth = truthCount(w.key, w.s, p.type === 'session' ? w.e - GAP + 1e-9 : w.e);
      });
      const comp = truthSum ? firstSum / truthSum : 1;
      setStat('#dm1-s-now', now.toFixed(1) + ' s');
      setStat('#dm1-s-comp', fired.length ? sim.pct(comp) : '–', !fired.length ? '' : comp > 0.99 ? 'good' : comp > 0.9 ? 'warn' : 'bad');
      const lat = fired.length ? latSum / fired.length : 0;
      setStat('#dm1-s-lat', fired.length ? lat.toFixed(1) + ' s' : '–', !fired.length ? '' : lat < 5 ? 'good' : lat < 15 ? 'warn' : 'bad');
      setStat('#dm1-s-upd', String(st.updates), st.updates ? 'warn' : '');
      setStat('#dm1-s-drop', String(st.drops), st.drops ? 'bad' : 'good');
      const open = wins.filter((w) => !w.fired || st.wm < w.e + p.allow).length;
      setStat('#dm1-s-open', String(open));

      // table (most recent 10 windows)
      const rows = wins
        .slice(-10)
        .map((w) => {
          const status = !w.fired ? '<span class="muted">open</span>' : w.first >= w.truth && !w.upd ? '<span class="dm-ok">complete</span>' : w.count >= w.truth ? '<span class="dm-late">fixed by updates</span>' : '<span class="dm-bad">incomplete</span>';
          return `<tr><td>${w.key ? w.key + ' ' : ''}[${w.s.toFixed(1)}, ${w.e.toFixed(1)})</td><td>${w.fired ? w.fireTp.toFixed(1) + ' s' : '—'}</td><td>${w.fired ? w.first : '—'}</td><td>${w.count}</td><td>${w.truth}</td><td>${w.upd}</td><td>${status}</td></tr>`;
        })
        .join('');
      $('#dm1-wins').innerHTML = `<table><tr><th>window (event time)</th><th>fired at (proc.)</th><th>first count</th><th>current</th><th>true</th><th>updates</th><th>status</th></tr>${rows}</table>`;

      const pc = sim.prepCanvas($('#dm1-cv'));
      if (!pc) return;
      const { ctx: g, w: W, h: H } = pc;
      const lanes = p.type === 'session' ? 3 : p.type === 'slide' ? 2 : 1;
      const top = 8 + lanes * 16 + 6;
      const pad = { l: 44, r: 10, b: 24 };
      const X = (te) => pad.l + (te / (TE_MAX + 10)) * (W - pad.l - pad.r);
      const Y = (tp) => H - pad.b - (tp / TP_MAX) * (H - pad.b - top);
      g.font = '11px ui-monospace, monospace';
      g.strokeStyle = '#1e293b';
      g.fillStyle = '#64748b';
      for (let v = 0; v <= TP_MAX; v += 25) {
        g.beginPath();
        g.moveTo(pad.l, Y(v));
        g.lineTo(W - pad.r, Y(v));
        g.stroke();
        g.fillText(v + 's', 4, Y(v) + 4);
      }
      for (let v = 0; v <= TE_MAX; v += 20) g.fillText(v + 's', X(v) - 8, H - 8);
      g.fillText('event time →', W - 100, H - 8);
      g.fillText('proc. time ↑', pad.l + 4, top + 10);
      // diagonal
      g.setLineDash([4, 4]);
      g.strokeStyle = '#334155';
      g.beginPath();
      g.moveTo(X(0), Y(0));
      g.lineTo(X(TE_MAX + 10), Y(TE_MAX + 10));
      g.stroke();
      g.setLineDash([]);
      // window lanes
      wins.forEach((w) => {
        const lane = p.type === 'session' ? KEYS.indexOf(w.key) : p.type === 'slide' ? ((Math.round(w.s / (p.size / 2)) % 2) + 2) % 2 : 0;
        const y = 8 + lane * 16;
        const col = !w.fired ? '#334155' : w.upd ? '#f97316' : w.first >= w.truth ? '#22c55e' : '#ef4444';
        g.fillStyle = col;
        g.globalAlpha = 0.75;
        g.fillRect(X(Math.max(0, w.s)) + 1, y, Math.max(2, X(w.e) - X(Math.max(0, w.s)) - 2), 13);
        g.globalAlpha = 1;
        g.fillStyle = '#0b1222';
        if (X(w.e) - X(w.s) > 22) g.fillText(String(w.count), X(Math.max(0, w.s)) + 4, y + 10);
        if (w.fired) {
          g.fillStyle = col;
          g.beginPath();
          const fx = X(w.e),
            fy = Y(w.fireTp);
          g.moveTo(fx, fy - 5);
          g.lineTo(fx + 5, fy);
          g.lineTo(fx, fy + 5);
          g.lineTo(fx - 5, fy);
          g.closePath();
          g.fill();
        }
        if (p.type === 'tumble') {
          g.strokeStyle = '#1e293b';
          g.beginPath();
          g.moveTo(X(w.e), top);
          g.lineTo(X(w.e), H - pad.b);
          g.stroke();
        }
      });
      // events
      events.forEach((e) => {
        if (e.tp > now) return;
        const x = X(e.te),
          y = Y(e.tp);
        if (e.status === 'drop') {
          g.strokeStyle = '#ef4444';
          g.lineWidth = 2;
          g.beginPath();
          g.moveTo(x - 4, y - 4);
          g.lineTo(x + 4, y + 4);
          g.moveTo(x + 4, y - 4);
          g.lineTo(x - 4, y + 4);
          g.stroke();
          g.lineWidth = 1;
          return;
        }
        g.fillStyle = KCOL[e.ki];
        g.beginPath();
        g.arc(x, y, 3, 0, Math.PI * 2);
        g.fill();
        if (e.status === 'late') {
          g.strokeStyle = '#f97316';
          g.beginPath();
          g.arc(x, y, 6, 0, Math.PI * 2);
          g.stroke();
        }
      });
      // watermark
      g.strokeStyle = '#a78bfa';
      g.lineWidth = 2;
      g.beginPath();
      let started = false;
      st.wmHist.forEach(([t, wm]) => {
        if (wm === -Infinity) return;
        const x = X(Math.max(0, wm)),
          y = Y(t);
        if (!started) {
          g.moveTo(x, y);
          started = true;
        } else g.lineTo(x, y);
      });
      g.stroke();
      g.lineWidth = 1;
      // now line
      g.strokeStyle = '#e2e8f0';
      g.globalAlpha = 0.5;
      g.beginPath();
      g.moveTo(pad.l, Y(now));
      g.lineTo(W - pad.r, Y(now));
      g.stroke();
      g.globalAlpha = 1;
      g.fillStyle = '#cbd5e1';
      g.fillText('now · watermark ' + (st.wm === -Infinity ? '—' : st.wm.toFixed(1) + ' s'), W - 220, Y(now) - 4);
    }

    const labels = {
      '#dm1-size': ['#dm1-size-v', (v) => v + ' s'],
      '#dm1-ooo': ['#dm1-ooo-v', (v) => v + '%'],
      '#dm1-delay': ['#dm1-delay-v', (v) => v + ' s'],
      '#dm1-lag': ['#dm1-lag-v', (v) => v + ' s'],
      '#dm1-allow': ['#dm1-allow-v', (v) => v + ' s'],
      '#dm1-speed': ['#dm1-speed-v', (v) => v + '×'],
    };
    Object.keys(labels).forEach((k) =>
      $(k).addEventListener('input', () => {
        $(labels[k][0]).textContent = labels[k][1]($(k).value);
        if (k === '#dm1-speed') p.speed = Number($(k).value);
        else rebuild();
      })
    );
    ['#dm1-type', '#dm1-burst', '#dm1-idle'].forEach((k) => $(k).addEventListener('change', rebuild));
    $('#dm1-play').addEventListener('click', () => {
      now = 0;
      paused = false;
      $('#dm1-pause').textContent = '⏸ Pause';
      log.clear();
      rebuild();
    });
    $('#dm1-pause').addEventListener('click', () => {
      paused = !paused;
      $('#dm1-pause').textContent = paused ? '▶ Resume' : '⏸ Pause';
    });
    ctx.interval(() => {
      if (paused || now >= TP_MAX) return;
      now = Math.min(TP_MAX, now + 0.25 * p.speed);
      advance(now);
      draw();
      if (now >= TP_MAX) log.log('Replay finished. Change a slider to recompute the whole run instantly, or press ▶ Replay.', 'info');
    }, 50);
    readParams();
    now = 30;
    rebuild();
    log.log('Events from 3 drivers (A/B/C). Watermark = max event time seen − lag. Windows fire when the watermark passes their end.', 'info');
  }

  /* ------------------------------------------------------------------ */
  function lab2(root, ctx) {
    const $ = (s) => root.querySelector(s);
    const rand = sim.rng(2024);
    const gauss = () => {
      let u = 0,
        v = 0;
      while (!u) u = rand();
      while (!v) v = rand();
      return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
    };
    const log = sim.logger($('#fr-log'), { max: 60 });
    const SIG = [
      { id: 'graph', ms: 8, label: 'graph', col: '#a78bfa' },
      { id: 'vel', ms: 3, label: 'velocity', col: '#3b82f6' },
      { id: 'gps', ms: 2, label: 'gps', col: '#14b8a6' },
      { id: 'promo', ms: 1, label: 'promo', col: '#eab308' },
      { id: 'bin', ms: 35, label: 'BIN (external)', col: '#f97316' },
    ];
    const ML_MS = 12,
      BASE_MS = 5;
    const PER_TICK = 24; // events per sim-second
    const attacks = { ring: false, gps: false, promo: false, card: false };
    const devAcc = new Map(); // device -> Map(account -> tick)
    const devCard = new Map(); // device -> Map(card -> tick)
    const recent = []; // last 2000 scored events
    const hist = { prec: [], rec: [] };
    let tick = 0,
      paused = false,
      promoSeq = 0;

    function seen(map, dev, k) {
      let m = map.get(dev);
      if (!m) map.set(dev, (m = new Map()));
      m.set(k, tick);
      let n = 0;
      m.forEach((t, key) => {
        if (tick - t > 900) m.delete(key);
        else n++;
      });
      return n;
    }
    function legit() {
      const acc = Math.floor(rand() * 4000);
      const family = acc % 25 === 0 || acc % 25 === 1 ? 'fam' + Math.floor(acc / 25) : null; // ~8% share a family device
      const dev = family || 'd' + acc;
      const isDriverPing = rand() < 0.3;
      const newUser = rand() < 0.04;
      return {
        acc: 'a' + acc,
        dev,
        card: 'c' + acc + (rand() < 0.03 ? 'b' : ''),
        age: newUser ? rand() * 0.9 : 30 + rand() * 900,
        promo: newUser ? rand() < 0.7 : rand() < 0.05,
        bin: rand() < 0.03, // travellers
        speed: isDriverPing ? (rand() < 0.006 ? 250 + rand() * 600 : 10 + rand() * 80) : 0,
        mock: false,
        label: null,
        value: 25,
      };
    }
    function fraud(kind) {
      if (kind === 'ring') {
        const a = Math.floor(rand() * 1000);
        return { acc: 'ring' + a, dev: 'ringdev' + (a % 12), card: 'rc' + (a % 40), age: 2 + rand() * 40, promo: rand() < 0.3, bin: rand() < 0.2, speed: 0, mock: false, label: 'ring', value: 30 };
      }
      if (kind === 'gps') {
        const d = Math.floor(rand() * 60);
        return { acc: 'gpsdrv' + d, dev: 'gpsdev' + d, card: 'gc' + d, age: 60 + rand() * 300, promo: false, bin: false, speed: rand() < 0.75 ? 220 + rand() * 1800 : 40 + rand() * 60, mock: rand() < 0.5, label: 'gps', value: 12 };
      }
      if (kind === 'promo') {
        promoSeq++;
        const grp = Math.floor(promoSeq / 5);
        return { acc: 'promo' + promoSeq, dev: 'pdev' + grp, card: 'pc' + grp, age: rand() * 0.5, promo: true, bin: false, speed: 0, mock: false, label: 'promo', value: 15 };
      }
      const d = Math.floor(rand() * 30);
      return { acc: 'cf' + Math.floor(rand() * 200), dev: 'cdev' + d, card: 'stolen' + Math.floor(rand() * 5000), age: rand() < 0.5 ? rand() * 3 : 20 + rand() * 200, promo: false, bin: rand() < 0.7, speed: 0, mock: false, label: 'card', value: 60 };
    }
    const on = (id) => $('#fr-r-' + id).checked;
    function latencyModel() {
      const fetch = SIG.filter((s) => on(s.id)).map((s) => s.ms);
      const par = $('#fr-par').checked;
      const f = fetch.length ? (par ? Math.max(...fetch) : fetch.reduce((a, b) => a + b, 0)) : 0;
      return { fetch: f, total: BASE_MS + f + (on('ml') ? ML_MS : 0), par, parts: fetch };
    }
    function score(e) {
      const comps = [];
      if (on('graph')) comps.push(e.comp >= 6 ? 0.55 : e.comp >= 3 ? 0.15 : 0);
      if (on('vel')) comps.push(e.cards >= 3 ? 0.45 : 0);
      if (on('gps')) comps.push(e.speed > 200 || e.mock ? 0.6 : 0);
      if (on('promo')) comps.push(e.age < 1 && e.promo ? 0.35 : 0);
      if (on('bin')) comps.push(e.bin ? 0.3 : 0);
      if (on('ml')) {
        const z = -3.2 + 1.6 * (e.comp >= 3) + 1.4 * (e.cards >= 3) + 2.2 * (e.speed > 200 || e.mock) + 1.1 * (e.age < 1) + 0.9 * e.bin + 0.6 * e.promo + gauss() * 0.9;
        comps.push(0.75 / (1 + Math.exp(-z)));
      }
      return 1 - comps.reduce((a, s) => a * (1 - s), 1);
    }
    function outcomeCost(r, th, act) {
      // returns [fraudLoss, fpCost]
      const flagged = !r.timeout && r.score >= th;
      if (r.label) {
        if (!flagged) return [r.value, 0];
        return act === 'block' ? [0, 0] : [r.value * 0.15, 0];
      }
      if (!flagged) return [0, 0];
      return act === 'block' ? [0, 20] : [0, 1.5];
    }
    function step() {
      tick++;
      const lm = latencyModel();
      const budget = Number($('#fr-budget').value);
      const n = PER_TICK;
      const batch = [];
      for (let i = 0; i < n; i++) batch.push(legit());
      if (attacks.ring) for (let i = 0; i < 8; i++) batch.push(fraud('ring'));
      if (attacks.gps) for (let i = 0; i < 4; i++) batch.push(fraud('gps'));
      if (attacks.promo) for (let i = 0; i < 6; i++) batch.push(fraud('promo'));
      if (attacks.card) for (let i = 0; i < 5; i++) batch.push(fraud('card'));
      batch.forEach((e) => {
        e.comp = seen(devAcc, e.dev, e.acc);
        e.cards = seen(devCard, e.dev, e.card);
        e.score = score(e);
        const jitter = Math.exp(gauss() * 0.2);
        const binTail = on('bin') && rand() < 0.05 ? 60 : 0; // external dependency tail
        e.lat = lm.total * jitter + binTail;
        e.timeout = e.lat > budget;
        e.tick = tick;
        recent.push(e);
      });
      while (recent.length > 2000) recent.shift();
    }
    function windowStats(arr, th, act) {
      let tp = 0,
        fp = 0,
        fn = 0,
        tn = 0,
        loss = 0,
        fpc = 0;
      arr.forEach((r) => {
        const flagged = !r.timeout && r.score >= th;
        if (r.label) flagged ? tp++ : fn++;
        else flagged ? fp++ : tn++;
        const [l, f] = outcomeCost(r, th, act);
        loss += l;
        fpc += f;
      });
      return { tp, fp, fn, tn, loss, fpc };
    }
    function setStat(id, text, tone) {
      const el = $(id);
      if (!el) return;
      el.querySelector('.stat-value').textContent = text;
      el.className = 'stat' + (tone ? ' stat-' + tone : '');
    }
    function render() {
      const th = Number($('#fr-th').value);
      const act = $('#fr-act').value;
      const last = recent.filter((r) => r.tick > tick - 60); // last sim-minute
      const ws = windowStats(last, th, act);
      const prec = ws.tp + ws.fp ? ws.tp / (ws.tp + ws.fp) : 1;
      const rec = ws.tp + ws.fn ? ws.tp / (ws.tp + ws.fn) : 1;
      const fpr = ws.fp + ws.tn ? ws.fp / (ws.fp + ws.tn) : 0;
      const anyFraud = ws.tp + ws.fn > 0;
      setStat('#fr-s-prec', ws.tp + ws.fp ? sim.pct(prec) : '–', ws.tp + ws.fp ? (prec > 0.8 ? 'good' : prec > 0.5 ? 'warn' : 'bad') : '');
      setStat('#fr-s-rec', anyFraud ? sim.pct(rec) : 'no fraud', anyFraud ? (rec > 0.85 ? 'good' : rec > 0.6 ? 'warn' : 'bad') : '');
      setStat('#fr-s-fpr', sim.pct(fpr, 2), fpr < 0.005 ? 'good' : fpr < 0.02 ? 'warn' : 'bad');
      setStat('#fr-s-loss', '$' + Math.round(ws.loss), ws.loss < 100 ? 'good' : ws.loss < 500 ? 'warn' : 'bad');
      setStat('#fr-s-fp', '$' + Math.round(ws.fpc), ws.fpc < 100 ? 'good' : ws.fpc < 500 ? 'warn' : 'bad');
      const lats = last.map((r) => r.lat).sort((a, b) => a - b);
      const p99 = lats.length ? lats[Math.floor(lats.length * 0.99)] : 0;
      const budget = Number($('#fr-budget').value);
      const tos = last.filter((r) => r.timeout).length;
      setStat('#fr-s-lat', p99.toFixed(0) + ' ms' + (tos ? ' (' + sim.pct(tos / last.length) + ' t/o)' : ''), p99 <= budget ? 'good' : 'bad');
      // budget bar
      const lm = latencyModel();
      const scale = Math.max(100, lm.total * 1.2, budget * 1.1);
      const segs = [`<div style="width:${(100 * BASE_MS) / scale}%;background:#64748b">base</div>`];
      if (lm.par) {
        if (lm.fetch) segs.push(`<div style="width:${(100 * lm.fetch) / scale}%;background:#3b82f6">parallel fetch ${lm.fetch} ms</div>`);
      } else SIG.filter((s) => on(s.id)).forEach((s) => segs.push(`<div style="width:${(100 * s.ms) / scale}%;background:${s.col}">${s.label}</div>`));
      if (on('ml')) segs.push(`<div style="width:${(100 * ML_MS) / scale}%;background:#ec4899">ML ${ML_MS}</div>`);
      segs.push(`<span class="fr-line" style="left:${(100 * budget) / scale}%"></span>`);
      $('#fr-bar').innerHTML = segs.join('');
      // history
      hist.prec.push(ws.tp + ws.fp ? prec * 100 : 100);
      hist.rec.push(anyFraud ? rec * 100 : 100);
      if (hist.prec.length > 150) {
        hist.prec.shift();
        hist.rec.shift();
      }
      sim.lineChart($('#fr-pr'), {
        series: [
          { name: 'precision', color: '#22c55e', data: hist.prec },
          { name: 'recall', color: '#f97316', data: hist.rec },
        ],
        yMax: 100,
        fmtY: (v) => v.toFixed(0) + '%',
      });
      // cost vs threshold over recent events, scaled to $/min
      const ths = [];
      for (let t = 0.05; t < 0.96; t += 0.05) ths.push(Math.round(t * 100) / 100);
      const mins = Math.max(1, Math.min(recent.length ? tick - recent[0].tick + 1 : 1, 2000) / 60);
      const costs = ths.map((t) => {
        const s = windowStats(recent, t, act);
        return (s.loss + s.fpc) / mins;
      });
      sim.barChart($('#fr-cost'), {
        labels: ths.map((t, i) => (i % 3 === 0 ? t.toFixed(2) : '')),
        values: costs,
        colors: ths.map((t) => (Math.abs(t - th) < 0.001 ? '#e2e8f0' : '#a78bfa')),
        fmt: (v) => '$' + Math.round(v),
      });
      drawGraph();
    }
    function hash(s) {
      let h = 2166136261;
      for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
      return (h >>> 0) / 4294967296;
    }
    function drawGraph() {
      const pc = sim.prepCanvas($('#fr-graph'));
      if (!pc) return;
      const { ctx: g, w: W, h: H } = pc;
      const th = Number($('#fr-th').value);
      const sample = recent.slice(-500);
      const devs = new Map();
      sample.forEach((e) => {
        let d = devs.get(e.dev);
        if (!d) devs.set(e.dev, (d = { accs: new Map(), fraud: !!e.label }));
        d.accs.set(e.acc, e);
      });
      devs.forEach((d, id) => {
        const big = d.accs.size >= 3;
        const x = 20 + hash(id) * (W - 40),
          y = 20 + hash(id + '#') * (H - 40);
        const R = big ? 10 + Math.min(40, d.accs.size * 1.2) : 7;
        let i = 0;
        d.accs.forEach((e) => {
          const a = (i++ / d.accs.size) * Math.PI * 2 + hash(id) * 6;
          const ax = x + Math.cos(a) * R,
            ay = y + Math.sin(a) * R;
          g.strokeStyle = 'rgba(148,163,184,0.25)';
          g.beginPath();
          g.moveTo(x, y);
          g.lineTo(ax, ay);
          g.stroke();
          const flagged = !e.timeout && e.score >= th;
          g.fillStyle = flagged ? '#ef4444' : '#3b82f6';
          g.beginPath();
          g.arc(ax, ay, 2.2, 0, Math.PI * 2);
          g.fill();
          if (e.label) {
            g.strokeStyle = '#eab308';
            g.beginPath();
            g.arc(ax, ay, 4, 0, Math.PI * 2);
            g.stroke();
          }
        });
        g.fillStyle = d.fraud ? '#f97316' : '#64748b';
        g.fillRect(x - 3, y - 3, 6, 6);
        if (big) {
          g.fillStyle = '#cbd5e1';
          g.font = '10px ui-monospace, monospace';
          g.fillText(d.accs.size + ' accts', x + 6, y - 6);
        }
      });
    }

    const atk = (k, msg) => () => {
      attacks[k] = true;
      log.log(msg, 'warn');
    };
    $('#fr-ring').addEventListener('click', atk('ring', '🕸 Fraud ring: 1,000 accounts cycling through 12 devices and 40 cards (fake trips / incentive farming).'));
    $('#fr-gps').addEventListener('click', atk('gps', '🛰 60 drivers using a fake-GPS app: teleports &gt;200 km/h between pings, mock-location flag on half of them.'));
    $('#fr-promo').addEventListener('click', atk('promo', '🎟 Promo wave: brand-new accounts, 5 per device, all redeeming the new-user promo.'));
    $('#fr-card').addEventListener('click', atk('card', '💳 Stolen cards: 30 devices testing thousands of card numbers; most BINs from another country.'));
    $('#fr-stop').addEventListener('click', () => {
      Object.keys(attacks).forEach((k) => (attacks[k] = false));
      log.log('Attacks stopped (graph memory keeps the ring visible for a while — like real device reputation).', 'ok');
    });
    $('#fr-pause').addEventListener('click', () => {
      paused = !paused;
      $('#fr-pause').textContent = paused ? '▶ Resume' : '⏸ Pause';
    });
    $('#fr-th').addEventListener('input', () => {
      $('#fr-th-v').textContent = Number($('#fr-th').value).toFixed(2);
      render();
    });
    $('#fr-budget').addEventListener('input', () => {
      $('#fr-budget-v').textContent = $('#fr-budget').value + ' ms';
      render();
    });
    root.querySelectorAll('.fr-rules input, #fr-par, #fr-act').forEach((el) =>
      el.addEventListener('change', () => {
        const lm = latencyModel();
        log.log(`Signals: ${SIG.filter((s) => on(s.id)).map((s) => s.label).concat(on('ml') ? ['ML'] : []).join(', ') || 'none'} · ${lm.par ? 'parallel' : 'sequential'} fetch → ~${lm.total} ms median`, 'info');
        render();
      })
    );
    for (let i = 0; i < 40; i++) step();
    render();
    log.log('Baseline traffic is legit (with realistic noise: families sharing a phone, travellers, new users with promos, GPS glitches). Inject an attack.', 'info');
    ctx.interval(() => {
      if (paused) return;
      step();
      render();
    }, 250);
  }

  /* ------------------------------------------------------------------ */
  P.scenarios = `
  <h2>Things that break: Problem → Solution</h2>
  ${c.scenario({
    title: 'Training–serving skew degrades the ETA model',
    severity: 'high',
    context: `A new ETA model with a "segment speed, last 5 min" feature improved offline MAE by 8%. After rollout, production ETA error
    is <i>worse</i> than the old model in dense cities at rush hour, fine elsewhere.`,
    symptoms: [
      'Offline metrics great, online A/B shows regression concentrated where traffic changes fast',
      'Feature distribution online is shifted: speeds systematically higher than offline for the same hour',
      'No errors, no alerts — the model happily predicts on skewed inputs',
    ],
    rootCause: `Offline the feature was computed in batch over complete data. Online it came from a streaming job whose watermark lag +
    pipeline delay made values ~90 s stale and that dropped late pings — in fast-changing traffic, stale speeds are wrong exactly when it
    matters. Two implementations, two semantics.`,
    impact: 'Worse ETAs → worse matches and upfront fares; trust in ML regresses; rollback.',
    solutions: [
      {
        name: 'Log served features and train on them',
        how: 'Log the feature vector + model id at inference; build training sets from logs joined with actual arrival times. The model learns with realistic staleness.',
        pros: ['Eliminates skew by construction', 'Also captures defaults/missing values as served'],
        cons: ['Needs weeks of logs before a new feature can be trained on', 'Storage cost'],
        when: 'Any model whose features come from streaming.',
      },
      {
        name: 'Single feature definition + skew monitoring',
        how: 'Define the feature once (feature store) compiled to streaming and batch; continuously compare online served values with offline recomputation for a sample of keys (PSI / KS); alert on divergence.',
        pros: ['Catches regressions after any pipeline change'],
        cons: ['Streaming and batch can still differ in late-data handling — document it'],
        when: 'Platform-level default.',
      },
    ],
    takeaway: 'Evaluate models on the features production will actually serve, including their staleness and gaps.',
  })}
  ${c.scenario({
    title: 'Late events corrupt surge aggregates',
    severity: 'high',
    context: `A carrier outage in one city delays ~20% of app events by 30–90 s. The surge job uses a 5 s watermark lag and drops late
    events. When connectivity returns, a burst of old events arrives.`,
    symptoms: [
      'Demand per cell drops 20% during the outage (events missing) → surge too low → supply leaves the area',
      'Then a spike: if late events are (wrongly) assigned by processing time, demand jumps → surge overshoots',
      'Dropped-late-events metric (if you have one) jumps from 0.1% to 20%',
    ],
    rootCause: 'Watermark tuned for normal network conditions; processing-time semantics in one operator; no monitoring of lateness.',
    impact: 'Wrong prices in one city for ~15 minutes; supply/demand imbalance; complaints about surge "bugs".',
    solutions: [
      {
        name: 'Event-time everywhere + allowed lateness + lateness monitoring',
        how: 'All windows in event time; allowed lateness of ~60 s with idempotent upserts (re-fire updates the KV); alert when the late/dropped ratio exceeds 1% per city.',
        pros: ['Self-correcting within a minute'],
        cons: ['More state; downstream must accept updates'],
        when: 'Any control loop on mobile-originated events.',
      },
      {
        name: 'Data-quality guardrail on the output',
        how: 'If input volume for a city drops &gt; X% vs forecast (data, not demand, is missing), freeze the multiplier at its last value rather than computing from partial data.',
        pros: ['Prevents acting on obviously incomplete data'],
        cons: ['Needs a good "expected volume" model'],
        when: 'Pricing, incentives — anything money-affecting.',
      },
    ],
    takeaway: 'Missing data and low demand look identical to an aggregate. Measure completeness and act differently on it.',
  })}
  ${c.scenario({
    title: 'Feature store outage — matching must degrade gracefully',
    severity: 'critical',
    context: 'The online feature store cluster in one region loses a third of its nodes; p99 read latency goes from 5 ms to 400 ms.',
    symptoms: [
      'Matching and ETA latency spikes; dispatch p99 &gt; 3 s; ride-request timeouts',
      'Thread pools in the prediction service saturate waiting on the store',
    ],
    rootCause: 'Feature reads were a hard, synchronous dependency with a generous timeout and no fallback.',
    impact: 'An ML infrastructure issue becomes a ride-hailing outage.',
    solutions: [
      {
        name: 'Tight timeout + defaults + model fallback',
        how: 'Feature fetch timeout ~10 ms with hedged reads; on timeout, use documented defaults or a "lite" model trained without online features; if the model service fails, use the heuristic (routing ETA, pure-ETA ranking). Mark responses as degraded.',
        code: { lang: 'yaml', title: 'model serving fallback config (illustrative)', code: `
model: eta-residual-v41
features:
  timeout_ms: 10
  hedge_after_ms: 4
  on_missing: use_default         # per-feature defaults from the feature spec
fallbacks:
  - when: feature_coverage < 0.6
    use: eta-residual-lite-v12    # trained on request-time features only
  - when: model_error_or_timeout
    use: heuristic_routing_eta    # no ML correction
emit_metric: eta.degraded{reason}` },
        pros: ['Matching stays up with slightly worse quality'],
        cons: ['Two or three models to maintain and evaluate'],
        when: 'Every critical-path model.',
      },
      {
        name: 'Local caches for hot entities',
        how: 'Cache features of active drivers in-process with short TTL (drivers in a city ~ tens of thousands → fits in memory).',
        pros: ['Most reads never leave the process'],
        cons: ['Staleness; memory per instance'],
        when: 'Small hot key sets.',
      },
    ],
    takeaway: 'The ML stack must be a soft dependency: quality degrades, availability doesn\'t.',
  })}
  ${c.scenario({
    title: 'Fraud ring with 1,000 accounts sharing devices',
    severity: 'high',
    context: `An organised group creates 1,000 rider accounts and 30 driver accounts on ~12 rooted phones with spoofed device IDs, takes
    short fake trips between colluding riders and drivers to farm driver incentives and launder stolen cards.`,
    symptoms: [
      'Each account individually looks normal: modest trip counts, valid cards at first',
      'Chargebacks spike 45 days later; incentive spend per trip anomalous in a few zones',
    ],
    rootCause: 'Per-account features can\'t see coordinated behaviour; device IDs are spoofable; labels arrive too late.',
    impact: 'Direct loss (incentives, chargebacks + fees), card-network penalties if the chargeback ratio crosses thresholds.',
    solutions: [
      {
        name: 'Graph features + community detection',
        how: 'Build a graph of accounts ↔ devices ↔ cards ↔ phone numbers ↔ payout accounts ↔ trips. Compute component size, density, rider–driver repeat pairs, shared payout accounts; feed as features; run community detection offline and push "ring id" risk to the online store. Lab 2 shows the effect.',
        pros: ['Catches coordinated fraud invisible per-account', 'Robust to rotating individual identifiers'],
        cons: ['Shared devices for families / fleets create false positives — need allow-lists and thresholds', 'Graph computation is batch; fresh rings need streaming counters'],
        when: 'Any marketplace with incentives or payouts.',
      },
      {
        name: 'Friction instead of blocking + delayed payouts',
        how: 'Risky drivers: hold incentive payout until trips are verified; risky riders: step-up verification. Fraud economics break if cash-out is slow.',
        pros: ['Low cost to legit users'],
        cons: ['Driver experience friction'],
        when: 'Medium-confidence detections.',
      },
    ],
    takeaway: 'Fraudsters are coordinated; your features must be too. Attack the economics (payout delays) as well as the detection.',
  })}
  ${c.scenario({
    title: 'Backfill job overloads production Kafka',
    severity: 'high',
    context: 'A team replays 30 days of trip events from the lake into a production topic to backfill a new feature, at full speed.',
    symptoms: [
      'Broker disk and network saturated; produce latency for location and trip topics jumps from 5 ms to 2 s',
      'Consumer lag grows on real-time jobs (surge, fraud) — they now compute on minutes-old data',
      'Page cache evicted: consumers of recent data now read from disk',
    ],
    rootCause: 'Batch and real-time traffic share the same cluster with no quotas; backfill wrote to the live topic instead of a separate one.',
    impact: 'Real-time pricing and fraud degraded for the whole region during the backfill.',
    solutions: [
      {
        name: 'Isolation + quotas',
        how: 'Kafka client quotas (produce/fetch bytes/s per principal), separate backfill topics or a dedicated cluster; backfills read directly from the lake (Hudi incremental/snapshot) rather than through Kafka.',
        code: { lang: 'bash', title: 'Kafka per-principal quota', code: `
kafka-configs.sh --bootstrap-server $BROKERS --alter \\
  --add-config 'producer_byte_rate=20971520,consumer_byte_rate=41943040' \\
  --entity-type users --entity-name backfill-jobs` },
        pros: ['Protects real-time SLOs'],
        cons: ['Backfills take longer'],
        when: 'Always for batch principals on shared clusters.',
      },
      {
        name: 'Kappa-style replay done right',
        how: 'If streaming code must reprocess history, run a second job instance reading from the lake/tiered storage into a new output table, then switch readers.',
        pros: ['One codebase for batch + stream'],
        cons: ['Needs replayable sources and idempotent sinks'],
        when: 'Recomputing streaming features.',
      },
    ],
    takeaway: 'Real-time and batch workloads need isolation by default — quotas, separate topics/clusters, and lake-first backfills.',
  })}
  `;

  /* ------------------------------------------------------------------ */
  P.hard = `
  <h2>Staff-level hard questions</h2>
  <p>Answer out loud first, then compare with the model answer. The interviewer is looking for numbers, failure modes and the trade-off you chose.</p>
  ${c.details('1. "Exactly-once" end to end — from a driver app event to a surge multiplier. Is it achievable? Where does it break?', `
    <p>Exactly-once <b>effects</b> are achievable inside the pipeline, not across the whole system:</p>
    <ul>
      <li><b>Phone → edge:</b> at-least-once (the app retries). Give each event a client-generated id; dedupe at ingestion within a bounded window (e.g. a keyed state with 10 min TTL).</li>
      <li><b>Kafka:</b> idempotent producer (no dupes from producer retries within a session); transactions if the producer reads-processes-writes.</li>
      <li><b>Flink:</b> checkpointed state + source offsets in the same snapshot → state is exactly-once on recovery.</li>
      <li><b>Sink:</b> either a two-phase-commit sink (Kafka transactions, committed on checkpoint completion — adds latency = checkpoint interval) or, more commonly, an <b>idempotent upsert</b> keyed by (cell, window_start) so replays overwrite identical values.</li>
    </ul>
    <p>Where it breaks: side effects outside the sink (sending a push notification from inside an operator), non-deterministic operators (processing-time windows, random sampling) — a replay produces a different value. For surge, idempotent upserts are enough: the multiplier is a <i>value</i>, not an increment. For money (payouts), exactly-once must be in the ledger via idempotency keys, never assumed from the stream.</p>`)}
  ${c.details('2. How would you size the Kafka cluster for location pings in one region? Walk through it.', `
    <p>Assume (estimate) 1.5 M online drivers globally at peak, 40% in this region → 600 k; 1 ping / 4 s → 150 k msg/s; ~200 B per message after
    compression-friendly encoding (protobuf) → 30 MB/s produce. Replication factor 3 → 90 MB/s disk writes cluster-wide, plus ~3–5 consumer
    groups (matching index, ETA features, surge, lake ingestion, fraud) → 150 MB/s fetch. Retention 24 h hot → 30 MB/s × 86 400 ≈ 2.6 TB × 3 =
    ~7.8 TB. Partition count: target ≤ ~5 MB/s per partition and enough parallelism for the largest consumer (say 128 Flink subtasks) → 128–256
    partitions, keyed by city or H3 res-4/5 cell so a consumer gets geographic locality. That's a modest cluster (~6–9 brokers with headroom for
    2× peak and one broker failure). The interesting part is not throughput, it is <b>hot partitions</b> (one mega-city key) — use city+cell
    keys — and <b>isolation</b> from batch replays (quotas, separate cluster).</p>`)}
  ${c.details('3. Your surge job is a 1-minute tumbling window per H3 cell. Product wants it "more real-time". What do you change and what does it cost?', `
    <ul>
      <li><b>Sliding/hopping windows</b> (1 min window, 10 s hop): updates every 10 s with the same smoothing; state ×6 per key (each event in 6 windows) — or use pane-based aggregation to share partial sums.</li>
      <li><b>Lower watermark lag</b>: results sooner but more late events → enable allowed lateness with upserts; downstream must accept revisions. Lab 1 shows the curve.</li>
      <li><b>Early firings</b> (triggers every 5 s with partial results), then final at watermark.</li>
    </ul>
    <p>But "more real-time" isn't automatically better: prices that flicker every few seconds hurt trust and invite gaming (drivers chasing surge). The real
    target is <i>reaction time to a genuine demand shift</i> with damping. I'd propose 10–20 s hops, smoothing (EWMA / hysteresis), and measuring
    the control loop (time from demand spike to supply response), not pipeline latency alone.</p>`)}
  ${c.details('4. The online feature store must serve p99 &lt; 10 ms at 1 M reads/s. Design it.', `
    <ul>
      <li><b>Data model:</b> entity-keyed rows (driver_id, h3 cell, rider_id) with a feature-group per row; batch features loaded in bulk (daily), streaming features upserted continuously; each value carries a timestamp.</li>
      <li><b>Store:</b> a replicated in-memory/SSD KV (Redis cluster, Cassandra with row cache, or a custom KV); reads by multi-get on a few keys per request — one round trip.</li>
      <li><b>Latency:</b> co-locate in the same zone, hedge after p95, client-side timeouts ~10 ms with defaults; in-process cache for hot keys (active drivers).</li>
      <li><b>Capacity:</b> 1 M reads/s × ~1 KB → 1 GB/s; spread over ~30–50 nodes with RF 3; separate write path from read path so bulk loads don't hurt p99 (rate-limit bulk loads, or double-buffer tables and swap).</li>
      <li><b>Correctness:</b> point-in-time joins offline use the same timestamps; log served features.</li>
    </ul>`)}
  ${c.details('5. A model in the critical path (ETA) — what is your rollout and safety plan?', `
    <ol>
      <li><b>Offline:</b> evaluate on log-replayed features by segment (city, hour, trip length); guard metrics (bias by city: never systematically underestimate).</li>
      <li><b>Shadow:</b> run alongside production on 100% traffic, compare predictions and latency; no user impact.</li>
      <li><b>A/B via the experimentation platform:</b> randomise by rider or by city-time switchback (marketplace interference: a better ETA changes matching which changes supply for the control group). Primary metrics: ETA error, cancellations, conversions; guardrails: latency, fare accuracy.</li>
      <li><b>Progressive rollout</b> per city with automatic rollback on guardrail breach; keep the previous model hot for instant fallback.</li>
      <li><b>Monitoring:</b> feature drift, prediction drift, actual-vs-predicted error by segment with ~1 hour delay (labels arrive at trip end).</li>
    </ol>`)}
  ${c.details('6. Your fraud model has 95% precision and 60% recall. The business asks for 90% recall. What do you say?', `
    <p>First translate into money: at our volume, each 1% recall is ~X fraud dollars; each 1% drop in precision is Y legit users blocked × their lifetime
    value + support cost. Moving the threshold along the PR curve gives recall at the cost of precision — Lab 2 lets you see the curve flatten.
    Better options than moving the threshold:</p>
    <ul>
      <li><b>Graduated actions</b>: high score → block; medium → friction (3-DS, ID check, payout hold); low → allow. Friction has a much lower false-positive cost than blocking, so you can act on lower scores.</li>
      <li><b>New signals</b>: graph features, device integrity attestation — they shift the whole curve, not just the operating point.</li>
      <li><b>Post-hoc controls</b>: delayed payouts, chargeback recovery.</li>
    </ul>
    <p>And note recall is measured on <i>known</i> fraud; labels lag 30–90 days (chargebacks), so recall numbers for recent weeks are inflated.</p>`)}
  ${c.details('7. GDPR deletion request: how do you delete a rider from a petabyte lake, Kafka, feature stores, and trained models?', `
    <ul>
      <li><b>Kafka:</b> short retention for raw PII topics (days); compacted topics: write a tombstone.</li>
      <li><b>Lake:</b> table formats with record-level deletes (Hudi/Iceberg/Delta) — issue deletes keyed by user id, then compaction/cleaning removes old file versions; schedule this within the legal SLA (e.g. 30 days). Alternatively crypto-shredding: encrypt PII columns with a per-user key and delete the key.</li>
      <li><b>Derived data:</b> lineage tells you which tables derive from the user's data; aggregates without the user's identity can usually stay.</li>
      <li><b>Feature stores:</b> delete by entity key.</li>
      <li><b>Models:</b> models generally aren't "personal data" if they don't memorise individuals, but policy may require retraining periodically on data that excludes deleted users — another reason for regular retraining.</li>
    </ul>`)}
  ${c.details('8. How do you stop GPS spoofing without punishing drivers in urban canyons?', `
    <p>Raw GPS jumps happen legitimately (tunnels, urban canyons, multipath). Signals that separate spoofing from noise: physically impossible
    speed <i>sustained</i> (not single jumps), perfectly smooth or perfectly repetitive tracks, mock-location / rooted-device flags and app integrity
    attestation, inconsistency with other sensors (accelerometer says stationary while GPS moves), inconsistency with cell tower / Wi-Fi location,
    and map-matching that fails (track off any road). Combine into a score; act by <b>recomputing the fare from the map-matched route</b> rather than
    blocking the driver; escalate only for repeated, high-confidence patterns. Precision matters more than recall here: false accusations
    hurt driver trust badly.</p>`)}
  `;

  /* ------------------------------------------------------------------ */
  P.related = `
  <h2>Where this connects</h2>
  <ul>
    <li><a href="#/surge-pricing">Surge pricing</a> — the biggest consumer of streaming aggregates (windows, watermarks, smoothing).</li>
    <li><a href="#/eta-routing-maps">ETA, routing &amp; maps</a> — the ML ETA residual model and its features.</li>
    <li><a href="#/matching-dispatch">Matching &amp; dispatch</a> — ML ranking in the critical path and its fallbacks.</li>
    <li><a href="#/payments-ledger">Payments &amp; ledger</a> — fraud decisions before authorisation; chargebacks as labels.</li>
    <li><a href="#/reliability-observability">Reliability &amp; observability</a> — degrading gracefully when ML dependencies fail.</li>
    <li><a href="#/uber-architecture-evolution">Uber's architecture evolution</a> — where Kafka, Hudi and Michelangelo came from.</li>
  </ul>`;

  /* ------------------------------------------------------------------ */
  P.quiz = `
  <h2>Quiz</h2>
  ${c.quiz([
    {
      q: 'A 1-minute tumbling window uses event time with a 10 s watermark lag. When does the window [12:00:00, 12:01:00) first emit a result?',
      options: ['At 12:01:00 processing time', 'When the watermark passes 12:01:00, i.e. roughly when events with timestamp ≥ 12:01:10 have been seen', 'When the first event after 12:01:00 arrives', 'Every 10 seconds'],
      answer: 1,
      explain: 'Watermark = max event time seen − lag. The window fires when the watermark crosses its end, i.e. after an event stamped ≈12:01:10 arrives.',
    },
    {
      q: 'Which is the most robust way to prevent training–serving skew for streaming features?',
      options: ['Use the same programming language in both pipelines', 'Log the features actually served at inference time and train on those logs', 'Retrain the model more often', 'Increase the feature store TTL'],
      answer: 1,
      explain: 'Training on logged served features guarantees training sees exactly what serving sees, including staleness and defaults.',
    },
    {
      q: 'Why did Uber build Apache Hudi?',
      options: ['To replace Kafka', 'To get record-level upserts/deletes and incremental pulls on the data lake, instead of rewriting whole partitions', 'To serve online features', 'To run Flink SQL'],
      answer: 1,
      explain: 'Hudi (Hadoop Upserts Deletes and Incrementals) made the lake mutable at record level with incremental consumption, cutting freshness from ~24 h towards minutes.',
    },
    {
      q: 'The fraud scoring call during ride request has a 50 ms budget and the model service times out. Best default?',
      options: ['Block the request', 'Retry until it succeeds', 'Fall back to fast rules + cached account risk; allow with possible post-trip controls (pre-auth, payout hold)', 'Skip payment'],
      answer: 2,
      explain: 'Fraud is not worth an outage. Fail open with mitigations (rules, cached risk, pre-auth), and log for later review.',
    },
    {
      q: 'Your surge job sees demand in a city fall 20% during a carrier network outage. What is the most likely issue?',
      options: ['Real demand fell', 'Events are delayed beyond the watermark and dropped — missing data looks like low demand', 'The model is overfitting', 'Kafka lost messages'],
      answer: 1,
      explain: 'Late events dropped by the watermark reduce counts. Monitor completeness/lateness and freeze outputs when input volume is anomalously low.',
    },
    {
      q: 'Which statement about Michelangelo (Uber\'s ML platform, as described publicly) is accurate?',
      options: ['It is only a training cluster', 'It covers the workflow end to end: data management/feature store, training, evaluation, deployment, prediction serving and monitoring', 'It is an open-source deep learning library', 'It replaced Kafka'],
      answer: 1,
      explain: 'The 2017 blog described Michelangelo as an end-to-end platform including a shared feature store (offline + online) and online/offline serving.',
    },
    {
      q: 'A ring of 1,000 accounts each look normal individually. Which feature family helps most?',
      options: ['Per-account trip count', 'Graph features: shared devices, cards, payout accounts, repeated rider–driver pairs, component size', 'Time of day', 'App version'],
      answer: 1,
      explain: 'Coordinated fraud is visible in the connections, not the nodes. Lab 2 shows recall jumping when graph features are enabled.',
    },
    {
      q: 'A backfill replaying 30 days into a production Kafka topic made real-time jobs lag. Best prevention?',
      options: ['Bigger brokers', 'Per-principal quotas, separate backfill topics/cluster, and backfills reading from the lake', 'Shorter retention', 'Disable replication during backfills'],
      answer: 1,
      explain: 'Isolation (quotas, separate resources) and lake-first backfills protect real-time SLOs.',
    },
  ])}`;

  P.takeaways = `
  <h2>Takeaways</h2>
  ${c.takeaways([
    'Every service emits events to Kafka; the log is the integration point for streaming, the lake, ML and fraud. Schemas and data contracts are what keep it usable.',
    'Event time + watermarks + allowed lateness + idempotent upserts give correct real-time aggregates; the watermark lag is a correctness-vs-latency dial.',
    'Missing data looks like low demand — monitor completeness and lateness, and freeze money-affecting outputs on incomplete inputs.',
    'The lake must be mutable (Hudi-style upserts/deletes, incremental pulls) for freshness, CDC and GDPR deletes.',
    'Feature store = one definition, two stores (offline for point-in-time training, online for single-digit-ms serving). Log served features to kill training–serving skew.',
    'ML in the critical path needs tight timeouts, defaults, lite models and heuristic fallbacks; ML infra must be a soft dependency.',
    'Roll out models via shadow → experiment (switchbacks for marketplace effects) → per-city progressive rollout with auto-rollback.',
    'Fraud = cost-sensitive classification with delayed labels: graduated actions, graph features for rings, attack the cash-out path, budget latency at request time.',
    'Isolate batch from real-time (quotas, clusters); treat PII with minimisation, access control, retention and record-level deletion.',
  ])}`;

  /* ------------------------------------------------------------------ */
  CA.register({
    id: 'data-ml-platform',
    section: 'global',
    order: 180,
    title: 'Data Platform, ML & Fraud',
    level: 'Expert',
    minutes: 75,
    labs: 2,
    tags: ['kafka', 'flink', 'watermarks', 'hudi', 'feature store', 'michelangelo', 'fraud', 'experimentation'],
    summary: 'Kafka event backbone, Flink windows & watermarks, Hudi lakehouse, Michelangelo-style feature store, models in the critical path with fallbacks, and real-time fraud scoring.',
    render(root, ctx) {
      root.innerHTML = [
        P.style, P.why, P.dialogue, P.kafka, P.contracts, P.streaming, P.lab1, P.lake, P.ml, P.skew,
        P.critical, P.fraud, P.lab2, P.privacy, P.scenarios, P.hard, P.related, P.quiz, P.takeaways,
      ].join('\n');
      lab1(root, ctx);
      lab2(root, ctx);
    },
  });
})();
