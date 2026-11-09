#!/usr/bin/env node
'use strict';
/*
 * Load generator for the mini-Uber API (zero dependencies; real HTTP over keep-alive sockets).
 *
 *   # steady load: 5000 drivers pinging every second + 200 ride requests/s for 60s
 *   node server/loadgen.js --drivers 5000 --riders-per-sec 200 --duration 60 --target http://localhost:7070
 *
 *   # ladder: 1 → 10 → 100 → 1000 → 10000 req/s, 10s per step; prints where latency/errors "knee"
 *   node server/loadgen.js --ladder [--levels 1,10,100,1000,3000,10000] [--step 10] [--mix loc:85,nearby:8,estimate:4,ride:3]
 *
 *   # race: many concurrent ride requests for few drivers → counts double dispatch (use with CAS/locks on & off)
 *   node server/loadgen.js --scenario race [--drivers 20] [--concurrency 400]
 *
 * Generation is open-loop (requests are fired on a schedule whether or not earlier ones returned) — closed-loop
 * generators hide queueing delay ("coordinated omission"). Work is spread over worker_threads (--workers) so the
 * generator itself isn't the bottleneck; if a worker can't keep up it reports "client-saturated" drops.
 */
const { Worker, isMainThread, parentPort, workerData } = require('node:worker_threads');
const http = require('node:http');
const os = require('node:os');
const city = require('./lib/city');

/* ------------------------------------------------------------------ shared helpers */
const FOLLOWUPS = new Set(['accept', 'arrive', 'start', 'end']); // driver actions triggered by responses (not part of the offered rate)
const NB = 260; // latency histogram buckets: bucket i covers up to 0.05ms * 1.06^i  (≈ 0.05ms … 180s)
const bucketOf = (ms) => Math.max(0, Math.min(NB - 1, Math.ceil(Math.log(Math.max(ms, 0.05) / 0.05) / Math.log(1.06))));
const bucketMs = (i) => 0.05 * Math.pow(1.06, i);
function pct(h, p) {
  let n = 0;
  for (const c of h) n += c;
  if (!n) return 0;
  let k = Math.ceil((p / 100) * n);
  for (let i = 0; i < h.length; i++) if ((k -= h[i]) <= 0) return bucketMs(i);
  return bucketMs(NB - 1);
}
function parseArgs(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    if (!argv[i].startsWith('--')) continue;
    const [k, v] = argv[i].slice(2).split('=');
    if (v !== undefined) o[k] = v;
    else if (argv[i + 1] !== undefined && !argv[i + 1].startsWith('--')) o[k] = argv[++i];
    else o[k] = true;
  }
  return o;
}
function randPoint(rand) {
  // biased towards the middle of the city (where the hotspots are)
  const x = Math.max(0, Math.min(city.W - 1, city.W / 2 + (rand() - 0.5) * city.W * (rand() < 0.6 ? 0.5 : 1)));
  const y = Math.max(0, Math.min(city.H - 1, city.H / 2 + (rand() - 0.5) * city.H * (rand() < 0.6 ? 0.5 : 1)));
  return { lat: +city.latOf(y).toFixed(6), lng: +city.lngOf(x).toFixed(6) };
}

if (isMainThread) main().catch((e) => (console.error(e), process.exit(1)));
else workerMain();

/* ================================================================== main thread */
async function main() {
  const a = parseArgs(process.argv.slice(2));
  if (a.help || a.h) {
    console.log(require('node:fs').readFileSync(__filename, 'utf8').split('*/')[0]);
    return;
  }
  const target = (a.target || process.env.TARGET || 'http://localhost:7070').replace(/\/$/, '');
  const ok = await probe(target);
  if (!ok) {
    console.error(`✗ ${target}/api/health is not reachable — start the server first (node server/index.js)`);
    process.exit(2);
  }
  console.log(`target ${target} → ${ok.mode || '?'} mode${ok.host ? ' (' + ok.host + ')' : ''}`);
  if (a.scenario === 'race') return race(target, a);
  if (a.ladder) return ladder(target, a);
  return steady(target, a);
}

