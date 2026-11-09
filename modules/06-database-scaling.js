/* Module 06 — Database Scaling: Replicas, Sharding & Uber-style Storage */
(function () {
  const { c, sim } = CA;
  const S = {};

  /* ------------------------------------------------------------------ */
  /* Styles                                                              */
  /* ------------------------------------------------------------------ */
  S.style = () => `<style>
    .m-database-scaling .ds-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 6px 14px; margin: 8px 0; }
    .m-database-scaling .ds-grid label { font-size: 13px; display: flex; gap: 6px; align-items: center; }
    .m-database-scaling canvas.ds-bars { width: 100%; height: 300px; display: block; background: var(--bg2); border: 1px solid var(--border); border-radius: 8px; }
    .m-database-scaling canvas.ds-anim { width: 100%; height: 300px; display: block; background: var(--bg2); border: 1px solid var(--border); border-radius: 8px; }
    .m-database-scaling canvas.ds-chart { width: 100%; height: 190px; display: block; background: var(--bg2); border: 1px solid var(--border); border-radius: 8px; margin-top: 8px; }
    .m-database-scaling .ds-fan td, .m-database-scaling .ds-fan th { font-size: 12px; padding: 4px 8px; }
    .m-database-scaling .ds-fan td.f1 { color: var(--good); font-weight: 700; }
    .m-database-scaling .ds-fan td.fm { color: var(--warn); font-weight: 700; }
    .m-database-scaling .ds-fan td.fa { color: var(--bad); font-weight: 700; }
    .m-database-scaling .ds-phases { display: flex; gap: 4px; flex-wrap: wrap; margin: 8px 0; }
    .m-database-scaling .ds-phase { flex: 1; min-width: 110px; padding: 6px 8px; border-radius: 6px; border: 1px solid var(--border); background: var(--bg2); font-size: 12px; }
    .m-database-scaling .ds-phase.on { border-color: var(--accent); box-shadow: 0 0 0 1px var(--accent) inset; }
    .m-database-scaling .ds-phase.done { border-color: #166534; color: var(--good); }
    .m-database-scaling .ds-prog { height: 6px; background: var(--border); border-radius: 3px; overflow: hidden; margin-top: 4px; }
    .m-database-scaling .ds-prog > div { height: 100%; width: 0; background: var(--accent); transition: width .1s linear; }
    .m-database-scaling .ds-two { display: grid; grid-template-columns: 1.3fr 1fr; gap: 12px; }
    @media (max-width: 900px) { .m-database-scaling .ds-two { grid-template-columns: 1fr; } }
  </style>`;

  /* ------------------------------------------------------------------ */
  /* Intro + data classification                                         */
  /* ------------------------------------------------------------------ */
  S.intro = () => `
    <h2>Start with the data, not the database</h2>
    <p>The most common database-scaling mistake in an Uber interview is picking a database first ("I'd use Cassandra because it scales") and then forcing every
    kind of data into it. Uber's data is not one workload. A driver's GPS position is worthless 10 seconds later; a ledger entry must be correct for seven years.
    A trip is a small state machine that the rider, the driver, dispatch and payments all race to update; trip <i>history</i> is an append-only log read by one
    person scrolling back through their receipts. Each of these has a different <b>write rate</b>, <b>read pattern</b>, <b>consistency requirement</b> and
    <b>retention</b> — and those four numbers choose the storage, the sharding key, and the replication mode.</p>
    ${c.table(
      ['Data', 'Write rate (peak, estimate)', 'Read pattern', 'Consistency need', 'Retention', 'Typical home'],
      [
        ['<b>Live driver locations</b>', '~1–1.5M updates/s globally (5M online drivers ÷ 4 s ping, estimate)', 'Geo radius / k-nearest by cell, every dispatch', 'Ephemeral, last-write-wins, staleness ≤ ~5 s OK', 'Seconds (in memory)', 'In-memory geo index (sharded by H3 cell) — <b>not</b> an OLTP DB'],
        ['<b>Location history / breadcrumbs</b>', 'Same stream, batched', 'By trip or driver + time range (fare calc, disputes, safety)', 'Eventual; durable once written', '30–180 days hot, then lake', 'Wide-column (Cassandra-style), partition = (driver|trip, time bucket), TTL'],
        ['<b>Trips (active)</b>', '~25–30M trips/day ⇒ ~350 trips/s avg, ~1–2K/s peak; ×10–20 state writes each', 'By trip_id (point reads), by rider/driver "my active trip"', 'Linearizable per trip (compare-and-set on state), read-your-writes', 'Forever (moves to history)', 'Sharded MySQL / Docstore partition, keyed by trip_id'],
        ['<b>Trip history</b>', 'Append on completion', 'By rider_id or driver_id, newest first, paginated', 'Eventual (seconds) is fine', 'Years', 'Secondary index (rider_id → trip_ids) or a rider-keyed copy'],
        ['<b>Payments / ledger</b>', 'Few K/s', 'By account, by trip; audits; reconciliation', 'Strong, immutable, double-entry, idempotent', '7+ years (regulatory)', 'Strongly consistent store, append-only entries (Uber: LedgerStore on Docstore)'],
        ['<b>Users / payment methods</b>', 'Low', 'Point reads on every request', 'Strong for writes; cached reads', 'Forever', 'Sharded by user_id, global (multi-region) replication + cache'],
        ['<b>City / product config, geofences</b>', 'Rare (human edits)', 'Every request, in-process', 'Versioned, propagate in seconds', 'Forever (versioned)', 'Config store → pushed to L1 in-process caches'],
        ['<b>Analytics / ML features</b>', 'Firehose (all events via Kafka)', 'Scans, aggregates', 'Minutes-to-hours freshness', 'Years', 'Data lake: HDFS/object store + Hudi tables, Hive/Presto/Spark'],
      ]
    )}
    ${c.callout('key', 'The four questions per dataset', `<ol style="margin:0">
      <li><b>What is the dominant access key?</b> (trip_id, rider_id, cell, account) — this becomes the partition key.</li>
      <li><b>What is the peak write rate and the row size?</b> — tells you how many primaries you need (a well-tuned MySQL primary on NVMe sustains roughly 5–20K small write transactions/s; estimate).</li>
      <li><b>Who reads after whom?</b> — read-your-writes, monotonic reads, or "eventually" decides whether replicas are allowed.</li>
      <li><b>How long, and who audits it?</b> — TTL vs immutable log vs regulatory retention.</li></ol>`)}
    ${c.callout('info', 'Assumptions used in the numbers', `~25–30M trips/day globally (Uber reported ~9–10B trips/year in 2023, i.e. ~26M/day); peak-hour factor 2–3× the daily average and New Year's Eve 5–10× locally;
      trip row ~2 KB, ~20 state/attribute writes per trip; MySQL primary on 32–64 vCPU + NVMe sustaining ~10K write txn/s (estimate, workload-dependent).
      Uber-internal systems (Schemaless, Docstore, CacheFront, LedgerStore) are described from Uber Engineering blog posts; anything not stated publicly is labelled an estimate.`)}
  `;

  /* ------------------------------------------------------------------ */
  /* Interview dialogue                                                  */
  /* ------------------------------------------------------------------ */
  S.dialogue = () => `
    <h2>The interview: "Your trips database is at its limit"</h2>
    ${c.dialogue(
      [
        { who: 'i', text: `You have one MySQL primary holding trips, users, payments and driver locations. It's at 85% CPU at peak and growing 4% a month. Walk me through it.` },
        { who: 'bad', text: `Add read replicas and move to a bigger instance. If that's not enough, shard everything by user_id with consistent hashing.` },
        { who: 'good', text: `Two reflexes, no diagnosis. Replicas don't help if the load is writes; a bigger box buys months, not years; "shard everything by user_id" ignores that trips, locations and payments have different keys and consistency needs. Ask what the load <i>is</i> first.` },
        { who: 'c', text: `First I'd split the load by statement type and table — <code>performance_schema</code> digest, top-10 by total latency. In every ride-hailing system I've seen, the #1 line is <code>UPDATE drivers SET lat=?, lng=?, updated_at=? WHERE id=?</code>. At 50K online drivers pinging every 4 s that's 12.5K UPDATE/s; each one is a row lock, a redo log write, a binlog event, an undo record and a dirty page. That's not a scaling problem, it's a modelling problem: <b>live locations don't belong in the OLTP database</b>. Move them to an in-memory geo index (Redis GEO or a sharded service) and persist breadcrumbs asynchronously to a write-optimized store. That alone typically removes 60–80% of write IOPS.` },
        { who: 'i', text: `Fine, locations are gone. Trips are still growing. Read replicas?` },
        { who: 'c', text: `For the read-heavy parts, yes — trip history, receipts, support tools. But <b>not</b> for the active-trip flow. When the driver taps "Arrived", the rider app gets a push and immediately re-fetches the trip. If that read hits a replica 800 ms behind, the rider sees the old state, or worse "no active trip" right after requesting. So reads of active trip state go to the primary, or use read-your-writes: the write returns a GTID, the client sends it back, and the replica waits <code>WAIT_FOR_EXECUTED_GTID_SET(gtid, 0.05)</code> or we fall back to the primary.` },
        { who: 'i', text: `Writes keep growing. When and how do you shard?` },
        { who: 'c', text: `When the write rate projected 12–18 months out exceeds what one primary can take with 2× headroom — resharding is a quarter-long project, so you start before the cliff. Shard key = <b>trip_id</b>, because 90%+ of trip operations are point operations on one trip and it hashes uniformly. I'd encode the shard in the ID (or use a UUID and hash it) into a fixed number of <b>logical shards</b>, say 4,096, mapped to, say, 16 physical clusters. Growing is then moving logical shards between hosts, never rehashing rows.` },
        { who: 'i', text: `Why not shard by city? Dispatch queries are per city anyway.` },
        { who: 'c', text: `Because the city distribution is Zipfian. The top city can be 5–10% of global trips, and on New Year's Eve its rate jumps 5–10× while the rest of the world sleeps. A city-keyed shard is a single primary you can't split without changing the key. City-locality is valuable for the <i>live</i> state — that's why the in-memory supply index is sharded by geo cell — but the durable trip record wants uniform spread. If I need locality I use a <b>compound</b> key: city + hash bucket, so NYC is spread over 16 or 64 buckets and city-scoped queries fan out to only those.` },
        { who: 'i', text: `Now "show me my last 20 trips". Your trips are sharded by trip_id.` },
        { who: 'bad', text: `Query all shards with <code>WHERE rider_id = ? ORDER BY requested_at DESC LIMIT 20</code> and merge the results.` },
        { who: 'good', text: `That's a 4,096-way scatter-gather on one of the highest-QPS screens in the app: p99 becomes the max of 4,096 latencies, and every shard does work for every request. Fan-out must be bounded by design.` },
        { who: 'c', text: `I'd maintain a <b>secondary index sharded by rider_id</b>: rows of (rider_id, requested_at, trip_id), updated asynchronously from the trip shard's change stream (CDC). The history read is then one shard lookup for 20 trip_ids, then 20 point reads — or just store a denormalized summary in the index row so it's a single read. The index is eventually consistent by a second or two; for the trip you <i>just</i> finished the app already has it locally, so nobody notices.` },
        { who: 'i', text: `Last one. Payment capture and trip completion are on different shards. How do you keep them consistent without a distributed transaction?` },
        { who: 'c', text: `Don't do 2PC across shards on the critical path. Trip completion writes the state change <i>and</i> an outbox row in the same local transaction. A relay publishes it to Kafka; the payments service consumes it and executes the charge with an idempotency key = trip_id + attempt. If the charge fails, payments emits a compensating event and the trip moves to "payment pending" — a saga. Every step is idempotent and replayable, and we reconcile ledger vs trips daily to catch anything the happy path missed.` },
        { who: 'i', text: `What would make you choose Spanner or CockroachDB instead of all this?` },
        { who: 'c', text: `If the team can't afford to own sharding — routing, resharding, cross-shard consistency — and the workload fits: moderate write rates, need for multi-row transactions across keys, and latency budgets that tolerate ~5–15 ms consensus commits (more cross-region). The trade is cost per write and less control over tail latency for automatic splits and serializable transactions. For a ledger I'd seriously consider it; for 1M location writes/s, never.` },
      ],
      'Mock interview — staff candidate on database scaling'
    )}
    ${c.callout('tip', 'What the interviewer is scoring', `Diagnosis before prescription (measure the load mix), separating datasets by access pattern, knowing the read-after-write trap, choosing shard keys from query patterns,
      bounding fan-out, avoiding cross-shard transactions, and starting resharding <i>before</i> the cliff. Numbers at every step.`)}
  `;

  /* ------------------------------------------------------------------ */
  /* Vertical scaling                                                    */
  /* ------------------------------------------------------------------ */
  S.vertical = () => `
    <h2>Step 1: how far does one box go?</h2>
    <p>Vertical scaling is underrated in interviews and overrated in production. A modern 64-vCPU / 512 GiB / NVMe database host is enormous — but the limits
    you hit are rarely "CPU at 100%". They are <b>single-threaded bottlenecks</b> and <b>blast radius</b>:</p>
    ${c.table(
      ['Limit', 'What it looks like', 'Rough ceiling (estimate, workload-dependent)', 'Why more hardware doesn\'t fix it'],
      [
        ['Commit latency / fsync', 'Write p99 dominated by redo log flush; group commit helps', '~5–20K durable commits/s with <code>innodb_flush_log_at_trx_commit=1</code> + <code>sync_binlog=1</code>', 'Bound by device flush latency and log mutexes, not core count'],
        ['Hot-row lock contention', 'Lock waits on a few rows (a popular counter, a driver row updated every 4 s)', 'A single row: ~1–5K updates/s', 'Serialized by design — more cores just wait'],
        ['Replication apply', 'Replica lag grows while primary is fine', 'Replica apply parallelism limited by <code>replica_parallel_workers</code> + dependency tracking', 'Lag is the first thing to break, before the primary'],
        ['Buffer pool vs working set', 'Read IOPS spike when working set > RAM', 'Working set ≈ 70–80% of 512 GiB', 'Data keeps growing; RAM doesn\'t'],
        ['Backup / restore time', 'Restoring 8 TB takes hours', '~1 TB/hour restore is optimistic', 'Recovery time objective (RTO) scales with size'],
        ['Schema change time', 'gh-ost copy of a 2 TB table runs for days', '~50–100 GB/hour throttled', 'Every change is a multi-day operation'],
        ['Blast radius', 'One host down = all cities down', '—', 'The real reason to shard early'],
      ]
    )}
    ${c.callout('key', 'Rule of thumb', `Shard when <b>any</b> of these is projected within ~12–18 months: write rate &gt; 50% of measured primary capacity, data &gt; ~2–4 TB per primary,
      restore time &gt; your RTO, or a single host's failure is a global outage. The project (routing layer, ID scheme, backfill, cutover) takes a quarter; start early.`)}
  `;

  /* ------------------------------------------------------------------ */
  /* Replicas & lag                                                      */
  /* ------------------------------------------------------------------ */
  S.replicas = () => `
    <h2>Read replicas and the trip state machine</h2>
    <p>Replicas are the first horizontal step and they are great for <b>read-mostly, staleness-tolerant</b> data: trip history, receipts, support tooling, the
    driver earnings page. They are dangerous for the <b>active trip</b>, because the trip is a state machine that several actors drive in real time and each actor
    reads immediately after someone else writes.</p>
    ${c.diagram(`
  Driver app            Trips API (writer)          MySQL primary          Replica (lag L)
     │  "Arrived"  ──────────▶ UPDATE trips SET state='ARRIVED' ──▶ commit gtid=uuid:9001
     │                         │ publish push "driver arrived"                │
  Rider app ◀── push ──────────┘                                               │ (applies 9001 after L ms)
     │  GET /trips/active ──────▶ routed to replica ─────────────────────────▶ │  returns state='ACCEPTED'  ✗ stale
     │                                                                        │
     └─ if L > push latency (~100–300 ms): rider sees "driver on the way" after "driver arrived" notification`,
      'Read-after-write race: the push notification travels faster than replication')}
    <h3>Anomalies you will actually see</h3>
    ${c.table(
      ['Anomaly', 'How it happens', 'User-visible effect', 'Fix'],
      [
        ['<b>Read-your-writes</b> violation', 'Rider requests a ride (write to primary), app polls trip status from a replica that hasn\'t applied it', '"No active trip" → rider taps Request again → duplicate request', 'Read active state from primary, or GTID/LSN wait; idempotency key on request'],
        ['<b>Monotonic reads</b> violation', 'Two polls hit two replicas with different lag', 'State goes IN_PROGRESS → ACCEPTED → IN_PROGRESS (UI flicker, ETA jumps)', 'Pin a session to one replica, or carry a "min version seen" token'],
        ['<b>Causal</b> violation', 'Driver accepts; rider sees driver details from replica A but trip state from replica B', 'Driver card shown, trip says "searching"', 'Read related rows in one query from one node; version the aggregate'],
        ['<b>Lost update</b> (on primary)', 'Two writers read-modify-write without CAS', 'Driver cancel and rider cancel both "win"; fare computed twice', '<code>UPDATE … WHERE state = ? AND version = ?</code> (optimistic CAS)'],
      ]
    )}
    <h3>Routing reads by consistency requirement</h3>
    ${c.code(`// Go: route each read by what it needs, not by "reads go to replicas"
type Consistency int
const (
    Eventual       Consistency = iota // history, receipts, analytics-ish pages
    ReadYourWrites                    // active trip, just-updated profile
    Strong                            // payment state, CAS preconditions
)

func (r *Router) QueryTrip(ctx context.Context, tripID string, c Consistency, minGTID string) (*Trip, error) {
    shard := r.shardFor(tripID)
    switch c {
    case Strong:
        return shard.Primary.GetTrip(ctx, tripID)
    case ReadYourWrites:
        rep := shard.PickReplica(tripID) // stable choice per trip ⇒ monotonic reads too
        if minGTID != "" {
            // MySQL 8: blocks until the replica has applied the GTID set, or timeout (seconds).
            var timedOut int
            err := rep.QueryRowContext(ctx,
                "SELECT WAIT_FOR_EXECUTED_GTID_SET(?, 0.05)", minGTID).Scan(&timedOut)
            if err != nil || timedOut == 1 {
                metrics.Inc("ryw_fallback_primary")
                return shard.Primary.GetTrip(ctx, tripID) // bounded wait, then primary
            }
        }
        return rep.GetTrip(ctx, tripID)
    default:
        return shard.AnyReplica().GetTrip(ctx, tripID)
    }
}`, { lang: 'go', title: 'Consistency-aware read routing with GTID wait (MySQL 8)' })}
    <p>The equivalent in Postgres is comparing <code>pg_last_wal_replay_lsn()</code> on the replica with the LSN returned by the write
    (<code>pg_current_wal_lsn()</code> after commit). Either way, the <b>write path must return a token</b> (GTID / LSN / version) to the client and the client
    must send it back — usually in a header like <code>X-Min-Version</code>. This is cheap to build and removes an entire class of support tickets.</p>
    ${c.callout('warn', 'Lag is not a constant', `Average lag of 20 ms is meaningless. Lag spikes to <b>seconds or minutes</b> on: large transactions (a batch UPDATE of 2M rows replicates as one event),
      DDL, replica backup snapshots, noisy neighbours, single-threaded apply on hot tables. Alert on p99 lag and on <code>Seconds_Behind_Source</code> &gt; your RYW timeout,
      and have the router <b>eject</b> replicas whose lag exceeds a threshold (ProxySQL's <code>max_replication_lag</code> does exactly this).`)}
    ${c.code(`-- MySQL: semi-sync on the primary so a commit is on ≥1 replica's relay log before ack
-- (protects against data loss on failover; does NOT make replicas read-consistent)
SET GLOBAL rpl_semi_sync_source_enabled = 1;
SET GLOBAL rpl_semi_sync_source_timeout = 1000;          -- ms before falling back to async (alert on this!)
SET GLOBAL rpl_semi_sync_source_wait_point = 'AFTER_SYNC'; -- lossless semi-sync

-- Replica: parallel apply using writeset dependency tracking
SET GLOBAL replica_parallel_type = 'LOGICAL_CLOCK';
SET GLOBAL replica_parallel_workers = 16;
SET GLOBAL replica_preserve_commit_order = ON;            -- keeps monotonic visibility
-- on the primary:
SET GLOBAL binlog_transaction_dependency_tracking = 'WRITESET';`, { lang: 'sql', title: 'Replication settings that matter at scale' })}
  `;

  /* ------------------------------------------------------------------ */
  /* Postgres -> MySQL                                                   */
  /* ------------------------------------------------------------------ */
  S.pgmysql = () => `
    <h2>Uber's Postgres → MySQL move (and what it actually teaches)</h2>
    <p>In July 2016 Uber Engineering published <i>"Why Uber Engineering Switched from Postgres to MySQL"</i>. It is widely quoted and widely misread, so here is
    what it argued, in its own framing, and why it matters for the interview. The context: Uber's early monolith ran on Postgres; by 2016 most new storage was
    built on <b>Schemaless</b>, a layer on top of sharded <b>MySQL</b>. The post explained the storage-engine-level reasons:</p>
    ${c.table(
      ['Issue described', 'Mechanism (Postgres, as of 9.x)', 'MySQL/InnoDB contrast described'],
      [
        ['<b>Write amplification</b>', 'MVCC writes a new tuple version for an UPDATE; secondary indexes point at the physical tuple location (ctid), so when the new version lands on a different page every index must get a new entry. HOT updates avoid this only when no indexed column changes and the page has space.', 'Secondary indexes store the primary key, not a physical location; updating a non-indexed column touches only the clustered (PK) index record + undo log.'],
        ['<b>Replication bandwidth</b>', 'Physical (WAL) streaming replication ships every low-level page change, including all that index churn — expensive across data centers.', 'Logical (row-based) binlog replication ships row changes, typically much smaller.'],
        ['<b>Replica correctness bug</b>', 'The post described a Postgres 9.2 bug that caused some replicas to apply WAL incorrectly, leading to inconsistent data/indices.', '(Argued logical replication bugs are less likely to corrupt the whole on-disk structure.)'],
        ['<b>Replica MVCC</b>', 'Long queries on a hot standby conflict with WAL replay: either the query is cancelled or replay waits (lag).', 'Replica queries don\'t block apply in the same way.'],
        ['<b>Upgrades</b>', 'Physical replication requires same major version on primary and replica; major upgrades needed downtime/pg_upgrade.', 'Logical replication allows rolling upgrades replica-first.'],
        ['<b>Connections & cache</b>', 'Process-per-connection (forking) and reliance on the OS page cache.', 'Thread-per-connection and the InnoDB buffer pool.'],
      ]
    )}
    ${c.callout('warn', 'How to talk about this in an interview', `Don't say "Postgres doesn't scale". The honest lesson is: <b>a write-heavy, update-in-place workload with many secondary indexes, replicated across data centers, is sensitive to how the engine implements MVCC, indexes and replication</b>.
      Postgres has since improved (logical replication since 10, better HOT behaviour, etc.), and many very large companies run it. The Postgres community also published rebuttals at the time.
      What carries over: <i>measure write amplification</i> (bytes written to disk + replicated per logical row change) for your actual workload before choosing.`)}
    <p>Concretely, the driver-location-in-a-table anti-pattern is the worst case for MVCC write amplification: a 200-byte logical change (lat/lng/timestamp)
    every 4 s per driver, on a table with indexes on <code>(city_id, status)</code>, <code>(geohash)</code> and <code>(updated_at)</code>. If the geohash
    changes (it does — the driver is moving) the update can't be HOT, so each ping writes the heap tuple + 3 index entries + WAL for all of them +
    full-page images after each checkpoint. A ~10× amplification is a reasonable back-of-envelope estimate; at 12.5K pings/s that is the difference between
    ~2.5 MB/s and ~25+ MB/s of WAL, all shipped to every replica, plus vacuum work to clean the dead tuples.</p>
  `;

  /* ------------------------------------------------------------------ */
  /* Schemaless + Docstore                                               */
  /* ------------------------------------------------------------------ */
  S.schemaless = () => `
    <h2>Schemaless: Uber's append-only layer over sharded MySQL</h2>
    <p>Around 2014 Uber faced a deadline: the trips table in a single Postgres instance was projected to run out of room and capacity (Uber has said within
    the year). The project — internally called <b>Mezzanine</b> — migrated trip storage to a new datastore, <b>Schemaless</b>, which Uber described in a
    blog series in early 2016. Its design is a great interview answer template because every choice is driven by operational simplicity:</p>
    <ul>
      <li><b>Data model:</b> an append-only, sparse, three-dimensional hash map. A <b>cell</b> is addressed by <code>(row_key UUID, column_name string, ref_key integer)</code>
        and holds a JSON blob (compressed). Cells are <b>immutable</b>: to "update" a column you write a new cell with a higher <code>ref_key</code>;
        readers take the latest. For a trip: row_key = trip UUID, columns like <code>BASE</code>, <code>STATUS</code>, <code>FARE</code>, <code>NOTES</code>.</li>
      <li><b>Sharding:</b> data is split into a fixed number of shards (Uber described <b>4,096</b>) by hashing the row key; shards map to storage clusters.
        Re-balancing moves whole shards; rows are never rehashed.</li>
      <li><b>Nodes:</b> stateless <b>worker nodes</b> receive HTTP requests and route to <b>storage nodes</b>; each storage cluster is a MySQL master plus
        replicas ("minions"), and the stored row is basically <code>(added_id auto-increment, row_key, column_name, ref_key, body BLOB, created_at)</code>.</li>
      <li><b>Buffered writes:</b> if the master of the target cluster is unavailable, the write is stored in a <b>secondary</b> cluster's master as a buffer and
        replayed later — so writes stay available during a master failover (reads of that just-written cell may be briefly unavailable from the primary cluster).</li>
      <li><b>Secondary indexes:</b> defined on fields inside cells, sharded by the index key, updated <b>asynchronously</b> (eventually consistent).</li>
      <li><b>Triggers:</b> because the store is append-only with a per-shard monotonically increasing <code>added_id</code>, any consumer can tail changes in
        order and resume from an offset — essentially built-in change-data-capture. Uber described using it for things like billing: when a trip's
        <code>BASE</code> cell appears, the billing trigger charges the rider.</li>
    </ul>
    ${c.code(`-- Conceptual Schemaless cell table on one MySQL shard (simplified from Uber's description)
CREATE TABLE entity_trips (
  added_id     BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,   -- per-shard change sequence (trigger offset)
  row_key      BINARY(16)      NOT NULL,                  -- trip UUID
  column_name  VARCHAR(64)     NOT NULL,                  -- 'BASE', 'STATUS', 'FARE', ...
  ref_key      BIGINT          NOT NULL,                  -- version; higher wins
  body         MEDIUMBLOB      NOT NULL,                  -- compressed JSON
  created_at   DATETIME(6)     NOT NULL,
  PRIMARY KEY (added_id),
  UNIQUE KEY cell (row_key, column_name, ref_key)
) ENGINE=InnoDB;

-- "update" = insert a new version (idempotent: duplicate cell key is rejected)
INSERT INTO entity_trips (row_key, column_name, ref_key, body, created_at)
VALUES (UUID_TO_BIN(?), 'STATUS', 7, ?, NOW(6));

-- read latest STATUS for a trip
SELECT body FROM entity_trips
WHERE row_key = UUID_TO_BIN(?) AND column_name = 'STATUS'
ORDER BY ref_key DESC LIMIT 1;

-- trigger consumer: tail changes after the last processed offset
SELECT added_id, row_key, column_name, ref_key, body
FROM entity_trips WHERE added_id > ? ORDER BY added_id LIMIT 1000;`, { lang: 'sql', title: 'Schemaless-style append-only cells (illustrative)' })}
    ${c.proscons(
      ['Writes are inserts: no in-place update, no lost updates, natural idempotency (cell key unique)', 'Full history of every cell for free (audit, debugging)', 'Fixed 4,096 shards ⇒ rebalancing is shard moves', 'Built-in ordered change stream (triggers) for downstream workflows', 'MySQL as a proven, operable storage engine'],
      ['No multi-row transactions; application must design around per-cell atomicity', 'Secondary indexes are eventually consistent', 'Storage grows with every version (needs compaction/archival)', 'Read-latest needs ORDER BY ref_key DESC per cell', 'Rich querying belongs elsewhere (lake, search)']
    )}
    <h3>Docstore: Schemaless grows up</h3>
    <p>Uber later described <b>Docstore</b> (blog: <i>"Evolving Schemaless into a Distributed SQL Database"</i>, 2021) as the general-purpose successor
    built on lessons from Schemaless. Key differences, as described publicly:</p>
    ${c.table(
      ['Aspect', 'Schemaless (2014–)', 'Docstore (later)'],
      [
        ['Model', 'Append-only cells, JSON blobs', 'Tables with schemas (enforced), documents, nested/partition keys'],
        ['Consistency', 'Per-cell; eventually consistent indexes', 'Strict serializability within a partition; transactions'],
        ['Replication', 'MySQL async/semi-sync master + minions', 'Each partition replicated (typically 3 nodes across zones) with <b>Raft</b>; MySQL is the per-node storage engine'],
        ['Architecture', 'Workers + storage clusters', 'Stateless query engine layer, stateful storage engine layer, control plane for placement/failover'],
        ['Indexes', 'Async secondary indexes', 'Materialized views / secondary indexes'],
        ['Change stream', 'Triggers', 'CDC stream (used e.g. by CacheFront for cache invalidation)'],
        ['Scale (as described)', '—', 'Tens of petabytes, tens of millions of requests/s across the fleet (Uber\'s 2021 description)'],
      ]
    )}
    <p>On top of Docstore Uber built <b>CacheFront</b>, an integrated read-through cache (Redis) whose invalidation is driven by Docstore's change stream —
    see <a href="#/caching-and-queues">Caching, Kafka &amp; Async</a> — and <b>LedgerStore</b>, an immutable ledger store for financial data, to which Uber
    described migrating its payment ledger from DynamoDB. The pattern: one well-operated storage substrate (MySQL + Raft + CDC), many specialised
    layers on top.</p>
    ${c.callout('tip', 'Interview translation', `You don't need to name Schemaless. You need its ideas: <b>immutable versioned writes</b> (idempotent, auditable), <b>fixed logical shards</b> (cheap rebalancing),
      <b>ordered per-shard change log</b> (CDC/outbox for downstream), <b>buffered writes</b> for availability during failover, and <b>async secondary indexes</b> for non-key access.`)}
  `;

  /* ------------------------------------------------------------------ */
  /* Sharding strategies                                                 */
  /* ------------------------------------------------------------------ */
  S.sharding = () => `
    <h2>Choosing the shard key: query patterns decide</h2>
    <p>A shard key is a bet on which queries will be <b>single-shard</b>. List the top queries by QPS and criticality, then score each candidate key.
    For the trips dataset:</p>
    ${c.table(
      ['Query (QPS estimate at peak)', 'trip_id hash', 'city', 'rider_id hash', 'city + hash bucket'],
      [
        ['Get/update trip by id (~50K/s incl. state CAS)', '<b class="good">1 shard</b>', '1 if trip_id embeds city, else lookup', '1 if trip_id embeds rider shard bits', '<b class="good">1</b> (id embeds city+bucket)'],
        ['Rider: my active trip / history (~20K/s)', '<span class="bad">all</span> (needs index)', '<span class="warn">cities rider used</span>', '<b class="good">1 shard</b>', '<span class="bad">all</span> (needs index)'],
        ['Driver: my trips / earnings (~5K/s)', '<span class="bad">all</span> (needs index)', '<span class="warn">usually 1</span>', '<span class="bad">all</span> (needs index)', '<span class="warn">B buckets</span>'],
        ['Ops: active trips in city X (~100/s)', '<span class="bad">all</span>', '<b class="good">1</b>', '<span class="bad">all</span>', '<span class="warn">B buckets</span>'],
        ['Write distribution', '<b class="good">uniform</b>', '<span class="bad">Zipfian, NYE spikes</span>', 'uniform (heavy riders rare)', 'uniform within city'],
        ['Data residency (keep EU data in EU)', 'needs region prefix', '<b class="good">natural</b>', 'needs region prefix', '<b class="good">natural</b>'],
      ]
    )}
    <p>Uber's public storage designs key trips by a <b>UUID</b> hashed into a fixed number of shards, and solve rider/driver access with secondary indexes.
    That's the generally right answer: optimise the highest-QPS, consistency-critical path (trip by id, CAS on state) and make the rest index lookups.</p>

    <h3>Hash vs range vs directory</h3>
    ${c.table(
      ['Scheme', 'How', 'Good', 'Bad', 'Where at Uber-scale'],
      [
        ['<b>Hash</b>', '<code>shard = hash(key) mod L</code> with L fixed logical shards', 'Uniform; no hot ranges; client-side routing', 'Range scans need fan-out; changing L = rehash all', 'Trips, users, cells-by-id (Schemaless 4,096)'],
        ['<b>Range</b>', 'Sorted key ranges per shard (split when big/hot)', 'Range scans; automatic splits (Spanner, CockroachDB, TiDB, HBase, Bigtable)', 'Monotonic keys (timestamps, auto-increment) hammer the last range', 'Time-series with salted prefixes; NewSQL'],
        ['<b>Directory</b>', 'Lookup table key/tenant → shard', 'Arbitrary placement; move one tenant/city individually', 'Directory is a critical dependency (cache it!)', 'City/tenant placement, hot-entity overrides'],
        ['<b>Hybrid</b>', 'Hash into logical shards + directory maps logical → physical', 'Uniform + cheap moves', 'Two layers to operate', 'The default for most large MySQL fleets'],
      ]
    )}

    <h3>Logical shards: the trick that makes resharding boring</h3>
    ${c.diagram(`
   trip_id ──hash──▶ logical shard  0 … 4095   (fixed forever)
                          │
                 shard map (versioned, in etcd/ZooKeeper, cached in every router)
                          │
     ┌──────────┬─────────┴───────┬───────────────┬─────────────────┐
  cluster-01  cluster-02  …   cluster-15       cluster-16   (physical: primary + 2 replicas each)
  ls 0–255    ls 256–511       ls 3584–3839    ls 3840–4095
     │
  Growing to 32 clusters = move half of each cluster's logical shards (copy + cutover per logical shard).
  No row is ever rehashed; the hash function and L never change.`, 'Two-level mapping: hash → logical shard → physical cluster')}
    ${c.code(`import hashlib, bisect

LOGICAL_SHARDS = 4096   # choose once: ≥ 100× the max physical clusters you can imagine

def logical_shard(trip_id: str) -> int:
    # stable, language-independent hash (don't use Python's randomized hash())
    return int.from_bytes(hashlib.md5(trip_id.encode()).digest()[:8], "big") % LOGICAL_SHARDS

class ShardMap:
    """Versioned map logical -> cluster, fetched from etcd and cached; refreshed on watch."""
    def __init__(self, ranges, version):
        # ranges: sorted list of (start_logical_shard, cluster_name)
        self.starts = [r[0] for r in ranges]
        self.clusters = [r[1] for r in ranges]
        self.version = version

    def cluster_for(self, trip_id: str) -> str:
        ls = logical_shard(trip_id)
        return self.clusters[bisect.bisect_right(self.starts, ls) - 1]

# Each MySQL cluster hosts its logical shards as separate schemas: trips_0000 … trips_4095.
# Moving logical shard 1234 = copy schema trips_1234 to the new cluster + flip one map entry.`, { lang: 'python', title: 'Hash → logical shard → physical cluster routing' })}
    ${c.callout('tip', 'Put the shard in the ID', `Many systems embed routing bits in the ID itself (Instagram's well-known scheme: 41 bits time, 13 bits logical shard, 10 bits sequence).
      Then <code>trip_id → shard</code> needs no hashing and no lookup, and IDs are roughly time-sortable (good for B-tree locality).
      With random UUIDv4 keys, InnoDB inserts land on random pages — prefer time-ordered IDs (UUIDv7/ULID or Snowflake-style) for clustered-index friendliness.`)}
  `;

  /* ------------------------------------------------------------------ */
  /* Resharding                                                          */
  /* ------------------------------------------------------------------ */
  S.resharding = () => `
    <h2>Resharding without downtime</h2>
    <p>Moving a logical shard (or splitting one) while it takes writes is a choreographed sequence. The goal: never lose a write, never serve a wrong read, and
    have a rollback at every step until the final cutover.</p>
    ${c.steps([
      { title: '0. Prepare', html: `Provision target cluster; create schema; make sure every writer goes through a routing layer that can be told "this logical shard is moving".
        Verify capacity: backfill adds read load on the source (budget ≤ 20–30% extra) and write load on the target.` },
      { title: '1. Start double-writes (or CDC tail)', html: `Two options. <b>(a) Application double-write:</b> writes go to source (authoritative) and then target (best-effort, logged on failure).
        Simple, but double-writes can diverge on partial failure. <b>(b) CDC replication</b> (preferred): tail the source binlog for that schema and apply to target —
        ordered, complete, and no application change. Record the binlog position / GTID at the start.` },
      { title: '2. Backfill', html: `Copy existing rows in PK order in chunks (e.g., 1,000 rows), throttled on source replica lag and target load. Use <code>INSERT … ON DUPLICATE KEY UPDATE</code>
        with version checks so backfill never overwrites a newer row written by step 1. A 500 GB logical shard at a throttled 50 MB/s ≈ 3 hours.` },
      { title: '3. Verify', html: `Checksum chunks on both sides (pt-table-checksum style), compare row counts, and run <b>shadow reads</b>: serve from source, also read target, diff and log mismatches.
        Run until the mismatch rate is 0 for a soak period (hours).` },
      { title: '4. Cut over reads', html: `Flip reads to target for a canary % of traffic (per logical shard), watch error rate and latency, then 100%. Rollback = flip back (source is still authoritative).` },
      { title: '5. Cut over writes', html: `The only "pause": block writes to that logical shard (router returns retryable 503 or queues ≤ 1–2 s), wait until CDC lag = 0, bump the shard-map version
        so target is authoritative, unblock. Writers carrying the old map version are rejected by the source (fencing) and retry with the new map.` },
      { title: '6. Reverse replication & cleanup', html: `Optionally replicate target → source for a day as a rollback path. Then drop the old copy. Total: days per wave; automate it, because you will do it hundreds of times.` },
    ])}
    ${c.code(`-- Backfill chunk: copy rows by PK range, never clobbering newer data written via CDC/double-write
INSERT INTO target.trips_1234 (trip_id, rider_id, driver_id, state, version, payload, updated_at)
SELECT trip_id, rider_id, driver_id, state, version, payload, updated_at
FROM   source.trips_1234
WHERE  trip_id > @last_pk
ORDER  BY trip_id
LIMIT  1000
ON DUPLICATE KEY UPDATE
  state      = IF(VALUES(version) > version, VALUES(state), state),
  payload    = IF(VALUES(version) > version, VALUES(payload), payload),
  updated_at = IF(VALUES(version) > version, VALUES(updated_at), updated_at),
  version    = GREATEST(version, VALUES(version));   -- assigned last: MySQL evaluates SET left-to-right`, { lang: 'sql', title: 'Version-guarded backfill (MySQL)' })}
    ${c.callout('danger', 'The classic resharding bugs', `<ul style="margin:0">
      <li><b>Backfill overwrites newer data</b> — copy reads row v5, a write makes it v6 on target via CDC, then the copy writes v5. Always version-guard.</li>
      <li><b>Deletes not propagated</b> — backfill can't see a row that was deleted; CDC must apply deletes, and backfill must not resurrect them (tombstones).</li>
      <li><b>Stale routers</b> — a router with an old map writes to the old owner after cutover. Fence with a map version checked by the storage side.</li>
      <li><b>Auto-increment collisions</b> — two clusters generating IDs independently. Use globally unique IDs, never per-cluster auto-increment as the business key.</li></ul>`)}
  `;

  /* ------------------------------------------------------------------ */
  /* Secondary indexes / cross-shard                                     */
  /* ------------------------------------------------------------------ */
  S.indexes = () => `
    <h2>Secondary indexes and cross-shard access</h2>
    <p>Once trips are sharded by trip_id, "trips by rider" and "trips by driver" become <b>secondary index</b> problems. There are two designs:</p>
    ${c.table(
      ['', 'Local (per-shard) index', 'Global index (sharded by the index key)'],
      [
        ['Write cost', 'Same transaction, same shard — consistent', 'Extra write to another shard (async or 2PC)'],
        ['Read by index key', 'Scatter-gather to <b>all</b> shards', '1 index shard + k point reads (or 1 read if denormalized)'],
        ['Consistency', 'Strong', 'Usually eventual (async via CDC); seconds of lag'],
        ['Used by', 'Cassandra/ES local indexes, Vitess non-unique lookups', 'Schemaless async indexes, DynamoDB GSIs, Vitess lookup vindexes, Spanner (sync)'],
      ]
    )}
    ${c.code(`-- Global index shard (sharded by rider_id): one row per trip, denormalized summary for the history list
CREATE TABLE rider_trips_idx (
  rider_id      BINARY(16)  NOT NULL,
  requested_at  DATETIME(3) NOT NULL,
  trip_id       BINARY(16)  NOT NULL,
  city_id       INT         NOT NULL,
  state         VARCHAR(16) NOT NULL,
  fare_cents    INT,
  currency      CHAR(3),
  src_version   BIGINT      NOT NULL,      -- version of the trip row this summary reflects
  PRIMARY KEY (rider_id, requested_at, trip_id)
) ENGINE=InnoDB;

-- History page: single-shard, index-ordered, no fan-out
SELECT trip_id, requested_at, city_id, state, fare_cents, currency
FROM rider_trips_idx
WHERE rider_id = ? AND requested_at < ?          -- keyset pagination cursor
ORDER BY requested_at DESC LIMIT 20;`, { lang: 'sql', title: 'Global secondary index for rider trip history' })}
    <p>The index updater consumes the trip shards' CDC stream (Debezium/Maxwell-style binlog reader → Kafka topic keyed by trip_id), and applies
    <code>UPSERT … WHERE src_version &lt; ?</code> so out-of-order or replayed events are harmless. Lag is typically sub-second to seconds; the UX hides it because the
    app keeps the trip it just completed in local state.</p>
    <h3>Cross-shard writes: sagas, not 2PC</h3>
    <p>Two-phase commit across MySQL shards (XA) exists, but on the critical path it couples availability (any participant down = blocked), holds locks across
    network round trips and has painful recovery for in-doubt transactions. Uber-style designs avoid it: <b>keep each invariant inside one shard</b> (one trip = one
    shard; one account's ledger = one partition) and connect shards with <b>idempotent, replayable events</b>:</p>
    ${c.code(`// Trip completion + outbox in ONE local transaction (Java/JDBC)
try (Connection cx = tripShard(tripId).getConnection()) {
    cx.setAutoCommit(false);
    int n = cx.prepareStatement(
        "UPDATE trips SET state='COMPLETED', fare_cents=?, version=version+1 " +
        "WHERE trip_id=? AND state='IN_PROGRESS' AND version=?")
        .executeUpdate(/* fare, tripId, expectedVersion */);
    if (n == 0) { cx.rollback(); throw new ConflictException("state changed concurrently"); }

    PreparedStatement ob = cx.prepareStatement(
        "INSERT INTO outbox(event_id, aggregate_id, type, payload) VALUES (?,?,?,?)");
    ob.setString(1, tripId + ":COMPLETED");      // deterministic id ⇒ consumers dedupe
    ob.setString(2, tripId);
    ob.setString(3, "TripCompleted");
    ob.setString(4, json(fare, riderId, paymentMethodId));
    ob.executeUpdate();
    cx.commit();                                  // state change and event are atomic
}
// A relay (or CDC on the outbox table) publishes to Kafka "trip-events" keyed by trip_id.
// Payments consumes, charges with idempotency key = tripId + ":charge:1", writes ledger entries,
// emits PaymentCaptured / PaymentFailed. On failure the trip saga moves to PAYMENT_PENDING (compensation),
// never "un-completes" the trip.`, { lang: 'java', title: 'Transactional outbox — the cross-shard workhorse' })}
  `;

  /* ------------------------------------------------------------------ */
  /* Hot shards                                                          */
  /* ------------------------------------------------------------------ */
  S.hot = () => `
    <h2>Hot shards: one big city, one bad night</h2>
    <p>Even with a uniform hash, hotspots appear: a <b>hot key</b> (a fleet account with 50K trips, an airport queue row everybody updates), a <b>hot logical
    shard</b> (several busy keys collide), or a <b>hot range</b> (monotonic keys in range-sharded stores). With city-keyed data the hotspot is structural: the
    top city's share is large and its peak is not aligned with the rest of the world.</p>
    ${c.table(
      ['Situation (estimates)', 'Share of global writes', 'Write rate at that moment', 'Fits one primary (~10K/s)?'],
      [
        ['Average hour, top city', '~6%', '~6% × 40K/s = 2.4K/s', 'Yes'],
        ['NYE 00:00–00:30 local, top city', '~6% × 8 surge, rest of world asleep', '~20K/s on that city', '<b class="bad">No — 2× over</b>'],
        ['Same with city + 16 hash buckets', 'spread over 16 logical shards on ~8 hosts', '~2.5K/s per host', 'Yes'],
      ]
    )}
    <p>Mitigations, from cheapest to most invasive: <b>(1)</b> isolate: move the hot logical shards onto dedicated, bigger hosts (directory override);
    <b>(2)</b> reduce write amplification for the hot path (batch, coalesce, drop non-essential indexes); <b>(3)</b> split the key (city → city + bucket; one hot row →
    N counter rows summed on read); <b>(4)</b> move the hot ephemeral state out of the DB entirely (airport queue positions in memory with periodic snapshots);
    <b>(5)</b> <b>pre-split before known peaks</b> — NYE, big concerts and sports finals are on the calendar.</p>
    ${c.callout('key', 'Hot logical shard ≠ hot host', `Moving logical shards between hosts fixes a hot <i>host</i> (too many warm shards co-located). It cannot fix a hot <i>logical shard</i> —
      if one shard alone exceeds a host's capacity, you must change the key (split the shard's key space), shed/coalesce writes, or move that state out of the DB. Lab 1 below lets you see the difference.`)}
  `;

  /* ------------------------------------------------------------------ */
  /* Cassandra for location history                                      */
  /* ------------------------------------------------------------------ */
  S.cassandra = () => `
    <h2>Location history: a write-optimized wide-column store</h2>
    <p>Live positions live in memory (see <a href="#/geospatial-indexing">Geospatial indexing</a>). But the <b>breadcrumbs</b> — every ping of every trip — must be
    durable for fare calculation, route disputes, safety investigations and ETA model training. That is ~1M+ inserts/s (estimate), almost never updated,
    read by (trip or driver, time range), and expired after a retention period. This is the textbook LSM-tree / wide-column workload (Cassandra, ScyllaDB,
    Bigtable/HBase). Uber has publicly described running Cassandra at large scale as a managed internal service.</p>
    ${c.code(`-- Partition = one driver for one hour ⇒ bounded partitions (~900 pings × ~100 B ≈ 90 KB)
CREATE TABLE driver_breadcrumbs (
    driver_id   uuid,
    hour_bucket timestamp,          -- truncated to the hour: avoids unbounded partitions
    ts          timestamp,
    lat         double,
    lng         double,
    h3_r9       bigint,             -- H3 cell id at res 9 for spatial joins downstream
    speed_mps   float,
    heading     smallint,
    trip_id     uuid,               -- null when not on a trip
    PRIMARY KEY ((driver_id, hour_bucket), ts)
) WITH CLUSTERING ORDER BY (ts DESC)
  AND default_time_to_live = 7776000                 -- 90 days, then data lake only
  AND compaction = { 'class': 'TimeWindowCompactionStrategy',
                     'compaction_window_unit': 'HOURS', 'compaction_window_size': 6 }
  AND gc_grace_seconds = 10800;                        -- TTL-only table, no deletes to resurrect

-- Fare / dispute: the route of a trip (driver + window known from the trip record)
SELECT ts, lat, lng FROM driver_breadcrumbs
WHERE driver_id = ? AND hour_bucket IN (?, ?) AND ts >= ? AND ts <= ?;`, { lang: 'sql', title: 'CQL schema for breadcrumbs (TWCS + TTL)' })}
    ${c.table(
      ['Design choice', 'Why', 'What goes wrong otherwise'],
      [
        ['Partition by <code>(driver_id, hour_bucket)</code>', 'Spreads writes uniformly; bounded partition size; time-range reads hit 1–2 partitions', 'Partition by driver only ⇒ unbounded partitions (GBs), slow reads/repairs; partition by city or cell ⇒ hot partitions'],
        ['<b>TimeWindowCompactionStrategy</b>', 'Data is written in time order and expires together; whole SSTables drop at TTL', 'STCS/LCS re-compacts old data constantly; tombstones linger'],
        ['TTL, no deletes', 'Expiry is cheap with TWCS', 'Explicit deletes ⇒ tombstones ⇒ slow reads / "TombstoneOverwhelmingException"'],
        ['Consistency <code>LOCAL_ONE</code> writes / <code>LOCAL_QUORUM</code> reads for disputes', 'Throughput for writes; correctness when it matters', 'ALL ⇒ any slow replica fails writes'],
        ['Batch per driver, async from Kafka', 'Fewer, larger writes; producers decoupled from DB hiccups', 'Writing directly from the location API couples DB health to driver apps'],
      ]
    )}
    ${c.callout('info', 'Sizing back-of-envelope (estimates)', `1.2M pings/s × ~100 B ≈ 120 MB/s raw ≈ 10 TB/day; × RF 3 ≈ 30 TB/day before compression (~3–4× with LZ4 on this data) ⇒ ~8–10 TB/day on disk.
      90-day TTL ⇒ ~0.8 PB on disk. At ~25–40K writes/s per node sustainable (estimate), ~100–150 nodes per region with headroom — this is why sampling (store every 4th ping when not on a trip) and coarser retention for off-trip data are worth real money.`)}
  `;

  /* ------------------------------------------------------------------ */
  /* NewSQL                                                              */
  /* ------------------------------------------------------------------ */
  S.newsql = () => `
    <h2>Build sharding yourself, or buy it? Spanner, CockroachDB, TiDB, Vitess</h2>
    ${c.table(
      ['Option', 'Model', 'Strengths', 'Costs / caveats', 'Fit for Uber-like data'],
      [
        ['<b>Sharded MySQL + own routing</b> (Schemaless/Docstore style)', 'App/route layer over many MySQL clusters', 'Full control, proven engine, cheapest per write, team knows it', 'You own resharding, indexes, cross-shard consistency', 'Trips, users at very large scale with a strong storage team'],
        ['<b>Vitess</b>', 'MySQL sharding middleware (VTGate/VTTablet), from YouTube', 'Resharding workflows, lookup vindexes, online DDL built in', 'Cross-shard transactions limited; another layer to run', 'Same workloads, less custom code'],
        ['<b>Spanner</b>', 'Range-sharded, Paxos-replicated, TrueTime external consistency', 'Global serializable transactions, automatic splits, managed', 'Commit latency ≥ consensus RTT (multi-region: tens of ms); cost; GCP-only', 'Ledger/payments, global user data'],
        ['<b>CockroachDB</b>', 'Range-sharded, Raft, serializable, Postgres wire', 'Multi-region tables (REGIONAL BY ROW), auto-rebalance', 'Contention-heavy workloads retry a lot; tail latency under hot ranges', 'Regional data with residency rules, moderate write rates'],
        ['<b>TiDB</b>', 'TiKV (Raft, range) + stateless SQL + TiFlash columnar', 'MySQL wire, HTAP', 'Many components to operate; PD as a central dependency', 'Teams on MySQL wanting auto-sharding'],
        ['<b>Cassandra / Scylla</b>', 'Leaderless, hash-partitioned LSM', 'Massive write throughput, multi-DC, tunable consistency', 'No multi-row transactions; LWT (Paxos) is slow; data modelling per query', 'Location history, events, time series'],
        ['<b>DynamoDB</b>', 'Managed hash/range partitions', 'Zero ops, on-demand scaling, global tables', 'Cost at high throughput; hot partition limits (~1K WCU per partition); limited queries', 'Uber described moving ledger data <i>off</i> DynamoDB to LedgerStore, citing cost/scale'],
      ]
    )}
    ${c.callout('key', 'The staff-level framing', `"Should we use Spanner?" is a question about <b>who owns which complexity</b> and <b>what each write costs</b>. Consensus-replicated, auto-split stores remove the resharding project and give you transactions,
      but every write pays a quorum round trip and you inherit their hotspot behaviour. A company with Uber's write volume and storage team rationally built its own layer on MySQL; a 50-engineer startup rationally shouldn't.`)}
  `;

  /* ------------------------------------------------------------------ */
  /* Connection pooling                                                  */
  /* ------------------------------------------------------------------ */
  S.pooling = () => `
    <h2>Connections: the limit nobody budgets for</h2>
    <p>Each MySQL connection costs a thread and ~1–10 MB of memory; each Postgres connection is a backend <i>process</i>. Throughput per DB peaks at a few
    × cores of <b>active</b> queries; beyond that, more connections only add context switching and lock contention. Yet the number of <i>clients</i> grows with
    every pod you add:</p>
    ${c.code(`connections = services × pods_per_service × pool_size_per_pod
            = 12 services × 200 pods × 20 = 48,000 connections to one cluster   (max_connections = 4,000)

# Little's law for the pool you actually need per DB:
active ≈ QPS × query_time = 8,000/s × 2 ms = 16 concurrent queries  ⇒  a pool of ~32–64 server-side connections is plenty`, { lang: 'text', title: 'Why connection count explodes with horizontal scaling' })}
    ${c.tabs([
      { label: 'ProxySQL (MySQL)', html: c.code(`# proxysql.cnf (excerpt) — multiplex thousands of client conns onto a small backend pool,
# route reads to replicas, eject lagging replicas
mysql_servers =
(
  { address="trips-01-primary", port=3306, hostgroup=10, max_connections=200 },
  { address="trips-01-replica-a", port=3306, hostgroup=20, max_connections=300, max_replication_lag=2 },
  { address="trips-01-replica-b", port=3306, hostgroup=20, max_connections=300, max_replication_lag=2 }
)
mysql_query_rules =
(
  { rule_id=1, active=1, match_digest="^SELECT .* FOR UPDATE", destination_hostgroup=10, apply=1 },
  { rule_id=2, active=1, match_digest="^SELECT", destination_hostgroup=20, apply=1 }
)
mysql_variables = { max_connections=20000, multiplexing=true, connect_timeout_server=1000 }`, { lang: 'conf' }) },
      { label: 'PgBouncer (Postgres)', html: c.code(`; pgbouncer.ini — transaction pooling: a server connection is held only during a transaction
[databases]
trips = host=trips-primary port=5432 dbname=trips pool_size=60 reserve_pool=10

[pgbouncer]
pool_mode = transaction          ; NOT compatible with session state: SET, advisory locks, server-side prepared stmts (pre-1.21)
max_client_conn = 20000
default_pool_size = 60
reserve_pool_timeout = 2
server_idle_timeout = 60
query_wait_timeout = 5           ; fail fast instead of piling up when the DB is slow`, { lang: 'conf' }) },
      { label: 'Client pool (Go)', html: c.code(`db, _ := sql.Open("mysql", dsn)
db.SetMaxOpenConns(16)                 // per pod; size from Little's law, not "100 to be safe"
db.SetMaxIdleConns(16)
db.SetConnMaxLifetime(5*time.Minute + time.Duration(rand.Intn(60))*time.Second) // jitter: avoid synchronized reconnects
db.SetConnMaxIdleTime(2 * time.Minute)
// Warm lazily with jitter on startup — NOT 16 dials at t=0 on 400 pods simultaneously`, { lang: 'go' }) },
    ])}
  `;

  /* ------------------------------------------------------------------ */
  /* Ops: schema changes, backups, CDC                                   */
  /* ------------------------------------------------------------------ */
  S.ops = () => `
    <h2>Operating it: online schema changes, backups, CDC</h2>
    <h3>Online schema migrations</h3>
    <p><code>ALTER TABLE trips ADD COLUMN …</code> on a 2 TB table can lock or replicate as one giant event and stall every replica. Large fleets use
    <b>shadow-table</b> tools: create <code>_trips_gho</code> with the new schema, copy rows in chunks, keep it in sync, then atomically rename.
    <b>pt-online-schema-change</b> syncs with triggers (extra write load inside every transaction); <b>gh-ost</b> (GitHub) tails the binlog instead —
    no triggers, pausable, throttles on replica lag. MySQL 8's <code>ALGORITHM=INSTANT</code> handles some changes (e.g., adding a column) as metadata-only.</p>
    ${c.code(`gh-ost \\
  --host=trips-07-replica-a --database=trips_1234 --table=trips \\
  --alter="ADD COLUMN pickup_h3 BIGINT NULL, ADD INDEX idx_pickup_h3 (pickup_h3)" \\
  --chunk-size=1000 --max-load=Threads_running=40 --critical-load=Threads_running=200 \\
  --max-lag-millis=1500 --throttle-control-replicas=trips-07-replica-b \\
  --postpone-cut-over-flag-file=/tmp/ghost.postpone \\
  --allow-on-master --execute
# Run across 4,096 logical shards via an orchestrator: N at a time, per cluster, off-peak per region.`, { lang: 'bash', title: 'gh-ost with lag-based throttling and manual cut-over' })}
    <p>And the schema change itself must be <b>expand → migrate → contract</b>: add nullable column, deploy code that writes both, backfill, deploy readers,
    then (weeks later) drop the old column. Never rename a column in place on a live fleet.</p>
    <h3>Backups and point-in-time recovery</h3>
    <ul>
      <li><b>Physical backups</b> (XtraBackup / MySQL Clone / snapshots) nightly per cluster + continuous <b>binlog archiving</b> to object storage ⇒ PITR to any second.</li>
      <li><b>RPO/RTO math:</b> restoring 2 TB at ~500 MB/s ≈ 70 min + binlog replay. Smaller shards ⇒ faster restore — another argument for sharding.</li>
      <li><b>Delayed replica</b> (<code>SOURCE_DELAY = 3600</code>) as a fast "undo" for a bad <code>DELETE</code> without a full restore.</li>
      <li><b>Test restores continuously.</b> A backup you haven't restored is a hope, not a backup.</li>
    </ul>
    <h3>CDC: the database as an event source</h3>
    <p>The binlog is an ordered, durable record of every committed change. A CDC reader (Debezium, Maxwell, or an in-house tailer) turns it into Kafka topics
    keyed by primary key, which feed: async secondary indexes, cache invalidation (CacheFront-style), search indexing, the data lake (Hudi upserts), and
    cross-region replication of selected tables. Rules: key the topic by PK to preserve per-row order; include the GTID/LSN for idempotent apply; handle
    schema changes in the stream; and monitor <b>CDC lag</b> as a first-class SLO — every downstream's freshness depends on it.</p>
    ${c.code(`{
  "name": "trips-cdc-1234",
  "config": {
    "connector.class": "io.debezium.connector.mysql.MySqlConnector",
    "database.hostname": "trips-07-replica-a",
    "database.server.id": "184054",
    "topic.prefix": "trips",
    "database.include.list": "trips_1234",
    "table.include.list": "trips_1234.trips,trips_1234.outbox",
    "snapshot.mode": "when_needed",
    "schema.history.internal.kafka.topic": "schema-history.trips",
    "tombstones.on.delete": "true",
    "transforms": "outbox",
    "transforms.outbox.type": "io.debezium.transforms.outbox.EventRouter"
  }
}`, { lang: 'json', title: 'Debezium MySQL connector (CDC → Kafka), including outbox routing' })}
  `;

  /* ------------------------------------------------------------------ */
  /* Scenarios                                                           */
  /* ------------------------------------------------------------------ */
  S.scenarios = () => `
    <h2>Things that break: Problem → Solution</h2>
    ${c.scenario({
      title: 'Location updates in MySQL melt the primary (250K UPDATE/s)',
      severity: 'critical',
      context: `A regional launch puts 1M drivers online in one region with a 4 s ping. The legacy design stores the latest position in <code>drivers(lat, lng, geohash, updated_at)</code>
        on the regional MySQL primary: 1M ÷ 4 = <b>250K UPDATE/s</b>.`,
      symptoms: [
        'Primary at 100% CPU, <code>Threads_running</code> &gt; 500, InnoDB row-lock waits and redo log "log waits" rising',
        'Replica lag grows to minutes (single hot table apply), so every replica-routed read is stale',
        'Trip writes on the same primary time out — riders can\'t request, drivers can\'t accept',
        'Binlog volume ~ 250K × ~300 B ≈ 75 MB/s ⇒ cross-region replication saturates',
      ],
      rootCause: `Ephemeral, last-write-wins, high-frequency state modelled as durable OLTP rows. Each ping pays a transaction, row lock, undo, redo + binlog fsync (group commit helps but not 25×),
        and secondary index maintenance on <code>geohash</code> (changes as the car moves). One primary sustains maybe ~10K such writes/s (estimate).`,
      impact: `Total dispatch outage for the region: the critical trip path shares a primary with the firehose.`,
      solutions: [
        {
          name: 'Move live state to memory',
          how: `Write pings to Kafka (keyed by driver_id) → sharded in-memory geo index (Redis GEOADD per H3 region, or a Ringpop-style service). The index keeps only latest position + TTL; the DB never sees pings.`,
          code: { lang: 'redis', title: 'Latest position in Redis, sharded per city/region', code: `# pipeline per batch of pings (one round-trip per ~100 drivers)
GEOADD drivers:sf:available -122.4194 37.7749 drv_81f2
SET    drv:drv_81f2:last '{"ts":1735689600,"hdg":90,"spd":11.2}' EX 30
# readers: candidates near a pickup
GEOSEARCH drivers:sf:available FROMLONLAT -122.41 37.77 BYRADIUS 2 km ASC COUNT 50` },
          pros: ['Removes ~all write load from OLTP', 'Sub-ms reads for matching', 'TTL handles offline drivers'],
          cons: ['Volatile: rebuild from the stream after a node loss (seconds)', 'Needs its own sharding at 250K/s'],
          when: 'Always — this is the correct model for live positions.',
        },
        {
          name: 'Persist breadcrumbs asynchronously',
          how: `A consumer batches pings per driver and writes to a wide-column store (partition (driver_id, hour)) with TTL; trips reference it for fare/disputes.`,
          pros: ['Durable history without touching the trip DB', 'Batching ⇒ 10–50× fewer write ops'],
          cons: ['History lags by seconds', 'Another store to operate'],
          when: 'When you need route history (you do: fares, safety, ML).',
        },
        {
          name: 'Stop-gap while migrating',
          how: `Coalesce: only write to MySQL if moved &gt; 50 m or &gt; 30 s elapsed; drop the geohash index; move the table to a dedicated cluster so trips are isolated.`,
          pros: ['Days to ship', 'Cuts writes 3–5×'],
          cons: ['Still the wrong model; buys weeks'],
          when: 'During the incident and migration window only.',
        },
      ],
      takeaway: `Match storage to data lifetime: seconds-lived, last-write-wins state belongs in memory with a stream behind it — never in the transactional primary.`,
    })}
    ${c.scenario({
      title: 'Rider sees "no active trip" right after requesting (replica lag)',
      severity: 'high',
      context: `To offload the primary, the team routed all <code>GET /trips/active</code> to replicas. Replica lag is usually 30 ms but spikes to 2–5 s during the nightly earnings batch job.`,
      symptoms: [
        'Spike in "Request" taps per trip (riders re-requesting) and duplicate trip requests matched to two drivers',
        'Support tickets: "app said driver arrived, then showed driver 4 minutes away"',
        'Correlates exactly with <code>Seconds_Behind_Source</code> spikes on replicas',
      ],
      rootCause: `Read-your-writes and monotonic-read violations. The rider's own write (create trip) or a write that triggered a push (driver arrived) is not yet applied on the replica serving the follow-up read.
        A large batch transaction replicates as one event and blocks apply for seconds.`,
      impact: `Duplicate dispatches (two drivers sent to one rider), cancellation fees disputes, lost trust. At 1K requests/s and 1% stale-and-retry, that's ~10 duplicate dispatches per second.`,
      solutions: [
        {
          name: 'Route by consistency class',
          how: `Active-trip reads go to the primary (they're a small fraction of reads); history/receipts stay on replicas.`,
          pros: ['Simple, correct'],
          cons: ['Primary read load grows with active trips'],
          when: 'Default for the active-trip aggregate.',
        },
        {
          name: 'GTID / LSN wait (read-your-writes token)',
          how: `Write returns the commit GTID; client sends it back; the read waits up to 50 ms on the replica for that GTID, then falls back to primary.`,
          code: { lang: 'sql', title: 'MySQL 8', code: `-- returns 0 when applied, 1 on timeout (seconds argument)
SELECT WAIT_FOR_EXECUTED_GTID_SET('3E11FA47-71CA-11E1-9E33-C80AA9429562:1-90012', 0.05);` },
          pros: ['Keeps reads on replicas', 'Correct by construction'],
          cons: ['Token plumbing through push payloads and clients', 'Adds up to the wait timeout to p99'],
          when: 'When primary read capacity is the constraint.',
        },
        {
          name: 'Idempotent request + eject lagging replicas',
          how: `Client-generated request_id makes "Request" idempotent (duplicate creates return the existing trip); proxy ejects replicas with lag &gt; 1 s; chunk the batch job into small transactions.`,
          pros: ['Defense in depth: even stale reads can\'t create duplicates'],
          cons: ['Doesn\'t fix UI flicker alone'],
          when: 'Always; idempotency keys are non-negotiable on create endpoints.',
        },
      ],
      takeaway: `Replicas are for data whose readers tolerate staleness. For state machines driven by multiple actors, route by consistency class and carry a version token.`,
    })}
    ${c.scenario({
      title: 'Resharding without downtime (16 → 32 clusters)',
      severity: 'medium',
      context: `Trips are at 4,096 logical shards on 16 clusters; write load at peak is 70% of capacity and growing 4%/month. You have ~5 months before the cliff.`,
      symptoms: ['p99 write latency creeping up at peak', 'Disk at 65% on the largest clusters', 'Restore drill took 4 h (RTO is 1 h)'],
      rootCause: `Growth. Nothing is broken yet — this is the time to act; resharding under fire is how data gets lost.`,
      impact: `If postponed: an incident-driven migration during peak season with no rollback path.`,
      solutions: [
        {
          name: 'Move logical shards (no rehash)',
          how: `For each source cluster, move 128 of its 256 logical shards to a new cluster: CDC-replicate → backfill (version-guarded) → checksum + shadow reads → read cutover → 1–2 s write fence per logical shard → reverse replication for rollback. Do 8 shards in parallel per pair; 2 weeks total.`,
          pros: ['No application change', 'Per-shard rollback', 'Write pause per shard ~1 s'],
          cons: ['Orchestration tooling needed', 'Extra load during backfill (throttle on lag)'],
          when: 'Fixed logical shards exist (they should).',
        },
        {
          name: 'Split by rehash (if you didn\'t pre-shard)',
          how: `Change <code>hash mod 16</code> → <code>mod 32</code>: half the rows of every shard move. Requires double-reads during migration and is far riskier.`,
          pros: ['Possible without logical shards'],
          cons: ['Every shard participates', 'Long dual-read window', 'Easy to lose writes'],
          when: 'Only if you must — and then introduce logical shards in the same project.',
        },
      ],
      takeaway: `Choose L (logical shards) once, large (≥ 100× physical), and resharding becomes a routine, automatable data move.`,
    })}
    ${c.scenario({
      title: 'Hot shard: NYC on New Year\'s Eve',
      severity: 'high',
      context: `A regional "active trips by city" table is sharded by <code>city_id</code>. At 00:00 ET on NYE, NYC trip requests jump ~8× while the rest of the region is near its night trough.`,
      symptoms: ['One cluster at 100% with lock waits; the other 15 at 20%', 'NYC request p99 &gt; 5 s and timeouts; other cities fine', 'Autoscaling app pods makes it worse (more connections, more contention)'],
      rootCause: `City is a Zipfian, time-correlated key. All NYC writes serialize on one primary; adding app servers can't add primaries.`,
      impact: `The highest-revenue hour of the year fails in the highest-revenue city.`,
      solutions: [
        {
          name: 'Compound key: city + hash bucket',
          how: `<code>logical = hash(city_id, hash(trip_id) % B)</code> with B = 16–64 for big cities (B can be per-city via directory). City-scoped queries fan out to B shards instead of all.`,
          pros: ['Spreads the hot city', 'Keeps some locality'],
          cons: ['Re-keying migration', 'City queries now scatter to B'],
          when: 'Any data that must be city-scoped but has big cities.',
        },
        {
          name: 'Pre-planned isolation',
          how: `Before NYE: move NYC's logical shards to dedicated, larger hosts (directory override), raise pool limits there, freeze deploys and schema changes, run a load test at 10× NYC peak.`,
          pros: ['No code change', 'Calendar-driven'],
          cons: ['Doesn\'t fix an un-splittable single shard'],
          when: 'Known peaks (NYE, Halloween, concerts, sports finals).',
        },
        {
          name: 'Move hot ephemeral state out of the DB',
          how: `"Active trips by city" for dispatch dashboards is a derived view — compute it from the trip-events stream into an in-memory/Redis structure; keep the DB keyed by trip_id.`,
          pros: ['Removes the hotspot entirely'],
          cons: ['Eventual consistency for the dashboard'],
          when: 'When the city-keyed table is a read model, not the source of truth.',
        },
      ],
      takeaway: `If your shard key correlates with time-of-day and geography, your peak is someone else's trough — and one primary takes all of it.`,
    })}
    ${c.scenario({
      title: 'Connection storm after deploy exhausts max_connections',
      severity: 'high',
      context: `A deploy rolls 400 pods of the trips service in ~2 minutes. Each pod opens its full pool (20) eagerly at startup, and old pods hold connections until terminated.`,
      symptoms: ['<code>ERROR 1040: Too many connections</code>', 'Primary CPU spikes from thread creation + auth handshakes (TLS)', 'Health checks fail ⇒ pods restart ⇒ more connects (feedback loop)'],
      rootCause: `Old + new pods overlap: 2 × 400 × 20 = 16,000 connections vs max_connections = 5,000. Eager pool warmup synchronizes the thundering herd; readiness probes that query the DB amplify it.`,
      impact: `Full trip-service outage triggered by a routine deploy.`,
      solutions: [
        {
          name: 'Put a pooler in between',
          how: `ProxySQL / PgBouncer (or Vitess VTTablet) multiplexes 20K client connections onto ~200 backend connections; the DB never sees app pod count.`,
          pros: ['DB connection count independent of fleet size'],
          cons: ['Another hop (~0.1–0.3 ms)', 'Transaction pooling breaks session state'],
          when: 'Any fleet with &gt; ~1,000 client connections per DB.',
        },
        {
          name: 'Right-size and jitter pools',
          how: `Pool from Little's law (often 4–16, not 50); lazy open with jitter; <code>ConnMaxLifetime</code> with jitter; slower rollout (maxSurge 10%); readiness probe must not open new DB connections.`,
          code: { lang: 'yaml', title: 'Rollout pacing', code: `strategy:
  type: RollingUpdate
  rollingUpdate:
    maxSurge: 10%        # 40 new pods at a time, not 400
    maxUnavailable: 0
minReadySeconds: 20      # let pools settle before the next wave` },
          pros: ['Cheap', 'Removes synchronization'],
          cons: ['Slower deploys'],
          when: 'Always.',
        },
      ],
      takeaway: `Connections scale with your app fleet, but database capacity doesn't. Multiplex, size pools from Little's law, and pace rollouts.`,
    })}
    ${c.scenario({
      title: 'Cross-shard trip history query fans out to 4,096 shards',
      severity: 'medium',
      context: `"Your trips" screen runs <code>SELECT … WHERE rider_id=? ORDER BY requested_at DESC LIMIT 20</code> on every logical shard (trips are sharded by trip_id) and merges. It worked at 16 shards.`,
      symptoms: ['History p99 = 2–4 s (max of 4,096 latencies)', 'Every DB host shows high QPS of tiny index lookups', 'One slow cluster makes every history page slow'],
      rootCause: `Scatter-gather: p99 of the request ≈ p99.98 of single-shard latency; work per request grows linearly with shard count. At 20K history views/s × 4,096 = 82M shard queries/s.`,
      impact: `A non-critical screen consumes a large fraction of fleet capacity and degrades the critical path.`,
      solutions: [
        {
          name: 'Global secondary index by rider_id',
          how: `Maintain <code>rider_trips_idx(rider_id, requested_at, trip_id, summary…)</code> sharded by rider_id, fed from CDC; history = 1 shard read.`,
          pros: ['O(1) shards per request', 'Denormalized summary avoids N point reads'],
          cons: ['Seconds of index lag', 'Extra storage + pipeline to operate'],
          when: 'Any high-QPS query by a non-shard key.',
        },
        {
          name: 'Embed rider shard in trip_id',
          how: `Allocate trip_id with the rider's shard bits so trip and history colocate (Instagram-style IDs).`,
          pros: ['No index needed'],
          cons: ['Driver-side queries now scatter instead; ties trip placement to rider'],
          when: 'If rider access dominates every other non-id pattern.',
        },
      ],
      takeaway: `Fan-out must be bounded by design. Every high-QPS access path needs a single-shard answer — via the shard key or a global index.`,
    })}
  `;

  /* ------------------------------------------------------------------ */
  /* LAB 1: sharding simulator                                           */
  /* ------------------------------------------------------------------ */
  S.lab1 = () => `
    <h2>LIVE LAB 1: Sharding simulator — keys, hot shards, fan-out and live resharding</h2>
    <p>60 cities with Zipf-distributed trip volume write to a sharded trips store. Pick the shard key, the number of logical shards and physical clusters,
    and watch per-cluster write load (bars; dashed line = capacity of one primary, ${'10K'} writes/s) and storage. Then fix a hot cluster with a <b>live resharding</b> —
    online (CDC + backfill + verify + cutover) or naive (stop writes and copy).</p>
    <ol>
      <li>Key = <b>city</b>, NYE ×8: one cluster melts. Try <b>Split hottest cluster</b> — it barely helps: the hot load is <i>one</i> logical shard (NYC). Moving shards can't split a shard.</li>
      <li>Key = <b>city + hash bucket</b> with B = 16: NYC spreads over 16 logical shards (no single shard exceeds a primary any more); raise clusters to ~16 to absorb the total. City queries now fan out to ≤ 16 shards instead of all.</li>
      <li>Key = <b>trip_id hash</b> with L = 16 and P = 12: some clusters hold 2 logical shards, others 1 → 2× imbalance. L = 4,096 fixes it.</li>
      <li>Push the rate until clusters are ~90% and split online with backfill throttle 200 MB/s: the <i>source</i> overloads during backfill. Lower the throttle.</li>
      <li>Toggle the <b>global secondary index</b> and watch fan-out for history queries drop from "all" to 1.</li>
    </ol>
    ${c.lab(
      'Sharding & resharding simulator',
      'Bars = writes/s per physical cluster (colour = utilization), grey strip = storage. Hottest logical shard is outlined. Arrows animate data moving during resharding.',
      `<div class="controls">
         <label>Shard key <select id="ds-key">
           <option value="trip" selected>trip_id hash</option><option value="city">city_id</option>
           <option value="rider">rider_id hash</option><option value="cityb">city + hash bucket</option></select></label>
         <label>Logical shards <select id="ds-L"><option>16</option><option>64</option><option>256</option><option>1024</option><option selected>4096</option></select></label>
         <label>Physical clusters <input type="range" id="ds-P" min="2" max="24" value="8"> <b class="control-val mono" id="ds-Pv"></b></label>
         <label>Total writes/s <input type="range" id="ds-rate" min="5000" max="200000" step="1000" value="40000"> <b class="control-val mono" id="ds-ratev"></b></label>
       </div>
       <div class="controls">
         <label>City skew (Zipf s) <input type="range" id="ds-zipf" min="0.5" max="1.5" step="0.05" value="1.0"> <b class="control-val mono" id="ds-zipfv"></b></label>
         <label>Top city multiplier (NYE) <select id="ds-nye"><option value="1">×1 normal</option><option value="3">×3 Friday night</option><option value="8">×8 New Year's Eve</option></select></label>
         <label>Buckets per city (B) <input type="range" id="ds-B" min="1" max="64" value="16"> <b class="control-val mono" id="ds-Bv"></b></label>
         <label><input type="checkbox" id="ds-gidx"> Global secondary indexes (rider_id, driver_id)</label>
       </div>
       <div class="controls">
         <label>Resharding method <select id="ds-method"><option value="cdc">Online: CDC + backfill + verify + cutover</option><option value="dw">Online: app double-write (no version guard)</option><option value="naive">Naive: block writes, copy, flip</option></select></label>
         <label>Backfill throttle <input type="range" id="ds-thr" min="20" max="300" step="10" value="60"> <b class="control-val mono" id="ds-thrv"></b></label>
         <button class="btn btn-sm btn-primary" id="ds-split">Split hottest cluster</button>
         <button class="btn btn-sm btn-ghost" id="ds-resetmap">Reset shard map</button>
       </div>
       <div class="ds-phases" id="ds-phases"></div>
       <canvas class="ds-bars" id="ds-canvas"></canvas>
       ${c.stats([
         { label: 'Hottest cluster utilization', value: '–', id: 'ds-hot' },
         { label: 'Hottest logical shard (writes/s)', value: '–', id: 'ds-hls' },
         { label: 'Imbalance (max / mean cluster)', value: '–', id: 'ds-imb' },
         { label: 'Write p99 (estimate)', value: '–', id: 'ds-p99' },
         { label: 'Write error rate', value: '–', id: 'ds-err' },
       ])}
       <div class="ds-two">
         <div id="ds-fan"></div>
         <canvas class="ds-chart" id="ds-chart"></canvas>
       </div>
       <div id="ds-log" style="max-height:150px"></div>`
    )}
    ${c.callout('info', 'Model (so you can trust the numbers)', `Each primary sustains <b>10K writes/s</b> (CAP). Write p99 ≈ 4 ms / (1 − ρ) up to a 1 s timeout; above ρ = 1 the excess (1 − 1/ρ) fails.
      Global p99 is the latency at the 99th percentile of all writes (traffic-weighted across clusters). Storage assumes 8 TB total (hot trip data), proportional to write share.
      Backfill reads cost the source <code>throttle / 300 × 35%</code> of its capacity; verify adds 10% on the target; each cutover fences writes to the moving shards for ~2 s (shown as one bad minute in compressed time).
      Simulated time: 1 tick = 2 minutes.`)}
  `;

  function wireLab1(root, ctx) {
    const $ = (s) => root.querySelector(s);
    const CAP = 10000,
      NCITY = 60,
      TOTAL_TB = 8,
      TICK_MIN = 2;
    const log = sim.logger($('#ds-log'), { max: 60 });
    let map = null,
      hostCount = 0,
      lastLP = '';
    let rs = null; // active resharding
    const hist = { p99: [], err: [], hot: [] };
    let minute = 0;

    function cityRates() {
      const s = +$('#ds-zipf').value,
        R = +$('#ds-rate').value,
        nye = +$('#ds-nye').value;
      const w = [];
      let sum = 0;
      for (let i = 0; i < NCITY; i++) {
        w.push(1 / Math.pow(i + 1, s));
        sum += w[i];
      }
      return w.map((x, i) => (R * x * (i === 0 ? nye : 1)) / sum);
    }
    function logicalLoads() {
      const L = +$('#ds-L').value,
        key = $('#ds-key').value,
        B = +$('#ds-B').value;
      const rates = cityRates();
      const tot = rates.reduce((a, b) => a + b, 0);
      const ls = new Float64Array(L);
      if (key === 'trip' || key === 'rider') {
        for (let l = 0; l < L; l++) ls[l] = (tot / L) * (1 + 0.06 * ((sim.hash2(key + l) % 1000) / 1000 - 0.5));
      } else if (key === 'city') {
        rates.forEach((r, i) => (ls[sim.hash2('city-' + i) % L] += r));
      } else {
        // bucket b of a city lands at base + b·(L/B): buckets spread evenly around the logical space
        rates.forEach((r, i) => {
          const base = sim.hash2('city-' + i) % L,
            stride = Math.max(1, Math.floor(L / B));
          for (let b = 0; b < B; b++) ls[(base + b * stride) % L] += r / B;
        });
      }
      return { ls, tot, rates };
    }
    function ensureMap() {
      const L = +$('#ds-L').value,
        P = +$('#ds-P').value;
      const sig = L + '/' + P;
      if (sig === lastLP && map) return;
      lastLP = sig;
      map = new Int32Array(L);
      for (let l = 0; l < L; l++) map[l] = Math.floor((l * P) / L);
      hostCount = P;
      rs = null;
      renderPhases();
    }
    function compute() {
      ensureMap();
      const { ls, tot, rates } = logicalLoads();
      const H = hostCount;
      const load = new Float64Array(H),
        stor = new Float64Array(H),
        extra = new Float64Array(H),
        nls = new Int32Array(H),
        forcedErr = new Float64Array(H);
      for (let l = 0; l < ls.length; l++) {
        load[map[l]] += ls[l];
        stor[map[l]] += (ls[l] / tot) * TOTAL_TB;
        nls[map[l]]++;
      }
      let hotLs = 0;
      for (let l = 1; l < ls.length; l++) if (ls[l] > ls[hotLs]) hotLs = l;
      // resharding effects
      if (rs) {
        const movedLoad = rs.moved.reduce((a, l) => a + ls[l], 0);
        if (rs.phase === 'dw' || rs.phase === 'bf' || rs.phase === 'vf') {
          // target receives replicated writes for moved shards; source pays binlog reading
          extra[rs.dst] += movedLoad * (rs.method === 'dw' ? 1 : 0.6);
          extra[rs.src] += load[rs.src] * 0.05;
        }
        if (rs.phase === 'bf') extra[rs.src] += (rs.thr / 300) * 0.35 * CAP;
        if (rs.phase === 'vf') {
          extra[rs.dst] += 0.1 * CAP;
          extra[rs.src] += 0.05 * CAP;
        }
        if (rs.phase === 'co') forcedErr[rs.src] = load[rs.src] > 0 ? (movedLoad / load[rs.src]) * 0.5 : 0;
        if (rs.phase === 'copy') forcedErr[rs.src] = load[rs.src] > 0 ? movedLoad / load[rs.src] : 0;
      }
      const hosts = [];
      let errW = 0;
      for (let h = 0; h < H; h++) {
        const offered = load[h] + extra[h];
        const rho = offered / CAP;
        let p99 = rho < 0.995 ? Math.min(1000, 4 / (1 - rho)) : 1000;
        let err = rho > 1 ? 1 - 1 / rho : 0;
        err = Math.min(1, err + forcedErr[h] * (1 - err));
        if (forcedErr[h] > 0) p99 = Math.max(p99, rs && rs.phase === 'co' ? 2000 : 1000);
        errW += err * load[h];
        hosts.push({ h, load: load[h], extra: extra[h], rho, p99, err, stor: stor[h], nls: nls[h] });
      }
      // traffic-weighted global p99: walk hosts from slowest until 1% of traffic covered
      const sorted = hosts.slice().sort((a, b) => b.p99 - a.p99);
      let acc = 0,
        gp99 = 4;
      for (const x of sorted) {
        acc += x.load / tot;
        if (acc >= 0.01) {
          gp99 = x.p99;
          break;
        }
      }
      const used = hosts.filter((x) => x.nls > 0);
      const mean = used.reduce((a, x) => a + x.load, 0) / Math.max(1, used.length);
      const hot = hosts.reduce((a, x) => (x.rho > a.rho ? x : a), hosts[0]);
      const pendingDst = rs && rs.phase !== 'done' && nls[rs.dst] === 0 ? 1 : 0;
      return { ls, tot, rates, hosts, hot, hotLs, hotLsLoad: ls[hotLs], gp99, err: errW / tot, imb: hot.load / Math.max(1, mean), idle: H - used.length - pendingDst };
    }

    function fanoutTable(m) {
      const key = $('#ds-key').value,
        L = +$('#ds-L').value,
        B = Math.min(+$('#ds-B').value, L),
        gidx = $('#ds-gidx').checked;
      const H = m.hosts.filter((x) => x.nls > 0).length;
      const all = `all ${sim.fmt(L)} logical / ${H} clusters`;
      const hostsOf = (lsList) => new Set(lsList.map((l) => map[l])).size;
      const base0 = sim.hash2('city-0') % L,
        stride = Math.max(1, Math.floor(L / B));
      const bucketsHosts = hostsOf(Array.from({ length: B }, (_, b) => (base0 + b * stride) % L));
      const one = '1';
      const idx = '1 (index shard) + point reads';
      const rows = {
        trip: [one, gidx ? idx : all, gidx ? idx : all, all],
        city: ['1 (city encoded in id)', gidx ? idx : all, '1 (driver\'s city)', '1'],
        rider: ['1 (rider bits in id)', '1', gidx ? idx : all, all],
        cityb: ['1 (city+bucket in id)', gidx ? idx : all, gidx ? idx : `${B} buckets / ${bucketsHosts} clusters`, `${B} buckets / ${bucketsHosts} clusters`],
      }[key];
      const cls = (v) => (v.startsWith('all') ? 'fa' : v.startsWith('1') ? 'f1' : 'fm');
      const names = ['Get / CAS trip by id', 'Rider trip history', 'Driver earnings / trips', 'Active trips in a city'];
      $('#ds-fan').innerHTML =
        `<table class="ds-fan"><thead><tr><th>Access pattern</th><th>Shards touched</th></tr></thead><tbody>` +
        names.map((n, i) => `<tr><td>${n}</td><td class="${cls(rows[i])}">${rows[i]}</td></tr>`).join('') +
        `</tbody></table><div class="small muted">Scatter-gather p99 ≈ single-shard p(1 − 1%/k): at k = 4,096 that's the p99.9998 — dominated by the slowest cluster.</div>`;
    }

    const PHASES = {
      cdc: [['dw', 'Start CDC replication'], ['bf', 'Backfill'], ['vf', 'Verify (checksum + shadow reads)'], ['co', 'Cut over (fence ~2 s/shard)'], ['done', 'Done']],
      dw: [['dw', 'Start app double-write'], ['bf', 'Backfill'], ['vf', 'Verify (checksum + shadow reads)'], ['co', 'Cut over (fence ~2 s/shard)'], ['done', 'Done']],
      naive: [['copy', 'Block writes + copy'], ['done', 'Done']],
    };
    function renderPhases() {
      const el = $('#ds-phases');
      if (!rs) {
        el.innerHTML = '<span class="small muted">No resharding in progress. Press "Split hottest cluster".</span>';
        return;
      }
      const list = PHASES[rs.method];
      const idx = list.findIndex((p) => p[0] === rs.phase);
      el.innerHTML = list
        .map((p, i) => {
          const pct = i < idx ? 100 : i === idx ? Math.round(rs.prog * 100) : 0;
          return `<div class="ds-phase ${i < idx || rs.phase === 'done' ? 'done' : i === idx ? 'on' : ''}">${i + 1}. ${p[1]}<div class="ds-prog"><div style="width:${pct}%"></div></div></div>`;
        })
        .join('');
    }

    function startSplit() {
      if (rs && rs.phase !== 'done') {
        log.log('A resharding is already in progress.', 'warn');
        return;
      }
      const m = compute();
      const src = m.hot.h;
      const mine = [];
      for (let l = 0; l < map.length; l++) if (map[l] === src) mine.push(l);
      if (mine.length < 2) {
        log.log(`Cluster ${src} holds a single logical shard — nothing to move. You must increase logical shards (a rehash) or change the key.`, 'err');
        return;
      }
      if (hostCount >= 32) {
        log.log('Cluster limit reached in this simulator (32).', 'warn');
        return;
      }
      // greedy balance: heaviest first, put on lighter side
      mine.sort((a, b) => m.ls[b] - m.ls[a]);
      let stay = 0,
        go = 0;
      const moved = [];
      for (const l of mine) {
        if (go < stay) {
          moved.push(l);
          go += m.ls[l];
        } else stay += m.ls[l];
      }
      const dst = hostCount;
      hostCount++;
      const gb = moved.reduce((a, l) => a + (m.ls[l] / m.tot) * TOTAL_TB * 1024, 0);
      const method = $('#ds-method').value;
      rs = { src, dst, moved, gb, method, phase: PHASES[method][0][0], prog: 0, t0: minute, copied: 0, mism: 0, thr: +$('#ds-thr').value };
      log.log(
        `Split cluster ${src} → new cluster ${dst}: moving ${moved.length} of ${mine.length} logical shards (${sim.fmt(go)} of ${sim.fmt(go + stay)} writes/s, ${sim.fmt(Math.round(gb))} GB).` +
          (m.ls[mine[0]] > 0.6 * (go + stay) ? ` <b>Note:</b> logical shard ${mine[0]} alone carries ${Math.round((100 * m.ls[mine[0]]) / (go + stay))}% of this cluster — moving shards can't split it.` : ''),
        'info'
      );
      renderPhases();
    }

    function stepReshard() {
      if (!rs || rs.phase === 'done') return;
      rs.thr = +$('#ds-thr').value;
      const MBmin = rs.thr * 60 * TICK_MIN;
      if (rs.phase === 'dw') {
        rs.prog += TICK_MIN / 6;
        if (rs.prog >= 1) next('bf', `Replication stream running (${rs.method === 'cdc' ? 'binlog position recorded; ordered, includes deletes' : 'app writes to both; partial failures can diverge'}). Backfill starts at ${rs.thr} MB/s.`);
      } else if (rs.phase === 'bf') {
        rs.copied += MBmin / 1024;
        rs.prog = Math.min(1, rs.copied / Math.max(0.001, rs.gb));
        if (rs.method === 'dw') rs.mism += Math.round((MBmin / 1024) * 40 * Math.random());
        if (rs.prog >= 1) next('vf', `Backfill complete: ${sim.fmt(Math.round(rs.gb))} GB in ${minute - rs.t0} min. Verifying checksums per chunk…`);
      } else if (rs.phase === 'vf') {
        rs.prog += (rs.method === 'dw' && rs.mism > 0 ? 1 / 40 : 1 / 15) * TICK_MIN;
        if (rs.prog >= 1) {
          if (rs.method === 'dw')
            log.log(`Verify found <b>${sim.fmt(rs.mism)}</b> mismatched rows (backfill overwrote newer double-written rows; failed second writes). Repaired from source before cutover — this is why you version-guard and prefer CDC.`, 'warn');
          next('co', 'Shadow reads clean. Fencing writes per logical shard and flipping the shard map version…');
        }
      } else if (rs.phase === 'co') {
        rs.prog += 1;
        if (rs.prog >= 1) finish();
      } else if (rs.phase === 'copy') {
        rs.copied += MBmin / 1024;
        rs.prog = Math.min(1, rs.copied / Math.max(0.001, rs.gb));
        if (rs.prog >= 1) finish();
      }
      renderPhases();
    }
    function next(phase, msg) {
      rs.phase = phase;
      rs.prog = 0;
      log.log(`t+${minute - rs.t0} min: ${msg}`, 'info');
    }
    function finish() {
      for (const l of rs.moved) map[l] = rs.dst;
      const dur = minute - rs.t0;
      if (rs.method === 'naive') log.log(`Copy done after ${dur} min. Writes to ${rs.moved.length} logical shards were <b>rejected for ${dur} minutes</b> — that's an outage for those trips.`, 'err');
      else log.log(`Cutover complete after ${dur} min. Write fence ≈ ${rs.moved.length > 64 ? 'a few seconds per batch' : '~2 s per shard'}; no rows lost; old copy kept for rollback.`, 'ok');
      rs.phase = 'done';
      rs.prog = 1;
    }

    function draw(m) {
      const P = sim.prepCanvas($('#ds-canvas'));
      if (!P) return;
      const { ctx: g, w, h } = P;
      g.clearRect(0, 0, w, h);
      const H = m.hosts.length;
      const padL = 46,
        padB = 34,
        padT = 22;
      const plotW = w - padL - 10,
        plotH = h - padB - padT;
      const yMax = Math.max(CAP * 1.4, ...m.hosts.map((x) => x.load + x.extra)) * 1.05;
      const y = (v) => padT + plotH - (v / yMax) * plotH;
      g.font = '11px ui-monospace, monospace';
      g.fillStyle = sim.colors.muted;
      for (let k = 0; k <= 4; k++) {
        const v = (yMax * k) / 4;
        g.fillText(sim.fmt(v), 4, y(v) + 4);
        g.strokeStyle = 'rgba(128,128,128,0.15)';
        g.beginPath();
        g.moveTo(padL, y(v));
        g.lineTo(w - 10, y(v));
        g.stroke();
      }
      const colW = plotW / H;
      const bw = Math.max(4, colW * 0.6);
      const maxStor = Math.max(1, ...m.hosts.map((x) => x.stor));
      const t = Date.now() / 1000;
      m.hosts.forEach((x, i) => {
        const x0 = padL + i * colW + (colW - bw) / 2;
        const col = x.rho > 1 ? sim.colors.miss : x.rho > 0.8 ? sim.colors.warn : sim.colors.hit;
        const flash = x.rho > 1 && Math.floor(t * 3) % 2 === 0;
        g.fillStyle = col;
        g.globalAlpha = flash ? 0.55 : 0.9;
        g.fillRect(x0, y(x.load), bw * 0.78, y(0) - y(x.load));
        g.globalAlpha = 0.45;
        if (x.extra > 0) g.fillRect(x0, y(x.load + x.extra), bw * 0.78, y(x.load) - y(x.load + x.extra));
        g.globalAlpha = 1;
        // storage strip
        g.fillStyle = sim.colors.muted;
        const sh = (x.stor / maxStor) * plotH * 0.5;
        g.fillRect(x0 + bw * 0.82, padT + plotH - sh, bw * 0.18, sh);
        // hottest logical shard outline
        if (map[m.hotLs] === x.h) {
          g.strokeStyle = sim.colors.text;
          g.lineWidth = 1.5;
          g.strokeRect(x0, y(m.hotLsLoad), bw * 0.78, y(0) - y(m.hotLsLoad));
        }
        g.fillStyle = sim.colors.text;
        g.textAlign = 'center';
        if (colW > 22 || i % 2 === 0) g.fillText(String(x.h), x0 + bw / 2, h - padB + 13);
        if (colW > 34) g.fillText(Math.round(x.rho * 100) + '%', x0 + bw / 2, Math.max(12, y(x.load + x.extra) - 4));
        g.textAlign = 'left';
      });
      // capacity line
      g.strokeStyle = sim.colors.miss;
      g.setLineDash([6, 4]);
      g.beginPath();
      g.moveTo(padL, y(CAP));
      g.lineTo(w - 10, y(CAP));
      g.stroke();
      g.setLineDash([]);
      g.fillStyle = sim.colors.miss;
      g.fillText('capacity of one primary (10K/s)', padL + 4, y(CAP) - 4);
      g.fillStyle = sim.colors.muted;
      g.fillText('cluster →   (grey strip = storage share; outlined = hottest logical shard; translucent = resharding overhead)', padL, h - 6);
      // moving-data arrow during resharding
      if (rs && rs.phase !== 'done') {
        const xs = padL + rs.src * colW + colW / 2,
          xd = padL + rs.dst * colW + colW / 2;
        const ya = padT + 8;
        g.strokeStyle = sim.colors.accent;
        g.lineWidth = 2;
        g.beginPath();
        g.moveTo(xs, y(0) - 4);
        g.quadraticCurveTo((xs + xd) / 2, ya, xd, y(0) - 4);
        g.stroke();
        for (let k = 0; k < 4; k++) {
          const u = (t * 0.6 + k / 4) % 1;
          const px = (1 - u) * (1 - u) * xs + 2 * (1 - u) * u * ((xs + xd) / 2) + u * u * xd;
          const py = (1 - u) * (1 - u) * (y(0) - 4) + 2 * (1 - u) * u * ya + u * u * (y(0) - 4);
          g.fillStyle = rs.phase === 'copy' ? sim.colors.miss : sim.colors.accent;
          g.beginPath();
          g.arc(px, py, 3.5, 0, Math.PI * 2);
          g.fill();
        }
        g.lineWidth = 1;
      }
    }

    function stats(m) {
      const set = (id, v, tone) => {
        const el = root.querySelector('#' + id);
        if (!el) return;
        el.querySelector('.stat-value').textContent = v;
        el.className = 'stat' + (tone ? ' stat-' + tone : '');
      };
      set('ds-hot', `#${m.hot.h}: ${Math.round(m.hot.rho * 100)}%`, m.hot.rho > 1 ? 'bad' : m.hot.rho > 0.8 ? 'warn' : 'good');
      set('ds-hls', `${sim.fmt(Math.round(m.hotLsLoad))}/s (${Math.round((100 * m.hotLsLoad) / CAP)}% of a host)`, m.hotLsLoad > CAP ? 'bad' : m.hotLsLoad > 0.5 * CAP ? 'warn' : 'good');
      set('ds-imb', `${m.imb.toFixed(2)}×${m.idle ? ` (${m.idle} idle)` : ''}`, m.imb > 1.5 || m.idle ? 'bad' : m.imb > 1.15 ? 'warn' : 'good');
      set('ds-p99', sim.fmtMs(m.gp99), m.gp99 > 200 ? 'bad' : m.gp99 > 30 ? 'warn' : 'good');
      set('ds-err', sim.pct(m.err), m.err > 0.01 ? 'bad' : m.err > 0 ? 'warn' : 'good');
    }

    let lastAlert = '';
    function refresh(record) {
      $('#ds-Pv').textContent = $('#ds-P').value;
      $('#ds-ratev').textContent = sim.fmt(+$('#ds-rate').value);
      $('#ds-zipfv').textContent = (+$('#ds-zipf').value).toFixed(2);
      $('#ds-Bv').textContent = $('#ds-B').value;
      $('#ds-thrv').textContent = $('#ds-thr').value + ' MB/s';
      const m = compute();
      stats(m);
      fanoutTable(m);
      draw(m);
      const alert = m.hotLsLoad > CAP ? 'ls' : m.hot.rho > 1 ? 'host' : '';
      if (alert && alert !== lastAlert)
        log.log(
          alert === 'ls'
            ? `HOT SHARD: logical shard ${m.hotLs} alone needs ${sim.fmt(m.hotLsLoad)} writes/s &gt; one primary. Only a key change (or moving the state out of the DB) fixes this.`
            : `HOT CLUSTER: cluster ${m.hot.h} at ${Math.round(m.hot.rho * 100)}% — rebalance logical shards or add clusters.`,
          'err'
        );
      lastAlert = alert;
      if (record) {
        hist.p99.push(m.gp99);
        hist.err.push(m.err * 100);
        hist.hot.push(Math.min(200, m.hot.rho * 100));
        for (const k in hist) if (hist[k].length > 180) hist[k].shift();
        sim.lineChart($('#ds-chart'), {
          series: [
            { name: 'write p99 (ms, ÷10)', color: sim.colors.warn, data: hist.p99.map((v) => v / 10) },
            { name: 'error %', color: sim.colors.miss, data: hist.err },
            { name: 'hottest cluster %', color: sim.colors.accent, data: hist.hot },
          ],
          yMax: 200,
          xLabel: 'simulated minutes',
        });
      }
    }

    root.querySelectorAll('#ds-key,#ds-L,#ds-P,#ds-rate,#ds-zipf,#ds-nye,#ds-B,#ds-gidx,#ds-thr,#ds-method').forEach((el) => {
      el.addEventListener('input', () => refresh(false));
      el.addEventListener('change', () => refresh(false));
    });
    $('#ds-split').addEventListener('click', () => {
      startSplit();
      refresh(false);
    });
    $('#ds-resetmap').addEventListener('click', () => {
      lastLP = '';
      map = null;
      log.log('Shard map reset to contiguous ranges.', 'info');
      refresh(false);
    });
    ctx.interval(() => {
      minute += TICK_MIN;
      stepReshard();
      refresh(true);
    }, 150);
    renderPhases();
    refresh(true);
  }

  /* ------------------------------------------------------------------ */
  /* LAB 2: replication lag & read-your-writes                           */
  /* ------------------------------------------------------------------ */
  S.lab2 = () => `
    <h2>LIVE LAB 2: Replication lag, the trip state machine and read-your-writes</h2>
    <p>120 simulated riders (each standing for 200 real ones) move through <code>REQUESTED → ACCEPTED → ARRIVING → ARRIVED → IN_PROGRESS → COMPLETED</code>.
    The rider writes <code>REQUESTED</code>; every other transition is written by the driver/dispatch and announced to the rider by a push (100–300 ms).
    After every write ack or push, the app re-reads the trip, and it polls every 2 s. Choose where reads go and watch what riders experience.</p>
    <ol>
      <li><b>Any replica</b>, lag 300 ms: a steady trickle of "no active trip" and "state went backwards". Turn lag to 0 — they vanish. Lag is the whole story.</li>
      <li><b>Pinned replica</b>: "backwards" disappears (monotonic reads), "no active trip" and stale-after-push remain (no read-your-writes).</li>
      <li><b>Primary only</b>: zero anomalies, but the primary is &gt; 100% — reads outnumber writes ~6:1, and the primary also takes all the writes.</li>
      <li><b>RYW via GTID wait</b>: zero anomalies. With 300 ms lag and a 50 ms timeout, many push-triggered reads fall back to the primary (watch its utilization); drop lag to 50 ms and almost none do; or raise the timeout to 400 ms — primary load falls, read p99 rises. That's the trade-off.</li>
      <li>Still on RYW, press <b>Batch job</b> (replica B lag → ~6 s): B is ejected (lag &gt; 1 s), its sessions move to replica A, and riders see no anomalies. Switch to <b>Any replica</b> and press it again.</li>
      <li>Turn on <b>idempotency key on Request</b> and compare duplicate dispatches under "any replica".</li>
    </ol>
    ${c.lab(
      'Replication lag & read-your-writes',
      'Timeline (last 8 s, now at the right). Ticks = commits on the primary; shaded = what each replica has applied. Dots = reads where they were served: green fresh, yellow behind-primary (unnoticed), red user-visible anomaly.',
      `<div class="controls">
         <label>Read routing <select id="dr-pol">
           <option value="any" selected>Any replica (random)</option><option value="pin">Pinned replica per session</option>
           <option value="primary">Primary only</option><option value="window">Primary for 5 s after a write/push</option>
           <option value="ryw">RYW: GTID wait on pinned replica, then primary</option></select></label>
         <label>Base replica lag <input type="range" id="dr-lag" min="0" max="3000" step="50" value="300"> <b class="control-val mono" id="dr-lagv"></b></label>
         <label>GTID wait timeout <input type="range" id="dr-to" min="5" max="500" step="5" value="50"> <b class="control-val mono" id="dr-tov"></b></label>
       </div>
       <div class="row">
         <label class="small"><input type="checkbox" id="dr-idem"> Idempotency key on "Request"</label>
         <button class="btn btn-sm btn-danger" id="dr-spike">Batch job on replica B (+6 s lag for 10 s)</button>
         <button class="btn btn-sm btn-ghost" id="dr-reset">Reset counters</button>
       </div>
       <canvas class="ds-anim" id="dr-canvas"></canvas>
       ${c.stats([
         { label: 'Reads behind primary', value: '–', id: 'dr-stale' },
         { label: '"No active trip" after requesting', value: '–', id: 'dr-nf' },
         { label: 'State went backwards', value: '–', id: 'dr-back' },
         { label: 'Stale after push', value: '–', id: 'dr-sap' },
         { label: 'Duplicate dispatches', value: '–', id: 'dr-dup' },
         { label: 'Primary utilization (avg since reset)', value: '–', id: 'dr-prim' },
         { label: 'Read p99', value: '–', id: 'dr-p99' },
       ])}
       <canvas class="ds-chart" id="dr-chart"></canvas>
       <div id="dr-log" style="max-height:130px"></div>`
    )}
    ${c.callout('info', 'Model', `Scale ×200 per simulated rider. Primary capacity 12K queries/s (writes + reads), each replica 15K/s (estimates). Read latency: 2 ms on a healthy node, ×1/(1−ρ) as load rises, plus any GTID wait.
      Replica A lag ≈ 0.7 × base, replica B ≈ 1.3 × base, each with ±25% jitter; a replica's applied position never goes backwards. Without an idempotency key, 30% of riders who see "no active trip" tap Request again → a duplicate dispatch.`)}
  `;

  function wireLab2(root, ctx) {
    const $ = (s) => root.querySelector(s);
    const STATES = ['REQUESTED', 'ACCEPTED', 'ARRIVING', 'ARRIVED', 'IN_PROGRESS', 'COMPLETED'];
    const NR = 120,
      SCALE = 200,
      PCAP = 12000,
      RCAP = 15000,
      WIN = 8000,
      DT = 50;
    const rand = sim.rng(11);
    const log = sim.logger($('#dr-log'), { max: 50 });
    let now = 0;
    let riders, applied, commits, reads, cnt, series, spikeUntil, lagNow, pending, winStats;
    const exp = (m) => -Math.log(1 - rand()) * m;

    function resetAll() {
      riders = Array.from({ length: NR }, (_, i) => ({
        i,
        trip: 0,
        versions: [], // {v, t}
        nextT: rand() * 6000,
        known: -1,
        knownT: 0,
        seen: -1,
        lastWriteOrPush: -1e9,
        replica: i % 2,
        nextPoll: rand() * 2000,
        idle: true,
      }));
      applied = [0, 0];
      commits = [];
      reads = [];
      pending = [];
      spikeUntil = 0;
      lagNow = [0, 0];
      resetCounters();
      series = { stale: [], anom: [], lagA: [], lagB: [] };
    }
    function resetCounters() {
      cnt = { t0: now, reads: 0, behind: 0, nf: 0, back: 0, sap: 0, dup: 0, dupPrevented: 0, primReads: 0, writes: 0, lat: [] };
      winStats = { t0: now, reads: 0, primReads: 0, writes: 0, behind: 0, anom: 0 };
    }

    function lagFor(r) {
      const base = +$('#dr-lag').value * (r === 0 ? 0.7 : 1.3);
      let l = base * (0.75 + 0.5 * rand());
      if (r === 1 && now < spikeUntil) l += 6000 * Math.min(1, (spikeUntil - now) / 4000 + 0.3);
      return l;
    }
    function visible(rd, r, minPos) {
      // latest version committed at or before the replica's applied position (or the position it waited for)
      const pos = Math.max(applied[r], minPos || 0);
      let v = -1;
      for (const x of rd.versions) if (x.t <= pos) v = x.v;
      return v;
    }
    function versionT(rd, v) {
      const x = rd.versions.find((y) => y.v === v);
      return x ? x.t : 0;
    }
    function latestPrimary(rd) {
      return rd.versions.length ? rd.versions[rd.versions.length - 1].v : -1;
    }
    function nodeLat(rho) {
      return rho < 0.98 ? 2 / (1 - rho) : 500;
    }

    function write(rd) {
      if (rd.idle) {
        rd.trip++;
        rd.versions = [{ v: 0, t: now }];
        rd.idle = false;
        rd.known = 0; // own write: the app knows it requested
        rd.knownT = now;
        rd.seen = -1;
        rd.lastWriteOrPush = now;
        pending.push({ at: now + 30, rd, why: 'ack', trip: rd.trip });
      } else {
        const v = latestPrimary(rd) + 1;
        rd.versions.push({ v, t: now });
        // push notification to the rider carries the new state (and its GTID)
        pending.push({ at: now + 100 + rand() * 200, rd, why: 'push', v, t: now, trip: rd.trip });
      }
      commits.push(now);
      cnt.writes++;
      winStats.writes++;
      const last = latestPrimary(rd);
      if (last >= STATES.length - 1) {
        rd.idle = true;
        rd.nextT = now + 3000 + exp(4000);
      } else rd.nextT = now + exp(last === 0 ? 2500 : 5000);
    }

    function doRead(rd, why) {
      const pol = $('#dr-pol').value;
      const rhoP = curRho.p,
        rhoR = curRho.r;
      let node; // 'P', 0, 1
      let lat = 0,
        waitPos = 0;
      if (pol === 'primary') node = 'P';
      else if (pol === 'window') node = now - rd.lastWriteOrPush < 5000 ? 'P' : Math.floor(rand() * 2);
      else if (pol === 'pin') node = rd.replica;
      else if (pol === 'any') node = Math.floor(rand() * 2);
      else {
        // pinned replica, unless it is ejected for lag > 1 s (then use the other one)
        let r = rd.replica;
        if (lagNow[r] > 1000 && lagNow[1 - r] < lagNow[r]) r = 1 - r;
        // token = GTID of the newest state this client has written, been pushed, or already seen
        const token = Math.max(rd.known >= 0 ? rd.knownT : 0, rd.seen >= 0 ? versionT(rd, rd.seen) : 0);
        const need = token - applied[r];
        const to = +$('#dr-to').value;
        if (need <= 0) node = r;
        else if (need <= to) {
          node = r;
          lat += need;
          waitPos = token;
        } else {
          node = 'P';
          lat += to;
        }
      }
      let v;
      if (node === 'P') {
        v = latestPrimary(rd);
        lat += nodeLat(rhoP);
        cnt.primReads++;
        winStats.primReads++;
      } else {
        v = visible(rd, node, waitPos);
        lat += nodeLat(rhoR);
      }
      if (rd.idle && rd.versions.length) v = Math.min(v, latestPrimary(rd));
      cnt.reads++;
      winStats.reads++;
      cnt.lat.push(lat);
      if (cnt.lat.length > 4000) cnt.lat.splice(0, 2000);
      const truth = latestPrimary(rd);
      let kind = 'ok';
      if (v < truth) {
        cnt.behind++;
        winStats.behind++;
        kind = 'behind';
      }
      if (rd.known >= 0 && v < rd.known) {
        if (v < 0 && rd.known === 0 && why !== 'poll-old') {
          cnt.nf++;
          kind = 'anom';
          if ($('#dr-idem').checked) cnt.dupPrevented += rand() < 0.3 ? 1 : 0;
          else if (rand() < 0.3) {
            cnt.dup++;
            if (cnt.dup <= 3 || cnt.dup % 25 === 0) log.log(`Rider ${rd.i} saw "no active trip" ${Math.round(now - rd.knownT)} ms after requesting → tapped Request again → <b>second driver dispatched</b>.`, 'err');
          }
        } else if (rd.seen >= 0 && v < rd.seen) {
          cnt.back++;
          kind = 'anom';
        } else {
          cnt.sap++;
          kind = 'anom';
        }
      } else if (rd.seen >= 0 && v < rd.seen) {
        cnt.back++;
        kind = 'anom';
      }
      if (kind === 'anom') winStats.anom++;
      rd.seen = Math.max(rd.seen, v);
      if (reads.length > 500) reads.splice(0, 100);
      reads.push({ t: now, node, kind });
    }

    let curRho = { p: 0, r: 0 };
    function tick() {
      now += DT;
      for (let r = 0; r < 2; r++) {
        lagNow[r] = lagFor(r);
        applied[r] = Math.max(applied[r], now - lagNow[r]);
      }
      for (const rd of riders) {
        if (now >= rd.nextT) write(rd);
        if (now >= rd.nextPoll) {
          rd.nextPoll = now + 2000;
          if (!rd.idle || rd.versions.length) pending.push({ at: now, rd, why: 'poll', trip: rd.trip });
        }
      }
      pending.sort((a, b) => a.at - b.at);
      while (pending.length && pending[0].at <= now) {
        const e = pending.shift();
        if (e.trip !== e.rd.trip) continue;
        if (e.why === 'push') {
          if (e.v > e.rd.known) {
            e.rd.known = e.v;
            e.rd.knownT = e.t;
          }
          e.rd.lastWriteOrPush = now;
        }
        doRead(e.rd, e.why);
      }
      while (commits.length && commits[0] < now - WIN) commits.shift();
      // utilization from the last second of activity (scaled)
      const span = Math.max(1, now - winStats.t0) / 1000;
      if (span >= 1) {
        const wps = (winStats.writes / span) * SCALE,
          prps = (winStats.primReads / span) * SCALE,
          rrps = ((winStats.reads - winStats.primReads) / span) * SCALE;
        curRho = { p: (wps + prps) / PCAP, r: rrps / 2 / RCAP };
        series.stale.push(winStats.reads ? (100 * winStats.behind) / winStats.reads : 0);
        series.anom.push(winStats.reads ? (100 * winStats.anom) / winStats.reads : 0);
        series.lagA.push(lagNow[0] / 100);
        series.lagB.push(lagNow[1] / 100);
        for (const k in series) if (series[k].length > 120) series[k].shift();
        winStats = { t0: now, reads: 0, primReads: 0, writes: 0, behind: 0, anom: 0 };
        sim.lineChart($('#dr-chart'), {
          series: [
            { name: 'reads behind primary %', color: sim.colors.warn, data: series.stale },
            { name: 'user-visible anomalies %', color: sim.colors.miss, data: series.anom },
            { name: 'lag A (×100 ms)', color: sim.colors.accent, data: series.lagA },
            { name: 'lag B (×100 ms)', color: sim.colors.muted, data: series.lagB },
          ],
          yMax: Math.max(20, ...series.stale, ...series.lagB) * 1.1,
          xLabel: 'seconds',
        });
        updateStats();
      }
    }

    function updateStats() {
      const set = (id, v, tone) => {
        const el = root.querySelector('#' + id);
        if (!el) return;
        el.querySelector('.stat-value').textContent = v;
        el.className = 'stat' + (tone ? ' stat-' + tone : '');
      };
      const b = cnt.reads ? cnt.behind / cnt.reads : 0;
      set('dr-stale', sim.pct(b), b > 0.05 ? 'bad' : b > 0.005 ? 'warn' : 'good');
      set('dr-nf', sim.fmt(cnt.nf), cnt.nf ? 'bad' : 'good');
      set('dr-back', sim.fmt(cnt.back), cnt.back ? 'bad' : 'good');
      set('dr-sap', sim.fmt(cnt.sap), cnt.sap ? 'bad' : 'good');
      set('dr-dup', $('#dr-idem').checked ? `${cnt.dup} (${cnt.dupPrevented} prevented)` : sim.fmt(cnt.dup), cnt.dup ? 'bad' : 'good');
      const el = Math.max(1, now - cnt.t0) / 1000;
      const pu = ((cnt.writes + cnt.primReads) / el) * SCALE / PCAP; // average since last reset
      set('dr-prim', Math.round(pu * 100) + '%', pu > 1 ? 'bad' : pu > 0.75 ? 'warn' : 'good');
      const L = cnt.lat.slice().sort((x, y) => x - y);
      const p99 = L.length ? L[Math.floor(L.length * 0.99)] : 0;
      set('dr-p99', sim.fmtMs(p99), p99 > 200 ? 'bad' : p99 > 50 ? 'warn' : 'good');
    }

    function draw() {
      const P = sim.prepCanvas($('#dr-canvas'));
      if (!P) return;
      const { ctx: g, w, h } = P;
      g.clearRect(0, 0, w, h);
      const padL = 110,
        padR = 12;
      const rows = [
        { name: 'Primary', y: 50, key: 'P' },
        { name: 'Replica A', y: 140, key: 0 },
        { name: 'Replica B', y: 230, key: 1 },
      ];
      const x = (t) => padL + ((t - (now - WIN)) / WIN) * (w - padL - padR);
      g.font = '12px ui-monospace, monospace';
      rows.forEach((row) => {
        g.fillStyle = sim.colors.text;
        g.fillText(row.name, 10, row.y + 4);
        if (row.key !== 'P') {
          g.fillStyle = sim.colors.muted;
          g.fillText('lag ' + sim.fmtMs(lagNow[row.key]), 10, row.y + 20);
          // applied region
          const ax = Math.max(padL, Math.min(w - padR, x(applied[row.key])));
          g.fillStyle = 'rgba(56,189,248,0.18)';
          g.fillRect(padL, row.y - 26, ax - padL, 52);
          g.strokeStyle = sim.colors.accent;
          g.beginPath();
          g.moveTo(ax, row.y - 28);
          g.lineTo(ax, row.y + 28);
          g.stroke();
          // unapplied gap
          g.fillStyle = 'rgba(248,113,113,0.12)';
          g.fillRect(ax, row.y - 26, w - padR - ax, 52);
        } else {
          g.fillStyle = 'rgba(52,211,153,0.12)';
          g.fillRect(padL, row.y - 26, w - padL - padR, 52);
        }
        g.strokeStyle = 'rgba(128,128,128,0.35)';
        g.beginPath();
        g.moveTo(padL, row.y);
        g.lineTo(w - padR, row.y);
        g.stroke();
      });
      // commit ticks on primary
      g.strokeStyle = sim.colors.hit;
      for (const t of commits) {
        const cx = x(t);
        g.beginPath();
        g.moveTo(cx, 50 - 10);
        g.lineTo(cx, 50 + 10);
        g.stroke();
      }
      // reads as dots
      for (const r of reads) {
        if (r.t < now - WIN) continue;
        const row = r.node === 'P' ? rows[0] : rows[1 + r.node];
        const jitter = ((sim.hash2(String(r.t) + r.kind) % 40) - 20) * 0.9;
        g.fillStyle = r.kind === 'anom' ? sim.colors.miss : r.kind === 'behind' ? sim.colors.warn : sim.colors.hit;
        g.beginPath();
        g.arc(x(r.t), row.y + jitter, r.kind === 'anom' ? 4 : 2.5, 0, Math.PI * 2);
        g.fill();
      }
      g.fillStyle = sim.colors.muted;
      g.fillText('← 8 s ago', padL, h - 8);
      g.fillText('now →', w - padR - 44, h - 8);
    }

    $('#dr-spike').addEventListener('click', () => {
      spikeUntil = now + 10000;
      log.log('Nightly earnings batch: one 2M-row UPDATE replicates as one event — replica B stops applying for seconds.', 'warn');
    });
    $('#dr-reset').addEventListener('click', () => {
      resetCounters();
      log.clear();
    });
    const lbl = () => {
      $('#dr-lagv').textContent = sim.fmtMs(+$('#dr-lag').value);
      $('#dr-tov').textContent = sim.fmtMs(+$('#dr-to').value);
    };
    root.querySelectorAll('#dr-lag,#dr-to').forEach((el) => el.addEventListener('input', lbl));
    root.querySelectorAll('#dr-pol,#dr-idem').forEach((el) => {
      const f = () => {
        resetCounters();
        log.log(`Routing: <b>${$('#dr-pol').selectedOptions[0].textContent}</b>${$('#dr-idem').checked ? ' + idempotent Request' : ''}. Counters reset.`, 'info');
      };
      el.addEventListener('change', f);
    });
    lbl();
    resetAll();
    let acc = 0,
      last = 0;
    ctx.raf((t) => {
      if (!last) last = t;
      acc += Math.min(200, t - last);
      last = t;
      while (acc >= DT) {
        tick();
        acc -= DT;
      }
      draw();
    });
  }

  /* ------------------------------------------------------------------ */
  /* Staff-level hard questions                                          */
  /* ------------------------------------------------------------------ */
  S.hard = () => `
    <h2>Staff-level hard questions</h2>
    ${c.details('1. Trips are sharded by trip_id. Dispatch must guarantee a driver is never assigned to two trips at once. Where does that invariant live?', `
      <p>Not in the trips store — the two trips are on different shards, and a cross-shard check is a distributed transaction. Put the invariant where the key is the <b>driver</b>:
      a driver-state record (sharded by driver_id, or owned in memory by the dispatch shard that owns the driver) with a compare-and-set: <code>UPDATE driver_state SET trip_id=?, version=version+1 WHERE driver_id=? AND trip_id IS NULL AND version=?</code>.
      The dispatcher first CASes the driver (the "lock"), then creates/updates the trip. If the trip write fails, a reaper (or the saga) releases the driver after a timeout; if the driver CAS fails, try the next candidate.
      In-memory dispatch with single-owner-per-cell already serializes offers for a driver; the durable CAS is the backstop for split-brain during ownership handoff (fencing token = ring/epoch version).</p>`)}
    ${c.details('2. You chose 4,096 logical shards. Why not 64? Why not 1,000,000?', `
      <p><b>64</b> caps you at 64 physical clusters and gives lumpy balance: with 48 clusters, some hold 2 shards and some 1 (2× imbalance). Moving one logical shard moves 1/64 of the data (huge, slow).
      <b>1,000,000</b> makes each shard tiny but the per-shard overhead dominates: a MySQL schema or table per shard (file handles, table cache, dictionary memory), shard-map size and churn, per-shard monitoring/backfill orchestration, and CDC streams per shard.
      Rule: L ≈ 100–1,000 × the maximum physical clusters you foresee, with each logical shard small enough to move in an hour (e.g. &lt; 50–100 GB). 4,096 on ≤ 64 clusters gives 64+ shards per cluster — fine-grained balance with manageable overhead.</p>`)}
    ${c.details('3. Read-your-writes across regions: a rider in Lisbon writes in eu-west, then their next request lands in us-east after a failover. What happens and what do you do?', `
      <p>Cross-region replication is async (tens to hundreds of ms normally; seconds-minutes under stress), so the us-east replica may not have the write. Options:
      (1) <b>Home-region pinning</b>: route a rider's writes and RYW reads to their home region (by user id → region map); failover is explicit and accepts a small RPO.
      (2) <b>Version token</b> carried by the client (e.g. HLC timestamp or per-row version): the serving region checks <code>local_version ≥ token</code>; if not, it proxies the read to the home region or returns a "syncing" state rather than wrong data.
      (3) For trips specifically, trips are <b>region-local</b> by nature (the city lives in one region) — failover of a city to another region is a planned operation with a replication catch-up, not per-request routing.
      Staff point: define which data is global (users, payment methods — must be replicated, and writes are rare) and which is local (trips, locations — owned by the city's region).</p>`)}
    ${c.details('4. Your CDC-fed global index for rider history lags by 30 minutes during an incident. What breaks and how do you design for it?', `
      <p>History pages miss recent trips; support agents can't find a trip; anything using the index for <i>correctness</i> (e.g. "does this rider have an active trip?") would be wrong — which is why correctness checks must never use an async index.
      Design: (1) the index is a read model; the source of truth for "active trip" is a strongly consistent per-rider pointer or the trip shard via an id the client holds; (2) expose index freshness (max applied source timestamp) and have the API merge in "recent trips" from a short-lived per-rider cache written synchronously on trip completion;
      (3) alert on CDC lag; (4) idempotent, versioned upserts so catch-up after the incident is a replay, not a repair; (5) be able to rebuild the index from scratch (snapshot + stream) in hours.</p>`)}
    ${c.details('5. Why do Schemaless-style append-only cells make triggers and CDC easy, and what does it cost?', `
      <p>Every change is an insert with a per-shard monotonically increasing sequence (<code>added_id</code>), so "what changed since offset X" is an index range scan — consumers resume from a checkpoint with exactly-ordered, replayable input and no binlog parsing.
      Immutability also gives idempotent writes (unique cell key) and full history. Costs: storage grows with every version (needs compaction/archival of superseded cells); reads must pick the latest version; no multi-cell atomicity; and "current state" queries across many rows require materialized views/indexes maintained asynchronously.</p>`)}
    ${c.details('6. A product manager wants "count of active trips per city, live" on the ops dashboard straight from the trips DB. Your answer?', `
      <p>That query is a cross-shard aggregate on the hottest table, polled by many dashboards — it would scatter to every shard every few seconds. Instead derive it from the event stream: consume trip-events, maintain counts per city in a stream processor (Flink) or in Redis with
      <code>HINCRBY city_active NYC 1/-1</code> keyed by state transitions (idempotent by event id), and publish. Exactly-correct counts aren't needed (±0.1% is fine), freshness of 1–5 s is. Reconcile periodically against a batch count from the lake. General rule: <b>OLTP shards serve point operations; aggregates come from streams or OLAP</b>.</p>`)}
    ${c.details('7. Would you put the payments ledger on the same sharded MySQL as trips?', `
      <p>Same <i>substrate</i> is fine (Uber's LedgerStore builds on Docstore), but not the same <i>model</i> or cluster. Ledger requirements: immutable append-only double-entry records, strong consistency per account, idempotency per (trip, operation), sealed time windows for audit, and reconciliation.
      Shard by account (or payment profile) so each account's balance is single-partition; never update balances in place without the entries — derive balances from entries or maintain them transactionally alongside entries in the same partition. Separate clusters isolate blast radius and allow stricter durability settings (semi-sync with no async fallback, longer retention, stricter access control).</p>`)}
    ${c.details('8. When is it right to choose Spanner/CockroachDB over sharded MySQL for a new Uber-like product?', `
      <p>When (a) you need multi-key transactions as a product requirement (e.g. group rides splitting fares across accounts, marketplace inventory), (b) write volume per dataset is moderate (thousands–tens of thousands/s), (c) the team is small relative to the operational cost of resharding tooling,
      and (d) data residency per row/region matters (CockroachDB REGIONAL BY ROW, Spanner placement). Accept: higher per-write latency (quorum commit; multi-region writes 50–150 ms if the leaseholder is remote), cost per op, and hotspot behaviour on monotonic keys (use hashed/UUID keys).
      Not for: firehose ephemeral data (locations), or the trip state machine at 100K+ CAS/s if p99 matters more than convenience.</p>`)}
  `;

  /* ------------------------------------------------------------------ */
  /* Quiz + takeaways                                                    */
  /* ------------------------------------------------------------------ */
  const QUIZ = [
    {
      q: 'Your MySQL primary is at 90% CPU; 70% of statements are UPDATEs of driver positions. Best first move?',
      options: ['Add 4 read replicas', 'Upgrade to a 2× larger instance', 'Move live positions to an in-memory geo index fed by a stream; persist breadcrumbs asynchronously', 'Shard the drivers table by city'],
      answer: 2,
      explain: 'Replicas don\'t help writes; a bigger box buys months. Ephemeral last-write-wins state doesn\'t belong in OLTP — moving it removes most of the write load.',
    },
    {
      q: 'Rider app shows "no active trip" right after requesting. Reads go to replicas with ~500 ms lag. Which fix gives correctness while keeping most reads on replicas?',
      options: ['Pin each session to one replica', 'Return the commit GTID and have the replica wait for it (bounded), falling back to the primary', 'Increase replica count', 'Cache the trip in Redis for 60 s'],
      answer: 1,
      explain: 'Pinning gives monotonic reads but not read-your-writes. A GTID/LSN token with bounded wait gives RYW and only falls back to the primary when lag exceeds the timeout.',
    },
    {
      q: 'Why use a large fixed number of logical shards mapped to fewer physical clusters?',
      options: ['It improves single-query latency', 'Rebalancing becomes moving whole logical shards — no rehashing of rows', 'It enables cross-shard joins', 'MySQL requires it'],
      answer: 1,
      explain: 'The hash function and L never change; growth = moving logical shards between hosts via copy + cutover.',
    },
    {
      q: 'Trips are sharded by city. On NYE, NYC\'s single logical shard needs 2× a primary\'s capacity. Moving logical shards between clusters will…',
      options: ['Fix it, by spreading load', 'Not fix it — one logical shard can\'t be split by moving it; change the key (city + bucket) or move the hot state out', 'Fix it if you add read replicas', 'Fix it if you use consistent hashing'],
      answer: 1,
      explain: 'Rebalancing fixes hot hosts, not a hot shard. Splitting a hot key space requires a key change or a different home for the state.',
    },
    {
      q: 'During resharding, backfill copies row v5 while CDC has already applied v6 to the target. What prevents the backfill from clobbering it?',
      options: ['Running backfill before CDC', 'Version-guarded upserts (only overwrite if incoming version is newer)', 'Using bigger chunks', 'Disabling binlog during backfill'],
      answer: 1,
      explain: 'Backfill and replication race; every apply must be idempotent and version-guarded (and must not resurrect deleted rows).',
    },
    {
      q: 'Breadcrumb table in Cassandra: which primary key is best for ~1M inserts/s, read by driver + time range, 90-day TTL?',
      options: ['PRIMARY KEY (driver_id, ts)', 'PRIMARY KEY ((city_id), ts)', 'PRIMARY KEY ((driver_id, hour_bucket), ts) with TWCS', 'PRIMARY KEY ((ts), driver_id)'],
      answer: 2,
      explain: 'Bounded partitions (driver × hour), uniform spread, time-ordered clustering, and TWCS drops whole SSTables when TTL expires.',
    },
    {
      q: '400 pods × pool 20 restart in a rolling deploy and the DB hits max_connections. The most robust fix?',
      options: ['Raise max_connections to 50,000', 'Put a connection multiplexer (ProxySQL/PgBouncer) in front and size pools from Little\'s law', 'Disable health checks', 'Use bigger pods with fewer replicas'],
      answer: 1,
      explain: 'DB throughput peaks at a few × cores of active queries; multiplexing decouples fleet size from DB connections. Raising the limit just moves the collapse.',
    },
    {
      q: 'Trip completion (trips shard) must trigger a charge (payments shard). The recommended pattern is…',
      options: ['XA two-phase commit across both shards', 'Write state + outbox row in one local transaction; publish; payments consumes idempotently (saga with compensation)', 'Call payments synchronously before committing the trip', 'Write to both and hope'],
      answer: 1,
      explain: 'Local atomicity + reliable async publish + idempotent consumers keeps each shard independent and makes failures retryable.',
    },
    {
      q: 'Which statement about Uber\'s 2016 Postgres → MySQL post is accurate?',
      options: ['It said Postgres cannot handle more than 1K writes/s', 'It cited write amplification from index updates on tuple changes, WAL-based replication bandwidth, replica issues and upgrade difficulty', 'It moved Uber to Cassandra', 'It was about analytics workloads'],
      answer: 1,
      explain: 'The argument was about engine internals for Uber\'s workload (MVCC/index write amplification, physical replication, upgrades), with Schemaless on MySQL as the target.',
    },
  ];

  const TAKEAWAYS = [
    'Classify data by write rate, read pattern, consistency and retention before choosing storage — live locations, trips, history, ledger and analytics each want different homes.',
    'Ephemeral last-write-wins state (live positions) belongs in memory with a stream behind it; putting it in OLTP is the #1 ride-hailing database incident.',
    'Replicas are for staleness-tolerant reads. Route active-trip reads by consistency class: primary, or GTID/LSN-token read-your-writes with a bounded wait.',
    'Shard by the key of your highest-QPS, consistency-critical operation (trip_id), hash into many fixed logical shards, map them to physical clusters with a versioned directory.',
    'Every other high-QPS access path needs a single-shard answer: a global, CDC-fed, version-guarded secondary index — never 4,096-way scatter-gather.',
    'Resharding is CDC/double-write → version-guarded backfill → verify (checksums + shadow reads) → fenced cutover → reverse replication. Start 12–18 months before the cliff.',
    'Hot shards come from Zipfian, time-correlated keys (city on NYE). Moving shards fixes hot hosts, not hot shards — compound keys or a different home for the state fix those.',
    'Avoid cross-shard transactions: keep invariants in one partition, connect partitions with outbox + idempotent consumers (sagas), and reconcile.',
    'Connections, schema changes, backups and CDC are scaling problems too: multiplex connections, gh-ost with lag throttling, tested PITR restores, CDC lag as an SLO.',
  ];

  /* ------------------------------------------------------------------ */
  /* Register                                                            */
  /* ------------------------------------------------------------------ */
  CA.register({
    id: 'database-scaling',
    section: 'journey',
    order: 60,
    title: 'Database Scaling: Replicas, Sharding & Uber-style Storage',
    level: 'Advanced',
    minutes: 75,
    labs: 2,
    tags: ['sharding', 'replication lag', 'read-your-writes', 'MySQL', 'Schemaless', 'Docstore', 'Cassandra', 'resharding', 'CDC', 'secondary indexes', 'hot shards'],
    summary:
      'Classify Uber data by access pattern, replicas and read-your-writes on the trip state machine, the Postgres→MySQL story, Schemaless and Docstore, shard keys and logical shards, zero-downtime resharding, global indexes, sagas, hot cities, Cassandra breadcrumbs, NewSQL trade-offs and ops — with a sharding/resharding simulator and a replication-lag lab.',
    render(root, ctx) {
      root.innerHTML =
        S.style() +
        S.intro() +
        S.dialogue() +
        S.vertical() +
        S.replicas() +
        S.pgmysql() +
        S.schemaless() +
        S.sharding() +
        S.resharding() +
        S.indexes() +
        S.hot() +
        S.cassandra() +
        S.newsql() +
        S.pooling() +
        S.ops() +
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
