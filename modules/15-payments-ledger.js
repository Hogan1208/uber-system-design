/* Module 15 — Payments: Authorization, Ledger & Idempotency */
(function () {
  const { c, sim } = CA;

  /* ------------------------------------------------------------------ */
  /* Part 1 — framing, money flow, interview                              */
  /* ------------------------------------------------------------------ */
  function partIntro() {
    return `
<style>
  .m-payments-ledger .lg-grid { display:grid; grid-template-columns: repeat(auto-fit, minmax(210px, 1fr)); gap:8px; margin:8px 0; }
  .m-payments-ledger .lg-acct { border:1px solid var(--border); border-radius:10px; background:var(--bg2); padding:6px 8px; font-family:var(--mono); font-size:.78em; }
  .m-payments-ledger .lg-acct h5 { margin:0 0 4px 0; font-size:1em; display:flex; justify-content:space-between; }
  .m-payments-ledger .lg-t { display:grid; grid-template-columns:1fr 1fr; border-top:1px solid var(--border); }
  .m-payments-ledger .lg-t > div { padding:2px 4px; min-height:1.3em; }
  .m-payments-ledger .lg-t > div:first-child { border-right:1px solid var(--border); }
  .m-payments-ledger .lg-flash { outline:2px solid var(--accent); }
  .m-payments-ledger .lg-tb { font-family:var(--mono); font-size:.9em; padding:6px 10px; border-radius:8px; margin:6px 0; }
  .m-payments-ledger .lg-ok { background:rgba(22,163,74,.15); border:1px solid rgba(22,163,74,.5); }
  .m-payments-ledger .lg-bad { background:rgba(220,38,38,.15); border:1px solid rgba(220,38,38,.5); }
  .m-payments-ledger canvas.pay-seq { height:340px; }
  .m-payments-ledger canvas.lg-hot { height:220px; }
  .m-payments-ledger .lg-journal td, .m-payments-ledger .lg-journal th { font-family:var(--mono); font-size:.8em; }
</style>

<h2>Money is the one place where "eventually" is not good enough</h2>
<p>Everything else in a ride-hailing system tolerates a little staleness: a driver dot 2 s old, a surge multiplier one window behind,
an ETA off by a minute. Payments do not. A rider charged twice, a driver paid for a trip that was refunded, or a dollar that leaves
the company with no matching record is a real incident — financially, legally (money transmission, tax, audit rules), and for trust.
The design goals flip compared with the rest of the stack:</p>
<ul>
  <li><b>Correctness &gt; latency.</b> A capture that takes 800 ms is fine; a capture that happens twice is not.</li>
  <li><b>Every money movement is recorded exactly once</b> in an append-only, double-entry ledger whose books always balance.</li>
  <li><b>Every external call is idempotent</b>, because the network <i>will</i> make you retry calls whose outcome you do not know.</li>
  <li><b>Reconciliation is part of the design</b>, not an afterthought: you assume your records and the PSP's records will diverge and you
  build the machinery that finds and fixes every divergence.</li>
</ul>

${c.stats([
  { label: 'Trips / day (public, 2024: ~11B/yr)', value: '~30M' },
  { label: 'PSP calls per trip (auth, capture, tip, retries; est.)', value: '3–5' },
  { label: 'Peak PSP calls/s (est.)', value: '~5K' },
  { label: 'Ledger lines / day (est.)', value: '~500M' },
  { label: 'Countries / currencies', value: '70+ / 50+' },
  { label: 'Acceptable double charges', value: '0' },
])}

<h3>The money flow of one card trip</h3>
${c.diagram(`
 RIDER APP                PAYMENTS PLATFORM                                   PSPs / BANKS
 ─────────                ───────────────────────────────────────────         ─────────────────────
 add card ──────────────▶ token vault proxy ─────────────────────────────────▶ PSP vault: card → token
   (card data never touches Uber servers in the clear when using PSP SDK/hosted fields)

 request ride ──────────▶ risk check ─▶ AUTHORIZE (hold upfront fare + buffer) ─▶ issuer places hold
                          │ attempt row: AUTH_PENDING → AUTHORIZED (or DECLINED → ask for new method)
 trip ends   ─(event)───▶ compute final fare ─▶ CAPTURE (≤ authorized; or re-auth if higher) ─▶ funds move
                          │ ledger: Dr rider receivable / Cr driver payable, Cr platform revenue
 tip (≤ N days later) ──▶ separate AUTH+CAPTURE (idempotent per tip intent)
 refund / adjustment ───▶ REFUND (partial/full, linked to capture) ──────────▶ funds back to card

 nightly ───────────────▶ RECONCILIATION: our attempts + ledger  ⟷  PSP settlement & report files
 weekly / instant ──────▶ DRIVER PAYOUTS: Dr driver payable / Cr bank (batched ACH/SEPA or instant to debit card)
`, 'Every arrow that crosses into a PSP is an external side effect: it must carry an idempotency key and be recorded in the ledger exactly once.')}

<h2>Interview: "Design payments for Uber"</h2>
${c.dialogue([
  { who: 'i', text: 'A rider requests a ride. When and how do you charge them?' },
  { who: 'bad', text: 'When the trip ends we call Stripe with the fare. If it fails we retry a few times. We store the result in the trips table.' },
  { who: 'note', text: 'Three red flags: no authorization before the trip (fraud and declined cards discovered after the service was delivered), blind retries (double charges on timeouts), and money stored as a mutable column on another domain\'s table (no audit trail, no balances).' },
  { who: 'c', text: 'Two phases. At request time we run a risk check and place an <b>authorization hold</b> for the upfront fare plus a buffer (say +15–20%, capped) on the default method. That catches declined/stolen cards before a driver is dispatched. When the trip completes, the trip service emits TripCompleted through its outbox; the payment service computes the final amount and <b>captures</b> against the authorization. If the final fare exceeds the hold (long detour), we do an incremental auth or a new auth+capture. Every call carries an idempotency key derived from the business intent, e.g. <span class="mono">trip_123:final_capture</span>.' },
  { who: 'i', text: 'Your capture call to the PSP times out after 10 seconds. Did you charge the rider?' },
  { who: 'c', text: 'Unknown — and the design has to admit that. The attempt row moves to <b>UNKNOWN</b>, not FAILED. Then we resolve it: retry with the <i>same</i> idempotency key (the PSP returns the original result instead of charging again), or query the PSP by key / merchant reference. Only if the PSP has no record do we mark it FAILED and decide whether to retry. Never mint a new key for a retry of the same intent — that is exactly how a timeout becomes a double charge.' },
  { who: 'i', text: 'What if the PSP doesn\'t support idempotency keys in that country?' },
  { who: 'c', text: 'Then we fall back to a unique merchant reference (our attempt id) on every request, and before any retry we <b>look up</b> by that reference (most acquirers support search by merchant reference, sometimes only via a report a few minutes later). If lookup is impossible, we do not auto-retry captures; we park the attempt as UNKNOWN and let reconciliation against the settlement file decide. A delayed charge is a support ticket; a double charge is a refund, a chargeback risk and a trust incident.' },
  { who: 'i', text: 'Where do balances live? Do you keep a balance column per driver?' },
  { who: 'c', text: 'Balances are <b>derived</b> from an append-only, <b>double-entry</b> ledger. Each business event becomes one journal transaction whose lines sum to zero, e.g. trip completion: Dr rider receivable 25.00, Cr driver payable 18.75, Cr platform revenue 6.25. We may cache a balance per account for reads, but it is updated in the same transaction as the lines and can always be recomputed. Amounts are integers in minor units with an explicit currency; no floats anywhere.' },
  { who: 'i', text: 'Every trip credits "platform revenue". 5K postings per second to one account row — that\'s a hot spot.' },
  { who: 'c', text: 'Yes; a single row update with synchronous replication holds the lock for ~2–10 ms, so one account caps at a few hundred to ~1K writes/s. Fixes: (1) don\'t maintain a running balance for system accounts at all — append lines only and compute balances by periodic aggregation; (2) split into N <b>sub-accounts</b> (revenue#0..#63) chosen by hash of transaction id, with the logical balance = sum; (3) batch: post per-trip lines to the rider and driver accounts in real time but roll up platform-side entries per minute. Riders and drivers are naturally sharded; only system accounts are hot.' },
  { who: 'i', text: 'How do you know the whole thing is correct?' },
  { who: 'good', text: 'Three independent checks. (1) Invariants at write time: each transaction balances per currency, idempotency key unique, amounts within the authorization. (2) Continuous checks: trial balance = 0 per currency per shard; every TripCompleted has exactly one capture; every capture has ledger lines. (3) Daily <b>reconciliation</b> against PSP settlement files and bank statements: three-way match of our attempt records, our ledger, and the PSP\'s report; every mismatch becomes a ticket or an automated fix (refund a duplicate, record an unrecorded charge, resolve UNKNOWNs). Target: unexplained difference = 0, aged breaks tracked as a metric.' },
  { who: 'note', text: 'What made the good answer staff-level: it names the unknown-outcome problem explicitly, prefers lookups over blind retries, derives balances instead of storing them, quantifies the hot-account limit, and treats reconciliation as a first-class system with its own SLO.' },
], 'Payments design interview')}
`;
  }

  /* ------------------------------------------------------------------ */
  /* Part 2 — payment flows in detail                                     */
  /* ------------------------------------------------------------------ */
  function partFlows() {
    return `
<h2>Adding a payment method: tokenization and PCI scope</h2>
<p>Storing raw card numbers (PAN) puts every system that touches them in <b>PCI DSS</b> scope: quarterly scans, strict network
segmentation, audited key management, and so on. The standard way out is to make sure card data goes from the phone straight to the
PSP (or to a tiny, isolated vault), and that the rest of the platform only ever sees a <b>token</b>.</p>
${c.steps([
  { title: 'Client-side collection', html: 'The app uses the PSP SDK / hosted fields. Card number, expiry and CVC are sent directly to the PSP over TLS; the PSP returns a single-use token or a reusable payment-method id.' },
  { title: 'Verification', html: 'Zero- or low-amount authorization (and 3-D Secure / SCA where the region requires it, e.g. EU PSD2) proves the card is live. CVC is never stored — PCI forbids storing it after authorization.' },
  { title: 'Store the reference, not the card', html: 'Payment profile row: <span class="mono">(user_id, method_id, psp, psp_token, brand, last4, exp, billing_country, fingerprint, status)</span>. The fingerprint (PSP-provided hash of the PAN) lets risk detect one card on 40 accounts without seeing the card.' },
  { title: 'Network tokens & account updater', html: 'Card networks can replace an expired/reissued card transparently (network tokens, account updater), which measurably reduces "card expired" declines on stored credentials.' },
  { title: 'Multi-PSP portability', html: 'If you route between PSPs, either vault cards in a PSP-neutral vault (a small PCI-scoped service of your own or a third-party vault) or accept that each method is bound to the PSP that tokenized it.' },
])}
${c.callout('key', 'Scope reduction is architecture', 'The fewer services that can see a PAN, the smaller the audit, the smaller the blast radius of a breach, and the faster everyone else can ship. Draw the PCI boundary on your architecture diagram during the interview.')}

<h2>Authorization, capture and everything in between</h2>
${c.table(['Operation', 'When', 'What it does', 'Gotchas'], [
  ['Authorize (hold)', 'Ride request (after risk check)', 'Issuer reserves funds; no money moves yet', 'Holds expire (often ~7 days, varies by network/issuer/MCC); debit cards show the hold as a pending charge — users notice and complain'],
  ['Incremental auth / re-auth', 'Final fare > hold (detour, waiting time, tolls)', 'Increase the hold or create a new auth', 'Not supported everywhere; fallback = capture the hold + separate charge for the delta'],
  ['Capture', 'Trip completed (or cancellation fee)', 'Moves funds up to the authorized amount', 'Partial capture releases the remainder; some networks allow only one capture per auth'],
  ['Void / reversal', 'Trip cancelled without fee, NO_DRIVERS', 'Releases the hold immediately', 'If you forget, the hold lingers until expiry — a top support complaint'],
  ['Refund', 'After capture (partial or full)', 'Returns money to the card', 'Linked to the original capture; can\'t exceed captured minus already refunded; takes days to appear'],
  ['Chargeback', 'Rider disputes with their bank', 'Bank pulls funds back + fee; you can contest with evidence', 'Chargeback ratio above network thresholds triggers monitoring programs and fines'],
])}

<h3>Picking the hold amount</h3>
<p>Hold too little and you often need a second authorization (which can fail after the service is delivered); hold too much and debit-card
users see a scary pending amount and you increase decline rates. A practical rule (illustrative): <span class="mono">hold = min(upfront_fare × 1.2, upfront_fare + cap)</span>,
per market, tuned from the distribution of final/upfront ratios. With upfront pricing most trips capture exactly the quoted fare, so the buffer
mostly covers rider-initiated changes (added stops, destination changes) and tips are authorized separately.</p>

<h3>Tips, split fares, wallets, cash</h3>
${c.tabs([
  { label: 'Tips', html: `<p>Tips arrive minutes to days after the trip. Each tip is its own <b>intent</b> with key <span class="mono">trip_id:tip:client_tip_id</span>: auth+capture (or an incremental capture if still within the original auth window and supported). 100% of the tip goes to driver payable — the ledger makes that auditable. Edits ("change tip from $2 to $5") are modeled as new intents (delta), never as updates of the old one.</p>` },
  { label: 'Split fare', html: `<p>One trip, N payers. Each participant gets their own authorization at acceptance time and their own capture of <span class="mono">fare / N</span> (+ a small per-person fee in some markets). Remainder cents go to the trip owner (deterministic rounding). If a participant's capture fails, policy decides: charge the owner the shortfall (common) and open a receivable on the participant. The ledger has one receivable per payer; the driver payable is credited once for the whole fare.</p>` },
  { label: 'Wallet & credits', html: `<p>Uber Cash / promotions / gift cards are internal stored value: a liability account per user ("we owe you $20"). Paying with credits is a pure ledger transfer (Dr user credits liability / Cr rider receivable) — no PSP call. Ordering rule: promotions first, then credits, then card for the remainder; each leg idempotent. Stored value is regulated (e-money, breakage/escheatment rules) so the ledger must be precise per jurisdiction.</p>` },
  { label: 'Cash markets', html: `<p>In cash markets the driver collects the fare, so the money flow is reversed: the driver now <b>owes</b> the platform its service fee. Ledger: Dr driver receivable (fee) / Cr platform revenue. The fee is netted against the driver's future card-trip earnings or collected via top-ups; exposure limits stop a driver accumulating unlimited debt. This is why the "driver balance" must support negative values.</p>` },
  { label: 'Cancellation fees', html: `<p>Charged when the rider cancels after the grace period or no-shows: capture against the existing hold (smaller amount), release the rest. The driver gets most of it (driver payable). The decision is made by the trip state machine; payments only executes an idempotent <span class="mono">trip_id:cancel_fee</span> intent.</p>` },
])}

