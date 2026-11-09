/* Module 14 — Trip Lifecycle: State Machines, Sagas & Exactly-Once Effects */
(function () {
  const { c, sim } = CA;

  /* ------------------------------------------------------------------ */
  /* Part 1 — framing, state machine, interview                           */
  /* ------------------------------------------------------------------ */
  function partIntro() {
    return `
<style>
  .m-trip-lifecycle .tl-cols { display:grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap:10px; margin:8px 0; }
  .m-trip-lifecycle .tl-box { border:1px solid var(--border); border-radius:10px; padding:8px; background:var(--bg2); }
  .m-trip-lifecycle .tl-box h4 { margin:0 0 6px 0; font-size:.9em; }
  .m-trip-lifecycle .tl-box .btn { margin:2px; }
  .m-trip-lifecycle canvas.tl-diagram { height:300px; }
  .m-trip-lifecycle canvas.sg-canvas { height:300px; }
  .m-trip-lifecycle .tl-anom td, .m-trip-lifecycle .tl-anom th { font-family:var(--mono); font-size:.82em; }
</style>

<h2>Why the trip is a state machine (and not a row with a status column)</h2>
<p>A trip is the most contended object in the system. In its ~20–40 minute life it is touched by the rider app, the driver app,
dispatch, pricing, payments, safety, support tools and a dozen timers — over flaky mobile networks that duplicate, delay and
reorder requests. Each touch is a <b>command</b> that is only legal in certain states, and many have <b>side effects</b> outside
the database: charging a card, paying a driver, notifying a phone. The job of the trip service is to make the trip's state
<b>linearizable per trip</b> and every external effect <b>happen exactly once in effect</b>, even though networks and workers give
us at-most-once or at-least-once at best.</p>

${c.stats([
  { label: 'Trip state transitions / day (est.)', value: '~200M+' },
  { label: 'Peak transition writes (est.)', value: '~10–20K/s' },
  { label: 'Commands that are retries/dupes (mobile, est.)', value: '1–5%' },
  { label: 'Timers armed concurrently (est.)', value: 'millions' },
  { label: 'Acceptable double charges', value: '0' },
])}

<h3>The canonical state machine</h3>
${c.diagram(`
                      rider_cancel (free)                rider_cancel (fee after grace)
              ┌──────────────────────────┐     ┌──────────────────────────────────────────┐
              │                          ▼     │                                          ▼
 REQUESTED ──dispatch──► MATCHING ──accept──► DRIVER_ASSIGNED ──navigate──► DRIVER_ARRIVING ──arrive──► ARRIVED
                           │   ▲                  │                          │                        │   │
                  timeout  │   └── driver_cancel ─┴──────────────────────────┘                        │   │ driver_cancel
                           ▼        (re-dispatch, attempt n+1)                                 start_trip │   │ (rider no-show,
                       NO_DRIVERS                                                                     ▼   ▼  waited ≥ 5 min)
                                                   PAID ◄──capture── COMPLETED ◄──end_trip── IN_PROGRESS   CANCELLED_BY_DRIVER
   Terminal: PAID, CANCELLED_BY_RIDER, CANCELLED_BY_DRIVER, NO_DRIVERS        (no cancel during IN_PROGRESS — only end_trip)
`, 'Trip states and the commands that move between them')}

${c.table(
  ['Command (actor)', 'Allowed from', 'To', 'Guard / side effects'],
  [
    ['request (rider)', '—', 'REQUESTED', 'Valid quote token consumed; payment method risk-checked; idempotency key = client request id'],
    ['dispatch (system)', 'REQUESTED', 'MATCHING', 'Arms matching timer (e.g. 60–120 s); emits TripRequested → dispatch'],
    ['accept (driver)', 'MATCHING', 'DRIVER_ASSIGNED', 'Offer id must match the trip\'s <b>current</b> offer (fencing); cancels matching timer; arms "driver late" timer'],
    ['navigate (driver)', 'DRIVER_ASSIGNED', 'DRIVER_ARRIVING', 'Often implicit; ETA streaming starts'],
    ['arrive (driver)', 'DRIVER_ASSIGNED, DRIVER_ARRIVING', 'ARRIVED', 'Geofence check (within ~100–200 m); starts wait-time clock; arms no-show timer'],
    ['start_trip (driver)', 'ARRIVED', 'IN_PROGRESS', 'Optional PIN verification; records start location'],
    ['end_trip (driver)', 'IN_PROGRESS', 'COMPLETED', 'Final fare computed (quote honored); emits TripCompleted → payment capture'],
    ['capture (system)', 'COMPLETED', 'PAID', 'Only from payment service callback, idempotent on (trip_id, "final_capture")'],
    ['rider_cancel (rider)', 'REQUESTED … ARRIVED', 'CANCELLED_BY_RIDER', 'Fee if after grace window (e.g. 2 min after assignment); releases payment hold'],
    ['driver_cancel (driver)', 'DRIVER_ASSIGNED, DRIVER_ARRIVING', 'MATCHING', 'Assignment cancelled, trip re-dispatched (attempt + 1); driver acceptance-rate metric'],
    ['driver_cancel (driver)', 'ARRIVED', 'CANCELLED_BY_DRIVER', 'Rider no-show: only if waited ≥ N minutes (server-measured) → no-show fee'],
    ['timeout (timer)', 'MATCHING', 'NO_DRIVERS', 'Must be a no-op if the trip already left MATCHING (timer races accept)'],
  ]
)}

${c.callout('key', 'The three invariants', '<b>(1) Legal transitions only</b> — every command is validated against the <i>current</i> state, atomically with the write. <b>(2) One winner per conflict</b> — concurrent commands on the same trip serialize; losers get a clear 409 with the winning state. <b>(3) Effects follow commits</b> — an external effect (charge, payout, push) happens if and only if the transition that implies it committed, exactly once in effect.')}

<h2>The interview: "Design the trip lifecycle"</h2>
${c.dialogue([
  { who: 'i', text: 'A rider requests a ride and a driver accepts. Walk me through how the trip state is stored and changed.' },
  { who: 'c', text: 'The trip is an aggregate with a state, a version, and an append-only event list. Every command — accept, cancel, start, end — runs as: read (state, version) → validate the transition against the state machine → conditional write <span class="mono">UPDATE trips SET state=?, version=version+1 WHERE trip_id=? AND version=?</span> plus an insert into an outbox table <b>in the same transaction</b>. If zero rows were updated, someone else won; we re-read and re-validate. Writes are sharded by trip_id, so each trip is a tiny single-row serialization point — 10–20K transitions/s globally is easy for a sharded store (MySQL/Postgres shards, or Uber-style Docstore/Schemaless; any store with per-row compare-and-set works).' },
  { who: 'i', text: 'The rider hits cancel at the same moment the driver hits accept. What happens?' },
  { who: 'bad', text: 'We use a lock: SELECT the trip, check status, then UPDATE. Whoever gets there first wins. Or we just let the last write win — the timestamps will tell us which came first.' },
  { who: 'note', text: 'Read-then-write without a condition is a lost-update bug: both read MATCHING, both pass validation, the second write silently overwrites the first. "Last write wins by timestamp" relies on clocks from two phones or two servers — unreliable and not what the user saw. A pessimistic lock across a network round trip also hurts latency and leaks on crashes.' },
  { who: 'good', text: 'Both commands read version 7 in MATCHING. Both try <span class="mono">UPDATE … WHERE version=7</span>. The database serializes them: exactly one gets 1 row affected. Say cancel wins → CANCELLED_BY_RIDER v8, outbox gets TripCancelled. Accept gets 0 rows → re-reads v8 CANCELLED → accept is not legal from CANCELLED → 409 "trip cancelled" to the driver app, which shows "Rider cancelled" and returns the driver to the dispatch pool. No clocks involved; the database order <i>is</i> the truth.' },
  { who: 'i', text: 'The driver presses "End trip", the request times out, the app retries. Do we charge twice?' },
  { who: 'c', text: 'Three layers prevent it. (1) The command carries an <b>idempotency key</b> generated once per user intent (e.g. UUID created when the button was pressed, persisted on the device). The server stores key → response with a TTL (24–72 h); a retry returns the stored response without re-executing. (2) Even without the key, the second end_trip finds COMPLETED and is rejected by the state machine — no second TripCompleted event. (3) The payment consumer is idempotent on a business key <span class="mono">(trip_id, "final_capture")</span> and passes an idempotency key to the PSP. Any single layer can fail; the stack of three is what gives "exactly-once effect".' },
  { who: 'i', text: 'Why the outbox? Just publish to Kafka after the commit.' },
  { who: 'c', text: 'That is the dual-write problem: two systems, no shared transaction. Commit then crash before publish → the trip is COMPLETED but nobody charges. Publish then commit fails → payment charges for a trip that never completed. The outbox writes the event in the <b>same local transaction</b> as the state change; a relay (polling or CDC from the binlog/WAL, e.g. Debezium-style) publishes it afterwards, at-least-once. Consumers dedupe by event id or business key. Cost: a few ms of extra latency and a relay to operate; benefit: events exist if and only if the state changed.' },
  { who: 'i', text: 'Where do timers live? "Auto-cancel if no driver in 2 minutes", "no-show after 5 minutes".' },
  { who: 'c', text: 'In a durable workflow engine — Uber built <b>Cadence</b> (open-sourced in 2017) for exactly this class of problem; its creators later forked it as Temporal. A per-trip workflow sleeps on a durable timer; when it fires, it sends a <i>command</i> to the trip service (timeout), which is validated like any other — if the driver accepted 5 ms earlier, the timeout is rejected by the state machine. The critical rule: timers <b>never mutate state directly</b>; they are just another client. Millions of concurrent timers are fine in such engines because timers are persisted rows in a sharded timer queue, not goroutines.' },
  { who: 'i', text: 'Should the whole trip be one orchestrated workflow, or should services react to events?' },
  { who: 'c', text: 'Hybrid. The <b>trip state machine</b> is the source of truth and emits events (choreography) for loosely coupled consumers — receipts, analytics, safety, ETA. Multi-step processes with compensations — "reserve driver → authorize payment → create trip", or the post-trip "capture → payout → receipt → rating" — are <b>orchestrated</b> workflows, because I want one place that knows the saga\'s progress, retries with backoff, runs compensations, and can be queried by on-call ("where is trip X stuck?"). Pure choreography for a 5-step saga with compensations becomes an implicit distributed state machine spread across 5 codebases.' },
  { who: 'i', text: 'Last one: the rider app shows the trip screen. Does it read from the trips table?' },
  { who: 'c', text: 'No — CQRS. The write model is the sharded trips table optimized for conditional updates. The rider and driver apps read a <b>trip view</b> (projection) built from events: denormalized with driver name, car, ETA, route, price — served from a cache/KV and pushed over the real-time channel. Projections are idempotent (apply event if event.version = view.version + 1, buffer if ahead, drop if behind) so out-of-order or duplicate events cannot regress the screen.' },
  { who: 'note', text: 'Staff signals: conditional writes with versions (no clocks), idempotency at API + state machine + consumer layers, outbox to kill dual writes, timers as commands, orchestration vs choreography chosen per process, CQRS read models with version-ordered projections.' },
], 'Interview transcript — trip lifecycle')}
`;
  }

  /* ------------------------------------------------------------------ */
  /* Part 2 — storage, OCC, idempotency, outbox                           */
  /* ------------------------------------------------------------------ */
  function partStorage() {
    return `
<h2>Storing the state: optimistic concurrency with a version column</h2>
${c.code(`CREATE TABLE trips (
  trip_id        BINARY(16)   PRIMARY KEY,        -- UUID/ULID; shard key
  rider_id       BIGINT       NOT NULL,
  driver_id      BIGINT       NULL,
  state          VARCHAR(24)  NOT NULL,
  version        INT          NOT NULL,           -- incremented on every transition
  current_offer  BINARY(16)   NULL,               -- fencing token for accept
  quote_id       VARCHAR(32)  NOT NULL,
  city_id        INT          NOT NULL,
  updated_at     TIMESTAMP(3) NOT NULL,
  created_at     TIMESTAMP(3) NOT NULL
);

CREATE TABLE trip_events (                         -- append-only audit / event log
  trip_id     BINARY(16)  NOT NULL,
  version     INT         NOT NULL,                -- the version this event produced
  event_type  VARCHAR(32) NOT NULL,
  actor       VARCHAR(16) NOT NULL,                -- rider | driver | system | support
  payload     JSON        NOT NULL,
  created_at  TIMESTAMP(3) NOT NULL,
  PRIMARY KEY (trip_id, version)                   -- one event per version: no forks
);`, { lang: 'sql', title: 'Write model' })}

${c.code(`// ApplyCommand validates and applies one command with optimistic concurrency.
func (s *TripStore) ApplyCommand(ctx context.Context, tripID string, cmd Command) (Trip, error) {
	for attempt := 0; attempt < 3; attempt++ {
		t, err := s.load(ctx, tripID) // SELECT state, version, current_offer ... WHERE trip_id = ?
		if err != nil {
			return Trip{}, err
		}
		next, err := Transition(t, cmd) // pure function: (state, command) -> new state | ErrIllegal
		if err != nil {
			return t, err // 409 with the current state: client renders it
		}
		tx, _ := s.db.BeginTx(ctx, nil)
		res, err := tx.ExecContext(ctx,
			"UPDATE trips SET state = ?, driver_id = ?, version = version + 1, updated_at = NOW(3) "+
				"WHERE trip_id = ? AND version = ?",
			next.State, next.DriverID, tripID, t.Version)
		if err != nil {
			tx.Rollback()
			return Trip{}, err
		}
		if n, _ := res.RowsAffected(); n == 0 {
			tx.Rollback() // lost the race: someone committed version t.Version+1 first
			continue      // re-read and re-validate against the new state
		}
		ev := NewEvent(tripID, t.Version+1, cmd, next)
		if err := insertEvent(tx, ev); err != nil { // trip_events (PK trip_id, version)
			tx.Rollback()
			return Trip{}, err
		}
		if err := insertOutbox(tx, ev); err != nil { // same transaction = no dual write
			tx.Rollback()
			return Trip{}, err
		}
		if err := tx.Commit(); err != nil {
			return Trip{}, err // outcome unknown → caller retries with the SAME idempotency key
		}
		return next, nil
	}
	return Trip{}, ErrContention
}`, { lang: 'go', title: 'trip/store.go — conditional update + event + outbox in one transaction' })}

${c.code(`// Pure, table-driven transition function: easy to unit test exhaustively (states × commands).
static final Map<State, Map<CommandType, State>> T = Map.of(
    REQUESTED,       Map.of(DISPATCH, MATCHING, RIDER_CANCEL, CANCELLED_BY_RIDER),
    MATCHING,        Map.of(ACCEPT, DRIVER_ASSIGNED, TIMEOUT, NO_DRIVERS, RIDER_CANCEL, CANCELLED_BY_RIDER),
    DRIVER_ASSIGNED, Map.of(NAVIGATE, DRIVER_ARRIVING, ARRIVE, ARRIVED, RIDER_CANCEL, CANCELLED_BY_RIDER, DRIVER_CANCEL, MATCHING),
    DRIVER_ARRIVING, Map.of(ARRIVE, ARRIVED, RIDER_CANCEL, CANCELLED_BY_RIDER, DRIVER_CANCEL, MATCHING),
    ARRIVED,         Map.of(START_TRIP, IN_PROGRESS, RIDER_CANCEL, CANCELLED_BY_RIDER, DRIVER_CANCEL, CANCELLED_BY_DRIVER),
    IN_PROGRESS,     Map.of(END_TRIP, COMPLETED),
    COMPLETED,       Map.of(CAPTURE, PAID));

static Trip transition(Trip t, Command c) {
  State to = T.getOrDefault(t.state(), Map.of()).get(c.type());
  if (to == null) throw new IllegalTransition(t.state(), c.type());
  if (c.type() == ACCEPT && !c.offerId().equals(t.currentOffer()))
    throw new StaleOffer();                       // fencing: an old offer cannot assign a driver
  if (c.type() == DRIVER_CANCEL && t.state() == ARRIVED
      && Duration.between(t.arrivedAt(), c.serverReceivedAt()).toMinutes() < 5)
    throw new GuardFailed("no-show wait not elapsed");   // server time, never device time
  return t.with(to);
}`, { lang: 'java', title: 'Transition table with guards' })}

<h3>Why optimistic, not pessimistic</h3>
${c.proscons(
  ['No lock held across network calls; a crashed client cannot hold a lock', 'Conflicts are rare (a trip has a handful of writers) → retries are cheap', 'Works on any store with compare-and-set (SQL WHERE version=?, DynamoDB ConditionExpression, Cassandra LWT, Redis WATCH/Lua)', 'The version doubles as the event sequence number for projections'],
  ['Under heavy contention retries waste work (not the case for a single trip)', 'Read → validate → write must be short; no remote calls in between', 'Cassandra LWT (Paxos) costs ~4 round trips — fine per trip, costly at very high rates'],
)}

<h2>Idempotency keys: making retries safe</h2>
<p>Mobile clients retry. A timeout does not tell the client whether the server executed the command. The idempotency key turns
"maybe executed" into "ask again and get the same answer":</p>
${c.steps([
  { title: 'Client mints the key once per intent', html: 'When the driver taps "End trip", the app creates a UUID and persists it with the pending command (survives app restart). All retries reuse it. A <i>new</i> tap creates a new key — but the state machine still rejects a second end.' },
  { title: 'Server reserves the key atomically', html: '<span class="mono">INSERT INTO idempotency (key, trip_id, status) VALUES (?, ?, \'IN_PROGRESS\')</span> — unique violation means "seen before": return the stored response if COMPLETED, or 409/425 "in progress, retry later" if another instance is mid-flight.' },
  { title: 'Execute and store the response', html: 'Run the command (conditional update + outbox) and store the response body/status with the key — ideally in the same transaction as the state change, so key and effect commit together.' },
  { title: 'Retry returns the stored response', html: 'Same key → same response, byte for byte, even if the trip moved on since. Keys expire after 24–72 h (longer than any client retry horizon).' },
])}
${c.code(`CREATE TABLE idempotency_keys (
  idem_key      VARCHAR(64)  PRIMARY KEY,
  trip_id       BINARY(16)   NOT NULL,
  command       VARCHAR(24)  NOT NULL,
  request_hash  BINARY(32)   NOT NULL,     -- same key + different body = client bug → 422
  status        VARCHAR(12)  NOT NULL,     -- IN_PROGRESS | COMPLETED
  response_code INT          NULL,
  response_body JSON         NULL,
  created_at    TIMESTAMP(3) NOT NULL,
  expires_at    TIMESTAMP(3) NOT NULL      -- TTL sweeper / partition drop
);`, { lang: 'sql', title: 'Idempotency store (co-located with the trip shard)' })}

${c.callout('warn', 'Idempotency is not deduplication by payload', 'Two identical "end trip" bodies 10 minutes apart might be two intents (rare, but e.g. support re-ending a trip). Only the client knows; that is why the key comes from the client, and the request hash catches a reused key with a different body.')}

<h2>Event sourcing vs state + event log</h2>
${c.table(
  ['Approach', 'Source of truth', 'Reads', 'Good for', 'Costs'],
  [
    ['State + event log (recommended for trips)', 'trips row; trip_events appended in the same txn', 'Read the row', 'Simple queries, conditional updates, audit trail', 'Event log and state can diverge only via bugs (same txn prevents it)'],
    ['Pure event sourcing', 'trip_events only; state = fold(events)', 'Replay or snapshot + tail', 'Perfect audit, temporal queries, rebuilding projections', 'Every read is a fold; schema evolution of old events; snapshots needed'],
    ['State only (no log)', 'trips row', 'Read the row', 'Prototypes', 'No audit, no projections, no "what happened?" for support'],
  ]
)}
<p>For trips, the pragmatic choice is <b>state + append-only event log in the same transaction</b>: the row gives O(1) reads and a
compare-and-set target, the log gives audit, CQRS projections and the outbox source. Pure event sourcing is attractive for
<a href="#/payments-ledger">ledgers</a>, where the history <i>is</i> the domain.</p>

<h2>The transactional outbox</h2>
${c.code(`CREATE TABLE outbox (
  id           BIGINT AUTO_INCREMENT PRIMARY KEY,   -- relay reads in id order per shard
  aggregate_id BINARY(16)  NOT NULL,                -- trip_id → Kafka message key (per-trip ordering)
  event_id     BINARY(16)  NOT NULL UNIQUE,         -- consumers dedupe on this
  event_type   VARCHAR(32) NOT NULL,
  version      INT         NOT NULL,
  payload      JSON        NOT NULL,
  created_at   TIMESTAMP(3) NOT NULL,
  published_at TIMESTAMP(3) NULL
);
CREATE INDEX outbox_unpublished ON outbox (published_at, id);`, { lang: 'sql', title: 'Outbox table (per shard)' })}

${c.code(`// Polling relay: one active relay per shard (leader-elected). CDC (binlog/WAL tailing) is the
// lower-latency alternative and avoids the extra index + UPDATE.
func (r *Relay) Run(ctx context.Context) {
	for ctx.Err() == nil {
		rows := r.db.Query("SELECT id, aggregate_id, event_id, payload FROM outbox "+
			"WHERE published_at IS NULL ORDER BY id LIMIT 500")
		if len(rows) == 0 {
			time.Sleep(20 * time.Millisecond)
			continue
		}
		for _, row := range rows {
			// key = trip_id → all events of a trip land in one partition, in order
			if err := r.producer.SendSync(ctx, "trip-events", row.AggregateID, row.Payload,
				Header("event_id", row.EventID)); err != nil {
				break // retry later; nothing marked → at-least-once
			}
		}
		// crash here = the batch is re-sent next time → duplicates → consumers MUST dedupe
		r.db.Exec("UPDATE outbox SET published_at = NOW(3) WHERE id <= ? AND published_at IS NULL", rows[len(rows)-1].ID)
	}
}`, { lang: 'go', title: 'Outbox relay — at-least-once, ordered per trip' })}

${c.code(`# Idempotent consumer: dedupe + effect in ONE local transaction.
def handle(event):
    with db.transaction() as tx:
        inserted = tx.execute(
            "INSERT INTO processed_events (consumer, event_id) VALUES (%s, %s) ON CONFLICT DO NOTHING",
            ("payments-capture", event.event_id)).rowcount
        if inserted == 0:
            return                                  # duplicate delivery: already applied
        if event.type == "TripCompleted":
            # business-key idempotency as a second guard (two different events for the same trip end).
            # If capture() raises, the transaction rolls back and the event is redelivered: safe,
            # because the PSP call is itself idempotent on this key.
            payments.capture(trip_id=event.trip_id, idempotency_key=f"{event.trip_id}:final_capture",
                             amount=event.payload["fare_minor"], currency=event.payload["currency"])`, { lang: 'python', title: 'Exactly-once effect = at-least-once delivery + idempotent handler' })}
`;
  }

  /* ------------------------------------------------------------------ */
  /* Part 3 — workflows, sagas, timers, races, CQRS                       */
  /* ------------------------------------------------------------------ */
  function partWorkflows() {
    return `
<h2>Orchestration vs choreography</h2>
${c.table(
  ['', 'Choreography (events)', 'Orchestration (workflow)'],
  [
    ['Control flow', 'Implicit: each service reacts to events and emits new ones', 'Explicit: one workflow function calls activities in order'],
    ['Coupling', 'Loose; producers do not know consumers', 'Orchestrator knows every participant'],
    ['Compensations', 'Every service must listen to failure events and undo its part', 'Written next to the forward steps (defer-style)'],
    ['Visibility', '"Where is trip X stuck?" needs distributed tracing across N services', 'Workflow history shows every step, retry and timer'],
    ['Failure handling', 'Lost/duplicated events → stuck sagas unless outbox + idempotency everywhere', 'Engine persists progress; retries with backoff; resumes after worker crash'],
    ['Best for', 'Fan-out notifications: receipts, analytics, safety, ETA', 'Multi-step processes with compensations and timers'],
  ]
)}

<h3>Durable workflows: Cadence and Temporal</h3>
<p>Uber built <b>Cadence</b> and open-sourced it in 2017: you write a workflow as ordinary code; the engine records every
decision (activity scheduled/completed, timer started/fired, signal received) in an <b>event-sourced history</b>. If a worker crashes,
another worker <b>replays</b> the history through the same code to rebuild its local state and continues from where it stopped.
In 2019 Cadence's original creators started <b>Temporal</b> as a fork; both are widely used, and Uber continues to run Cadence.
The consequence for your code: workflow functions must be <b>deterministic</b> — no wall-clock reads, random numbers, or direct I/O
inside them (use <span class="mono">workflow.Now</span>, side-effect APIs and activities instead) — and activities must be <b>idempotent</b>, because an activity
can run more than once (worker crashed after doing the work but before reporting completion).</p>

${c.code(`func TripBookingWorkflow(ctx workflow.Context, req BookingRequest) (BookingResult, error) {
	ao := workflow.ActivityOptions{
		StartToCloseTimeout: 5 * time.Second,
		RetryPolicy: &temporal.RetryPolicy{ // Cadence has an equivalent RetryPolicy
			InitialInterval: 200 * time.Millisecond, BackoffCoefficient: 2.0,
			MaximumInterval: 10 * time.Second, MaximumAttempts: 5,
			NonRetryableErrorTypes: []string{"CardDeclined", "DriverUnavailable"},
		},
	}
	ctx = workflow.WithActivityOptions(ctx, ao)
	var compensations []func(workflow.Context) error
	compensate := func() {
		// run in reverse; compensations are idempotent and retried until they succeed
		dctx, _ := workflow.NewDisconnectedContext(ctx)
		for i := len(compensations) - 1; i >= 0; i-- {
			_ = compensations[i](dctx)
		}
	}

	var hold PaymentHold
	if err := workflow.ExecuteActivity(ctx, AuthorizePayment, req.RiderID, req.QuoteAmount,
		req.IdemKey+":auth").Get(ctx, &hold); err != nil {
		return BookingResult{}, err
	}
	compensations = append(compensations, func(c workflow.Context) error {
		return workflow.ExecuteActivity(c, VoidAuthorization, hold.ID, req.IdemKey+":void").Get(c, nil)
	})

	var trip Trip
	if err := workflow.ExecuteActivity(ctx, CreateTrip, req, hold.ID).Get(ctx, &trip); err != nil {
		compensate()
		return BookingResult{}, err
	}
	// Pivot: from here on, steps only move forward (retried), never compensated.

	// Durable timer + signal: wait for driver acceptance up to 2 minutes.
	accepted := workflow.GetSignalChannel(ctx, "driver-accepted")
	sel := workflow.NewSelector(ctx)
	var driverID string
	timedOut := false
	sel.AddReceive(accepted, func(ch workflow.ReceiveChannel, more bool) { ch.Receive(ctx, &driverID) })
	sel.AddFuture(workflow.NewTimer(ctx, 2*time.Minute), func(f workflow.Future) { timedOut = true })
	sel.Select(ctx)
	if timedOut {
		// a COMMAND to the trip service, validated by the state machine (may lose to a late accept)
		_ = workflow.ExecuteActivity(ctx, SendTripCommand, trip.ID, "timeout", req.IdemKey+":timeout").Get(ctx, nil)
	}
	return BookingResult{TripID: trip.ID, DriverID: driverID}, nil
}`, { lang: 'go', title: 'Booking saga as a durable workflow (Temporal Go SDK style; Cadence is nearly identical)' })}

<h2>Sagas and compensations</h2>
<p>A <b>saga</b> is a sequence of local transactions T1…Tn where each Ti has a compensating action Ci. If Tk fails, run Ck-1…C1.
There is no isolation: other transactions can observe intermediate states (a driver briefly reserved for a trip that will be compensated),
so design for it — semantic locks ("driver: RESERVED_PENDING"), commutative updates, and short saga durations.</p>
${c.table(
  ['Step (Ti)', 'Compensation (Ci)', 'Notes'],
  [
    ['Reserve driver (dispatch lock, TTL 15 s)', 'Release driver', 'TTL is a safety net if the compensation is lost'],
    ['Authorize payment (hold of quote + buffer, e.g. +20%)', 'Void / release authorization', 'Holds also expire at the issuer after ~7 days (card-network dependent) — far too long to rely on'],
    ['Create trip (REQUESTED → MATCHING)', 'Cancel trip (system reason)', '<b>Pivot transaction</b>: after this commits, the saga only moves forward'],
    ['Notify rider/driver', '— (retry until success)', 'Retriable step after the pivot: never compensated'],
  ]
)}
${c.callout('tip', 'Order steps by "cheapest to undo first"', 'Put steps whose compensation is cheap and invisible (a 15-second driver reservation) before steps whose compensation is visible or costly (a card authorization shows up as a pending charge in the rider\'s bank app). Put risky, likely-to-fail checks (fraud, payment) before steps users can see.')}

<h2>Timers: the silent half of the lifecycle</h2>
${c.table(
  ['Timer', 'Armed on', 'Fires → command', 'Must be a no-op if…'],
  [
    ['Matching timeout (60–120 s)', 'MATCHING', 'timeout → NO_DRIVERS', 'trip already DRIVER_ASSIGNED or cancelled'],
    ['Offer expiry (~15 s)', 'offer sent to driver', 'next driver / re-dispatch', 'the driver accepted (fenced by offer id)'],
    ['Driver late (ETA + 10 min)', 'DRIVER_ASSIGNED', 'offer rider free cancel / reassign', 'driver ARRIVED'],
    ['No-show (5 min after ARRIVED)', 'ARRIVED', 'enables driver_cancel with fee', 'trip started'],
    ['Auto-end (trip far beyond ETA, no movement)', 'IN_PROGRESS', 'safety check / support ticket', 'trip ended'],
    ['Payment retry (exp. backoff)', 'capture failed', 'retry capture', 'already PAID'],
  ]
)}
<p>Timer firing is <b>at-least-once</b> and can be <b>late</b> (backlog). So (1) the fire handler sends a normal command with an idempotency key
derived from (trip, timer, version armed) and (2) the trip service validates it against the current state — a late timer that finds the trip in a
different state is simply rejected. Arm timers in the same transaction as the transition (outbox or workflow), never with an in-memory
<span class="mono">time.AfterFunc</span> that dies with the pod.</p>

<h2>Race conditions you must design for</h2>
${c.tabs([
  { label: 'Cancel vs accept', html: `<p>Both read MATCHING v7. With conditional writes, exactly one commits v8. The loser gets 409 + current state. UX: if cancel won, the driver sees "Rider cancelled" and gets the next offer immediately; if accept won, the rider's cancel becomes a cancel <i>from DRIVER_ASSIGNED</i> — a fresh decision, so the app re-asks ("Your driver is on the way — still cancel? A fee may apply after 2 minutes"). Never auto-convert one command into another server-side.</p>` },
  { label: 'Double end-trip', html: `<p>Driver taps End, the request times out on a weak signal, the app retries; or the driver taps twice. API idempotency key returns the stored response; without it the second request finds COMPLETED → 409, which the app treats as success if the returned state is COMPLETED (idempotent client semantics). The capture consumer dedupes on (trip_id, final_capture).</p>` },
  { label: 'Out-of-order commands', html: `<p>"Start trip" is stuck in a tunnel; "End trip" arrives first → rejected (IN_PROGRESS required); then start arrives → trip IN_PROGRESS forever. Fix on the client: a per-trip <b>serial command queue</b> — send the next command only after the previous one is acknowledged (with retries using the same key). Fix on the server: commands carry the client's expected state/version; a gap means "resync first".</p>` },
  { label: 'Stale offers', html: `<p>Driver A's offer expired and was re-sent to driver B; A's late accept must not assign A. Each offer has an id stored as <span class="mono">current_offer</span> on the trip; accept must present it (a fencing token). The conditional update includes <span class="mono">AND current_offer = ?</span>.</p>` },
  { label: 'Clocks', html: `<p>Device clocks are wrong by seconds to hours; server clocks skew by milliseconds; NTP steps backwards. Rules: state order comes from versions, not timestamps; fees and guards (5-minute no-show) use <b>server receive time</b> of the triggering event; durations billed to riders use server-side event times (or GPS-time from the trace with sanity checks); never compare timestamps from two different machines to decide who "won".</p>` },
])}

