/* Module 12 — Real-Time Communication: Millions of Live Connections */
(function () {
  const { c, sim } = CA;

  /* ------------------------------------------------------------------ */
  /* Part 1 — framing, requirements, interview conversation              */
  /* ------------------------------------------------------------------ */
  function partIntro() {
    return `
<style>
  .m-realtime-communication .rt-nodes { display:grid; grid-template-columns:repeat(auto-fill,minmax(120px,1fr)); gap:8px; margin:10px 0; }
  .m-realtime-communication .rt-node { border:2px solid var(--border); border-radius:10px; padding:6px 8px; background:var(--bg2); font-size:0.78em; font-family:var(--mono); }
  .m-realtime-communication .rt-node.up { border-color:#22c55e; }
  .m-realtime-communication .rt-node.draining { border-color:#eab308; }
  .m-realtime-communication .rt-node.down { border-color:#ef4444; opacity:.6; }
  .m-realtime-communication .rt-node.booting { border-color:#3b82f6; }
  .m-realtime-communication .rt-bar { height:6px; border-radius:4px; background:#1b2640; overflow:hidden; margin:3px 0; }
  .m-realtime-communication .rt-bar > div { height:100%; transition:width .15s; }
  .m-realtime-communication .rt-legend span { margin-right:14px; font-size:.82em; }
  .m-realtime-communication .rt-sw { display:inline-block; width:10px; height:10px; border-radius:2px; margin-right:4px; vertical-align:middle; }
  .m-realtime-communication .pc-table td, .m-realtime-communication .pc-table th { font-family:var(--mono); font-size:.85em; }
</style>

<h2>Why real-time is a core subsystem, not a feature</h2>
<p>Every important moment in an Uber trip is a <b>server-initiated</b> event: a driver gets an offer they must accept within ~15 s,
the rider watches the car icon crawl toward them, the trip flips to <i>Arrived</i>, a chat message lands, the fare is finalized.
HTTP request/response is client-initiated, so the platform needs a <b>downstream channel</b> that is fast (offer visible on the
driver's screen in &lt;1 s p95), cheap (millions of mostly-idle connections), battery-friendly, and that survives the reality of
mobile networks: NAT timeouts, tunnels, Wi-Fi↔LTE handovers, and the OS killing your app in the background.</p>

${c.stats([
  { label: 'Concurrent app connections (peak, est.)', value: '5M' },
  { label: 'Offer delivery target (p95)', value: '< 1 s' },
  { label: 'Location frames → riders (est.)', value: '~300K/s' },
  { label: 'Memory per idle TLS conn (est.)', value: '10–40 KB' },
  { label: 'Conns per tuned gateway node', value: '100K–500K' },
])}

<h3>Requirements we commit to</h3>
${c.table(
  ['Requirement', 'Target', 'Why this number'],
  [
    ['Offer push → driver screen', 'p50 &lt; 300 ms, p95 &lt; 1 s, p99 &lt; 2 s', 'Offer TTL is ~10–15 s; every second spent in transit is a second the driver cannot decide. Late offers expire and re-dispatch costs ~+5–10 s of rider wait.'],
    ['Driver location → rider map', '1 update per 2–4 s, &lt; 2 s staleness', 'The rider is watching. Stale icons cause “is my driver even moving?” cancellations.'],
    ['Trip state changes', 'At-least-once, ordered per trip, &lt; 1 s', 'Missing <i>DRIVER_ARRIVED</i> → rider misses the car → no-show fee disputes.'],
    ['Chat', 'At-least-once, ordered per conversation, &lt; 2 s', 'Pickup coordination (“I’m at door 3”).'],
    ['Availability', '99.99% of delivery attempts succeed or fall back', 'Fallback = mobile push (APNs/FCM) + client polling on reconnect.'],
    ['Scale', '5M concurrent conns, ~500K msgs/s peak (assumption)', 'See capacity math below; design for 2× headroom + one region failing over.'],
  ]
)}

${c.callout('key', 'The mental model', `Treat the real-time layer as <b>three separate problems</b>: (1) <b>hold</b> millions of connections cheaply
(the gateway), (2) <b>find</b> the connection for a user (the registry/router), and (3) <b>guarantee</b> delivery semantics
(sequence numbers, acks, resend, fallback). Junior designs merge all three into “use WebSockets”. Staff designs separate them
because they fail differently and scale differently.`)}

<h2>The interview conversation</h2>
${c.dialogue([
  { who: 'i', text: 'Drivers need to get ride offers in under a second. How do you get the offer to the phone?' },
  { who: 'bad', text: 'We open a WebSocket from each driver app to our server, and when dispatch picks a driver we send the offer over the socket. WebSockets are real-time so latency is solved.' },
  { who: 'note', text: 'This names a protocol but answers none of the hard parts: which server holds the socket, how dispatch finds it, what happens if the socket is half-dead, what happens on deploy, and how we know the driver actually saw it.' },
  { who: 'c', text: `I'd split it into three tiers. <b>Edge gateways</b> terminate TLS and hold long-lived streams — I'd pick a bidirectional stream (WebSocket or gRPC over HTTP/2, ideally QUIC on mobile). A <b>connection registry</b> maps <code>userId → (gatewayNode, connEpoch)</code> with a short TTL refreshed by heartbeats. A <b>push/delivery service</b> owns semantics: it assigns a per-user sequence number, writes the message to a short-lived resend buffer, routes it to the gateway that owns the connection, and waits for an app-level ack. If there's no ack within ~2 s it retries; if the user has no live connection it falls back to APNs/FCM with a high-priority push that tells the app to reconnect and pull.` },
  { who: 'good', text: 'Separates hold / find / guarantee; introduces app-level acks (TCP ACK ≠ user received); has an explicit fallback path.' },
  { who: 'i', text: 'Why do you need an app-level ack? TCP already guarantees delivery.' },
  { who: 'c', text: `TCP guarantees bytes reached the peer's kernel buffer <i>if the connection is alive</i>. On mobile, a connection can be <b>half-open</b>: the phone went into a tunnel, the carrier NAT dropped the mapping, and the server's <code>write()</code> still succeeds because it only copies into the local send buffer. Without an app-level ack the server believes the offer was delivered while it sits in a dead socket buffer for minutes until TCP retransmission gives up (Linux default <code>tcp_retries2=15</code> ≈ 15+ minutes). With ack + 2 s timeout we detect it in 2 s, mark the connection suspect, and re-route or fall back.` },
  { who: 'i', text: 'OK. How many gateway nodes do you need?' },
  { who: 'c', text: `Assume 5M concurrent connections at peak (≈1M online drivers streaming location plus ≈4M riders with the app foregrounded — an estimate). A tuned Go or Netty/Java gateway can hold 200–500K mostly-idle TLS connections per node; memory is the binding constraint: at ~30 KB/conn (kernel socket buffers + TLS state + app session), 500K conns ≈ 15 GB. CPU is driven by heartbeats and handshakes, not idle sockets. I'd run nodes at ~150K conns each to keep reconnect headroom: 5M / 150K ≈ 34 nodes per region, ~40 with N+20%. The real sizing question is: <b>if one node dies, can the rest absorb its 150K reconnects without melting the auth service?</b>` },
  { who: 'i', text: 'Go on — what melts?' },
  { who: 'c', text: `Every reconnect is a TCP+TLS handshake (~0.3–1 ms CPU for ECDHE) plus token validation. If 150K clients reconnect within the same second, and the auth/session service handles ~50K validations/s, we have 3× overload; clients time out at 5 s and retry, which <i>adds</i> load — a metastable failure. Mitigations: <b>full-jitter exponential backoff</b> in the client, <b>TLS session resumption</b> and short-lived signed connection tokens validated locally at the gateway (no auth RPC on the hot path), <b>connection draining</b> on deploys (GOAWAY + spread reconnect hints over 60 s), and admission control at the gateway that rejects with a <code>retry-after</code> rather than queuing.` },
  { who: 'good', text: 'Quantifies the blast radius (150K reconnects vs 50K/s auth), names the metastable feedback loop and gives layered fixes. This is what “staff” sounds like.' },
  { who: 'i', text: 'Pushback: why not just use APNs/FCM for offers? Apple and Google already hold the connection.' },
  { who: 'c', text: `Because their latency and delivery are best-effort with no SLA: typical delivery is sub-second, but we routinely see multi-second to minutes delays under device power-saving (Android Doze, iOS low power), throttling of high-frequency pushes, collapsing of messages, and silent drops. An offer with a 15 s TTL can't depend on that. Push is the <b>wake-up fallback</b>: “you have something, reconnect”. The payload is fetched over our own channel so we keep ordering, acks and encryption under our control.` },
  { who: 'i', text: 'Last one: the rider is watching the driver move. How do location updates flow, and do you ack every one?' },
  { who: 'c', text: `No. Location is <b>latest-value-wins</b> state, not an event log. The driver app sends a GPS fix every ~4 s to the location service; the trip's subscription (rider ↔ driver, created at assignment) causes the push service to forward a compact frame (~60–100 bytes) to the rider's gateway. If the rider's send queue is backed up we <b>coalesce</b>: drop older location frames and keep the newest. No acks, no resend — the next frame supersedes it. Offers and trip-state changes, by contrast, are acked, sequenced and resent. Different message classes get different semantics and different priorities on the same connection.` },
  { who: 'good', text: 'Message-class-specific semantics (coalescing vs acked) is the detail interviewers listen for.' },
], 'Staff interview: “Design the real-time channel to drivers and riders”')}
`;
  }

  /* ------------------------------------------------------------------ */
  /* Part 2 — message taxonomy, protocols, Uber's push platform          */
  /* ------------------------------------------------------------------ */
  function partProtocols() {
    return `
<h2>Message taxonomy: not all messages are equal</h2>
<p>Before choosing a protocol, classify what flows downstream. The class decides the delivery semantics, priority, TTL and
whether you may coalesce. One connection carries all classes, but they get separate logical queues.</p>
${c.table(
  ['Class', 'Example', 'Priority', 'Semantics', 'TTL', 'Coalesce?', 'Typical size'],
  [
    ['Dispatch offer', 'New trip offer to driver', '<b>P0</b>', 'At-least-once, acked, dedupe by offerId', '10–15 s', 'Never', '0.5–2 KB'],
    ['Trip state', 'DRIVER_ARRIVED, TRIP_STARTED', 'P1', 'At-least-once, ordered per trip (seq)', 'Minutes', 'No (but client can jump to latest snapshot)', '0.3–1 KB'],
    ['Chat', 'Rider ↔ driver message', 'P1', 'At-least-once, ordered per conversation', 'Hours (stored)', 'No', '0.2–1 KB'],
    ['Location stream', 'Driver lat/lng/heading for rider map', 'P2', 'Best-effort, latest-wins', '~5 s', '<b>Yes</b>', '60–120 B'],
    ['Ambient', 'Surge heatmap tiles, ETA refresh, promos', 'P3', 'Best-effort', '30–60 s', 'Yes', '0.5–5 KB'],
  ]
)}
${c.callout('tip', 'Rule of thumb', 'If losing a message changes <i>what a human does</i> (accept an offer, walk to the car) → ack + resend + fallback. If the next message makes the previous irrelevant (location, heatmap) → coalesce and never resend.')}

<h2>Protocol options, honestly compared</h2>
<p>All of these work at small scale. The differences show up in <b>tail latency</b>, <b>server requests/s</b>, <b>battery</b>,
and <b>what happens on a flaky network</b>.</p>
${c.table(
  ['Option', 'Latency (server event → app)', 'Server load per 1M clients', 'Battery / data', 'Failure behavior', 'Verdict for Uber'],
  [
    ['Short polling (every P s)', 'P/2 avg + RTT (5 s poll ⇒ ~2.6 s avg)', '1M/P req/s (5 s ⇒ 200K req/s, mostly empty)', 'Bad: radio wakes every P s, ~1 KB headers per poll', 'Simple, stateless, self-healing', 'Only as a degraded fallback / for low-value data'],
    ['Long polling', '~RTT/2, but a gap of 1 RTT after every message', '1 req per message + 1 per hold timeout (~30 s)', 'Medium', 'Each message costs a full HTTP request; proxies may cut held requests', 'Legacy fallback'],
    ['Server-Sent Events (SSE)', '~RTT/2', 'Held connections; frames are cheap', 'Good', 'Auto-reconnect with <code>Last-Event-ID</code>; one-way — acks need a separate POST', 'Viable: Uber\'s first-gen push platform was SSE-based'],
    ['WebSocket', '~RTT/2', 'Held connections, 2–14 B frame overhead', 'Good', 'Bidirectional; you build seq/ack/resume yourself', 'Viable; common choice'],
    ['MQTT (over TCP/WS)', '~RTT/2', 'Held connections; broker-centric', 'Very good (tiny headers, QoS 0/1/2)', 'QoS1 gives at-least-once; brokers become the scaling bottleneck', 'Used by several ride-hailing/messaging apps; viable'],
    ['gRPC bidi stream (HTTP/2)', '~RTT/2', 'Held connections, multiplexed streams', 'Good; protobuf compact', 'HTTP/2 head-of-line blocking at TCP level on lossy links', 'Good, especially with QUIC'],
    ['HTTP/3 / QUIC', '~RTT/2, 0-RTT resumption', 'Held connections (UDP)', 'Good', '<b>Connection migration</b> across Wi-Fi↔LTE, no TCP HOL blocking', 'Best for mobile tails; some networks block UDP → need TCP fallback'],
    ['APNs / FCM push', 'Typically &lt;1 s, but no SLA: seconds–minutes tails', 'Outbound HTTP/2 to Apple/Google', 'Best (OS-managed shared connection)', 'Throttled, collapsed, delayed in Doze, can be dropped', 'Wake-up fallback only'],
  ]
)}