<h3>Driver payouts</h3>
<p>Driver earnings accumulate as <b>driver payable</b> (a liability: money Uber owes the driver). Payouts move it out:</p>
${c.table(['Mode', 'Mechanics', 'Cost / risk'], [
  ['Weekly batch', 'Cut-off (e.g. Monday 04:00 local) → compute payable balance per driver → net negatives (cash fees, adjustments) → bank file (ACH / SEPA / local rails) → payout entries Dr driver payable / Cr bank', 'Cheap; batch failures (wrong account) bounce back days later → reverse the entry and notify'],
  ['Instant pay', 'Driver taps "cash out" → push to debit card / instant rails → immediate entry with a fee', 'Fraud risk (account takeover drains earnings) → step-up auth, velocity limits, new-device holds'],
  ['Negative balance', 'Cash-trip fees exceed card earnings', 'Net against future earnings, or require top-up; cap exposure per driver'],
])}
${c.code('sql', `-- Weekly payout batch: one row per driver, computed from the ledger (not from a mutable balance column)
INSERT INTO payout_batch_items (batch_id, driver_id, currency, amount_minor, idempotency_key)
SELECT :batch_id, a.owner_id, l.currency, SUM(l.amount_minor) * -1,
       CONCAT('payout:', :batch_id, ':', a.owner_id, ':', l.currency)
FROM ledger_lines l
JOIN accounts a ON a.account_id = l.account_id
WHERE a.type = 'DRIVER_PAYABLE'
  AND l.posted_at < :cutoff
GROUP BY a.owner_id, l.currency
HAVING SUM(l.amount_minor) < 0;          -- credit balance = we owe the driver (credits are negative here)
-- Each item is then executed with its idempotency key; the payout journal entry is posted
-- (Dr driver payable / Cr bank clearing) in the same transaction that marks the item SENT.`, 'Payout batch from ledger lines')}