<h2>Read models (CQRS), receipts and the audit trail</h2>
${c.diagram(`
 commands ─► Trip service ─► trips (state, version) + trip_events + outbox   (sharded, strongly consistent)
                                         │ relay / CDC
                                         ▼
                                Kafka "trip-events" (key = trip_id)
              ┌──────────────────┬───────┴──────────┬───────────────────┬─────────────────────┐
              ▼                  ▼                  ▼                   ▼                     ▼
      Trip view projector   Payments capture    Receipt builder    Safety / support      Analytics / Hive
      (KV + push to apps)   (idempotent)        (email/PDF)        timeline              (data lake)
`, 'One write model, many read models')}
<ul>
  <li><b>Projection rule:</b> store <span class="mono">last_version</span> per trip in the view. Apply event v only if v = last_version + 1; if v ≤ last_version drop (duplicate); if v > last_version + 1 buffer briefly and fetch the missing events from trip_events (gap repair).</li>
  <li><b>Receipts</b> are built from the COMPLETED event + the final payment result, are immutable once sent, and corrections are new documents ("adjusted receipt") — mirroring the ledger's append-only rule.</li>
  <li><b>Audit trail:</b> trip_events with actor, server time, client app version, and request idempotency key answers "who cancelled, when, from which device?" for support and disputes — and is retained per legal requirements.</li>
