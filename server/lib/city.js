'use strict';
/*
 * Synthetic city: a W×H grid of intersections (~280 m apart) placed over San Francisco-ish coordinates, a
 * meandering river that splits the city into west/east halves and can only be crossed on a few bridges, arterial
 * roads every 6 blocks (faster), and time-varying downtown congestion. Plus a hexagonal cell grid (H3-like,
 * axial coordinates) used by the geo index, ETA cache and surge pricing.
 *
 * Everything is deterministic so the server, the simulator, the dashboard and the docker replicas agree.
 */

const W = 48;
const H = 40;
const SPACING = 280; // metres between intersections
const LAT0 = 37.7;
const LNG0 = -122.52;
const M_PER_DEG_LAT = 111320;
const M_PER_DEG_LNG = 111320 * Math.cos((37.755 * Math.PI) / 180);
const DLAT = SPACING / M_PER_DEG_LAT;
const DLNG = SPACING / M_PER_DEG_LNG;
const N = W * H;
const BRIDGES = [4, 14, 25, 35];
const ARTERIAL_EVERY = 6;
const SPEED_LOCAL = 8.3; // m/s ≈ 30 km/h
const SPEED_ARTERIAL = 13.9; // ≈ 50 km/h
const SPEED_BRIDGE = 16.7; // ≈ 60 km/h
const MAX_SPEED = SPEED_BRIDGE;
const DOWNTOWN = { x: 17, y: 22 };
const HEX_SIZE = 450; // metres, centre → corner (≈ H3 res 8 is 460 m)

const HOTSPOTS = [
  { name: 'Downtown', x: 17, y: 22, weight: 0.45, sigma: 4 },
  { name: 'Mission', x: 22, y: 12, weight: 0.2, sigma: 3 },
  { name: 'Stadium', x: 40, y: 10, weight: 0.1, sigma: 1.5 },
  { name: 'Airport', x: 44, y: 35, weight: 0.1, sigma: 1.2 },
  { name: 'Sunset', x: 6, y: 16, weight: 0.15, sigma: 4 },
];

const riverCol = new Int16Array(H);
for (let y = 0; y < H; y++) riverCol[y] = 29 + Math.round(2.5 * Math.sin(y / 6.5));
const side = (x, y) => (x <= riverCol[y] ? 0 : 1);

/* ---------------- coordinates ---------------- */
const nodeIndex = (x, y) => y * W + x;
const nodeX = (i) => i % W;
const nodeY = (i) => (i / W) | 0;
const nodeLat = (i) => LAT0 + nodeY(i) * DLAT;
const nodeLng = (i) => LNG0 + nodeX(i) * DLNG;
/** lat/lng → fractional grid coordinates */
const gx = (lng) => (lng - LNG0) / DLNG;
const gy = (lat) => (lat - LAT0) / DLAT;
const latOf = (y) => LAT0 + y * DLAT;
const lngOf = (x) => LNG0 + x * DLNG;
function inBounds(lat, lng) {
  const x = gx(lng),
    y = gy(lat);
  return x >= -1 && x <= W && y >= -1 && y <= H;
}
/** Snap a point to the nearest intersection (clamped to the city). */
function snap(lat, lng) {
  let x = Math.round(gx(lng)),
    y = Math.round(gy(lat));
  x = x < 0 ? 0 : x >= W ? W - 1 : x;
  y = y < 0 ? 0 : y >= H ? H - 1 : y;
  return nodeIndex(x, y);
}

/* ---------------- road graph ---------------- */
// 4-neighbour adjacency: dir 0=E 1=N 2=W 3=S. nb = -1 means no road (city edge or river).
const nb = new Int32Array(N * 4).fill(-1);
const baseSec = new Float32Array(N * 4); // free-flow seconds
const weight = new Float32Array(N * 4); // congested seconds (what routing uses)
const DX = [1, 0, -1, 0],
  DY = [0, 1, 0, -1];
for (let y = 0; y < H; y++)
  for (let x = 0; x < W; x++) {
    const i = nodeIndex(x, y);
    for (let d = 0; d < 4; d++) {
      const x2 = x + DX[d],
        y2 = y + DY[d];
      if (x2 < 0 || y2 < 0 || x2 >= W || y2 >= H) continue;
      const crosses = side(x, y) !== side(x2, y2);
      const isBridge = crosses && y === y2 && BRIDGES.includes(y);
      if (crosses && !isBridge) continue;
      const horizontal = d === 0 || d === 2;
      const arterial = horizontal ? y % ARTERIAL_EVERY === 0 : x % ARTERIAL_EVERY === 0;
      const speed = isBridge ? SPEED_BRIDGE : arterial ? SPEED_ARTERIAL : SPEED_LOCAL;
      nb[i * 4 + d] = nodeIndex(x2, y2);
      baseSec[i * 4 + d] = SPACING / speed;
    }
  }