${c.lab(
  'Protocol showdown: polling vs long-poll vs SSE vs WebSocket vs mobile push',
  'Same stream of driver offers (TTL 15 s) and location updates (every 4 s) delivered through five mechanisms. Tune polling interval, RTT and network flakiness, then press <b>Run</b>. The timeline animates every delivery (line from server event to arrival; red ✕ = missed/expired/coalesced; grey bands = network outages). The table extrapolates server load to 1M clients.',
  `<div class="controls">
    <label>Poll interval <input type="range" id="pc-poll" min="1" max="30" step="1" value="5"><span class="control-val" id="pc-poll-v">5 s</span></label>
    <label>RTT <input type="range" id="pc-rtt" min="40" max="1200" step="20" value="180"><span class="control-val" id="pc-rtt-v">180 ms</span></label>
    <label>Outages / 10 min <input type="range" id="pc-flaky" min="0" max="12" step="1" value="3"><span class="control-val" id="pc-flaky-v">3</span></label>
    <label>Offers / min <input type="range" id="pc-offers" min="0.5" max="6" step="0.5" value="2"><span class="control-val" id="pc-offers-v">2</span></label>
    <label>Stream <select id="pc-mode"><option value="both">offers + location every 4 s (on trip)</option><option value="offers">offers only (idle driver — battery matters)</option><option value="loc">location only (rider watching pickup)</option></select></label>
    <label><input type="checkbox" id="pc-bg"> Rider app backgrounded (OS suspends sockets)</label>
    <label><input type="checkbox" id="pc-resume" checked> Seq/ack resume after reconnect</label>
    <button class="btn btn-primary btn-sm" id="pc-run">▶ Run 10-min simulation</button>
  </div>
  <canvas id="pc-canvas" style="height:300px"></canvas>
  <div class="rt-legend small muted" style="margin-top:6px">
    <span><i class="rt-sw" style="background:#3b82f6"></i>location update</span>
    <span><i class="rt-sw" style="background:#f97316"></i>offer</span>
    <span><i class="rt-sw" style="background:#ef4444"></i>missed / expired / coalesced</span>
    <span><i class="rt-sw" style="background:#334155"></i>network outage</span>
    <span>window shows first 120 s; metrics cover full 10 min</span>
  </div>
  <div id="pc-table"></div>
  <canvas id="pc-bars" style="height:200px"></canvas>
  <p class="small muted">Model assumptions (estimates): HTTP request ≈ 700 B headers up + 300 B down; WebSocket frame overhead 6 B; SSE frame ~20 B; LTE radio “tail” stays in high-power state ~8 s after any traffic (battery proxy = % of time radio is hot); push latency log-normal with median ~0.8 s, 3% delayed 10–60 s, 2% dropped, collapsible messages throttled to 1 per 10 s.</p>`
)}

<h3>What the lab should teach you</h3>
<ul>
  <li><b>Polling</b> trades latency against load linearly: halving latency doubles requests/s. At 1 s polling for 1M clients you are serving <b>1M req/s of mostly empty responses</b>, and the radio never sleeps.</li>
  <li><b>Long polling</b> looks real-time until messages arrive in bursts: every message costs a full request and there is a 1-RTT blind gap after each delivery.</li>
  <li><b>SSE / WebSocket</b> are both ~RTT/2 latency. The difference is upstream: SSE is one-way, so app acks become extra POSTs.</li>
  <li><b>Push</b> survives app backgrounding (it is the only thing that does), but its tail makes it unusable as the primary offer channel and it collapses location updates.</li>
  <li><b>Outages</b> are where designs diverge: without seq/ack resume, everything sent during the outage to a persistent connection is simply lost.</li>
</ul>

<h2>How Uber actually evolved its push platform (public record)</h2>
<p>Uber has written publicly about this evolution; the details below are from their engineering blog posts, with numbers
labelled as approximate where we are not certain.</p>
${c.steps([
  { title: 'Polling era', html: 'Early apps polled backend APIs every few seconds for trip/driver state. Simple, but as the rider and driver base grew, polling accounted for a large share of API traffic, drained batteries and still delivered seconds of staleness.' },
  { title: 'RAMEN (Realtime Asynchronous MEssaging Network)', html: 'Uber built a dedicated push platform. Publicly described components: a service (<b>Fireball</b>) that decides <i>when</i> to push based on domain events, an API-gateway-side step that builds the payload, and the <b>RAMEN server</b> that holds long-lived connections and delivers messages. The first generation used <b>Server-Sent Events over HTTP/1.1</b>; messages carried sequence numbers and the client acknowledged what it had received so the server could resend unacked messages after reconnect. Uber reported RAMEN handling on the order of 1M+ concurrent connections and hundreds of thousands of messages per second at peak (treat exact figures as approximate).' },
  { title: 'Next-gen: gRPC bidirectional streaming (with QUIC)', html: 'Uber later described moving the push platform to <b>gRPC bidirectional streams</b>. Motivations they cited include: SSE is one-way, so acks needed separate requests; a single bidi stream carries messages <i>and</i> acks; protobuf payloads; and better behaviour on poor networks when paired with <b>QUIC/HTTP3</b>. Separately, Uber published results of adopting QUIC for app traffic, reporting meaningful tail-latency reductions (on the order of 10–30% for HTTPS traffic in tested markets).' },
]) }
${c.callout('warn', 'Interview hygiene', 'If you cite Uber internals in an interview, cite the <i>shape</i> (“they moved from SSE to gRPC bidi streams for acks and mobile performance”) rather than precise numbers you can’t defend. Interviewers care that you understand <i>why</i> they moved.')}
`;
  }


  /* ------------------------------------------------------------------ */
  /* Part 3 — gateway anatomy, kernel tuning, capacity, registry          */
  /* ------------------------------------------------------------------ */
  function partGateway() {
    return `
<h2>Architecture: hold, find, guarantee</h2>
${c.diagram(`
  Driver / Rider apps (iOS, Android)
     │  TLS 1.3 over TCP (WebSocket / gRPC-H2)  or  QUIC (HTTP/3)
     ▼
 ┌──────────────── L4 load balancer (ECMP / Maglev-style consistent hash, no TLS) ────────────────┐
 │                                                                                                 │
 ▼                        ▼                          ▼                              ▼
[gw-01] 150K conns     [gw-02] 150K conns  ...   [gw-34] 150K conns            (stateless except sockets)
   │  on connect: verify signed conn token locally → SET registry user→(gw, epoch) EX 90
   │  on heartbeat (every 25–30 s): refresh registry TTL, update presence
   ▼
┌──────────────────────── Connection registry (Redis Cluster / sharded KV) ────────────────────────┐
│  conn:{userId} → {gw:"gw-17", epoch: 912, connectedAt, platform, appVersion}   TTL 90 s          │
└───────────────────────────────────────────────────────────────────────────────────────────────────┘
   ▲ lookup                                                      
┌──────────────────────── Push / delivery service (stateless, partitioned by userId) ──────────────┐
│ 1. seq = INCR seq:{userId}         2. append to resend buffer (per user, last N / last 5 min)    │
│ 3. lookup registry → gw-17          4. RPC gw-17.Deliver(userId, epoch, seq, payload, prio)      │
│ 5. await app ACK(seq) ≤ 2 s          6. on timeout/no conn → retry / APNs-FCM wake-up fallback    │
└───────────────────────────────────────────────────────────────────────────────────────────────────┘
   ▲ domain events (Kafka): offer.created, trip.state_changed, chat.sent, location.updated
 Dispatch · Trip service · Chat · Location service
`, 'The three tiers: edge gateways hold sockets; a registry finds them; the delivery service owns semantics.')}

<h3>Why the gateway should be “dumb”</h3>
<ul>
  <li><b>Deployability</b>: gateways hold state you cannot migrate (kernel sockets). Every deploy disconnects clients. Keep logic out so you deploy them rarely (monthly), and deploy the delivery service (where logic lives) daily without touching connections.</li>
  <li><b>Blast radius</b>: a bug in business logic should not crash the process holding 150K sockets.</li>
  <li><b>Resource profile</b>: gateways are memory/FD bound; delivery service is CPU/latency bound. Different autoscaling signals.</li>
</ul>

<h2>One gateway node: the per-connection budget</h2>
<p>Idle connections are cheap in CPU but not free in memory. Here is where the bytes go for one TLS connection on Linux
(estimates; measure your own with <code>ss -tm</code> and heap profiles):</p>
${c.table(
  ['Component', 'Approx. memory', 'How to shrink'],
  [
    ['Kernel socket (struct sock, skb queues when idle)', '~2–4 KB idle; send/recv buffers grow up to tcp_wmem/tcp_rmem max under load', 'Lower <code>tcp_rmem/tcp_wmem</code> defaults for idle conns; autotuning only grows on demand'],
    ['TLS state (session keys, record buffers)', '~5–35 KB depending on library (Go crypto/tls buffers ~ 16 KB records)', 'Release read buffers when idle (Go: avoid per-conn bufio of 64 KB; Netty pooled direct buffers)'],
    ['Goroutine / thread stack', 'Go: 2–8 KB per goroutine (×2 if separate reader+writer); Java thread-per-conn: ~512 KB–1 MB ✗', 'Use epoll/netpoll event loop (Netty, gnet, or Go with 1 goroutine per conn max)'],
    ['App session (userId, seq, small queues)', '~1–4 KB', 'Bounded per-class queues; coalesce location frames'],
    ['<b>Total</b>', '<b>~10–40 KB</b>', '30 KB × 500K = ~15 GB RAM'],
  ]
)}

${c.code(`
# /etc/sysctl.d/90-gateway.conf — tuning for ~500K concurrent TCP/TLS connections
fs.file-max = 4000000                 # system-wide FD limit
fs.nr_open  = 2000000                 # per-process hard ceiling for RLIMIT_NOFILE
net.core.somaxconn = 65535            # accept queue cap (listen backlog) – reconnect storms fill this
net.ipv4.tcp_max_syn_backlog = 262144 # half-open SYN queue during storms
net.core.netdev_max_backlog = 250000
net.ipv4.ip_local_port_range = 1024 65535   # matters for outbound conns gw→backend, not inbound
net.ipv4.tcp_rmem = 4096 16384 4194304      # min default max – small default for idle conns
net.ipv4.tcp_wmem = 4096 16384 4194304
net.ipv4.tcp_mem  = 1572864 2097152 3145728 # pages; global TCP memory pressure thresholds
net.ipv4.tcp_keepalive_time = 60      # kernel keepalive (backup to app heartbeats)
net.ipv4.tcp_keepalive_intvl = 10
net.ipv4.tcp_keepalive_probes = 3
net.ipv4.tcp_fin_timeout = 15
net.ipv4.tcp_syncookies = 1           # survive SYN floods / storms

# systemd unit:  LimitNOFILE=1048576
# conntrack: disable on gateway hosts or size nf_conntrack_max ≥ 2× conns (conntrack table full = silent drops)
`, { lang: 'conf', title: 'Kernel + process limits for a connection gateway' })}

${c.callout('danger', 'The classic silent killer: conntrack', 'If iptables/conntrack is enabled, each connection consumes a conntrack entry. Default <code>nf_conntrack_max</code> is often 65K–262K. When full, the kernel <b>silently drops new SYNs</b> (“nf_conntrack: table full, dropping packet” in dmesg). Reconnect storms hit this first. Either disable conntrack for the gateway ports (<code>NOTRACK</code> rules) or size it explicitly.')}

<h3>Event loop, not thread-per-connection</h3>
<p>Go’s runtime multiplexes goroutines over <code>epoll</code> (netpoller), so one goroutine per connection is fine at
500K conns (~4 KB stack each ≈ 2 GB). Two goroutines per connection (reader + writer) doubles that; use a single reader goroutine
and a shared writer pool or per-conn buffered channel. In Java, use Netty (one event loop thread per core) — thread-per-connection
collapses well before 10K connections.</p>
${c.code(`
// Go gateway: one reader goroutine per connection + bounded priority send queues.
type Conn struct {
    userID   string
    epoch    uint64           // fencing token: increments on every reconnect
    ws       *websocket.Conn
    p0, p1   chan []byte      // offers, trip-state/chat  (bounded, never dropped)
    loc      atomic.Pointer[[]byte] // latest location frame only (coalesced)
    lastSeen atomic.Int64     // unix ms of last client frame (ack/heartbeat)
}

func (c *Conn) writer(ctx context.Context) {
    flush := time.NewTicker(50 * time.Millisecond)
    defer flush.Stop()
    for {
        select { // priority: drain P0 first, then P1, then the single latest location
        case m := <-c.p0:
            c.write(m)
            continue
        default:
        }
        select {
        case m := <-c.p0:
            c.write(m)
        case m := <-c.p1:
            c.write(m)
        case <-flush.C:
            if f := c.loc.Swap(nil); f != nil {
                c.write(*f) // older location frames were overwritten = coalesced
            }
        case <-ctx.Done():
            return
        }
    }
}

// Enqueue never blocks the router: a full P0 queue means the conn is unhealthy.
func (c *Conn) Enqueue(prio int, frame []byte) error {
    switch prio {
    case 0:
        select {
        case c.p0 <- frame:
            return nil
        default:
            return ErrSlowConsumer // caller marks conn suspect, retries via another path
        }
    case 1:
        select {
        case c.p1 <- frame:
            return nil
        default:
            return ErrSlowConsumer
        }
    default:
        c.loc.Store(&frame)
        return nil
    }
}
`, { lang: 'go', title: 'gateway/conn.go — priority lanes with location coalescing' })}