function probe(target) {
  return getJson(target + '/api/health').catch(() => null);
}
function getJson(url, method = 'GET', body) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const req = http.request(url, { method, headers: data ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } : {} }, (res) => {
      const ch = [];
      res.on('data', (c) => ch.push(c));
      res.on('end', () => {
        try {
          resolve(JSON.parse(Buffer.concat(ch).toString()));
        } catch (e) {
          reject(e);
        }
      });
    });
    req.setTimeout(5000, () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

/** Spawn workers for one phase and aggregate their per-second reports. */
function runPhase({ target, workers, rate, durationSec, mix, drivers, ridersPerSec, mode, onSecond, maxInflight }) {
  return new Promise((resolve) => {
    const ws = [];
    const totals = newAgg();
    let done = 0;
    const perSec = new Map(); // second -> agg
    for (let w = 0; w < workers; w++) {
      const worker = new Worker(__filename, {
        workerData: { w, workers, target, rate: rate / workers, durationSec, mix, drivers: Math.ceil(drivers / workers), ridersPerSec: ridersPerSec / workers, mode, maxInflight: Math.ceil(maxInflight / workers) },
      });
      worker.on('message', (m) => {
        if (m.type === 'sec') {
          let agg = perSec.get(m.sec);
          if (!agg) perSec.set(m.sec, (agg = newAgg()));
          merge(agg, m.agg);
          merge(totals, m.agg);
          agg.reports = (agg.reports || 0) + 1;
          if (agg.reports === workers) {
            onSecond && onSecond(m.sec, agg);
            perSec.delete(m.sec);
          }
        } else if (m.type === 'done') {
          if (++done === workers) resolve(totals);
        }
      });
      worker.on('error', (e) => console.error('worker error', e));
      ws.push(worker);
    }
  });
}
function newAgg() {
  return { sent: 0, ok: 0, okSched: 0, err: 0, drops: 0, codes: {}, hist: new Array(NB).fill(0), ops: {}, servedBy: {}, inflight: 0 };
}
function merge(a, b) {
  a.sent += b.sent;
  a.ok += b.ok;
  a.okSched += b.okSched;
  a.err += b.err;
  a.drops += b.drops;
  a.inflight += b.inflight || 0;
  for (const [k, v] of Object.entries(b.codes)) a.codes[k] = (a.codes[k] || 0) + v;
  for (const [k, v] of Object.entries(b.servedBy)) a.servedBy[k] = (a.servedBy[k] || 0) + v;
  for (let i = 0; i < NB; i++) a.hist[i] += b.hist[i];
  for (const [op, o] of Object.entries(b.ops)) {
    const x = (a.ops[op] = a.ops[op] || { n: 0, err: 0, hist: new Array(NB).fill(0) });
    x.n += o.n;
    x.err += o.err;
    for (let i = 0; i < NB; i++) x.hist[i] += o.hist[i];
  }
}
const f1 = (v) => (v >= 100 ? Math.round(v).toString() : v >= 10 ? v.toFixed(1) : v.toFixed(2));
const pad = (s, n) => String(s).padStart(n);
function servedLine(sb) {
  const e = Object.entries(sb).sort((x, y) => y[1] - x[1]);
  if (e.length <= 1) return '';
  const tot = e.reduce((s, [, v]) => s + v, 0);
  return '  served-by: ' + e.map(([k, v]) => `${k.slice(-12)} ${Math.round((v / tot) * 100)}%`).join(' · ');
}
function codesLine(codes) {
  return Object.entries(codes)
    .sort()
    .map(([k, v]) => `${k}:${v}`)
    .join(' ');
}
function defaultWorkers(rate) {
  return Math.max(1, Math.min(os.availableParallelism ? os.availableParallelism() - 2 : 4, Math.ceil(rate / 2500)));
}

/* ------------------------------------------------------------------ steady */
async function steady(target, a) {
  const drivers = Number(a.drivers || 1000);
  const ridersPerSec = Number(a['riders-per-sec'] || 20);
  const durationSec = Number(a.duration || 30);
  const rate = drivers + ridersPerSec * 2;
  const workers = Number(a.workers || defaultWorkers(rate));
  console.log(`steady: ${drivers} drivers × 1 ping/s + ${ridersPerSec} riders/s (estimate + ride) ≈ ${rate} req/s for ${durationSec}s on ${workers} worker(s)\n`);
  console.log('  sec   sent/s     ok/s   err/s   p50ms   p95ms   p99ms  inflight  status codes');
  const t = await runPhase({
    target,
    workers,
    rate,
    durationSec,
    drivers,
    ridersPerSec,
    mode: 'steady',
    maxInflight: Number(a['max-inflight'] || 20000),
    onSecond: (sec, g) => console.log(`${pad(sec, 5)} ${pad(g.sent, 8)} ${pad(g.ok, 8)} ${pad(g.err + g.drops, 7)} ${pad(f1(pct(g.hist, 50)), 7)} ${pad(f1(pct(g.hist, 95)), 7)} ${pad(f1(pct(g.hist, 99)), 7)} ${pad(g.inflight, 9)}  ${codesLine(g.codes)}${servedLine(g.servedBy)}`),
  });
  printTotals(t, durationSec);
}
function printTotals(t, durationSec) {
  console.log(`\nTOTAL ${t.sent} requests in ${durationSec}s → ${f1(t.ok / durationSec)} ok/s · errors ${t.err} · client drops ${t.drops} · p50 ${f1(pct(t.hist, 50))}ms p95 ${f1(pct(t.hist, 95))}ms p99 ${f1(pct(t.hist, 99))}ms`);
  console.log('per operation:');
  for (const [op, o] of Object.entries(t.ops).sort((x, y) => y[1].n - x[1].n)) console.log(`  ${op.padEnd(10)} n=${pad(o.n, 7)}  err=${pad(o.err, 5)}  p50 ${pad(f1(pct(o.hist, 50)), 6)}ms  p99 ${pad(f1(pct(o.hist, 99)), 7)}ms`);
  const sb = servedLine(t.servedBy);
  if (sb) console.log(sb.trim());
}

/* ------------------------------------------------------------------ ladder */
async function ladder(target, a) {
  const levels = String(a.levels || '1,10,100,1000,3000,10000,20000,40000')
    .split(',')
    .map(Number)
    .filter((x) => x > 0);
  const step = Number(a.step || 10);
  const mix = parseMix(a.mix || 'loc:85,nearby:8,estimate:4,ride:3');
  const drivers = Number(a.drivers || 2000);
  console.log(`ladder: ${levels.join(' → ')} req/s, ${step}s per step, mix ${JSON.stringify(mix)}, ${drivers} synthetic drivers\n`);
  const rows = [];
  let knee = null;
  let baseP99 = null;
  for (const rate of levels) {
    const workers = Number(a.workers || defaultWorkers(rate));
    process.stdout.write(`▶ ${rate} req/s (${workers} worker${workers > 1 ? 's' : ''}) `);
    let server = null;
    const t = await runPhase({
      target,
      workers,
      rate,
      durationSec: step,
      mix,
      drivers,
      mode: 'ladder',
      maxInflight: Number(a['max-inflight'] || Math.max(500, rate * 2)),
      onSecond: (sec) => {
        process.stdout.write('.');
        // sample the server's own CPU / event-loop delay while it is under this load
        if (sec === step - 1) getJson(target + '/api/summary').then((s) => (server = s), () => {});
      },
    });
    const achieved = t.okSched / step;
    const errPct = t.sent ? ((t.err + t.drops) / (t.sent + t.drops)) * 100 : 0;
    const row = { rate, achieved, p50: pct(t.hist, 50), p95: pct(t.hist, 95), p99: pct(t.hist, 99), errPct, codes: t.codes, servedBy: t.servedBy, cpu: server && server.process ? server.process.cpuPct : null, loop: server && server.process ? server.process.loopP99Ms : null };
    rows.push(row);
    const reasons = [];
    if (achieved < rate * 0.9 && rate * step - t.okSched > 2) reasons.push(`throughput ${f1(achieved)}/s < 90% of offered`);
    if (errPct > 1) reasons.push(`errors ${errPct.toFixed(1)}%`);
    if (baseP99 != null && row.p99 > Math.max(baseP99 * 5, 50)) reasons.push(`p99 ${f1(row.p99)}ms ≫ baseline ${f1(baseP99)}ms`);
    if (!reasons.length && t.ok >= 50) baseP99 = baseP99 == null ? row.p99 : Math.min(baseP99, row.p99);
    row.verdict = reasons.length ? '⚠ ' + reasons.join('; ') : 'ok';
    console.log(` achieved ${f1(achieved)}/s p99 ${f1(row.p99)}ms err ${errPct.toFixed(2)}%${row.cpu != null ? ` · server CPU ${row.cpu}% loop-p99 ${row.loop}ms` : ''}`);
    if (reasons.length && !knee) knee = row;
    if (reasons.length && (achieved < rate * 0.5 || errPct > 20)) {
      console.log('  (stopping: far past the knee)');
      break;
    }
    await new Promise((r) => setTimeout(r, 1500)); // let queues drain between steps
  }
  console.log('\n  offered/s  achieved/s   p50ms   p95ms   p99ms   err%   srvCPU%  loop-p99  verdict');
  for (const r of rows) console.log(`${pad(r.rate, 11)} ${pad(f1(r.achieved), 11)} ${pad(f1(r.p50), 7)} ${pad(f1(r.p95), 7)} ${pad(f1(r.p99), 7)} ${pad(r.errPct.toFixed(2), 6)} ${pad(r.cpu == null ? '–' : r.cpu, 9)} ${pad(r.loop == null ? '–' : r.loop + 'ms', 9)}  ${r.verdict}${servedLine(r.servedBy)}`);
  if (knee) {
    const prev = rows[rows.indexOf(knee) - 1];
    console.log(`\n⇒ KNEE between ${prev ? prev.rate : 0} and ${knee.rate} req/s offered (max sustained ≈ ${f1(Math.max(...rows.filter((r) => r.verdict === 'ok').map((r) => r.achieved), 0))} ok/s).`);
    console.log('  Past the knee, queues grow without bound: latency explodes first, then errors/timeouts. This box/process is "full" —');
    console.log('  the next order of magnitude needs horizontal scaling (more replicas behind the LB, sharded state), not a faster loop.');
  } else console.log(`\n⇒ No knee found up to ${levels[levels.length - 1]} req/s — raise --levels.`);
}
function parseMix(s) {
  const m = {};
  for (const part of String(s).split(',')) {
    const [k, v] = part.split(':');
    if (k && Number(v) > 0) m[k.trim()] = Number(v);
  }
  return m;
}

/* ------------------------------------------------------------------ race (double dispatch) */
async function race(target, a) {
  const D = Number(a.drivers || 20);
  const N = Number(a.concurrency || 400);
  const spot = { lat: 37.7749, lng: -122.4194 };
  const agent = new http.Agent({ keepAlive: true, maxSockets: 512 });
  const req = (method, path, body, headers = {}) =>
    new Promise((resolve) => {
      const data = body ? JSON.stringify(body) : null;
      const r = http.request(target + path, { method, agent, headers: { 'content-type': 'application/json', ...(data ? { 'content-length': Buffer.byteLength(data) } : {}), ...headers } }, (res) => {
        const ch = [];
        res.on('data', (c) => ch.push(c));
        res.on('end', () => {
          let j = null;
          try {
            j = JSON.parse(Buffer.concat(ch).toString());
          } catch (e) {}
          resolve({ status: res.statusCode, body: j, host: res.headers['x-served-by'] });
        });
      });
      r.setTimeout(15000, () => r.destroy(new Error('timeout')));
      r.on('error', (e) => resolve({ status: 599, body: { error: e.message } }));
      if (data) r.write(data);
      r.end();
    });
  const runId = Date.now().toString(36);
  console.log(`race: reset, ${D} drivers parked at one corner, ${N} concurrent ride requests from the same corner`);
  // Pause the built-in simulator (if any) so only our drivers compete.
  const simCfg = (await req('GET', '/api/sim/config')).body;
  const hadSim = simCfg && simCfg.sim && !simCfg.sim.paused;
  if (hadSim) await req('POST', '/api/sim/config', { paused: true });
  await req('POST', '/api/admin/reset');
  await Promise.all(Array.from({ length: D }, (_, i) => req('POST', `/api/drivers/race-${runId}-${i}/location`, { lat: spot.lat + i * 1e-5, lng: spot.lng, seq: 1 })));
  const t0 = Date.now();
  const served = {};
  const statuses = {};
  // Drivers accept every offer they see, as fast as they can (single-process mode uses offers; distributed mode auto-assigns).
  let polling = true;
  const accepted = new Set();
  const pollers = Array.from({ length: D }, async (_, i) => {
    const id = `race-${runId}-${i}`;
    while (polling) {
      const r = await req('GET', `/api/drivers/${id}/offer`);
      const offers = (r.body && (r.body.offers || (r.body.offer ? [r.body.offer] : []))) || [];
      for (const o of offers) {
        if (accepted.has(o.id)) continue;
        accepted.add(o.id);
        req('POST', `/api/offers/${o.id}/accept`, { driverId: id });
      }
      await new Promise((res) => setTimeout(res, 20));
    }
  });
  const results = await Promise.all(
    Array.from({ length: N }, (_, i) =>
      req('POST', '/api/rides', { riderId: `race-r${i}`, pickup: { lat: spot.lat + (i % 7) * 1e-5, lng: spot.lng }, dropoff: { lat: 37.79, lng: -122.4 } }, { 'Idempotency-Key': `race-${runId}-${i}` }).then((r) => {
        statuses[r.status] = (statuses[r.status] || 0) + 1;
        if (r.host) served[r.host] = (served[r.host] || 0) + 1;
        return r;
      })
    )
  );
  await new Promise((r) => setTimeout(r, Number(a.settle || 4000)));
  polling = false;
  await Promise.all(pollers);
  const stats = (await req('GET', '/api/cluster/stats')).body;
  console.log(`  ${N} requests in ${Date.now() - t0}ms · statuses ${JSON.stringify(statuses)} · served by ${JSON.stringify(served)}`);
  console.log(`  cluster stats: ${JSON.stringify(stats)}`);
  const dd = stats ? stats.doubleDispatch : '?';
  console.log(`\n⇒ DOUBLE DISPATCH = ${dd}  (${D} drivers, ${stats && stats.assigned} assignments, safety=${stats && (stats.locks != null ? 'redis-locks ' + stats.locks : 'CAS ' + stats.casEnabled)})`);
  if (hadSim) {
    await req('POST', '/api/admin/reset');
    await req('POST', '/api/sim/config', { paused: false });
  }
  agent.destroy();
  void results;
}

/* ================================================================== worker thread */
function workerMain() {
  const { w, target, rate, durationSec, mix, drivers, ridersPerSec, mode, maxInflight } = workerData;
  const u = new URL(target);
  const agent = new http.Agent({ keepAlive: true, maxSockets: Math.max(64, Math.min(1024, Math.ceil(rate / 4))), keepAliveMsecs: 10000 });
  let seed = (w + 1) * 2654435761;
  const rand = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296);
  const pool = Array.from({ length: Math.max(1, drivers) }, (_, i) => ({ id: `lg${w}-${Date.now().toString(36)}-${i}`, seq: 0, p: randPoint(rand), trip: null }));
  let inflight = 0;
  let agg = newAgg();
  let sec = 0;

  function send(op, method, path, body, headers, after) {
    if (inflight >= maxInflight) {
      agg.drops++;
      return;
    }
    inflight++;
    agg.sent++;
    const data = body ? JSON.stringify(body) : null;
    const t0 = performance.now();
    const req = http.request(
      { hostname: u.hostname, port: u.port || 80, path, method, agent, headers: { 'content-type': 'application/json', ...(data ? { 'content-length': Buffer.byteLength(data) } : {}), ...(headers || {}) } },
      (res) => {
        const ch = [];
        res.on('data', (c) => ch.push(c));
        res.on('end', () => {
          const ms = performance.now() - t0;
          inflight--;
          const st = res.statusCode;
          record(op, ms, st >= 500 || st === 429, st, res.headers['x-served-by']);
          if (after && st < 300) {
            try {
              after(JSON.parse(Buffer.concat(ch).toString()));
            } catch (e) {}
          }
        });
      }
    );
    req.setTimeout(10000, () => req.destroy(new Error('ETIMEDOUT')));
    req.on('error', (e) => {
      inflight--;
      record(op, performance.now() - t0, true, e.code || 'ERR');
    });
    if (data) req.write(data);
    req.end();
  }
  function record(op, ms, isErr, code, host) {
    const b = bucketOf(ms);
    agg.hist[b]++;
    isErr ? agg.err++ : agg.ok++;
    if (!isErr && !FOLLOWUPS.has(op)) agg.okSched++;
    agg.codes[code] = (agg.codes[code] || 0) + 1;
    if (host) agg.servedBy[host] = (agg.servedBy[host] || 0) + 1;
    const o = (agg.ops[op] = agg.ops[op] || { n: 0, err: 0, hist: new Array(NB).fill(0) });
    o.n++;
    if (isErr) o.err++;
    o.hist[b]++;
  }

  // --- operations
  let rideN = 0;
  function loc(d) {
    if (!d) d = pool[(rand() * pool.length) | 0];
    d.seq++;
    d.p.lat += (rand() - 0.5) * 0.0006;
    d.p.lng += (rand() - 0.5) * 0.0006;
    send('location', 'POST', `/api/drivers/${d.id}/location`, { lat: d.p.lat, lng: d.p.lng, seq: d.seq }, null, (j) => j.offer && onOffer(d, j.offer));
  }
  function onOffer(d, offer) {
    if (d.trip) return;
    d.trip = offer.tripId;
    send('accept', 'POST', `/api/offers/${offer.id}/accept`, { driverId: d.id }, null, () => {
      // Drive the trip through its lifecycle quickly so drivers become available again.
      const step = (action, delay, next) => setTimeout(() => send(action, 'POST', `/api/trips/${offer.tripId}/${action}`, { driverId: d.id }, null, next), delay);
      step('arrive', 1000, () => step('start', 500, () => step('end', 2000, () => (d.trip = null))));
    });
    setTimeout(() => (d.trip = d.trip === offer.tripId ? null : d.trip), 30000).unref();
  }
  function nearby() {
    const p = randPoint(rand);
    send('nearby', 'GET', `/api/nearby?lat=${p.lat}&lng=${p.lng}`);
  }
  function estimate() {
    send('estimate', 'POST', '/api/fare-estimate', { pickup: randPoint(rand), dropoff: randPoint(rand) });
  }
  function ride() {
    const key = `lg-${w}-${Date.now().toString(36)}-${rideN++}`;
    send('ride', 'POST', '/api/rides', { riderId: 'lg-r' + key, pickup: randPoint(rand), dropoff: randPoint(rand) }, { 'Idempotency-Key': key });
  }
  function riderFlow() {
    const pickup = randPoint(rand),
      dropoff = randPoint(rand);
    send('estimate', 'POST', '/api/fare-estimate', { pickup, dropoff }, null, (q) => {
      const key = `lg-${w}-${Date.now().toString(36)}-${rideN++}`;
      send('ride', 'POST', '/api/rides', { riderId: 'lg-r' + key, pickup, dropoff, quoteToken: q.token }, { 'Idempotency-Key': key });
    });
  }
  const ops = { loc: () => loc(), location: () => loc(), nearby, estimate, ride };
  const mixEntries = mix ? Object.entries(mix).filter(([k]) => ops[k]) : [];
  const mixTotal = mixEntries.reduce((s, [, v]) => s + v, 0);
  function pickOp() {
    let r = rand() * mixTotal;
    for (const [k, v] of mixEntries) if ((r -= v) <= 0) return ops[k];
    return ops.loc;
  }

  // --- open-loop scheduler: fire the number of requests owed since start every 5ms
  const start = performance.now();
  let fired = 0,
    ridersFired = 0,
    pingCursor = 0;
  const tick = setInterval(() => {
    const el = (performance.now() - start) / 1000;
    if (mode === 'steady') {
      // every driver pings once per second, round-robin; riders at their own rate
      const owed = Math.floor(el * pool.length) - fired;
      for (let i = 0; i < owed; i++) loc(pool[pingCursor++ % pool.length]);
      fired += Math.max(0, owed);
      const ro = Math.floor(el * ridersPerSec) - ridersFired;
      for (let i = 0; i < ro; i++) riderFlow();
      ridersFired += Math.max(0, ro);
    } else {
      const owed = Math.floor(el * rate) - fired;
      for (let i = 0; i < owed; i++) pickOp()();
      fired += Math.max(0, owed);
    }
  }, 5);
  const reporter = setInterval(() => {
    sec++;
    agg.inflight = inflight;
    parentPort.postMessage({ type: 'sec', sec, agg });
    agg = newAgg();
    if (sec >= durationSec) {
      clearInterval(tick);
      clearInterval(reporter);
      // give in-flight requests a moment, then report the tail
      setTimeout(() => {
        parentPort.postMessage({ type: 'sec', sec: sec + 1, agg });
        parentPort.postMessage({ type: 'done' });
        agent.destroy();
        process.exit(0);
      }, 1500);
    }
  }, 1000);
}
