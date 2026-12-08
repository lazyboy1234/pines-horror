// =============================================================================
//  LB-01 "Three Fuses"  ·  map layout, game rules and the deterministic v3 playthrough
//  Pure JS (no three.js) so the browser game and node (verify.mjs) share one source of truth.
//  Units: metres, seconds. +x east, +z toward the spawn gate (north), -z deeper into the forest.
// =============================================================================
export const FPS = 30;
export const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
export const clamp01 = (x) => clamp(x, 0, 1);
export const lerp = (a, b, k) => a + (b - a) * k;
export const smooth = (x) => { x = clamp01(x); return x * x * (3 - 2 * x); };
export const seg = (t, a, b) => clamp01((t - a) / (b - a));
export function mulberry32(a) {
  return () => { a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
export function hash2(x, y) {
  let h = (Math.imul(x | 0, 374761393) + Math.imul(y | 0, 668265263)) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177); return ((h ^ (h >>> 16)) >>> 0) / 4294967295;
}
export function vnoise(x, y) {
  const xi = Math.floor(x), yi = Math.floor(y), u = smooth(x - xi), v = smooth(y - yi);
  const a = hash2(xi, yi), b = hash2(xi + 1, yi), c = hash2(xi, yi + 1), d = hash2(xi + 1, yi + 1);
  return a + (b - a) * u + (c - a) * v + (a - b - c + d) * u * v;
}
export function fbm(x, y, oct = 4) { let s = 0, a = 0.5, f = 1; for (let i = 0; i < oct; i++) { s += a * vnoise(x * f, y * f); f *= 2; a *= 0.5; } return s / (1 - Math.pow(0.5, oct)); }
export const n1 = (t, seed = 0) => vnoise(t, seed * 17.31 + 0.5) * 2 - 1;
const wrapA = (a) => { while (a > Math.PI) a -= 2 * Math.PI; while (a < -Math.PI) a += 2 * Math.PI; return a; };
const dist2 = (a, b) => Math.hypot(b[0] - a[0], b[1] - a[1]);

// ------------------------------------------------------------------ polylines
function crPoint(p0, p1, p2, p3, t) {                                        // centripetal Catmull-Rom (Barry-Goldman)
  const d = (a, b) => Math.max(1e-4, Math.sqrt(dist2(a, b)));
  const t0 = 0, t1 = d(p0, p1), t2 = t1 + d(p1, p2), t3 = t2 + d(p2, p3), u = t1 + (t2 - t1) * t;
  const L = (a, b, ta, tb) => { const k = (u - ta) / (tb - ta); return [a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k]; };
  const A1 = L(p0, p1, t0, t1), A2 = L(p1, p2, t1, t2), A3 = L(p2, p3, t2, t3);
  return L(L(A1, A2, t0, t2), L(A2, A3, t1, t3), t1, t2);
}
export function smoothPath(pts, step = 0.12) {
  if (pts.length < 3) return densify(pts, step);
  const out = [], n = pts.length;
  for (let i = 0; i < n - 1; i++) {
    const p1 = pts[i], p2 = pts[i + 1];
    const p0 = i > 0 ? pts[i - 1] : [2 * p1[0] - p2[0], 2 * p1[1] - p2[1]];
    const p3 = i < n - 2 ? pts[i + 2] : [2 * p2[0] - p1[0], 2 * p2[1] - p1[1]];
    const k = Math.max(1, Math.ceil(dist2(p1, p2) / step));
    for (let j = 0; j < k; j++) out.push(crPoint(p0, p1, p2, p3, j / k));
  }
  out.push(pts[n - 1].slice()); return out;
}
function densify(pts, step) {
  const out = [];
  for (let i = 0; i < pts.length - 1; i++) { const k = Math.max(1, Math.ceil(dist2(pts[i], pts[i + 1]) / step)); for (let j = 0; j < k; j++) out.push([lerp(pts[i][0], pts[i + 1][0], j / k), lerp(pts[i][1], pts[i + 1][1], j / k)]); }
  out.push(pts[pts.length - 1].slice()); return out;
}
export class Path {
  constructor(pts) {
    this.pts = pts; this.cum = [0];
    for (let i = 1; i < pts.length; i++) this.cum.push(this.cum[i - 1] + dist2(pts[i - 1], pts[i]));
    this.len = this.cum[this.cum.length - 1];
  }
  idx(s) { let lo = 0, hi = this.cum.length - 1; while (hi - lo > 1) { const m = (lo + hi) >> 1; if (this.cum[m] <= s) lo = m; else hi = m; } return lo; }
  at(s) {
    s = clamp(s, 0, this.len); if (this.pts.length === 1) return this.pts[0].slice();
    const i = Math.min(this.idx(s), this.pts.length - 2), k = (s - this.cum[i]) / ((this.cum[i + 1] - this.cum[i]) || 1);
    return [lerp(this.pts[i][0], this.pts[i + 1][0], k), lerp(this.pts[i][1], this.pts[i + 1][1], k)];
  }
  dir(s) { const a = this.at(s - 0.25), b = this.at(s + 0.25); return Math.atan2(b[0] - a[0], b[1] - a[1]); }   // heading as atan2(dx, dz)
}
export function segDist(x, z, a, b) {
  const abx = b[0] - a[0], abz = b[1] - a[1], k = clamp01(((x - a[0]) * abx + (z - a[1]) * abz) / (abx * abx + abz * abz || 1));
  return Math.hypot(x - a[0] - abx * k, z - a[1] - abz * k);
}
export const polyDist = (x, z, pts) => { let d = 1e9; for (let i = 0; i < pts.length - 1; i++) d = Math.min(d, segDist(x, z, pts[i], pts[i + 1])); return d; };

// ------------------------------------------------------------------ map layout
export const CAB = { x: 0, z: 0, W: 6.0, D: 7.0, H: 3.1, F: 0.45, T: 0.18, doorHalf: 0.55, doorH: 2.55, backHalf: 0.5, backH: 2.4 };
export const SHED = { x: -24, z: -26, x0: -26.3, x1: -21.8, z0: -28.6, z1: -23.4 };
export const TOWER = { x: -30, z: -31.5 };
export const GEN = { x: 22, z: -18, x0: 21.1, x1: 22.9, z0: -19.0, z1: -17.0, mast: [24.6, -15.6] };
export const GATE = { z: 32, half: 2.2 };
export const LOG3 = { x0: 2.6, x1: 9.4, z: -35.6, r: 0.4 };
export const BOULDER = { x: -15.7, z: -24.7, r: 1.55, h: 2.75 };
export const FUSE_POS = { 1: [-2.5, -0.35], 2: [-24.95, -26.6], 3: [6.3, -34.55] };
export const SPAWN = [0, 29.2];

export const TRAILS = {
  main: [[0, 31.4], [0.5, 25], [0.8, 18], [-0.3, 12], [0, 6.3]],
  fog: [[0, -4.7], [1.4, -12], [-1.2, -20], [-7, -26.5], [-11.5, -33.5], [-17.5, -36.8], [-21.6, -33], [-21.3, -27.6]],
  dead: [[-21.3, -27.0], [-16, -27.6], [-9, -28.6], [-2, -31], [3, -33.4], [6.6, -33.8]],
  gen: [[6.6, -33.8], [11, -29.5], [16.5, -23.5], [19.5, -19.2]],
  cable: [[19.5, -18.4], [15, -12], [8.5, -6], [4.9, -2.5], [4.9, 4.9], [1.6, 8.0], [0.6, 12]],
};
// the black rubber power cable: gate control box -> trail -> cabin porch -> east wall -> generator
export const CABLE = [[2.75, 31.7], [1.75, 27], [1.9, 20], [1.4, 13], [1.6, 8.4], [3.55, 6.1], [3.45, 4.0], [3.3, 3.75], [3.3, -2.4], [5.2, -4.0], [8.6, -6.6], [15.0, -12.4], [19.6, -16.4], [21.0, -17.6]];

const lowG = (x, z) => (fbm(x * 0.028 + 11, z * 0.028 + 7, 3) - 0.5) * 3.4;
const hiG = (x, z) => (fbm(x * 0.31 + 3, z * 0.31 - 5, 3) - 0.5) * 0.34;
export const PADS = [
  { x: 0, z: 0.6, r: 7.6, b: 4.5 },          // cabin
  { x: 0, z: 31.5, r: 5.5, b: 4 },           // gate
  { x: -24.3, z: -26.6, r: 5.8, b: 4 },      // shed + tower foot
  { x: 22, z: -18, r: 5.2, b: 4 },           // generator
  { x: 5.8, z: -35.0, r: 4.4, b: 3 },        // fallen log clearing
].map((p) => ({ ...p, h: lowG(p.x, p.z) }));
const TRAIL_LIST = Object.values(TRAILS);
export function trailK(x, z) { let d = 1e9; for (const t of TRAIL_LIST) d = Math.min(d, polyDist(x, z, t)); return 1 - smooth((d - 0.7) / 1.5); }
export function groundY(x, z) {
  const k = trailK(x, z);
  let h = lowG(x, z) + hiG(x, z) * (1 - 0.85 * k) - 0.07 * k;
  for (const p of PADS) h = lerp(p.h - 0.04, h, smooth((Math.hypot(x - p.x, z - p.z) - p.r) / p.b));
  return h;
}
export const CAB_Y = PADS[0].h - 0.04;                                       // cabin pad height (foundation sits on it)
export const FLOOR_Y = CAB_Y + CAB.F;                                        // cabin floor + porch deck
export function floorY(x, z) {                                              // what a foot stands on (ground, cabin, porch, steps, slab)
  const ax = Math.abs(x - CAB.x);
  if (ax <= CAB.W / 2 + 0.35 && z <= 5.65 && z >= -3.6) return FLOOR_Y;     // cabin floor + porch
  if (ax <= 0.85 && z < 6.25 && z > 5.65) return FLOOR_Y - (z < 5.95 ? 0.15 : 0.3);
  if (ax <= 0.85 && z < -3.6 && z > -4.5) return FLOOR_Y - 0.22;            // back step
  if (x > GEN.x - 2.2 && x < GEN.x + 2.4 && z > GEN.z - 1.6 && z < GEN.z + 1.8) return PADS[3].h - 0.04 + 0.16;   // concrete slab
  return groundY(x, z);
}

// ------------------------------------------------------------------ routes (shared by the autopilot, the director and tree clearing)
export const ROUTE = {
  toPorch: [SPAWN, [0.35, 24], [0.7, 18], [-0.2, 12], [0, 7.2], [0, 6.0], [0, 4.78]],
  enter: [[0, 4.78], [0, 3.6], [0.1, 2.6], [0.35, 1.9]],
  toBench: [[0.35, 1.9], [-0.6, 0.75], [-1.45, -0.1], [-1.7, -0.32]],
  backOff: [[-1.7, -0.32], [-1.35, 0.15], [-0.85, 0.55]],
  toBack: [[-0.85, 0.55], [-0.45, -0.8], [-0.05, -2.2], [0, -2.95]],
  flee: [[0, -2.95], [0, -3.7], [0, -4.7], [0.9, -8.5], [1.4, -12], [0.6, -16.5], [-1.2, -20], [-4.5, -23.6], [-7, -26.5], [-9.6, -30.6],
    [-11.5, -33.5], [-14.4, -35.8], [-17.5, -36.8], [-20.0, -35.6], [-21.6, -33], [-21.6, -30], [-21.3, -27.6], [-22.4, -26.6], [-23.45, -26.45]],
  shedExit: [[-23.45, -26.45], [-22.7, -26.75], [-21.4, -27.0], [-19.9, -27.25]],
  swerve: [[-19.9, -27.25], [-20.9, -29.4], [-21.0, -32.5], [-20.4, -37.6], [-17.4, -42.4], [-12.0, -45.8], [-5.0, -48.6], [1.8, -49.6], [7.6, -48.0], [10.6, -44.4],
    [10.2, -40.9], [6.4, -39.1], [1.6, -38.0]],
  dodge: [[1.6, -38.0], [1.15, -37.2], [1.55, -36.1], [2.05, -34.95], [3.2, -34.3]],
  toFuse3: [[3.2, -34.3], [4.4, -34.2], [5.3, -34.3]],
  toGen: [[5.3, -34.3], [7.2, -33.0], [11, -29.5], [16.2, -23.8], [18.9, -19.5], [19.55, -18.3]],
  escape: [[19.55, -18.3], [18.4, -16.8], [15, -12], [8.6, -6.2], [5.1, -2.8], [4.75, 0.5], [4.75, 4.9], [3.4, 7.0], [1.4, 9.2], [0.7, 12.5], [0.8, 18], [0.5, 25], [0.1, 29.6], [0, 32], [0, 35.2]],
};
export const MON_ROUTES = {                                                  // the Wendigo's own (static) legs
  approach: [[36, 7], [28, 4.2], [19, 1.8], [10.5, 0.1], [4.25, -0.55]],
  toDoor: [[3.85, -0.6], [4.35, 1.6], [4.15, 4.55], [2.3, 4.45], [0.15, 4.02]],
  around: [[0.15, 4.02], [2.4, 4.6], [4.55, 3.2], [4.75, -3.0], [3.4, -5.3], [1.1, -6.9]],
  flank: [[-8.2, -22.4], [-10.6, -21.6], [-12.6, -22.3], [-13.6, -23.7]],
  stepOut: [[-13.6, -23.7], [-13.5, -25.4], [-14.6, -27.3]],
  cut: [[-14.6, -27.3], [-17.4, -29.2], [-20.4, -31.2]],
  retreat: [[3.3, -36.45], [4.9, -39.6], [10.5, -43.2], [17.5, -43.0], [25.5, -37.5], [31.0, -30.4], [30.2, -24.6], [27.3, -21.5]],
  charge: [[27.3, -21.5], [24.9, -21.1], [22.4, -20.25], [20.6, -19.95], [19.4, -18.9]],
};
// v4 stalking legs (kept out of MON_ROUTES so the tree layout, which clears MON_ROUTES, stays identical)
export const STALK = {
  silhouette: [[-11.0, -26.5], [-13.2, -22.0], [-19.0, -20.5]],               // crosses the far edge of the beam north of the shed, then stares
  circle: [[-14.5, -21.5], [-13.0, -24.5], [-14.5, -27.6]],                   // round the boulder, unseen, to the edge of the light
  vanish: [[-13.2, -24.6]],                                                   // during the blackout: behind the boulder
  creep: [[-13.6, -23.7]],                                                    // into the ambush spot
  flee: [[6.5, -37.8], [11.5, -37.4], [16.5, -34.8], [18.6, -31.0], [20.9, -28.6]],   // off the log into the pines: eyes between three trees
  slip: [[23.5, -27.9], [26.5, -29.0]],
  crawl: [[27.2, -26.4], [28.4, -23.9]],                                      // on all fours across the dark, east of the trail
  edge: [[30.6, -23.7], [32.0, -23.5]],                                       // generator reveal 1 (13.5 m)
  near1: [[29.5, -22.45]],                                                    // reveal 2 (10.8 m)
  near2: [[27.3, -21.5]],                                                     // reveal 3 (8.3 m) = the flood lurk spot
};
export const STALK_SNAP = [-17.5, -23.0];                                    // the dead sapling that snaps outside the shed
// scripted flashlight blackouts [t0, t1] (s): the beam dies, and when it comes back the Wendigo has moved
export const BLACKOUTS = [[57.85, 58.45], [97.3, 97.8], [98.6, 99.05]];

// ------------------------------------------------------------------ trees (shared by browser + verify, so collisions are checked against what renders)
export const TREES = [];
{
  const r = mulberry32(42), clearPlayer = Object.values(ROUTE), clearMon = Object.values(MON_ROUTES);
  const blocked = (x, z) => {
    for (const t of TRAIL_LIST) if (polyDist(x, z, t) < 2.3) return true;
    for (const p of clearPlayer) if (polyDist(x, z, p) < 2.5) return true;
    for (const p of clearMon) if (polyDist(x, z, p) < 3.0) return true;
    if (Math.abs(x) < 8.5 && z > -8 && z < 9.5) return true;                                    // cabin clearing
    if (Math.hypot(x - SHED.x, z - SHED.z) < 6.5 || Math.hypot(x - TOWER.x, z - TOWER.z) < 3.4) return true;
    if (Math.hypot(x - GEN.x, z - GEN.z) < 7.0) return true;
    if (Math.abs(z - GATE.z) < 2.4 && Math.abs(x) < 46) return true;                            // fence line
    if (Math.abs(x) < 6 && z > 26 && z < 38) return true;
    if (x > LOG3.x0 - 3 && x < LOG3.x1 + 3 && z > LOG3.z - 3.5 && z < LOG3.z + 3.5) return true;
    if (Math.hypot(x - BOULDER.x, z - BOULDER.z) < 3.2) return true;
    return false;
  };
  for (let tries = 0; TREES.length < 760 && tries < 60000; tries++) {
    const x = (r() * 2 - 1) * 58, z = -66 + r() * 116;
    if (blocked(x, z)) continue;
    const near = TREES.some((t) => (t.x - x) ** 2 + (t.z - z) ** 2 < 5.6);
    if (near) continue;
    const deadZone = polyDist(x, z, TRAILS.dead) < 9 || polyDist(x, z, TRAILS.fog) < 5.5 && z < -26;
    const v = deadZone && r() < 0.55 ? 3 : (TREES.length % 3);
    TREES.push({ x, z, y: groundY(x, z) - 0.25, s: 0.7 + r() * 0.65, rot: r() * 6.28, v });
  }
  // big framing pines right beside the paths (outside the clearance), so the trail reads as a corridor
  for (const p of [...clearPlayer, ...TRAIL_LIST]) for (let i = 0; i < p.length - 1; i += 1) {
    for (const sd of [-1, 1]) {
      const a = p[i], b = p[i + 1], dx = b[0] - a[0], dz = b[1] - a[1], L = Math.hypot(dx, dz) || 1;
      const k = r(), off = 3.4 + r() * 1.6, x = a[0] + dx * k - (dz / L) * off * sd, z = a[1] + dz * k + (dx / L) * off * sd;
      if (blocked(x, z) || TREES.some((t) => (t.x - x) ** 2 + (t.z - z) ** 2 < 4.4)) continue;
      TREES.push({ x, z, y: groundY(x, z) - 0.25, s: 0.75 + r() * 0.55, rot: r() * 6.28, v: polyDist(x, z, TRAILS.dead) < 9 && r() < 0.5 ? 3 : (TREES.length % 3) });
    }
  }
}
const TREE_GRID = new Map();
for (const t of TREES) { const k = `${Math.floor(t.x / 4)},${Math.floor(t.z / 4)}`; (TREE_GRID.get(k) || TREE_GRID.set(k, []).get(k)).push(t); }
export function treesNear(x, z, rad = 4) {
  const out = [];
  for (let i = Math.floor((x - rad) / 4); i <= Math.floor((x + rad) / 4); i++) for (let j = Math.floor((z - rad) / 4); j <= Math.floor((z + rad) / 4); j++) for (const t of TREE_GRID.get(`${i},${j}`) || []) out.push(t);
  return out;
}

// ------------------------------------------------------------------ collision world (xz). doors are dynamic.
const H = CAB.D / 2, HW = CAB.W / 2, T = CAB.T;
export const STATIC_BOXES = [
  // cabin: west + east walls, front wall pieces (door gap |x|<0.55), back wall pieces (gap |x|<0.5)
  [-HW - 0.02, -H, -HW + T, H, 'cabin'], [HW - T, -H, HW + 0.02, H, 'cabin'],
  [-HW, H - T, -CAB.doorHalf - 0.06, H + 0.02, 'cabin'], [CAB.doorHalf + 0.06, H - T, HW, H + 0.02, 'cabin'],
  [-HW, -H - 0.02, -CAB.backHalf - 0.06, -H + T, 'cabin'], [CAB.backHalf + 0.06, -H - 0.02, HW, -H + T, 'cabin'],
  [-HW + T, -1.6, -2.3, 0.6, 'bench'],
  [-3.35, 5.3, -3.05, 5.6, 'post'], [3.05, 5.3, 3.35, 5.6, 'post'],
  // shed: back wall, two side walls (front x1 side open), crates
  [SHED.x0 - 0.1, SHED.z0, SHED.x0 + 0.12, SHED.z1, 'shed'], [SHED.x0, SHED.z0 - 0.06, SHED.x1, SHED.z0 + 0.12, 'shed'], [SHED.x0, SHED.z1 - 0.12, SHED.x1, SHED.z1 + 0.06, 'shed'],
  [-25.85, -27.05, -24.95, -26.15, 'crate'], [-26.0, -28.3, -25.0, -27.5, 'crate'], [-25.9, -24.6, -24.9, -23.6, 'crate'], [-24.8, -28.45, -24.1, -27.75, 'crate'],
  [TOWER.x - 1.35, TOWER.z - 1.35, TOWER.x - 1.0, TOWER.z - 1.0, 'tower'], [TOWER.x + 1.0, TOWER.z - 1.35, TOWER.x + 1.35, TOWER.z - 1.0, 'tower'],
  [TOWER.x - 1.35, TOWER.z + 1.0, TOWER.x - 1.0, TOWER.z + 1.35, 'tower'], [TOWER.x + 1.0, TOWER.z + 1.0, TOWER.x + 1.35, TOWER.z + 1.35, 'tower'],
  [GEN.x0, GEN.z0, GEN.x1, GEN.z1, 'generator'], [GEN.mast[0] - 0.2, GEN.mast[1] - 0.2, GEN.mast[0] + 0.2, GEN.mast[1] + 0.2, 'mast'],
  [LOG3.x0, LOG3.z - LOG3.r, LOG3.x1, LOG3.z + LOG3.r, 'log'],
  [-60, GATE.z - 0.08, -GATE.half - 0.15, GATE.z + 0.08, 'fence'], [GATE.half + 0.15, GATE.z - 0.08, 60, GATE.z + 0.08, 'fence'],
];
export function dynamicBoxes(w) {                                            // w = { front, back, gate } door angles (0 = closed)
  const out = [];
  if (w.front < 0.35) out.push([-CAB.doorHalf, H - 0.12, CAB.doorHalf, H, 'frontDoor']);
  if (w.back < 0.35) out.push([-CAB.backHalf, -H, CAB.backHalf, -H + 0.12, 'backDoor']);
  if (w.gate < 0.4) out.push([-GATE.half, GATE.z - 0.08, GATE.half, GATE.z + 0.08, 'gate']);
  return out;
}
export function overlaps(x, z, rad, w, list = null) {                       // returns the first thing a circle at (x,z) overlaps, or null
  for (const b of [...STATIC_BOXES, ...dynamicBoxes(w)]) {
    const dx = Math.max(b[0] - x, 0, x - b[2]), dz = Math.max(b[1] - z, 0, z - b[3]);
    if (dx * dx + dz * dz < rad * rad) { if (list) list.push(b[4]); else return b[4]; }
  }
  for (const t of treesNear(x, z, 3)) if (Math.hypot(t.x - x, t.z - z) < rad + 0.3 * t.s) { if (list) list.push('tree'); else return 'tree'; }
  if (Math.hypot(x - BOULDER.x, z - BOULDER.z) < rad + BOULDER.r) { if (list) list.push('boulder'); else return 'boulder'; }
  return list && list.length ? list[0] : null;
}
export function resolve(x, z, rad, w) {                                     // push a circle out of boxes + trunks (live play)
  for (let it = 0; it < 3; it++) {
    for (const b of [...STATIC_BOXES, ...dynamicBoxes(w)]) {
      const cx = clamp(x, b[0], b[2]), cz = clamp(z, b[1], b[3]), dx = x - cx, dz = z - cz, d = Math.hypot(dx, dz);
      if (d < rad) {
        if (d > 1e-5) { x = cx + dx / d * rad; z = cz + dz / d * rad; }
        else { const e = [x - b[0], b[2] - x, z - b[1], b[3] - z], m = Math.min(...e); if (m === e[0]) x = b[0] - rad; else if (m === e[1]) x = b[2] + rad; else if (m === e[2]) z = b[1] - rad; else z = b[3] + rad; }
      }
    }
    for (const t of [...treesNear(x, z, 3), { x: BOULDER.x, z: BOULDER.z, s: BOULDER.r / 0.3 }]) {
      const R = rad + 0.3 * t.s, dx = x - t.x, dz = z - t.z, d = Math.hypot(dx, dz);
      if (d < R && d > 1e-5) { x = t.x + dx / d * R; z = t.z + dz / d * R; }
    }
  }
  return [x, z];
}

// ------------------------------------------------------------------ rules
export const RULES = {
  walk: 2.8, indoor: 1.7, sprint: 4.6, tired: 1.9, accel: 9,
  drain: 7.8, regen: 5.6, regenDelay: 1.1, recoverAt: 30, red: 35,
  reach: 1.95, reachCos: Math.cos(0.75), batteryDrain: 0.26, flickerNear: 14, batteryNear: 12, caught: 1.1,
};
export function stepStamina(p, wantSprint, moving, dt) {
  const can = wantSprint && moving && !p.exhausted && p.stamina > 0;
  if (can) { p.stamina = Math.max(0, p.stamina - RULES.drain * dt); p.restT = 0; if (p.stamina <= 0) p.exhausted = true; }
  else { p.restT += dt; if (p.restT > RULES.regenDelay) p.stamina = Math.min(100, p.stamina + RULES.regen * dt); if (p.exhausted && p.stamina >= RULES.recoverAt) p.exhausted = false; }
  p.sprinting = can && p.stamina > 0;
  return p.sprinting ? RULES.sprint : p.exhausted ? RULES.tired : RULES.walk;
}
export const INTERACT = {                                                    // what [E] can act on, where, and when it is offered
  frontDoor: { pos: [0.0, 3.5], y: 1.05, ok: (g) => true, label: (g) => (g.frontOpen ? '[E] Close Door' : '[E] Open Door') },
  backDoor: { pos: [0.0, -3.5], y: 1.05, ok: (g) => !g.backOpen, label: () => '[E] Open Door' },
  fuse1: { pos: FUSE_POS[1], y: 1.0, ok: (g) => !g.fuse[1], label: () => '[E] Pick up Fuse' },
  fuse2: { pos: FUSE_POS[2], y: 0.85, ok: (g) => !g.fuse[2], label: () => '[E] Pick up Fuse' },
  fuse3: { pos: FUSE_POS[3], y: 0.25, ok: (g) => !g.fuse[3], label: () => '[E] Pick up Fuse' },
  generator: { pos: [GEN.x0, GEN.z], y: 0.9, ok: (g) => !g.powered && g.fuses === 3, label: (g) => `[E] Install Fuses (${g.fuses}/3)` },
};
export function offered(g, x, z, yaw, eyeY = 1.62) {                         // the prompt the HUD shows for a player at x,z looking along yaw
  let best = null, bd = 1e9; const fx = -Math.sin(yaw), fz = -Math.cos(yaw);
  for (const [id, it] of Object.entries(INTERACT)) {
    if (!it.ok(g)) continue;
    const dx = it.pos[0] - x, dz = it.pos[1] - z, d = Math.hypot(dx, dz);
    if (d > RULES.reach || d < 1e-3) continue;
    if ((dx * fx + dz * fz) / d < RULES.reachCos) continue;
    if (d < bd) { bd = d; best = id; }
  }
  return best;
}
export function objectiveText(g) {
  if (g.won) return 'Escaped';
  if (g.powered) return 'Escape Through the Gate!';
  if (g.fuses >= 3) return 'Power the Generator';
  return `Find 3 Fuses (${g.fuses}/3)`;
}
export const clockText = (t) => `12:0${Math.min(9, Math.floor(t / 55))} AM`;

// ------------------------------------------------------------------ door / machine animation curves (shared)
export function doorCurve(ops, t) {                                          // ops: [{t, kind: 'open'|'close'|'forced'|'kick'}] -> angle (rad)
  let a = 0, handle = 0;
  for (const o of ops) {
    if (t < o.t) break;
    const u = t - o.t;
    if (o.kind === 'open') { handle = smooth(u / 0.28) * (1 - smooth((u - 0.55) / 0.3)); a = lerp(a, 1.62, Math.pow(smooth((u - 0.3) / 1.35), 1.15)); }
    else if (o.kind === 'close') { handle = 0; a = lerp(o.from ?? 1.62, 0, Math.pow(smooth(u / 0.85), 1.6)); }
    else if (o.kind === 'forced') {                                           // the handle turns by itself, rattles, then the door creaks in
      const rattle = u > 0.15 && u < 0.75 ? 0.12 * Math.sin(u * 46) : 0;
      handle = clamp01(smooth(u / 0.45) + rattle) * (1 - smooth((u - 1.55) / 0.4));
      a = lerp(0, 1.5, Math.pow(smooth((u - 0.85) / 1.6), 1.25)) + (u > 0.85 && u < 1.2 ? 0.02 * Math.sin(u * 60) : 0);
    } else if (o.kind === 'kick') { handle = smooth(u / 0.12) * (1 - smooth((u - 0.3) / 0.2)); a = 1.7 * (1 - Math.pow(1 - smooth((u - 0.06) / 0.4), 2)) - 0.08 * Math.sin(smooth((u - 0.45) / 0.6) * Math.PI) ; }
  }
  return { a, handle };
}