<h2>Capacity math: from 50K to 5M connections</h2>
${c.table(
  ['Scale', 'Concurrent conns', 'Nodes (at 150K/node target)', 'Heartbeats/s (30 s interval)', 'Reconnects/s steady (avg session 20 min)', 'What breaks first'],
  [
    ['City launch', '50K', '2 (for HA)', '1.7K', '~40', 'Nothing — a single node could do it; you run 2 for HA'],
    ['Country', '500K', '4–6', '17K', '~400', 'FD limits & conntrack defaults; first deploy-induced storm'],
    ['Global, 1 region', '5M', '34 + 20% = ~40', '167K', '~4.2K', 'Auth/session service during storms; registry write QPS; LB connection tracking'],
    ['Global, 3 regions active', '5M split + failover headroom', '~40 per region sized for 1.5× own load', '167K total', '~4.2K', 'Region failover moves 1.7M+ conns at once → must be throttled'],
  ]
)}
${c.code(`
# Back-of-envelope (assumptions are explicit; change them and redo the math)
conns              = 5_000_000
mem_per_conn_kb    = 30                       # measured-ish TLS+kernel+app
target_per_node    = 150_000                  # 1/3 of max to absorb neighbour failures + storms
nodes              = ceil(conns / target_per_node) = 34   → 40 with N+20%
ram_per_node_gb    = 150_000 * 30 KB = 4.5 GB  (+ headroom → 16 GB instances)
heartbeat_qps      = conns / 30 s = 166_667 /s total ≈ 4.2K/s per node   (cheap: ~2-5 µs each)
registry_writes    = heartbeat refresh every 30 s → 167K writes/s   ← optimise: refresh TTL every 3rd heartbeat → 55K/s
storm_one_node     = 150_000 reconnects; with full jitter over 30 s → 5K/s extra handshakes (fine)
storm_no_jitter    = 150_000 in ~1-2 s → 75-150K/s handshakes → auth overload, retries, collapse
`, { lang: 'text', title: 'capacity.txt' })}

<h2>Connection registry: finding the right socket</h2>
<p>Dispatch knows <code>driverId</code>; it does not know which of 40 gateways holds that driver’s socket. Options:</p>
${c.table(
  ['Approach', 'How', 'Pros', 'Cons'],
  [
    ['Central registry (Redis/KV)', 'On connect <code>SET conn:{u} gw,epoch EX 90</code>; delivery does GET then RPC', 'Any LB can place any client; simple', 'Extra hop; stale entries; 50–170K writes/s'],
    ['Deterministic placement (consistent hash userId → gw)', 'Client or LB routes by hash(userId); delivery computes the same hash', 'No registry lookups; no stale entries', 'Needs L7 routing at connect (token-based); rebalancing on node changes moves 1/N of users; hot-spot control harder'],
    ['Pub/sub fan-out', 'Every gateway subscribes to channels for its users (Redis pub/sub/NATS)', 'No lookup; easy multi-device fan-out', 'Subscription churn on reconnects; broker becomes the bottleneck at millions of subs'],
    ['Broadcast to all gateways', 'Send to every gw, the owner delivers', 'Trivial', 'O(nodes) cost per message ✗ beyond tiny scale'],
  ]
)}
${c.code(`
-- registry write on connect: only overwrite if our epoch is newer (prevents a slow,
-- old connection's late heartbeat from stealing the entry back)
-- KEYS[1] = conn:{userId}   ARGV = gw, epoch, ttl
local cur = redis.call('HGET', KEYS[1], 'epoch')
if cur and tonumber(cur) > tonumber(ARGV[2]) then
  return 0                                  -- a newer connection already registered
end
redis.call('HSET', KEYS[1], 'gw', ARGV[1], 'epoch', ARGV[2])
redis.call('EXPIRE', KEYS[1], tonumber(ARGV[3]))
return 1
`, { lang: 'lua', title: 'register_conn.lua — epoch-fenced registry update' })}
<p>The <b>epoch</b> (connection generation) comes from the client: it increments a counter in the connection token on every
reconnect, or the server derives it from <code>INCR epoch:{userId}</code> at handshake. When a delivery reaches a gateway whose local
connection epoch doesn’t match, the gateway answers <code>STALE_ROUTE</code> and the delivery service re-reads the registry.
On disconnect the gateway deletes the entry <i>only if</i> the epoch still matches (compare-and-delete), otherwise it would
delete the new connection’s registration — a real bug class.</p>

<h2>Delivery guarantees: sequence numbers, acks, resend buffer</h2>
${c.steps([
  { title: 'Assign a per-user sequence', html: '<code>seq = INCR seq:{userId}</code> (or per-trip seq for trip-state streams). Sequence gives the client a way to detect gaps and the server a way to resend from a cursor.' },
  { title: 'Persist before sending', html: 'Append <code>{seq, class, payload, expiresAt}</code> to a short-lived per-user buffer (Redis stream with <code>MAXLEN ~ 200</code>, or Cassandra/Docstore with TTL for chat). Offers expire after their TTL — resending an expired offer is a bug.' },
  { title: 'Route & send', html: 'Registry lookup → gateway RPC → enqueue on the right priority lane. If the gateway says <code>NO_CONN</code>/<code>STALE_ROUTE</code>, retry once after re-lookup.' },
  { title: 'App-level ACK', html: 'Client acks cumulatively: <code>ACK upTo=seq</code> (plus selective acks for gaps). Gateway forwards acks to the delivery service which trims the buffer.' },
  { title: 'Timeout → act', html: 'No ack in ~2 s for P0: mark connection <i>suspect</i> (send a ping; if no pong in 1–2 s, close it server-side), send APNs/FCM high-priority wake-up. For P1: resend on next reconnect via cursor.' },
  { title: 'Resume on reconnect', html: 'Client connects with <code>lastAckedSeq</code>; server replays everything &gt; lastAckedSeq that hasn’t expired, in order. Client dedupes by seq (idempotent apply). If the gap is too large/expired → server says “resync” and client fetches a fresh snapshot via REST.' },
])}
${c.code(`
// Client-side reorder buffer + dedupe (Kotlin-ish pseudocode in Java syntax)
final class InboundSequencer {
    private long nextExpected = 1;                  // restored from disk on app start
    private final TreeMap<Long, Msg> pending = new TreeMap<>();

    void onMessage(Msg m) {
        if (m.seq < nextExpected) { sendAck(nextExpected - 1); return; }   // duplicate → re-ack, drop
        pending.put(m.seq, m);
        while (pending.containsKey(nextExpected)) {   // deliver in order, no gaps
            apply(pending.remove(nextExpected));
            nextExpected++;
        }
        if (!pending.isEmpty() && pending.firstKey() > nextExpected) {
            scheduleGapTimer(500);  // gap persists 500 ms → ask server: RESEND from nextExpected
        }
        sendAckDebounced(nextExpected - 1);           // cumulative ack, batched every ~200 ms
    }
}
`, { lang: 'java', title: 'Ordering and idempotent apply on the client' })}
${c.callout('info', 'Exactly-once display = at-least-once delivery + idempotent apply', 'The server will occasionally send an offer twice (retry after a lost ack). The client must dedupe by <code>offerId</code>/<code>seq</code>, and the <i>accept</i> call must be idempotent server-side (see <a href="#/trip-lifecycle">Trip Lifecycle</a>).')}
`;
  }
  /* ------------------------------------------------------------------ */
  /* Part 4 — presence, mobile realities, deploys, lab 1, fan-out        */
  /* ------------------------------------------------------------------ */
  function partOps() {
    return `
<h2>Heartbeats, presence and half-open connections</h2>
<p>A connection can die in three ways, and only one of them is visible:</p>
${c.table(
  ['Failure', 'Server sees', 'Client sees', 'Detected by'],
  [
    ['Clean close (app quits, RST/FIN)', 'EOF / RST immediately', 'Close', 'TCP itself, &lt; 1 s'],
    ['Client network loss (tunnel, airplane mode)', 'Nothing — <code>write()</code> succeeds into send buffer', 'OS network-change event (sometimes)', 'App heartbeat timeout on server (2–3 × interval)'],
    ['Middlebox state loss (carrier NAT idle timeout, LB idle timeout, NAT rebinding)', 'Nothing until it writes; then maybe RST from NAT, maybe silence', 'Nothing until it writes', 'Heartbeat from either side; must beat the shortest idle timeout on the path'],
  ]
)}
<h3>Choosing the heartbeat interval</h3>
<ul>
  <li><b>Upper bound — middlebox idle timers.</b> Carrier-grade NATs commonly drop idle TCP mappings after somewhere between ~30 s and a few minutes (varies by carrier; RFC 5382 recommends ≥ 2 h 4 min for established TCP but many carriers are far more aggressive). Cloud LBs have idle timeouts too (e.g., AWS ALB default 60 s, NLB 350 s). Your heartbeat must be shorter than the <i>shortest</i> one on the path.</li>
  <li><b>Lower bound — battery and server cost.</b> On LTE each wake-up keeps the radio in a high-power state for a “tail” of several seconds. A 10 s heartbeat on an otherwise idle rider phone keeps the radio hot most of the time. Server-side, 5M conns / 10 s = 500K pings/s vs 167K/s at 30 s.</li>
  <li><b>Detection latency.</b> Server declares dead after ~2–3 missed heartbeats ⇒ 30 s interval ⇒ 60–90 s of zombie connections. That's why P0 messages use the <b>ack timeout</b> (2 s) as the fast failure detector, not the heartbeat.</li>
  <li><b>Context-aware interval.</b> Drivers on a trip already send location every 4 s — piggyback liveness on that traffic and suppress explicit pings. Idle riders: 25–30 s foreground, socket closed in background (push takes over).</li>
</ul>
${c.callout('tip', 'Presence ≠ connection', 'Dispatch should consider a driver <i>available</i> based on fresh location pings + app state (online toggle) from the location service, <b>not</b> on whether a socket exists. A driver can be dispatchable while their push socket is reconnecting (offer goes via fallback), and a socket can exist while the driver went offline.')}

<h2>Mobile realities that wreck naive designs</h2>
${c.tabs([
  { label: 'NAT & middleboxes', html: `<p>Carrier NAT tables are shared by thousands of subscribers. When the mapping expires, packets from the server get dropped (or RST'd) — the client has no idea until it sends. Some networks also strip or break WebSocket upgrades through transparent proxies. Mitigations: TLS everywhere (proxies can't meddle), heartbeat &lt; NAT timeout, try QUIC first and fall back to TCP/443 if UDP is blocked (some enterprise and carrier networks block or throttle UDP).</p>` },
  { label: 'Background limits', html: `<p><b>iOS</b> suspends apps shortly after backgrounding unless they hold a background mode (navigation/location for the driver app); suspended apps' sockets stop being serviced. <b>Android</b> Doze and App Standby defer network access for background apps. Consequences: rider apps in background are reachable only via APNs/FCM; driver apps on duty usually run a foreground service / location background mode and keep the socket alive, but still lose it on aggressive OEM battery managers.</p>` },
  { label: 'Network switching', html: `<p>Walking out of a café switches Wi-Fi → LTE: the client IP changes, every TCP connection is dead (4-tuple changed). With TCP the app must detect the change (OS callback), reconnect (TCP 1 RTT + TLS 1.3 1 RTT, 0-RTT with resumption), re-authenticate and resume from <code>lastAckedSeq</code>. <b>QUIC connection migration</b> identifies connections by Connection ID, not 4-tuple, so the connection survives the IP change with a path-validation round trip — no new handshake, no resume protocol needed for in-flight streams.</p>` },
  { label: 'Flaky & slow links', html: `<p>In many markets RTTs of 300–800 ms and 1–5% packet loss are normal. HTTP/2 over TCP multiplexes streams but a single lost TCP segment stalls <i>all</i> streams (head-of-line blocking). QUIC loss affects only the stream it belongs to. Keep frames small (protobuf, ~60 B location frames), batch acks, and avoid chatty request/response on the critical path.</p>` },
  { label: 'Clocks & ordering', html: `<p>Phones' clocks are wrong (minutes off is common). Never order or expire messages by device time. The server stamps <code>serverTs</code> and <code>expiresAt</code> in server time; the client computes TTL relative to the server time offset measured during handshake (NTP-style: offset = serverTs − (t0+t1)/2).</p>` },
])}

