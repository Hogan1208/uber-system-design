(function () {
  const { c, sim } = CA;
  const P = {}; // HTML parts, assembled in render()

  P.style = `<style>
    .m-multi-region-failover .mr-legend { display:flex; flex-wrap:wrap; gap:10px; font-size:.82em; color:var(--muted); margin:6px 0; }
    .m-multi-region-failover .mr-legend i { display:inline-block; width:10px; height:10px; border-radius:2px; margin-right:4px; vertical-align:middle; }
    .m-multi-region-failover .mr-clock { font-family:var(--mono); font-size:1.05em; color:var(--text); }
    .m-multi-region-failover .mr-regions { display:grid; grid-template-columns:repeat(4,1fr); gap:8px; margin:8px 0; }
    .m-multi-region-failover .mr-reg { padding:8px; border-radius:8px; border:2px solid var(--border); background:var(--bg2); font-size:.82em; }
    .m-multi-region-failover .mr-reg.down { border-color:var(--bad); opacity:.75; }
    .m-multi-region-failover .mr-reg.hot { border-color:var(--warn); }
    .m-multi-region-failover .mr-reg b { font-family:var(--mono); }
    .m-multi-region-failover .mr-reg .meter { margin-top:4px; }
    .m-multi-region-failover .mr-cellgrid { display:flex; flex-wrap:wrap; gap:3px; margin:8px 0; }
    .m-multi-region-failover .mr-cell { width:22px; height:22px; border-radius:4px; background:#14532d; border:1px solid #166534; font-size:9px; display:flex; align-items:center; justify-content:center; color:#bbf7d0; }
    .m-multi-region-failover .mr-cell.dead { background:#7f1d1d; border-color:#ef4444; color:#fecaca; }
    .m-multi-region-failover .mr-cell.hot { background:#713f12; border-color:#eab308; color:#fde68a; }
    @media (max-width: 900px) { .m-multi-region-failover .mr-regions { grid-template-columns:repeat(2,1fr); } }
  </style>`;

  /* ------------------------------------------------------------------ */
  P.why = `
  <h2>Why go multi-region at all?</h2>
  <p>A single region (one cloud region or one owned datacenter "zone pair") can comfortably run Uber's whole
  stack at modest scale — the earlier modules got us to hundreds of thousands of requests per second in one place.
  You go multi-region for four reasons, and a staff candidate names <b>which one is driving each decision</b>,
  because they push the design in different directions:</p>
  ${c.table(
    ['Driver', 'What it demands', 'What it does NOT demand'],
    [
      [
        '<b>Availability</b> (survive a region loss)',
        'A second region with enough <i>spare capacity</i> to absorb the failed one, replicated state, a tested failover path.',
        'Serving a city from two regions simultaneously. Active-passive per city is enough.',
      ],
      [
        '<b>Latency</b>',
        'Compute near users. The driver app sends a GPS ping every ~4 s and the rider waits on a match; 150–250 ms of trans-oceanic RTT per hop is felt.',
        'Global strong consistency — the opposite: you want each city served locally.',
      ],
      [
        '<b>Data residency</b> (GDPR, Russia/China-style localisation laws, India data rules)',
        'Certain PII and trip data stored/processed in-jurisdiction; controls on cross-border replication.',
        'That <i>everything</i> stays in-country — usually only specific classes of personal data.',
      ],
      [
        '<b>Blast radius</b>',
        'Isolation boundaries (regions, then cells) so a bad deploy, poison message or overload hits 5% of users, not 100%.',
        'More regions per se — cells inside a region give most of this benefit more cheaply.',
      ],
    ]
  )}
  ${c.callout(
    'key',
    'The ride-hailing gift: geography partitions the hot path',
    `A rider in São Paulo is matched only with drivers in São Paulo. The supply index, the demand/surge aggregates,
    the dispatch state and the active trips of a city <b>never need to be read from another continent</b>. That single
    property is why Uber-style systems can go active-active across regions <i>without</i> a globally consistent database
    on the hot path: every city has a <b>home region</b> that owns its real-time state, and other regions only hold
    replicas for failover. Contrast with a social network, where one post fans out globally.`
  )}
  ${c.stats([
    { label: 'Intra-region RTT (AZ↔AZ)', value: '0.5–2 ms' },
    { label: 'US-East ↔ US-West RTT', value: '~60–70 ms' },
    { label: 'US-East ↔ EU-West RTT', value: '~70–90 ms' },
    { label: 'EU ↔ South America RTT', value: '~180–200 ms' },
    { label: 'Typical async repl. lag', value: '100 ms – few s', tone: 'warn' },
  ])}
  <p class="small muted">RTTs are typical public-cloud figures (speed of light in fibre ≈ 200 km/ms, plus routing); treat them as
  order-of-magnitude estimates. The point: a synchronous cross-region commit costs <b>at least one RTT</b>, so 70–200 ms per write —
  unacceptable for a 1 Hz location stream, tolerable for a once-per-trip payment authorisation.</p>
  `;

  /* ------------------------------------------------------------------ */
  P.dialogue = `
  <h2>The interview conversation</h2>
  <p>This is how the multi-region part of an Uber interview typically unfolds — usually at minute 35–45, after the
  single-region design is on the board. Read it actively: before each candidate answer, pause and answer yourself.</p>
  ${c.dialogue(
    [
      { who: 'i', text: 'Your design runs in one region. Leadership says we must survive the loss of an entire region. What changes?' },
      {
        who: 'bad',
        text: 'We deploy the same stack in two regions behind a global load balancer, use a multi-master database so both can write, and DNS will fail over automatically.',
      },
      {
        who: 'note',
        text: 'Every clause hides a problem: multi-master on trip state means write conflicts on the same trip; "DNS fails over" ignores TTLs and resolver caching (minutes to hours); nothing about capacity, in-flight trips, or what data must be consistent.',
      },
      {
        who: 'c',
        text: `First I'd classify the data, because the answer differs per class. (1) <b>City-local real-time state</b> — driver locations,
        supply index, dispatch offers, active trips, surge aggregates. It's naturally partitioned by city, high write rate
        (~1.25M location writes/s at peak in my estimate), and short-lived. (2) <b>Global, slowly changing data</b> — accounts,
        payment instruments, ratings, documents. Low write rate, read everywhere. (3) <b>Money</b> — the ledger. Low rate but must never
        be lost or double-applied. Then the topology: <b>every city gets a home region</b>, the edge routes by city, and each region is
        active for its own cities and standby for others. So the system is active-active globally, active-passive per city.`,
      },
      {
        who: 'good',
        text: 'Starts from data classification, not boxes. Introduces "home region per city", which avoids cross-region write conflicts on the hot path by construction.',
      },
      { who: 'i', text: 'How does a request from a rider in Paris reach eu-west and not us-east?' },
      {
        who: 'c',
        text: `Anycast or GeoDNS gets the TCP/TLS connection to the nearest edge PoP. The edge (API gateway) resolves the request's city —
        from the lat/lng in the request mapped to an H3 cell → city id, or from the session's last city — and looks up a
        <b>city→region routing table</b> that's pushed to every edge node from a strongly consistent config store (versioned, with an
        epoch). The edge then forwards over the private backbone to the home region. DNS only gets you to an edge; it is never the
        failover mechanism, because I can't control resolver caches. Changing a city's home is a config flip that propagates in seconds.`,
      },
      { who: 'i', text: 'Region eu-west goes dark at 21:00 on a Friday. Walk me through the next 10 minutes.' },
      {
        who: 'c',
        text: `t+0–60 s: <b>detect</b> — synthetic probes from other regions and edge error-rate on eu-west both trip. I require two
        independent signals to avoid failing over on a monitoring glitch. t+1–3 min: <b>decide</b> — for a full-region black-out
        I'd automate the decision with a human veto window, because a 20-minute human decision on a Friday night is 20 minutes of
        zero rides in every European city. t+3 min: <b>route</b> — flip the city→region map for eu-west's cities to the designated
        failover region(s); edges converge in seconds. t+3–5 min: <b>promote</b> — the replicas of eu-west's city-local state in the
        target become writable for those cities, with a new <b>ownership epoch</b> so any zombie writes from eu-west are rejected.
        t+5–10 min: <b>recover in-flight trips and reconcile</b> — the target rebuilds the supply index within one GPS interval
        (drivers re-send location every ~4 s, so location state self-heals), active trips come from the replica plus whatever the
        phones replay, and anything inside the replication-lag window is reconciled when eu-west returns.`,
      },
      {
        who: 'good',
        text: 'Timeline with explicit phases, numbers, and the key insight that location state is soft state that self-heals in one ping interval — so only trips and money need careful handling.',
      },
      { who: 'i', text: "Replication is async. You just lost the last two seconds of trip updates. A rider was dropped off one second before the failure. What happens?" },
      {
        who: 'c',
        text: `In the new region that trip still looks "on trip". Three defences. First, the <b>client is a source of truth too</b>: both apps
        hold the current trip state; on reconnect they send their last known state + sequence number and the server takes the
        max-sequence version — Uber publicly described (around 2015–16) having driver phones hold an encrypted copy of trip state
        precisely so a backup datacenter could reconstruct it. Second, <b>idempotent, sequence-numbered transitions</b>: "end trip
        seq=7" replayed twice is harmless. Third, <b>money is behind a separate, synchronously-replicated or single-writer ledger</b>
        with idempotency keys — so even if trip state is rebuilt, the charge happens exactly once, keyed by trip_id.`,
      },
      { who: 'i', text: 'Why not just make trip state synchronously replicated and avoid all this?' },
      {
        who: 'c',
        text: `Cost per write is one cross-region RTT, 70–200 ms, on every trip transition and — worse — it couples the availability of
        eu-west to the health of the link and the other region: a slow WAN makes eu-west slow even when nothing failed. Trip
        transitions are ~10 per trip, so it's affordable for <i>transitions</i> but not for the 1 Hz location stream. A reasonable middle
        ground: sync-replicate trip <i>transitions</i> to a second <b>zone</b> in the same region (≈1 ms), async to the remote region,
        and use the phone as the cross-region backup. That covers zone loss with RPO≈0 and region loss with RPO≈seconds recovered
        from devices.`,
      },
      { who: 'i', text: "Okay. Failover target is us-east. It's Friday 21:00 in Europe, 15:00 in New York. Do you have the capacity?" },
      {
        who: 'c',
        text: `That's the real question. If each region runs at 70% of capacity at its own peak, us-east has 30% headroom, and Europe's
        evening peak can be as big as us-east's afternoon. So no — unless I planned for it. Two fixes: <b>N+1 capacity</b>: with N regions
        each must run at ≤ (N−1)/N of capacity at the <i>global</i> coincident peak — for 4 regions that's 75%. And <b>spread the failed
        region across all survivors</b> instead of one buddy: each city of eu-west goes to the region with the most spare capacity,
        cell by cell. Plus degrade gracefully: shed fare-estimate and nearby-cars traffic first, protect in-progress trips.`,
      },
      {
        who: 'good',
        text: 'Turns a correctness question into a capacity question — this is where most candidates stop thinking. Quantifies headroom and proposes spreading load + priority shedding.',
      },
      { who: 'i', text: 'Last one: what single component would take down all regions at once in your design?' },
      {
        who: 'c',
        text: `Anything global on the request path: the auth/token service if tokens are validated online, the global config/routing
        store if edges can't start without it, the user-profile store if it's a single-writer primary, and the deploy pipeline itself
        (a bad config pushed everywhere at once). Mitigations: tokens verifiable locally (signed JWT-like with cached keys), edges keep
        last-known-good routing table and fail static, per-region read replicas of global data, and deploys/config rollouts staged
        region by region with automated rollback.`,
      },
    ],
    'Mock: "Survive a region failure" (≈12 minutes of a 60-minute interview)'
  )}
  ${c.callout(
    'tip',
    'What the interviewer is scoring here',
    `<ul><li><b>Data classification</b> before topology.</li><li><b>RPO/RTO numbers</b> per data class.</li>
    <li><b>Capacity</b> to absorb failover (headroom math), not just "we have a backup".</li>
    <li><b>Correctness under failover</b>: in-flight trips, double charges, split brain, epochs/fencing.</li>
    <li><b>Hidden global dependencies</b> and how you test failover (game days).</li></ul>`
  )}
  `;

  /* ------------------------------------------------------------------ */
  P.classify = `
  <h2>Data classification: what lives where</h2>
  <p>The single most useful table in a multi-region discussion. Each row gets its own replication mode, its own RPO/RTO and its
  own failover behaviour. If you only remember one thing from this module, remember to draw this table on the whiteboard.</p>
  ${c.table(
    ['Class', 'Examples', 'Write rate (peak, est.)', 'Ownership', 'Replication', 'RPO / RTO target', 'On failover'],
    [
      [
        '<b>Soft real-time state</b>',
        'Driver locations, supply index (H3 → drivers), online/offline status',
        '~1M+ writes/s globally',
        'Home region of the city',
        '<b>None</b> or best-effort stream; rebuilt from clients',
        'RPO = n/a (re-sent every ~4 s) · RTO ≈ one ping interval after routing flips',
        'Target region rebuilds index from incoming pings; ~5–10 s of degraded matching',
      ],
      [
        '<b>City-local durable state</b>',
        'Active trips, dispatch offers, trip state machine, surge multipliers',
        '~10–50K writes/s',
        'Home region (single writer per city)',
        'Sync to a 2nd AZ in-region; <b>async</b> to failover region',
        'RPO: seconds (lag), recoverable from phones · RTO: 1–5 min',
        'Promote replica with new epoch; merge phone-held state; reconcile on failback',
      ],
      [
        '<b>Global reference data</b>',
        'Users, payment instruments (tokens), driver documents, ratings, promotions',
        '~1–5K writes/s, 100K+ reads/s',
        'One primary per record (often per user\'s home region)',
        'Async to all regions; reads served locally',
        'RPO: seconds · RTO: reads unaffected; writes may pause',
        'Reads continue from local replica; writes for records homed in failed region queue or are re-homed',
      ],
      [
        '<b>Money</b>',
        'Ledger entries, payment authorisations/captures, payouts',
        '~1–3K writes/s',
        'Single writer per account (or per region shard)',
        '<b>Synchronous</b> (quorum across AZs; optionally cross-region quorum)',
        'RPO = 0 · RTO: minutes; correctness &gt; availability',
        'Pause/queue new charges rather than risk double-spend; idempotency keys make retries safe',
      ],
      [
        '<b>Analytics / events</b>',
        'Kafka topics for logging, ML features, billing exports',
        '10M+ msgs/s',
        'Produced locally',
        'Async mirroring (e.g. MirrorMaker / uReplicator) to aggregate clusters',
        'RPO: minutes acceptable · RTO: hours acceptable',
        'Buffered at producer/local cluster; replicated when link recovers',
      ],
    ]
  )}
  ${c.callout(
    'warn',
    'The trap: one replication mode for everything',
    `Choosing "async everywhere" loses money-relevant writes; choosing "sync everywhere" puts a 70–200 ms WAN RTT on the 1 Hz
    location stream and makes every region's availability depend on its peer. Mixed-mode replication is not complexity for its own
    sake — it is the direct consequence of the table above.`
  )}
  ${c.diagram(
    `
                        ┌──────────── Anycast / GeoDNS → nearest edge PoP ────────────┐
                        │                                                             │
   rider/driver app ──► EDGE GATEWAY ── resolve city (H3 cell → city_id) ──► city→region table (epoch 4182)
                                                │
          ┌─────────────────────────────────────┼──────────────────────────────────────┐
          ▼                                     ▼                                      ▼
   ┌─────────────── us-east ───────────┐ ┌────────────── eu-west ──────────────┐ ┌──── sa-east ────┐
   │ OWNER: NYC, CHI, TOR              │ │ OWNER: LON, PAR, AMS                │ │ OWNER: SAO, MEX │
   │  supply idx · dispatch · trips    │ │  supply idx · dispatch · trips      │ │   ...           │
   │ REPLICA (standby) for: LON, PAR   │ │ REPLICA (standby) for: NYC, SAO     │ │ REPLICA for ... │
   │ global data: local read replica   │ │ global data: local read replica     │ │                 │
   │ ledger shard(s): sync quorum      │ │ ledger shard(s): sync quorum        │ │                 │
   └───────────────────────────────────┘ └─────────────────────────────────────┘ └─────────────────┘
            ▲  async trip-state replication (lag 100 ms–2 s) ─────────────┘
    `,
    'Active-active globally, active-passive per city. Each region owns a disjoint set of cities and holds standby replicas for others.'
  )}
  `;

  /* ------------------------------------------------------------------ */
  P.routing = `
  <h2>Home-region routing at the edge</h2>
  <p>The routing decision must be (a) made <b>once</b>, as early as possible, (b) <b>consistent</b> across all edge nodes, and
  (c) <b>changeable in seconds</b>. That rules out DNS as the primary mechanism (TTL + resolver caching = minutes to hours
  of stragglers) and points to a versioned routing table pushed to the edge.</p>
  ${c.steps([
    { title: 'Connect to the nearest edge', html: 'Anycast IP or latency-based GeoDNS → nearest PoP terminates TLS (saves 2–3 RTTs of handshake vs terminating in a distant region).' },
    { title: 'Resolve the city', html: 'From request lat/lng → H3 res-7 cell → <code>city_id</code> via an in-memory polygon/cell map (~1 µs lookup). Fallback: the city in the session token, then the user\'s home city.' },
    { title: 'Look up the owner region', html: '<code>city_id → {region, epoch}</code> from a table replicated from a strongly consistent store (etcd/ZooKeeper-like) to every edge; cached, versioned, last-known-good kept on disk.' },
    { title: 'Forward with the epoch', html: 'The edge stamps <code>X-Owner-Epoch: 4182</code> on the request. Regional services reject writes whose epoch is older than their own view → protects against stale edges during a flip.' },
    { title: 'Sticky for the trip', html: 'A trip is pinned to the region that created it (the trip id encodes the region). If the city moves mid-trip (failover), the edge follows the new owner and the new owner adopts the trip.' },
  ])}
  ${c.code(
    `
# city-routing.yaml — the single source of truth for ownership (stored in a CP config store, pushed to edges)
version: 4182                      # monotonically increasing epoch; every change bumps it
default_failover_policy: spread    # spread | buddy
regions:
  us-east: { state: active,   capacity_units: 1400, evac_priority: 1 }
  us-west: { state: active,   capacity_units: 1100 }
  eu-west: { state: draining, capacity_units: 1200 }   # being evacuated (drill)
  sa-east: { state: active,   capacity_units: 900  }
cities:
  - { id: 1,   name: san_francisco, home: us-west, failover: [us-east, sa-east] }
  - { id: 5,   name: new_york,      home: us-east, failover: [us-west] }
  - { id: 89,  name: london,        home: us-east, failover: [eu-west], note: "evacuated 2026-10-30T20:59Z drill" }
  - { id: 458, name: sao_paulo,     home: sa-east, failover: [us-east], residency: br-lgpd }
    `,
    { lang: 'yaml', title: 'city→region routing table (illustrative)' }
  )}
  ${c.code(
    `
// Edge: route a request to its city's owner region. Fail static: if the config store is unreachable,
// keep serving with the last-known-good table rather than refusing traffic.
type Route struct {
    Region string
    Epoch  uint64
}

func (e *Edge) Route(req *Request) (Route, error) {
    cityID, ok := e.geo.CityForLatLng(req.Lat, req.Lng) // H3 cell -> city, in-memory
    if !ok {
        cityID = req.Session.LastCityID
    }
    tbl := e.table.Load() // atomic pointer to immutable snapshot (never nil: loaded from disk at boot)
    owner, ok := tbl.Owner[cityID]
    if !ok {
        return Route{}, ErrUnknownCity
    }
    if e.health.RegionDown(owner.Region) && tbl.Policy == AutoFailover {
        // edge-local emergency override only for READS; writes wait for the epoch flip to avoid split brain
        if req.IsReadOnly() {
            return Route{Region: owner.Failover[0], Epoch: tbl.Version}, nil
        }
    }
    return Route{Region: owner.Region, Epoch: tbl.Version}, nil
}
    `,
    { lang: 'go', title: 'edge/route.go' }
  )}
  ${c.callout(
    'info',
    'Why not let each region decide independently?',
    `If eu-west and us-east each decide "I own London" based on their own health checks, a network partition between them
    produces two owners — split brain. Ownership must be decided by a <b>single, strongly consistent authority</b> (a quorum-based
    config store whose quorum spans ≥3 regions), and enforced at the data layer with epochs. The edge only <i>reads</i> it.`
  )}
  `;

  /* ------------------------------------------------------------------ */
  P.topologies = `
  <h2>Active-passive vs active-active (and what Uber-style systems actually do)</h2>
  ${c.table(
    ['Topology', 'How it works', 'RTO', 'Cost', 'Main risk'],
    [
      ['<b>Cold standby</b>', 'Backups + IaC; rebuild region on disaster', 'Hours–days', '~1.1×', 'Never tested; restore takes longer than anyone believes'],
      ['<b>Warm standby (active-passive)</b>', 'Second region runs scaled-down, replicas warm; scale up on failover', '10–60 min', '~1.3–1.5×', 'Scale-up during a crisis competes with everyone else for capacity; caches cold'],
      ['<b>Hot standby</b>', 'Second region fully sized, idle', '1–5 min', '2×', 'Expensive; idle capacity rots (config drift) unless exercised'],
      ['<b>Active-active, partitioned (home region per city)</b>', 'Every region serves its own cities and is standby for others', '1–5 min', '~N/(N−1)×', 'Headroom math, ownership flips, cross-region reconcile'],
      ['<b>Active-active, same key writable everywhere</b>', 'Multi-master with conflict resolution (CRDT/LWW)', '~0 (no failover)', '~N/(N−1)×', 'Conflicts on trip state are semantically unresolvable (two drivers assigned)'],
    ]
  )}
  <p>Uber's publicly described evolution moved from a primary/backup datacenter arrangement in its early years toward
  multiple active regions and later toward finer-grained isolation. The architecture you should propose in an interview is
  the <b>partitioned active-active</b> row: it buys the RTO of hot standby at ~N/(N−1) cost, and avoids multi-master conflicts
  because <b>a given city has exactly one writer at a time</b>.</p>
  ${c.proscons(
    [
      'No write conflicts on the hot path: single owner per city at any instant.',
      'All regions serve real traffic → standby code paths are exercised daily (no rot).',
      'Latency: each city served from its closest region.',
      'Failover is a routing + promotion operation, not a rebuild.',
    ],
    [
      'Each region needs headroom to absorb a peer (25–50% extra capacity).',
      'Async replication → RPO of seconds for city-local durable state; needs client-assisted recovery.',
      'Ownership flips need fencing (epochs) to avoid split brain.',
      'Global data still needs a primary per record → writes for that data have a home too.',
    ]
  )}
  `;

  /* ------------------------------------------------------------------ */
  P.replication = `
  <h2>Cross-region replication, RPO and RTO — with numbers</h2>
  <p><b>RPO</b> (recovery point objective) = how much acknowledged data you may lose. <b>RTO</b> (recovery time objective) = how
  long until service is restored. For async replication, RPO ≈ replication lag at the instant of failure; it is not a constant —
  it spikes when the WAN is congested or the replica applies slowly, which is exactly when regions tend to fail.</p>
  ${c.code(
    `
Assumptions (estimates for a large ride-hailing deployment):
  active trips at peak, one region          : 300,000
  trip-state writes per active trip         : 1 transition / ~90 s  + 1 waypoint batch / 10 s
  -> durable trip writes/s in the region    : 300k * (1/90 + 1/10) ≈ 33,000 writes/s
  typical async lag                         : 200 ms   (p99 under load: 2 s)

Writes in flight at failure (= potential loss):
  typical : 33,000 * 0.2  ≈   6,600 writes  (≈ 0.02 per trip — mostly waypoints)
  p99 lag : 33,000 * 2.0  ≈  66,000 writes
  transitions lost at p99 : 300k/90 * 2 ≈ 6,700 trip transitions  (accept/arrive/start/END)

=> ~6,700 trips whose state is wrong after a region loss at a bad moment.
   Each END lost = a rider not charged or charged late; each ACCEPT lost = a driver the system thinks is free.
   This is why RPO "seconds" is not "harmless": it must be repaired by client replay + reconciliation.
    `,
    { lang: 'text', title: 'RPO back-of-envelope' }
  )}
  ${c.table(
    ['Mechanism', 'Typical lag', 'Notes'],
    [
      ['MySQL async binlog replication cross-region', '100 ms – seconds', 'Single-threaded apply historically a bottleneck; parallel replication (by schema/logical clock) helps'],
      ['MySQL semi-sync (in-region AZ)', '+0.5–2 ms per commit', 'At least one replica has the event in its relay log before ack'],
      ['Kafka cross-cluster mirroring (MirrorMaker 2 / uReplicator-style)', 'seconds', 'Offsets differ between clusters → consumers need offset translation on failover'],
      ['Cassandra/Dynamo multi-DC (LOCAL_QUORUM writes)', '~RTT + apply', 'Remote DC converges asynchronously; EACH_QUORUM = sync but pays WAN RTT'],
      ['Spanner/CockroachDB-style consensus across regions', '0 (sync)', 'Every write pays ≥1 cross-region RTT for majority; good for ledger-class data'],
    ]
  )}
  ${c.callout(
    'key',
    'RTO is dominated by the decision, not the mechanics',
    `Flipping a routing table takes seconds; promoting replicas takes seconds to a minute. What makes real RTOs 30–60 minutes
    is <b>detection ambiguity and human decision time</b> ("is it really down? who approves?"). Staff answer: pre-agree the
    criteria, automate the decision for unambiguous full-region loss, keep a human in the loop for partial/gray failures, and
    rehearse it so the runbook is muscle memory.`
  )}
  `;

  /* ------------------------------------------------------------------ */
  P.procedure = `
  <h2>The failover procedure, step by step</h2>
  <p>A failover is a <b>distributed state machine</b>, not a button. Write it as one, with explicit states and who moves it
  forward. This is the runbook a staff engineer would own:</p>
  ${c.steps([
    {
      title: '1 · Detect (target: ≤ 60 s)',
      html: `Signals from <b>outside</b> the failing region: synthetic "request a ride" probes from the other 3 regions, edge 5xx
      and timeout ratio for that region, loss of heartbeats from the region's control plane. Require ≥2 independent signals
      (e.g. probe failures from 2 regions <i>and</i> edge error ratio &gt; 50% for 3 consecutive 10 s windows). Inside-region
      monitoring is useless here — it died with the region.`,
    },
    {
      title: '2 · Decide (automated vs human)',
      html: `<b>Automate</b> unambiguous full black-outs (all signals red, region unreachable): failover starts after a 60–120 s
      veto window during which on-call can abort. <b>Human decides</b> gray failures (elevated latency, one service broken, 30%
      errors): failing over moves load onto peers and has its own risk; often the right move is to shed load or roll back the deploy.
      Record the decision rule in code, not in a wiki.`,
    },
    {
      title: '3 · Fence the old owner',
      html: `Bump the ownership epoch for the affected cities in the CP config store (quorum spans other regions, so it works
      while the failed region is unreachable). Data stores in every region reject writes carrying the old epoch. If the old region
      is half-alive, its writes now fail instead of diverging. Optionally also revoke its leases / disable its replication-out.`,
    },
    {
      title: '4 · Route traffic (edge, not DNS)',
      html: `Edges pick up the new table within seconds. Do it <b>gradually</b> if the target is not pre-scaled: 10% → 50% → 100% of
      cities over a few minutes, starting with the largest-headroom target regions. Turn on degradation flags at the same time
      (disable nearby-cars polling frequency, fare-estimate caching, pool matching) to buy headroom.`,
    },
    {
      title: '5 · Promote replicas & warm caches',
      html: `Stop replication into the promoted replicas, mark them writable for those cities, and note the last applied
      position (binlog GTID / Kafka offset) — that is your RPO watermark for later reconciliation. Pre-warm hot caches
      (rider profiles, payment tokens, map tiles) from the replica rather than letting cold misses stampede the database.`,
    },
    {
      title: '6 · Recover in-flight state',
      html: `Drivers' apps reconnect and resume 4 s location pings → supply index rebuilt in one interval. Active trips: load from
      replica, then accept <b>client-held state</b> with higher sequence numbers (phones replay). Dispatch offers in flight are
      simply expired and re-offered — they are short-lived and idempotent by offer_id.`,
    },
    {
      title: '7 · Reconcile & fail back (hours later, deliberately)',
      html: `When the old region returns, diff its un-replicated tail (writes after the RPO watermark) against the new owner's state;
      resolve per entity using sequence numbers; ledger entries are replayed through idempotency keys. Then fail back <b>slowly</b>
      (per city, off-peak, with cache warm-up), because failback is a second failover with all of the same risks.`,
    },
  ])}
  ${c.code(
    `
// Simplified failover controller loop (runs in every region; leader elected via the CP store).
async function evaluate(region) {
  const s = await signals(region);           // gathered from OTHER regions
  const fullOutage = s.probeFailRegions >= 2 && s.edgeErrorRatio > 0.5 && s.windowsRed >= 3;
  const gray = !fullOutage && (s.edgeErrorRatio > 0.05 || s.p99LatencyMs > 2000);

  if (fullOutage && policy.auto && !(await vetoed(region, { windowSec: 90 }))) {
    const epoch = await cp.bumpEpoch(region.cities);          // 3. fence (quorum write)
    const plan = planSpread(region.cities, await headroomByRegion()); // which city -> which survivor
    for (const step of rampSteps(plan, [0.1, 0.5, 1.0])) {    // 4. gradual routing
      await cp.publishRouting(step, epoch);
      await waitHealthy(step.targets, { maxUtil: 0.9, seconds: 60 });
    }
    await promoteReplicas(plan, epoch);                        // 5.
    page('FAILOVER COMPLETED', { region: region.id, epoch, rpoWatermark: await lastApplied(region) });
  } else if (gray) {
    page('GRAY FAILURE - human decision required', { region: region.id, s });
  }
}
    `,
    { lang: 'js', title: 'failover-controller.js (illustrative)' }
  )}
  `;

  /* ------------------------------------------------------------------ */
  P.inflight = `
  <h2>In-flight trips: the phone as a backup datacenter</h2>
  <p>Location state heals itself; <b>trips</b> do not. At the moment of failure there are hundreds of thousands of rides in
  progress — riders in cars, meters running. If the new region doesn't know about them, drivers can't end trips, riders aren't
  charged correctly, and the driver looks "free" and gets dispatched again with a passenger in the back.</p>
  ${c.callout(
    'info',
    'A historically described Uber technique',
    `In public talks around 2015–2016 on Uber's real-time dispatch platform, Uber engineers described using the <b>driver's phone
    as a store of trip state</b>: the dispatch system periodically sent the driver app an encrypted digest of the trip state; if a
    datacenter failed, the app — on reconnecting to the backup datacenter — sent that state back, letting the new datacenter
    reconstruct in-progress trips without having had them replicated. Treat specifics (format, frequency, current usage) as
    unknown; the <i>idea</i> is the reusable lesson: <b>the client already holds the state it cares about, so make it a
    durable, tamper-evident replica.</b>`
  )}
  ${c.diagram(
    `
  Driver app                  eu-west (owner)                 us-east (failover)
      │  location ping (4s)        │                                 │
      │──────────────────────────►│                                 │
      │  ◄── ack + state blob ─────│  blob = enc(trip_id, state=ON_TRIP, seq=6,
      │     (stored on device)     │         pickup_ts, route digest, fare inputs) + HMAC
      │                            │ ──── async repl (lag 0.2–2 s) ─►│ (has seq=5: "ARRIVED")
      │                          ✖ REGION LOST                       │
      │  reconnect (edge routes London → us-east, epoch 4183)        │
      │─────────────────────────────────────────────────────────────►│
      │   hello + state blob(seq=6)                                  │ verify HMAC (keys shared across regions)
      │                                                              │ seq 6 > 5 → adopt ON_TRIP; trip resumes
      │  ◄─────────────────────────── ack (seq=6, new owner) ────────│
    `,
    'Client-assisted recovery: the server keeps the max-sequence version of the trip, from replica or from the device.'
  )}
  ${c.code(
    `
// Server-side: merge client-held trip state after failover.
func (s *TripService) AdoptFromClient(ctx context.Context, blob []byte) (*Trip, error) {
    st, err := s.sealer.Open(blob)          // AES-GCM with a key ring replicated to all regions
    if err != nil {
        return nil, ErrTampered              // never trust plaintext from a device
    }
    cur, _ := s.store.Get(ctx, st.TripID)    // may be stale (replication lag) or missing
    if cur != nil && cur.Seq >= st.Seq {
        return cur, nil                      // replica is as new or newer: nothing to do
    }
    if !validTransition(cur, st) {           // e.g. cannot jump from REQUESTED to COMPLETED without a fare
        return nil, ErrNeedsManualReview
    }
    st.Epoch = s.epochs.Current(st.CityID)   // re-stamp with the new owner's epoch
    return st, s.store.CompareAndSet(ctx, st.TripID, curSeqOrZero(cur), st)
}
    `,
    { lang: 'go', title: 'trip adoption with sequence numbers' }
  )}
  ${c.table(
    ['What could be lost', 'Recovery path', 'Residual risk'],
    [
      ['Trip transitions in replication lag window', 'Driver/rider app replay (max seq wins)', 'Both phones dead/offline → fixed by reconciliation when old region returns'],
      ['GPS waypoints for fare calculation', 'Driver app buffers its own GPS trace; uploads on reconnect', 'Fare computed later; rider sees "fare being finalised"'],
      ['Dispatch offers outstanding', 'Expire (TTL 10–15 s) and re-dispatch', 'Driver may see an offer disappear'],
      ['Payment authorisation in progress', 'Idempotency key = trip_id + attempt; query PSP for status', 'None if keys are used correctly; double-charge if not'],
      ['Surge multipliers', 'Recomputed from fresh supply/demand within one window (~1–2 min)', 'Briefly default 1.0× or last-known cached value'],
    ]
  )}
  `;

  /* ------------------------------------------------------------------ */
  P.splitbrain = `
  <h2>Split brain: when two regions both think they own São Paulo</h2>
  <p>Split brain happens when the failed region isn't actually dead — it's <b>partitioned</b>. It keeps serving drivers who can
  still reach it (e.g. via a local ISP path) while the rest of the world has failed São Paulo over to us-east. Now two
  dispatchers assign the same drivers and two trip stores diverge.</p>
  ${c.steps([
    { title: 'Single authority for ownership', html: 'Ownership lives only in a quorum store with members in ≥3 regions. A partitioned minority region cannot win a quorum, so it cannot claim ownership.' },
    { title: 'Leases with self-fencing', html: 'A region owns a city only while it holds a lease (e.g. 10 s, renewed every 3 s). If sa-east cannot renew (partitioned from the quorum), it must <b>stop writing</b> for that city when the lease expires — before the new owner\'s lease starts (new owner waits lease + clock-skew margin).' },
    { title: 'Epoch fencing at the storage layer', html: 'Every write carries the owner epoch; storage rejects writes with epoch &lt; current. Even a buggy or slow old owner cannot corrupt the new owner\'s data. (Same idea as fencing tokens for distributed locks.)' },
    { title: 'Clients follow the epoch', html: 'Apps include the last epoch they saw; a region receiving a newer epoch than its own knows it has been deposed and redirects the client.' },
  ])}
  ${c.code(
    `
-- Fenced conditional write: the storage layer is the last line of defence.
UPDATE trips
   SET state = 'COMPLETED', seq = 8, owner_epoch = 4183, updated_at = NOW(6)
 WHERE trip_id = 'trip_9f2c...'
   AND seq = 7
   AND owner_epoch <= 4183;     -- rows written by a deposed owner (epoch 4182) can be overwritten; the reverse cannot
-- affected rows = 0  ->  caller is stale (old epoch) or lost a race: re-read and re-decide, never blind-retry
    `,
    { lang: 'sql', title: 'epoch-fenced compare-and-set' }
  )}
  `;

  /* ------------------------------------------------------------------ */
  P.cells = `
  <h2>Cell-based architecture: shrinking the blast radius below a region</h2>
  <p>Regions protect against region-level disasters, but most outages are <b>self-inflicted</b>: bad deploys, bad config,
  poison-pill requests, a hot tenant, a runaway batch job. Those hit every host in a region simultaneously. A <b>cell</b> is a
  complete, independent copy of the serving stack (stateless services + their own data partitions + their own queues) that
  serves a subset of traffic and <b>shares nothing</b> with other cells.</p>
  ${c.diagram(
    `
                       ┌────────────── thin CELL ROUTER (edge) ──────────────┐
                       │  city_id → cell_id   (cities are the natural key)   │
                       └───────┬──────────────┬──────────────┬───────────────┘
                               ▼              ▼              ▼
      region us-east:   ┌─ cell-1 ─┐    ┌─ cell-2 ─┐    ┌─ cell-3 ─┐   each cell: gateway, dispatch,
                        │ NYC      │    │ CHI, BOS │    │ TOR, PHL │   supply index, trip svc, DB shards,
                        │ deploy 1st│   │ deploy 2nd│   │ deploy 3rd│  Kafka partitions, caches
                        └──────────┘    └──────────┘    └──────────┘
      region us-west:   ┌─ cell-4 ─┐    ┌─ cell-5 ─┐    ...
    `,
    'Cells partition by city. A bad deploy or poison message hits one cell — one or a few cities — not the region.'
  )}
  ${c.table(
    ['Design question', 'Staff-level answer'],
    [
      ['Partition key', 'City (or metro). It matches the data locality of matching/dispatch, so a cell never needs another cell on the hot path. Very large cities (e.g. a megacity) may get a dedicated cell.'],
      ['Cell size', 'Big enough to hold the largest city with headroom; small enough that losing one is ≤ 5–10% of traffic. Fixed max size → you scale by adding cells, and each cell is load-tested to its max once.'],
      ['Cell router', 'As thin and static as possible (a lookup table at the edge). It is the one shared component, so it must be simpler than anything behind it.'],
      ['Global data', 'Users/payments are not cell-local; cells read local replicas. Writes go to the record\'s home — keep these off the critical path or async.'],
      ['Deploys', 'Wave by cell: canary cell (smallest city) → 1 cell per region → all. Auto-rollback on SLO burn in that cell.'],
      ['Cell evacuation', 'Move a city to another cell (same or different region) = the same mechanism as region failover, at small scale — which means you exercise it weekly.'],
    ]
  )}
  ${c.callout(
    'tip',
    'Cells make failover routine',
    `If moving one city between cells is a normal, automated, weekly operation, then evacuating a region is "the same thing, 40 times
    in parallel". The most reliable failover mechanisms are the ones used every day for something mundane.`
  )}
  `;

  /* ------------------------------------------------------------------ */
  P.capacity = `
  <h2>Capacity: N+1 regions and the headroom math</h2>
  <p>A failover plan without spare capacity just moves the outage. With <b>N</b> equally loaded regions and global peak load
  <b>L</b>, if one region fails the survivors must carry L with N−1 regions:</p>
  ${c.code(
    `
per-region capacity needed     C  =  L / (N - 1)            (survive 1 region loss)
total provisioned capacity        =  N · L / (N - 1)
max steady-state utilisation      =  (N - 1) / N

N = 2  ->  2.00× total, each region ≤ 50% busy at peak
N = 3  ->  1.50× total, each region ≤ 67%
N = 4  ->  1.33× total, each region ≤ 75%
N = 6  ->  1.20× total, each region ≤ 83%

Then add (estimates):
  + cold-cache penalty after failover       : 15–30% less effective capacity for 5–15 min
  + autoscaling lag (if you rely on it)     : 3–10 min to add pods; DB capacity can't autoscale quickly
  + uneven regions: size against the LARGEST region failing, not the average
  + coincident peaks: NYE is global; Friday 21:00 Europe ≈ Friday 15:00 US East
    `,
    { lang: 'text', title: 'headroom math' }
  )}
  <p>Two practical refinements: (1) <b>spread, don't pair</b> — sending a failed region's cities to <i>all</i> survivors in
  proportion to their headroom is what makes the N/(N−1) math hold; a fixed buddy region needs 2× regardless of N.
  (2) <b>Degrade before you shed</b> — knowing that fare estimates and nearby-cars polling are a large share of read QPS
  lets you plan failover capacity for "essential traffic" only (often 40–60% of peak requests by count) and keep the rest
  behind feature flags. See <a href="#/reliability-observability">Reliability, Load Shedding &amp; Observability</a>.</p>
  `;

  /* ------------------------------------------------------------------ */
  P.spof = `
  <h2>Hidden global single points of failure</h2>
  <p>"We have four regions" is meaningless if all four call one thing. Audit every dependency on the request path and ask:
  <i>if this is unavailable globally for 30 minutes, can a rider in Lima still get a ride?</i></p>
  ${c.table(
    ['Hidden SPOF', 'How it bites', 'Mitigation'],
    [
      ['Auth / token service', 'Every request validates tokens online against one global service → it fails, everything fails', 'Self-contained signed tokens verified locally with cached public keys; refresh tokens tolerate hours of auth outage'],
      ['Global config / feature-flag store', 'Services refuse to start or crash on missing config', 'Fail static: last-known-good on local disk; config is data, not a runtime dependency'],
      ['Routing table / service discovery control plane', 'Can\'t route or register new instances', 'Data plane caches; control plane outage freezes changes but doesn\'t stop traffic'],
      ['Deploy & config pipeline', 'One bad push reaches all regions in minutes', 'Region-by-region (and cell-by-cell) waves, bake times, automatic rollback'],
      ['Global user DB primary', 'Sign-ups, profile edits, payment-method adds fail', 'Per-user home region; reads from local replicas; queue writes'],
      ['Third parties: maps tiles, SMS, PSPs', 'One provider outage hits all regions', 'Multi-provider with health-based routing; cached tiles; degrade (skip SMS, use push)'],
      ['DNS / certificate expiry', 'Classic global outage', 'Long TTLs on stable records, multiple DNS providers, automated cert rotation with alarms at 30/14/7 days'],
    ]
  )}
  `;

  /* ------------------------------------------------------------------ */
  P.residency = `
  <h2>Data residency, GDPR and failover that is legally allowed</h2>
  <p>Residency rules change the failover graph: if a jurisdiction requires certain personal data to stay in-country or in-bloc,
  <b>the failover region for that city must also satisfy the rule</b>. That can mean two regions inside the EU, or an in-country
  secondary for specific markets.</p>
  ${c.steps([
    { title: 'Tag data by class and jurisdiction', html: 'Schema-level annotations (e.g. <code>pii: true, residency: eu</code>) so replication pipelines can enforce where a column may go.' },
    { title: 'Constrain the routing table', html: 'Each city carries a <code>residency</code> attribute; the failover planner may only pick targets in the allowed set. The planner rejects a plan that violates it — even during an incident.' },
    { title: 'Pseudonymise what crosses borders', html: 'Analytics and global aggregates get tokenised user ids; the mapping table stays in-region.' },
    { title: 'Right to erasure across replicas', html: 'Deletion must propagate to every replica and backup (or use crypto-shredding: per-user keys, delete the key).' },
  ])}
  `;

  /* ------------------------------------------------------------------ */
  P.drills = `
  <h2>Testing failover: evacuation drills and game days</h2>
  <p>An untested failover path does not exist. The goal is to make region evacuation <b>boring</b>:</p>
  ${c.table(
    ['Exercise', 'Frequency (typical)', 'What it proves'],
    [
      ['Cell evacuation (one city → other cell)', 'Weekly / continuous', 'Routing, replica promotion, client re-homing work at small scale'],
      ['Zone (AZ) evacuation', 'Monthly', 'In-region redundancy; sync replicas; capacity in remaining AZs'],
      ['Full region drain (planned, during off-peak)', 'Quarterly', 'Headroom math, cache warm-up, runbook, alerting, people'],
      ['Unannounced game day (inject failure)', '1–2× per year', 'Detection + decision time — the part that dominates RTO'],
      ['Failback drill', 'With every drain', 'Thundering herd, cold caches, reconcile of the RPO tail'],
    ]
  )}
  ${c.callout(
    'warn',
    'Drain ≠ failure',
    `A planned drain is graceful: replication is caught up (RPO = 0), connections are drained, caches can be pre-warmed. A real
    failure is abrupt and dirty. Drills must include at least some <b>abrupt</b> kills (blackhole the region's network at the edge)
    or you are only testing the happy path.`
  )}
  `;

  /* ------------------------------------------------------------------ */
  P.scenarios = `
  <h2>When things break: failover scenarios</h2>
  ${c.scenario({
    title: "Region A fails during New Year's Eve — region B lacks headroom",
    severity: 'critical',
    context: `23:40 local on Dec 31 in the Americas. us-east loses power/network. The failover plan pairs us-east → us-west.
    us-west is itself at 85% of capacity because NYE demand is 1.8–2× a normal Saturday everywhere.`,
    symptoms: [
      'us-west CPU and DB connection pools pegged within 60 s of the routing flip',
      'p99 request-ride latency 400 ms → 8 s; timeouts trigger client retries (3× amplification)',
      'Matching success in <i>us-west\'s own cities</i> collapses too — the failover turned a 1-region outage into 2',
    ],
    rootCause: 'Capacity was planned for a single region\'s own peak, not for "own peak + peer\'s peak" at a globally coincident event, and the failover target was a fixed buddy.',
    impact: 'Both coasts degraded at the highest-revenue hour of the year; driver earnings and rider trust hit; potential safety issue for riders stranded at midnight.',
    solutions: [
      {
        name: 'Spread + ramp',
        how: 'Plan the failover per city to all survivors weighted by live headroom; ramp traffic 10% → 50% → 100% with health gates; never exceed ~90% utilisation in any target.',
        code: { lang: 'js', title: 'planSpread()', code: `
function planSpread(cities, headroom) {           // headroom: {region: spare capacity units}
  const plan = [];
  for (const city of cities.sort((a, b) => b.load - a.load)) {   // biggest first (bin packing)
    const target = Object.keys(headroom)
      .filter((r) => city.allowed.includes(r))                  // residency constraint
      .sort((a, b) => headroom[b] - headroom[a])[0];
    if (!target || headroom[target] < city.essentialLoad) { plan.push({ city, target: null }); continue; } // must shed
    headroom[target] -= city.load;
    plan.push({ city, target });
  }
  return plan;
}` },
        pros: ['Uses all spare capacity in the fleet', 'Makes N/(N−1) provisioning sufficient'],
        cons: ['More complex routing table', 'Cities may land far from users (+latency)'],
        when: 'Always — buddy-region pairing only makes sense with N = 2.',
      },
      {
        name: 'Pre-scale for known events',
        how: 'Treat NYE/Halloween/major concerts as capacity events: pre-scale all regions to survive N−1 at forecast peak ×1.2 a week before; freeze deploys.',
        pros: ['Cheap insurance for a few hours a year', 'Removes autoscaling lag from the critical path'],
        cons: ['Requires forecasts; cloud capacity may itself be scarce on those dates (reserve it)'],
        when: 'Any predictable global peak.',
      },
      {
        name: 'Essential-only failover',
        how: 'Failover brings only tier-0/1 traffic (in-progress trips, ride requests, driver pings); fare estimates, nearby-cars polling, promotions, history are disabled for failed-over cities until headroom exists.',
        pros: ['Cuts required headroom by ~40–60% of request volume (estimate)'],
        cons: ['Degraded UX; needs criticality tags on every endpoint'],
        when: 'Whenever headroom &lt; full load of the failed region.',
      },
    ],
    takeaway: 'Failover capacity must be computed for the coincident global peak and the largest region, and the failed load must be spread, ramped and reduced to essentials.',
  })}
  ${c.scenario({
    title: 'Split brain: both regions think they own São Paulo',
    severity: 'critical',
    context: 'A BGP issue partitions sa-east from the other regions, but many Brazilian mobile carriers can still reach it. The controller in us-east fails São Paulo over to us-east. sa-east, still receiving traffic, keeps dispatching.',
    symptoms: [
      'Drivers receive two offers for different riders within seconds',
      'Trips exist in both regions with different states; riders charged twice or not at all',
      'Supply index in us-east shows half the São Paulo drivers (only those whose path reaches the US edge)',
    ],
    rootCause: 'Ownership was inferred from local health checks by each region, there was no lease/quorum, and storage accepted writes without an epoch check.',
    impact: 'Duplicate dispatch, safety concerns (wrong rider in car), financial inconsistency requiring days of manual reconciliation.',
    solutions: [
      {
        name: 'Quorum ownership + leases',
        how: 'Ownership in a CP store with members in ≥3 regions; owner holds a time-bound lease and self-fences (stops writing) when it cannot renew. New owner waits lease_ttl + max_clock_skew before writing.',
        pros: ['Partitioned minority cannot claim ownership', 'Bounded overlap window = 0 if clocks are within skew'],
        cons: ['Lease expiry makes sa-east unavailable even to clients that can reach it — by design (CP choice)'],
        when: 'Any single-writer-per-partition design.',
      },
      {
        name: 'Epoch fencing in storage',
        how: 'Every write carries owner_epoch; storage rejects lower epochs. Defence in depth for when leases are mis-implemented or a GC pause outlives the lease.',
        pros: ['Correct even with clock problems or long pauses'],
        cons: ['Requires all writers to propagate epochs — touches many services'],
        when: 'Always pair with leases.',
      },
      {
        name: 'Edge-enforced redirects',
        how: 'Clients carry the latest epoch; a region seeing a newer epoch than its own rejects with a redirect to the current owner.',
        pros: ['Drains stragglers from the old owner quickly'],
        cons: ['Only works for clients that saw the new epoch'],
        when: 'In addition to the above.',
      },
    ],
    takeaway: 'Ownership must come from a quorum outside the failing region and be enforced at the storage layer with fencing tokens; health checks alone create split brain.',
  })}
  ${c.scenario({
    title: 'Async replication loses the last 5 seconds of trip updates',
    severity: 'high',
    context: 'WAN congestion raised replication lag from 200 ms to 5 s just before eu-west failed abruptly. ~15K trip transitions and ~150K waypoint batches were never replicated.',
    symptoms: [
      'After failover, trips that ended still show ON_TRIP; drivers can\'t go online ("you have an active trip")',
      'Some drivers accepted rides that the new region thinks are unassigned → re-dispatched to another driver',
      'Fares computed from incomplete GPS traces (too short)',
    ],
    rootCause: 'RPO equals replication lag at the moment of failure, and lag is not constant. No client-side recovery path, no reconciliation step.',
    impact: 'Thousands of stuck drivers and wrong fares; support tickets; double-dispatch for a few hundred riders.',
    solutions: [
      {
        name: 'Client-held state replay',
        how: 'Apps keep sealed trip state + sequence number and their own GPS trace; on reconnect after a region change, they replay; the server keeps max(seq).',
        pros: ['Covers exactly the lost window', 'Works for any region failure'],
        cons: ['Needs crypto (tamper-proofing) and careful validation of transitions'],
        when: 'Any state the client already observes.',
      },
      {
        name: 'Lag-aware alerting & throttling',
        how: 'Alert when lag p99 > 1 s; when lag > threshold, prioritise trip-transition replication over waypoints (separate streams/priorities).',
        pros: ['Shrinks RPO for the important writes'],
        cons: ['Doesn\'t eliminate it'],
        when: 'Always measure lag as a first-class SLI.',
      },
      {
        name: 'Reconcile on return',
        how: 'When the old region returns, export writes after the RPO watermark; merge per entity by seq; replay ledger events via idempotency keys; flag conflicts for review.',
        pros: ['Eventually exact'],
        cons: ['Hours later; old region may never return (disk loss)'],
        when: 'As the final safety net.',
      },
    ],
    takeaway: 'Async replication means RPO = lag-at-failure. Make lag an SLI, put critical transitions on a priority path, and design a client-assisted recovery plus reconciliation.',
  })}
  ${c.scenario({
    title: 'Global auth service down takes all regions down',
    severity: 'critical',
    context: 'The token-introspection service runs in us-east only, with read replicas elsewhere for its database. A bad schema migration makes it return 500s.',
    symptoms: ['100% of authenticated requests fail in all regions simultaneously', 'Failover controller does nothing: every region is "healthy" except one service', 'Clients log users out and force re-login, which also fails → login storm'],
    rootCause: 'A global, synchronous dependency on the request path. Multi-region compute gave a false sense of redundancy.',
    impact: 'Global outage; the multi-region investment provided zero protection.',
    solutions: [
      {
        name: 'Locally verifiable tokens',
        how: 'Issue signed, short-lived access tokens (e.g. 15–60 min) verifiable with public keys cached in every region; revocation via a small replicated deny-list.',
        code: { lang: 'go', title: 'local verification', code: `
func Verify(tok string) (*Claims, error) {
    kid := header(tok).KeyID
    key, ok := keyCache.Get(kid)            // refreshed every 5 min; survives auth outage for hours
    if !ok { return nil, ErrUnknownKey }
    c, err := jwtVerify(tok, key)
    if err != nil || c.Exp.Before(time.Now()) { return nil, ErrInvalid }
    if denyList.Contains(c.TokenID) { return nil, ErrRevoked }
    return c, nil
}` },
        pros: ['Auth outage only affects new logins/refresh, not ongoing usage'],
        cons: ['Revocation is eventually consistent (bounded by token TTL)'],
        when: 'Default for high-QPS authenticated APIs.',
      },
      {
        name: 'Regionalise the service',
        how: 'Run auth in every region with its own DB replicas; writes (password change) go to the user\'s home region.',
        pros: ['Removes the single region dependency'],
        cons: ['Bad deploys can still be global — needs staged rollout'],
        when: 'Any dependency required for every request.',
      },
      {
        name: 'Client grace',
        how: 'Clients never log out on 5xx from auth; only on explicit 401 with a reason code.',
        pros: ['Prevents a login storm'],
        cons: ['Needs careful error contracts'],
        when: 'Always.',
      },
    ],
    takeaway: 'Count only failure domains that share nothing. Any synchronous global dependency is a single point of failure regardless of how many regions you run.',
  })}
  ${c.scenario({
    title: 'Failback causes a second outage (thundering herd + cold cache)',
    severity: 'high',
    context: 'eu-west returns after 3 hours. Someone flips all 40 European cities back at once at 18:30 local.',
    symptoms: ['Cache hit ratio in eu-west 0% → DB QPS 20× normal → DB CPU 100%', '500K driver apps reconnect within 30 s (websocket storm), TLS handshakes saturate edge CPU', 'Error rate higher than during the original failure'],
    rootCause: 'Failback treated as "undo" instead of as a new failover into a cold region; no ramp, no cache warm-up, no reconnect jitter.',
    impact: 'Second customer-facing outage on the same day — often worse for trust than the first.',
    solutions: [
      { name: 'Slow, per-city failback', how: 'Fail back one or a few cities at a time, smallest first, during off-peak, with health gates between steps.', pros: ['Bounded risk per step'], cons: ['Takes hours'], when: 'Always.' },
      { name: 'Warm before routing', how: 'Replay recent cache keys (from the serving region\'s access log) into eu-west caches; pre-open DB connection pools; scale stateless tiers to target first.', pros: ['Avoids the cold-miss cliff'], cons: ['Extra tooling'], when: 'For any cache-dependent tier.' },
      { name: 'Reconnect jitter', how: 'Server tells clients to reconnect with randomised backoff (e.g. uniform 0–60 s) and closes connections gradually (N per second).', pros: ['Smooths the herd'], cons: ['Slower convergence'], when: 'Any persistent-connection fleet (websockets/gRPC streams).' },
    ],
    takeaway: 'Failback is a failover into a cold region. Ramp it, warm it, and jitter it.',
  })}
  `;

  /* ------------------------------------------------------------------ */
  P.hard = `
  <h2>Staff-level hard questions</h2>
  <p>Try answering each out loud in ≤2 minutes before opening the model answer.</p>
  ${c.details(
    'Q1. Why not run a globally consistent database (Spanner-like) for all trip state and skip home regions?',
    `<p>Because the access pattern doesn't need it and the cost is paid on every write. A trip is created, read and updated almost
    entirely within one city; a consensus write across regions costs ≥1 cross-region RTT (≈70–200 ms) plus quorum tail latency,
    on ~33K writes/s per region. You'd also couple each region's latency to the WAN. Put <b>money</b> (low rate, high value) on a
    consensus store if you want RPO=0 across regions; keep trip state single-writer-per-city with async replication + client
    replay. The general principle: <b>pay for global consistency only where the business requires it.</b></p>`
  )}
  ${c.details(
    'Q2. How do you choose between automated and manual failover?',
    `<p>Two axes: <b>signal clarity</b> and <b>cost of a wrong decision</b>. Full black-out with corroborated external signals → automate
    (with a short veto window); the cost of waiting (minutes of zero rides) exceeds the risk. Gray failures (partial errors,
    latency) → human, because failover adds load to peers and may make things worse; first try rollback/shedding. Also guard
    against <b>flapping</b>: require a minimum dwell time before failing back, and cap automated failovers to one region at a time
    (never let automation evacuate two regions — that's how a monitoring bug becomes a global outage).</p>`
  )}
  ${c.details(
    'Q3. A driver in a failed-over city has an active trip; the replica says the trip doesn\'t exist. Both phones are dead. What now?',
    `<p>The system must stay <b>safe</b> first: when the driver reconnects without a trip, the new region treats him as available —
    risk of dispatch with a passenger on board. Mitigate by having the driver app refuse "go online" while it holds an unfinished
    trip locally (client-side guard) and by marking drivers who were <i>on trip in the last replicated snapshot</i> as "needs
    confirmation" before dispatch. For billing: the trip will be reconstructed from the old region's tail on reconciliation,
    or from the driver's GPS upload; the rider gets charged later or support resolves. Explicitly accept that a tiny fraction
    goes to manual review — and size it (e.g. "≤ 0.01% of active trips").</p>`
  )}
  ${c.details(
    'Q4. Where exactly do you put the city→region map, and what happens if that store is down?',
    `<p>In a CP store (Raft/ZAB) with voters in ≥3 regions (e.g. 5 voters across 3+ regions), written only by the failover
    controller and operators. Edges and services <b>subscribe</b> and keep a last-known-good snapshot on disk. If the store is
    down: routing continues with the last snapshot (fail static); you lose the ability to <i>change</i> ownership, which matters
    only if a region fails simultaneously — a double fault you accept or cover with a break-glass manual override signed
    by two operators.</p>`
  )}
  ${c.details(
    'Q5. How many regions and cells would you run, and why?',
    `<p>Regions: driven by latency (one per major continent cluster) and by N+1 economics: 2 regions cost 2×, 4 cost 1.33×. For a
    global ride-hailing service, 4–6 regions is a reasonable estimate. Cells: size each so the largest city fits with headroom and
    one cell ≤ 5% of global traffic → ~20–40 cells total. Give the reasoning, not a number: blast radius per cell, cost of
    per-cell fixed overhead (each cell has its own DB cluster, Kafka, caches — fixed cost ~ maybe 10–20 hosts), and operational
    effort (deploy waves grow with cell count).</p>`
  )}
  ${c.details(
    'Q6. During failover, how do you avoid charging a rider twice?',
    `<p>The payment flow is keyed by an <b>idempotency key</b> derived from the business event (<code>trip_id:charge:v1</code>), not by
    the request. The PSP and our ledger both dedupe on it. The ledger is single-writer per account with synchronous in-region
    quorum (RPO 0 for zone failures); for region failure we either (a) replicate ledger writes synchronously cross-region (pay
    the RTT: it's ~1 write per trip) or (b) pause new captures for accounts homed in the failed region and replay later — money
    tolerates minutes of delay much better than duplication. Before re-issuing a capture after failover, <b>query the PSP by the
    idempotency key</b> to learn whether the first attempt succeeded.</p>`
  )}
  ${c.details(
    'Q7. What metrics prove your multi-region setup actually works?',
    `<p>(1) Measured RTO and RPO from the last drill (not targets — measurements). (2) Replication lag p50/p99 per stream.
    (3) Headroom: "if region X fails now, peak utilisation of survivors would be Y%" computed continuously from live load — alert if
    &gt; 90%. (4) Count of cross-region synchronous calls on the request path (should be ~0 outside money). (5) Days since last
    successful full-region drain. (6) % of traffic that can be served if each global dependency is down (dependency matrix).</p>`
  )}
  ${c.details(
    'Q8. Cells vs regions — if you could only build one this year, which?',
    `<p>Usually cells-within-region first if you already have ≥2 regions with a basic failover, because <b>most outages are
    self-inflicted</b> (deploys/config) and cells shrink those to a few percent of users, plus they turn evacuation into a routine
    operation. If you have only one region, the second region comes first: no amount of cells helps when the whole region's
    power/network is gone. State the incident data you'd look at to decide (cause categories of the last 20 incidents).</p>`
  )}
  `;

  /* ------------------------------------------------------------------ */
  P.quiz = c.quiz([
    {
      q: 'Why can a ride-hailing system be active-active across regions without a globally consistent database on the hot path?',
      options: ['Because riders tolerate stale data', 'Because real-time state is partitioned by city and each city has exactly one owner region at a time', 'Because Kafka provides exactly-once', 'Because DNS routes users to the closest region'],
      answer: 1,
      explain: 'Geography partitions matching, supply and active trips. Single-writer-per-city avoids write conflicts by construction.',
    },
    {
      q: 'With 4 equally loaded regions and spread failover, what is the max steady-state peak utilisation per region to survive one region loss?',
      options: ['50%', '67%', '75%', '90%'],
      answer: 2,
      explain: '(N−1)/N = 3/4. With a fixed buddy region it would be 50% regardless of N.',
    },
    {
      q: 'What dominates real-world RTO for region failover?',
      options: ['Replica promotion time', 'DNS propagation', 'Detection ambiguity and human decision time', 'TLS handshakes'],
      answer: 2,
      explain: 'Mechanics take seconds to a minute; deciding takes 10–30 minutes unless criteria are pre-agreed and automated.',
    },
    {
      q: 'Which mechanism prevents a partitioned old owner from corrupting data after failover?',
      options: ['Longer health-check intervals', 'Epoch/fencing tokens checked by the storage layer, plus leases', 'Last-write-wins timestamps', 'Bigger replication buffers'],
      answer: 1,
      explain: 'Leases make the old owner self-fence; epochs make storage reject stale writers even if leases fail.',
    },
    {
      q: 'Async replication lag spikes from 200 ms to 5 s right before an abrupt region failure. What is the RPO?',
      options: ['0', '200 ms (the average)', '≈5 s of writes — RPO equals lag at the instant of failure', 'Unbounded'],
      answer: 2,
      explain: 'RPO is not the average lag; it is whatever was not yet replicated when the region died.',
    },
    {
      q: 'Which state needs NO replication for failover in a ride-hailing system?',
      options: ['Ledger entries', 'Driver location / supply index', 'Active trip state', 'Payment tokens'],
      answer: 1,
      explain: 'Drivers resend locations every few seconds; the supply index rebuilds within one ping interval in the new region.',
    },
    {
      q: 'Why is DNS a poor primary failover mechanism?',
      options: ['DNS cannot do geo-routing', 'Resolver and client caching ignore/extend TTLs, so stragglers keep hitting the dead region for minutes to hours', 'DNS is too expensive', 'DNS only supports IPv4'],
      answer: 1,
      explain: 'Use DNS/anycast to reach an edge; make routing decisions at the edge with a pushed table.',
    },
    {
      q: 'The main reason failback can cause a second outage is…',
      options: ['Replication becomes synchronous', 'Cold caches + simultaneous reconnects (thundering herd) into a region at full load', 'Clock skew', 'Data residency'],
      answer: 1,
      explain: 'Ramp per city, warm caches, and jitter reconnects.',
    },
  ]);

  P.takeaways = c.takeaways([
    'Classify data first: soft real-time (rebuild), city-local durable (async + client replay), global reference (async, local reads), money (sync, idempotent).',
    'Topology: active-active globally, <b>single owner region per city</b>; route at the edge with a versioned city→region table, not DNS.',
    'Failover = detect (external signals) → decide (automate black-outs, humans for gray) → fence (epoch) → route (ramp) → promote → recover in-flight → reconcile.',
    'RPO for async replication = lag at the instant of failure; recover the window from clients (the phone-held trip state idea) and reconcile later.',
    'Headroom: survive N−1 needs (N−1)/N max utilisation with <b>spread</b> failover; size for the largest region at the coincident global peak.',
    'Cells shrink blast radius of self-inflicted failures and make evacuation routine; the cell router must be the simplest thing in the system.',
    'Hunt hidden global SPOFs (auth, config, deploy pipeline); fail static; stage rollouts by region and cell; drill failover and failback regularly.',
  ]);

  /* ------------------------------------------------------------------ */
  P.lab1 = `
  <h2>Live lab: world failover simulator</h2>
  ${c.lab(
    'Kill a region and watch the world reroute',
    `Four regions, 13 cities, each with its own diurnal demand curve in local time (1 sim-minute per step). Every city has a home
    region. Kill a region, pick a failover strategy, and watch traffic reroute, survivors overload, in-flight trips get recovered
    (or not), and lost updates accumulate from replication lag. Then fail back — instantly or gradually. <b>Try:</b> (1) kill
    us-east with <i>manual</i> vs <i>automated</i>; (2) kill eu-west at Europe's evening peak with 20% headroom vs 50%;
    (3) turn off phone-held state with 5 s lag; (4) NYE + kill + instant failback with shedding off.`,
    `<div class="controls">
      <label>Region <select id="mr-region">
        <option value="use">us-east</option><option value="usw">us-west</option>
        <option value="euw" selected>eu-west</option><option value="sae">sa-east</option></select></label>
      <button class="btn btn-danger btn-sm" id="mr-kill">💥 Kill region</button>
      <button class="btn btn-sm" id="mr-bad">🐛 Bad deploy</button>
      <button class="btn btn-good btn-sm" id="mr-back">↩ Fail back</button>
      <label><input type="checkbox" id="mr-gradual" checked> gradual failback</label>
      <label>Strategy <select id="mr-strat">
        <option value="manual">Manual (human decides, ~30 min)</option>
        <option value="auto" selected>Automated, buddy region (~3 min)</option>
        <option value="cell">Cell-level, spread by headroom (~2 min)</option></select></label>
    </div>
    <div class="controls">
      <label><input type="checkbox" id="mr-phone" checked> phone-held trip state</label>
      <label><input type="checkbox" id="mr-shed" checked> load shedding</label>
      <label>Repl. lag <input type="range" id="mr-lag" min="0" max="30" step="0.5" value="1"> <span class="control-val" id="mr-lag-v">1 s</span></label>
      <label>Headroom <input type="range" id="mr-head" min="0" max="120" step="5" value="35"> <span class="control-val" id="mr-head-v">35%</span></label>
      <label>Speed <input type="range" id="mr-speed" min="1" max="10" value="2"> <span class="control-val" id="mr-speed-v">2 min/tick</span></label>
      <button class="btn btn-sm" id="mr-nye">🎆 NYE ×1.8 (2h)</button>
      <button class="btn btn-ghost btn-sm" id="mr-pause">⏸ Pause</button>
      <button class="btn btn-ghost btn-sm" id="mr-reset">⟲ Reset</button>
    </div>
    <div class="row" style="display:flex;gap:16px;align-items:center;flex-wrap:wrap">
      <span class="mr-clock" id="mr-clock">UTC 17:00</span>
      <span class="small muted">Local: <span id="mr-local"></span></span>
    </div>
    ${c.stats([
      { label: 'Availability (now)', value: '100%', id: 'mr-s-avail' },
      { label: 'Failed requests (cum.)', value: '0', id: 'mr-s-failed' },
      { label: 'In-flight trips hit', value: '0', id: 'mr-s-hit' },
      { label: 'Trips recovered', value: '0', id: 'mr-s-rec' },
      { label: 'Trips lost / manual review', value: '0', id: 'mr-s-lost' },
      { label: 'Lost trip updates', value: '0', id: 'mr-s-upd' },
      { label: 'p99 latency (now)', value: '—', id: 'mr-s-p99' },
    ])}
    <div class="mr-regions" id="mr-regions"></div>
    <canvas id="mr-map" style="height:300px"></canvas>
    <div class="mr-legend"><span><i style="background:#22c55e"></i>city served OK</span><span><i style="background:#eab308"></i>degraded / shedding</span>
      <span><i style="background:#ef4444"></i>failing</span><span>line = which region serves the city (thickness ∝ load)</span></div>
    <div class="grid-2">
      <div><div class="small muted">Availability (global vs cities whose home region is healthy)</div><canvas id="mr-avail" style="height:180px"></canvas></div>
      <div><div class="small muted">p99 request-ride latency (ms, capped at 3 s = timeout)</div><canvas id="mr-lat" style="height:180px"></canvas></div>
    </div>
    <div id="mr-log" style="max-height:180px"></div>`
  )}
  `;

  P.lab2 = `
  <h2>Live lab: headroom calculator &amp; cell blast radius</h2>
  ${c.lab(
    'How much spare capacity does surviving a region loss cost?',
    `Set the number of regions, the global peak, how many simultaneous region losses you must survive, the cold-cache penalty
    and the max utilisation you allow during failover. Compare <b>spread</b> vs <b>buddy</b> failover. Then shrink blast radius
    with cells and see the trade-off with per-cell fixed overhead.`,
    `<div class="controls">
      <label>Regions N <input type="range" id="mr2-n" min="2" max="8" value="4"> <span class="control-val" id="mr2-n-v">4</span></label>
      <label>Global peak <input type="range" id="mr2-l" min="50" max="2000" step="50" value="1000"> <span class="control-val" id="mr2-l-v">1000K rps</span></label>
      <label>Survive <select id="mr2-k"><option value="1" selected>1 region loss</option><option value="2">2 region losses</option></select></label>
      <label>Mode <select id="mr2-mode"><option value="spread" selected>spread</option><option value="buddy">buddy</option></select></label>
    </div>
    <div class="controls">
      <label>Cold-cache penalty <input type="range" id="mr2-p" min="0" max="40" value="20"> <span class="control-val" id="mr2-p-v">20%</span></label>
      <label>Max util. during failover <input type="range" id="mr2-u" min="70" max="100" value="90"> <span class="control-val" id="mr2-u-v">90%</span></label>
      <label>Cost / 1K rps-month <input type="number" id="mr2-c" value="1500" min="100" step="100" style="width:90px"> $</label>
    </div>
    ${c.stats([
      { label: 'Capacity per region', value: '—', id: 'mr2-s-per' },
      { label: 'Total provisioned', value: '—', id: 'mr2-s-tot' },
      { label: 'Overhead vs peak', value: '—', id: 'mr2-s-ovh' },
      { label: 'Normal peak utilisation', value: '—', id: 'mr2-s-util' },
      { label: 'Monthly cost', value: '—', id: 'mr2-s-cost' },
      { label: 'Extra cost for resilience', value: '—', id: 'mr2-s-extra' },
    ])}
    <div class="small muted">Total provisioned capacity ÷ peak, for N = 2…8 (current settings; current N highlighted)</div>
    <canvas id="mr2-chart" style="height:200px"></canvas>
    <h3>Cells inside each region</h3>
    <div class="controls">
      <label>Cells per region <input type="range" id="mr2-cells" min="1" max="16" value="4"> <span class="control-val" id="mr2-cells-v">4</span></label>
      <label>Cells failing (bad deploy) <input type="range" id="mr2-cf" min="1" max="4" value="1"> <span class="control-val" id="mr2-cf-v">1</span></label>
      <label>Fixed overhead per cell <input type="range" id="mr2-fo" min="0" max="20" value="6"> <span class="control-val" id="mr2-fo-v">6%</span></label>
      <button class="btn btn-sm" id="mr2-shuffle">🎲 Fail random cells</button>
    </div>
    ${c.stats([
      { label: 'Blast radius (global users)', value: '—', id: 'mr2-s-blast' },
      { label: 'Without cells (whole region)', value: '—', id: 'mr2-s-blast0' },
      { label: 'Extra load on surviving cells in region', value: '—', id: 'mr2-s-cellload' },
      { label: 'Fixed cost overhead of cells', value: '—', id: 'mr2-s-cellcost' },
    ])}
    <div id="mr2-grid"></div>`
  )}
  `;

  /* ------------------------------------------------------------------ */
  /* Lab 1 — world failover simulator                                    */
  /* ------------------------------------------------------------------ */
  function lab1(root, ctx) {
    const $ = (s) => root.querySelector(s);
    const col = sim.colors;
    const F = (n) => sim.fmt(Math.round(n));
    const REGIONS = [
      { id: 'usw', name: 'us-west', lng: -120, lat: 45 },
      { id: 'use', name: 'us-east', lng: -77, lat: 38 },
      { id: 'euw', name: 'eu-west', lng: -8, lat: 53 },
      { id: 'sae', name: 'sa-east', lng: -46.6, lat: -23.5 },
    ];
    const BUDDY = { use: 'usw', usw: 'use', euw: 'use', sae: 'use' };
    const CITIES = [
      { n: 'New York', home: 'use', peak: 300, tz: -5, lng: -74, lat: 40.7 },
      { n: 'Chicago', home: 'use', peak: 140, tz: -6, lng: -87.6, lat: 41.9 },
      { n: 'Toronto', home: 'use', peak: 110, tz: -5, lng: -79.4, lat: 43.7 },
      { n: 'San Francisco', home: 'usw', peak: 200, tz: -8, lng: -122.4, lat: 37.8 },
      { n: 'Los Angeles', home: 'usw', peak: 220, tz: -8, lng: -118.2, lat: 34 },
      { n: 'Seattle', home: 'usw', peak: 90, tz: -8, lng: -122.3, lat: 47.6 },
      { n: 'Mexico City', home: 'usw', peak: 200, tz: -6, lng: -99.1, lat: 19.4 },
      { n: 'London', home: 'euw', peak: 260, tz: 0, lng: -0.1, lat: 51.5 },
      { n: 'Paris', home: 'euw', peak: 190, tz: 1, lng: 2.35, lat: 48.9 },
      { n: 'Amsterdam', home: 'euw', peak: 80, tz: 1, lng: 4.9, lat: 52.4 },
      { n: 'São Paulo', home: 'sae', peak: 280, tz: -3, lng: -46.6, lat: -23.5 },
      { n: 'Bogotá', home: 'sae', peak: 90, tz: -5, lng: -74.1, lat: 4.7 },
      { n: 'Buenos Aires', home: 'sae', peak: 150, tz: -3, lng: -58.4, lat: -34.6 },
    ];
    const RI = {};
    REGIONS.forEach((r) => (RI[r.id] = r));

    const g = (h, m, s) => {
      let d = Math.abs(h - m);
      d = Math.min(d, 24 - d);
      return Math.exp(-0.5 * (d / s) * (d / s));
    };
    const rawCurve = (h) => 0.08 + 0.55 * g(h, 8.5, 1.6) + 0.4 * g(h, 13, 2) + 0.95 * g(h, 18.5, 2) + 0.5 * g(h, 23, 1.6);
    let curveMax = 0;
    for (let h = 0; h < 24; h += 0.1) curveMax = Math.max(curveMax, rawCurve(h));
    const curve = (h) => rawCurve(h) / curveMax;
    const localHour = (tMin, tz) => (((tMin / 60 + tz) % 24) + 24) % 24;

    // each region's own daily peak (sum of its cities), used to size capacity
    const ownPeak = {};
    REGIONS.forEach((r) => {
      let m = 0;
      for (let t = 0; t < 1440; t += 10) {
        let s = 0;
        CITIES.forEach((cc) => cc.home === r.id && (s += cc.peak * curve(localHour(t, cc.tz))));
        m = Math.max(m, s);
      }
      ownPeak[r.id] = m;
    });

    const log = sim.logger($('#mr-log'));
    let S;
    function reset() {
      S = {
        t: 17 * 60,
        paused: false,
        nyeUntil: -1,
        regions: {},
        routes: CITIES.map((cc) => ({ [cc.home]: 1 })),
        failbacks: [], // {region, start, gradual}
        pending: [], // {region, at, strategy}
        failed: 0,
        hit: 0,
        rec: 0,
        lost: 0,
        upd: 0,
        availG: [],
        availH: [],
        lat: [],
        cityState: CITIES.map(() => ({ s: 1, load: 0 })),
        bad: null,
      };
      REGIONS.forEach((r) => (S.regions[r.id] = { down: false, downAt: 0, warm: 1, herdUntil: -1, atRisk: 0, load: 0, eff: 0, util: 0 }));
      log.clear();
      log.log('Reset. 17:00 UTC: Europe at evening peak, US midday, South America afternoon.', 'info');
    }
    const headroom = () => Number($('#mr-head').value) / 100;
    const cap = (rid) => ownPeak[rid] * (1 + headroom());
    const fmtT = (m) => {
      const mm = ((Math.round(m) % 1440) + 1440) % 1440;
      return String(Math.floor(mm / 60)).padStart(2, '0') + ':' + String(mm % 60).padStart(2, '0');
    };
    const demand = (i) => {
      const cc = CITIES[i];
      let d = cc.peak * curve(localHour(S.t, cc.tz));
      if (S.t < S.nyeUntil) d *= 1.8;
      return d;
    };
    const upRegions = () => REGIONS.filter((r) => !S.regions[r.id].down).map((r) => r.id);

    function kill() {
      const rid = $('#mr-region').value;
      const R = S.regions[rid];
      if (R.down) return log.log(RI[rid].name + ' is already down.', 'warn');
      if (upRegions().length <= 1) return log.log('Refusing: at least one region must stay up.', 'warn');
      R.down = true;
      R.downAt = S.t;
      S.failbacks = S.failbacks.filter((f) => f.region !== rid);
      const strat = $('#mr-strat').value;
      const delay = strat === 'manual' ? 30 : strat === 'auto' ? 3 : 2;
      // in-flight trips at risk = active trips in cities currently served by this region
      let atRisk = 0;
      CITIES.forEach((cc, i) => {
        const w = S.routes[i][rid] || 0;
        atRisk += demand(i) * w * 60;
      });
      R.atRisk = atRisk;
      S.hit += atRisk;
      const lag = Number($('#mr-lag').value);
      R.lostUpd = atRisk * 0.11 * lag;
      S.pending.push({ region: rid, at: S.t + delay, strategy: strat });
      log.log(`💥 ${fmtT(S.t)} ${RI[rid].name} lost. ${F(atRisk)} in-flight trips at risk; replication lag ${lag}s → ${F(R.lostUpd)} trip writes not replicated.`, 'err');
      log.log(`⏱ Strategy "${strat}": traffic reroute at ${fmtT(S.t + delay)} (detect ${strat === 'manual' ? '2 min + human decision 28 min' : '1 min + decide/route ' + (delay - 1) + ' min'}).`, 'dim');
    }

    function planSpread(rid) {
      const ups = upRegions();
      const spare = {};
      ups.forEach((u) => (spare[u] = cap(u) * S.regions[u].warm - S.regions[u].load));
      const mine = CITIES.map((cc, i) => i).filter((i) => (S.routes[i][rid] || 0) > 0).sort((a, b) => demand(b) - demand(a));
      const plan = {};
      mine.forEach((i) => {
        const tgt = ups.slice().sort((a, b) => spare[b] - spare[a])[0];
        spare[tgt] -= demand(i) * (S.routes[i][rid] || 0);
        plan[i] = tgt;
      });
      return plan;
    }

    function doReroute(p) {
      const rid = p.region;
      const R = S.regions[rid];
      if (!R.down) return;
      let plan = {};
      if (p.strategy === 'cell') plan = planSpread(rid);
      else {
        let tgt = BUDDY[rid];
        if (S.regions[tgt].down) tgt = upRegions()[0];
        CITIES.forEach((cc, i) => (S.routes[i][rid] || 0) > 0 && (plan[i] = tgt));
      }
      const added = {};
      Object.keys(plan).forEach((i) => {
        const w = S.routes[i][rid];
        delete S.routes[i][rid];
        S.routes[i][plan[i]] = (S.routes[i][plan[i]] || 0) + w;
        added[plan[i]] = (added[plan[i]] || 0) + demand(i) * w;
      });
      Object.keys(added).forEach((t) => {
        const share = added[t] / Math.max(1, cap(t));
        S.regions[t].warm = Math.min(S.regions[t].warm, 1 - 0.35 * Math.min(1, share)); // cold caches for new cities
        log.log(`↪ ${RI[t].name} takes ${F(added[t])} load units (${Object.keys(plan).filter((i) => plan[i] === t).map((i) => CITIES[i].n).join(', ')}); caches cold → effective capacity ${sim.pct(S.regions[t].warm, 0)}.`, 'warn');
      });
      // in-flight trip recovery
      const outage = S.t - R.downAt;
      const phone = $('#mr-phone').checked;
      const lag = Number($('#mr-lag').value);
      let lost, rec;
      if (phone) {
        lost = R.atRisk * 0.01;
        rec = R.atRisk - lost;
        log.log(`📱 Phones replayed sealed trip state: ${F(rec)} trips adopted by new owner (max-seq wins), ${F(R.lostUpd)} lagging updates recovered; ${F(lost)} with both phones offline → manual review.`, 'ok');
      } else {
        const wrong = R.atRisk * Math.min(1, lag / 90);
        const ended = R.atRisk * (1 - Math.exp(-outage / 25)); // avg remaining trip time ~25 min (estimate)
        lost = Math.min(R.atRisk, wrong + ended);
        rec = R.atRisk - lost;
        S.upd += R.lostUpd;
        log.log(`🗄 Recovered ${F(rec)} trips from the async replica only. ${F(lost)} trips wrong/stuck (${F(wrong)} transitions in lag window + ${F(ended)} ended during ${outage} min outage with nobody to record it).`, 'err');
      }
      S.rec += rec;
      S.lost += lost;
      R.atRisk = 0;
    }

    function failback() {
      const rid = $('#mr-region').value;
      const R = S.regions[rid];
      if (!R.down) return log.log(RI[rid].name + ' is not down.', 'warn');
      if (S.pending.some((p) => p.region === rid)) return log.log('Reroute not done yet — wait for failover to complete before failing back.', 'warn');
      R.down = false;
      R.warm = 0.35;
      const gradual = $('#mr-gradual').checked;
      S.failbacks.push({ region: rid, start: S.t, gradual });
      if (!gradual) {
        R.herdUntil = S.t + 4;
        log.log(`↩ ${fmtT(S.t)} INSTANT failback of all ${RI[rid].name} cities: cold caches (35% effective) + reconnect storm for 4 min.`, 'err');
      } else log.log(`↩ ${fmtT(S.t)} Gradual failback of ${RI[rid].name}: 10% of each city every 2 min with warm-up.`, 'ok');
    }

    function stepFailbacks() {
      S.failbacks.forEach((f) => {
        const frac = f.gradual ? Math.min(1, ((S.t - f.start) / 2 + 1) * 0.1) : 1;
        CITIES.forEach((cc, i) => {
          if (cc.home !== f.region) return;
          const others = Object.keys(S.routes[i]).filter((k) => k !== f.region);
          const otherSum = others.reduce((a, k) => a + S.routes[i][k], 0);
          const target = frac;
          const curHome = S.routes[i][f.region] || 0;
          if (curHome >= target) return;
          const rest = 1 - target;
          others.forEach((k) => (S.routes[i][k] = otherSum > 0 ? (S.routes[i][k] / otherSum) * rest : 0));
          S.routes[i][f.region] = target;
          others.forEach((k) => S.routes[i][k] < 1e-6 && delete S.routes[i][k]);
        });
      });
      S.failbacks = S.failbacks.filter((f) => {
        const done = CITIES.every((cc, i) => cc.home !== f.region || (S.routes[i][f.region] || 0) >= 0.999);
        if (done) log.log(`✅ ${fmtT(S.t)} ${RI[f.region].name} fully failed back.`, 'ok');
        return !done;
      });
    }

    function badDeploy() {
      const rid = $('#mr-region').value;
      if (S.regions[rid].down) return log.log('Region is down; cannot deploy.', 'warn');
      const cell = $('#mr-strat').value === 'cell';
      const cities = CITIES.map((cc, i) => i).filter((i) => (S.routes[i][rid] || 0) > 0);
      const affected = cell ? cities.slice(0, 1) : cities;
      S.bad = { region: rid, until: S.t + 12, cities: affected };
      log.log(`🐛 ${fmtT(S.t)} Bad deploy to ${RI[rid].name}${cell ? ' — canary cell only (' + CITIES[affected[0]].n + ')' : ' — whole region at once'}; 65% of its requests error; auto-rollback on SLO burn at ${fmtT(S.t + 12)}.`, 'err');
    }

    function tick() {
      S.t += 1;
      S.pending = S.pending.filter((p) => {
        if (S.t === p.at - (p.strategy === 'manual' ? 28 : p.strategy === 'auto' ? 2 : 1)) log.log(`🔔 ${fmtT(S.t)} Detected: external probes from 2 regions + edge 5xx for ${RI[p.region].name}.`, 'warn');
        if (S.t >= p.at) {
          doReroute(p);
          return false;
        }
        return true;
      });
      stepFailbacks();
      if (S.bad && S.t >= S.bad.until) {
        log.log(`⏪ ${fmtT(S.t)} Auto-rollback completed in ${RI[S.bad.region].name}.`, 'ok');
        S.bad = null;
      }
      const shed = $('#mr-shed').checked;
      const d = CITIES.map((cc, i) => demand(i));
      REGIONS.forEach((r) => {
        const R = S.regions[r.id];
        let load = 0;
        CITIES.forEach((cc, i) => (load += d[i] * (S.routes[i][r.id] || 0)));
        if (S.t < R.herdUntil) load *= 1.5;
        R.load = load;
        R.eff = R.down ? 0 : cap(r.id) * R.warm;
        R.util = R.eff ? load / R.eff : load > 0 ? Infinity : 0;
        if (!R.down) R.warm = Math.min(1, R.warm + 0.02);
        let s, lat;
        if (R.down) {
          s = 0;
          lat = 3000;
        } else if (R.util <= 1) {
          s = 1;
          lat = 120 + 80 * R.util + 2500 * Math.pow(Math.max(0, R.util - 0.85), 2);
        } else if (shed) {
          s = 1 / R.util;
          lat = 380;
        } else {
          s = Math.max(0.04, 1 - 1.6 * (R.util - 1)) / R.util;
          lat = 3000;
        }
        R.s = s;
        R.lat = Math.min(3000, lat);
      });
      let tot = 0,
        ok = 0,
        totH = 0,
        okH = 0,
        latW = 0;
      CITIES.forEach((cc, i) => {
        let cs = 0,
          cl = 0;
        Object.keys(S.routes[i]).forEach((rid) => {
          const w = S.routes[i][rid];
          let s = S.regions[rid].s;
          if (S.bad && S.bad.region === rid && S.bad.cities.includes(i)) s *= 0.35;
          cs += w * s;
          cl += w * S.regions[rid].lat;
        });
        S.cityState[i] = { s: cs, load: d[i] };
        tot += d[i];
        ok += d[i] * cs;
        latW += d[i] * cl;
        if (!S.regions[cc.home].down) {
          totH += d[i];
          okH += d[i] * cs;
        }
      });
      S.failed += (tot - ok) * 100 * 60; // 1 unit = 100 req/s, 1 tick = 60 s
      const av = tot ? ok / tot : 1;
      S.availG.push(av * 100);
      S.availH.push(totH ? (okH / totH) * 100 : 100);
      S.lat.push(tot ? latW / tot : 0);
      ['availG', 'availH', 'lat'].forEach((k) => S[k].length > 360 && S[k].shift());
    }

    function setStat(id, v, tone) {
      const el = $('#' + id);
      if (!el) return;
      el.querySelector('.stat-value').textContent = v;
      el.className = 'stat' + (tone ? ' stat-' + tone : '');
    }

    const proj = (lng, lat, w, h) => [20 + ((lng + 135) / 155) * (w - 40), 20 + ((62 - lat) / 102) * (h - 40)];
    function drawMap() {
      const p = sim.prepCanvas($('#mr-map'));
      if (!p) return;
      const { ctx: x, w, h } = p;
      x.strokeStyle = '#111c33';
      x.lineWidth = 1;
      for (let lng = -130; lng <= 20; lng += 15) {
        const [a] = proj(lng, 0, w, h);
        x.beginPath();
        x.moveTo(a, 10);
        x.lineTo(a, h - 10);
        x.stroke();
      }
      for (let lat = -40; lat <= 60; lat += 20) {
        const [, b] = proj(0, lat, w, h);
        x.beginPath();
        x.moveTo(10, b);
        x.lineTo(w - 10, b);
        x.stroke();
      }
      x.font = '11px ui-monospace, monospace';
      CITIES.forEach((cc, i) => {
        const [cx, cy] = proj(cc.lng, cc.lat, w, h);
        Object.keys(S.routes[i]).forEach((rid) => {
          const r = RI[rid];
          const [rx, ry] = proj(r.lng, r.lat, w, h);
          const wgt = S.routes[i][rid];
          x.strokeStyle = rid === cc.home ? 'rgba(96,165,250,0.55)' : 'rgba(234,179,8,0.85)';
          x.lineWidth = Math.max(1, (S.cityState[i].load / 60) * wgt);
          x.setLineDash(rid === cc.home ? [] : [6, 4]);
          x.beginPath();
          x.moveTo(cx, cy);
          x.lineTo(rx, ry);
          x.stroke();
        });
        x.setLineDash([]);
        const s = S.cityState[i].s;
        x.fillStyle = s > 0.98 ? col.hit : s > 0.6 ? col.warn : col.db;
        x.beginPath();
        x.arc(cx, cy, 3 + Math.sqrt(S.cityState[i].load) / 2.5, 0, Math.PI * 2);
        x.fill();
        x.fillStyle = '#94a3b8';
        x.fillText(cc.n, cx + 8, cy + 4);
      });
      REGIONS.forEach((r) => {
        const R = S.regions[r.id];
        const [rx, ry] = proj(r.lng, r.lat, w, h);
        x.fillStyle = R.down ? '#3b0d0d' : '#0f2547';
        x.strokeStyle = R.down ? col.db : R.util > 1 ? col.warn : '#3b82f6';
        x.lineWidth = 2;
        x.fillRect(rx - 34, ry - 14, 68, 28);
        x.strokeRect(rx - 34, ry - 14, 68, 28);
        x.fillStyle = '#e2e8f0';
        x.fillText(r.name, rx - 26, ry - 1);
        x.fillStyle = R.down ? '#fca5a5' : R.util > 1 ? '#fde68a' : '#93c5fd';
        x.fillText(R.down ? 'DOWN' : sim.pct(Math.min(9.99, R.util), 0), rx - 26, ry + 11);
        if (R.down) {
          x.strokeStyle = col.db;
          x.beginPath();
          x.moveTo(rx - 34, ry - 14);
          x.lineTo(rx + 34, ry + 14);
          x.moveTo(rx + 34, ry - 14);
          x.lineTo(rx - 34, ry + 14);
          x.stroke();
        }
      });
    }

    function render() {
      $('#mr-clock').textContent = 'UTC ' + fmtT(S.t) + (S.t < S.nyeUntil ? '  🎆 NYE' : '');
      $('#mr-local').textContent = ['New York', 'London', 'São Paulo', 'San Francisco']
        .map((n) => n + ' ' + fmtT(S.t + CITIES.find((cc) => cc.n === n).tz * 60))
        .join(' · ');
      const av = S.availG[S.availG.length - 1];
      setStat('mr-s-avail', av == null ? '100%' : av.toFixed(2) + '%', av == null || av > 99.9 ? 'good' : av > 95 ? 'warn' : 'bad');
      setStat('mr-s-failed', F(S.failed), S.failed > 0 ? 'bad' : 'good');
      setStat('mr-s-hit', F(S.hit), S.hit ? 'warn' : null);
      setStat('mr-s-rec', F(S.rec), S.rec ? 'good' : null);
      setStat('mr-s-lost', F(S.lost), S.lost > 0 ? 'bad' : 'good');
      setStat('mr-s-upd', F(S.upd), S.upd > 0 ? 'bad' : 'good');
      const l = S.lat[S.lat.length - 1];
      setStat('mr-s-p99', l == null ? '—' : sim.fmtMs(l), l == null || l < 400 ? 'good' : l < 1500 ? 'warn' : 'bad');
      $('#mr-regions').innerHTML = REGIONS.map((r) => {
        const R = S.regions[r.id];
        const u = R.down ? 0 : Math.min(1.5, R.util);
        const cities = CITIES.filter((cc, i) => (S.routes[i][r.id] || 0) > 0.001).map((cc) => cc.n);
        return `<div class="mr-reg ${R.down ? 'down' : R.util > 1 ? 'hot' : ''}"><b>${r.name}</b> ${R.down ? '<span class="bad">DOWN</span>' : `<span class="${R.util > 1 ? 'bad' : R.util > 0.85 ? 'warn' : 'good'}">${sim.pct(Math.min(9.99, R.util), 0)} util</span>`}
          <div class="small muted">cap ${F(cap(r.id))} · eff ${F(R.eff)} · load ${F(R.load)}${R.warm < 0.99 && !R.down ? ' · ❄ cache ' + sim.pct(R.warm, 0) : ''}</div>
          <div class="meter"><div style="width:${(u / 1.5) * 100}%;background:${R.util > 1 ? col.db : R.util > 0.85 ? col.warn : col.hit}"></div></div>
          <div class="small dim">${cities.join(', ') || '—'}</div></div>`;
      }).join('');
      drawMap();
      sim.lineChart($('#mr-avail'), {
        series: [
          { name: 'global', color: col.cache, data: S.availG },
          { name: 'healthy-home cities', color: col.hit, data: S.availH },
        ],
        yMax: 100,
        yMin: 0,
        fmtY: (v) => v.toFixed(0) + '%',
      });
      sim.lineChart($('#mr-lat'), { series: [{ name: 'p99', color: col.miss, data: S.lat }], yMax: 3000, fmtY: (v) => v.toFixed(0) });
    }

    $('#mr-kill').addEventListener('click', () => {
      kill();
      render();
    });
    $('#mr-back').addEventListener('click', () => {
      failback();
      render();
    });
    $('#mr-bad').addEventListener('click', badDeploy);
    $('#mr-nye').addEventListener('click', () => {
      S.nyeUntil = S.t + 120;
      log.log(`🎆 ${fmtT(S.t)} New Year's Eve: demand ×1.8 in every city for 2 hours (globally coincident peak).`, 'warn');
    });
    $('#mr-pause').addEventListener('click', (e) => {
      S.paused = !S.paused;
      e.target.textContent = S.paused ? '▶ Resume' : '⏸ Pause';
    });
    $('#mr-reset').addEventListener('click', () => {
      reset();
      render();
    });
    const bindVal = (id, fmt) => {
      const el = $('#' + id);
      const out = $('#' + id + '-v');
      const upd = () => (out.textContent = fmt(el.value));
      el.addEventListener('input', upd);
      upd();
    };
    bindVal('mr-lag', (v) => v + ' s');
    bindVal('mr-head', (v) => v + '%');
    bindVal('mr-speed', (v) => v + ' min/tick');
    reset();
    tick();
    render();
    ctx.interval(() => {
      if (S.paused) return;
      const n = Number($('#mr-speed').value);
      for (let i = 0; i < n; i++) tick();
      render();
    }, 250);
  }

  /* ------------------------------------------------------------------ */
  /* Lab 2 — headroom calculator & cell blast radius                     */
  /* ------------------------------------------------------------------ */
  function lab2(root) {
    const $ = (s) => root.querySelector(s);
    const num = (id) => Number($('#' + id).value);
    const setStat = (id, v, tone) => {
      const el = $('#' + id);
      el.querySelector('.stat-value').textContent = v;
      el.className = 'stat' + (tone ? ' stat-' + tone : '');
    };
    let failedCells = null;

    function perRegion(N, L, k, mode, p, u) {
      if (k >= N) return Infinity;
      const own = L / N;
      // spread: failed load (k regions' worth) shared by N-k survivors; buddy: one survivor takes each failed region
      const extra = mode === 'spread' ? (k * own) / (N - k) : k * own;
      return (own + extra / (1 - p)) / u;
    }

    function update() {
      const N = num('mr2-n'),
        L = num('mr2-l'),
        k = Number($('#mr2-k').value),
        mode = $('#mr2-mode').value,
        p = num('mr2-p') / 100,
        u = num('mr2-u') / 100,
        cost = num('mr2-c');
      $('#mr2-n-v').textContent = N;
      $('#mr2-l-v').textContent = L + 'K rps';
      $('#mr2-p-v').textContent = num('mr2-p') + '%';
      $('#mr2-u-v').textContent = num('mr2-u') + '%';
      const C = perRegion(N, L, k, mode, p, u);
      if (!isFinite(C)) {
        ['mr2-s-per', 'mr2-s-tot', 'mr2-s-ovh', 'mr2-s-util', 'mr2-s-cost', 'mr2-s-extra'].forEach((id) => setStat(id, 'impossible', 'bad'));
      } else {
        const T = C * N;
        setStat('mr2-s-per', sim.fmt(C * 1000) + ' rps');
        setStat('mr2-s-tot', sim.fmt(T * 1000) + ' rps');
        const ovh = T / L - 1;
        setStat('mr2-s-ovh', '+' + sim.pct(ovh, 0), ovh > 1 ? 'bad' : ovh > 0.5 ? 'warn' : 'good');
        setStat('mr2-s-util', sim.pct(L / N / C, 0));
        setStat('mr2-s-cost', '$' + sim.fmt(T * cost) + '/mo');
        setStat('mr2-s-extra', '$' + sim.fmt((T - L) * cost) + '/mo', ovh > 1 ? 'bad' : 'warn');
      }
      const labels = [],
        values = [],
        colors = [];
      for (let n = 2; n <= 8; n++) {
        const c2 = perRegion(n, L, k, mode, p, u);
        labels.push('N=' + n);
        values.push(isFinite(c2) ? (c2 * n) / L : 0);
        colors.push(n === N ? sim.colors.accent : sim.colors.muted);
      }
      sim.barChart($('#mr2-chart'), { labels, values, colors, fmt: (v) => v.toFixed(2) + '×' });
      updateCells();
    }

    function updateCells(reshuffle) {
      const N = num('mr2-n'),
        cells = num('mr2-cells'),
        fo = num('mr2-fo') / 100;
      let cf = Math.min(num('mr2-cf'), cells);
      $('#mr2-cells-v').textContent = cells;
      $('#mr2-cf-v').textContent = cf;
      $('#mr2-fo-v').textContent = num('mr2-fo') + '%';
      const total = N * cells;
      if (reshuffle || !failedCells || failedCells.size !== cf || [...failedCells].some((x) => x >= total)) {
        failedCells = new Set();
        // a bad deploy wave lands in one region first: pick failing cells inside region 0 (or random region)
        const reg = reshuffle ? Math.floor(Math.random() * N) : 0;
        const pool = [];
        for (let i = 0; i < cells; i++) pool.push(reg * cells + i);
        while (failedCells.size < cf && pool.length) failedCells.add(pool.splice(Math.floor(Math.random() * pool.length), 1)[0]);
      }
      const blast = cf / total;
      setStat('mr2-s-blast', sim.pct(blast, 1), blast <= 0.05 ? 'good' : blast <= 0.15 ? 'warn' : 'bad');
      setStat('mr2-s-blast0', sim.pct(1 / N, 0), 'bad');
      const surv = cells - cf;
      setStat('mr2-s-cellload', surv > 0 ? '+' + sim.pct(cf / surv, 0) : 'evacuate cross-region', surv > 0 && cf / surv <= 0.34 ? 'good' : 'warn');
      setStat('mr2-s-cellcost', '+' + sim.pct(Math.max(0, cells - 1) * fo, 0) + ' of region', (cells - 1) * fo > 0.5 ? 'bad' : 'warn');
      let html = '';
      for (let r = 0; r < N; r++) {
        html += `<div class="small muted">region ${r + 1}</div><div class="mr-cellgrid">`;
        for (let i = 0; i < cells; i++) {
          const id = r * cells + i;
          const regionHasFail = [...failedCells].some((f) => Math.floor(f / cells) === r);
          const cls = failedCells.has(id) ? 'dead' : regionHasFail ? 'hot' : '';
          html += `<div class="mr-cell ${cls}" title="cell ${id}">${failedCells.has(id) ? '✖' : i + 1}</div>`;
        }
        html += '</div>';
      }
      $('#mr2-grid').innerHTML = html;
    }

    ['mr2-n', 'mr2-l', 'mr2-k', 'mr2-mode', 'mr2-p', 'mr2-u', 'mr2-c'].forEach((id) => $('#' + id).addEventListener('input', update));
    ['mr2-cells', 'mr2-cf', 'mr2-fo'].forEach((id) => $('#' + id).addEventListener('input', () => updateCells()));
    $('#mr2-shuffle').addEventListener('click', () => updateCells(true));
    update();
  }

  /* ------------------------------------------------------------------ */
  CA.register({
    id: 'multi-region-failover',
    section: 'global',
    order: 160,
    title: 'Multi-Region, Cells & Datacenter Failover',
    level: 'Expert',
    minutes: 45,
    labs: 2,
    tags: ['multi-region', 'failover', 'cells', 'rpo', 'rto', 'split brain', 'headroom', 'data residency', 'disaster recovery'],
    summary:
      'Home region per city, data classification, async replication RPO, failover runbooks, phone-held trip state, split brain fencing, cells and N+1 headroom — with a world failover simulator.',
    render(root, ctx) {
      root.innerHTML = [
        P.style,
        P.why,
        P.dialogue,
        P.classify,
        P.routing,
        P.topologies,
        P.replication,
        P.procedure,
        P.inflight,
        P.splitbrain,
        P.cells,
        P.capacity,
        P.lab1,
        P.lab2,
        P.spof,
        P.residency,
        P.drills,
        P.scenarios,
        P.hard,
        `<p class="small muted">Related: <a href="#/high-level-architecture">High-level architecture</a> ·
         <a href="#/trip-lifecycle">Trip lifecycle</a> · <a href="#/payments-ledger">Payments &amp; ledger</a> ·
         <a href="#/reliability-observability">Reliability &amp; load shedding</a> · <a href="#/uber-architecture-evolution">Uber's architecture evolution</a></p>`,
        P.quiz,
        P.takeaways,
      ].join('\n');
      lab1(root, ctx);
      lab2(root);
    },
  });
})();