</ul>
`;
  }

  /* ------------------------------------------------------------------ */
  /* Part 4 — LAB 1 HTML                                                  */
  /* ------------------------------------------------------------------ */
  function partLab1() {
    return `
<h2>LIVE LAB 1 — Trip state machine playground with network chaos</h2>
${c.lab('Trip state machine playground', 'Drive one trip by hand from the rider and driver apps, or run hundreds of scripted trips. Commands travel over a chaotic network (delay, duplicates, reordering) to a trip service with two concurrent handler instances (each command: read → validate → write ~20–60 ms later). Turn protections on and off and watch anomalies appear: lost updates, ghost trips (a terminal state overwritten), double charges, lost/phantom events, stuck trips.', `
  <div class="controls">
    <label>Network delay <input type="range" id="tl-delay" min="20" max="2000" step="20" value="200"><span class="control-val" id="tl-delay-v"></span></label>
    <label>Duplicate % <input type="range" id="tl-dup" min="0" max="50" step="1" value="10"><span class="control-val" id="tl-dup-v"></span></label>
    <label>Reorder % <input type="range" id="tl-reorder" min="0" max="50" step="1" value="5"><span class="control-val" id="tl-reorder-v"></span></label>
    <label>Crash between steps % <input type="range" id="tl-crash" min="0" max="30" step="1" value="3"><span class="control-val" id="tl-crash-v"></span></label>
  </div>
  <div class="controls">
    <label><input type="checkbox" id="tl-occ"> Optimistic locking (WHERE version=?)</label>
    <label><input type="checkbox" id="tl-idem"> API idempotency keys</label>
    <label>Event publishing <select id="tl-pub"><option value="commit-publish" selected>commit, then publish (dual write)</option><option value="publish-commit">publish, then commit (dual write)</option><option value="outbox">transactional outbox + relay</option></select></label>
    <label><input type="checkbox" id="tl-cons"> Idempotent consumers</label>
    <label><input type="checkbox" id="tl-serial"> Client serial queue (wait for ack)</label>
    <button class="btn btn-good btn-xs" id="tl-allon">Enable all protections</button>
    <button class="btn btn-ghost btn-xs" id="tl-alloff">Disable all</button>
  </div>
  <div class="tl-cols">
    <div class="tl-box"><h4>🧍 Rider app</h4>
      <button class="btn btn-primary btn-sm" data-cmd="request" data-actor="rider">Request ride</button>
      <button class="btn btn-danger btn-sm" data-cmd="rider_cancel" data-actor="rider">Cancel</button>
    </div>
    <div class="tl-box"><h4>🚗 Driver app</h4>
      <button class="btn btn-sm" data-cmd="accept" data-actor="driver">Accept offer</button>
      <button class="btn btn-sm" data-cmd="navigate" data-actor="driver">Navigate</button>
      <button class="btn btn-sm" data-cmd="arrive" data-actor="driver">Arrived</button>
      <button class="btn btn-sm" data-cmd="start_trip" data-actor="driver">Start trip</button>
      <button class="btn btn-sm" data-cmd="end_trip" data-actor="driver">End trip</button>
      <button class="btn btn-danger btn-sm" data-cmd="driver_cancel" data-actor="driver">Cancel</button>
    </div>
    <div class="tl-box"><h4>⚙️ System / chaos</h4>
      <button class="btn btn-sm" data-cmd="timeout" data-actor="timer">⏱ Matching timer fires</button>
      <button class="btn btn-sm" id="tl-race">⚡ Cancel + accept at the same instant</button>
      <button class="btn btn-sm" id="tl-double">👆👆 Double-tap End trip</button>
      <button class="btn btn-ghost btn-sm" id="tl-reset">↺ New trip</button>
    </div>
  </div>
  <canvas class="tl-diagram" id="tl-diagram"></canvas>
  <div class="row">
    <button class="btn btn-primary btn-sm" id="tl-batch">▶ Run 300 scripted trips with current settings</button>
    <button class="btn btn-sm" id="tl-compare">⚖ Compare: all off vs all on (300 trips each)</button>
    <span class="small muted">Scripts: happy path, cancel-vs-accept race, timer-vs-accept race, double-tap end, rider no-show, cancel while matching.</span>
  </div>
  ${c.stats([
    { label: 'Double charges', value: '0', id: 'tl-a-double' },
    { label: 'Ghost trips (terminal overwritten)', value: '0', id: 'tl-a-ghost' },
    { label: 'Lost updates', value: '0', id: 'tl-a-lost' },
    { label: 'Lost events (effect never ran)', value: '0', id: 'tl-a-levent' },
    { label: 'Phantom events (no commit)', value: '0', id: 'tl-a-phantom' },
    { label: 'Stuck / unpaid trips', value: '0', id: 'tl-a-stuck' },
    { label: 'Confusing 409s to users', value: '0', id: 'tl-a-409' },
  ])}
  <canvas id="tl-bars" style="height:200px"></canvas>
  <div id="tl-runs"></div>
  <div id="tl-log" style="max-height:260px"></div>
`)}
`;
  }

  /* ------------------------------------------------------------------ */
  /* Part 5 — LAB 2 HTML (saga)                                           */
  /* ------------------------------------------------------------------ */
  function partLab2() {
    return `