/* Congestion: Gaussian bump around downtown whose height oscillates (rush hours every ~5 minutes of wall time). */
const congestion = new Float32Array(N);
let trafficEpoch = 0;
function updateTraffic(tMs) {
  const wave = 0.65 + 0.35 * Math.sin((2 * Math.PI * (tMs || Date.now())) / 300000);
  for (let i = 0; i < N; i++) {
    const dx = nodeX(i) - DOWNTOWN.x,
      dy = nodeY(i) - DOWNTOWN.y;
    congestion[i] = 1 + 1.6 * wave * Math.exp(-(dx * dx + dy * dy) / (2 * 7 * 7));
  }
  for (let i = 0; i < N; i++)
    for (let d = 0; d < 4; d++) {
      const j = nb[i * 4 + d];
      if (j >= 0) weight[i * 4 + d] = baseSec[i * 4 + d] * (congestion[i] + congestion[j]) * 0.5;
    }
  trafficEpoch++;
}
updateTraffic(0);

/* ---------------- A* routing ---------------- */
const g = new Float64Array(N);
const stamp = new Uint32Array(N);
const closed = new Uint32Array(N);
const prev = new Int32Array(N);
const heapIds = new Int32Array(N * 4 + 8);
const heapKeys = new Float64Array(N * 4 + 8);
let gen = 0;
let expandedTotal = 0;

/**
 * A* on the congested road graph. Heuristic = straight-line distance at the max road speed (admissible, so the
 * result equals Dijkstra's). Returns {seconds, meters, nodes, path?} or null if unreachable.
 */
function route(s, t, wantPath) {
  gen = (gen + 1) >>> 0;
  if (gen === 0) {
    stamp.fill(0);
    closed.fill(0);
    gen = 1;
  }
  const tx = nodeX(t),
    ty = nodeY(t);
  const h = (v) => (Math.hypot(nodeX(v) - tx, nodeY(v) - ty) * SPACING) / MAX_SPEED;
  let size = 0;
  const push = (id, key) => {
    let k = size++;
    while (k > 0) {
      const p = (k - 1) >> 1;
      if (heapKeys[p] <= key) break;
      heapIds[k] = heapIds[p];
      heapKeys[k] = heapKeys[p];
      k = p;
    }
    heapIds[k] = id;
    heapKeys[k] = key;
  };
  const pop = () => {
    const top = heapIds[0];
    const lastId = heapIds[--size],
      lastKey = heapKeys[size];
    let k = 0;
    for (;;) {
      let c = 2 * k + 1;
      if (c >= size) break;
      if (c + 1 < size && heapKeys[c + 1] < heapKeys[c]) c++;
      if (heapKeys[c] >= lastKey) break;
      heapIds[k] = heapIds[c];
      heapKeys[k] = heapKeys[c];
      k = c;
    }
    heapIds[k] = lastId;
    heapKeys[k] = lastKey;
    return top;
  };
  g[s] = 0;
  stamp[s] = gen;
  prev[s] = -1;
  push(s, h(s));
  let expanded = 0;
  let found = s === t;
  while (size > 0 && !found) {
    const u = pop();
    if (closed[u] === gen) continue;
    closed[u] = gen;
    expanded++;
    if (u === t) {
      found = true;
      break;
    }
    const base = u * 4;
    for (let d = 0; d < 4; d++) {
      const v = nb[base + d];
      if (v < 0 || closed[v] === gen) continue;
      const ng = g[u] + weight[base + d];
      if (stamp[v] !== gen || ng < g[v]) {
        g[v] = ng;
        stamp[v] = gen;
        prev[v] = u;
        push(v, ng + h(v));
      }
    }
  }
  expandedTotal += expanded;
  if (!found && s !== t) return null;
  let hops = 0;
  let path = null;
  if (wantPath) path = [];
  for (let v = t; v !== -1 && v !== undefined; v = v === s ? -1 : prev[v]) {
    if (path) path.push(v);
    if (v !== s) hops++;
  }
  if (path) path.reverse();
  return { seconds: s === t ? 0 : g[t], meters: hops * SPACING, expanded, path };
}

