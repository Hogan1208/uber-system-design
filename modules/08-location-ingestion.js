/* Module 08 — Driver Location Ingestion at 1M+ Updates */
(function () {
  const { c, sim } = CA;

  const CODE = {
    proto: `
syntax = "proto3";

// One GNSS fix. ~35-45 bytes on the wire after varint encoding.
message LocationUpdate {
  fixed64 driver_id     = 1;  // 8 B numeric id, NOT a 36-char UUID string
  uint32  session_epoch = 2;  // bumps on app restart / re-login (seq resets)
  uint32  seq           = 3;  // monotonic within an epoch -> ordering + dedupe
  sint32  lat_e7        = 4;  // degrees * 1e7  (~1.1 cm resolution, 4 B)
  sint32  lng_e7        = 5;
  uint32  accuracy_dm   = 6;  // horizontal accuracy (68% radius), decimetres
  uint32  bearing_cdeg  = 7;  // 0..35999 centi-degrees
  uint32  speed_cms     = 8;  // cm/s from Doppler, better than diffing positions
  int64   fix_ts_ms     = 9;  // GNSS fix time on the DEVICE clock
  DriverState state     = 10; // OPEN, DISPATCHED, EN_ROUTE, ON_TRIP
  bool    is_mock       = 11; // Android mock-location flag (fraud signal)
  string  trip_id       = 12; // set while on trip -> trail grouping
}

// Device sends a batch every report interval: newest fix + the 1 Hz fixes since.
message LocationBatch {
  repeated LocationUpdate points = 1;  // sorted by seq, newest LAST
  int64 sent_ts_ms = 2;                // device clock at send -> skew estimate
}`,
    goApply: `
// Per-driver owner: this shard owns driver_id % N (same key as the Kafka partition).
type DriverLoc struct {
	Epoch, Seq   uint32
	Lat, Lng     float64
	FixTs        int64  // device clock, used ONLY for ordering + speed checks
	RecvTs       int64  // server clock, used for freshness / TTL / eviction
	Cell         uint64 // H3 res-9 cell currently indexed
	RejectStreak int
}

const maxSpeedMps = 55.0 // ~200 km/h. Above this, the jump is not physical.

func (s *Shard) Apply(u *pb.LocationUpdate, recvMs int64) Verdict {
	s.mu.Lock()
	defer s.mu.Unlock()
	prev, ok := s.drivers[u.DriverId]
	lat, lng := float64(u.LatE7)/1e7, float64(u.LngE7)/1e7
	if ok {
		// 1. Ordering: (epoch, seq) lexicographic. Stale/duplicate never reaches the live index.
		if u.SessionEpoch < prev.Epoch || (u.SessionEpoch == prev.Epoch && u.Seq <= prev.Seq) {
			return StaleDropped // it still goes to the trail topic for history
		}
		// 2. Physics: implied speed between accepted fixes (device time deltas).
		dt := float64(u.FixTsMs-prev.FixTs) / 1000
		if dt < 0.5 {
			dt = 0.5 // floor: GNSS timestamps jitter
		}
		if haversine(prev.Lat, prev.Lng, lat, lng)/dt > maxSpeedMps && prev.RejectStreak < 3 {
			prev.RejectStreak++ // after 3 consecutive rejects, accept: maybe WE were wrong
			return TeleportRejected
		}
	}
	// 3. Clock skew is measured, never trusted for freshness.
	if skew := recvMs - u.FixTsMs; skew > 120_000 || skew < -30_000 {
		metrics.ClockSkew.Inc()
	}
	cell := h3.LatLngToCell(lat, lng, 9)
	next := &DriverLoc{Epoch: u.SessionEpoch, Seq: u.Seq, Lat: lat, Lng: lng,
		FixTs: u.FixTsMs, RecvTs: recvMs, Cell: cell}
	s.drivers[u.DriverId] = next
	if !ok || prev.Cell != cell {
		// handoff to the geo index, which is sharded by CELL, not by driver
		s.geo.Move(u.DriverId, prevCellOrZero(prev, ok), cell, next.RecvTs)
	}
	return Accepted
}`,
    javaPolicy: `
public final class ReportPolicy {
  /** How often the app TRANSMITS. GNSS keeps sampling at 1 Hz for navigation. */
  public static long reportIntervalMs(DriverState s, boolean riderWatching,
                                      int batteryPct, boolean stationary) {
    switch (s) {
      case OFFLINE:    return 0;                 // no reporting, no wakeups
      case DISPATCHED:                           // rider watches the car approach
      case EN_ROUTE:   return 4_000;
      case ON_TRIP:    return riderWatching ? 4_000 : 6_000;
      case OPEN:
        if (stationary) return 15_000;           // parked: heartbeat-level freshness
        return batteryPct < 15 ? 8_000 : 5_000;  // cruising for a request
      default:         return 10_000;
    }
  }

  /** Flush the local batch: interval elapsed, state changed, or batch is getting big. */
  public static boolean shouldFlush(Deque<Fix> batch, long nowMs, long intervalMs,
                                    boolean stateChanged) {
    if (batch.isEmpty()) return false;
    return stateChanged                                   // ACCEPT/ARRIVED must go now
        || nowMs - batch.peekFirst().timeMs >= intervalMs
        || batch.size() >= 32;                            // cap after offline periods
  }
}`,
    pyKalman: `
import numpy as np

class CVKalman:
    """Constant-velocity Kalman filter in a local metric frame (east/north metres)."""
    def __init__(self, accel_var=2.0):
        self.x = None            # state [px, py, vx, vy]
        self.P = None            # 4x4 covariance
        self.q = accel_var       # (m/s^2)^2: how hard a car can accelerate/turn

    def step(self, z, accuracy_m, dt):
        H = np.array([[1, 0, 0, 0], [0, 1, 0, 0]], float)
        R = np.eye(2) * accuracy_m ** 2          # trust the device-reported accuracy
        if self.x is None:
            self.x = np.array([z[0], z[1], 0.0, 0.0])
            self.P = np.diag([R[0, 0], R[1, 1], 25.0, 25.0])
            return self.x[:2]
        dt = max(dt, 1e-3)
        F = np.eye(4); F[0, 2] = F[1, 3] = dt
        G = np.array([[dt * dt / 2, 0], [0, dt * dt / 2], [dt, 0], [0, dt]])
        self.x = F @ self.x                                  # predict
        self.P = F @ self.P @ F.T + G @ G.T * self.q
        y = np.asarray(z) - H @ self.x                       # innovation
        S = H @ self.P @ H.T + R
        if y @ np.linalg.solve(S, y) > 13.8:                 # chi2(2 dof) 99.9% gate
            return self.x[:2]                                # outlier: keep prediction
        K = self.P @ H.T @ np.linalg.inv(S)
        self.x = self.x + K @ y                              # correct
        self.P = (np.eye(4) - K @ H) @ self.P
        return self.x[:2]`,
    luaSeq: `
-- Latest-wins write with ordering, for teams that keep live location in Redis.
-- KEYS[1] = drv:{42}   (hash-tag keeps related keys in one slot)
-- ARGV: epoch, seq, lng, lat, recv_ts_ms, ttl_s
local cur = redis.call('HMGET', KEYS[1], 'epoch', 'seq')
local e, s = tonumber(cur[1]) or -1, tonumber(cur[2]) or -1
local ne, ns = tonumber(ARGV[1]), tonumber(ARGV[2])
if ne < e or (ne == e and ns <= s) then
  return 0                                   -- stale or duplicate: ignore
end
redis.call('HSET', KEYS[1], 'epoch', ne, 'seq', ns,
           'lng', ARGV[3], 'lat', ARGV[4], 'ts', ARGV[5])
redis.call('EXPIRE', KEYS[1], ARGV[6])       -- no update for ttl -> driver vanishes
return 1`,
    kafka: `
# driver-locations (hot path fan-out + history). Estimates for 250K pts/s peak.
topic: driver-locations.v3
partitions: 256            # >= 2x peak consumer parallelism; key = driver_id
replication.factor: 3
min.insync.replicas: 2
retention.ms: 259200000    # 3 days; long-term trails are compacted to HDFS / blob store
compression.type: zstd     # batched lat/lng deltas compress ~3-4x
cleanup.policy: delete
producer:
  acks: all                # trail topic: we bill & resolve disputes from this data
  linger.ms: 5             # 5 ms of batching = big throughput win, invisible to users
  batch.size: 262144
  enable.idempotence: true # no dupes from producer retries (consumers dedupe by seq anyway)
consumer:
  group.id: location-processor
  partition.assignment.strategy: CooperativeStickyAssignor  # no stop-the-world rebalance
  group.instance.id: \${POD_NAME}                              # static membership: restarts don't rebalance
  max.poll.records: 2000`,
    pyRdp: `
def rdp(points, eps_m):
    """Ramer-Douglas-Peucker: keep the fewest points such that no dropped point is
    farther than eps_m from the simplified line. points = [(t, x_m, y_m), ...]"""
    if len(points) < 3:
        return points
    (t0, x0, y0), (t1, x1, y1) = points[0], points[-1]
    dx, dy = x1 - x0, y1 - y0
    norm = (dx * dx + dy * dy) ** 0.5 or 1e-9
    idx, dmax = 0, -1.0
    for i in range(1, len(points) - 1):
        _, x, y = points[i]
        d = abs(dy * x - dx * y + x1 * y0 - y1 * x0) / norm   # perpendicular distance
        if d > dmax:
            idx, dmax = i, d
    if dmax <= eps_m:
        return [points[0], points[-1]]
    return rdp(points[: idx + 1], eps_m)[:-1] + rdp(points[idx:], eps_m)

# A 25-min trip at 1 Hz = 1,500 fixes -> typically ~100-200 points at eps=5 m.
# Keep the RAW 1 Hz trail for fare disputes/safety (cold storage), serve the simplified one.`,
    goEvict: `
// Stale-driver sweeper: runs every second per index shard. Never trust an "offline" event.
func (g *GeoShard) sweep(nowMs int64) {
	for id, d := range g.drivers {
		age := nowMs - d.RecvTs // SERVER time: immune to device clock skew
		switch {
		case age > 5*60_000:
			g.removeFromCell(id, d.Cell) // gone: drop entirely, emit DriverLost event
			delete(g.drivers, id)
		case age > 30_000 && d.Dispatchable:
			d.Dispatchable = false // ~7 missed reports: hide from matching, keep state
			metrics.StaleHidden.Inc()
		}
	}
}`,
  };

  CA.register({
    id: 'location-ingestion',
    section: 'core',
    order: 80,
    title: 'Driver Location Ingestion at 1M+ Updates',
    level: 'Advanced',
    minutes: 45,
    labs: 2,
    tags: ['gps', 'kalman', 'map-matching', 'kafka', 'websocket', 'freshness', 'sharding', 'fraud'],
    summary:
      'The heartbeat of the marketplace: how a GPS fix travels from a phone in a tunnel to the matcher in < 1 s, 250K times per second — ordering, smoothing, sharding, freshness and fraud.',
    render(root, ctx) {
      root.innerHTML = `
<style>
.m-location-ingestion .li-legend { display:flex; flex-wrap:wrap; gap:6px 16px; font-size:.8em; color:var(--muted); margin:6px 0; }
.m-location-ingestion .li-legend i { display:inline-block; width:12px; height:4px; border-radius:2px; margin-right:5px; vertical-align:middle; }
.m-location-ingestion .li-bn { padding:8px 12px; border-radius:8px; background:var(--bg2); border:1px solid var(--border); font-size:.9em; margin:8px 0; }
.m-location-ingestion .li-bn b { color:var(--warn); }
.m-location-ingestion .li-split { display:grid; grid-template-columns: 1fr 1fr; gap:12px; }
@media (max-width:900px){ .m-location-ingestion .li-split { grid-template-columns:1fr; } }
</style>

<h2>Why location ingestion is the heartbeat</h2>
<p>Every other Uber subsystem consumes driver locations: <a href="#/matching-dispatch">matching</a> needs to know who is
near the rider, <a href="#/eta-routing-maps">ETA</a> needs live traffic (and the fleet <em>is</em> the traffic sensor),
<a href="#/surge-pricing">surge</a> counts supply per hexagon, the rider app animates the approaching car, safety
detects crashes and route deviations, and payments bill distance from the trip trail. If location is late, wrong or
missing, the marketplace degrades silently: riders get matched to a car that is actually 600 m away on the other side
of a highway, ETAs lie, and surge mis-prices a neighbourhood.</p>
${c.stats([
  { label: 'online drivers at global peak (estimate)', value: '~1M' },
  { label: 'report interval (typical, active)', value: '4 s' },
  { label: 'location updates / s', value: '250K', tone: 'warn' },
  { label: 'target fix → matcher freshness', value: '< 1 s p99' },
  { label: 'payload per fix (protobuf)', value: '~40 B' },
  { label: 'raw points / day (estimate)', value: '~10-20B' },
])}
<p>The numbers above are <b>estimates</b> for reasoning (Uber does not publish exact concurrent-driver counts; public
filings cite several million drivers/couriers in total, of whom a fraction is online at any moment). The shape of the
problem is what matters: <b>a write-dominated, latest-wins, soft-state stream</b> with a durable side-channel for
history. That framing drives every design decision in this module:</p>
${c.table(['Property', 'Live path (matching, rider map)', 'History path (trails, ETA training, billing)'], [
  ['What matters', 'Freshness & latest value', 'Completeness & order'],
  ['Losing one fix', 'Harmless — the next one arrives in 4 s', 'Small gap; interpolate; raw 1 Hz trail on device can backfill'],
  ['Storage', 'In-memory, sharded by geo cell, TTL', 'Kafka → stream processing → Cassandra / HDFS / blob store'],
  ['Consistency', 'Last-writer-wins by (epoch, seq)', 'Append-only, dedupe by (driver, epoch, seq)'],
  ['Latency budget', '&lt; 1 s end-to-end p99', 'Seconds to minutes is fine'],
  ['Failure mode to fear', 'Stale/ghost/teleporting drivers', 'Data loss → fare disputes, bad ML training data'],
])}
${c.callout('key', 'The one-sentence framing', 'Live location is <b>soft state that heals itself every report interval</b>. You do not need to replicate it synchronously, back it up, or make it exactly-once — you need it <b>fresh, ordered per driver, and evicted when it stops arriving</b>. History is a different product with different guarantees; never let it sit on the hot path.')}

<h2>The interview: walking one GPS fix through the system</h2>
${c.dialogue([
  { who: 'i', text: 'Let\'s go deep on driver locations. A driver\'s phone has a new GPS fix. Walk me through what happens until the matcher can use it.' },
  { who: 'bad', text: 'The app calls <code>POST /drivers/{id}/location</code> every second, we update <code>lat</code>/<code>lng</code> in the <code>drivers</code> table in MySQL, and the matcher does <code>SELECT … WHERE lat BETWEEN … AND lng BETWEEN …</code>.' },
  { who: 'good', text: 'Why that fails: 1M drivers × 1/s = 1M row updates/s on an OLTP primary, each one rewriting a B-tree index on lat/lng (index churn + WAL + replication lag). No ordering/dedupe, no freshness notion, no smoothing, and every 1 s request pays TLS + HTTP overhead and wakes the phone\'s cellular radio. It mixes the soft live state with durable history.' },
  { who: 'c', text: 'Let me size it first. Assume ~1M online drivers at global peak and a 4 s report interval → <b>250K fixes/s</b>, maybe 2× that during a reconnect storm. A fix is ~40 B of protobuf; with framing ~100-150 B on the wire, so ~25-40 MB/s ingress globally — bandwidth is trivial; <b>per-message CPU and fan-out are the cost</b>.<br><br>Path: the phone samples GNSS at 1 Hz for turn-by-turn, but <b>transmits a batch every ~4 s</b> over a long-lived connection (HTTP/2 or a WebSocket-like stream) to the nearest edge gateway. The gateway terminates TLS, authenticates the session token once per connection (not per message), and forwards to a <b>location service sharded by driver_id</b>. That owner validates ordering with <code>(session_epoch, seq)</code>, runs physics checks, smooths and map-matches, then does two things: (1) writes the latest state into an <b>in-memory geo index sharded by H3 cell</b> that the matcher reads, and (2) appends the raw fix to <b>Kafka keyed by driver_id</b> for trails, traffic, ETA training and billing. Nothing on the hot path touches a disk-backed database synchronously.' },
  { who: 'i', text: 'Why 4 seconds? Why not every second — wouldn\'t matching be better?' },
  { who: 'c', text: 'Three costs scale with frequency: <b>battery</b> — the GPS chip is on anyway during navigation, the real cost is the cellular radio: every transmit keeps LTE in a high-power state for several seconds of "tail energy", so 1 s reporting means the radio basically never sleeps; <b>data</b> on drivers\' plans; and <b>server cost</b>, linear in rate — 1 s is 4× the fleet. The benefit is small: at 10 m/s a 4 s-old fix is ≤ 40 m stale, which is below the noise of pickup ETA (±30-60 s). So I make it <b>adaptive</b>: ~4 s when dispatched/en-route or on-trip with a rider watching, 5-8 s when cruising for requests, 15 s when parked, nothing when offline. State changes (accept, arrived, begin trip) flush immediately.' },
  { who: 'i', text: 'The product team says the rider\'s map looks janky with 4-second jumps. They want 1 s.' },
  { who: 'c', text: 'That\'s a client rendering problem, not a server QPS problem. The rider app <b>interpolates</b> between fixes along the route polyline and <b>dead-reckons</b> using the last speed and bearing for a few seconds, snapping to the road. Visual smoothness at 60 fps comes from animation; 4× the fleet\'s traffic would buy us almost nothing. I\'d show them the lab below: interpolation hides the interval almost completely.' },
  { who: 'i', text: 'Updates arrive out of order and duplicated — mobile networks retry. What does the server do?' },
  { who: 'c', text: 'Every fix carries <code>(session_epoch, seq)</code>. seq is monotonic per app session; epoch bumps on reinstall/restart so a reset seq isn\'t mistaken for an old one. The driver\'s owner does a compare-and-set: accept only if <code>(epoch, seq)</code> is strictly greater than the stored one. Stale fixes still go to the history topic — they\'re valid trail points — but never to the live index. I use the <b>device timestamp only for ordering and speed checks within a session</b>, and the <b>server receive time for freshness/TTL</b>, because phone clocks can be minutes off.' },
  { who: 'i', text: 'You shard ingestion by driver_id, but matching needs geography. How do they meet?' },
  { who: 'c', text: 'Two shardings with an explicit handoff. Kafka partitions and location-service owners are keyed by <b>driver_id</b> — that gives one writer per driver, per-driver ordering, and a natural home for per-driver state (last seq, Kalman state, fraud counters). The owner computes the H3 cell and calls the <b>geo index shard that owns that cell</b> (city or region-of-cells). On a cell change it\'s a move: remove from old cell, add to new. If old and new cells live on different index shards that\'s two writes, so during the gap a driver can be missing or duplicated. I make that harmless: index entries carry the driver\'s version, query results are de-duplicated by driver_id keeping the highest version, and dispatch does a CAS on the driver\'s state anyway before offering — so a duplicate can\'t become a double dispatch.' },
  { who: 'i', text: 'A location-service node dies. What do drivers and riders see?' },
  { who: 'c', text: 'Its Kafka partitions (or ring ranges) move to other owners within seconds — with cooperative-sticky assignment and static membership only that node\'s partitions move. The new owner has no per-driver state, so it rebuilds lazily: first fix after takeover is accepted (or checked against the seq stored in the index entry), Kalman re-initialises. Riders see at most one or two delayed updates for those drivers. Because live location is soft state that heals within an interval, I don\'t replicate it synchronously — that\'s a deliberate trade: cheaper, simpler, and the failure costs ~5 seconds of staleness for ~1/N of drivers.' },
  { who: 'i', text: 'What about drivers whose app gets killed? They never send "offline".' },
  { who: 'c', text: 'Never rely on a goodbye message. Every entry has a server-time last-seen. After ~30 s (≈7 missed reports) the driver is <b>hidden from matching</b> but kept; after ~5 min they are removed and marked offline; the connection layer also has its own heartbeat (e.g. ping every 10-20 s) so we can distinguish "socket dead" from "GPS has no fix in a parking garage". Ghost drivers are a TTL problem, and the TTL must use the server clock.' },
  { who: 'note', text: 'The interviewer is testing whether you separate <b>hot, lossy, latest-wins state</b> from <b>durable, complete history</b>, and whether you can reason about two different partition keys (driver vs geography) and the seam between them. Numbers + the seam + failure behaviour = staff signal.' },
  { who: 'i', text: 'Last one: drivers spoof GPS to appear near the airport queue or inflate trip distance. Where do you catch it?' },
  { who: 'c', text: 'Layered, and mostly <b>off</b> the hot path. Synchronous: gross physics violations (implied speed &gt; ~200 km/h, impossible acceleration), Android mock-provider flags, accuracy values that are suspiciously perfect (fake GPS apps often report constant accuracy and zero altitude noise). Asynchronous on the Kafka stream: consistency with the road network, with cell-tower/Wi-Fi hints, with the rider\'s own phone location at pickup and drop-off, device-integrity attestation (Play Integrity / App Attest), and fleet-level patterns (many drivers teleporting to the same airport geofence). Actions are graduated: drop the fix, exclude from airport queue, flag the trip for fare review, deactivate on repeated evidence. Blocking at ingestion on ML signals would add latency and false positives to 250K/s honest fixes.' },
  { who: 'good', text: 'Strong because each answer has a number, a trade-off and a failure mode — and the candidate pushes back on a product request with a cheaper, better fix (client interpolation) instead of blindly scaling the backend.' },
], 'Mock interview — "Design driver location ingestion"')}

<h2>Anatomy of a single location update</h2>
<p>Start with what the phone actually knows. Android's fused location provider and iOS Core Location give you a
<b>fix</b>: latitude/longitude, a horizontal accuracy radius (≈68% confidence on Android), bearing and speed
(from Doppler shift — much better than differencing two noisy positions), altitude, and a timestamp from the
GNSS chip. In open sky a modern phone gets 3-5 m accuracy; in a downtown "urban canyon" multipath reflections push it to
20-100 m, often with a <em>confidently wrong</em> accuracy value.</p>
${c.code(CODE.proto, { lang: 'text', title: 'location.proto — compact wire format' })}
${c.table(['Field', 'Encoding choice', 'Why it matters at 250K/s'], [
  ['driver_id', '<code>fixed64</code> (8 B)', 'A UUID string is 36 B + length prefix — ~25% of the message. Map external UUIDs to int64 at login.'],
  ['lat/lng', '<code>sint32</code> × 1e7', '~1.1 cm resolution in 4 B each instead of 8 B doubles. Delta-encoding within a batch shrinks further.'],
  ['(epoch, seq)', '<code>uint32</code> pair', 'Total order per driver session → dedupe and out-of-order rejection without trusting clocks.'],
  ['fix_ts_ms', 'device clock', 'Used for ordering, speed checks, interpolation. <b>Not</b> for freshness (clocks drift/are set wrong).'],
  ['accuracy', 'decimetres', 'Becomes the measurement noise R in the Kalman filter; low-accuracy fixes are down-weighted, not dropped.'],
  ['state', 'enum', 'Lets ingestion route: ON_TRIP fixes fan out to the rider; OPEN fixes feed supply counts.'],
])}
${c.callout('tip', 'Bytes on the wire, honestly', 'Payload ~40 B. HTTP/2 frame header 9 B, TLS record overhead ~22-29 B, TCP/IP headers 40-60 B, plus ACKs. A single unbatched fix costs ~120-150 B on the wire and one radio wakeup. Batching 4 one-hertz fixes into one frame (deltas compress well) costs ~180 B for 4× the trail resolution. <b>Batching is about radio wakeups and per-message CPU, not bytes.</b>')}

<h2>On the device: sampling, adaptive intervals, batching</h2>
<p>There are two different frequencies people conflate: the <b>sampling</b> rate (how often the GNSS chip produces a fix
— 1 Hz during navigation, because turn-by-turn needs it anyway) and the <b>report</b> rate (how often the app
transmits). The report policy is a state machine:</p>
${c.table(['Driver state', 'Report interval (illustrative)', 'Reasoning'], [
  ['OFFLINE', 'none', 'No background location at all — privacy and battery. OS also limits background location.'],
  ['OPEN, parked', '~15 s', 'Supply counting and matching only need "still here"; 15 s ≈ 0 m drift.'],
  ['OPEN, cruising', '~5-8 s', 'Matching quality degrades slowly with age; dispatcher extrapolates by speed/bearing.'],
  ['DISPATCHED / EN_ROUTE', '~4 s', 'Rider is watching the car approach; pickup ETA recomputed on each fix.'],
  ['ON_TRIP', '~4-6 s (+1 Hz trail in batch)', 'Rider and safety features watch; trail is needed for fare and route-deviation detection.'],
  ['State transition', 'immediately', 'ACCEPT / ARRIVED / BEGIN / END carry business meaning — never wait for the timer.'],
])}
${c.code(CODE.javaPolicy, { lang: 'java', title: 'Android — report policy (Java)' })}
${c.details('Deep dive: why the cellular radio, not GPS, dominates battery', `
<p>LTE/5G radios have an RRC state machine: after sending a packet the modem stays in CONNECTED (high power,
hundreds of mW) for an inactivity timer (often ~5-10 s, operator-dependent) before dropping to IDLE. Sending one tiny packet
every 4 s therefore keeps the radio in CONNECTED <em>almost continuously</em> — the "tail energy" problem. Sending every 8 s with a
batch might let it sleep half the time. That is why:</p>
<ul>
<li>Batches are aligned with other traffic (piggy-back location on any outgoing request, e.g. heartbeats).</li>
<li>The interval grows when stationary — accelerometer/activity recognition says "not moving", so why wake the radio?</li>
<li>Low battery (&lt;15%) relaxes the interval for cruising drivers; drivers are paid by trips, a dead phone is lost income.</li>
<li>Drivers are usually plugged in during shifts, which is why ~4 s is affordable for drivers but would be unacceptable for a passive consumer app.</li>
</ul>`)}

<h2>Transport &amp; the edge gateway</h2>
${c.table(['Option', 'Per-fix cost', 'Server push?', 'Verdict'], [
  ['HTTP/1.1 request per fix', 'TCP+TLS handshake unless keep-alive; headers ~500 B; auth per request', 'No', 'Fine at 10K drivers; wasteful at 1M'],
  ['HTTP/2 long-lived stream (gRPC bidi)', 'One TLS session; HPACK headers; ~10 B framing', 'Yes, on the same stream', 'Good default; multiplexes location + dispatch offers'],
  ['WebSocket / custom TCP framing', 'Minimal framing', 'Yes', 'Good; you own reconnect, heartbeats, backpressure'],
  ['MQTT', 'Tiny fixed header; QoS levels', 'Yes (pub/sub)', 'Designed for flaky mobile links; extra broker tier'],
  ['QUIC / HTTP/3', 'Like HTTP/2 + no TCP head-of-line blocking; connection migration on Wi-Fi↔LTE handover', 'Yes', 'Best for lossy mobile networks; Uber has publicly written about QUIC benefits for its mobile traffic'],
])}
<p>The same persistent connection carries <b>downstream</b> traffic too: dispatch offers to the driver, trip updates to the
rider (see <a href="#/realtime-communication">real-time communication</a>). Edge gateway responsibilities, in order:</p>
${c.steps([
  { title: 'Terminate TLS close to the user', html: 'Regional PoPs cut the RTT of the handshake. 1M connections × ~10-30 KB of kernel+TLS buffers ≈ 10-30 GB RAM across the fleet — plan per-node connection caps (e.g. 100-200K) for blast radius, not just memory.' },
  { title: 'Authenticate once per connection', html: 'Validate the session token (JWT signature or cached introspection) at connect time and on token refresh. Bind the stream to driver_id so a message can\'t claim another driver\'s id.' },
  { title: 'Decode + cheap validation', html: 'Schema check, lat ∈ [-90,90], lng ∈ [-180,180], not (0,0) "null island", accuracy &gt; 0, timestamp within a sane window, batch size cap. Reject garbage before it costs anything downstream.' },
  { title: 'Rate-limit per driver', html: 'Token bucket, e.g. 2 batches/s with burst 10. A buggy client build stuck in a 50 ms loop must not take out the tier.' },
  { title: 'Stamp server receive time & route', html: 'Add <code>recv_ts_ms</code> and region; forward to the location owner for <code>hash(driver_id)</code> (gRPC to a ring owner, or produce to Kafka with key=driver_id). Gateways stay <b>stateless</b> except for the socket, so they scale horizontally and fail cheaply.' },
])}

<h2>Validation: clocks, ordering, duplicates, teleports</h2>
<p>Mobile networks deliver a messy stream. A retry after a timeout duplicates a batch; a handover between cells reorders
packets; a phone with a wrong clock stamps fixes 3 minutes in the future; multipath in a canyon reports a fix 200 m
away with a confident accuracy of 8 m. The owner of a driver applies four rules:</p>
${c.table(['Problem', 'Detection', 'Action'], [
  ['Duplicate (retry)', '<code>(epoch, seq) == stored</code>', 'Drop from live path. Idempotent; history dedupes by the same key.'],
  ['Out-of-order', '<code>(epoch, seq) &lt; stored</code>', 'Drop from live path (latest already applied) — but write to the trail topic; it is a valid historical point.'],
  ['App restart (seq reset)', 'New <code>session_epoch</code> issued at login/app start', 'Lexicographic compare means epoch 8, seq 1 &gt; epoch 7, seq 90 412.'],
  ['Clock skew', '<code>recv_ts − fix_ts</code> outside [−30 s, +120 s], or drifting', 'Keep device time for ordering/intervals within a session; use server time for TTL/freshness. Track per-device skew estimate.'],
  ['Teleport / multipath spike', 'Implied speed between accepted fixes &gt; ~55 m/s <em>after subtracting both accuracy radii</em>, or Kalman innovation outside a χ² gate', 'Reject — but after N consecutive rejects accept, otherwise one bad "anchor" fix freezes the driver forever.'],
  ['Null island / garbage', 'lat=lng=0, NaN, accuracy ≤ 0', 'Reject at the gateway.'],
])}
${c.code(CODE.goApply, { lang: 'go', title: 'location-service — per-driver apply (Go)' })}
${c.callout('warn', 'The "anchor" bug', 'A pure speed filter compares against the <em>last accepted</em> fix. If that fix was itself a 200 m multipath spike, every subsequent <em>correct</em> fix looks like a teleport back and gets rejected — the driver freezes at a wrong spot. Always cap consecutive rejections (accept the 3rd) or compare against the filter\'s prediction rather than the last raw point. You can reproduce this in the lab: high spike rate + speed filter + no smoothing.')}
${c.code(CODE.luaSeq, { lang: 'lua', title: 'Redis variant — ordered latest-wins write (Lua, atomic)' })}

<h2>Smoothing and map matching</h2>
<p>Raw GNSS is noisy (σ ≈ 5 m open sky, 20-50 m in canyons, outliers of hundreds of metres). Two techniques turn it into a
believable car on a road:</p>
<h3>Kalman filter (the 80% solution)</h3>
<p>Model the car as constant-velocity with random acceleration. Each new fix: <b>predict</b> where the car should be
(x + v·dt), then <b>correct</b> toward the measurement weighted by relative uncertainty: the Kalman gain
K = P/(P+R) where R = accuracy² from the device. A fix with accuracy 50 m barely moves the estimate; a 4 m fix
dominates. The innovation (measurement − prediction) gives a free outlier test: if its Mahalanobis distance exceeds a
χ² threshold (13.8 for 2 dof at 99.9%), drop the fix. Velocity falls out as a by-product — exactly what the rider app
needs for dead reckoning.</p>
${c.code(CODE.pyKalman, { lang: 'python', title: 'Constant-velocity Kalman filter with χ² gating (Python)' })}
<h3>Map matching (the last 20%)</h3>
<p>Cars are on roads. Map matching snaps the trajectory to the road graph. The standard production approach is an
<b>HMM + Viterbi</b> (Newson &amp; Krumm, 2009): hidden states are candidate road segments within ~50 m of each fix;
emission probability is Gaussian in the perpendicular distance; transition probability is high when the <em>route
distance</em> between consecutive candidates is close to the straight-line distance between the fixes (penalising
impossible U-turns and jumps between parallel roads). Online matching uses a sliding window of a few fixes, so the
answer for the latest fix can be revised once the next one arrives — that is why the rider app's car occasionally
"slides" sideways onto the right road.</p>
${c.table(['Technique', 'Fixes', 'Cost per fix', 'Where it runs'], [
  ['Speed/physics gate', 'Teleports, spikes', 'O(1)', 'Ingestion, synchronously'],
  ['Kalman filter', 'Gaussian noise, gives velocity', 'O(1) (4×4 matrices)', 'Ingestion + rider app'],
  ['Nearest-road snap', 'Off-road drift', 'O(log n) spatial lookup', 'Ingestion (cheap version)'],
  ['HMM map matching', 'Parallel roads, overpasses, wrong snaps', 'O(k² · window) with k candidates', 'Stream processor (trails, traffic), and for on-trip display'],
])}
${c.callout('info', 'Where smoothing must NOT happen', 'Keep the <b>raw</b> fixes in history. Traffic speed estimation, ETA training, fraud detection and fare disputes all need the original data; a smoothing bug baked into the only copy is unrecoverable. Smooth on read or in a derived stream.')}

${c.lab('GPS ingestion visualizer — truth vs noise vs Kalman vs map-matched',
  'A driver drives a downtown grid (100 m blocks). The phone samples GNSS, the network loses/reorders packets, and the server pipeline validates, smooths and snaps. Crank the noise, turn filters off, and watch what the rider would see. Try: <b>out-of-order 30% with seq dedupe OFF</b> (car jumps backward), <b>spikes 15% + speed filter OFF</b> (teleports), <b>Network blip</b> (frozen then teleport) and <b>Tunnel</b> (dead reckoning).',
  `<div class="controls">
    <label>GPS noise σ <input type="range" id="li-noise" min="0" max="40" value="8"><span class="control-val" id="li-noise-v">8 m</span></label>
    <label>Report interval <input type="range" id="li-int" min="1" max="15" value="4"><span class="control-val" id="li-int-v">4 s</span></label>
    <label>Packet loss <input type="range" id="li-loss" min="0" max="60" value="5"><span class="control-val" id="li-loss-v">5%</span></label>
    <label>Out-of-order <input type="range" id="li-ooo" min="0" max="50" value="10"><span class="control-val" id="li-ooo-v">10%</span></label>
    <label>Multipath spikes <input type="range" id="li-spike" min="0" max="25" value="4"><span class="control-val" id="li-spike-v">4%</span></label>
  </div>
  <div class="controls">
    <label><input type="checkbox" id="li-seq" checked> Seq-number dedupe</label>
    <label><input type="checkbox" id="li-speed" checked> Speed-check filter</label>
    <label><input type="checkbox" id="li-kal" checked> Kalman smoothing</label>
    <label><input type="checkbox" id="li-mm" checked> Map matching</label>
    <label><input type="checkbox" id="li-dr" checked> Rider-side interpolation + dead reckoning</label>
    <label>On reconnect <select id="li-flush"><option value="all">replay whole batch to live path</option><option value="latest">latest → live, rest → trail only</option></select></label>
  </div>
  <div class="row" style="margin-bottom:8px">
    <button class="btn btn-sm btn-danger" id="li-blip">📵 Network blip (12 s)</button>
    <button class="btn btn-sm" id="li-tunnel">🚇 Tunnel (10 s, no GPS)</button>
    <button class="btn btn-sm btn-ghost" id="li-reset">Reset</button>
    <span class="small muted" id="li-status"></span>
  </div>
  <div class="li-legend">
    <span><i style="background:#22c55e"></i>true path</span>
    <span><i style="background:#f97316"></i>raw fixes (accepted)</span>
    <span><i style="background:#ef4444"></i>rejected teleport ✕</span>
    <span><i style="background:#64748b"></i>dropped stale/dup ○</span>
    <span><i style="background:#3b82f6"></i>Kalman</span>
    <span><i style="background:#a78bfa"></i>map-matched</span>
    <span><i style="background:#fff"></i>what the rider sees</span>
  </div>
  <canvas id="li-canvas" style="height:360px"></canvas>
  ${c.stats([
    { label: 'raw error (m, avg)', value: '–', id: 'li-s-raw' },
    { label: 'Kalman error (m)', value: '–', id: 'li-s-kal' },
    { label: 'map-matched error (m)', value: '–', id: 'li-s-mm' },
    { label: 'rider-view error now (m)', value: '–', id: 'li-s-rider' },
    { label: 'accepted / received', value: '–', id: 'li-s-acc' },
    { label: 'stale/dup dropped', value: '0', id: 'li-s-stale' },
    { label: 'teleports rejected', value: '0', id: 'li-s-tele' },
    { label: 'lost in network', value: '0', id: 'li-s-lost' },
    { label: 'backward jumps served', value: '0', id: 'li-s-back' },
  ])}
  ${c.stats([
    { label: 'fleet updates/s @1M drivers', value: '–', id: 'li-s-fleet' },
    { label: 'fleet ingress (wire)', value: '–', id: 'li-s-bw' },
    { label: 'per driver per 10 h shift', value: '–', id: 'li-s-drv' },
  ])}
  <div id="li-log"></div>`)}
<p class="small muted">What to notice: at 1-2 s intervals the Kalman filter cuts error by ~20-40%, but at 4-8 s with a turn every block its
gain shrinks (the constant-velocity model can't see the turns between samples) — one reason phones sample at 1 Hz and ship
the trail in the batch. Map matching is the bigger win at long intervals and high noise. A speed filter can freeze on a bad anchor; and the rider-view error is dominated by <b>staleness</b>
(interval × speed) unless interpolation/dead reckoning is on — exactly why the client, not the server QPS, fixes jank.</p>

<h2>Writing the state: driver record, geo index, Kafka</h2>
<p>After validation, the owner of the driver produces three writes with very different guarantees:</p>
${c.diagram(`
 phone ──batch/4s──▶ edge gateway ──hash(driver_id)──▶ location owner (shard by driver_id)
   (1 Hz GNSS,         TLS, auth once,                   │  per-driver state: epoch/seq, Kalman,
    seq, epoch)        rate-limit, recv_ts               │  fraud counters, last cell
                                                         │
             ┌───────────────────────────────────────────┼─────────────────────────────┐
             ▼ (1) sync, in-memory                       ▼ (2) async, durable          ▼ (3) push, if ON_TRIP
   geo index shard (by H3 cell / city)        Kafka "driver-locations" key=driver_id    rider fan-out
   cell → {driver_id → (lat,lng,state,ver,ts)}   │                                      (realtime gateway)
   TTL sweep: 30 s hide, 5 min remove            ├─▶ trail builder → Cassandra / blob (per trip)
             ▲                                   ├─▶ traffic/speeds per road segment (ETA)
   matcher / supply counts / nearby-cars         ├─▶ fraud & safety stream jobs
                                                 └─▶ data lake (HDFS / Hive) for ML training
`, 'Two partition keys: driver_id for ownership & ordering, geo cell for queries. The handoff is the "move" call.')}
<h3>The per-driver state machine</h3>
${c.table(['State', 'Visible to matcher?', 'Entered by', 'Left by'], [
  ['ONLINE_OPEN', 'Yes', 'Go-online + first valid fix', 'Dispatch lock, go-offline, TTL'],
  ['DISPATCHED (locked)', 'No (lock held by matcher)', 'Matcher CAS on version', 'Accept / decline / offer timeout'],
  ['EN_ROUTE / ON_TRIP', 'Only for en-route dispatch (trip ending soon)', 'Accept / begin trip', 'Trip end'],
  ['STALE (hidden)', 'No', 'No fix for &gt; 30 s (server clock)', 'Next valid fix'],
  ['OFFLINE', 'No', 'Go-offline, or no fix for &gt; 5 min', 'Go-online'],
])}
${c.code(CODE.goEvict, { lang: 'go', title: 'Stale / ghost driver eviction (Go)' })}
<h3>The geo-index handoff, precisely</h3>
<ol>
<li>Owner computes <code>cell = latLngToCell(lat, lng, res=9)</code> (~0.1 km² hexagons; see <a href="#/geospatial-indexing">geospatial indexing</a>).</li>
<li>If <code>cell == prev.cell</code>: in-place update of lat/lng/ts in the index entry — the common case (a car moves ~40 m per 4 s; a res-9 hex is ~400 m across), so &gt;85-90% of updates do <b>not</b> change cell.</li>
<li>Else: <code>index.move(driver, oldCell, newCell, version)</code>. Same shard → one atomic operation. Different shards → <code>add(new)</code> then <code>remove(old)</code>: a brief duplicate is safe (results are de-duplicated by driver_id, highest version wins); a brief gap is not, so add-before-remove.</li>
<li>Index entries carry server <code>recv_ts</code>; the sweeper hides entries older than 30 s regardless of whether a remove ever arrived — this also cleans up after a lost <code>remove</code> during a crash.</li>
</ol>
${c.code(CODE.kafka, { lang: 'yaml', title: 'Kafka topic + client config for the history path' })}

<h2>Throughput math &amp; capacity plan</h2>
<p>Every number below is an <b>estimate</b> with stated assumptions — the method is what interviewers grade.</p>
${c.table(['Quantity', 'Math', 'Result'], [
  ['Peak fixes/s (live path)', '1M drivers ÷ 4 s', '<b>250K/s</b> (plan 2× for reconnect storms → 500K/s)'],
  ['Trail points/s (1 Hz in batches)', '~600K drivers on trip/en-route × 1 Hz', '~600K points/s inside ~150K batches/s'],
  ['Gateway ingress', '250K batches/s × ~180 B', '~45 MB/s ≈ 360 Mbit/s (globally — trivial)'],
  ['Gateway nodes', '1M conns ÷ 100K conns/node; CPU 250K msg/s ÷ ~40K msg/s/node', '~10-15 nodes by load; run ~30+ across zones/regions for headroom &amp; blast radius'],
  ['Kafka write', '~600K pts/s × ~60 B (zstd ~3×) ', '~15-35 MB/s, × RF 3 ≈ 50-100 MB/s cluster disk write'],
  ['Kafka partitions', 'consumer does decode+validate+Kalman+index RPC ≈ 10-20K msg/s each', '≥ 25-50 needed → choose 256 (cannot repartition keyed topics painlessly)'],
  ['Kafka retention (3 days)', '35 MB/s × 259,200 s × RF 3', '~27 TB'],
  ['Geo index memory', '1M entries × ~150 B (+ cell sets)', '~150-300 MB — fits one box; shard for <b>ops/s and failure isolation</b>, not memory'],
  ['Geo index ops', '250K updates/s + ~50-100K queries/s (matching, nearby cars, surge counts)', 'Shard by city / cell groups: 16-64 shards, hottest city sized separately'],
  ['Rider fan-out', '~400K trips with a watching rider ÷ 4 s', '~100K pushes/s through the realtime tier'],
])}
${c.callout('key', 'What saturates first?', 'Not bandwidth, not memory. In order: (1) <b>connection churn</b> — TLS handshakes during a reconnect storm cost 10-20× a normal message; (2) <b>hot geo shards</b> — a single city or airport cell gets disproportionate updates <em>and</em> queries; (3) <b>consumer lag</b> on the history path if partitions are under-provisioned. Lab 2 lets you find these yourself.')}

${c.lab('Ingestion pipeline throughput — find the bottleneck',
  'A fleet-level model: drivers → edge gateways (stateless, TLS) → Kafka partitions (keyed by driver_id, one consumer each) → geo-index shards (by city/cell). Each tier has a capacity; queues build when demand exceeds it, and the <b>freshness</b> the matcher sees = interval/2 + every queue wait. Scale drivers to 2M, under-provision a tier, then fire a <b>regional network blip</b> and watch the reconnect storm. Fix it with jittered backoff and "latest-only" flush.',
  `<div class="controls">
    <label>Online drivers <input type="range" id="lp-n" min="0" max="63" value="60"><span class="control-val" id="lp-n-v">1M</span></label>
    <label>Interval <input type="range" id="lp-int" min="1" max="15" value="4"><span class="control-val" id="lp-int-v">4 s</span></label>
    <label>Gateway nodes <input type="range" id="lp-gw" min="1" max="120" value="20"><span class="control-val" id="lp-gw-v">20</span></label>
    <label>Kafka partitions <select id="lp-part"><option>4</option><option>8</option><option>16</option><option selected>32</option><option>64</option><option>128</option><option>256</option><option>512</option></select></label>
    <label>Index shards <input type="range" id="lp-sh" min="1" max="64" value="12"><span class="control-val" id="lp-sh-v">12</span></label>
  </div>
  <div class="controls">
    <label><input type="checkbox" id="lp-skew" checked> Skew: one hot city holds 12% of drivers</label>
    <label><input type="checkbox" id="lp-split"> Split hot city across shards by H3 res-5 cells</label>
    <label><input type="checkbox" id="lp-jit"> Jittered exponential reconnect backoff</label>
    <label><input type="checkbox" id="lp-latest"> Reconnect flush: latest fix → live path only</label>
  </div>
  <div class="row" style="margin-bottom:8px">
    <button class="btn btn-sm btn-danger" id="lp-blip">📵 Regional network blip (30% drivers, 20 s)</button>
    <button class="btn btn-sm" id="lp-stadium">🏟️ Stadium let-out (hot cell, 60 s)</button>
    <button class="btn btn-sm btn-ghost" id="lp-reset">Reset</button>
  </div>
  ${c.stats([
    { label: 'fixes/s offered', value: '–', id: 'lp-s-rate' },
    { label: 'Kafka ingress', value: '–', id: 'lp-s-kafka' },
    { label: 'conns per gateway', value: '–', id: 'lp-s-conn' },
    { label: 'consumer lag (msgs)', value: '–', id: 'lp-s-lag' },
    { label: 'freshness, typical city', value: '–', id: 'lp-s-fresh' },
    { label: 'freshness, hot city', value: '–', id: 'lp-s-hot' },
    { label: 'drivers stale / disconnected', value: '–', id: 'lp-s-stale' },
  ])}
  <div class="li-bn" id="lp-bn">Bottleneck: –</div>
  <div class="li-split">
    <div><div class="small muted">Utilization per tier (100% = saturated)</div><canvas id="lp-bars"></canvas></div>
    <div><div class="small muted">Freshness seen by matcher (s) over time</div><canvas id="lp-chart"></canvas></div>
  </div>
  <div id="lp-log"></div>`)}
<p class="small muted">Model assumptions (estimates): gateway 50K msg/s and 150K connections per node, a full TLS handshake costs 15 message-units;
one consumer per partition at 15K msg/s; an index shard does 120K ops/s; queries ≈ 5% of drivers per second at 2 ops each.
Real numbers depend on hardware and code — the <em>relative</em> behaviour is the lesson.</p>

<h2>Fan-out to the rider watching the trip</h2>
<p>Once a driver is DISPATCHED or ON_TRIP, each accepted fix must reach one specific rider (sometimes more: shared rides,
"share my trip" contacts, the safety team). The location owner looks up <code>driver → active trip → subscribers</code>
(cached; changes only at dispatch/trip events) and publishes to the realtime push tier, which holds the rider's
connection (see <a href="#/realtime-communication">realtime communication</a>).</p>
${c.steps([
  { title: 'Publish only what changed meaningfully', html: 'Skip pushes when the car moved &lt; 5 m and ETA changed &lt; 10 s — parked at a red light for 60 s should not cost 15 pushes.' },
  { title: 'Coarsen before the match, precise after', html: 'The pre-match "nearby cars" map shows approximate, sampled supply (often recomputed per cell every 1-2 s and cached), not live per-driver positions. After match, the rider gets the precise location of <em>their</em> driver only.' },
  { title: 'Rider app interpolates', html: 'Animate along the route polyline from the previous to the new position over the expected interval; dead-reckon with speed + bearing for up to ~10 s when updates stop; snap to road; never animate backwards (if a fix is behind the displayed position along the route, hold).' },
  { title: 'Recompute pickup ETA', html: 'Each fix updates "driver arrives in N min" — cheaply via remaining-route ETA, not a fresh routing query every 4 s for every trip.' },
])}

<h2>Trip trails: storage, downsampling, retention, privacy</h2>
<p>Trails serve fare calculation (distance), receipts and the map on them, disputes ("driver took a long route"), safety
investigations, insurance, ETA/traffic model training, and map improvement (detecting new roads and turn restrictions).</p>
${c.table(['Tier', 'Data', 'Store (typical choice)', 'Retention (illustrative)'], [
  ['Hot', 'Last N minutes per driver, raw', 'In-memory / Redis', 'minutes'],
  ['Trip trail', 'Raw 1 Hz points grouped by trip_id, map-matched polyline', 'Cassandra-style wide rows: partition = trip_id, clustering = ts', 'Policy-driven (months-years for disputes/legal); encrypted'],
  ['Analytics', 'All points, partitioned by date/hour/city', 'HDFS / object store (Parquet), Hive/Presto/Spark', 'Policy-driven; aggregated/anonymised for long-term'],
  ['Derived', 'Segment speeds, pickup hotspots', 'Feature store / time-series', 'As needed for models'],
])}
${c.code(CODE.pyRdp, { lang: 'python', title: 'Trail downsampling — Ramer–Douglas–Peucker (Python)' })}
${c.details('Deep dive: Cassandra trail schema and the write pattern', `
<p>A wide row per trip: <code>PRIMARY KEY ((trip_id), ts)</code>. A 25-minute trip at 1 Hz is ~1,500 rows (~60-90 KB) —
well under the "keep partitions &lt; 100 MB" rule. Writes arrive from the stream job in micro-batches every few seconds;
use <code>UNLOGGED BATCH</code> only within a single partition. Time-window compaction (TWCS) fits the append-only,
age-out pattern. Do <b>not</b> partition by driver_id alone — a full-time driver accumulates millions of points and you
create unbounded partitions; if you need per-driver access, add <code>(driver_id, day)</code> buckets.</p>
<p>Points/day estimate: ~600K active drivers × 1 Hz × ~10 busy hours ≈ 20B raw points/day at 1 Hz worst case; storing
~40 B each compressed ~3× → ~250-300 GB/day before replication. That's why long-term storage keeps simplified polylines
and aggregates, and why raw retention is a <b>policy</b> decision with legal input, not an engineering default.</p>`)}
${c.callout('danger', 'Privacy is a design constraint, not a footnote', '<ul><li>Riders never see drivers\' precise locations before a match; drivers see the pickup point, not the rider\'s live location (except where explicitly shared).</li><li>Location access inside the company is purpose-limited, role-based and audited — a well-known public incident (the "God View" controversy, 2014) is why.</li><li>Retention schedules and anonymisation (e.g. truncating trip start/end near homes, aggregating to hexagons) are applied in the history pipeline.</li><li>Background location is OS-gated (Android/iOS permissions) and collected only while online.</li></ul>')}

<h2>Edge cases: tunnels, canyons, dead zones, ghosts</h2>
${c.table(['Situation', 'What the raw data does', 'Mitigation'], [
  ['Tunnel / underground garage', 'No fixes for 30 s-several minutes; then a jump', 'Client dead-reckons (speed, bearing, route polyline); server marks "no fix" ≠ "offline" via connection heartbeat; matcher discounts uncertain drivers.'],
  ['Urban canyon (Manhattan, Hong Kong)', 'Multipath: fixes on the parallel street, 20-100 m errors with optimistic accuracy', 'Kalman χ² gating, HMM map matching (route-consistency kills parallel-street jumps), use Doppler speed/bearing.'],
  ['Cellular dead zone (GPS fine)', 'Fixes buffered on device, delivered in a burst on reconnect', 'Batch with seq; live path takes only the newest; trail takes all. Bounded device buffer (e.g. 30 min).'],
  ['Wi-Fi ↔ LTE handover', 'Connection reset, duplicate/resent batch', 'QUIC connection migration or fast reconnect; seq dedupe.'],
  ['App killed / phone dies', 'Silence', 'TTL eviction on server clock (30 s hide, 5 min remove); never wait for "offline".'],
  ['Phone clock set wrong', 'Fix timestamps in the future/past', 'Server time for freshness; per-device skew estimate from sent_ts vs recv_ts.'],
  ['Double-decker overpass', 'Same lat/lng, two roads', 'HMM transition probabilities + heading; altitude helps rarely.'],
  ['Airport/stadium crowding', 'Thousands of drivers in a handful of cells', 'Ingestion is fine (per-driver hashing); the geo shard is hot → split cells, read replicas, queue-based dispatch.'],
])}

<h2>Failure scenarios: what breaks and how to fix it</h2>
${c.scenario({
  title: 'Drivers appear frozen during a cellular network blip, then teleport',
  severity: 'high',
  context: 'A carrier has a 20-second regional outage at 6 pm. 30% of drivers in a metro lose connectivity; GNSS keeps working.',
  symptoms: [
    'Riders watching approaching cars see them stop for 20 s, then jump hundreds of metres.',
    'Matcher offers trips to drivers whose last fix is 20 s old → pickup ETAs off by 2-3 minutes.',
    'Gateway CPU spikes to 100% at the moment the network returns; p99 ingestion latency goes from 80 ms to 6 s.',
    'Kafka consumer lag jumps; downstream traffic speeds show a weird dip.',
  ],
  rootCause: 'Devices buffer fixes while offline and, on reconnect, (a) all reconnect at the same instant (synchronized retry), paying full TLS handshakes, and (b) replay the whole buffer through the live path, so the index replays 5 positions per driver and the rider app animates through stale history.',
  impact: 'Bad matches and ETAs for minutes after a 20-second blip; a self-inflicted overload that can cascade (metastable failure) if handshakes time out and retry.',
  solutions: [
    { name: 'Jittered reconnect', how: 'Exponential backoff with <b>full jitter</b> (sleep = random(0, min(cap, base·2^n))), TLS session resumption / 0-RTT to make reconnects cheap, and server-side connection admission control (shed with a Retry-After hint).',
      code: { lang: 'go', title: 'client reconnect loop', code: `
func reconnectDelay(attempt int) time.Duration {
	base, maxD := 500*time.Millisecond, 30*time.Second
	d := base << uint(min(attempt, 6)) // 0.5s,1s,2s,...32s
	if d > maxD {
		d = maxD
	}
	return time.Duration(rand.Int63n(int64(d))) // FULL jitter: uniform [0, d)
}` },
      pros: ['Turns a spike into a ramp', 'Cheap, client-side'], cons: ['Some drivers reconnect seconds later than necessary', 'Needs a client release — old app versions still stampede'], when: 'Always. It is table stakes for any fleet of mobile clients.' },
    { name: 'Split live vs trail on flush', how: 'On reconnect send the newest fix flagged <code>live=true</code> and the buffered fixes as a compressed trail batch flagged <code>live=false</code> that bypasses the geo index and goes straight to the history topic.',
      pros: ['Index applies 1 write per driver, not 5', 'Rider sees one clean jump, then smooth motion'], cons: ['Two code paths to maintain'], when: 'Any time the device buffers more than one interval of fixes.' },
    { name: 'Matcher freshness awareness', how: 'Expose fix age to the matcher; inflate ETA uncertainty with age, exclude drivers older than ~15-30 s, extrapolate younger ones by speed/bearing.',
      pros: ['Bad matches stop even if ingestion is impaired'], cons: ['Slightly fewer candidates during incidents'], when: 'Always — freshness is a first-class input to dispatch.' },
  ],
  takeaway: 'Mobile fleets reconnect as a herd. Design for the reconnect storm (jitter, cheap handshakes, admission control) and keep buffered history off the live path.',
})}
${c.scenario({
  title: 'Out-of-order updates move the driver backward',
  severity: 'medium',
  context: 'After a client release, rider complaints: "the car keeps jumping back and forth". The new build retries location batches on a separate HTTP connection.',
  symptoms: ['Rider map shows the car moving backward 30-80 m, then forward again.', 'Pickup ETA oscillates.', 'Traffic speed estimates for some segments drop (backward motion looks like slow traffic).'],
  rootCause: 'The server applied "last arrival wins". Retried batches traveled on a different connection and arrived after newer ones, overwriting the latest position with an older one.',
  impact: 'Low severity per event, but erodes trust in the app and corrupts derived traffic data.',
  solutions: [
    { name: '(epoch, seq) compare-and-set', how: 'Store <code>(epoch, seq)</code> with the live state; accept a fix only if strictly newer. Old fixes go to history only.', pros: ['Exact, cheap (2 integers)', 'Independent of clocks'], cons: ['Needs per-driver single owner or atomic CAS'], when: 'Default for all live state.' },
    { name: 'Device timestamp ordering', how: 'Compare fix_ts instead of seq.', pros: ['No client protocol change'], cons: ['Clock jumps (NTP sync, manual change) reorder incorrectly', 'Equal timestamps ambiguous'], when: 'Only as a fallback for old clients without seq.' },
    { name: 'Client-side monotonic display', how: 'Rider app never animates backward along the route; it holds position until the newer fix overtakes.', pros: ['Hides residual glitches'], cons: ['Masks server bugs — still fix the server'], when: 'Always, as defence in depth.' },
  ],
  takeaway: 'Latest-wins state needs a version, and the version must come from a counter the producer controls — not arrival order, not wall clocks.',
})}
${c.scenario({
  title: 'Ghost drivers: app killed, never sent offline',
  severity: 'high',
  context: 'iOS kills the driver app in the background under memory pressure; Android battery optimizers do the same. Riders see 8 cars nearby, request, and wait 90 s for "no drivers available".',
  symptoms: ['Supply counts higher than reality → surge too low.', 'Offers time out at a high rate in specific areas (offer timeout ≠ decline).', 'Drivers say "I wasn\'t even online".'],
  rootCause: 'Online status was driven by explicit go-online/go-offline events; a killed app never sends go-offline, so the last position lives forever in the index.',
  impact: 'Wasted offers (each costs ~15 s of rider wait), wrong surge, wrong ETAs; matcher thrashes on phantom supply.',
  solutions: [
    { name: 'Server-clock TTL', how: 'Hide from matching after ~30 s without a fix (≈ 7 missed reports), remove after ~5 min. The sweeper runs per shard every second.', code: { lang: 'go', title: 'sweeper', code: CODE.goEvict }, pros: ['Self-healing, no client cooperation'], cons: ['Up to 30 s of ghost window; tune per report interval'], when: 'Always.' },
    { name: 'Connection heartbeat', how: 'Separate transport heartbeat (ping every 10-20 s). Socket closed + no heartbeat → hide immediately; heartbeat alive but no GPS fix → "no fix" (tunnel/garage), keep but discount.', pros: ['Distinguishes dead app from no-fix'], cons: ['More state at gateway'], when: 'Persistent-connection transports.' },
    { name: 'Offer-timeout feedback', how: 'Two consecutive offer timeouts → mark driver unavailable until next explicit interaction.', pros: ['Catches zombie apps that still send GPS'], cons: ['Can penalise drivers with bad connectivity'], when: 'Complement to TTL.' },
  ],
  takeaway: 'Presence is inferred from recent evidence, never from the absence of a goodbye.',
})}
${c.scenario({
  title: 'Location spoofing / GPS fraud',
  severity: 'critical',
  context: 'A ring of drivers uses mock-location apps to (a) appear inside the airport geofence to join the FIFO queue while waiting at home, and (b) inflate trip distance with fake detours.',
  symptoms: ['Airport queue length doesn\'t match physical lot occupancy.', 'Trips whose trail distance is 30% longer than the routed distance, clustered by driver.', 'Fixes with suspiciously constant accuracy (e.g. exactly 3.0 m) and no altitude noise.'],
  rootCause: 'Ingestion trusted the device as the sole source of truth for position.',
  impact: 'Direct financial loss (fares, incentives), unfair to honest drivers in the queue, rider overcharges and trust damage.',
  solutions: [
    { name: 'Synchronous physics + flags', how: 'Reject impossible speeds/accelerations; record Android mock-provider flags; rate-limit geofence entry events.', pros: ['Cheap, immediate'], cons: ['Sophisticated spoofers produce plausible trajectories'], when: 'Hot path, always.' },
    { name: 'Asynchronous cross-checks', how: 'Stream jobs compare with the rider phone\'s location at pickup/drop-off, cell-tower/Wi-Fi hints, routed vs driven distance, device attestation (Play Integrity / App Attest), and fleet patterns.', pros: ['High precision with multiple signals', 'No latency on 250K/s honest fixes'], cons: ['Detection is delayed minutes-hours'], when: 'Fraud decisions, queue eligibility, fare adjustments.' },
    { name: 'Graduated enforcement', how: 'Drop fix → exclude from airport queue → fare correction to routed distance → account review. Keep evidence in the raw trail.', pros: ['Limits false-positive harm'], cons: ['Ops workflow needed'], when: 'Always pair detection with proportional action.' },
  ],
  takeaway: 'Never block the hot path on fraud ML; gate gross violations inline and catch the clever cases asynchronously with independent signals.',
})}
${c.scenario({
  title: 'Ingestion hotspot at a stadium after an event',
  severity: 'high',
  context: '60,000 people leave a stadium at 22:40. 3,000 drivers converge on 4 res-9 hexagons; 25,000 riders open the app at once.',
  symptoms: ['Gateways and location owners are fine (load is spread by driver_id hash).', 'The geo-index shard owning that city/cell is at 100% CPU; nearby-car queries time out.', 'Matcher latency p99 goes from 300 ms to 4 s for the whole city on that shard.'],
  rootCause: 'The geo index is partitioned by geography, so geographic concentration of both writes (driver moves inside hot cells) and reads (nearby-cars, matching candidate scans) lands on one shard.',
  impact: 'A city-wide matching slowdown caused by one venue — classic noisy neighbour inside a shard.',
  solutions: [
    { name: 'Split hot cells', how: 'Assign cells (not whole cities) to shards; detect hot cells by ops/s and move or split them to child resolution (res 9 → res 10) on a dedicated shard.', pros: ['Isolates the hotspot'], cons: ['Queries touching the hotspot fan out to more shards'], when: 'Recurring venues: stadiums, airports, concert halls.' },
    { name: 'Cache nearby-cars per cell', how: 'Riders in the same cell get the same approximate supply view recomputed every 1-2 s, instead of 25K individual index scans.', pros: ['Read load becomes O(cells), not O(riders)'], cons: ['Slightly stale map'], when: 'Any read-heavy crowd scenario.' },
    { name: 'Queue-based dispatch for venues', how: 'Designated pickup zones + FIFO queue like airports: matching becomes "next in queue", not a geo scan.', pros: ['Predictable load and fair'], cons: ['Product/ops design per venue'], when: 'Known recurring events.' },
  ],
  takeaway: 'Sharding by driver protects ingestion; sharding by geography exposes the index to geographic hotspots — plan for cell-level splitting and read caching.',
})}

<h2>Staff-level hard questions</h2>
${c.details('Q1. Why not just keep live location in Redis with GEOADD and call it done?', `
<p>You can, and many companies do, up to a point. <code>GEOADD</code> is a sorted-set insert (O(log N)), a single Redis shard
does ~100K+ simple ops/s, so ~10 shards (by city) handle 250K updates/s. Limits you hit at Uber scale:</p>
<ul><li>You still need per-driver ordering (seq CAS) — that's a Lua script per update, and the driver hash and geo set
must share a slot (hash tags) which forces city-level co-location.</li>
<li>Geo sets don't expire members; TTL eviction becomes a separate sweeper over sorted sets.</li>
<li>Matching wants richer filters (state, vehicle type, version, ETA hints) inside the scan; doing that client-side
inflates network transfer.</li>
<li>Hot cities are single-threaded hot shards.</li></ul>
<p>Staff answer: start with Redis, measure, and move to a purpose-built in-memory service sharded by cell when filters,
eviction and hotspot control dominate. Name the migration triggers.</p>`)}
${c.details('Q2. Can you guarantee the matcher never sees a location older than X seconds?', `
<p>No — the phone may be in a tunnel. What you can guarantee is that <b>age is always known</b> (server receive time on
every entry), that entries older than the TTL are invisible, and that the matcher uses age explicitly: extrapolate by
speed/bearing for ages under ~10 s, widen ETA uncertainty, deprioritise beyond that. Then measure: a histogram of
"fix age at time of match" per city is an SLO (e.g. p99 &lt; 8 s).</p>`)}
${c.details('Q3. Do you need exactly-once processing for locations?', `
<p>Not for live state: it's latest-wins and idempotent under (epoch, seq). Not for history either if writes are
idempotent upserts keyed by <code>(trip_id, ts)</code> or <code>(driver, epoch, seq)</code>. At-least-once delivery +
idempotent sinks is cheaper and more robust than Kafka transactions here. Exactly-once matters downstream where you
<em>aggregate money</em> (fare distance) — and even there, computing distance from a deduplicated trail is idempotent.</p>`)}
${c.details('Q4. How many Kafka partitions, and what happens when you need more?', `
<p>Size for consumer parallelism, not broker throughput: if a consumer handles ~15K msg/s and peak is 600K points/s you
need ≥ 40; choose a power of two with ~4× headroom (256). Adding partitions later remaps <code>hash(key) % P</code>,
so per-driver ordering breaks during the transition. Options: create a new topic with more partitions and dual-write,
switch consumers at a clean cut; or make consumers robust to reordering (they already are, thanks to seq CAS). That last
point is the staff insight — the seq check makes the repartition safe.</p>`)}
${c.details('Q5. Design for 10× (10M concurrent drivers/couriers). What breaks first?', `
<ul><li><b>Connections</b>: 10M sockets → 100+ gateway nodes per region set; L4 load balancers' connection tables;
reconnect storms 10× larger — admission control becomes mandatory.</li>
<li><b>Hot geo shards</b>: dense cities don't get 10× bigger in area, they get denser → cell-level splitting, res-10 cells downtown.</li>
<li><b>History cost</b>: 1 Hz trails become petabytes/year → device-side simplification, shorter raw retention.</li>
<li><b>Adaptive reporting</b> pays off most here: dropping cruising drivers from 5 s to 8 s cuts 30% of load.</li>
<li>Not breaking: bandwidth and index memory (still a few GB).</li></ul>`)}
${c.details('Q6. Multi-region: where does a driver\'s location live, and what happens in a regional failover?', `
<p>A city is homed in one region (the one running its matching). Drivers connect to the nearest edge, which forwards to
the city's home region. Live location is <b>not</b> synchronously replicated across regions — on failover, drivers'
connections move to the surviving region and the index rebuilds itself from the next report (~4-8 s). That's the beauty of
soft state: RPO for live location is irrelevant, RTO ≈ one report interval + reconnect time. Trip state, on the other
hand, must be replicated — see <a href="#/multi-region-failover">multi-region failover</a>. The trap: the rebuilt index
is briefly <em>sparse</em>, so suppress surge recomputation and supply-based alerts for ~30 s after failover.</p>`)}
${c.details('Q7. How do you test this pipeline before a big event (New Year\'s Eve)?', `
<ul><li>Replay recorded production traces (anonymised) at 2-3× speed against a staging stack.</li>
<li>Synthetic driver simulators that follow the road graph with realistic noise, tunnels, dead zones and reconnect behaviour.</li>
<li>Game days: kill a location-owner node, a gateway AZ, a Kafka broker; drop 30% of connections and watch the storm.</li>
<li>Load-test the hottest shard specifically (NYE: Times Square cells), not just the average.</li></ul>`)}
${c.details('Q8. Should smoothing/map matching happen on the device or the server?', `
<p>Both, for different consumers. On-device Kalman makes the driver's own navigation smooth and can compress the trail
(send fewer, better points). Server-side keeps the canonical logic consistent across app versions and OS vendors and has
the full map. Raw fixes must still reach the history path, because device-side filters differ by version and are
unrecoverable if they're wrong. Rule: <b>derive, don't destroy</b>.</p>`)}

${c.quiz([
  { q: '1M online drivers report every 4 s. What is the live-path update rate, and what usually saturates first?', options: ['250K/s; network bandwidth', '250K/s; connection/handshake churn and hot geo shards', '4M/s; Kafka disk', '1M/s; index memory'], answer: 1, explain: '1M/4 = 250K/s. At ~150 B per message bandwidth is ~40 MB/s and index memory is a few hundred MB; reconnect storms and geographically hot shards are the real limits.' },
  { q: 'Which field should decide whether an incoming fix is newer than the stored one?', options: ['Server receive time', 'Device GNSS timestamp', '(session_epoch, seq) assigned by the device', 'Kafka offset'], answer: 2, explain: 'Arrival order and clocks are unreliable. A per-session monotonic counter plus an epoch that bumps on restart gives a total order per driver.' },
  { q: 'What clock should the 30-second "hide stale driver" TTL use?', options: ['Device clock', 'Server receive time', 'GPS time from the satellite', 'Kafka log append time of the matcher'], answer: 1, explain: 'Device clocks can be wrong by minutes. Freshness must be measured on the server that makes decisions.' },
  { q: 'A speed filter compares each fix to the last accepted fix. A 200 m multipath spike gets accepted. What happens next?', options: ['Nothing, the next fix overrides it', 'All subsequent correct fixes look like teleports and are rejected — the driver freezes', 'The Kalman filter automatically fixes it', 'Kafka rejects the message'], answer: 1, explain: 'The "anchor" bug. Cap consecutive rejections or compare against a filter prediction instead of the raw last point.' },
  { q: 'Why shard ingestion by driver_id but the geo index by cell?', options: ['Because Kafka requires it', 'driver_id gives one writer & per-driver ordering; geo cells make "who is near P" a local query', 'To save memory', 'Cells change too often to be a key'], answer: 1, explain: 'Two access patterns, two keys. The location owner hands off to the index with a move(old cell → new cell).' },
  { q: 'The product team wants 1 s updates so the rider map looks smooth. Best response?', options: ['Do it — 4× the fleet traffic is fine', 'Interpolate and dead-reckon on the rider client; keep ~4 s reporting', 'Switch to UDP', 'Send updates only when the driver turns'], answer: 1, explain: 'Smoothness is a rendering problem. Client interpolation along the route hides the interval for ~0 server cost.' },
  { q: 'After a 20 s outage, 300K drivers reconnect. Which combination prevents a metastable overload?', options: ['Bigger Kafka cluster', 'Full-jitter exponential backoff + TLS resumption + flush only the latest fix to the live path', 'Shorter TTL', 'Synchronous replication of live location'], answer: 1, explain: 'Spread the herd in time, make each reconnect cheaper, and avoid replaying buffered history through the index.' },
  { q: 'Where should raw (unsmoothed) fixes be kept?', options: ['Nowhere — store only the smoothed path', 'In the history path (Kafka → trails/lake), smoothing applied as a derived view', 'Only on the device', 'Only in the live index'], answer: 1, explain: 'Derive, don\'t destroy: traffic, ETA training, fraud and disputes need the original data.' },
])}
${c.takeaways([
  'Live location is <b>soft, latest-wins state</b> that heals every report interval; history is a separate durable product. Never put a disk-backed DB on the live path.',
  'Size it: 1M drivers / 4 s = <b>250K fixes/s</b>, ~40 B payloads; bandwidth and memory are easy — connection churn and hot geo shards are hard.',
  'Order with <b>(session_epoch, seq)</b>; measure freshness with the <b>server clock</b>; device time only for ordering and speed checks within a session.',
  'Filter in layers: gateway sanity → physics gate (with anchor-bug protection) → Kalman with χ² gating → map matching (HMM for trails).',
  'Two partition keys: <b>driver_id</b> for ownership, <b>geo cell</b> for queries; the handoff is an add-before-remove move with versions and TTL cleanup.',
  'Presence = recent evidence: 30 s hide, 5 min remove, connection heartbeat to tell "dead app" from "no GPS fix".',
  'Design for the herd: jittered reconnects, cheap handshakes, live-vs-trail split on flush, cell splitting and per-cell read caching for stadiums and airports.',
  'Make the client do the cheap things: adaptive intervals, batching to save radio wakeups, interpolation and dead reckoning for smooth maps.',
])}
`;
      gpsLab(root, ctx);
      pipelineLab(root, ctx);
    },
  });

  /* ------------------------------------------------------------------ */
  /* LIVE LAB 1 — GPS ingestion visualizer                               */
  /* ------------------------------------------------------------------ */
  function gpsLab(root, ctx) {
    const $ = (s) => root.querySelector(s);
    const cv = $('#li-canvas');
    const log = sim.logger($('#li-log'), { max: 120 });
    const W = 1200, H = 600, B = 100;
    const DIRS = [[1, 0], [0, 1], [-1, 0], [0, -1]];
    const SPEED = 2; // sim seconds per real second
    let rnd = sim.rng(7);
    const gauss = () => {
      let u = 0;
      while (!u) u = rnd();
      return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rnd());
    };
    const P = {};
    const setStat = (id, v, tone) => {
      const el = $('#' + id);
      if (!el) return;
      el.querySelector('.stat-value').textContent = v;
      el.className = 'stat' + (tone ? ' stat-' + tone : '');
    };
    function readParams() {
      P.noise = +$('#li-noise').value;
      P.interval = +$('#li-int').value;
      P.loss = +$('#li-loss').value / 100;
      P.ooo = +$('#li-ooo').value / 100;
      P.spike = +$('#li-spike').value / 100;
      P.seq = $('#li-seq').checked;
      P.speed = $('#li-speed').checked;
      P.kal = $('#li-kal').checked;
      P.mm = $('#li-mm').checked;
      P.interp = $('#li-dr').checked;
      P.flush = $('#li-flush').value;
      $('#li-noise-v').textContent = P.noise + ' m';
      $('#li-int-v').textContent = P.interval + ' s';
      $('#li-loss-v').textContent = Math.round(P.loss * 100) + '%';
      $('#li-ooo-v').textContent = Math.round(P.ooo * 100) + '%';
      $('#li-spike-v').textContent = Math.round(P.spike * 100) + '%';
    }

    // 1-D constant-velocity Kalman (one per axis)
    function KF1() {
      return { p: null, v: 0, P11: 0, P12: 0, P22: 0 };
    }
    function kfStep(k, z, r, dt, q) {
      if (k.p === null) {
        k.p = z; k.v = 0; k.P11 = r; k.P12 = 0; k.P22 = 100;
        return;
      }
      // predict
      k.p += k.v * dt;
      const d2 = dt * dt;
      const P11 = k.P11 + 2 * dt * k.P12 + d2 * k.P22 + (q * d2 * d2) / 4;
      const P12 = k.P12 + dt * k.P22 + (q * d2 * dt) / 2;
      const P22 = k.P22 + q * d2;
      // update
      const S = P11 + r;
      const K1 = P11 / S, K2 = P12 / S;
      const y = z - k.p;
      k.p += K1 * y;
      k.v += K2 * y;
      k.P11 = (1 - K1) * P11;
      k.P12 = (1 - K1) * P12;
      k.P22 = P22 - K2 * P12;
    }
    function snap(x, y, vx, vy) {
      const sx = Math.max(0, Math.min(W, Math.round(x / B) * B));
      const sy = Math.max(0, Math.min(H, Math.round(y / B) * B));
      const dV = Math.abs(x - sx), dH = Math.abs(y - sy);
      let horiz = dH < dV;
      if (Math.hypot(vx, vy) > 2) {
        const movingH = Math.abs(vx) > Math.abs(vy);
        if (movingH && dH < 35) horiz = true;
        else if (!movingH && dV < 35) horiz = false;
      }
      return horiz ? { x: Math.max(0, Math.min(W, x)), y: sy } : { x: sx, y: Math.max(0, Math.min(H, y)) };
    }
    const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);

    let S;
    function reset() {
      rnd = sim.rng(7);
      S = {
        t: 0,
        drv: { x: 300, y: 300, dir: 0, v: 10, vt: 10, nextV: 3 },
        truth: [],
        nextTruth: 0,
        nextSample: 0.5,
        seq: 0,
        inflight: [],
        devBuf: [],
        netDownUntil: -1,
        netDown: false,
        gpsDownUntil: -1,
        srv: { lastSeq: -1, maxSeq: -1, lastAcc: null, streak: 0, kx: KF1(), ky: KF1(), lastT: null, out: null },
        samples: [],
        paths: { raw: [], kal: [], mm: [] },
        errs: { raw: [], kal: [], mm: [] },
        cnt: { rx: 0, acc: 0, stale: 0, tele: 0, lost: 0, back: 0 },
        pushes: [],
        rider: null,
        riderErr: 0,
      };
      log.clear();
      log.log('Driver online. Phone samples GNSS, reports every ' + P.interval + ' s.', 'info');
    }

    function truthAt(t) {
      const tr = S.truth;
      for (let i = tr.length - 1; i > 0; i--) {
        if (tr[i - 1].t <= t) {
          const a = tr[i - 1], b = tr[i];
          const f = b.t > a.t ? Math.max(0, Math.min(1, (t - a.t) / (b.t - a.t))) : 0;
          return { x: a.x + (b.x - a.x) * f, y: a.y + (b.y - a.y) * f };
        }
      }
      return tr.length ? tr[0] : { x: S.drv.x, y: S.drv.y };
    }

    function moveDriver(dt) {
      const d = S.drv;
      d.nextV -= dt;
      if (d.nextV <= 0) {
        d.vt = 5 + rnd() * 10;
        if (rnd() < 0.12) d.vt = 0.5; // red light
        d.nextV = 3 + rnd() * 5;
      }
      d.v += (d.vt - d.v) * Math.min(1, dt * 0.8);
      const [dx, dy] = DIRS[d.dir];
      const horiz = dx !== 0;
      const c0 = horiz ? d.x : d.y;
      const step = d.v * dt;
      const c1 = c0 + (horiz ? dx : dy) * step;
      const pos = (horiz ? dx : dy) > 0;
      const k0 = pos ? Math.floor(c0 / B) : Math.ceil(c0 / B);
      const k1 = pos ? Math.floor(c1 / B) : Math.ceil(c1 / B);
      if (k0 !== k1) {
        const at = k1 * B;
        if (horiz) d.x = at; else d.y = at;
        // choose next direction at intersection
        const opts = [];
        for (let nd = 0; nd < 4; nd++) {
          if (nd === (d.dir + 2) % 4) continue;
          const nx = d.x + DIRS[nd][0] * B, ny = d.y + DIRS[nd][1] * B;
          if (nx < 0 || nx > W || ny < 0 || ny > H) continue;
          const wgt = nd === d.dir ? 2.2 : 1;
          for (let i = 0; i < wgt * 10; i++) opts.push(nd);
        }
        if (!opts.length) opts.push((d.dir + 2) % 4);
        d.dir = opts[Math.floor(rnd() * opts.length)];
      } else if (horiz) d.x = c1;
      else d.y = c1;
    }

    function send(s, now) {
      if (rnd() < P.loss) {
        s.status = 'lost';
        S.cnt.lost++;
        return;
      }
      let at = now + 0.08 + rnd() * 0.17;
      if (rnd() < P.ooo) at += P.interval * (0.8 + rnd() * 1.4);
      S.inflight.push({ s, at });
    }

    function takeSample() {
      const t = S.t;
      if (t < S.gpsDownUntil) return;
      const tr = { x: S.drv.x, y: S.drv.y };
      let nx = gauss() * P.noise, ny = gauss() * P.noise;
      let spike = false;
      if (rnd() < P.spike) {
        const a = rnd() * Math.PI * 2, m = 120 + rnd() * 130;
        nx += Math.cos(a) * m;
        ny += Math.sin(a) * m;
        spike = true;
      }
      const s = { seq: ++S.seq, t, x: tr.x + nx, y: tr.y + ny, acc: Math.max(3, P.noise), spike, status: 'pending' };
      S.samples.push(s);
      if (S.netDown) S.devBuf.push(s);
      else send(s, t);
    }

    function processFix(s) {
      const srv = S.srv;
      S.cnt.rx++;
      if (P.seq && s.seq <= srv.lastSeq) {
        s.status = 'stale';
        S.cnt.stale++;
        if (S.cnt.stale % 5 === 1) log.log(`seq ${s.seq} ≤ stored ${srv.lastSeq} → dropped from live path (kept for trail)`, 'dim');
        return;
      }
      if (P.speed && srv.lastAcc) {
        const dt = Math.max(0.5, Math.abs(s.t - srv.lastAcc.t));
        // subtract both accuracy radii: two honest noisy fixes can be far apart without the car moving
        const v = Math.max(0, Math.hypot(s.x - srv.lastAcc.x, s.y - srv.lastAcc.y) - 2 * s.acc) / dt;
        if (v > 40 && srv.streak < 2) {
          srv.streak++;
          s.status = 'tele';
          S.cnt.tele++;
          log.log(`seq ${s.seq}: implied speed ${v.toFixed(0)} m/s (${(v * 3.6).toFixed(0)} km/h) → rejected as teleport`, 'warn');
          return;
        }
        if (v > 40) log.log(`seq ${s.seq}: 3rd consecutive "teleport" → accept (protects against a bad anchor fix)`, 'miss');
      }
      srv.streak = 0;
      if (s.seq < srv.maxSeq) {
        S.cnt.back++;
        log.log(`seq ${s.seq} arrived after seq ${srv.maxSeq} and was APPLIED → car jumps backward`, 'err');
      }
      s.status = 'ok';
      S.cnt.acc++;
      srv.lastSeq = s.seq;
      srv.maxSeq = Math.max(srv.maxSeq, s.seq);
      srv.lastAcc = { x: s.x, y: s.y, t: s.t };
      const dt = srv.lastT === null ? 0 : Math.max(0, s.t - srv.lastT);
      srv.lastT = s.t;
      kfStep(srv.kx, s.x, s.acc * s.acc, dt, 2);
      kfStep(srv.ky, s.y, s.acc * s.acc, dt, 2);
      const raw = { x: s.x, y: s.y };
      const kal = { x: srv.kx.p, y: srv.ky.p };
      const vx = srv.kx.v, vy = srv.ky.v;
      const base = P.kal ? kal : raw;
      const mm = snap(base.x, base.y, vx, vy);
      const tr = truthAt(s.t);
      const push = (arr, v) => { arr.push(v); if (arr.length > 40) arr.shift(); };
      push(S.errs.raw, dist(raw, tr));
      push(S.errs.kal, dist(kal, tr));
      push(S.errs.mm, dist(mm, tr));
      S.paths.raw.push({ t: s.t, ...raw });
      S.paths.kal.push({ t: s.t, ...kal });
      S.paths.mm.push({ t: s.t, ...mm });
      const served = P.mm ? mm : base;
      srv.out = { x: served.x, y: served.y, vx, vy, t: s.t };
      S.pushes.push({ at: S.t + 0.15, ...srv.out });
    }

    function riderUpdate(now) {
      while (S.pushes.length && S.pushes[0].at <= now) {
        const u = S.pushes.shift();
        const r = S.rider;
        if (!r) {
          S.rider = { x: u.x, y: u.y, fx: u.x, fy: u.y, tx: u.x, ty: u.y, t0: now, t1: now, vx: u.vx, vy: u.vy, last: now };
          continue;
        }
        r.fx = r.x; r.fy = r.y; r.tx = u.x; r.ty = u.y;
        r.t0 = now; r.t1 = now + Math.min(P.interval, 5) * 0.9;
        r.vx = u.vx; r.vy = u.vy; r.last = now;
        if (!P.interp) { r.x = u.x; r.y = u.y; }
      }
      const r = S.rider;
      if (!r || !P.interp) return;
      if (now <= r.t1) {
        const f = (now - r.t0) / Math.max(0.01, r.t1 - r.t0);
        r.x = r.fx + (r.tx - r.fx) * f;
        r.y = r.fy + (r.ty - r.fy) * f;
      } else if (now - r.t1 < 10) {
        // dead reckoning along last velocity, snapped to road
        const ddt = Math.min(0.1, now - (r.drT || now));
        const sp = Math.hypot(r.vx, r.vy);
        if (sp > 1) {
          const nx = r.x + r.vx * ddt, ny = r.y + r.vy * ddt;
          const sn = snap(nx, ny, r.vx, r.vy);
          r.x = sn.x; r.y = sn.y;
        }
      }
      r.drT = now;
    }

    function step(dt) {
      readParams();
      S.t += dt;
      moveDriver(dt);
      if (S.t >= S.nextTruth) {
        S.truth.push({ t: S.t, x: S.drv.x, y: S.drv.y });
        S.nextTruth = S.t + 0.1;
      }
      if (S.t >= S.nextSample) {
        takeSample();
        S.nextSample = S.t + P.interval;
      }
      if (S.netDown && S.t >= S.netDownUntil) {
        S.netDown = false;
        const buf = S.devBuf;
        S.devBuf = [];
        if (P.flush === 'latest' && buf.length) {
          const latest = buf[buf.length - 1];
          buf.slice(0, -1).forEach((b) => (b.status = 'trail'));
          S.inflight.push({ s: latest, at: S.t + 0.1 });
          log.log(`Reconnected: sent latest fix to live path, ${buf.length - 1} buffered fixes → trail only`, 'ok');
        } else {
          buf.forEach((b, i) => S.inflight.push({ s: b, at: S.t + 0.1 + i * 0.05 }));
          log.log(`Reconnected: replaying ${buf.length} buffered fixes through the live path (rider sees a fast-forward/teleport)`, 'miss');
        }
      }
      S.inflight.sort((a, b) => a.at - b.at);
      while (S.inflight.length && S.inflight[0].at <= S.t) processFix(S.inflight.shift().s);
      riderUpdate(S.t);
      if (S.rider) {
        const e = Math.hypot(S.rider.x - S.drv.x, S.rider.y - S.drv.y);
        S.riderErr = S.riderErr * 0.97 + e * 0.03;
      }
      const cut = S.t - 60;
      S.truth = S.truth.filter((p) => p.t > cut - 5);
      S.samples = S.samples.filter((p) => p.t > cut);
      ['raw', 'kal', 'mm'].forEach((k) => (S.paths[k] = S.paths[k].filter((p) => p.t > cut)));
    }

    function draw() {
      const p = sim.prepCanvas(cv);
      if (!p) return;
      const { ctx: g, w, h } = p;
      const sc = Math.min(w / W, h / H) * 0.94;
      const ox = (w - W * sc) / 2, oy = (h - H * sc) / 2;
      const X = (x) => ox + x * sc, Y = (y) => oy + y * sc;
      g.fillStyle = '#0c1424';
      for (let x = 0; x < W; x += B) for (let y = 0; y < H; y += B) g.fillRect(X(x) + 6, Y(y) + 6, B * sc - 12, B * sc - 12);
      g.strokeStyle = '#1f2a40';
      g.lineWidth = Math.max(3, 9 * sc);
      for (let x = 0; x <= W; x += B) { g.beginPath(); g.moveTo(X(x), Y(0)); g.lineTo(X(x), Y(H)); g.stroke(); }
      for (let y = 0; y <= H; y += B) { g.beginPath(); g.moveTo(X(0), Y(y)); g.lineTo(X(W), Y(y)); g.stroke(); }
      const line = (pts, col, lw, alpha) => {
        if (pts.length < 2) return;
        g.globalAlpha = alpha;
        g.strokeStyle = col;
        g.lineWidth = lw;
        g.beginPath();
        pts.forEach((q, i) => (i ? g.lineTo(X(q.x), Y(q.y)) : g.moveTo(X(q.x), Y(q.y))));
        g.stroke();
        g.globalAlpha = 1;
      };
      line(S.truth, '#22c55e', 3, 0.7);
      line(S.paths.raw, '#f97316', 1, 0.45);
      line(S.paths.kal, '#3b82f6', P.kal && !P.mm ? 3 : 1.5, P.kal ? 0.95 : 0.4);
      line(S.paths.mm, '#a78bfa', P.mm ? 3 : 1.5, P.mm ? 0.95 : 0.4);
      S.samples.forEach((s) => {
        const x = X(s.x), y = Y(s.y);
        if (s.status === 'ok') { g.fillStyle = '#f97316'; g.beginPath(); g.arc(x, y, 3, 0, 7); g.fill(); }
        else if (s.status === 'tele') {
          g.strokeStyle = '#ef4444'; g.lineWidth = 2;
          g.beginPath(); g.moveTo(x - 5, y - 5); g.lineTo(x + 5, y + 5); g.moveTo(x + 5, y - 5); g.lineTo(x - 5, y + 5); g.stroke();
        } else if (s.status === 'stale' || s.status === 'trail') {
          g.strokeStyle = '#64748b'; g.lineWidth = 1.5; g.beginPath(); g.arc(x, y, 4, 0, 7); g.stroke();
        } else if (s.status === 'pending') {
          g.strokeStyle = '#eab308'; g.lineWidth = 1; g.beginPath(); g.arc(x, y, 5, 0, 7); g.stroke();
        }
      });
      g.fillStyle = '#22c55e';
      g.beginPath(); g.arc(X(S.drv.x), Y(S.drv.y), 6, 0, 7); g.fill();
      if (S.rider) {
        g.fillStyle = '#ffffff'; g.strokeStyle = '#0b1020'; g.lineWidth = 2;
        g.beginPath(); g.arc(X(S.rider.x), Y(S.rider.y), 7, 0, 7); g.fill(); g.stroke();
        g.fillStyle = '#0b1020'; g.font = 'bold 9px sans-serif'; g.fillText('R', X(S.rider.x) - 3, Y(S.rider.y) + 3);
      }
      g.font = 'bold 13px ui-monospace, monospace';
      if (S.netDown) { g.fillStyle = '#ef4444'; g.fillText(`📵 NETWORK DOWN — device buffering ${S.devBuf.length} fixes`, 12, 20); }
      if (S.t < S.gpsDownUntil) { g.fillStyle = '#eab308'; g.fillText('🚇 TUNNEL — no GNSS fix; rider app dead-reckons', 12, 38); }
      g.fillStyle = '#64748b'; g.font = '11px ui-monospace, monospace';
      g.fillText(`t=${S.t.toFixed(0)}s  in-flight=${S.inflight.length}`, w - 150, h - 8);
    }

    function stats() {
      const avg = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : NaN);
      const r = avg(S.errs.raw), k = avg(S.errs.kal), m = avg(S.errs.mm);
      const f = (v) => (isNaN(v) ? '–' : v.toFixed(1));
      setStat('li-s-raw', f(r));
      setStat('li-s-kal', f(k), k < r ? 'good' : 'warn');
      setStat('li-s-mm', f(m), m < k ? 'good' : 'warn');
      setStat('li-s-rider', f(S.riderErr), S.riderErr > 40 ? 'bad' : S.riderErr > 20 ? 'warn' : 'good');
      setStat('li-s-acc', S.cnt.acc + ' / ' + S.cnt.rx);
      setStat('li-s-stale', String(S.cnt.stale));
      setStat('li-s-tele', String(S.cnt.tele));
      setStat('li-s-lost', String(S.cnt.lost));
      setStat('li-s-back', String(S.cnt.back), S.cnt.back ? 'bad' : 'good');
      const ups = 1e6 / P.interval;
      const wire = 150; // bytes per batch on the wire incl. framing (estimate)
      setStat('li-s-fleet', sim.fmt(ups) + '/s', ups > 400e3 ? 'bad' : ups > 200e3 ? 'warn' : 'good');
      setStat('li-s-bw', (ups * wire * 8 / 1e6).toFixed(0) + ' Mbit/s');
      setStat('li-s-drv', sim.fmtBytes((36000 / P.interval) * wire));
      $('#li-status').textContent = `seq=${S.seq}  last accepted=${S.srv.lastSeq}`;
    }

    root.querySelectorAll('#li-noise,#li-int,#li-loss,#li-ooo,#li-spike,#li-seq,#li-speed,#li-kal,#li-mm,#li-dr,#li-flush').forEach((el) =>
      el.addEventListener('input', () => { readParams(); stats(); })
    );
    $('#li-blip').addEventListener('click', () => {
      S.netDown = true;
      S.netDownUntil = S.t + 12;
      log.log('📵 Cellular blip: GNSS still works, the device buffers fixes for 12 s', 'err');
    });
    $('#li-tunnel').addEventListener('click', () => {
      S.gpsDownUntil = S.t + 10;
      log.log('🚇 Tunnel: no GNSS fixes for 10 s. Connection still alive (heartbeats) → driver is "no-fix", not offline', 'warn');
    });
    $('#li-reset').addEventListener('click', () => { readParams(); reset(); });

    readParams();
    reset();
    let last = null;
    ctx.raf((ts) => {
      if (last === null) last = ts;
      const dt = Math.min(0.1, (ts - last) / 1000);
      last = ts;
      if (dt > 0) step(dt * SPEED);
      draw();
    });
    ctx.interval(stats, 300);
  }

  /* ------------------------------------------------------------------ */
  /* LIVE LAB 2 — ingestion pipeline throughput                          */
  /* ------------------------------------------------------------------ */
  function pipelineLab(root, ctx) {
    const $ = (s) => root.querySelector(s);
    const log = sim.logger($('#lp-log'), { max: 100 });
    const DT = 0.25; // sim seconds per tick (tick = 100 ms real)
    const GW_MSG = 50000, GW_CONN = 150000, HS_COST = 15;
    const CONS = 15000, IDX = 120000;
    const HOT = 0.12;
    const P = {};
    const setStat = (id, v, tone) => {
      const el = $('#' + id);
      if (!el) return;
      el.querySelector('.stat-value').textContent = v;
      el.className = 'stat' + (tone ? ' stat-' + tone : '');
    };
    function read() {
      P.n = Math.round(Math.pow(10, +$('#lp-n').value / 10));
      P.interval = +$('#lp-int').value;
      P.gw = +$('#lp-gw').value;
      P.part = +$('#lp-part').value;
      P.sh = +$('#lp-sh').value;
      P.skew = $('#lp-skew').checked;
      P.split = $('#lp-split').checked;
      P.jit = $('#lp-jit').checked;
      P.latest = $('#lp-latest').checked;
      $('#lp-n-v').textContent = sim.fmt(P.n);
      $('#lp-int-v').textContent = P.interval + ' s';
      $('#lp-gw-v').textContent = P.gw;
      $('#lp-sh-v').textContent = P.sh;
    }
    let S;
    function reset() {
      read();
      S = {
        t: 0, slot: 0, conn: P.n, lastN: P.n, disc: 0, blipEnd: -1, blipK: 0,
        sched: new Map(), pendingFlush: 0, pendingRe: 0,
        gwQ: 0, consQ: 0, idxQ: 0, hotQ: 0, stadiumUntil: -1,
        hist: { fresh: [], hot: [] }, util: [0, 0, 0, 0], lastBn: '', failsLogged: 0,
      };
      log.clear();
      log.log('Pipeline steady state. Fire a blip or under-provision a tier.', 'info');
    }
    function schedule(slot, count) {
      if (count <= 0) return;
      S.sched.set(slot, (S.sched.get(slot) || 0) + count);
    }
    function spread(count, fromSlot, slots) {
      const per = count / slots;
      for (let i = 0; i < slots; i++) schedule(fromSlot + i, per);
    }
    function tick() {
      read();
      // fleet size changes connect/disconnect smoothly
      if (P.n !== S.lastN) {
        const delta = P.n - S.lastN;
        S.conn = Math.max(0, S.conn + delta);
        S.lastN = P.n;
      }
      S.t += DT;
      S.slot++;
      // blip end -> schedule reconnects
      if (S.blipEnd > 0 && S.t >= S.blipEnd) {
        S.blipEnd = -1;
        const k = S.disc;
        S.disc = 0;
        S.pendingRe += k;
        if (P.jit) spread(k, S.slot + 1, 120);
        else spread(k, S.slot + 1, 4);
        log.log(`Network back: ${sim.fmt(k)} drivers reconnecting ${P.jit ? 'with full-jitter backoff over ~30 s' : 'IMMEDIATELY (synchronized herd)'}`, P.jit ? 'ok' : 'err');
      }
      const msgs = S.conn / P.interval; // steady fixes/s from connected drivers
      const attempts = S.sched.get(S.slot) || 0;
      S.sched.delete(S.slot);
      // flush of buffered fixes from drivers that reconnected last tick
      const k = Math.max(1, S.blipK);
      const flushBatches = S.pendingFlush / DT;
      const flushGwUnits = P.latest ? flushBatches : flushBatches * (1 + 0.2 * k);
      const flushPoints = P.latest ? flushBatches : flushBatches * k;
      S.pendingFlush = 0;
      // gateway
      const gwCap = P.gw * GW_MSG;
      const hsDemand = (attempts / DT) * HS_COST;
      const gwDemand = msgs + flushGwUnits + hsDemand;
      let capForHs = Math.max(0, gwCap - msgs - flushGwUnits);
      // goodput collapse: timed-out handshakes still burn CPU (half-done TLS, retries, accept queue churn)
      const overload = Math.max(0, hsDemand / Math.max(1, capForHs) - 1);
      capForHs = capForHs / (1 + 0.35 * overload);
      const hsOk = Math.min(attempts, (capForHs / HS_COST) * DT);
      const hsFail = attempts - hsOk;
      if (hsOk > 0) {
        S.conn += hsOk;
        S.pendingRe -= hsOk;
        S.pendingFlush += hsOk;
      }
      if (hsFail > 1) {
        if (P.jit) spread(hsFail, S.slot + 4, 60);
        else schedule(S.slot + 4, hsFail); // everyone retries after exactly 1 s
        if (S.failsLogged++ % 8 === 0) log.log(`${sim.fmt(hsFail / DT)}/s TLS handshakes failing → clients retry ${P.jit ? '(jittered)' : 'in lock-step 1 s later'}`, 'warn');
      }
      const gwUsedHs = hsOk / DT * HS_COST;
      const gwIn = msgs + flushGwUnits;
      S.gwQ = Math.max(0, S.gwQ + (gwIn - Math.max(0, gwCap - gwUsedHs)) * DT);
      S.gwQ = Math.min(S.gwQ, gwCap * 3); // bounded queue: beyond 3 s we shed (latest-wins anyway)
      const gwWait = S.gwQ / Math.max(1, gwCap);
      const ptsIn = msgs + flushPoints;
      // Kafka consumers (keyed by driver_id -> uniform)
      const consCap = P.part * CONS;
      S.consQ = Math.max(0, S.consQ + (ptsIn - consCap) * DT);
      const consWait = S.consQ / consCap;
      const ptsOut = Math.min(ptsIn + S.consQ / DT, consCap);
      // geo index
      const queries = 0.05 * P.n;
      const load = ptsOut + 2 * queries;
      const hotShare = P.skew ? (P.split ? HOT / Math.min(P.sh, 8) : HOT) + (1 - HOT) / P.sh : 1 / P.sh;
      const typShare = P.skew ? (1 - HOT) / P.sh : 1 / P.sh;
      let hotLoad = load * Math.min(1, hotShare);
      if (S.t < S.stadiumUntil) {
        const f = P.n / 1e6;
        const extra = (25000 * 2 + 30000) * Math.max(0.05, f) / (P.split ? Math.min(P.sh, 4) : 1);
        hotLoad += extra;
      }
      const typLoad = load * typShare;
      S.idxQ = Math.max(0, S.idxQ + (typLoad - IDX) * DT);
      S.hotQ = Math.max(0, S.hotQ + (hotLoad - IDX) * DT);
      const idxWait = S.idxQ / IDX, hotWait = S.hotQ / IDX;
      // freshness = sampling age + network + queues
      const base = P.interval / 2 + 0.15 + 0.01;
      const fresh = base + gwWait + consWait + idxWait;
      const freshHot = base + gwWait + consWait + hotWait;
      S.hist.fresh.push(fresh);
      S.hist.hot.push(freshHot);
      if (S.hist.fresh.length > 240) { S.hist.fresh.shift(); S.hist.hot.shift(); }
      const sm = (i, v) => (S.util[i] = S.util[i] * 0.7 + v * 0.3);
      sm(0, gwDemand / gwCap);
      sm(1, ptsIn / consCap);
      sm(2, typLoad / IDX);
      sm(3, hotLoad / IDX);
      // stats
      const staleN = S.disc + S.pendingRe + (fresh > 15 ? S.conn : 0);
      setStat('lp-s-rate', sim.fmt(ptsIn) + '/s', ptsIn > msgs * 1.5 ? 'warn' : null);
      setStat('lp-s-kafka', (ptsIn * 120 / 1e6).toFixed(1) + ' MB/s');
      const cpn = (S.conn + S.pendingRe) / P.gw;
      setStat('lp-s-conn', sim.fmt(cpn), cpn > GW_CONN ? 'bad' : cpn > GW_CONN * 0.7 ? 'warn' : 'good');
      setStat('lp-s-lag', sim.fmt(S.consQ), S.consQ > consCap ? 'bad' : S.consQ > 0 ? 'warn' : 'good');
      const ft = (v) => (v > 99 ? '>99 s' : v.toFixed(1) + ' s');
      setStat('lp-s-fresh', ft(fresh), fresh > 10 ? 'bad' : fresh > 4 ? 'warn' : 'good');
      setStat('lp-s-hot', ft(freshHot), freshHot > 10 ? 'bad' : freshHot > 4 ? 'warn' : 'good');
      setStat('lp-s-stale', sim.pct(Math.min(1, staleN / Math.max(1, P.n))), staleN / P.n > 0.05 ? 'bad' : 'good');
      // bottleneck
      const names = ['Edge gateways (CPU/TLS)', 'Kafka consumers (partitions)', 'Geo index (typical shard)', 'Geo index (HOT shard)'];
      let bi = 0;
      S.util.forEach((u, i) => { if (u > S.util[bi]) bi = i; });
      let bn = S.util[bi] >= 1 ? `<b>${names[bi]}</b> saturated at ${sim.pct(S.util[bi], 0)} — queues grow and freshness degrades every second.` :
        `Highest: ${names[bi]} at ${sim.pct(S.util[bi], 0)}. ${S.util[bi] > 0.75 ? '<b>Little headroom</b> for a reconnect storm.' : 'Healthy headroom.'}`;
      if (cpn > GW_CONN) bn += ` <b>Connection limit</b>: ${sim.fmt(cpn)} conns/node > ${sim.fmt(GW_CONN)} — add gateway nodes.`;
      $('#lp-bn').innerHTML = 'Bottleneck: ' + bn;
      const key = names[bi] + (S.util[bi] >= 1);
      if (key !== S.lastBn) {
        S.lastBn = key;
        if (S.util[bi] >= 1) log.log(`${names[bi]} saturated (${sim.pct(S.util[bi], 0)})`, 'err');
      }
      sim.barChart($('#lp-bars'), {
        labels: ['gateway', 'consumers', 'index avg', 'index hot'],
        values: S.util.map((u) => Math.min(2, u) * 100),
        colors: S.util.map((u) => (u >= 1 ? '#ef4444' : u > 0.75 ? '#eab308' : '#22c55e')),
        yMax: 200,
        fmt: (v) => v.toFixed(0) + '%',
      });
      sim.lineChart($('#lp-chart'), {
        series: [
          { name: 'typical city', color: '#3b82f6', data: S.hist.fresh.map((v) => Math.min(v, 60)) },
          { name: 'hot city', color: '#f97316', data: S.hist.hot.map((v) => Math.min(v, 60)) },
        ],
        fmtY: (v) => v.toFixed(0) + 's',
      });
    }
    $('#lp-blip').addEventListener('click', () => {
      if (S.blipEnd > 0) return;
      const k = Math.round(S.conn * 0.3);
      S.conn -= k;
      S.disc += k;
      S.blipEnd = S.t + 20;
      read();
      S.blipK = Math.ceil(20 / P.interval);
      log.log(`📵 Regional blip: ${sim.fmt(k)} drivers lose connectivity for 20 s; each buffers ~${S.blipK} fixes`, 'err');
    });
    $('#lp-stadium').addEventListener('click', () => {
      S.stadiumUntil = S.t + 60;
      log.log('🏟️ Stadium let-out: thousands of drivers converge on 4 hexes, ~25K riders query nearby cars in the hot shard', 'warn');
    });
    $('#lp-reset').addEventListener('click', reset);
    reset();
    ctx.interval(tick, 100);
  }
})();