<h2>Deploys and reconnect storms</h2>
<p>Every gateway restart disconnects all its clients. With 40 nodes and weekly deploys, that is 5M forced reconnects a week —
fine if spread out, catastrophic if synchronized. The failure has a name: a <b>metastable failure</b> — the system is stable at
normal load, a trigger (deploy, blip) pushes it over capacity, and retries keep it there even after the trigger is gone.</p>
${c.diagram(`
 t=0   gw-07 killed (150K conns)       ┌── auth capacity 50K/s ─────────────────┐
 t=1   150K reconnect at once  ───────►│ 3× overloaded → p99 5 s → client TO    │
 t=6   100K time out, retry at once ──►│ +100K retries + 50K still pending      │──► CPU burned on
 t=11  ...retries never shrink   ─────►│ goodput collapses to ~20K/s            │    work that times out
       (no jitter = synchronized waves)└─────────────────────────────────────────┘
 With full jitter (sleep = rand(0, min(cap, base·2^attempt))) the same 150K spread over ~30 s ⇒ 5K/s ⇒ no overload.
`, 'Anatomy of a reconnect storm')}
${c.code(`
// Client reconnect policy: full jitter + server hints + network-aware fast path.
func nextDelay(attempt int, hint time.Duration) time.Duration {
    if hint > 0 {                       // server sent GOAWAY{reconnectWithin: 60s} or 503 Retry-After
        return time.Duration(rand.Int63n(int64(hint)))
    }
    base, maxBackoff := 500*time.Millisecond, 60*time.Second
    capped := base << attempt           // exponential
    if capped > maxBackoff || capped <= 0 {
        capped = maxBackoff
    }
    return time.Duration(rand.Int63n(int64(capped))) // FULL jitter: uniform in [0, capped)
}
// Fast path: on an OS "network became available" event, reconnect after rand(0, 2s) —
// but never more than 3 fast attempts per minute (prevents flapping networks from storming).
`, { lang: 'go', title: 'client/backoff.go' })}
${c.steps([
  { title: 'Drain, don’t kill', html: 'On SIGTERM the gateway: (1) fails its LB health check so no new conns arrive, (2) sends each client a <code>GOAWAY{reconnectWithin: 60s}</code> (WebSocket: custom control frame; HTTP/2: GOAWAY; gRPC: server sends GOAWAY on max-connection-age), (3) waits up to the drain window, (4) closes stragglers. Clients pick a random time in the window ⇒ 150K / 60 s = 2.5K reconnects/s.' },
  { title: 'Gradual rollout', html: 'Deploy 1 node, soak 10 min (watch ack latency, error rate, memory), then batches of 10–20% with a pause between batches. Never restart more nodes at once than the fleet’s spare capacity can absorb.' },
  { title: 'Make handshakes cheap', html: 'TLS 1.3 session resumption (tickets) or QUIC 0-RTT; validate a short-lived signed connection token (JWT/PASETO, ~15 min) locally at the gateway instead of calling the auth service on every connect.' },
  { title: 'Admission control', html: 'Gateway caps accepts/s per node (token bucket) and answers excess with a cheap rejection carrying <code>retry-after</code>. Rejecting early is cheaper than accepting a TLS handshake you will time out anyway.' },
  { title: 'Max connection age', html: 'Connections are recycled after e.g. 30–60 min ± jitter so load rebalances after scale-out and long-lived sockets don’t pin a node forever (gRPC <code>MaxConnectionAge</code> + <code>MaxConnectionAgeGrace</code>).' },
])}
`;
  }

  function partLab1() {
    return `
<h2>Live lab: connection gateway fleet simulator</h2>
${c.lab(
  'Gateway fleet: deploys, node kills, network blips and reconnect storms',
  'Each tick is one simulated second (10× speed). Clients hold connections spread across gateway nodes. Try: (1) <b>Rolling deploy</b> with draining OFF and backoff = fixed 1 s → watch auth load pin at 100% and goodput collapse; then turn draining ON and backoff = full jitter. (2) Set heartbeat to 150 s (above the 90 s NAT timeout) → silent drops and zombies. (3) Turn acks OFF and trigger a network blip → messages vanish into half-open sockets.',
  `<div class="controls">
    <label>Clients <input type="range" id="rt-clients" min="4" max="7" step="0.1" value="6.7"><span class="control-val" id="rt-clients-v"></span></label>
    <label>Gateway nodes <input type="range" id="rt-nodes" min="2" max="24" step="1" value="10"><span class="control-val" id="rt-nodes-v"></span></label>
    <label>Heartbeat <input type="range" id="rt-hb" min="5" max="300" step="5" value="30"><span class="control-val" id="rt-hb-v"></span></label>
    <label>Messages/s <input type="range" id="rt-msg" min="3" max="5.7" step="0.1" value="4.7"><span class="control-val" id="rt-msg-v"></span></label>
    <label>Auth capacity <input type="range" id="rt-auth" min="10000" max="400000" step="10000" value="60000"><span class="control-val" id="rt-auth-v"></span></label>
  </div>
  <div class="controls">
    <label>Backoff <select id="rt-backoff"><option value="fixed">fixed 1 s retry (naive)</option><option value="exp">exponential, no jitter</option><option value="jitter" selected>exponential + full jitter</option></select></label>
    <label><input type="checkbox" id="rt-drain" checked> Connection draining (GOAWAY + 60 s window)</label>
    <label><input type="checkbox" id="rt-ack" checked> App acks + resend buffer</label>
    <label>Deploy batch <input type="range" id="rt-batch" min="1" max="24" step="1" value="1"><span class="control-val" id="rt-batch-v"></span></label>
  </div>
  <div class="row">
    <button class="btn btn-primary btn-sm" id="rt-deploy">🚀 Rolling deploy</button>
    <button class="btn btn-danger btn-sm" id="rt-kill">💥 Kill busiest node</button>
    <button class="btn btn-sm" id="rt-blip">📶 Network blip (30% of clients)</button>
    <button class="btn btn-ghost btn-sm" id="rt-pause">⏸ Pause</button>
    <button class="btn btn-ghost btn-sm" id="rt-reset">↺ Reset</button>
    <span class="small muted" id="rt-clock">t = 0 s</span>
  </div>
  ${c.stats([
    { label: 'Connected', value: '–', id: 'rt-s-conn' },
    { label: 'Waiting to reconnect', value: '–', id: 'rt-s-pend' },
    { label: 'Zombie (half-open) conns', value: '–', id: 'rt-s-zomb' },
    { label: 'Reconnect attempts/s', value: '–', id: 'rt-s-rec' },
    { label: 'Auth load', value: '–', id: 'rt-s-auth' },
    { label: 'Offers delivered ≤ 15 s', value: '–', id: 'rt-s-deliv' },
    { label: 'Avg delivery latency', value: '–', id: 'rt-s-lat' },
    { label: 'Heartbeats/s (server)', value: '–', id: 'rt-s-hb' },
    { label: 'Idle-rider battery cost (est.)', value: '–', id: 'rt-s-bat' },
  ])}
  <div class="rt-nodes" id="rt-nodegrid"></div>
  <div class="rt-legend small muted"><span><i class="rt-sw" style="background:#3b82f6"></i>connections / node cap</span><span><i class="rt-sw" style="background:#a78bfa"></i>memory</span><span><i class="rt-sw" style="background:#f97316"></i>CPU</span><span>border: green up · yellow draining · red down · blue booting</span></div>
  <canvas id="rt-chart" style="height:220px"></canvas>
  <canvas id="rt-chart2" style="height:180px"></canvas>
  <div id="rt-log"></div>`
)}
<p class="small muted">Model (estimates): 30 KB RAM per connection, 16-core nodes with 32 GB, TLS handshake ≈ 0.5 ms CPU, heartbeat ≈ 3 µs,
message ≈ 15 µs; node accept rate limited by CPU headroom; auth service goodput degrades when offered load exceeds capacity
(timeouts waste work); carrier NAT idle timeout = 90 s; 60% of connections broken by a blip become half-open on the server.</p>

<h2>Fan-out patterns</h2>
${c.table(
  ['Pattern', 'Example', 'Fan-out', 'Design'],
  [
    ['1 → 1', 'Driver location → their rider during pickup/trip', '1', 'Subscription created at assignment (<code>trip:{id}:loc</code> → riderId); location service publishes; delivery coalesces. ~1M active trips × 1 frame/4 s ≈ 250K frames/s.'],
    ['1 → few', 'Trip state → rider, driver, shared-ride co-riders, ETA watchers', '2–5', 'Trip service emits one event; delivery service expands recipients from trip participants.'],
    ['1 → many (geo)', 'Surge heatmap / nearby-cars on rider home screen', 'Thousands per cell', 'Don’t push per user. Riders subscribe to a geo channel (H3 res-7 cell); a publisher emits one aggregated frame per cell every 5–10 s; gateways fan out locally to subscribers of that cell.'],
    ['1 → ops', 'City ops dashboards, “god view”', 'Tens of dashboards, millions of points', 'Never stream raw per-driver updates. Pre-aggregate in the stream processor (counts per hex per 10 s) and sample individual vehicles; separate gateway pool from consumer traffic.'],
  ]
)}
${c.callout('warn', 'Fan-out amplification', 'One popular geo channel with 50K subscribers on 40 gateways should cost 40 internal messages (one per gateway), then local fan-out — not 50K registry lookups. Route by <i>channel → set of gateways with subscribers</i>, maintained by gateways themselves.')}

<h2>Regional gateways and multi-region</h2>
<ul>
  <li><b>Terminate close to users</b>: edge PoPs/regions per continent; TLS handshake at 300 ms RTT costs 600+ ms over TCP+TLS 1.2 vs 1 RTT with TLS 1.3, 0 RTT with resumption.</li>
  <li><b>Registry is regional</b>: a user’s connection lives in one region; the delivery service in the trip’s home region routes cross-region via a regional relay if needed (rare: rider and driver are in the same city).</li>
  <li><b>Region failover</b>: DNS/anycast shifts clients to another region; that region must absorb 1–2M reconnects. Throttle with GOAWAY hints and token-based admission; pre-scale the surviving region (see <a href="#/multi-region-failover">Multi-Region Failover</a>).</li>
  <li><b>Data residency</b>: chat content may be subject to regional storage rules; the resend buffer for chat lives in-region.</li>
</ul>
`;
  }
  /* ------------------------------------------------------------------ */
  /* Part 5 — failure scenarios                                           */
  /* ------------------------------------------------------------------ */
  function partScenarios() {
    return `
<h2>Failure scenarios: what breaks and how to fix it</h2>
${c.scenario({
  title: 'Gateway deploy drops 1M connections → reconnect storm melts auth',
  severity: 'critical',
  context: 'A config change is rolled to 7 of 40 gateway nodes simultaneously (≈1M connections) by a deploy tool whose default batch size is “20%”. Nodes are SIGKILLed after a 5 s grace period.',
  symptoms: [
    'Auth/session service p99 jumps from 15 ms to 5 s; CPU 100%; its own dependency (token DB) starts shedding.',
    'Reconnect attempts/s stays at ~200K for 20+ minutes even though the deploy finished in 2 minutes.',
    'Offers fall back to APNs/FCM; offer acceptance rate drops, rider ETAs rise, dispatch re-offers spike.',
    'Gateways log <code>accept queue overflow</code>; dmesg shows SYN cookies / conntrack table full.',
  ],
  rootCause: 'Synchronized reconnects (fixed 1 s retry, no jitter) + expensive per-connect auth RPC + no draining. Once the auth service is overloaded, clients time out and retry, so offered load never falls below capacity: a metastable failure sustained by retries, not by the original trigger.',
  impact: 'Up to 20% of drivers effectively offline for real-time offers for 20+ minutes in peak; measurable completed-trip loss; a cascading risk to every service sharing the auth tier.',
  solutions: [
    { name: 'Draining + gradual rollout', how: 'Health-check fail → GOAWAY with <code>reconnectWithin=60s</code> → close stragglers after the window. Deploy tool batch = min(1 node, spare capacity) with automated soak gates on ack latency and reconnect rate.', pros: ['Converts a spike into a ramp (150K/60 s = 2.5K/s)', 'No client change needed if protocol supports GOAWAY'], cons: ['Deploys take hours across 40 nodes', 'Needs well-behaved clients for the hint'], when: 'Always. This is table stakes.' },
    { name: 'Full-jitter client backoff', how: 'sleep = random(0, min(60 s, 0.5 s·2^attempt)); never fixed intervals; cap fast-path reconnects on network-change events.', code: { lang: 'java', title: 'Backoff.java', code: `
long nextDelayMs(int attempt, long hintMs) {
    if (hintMs > 0) return ThreadLocalRandom.current().nextLong(hintMs);
    long cap = Math.min(60_000L, 500L << Math.min(attempt, 7));
    return ThreadLocalRandom.current().nextLong(cap);   // full jitter
}` }, pros: ['Removes synchronization even for unplanned failures', 'Cheap'], cons: ['Takes a full app-release cycle to reach most clients; old app versions still storm'], when: 'Ship it in the SDK and enforce via minimum-supported-version.' },
    { name: 'Take auth off the hot path', how: 'Gateways validate a short-lived signed connection token (Ed25519/HMAC, 15 min TTL) locally; the app refreshes tokens over normal HTTPS in the background. Add TLS session resumption/QUIC 0-RTT.', pros: ['Reconnect cost becomes CPU-local and ~10× cheaper', 'Auth tier isolated from connection churn'], cons: ['Revocation latency = token TTL (mitigate with a small deny-list pushed to gateways)'], when: 'At &gt;1M connections this is necessary.' },
    { name: 'Admission control & load shedding', how: 'Token bucket per gateway for new handshakes (e.g., 5K/s); excess gets an immediate cheap reject with retry-after; auth service uses concurrency limits (adaptive, e.g., gradient/Vegas-style) and rejects instead of queueing.', pros: ['Bounded work under overload ⇒ recovery'], cons: ['Some users wait longer by design'], when: 'Always pair with jitter.' },
  ],
  takeaway: 'Reconnects are the most expensive thing a connection tier does. Spread them in time (draining + jitter), make them cheap (local token validation, resumption) and bound them (admission control).',
})}

