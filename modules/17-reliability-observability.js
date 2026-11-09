(function () {
  const { c, sim } = CA;
  const P = {};

  P.style = `<style>
    .m-reliability-observability .ro-tiers { display:grid; grid-template-columns:repeat(4,1fr); gap:8px; margin:8px 0; }
    .m-reliability-observability .ro-tier { padding:8px; border-radius:8px; background:var(--bg2); border:1px solid var(--border); font-size:.82em; }
    .m-reliability-observability .ro-tier b { font-family:var(--mono); }
    .m-reliability-observability .ro-alerts { font-family:var(--mono); font-size:.8em; max-height:170px; overflow:auto; background:#070b16; border:1px solid var(--border); border-radius:8px; padding:6px 8px; }
    .m-reliability-observability .ro-alerts div { padding:1px 0; }
    .m-reliability-observability .ro-wf { font-family:var(--mono); font-size:.78em; background:#070b16; border:1px solid var(--border); border-radius:8px; padding:6px; }
    .m-reliability-observability .ro-row { display:grid; grid-template-columns:270px 1fr 70px; gap:6px; align-items:center; padding:2px 4px; cursor:pointer; border-radius:4px; }
    .m-reliability-observability .ro-row:hover { background:#111c33; }
    .m-reliability-observability .ro-row.sel { background:#1e293b; outline:1px solid #3b82f6; }
    .m-reliability-observability .ro-name { white-space:nowrap; overflow:hidden; text-overflow:ellipsis; color:#cbd5e1; }
    .m-reliability-observability .ro-track { position:relative; height:14px; background:#0b1222; border-radius:3px; }
    .m-reliability-observability .ro-bar { position:absolute; top:1px; height:12px; border-radius:3px; opacity:.85; }
    .m-reliability-observability .ro-bar.crit { box-shadow:0 0 0 2px #f97316; opacity:1; }
    .m-reliability-observability .ro-bar.fb { background-image:repeating-linear-gradient(45deg, transparent 0 4px, #0008 4px 8px); }
    .m-reliability-observability .ro-dur { text-align:right; color:#94a3b8; }
    .m-reliability-observability .ro-attrs { font-family:var(--mono); font-size:.8em; background:var(--bg2); border:1px solid var(--border); border-radius:8px; padding:8px; min-height:120px; white-space:pre-wrap; }
    @media (max-width: 900px) { .m-reliability-observability .ro-tiers { grid-template-columns:repeat(2,1fr); } .m-reliability-observability .ro-row { grid-template-columns:150px 1fr 56px; } }
  </style>`;

  /* ------------------------------------------------------------------ */
  P.slos = `
  <h2>What "reliable" means for a ride-hailing platform</h2>
  <p>"99.99% uptime" is not an answer. Riders don't experience <i>uptime</i>; they experience <b>"I tapped Request and a car came"</b>.
  Staff engineers define reliability as a small set of <b>user-journey SLIs</b>, measured at the edge (or from the client), each
  with an SLO and an error budget. Everything else — CPU, queue depth, GC — is a diagnostic signal, not an SLO.</p>
  ${c.table(
    ['User journey', 'SLI (good events / valid events)', 'Example SLO (estimate)', 'Where measured', 'Why this definition'],
    [
      ['Request a ride', 'requests that receive a dispatch decision (matched / no-cars-available) within 10 s, ÷ all ride requests', '99.9% over 28 d', 'Edge + client beacons', '"No cars available" is a <i>correct</i> answer; a 500 or a spinner is not'],
      ['Request-to-match latency', 'p95 / p99 time from request to driver accept', 'p95 &lt; 15 s, p99 &lt; 45 s (city-dependent)', 'Dispatch service events', 'Depends on supply, so alert on <i>changes</i>, not absolutes'],
      ['Match rate (business SLI)', 'requests matched ÷ requests in areas with available supply', 'Within 2σ of the same hour last week', 'Stream job (Flink)', 'Catches silent failures: system "up" but matching broken'],
      ['Trip completion', 'trips reaching COMPLETED or a legit cancel state ÷ trips started', '99.95%', 'Trip state machine', 'Stuck trips = drivers can\'t go online, riders not charged'],
      ['Location freshness', 'online drivers whose last location in the supply index is &lt; 10 s old', '99.5% of drivers, measured per minute', 'Supply index sampler', 'Stale locations ⇒ bad ETAs and wrong matches long before errors appear'],
      ['Payment success', 'charges succeeded or declined-by-issuer ÷ attempts (excluding legit declines)', '99.95%', 'Payments service + PSP callbacks', 'Issuer declines are not our errors; PSP timeouts are'],
      ['App API availability', 'non-5xx, &lt; 1 s responses ÷ all requests (per endpoint tier)', '99.95% tier-0, 99.5% tier-3', 'Edge gateway logs', 'Tiered: nearby-cars polling doesn\'t deserve tier-0 budget'],
    ]
  )}
  ${c.callout(
    'key',
    'Measure where the user is',
    `Server-side SLIs miss failures that happen before your servers (DNS, TLS, edge, mobile network) and over-count work the user
    already abandoned. Combine <b>edge</b> measurements (authoritative, high volume) with <b>client beacons</b> (truth, but delayed and
    sampled). If the app retries silently 3 times and succeeds, the server sees 75% errors but the user saw a 4-second delay — the
    SLI should reflect the latter.`
  )}
  ${c.stats([
    { label: '99.9% / 28 days', value: '40 min budget' },
    { label: '99.95% / 28 days', value: '20 min budget' },
    { label: '99.99% / 28 days', value: '4 min budget', tone: 'warn' },
    { label: 'Requests/day @ 50K rps avg', value: '4.3B' },
    { label: 'Bad requests allowed @ 99.95%', value: '2.2M/day' },
  ])}
  `;

  /* ------------------------------------------------------------------ */
  P.dialogue = `
  <h2>The interview conversation</h2>
  ${c.dialogue(
    [
      { who: 'i', text: "It's Friday at 6 pm. A downstream service slows down and the whole Uber app starts timing out. Walk me through how your design behaves — and how you'd want it to behave." },
      {
        who: 'bad',
        text: 'We have autoscaling, so it will add more instances. We also retry failed requests three times so the user doesn\'t notice.',
      },
      {
        who: 'note',
        text: "Autoscaling takes minutes and doesn't help when the bottleneck is a downstream dependency or a database. Three retries at each of N layers multiply load by up to 3^N — it's the classic way to turn a slowdown into an outage.",
      },
      {
        who: 'c',
        text: `Without protection, the slow dependency raises latency, which raises concurrency (Little's law: in-flight = rate × latency),
        which exhausts thread pools/connection pools in every caller, so <i>unrelated</i> endpoints in those callers fail too, then clients
        retry and multiply load. I'd want five things in place: (1) <b>deadlines</b> propagated from the edge so nobody works on a request
        whose user has given up; (2) <b>bulkheads</b> — a bounded pool per dependency so a slow ETA service can only consume its own pool;
        (3) <b>circuit breakers / adaptive concurrency limits</b> on that dependency with a <b>fallback</b> (cached or heuristic ETA);
        (4) <b>retry budgets</b> — retries capped at ~10% of traffic, and only at one layer; (5) <b>criticality-aware load shedding</b> so
        if we must drop, we drop nearby-cars polling and fare estimates before ride requests and in-trip updates.`,
      },
      {
        who: 'good',
        text: "Quantifies with Little's law, names the failure propagation mechanism (pool exhaustion → collateral damage), and gives layered defences in priority order.",
      },
      { who: 'i', text: 'How does a service know which requests are "critical"?' },
      {
        who: 'c',
        text: `Criticality is assigned at the <b>edge</b> per endpoint (and sometimes per caller), carried in a request header/context through
        every hop, and inherited by fan-out calls. E.g. <code>tier0</code>: in-trip state transitions, driver location ingest for drivers on a trip,
        payment capture; <code>tier1</code>: ride request, driver accept; <code>tier2</code>: fare estimate, ETA preview; <code>tier3</code>: nearby-cars
        polling, promotions, history. A service under load sheds the lowest tier first. Uber has publicly written (around 2020) about a
        QoS-aware load-management framework that does exactly this — classify by criticality and shed using a CoDel-style queue — so it's a
        proven pattern at their scale.`,
      },
      { who: 'i', text: 'Why CoDel and not just a queue with a max length?' },
      {
        who: 'c',
        text: `Queue length is the wrong signal — 1,000 queued requests is fine if each takes 50 µs and terrible if each takes 50 ms. CoDel
        watches <b>sojourn time</b>: if the <i>minimum</i> queueing delay over an interval (say 100 ms) stays above a target (say 5–10 ms), the queue
        is a standing queue, not a burst, so it starts dropping with a short timeout. Bursts are absorbed; persistent overload is shed fast.
        Pair it with <b>adaptive LIFO</b> under overload: newest requests are the ones whose users are still waiting.`,
      },
      { who: 'i', text: "You've added all this machinery. How do you know it works before the real Friday incident?" },
      {
        who: 'c',
        text: `Load tests that go past saturation (most tests stop at "expected peak"), fault injection in production at small blast radius —
        inject 500 ms latency into ETA calls for 1% of requests in one city and verify the breaker opens and the fallback is used — and
        game days. And I'd watch the <b>goodput</b> curve: under 2× overload, goodput should stay flat at capacity, not fall off a cliff.`,
      },
      { who: 'i', text: "How would you alert on this? I don't want to be paged for every blip." },
      {
        who: 'c',
        text: `Alert on <b>SLO burn rate</b>, not on raw error rate or CPU. Multi-window, multi-burn-rate: page if we're burning the 30-day budget
        14.4× faster than sustainable over both the last hour and the last 5 minutes (≈2% of budget gone in an hour); page if 6× over 6 h and
        30 min; ticket if 1× over 3 days and 6 h. The short window makes the alert reset quickly once fixed; the long window prevents
        paging on blips. And every page links to a dashboard and runbook for that SLO.`,
      },
      { who: 'good', text: 'Names the standard Google-SRE-workbook thresholds and explains why each window exists. Strong candidates also say what NOT to page on.' },
      { who: 'i', text: 'Last: what breaks in your observability stack itself at Uber scale?' },
      {
        who: 'c',
        text: `Cardinality. Metrics cost scales with the number of unique tag combinations; someone tags a metric with <code>trip_id</code> or
        <code>driver_id</code> and creates millions of series per minute, and the metrics cluster falls over — exactly when you need it during an
        incident. Guardrails: per-service cardinality quotas enforced at ingestion, tags allow-listed, high-cardinality data goes to traces
        and logs (which are sampled/indexed differently), not metrics. Also tracing volume: sample head-based at ~0.1–1% plus tail-based
        retention of errors and slow traces.`,
      },
    ],
    'Mock: "The app is timing out on Friday evening"'
  )}
  `;

  /* ------------------------------------------------------------------ */
  P.budgets = `
  <h2>Error budgets and what you do with them</h2>
  <p>An SLO of 99.95% means you are <i>allowed</i> 0.05% bad events. That allowance is the <b>error budget</b>; it is a planning tool, not
  a number on a slide. The <b>error-budget policy</b> is the pre-agreed contract between product and reliability:</p>
  ${c.table(
    ['Budget state (28-day rolling)', 'Policy (example)'],
    [
      ['&gt; 50% remaining', 'Ship freely; run chaos experiments; take calculated risks (migrations).'],
      ['10–50% remaining', 'Normal velocity, but risky changes need a rollback plan reviewed; no Friday-evening deploys to tier-0 services.'],
      ['&lt; 10% remaining', 'Feature freeze for the owning team except reliability fixes; postmortem action items jump the queue.'],
      ['Exhausted', 'Freeze + escalation; leadership review; budget only "refills" as the window slides.'],
    ]
  )}
  ${c.code(
    `
# slo/request-ride.yaml — SLOs as code (reviewed like any other change)
slo:
  name: request_ride_availability
  service: dispatch-edge
  tier: 0
  objective: 99.95
  window: 28d
  sli:
    good:  'sum(rate(edge_requests_total{endpoint="POST /v1/rides",outcome=~"matched|no_supply"}[{{.window}}]))'
    valid: 'sum(rate(edge_requests_total{endpoint="POST /v1/rides",outcome!="client_cancelled"}[{{.window}}]))'
  alerts:
    - { severity: page,   long: 1h, short: 5m,  burn_rate: 14.4 }   # 2% of budget in 1h
    - { severity: page,   long: 6h, short: 30m, burn_rate: 6 }      # 5% of budget in 6h
    - { severity: ticket, long: 3d, short: 6h,  burn_rate: 1 }      # 10% of budget in 3d
  owners: [dispatch-oncall]
  runbook: https://runbooks.internal/dispatch/request-ride
    `,
    { lang: 'yaml', title: 'SLO definition (illustrative)' }
  )}
  `;

  /* ------------------------------------------------------------------ */
  P.tiers = `
  <h2>Criticality tiers: not all requests are equal</h2>
  <p>During overload you will drop requests — the only question is <b>which</b>. Without explicit tiers, you drop at random, which
  means you drop in-trip updates and payment captures at the same rate as nearby-cars polling. Uber has publicly described
  prioritising requests by criticality when shedding load; the exact tier names below are illustrative.</p>
  ${c.table(
    ['Tier', 'Examples', 'Share of requests (estimate)', 'Cost per request', 'If dropped…'],
    [
      ['<b>T0 — in-flight business</b>', 'Trip state transitions, driver location for on-trip drivers, payment capture, safety (SOS)', '~10%', 'Medium', 'Stuck trips, wrong fares, safety risk — never shed while anything else remains'],
      ['<b>T1 — new business</b>', 'Request ride, driver accept/decline, sign-in', '~10–15%', 'High (matching, fraud, pricing)', 'Lost rides (revenue), but user can retry'],
      ['<b>T2 — pre-purchase</b>', 'Fare estimate, ETA preview, product selection', '~20–25%', 'Medium', 'User sees cached/approximate price, maybe a "prices unavailable" banner'],
      ['<b>T3 — ambient</b>', 'Nearby-cars polling, promos, ride history, ratings prompts', '~50%+', 'Low each, huge volume', 'Map shows no cars moving — mildly annoying, invisible to revenue'],
    ]
  )}
  ${c.code(
    `
// Criticality is set once at the edge and propagated via context (gRPC metadata / HTTP header).
type Tier int
const (
    Tier0 Tier = iota // in-trip, payments capture
    Tier1             // request ride, accept
    Tier2             // estimates
    Tier3             // polling, promos
)

func EdgeMiddleware(next http.Handler) http.Handler {
    return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
        tier := routeTier[r.Method+" "+routePattern(r)] // static table reviewed by SRE
        deadline := time.Now().Add(routeBudget[tier])      // e.g. T1: 3s, T3: 800ms
        ctx, cancel := context.WithDeadline(r.Context(), deadline)
        defer cancel()
        ctx = WithTier(ctx, tier)
        r.Header.Set("X-Criticality", tier.String())          // for non-Go hops
        r.Header.Set("X-Deadline-Ms", strconv.FormatInt(deadline.UnixMilli(), 10))
        next.ServeHTTP(w, r.WithContext(ctx))
    })
}
    `,
    { lang: 'go', title: 'edge: assign tier + deadline' }
  )}
  `;

  /* ------------------------------------------------------------------ */
  P.shedding = `
  <h2>Load shedding and admission control</h2>
  <p>Every server has a throughput ceiling. Past it, there are only two options: <b>queue</b> (latency grows without bound until clients
  time out — then you're doing work nobody wants: <i>congestion collapse</i>) or <b>reject early and cheaply</b>. Rejecting a request
  costs ~1–5% of serving it; serving a request whose client already gave up costs 100% and produces 0 value.</p>
  ${c.diagram(
    `
   goodput
     ▲
 cap ┤            ┌───────────────────────────────  with shedding (flat at capacity)
     │           ╱
     │          ╱ ╲
     │         ╱   ╲
     │        ╱     ╲___   without shedding: queues grow → latency > client timeout
     │       ╱          ╲___    → work completes after the client left (wasted)
     │      ╱               ╲____ → retries add load → collapse
     └─────┴──────────┬──────────────────────────────► offered load
                    1.0× capacity
    `,
    'Congestion collapse: the defining picture of overload. Lab 1 below reproduces it.'
  )}
  ${c.steps([
    { title: 'Bound everything', html: 'Bounded queues, bounded thread/goroutine pools, bounded connection pools per dependency. Unbounded queues convert overload into latency, then into memory exhaustion.' },
    { title: 'Admission by sojourn time (CoDel)', html: 'Track how long requests wait in the queue. If the minimum wait over an <i>interval</i> (100 ms) exceeds a <i>target</i> (5–20 ms), the queue is standing → drop requests that waited longer than a short timeout. Otherwise allow a generous timeout so bursts are absorbed.' },
    { title: 'Adaptive LIFO under overload', html: 'When the queue is standing, serve newest-first: the oldest requests are the ones whose clients are about to time out anyway. (Facebook described this combination publicly.)' },
    { title: 'Priority by criticality', html: 'Separate queues (or a priority queue) per tier; shed T3 → T2 → T1. Never T0 unless the alternative is total failure.' },
    { title: 'Concurrency limits instead of rate limits internally', html: 'Adaptive concurrency limiters (TCP-Vegas/gradient style, e.g. Netflix\'s concurrency-limits library) discover the limit from latency, so you don\'t hand-tune RPS numbers that are wrong after every deploy.' },
    { title: 'Reject cheaply, with signal', html: 'Return 503/429 with <code>Retry-After</code> and a header like <code>X-Shed: tier3</code>; clients back off instead of retrying immediately.' },
  ])}
  ${c.code(
    `
// CoDel-style admission + criticality (simplified). One instance per service process.
type Shedder struct {
    target   time.Duration // 10ms acceptable standing delay
    interval time.Duration // 100ms observation window
    minDelay time.Duration // min sojourn observed in current interval
    winStart time.Time
    overloaded atomic.Bool
}

// Called when a worker dequeues a request.
func (s *Shedder) OnDequeue(req *Request, now time.Time) (serve bool) {
    sojourn := now.Sub(req.EnqueuedAt)
    if sojourn < s.minDelay || now.Sub(s.winStart) > s.interval {
        if now.Sub(s.winStart) > s.interval {
            s.overloaded.Store(s.minDelay > s.target) // whole interval above target => standing queue
            s.winStart, s.minDelay = now, sojourn
        } else {
            s.minDelay = sojourn
        }
    }
    if dl, ok := req.Ctx.Deadline(); ok && now.After(dl) {
        return false // client already gave up: never do useless work
    }
    timeout := 1 * time.Second
    if s.overloaded.Load() {
        timeout = 2 * s.target // aggressive while overloaded
        if req.Tier >= Tier2 {
            return false // and shed low tiers outright
        }
    }
    return sojourn <= timeout
}
    `,
    { lang: 'go', title: 'codel_shedder.go' }
  )}
  `;

  /* ------------------------------------------------------------------ */
  P.ratelimit = `
  <h2>Rate limiting: edge, per-user, per-city, distributed</h2>
  <p>Load shedding protects a server from <i>aggregate</i> overload; rate limiting protects the system from <i>specific</i> callers —
  a buggy app version polling every 100 ms, a scraper, a fraud bot, or one city's runaway retry loop.</p>
  ${c.table(
    ['Layer', 'Key', 'Limit (example)', 'Algorithm', 'Where the state lives'],
    [
      ['Edge (L7)', 'IP / device fingerprint', '50 req/s burst 100', 'Token bucket', 'Local per edge node (approximate is fine)'],
      ['Edge (authenticated)', 'user_id × endpoint', 'fare-estimate 1/s, nearby-cars 1 per 3 s', 'Token bucket / GCRA', 'Local + periodic sync, or Redis'],
      ['Business', 'rider: ride requests', '10 per 10 min', 'Sliding window counter', 'Redis Cluster (needs accuracy)'],
      ['Per city', 'city_id × tier', 'Protect matching core from one city\'s storm', 'Token bucket at the city router', 'Local, sized by city capacity'],
      ['Per dependency (client side)', 'caller → callee', 'Max in-flight 200', 'Concurrency limit', 'In-process'],
    ]
  )}
  ${c.code(
    `
-- Token bucket in Redis (atomic). KEYS[1] = bucket key, ARGV: rate/s, burst, now_ms, cost
local rate  = tonumber(ARGV[1])
local burst = tonumber(ARGV[2])
local now   = tonumber(ARGV[3])
local cost  = tonumber(ARGV[4])
local b = redis.call('HMGET', KEYS[1], 'tokens', 'ts')
local tokens = tonumber(b[1]) or burst
local ts     = tonumber(b[2]) or now
tokens = math.min(burst, tokens + (now - ts) / 1000 * rate)   -- refill
local allowed = 0
if tokens >= cost then tokens = tokens - cost; allowed = 1 end
redis.call('HSET', KEYS[1], 'tokens', tokens, 'ts', now)
redis.call('PEXPIRE', KEYS[1], math.ceil(burst / rate * 1000) + 1000)
return { allowed, tokens }
    `,
    { lang: 'lua', title: 'token_bucket.lua (EVALSHA from the edge)' }
  )}
  ${c.callout(
    'tip',
    'Distributed rate limiter design at 1M+ rps',
    `A Redis round trip per request (~0.3–1 ms, plus a hot key per heavy user) doesn't scale to every request. Practical design:
    <b>local token buckets</b> on each edge node with a budget of <code>global_limit / N_nodes</code>, re-balanced every 1–5 s from a
    central aggregator that sees actual per-key usage (like a gossip/lease of quota). Accuracy is ±(sync interval × rate) — fine for
    abuse protection. Use the exact Redis path only for low-rate, high-value limits (ride requests, OTP/SMS sends, promo redemptions).`
  )}
  `;

  /* ------------------------------------------------------------------ */
  P.timeouts = `
  <h2>Timeouts, deadline propagation, retries and retry budgets</h2>
  <p>The request-ride path fans out across 6–10 services. Each needs a timeout, but per-hop timeouts that ignore the caller's remaining
  time produce zombie work: the edge gave up at 3 s, yet a downstream call with its own 2 s timeout started at 2.9 s keeps running.</p>
  ${c.diagram(
    `
  client ──► edge (deadline = now+3000ms) ──► dispatch (remaining 2950) ──► matching (2800) ──► eta (budget min(250, remaining-50))
                                                     │
                                                     └─► pricing (remaining 2900; own cap 400ms) ──► surge (cap 50ms, fallback 1.0×/cached)

  rule: callee_timeout = min(own_cap, caller_remaining - safety_margin);  if remaining <= 0: fail fast, don't call
    `,
    'Deadline propagation: every hop receives the absolute deadline, not a relative timeout.'
  )}
  ${c.code(
    `
// Retry budget: retries allowed only while retries <= 10% of recent requests (per client, per callee).
class RetryBudget {
  constructor(ratio = 0.1, minPerSec = 10) { this.ratio = ratio; this.minPerSec = minPerSec; this.req = 0; this.ret = 0; this.t0 = Date.now(); }
  _roll() { if (Date.now() - this.t0 > 10_000) { this.req *= 0.5; this.ret *= 0.5; this.t0 = Date.now(); } }
  onRequest() { this._roll(); this.req++; }
  canRetry() { this._roll(); return this.ret < Math.max(this.minPerSec * 10, this.req * this.ratio); }
  onRetry() { this.ret++; }
}

async function callWithRetry(fn, { budget, deadline, attempts = 3 }) {
  budget.onRequest();
  for (let i = 0; ; i++) {
    const remaining = deadline - Date.now();
    if (remaining <= 20) throw new Error('DEADLINE_EXCEEDED');          // no time left: don't even try
    try { return await fn({ timeoutMs: remaining - 10 }); }
    catch (e) {
      const retryable = e.code === 'UNAVAILABLE' || e.code === 'RESOURCE_EXHAUSTED_TRANSIENT';
      if (!retryable || i + 1 >= attempts || !budget.canRetry()) throw e; // never retry non-idempotent / budget empty
      budget.onRetry();
      const backoff = Math.min(1000, 50 * 2 ** i) * Math.random();        // full jitter
      await new Promise((r) => setTimeout(r, Math.min(backoff, remaining / 2)));
    }
  }
}
    `,
    { lang: 'js', title: 'retry budget + deadline-aware retries' }
  )}
  ${c.table(
    ['Rule', 'Why'],
    [
      ['Retry at <b>one</b> layer only (usually the closest to the failure, or the edge)', '3 retries × 5 layers = up to 3⁵ = 243× amplification at the bottom'],
      ['Retry budget ≈ 10% of traffic', 'Caps amplification at 1.1× regardless of failure rate'],
      ['Exponential backoff with full jitter', 'Avoid synchronized retry waves'],
      ['Only retry idempotent operations (or with idempotency keys)', 'A retried "request ride" without a key creates two rides'],
      ['Don\'t retry on overload signals (429/503 with shed header)', 'The server is telling you it is drowning'],
      ['Hedged requests only for reads, after p95', 'Cuts tail latency at ~5% extra load; never for writes'],
    ]
  )}
  `;

  /* ------------------------------------------------------------------ */
  P.breakers = `
  <h2>Circuit breakers and bulkheads</h2>
  <div class="grid-2">
  <div>
  <h3>Circuit breaker</h3>
  <p>Stops calling a dependency that is failing so you (a) fail fast instead of tying up threads for the full timeout and (b) give the
  dependency room to recover. States: <b>closed</b> (normal) → <b>open</b> after error/slow-call rate &gt; threshold in a rolling window
  (e.g. ≥50% of ≥20 calls in 10 s) → <b>half-open</b> after a cool-down, letting a few probe calls through → closed if they succeed.</p>
  <p>Always pair with a <b>fallback</b>: ETA → haversine × city speed factor; surge → last cached multiplier (or 1.0×); fraud score →
  allow with post-trip review for low-value rides; promotions → none.</p>
  </div>
  <div>
  <h3>Bulkhead</h3>
  <p>Partition resources so one failing dependency can't consume all of them. In matching: a separate pool of 64 in-flight slots for ETA,
  32 for pricing, 32 for fraud. When ETA slows 10×, only the ETA pool saturates; pricing and fraud calls, and other endpoints of the
  same service, keep working. At the infrastructure level: separate clusters per tier, per-city cells, separate DB connection pools for
  OLTP vs batch.</p>
  </div>
  </div>
  ${c.code(
    `
// resilience4j-style configuration (Java) for the matching → ETA dependency
CircuitBreakerConfig cb = CircuitBreakerConfig.custom()
    .slidingWindowType(SlidingWindowType.TIME_BASED).slidingWindowSize(10)   // 10 s window
    .minimumNumberOfCalls(20)
    .failureRateThreshold(50)                 // % errors
    .slowCallDurationThreshold(Duration.ofMillis(150))
    .slowCallRateThreshold(50)                // % slower than 150 ms also trips it
    .waitDurationInOpenState(Duration.ofSeconds(5))
    .permittedNumberOfCallsInHalfOpenState(5)
    .build();

BulkheadConfig bh = BulkheadConfig.custom()
    .maxConcurrentCalls(64)                   // ETA gets at most 64 in-flight calls per instance
    .maxWaitDuration(Duration.ZERO)           // don't queue: fail fast to fallback
    .build();

Supplier<Eta> guarded = Decorators.ofSupplier(() -> etaClient.estimate(req))
    .withBulkhead(Bulkhead.of("eta", bh))
    .withCircuitBreaker(CircuitBreaker.of("eta", cb))
    .withFallback(List.of(CallNotPermittedException.class, BulkheadFullException.class, TimeoutException.class),
                  ex -> Eta.heuristic(req.origin(), req.dest(), citySpeedFactor(req.city())))
    .decorate();
    `,
    { lang: 'java', title: 'MatchingService: ETA dependency guarded by bulkhead + breaker + fallback' }
  )}
  `;

  /* ------------------------------------------------------------------ */
  P.degrade = `
  <h2>Graceful degradation: a pre-planned ladder</h2>
  <p>Degradation must be designed and tested <b>before</b> the incident, as a ladder of feature flags with known savings. In an incident
  you climb the ladder; you don't invent.</p>
  ${c.table(
    ['Step', 'Action', 'Load saved (estimate)', 'User impact'],
    [
      ['1', 'Nearby-cars polling interval 3 s → 15 s; serve from edge cache', '20–30% of request volume', 'Cars on map move less smoothly'],
      ['2', 'Fare estimates from cached per-geohash-pair price table, no live surge recompute', '10–15% of CPU in pricing', 'Price may be slightly off; final fare still correct (upfront price honoured)'],
      ['3', 'Disable surge heat-map for drivers, promotions, ride history, ratings prompts', '5–10%', 'Cosmetic'],
      ['4', 'Disable pooled/shared rides matching (expensive combinatorial matching)', 'Large share of matching CPU', 'Pool product unavailable'],
      ['5', 'ETA from heuristic (distance × city speed) instead of routing engine', 'Routing engine load → ~0', 'ETA accuracy worse (±30–50%)'],
      ['6', 'Reduce matching batch window / candidate count', 'Matching CPU', 'Slightly worse matches'],
      ['7', 'Admit only tier-0 + tier-1; rate-limit new ride requests per city', 'Everything else', 'Some riders see "high demand, try again"'],
    ]
  )}
  `;

  /* ------------------------------------------------------------------ */
  P.chaos = `
  <h2>Chaos engineering and fault injection</h2>
  <p>The purpose isn't to break things; it's to <b>verify a hypothesis</b> about how the system degrades, at a blast radius small enough to be
  safe. Uber has publicly discussed running failure-injection platforms; the practice below is generic.</p>
  ${c.steps([
    { title: 'Hypothesis', html: '"If ETA p99 rises to 2 s for 5% of matching calls in city X, the matching breaker opens within 10 s, heuristic ETA is used, request-to-match p95 rises &lt; 10%, no errors."' },
    { title: 'Blast radius', html: 'One city, 1–5% of requests, business hours with on-call watching, automatic abort if the SLO burn rate &gt; 2×.' },
    { title: 'Inject', html: 'Via the service mesh/RPC layer (latency, errors, aborts) keyed on headers so only tagged requests are affected; or kill instances / blackhole a zone.' },
    { title: 'Observe', html: 'Pre-built dashboard for the hypothesis; traces of affected requests.' },
    { title: 'Learn', html: 'Every failed hypothesis is a bug ticket with priority equal to an incident — you just found an outage before it happened.' },
  ])}
  ${c.code(
    `
# Envoy-style fault injection (mesh) — 5% of matching→eta calls in sao_paulo get +1500ms
http_filters:
  - name: envoy.filters.http.fault
    typed_config:
      "@type": type.googleapis.com/envoy.extensions.filters.http.fault.v3.HTTPFault
      headers:
        - name: x-city-id
          string_match: { exact: "458" }
      delay:
        fixed_delay: 1.5s
        percentage: { numerator: 5, denominator: HUNDRED }
    `,
    { lang: 'yaml', title: 'fault injection (illustrative)' }
  )}
  `;

  /* ------------------------------------------------------------------ */
  P.deploys = `
  <h2>Deployment safety: most outages are changes</h2>
  <p>Across the industry, a large share of incidents (commonly cited as the majority) are triggered by a deploy or config change. So the
  biggest reliability lever is how changes roll out.</p>
  ${c.steps([
    { title: 'Pre-prod', html: 'Unit/integration tests, load test past saturation for tier-0 services, schema/contract checks, config validation (types, ranges, references).' },
    { title: 'Canary', html: '1–2 instances (or one canary cell / small city) for 15–30 min; automated comparison of canary vs baseline (error rate, p99, CPU, business SLIs like match rate) with statistical tests.' },
    { title: 'Staged waves', html: 'Per-zone → per-region → global, or per-cell. Bake time between waves. Never all regions at once — that turns any bug into a global outage.' },
    { title: 'Auto-rollback on SLO burn', html: 'Deploy system watches the burn rate of the service\'s SLOs; burn &gt; threshold during/after a wave ⇒ automatic rollback without waiting for a human.' },
    { title: 'Config = code', html: 'Config and feature flags go through the same review + staged rollout. "Just a config change" pushed globally in seconds is a classic global outage.' },
    { title: 'Deploy freezes', html: 'Around NYE, Halloween, big events — and when error budget is exhausted.' },
  ])}
  `;

  /* ------------------------------------------------------------------ */
  P.observability = `
  <h2>Observability at Uber scale: metrics, traces, logs</h2>
  <p>Three signals, three cost models, three jobs. A staff engineer knows which question each answers and what each costs.</p>
  ${c.table(
    ['Signal', 'Answers', 'Cost driver', 'Uber-related public work', 'Typical volume (estimate, large company)'],
    [
      ['<b>Metrics</b>', '"Is something wrong? How much? Since when?" — aggregates, cheap to query over months', 'Number of unique series (cardinality) × resolution × retention', '<b>M3</b> — Uber\'s metrics platform, open-sourced in 2018 (M3DB time-series DB, M3Coordinator/M3Query, Prometheus-compatible)', 'Billions of unique series; tens of millions of datapoints/s'],
      ['<b>Traces</b>', '"Where in the call graph did this request spend time / fail?"', 'Spans/s × retention; sampling rate', '<b>Jaeger</b> — distributed tracing system created at Uber, open-sourced 2017, now a CNCF graduated project', 'Head-sampled 0.1–1%, plus tail-sampled errors/slow'],
      ['<b>Logs</b>', '"What exactly happened for this entity?" — high-cardinality detail', 'Bytes ingested & indexed', 'Uber has written publicly about large-scale log analytics (e.g. a ClickHouse-based logging platform)', 'PBs/day before sampling'],
      ['<b>Events / business streams</b>', '"Did matching actually work?" — trip events in Kafka → Flink', 'Kafka throughput', 'See <a href="#/data-ml-platform">Data platform</a>', 'Already produced for business reasons'],
    ]
  )}
  <h3>High-cardinality pitfalls</h3>
  <p>A metric's cost is its number of <b>time series</b> = product of the distinct values of its tags. Example:
  <code>dispatch_latency{service, endpoint, city, status, host}</code> = 1 × 20 × 700 × 5 × 2,000 hosts = <b>140M series</b> — already
  too many because of <code>host</code>. Add <code>driver_id</code> (5M) and you have a number the metrics cluster can't hold.</p>
  ${c.table(
    ['Tag', 'Cardinality', 'Verdict'],
    [
      ['endpoint, status_class, tier', '10s', '✅ always'],
      ['city_id', '~700–10,000', '✅ for a few key business metrics, aggregated (not per host)'],
      ['host / pod', 'thousands, churns every deploy', '⚠️ only on infra metrics; drop before long-term aggregation'],
      ['app_version, os', '~100s', '⚠️ for client metrics, with top-N bucketing ("other")'],
      ['user_id, driver_id, trip_id, request_id', 'millions–billions', '❌ never on metrics — put them in traces/logs (exemplars link the two)'],
    ]
  )}
  ${c.code(
    `
# Ingestion-side guardrail: per-service cardinality quota + tag allow-list (illustrative aggregator config)
limits:
  default:
    max_series_per_metric: 50000
    max_new_series_per_minute: 20000        # sudden explosion => drop + alert the owning team
  overrides:
    dispatch: { max_series_per_metric: 500000 }
tag_policy:
  deny_regex: ['.*_id$', 'uuid', 'request.*']   # trip_id, driver_id, user_id ...
  on_violation: drop_tag                         # keep the metric, drop the offending tag
rollups:
  - match: 'dispatch_latency'
    drop_tags: [host]                            # keep per-host for 2 days only
    retention: { raw: 48h, 1m: 30d, 1h: 2y }
    `,
    { lang: 'yaml', title: 'metrics aggregator guardrails' }
  )}
  <h3>Tracing in practice</h3>
  <ul>
    <li><b>Context propagation</b> (W3C <code>traceparent</code> or Jaeger/B3 headers) through RPC, Kafka message headers and async workflows — broken propagation is the #1 reason traces are useless.</li>
    <li><b>Sampling</b>: head-based probabilistic (decided at the edge, e.g. 0.1%) keeps cost bounded; <b>tail-based</b> sampling (buffer spans ~30 s, keep a trace if any span errored or the root was slow) captures the interesting ones. Force-sample with a debug header for a specific user during an investigation.</li>
    <li><b>Critical path analysis</b>: the waterfall in Lab 3 shows that latency is the longest chain of <i>sequential</i> spans; optimising a parallel span off the critical path changes nothing.</li>
    <li><b>Exemplars</b>: attach a trace_id to histogram buckets so "p99 jumped" on a dashboard links directly to an example slow trace.</li>
  </ul>
  ${c.code(
    `
// OpenTelemetry Go: span with attributes; criticality and city are low-cardinality and safe to index.
ctx, span := tracer.Start(ctx, "matching.solve",
    trace.WithAttributes(
        attribute.String("city.id", cityID),
        attribute.String("criticality", tier.String()),
        attribute.Int("candidates", len(cands)),
    ))
defer span.End()
eta, err := etaClient.Batch(ctx, cands) // child span created by instrumented client
if err != nil {
    span.RecordError(err)
    span.SetStatus(codes.Error, "eta batch failed; heuristic fallback")
    span.SetAttributes(attribute.Bool("fallback.eta", true))
}
    `,
    { lang: 'go', title: 'span instrumentation' }
  )}
  `;

  /* ------------------------------------------------------------------ */
  P.alerting = `
  <h2>Alerting on SLO burn rates</h2>
  <p>Burn rate = (observed error rate) ÷ (error rate allowed by the SLO). Burn rate 1 spends exactly the whole budget over the SLO window;
  burn rate 14.4 spends 2% of a 30-day budget in one hour. The multi-window, multi-burn-rate recipe (from Google's SRE Workbook) is the
  standard answer:</p>
  ${c.table(
    ['Severity', 'Long window', 'Short window', 'Burn rate', 'Budget consumed when it fires', 'Catches'],
    [
      ['Page', '1 h', '5 min', '14.4', '2%', 'Big, fast incidents (detects 100% errors in ~1–2 min)'],
      ['Page', '6 h', '30 min', '6', '5%', 'Medium incidents'],
      ['Ticket', '3 d', '6 h', '1', '10%', 'Slow burns: a 0.2% error regression nobody noticed'],
    ]
  )}
  <ul>
    <li><b>Why two windows?</b> The long window gives significance (no paging on a 30-second blip); the short window makes the alert <b>stop</b> firing soon after the fix, instead of staying red for an hour.</li>
    <li><b>Why not "error rate &gt; 1% for 5 min"?</b> It pages on blips that consume 0.01% of budget, and it never fires for a 0.5% regression that eats the whole budget in a week.</li>
    <li><b>Low-traffic services</b>: at 1 rps, one error in 5 min = 0.3% error rate. Use longer windows, synthetic traffic, or aggregate several small services into one SLO.</li>
  </ul>
  ${c.code(
    `
# Prometheus rule for the 1h/5m page (99.95% SLO => allowed error ratio 0.0005)
- alert: RequestRideFastBurn
  expr: |
    (
      sum(rate(edge_requests_total{endpoint="POST /v1/rides",code=~"5.."}[1h]))
      / sum(rate(edge_requests_total{endpoint="POST /v1/rides"}[1h]))
    ) > (14.4 * 0.0005)
    and
    (
      sum(rate(edge_requests_total{endpoint="POST /v1/rides",code=~"5.."}[5m]))
      / sum(rate(edge_requests_total{endpoint="POST /v1/rides"}[5m]))
    ) > (14.4 * 0.0005)
  labels: { severity: page, slo: request_ride_availability }
  annotations:
    summary: "Request-ride burning error budget 14.4x (2% of 30d budget per hour)"
    runbook: "https://runbooks.internal/dispatch/request-ride"
    `,
    { lang: 'yaml', title: 'multi-window burn-rate alert' }
  )}
  ${c.callout(
    'info',
    'Business-metric anomaly alerts',
    `Some of the most important alerts aren't on errors at all: "trips started per minute in São Paulo is 40% below the same minute last
    week" catches broken matching, a bad app release, or a payment provider problem that returns 200 OK. Uber has described building
    alerting for very large numbers of such per-city time series (its public posts mention internal systems for threshold and anomaly
    alerting); the reusable idea is <b>seasonality-aware baselines per city × product</b>.`
  )}
  `;

  /* ------------------------------------------------------------------ */
  P.incidents = `
  <h2>On-call, incident management and postmortems</h2>
  ${c.steps([
    { title: 'Page → acknowledge (≤ 5 min)', html: 'Alert has severity, SLO, dashboard link, runbook link. Ack, open an incident channel, declare severity (SEV1–4) using pre-defined criteria (e.g. SEV1: &gt; 5% of trips in a region affected).' },
    { title: 'Roles', html: '<b>Incident commander</b> (coordinates, decides; does not debug), <b>ops/tech lead</b> (debugs, executes), <b>comms</b> (status page, support, city ops), <b>scribe</b>. For a SEV1, one IC — not ten people typing commands.' },
    { title: 'Mitigate first, root-cause later', html: 'Order of moves: roll back the last change → shift traffic (evacuate cell/zone/region) → degrade (ladder) → scale. Debugging the root cause while users are failing is the classic mistake.' },
    { title: 'Communicate on a cadence', html: 'Updates every 15–30 min even if "no change". Driver-facing comms matter: drivers stuck "on trip" need instructions.' },
    { title: 'Blameless postmortem (within ~5 business days)', html: 'Timeline, impact in SLO/budget terms (and $), root cause <i>and</i> contributing factors, what went well, where we got lucky, action items with owners and due dates — prioritised by the error-budget policy.' },
  ])}
  ${c.code(
    `
POSTMORTEM — 2026-10-02 SEV1 "Request ride failures in LATAM"
Impact     : 23 min, 31% of ride requests in sa-east failed; ~410K requests; ~35% of monthly error budget
Trigger    : config change raised ETA client timeout 150ms -> 2s (global push, 14:02)
Mechanism  : ETA slow (routing engine GC) -> matching ETA pool held threads 2s -> matching pool exhausted
             -> ride requests (unrelated to ETA slowness) timed out -> clients retried x3 -> 2.6x load
Detection  : fast-burn page at 14:05 (3 min); IC assigned 14:07
Mitigation : config rollback 14:19; retry storm drained by 14:25
What went well     : burn-rate alert fired within 3 min
Where we got lucky : happened at 11:00 local, not Friday 19:00
Action items (owner, due):
  1. Config changes go through staged rollout (per-region waves, 15 min bake)       [infra-config, 10-20]
  2. Bulkhead: ETA calls get a dedicated pool of 64, maxWait 0                        [matching, 10-15]
  3. Retry budget (10%) in rider app SDK, honour Retry-After                          [mobile-platform, 11-01]
  4. Validate timeout configs against the caller's deadline budget in CI              [dev-platform, 11-15]
    `,
    { lang: 'text', title: 'postmortem skeleton (fictional incident)' }
  )}
  `;

  /* ------------------------------------------------------------------ */
  P.lab1 = `
  <h2>Live lab: overload, congestion collapse & load shedding</h2>
  ${c.lab(
    'Overload one dispatch-edge cluster and choose how it sheds',
    `A fluid simulation of one service cluster with a work budget (units/s). Four criticality tiers arrive with different rates,
    per-request cost and client deadlines. Clients give up at their deadline (and optionally retry); work completed after the client
    gave up is <b>wasted</b>. <b>Try:</b> (1) strategy <i>None</i> + spike + retries → congestion collapse: throughput stays high but
    success → 0; (2) same with <i>Priority shedding</i> → T0/T1 stay green while T3 is shed; (3) <i>Static per-tier rate limits</i> then
    hit <i>Lose a zone</i> — limits configured for yesterday's capacity no longer protect you; (4) retries on, retry budget off vs on.`,
    `<div class="ro-tiers">
      <div class="ro-tier" style="border-left:4px solid #22c55e"><b>T0 in-trip</b><br>200 rps · cost 1 · deadline 2 s<br><span class="muted">trip state, location of active trips</span></div>
      <div class="ro-tier" style="border-left:4px solid #3b82f6"><b>T1 request ride</b><br>300 rps · cost 3 · deadline 3 s<br><span class="muted">new requests, accept offer</span></div>
      <div class="ro-tier" style="border-left:4px solid #eab308"><b>T2 fare estimate</b><br>600 rps · cost 2 · deadline 1 s<br><span class="muted">pre-request quote</span></div>
      <div class="ro-tier" style="border-left:4px solid #f97316"><b>T3 nearby cars</b><br>1500 rps · cost 0.5 · deadline 1 s<br><span class="muted">map polling, best-effort</span></div>
    </div>
    <div class="controls">
      <label>Strategy <select id="ro1-strat">
        <option value="none">None (unbounded FIFO)</option>
        <option value="fifo">FIFO + fixed 1 s queue timeout</option>
        <option value="prio">Priority shedding + admission control</option>
        <option value="codel">Adaptive CoDel + LIFO (single queue)</option>
        <option value="rl">Static per-tier rate limits + FIFO (1 s timeout)</option>
        <option value="pcodel" selected>Priority + CoDel (recommended)</option></select></label>
      <label>Capacity <input type="range" id="ro1-cap" min="1500" max="8000" step="100" value="4000"> <span class="control-val" id="ro1-cap-v">4,000 u/s</span></label>
      <span class="small muted">normal demand ≈ 3,050 u/s</span>
    </div>
    <div class="controls">
      <button class="btn btn-danger btn-sm" id="ro1-spike">⚡ Spike (20 s: T1×2, T2×3, T3×5)</button>
      <button class="btn btn-sm" id="ro1-zone">🔌 Lose a zone (−33% for 20 s)</button>
      <label><input type="checkbox" id="ro1-retry" checked> client retries (3 attempts)</label>
      <label><input type="checkbox" id="ro1-rbudget"> retry budget (≤10% extra)</label>
      <button class="btn btn-ghost btn-sm" id="ro1-pause">⏸ Pause</button>
      <button class="btn btn-ghost btn-sm" id="ro1-reset">⟲ Reset</button>
    </div>
    ${c.stats([
      { label: 'T0 in-trip success', value: '–', id: 'ro1-s0' },
      { label: 'T1 request success', value: '–', id: 'ro1-s1' },
      { label: 'Goodput (useful u/s)', value: '–', id: 'ro1-good' },
      { label: 'Wasted work', value: '–', id: 'ro1-waste' },
      { label: 'Retry amplification', value: '–', id: 'ro1-amp' },
      { label: 'Queue (s of work)', value: '–', id: 'ro1-q' },
    ])}
    <div class="grid-2">
      <div><div class="small muted">Success rate per tier (% of fresh demand answered within deadline)</div><canvas id="ro1-succ" style="height:190px"></canvas></div>
      <div><div class="small muted">Mean latency of successful responses per tier (ms)</div><canvas id="ro1-lat" style="height:190px"></canvas></div>
    </div>
    <div class="small muted">Work: offered (incl. retries) vs useful vs wasted vs capacity (units/s)</div>
    <canvas id="ro1-work" style="height:170px"></canvas>
    <div id="ro1-log" style="height:120px"></div>`
  )}
  ${c.callout(
    'tip',
    'What to notice',
    `In <i>None</i>, the server is 100% busy the whole time — CPU dashboards look "fine" — yet it serves requests the clients
    abandoned seconds ago. That is <b>congestion collapse</b>: throughput high, goodput ≈ 0. Every working strategy does one thing:
    it <b>refuses work early and cheaply</b> (at admission or after a short queue wait) so the work it does accept finishes in time.`
  )}
  `;

  function lab1(root, ctx) {
    const $ = (s) => root.querySelector(s);
    const TIERS = [
      { name: 'T0', rate: 200, cost: 1, dl: 2.0, color: '#22c55e', spike: 1 },
      { name: 'T1', rate: 300, cost: 3, dl: 3.0, color: '#3b82f6', spike: 2 },
      { name: 'T2', rate: 600, cost: 2, dl: 1.0, color: '#eab308', spike: 3 },
      { name: 'T3', rate: 1500, cost: 0.5, dl: 1.0, color: '#f97316', spike: 5 },
    ];
    const RL = [Infinity, 1400, 1280, 880]; // static per-tier work limits configured for "normal" capacity 4000 u/s
    const DT = 0.01; // 10 ms steps
    const STEPS = 25; // 0.25 s sim per tick
    const HIST = 160;
    const log = sim.logger($('#ro1-log'), { max: 80 });
    const st = {};

    function DQ() {
      return { a: [], h: 0 };
    }
    const dqLen = (q) => q.a.length - q.h;
    const dqPush = (q, x) => q.a.push(x);
    const dqHead = (q) => (q.h < q.a.length ? q.a[q.h] : null);
    const dqTail = (q) => (q.h < q.a.length ? q.a[q.a.length - 1] : null);
    function dqShift(q) {
      const x = q.a[q.h++];
      if (q.h > 4096 && q.h * 2 > q.a.length) {
        q.a = q.a.slice(q.h);
        q.h = 0;
      }
      return x;
    }
    const dqPop = (q) => q.a.pop();

    function reset() {
      Object.assign(st, {
        t: 0,
        strat: $('#ro1-strat').value,
        single: DQ(),
        pq: [DQ(), DQ(), DQ(), DQ()],
        trk: [DQ(), DQ(), DQ(), DQ()],
        retryQ: [], // {at, tier, n, att}
        tokens: [0, RL[1], RL[2], RL[3]],
        rbTokens: [0, 0, 0, 0],
        spikeUntil: -1,
        zoneUntil: -1,
        downUntil: -1,
        overload: false,
        minSoj: Infinity,
        winEnd: 0.2,
        queuedWork: 0,
        w: null,
        hist: { succ: [[], [], [], []], lat: [[], [], [], []], offered: [], useful: [], wasted: [], cap: [] },
      });
      newWindow();
      log.clear();
      log.log('Steady state: demand ≈ 3,050 u/s. Pick a strategy and press ⚡ Spike.', 'info');
    }
    function newWindow() {
      st.w = { fresh: [0, 0, 0, 0], good: [0, 0, 0, 0], latSum: [0, 0, 0, 0], offered: 0, useful: 0, wasted: 0, attempts: 0, freshAll: 0 };
    }
    const capNow = () => {
      if (st.t < st.downUntil) return 0;
      const base = Number($('#ro1-cap').value);
      return st.t < st.zoneUntil ? base * 0.67 : base;
    };
    const hasPrio = () => st.strat === 'prio' || st.strat === 'pcodel';
    const usesCodel = () => st.strat === 'codel' || st.strat === 'pcodel';

    function queuedWorkAhead(tier) {
      // work queued at same or higher priority (prio strategies) or all (single queue)
      let w = 0;
      if (hasPrio()) for (let i = 0; i <= tier; i++) w += st.pq[i].work || 0;
      else w = st.single.work || 0;
      return w;
    }
    function failFast(b) {
      // client sees a quick error and (maybe) retries after backoff
      scheduleRetry(b.tier, b.n, b.att, st.t + 0.1 + Math.random() * 0.1);
    }
    function scheduleRetry(tier, n, att, at) {
      if (!$('#ro1-retry').checked || att >= 3 || n <= 0) return;
      if ($('#ro1-rbudget').checked) {
        const allow = Math.min(n, st.rbTokens[tier]);
        st.rbTokens[tier] -= allow;
        n = allow;
        if (n <= 1e-9) return;
      }
      st.retryQ.push({ at, tier, n, att: att + 1 });
    }

    function enqueue(tier, n, att) {
      const T = TIERS[tier];
      st.w.attempts += n;
      st.w.offered += n * T.cost;
      // admission control
      if (st.strat === 'rl' && tier > 0) {
        const allowUnits = Math.min(n * T.cost, st.tokens[tier]);
        st.tokens[tier] -= allowUnits;
        const rej = n - allowUnits / T.cost;
        if (rej > 1e-9) {
          st.w.wasted += rej * 0.02;
          failFast({ tier, n: rej, att });
        }
        n -= rej;
        if (n <= 1e-9) return;
      }
      if (hasPrio()) {
        const c = capNow() || 1;
        const wait = queuedWorkAhead(tier) / c;
        if (wait > T.dl * 0.7) {
          st.w.wasted += n * 0.02;
          failFast({ tier, n, att });
          return;
        }
      }
      const b = { t: st.t, n, tier, att, ab: false };
      const q = hasPrio() ? st.pq[tier] : st.single;
      dqPush(q, b);
      q.work = (q.work || 0) + n * T.cost;
      dqPush(st.trk[tier], b);
    }

    function pick() {
      if (hasPrio()) {
        for (let i = 0; i < 4; i++) {
          const q = st.pq[i];
          if (!dqLen(q)) continue;
          const lifo = st.strat === 'pcodel' && st.overload && i >= 2;
          return { q, b: lifo ? dqTail(q) : dqHead(q), lifo };
        }
        return null;
      }
      const q = st.single;
      if (!dqLen(q)) return null;
      const lifo = st.strat === 'codel' && st.overload;
      return { q, b: lifo ? dqTail(q) : dqHead(q), lifo };
    }
    function shouldDrop(b, age) {
      const T = TIERS[b.tier];
      switch (st.strat) {
        case 'none':
          return false;
        case 'codel':
          return st.overload ? age > 0.06 : age > T.dl;
        case 'pcodel':
          return st.overload && b.tier >= 2 ? age > 0.06 : age > T.dl * 0.9;
        case 'prio':
          return age > T.dl;
        default:
          return age > 1.0; // fixed server-side queue timeout, not deadline-aware
      }
    }
    function removeB(p) {
      if (p.lifo) dqPop(p.q);
      else dqShift(p.q);
    }

    function step() {
      const now = st.t;
      const spike = now < st.spikeUntil;
      // token refill
      st.tokens = st.tokens.map((v, i) => (i ? Math.min(RL[i] * 0.2, v + RL[i] * DT) : 0));
      st.rbTokens = st.rbTokens.map((v, i) => Math.min(TIERS[i].rate * 0.1, v + TIERS[i].rate * 0.1 * DT));
      // fresh arrivals + due retries, interleaved in random order (fluid batches must not get a fixed FIFO position)
      const arr = [];
      TIERS.forEach((T, i) => {
        const n = T.rate * (spike ? T.spike : 1) * DT * (0.9 + Math.random() * 0.2);
        st.w.fresh[i] += n;
        st.w.freshAll += n;
        for (let k = 0; k < 2; k++) arr.push([i, n / 2, 1]);
      });
      if (st.retryQ.length) {
        const keep = [];
        st.retryQ.forEach((r) => (r.at <= now ? arr.push([r.tier, r.n, r.att]) : keep.push(r)));
        st.retryQ = keep;
      }
      for (let k = arr.length - 1; k > 0; k--) {
        const j = Math.floor(Math.random() * (k + 1));
        const tmp = arr[k];
        arr[k] = arr[j];
        arr[j] = tmp;
      }
      arr.forEach((a) => enqueue(a[0], a[1], a[2]));
      // client abandonment at deadline
      st.trk.forEach((q, i) => {
        const dl = TIERS[i].dl;
        let b;
        while ((b = dqHead(q)) && b.t + dl <= now) {
          dqShift(q);
          if (b.n > 1e-9 && !b.done) {
            b.ab = true;
            scheduleRetry(i, b.n, b.att, now + 0.05 + Math.random() * 0.15);
          }
        }
      });
      // CoDel state: min sojourn over 200 ms interval vs 20 ms target
      if (now >= st.winEnd) {
        const was = st.overload;
        st.overload = st.minSoj !== Infinity && st.minSoj > 0.02;
        if (st.overload !== was && usesCodel())
          log.log(st.overload ? `t=${now.toFixed(1)}s CoDel: min queue delay ${(st.minSoj * 1000).toFixed(0)} ms &gt; 20 ms → overloaded: short timeouts + LIFO` : `t=${now.toFixed(1)}s CoDel: queue drained → normal FIFO`, st.overload ? 'warn' : 'ok');
        st.minSoj = Infinity;
        st.winEnd = now + 0.2;
      }
      // CoDel overload: also expire stale items from the queue head (LIFO serves the tail)
      if (st.overload && usesCodel()) {
        const qs = st.strat === 'codel' ? [st.single] : [st.pq[2], st.pq[3]];
        qs.forEach((q) => {
          let b;
          while ((b = dqHead(q)) && (b.n <= 1e-9 || now - b.t > 0.06)) {
            dqShift(q);
            if (b.n > 1e-9) {
              q.work = Math.max(0, (q.work || 0) - b.n * TIERS[b.tier].cost);
              st.w.wasted += b.n * 0.02;
              if (!b.ab) failFast(b);
              b.n = 0;
              b.done = true;
            }
          }
        });
      }
      // serve
      let budget = capNow() * DT;
      let guard = 0;
      while (budget > 1e-9 && guard++ < 5000) {
        const p = pick();
        if (!p) {
          st.minSoj = 0;
          break;
        }
        const b = p.b;
        const T = TIERS[b.tier];
        const age = now - b.t;
        if (age < st.minSoj) st.minSoj = age;
        if (b.n <= 1e-9) {
          removeB(p);
          continue;
        }
        if (shouldDrop(b, age)) {
          removeB(p);
          p.q.work = Math.max(0, (p.q.work || 0) - b.n * T.cost);
          budget -= b.n * 0.02;
          st.w.wasted += b.n * 0.02;
          if (!b.ab) failFast(b);
          b.n = 0;
          b.done = true;
          continue;
        }
        const need = b.n * T.cost;
        const k = need <= budget ? b.n : budget / T.cost;
        budget -= k * T.cost;
        p.q.work = Math.max(0, (p.q.work || 0) - k * T.cost);
        if (b.ab) st.w.wasted += k * T.cost;
        else {
          st.w.useful += k * T.cost;
          st.w.good[b.tier] += k;
          st.w.latSum[b.tier] += k * (age + 0.004 + T.cost * 0.002);
        }
        b.n -= k;
        if (b.n <= 1e-9) {
          b.done = true;
          removeB(p);
        }
      }
      // OOM / death spiral for unbounded queue
      const qWork = hasPrio() ? st.pq.reduce((s, q) => s + (q.work || 0), 0) : st.single.work || 0;
      st.queuedWork = qWork;
      if (qWork > Number($('#ro1-cap').value) * 25) {
        log.log(`t=${now.toFixed(1)}s 💥 queue holds &gt;25 s of work → heap exhausted, GC death spiral, process restarts (2 s down). Every queued request fails.`, 'err');
        const qs = hasPrio() ? st.pq : [st.single];
        qs.forEach((q) => {
          for (let i = q.h; i < q.a.length; i++) {
            const b = q.a[i];
            if (b.n > 0 && !b.ab) failFast(b);
            b.n = 0;
            b.done = true;
          }
          q.a = [];
          q.h = 0;
          q.work = 0;
        });
        st.downUntil = now + 2;
      }
      st.t += DT;
    }

    function tick() {
      for (let i = 0; i < STEPS; i++) step();
      const w = st.w;
      const H = st.hist;
      const push = (arr, v) => {
        arr.push(v);
        if (arr.length > HIST) arr.shift();
      };
      for (let i = 0; i < 4; i++) {
        push(H.succ[i], w.fresh[i] > 0 ? Math.min(100, (100 * w.good[i]) / w.fresh[i]) : 100);
        push(H.lat[i], w.good[i] > 0 ? (1000 * w.latSum[i]) / w.good[i] : TIERS[i].dl * 1000);
      }
      const secs = STEPS * DT;
      push(H.offered, w.offered / secs);
      push(H.useful, w.useful / secs);
      push(H.wasted, w.wasted / secs);
      push(H.cap, capNow());
      render();
      newWindow();
    }

    function setStat(id, text, tone) {
      const el = $(id);
      if (!el) return;
      el.querySelector('.stat-value').textContent = text;
      el.className = 'stat' + (tone ? ' stat-' + tone : '');
    }
    function avgLast(arr, n) {
      const s = arr.slice(-n);
      return s.length ? s.reduce((a, b) => a + b, 0) / s.length : 0;
    }
    function render() {
      const H = st.hist;
      const s0 = avgLast(H.succ[0], 4),
        s1 = avgLast(H.succ[1], 4);
      const tone = (v) => (v > 99 ? 'good' : v > 90 ? 'warn' : 'bad');
      setStat('#ro1-s0', s0.toFixed(1) + '%', tone(s0));
      setStat('#ro1-s1', s1.toFixed(1) + '%', tone(s1));
      const useful = avgLast(H.useful, 4),
        wasted = avgLast(H.wasted, 4),
        off = avgLast(H.offered, 4);
      setStat('#ro1-good', sim.fmt(Math.round(useful)), useful > 0.8 * Math.min(off, capNow() || 1) ? 'good' : 'warn');
      const wf = useful + wasted > 0 ? wasted / (useful + wasted) : 0;
      setStat('#ro1-waste', sim.pct(wf), wf < 0.05 ? 'good' : wf < 0.25 ? 'warn' : 'bad');
      const amp = st.w.freshAll > 0 ? st.w.attempts / st.w.freshAll : 1;
      setStat('#ro1-amp', amp.toFixed(2) + '×', amp < 1.15 ? 'good' : amp < 1.6 ? 'warn' : 'bad');
      const qs = st.queuedWork / (Number($('#ro1-cap').value) || 1);
      setStat('#ro1-q', qs.toFixed(2) + ' s', qs < 0.1 ? 'good' : qs < 1 ? 'warn' : 'bad');
      sim.lineChart($('#ro1-succ'), {
        series: TIERS.map((T, i) => ({ name: T.name, color: T.color, data: H.succ[i] })),
        yMax: 100,
        fmtY: (v) => v.toFixed(0) + '%',
      });
      sim.lineChart($('#ro1-lat'), {
        series: TIERS.map((T, i) => ({ name: T.name, color: T.color, data: H.lat[i] })),
        yMax: 3200,
        fmtY: (v) => v.toFixed(0),
      });
      sim.lineChart($('#ro1-work'), {
        series: [
          { name: 'offered', color: '#a78bfa', data: H.offered },
          { name: 'useful', color: '#22c55e', data: H.useful },
          { name: 'wasted', color: '#ef4444', data: H.wasted },
          { name: 'capacity', color: '#64748b', data: H.cap },
        ],
        fmtY: (v) => sim.fmt(Math.round(v)),
      });
    }

    $('#ro1-cap').addEventListener('input', () => ($('#ro1-cap-v').textContent = Number($('#ro1-cap').value).toLocaleString() + ' u/s'));
    $('#ro1-strat').addEventListener('change', () => {
      reset();
      log.log('Strategy → ' + $('#ro1-strat').selectedOptions[0].textContent, 'info');
    });
    $('#ro1-spike').addEventListener('click', () => {
      st.spikeUntil = st.t + 20;
      log.log(`t=${st.t.toFixed(1)}s ⚡ spike: demand ≈ 9,350 u/s for 20 s (≈${(9350 / (capNow() || 1)).toFixed(1)}× capacity). Think: concert ends + app push notification.`, 'warn');
    });
    $('#ro1-zone').addEventListener('click', () => {
      st.zoneUntil = st.t + 20;
      log.log(`t=${st.t.toFixed(1)}s 🔌 zone lost: capacity −33% for 20 s. Static rate limits still admit ${sim.fmt(RL[1] + RL[2] + RL[3])} u/s of T1–T3.`, 'warn');
    });
    $('#ro1-retry').addEventListener('change', () => log.log('Client retries ' + ($('#ro1-retry').checked ? 'ON (up to 3 attempts)' : 'OFF'), 'info'));
    $('#ro1-rbudget').addEventListener('change', () => log.log('Retry budget ' + ($('#ro1-rbudget').checked ? 'ON: retries ≤ 10% of base traffic per tier' : 'OFF'), 'info'));
    let paused = false;
    $('#ro1-pause').addEventListener('click', () => {
      paused = !paused;
      $('#ro1-pause').textContent = paused ? '▶ Resume' : '⏸ Pause';
    });
    $('#ro1-reset').addEventListener('click', reset);

    reset();
    for (let i = 0; i < 12; i++) tick();
    ctx.interval(() => {
      if (!paused) tick();
    }, 100);
  }

  /* ------------------------------------------------------------------ */
  P.lab2 = `
  <h2>Live lab: SLO burn-rate alerting</h2>
  ${c.lab(
    'Inject incidents into 30 days of traffic and see which alerts fire',
    `30 days × 1-minute resolution of the request-ride endpoint (~30K requests/min, background error rate ≈ 0.01% with noise).
    Inject incidents on chosen days, choose the SLO and which alert rules are enabled, then press <b>Play</b>. Every rule is evaluated
    every minute. <b>Try:</b> (1) a 3-minute 5% blip (≈0.7% of budget) — the naive threshold alert pages, burn-rate alerts correctly don't;
    (2) a 0.2% slow burn — only the 3-day ticket catches it, while it silently eats the budget; (3) a 20% outage — detection in
    ~1–3 min by the 14.4× page; (4) turn off "short window" and see the alert stay red long after the incident ended.`,
    `<div class="controls">
      <label>SLO <select id="ro2-slo">
        <option value="0.999">99.9%</option><option value="0.9995" selected>99.95%</option><option value="0.9999">99.99%</option></select></label>
      <label>Incident <select id="ro2-kind">
        <option value="fast">Outage: 20% errors for 30 min</option>
        <option value="med">Degradation: 2% errors for 6 h</option>
        <option value="slow">Slow burn: 0.2% errors for 3 days</option>
        <option value="blip">Blip: 5% errors for 3 min</option></select></label>
      <label>Day <input type="range" id="ro2-day" min="0" max="27" step="0.25" value="8"> <span class="control-val" id="ro2-day-v">day 8.00</span></label>
      <button class="btn btn-danger btn-sm" id="ro2-add">+ Inject</button>
      <button class="btn btn-ghost btn-sm" id="ro2-clear">Clear incidents</button>
    </div>
    <div class="controls">
      <label><input type="checkbox" id="ro2-r1" checked> page 14.4× (1h ∧ 5m)</label>
      <label><input type="checkbox" id="ro2-r2" checked> page 6× (6h ∧ 30m)</label>
      <label><input type="checkbox" id="ro2-r3" checked> ticket 1× (3d ∧ 6h)</label>
      <label><input type="checkbox" id="ro2-r4" checked> naive: error rate &gt; 1% over 5m</label>
      <label><input type="checkbox" id="ro2-short" checked> require short window</label>
      <button class="btn btn-primary btn-sm" id="ro2-play">▶ Play</button>
      <button class="btn btn-ghost btn-sm" id="ro2-end">⏭ Jump to end</button>
    </div>
    ${c.stats([
      { label: 'Day', value: '0', id: 'ro2-s-day' },
      { label: 'Error budget remaining', value: '100%', id: 'ro2-s-budget' },
      { label: 'Pages fired', value: '0', id: 'ro2-s-pages' },
      { label: 'Tickets fired', value: '0', id: 'ro2-s-tix' },
      { label: 'Naive alerts', value: '0', id: 'ro2-s-naive' },
    ])}
    <div class="small muted">Error rate per hour (max of minutes, log scale) · incidents shaded · ▲ page ▼ ticket ◆ naive</div>
    <canvas id="ro2-err" style="height:200px"></canvas>
    <div class="small muted">Error budget remaining (%) over the 30-day window</div>
    <canvas id="ro2-bud" style="height:150px"></canvas>
    <div class="ro-alerts" id="ro2-alerts"></div>`
  )}
  `;

  function lab2(root, ctx) {
    const $ = (s) => root.querySelector(s);
    const MIN = 30 * 24 * 60;
    const RPM = 30000;
    const KINDS = {
      fast: { rate: 0.2, dur: 30, label: '20% for 30 min' },
      med: { rate: 0.02, dur: 360, label: '2% for 6 h' },
      slow: { rate: 0.002, dur: 3 * 1440, label: '0.2% for 3 days' },
      blip: { rate: 0.05, dur: 3, label: '5% for 3 min' },
    };
    let incidents = [
      { start: 5 * 1440 + 600, kind: 'blip' },
      { start: 12 * 1440 + 1140, kind: 'fast' },
      { start: 19 * 1440, kind: 'slow' },
    ];
    let errs, reqs, pe, pr, events, cursor = MIN, playing = false;

    function build() {
      const rand = sim.rng(42);
      errs = new Float64Array(MIN);
      reqs = new Float64Array(MIN);
      for (let m = 0; m < MIN; m++) {
        const hour = (m / 60) % 24;
        const load = 0.55 + 0.45 * Math.max(0, Math.sin(((hour - 6) / 24) * 2 * Math.PI)) + 0.15 * Math.max(0, Math.sin(((hour - 15) / 24) * 4 * Math.PI));
        reqs[m] = Math.round(RPM * load * (0.95 + rand() * 0.1));
        let er = 0.0001 * (0.5 + rand());
        if (rand() < 0.002) er += 0.002 + rand() * 0.004; // tiny background blips
        incidents.forEach((inc) => {
          const k = KINDS[inc.kind];
          if (m >= inc.start && m < inc.start + k.dur) er += k.rate;
        });
        errs[m] = reqs[m] * Math.min(1, er);
      }
      pe = new Float64Array(MIN + 1);
      pr = new Float64Array(MIN + 1);
      for (let m = 0; m < MIN; m++) {
        pe[m + 1] = pe[m] + errs[m];
        pr[m + 1] = pr[m] + reqs[m];
      }
      evaluate();
    }
    const ratio = (m, w) => {
      const a = Math.max(0, m + 1 - w);
      const r = pr[m + 1] - pr[a];
      return r > 0 ? (pe[m + 1] - pe[a]) / r : 0;
    };

    function evaluate() {
      const slo = Number($('#ro2-slo').value);
      const allowed = 1 - slo;
      const useShort = $('#ro2-short').checked;
      const rules = [
        { id: 'r1', on: $('#ro2-r1').checked, sev: 'page', name: 'page 14.4× 1h/5m', L: 60, S: 5, k: 14.4 },
        { id: 'r2', on: $('#ro2-r2').checked, sev: 'page', name: 'page 6× 6h/30m', L: 360, S: 30, k: 6 },
        { id: 'r3', on: $('#ro2-r3').checked, sev: 'ticket', name: 'ticket 1× 3d/6h', L: 4320, S: 360, k: 1 },
        { id: 'r4', on: $('#ro2-r4').checked, sev: 'naive', name: 'naive >1% 5m', L: 5, S: 5, k: null },
      ];
      const totalAllowed = allowed * pr[MIN];
      events = [];
      rules.forEach((r) => {
        if (!r.on) return;
        let firing = false,
          ev = null;
        for (let m = 0; m < MIN; m++) {
          let cond;
          if (r.k == null) cond = ratio(m, 5) > 0.01;
          else cond = ratio(m, r.L) > r.k * allowed && (!useShort || ratio(m, r.S) > r.k * allowed);
          if (cond && !firing) {
            firing = true;
            ev = { rule: r, start: m, end: null, budgetUsed: pe[m + 1] / totalAllowed };
            events.push(ev);
          } else if (!cond && firing) {
            firing = false;
            ev.end = m;
          }
        }
      });
      events.sort((a, b) => a.start - b.start);
    }

    const dayStr = (m) => 'd' + Math.floor(m / 1440) + ' ' + String(Math.floor((m % 1440) / 60)).padStart(2, '0') + ':' + String(m % 60).padStart(2, '0');
    const durStr = (x) => (x < 60 ? x + ' min' : x < 2880 ? (x / 60).toFixed(1) + ' h' : (x / 1440).toFixed(1) + ' d');

    function setStat(id, text, tone) {
      const el = $(id);
      if (!el) return;
      el.querySelector('.stat-value').textContent = text;
      el.className = 'stat' + (tone ? ' stat-' + tone : '');
    }

    function draw() {
      const slo = Number($('#ro2-slo').value);
      const allowed = 1 - slo;
      const totalAllowed = allowed * pr[MIN];
      const H = Math.ceil(cursor / 60);
      const LOGMIN = -5; // 0.001%
      const errH = [],
        thr = [],
        bud = [];
      for (let h = 0; h < 720; h++) {
        if (h < H) {
          let mx = 0;
          for (let m = h * 60; m < Math.min(MIN, h * 60 + 60); m++) mx = Math.max(mx, errs[m] / reqs[m]);
          errH.push(Math.max(0, Math.log10(Math.max(mx, 1e-5)) - LOGMIN));
          bud.push(Math.max(-50, 100 * (1 - pe[Math.min(MIN, h * 60 + 60)] / totalAllowed)));
        }
        thr.push(Math.log10(allowed) - LOGMIN);
      }
      sim.lineChart($('#ro2-err'), {
        series: [
          { name: 'error rate', color: '#ef4444', data: errH.length ? errH : [0] },
          { name: 'SLO allowed rate (burn 1×)', color: '#64748b', data: thr },
        ],
        yMax: 5,
        fmtY: (v) => {
          const p = Math.pow(10, v + LOGMIN) * 100;
          return p >= 1 ? p.toFixed(0) + '%' : p >= 0.01 ? p.toFixed(2) + '%' : p.toFixed(3) + '%';
        },
      });
      // overlay incidents + alert markers
      const cv = $('#ro2-err');
      const g = cv && cv.getContext ? cv.getContext('2d') : null;
      if (g) {
        const w = cv.clientWidth || 600,
          h = cv.clientHeight || 200;
        const X = (m) => 48 + (m / MIN) * (w - 60);
        g.fillStyle = 'rgba(239,68,68,0.10)';
        incidents.forEach((inc) => {
          const k = KINDS[inc.kind];
          g.fillRect(X(inc.start), 22, Math.max(2, X(inc.start + k.dur) - X(inc.start)), h - 48);
        });
        g.font = '12px sans-serif';
        events.forEach((e) => {
          if (e.start > cursor) return;
          const col = e.rule.sev === 'page' ? '#f97316' : e.rule.sev === 'ticket' ? '#3b82f6' : '#a78bfa';
          g.fillStyle = col;
          const sym = e.rule.sev === 'page' ? '▲' : e.rule.sev === 'ticket' ? '▼' : '◆';
          const y = e.rule.sev === 'page' ? h - 30 : e.rule.sev === 'ticket' ? h - 42 : h - 54;
          g.fillText(sym, X(e.start) - 4, y);
        });
        g.strokeStyle = '#e2e8f0';
        g.beginPath();
        g.moveTo(X(cursor), 20);
        g.lineTo(X(cursor), h - 26);
        g.stroke();
      }
      const budData = bud.length ? bud : [100];
      sim.lineChart($('#ro2-bud'), {
        series: [{ name: 'budget remaining', color: '#22c55e', data: budData.concat(new Array(Math.max(0, 720 - budData.length)).fill(NaN)) }],
        yMax: 100,
        yMin: Math.min(0, ...budData),
        fmtY: (v) => v.toFixed(0) + '%',
      });
      // stats + list
      const remaining = 100 * (1 - pe[Math.min(MIN, cursor)] / totalAllowed);
      setStat('#ro2-s-day', (cursor / 1440).toFixed(1));
      setStat('#ro2-s-budget', remaining.toFixed(1) + '%', remaining > 50 ? 'good' : remaining > 0 ? 'warn' : 'bad');
      const seen = events.filter((e) => e.start <= cursor);
      const pages = seen.filter((e) => e.rule.sev === 'page').length;
      const tix = seen.filter((e) => e.rule.sev === 'ticket').length;
      const naive = seen.filter((e) => e.rule.sev === 'naive').length;
      setStat('#ro2-s-pages', String(pages), pages ? 'warn' : 'good');
      setStat('#ro2-s-tix', String(tix));
      setStat('#ro2-s-naive', String(naive), naive > pages ? 'bad' : '');
      const lines = seen.map((e) => {
        const inc = incidents
          .filter((i) => e.start >= i.start - 5 && e.start <= i.start + KINDS[i.kind].dur + 4320)
          .sort((a, b) => b.start - a.start)[0];
        const det = inc ? `detected ${durStr(e.start - inc.start)} after start of "${KINDS[inc.kind].label}"` : 'no injected incident (background noise)';
        const res = e.end != null && e.end <= cursor ? `resolved ${dayStr(e.end)} (open ${durStr(e.end - e.start)})` : 'still firing';
        const col = e.rule.sev === 'page' ? '#f97316' : e.rule.sev === 'ticket' ? '#60a5fa' : '#a78bfa';
        return `<div style="color:${col}">${dayStr(e.start)} · ${e.rule.name} · ${det} · budget used so far ${(100 * e.budgetUsed).toFixed(1)}% · ${res}</div>`;
      });
      $('#ro2-alerts').innerHTML = lines.length ? lines.join('') : '<div class="muted">No alerts yet.</div>';
    }

    function rebuild() {
      build();
      draw();
    }
    $('#ro2-day').addEventListener('input', () => ($('#ro2-day-v').textContent = 'day ' + Number($('#ro2-day').value).toFixed(2)));
    $('#ro2-add').addEventListener('click', () => {
      incidents.push({ start: Math.round(Number($('#ro2-day').value) * 1440), kind: $('#ro2-kind').value });
      rebuild();
    });
    $('#ro2-clear').addEventListener('click', () => {
      incidents = [];
      rebuild();
    });
    ['#ro2-slo', '#ro2-r1', '#ro2-r2', '#ro2-r3', '#ro2-r4', '#ro2-short'].forEach((s) =>
      $(s).addEventListener('change', () => {
        evaluate();
        draw();
      })
    );
    $('#ro2-play').addEventListener('click', () => {
      cursor = 0;
      playing = true;
    });
    $('#ro2-end').addEventListener('click', () => {
      playing = false;
      cursor = MIN;
      draw();
    });
    ctx.interval(() => {
      if (!playing) return;
      cursor = Math.min(MIN, cursor + 240);
      if (cursor >= MIN) playing = false;
      draw();
    }, 60);
    rebuild();
  }

  /* ------------------------------------------------------------------ */
  P.lab3 = `
  <h2>Live lab: trace waterfall & critical path</h2>
  ${c.lab(
    'Explore a synthetic Jaeger-style trace of "request ride"',
    `A synthetic trace (illustrative services and timings, not Uber's real call graph). Bars are positioned by start time; the
    <span style="color:#f97316">orange-outlined</span> spans form the <b>critical path</b> — the chain that determines end-to-end latency.
    Click a span to see its attributes. <b>Try:</b> (1) inject +300 ms into <i>surge.GetMultiplier</i> vs into
    <i>fraud.Score</i> — only one of them is on the critical path; (2) make <i>routing.Route</i> slow, then enable the ETA timeout +
    fallback; (3) move payment pre-auth off the critical path; (4) make the fraud call sequential (a common junior design).`,
    `<div class="controls">
      <label>Span <select id="ro3-span"></select></label>
      <label>Inject latency <input type="range" id="ro3-inj" min="0" max="800" step="10" value="0"> <span class="control-val" id="ro3-inj-v">+0 ms</span></label>
      <label><input type="checkbox" id="ro3-eta"> ETA client timeout 120 ms → heuristic fallback</label>
      <label><input type="checkbox" id="ro3-async"> payment pre-auth async (off critical path)</label>
      <label><input type="checkbox" id="ro3-seq"> fraud.Score sequential after pricing</label>
      <button class="btn btn-ghost btn-sm" id="ro3-reset">⟲ Reset</button>
    </div>
    ${c.stats([
      { label: 'End-to-end latency', value: '–', id: 'ro3-s-total' },
      { label: 'Latency budget (p99 target 600 ms)', value: '–', id: 'ro3-s-budget' },
      { label: 'Spans on critical path', value: '–', id: 'ro3-s-crit' },
      { label: 'Self time of slowest span', value: '–', id: 'ro3-s-slow' },
    ])}
    <div class="grid-2" style="grid-template-columns:2fr 1fr">
      <div class="ro-wf" id="ro3-wf"></div>
      <div class="ro-attrs" id="ro3-attrs">Click a span…</div>
    </div>
    <canvas id="ro3-cp" style="height:120px"></canvas>
    <div class="small muted">Self time per service on the critical path (ms) — where to spend optimisation effort.</div>`
  )}
  `;

  function lab3(root, ctx) {
    const $ = (s) => root.querySelector(s);
    const SVC_COL = {
      edge: '#64748b', 'rider-api': '#3b82f6', auth: '#14b8a6', pricing: '#a78bfa', surge: '#ec4899', eta: '#eab308', routing: '#f59e0b',
      fraud: '#ef4444', featurestore: '#f97316', trip: '#22c55e', dispatch: '#06b6d4', supply: '#84cc16', matching: '#0ea5e9', push: '#8b5cf6', payments: '#10b981', psp: '#475569',
    };
    // node: {id, svc, op, self:[pre,post], groups:[[children...]...], attrs}
    function N(id, svc, op, pre, post, groups, attrs) {
      return { id, svc, op, pre, post, groups: groups || [], attrs: attrs || {} };
    }
    function buildTree(opt) {
      const routing = N('routing', 'routing', 'routing.Route', 18, 0, [], { 'graph.partition': 'sao-paulo-03', 'algo': 'CH (contraction hierarchies)', 'traffic.model': 'live+historical' });
      const eta = N('eta', 'eta', 'eta.Estimate', 2, 1, [[routing]], { 'rpc.system': 'grpc', 'peer.service': 'routing', 'timeout.ms': opt.eta ? 120 : 1000 });
      const surge = N('surge', 'surge', 'surge.GetMultiplier', 6, 0, [], { 'db.system': 'redis', 'h3.res': 7, 'cache.hit': true });
      const pricing = N('pricing', 'pricing', 'pricing.GetQuote', 3, 2, [[surge, eta]], { 'product': 'UberX', 'currency': 'BRL' });
      const fs = N('fs', 'featurestore', 'featurestore.GetOnline', 4, 0, [], { 'features': 42, 'store': 'cassandra-like KV', 'p99.ms': 8 });
      const fraud = N('fraud', 'fraud', 'fraud.Score', 2, 6, [[fs]], { 'model': 'gbdt-risk-v37', 'decision': 'allow', 'score': 0.07 });
      const auth = N('auth', 'auth', 'auth.ValidateToken', 4, 0, [], { 'cache.hit': true, 'token.type': 'OAuth2 access', 'note': 'local JWT verify; network only on cache miss' });
      const trip = N('trip', 'trip', 'trip.Create', 2, 0, [[N('docstore', 'trip', 'docstore.Insert', 8, 0, [], { 'db.system': 'MySQL-backed doc store', 'shard': 'trip-117', 'idempotency_key': 'req-7f3a…' })]], { 'trip.state': 'REQUESTED' });
      const supply = N('supply', 'supply', 'supply.QueryNearby', 7, 0, [], { 'h3.k_ring': 2, 'candidates': 38, 'index': 'in-memory H3 cells' });
      const match = N('match', 'matching', 'matching.Solve', 15, 0, [], { 'batch.window.ms': 'n/a (single)', 'solver': 'greedy + ETA rank', 'candidates': 12 });
      const etaB = N('etab', 'eta', 'eta.Batch', 2, 1, [[N('routingb', 'routing', 'routing.BatchMatrix', 22, 0, [], { 'origins': 12, 'destinations': 1 })]], { 'pairs': 12 });
      const push = N('push', 'push', 'push.SendOffer', 12, 0, [], { 'channel': 'persistent conn (driver app)', 'ack': 'async', 'note': 'offer delivered; accept arrives later' });
      const dispatch = N('dispatch', 'dispatch', 'dispatch.Match', 2, 2, [[supply], [etaB], [match], [push]], { 'city.id': 'sao-paulo', 'criticality': 'T1' });
      const psp = N('psp', 'psp', 'psp.Authorize', 180, 0, [], { 'peer': 'external PSP', 'amount.hold': 'BRL 38.00', 'note': 'third-party latency, highly variable' });
      const pay = N('pay', 'payments', 'payments.PreAuthorize', 3, 2, [[psp]], { 'method': 'card', 'idempotency_key': 'trip-…-auth' });
      const riderGroups = [[auth], opt.seq ? [pricing] : [pricing, fraud]];
      if (opt.seq) riderGroups.push([fraud]);
      riderGroups.push([trip]);
      riderGroups.push(opt.async ? [dispatch] : [dispatch, pay]);
      const rider = N('rider', 'rider-api', 'rider-api.RequestRide', 2, 3, riderGroups, { 'user.tier': 'standard', 'app.version': '4.512', 'city.id': 'sao-paulo' });
      const root = N('edge', 'edge', 'POST /v1/rides/request', 3, 2, [[rider]], { 'http.method': 'POST', 'http.status': 202, 'criticality': 'T1', 'deadline.ms': 3000, 'trace.sampled': 'tail (slow)' });
      return { root, asyncSpan: opt.async ? pay : null };
    }

    let sel = 'edge';
    function layout(opt) {
      const { root, asyncSpan } = buildTree(opt);
      const rows = [];
      const inj = Number($('#ro3-inj').value);
      const target = $('#ro3-span').value;
      function lay(n, start, depth) {
        n.depth = depth;
        n.start = start;
        n.extra = n.id === target ? inj : 0;
        rows.push(n);
        let t = start + n.pre + n.extra;
        n.groups.forEach((g) => {
          let gEnd = t;
          g.forEach((ch) => {
            lay(ch, t, depth + 1);
            gEnd = Math.max(gEnd, ch.end);
          });
          g.end = gEnd;
          t = gEnd;
        });
        n.end = t + n.post;
        if (n.id === 'eta' && opt.eta && n.end - n.start > 120) {
          n.end = n.start + 120;
          n.fallback = true;
          n.groups.forEach((g) => g.forEach((ch) => (ch.cut = true)));
        }
        n.dur = n.end - n.start;
      }
      lay(root, 0, 0);
      // re-layout parents after ETA fallback: recompute ends bottom-up
      function fix(n) {
        let t = n.start + n.pre + n.extra;
        n.groups.forEach((g) => {
          let gEnd = t;
          g.forEach((ch) => {
            if (ch.start !== t) shift(ch, t - ch.start);
            fix(ch);
            gEnd = Math.max(gEnd, ch.end);
          });
          g.end = gEnd;
          t = gEnd;
        });
        if (!(n.id === 'eta' && n.fallback)) n.end = t + n.post;
        n.dur = n.end - n.start;
      }
      function shift(n, d) {
        n.start += d;
        n.end += d;
        n.groups.forEach((g) => g.forEach((ch) => shift(ch, d)));
      }
      fix(root);
      if (asyncSpan) {
        lay(asyncSpan, root.groups[0][0].start + 30, 2);
        asyncSpan.async = true;
      }
      // critical path
      function crit(n) {
        n.crit = true;
        n.groups.forEach((g) => {
          let best = null;
          g.forEach((ch) => {
            if (!best || ch.end > best.end) best = ch;
          });
          if (best && !(n.fallback && best.cut)) crit(best);
        });
      }
      crit(root);
      return { root, rows };
    }

    function render() {
      const opt = { eta: $('#ro3-eta').checked, async: $('#ro3-async').checked, seq: $('#ro3-seq').checked };
      const { root, rows } = layout(opt);
      const total = root.dur;
      const span = Math.max(total, ...rows.map((r) => r.end));
      $('#ro3-wf').innerHTML = rows
        .map((r) => {
          const left = (100 * r.start) / span;
          const width = Math.max(0.4, (100 * r.dur) / span);
          const cls = 'ro-bar' + (r.crit ? ' crit' : '') + (r.fallback ? ' fb' : '');
          const op = r.async ? r.op + ' (async, follows-from)' : r.cut ? r.op + ' (abandoned by timeout)' : r.op;
          return `<div class="ro-row${r.id === sel ? ' sel' : ''}" data-id="${r.id}">
            <div class="ro-name" style="padding-left:${r.depth * 12}px">${r.crit ? '● ' : '○ '}${op}</div>
            <div class="ro-track"><div class="${cls}" style="left:${left}%;width:${width}%;background:${SVC_COL[r.svc] || '#3b82f6'};${r.cut || r.async ? 'opacity:.4' : ''}"></div></div>
            <div class="ro-dur">${r.dur.toFixed(0)} ms</div></div>`;
        })
        .join('');
      $('#ro3-wf').querySelectorAll('.ro-row').forEach((el) =>
        el.addEventListener('click', () => {
          sel = el.dataset.id;
          render();
        })
      );
      const s = rows.find((r) => r.id === sel) || root;
      const attrs = Object.assign(
        {
          'span.name': s.op,
          service: s.svc,
          'start.offset.ms': s.start.toFixed(1),
          'duration.ms': s.dur.toFixed(1),
          'self.ms (pre+post+injected)': (s.pre + s.post + s.extra).toFixed(1),
          'critical.path': !!s.crit,
          'trace.id': '4bf92f3577b34da6a3ce929d0e0e4736',
          'span.kind': s.id === 'edge' ? 'server' : 'client/server pair',
        },
        s.fallback ? { 'fallback.eta': 'heuristic (haversine × city speed)', 'error': 'deadline exceeded (handled)' } : {},
        s.extra ? { 'injected.latency.ms': s.extra } : {},
        s.attrs
      );
      $('#ro3-attrs').textContent = Object.entries(attrs)
        .map(([k, v]) => k + ' = ' + v)
        .join('\n');
      const setStat = (id, text, tone) => {
        const el = $(id);
        el.querySelector('.stat-value').textContent = text;
        el.className = 'stat' + (tone ? ' stat-' + tone : '');
      };
      setStat('#ro3-s-total', total.toFixed(0) + ' ms', total < 300 ? 'good' : total < 600 ? 'warn' : 'bad');
      setStat('#ro3-s-budget', total <= 600 ? 'within (' + (600 - total).toFixed(0) + ' ms left)' : 'blown by ' + (total - 600).toFixed(0) + ' ms', total <= 600 ? 'good' : 'bad');
      const critRows = rows.filter((r) => r.crit);
      setStat('#ro3-s-crit', String(critRows.length));
      const slow = rows.slice().sort((a, b) => b.pre + b.post + b.extra - (a.pre + a.post + a.extra))[0];
      setStat('#ro3-s-slow', slow.op.split('.').slice(-1)[0] + ' ' + (slow.pre + slow.post + slow.extra).toFixed(0) + ' ms');
      const agg = {};
      critRows.forEach((r) => {
        const self = r.fallback ? r.dur : r.pre + r.post + r.extra;
        agg[r.svc] = (agg[r.svc] || 0) + self;
      });
      const keys = Object.keys(agg);
      sim.barChart($('#ro3-cp'), { labels: keys, values: keys.map((k) => agg[k]), colors: keys.map((k) => SVC_COL[k]), fmt: (v) => v.toFixed(0) });
    }

    const opts = ['edge', 'rider', 'auth', 'pricing', 'surge', 'eta', 'routing', 'fraud', 'fs', 'trip', 'docstore', 'dispatch', 'supply', 'etab', 'routingb', 'match', 'push', 'pay', 'psp'];
    const names = { edge: 'edge gateway', rider: 'rider-api', fs: 'featurestore.GetOnline', etab: 'eta.Batch', routingb: 'routing.BatchMatrix', pay: 'payments.PreAuthorize', psp: 'psp.Authorize', match: 'matching.Solve', supply: 'supply.QueryNearby', docstore: 'docstore.Insert', surge: 'surge.GetMultiplier', eta: 'eta.Estimate', routing: 'routing.Route', fraud: 'fraud.Score', auth: 'auth.ValidateToken', pricing: 'pricing.GetQuote', trip: 'trip.Create', dispatch: 'dispatch.Match', push: 'push.SendOffer' };
    $('#ro3-span').innerHTML = opts.map((o) => `<option value="${o}"${o === 'routing' ? ' selected' : ''}>${names[o] || o}</option>`).join('');
    $('#ro3-inj').addEventListener('input', () => {
      $('#ro3-inj-v').textContent = '+' + $('#ro3-inj').value + ' ms';
      render();
    });
    ['#ro3-span', '#ro3-eta', '#ro3-async', '#ro3-seq'].forEach((s) => $(s).addEventListener('change', render));
    $('#ro3-reset').addEventListener('click', () => {
      $('#ro3-inj').value = 0;
      $('#ro3-inj-v').textContent = '+0 ms';
      $('#ro3-eta').checked = $('#ro3-async').checked = $('#ro3-seq').checked = false;
      sel = 'edge';
      render();
    });
    render();
    void ctx;
  }

  /* ------------------------------------------------------------------ */
  P.scenarios = `
  <h2>Things that break: Problem → Solution</h2>
  ${c.scenario({
    title: 'Nearby-cars polling floods the system during an outage',
    severity: 'critical',
    context: `A 6-minute dispatch-store incident in one region. When it recovers, ~3M rider apps that were stuck on the map screen
    resume polling "nearby cars" every 4 s, plus each app retries the failed polls, plus users force-quit and reopen (cold start =
    5–8 API calls). The nearby-cars endpoint, normally 1.5K rps per cluster, arrives at 8–10× and shares workers and the supply-index
    read path with ride requests.`,
    symptoms: [
      'Recovery "fails": error rate drops for 30 s, then climbs again — a second outage caused by the recovery',
      'Supply-index read p99 10× normal; ride-request (T1) timeouts even though T1 volume is normal',
      'Edge shows a synchronized sawtooth: clients retrying on the same fixed interval',
    ],
    rootCause: `Best-effort traffic shares capacity with critical traffic, there is no criticality-aware shedding, and clients
    poll on fixed, synchronised timers with immediate retries — a reconnect/thundering-herd after recovery.`,
    impact: 'Outage extended from 6 to 25 minutes; matching unavailable in the region; drivers see no offers.',
    solutions: [
      {
        name: 'Shed by criticality at the edge',
        how: `Edge tags each request with a tier (route table: <code>GET /nearby → T3</code>). Under overload (CoDel state or CPU &gt;
        85%), T3 is rejected first with <code>429 + Retry-After: 20</code>; T0/T1 keep their reserved concurrency. The app keeps
        showing the last car positions (stale is fine for a map).`,
        code: { lang: 'yaml', title: 'edge route criticality (illustrative)', code: `
routes:
  - match: "POST /v1/rides/request"   { tier: T1, reserved_concurrency: 40% }
  - match: "POST /v1/trips/*/events"  { tier: T0, reserved_concurrency: 25% }
  - match: "GET /v1/estimates"        { tier: T2 }
  - match: "GET /v1/nearby-vehicles"  { tier: T3, shed_first: true, overload_response: { status: 429, retry_after_s: 20 } }` },
        pros: ['Protects revenue-critical paths automatically', 'Cheap rejection (&lt; 1 ms) vs full processing'],
        cons: ['Needs a correct, maintained route → tier map', 'Bad tiering (everything T0) defeats it'],
        when: 'Always — this is the baseline.',
      },
      {
        name: 'Server-driven client behaviour',
        how: `Poll interval is returned by the server (<code>next_poll_ms</code>), increased to 15–30 s under load; clients add
        ±20% jitter; retries use exponential backoff with full jitter and honour <code>Retry-After</code>; on reconnect,
        clients wait a random 0–10 s before the first call. Prefer push (existing persistent connection) for car positions while
        on the map.`,
        pros: ['Removes synchronisation and amplification at the source', 'Can be tuned without an app release'],
        cons: ['Old app versions don\'t obey — need a kill-switch at the edge for them'],
        when: 'Any high-fanout mobile client.',
      },
      {
        name: 'Gradual recovery (traffic ramp)',
        how: 'After an incident, re-admit traffic in steps (10% → 25% → 50% → 100% over a few minutes) using edge admission percentages, while caches warm.',
        pros: ['Prevents recovery-induced second outages'],
        cons: ['Slightly longer partial unavailability for low tiers'],
        when: 'Recovering from any outage &gt; 1–2 minutes.',
      },
    ],
    takeaway: 'Best-effort traffic must never be able to starve critical traffic — enforce it with tiers at the edge, not with hope.',
  })}
  ${c.scenario({
    title: 'Retry storm across 5 service layers',
    severity: 'critical',
    context: `Call chain: app → edge → rider-api → dispatch → supply → supply-store. Every layer has "retry 3 times on error".
    supply-store degrades (one shard slow).`,
    symptoms: [
      'supply-store QPS goes from 20K to 400K+ while user traffic is flat',
      'Traces show the same logical request with dozens of attempt spans at the bottom layer',
      'Every layer\'s CPU rises; the slow shard becomes a dead shard',
    ],
    rootCause: `Retries multiply per layer: 4 attempts per layer across 4 retrying layers = 4⁴ = 256× load on the bottom service at
    full failure (3⁴ = 81× with 3 attempts). Retries also ignore the remaining deadline, so most retried work is already useless.`,
    impact: 'A partial slowdown of one shard becomes a regional outage.',
    solutions: [
      {
        name: 'Retry at one layer only + retry budgets',
        how: `Only the layer closest to the failure (or only the edge/client) retries. Every client library enforces a retry budget:
        retries ≤ 10% of requests over a sliding window (as in Finagle / gRPC retry throttling). Mark "retry exhausted, don't retry"
        in the error so upstream layers propagate rather than retry.`,
        code: { lang: 'json', title: 'gRPC service config (retry throttling)', code: `
{
  "methodConfig": [{
    "name": [{ "service": "supply.SupplyService" }],
    "retryPolicy": { "maxAttempts": 2, "initialBackoff": "0.02s", "maxBackoff": "0.2s",
                     "backoffMultiplier": 2, "retryableStatusCodes": ["UNAVAILABLE"] }
  }],
  "retryThrottling": { "maxTokens": 10, "tokenRatio": 0.1 }
}` },
        pros: ['Bounds amplification to ~1.1× at each hop', 'Simple to roll out via shared RPC library'],
        cons: ['Lower success for genuinely transient blips — acceptable'],
        when: 'Default for every RPC client.',
      },
      {
        name: 'Deadline propagation',
        how: 'Pass the absolute deadline (gRPC deadline / header). Each layer skips work and retries when remaining budget &lt; expected latency; servers drop queued requests whose deadline already passed.',
        pros: ['Eliminates work for abandoned requests'],
        cons: ['Requires clock-skew-tolerant implementation (use relative timeouts per hop)'],
        when: 'All synchronous call chains deeper than 2.',
      },
      {
        name: 'Circuit breaker + hedging discipline',
        how: 'Breakers on the caller open when error rate &gt; 50% over 10 s and fail fast; hedged requests (send a 2nd copy after p95) only for idempotent reads and counted against the retry budget.',
        pros: ['Gives the dependency room to recover'],
        cons: ['Mis-tuned breakers flap; per-host vs per-cluster scope matters'],
        when: 'Dependencies with known failure modes.',
      },
    ],
    takeaway: 'Retries are a load multiplier. Budget them, propagate deadlines, and retry at exactly one layer.',
  })}
  ${c.scenario({
    title: 'Metrics cardinality explosion (tagging by trip_id) kills the metrics cluster',
    severity: 'high',
    context: `A team adds <code>trip_id</code> as a tag on <code>trip_state_transition_latency</code> "to debug one city". At ~1M+
    new trips/hour globally (estimate) with 6 transitions each, the metric creates millions of new series per hour.`,
    symptoms: [
      'Metrics ingestion lag grows to minutes; dashboards for <i>all</i> teams go blank or stale',
      'Aggregator/TSDB memory spikes, index sizes explode, queries time out',
      'Alerting evaluates on missing data — pages stop firing (silent failure!)',
    ],
    rootCause: 'Unbounded tag values; no per-team cardinality quota; shared metrics cluster with no isolation.',
    impact: 'Observability blackout for the whole company, during which a real incident would be undetected.',
    solutions: [
      {
        name: 'Ingestion guardrails',
        how: 'Deny-list ID-like tags, per-metric and per-service series quotas, new-series-rate limits; on violation drop the tag (not the metric) and notify the owner.',
        pros: ['Contains blast radius to the offending team'],
        cons: ['Needs a sane escalation path for legitimate high-cardinality needs'],
        when: 'Every shared metrics platform.',
      },
      {
        name: 'Use the right signal',
        how: 'Per-entity questions ("what happened to trip X?") belong in traces/logs/events (trip events in Kafka → OLAP store). Metrics keep aggregates; exemplars link to trace IDs.',
        pros: ['Each store does what it\'s good at'],
        cons: ['Engineers must learn when to use which'],
        when: 'Designing instrumentation.',
      },
      {
        name: 'Alert on missing data',
        how: 'Treat "no data" as alerting state for critical SLO alerts; have a meta-monitor (independent, minimal stack) watching ingestion lag of the metrics platform itself.',
        pros: ['Turns silent failure into a page'],
        cons: ['Noise if ingestion is flaky'],
        when: 'Tier-0 alerts.',
      },
    ],
    takeaway: 'Cardinality is the cost model of metrics. IDs go in traces and logs, never in metric tags.',
  })}
  ${c.scenario({
    title: 'Bad config pushed globally',
    severity: 'critical',
    context: `A dynamic-config change sets <code>dispatch.max_candidates = 0</code> (a typo for 60) and is pushed to all regions at once
    — configs bypass the code deploy pipeline "because they are just config".`,
    symptoms: [
      'Match rate drops to ~0 in every city within 60 s; error rate barely moves (requests "succeed" with no match)',
      'Only the business-metric alert (trips started vs last week) fires',
    ],
    rootCause: 'Config is code but had none of the safety of code: no validation, no staging, no canary, global blast radius.',
    impact: 'Global outage of matching; every region simultaneously — multi-region gives zero protection.',
    solutions: [
      {
        name: 'Config goes through the same progressive rollout as code',
        how: 'Schema + semantic validation in CI (range checks), then canary: 1 city → 1 cell → 1 region → all, with automated analysis of SLIs and business metrics at each stage and automatic rollback.',
        code: { lang: 'yaml', title: 'config schema + rollout (illustrative)', code: `
dispatch.max_candidates:
  type: int
  range: [10, 200]          # 0 rejected at commit time
  rollout:
    stages: [ {cities: [canary-city-1]}, {cells: 1}, {regions: [sa-east]}, {regions: all} ]
    bake_minutes: 15
    guard_metrics: [match_rate, request_ride_success, p99_dispatch_latency]
    auto_rollback: true` },
        pros: ['Turns global outages into one-city blips'],
        cons: ['Slower config changes; emergency path needed (with two-person review)'],
        when: 'All production config, feature flags, and data pushes (e.g. map data, models).',
      },
      {
        name: 'Last-known-good fallback in clients of config',
        how: 'Services validate config on load and keep the last-known-good version if the new one fails validation or causes a crash loop.',
        pros: ['Defence in depth'],
        cons: ['Semantically valid but harmful values still pass'],
        when: 'Config libraries.',
      },
    ],
    takeaway: 'Multi-region protects against infrastructure failure, not against your own global changes. Stage every change.',
  })}
  ${c.scenario({
    title: 'Slow dependency (ETA) causes thread-pool exhaustion in matching',
    severity: 'high',
    context: `Matching calls ETA for each candidate batch using a shared 200-thread pool with a 2 s timeout. Routing gets slow (p50
    40 ms → 1.5 s) after a map-data push.`,
    symptoms: [
      'Matching pool 100% busy; requests that don\'t even need ETA (cancel, status) time out',
      'Matching CPU is low (threads are blocked, not working) — classic sign of resource exhaustion by waiting',
      'Little\'s law: 200 threads ÷ 1.5 s = 133 rps max, while demand is 2K rps',
    ],
    rootCause: 'No bulkhead (shared pool), timeout far above the caller\'s latency budget, and no fallback for ETA.',
    impact: 'An ETA degradation becomes a matching outage.',
    solutions: [
      {
        name: 'Bulkhead + tight timeout + fallback',
        how: `Dedicated, bounded pool/semaphore for ETA calls (e.g. 64, no waiting queue); timeout derived from budget (p99 of ETA
        ×1.5 ≈ 120 ms); on timeout/breaker-open, fall back to a heuristic ETA (haversine distance × city speed profile) and mark
        the match as "degraded" for analytics. Try it in Lab 3.`,
        code: { lang: 'java', title: 'Resilience4j-style bulkhead + timeout + fallback', code: `
Bulkhead eta = Bulkhead.of("eta", BulkheadConfig.custom()
    .maxConcurrentCalls(64).maxWaitDuration(Duration.ZERO).build());
TimeLimiter tl = TimeLimiter.of(Duration.ofMillis(120));
CircuitBreaker cb = CircuitBreaker.ofDefaults("eta");

Supplier<CompletionStage<Etas>> call =
    Bulkhead.decorateCompletionStage(eta, () -> etaClient.batch(candidates));
Etas etas = Decorators.ofCompletionStage(call)
    .withTimeLimiter(tl, scheduler)
    .withCircuitBreaker(cb)
    .withFallback(t -> Etas.heuristic(candidates, citySpeedProfile))
    .get().toCompletableFuture().join();` },
        pros: ['Failure of ETA degrades match quality instead of availability'],
        cons: ['Heuristic ETAs → slightly worse matches; must be monitored'],
        when: 'Every non-essential-for-correctness dependency on the critical path.',
      },
      {
        name: 'Async / non-blocking I/O',
        how: 'Event-loop or virtual threads make waiting cheap, but you still need concurrency limits — otherwise you exhaust memory or the dependency instead of threads.',
        pros: ['Removes thread exhaustion as a failure mode'],
        cons: ['Doesn\'t remove the need for timeouts/limits'],
        when: 'High-fanout services.',
      },
    ],
    takeaway: 'A slow dependency is worse than a dead one. Bound concurrency per dependency and make the timeout fit the caller\'s budget.',
  })}
  `;

  /* ------------------------------------------------------------------ */
  P.hard = `
  <h2>Staff-level hard questions</h2>
  ${c.details(
    'Q1. Your request-ride SLO is 99.95%. The payments team\'s PSP has 99.9% availability. How can request-ride meet its SLO?',
    `<p>By <b>not putting the PSP on the synchronous critical path of the SLI</b>. Availability multiplies for serial hard
    dependencies: 0.9995 target cannot sit on top of a 0.999 dependency. Options: (1) pre-authorize asynchronously after the
    match (Lab 3 toggle) and treat failure as a retriable background task with a business policy (allow trip for trusted riders,
    require another method for risky ones); (2) multi-PSP routing with failover — two independent 99.9% PSPs give ≈ 99.9999% if
    failures are independent (they aren't fully: shared card networks); (3) define the SLI so that "request accepted, payment
    pending" is a good event. The staff point: <b>SLOs drive architecture</b> — you discover which dependencies must be soft.</p>`
  )}
  ${c.details(
    'Q2. Design a distributed rate limiter for 5M rps at the edge with per-user and per-city limits. Where does the state live?',
    `<p>Two layers. <b>Local token buckets</b> in each edge node for per-connection/per-IP limits (no coordination; fast).
    For per-user limits, route by user (consistent hashing on user_id at the L7 layer) so one node owns a user's bucket — again
    local. For <b>global per-city or per-API-key quotas</b> that span nodes: each node gets a lease of tokens from a quota
    service (e.g. 1/N of the budget, rebalanced every 1–5 s based on observed demand). Avoid a Redis INCR on every request at 5M
    rps (that's a 5M-ops/s Redis cluster on the hot path and a new SPOF); if you use Redis, use it for <i>lease refills</i>, not per
    request. Accept approximate enforcement (±5–10%) — the goal is protection, not billing. Fail <b>open</b> if the quota service
    is unreachable (with local conservative defaults), because a limiter outage must not become a product outage.</p>`
  )}
  ${c.details(
    'Q3. Why can adding capacity make an overload incident worse, and what do you do instead?',
    `<p>Autoscaling takes minutes (scheduling, image pull, JVM warm-up, cache warm-up, connection establishment). New instances
    arrive cold and each opens connections to databases → connection storms on the DB, which is often the real bottleneck.
    Meanwhile the queue built up during the delay is serviced first, wasting the new capacity on abandoned requests. Do instead:
    shed immediately (seconds), then scale; keep warm headroom for the top tiers; use connection pooling proxies; pre-scale for
    known peaks (NYE, concerts) using forecasts.</p>`
  )}
  ${c.details(
    'Q4. How do you choose timeouts for a 5-hop call chain with a 3 s end-to-end budget?',
    `<p>Top-down from the budget, not bottom-up from defaults: edge 3 s; rider-api gets remaining − its own p99 work; each downstream
    call timeout ≈ dependency's p99.9 × 1.2–1.5 (so retries are rare and possible), and the sum along the critical path, including
    one retry where allowed, must fit. Propagate the absolute deadline so a hop with 40 ms left doesn't start a 100 ms call. Review
    timeouts in CI against measured latency (scenario: a 2 s timeout to a 40 ms dependency is a bug). Inner timeouts must always
    be shorter than outer ones, otherwise the outer layer gives up while inner work continues (wasted work + retries).</p>`
  )}
  ${c.details(
    'Q5. Priority shedding starves tier-3 forever during a long incident. Is that OK?',
    `<p>Partly. Strict priority is right during acute overload, but prolonged starvation has costs: nearby-cars is how riders
    decide to request (demand signal), and fare estimates drive conversion. Mitigations: <b>weighted fair queuing</b> with a small
    guaranteed share (e.g. 5%) for low tiers; degrade low tiers to cheaper versions (cached car positions per H3 cell, cached
    fare quotes) rather than rejecting; client-side caching. Make the policy explicit in the degradation ladder so the incident
    commander can choose.</p>`
  )}
  ${c.details(
    'Q6. Your error-rate SLO looks perfect but riders complain. What is your SLI missing?',
    `<p>Typical gaps: (1) failures before the server (DNS/TLS/edge/mobile network) — add client-side beacons; (2) "successful"
    responses with bad content: no match found while drivers were available, wrong ETAs, stale locations — add correctness SLIs
    (match rate vs supply, ETA error, location freshness); (3) latency hidden by averages — use percentiles per city; (4)
    aggregation hides small cities — a 100% outage in a city with 0.2% of traffic doesn't move a global SLI, so compute SLIs per
    city/cell and alert on the worst.</p>`
  )}
  ${c.details(
    'Q7. How do you make "auto-rollback on SLO burn" safe? What can go wrong?',
    `<p>Rollback must itself be safe: (a) the previous version must be forward-compatible with any data/schema written by the new one
    (expand → migrate → contract); (b) attribute the burn to the change — compare canary vs baseline cohorts in the same cities at
    the same time (not before/after), with statistical tests on SLIs; (c) avoid rolling back during an unrelated regional incident
    (both cohorts degrade equally → no rollback); (d) rate-limit automation and page a human after N automatic actions; (e)
    rollbacks of config and ML models are as important as binaries.</p>`
  )}
  ${c.details(
    'Q8. How would you run chaos experiments on a system that moves real people and money?',
    `<p>Start with hypotheses and a blast-radius budget: staging → production with synthetic traffic → one service instance → one
    cell/city at low-traffic hours → wider. Always have an automatic abort tied to SLIs. Prefer injecting at the RPC library
    (latency, errors for a % of calls with a header) over killing machines — it's precise and reversible. Exclude money-moving
    writes unless the experiment specifically tests idempotency in a sandbox. Regularly run region-evacuation drills (see
    <a href="#/multi-region-failover">Multi-region</a>) because failover paths that aren't exercised don't work.</p>`
  )}
  `;

  /* ------------------------------------------------------------------ */
  P.quiz = c.quiz([
    {
      q: 'A service runs at 100% CPU during overload, yet success rate is near 0%. What is the most likely explanation?',
      options: ['The CPU is too slow', 'Congestion collapse: it is serving requests whose clients already timed out', 'Garbage collection is disabled', 'The SLO is misconfigured'],
      answer: 1,
      explain: 'Without shedding, queues grow until every request waits longer than the client deadline; all work done is wasted (Lab 1, strategy None).',
    },
    {
      q: 'Four layers each retry failed calls up to 3 extra times (4 attempts). Worst-case amplification at the bottom service?',
      options: ['4×', '16×', '64×', '256×'],
      answer: 3,
      explain: '4 attempts per layer across 4 layers = 4⁴ = 256×. Retry at one layer and use retry budgets.',
    },
    {
      q: 'Which multi-window alert pages on a fast burn while resolving quickly after the fix?',
      options: ['Error rate > 1% for 5 min', 'Burn rate > 14.4 over 1 h AND over 5 min', 'Burn rate > 1 over 30 days', 'p99 latency > 1 s for 1 min'],
      answer: 1,
      explain: 'The 1 h window gives significance (2% of a 30-day budget), the 5 min window makes it reset quickly after recovery.',
    },
    {
      q: 'Which tag is safe to put on a high-volume metric?',
      options: ['trip_id', 'driver_id', 'criticality tier', 'request_id'],
      answer: 2,
      explain: 'Tiers have a handful of values. IDs create a series per entity — cardinality explosion. Put IDs in traces/logs.',
    },
    {
      q: 'Matching uses a shared 200-thread pool to call ETA with a 2 s timeout; ETA latency becomes 1.5 s. Max matching throughput for ETA calls?',
      options: ['≈ 133 rps', '≈ 2,000 rps', '≈ 400 rps', 'Unlimited, timeouts protect it'],
      answer: 0,
      explain: "Little's law: concurrency / latency = 200 / 1.5 s ≈ 133 rps. Bulkhead the dependency and cut the timeout.",
    },
    {
      q: 'In a trace, pricing (40 ms) and fraud (25 ms) run in parallel. You speed up fraud to 5 ms. End-to-end latency changes by…',
      options: ['−20 ms', '0 ms — fraud is not on the critical path', '−25 ms', '+5 ms'],
      answer: 1,
      explain: 'Latency is set by the critical path (the longest sequential chain); pricing dominates that group.',
    },
    {
      q: 'Why should a global dynamic-config push be staged like a code deploy?',
      options: ['Configs are large', 'Multi-region redundancy does not protect against a change applied to all regions at once', 'Config stores are slow', 'To save cost'],
      answer: 1,
      explain: 'A bad global change is a correlated failure across all regions; staging bounds the blast radius.',
    },
    {
      q: 'Where should a 5M rps per-user rate limiter keep its state?',
      options: ['One Redis INCR per request', 'Local buckets on the edge node that owns the user (consistent hashing), with leased global quotas', 'In the database', 'In the mobile app'],
      answer: 1,
      explain: 'Per-request remote calls at 5M rps create a new hot SPOF; local buckets with periodic lease refill are approximate but cheap and resilient.',
    },
  ]);

  P.takeaways = c.takeaways([
    'Define reliability as user-journey SLIs measured at the edge/client (request→match, trip completion, location freshness, payment success) — not CPU or uptime.',
    'Error budgets turn reliability into a decision rule: freeze risky launches when burning, ship faster when healthy.',
    'Tier every request by criticality; under overload shed lowest tiers first, early and cheaply (admission control, CoDel-style short queue timeouts, LIFO).',
    'Retries multiply load: retry at one layer, budget retries (~10%), back off with jitter, propagate deadlines, drop work whose deadline passed.',
    'Bulkhead and time-bound every dependency on the critical path, with a pre-planned fallback (heuristic ETA, cached surge, no pooling).',
    'Most outages are changes: stage code, config, data and model pushes by city → cell → region, with automated canary analysis and rollback.',
    'Metrics for aggregates (watch cardinality), traces for "where", logs/events for "what exactly"; alert on multi-window burn rates and on business metrics.',
    'Incidents: mitigate first (rollback, evacuate, degrade), single incident commander, blameless postmortems with owned action items.',
  ]);

  CA.register({
    id: 'reliability-observability',
    section: 'global',
    order: 170,
    title: 'Reliability, Load Shedding & Observability',
    level: 'Expert',
    minutes: 50,
    labs: 3,
    tags: ['slo', 'error budget', 'load shedding', 'codel', 'rate limiting', 'retries', 'circuit breaker', 'm3', 'jaeger', 'burn rate', 'incidents'],
    summary:
      'SLIs/SLOs for ride-hailing, criticality tiers, load shedding vs congestion collapse, retry budgets, bulkheads, safe deploys, M3/Jaeger-style observability and burn-rate alerting — with an overload simulator, burn-rate alert lab and trace explorer.',
    render(root, ctx) {
      root.innerHTML = [
        P.style,
        P.slos,
        P.dialogue,
        P.budgets,
        P.tiers,
        P.shedding,
        P.lab1,
        P.ratelimit,
        P.timeouts,
        P.breakers,
        P.degrade,
        P.chaos,
        P.deploys,
        P.observability,
        P.lab3,
        P.alerting,
        P.lab2,
        P.incidents,
        P.scenarios,
        P.hard,
        `<p class="small muted">Related: <a href="#/multi-region-failover">Multi-region &amp; failover</a> ·
         <a href="#/application-scaling">Application scaling</a> · <a href="#/matching-dispatch">Matching &amp; dispatch</a> ·
         <a href="#/eta-routing-maps">ETA &amp; routing</a> · <a href="#/uber-architecture-evolution">Uber's architecture evolution</a></p>`,
        P.quiz,
        P.takeaways,
      ].join('\n');
      lab1(root, ctx);
      lab2(root, ctx);
      lab3(root, ctx);
    },
  });
})();