<h3>Currency, FX and rounding</h3>
<ul>
  <li><b>Integers in minor units</b> plus ISO-4217 currency on every amount. Exponent varies: JPY 0 decimals, USD 2, BHD/KWD 3. Never floats.</li>
  <li>The rider is charged in the trip's local currency; the PSP settles to Uber in a settlement currency. FX gains/losses get their own ledger accounts, booked at the rate the PSP actually used (from the settlement file), not at a mid-market rate guessed at trip time.</li>
  <li>Cross-border cards: the issuer may convert again (the rider sees a different number in their bank app) — not your ledger's problem, but your support team's.</li>
  <li><b>Rounding rule</b>: compute in high precision (e.g. micro-units), round once at the boundary (banker's or half-up as the market requires), and assign remainders deterministically (split fares, fee splits) so sums always reconcile exactly.</li>
</ul>
${c.code('python', `from decimal import Decimal, ROUND_HALF_UP

EXP = {"USD": 2, "JPY": 0, "KWD": 3, "EUR": 2, "INR": 2}

def to_minor(amount: Decimal, ccy: str) -> int:
    q = Decimal(1).scaleb(-EXP[ccy])            # 0.01 for USD, 1 for JPY
    return int((amount.quantize(q, rounding=ROUND_HALF_UP)).scaleb(EXP[ccy]))

def split(total_minor: int, n: int) -> list[int]:
    """Split so that parts differ by at most 1 minor unit and sum exactly to total."""
    base, rem = divmod(total_minor, n)
    return [base + (1 if i < rem else 0) for i in range(n)]   # owner (i=0) absorbs the remainder first

assert sum(split(2501, 3)) == 2501      # [834, 834, 833]`, 'Minor units and remainder-safe splitting')}
`;
  }

  /* ------------------------------------------------------------------ */
  /* Part 3 — double-entry ledger                                         */
  /* ------------------------------------------------------------------ */
  function partLedger() {
    return `
<h2>The double-entry ledger</h2>
<p>Double-entry bookkeeping is a 500-year-old consistency protocol: every movement of value is recorded as a <b>transaction</b> with at least
two <b>lines</b> (postings), and the signed amounts of the lines sum to <b>zero</b> per currency. Money is never created or destroyed by a bug
— it can only move between accounts, and if anything ever doesn't balance you know immediately. Conventions used here: debits positive,
credits negative, amounts in minor units.</p>

<h3>Chart of accounts (simplified)</h3>
${c.table(['Account', 'Type', 'Normal balance', 'Meaning'], [
  ['rider_receivable:{rider}', 'Asset', 'Debit', 'Rider owes us for a completed trip, until captured'],
  ['psp_clearing:{psp}:{ccy}', 'Asset', 'Debit', 'PSP has captured money it has not settled to our bank yet'],
  ['bank:{entity}:{ccy}', 'Asset', 'Debit', 'Cash in our bank account'],
  ['driver_payable:{driver}', 'Liability', 'Credit', 'We owe the driver (fare share + tips − fees)'],
  ['user_credits:{user}', 'Liability', 'Credit', 'Stored value / Uber Cash we owe the user'],
  ['platform_revenue:{entity}#{shard}', 'Revenue', 'Credit', 'Service fee earned (sharded to avoid a hot row)'],
  ['refunds_contra:{entity}', 'Contra-revenue', 'Debit', 'Refunds and goodwill adjustments'],
  ['psp_fees:{psp}', 'Expense', 'Debit', 'Processing fees deducted at settlement'],
  ['tax_payable:{jurisdiction}', 'Liability', 'Credit', 'Indirect taxes collected on behalf of authorities'],
])}

<h3>One trip in journal entries ($25.00 fare, 25% service fee, $5 tip, later $3 partial refund)</h3>
${c.table(['#', 'Business event', 'Lines (Dr +, Cr −) in cents', 'Σ'], [
  ['1', 'Trip completed', 'rider_receivable +2500 · driver_payable −1875 · platform_revenue#17 −625', '0'],
  ['2', 'Fare captured by PSP', 'psp_clearing +2500 · rider_receivable −2500', '0'],
  ['3', 'Tip captured', 'psp_clearing +500 · driver_payable −500', '0'],
  ['4', 'Partial refund (platform-funded)', 'refunds_contra +300 · psp_clearing −300', '0'],
  ['5', 'PSP settlement (net of refund; fee 2.9% + 30¢ per capture = 103 + 45)', 'bank +2552 · psp_fees +148 · psp_clearing −2700', '0'],
  ['6', 'Weekly driver payout', 'driver_payable +2375 · bank −2375', '0'],
])}
<p>After all six: rider_receivable = 0 (paid), psp_clearing = 0 (settled), driver_payable = 0 (paid out), bank = +177, platform_revenue = −625 (credit),
refunds = +300, psp_fees = +148. Sum of all balances = 0. Every number on a driver statement, a rider receipt, and the company's P&amp;L is a
query over these lines.</p>

<h3>Schema</h3>
${c.code('sql', `CREATE TABLE accounts (
  account_id     BIGINT PRIMARY KEY,
  owner_type     VARCHAR(16) NOT NULL,          -- RIDER | DRIVER | SYSTEM
  owner_id       BIGINT,
  type           VARCHAR(32) NOT NULL,          -- RIDER_RECEIVABLE, DRIVER_PAYABLE, PLATFORM_REVENUE, ...
  currency       CHAR(3) NOT NULL,
  allow_negative BOOLEAN NOT NULL DEFAULT TRUE,
  UNIQUE (owner_type, owner_id, type, currency)
);

CREATE TABLE ledger_transactions (
  txn_id           BIGINT PRIMARY KEY,           -- snowflake-style id
  idempotency_key  VARCHAR(128) NOT NULL UNIQUE, -- e.g. 'trip_123:final_capture'
  event_type       VARCHAR(32) NOT NULL,
  reference_id     VARCHAR(64) NOT NULL,         -- trip id, payout id, refund id
  effective_at     TIMESTAMP(6) NOT NULL,        -- business time (may be in the past for corrections)
  posted_at        TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6)
);

CREATE TABLE ledger_lines (
  txn_id        BIGINT NOT NULL REFERENCES ledger_transactions(txn_id),
  line_no       SMALLINT NOT NULL,
  account_id    BIGINT NOT NULL REFERENCES accounts(account_id),
  currency      CHAR(3) NOT NULL,
  amount_minor  BIGINT NOT NULL,                 -- + debit, - credit; never 0
  PRIMARY KEY (txn_id, line_no)
);
-- Append-only: the service role has INSERT + SELECT only. Corrections are NEW reversing transactions.

CREATE TABLE account_balances (                  -- optional cache, updated in the same txn
  account_id    BIGINT PRIMARY KEY,
  balance_minor BIGINT NOT NULL,
  version       BIGINT NOT NULL
);`, 'Ledger tables')}

${c.code('go', `// PostTransaction validates and atomically appends a balanced transaction.
// Exactly-once: the idempotency key is UNIQUE in the same database transaction as the lines.
func (l *Ledger) PostTransaction(ctx context.Context, t Txn) (TxnID, error) {
	sums := map[string]int64{}
	for _, ln := range t.Lines {
		if ln.Amount == 0 {
			return 0, ErrZeroLine
		}
		sums[ln.Currency] += ln.Amount
	}
	for ccy, s := range sums {
		if s != 0 { // the double-entry invariant, per currency
			return 0, fmt.Errorf("unbalanced %s transaction: sum=%d", ccy, s)
		}
	}
	tx, err := l.db.BeginTx(ctx, &sql.TxOptions{Isolation: sql.LevelReadCommitted})
	if err != nil {
		return 0, err
	}
	defer tx.Rollback()

	id := l.ids.Next()
	_, err = tx.ExecContext(ctx,
		"INSERT INTO ledger_transactions (txn_id, idempotency_key, event_type, reference_id, effective_at) VALUES (?,?,?,?,?)",
		id, t.IdemKey, t.Type, t.Ref, t.EffectiveAt)
	if isDuplicateKey(err) {
		return l.lookupByKey(ctx, t.IdemKey) // already posted: return the original txn id
	} else if err != nil {
		return 0, err
	}
	for i, ln := range t.Lines {
		if _, err := tx.ExecContext(ctx,
			"INSERT INTO ledger_lines (txn_id, line_no, account_id, currency, amount_minor) VALUES (?,?,?,?,?)",
			id, i, ln.Account, ln.Currency, ln.Amount); err != nil {
			return 0, err
		}
		if ln.MaintainBalance { // user-facing accounts only; system accounts are aggregated offline
			res, err := tx.ExecContext(ctx,
				"UPDATE account_balances SET balance_minor = balance_minor + ?, version = version + 1 "+
					"WHERE account_id = ? AND (? OR balance_minor + ? >= 0)",
				ln.Amount, ln.Account, ln.AllowNegative, ln.Amount)
			if err != nil {
				return 0, err
			}
			if n, _ := res.RowsAffected(); n == 0 {
				return 0, ErrInsufficientFunds // e.g. instant payout larger than earnings
			}
		}
	}
	return id, tx.Commit()
}`, 'Posting with balance and idempotency checks')}

${c.code('sql', `-- Continuous invariant checks (run per shard every few minutes, alert on any row)
-- 1) Every transaction balances per currency
SELECT txn_id, currency, SUM(amount_minor) AS s
FROM ledger_lines
WHERE txn_id > :last_checked_txn
GROUP BY txn_id, currency
HAVING SUM(amount_minor) <> 0;

-- 2) Cached balances equal the sum of lines
SELECT b.account_id, b.balance_minor, COALESCE(SUM(l.amount_minor), 0) AS derived
FROM account_balances b LEFT JOIN ledger_lines l ON l.account_id = b.account_id
GROUP BY b.account_id, b.balance_minor
HAVING b.balance_minor <> COALESCE(SUM(l.amount_minor), 0);

-- 3) Trial balance: all accounts in a currency sum to zero
SELECT currency, SUM(amount_minor) FROM ledger_lines GROUP BY currency HAVING SUM(amount_minor) <> 0;`, 'Ledger invariants as queries')}

<h2>Why the ledger needs strong consistency (and where it doesn't)</h2>
<p>Two concrete failures of an eventually-consistent ledger: (1) <b>lost or duplicated postings</b> when two replicas accept conflicting writes
and a merge picks one (money silently vanishes or appears); (2) <b>overdraft</b> on instant payouts when the balance check reads a stale replica
— a driver cashes out twice in two regions. So: postings go to a single-leader, synchronously replicated store per shard (MySQL/Postgres with
semi-sync or a consensus-replicated store like Spanner/CockroachDB-style systems), with the idempotency key and the lines in one transaction.</p>
<p>What can be eventual: <b>read models</b> (rider receipts, driver earnings screens, finance dashboards) built from the ledger's change stream;
analytics in the warehouse; even system-account balances (aggregated every minute). A driver's earnings screen may lag by seconds; the
payout logic must not — it reads from the leader with a conditional update.</p>
${c.callout('info', 'What Uber has published (high level)', 'Uber has written publicly about re-architecting its payments platform (a rewrite internally referred to as Gulfstream) and about LedgerStore, an immutable, append-only storage system built for ledger-style data with strong integrity guarantees and very large scale. Treat specifics in this module as an illustrative design rather than Uber\'s exact implementation.')}

<h2>Sharding the ledger and the hot-account problem</h2>
<p>Shard by <b>account</b>, not by transaction: balance checks and statements are per account, and most transactions touch one user account
plus system accounts. A trip transaction touches rider receivable (rider shard), driver payable (driver shard) and platform revenue (system).
Options for multi-shard transactions:</p>
${c.table(['Approach', 'How', 'Trade-off'], [
  ['Co-locate by trip', 'All lines of a trip posted to the trip\'s shard; per-account views are built by streaming lines into account-sharded read stores', 'Simple atomic posting; balance checks need the account view (fine for receivables, not for payouts)'],
  ['Saga with clearing accounts', 'Post Dr rider / Cr inter-shard clearing on shard A, then Dr clearing / Cr driver on shard B, same idempotency root', 'Each step balanced and atomic; the clearing account must net to zero (reconciled continuously)'],
  ['Distributed SQL', 'Spanner/Cockroach-style transactions across ranges', 'Easiest semantics; cross-region commit latency; hot ranges still hot'],
])}
<h3>Hot accounts: the math</h3>
<p>A balance-maintaining update holds the row lock until commit. With synchronous replication to a nearby replica, commit ≈ 2–5 ms; add the
statement and you hold the lock ~3–10 ms. So one account row handles ~100–300 updates/s comfortably and ~1,000/s at best. Platform revenue in a
large country receives a posting for every trip — easily 1–3K/s at peak in aggregate.</p>
${c.table(['Technique', 'Throughput', 'Cost'], [
  ['Single row with balance', '≈ 1000 / lock_ms per second (e.g. 5 ms → 200/s)', 'Queueing, lock timeouts, p99 explodes near saturation'],
  ['N sub-accounts (hash(txn_id) mod N)', '≈ N × single (until the shard\'s CPU/IO limit)', 'Balance = SUM of N rows; N must be stable (or migrate by adding accounts, never rehashing history)'],
  ['Append-only, no balance row', 'Bounded by insert rate (~10K+/s per shard)', 'Balance is computed (periodic snapshot + delta); no real-time overdraft check — fine for system accounts'],
  ['Batch roll-up', 'Any', 'Per-minute aggregate posting; per-trip detail kept in a sub-ledger; latency of the system view'],
])}
`;
  }

  /* ------------------------------------------------------------------ */
  /* Part 4 — idempotency, unknown outcomes, reconciliation, risk, routing */
  /* ------------------------------------------------------------------ */
  function partIdem() {
    return `
<h2>Idempotency end to end</h2>
<p>A payment request crosses at least three hops that can each time out: app → API, payment service → PSP, PSP → card network. A key is only
useful if <b>the same key is reused for the same intent at every hop</b>, and if each hop stores the outcome under that key atomically with
the effect.</p>
${c.diagram(`
  rider app / trip service        payment service                          PSP
  ────────────────────────        ───────────────────────────────         ──────────────────────
  intent key K = trip_123:final_capture (derived from business intent, not random per retry)
        │  POST /captures  Idempotency-Key: K
        ├────────────────────────▶ INSERT idempotency_keys(K, req_hash, IN_PROGRESS)   ← UNIQUE(K)
        │                           attempt row: (attempt_id, K, CAPTURE_PENDING)
        │                           POST /capture  Idempotency-Key: K  ref=attempt_id
        │                           ├────────────────────────────────────────▶ dedupe by K (PSP-side, typically 24h+)
        │                           ◀──────────── 200 captured / 402 declined / ??? timeout
        │                           UPDATE attempt → SUCCEEDED | FAILED | UNKNOWN
        │                           ledger.Post(key=K) + UPDATE idempotency_keys(K, COMPLETED, response)  [one txn]
        ◀──────────────────────── stored response (any retry with K gets exactly this)
`, 'Same key, three stores: client retry dedupe, service dedupe, PSP dedupe. Ledger posting keyed by K too.')}

${c.code('sql', `CREATE TABLE idempotency_keys (
  idem_key        VARCHAR(128) NOT NULL,
  scope           VARCHAR(32)  NOT NULL,          -- 'capture', 'refund', 'payout' (keys are namespaced)
  request_hash    BINARY(32)   NOT NULL,          -- SHA-256 of the canonical request body
  status          VARCHAR(16)  NOT NULL,          -- IN_PROGRESS | COMPLETED
  locked_until    TIMESTAMP(3) NULL,              -- lease for the worker that owns IN_PROGRESS
  response_code   SMALLINT     NULL,
  response_body   JSON         NULL,
  attempt_id      BIGINT       NULL,
  created_at      TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (scope, idem_key)
);
-- Retention: >= the longest client retry horizon (days for tips/refunds), then archive.`, 'Idempotency table')}

${c.code('go', `func (s *Service) Capture(ctx context.Context, key string, req CaptureReq) (Resp, error) {
	h := sha256.Sum256(req.Canonical())
	rec, created, err := s.idem.Reserve(ctx, "capture", key, h[:], 30*time.Second) // INSERT ... or SELECT existing
	if err != nil {
		return Resp{}, err
	}
	if !created {
		switch {
		case !bytes.Equal(rec.RequestHash, h[:]):
			return Resp{Code: 422}, ErrKeyReusedWithDifferentBody // client bug: same key, different amount
		case rec.Status == "COMPLETED":
			return rec.Response, nil // replay the original outcome, no side effects
		case rec.LockedUntil.After(time.Now()):
			return Resp{Code: 409, RetryAfter: time.Second}, nil // concurrent duplicate in flight
		default:
			// lease expired: previous owner crashed mid-flight. Take over and RESOLVE first, don't re-send blindly.
		}
	}
	att := s.attempts.GetOrCreate(ctx, key, req) // attempt_id is stable for this key
	if att.State == Unknown || att.State == Pending {
		if r, found := s.psp.LookupByKey(ctx, key, att.ID); found { // ask before acting
			return s.finish(ctx, key, att, r)
		}
	}
	r, err := s.psp.Capture(ctx, PSPCapture{AuthID: req.AuthID, Amount: req.Amount, IdempotencyKey: key, Reference: att.ID})
	if isTimeout(err) || isConnReset(err) {
		s.attempts.Mark(ctx, att.ID, Unknown)             // NOT failed: money may have moved
		s.resolver.Enqueue(att.ID, time.Now().Add(30*time.Second))
		return Resp{Code: 202, Body: "processing"}, nil   // client polls / gets a push later
	}
	return s.finish(ctx, key, att, r) // ledger post + attempt state + idempotency COMPLETED in ONE db transaction
}`, 'Payment service capture handler')}

<h2>The "did it charge?" problem</h2>
<p>A timeout tells you nothing about what happened on the other side. Possible worlds after a capture timeout: (a) the request never reached the
PSP; (b) the PSP captured and the response was lost; (c) the PSP is still processing; (d) the PSP declined. A design that maps timeout → FAILED
(and lets the rider "retry payment") converts world (b) into a double charge; one that maps timeout → SUCCEEDED converts world (a)/(d) into
free rides. The honest answer is a third state.</p>
${c.diagram(`
            create                send to PSP                      200 OK
  ┌──────────┐      ┌──────────────┐           ┌────────────┐  ─────────────▶ ┌───────────┐
  │ CREATED  │ ───▶ │ RISK_CHECKED │ ────────▶ │  PENDING   │                  │ SUCCEEDED │ ── refunds ─▶ PARTIALLY/FULLY_REFUNDED
  └──────────┘      └──────┬───────┘           └─────┬──────┘  ─────────────▶ └───────────┘
                           │ risk deny               │  4xx decline            ┌───────────┐
                           ▼                         ├───────────────────────▶ │  FAILED   │ ─▶ retry schedule / ask for new method
                     ┌──────────┐                    │  timeout / 5xx / reset  └───────────┘
                     │ BLOCKED  │                    ▼                               ▲
                     └──────────┘              ┌────────────┐  lookup: found ───────┼──▶ SUCCEEDED
                                               │  UNKNOWN   │  lookup: not found + safe to retry (same key) ─▶ PENDING
                                               └────────────┘  aged > N hours ─▶ resolved by reconciliation (settlement file)
`, 'Payment attempt state machine. UNKNOWN is a real state with its own resolver and an SLO (e.g. 99.9% resolved within 10 minutes).')}
${c.table(['Resolution step', 'Latency', 'Notes'], [
  ['Retry with same idempotency key', 'seconds', 'Safe only if the PSP dedupes on the key for long enough; returns the original result'],
  ['Lookup by key / merchant reference', 'seconds–minutes', 'Some acquirers index references only after a delay; poll with backoff'],
  ['PSP webhook / notification', 'seconds–minutes', 'Async notification of the final status; must also be idempotent (deduped by event id)'],
  ['Settlement / transaction report', 'T+1 day', 'The ground truth for money actually moved; used by reconciliation'],
])}

<h2>Reconciliation</h2>
<p>Reconciliation is a <b>three-way match</b> between (1) our payment attempts, (2) our ledger, and (3) external truth: PSP transaction reports,
settlement files and bank statements. It is a batch pipeline (daily per PSP per currency, plus intraday for large PSPs) with its own
correctness SLO.</p>
${c.table(['Break type', 'Typical cause', 'Automated action'], [
  ['PSP charged, we have no SUCCEEDED attempt', 'Lost response, UNKNOWN never resolved, bug', 'Record the capture + ledger lines (or refund if the trip was not chargeable)'],
  ['Two PSP captures for one intent', 'Retry with a new key, PSP without idempotency', 'Refund the duplicate immediately, post refund entries, flag the code path'],
  ['We have SUCCEEDED, PSP has nothing', 'Bug, PSP reversal, wrong account', 'Investigate; reverse the ledger entry if confirmed'],
  ['Amount mismatch', 'Partial capture, currency/FX, rounding', 'Book FX/rounding difference to dedicated accounts within tolerance; ticket above it'],
  ['Settlement ≠ expected net', 'Fees changed, chargebacks, reserves held by PSP', 'Post fees/chargebacks from the file; alert on unexpected fee rates'],
])}
${c.code('sql', `-- Daily match of PSP transaction report (loaded into psp_report) against our attempts
SELECT COALESCE(a.idem_key, r.idempotency_key)        AS key,
       a.state, a.amount_minor AS our_amount,
       r.status AS psp_status, r.amount_minor AS psp_amount, r.count_per_key
FROM (SELECT idempotency_key, MAX(status) AS status, SUM(amount_minor) AS amount_minor, COUNT(*) AS count_per_key
      FROM psp_report WHERE report_date = :d AND type = 'CAPTURE'
      GROUP BY idempotency_key) r
FULL OUTER JOIN payment_attempts a
  ON a.idem_key = r.idempotency_key AND a.type = 'CAPTURE'
WHERE a.idem_key IS NULL                                  -- PSP has it, we don't
   OR r.idempotency_key IS NULL AND a.state = 'SUCCEEDED' -- we have it, PSP doesn't
   OR a.state = 'UNKNOWN'                                 -- resolve with ground truth
   OR r.count_per_key > 1                                 -- duplicate capture
   OR a.amount_minor <> r.amount_minor;                   -- amount mismatch`, 'Reconciliation break query (illustrative)')}

<h2>Fraud and risk</h2>
<ul>
  <li><b>Pre-trip risk scoring</b> (synchronous, ~10–50 ms budget): device fingerprint, account age, payment-method fingerprint reuse, geo/IP mismatch, velocity. Outcomes: allow, require 3-D Secure / re-verify card, require a different method, block.</li>
  <li><b>Velocity limits</b>: e.g. max N new cards per account per day, max M accounts per card fingerprint, max unpaid balance before requests are blocked.</li>
  <li><b>Arrears handling</b>: if the final capture fails, the trip is still completed and the driver is still paid (platform absorbs the risk); the rider gets an outstanding balance that must be cleared before the next request.</li>
  <li><b>Payout fraud</b>: account takeover → change bank account → instant payout. Mitigate with step-up auth on bank changes and a cooling-off period for instant pay after any change.</li>
</ul>

<h2>Failed payments and retry schedules</h2>
${c.table(['Decline class', 'Examples', 'Policy'], [
  ['Hard decline', 'Stolen card, closed account, invalid number', 'Never retry; ask for a new method; block the method'],
  ['Soft decline', 'Insufficient funds, issuer unavailable, do-not-honor', 'Retry on a schedule (e.g. +1 h, +6 h, +24 h, payday-aware); try backup methods on file'],
  ['Authentication required', 'SCA / 3DS challenge', 'Bring the user into the app to authenticate; not retryable server-side'],
  ['Technical', 'Timeout, 5xx, network', 'Resolve UNKNOWN first, then retry with the same key; fail over to another PSP only for NEW intents'],
])}
${c.callout('warn', 'Card network rules on retries', 'Networks limit how many times you may retry a declined transaction (and penalize excessive retries). Retrying a hard decline is both useless and a compliance problem. Model the retry schedule per decline code, not as a generic exponential backoff.')}

<h2>Multi-PSP routing and failover</h2>
<p>Large platforms use several PSPs/acquirers: local acquiring improves approval rates and cost, and redundancy protects against outages.
A routing layer chooses a PSP per transaction based on country, currency, card brand/BIN, cost, current health, and where the payment
method is tokenized.</p>
${c.code('java', `public PspRoute choose(PaymentContext p) {
    List<PspRoute> candidates = rules.eligible(p.country(), p.currency(), p.cardBrand(), p.tokenizedAt());
    // A capture MUST go to the PSP that holds the authorization; failover only applies to new intents (auth/new charge).
    if (p.type() == Type.CAPTURE || p.type() == Type.REFUND) return route(p.authPsp());
    return candidates.stream()
        .filter(r -> health.successRate(r, Duration.ofMinutes(2)) > 0.90)      // circuit breaker on approvals + errors
        .filter(r -> !health.latencyP99Above(r, Duration.ofSeconds(4)))
        .min(Comparator.comparingDouble(r -> r.costBps() - r.approvalUplift(p.binCountry()) * 100))
        .orElse(fallbackOrQueue(p));                                             // degrade: allow trip, charge later
}`, 'PSP routing (sketch)')}
<p>Important nuance: <b>you cannot fail over an in-flight intent</b>. If PSP A timed out on a capture, sending the capture to PSP B is impossible
(the auth lives at A) and sending a fresh charge to B risks a double charge if A actually succeeded. Failover applies to new authorizations;
in-flight UNKNOWNs are resolved at the PSP that owns them. During a full PSP outage, the business decision is usually to <b>let trips proceed</b>
(skip or defer the auth for low-risk riders) and capture later — a calculated credit risk instead of a lost market.</p>
`;
  }

  /* ------------------------------------------------------------------ */
  /* Part 5 — LAB HTML                                                    */
  /* ------------------------------------------------------------------ */
  function partLab1() {
    return `
<h2>LIVE LAB 1 — Payment retries, idempotency and reconciliation</h2>
${c.lab('Payment retry & idempotency simulator', 'A capture travels rider/trip service → payment service → PSP. The PSP is slow sometimes, declines some cards, and occasionally loses responses. Clients and the service time out and retry. Toggle idempotency at each hop and the UNKNOWN resolver, run 1,000 payments, then run reconciliation to see which problems it can repair after the fact (and which customer harm already happened). “Animate one payment” draws the message sequence for a single capture.', `
  <div class="controls">
    <label>PSP median latency <input type="range" id="pay-lat" min="100" max="3000" step="50" value="400"><span class="control-val" id="pay-lat-v"></span></label>
    <label>PSP decline % <input type="range" id="pay-fail" min="0" max="30" step="1" value="3"><span class="control-val" id="pay-fail-v"></span></label>
    <label>Network loss % (request or response) <input type="range" id="pay-loss" min="0" max="20" step="1" value="3"><span class="control-val" id="pay-loss-v"></span></label>
    <label>Client timeout <input type="range" id="pay-cto" min="500" max="10000" step="100" value="2500"><span class="control-val" id="pay-cto-v"></span></label>
    <label>Service → PSP timeout <input type="range" id="pay-sto" min="300" max="10000" step="100" value="2000"><span class="control-val" id="pay-sto-v"></span></label>
    <label>Client retries <input type="range" id="pay-retries" min="0" max="5" step="1" value="2"><span class="control-val" id="pay-retries-v"></span></label>
  </div>
  <div class="controls">
    <label><input type="checkbox" id="pay-ck"> Client reuses one idempotency key per intent</label>
    <label><input type="checkbox" id="pay-sk"> Service idempotency table</label>
    <label><input type="checkbox" id="pay-pk"> Pass key to PSP (PSP dedupes)</label>
    <label><input type="checkbox" id="pay-resolve"> UNKNOWN state + lookup before retry</label>
    <button class="btn btn-good btn-xs" id="pay-allon">Enable all</button>
    <button class="btn btn-ghost btn-xs" id="pay-alloff">Disable all</button>
  </div>
  <div class="row">
    <button class="btn btn-sm" id="pay-one">▶ Animate one payment</button>
    <button class="btn btn-primary btn-sm" id="pay-run">Run 1,000 payments</button>
    <button class="btn btn-sm" id="pay-recon">🧾 Run reconciliation (T+1 settlement file)</button>
  </div>
  <canvas class="pay-seq" id="pay-seq"></canvas>
  ${c.stats([
    { label: 'Charged exactly once & recorded', value: '—', id: 'pay-s-ok' },
    { label: 'Double charges (rider-visible)', value: '—', id: 'pay-s-double' },
    { label: 'Charged but not recorded', value: '—', id: 'pay-s-unrec' },
    { label: 'Unresolved UNKNOWN', value: '—', id: 'pay-s-unknown' },
    { label: 'Legit declines', value: '—', id: 'pay-s-declined' },
    { label: 'PSP calls / payment', value: '—', id: 'pay-s-calls' },
    { label: 'p99 time to final answer', value: '—', id: 'pay-s-p99' },
  ])}
  <canvas id="pay-bars" style="height:200px"></canvas>
  <div id="pay-log" style="max-height:240px"></div>
`)}
`;
  }

  function partLab2() {
    return `
<h2>LIVE LAB 2 — Double-entry ledger playground &amp; hot accounts</h2>
${c.lab('Ledger playground', 'Post the journal entries of one $25.00 trip (25% service fee) step by step and watch the T-accounts. The trial balance must be 0.00 after every transaction. Try to post an unbalanced entry or replay a posting with the same idempotency key. Then stress a hot system account below.', `
  <div class="row">
    <button class="btn btn-sm" data-ev="complete">1 · Trip completed</button>
    <button class="btn btn-sm" data-ev="capture">2 · Capture fare</button>
    <button class="btn btn-sm" data-ev="tip">3 · $5 tip</button>
    <button class="btn btn-sm" data-ev="refund">4 · $3 partial refund</button>
    <button class="btn btn-sm" data-ev="settle">5 · PSP settlement</button>
    <button class="btn btn-sm" data-ev="payout">6 · Driver payout</button>
    <button class="btn btn-sm" data-ev="cashfee">Cash trip fee (driver owes)</button>
  </div>
  <div class="row">
    <button class="btn btn-sm" id="lg-replay">↻ Replay “capture” (same idempotency key)</button>
    <button class="btn btn-danger btn-sm" id="lg-unbal">✗ Post unbalanced entry</button>
    <button class="btn btn-sm" id="lg-overpay">✗ Instant payout larger than earnings</button>
    <button class="btn btn-ghost btn-sm" id="lg-reset">↺ Reset books</button>
  </div>
  <div class="controls">
    <label>Debit <select id="lg-dr"></select></label>
    <label>Credit <select id="lg-cr"></select></label>
    <label>Debit amount ($) <input type="number" id="lg-amt" value="10.00" step="0.01" min="0.01" style="width:90px"></label>
    <label>Credit amount ($) <input type="number" id="lg-cramt" value="10.00" step="0.01" min="0.01" style="width:90px"></label>
    <button class="btn btn-primary btn-xs" id="lg-post">Post custom entry</button>
  </div>
  <div class="lg-tb lg-ok" id="lg-tb">Trial balance: 0.00</div>
  <div class="lg-grid" id="lg-accts"></div>
  <div id="lg-journal" class="lg-journal"></div>
  <div id="lg-log" style="max-height:160px"></div>
  <h4>Hot account contention</h4>
  <p class="small muted">Every trip credits platform revenue. Each posting holds the account row lock for the lock time (statement + synchronous-replication commit). Split the account into N sub-accounts (hash of txn id) and watch throughput and latency.</p>
  <div class="controls">
    <label>Offered postings/s <input type="range" id="lg-load" min="100" max="20000" step="100" value="3000"><span class="control-val" id="lg-load-v"></span></label>
    <label>Lock hold time <input type="range" id="lg-lock" min="1" max="20" step="1" value="5"><span class="control-val" id="lg-lock-v"></span></label>
    <label>Sub-accounts <input type="range" id="lg-subs" min="1" max="64" step="1" value="1"><span class="control-val" id="lg-subs-v"></span></label>
    <label>Shard CPU limit (postings/s) <input type="range" id="lg-cpu" min="2000" max="40000" step="1000" value="15000"><span class="control-val" id="lg-cpu-v"></span></label>
  </div>
  ${c.stats([
    { label: 'Achieved postings/s', value: '—', id: 'lg-h-tps' },
    { label: 'Capacity (min of locks, CPU)', value: '—', id: 'lg-h-cap' },
    { label: 'Queued postings', value: '—', id: 'lg-h-queue' },
    { label: 'p99 posting latency', value: '—', id: 'lg-h-p99' },
  ])}
  <canvas class="lg-hot" id="lg-hot"></canvas>
  <canvas id="lg-hotchart" style="height:180px"></canvas>
`)}
`;
  }

  /* ------------------------------------------------------------------ */
  /* Part 6 — scenarios                                                   */
  /* ------------------------------------------------------------------ */
  function partScenarios() {
    return `
<h2>When payments break: Problem → Solution</h2>
${c.scenario({
  title: 'Timeout from PSP: retry double-charges the rider',
  severity: 'critical',
  context: 'A PSP had a latency spike (p99 from 800 ms to 12 s). The payment client had a 5 s timeout and a "retry up to 3 times" policy that generated a fresh request id per attempt.',
  symptoms: ['Spike of riders reporting two or three identical charges', 'PSP capture count > completed trips for the hour', 'Our records show FAILED, FAILED, SUCCEEDED for many trips'],
  rootCause: 'Timeouts were treated as failures, and retries were new intents (new keys) so the PSP could not dedupe. Captures that succeeded slowly were repeated.',
  impact: 'Thousands of duplicate charges in one hour, refunds, chargebacks, press risk.',
  solutions: [
    { name: 'Stable intent keys at every hop', how: 'Key = business intent (trip_id:final_capture), reused for all retries, passed to the PSP.', code: { lang: 'go', title: 'Retry with the same key', code: `key := fmt.Sprintf("%s:final_capture", tripID)
for attempt := 0; attempt < 4; attempt++ {
	r, err := psp.Capture(ctx, CaptureReq{AuthID: auth, Amount: amt, IdempotencyKey: key})
	if err == nil || isDecline(err) {
		return record(r, err)
	}
	time.Sleep(backoff(attempt)) // timeouts/5xx: same key → PSP returns the original outcome
}
return markUnknown(key) // never "failed" after an ambiguous error` }, pros: ['Eliminates the bug class'], cons: ['Requires PSP idempotency support and key retention ≥ retry horizon'], when: 'Always.' },
    { name: 'UNKNOWN state + resolver', how: 'Ambiguous errors move the attempt to UNKNOWN; a resolver looks up by key/reference before any new attempt.', pros: ['Correct even without PSP idempotency'], cons: ['Slower final answer; UI must show "processing"'], when: 'Always.' },
    { name: 'Timeouts budgeted per hop', how: 'Client timeout > service timeout + margin, so the client doesn\'t give up while the service is still waiting; return 202 + async completion instead of holding connections.', pros: ['Fewer ambiguous retries'], cons: ['Async completion plumbing'], when: 'Any multi-hop payment path.' },
  ],
  takeaway: 'A timeout is not a failure. Retry the same intent with the same key, or look it up — never mint a new intent.',
})}

${c.scenario({
  title: 'Ledger imbalance discovered in reconciliation',
  severity: 'high',
  context: 'The daily trial balance for one currency was off by 1,240.37. Reconciliation against the PSP matched, so the money was real — the books were wrong.',
  symptoms: ['Trial balance ≠ 0 for BRL', 'Driver payable total ≠ sum of driver statements', 'Imbalance started on the day a "fee adjustment" job was deployed'],
  rootCause: 'The adjustment job wrote lines directly with two separate INSERTs in two transactions; a crash between them left half-transactions. A floating-point conversion in the same job added rounding drift.',
  impact: 'Finance close blocked; driver statements unreliable; audit finding.',
  solutions: [
    { name: 'Single posting API with invariants', how: 'Only the ledger service writes lines; every transaction validated (Σ=0 per currency, minor-unit integers) and committed atomically with its idempotency key. DB grants: INSERT-only, no direct access for jobs.', pros: ['Imbalance becomes impossible by construction'], cons: ['Batch jobs must go through the API (bulk endpoint)'], when: 'Always.' },
    { name: 'Continuous invariant checks', how: 'Per-shard checks every few minutes: unbalanced txns, cached balance vs derived, trial balance. Page on any non-zero.', code: { lang: 'sql', title: 'Find the broken transactions', code: `SELECT t.txn_id, t.event_type, t.posted_at, l.currency, SUM(l.amount_minor) AS imbalance
FROM ledger_transactions t JOIN ledger_lines l USING (txn_id)
WHERE t.posted_at >= :since
GROUP BY t.txn_id, t.event_type, t.posted_at, l.currency
HAVING SUM(l.amount_minor) <> 0
ORDER BY t.posted_at;` }, pros: ['Minutes to detect instead of a day'], cons: ['Query cost — run incrementally by txn id'], when: 'Always.' },
    { name: 'Correct by reversal, never by edit', how: 'Post reversing transactions for broken ones and re-post correct entries; the history shows what happened and when.', pros: ['Auditable'], cons: ['More rows'], when: 'Every correction.' },
  ],
  takeaway: 'If a ledger can be unbalanced, it eventually will be. Enforce Σ=0 at the only write path and check it continuously.',
})}

${c.scenario({
  title: 'PSP outage in one country',
  severity: 'high',
  context: 'The primary acquirer in one country returned 5xx for 40 minutes on a Friday evening. All authorizations at request time failed.',
  symptoms: ['Ride requests blocked with "payment method declined"', 'Trips/min in the country fell 70%', 'Riders re-adding cards, fraud models flagging the spike of new cards'],
  rootCause: 'Hard dependency of ride request on a synchronous authorization at a single PSP; no failover route; error mapped to "declined".',
  impact: 'Lost trips, driver earnings, user confusion; noisy fraud signals.',
  solutions: [
    { name: 'Health-based routing for new intents', how: 'Circuit breaker on PSP error rate/latency; route new authorizations to a secondary acquirer where the method is portable (network tokens / neutral vault).', pros: ['Keeps approvals flowing'], cons: ['Two integrations per market; cost'], when: 'Large markets.' },
    { name: 'Degrade gracefully: defer auth', how: 'For riders with good history, allow the trip without a hold, capture after the outage drains (queue with idempotency keys). Cap exposure per rider and per market.', pros: ['Business continues'], cons: ['Credit risk; must cap'], when: 'Outage on the auth path.' },
    { name: 'Correct error semantics', how: 'Map PSP 5xx/timeouts to "temporarily unavailable", never to a decline; don\'t trigger card re-entry flows or fraud signals.', pros: ['No user confusion'], cons: ['None'], when: 'Always.' },
  ],
  takeaway: 'A PSP outage should become a risk decision, not a market outage. Separate "declined" from "unavailable".',
})}

${c.scenario({
  title: 'Hot ledger account contention',
  severity: 'medium',
  context: 'New Year\'s Eve: trip completions peaked at ~2,500/s in one region. Every posting updated the balance row of the platform revenue account.',
  symptoms: ['Ledger posting p99 from 15 ms to 4 s', 'Lock wait timeouts → retries → even more contention', 'Payment completion backlog; drivers\' earnings screens lagging'],
  rootCause: 'Single hot row: lock held ~5 ms (statement + semi-sync commit) → max ~200 updates/s; offered 2,500/s.',
  impact: 'Delayed receipts and earnings, risk of cascading retries into the PSP path.',
  solutions: [
    { name: 'Sub-accounts', how: 'platform_revenue#0..#63, choose by hash(txn_id); logical balance = Σ sub-balances.', pros: ['Linear scaling up to shard limits'], cons: ['Reads aggregate N rows'], when: 'Any system account with >100 writes/s.' },
    { name: 'No running balance for system accounts', how: 'Append lines only; compute balance via periodic snapshots + deltas.', pros: ['Insert-only = no row lock contention'], cons: ['No synchronous balance check (not needed for revenue)'], when: 'Accounts that never need overdraft checks.' },
    { name: 'Group commit / batching', how: 'Accumulate system-side lines per 100 ms and post one aggregate line with a sub-ledger of details.', pros: ['Huge write reduction'], cons: ['Latency and complexity'], when: 'Extreme rates.' },
  ],
  takeaway: 'User accounts are naturally sharded; system accounts are the hot spots. Split them or stop maintaining their balances synchronously.',
})}

${c.scenario({
  title: 'Partial refund races with capture',
  severity: 'high',
  context: 'Support issued a $5 partial refund on a trip whose final capture was still in UNKNOWN (PSP slow). The refund service checked "captured amount" from a read replica: 0, so it issued the refund as a "release of authorization" instead, and the capture later succeeded for the full fare.',
  symptoms: ['Rider charged full fare despite a refund confirmation email', 'Refund attempts failing with "nothing to refund"', 'Ledger shows a refund entry without a matching PSP refund'],
  rootCause: 'Refund decision based on stale state and without serialization against the in-flight capture; two operations on the same payment ran concurrently.',
  impact: 'Broken promise to the rider, support re-work, ledger break.',
  solutions: [
    { name: 'Serialize operations per payment', how: 'All operations on one payment (capture, refund, void) go through a per-payment state machine with a version (OCC) or a per-payment queue; refunds wait until the capture is terminal.', code: { lang: 'sql', title: 'Refund only against a terminal capture', code: `UPDATE payments
   SET refunded_minor = refunded_minor + :amt, version = version + 1
 WHERE payment_id = :pid AND version = :v
   AND capture_state = 'SUCCEEDED'
   AND refunded_minor + :amt <= captured_minor;   -- never refund more than captured
-- 0 rows → capture not final yet or concurrent change: re-read; queue the refund intent if capture pending` }, pros: ['No stale-read decisions'], cons: ['Refund latency when capture is pending'], when: 'Always.' },
    { name: 'Refund as an intent', how: 'Record RefundRequested (idempotent key support_ticket:refund_1); executor applies it when the payment reaches a state where it is valid (capture SUCCEEDED → refund; capture FAILED → reduce/void).', pros: ['Correct regardless of ordering'], cons: ['Async UX: "refund will be processed"'], when: 'Any adjustment.' },
  ],
  takeaway: 'Money operations on one payment must be serialized and validated against authoritative (leader) state — never a replica.',
})}
`;
  }

  /* ------------------------------------------------------------------ */
  /* Part 7 — hard questions, quiz, takeaways                             */
  /* ------------------------------------------------------------------ */
  function partEnd() {
    return `
<h2>Capacity math (estimates)</h2>
${c.table(['Quantity', 'Assumption', 'Result'], [
  ['Trips/day', 'public order of magnitude', '~30M → ~350/s avg, ~1.5–2K/s peak'],
  ['PSP calls', '3–5 per trip incl. auth, capture, tips, retries', '~1.5K/s avg, ~5–8K/s peak'],
  ['Ledger transactions', '~4–6 per trip (completion, capture, tip, settlement share, payout share)', '~150M/day'],
  ['Ledger lines', '~3 lines per transaction', '~500M/day ≈ 6K/s avg, ~25K/s peak'],
  ['Storage', '~200 B per line + indexes ×3', '~300 GB/day, ~100 TB/year (immutable; tier to cold storage)'],
  ['Idempotency keys', '1 per external intent, 30-day retention, ~300 B', '~150M/day × 30 ≈ 4.5B rows ≈ 1.4 TB'],
])}

<h2>Staff-level hard questions</h2>
${c.details('Q1. Can you get exactly-once payments with Kafka exactly-once semantics?', `<p>No. Kafka EOS covers read-process-write <i>within Kafka</i>. A PSP call is an external side effect; Kafka cannot roll it back or dedupe it. Exactly-once <i>effect</i> comes from idempotency keys at the PSP plus an idempotent ledger post keyed by the same intent, with at-least-once delivery everywhere else.</p>`)}
${c.details('Q2. The PSP\'s idempotency window is 24 hours, but tips can be retried for 7 days. What do you do?', `<p>Keep your own idempotency record for the full retry horizon and never rely on the PSP alone after its window. Before any retry older than the PSP window, look up the original attempt by merchant reference; if the PSP shows success, record it; if not found, only then issue a new request (with a new PSP key but the same internal intent key, linked to the old attempt for audit).</p>`)}
${c.details('Q3. Why not compute balances on the fly instead of caching them?', `<p>For most accounts you can (index on account_id, sum lines since the last snapshot). Caches are needed where a synchronous check guards money leaving the system — instant payouts, wallet spend — and must be updated in the same transaction as the lines. Everything else uses snapshot + delta so you never have hot rows or drift; a nightly job verifies cache = derived.</p>`)}
${c.details('Q4. A rider disputes a charge with their bank 60 days later. Walk through the system.', `<p>The PSP sends a chargeback notification (webhook + report). We post Dr chargebacks / Cr psp_clearing (funds pulled) and a fee entry; open a dispute case that assembles evidence automatically (trip GPS trace, receipt, rider/driver communications, device data); submit before the network deadline. If won, reverse the entries; if lost, decide whether to recover from the driver (rarely — usually platform absorbs) and update the rider\'s risk profile.</p>`)}
${c.details('Q5. How do you migrate from one ledger implementation to another without losing a cent?', `<p>Dual-write via the single posting API (old store authoritative), shadow-compare per transaction and per account balance daily, backfill history into the new store with the same transaction ids and idempotency keys, run reconciliation reports from both and require zero diffs for N weeks, then flip authority per region/currency with a fast rollback path. Immutability helps: history never changes, only grows.</p>`)}
${c.details('Q6. Multi-region active-active payments: what can be active-active and what can\'t?', `<p>Request intake, risk scoring, and PSP calls can run in any region if idempotency records are globally consistent for the keys involved (or the intent is pinned to a home region by rider/payment id). Balance-guarded operations (payouts, wallet spend) must be single-writer per account — pin each account to a home region, fail over its ownership explicitly with fencing. Never let two regions decide independently that the same money can leave.</p>`)}
${c.details('Q7. How do you test payment correctness before production?', `<p>A PSP simulator with fault injection (latency tails, lost responses, duplicate webhooks, partial failures, out-of-order notifications); property tests on the ledger (any sequence of valid operations keeps Σ=0, balances ≥ limits); deterministic replays of production traffic in shadow mode against the new code with diffing of ledger outputs; reconciliation run on staging data as a release gate.</p>`)}
${c.details('Q8. What are the SLOs you would put on the payments platform?', `<p>Availability of auth at request time (e.g. 99.99% excluding issuer declines), capture latency (p99 within minutes of trip end), UNKNOWN resolution (99.9% within 10 minutes, 100% within 24 h via settlement), reconciliation (unexplained breaks = 0, aged breaks &gt; 3 days tracked), double-charge rate (target 0, alert on any), payout timeliness (≥ 99.9% of weekly payouts sent on schedule).</p>`)}

<h2>Quiz</h2>
${c.quiz([
  { q: 'The capture call to the PSP times out. What state should the payment attempt move to?', options: ['FAILED', 'SUCCEEDED', 'UNKNOWN, then resolve by same-key retry or lookup', 'Delete the attempt and retry with a new key'], answer: 2, explain: 'A timeout says nothing about the outcome; mapping it to FAILED and retrying with a new key causes double charges.' },
  { q: 'Which property must every ledger transaction satisfy?', options: ['It touches exactly two accounts', 'Its lines sum to zero per currency', 'It updates a balance column', 'It is posted within 1 s of the event'], answer: 1, explain: 'Double-entry: debits equal credits per currency; multi-line transactions are normal.' },
  { q: 'Why store amounts as integers in minor units?', options: ['Smaller storage', 'Floats cannot represent most decimal fractions exactly, causing drift and imbalances', 'PSPs require it', 'Faster indexes'], answer: 1, explain: '0.1 + 0.2 ≠ 0.3 in binary floating point; money needs exact arithmetic.' },
  { q: 'PSP A timed out on a capture. Should you send the capture to PSP B?', options: ['Yes, that is what failover is for', 'No: the authorization lives at A and A may have succeeded; resolve at A', 'Yes, with a new idempotency key', 'Only for card payments'], answer: 1, explain: 'Failover applies to new intents; in-flight intents are resolved where they live.' },
  { q: 'The platform revenue account is a hot row at 2,500 postings/s. Best fix?', options: ['Bigger database', 'Shard into sub-accounts or stop maintaining its running balance synchronously', 'Use eventual consistency for all postings', 'Lower the isolation level'], answer: 1, explain: 'Spread writes across N rows (balance = Σ) or make it append-only with periodic aggregation.' },
  { q: 'Reconciliation finds two captures at the PSP with the same idempotency key. Most likely?', options: ['PSP bug only', 'Impossible', 'The PSP did not dedupe (key not sent, window expired, or different key per retry) — refund the duplicate and fix the path', 'Normal for tips'], answer: 2, explain: 'Duplicates mean dedupe failed somewhere; refund immediately and find the code path.' },
  { q: 'Where should the service-side idempotency record be written?', options: ['Redis, before calling the PSP, in a separate store', 'In the same DB transaction as the ledger post and attempt state', 'In the client', 'In Kafka'], answer: 1, explain: 'Atomic with the effect: the key is COMPLETED iff the ledger reflects the outcome.' },
  { q: 'Why place an authorization hold at ride request?', options: ['To move money early', 'To detect invalid/fraudulent/insufficient-funds cards before the service is delivered', 'Because PSPs require it', 'To lower PSP fees'], answer: 1, explain: 'The hold reserves funds and validates the method; capture happens after the trip.' },
])}

${c.takeaways([
  'Authorize at request, capture after the trip, void on cancel; every PSP call carries a business-intent idempotency key reused across retries.',
  'A timeout is UNKNOWN, not FAILED: resolve with same-key retries, lookups, webhooks, and finally settlement-file reconciliation.',
  'Record money in an append-only double-entry ledger: integer minor units, Σ lines = 0 per currency, corrections by reversal.',
  'Write the idempotency record, attempt state and ledger lines in one strongly consistent transaction; read models can be eventual.',
  'Shard by account; split hot system accounts into sub-accounts or make them append-only.',
  'Reconciliation (three-way: attempts, ledger, PSP/bank files) is a product with SLOs — unexplained breaks must be zero.',
  'Route new intents across PSPs by health and cost; never fail over an in-flight intent; turn PSP outages into explicit risk decisions.',
])}
`;
  }

  /* ------------------------------------------------------------------ */
  /* LAB 1 wiring — payment retry & idempotency simulator                 */
  /* ------------------------------------------------------------------ */
  function simPayment(o, rnd, tr) {
    const q = [];
    let now = 0, seq = 0;
    const at = (t, fn) => q.push({ t, s: seq++, fn });
    const msg = (from, to, t0, t1, label, kind) => { if (tr) tr.push({ from, to, t0, t1, label, kind }); };
    const note = (lane, label, kind) => { if (tr) tr.push({ from: lane, to: lane, t0: now, t1: now, label, kind }); };
    const gauss = () => { let u = 0; while (!u) u = rnd(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rnd()); };
    const pspLat = () => Math.min(30000, o.lat * Math.exp(0.7 * gauss()));
    const net = () => 15 + rnd() * 25;
    const cardDeclines = rnd() < o.fail;
    const psp = { charges: 0, calls: 0, byKey: new Map(), byAttempt: new Map() };
    const svc = { idem: new Map(), attempts: [] };
    const cli = { attempts: 0, answered: {}, done: false, result: null, tDone: 0 };

    function clientSend() {
      if (cli.done) return;
      const n = ++cli.attempts, key = o.ck ? 'K1' : 'K' + n, d = net();
      msg('client', 'svc', now, now + d, 'POST /capture  key=' + key, 'req');
      at(now + d, () => svcHandle(key, n));
      at(now + o.cto, () => {
        if (cli.done || cli.answered[n]) return;
        note('client', '⏱ client timeout (attempt ' + n + ')', 'warn');
        cli.answered[n] = true;
        retryOrGiveUp();
      });
    }
    function retryOrGiveUp() {
      if (cli.done) return;
      if (cli.attempts <= o.retries) at(now + 300 * Math.pow(2, cli.attempts - 1), clientSend);
      else { cli.done = true; cli.result = 'gave-up'; cli.tDone = now; note('client', 'gave up → shows “payment pending”', 'err'); }
    }
    function reply(n, resp, why) {
      const d = net();
      msg('svc', 'client', now, now + d, resp.code + (why ? ' ' + why : ''), resp.code === 200 ? 'ok' : resp.code === 402 ? 'warn' : 'err');
      at(now + d, () => {
        if (cli.done) return;
        cli.answered[n] = true;
        if (resp.code === 200 || resp.code === 402) { cli.done = true; cli.result = resp.code === 200 ? 'paid' : 'declined'; cli.tDone = now; }
        else retryOrGiveUp();
      });
    }
    function svcHandle(key, n) {
      if (o.sk) {
        const rec = svc.idem.get(key);
        if (rec && rec.status === 'done') { note('svc', 'idempotency hit → stored response', 'hit'); reply(n, rec.resp, '(stored)'); return; }
        if (rec && rec.status === 'inflight') { reply(n, { code: 409 }, 'in progress'); return; }
        if (rec && rec.status === 'unknown') { reply(n, { code: 202 }, 'processing (resolving UNKNOWN)'); return; }
        svc.idem.set(key, { status: 'inflight' });
      }
      const att = { id: svc.attempts.length + 1, key, state: 'PENDING', rounds: 0 };
      svc.attempts.push(att);
      callPsp(att, key, n);
    }
    function callPsp(att, key, n) {
      psp.calls++;
      const L = pspLat(), pk = o.pk ? key : null;
      let answered = false;
      msg('svc', 'psp', now, now + L * 0.5, 'capture ' + (pk ? 'key=' + key : 'ref=A' + att.id + ' (no key)'), 'req');
      const requestLost = rnd() < o.loss / 2;
      at(now + L * 0.5, () => {
        if (requestLost) { note('psp', 'request lost before reaching the PSP', 'err'); return; }
        let res;
        if (pk && psp.byKey.has(pk)) { res = psp.byKey.get(pk); note('psp', 'dedupe on key → original result', 'hit'); }
        else {
          res = { code: cardDeclines ? 402 : 200 };
          if (res.code === 200) psp.charges++;
          if (pk) psp.byKey.set(pk, res);
          note('psp', res.code === 200 ? '💳 CHARGED #' + psp.charges : 'declined', res.code === 200 ? (psp.charges > 1 ? 'err' : 'ok') : 'warn');
        }
        psp.byAttempt.set(att.id, res);
        if (rnd() < o.loss / 2) { note('psp', 'response lost on the way back', 'err'); return; }
        msg('psp', 'svc', now, now + L * 0.5, res.code === 200 ? '200 captured' : '402 declined', res.code === 200 ? 'ok' : 'warn');
        at(now + L * 0.5, () => {
          if (answered) { note('svc', 'late PSP response dropped (connection already timed out)', 'warn'); return; }
          answered = true;
          finish(att, key, n, res);
        });
      });
      at(now + o.sto, () => {
        if (answered) return;
        answered = true;
        note('svc', '⏱ PSP timeout — outcome unknown', 'warn');
        onTimeout(att, key, n);
      });
    }
    function finish(att, key, n, res) {
      att.state = res.code === 200 ? 'SUCCEEDED' : 'FAILED';
      if (o.sk) svc.idem.set(key, { status: 'done', resp: res });
      reply(n, res, res.code === 200 ? 'paid' : 'declined');
    }
    function onTimeout(att, key, n) {
      if (o.resolve) {
        att.state = 'UNKNOWN';
        if (o.sk) svc.idem.set(key, { status: 'unknown' });
        reply(n, { code: 202 }, 'processing');
        resolve(att, key, n, 0);
      } else {
        att.state = 'FAILED';
        if (o.sk) svc.idem.delete(key);
        reply(n, { code: 504 }, 'gateway timeout → “failed”');
      }
    }
    function resolve(att, key, n, tries) {
      at(now + 800 * (tries + 1), () => {
        psp.calls++;
        msg('svc', 'psp', now, now + 60, 'lookup ref=A' + att.id, 'req');
        const r = psp.byAttempt.get(att.id);
        at(now + 120, () => {
          if (att.state !== 'UNKNOWN') return;
          if (r) {
            msg('psp', 'svc', now - 60, now, 'found: ' + (r.code === 200 ? 'captured' : 'declined'), 'ok');
            att.state = r.code === 200 ? 'SUCCEEDED' : 'FAILED';
            if (o.sk) svc.idem.set(key, { status: 'done', resp: r });
            note('svc', 'UNKNOWN resolved → ' + att.state, 'ok');
          } else if (tries < 2) {
            note('svc', 'not found yet', 'warn');
            resolve(att, key, n, tries + 1);
          } else if (o.pk && att.rounds < 2) {
            att.rounds++;
            note('svc', 'not found → safe retry with SAME key', 'info');
            att.state = 'PENDING';
            callPsp(att, key, n);
          } else note('svc', 'still UNKNOWN → left for reconciliation', 'err');
        });
      });
    }

    clientSend();
    for (let guard = 0; guard < 2000 && q.length; guard++) {
      let bi = 0;
      for (let i = 1; i < q.length; i++) if (q[i].t < q[bi].t || (q[i].t === q[bi].t && q[i].s < q[bi].s)) bi = i;
      const ev = q.splice(bi, 1)[0];
      if (ev.t > now) now = ev.t;
      ev.fn();
    }
    const recorded = new Set(svc.attempts.filter((a) => a.state === 'SUCCEEDED').map((a) => a.key)).size;
    const unknown = svc.attempts.some((a) => a.state === 'UNKNOWN');
    let cat;
    if (psp.charges >= 2) cat = 'double';
    else if (psp.charges === 1) cat = recorded >= 1 ? 'ok' : unknown ? 'unknown' : 'unrec';
    else if (recorded >= 1) cat = 'phantom';
    else if (cardDeclines) cat = 'declined';
    else cat = unknown ? 'unknown' : 'uncharged';
    return { cat, charges: psp.charges, recorded, calls: psp.calls, t: cli.tDone || now, end: now };
  }

  function wirePay(root, ctx) {
    const $ = (id) => root.querySelector('#' + id);
    if (!$('pay-seq')) return;
    const log = sim.logger($('pay-log'), { max: 120 });
    const SL = [['pay-lat', (v) => v + ' ms'], ['pay-fail', (v) => v + '%'], ['pay-loss', (v) => v + '%'], ['pay-cto', (v) => sim.fmtMs(+v)], ['pay-sto', (v) => sim.fmtMs(+v)], ['pay-retries', (v) => v]];
    const sync = () => SL.forEach(([id, f]) => { $(id + '-v').textContent = f($(id).value); });
    SL.forEach(([id]) => $(id).addEventListener('input', sync));
    sync();
    const opts = () => ({
      lat: +$('pay-lat').value, fail: +$('pay-fail').value / 100, loss: +$('pay-loss').value / 100,
      cto: +$('pay-cto').value, sto: +$('pay-sto').value, retries: +$('pay-retries').value,
      ck: $('pay-ck').checked, sk: $('pay-sk').checked, pk: $('pay-pk').checked, resolve: $('pay-resolve').checked,
    });
    const TOG = ['pay-ck', 'pay-sk', 'pay-pk', 'pay-resolve'];
    $('pay-allon').addEventListener('click', () => { TOG.forEach((id) => { $(id).checked = true; }); log.log('All idempotency layers + UNKNOWN resolver enabled', 'ok'); });
    $('pay-alloff').addEventListener('click', () => { TOG.forEach((id) => { $(id).checked = false; }); log.log('All protections disabled', 'warn'); });

    /* animated sequence diagram */
    let anim = null;
    const LANES = { client: 0.14, svc: 0.5, psp: 0.86 };
    const KC = { req: '#60a5fa', ok: sim.colors.hit, warn: sim.colors.warn, err: sim.colors.miss, hit: '#a78bfa', info: sim.colors.muted };
    function drawSeq() {
      const p = sim.prepCanvas($('pay-seq'));
      if (!p) return;
      const { ctx: g, w, h } = p;
      g.clearRect(0, 0, w, h);
      g.font = '12px system-ui, sans-serif';
      const top = 34, bot = 14;
      [['client', 'Rider app / trip svc'], ['svc', 'Payment service'], ['psp', 'PSP']].forEach(([k, lab]) => {
        const x = LANES[k] * w;
        g.fillStyle = sim.colors.text;
        g.fillText(lab, x - g.measureText(lab).width / 2, 18);
        g.strokeStyle = 'rgba(148,163,184,0.35)'; g.lineWidth = 1;
        g.beginPath(); g.moveTo(x, top - 8); g.lineTo(x, h - bot); g.stroke();
      });
      if (!anim) {
        g.fillStyle = sim.colors.muted;
        g.fillText('Press “Animate one payment”. Tip: raise PSP latency above the service timeout to see UNKNOWN outcomes.', 12, h / 2);
        return;
      }
      const T = Math.max(1, anim.T), cur = anim.t;
      const yOf = (t) => top + (Math.min(t, T) / T) * (h - top - bot);
      g.font = '10px ui-monospace, monospace';
      const placed = [];
      anim.tr.forEach((m) => {
        if (m.t0 > cur) return;
        const x1 = LANES[m.from] * w, x2 = LANES[m.to] * w, y1 = yOf(m.t0);
        const col = KC[m.kind] || sim.colors.text;
        let ty = y1;
        while (placed.some((p2) => Math.abs(p2.y - ty) < 11 && p2.x === Math.round(Math.min(x1, x2)))) ty += 11;
        placed.push({ y: ty, x: Math.round(Math.min(x1, x2)) });
        if (m.from === m.to) {
          g.fillStyle = col;
          g.beginPath(); g.arc(x1, y1, 3.5, 0, Math.PI * 2); g.fill();
          const right = m.from !== 'psp';
          const tx = right ? x1 + 7 : x1 - 7 - g.measureText(m.label).width;
          g.fillText(m.label, tx, ty + 3);
          return;
        }
        const frac = Math.min(1, (cur - m.t0) / Math.max(1, m.t1 - m.t0));
        const xe = x1 + (x2 - x1) * frac, ye = y1 + (yOf(m.t1) - y1) * frac;
        g.strokeStyle = col; g.fillStyle = col; g.lineWidth = 1.6;
        g.beginPath(); g.moveTo(x1, y1); g.lineTo(xe, ye); g.stroke();
        if (frac < 1) { g.beginPath(); g.arc(xe, ye, 4, 0, Math.PI * 2); g.fill(); }
        else {
          const dir = Math.sign(x2 - x1);
          g.beginPath(); g.moveTo(xe, ye); g.lineTo(xe - dir * 7, ye - 4); g.lineTo(xe - dir * 7, ye + 4); g.closePath(); g.fill();
        }
        const lx = Math.min(x1, x2) + 6;
        g.fillText(m.label, lx, ty - 3);
      });
      g.fillStyle = sim.colors.text;
      g.font = '11px ui-monospace, monospace';
      g.fillText('t = ' + sim.fmtMs(Math.min(cur, T)), 8, h - 2);
    }
    let animSeed = 7;
    $('pay-one').addEventListener('click', () => {
      const o = opts(), tr = [];
      const r = simPayment(o, sim.rng(animSeed++), tr);
      const T = Math.max(...tr.map((m) => m.t1), 1);
      anim = { tr, T, t: 0, speed: T / 7000, r, reported: false };
      log.log('Animating one capture (' + [o.ck ? 'client key' : 'new key per retry', o.sk ? 'service idem' : 'no service idem', o.pk ? 'PSP key' : 'no PSP key', o.resolve ? 'UNKNOWN resolver' : 'timeout = failed'].join(', ') + ')', 'info');
    });
    ctx.interval(() => {
      if (!anim) return;
      if (anim.t < anim.T) anim.t += 40 * anim.speed;
      else if (!anim.reported) {
        anim.reported = true;
        const NAMES = { ok: '✔ charged once and recorded', double: '✗ DOUBLE CHARGE (' + anim.r.charges + ' captures)', unrec: '✗ charged but our records say not paid', unknown: '… UNKNOWN — needs reconciliation', declined: 'declined by issuer (correct)', uncharged: '✗ never charged (lost revenue)', phantom: '✗ recorded as paid but never charged' };
        log.log('Outcome: ' + NAMES[anim.r.cat] + ' · PSP calls ' + anim.r.calls, anim.r.cat === 'ok' || anim.r.cat === 'declined' ? 'ok' : 'err');
      }
      drawSeq();
    }, 40);
    drawSeq();

    /* batch + reconciliation */
    let last = null, seed = 1000;
    const setStat = (id, v, tone) => { const el = $(id); el.querySelector('.stat-value').textContent = v; el.className = 'stat' + (tone ? ' stat-' + tone : ''); };
    const CATS = ['ok', 'double', 'unrec', 'unknown', 'declined', 'uncharged', 'phantom'];
    const LBL = ['ok', 'double', 'unrecorded', 'unknown', 'declined', 'uncharged', 'phantom'];
    const COLS = [sim.colors.hit, sim.colors.miss, sim.colors.miss, sim.colors.warn, sim.colors.muted, sim.colors.warn, sim.colors.miss];
    function show(cnt, calls, p99, title) {
      setStat('pay-s-ok', cnt.ok, 'good');
      setStat('pay-s-double', cnt.double, cnt.double ? 'bad' : 'good');
      setStat('pay-s-unrec', cnt.unrec, cnt.unrec ? 'bad' : 'good');
      setStat('pay-s-unknown', cnt.unknown, cnt.unknown ? 'warn' : 'good');
      setStat('pay-s-declined', cnt.declined);
      setStat('pay-s-calls', calls.toFixed(2));
      setStat('pay-s-p99', p99);
      sim.barChart($('pay-bars'), { labels: LBL, values: CATS.map((k) => cnt[k]), colors: COLS });
      if (title) log.log(title, 'info');
    }
    $('pay-run').addEventListener('click', () => {
      const o = opts(), rnd = sim.rng(seed++);
      const cnt = { ok: 0, double: 0, unrec: 0, unknown: 0, declined: 0, uncharged: 0, phantom: 0 };
      let calls = 0, extra = 0;
      const ts = [];
      for (let i = 0; i < 1000; i++) {
        const r = simPayment(o, rnd, null);
        cnt[r.cat]++; calls += r.calls; ts.push(r.t);
        if (r.charges > 1) extra += r.charges - 1;
      }
      ts.sort((a, b) => a - b);
      last = { cnt, extra, o };
      show(cnt, calls / 1000, sim.fmtMs(ts[989]));
      const bad = cnt.double + cnt.unrec + cnt.phantom + cnt.uncharged;
      log.log('1,000 captures: ' + cnt.ok + ' clean, ' + cnt.double + ' double-charged (' + extra + ' extra captures), ' + cnt.unrec + ' charged-but-unrecorded, ' + cnt.unknown + ' UNKNOWN, ' + cnt.uncharged + ' never charged.', bad ? 'err' : 'ok');
    });
    $('pay-recon').addEventListener('click', () => {
      if (!last) { log.log('Run 1,000 payments first, then reconcile them against the PSP settlement file.', 'warn'); return; }
      const c0 = last.cnt;
      const fixed = { ok: c0.ok + c0.unrec + c0.unknown + c0.phantom, double: c0.double, unrec: 0, unknown: 0, declined: c0.declined, uncharged: c0.uncharged, phantom: 0 };
      show(fixed, 0, '—');
      setStat('pay-s-double', c0.double + ' (refunded)', c0.double ? 'warn' : 'good');
      log.log('Reconciliation (T+1): matched our attempts and ledger against the settlement file. Refunded ' + last.extra + ' duplicate captures, recorded ' + c0.unrec + ' unrecorded charges, resolved ' + c0.unknown + ' UNKNOWNs, reversed ' + c0.phantom + ' phantom records. ' +
        (c0.double ? 'But ' + c0.double + ' riders already saw a double charge for a day — reconciliation repairs books, not trust.' : 'Nothing customer-visible happened — prevention beat repair.') +
        (c0.uncharged ? ' ' + c0.uncharged + ' payments were never charged: retry as a new intent (arrears).' : ''), c0.double ? 'warn' : 'ok');
    });
  }

  /* ------------------------------------------------------------------ */
  /* LAB 2 wiring — ledger playground + hot account                       */
  /* ------------------------------------------------------------------ */
  const LG_ACCTS = [
    ['rider_receivable', 'Rider receivable', 'Asset'],
    ['psp_clearing', 'PSP clearing', 'Asset'],
    ['bank', 'Bank', 'Asset'],
    ['driver_payable', 'Driver payable', 'Liability'],
    ['platform_revenue', 'Platform revenue', 'Revenue'],
    ['refunds', 'Refunds (contra-revenue)', 'Contra-rev'],
    ['psp_fees', 'PSP fees', 'Expense'],
  ];
  const money = (m) => (m < 0 ? '−' : '') + '$' + (Math.abs(m) / 100).toFixed(2);

  function wireLedger(root, ctx) {
    const $ = (id) => root.querySelector('#' + id);
    if (!$('lg-accts')) return;
    const log = sim.logger($('lg-log'), { max: 60 });
    let lines, journal, keys, unsettled, nCash, nSettle, nPayout, flash;
    const reset = () => {
      lines = {}; LG_ACCTS.forEach(([k]) => { lines[k] = []; });
      journal = []; keys = new Map(); unsettled = []; nCash = 0; nSettle = 0; nPayout = 0; flash = new Set();
    };
    reset();
    const bal = (k) => lines[k].reduce((a, l) => a + l.amt, 0);
    const opt = LG_ACCTS.map(([k, n]) => '<option value="' + k + '">' + n + '</option>').join('');
    $('lg-dr').innerHTML = opt; $('lg-cr').innerHTML = opt;
    $('lg-cr').value = 'platform_revenue';

    function render(tbMsg, bad) {
      $('lg-accts').innerHTML = LG_ACCTS.map(([k, n, type]) => {
        const dr = lines[k].filter((l) => l.amt > 0), cr = lines[k].filter((l) => l.amt < 0);
        const rows = Math.max(dr.length, cr.length, 1);
        let t = '';
        for (let i = 0; i < rows; i++) {
          t += '<div>' + (dr[i] ? '#' + dr[i].txn + ' ' + money(dr[i].amt) : '') + '</div><div>' + (cr[i] ? '#' + cr[i].txn + ' ' + money(-cr[i].amt) : '') + '</div>';
        }
        return '<div class="lg-acct' + (flash.has(k) ? ' lg-flash' : '') + '"><h5><span>' + n + ' <span class="muted">(' + type + ')</span></span><span>' + money(bal(k)) + '</span></h5>' +
          '<div class="lg-t"><div class="muted">Debit</div><div class="muted">Credit</div>' + t + '</div></div>';
      }).join('');
      const total = LG_ACCTS.reduce((a, [k]) => a + bal(k), 0);
      const tb = $('lg-tb');
      tb.className = 'lg-tb ' + (bad || total !== 0 ? 'lg-bad' : 'lg-ok');
      tb.innerHTML = 'Trial balance (Σ of all accounts): <b>' + money(total) + '</b> · ' + journal.length + ' transactions, ' +
        journal.reduce((a, j) => a + j.lines.length, 0) + ' lines' + (tbMsg ? ' · ' + tbMsg : '');
      $('lg-journal').innerHTML = journal.length ? c.table(['Txn', 'Idempotency key', 'Lines (Dr + / Cr −)', 'Σ'], journal.slice(-8).reverse().map((j) => [
        '#' + j.id, j.key, j.lines.map((l) => l[0] + ' ' + (l[1] > 0 ? '+' : '−') + (Math.abs(l[1]) / 100).toFixed(2)).join(' · '), money(j.lines.reduce((a, l) => a + l[1], 0)),
      ])) : '<p class="small muted">Journal is empty — post the trip events in order.</p>';
    }
    function post(key, lns, guard) {
      if (keys.has(key)) {
        log.log('↩ idempotency key <span class="mono">' + c.esc(key) + '</span> already posted as txn #' + keys.get(key) + ' → returned the original, no new lines', 'hit');
        render('replay deduped');
        return false;
      }
      const sum = lns.reduce((a, l) => a + l[1], 0);
      if (lns.some((l) => !Number.isInteger(l[1]) || l[1] === 0)) { log.log('✗ rejected: amounts must be non-zero integers in minor units', 'err'); render('rejected', true); return false; }
      if (sum !== 0) { log.log('✗ REJECTED <span class="mono">' + c.esc(key) + '</span>: debits ≠ credits (Σ = ' + money(sum) + '). Nothing was written.', 'err'); render('last attempt rejected: Σ=' + money(sum), true); return false; }
      if (guard) { const g = guard(); if (g) { log.log('✗ REJECTED: ' + g, 'err'); render('rejected by balance check', true); return false; } }
      const id = journal.length + 1;
      journal.push({ id, key, lines: lns });
      keys.set(key, id);
      flash = new Set(lns.map((l) => l[0]));
      lns.forEach(([acct, amt]) => lines[acct].push({ txn: id, amt }));
      log.log('✔ txn #' + id + ' <span class="mono">' + c.esc(key) + '</span> posted (' + lns.length + ' lines, Σ = 0)', 'ok');
      render();
      ctx.timeout(() => { flash = new Set(); render(); }, 900);
      return true;
    }
    const EV = {
      complete: () => post('trip_1:complete', [['rider_receivable', 2500], ['driver_payable', -1875], ['platform_revenue', -625]]),
      capture: () => {
        if (!keys.has('trip_1:complete')) log.log('Note: in production the capture would wait for the completion event; posting anyway.', 'warn');
        if (post('trip_1:final_capture', [['psp_clearing', 2500], ['rider_receivable', -2500]])) unsettled.push(2500);
      },
      tip: () => { if (post('trip_1:tip:1', [['psp_clearing', 500], ['driver_payable', -500]])) unsettled.push(500); },
      refund: () => post('trip_1:refund:1', [['refunds', 300], ['psp_clearing', -300]]),
      settle: () => {
        const B = bal('psp_clearing');
        if (B <= 0) { log.log('Nothing to settle: PSP clearing balance is ' + money(B), 'warn'); return; }
        const fee = unsettled.reduce((a, x) => a + Math.round(x * 0.029) + 30, 0);
        if (post('settlement:' + ++nSettle, [['bank', B - fee], ['psp_fees', fee], ['psp_clearing', -B]])) unsettled = [];
      },
      payout: () => {
        const D = -bal('driver_payable');
        if (D <= 0) { log.log('No payout: driver payable is ' + money(-D) + ' (driver owes or nothing owed). Negative balances are netted against future earnings.', 'warn'); return; }
        post('payout:week:' + ++nPayout, [['driver_payable', D], ['bank', -D]]);
      },
      cashfee: () => post('cash_trip_' + ++nCash + ':fee', [['driver_payable', 400], ['platform_revenue', -400]]),
    };
    root.querySelectorAll('[data-ev]').forEach((b) => b.addEventListener('click', () => EV[b.getAttribute('data-ev')]()));
    $('lg-replay').addEventListener('click', () => {
      if (!keys.has('trip_1:final_capture')) { log.log('Post “2 · Capture fare” first, then replay it.', 'warn'); return; }
      post('trip_1:final_capture', [['psp_clearing', 2500], ['rider_receivable', -2500]]);
    });
    $('lg-unbal').addEventListener('click', () => post('trip_2:complete', [['rider_receivable', 2500], ['driver_payable', -1875], ['platform_revenue', -600]]));
    $('lg-overpay').addEventListener('click', () => {
      const owed = -bal('driver_payable'), amt = Math.max(0, owed) + 5000;
      post('instant_payout:' + Date.now(), [['driver_payable', amt], ['bank', -amt]], () =>
        bal('driver_payable') + amt > 0 ? 'instant payout ' + money(amt) + ' exceeds earnings owed ' + money(Math.max(0, owed)) + ' (conditional UPDATE … WHERE balance + amt <= 0 matched 0 rows)' : null);
    });
    $('lg-reset').addEventListener('click', () => { reset(); log.clear(); render(); log.log('Books reset.', 'info'); });
    $('lg-post').addEventListener('click', () => {
      const dr = $('lg-dr').value, cr = $('lg-cr').value;
      const a = Math.round(+$('lg-amt').value * 100), b = Math.round(+$('lg-cramt').value * 100);
      if (dr === cr) { log.log('✗ rejected: debit and credit account are the same', 'err'); return; }
      if (!(a > 0) || !(b > 0)) { log.log('✗ rejected: amounts must be positive', 'err'); return; }
      post('manual:' + (journal.length + 1) + ':' + dr + '>' + cr, [[dr, a], [cr, -b]]);
    });
    render();

    /* hot account contention */
    const HS = [['lg-load', (v) => sim.fmt(+v) + '/s'], ['lg-lock', (v) => v + ' ms'], ['lg-subs', (v) => v], ['lg-cpu', (v) => sim.fmt(+v) + '/s']];
    const hsync = () => HS.forEach(([id, f]) => { $(id + '-v').textContent = f($(id).value); });
    HS.forEach(([id]) => $(id).addEventListener('input', hsync));
    hsync();
    const rnd = sim.rng(42);
    let queues = [0], hist = { off: [], ach: [] }, parts = [], tick = 0;
    const gauss = () => { let u = 0; while (!u) u = rnd(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rnd()); };
    const setStat = (id, v, tone) => { const el = $(id); el.querySelector('.stat-value').textContent = v; el.className = 'stat' + (tone ? ' stat-' + tone : ''); };
    ctx.interval(() => {
      const L = +$('lg-load').value, lock = +$('lg-lock').value, N = +$('lg-subs').value, CPU = +$('lg-cpu').value;
      if (queues.length !== N) {
        const total = queues.reduce((a, b) => a + b, 0);
        queues = Array.from({ length: N }, () => total / N);
      }
      const dt = 0.1, perSub = 1000 / lock;
      const arrivals = Math.max(0, L * dt + Math.sqrt(L * dt) * gauss());
      let want = 0;
      const serveCap = queues.map((qv, i) => {
        const share = arrivals / N * Math.max(0, 1 + (N > 1 ? 0.15 * gauss() : 0));
        queues[i] += share;
        const s = Math.min(queues[i], perSub * dt);
        want += s;
        return s;
      });
      const scale = want > CPU * dt ? (CPU * dt) / want : 1;
      let served = 0, maxWait = 0, maxQ = 0;
      queues.forEach((qv, i) => {
        const s = serveCap[i] * scale;
        queues[i] = Math.min(qv - s, perSub * 30); // beyond ~30 s of backlog, requests time out and are shed
        served += s;
        const rate = perSub * scale;
        maxWait = Math.max(maxWait, queues[i] / rate);
        maxQ = Math.max(maxQ, queues[i]);
      });
      const cap = Math.min(N * perSub, CPU);
      const rho = Math.min(0.999, L / cap);
      const p99 = lock + maxWait * 1000 + (rho < 1 ? lock * (rho / (1 - rho)) * 4.6 : 0);
      const tps = served / dt;
      hist.off.push(L); hist.ach.push(tps);
      if (hist.off.length > 150) { hist.off.shift(); hist.ach.shift(); }
      const qTot = queues.reduce((a, b) => a + b, 0);
      setStat('lg-h-tps', sim.fmt(Math.round(tps)) + '/s', tps >= L * 0.97 ? 'good' : 'bad');
      setStat('lg-h-cap', sim.fmt(Math.round(cap)) + '/s' + (N * perSub > CPU ? ' (CPU-bound)' : ' (lock-bound)'), cap >= L ? 'good' : 'bad');
      setStat('lg-h-queue', sim.fmt(Math.round(qTot)), qTot > L * 0.05 ? 'bad' : 'good');
      setStat('lg-h-p99', sim.fmtMs(p99), p99 > 200 ? 'bad' : p99 > 50 ? 'warn' : 'good');

      tick++;
      const p = sim.prepCanvas($('lg-hot'));
      if (p) {
        const { ctx: g, w, h } = p;
        g.clearRect(0, 0, w, h);
        const x0 = w * 0.3, colW = (w - x0 - 10) / N;
        const spawn = Math.min(6, Math.ceil(L / 2000));
        for (let k = 0; k < spawn; k++) parts.push({ x: 10, y: h * (0.2 + 0.6 * rnd()), tgt: Math.floor(rnd() * N), v: 0.04 + rnd() * 0.03 });
        g.fillStyle = sim.colors.muted;
        g.font = '11px ui-monospace, monospace';
        g.fillText('postings ' + sim.fmt(L) + '/s →', 10, 14);
        parts = parts.filter((pt) => {
          const tx = x0 + colW * (pt.tgt + 0.5), ty = h * 0.55;
          pt.x += (tx - pt.x) * pt.v * 3; pt.y += (ty - pt.y) * pt.v * 3;
          g.fillStyle = '#60a5fa';
          g.fillRect(pt.x - 1.5, pt.y - 1.5, 3, 3);
          return Math.abs(tx - pt.x) > 4;
        });
        if (parts.length > 400) parts = parts.slice(-400);
        queues.forEach((qv, i) => {
          const util = Math.min(1, serveCap[i] * scale / (perSub * dt));
          const x = x0 + colW * i, bw = Math.max(2, colW - 3);
          const qh = Math.min(h * 0.75, Math.log10(1 + qv) * h * 0.18);
          g.fillStyle = 'rgba(30,41,59,0.9)';
          g.fillRect(x, h * 0.1, bw, h * 0.8);
          g.fillStyle = util > 0.95 ? sim.colors.miss : util > 0.7 ? sim.colors.warn : sim.colors.hit;
          g.fillRect(x, h * 0.9 - qh - 4, bw, 4 + qh);
          if (N <= 16) {
            g.fillStyle = sim.colors.text;
            g.fillText('#' + i, x + 2, h * 0.1 + 12);
            g.fillText(sim.fmt(Math.round(qv)), x + 2, h * 0.9 - qh - 8);
          }
        });
        g.fillStyle = sim.colors.text;
        g.fillText('platform_revenue' + (N > 1 ? ' #0..#' + (N - 1) : '') + ' — bar = queue depth (log), color = lock utilization', x0, h - 4);
      }
      if (tick % 3 === 0) {
        sim.lineChart($('lg-hotchart'), { series: [{ name: 'offered/s', color: sim.colors.muted, data: hist.off }, { name: 'achieved/s', color: sim.colors.hit, data: hist.ach }], yMin: 0, xLabel: 'last 15 s' });
      }
    }, 100);
  }

  CA.register({
    id: 'payments-ledger',
    section: 'platform',
    order: 150,
    title: 'Payments: Authorization, Ledger & Idempotency',
    level: 'Expert',
    minutes: 45,
    labs: 2,
    tags: ['payments', 'idempotency', 'double-entry ledger', 'reconciliation', 'PSP', 'PCI', 'hot accounts'],
    summary: 'Authorize, capture and refund safely across flaky PSPs; record every cent in an append-only double-entry ledger; resolve unknown outcomes and reconcile against settlement files; scale hot accounts.',
    render(root, ctx) {
      root.innerHTML = partIntro() + partFlows() + partLedger() + partIdem() + partLab1() + partLab2() + partScenarios() + partEnd();
      wirePay(root, ctx);
      wireLedger(root, ctx);
    },
  });
})();