<h2>LIVE LAB 2 — Saga simulator: compensations, crashes, and consistency</h2>
${c.lab('Booking saga simulator', 'The booking saga: (1) reserve driver → (2) authorize payment → (3) create trip [pivot] → (4) notify. Inject failures at each step, crash the coordinator, make compensations flaky, and compare orchestration (durable workflow) with choreography (services reacting to events). “Run one” animates a single saga; “Run 1,000” shows where sagas end up: completed, cleanly compensated, or leaking resources (driver stuck reserved, payment hold never released).', `
  <div class="controls">
    <label>Style <select id="sg-mode"><option value="orch" selected>Orchestration (workflow engine)</option><option value="chor">Choreography (events)</option></select></label>
    <label>Reserve driver fails <input type="range" id="sg-f0" min="0" max="60" step="1" value="5"><span class="control-val" id="sg-f0-v"></span></label>
    <label>Authorize payment fails <input type="range" id="sg-f1" min="0" max="60" step="1" value="10"><span class="control-val" id="sg-f1-v"></span></label>
    <label>Create trip fails <input type="range" id="sg-f2" min="0" max="60" step="1" value="5"><span class="control-val" id="sg-f2-v"></span></label>
    <label>Notify fails <input type="range" id="sg-f3" min="0" max="60" step="1" value="10"><span class="control-val" id="sg-f3-v"></span></label>
  </div>
  <div class="controls">
    <label>Coordinator / service crash % per step <input type="range" id="sg-crash" min="0" max="30" step="1" value="4"><span class="control-val" id="sg-crash-v"></span></label>
    <label>Compensation fails % <input type="range" id="sg-cfail" min="0" max="60" step="1" value="15"><span class="control-val" id="sg-cfail-v"></span></label>
    <label><input type="checkbox" id="sg-durable" checked> Durable progress (workflow history / outbox)</label>
    <label><input type="checkbox" id="sg-retry" checked> Retry transient failures (backoff)</label>
    <label><input type="checkbox" id="sg-cretry" checked> Retry compensations until success</label>
  </div>
  <div class="row">
    <button class="btn btn-primary btn-sm" id="sg-one">▶ Run one (animated)</button>
    <button class="btn btn-sm" id="sg-many">Run 1,000 sagas</button>
    <span class="small muted">60% of injected failures are transient (timeouts, 503s) and succeed on retry; 40% are permanent (card declined, driver went offline).</span>
  </div>
  <canvas class="sg-canvas" id="sg-canvas"></canvas>
  ${c.stats([
    { label: 'Completed', value: '—', id: 'sg-s-ok' },
    { label: 'Compensated cleanly', value: '—', id: 'sg-s-comp' },
    { label: 'Leaked payment holds', value: '—', id: 'sg-s-hold' },
    { label: 'Drivers stuck reserved', value: '—', id: 'sg-s-drv' },
    { label: 'Orphan trips / unnotified', value: '—', id: 'sg-s-orphan' },
    { label: 'Messages per saga', value: '—', id: 'sg-s-msgs' },
    { label: 'p99 saga latency', value: '—', id: 'sg-s-lat' },
  ])}
  <canvas id="sg-bars" style="height:190px"></canvas>
  <div id="sg-log" style="max-height:220px"></div>
`)}
`;
  }

  /* ------------------------------------------------------------------ */
  /* Part 6 — scenarios                                                   */
  /* ------------------------------------------------------------------ */
  function partScenarios() {
    return `
<h2>When the lifecycle breaks: Problem → Solution</h2>
${c.scenario({
  title: 'Cancel vs accept race',
  severity: 'high',
  context: 'Rider taps Cancel 300 ms after the dispatch offer is shown; the driver taps Accept at the same moment. The trip service does SELECT status → if MATCHING → UPDATE status.',
  symptoms: ['Rider sees "Trip cancelled"; driver sees "Navigate to pickup" and drives 8 minutes to an empty curb', 'Support tickets "ghost rider"; driver demands compensation', 'Trip row ends DRIVER_ASSIGNED although a TripCancelled event was published'],
  rootCause: 'Read-validate-write without a condition: both requests read MATCHING, both passed validation, the second UPDATE overwrote the first (lost update), and both clients got 200.',
  impact: 'Wasted driver time, angry users, wrong fees, inconsistent downstream consumers (payments released the hold; dispatch thinks the driver is busy).',
  solutions: [
    { name: 'Conditional update (OCC)', how: 'UPDATE … WHERE trip_id=? AND version=?; on 0 rows re-read and re-validate; the loser gets 409 + current state.', code: { lang: 'sql', title: 'Compare-and-set', code: `UPDATE trips
   SET state = 'CANCELLED_BY_RIDER', version = version + 1, updated_at = NOW(3)
 WHERE trip_id = :trip AND version = :expected_version
   AND state IN ('REQUESTED','MATCHING','DRIVER_ASSIGNED','DRIVER_ARRIVING','ARRIVED');
-- rows_affected = 0  →  lost the race: SELECT again and decide (usually 409)` }, pros: ['Simple, no locks held', 'Database order is the truth'], cons: ['Clients must handle 409 gracefully'], when: 'Always for trip transitions.' },
    { name: 'Single-writer per trip', how: 'Route all commands for a trip to one actor/partition (e.g. consistent hash on trip_id) that processes them serially.', pros: ['No conflicts at all', 'In-memory state'], cons: ['Partition ownership and failover become the hard problem; still need fencing'], when: 'Very high per-entity command rates (not typical for trips).' },
    { name: 'Product-level resolution', how: 'If accept won, convert the rider’s intent into an explicit second decision (“driver on the way — still cancel?”). If cancel won, the driver app immediately receives the next offer.', pros: ['Clear UX'], cons: ['Needs client work'], when: 'Always, on top of OCC.' },
  ],
  takeaway: 'Concurrency on one entity is solved by compare-and-set on a version, not by timestamps or hope.',
})}

${c.scenario({
  title: 'Duplicate "end trip" request charges the rider twice',
  severity: 'critical',
  context: 'Driver app on a weak LTE signal: End trip request times out after 10 s, app retries. The first request had actually committed. A separate bug made the payment consumer charge per TripCompleted event, and the retry produced a second event because the handler did not check the state under contention.',
  symptoms: ['Two captures for the same trip at the PSP, ~10 s apart', 'Rider bank statement shows two charges; chargeback rate up', 'Double-charge rate correlates with network quality by city'],
  rootCause: 'No idempotency key on the API; race window between read and write allowed two COMPLETED commits; consumer not idempotent on business key.',
  impact: 'Direct financial harm to riders, chargeback fees, trust loss, regulatory exposure.',
  solutions: [
    { name: 'API idempotency key', how: 'Client mints a key per intent and persists it; server reserves key atomically and returns the stored response on retry.', pros: ['Retries become safe and cheap'], cons: ['Key store per shard; TTL management'], when: 'Every mutating mobile endpoint.' },
    { name: 'State machine + OCC', how: 'Second end_trip finds COMPLETED (or loses the CAS) → 409 with state=COMPLETED; client treats "already in desired state" as success.', pros: ['Defense in depth'], cons: ['None'], when: 'Always.' },
    { name: 'Idempotent capture', how: 'Payment consumer dedupes on (trip_id, "final_capture") and passes the same idempotency key to the PSP; ledger posting keyed the same way.', code: { lang: 'go', title: 'Capture with business-key idempotency', code: `key := tripID + ":final_capture"
res, err := psp.Capture(ctx, CaptureRequest{AuthID: authID, Amount: fare, IdempotencyKey: key})
if errors.Is(err, ErrTimeout) {
	// outcome unknown: retry with the SAME key, or query PSP by key; never mint a new key
	res, err = psp.Capture(ctx, CaptureRequest{AuthID: authID, Amount: fare, IdempotencyKey: key})
}` }, pros: ['Final guard at the money boundary'], cons: ['Requires PSP idempotency support (most major PSPs have it)'], when: 'Any money movement.' },
  ],
  takeaway: 'Exactly-once effects come from stacking idempotency at every hop: client key → state machine → consumer → PSP.',
})}

${c.scenario({
  title: 'Workflow worker crash mid-saga',
  severity: 'high',
  context: 'A home-grown in-memory orchestrator authorized the payment, then the pod was OOM-killed before creating the trip. No record of the saga survived.',
  symptoms: ['Rider sees "Something went wrong" and retries → a second authorization', 'Pending authorizations visible in riders’ banking apps for days', 'Count of authorizations without trips grows after every deploy'],
  rootCause: 'Saga progress lived only in process memory; no durable log of completed steps, so neither forward recovery nor compensation was possible.',
  impact: 'Leaked holds (rider funds locked until issuer expiry), duplicate holds, support load.',
  solutions: [
    { name: 'Durable workflow engine', how: 'Cadence/Temporal persist each step completion in history; another worker replays and continues (or compensates). Activities use idempotency keys derived from workflow id + step.', pros: ['Crash-safe by construction', 'Visibility & retries built in'], cons: ['Operate the engine (or use a managed offering); determinism constraints'], when: 'Multi-step processes with money or timers.' },
    { name: 'Sweeper as safety net', how: 'Periodic job finds authorizations older than N minutes without a trip (join auths ⟕ trips) and voids them idempotently.', pros: ['Catches any leak, from any cause'], cons: ['Delayed cleanup'], when: 'Always, in addition.' },
  ],
  takeaway: 'If saga progress is not durable, a crash turns every in-flight saga into a leak. Persist progress; sweep for orphans anyway.',
})}

${c.scenario({
  title: 'Event published but DB commit failed (dual-write problem)',
  severity: 'critical',
  context: 'To shave latency, the accept handler published DriverAssigned to Kafka and then committed the trip update. Under contention the conditional update lost (cancel won).',
  symptoms: ['Rider app (via projection) briefly shows driver assigned, then "cancelled"', 'Driver payout service records a "pickup started" incentive for a trip that never had a driver', 'Kafka has events whose version does not exist in trip_events'],
  rootCause: 'Two writes (Kafka, DB) without a shared transaction. Any ordering is wrong under failure: publish-first creates phantom events; commit-first loses events on crash.',
  impact: 'Inconsistent read models, wrong payouts, flaky UX that is impossible to reproduce.',
  solutions: [
    { name: 'Transactional outbox', how: 'Insert the event into an outbox table in the same DB transaction; relay/CDC publishes it after commit, at least once, keyed by trip_id.', pros: ['Events exist iff the state changed', 'Per-trip ordering'], cons: ['+5–50 ms publish latency', 'Relay to operate'], when: 'Default for state-change events.' },
    { name: 'CDC on the event table', how: 'Tail the binlog/WAL of trip_events (Debezium-style) and publish; no polling.', pros: ['Lower latency, no extra writes'], cons: ['Couples to DB internals; schema changes need care'], when: 'High volume.' },
    { name: 'Event-sourced write model', how: 'Append the event as the only write; state is derived — there is only one write by definition.', pros: ['No dual write'], cons: ['Bigger architectural change'], when: 'Ledgers, audit-heavy domains.' },
  ],
  takeaway: 'Never write to two systems and hope. Make one write (DB + outbox), derive the second.',
})}

