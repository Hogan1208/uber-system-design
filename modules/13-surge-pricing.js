/* Module 13 — Pricing, Fare Estimates & Surge */
(function () {
  const { c, sim } = CA;

  /* ------------------------------------------------------------------ */
  /* Part 1 — framing + interview                                         */
  /* ------------------------------------------------------------------ */
  function partIntro() {
    return `
<style>
  .m-surge-pricing .sp-wrap { display:grid; grid-template-columns: 1fr; gap:10px; }
  .m-surge-pricing .sp-legend span { margin-right:14px; font-size:.82em; }
  .m-surge-pricing .sp-sw { display:inline-block; width:10px; height:10px; border-radius:2px; margin-right:4px; vertical-align:middle; }
  .m-surge-pricing .fq-token { font-family:var(--mono); font-size:.78em; word-break:break-all; background:var(--bg2); border:1px solid var(--border); border-radius:8px; padding:8px; }
  .m-surge-pricing .fq-break td, .m-surge-pricing .fq-break th { font-family:var(--mono); font-size:.85em; }
  .m-surge-pricing .fq-cols { display:grid; grid-template-columns: repeat(auto-fit, minmax(300px, 1fr)); gap:12px; }
  .m-surge-pricing .fq-box { border:1px solid var(--border); border-radius:10px; padding:10px; background:var(--bg2); }
  .m-surge-pricing .fq-box h4 { margin:0 0 6px 0; }
  .m-surge-pricing canvas.sp-map { height:430px; cursor:crosshair; }
</style>

<h2>Three prices, one promise</h2>
<p>Pricing looks like arithmetic until you realize the rider sees <b>three different numbers</b> that must agree:</p>
<ol>
  <li><b>The estimate</b> — shown on the home screen as soon as a destination is typed. Computed thousands of times per second,
  cheap, cacheable, allowed to be slightly stale.</li>
  <li><b>The quote</b> (upfront price) — the number on the "Confirm UberX" button. This is a <i>promise</i>: if the rider taps
  within the validity window, that is what they pay, unless the trip materially changes (new destination, extra stops, big detour
  requested by the rider).</li>
  <li><b>The charge</b> — computed after the trip, normally equal to the quote; recomputed from actual distance/time only under
  defined exceptions, plus tips, tolls actually incurred, and adjustments.</li>
</ol>
<p>Dynamic pricing ("surge") sits underneath all three: a <b>per-area multiplier (or additive amount)</b> derived from real-time
demand and supply, recomputed roughly every minute, smoothed so it does not flicker, capped by policy, and fed into quotes.
The engineering problem is to make that signal <b>fresh</b> (seconds-to-a-minute), <b>stable</b> (no 1.0×↔2.5× oscillation),
<b>consistent</b> (shown = charged), <b>auditable</b> (regulators and riders can ask "why did I pay this?"), and <b>fair</b>.</p>

${c.stats([
  { label: 'Fare estimates (peak, est.)', value: '~100K/s' },
  { label: 'Quote validity (typical, est.)', value: '2–5 min' },
  { label: 'Surge recompute cadence', value: '~1 min' },
  { label: 'Geo cells per big metro (H3 res 8)', value: '~5–20K' },
  { label: 'Price shown ≠ charged target', value: '≈ 0' },
])}

<h3>Requirements we commit to</h3>
${c.table(
  ['Requirement', 'Target (assumption)', 'Why it is hard'],
  [
    ['Estimate latency', 'p99 < 150 ms incl. routing ETA', 'Depends on routing engine + surge lookup + rate card; ~100K/s at peak'],
    ['Quote honored', '100% of valid, unmodified quotes', 'Quote must survive retries, region failover, key rotation'],
    ['Surge freshness', 'Signal reflects demand within ~1–2 min', 'Streaming aggregation over millions of events/min'],
    ['Surge stability', 'No visible flicker; bounded change per minute', 'Feedback loop: price changes demand, which changes price'],
    ['Policy caps', 'Per-city caps, emergency freeze in minutes', 'Must override the algorithm instantly and provably'],
    ['Auditability', 'Every charge explainable from inputs', 'Need the rate card version, surge snapshot id, route used'],
    ['Money correctness', 'Integer minor units, deterministic rounding', 'JPY has 0 decimals, KWD has 3; taxes per jurisdiction'],
  ]
)}

<h2>The interview: "Design surge pricing and upfront fares"</h2>
<p>The conversation below is how a strong staff candidate handles this prompt. Notice they <b>separate the pricing request path
from the surge computation pipeline</b> early, and quantify both.</p>

${c.dialogue([
  { who: 'i', text: 'Let us design pricing for Uber: the fare a rider sees, and surge. Where do you start?' },
  { who: 'c', text: 'I split it into two systems with different SLOs. (1) The <b>pricing service</b> on the request path: given pickup, dropoff, product, rider, time — return an estimate or a signed quote in under ~150 ms p99. (2) The <b>dynamic pricing pipeline</b>, off the request path: consume demand and supply events, compute a multiplier per geo cell every ~minute, and publish a versioned snapshot the pricing service reads. The request path never computes surge; it looks it up. That decoupling is what lets us scale estimates to ~100K/s while the surge pipeline is a modest streaming job.' },
  { who: 'i', text: 'Give me numbers for the pipeline.' },
  { who: 'c', text: 'Assume 5M online drivers globally at peak, each sending a location every 4 s: ~1.25M location events/s, but surge only needs a driver to be counted <i>once per cell per window</i>, so we pre-aggregate. Demand events: app opens with a destination ("eyeballs") maybe 50–100K/s at global peak, requests ~10–20K/s (all estimates). Cells: H3 resolution 8 is ~0.74 km² per hex; a large metro is ~5–20K hexes, globally a few million active hexes. Per window we emit one record per active hex: a few million small records per minute — trivially small output. The heavy part is the input fan-in, which is keyed by hex and shards perfectly.' },
  { who: 'i', text: 'Why not just count ride requests as demand?' },
  { who: 'bad', text: 'Requests are the real demand, so I would compute requests divided by available drivers per area, and set the multiplier proportionally.' },
  { who: 'note', text: 'Junior answer: it creates a feedback loop. Surge suppresses requests (riders decline the higher price), so the next window sees fewer requests, surge drops, requests jump, surge spikes — classic oscillation/flicker. It also ignores riders who opened the app, saw the price and left.' },
  { who: 'good', text: 'Requests are <b>post-price</b> demand, so they are endogenous to the multiplier we are setting. I would measure <b>pre-price intent</b>: sessions where the rider entered a destination or saw an estimate ("eyeballs"), deduplicated per rider per window, plus conversion rate as a separate signal. Then demand is roughly independent of the current surge, and we can estimate elasticity explicitly instead of letting the loop discover it by oscillating.' },
  { who: 'i', text: 'Okay. What is supply?' },
  { who: 'c', text: 'Open drivers in the cell — online, not on a trip, not with a pending offer — plus a discounted count of drivers who will become free soon nearby (trip ends within ~3 min with dropoff in or next to the cell). Counting only idle drivers undercounts supply in busy downtowns where drivers chain trips. Each driver must be counted in exactly <b>one</b> cell per window — their latest position — or a driver crossing a boundary gets double-counted.' },
  { who: 'i', text: 'Fine. Hexes are 0.74 km². A cell with 2 eyeballs and 0 drivers — what is the multiplier?' },
  { who: 'c', text: 'Small numbers are noise, and that is where flicker comes from. Three defenses: (1) <b>spatial smoothing</b> — blend each hex with its k-ring neighbors (k=1 is 6 neighbors, k=2 adds 12 more), because a rider in hex A is happily served by a driver 300 m away in hex B; (2) <b>temporal smoothing</b> — EMA over windows, e.g. α≈0.3–0.5 per minute, plus hysteresis so we do not publish a change smaller than ~0.1–0.2×; (3) a <b>minimum-evidence</b> rule — below N events, shrink toward the neighborhood or city prior. Then the multiplier curve maps the smoothed pressure to a price, with a floor at 1.0 and a cap.' },
  { who: 'i', text: 'Smoothing makes surge slow. A concert just ended; 20,000 people walk out. You will react in five minutes. Bad.' },
  { who: 'c', text: 'Two answers. First, the trade-off is tunable: α=0.5 with 1-minute windows reaches ~90% of a step change in ~3–4 minutes; I would allow the EMA to rise faster than it falls (asymmetric α) because under-pricing a spike causes no-driver failures, while over-pricing a dissipating spike costs conversions. Second, <b>known events are forecastable</b> — venue schedules, flight arrivals — so a forecast component can pre-position supply via driver heatmaps <i>before</i> the spike. The reactive signal is the safety net, not the plan.' },
  { who: 'i', text: 'The rider sees $24 and taps "Confirm" 40 seconds later. Surge changed. What do you charge?' },
  { who: 'c', text: 'The quote. At estimate time we issue a <b>quote token</b>: quote_id, rider_id, product, pickup and dropoff cells, amount in minor units, currency, surge snapshot id, rate-card version, issued-at, expires-at (a few minutes), key id — HMAC-signed. On request, the trip service verifies signature and expiry, checks the token is bound to this rider and this route, and atomically marks it consumed. If valid, the price is locked. If expired, we re-quote and the app shows the new price before committing — we never silently charge a different number.' },
  { who: 'i', text: 'Why sign it? You could store it server-side and look it up.' },
  { who: 'c', text: 'I would do both. The signature makes the token tamper-evident and verifiable in any region without a cross-region read — important because the request may land in a different region after failover. The server-side record (Redis with TTL plus an async write to the trip/pricing DB) gives single-use semantics and the audit trail. Signature alone cannot stop replay; storage alone forces a global read on the hot path. Together: verify locally, consume in the local quote store, reconcile on audit.' },
  { who: 'i', text: 'The client retries the estimate call on a flaky network. What happens?' },
  { who: 'c', text: 'The quote endpoint takes an idempotency key per <i>pricing session</i> (rider + client-generated session id). Retries within TTL return the same quote. Without that, every retry samples the latest surge — a rider can effectively "refresh until cheaper", and our metrics double-count eyeballs, inflating demand and surge. Idempotent quoting protects both the user experience and the signal.' },
  { who: 'i', text: 'Last one. How do you know your surge algorithm is good? You cannot A/B test it per user.' },
  { who: 'c', text: 'Right — pricing has <b>interference</b>: treatment riders and control riders compete for the same drivers, and drivers move toward treatment areas, so a per-user split is biased. Standard practice is <b>switchback</b> experiments: randomize by (city or region, time slice), e.g. alternate algorithms in 30–60 minute blocks, with washout periods, and measure marketplace-level metrics: completion rate, pickup ETA, rider conversion, driver utilization, earnings per hour, and flicker. Plus guardrails: caps, max change per minute, and kill switches per city.' },
  { who: 'note', text: 'What made this answer staff-level: separated request path vs pipeline; quantified events and cells; named the endogeneity/feedback trap; treated smoothing as an explicit latency-vs-stability trade-off; made quotes tamper-evident AND single-use; idempotent quoting; switchback experiments because of marketplace interference.' },
], 'Interview transcript — surge & upfront pricing')}
`;
  }

  /* ------------------------------------------------------------------ */
  /* Part 2 — fare model, money math, upfront pricing                     */
  /* ------------------------------------------------------------------ */
  function partFare() {
    return `
<h2>The fare model: components, rate cards, and money math</h2>
<p>A time-and-distance fare is a linear model with a floor. Every component lives in a <b>rate card</b> that is versioned per
city × product × effective time, because rates change (regulation, fuel surcharges, new airport fees) and old trips must
remain explainable with the rate card that was active when they were quoted.</p>
${c.code(`fare_pre_surge = base_fare
               + per_minute * predicted_minutes
               + per_km     * predicted_km
surged         = apply_surge(fare_pre_surge, surge)          # multiplier (or additive amount) on the time+distance part
subtotal       = surged + booking_fee + tolls + airport_fee + other_surcharges   # fees are NOT surged
fare           = max(subtotal, minimum_fare)
total          = round_to_currency(fare + taxes(fare, jurisdiction))
# assumption-level example rate card (UberX, a US city):
#   base 2.50, per_minute 0.35, per_km 1.10, booking_fee 2.75, minimum 8.00, airport_fee 5.00`, { lang: 'text', title: 'Fare formula (illustrative rate card)' })}

${c.table(
  ['Component', 'Surged?', 'Source of truth', 'Gotchas'],
  [
    ['Base fare', 'Yes (typically)', 'Rate card', 'Different per product (X, XL, Black)'],
    ['Per-minute', 'Yes', 'Routing ETA (predicted), actual trip time (fallback)', 'Traffic prediction error; waiting time billed separately'],
    ['Per-km', 'Yes', 'Routing distance (predicted), GPS trace (actual)', 'GPS noise inflates distance → map-match first'],
    ['Booking / service fee', 'No', 'Rate card', 'Regulators often require it be shown separately'],
    ['Tolls', 'No', 'Toll graph on the route + toll-gantry crossings detected from trace', 'Predicted toll ≠ actual if driver takes another bridge'],
    ['Airport / venue fee', 'No', 'Geofence polygons', 'Pickup vs dropoff rules differ per airport'],
    ['Minimum fare', 'n/a', 'Rate card', 'Applied after surge; short surged trips may still hit the minimum'],
    ['Taxes', 'n/a', 'Tax engine per jurisdiction', 'Tax-inclusive (EU, India GST) vs tax-exclusive (US)'],
    ['Wait time', 'Sometimes', 'ARRIVED → IN_PROGRESS duration beyond grace', 'Event times from the server, not the device clock'],
  ]
)}

<h3>Money is integers. Always.</h3>
<p>Floating point cannot represent 0.10 exactly; summing 1,000 per-km increments in <span class="mono">float64</span> drifts by
fractions of a cent, and two services computing "the same" fare in different languages will disagree. Rules that save you:</p>
<ul>
  <li>Store amounts as <b>int64 minor units</b> (cents, paise, yen) plus an ISO-4217 currency code. Exponent per currency: USD/EUR/INR=2, JPY/KRW=0, KWD/BHD=3.</li>
  <li>For intermediate math (rate × minutes × multiplier) use a higher fixed precision — e.g. <b>micros</b> (1e-6 of a major unit) — and round <b>once at the end</b> with a documented mode (half-up or half-even). Rounding each component separately produces totals that differ by a cent from the sum shown.</li>
  <li>Display rounding may differ from charge rounding (some markets round to the nearest 5 or 10 minor units for cash). Keep both explicitly; never re-derive one from the other in the client.</li>
  <li>Surge multipliers are decimals like 1.3: store them as integer <b>basis points</b> (13000 = 1.3000×) to keep the whole pipeline integer.</li>
</ul>
${c.code(`package pricing

// Micros: 1 major unit = 1_000_000 micros. Everything intermediate is int64 micros.
type RateCard struct {
	Version       string
	Currency      string // "USD", "JPY", "KWD"
	BaseMicros    int64
	PerMinMicros  int64
	PerKmMicros   int64
	BookingMicros int64
	MinimumMicros int64
}

var exponent = map[string]int{"USD": 2, "EUR": 2, "INR": 2, "GBP": 2, "JPY": 0, "KWD": 3}

// surgeBp: 10000 = 1.0x. meters and seconds come from the routing engine.
func Quote(rc RateCard, meters, seconds int64, surgeBp int64, tollsMicros int64) (minor int64) {
	timeDist := rc.BaseMicros + rc.PerMinMicros*seconds/60 + rc.PerKmMicros*meters/1000
	surged := timeDist * surgeBp / 10000 // fees below are not surged
	total := surged + rc.BookingMicros + tollsMicros
	if total < rc.MinimumMicros {
		total = rc.MinimumMicros
	}
	return roundHalfUp(total, exponent[rc.Currency])
}

// micros -> minor units for the currency, rounding half-up exactly once.
func roundHalfUp(micros int64, exp int) int64 {
	div := int64(1)
	for i := 0; i < 6-exp; i++ {
		div *= 10
	}
	return (micros + div/2) / div
}`, { lang: 'go', title: 'pricing/fare.go — integer fare computation' })}

<h2>Upfront pricing: turning a route prediction into a promise</h2>
<p>Upfront pricing means the rider agrees to a price before the trip, so the price is computed from <b>predicted</b>
distance and duration. The data flow on the request path:</p>
${c.steps([
  { title: 'Resolve inputs', html: 'Geocode/snap pickup & dropoff to road segments; resolve city, product availability, applicable geofences (airport, toll zones, regulatory zones). Map pickup to its H3 cell(s).' },
  { title: 'Route + ETA', html: 'Ask the routing engine (see <a href="#/eta-routing-maps">ETA & routing</a>) for the best route: meters, seconds with live traffic, tolls on the route. This is the dominant latency (~20–60 ms, est.).' },
  { title: 'Read surge snapshot', html: 'Look up the published multiplier for the pickup cell from the surge store (in-memory replica refreshed every few seconds). Record the snapshot id — needed for audit.' },
  { title: 'Rate card + adjustments', html: 'Load rate card version for city × product × time; apply promotions, memberships, minimum fare, fees, taxes.' },
  { title: 'Sign and store the quote', html: 'Create the quote record, HMAC-sign the token, write it to the quote store with a TTL (Redis) and asynchronously to durable storage for audit. Return the display price + token.' },
])}
<p>Two important subtleties:</p>
<ul>
  <li><b>Re-pricing exceptions.</b> The upfront price is honored unless the rider changes the trip: destination change, added stops, or a
  detour well beyond the predicted route (e.g. actual distance or duration deviates by more than a threshold such as 25% <i>and</i> the deviation is attributable to the rider's request).
  Traffic jams are the platform's risk, not the rider's — the rider pays the quote. Drivers are typically paid on actual time and distance (plus incentives),
  so the platform carries the spread; that is an explicit business decision, and the ledger must record both sides (see <a href="#/payments-ledger">Payments & ledger</a>).</li>
  <li><b>Estimate vs quote.</b> The home-screen estimate can be cached per (pickup cell, dropoff cell, product, surge snapshot) for tens of seconds — a cache key with ~10<sup>4</sup>×10<sup>4</sup>
  cell pairs per city is sparse, but hot pairs (airport → downtown) get very high hit rates. The quote must never come from a cache entry older than its own validity window.</li>
</ul>

${c.callout('warn', 'Never compute the price on the device', 'The client renders what the server signed. If the app computes a price (say, to animate a fare while the user moves the pin), it must be labeled an estimate, and the request must carry the server quote token — never a client-supplied amount. Any amount field in a request body is an attack surface.')}

<h2>Quote tokens: tamper-evident, single-use, idempotent</h2>
<p>A quote is a capability: "rider R may book product P from A to B for amount X until time T". We encode it as a compact payload
plus an HMAC-SHA256 signature using a <b>key id (kid)</b> so keys can rotate without invalidating in-flight quotes.</p>
${c.code(`{
  "qid":   "q_01HZX4T6M8W1",           // unique quote id (ULID: time-sortable)
  "rid":   "rider_8812",               // bound to the rider: token cannot be shared
  "prod":  "uberx",
  "pu":    "882a100d2bfffff",          // pickup H3 cell (res 8)
  "do":    "882a1072cbfffff",          // dropoff H3 cell
  "amt":   2487, "cur": "USD",         // minor units
  "surge": 13000,                      // basis points, from snapshot below
  "snap":  "surge-sfo-2024-06-01T18:41:00Z#v3",
  "rc":    "ratecard-sfo-uberx-v57",
  "iat":   1717267261, "exp": 1717267441,  // 3 minute validity (assumption)
  "kid":   "k2024-06"
}`, { lang: 'json', title: 'Quote payload (illustrative)' })}

${c.code(`import hmac, hashlib, base64, json, time

KEYS = {"k2024-05": b"...old...", "k2024-06": b"...current..."}   # from a KMS, rotated monthly
ACTIVE_KID = "k2024-06"

def b64u(b: bytes) -> str:
    return base64.urlsafe_b64encode(b).rstrip(b"=").decode()

def sign_quote(payload: dict) -> str:
    payload = dict(payload, kid=ACTIVE_KID)
    body = json.dumps(payload, sort_keys=True, separators=(",", ":")).encode()   # canonical form!
    sig = hmac.new(KEYS[ACTIVE_KID], body, hashlib.sha256).digest()
    return b64u(body) + "." + b64u(sig)

def verify_quote(token: str, rider_id: str, pu: str, do: str, now=None) -> dict:
    now = now or time.time()
    body_b64, sig_b64 = token.split(".")
    body = base64.urlsafe_b64decode(body_b64 + "=" * (-len(body_b64) % 4))
    p = json.loads(body)
    key = KEYS.get(p.get("kid"))
    if key is None:
        raise Invalid("unknown or retired key id")
    expected = hmac.new(key, body, hashlib.sha256).digest()
    if not hmac.compare_digest(expected, base64.urlsafe_b64decode(sig_b64 + "=" * (-len(sig_b64) % 4))):
        raise Invalid("bad signature (tampered)")
    if now > p["exp"] + 5:                       # 5 s clock-skew grace
        raise Expired("re-quote required")
    if p["rid"] != rider_id or p["pu"] != pu or p["do"] != do:
        raise Invalid("quote not bound to this rider/route")
    return p`, { lang: 'python', title: 'Signing and verifying quotes (HMAC-SHA256, constant-time compare)' })}

${c.code(`-- Single use: atomically consume the quote when the trip is created.
-- Redis: SET quote:{qid}:used {trip_id} NX EX 900  -> OK means first use; nil means replay.
-- Durable audit row (written async from the quote service, and again by the trip on consume):
CREATE TABLE quotes (
  quote_id        TEXT PRIMARY KEY,
  rider_id        TEXT NOT NULL,
  product         TEXT NOT NULL,
  pickup_cell     TEXT NOT NULL,
  dropoff_cell    TEXT NOT NULL,
  amount_minor    BIGINT NOT NULL,
  currency        CHAR(3) NOT NULL,
  surge_bp        INT NOT NULL,
  surge_snapshot  TEXT NOT NULL,
  rate_card_ver   TEXT NOT NULL,
  route_meters    INT NOT NULL,
  route_seconds   INT NOT NULL,
  issued_at       TIMESTAMPTZ NOT NULL,
  expires_at      TIMESTAMPTZ NOT NULL,
  consumed_by_trip TEXT UNIQUE            -- NULL until used; UNIQUE prevents two trips on one quote
);`, { lang: 'sql', title: 'Quote store: single-use + audit' })}

${c.proscons(
  ['Stateless verification in any region (no cross-region read on the hot path)', 'Tamper-evident: changing amt/kid/rid breaks the HMAC', 'Self-describing for audit: snapshot + rate card ids are inside', 'Key rotation via kid without downtime'],
  ['Signature alone allows replay → needs a consume step', 'Symmetric key must be distributed to verifiers (KMS, short-lived caches)', 'Payload is readable (base64 is not encryption) — do not put secrets or PII beyond ids', 'Canonical serialization bugs cause false "tampered" errors across languages'],
)}

<h3>Idempotent quoting</h3>
<p>The quote endpoint accepts an <b>idempotency key</b> = hash(rider_id, client pricing-session id, product, pickup cell, dropoff cell).
Within the quote TTL, the same key returns the <b>same quote</b>, even if surge moved. Why it matters:</p>
<ul>
  <li><b>No "refresh until cheaper".</b> Without it, a rider (or a script) can retry until surge dips, and the eyeballs counter sees each retry as new demand.</li>
  <li><b>Retries are safe.</b> A mobile client that timed out on the response and retries gets the price it was about to see, not a different one.</li>
  <li><b>Clean demand signal.</b> Eyeballs are deduplicated by the same key, so a rider staring at the confirm screen counts once per window.</li>
</ul>
`;
  }

  /* ------------------------------------------------------------------ */
  /* Part 3 — dynamic pricing pipeline                                    */
  /* ------------------------------------------------------------------ */
  function partSurge() {
    return `
<h2>Dynamic pricing: what surge is for</h2>
<p>Surge is a <b>market-clearing</b> mechanism with two levers, and it is worth being precise about both because they work on different time scales:</p>
<ul>
  <li><b>Demand side (seconds):</b> a higher price makes some riders wait, walk, take transit, or pick a cheaper product. The marginal rider leaves, so the remaining requests can actually be served. Without it, everyone requests, ETAs explode, and <i>nobody</i> gets a car ("wild goose chase": drivers drive 15 min to pickups, which further removes supply).</li>
  <li><b>Supply side (minutes):</b> higher earnings attract drivers to come online and to reposition into the area. This is slower — a driver 3 km away needs ~6–10 minutes — so supply response lags demand response.</li>
</ul>
<p>Many markets moved driver-side pay from a multiplier to an additive or per-trip surge amount, and rider pricing became upfront and
partially model-driven; the precise formulas are proprietary and vary by market. What follows is the canonical architecture
you can defend in an interview, with assumptions stated.</p>

<h3>Signals</h3>
${c.table(
  ['Signal', 'Definition (per cell, per window)', 'Volume (global peak, est.)', 'Pitfall'],
  [
    ['Eyeballs (demand intent)', 'Distinct riders who saw a price/estimate with pickup in the cell', '50–100K events/s', 'Dedup per rider+window; bots and retries inflate it'],
    ['Requests', 'Trip requests created', '10–20K/s', 'Endogenous to price (see feedback loop)'],
    ['Conversion', 'requests / eyeballs', 'derived', 'Used to estimate elasticity, not as demand'],
    ['Open supply', 'Online drivers, no trip, no pending offer; counted once at last position', '~1M location events/s in, de-duplicated', 'Double counting at cell borders; GPS jitter'],
    ['Soon-free supply', 'Drivers whose trip ends within ~3 min nearby', 'from trip ETAs', 'ETA error; weight it (e.g. 0.5)'],
    ['Unfulfilled', 'Requests that got no driver / cancelled due to ETA', 'small', 'Lagging indicator — useful for tuning, too slow for control'],
  ]
)}

<h3>Why H3 hexagons</h3>
<p>Uber open-sourced <b>H3</b> (2018), a hierarchical hexagonal grid. Hexagons have one kind of neighbor (all 6 share an edge, centers equidistant),
so "smooth with my neighbors" (k-ring) is uniform — squares have edge- and corner-neighbors at different distances. Resolutions nest approximately
(7 hexes per parent), so you can aggregate fine cells into coarse ones for sparse areas.</p>
${c.table(
  ['H3 res', 'Avg hex area', 'Avg edge length', 'Use'],
  [
    ['6', '~36 km²', '~3.2 km', 'Suburbs / city-level priors'],
    ['7', '~5.2 km²', '~1.2 km', 'Surge zones in medium-density areas'],
    ['8', '~0.74 km²', '~0.46 km', 'Dense downtown surge cells; heatmaps'],
    ['9', '~0.1 km²', '~0.17 km', 'Too sparse for surge; good for pickup spots'],
  ]
)}

<h2>The streaming pipeline</h2>
${c.diagram(`
 rider app ──► pricing svc ──(eyeball / quote events)──┐
 rider app ──► trip svc ────(request / cancel events)──┤
 driver app ─► location svc ─(1 latest pos / driver / 10 s)─┤
                                                         ▼
                                            Kafka topics (keyed by H3 res-8 cell)
                                                         │
                       ┌─────────────────────────────────▼──────────────────────────────┐
                       │ Stream job (Flink / Samza-style), parallelism = #partitions        │
                       │  1. dedup eyeballs per (rider, window)   2. last-position per driver │
                       │  3. tumbling 1-min windows (event time, watermark ~10 s)            │
                       │  4. emit {cell, window, demand, supply, soon_free}                  │
                       └─────────────────────────────────┬──────────────────────────────┘
                                                         ▼
                       Surge computer (per city, every minute):
                         spatial k-ring blend → multiplier curve → temporal EMA
                         → hysteresis → caps/policy → snapshot vN (atomic publish)
                                                         │
                ┌────────────────────────┬───────────────┴──────────┬────────────────────┐
                ▼                        ▼                          ▼                    ▼
       surge store (Redis /     pricing svc in-memory       driver heatmap tiles    audit store
       KV, keyed city:cell)     replica (pull every ~5 s)   (push / pull)           (snapshot history)
`, 'Demand & supply events → windowed aggregation → surge snapshot → consumers')}

<h3>Windowed aggregation (Flink-style pseudocode)</h3>
${c.code(`// Event-time processing; watermark allows 10 s of lateness from mobile clients.
DataStream<Eyeball> eyeballs = env.fromSource(kafka("pricing.eyeballs"), WatermarkStrategy
    .<Eyeball>forBoundedOutOfOrderness(Duration.ofSeconds(10))
    .withTimestampAssigner((e, ts) -> e.serverTsMillis), "eyeballs");     // SERVER timestamps, not device clocks

DataStream<CellCount> demand = eyeballs
    .keyBy(e -> e.cellRes8)
    .window(TumblingEventTimeWindows.of(Time.minutes(1)))
    .aggregate(new DistinctRiders());          // HyperLogLog or exact set per cell; dedups retries/refreshes

DataStream<CellCount> supply = driverLocations
    .filter(l -> l.status == OPEN)
    .keyBy(l -> l.driverId)                    // 1) last position per driver in the window
    .window(TumblingEventTimeWindows.of(Time.minutes(1)))
    .reduce((a, b) -> a.ts >= b.ts ? a : b)
    .keyBy(l -> l.cellRes8)                    // 2) then count per cell -> each driver counted once
    .window(TumblingEventTimeWindows.of(Time.minutes(1)))
    .aggregate(new CountDrivers());

demand.join(supply)
    .where(d -> d.cell).equalTo(s -> s.cell)
    .window(TumblingEventTimeWindows.of(Time.minutes(1)))
    .apply((d, s) -> new CellStats(d.cell, d.windowEnd, d.count, s.count))
    .sinkTo(kafka("pricing.cell-stats"));      // ~ millions of tiny records per minute globally
// NB: a plain inner join drops cells with demand but zero supply — use a coGroup / outer join in practice!`, { lang: 'java', title: 'Per-cell demand & supply windows' })}

<p>Details that matter in production:</p>
<ul>
  <li><b>Event time + watermarks.</b> Mobile events arrive late (tunnels, retries). Use server receive timestamps as event time and allow ~10 s of lateness; anything later is dropped or folded into the next window. Never trust device clocks for windows.</li>
  <li><b>Outer join.</b> The hottest cells are exactly those with demand and <i>zero</i> supply; an inner join silently deletes them. (This bug is a classic.)</li>
  <li><b>Partitioning.</b> Key by cell; a stadium cell can be 100× a normal cell, but even 100× of a per-cell counter is small. The real skew risk is per-<i>city</i> stages; split them by res-5/6 parent cell.</li>
  <li><b>Checkpointing.</b> Exactly-once state with periodic checkpoints (e.g. every 30–60 s). On restart, it is acceptable to recompute the last window; it is not acceptable to publish a snapshot built from half a window — publish only on window close.</li>
  <li><b>Freshness SLO.</b> Snapshot age = now − window end. Alert at > 3 min; at > 5–10 min the pricing service should <b>stop trusting surge</b> and degrade (see scenario "Stale surge after Kafka lag").</li>
</ul>

<h2>From counts to a multiplier</h2>
${c.code(`def compute_city(cells, prev_published, cfg):
    # 1) pressure per cell, with an evidence floor (Bayesian-ish shrinkage toward the city prior)
    for c in cells:
        n = c.demand + c.supply
        raw = (c.demand + cfg.prior_d) / (c.supply + 0.5 * c.soon_free + cfg.prior_s)
        c.pressure = raw if n >= cfg.min_evidence else cfg.city_pressure

    # 2) spatial smoothing over the k-ring (k=1: 6 neighbors, k=2: 18)
    for c in cells:
        ring = [cells[h].pressure for h in k_ring(c.cell, cfg.k) if h in cells and h != c.cell]
        nb = sum(ring) / len(ring) if ring else c.pressure
        c.smoothed = (1 - cfg.w_spatial) * c.pressure + cfg.w_spatial * nb

    # 3) multiplier curve: flat until pressure exceeds a threshold, then rises with a slope, capped
    for c in cells:
        target = 1.0 + cfg.sensitivity * max(0.0, c.smoothed - cfg.threshold)

        # 4) temporal smoothing: asymmetric EMA (rise faster than fall)
        prev = prev_published.get(c.cell, 1.0)
        a = cfg.alpha_up if target > prev else cfg.alpha_down
        ema = a * target + (1 - a) * prev

        # 5) policy: caps (city, product, emergency), max step per minute, hysteresis, rounding to 0.1x
        ema = min(ema, cfg.cap(c.cell), prev + cfg.max_step_up)
        new = round(ema, 1)
        c.published = new if abs(new - prev) >= cfg.hysteresis else prev
    return snapshot(cells)    # versioned, immutable, atomically swapped in`, { lang: 'python', title: 'Surge computer — one city, one minute' })}

${c.callout('key', 'Every knob is a latency-vs-stability trade-off', 'Spatial weight ↑ → fewer single-hex spikes, but a real hotspot is diluted. EMA α ↓ → stable but slow (a concert spike is under-priced for minutes). Hysteresis ↑ → less flicker, but the price is "stuck" slightly wrong. The right values are found with switchback experiments measuring completion rate, pickup ETA and a flicker metric — not by intuition.')}

<h3>Caps, policy, and emergencies</h3>
<ul>
  <li><b>Static caps</b> per city/product (some jurisdictions legally cap multipliers or require price-gouging protection).</li>
  <li><b>Emergency caps</b>: during declared emergencies, disasters or major incidents, Uber has publicly committed to capping surge in affected areas. Implement as a <b>policy layer after the algorithm</b> with geofence + time window + cap, applied by the surge computer <i>and</i> enforced again in the pricing service (defense in depth: a stale snapshot must not bypass a cap issued 30 s ago).</li>
  <li><b>Kill switch</b>: per city "surge = 1.0" flag, propagated through the same config system in seconds, audited.</li>
  <li><b>Max step</b>: limit the published increase per minute (e.g. +0.5×) to avoid shocking jumps — riders tolerate a ramp better than a cliff.</li>
</ul>

<h3>Elasticity & the feedback loop</h3>
<p>Let conversion at multiplier m be roughly <span class="mono">conv(m) ≈ conv(1)·m<sup>−ε</sup></span> with ε (price elasticity) estimated per market/time
from historical conversion — it may be ~0.5–1.5 (assumption; varies a lot). If you measure demand as <i>requests</i>, then demand(m) = eyeballs·conv(m),
and the controller sees its own effect: raise m → fewer requests → lower m next minute → more requests → raise m. With 1-minute windows and
little smoothing this oscillates with a ~2-minute period. Measuring <b>eyeballs</b> breaks the loop; smoothing and hysteresis damp what remains
(supply responding to surge is a slower loop that you also must not over-react to). Lab 1 lets you flip the demand signal and watch the oscillation appear.</p>

<h3>Propagation: heatmaps for drivers, prices for riders</h3>
<ul>
  <li><b>Riders</b> never see raw surge; they see the quote. The pricing service reads the snapshot from a local in-memory replica refreshed every ~5 s (pull, with version check) — a lookup is a hash-map read.</li>
  <li><b>Drivers</b> see a heatmap (and, in many markets, an amount). Heatmap tiles per city per snapshot are small (a few KB), pushed via the real-time channel (see <a href="#/realtime-communication">Real-time communication</a>) as a low-priority, coalescable message — only the latest matters.</li>
  <li><b>Herding:</b> if 300 drivers all see the same red hex and all drive to it, the hex is oversupplied in 8 minutes and the neighbors starve. Mitigations: show smoothed (coarser) heatmaps, damp the supply response by showing forecasted (not current) demand, cap the displayed area, and let dispatch, not the heatmap, do fine-grained positioning.</li>
</ul>

<h2>Experiments, fairness, and trust</h2>
${c.tabs([
  { label: 'Switchback experiments', html: `<p>A per-rider A/B test of pricing is biased: treatment and control riders share drivers, and drivers move toward the higher-paying arm (SUTVA violation). Instead randomize <b>(region, time-slice)</b>: e.g. each 30–60 minute block in each city is assigned to algorithm A or B, with a short washout and analysis that accounts for carry-over. Metrics: completed trips, unfulfilled rate, pickup ETA p50/p90, rider conversion, cancellations, driver earnings/hour and utilization, surge flicker, complaint rate. Guardrails stop the experiment automatically.</p>` },
  { label: 'Fairness', html: `<p>Pricing by area can correlate with demographics. Staff-level guardrails: do not use protected attributes or proxies (e.g. device price, battery level) as pricing inputs; audit surge exposure by neighborhood; cap disparities; make pricing explainable ("fares are higher due to increased demand"). Personalized pricing is a legal/ethical minefield — the defensible design is <b>price by market conditions (where/when), not by who</b>.</p>` },
  { label: 'Explainability', html: `<p>Every charged trip stores: quote id, rate card version, surge snapshot id + cell + multiplier, route meters/seconds used, fees, taxes, adjustments with reason codes. Support agents and regulators can reconstruct the price from immutable inputs. If you cannot reproduce a price bit-for-bit from the stored inputs, you have a bug, not a model.</p>` },
  { label: 'Multi-currency', html: `<p>Pricing happens in the <b>local currency</b> of the trip with the local exponent; the rider's card may be in another currency — FX conversion happens in payments, at a recorded rate, not in pricing. Rounding rules (e.g. cash-friendly rounding to 5 or 10 in some markets) belong to the rate card, and taxes may be inclusive. Never sum amounts of different currencies in a single field; aggregate reporting converts with a dated FX table.</p>` },
])}
`;
  }

  /* ------------------------------------------------------------------ */
  /* Part 4 — LAB 1 HTML                                                  */
  /* ------------------------------------------------------------------ */
  function partLab1() {
    return `
<h2>LIVE LAB 1 — Surge heatmap: demand, supply, smoothing, and flicker</h2>
${c.lab('Surge heatmap simulator', 'A 16×10 hex city (think H3 res-8, ~0.5 km edge). Each tick = 30 simulated seconds. Riders open the app (eyeballs) with a Poisson rate that is higher downtown; some convert to requests depending on price elasticity. Drivers (dots) serve trips and, if enabled, drift toward higher surge. The surge computer runs every tick: pressure → spatial k-ring blend → curve → EMA → hysteresis → caps. Click any hex to chart it. Try: (1) “Concert ends” with default settings; (2) set EMA α = 1, spatial weight = 0, hysteresis off, demand signal = requests → watch flicker explode; (3) toggle emergency cap.', `
  <div class="controls">
    <label>Sensitivity <input type="range" id="sp-sens" min="0.2" max="3" step="0.1" value="1.2"><span class="control-val" id="sp-sens-v"></span></label>
    <label>Spatial weight (k-ring) <input type="range" id="sp-wsp" min="0" max="0.9" step="0.05" value="0.4"><span class="control-val" id="sp-wsp-v"></span></label>
    <label>k <select id="sp-k"><option value="1" selected>1 (6 neighbors)</option><option value="2">2 (18 neighbors)</option></select></label>
    <label>EMA α (rise) <input type="range" id="sp-alpha" min="0.05" max="1" step="0.05" value="0.5"><span class="control-val" id="sp-alpha-v"></span></label>
    <label>Cap <input type="range" id="sp-cap" min="1.5" max="6" step="0.1" value="3.5"><span class="control-val" id="sp-cap-v"></span></label>
    <label>Elasticity ε <input type="range" id="sp-eps" min="0" max="2.5" step="0.1" value="1.0"><span class="control-val" id="sp-eps-v"></span></label>
    <label>Drivers <input type="range" id="sp-drivers" min="40" max="400" step="10" value="200"><span class="control-val" id="sp-drivers-v"></span></label>
    <label>Driver response <input type="range" id="sp-resp" min="0" max="1" step="0.05" value="0.35"><span class="control-val" id="sp-resp-v"></span></label>
  </div>
  <div class="controls">
    <label>Demand signal <select id="sp-signal"><option value="eyeballs" selected>eyeballs (pre-price intent)</option><option value="requests">requests (post-price — endogenous!)</option></select></label>
    <label><input type="checkbox" id="sp-hyst" checked> Hysteresis 0.2× + asymmetric EMA (fall at α/2)</label>
    <label><input type="checkbox" id="sp-emerg"> Emergency policy cap 1.5×</label>
    <label>Speed <select id="sp-speed"><option value="400">slow</option><option value="200" selected>normal</option><option value="80">fast</option></select></label>
  </div>
  <div class="row">
    <button class="btn btn-primary btn-sm" id="sp-concert">🎤 Concert ends (venue spike)</button>
    <button class="btn btn-sm" id="sp-rain">🌧 Rainstorm (city-wide demand ×1.8)</button>
    <button class="btn btn-sm" id="sp-shift">🚗 Shift change (−35% drivers)</button>
    <button class="btn btn-ghost btn-sm" id="sp-pause">⏸ Pause</button>
    <button class="btn btn-ghost btn-sm" id="sp-reset">↺ Reset</button>
    <span class="small muted" id="sp-clock">t = 00:00</span>
  </div>
  ${c.stats([
    { label: 'Avg published surge (demand-weighted)', value: '1.0×', id: 'sp-st-avg' },
    { label: 'Completed trips / hour', value: '0', id: 'sp-st-trips' },
    { label: 'Priced out (eyeballs not converting due to price)', value: '0%', id: 'sp-st-priced' },
    { label: 'Unfulfilled requests (no driver)', value: '0%', id: 'sp-st-unf' },
    { label: 'Flicker: price reversals / hex / hour', value: '0', id: 'sp-st-flicker' },
    { label: 'Open drivers', value: '0', id: 'sp-st-open' },
  ])}
  <canvas class="sp-map" id="sp-map"></canvas>
  <div class="sp-legend small"><span><i class="sp-sw" style="background:#1e293b"></i>1.0×</span><span><i class="sp-sw" style="background:#eab308"></i>~1.8×</span><span><i class="sp-sw" style="background:#f97316"></i>~2.5×</span><span><i class="sp-sw" style="background:#ef4444"></i>3×+</span><span><i class="sp-sw" style="background:#22c55e"></i>open driver</span><span><i class="sp-sw" style="background:#60a5fa"></i>on trip</span><span>★ venue · ⬡ white outline = selected hex</span></div>
  <div class="grid-2">
    <div><div class="small muted" id="sp-sel-title">Selected hex</div><canvas id="sp-ts" style="height:200px"></canvas></div>
    <div><div class="small muted">Selected hex — demand vs open supply per tick</div><canvas id="sp-ts2" style="height:200px"></canvas></div>
  </div>
  <div id="sp-log" style="max-height:160px"></div>
`)}
<p class="small muted">Model notes: pressure = (demand over 1 min + 2) / (open drivers + 0.5·soon-free + 2) per hex — the +2 priors shrink tiny counts toward 1; curve = 1 + sensitivity·max(0, pressure − 1.2); an eyeball converts to a request with probability m<sup>−ε</sup>; a request is served by an open driver in the hex, its k=1 ring, then k=2 ring (~1–1.5 km), else it is unfulfilled. Flicker = number of direction reversals (up→down or down→up, |Δ| ≥ 0.15×) of the published price per hex per hour — a single spike that rises and decays counts once; oscillation counts many times.</p>
`;
  }

  /* ------------------------------------------------------------------ */
  /* Part 5 — consistency + LAB 2 HTML                                    */
  /* ------------------------------------------------------------------ */
  function partQuoteLab() {
    return `
<h2>Price shown = price charged: the end-to-end consistency chain</h2>
<p>"Shown ≠ charged" is the single most damaging pricing bug: it is a trust problem, a support-cost problem, and in many
jurisdictions a legal problem. It usually comes from one of these breaks in the chain:</p>
${c.table(
  ['Break', 'Example', 'Fix'],
  [
    ['Quote not carried to the request', 'App sends product + destination, trip service re-prices at request time', 'Request must carry the quote token; trip service rejects requests without a valid quote (or explicitly re-quotes and shows it)'],
    ['Quote expired silently', 'Rider waited 6 min on the confirm screen; server re-priced and booked', 'On expiry return <span class="mono">409 QUOTE_EXPIRED</span> + new quote; client must show it before booking'],
    ['Route changed', 'Rider edited dropoff mid-trip', 'Explicit re-price event with a new quote, rider confirmation, and stored reason code'],
    ['Different code paths', 'Estimate computed in service A (Go), charge in service B (Java) with float math', 'One pricing library/service, integer micros, golden-test vectors shared across languages'],
    ['Rate card changed between quote and charge', 'New airport fee effective at 18:00; trip quoted 17:59', 'Charge uses the rate-card version <b>inside the quote</b>, never "latest"'],
    ['Surge snapshot changed', 'Charge recomputed with current surge', 'Surge is frozen in the quote (snapshot id + bp); never re-read at charge time'],
    ['Currency rounding differences', 'Display rounds per component, charge rounds once', 'Server returns display strings; one rounding step; tests per currency exponent'],
  ]
)}

<h3>Quote validity: how long?</h3>
<p>Short TTL (e.g. 60 s) keeps prices close to market conditions but causes more "price changed" interruptions for slow riders.
Long TTL (10 min) is friendlier but lets riders lock a low price ahead of a known spike (arbitrage) and makes surge less effective.
A common middle ground is a few minutes (assumption: 2–5 min), with the client proactively refreshing the quote shortly before expiry
<i>using the same idempotency key family</i> so nothing double-counts. Lab 2 lets you feel each failure mode.</p>

${c.lab('Fare estimator & quote lifecycle', 'Build a fare from components in integer minor units, issue an HMAC-SHA256 signed quote (real SHA-256 implemented in this page), then try to break it: tamper with the price, let it expire, replay it, change the destination, rotate the signing key, or retry the quote call with the same idempotency key while surge moves. The simulated server clock only moves when you click.', `
  <div class="fq-cols">
    <div class="fq-box">
      <h4>1 · Rate card & route</h4>
      <div class="controls">
        <label>City <select id="fq-city">
          <option value="sf" selected>San Francisco (USD, 2 dp)</option>
          <option value="mum">Mumbai (INR, 2 dp)</option>
          <option value="tyo">Tokyo (JPY, 0 dp)</option>
          <option value="lon">London (GBP, 2 dp)</option>
          <option value="kwi">Kuwait City (KWD, 3 dp)</option>
        </select></label>
        <label>Predicted km <input type="range" id="fq-km" min="0.5" max="40" step="0.1" value="8.4"><span class="control-val" id="fq-km-v"></span></label>
        <label>Predicted min <input type="range" id="fq-min" min="2" max="90" step="1" value="21"><span class="control-val" id="fq-min-v"></span></label>
        <label>Current surge (market) <input type="range" id="fq-surge" min="1" max="4" step="0.1" value="1.3"><span class="control-val" id="fq-surge-v"></span></label>
        <label><input type="checkbox" id="fq-toll"> Route has a toll bridge</label>
        <label><input type="checkbox" id="fq-airport"> Airport pickup fee</label>
        <label>Rounding <select id="fq-round"><option value="once" selected>round once at the end (correct)</option><option value="each">round each component (bug)</option><option value="float">float math (bug)</option></select></label>
      </div>
      <div class="fq-break" id="fq-break"></div>
    </div>
    <div class="fq-box">
      <h4>2 · Quote service</h4>
      <div class="controls">
        <label>TTL <input type="range" id="fq-ttl" min="30" max="600" step="30" value="180"><span class="control-val" id="fq-ttl-v"></span></label>
        <label>Idempotency key <input type="text" id="fq-idem" value="sess-7f3a" style="width:110px"></label>
      </div>
      <div class="row">
        <button class="btn btn-primary btn-sm" id="fq-issue">Issue quote</button>
        <button class="btn btn-sm" id="fq-retry">Retry quote (same key)</button>
        <button class="btn btn-sm" id="fq-newkey">New pricing session</button>
      </div>
      <div class="row small">
        <span class="pill" id="fq-clock">server clock 18:41:00</span>
        <button class="btn btn-ghost btn-xs" id="fq-t30">+30 s</button>
        <button class="btn btn-ghost btn-xs" id="fq-t120">+2 min</button>
        <span class="pill" id="fq-kid">active key k1</span>
        <button class="btn btn-ghost btn-xs" id="fq-rotate">Rotate key</button>
        <button class="btn btn-ghost btn-xs" id="fq-retire">Retire old key</button>
      </div>
      <div class="fq-token" id="fq-token">no quote yet</div>
    </div>
    <div class="fq-box">
      <h4>3 · Rider actions & trip</h4>
      <div class="row">
        <button class="btn btn-good btn-sm" id="fq-book">Request ride with quote</button>
        <button class="btn btn-danger btn-sm" id="fq-tamper">Tamper: amount −30%</button>
        <button class="btn btn-sm" id="fq-dest">Change destination</button>
        <button class="btn btn-sm" id="fq-other">Use on another account</button>
      </div>
      <div class="controls">
        <label>Actual route vs predicted <input type="range" id="fq-dev" min="-30" max="80" step="5" value="10"><span class="control-val" id="fq-dev-v"></span></label>
        <label><input type="checkbox" id="fq-riderdetour"> Deviation requested by rider (added stop)</label>
      </div>
      <div class="row"><button class="btn btn-sm" id="fq-complete">Complete trip & charge</button></div>
      <div id="fq-log" style="max-height:220px"></div>
    </div>
  </div>
`)}
`;
  }

  /* ------------------------------------------------------------------ */
  /* Part 6 — scenarios                                                   */
  /* ------------------------------------------------------------------ */
  function partScenarios() {
    return `
<h2>When pricing breaks: Problem → Solution</h2>
${c.scenario({
  title: 'Surge flickers between 1.0× and 2.5× every 30 seconds',
  severity: 'high',
  context: 'A new city launch uses H3 res-9 cells, 30-second windows, no temporal smoothing, and requests as the demand signal.',
  symptoms: ['Riders screenshot 2.5× then 1.0× a minute later; social media complaints', 'Drivers chase red hexes that vanish before they arrive', 'Conversion graph shows a saw-tooth with ~1-minute period', 'Quote "price changed" interstitial rate 5× higher than other cities'],
  rootCause: 'Three compounding causes: (1) cells too small → counts of 0–3 per window are mostly noise; (2) demand measured as requests, which fall when surge rises → negative feedback loop with a delay → oscillation; (3) no EMA/hysteresis so every noisy reading is published.',
  impact: 'Trust erosion, lower conversion at random moments, inefficient driver repositioning, regulator scrutiny ("prices change unpredictably").',
  solutions: [
    { name: 'Fix the signal', how: 'Measure demand as deduplicated eyeballs (pre-price intent), add soon-free supply, apply minimum-evidence shrinkage toward the res-7 parent or city prior.', pros: ['Removes the feedback loop at its root'], cons: ['Eyeball dedup needs care (retries, bots)'], when: 'Always — this is the correct baseline.' },
    { name: 'Smooth in space and time', how: 'k-ring blend (weight 0.3–0.5), asymmetric EMA (α_up 0.5, α_down 0.25), hysteresis 0.2×, max step +0.5×/min, round to 0.1×.', code: { lang: 'python', title: 'Flicker metric used as a release gate', code: `def flicker_index(series):          # published multipliers, one per minute, per cell
    deltas = [abs(b - a) for a, b in zip(series, series[1:])]
    flips = sum(1 for a, b, c in zip(series, series[1:], series[2:]) if (b - a) * (c - b) < 0 and abs(b - a) >= 0.3)
    return sum(deltas) / max(1, len(deltas)), flips

# gate: p95 over cells of flips/hour must be < 2 before a config ships city-wide` }, pros: ['Tunable; measurable with a flicker metric'], cons: ['Adds lag to genuine spikes'], when: 'Tune per city with switchback experiments.' },
    { name: 'Coarser cells where sparse', how: 'Adaptive resolution: res 8 downtown, res 7 in suburbs, decided by historical volume per cell.', pros: ['Better signal-to-noise'], cons: ['Boundaries between resolutions need care'], when: 'Low-density areas, new markets.' },
  ],
  takeaway: 'Flicker is a control-systems bug: noisy sensors + endogenous signal + no damping. Fix the sensor first, then damp, then gate releases on a flicker metric.',
})}

${c.scenario({
  title: 'Riders game surge by walking one block',
  severity: 'medium',
  context: 'Surge is computed per res-8 hex without spatial smoothing. The stadium hex is 3.2×; the hex 300 m east is 1.0×.',
  symptoms: ['Spike of pickups just outside the surge boundary', 'Blog posts: "walk one block to save 60%"', 'Drivers in the stadium hex get fewer requests while neighbors flood'],
  rootCause: 'Sharp spatial discontinuities in price where the underlying market (shared drivers) is continuous. Riders correctly arbitrage the boundary; demand moves but supply is the same pool.',
  impact: 'Surge fails at its job (the stadium area is still under-supplied relative to demand), and the boundary looks arbitrary and unfair.',
  solutions: [
    { name: 'Spatial smoothing', how: 'Blend each hex with its k-ring; the price gradient becomes gentle (3.2 → 2.6 → 1.9 → 1.3). Walking 300 m saves a little, which is fine — it is legitimately a less-contested pickup.', pros: ['Removes cliffs'], cons: ['Dilutes very local hotspots'], when: 'Default.' },
    { name: 'Price on the market, not the pin', how: 'Compute the relevant surge from the supply area that would actually serve the request (drivers within ETA X), not only the pickup hex.', pros: ['Economically correct'], cons: ['More expensive per quote'], when: 'Dense downtowns, events.' },
    { name: 'Suggested pickup points', how: 'Embrace it: the app suggests a nearby pickup spot that is faster/cheaper and less congested (helps traffic around venues).', pros: ['Turns arbitrage into a feature'], cons: ['UX + map data work'], when: 'Venues, airports.' },
  ],
  takeaway: 'If a 300 m walk changes the price 3×, your grid is creating a market boundary that does not exist. Smooth to match the real supply radius.',
})}

${c.scenario({
  title: 'Stale surge after Kafka consumer lag',
  severity: 'critical',
  context: 'A broker rebalance plus a slow checkpoint pauses the aggregation job; consumer lag on the location topic grows to 12 minutes during Friday rush.',
  symptoms: ['Surge store snapshot age climbs from 60 s to 12 min', 'Downtown shows 1.0× while unfulfilled rate jumps to 18%', 'After recovery the job processes the backlog quickly and publishes a huge, already-outdated spike'],
  rootCause: 'The request path trusted the last snapshot regardless of age, and the job published windows computed from backlog as if they were current.',
  impact: 'Under-pricing at peak (no-driver failures), then over-pricing after the spike passed. Both visible to riders.',
  solutions: [
    { name: 'Freshness contract', how: 'Snapshot carries window_end. Pricing service: age < 3 min → use; 3–10 min → decay surge toward 1.0 (or toward the historical forecast for this cell/time); > 10 min → use forecast-only and page on-call.', code: { lang: 'go', title: 'Degrade by snapshot age', code: `func effectiveSurge(s Snapshot, cell string, now time.Time, fc Forecast) int64 {
	age := now.Sub(s.WindowEnd)
	live := s.Bp(cell)
	switch {
	case age < 3*time.Minute:
		return live
	case age < 10*time.Minute:
		// linear blend from live to forecast as the snapshot ages
		w := float64(age-3*time.Minute) / float64(7*time.Minute)
		return int64(float64(live)*(1-w) + float64(fc.Bp(cell, now))*w)
	default:
		metrics.Inc("surge.stale_fallback")
		return fc.Bp(cell, now)
	}
}` }, pros: ['Bounded damage from any pipeline failure'], cons: ['Forecast quality matters'], when: 'Always.' },
    { name: 'Catch-up mode', how: 'When lag > 2 windows, skip publishing intermediate windows; compute only the latest window from the tail (or reset offsets to latest for the supply stream, which is a state stream, not a ledger).', pros: ['No outdated spikes'], cons: ['Loses history for analytics (re-derive offline)'], when: 'Supply/demand counting where only "now" matters.' },
    { name: 'Lag SLOs + isolation', how: 'Alert on consumer lag in seconds (not messages); separate the pricing aggregation from heavyweight analytics consumers; capacity headroom 2× for catch-up.', pros: ['Prevents recurrence'], cons: ['Cost'], when: 'Production.' },
  ],
  takeaway: 'Every derived real-time signal needs an age, and every consumer needs a policy for when that age is too old.',
})}

${c.scenario({
  title: 'Price shown ≠ price charged (quote expired / route changed)',
  severity: 'critical',
  context: 'After a refactor, the request endpoint accepted product + destination and, when the quote token was missing or expired, silently computed a fresh price.',
  symptoms: ['Support tickets: "I was shown $18 and charged $27"', 'Mismatch rate between quote.amount and charge.amount rose from 0.02% to 1.4%', 'Mismatches cluster in high-surge periods and on old app versions'],
  rootCause: 'Fallback path re-priced instead of failing; old app versions did not send the token; long confirm-screen dwell times exceeded TTL.',
  impact: 'Refund costs, regulatory exposure (price transparency rules), app-store reviews.',
  solutions: [
    { name: 'Fail closed, re-quote explicitly', how: 'No valid quote → 409 with a new quote; client shows it and requires a tap. Old clients without token support get a forced-upgrade or server-rendered confirmation.', pros: ['Mismatch becomes impossible by construction'], cons: ['Extra tap for slow riders'], when: 'Always.' },
    { name: 'Freeze inputs in the quote', how: 'The charge path reads amount, surge bp, rate-card version from the consumed quote; recomputation only through a typed re-price event (destination change, rider-requested stop, deviation > threshold attributable to rider).', pros: ['Auditable'], cons: ['Needs a re-price workflow'], when: 'Always.' },
    { name: 'Continuous verification', how: 'Streaming check joining quotes and charges; alert if mismatch-without-reason-code > 0.01%; dashboards by app version and city.', pros: ['Catches regressions in minutes'], cons: ['Another pipeline'], when: 'Production.' },
  ],
  takeaway: 'The quote is a contract. Any code path that charges without a consumed, valid quote or a typed re-price reason is a bug.',
})}

${c.scenario({
  title: 'Emergency event: surge must be capped by policy',
  severity: 'critical',
  context: 'A transit strike and a severe storm hit the same evening; demand triples. Local authorities declare an emergency, and company policy is to cap surge in the affected zone within minutes.',
  symptoms: ['Algorithm wants 4–5× downtown', 'Policy team asks: "how fast can we cap at 1.5×, and can we prove it was applied to every trip?"'],
  rootCause: 'Caps are business/legal policy; they must override the algorithm instantly and be provably enforced, including for quotes issued just before the cap.',
  impact: 'Getting this wrong is front-page news and may violate price-gouging laws.',
  solutions: [
    { name: 'Policy layer with geofence + time window', how: 'Policies {id, polygon or cell set, start, end, cap_bp, products} stored in a config service with audit. The surge computer applies them before publishing; the pricing service applies them again at quote time (defense in depth for stale snapshots).', code: { lang: 'sql', title: 'Policy table', code: `CREATE TABLE surge_policies (
  policy_id   TEXT PRIMARY KEY,
  city        TEXT NOT NULL,
  cells       TEXT[] NOT NULL,          -- H3 cells covered (precomputed from the polygon)
  cap_bp      INT NOT NULL CHECK (cap_bp >= 10000),
  starts_at   TIMESTAMPTZ NOT NULL,
  ends_at     TIMESTAMPTZ,
  reason      TEXT NOT NULL,
  created_by  TEXT NOT NULL,
  approved_by TEXT NOT NULL             -- two-person rule
);` }, pros: ['Seconds to apply; auditable'], cons: ['Polygon → cells precompute must be fast'], when: 'Required.' },
    { name: 'Honor or re-issue in-flight quotes', how: 'Quotes issued before the cap but not yet consumed: on request, apply min(quote, capped price) — never charge more than the cap after the effective time.', pros: ['Provable compliance'], cons: ['Some revenue loss'], when: 'Emergencies.' },
    { name: 'Supply-side alternatives', how: 'With price capped, use driver incentives (guarantees/bonuses paid by the platform), queueing/batching of requests, and clear ETA messaging to manage demand.', pros: ['Keeps service alive without price'], cons: ['Cost to platform'], when: 'Any capped period.' },
  ],
  takeaway: 'Policy beats algorithm: apply caps after the model, enforce them twice, and log enough to prove it for every trip.',
})}
`;
  }

  /* ------------------------------------------------------------------ */
  /* Part 7 — hard questions, quiz, takeaways                             */
  /* ------------------------------------------------------------------ */
  function partEnd() {
    return `
<h2>Capacity math you should be able to do on a whiteboard</h2>
${c.table(
  ['Quantity', 'Assumption', 'Result'],
  [
    ['Estimate QPS (global peak)', '~20M trips/day, ~5 estimates per trip, 3× peak-to-average', '20M×5/86,400×3 ≈ <b>3.5K/s</b> … plus browsing/refresh: plan for ~10–100K/s'],
    ['Routing calls', '1 route per estimate (cache hit 30–60% on hot cell pairs)', '~40–70% of estimate QPS hits routing'],
    ['Surge lookups', '1 per estimate, in-memory map', 'free (≈100 ns); snapshot per city ~20K cells × ~16 B ≈ 320 KB'],
    ['Surge snapshot fan-out', '~500 pricing pods pull every 5 s, ~600 cities', 'cheap: delta snapshots by version; ~100 pulls/s'],
    ['Aggregation input', '5M drivers × 1/10 s (pre-throttled) + 100K eyeballs/s', '~600K events/s → ~30–60 Flink task slots (est.)'],
    ['Aggregation output', '~3M active cells/min globally', '~50K records/s; trivial'],
    ['Quote store', '~10K quotes/s × 3 min TTL × ~500 B', '~1.8M live quotes ≈ 1 GB in Redis (plus replicas)'],
  ]
)}

<h2>Staff-level hard questions</h2>
${c.details('Q1. Why not compute surge synchronously at quote time from live counts?', `<p>Because (a) counting drivers and eyeballs in a k-ring at request time means a geo query + aggregation per quote at ~100K/s — expensive and with p99 risk; (b) two riders 10 ms apart would see different prices from noisy instantaneous counts — instability; (c) you lose the single, auditable snapshot that explains every price. A periodic snapshot gives a consistent "market state" for all quotes in a minute, cheap lookups, and a clean audit trail. The cost is up to ~1 minute of staleness, which smoothing would introduce anyway.</p>`)}
${c.details('Q2. A city has 4 drivers online at 4 am. How do you avoid wild surge from tiny numbers?', `<p>Shrinkage: compute pressure with priors ((d + d0)/(s + s0)), require minimum evidence before deviating from the parent/city prior, use coarser cells (res 7/6) at low density, and cap the max step per minute. Also ask the product question: in very thin markets surge rarely attracts supply in time; ETA transparency and scheduled rides may be better tools than price.</p>`)}
${c.details('Q3. How do you make surge consistent across regions during failover?', `<p>The snapshot is computed per city in that city's home region and replicated (it is small) to the failover region continuously. Quotes are HMAC-signed with keys available in both regions, so a quote issued in region A verifies in region B. Single-use state: the quote-consumed record should live with the trip's home shard; during failover we accept a small risk of double consumption but the trip-level idempotency key (rider + quote id) prevents two trips. If the failover region has no fresh snapshot, the freshness contract degrades to forecast surge. See <a href="#/multi-region-failover">multi-region failover</a>.</p>`)}
${c.details('Q4. How would you evaluate a new surge algorithm without harming the marketplace?', `<p>Offline replay/simulation on historical event logs (counterfactual marketplace simulator with elasticity and driver behavior models) → shadow mode (compute and log, do not apply) to compare outputs and flicker → switchback experiment in a few cities (randomized region×time blocks, washout, guardrails) → staged rollout with automatic rollback on guardrail breach (unfulfilled rate, ETA p90, complaint rate, flicker). Per-user A/B is invalid due to interference.</p>`)}
${c.details('Q5. Multiplier vs additive surge — trade-offs?', `<p>A multiplier scales with trip length: a 40 km airport trip at 2× costs the rider far more extra than a 2 km hop, even though the scarcity is at the <i>pickup</i> (the scarce resource is a driver's time to get there and the opportunity cost of leaving the hot area). An additive amount ties the premium to the scarce moment; it is simpler for drivers to understand as "this pickup pays +$4". Multipliers are simpler to explain to riders and auto-scale across currencies. Many platforms moved driver pay toward additive/upfront amounts while rider prices are upfront and model-driven. Either way: store the inputs, freeze them in the quote.</p>`)}
${c.details('Q6. How do you prevent eyeball inflation from bots or refresh spam?', `<p>Deduplicate per (rider, window) using the idempotent quote key; ignore estimates from unauthenticated or risk-flagged clients; rate-limit estimates per account/device; weigh eyeballs by historical conversion propensity of the session (a rider who typed a destination and opened the product selector is stronger intent than a background refresh). Monitor eyeball/request ratio per cell for anomalies.</p>`)}
${c.details('Q7. The routing engine is degraded and ETA predictions are 30% too low. What happens to pricing and how do you protect it?', `<p>Upfront prices are too low (per-minute part under-predicted), the platform eats the spread to drivers paid on actuals, and ETAs mislead riders. Protections: monitor predicted vs actual minutes/km per city in real time (ratio ~1.0); if the ratio drifts, apply a calibration factor from the recent residuals or fall back to a historical-speed model; alert. Never let a degraded dependency silently move prices — treat the routing model version as a pricing input and record it in the quote.</p>`)}
${c.details('Q8. Design the quote store for 10K quotes/s with single-use guarantees.', `<p>Redis Cluster keyed by quote id: <span class="mono">SET quote:{id} payload EX ttl</span> at issue, <span class="mono">SET quote:{id}:used trip NX EX 900</span> at consume — NX makes consume atomic per key. Durability: async write to the pricing DB (audit) and the trip row stores the quote id with a UNIQUE constraint, which is the ultimate guard if Redis loses data. Memory: ~10K/s × 180 s × 500 B ≈ 900 MB. HMAC verification needs no store lookup; the store is only for single-use and audit.</p>`)}

<h2>Quiz</h2>
${c.quiz([
  { q: 'Why is using ride requests as the demand signal problematic?', options: ['Requests are too few to count', 'Requests are affected by the surge price itself, creating a feedback loop that causes oscillation', 'Requests arrive out of order', 'Requests are not keyed by cell'], answer: 1, explain: 'Requests are post-price demand. Surge suppresses them, which lowers the next surge, which raises requests… Measure pre-price intent (eyeballs) instead.' },
  { q: 'A quote token is HMAC-signed. What does the signature NOT protect against by itself?', options: ['Changing the amount', 'Changing the rider id', 'Replaying the same valid token twice', 'Forging a token without the key'], answer: 2, explain: 'Signatures prove integrity and origin, not uniqueness. Single use needs a consume step (SET NX / UNIQUE constraint).' },
  { q: 'Which rounding approach is correct for a fare in JPY with a 1.3× surge?', options: ['Compute in float64 and round to 2 decimals', 'Round each component to whole yen, then sum', 'Compute in integer micros, round once to 0 decimals at the end', 'Round to the nearest 10 yen always'], answer: 2, explain: 'Integer high-precision intermediate, one rounding step with the currency exponent (JPY = 0). Cash rounding rules, if any, belong in the rate card.' },
  { q: 'Why are switchback experiments preferred over per-user A/B tests for surge algorithms?', options: ['They need fewer users', 'Riders in the two arms share drivers and drivers move between arms, violating independence', 'They are faster to analyze', 'Regulators require them'], answer: 1, explain: 'Marketplace interference (SUTVA violation) biases per-user splits. Randomize region × time blocks instead.' },
  { q: 'The surge snapshot is 9 minutes old because of consumer lag. Best behavior of the pricing service?', options: ['Use it as is', 'Return errors for all quotes', 'Degrade: blend toward a forecast or 1.0× as age grows, and alert', 'Compute surge synchronously from the database'], answer: 2, explain: 'A freshness contract bounds the damage of pipeline failures while keeping quotes available.' },
  { q: 'What does spatial (k-ring) smoothing primarily fix?', options: ['Kafka lag', 'Price cliffs between adjacent cells and noise from small counts', 'Currency rounding', 'Quote replay'], answer: 1, explain: 'Neighbors share the same driver pool; blending removes arbitrary boundaries and reduces noise.' },
  { q: 'An emergency cap of 1.5× is enacted at 19:00. A quote for 2.4× was issued at 18:59 and is used at 19:01. What should happen?', options: ['Charge 2.4× — the quote is a contract', 'Reject the request', 'Charge min(quote, capped price) — never above the cap after the effective time', 'Charge 1.0×'], answer: 2, explain: 'Policy beats algorithm; honoring a lower price is always safe, charging above the cap is not.' },
  { q: 'Why does the quote include the rate-card version and surge snapshot id?', options: ['To make the token bigger', 'So the charge and any audit use the exact inputs from quote time, not "latest"', 'For caching', 'For the client UI'], answer: 1, explain: 'Freezing inputs makes shown = charged and makes every price reproducible.' },
])}

${c.takeaways([
  'Split pricing into a fast request path (estimate/quote, ~100 ms) and an offline-ish streaming pipeline that publishes a versioned surge snapshot every ~minute.',
  'Money is int64 minor units + currency; compute in micros, round once, per-currency exponent; surge in basis points.',
  'A quote is a signed, single-use, idempotent contract carrying every pricing input (rate card, snapshot, route). Shown = charged by construction.',
  'Measure demand as pre-price intent (deduplicated eyeballs), not requests — otherwise the controller oscillates.',
  'Smoothing (k-ring, asymmetric EMA, hysteresis, max step) trades responsiveness for stability; tune it with switchback experiments and a flicker metric.',
  'Every derived signal has an age; consumers degrade gracefully when it is stale.',
  'Policy caps (legal, emergency) are applied after the algorithm and enforced twice, with an audit trail.',
  'Price by market conditions (where/when), not by who; keep every price explainable.',
])}
`;
  }

  /* ------------------------------------------------------------------ */
  /* LAB 1 wiring — surge heatmap simulator                               */
  /* ------------------------------------------------------------------ */
  function wireSurge(root, ctx) {
    const $ = (id) => root.querySelector('#' + id);
    if (!$('sp-map')) return;
    const COLS = 16, ROWS = 10, N = COLS * ROWS, S3 = Math.sqrt(3), HIST = 120;
    const VENUE = 3 + 2 * COLS, AIRPORT = 14 + 8 * COLS, DOWNTOWN = { c: 8, r: 5 };
    const BASE_EYEBALLS = 12; // per tick (30 s) city-wide at 1.0x
    const log = sim.logger($('sp-log'), { max: 80 });

    const center = (i) => {
      const col = i % COLS, row = Math.floor(i / COLS);
      return { x: S3 * (col + 0.5 * (row & 1)) + S3 / 2, y: 1.5 * row + 1 };
    };
    const centers = Array.from({ length: N }, (_, i) => center(i));
    function hexAt(x, y) {
      const px = x - S3 / 2, py = y - 1;
      const q = (S3 / 3) * px - py / 3, r = (2 / 3) * py;
      let cx = q, cz = r, cy = -cx - cz;
      let rx = Math.round(cx), ry = Math.round(cy), rz = Math.round(cz);
      const dx = Math.abs(rx - cx), dy = Math.abs(ry - cy), dz = Math.abs(rz - cz);
      if (dx > dy && dx > dz) rx = -ry - rz;
      else if (dy > dz) ry = -rx - rz;
      else rz = -rx - ry;
      const row = rz, col = rx + (rz - (rz & 1)) / 2;
      if (row < 0 || row >= ROWS || col < 0 || col >= COLS) return -1;
      return row * COLS + col;
    }
    const NB_EVEN = [[1, 0], [0, -1], [-1, -1], [-1, 0], [-1, 1], [0, 1]];
    const NB_ODD = [[1, 0], [1, -1], [0, -1], [-1, 0], [0, 1], [1, 1]];
    function nb1(i) {
      const col = i % COLS, row = Math.floor(i / COLS);
      const out = [];
      (row & 1 ? NB_ODD : NB_EVEN).forEach(([dc, dr]) => {
        const c2 = col + dc, r2 = row + dr;
        if (c2 >= 0 && c2 < COLS && r2 >= 0 && r2 < ROWS) out.push(r2 * COLS + c2);
      });
      return out;
    }
    const RING1 = Array.from({ length: N }, (_, i) => nb1(i));
    const RING2 = Array.from({ length: N }, (_, i) => {
      const s = new Set(RING1[i]);
      RING1[i].forEach((j) => RING1[j].forEach((k) => s.add(k)));
      s.delete(i);
      return [...s];
    });
    const dens = centers.map((p, i) => {
      const d = centers[DOWNTOWN.r * COLS + DOWNTOWN.c];
      const dist2 = (p.x - d.x) ** 2 + (p.y - d.y) ** 2;
      let v = 0.25 + 1.7 * Math.exp(-dist2 / (2 * 3.2 * 3.2));
      if (i === AIRPORT) v += 1.2;
      return v;
    });
    const densSum = dens.reduce((a, b) => a + b, 0);
    const densCum = [];
    dens.reduce((acc, v, i) => ((densCum[i] = acc + v), acc + v), 0);
    let S = null, paused = false, acc = 0, selected = DOWNTOWN.r * COLS + DOWNTOWN.c;

    function P() {
      return {
        sens: +$('sp-sens').value, wsp: +$('sp-wsp').value, k: +$('sp-k').value, alpha: +$('sp-alpha').value,
        cap: +$('sp-cap').value, eps: +$('sp-eps').value, drivers: +$('sp-drivers').value, resp: +$('sp-resp').value,
        signal: $('sp-signal').value, hyst: $('sp-hyst').checked, emerg: $('sp-emerg').checked, speed: +$('sp-speed').value,
      };
    }
    function labels() {
      const p = P();
      $('sp-sens-v').textContent = p.sens.toFixed(1);
      $('sp-wsp-v').textContent = p.wsp.toFixed(2);
      $('sp-alpha-v').textContent = p.alpha.toFixed(2);
      $('sp-cap-v').textContent = p.cap.toFixed(1) + '×';
      $('sp-eps-v').textContent = p.eps.toFixed(1);
      $('sp-drivers-v').textContent = p.drivers;
      $('sp-resp-v').textContent = Math.round(p.resp * 100) + '%';
    }
    function randHexByDensity(r) {
      const x = r() * densSum;
      let lo = 0, hi = N - 1;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (densCum[mid] < x) lo = mid + 1;
        else hi = mid;
      }
      return lo;
    }
    function jitter(i, r) {
      const c0 = centers[i];
      return { x: c0.x + (r() - 0.5) * 1.2, y: c0.y + (r() - 0.5) * 1.0 };
    }
    function makeDriver(r) {
      const h = randHexByDensity(r);
      const pos = jitter(h, r);
      return { x: pos.x, y: pos.y, state: 'open', tx: 0, ty: 0, moving: false, dest: -1, pickup: -1, off: 0 };
    }
    function reset() {
      const p = P();
      const r = sim.rng(42);
      S = {
        r, t: 0,
        drivers: Array.from({ length: p.drivers }, () => makeDriver(r)),
        spike: new Float64Array(N), rain: 0,
        dPrev: new Float64Array(N), dir: new Int8Array(N), ema: new Float64Array(N).fill(1), pub: new Float64Array(N).fill(1),
        hRaw: [], hPub: [], hD: [], hS: [],
        unf: new Uint8Array(N),
        win: [], flicker: 0, flickerWarned: false,
      };
      for (let i = 0; i < N; i++) { S.hRaw.push([]); S.hPub.push([]); S.hD.push([]); S.hS.push([]); }
      log.clear && log.clear();
      log.log('City ready: ' + p.drivers + ' drivers, ~' + BASE_EYEBALLS + ' eyeballs / 30 s at 1.0×. Click a hex to chart it.', 'info');
    }
    function poisson(lam, r) {
      if (lam <= 0) return 0;
      if (lam > 30) return Math.max(0, Math.round(lam + Math.sqrt(lam) * (r() + r() + r() - 1.5) * 2));
      const L = Math.exp(-lam);
      let k = 0, prod = r();
      while (prod > L) { k++; prod *= r(); }
      return k;
    }
    function syncDriverCount(p) {
      const r = S.r;
      while (S.drivers.length < p.drivers) S.drivers.push(makeDriver(r));
      if (S.drivers.length > p.drivers) {
        // remove open drivers first
        S.drivers.sort((a, b) => (a.state === 'open' ? 0 : 1) - (b.state === 'open' ? 0 : 1));
        S.drivers.splice(0, S.drivers.length - p.drivers);
      }
    }
    function moveToward(d, tx, ty, speed) {
      const dx = tx - d.x, dy = ty - d.y, dist = Math.hypot(dx, dy);
      if (dist <= speed) { d.x = tx; d.y = ty; return true; }
      d.x += (dx / dist) * speed;
      d.y += (dy / dist) * speed;
      return false;
    }

    function tick() {
      const p = P(), r = S.r;
      syncDriverCount(p);
      S.t++;
      const capEff = p.emerg ? Math.min(1.5, p.cap) : p.cap;
      // 1) supply snapshot (before matching)
      const hexOf = S.drivers.map((d) => (d.off > 0 ? -1 : hexAt(d.x, d.y)));
      const openBy = Array.from({ length: N }, () => []);
      const soon = new Float64Array(N);
      S.drivers.forEach((d, k) => {
        if (d.off > 0) return;
        if (d.state === 'open' && hexOf[k] >= 0) openBy[hexOf[k]].push(k);
        else if (d.state === 'trip' && d.dest >= 0) {
          const c0 = centers[d.dest];
          if (Math.hypot(c0.x - d.x, c0.y - d.y) < 2.2) soon[d.dest] += 1;
        }
      });
      const openCount = openBy.map((a) => a.length);
      // 2) demand: eyeballs → conversion → matching
      const eyes = new Float64Array(N), reqs = new Float64Array(N);
      let E = 0, R = 0, M = 0, U = 0, W = 0;
      const rainMult = S.rain > 0 ? 1.8 : 1;
      S.unf.fill(0);
      for (let i = 0; i < N; i++) {
        const lam = (BASE_EYEBALLS * dens[i] / densSum) * rainMult + S.spike[i];
        const e = poisson(lam, r);
        eyes[i] = e;
        E += e;
        W += e * S.pub[i];
        const conv = Math.pow(S.pub[i], -p.eps);
        for (let j = 0; j < e; j++) {
          if (r() >= conv) continue;
          reqs[i]++;
          R++;
          let pool = openBy[i];
          if (!pool.length) {
            // dispatch searches the k=1 ring, then k=2 (~1–1.5 km)
            let cand = RING1[i].filter((h) => openBy[h].length);
            if (!cand.length) cand = RING2[i].filter((h) => openBy[h].length);
            if (cand.length) pool = openBy[cand[Math.floor(r() * cand.length)]];
          }
          if (pool.length) {
            const k = pool.pop();
            const d = S.drivers[k];
            d.state = 'pickup';
            d.pickup = i;
            d.dest = randHexByDensity(r);
            d.moving = false;
            M++;
          } else {
            U++;
            S.unf[i] = 1;
          }
        }
      }
      // decay events
      for (let i = 0; i < N; i++) S.spike[i] *= 0.86;
      if (S.rain > 0 && --S.rain === 0) log.log('Rain stopped', 'dim');
      // 3) move drivers; complete trips
      let done = 0;
      S.drivers.forEach((d) => {
        if (d.off > 0) {
          d.off--;
          return;
        }
        if (d.state === 'pickup') {
          const c0 = centers[d.pickup];
          if (moveToward(d, c0.x, c0.y, 1.0)) d.state = 'trip';
        } else if (d.state === 'trip') {
          const c0 = centers[d.dest];
          if (moveToward(d, c0.x + (r() - 0.5) * 0.6, c0.y + (r() - 0.5) * 0.6, 0.9)) {
            d.state = 'open';
            d.moving = false;
            done++;
            if (d.leave) {
              d.leave = false;
              d.off = 60 + Math.floor(r() * 40);
            }
          }
        } else {
          const h = hexAt(d.x, d.y);
          if (h < 0) {
            const c0 = centers[DOWNTOWN.r * COLS + DOWNTOWN.c];
            moveToward(d, c0.x, c0.y, 0.6);
            return;
          }
          if (d.moving) {
            if (moveToward(d, d.tx, d.ty, 0.6)) d.moving = false;
          } else if (r() < p.resp) {
            let best = h;
            RING2[h].forEach((j) => { if (S.pub[j] > S.pub[best]) best = j; });
            if (S.pub[best] - S.pub[h] >= 0.3) {
              const t0 = jitter(best, r);
              d.tx = t0.x; d.ty = t0.y; d.moving = true;
            }
          } else if (r() < 0.08) {
            const nbs = RING1[h];
            const j = nbs[Math.floor(r() * nbs.length)];
            if (dens[j] >= dens[h] * 0.8 || r() < 0.3) {
              const t0 = jitter(j, r);
              d.tx = t0.x; d.ty = t0.y; d.moving = true;
            }
          }
        }
      });
      // 4) surge computer
      const sig = p.signal === 'requests' ? reqs : eyes;
      const press = new Float64Array(N), rawNo = new Float64Array(N);
      for (let i = 0; i < N; i++) {
        const d = sig[i] + S.dPrev[i]; // 1-minute window = 2 ticks
        press[i] = (d + 2) / (openCount[i] + 0.5 * soon[i] + 2); // priors shrink tiny counts
        rawNo[i] = Math.min(capEff, 1 + p.sens * Math.max(0, press[i] - 1.2));
      }
      S.dPrev = Float64Array.from(sig);
      let flick = 0;
      for (let i = 0; i < N; i++) {
        const ring = p.k === 2 ? RING2[i] : RING1[i];
        let s = 0;
        ring.forEach((j) => (s += press[j]));
        const sm = (1 - p.wsp) * press[i] + p.wsp * (ring.length ? s / ring.length : press[i]);
        const target = Math.min(p.cap, 1 + p.sens * Math.max(0, sm - 1.2));
        const a = p.hyst && target < S.ema[i] ? p.alpha / 2 : p.alpha;
        S.ema[i] = a * target + (1 - a) * S.ema[i];
        let v = Math.round(Math.min(S.ema[i], capEff) * 10) / 10;
        const prev = S.pub[i];
        let nv = v;
        if (p.hyst && Math.abs(v - prev) < 0.2 && !(S.ema[i] < 1.05 && prev > 1)) nv = prev;
        if (S.ema[i] < 1.05) nv = Math.max(1, Math.min(nv, 1.0));
        nv = Math.max(1, Math.min(nv, capEff));
        const dlt = nv - prev;
        if (Math.abs(dlt) >= 0.15) {
          const dir = dlt > 0 ? 1 : -1;
          if (S.dir[i] && dir !== S.dir[i]) flick++;
          S.dir[i] = dir;
        }
        S.pub[i] = nv;
        const push = (arr, val) => { arr.push(val); if (arr.length > HIST) arr.shift(); };
        push(S.hRaw[i], rawNo[i]);
        push(S.hPub[i], nv);
        push(S.hD[i], sig[i]);
        push(S.hS[i], openCount[i]);
      }
      const fl = (flick / N) * 120; // direction reversals per hex per hour
      S.flicker = S.t < 3 ? fl : S.flicker * 0.95 + fl * 0.05;
      if (S.flicker > 1 && !S.flickerWarned) {
        S.flickerWarned = true;
        log.log('⚠ Flicker index ' + S.flicker.toFixed(1) + ': published prices are oscillating — riders see random price jumps', 'warn');
      } else if (S.flicker < 0.4 && S.flickerWarned) {
        S.flickerWarned = false;
        log.log('Flicker back under control (' + S.flicker.toFixed(1) + ')', 'ok');
      }
      S.win.push({ E, R, M, U, W, done });
      if (S.win.length > 20) S.win.shift();
      S.openTotal = openCount.reduce((a, b) => a + b, 0);
    }

    function colorFor(m) {
      const t = Math.max(0, Math.min(1, (m - 1) / 2.2));
      const stops = [[0, [30, 41, 59]], [0.35, [234, 179, 8]], [0.65, [249, 115, 22]], [1, [239, 68, 68]]];
      for (let s = 1; s < stops.length; s++) {
        if (t <= stops[s][0]) {
          const [t0, c0] = stops[s - 1], [t1, c1] = stops[s];
          const f = (t - t0) / (t1 - t0);
          return 'rgb(' + c0.map((v, j) => Math.round(v + (c1[j] - v) * f)).join(',') + ')';
        }
      }
      return 'rgb(239,68,68)';
    }
    let geo = { size: 20, ox: 0, oy: 0 };
    function draw() {
      const cv = $('sp-map');
      const pc = sim.prepCanvas(cv);
      if (!pc) return;
      const { ctx: g, w, h } = pc;
      const size = Math.max(6, Math.min(w / ((COLS + 0.6) * S3), h / (1.5 * ROWS + 0.6)));
      const ox = (w - (COLS + 0.5) * S3 * size) / 2, oy = (h - (1.5 * ROWS + 0.5) * size) / 2;
      geo = { size, ox, oy };
      const X = (x) => ox + x * size, Y = (y) => oy + y * size;
      for (let i = 0; i < N; i++) {
        const c0 = centers[i];
        g.beginPath();
        for (let k = 0; k < 6; k++) {
          const ang = (Math.PI / 180) * (60 * k - 30);
          const px = X(c0.x) + size * 0.96 * Math.cos(ang), py = Y(c0.y) + size * 0.96 * Math.sin(ang);
          if (k === 0) g.moveTo(px, py);
          else g.lineTo(px, py);
        }
        g.closePath();
        g.fillStyle = colorFor(S.pub[i]);
        g.fill();
        if (S.unf[i]) {
          g.strokeStyle = '#ef4444';
          g.lineWidth = 2;
          g.stroke();
        }
        if (i === selected) {
          g.strokeStyle = '#ffffff';
          g.lineWidth = 2.5;
          g.stroke();
        }
        if (S.pub[i] >= 1.1 && size > 14) {
          g.fillStyle = S.pub[i] > 2 ? '#fff' : '#0b1220';
          g.font = Math.round(size * 0.45) + 'px ui-monospace, monospace';
          g.textAlign = 'center';
          g.textBaseline = 'middle';
          g.fillText(S.pub[i].toFixed(1), X(c0.x), Y(c0.y) + size * 0.3);
        }
      }
      [[VENUE, '★'], [AIRPORT, '✈']].forEach(([i, sym]) => {
        g.fillStyle = '#e2e8f0';
        g.font = Math.round(size * 0.8) + 'px sans-serif';
        g.textAlign = 'center';
        g.textBaseline = 'middle';
        g.fillText(sym, X(centers[i].x), Y(centers[i].y) - size * 0.2);
      });
      S.drivers.forEach((d) => {
        if (d.off > 0) return;
        g.fillStyle = d.state === 'open' ? '#22c55e' : '#60a5fa';
        g.beginPath();
        g.arc(X(d.x), Y(d.y), Math.max(1.5, size * 0.12), 0, Math.PI * 2);
        g.fill();
      });
      g.textAlign = 'left';
      g.textBaseline = 'alphabetic';
    }
    function charts() {
      const i = selected;
      const col = i % COLS, row = Math.floor(i / COLS);
      $('sp-sel-title').textContent = 'Selected hex (' + col + ',' + row + ')' + (i === VENUE ? ' — venue' : i === AIRPORT ? ' — airport' : '') + ': raw multiplier (no smoothing) vs published';
      sim.lineChart($('sp-ts'), {
        series: [
          { name: 'raw (unsmoothed)', color: sim.colors.muted, data: S.hRaw[i] },
          { name: 'published', color: sim.colors.miss, data: S.hPub[i] },
        ],
        yMin: 1, yMax: Math.max(2, P().cap + 0.2), fmtY: (v) => v.toFixed(1) + '×', xLabel: 'last 60 min',
      });
      sim.lineChart($('sp-ts2'), {
        series: [
          { name: 'demand signal / tick', color: sim.colors.db, data: S.hD[i] },
          { name: 'open drivers', color: sim.colors.hit, data: S.hS[i] },
        ],
        xLabel: 'last 60 min',
      });
    }
    function stats() {
      const sum = (k) => S.win.reduce((a, w) => a + w[k], 0);
      const E = sum('E'), R = sum('R'), M = sum('M'), U = sum('U'), W = sum('W'), D = sum('done');
      const n = Math.max(1, S.win.length);
      const set = (id, v, tone) => {
        const el = $(id);
        el.querySelector('.stat-value').textContent = v;
        el.className = 'stat' + (tone ? ' stat-' + tone : '');
      };
      const avg = E ? W / E : 1;
      set('sp-st-avg', avg.toFixed(2) + '×', avg > 2 ? 'bad' : avg > 1.3 ? 'warn' : 'good');
      set('sp-st-trips', sim.fmt((D / n) * 120));
      const po = E ? 1 - R / E : 0;
      set('sp-st-priced', sim.pct(po, 0), po > 0.35 ? 'bad' : po > 0.2 ? 'warn' : 'good');
      const uf = R ? U / R : 0;
      set('sp-st-unf', sim.pct(uf, 0), uf > 0.15 ? 'bad' : uf > 0.05 ? 'warn' : 'good');
      set('sp-st-flicker', S.flicker.toFixed(2), S.flicker > 1 ? 'bad' : S.flicker > 0.4 ? 'warn' : 'good');
      set('sp-st-open', String(S.openTotal || 0) + ' / ' + S.drivers.filter((d) => !(d.off > 0)).length);
      const mm = Math.floor(S.t / 2), ss = (S.t % 2) * 30;
      $('sp-clock').textContent = 't = ' + String(Math.floor(mm / 60)).padStart(2, '0') + ':' + String(mm % 60).padStart(2, '0') + ':' + String(ss).padStart(2, '0');
    }
    function render() {
      draw();
      charts();
      stats();
    }

    labels();
    reset();
    render();
    ['sp-sens', 'sp-wsp', 'sp-alpha', 'sp-cap', 'sp-eps', 'sp-drivers', 'sp-resp'].forEach((id) => $(id).addEventListener('input', labels));
    $('sp-emerg').addEventListener('change', () => {
      log.log($('sp-emerg').checked ? '🚨 Emergency policy active: published surge capped at 1.5× immediately (applied after the algorithm)' : 'Emergency policy lifted', $('sp-emerg').checked ? 'err' : 'ok');
      render();
    });
    $('sp-signal').addEventListener('change', () => {
      log.log($('sp-signal').value === 'requests' ? 'Demand signal = requests: surge now suppresses its own input (feedback loop). Watch flicker.' : 'Demand signal = eyeballs (pre-price intent).', $('sp-signal').value === 'requests' ? 'warn' : 'info');
    });
    $('sp-concert').addEventListener('click', () => {
      S.spike[VENUE] += 22;
      RING1[VENUE].forEach((j) => (S.spike[j] += 6));
      log.log('🎤 Concert ends at ★ — ~20K people leave; eyeballs spike around the venue', 'warn');
    });
    $('sp-rain').addEventListener('click', () => {
      S.rain = 40;
      log.log('🌧 Rainstorm: city-wide demand ×1.8 for 20 minutes', 'warn');
    });
    $('sp-shift').addEventListener('click', () => {
      let n = 0, later = 0;
      S.drivers.forEach((d) => {
        if (d.off > 0 || S.r() >= 0.35) return;
        if (d.state === 'open') {
          d.off = 60 + Math.floor(S.r() * 40);
          n++;
        } else {
          d.leave = true;
          later++;
        }
      });
      log.log('🚗 Shift change: ' + n + ' open drivers log off now, ' + later + ' more after their current trip (back in ~30–50 min)', 'warn');
    });
    $('sp-pause').addEventListener('click', () => {
      paused = !paused;
      $('sp-pause').textContent = paused ? '▶ Resume' : '⏸ Pause';
    });
    $('sp-reset').addEventListener('click', () => {
      reset();
      render();
    });
    $('sp-map').addEventListener('click', (ev) => {
      const rect = $('sp-map').getBoundingClientRect();
      const x = (ev.clientX - rect.left - geo.ox) / geo.size, y = (ev.clientY - rect.top - geo.oy) / geo.size;
      const h = hexAt(x, y);
      if (h >= 0) {
        selected = h;
        render();
      }
    });
    ctx.interval(() => {
      if (paused || !S) return;
      acc += 50;
      if (acc < P().speed) return;
      acc = 0;
      tick();
      render();
    }, 50);
  }

  /* ------------------------------------------------------------------ */
  /* Tiny SHA-256 + HMAC (for the quote lab; no external libs)            */
  /* ------------------------------------------------------------------ */
  const SHA = (function () {
    const primes = [];
    for (let n = 2; primes.length < 64; n++) {
      let ok = true;
      for (let d = 2; d * d <= n; d++) if (n % d === 0) { ok = false; break; }
      if (ok) primes.push(n);
    }
    const frac = (x) => ((x - Math.floor(x)) * 4294967296) | 0;
    const K = primes.map((p) => frac(Math.cbrt(p)));
    const H0 = primes.slice(0, 8).map((p) => frac(Math.sqrt(p)));
    const rotr = (x, n) => (x >>> n) | (x << (32 - n));
    function sha256(bytes) {
      const m = bytes.slice();
      const bitLen = bytes.length * 8;
      m.push(0x80);
      while (m.length % 64 !== 56) m.push(0);
      const hi = Math.floor(bitLen / 4294967296), lo = bitLen >>> 0;
      m.push((hi >>> 24) & 255, (hi >>> 16) & 255, (hi >>> 8) & 255, hi & 255, (lo >>> 24) & 255, (lo >>> 16) & 255, (lo >>> 8) & 255, lo & 255);
      const H = H0.slice();
      const w = new Array(64);
      for (let i = 0; i < m.length; i += 64) {
        for (let t = 0; t < 16; t++) w[t] = (m[i + 4 * t] << 24) | (m[i + 4 * t + 1] << 16) | (m[i + 4 * t + 2] << 8) | m[i + 4 * t + 3];
        for (let t = 16; t < 64; t++) {
          const s0 = rotr(w[t - 15], 7) ^ rotr(w[t - 15], 18) ^ (w[t - 15] >>> 3);
          const s1 = rotr(w[t - 2], 17) ^ rotr(w[t - 2], 19) ^ (w[t - 2] >>> 10);
          w[t] = (w[t - 16] + s0 + w[t - 7] + s1) | 0;
        }
        let [a, b, c2, d, e, f, g, h] = H;
        for (let t = 0; t < 64; t++) {
          const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
          const ch = (e & f) ^ (~e & g);
          const t1 = (h + S1 + ch + K[t] + w[t]) | 0;
          const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
          const maj = (a & b) ^ (a & c2) ^ (b & c2);
          const t2 = (S0 + maj) | 0;
          h = g; g = f; f = e; e = (d + t1) | 0; d = c2; c2 = b; b = a; a = (t1 + t2) | 0;
        }
        [a, b, c2, d, e, f, g, h].forEach((v, j) => (H[j] = (H[j] + v) | 0));
      }
      const out = [];
      H.forEach((v) => out.push((v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255));
      return out;
    }
    const utf8 = (s) => Array.from(unescape(encodeURIComponent(s))).map((ch) => ch.charCodeAt(0));
    function hmac(keyStr, msgStr) {
      let key = utf8(keyStr);
      if (key.length > 64) key = sha256(key);
      while (key.length < 64) key.push(0);
      const inner = sha256(key.map((b) => b ^ 0x36).concat(utf8(msgStr)));
      return sha256(key.map((b) => b ^ 0x5c).concat(inner));
    }
    const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    function b64u(bytes) {
      let s = '';
      for (let i = 0; i < bytes.length; i += 3) {
        const n = (bytes[i] << 16) | ((bytes[i + 1] || 0) << 8) | (bytes[i + 2] || 0);
        s += B64[(n >> 18) & 63] + B64[(n >> 12) & 63];
        if (i + 1 < bytes.length) s += B64[(n >> 6) & 63];
        if (i + 2 < bytes.length) s += B64[n & 63];
      }
      return s;
    }
    function unb64u(s) {
      const out = [];
      let buf = 0, bits = 0;
      for (const ch of s) {
        const v = B64.indexOf(ch);
        if (v < 0) continue;
        buf = (buf << 6) | v;
        bits += 6;
        if (bits >= 8) {
          bits -= 8;
          out.push((buf >> bits) & 255);
        }
      }
      return decodeURIComponent(escape(String.fromCharCode.apply(null, out)));
    }
    const hex = (bytes) => bytes.map((b) => (b < 16 ? '0' : '') + b.toString(16)).join('');
    return { sha256, hmac, b64u, unb64u, utf8, hex };
  })();

  /* ------------------------------------------------------------------ */
  /* LAB 2 wiring — fare estimator & quote lifecycle                      */
  /* ------------------------------------------------------------------ */
  function wireQuote(root, ctx) {
    const $ = (id) => root.querySelector('#' + id);
    if (!$('fq-break')) return;
    const log = sim.logger($('fq-log'), { max: 80 });
    // Illustrative rate cards (NOT real Uber prices). Amounts in major units; converted to micros.
    const CARDS = {
      sf: { cur: 'USD', sym: '$', exp: 2, base: 2.5, perMin: 0.35, perKm: 1.1, booking: 2.75, min: 8, toll: 7, airport: 5, taxBp: 0 },
      mum: { cur: 'INR', sym: '₹', exp: 2, base: 50, perMin: 1.5, perKm: 12, booking: 10, min: 80, toll: 85, airport: 150, taxBp: 500 },
      tyo: { cur: 'JPY', sym: '¥', exp: 0, base: 500, perMin: 55, perKm: 260, booking: 100, min: 800, toll: 1320, airport: 1000, taxBp: 1000 },
      lon: { cur: 'GBP', sym: '£', exp: 2, base: 2.5, perMin: 0.2, perKm: 1.25, booking: 0.55, min: 6, toll: 2.5, airport: 7, taxBp: 2000 },
      kwi: { cur: 'KWD', sym: 'KD ', exp: 3, base: 0.35, perMin: 0.03, perKm: 0.12, booking: 0.2, min: 1, toll: 0, airport: 1, taxBp: 0 },
    };
    const MIC = 1000000;
    const toMicros = (x) => Math.round(x * MIC);
    const div = (exp) => Math.pow(10, 6 - exp);
    const roundMinor = (micros, exp) => Math.floor((micros + div(exp) / 2) / div(exp));
    const fmtMinor = (minor, cd) => {
      const neg = minor < 0;
      const a = Math.abs(minor);
      const p10 = Math.pow(10, cd.exp);
      const major = Math.floor(a / p10), frac = a % p10;
      return (neg ? '−' : '') + cd.sym + major.toLocaleString('en-US') + (cd.exp ? '.' + String(frac).padStart(cd.exp, '0') : '');
    };
    const DROPS = ['882a1072cbfffff', '882a100f57fffff'];
    const st = {
      clock: 1717267260, keys: { k1: 'demo-secret-k1-7c1f' }, active: 'k1', retired: {}, keyN: 1,
      quotes: {}, idem: {}, token: null, dropIdx: 0, trip: null, reqKeys: {}, snapV: 1,
    };

    function P() {
      return {
        city: $('fq-city').value, km: +$('fq-km').value, min: +$('fq-min').value, surge: +$('fq-surge').value,
        toll: $('fq-toll').checked, airport: $('fq-airport').checked, round: $('fq-round').value, ttl: +$('fq-ttl').value,
        idem: $('fq-idem').value.trim(), dev: +$('fq-dev').value, riderDetour: $('fq-riderdetour').checked,
      };
    }
    function labels() {
      const p = P();
      $('fq-km-v').textContent = p.km.toFixed(1) + ' km';
      $('fq-min-v').textContent = p.min + ' min';
      $('fq-surge-v').textContent = p.surge.toFixed(1) + '×';
      $('fq-ttl-v').textContent = p.ttl + ' s';
      $('fq-dev-v').textContent = (p.dev > 0 ? '+' : '') + p.dev + '%';
      const d = new Date(st.clock * 1000);
      $('fq-clock').textContent = 'server clock ' + d.toISOString().slice(11, 19) + ' UTC';
      $('fq-kid').textContent = 'active key ' + st.active + (Object.keys(st.keys).length > 1 ? ' (verifiers accept: ' + Object.keys(st.keys).join(', ') + ')' : '');
    }

    // Correct fare: integer micros, round once.
    function fare(cd, km, min, surgeBp, opt) {
      const base = toMicros(cd.base), pm = toMicros(cd.perMin), pk = toMicros(cd.perKm);
      const km10 = Math.round(km * 10);
      const timeDist = base + pm * min + Math.round((pk * km10) / 10);
      const surged = Math.round((timeDist * surgeBp) / 10000);
      const fees = toMicros(cd.booking) + (opt.toll ? toMicros(cd.toll) : 0) + (opt.airport ? toMicros(cd.airport) : 0);
      const pre = surged + fees;
      const sub = Math.max(pre, toMicros(cd.min));
      const tax = Math.round((sub * cd.taxBp) / 10000);
      return {
        rows: [
          ['Base fare', base], ['Time: ' + min + ' min × ' + cd.perMin, pm * min], ['Distance: ' + km.toFixed(1) + ' km × ' + cd.perKm, Math.round((pk * km10) / 10)],
          ['Surge ' + (surgeBp / 10000).toFixed(2) + '× on time+distance', surged - timeDist], ['Booking fee (not surged)', toMicros(cd.booking)],
          ['Tolls', opt.toll ? toMicros(cd.toll) : 0], ['Airport fee', opt.airport ? toMicros(cd.airport) : 0],
          ['Minimum-fare top-up', sub - pre], ['Tax ' + (cd.taxBp / 100) + '%', tax],
        ],
        totalMicros: sub + tax,
        minor: roundMinor(sub + tax, cd.exp),
        timeDist,
      };
    }
    function buggyMinor(cd, km, min, surge, opt, mode) {
      if (mode === 'each') {
        const s = (x) => roundMinor(toMicros(x), cd.exp);
        let t = s(cd.base * surge) + s(cd.perMin * min * surge) + s(cd.perKm * km * surge) + s(cd.booking) + (opt.toll ? s(cd.toll) : 0) + (opt.airport ? s(cd.airport) : 0);
        t = Math.max(t, s(cd.min));
        return t + s((t / Math.pow(10, cd.exp)) * cd.taxBp / 10000);
      }
      let f = (cd.base + cd.perMin * min + cd.perKm * km) * surge + cd.booking + (opt.toll ? cd.toll : 0) + (opt.airport ? cd.airport : 0);
      f = Math.max(f, cd.min);
      f = f * (1 + cd.taxBp / 10000);
      return Math.floor(f * Math.pow(10, cd.exp)); // truncation through binary floating point
    }
    function renderFare() {
      const p = P(), cd = CARDS[p.city];
      const bp = Math.round(p.surge * 10000);
      const F = fare(cd, p.km, p.min, bp, p);
      const show = (m) => fmtMinor(roundMinor(m, cd.exp), cd) + (m % div(cd.exp) ? ' <span class="dim">(' + (m / MIC).toFixed(6) + ')</span>' : '');
      const rows = F.rows.filter((r) => r[1] !== 0).map((r) => [r[0], show(r[1])]);
      rows.push(['<b>Total (rounded once, ' + cd.cur + ' exponent ' + cd.exp + ')</b>', '<b>' + fmtMinor(F.minor, cd) + '</b>']);
      let note = '';
      if (p.round !== 'once') {
        const bug = buggyMinor(cd, p.km, p.min, p.surge, p, p.round);
        const diff = bug - F.minor;
        note = '<div class="small ' + (diff ? 'bad' : 'muted') + '">' + (p.round === 'each' ? 'Per-component rounding' : 'Float math + truncation') + ' gives ' + fmtMinor(bug, cd) + ' → ' + (diff ? 'differs by ' + diff + ' minor unit(s). Multiply by ~20M trips/day.' : 'same total for these inputs — try other km/min values (e.g. 8.3 km, 17 min, 1.3×), or Tokyo/Kuwait.') + '</div>';
      }
      $('fq-break').innerHTML = c.table(['Component', 'Amount'], rows) + note;
      return { F, cd, bp };
    }

    function canonical(o) {
      return JSON.stringify(Object.keys(o).sort().reduce((a, k) => ((a[k] = o[k]), a), {}));
    }
    function sign(payload) {
      const body = canonical(payload);
      return SHA.b64u(SHA.utf8(body)) + '.' + SHA.b64u(SHA.hmac(st.keys[payload.kid], body));
    }
    function showToken() {
      if (!st.token) {
        $('fq-token').textContent = 'no quote yet';
        return;
      }
      let body = '';
      try {
        body = JSON.stringify(JSON.parse(SHA.unb64u(st.token.split('.')[0])), null, 1);
      } catch (e) {
        body = '(unparseable)';
      }
      const left = st.curQuote ? st.curQuote.exp - st.clock : 0;
      $('fq-token').innerHTML = '<div class="small">token (' + st.token.length + ' chars): ' + c.esc(st.token.slice(0, 64)) + '…' + c.esc(st.token.slice(-22)) + '</div><pre style="margin:6px 0 0 0;white-space:pre-wrap">' + c.esc(body) + '</pre><div class="small ' + (left > 0 ? 'good' : 'bad') + '">' + (left > 0 ? 'valid for ' + left + ' s more' : 'EXPIRED ' + -left + ' s ago') + '</div>';
    }
    function issue(fromRetry) {
      const p = P();
      if (!p.idem) return log.log('Idempotency key required', 'err');
      const prev = st.idem[p.idem];
      if (prev && prev.exp > st.clock) {
        st.token = prev.token;
        st.curQuote = prev;
        log.log('↩ Same idempotency key "' + c.esc(p.idem) + '" → returned the SAME quote ' + prev.qid + ' (' + prev.amtStr + '), even though market surge is now ' + p.surge.toFixed(1) + '×. No new eyeball counted.', 'hit');
        showToken();
        return;
      }
      if (prev && fromRetry) log.log('Previous quote for this key expired → issuing a fresh one at current market conditions', 'dim');
      const { F, cd, bp } = renderFare();
      const qid = 'q_' + SHA.hex(SHA.sha256(SHA.utf8(p.idem + st.clock + Math.random()))).slice(0, 10);
      const payload = {
        qid, rid: 'rider_8812', prod: 'uberx', pu: '882a100d2bfffff', do: DROPS[st.dropIdx], amt: F.minor, cur: cd.cur, surge: bp,
        snap: 'surge-' + p.city + '#v' + st.snapV++, rc: 'ratecard-' + p.city + '-uberx-v57', iat: st.clock, exp: st.clock + p.ttl, kid: st.active,
        km10: Math.round(p.km * 10), min: p.min,
      };
      const token = sign(payload);
      const rec = Object.assign({}, payload, { token, amtStr: fmtMinor(F.minor, cd), consumedBy: null, city: p.city, toll: p.toll, airport: p.airport });
      st.quotes[qid] = rec;
      st.idem[p.idem] = rec;
      st.token = token;
      st.curQuote = rec;
      st.trip = null;
      log.log('🧾 Issued ' + qid + ': ' + rec.amtStr + ' at ' + (bp / 10000).toFixed(1) + '× (kid ' + st.active + ', TTL ' + p.ttl + ' s). Stored in quote store with TTL.', 'ok');
      showToken();
    }
    function verify(token, riderId, drop) {
      const steps = [];
      const fail = (m) => ({ ok: false, steps, why: m });
      const parts = (token || '').split('.');
      if (parts.length !== 2) return fail('malformed token');
      let body, p;
      try {
        body = SHA.unb64u(parts[0]);
        p = JSON.parse(body);
      } catch (e) {
        return fail('malformed payload');
      }
      steps.push('parse ✓');
      const key = st.keys[p.kid];
      if (!key) return fail('unknown or retired key id "' + p.kid + '" → re-quote');
      steps.push('kid ' + p.kid + ' ✓');
      const expect = SHA.b64u(SHA.hmac(key, body));
      let diff = expect.length ^ parts[1].length;
      for (let i = 0; i < Math.min(expect.length, parts[1].length); i++) diff |= expect.charCodeAt(i) ^ parts[1].charCodeAt(i);
      if (diff) return fail('HMAC mismatch — token was modified (expected …' + expect.slice(-8) + ', got …' + parts[1].slice(-8) + ')');
      steps.push('HMAC ✓');
      if (st.clock > p.exp + 5) return fail('expired ' + (st.clock - p.exp) + ' s ago → 409 QUOTE_EXPIRED + new quote shown to rider');
      steps.push('not expired ✓');
      if (p.rid !== riderId) return fail('quote bound to ' + p.rid + ', presented by ' + riderId);
      if (p.do !== drop) return fail('quote bound to dropoff ' + p.do + ' but request is for ' + drop + ' → re-quote');
      steps.push('rider+route binding ✓');
      return { ok: true, steps, p };
    }
    function book(riderId, deviceKey) {
      if (!st.token) return log.log('Issue a quote first', 'warn');
      const v = verify(st.token, riderId, DROPS[st.dropIdx]);
      if (!v.ok) {
        log.log('✗ REJECTED: ' + c.esc(v.why) + '  <span class="dim">[' + v.steps.join(' → ') + ']</span>', 'err');
        return;
      }
      const q = st.quotes[v.p.qid];
      const reqKey = riderId + '|' + v.p.qid + '|' + deviceKey;
      if (q.consumedBy) {
        if (st.reqKeys[reqKey]) {
          log.log('↩ Retry with same request idempotency key → returning existing trip ' + q.consumedBy + ' (no second trip, no second hold)', 'hit');
        } else {
          log.log('✗ REJECTED: quote ' + q.qid + ' already consumed by ' + q.consumedBy + ' (SET quote:' + q.qid + ':used NX → nil). Replay blocked.', 'err');
        }
        return;
      }
      q.consumedBy = 'T-' + Math.floor(1000 + Math.random() * 9000);
      st.reqKeys[reqKey] = q.consumedBy;
      st.trip = { id: q.consumedBy, q };
      log.log('✓ ACCEPTED [' + v.steps.join(' → ') + ' → consume NX ✓]. Trip ' + q.consumedBy + ' created at locked price ' + q.amtStr, 'ok');
    }
    function complete() {
      if (!st.trip) return log.log('Book a trip first', 'warn');
      const p = P(), q = st.trip.q, cd = CARDS[q.city];
      const actKm = (q.km10 / 10) * (1 + p.dev / 100), actMin = Math.max(1, Math.round(q.min * (1 + p.dev / 100)));
      const actual = fare(cd, actKm, actMin, q.surge, { toll: q.toll, airport: q.airport });
      let charge = q.amt, reason = 'UPFRONT_HONORED';
      if (p.dev > 25 && p.riderDetour) {
        charge = actual.minor;
        reason = 'REPRICED_RIDER_CHANGE (frozen rate card ' + q.rc + ' + frozen surge ' + (q.surge / 10000).toFixed(1) + '×, actual route)';
      }
      const driverPay = roundMinor(Math.round(((actual.timeDist * q.surge) / 10000) * 0.75), cd.exp);
      log.log('🏁 ' + st.trip.id + ' completed: actual ' + actKm.toFixed(1) + ' km / ' + actMin + ' min. Rider charged <b>' + fmtMinor(charge, cd) + '</b> [' + reason + ']. Driver paid on actual time+distance incl. surge (illustrative 75% share): ' + fmtMinor(driverPay, cd) + '.', charge === q.amt ? 'ok' : 'warn');
      if (charge === q.amt && p.dev > 25) log.log('Route was ' + p.dev + '% longer but not rider-requested (traffic/detour by routing) → platform absorbs the difference; rider pays the quote.', 'info');
      st.trip = null;
    }
    function tamper() {
      if (!st.token) return log.log('Issue a quote first', 'warn');
      const [b] = st.token.split('.');
      const p = JSON.parse(SHA.unb64u(b));
      p.amt = Math.round(p.amt * 0.7);
      st.token = SHA.b64u(SHA.utf8(canonical(p))) + '.' + st.token.split('.')[1];
      log.log('😈 Client edited amt to ' + p.amt + ' minor units and kept the old signature', 'warn');
      showToken();
    }

    labels();
    renderFare();
    ['fq-city', 'fq-km', 'fq-min', 'fq-surge', 'fq-toll', 'fq-airport', 'fq-round', 'fq-ttl', 'fq-dev', 'fq-riderdetour'].forEach((id) => {
      $(id).addEventListener('input', () => { labels(); renderFare(); });
      $(id).addEventListener('change', () => { labels(); renderFare(); });
    });
    $('fq-issue').addEventListener('click', () => issue(false));
    $('fq-retry').addEventListener('click', () => issue(true));
    $('fq-newkey').addEventListener('click', () => {
      $('fq-idem').value = 'sess-' + Math.random().toString(16).slice(2, 6);
      log.log('New pricing session id ' + $('fq-idem').value + ' (next quote samples current surge)', 'dim');
    });
    const adv = (s) => () => {
      st.clock += s;
      labels();
      showToken();
      log.log('⏱ server clock +' + s + ' s', 'dim');
    };
    $('fq-t30').addEventListener('click', adv(30));
    $('fq-t120').addEventListener('click', adv(120));
    $('fq-rotate').addEventListener('click', () => {
      st.keyN++;
      const kid = 'k' + st.keyN;
      st.keys[kid] = 'demo-secret-' + kid + '-' + Math.random().toString(16).slice(2, 6);
      st.active = kid;
      labels();
      log.log('🔑 Rotated: new quotes signed with ' + kid + '; verifiers still accept older kids until retired (grace ≥ max TTL)', 'info');
    });
    $('fq-retire').addEventListener('click', () => {
      const old = Object.keys(st.keys).filter((k) => k !== st.active);
      if (!old.length) return log.log('No old key to retire', 'dim');
      const live = Object.values(st.quotes).filter((q) => old.includes(q.kid) && !q.consumedBy && q.exp > st.clock).length;
      old.forEach((k) => delete st.keys[k]);
      labels();
      log.log('🗑 Retired ' + old.join(', ') + '. ' + (live ? live + ' unexpired quote(s) signed with it now fail verification — retire only after max TTL has passed!' : 'No live quotes used it — safe.'), live ? 'err' : 'ok');
    });
    $('fq-book').addEventListener('click', () => book('rider_8812', 'phone-A'));
    $('fq-tamper').addEventListener('click', tamper);
    $('fq-dest').addEventListener('click', () => {
      st.dropIdx = 1 - st.dropIdx;
      log.log('📍 Rider changed destination to cell ' + DROPS[st.dropIdx] + ' (quote still bound to the old one)', 'warn');
    });
    $('fq-other').addEventListener('click', () => book('rider_5531', 'phone-Z'));
    const replayBtn = document.createElement('button');
    replayBtn.className = 'btn btn-sm';
    replayBtn.textContent = 'Replay from 2nd device';
    replayBtn.addEventListener('click', () => book('rider_8812', 'phone-B'));
    $('fq-other').after(replayBtn);
    $('fq-complete').addEventListener('click', complete);
    ctx.onCleanup(() => {});
  }

  CA.register({
    id: 'surge-pricing',
    section: 'platform',
    order: 130,
    title: 'Pricing, Fare Estimates & Surge',
    level: 'Expert',
    minutes: 45,
    labs: 2,
    tags: ['pricing', 'surge', 'h3', 'flink', 'kafka', 'quote', 'hmac', 'ema', 'switchback', 'upfront pricing', 'currency'],
    summary: 'From rate cards in integer micros to signed single-use quotes and a streaming surge pipeline over H3 cells: smoothing, caps, elasticity, experiments, and keeping the price shown equal to the price charged.',
    render(root, ctx) {
      root.innerHTML = partIntro() + partFare() + partSurge() + partLab1() + partQuoteLab() + partScenarios() + partEnd();
      wireSurge(root, ctx);
      wireQuote(root, ctx);
    },
  });
})();
