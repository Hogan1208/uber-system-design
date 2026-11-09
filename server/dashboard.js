/* Mini-Uber live dashboard — plain canvas + EventSource, no libraries. */
(function () {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const API = location.origin.startsWith('http') ? '' : 'http://localhost:7070';
  const DRIVER_COLORS = ['#3ddc97', '#ffd166', '#4cc9f0', '#c77dff', '#555e73', '#ff6b6b'];
  const STATES = ['REQUESTED', 'MATCHING', 'DRIVER_ASSIGNED', 'DRIVER_ARRIVED', 'IN_PROGRESS', 'COMPLETED', 'CANCELLED', 'NO_DRIVERS'];
  const SVC_COLORS = { gateway: '#8ecae6', location: '#3ddc97', geo: '#90be6d', matching: '#4cc9f0', eta: '#ffd166', pricing: '#f8961e', trips: '#c77dff', bus: '#adb5bd', payments: '#ff5d73', psp: '#ff8fa3', driver: '#e9c46a', rider: '#ff9f1c', notify: '#a8dadc' };

  let city = null;
  const drivers = new Map(); // id -> {x,y,fx,fy,tx,ty,t0,s}
  const trips = new Map(); // id -> {s,d,px,py,dx,dy,r,doneAt}
  let surge = [];
  let cellById = new Map();
  let last = null; // last metrics summary
  let selected = null;
  const recent = [];
  let frames = 0;

  async function api(method, path, body) {
    try {
      const r = await fetch(API + path, { method, headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
      return await r.json();
    } catch (e) {
      return { error: String(e) };
    }
  }

  /* ---------------------------------------------------------------- map */
  const map = $('map');
  const mctx = map.getContext('2d');
  let scale = 10;
  let roadLayer = null;
  const sx = (x) => (x + 0.5) * scale;
  const sy = (y) => (city.H - 0.5 - y) * scale;

  function resize() {
    if (!city) return;
    const dpr = window.devicePixelRatio || 1;
    const w = map.clientWidth;
    const h = (w * city.H) / city.W;
    map.width = Math.round(w * dpr);
    map.height = Math.round(h * dpr);
    scale = map.width / city.W;
    roadLayer = document.createElement('canvas');
    roadLayer.width = map.width;
    roadLayer.height = map.height;
    drawRoads(roadLayer.getContext('2d'));
  }
  function drawRoads(g) {
    const { W, H, riverCol, bridges, arterialEvery } = city;
    g.fillStyle = '#0d1320';
    g.fillRect(0, 0, roadLayer.width, roadLayer.height);
    // river
    g.beginPath();
    for (let y = 0; y < H; y++) g.lineTo(sx(riverCol[y] + 0.5), sy(y));
    g.strokeStyle = '#1b4f8a';
    g.lineWidth = scale * 0.75;
    g.lineJoin = 'round';
    g.stroke();
    const side = (x, y) => (x <= riverCol[y] ? 0 : 1);
    for (let y = 0; y < H; y++)
      for (let x = 0; x < W; x++) {
        if (x + 1 < W) {
          const cross = side(x, y) !== side(x + 1, y);
          if (!cross || bridges.includes(y)) seg(g, x, y, x + 1, y, cross ? 'bridge' : y % arterialEvery === 0 ? 'art' : 'loc');
        }
        if (y + 1 < H && side(x, y) === side(x, y + 1)) seg(g, x, y, x, y + 1, x % arterialEvery === 0 ? 'art' : 'loc');
      }
    g.font = `${Math.max(10, scale * 0.9)}px sans-serif`;
    g.fillStyle = '#4f5d7a';
    for (const h of city.hotspots) g.fillText(h.name, sx(h.x) + 4, sy(h.y) - 4);
  }
  function seg(g, x1, y1, x2, y2, kind) {
    g.strokeStyle = kind === 'bridge' ? '#c9a227' : kind === 'art' ? '#2b3a57' : '#1a2336';
    g.lineWidth = kind === 'loc' ? Math.max(1, scale * 0.08) : Math.max(1.5, scale * 0.18);
    g.beginPath();
    g.moveTo(sx(x1), sy(y1));
    g.lineTo(sx(x2), sy(y2));
    g.stroke();
  }
  function hexPath(g, corners) {
    g.beginPath();
    corners.forEach(([x, y], i) => (i ? g.lineTo(sx(x), sy(y)) : g.moveTo(sx(x), sy(y))));
    g.closePath();
  }

  function pos(d, now) {
    const k = Math.min(1, (now - d.t0) / 950);
    return [d.fx + (d.tx - d.fx) * k, d.fy + (d.ty - d.fy) * k];
  }

  function render() {
    requestAnimationFrame(render);
    if (!city || !roadLayer) return;
    const now = performance.now();
    const g = mctx;
    g.drawImage(roadLayer, 0, 0);
    if (!$('tg-roads').checked) {
      g.fillStyle = 'rgba(13,19,32,0.85)';
      g.fillRect(0, 0, map.width, map.height);
    }
    if ($('tg-grid').checked) {
      g.strokeStyle = 'rgba(120,140,180,0.15)';
      g.lineWidth = 1;
      for (const c of city.cells) {
        hexPath(g, c.corners);
        g.stroke();
      }
    }
    if ($('tg-surge').checked) {
      for (const [cell, m] of surge) {
        const c = cellById.get(cell);
        if (!c) continue;
        hexPath(g, c.corners);
        g.fillStyle = `rgba(255,${Math.round(160 - Math.min(1, (m - 1) / 2) * 120)},40,${0.15 + Math.min(0.5, (m - 1) / 4)})`;
        g.fill();
        if (m >= 1.3) {
          const cx = c.corners.reduce((a, p) => a + p[0], 0) / 6,
            cy = c.corners.reduce((a, p) => a + p[1], 0) / 6;
          g.fillStyle = '#fff';
          g.font = `bold ${Math.max(10, scale * 0.8)}px sans-serif`;
          g.textAlign = 'center';
          g.fillText(m.toFixed(1) + '×', sx(cx), sy(cy) + 4);
          g.textAlign = 'left';
        }
      }
    }
    // trip lines + riders
    const showTrips = $('tg-trips').checked;
    for (const [id, t] of trips) {
      const d = t.d && drivers.get(t.d);
      const sel = selected === id;
      if (showTrips && d && (t.s === 2 || t.s === 4)) {
        const [x, y] = pos(d, now);
        g.setLineDash(t.s === 2 ? [4, 4] : []);
        g.strokeStyle = t.s === 2 ? 'rgba(76,201,240,0.55)' : 'rgba(199,125,255,0.45)';
        g.lineWidth = sel ? 3 : 1.2;
        g.beginPath();
        g.moveTo(sx(x), sy(y));
        g.lineTo(sx(t.s === 2 ? t.px : t.dx), sy(t.s === 2 ? t.py : t.dy));
        g.stroke();
        g.setLineDash([]);
      }
      if (t.s <= 3) {
        g.fillStyle = t.s <= 1 ? '#ff9f1c' : '#ffd29c';
        const r = Math.max(2.5, scale * 0.28);
        g.beginPath();
        g.arc(sx(t.px), sy(t.py), sel ? r * 2 : r, 0, 7);
        g.fill();
        if (t.s <= 1) {
          // pulsing ring while searching for a driver
          g.strokeStyle = 'rgba(255,159,28,0.5)';
          g.beginPath();
          g.arc(sx(t.px), sy(t.py), r + ((now / 40) % (scale * 1.2)), 0, 7);
          g.stroke();
        }
      }
    }
    // drivers, batched by colour
    const size = Math.max(2, Math.min(6, scale * 0.32));
    const byColor = [[], [], [], [], [], []];
    for (const d of drivers.values()) byColor[d.s].push(d);
    for (let s = 0; s < 6; s++) {
      g.fillStyle = DRIVER_COLORS[s];
      for (const d of byColor[s]) {
        const [x, y] = pos(d, now);
        g.fillRect(sx(x) - size / 2, sy(y) - size / 2, size, size);
      }
    }
    if (selected) {
      const t = trips.get(selected);
      const d = t && t.d && drivers.get(t.d);
      if (d) {
        const [x, y] = pos(d, now);
        g.strokeStyle = '#fff';
        g.lineWidth = 2;
        g.strokeRect(sx(x) - size * 1.5, sy(y) - size * 1.5, size * 3, size * 3);
      }
    }
  }

  map.addEventListener('click', (e) => {
    if (!city) return;
    const rect = map.getBoundingClientRect();
    const px = ((e.clientX - rect.left) / rect.width) * map.width;
    const py = ((e.clientY - rect.top) / rect.height) * map.height;
    const now = performance.now();
    let best = null;
    const consider = (tripId, x, y) => {
      const d = Math.hypot(sx(x) - px, sy(y) - py);
      if (d < scale * 1.2 && (!best || d < best.d)) best = { d, tripId };
    };
    for (const [id, t] of trips) if (t.s <= 3) consider(id, t.px, t.py);
    for (const [id, t] of trips) {
      const d = t.d && drivers.get(t.d);
      if (d) {
        const [x, y] = pos(d, now);
        consider(id, x, y);
      }
    }
    if (best) selectTrip(best.tripId);
  });

  /* ---------------------------------------------------------------- trace */
  let traceTimer = null;
  function selectTrip(id) {
    selected = id;
    $('trace-id').textContent = id;
    clearInterval(traceTimer);
    loadTrace();
    traceTimer = setInterval(loadTrace, 1000);
  }
  async function loadTrace() {
    if (!selected) return;
    const j = await api('GET', '/api/trips/' + selected);
    if (!j.trip) {
      $('trace').innerHTML = '<div class="muted">trip not found (pruned?)</div>';
      return;
    }
    const ev = j.trace || [];
    const t0 = ev.length ? ev[0].ts : j.trip.createdAt;
    const span = Math.max(1, (ev.length ? ev[ev.length - 1].ts : t0) - t0);
    const pay = j.payment ? ` · payment <b>${j.payment.state}</b> ($${j.payment.captured || j.payment.authorized || 0}, ${j.payment.attempts} PSP calls)` : '';
    const head = `<div style="margin-bottom:6px">rider <b>${esc(j.trip.riderId)}</b> · state <b>${j.trip.state}</b> v${j.trip.version} · driver <b>${esc(j.trip.driverId || '–')}</b> · $${j.trip.fare} (${j.trip.surge}×)${pay}</div>`;
    $('trace').innerHTML =
      head +
      ev
        .map((e) => {
          const off = e.ts - t0;
          const col = SVC_COLORS[e.svc] || '#ccc';
          return `<div class="ev"><div class="ts">+${fmtMs(off)}</div><div class="svc" style="color:${col}">${esc(e.svc)}</div><div><div>${esc(e.ev)}${e.ms != null ? ` <span class="muted">(${e.ms.toFixed(1)}ms)</span>` : ''}</div><div class="d">${esc(e.detail || '')}</div><div class="bar" style="background:${col};margin-left:${((off / span) * 100).toFixed(1)}%;width:${Math.max(1, ((e.ms || 0) / span) * 100).toFixed(1)}%"></div></div></div>`;
        })
        .join('');
    if (['COMPLETED', 'CANCELLED', 'NO_DRIVERS'].includes(j.trip.state)) clearInterval(traceTimer);
  }
  function renderRecent() {
    $('recent').innerHTML = recent.map((id) => `<button data-trip="${id}">${id.slice(-6)}</button>`).join('');
  }
  $('recent').addEventListener('click', (e) => {
    const id = e.target.getAttribute('data-trip');
    if (id) selectTrip(id);
  });

  /* ---------------------------------------------------------------- charts */
  class Chart {
    constructor(title, series, opts = {}) {
      this.series = series;
      this.opts = opts;
      this.data = series.map(() => []);
      const el = document.createElement('div');
      el.className = 'chart';
      if (opts.wide) el.style.gridColumn = 'span 2';
      el.innerHTML = `<div class="t"><span>${title}</span><span class="v"></span></div><canvas></canvas>`;
      $('charts').appendChild(el);
      this.canvas = el.querySelector('canvas');
      this.label = el.querySelector('.v');
    }
    push(vals) {
      vals.forEach((v, i) => {
        this.data[i].push(v == null || !isFinite(v) ? null : v);
        if (this.data[i].length > 300) this.data[i].shift();
      });
      this.label.innerHTML = this.series.map((s, i) => `<b style="color:${s.color}">${fmt(vals[i])}${this.opts.unit || ''}</b>`).join(' ');
    }
    draw() {
      const c = this.canvas,
        dpr = window.devicePixelRatio || 1;
      const w = (c.width = c.clientWidth * dpr),
        h = (c.height = c.clientHeight * dpr);
      const g = c.getContext('2d');
      let max = this.opts.max || 0;
      if (!this.opts.max) for (const d of this.data) for (const v of d) if (v != null && v > max) max = v;
      max = max <= 0 ? 1 : this.opts.max || max * 1.15;
      g.strokeStyle = '#1f283c';
      g.lineWidth = 1;
      for (let i = 1; i < 4; i++) {
        g.beginPath();
        g.moveTo(0, (h * i) / 4);
        g.lineTo(w, (h * i) / 4);
        g.stroke();
      }
      g.fillStyle = '#5c6885';
      g.font = `${10 * dpr}px sans-serif`;
      g.fillText(fmt(max) + (this.opts.unit || ''), 3, 11 * dpr);
      this.data.forEach((d, i) => {
        g.strokeStyle = this.series[i].color;
        g.lineWidth = 1.5 * dpr;
        g.beginPath();
        let started = false;
        d.forEach((v, k) => {
          if (v == null) return;
          const x = (k / 299) * w,
            y = h - (v / max) * (h - 4) - 2;
          started ? g.lineTo(x, y) : g.moveTo(x, y);
          started = true;
        });
        g.stroke();
      });
    }
  }
  const charts = {
    loc: new Chart('Location updates/s (accepted · dropped)', [{ color: '#3ddc97' }, { color: '#ff5d73' }]),
    req: new Chart('Ride requests/s · matched/s · no-driver/s', [{ color: '#ff9f1c' }, { color: '#4cc9f0' }, { color: '#ff5d73' }]),
    lat: new Chart('Match latency p50 · p99 (request → accepted)', [{ color: '#4cc9f0' }, { color: '#ff5d73' }], { unit: 'ms' }),
    rate: new Chart('Match rate · offer accept rate', [{ color: '#3ddc97' }, { color: '#ffd166' }], { unit: '%', max: 100 }),
    eta: new Chart('ETA cache hit ratio', [{ color: '#ffd166' }], { unit: '%', max: 100 }),
    pay: new Chart('Payment success · PSP p99', [{ color: '#3ddc97' }, { color: '#ff8fa3' }]),
    http: new Chart('API QPS · p99 latency(ms)', [{ color: '#8ecae6' }, { color: '#ff5d73' }]),
    lag: new Chart('Event-bus total lag (dispatch · payments · analytics)', [{ color: '#4cc9f0' }, { color: '#ff5d73' }, { color: '#adb5bd' }]),
  };
  // Per-partition lag bars
  const lagEl = document.createElement('div');
  lagEl.className = 'chart';
  lagEl.style.gridColumn = '1 / -1';
  lagEl.innerHTML = '<div class="t"><span>Consumer lag per topic / group / partition (red = owner dead, partition fenced)</span><span class="v"></span></div><canvas style="height:120px"></canvas>';
  $('charts').appendChild(lagEl);
  const lagCanvas = lagEl.querySelector('canvas');

  function drawLagBars(bus) {
    const dpr = window.devicePixelRatio || 1;
    const w = (lagCanvas.width = lagCanvas.clientWidth * dpr),
      h = (lagCanvas.height = lagCanvas.clientHeight * dpr);
    const g = lagCanvas.getContext('2d');
    const rows = [];
    for (const t of bus) for (const gr of t.groups) rows.push({ name: `${t.topic} / ${gr.group}`, parts: gr.partitions, lag: gr.lag, ms: gr.maxLagMs });
    const rowH = h / Math.max(1, rows.length);
    const labelW = 230 * dpr;
    g.font = `${10.5 * dpr}px sans-serif`;
    rows.forEach((r, i) => {
      const y = i * rowH;
      g.fillStyle = '#8a96b0';
      g.fillText(`${r.name}  lag ${r.lag}${r.ms ? ` (${fmtMs(r.ms)})` : ''}`, 4, y + rowH * 0.65);
      const n = r.parts.length;
      const bw = (w - labelW - 8) / n;
      const max = Math.max(20, ...r.parts.map((p) => p[0]));
      r.parts.forEach(([lag, , alive], k) => {
        const bh = Math.max(1, (lag / max) * (rowH - 4));
        g.fillStyle = alive ? (lag > 50 ? '#ffd166' : '#4cc9f0') : '#ff5d73';
        g.fillRect(labelW + k * bw + 1, y + rowH - 2 - bh, bw - 2, bh);
      });
    });
  }

  /* ---------------------------------------------------------------- service map */
  const svcCanvas = $('svcmap');
  const NODES = {
    gateway: [0.08, 0.5],
    location: [0.33, 0.1],
    pricing: [0.33, 0.37],
    matching: [0.33, 0.63],
    trips: [0.33, 0.9],
    geo: [0.64, 0.1],
    eta: [0.64, 0.45],
    bus: [0.64, 0.9],
    payments: [0.9, 0.9],
    psp: [0.9, 0.55],
  };
  function drawSvcMap(m) {
    const dpr = window.devicePixelRatio || 1;
    const w = (svcCanvas.width = svcCanvas.clientWidth * dpr),
      h = (svcCanvas.height = svcCanvas.clientHeight * dpr);
    const g = svcCanvas.getContext('2d');
    const P = (n) => [NODES[n][0] * w, 18 * dpr + NODES[n][1] * (h - 40 * dpr)];
    const parts = new Set((m.chaos.partitions || []).map(([a, b]) => a + '|' + b));
    const edges = { ...m.edges, 'bus->matching': m.rates.rideRequests };
    g.font = `${10 * dpr}px sans-serif`;
    for (const [k, qps] of Object.entries(edges)) {
      const [a, b] = k.split('->');
      if (!NODES[a] || !NODES[b]) continue;
      const [x1, y1] = P(a),
        [x2, y2] = P(b);
      const cut = parts.has(a + '|' + b) || parts.has(b + '|' + a);
      g.strokeStyle = cut ? '#ff5d73' : `rgba(76,201,240,${0.25 + Math.min(0.7, Math.log10(1 + qps) / 4)})`;
      g.lineWidth = (cut ? 2 : 1 + Math.min(5, Math.log10(1 + qps) * 1.3)) * dpr;
      g.setLineDash(cut ? [5 * dpr, 4 * dpr] : k === 'bus->matching' ? [2 * dpr, 3 * dpr] : []);
      g.beginPath();
      g.moveTo(x1, y1);
      g.lineTo(x2, y2);
      g.stroke();
      g.setLineDash([]);
      g.fillStyle = cut ? '#ff5d73' : '#6d7a96';
      g.fillText(cut ? '✕ partition' : fmt(qps) + '/s', (x1 + x2) / 2 + 3, (y1 + y2) / 2 - 3);
    }
    for (const n of Object.keys(NODES)) {
      const s = m.services[n] || { qps: 0, p99: 0, errRate: 0 };
      const [x, y] = P(n);
      const bw = 92 * dpr,
        bh = 34 * dpr;
      const err = s.errRate || 0;
      g.fillStyle = '#182033';
      g.strokeStyle = err > 0.05 ? '#ff5d73' : err > 0.005 ? '#ffd166' : SVC_COLORS[n] || '#888';
      g.lineWidth = 1.5 * dpr;
      g.beginPath();
      g.roundRect ? g.roundRect(x - bw / 2, y - bh / 2, bw, bh, 6 * dpr) : g.rect(x - bw / 2, y - bh / 2, bw, bh);
      g.fill();
      g.stroke();
      g.fillStyle = '#e6ebf5';
      g.font = `bold ${11 * dpr}px sans-serif`;
      g.textAlign = 'center';
      g.fillText(n, x, y - 3 * dpr);
      g.font = `${9.5 * dpr}px sans-serif`;
      g.fillStyle = err > 0.005 ? '#ff5d73' : '#8a96b0';
      g.fillText(n === 'bus' ? `lag ${totalLag(m)}` : `${fmt(s.qps)}/s · ${fmt(s.p99)}ms · ${(err * 100).toFixed(err ? 1 : 0)}%`, x, y + 10 * dpr);
      g.textAlign = 'left';
    }
  }
  const totalLag = (m) => m.bus.reduce((a, t) => a + t.groups.reduce((b, g) => b + g.lag, 0), 0);
  const groupLag = (m, name) => {
    for (const t of m.bus) for (const g of t.groups) if (g.group === name) return g.lag;
    return 0;
  };

  /* ---------------------------------------------------------------- KPIs & controls */
  function kpis(m) {
    const k = [
      ['Drivers online', m.gauges.drivers],
      ['Active trips', m.gauges.activeTrips],
      ['Requests/s', m.rates.rideRequests],
      ['Location pings/s', m.rates.locationUpdates],
      ['Match p50 / p99', `${fmtMs(m.latency.match.p50)} / ${fmtMs(m.latency.match.p99)}`],
      ['Match rate', pct(m.matchRate)],
      ['ETA cache hits', pct(m.etaHitRatio)],
      ['Payment success', pct(m.paymentSuccess)],
      ['Max surge', (m.gauges.maxSurge || 1).toFixed(2) + '×'],
      ['Outbox depth', m.gauges.outboxDepth, m.gauges.outboxDepth > 50],
      ['Double dispatch', m.counters.doubleDispatch, m.counters.doubleDispatch > 0],
      ['Double charges', m.counters.doubleCharges, m.counters.doubleCharges > 0],
      ['Takeovers', m.counters.takeovers],
      ['Server CPU · loop p99', m.process ? `${Math.round(m.process.cpuPct)}% · ${m.process.loopP99Ms}ms` : '–', m.process && m.process.loopP99Ms > 50],
      ['Batch vs greedy ETA', m.batchVsGreedy ? `−${Math.round((1 - m.batchVsGreedy.batchEtaSum / Math.max(1, m.batchVsGreedy.greedyEtaSum)) * 100)}%` : '–'],
    ];
    $('kpis').innerHTML = k.map(([l, v, bad]) => `<div class="kpi${bad ? ' alert' : ''}"><b>${typeof v === 'number' ? fmt(v) : v}</b><span>${l}</span></div>`).join('');
  }
  function syncControls(m) {
    const c = m.config,
      s = m.sim;
    $('b-greedy').classList.toggle('on', !c.batchMatching);
    $('b-batch').classList.toggle('on', !!c.batchMatching);
    $('b-cas').textContent = c.casEnabled ? 'CAS on' : 'CAS OFF ⚠';
    $('b-cas').classList.toggle('on', !c.casEnabled);
    $('b-idem').textContent = c.paymentIdempotency ? 'PSP idempotency on' : 'PSP idempotency OFF ⚠';
    $('b-idem').classList.toggle('on', !c.paymentIdempotency);
    $('c-outage').classList.toggle('on', !!m.chaos.pspOutage);
    $('c-kill').classList.toggle('on', m.chaos.deadShards.includes('shard-1'));
    $('c-kill').textContent = m.chaos.deadShards.includes('shard-1') ? 'Revive shard-1' : 'Kill matcher shard-1';
    if (document.activeElement !== $('in-win')) $('in-win').value = c.batchWindowMs;
    $('v-win').textContent = c.batchWindowMs + 'ms';
    if (s) {
      $('v-drivers').textContent = fmt(s.drivers);
      $('v-rate').textContent = fmt(s.riderRate) + '/s';
      if (document.activeElement !== $('in-drivers')) $('in-drivers').value = driversToSlider(s.drivers);
      if (document.activeElement !== $('in-rate')) $('in-rate').value = rateToSlider(s.riderRate);
      if (document.activeElement !== $('in-transport')) $('in-transport').value = s.transport;
      $('simstat').textContent = `${s.waitingRiders} waiting riders${s.concertRemainingSec ? ` · 🎤 concert ${s.concertRemainingSec}s` : ''}`;
    } else $('simstat').textContent = 'simulator off (--no-sim)';
    $('shards').innerHTML = m.shards.map((sh) => `<div class="shard${sh.alive ? '' : ' dead'}">${sh.id} ${sh.alive ? '●' : '✕'} · p[${sh.partitions.join(',')}] · lag ${sh.lag} · matched ${sh.matched}</div>`).join('');
  }
  const driversToSlider = (n) => (n <= 1 ? 0 : Math.round((Math.log10(n) / 4) * 100));
  const sliderToDrivers = (v) => (v <= 0 ? 1 : Math.round(Math.pow(10, (v / 100) * 4)));
  const rateToSlider = (r) => (r <= 0 ? 0 : Math.max(1, Math.round((Math.log10(r / 0.05) / 4) * 100)));
  const sliderToRate = (v) => (v <= 0 ? 0 : Math.round(0.05 * Math.pow(10, (v / 100) * 4) * 100) / 100);

  $('in-drivers').addEventListener('input', (e) => ($('v-drivers').textContent = fmt(sliderToDrivers(+e.target.value))));
  $('in-drivers').addEventListener('change', (e) => api('POST', '/api/sim/config', { drivers: sliderToDrivers(+e.target.value) }));
  $('in-rate').addEventListener('input', (e) => ($('v-rate').textContent = fmt(sliderToRate(+e.target.value)) + '/s'));
  $('in-rate').addEventListener('change', (e) => api('POST', '/api/sim/config', { riderRate: sliderToRate(+e.target.value) }));
  $('in-win').addEventListener('change', (e) => api('POST', '/api/sim/config', { batchWindowMs: +e.target.value }));
  $('in-transport').addEventListener('change', (e) => api('POST', '/api/sim/config', { transport: e.target.value }));
  $('b-greedy').onclick = () => api('POST', '/api/sim/config', { batchMatching: false });
  $('b-batch').onclick = () => api('POST', '/api/sim/config', { batchMatching: true });
  $('b-cas').onclick = () => last && api('POST', '/api/sim/config', { casEnabled: !last.config.casEnabled });
  $('b-idem').onclick = () => last && api('POST', '/api/sim/config', { paymentIdempotency: !last.config.paymentIdempotency });
  $('c-concert').onclick = () => api('POST', '/api/sim/concert', { durationSec: 60, multiplier: 10 });
  $('c-outage').onclick = () => last && api('POST', '/api/chaos', { pspOutage: !last.chaos.pspOutage });
  $('c-kill').onclick = () => last && api('POST', '/api/chaos', last.chaos.deadShards.includes('shard-1') ? { reviveShard: 1 } : { killShard: 1 });
  $('c-reset').onclick = () => api('POST', '/api/admin/reset');
  document.querySelectorAll('[data-preset]').forEach((b) => (b.onclick = () => api('POST', '/api/sim/preset', { name: b.dataset.preset })));
  document.querySelectorAll('[data-chaos]').forEach((b) => (b.onclick = () => api('POST', '/api/chaos', JSON.parse(b.dataset.chaos))));

  /* ---------------------------------------------------------------- stream */
  function applyFrame(f) {
    frames++;
    const now = performance.now();
    if (f.k) {
      const seen = new Set();
      for (let i = 0; i < f.d.length; i += 4) seen.add(f.d[i]);
      for (const id of drivers.keys()) if (!seen.has(id)) drivers.delete(id);
      const tseen = new Set(f.tr.map((t) => t[0]));
      for (const id of trips.keys()) if (!tseen.has(id) && id !== selected) trips.delete(id);
    }
    for (let i = 0; i < f.d.length; i += 4) {
      const id = f.d[i],
        x = f.d[i + 1] / 100,
        y = f.d[i + 2] / 100,
        s = f.d[i + 3];
      const d = drivers.get(id);
      if (!d) drivers.set(id, { fx: x, fy: y, tx: x, ty: y, t0: now, s });
      else {
        const [cx, cy] = pos(d, now);
        const jump = Math.abs(cx - x) + Math.abs(cy - y) > 6;
        d.fx = jump ? x : cx;
        d.fy = jump ? y : cy;
        d.tx = x;
        d.ty = y;
        d.t0 = now;
        d.s = s;
      }
    }
    if (f.dr) for (const id of f.dr) drivers.delete(id);
    for (const t of f.tr) {
      const [id, s, d, px, py, dx, dy, r] = t;
      if (!trips.has(id) && s <= 1) {
        recent.unshift(id);
        if (recent.length > 8) recent.pop();
        renderRecent();
      }
      trips.set(id, { s, d, px: px / 100, py: py / 100, dx: dx / 100, dy: dy / 100, r, doneAt: s >= 5 ? Date.now() : 0 });
    }
    for (const [id, t] of trips) if (t.doneAt && Date.now() - t.doneAt > 2000 && id !== selected) trips.delete(id);
    surge = f.sg || [];
    if (f.m) onMetrics(f.m);
    if (f.ev && f.ev.length) {
      const feed = $('feed');
      for (const e of f.ev) {
        const div = document.createElement('div');
        div.className = e.kind;
        div.textContent = `${new Date(e.ts).toLocaleTimeString()}  ${e.text}`;
        feed.prepend(div);
      }
      while (feed.childNodes.length > 120) feed.removeChild(feed.lastChild);
    }
  }
  let lastChart = 0;
  function onMetrics(m) {
    last = m;
    $('uptime').textContent = `up ${m.uptimeSec}s`;
    if (Date.now() - lastChart < 450) return; // charts at ~2Hz, map at 5Hz
    lastChart = Date.now();
    kpis(m);
    syncControls(m);
    charts.loc.push([m.rates.locationUpdates, m.rates.droppedChaos + m.rates.droppedStaleSeq]);
    charts.req.push([m.rates.rideRequests, m.rates.matched, m.rates.noDrivers]);
    charts.lat.push([m.latency.match.n ? m.latency.match.p50 : null, m.latency.match.n ? m.latency.match.p99 : null]);
    charts.rate.push([m.matchRate == null ? null : m.matchRate * 100, m.offerAcceptRate == null ? null : m.offerAcceptRate * 100]);
    charts.eta.push([m.etaHitRatio * 100]);
    charts.pay.push([m.paymentSuccess == null ? null : m.paymentSuccess * 100, m.latency.psp.n ? m.latency.psp.p99 : null]);
    charts.http.push([m.rates.http, m.latency.http.p99]);
    charts.lag.push([groupLag(m, 'dispatch'), groupLag(m, 'payments'), groupLag(m, 'analytics')]);
    Object.values(charts).forEach((c) => c.draw());
    drawLagBars(m.bus);
    drawSvcMap(m);
  }

  function connect() {
    const es = new EventSource(API + '/api/stream');
    es.addEventListener('hello', () => {
      $('conn').textContent = '● live';
      $('conn').className = 'pill ok';
    });
    es.addEventListener('tick', (e) => {
      try {
        applyFrame(JSON.parse(e.data));
      } catch (err) {
        console.error(err);
      }
    });
    es.onerror = () => {
      $('conn').textContent = '○ disconnected — retrying (is node server/index.js running?)';
      $('conn').className = 'pill bad';
    };
  }
  setInterval(() => {
    $('fps').textContent = `${frames} frames/s · ${fmt(drivers.size)} cars`;
    frames = 0;
  }, 1000);

  /* ---------------------------------------------------------------- utils */
  function fmt(v) {
    if (v == null || !isFinite(v)) return '–';
    const a = Math.abs(v);
    if (a >= 1e6) return (v / 1e6).toFixed(1) + 'M';
    if (a >= 1e4) return (v / 1e3).toFixed(1) + 'k';
    if (a >= 100 || Number.isInteger(v)) return Math.round(v).toString();
    if (a >= 10) return v.toFixed(1);
    return v.toFixed(2).replace(/\.?0+$/, '') || '0';
  }
  function fmtMs(ms) {
    if (ms == null || !isFinite(ms)) return '–';
    return ms >= 1000 ? (ms / 1000).toFixed(ms >= 10000 ? 0 : 1) + 's' : ms >= 10 ? Math.round(ms) + 'ms' : ms.toFixed(1) + 'ms';
  }
  const pct = (r) => (r == null ? '–' : Math.round(r * 1000) / 10 + '%');
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

  api('GET', '/api/city').then((c) => {
    if (!c || !c.W) {
      $('conn').textContent = '○ server offline — run: node server/index.js';
      $('conn').className = 'pill bad';
      return;
    }
    city = c;
    cellById = new Map(c.cells.map((x) => [x.id, x]));
    resize();
    window.addEventListener('resize', resize);
    connect();
    requestAnimationFrame(render);
  });
})();