${c.scenario({
  title: 'Timer service backlog delays auto-cancel',
  severity: 'medium',
  context: 'During a regional incident, the timer queue built a 9-minute backlog. Matching timeouts (2 min) fired at 11 minutes.',
  symptoms: ['Riders waited 11 minutes in "Finding your driver" with no feedback', 'When the backlog drained, 40K timeouts fired in 30 s; some raced fresh accepts', 'Some trips moved to NO_DRIVERS seconds after a driver accepted (no state guard on the timer path)'],
  rootCause: 'Timers were a single shared queue with no per-timer-type priority, and the fire handler mutated state directly instead of sending a guarded command.',
  impact: 'Poor UX, wasted driver accepts, wrong cancellation fees.',
  solutions: [
    { name: 'Timers as guarded commands', how: 'Fire handler sends timeout with key (trip, timer, armed_version); the state machine rejects it unless the trip is still MATCHING at that version.', pros: ['Late timers become harmless'], cons: ['None'], when: 'Always.' },
    { name: 'Client-side deadline + server truth', how: 'The rider app shows its own countdown and asks the server for status when it expires; the server can evaluate "expired" lazily on read (now − matching_started_at > 2 min) even if the timer has not fired.', pros: ['UX independent of timer health'], cons: ['Logic in two places'], when: 'User-visible deadlines.' },
    { name: 'Sharded, prioritized timer queues', how: 'Partition timers by shard and type; user-facing timers on a separate, over-provisioned queue; alert on fire lag (fire time − due time) p99.', pros: ['Isolation'], cons: ['More infrastructure'], when: 'At scale.' },
  ],
  takeaway: 'A timer is just a late client. Guard it like any command, and monitor fire lag as an SLO.',
})}
`;
  }

  /* ------------------------------------------------------------------ */
  /* Part 7 — hard questions, quiz, takeaways                             */
  /* ------------------------------------------------------------------ */
  function partEnd() {
    return `
<h2>Staff-level hard questions</h2>
${c.details('Q1. Why not use a distributed transaction (2PC/XA) across trip DB, payments and Kafka?', `<p>2PC blocks participants while the coordinator is unavailable, needs every participant to support XA (Kafka transactions do not join an XA transaction with your MySQL shard; PSPs never will), and couples availability: the booking path becomes as available as the least available participant. Sagas with idempotent steps and compensations keep each service autonomous and available; you trade isolation for availability and design for visible intermediate states.</p>`)}
${c.details('Q2. How do you guarantee per-trip event ordering end to end?', `<p>Single writer of truth per trip (the CAS on version) produces a total order; the outbox stores version; the relay publishes with key = trip_id so all events land in one partition in order; consumers process a partition serially (or per key) and projections apply event v only after v−1. On a partition reassignment, duplicates may be replayed — dedupe on (trip_id, version).</p>`)}
${c.details('Q3. The trips shard for a city goes read-only for 3 minutes (failover). What happens to in-flight trips?', `<p>Commands fail with 503; clients queue them locally (serial queue, same keys) and retry with backoff; drivers keep driving (the app works offline from the last known state: navigation continues, the trip meter records GPS locally). After failover, queued commands replay in order and are validated. Timers fire late but are guarded. If the shard used async replication, the last few ms of commits may be lost — clients replaying with idempotency keys repair most of it; the rest is detected by reconciliation between trip_events and the projections/payments.</p>`)}
${c.details('Q4. How would you test the state machine?', `<p>Make the transition function pure and table-driven, then (1) exhaustively unit test states × commands; (2) property-based tests generating random interleavings of commands from rider/driver/timers with duplicates and reorders, asserting invariants (no transition out of terminal states, at most one COMPLETED event, every charge maps to a COMPLETED); (3) a deterministic simulation harness (virtual clock, seeded network faults) for the service + outbox + consumers, like the lab above; (4) production invariant checkers that stream-join events and payments.</p>`)}
${c.details('Q5. Where does the idempotency key store live, and what if it is unavailable?', `<p>Co-located with the trip shard (same DB, same transaction) so "key recorded" and "state changed" commit atomically. A separate Redis store is faster but creates a dual write (key stored, txn failed or vice versa). If the key store is down, the endpoint fails closed for mutating commands — accepting commands without dedup is exactly how double charges happen.</p>`)}
${c.details('Q6. Choreography is "more decoupled". When would you still choose it for a multi-step flow?', `<p>When steps are owned by different orgs with independent release cycles and the flow has no compensations or user-visible deadline — e.g. post-trip analytics, receipts, rating prompts, tax reporting. Each consumer is independently idempotent and failures are local. As soon as you need "if step 3 fails, undo step 1" or "if not done in 2 minutes, do X", you want an orchestrator holding the saga state.</p>`)}
${c.details('Q7. How do you migrate the trip state machine (add a new state like DRIVER_WAITING_AT_PICKUP) without downtime?', `<p>Expand/contract: (1) deploy readers that tolerate the new state (projections, consumers, old clients map it to the nearest known state); (2) deploy writers that can produce it behind a flag; (3) enable per city; (4) backfill nothing — old trips never enter it; (5) only after all consumers are upgraded remove compatibility mappings. Long-running workflows need versioning (Cadence/Temporal <span class="mono">GetVersion</span>) so replay of old histories follows the old code path.</p>`)}
${c.details('Q8. Estimate the storage for trip_events and the outbox.', `<p>Assume 25M trips/day × ~10 events × ~1 KB = ~250 GB/day of events (estimate); keep hot for 30–90 days in the OLTP store (~7.5–22 TB across shards), then archive to the data lake. The outbox is transient: rows are published within ms and deleted/partition-dropped hourly; at ~5K events/s average, an hour is ~18M rows — partition by hour and drop old partitions instead of DELETE.</p>`)}

<h2>Quiz</h2>
${c.quiz([
  { q: 'Rider cancel and driver accept arrive within 1 ms. With OCC on version, what happens?', options: ['Both succeed; last write wins', 'Exactly one conditional UPDATE affects a row; the other re-reads and is validated against the new state', 'Both fail and the client retries', 'The one with the earlier device timestamp wins'], answer: 1, explain: 'Compare-and-set serializes them in the database; the loser re-validates and usually gets 409.' },
  { q: 'Which is the dual-write problem?', options: ['Writing the same row twice', 'Updating the DB and publishing to Kafka as two separate, non-atomic operations', 'Two replicas accepting writes', 'Writing to two shards'], answer: 1, explain: 'Any order of two independent writes is wrong under failure; the outbox makes it one write.' },
  { q: 'The outbox relay crashes after publishing a batch but before marking it published. Result?', options: ['Events lost', 'Events re-published → duplicates → consumers must be idempotent', 'Kafka rejects duplicates automatically', 'The DB rolls back'], answer: 1, explain: 'Outbox gives at-least-once; exactly-once effect requires idempotent consumers.' },
  { q: 'A matching-timeout timer fires 3 minutes late, after the driver accepted. Correct behavior?', options: ['Move the trip to NO_DRIVERS', 'The timeout command is rejected because the trip is no longer MATCHING', 'Cancel the driver', 'Delete the timer'], answer: 1, explain: 'Timers are just commands validated by the state machine.' },
  { q: 'Why must Cadence/Temporal workflow code be deterministic?', options: ['For performance', 'Because workers rebuild state by replaying history through the code; nondeterminism breaks replay', 'Because activities are deterministic', 'It does not need to be'], answer: 1, explain: 'Use workflow.Now/SideEffect and activities for nondeterministic work.' },
  { q: 'In the booking saga, what is the pivot transaction?', options: ['The first step', 'The step after which the saga only moves forward (no compensation), e.g. create trip', 'The compensation step', 'The notification'], answer: 1, explain: 'Steps after the pivot are retriable; steps before it are compensatable.' },
  { q: 'A projection receives event version 12 while its last applied version is 10. It should…', options: ['Apply 12', 'Drop 12', 'Buffer 12 and fetch 11 (gap repair) before applying', 'Reset the projection'], answer: 2, explain: 'Version-ordered application prevents regressions from out-of-order delivery.' },
  { q: 'Where should the API idempotency key be stored?', options: ['In the client only', 'In Redis, separate from the trip DB', 'In the same database/transaction as the trip state change', 'In Kafka'], answer: 2, explain: 'Same transaction → key and effect commit atomically; no dual write.' },
])}

