/* Module 07 — Caching, Kafka & Async Processing at Uber Scale */
(function () {
  const { c, sim } = CA;
  const S = {};

  /* ------------------------------------------------------------------ */
  /* Styles                                                              */
  /* ------------------------------------------------------------------ */
  S.style = () => `<style>
    .m-caching-and-queues .cq-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 6px 14px; margin: 8px 0; }
    .m-caching-and-queues .cq-grid label { font-size: 13px; display: flex; gap: 6px; align-items: center; }
    .m-caching-and-queues canvas.cq-anim { width: 100%; height: 360px; display: block; background: var(--bg2); border: 1px solid var(--border); border-radius: 8px; }
    .m-caching-and-queues canvas.cq-chart { width: 100%; height: 200px; display: block; background: var(--bg2); border: 1px solid var(--border); border-radius: 8px; margin-top: 8px; }
    .m-caching-and-queues canvas.cq-trade { width: 100%; height: 260px; display: block; background: var(--bg2); border: 1px solid var(--border); border-radius: 8px; margin-top: 8px; }
    .m-caching-and-queues .cq-two { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
    @media (max-width: 900px) { .m-caching-and-queues .cq-two { grid-template-columns: 1fr; } }
    .m-caching-and-queues .cq-small td, .m-caching-and-queues .cq-small th { font-size: 12px; padding: 3px 6px; }
  </style>`;

  /* ------------------------------------------------------------------ */
  /* Intro                                                               */
  /* ------------------------------------------------------------------ */
  S.intro = () => `
    <h2>Two tools that buy you an order of magnitude — and their bills</h2>
    <p>At Uber scale almost every hot read path is served from memory and almost every side effect happens asynchronously. Caches turn
    "100K reads/s against a database" into "100K reads/s against RAM with 1–5% falling through". Kafka turns "the trip service must call
    receipts, notifications, ratings, fraud, analytics and payouts before returning" into "the trip service commits and publishes one event". Both are
    <b>multipliers</b>: they multiply capacity when healthy and multiply damage when they fail — stampedes, stale data, hot partitions, duplicate side effects,
    poison messages, rebalance storms. This module covers both at the level of keys, TTLs, partition counts and consumer configs.</p>
    ${c.table(
      ['Cache at Uber-like scale', 'Key', 'Freshness / TTL', 'Invalidation', 'Hit ratio (estimate)', 'If it fails'],
      [
        ['<b>Supply / geo index</b> (in-memory)', 'H3 cell → drivers', 'Seconds (driver pings every ~4 s)', 'Overwritten by the next ping; driver TTL ~30 s', 'n/a — it is the read model', 'Matching blind for that area → rebuild from location stream'],
        ['<b>ETA cache</b>', '(origin cell, dest cell, time bucket)', '1–5 min', 'TTL; flush on major incident/closure', '40–80% (skewed: airports, downtown)', 'Routing engine overload (stampede)'],
        ['<b>Fare quote</b> (price lock)', 'quote_id', '~2–5 min validity (product decision)', 'Never invalidated — it is a commitment', '100% (must exist)', 'Rider sees a different price → must re-quote; store, don\'t "cache"'],
        ['<b>User profile / payment methods</b>', 'user_id', 'Minutes; RYW after edits', 'Delete on write + CDC', '95–99%', 'DB read amplification on every request'],
        ['<b>City / product config</b> (L1 in-process)', 'config version', 'Seconds after publish', 'Push (watch) + version check', '~100%', 'Stale pricing rules/geofences → wrong fares'],
        ['<b>Docstore integrated cache</b> (CacheFront)', 'row / query key', 'Seconds after commit', 'CDC-driven + TTL', 'High (Uber reported &gt;40M reads/s served)', 'Load falls to storage engine'],
        ['<b>Negative cache</b>', 'unknown promo, no route, banned device', '30–300 s', 'TTL; delete on create', 'Varies', 'Abuse traffic hits DB'],
      ]
    )}
    ${c.callout('info', 'Assumptions used in the numbers', `~1–1.5M location pings/s globally at peak (estimate), ~25–30M trips/day, ~50–100K ETA requests/s at peak (estimate: every app open, search, dispatch candidate scoring),
      messages ~200–500 B. Kafka broker: ~50–100 MB/s sustained write per broker with RF 3 (estimate, hardware-dependent); a single partition comfortably handles ~5–10 MB/s.
      Uber-internal systems (CacheFront, uReplicator, Consumer Proxy, retry/DLQ design) are described from Uber Engineering blog posts; anything not stated publicly is labelled an estimate.`)}
  `;

  /* ------------------------------------------------------------------ */
  /* Interview dialogue                                                  */
  /* ------------------------------------------------------------------ */
  S.dialogue = () => `
    <h2>The interview: "Make ETA cheap and keep surge fresh"</h2>
    ${c.dialogue(
      [
        { who: 'i', text: `ETA requests hit 80K/s at peak and the routing engine costs us a lot. How would you cache ETAs?` },
        { who: 'bad', text: `Put Redis in front, key by origin lat/lng + destination lat/lng, TTL one hour.` },
        { who: 'good', text: `Raw coordinates are effectively unique per request — the hit ratio would be ~0%. And a one-hour TTL ignores that traffic changes in minutes. The key must be <b>quantized</b> and the TTL bounded by how fast the answer changes.` },
        { who: 'c', text: `The key is <code>(H3(origin, r), H3(dest, r), time_bucket)</code>. Resolution trades hit ratio for accuracy: at res 8 (~0.46 km edge) quantization adds maybe 1–2 minutes of error in a city at 25 km/h; at res 7 (~1.2 km) several minutes. I'd use res 8 or 9 at the origin (pickup accuracy matters most) and coarser at the destination for long trips. TTL 1–5 minutes, plus jitter, and the time bucket in the key so morning and evening never share an entry. Then I'd measure the <b>accuracy error</b> of cached vs fresh ETAs on a sample, not just hit ratio.` },
        { who: 'i', text: `What hit ratio do you expect?` },
        { who: 'c', text: `Depends on skew. Airport↔downtown and stadium pairs are extremely hot; the long tail of suburb-to-suburb pairs is nearly unique. With Zipf-like demand I'd guess 40–70% at res 8 with a 2-minute TTL — I'd prove it by replaying a day of request logs through a cache simulator before building anything. And I'd only cache the <b>pre-pickup</b> ETA for display; dispatch scoring of candidate drivers uses driver-specific positions and is computed fresh, batched (one-to-many matrix calls).` },
        { who: 'i', text: `The airport→downtown entry expires at 18:00:00 and 3,000 requests/s want it. What happens?` },
        { who: 'c', text: `Without protection, every request that arrives during the ~100 ms recompute also misses — ~300 identical routing calls, and if many hot keys were written together (after a deploy or a cache flush) they expire together and the routing engine gets a synchronized wall. Three defences: <b>single-flight</b> (one in-flight recompute per key; others wait or get the stale value), <b>stale-while-revalidate</b> (serve the old ETA for a grace window while one request refreshes), and <b>TTL jitter</b> (±10–20%) so expiries spread out. For the very hottest keys, <b>probabilistic early refresh</b> (XFetch) refreshes before expiry.` },
        { who: 'i', text: `Switch topics. Surge pricing consumes driver locations and ride requests from Kafka. During a big event the surge multiplier stops reacting. Why?` },
        { who: 'bad', text: `Kafka is slow under load; add more brokers.` },
        { who: 'good', text: `Brokers are rarely the bottleneck; consumers are. The question is lag — and which partitions are lagging.` },
        { who: 'c', text: `First look at <b>consumer lag per partition</b> and the age of the oldest unconsumed message. If the topic is keyed by city, the event city's partition is hot: one partition can only be consumed by one consumer in the group, so adding consumers doesn't help and that city's surge is computed on data minutes old. Fix: key by <b>H3 cell</b> (or driver_id) so a city spreads across many partitions, and aggregate per city downstream. Second suspect: <b>rebalances</b> — if consumers exceed <code>max.poll.interval.ms</code> during the spike, they're kicked out, the group rebalances, everyone pauses, lag grows further. Cooperative-sticky assignment and static membership stop that storm.` },
        { who: 'i', text: `Keying by H3 cell breaks per-driver ordering when a driver crosses a cell boundary. Is that OK?` },
        { who: 'c', text: `For surge it is — surge counts supply and demand per cell per window; the order of two pings from one driver doesn't change the count, and I'd use the event timestamp, not arrival order, with a small allowed lateness. For the <b>supply index</b> it isn't: there I'd key by driver_id so the latest position always wins, or carry a per-driver sequence number and drop older updates. Pick the key per consumer's correctness need — sometimes that means two topics, or re-keying in a stream processor.` },
        { who: 'i', text: `Last: the payments consumer double-charged some riders after a deploy. What happened?` },
        { who: 'c', text: `At-least-once delivery did exactly what it promises. The consumer charged, then crashed (or was rebalanced) before committing the offset; the new owner re-read the message and charged again. Kafka's exactly-once only covers Kafka-to-Kafka; an external payment API needs an <b>idempotency key</b> — <code>trip_id + ":capture"</code> — passed to the PSP and recorded in a dedupe table in the same transaction as the ledger entry. Then duplicates become no-ops, and I can replay the topic safely.` },
      ],
      'Mock interview — staff candidate on caching and Kafka'
    )}
    ${c.callout('tip', 'What the interviewer is scoring', `Quantized keys with explicit accuracy trade-offs, stampede defences, lag measured per partition, partition keys chosen per consumer's ordering need, rebalance mechanics, and idempotency as the real exactly-once.`)}
  `;

  /* ------------------------------------------------------------------ */
  /* Cache patterns                                                      */
  /* ------------------------------------------------------------------ */
  S.patterns = () => `
    <h2>Cache patterns and the consistency traps inside them</h2>
    ${c.table(
      ['Pattern', 'Read path', 'Write path', 'Use at Uber-like scale', 'Trap'],
      [
        ['<b>Cache-aside</b>', 'App reads cache; on miss reads DB and sets', 'App writes DB, then <b>deletes</b> key', 'Profiles, payment methods, most entity reads', 'Race: stale set after delete (below)'],
        ['<b>Read-through</b>', 'Cache library loads on miss', '—', 'Integrated caches (CacheFront in Docstore\'s query layer)', 'Loader becomes a hidden dependency'],
        ['<b>Write-through</b>', 'Cache always populated', 'Write DB and cache synchronously', 'Small, hot, read-after-write data', 'Two writes, partial failure'],
        ['<b>Write-behind</b>', 'Cache is source for reads', 'Cache acks, flushes to DB later', 'Counters, presence, live locations (where loss is OK)', 'Data loss on cache failure'],
        ['<b>Refresh-ahead</b>', 'Refresh before expiry', '—', 'Hot ETA pairs, config', 'Wasted refreshes on cold keys'],
      ]
    )}
    <h3>The cache-aside race (and how to close it)</h3>
    ${c.diagram(`
  t0  Reader A: GET user:42 → miss
  t1  Reader A: SELECT … FROM users WHERE id=42  → v1 (old row)
  t2  Writer B: UPDATE users SET … → v2 ; DEL user:42
  t3  Reader A: SET user:42 = v1  (TTL 1h)          ← stale value cached for an hour
`, 'Classic cache-aside race: the delete happens between the reader\'s DB read and its cache set')}
    <p>Closing it: <b>(1) versioned sets</b> — store the row version and only set if newer (Lua compare-and-set); <b>(2) leases</b> (Facebook's memcache paper):
    a miss returns a lease token, a delete invalidates outstanding leases, a set without a valid lease is dropped — this also throttles stampedes;
    <b>(3) CDC-driven invalidation</b> — delete (or update) from the binlog stream after commit, which also catches writes from other services and
    backfills; <b>(4) short TTLs</b> as the safety net so any missed invalidation self-heals.</p>
    ${c.code(`-- KEYS[1] = cache key, ARGV[1] = version, ARGV[2] = value, ARGV[3] = ttl seconds
-- Only overwrite if the incoming version is newer than what's cached (or nothing cached).
local cur = redis.call('HGET', KEYS[1], 'v')
if cur and tonumber(cur) >= tonumber(ARGV[1]) then
  return 0
end
redis.call('HSET', KEYS[1], 'v', ARGV[1], 'd', ARGV[2])
redis.call('EXPIRE', KEYS[1], ARGV[3])
return 1`, { lang: 'lua', title: 'Version-guarded cache set (Redis Lua)' })}
    ${c.callout('warn', 'Delete, don\'t update, on write (usually)', `Updating the cache from the writer races with other writers (two writers can set in the opposite order of their commits). Deleting is idempotent and order-insensitive.
      Exception: CDC-driven updates in commit order with version guards — that's what integrated caches do.`)}
  `;

  /* ------------------------------------------------------------------ */
  /* Uber caches in detail                                               */
  /* ------------------------------------------------------------------ */
  S.uberCaches = () => `
    <h2>Uber's caches, one by one</h2>
    <h3>1. The supply index <i>is</i> a cache</h3>
    <p>The in-memory geo index (cell → available drivers) is a derived, volatile view of the location stream. Treat it like a cache: it can be rebuilt
    (replay the last ~30 s of the driver-locations topic or wait for the next pings), entries expire (a driver with no ping for ~30 s is dropped), and it is
    eventually consistent with the durable driver state. The difference from a classic cache is that there is no "miss → load from DB" path: a miss means
    "no driver here", so <b>cold</b> index nodes are dangerous (see <a href="#/application-scaling">Application scaling</a>, warm handoff).</p>

    <h3>2. ETA cache: quantize, bucket, bound the TTL</h3>
    ${c.code(`import h3  # h3-py v4

def eta_key(o_lat, o_lng, d_lat, d_lng, now_s, res_o=9, res_d=8, bucket_s=300):
    # Origin finer (pickup accuracy matters), destination coarser (long trips tolerate it)
    o = h3.latlng_to_cell(o_lat, o_lng, res_o)
    d = h3.latlng_to_cell(d_lat, d_lng, res_d)
    tb = now_s // bucket_s            # 5-min bucket: rush hour never shares with off-peak
    return f"eta:v3:{o}:{d}:{tb}"

def get_eta(o_lat, o_lng, d_lat, d_lng, now_s):
    k = eta_key(o_lat, o_lng, d_lat, d_lng, now_s)
    hit = redis.get(k)
    if hit is not None:
        return float(hit)
    # single-flight: only one caller recomputes; others briefly wait or fall back
    if redis.set(k + ":lock", "1", nx=True, px=2000):
        eta = routing.eta(o_lat, o_lng, d_lat, d_lng)      # ~20–80 ms
        ttl = int(120 * random.uniform(0.85, 1.15))          # jitter ±15%
        redis.set(k, eta, ex=ttl)
        return eta
    return wait_for_or_fallback(k, timeout_ms=60, fallback=haversine_eta(o_lat, o_lng, d_lat, d_lng))`, { lang: 'python', title: 'ETA cache key and single-flight (illustrative)' })}
    ${c.table(
      ['H3 resolution', 'Avg edge length (approx.)', 'Cells to cover a 30×30 km city', 'Quantization error at 25 km/h (rough)', 'Typical use'],
      [
        ['6', '~3.2 km', '~25–35', 'several minutes', 'Surge regions (coarse), city-level aggregates'],
        ['7', '~1.2 km', '~180–200', '~2–4 min', 'Surge cells, destination side of long trips'],
        ['8', '~0.46 km', '~1,250', '~1 min', 'ETA cache key, supply search ring'],
        ['9', '~0.17 km', '~8,700', '&lt; 30 s', 'Pickup-side keys, dispatch'],
      ]
    )}

    <h3>3. Fare quotes: a commitment, not a cache</h3>
    <p>When the rider sees "$23.40" and taps Request, Uber's upfront pricing honours that price for a short validity window. That quote must be
    <b>stored durably</b> (quote_id → price, surge multiplier, route, expiry, signature) — if the "cache" evicts it, you either break the promise or
    re-price. Use a store with TTL semantics (Redis with persistence + replica is common for short-lived quotes; a DB row for audit), make the quote
    id a signed token so the trip request can be validated even if the store is degraded, and log every quote for pricing analytics.</p>

    <h3>4. Profiles and payment methods: cache-aside with RYW</h3>
    <p>Read on nearly every request, written rarely. Cache-aside with delete-on-write and CDC invalidation; for read-your-writes after a user edits
    their payment method, the write path returns a version and the next read bypasses the cache if the cached version is older. Payment-method
    <i>tokens</i> are sensitive: cache only the non-sensitive projection (last4, type, default flag), never PANs.</p>

    <h3>5. City config: L1 in-process with push invalidation</h3>
    ${c.code(`// Each pod keeps the whole city/product config in memory (a few MB), versioned.
type ConfigCache struct {
    mu      sync.RWMutex
    version int64
    cities  map[string]*CityConfig
}

func (c *ConfigCache) Run(ctx context.Context, store ConfigStore) {
    // 1) watch for pushes (etcd/ZooKeeper watch, or a pub/sub "config-updated" event)
    ch := store.Watch(ctx, "/config/cities")
    // 2) also poll as a safety net in case a push is lost
    tick := time.NewTicker(30*time.Second + time.Duration(rand.Intn(10))*time.Second)
    for {
        select {
        case <-ch:
        case <-tick.C:
        case <-ctx.Done():
            return
        }
        v, snap, err := store.LoadIfNewer(ctx, c.version)
        if err != nil || snap == nil {
            continue // keep serving last good config — never empty the cache on error
        }
        if err := validate(snap); err != nil {
            metrics.Inc("config_rejected"); continue
        }
        c.mu.Lock(); c.version, c.cities = v, snap; c.mu.Unlock()
    }
}`, { lang: 'go', title: 'L1 config cache: push + poll, last-known-good, validation' })}
    <p>Two rules matter more than the code: <b>last-known-good</b> (a config store outage must not empty caches) and <b>staged rollout</b> of config
    itself (config changes cause as many incidents as code; roll out per city with automated rollback).</p>

    <h3>6. Negative caching</h3>
    <p>Cache "not found" for things abusers or buggy clients hammer: invalid promo codes, unknown referral ids, non-serviceable areas ("no products here"),
    blocked device fingerprints. Short TTL (30–300 s), explicit delete when the thing is created, and a distinct sentinel value so "cached absence"
    isn't confused with "cache miss".</p>

    <h3>7. Hot keys: the airport problem</h3>
    <p>A single Redis key served from one shard tops out around ~100K+ simple ops/s on one core (estimate); airport supply/queue keys and the hottest ETA pairs can
    approach that during peaks. Mitigations: an <b>L1 in-process cache</b> with a 1–2 s TTL in front of Redis (cuts hot-key traffic by the number of pods);
    <b>key replication</b> (<code>key#0..key#7</code> on different shards, read a random replica, write all); <b>splitting</b> the value (airport queue by
    terminal); and detecting hot keys continuously (client-side sampling, <code>redis-cli --hotkeys</code> with LFU policy).</p>
  `;

  /* ------------------------------------------------------------------ */
  /* CacheFront                                                          */
  /* ------------------------------------------------------------------ */
  S.cachefront = () => `
    <h2>CacheFront: an integrated cache for Docstore</h2>
    <p>In 2024 Uber described <b>CacheFront</b> (<i>"How Uber Serves Over 40 Million Reads Per Second from Online Storage Using an Integrated Cache"</i>).
    The design choices, as described publicly, are a good template for "how do I cache in front of a sharded database without every team writing cache code":</p>
    <ul>
      <li><b>Integrated into the database's query layer.</b> Docstore's stateless query engine does cache-aside against Redis on behalf of callers — teams opt in per table instead of writing cache logic.</li>
      <li><b>CDC-driven invalidation.</b> Docstore's change-data-capture stream (tailing MySQL binlogs) invalidates or refreshes cached rows shortly after commit, which keeps the cache consistent with writes from <i>any</i> path, not only the write API.</li>
      <li><b>TTL as a safety net</b>, plus write-path invalidation where appropriate, so the staleness window is bounded even if an event is missed.</li>
      <li><b>Measured consistency.</b> Uber described a component that compares cached values against the database/stream to quantify staleness, rather than assuming it.</li>
      <li><b>Resilience controls</b>: timeouts tuned to Redis latency, circuit breaking on unhealthy cache nodes, and falling back to storage when the cache misbehaves — with care so that a cache failure doesn't flood the storage engine.</li>
      <li><b>Multi-region</b>: Uber described warming caches in the remote region so a regional failover doesn't start cold.</li>
    </ul>
    ${c.diagram(`
   service ──► Docstore query engine ──(1) GET row key──► Redis cluster
                    │      ▲                               │ hit → return
                    │      └──────(3) SET (versioned)──────┘
                    │ (2) miss → read
                    ▼
              storage engine (MySQL, Raft-replicated partitions)
                    │ binlog
                    ▼
              CDC stream ──► invalidator ──(4) DEL / update by version──► Redis
`, 'Integrated cache with CDC invalidation (simplified from Uber\'s public description)')}
    ${c.callout('key', 'Why integrate the cache into the storage layer?', `Because the hard parts — invalidation on every write path, version ordering, stampede protection, failure fallback, measuring staleness — are the same for every table.
      Solving them once, next to the CDC stream, beats 200 teams each getting cache-aside subtly wrong.`)}
  `;

  /* ------------------------------------------------------------------ */
  /* Stampede                                                            */
  /* ------------------------------------------------------------------ */
  S.stampede = () => `
    <h2>Cache stampedes: the math</h2>
    <p>When a key with request rate λ expires and recomputation takes τ, the number of duplicate recomputations without protection is ≈ <b>λ·τ</b>.
    For the airport pair at λ = 3,000/s and τ = 100 ms that's 300 identical routing calls. Worse is <b>correlated expiry</b>: if 50,000 keys were filled in
    the same minute (after a cache flush, a deploy that changed the key version, or a regional failover onto a cold cache) they expire in the same minute,
    and the backend sees the entire hit traffic as misses. If the backend slows down under that load, τ grows, λ·τ grows — a positive feedback loop.</p>
    ${c.table(
      ['Defence', 'Mechanism', 'Cost'],
      [
        ['<b>Single-flight / request coalescing</b>', 'One in-flight load per key (per process via a map of futures; cluster-wide via <code>SET key:lock NX PX</code> lease)', 'Waiters add latency ≈ τ; lock holder failure needs a lease timeout'],
        ['<b>Stale-while-revalidate</b>', 'Keep the value past its soft TTL; serve stale while one caller refreshes', 'Bounded staleness (grace window)'],
        ['<b>TTL jitter</b>', 'TTL × U(0.85, 1.15) de-synchronizes expiries', 'Slightly less predictable freshness'],
        ['<b>Probabilistic early expiration</b> (XFetch)', 'Refresh early with probability rising as expiry approaches, weighted by recompute cost', 'A few extra refreshes for hot keys'],
        ['<b>Warm before cutover</b>', 'Pre-fill a new cache/key version from the old one or from logs before switching reads', 'Engineering effort per migration'],
        ['<b>Backend protection</b>', 'Concurrency limit + load shedding on the routing engine; fall back to a cheap estimate (haversine × city speed)', 'Lower-quality answers under stress'],
      ]
    )}
    ${c.code(`// XFetch (Vattani et al.): recompute early with probability that grows near expiry.
// delta = how long the last recompute took; beta > 1 favours earlier refresh.
func shouldRefreshEarly(now, expiry time.Time, delta time.Duration, beta float64) bool {
    r := rand.Float64()
    early := time.Duration(float64(delta) * beta * -math.Log(r))
    return now.Add(early).After(expiry)
}

// golang.org/x/sync/singleflight — coalesce concurrent loads of the same key in one process
var g singleflight.Group
func etaCached(ctx context.Context, key string, load func() (float64, error)) (float64, error) {
    if v, ok := l1.Get(key); ok { return v, nil }
    v, err, _ := g.Do(key, func() (any, error) { return load() })
    if err != nil { return 0, err }
    return v.(float64), nil
}`, { lang: 'go', title: 'XFetch + singleflight' })}
  `;

  /* ------------------------------------------------------------------ */
  /* Cache tier sizing & operations                                      */
  /* ------------------------------------------------------------------ */
  S.cacheOps = () => `
    <h2>Sizing and operating the cache tier</h2>
    <h3>Memory math (ETA cache, one large region — estimates)</h3>
    ${c.code(`Distinct live keys  ≈ requests/s × TTL × (1 − hit ratio)       (each miss creates a key that lives one TTL)
                    ≈ 60,000 × 120 × 0.3  ≈ 2.2M keys
Bytes per key       ≈ key 40 B + value 16 B (eta, computed_at) + Redis overhead ~60–80 B ≈ 130 B
Memory              ≈ 2.2M × 130 B ≈ 290 MB  (+ replicas, + 2× headroom for fragmentation and growth) → ~1.2 GB

Throughput          60K req/s gets → a single Redis shard does ~100K simple ops/s, but you want < 50% CPU for p99,
                    and hot keys concentrate on one shard  →  6–12 shards (Redis Cluster: 16,384 hash slots spread over them)
Network             60K × ~100 B ≈ 6 MB/s — trivial; the limit is per-shard CPU and hot keys, not bytes`, { lang: 'text', title: 'ETA cache sizing' })}
    <p>The lesson: ETA caches are small; <b>profile/session caches</b> (tens of millions of users × KBs) and <b>CacheFront-style row caches</b> are where memory dominates.
    Size with <code>maxmemory</code> at ~70–75% of RAM, and choose the eviction policy deliberately: <code>allkeys-lru</code>/<code>allkeys-lfu</code> for pure caches,
    <code>volatile-ttl</code> when some keys must never be evicted (but then don't co-locate commitments like fare quotes in an evicting cache at all).</p>
    ${c.code(`# redis.conf for a pure cache shard
maxmemory 24gb                 # on a 32 GB node: leave room for fork/COW, buffers, fragmentation
maxmemory-policy allkeys-lfu   # frequency-aware: airport keys stay, one-off pairs go
lazyfree-lazy-eviction yes     # free memory in a background thread
appendonly no                  # a cache that needs AOF is not a cache
save ""                        # no RDB snapshots (forking a 24 GB process causes latency spikes)
timeout 0
tcp-keepalive 60
client-output-buffer-limit pubsub 32mb 8mb 60
latency-monitor-threshold 10`, { lang: 'conf', title: 'redis.conf (cache shard)' })}
    <h3>Hot keys</h3>
    <p>A Redis shard is single-threaded for commands: if one key (the airport pair, the NYC city config, a celebrity profile) gets 150K reads/s, that shard melts regardless of cluster size.
    Defences, in order: (1) <b>L1 near-cache</b> in each app process (Caffeine/ristretto, 1–5 s TTL) — 500 pods × 1 refresh per 2 s = 250 req/s to Redis instead of 150K; (2) <b>key replication</b>:
    write <code>k#0…k#7</code>, read a random suffix (8× spread; writes/invalidations ×8); (3) read from replicas for that keyspace; (4) detect hot keys online (client-side sampling, or
    <code>redis-cli --hotkeys</code> with LFU policy) and promote them automatically.</p>
    <h3>Cache failure modes you must design for</h3>
    ${c.table(
      ['Failure', 'What happens', 'Mitigation'],
      [
        ['Shard failover (replica promoted)', 'Async replication → a few seconds of writes lost; brief errors', 'Clients treat errors as misses with a <b>circuit breaker</b> + concurrency limit to the backend'],
        ['Whole cache cluster down', 'Backend sees 100% of traffic (e.g. 20–50× normal DB reads)', 'Capacity plan the backend for a degraded mode, shed low-priority reads, serve L1/stale'],
        ['Cold cache after deploy / region failover', 'Stampede (see above), minutes of elevated latency', 'Warm from the old version or the peer region; ramp traffic gradually'],
        ['Invalidation lost', 'Stale value until TTL', 'CDC-driven invalidation + TTL backstop + versioned sets'],
        ['Memory full + noeviction', 'Writes fail (OOM command not allowed)', 'Use an eviction policy for caches; alert at 80% memory'],
        ['Big keys (MB-sized values)', 'Network spikes, slow DEL blocks the shard', 'Cap value size; UNLINK; split into smaller keys'],
      ]
    )}
    ${c.callout('key', 'Multi-region caches', `Caches are <b>regional</b> and never the replication mechanism. Each region's cache is filled from its regional store and invalidated by that region's CDC stream.
      After a regional failover, the surviving region's cache has never seen the failed region's hot keys — budget for that cold-start load in failover capacity plans
      (see <a href="#/multi-region-failover">Multi-region failover</a>).`)}
  `;

  /* ------------------------------------------------------------------ */
  /* Kafka backbone                                                      */
  /* ------------------------------------------------------------------ */
  S.kafka = () => `
    <h2>Kafka as the backbone</h2>
    <p>Uber has publicly described running one of the largest Kafka deployments, carrying trillions of messages per day across real-time and batch pipelines.
    Almost every domain event flows through it. A representative topic layout (names, sizes and configs are illustrative estimates):</p>
    ${c.table(
      ['Topic', 'Key', 'Rate (peak, est.)', 'Partitions', 'Retention / cleanup', 'Main consumers'],
      [
        ['<code>driver-locations</code>', 'driver_id', '~1–1.5M msg/s, ~250 MB/s', '256–512 per region', '24–72 h, delete', 'Supply index, ETA/traffic, breadcrumbs writer, fraud, lake'],
        ['<code>driver-locations-by-cell</code>', 'H3 res-7 cell', 'same (re-keyed by a stream job)', '256', '6 h, delete', 'Surge, heatmaps'],
        ['<code>trip-events</code>', 'trip_id', '~20–50K msg/s', '128', '7 d, delete (+ lake forever)', 'Receipts, notifications, ratings, payments, ETL'],
        ['<code>payments</code>', 'trip_id / account_id', '~5–10K msg/s', '64', '7–30 d', 'Ledger, payouts, reconciliation'],
        ['<code>surge-signals</code>', 'H3 cell', '~10K msg/s', '64', '1 d', 'Pricing service, maps UI'],
        ['<code>driver-state</code>', 'driver_id', 'low', '64', '<b>compact</b>', 'Bootstrap of index/state for new consumers'],
        ['<code>*.retry-1m</code>, <code>*.dlq</code>', 'original key', 'small', 'match source', '7–14 d', 'Reprocessing, on-call tooling'],
      ]
    )}

    <h3>Partition count math</h3>
    ${c.code(`Inputs (driver-locations, one region, estimates):
  produce rate        = 600K msg/s × 220 B ≈ 132 MB/s
  per-partition limit ≈ 5 MB/s write comfortably (broker disk/network, replication, consumer fetch)
  per-consumer speed  = 15K msg/s (deserialize + update in-memory index)

  partitions for throughput  = 132 / 5        ≈ 27
  partitions for consumers   = 600K / 15K      = 40 consumers ⇒ ≥ 40 partitions
  headroom ×2–3 for peaks and growth, and room to scale consumers without re-partitioning
  ⇒ 128 partitions (power of two only for tidy hashing math — not required)

  Cost side: each partition = files + replication fetchers + leader elections on failover.
  Keep per-broker partition counts in the low thousands; adding partitions later CHANGES key→partition
  mapping (hash(key) % N), breaking per-key ordering at the moment of change.`, { lang: 'text', title: 'Sizing a topic' })}

    <h3>Partition key: ordering vs balance</h3>
    ${c.table(
      ['Key', 'Ordering guarantee', 'Balance', 'Good for', 'Bad for'],
      [
        ['<b>driver_id</b>', 'All pings of a driver in order', 'Excellent (millions of keys)', 'Supply index (latest wins), per-driver state machines, fraud per driver', 'Per-cell aggregates need a shuffle'],
        ['<b>H3 cell</b>', 'All events of a cell in order; a driver crossing cells hops partitions', 'Good at res 7–8; airport/downtown cells can be hot', 'Surge, heatmaps, cell-local aggregation', 'Per-driver ordering (fix with sequence numbers)'],
        ['<b>city</b>', 'Per-city order', '<b>Terrible</b> — Zipfian, NYE spikes; one partition caps a city\'s throughput at one consumer', 'Tiny topics', 'Anything big'],
        ['<b>none / random</b>', 'None', 'Perfect', 'Stateless fan-out (analytics sinks)', 'Anything stateful'],
      ]
    )}

    <h3>Consumer groups, lag, rebalances</h3>
    <p>A partition is consumed by exactly one member of a group, so <b>max parallelism = partition count</b>. Lag (log-end offset − committed offset) per
    partition is the key metric, but alert on <b>time lag</b> (age of the oldest unconsumed message), because 100K messages of lag is 0.2 s on one topic and an hour on another.
    Rebalances are the classic self-inflicted outage:</p>
    ${c.code(`# consumer.properties — settings that decide whether a spike becomes a rebalance storm
group.id=surge-aggregator
partition.assignment.strategy=org.apache.kafka.clients.consumer.CooperativeStickyAssignor  # incremental: only moved partitions pause
group.instance.id=surge-aggregator-\${POD_ORDINAL}   # static membership: restarts within session timeout don't rebalance
session.timeout.ms=45000           # heartbeat-based liveness (background thread)
heartbeat.interval.ms=3000
max.poll.interval.ms=300000        # max time between poll() calls before the member is kicked out
max.poll.records=500               # keep per-poll work bounded so processing < max.poll.interval
enable.auto.commit=false           # commit after processing (at-least-once)
auto.offset.reset=latest           # for live location data; 'earliest' for ledgers
fetch.min.bytes=65536
fetch.max.wait.ms=50`, { lang: 'conf', title: 'Kafka consumer configuration' })}
    ${c.callout('warn', 'How a spike becomes a rebalance storm', `Traffic doubles → each poll's batch takes longer to process → a consumer exceeds <code>max.poll.interval.ms</code> → it's evicted → <b>eager</b> rebalance stops <i>all</i> consumers →
      lag jumps → the next batches are bigger and slower → more evictions. Bounded batches, cooperative assignment, static membership, and processing off the poll thread (with pause/resume per partition) break the loop.`)}

    <h3>Delivery semantics: idempotency is the real exactly-once</h3>
    ${c.table(
      ['Semantics', 'How', 'Where it holds', 'Uber-style use'],
      [
        ['At-most-once', 'Commit offset before processing', 'Loss on crash', 'Metrics sampling, non-critical analytics'],
        ['At-least-once', 'Process, then commit', 'Duplicates on crash/rebalance', 'Default for everything + idempotent consumers'],
        ['Exactly-once (Kafka EOS)', 'Idempotent producer + transactions + <code>read_committed</code>; consume-transform-produce atomically', '<b>Kafka → Kafka only</b>', 'Stream jobs (re-keying, aggregation) in Kafka Streams/Flink'],
        ['Effectively-once (end-to-end)', 'At-least-once + idempotency key / dedupe table / versioned upsert at the sink', 'Any sink you control', 'Payments, ledger, notifications, indexes'],
      ]
    )}
    ${c.code(`-- Payments consumer: dedupe + side effect record in ONE local transaction
BEGIN;
INSERT INTO processed_events (event_id, consumer, processed_at)
VALUES (:event_id, 'capture', NOW())
ON CONFLICT (event_id, consumer) DO NOTHING;           -- Postgres; MySQL: INSERT IGNORE
-- if 0 rows inserted → duplicate → ROLLBACK and commit the Kafka offset

INSERT INTO ledger_entries (entry_id, account_id, trip_id, amount_cents, direction, idempotency_key)
VALUES (...), (...);                                   -- double-entry pair
COMMIT;
-- The PSP call itself carries Idempotency-Key: trip_id + ':capture:1' so a retried HTTP call can't charge twice.`, { lang: 'sql', title: 'Idempotent consumer (inbox / dedupe table)' })}
    ${c.code(`Properties p = new Properties();
p.put("bootstrap.servers", "kafka-region-a:9092");
p.put("acks", "all");                         // wait for in-sync replicas (with min.insync.replicas=2, RF=3)
p.put("enable.idempotence", "true");          // no duplicates from producer retries, per-partition order kept
p.put("max.in.flight.requests.per.connection", "5");
p.put("compression.type", "zstd");            // location pings compress ~3–5×
p.put("linger.ms", "10");                     // batch for throughput (+≤10 ms latency)
p.put("batch.size", "262144");
p.put("buffer.memory", "134217728");          // 128 MB: when full, send() blocks up to max.block.ms → backpressure
p.put("max.block.ms", "200");                 // fail fast rather than hang the request thread
p.put("delivery.timeout.ms", "30000");`, { lang: 'java', title: 'Producer configuration for durable, ordered, batched sends' })}

    <h3>Retention and compacted topics</h3>
    <p><b>Delete</b> retention keeps a time window (hours for locations, days for domain events) — enough to replay after a consumer bug.
    <b>Compacted</b> topics keep the latest value per key forever: perfect for <code>driver-state</code>, config, and any "bootstrap the current state" use — a new
    supply-index node can read the compacted topic to warm up, then switch to the live topic. Tombstones (null value) delete a key after
    <code>delete.retention.ms</code>. Tiered storage (KIP-405) moves old segments to object storage so long retention doesn't need huge broker disks.</p>
  `;

  /* ------------------------------------------------------------------ */
  /* Multi-region, consumer proxy, DLQ                                   */
  /* ------------------------------------------------------------------ */
  S.kafkaOps = () => `
    <h2>Multi-region replication, consumer proxies and dead letters</h2>
    <h3>Cross-cluster replication: uReplicator and MirrorMaker 2</h3>
    <p>In 2016 Uber open-sourced <b>uReplicator</b>, its Kafka cross-cluster replicator, built because the original MirrorMaker (v1) suffered from
    expensive, stop-the-world consumer rebalances and difficulty adding topics at Uber's scale. uReplicator used an <b>Apache Helix</b>-based controller to
    assign topic-partitions to replication workers explicitly, so adding a topic or a worker didn't trigger a global rebalance. Uber's public talks describe
    the topology as <b>regional clusters</b> (producers write locally) replicated into <b>aggregate clusters</b> that hold a global view for consumers
    that need all regions, plus offset-mapping so a consumer can fail over between regions without losing or massively duplicating its position.</p>
    <p><b>MirrorMaker 2</b> (Kafka Connect-based, KIP-382) is the open-source equivalent today: remote topics are prefixed by source cluster
    (<code>us-east.trip-events</code>), and checkpoint topics translate consumer offsets between clusters for failover.</p>
    ${c.diagram(`
 Region A                                     Region B
 producers ─► regional Kafka A ──┐   ┌── regional Kafka B ◄─ producers
                                 │   │
                     replicator  ▼   ▼  replicator
                         aggregate Kafka (A) ◄──► aggregate Kafka (B)
                                 │                     │
                    global consumers (surge models, fraud, lake ingestion)
 Local consumers (supply index, trip workflows) read their REGIONAL cluster only.`, 'Regional + aggregate clusters (simplified from Uber\'s public descriptions)')}
    ${c.callout('key', 'What crosses regions and what doesn\'t', `Live locations and supply/demand signals are consumed <b>regionally</b> — shipping 1M msg/s across oceans to compute a surge multiplier locally is waste.
      Domain events (trips, payments) are replicated for global consumers, analytics and DR. Ordering is per partition <i>per cluster</i>; a consumer reading both a local and a replicated topic sees two interleaved orders.`)}

    <h3>Consumer Proxy: decoupling processing parallelism from partitions</h3>
    <p>Uber described (2021) a <b>Consumer Proxy</b>: a fleet that consumes from Kafka and <b>pushes</b> messages to service endpoints over gRPC, tracking
    per-message acknowledgements. Benefits described: services don't embed Kafka client libraries (upgrades and config are centralized), a slow message
    doesn't block the partition (out-of-order processing with acks; the committed offset only advances past contiguous acks), parallelism can exceed
    the partition count, and failed messages go to a <b>DLQ</b> automatically. The trade-off is giving up strict per-partition ordering for those consumers.</p>

    <h3>Retry topics and DLQs</h3>
    <p>Uber's 2018 post on reliable reprocessing describes the pattern: a failed message is not retried in place (which blocks the partition) but published
    to a <b>retry topic</b> with a delay, then further retry topics with longer delays, and finally a <b>dead letter queue</b> for manual inspection and replay.</p>
    ${c.diagram(`
 trip-events ──► consumer ──fail──► trip-events.retry-1m ──► retry consumer (waits until ts+1m) ──fail──►
                                    trip-events.retry-10m ──► … ──fail──► trip-events.dlq ──► alert + tooling (inspect, fix, replay)
 Success at any stage ⇒ done. Non-retryable errors (schema/validation) go straight to the DLQ.`, 'Non-blocking retries with delay topics')}
    ${c.code(`func (c *Consumer) handle(ctx context.Context, m *kafka.Message) {
    err := c.process(ctx, m)
    switch {
    case err == nil:
        return
    case isPoison(err): // deserialization, schema, validation: retrying won't help
        c.publish("trip-events.dlq", m, withHeader("x-error", err.Error()))
    default:
        attempt := header(m, "x-attempt") + 1
        if attempt > 3 {
            c.publish("trip-events.dlq", m, withHeader("x-error", err.Error()))
            return
        }
        topic := []string{"", "trip-events.retry-1m", "trip-events.retry-10m", "trip-events.retry-1h"}[attempt]
        c.publish(topic, m, withHeader("x-attempt", attempt), withHeader("x-not-before", time.Now().Add(delays[attempt])))
    }
    // offset of m is committed either way: the partition keeps flowing
}`, { lang: 'go', title: 'Retry-topic / DLQ routing' })}
    ${c.callout('warn', 'Retry topics break ordering', `Moving a message to a retry topic lets later messages with the same key overtake it. For per-key state machines (trip state), either
      park the whole key (store "key blocked until retry resolves" and divert subsequent messages of that key too), or make the consumer tolerant via versions/sequence numbers.`)}

    <h3>Backpressure</h3>
    <p>Kafka itself is the buffer, so backpressure is about <b>not</b> pushing it further: consumers bound in-flight work and
    <code>pause()</code> partitions when downstream (DB, PSP) is slow; producers have bounded <code>buffer.memory</code> + small <code>max.block.ms</code> so
    a broker problem turns into fast, visible errors rather than hung request threads; low-priority consumers (analytics) are throttled with client quotas so
    they can't starve the brokers during peaks.</p>
  `;

  /* ------------------------------------------------------------------ */
  /* Async workflows + outbox                                            */
  /* ------------------------------------------------------------------ */
  S.async = () => `
    <h2>Async workflows around a trip</h2>
    ${c.table(
      ['Workflow', 'Trigger', 'Latency budget', 'Idempotency key', 'Failure handling'],
      [
        ['Receipt email/push', 'TripCompleted + PaymentCaptured', 'Seconds–minutes', 'trip_id:receipt', 'Retry topics; DLQ; resend tool'],
        ['Notifications (driver arrived, etc.)', 'Trip state events', '&lt; 1–2 s (real-time path)', 'trip_id:state:version', 'Drop if stale (newer state exists)'],
        ['Ratings prompts / aggregation', 'TripCompleted', 'Minutes', 'trip_id:rating', 'Recompute aggregates from log'],
        ['Fraud scoring', 'TripRequested / PaymentAuthorized', '100s of ms (sync gate) + async deep checks', 'event_id', 'Fail-open vs fail-closed per risk tier'],
        ['Payment capture', 'TripCompleted', 'Seconds', 'trip_id:capture:n', 'Saga: PAYMENT_PENDING, retries, dunning'],
        ['Driver payouts', 'Daily/weekly batch over ledger', 'Hours', 'payout_batch_id:driver_id', 'Reconciliation before release'],
        ['Analytics / lake ingestion', 'All topics', 'Minutes', 'offset-based (Hudi upserts)', 'Replay from retention'],
      ]
    )}
    <h3>The transactional outbox (again, because it matters)</h3>
    <p>The trip service must not "update DB, then publish to Kafka" as two independent steps: a crash in between loses the event (trip completed, rider
    never charged) and reordering the steps publishes events for transactions that rolled back. Write the event into an <code>outbox</code> table in the
    <b>same transaction</b> as the state change and let a relay (polling or CDC on the outbox table, e.g. Debezium's outbox router) publish it.</p>
    ${c.code(`CREATE TABLE outbox (
  id            BIGINT AUTO_INCREMENT PRIMARY KEY,
  event_id      CHAR(36)     NOT NULL UNIQUE,      -- deterministic: trip_id + ':' + type + ':' + version
  aggregate_id  VARCHAR(64)  NOT NULL,             -- becomes the Kafka key (trip_id) ⇒ per-trip ordering
  type          VARCHAR(64)  NOT NULL,
  payload       JSON         NOT NULL,
  created_at    DATETIME(6)  NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  published_at  DATETIME(6)  NULL,
  KEY idx_unpublished (published_at, id)
);

-- polling relay (if not using CDC): claim a batch, publish with idempotent producer, mark published
SELECT id, event_id, aggregate_id, type, payload FROM outbox
WHERE published_at IS NULL ORDER BY id LIMIT 500 FOR UPDATE SKIP LOCKED;
-- … produce to Kafka (acks=all) …
UPDATE outbox SET published_at = NOW(6) WHERE id IN (…);
-- relay crash after produce but before UPDATE ⇒ re-publish ⇒ consumers dedupe on event_id`, { lang: 'sql', title: 'Outbox table and polling relay' })}
  `;

  /* ------------------------------------------------------------------ */
  /* Scenarios                                                           */
  /* ------------------------------------------------------------------ */
  S.scenarios = () => `
    <h2>When caches and queues break: scenarios</h2>
    ${c.scenario({
      title: 'Consumer lag grows during surge — surge prices computed on stale data',
      severity: 'critical',
      context: 'The surge aggregator consumes <code>driver-locations-by-cell</code> and <code>trip-requests</code>, computing supply/demand per H3 cell every 30–60 s. 64 partitions, 16 consumers. Friday 23:00, a concert lets out.',
      symptoms: ['Consumer lag rises from ~0 to 4M messages; oldest-message age 6 min.', 'Surge multipliers in the concert area stay at 1.0× while riders wait 15 min; then jump to 3.5× after the crowd has dispersed.', 'No errors anywhere — all dashboards green except the lag graph nobody alerts on.'],
      rootCause: 'Demand spike doubled message volume in a handful of cells; each consumer\'s per-message cost also rose (more drivers per cell to aggregate). Throughput needed: 2.3× normal; consumers provisioned for 1.5×. Lag is a queue: once arrival > service rate it grows linearly, and the surge computed is always as old as the lag.',
      impact: 'Pricing signal lags reality by minutes → under-pricing when supply is short (long waits, lost trips), over-pricing after (rider churn). Revenue and marketplace balance both hurt; nothing pages.',
      solutions: [
        { name: 'Alert and autoscale on time lag', how: 'Export oldest-unconsumed-message age per partition; SLO e.g. "surge inputs < 10 s old"; KEDA/HPA scales consumers on lag. Ensure partitions ≥ max consumers (64 here gives headroom to 64 consumers).', code: { lang: 'yaml', title: 'KEDA ScaledObject on Kafka lag', code: `apiVersion: keda.sh/v1alpha1
kind: ScaledObject
metadata: { name: surge-aggregator }
spec:
  scaleTargetRef: { name: surge-aggregator }
  minReplicaCount: 16
  maxReplicaCount: 64          # never more than partitions
  cooldownPeriod: 300
  triggers:
  - type: kafka
    metadata:
      bootstrapServers: kafka-region-a:9092
      consumerGroup: surge-aggregator
      topic: driver-locations-by-cell
      lagThreshold: "20000"     # per replica
      activationLagThreshold: "5000"` }, pros: ['Automatic, uses existing headroom'], cons: ['Scale-up adds a rebalance; capped by partitions'], when: 'Always' },
        { name: 'Skip-to-latest for "latest-wins" data', how: 'Surge only needs the last N seconds. When lag > threshold, seek to (now − 60 s) via offsetsForTimes and drop the backlog, emitting a metric. Locations are superseded every 4 s anyway.', pros: ['Freshness restored instantly'], cons: ['Drops data; NOT valid for trips/payments'], when: 'Ephemeral, superseding streams' },
        { name: 'Pre-aggregate at the edge of the pipeline', how: 'Have a stream job compute per-cell counts per 5 s window (Flink) so the surge service consumes 10K msg/s of aggregates instead of 1M raw pings.', pros: ['100× less work for the critical consumer'], cons: ['Another stateful job to operate'], when: 'High-volume signals feeding low-volume decisions' },
      ],
      takeaway: 'Lag is staleness. For decision-making consumers, measure and alert on age, not count — and for superseding data, it is often correct to drop the backlog.'
    })}
    ${c.scenario({
      title: 'Hot partition from partitioning by city',
      severity: 'high',
      context: 'A team keys <code>trip-requests</code> by <code>city_id</code> "so all of a city\'s requests are processed in order by one consumer". 64 partitions.',
      symptoms: ['Partition 17 (São Paulo + two small cities by hash) has 40× the lag of the median partition.', 'Adding consumers does nothing: one partition = one consumer.', 'On NYE, NYC\'s partition alone needs 3× what one consumer can do.'],
      rootCause: 'City traffic is Zipf-distributed and spikes are city-local, so <code>hash(city) % 64</code> concentrates load. Per-partition throughput and single-consumer speed become the cap for the biggest city; the hash also collides big cities together.',
      impact: 'Requests in the biggest markets are delayed by minutes; tiny cities idle. The topic\'s max throughput is bounded by its hottest key, not its partition count.',
      solutions: [
        { name: 'Key by a finer entity', how: 'Key by trip_id/rider_id (needs per-trip order only) or H3 cell (needs per-area order). Ask what ordering you actually need — it\'s almost never "whole city".', pros: ['Even load, parallelism scales'], cons: ['Cross-key logic needs explicit aggregation'], when: 'Default' },
        { name: 'Salted keys for hot keys', how: 'key = city + ":" + (hash(trip_id) % k) with k = 8 for top cities, 1 for others; consumers merge per-city state from k sub-streams.', pros: ['Keeps city locality with spread'], cons: ['Merging; ordering only within a salt'], when: 'You truly need city-scoped state' },
        { name: 'Custom partitioner with a directory', how: 'Map hot keys to dedicated partition ranges (like a directory-based shard map).', pros: ['Explicit control'], cons: ['Mapping changes reorder in-flight keys; operational burden'], when: 'A handful of very hot keys' },
      ],
      takeaway: 'Partition by the narrowest key that preserves the ordering you need. "City" is a shard key that the world will punish.'
    })}
    ${c.scenario({
      title: 'Duplicate events double-charge riders (missing idempotency)',
      severity: 'critical',
      context: 'Payments consumer reads TripCompleted, calls the PSP to capture, then commits the offset. A deploy rolls the consumer fleet.',
      symptoms: ['~0.3% of trips in a 10-minute window are captured twice.', 'Support tickets spike; chargebacks follow 2–4 weeks later.'],
      rootCause: 'At-least-once delivery: pods were killed after the PSP call succeeded but before the offset commit; after the rebalance the new owner re-read and re-captured. The PSP call had no idempotency key and the consumer had no dedupe record. Separately, the outbox relay re-published a batch after a crash — also legal under at-least-once.',
      impact: 'Real money taken twice, refunds, regulatory exposure, trust damage. Every queue redelivers eventually; this was a latent bug waiting for a rebalance.',
      solutions: [
        { name: 'Deterministic idempotency key end-to-end', how: 'event_id = trip_id:capture:attempt; dedupe table in the same transaction as the ledger write; PSP Idempotency-Key header with the same value.', code: { lang: 'go', title: 'Capture with idempotency', code: `key := fmt.Sprintf("%s:capture:%d", ev.TripID, ev.CaptureAttempt)
tx := db.Begin()
res := tx.Exec("INSERT IGNORE INTO processed_events(event_id, consumer) VALUES (?, 'capture')", key)
if res.RowsAffected == 0 { tx.Rollback(); return nil } // already done
resp, err := psp.Capture(ctx, ev.PaymentIntent, ev.AmountCents, psp.IdempotencyKey(key))
if err != nil { tx.Rollback(); return err }           // safe to retry: PSP dedupes on key
tx.Exec("INSERT INTO ledger_entries ...", resp.ChargeID, key)
return tx.Commit()` }, pros: ['Correct under any redelivery'], cons: ['Dedupe table growth (TTL/partition by day)'], when: 'Every side-effecting consumer' },
        { name: 'Graceful shutdown', how: 'On SIGTERM: stop polling, finish in-flight, commit, then leave the group (preStop hook, terminationGracePeriodSeconds ≥ max processing time).', pros: ['Far fewer duplicates during deploys'], cons: ['Doesn\'t cover crashes — not a substitute'], when: 'Always, as hygiene' },
        { name: 'Reconciliation', how: 'Daily job compares ledger vs PSP settlement files; auto-refunds duplicates.', pros: ['Catches every class of bug'], cons: ['Detects after the fact'], when: 'Money systems, always' },
      ],
      takeaway: 'Exactly-once is a property of the sink, not the queue. Design every consumer as if every message arrives twice.'
    })}
    ${c.scenario({
      title: 'Poison message blocks a partition',
      severity: 'high',
      context: 'A mobile release sends a malformed field in one TripUpdated event. The receipts consumer retries forever in-place.',
      symptoms: ['Partition 42 lag grows steadily; all other partitions fine.', 'Same exception in logs every 100 ms with the same offset.', '1/128 of riders stop getting receipts.'],
      rootCause: 'In-place infinite retry of a non-retryable error. Because partition order is strict, every later message on partition 42 waits behind the bad one (head-of-line blocking).',
      impact: 'A single bad byte stops processing for 1/N of all keys indefinitely; if the consumer crashes instead, it crash-loops and rebalances the whole group.',
      solutions: [
        { name: 'Classify errors; DLQ non-retryables', how: 'Deserialization/validation failures go straight to the DLQ with error headers; transient errors go to delayed retry topics with a max attempt count.', pros: ['Partition keeps flowing'], cons: ['Ordering for that key broken unless you park the key'], when: 'Default' },
        { name: 'Schema registry + compatibility checks', how: 'Producers validate against a registered Avro/Protobuf schema; CI blocks incompatible changes.', pros: ['Prevents most poison at source'], cons: ['Doesn\'t catch semantic garbage'], when: 'All shared topics' },
        { name: 'DLQ tooling', how: 'Alert on DLQ rate; UI to inspect, fix and replay to the original topic; DLQ retention ≥ 14 days.', pros: ['Nothing is lost'], cons: ['Someone must own it'], when: 'Always' },
      ],
      takeaway: 'Never retry in place forever. A queue that can be blocked by one message has availability equal to its worst producer.'
    })}
    ${c.scenario({
      title: 'Kafka rebalance storms pause consumption',
      severity: 'high',
      context: '200 consumer pods in one group, eager assignor, HPA scaling on CPU, rolling deploys, slow downstream DB.',
      symptoms: ['Consumption stops for 20–60 s several times an hour; lag sawtooth.', 'Logs: "member … has left the group: consumer poll timeout has expired".', 'Duplicates after every pause.'],
      rootCause: 'Every membership change (deploy, autoscale, pod eviction, slow poll) triggers a stop-the-world eager rebalance across 200 members. Slow DB → long batches → <code>max.poll.interval.ms</code> exceeded → eviction → rebalance → bigger backlog → slower batches.',
      impact: 'Throughput collapses exactly when load is high; duplicates spike; autoscaler adds pods, causing more rebalances.',
      solutions: [
        { name: 'Cooperative-sticky + static membership', how: 'Only moved partitions pause; restarts within session.timeout.ms keep their assignment (group.instance.id from the StatefulSet ordinal).', pros: ['Deploys become near no-ops'], cons: ['Longer detection of truly dead members'], when: 'Large groups' },
        { name: 'Bound work per poll', how: 'Lower max.poll.records; process asynchronously with pause()/resume() so poll() keeps being called; timeouts on downstream calls.', pros: ['No false evictions'], cons: ['More code for in-flight tracking + commit ordering'], when: 'Slow or variable sinks' },
        { name: 'Smaller groups / proxy', how: 'Split by topic or use a consumer proxy so service pods aren\'t group members at all.', pros: ['Blast radius shrinks'], cons: ['More moving parts'], when: 'Very large fleets' },
      ],
      takeaway: 'Group membership is distributed consensus; churn costs throughput. Make membership stable and polls short.'
    })}
    ${c.scenario({
      title: 'ETA cache mass expiry stampedes the routing engine',
      severity: 'high',
      context: 'A deploy changes the ETA cache key format (adds a version prefix). Every key is a miss; 10 minutes later all keys filled in the first minute expire together.',
      symptoms: ['Routing engine CPU 100%, p99 ETA latency 80 ms → 2.5 s.', 'Dispatch falls back to straight-line ETAs; match quality drops; second wave 5 min later at TTL.'],
      rootCause: 'Cold cache + synchronized TTLs + no request coalescing. Hot pairs produce λ·τ duplicate computations; slowing engine increases τ, feeding the stampede.',
      impact: 'Worse ETAs and matches city-wide for 10–20 minutes, and periodic repeat waves.',
      solutions: [
        { name: 'Single-flight + stale-while-revalidate + jitter', how: 'Coalesce per key, serve the stale value for a grace window, randomize TTL ±15%.', pros: ['Cheap, effective'], cons: ['Bounded staleness'], when: 'Always for expensive recomputes' },
        { name: 'Warm new key versions', how: 'Dual-read: on miss under v2, read v1 and copy; or pre-compute top-N pairs before cutover.', pros: ['No cold start'], cons: ['Migration code'], when: 'Key format or cache cluster changes' },
        { name: 'Protect the engine', how: 'Concurrency limit + shed with a cheap fallback estimate.', pros: ['Bounded blast radius'], cons: ['Lower quality answers'], when: 'Always' },
      ],
      takeaway: 'Caches hide your true backend load. Plan for the moment they are empty.'
    })}
  `;

  /* ------------------------------------------------------------------ */
  /* LAB 1: Kafka simulator                                              */
  /* ------------------------------------------------------------------ */
  S.lab1 = () => `
    <h2>LIVE LAB 1: Kafka partitions, consumer groups, lag and ordering</h2>
    <p>A topic carries driver pings and trip-request events for 60 cities (Zipf-distributed, top city ≈ 21% of traffic) spread over ~2,000 H3 cells.
    Each bar is a partition: height = lag (log scale), colour = the consumer that owns it, the strip underneath = incoming rate vs the ~45K msg/s a partition
    comfortably absorbs (≈10 MB/s at 220 B). Boxes at the bottom are consumers, filled by utilization. Everything runs in real time.</p>
    <ol>
      <li>Default (key = driver_id, 32 partitions, 16 consumers at 15K msg/s): balanced, lag ≈ 0. Switch the key to <b>city</b> — one partition gets ~21% of traffic, its consumer saturates, lag explodes; adding consumers does nothing.</li>
      <li>Key = <b>H3 cell</b>: balanced, but a trickle of out-of-order pings appears (drivers crossing cells hop partitions). Tick <b>sequence numbers</b> — they become harmless "stale dropped".</li>
      <li>Key = <b>random</b>: perfect balance, but ordering is gone for every driver. Then pause a partition (kill a consumer) and watch inversions spike.</li>
      <li>With the <b>eager</b> assignor click <i>Rolling deploy</i>: every restart is two stop-the-world rebalances (lag in the millions). Switch to <b>cooperative-sticky</b>: only moved partitions pause. Add <b>static membership</b>: zero rebalances —
      but the restarting pod's own partitions wait for it (~6 s), which is why static membership pairs with fast restarts and a session timeout just above restart time.</li>
      <li>Tick <b>Slow sink</b>: consumers blow <code>max.poll.interval.ms</code>, get evicted, rejoin… a rebalance storm with duplicates. Tick <b>Bounded polls</b>: evictions stop — but the slow sink still cut throughput 40%, so lag keeps growing until you add consumers.</li>
      <li><b>Inject poison</b> with "retry in place forever" — one partition freezes. Compare with retry-3-then-DLQ and non-blocking retry topics.</li>
      <li>Push the rate high, then <b>Double partitions live</b> with key = driver_id: half the keys move partitions while old backlog is still draining → ordering violations even for driver_id.</li>
    </ol>
    ${c.lab(
      'Kafka topic & consumer-group simulator',
      'Bars = per-partition lag (log scale) coloured by owning consumer; grey hatched = paused (rebalance / owner down); red ☠ = poison message at the head. Bottom strip under each bar = arrival rate vs partition capacity.',
      `<div class="controls">
         <label>Producer rate <input type="range" id="cqk-rate" min="0" max="100" value="57"> <b class="control-val mono" id="cqk-ratev"></b></label>
         <label>Partition key <select id="cqk-key"><option value="driver" selected>driver_id</option><option value="h3">H3 cell (res 7)</option><option value="city">city_id</option><option value="random">none (random)</option></select></label>
         <label>Partitions <select id="cqk-n"><option>8</option><option>16</option><option selected>32</option><option>64</option><option>128</option></select></label>
         <label>Consumer speed <input type="range" id="cqk-speed" min="5000" max="50000" step="1000" value="15000"> <b class="control-val mono" id="cqk-speedv"></b></label>
       </div>
       <div class="controls">
         <label>Assignor <select id="cqk-assign"><option value="eager" selected>Eager (stop-the-world)</option><option value="coop">Cooperative-sticky (incremental)</option></select></label>
         <label><input type="checkbox" id="cqk-static"> Static membership</label>
         <label><input type="checkbox" id="cqk-slow"> Slow sink (DB p99 ×3)</label>
         <label><input type="checkbox" id="cqk-bounded"> Bounded polls + pause/resume</label>
         <label><input type="checkbox" id="cqk-seq"> Per-driver sequence numbers</label>
         <label>On poison <select id="cqk-pmode"><option value="inplace" selected>Retry in place forever</option><option value="retry3">Retry 3× in place (1+2+4 s) → DLQ</option><option value="topic">Non-blocking retry topics → DLQ</option></select></label>
       </div>
       <div class="controls">
         <button class="btn btn-sm btn-good" id="cqk-add">+ consumer</button>
         <button class="btn btn-sm" id="cqk-rm">− consumer (graceful)</button>
         <button class="btn btn-sm btn-danger" id="cqk-kill">Kill consumer (crash)</button>
         <button class="btn btn-sm" id="cqk-deploy">Rolling deploy</button>
         <button class="btn btn-sm" id="cqk-spike">Concert lets out (60 s)</button>
         <button class="btn btn-sm btn-danger" id="cqk-poison">Inject poison message</button>
         <button class="btn btn-sm btn-ghost" id="cqk-skip">Manually skip poison offset</button>
         <button class="btn btn-sm btn-primary" id="cqk-double">Double partitions live</button>
         <button class="btn btn-sm btn-ghost" id="cqk-reset">Reset</button>
       </div>
       <canvas class="cq-anim" id="cqk-canvas"></canvas>
       ${c.stats([
         { label: 'Total lag (messages)', value: '–', id: 'cqk-lag' },
         { label: 'Oldest unconsumed message', value: '–', id: 'cqk-age' },
         { label: 'p99 end-to-end latency', value: '–', id: 'cqk-p99' },
         { label: 'Hottest partition', value: '–', id: 'cqk-hot' },
         { label: 'Applied out of order', value: '–', id: 'cqk-viol' },
         { label: 'Stale dropped (seq no.)', value: '–', id: 'cqk-stale' },
         { label: 'Duplicates redelivered', value: '–', id: 'cqk-dup' },
         { label: 'DLQ / rebalances', value: '–', id: 'cqk-dlq' },
         { label: 'Producer rejects', value: '–', id: 'cqk-rej' },
       ])}
       <canvas class="cq-chart" id="cqk-chart"></canvas>
       <div id="cqk-log" style="max-height:150px"></div>`
    )}
    ${c.callout('info', 'Model (so you can trust the numbers)', `Partition capacity <b>45K msg/s</b> (excess = producer rejects/backpressure). A consumer processes <i>speed</i> msg/s split across its partitions by water-filling (×0.6 with a slow sink).
      Oldest-message age = lag ÷ arrival rate; p99 assumes messages in a backlog are uniformly aged. Eager rebalance pauses <b>all</b> partitions for 2 s + 40 ms × members; cooperative pauses only <b>moved</b> partitions for ~1 s.
      Crash detection = session timeout (10 s here, 45 s default in real Kafka); crash/eviction redelivers ~1–3 s of uncommitted messages. Rolling deploy restarts one pod every 3 s, each down 6 s.
      Ordering: consecutive events of one driver are on average 2 s apart (exponential); an inversion happens when the partition holding the earlier event is more than that gap behind the one holding the later event (+ up to 50 ms jitter).
      H3 key: ~3% of consecutive pings cross a cell boundary. Slow sink without bounded polls: each consumer is evicted for exceeding <code>max.poll.interval.ms</code> on average every 30 s and rejoins 4 s later.`)}
  `;

  function wireLab1(root, ctx) {
    const $ = (s) => root.querySelector(s);
    const log = sim.logger($('#cqk-log'), { max: 60 });
    const DT = 0.1,
      PART_CAP = 45000,
      NCITY = 60,
      GAP = 2.0,
      JIT = 0.05,
      SESSION = 10,
      RESTART = 6;
    const rnd = sim.rng(42);
    const rateOf = () => Math.round(10000 * Math.pow(200, +$('#cqk-rate').value / 100));

    // static geography: 60 cities (Zipf s=1), cells per city ∝ traffic, intra-city skew Zipf 0.7
    const cityW = [];
    let cs = 0;
    for (let i = 0; i < NCITY; i++) {
      cityW.push(1 / (i + 1));
      cs += 1 / (i + 1);
    }
    for (let i = 0; i < NCITY; i++) cityW[i] /= cs;
    const cells = [];
    for (let ci = 0; ci < NCITY; ci++) {
      const k = Math.max(4, Math.round(2000 * cityW[ci]));
      let s = 0;
      const ws = [];
      for (let j = 0; j < k; j++) {
        ws.push(1 / Math.pow(j + 1, 0.7));
        s += ws[j];
      }
      for (let j = 0; j < k; j++) cells.push({ id: 'c' + ci + ':' + j, w: (cityW[ci] * ws[j]) / s });
    }
    const venue = ['c0:11', 'c0:12', 'c0:13', 'c0:14', 'c0:15'];

    let st;
    function newMember() {
      return { id: st.nextId++, dead: false, deadAt: 0, downUntil: 0, util: 0 };
    }
    function reset() {
      const N = +$('#cqk-n').value;
      st = {
        t: 0, N, lag: new Float64Array(N), age: new Float64Array(N), arr: new Float64Array(N), proc: new Float64Array(N),
        owner: new Int32Array(N).fill(-1), paused: new Float64Array(N), members: [], nextId: 1, pending: [],
        poison: null, dlq: 0, viol: 0, stale: 0, dups: 0, rejRate: 0, rebal: 0, remap: null, spikeUntil: -1,
        deploy: null, sharesKey: '', shares: null, hist: { p99: [], lag: [], viol: [] }, violRate: 0,
      };
      for (let i = 0; i < 16; i++) st.members.push(newMember());
      st.owner = rrAssign(st.members.map((m) => m.id));
      log.clear();
      log.log(`Topic with ${N} partitions, 16 consumers in group <code>supply-index</code>. Key = ${$('#cqk-key').value}.`, 'info');
    }
    function rrAssign(ids) {
      const next = new Int32Array(st.N).fill(-1);
      const s = ids.slice().sort((a, b) => a - b);
      if (s.length) for (let p = 0; p < st.N; p++) next[p] = s[p % s.length];
      return next;
    }
    function stickyAssign(prev, ids) {
      const N = st.N,
        M = ids.length,
        next = new Int32Array(N).fill(-1);
      if (!M) return next;
      const base = Math.floor(N / M);
      let extra = N % M;
      const cnt = new Map(ids.map((i) => [i, 0]));
      const o1 = [],
        o2 = [];
      for (let p = 0; p < N; p++) {
        const o = prev[p];
        if (cnt.has(o) && cnt.get(o) < base) {
          next[p] = o;
          cnt.set(o, cnt.get(o) + 1);
        } else o1.push(p);
      }
      for (const p of o1) {
        const o = prev[p];
        if (cnt.has(o) && cnt.get(o) === base && extra > 0) {
          next[p] = o;
          cnt.set(o, base + 1);
          extra--;
        } else o2.push(p);
      }
      for (const p of o2) {
        let best = -1,
          bc = 1e9;
        for (const id of ids) {
          const k = cnt.get(id);
          if ((k < base || (k === base && extra > 0)) && k < bc) {
            bc = k;
            best = id;
          }
        }
        if (best < 0) best = ids[0];
        if (cnt.get(best) === base) extra--;
        next[p] = best;
        cnt.set(best, cnt.get(best) + 1);
      }
      return next;
    }
    function rebalance(reason) {
      const eager = $('#cqk-assign').value === 'eager';
      const ids = st.members.filter((m) => !m.dead).map((m) => m.id);
      const prev = st.owner;
      const next = eager ? rrAssign(ids) : stickyAssign(prev, ids);
      let moved = 0;
      const dur = eager ? 2 + 0.04 * ids.length : 1.0;
      for (let p = 0; p < st.N; p++) {
        const mv = next[p] !== prev[p];
        if (mv) moved++;
        if (eager || mv) st.paused[p] = Math.max(st.paused[p], st.t + dur);
      }
      st.owner = next;
      st.rebal++;
      log.log(
        `Rebalance #${st.rebal} (${reason}): ${eager ? `<b>eager</b> — all ${st.N} partitions paused ${dur.toFixed(1)} s` : `cooperative — ${moved} partition(s) moved, paused ~${dur.toFixed(0)} s, the rest keep flowing`}.`,
        eager ? 'warn' : 'info'
      );
    }
    function uncommittedDup(memberId, seconds) {
      let d = 0;
      for (let p = 0; p < st.N; p++) if (st.owner[p] === memberId) d += st.arr[p] * seconds;
      st.dups += d;
      return d;
    }
    function computeShares() {
      const N = st.N,
        key = $('#cqk-key').value,
        sp = st.spikeUntil > st.t;
      const sk = N + key + sp;
      if (sk === st.sharesKey) return st.shares;
      const s = new Float64Array(N);
      const extra = sp ? 2 * cityW[0] : 0;
      if (key === 'driver') {
        let tot = 0;
        for (let p = 0; p < N; p++) {
          s[p] = 1 + 0.04 * ((sim.hash2('drv' + p + ':' + N) % 1000) / 1000 - 0.5);
          tot += s[p];
        }
        for (let p = 0; p < N; p++) s[p] = s[p] / tot + extra / N;
      } else if (key === 'random') {
        for (let p = 0; p < N; p++) s[p] = (1 + extra) / N;
      } else if (key === 'city') {
        cityW.forEach((w, ci) => (s[sim.hash2('city' + ci) % N] += w));
        s[sim.hash2('city0') % N] += extra;
      } else {
        cells.forEach((cl) => (s[sim.hash2(cl.id) % N] += cl.w));
        venue.forEach((v) => (s[sim.hash2(v) % N] += extra / venue.length));
      }
      st.sharesKey = sk;
      st.shares = s;
      return s;
    }

    function events() {
      // scheduled joins
      st.pending = st.pending.filter((ev) => {
        if (st.t < ev.at) return true;
        st.members.push(newMember());
        rebalance(ev.why);
        return false;
      });
      // crash detection after session timeout
      st.members.slice().forEach((m) => {
        if (m.dead && st.t >= m.deadAt + SESSION) {
          const d = uncommittedDup(m.id, 1.5);
          st.members = st.members.filter((x) => x !== m);
          log.log(`Session timeout: consumer c${m.id} declared dead after ${SESSION} s — its partitions were <b>unprocessed the whole time</b>. ~${sim.fmt(d)} uncommitted messages will be redelivered (duplicates).`, 'err');
          rebalance('session timeout');
        }
      });
      // rolling deploy
      if (st.deploy && st.t >= st.deploy.next) {
        const id = st.deploy.queue.shift();
        const m = st.members.find((x) => x.id === id && !x.dead);
        if (m) {
          if ($('#cqk-static').checked) {
            m.downUntil = st.t + RESTART;
            log.log(`Deploy: restarting c${m.id} with static membership — no rebalance; its partitions wait ${RESTART} s for it to come back.`, 'info');
          } else {
            st.members = st.members.filter((x) => x !== m);
            rebalance(`deploy: c${m.id} left`);
            st.pending.push({ at: st.t + RESTART, why: 'deploy: new pod joined' });
          }
        }
        st.deploy.next = st.t + 3;
        if (!st.deploy.queue.length) {
          st.deploy = null;
          log.log('Rolling deploy: last pod restarted.', 'ok');
        }
      }
      // slow sink evictions
      if ($('#cqk-slow').checked && !$('#cqk-bounded').checked) {
        st.members.slice().forEach((m) => {
          if (m.dead || m.downUntil > st.t) return;
          if (rnd() < DT / 30) {
            const d = uncommittedDup(m.id, 3);
            st.members = st.members.filter((x) => x !== m);
            log.log(`c${m.id} exceeded max.poll.interval.ms (batch too slow) → kicked out; ~${sim.fmt(d)} in-flight messages will be redelivered.`, 'warn');
            rebalance('poll timeout');
            st.pending.push({ at: st.t + 4, why: 'evicted consumer rejoined' });
          }
        });
      }
    }

    function waterfill(cap, items) {
      // items: [{p, d}] → allocate cap fairly, nobody gets more than demand
      let left = cap,
        rest = items.slice().sort((a, b) => a.d - b.d);
      const out = new Map();
      while (rest.length) {
        const share = left / rest.length;
        const it = rest[0];
        if (it.d <= share) {
          out.set(it.p, it.d);
          left -= it.d;
          rest.shift();
        } else {
          rest.forEach((x) => out.set(x.p, share));
          break;
        }
      }
      return out;
    }

    function tick() {
      st.t += DT;
      events();
      const N = st.N,
        R = rateOf(),
        sh = computeShares();
      let rej = 0;
      for (let p = 0; p < N; p++) {
        let a = R * sh[p];
        if (a > PART_CAP) {
          rej += a - PART_CAP;
          a = PART_CAP;
        }
        st.arr[p] = a;
      }
      st.rejRate = rej;
      const speed = +$('#cqk-speed').value * ($('#cqk-slow').checked ? 0.6 : 1);
      const pmode = $('#cqk-pmode').value;
      // poison handling
      let blocked = -1;
      if (st.poison) {
        const P0 = st.poison;
        if (pmode === 'inplace') blocked = P0.p;
        else if (pmode === 'retry3') {
          if (st.t < P0.t0 + 7) blocked = P0.p;
          else {
            st.dlq++;
            st.poison = null;
            log.log(`Poison message on p${P0.p} failed 3 retries (7 s) → DLQ. Partition resumes; lag drains.`, 'ok');
          }
        } else {
          if (!P0.moved) {
            P0.moved = true;
            log.log(`Poison message on p${P0.p} published to <code>retry-1m</code>; offset committed — partition never stopped.`, 'ok');
          }
          if (st.t >= P0.t0 + 7) {
            st.dlq++;
            st.poison = null;
            log.log('Poison message exhausted retry topics → DLQ (alert fired, on-call can inspect & replay).', 'info');
          }
        }
      }
      // per-consumer allocation
      const byOwner = new Map();
      st.members.forEach((m) => byOwner.set(m.id, []));
      for (let p = 0; p < N; p++) {
        st.proc[p] = 0;
        const o = st.owner[p];
        if (st.paused[p] > st.t || p === blocked || !byOwner.has(o)) continue;
        byOwner.get(o).push({ p, d: st.lag[p] / DT + st.arr[p] });
      }
      st.members.forEach((m) => {
        m.util = 0;
        if (m.dead || m.downUntil > st.t) return;
        const items = byOwner.get(m.id);
        if (!items.length) return;
        const alloc = waterfill(speed, items);
        let used = 0;
        alloc.forEach((v, p) => {
          st.proc[p] = v;
          used += v;
        });
        m.util = used / speed;
      });
      let totalLag = 0,
        maxAge = 0;
      for (let p = 0; p < N; p++) {
        st.lag[p] = Math.max(0, st.lag[p] + (st.arr[p] - st.proc[p]) * DT);
        if (st.lag[p] < 1) st.lag[p] = 0;
        st.age[p] = st.lag[p] > 0 ? st.lag[p] / Math.max(st.arr[p], 1) : 0;
        totalLag += st.lag[p];
        maxAge = Math.max(maxAge, st.age[p]);
      }
      // p99 e2e: each partition's messages ~ uniformly aged in [0, age]
      const pts = [];
      let wsum = 0;
      for (let p = 0; p < N; p++) {
        const w = st.arr[p] / 8;
        for (let k = 0; k < 8; k++) pts.push([0.02 + (st.age[p] * (k + 0.5)) / 8, w]);
        wsum += st.arr[p];
      }
      pts.sort((a, b) => a[0] - b[0]);
      let acc = 0,
        p99 = 0.02;
      for (const [v, w] of pts) {
        acc += w;
        if (acc >= 0.99 * wsum) {
          p99 = v;
          break;
        }
      }
      // ordering
      const key = $('#cqk-key').value;
      const cdf = [];
      let cum = 0;
      for (let p = 0; p < N; p++) {
        cum += st.arr[p];
        cdf.push(cum);
      }
      const pick = () => {
        const u = rnd() * cum;
        let lo = 0,
          hi = N - 1;
        while (lo < hi) {
          const mid = (lo + hi) >> 1;
          if (cdf[mid] < u) lo = mid + 1;
          else hi = mid;
        }
        return lo;
      };
      const inv = (dA, dB) => {
        const d = dA - dB + (rnd() - rnd()) * JIT;
        return d > 0 ? 1 - Math.exp(-d / GAP) : 0;
      };
      let violRate = 0;
      const cross = key === 'random' ? 1 - 1 / N : key === 'h3' ? 0.03 * (1 - 1 / N) : 0;
      if (cross > 0 && cum > 0) {
        let sp = 0;
        for (let k = 0; k < 120; k++) sp += inv(st.age[pick()], st.age[pick()]);
        violRate += R * cross * (sp / 120);
      }
      if (st.remap && key !== 'random') {
        const el = st.t - st.remap.t0;
        let sp = 0,
          live = 0;
        for (let k = 0; k < 120; k++) {
          const a = Math.floor(rnd() * st.remap.oldN);
          const left = Math.max(0, st.remap.age[a] - el);
          if (left > 0) live++;
          sp += inv(left, st.age[a + st.remap.oldN]);
        }
        violRate += R * 0.5 * (sp / 120);
        if (!live) {
          log.log('Old partitions drained their pre-split backlog — per-key ordering is consistent again.', 'ok');
          st.remap = null;
        }
      }
      st.violRate = violRate;
      if ($('#cqk-seq').checked) st.stale += violRate * DT;
      else st.viol += violRate * DT;
      st.totalLag = totalLag;
      st.maxAge = maxAge;
      st.p99 = p99;
      const H = st.hist;
      H.p99.push(Math.min(p99, 600));
      H.lag.push(totalLag / 1e5);
      H.viol.push(violRate / 100);
      for (const k in H) if (H[k].length > 300) H[k].shift();
    }

    function setStat(id, v, tone) {
      const el = $('#' + id);
      if (!el) return;
      el.querySelector('.stat-value').textContent = v;
      el.className = 'stat' + (tone ? ' stat-' + tone : '');
    }
    const fmtS = (s) => (s < 1 ? Math.round(s * 1000) + ' ms' : s < 120 ? s.toFixed(1) + ' s' : (s / 60).toFixed(1) + ' min');

    function draw() {
      const P = sim.prepCanvas($('#cqk-canvas'));
      if (!P) return;
      const { ctx: g, w, h } = P;
      const N = st.N;
      const padL = 40,
        padR = 10,
        top = 44,
        barBot = 210,
        strip = 18;
      const colW = (w - padL - padR) / N;
      const ids = st.members.map((m) => m.id);
      const colorOf = (id) => {
        const i = ids.indexOf(id);
        return i < 0 ? '#475569' : sim.colors.palette[i % sim.colors.palette.length];
      };
      g.font = '12px ui-monospace, monospace';
      g.fillStyle = sim.colors.text;
      const key = $('#cqk-key').value;
      g.fillText(`producers ${sim.fmt(rateOf())} msg/s  →  topic (${N} partitions, key = ${key === 'driver' ? 'driver_id' : key === 'h3' ? 'H3 cell' : key === 'city' ? 'city_id' : 'random'})  →  group of ${st.members.length} consumers`, padL, 16);
      const anyPaused = st.paused.some((x) => x > st.t);
      if (anyPaused) {
        const n = Array.from(st.paused).filter((x) => x > st.t).length;
        g.fillStyle = sim.colors.warn;
        g.fillText(`⏸ ${n}/${N} partitions paused (rebalance or owner down)`, padL, 34);
      } else if (st.spikeUntil > st.t) {
        g.fillStyle = sim.colors.miss;
        g.fillText(`🎵 concert spike in top city — ${Math.ceil(st.spikeUntil - st.t)} s left`, padL, 34);
      }
      // log axis
      const LOGMAX = 8;
      const yOf = (lag) => barBot - (Math.log10(1 + lag) / LOGMAX) * (barBot - top);
      g.font = '10px ui-monospace, monospace';
      [0, 2, 4, 6, 8].forEach((e) => {
        const y = yOf(Math.pow(10, e) - 1);
        g.strokeStyle = 'rgba(128,128,128,0.15)';
        g.beginPath();
        g.moveTo(padL, y);
        g.lineTo(w - padR, y);
        g.stroke();
        g.fillStyle = sim.colors.muted;
        g.fillText(e === 0 ? '0' : '1e' + e, 6, y + 3);
      });
      const hotP = st.arr.indexOf(Math.max(...st.arr));
      for (let p = 0; p < N; p++) {
        const x = padL + p * colW + 1,
          bw = Math.max(1, colW - 2);
        const paused = st.paused[p] > st.t;
        const o = st.owner[p];
        const om = st.members.find((m) => m.id === o);
        const down = !om || om.dead || om.downUntil > st.t;
        const y = yOf(st.lag[p]);
        g.fillStyle = paused || down ? '#64748b' : colorOf(o);
        g.fillRect(x, y, bw, barBot - y);
        if (paused || down) {
          g.strokeStyle = 'rgba(15,23,42,0.6)';
          for (let k = -barBot; k < bw + 20; k += 6) {
            g.beginPath();
            g.moveTo(x + k, barBot);
            g.lineTo(x + k + 20, barBot - 20);
            g.stroke();
          }
        }
        if (st.poison && st.poison.p === p) {
          g.strokeStyle = sim.colors.db;
          g.lineWidth = 2;
          g.strokeRect(x - 1, top - 4, bw + 2, barBot - top + 4);
          g.lineWidth = 1;
          g.fillStyle = sim.colors.db;
          g.fillText('☠', x + bw / 2 - 4, top - 6);
        }
        // arrival strip
        const ar = st.arr[p] / PART_CAP;
        g.fillStyle = 'rgba(100,116,139,0.25)';
        g.fillRect(x, barBot + 4, bw, strip);
        g.fillStyle = ar >= 0.999 ? sim.colors.db : ar > 0.7 ? sim.colors.warn : sim.colors.hit;
        g.fillRect(x, barBot + 4 + strip * (1 - Math.min(1, ar)), bw, strip * Math.min(1, ar));
        if (p === hotP && st.arr[p] > 1.8 * (cumArr() / N)) {
          g.fillStyle = sim.colors.miss;
          g.fillText('HOT', x + bw / 2 - 9, barBot + strip + 16);
        }
        if (colW >= 18) {
          g.fillStyle = sim.colors.muted;
          g.fillText('p' + p, x, barBot + strip + 28);
        }
      }
      // consumers
      const cy = 280,
        chh = 56;
      const M = Math.max(1, st.members.length);
      const cw = Math.min(70, (w - padL - padR) / M - 4);
      st.members.forEach((m, i) => {
        const x = padL + i * (cw + 4);
        // links
        g.strokeStyle = 'rgba(148,163,184,0.18)';
        for (let p = 0; p < N; p++)
          if (st.owner[p] === m.id) {
            g.beginPath();
            g.moveTo(padL + p * colW + colW / 2, barBot + strip + 6);
            g.lineTo(x + cw / 2, cy);
            g.stroke();
          }
        g.strokeStyle = colorOf(m.id);
        g.strokeRect(x, cy, cw, chh);
        const u = Math.min(1, m.util);
        g.fillStyle = u > 0.95 ? sim.colors.db : u > 0.75 ? sim.colors.warn : colorOf(m.id);
        g.globalAlpha = 0.6;
        g.fillRect(x, cy + chh * (1 - u), cw, chh * u);
        g.globalAlpha = 1;
        g.fillStyle = sim.colors.text;
        if (cw > 26) g.fillText('c' + m.id, x + 3, cy + 12);
        let label = Math.round(m.util * 100) + '%';
        const owns = st.owner.some((o) => o === m.id);
        if (m.dead) label = '✖ dead';
        else if (m.downUntil > st.t) label = 'restart';
        else if (!owns) label = 'idle';
        if (cw > 30) g.fillText(label, x + 3, cy + chh - 6);
      });
    }
    function cumArr() {
      let s = 0;
      for (let p = 0; p < st.N; p++) s += st.arr[p];
      return s;
    }

    let frame = 0;
    function render() {
      draw();
      $('#cqk-ratev').textContent = sim.fmt(rateOf()) + '/s';
      $('#cqk-speedv').textContent = sim.fmt(+$('#cqk-speed').value) + '/s';
      setStat('cqk-lag', sim.fmt(st.totalLag), st.totalLag > 1e6 ? 'bad' : st.totalLag > 5e4 ? 'warn' : 'good');
      setStat('cqk-age', fmtS(st.maxAge), st.maxAge > 10 ? 'bad' : st.maxAge > 1 ? 'warn' : 'good');
      setStat('cqk-p99', fmtS(st.p99), st.p99 > 5 ? 'bad' : st.p99 > 0.5 ? 'warn' : 'good');
      const mean = cumArr() / st.N;
      const mx = Math.max(...st.arr);
      setStat('cqk-hot', `${(mx / Math.max(mean, 1)).toFixed(1)}× mean · ${Math.round((mx / PART_CAP) * 100)}% cap`, mx / Math.max(mean, 1) > 3 ? 'bad' : mx / Math.max(mean, 1) > 1.5 ? 'warn' : 'good');
      setStat('cqk-viol', `${sim.fmt(st.viol)} (${sim.fmt(st.violRate * ($('#cqk-seq').checked ? 0 : 1))}/s)`, st.viol > 0 && !$('#cqk-seq').checked && st.violRate > 1 ? 'bad' : st.viol > 0 ? 'warn' : 'good');
      setStat('cqk-stale', sim.fmt(st.stale), st.stale > 0 ? 'warn' : '');
      setStat('cqk-dup', sim.fmt(st.dups), st.dups > 0 ? 'warn' : 'good');
      setStat('cqk-dlq', `${st.dlq} / ${st.rebal}`, st.rebal > 5 ? 'warn' : '');
      setStat('cqk-rej', sim.fmt(st.rejRate) + '/s', st.rejRate > 0 ? 'bad' : 'good');
      if (frame++ % 5 === 0)
        sim.lineChart($('#cqk-chart'), {
          series: [
            { name: 'p99 e2e (s)', color: sim.colors.warn, data: st.hist.p99 },
            { name: 'total lag (×100K)', color: sim.colors.cache, data: st.hist.lag },
            { name: 'out-of-order/s (×100)', color: sim.colors.miss, data: st.hist.viol },
          ],
          xLabel: 'last 30 s',
        });
    }

    $('#cqk-add').addEventListener('click', () => {
      st.members.push(newMember());
      if (st.members.length > st.N) log.log(`Consumers (${st.members.length}) &gt; partitions (${st.N}) — the extra member will sit idle. Max parallelism = partition count.`, 'warn');
      rebalance('scale up');
    });
    $('#cqk-rm').addEventListener('click', () => {
      const live = st.members.filter((m) => !m.dead);
      if (live.length <= 1) return;
      const m = live[live.length - 1];
      st.members = st.members.filter((x) => x !== m);
      log.log(`c${m.id} committed its offsets and sent LeaveGroup (graceful) — no duplicates.`, 'info');
      rebalance('scale down');
    });
    $('#cqk-kill').addEventListener('click', () => {
      const live = st.members.filter((m) => !m.dead && m.downUntil <= st.t);
      if (!live.length) return;
      const m = live[Math.floor(rnd() * live.length)];
      m.dead = true;
      m.deadAt = st.t;
      log.log(`c${m.id} crashed (OOM). The coordinator won't notice until the session timeout (${SESSION} s)…`, 'err');
    });
    $('#cqk-deploy').addEventListener('click', () => {
      if (st.deploy) return;
      st.deploy = { queue: st.members.filter((m) => !m.dead).map((m) => m.id), next: st.t };
      log.log(`Rolling deploy of ${st.deploy.queue.length} pods started (one every 3 s). ${$('#cqk-static').checked ? 'Static membership ON.' : 'Dynamic membership: each restart = leave + join.'}`, 'info');
    });
    $('#cqk-spike').addEventListener('click', () => {
      st.spikeUntil = st.t + 60;
      log.log('Concert lets out in the top city: its traffic ×3 for 60 s, concentrated in 5 cells around the venue.', 'warn');
    });
    $('#cqk-poison').addEventListener('click', () => {
      if (st.poison) return;
      const p = Math.floor(rnd() * st.N);
      st.poison = { p, t0: st.t, moved: false };
      log.log(`Malformed event (schema mismatch) lands on partition p${p}.`, 'err');
    });
    $('#cqk-skip').addEventListener('click', () => {
      if (!st.poison) return;
      log.log(`On-call manually advanced the offset of p${st.poison.p} past the poison message (after ${fmtS(st.t - st.poison.t0)} of blocked partition). Message saved to DLQ by hand.`, 'warn');
      st.dlq++;
      st.poison = null;
    });
    $('#cqk-double').addEventListener('click', () => {
      if (st.N >= 256) return;
      const oldN = st.N,
        N = oldN * 2;
      const grow = (a, fill) => {
        const b = new a.constructor(N);
        if (fill != null) b.fill(fill);
        b.set(a);
        return b;
      };
      st.remap = { t0: st.t, oldN, age: Float64Array.from(st.age) };
      st.lag = grow(st.lag);
      st.age = grow(st.age);
      st.arr = grow(st.arr);
      st.proc = grow(st.proc);
      st.paused = grow(st.paused);
      st.owner = grow(st.owner, -1);
      st.N = N;
      st.sharesKey = '';
      const maxAge = Math.max(0, ...st.remap.age);
      log.log(`Partitions ${oldN} → ${N} (Kafka can only grow). hash(key) % ${N} moves ~50% of keys to new partitions while their older events are still queued in the old ones (oldest ${fmtS(maxAge)}).`, maxAge > 0.5 ? 'err' : 'warn');
      if (maxAge <= 0.05) st.remap = null;
      rebalance('partition count changed');
    });
    $('#cqk-reset').addEventListener('click', () => {
      reset();
      render();
    });
    $('#cqk-n').addEventListener('change', () => {
      reset();
      log.log('Topic recreated. (In production you cannot reduce partitions; increasing them remaps keys.)', 'info');
      render();
    });
    $('#cqk-key').addEventListener('change', () => {
      st.sharesKey = '';
      log.log(`Partition key → ${$('#cqk-key').value}.`, 'info');
    });
    $('#cqk-assign').addEventListener('change', () => log.log(`Assignor → ${$('#cqk-assign').value === 'eager' ? 'eager' : 'cooperative-sticky'} (applies to the next rebalance).`, 'info'));

    reset();
    ctx.interval(() => {
      tick();
      render();
    }, 100);
    render();
  }

  /* ------------------------------------------------------------------ */
  /* LAB 2: ETA cache simulator                                          */
  /* ------------------------------------------------------------------ */
  S.lab2 = () => `
    <h2>LIVE LAB 2: ETA cache — resolution, TTL, accuracy and stampedes</h2>
    <p>One 30 × 30 km city sends <b>2,000 ETA requests/s</b>: 200 hotspots (Zipf) in the central 20 × 20 km, 10% uniform background, and an airport-curb → downtown flow (10% of requests).
    Traffic speed drifts ±30% over an hour. The cache key is (origin cell, destination cell) at the chosen H3-like resolution (square cells of equal area).
    A miss calls the routing engine (exact ETA, ~60 ms at low load, capacity <b>800 req/s</b>); a hit returns the ETA computed for whoever filled the key —
    so hits carry <b>spatial</b> error (different points in the same cells) and <b>temporal</b> error (traffic changed since fill).</p>
    <ol>
      <li>Default (res 8, TTL 2 min): hit ratio ~75–80%, engine ~55% busy, MAE ≈ 1 min. Drop TTL to 30 s: misses exceed engine capacity. Move to <b>res 9</b>: more accurate hits, but the hit ratio falls to ~40%, the engine saturates and hundreds of requests/s get traffic-blind fallbacks.</li>
      <li>Res 7 or 6: everything hits, but errors of several minutes. Look at the right chart: each resolution is a curve; you want up-and-left, under the capacity line constraint.</li>
      <li>Click <b>Flush cache</b> (deploy changed the key) with single-flight OFF: miss storm, engine 100%, p99 explodes, duplicate calls for the airport keys. Turn on single-flight + jitter and repeat. Watch for an echo one TTL later (keys refilled together expire together); jitter smears it and stale-while-revalidate removes it.</li>
      <li>Click <b>Major incident</b> (citywide −40% speed): cached ETAs are optimistic until they expire. Compare TTL 15 min vs 1 min — and what happens if you respond by flushing.</li>
    </ol>
    ${c.lab(
      'ETA cache simulator',
      'Left: city with the current cell grid; dots = recent requests at their origin (green hit, yellow stale-served, blue coalesced, orange miss→engine, red fallback). Right: analytic hit-ratio vs error curves per resolution (points = TTLs), ◎ = your setting, ● = live measurement.',
      `<div class="controls">
         <label>H3-like resolution <select id="cqe-res"><option value="6">6 (~36 km² cells)</option><option value="7">7 (~5.2 km²)</option><option value="8" selected>8 (~0.74 km²)</option><option value="9">9 (~0.1 km²)</option></select></label>
         <label>TTL <input type="range" id="cqe-ttl" min="0" max="7" value="3"> <b class="control-val mono" id="cqe-ttlv"></b></label>
         <label>Sim speed <select id="cqe-speed"><option value="1">1×</option><option value="5" selected>5×</option><option value="20">20×</option></select></label>
       </div>
       <div class="controls">
         <label><input type="checkbox" id="cqe-sf"> Single-flight (coalesce misses)</label>
         <label><input type="checkbox" id="cqe-swr"> Stale-while-revalidate (grace = TTL)</label>
         <label><input type="checkbox" id="cqe-jit"> TTL jitter ±15%</label>
         <button class="btn btn-sm btn-danger" id="cqe-flush">Flush cache (deploy changed key)</button>
         <button class="btn btn-sm" id="cqe-incident">Major incident (−40% speed, 10 min)</button>
         <button class="btn btn-sm btn-ghost" id="cqe-reset">Reset</button>
       </div>
       <div class="cq-two">
         <canvas class="cq-trade" id="cqe-city"></canvas>
         <canvas class="cq-trade" id="cqe-trade"></canvas>
       </div>
       ${c.stats([
         { label: 'Hit ratio (incl. stale)', value: '–', id: 'cqe-hit' },
         { label: 'ETA mean abs error', value: '–', id: 'cqe-mae' },
         { label: 'Requests off by > 2 min', value: '–', id: 'cqe-off' },
         { label: 'p99 latency', value: '–', id: 'cqe-p99' },
         { label: 'Routing engine load', value: '–', id: 'cqe-load' },
         { label: 'Duplicate engine calls/s', value: '–', id: 'cqe-dup' },
         { label: 'Coalesced/s', value: '–', id: 'cqe-coal' },
         { label: 'Fallbacks/s', value: '–', id: 'cqe-fb' },
         { label: 'Sim clock · keys', value: '–', id: 'cqe-clock' },
       ])}
       <canvas class="cq-chart" id="cqe-chart"></canvas>
       <div id="cqe-log" style="max-height:130px"></div>`
    )}
    ${c.callout('info', 'Model', `Cells are squares with the same area as H3 hexagons (side 6.0 / 2.27 / 0.86 / 0.32 km). True ETA = 60 s + 1.3 × straight-line distance ÷ speed(t), speed = 28 km/h × (1 + 0.3·sin(2πt/1h)) × incident factor.
      Engine latency = 60 ms ÷ (1 − ρ) (≤ 2 s); calls beyond 800/s get a <b>fallback</b> (distance ÷ 28 km/h, no traffic knowledge, not cached). Without single-flight, every request for a key whose
      computation is still in flight triggers its own engine call (λ·τ duplicates). The right chart uses the TTL-cache formula hit = Σ p·λpT/(1+λpT) over the binned key distribution, and error ≈ hit × √(spatial² + (drift·T/2)²).`)}
  `;

  function wireLab2(root, ctx) {
    const $ = (s) => root.querySelector(s);
    const log = sim.logger($('#cqe-log'), { max: 40 });
    const CITY = 30,
      LAMBDA = 2000,
      CAP = 800,
      BASE_KMH = 28,
      AMP = 0.3,
      PERIOD = 3600;
    const TTLS = [15, 30, 60, 120, 180, 300, 600, 900];
    const SIDE = { 6: 6.0, 7: 2.27, 8: 0.86, 9: 0.32 };
    const rnd = sim.rng(2024);
    const gauss = () => {
      let u = 0,
        v = 0;
      while (u === 0) u = rnd();
      while (v === 0) v = rnd();
      return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
    };
    const clampC = (x) => Math.min(CITY - 0.001, Math.max(0, x));
    // hotspots
    const HS = [];
    for (let i = 0; i < 200; i++) HS.push({ x: 5 + rnd() * 20, y: 5 + rnd() * 20, s: 0.1 + rnd() * 0.2 });
    HS[0] = { x: 26.5, y: 4, s: 0.12, name: 'Airport' };
    HS[1] = { x: 15, y: 15, s: 0.5, name: 'Downtown' };
    const pickHS = sim.zipf(200, 1.0, rnd);
    const AIR = { x: 26.5, y: 4 },
      DT_C = { x: 15, y: 15 };
    function point() {
      if (rnd() < 0.1) return { x: rnd() * CITY, y: rnd() * CITY };
      const h = HS[pickHS()];
      return { x: clampC(h.x + gauss() * h.s), y: clampC(h.y + gauss() * h.s) };
    }
    function request() {
      if (rnd() < 0.1)
        return {
          o: { x: clampC(AIR.x + gauss() * 0.05), y: clampC(AIR.y + gauss() * 0.05) },
          d: { x: clampC(DT_C.x + gauss() * 0.4), y: clampC(DT_C.y + gauss() * 0.4) },
          air: true,
        };
      const o = point();
      let d = point();
      if (Math.hypot(o.x - d.x, o.y - d.y) < 1) d = point();
      return { o, d };
    }
    const ncol = (r) => Math.ceil(CITY / SIDE[r]);
    const cellOf = (p, r) => Math.floor(p.y / SIDE[r]) * ncol(r) + Math.floor(p.x / SIDE[r]);
    const keyOf = (q, r) => cellOf(q.o, r) * ncol(r) * ncol(r) + cellOf(q.d, r);
    const dist = (q) => Math.hypot(q.o.x - q.d.x, q.o.y - q.d.y);
    let st;
    const speedAt = (t) => BASE_KMH * (1 + AMP * Math.sin((2 * Math.PI * t) / PERIOD)) * (t < st.incUntil ? 0.6 : 1);
    const trueEta = (q, t) => 60 + ((1.3 * dist(q)) / speedAt(t)) * 3600;
    const fallbackEta = (q) => 60 + ((1.3 * dist(q)) / BASE_KMH) * 3600;

    // ---------- analytic trade-off curves ----------
    const curves = {};
    let etaMean = 1200;
    (function buildCurves() {
      const NS = 120000;
      const mixPts = [],
        airPts = [],
        dtPts = [];
      for (let i = 0; i < NS; i++) mixPts.push(point());
      for (let i = 0; i < 6000; i++) {
        airPts.push({ x: clampC(AIR.x + gauss() * 0.05), y: clampC(AIR.y + gauss() * 0.05) });
        dtPts.push({ x: clampC(DT_C.x + gauss() * 0.4), y: clampC(DT_C.y + gauss() * 0.4) });
      }
      let es = 0;
      for (let i = 0; i < 4000; i++) es += ((1.3 * dist(request())) / BASE_KMH) * 3600;
      etaMean = es / 4000;
      const drift = etaMean * AMP * ((2 * Math.PI) / PERIOD) * (2 / Math.PI); // mean |dETA/dt| (s per s)
      [6, 7, 8, 9].forEach((r) => {
        const probs = (pts) => {
          const m = new Map();
          pts.forEach((p) => {
            const c0 = cellOf(p, r);
            m.set(c0, (m.get(c0) || 0) + 1);
          });
          return Array.from(m.values()).map((v) => v / pts.length);
        };
        const pm = probs(mixPts),
          pa = probs(airPts),
          pd = probs(dtPts);
        // bin mix probabilities (log bins) to make the pair sum tractable
        const bins = new Map();
        pm.forEach((p) => {
          const b = Math.round(Math.log(p) * 6);
          const e = bins.get(b) || { p: 0, n: 0 };
          e.p += p;
          e.n++;
          bins.set(b, e);
        });
        const B = Array.from(bins.values()).map((e) => ({ p: e.p / e.n, n: e.n }));
        const spatial = (0.4 * SIDE[r] * 1.3 * 3600) / BASE_KMH;
        const pts = TTLS.map((T) => {
          let hit = 0;
          for (const a of B)
            for (const b of B) {
              const p = 0.9 * a.p * b.p;
              const x = LAMBDA * p * T;
              hit += a.n * b.n * p * (x / (1 + x));
            }
          for (const a of pa)
            for (const b of pd) {
              const p = 0.1 * a * b;
              const x = LAMBDA * p * T;
              hit += p * (x / (1 + x));
            }
          const err = hit * Math.sqrt(spatial * spatial + Math.pow((drift * T) / 2, 2));
          return { T, hit, err };
        });
        curves[r] = pts;
      });
    })();

    function reset() {
      st = {
        t: 0, cache: new Map(), incUntil: -1, rho: 0, tau: 0.06, recent: [],
        ew: { hit: 0, mae: 0, off: 0, p99: 0.06, load: 0, dup: 0, coal: 0, fb: 0 },
        hist: { hit: [], load: [], mae: [], fb: [] }, purgeAt: 0, lastLoadAlert: 0,
      };
      log.clear();
      log.log('Cold cache. Fill phase: expect misses for the first TTL.', 'info');
    }
    const ttlIdx = () => Math.max(0, Math.min(TTLS.length - 1, Math.round(+$('#cqe-ttl').value)));
    const ttlNow = () => TTLS[ttlIdx()];

    function step() {
      const speed = +$('#cqe-speed').value,
        dtS = 0.1 * speed;
      const r = +$('#cqe-res').value,
        T = ttlNow();
      const sf = $('#cqe-sf').checked,
        swr = $('#cqe-swr').checked,
        jit = $('#cqe-jit').checked;
      const n = Math.round(LAMBDA * dtS);
      const budget = CAP * dtS;
      let calls = 0,
        hits = 0,
        coal = 0,
        dup = 0,
        fb = 0,
        errSum = 0,
        off = 0;
      const lats = [];
      const tau = st.tau;
      const engine = () => {
        if (calls < budget) {
          calls++;
          return true;
        }
        return false;
      };
      for (let i = 0; i < n; i++) {
        const tr = st.t + (i / n) * dtS;
        const q = request();
        const k = keyOf(q, r);
        const truth = trueEta(q, tr);
        let e = st.cache.get(k),
          served,
          lat,
          kind;
        if (e && e.pending && tr >= e.readyAt) e.pending = false;
        if (e && e.pending) {
          if (sf) {
            served = e.v;
            lat = e.readyAt - tr + 0.002;
            coal++;
            kind = 'c';
          } else if (engine()) {
            served = truth;
            lat = tau;
            dup++;
            kind = 'm';
          } else {
            served = fallbackEta(q);
            lat = 0.005;
            fb++;
            kind = 'f';
          }
        } else if (e && tr < e.exp) {
          served = e.v;
          lat = 0.002;
          hits++;
          kind = 'h';
        } else if (e && swr && tr < e.exp + e.ttl) {
          served = e.v;
          lat = 0.002;
          hits++;
          kind = 's';
          if (!e.refreshing && engine()) {
            e.refreshing = true;
            e.v = trueEta(e.q, tr);
            const tt = e.ttl;
            e.exp = tr + tau + tt;
            e.refreshing = false;
          }
        } else if (engine()) {
          served = truth;
          lat = tau;
          kind = 'm';
          const tt = T * (jit ? 0.85 + 0.3 * rnd() : 1);
          st.cache.set(k, { v: truth, q, pending: true, readyAt: tr + tau, exp: tr + tau + tt, ttl: tt, refreshing: false });
        } else {
          served = fallbackEta(q);
          lat = 0.005;
          fb++;
          kind = 'f';
        }
        const err = Math.abs(served - truth);
        errSum += err;
        if (err > 120) off++;
        lats.push(lat);
        if (i % Math.max(1, Math.round(n / 12)) === 0) {
          st.recent.push({ x: q.o.x, y: q.o.y, kind });
          if (st.recent.length > 220) st.recent.shift();
        }
      }
      st.t += dtS;
      st.rho = calls / budget;
      st.tau = Math.min(2, 0.06 / (1 - Math.min(st.rho, 0.97)));
      lats.sort((a, b) => a - b);
      const p99 = lats[Math.floor(lats.length * 0.99)] || 0;
      const a = Math.min(1, 0.05 * speed);
      const ew = st.ew;
      const mix = (k, v) => (ew[k] = ew[k] + a * (v - ew[k]));
      mix('hit', hits / n);
      mix('mae', errSum / n);
      mix('off', off / n);
      mix('p99', p99);
      mix('load', st.rho);
      mix('dup', dup / dtS);
      mix('coal', coal / dtS);
      mix('fb', fb / dtS);
      if (st.rho >= 0.999 && st.t - st.lastLoadAlert > 60) {
        st.lastLoadAlert = st.t;
        log.log(`t=${Math.round(st.t)} s: routing engine saturated (${Math.round(LAMBDA * (1 - hits / n))} lookups/s want the engine, capacity ${CAP}/s) — ${sim.fmt(fb / dtS)}/s get fallback ETAs.`, 'err');
      }
      if (st.t >= st.purgeAt) {
        st.purgeAt = st.t + 30;
        st.cache.forEach((e, k) => {
          if (st.t > e.exp + e.ttl + 1) st.cache.delete(k);
        });
      }
      const H = st.hist;
      H.hit.push(ew.hit * 100);
      H.load.push(Math.min(100, st.rho * 100));
      H.mae.push(Math.min(600, ew.mae));
      H.fb.push((ew.fb / LAMBDA) * 100);
      for (const k in H) if (H[k].length > 300) H[k].shift();
    }

    function setStat(id, v, tone) {
      const el = $('#' + id);
      if (!el) return;
      el.querySelector('.stat-value').textContent = v;
      el.className = 'stat' + (tone ? ' stat-' + tone : '');
    }
    const fmtSec = (s) => (s < 90 ? Math.round(s) + ' s' : (s / 60).toFixed(1) + ' min');

    function drawCity() {
      const P = sim.prepCanvas($('#cqe-city'));
      if (!P) return;
      const { ctx: g, w, h } = P;
      const r = +$('#cqe-res').value;
      const S = Math.min(w, h) - 20,
        ox = (w - S) / 2,
        oy = 10;
      const X = (x) => ox + (x / CITY) * S,
        Y = (y) => oy + (y / CITY) * S;
      g.strokeStyle = 'rgba(148,163,184,0.12)';
      const side = SIDE[r];
      if (S / (CITY / side) > 3)
        for (let v = 0; v <= CITY + 0.001; v += side) {
          g.beginPath();
          g.moveTo(X(v), Y(0));
          g.lineTo(X(v), Y(CITY));
          g.stroke();
          g.beginPath();
          g.moveTo(X(0), Y(v));
          g.lineTo(X(CITY), Y(v));
          g.stroke();
        }
      g.strokeStyle = 'rgba(148,163,184,0.5)';
      g.strokeRect(X(0), Y(0), S, S);
      HS.slice(0, 40).forEach((hs, i) => {
        g.fillStyle = 'rgba(167,139,250,0.18)';
        g.beginPath();
        g.arc(X(hs.x), Y(hs.y), Math.max(2, (hs.s / CITY) * S * 1.5), 0, Math.PI * 2);
        g.fill();
        if (hs.name) {
          g.fillStyle = sim.colors.accent;
          g.font = '11px ui-monospace, monospace';
          g.fillText(hs.name, X(hs.x) - 20, Y(hs.y) - 8);
        }
      });
      const col = { h: sim.colors.hit, s: sim.colors.warn, c: sim.colors.cache, m: sim.colors.miss, f: sim.colors.db };
      st.recent.forEach((d) => {
        g.fillStyle = col[d.kind];
        g.fillRect(X(d.x) - 2, Y(d.y) - 2, 4, 4);
      });
      g.fillStyle = sim.colors.text;
      g.font = '11px ui-monospace, monospace';
      const sp = speedAt(st.t);
      g.fillText(`speed ${sp.toFixed(1)} km/h${st.t < st.incUntil ? ' ⚠ incident' : ''}`, ox + 4, oy + S - 6);
    }

    function drawTrade() {
      const P = sim.prepCanvas($('#cqe-trade'));
      if (!P) return;
      const { ctx: g, w, h } = P;
      const pad = { l: 44, r: 10, t: 22, b: 30 };
      const xMax = 360;
      const X = (e) => pad.l + (Math.min(e, xMax) / xMax) * (w - pad.l - pad.r);
      const Y = (hh) => h - pad.b - hh * (h - pad.t - pad.b);
      g.font = '10px ui-monospace, monospace';
      g.strokeStyle = 'rgba(148,163,184,0.15)';
      g.fillStyle = sim.colors.muted;
      for (let i = 0; i <= 4; i++) {
        const yy = Y(i / 4);
        g.beginPath();
        g.moveTo(pad.l, yy);
        g.lineTo(w - pad.r, yy);
        g.stroke();
        g.fillText(i * 25 + '%', 6, yy + 3);
        const xx = X((xMax * i) / 4);
        g.fillText(Math.round((xMax * i) / 4) + 's', xx - 8, h - pad.b + 14);
      }
      g.fillText('ETA mean abs error →', w - pad.r - 130, h - 4);
      g.fillText('hit ratio', 4, 12);
      const need = 1 - CAP / LAMBDA;
      g.strokeStyle = sim.colors.db;
      g.setLineDash([4, 4]);
      g.beginPath();
      g.moveTo(pad.l, Y(need));
      g.lineTo(w - pad.r, Y(need));
      g.stroke();
      g.setLineDash([]);
      g.fillStyle = sim.colors.db;
      g.fillText(`below ${Math.round(need * 100)}%: engine overloaded`, pad.l + 4, Y(need) + 12);
      const colors = { 6: sim.colors.accent, 7: sim.colors.cache, 8: sim.colors.hit, 9: sim.colors.miss };
      const r = +$('#cqe-res').value,
        ti = ttlIdx();
      [6, 7, 8, 9].forEach((res, k) => {
        const pts = curves[res];
        g.strokeStyle = colors[res];
        g.lineWidth = res === r ? 2.5 : 1.2;
        g.beginPath();
        pts.forEach((p, i) => (i ? g.lineTo(X(p.err), Y(p.hit)) : g.moveTo(X(p.err), Y(p.hit))));
        g.stroke();
        pts.forEach((p) => {
          g.fillStyle = colors[res];
          g.fillRect(X(p.err) - 2, Y(p.hit) - 2, 4, 4);
        });
        g.fillText('res ' + res, w - pad.r - 50, pad.t + 12 * k + 4);
      });
      g.lineWidth = 1;
      const cur = curves[r][ti];
      g.strokeStyle = sim.colors.text;
      g.beginPath();
      g.arc(X(cur.err), Y(cur.hit), 7, 0, Math.PI * 2);
      g.stroke();
      g.fillStyle = sim.colors.text;
      g.fillText(`TTL ${fmtSec(cur.T)}`, X(cur.err) + 9, Y(cur.hit) - 6);
      if (st.t > 5) {
        g.fillStyle = sim.colors.warn;
        g.beginPath();
        g.arc(X(st.ew.mae), Y(st.ew.hit), 4, 0, Math.PI * 2);
        g.fill();
      }
    }

    let frame = 0;
    function render() {
      $('#cqe-ttlv').textContent = fmtSec(ttlNow());
      drawCity();
      drawTrade();
      const ew = st.ew;
      setStat('cqe-hit', sim.pct(ew.hit), ew.hit > 0.7 ? 'good' : ew.hit > 0.5 ? 'warn' : 'bad');
      setStat('cqe-mae', fmtSec(ew.mae), ew.mae < 60 ? 'good' : ew.mae < 150 ? 'warn' : 'bad');
      setStat('cqe-off', sim.pct(ew.off), ew.off < 0.05 ? 'good' : ew.off < 0.2 ? 'warn' : 'bad');
      setStat('cqe-p99', sim.fmtMs ? sim.fmtMs(ew.p99 * 1000) : Math.round(ew.p99 * 1000) + ' ms', ew.p99 < 0.15 ? 'good' : ew.p99 < 0.5 ? 'warn' : 'bad');
      setStat('cqe-load', Math.round(Math.min(1, ew.load) * 100) + '%', ew.load < 0.7 ? 'good' : ew.load < 0.95 ? 'warn' : 'bad');
      setStat('cqe-dup', sim.fmt(ew.dup), ew.dup > 20 ? 'bad' : ew.dup > 2 ? 'warn' : 'good');
      setStat('cqe-coal', sim.fmt(ew.coal), '');
      setStat('cqe-fb', sim.fmt(ew.fb), ew.fb > 10 ? 'bad' : ew.fb > 0 ? 'warn' : 'good');
      const mm = Math.floor(st.t / 60),
        ss = Math.floor(st.t % 60);
      setStat('cqe-clock', `${mm}:${String(ss).padStart(2, '0')} · ${sim.fmt(st.cache.size)}`, '');
      if (frame++ % 5 === 0)
        sim.lineChart($('#cqe-chart'), {
          series: [
            { name: 'hit %', color: sim.colors.hit, data: st.hist.hit },
            { name: 'engine load %', color: sim.colors.db, data: st.hist.load },
            { name: 'MAE (s)', color: sim.colors.warn, data: st.hist.mae },
            { name: 'fallback %', color: sim.colors.accent, data: st.hist.fb },
          ],
          yMax: 200,
          xLabel: 'last 300 ticks',
        });
    }

    $('#cqe-flush').addEventListener('click', () => {
      st.cache.clear();
      log.log(`Cache flushed at t=${Math.round(st.t)} s (new key version). ${$('#cqe-sf').checked ? 'Single-flight ON.' : 'No single-flight: concurrent misses each hit the engine.'} ${$('#cqe-jit').checked ? 'TTL jitter ON — refills will spread out.' : 'No jitter — everything refilled now expires together in one TTL.'}`, 'warn');
    });
    $('#cqe-incident').addEventListener('click', () => {
      st.incUntil = st.t + 600;
      log.log(`t=${Math.round(st.t)} s: major incident — speeds −40% for 10 simulated minutes. Cached ETAs are now optimistic until they expire (TTL ${fmtSec(ttlNow())}).`, 'err');
    });
    $('#cqe-reset').addEventListener('click', () => {
      reset();
      render();
    });
    $('#cqe-res').addEventListener('change', () => {
      st.cache.clear();
      log.log(`Resolution → ${$('#cqe-res').value}: the key space changed, so the cache is effectively cold.`, 'warn');
    });
    $('#cqe-ttl').addEventListener('input', () => render());

    reset();
    ctx.interval(() => {
      step();
      render();
    }, 100);
    render();
  }

  /* ------------------------------------------------------------------ */
  /* Hard questions                                                      */
  /* ------------------------------------------------------------------ */
  S.hard = () => `
    <h2>Staff-level hard questions</h2>
    ${c.details('1. Surge needs per-cell aggregates, the supply index needs per-driver ordering. One topic or two? How do you key them?', `
      <p>Two logical streams. Produce once, keyed by <b>driver_id</b> (the ordering that matters for "latest position wins" and per-driver state). A stream job (Flink/Kafka Streams)
      re-keys into <code>driver-locations-by-cell</code> keyed by H3 res-7 and pre-aggregates per 5–10 s window, so surge consumes ~10K aggregate msg/s instead of ~1M raw pings.
      The re-keying job is Kafka→Kafka so it can use transactions (EOS) cheaply. Cross-cell reordering in the second topic is harmless because aggregates are windowed by event time with
      a watermark (allowed lateness ~5 s); late pings either update the window or are dropped and counted. Producing twice from the phone/gateway (dual keys) doubles ingress cost and loses atomicity — avoid.</p>`)}
    ${c.details('2. "Kafka gives exactly-once, so the payments consumer can\'t double-charge." Respond.', `
      <p>Kafka EOS covers <b>consume → produce within Kafka</b>: offsets and output records commit atomically. The PSP call is an external side effect outside that transaction; a crash
      after the HTTP call and before the commit replays the message. You need an idempotency key end-to-end: dedupe row (event_id, consumer) in the same DB transaction as the ledger entries, and
      the same key sent to the PSP's idempotency mechanism. Then reconciliation against settlement files as the final net. Also check the <i>producer</i> side: the outbox relay is at-least-once,
      so event_id must be deterministic (trip_id + type + version), not a random UUID generated at publish time.</p>`)}
    ${c.details('3. Your ETA cache has a 75% hit ratio. A PM asks for "more accurate ETAs" and an engineer proposes moving from res 8 to res 9. What do you analyse before agreeing?', `
      <p>(a) Key cardinality grows ~7× per side → ~50× pairs; the hit ratio might fall from 75% to ~35%, quadrupling routing-engine load — do we have that capacity (the lab shows the engine saturating and
      fallbacks making accuracy <i>worse</i>)? (b) Where is the error actually coming from: spatial quantization or temporal staleness/model error? Measure error decomposition from logs
      (served ETA vs actual arrival). If temporal dominates, finer cells don't help. (c) Asymmetric keys: res 9 on the pickup side, res 7–8 on the destination side gets most of the accuracy for a fraction of the cardinality.
      (d) Correct the cached value instead of refining the key: cache the route skeleton for the cell pair and add a cheap exact first/last-mile correction per request. (e) Memory: bytes per entry × keys × replicas.</p>`)}
    ${c.details('4. How many partitions should driver-locations have, and what happens when you need more?', `
      <p>Size by the max of: throughput (MB/s ÷ ~5–10 MB/s per partition), consumer parallelism (peak msg/s ÷ per-consumer throughput), and growth headroom (2–3× for 1–2 years). For ~600K msg/s at 220 B that's ~40–64
      minimum; pick 128–256. Don't go to 10K "to be safe": more partitions → more open files, slower leader failover, bigger metadata, more consumer-group coordination, and more small batches (worse compression).
      Increasing later remaps <code>hash(key) % N</code>: keys move while their older events are still queued → per-key reordering for roughly one backlog-length. Mitigate by adding partitions when lag is ~0, using
      sequence numbers at consumers, or creating a new topic with the new count and migrating consumers (dual-consume with a cutover offset/time).</p>`)}
    ${c.details('5. A consumer of trip-events must process each trip\'s events in order, but one slow downstream call blocks the partition. How do you get parallelism without losing order?', `
      <p>Order is needed per <b>trip</b>, not per partition. Inside one consumer, fan out the partition's records to K worker queues by <code>hash(trip_id) % K</code> (key-ordered parallelism, as in Confluent's
      parallel-consumer or Uber's Consumer Proxy model); track per-offset completion and commit only the contiguous prefix. A slow trip only blocks that trip's queue. Bound in-flight per partition and
      <code>pause()</code> when full so <code>poll()</code> keeps heartbeating. Failures go to a retry topic with the key "parked" so later events of that trip wait for it rather than overtaking.</p>`)}
    ${c.details('6. Design invalidation for the rider profile cache so a payment-method change is visible on the very next request, globally.', `
      <p>Write path: update the DB (source of truth) → delete the cache key (best-effort) → CDC stream also deletes/updates the key in every region (the reliable path; replays cover lost deletes). For
      read-your-writes the write returns the new row version; the client includes it (or the session stores it) and the read path bypasses/refreshes any cached entry with a lower version. Protect against the
      cache-aside race (a slow reader re-populating an old value after the delete) with versioned conditional sets (<code>SET only if version &gt; cached version</code>, Lua) or lease tokens (memcache-style). TTL as a final backstop.
      Never cache payment instrument secrets — only display fields.</p>`)}
    ${c.details('7. Your Kafka cluster in region A is lost. What happens to producers, consumers and in-flight trip events?', `
      <p>Producers in A are down with the region anyway; gateway/mobile retry against region B (idempotent APIs). Events produced in A but not yet replicated to B are <b>at risk</b> — async replication has an RPO
      of the replication lag (seconds). Critical events (payments) must not depend solely on Kafka: the outbox rows are in the trip/payment DB, which itself is replicated; on recovery, relays re-publish anything
      unpublished. Consumers in B resume from translated offsets (MirrorMaker 2 checkpoints / uReplicator offset mapping), accepting some duplicates — consumers are idempotent. Ephemeral topics (locations) simply restart
      from latest. Post-incident, reconcile A's outbox once it comes back.</p>`)}
    ${c.details('8. When is it right to NOT use Kafka between two services?', `
      <p>When the caller needs the answer to proceed (dispatch offer → accept, fare quote, payment authorization at request time): use RPC with deadlines. When the volume is tiny and the ordering/replay value is low.
      When the latency budget is a few ms end-to-end (Kafka adds ~5–50 ms with batching and replication). And for request/response semantics — don't build RPC over two topics. Kafka shines for fan-out to many independent consumers,
      buffering bursts, replay, and decoupling deploys and failures.</p>`)}
  `;

  /* ------------------------------------------------------------------ */
  /* Quiz & takeaways                                                    */
  /* ------------------------------------------------------------------ */
  const QUIZ = [
    {
      q: 'An airport ETA key receives 3,000 req/s and recomputation takes 100 ms. Roughly how many duplicate routing calls happen when it expires without single-flight?',
      options: ['1', '30', '300', '3,000'],
      answer: 2,
      explain: 'λ·τ = 3,000/s × 0.1 s ≈ 300 concurrent misses. And if the engine slows down, τ grows and so does the stampede.',
    },
    {
      q: 'Which partition key for driver-locations preserves per-driver ordering AND spreads load evenly?',
      options: ['city_id', 'H3 cell', 'driver_id', 'random'],
      answer: 2,
      explain: 'driver_id has millions of keys (even spread) and keeps each driver\'s pings in one partition. H3 cells reorder drivers crossing cells; city is Zipf-hot; random has no ordering.',
    },
    {
      q: 'Your surge consumer group has 64 partitions and 64 consumers, and lag keeps growing. What does adding 16 more consumers do?',
      options: ['Increases throughput by 25%', 'Nothing useful — the extra consumers sit idle', 'Triggers exactly-once mode', 'Halves the lag immediately'],
      answer: 1,
      explain: 'Max parallelism in a consumer group = partition count. Make consumers faster, pre-aggregate upstream, or add partitions (with care for ordering).',
    },
    {
      q: 'What does Kafka\'s exactly-once (transactions + read_committed) guarantee?',
      options: ['No duplicate side effects in any downstream system', 'Atomic consume-transform-produce within Kafka', 'That a PSP will never be called twice', 'Ordering across partitions'],
      answer: 1,
      explain: 'EOS is Kafka-to-Kafka. External side effects need idempotency keys and dedupe at the sink.',
    },
    {
      q: 'A malformed event causes the receipts consumer to throw. Best default handling?',
      options: ['Retry in place until it succeeds', 'Crash the consumer so on-call notices', 'Route non-retryable errors to a DLQ (transient ones to delayed retry topics) and keep the partition flowing', 'Skip it silently'],
      answer: 2,
      explain: 'In-place infinite retry blocks the partition (head-of-line); crashing causes rebalance loops; silent skipping loses data. DLQ + alert + replay tooling.',
    },
    {
      q: 'Rolling deploys of a 200-member consumer group cause 30-second consumption stalls. Which pair of changes helps most?',
      options: ['More partitions and bigger max.poll.records', 'Cooperative-sticky assignor and static membership (group.instance.id)', 'auto.offset.reset=earliest and acks=all', 'Shorter session.timeout.ms and eager assignor'],
      answer: 1,
      explain: 'Cooperative rebalancing only pauses moved partitions; static membership avoids rebalances for restarts within the session timeout.',
    },
    {
      q: 'Why is a fare quote not a "cache" entry?',
      options: ['It is too large', 'It is a commitment to the rider — eviction would break the promise, so it needs durable storage with TTL semantics', 'Redis cannot store decimals', 'Quotes never expire'],
      answer: 1,
      explain: 'Caches may lose data by design. A price lock must survive eviction/failover (durable store, signed quote token, audit log).',
    },
    {
      q: 'After a deploy changes the ETA key format, the routing engine is overloaded twice: at deploy time and again exactly one TTL later. Why the second wave?',
      options: ['Kafka rebalance', 'All keys were refilled in the same minute so they expire together — add TTL jitter / warm the new keys', 'GC pauses', 'Replica lag'],
      answer: 1,
      explain: 'Correlated fills → correlated expiries. Jitter spreads them; warming the new key version avoids the cold start entirely.',
    },
    {
      q: 'You publish trip events with "UPDATE trips …; then producer.send(…)". What failure does the transactional outbox prevent?',
      options: ['Slow consumers', 'Lost events when the service crashes between the DB commit and the publish (and phantom events if the order is reversed)', 'Hot partitions', 'Schema drift'],
      answer: 1,
      explain: 'Dual writes aren\'t atomic. Writing the event to an outbox table in the same transaction and relaying it (polling or CDC) makes publish eventually guaranteed; consumers dedupe on event_id.',
    },
  ];

  const TAKEAWAYS = [
    'Caches and queues are multipliers: of capacity when healthy, of damage when they fail. Always know your backend\'s load with the cache empty.',
    'The supply index is a cache of driver state; ETA, profile and config caches each need their own key design, TTL and invalidation story. Fare quotes are commitments, not cache entries.',
    'ETA caching is a quantization trade-off: resolution and TTL set both hit ratio and error. Asymmetric resolution and corrections beat blindly finer keys.',
    'Stampedes are λ·τ. Single-flight, stale-while-revalidate, TTL jitter, warm-up before key changes, and engine-side load shedding with a cheap fallback.',
    'Partition by the narrowest key that preserves the ordering you need (driver_id, trip_id); never by city. Max consumer parallelism = partition count.',
    'Alert on time lag, not message count. For superseding data (locations), dropping the backlog to restore freshness is often correct.',
    'Exactly-once is a property of the sink: at-least-once delivery + idempotency keys + dedupe in the same transaction as the side effect + reconciliation.',
    'Never block a partition on one message: classify errors, use delayed retry topics and a DLQ with tooling — and park keys when order matters.',
    'Stable group membership matters: cooperative-sticky assignment, static membership, bounded polls with pause/resume; replicate across regions with offset translation (uReplicator / MirrorMaker 2).',
  ];

  CA.register({
    id: 'caching-and-queues',
    section: 'journey',
    order: 70,
    title: 'Caching, Kafka & Async Processing at Uber Scale',
    level: 'Advanced',
    minutes: 75,
    labs: 2,
    tags: ['caching', 'ETA cache', 'stampede', 'CacheFront', 'Kafka', 'partitioning', 'consumer lag', 'rebalance', 'idempotency', 'DLQ', 'outbox', 'uReplicator'],
    summary:
      'Where caches live in a ride-hailing system (supply index, ETA, quotes, profiles, config, CacheFront), stampedes and invalidation races, Kafka as the backbone (keys, partition math, consumer groups, rebalances, delivery semantics, retention, multi-region, DLQs), async workflows and the outbox — with a Kafka consumer-group simulator and an ETA cache lab.',
    render(root, ctx) {
      root.innerHTML =
        S.style() +
        S.intro() +
        S.dialogue() +
        S.patterns() +
        S.uberCaches() +
        S.cachefront() +
        S.stampede() +
        S.cacheOps() +
        S.kafka() +
        S.kafkaOps() +
        S.async() +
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
