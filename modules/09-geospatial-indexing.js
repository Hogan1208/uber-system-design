/* Module 09 — Geospatial Indexing: Geohash, Quadtree, S2 & H3 */
(function () {
  const { c, sim } = CA;

  const CODE = {
    pyGeohash: `
BASE32 = "0123456789bcdefghjkmnpqrstuvwxyz"

def encode(lat, lng, precision=7):
    """Interleave longitude/latitude bisection bits (lng first), 5 bits per char."""
    lat_rng, lng_rng = [-90.0, 90.0], [-180.0, 180.0]
    bits, bit_count, out, even = 0, 0, [], True
    while len(out) < precision:
        rng, val = (lng_rng, lng) if even else (lat_rng, lat)
        mid = (rng[0] + rng[1]) / 2
        if val >= mid:
            bits = (bits << 1) | 1; rng[0] = mid
        else:
            bits = bits << 1;        rng[1] = mid
        even = not even
        bit_count += 1
        if bit_count == 5:
            out.append(BASE32[bits]); bits, bit_count = 0, 0
    return "".join(out)

def neighbors(lat, lng, precision):
    """Robust neighbour search: offset by one cell size and re-encode
    (no lookup tables, works across parent-cell boundaries)."""
    lng_bits = (5 * precision + 1) // 2
    lat_bits = (5 * precision) // 2
    dlat, dlng = 180.0 / 2 ** lat_bits, 360.0 / 2 ** lng_bits
    return {encode(lat + i * dlat, lng + j * dlng, precision)
            for i in (-1, 0, 1) for j in (-1, 0, 1)}   # 9 cells incl. own

print(encode(37.7749, -122.4194, 6))   # '9q8yyk' (San Francisco)`,
    goSupply: `
// Live supply index for ONE shard (a city or a group of cells).
// h3-go v4 style API (exact signatures/error returns differ slightly between versions).
type Entry struct {
	DriverID uint64
	Lat, Lng float64
	State    State  // OPEN, DISPATCHED, ON_TRIP...
	Vehicle  uint16 // product bitmask: UberX, XL, Black, WAV...
	Version  uint64 // bumps on every state change (CAS for dispatch)
	RecvTs   int64
	Cell     h3.Cell
}

type SupplyIndex struct {
	mu      sync.RWMutex
	byCell  map[h3.Cell]map[uint64]*Entry // cell -> drivers in it
	drivers map[uint64]*Entry             // driver -> entry
	res     int                           // e.g. 9 (~0.1 km2 hexes)
}

func (s *SupplyIndex) Upsert(e *Entry) {
	e.Cell = h3.LatLngToCell(h3.NewLatLng(e.Lat, e.Lng), s.res)
	s.mu.Lock()
	defer s.mu.Unlock()
	if old, ok := s.drivers[e.DriverID]; ok && old.Cell != e.Cell {
		delete(s.byCell[old.Cell], e.DriverID) // move between cells (O(1))
	}
	if s.byCell[e.Cell] == nil {
		s.byCell[e.Cell] = make(map[uint64]*Entry, 8)
	}
	s.byCell[e.Cell][e.DriverID] = e
	s.drivers[e.DriverID] = e
}

// Nearby: expand k-rings until we have enough candidates or hit maxK.
func (s *SupplyIndex) Nearby(lat, lng float64, want, maxK int, ok func(*Entry) bool) []*Entry {
	origin := h3.LatLngToCell(h3.NewLatLng(lat, lng), s.res)
	s.mu.RLock()
	defer s.mu.RUnlock()
	var out []*Entry
	for k := 0; k <= maxK; k++ {
		ring := h3.GridRing(origin, k)    // only the NEW ring: no rescans
		for _, cell := range ring {
			for _, e := range s.byCell[cell] {
				if ok(e) { // state == OPEN, vehicle matches, fresh, not excluded
					out = append(out, e)
				}
			}
		}
		if len(out) >= want && k >= 1 { // k>=1: always include neighbours (boundary!)
			break
		}
	}
	sortByHaversine(out, lat, lng) // cheap pre-rank; ETA ranking happens in dispatch
	return out
}`,
    javaQuad: `
final class QuadTree {
  static final int CAPACITY = 32, MAX_DEPTH = 18;
  final double x0, y0, x1, y1; final int depth;
  List<Point> points = new ArrayList<>();
  QuadTree[] kids; // null = leaf
  int count;       // points in this subtree (for merge decisions)

  QuadTree(double x0, double y0, double x1, double y1, int depth) {
    this.x0 = x0; this.y0 = y0; this.x1 = x1; this.y1 = y1; this.depth = depth;
  }

  void insert(Point p) {
    count++;
    if (kids != null) { child(p).insert(p); return; }
    points.add(p);
    if (points.size() > CAPACITY && depth < MAX_DEPTH) split();
  }

  private void split() {
    double mx = (x0 + x1) / 2, my = (y0 + y1) / 2;
    kids = new QuadTree[] {
      new QuadTree(x0, y0, mx, my, depth + 1), new QuadTree(mx, y0, x1, my, depth + 1),
      new QuadTree(x0, my, mx, y1, depth + 1), new QuadTree(mx, my, x1, y1, depth + 1) };
    for (Point p : points) child(p).insert(p);
    points = null;
  }

  private QuadTree child(Point p) {
    double mx = (x0 + x1) / 2, my = (y0 + y1) / 2;
    return kids[(p.x >= mx ? 1 : 0) + (p.y >= my ? 2 : 0)];
  }

  void query(double cx, double cy, double r, List<Point> out) {
    // prune: closest point of this box to the circle centre farther than r?
    double dx = Math.max(Math.max(x0 - cx, 0), cx - x1);
    double dy = Math.max(Math.max(y0 - cy, 0), cy - y1);
    if (dx * dx + dy * dy > r * r) return;
    if (kids == null) {
      for (Point p : points) if (sq(p.x - cx) + sq(p.y - cy) <= r * r) out.add(p);
      return;
    }
    for (QuadTree k : kids) k.query(cx, cy, r, out);
  }
  private static double sq(double v) { return v * v; }
}`,
    jsHex: `
// Pointy-top hexagons in axial coordinates (q, r). size = edge length in metres.
const SQRT3 = Math.sqrt(3);

function pointToHex(x, y, size) {
  const q = ((SQRT3 / 3) * x - (1 / 3) * y) / size;
  const r = ((2 / 3) * y) / size;
  return cubeRound(q, r);
}

function cubeRound(q, r) {
  let s = -q - r;
  let rq = Math.round(q), rr = Math.round(r), rs = Math.round(s);
  const dq = Math.abs(rq - q), dr = Math.abs(rr - r), ds = Math.abs(rs - s);
  if (dq > dr && dq > ds) rq = -rr - rs;   // fix the coordinate with the largest error
  else if (dr > ds) rr = -rq - rs;
  return { q: rq, r: rr };
}

function hexCenter(q, r, size) {
  return { x: size * SQRT3 * (q + r / 2), y: size * 1.5 * r };
}

// gridDisk(k): all hexes within k steps -> 3k(k+1)+1 cells (1, 7, 19, 37, 61...)
function gridDisk(q0, r0, k) {
  const out = [];
  for (let dq = -k; dq <= k; dq++) {
    const lo = Math.max(-k, -dq - k), hi = Math.min(k, -dq + k);
    for (let dr = lo; dr <= hi; dr++) out.push({ q: q0 + dq, r: r0 + dr });
  }
  return out;
}

// Smallest k guaranteeing coverage of a radius-R circle around ANY point in the origin hex:
// centres at grid distance k are >= 1.5*k*size apart, a point is <= size from its centre.
const kForRadius = (R, size) => Math.floor((R + 2 * size) / (1.5 * size));`,
    redisGeo: `
# Redis GEO = geohash (52-bit, interleaved) stored as a sorted-set score
GEOADD drivers:sf -122.4194 37.7749 drv:42           # O(log N)
GEOADD drivers:sf -122.4080 37.7840 drv:43
GEOSEARCH drivers:sf FROMLONLAT -122.4150 37.7790 BYRADIUS 2 km ASC COUNT 50 WITHDIST
# 1) "drv:42"  "0.5770"
# 2) "drv:43"  "0.8501"
ZSCORE drivers:sf drv:42                              # the raw 52-bit geohash as a double
ZREM drivers:sf drv:42                                # no per-member TTL: evict yourself!`,
    sqlNaive: `
-- Naive #1: B-tree on (lat, lng). The range on lat is used; lng is only a filter.
CREATE INDEX idx_drivers_latlng ON drivers (lat, lng);
SELECT id FROM drivers
 WHERE lat BETWEEN 37.765 AND 37.793          -- a horizontal BAND across the whole city
   AND lng BETWEEN -122.437 AND -122.401      -- filtered row by row
   AND status = 'OPEN';

-- Naive #2: PostGIS + GiST (R-tree). Correct and fast to QUERY...
CREATE INDEX idx_drivers_geog ON drivers USING GIST (geog);
SELECT id, ST_Distance(geog, ST_MakePoint(-122.419, 37.775)::geography) AS m
  FROM drivers
 WHERE ST_DWithin(geog, ST_MakePoint(-122.419, 37.775)::geography, 2000)
   AND status = 'OPEN'
 ORDER BY geog <-> ST_MakePoint(-122.419, 37.775)::geography   -- KNN via index
 LIMIT 20;
-- ...but every location UPDATE writes a new MVCC tuple + a new GiST entry + WAL.
-- Indexed column changes => no HOT updates => dead tuples => VACUUM can't keep up at 50K+/s.`,
    pyH3: `
import h3  # h3-py v4 API

cell = h3.latlng_to_cell(37.7749, -122.4194, 9)     # 15-hex-digit id, e.g. '8928308...fffff'
h3.get_resolution(cell)                               # 9
h3.cell_to_latlng(cell)                               # centre point
h3.grid_disk(cell, 1)                                 # 7 cells: self + 6 neighbours
h3.grid_ring(cell, 2)                                 # 12 cells exactly 2 steps away
h3.grid_distance(cell, h3.latlng_to_cell(37.78, -122.41, 9))
parent = h3.cell_to_parent(cell, 7)                   # ~5 km2 hex containing the centre
kids = h3.cell_to_children(parent, 9)                 # 49 cells (7^2)
h3.is_pentagon(cell)                                  # False (12 per resolution, mostly at sea)
h3.compact_cells(kids)                                # -> {parent}: multi-resolution sets`,
    esGeo: `
PUT drivers
{ "mappings": { "properties": {
    "loc":    { "type": "geo_point" },
    "status": { "type": "keyword" } } } }

GET drivers/_search
{ "query": { "bool": {
    "filter": [
      { "term": { "status": "OPEN" } },
      { "geo_distance": { "distance": "2km", "loc": { "lat": 37.7749, "lon": -122.4194 } } } ] } },
  "sort": [ { "_geo_distance": { "loc": { "lat": 37.7749, "lon": -122.4194 }, "order": "asc" } } ],
  "size": 20 }
// Great for search-y geo (restaurants, places). Bad for 250K updates/s: each update is a
// delete + reindex into a new Lucene segment, visible only after refresh (~1 s), then merged.`,
  };

  /* -------- shared geo helpers & index implementations (used by both labs) -------- */
  const WORLD_W = 10000, WORLD_H = 5000; // metres: a 10 km x 5 km city
  const LAT0 = 37.7, LNG0 = -122.52;
  const M_LAT = 111320;
  const M_LNG = 111320 * Math.cos(((LAT0 + WORLD_H / 2 / M_LAT) * Math.PI) / 180);
  const toLat = (y) => LAT0 + (WORLD_H - y) / M_LAT;
  const toLng = (x) => LNG0 + x / M_LNG;
  const fromLng = (lng) => (lng - LNG0) * M_LNG;
  const fromLat = (lat) => WORLD_H - (lat - LAT0) * M_LAT;
  const B32 = '0123456789bcdefghjkmnpqrstuvwxyz';

  /* Geohash grid: cell = (ix, iy) of the interleaved-bit lattice; key packs both. */
  class GeohashIndex {
    constructor(bits) {
      this.kind = 'geohash';
      this.bits = bits;
      this.lngBits = Math.ceil(bits / 2);
      this.latBits = Math.floor(bits / 2);
      this.dLng = 360 / Math.pow(2, this.lngBits);
      this.dLat = 180 / Math.pow(2, this.latBits);
      this.cellW = this.dLng * M_LNG;
      this.cellH = this.dLat * M_LAT;
      this.cells = new Map();
      this.pos = new Map();
      this.updates = 0; this.cellMoves = 0; this.splits = 0; this.merges = 0;
    }
    ixOf(x) { return Math.floor((toLng(x) + 180) / this.dLng); }
    iyOf(y) { return Math.floor((toLat(y) + 90) / this.dLat); }
    key(ix, iy) { return ix * 4294967296 + iy; }
    insert(id, x, y) {
      const k = this.key(this.ixOf(x), this.iyOf(y));
      let s = this.cells.get(k);
      if (!s) { s = new Set(); this.cells.set(k, s); }
      s.add(id);
      this.pos.set(id, { x, y, k });
    }
    move(id, x, y) {
      const p = this.pos.get(id);
      this.updates++;
      const k = this.key(this.ixOf(x), this.iyOf(y));
      if (k !== p.k) {
        const old = this.cells.get(p.k);
        old.delete(id);
        if (!old.size) this.cells.delete(p.k);
        let s = this.cells.get(k);
        if (!s) { s = new Set(); this.cells.set(k, s); }
        s.add(id);
        p.k = k;
        this.cellMoves++;
      }
      p.x = x; p.y = y;
    }
    rect(ix, iy) {
      const x0 = fromLng(ix * this.dLng - 180), x1 = fromLng((ix + 1) * this.dLng - 180);
      const yTop = fromLat((iy + 1) * this.dLat - 90), yBot = fromLat(iy * this.dLat - 90);
      return { x: x0, y: yTop, w: x1 - x0, h: yBot - yTop };
    }
    hash(ix, iy) {
      let bits = '';
      for (let i = 0; i < this.bits; i++) {
        const isLng = i % 2 === 0;
        const n = Math.floor(i / 2);
        const total = isLng ? this.lngBits : this.latBits;
        const v = isLng ? ix : iy;
        bits += (Math.floor(v / Math.pow(2, total - 1 - n)) % 2) ? '1' : '0';
      }
      let s = '';
      for (let i = 0; i + 5 <= bits.length; i += 5) s += B32[parseInt(bits.slice(i, i + 5), 2)];
      const rest = bits.length % 5;
      return rest ? s + '+' + bits.slice(bits.length - rest) + 'b' : s;
    }
    query(x, y, R, mode) {
      const ix0 = this.ixOf(x), iy0 = this.iyOf(y);
      const cells = [];
      if (mode === 'single') cells.push([ix0, iy0, 0]);
      else if (mode === 'ring1') {
        for (let a = -1; a <= 1; a++) for (let b = -1; b <= 1; b++) cells.push([ix0 + a, iy0 + b, a || b ? 1 : 0]);
      } else {
        const ixa = this.ixOf(x - R), ixb = this.ixOf(x + R);
        const iya = this.iyOf(y + R), iyb = this.iyOf(y - R);
        for (let i = ixa; i <= ixb; i++) for (let j = iya; j <= iyb; j++) cells.push([i, j, i === ix0 && j === iy0 ? 0 : 1]);
      }
      const found = []; let examined = 0; const R2 = R * R;
      for (const cl of cells) {
        const s = this.cells.get(this.key(cl[0], cl[1]));
        if (!s) continue;
        for (const id of s) {
          examined++;
          const p = this.pos.get(id);
          const dx = p.x - x, dy = p.y - y;
          if (dx * dx + dy * dy <= R2) found.push(id);
        }
      }
      return { found, examined, cells };
    }
    cellCount() { return this.cells.size; }
  }

  /* Dynamic point quadtree with split at capacity and merge with (optional) hysteresis. */
  class QuadIndex {
    constructor(cap, mergeFrac, maxDepth) {
      this.kind = 'quadtree';
      this.cap = cap;
      this.mergeAt = Math.max(1, Math.floor(cap * (mergeFrac == null ? 0.5 : mergeFrac)));
      this.maxDepth = maxDepth || 14;
      this.root = this.node(0, 0, WORLD_W, WORLD_H, 0, null);
      this.leafOf = new Map();
      this.pos = new Map();
      this.updates = 0; this.cellMoves = 0; this.splits = 0; this.merges = 0; this.nodes = 1;
    }
    node(x0, y0, x1, y1, d, parent) { return { x0, y0, x1, y1, d, parent, pts: [], kids: null, n: 0 }; }
    childFor(nd, x, y) {
      const mx = (nd.x0 + nd.x1) / 2, my = (nd.y0 + nd.y1) / 2;
      return nd.kids[(x >= mx ? 1 : 0) + (y >= my ? 2 : 0)];
    }
    insert(id, x, y) {
      x = Math.min(WORLD_W - 1e-6, Math.max(0, x)); y = Math.min(WORLD_H - 1e-6, Math.max(0, y));
      let p = this.pos.get(id);
      if (!p) { p = { x, y }; this.pos.set(id, p); } else { p.x = x; p.y = y; }
      let nd = this.root;
      nd.n++;
      while (nd.kids) { nd = this.childFor(nd, x, y); nd.n++; }
      nd.pts.push(id);
      this.leafOf.set(id, nd);
      if (nd.pts.length > this.cap && nd.d < this.maxDepth) this.split(nd);
    }
    split(nd) {
      const mx = (nd.x0 + nd.x1) / 2, my = (nd.y0 + nd.y1) / 2, d = nd.d + 1;
      nd.kids = [this.node(nd.x0, nd.y0, mx, my, d, nd), this.node(mx, nd.y0, nd.x1, my, d, nd),
        this.node(nd.x0, my, mx, nd.y1, d, nd), this.node(mx, my, nd.x1, nd.y1, d, nd)];
      this.nodes += 4; this.splits++;
      const pts = nd.pts; nd.pts = null;
      for (const id of pts) {
        const p = this.pos.get(id);
        const k = this.childFor(nd, p.x, p.y);
        k.pts.push(id); k.n++; this.leafOf.set(id, k);
      }
      for (const k of nd.kids) if (k.pts.length > this.cap && k.d < this.maxDepth) this.split(k);
    }
    remove(id) {
      const leaf = this.leafOf.get(id);
      const arr = leaf.pts; const i = arr.indexOf(id);
      arr[i] = arr[arr.length - 1]; arr.pop();
      for (let nd = leaf; nd; nd = nd.parent) nd.n--;
      this.leafOf.delete(id);
      let p = leaf.parent;
      while (p && p.n <= this.mergeAt && p.kids && p.kids.every((k) => !k.kids)) {
        const all = [];
        for (const k of p.kids) for (const q of k.pts) { all.push(q); this.leafOf.set(q, p); }
        p.kids = null; p.pts = all; this.nodes -= 4; this.merges++;
        p = p.parent;
      }
    }
    move(id, x, y) {
      this.updates++;
      x = Math.min(WORLD_W - 1e-6, Math.max(0, x)); y = Math.min(WORLD_H - 1e-6, Math.max(0, y));
      const leaf = this.leafOf.get(id);
      if (x >= leaf.x0 && x < leaf.x1 && y >= leaf.y0 && y < leaf.y1) {
        const p = this.pos.get(id); p.x = x; p.y = y; return;
      }
      this.cellMoves++;
      this.remove(id);
      this.insert(id, x, y);
    }
    leafAt(x, y) {
      let nd = this.root;
      while (nd.kids) nd = this.childFor(nd, x, y);
      return nd;
    }
    query(x, y, R, mode) {
      const cells = []; const found = []; let examined = 0; const R2 = R * R;
      const scan = (nd, ring) => {
        cells.push([nd, ring]);
        for (const id of nd.pts) {
          examined++;
          const p = this.pos.get(id);
          const dx = p.x - x, dy = p.y - y;
          if (dx * dx + dy * dy <= R2) found.push(id);
        }
      };
      const origin = this.leafAt(Math.min(WORLD_W - 1e-6, Math.max(0, x)), Math.min(WORLD_H - 1e-6, Math.max(0, y)));
      if (mode === 'single') { scan(origin, 0); return { found, examined, cells }; }
      let bx0, by0, bx1, by1;
      if (mode === 'ring1') { const e = 1e-3; bx0 = origin.x0 - e; by0 = origin.y0 - e; bx1 = origin.x1 + e; by1 = origin.y1 + e; }
      const walk = (nd) => {
        if (mode === 'ring1') {
          if (nd.x1 < bx0 || nd.x0 > bx1 || nd.y1 < by0 || nd.y0 > by1) return;
        } else {
          const dx = Math.max(nd.x0 - x, 0, x - nd.x1), dy = Math.max(nd.y0 - y, 0, y - nd.y1);
          if (dx * dx + dy * dy > R2) return;
        }
        if (!nd.kids) { scan(nd, nd === origin ? 0 : 1); return; }
        for (const k of nd.kids) walk(k);
      };
      walk(this.root);
      return { found, examined, cells };
    }
    leaves(out, nd) {
      nd = nd || this.root;
      if (!nd.kids) out.push(nd); else for (const k of nd.kids) this.leaves(out, k);
      return out;
    }
    cellCount() { return (this.nodes * 3 + 1) / 4 | 0; }
  }

  /* H3-like planar hex grid (pointy-top, axial coords). Not real H3: no icosahedron, no
     aperture-7 hierarchy — but the same neighbour geometry and k-ring behaviour. */
  const SQ3 = Math.sqrt(3);
  class HexIndex {
    constructor(edge, label) {
      this.kind = 'hex';
      this.edge = edge; this.label = label || '';
      this.cells = new Map(); this.pos = new Map();
      this.updates = 0; this.cellMoves = 0; this.splits = 0; this.merges = 0;
    }
    axial(x, y) {
      const q = ((SQ3 / 3) * x - y / 3) / this.edge, r = ((2 / 3) * y) / this.edge;
      const s = -q - r;
      let rq = Math.round(q), rr = Math.round(r); const rs = Math.round(s);
      const dq = Math.abs(rq - q), dr = Math.abs(rr - r), ds = Math.abs(rs - s);
      if (dq > dr && dq > ds) rq = -rr - rs; else if (dr > ds) rr = -rq - rs;
      return [rq, rr];
    }
    key(q, r) { return (q + 30000) * 100000 + (r + 30000); }
    center(q, r) { return { x: this.edge * SQ3 * (q + r / 2), y: this.edge * 1.5 * r }; }
    insert(id, x, y) {
      const a = this.axial(x, y), k = this.key(a[0], a[1]);
      let s = this.cells.get(k);
      if (!s) { s = new Set(); this.cells.set(k, s); }
      s.add(id);
      this.pos.set(id, { x, y, k });
    }
    move(id, x, y) {
      const p = this.pos.get(id);
      this.updates++;
      const a = this.axial(x, y), k = this.key(a[0], a[1]);
      if (k !== p.k) {
        const old = this.cells.get(p.k);
        old.delete(id);
        if (!old.size) this.cells.delete(p.k);
        let s = this.cells.get(k);
        if (!s) { s = new Set(); this.cells.set(k, s); }
        s.add(id); p.k = k; this.cellMoves++;
      }
      p.x = x; p.y = y;
    }
    kFor(R) { return Math.floor((R + 2 * this.edge) / (1.5 * this.edge)); }
    query(x, y, R, mode) {
      const a = this.axial(x, y);
      const k = mode === 'single' ? 0 : mode === 'ring1' ? 1 : this.kFor(R);
      const cells = []; const found = []; let examined = 0; const R2 = R * R;
      for (let dq = -k; dq <= k; dq++) {
        const lo = Math.max(-k, -dq - k), hi = Math.min(k, -dq + k);
        for (let dr = lo; dr <= hi; dr++) {
          const q = a[0] + dq, r = a[1] + dr;
          const ring = (Math.abs(dq) + Math.abs(dr) + Math.abs(dq + dr)) / 2;
          cells.push([q, r, ring]);
          const s = this.cells.get(this.key(q, r));
          if (!s) continue;
          for (const id of s) {
            examined++;
            const p = this.pos.get(id);
            const dx = p.x - x, dy = p.y - y;
            if (dx * dx + dy * dy <= R2) found.push(id);
          }
        }
      }
      return { found, examined, cells, k };
    }
    cellCount() { return this.cells.size; }
  }

  /* Brute force: the ground truth (and honestly fine below ~5K points per shard). */
  class BruteIndex {
    constructor(n) {
      this.kind = 'brute';
      this.xs = new Float64Array(n); this.ys = new Float64Array(n); this.n = 0;
      this.updates = 0; this.cellMoves = 0; this.splits = 0; this.merges = 0;
    }
    insert(id, x, y) { this.xs[id] = x; this.ys[id] = y; if (id + 1 > this.n) this.n = id + 1; }
    move(id, x, y) { this.updates++; this.xs[id] = x; this.ys[id] = y; }
    query(x, y, R) {
      const found = []; const R2 = R * R; const xs = this.xs, ys = this.ys;
      for (let i = 0; i < this.n; i++) {
        const dx = xs[i] - x, dy = ys[i] - y;
        if (dx * dx + dy * dy <= R2) found.push(i);
      }
      return { found, examined: this.n, cells: [] };
    }
    cellCount() { return 1; }
  }

  const HEX_RES = [
    { res: 7, edge: 1406, area: '5.16 km²' },
    { res: 8, edge: 531, area: '0.74 km²' },
    { res: 9, edge: 201, area: '0.105 km²' },
    { res: 10, edge: 76, area: '0.015 km²' },
  ];

  /* Synthetic city: hot clusters (downtown, airport, stadium) + uniform background. */
  function makeCity(n, seed, clusterFrac) {
    const rnd = sim.rng(seed);
    const gauss = () => { let u = 0, v = 0; while (u === 0) u = rnd(); v = rnd(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v); };
    const hubs = [
      { x: 6500, y: 1500, s: 700, w: 0.45 },  // downtown
      { x: 8800, y: 4200, s: 140, w: 0.25 },  // airport queue lot (very dense)
      { x: 2500, y: 3200, s: 450, w: 0.2 },   // stadium / nightlife
      { x: 4200, y: 900, s: 600, w: 0.1 },
    ];
    const pts = [];
    for (let i = 0; i < n; i++) {
      let x, y;
      if (rnd() < clusterFrac) {
        let r = rnd(), h = hubs[0];
        for (const hb of hubs) { if (r < hb.w) { h = hb; break; } r -= hb.w; }
        x = h.x + gauss() * h.s; y = h.y + gauss() * h.s;
      } else { x = rnd() * WORLD_W; y = rnd() * WORLD_H; }
      x = Math.min(WORLD_W - 1, Math.max(1, x)); y = Math.min(WORLD_H - 1, Math.max(1, y));
      const ang = rnd() * Math.PI * 2, sp = 4 + rnd() * 10;
      pts.push({ id: i, x, y, vx: Math.cos(ang) * sp, vy: Math.sin(ang) * sp, hub: x > 8400 && y > 3800 });
    }
    return pts;
  }

  CA.register({
    id: 'geospatial-indexing',
    section: 'core',
    order: 90,
    title: 'Geospatial Indexing: Geohash, Quadtree, S2 & H3',
    level: 'Staff',
    minutes: 75,
    labs: 2,
    tags: ['geohash', 'quadtree', 'S2', 'H3', 'k-ring', 'Redis GEO', 'PostGIS', 'sharding', 'hot cells'],
    summary: 'How to answer "which available drivers are near this rider?" 100K+ times per second while 250K+ location updates per second move every driver. Geohash, quadtrees, S2 and H3 from the bit level up — and the boundary, distortion, hotspot and sharding bugs each one hides.',
    render(root, ctx) {
      root.innerHTML = `
<style>
  .m-geospatial-indexing .gi-row { display:flex; flex-wrap:wrap; gap:10px 18px; align-items:center; margin:8px 0; }
  .m-geospatial-indexing .gi-row label { display:flex; gap:6px; align-items:center; font-size:13px; }
  .m-geospatial-indexing canvas.gi-map { height:420px; cursor:crosshair; }
  .m-geospatial-indexing canvas.gb-chart { height:230px; }
  .m-geospatial-indexing .gi-legend { display:flex; flex-wrap:wrap; gap:14px; font-size:12px; opacity:.85; margin:4px 0 8px; }
  .m-geospatial-indexing .gi-legend i { display:inline-block; width:10px; height:10px; border-radius:50%; margin-right:5px; vertical-align:-1px; }
  .m-geospatial-indexing .gi-note { font-size:13px; opacity:.9; margin:6px 0; }
  .m-geospatial-indexing .gb-out table { font-size:13px; }
  .m-geospatial-indexing .gi-mono { font-family: var(--mono, monospace); }
</style>
<div class="m-geospatial-indexing">

<h2>1. The problem, in one sentence and in numbers</h2>
<p>Every ride request starts with the same question: <b>"which <em>available</em> drivers of the right product are close enough to this rider to be worth asking the routing engine about?"</b>
It sounds like a <code>WHERE distance &lt; 2 km</code>. At Uber scale it is a write-dominated, in-memory, sharded, real-time spatial index that has to be correct at cell boundaries, fast in dense hotspots, and graceful in empty suburbs.</p>
${c.stats([
  { label: 'Location writes (1M online drivers / 4 s)', value: '250K/s', tone: 'warn' },
  { label: 'Nearby-supply reads (est., incl. app "cars on map")', value: '100K+/s' },
  { label: 'Query latency budget inside dispatch', value: '< 10 ms p99', tone: 'good' },
  { label: 'Drivers in one dense city', value: '30–80K' },
])}
<p>Assumptions (estimates, stated so you can redo the math): ~1M concurrently online drivers worldwide at peak, one location every ~4 s → <b>250K writes/s</b>. Reads come from three places: (1) dispatch candidate generation on every ride request (tens of thousands/s globally at peak, each possibly re-run during re-dispatch); (2) the rider app showing "cars near you" and the pre-request ETA ("3 min") for every rider who opens the app — far more frequent than requests; (3) surge/supply-demand computations per cell. Together it is comfortably <b>100K+ spatial reads/s</b>. That makes this one of the rare systems where <b>writes outnumber reads</b>, and that single fact eliminates most "textbook" spatial databases.</p>
${c.callout('info', 'The four properties the index must have', `
<ol>
<li><b>O(1)-ish updates</b>: a driver moving 40 m should usually be a no-op on the index structure (same cell) and at worst a remove+add between two hash buckets. No tree rebalancing, no WAL, no MVCC tuple.</li>
<li><b>Bounded, predictable reads</b>: the number of cells and drivers touched per query must be bounded regardless of whether you are at JFK (2,000 drivers in a lot) or in rural Ohio (none for 15 km).</li>
<li><b>Correct at boundaries</b>: a driver 50 m away must never be missed because they are in the adjacent cell or on the adjacent shard.</li>
<li><b>Shardable and deterministic</b>: the cell id for a point must be a pure function of (lat, lng, resolution), identical on every server, so the index can be partitioned by cell and any node can compute which shard owns a location.</li>
</ol>`)}
<p>The rest of this module walks through every common answer — SQL, geohash, quadtree, S2, H3, Redis GEO, Elasticsearch, PostGIS — and evaluates each against those four properties with real numbers. Location updates arrive from <a href="#/location-ingestion">location ingestion</a>; the candidates you return here feed <a href="#/matching-dispatch">matching &amp; dispatch</a>, which ranks them by real road ETA from <a href="#/eta-routing-maps">the routing engine</a>.</p>

<h2>2. Mock interview: "Find me nearby drivers"</h2>
${c.dialogue([
  { who: 'i', text: 'Design the component that returns available drivers near a rider. Start wherever you like.' },
  { who: 'c', text: 'Let me size it first. ~1M online drivers at peak sending a location every ~4 s is 250K writes/s. Reads: dispatch candidate generation plus "cars on the map" and pre-request ETAs — call it 100K+ reads/s. So it is write-heavy, latency-critical (it sits inside a 1–3 s dispatch budget, so I want &lt;10 ms p99), and the data is ephemeral: a location older than ~30 s is useless. That tells me: in-memory, no durability on the hot path, rebuild from the stream on restart.' },
  { who: 'i', text: 'Why not just Postgres with PostGIS? It has a spatial index.' },
  { who: 'bad', text: 'PostGIS with a GiST index — ST_DWithin is fast, and we can add read replicas for the read load.' },
  { who: 'note', text: 'The junior answer optimises the side that is NOT the bottleneck. Replicas scale reads; this workload is dominated by writes, and every write here is the worst kind for Postgres.' },
  { who: 'good', text: 'PostGIS queries are fine, but each location update is an UPDATE of an indexed column: a new MVCC tuple version, no HOT optimisation because the indexed column changed, a new GiST entry, WAL bytes, and a dead tuple for VACUUM. At 250K/s that is a write-amplification and vacuum disaster, and replicas make it worse (they replay all of it). I would keep PostGIS for things like geofences and city polygons, not for live supply.' },
  { who: 'i', text: 'OK, so what is your in-memory structure?' },
  { who: 'c', text: 'A discrete global grid. Two hash maps per shard: <code>cell → set(driverId)</code> and <code>driverId → {cell, lat, lng, state, product, version, ts}</code>. An update computes the cell id from lat/lng — a pure function, ~1 µs — and if the cell did not change (true for ~90%+ of 4-second moves at ~200 m cells) it just overwrites the record. If it changed, it is a delete from one set and an add to another. Query: compute the rider\'s cell, expand rings of neighbouring cells until I have enough candidates, filter by state/product/freshness, pre-rank by straight-line distance, and hand the top ~20–50 to ETA ranking.' },
  { who: 'i', text: 'Which grid? Geohash is simpler and Redis supports it natively.' },
  { who: 'c', text: 'Geohash would work at a single-city scale, and I would happily start there. Its weaknesses: cells are rectangles whose aspect ratio changes with latitude — a precision-6 cell is ~1.2 × 0.6 km at the equator but ~0.6 × 0.6 km in Oslo — so radius-to-precision mapping must be latitude-aware; neighbours are 8 cells at two different distances (edge and corner); and the Z-order curve jumps, so "prefix range" scans are not spatially tight. Uber built H3 — hexagons, every neighbour at the same distance, k-rings that approximate circles — partly for exactly this, and it is what I would choose for supply/demand per cell. For the pure "nearby drivers" query, any grid with proper neighbour expansion is fine; the bigger decisions are resolution and sharding.' },
  { who: 'i', text: 'Which resolution, then? Justify it.' },
  { who: 'c', text: 'Pick the cell so that a typical query touches ~7–37 cells and each cell holds ~1–20 drivers in dense areas. H3 res 9 is ~0.1 km² (edge ~200 m): a 1 km search is a k≈4–5 disk, 61–91 cells — cheap hash lookups. Res 8 (~0.74 km², edge ~530 m) is better for sparse suburbs. Many systems keep two resolutions — fine for dense cores, coarse for sparse expansion — or just expand rings adaptively. What I will not do is pick res 12 (~300 m²): a 2 km radius would be a k≈100 disk, ~30K cells per query.' },
  { who: 'i', text: 'A rider is standing 30 m from a cell edge, the nearest driver is 50 m away across that edge. Do you find them?' },
  { who: 'c', text: 'Yes, because I never query a single cell — the minimum search is the origin plus its full first ring (k=1). The classic geohash bug is "look up my prefix only"; the fix is the 9-cell (or 7-hex) neighbourhood, and for an arbitrary radius you compute the covering ring count from the cell size. In the lab below you can measure the miss rate of single-cell lookup: for ~1 km cells and a 50 m offset it is ~5–10%. That is not an edge case, that is every tenth request.' },
  { who: 'i', text: 'JFK: 2,000 drivers in one lot, all in two or three cells. Every rider in Terminal 4 queries those cells.' },
  { who: 'c', text: 'Three things. First, airport pickups usually are not nearest-driver at all — they are a FIFO queue keyed by arrival time in the staging lot, so dispatch reads the head of a queue, not a spatial scan. Second, generically, I cap examined drivers per cell and use partial selection (top-k by distance) instead of sorting thousands. Third, the hot cell lives on one shard, so that shard gets the read load of the whole terminal: I replicate hot cells read-only to more nodes, or split the shard by finer cell, and I make "cars on the map" reads come from a cached, slightly stale per-cell snapshot instead of the authoritative index.' },
  { who: 'i', text: 'How do you shard the index, and what happens at shard boundaries?' },
  { who: 'c', text: 'Shard by coarse cell — e.g. H3 res 4–6 parent → shard, with a placement map so hot cities get more shards — because the query is spatial and should mostly hit one shard. Ingestion is sharded by driver_id (connection affinity), so there is a handoff: the ingestion node computes the cell, looks up its owning shard and forwards. At boundaries, the query computes its k-ring, maps every cell to its owning shard, and scatter-gathers to the 1–3 shards involved — or each shard keeps a read-only halo replica of its neighbours\' border cells. And when a driver crosses a boundary, the old shard must delete them, otherwise you get duplicates; I make the new owner authoritative via a version number.' },
  { who: 'i', text: 'Last one: why not a quadtree? It adapts to density, so you do not need to choose a resolution.' },
  { who: 'c', text: 'True, and quadtrees are great for read-mostly data. Here the costs are: every update that crosses a node boundary is a remove + re-insert with possible split/merge, the tree shape depends on insertion history so two replicas are not structurally identical, and sharding needs a separate partition scheme anyway. Dense lots like airports cause split/merge thrash unless you add hysteresis. A fixed grid gives me O(1) updates and deterministic ids, and I get density adaptivity cheaply by choosing ring count per query.' },
])}

<h2>3. Naive approaches, and exactly why they break</h2>
<h3>3.1 lat/lng columns with a composite B-tree</h3>
${c.code(CODE.sqlNaive, { lang: 'sql', title: 'Two "obvious" SQL answers' })}
<p>A B-tree on <code>(lat, lng)</code> can use the range on <code>lat</code> but then must <b>filter</b> every row in that latitude band by <code>lng</code>. For a 1.5 km × 1.5 km box in a city 50 km wide, the latitude range selects a band 1.5 km tall that spans <em>the full width of the city</em> — ~33× more rows than the box itself, all read and discarded. Selectivity is terrible and gets worse as the city gets wider. Two separate indexes and a bitmap AND is better but still reads both bands.</p>
<h3>3.2 PostGIS / GiST (R-tree)</h3>
<p>R-trees index bounding boxes in a balanced tree; <code>ST_DWithin</code> + KNN <code>&lt;-&gt;</code> is genuinely fast for queries. The problem is updates:</p>
${c.table(['Per location UPDATE in Postgres', 'Cost', 'At 250K/s'], [
  ['New heap tuple version (MVCC)', '~100–200 bytes', '~25–50 MB/s of new tuples, half of it dead within 4 s'],
  ['HOT update possible?', 'No — the indexed geography column changed', 'Every update also writes a new index entry'],
  ['GiST insert (R-tree, may split pages)', 'O(log n) page writes', 'Index bloat; page-split contention in hot areas'],
  ['WAL record (+ full-page writes after checkpoint)', '~200 B – 8 KB', 'Hundreds of MB/s of WAL; replicas replay all of it'],
  ['Dead tuples for (auto)VACUUM', 'One per update', 'VACUUM can\'t keep up → bloat → slower everything'],
])}
<p>PostGIS is the right tool for <em>other</em> geo problems in this system: city/airport polygons, geofences for regulations, pickup zones, offline analytics. For live supply at small scale (a single city, &lt;10K drivers, &lt;2K updates/s) it honestly works — this is where many startups begin.</p>
<h3>3.3 "Just scan everything"</h3>
<p>Don\'t laugh: a city shard with 20K drivers stored as two float arrays scans in ~20–40 µs in Go or Java (that is 20K squared-distance computations, SIMD-friendly). At 5K QPS for that city that is ~15% of one core. Brute force is the <b>ground truth</b> in the labs below and a perfectly valid baseline. It breaks at ~100K+ drivers per shard or 50K+ QPS per shard — exactly the hotspot cases — which is why we index.</p>

<h2>4. Geohash: bits, precision, prefixes and the boundary problem</h2>
<p>Geohash recursively bisects the world. Bit 1: is longitude in the east half? Bit 2: is latitude in the north half? Then bisect the chosen half again, alternating lng/lat. Group every 5 bits into a base-32 character (alphabet <code>0123456789bcdefghjkmnpqrstuvwxyz</code> — no a, i, l, o). Longer string = smaller cell, and <b>a shared prefix means a shared parent cell</b>.</p>
${c.code(CODE.pyGeohash, { lang: 'python', title: 'Geohash encode + robust 9-cell neighbours' })}
${c.table(['Precision (chars)', 'Bits (lng+lat)', 'Cell size at equator (approx.)', 'Typical use'], [
  ['4', '20 (10+10)', '39.1 km × 19.5 km', 'Metro region / shard key'],
  ['5', '25 (13+12)', '4.89 km × 4.89 km', 'City district; coarse sparse search'],
  ['6', '30 (15+15)', '1.22 km × 0.61 km', 'Nearby-driver search cell (dense city)'],
  ['7', '35 (18+17)', '153 m × 153 m', 'Pickup-point clustering, block level'],
  ['8', '40 (20+20)', '38.2 m × 19.1 m', 'Building / curb'],
  ['9', '45 (23+22)', '4.77 m × 4.77 m', 'GPS-noise level; rarely useful for search'],
])}
<p>Width shrinks with <code>cos(latitude)</code>: in San Francisco (37.8°) a precision-6 cell is ~0.97 × 0.61 km (the lab uses exactly this); in Oslo (59.9°) it is ~0.61 × 0.61 km; in Tromsø (69.6°) ~0.43 × 0.61 km. Same string length, very different areas and aspect ratios.</p>
<h3>4.1 The three geohash gotchas</h3>
${c.steps([
  { title: 'Boundary problem', body: 'Two points 1 m apart across a cell edge can share no prefix at all (worst case: either side of the equator or the prime meridian, where even the first character differs — but it happens at every parent-cell edge). "Same prefix ⇒ close" is true; "close ⇒ same prefix" is false. Always search the cell + its 8 neighbours (or the covering set for radius R).' },
  { title: 'Neighbour distances are not uniform', body: 'Edge neighbours are 1 cell away, corner neighbours √2 away, and with 2:1 cells the edge neighbours themselves differ by 2×. A 9-cell block is a rectangle, not a circle: it over-fetches in corners (false positives you must distance-filter).' },
  { title: 'Z-order discontinuities', body: 'Sorting by geohash (as Redis does in a sorted set) lays cells along a Z-order curve. Contiguous ranges of the curve are spatially compact on average, but the curve jumps: cells adjacent in space can be far apart in the key order. That is why GEOSEARCH issues several range scans (one per neighbour box) instead of one.' },
])}
${c.callout('warn', 'Choosing precision from a radius is latitude-dependent', `A common bug: <code>precision = 6 if radius &lt;= 1km</code> hard-coded and tested in SF. In Oslo the cells are half as wide, so the guaranteed east-west reach of a 9-cell search drops from ~1 km (SF) to ~0.6 km (Oslo) and it silently misses drivers. Compute the covering from the actual cell width at the query latitude: <code>cellW = 360/2^lngBits × 111,320 × cos(lat)</code>, then <code>cells = ceil(R / cellW)</code> rings in x and <code>ceil(R / cellH)</code> in y.`)}

<h2>5. Quadtrees: adapt to density, pay on every update</h2>
<p>A (point-region) quadtree starts with one square covering the city. When a node holds more than <b>capacity</b> points it splits into four equal quadrants and pushes its points down. Dense downtown ends up 10–14 levels deep with tiny leaves; empty suburbs stay as one big leaf. A radius query walks the tree, pruning any node whose box does not intersect the circle, then distance-filters the points in surviving leaves.</p>
${c.code(CODE.javaQuad, { lang: 'java', title: 'Region quadtree: insert with split, circle query with box pruning' })}
${c.table(['Property', 'Quadtree', 'Fixed grid (geohash / H3)'], [
  ['Adapts to density', 'Yes — leaves stay ~capacity-sized everywhere', 'No — dense cells get crowded, sparse queries scan empty cells'],
  ['Update when point stays in its leaf', 'O(1) (check box, overwrite)', 'O(1) (same cell id)'],
  ['Update crossing a boundary', 'Remove + descend O(depth) + possible split/merge cascade', 'Two hash-set ops'],
  ['Structure depends on history', 'Yes — replicas built from different update orders differ', 'No — cell id is a pure function of (lat, lng, res)'],
  ['Concurrency', 'Tree-wide locking or complex lock coupling', 'Lock per cell / per shard; trivially striped'],
  ['Sharding', 'Needs a separate partitioning scheme', 'Shard = coarse parent cell'],
  ['k-nearest query', 'Natural (best-first search with a priority queue)', 'Ring expansion until k found, then one more ring'],
])}
${c.callout('warn', 'Split/merge thrash', `If a leaf splits at 33 points and merges back at ≤32, a cluster that hovers around that count (an airport lot where drivers constantly arrive, jitter and leave) splits and merges continuously — each cycle reallocates 4 nodes and moves all points. Fix: <b>hysteresis</b> (split at capacity, merge only below capacity/4), a minimum leaf size, or simply don\'t merge eagerly — garbage-collect empty subtrees periodically. Toggle "merge hysteresis" in Lab 1 and watch the structural-changes counter.`)}
<p><b>The practical trick most people miss:</b> you don\'t need a mutable quadtree at all. Keep driver positions in a flat array (updated in place at 250K/s, O(1)), and every 1–2 s <em>rebuild</em> an immutable spatial index (quadtree, k-d tree or sorted cell array) from a snapshot in a background thread — 100K points build in ~10–30 ms — then atomically swap the pointer. Readers never lock; staleness is bounded by the rebuild period, which is smaller than the 4 s GPS interval anyway. Double-buffered rebuilds are how many game engines and some dispatch systems sidestep update cost completely.</p>

<h2>6. Google S2: a cube, a Hilbert curve, and range scans</h2>
<p>S2 projects the sphere onto the <b>6 faces of a cube</b> (with a quadratic transform that keeps cell areas within a modest ratio), puts a quadtree on each face, and numbers the cells along a <b>Hilbert curve</b>. A cell id is 64 bits: 3 bits of face, 2 bits per level for up to 30 levels, and a trailing marker bit. Two properties make it powerful:</p>
<ul>
<li><b>Hilbert locality</b>: unlike Z-order, the Hilbert curve never jumps — consecutive ids are always spatially adjacent, so a region maps to fewer, longer id ranges. Any sorted key-value store (Bigtable, Cassandra clustering keys, a sorted array) becomes a spatial index via range scans.</li>
<li><b>Hierarchy by prefix</b>: a cell\'s descendants form a contiguous id range <code>[range_min, range_max]</code>, so "all points in this cell at any finer level" is one range scan.</li>
</ul>
${c.table(['S2 level', 'Avg cell area (approx.)', 'Typical edge', 'Use'], [
  ['10', '~81 km²', '~9 km', 'Metro sharding'],
  ['12', '~3.3 km²', '~1.8 km', 'Supply sharding unit — publicly described by Uber (2015–16) for dispatch'],
  ['13', '~0.83 km²', '~0.9 km', 'Search cell'],
  ['14', '~0.21 km²', '~450 m', 'Dense search cell'],
  ['16', '~0.013 km²', '~113 m', 'Block level'],
  ['30', '~1 cm²', '~1 cm', 'Leaf: effectively a point'],
])}
<p>The <b>RegionCoverer</b> approximates any region (a circle of radius R, a polygon) with at most <code>max_cells</code> cells between <code>min_level</code> and <code>max_level</code>. A 2 km circle might be covered by 8 cells of mixed levels; more cells = tighter fit = fewer false positives but more range scans. In Uber\'s early (circa 2015–16) dispatch architecture, as described publicly in conference talks, supply was partitioned by S2 cells and distributed over Node.js workers with <b>Ringpop</b> (SWIM gossip membership + consistent hashing + request forwarding); a query fanned out to the workers owning the cells covering the search area. S2 is also behind MongoDB\'s <code>2dsphere</code> index and many Google products.</p>
<p>Weakness for marketplace analytics: S2 cells are (distorted) squares, so neighbours are at two distances (edge and corner), and cell shapes vary across a cube face. For "smooth demand across neighbouring areas" you want something more uniform — which leads to H3.</p>

<h2>7. Uber H3: hexagons all the way down</h2>
<p>H3, open-sourced by Uber in 2018, projects the Earth onto an <b>icosahedron</b> (20 triangular faces, oriented so that its 12 vertices fall in oceans), lays a hexagonal grid on it, and builds a hierarchy with <b>aperture 7</b>: each cell has ~7 children at the next resolution. There are <b>16 resolutions (0–15)</b> and <code>2 + 120·7<sup>r</sup></code> cells at resolution r: 122 at res 0 (110 hexagons + 12 pentagons), ~4.8 billion at res 9.</p>
${c.table(['Res', 'Avg hex area (approx.)', 'Avg edge — current H3 v4 tables', 'Older docs (v3) edge figure', '# cells', 'Typical use'], [
  ['0', '4.36M km²', '~1,281 km', '~1,108 km', '122', 'Continental'],
  ['4', '1,770 km²', '~26 km', '~22.6 km', '288K', 'Region shard'],
  ['5', '253 km²', '~9.9 km', '~8.5 km', '2.0M', 'City-level shard'],
  ['6', '36 km²', '~3.7 km', '~3.2 km', '14M', 'Sparse search / forecasting'],
  ['7', '5.16 km²', '~1.41 km', '~1.22 km', '99M', 'Surge zone, demand forecast'],
  ['8', '0.737 km²', '~531 m', '~461 m', '692M', 'Supply/demand, suburb search'],
  ['9', '0.105 km²', '~201 m', '~174 m', '4.8B', 'Dense-city search, pickup clustering'],
  ['10', '0.015 km²', '~76 m', '~66 m', '34B', 'Block / curb analytics'],
  ['12', '~307 m²', '~11 m', '~9.4 m', '1.7T', 'Too fine for search (see scenario)'],
  ['15', '~0.9 m²', '~0.58 m', '~0.5 m', '570T', 'Point-like'],
])}
${c.callout('info', 'Why two edge-length columns?', `H3\'s published "average edge length" numbers changed between documentation versions (the v3-era table quotes e.g. res 7 ≈ 1.22 km, res 9 ≈ 174 m; the current v4 table, computed differently, quotes ≈ 1.41 km and ≈ 201 m). Average <b>areas</b> agree (res 7 ≈ 5.16 km², res 9 ≈ 0.105 km²). In an interview, quote an approximate value and the area — and note cell area also varies by location (roughly up to ~2× between the smallest and largest cells at a resolution).`)}
${c.code(CODE.pyH3, { lang: 'python', title: 'H3 in practice (h3-py v4 API)' })}
<h3>7.1 Why hexagons?</h3>
<ul>
<li><b>One neighbour distance.</b> All 6 neighbours share an edge and their centres are equidistant (√3 × edge). Squares have 4 edge-neighbours at distance 1 and 4 corner-neighbours at √2. For smoothing (surge: "blend this cell\'s demand with its neighbours") and for gradients, hexagons have no direction bias.</li>
<li><b>k-rings approximate circles.</b> <code>gridDisk(k)</code> has 3k(k+1)+1 cells (1, 7, 19, 37, 61, 91…) and is much rounder than a (2k+1)² square block, so fewer false positives for a radius search.</li>
<li><b>Lower quantisation error for moving objects</b>: the average distance from a point to its cell centre is minimised among regular tilings, so "the driver is in cell X" is a better approximation.</li>
<li><b>Deterministic 64-bit ids</b>: mode, resolution (4 bits), base cell (7 bits, 0–121) and fifteen 3-bit digits. Cheap to hash, shard and store in a column.</li>
</ul>
<h3>7.2 The sharp edges of H3</h3>
${c.steps([
  { title: 'Imperfect parent/child containment', body: 'Seven hexagons cannot exactly tile a bigger hexagon. Children are rotated ~19.1° relative to the parent, and the 7 children cover the parent only approximately — some child area pokes outside, some parent area belongs to a neighbour\'s children. cell_to_parent is defined via the child\'s centre. Consequence: aggregating res-9 counts up to res-7 by parent is consistent (each child has exactly one parent) but not geometrically exact; for exact areas, aggregate points directly at the coarse resolution.' },
  { title: 'Pentagons', body: '12 cells per resolution are pentagons (the icosahedron vertices) with only 5 neighbours. They are placed in oceans, so ride-hailing code rarely meets them, but generic code must not assume 6 neighbours (gridDisk may hit a pentagon; v4 returns an error/uses a safe slower path).' },
  { title: 'Area distortion', body: 'Icosahedral projection keeps distortion small but non-zero; cell area at a resolution varies by location (roughly up to ~2×). Normalise densities by actual cell area (cellArea) if you compare cities.' },
  { title: 'Not a radius', body: 'gridDisk(k) is a hexagon of hexagons, not a circle; compute k from the radius and edge length conservatively and still distance-filter results.' },
])}
<h3>7.3 Why Uber built it</h3>
<p>The marketplace reasons in areas: surge multipliers per zone, demand forecasts per zone, supply positioning ("go to this hot zone"), and analytics comparing zones across cities. Earlier approaches relied on hand-drawn geofences per city, which were laborious, inconsistent across cities and hard to analyse. A global, hierarchical, uniform-neighbour grid makes every city use the same units: compute supply and demand per res-7/8 hex, smooth with k-rings, roll up with parents. Uber\'s public H3 announcement (2018) cites exactly these uses: pricing (surge), dispatch-related optimisation and analytics/visualisation. See <a href="#/surge-pricing">surge pricing</a> for the per-hex supply/demand loop.</p>

<h2>8. Off-the-shelf: Redis GEO, Elasticsearch, PostGIS</h2>
${c.tabs([
  { label: 'Redis GEO', html: `${c.code(CODE.redisGeo, { lang: 'redis', title: 'GEOADD / GEOSEARCH' })}
<p>Redis encodes (lat, lng) into a <b>52-bit interleaved geohash</b> stored as the sorted-set score (52 bits fit exactly in a double\'s mantissa; precision ≈ 0.6 m). GEOSEARCH picks a geohash precision from the radius, computes the centre cell plus its 8 neighbours, does a ZRANGEBYSCORE per box, then distance-filters and sorts. Updates are O(log N) skip-list operations; a single Redis core handles ~100K+ simple GEOADDs/s.</p>
<p><b>Gotchas:</b> no TTL per member (you must ZREM stale drivers yourself — see ghost drivers in <a href="#/location-ingestion">location ingestion</a>); one key is one shard — a whole-city key is a hot key on one core; cluster mode cannot GEOSEARCH across keys, so you shard by geo key (e.g. <code>drivers:{cell_res5}</code>) and fan out at boundaries yourself; filtering by state/product means one key per (cell, product) or a second lookup per result.</p>` },
  { label: 'Elasticsearch', html: `${c.code(CODE.esGeo, { lang: 'json', title: 'geo_distance query' })}
<p>Lucene indexes geo_point with BKD trees — excellent for read-heavy search mixing text and geo (places, restaurants, "drivers who did trips here last month"). For live supply it is the wrong tool: every update is a delete + new document in a fresh segment, visible only after a refresh (default 1 s), with background merges rewriting data — enormous write amplification at 250K/s.</p>` },
  { label: 'PostGIS', html: `<p>Covered in §3: GiST (R-tree) or SP-GiST indexes, <code>ST_DWithin</code>, KNN <code>&lt;-&gt;</code>. Correct, rich (polygons, projections, geography type), and the right home for geofences, city boundaries, airport polygons, regulatory zones and offline analytics. Wrong home for the 250K/s hot path.</p>` },
  { label: 'Roll your own', html: `<p>What large ride-hailing systems converge on: a <b>custom in-memory service</b> with a fixed hierarchical grid (S2 or H3), sharded by coarse cell, fed from the location stream, holding only ephemeral state, and rebuilt from the stream (or from a periodic snapshot + replay) on restart. It is a few thousand lines of code — and it is the component whose p99 is on the critical path of every ride request.</p>` },
])}

<h2>9. LIVE LAB 1 — Geo-index playground</h2>
${c.lab('Geo-index playground: geohash vs quadtree vs H3-like hexes', 'A synthetic 10 km × 5 km city (mapped onto real San Francisco coordinates so geohash cells have the true SF aspect ratio). Drivers cluster downtown, at a stadium and in a dense airport lot, and move continuously; the active index is updated on every move. <b>Click the map to place the rider.</b> Every query is checked against brute force: red rings are drivers within the radius that the index MISSED.', `
<div class="gi-row">
  <label>Index <select id="gi-index"><option value="geohash">Geohash grid</option><option value="quadtree">Quadtree</option><option value="hex" selected>H3-like hex grid</option></select></label>
  <label>Search <select id="gi-mode"><option value="single">Own cell only (naive)</option><option value="ring1">Cell + neighbours (9-cell / k=1)</option><option value="cover" selected>Full covering of radius</option></select></label>
  <label>Radius <input type="range" id="gi-r" min="200" max="3000" step="50" value="1000"><span id="gi-r-v">1000 m</span></label>
</div>
<div class="gi-row">
  <label>Geohash bits <input type="range" id="gi-gh" min="20" max="36" step="1" value="30"><span id="gi-gh-v">30</span></label>
  <label>Quadtree capacity <input type="range" id="gi-cap" min="2" max="64" step="1" value="8"><span id="gi-cap-v">8</span></label>
  <label><input type="checkbox" id="gi-hyst" checked> merge hysteresis (cap/4)</label>
  <label>Hex resolution <select id="gi-res"><option value="0">res 7 (~1.41 km edge)</option><option value="1" selected>res 8 (~531 m)</option><option value="2">res 9 (~201 m)</option><option value="3">res 10 (~76 m)</option></select></label>
</div>
<div class="gi-row">
  <label>Drivers <input type="range" id="gi-n" min="200" max="6000" step="100" value="2500"><span id="gi-n-v">2500</span></label>
  <label>Clustered % <input type="range" id="gi-cl" min="0" max="100" step="5" value="65"><span id="gi-cl-v">65%</span></label>
  <label><input type="checkbox" id="gi-move" checked> drivers moving</label>
  <label>Time × <input type="range" id="gi-speed" min="1" max="30" step="1" value="6"><span id="gi-speed-v">6×</span></label>
  <label><input type="checkbox" id="gi-grid" checked> draw index</label>
  <button class="btn" id="gi-airport">✈ Flight lands: +600 drivers to airport lot</button>
  <button class="btn" id="gi-reset">Reset</button>
</div>
<canvas id="gi-map" class="gi-map"></canvas>
<div class="gi-legend"><span><i style="background:#64748b"></i>driver</span><span><i style="background:#facc15"></i>examined (in scanned cells)</span><span><i style="background:#22c55e"></i>found within radius</span><span><i style="background:transparent;border:2px solid #ef4444"></i>MISSED (truth says in radius)</span><span><i style="background:#fff"></i>rider</span></div>
${c.stats([
  { label: 'Cells / nodes scanned', value: '–', id: 'gi-s-cells' },
  { label: 'Drivers examined', value: '–', id: 'gi-s-exam' },
  { label: 'Found / truth', value: '–', id: 'gi-s-found' },
  { label: 'Missed drivers', value: '–', id: 'gi-s-miss' },
  { label: 'Wasted examinations', value: '–', id: 'gi-s-fp' },
  { label: 'Query time (avg of 40)', value: '–', id: 'gi-s-qus' },
])}
${c.stats([
  { label: 'Location updates/s', value: '–', id: 'gi-s-upd' },
  { label: 'Cell changes/s', value: '–', id: 'gi-s-moves' },
  { label: 'Splits+merges/s', value: '–', id: 'gi-s-struct' },
  { label: 'Cell size here', value: '–', id: 'gi-s-cellsz' },
  { label: 'Rider cell id', value: '–', id: 'gi-s-hash' },
  { label: 'Non-empty cells / nodes', value: '–', id: 'gi-s-ncells' },
])}
<p class="gi-note" id="gi-note"></p>
<p class="gi-note"><b>Try:</b> (1) Search = "own cell only", put the rider near a cell edge — red misses appear. (2) Geohash, bits 30 vs 31: watch the cells flip between wide (~1.6:1 in SF) and tall (~0.8:1) rectangles — an odd bit count adds one more longitude bit — and the 9-cell block becomes a lopsided rectangle. (3) Hex res 10 with radius 3000 m: thousands of cells scanned for the same answer. (4) Quadtree with capacity 4 and hysteresis off, then click "Flight lands": splits+merges/s explode around the airport lot. (5) Compare drivers examined vs found: that ratio is the false-positive cost of each cell shape.</p>
`)}

<h2>10. The live supply index that ride-hailing systems actually run</h2>
<p>Strip away the cell-math religion and the production structure is small. Per shard:</p>
${c.diagram(`  location stream (Kafka / direct RPC from ingestion, sharded by driver_id)
          │   {driver, lat, lng, ts, seq}  → compute cell(lat,lng,res) → owner shard
          ▼
  ┌───────────────────────────── supply shard (owns a set of coarse cells) ──────────────────────────┐
  │  drivers: map[driverId] → {cell, lat, lng, state, product mask, version, recvTs}   (~120 B each) │
  │  byCell : map[cell]     → set(driverId)                                    (dense: 1–50 / cell) │
  │  sweeper: every 1 s evict recvTs older than 30 s  (ghost drivers)                                │
  └──────────────────────────────────────────────────────────────────────────────────────────────────┘
          ▲ Nearby(lat,lng, want=40, maxK, filter)          │ state changes (OPEN→DISPATCHED) via CAS on version
          │                                                  ▼
     dispatch / rider-app "cars on map" / ETA preview      dispatch state store (authoritative)`, 'Per-shard live supply index')}
${c.code(CODE.goSupply, { lang: 'go', title: 'Supply index: upsert = O(1) cell move, query = ring expansion' })}
<h3>10.1 The query algorithm, precisely</h3>
${c.steps([
  { title: 'Origin cell', body: 'cell0 = cell(rider lat/lng, res). ~1 µs.' },
  { title: 'Expand rings', body: 'For k = 0, 1, 2… read gridRing(cell0, k) (only the new ring — never re-scan inner cells). Always include k=1 (boundary safety). Collect drivers passing cheap filters: state == OPEN, product ∈ request, recvTs fresh (&lt; 15–30 s), not on this rider\'s block list, not already holding an offer.' },
  { title: 'Stop condition for radius R', body: 'Stop at k_max = floor((R + 2e) / 1.5e) for edge e: every point within R of the rider lies in a cell no further than that. In the lab that formula yields 0 misses vs brute force.' },
  { title: 'Stop condition for k-nearest', body: 'Having found ≥ want candidates after ring k, you are NOT done: a driver in ring k+1 can be closer than one already found in ring k (hexes are not circles). Stop when the want-th best distance ≤ the minimum possible distance of ring k+1, i.e. 1.5·(k+1)·e − 2e. In practice: one extra ring.' },
  { title: 'Cap and pre-rank', body: 'Cap examined drivers (e.g. 2,000) to bound hotspots; use partial selection (nth_element / heap of size want) on haversine distance, O(n log want). Return ~20–50 candidates.' },
  { title: 'Rank by real ETA (outside the index)', body: 'Straight-line distance is only a pre-filter: rivers, one-ways and highways make it a poor proxy. Dispatch asks the routing engine for a one-to-many ETA from candidates to the pickup and ranks on that — see the ETA module.' },
])}
${c.code(CODE.jsHex, { lang: 'js', title: 'Hex math used by Lab 1 (pointy-top axial coordinates)' })}
<h3>10.2 Sizing the in-memory index (estimate)</h3>
${c.table(['Item', 'Per driver', '1M drivers'], [
  ['Driver record (id, lat, lng, cell, state, product mask, version, ts)', '~64–120 B (+ map overhead)', '~150–250 MB in Go/Java'],
  ['Cell set membership (hash-set entry)', '~16–48 B', '~30–50 MB'],
  ['Per-cell headers (res 9, only non-empty cells)', '—', '~200–400K cells × ~64 B ≈ 25 MB'],
  ['Total', '', '≈ 0.25–0.35 GB — fits in one box; we shard for CPU, blast radius and locality, not memory'],
])}
<p>CPU: an update is ~1–3 µs (cell computation + two map ops); 250K/s ≈ 0.5 core of pure index work, but with deserialisation, locking and network it is more like 5–10 cores. A query touching 61 cells and ~300 drivers is ~10–30 µs. The index is never the expensive part of dispatch — the routing-engine ETAs are (see <a href="#/eta-routing-maps">ETA &amp; routing</a>).</p>

<h2>11. Sharding the index, hot cells, and cross-shard queries</h2>
<h3>11.1 Two sharding keys and the handoff</h3>
<p><b>Ingestion</b> is sharded by <code>driver_id</code> (connection affinity, per-driver sequence checks — see <a href="#/location-ingestion">location ingestion</a>). <b>The index</b> must be sharded by <b>geography</b>, because a query is "everything near P" and should hit one shard. The handoff: ingestion computes <code>cell = latLngToCell(lat, lng, res)</code>, maps <code>parent(cell, shardRes) → shard</code> using a placement table (consistent hashing or an explicit map so hot cities get more shards), and forwards the update (RPC, or Kafka topic partitioned by shard).</p>
${c.table(['Option', 'How', 'Pros', 'Cons'], [
  ['Shard = city', 'Placement by city/region polygon', 'Simple; queries never cross shards except at city edges', 'NYC/São Paulo are huge; one city = one shard = hotspot'],
  ['Shard = coarse cell (H3 res 4–6, S2 L8–10)', 'parent(cell) → consistent hash ring', 'Uniform-ish; automatic placement; scales with cells', 'Boundary queries; hot cells still pin one node'],
  ['Shard = coarse cell + explicit placement map', 'Control plane assigns cell ranges, splits hot ones', 'Hot cities get dedicated/more shards; deterministic', 'Needs a control plane and rebalancing protocol'],
])}
<h3>11.2 Cross-shard boundary queries</h3>
<p>A rider 300 m from a shard boundary with a 1 km radius needs cells from 2 (sometimes 3–4) shards. Options: <b>(a) scatter-gather</b> — compute the k-ring, group cells by owning shard, query owners in parallel, merge (cost: extra RPC and the slowest shard\'s latency); <b>(b) halo replication</b> — each shard also receives (read-only) updates for cells within ~2 km of its border, so any query near the border is answered locally (cost: 5–20% more update traffic; must never <em>dispatch</em> from a halo copy without the owner\'s CAS); <b>(c) route the query to the shard owning the rider</b> and accept misses — never acceptable silently, but a degraded mode during partial outages. Option (b) is common because it keeps p99 flat.</p>
<h3>11.3 Drivers crossing shard boundaries</h3>
<p>Driver moves from shard A\'s cell to shard B\'s cell. B inserts; A must delete. If the delete is lost (A was restarting), the driver now appears in two shards — a double-dispatch risk. Guards: (1) ingestion sends an explicit <code>remove(driver, version)</code> to the old owner whenever the owner changes; (2) every record carries the ingestion <code>seq</code>, and the authoritative dispatch state store (CAS on version) arbitrates; (3) the TTL sweeper evicts the stale copy within 30 s anyway.</p>
<h3>11.4 Hot cells</h3>
<ul>
<li><b>Airports / stadiums</b>: 500–3,000 drivers in a few res-9 cells. Dispatch from a FIFO queue (staging lot) instead of spatial nearest; cap examined drivers per query; pre-sort per-cell lists by "eligible and freshest".</li>
<li><b>Read hotspots</b>: 20K riders opening the app outside a concert all ask "cars near me" for the same 3 cells. Serve app-map reads from a per-cell snapshot rebuilt every 1–2 s (cache, coarse positions, privacy-friendly), and keep the authoritative index for dispatch only.</li>
<li><b>Write hotspots</b>: one shard owning a whole downtown at New Year\'s Eve. Split the shard by finer parent cells ahead of known events; the placement map makes this a control-plane operation.</li>
</ul>

<h2>12. Comparison table</h2>
${c.table(['', 'SQL B-tree', 'PostGIS GiST', 'Redis GEO', 'Geohash grid (in-mem)', 'Quadtree', 'S2', 'H3'], [
  ['Cell shape', '—', 'R-tree boxes', 'Geohash rect', 'Rectangle (lat-dependent)', 'Adaptive squares', 'Distorted squares on cube', 'Hexagons (+12 pentagons)'],
  ['Neighbours', '—', '—', '8 (2 distances)', '8 (2 distances)', 'Variable', '8 (2 distances)', '6 (1 distance)'],
  ['Update cost', 'Row + index + WAL', 'Tuple + GiST + WAL + vacuum', 'O(log N) skip list', 'O(1)', 'O(depth) + split/merge', 'O(1) (as cell key)', 'O(1)'],
  ['Query', 'Band scan', 'Fast', 'Center + 8 boxes', 'Cells covering R', 'Pruned tree walk', 'Covering ranges', 'k-ring'],
  ['Density adaptive', '—', 'Yes', 'No', 'No', 'Yes', 'Multi-level covering', 'Multi-res (compact)'],
  ['Deterministic id / shardable', '—', 'No', 'Key = shard', 'Yes', 'No', 'Yes (Hilbert ranges)', 'Yes'],
  ['Best for', 'Toy', 'Geofences, analytics', 'MVP, single city', 'Simple dense search', 'Read-mostly, kNN', 'Range scans in KV stores', 'Marketplace analytics, surge, supply'],
])}

<h2>13. LIVE LAB 2 — Index benchmark (real ops/sec in your browser)</h2>
${c.lab('Index benchmark + boundary-bug test', 'Builds every index over the same synthetic city, then measures real throughput in this browser tab: radius queries/s (correct covering searches) and location updates/s (each moving a driver ~10–40 m). Absolute numbers depend on your machine and JS engine; the ratios are what matter. The second button measures how often a "single cell lookup" misses a driver placed a fixed distance from the rider.', `
<div class="gi-row">
  <label>Drivers <select id="gb-n"><option value="5000">5K (small city)</option><option value="20000" selected>20K (big city)</option><option value="100000">100K (megacity shard)</option><option value="300000">300K</option></select></label>
  <label>Query radius <select id="gb-r"><option value="500">500 m</option><option value="1000" selected>1 km</option><option value="2000">2 km</option></select></label>
  <label>Clustered % <input type="range" id="gb-cl" min="0" max="100" step="5" value="65"><span id="gb-cl-v">65%</span></label>
  <button class="btn btn-primary" id="gb-run">▶ Run benchmark</button>
</div>
<div class="gi-row">
  <label>Boundary test offset <input type="range" id="gb-off" min="10" max="400" step="10" value="50"><span id="gb-off-v">50 m</span></label>
  <button class="btn" id="gb-bound">Run boundary-bug test</button>
</div>
<div class="grid-2">
  <canvas id="gb-qc" class="gb-chart"></canvas>
  <canvas id="gb-uc" class="gb-chart"></canvas>
</div>
<div class="gb-out" id="gb-out"><p class="gi-note">Press "Run benchmark". It runs in small chunks so the page stays responsive (a few seconds).</p></div>
<div class="log" id="gb-log"></div>
`)}

<h2>14. What breaks: scenarios</h2>
${c.scenario({
  title: 'Driver 50 m away not found because they are across a geohash boundary',
  severity: 'high',
  context: 'MVP dispatch stores drivers in Redis keyed by geohash-6 (<code>SADD cell:9q8yyk drv:42</code>) and looks up only the rider\'s own cell, falling back to "no cars available".',
  symptoms: ['Riders standing next to idle drivers see "No cars nearby" or get matched to a car 1.2 km away.', 'Complaints cluster along straight lines on the map (the cell edges).', 'Match rate is a few % lower in dense areas than simulation predicted.'],
  rootCause: 'Proximity does not imply a shared geohash prefix. With ~1 km × 0.6 km cells and a 50 m rider–driver distance, the pair straddles an edge roughly 5–10% of the time (measure it in Lab 2). Single-cell lookup is the bug, not geohash.',
  impact: 'Lost trips and worse ETAs on every request near an edge — i.e. a constant few-percent tax on supply utilisation, invisible in averages.',
  solutions: [
    { name: 'Always search the neighbourhood', how: 'Query own cell + 8 neighbours (geohash) or gridDisk(1) (H3) at minimum; for radius R compute the covering ring count from the cell size at that latitude; distance-filter results.', code: { lang: 'python', title: 'neighbourhood lookup', code: 'cells = neighbors(lat, lng, precision)   # 9 cells\nfor c in cells: candidates |= SMEMBERS(f"cell:{c}")\ncandidates = [d for d in candidates if haversine(rider, d) <= R]' }, pros: ['Correct', 'cost is 9 hash lookups instead of 1'], cons: ['Up to 9× more drivers examined (false positives)'], when: 'Always — this is the baseline, not an optimisation' },
    { name: 'Use Redis GEOSEARCH instead of hand-rolled sets', how: 'GEOSEARCH already searches centre + 8 neighbouring boxes and distance-filters.', pros: ['Correct by construction', 'one command'], cons: ['One key per city/region → hot key', 'filtering by state needs extra keys'], when: 'Single-city MVPs' },
    { name: 'Regression test on edges', how: 'Property test: random point, random driver at distance d &lt; R in random direction, assert found. Run per city/latitude.', pros: ['Catches every future "optimisation" that reintroduces the bug'], cons: ['None'], when: 'Always' },
  ],
  takeaway: 'Never query a single cell. The neighbourhood (9 cells / k=1) is the minimum unit of a spatial query on any grid.',
})}
${c.scenario({
  title: 'Quadtree hotspot rebalancing thrash at the airport',
  severity: 'medium',
  context: 'An in-memory dynamic quadtree (capacity 32, split at &gt;32, merge when a parent\'s subtree holds ≤32) indexes drivers. 1,500 drivers wait in the airport staging lot; they arrive, inch forward and leave constantly, with GPS jitter of 5–15 m.',
  symptoms: ['The shard owning the airport shows 3–5× CPU vs others, high allocation rate and GC pauses; p99 query latency for the whole shard spikes during flight banks.', 'Profiles show split()/merge() and point re-insertion dominating.'],
  rootCause: 'Points jitter across deep, tiny leaf boundaries (leaves of ~10 m), so every update crosses a boundary (remove + reinsert), and subtree counts hover around the split/merge threshold, so nodes split and merge back repeatedly. Each cycle allocates 4 nodes and moves up to 33 points. Locking the tree for structural changes blocks readers.',
  impact: 'Latency spikes on the busiest pickup location of the city, exactly when demand peaks.',
  solutions: [
    { name: 'Hysteresis + depth floor', how: 'Split at capacity, merge only below capacity/4; enforce a minimum leaf size (e.g. 50 m) so GPS jitter can\'t cross boundaries.', pros: ['Simple', 'kills oscillation'], cons: ['Leaves can be fuller than capacity in very dense lots'], when: 'Keep the dynamic tree' },
    { name: 'Rebuild-and-swap', how: 'Positions in a flat array; rebuild an immutable tree every 1–2 s off-thread; atomically swap.', pros: ['No structural churn on the write path', 'lock-free reads'], cons: ['Index ≤ 2 s stale', 'rebuild CPU proportional to N'], when: 'Read-heavy shards, any density' },
    { name: 'Fixed grid + airport queue', how: 'Use a fixed H3/S2 grid; dispatch airport pickups from a FIFO queue of drivers in the lot polygon instead of spatial nearest.', pros: ['O(1) updates', 'fairness for drivers who waited longest'], cons: ['Two dispatch paths to maintain'], when: 'Recommended for airports regardless of index' },
  ],
  takeaway: 'Adaptive structures adapt to noise too. Put hysteresis on every split/merge decision, or move structural work off the write path.',
})}
${c.scenario({
  title: 'Radius query at high latitude (Oslo) uses the wrong cell sizes',
  severity: 'medium',
  context: 'The search picks geohash precision from a table built and tested in San Francisco: "radius ≤ 1 km → precision 6, search 9 cells". Uber-like service launches in Oslo (59.9°N) and later Tromsø (69.6°N).',
  symptoms: ['Oslo match rate and pre-request "cars nearby" counts are noticeably lower than supply data suggests; drivers 700–900 m east/west of riders are never offered trips, while north/south ones are.'],
  rootCause: 'Geohash cells are fixed in degrees, so their east-west width scales with cos(latitude): precision-6 width is ~0.97 km in SF but ~0.61 km in Oslo and ~0.43 km in Tromsø. The 9-cell block no longer covers a 1 km radius east-west. The same bug hits any code that converts degrees to metres with a constant (e.g. "0.01° ≈ 1.1 km" for longitude).',
  impact: 'Systematically biased matching (anisotropic!) and worse ETAs in high-latitude markets; a silent bug because tests ran in SF.',
  solutions: [
    { name: 'Latitude-aware covering', how: 'Compute cell width = Δlng × 111,320 × cos(lat) and cell height = Δlat × 110,574; rings needed = ceil(R / width) east-west and ceil(R / height) north-south.', pros: ['Exact coverage anywhere'], cons: ['More cells at high latitude'], when: 'Any lat/lng-rectangle grid' },
    { name: 'Use an equal-area-ish grid', how: 'H3 or S2 cells have roughly constant metric size worldwide; choose resolution by metres, not degrees.', pros: ['One table works for every city'], cons: ['Migration'], when: 'Global products' },
    { name: 'Test at extreme latitudes', how: 'Include Oslo, Reykjavik, Ushuaia (southern hemisphere), Quito (equator) and points near ±180° longitude in property tests.', pros: ['Catches sign and wrap-around bugs too'], cons: ['None'], when: 'Always' },
  ],
  takeaway: 'Degrees are not metres. Any spatial constant must be computed at the query latitude or expressed in a metric grid.',
})}
${c.scenario({
  title: 'Querying res-12 hexes explodes fan-out',
  severity: 'high',
  context: 'To "improve precision", an engineer switches the supply index from H3 res 9 to res 12 (~307 m² cells, edge ~11 m) and keeps the 2 km search radius for suburbs.',
  symptoms: ['Dispatch CPU up ~50×, p99 nearby-query latency from 0.5 ms to 40+ ms, index memory up (millions of tiny per-cell sets), GC pressure.', 'Results are identical.'],
  rootCause: 'Cells scanned grow with (R/e)²: k ≈ 2000/(1.5×11) ≈ 120 → gridDisk has 3k(k+1)+1 ≈ 44,000 cells per query, almost all empty. Finer cells also mean far more cell changes per update (a driver crosses a 11 m cell every second).',
  impact: 'An "accuracy" change with zero accuracy benefit (results are distance-filtered anyway) that can take down dispatch at peak.',
  solutions: [
    { name: 'Pick resolution by radius and density', how: 'Target ~7–100 cells per query and ~1–20 drivers per dense cell: res 8–9 for city search, res 7 for sparse.', pros: ['Bounded fan-out'], cons: ['Need per-region tuning'], when: 'Always' },
    { name: 'Multi-resolution index', how: 'Maintain res 7 and res 9 sets; sparse queries scan coarse cells, dense queries fine cells; or store compacted cell sets.', pros: ['Good in both suburbs and downtown'], cons: ['2× update work'], when: 'Wide density range' },
    { name: 'Guardrail', how: 'Reject/alert when a query plans &gt; N cells (e.g. 500); fall back to a coarser resolution.', pros: ['Prevents a config change from becoming an outage'], cons: ['None'], when: 'Always' },
  ],
  takeaway: 'Precision comes from the distance filter, not from the cell size. Cell size is a performance knob; tune it to the query radius.',
})}
${c.scenario({
  title: 'Shard-boundary query misses drivers on the neighbouring shard',
  severity: 'high',
  context: 'The supply index is sharded by H3 res-5 parent cells. Dispatch routes a request to the shard owning the rider\'s cell and asks it for drivers within 1.5 km.',
  symptoms: ['Riders near certain invisible lines (shard borders) wait longer and get farther cars; heatmap of "nearest-driver distance" shows stripes along res-5 boundaries; after a shard split, new stripes appear.'],
  rootCause: 'The k-ring around the rider includes cells owned by another shard; the local shard silently returns nothing for cells it does not own.',
  impact: 'A few % of requests (all near borders) get worse matches; in small cities the border can cut through downtown.',
  solutions: [
    { name: 'Scatter-gather by cell owner', how: 'Compute the k-ring, group cells by owner via the placement map, query owners in parallel with a tight deadline, merge, rank.', code: { lang: 'go', title: 'scatter-gather by owner', code: 'byShard := map[ShardID][]h3.Cell{}\nfor _, c := range h3.GridDisk(origin, k) {\n    s := placement.Owner(c.Parent(5))\n    byShard[s] = append(byShard[s], c)\n}\n// parallel RPC per shard, deadline 5 ms, merge + rank' }, pros: ['Always correct when shards respond'], cons: ['Extra RPCs', 'tail latency = slowest shard'], when: 'Default' },
    { name: 'Halo replication', how: 'Each shard also ingests read-only copies of drivers in cells within ~R_max of its border.', pros: ['Single-shard queries, flat p99'], cons: ['+5–20% update traffic', 'dispatch must CAS against the owner'], when: 'Latency-critical, R_max bounded' },
    { name: 'Monitor', how: 'Metric: fraction of queries whose k-ring spans &gt;1 shard and fraction that got partial results; alert on partial responses.', pros: ['Makes silent misses visible'], cons: ['None'], when: 'Always' },
  ],
  takeaway: 'A query\'s k-ring, not the rider\'s cell, defines which shards must answer. Never let a shard silently answer for cells it does not own.',
})}

<h2>15. Staff-level hard questions</h2>
${c.details('Q1. Return the k nearest available drivers (not "within R"). What is the exact stop condition for ring expansion?', `<p>Expand rings; after ring k you have candidates with true distances. A driver in ring k+1 is at least <code>1.5·(k+1)·e − 2e</code> away (centre spacing minus the two within-cell offsets, for pointy hexes of edge e). Stop when you have ≥ k candidates <em>and</em> the k-th smallest distance ≤ that bound. In practice this means "one extra ring" after the first ring that produced enough candidates. Also cap: if after k_max rings you still have &lt; k, return what you have — dispatch decides whether to widen (see thin-supply scenario in <a href="#/matching-dispatch">matching</a>).</p>`)}
${c.details('Q2. A supply shard crashes. How fast does its replacement become correct, and what do you serve meanwhile?', `<p>The data is ephemeral and self-healing: every online driver reports every ~4 s, so a fresh empty shard is ~95% populated after one interval and essentially complete after 2–3 (8–12 s). To avoid even that gap: replay the last ~30 s of the location topic from Kafka for the shard\'s cells (fast: 30 s of a city is a few million small messages), or run 2 replicas per shard fed by the same stream (active-active reads). During warm-up, mark the shard "degraded": dispatch widens radius / accepts fewer candidates rather than declaring "no cars". Never persist the index synchronously — the stream is the durable log.</p>`)}
${c.details('Q3. Why not shard ingestion and the index by the same key?', `<p>They have opposite locality needs. Ingestion wants <b>per-driver</b> affinity: one long-lived connection, per-driver sequence numbers, dedupe and spoof checks need the driver\'s previous point. The index wants <b>per-area</b> affinity so a query hits one shard. Sharding ingestion by geography would force connection migrations whenever a driver crosses a border; sharding the index by driver would make every query a broadcast. So you shard each by its natural key and pay for a handoff (compute cell → owner → forward), which is cheap: one hash lookup and one hop.</p>`)}
${c.details('Q4. How do you support filters — UberX vs XL vs Black, wheelchair-accessible, EV, pet-friendly, "driver going home" destination filters?', `<p>Cheap static attributes go into a bitmask in the record and are checked during the scan (a few ns each). For rare products (WAV is maybe 1% of supply), scanning 99% irrelevant drivers is wasteful, so maintain <b>separate per-product cell sets</b> (or a per-product index) — the rare product query then scans a sparse index and expands to larger rings cheaply. Destination filters ("only trips toward home") cannot be indexed spatially at the driver side; apply them after candidate generation (they need the rider\'s destination) and over-fetch candidates accordingly.</p>`)}
${c.details('Q5. Is the index the source of truth for "driver is available"?', `<p>No. It is a <b>hint</b>, eventually consistent with a few hundred ms of lag. The authoritative state (OPEN / DISPATCHED / ON_TRIP + version) lives in the dispatch state store, and assigning a driver is a compare-and-set on that version. The index may return a driver that was dispatched 200 ms ago; the CAS fails and dispatch takes the next candidate. Making the index strongly consistent would put a consensus write on 250K updates/s for no benefit.</p>`)}
${c.details('Q6. Geohash in Redis vs H3 in a custom service — when would you pick each in an interview?', `<p>Single region, &lt;100K drivers, small team: Redis GEO per city key (or per geohash-4 key for big cities) is fine — 9-box search built in, ~100K ops/s per core, managed. Pick a custom H3 service when (a) you need per-cell aggregates (supply/demand, surge, forecasting) on the same grid, (b) you need multi-attribute filtering and lease/CAS integration, (c) a single key/core becomes a hotspot, or (d) you are global and need metric-uniform cells across latitudes. Say both, and say what would make you migrate.</p>`)}
${c.details('Q7. 20,000 people leave a stadium and open the app at once. The supply shard owning the stadium gets 15K "cars near me" queries/s. What do you do?', `<p>Separate the <b>display</b> path from the <b>dispatch</b> path. "Cars near me" tolerates 1–2 s staleness and coarse positions: precompute per-cell snapshots (positions rounded, maybe jittered for driver privacy) every second and serve them from a cache/CDN-like tier — 15K QPS becomes 15K cache hits on a few keys, replicated. Dispatch queries stay on the authoritative shard but are fewer (one per request) and are additionally queued/batched by the matcher. Also pre-split the stadium\'s shard before scheduled events.</p>`)}
${c.details('Q8. How would you validate a new index implementation before rolling it out?', `<p>Shadow it: feed the same location stream to old and new indexes, run every production query against both, and compare result sets (set difference, rank correlation of top-k) and latency. Property tests at edges (cell boundaries, shard boundaries, ±180° longitude, poles, high latitude, pentagons for H3). Load test with production replay at 2–3× peak including a hotspot (airport + stadium). Roll out per city with automatic rollback on match-rate or pickup-ETA regression — those business metrics catch subtle misses that latency dashboards never will.</p>`)}

${c.quiz([
  { q: 'Why is a single-cell lookup a bug on any grid index?', options: ['Cells are too large', 'Points close to each other can be in different cells, so nearby drivers in neighbour cells are missed', 'Hash maps cannot store sets', 'It is too slow'], answer: 1, explain: 'Proximity does not imply sharing a cell. Always search the neighbourhood (9 cells / k=1) or the full covering of the radius.' },
  { q: 'A geohash precision-6 cell is ~1.22 × 0.61 km at the equator. Roughly how wide (east-west) is it in Oslo (≈60°N)?', options: ['1.22 km', '~0.61 km', '~2.4 km', '~0.15 km'], answer: 1, explain: 'Width scales with cos(latitude); cos(60°) = 0.5, so ~0.61 km.' },
  { q: 'Why does PostGIS struggle as the live driver index at 250K updates/s?', options: ['GiST cannot do radius queries', 'Every update creates a new MVCC tuple and index entry plus WAL (no HOT because the indexed column changes), and VACUUM falls behind', 'PostGIS has no KNN', 'Geography types are inaccurate'], answer: 1, explain: 'The query side is fine; the write amplification and vacuum pressure of updating an indexed column is the problem.' },
  { q: 'How many cells are in H3 gridDisk(k=3) (no pentagons)?', options: ['19', '37', '49', '27'], answer: 1, explain: '3k(k+1)+1 = 3·3·4+1 = 37.' },
  { q: 'Which statement about H3 parent/child cells is correct?', options: ['7 children exactly tile the parent', 'Children only approximately cover the parent (rotated ~19°); parent is defined via the child centre', 'Each child has two parents', 'Resolutions differ by a factor of 4'], answer: 1, explain: 'Aperture-7 hexagons cannot nest exactly; containment is approximate but each child has exactly one parent.' },
  { q: 'What property of the Hilbert curve makes S2 good for range scans in sorted key-value stores?', options: ['It is faster to compute than Z-order', 'Consecutive ids are always spatially adjacent (no jumps), so regions map to fewer, longer id ranges', 'It produces hexagons', 'It is equal-area'], answer: 1, explain: 'Hilbert ordering preserves locality better than Z-order (geohash); descendants of a cell are also one contiguous range.' },
  { q: 'Ingestion is sharded by driver_id and the index by geo cell. Why?', options: ['Historical accident', 'Ingestion needs per-driver state (sequence, previous point); queries need per-area locality — each tier uses its natural key and a cheap handoff', 'Kafka requires it', 'To save memory'], answer: 1, explain: 'Opposite locality needs; the handoff is one cell computation and one hop.' },
  { q: 'Switching the index from H3 res 9 to res 12 for a 2 km search mostly causes…', options: ['More accurate results', 'A ~100× explosion in cells scanned per query and more cell-change updates, with identical results', 'Fewer false positives and lower CPU', 'Pentagon errors'], answer: 1, explain: 'Cells scanned scale with (R/e)². Accuracy comes from the distance filter, not the cell size.' },
])}

${c.takeaways([
  'This is a write-dominated workload (250K updates/s vs 100K+ reads/s): choose structures with O(1) updates — a fixed grid with cell → set and driver → record maps, in memory, rebuilt from the stream.',
  'Never query a single cell: the neighbourhood (9 cells / k=1) is the minimum; for radius R compute the covering ring count from the metric cell size at that latitude, then distance-filter.',
  'Geohash: simple and Redis-native, but lat-dependent rectangles, two neighbour distances and Z-order jumps. S2: Hilbert ranges, great for KV range scans. H3: hexagons with one neighbour distance and round k-rings — ideal for surge/supply analytics; mind imperfect containment and 12 pentagons.',
  'Quadtrees adapt to density but pay on updates and thrash in hotspots; use hysteresis or rebuild-and-swap.',
  'Resolution is a performance knob: aim for ~7–100 cells per query and a handful of drivers per dense cell (H3 res 8–9 in cities).',
  'Shard ingestion by driver, index by geography; queries scatter-gather over the k-ring\'s owning shards (or use halo replicas). The index is a hint — availability is decided by CAS in the dispatch state store.',
  'Hot cells (airports, stadiums) need special paths: FIFO queues, capped scans, cached per-cell snapshots for display reads, pre-split shards for events.',
])}
</div>`;
      liveIndexLab(root, ctx);
      benchmarkLab(root, ctx);
    },
  });

  /* ===================== LAB 1: live geo-index playground ===================== */
  function liveIndexLab(root, ctx) {
    const $ = (id) => root.querySelector('#' + id);
    const canvas = $('gi-map');
    if (!canvas) return;
    const st = { drivers: [], idx: null, rider: { x: 6350, y: 1650 }, simT: 0, res: null, truth: [], qus: 0,
      rates: { upd: 0, moves: 0, struct: 0 }, prev: null, lastRate: 0, lastQT: 0, rnd: sim.rng(4242), nextId: 0 };
    const view = { s: 1, ox: 0, oy: 0 };
    const AIR = { x: 8800, y: 4200 };

    function gauss() { let u = 0; while (u === 0) u = st.rnd(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * st.rnd()); }
    function regen() {
      const n = +$('gi-n').value, cl = +$('gi-cl').value / 100;
      st.drivers = makeCity(n, 2024, cl).map((d) => ({ ...d, rx: d.x, ry: d.y, nextUpd: st.rnd() * 4 }));
      st.nextId = n;
      rebuild();
    }
    function rebuild() {
      const kind = $('gi-index').value;
      let idx;
      if (kind === 'geohash') idx = new GeohashIndex(+$('gi-gh').value);
      else if (kind === 'quadtree') idx = new QuadIndex(+$('gi-cap').value, $('gi-hyst').checked ? 0.25 : 1.0);
      else { const h = HEX_RES[+$('gi-res').value]; idx = new HexIndex(h.edge, 'res ' + h.res); }
      for (const d of st.drivers) idx.insert(d.id, d.rx, d.ry);
      idx.updates = 0; idx.cellMoves = 0; idx.splits = 0; idx.merges = 0;
      st.idx = idx; st.prev = null; st.lastQT = 0;
    }
    function airport() {
      if (st.drivers.length > 9000) return;
      for (let i = 0; i < 600; i++) {
        const x = AIR.x + gauss() * 110, y = AIR.y + gauss() * 70;
        const d = { id: st.nextId++, x, y, rx: x, ry: y, vx: 0, vy: 0, hub: true, nextUpd: st.simT + st.rnd() * 4 };
        st.drivers.push(d);
        st.idx.insert(d.id, x, y);
      }
    }

    function step(dtReal) {
      if (!$('gi-move').checked) return;
      const dt = Math.min(0.1, dtReal) * +$('gi-speed').value;
      st.simT += dt;
      for (const d of st.drivers) {
        if (d.hub) {
          // staging lot: inch forward + GPS jitter (5–15 m) — the quadtree killer
          d.x += (AIR.x - d.x) * 0.02 * dt + gauss() * 6 * Math.sqrt(dt);
          d.y += (AIR.y - d.y) * 0.02 * dt + gauss() * 6 * Math.sqrt(dt);
        } else {
          if (st.rnd() < 0.02 * dt) { const a = st.rnd() * Math.PI * 2, sp = Math.hypot(d.vx, d.vy); d.vx = Math.cos(a) * sp; d.vy = Math.sin(a) * sp; }
          d.x += d.vx * dt; d.y += d.vy * dt;
          if (d.x < 0 || d.x > WORLD_W) { d.vx = -d.vx; d.x = Math.min(WORLD_W - 1, Math.max(1, d.x)); }
          if (d.y < 0 || d.y > WORLD_H) { d.vy = -d.vy; d.y = Math.min(WORLD_H - 1, Math.max(1, d.y)); }
        }
        d.x = Math.min(WORLD_W - 1, Math.max(1, d.x)); d.y = Math.min(WORLD_H - 1, Math.max(1, d.y));
        if (st.simT >= d.nextUpd) { // phone reports every 4 s (sim time)
          d.nextUpd += 4;
          if (d.nextUpd < st.simT) d.nextUpd = st.simT + 4;
          d.rx = d.x; d.ry = d.y;
          st.idx.move(d.id, d.rx, d.ry);
        }
      }
    }

    function runQuery(now) {
      const R = +$('gi-r').value, mode = $('gi-mode').value, rx = st.rider.x, ry = st.rider.y;
      st.res = st.idx.query(rx, ry, R, mode);
      const R2 = R * R; st.truth = [];
      for (const d of st.drivers) { const dx = d.rx - rx, dy = d.ry - ry; if (dx * dx + dy * dy <= R2) st.truth.push(d.id); }
      if (now - st.lastQT > 600) { // measure the real query cost
        st.lastQT = now;
        const t0 = performance.now();
        for (let i = 0; i < 40; i++) st.idx.query(rx + (i % 5), ry, R, mode);
        st.qus = ((performance.now() - t0) / 40) * 1000;
      }
    }

    function updateStats(now) {
      const idx = st.idx;
      if (!st.prev) st.prev = { t: now, u: idx.updates, m: idx.cellMoves, s: idx.splits + idx.merges };
      if (now - st.prev.t >= 1000) {
        const secs = (now - st.prev.t) / 1000;
        st.rates = { upd: (idx.updates - st.prev.u) / secs, moves: (idx.cellMoves - st.prev.m) / secs, struct: (idx.splits + idx.merges - st.prev.s) / secs };
        st.prev = { t: now, u: idx.updates, m: idx.cellMoves, s: idx.splits + idx.merges };
      }
      const r = st.res; if (!r) return;
      const found = new Set(r.found); const miss = st.truth.filter((id) => !found.has(id)).length;
      const set = (id, v, tone) => { const el = $(id); if (!el) return; el.querySelector('.stat-value').textContent = v; el.className = 'stat' + (tone ? ' stat-' + tone : ''); };
      set('gi-s-cells', sim.fmt(r.cells.length), r.cells.length > 500 ? 'bad' : r.cells.length > 120 ? 'warn' : 'good');
      set('gi-s-exam', sim.fmt(r.examined));
      set('gi-s-found', r.found.length + ' / ' + st.truth.length);
      set('gi-s-miss', String(miss), miss ? 'bad' : 'good');
      const waste = r.examined ? (r.examined - r.found.length) / r.examined : 0;
      set('gi-s-fp', sim.pct(waste, 0), waste > 0.8 ? 'warn' : '');
      set('gi-s-qus', st.qus < 1000 ? st.qus.toFixed(1) + ' µs' : (st.qus / 1000).toFixed(2) + ' ms', st.qus > 2000 ? 'bad' : st.qus > 300 ? 'warn' : 'good');
      set('gi-s-upd', sim.fmt(st.rates.upd) + '/s');
      set('gi-s-moves', sim.fmt(st.rates.moves) + '/s' + (st.rates.upd ? ' (' + sim.pct(st.rates.moves / st.rates.upd, 0) + ')' : ''));
      set('gi-s-struct', sim.fmt(st.rates.struct) + '/s', st.rates.struct > 50 ? 'bad' : st.rates.struct > 10 ? 'warn' : '');
      let cellsz = '', hid = '', note = '';
      const mode = $('gi-mode').value, R = +$('gi-r').value;
      if (idx.kind === 'geohash') {
        cellsz = Math.round(idx.cellW) + ' × ' + Math.round(idx.cellH) + ' m';
        hid = idx.hash(idx.ixOf(st.rider.x), idx.iyOf(st.rider.y));
        note = mode === 'cover' ? 'Covering a ' + R + ' m radius needs ' + r.cells.length + ' geohash cells (bounding box of the circle — corners are wasted).' :
          mode === 'ring1' ? '9-cell search: guaranteed to cover only ' + Math.round(Math.min(idx.cellW, idx.cellH)) + ' m in every direction; anything beyond that within the radius may be missed.' :
          'Own cell only: a driver 1 m across the edge is invisible.';
        note += ' Geohash ' + idx.bits + ' bits = ' + (idx.bits / 5).toFixed(1) + ' chars. In SF the cell is ' + (idx.cellW / idx.cellH).toFixed(2) + ':1 (w:h); at the equator the same bits would be ' + (idx.cellW / idx.cellH / Math.cos((37.72 * Math.PI) / 180)).toFixed(2) + ':1.';
      } else if (idx.kind === 'quadtree') {
        const lf = idx.leafAt(st.rider.x, st.rider.y);
        cellsz = Math.round(lf.x1 - lf.x0) + ' × ' + Math.round(lf.y1 - lf.y0) + ' m (depth ' + lf.d + ')';
        hid = 'leaf @ depth ' + lf.d;
        note = 'Quadtree capacity ' + idx.cap + ', merge when subtree ≤ ' + idx.mergeAt + '. Leaves shrink where drivers are dense. ' + idx.splits + ' splits and ' + idx.merges + ' merges so far.';
      } else {
        cellsz = 'edge ' + idx.edge + ' m (' + idx.label + ')';
        const a = idx.axial(st.rider.x, st.rider.y);
        hid = 'axial (' + a[0] + ', ' + a[1] + ')';
        const k = r.k;
        note = 'gridDisk(k=' + k + ') = 3k(k+1)+1 = ' + (3 * k * (k + 1) + 1) + ' hexes. For radius ' + R + ' m the safe k is floor((R+2e)/1.5e) = ' + idx.kFor(R) + '.';
        if (mode === 'ring1') note += ' k=1 only guarantees ~' + idx.edge + ' m in the worst direction.';
      }
      set('gi-s-cellsz', cellsz);
      set('gi-s-hash', hid);
      set('gi-s-ncells', sim.fmt(idx.cellCount()));
      const nEl = $('gi-note'); if (nEl) nEl.textContent = note;
    }

    function draw() {
      const P = sim.prepCanvas(canvas);
      if (!P) return;
      const { ctx: g, w, h } = P;
      const s = Math.min(w / WORLD_W, h / WORLD_H);
      const ox = (w - WORLD_W * s) / 2, oy = (h - WORLD_H * s) / 2;
      view.s = s; view.ox = ox; view.oy = oy;
      const X = (x) => ox + x * s, Y = (y) => oy + y * s;
      g.fillStyle = '#0b1220'; g.fillRect(X(0), Y(0), WORLD_W * s, WORLD_H * s);
      // airport lot
      g.strokeStyle = '#334155'; g.setLineDash([4, 4]); g.strokeRect(X(AIR.x - 350), Y(AIR.y - 250), 700 * s, 500 * s); g.setLineDash([]);
      g.fillStyle = '#475569'; g.font = '11px sans-serif'; g.fillText('✈ airport lot', X(AIR.x - 340), Y(AIR.y - 260));
      const idx = st.idx, r = st.res, showGrid = $('gi-grid').checked;
      const ringCol = (ring) => (ring === 0 ? 'rgba(59,130,246,0.35)' : ring % 2 ? 'rgba(168,85,247,0.18)' : 'rgba(14,165,233,0.16)');
      g.save(); g.beginPath(); g.rect(X(0), Y(0), WORLD_W * s, WORLD_H * s); g.clip();
      if (idx.kind === 'geohash') {
        if (r) for (const cl of r.cells) { const rc = idx.rect(cl[0], cl[1]); g.fillStyle = ringCol(cl[2]); g.fillRect(X(rc.x), Y(rc.y), rc.w * s, rc.h * s); }
        if (showGrid && idx.cellW * s >= 3 && idx.cellH * s >= 3) {
          g.strokeStyle = 'rgba(148,163,184,0.25)'; g.lineWidth = 1; g.beginPath();
          for (let ix = idx.ixOf(0); ix <= idx.ixOf(WORLD_W) + 1; ix++) { const x = X(fromLng(ix * idx.dLng - 180)); g.moveTo(x, Y(0)); g.lineTo(x, Y(WORLD_H)); }
          for (let iy = idx.iyOf(WORLD_H); iy <= idx.iyOf(0) + 1; iy++) { const y = Y(fromLat(iy * idx.dLat - 90)); g.moveTo(X(0), y); g.lineTo(X(WORLD_W), y); }
          g.stroke();
        }
      } else if (idx.kind === 'quadtree') {
        if (r) for (const cl of r.cells) { const nd = cl[0]; g.fillStyle = ringCol(cl[1]); g.fillRect(X(nd.x0), Y(nd.y0), (nd.x1 - nd.x0) * s, (nd.y1 - nd.y0) * s); }
        if (showGrid) {
          g.strokeStyle = 'rgba(148,163,184,0.28)'; g.lineWidth = 1; g.beginPath();
          for (const nd of idx.leaves([])) g.rect(X(nd.x0), Y(nd.y0), (nd.x1 - nd.x0) * s, (nd.y1 - nd.y0) * s);
          g.stroke();
        }
      } else {
        const e = idx.edge;
        const hexPath = (q, rr) => { const c0 = idx.center(q, rr); g.moveTo(X(c0.x + e * Math.cos(Math.PI / 6)), Y(c0.y + e * Math.sin(Math.PI / 6)));
          for (let i = 1; i <= 6; i++) { const a = Math.PI / 6 + (i * Math.PI) / 3; g.lineTo(X(c0.x + e * Math.cos(a)), Y(c0.y + e * Math.sin(a))); } };
        if (r && e * s >= 1.2) for (const cl of r.cells) { g.beginPath(); hexPath(cl[0], cl[1]); g.fillStyle = ringCol(cl[2]); g.fill(); }
        if (showGrid && e * s >= 3) {
          g.strokeStyle = 'rgba(148,163,184,0.25)'; g.lineWidth = 1; g.beginPath();
          const r0 = Math.floor(-1), r1 = Math.ceil(WORLD_H / (1.5 * e)) + 1;
          for (let rr = r0; rr <= r1; rr++) {
            const q0 = Math.floor(-rr / 2) - 1, q1 = Math.ceil(WORLD_W / (SQ3 * e) - rr / 2) + 1;
            for (let q = q0; q <= q1; q++) hexPath(q, rr);
          }
          g.stroke();
        }
      }
      // radius
      const R = +$('gi-r').value;
      g.strokeStyle = '#f8fafc'; g.lineWidth = 1.5; g.setLineDash([6, 4]);
      g.beginPath(); g.arc(X(st.rider.x), Y(st.rider.y), R * s, 0, Math.PI * 2); g.stroke(); g.setLineDash([]);
      // drivers
      const examined = new Set(), found = new Set(r ? r.found : []);
      if (r) {
        if (idx.kind === 'geohash') for (const cl of r.cells) { const set = idx.cells.get(idx.key(cl[0], cl[1])); if (set) for (const id of set) examined.add(id); }
        else if (idx.kind === 'quadtree') for (const cl of r.cells) for (const id of cl[0].pts) examined.add(id);
        else for (const cl of r.cells) { const set = idx.cells.get(idx.key(cl[0], cl[1])); if (set) for (const id of set) examined.add(id); }
      }
      const truth = new Set(st.truth);
      for (const d of st.drivers) {
        const px = X(d.rx), py = Y(d.ry);
        if (found.has(d.id)) g.fillStyle = '#22c55e'; else if (examined.has(d.id)) g.fillStyle = '#facc15'; else g.fillStyle = '#64748b';
        g.fillRect(px - 1.2, py - 1.2, 2.4, 2.4);
        if (truth.has(d.id) && !found.has(d.id)) { g.strokeStyle = '#ef4444'; g.lineWidth = 1.5; g.beginPath(); g.arc(px, py, 4, 0, Math.PI * 2); g.stroke(); }
      }
      g.restore();
      g.fillStyle = '#fff'; g.beginPath(); g.arc(X(st.rider.x), Y(st.rider.y), 5, 0, Math.PI * 2); g.fill();
      g.strokeStyle = '#2563eb'; g.lineWidth = 2; g.stroke();
      g.fillStyle = '#94a3b8'; g.font = '11px sans-serif';
      g.fillText('10 km × 5 km · lat ' + toLat(st.rider.y).toFixed(5) + ', lng ' + toLng(st.rider.x).toFixed(5), X(0) + 6, Y(WORLD_H) - 6);
    }

    canvas.addEventListener('click', (ev) => {
      let px = ev.offsetX, py = ev.offsetY;
      if (px == null || (px === 0 && py === 0 && ev.clientX)) { const b = canvas.getBoundingClientRect(); px = ev.clientX - b.left; py = ev.clientY - b.top; }
      const x = (px - view.ox) / view.s, y = (py - view.oy) / view.s;
      if (!isFinite(x) || !isFinite(y)) return;
      st.rider = { x: Math.min(WORLD_W - 1, Math.max(1, x)), y: Math.min(WORLD_H - 1, Math.max(1, y)) };
      st.lastQT = 0;
    });
    const label = (id, fmt) => { const el = $(id), out = $(id + '-v'); const f = () => { if (out) out.textContent = fmt(el.value); }; el.addEventListener('input', f); f(); };
    label('gi-r', (v) => v + ' m'); label('gi-gh', (v) => v + ' (' + (v / 5).toFixed(1) + ' chars)'); label('gi-cap', (v) => v);
    label('gi-n', (v) => v); label('gi-cl', (v) => v + '%'); label('gi-speed', (v) => v + '×');
    ['gi-index', 'gi-gh', 'gi-cap', 'gi-hyst', 'gi-res'].forEach((id) => $(id).addEventListener('change', rebuild));
    $('gi-gh').addEventListener('input', rebuild); $('gi-cap').addEventListener('input', rebuild);
    $('gi-n').addEventListener('change', regen); $('gi-cl').addEventListener('change', regen);
    $('gi-mode').addEventListener('change', () => { st.lastQT = 0; });
    $('gi-r').addEventListener('input', () => { st.lastQT = 0; });
    $('gi-airport').addEventListener('click', airport);
    $('gi-reset').addEventListener('click', () => { st.rider = { x: 6350, y: 1650 }; st.simT = 0; regen(); });

    regen();
    let last = performance.now(), lastStats = 0;
    const frame = (now) => {
      if (ctx.dead) return;
      step(Math.min(0.1, (now - last) / 1000)); last = now;
      runQuery(now);
      if (now - lastStats > 250) { updateStats(now); lastStats = now; }
      draw();
    };
    ctx.raf(frame);
  }

  /* ===================== LAB 2: benchmark + boundary-bug test ===================== */
  function benchmarkLab(root, ctx) {
    const $ = (id) => root.querySelector('#' + id);
    const out = $('gb-out'), logEl = $('gb-log');
    if (!out) return;
    const L = sim.logger(logEl, { max: 60 }); const log = (t, k) => L.log(t, k);
    let busy = false;
    const lab = (id, f) => { const el = $(id), o = $(id + '-v'); const u = () => { if (o) o.textContent = f(el.value); }; el.addEventListener('input', u); u(); };
    lab('gb-cl', (v) => v + '%'); lab('gb-off', (v) => v + ' m');

    const CONFIGS = [
      { name: 'Brute', full: 'Brute force scan', mk: (n) => new BruteIndex(n), col: '#64748b' },
      { name: 'GH-30', full: 'Geohash 30 bits (~0.97×0.61 km)', mk: () => new GeohashIndex(30), col: '#f59e0b' },
      { name: 'GH-35', full: 'Geohash 35 bits (~153×153 m)', mk: () => new GeohashIndex(35), col: '#fbbf24' },
      { name: 'Quad-16', full: 'Quadtree cap 16, merge ≤4', mk: () => new QuadIndex(16, 0.25), col: '#a855f7' },
      { name: 'Hex-r8', full: 'Hex ~res 8 (edge 531 m)', mk: () => new HexIndex(531), col: '#22c55e' },
      { name: 'Hex-r9', full: 'Hex ~res 9 (edge 201 m)', mk: () => new HexIndex(201), col: '#10b981' },
    ];

    function title(canvas, text) {
      const g = canvas && canvas.getContext ? canvas.getContext('2d') : null;
      if (!g) return;
      g.fillStyle = '#e2e8f0'; g.font = '12px sans-serif'; g.fillText(text, 50, 12);
    }

    async function timed(fn, budgetMs) {
      // run fn() in chunks until budget spent; returns ops/s
      let ops = 0, spent = 0;
      while (spent < budgetMs) {
        const t0 = performance.now();
        let n = 0;
        while (performance.now() - t0 < 25) { fn(); n++; }
        spent += performance.now() - t0; ops += n;
        await sim.sleep(0);
        if (ctx.dead) return 0;
      }
      return (ops / spent) * 1000;
    }

    async function run() {
      if (busy) return; busy = true;
      const N = +$('gb-n').value, R = +$('gb-r').value, cl = +$('gb-cl').value / 100;
      log('Generating ' + sim.fmt(N) + ' drivers…', 'info');
      await sim.sleep(0);
      const pts = makeCity(N, 99, cl);
      const rnd = sim.rng(7);
      const qx = new Float64Array(512), qy = new Float64Array(512);
      for (let i = 0; i < 512; i++) { const p = pts[Math.floor(rnd() * N)]; qx[i] = Math.min(WORLD_W - 1, Math.max(1, p.x + (rnd() - 0.5) * 600)); qy[i] = Math.min(WORLD_H - 1, Math.max(1, p.y + (rnd() - 0.5) * 600)); }
      const rows = [], qps = [], ups = [];
      for (const cfg of CONFIGS) {
        if (ctx.dead) return;
        const t0 = performance.now();
        const idx = cfg.mk(N);
        for (const p of pts) idx.insert(p.id, p.x, p.y);
        const build = performance.now() - t0;
        let qi = 0, sumCells = 0, sumExam = 0, sumFound = 0, nq = 0;
        const q = await timed(() => { const k = qi++ & 511; const r = idx.query(qx[k], qy[k], R, 'cover'); if (nq < 512) { sumCells += r.cells.length || 1; sumExam += r.examined; sumFound += r.found.length; nq++; } }, 350);
        if (ctx.dead) return;
        const X = new Float64Array(N), Y = new Float64Array(N);
        for (const p of pts) { X[p.id] = p.x; Y[p.id] = p.y; }
        let ui = 0;
        const u = await timed(() => { const i = (ui = (ui * 1103515245 + 12345) >>> 0) % N; X[i] = Math.min(WORLD_W - 1, Math.max(1, X[i] + ((ui >>> 8) % 81) - 40)); Y[i] = Math.min(WORLD_H - 1, Math.max(1, Y[i] + ((ui >>> 16) % 81) - 40)); idx.move(i, X[i], Y[i]); }, 300);
        if (ctx.dead) return;
        qps.push(q); ups.push(u);
        rows.push([cfg.full, sim.fmtMs(build), sim.fmt(q), sim.fmt(u), (sumCells / nq).toFixed(0), sim.fmt(sumExam / nq), sim.fmt(sumFound / nq), sim.pct(idx.cellMoves / Math.max(1, idx.updates), 0)]);
        log(cfg.full + ': ' + sim.fmt(q) + ' queries/s, ' + sim.fmt(u) + ' updates/s, examined ' + sim.fmt(sumExam / nq) + ' per query', 'ok');
        sim.barChart($('gb-qc'), { labels: CONFIGS.slice(0, qps.length).map((c0) => c0.name), values: qps, colors: CONFIGS.map((c0) => c0.col), fmt: (v) => sim.fmt(v) });
        title($('gb-qc'), 'Radius queries / s (R = ' + R + ' m, N = ' + sim.fmt(N) + ')');
        sim.barChart($('gb-uc'), { labels: CONFIGS.slice(0, ups.length).map((c0) => c0.name), values: ups, colors: CONFIGS.map((c0) => c0.col), fmt: (v) => sim.fmt(v) });
        title($('gb-uc'), 'Location updates / s');
      }
      out.innerHTML = c.table(['Index', 'Build', 'Queries/s', 'Updates/s', 'Cells/query', 'Examined/query', 'Found/query', 'Updates changing cell'], rows) +
        '<p class="gi-note">All indexes return identical results (verified against brute force in Lab 1). Brute force examines every driver; the grid indexes examine a few hundred. Note the update column: fixed grids are O(1); the quadtree pays for descents and occasional splits/merges. At 250K updates/s per region you need updates/s per core ≫ your per-shard write rate.</p>';
      busy = false;
    }

    function boundary() {
      const off = +$('gb-off').value;
      const N = 20000;
      const pts = makeCity(N, 5, 0.65);
      const quad = new QuadIndex(16, 0.25);
      for (const p of pts) quad.insert(p.id, p.x, p.y);
      const rnd = sim.rng(31);
      const gh30 = new GeohashIndex(30), gh35 = new GeohashIndex(35), h8 = new HexIndex(531), h9 = new HexIndex(201);
      const T = 4000;
      const tally = { gh30: [0, 0], gh35: [0, 0], h8: [0, 0], h9: [0, 0], q: [0, 0] };
      const hexDist = (a, b) => (Math.abs(a[0] - b[0]) + Math.abs(a[1] - b[1]) + Math.abs(a[0] + a[1] - b[0] - b[1])) / 2;
      for (let t = 0; t < T; t++) {
        const p = pts[Math.floor(rnd() * N)];
        const rx = Math.min(WORLD_W - 500, Math.max(500, p.x)), ry = Math.min(WORLD_H - 500, Math.max(500, p.y));
        const a = rnd() * Math.PI * 2; const dx = rx + Math.cos(a) * off, dy = ry + Math.sin(a) * off;
        for (const [k, g] of [['gh30', gh30], ['gh35', gh35]]) {
          const ax = g.ixOf(rx), ay = g.iyOf(ry), bx = g.ixOf(dx), by = g.iyOf(dy);
          if (ax !== bx || ay !== by) tally[k][0]++;
          if (Math.abs(ax - bx) > 1 || Math.abs(ay - by) > 1) tally[k][1]++;
        }
        for (const [k, hx] of [['h8', h8], ['h9', h9]]) {
          const d = hexDist(hx.axial(rx, ry), hx.axial(dx, dy));
          if (d > 0) tally[k][0]++;
          if (d > 1) tally[k][1]++;
        }
        const la = quad.leafAt(rx, ry), lb = quad.leafAt(dx, dy);
        if (la !== lb) {
          tally.q[0]++;
          const e = 1e-3;
          if (lb.x1 < la.x0 - e || lb.x0 > la.x1 + e || lb.y1 < la.y0 - e || lb.y0 > la.y1 + e) tally.q[1]++;
        }
      }
      const rows = [
        ['Geohash 30 bits (~0.97×0.61 km)', tally.gh30], ['Geohash 35 bits (~153 m)', tally.gh35],
        ['Hex ~res 8 (531 m)', tally.h8], ['Hex ~res 9 (201 m)', tally.h9], ['Quadtree cap 16 (adaptive leaves)', tally.q],
      ].map(([n, v]) => [n, sim.pct(v[0] / T, 1), sim.pct(v[1] / T, 1)]);
      out.innerHTML = '<p class="gi-note"><b>Boundary-bug test</b>: ' + T + ' riders sampled where riders really are (near supply); for each, a driver exactly <b>' + off + ' m</b> away in a random direction. Would a lookup find that driver?</p>' +
        c.table(['Index', 'MISSED by own-cell-only lookup', 'MISSED by cell + neighbours (9-cell / k=1)'], rows) +
        '<p class="gi-note">Rule of thumb: single-cell miss probability ≈ d × perimeter / (π × area) — ~8% for 1 km geohash-6 cells at 50 m, and it grows as cells shrink. Neighbour search fixes it until the offset exceeds roughly one cell; beyond that you need the full covering (k from the radius). Quadtree leaves in dense areas are tiny, so even neighbour search misses at modest offsets — always use a proper radius walk.</p>';
      log('Boundary test at ' + off + ' m: geohash-30 single-cell miss ' + sim.pct(tally.gh30[0] / T, 1) + ', 9-cell miss ' + sim.pct(tally.gh30[1] / T, 1), tally.gh30[0] ? 'warn' : 'ok');
    }

    $('gb-run').addEventListener('click', () => { run().catch((e) => { busy = false; log('Benchmark error: ' + e.message, 'err'); }); });
    $('gb-bound').addEventListener('click', boundary);
    sim.barChart($('gb-qc'), { labels: CONFIGS.map((c0) => c0.name), values: CONFIGS.map(() => 0), colors: CONFIGS.map((c0) => c0.col), yMax: 1 });
    title($('gb-qc'), 'Radius queries / s — press Run');
    sim.barChart($('gb-uc'), { labels: CONFIGS.map((c0) => c0.name), values: CONFIGS.map(() => 0), colors: CONFIGS.map((c0) => c0.col), yMax: 1 });
    title($('gb-uc'), 'Location updates / s — press Run');
  }
})();