${c.takeaways([
  'Model the trip as an explicit, table-driven state machine; every command is validated against the current state atomically with the write.',
  'Use optimistic concurrency (version column, conditional UPDATE) — the database order is the truth; never timestamps from devices.',
  'Exactly-once effect = at-least-once delivery + idempotency at every hop: client key → state machine → consumer → PSP.',
  'Kill dual writes with a transactional outbox (or CDC); events exist iff the state changed, ordered per trip.',
  'Timers are late, at-least-once clients: guard them like any command and monitor fire lag.',
  'Orchestrate multi-step processes with compensations (Cadence/Temporal-style durable workflows); choreograph loosely coupled fan-out.',
  'Read models are version-ordered projections; receipts and audit trails are append-only.',
])}
`;
  }

  /* ------------------------------------------------------------------ */
  /* LAB 1 wiring — trip state machine engine                             */
  /* ------------------------------------------------------------------ */
  const PRE_PICKUP = ['REQUESTED', 'MATCHING', 'DRIVER_ASSIGNED', 'DRIVER_ARRIVING', 'ARRIVED'];
  const TERMINAL = new Set(['PAID', 'CANCELLED_BY_RIDER', 'CANCELLED_BY_DRIVER', 'NO_DRIVERS']);
  function nextState(cmd, s) {
    switch (cmd) {
      case 'request': return s === 'NONE' ? 'REQUESTED' : null;
      case 'dispatch': return s === 'REQUESTED' ? 'MATCHING' : null;
      case 'accept': return s === 'MATCHING' ? 'DRIVER_ASSIGNED' : null;
      case 'navigate': return s === 'DRIVER_ASSIGNED' ? 'DRIVER_ARRIVING' : null;
      case 'arrive': return s === 'DRIVER_ASSIGNED' || s === 'DRIVER_ARRIVING' ? 'ARRIVED' : null;
      case 'start_trip': return s === 'ARRIVED' ? 'IN_PROGRESS' : null;
      case 'end_trip': return s === 'IN_PROGRESS' ? 'COMPLETED' : null;
      case 'capture': return s === 'COMPLETED' ? 'PAID' : null;
      case 'rider_cancel': return PRE_PICKUP.includes(s) ? 'CANCELLED_BY_RIDER' : null;
      case 'driver_cancel':
        if (s === 'DRIVER_ASSIGNED' || s === 'DRIVER_ARRIVING') return 'MATCHING';
        return s === 'ARRIVED' ? 'CANCELLED_BY_DRIVER' : null;
      case 'timeout': return s === 'MATCHING' ? 'NO_DRIVERS' : null;
    }
    return null;
  }

  /* Discrete-event engine for ONE trip. getOpts() is read live so toggles apply mid-trip. */
  function makeTripEngine(getOpts, rnd, hooks) {
    hooks = hooks || {};
    const E = {
      now: 0, q: [], seq: 0, state: 'NONE', version: 0, lastFrom: null, lastTo: null, lastBad: false,
      idem: new Map(), committed: new Set(), charges: 0, consumed: new Set(), offered: false,
      an: { double: 0, ghost: 0, lost: 0, levent: 0, phantom: 0, stuck: 0, c409: 0 },
      msgs: 0, inflight: 0, clients: {}, events: 0,
    };
    const log = (html, kind) => { if (hooks.log) hooks.log('<span class="mono">t=' + Math.round(E.now) + 'ms</span> ' + html, kind); };
    const at = (t, fn) => { E.q.push({ t, s: E.seq++, fn }); };
    const isSys = (a) => a === 'system' || a === 'timer';
    const who = { rider: '🧍 rider', driver: '🚗 driver', system: '⚙️ system', timer: '⏱ timer' };
    E.at = at;
    E.runUntil = function (tEnd) {
      for (;;) {
        let bi = -1;
        for (let i = 0; i < E.q.length; i++) {
          const e = E.q[i];
          if (bi < 0 || e.t < E.q[bi].t || (e.t === E.q[bi].t && e.s < E.q[bi].s)) bi = i;
        }
        if (bi < 0 || E.q[bi].t > tEnd) break;
        const ev = E.q.splice(bi, 1)[0];
        if (ev.t > E.now) E.now = ev.t;
        ev.fn();
      }
      if (isFinite(tEnd) && tEnd > E.now) E.now = tEnd;
    };

    let intentSeq = 0;
    E.intent = function (actor, name, t, cb, key) {
      const it = { actor, name, t: Math.max(t, E.now), cb, key: key || actor + ':' + name + ':' + ++intentSeq, attempts: 0, done: false };
      if (getOpts().serial && !isSys(actor)) {
        const cl = E.clients[actor] || (E.clients[actor] = { busy: false, queue: [] });
        cl.queue.push(it);
        at(it.t, () => pump(cl));
      } else at(it.t, () => sendAttempt(it));
      return it;
    };
    function pump(cl) {
      if (cl.busy || !cl.queue.length) return;
      const it = cl.queue[0];
      if (it.t > E.now) return;
      cl.queue.shift();
      cl.busy = true;
      it.cl = cl;
      sendAttempt(it);
    }
    function finish(it, resp) {
      if (it.done) return;
      it.done = true;
      if (it.cl) { it.cl.busy = false; const cl = it.cl; at(E.now, () => pump(cl)); }
      if (it.cb) it.cb(resp);
    }
    function sendAttempt(it) {
      if (it.done) return;
      it.attempts++;
      const o = getOpts(), sys = isSys(it.actor), base = sys ? 8 : o.delay;
      const cmd = { it, key: it.key, name: it.name, actor: it.actor, attempt: it.attempts, copy: false };
      const reordered = !sys && rnd() < o.reorder;
      const d = base * (0.5 + rnd()) + (reordered ? rnd() * base * 3 : 0);
      E.msgs++; E.inflight++;
      if (!sys) log(who[it.actor] + ' → <b>' + it.name + '</b>' + (it.attempts > 1 ? ' <i>(retry #' + (it.attempts - 1) + ', same key)</i>' : '') + (reordered ? ' <i>(delayed/reordered)</i>' : ''), 'info');
      at(E.now + d, () => { E.inflight--; deliver(cmd); });
      if (!sys && rnd() < o.dup) {
        E.inflight++;
        const d2 = base * (0.5 + rnd()) + rnd() * base * 2;
        at(E.now + d2, () => { E.inflight--; deliver(Object.assign({}, cmd, { copy: true })); });
      }
      const maxA = sys ? 6 : 4, to = sys ? 250 : o.delay * 4 + 400, myAttempt = it.attempts;
      at(E.now + to, () => {
        if (it.done || it.attempts !== myAttempt) return;
        if (it.attempts < maxA) sendAttempt(it);
        else { log(who[it.actor] + ' gave up on <b>' + it.name + '</b> after ' + maxA + ' attempts', 'err'); finish(it, { code: 0 }); }
      });
    }
    function respond(cmd, resp) {
      const o = getOpts(), base = isSys(cmd.actor) ? 8 : o.delay;
      at(E.now + base * (0.5 + rnd()), () => finish(cmd.it, resp));
    }
    function reject(cmd, s, why) {
      const o = getOpts();
      if (o.idem) E.idem.delete(cmd.key); // the reservation was part of the rolled-back transaction
      let confusing = false;
      if (!isSys(cmd.actor) && E.committed.has(cmd.key)) { E.an.c409++; confusing = true; }
      if (!isSys(cmd.actor) || hooks.log) log('✗ 409 <b>' + cmd.name + '</b>' + (cmd.copy ? ' (network dup)' : '') + ' in state ' + s + ' — ' + why + (confusing ? ' <b>(user’s own earlier request already succeeded → confusing error)</b>' : ''), confusing ? 'warn' : 'miss');
      respond(cmd, { code: 409, state: s });
    }
    function deliver(cmd) {
      const o = getOpts();
      if (o.idem) {
        const rec = E.idem.get(cmd.key);
        if (rec && rec.done) { log('↩ dedup <b>' + cmd.name + '</b> key ' + cmd.key + ' → stored response (' + rec.resp.state + ')', 'hit'); respond(cmd, Object.assign({ deduped: true }, rec.resp)); return; }
        if (rec) { log('⏸ <b>' + cmd.name + '</b> key in flight — duplicate parked', 'hit'); return; }
        E.idem.set(cmd.key, { done: false });
      }
      const s0 = E.state, v0 = E.version, to0 = nextState(cmd.name, s0);
      if (!to0) { reject(cmd, s0, 'invalid transition'); return; }
      let pre = null;
      if (o.pub === 'publish-commit') pre = publish({ type: to0, v: v0 + 1, cmd: cmd.name }, 'pre-commit');
      at(E.now + 20 + rnd() * 40, () => write(cmd, s0, v0, to0, pre));
    }
    function write(cmd, s0, v0, to0, pre) {
      const o = getOpts();
      let to = to0, v = v0;
      if (E.version !== v0) {
        if (o.occ) {
          const to1 = nextState(cmd.name, E.state);
          log('⟳ CAS failed for <b>' + cmd.name + '</b> (expected v' + v0 + ', found v' + E.version + ') → re-read ' + E.state, 'db');
          if (pre) { E.an.phantom++; log('👻 pre-published ' + pre.type + ' event is now a phantom', 'err'); pre = null; }
          if (!to1) { reject(cmd, E.state, 'lost the race'); return; }
          to = to1; v = E.version;
          if (o.pub === 'publish-commit') pre = publish({ type: to, v: v + 1, cmd: cmd.name }, 'pre-commit');
        } else {
          if (E.state !== s0) {
            E.an.lost++;
            const ghost = TERMINAL.has(E.state);
            if (ghost) E.an.ghost++;
            E.lastBad = true;
            log('💥 blind write <b>' + cmd.name + '</b> overwrote ' + E.state + ' with ' + to + (ghost ? ' — <b>terminal state resurrected (ghost trip)</b>' : ' — lost update'), 'err');
          }
          v = E.version;
        }
      }
      const crash = rnd() < o.crash;
      if (crash && o.pub === 'publish-commit') {
        E.an.phantom++;
        if (o.idem) E.idem.delete(cmd.key);
        log('💀 handler crashed before COMMIT — ' + to + ' event already in Kafka (phantom)', 'err');
        return;
      }
      const from = E.state;
      if (!(E.version !== v0 && !o.occ && E.state !== s0)) E.lastBad = false;
      E.state = to; E.version = v + 1; E.lastFrom = from; E.lastTo = to;
      E.committed.add(cmd.key);
      const resp = { code: 200, state: to, v: E.version };
      if (o.idem) E.idem.set(cmd.key, { done: true, resp });
      log('✔ COMMIT <b>' + cmd.name + '</b> ' + from + ' → <b>' + to + '</b> (v' + E.version + ')' + (cmd.copy ? ' <i>from a network duplicate</i>' : ''), 'ok');
      if (hooks.onCommit) hooks.onCommit();
      const ev = { type: to, v: E.version, cmd: cmd.name };
      if (o.pub === 'commit-publish') {
        if (crash) { E.an.levent++; log('💀 crashed after COMMIT, before publish — <b>' + to + ' event lost</b>; no response to client', 'err'); return; }
        publish(ev, 'after commit');
      } else if (o.pub === 'outbox') {
        relay(ev);
        if (crash) { log('💀 crashed after COMMIT — no response, but the outbox row is safe', 'warn'); return; }
      }
      respond(cmd, resp);
    }
    function publish(ev, how) {
      E.events++;
      at(E.now + 10 + rnd() * 30, () => consume(ev));
      return ev;
    }
    function relay(ev) {
      at(E.now + 20 + rnd() * 60, () => {
        publish(ev, 'relay');
        if (rnd() < getOpts().crash) {
          at(E.now + 200 + rnd() * 300, () => { log('🔁 relay crashed before marking row published → re-publishes ' + ev.type + ' v' + ev.v, 'warn'); publish(ev, 'relay-dup'); });
        }
      });
    }
    function sendCapture(key, n) {
      E.intent('system', 'capture', E.now, (r) => {
        if (r.code === 409 && E.state !== 'PAID' && n < 5) at(E.now + 400, () => sendCapture(key, n + 1));
      }, key);
    }
    function sendDispatch(key, n) {
      E.intent('system', 'dispatch', E.now, (r) => {
        if (r.code === 200 && !E.offered) { E.offered = true; log('📲 offer pushed to driver', 'info'); if (hooks.onOffer) hooks.onOffer(); }
        // consumer saw the event before the row was visible (publish-before-commit): retry a few times
        if (r.code === 409 && (E.state === 'NONE' || E.state === 'REQUESTED') && n < 5) at(E.now + 300, () => sendDispatch(key, n + 1));
      }, key);
    }
    function consume(ev) {
      const o = getOpts();
      if (ev.type === 'REQUESTED') {
        if (o.cons && E.consumed.has('dispatch')) { log('dispatch consumer: duplicate REQUESTED v' + ev.v + ' skipped', 'hit'); return; }
        E.consumed.add('dispatch');
        sendDispatch(o.cons ? 'sys:dispatch' : undefined, 0);
      } else if (ev.type === 'COMPLETED') {
        if (o.cons && E.consumed.has('pay')) { log('payments consumer: duplicate COMPLETED skipped (already charged)', 'hit'); return; }
        E.consumed.add('pay');
        E.charges++;
        if (E.charges === 2) { E.an.double++; log('💳💳 <b>rider charged twice</b> for this trip', 'err'); }
        else log('💳 payments consumer: capture fare (charge #' + E.charges + ')', E.charges > 1 ? 'err' : 'db');
        sendCapture(o.cons ? 'sys:capture' : undefined, 0);
      } else if (ev.type === 'CANCELLED_BY_RIDER' || ev.type === 'CANCELLED_BY_DRIVER' || ev.type === 'NO_DRIVERS') {
        log('payments consumer: release authorization hold (' + ev.type + ')', 'db');
      }
    }
    E.finalize = function () {
      if (E.state !== 'NONE' && !TERMINAL.has(E.state)) E.an.stuck++;
      return E.an;
    };
    return E;
  }

  /* Scripted trips for the batch runs */
  const SCRIPTS = [['happy', 0.5], ['race', 0.15], ['timer', 0.1], ['double', 0.1], ['noshow', 0.05], ['cancelm', 0.1]];
  function runScriptedTrip(kind, o, seed) {
    const rnd = sim.rng(seed);
    const THINK = 350;
    let E = null;
    const chain = (names) => {
      let t = E.now;
      names.forEach((n) => {
        t += THINK * (0.6 + rnd() * 0.8);
        if (n === 'end_trip' && kind === 'double') {
          const key = 'driver:end_trip:tap';
          E.intent('driver', 'end_trip', t, null, key);
          E.intent('driver', 'end_trip', t + 60, null, o.idem ? key : 'driver:end_trip:tap2');
        } else E.intent('driver', n, t);
      });
    };
    const hooks = {
      onOffer() {
        const tA = E.now + THINK * (0.5 + rnd());
        E.intent('driver', 'accept', tA, (r) => {
          if (r.code !== 200) return;
          if (kind === 'noshow') chain(['navigate', 'arrive', 'driver_cancel']);
          else chain(['navigate', 'arrive', 'start_trip', 'end_trip']);
        });
        if (kind === 'race') E.intent('rider', 'rider_cancel', tA, null);
        if (kind === 'timer') E.intent('timer', 'timeout', tA + o.delay, null);
      },
    };
    E = makeTripEngine(() => o, rnd, hooks);
    E.intent('rider', 'request', 0, null);
    if (kind === 'cancelm') E.intent('rider', 'rider_cancel', 250 + rnd() * 250, null);
    E.runUntil(120000);
    return E.finalize();
  }
  function runBatch(o, n, seed0) {
    const tot = { double: 0, ghost: 0, lost: 0, levent: 0, phantom: 0, stuck: 0, c409: 0, bad: 0 };
    const rnd = sim.rng(seed0);
    for (let i = 0; i < n; i++) {
      let r = rnd(), kind = 'happy';
      for (const [k, p] of SCRIPTS) { if (r < p) { kind = k; break; } r -= p; }
      const an = runScriptedTrip(kind, o, seed0 * 7919 + i * 31 + 1);
      let any = false;
      for (const k in an) { tot[k] += an[k]; if (an[k] && k !== 'c409') any = true; }
      if (any) tot.bad++;
    }
    return tot;
  }

  function wireTrip(root, ctx) {
    const $ = (id) => root.querySelector('#' + id);
    if (!$('tl-diagram')) return;
    const log = sim.logger($('tl-log'), { max: 160 });
    const sliders = [['tl-delay', (v) => v + ' ms'], ['tl-dup', (v) => v + '%'], ['tl-reorder', (v) => v + '%'], ['tl-crash', (v) => v + '%']];
    const opts = () => ({
      delay: +$('tl-delay').value, dup: +$('tl-dup').value / 100, reorder: +$('tl-reorder').value / 100, crash: +$('tl-crash').value / 100,
      occ: $('tl-occ').checked, idem: $('tl-idem').checked, pub: $('tl-pub').value, cons: $('tl-cons').checked, serial: $('tl-serial').checked,
    });
    const syncLabels = () => sliders.forEach(([id, f]) => { $(id + '-v').textContent = f($(id).value); });
    sliders.forEach(([id]) => $(id).addEventListener('input', syncLabels));
    syncLabels();
    const setAll = (on) => {
      ['tl-occ', 'tl-idem', 'tl-cons', 'tl-serial'].forEach((id) => { $(id).checked = on; });
      $('tl-pub').value = on ? 'outbox' : 'commit-publish';
      log.log(on ? 'All protections ON: OCC + idempotency keys + outbox + idempotent consumers + serial client queue' : 'All protections OFF', on ? 'ok' : 'warn');
    };
    $('tl-allon').addEventListener('click', () => setAll(true));
    $('tl-alloff').addEventListener('click', () => setAll(false));

    const AN_KEYS = [['double', 'tl-a-double'], ['ghost', 'tl-a-ghost'], ['lost', 'tl-a-lost'], ['levent', 'tl-a-levent'], ['phantom', 'tl-a-phantom'], ['stuck', 'tl-a-stuck'], ['c409', 'tl-a-409']];
    const setStats = (an, suffix) => {
      AN_KEYS.forEach(([k, id]) => {
        const el = $(id);
        el.querySelector('.stat-value').textContent = String(an[k]) + (suffix || '');
        el.className = 'stat ' + (an[k] > 0 ? (k === 'c409' ? 'stat-warn' : 'stat-bad') : 'stat-good');
      });
    };

    /* manual, real-time trip */
    let E = null, wall = 0, manualSeed = 1;
    const newTrip = () => {
      E = makeTripEngine(opts, sim.rng(manualSeed++), {
        log: (h, k) => log.log(h, k),
        onOffer: () => log.log('👉 Driver sees the offer — tap <b>Accept offer</b> (or race it with Cancel)', 'info'),
      });
      setStats(E.an);
      draw();
    };
    const send = (actor, name, key, delayMs) => {
      if (!E) newTrip();
      if (name === 'request' && E.state !== 'NONE') {
        log.log('Previous trip ended in ' + E.state + ' — starting a new trip', 'info');
        newTrip();
      }
      E.intent(actor, name, E.now + (delayMs || 0), (r) => {
        if (actor === 'timer' || actor === 'system') return;
        log.log((actor === 'rider' ? '🧍' : '🚗') + ' app got ' + (r.code === 200 ? '200' + (r.deduped ? ' (deduped)' : '') + ' → ' + r.state : r.code === 409 ? '409 (state ' + r.state + ')' : 'no answer'), r.code === 200 ? 'ok' : 'warn');
      }, key);
    };
    root.querySelectorAll('[data-cmd]').forEach((b) => {
      b.addEventListener('click', () => send(b.getAttribute('data-actor'), b.getAttribute('data-cmd')));
    });
    $('tl-race').addEventListener('click', () => {
      if (!E || E.state !== 'MATCHING') { log.log('Race needs the trip in MATCHING: tap “Request ride” and wait for the offer first.', 'warn'); return; }
      send('rider', 'rider_cancel');
      send('driver', 'accept');
    });
    $('tl-double').addEventListener('click', () => {
      if (!E || E.state !== 'IN_PROGRESS') log.log('Tip: double-tap matters while IN_PROGRESS; sending anyway.', 'warn');
      const k = 'driver:end_trip:dbl' + Date.now();
      send('driver', 'end_trip', k);
      send('driver', 'end_trip', opts().idem ? k : k + 'b', 60);
    });
    $('tl-reset').addEventListener('click', () => { log.clear(); newTrip(); log.log('New trip. Tap <b>Request ride</b>.', 'info'); });

    const POS = {
      REQUESTED: [0, 0], MATCHING: [1, 0], DRIVER_ASSIGNED: [2, 0], DRIVER_ARRIVING: [3, 0], ARRIVED: [4, 0],
      NO_DRIVERS: [1, 1], PAID: [2, 1], COMPLETED: [3, 1], IN_PROGRESS: [4, 1],
      CANCELLED_BY_RIDER: [1.5, 2], CANCELLED_BY_DRIVER: [3.5, 2],
    };
    const EDGES = [['REQUESTED', 'MATCHING'], ['MATCHING', 'DRIVER_ASSIGNED'], ['DRIVER_ASSIGNED', 'DRIVER_ARRIVING'], ['DRIVER_ARRIVING', 'ARRIVED'],
      ['ARRIVED', 'IN_PROGRESS'], ['IN_PROGRESS', 'COMPLETED'], ['COMPLETED', 'PAID'], ['MATCHING', 'NO_DRIVERS'], ['ARRIVED', 'CANCELLED_BY_DRIVER']]
      .concat(PRE_PICKUP.map((s) => [s, 'CANCELLED_BY_RIDER']));
    function draw() {
      const p = sim.prepCanvas($('tl-diagram'));
      if (!p || !E) return;
      const { ctx: g, w, h } = p;
      g.clearRect(0, 0, w, h);
      const bw = Math.min(150, w / 5.6), bh = 34;
      const xy = (s) => { const [cx, r] = POS[s]; return [w * (0.1 + cx * 0.2), h * (0.2 + r * 0.3)]; };
      const arrow = (a, b, col, lw) => {
        const [x1, y1] = xy(a), [x2, y2] = xy(b);
        const ang = Math.atan2(y2 - y1, x2 - x1);
        const sx = x1 + Math.cos(ang) * bw * 0.45, sy = y1 + Math.sin(ang) * bh * 0.6;
        const ex = x2 - Math.cos(ang) * bw * 0.45, ey = y2 - Math.sin(ang) * bh * 0.6;
        g.strokeStyle = col; g.fillStyle = col; g.lineWidth = lw;
        g.beginPath(); g.moveTo(sx, sy); g.lineTo(ex, ey); g.stroke();
        g.beginPath(); g.moveTo(ex, ey);
        g.lineTo(ex - 8 * Math.cos(ang - 0.4), ey - 8 * Math.sin(ang - 0.4));
        g.lineTo(ex - 8 * Math.cos(ang + 0.4), ey - 8 * Math.sin(ang + 0.4));
        g.closePath(); g.fill();
      };
      EDGES.forEach(([a, b]) => arrow(a, b, 'rgba(148,163,184,0.25)', 1));
      if (E.lastFrom && E.lastFrom !== 'NONE' && POS[E.lastFrom] && POS[E.lastTo]) arrow(E.lastFrom, E.lastTo, E.lastBad ? sim.colors.miss : sim.colors.accent, 3);
      g.font = '10px ui-monospace, monospace';
      Object.keys(POS).forEach((s) => {
        const [x, y] = xy(s);
        const cur = s === E.state;
        g.fillStyle = cur ? (E.lastBad ? sim.colors.miss : sim.colors.accent) : 'rgba(30,41,59,0.9)';
        g.strokeStyle = TERMINAL.has(s) ? sim.colors.warn : 'rgba(148,163,184,0.6)';
        g.lineWidth = TERMINAL.has(s) ? 2 : 1;
        g.beginPath();
        if (g.roundRect) g.roundRect(x - bw / 2, y - bh / 2, bw, bh, 8); else g.rect(x - bw / 2, y - bh / 2, bw, bh);
        g.fill(); g.stroke();
        g.fillStyle = cur ? '#0b1020' : sim.colors.text;
        const lab = s.replace('CANCELLED_BY_', 'CANCEL_').replace('DRIVER_', 'DRV_');
        g.fillText(lab, x - g.measureText(lab).width / 2, y + 4);
      });
      g.fillStyle = sim.colors.text;
      g.font = '11px ui-monospace, monospace';
      g.fillText('state=' + E.state + '  version=' + E.version + '  charges=' + E.charges + '  in-flight msgs=' + E.inflight + '  events=' + E.events, 8, h - 8);
    }
    newTrip();
    log.log('Tap <b>Request ride</b> to start. Protections are OFF — try the ⚡ race and 👆👆 double-tap, then enable protections and repeat.', 'info');
    ctx.interval(() => {
      if (!E) return;
      wall += 50;
      E.runUntil(E.now + 50);
      setStats(E.an);
      draw();
    }, 50);

    /* batch runs */
    const runs = [];
    const LBL = ['dbl', 'ghost', 'lost', 'lostEv', 'phant', 'stuck', '409'];
    const describe = (o) => [o.occ ? 'OCC' : '—', o.idem ? 'idem' : '—', o.pub, o.cons ? 'idem-cons' : '—', o.serial ? 'serial' : '—'].join(' · ');
    const renderRuns = () => {
      $('tl-runs').innerHTML = c.table(['Run', 'Protections', 'Trips', 'Trips w/ anomaly', 'Double charge', 'Ghost', 'Lost upd.', 'Lost ev.', 'Phantom', 'Stuck', 'Confusing 409'],
        runs.slice(-6).map((r) => [r.name, r.desc, r.n, r.t.bad, r.t.double, r.t.ghost, r.t.lost, r.t.levent, r.t.phantom, r.t.stuck, r.t.c409]));
    };
    const doRun = (name, o, seed) => {
      const t = runBatch(o, 300, seed);
      runs.push({ name, desc: describe(o), n: 300, t });
      return t;
    };
    let batchSeed = 11;
    $('tl-batch').addEventListener('click', () => {
      const o = opts();
      const t = doRun('#' + (runs.length + 1), o, batchSeed++);
      setStats(t);
      sim.barChart($('tl-bars'), { labels: LBL, values: AN_KEYS.map(([k]) => t[k]), colors: AN_KEYS.map(([k]) => (t[k] ? sim.colors.miss : sim.colors.hit)) });
      renderRuns();
      log.log('Batch of 300 trips (' + describe(o) + '): ' + t.bad + ' trips with anomalies, ' + t.double + ' double charges, ' + t.ghost + ' ghost trips, ' + t.stuck + ' stuck.', t.bad ? 'warn' : 'ok');
    });
    $('tl-compare').addEventListener('click', () => {
      const base = opts();
      const off = Object.assign({}, base, { occ: false, idem: false, pub: 'commit-publish', cons: false, serial: false });
      const on = Object.assign({}, base, { occ: true, idem: true, pub: 'outbox', cons: true, serial: true });
      const seed = batchSeed++;
      const a = doRun('all OFF', off, seed), b = doRun('all ON', on, seed);
      setStats(b);
      const labels = [], values = [], colors = [];
      AN_KEYS.forEach(([k], i) => { labels.push(LBL[i]); values.push(a[k]); colors.push(sim.colors.miss); labels.push(''); values.push(b[k]); colors.push(sim.colors.hit); });
      sim.barChart($('tl-bars'), { labels, values, colors });
      renderRuns();
      log.log('Same 300 scripts, same network chaos. Red bars = protections off, green = on. Off: ' + a.bad + ' trips with anomalies; on: ' + b.bad + '.', 'ok');
    });
  }

  /* ------------------------------------------------------------------ */
  /* LAB 2 wiring — saga simulator                                        */
  /* ------------------------------------------------------------------ */
  const SAGA_STEPS = [
    { n: 'Reserve driver', short: 'reserve', lat: 30, comp: 'Release driver' },
    { n: 'Authorize payment', short: 'auth', lat: 250, comp: 'Void authorization hold' },
    { n: 'Create trip (pivot)', short: 'trip', lat: 20 },
    { n: 'Notify rider & driver', short: 'notify', lat: 50 },
  ];
  function simulateSaga(o, rnd, tr) {
    const orch = o.mode === 'orch';
    const done = [false, false, false, false];
    const res = { ok: false, comp: false, hold: false, drv: false, orphan: false, lat: 0, msgs: 0 };
    let t = 0;
    const emit = (kind, step, text) => { if (tr) tr.push({ t, kind, step, text }); };
    const leak = (why) => {
      if (done[2]) { if (!done[3]) res.orphan = true; }
      else { if (done[0]) res.drv = true; if (done[1]) res.hold = true; }
      emit('leak', -1, why);
    };
    const end = () => { res.lat = t; return res; };
    emit('start', -1, orch ? 'Workflow started (workflow id = booking-123, idempotent start)' : 'RideRequested event published');
    for (let k = 0; k < 4; k++) {
      if (rnd() < o.crash) {
        if (o.durable) {
          t += 2000 + rnd() * 2000;
          res.msgs += 1;
          emit('crash', k, orch ? '💀 worker crashed before “' + SAGA_STEPS[k].n + '” → another worker replays history and continues (activity re-run is safe: idempotency key)' : '💀 service crashed before handling the event → outbox/consumer offset redelivers it');
        } else {
          emit('crash', k, orch ? '💀 in-memory orchestrator crashed before “' + SAGA_STEPS[k].n + '” — saga state is gone' : '💀 service crashed between DB commit and publish — event lost, nobody continues');
          leak('Saga abandoned after ' + k + ' completed step(s)');
          return end();
        }
      }
      let attempt = 0, ok = false, permanent = false;
      for (;;) {
        attempt++;
        emit('run', k, (orch ? 'orchestrator → ' : 'event → ') + SAGA_STEPS[k].n + (attempt > 1 ? ' (attempt ' + attempt + ')' : ''));
        t += SAGA_STEPS[k].lat * (0.6 + 0.8 * rnd()) + (orch ? 15 : 5);
        res.msgs += orch ? 2 : 1;
        if (rnd() >= o.f[k]) { ok = true; break; }
        const transient = k === 3 || rnd() < 0.6;
        const maxA = k === 3 ? 10 : 4;
        if (transient && o.retry && attempt < maxA) {
          t += 200 * Math.pow(2, Math.min(attempt - 1, 4));
          emit('retry', k, '⚠ transient failure (timeout/503) → retry with backoff, same idempotency key');
          continue;
        }
        permanent = !transient;
        break;
      }
      if (ok) { done[k] = true; emit('done', k, '✔ ' + SAGA_STEPS[k].n + ' done'); continue; }
      if (k === 3) {
        emit('fail', 3, '✗ notify failed and is not retried → trip exists but nobody was told');
        res.orphan = true;
        return end();
      }
      emit('fail', k, '✗ ' + SAGA_STEPS[k].n + ' failed ' + (permanent ? '(permanent: e.g. card declined / driver offline)' : '(transient, retries disabled)') + ' → compensate');
      const t0 = t;
      let tMax = 0, clean = true;
      for (let j = k - 1; j >= 0; j--) {
        if (!o.durable && rnd() < o.crash) {
          emit('compfail', j, '💀 crash while compensating “' + SAGA_STEPS[j].n + '” — compensation forgotten');
          clean = false;
          if (j === 0) res.drv = true; else res.hold = true;
          continue;
        }
        let ca = 0, cok = false, dt = 0;
        for (;;) {
          ca++;
          dt += SAGA_STEPS[j].lat * (0.6 + 0.8 * rnd()) + (orch ? 15 : 5);
          res.msgs += orch ? 2 : 1;
          if (rnd() >= o.cfail) { cok = true; break; }
          if (!o.cretry || ca >= 12) break;
          dt += 300 * Math.min(ca, 5);
          emit('retry', j, '⚠ compensation “' + SAGA_STEPS[j].comp + '” failed → retry');
        }
        if (orch) t += dt; else tMax = Math.max(tMax, dt);
        if (cok) { done[j] = false; emit('comp', j, '↩ ' + SAGA_STEPS[j].comp + (orch ? '' : ' (service reacted to the failure event)')); }
        else {
          clean = false;
          if (j === 0) res.drv = true; else res.hold = true;
          emit('compfail', j, '✗ ' + SAGA_STEPS[j].comp + ' failed and was not retried → resource leaked');
        }
      }
      if (!orch) t = t0 + tMax;
      res.comp = clean;
      emit(clean ? 'end' : 'leak', -1, clean ? 'Saga compensated cleanly — rider sees “couldn’t book, no charge”' : 'Saga ended with leaked resources');
      return end();
    }
    res.ok = true;
    emit('end', -1, '🎉 Booking saga completed');
    return end();
  }

  function wireSaga(root, ctx) {
    const $ = (id) => root.querySelector('#' + id);
    if (!$('sg-canvas')) return;
    const log = sim.logger($('sg-log'), { max: 120 });
    const sl = ['sg-f0', 'sg-f1', 'sg-f2', 'sg-f3', 'sg-crash', 'sg-cfail'];
    const sync = () => sl.forEach((id) => { $(id + '-v').textContent = $(id).value + '%'; });
    sl.forEach((id) => $(id).addEventListener('input', sync));
    sync();
    const opts = () => ({
      mode: $('sg-mode').value,
      f: [0, 1, 2, 3].map((i) => +$('sg-f' + i).value / 100),
      crash: +$('sg-crash').value / 100, cfail: +$('sg-cfail').value / 100,
      durable: $('sg-durable').checked, retry: $('sg-retry').checked, cretry: $('sg-cretry').checked,
    });
    const st = { status: ['idle', 'idle', 'idle', 'idle'], cur: null, mode: 'orch', banner: 'Press “Run one” to animate a booking saga' };
    const COL = { idle: 'rgba(30,41,59,0.9)', run: '#3b82f6', done: '#16a34a', fail: '#dc2626', comp: '#d97706', leak: '#7f1d1d', retry: '#ca8a04' };
    function draw() {
      const p = sim.prepCanvas($('sg-canvas'));
      if (!p) return;
      const { ctx: g, w, h } = p;
      g.clearRect(0, 0, w, h);
      const orch = st.mode === 'orch';
      const bw = Math.min(170, w / 5), bh = 46, y = h * 0.58;
      const xs = [0, 1, 2, 3].map((i) => w * (0.14 + i * 0.24));
      g.font = '11px ui-monospace, monospace';
      if (orch) {
        const cx = w / 2, cy = h * 0.16;
        g.fillStyle = 'rgba(99,102,241,0.25)'; g.strokeStyle = sim.colors.accent; g.lineWidth = 1.5;
        g.fillRect(cx - 120, cy - 18, 240, 36); g.strokeRect(cx - 120, cy - 18, 240, 36);
        g.fillStyle = sim.colors.text;
        const lab = 'Workflow (orchestrator)' + (opts().durable ? ' · durable history' : ' · in-memory');
        g.fillText(lab, cx - g.measureText(lab).width / 2, cy + 4);
        xs.forEach((x, i) => {
          const active = st.cur && st.cur.step === i;
          g.strokeStyle = active ? COL[st.status[i]] || sim.colors.accent : 'rgba(148,163,184,0.25)';
          g.lineWidth = active ? 3 : 1;
          g.beginPath(); g.moveTo(cx, cy + 18); g.lineTo(x, y - bh / 2); g.stroke();
        });
      } else {
        g.strokeStyle = 'rgba(148,163,184,0.5)'; g.lineWidth = 2;
        g.beginPath(); g.moveTo(w * 0.04, h * 0.88); g.lineTo(w * 0.96, h * 0.88); g.stroke();
        g.fillStyle = sim.colors.muted;
        g.fillText('Kafka (events: RideRequested → DriverReserved → PaymentAuthorized → TripCreated / …Failed)', w * 0.04, h * 0.95);
        xs.forEach((x, i) => {
          g.strokeStyle = st.cur && st.cur.step === i ? COL[st.status[i]] : 'rgba(148,163,184,0.3)';
          g.lineWidth = st.cur && st.cur.step === i ? 3 : 1;
          g.beginPath(); g.moveTo(x, y + bh / 2); g.lineTo(x, h * 0.88); g.stroke();
        });
      }
      xs.forEach((x, i) => {
        const s = st.status[i];
        g.fillStyle = COL[s] || COL.idle;
        g.strokeStyle = i === 2 ? sim.colors.warn : 'rgba(148,163,184,0.7)';
        g.lineWidth = i === 2 ? 2 : 1;
        g.fillRect(x - bw / 2, y - bh / 2, bw, bh); g.strokeRect(x - bw / 2, y - bh / 2, bw, bh);
        g.fillStyle = '#f8fafc';
        const a = SAGA_STEPS[i].n, b = s;
        g.fillText(a, x - g.measureText(a).width / 2, y - 3);
        g.fillText(b, x - g.measureText(b).width / 2, y + 13);
      });
      g.fillStyle = sim.colors.text;
      g.font = '12px system-ui, sans-serif';
      const text = st.banner.length > 140 ? st.banner.slice(0, 137) + '…' : st.banner;
      g.fillText(text, 10, h * 0.36);
    }
    let seed = 100, timer = null;
    $('sg-one').addEventListener('click', () => {
      const o = opts();
      const tr = [];
      const r = simulateSaga(o, sim.rng(seed++), tr);
      st.status = ['idle', 'idle', 'idle', 'idle']; st.cur = null; st.mode = o.mode; st.banner = '';
      log.clear();
      let i = 0;
      if (timer) clearInterval(timer);
      const tick = () => {
        if (i >= tr.length) {
          clearInterval(timer); timer = null;
          log.log('Outcome: ' + (r.ok ? 'completed' : r.comp ? 'compensated cleanly' : 'INCONSISTENT') + ' · latency ' + sim.fmtMs(r.lat) + ' · ' + r.msgs + ' messages', r.ok || r.comp ? 'ok' : 'err');
          return;
        }
        const e = tr[i++];
        if (e.step >= 0) {
          st.status[e.step] = e.kind === 'run' ? 'run' : e.kind === 'done' ? 'done' : e.kind === 'fail' ? 'fail' : e.kind === 'comp' ? 'comp' : e.kind === 'compfail' ? 'leak' : e.kind === 'retry' ? 'retry' : e.kind === 'crash' ? 'fail' : st.status[e.step];
          if (e.kind === 'crash' && o.durable) st.status[e.step] = 'retry';
        }
        st.cur = e; st.banner = e.text;
        log.log('<span class="mono">+' + Math.round(e.t) + 'ms</span> ' + e.text, e.kind === 'done' || e.kind === 'end' || e.kind === 'comp' ? 'ok' : e.kind === 'fail' || e.kind === 'leak' || e.kind === 'compfail' ? 'err' : e.kind === 'retry' || e.kind === 'crash' ? 'warn' : 'info');
        draw();
      };
      timer = setInterval(tick, 550);
      ctx.onCleanup(() => { if (timer) clearInterval(timer); });
      tick();
    });
    const setStat = (id, v, tone) => { const el = $(id); el.querySelector('.stat-value').textContent = v; el.className = 'stat' + (tone ? ' stat-' + tone : ''); };
    $('sg-many').addEventListener('click', () => {
      const o = opts();
      const rnd = sim.rng(seed++);
      const N = 1000;
      let ok = 0, comp = 0, hold = 0, drv = 0, orphan = 0, msgs = 0;
      const lats = [];
      for (let i = 0; i < N; i++) {
        const r = simulateSaga(o, rnd, null);
        if (r.ok) ok++; else if (r.comp) comp++;
        if (r.hold) hold++; if (r.drv) drv++; if (r.orphan) orphan++;
        msgs += r.msgs; lats.push(r.lat);
      }
      lats.sort((a, b) => a - b);
      setStat('sg-s-ok', ok, 'good');
      setStat('sg-s-comp', comp, comp ? 'warn' : 'good');
      setStat('sg-s-hold', hold, hold ? 'bad' : 'good');
      setStat('sg-s-drv', drv, drv ? 'bad' : 'good');
      setStat('sg-s-orphan', orphan, orphan ? 'bad' : 'good');
      setStat('sg-s-msgs', (msgs / N).toFixed(1));
      setStat('sg-s-lat', sim.fmtMs(lats[Math.floor(N * 0.99)]));
      sim.barChart($('sg-bars'), { labels: ['completed', 'compensated', 'leaked hold', 'stuck driver', 'orphan trip'], values: [ok, comp, hold, drv, orphan], colors: [sim.colors.hit, sim.colors.warn, sim.colors.miss, sim.colors.miss, sim.colors.miss] });
      const bad = hold + drv + orphan;
      log.log('1,000 sagas (' + (o.mode === 'orch' ? 'orchestration' : 'choreography') + ', durable=' + o.durable + ', retries=' + o.retry + ', comp-retries=' + o.cretry + '): ' + ok + ' completed, ' + comp + ' compensated, ' + bad + ' with leaks. ' +
        (bad ? 'Leaks come from lost progress (non-durable) or compensations that give up.' : 'Every saga ended consistent — exactly what durable progress + retried compensations buy.'), bad ? 'warn' : 'ok');
    });
    $('sg-mode').addEventListener('change', () => { st.mode = $('sg-mode').value; draw(); });
    st.mode = $('sg-mode').value;
    draw();
  }

  CA.register({
    id: 'trip-lifecycle',
    section: 'platform',
    order: 140,
    title: 'Trip Lifecycle: State Machines, Sagas & Exactly-Once Effects',
    level: 'Expert',
    minutes: 45,
    labs: 2,
    tags: ['state machine', 'optimistic locking', 'idempotency', 'outbox', 'sagas', 'Cadence/Temporal', 'CQRS'],
    summary: 'Model the trip as a guarded state machine, make every effect exactly-once in effect (OCC, idempotency keys, outbox, idempotent consumers), and orchestrate multi-step bookings with sagas and durable timers.',
    render(root, ctx) {
      root.innerHTML = partIntro() + partStorage() + partWorkflows() + partLab1() + partLab2() + partScenarios() + partEnd();
      wireTrip(root, ctx);
      wireSaga(root, ctx);
    },
  });
})();