${c.scenario({
  title: 'Offer pushed, but the driver never receives it (half-open TCP)',
  severity: 'high',
  context: 'Driver drives into a parking garage. The phone loses signal for 40 s, then reattaches with a new NAT mapping. The server-side socket is still ESTABLISHED.',
  symptoms: [
    'Gateway <code>write()</code> succeeds; delivery service logs “sent”. Driver never sees the offer.',
    'Offer expires after 15 s; dispatch re-offers to another driver; rider waits +15 s.',
    'Dashboards show high offer-expiry rate concentrated in specific cells (garages, tunnels, airports).',
  ],
  rootCause: 'TCP send succeeds into the kernel buffer; with the peer gone and NAT state lost, retransmissions go nowhere. Linux only gives up after tcp_retries2 (~15 min). Without an application-level ack, the server cannot distinguish “delivered” from “in a dead buffer”.',
  impact: 'Wasted offer TTL (latency for riders), lower driver earnings, inflated “driver declined” metrics corrupting dispatch ML features.',
  solutions: [
    { name: 'App-level ack with short timeout', how: 'P0 messages require <code>ACK(seq)</code> within 2 s. On timeout: probe (ping), close the socket if no pong in 1–2 s, delete registry entry (epoch-checked), send APNs/FCM wake-up, and let dispatch decide whether to keep waiting or re-offer.', pros: ['Detects in ~2–4 s instead of minutes'], cons: ['More upstream traffic (acks are tiny, batch them)'], when: 'Any message with a deadline.' },
    { name: 'TCP_USER_TIMEOUT', how: 'Set <code>TCP_USER_TIMEOUT=10000</code> on gateway sockets so the kernel aborts a connection whose transmitted data stays unacknowledged for 10 s.', code: { lang: 'go', title: 'sockopt.go', code: `
// Linux only: abort if sent data is unacked for 10 s (kernel-level half-open detection)
rawConn.Control(func(fd uintptr) {
    syscall.SetsockoptInt(int(fd), syscall.IPPROTO_TCP, 0x12 /* TCP_USER_TIMEOUT */, 10000)
})` }, pros: ['Kernel enforces it; protects against forgotten app timers'], cons: ['Only triggers when there is unacked data in flight; idle half-open still needs heartbeats'], when: 'Defence in depth.' },
    { name: 'Dispatch-aware fallback', how: 'Dispatch treats “no ack in 3 s” as a soft decline: it can send the offer to the next-best driver in parallel (with a short hold on the first) rather than waiting for full TTL.', pros: ['Bounds rider-visible latency'], cons: ['Risk of two drivers accepting → needs conditional assignment (see Trip Lifecycle)'], when: 'Dense markets with good second candidates.' },
  ],
  takeaway: 'TCP ACK ≠ user received. Anything with a deadline needs an app-level ack and a fast failure detector separate from heartbeats.',
})}

${c.scenario({
  title: 'Messages delivered out of order',
  severity: 'medium',
  context: 'A rider sees “Trip started” then “Driver arrived”. Separately, a chat thread shows a reply before the question.',
  symptoms: ['Rider UI flickers back to an earlier state.', 'Client logs show seq gaps then late arrivals; spikes during reconnects.'],
  rootCause: 'Messages for one user took different paths: one through the old connection (resend buffer replay) and one via the new connection; or the delivery service is horizontally scaled and two workers sent consecutive events concurrently; or upstream Kafka partitioning was by eventId, not tripId.',
  impact: 'Confusing UX, support tickets, and in the worst case the client acting on stale state (e.g., showing a cancel button after the trip started).',
  solutions: [
    { name: 'Partition by ordering key end to end', how: 'Kafka topic for trip events partitioned by <code>tripId</code>; delivery service consumes partitions with one in-flight send per user (or per trip) at a time; seq assigned by the single owner.', pros: ['Order preserved by construction'], cons: ['Hot keys limit parallelism (fine: per-trip volume is tiny)'], when: 'Default.' },
    { name: 'Client reorder buffer + state versions', how: 'Client applies messages strictly by seq (holds early arrivals ≤ 500 ms, then requests resend). Trip-state messages also carry the trip <code>version</code>; the client ignores any state with version ≤ current.', pros: ['Robust even when the network reorders'], cons: ['Client complexity; needs persisted cursor'], when: 'Always for stateful streams.' },
    { name: 'Snapshot over deltas', how: 'For trip state, send the full small snapshot (state, version, driver, ETA) rather than deltas; out-of-order snapshots are trivially resolved by version.', pros: ['Simplest correct client'], cons: ['Slightly bigger payloads'], when: 'Small state objects (trip) — yes; chat — no (needs per-message seq).' },
  ],
  takeaway: 'Order is a property you must carry end to end (partition key → single sender → seq → client reorder). Version numbers make state idempotent and order-independent.',
})}

${c.scenario({
  title: 'Registry is stale: the user reconnected to another node',
  severity: 'high',
  context: 'Driver reconnects after a blip from gw-03 to gw-11. gw-03 still holds a zombie socket and refreshes the registry on a delayed heartbeat timer, overwriting gw-11’s entry.',
  symptoms: ['Deliveries go to gw-03 and are “sent” into the zombie; ack timeouts spike after blips.', 'Registry flips between two gateways for the same user.', 'On zombie expiry, gw-03 deletes the registry entry — the user becomes unreachable until the next heartbeat.'],
  rootCause: 'Last-writer-wins registry with no fencing; unconditional delete-on-disconnect.',
  impact: 'Users intermittently unreachable for up to a heartbeat interval after any reconnect — exactly when they are most likely to be in an active trip.',
  solutions: [
    { name: 'Epoch fencing', how: 'Each connection gets a monotonically increasing epoch at handshake. Registry writes are conditional (only if epoch ≥ stored); deletes are compare-and-delete on epoch; gateways reject deliveries whose epoch doesn’t match their local conn (<code>STALE_ROUTE</code>).', pros: ['Correct under any interleaving'], cons: ['Needs atomic conditional write (Lua/CAS)'], when: 'Always.' },
    { name: 'New connection evicts old', how: 'When gw-11 registers epoch N+1, it publishes <code>evict(user, epoch ≤ N)</code>; gw-03 closes the zombie immediately.', pros: ['Frees zombie memory fast; no duplicate deliveries'], cons: ['Extra message per reconnect'], when: 'Single-session products (one active driver device).'},
    { name: 'Deterministic placement', how: 'Route connections by consistent hash of userId (token carries userId; L7 LB or redirect). Same user always lands on the same node unless membership changes.', pros: ['No registry race at all'], cons: ['Needs L7-aware routing; rebalancing on membership change'], when: 'If registry write QPS is itself a problem.' },
  ],
  takeaway: 'Any “who owns this user?” mapping needs a fencing token. Last-writer-wins plus delayed writers is a guaranteed bug.',
})}

${c.scenario({
  title: 'Battery drain: heartbeat interval too short',
  severity: 'medium',
  context: 'To “fix” stale connections, a team drops the heartbeat from 30 s to 5 s for all clients including idle riders.',
  symptoms: ['App-store reviews about battery; Android vitals flag excessive wake-ups.', 'Server heartbeat QPS jumps 6× (167K → 1M/s); gateway CPU +40%.', 'Registry TTL refresh writes ×6.'],
  rootCause: 'On cellular radios each transmission keeps the radio in a high-power state for a tail of several seconds; a 5 s heartbeat means the radio essentially never idles. The original problem (stale conns) was better solved by acks for deadline messages.',
  impact: 'Users uninstall/force-stop the app; OS battery managers start restricting the app in the background — making real-time delivery worse.',
  solutions: [
    { name: 'Adaptive heartbeat', how: 'Interval depends on context: on-trip driver → piggyback on 4 s location pings (no extra heartbeats); idle foreground rider → 25–30 s; backgrounded → close socket, rely on push. Optionally probe the network’s NAT timeout and pick 80% of it.', pros: ['Battery + server savings'], cons: ['More client logic'], when: 'Large mobile fleets.' },
    { name: 'Fast detection via acks, not heartbeats', how: 'Keep heartbeat long for presence; use 2 s ack timeouts on P0 messages for fast failure detection.', pros: ['Fast where it matters, cheap elsewhere'], cons: ['None significant'], when: 'Always.' },
  ],
  takeaway: 'Heartbeats are a cost paid by every idle user, all day. Pay it only to beat middlebox timeouts; detect failures with message-level acks.',
})}
`;
  }

  /* ------------------------------------------------------------------ */
  /* Part 6 — observability, hard questions, quiz, takeaways              */
  /* ------------------------------------------------------------------ */
  function partEnd() {
    return `
<h2>Observability: the dashboard you actually need</h2>
${c.table(
  ['Metric', 'Why', 'Alert when'],
  [
    ['Offer ack latency p50/p95/p99 (send → ack)', 'The real SLO for the driver channel', 'p95 &gt; 1 s for 5 min'],
    ['Ack timeout rate by city / carrier / app version / OS', 'Finds half-open hot spots, bad carrier NATs, buggy releases', '&gt; 2× baseline'],
    ['Reconnects/s and reconnect reason (GOAWAY, network change, timeout, server close)', 'Storm detection; distinguishes planned vs unplanned churn', 'Unplanned reconnects &gt; 3× baseline'],
    ['Connections per node, accept queue drops (<code>ListenOverflows</code>), conntrack usage', 'Capacity & silent drop detection', '&gt; 80% of target'],
    ['Resend buffer depth & oldest unacked age', 'Backlog of undelivered messages', 'Oldest P0 unacked &gt; 5 s'],
    ['Push-fallback rate and fallback → reconnect conversion', 'How often the socket path fails; health of APNs/FCM', 'Fallback rate &gt; 5%'],
    ['Synthetic canaries: probe clients per region sending offers to themselves', 'End-to-end truth independent of server-side metrics', 'Any failure for 3 consecutive probes'],
  ]
)}

