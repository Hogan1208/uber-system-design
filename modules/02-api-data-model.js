(function () {
  const { c, sim } = CA;

  const STYLE = `<style>
    .m-api-data-model .ad-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 14px; }
    @media (max-width: 900px) { .m-api-data-model .ad-grid { grid-template-columns: 1fr; } }
    .m-api-data-model .ad-fields { display: flex; flex-wrap: wrap; gap: 6px 14px; }
    .m-api-data-model .ad-fields label { font-size: 0.85em; }
    .m-api-data-model .ad-hex { font-family: var(--mono); font-size: 0.78em; background: #050913; border: 1px solid var(--border); border-radius: 8px; padding: 8px 10px; max-height: 260px; overflow: auto; }
    .m-api-data-model .ad-hex .f { display: grid; grid-template-columns: 150px 1fr 60px; gap: 8px; border-bottom: 1px solid #0f172a; padding: 2px 0; }
    .m-api-data-model .ad-hex .f span:nth-child(2) { color: #fdba74; word-break: break-all; }
    .m-api-data-model .ad-hex .f span:nth-child(3) { color: #86efac; text-align: right; }
    .m-api-data-model .ad-json { font-family: var(--mono); font-size: 0.76em; background: #050913; border: 1px solid var(--border); border-radius: 8px; padding: 8px 10px; white-space: pre-wrap; word-break: break-all; max-height: 260px; overflow: auto; color: #c3e88d; }
    .m-api-data-model .ad-opt { display: grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); gap: 8px; margin: 8px 0; }
    .m-api-data-model .ad-opt button { text-align: left; }
    .m-api-data-model .ad-opt button.sel { outline: 2px solid var(--accent); background: #1e3a8a; }
    .m-api-data-model .ad-verdict { padding: 8px 12px; border-radius: 8px; border: 1px solid var(--border); background: var(--bg2); margin: 8px 0; font-size: 0.92em; }
    .m-api-data-model .ad-sl { display: inline-flex; gap: 6px; align-items: center; }
  </style>`;

  const HTTP_RIDER = `
# 1) Fare estimate — cheap, cacheable per (origin cell, dest cell, product), returns a price lock
POST /v1/fare-estimates
Authorization: Bearer eyJhbGciOiJFUzI1NiIs...        (short-lived access token, ~15 min)
Content-Type: application/json
{ "pickup":  {"lat": 37.77493, "lng": -122.41942},
  "dropoff": {"lat": 37.62131, "lng": -122.37896},
  "products": ["UBERX", "UBERXL"] }

200 OK
{ "estimates": [
    { "product": "UBERX",  "quote_id": "q_01JBV6Y3K8...", "fare": {"amount": 3150, "currency": "USD"},
      "surge_multiplier": 1.3, "pickup_eta_s": 240, "trip_duration_s": 1260,
      "expires_at": "2026-10-30T13:12:00Z" },
    { "product": "UBERXL", "quote_id": "q_01JBV6Y3KC...", "fare": {"amount": 4820, "currency": "USD"}, ... } ] }

# 2) Request a ride — MUST be idempotent (double taps, retries on flaky 3G)
POST /v1/rides
Idempotency-Key: 6f1c0b9e-2b4e-4d0b-9a43-5f5a8e0e8a11     (client-generated UUID, reused on retry)
{ "quote_id": "q_01JBV6Y3K8...", "payment_method_id": "pm_tok_9f2...", "pickup": {...}, "dropoff": {...} }

201 Created                                   (a retry with the same key returns the SAME body, 200)
Location: /v1/rides/r_01JBV70QX2...
{ "ride_id": "r_01JBV70QX2...", "status": "MATCHING", "fare": {"amount": 3150, "currency": "USD"},
  "version": 1, "stream": "wss://rt.example.com/v1/stream" }

409 Conflict   { "error": "QUOTE_EXPIRED", "new_quote": {...} }        (never silently re-price)
409 Conflict   { "error": "ACTIVE_RIDE_EXISTS", "ride_id": "r_..." }   (one active ride per rider)
429 Too Many Requests   Retry-After: 2

# 3) Read state (fallback when push channel is down; ETag makes polling cheap)
GET /v1/rides/r_01JBV70QX2...
If-None-Match: "v7"
304 Not Modified          | 200 OK { "status": "DRIVER_EN_ROUTE", "driver": {...}, "vehicle": {...}, "version": 8 }

# 4) Cancel — conditional on the version the client saw, to make the cancel/accept race explicit
POST /v1/rides/r_01JBV70QX2.../cancel
If-Match: "v1"
{ "reason": "CHANGED_MIND" }
200 OK { "status": "CANCELLED_BY_RIDER", "cancellation_fee": {"amount": 0, "currency": "USD"} }
412 Precondition Failed { "status": "DRIVER_EN_ROUTE", "version": 2 }  -> app re-renders, asks again (fee may apply)

# 5) Rate (async, idempotent per ride+rater)
PUT /v1/rides/r_01JBV70QX2.../rating      { "stars": 5, "tags": ["CLEAN_CAR"], "tip": {"amount": 300} }
`;

  const HTTP_DRIVER = `
# Go online / offline (state change; strongly consistent in the supply service)
POST /v1/drivers/me/status        { "status": "ONLINE", "vehicle_id": "v_88...", "products": ["UBERX"] }
200 OK                            { "status": "ONLINE", "session_id": "ds_5c...", "location_interval_ms": 4000 }
                                  ^ server controls cadence (adaptive: 4 s on duty, slower when idle/low battery)

# Location — NOT one HTTP request per ping. One long-lived stream per driver session:
gRPC  rpc StreamLocations(stream LocationBatch) returns (stream ServerHint)
      client sends a batch every ~4 s (1–N points), server replies with hints:
      { "next_interval_ms": 4000 }, { "resync": true }, offers are pushed on a separate channel

# Offer handling (offer pushed via realtime channel; response via API)
POST /v1/offers/o_77.../accept    Idempotency-Key: ...    { "offer_version": 3 }
200 OK   { "ride_id": "r_01JBV70QX2...", "status": "DRIVER_EN_ROUTE", "pickup": {...} }
410 Gone { "error": "OFFER_EXPIRED" }        (15 s timeout passed — the server is the clock, not the phone)
409      { "error": "RIDE_CANCELLED" }      (rider cancelled first — cancel/accept race lost)
POST /v1/offers/o_77.../decline   { "reason": "TOO_FAR" }

# Trip transitions — guarded state machine, optimistic concurrency on version, idempotent
POST /v1/rides/{id}/arrive   If-Match: "v3"    { "at": "...", "loc": {...} }
POST /v1/rides/{id}/start    If-Match: "v4"    { "at": "...", "loc": {...}, "pin": "4821" }
POST /v1/rides/{id}/end      If-Match: "v5"    { "at": "...", "loc": {...}, "odometer_m": 18234 }
   -> each accepts a client timestamp (device clock, sanity-checked) because a driver may end the
      trip offline in a tunnel and sync 3 minutes later; server records both client_at and server_at
`;

  const PROTO = `
syntax = "proto3";
package uber.dispatch.v1;

// ---- Supply: live location & driver state (in-memory geo index behind it) ----
service SupplyService {
  rpc IngestLocations(stream LocationBatch) returns (stream IngestAck);       // from edge
  rpc FindCandidates(FindCandidatesRequest) returns (FindCandidatesResponse); // k-ring search
  rpc TryReserve(TryReserveRequest) returns (TryReserveResponse);             // CAS on driver state
}
message LocationPoint {
  sint32 lat_e7 = 1;   // degrees * 1e7  (≈1.1 cm), zigzag varint
  sint32 lng_e7 = 2;
  uint64 ts_ms = 3;    // device time; server stamps receive time separately
  uint32 speed_cms = 4;
  uint32 heading_deg = 5;
  uint32 accuracy_dm = 6;
}
message LocationBatch { bytes driver_id = 1; uint32 seq = 2; repeated LocationPoint points = 3; }
message FindCandidatesRequest {
  uint64 h3_cell = 1; uint32 k_rings = 2; repeated string products = 3; uint32 limit = 4;
}
message Candidate { bytes driver_id = 1; uint64 h3_cell = 2; uint32 straight_line_m = 3; uint64 state_version = 4; }
message FindCandidatesResponse { repeated Candidate candidates = 1; }
message TryReserveRequest { bytes driver_id = 1; uint64 expected_version = 2; bytes ride_id = 3; uint32 ttl_ms = 4; }
message TryReserveResponse { bool ok = 1; uint64 new_version = 2; }

// ---- ETA ----
service EtaService {
  rpc BatchEta(BatchEtaRequest) returns (BatchEtaResponse);   // one origin set → one destination
}
message BatchEtaRequest { repeated LatLng origins = 1; LatLng destination = 2; uint32 deadline_ms = 3; }
message BatchEtaResponse { repeated uint32 eta_s = 1; repeated bool approximate = 2; }
message LatLng { sint32 lat_e7 = 1; sint32 lng_e7 = 2; }

// ---- Trip ----
service TripService {
  rpc CreateRide(CreateRideRequest) returns (Ride);              // idempotency_key required
  rpc Transition(TransitionRequest) returns (Ride);              // guarded state machine
}
message CreateRideRequest { string idempotency_key = 1; bytes rider_id = 2; string quote_id = 3; string payment_method_id = 4; }
message TransitionRequest { bytes ride_id = 1; RideStatus to = 2; uint64 expected_version = 3; bytes actor_id = 4; }
enum RideStatus { RIDE_STATUS_UNSPECIFIED = 0; MATCHING = 1; DRIVER_EN_ROUTE = 2; ARRIVED = 3;
                  ON_TRIP = 4; COMPLETED = 5; CANCELLED_BY_RIDER = 6; CANCELLED_BY_DRIVER = 7; NO_DRIVERS = 8; }
message Ride { bytes ride_id = 1; RideStatus status = 2; uint64 version = 3; /* ... */ }
`;

  const GO_IDEMP = `
// Idempotency for POST /v1/rides — two layers:
//  (1) fast path: Redis claim on the key (dedupes concurrent double-taps in ms)
//  (2) source of truth: UNIQUE(rider_id, idempotency_key) in the trips store, same txn as the insert
func (h *RideHandler) CreateRide(ctx context.Context, riderID, idemKey string, req CreateRideReq) (*Ride, error) {
    k := "idem:ride:" + riderID + ":" + idemKey
    ok, err := h.redis.SetNX(ctx, k, "IN_PROGRESS", 24*time.Hour).Result()
    if err != nil { /* Redis down: fall through, the DB constraint still protects us */ }
    if err == nil && !ok {
        if v, _ := h.redis.Get(ctx, k).Result(); v != "IN_PROGRESS" {
            return decodeRide(v), nil                      // replay the stored response
        }
        return nil, ErrInProgress                          // 409 + Retry-After: 1
    }
    ride, err := h.trips.InsertRide(ctx, riderID, idemKey, req) // INSERT ... unique (rider_id, idem_key)
    if errors.Is(err, ErrDuplicateKey) {
        ride, err = h.trips.GetByIdemKey(ctx, riderID, idemKey) // someone else won: return theirs
    }
    if err != nil { h.redis.Del(ctx, k); return nil, err }   // allow a clean retry
    h.redis.Set(ctx, k, encodeRide(ride), 24*time.Hour)
    return ride, nil
}
`;

  const JAVA_TRANSITION = `
// Guarded, idempotent trip transition with optimistic concurrency (JDBC, MySQL/InnoDB).
public Ride transition(String rideId, Status from, Status to, long expectedVersion, String actor) {
    if (!StateMachine.allowed(from, to)) throw new IllegalTransition(from, to);
    try (Connection c = ds.getConnection()) {
        c.setAutoCommit(false);
        int n;
        try (PreparedStatement ps = c.prepareStatement(
              "UPDATE trips SET status = ?, version = version + 1, updated_at = NOW(6) " +
              "WHERE trip_id = ? AND status = ? AND version = ?")) {
            ps.setString(1, to.name()); ps.setBytes(2, uuid(rideId));
            ps.setString(3, from.name()); ps.setLong(4, expectedVersion);
            n = ps.executeUpdate();
        }
        if (n == 0) {                       // lost a race or a duplicate retry
            c.rollback();
            Ride cur = load(rideId);
            if (cur.status() == to) return cur;          // idempotent replay: already done
            throw new VersionConflict(cur);              // 409/412 with current state
        }
        insertEvent(c, rideId, from, to, expectedVersion + 1, actor);   // trip_events, same txn
        insertOutbox(c, "trip.status_changed", rideId, to);            // transactional outbox → Kafka
        c.commit();
        return load(rideId);
    }
}
`;

  const SQL_DDL = `
-- Trips: system of record. Sharded by trip_id (hash). ~4 KB/trip incl. events.
CREATE TABLE trips (
  trip_id          BINARY(16)   NOT NULL,          -- = hash(rider_id, idempotency_key): dedupes retries on the PK
  rider_id         BINARY(16)   NOT NULL,
  driver_id        BINARY(16)   NULL,
  vehicle_id       BINARY(16)   NULL,
  city_id          INT          NOT NULL,
  product          VARCHAR(16)  NOT NULL,          -- UBERX, UBERXL...
  status           VARCHAR(24)  NOT NULL,          -- MATCHING, DRIVER_EN_ROUTE, ARRIVED, ON_TRIP, COMPLETED, CANCELLED_*
  version          BIGINT       NOT NULL DEFAULT 1,
  quote_id         VARCHAR(32)  NOT NULL,
  fare_amount      BIGINT       NOT NULL,          -- minor units (cents); never FLOAT for money
  currency         CHAR(3)      NOT NULL,
  surge_multiplier DECIMAL(4,2) NOT NULL,
  pickup_lat_e7    INT NOT NULL, pickup_lng_e7  INT NOT NULL,
  dropoff_lat_e7   INT NOT NULL, dropoff_lng_e7 INT NOT NULL,
  requested_at     DATETIME(6)  NOT NULL,
  accepted_at      DATETIME(6)  NULL, started_at DATETIME(6) NULL, completed_at DATETIME(6) NULL,
  idempotency_key  VARCHAR(64)  NOT NULL,
  PRIMARY KEY (trip_id),
  UNIQUE KEY uk_rider_idem (rider_id, idempotency_key)   -- enforced per shard only; the deterministic PK is the real guard
);

-- Append-only transition log (audit, disputes, replay). Same shard as the trip.
CREATE TABLE trip_events (
  trip_id BINARY(16) NOT NULL, seq INT NOT NULL, from_status VARCHAR(24), to_status VARCHAR(24) NOT NULL,
  actor_type VARCHAR(8) NOT NULL, actor_id BINARY(16), client_at DATETIME(6), server_at DATETIME(6) NOT NULL,
  lat_e7 INT, lng_e7 INT, payload JSON,
  PRIMARY KEY (trip_id, seq)
);

-- Rider history: a SEPARATE index table sharded by rider_id (written async from the outbox/CDC)
CREATE TABLE rider_trips (
  rider_id BINARY(16) NOT NULL, requested_at DATETIME(6) NOT NULL, trip_id BINARY(16) NOT NULL,
  status VARCHAR(24) NOT NULL, fare_amount BIGINT, currency CHAR(3), city_id INT,
  PRIMARY KEY (rider_id, requested_at, trip_id)            -- newest-first scans with a cursor
);

-- Dispatch offers (short-lived, high churn; could live in a KV with TTL instead)
CREATE TABLE offers (
  offer_id BINARY(16) PRIMARY KEY, trip_id BINARY(16) NOT NULL, driver_id BINARY(16) NOT NULL,
  status VARCHAR(12) NOT NULL,      -- PENDING, ACCEPTED, DECLINED, EXPIRED, REVOKED
  offered_at DATETIME(6) NOT NULL, expires_at DATETIME(6) NOT NULL, eta_s INT, version INT NOT NULL,
  KEY k_trip (trip_id)
);

-- Price lock: immutable once written; TTL ~2–5 min (KV with TTL in practice)
CREATE TABLE fare_quotes (
  quote_id VARCHAR(32) PRIMARY KEY, rider_id BINARY(16) NOT NULL, product VARCHAR(16) NOT NULL,
  city_id INT NOT NULL, pickup_cell BIGINT NOT NULL, dropoff_cell BIGINT NOT NULL,   -- H3 res-9 cells
  amount BIGINT NOT NULL, currency CHAR(3) NOT NULL, surge_multiplier DECIMAL(4,2) NOT NULL,
  pricing_version VARCHAR(32) NOT NULL, created_at DATETIME(6) NOT NULL, expires_at DATETIME(6) NOT NULL
);

-- Double-entry ledger: append-only; every money movement = >= 2 rows summing to zero
CREATE TABLE ledger_entries (
  entry_id BINARY(16) PRIMARY KEY, txn_id BINARY(16) NOT NULL, account_id BINARY(16) NOT NULL,
  amount BIGINT NOT NULL,           -- signed minor units; SUM(amount) per txn_id = 0
  currency CHAR(3) NOT NULL, trip_id BINARY(16), kind VARCHAR(24) NOT NULL,  -- FARE, TIP, FEE, REFUND, PAYOUT
  idempotency_key VARCHAR(64) NOT NULL, created_at DATETIME(6) NOT NULL,
  UNIQUE KEY uk_idem (idempotency_key, account_id), KEY k_acct (account_id, created_at)
);

CREATE TABLE ratings (
  trip_id BINARY(16) NOT NULL, rater_type CHAR(1) NOT NULL,   -- 'R' rider rates driver, 'D' driver rates rider
  ratee_id BINARY(16) NOT NULL, stars TINYINT NOT NULL, tags JSON, created_at DATETIME(6) NOT NULL,
  PRIMARY KEY (trip_id, rater_type)                          -- idempotent: one rating per side per trip
);

CREATE TABLE riders  (rider_id BINARY(16) PRIMARY KEY, phone_hash BINARY(32) UNIQUE, name VARCHAR(80),
                      default_payment_method_id VARCHAR(40), rating_avg DECIMAL(3,2), home_city_id INT, created_at DATETIME(6));
CREATE TABLE drivers (driver_id BINARY(16) PRIMARY KEY, name VARCHAR(80), city_id INT, status VARCHAR(16),
                      rating_avg DECIMAL(3,2), license_ok BOOLEAN, created_at DATETIME(6));
CREATE TABLE vehicles(vehicle_id BINARY(16) PRIMARY KEY, driver_id BINARY(16), plate VARCHAR(16), make VARCHAR(32),
                      model VARCHAR(32), color VARCHAR(16), seats TINYINT, products JSON, KEY k_driver (driver_id));
CREATE TABLE cities  (city_id INT PRIMARY KEY, name VARCHAR(64), country CHAR(2), tz VARCHAR(40), currency CHAR(3),
                      region VARCHAR(16),            -- home region for data residency & failover
                      config JSON);                  -- products, fees, offer timeout, cancellation rules
CREATE TABLE surge_zones (h3_cell BIGINT NOT NULL, product VARCHAR(16) NOT NULL, multiplier DECIMAL(4,2) NOT NULL,
                      computed_at DATETIME(6) NOT NULL, expires_at DATETIME(6) NOT NULL, PRIMARY KEY (h3_cell, product));
`;

  const CQL_LOC = `
-- Location history in Cassandra (or Parquet in the lake). Partition = driver + day bucket:
-- bounded partitions (≤ 21,600 points/day at 4 s), time-ordered clustering, TTL for privacy.
CREATE TABLE location_history (
  driver_id  uuid,
  day        date,
  ts         timestamp,
  lat_e7     int,
  lng_e7     int,
  speed_cms  int,
  heading    smallint,
  trip_id    uuid,
  PRIMARY KEY ((driver_id, day), ts)
) WITH CLUSTERING ORDER BY (ts DESC)
  AND default_time_to_live = 7776000        -- 90 days
  AND compaction = {'class': 'TimeWindowCompactionStrategy',
                    'compaction_window_unit': 'DAYS', 'compaction_window_size': 1};

-- "Where was driver D during trip T?"  -> one partition read with a ts range
SELECT ts, lat_e7, lng_e7 FROM location_history
 WHERE driver_id = ? AND day = ? AND ts >= ? AND ts <= ?;
`;

  const SQL_PAGE = `
-- Cursor (keyset) pagination for trip history — O(page) regardless of depth.
-- Cursor = base64({"t":"2026-10-12T08:01:22.120Z","id":"r_01JB..."}) — opaque to the client.
SELECT trip_id, requested_at, status, fare_amount, currency
  FROM rider_trips
 WHERE rider_id = ?
   AND (requested_at, trip_id) < (?, ?)          -- the cursor
 ORDER BY requested_at DESC, trip_id DESC
 LIMIT 20;
-- Avoid: LIMIT 20 OFFSET 4000 — scans and discards 4,000 rows; unstable under concurrent inserts.
`;

  CA.register({
    id: 'api-data-model',
    section: 'framing',
    order: 20,
    title: 'APIs, Protocols & Data Model',
    level: 'Intermediate',
    minutes: 45,
    labs: 2,
    tags: ['api', 'grpc', 'protobuf', 'websocket', 'idempotency', 'schema', 'sharding', 'partition key', 'data model'],
    summary:
      'Rider, driver and internal APIs with idempotency and versioned state transitions; protocol choices (REST, gRPC, WebSocket, MQTT, push); byte-level location payload design; and the full data model — which store holds what, partition keys, access patterns and hot-partition traps.',
    render(root, ctx) {
      const html1 = `
<h2>Why APIs and the data model come next</h2>
<p>Once requirements and numbers are on the board (<a href="#/requirements-estimation">previous module</a>), the API and data model
are where correctness lives. Most production incidents in ride-hailing are not "the geo index was slow" — they are <b>duplicate rides
from retries, a driver assigned twice, a cancel that raced an accept, an out-of-order "end trip"</b>. All of those are decided by
API contracts (idempotency, versions, timeouts) and by the data model (keys, constraints, which store owns the truth).</p>
${c.callout('key', 'Three API properties a staff candidate never forgets', '<ol><li><b>Idempotency</b> on every non-GET that has side effects (ride request, accept, transitions, payments).</li><li><b>Explicit versions / preconditions</b> on state transitions (<code>If-Match</code> / <code>expected_version</code>) so races resolve deterministically.</li><li><b>Server-owned clocks</b> for timeouts (offer expiry, quote expiry) — never trust the phone\'s clock for business deadlines.</li></ol>')}

<h2>Interview conversation: designing the APIs</h2>
${c.dialogue([
  { who: 'i', text: 'Walk me through the API for requesting a ride.' },
  { who: 'bad', text: '"<code>POST /ride</code> with pickup and dropoff, returns the driver." <span class="muted">(synchronous, blocks until a driver accepts — up to a minute; no idempotency; no price lock)</span>' },
  { who: 'good', text: 'Blocking an HTTP request for 15–60 s of human think-time ties up connections and fails on every mobile network blip; a retry creates a second ride; and the rider can be charged a different price than shown.' },
  { who: 'c', text: 'Two calls. First <code>POST /v1/fare-estimates</code> returns per-product quotes with a <code>quote_id</code> and an expiry, so the price the rider sees is locked. Then <code>POST /v1/rides</code> with the <code>quote_id</code>, a payment method token, and an <b>Idempotency-Key header</b> generated by the client once per tap. It returns <b>201 immediately</b> with <code>status: MATCHING</code> — matching is asynchronous. Progress is pushed over the realtime channel, with <code>GET /v1/rides/{id}</code> as a polling fallback using ETags.' },
  { who: 'i', text: 'The rider double-taps and the network retries. What exactly happens?' },
  { who: 'c', text: 'Both requests carry the same key. The first claims <code>idem:ride:{rider}:{key}</code> in Redis with SETNX; the concurrent second sees IN_PROGRESS and gets a 409 with Retry-After: 1; when it retries it gets the stored 201 body. If Redis is down, the database still has a <b>unique constraint on (rider_id, idempotency_key)</b> in the same transaction as the trip insert — so the second insert fails and we return the existing ride. I also enforce <b>one active ride per rider</b> as a separate invariant, because a buggy client might generate a new key per retry.' },
  { who: 'i', text: 'Wait — if trips are sharded by trip_id, how does a unique constraint on (rider_id, key) work? Those rows may land on different shards.' },
  { who: 'c', text: 'Good catch — a unique index is only enforced within a shard. Two options. (a) <b>Derive the trip_id deterministically</b> from (rider_id, idempotency_key) — e.g. a hash-based UUID — so a duplicate request maps to the <i>same</i> primary key on the <i>same</i> shard and the insert conflicts on the PK. (b) Keep a small <b>idempotency table sharded by rider_id</b> written first, then the trip. I prefer (a): no extra hop, and correctness doesn\'t depend on Redis.' },
  { who: 'good', text: 'The interviewer probed a real distributed-systems gap (global uniqueness across shards). The candidate acknowledged it immediately and gave two concrete fixes with a preference and reason.' },
  { who: 'i', text: 'How does the driver send location? REST every 4 seconds?' },
  { who: 'c', text: 'No — a request per ping means a TLS record, HTTP headers (often 500+ bytes with a bearer token) and a radio wake-up every 4 s. I\'d use one long-lived bidirectional stream per driver session — gRPC over HTTP/2 or a WebSocket — and send compact protobuf points, optionally batching 2–3 points when the network is poor. The payload is ~30–50 bytes instead of ~300 bytes of JSON plus ~600 bytes of headers. At 250K pings/s that\'s the difference between ~50 MB/s and ~250 MB/s of ingest — real money and real battery.' },
  { who: 'i', text: 'And how does the rider get updates?' },
  { who: 'c', text: 'Server push over the same kind of persistent channel — the server knows when something changes (driver accepted, location moved), so polling would waste ~90% of requests and add up to one poll interval of latency. For when the app is backgrounded or the socket is dead, we fall back to <b>platform push (APNs/FCM)</b> for important events — "driver arriving" — and the app re-syncs state with GET on foreground. Every pushed message carries the ride <code>version</code>, so the client ignores stale or duplicate messages.' },
  { who: 'note', text: 'Note the pattern: every answer included a failure mode (retry, shard boundary, dead socket, out-of-order messages) and a mechanism for it.' },
], 'APIs: request a ride, then the hard follow-ups')}

<h2>Rider-facing APIs</h2>
<p>Public APIs are REST/JSON over HTTPS (or gRPC-Web/protobuf in a mature mobile stack) because of tooling, caching semantics and
debuggability; the hot real-time paths use persistent streams. Money is always in <b>integer minor units</b> plus currency.</p>
${c.code(HTTP_RIDER, { lang: 'text', title: 'Rider API — requests and responses' })}
${c.table(['Endpoint', 'Peak QPS (est.)', 'Latency SLO', 'Idempotent?', 'Notes'], [
  ['POST /v1/fare-estimates', '~3.5K', 'p99 &lt; 300 ms', 'Naturally (no side effect except quote row)', 'ETA + route + surge; cache per (origin cell, dest cell, product) for ~30 s.'],
  ['POST /v1/rides', '~1K (city spikes 10×)', 'p99 &lt; 500 ms to 201', '<b>Yes — Idempotency-Key</b>', 'Async: returns MATCHING; enforces one active ride.'],
  ['GET /v1/rides/{id}', '~10–50K (fallback polling)', 'p99 &lt; 100 ms', 'Yes (GET)', 'ETag / If-None-Match → 304; served from trip cache.'],
  ['POST /v1/rides/{id}/cancel', '~200', 'p99 &lt; 500 ms', 'Yes (state-based + If-Match)', 'Precondition on version exposes the race to the client.'],
  ['PUT /v1/rides/{id}/rating', '~300', 'Best effort', 'Yes (PUT on natural key)', 'Async consumer updates aggregates.'],
  ['GET /v1/riders/me/trips?cursor=', '~2K', 'p99 &lt; 300 ms', 'Yes', 'Keyset pagination on rider_trips index.'],
  ['Nearby cars (stream or GET /v1/supply?cell=)', '~400K', 'p99 &lt; 150 ms', 'Yes', 'Approximate + jittered positions; per-cell cache.'],
])}

<h2>Driver-facing APIs</h2>
${c.code(HTTP_DRIVER, { lang: 'text', title: 'Driver API — status, location stream, offers, transitions' })}
${c.details('Why the server, not the driver app, owns the offer timeout', `
<p>An offer has a deadline (say 15 s). If the phone decided when it expired, a phone with a skewed clock, a frozen UI thread or a
network partition could accept "in time" from its perspective 40 s later — after the server already re-offered the ride to someone else.
So the rule is: <b>the server records <code>expires_at</code> and the accept is a conditional write</b>
<code>UPDATE offers SET status='ACCEPTED' WHERE offer_id=? AND status='PENDING' AND expires_at &gt; NOW(6)</code>. The app shows a countdown
for UX only. A late accept gets 410 Gone, and the app shows "offer expired" — no ambiguity, no double assignment.</p>
<p>The flip side: network latency eats into the driver\'s decision time. Mature systems add a small grace window (e.g. +1–2 s) server-side
and measure <i>offer delivery latency</i> separately, so drivers on bad networks are not penalised in acceptance-rate metrics.</p>`)}
${c.details('Offline trip end: accepting client timestamps safely', `
<p>A driver ends a trip in an underground garage; the request reaches the server 3 minutes later. If the server used its own clock, the rider
would pay for 3 extra minutes. So transitions carry <code>client_at</code> and a location. The server accepts the client time if it is
(a) after the previous transition, (b) not in the future, (c) within a sanity window (e.g. ≤ 30 min late), and (d) consistent with the GPS trail.
Both times are stored. Fraud detection looks at systematic skews. This is a concrete example of "edge cases are where staff designs differ".</p>`)}

<h2>Internal service APIs (gRPC + protobuf)</h2>
<p>Inside the data centre, services talk gRPC over HTTP/2 with protobuf: schema-checked contracts, ~3–10× smaller than JSON, cheap
encoding, multiplexed streams, <b>deadlines that propagate</b> across hops, and generated clients in Go/Java/Python. Uber has publicly
described its move toward protobuf/gRPC-based RPC for service-to-service calls (alongside its earlier Thrift-based stack); the
details below are an illustrative design, not Uber\'s actual IDL.</p>
${c.code(PROTO, { lang: 'text', title: 'dispatch.proto (illustrative)' })}
${c.table(['Design choice in the IDL', 'Why'], [
  ['<code>sint32 lat_e7</code> instead of <code>double lat</code>', 'Zigzag varint of degrees×1e7 is 4–5 bytes vs 8 (+1 tag); ~1.1 cm precision is far beyond GPS accuracy (3–10 m).'],
  ['<code>uint64 state_version</code> on candidates', 'Lets dispatch do compare-and-set reservation: "reserve driver D if still at version 17".'],
  ['<code>deadline_ms</code> in ETA requests', 'Callee can return approximate ETAs (haversine × road factor) instead of blowing the caller\'s budget.'],
  ['<code>RIDE_STATUS_UNSPECIFIED = 0</code>', 'Proto3 default is 0; a missing field must not be mistaken for a real state.'],
  ['Field numbers never reused', 'Old clients in the wild (mobile apps live for years) must decode new messages; removed fields are <code>reserved</code>.'],
])}

<h2>Protocol choices: which pipe for which traffic</h2>
<p>There is no single "right" protocol; there are four different traffic shapes, and each gets the protocol that fits it.</p>
${c.table(['Protocol', 'Shape', 'Strengths', 'Weaknesses', 'Use in Uber-like design'], [
  ['REST / JSON over HTTPS', 'Request/response', 'Universal tooling, caches, debuggable, easy auth', 'Verbose, per-request headers, no server push', 'Public rider/driver CRUD-ish calls: estimates, ride request, history, ratings.'],
  ['gRPC (HTTP/2 + protobuf)', 'Unary + client/server/bidi streams', 'Compact, typed contracts, deadlines, multiplexing, streaming', 'Needs HTTP/2 end-to-end; harder to debug; browser needs gRPC-Web', 'All internal service-to-service; driver location stream; modern mobile push channel.'],
  ['WebSocket', 'Bidirectional persistent', 'Full duplex, works through most proxies, small frames (2–14 B)', 'You build your own message semantics, acks, resume', 'Realtime channel for rider/driver apps if not using gRPC streams.'],
  ['MQTT', 'Pub/sub over persistent TCP', 'Tiny headers, QoS 0/1/2, built for flaky mobile/IoT links, keepalive tuned for battery', 'Broker infra, topic ACL complexity, less common in web stacks', 'Valid alternative for driver telemetry and push (some ride-hailing and delivery apps have used it).'],
  ['HTTP/2 server streaming / SSE', 'Server → client stream', 'Simple, HTTP-native, auto-reconnect with Last-Event-ID (SSE)', 'One direction only; SSE is text-only', 'Rider live updates (driver location, status) where the client rarely sends.'],
  ['Long polling', 'Held request until data or timeout', 'Works everywhere, through any proxy', 'Reconnect overhead per message, head-of-line delay, connection churn', 'Fallback when persistent connections are blocked.'],
  ['Short polling', 'Periodic GET', 'Trivial', 'Wasteful (most responses empty), latency = interval/2 on average', 'Only with ETag/304 as a degraded-mode fallback.'],
  ['Platform push (APNs / FCM)', 'Store-and-forward via OS vendor', 'Works when app is backgrounded/killed; battery-friendly', 'Best-effort, seconds of delay, payload ~4 KB, no ordering guarantee', 'Wake-up / critical alerts: "driver arriving", new offer when app backgrounded, receipts.'],
])}
${c.callout('info', 'What Uber has said publicly (approximate)', 'Uber\'s engineering blog describes how its apps originally relied heavily on polling, which created significant load and latency, and how it built <b>RAMEN</b> (Realtime Asynchronous MEssaging Network), a push platform that keeps a persistent connection to the app and delivers prioritised messages (initially using a Server-Sent-Events-style stream, per the blog). A later post describes rebuilding the push platform on <b>gRPC bidirectional streaming</b>. Treat specific details as approximate; the design lesson — move from polling to a managed push channel with acks, priorities and resumption — is the part to reuse. Deep dive in <a href="#/realtime-communication">Real-time Communication</a>.')}
${c.details('Message semantics on a push channel (what you must design yourself)', `
<ul>
<li><b>Ordering & dedupe:</b> every message for a ride carries <code>(ride_id, version)</code>; client applies only if version &gt; last applied. Duplicates are harmless.</li>
<li><b>Acks & resume:</b> server keeps a small per-user outbox (e.g. last 2 minutes or last N messages); on reconnect the client sends its last seen sequence, server replays the gap. If the gap is too large, server says <code>resync</code> and client does a GET.</li>
<li><b>Priorities:</b> an offer to a driver beats a "nearby cars" refresh. Separate queues per priority on the gateway; drop low-priority messages under backpressure.</li>
<li><b>Heartbeats:</b> mobile NATs drop idle TCP flows after ~30 s–5 min; send app-level pings (e.g. every 20–30 s) and detect dead connections server-side within ~1 heartbeat.</li>
<li><b>Fallback:</b> if a critical message (offer) is not acked within ~2 s, also send via APNs/FCM.</li>
</ul>`)}

<h2>Payload design for location updates (byte-level)</h2>
<p>Location is ~99% of message volume, so bytes per ping are a first-order cost: ingest bandwidth, Kafka disk, cross-AZ transfer,
and the driver\'s cellular plan and battery. Here is the exact math for one ping.</p>
${c.table(['Field', 'JSON (as text)', 'Protobuf encoding', 'Proto bytes'], [
  ['driver_id', '<code>"driver_id":"8f3a2c71-…-2e7d6b5a4c3b"</code> = 50 B', 'bytes(16), or <b>omitted</b> — the stream is already authenticated', '18 → 0'],
  ['lat', '<code>"lat":37.7749295</code> = 16 B', 'sint32 lat_e7 = 377749295 → zigzag → 5-byte varint + 1 tag', '6'],
  ['lng', '<code>"lng":-122.4194155</code> = 18 B', 'sint32, zigzag(−1224194155) = 2448388309 → 5 B + tag', '6'],
  ['ts', '<code>"ts":1730294400123</code> = 18 B', 'uint64 ms → 41 bits → 6-byte varint + tag', '7'],
  ['speed', '<code>"speed":11.2</code> = 12 B', 'uint32 cm/s = 1120 → 2 B + tag', '3'],
  ['heading', '<code>"heading":274</code> = 13 B', 'uint32 deg → 2 B + tag', '3'],
  ['accuracy', '<code>"accuracy":4.8</code> = 14 B', 'uint32 dm = 48 → 1 B + tag', '2'],
  ['status', '<code>"status":"ON_TRIP"</code> = 18 B', 'enum → 1 B + tag', '2'],
  ['seq', '<code>"seq":18234</code> = 11 B', 'uint32 → 3 B + tag', '4'],
  ['<b>Total</b>', '<b>180 B</b> (with braces/commas)', '', '<b>51 B</b> (33 B without driver_id)'],
])}
<p>Then <b>delta encoding inside a batch</b>: after the first point, each following point only needs <code>Δlat, Δlng, Δt</code>
(and speed/heading if changed). A car at 40 km/h moves ~45 m in 4 s ≈ 4,000 units of 1e-7° → zigzag 8,000 → a 2-byte varint.
Δt = 4000 ms → 2 bytes. So a delta point is ~14–17 bytes including its submessage header — about <b>10× smaller than the JSON point</b>.</p>
<p>But the payload is not the whole story: <b>per-message overhead</b> often dominates tiny payloads.</p>
${c.table(['Transport (per message)', 'Approx. overhead bytes', 'Breakdown (approximate)'], [
  ['HTTPS/1.1 request per ping', '~700–1,200 B', 'Request line + headers incl. bearer JWT (~500–900 B) + response headers (~150–250 B) + TLS records (~29 B each way) + TCP/IP (~52 B/packet each way)'],
  ['gRPC message on an open HTTP/2 stream', '~95 B', 'HTTP/2 DATA frame header 9 + gRPC length prefix 5 + TLS record ~29 + TCP/IP ~52 (headers were sent once at stream open; HPACK)'],
  ['WebSocket frame (client→server, masked)', '~87 B', 'Frame header 6 + TLS ~29 + TCP/IP ~52'],
  ['MQTT QoS 1 publish (+ PUBACK)', '~110–130 B', 'Fixed header 2 + topic (~20) + packet id 2 + PUBACK 4 + TLS + TCP/IP'],
])}
${c.callout('tip', 'The batching trade-off', 'Batching N points per message divides the overhead by N, but it also <b>delays</b> the newest point by up to (N−1) × interval. With a 4 s interval and a 5 s freshness SLO you can\'t batch on the happy path. Batch only when the network is degraded (points queue up on the device anyway) — the server should accept batches always.')}

<h2>Live lab: location payload explorer</h2>
${c.lab('Payload size explorer — JSON vs protobuf vs batched delta', 'Toggle the fields a driver ping carries, choose coordinate encoding and transport, and set batch size. The lab <b>actually encodes</b> the protobuf message (hex dump below, with per-field bytes) and the JSON, then multiplies by drivers × frequency to show ingest bandwidth, monthly volume, cost and per-driver cellular usage. Watch the freshness warning when batching.', `
<div class="controls" style="display:block">
  <div class="ad-fields" id="ad-fields"></div>
  <div class="row" style="margin-top:8px">
    <label>Coordinates <select id="ad-coord"><option value="e7">sint32 E7 (zigzag varint)</option><option value="fixed">sfixed32 E7</option><option value="double">double (float64)</option></select></label>
    <label>JSON keys <select id="ad-keys"><option value="long">verbose ("driver_id")</option><option value="short">short ("d")</option></select></label>
    <label>Transport <select id="ad-trans"><option value="http1">HTTPS/1.1 request per message</option><option value="grpc" selected>gRPC stream (HTTP/2)</option><option value="ws">WebSocket</option><option value="mqtt">MQTT QoS1</option></select></label>
  </div>
  <div class="row" style="margin-top:8px">
    <span class="ad-sl">Batch size <input type="range" id="ad-batch" min="1" max="15" value="1"/><span class="control-val" id="ad-batch-v"></span></span>
    <span class="ad-sl"><input type="checkbox" id="ad-delta" checked/> delta-encode points after the first</span>
    <span class="ad-sl">Drivers online <input type="range" id="ad-drv" min="10" max="3000" value="1000"/><span class="control-val" id="ad-drv-v"></span></span>
    <span class="ad-sl">Interval <input type="range" id="ad-int" min="1" max="15" value="4"/><span class="control-val" id="ad-int-v"></span></span>
    <span class="ad-sl">Header bytes (HTTP/1.1) <input type="range" id="ad-hdr" min="200" max="1500" step="50" value="700"/><span class="control-val" id="ad-hdr-v"></span></span>
    <span class="ad-sl">$ / GB moved <input type="range" id="ad-cost" min="0.005" max="0.12" step="0.005" value="0.02"/><span class="control-val" id="ad-cost-v"></span></span>
  </div>
</div>
<div id="ad-stats"></div>
<div id="ad-warn"></div>
<canvas id="ad-bars" style="height:230px"></canvas>
<div class="ad-grid" style="margin-top:10px">
  <div><h4 style="margin:4px 0">Protobuf wire bytes (first point)</h4><div class="ad-hex" id="ad-hex"></div></div>
  <div><h4 style="margin:4px 0">JSON payload</h4><div class="ad-json" id="ad-json"></div></div>
</div>
`)}

<h2>API hygiene: versioning, pagination, idempotency, rate limits, auth</h2>
${c.tabs([
  { label: 'Versioning', html: `
<p><b>Mobile apps never fully upgrade.</b> A driver app version from 18 months ago may still be online. So:</p>
<ul>
<li>Major version in the path (<code>/v1/</code>) for breaking changes; additive changes within a version (new optional fields only).</li>
<li>Protobuf rules: never reuse field numbers, mark removed fields <code>reserved</code>, new enums values must be handled as "unknown" by old clients.</li>
<li>Server-driven behaviour: config such as <code>location_interval_ms</code>, offer timeout and feature flags come from the server, so behaviour changes without an app release.</li>
<li>Minimum supported version enforced at the gateway (<code>426 Upgrade Required</code>) only for safety/security issues.</li>
<li>Contract tests: replay recorded requests from old app versions in CI against new servers.</li>
</ul>` },
  { label: 'Pagination', html: `${c.code(SQL_PAGE, { lang: 'sql', title: 'Keyset pagination' })}
<p>Return <code>{ "items": [...], "next_cursor": "eyJ0IjoiMjAy..." }</code>. Cursors are opaque, signed or at least validated, and encode the sort key. Page size capped (e.g. ≤ 50).</p>` },
  { label: 'Idempotency', html: `${c.code(GO_IDEMP, { lang: 'go', title: 'Idempotent ride creation (Go)' })}
<ul><li>Key scope = (caller, endpoint, key). Retention ≥ client retry horizon (24 h is common).</li>
<li>Store the <b>response</b>, not just "seen": a retry must get the same ride_id.</li>
<li>Reject the same key with a <b>different body</b> (hash the request) → 422, it is a client bug.</li>
<li>Propagate the key downstream (e.g. payment authorisation uses <code>ride_id + "auth"</code> as the PSP idempotency key).</li></ul>` },
  { label: 'Rate limiting', html: `
<p>Per-user and per-device token buckets at the edge, plus per-endpoint global limits for expensive calls (fare estimates hit routing).</p>
${c.code('HTTP/1.1 429 Too Many Requests\nRateLimit-Limit: 30\nRateLimit-Remaining: 0\nRateLimit-Reset: 12\nRetry-After: 12\n\n{"error":"RATE_LIMITED","scope":"fare_estimates_per_rider_per_minute"}', { lang: 'text', title: 'Rate-limit response (IETF RateLimit header fields draft style)' })}
<ul><li>Clients must back off with <b>jitter</b>; otherwise a fleet of phones retrying in lock-step creates synchronised waves.</li>
<li>Driver location streams are not rate limited per message but by <b>server-assigned cadence</b>; a device sending faster is throttled by sampling, not rejected.</li>
<li>Abuse limits (scraping fare estimates) differ from protection limits (overload) — separate them.</li></ul>` },
  { label: 'Auth', html: `
<ul>
<li><b>Users:</b> OAuth2-style login → short-lived access token (JWT, ~15 min, ES256-signed) + long-lived refresh token bound to the device. Gateway verifies JWT signature locally (no auth-service call per request); revocation via short TTL + deny-list for emergencies.</li>
<li><b>Driver streams:</b> token checked at stream open; the stream identity is the driver — the payload doesn\'t need driver_id (and must not be trusted if present).</li>
<li><b>Service-to-service:</b> mTLS with workload identities (SPIFFE-style), short-lived certs rotated automatically; authorisation policies per RPC.</li>
<li><b>PCI scope:</b> card numbers go directly from the app to the payment processor\'s SDK; we only store tokens (<code>pm_tok_...</code>).</li>
<li><b>Privacy:</b> rider and driver phone numbers are masked via a proxy number service; precise locations shown to the other party only during an active trip.</li>
</ul>` },
])}
`;

    const html2 = `
<h2>Data model: entities and relationships</h2>
${c.diagram(`
   ┌──────────┐ 1     n ┌──────────────┐ n     1 ┌──────────┐ 1   n ┌──────────┐
   │  Rider   │─────────│     Trip     │─────────│  Driver  │───────│ Vehicle  │
   └────┬─────┘         │ (state mach.)│         └────┬─────┘       └──────────┘
        │ 1             └──┬───┬───┬───┘              │ 1
        │ n                │   │   │ 1                │ n (ephemeral, ~4 s)
   ┌────┴──────┐  1      1  │   │   └───────┐   ┌────┴──────────────┐
   │ FareQuote │───────────┘   │ n         │   │ Location ping     │──► live index (RAM/Redis, TTL)
   │ (TTL lock)│        ┌──────┴─────┐     │   └───────────────────┘──► history (Cassandra / lake)
   └─────┬─────┘        │ Offer      │     │ n
         │ uses         │ (dispatch) │  ┌──┴───────────┐        ┌───────────────┐
   ┌─────┴─────┐        └────────────┘  │ LedgerEntry  │        │ Rating (≤2 per │
   │ SurgeZone │                        │ (double-entry│        │ trip: R→D, D→R)│
   │ (H3 cell) │                        │  append-only)│        └───────────────┘
   └─────┬─────┘                        └──────────────┘
         │ n..1   ┌────────────────┐
         └────────│ City / Region  │  config, currency, tz, home region, products
                  └────────────────┘
`, 'Core entities. Ephemeral (location, offers, quotes) vs durable (trip, ledger, rating) is the most important split.')}
<p>Two classes of data with totally different needs:</p>
<ul>
<li><b>Ephemeral, high-rate, loss-tolerant:</b> live location (~250K writes/s at 1M drivers), offers (a few per trip, die in 15 s), fare quotes (die in minutes), surge multipliers (recomputed every ~1–2 min). These live in memory/KV with TTLs; losing one is a blip, not an incident.</li>
<li><b>Durable, low-rate, must-be-correct:</b> trips (~350/s avg, ~1–2K/s peak at 30M/day), ledger entries (several per trip), ratings, accounts. These go to replicated, transactional storage with backups and audit trails.</li>
</ul>

${c.code(SQL_DDL, { lang: 'sql', title: 'Schema (MySQL-style DDL; per-shard)' })}

<h3>Trip state machine</h3>
${c.diagram(`
                    rider cancels (free)          rider/driver cancels (fee rules)
           ┌──────────────────────────┐     ┌───────────────────────────────┐
           │                          ▼     │                               ▼
  ┌─────────┴─┐  offer accepted ┌──────────┴────┐ driver arrived ┌────────┐ ┌─────────────────┐
  │ MATCHING  │────────────────►│DRIVER_EN_ROUTE│───────────────►│ARRIVED │ │ CANCELLED_RIDER │
  └─────┬─────┘                 └───────┬───────┘                └───┬────┘ │ CANCELLED_DRIVER│
        │ no driver in N s              │ driver cancels → back to   │      └─────────────────┘
        ▼                               │ MATCHING (re-dispatch)     │ start trip (PIN / swipe)
  ┌──────────────┐                      ▼                            ▼
  │ NO_DRIVERS   │                 (re-enters MATCHING)         ┌─────────┐ end trip ┌───────────┐
  │ (terminal)   │                                              │ ON_TRIP │─────────►│ COMPLETED │
  └──────────────┘                                              └─────────┘          └─────┬─────┘
                                                                                           │ async
                                                            fare finalised → ledger → payment capture
`, 'Every edge is a conditional UPDATE guarded by the current status and version. Illegal edges are rejected server-side.')}
${c.code(JAVA_TRANSITION, { lang: 'java', title: 'Optimistic-concurrency transition + transactional outbox' })}
<p>Why the <b>outbox</b>: the trip row update and the "TripStateChanged" event must be atomic. Writing to MySQL then to Kafka can
lose the event if the process dies in between (or publish an event for a rolled-back write). Writing the event into an outbox table
in the <b>same transaction</b>, then relaying it to Kafka (poller or binlog CDC), gives at-least-once delivery with no lost events;
consumers dedupe on <code>(trip_id, seq)</code>.</p>

<h2>Which store holds what — and why</h2>
${c.table(['Entity', 'Store', 'Why this store', 'Partition key', 'Consistency'], [
  ['Live driver location', 'In-memory geo index (sharded by H3 cell / city) + Redis-like KV for last-known position', '~250K writes/s, only latest value matters, reads are spatial', 'H3 cell (res ~7–9) or city', 'Eventual; TTL ~15–30 s marks driver stale'],
  ['Location history', 'Cassandra-style wide-column (or Kafka → data lake)', 'Write-heavy append, time-ordered reads per driver/trip, TTL / downsampling', '(driver_id, day) → clustering ts', 'Eventual; durability via RF=3'],
  ['Trips', 'Sharded MySQL / Schemaless- or Docstore-like layer', 'Transactions on one row, CAS transitions, secondary indexes, mature ops', 'trip_id (hash)', 'Strong per trip (primary)'],
  ['Rider trip history index', 'Separate table sharded by rider_id (async from CDC)', 'Avoid scatter-gather on the trip shards', 'rider_id', 'Eventual (seconds)'],
  ['Offers', 'KV with TTL or the dispatch service\'s memory + log', 'Short-lived, high churn, need atomic accept', 'trip_id', 'Strong for accept (CAS)'],
  ['Fare quotes', 'KV with TTL (or signed token, no storage)', 'Read once at request time, expire in minutes', 'quote_id', 'Immutable'],
  ['Ledger', 'Strongly consistent, append-only store (Uber described LedgerStore built on Docstore)', 'Money: no lost/duplicate entries, auditable, immutable', 'account_id (+ txn_id lookups)', 'Strong, serialisable per txn'],
  ['Ratings', 'Sharded SQL; aggregates in a cache', 'Low rate; PK makes it idempotent', 'trip_id', 'Strong write, eventual aggregate'],
  ['Surge zones', 'Computed in stream jobs → replicated cache', 'Read on every estimate; recomputed every ~1–2 min', 'h3_cell', 'Eventual, versioned'],
  ['City config', 'Config service, cached in every process', 'Tiny, read on every request', 'city_id', 'Eventual, versioned rollouts'],
])}
${c.code(CQL_LOC, { lang: 'sql', title: 'Location history (CQL)' })}

<h2>Access patterns drive keys (not the other way round)</h2>
<p>Write the queries first, with rates, then pick keys. Rates below assume ~30M trips/day, ~1M concurrent drivers at peak; they are <b>estimates</b> for sizing.</p>
${c.table(['Access pattern', 'Index / key used', 'Store', 'Rate (est.)', 'Notes'], [
  ['Get trip by id (status polls, driver app, services)', 'PK trip_id', 'Trips (sharded SQL) + cache', '~20–60K reads/s', 'Single-shard; cache with version for hot reads'],
  ['Create trip', 'PK = hash(rider, idem key)', 'Trips', '~350/s avg, ~1–2K/s peak', 'Plus outbox row'],
  ['Transition trip status', 'PK + version CAS', 'Trips', '~2–8K/s peak', '~5–6 transitions per trip'],
  ['Rider: my last 20 trips', '(rider_id, requested_at DESC)', 'rider_trips index table', '~1–3K/s', 'Keyset pagination; eventual by seconds'],
  ['Driver: this week\'s trips & earnings', '(driver_id, week)', 'Driver earnings table / ledger by account', '~300–1K/s', 'Pre-aggregated per day'],
  ['Nearby drivers for a point', 'H3 k-ring cells', 'In-memory geo index', '~50–200K/s', 'Never a SQL query'],
  ['Driver latest location', 'driver_id', 'KV', '~100K+/s', 'Rider tracking reads from push fan-out instead'],
  ['Trip route replay (disputes)', '(driver_id, day) + ts range', 'Cassandra / lake', 'Tens/s', 'Downsampled after 30 days'],
  ['City ops dashboard (active trips in NYC)', 'Stream aggregate', 'OLAP (Pinot/Druid-like) fed by Kafka', 'Tens/s', 'Never scan the OLTP shards'],
  ['Ledger balance for account', 'account_id', 'Ledger + balance snapshot', '~1–5K/s', 'Snapshot + entries since snapshot'],
])}

<h2>Hot partitions: how keys go wrong</h2>
<ul>
<li><b>city_id as the trip partition key:</b> intuitive (most queries are city-scoped) but city sizes follow a power law. One mega-city can carry several percent of global trips, and New Year\'s Eve concentrates it further — that shard melts while 90% of shards idle.</li>
<li><b>Time-ordered keys</b> (auto-increment, time-prefixed IDs as the hash input) concentrate all writes on the "latest" range in range-partitioned stores. Hash them, or use random/ULID with hash partitioning.</li>
<li><b>Celebrity rows:</b> one airport queue, one stadium surge cell, one fleet account receiving thousands of ledger entries/s. Fix with sub-sharding (account_id + bucket), aggregation buffers, or batching.</li>
<li><b>Secondary index on a low-cardinality column</b> (status = 'MATCHING'): every write updates the same index pages; use a separate in-memory structure instead.</li>
<li><b>Scatter-gather reads:</b> a perfectly balanced key (trip_id) makes "rider history" hit every shard — 64 shards × 2K/s = 128K shard-queries/s. That\'s why we keep a rider-keyed index table.</li>
</ul>

<h2>What breaks: API & data-model failure scenarios</h2>
${c.scenario({
  title: 'Rider gets two cars (duplicate ride from retries)',
  severity: 'high',
  context: 'Rider on a subway platform taps "Request". The POST reaches the server and the trip is created, but the response is lost when the train enters the tunnel. The app retries 3 s later — and the user taps again for good measure.',
  symptoms: ['Two trips in MATCHING for one rider', 'two drivers dispatched', 'one driver arrives to nobody, cancellation fee disputes, support tickets.'],
  rootCause: 'POST /v1/rides was not idempotent, or the idempotency key was generated per HTTP attempt instead of per user intent, or the dedupe check was a unique index that is only enforced within a single shard while the two attempts hashed to different shards.',
  impact: 'Wasted supply at peak, driver frustration, unfair charges. Small percentages matter: 0.1% of 30M trips/day = 30K phantom dispatches/day.',
  solutions: [
    { name: 'Client-generated key per intent + deterministic trip_id', how: 'App creates the Idempotency-Key when the user confirms and reuses it for all retries. Server derives trip_id = hash(rider_id, key), so both attempts hit the same shard and the same PK; the second INSERT conflicts and returns the existing trip.', code: { lang: 'go', title: 'Server side', code: GO_IDEMP }, pros: ['Correct across shards', 'no extra store needed for correctness'], cons: ['Clients must persist the key across app restarts'], when: 'Always for create-ride and payments.' },
    { name: 'One active ride per rider', how: 'Business invariant: a rider can have at most one non-terminal trip per product. Keep an "active_trip" pointer in the rider\'s row (rider-sharded), set with a CAS.', pros: ['Also catches double-taps with different keys (UI bugs)'], cons: ['Must handle legit cases (scheduled rides, ride for a friend)'], when: 'As a second layer.' },
    { name: 'UI debounce', how: 'Disable the button after tap until a response or timeout.', pros: ['Cheap'], cons: ['Does nothing for network retries'], when: 'Hygiene, never the fix.' },
  ],
  takeaway: 'Idempotency is designed end-to-end: key born with the user\'s intent, carried by retries, enforced where the write actually lands (same shard), and propagated to downstream side effects.',
})}
${c.scenario({
  title: 'END_TRIP arrives before START_TRIP (out-of-order transitions)',
  severity: 'medium',
  context: 'Driver in a parking garage with no signal starts and ends a short trip. The app queues events; when connectivity returns, they are sent concurrently on two connections and "end" lands first.',
  symptoms: ['END rejected as illegal (ARRIVED → COMPLETED)', 'trip stuck in ARRIVED', 'driver can\'t accept the next ride', 'fare computed with zero duration.'],
  rootCause: 'The server treated arrival order as event order and the client didn\'t serialise its outbox.',
  impact: 'Stuck drivers lose earnings; rider charged wrongly or not at all.',
  solutions: [
    { name: 'Client sequence numbers + serialised outbox', how: 'Each trip event carries a client seq and client timestamp. The app sends events for a trip strictly in order, one in flight. The server buffers out-of-order events briefly (or rejects with "expected seq N") and accepts START then END with their client timestamps.', pros: ['Simple, correct ordering'], cons: ['Requires app discipline'], when: 'Always.' },
    { name: 'Server reconciliation with evidence', how: 'If END arrives for an ARRIVED trip and the GPS trace shows movement, the server can synthesise START using the trace and client timestamps, flagged for review.', pros: ['Unblocks drivers'], cons: ['Complex', 'fraud surface (fake timestamps) — bound clock skew, compare with server receive times and GPS'], when: 'As a safety net.' },
  ],
  takeaway: 'Use client time for "when it happened" (bounded and validated) and server version/seq for "in what order to apply it".',
})}
${c.scenario({
  title: 'A schema change breaks 8% of drivers',
  severity: 'high',
  context: 'A team renames the enum value ON_TRIP → IN_PROGRESS and repurposes protobuf field 7 for a new field, shipped with a new app release.',
  symptoms: ['Older driver apps (still ~8% of the fleet) decode garbage in field 7 and show "unknown status"', 'some crash on the unknown enum', 'offers not displayed.'],
  rootCause: 'Breaking wire-format changes in a world where clients upgrade over months.',
  impact: 'Supply drop in some cities; drivers miss offers.',
  solutions: [
    { name: 'Additive-only evolution', how: 'Never reuse field numbers (mark reserved), never rename/remove enum values in place; add new ones and keep old ones mapped. Old clients must handle unknown enum values with a safe default.', code: { lang: 'text', title: 'proto', code: 'message TripStatusUpdate {\n  reserved 7;\n  reserved "legacy_eta";\n  TripStatus status = 2;      // add new values, never renumber\n  int32 eta_s = 11;           // new field gets a NEW number\n}' }, pros: ['Zero-coordination rollouts'], cons: ['Schema accumulates cruft'], when: 'Always.' },
    { name: 'Compatibility gates in CI', how: 'Run buf-style breaking-change checks on every proto PR and replay traffic captured from the oldest supported app versions.', pros: ['Catches it before prod'], cons: ['Needs a corpus of recorded requests'], when: 'Any API used by mobile clients.' },
  ],
  takeaway: 'Your oldest supported client is part of your system. Version for it.',
})}
${c.scenario({
  title: 'Partitioning trips by city melts the NYC shard',
  severity: 'critical',
  context: 'Trips are partitioned by city_id so "all active trips in a city" is a single-shard query. On New Year\'s Eve, the largest city does many times its normal volume.',
  symptoms: ['One MySQL primary at 100% CPU, replication lag on its replicas, p99 of trip transitions in that city goes from 20 ms to seconds', 'drivers\' "start trip" spins', 'other cities fine.'],
  rootCause: 'Partition key aligned with a skewed dimension. A shard can\'t be split mid-incident and the hot key is the whole city.',
  impact: 'Worst outage at the busiest moment of the year, in the most visible market.',
  solutions: [
    { name: 'Hash by trip_id; serve city queries elsewhere', how: 'Trips sharded by hash(trip_id). City-level views come from a stream (Kafka → Flink → OLAP store) or the dispatch service\'s in-memory state.', pros: ['Uniform load regardless of geography'], cons: ['City queries need a separate system'], when: 'Default.' },
    { name: 'Composite key with salt', how: 'If city locality is required (data residency), use (city_id, bucket = hash(trip_id) % 16) so a big city spreads over 16 shards, and small cities pack together.', pros: ['Keeps city locality for residency'], cons: ['City queries fan out to 16 buckets'], when: 'Regulatory locality needs.' },
  ],
  takeaway: 'Partition on a high-cardinality, evenly-distributed key; serve skewed aggregates from systems built for them. Try it in the lab below.',
})}
`;

    const html3 = `
<h2>Live lab: partition-key designer</h2>
${c.lab('Pick the trips partition key — see shard skew and query fan-out', 'A synthetic day of trips across 200 cities with Zipf-skewed sizes (city #1 is the "NYC"). Choose a partition key and shard count; the lab places ~30K trips on shards, charts per-shard load (hottest shard in red), and computes how many shards each access pattern must touch and the resulting shard-ops/s. There is no free lunch — find the key that balances writes <i>and</i> keeps the hot reads single-shard.', `
<div class="ad-opt" id="ad-keyopts"></div>
<div class="controls"><div class="row">
  <span class="ad-sl">City skew (Zipf s) <input type="range" id="ad-skew" min="0" max="1.6" step="0.05" value="1.05"/><span class="control-val" id="ad-skew-v"></span></span>
  <span class="ad-sl">Shards <input type="range" id="ad-shards" min="4" max="64" step="4" value="32"/><span class="control-val" id="ad-shards-v"></span></span>
  <span class="ad-sl"><input type="checkbox" id="ad-nye"/> New Year\'s Eve (top city ×4)</span>
  <span class="ad-sl"><input type="checkbox" id="ad-embed" checked/> embed shard id in trip_id (uncheck to see get-by-id scatter)</span>
</div></div>
<div id="ad-pstats"></div>
<canvas id="ad-shardc" style="height:230px"></canvas>
<div id="ad-ptable"></div>
<div class="ad-verdict" id="ad-pverdict"></div>
`)}

<h2>Staff-level hard questions</h2>
${c.details('Q1. Your trip_id is hash(rider_id, idempotency_key). What happens if two different riders\' hashes collide, and how would you change it if trips must be looked up by id without knowing the rider?', `
<p>With a 128-bit hash the collision probability across ~10<sup>10</sup> trips/year is ~10<sup>20</sup>/2<sup>129</sup> ≈ 10<sup>-19</sup> — negligible, but the INSERT conflict path must still compare rider_id and the request hash and fail loudly if they differ (never silently return someone else\'s trip).
Lookup by id doesn\'t need the rider: the id <i>is</i> the hash, and shard = hash(trip_id) mod N (or via a shard map). If you instead want time-sortable IDs, use a ULID/Snowflake-like id generated server-side and keep the idempotency record separately in a rider-sharded table (rider_id, key) → trip_id, written in the <b>same shard</b> as the rider; the trip is then created with a two-step "reserve key → create trip" flow. Trade-off: one extra write vs. sortable ids.</p>`)}
${c.details('Q2. A product manager wants "show the rider their driver\'s location every 1 s instead of 4 s". What does that cost end-to-end?', `
<p>It\'s not a rider-side change: the driver must send at 1 s, so ingest goes 4× (250K → 1M msgs/s at 1M drivers), Kafka throughput and storage 4× (unless downsampled before persistence), geo-index update rate 4×, and driver battery/data up (~25–40 MB/month → 100+ MB with JSON; less with protobuf/delta). Smarter: only drivers <b>on an active pickup</b> (maybe 30–40% of online drivers) go to 1–2 s, others stay at 4 s; the rider app <b>interpolates</b> along the route (dead reckoning) so 4 s data looks smooth. Server-controlled cadence per state makes this a config change, not an app release.</p>`)}
${c.details('Q3. Why not store the trip as a single JSON document in a document store and skip the schema?', `
<p>You can (Uber\'s Schemaless/Docstore store JSON-ish cells on top of MySQL). The issues are not the format but: (1) you still need CAS on version for transitions, (2) secondary access patterns (by rider, by driver) still need index tables maintained asynchronously, (3) schema evolution still exists — it moves into code ("schema-on-read"), so you need validation and versioned readers, (4) money fields need precise types. Document storage helps with flexible, evolving payloads (trip metadata differs by product: Eats, Freight, Reserve); keep the hot, queryable fields (status, ids, timestamps, amounts) as typed columns.</p>`)}
${c.details('Q4. How do you make "GET /v1/rides/{id}" cheap at 50K reads/s without serving stale status that confuses the app?', `
<p>Most of those reads are polling the status — fix the cause by pushing transitions over the realtime channel; GET becomes the resync path. For what remains: a read-through cache keyed by trip_id holding (version, payload), invalidated/updated from the outbox/CDC stream (not by the writer — avoids race windows); clients send <code>If-None-Match: "v7"</code> and get 304 cheaply. For the few flows that need read-your-writes (the driver who just tapped "arrived"), the write response returns the new state and version so the app never needs to read back immediately.</p>`)}
${c.details('Q5. The ledger must be strongly consistent, but the trip is in another store. How do you guarantee every completed trip is charged exactly once?', `
<p>Exactly-once is achieved as <b>at-least-once delivery + idempotent effects</b>. Trip COMPLETED writes an outbox event in the trip transaction. The payment workflow (Cadence/Temporal-style durable workflow) consumes it, computes the fare, writes ledger entries with idempotency key <code>trip_id:FARE</code> (unique constraint), then calls the PSP capture with the same idempotency key. Retries anywhere are safe. A daily <b>reconciliation</b> job joins completed trips ↔ ledger ↔ PSP settlement files to find gaps (trip with no charge, double capture) and opens correcting entries — never updates or deletes ledger rows.</p>`)}
${c.details('Q6. Location history for 1M concurrent drivers — how much storage, and what\'s the retention design?', `
<p>250K pings/s × 86,400 ≈ 21.6B points/day at peak-ish rates (average is lower; call it ~10–15B). At ~40 B compressed per point in Cassandra (after LZ4, with clustering), that\'s roughly 0.5 TB/day raw, ×3 replication ≈ 1.5 TB/day. Design: keep full resolution for ~30 days (disputes, safety, fraud), then downsample to one point per ~30 s or keep only on-trip routes (map-matched polylines) in the lake for ML, with TTL on the hot table (TWCS compaction so expiry drops whole SSTables). Partition by (driver_id, day) to bound partition size (~21K points/day max per driver).</p>`)}
${c.details('Q7. When would you choose MQTT over gRPC streams for the driver channel?', `
<p>MQTT shines when links are flaky and devices are constrained: tiny headers, built-in QoS levels, persistent sessions that queue messages while the client is offline, and mature brokers. gRPC streams win on unified tooling with the backend (same IDL, deadlines, auth, observability), bidirectional typed RPCs and easier load balancing with an L7 proxy. If the org already runs gRPC everywhere, a gRPC-based push gateway avoids running a second protocol stack; if you\'re building for very poor networks and low-end devices, MQTT is a defensible choice. Either way you still need app-level message ids, acks and resume.</p>`)}
${c.details('Q8. Where should the fare-quote "price lock" live — server storage or a signed token?', `
<p>A signed token (HMAC/JWS over quote fields + expiry) is stateless: no write per estimate (estimates can be 5–10× ride requests). But you can\'t revoke it, it leaks pricing internals unless encrypted, and you still need to record the quote that was <i>used</i> (with the trip) for audits. Server storage (KV with TTL) supports revocation and analytics, costs a write per estimate. A common hybrid: store quotes in a TTL KV (cheap at a few thousand writes/s) and also return a signed digest so the ride-request path can verify without a read when the KV is degraded.</p>`)}

${c.quiz([
  { q: 'A rider\'s app retries POST /v1/rides after a timeout. Which design guarantees a single trip even if retries land on different app servers and the trips table is sharded?', options: ['A unique index on (rider_id, idempotency_key) in the trips table sharded by random trip_id', 'Derive trip_id (and therefore the shard) from hash(rider_id, idempotency_key) so both attempts conflict on the same primary key', 'Debounce the button for 2 s', 'Use HTTP PUT instead of POST'], answer: 1, explain: 'A unique index is enforced only within a shard. Making the key determine the PK/shard means both attempts collide on the same row.' },
  { q: 'Approximately how large is a typical location ping as protobuf with sint32 E7 coordinates, without driver_id (stream is authenticated)?', options: ['~8 bytes', '~33 bytes', '~180 bytes', '~600 bytes'], answer: 1, explain: 'lat 6 + lng 6 + ts 7 + speed 3 + heading 3 + accuracy 2 + status 2 + seq 4 ≈ 33 B. JSON is ~180 B; HTTP/1.1 headers alone are ~600+ B.' },
  { q: 'Why is HTTPS/1.1 request-per-ping a poor choice for driver location even though it is simple?', options: ['HTTP/1.1 cannot carry binary', 'Per-request headers (JWT, cookies) and response headers are 10–30× the payload, plus connection churn and battery cost', 'It is not encrypted', 'Load balancers cannot route it'], answer: 1, explain: 'Overhead dominates: ~700+ B of headers for ~33–180 B of data, every 4 s, for a million devices.' },
  { q: 'Which partition key for the trips table gives the best write balance but forces scatter-gather for rider history?', options: ['city_id', 'hash(trip_id)', 'rider_id', '(city_id, day)'], answer: 1, explain: 'hash(trip_id) is uniform but rider-history must query every shard — hence a separate rider-keyed index table fed by CDC.' },
  { q: 'Which data has the WEAKEST consistency requirement?', options: ['Ledger entries', 'Trip status transitions', 'Live driver location used for the nearby-cars map', 'Offer acceptance (driver assignment)'], answer: 2, explain: 'Live location is overwritten every few seconds; eventual consistency with TTL is fine. The others need CAS/strong guarantees.' },
  { q: 'An old app version breaks after a proto change. Which change is the likely culprit?', options: ['Adding a new optional field with a new number', 'Adding a new enum value that old clients map to UNKNOWN', 'Reusing a removed field number for a new field with a different type', 'Adding a new RPC method'], answer: 2, explain: 'Reusing a field number makes old clients decode the new data as the old field. Always mark removed numbers reserved.' },
  { q: 'Why use a transactional outbox when a trip changes state?', options: ['To make the SQL faster', 'So the state change and its event are committed atomically — no lost or phantom events between MySQL and Kafka', 'To avoid needing Kafka', 'To guarantee exactly-once delivery to consumers without dedupe'], answer: 1, explain: 'Outbox + relay gives at-least-once delivery that matches committed state; consumers still dedupe on (trip_id, seq).' },
  { q: 'Batching 5 location points per message at a 4 s interval does what to freshness of the newest point visible to the server?', options: ['Nothing', 'Adds up to ~16 s delay for the oldest point and makes the latest position up to ~16 s stale on the happy path', 'Improves freshness', 'Only affects battery'], answer: 1, explain: '(N−1) × interval = 16 s. Batch only when the network is degraded; send the latest point immediately when connected.' },
])}

${c.takeaways([
  'Design APIs around user intent and retries: idempotency keys born with the intent, enforced where the write lands, propagated to side effects.',
  'Use REST for coarse public calls, gRPC internally, and a managed persistent push channel (gRPC streams / WebSocket / MQTT / SSE) with acks, priorities and resume for real-time; APNs/FCM only for wake-ups.',
  'Location is ~99% of message volume: protobuf + E7 integers + authenticated streams cut 180 B JSON pings to ~33 B; per-message transport overhead matters more than payload — keep streams open.',
  'Separate ephemeral (location, offers, quotes, surge) from durable (trips, ledger, ratings) data; different stores, consistency and retention.',
  'Trips: hash(trip_id) partitioning + CAS on version + transactional outbox; rider/driver views are async index tables, city views come from streams.',
  'Never partition on a skewed dimension (city); when locality is required, salt it.',
  'Your oldest supported client is part of the system: additive-only schema evolution, reserved field numbers, server-driven config.',
])}
`;

    root.innerHTML = STYLE + html1 + html2 + html3;

      /* ================================================================ */
      /* LAB 1 — payload size explorer (real protobuf + JSON encoding)    */
      /* ================================================================ */
      const $ = (s) => root.querySelector(s);
      const FIELDS = [
        { k: 'driver_id', no: 1, short: 'd', def: true, desc: 'bytes(16) UUID' },
        { k: 'lat', no: 2, short: 'a', def: true, desc: 'latitude' },
        { k: 'lng', no: 3, short: 'o', def: true, desc: 'longitude' },
        { k: 'ts', no: 4, short: 't', def: true, desc: 'uint64 epoch ms' },
        { k: 'speed', no: 5, short: 's', def: true, desc: 'uint32 cm/s' },
        { k: 'heading', no: 6, short: 'h', def: true, desc: 'uint32 degrees' },
        { k: 'accuracy', no: 7, short: 'c', def: true, desc: 'uint32 decimetres' },
        { k: 'altitude', no: 8, short: 'z', def: false, desc: 'sint32 decimetres' },
        { k: 'status', no: 9, short: 'st', def: true, desc: 'enum' },
        { k: 'trip_id', no: 10, short: 'tr', def: false, desc: 'bytes(16)' },
        { k: 'seq', no: 11, short: 'q', def: true, desc: 'uint32' },
        { k: 'battery', no: 12, short: 'b', def: false, desc: 'uint32 %' },
      ];
      const DRIVER_UUID = '8f3a2c71-5b0e-4c1d-9a7f-2e7d6b5a4c3b';
      const TRIP_UUID = '1c9e7a40-3f2b-4d8e-b6a1-0e5d4c3b2a19';
      const uuidBytes = (u) => u.replace(/-/g, '').match(/../g).map((h) => parseInt(h, 16));
      const fieldsEl = $('#ad-fields');
      fieldsEl.innerHTML = FIELDS.map(
        (f) => `<label title="${f.desc}"><input type="checkbox" data-f="${f.k}" ${f.def ? 'checked' : ''}/> ${f.k} <span class="muted">(#${f.no})</span></label>`
      ).join('');

      // --- minimal protobuf wire encoder ---
      const varint = (n) => {
        const out = [];
        n = Math.floor(n);
        while (n >= 128) {
          out.push((n % 128) | 0x80);
          n = Math.floor(n / 128);
        }
        out.push(n);
        return out;
      };
      const zigzag = (n) => (n >= 0 ? 2 * n : -2 * n - 1);
      const tag = (no, wt) => varint(no * 8 + wt);
      const f64 = (x) => {
        const dv = new DataView(new ArrayBuffer(8));
        dv.setFloat64(0, x, true);
        return Array.from(new Uint8Array(dv.buffer));
      };
      const i32 = (x) => {
        const dv = new DataView(new ArrayBuffer(4));
        dv.setInt32(0, x, true);
        return Array.from(new Uint8Array(dv.buffer));
      };
      const hex = (arr) => arr.map((b) => b.toString(16).padStart(2, '0')).join(' ');

      function makePoints(n) {
        const rand = sim.rng(42);
        const pts = [];
        let lat = 37.7749295, lng = -122.4194155, ts = 1730294400123, heading = 274, speed = 11.2;
        for (let i = 0; i < n; i++) {
          pts.push({ lat, lng, ts, speed, heading, accuracy: 4.8, altitude: 16.2, status: 3, seq: 18234 + i, battery: 82 });
          const dist = speed * 4;
          const hr = (heading * Math.PI) / 180;
          lat += (dist * Math.cos(hr)) / 111320;
          lng += (dist * Math.sin(hr)) / (111320 * Math.cos((lat * Math.PI) / 180));
          ts += 4000 + Math.round((rand() - 0.5) * 60);
          heading = Math.round((heading + (rand() - 0.5) * 20 + 360) % 360);
          speed = Math.max(0, Math.round((speed + (rand() - 0.5) * 2) * 10) / 10);
        }
        return pts;
      }
      const e7 = (x) => Math.round(x * 1e7);

      // Encode one full point; returns [{name, bytes}]
      function encodeFull(p, sel, coord, withDriver) {
        const parts = [];
        const add = (name, bytes) => parts.push({ name, bytes });
        if (withDriver && sel.driver_id) add('1 driver_id', [...tag(1, 2), 16, ...uuidBytes(DRIVER_UUID)]);
        const coordEnc = (no, x, name) => {
          if (coord === 'double') add(no + ' ' + name + ' (double)', [...tag(no, 1), ...f64(x)]);
          else if (coord === 'fixed') add(no + ' ' + name + ' (sfixed32)', [...tag(no, 5), ...i32(e7(x))]);
          else add(no + ' ' + name + ' (sint32)', [...tag(no, 0), ...varint(zigzag(e7(x)))]);
        };
        if (sel.lat) coordEnc(2, p.lat, 'lat');
        if (sel.lng) coordEnc(3, p.lng, 'lng');
        if (sel.ts) add('4 ts', [...tag(4, 0), ...varint(p.ts)]);
        if (sel.speed) add('5 speed', [...tag(5, 0), ...varint(Math.round(p.speed * 100))]);
        if (sel.heading) add('6 heading', [...tag(6, 0), ...varint(p.heading)]);
        if (sel.accuracy) add('7 accuracy', [...tag(7, 0), ...varint(Math.round(p.accuracy * 10))]);
        if (sel.altitude) add('8 altitude', [...tag(8, 0), ...varint(zigzag(Math.round(p.altitude * 10)))]);
        if (sel.status) add('9 status', [...tag(9, 0), ...varint(p.status)]);
        if (sel.trip_id) add('10 trip_id', [...tag(10, 2), 16, ...uuidBytes(TRIP_UUID)]);
        if (sel.seq) add('11 seq', [...tag(11, 0), ...varint(p.seq)]);
        if (sel.battery) add('12 battery', [...tag(12, 0), ...varint(p.battery)]);
        return parts;
      }
      // Delta point: Δlat/Δlng (sint32 E7), Δt; speed & heading if selected; seq/status/trip/battery implied from the first point
      function encodeDelta(p, prev, sel) {
        const parts = [];
        if (sel.lat) parts.push({ name: '2 Δlat', bytes: [...tag(2, 0), ...varint(zigzag(e7(p.lat) - e7(prev.lat)))] });
        if (sel.lng) parts.push({ name: '3 Δlng', bytes: [...tag(3, 0), ...varint(zigzag(e7(p.lng) - e7(prev.lng)))] });
        if (sel.ts) parts.push({ name: '4 Δt', bytes: [...tag(4, 0), ...varint(p.ts - prev.ts)] });
        if (sel.speed) parts.push({ name: '5 speed', bytes: [...tag(5, 0), ...varint(Math.round(p.speed * 100))] });
        if (sel.heading) parts.push({ name: '6 heading', bytes: [...tag(6, 0), ...varint(p.heading)] });
        return parts;
      }
      const sumBytes = (parts) => parts.reduce((s, x) => s + x.bytes.length, 0);
      const sub = (len) => 1 + varint(len).length + len; // repeated Point points = 1 → tag + len + body

      function jsonOf(p, sel, short) {
        const o = {};
        const key = (f) => (short ? FIELDS.find((x) => x.k === f).short : f);
        if (sel.driver_id) o[key('driver_id')] = DRIVER_UUID;
        if (sel.lat) o[key('lat')] = Number(p.lat.toFixed(7));
        if (sel.lng) o[key('lng')] = Number(p.lng.toFixed(7));
        if (sel.ts) o[key('ts')] = p.ts;
        if (sel.speed) o[key('speed')] = p.speed;
        if (sel.heading) o[key('heading')] = p.heading;
        if (sel.accuracy) o[key('accuracy')] = p.accuracy;
        if (sel.altitude) o[key('altitude')] = p.altitude;
        if (sel.status) o[key('status')] = 'ON_TRIP';
        if (sel.trip_id) o[key('trip_id')] = TRIP_UUID;
        if (sel.seq) o[key('seq')] = p.seq;
        if (sel.battery) o[key('battery')] = p.battery / 100;
        return o;
      }

      function overhead(trans, payload) {
        const hdr = +$('#ad-hdr').value;
        if (trans === 'http1') return hdr + 220 + 2 * 29 + 2 * 52; // req headers + response + TLS records + TCP/IP both ways
        if (trans === 'grpc') return 9 + 5 + 29 + 52;
        if (trans === 'ws') return (payload < 126 ? 6 : 8) + 29 + 52;
        return 2 + 2 + 2 + 20 + 2 + 29 + 52 + 4 + 7; // MQTT publish (topic ~20 B) + PUBACK, amortised
      }

      function lab1() {
        const sel = {};
        fieldsEl.querySelectorAll('input[data-f]').forEach((i) => (sel[i.dataset.f] = i.checked));
        const coord = $('#ad-coord').value;
        const short = $('#ad-keys').value === 'short';
        const trans = $('#ad-trans').value;
        const N = +$('#ad-batch').value;
        const delta = $('#ad-delta').checked;
        const drivers = +$('#ad-drv').value * 1000;
        const interval = +$('#ad-int').value;
        const perGB = +$('#ad-cost').value;
        $('#ad-batch-v').textContent = N + (N === 1 ? ' point' : ' points');
        $('#ad-drv-v').textContent = sim.fmt(drivers);
        $('#ad-int-v').textContent = interval + ' s';
        $('#ad-hdr-v').textContent = $('#ad-hdr').value + ' B';
        $('#ad-cost-v').textContent = '$' + perGB.toFixed(3);

        const pts = makePoints(Math.max(N, 2));
        // Single-point messages
        const full1 = encodeFull(pts[0], sel, coord, true);
        const proto1 = sumBytes(full1);
        const json1 = JSON.stringify(jsonOf(pts[0], sel, short)).length;
        // Batched messages (driver_id once at batch level as field 2 of LocationBatch)
        const dHdr = sel.driver_id ? 18 : 0;
        let protoBatchPlain = dHdr, protoBatchDelta = dHdr;
        const deltaParts = [];
        for (let i = 0; i < N; i++) {
          const fullI = sumBytes(encodeFull(pts[i], sel, coord, false));
          protoBatchPlain += sub(fullI);
          if (i === 0 || !delta) protoBatchDelta += sub(fullI);
          else {
            const dp = encodeDelta(pts[i], pts[i - 1], sel);
            if (i === 1) deltaParts.push(...dp);
            protoBatchDelta += sub(sumBytes(dp));
          }
        }
        const jsonBatchObj = { driver_id: sel.driver_id ? DRIVER_UUID : undefined, points: pts.slice(0, N).map((p) => { const o = jsonOf(p, sel, short); delete o[short ? 'd' : 'driver_id']; return o; }) };
        const jsonBatch = JSON.stringify(jsonBatchObj).length;

        const wire = (payload, n) => (payload + overhead(trans, payload)) / n; // bytes on wire per point
        const variants = [
          { label: 'JSON ×1', v: wire(json1, 1), payload: json1 },
          { label: 'JSON batch', v: wire(jsonBatch, N), payload: jsonBatch / N },
          { label: 'Proto ×1', v: wire(proto1, 1), payload: proto1 },
          { label: 'Proto batch', v: wire(protoBatchPlain, N), payload: protoBatchPlain / N },
          { label: 'Proto batch+Δ', v: wire(delta ? protoBatchDelta : protoBatchPlain, N), payload: (delta ? protoBatchDelta : protoBatchPlain) / N },
        ];
        const chosen = N === 1 ? variants[2] : variants[4];
        const pps = drivers / interval; // points per second
        const msgs = pps / N;
        const bps = pps * chosen.v;
        const jsonBps = pps * variants[0].v;
        const month = bps * 86400 * 30;
        const cost = (month / 1e9) * perGB;
        const jsonCost = ((jsonBps * 86400 * 30) / 1e9) * perGB;
        const drvMB = (chosen.v * (3600 / interval) * 160) / 1e6; // 160 online hours / month
        const stale = (N - 1) * interval;

        $('#ad-stats').innerHTML = c.stats([
          { label: 'Proto payload (1 pt)', value: proto1 + ' B', tone: 'good' },
          { label: 'JSON payload (1 pt)', value: json1 + ' B', tone: json1 > 150 ? 'warn' : '' },
          { label: 'Wire bytes / point (chosen)', value: chosen.v.toFixed(1) + ' B', tone: chosen.v > 300 ? 'bad' : chosen.v > 120 ? 'warn' : 'good' },
          { label: 'Messages / s', value: sim.fmt(msgs) },
          { label: 'Ingest bandwidth', value: ((bps * 8) / 1e9).toFixed(2) + ' Gbps' },
          { label: 'Volume / month', value: (month / 1e12).toFixed(1) + ' TB' },
          { label: 'Transfer cost / month', value: '$' + sim.fmt(cost), tone: cost > 100000 ? 'bad' : '' },
          { label: 'vs JSON per-ping cost', value: '$' + sim.fmt(jsonCost) },
          { label: 'Per driver / month (160 h)', value: drvMB.toFixed(1) + ' MB', tone: drvMB > 200 ? 'warn' : 'good' },
          { label: 'Newest-point delay from batching', value: stale + ' s', tone: stale > 5 ? 'bad' : stale > 0 ? 'warn' : 'good' },
        ]);
        let warn = '';
        if (stale > 5) warn = c.callout('danger', 'Freshness SLO broken', `Batching ${N} points at ${interval} s means the oldest point in each message is ${stale} s old when sent, and the server learns the driver\'s newest position only every ${N * interval} s. Dispatch and rider tracking need ~4–5 s freshness — send immediately when connected; batch only the backlog after a network gap.`);
        else if (trans === 'http1') warn = c.callout('warn', 'Overhead dominates', `Per-request HTTP/1.1 overhead (~${Math.round(overhead('http1', 0))} B) is ${(overhead('http1', 0) / Math.max(1, proto1)).toFixed(0)}× the protobuf payload. Keep a stream open (gRPC/WebSocket/MQTT) so headers are paid once.`);
        else if (coord === 'double') warn = c.callout('info', 'Doubles cost 8 bytes each', 'E7 integers (1e-7° ≈ 1.1 cm) are more precise than any phone GPS and cost 5 bytes as zigzag varints — or 4 as sfixed32. Deltas then fit in 2 bytes.');
        $('#ad-warn').innerHTML = warn;

        const pal = sim.colors.palette;
        sim.barChart($('#ad-bars'), {
          labels: variants.map((v) => v.label),
          values: variants.map((v) => v.v),
          colors: variants.map((v, i) => (v === chosen ? '#22c55e' : i < 2 ? '#f59e0b' : pal[i % pal.length])),
          fmt: (v) => Math.round(v) + 'B',
        });

        // hex dump
        const rows = full1.map((p) => `<div class="f"><span>${p.name}</span><span>${hex(p.bytes)}</span><span>${p.bytes.length} B</span></div>`);
        rows.push(`<div class="f"><span><b>total (1 point)</b></span><span></span><span><b>${proto1} B</b></span></div>`);
        if (N > 1 && delta && deltaParts.length) {
          rows.push(`<div class="f"><span class="muted">— point #2 as delta —</span><span></span><span></span></div>`);
          deltaParts.forEach((p) => rows.push(`<div class="f"><span>${p.name}</span><span>${hex(p.bytes)}</span><span>${p.bytes.length} B</span></div>`));
          const dl = sumBytes(deltaParts);
          rows.push(`<div class="f"><span><b>delta point (+sub-msg hdr)</b></span><span></span><span><b>${sub(dl)} B</b></span></div>`);
        }
        $('#ad-hex').innerHTML = rows.join('');
        const js = N > 1 ? JSON.stringify(jsonBatchObj) : JSON.stringify(jsonOf(pts[0], sel, short));
        $('#ad-json').textContent = (js.length > 1400 ? js.slice(0, 1400) + ' …' : js) + `\n\n// ${N > 1 ? jsonBatch : json1} bytes`;
      }
      root.querySelectorAll('#ad-fields input, #ad-coord, #ad-keys, #ad-trans, #ad-batch, #ad-delta, #ad-drv, #ad-int, #ad-hdr, #ad-cost').forEach((el) => {
        el.addEventListener('input', lab1);
        el.addEventListener('change', lab1);
      });
      lab1();

      /* ================================================================ */
      /* LAB 2 — partition-key designer                                    */
      /* ================================================================ */
      const KEYOPTS = [
        { id: 'trip', name: 'hash(trip_id)', hint: 'Uniform writes; history queries scatter.' },
        { id: 'rider', name: 'hash(rider_id)', hint: 'History is local; get-by-id needs the rider.' },
        { id: 'city', name: 'city_id', hint: 'City queries local; skew follows city size.' },
        { id: 'cityday', name: '(city_id, day)', hint: 'Spreads across days… but today is one day.' },
        { id: 'driver', name: 'hash(driver_id)', hint: 'Earnings local; trips without a driver yet?' },
        { id: 'citysalt', name: '(city_id, salt 0–7)', hint: 'City locality, big cities spread ×8.' },
        { id: 'tripgsi', name: 'hash(trip_id) + async rider/driver index tables', hint: 'Primary uniform; history via CDC-fed index tables.' },
      ];
      let keyChoice = 'city';
      const keyEl = $('#ad-keyopts');
      keyEl.innerHTML = KEYOPTS.map((k) => `<button class="btn" data-k="${k.id}"><b>${k.name}</b><br><span class="muted" style="font-size:0.8em">${k.hint}</span></button>`).join('');
      const PATTERNS = [
        { name: 'Get trip by id', rate: 50000 },
        { name: 'Status transition (by id + version)', rate: 5000 },
        { name: 'Create trip', rate: 1000 },
        { name: 'Rider history (last 20)', rate: 2000 },
        { name: 'Driver weekly trips/earnings', rate: 500 },
        { name: 'City ops: active trips in city', rate: 50 },
      ];
      const SHARD_CAP = 10000; // simple PK ops/s per MySQL primary (assumption)

      function lab2() {
        const s = +$('#ad-skew').value;
        const S = +$('#ad-shards').value;
        const nye = $('#ad-nye').checked;
        const embed = $('#ad-embed').checked;
        $('#ad-skew-v').textContent = s.toFixed(2);
        $('#ad-shards-v').textContent = S;
        keyEl.querySelectorAll('button').forEach((b) => b.classList.toggle('sel', b.dataset.k === keyChoice));

        const NC = 200, T = 30000, RIDERS = 20000, DRIVERS = 6000;
        const w = [];
        let tot = 0;
        for (let i = 0; i < NC; i++) {
          let x = 1 / Math.pow(i + 1, s);
          if (nye && i === 0) x *= 4;
          w.push(x);
          tot += x;
        }
        const cdf = [];
        let acc = 0;
        for (let i = 0; i < NC; i++) { acc += w[i] / tot; cdf.push(acc); }
        const pickCity = (u) => { let lo = 0, hi = NC - 1; while (lo < hi) { const m = (lo + hi) >> 1; if (cdf[m] < u) lo = m + 1; else hi = m; } return lo; };
        const rand = sim.rng(7);
        const load = new Array(S).fill(0);
        let topCityTrips = 0;
        for (let t = 0; t < T; t++) {
          const city = pickCity(rand());
          if (city === 0) topCityTrips++;
          const trip = 't' + t;
          const rider = 'r' + Math.floor(rand() * RIDERS);
          const driver = 'd' + Math.floor(rand() * DRIVERS);
          let shard;
          switch (keyChoice) {
            case 'trip': case 'tripgsi': shard = sim.fnv1a(trip) % S; break;
            case 'rider': shard = sim.fnv1a(rider) % S; break;
            case 'city': shard = sim.hash2('c' + city) % S; break;
            case 'cityday': shard = sim.hash2('c' + city + ':2026-12-31') % S; break;
            case 'driver': shard = sim.fnv1a(driver) % S; break;
            default: shard = sim.hash2('c' + city + ':' + (sim.fnv1a(trip) % 8)) % S;
          }
          load[shard]++;
        }
        const avg = T / S;
        const max = Math.max(...load);
        const hot = load.indexOf(max);
        const imb = max / avg;
        const hotShare = max / T;

        // fan-out per access pattern
        const tripLocal = keyChoice === 'trip' || keyChoice === 'tripgsi' || embed;
        const fan = (p) => {
          switch (p) {
            case 0: case 1: return tripLocal ? 1 : S;
            case 2: return keyChoice === 'tripgsi' ? 3 : 1; // trip row + async rider & driver index rows
            case 3: return keyChoice === 'rider' || keyChoice === 'tripgsi' ? 1 : S;
            case 4: return keyChoice === 'driver' || keyChoice === 'tripgsi' ? 1 : S;
            case 5: return keyChoice === 'city' || keyChoice === 'cityday' ? 1 : keyChoice === 'citysalt' ? Math.min(8, S) : S;
          }
          return S;
        };
        let totalOps = 0, hotOps = 0;
        const rows = PATTERNS.map((p, i) => {
          const f = fan(i);
          const ops = p.rate * f;
          totalOps += ops;
          const onHot = f === 1 ? p.rate * hotShare : f >= S ? p.rate : (p.rate * f) / S;
          hotOps += onHot;
          const tone = f === 1 ? 'color:var(--good)' : f >= S ? 'color:var(--bad)' : 'color:var(--warn)';
          return [p.name, sim.fmt(p.rate) + '/s', `<span style="${tone}">${f === 1 ? '1 shard' : f + ' shards'}</span>`, sim.fmt(ops) + '/s', sim.fmt(onHot) + '/s'];
        });
        rows.push(['<b>Total</b>', '', '', '<b>' + sim.fmt(totalOps) + '/s</b>', '<b>' + sim.fmt(hotOps) + '/s</b>']);
        $('#ad-ptable').innerHTML = c.table(['Access pattern', 'Rate (est.)', 'Shards touched', 'Shard-ops/s', 'Load on hottest shard'], rows);

        const overload = hotOps > SHARD_CAP;
        $('#ad-pstats').innerHTML = c.stats([
          { label: 'Hottest shard / average', value: imb.toFixed(2) + '×', tone: imb > 3 ? 'bad' : imb > 1.5 ? 'warn' : 'good' },
          { label: 'Hottest shard share of writes', value: sim.pct(hotShare), tone: hotShare > 3 / S ? 'bad' : 'good' },
          { label: 'Top city share of trips', value: sim.pct(topCityTrips / T) },
          { label: 'Total shard-ops/s', value: sim.fmt(totalOps), tone: totalOps > 150000 ? 'bad' : totalOps > 80000 ? 'warn' : 'good' },
          { label: 'Hottest shard ops/s (cap ~' + sim.fmt(SHARD_CAP) + ')', value: sim.fmt(hotOps), tone: overload ? 'bad' : hotOps > SHARD_CAP * 0.6 ? 'warn' : 'good' },
        ]);
        const cols = load.map((v, i) => (i === hot ? '#ef4444' : v > avg * 1.5 ? '#f59e0b' : '#3b82f6'));
        sim.barChart($('#ad-shardc'), { labels: load.map((v, i) => (S <= 32 || i % 4 === 0 ? String(i) : '')), values: load, colors: cols, fmt: (v) => sim.fmt(v) });

        const V = {
          trip: 'Writes are perfectly even, but rider and driver history scatter to every shard — that is where most shard-ops go. Add index tables (try the last option).',
          rider: 'History is single-shard, but get-by-id and transitions (the hottest paths) scatter unless the shard is embedded in trip_id. Riders also skew (fleet/business accounts).',
          city: 'City-level queries are cheap, but the biggest city owns a whole shard — skew follows the city size distribution and New Year\'s Eve multiplies it. This is the classic hot-partition outage.',
          cityday: 'For a single day this is exactly city_id: all of today\'s writes for a city still land on one shard. Time-bucketing spreads storage over days, not load within the day.',
          driver: 'Driver earnings are local, but a trip has no driver while MATCHING, so the row would move on assignment; history and get-by-id scatter.',
          citysalt: 'Salting spreads each city over 8 buckets, cutting the hot shard ~8× while city queries fan out to 8 instead of all shards. Good when data residency forces city locality.',
          tripgsi: 'Best overall: uniform writes on trip_id, single-shard reads for the hot paths, and rider/driver history served from CDC-fed index tables at the cost of 2 extra async writes per trip and seconds of index lag.',
        };
        $('#ad-pverdict').innerHTML = `<b>${KEYOPTS.find((k) => k.id === keyChoice).name}:</b> ${V[keyChoice]} ${overload ? '<br><span style="color:var(--bad)">⚠ The hottest shard needs ~' + sim.fmt(hotOps) + ' ops/s — above the ~' + sim.fmt(SHARD_CAP) + '/s assumed per primary.</span>' : ''}${embed && !(keyChoice === 'trip' || keyChoice === 'tripgsi') ? '<br><span class="muted">Embedding the shard id in trip_id makes get-by-id single-shard, but the trip can never move shards without changing its id (resharding needs a directory).</span>' : ''}`;
      }
      keyEl.addEventListener('click', (e) => {
        const b = e.target.closest('button[data-k]');
        if (!b) return;
        keyChoice = b.dataset.k;
        lab2();
      });
      root.querySelectorAll('#ad-skew, #ad-shards, #ad-nye, #ad-embed').forEach((el) => {
        el.addEventListener('input', lab2);
        el.addEventListener('change', lab2);
      });
      lab2();

      const onResize = () => { lab1(); lab2(); };
      window.addEventListener('resize', onResize);
      ctx.onCleanup(() => window.removeEventListener('resize', onResize));
    },
  });
})();