/* ---------------- hex grid (pointy-top, axial q/r) ---------------- */
const SQ3 = Math.sqrt(3);
const OFF = 2048;
const hexKey = (q, r) => (q + OFF) * 4096 + (r + OFF);
const hexQ = (k) => Math.floor(k / 4096) - OFF;
const hexR = (k) => (k % 4096) - OFF;
function metersOf(lat, lng) {
  return { mx: gx(lng) * SPACING, my: gy(lat) * SPACING };
}
function cellOfMeters(mx, my) {
  const qf = ((SQ3 / 3) * mx - (1 / 3) * my) / HEX_SIZE;
  const rf = ((2 / 3) * my) / HEX_SIZE;
  const sf = -qf - rf;
  let q = Math.round(qf),
    r = Math.round(rf);
  const s = Math.round(sf);
  const dq = Math.abs(q - qf),
    dr = Math.abs(r - rf),
    ds = Math.abs(s - sf);
  if (dq > dr && dq > ds) q = -r - s;
  else if (dr > ds) r = -q - s;
  return hexKey(q, r);
}
function cellOf(lat, lng) {
  return cellOfMeters(gx(lng) * SPACING, gy(lat) * SPACING);
}
function cellCenterMeters(k) {
  const q = hexQ(k),
    r = hexR(k);
  return { mx: HEX_SIZE * (SQ3 * q + (SQ3 / 2) * r), my: HEX_SIZE * 1.5 * r };
}
function cellCenter(k) {
  const { mx, my } = cellCenterMeters(k);
  return { lat: latOf(my / SPACING), lng: lngOf(mx / SPACING) };
}
function cellCorners(k) {
  const { mx, my } = cellCenterMeters(k);
  const out = [];
  for (let i = 0; i < 6; i++) {
    const a = (Math.PI / 180) * (60 * i - 30);
    out.push([latOf((my + HEX_SIZE * Math.sin(a)) / SPACING), lngOf((mx + HEX_SIZE * Math.cos(a)) / SPACING)]);
  }
  return out;
}
const ringCache = new Map();
/** All cells within hex distance k (k-ring / "gridDisk" in H3 terms). */
function kRing(k0, k) {
  const ck = k0 * 8 + k;
  let r = ringCache.get(ck);
  if (r) return r;
  r = [];
  const q0 = hexQ(k0),
    r0 = hexR(k0);
  for (let dq = -k; dq <= k; dq++)
    for (let dr = Math.max(-k, -dq - k); dr <= Math.min(k, -dq + k); dr++) r.push(hexKey(q0 + dq, r0 + dr));
  if (ringCache.size > 50000) ringCache.clear();
  ringCache.set(ck, r);
  return r;
}
/** Every cell that overlaps the city. */
const ALL_CELLS = (() => {
  const s = new Set();
  for (let y = -1; y <= H; y += 0.25) for (let x = -1; x <= W; x += 0.25) s.add(cellOfMeters(x * SPACING, y * SPACING));
  return [...s];
})();

/** Static description for clients (dashboard / module). */
function describe() {
  return {
    W,
    H,
    spacing: SPACING,
    lat0: LAT0,
    lng0: LNG0,
    dLat: DLAT,
    dLng: DLNG,
    riverCol: Array.from(riverCol),
    bridges: BRIDGES,
    arterialEvery: ARTERIAL_EVERY,
    hexSize: HEX_SIZE,
    hotspots: HOTSPOTS.map((h) => ({ name: h.name, x: h.x, y: h.y })),
    cells: ALL_CELLS.map((k) => ({ id: k, corners: cellCorners(k).map(([la, ln]) => [round2(gx(ln)), round2(gy(la))]) })),
  };
}
const round2 = (v) => Math.round(v * 100) / 100;

module.exports = {
  W,
  H,
  N,
  SPACING,
  LAT0,
  LNG0,
  DLAT,
  DLNG,
  BRIDGES,
  HOTSPOTS,
  HEX_SIZE,
  MAX_SPEED,
  SPEED_LOCAL,
  riverCol,
  side,
  nb,
  weight,
  congestion,
  nodeIndex,
  nodeX,
  nodeY,
  nodeLat,
  nodeLng,
  gx,
  gy,
  latOf,
  lngOf,
  inBounds,
  snap,
  route,
  updateTraffic,
  get trafficEpoch() {
    return trafficEpoch;
  },
  get expandedTotal() {
    return expandedTotal;
  },
  metersOf,
  cellOf,
  cellOfMeters,
  cellCenter,
  cellCorners,
  kRing,
  ALL_CELLS,
  describe,
};