<h2>Staff-level hard questions</h2>
${c.details('Q1. Your gateway nodes hold 150K connections each. How do you autoscale them, given that adding nodes doesn’t move existing connections?', `
<p>New nodes only receive <i>new</i> connections, so scale-out is slow to take effect and scale-in is a forced reconnect. Answers:
(1) scale on <b>connections per node</b> and <b>memory</b>, not CPU; (2) keep 30–50% headroom so you rarely need emergency scale-out;
(3) use <b>max connection age</b> (e.g., 45 min ± 10 min jitter) so the fleet naturally rebalances within an hour; (4) scale-in by
draining (GOAWAY with long windows) during off-peak only; (5) LB with least-connections or power-of-two-choices on connection count,
not round-robin, so new nodes fill first.</p>`)}
${c.details('Q2. A city’s carrier starts dropping UDP. Half your users are on QUIC. What happens and what should the client do?', `
<p>QUIC handshakes time out or established QUIC connections go silent. Clients must <b>race</b> QUIC and TCP (happy-eyeballs style:
start QUIC, start TCP/TLS 250–300 ms later, use whichever completes), remember per-network (SSID/carrier+cell) that UDP is broken
and prefer TCP for a cooldown period. Server-side: dashboards by ASN/carrier for QUIC handshake failure rate; feature-flag QUIC per
market. The resume protocol (lastAckedSeq) must be transport-independent so switching transport mid-session loses nothing.</p>`)}
${c.details('Q3. Do you need exactly-once delivery for offers? How would you get it?', `
<p>Exactly-once <i>delivery</i> over an unreliable network is impossible in general (two generals); what we need is exactly-once
<i>effect</i>. Deliver at-least-once (resend until ack) and make the effects idempotent: the client dedupes by offerId/seq so it shows
the offer once; the accept RPC carries offerId and is applied with a conditional write (only if offer still pending and assigned to
this driver), so double accepts are no-ops. See <a href="#/trip-lifecycle">Trip Lifecycle</a>.</p>`)}
${c.details('Q4. 1M active trips each stream location to a rider every 4 s. Where is the cost and how would you cut it 5×?', `
<p>250K frames/s. Cost centres: registry lookup per frame (cache trip→rider gateway mapping in the location-forwarding worker, invalidate
on reconnect epoch change: cuts registry reads ~100%), internal RPC per frame (batch frames per destination gateway every 50–100 ms:
40 gateways → 10–20 RPCs/s each instead of 250K), protobuf encoding (~60–100 B), and client radio. Further: send location at adaptive
rate (every 2 s when the driver is &lt; 500 m from pickup, every 6–8 s when far away or the rider app is backgrounded), and let the
client interpolate along the route polyline (dead reckoning) so lower rates still look smooth.</p>`)}
${c.details('Q5. Should the gateway be stateful with per-user business logic (e.g., filtering offers by driver state)?', `
<p>No. Business logic changes daily; gateways must deploy rarely because every deploy is a reconnect wave. Put logic in the
stateless delivery service; gateways do auth-token verification, framing, priority lanes, coalescing, heartbeats and metrics. The
exception is cheap, stable, generic logic like coalescing location frames and priority scheduling.</p>`)}
${c.details('Q6. How do you load-test 5M connections before launch?', `
<p>Client-side limits bite first: one load-generator host can open ~60K connections per source IP per destination IP:port (ephemeral
ports), so use many source IPs (multiple ENIs/aliases) or many hosts. Simulate realistic behaviour: heartbeats at the real interval,
realistic message mix, random disconnects, and — critically — <b>storms</b>: kill a node and measure time-to-recover; run a rolling
deploy at full load; inject 300 ms RTT/2% loss with <code>tc netem</code>. Measure memory per connection at steady state (it differs
from a 10-minute test because of buffer growth and GC).</p>`)}
${c.details('Q7. What is the ordering guarantee you promise and how do you keep it across a reconnect to a different node?', `
<p>Per-stream FIFO (per trip, per conversation), not global. The sequence is assigned by the delivery service (single writer per
user via partitioning), not by the gateway, so it survives gateway changes. On reconnect the client presents lastAckedSeq per stream;
the server replays from the resend buffer in order and only then releases new messages for that user (a short “resume barrier”) so a
new message can’t overtake replayed ones.</p>`)}
${c.details('Q8. The resend buffer is in Redis. Redis fails over and loses the last second of writes. What breaks?', `
<p>Messages written but not replicated are lost from the buffer; seq counters may go backwards (INCR replayed from an older replica)
→ duplicate seq numbers with different payloads, which a client would dedupe <i>incorrectly</i>. Fixes: make seq derived from a
durable source (Kafka offset of the per-user partition, or a seq stored with the domain event), or include an epoch in the seq
(<code>(bufferEpoch, n)</code>) bumped on failover so clients reset dedupe state; and keep the domain state authoritative elsewhere so
clients can always resync via snapshot.</p>`)}
${c.quiz([
  { q: 'Why does a P0 offer need an application-level ack when TCP already acknowledges segments?', options: ['TCP acks are disabled on mobile', 'A successful write() only means bytes reached the local send buffer; on half-open connections nothing reaches the app', 'Acks make the message smaller', 'TLS strips TCP acks'], answer: 1, explain: 'TCP ACKs are about kernel buffers on a live connection. A half-open socket swallows writes for minutes. Only an app-level ack proves the app processed it.' },
  { q: '150K clients reconnect after a node crash; auth handles 50K validations/s; clients retry every 1 s on timeout. What happens?', options: ['Recovers in ~3 s', 'A metastable overload: retries keep offered load above capacity long after the crash', 'Clients connect to the same node', 'Nothing, TCP handles it'], answer: 1, explain: 'Synchronized retries sustain overload. Full jitter, draining hints, local token validation and admission control break the loop.' },
  { q: 'Which message class should be coalesced (only the newest kept) when a connection is slow?', options: ['Dispatch offers', 'Chat messages', 'Driver location updates for the rider map', 'Trip state changes'], answer: 2, explain: 'Location is latest-value-wins state; older frames are worthless once a newer one exists.' },
  { q: 'What does QUIC connection migration solve?', options: ['Packet loss', 'Connections surviving client IP changes (Wi-Fi ↔ LTE) because they are identified by Connection ID', 'Certificate rotation', 'Server-side deploys'], answer: 1, explain: 'TCP connections are bound to the 4-tuple; QUIC uses Connection IDs and path validation so the connection survives the IP change.' },
  { q: 'The heartbeat interval must be shorter than…', options: ['The TLS certificate lifetime', 'The shortest idle timeout of middleboxes on the path (carrier NAT, LB)', 'The offer TTL', 'The GC pause'], answer: 1, explain: 'Otherwise the NAT/LB silently drops the mapping and the connection becomes half-open.' },
  { q: 'Gateway gw-03 holds a zombie socket for user U, who reconnected to gw-11. gw-03’s late heartbeat refresh overwrites the registry. What prevents this?', options: ['Shorter TTL', 'Epoch (fencing token) with conditional write/compare-and-delete', 'Bigger Redis', 'Sticky sessions'], answer: 1, explain: 'A monotonic connection epoch makes stale writers lose deterministically.' },
  { q: 'Why is APNs/FCM a fallback and not the primary offer channel?', options: ['It cannot carry JSON', 'No latency SLA: throttling, collapsing, Doze deferral and drops create multi-second to minute tails', 'It requires a WebSocket', 'It is more expensive per message'], answer: 1, explain: 'Push is excellent for waking the app; its tail latency is incompatible with a 15 s offer TTL.' },
  { q: 'What’s the main reason to keep business logic out of the connection gateway?', options: ['Gateways are written in C', 'Every gateway deploy disconnects its clients, so gateways should change rarely', 'Business logic needs GPUs', 'Gateways can’t call databases'], answer: 1, explain: 'Deploy frequency of the socket-holding tier directly translates into reconnect waves.' },
])}
${c.takeaways([
  'Split the real-time layer into <b>hold</b> (gateways), <b>find</b> (epoch-fenced registry) and <b>guarantee</b> (seq + ack + resend + push fallback).',
  'Message classes get different semantics on the same connection: offers acked & prioritized, trip state ordered & versioned, location coalesced.',
  'Size gateways by memory/FDs (~10–40 KB/conn) and by the <b>reconnect blast radius</b>, not by idle CPU. Run at ~⅓ of max connections.',
  'Reconnect storms are metastable failures: draining + full-jitter backoff + local token validation + admission control.',
  'TCP ACK ≠ delivered. Half-open connections are normal on mobile; detect them with app-level ack timeouts and TCP_USER_TIMEOUT, not just heartbeats.',
  'Heartbeat interval is bounded above by NAT/LB idle timeouts and below by battery and server cost — make it adaptive.',
  'QUIC helps mobile tails (no TCP head-of-line blocking, connection migration, 0-RTT) but always keep a TCP fallback.',
  'APNs/FCM is a wake-up signal, not a transport for deadline-bound messages.',
])}
`;
  }
  /* ------------------------------------------------------------------ */
  /* LAB 1 — gateway fleet simulator                                      */
  /* ------------------------------------------------------------------ */
  function wireGateway(root, ctx) {
    const $ = (id) => root.querySelector('#' + id);
    if (!$('rt-nodegrid')) return;
    const RING = 1024, A = 8;
    const NAT_TIMEOUT = 90, MEM_PER_CONN = 30 * 1024, NODE_MEM = 32 * Math.pow(1024, 3), CORES = 16;
    const HS_COST = 500e-6, HB_COST = 3e-6, MSG_COST = 15e-6;
    const NODE_CAP = Math.floor((NODE_MEM * 0.85) / MEM_PER_CONN);
    const log = sim.logger($('rt-log'), { max: 120 });
    let S = null;
    let paused = false;

    function P() {
      return {
        clients: Math.round(Math.pow(10, +$('rt-clients').value)),
        nodes: +$('rt-nodes').value,
        hb: +$('rt-hb').value,
        msg: Math.round(Math.pow(10, +$('rt-msg').value)),
        auth: +$('rt-auth').value,
        backoff: $('rt-backoff').value,
        drain: $('rt-drain').checked,
        ack: $('rt-ack').checked,
        batch: +$('rt-batch').value,
      };
    }
    function labels() {
      const p = P();
      $('rt-clients-v').textContent = sim.fmt(p.clients);
      $('rt-nodes-v').textContent = p.nodes;
      $('rt-hb-v').textContent = p.hb + ' s' + (p.hb > NAT_TIMEOUT ? ' ⚠ > NAT' : '');
      $('rt-msg-v').textContent = sim.fmt(p.msg) + '/s';
      $('rt-auth-v').textContent = sim.fmt(p.auth) + '/s';
      $('rt-batch-v').textContent = p.batch + ' node' + (p.batch > 1 ? 's' : '');
    }
    const zcount = (n) => n.zombies.reduce((a, z) => a + z.n, 0);

    function sched(delay, a, n) {
      if (!(n > 0)) return;
      const d = Math.max(1, Math.min(RING - 1, Math.round(delay)));
      S.pend[((S.t + d) % RING) * A + Math.min(a, A - 1)] += n;
    }
    function spread(n, a, lo, hi) {
      const span = Math.max(1, Math.round(hi - lo + 1));
      for (let k = 0; k < span; k++) sched(lo + k, a, n / span);
    }
    function onFail(n, a, p) {
      const next = a + 1;
      if (p.backoff === 'fixed') sched(1, next, n);
      else if (p.backoff === 'exp') sched(Math.min(64, Math.pow(2, Math.min(next, 6))), next, n);
      else spread(n, next, 1, Math.min(64, 2 * Math.pow(2, Math.min(next, 6))));
    }
    function disconnect(n, p, hint) {
      if (hint) spread(n, 0, 1, hint);
      else if (p.backoff === 'jitter') spread(n, 0, 1, 5);
      else sched(1, 0, n);
    }
    function pendingTotal() {
      let s = 0;
      for (let i = 0; i < S.pend.length; i++) s += S.pend[i];
      return s;
    }

    function reset() {
      const p = P();
      S = { t: 0, pend: new Float64Array(RING * A), nodes: [], deploy: null, total: p.clients,
        hist: { att: [], ok: [], auth: [], deliv: [] }, authLoad: 0, deliv: 1, lat: 0.08, att: 0, ok: 0, overloaded: false };
      const per = Math.min(NODE_CAP, Math.round(p.clients / p.nodes));
      for (let i = 0; i < p.nodes; i++)
        S.nodes.push({ name: 'gw-' + String(i + 1).padStart(2, '0'), state: 'up', conns: per, zombies: [], timer: 0, drainLeft: 0, hs: 0, cpu: 0 });
      const rest = p.clients - per * p.nodes;
      if (rest > 0) spread(rest, 0, 1, 20);
      log.clear();
      log.log('Fleet ready: ' + sim.fmt(p.clients) + ' clients on ' + p.nodes + ' nodes (' + sim.fmt(per) + '/node, memory cap ≈ ' + sim.fmt(NODE_CAP) + '/node)', 'info');
      if (p.clients / p.nodes > NODE_CAP) log.log('Not enough nodes: ' + sim.fmt(rest) + ' clients cannot be placed (memory cap)', 'err');
    }

    function restartNode(i, p) {
      const n = S.nodes[i];
      if (p.drain) {
        n.state = 'draining';
        n.drainLeft = 60;
      } else {
        disconnect(n.conns, p);
        n.conns = 0;
        n.zombies = [];
        n.state = 'down';
        n.timer = 12;
      }
    }

    function tick() {
      const p = P();
      S.t++;
      const t = S.t;
      // 1) node lifecycles + zombie expiry + natural churn + NAT silent drops
      S.nodes.forEach((n) => {
        n.zombies = n.zombies.filter((z) => z.exp > t);
        if (n.state === 'draining') {
          const k = Math.min(n.conns, n.conns / Math.max(1, n.drainLeft));
          n.conns -= k;
          spread(k, 0, 1, 3);
          n.drainLeft--;
          if (n.drainLeft <= 0) {
            if (n.conns > 0) disconnect(n.conns, p);
            n.conns = 0;
            n.zombies = [];
            n.state = 'down';
            n.timer = 12;
          }
        } else if (n.state === 'down') {
          if (--n.timer <= 0) {
            n.state = 'booting';
            n.timer = 5;
          }
        } else if (n.state === 'booting') {
          if (--n.timer <= 0) {
            n.state = 'up';
            log.log(n.name + ' back up (empty) — accepting connections', 'ok');
          }
        }
        if (n.state === 'up' || n.state === 'draining') {
          const churn = n.conns / 1200; // avg session ~20 min: network changes, app restarts
          n.conns -= churn;
          spread(churn, 0, 1, 5);
          if (p.hb > NAT_TIMEOUT) {
            const k = (n.conns * 0.4) / p.hb;
            n.conns -= k;
            n.zombies.push({ exp: t + Math.round(2.5 * p.hb), n: k });
            spread(k, 0, 1, p.hb);
          }
        }
      });
      // 2) rolling deploy controller
      if (S.deploy) {
        const d = S.deploy;
        const busy = d.active.filter((i) => S.nodes[i] && S.nodes[i].state !== 'up');
        if (!busy.length) {
          if (d.soak > 0) d.soak--;
          else if (d.queue.length) {
            d.active = d.queue.splice(0, p.batch);
            d.active.forEach((i) => restartNode(i, p));
            d.soak = 8;
            log.log('Deploy batch: ' + d.active.map((i) => S.nodes[i].name).join(', ') + (p.drain ? ' (draining 60 s)' : ' (hard restart!)'), p.drain ? 'info' : 'warn');
          } else {
            S.deploy = null;
            log.log('Rolling deploy complete at t=' + t + ' s', 'ok');
          }
        }
      }
      // 3) reconnect attempts due this second
      const base = (t % RING) * A;
      const lv = [];
      let att = 0;
      for (let a = 0; a < A; a++) {
        lv[a] = S.pend[base + a];
        att += lv[a];
        S.pend[base + a] = 0;
      }
      const msgPerNode = p.msg / Math.max(1, S.nodes.filter((n) => n.state === 'up').length);
      let hsCapTotal = 0;
      const weights = S.nodes.map((n) => {
        if (n.state !== 'up') return 0;
        const baseCpu = (n.conns / p.hb) * HB_COST + msgPerNode * MSG_COST;
        const hsCap = Math.max(0, (CORES * 0.9 - baseCpu) / HS_COST);
        const headroom = Math.max(0, NODE_CAP - n.conns - zcount(n));
        const w = Math.min(hsCap, headroom);
        hsCapTotal += w;
        return w;
      });
      const load = att / p.auth;
      const authGood = att <= p.auth ? att : p.auth * Math.max(0.2, 1 - 0.3 * (load - 1));
      const ok = Math.min(att, authGood, hsCapTotal);
      const f = att > 0 ? ok / att : 0;
      for (let a = 0; a < A; a++) onFail(lv[a] * (1 - f), a, p);
      S.nodes.forEach((n, i) => {
        const share = hsCapTotal > 0 ? (ok * weights[i]) / hsCapTotal : 0;
        n.conns += share;
        // TLS handshakes are paid by the gateway for every attempt, even ones whose auth call later times out
        n.hs = n.state === 'up' ? Math.max(share, att / Math.max(1, S.nodes.filter((m) => m.state === 'up').length)) : 0;
      });
      S.att = att;
      S.ok = ok;
      S.authLoad = load;
      if (load > 1.05 && !S.overloaded) {
        S.overloaded = true;
        log.log('⚠ Auth overloaded: ' + sim.fmt(att) + ' attempts/s vs capacity ' + sim.fmt(p.auth) + '/s — timeouts → retries', 'err');
      } else if (load < 0.7 && S.overloaded) {
        S.overloaded = false;
        log.log('Auth load back under capacity at t=' + t + ' s', 'ok');
      }
      // 4) message delivery model
      let C = 0, Z = 0;
      S.nodes.forEach((n) => {
        C += n.conns;
        Z += zcount(n);
      });
      const D = pendingTotal();
      const T = Math.max(1, S.total);
      const zf = Math.min(1, Z / T), df = Math.min(1, D / T), cf = Math.max(0, 1 - zf - df);
      let within15 = 0, waitSum = 0;
      for (let d = 1; d <= 15; d++) {
        for (let a = 0; a < A; a++) {
          const v = S.pend[((t + d) % RING) * A + a];
          within15 += v;
          waitSum += v * d;
        }
      }
      const pf = D > 0 ? within15 / D : 1;
      const w15 = within15 > 0 ? waitSum / within15 : 0;
      let delivered, latSum;
      if (p.ack) {
        delivered = cf + zf + df * pf;
        latSum = cf * 0.08 + zf * 2.5 + df * pf * (w15 + 0.3);
      } else {
        delivered = cf + df * 0.7;
        latSum = cf * 0.08 + df * 0.7 * 3;
      }
      S.deliv = Math.min(1, delivered);
      S.lat = delivered > 0 ? latSum / delivered : 0;
      S.C = C;
      S.Z = Z;
      S.D = D;
      S.nodes.forEach((n) => {
        const cpu = n.state === 'up' || n.state === 'draining' ? ((n.conns / p.hb) * HB_COST + (n.state === 'up' ? msgPerNode : 0) * MSG_COST + n.hs * HS_COST) / CORES : 0;
        n.cpu = Math.min(1, cpu);
      });
      const H = S.hist;
      H.att.push(att);
      H.ok.push(ok);
      H.auth.push(Math.min(400, load * 100));
      H.deliv.push(S.deliv * 100);
      for (const k in H) if (H[k].length > 180) H[k].shift();
    }

    function render() {
      const p = P();
      $('rt-clock').textContent = 't = ' + S.t + ' s' + (S.deploy ? ' · deploying (' + S.deploy.queue.length + ' nodes queued)' : '') + (paused ? ' · paused' : '');
      const set = (id, v, tone) => {
        const el = $(id);
        if (!el) return;
        el.querySelector('.stat-value').textContent = v;
        el.className = 'stat' + (tone ? ' stat-' + tone : '');
      };
      set('rt-s-conn', sim.fmt(S.C) + ' (' + sim.pct(S.C / S.total, 0) + ')', S.C / S.total > 0.97 ? 'good' : S.C / S.total > 0.85 ? 'warn' : 'bad');
      set('rt-s-pend', sim.fmt(S.D), S.D / S.total < 0.03 ? 'good' : 'warn');
      set('rt-s-zomb', sim.fmt(S.Z), S.Z / S.total < 0.01 ? 'good' : 'bad');
      set('rt-s-rec', sim.fmt(S.att) + ' (ok ' + sim.fmt(S.ok) + ')', S.att > p.auth ? 'bad' : '');
      set('rt-s-auth', sim.pct(S.authLoad, 0), S.authLoad > 1 ? 'bad' : S.authLoad > 0.7 ? 'warn' : 'good');
      set('rt-s-deliv', sim.pct(S.deliv, 1), S.deliv > 0.99 ? 'good' : S.deliv > 0.95 ? 'warn' : 'bad');
      set('rt-s-lat', sim.fmtMs(S.lat * 1000), S.lat < 0.3 ? 'good' : S.lat < 1 ? 'warn' : 'bad');
      set('rt-s-hb', sim.fmt(S.C / p.hb) + '/s', p.hb < 15 ? 'warn' : '');
      const mah = Math.min(200, (3600 / p.hb) * 0.25);
      set('rt-s-bat', mah.toFixed(0) + ' mAh/h (' + ((mah / 3500) * 100).toFixed(1) + '%/h)', mah > 60 ? 'bad' : mah > 20 ? 'warn' : 'good');
      $('rt-nodegrid').innerHTML = S.nodes
        .map((n) => {
          const z = zcount(n);
          const mem = ((n.conns + z) * MEM_PER_CONN) / NODE_MEM;
          return '<div class="rt-node ' + n.state + '"><b>' + n.name + '</b> <span class="muted">' + n.state + '</span><br>' +
            sim.fmt(n.conns) + ' conns' + (z > 1 ? ' <span class="bad">+' + sim.fmt(z) + ' zombie</span>' : '') +
            '<div class="rt-bar"><div style="width:' + Math.min(100, ((n.conns + z) / NODE_CAP) * 100) + '%;background:#3b82f6"></div></div>' +
            '<div class="rt-bar"><div style="width:' + Math.min(100, mem * 100) + '%;background:#a78bfa"></div></div>' +
            '<div class="rt-bar"><div style="width:' + Math.min(100, n.cpu * 100) + '%;background:' + (n.cpu > 0.85 ? '#ef4444' : '#f97316') + '"></div></div>' +
            '<span class="dim">mem ' + sim.fmtBytes((n.conns + z) * MEM_PER_CONN) + ' · cpu ' + Math.round(n.cpu * 100) + '%</span></div>';
        })
        .join('');
      sim.lineChart($('rt-chart'), {
        series: [
          { name: 'reconnect attempts/s', color: sim.colors.miss, data: S.hist.att },
          { name: 'successful/s', color: sim.colors.hit, data: S.hist.ok },
          { name: 'auth capacity', color: sim.colors.db, data: S.hist.att.map(() => p.auth) },
        ],
        yLabel: 'reconnects / s',
        xLabel: 'last 180 s',
      });
      sim.lineChart($('rt-chart2'), {
        series: [
          { name: 'auth load % (capped 400)', color: sim.colors.db, data: S.hist.auth },
          { name: 'offers delivered ≤15 s %', color: sim.colors.cache, data: S.hist.deliv },
        ],
        yMax: 400,
        fmtY: (v) => Math.round(v) + '%',
        xLabel: 'last 180 s',
      });
    }

    ['rt-clients', 'rt-nodes'].forEach((id) =>
      $(id).addEventListener('input', () => {
        labels();
        reset();
        render();
      })
    );
    ['rt-hb', 'rt-msg', 'rt-auth', 'rt-batch', 'rt-backoff', 'rt-drain', 'rt-ack'].forEach((id) =>
      $(id).addEventListener('input', () => {
        labels();
        if (id === 'rt-hb' && +$('rt-hb').value > NAT_TIMEOUT) log.log('Heartbeat ' + $('rt-hb').value + ' s exceeds carrier NAT idle timeout (90 s): idle connections will silently die', 'warn');
      })
    );
    $('rt-deploy').addEventListener('click', () => {
      if (S.deploy) return log.log('A deploy is already in progress', 'dim');
      S.deploy = { queue: S.nodes.map((_, i) => i), active: [], soak: 0 };
      const p = P();
      log.log('🚀 Rolling deploy started: batch=' + p.batch + ', draining=' + (p.drain ? 'ON' : 'OFF') + ', backoff=' + p.backoff, 'info');
    });
    $('rt-kill').addEventListener('click', () => {
      const up = S.nodes.filter((n) => n.state === 'up');
      if (!up.length) return;
      const n = up.reduce((a, b) => (b.conns > a.conns ? b : a));
      log.log('💥 ' + n.name + ' crashed with ' + sim.fmt(n.conns) + ' connections (no draining possible)', 'err');
      disconnect(n.conns, P());
      n.conns = 0;
      n.zombies = [];
      n.state = 'down';
      n.timer = 40;
    });
    $('rt-blip').addEventListener('click', () => {
      const p = P();
      let tot = 0;
      S.nodes.forEach((n) => {
        if (n.state !== 'up' && n.state !== 'draining') return;
        const k = n.conns * 0.3;
        n.conns -= k;
        n.zombies.push({ exp: S.t + Math.round(2.5 * p.hb), n: k * 0.6 });
        tot += k;
      });
      disconnect(tot, p);
      log.log('📶 Network blip: ' + sim.fmt(tot) + ' clients lost connectivity; ~60% left half-open sockets (zombies until ' + Math.round(2.5 * p.hb) + ' s heartbeat timeout)', 'warn');
    });
    $('rt-pause').addEventListener('click', () => {
      paused = !paused;
      $('rt-pause').textContent = paused ? '▶ Resume' : '⏸ Pause';
    });
    $('rt-reset').addEventListener('click', () => {
      reset();
      render();
    });
    labels();
    reset();
    render();
    ctx.interval(() => {
      if (paused || !S) return;
      tick();
      render();
    }, 100);
  }

  /* ------------------------------------------------------------------ */
  /* LAB 2 — protocol comparison                                          */
  /* ------------------------------------------------------------------ */
  function wireProtocols(root, ctx) {
    const $ = (id) => root.querySelector('#' + id);
    if (!$('pc-run')) return;
    const DUR = 600, WIN = 120, OFFER_TTL = 15, LOC_FRESH = 8, TAIL = 8;
    const NAMES = ['Short polling', 'Long polling', 'SSE', 'WebSocket', 'Push (APNs/FCM)'];
    const COLORS = ['#eab308', '#a78bfa', '#14b8a6', '#22c55e', '#ec4899'];
    let runs = 0, R = null, playT = 0, animating = false;

    function params() {
      return {
        poll: +$('pc-poll').value,
        rtt: +$('pc-rtt').value / 1000,
        flaky: +$('pc-flaky').value,
        offers: +$('pc-offers').value,
        bg: $('pc-bg').checked,
        resume: $('pc-resume').checked,
        mode: $('pc-mode').value,
      };
    }
    function labels() {
      const p = params();
      $('pc-poll-v').textContent = p.poll + ' s';
      $('pc-rtt-v').textContent = Math.round(p.rtt * 1000) + ' ms';
      $('pc-flaky-v').textContent = p.flaky;
      $('pc-offers-v').textContent = p.offers;
    }
    function radioHot(times) {
      const ts = times.slice().sort((a, b) => a - b);
      let on = 0, until = -1;
      ts.forEach((x) => {
        if (x > until) {
          on += TAIL;
        } else on += x + TAIL - until;
        until = x + TAIL;
      });
      return Math.min(1, on / DUR);
    }

    function simulate() {
      const p = params();
      const r = sim.rng(1000 + runs * 7919);
      const gauss = () => Math.sqrt(-2 * Math.log(1 - r())) * Math.cos(2 * Math.PI * r());
      const msgs = [];
      if (p.mode !== 'offers') for (let x = 1 + r() * 3; x < DUR; x += 4) msgs.push({ t: x, type: 'loc' });
      let x = 0;
      while (p.mode !== 'loc') {
        x += (-Math.log(1 - r()) * 60) / p.offers;
        if (x >= DUR) break;
        msgs.push({ t: x, type: 'offer' });
      }
      msgs.sort((a, b) => a.t - b.t);
      const outs = [];
      if (p.flaky > 0) {
        let y = 0;
        while (true) {
          y += (-Math.log(1 - r()) * DUR) / p.flaky;
          if (y >= DUR) break;
          const len = 3 + r() * 17;
          outs.push([y, y + len]);
          y += len + 1;
        }
      }
      const isDown = (q) => outs.some((o) => q >= o[0] && q < o[1]);
      const upAt = (q) => {
        for (const o of outs) if (q >= o[0] && q < o[1]) return o[1];
        return q;
      };
      const rtt = p.rtt;
      const blank = () => ({ out: msgs.map(() => null), req: 0, serverOps: 0, bytes: 0, ev: [], ticks: [], conns: 0 });

      // --- short polling
      const sp = blank();
      (function () {
        let i = 0;
        const phase = r() * p.poll;
        for (let q = phase; q < DUR; q += p.poll) {
          if (p.bg) continue;
          sp.req++;
          sp.ev.push(q);
          sp.ticks.push(q);
          sp.bytes += 1000;
          if (isDown(q) || isDown(q + rtt)) continue;
          const serverT = q + rtt / 2, arrive = q + rtt;
          const batch = [];
          while (i < msgs.length && msgs[i].t <= serverT) batch.push(i++);
          let lastLoc = -1;
          batch.forEach((k) => msgs[k].type === 'loc' && (lastLoc = k));
          batch.forEach((k) => {
            if (msgs[k].type === 'loc' && k !== lastLoc) sp.out[k] = { miss: 'coalesced (polled snapshot)' };
            else {
              sp.out[k] = { at: arrive };
              sp.bytes += 200;
            }
          });
        }
      })();

      // --- long polling (cursor-based, so resume is natural if enabled)
      const lp = blank();
      (function () {
        if (p.bg) return;
        let i = 0, cur = rtt / 2;
        lp.req++;
        let guard = 0;
        while (cur < DUR && guard++ < 20000) {
          const nextT = i < msgs.length ? msgs[i].t : Infinity;
          let respondAt = Math.max(cur, nextT);
          if (respondAt > cur + 30) {
            respondAt = cur + 30;
            if (isDown(respondAt)) {
              cur = upAt(respondAt) + 1.5 * rtt;
            } else {
              lp.ev.push(respondAt + rtt / 2);
              cur = respondAt + rtt;
            }
            lp.req++;
            lp.bytes += 1000;
            continue;
          }
          if (respondAt >= DUR) break;
          const batch = [];
          let j = i;
          while (j < msgs.length && msgs[j].t <= respondAt) batch.push(j++);
          if (isDown(respondAt) || isDown(respondAt + rtt / 2)) {
            if (!p.resume) {
              batch.forEach((k) => (lp.out[k] = { miss: 'lost in outage (no cursor)' }));
              i = j;
            }
            cur = upAt(Math.max(respondAt, respondAt + rtt / 2)) + 1.5 * rtt;
            lp.req++;
            lp.bytes += 1700;
            continue;
          }
          const at = respondAt + rtt / 2;
          batch.forEach((k) => (lp.out[k] = { at }));
          i = j;
          lp.ev.push(at);
          lp.ticks.push(at);
          lp.bytes += 1000 + 200 * batch.length;
          lp.req++;
          cur = respondAt + rtt;
        }
      })();

      // --- persistent stream (SSE / WebSocket)
      function persistent(kind) {
        const o = blank();
        if (p.bg) {
          msgs.forEach((m, k) => (o.out[k] = { miss: 'app suspended in background' }));
          return o;
        }
        const ready = [];
        let start = 2 * rtt;
        o.conns = 1;
        o.req++;
        o.bytes += 4000;
        outs.forEach((ou) => {
          ready.push([start, ou[0]]);
          start = ou[1] + r() * 1 + 2 * rtt;
          o.req++;
          o.conns++;
          o.bytes += 4000;
          o.ticks.push(start);
        });
        ready.push([start, DUR + 60]);
        const hbEvery = kind === 'sse' ? 15 : 25;
        ready.forEach((iv) => {
          for (let q = iv[0] + hbEvery; q < Math.min(iv[1], DUR); q += hbEvery) {
            o.ev.push(q);
            o.bytes += kind === 'sse' ? 10 : 12;
          }
          o.ev.push(iv[0]);
        });
        const lastLocBeforeReady = {};
        msgs.forEach((m, k) => {
          let iv = ready.find((v) => m.t >= v[0] && m.t < v[1]);
          if (iv && m.t + rtt / 2 < iv[1]) {
            const at = m.t + rtt / 2;
            o.out[k] = { at };
            o.ev.push(at);
            o.bytes += 200 + (kind === 'sse' ? 20 : 6);
            o.serverOps++;
            if (m.type === 'offer') {
              if (kind === 'sse') {
                o.req++;
                o.bytes += 900;
              } else o.bytes += 20;
            }
            return;
          }
          if (!p.resume) {
            o.out[k] = { miss: iv ? 'written into dead socket (half-open)' : 'sent while disconnected' };
            return;
          }
          const nextReady = ready.find((v) => v[0] > m.t);
          if (!nextReady) {
            o.out[k] = { miss: 'never reconnected' };
            return;
          }
          const at = nextReady[0] + rtt / 2;
          if (m.type === 'loc') {
            const key = nextReady[0];
            if (lastLocBeforeReady[key] != null) o.out[lastLocBeforeReady[key]] = { miss: 'coalesced on replay' };
            lastLocBeforeReady[key] = k;
          }
          o.out[k] = { at, replay: true };
          o.bytes += 220;
          o.serverOps++;
        });
        return o;
      }
      const sse = persistent('sse');
      const ws = persistent('ws');

      // --- mobile push
      const pu = blank();
      (function () {
        let lastLocPush = -1e9;
        let pendingWhileDown = null;
        msgs.forEach((m, k) => {
          if (m.type === 'loc') {
            if (m.t - lastLocPush < 10) {
              pu.out[k] = { miss: 'throttled / collapsed by provider' };
              return;
            }
            lastLocPush = m.t;
          }
          pu.serverOps++;
          if (r() < 0.02) {
            pu.out[k] = { miss: 'dropped by provider' };
            return;
          }
          let lat = r() < 0.03 ? 10 + r() * 50 : Math.exp(Math.log(0.8) + 0.6 * gauss());
          let at = m.t + lat;
          if (isDown(at)) {
            if (pendingWhileDown && pendingWhileDown.end === upAt(at)) pu.out[pendingWhileDown.k] = { miss: 'replaced: provider stores 1 pending per app while offline' };
            pendingWhileDown = { k, end: upAt(at) };
            at = upAt(at) + Math.exp(Math.log(0.8) + 0.5 * gauss());
          }
          pu.out[k] = { at };
          pu.ev.push(at);
          pu.bytes += 400;
        });
      })();

      const res = [sp, lp, sse, ws, pu].map((o) => {
        let offN = 0, offOk = 0, locN = 0, locOk = 0;
        const lats = [];
        msgs.forEach((m, k) => {
          const d = o.out[k];
          if (d && d.at != null) {
            const lat = d.at - m.t;
            if (m.type === 'offer' && lat > OFFER_TTL) o.out[k] = { miss: 'offer expired (' + lat.toFixed(1) + ' s)', at: d.at };
            if (m.type === 'loc' && lat > LOC_FRESH) o.out[k] = { miss: 'stale location (' + lat.toFixed(1) + ' s)', at: d.at };
          } else if (!d) o.out[k] = { miss: 'never delivered' };
          const e = o.out[k];
          if (m.type === 'offer') {
            offN++;
            if (!e.miss) {
              offOk++;
              lats.push(e.at - m.t);
            }
          } else {
            locN++;
            if (!e.miss) locOk++;
          }
        });
        lats.sort((a, b) => a - b);
        const q = (f) => (lats.length ? lats[Math.min(lats.length - 1, Math.floor(f * lats.length))] : NaN);
        return Object.assign(o, {
          offN, offOk, locN, locOk, p50: q(0.5), p95: q(0.95),
          reqPerM: ((o.req + o.serverOps) / DUR) * 1e6,
          httpPerM: (o.req / DUR) * 1e6,
          kbMin: (o.bytes / DUR) * 60 / 1024,
          radio: radioHot(o.ev),
        });
      });
      return { msgs, outs, res, p };
    }

    function table() {
      const rows = R.res.map((o, i) => [
        '<b style="color:' + COLORS[i] + '">' + NAMES[i] + '</b>',
        isNaN(o.p50) ? '—' : sim.fmtMs(o.p50 * 1000) + ' / ' + sim.fmtMs(o.p95 * 1000),
        o.offN ? '<span class="' + (o.offOk / o.offN > 0.98 ? 'good' : 'bad') + '">' + sim.pct(1 - o.offOk / o.offN, 0) + '</span>' : '—',
        o.locN ? '<span class="' + (o.locOk / o.locN > 0.9 ? 'good' : 'warn') + '">' + sim.pct(o.locOk / o.locN, 0) + '</span>' : '—',
        sim.fmt(o.httpPerM) + '/s',
        sim.fmt(o.reqPerM) + '/s',
        o.kbMin.toFixed(1) + ' KB',
        '<span class="' + (o.radio > 0.6 ? 'bad' : o.radio > 0.3 ? 'warn' : 'good') + '">' + sim.pct(o.radio, 0) + '</span>',
      ]);
      $('pc-table').innerHTML = '<div class="pc-table">' + c.table(
        ['Protocol', 'Offer latency p50 / p95', 'Offers missed', 'Locations fresh (≤8 s)', 'Client HTTP req/s per 1M', 'Server ops/s per 1M (req + frames + push sends)', 'Data / min', 'Radio hot (battery)'],
        rows
      ) + '</div>';
      sim.barChart($('pc-bars'), {
        labels: ['Polling', 'Long poll', 'SSE', 'WebSocket', 'Push'],
        values: R.res.map((o) => o.httpPerM),
        colors: COLORS,
        fmt: (v) => sim.fmt(v),
      });
    }

    function draw() {
      const cv = $('pc-canvas');
      const pc = sim.prepCanvas(cv);
      if (!pc || !R) return;
      const { ctx: g, w, h } = pc;
      const left = 110, top = 18, laneH = (h - top - 10) / 6;
      const X = (t) => left + (t / WIN) * (w - left - 10);
      g.font = '11px ui-monospace, monospace';
      R.outs.forEach((o) => {
        if (o[0] > WIN) return;
        g.fillStyle = '#334155aa';
        g.fillRect(X(o[0]), top, X(Math.min(WIN, o[1])) - X(o[0]), h - top - 10);
      });
      g.fillStyle = '#94a3b8';
      g.fillText('server events', 4, top + laneH / 2 + 4);
      R.msgs.forEach((m) => {
        if (m.t > Math.min(WIN, playT)) return;
        g.fillStyle = m.type === 'offer' ? '#f97316' : '#3b82f6';
        g.fillRect(X(m.t) - 1, top + 4, m.type === 'offer' ? 3 : 2, laneH - 8);
      });
      R.res.forEach((o, li) => {
        const y0 = top + laneH * (li + 1);
        g.strokeStyle = '#1e293b';
        g.beginPath();
        g.moveTo(left, y0);
        g.lineTo(w - 10, y0);
        g.stroke();
        g.fillStyle = COLORS[li];
        g.fillText(NAMES[li], 4, y0 + laneH / 2 + 4);
        g.fillStyle = '#475569';
        o.ticks.forEach((tk) => {
          if (tk <= Math.min(WIN, playT)) g.fillRect(X(tk), y0 + laneH - 5, 1, 4);
        });
        R.msgs.forEach((m, k) => {
          if (m.t > WIN) return;
          const e = o.out[k];
          if (e.miss) {
            if (m.t > playT) return;
            const xx = X(m.t), yy = y0 + laneH / 2;
            g.strokeStyle = '#ef4444';
            g.lineWidth = 1.5;
            g.beginPath();
            g.moveTo(xx - 3, yy - 3);
            g.lineTo(xx + 3, yy + 3);
            g.moveTo(xx + 3, yy - 3);
            g.lineTo(xx - 3, yy + 3);
            g.stroke();
            g.lineWidth = 1;
            return;
          }
          if (e.at > playT || e.at > WIN) return;
          const col = m.type === 'offer' ? '#f97316' : '#3b82f6';
          g.strokeStyle = col + '88';
          g.beginPath();
          g.moveTo(X(m.t), y0 + 3);
          g.lineTo(X(e.at), y0 + laneH / 2);
          g.stroke();
          g.fillStyle = col;
          g.beginPath();
          g.arc(X(e.at), y0 + laneH / 2, m.type === 'offer' ? 3.5 : 2.2, 0, Math.PI * 2);
          g.fill();
        });
      });
      g.strokeStyle = '#e2e8f0';
      g.beginPath();
      g.moveTo(X(Math.min(WIN, playT)), top);
      g.lineTo(X(Math.min(WIN, playT)), h - 10);
      g.stroke();
      g.fillStyle = '#64748b';
      for (let s = 0; s <= WIN; s += 20) g.fillText(s + 's', X(s) - 8, 12);
    }

    function run() {
      runs++;
      R = simulate();
      table();
      playT = 0;
      animating = true;
    }
    ['pc-poll', 'pc-rtt', 'pc-flaky', 'pc-offers'].forEach((id) => $(id).addEventListener('input', labels));
    $('pc-run').addEventListener('click', run);
    ['pc-bg', 'pc-resume', 'pc-mode'].forEach((id) => $(id).addEventListener('change', run));
    labels();
    run();
    let last = 0;
    ctx.raf((ts) => {
      const dt = last ? Math.min(0.1, (ts - last) / 1000) : 0;
      last = ts;
      if (!animating) return;
      playT += dt * 15;
      if (playT >= WIN) {
        playT = WIN;
        animating = false;
      }
      draw();
    });
  }

  CA.register({
    id: 'realtime-communication',
    section: 'core',
    order: 120,
    title: 'Real-Time Communication: Millions of Live Connections',
    level: 'Expert',
    minutes: 45,
    labs: 2,
    tags: ['websocket', 'sse', 'grpc', 'quic', 'push', 'ramen', 'gateway', 'reconnect storm', 'heartbeat', 'apns', 'fcm'],
    summary: 'Push offers to drivers in under a second and stream live locations to riders over millions of flaky mobile connections: gateways, registries, acks, priorities, heartbeats, and surviving reconnect storms.',
    render(root, ctx) {
      root.innerHTML = partIntro() + partProtocols() + partGateway() + partOps() + partLab1() + partScenarios() + partEnd();
      wireProtocols(root, ctx);
      wireGateway(root, ctx);
    },
  });
})();
