// PINES: live browser edition of LazyBoy’s v4 Three.js horror game.
import * as THREE from 'three';
import { FBXLoader } from 'three/addons/loaders/FBXLoader.js';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { ShaderPass } from 'three/addons/postprocessing/ShaderPass.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import * as S from './sim.js';
import { loadSound } from './sound.js';

// ground mist: analytic exponential height fog laid under FogExp2 (gated by fog density, so it fades out indoors and in the hour-1 prototype)
const MIST = { m: 0.11, h: 0.8, max: 0.62, lift: 1.85 };
THREE.ShaderChunk.fog_pars_vertex = '#ifdef USE_FOG\n\tvarying float vFogDepth;\n\tvarying vec3 vFogWorld;\n#endif';
THREE.ShaderChunk.fog_vertex = '#ifdef USE_FOG\n\tvFogDepth = - mvPosition.z;\n\tvFogWorld = transpose( mat3( viewMatrix ) ) * ( mvPosition.xyz - viewMatrix[ 3 ].xyz );\n#endif';
THREE.ShaderChunk.fog_pars_fragment = THREE.ShaderChunk.fog_pars_fragment.replace('varying float vFogDepth;', 'varying float vFogDepth;\n\tvarying vec3 vFogWorld;');
THREE.ShaderChunk.fog_fragment = THREE.ShaderChunk.fog_fragment.replace('\tgl_FragColor.rgb = mix( gl_FragColor.rgb, fogColor, fogFactor );', `\tgl_FragColor.rgb = mix( gl_FragColor.rgb, fogColor, fogFactor );
	#ifdef FOG_EXP2
	{
		vec3 mr = vFogWorld - cameraPosition; float mD = length( mr ), mdy = mr.y, mH = ${MIST.h.toFixed(3)};
		float mk = abs( mdy ) > 1e-3 ? ( 1.0 - exp( - mdy / mH ) ) * mH / mdy : 1.0;
		float mist = ${MIST.m.toFixed(3)} * exp( - 1.62 / mH ) * mk * mD;
		float mistF = min( 1.0 - exp( - mist ), ${MIST.max.toFixed(3)} ) * smoothstep( 0.035, 0.047, fogDensity );
		gl_FragColor.rgb = mix( gl_FragColor.rgb, fogColor * ${MIST.lift.toFixed(3)} + vec3( 0.002, 0.006, 0.007 ), mistF );
	}
	#endif`);
if (!THREE.ShaderChunk.fog_fragment.includes('mistF') || !THREE.ShaderChunk.fog_pars_fragment.includes('vFogWorld')) console.warn('mist patch failed');

const { clamp, clamp01, lerp, smooth, seg, mulberry32, hash2, fbm, n1 } = S;
const V3 = THREE.Vector3;
const log = console.info;
const view = document.querySelector('#view');
const progress = document.querySelector('#progress');
const touch = matchMedia('(pointer: coarse)').matches;
let loadingPercent = 0;

function setProgress(value) {
  loadingPercent = Math.max(loadingPercent, value);
  progress.textContent = `${loadingPercent}%`;
}

const loading = new THREE.LoadingManager();
// The FBX still refers to its original Windows texture path.
loading.setURLModifier((url) => url.endsWith('/Character_Monster_06.png')
  ? './vendor/chars/Character_Monster_06.png' : url);
loading.onProgress = (_url, done, total) => setProgress(4 + Math.round(done / total * 90));

function viewport() {
  const limit = touch ? 1152 : 1600;
  const scale = Math.min(1, limit / innerWidth, (limit * 0.65) / innerHeight);
  return [Math.max(1, Math.round(innerWidth * scale)), Math.max(1, Math.round(innerHeight * scale))];
}

const [W, H] = viewport();
const gY = S.groundY, fY = S.floorY;

// ------------------------------------------------------------------ renderer
const renderer = new THREE.WebGLRenderer({ antialias: false, powerPreference: 'high-performance' });
renderer.setPixelRatio(1); renderer.setSize(W, H, false);
renderer.toneMapping = THREE.ACESFilmicToneMapping; renderer.toneMappingExposure = 1.0;
renderer.shadowMap.enabled = true; renderer.shadowMap.type = THREE.PCFSoftShadowMap;
view.appendChild(renderer.domElement);
const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(62, W / H, 0.03, 420); camera.rotation.order = 'YXZ'; scene.add(camera);
const environment = new RoomEnvironment();
const pmrem = new THREE.PMREMGenerator(renderer);
const envTex = pmrem.fromScene(environment, 0.04).texture;
environment.dispose();
pmrem.dispose();

// ------------------------------------------------------------------ procedural textures (no canvas gradients: per-pixel or stacked dots)
function paint(size, seed, draw, srgb = true) {
  const c = document.createElement('canvas'); c.width = c.height = size;
  const g = c.getContext('2d'); draw(g, size, mulberry32(seed));
  const t = new THREE.CanvasTexture(c); t.wrapS = t.wrapT = THREE.RepeatWrapping; t.anisotropy = 8;
  if (srgb) t.colorSpace = THREE.SRGBColorSpace; return t;
}
function pixels(size, fn) {                                                  // fn(u, v, r) -> grey 0..1 (r = distance from centre, 0..1 at the edge)
  const c = document.createElement('canvas'); c.width = c.height = size; const g = c.getContext('2d'), im = g.createImageData(size, size);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const u = (x + 0.5) / size, v = (y + 0.5) / size, r = Math.hypot(u - 0.5, v - 0.5) * 2, o = (y * size + x) * 4;
    im.data[o] = im.data[o + 1] = im.data[o + 2] = Math.round(clamp01(fn(u, v, r)) * 255); im.data[o + 3] = 255;
  }
  g.putImageData(im, 0, 0); return new THREE.CanvasTexture(c);
}
const ramp = (stops) => (r) => { if (r <= stops[0][0]) return stops[0][1]; for (let i = 1; i < stops.length; i++) if (r <= stops[i][0]) { const [a, va] = stops[i - 1], [b, vb] = stops[i]; return lerp(va, vb, (r - a) / (b - a)); } return stops[stops.length - 1][1]; };
function tiled(g, s, x, y, fn) { for (const ox of [-s, 0, s]) for (const oy of [-s, 0, s]) fn(x + ox, y + oy); }
const dot = (g, x, y, r, col) => { g.fillStyle = col; g.beginPath(); g.arc(x, y, r, 0, 7); g.fill(); };
function blob(g, x, y, r, rgb, a) { for (let k = 6; k >= 1; k--) dot(g, x, y, (r * k) / 6, `rgba(${rgb},${(a / 5).toFixed(3)})`); }   // soft spot from stacked discs

// ------------------------------------------------------------------ scanned assets (Poly Haven CC0 textures + models, loaded from ./assets)
const PEND = [], TLD = new THREE.TextureLoader(loading), GLD = new GLTFLoader(loading), TEXC = {};
function ldTex(url, srgb = false) {
  if (TEXC[url]) return TEXC[url];
  let t; PEND.push(new Promise((res) => { t = TLD.load(url, () => res(), undefined, () => { log('missing ' + url); res(); }); }));
  t.wrapS = t.wrapT = THREE.RepeatWrapping; t.anisotropy = 8; if (srgb) t.colorSpace = THREE.SRGBColorSpace; return (TEXC[url] = t);
}
function pbr(id, { color = '#ffffff', rough = 1, metal = 0, ns = 1, env = 0, side = THREE.FrontSide, ao = 1 } = {}) {
  const b = `./assets/tex/${id}_`, arm = ldTex(b + 'arm.jpg');
  return new THREE.MeshStandardMaterial({ map: ldTex(b + 'diff.jpg', true), normalMap: ldTex(b + 'nor.jpg'), normalScale: new THREE.Vector2(ns, ns), roughnessMap: arm, aoMap: arm, aoMapIntensity: ao,
    color, roughness: rough, metalness: metal, envMap: env ? envTex : null, envMapIntensity: env, side });
}
async function gltf(id) { try { const g = await GLD.loadAsync(`./assets/mod/${id}/${id}.gltf`); g.scene.updateMatrixWorld(true); return g.scene; } catch (e) { log(`missing model ${id}: ${e.message || e}`); return null; } }
function variants(root) {                                                    // every mesh is one variant: node rotation + scale baked, re-centred (x/z centre, y min = 0)
  const out = []; if (!root) return out;
  root.traverse((o) => {
    if (!o.isMesh) return; const g = o.geometry.clone(), m = o.matrixWorld.clone(); m.setPosition(0, 0, 0); g.applyMatrix4(m); g.computeBoundingBox();
    const b = g.boundingBox; g.translate(-(b.min.x + b.max.x) / 2, -b.min.y, -(b.min.z + b.max.z) / 2); g.computeBoundingBox(); g.computeBoundingSphere();
    out.push({ geo: g, mat: o.material, size: g.boundingBox.getSize(new V3()), name: o.name });
  });
  return out;
}
function whole(root) {                                                        // the whole model baked (all node transforms), one geometry per material, origin at x/z centre + floor
  if (!root) return null; const by = new Map(), bb = new THREE.Box3().setFromObject(root), c = bb.getCenter(new V3());
  root.traverse((o) => { if (!o.isMesh || !o.geometry.attributes.normal || !o.geometry.attributes.uv) return; const g = o.geometry.clone(); g.applyMatrix4(o.matrixWorld); for (const k of Object.keys(g.attributes)) if (!['position', 'normal', 'uv'].includes(k)) g.deleteAttribute(k); g.morphAttributes = {}; if (!by.has(o.material)) by.set(o.material, []); by.get(o.material).push(g); });
  const parts = [...by].map(([mat, gs]) => { const g = mergeGeometries(gs) || mergeGeometries(gs.map((x) => (x.index ? x.toNonIndexed() : x))); g.translate(-c.x, -bb.min.y, -c.z); return { geo: g, mat }; });
  return { parts, size: bb.getSize(new V3()) };
}
function placeWhole(w, parent, x, y, z, { ry = 0, sx = 1, sy = 1, sz = 1, cast = true } = {}) {
  const grp = new THREE.Group(); grp.position.set(x, y, z); grp.rotation.y = ry; grp.scale.set(sx, sy, sz); parent.add(grp);
  if (w) for (const { geo, mat } of w.parts) { const m = new THREE.Mesh(geo, mat); m.castShadow = cast; m.receiveShadow = true; grp.add(m); }
  return grp;
}

const TEX = {
  ground: paint(1024, 11, (g, s, r) => {
    g.fillStyle = '#2a251e'; g.fillRect(0, 0, s, s);
    for (let i = 0; i < 1300; i++) { const x = r() * s, y = r() * s, rad = 3 + r() * 34, a = 0.05 + r() * 0.1, c = r() < 0.55 ? `rgba(14,12,9,${a})` : `rgba(80,68,50,${a})`; tiled(g, s, x, y, (X, Y) => dot(g, X, Y, rad, c)); }
    for (let i = 0; i < 80; i++) { const x = r() * s, y = r() * s, rad = 30 + r() * 90; tiled(g, s, x, y, (X, Y) => blob(g, X, Y, rad, '44,60,34', 0.55)); }
    for (let i = 0; i < 3200; i++) { const x = r() * s, y = r() * s, a = r() * 6.28, L = 5 + r() * 12, w = 1 + r() * 0.8, c = r() < 0.6 ? 'rgba(115,80,46,0.55)' : 'rgba(50,37,25,0.7)';
      tiled(g, s, x, y, (X, Y) => { g.strokeStyle = c; g.lineWidth = w; g.beginPath(); g.moveTo(X, Y); g.lineTo(X + Math.cos(a) * L, Y + Math.sin(a) * L); g.stroke(); }); }
    for (let i = 0; i < 70; i++) { const x = r() * s, y = r() * s, a = r() * 6.28, L = 30 + r() * 60, w = 2 + r() * 2;
      tiled(g, s, x, y, (X, Y) => { g.strokeStyle = '#3a2b1f'; g.lineWidth = w; g.beginPath(); g.moveTo(X, Y); g.lineTo(X + Math.cos(a) * L, Y + Math.sin(a) * L); g.stroke(); }); }
    for (let i = 0; i < 160; i++) { const x = r() * s, y = r() * s, rad = 2 + r() * 5, v = 60 + r() * 40; tiled(g, s, x, y, (X, Y) => dot(g, X, Y, rad, `rgb(${v},${v - 4},${v - 10})`)); }
  }),
  bark: paint(512, 12, (g, s, r) => {
    g.fillStyle = '#2c241e'; g.fillRect(0, 0, s, s);
    for (let i = 0; i < 90; i++) { const x = r() * s, y = r() * s, w = 10 + r() * 30, h = 20 + r() * 70, v = 60 + r() * 40; tiled(g, s, x, y, (X, Y) => { g.fillStyle = `rgba(${v},${v - 10},${v - 18},0.28)`; g.fillRect(X, Y, w, h); }); }
    for (let i = 0; i < 150; i++) { const x = r() * s, w = 1.5 + r() * 4, ph = r() * 6.28, amp = 2 + r() * 5;
      tiled(g, s, x, 0, (X) => { g.strokeStyle = 'rgba(8,6,5,0.65)'; g.lineWidth = w; g.beginPath(); for (let y = 0; y <= s; y += 16) g.lineTo(X + Math.sin(y * 0.0245 + ph) * amp, y); g.stroke(); }); }
  }),
  needles: paint(512, 13, (g, s, r) => {
    g.fillStyle = '#13241d'; g.fillRect(0, 0, s, s);
    const cols = ['rgba(40,70,52,0.8)', 'rgba(52,84,62,0.6)', 'rgba(8,16,12,0.8)', 'rgba(30,54,42,0.7)'];
    for (let i = 0; i < 5200; i++) { const x = r() * s, y = r() * s, a = Math.PI * 0.5 + (r() - 0.5) * 1.6, L = 6 + r() * 12, c = cols[(r() * 4) | 0];
      tiled(g, s, x, y, (X, Y) => { g.strokeStyle = c; g.lineWidth = 1.2; g.beginPath(); g.moveTo(X, Y); g.lineTo(X + Math.cos(a) * L, Y + Math.sin(a) * L); g.stroke(); }); }
  }),
  planks: paint(1024, 14, (g, s, r) => {                                   // 2 m x 2 m of weathered boards
    const rows = 10, bh = s / rows;
    for (let b = 0; b < rows; b++) {
      const y0 = b * bh, v = 50 + r() * 22; g.fillStyle = `rgb(${v},${v - 8},${v - 15})`; g.fillRect(0, y0, s, bh);
      for (let k = 0; k < 46; k++) { const yy = y0 + 4 + r() * (bh - 8), amp = 1 + r() * 3, f = (2 * Math.PI * (1 + ((r() * 5) | 0))) / s, ph = r() * 6.28;
        g.strokeStyle = r() < 0.55 ? `rgba(18,14,10,${0.15 + r() * 0.3})` : `rgba(105,94,80,${0.1 + r() * 0.2})`; g.lineWidth = 0.6 + r() * 1.5;
        g.beginPath(); for (let x = 0; x <= s; x += 16) g.lineTo(x, yy + Math.sin(x * f + ph) * amp); g.stroke(); }
      for (let k = 0; k < 2; k++) { const kx = r() * s, ky = y0 + bh * (0.3 + r() * 0.4); g.fillStyle = 'rgba(16,11,8,0.85)'; g.beginPath(); g.ellipse(kx, ky, 6 + r() * 8, 3 + r() * 4, 0, 0, 7); g.fill(); }
      for (let k = 0; k < 6; k++) { const sx = r() * s; blob(g, sx, y0 + bh * 0.9, 40 + r() * 60, '10,8,6', 0.35); }
      const jx = r() * s; g.fillStyle = 'rgba(8,6,5,0.95)'; g.fillRect(jx, y0, 3, bh);
      dot(g, jx - 10, y0 + bh * 0.3, 2.5, '#141414'); dot(g, jx + 12, y0 + bh * 0.7, 2.5, '#141414');
      g.fillStyle = '#060504'; g.fillRect(0, y0 + bh - 4, s, 4);
    }
  }),
  shingles: paint(512, 15, (g, s, r) => {
    g.fillStyle = '#1c1816'; g.fillRect(0, 0, s, s); const rows = 8, rh = s / rows;
    for (let b = 0; b < rows; b++) for (let x = (b % 2) * 24; x < s + 48; x += 48) { const v = 30 + r() * 20; g.fillStyle = `rgb(${v},${v - 4},${v - 6})`; g.fillRect(x - 46, b * rh, 44, rh - 3); }
  }),
  stone: paint(512, 16, (g, s, r) => {
    g.fillStyle = '#151514'; g.fillRect(0, 0, s, s);
    for (let y = 0; y < s; y += 64) for (let x = (y / 64) % 2 * 40; x < s + 80; x += 80) { const v = 50 + r() * 30; g.fillStyle = `rgb(${v},${v},${v - 4})`; g.beginPath(); g.roundRect(x - 78 + r() * 6, y + 3, 72 + r() * 6, 58, 12); g.fill(); }
  }),
  corrugated: paint(512, 22, (g, s, r) => {                                // galvanised sheet: ribs + rust runs
    for (let x = 0; x < s; x++) { const v = 92 + 38 * Math.sin((x / s) * Math.PI * 2 * 16); g.fillStyle = `rgb(${v | 0},${(v + 4) | 0},${(v + 8) | 0})`; g.fillRect(x, 0, 1, s); }
    for (let i = 0; i < 70; i++) { const x = r() * s, y = r() * s, w = 3 + r() * 10, h = 30 + r() * 140; g.fillStyle = `rgba(${90 + r() * 40 | 0},${40 + r() * 20 | 0},${18 + r() * 10 | 0},${0.25 + r() * 0.35})`; g.fillRect(x, y, w, h); }
    for (let i = 0; i < 900; i++) dot(g, r() * s, r() * s, 0.6 + r() * 1.6, `rgba(40,30,22,${0.2 + r() * 0.4})`);
  }),
  concrete: paint(512, 23, (g, s, r) => {
    g.fillStyle = '#6b6a66'; g.fillRect(0, 0, s, s);
    for (let i = 0; i < 2600; i++) { const v = 70 + r() * 60 | 0; dot(g, r() * s, r() * s, 0.5 + r() * 2.5, `rgba(${v},${v},${v - 3},0.35)`); }
    for (let i = 0; i < 40; i++) { const x = r() * s, y = r() * s; tiled(g, s, x, y, (X, Y) => blob(g, X, Y, 20 + r() * 50, '30,30,28', 0.3)); }
    g.strokeStyle = 'rgba(40,40,38,0.8)'; g.lineWidth = 1.2; for (let i = 0; i < 6; i++) { g.beginPath(); let x = r() * s, y = r() * s; g.moveTo(x, y); for (let k = 0; k < 8; k++) { x += (r() - 0.5) * 60; y += (r() - 0.5) * 60; g.lineTo(x, y); } g.stroke(); }
  }),
  chain: paint(128, 24, (g, s) => {                                         // chain-link diamonds (alpha-tested)
    g.clearRect(0, 0, s, s); g.strokeStyle = '#c8cdd0'; g.lineWidth = 5; g.lineCap = 'round';
    for (const o of [-s, 0, s]) { g.beginPath(); g.moveTo(o, 0); g.lineTo(o + s, s); g.stroke(); g.beginPath(); g.moveTo(o + s, 0); g.lineTo(o, s); g.stroke(); }
  }),
  puff: pixels(256, (u, v, r) => (0.4 + 0.75 * (fbm(u * 6 + 3, v * 6 + 9, 4) - 0.25)) * ramp([[0, 1], [0.45, 0.69], [1, 0]])(r) * 0.95),
  glow: pixels(128, (u, v, r) => ramp([[0, 1], [0.18, 0.55], [1, 0]])(r)),
  cookie: pixels(512, (u, v, r) => ramp([[0, 1], [0.14, 0.97], [0.22, 0.72], [0.27, 0.5], [0.31, 0.86], [0.35, 0.92], [0.4, 0.5], [0.55, 0.32], [0.75, 0.14], [0.92, 0.03], [1, 0]])(r)
    * (1 + 0.05 * Math.sin(r * 90)) * (0.9 + 0.1 * fbm(Math.cos(Math.atan2(v - 0.5, u - 0.5)) * 2.5 + 7, Math.sin(Math.atan2(v - 0.5, u - 0.5)) * 2.5 + 3, 3) * 1.6)),   // reflector rings: hot core, dark ring, bright ring, soft spill
  branch: paint(512, 31, (g, s, r) => {                                     // one fir spray card: stem from the bottom edge, alternating twigs, dense needles (alpha-tested)
    g.clearRect(0, 0, s, s); g.lineCap = 'round';
    const cols = ['rgb(34,62,46)', 'rgb(24,46,36)', 'rgb(46,78,58)', 'rgb(16,32,25)', 'rgb(40,66,44)'];
    const needle = (x, y, a, L, w) => { g.strokeStyle = cols[(r() * cols.length) | 0]; g.lineWidth = w; g.beginPath(); g.moveTo(x, y); g.lineTo(x + Math.cos(a) * L, y + Math.sin(a) * L); g.stroke(); };
    const stem = []; for (let k = 0; k <= 24; k++) stem.push([s / 2 + Math.sin(k * 0.45) * 5, s - 4 - k * (s - 24) / 24]);
    for (let k = 2; k < 23; k++) {
      const [x0, y0] = stem[k], side = k % 2 ? 1 : -1, tk = k / 24, L = s * 0.44 * Math.sin(Math.PI * Math.min(1, tk * 1.25 + 0.12)) * (0.8 + r() * 0.35);
      const ang = -Math.PI / 2 + side * (0.85 + r() * 0.3), x1 = x0 + Math.cos(ang) * L, y1 = y0 + Math.sin(ang) * L;
      for (let j = 0; j < 46; j++) { const q = j / 46, px = lerp(x0, x1, q), py = lerp(y0, y1, q) + q * q * 10, nl = (13 + r() * 11) * (1 - q * 0.45);
        needle(px, py, ang - 0.75 - r() * 0.35, nl, 2.2 + r()); needle(px, py, ang + 0.75 + r() * 0.35, nl, 2.2 + r()); }
      g.strokeStyle = 'rgb(38,30,24)'; g.lineWidth = 2.5; g.beginPath(); g.moveTo(x0, y0); g.lineTo(x1, y1); g.stroke();
    }
    for (let k = 0; k < 24; k++) { const [x, y] = stem[k]; for (let j = 0; j < 9; j++) needle(x, y, -Math.PI / 2 + (r() - 0.5) * 2.6, 12 + r() * 14, 2.4); }
    g.strokeStyle = 'rgb(42,33,26)'; g.lineWidth = 5; g.beginPath(); stem.forEach(([x, y], k) => (k ? g.lineTo(x, y) : g.moveTo(x, y))); g.stroke();
  }),
};
for (const k of ['puff', 'glow', 'cookie', 'branch']) { TEX[k].wrapS = TEX[k].wrapT = THREE.ClampToEdgeWrapping; }
TEX.ground.repeat.set(70, 70);

// ------------------------------------------------------------------ materials
const WIND = { value: 0 };
function sway(mat, k, foliage = false) {                                    // vertex wind sway for pines (foliage: two-sided lit cards)
  mat.customProgramCacheKey = () => 'sway' + k + (foliage ? 'f' : '');
  mat.onBeforeCompile = (sh) => {
    sh.uniforms.uWind = WIND;
    if (foliage) sh.fragmentShader = sh.fragmentShader.replace('#include <normal_fragment_begin>', '#include <normal_fragment_begin>\n#ifdef DOUBLE_SIDED\n\tnormal *= faceDirection;\n#endif')
      .replace('#include <alphatest_fragment>', 'diffuseColor.a = clamp( diffuseColor.a * 1.7, 0.0, 1.0 );\n#include <alphatest_fragment>');
    sh.vertexShader = 'uniform float uWind;\n' + sh.vertexShader.replace('#include <begin_vertex>', `#include <begin_vertex>
      float ph = 0.0;
      #ifdef USE_INSTANCING
        ph = instanceMatrix[3][0] * 0.31 + instanceMatrix[3][2] * 0.17;
      #endif
      float hh = max(position.y - 1.5, 0.0);
      float gust = 0.75 + 0.45 * sin(uWind * 0.31 + ph * 0.5);
      float sw = (sin(uWind * 0.8 + ph) * 0.6 + sin(uWind * 1.9 + ph * 2.3) * 0.25 + sin(uWind * 3.3 + ph * 1.3) * 0.1) * ${(k * 1.55).toFixed(6)} * hh * hh * gust;
      transformed.x += sw; transformed.z += sw * 0.6;
      ${foliage ? 'transformed.y += sin(uWind * 3.7 + position.x * 1.9 + position.z * 1.3 + ph * 3.0) * 0.022 * min(hh, 6.0) * gust;' : ''}`);
  };
  return mat;
}
const MAT = {
  ground: pbr('forest_ground_04', { color: '#b8b8b0', ns: 1.2 }),
  bark: sway(pbr('pine_bark', { color: '#9a948c', ns: 1.4 }), 0.0011),
  deadBark: sway(pbr('pine_bark', { color: '#8a8a86', ns: 1.4 }), 0.0006),
  needles: sway(new THREE.MeshStandardMaterial({ map: TEX.branch, vertexColors: true, roughness: 0.85, side: THREE.DoubleSide, alphaTest: 0.35, alphaToCoverage: true }), 0.0011, true),
  rock: pbr('forest_ground_04', { color: '#8c9188', ns: 1.5 }),
  moss: pbr('pine_bark', { color: '#7d8a62', ns: 1.4 }),
  wood: pbr('raw_plank_wall', { color: '#a89480', ns: 1.1 }),
  woodDark: pbr('weathered_planks', { color: '#c8bcb0', ns: 1.1 }),
  floor: pbr('old_wood_floor', { color: '#d0c4b8', ns: 1.0 }),
  crate: pbr('weathered_planks', { color: '#f0dcc0', ns: 1.0 }),
  roof: new THREE.MeshStandardMaterial({ map: TEX.shingles, bumpMap: TEX.shingles, bumpScale: 3, color: '#8a8580', roughness: 0.95 }),
  stone: new THREE.MeshStandardMaterial({ map: TEX.stone, bumpMap: TEX.stone, bumpScale: 3, roughness: 0.95 }),
  concrete: new THREE.MeshStandardMaterial({ map: TEX.concrete, bumpMap: TEX.concrete, bumpScale: 2, roughness: 0.93 }),
  tin: pbr('corrugated_iron', { color: '#8e9290', metal: 0.55, rough: 1, env: 0.12, side: THREE.DoubleSide }),
  steel: new THREE.MeshStandardMaterial({ color: '#7e8589', metalness: 0.8, roughness: 0.42, envMap: envTex, envMapIntensity: 0.25 }),
  chain: new THREE.MeshStandardMaterial({ map: TEX.chain, alphaTest: 0.5, color: '#a9b0b4', metalness: 0.7, roughness: 0.45, side: THREE.DoubleSide, envMap: envTex, envMapIntensity: 0.2 }),
  olive: pbr('rusty_metal_02', { color: '#8f9a72', metal: 0.45, rough: 1, ns: 1.3, env: 0.1 }),          // painted generator steel, rusted (Poly Haven rusty_metal_02)
  rubber: new THREE.MeshStandardMaterial({ color: '#0c0c0d', roughness: 0.55 }),
  brass: new THREE.MeshStandardMaterial({ color: '#c59a45', metalness: 1, roughness: 0.3, envMap: envTex, envMapIntensity: 0.25 }),
  iron: new THREE.MeshStandardMaterial({ color: '#2a2a2a', metalness: 0.8, roughness: 0.5, envMap: envTex, envMapIntensity: 0.15 }),
  torch: new THREE.MeshStandardMaterial({ color: '#17191c', metalness: 0.75, roughness: 0.38, envMap: envTex, envMapIntensity: 0.45 }),
  glove: new THREE.MeshStandardMaterial({ color: '#1e1814', roughness: 0.62, envMap: envTex, envMapIntensity: 0.12 }),
  sleeve: new THREE.MeshStandardMaterial({ color: '#1f2526', roughness: 0.9 }),
  fuseGlass: new THREE.MeshStandardMaterial({ color: '#1b3d44', emissive: '#0b5c66', emissiveIntensity: 1.4, roughness: 0.12, metalness: 0.1, transparent: true, opacity: 0.88, envMap: envTex, envMapIntensity: 0.6 }),
  fuseCore: new THREE.MeshBasicMaterial({ color: new THREE.Color(0.35, 2.2, 2.6) }),
  fuseBand: new THREE.MeshBasicMaterial({ color: new THREE.Color(2.6, 1.15, 0.22) }),
  puddle: new THREE.MeshStandardMaterial({ color: '#0c0e0f', roughness: 0.06, metalness: 0.3, envMap: envTex, envMapIntensity: 0.18, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 }),
};
MAT.door = pbr('wood_trunk_wall', { color: '#b0a090', ns: 1.1 });
MAT.board = pbr('weathered_planks', { color: '#b0a498', ns: 1.2 });

function box(w, h, d, mat, unit = 2, seed = 0) {                         // box with world-scaled UVs
  const g = new THREE.BoxGeometry(w, h, d), uv = g.attributes.uv, dims = [[d, h], [d, h], [w, d], [w, d], [w, h], [w, h]];
  const ou = hash2(seed, 1), ov = hash2(seed, 2);
  for (let f = 0; f < 6; f++) for (let k = 0; k < 4; k++) { const i = f * 4 + k; uv.setXY(i, uv.getX(i) * dims[f][0] / unit + ou, uv.getY(i) * dims[f][1] / unit + ov); }
  const m = new THREE.Mesh(g, mat); m.castShadow = m.receiveShadow = true; return m;
}
const mesh = (geo, mat, x = 0, y = 0, z = 0, parent = null) => { const m = new THREE.Mesh(geo, mat); m.position.set(x, y, z); m.castShadow = m.receiveShadow = true; if (parent) parent.add(m); return m; };
const glowSprite = (color, size, opacity = 1) => { const s = new THREE.Sprite(new THREE.SpriteMaterial({ map: TEX.glow, color, blending: THREE.AdditiveBlending, depthWrite: false, transparent: true, opacity })); s.scale.setScalar(size); return s; };

// ------------------------------------------------------------------ sky (stars + moon) + lights
const MOON_DIR = new V3(0.15, 0.22, -1).normalize();
const SKY = new THREE.Mesh(new THREE.SphereGeometry(380, 48, 24), new THREE.ShaderMaterial({
  side: THREE.BackSide, depthWrite: false, fog: false,
  uniforms: { uTop: { value: new THREE.Color('#03090c') }, uHorizon: { value: new THREE.Color('#123139') }, uGlow: { value: new THREE.Color('#2f5d66') }, uGlowDir: { value: MOON_DIR } },
  vertexShader: 'varying vec3 vDir; void main(){ vDir = position; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
  fragmentShader: `uniform vec3 uTop, uHorizon, uGlow, uGlowDir; varying vec3 vDir;
    float hh(vec3 p){ return fract(sin(dot(p, vec3(12.9898, 78.233, 37.719))) * 43758.5453); }
    void main(){ vec3 d = normalize(vDir); float h = clamp(d.y, 0.0, 1.0);
      vec3 c = mix(uHorizon, uTop, pow(h, 0.5)); c += uGlow * pow(max(dot(d, uGlowDir), 0.0), 5.0);
      vec3 q = d * 150.0, cell = floor(q); float r = hh(cell);
      if (r > 0.982) { vec3 f = fract(q) - 0.5; float s = smoothstep(0.32, 0.0, length(f)) * (0.35 + 0.65 * (r - 0.982) / 0.018); c += vec3(0.72, 0.82, 0.92) * s * smoothstep(0.06, 0.35, d.y); }
      float md = dot(d, uGlowDir); c += vec3(0.86, 0.93, 0.96) * smoothstep(0.99962, 0.99978, md) * 1.5 + vec3(0.18, 0.3, 0.34) * pow(max(md, 0.0), 260.0);
      gl_FragColor = vec4(c, 1.0); }`,
}));
SKY.renderOrder = -10; scene.add(SKY);
const hemi = new THREE.HemisphereLight('#3b6c78', '#0a100f', 0.45); scene.add(hemi);
const moon = new THREE.DirectionalLight('#7fb4c0', 0.5); moon.position.copy(MOON_DIR).multiplyScalar(80); scene.add(moon, moon.target);
const spot = new THREE.SpotLight('#ffe8cc', 150, 0, 0.34, 0.5, 2);       // the flashlight
spot.shadow.mapSize.set(2048, 2048); spot.shadow.bias = -0.0004; spot.shadow.normalBias = 0.03; spot.shadow.camera.near = 0.15; spot.shadow.camera.far = 60;
scene.add(spot, spot.target);
function setShadows(on, size = touch ? 640 : 1024) {
  spot.castShadow = on;
  if (spot.shadow.mapSize.x !== size) { spot.shadow.map?.dispose(); spot.shadow.map = null; spot.shadow.mapSize.set(size, size); }
}
scene.fog = new THREE.FogExp2('#0f2a31', 0.05);
const world = new THREE.Group(); scene.add(world);                          // the real map (hidden in the hour-1 prototype)

// ------------------------------------------------------------------ terrain: scanned forest floor (3 PBR layers blended per vertex: litter, moss, trail mud)
{
  const g = new THREE.PlaneGeometry(210, 210, 208, 208); g.rotateX(-Math.PI / 2); g.translate(0, 0, -12);
  const p = g.attributes.position, uv = g.attributes.uv, col = new Float32Array(p.count * 3), bl = new Float32Array(p.count * 2);
  const grid = new Map(), cell = (x, z) => Math.floor(x / 3) * 4096 + Math.floor(z / 3);
  for (const t of S.TREES) { const k = cell(t.x, t.z); if (!grid.has(k)) grid.set(k, []); grid.get(k).push(t); }
  for (let i = 0; i < p.count; i++) {
    const x = p.getX(i), z = p.getZ(i); p.setY(i, gY(x, z)); uv.setXY(i, x / 2.2, -z / 2.2);
    const moss = smooth((fbm(x * 0.09, z * 0.09, 3) - 0.35) / 0.35), trail = S.trailK(x, z);
    let pad = 0; for (const q of S.PADS) pad = Math.max(pad, 1 - smooth((Math.hypot(x - q.x, z - q.z) - q.r * 0.55) / 3));
    let near = 0; for (let di = -1; di <= 1; di++) for (let dj = -1; dj <= 1; dj++) for (const t of grid.get(cell(x + di * 3, z + dj * 3)) || []) near = Math.max(near, 1 - smooth((Math.hypot(x - t.x, z - t.z) - 0.3) / 1.5));
    const mud = clamp01(trail * 0.85 + pad * 0.45) * (0.5 + 0.5 * fbm(x * 0.45 + 3, z * 0.45, 2));
    const d = lerp(1, 0.5, near * 0.85) * (0.82 + 0.36 * fbm(x * 0.05 + 11, z * 0.05, 3)) * lerp(1, 0.8, mud * 0.5);
    col.set([d, d, d], i * 3); bl.set([clamp01(Math.max(trail * 1.1, pad * 0.6)), moss], i * 2);
  }
  g.setAttribute('color', new THREE.BufferAttribute(col, 3)); g.setAttribute('aBlend', new THREE.BufferAttribute(bl, 2)); g.computeVertexNormals();
  const m = MAT.ground; m.vertexColors = true; m.customProgramCacheKey = () => 'ground3';
  const tB = './assets/tex/brown_mud_leaves_01_', tC = './assets/tex/muddy_tracks_';
  const U = { tB: { value: ldTex(tB + 'diff.jpg', true) }, tBn: { value: ldTex(tB + 'nor.jpg') }, tC: { value: ldTex(tC + 'diff.jpg', true) }, tCn: { value: ldTex(tC + 'nor.jpg') } };
  m.onBeforeCompile = (sh) => {
    Object.assign(sh.uniforms, U);
    sh.vertexShader = 'attribute vec2 aBlend;\nvarying vec2 vBlend;\n' + sh.vertexShader.replace('#include <begin_vertex>', '#include <begin_vertex>\n\tvBlend = aBlend;');
    sh.fragmentShader = `varying vec2 vBlend;
uniform sampler2D tB, tBn, tC, tCn;
float ghash( vec2 p ) { return fract( sin( dot( p, vec2( 127.1, 311.7 ) ) ) * 43758.5453 ); }
float gnoise( vec2 p ) { vec2 i = floor( p ), f = fract( p ); f = f * f * ( 3.0 - 2.0 * f ); return mix( mix( ghash( i ), ghash( i + vec2( 1, 0 ) ), f.x ), mix( ghash( i + vec2( 0, 1 ) ), ghash( i + vec2( 1, 1 ) ), f.x ), f.y ); }
` + sh.fragmentShader.replace('#include <map_fragment>', `
	vec2 gu = vMapUv;
	float gn1 = gnoise( gu * 0.9 ) * 0.6 + gnoise( gu * 2.7 ) * 0.4, gn2 = gnoise( gu * 0.6 + 17.0 ) * 0.6 + gnoise( gu * 2.1 + 5.0 ) * 0.4;
	float gwC = smoothstep( 0.3, 0.7, vBlend.x + ( gn1 - 0.5 ) * 0.55 );
	float gwB = smoothstep( 0.35, 0.75, vBlend.y + ( gn2 - 0.5 ) * 0.7 ) * ( 1.0 - gwC );
	vec3 gA = texture2D( map, gu ).rgb, gB = texture2D( tB, gu * 0.8 + vec2( 0.37, 0.11 ) ).rgb, gC = texture2D( tC, gu * 0.9 + vec2( 0.71, 0.53 ) ).rgb;
	gC = mix( gC, vec3( dot( gC, vec3( 0.333 ) ) ), 0.45 ) * vec3( 1.0, 0.97, 0.92 );
	vec3 gcol = mix( mix( gA, gB * vec3( 0.95, 1.0, 0.9 ), gwB ), gC, gwC );
	gcol *= mix( 0.72, 1.22, gnoise( gu * 0.11 + 3.0 ) ) * mix( 0.85, 1.12, dot( texture2D( map, gu * 0.083 + 0.31 ).rgb, vec3( 0.333 ) ) * 2.2 - 0.3 );
	diffuseColor.rgb *= gcol;`)
      .replace('vec3 mapN = texture2D( normalMap, vNormalMapUv ).xyz * 2.0 - 1.0;', `vec3 mapN = texture2D( normalMap, vNormalMapUv ).xyz;
	mapN = mix( mapN, texture2D( tBn, vNormalMapUv * 0.8 + vec2( 0.37, 0.11 ) ).xyz, gwB );
	mapN = mix( mapN, texture2D( tCn, vNormalMapUv * 0.9 + vec2( 0.71, 0.53 ) ).xyz, gwC );
	mapN = mapN * 2.0 - 1.0;`);
  };
  const gm = new THREE.Mesh(g, m); gm.receiveShadow = true; world.add(gm);
}

// ------------------------------------------------------------------ trees: real conifers (whorls of drooping branch cards on a flared bark trunk) + dead pines
function coniferGeometry(seed) {
  const r = mulberry32(seed * 977 + 5), H = 16 + r() * 3;
  const trunk = new THREE.CylinderGeometry(0.05, 0.34, H, 12, 14); trunk.translate(0, H / 2, 0);
  const tp = trunk.attributes.position, tuv = trunk.attributes.uv;
  for (let i = 0; i < tp.count; i++) {
    const x = tp.getX(i), y = tp.getY(i), z = tp.getZ(i), k = (1 + 0.6 * Math.exp(-y / 0.5)) * (1 + 0.06 * Math.sin(y * 1.7 + Math.atan2(z, x) * 3)), lean = Math.sin(y * 0.35 + seed) * 0.08 * (y / H);
    tp.setXYZ(i, x * k + lean, y, z * k); tuv.setXY(i, tuv.getX(i) * 2, tuv.getY(i) * H / 1.6);
  }
  trunk.computeVertexNormals();
  const P = [], N = [], C = [], UV = [], I = [], up = new V3(0, 1, 0), tmp = new V3();
  const card = (p0, p1, p2, side, W, nrm, ao0, ao1) => {               // 3 rows x 2 verts; v runs base -> tip
    const b = P.length / 3;
    [[p0, 0, ao0], [p1, 0.5, lerp(ao0, ao1, 0.6)], [p2, 1, ao1]].forEach(([q, v, ao]) => {
      for (const sd of [-1, 1]) { tmp.copy(q).addScaledVector(side, (sd * W) / 2); P.push(tmp.x, tmp.y, tmp.z); N.push(nrm.x, nrm.y, nrm.z); C.push(ao, ao, ao); UV.push(sd < 0 ? 0 : 1, v); }
    });
    I.push(b, b + 1, b + 2, b + 1, b + 3, b + 2, b + 2, b + 3, b + 4, b + 3, b + 5, b + 4);
  };
  const branch = (y, a, el, L, droop, shade, rad) => {
    const dir = new V3(Math.cos(el) * Math.cos(a), Math.sin(el), Math.cos(el) * Math.sin(a)), hz = new V3(Math.cos(a), 0, Math.sin(a));
    const p0 = new V3(hz.x * rad, y, hz.z * rad), p1 = p0.clone().addScaledVector(dir, L * 0.5).add(new V3(0, -droop * 0.3, 0)), p2 = p0.clone().addScaledVector(dir, L).add(new V3(0, -droop, 0));
    const W = Math.max(0.45, L * 0.62), s1 = new V3().crossVectors(dir, up).normalize(), ax = p2.clone().sub(p0).normalize();
    const nrm = hz.clone().multiplyScalar(0.55).add(new V3(0, 0.75, 0)).normalize();
    card(p0, p1, p2, s1, W, nrm, 0.35 * shade, shade);
    const s2 = s1.clone().multiplyScalar(Math.cos(1.05)).add(new V3().crossVectors(ax, s1).multiplyScalar(Math.sin(1.05)));
    card(p0, p1, p2, s2, W * 0.85, nrm, 0.3 * shade, shade * 0.92);
  };
  let y = 2.4 + r() * 1.2;
  while (y < H - 0.3) {
    const k = clamp01((y - 2.4) / (H - 2.7)), nb = 5 + ((r() * 3) | 0), ph = r() * 6.28, rad = 0.3 * (1 - k * 0.85);
    const shade = lerp(0.55, 1.0, Math.pow(k, 0.7)) * (0.85 + r() * 0.25);
    for (let j = 0; j < nb; j++) {
      const L = lerp(3.2, 0.25, Math.pow(k, 0.9)) * (0.8 + r() * 0.4);
      if (r() < 0.08 && k < 0.6) continue;                                // a missing branch now and then breaks the silhouette
      branch(y + (r() - 0.5) * 0.15, ph + (j / nb) * 6.283 + (r() - 0.5) * 0.5, lerp(-0.25, 0.35, k) + (r() - 0.5) * 0.2, L, L * lerp(0.35, 0.05, k), shade, rad);
    }
    if (k > 0.05) { const L = lerp(1.1, 0.3, k); branch(y + 0.2, r() * 6.28, 0.9, L, 0, shade * 0.8, rad); }
    y += 0.5 + r() * 0.25;
  }
  branch(H - 0.9, r() * 6.28, 1.45, 1.4, 0, 1, 0.02); branch(H - 0.9, r() * 6.28, 1.45, 1.3, 0, 1, 0.02);
  const crown = new THREE.BufferGeometry();
  crown.setAttribute('position', new THREE.Float32BufferAttribute(P, 3)); crown.setAttribute('normal', new THREE.Float32BufferAttribute(N, 3));
  crown.setAttribute('color', new THREE.Float32BufferAttribute(C, 3)); crown.setAttribute('uv', new THREE.Float32BufferAttribute(UV, 2)); crown.setIndex(I);
  crown.computeBoundingBox(); crown.computeBoundingSphere();
  return { trunk, crown };
}
function deadGeometry(seed) {                                               // snapped dead pine with bare upward branches
  const r = mulberry32(seed), parts = [], Ht = 8.5 + r() * 4;
  const trunk = new THREE.CylinderGeometry(0.06, 0.3, Ht, 9, 6); trunk.translate(0, Ht / 2, 0);
  const tp = trunk.attributes.position, tuv = trunk.attributes.uv; for (let i = 0; i < tp.count; i++) { const y = tp.getY(i); tp.setX(i, tp.getX(i) + Math.sin(y * 0.7 + seed) * 0.05 * y / Ht); tuv.setXY(i, tuv.getX(i) * 2, tuv.getY(i) * Ht / 1.6); }
  trunk.computeVertexNormals(); parts.push(trunk);
  for (let i = 0; i < 18; i++) {
    const y = 1.8 + r() * (Ht - 2.2), L = lerp(1.7, 0.4, (y - 1.8) / (Ht - 1.8)) * (0.5 + r() * 0.7), up = 0.3 + r() * 0.7;
    const b = new THREE.CylinderGeometry(0.01, 0.045, L, 5); b.translate(0, L / 2, 0); b.rotateZ(-(Math.PI / 2 - up)); b.rotateY(r() * 6.28); b.translate(0, y, 0); parts.push(b);
  }
  return mergeGeometries(parts);
}
function patches(items, xOf, zOf) {
  const cells = new Map();
  for (const item of items) {
    const key = `${Math.floor(xOf(item) / 17)},${Math.floor(zOf(item) / 17)}`;
    if (!cells.has(key)) cells.set(key, []);
    cells.get(key).push(item);
  }
  return cells.values();
}

const forestBatches = [];
function addForestBatch(mesh, range) {
  mesh.computeBoundingSphere();
  forestBatches.push({ mesh, range: range + mesh.boundingSphere.radius });
  world.add(mesh);
}

function cullForest() {
  for (const { mesh, range } of forestBatches) {
    const { x, z } = mesh.boundingSphere.center;
    mesh.visible = (x - camera.position.x) ** 2 + (z - camera.position.z) ** 2 < range * range;
  }
}

const TREE_GEO = [coniferGeometry(1), coniferGeometry(2), coniferGeometry(3)], DEAD_GEO = deadGeometry(9);
{
  const m4 = new THREE.Matrix4(), q = new THREE.Quaternion(), up = new V3(0, 1, 0);
  const routes = Object.values(S.ROUTE), routeD = (t) => Math.min(...routes.map((p) => S.polyDist(t.x, t.z, p)));
  const put = (im, list, reach) => { list.forEach((t, i) => { const sx = Math.min(t.s, Math.max(0.3, (routeD(t) - 1.2) / reach)); im.setMatrixAt(i, m4.compose(new V3(t.x, t.y, t.z), q.setFromAxisAngle(up, t.rot), new V3(sx, t.s * (0.95 + hash2(i, 7) * 0.2), sx))); }); im.castShadow = im.receiveShadow = true; addForestBatch(im, 61); };
  for (const group of patches(S.TREES, (t) => t.x, (t) => t.z)) {
    TREE_GEO.forEach((geo, v) => {
      const list = group.filter((t) => t.v === v);
      if (!list.length) return;
      put(new THREE.InstancedMesh(geo.trunk, MAT.bark, list.length), list, 4.4);
      put(new THREE.InstancedMesh(geo.crown, MAT.needles, list.length), list, 4.4);
    });
    const dead = group.filter((t) => t.v === 3);
    if (dead.length) put(new THREE.InstancedMesh(DEAD_GEO, MAT.deadBark, dead.length), dead, 1.9);
  }
}

// ------------------------------------------------------------------ clutter (kept off every route the player or the Wendigo uses)
const ALL_PATHS = [...Object.values(S.ROUTE), ...Object.values(S.MON_ROUTES), ...Object.values(S.TRAILS), [[3.86, -1.95], [3.86, -0.6]]];
const clearOf = (x, z, d) => ALL_PATHS.every((p) => S.polyDist(x, z, p) >= d);
const offLimits = (x, z) => (Math.abs(x) < 4.6 && z > -5.2 && z < 7.2) || Math.hypot(x - S.SHED.x, z - S.SHED.z) < 4.6 || Math.hypot(x - S.TOWER.x, z - S.TOWER.z) < 2.6
  || Math.hypot(x - S.GEN.x, z - S.GEN.z) < 4.2 || Math.hypot(x - S.GEN.mast[0], z - S.GEN.mast[1]) < 1.2 || Math.abs(z - S.GATE.z) < 1.3 || (x > S.LOG3.x0 - 1.5 && x < S.LOG3.x1 + 1.5 && Math.abs(z - S.LOG3.z) < 2.2)
  || Math.hypot(x - S.BOULDER.x, z - S.BOULDER.z) < 2.4 || S.TREES.some((t) => (t.x - x) ** 2 + (t.z - z) ** 2 < 0.8);
{
  const r = mulberry32(4242), m4 = new THREE.Matrix4(), q = new THREE.Quaternion();
  const saps = []; for (let i = 0; saps.length < 170 && i < 9000; i++) { const x = (r() * 2 - 1) * 46, z = -60 + r() * 98; if (offLimits(x, z) || !clearOf(x, z, 1.5)) continue; saps.push([x, z, 0.06 + r() * 0.08, r() * 6]); }
  for (const [geom, mat] of [[TREE_GEO[0].trunk, MAT.bark], [TREE_GEO[0].crown, MAT.needles]]) {
    const im = new THREE.InstancedMesh(geom, mat, saps.length); im.castShadow = im.receiveShadow = true;
    saps.forEach(([x, z, s, a], i) => im.setMatrixAt(i, m4.compose(new V3(x, gY(x, z) - 0.05, z), q.setFromAxisAngle(new V3(0, 1, 0), a), new V3(s, s, s)))); world.add(im);
  }
}

// ------------------------------------------------------------------ fuses (glowing cartridges with a pulsing beacon)
function makeFuse() {
  const g = new THREE.Group(), along = (m) => { m.rotation.z = Math.PI / 2; g.add(m); return m; };
  along(new THREE.Mesh(new THREE.CylinderGeometry(0.03, 0.03, 0.15, 18), MAT.fuseGlass));
  along(new THREE.Mesh(new THREE.CylinderGeometry(0.011, 0.011, 0.135, 8), MAT.fuseCore));
  for (const sd of [-1, 1]) {
    along(new THREE.Mesh(new THREE.CylinderGeometry(0.034, 0.034, 0.038, 18), MAT.brass)).position.x = sd * 0.092;
    along(new THREE.Mesh(new THREE.CylinderGeometry(0.0315, 0.0315, 0.012, 18), MAT.fuseBand)).position.x = sd * 0.062;
    along(new THREE.Mesh(new THREE.CylinderGeometry(0.012, 0.012, 0.02, 8), MAT.brass)).position.x = sd * 0.12;
  }
  g.traverse((o) => { if (o.isMesh) o.castShadow = true; });
  return g;
}
const FUSES = {};
function placeFuse(n, x, y, z, rotY = 0) {
  const g = makeFuse(); g.position.set(x, y, z); g.rotation.y = rotY; world.add(g);
  const beacon = glowSprite(new THREE.Color(1.0, 0.62, 0.22), 0.55, 0.8); beacon.position.set(x, y + 0.12, z); world.add(beacon);
  const light = new THREE.PointLight('#ffb35a', 0.6, 4.5, 2); light.position.set(x, y + 0.18, z); world.add(light);
  FUSES[n] = { g, beacon, light, rest: new V3(x, y, z) };
}

// ------------------------------------------------------------------ hinged plank door (pivot on the hinge, brass lever handle on both faces)
function makeDoor(width, height) {
  const pivot = new THREE.Group(), leaf = new THREE.Group(); pivot.add(leaf);
  const n = 4, pw = width / n;
  for (let i = 0; i < n; i++) { const b = box(pw - 0.005, height - 0.02, 0.05, MAT.door, 2, 40 + i + width * 10); b.position.set(pw / 2 + i * pw, height / 2, 0); leaf.add(b); }
  for (const y of [0.35, height - 0.45]) { const b = box(width - 0.02, 0.14, 0.035, MAT.door, 2, 50 + y); b.position.set(width / 2, y, -0.042); leaf.add(b); }
  const brace = box(Math.hypot(width - 0.1, height - 0.95), 0.13, 0.03, MAT.door, 2, 60); brace.position.set(width / 2, height / 2 - 0.05, -0.042); brace.rotation.z = Math.atan2(height - 0.95, width - 0.1); leaf.add(brace);
  const handles = [], hx = width - 0.15;
  for (const side of [-1, 1]) {
    const hz = side * 0.034;
    const plate = new THREE.Mesh(new THREE.BoxGeometry(0.055, 0.2, 0.012), MAT.brass); plate.position.set(hx, 1.0, hz + side * 0.006); leaf.add(plate);
    const key = new THREE.Mesh(new THREE.CylinderGeometry(0.007, 0.007, 0.014, 8), MAT.iron); key.rotation.x = Math.PI / 2; key.position.set(hx, 0.94, hz + side * 0.008); leaf.add(key);
    const hp = new THREE.Group(); hp.position.set(hx, 1.045, hz + side * 0.02); leaf.add(hp);
    const rose = new THREE.Mesh(new THREE.CylinderGeometry(0.022, 0.022, 0.03, 16), MAT.brass); rose.rotation.x = Math.PI / 2; hp.add(rose);
    const lever = new THREE.Mesh(new THREE.CapsuleGeometry(0.011, 0.11, 4, 10), MAT.brass); lever.rotation.z = Math.PI / 2; lever.position.set(-0.065, 0, side * 0.022); hp.add(lever);
    const tip = new THREE.Mesh(new THREE.SphereGeometry(0.016, 12, 8), MAT.brass); tip.position.set(-0.125, -0.004, side * 0.022); hp.add(tip);
    hp.traverse((o) => { o.castShadow = true; }); handles.push(hp);
  }
  leaf.traverse((o) => { if (o.isMesh) o.castShadow = o.receiveShadow = true; });
  return { pivot, handles };
}
function makeLantern(lit = true) {                                          // brass oil lantern (flame + warm point light)
  const lan = new THREE.Group();
  mesh(new THREE.CylinderGeometry(0.07, 0.08, 0.03, 16), MAT.brass, 0, -0.12, 0, lan);
  mesh(new THREE.ConeGeometry(0.085, 0.08, 16), MAT.brass, 0, 0.12, 0, lan);
  mesh(new THREE.TorusGeometry(0.035, 0.005, 6, 16), MAT.brass, 0, 0.18, 0, lan);
  for (let i = 0; i < 4; i++) { const a = i * Math.PI / 2 + Math.PI / 4; mesh(new THREE.CylinderGeometry(0.006, 0.006, 0.22, 6), MAT.brass, Math.cos(a) * 0.065, 0, Math.sin(a) * 0.065, lan); }
  lan.add(new THREE.Mesh(new THREE.CylinderGeometry(0.06, 0.06, 0.2, 16, 1, true), new THREE.MeshBasicMaterial({ color: lit ? new THREE.Color(0.9, 0.5, 0.18) : new THREE.Color(0.12, 0.1, 0.08), transparent: true, opacity: 0.35, side: THREE.DoubleSide, depthWrite: false })));
  const flame = new THREE.Mesh(new THREE.SphereGeometry(0.018, 12, 8), new THREE.MeshBasicMaterial({ color: new THREE.Color(6, 2.6, 0.7) })); flame.scale.y = 2.0; flame.position.y = -0.04; flame.visible = lit; lan.add(flame);
  return { lan, flame };
}

// ------------------------------------------------------------------ the cabin (z = 0): front door + back escape door, boarded windows, lantern, workbench
const CABIN = {};
{
  const { W: w, D: d, H: h, F, T } = S.CAB, g = new THREE.Group(); g.position.set(0, S.CAB_Y, 0); world.add(g);
  let sd = 1; const add = (m, x, y, z, parent = g) => { m.position.set(x, y, z); parent.add(m); return m; };
  const B = (bw, bh, bd, mat, x, y, z, unit = 2) => add(box(bw, bh, bd, mat, unit, sd++), x, y, z);
  const hx = w / 2, hz = d / 2;
  B(w + 0.3, F + 0.09, d + 0.3, MAT.stone, 0, (F - 0.06 - 0.15) / 2, 0, 1.2);         // stone foundation, top F - 0.06
  B(w - 0.02, 0.08, d - 0.02, MAT.floor, 0, F - 0.04, 0, 2.4);                          // floor, top = F
  B(T, h, d, MAT.wood, -hx + T / 2, F + h / 2, 0);                                      // west wall
  const ex = hx - T / 2, wz0 = -1.2, wz1 = 0.0, wy0 = 1.05, wy1 = 2.25;                // east wall with the window gap
  B(T, h, hz + wz0, MAT.wood, ex, F + h / 2, (-hz + wz0) / 2); B(T, h, hz - wz1, MAT.wood, ex, F + h / 2, (wz1 + hz) / 2);
  B(T, wy0, wz1 - wz0, MAT.wood, ex, F + wy0 / 2, (wz0 + wz1) / 2); B(T, h - wy1, wz1 - wz0, MAT.wood, ex, F + (wy1 + h) / 2, (wz0 + wz1) / 2);
  const wallX = (x0, x1, y0, y1, z) => B(x1 - x0, y1 - y0, T, MAT.wood, (x0 + x1) / 2, F + (y0 + y1) / 2, z);
  const fz = hz - T / 2, dg = S.CAB.doorHalf, dh = S.CAB.doorH;                         // front wall: door + window x 1.4..2.3
  wallX(-hx, -dg, 0, h, fz); wallX(dg, 1.4, 0, h, fz); wallX(2.3, hx, 0, h, fz); wallX(-dg, dg, dh, h, fz); wallX(1.4, 2.3, 0, 1.0, fz); wallX(1.4, 2.3, 1.9, h, fz);
  const bz = -hz + T / 2, bg = S.CAB.backHalf, bh = S.CAB.backH;                        // back wall: escape door
  wallX(-hx, -bg, 0, h, bz); wallX(bg, hx, 0, h, bz); wallX(-bg, bg, bh, h, bz);
  for (const [z, half, top] of [[fz, dg, dh], [bz, bg, bh]]) {                          // door frames
    for (const sx of [-1, 1]) B(0.1, top, T + 0.06, MAT.woodDark, sx * (half + 0.05), F + top / 2, z);
    B(half * 2 + 0.2, 0.12, T + 0.06, MAT.woodDark, 0, F + top + 0.06, z);
  }
  const boards = (list) => list.forEach(([bw, bhh, bd, x, y, z, rx, rz]) => { const b = B(bw, bhh, bd, MAT.board, x, y, z); b.rotation.set(rx, 0, rz); });
  boards([[0.04, 0.17, 1.55, hx + 0.03, F + 1.17, -0.6, 0.05, 0], [0.04, 0.16, 1.5, hx + 0.035, F + 1.47, -0.62, -0.06, 0], [0.04, 0.18, 1.6, hx + 0.03, F + 1.82, -0.58, 0.08, 0], [0.04, 0.15, 1.45, hx + 0.035, F + 2.14, -0.6, -0.04, 0]]);   // east window
  boards([[1.15, 0.17, 0.04, 1.85, F + 1.12, hz + 0.03, 0, 0.06], [1.1, 0.16, 0.04, 1.85, F + 1.46, hz + 0.035, 0, -0.08], [1.2, 0.17, 0.04, 1.85, F + 1.79, hz + 0.03, 0, 0.04]]);    // front window
  // gable roof (ridge along z) + gable ends + tie beams
  const rise = 1.5, half = hx + 0.45, slab = Math.hypot(half, rise) + 0.1, ang = Math.atan2(rise, half);
  for (const sx of [-1, 1]) { const m = B(slab, 0.12, d + 1.0, MAT.roof, sx * half / 2, F + h + rise / 2 + 0.06, 0.2, 1.5); m.rotation.z = -sx * ang; }
  const tri = new THREE.Shape([new THREE.Vector2(-hx, 0), new THREE.Vector2(hx, 0), new THREE.Vector2(0, rise)]);
  for (const z of [hz - T, -hz]) { const tg = new THREE.ExtrudeGeometry(tri, { depth: T, bevelEnabled: false }); const uv = tg.attributes.uv; for (let i = 0; i < uv.count; i++) uv.setXY(i, uv.getX(i) / 2, uv.getY(i) / 2); add(mesh(tg, MAT.wood), 0, F + h, z); }
  for (const z of [-2.3, -1.0, 1.0, 2.4]) B(w - 0.2, 0.16, 0.14, MAT.woodDark, 0, F + h - 0.1, z);
  B(0.14, 0.18, d - 0.2, MAT.woodDark, 0, F + h + rise - 0.2, 0);                       // ridge beam
  // porch deck, posts, rails, roof, steps, back step
  B(w + 0.7, 0.1, 2.15, MAT.woodDark, 0, F - 0.05, hz + 1.075);
  for (const sx of [-1, 1]) { B(0.16, h + 0.2, 0.16, MAT.woodDark, sx * 3.2, F + (h + 0.2) / 2, 5.45); B(2.15, 0.08, 0.08, MAT.woodDark, sx * 2.06, F + 0.92, 5.45); B(0.06, 0.9, 0.06, MAT.woodDark, sx * 1.0, F + 0.45, 5.45); }
  B(0.08, 0.08, 1.9, MAT.woodDark, -3.2, F + 0.92, 4.5);                               // west side rail (the east end stays open)
  const pr = B(w + 1.0, 0.1, 2.5, MAT.roof, 0, F + h + 0.25, hz + 1.15, 1.5); pr.rotation.x = 0.16;
  B(1.7, 0.12, 0.32, MAT.woodDark, 0, F - 0.21, 5.81); B(1.7, 0.12, 0.32, MAT.woodDark, 0, F - 0.36, 6.11);
  for (const sx of [-1, 1]) B(0.08, 0.5, 0.75, MAT.woodDark, sx * 0.86, F - 0.3, 5.95);
  B(1.7, 0.12, 0.9, MAT.woodDark, 0, F - 0.28, -4.05);                                   // back step
  // interior: workbench + pegboard + vise, shelf + jars, rug, cot, table, chair
  B(0.56, 0.07, 2.2, MAT.woodDark, -2.55, F + 0.865, -0.5);
  for (const [x, z] of [[-2.78, -1.55], [-2.34, -1.55], [-2.78, 0.55], [-2.34, 0.55]]) B(0.07, 0.83, 0.07, MAT.woodDark, x, F + 0.415, z);
  B(0.5, 0.04, 2.0, MAT.woodDark, -2.55, F + 0.25, -0.5);
  B(0.03, 0.9, 2.0, MAT.crate, -hx + T + 0.02, F + 1.55, -0.5);
  for (let i = 0; i < 6; i++) B(0.03, 0.05 + hash2(i, 4) * 0.25, 0.04 + hash2(i, 5) * 0.06, i % 2 ? MAT.iron : MAT.woodDark, -hx + T + 0.05, F + 1.5 + hash2(i, 6) * 0.3, -1.3 + i * 0.3);
  B(0.14, 0.1, 0.12, MAT.iron, -2.55, F + 0.95, 0.35); B(0.08, 0.06, 0.2, MAT.iron, -2.5, F + 0.99, 0.35);
  mesh(new THREE.CylinderGeometry(0.05, 0.055, 0.16, 14), MAT.olive, -2.62, F + 0.98, -1.25, g);
  B(1.6, 0.04, 0.28, MAT.woodDark, 1.9, F + 1.55, -hz + T + 0.15);
  for (let i = 0; i < 6; i++) { const jh = 0.13 + hash2(i, 9) * 0.1; mesh(new THREE.CylinderGeometry(0.045, 0.05, jh, 12), new THREE.MeshStandardMaterial({ color: new THREE.Color().setHSL(0.1 + hash2(i, 3) * 0.2, 0.25, 0.16), roughness: 0.5 }), 1.3 + i * 0.24, F + 1.57 + jh / 2, -hz + T + 0.15, g); }
  const rugTex = paint(256, 21, (gg, s, r) => { gg.fillStyle = '#3d1612'; gg.fillRect(0, 0, s, s); gg.strokeStyle = '#7a5a2e'; gg.lineWidth = 6; gg.strokeRect(14, 14, s - 28, s - 28); gg.strokeStyle = '#1c0b09'; gg.lineWidth = 3; gg.strokeRect(30, 30, s - 60, s - 60);
    for (let i = 0; i < 400; i++) dot(gg, r() * s, r() * s, 1 + r() * 2, 'rgba(10,5,4,0.4)'); });
  const rug = add(new THREE.Mesh(new THREE.PlaneGeometry(1.5, 2.3), new THREE.MeshStandardMaterial({ map: rugTex, roughness: 1 })), 0.3, F + 0.006, 0.6); rug.rotation.x = -Math.PI / 2; rug.receiveShadow = true;
  const cot = [B(0.8, 0.3, 2.0, MAT.woodDark, 2.42, F + 0.15, 1.8), B(0.74, 0.12, 1.9, new THREE.MeshStandardMaterial({ color: '#4a5240', roughness: 1 }), 2.42, F + 0.36, 1.8), B(0.76, 0.06, 0.9, new THREE.MeshStandardMaterial({ color: '#6e4636', roughness: 1 }), 2.42, F + 0.44, 2.2)];
  B(0.8, 0.05, 0.8, MAT.woodDark, -2.15, F + 0.76, 2.45); for (const [x, z] of [[-2.5, 2.1], [-1.8, 2.1], [-2.5, 2.8], [-1.8, 2.8]]) B(0.05, 0.74, 0.05, MAT.woodDark, x, F + 0.37, z);
  B(0.42, 0.05, 0.42, MAT.woodDark, -1.45, F + 0.45, 2.2); B(0.42, 0.5, 0.05, MAT.woodDark, -1.45, F + 0.72, 2.42);
  mesh(new THREE.CylinderGeometry(0.03, 0.035, 0.12, 10), new THREE.MeshStandardMaterial({ color: '#d8cfb8', roughness: 0.8 }), -2.2, F + 0.84, 2.5, g);
  // hanging oil lantern on a chain from the tie beam at z = -1
  const { lan, flame } = makeLantern(true); add(lan, 1.4, F + 2.15, -1.0);
  const chain = mesh(new THREE.CylinderGeometry(0.006, 0.006, h - 0.18 - 2.35, 6), MAT.iron, 1.4, F + (h - 0.18 + 2.35) / 2, -1.0, g); chain.castShadow = false;
  const lanLight = new THREE.PointLight('#ff9a3c', 55, 12, 2); lanLight.position.set(1.4, F + 2.12, -1.0); g.add(lanLight);
  const candle = new THREE.PointLight('#ffae5a', 6, 5, 2); candle.position.set(-2.2, F + 1.0, 2.5); g.add(candle);
  // v4: cold moonlight shafts through the east + front window boards (only lit while the camera is inside)
  const moonSpots = [[[7.6, F + 4.4, -0.75], [0.2, F, -0.45]], [[2.2, F + 3.9, 8.6], [1.6, F, 1.2]]].map(([p, q]) => {
    const l = new THREE.SpotLight('#86aee6', 0, 16, 0.2, 0.25, 2); l.position.set(...p); l.target.position.set(...q);
    l.castShadow = true; l.shadow.mapSize.set(1024, 1024); l.shadow.bias = -0.0006; l.shadow.normalBias = 0.02; l.shadow.camera.near = 0.5; l.shadow.camera.far = 16;
    g.add(l, l.target); l.visible = false; return l; });
  // the doors
  const front = makeDoor(1.1, 2.5); add(front.pivot, -dg, F, fz);
  const back = makeDoor(1.0, 2.36); add(back.pivot, -bg, F, bz);
  // pale moonlight behind the east window gaps (only drawn while the camera is inside)
  const moonPlane = add(new THREE.Mesh(new THREE.PlaneGeometry(2.6, 2.2), new THREE.MeshBasicMaterial({ color: new THREE.Color(0.2, 0.32, 0.4), fog: false })), 5.4, F + 1.6, -0.6); moonPlane.rotation.y = -Math.PI / 2;
  Object.assign(CABIN, { group: g, front, back, lanLight, flame, lan, moonPlane, cot, candle, F, moonSpots });
}
placeFuse(1, S.FUSE_POS[1][0], S.FLOOR_Y + 0.935, S.FUSE_POS[1][1], 0.35);

// ------------------------------------------------------------------ gate (z = 32): chain-link double gate, beacon, sign, control box, fence line
const GATE = {};
{
  const z = S.GATE.z, g0 = gY(0, z), g = new THREE.Group(); world.add(g);
  const pipe = (x0, y0, z0, x1, y1, z1, r = 0.028, mat = MAT.steel, parent = g) => {
    const a = new V3(x0, y0, z0), b = new V3(x1, y1, z1), m = mesh(new THREE.CylinderGeometry(r, r, a.distanceTo(b), 10), mat, 0, 0, 0, parent);
    m.position.copy(a).add(b).multiplyScalar(0.5); m.quaternion.setFromUnitVectors(new V3(0, 1, 0), b.clone().sub(a).normalize()); return m;
  };
  for (const sx of [-1, 1]) pipe(sx * 2.35, gY(sx * 2.35, z) - 0.3, z, sx * 2.35, g0 + 3.05, z, 0.07);
  pipe(-2.42, g0 + 2.95, z, 2.42, g0 + 2.95, z, 0.05);
  const chainPanel = (wd, ht, parent, x, y, zz) => { const pg = new THREE.PlaneGeometry(wd, ht), uv = pg.attributes.uv; for (let i = 0; i < uv.count; i++) uv.setXY(i, uv.getX(i) * wd / 0.22, uv.getY(i) * ht / 0.22); const m = mesh(pg, MAT.chain, x, y, zz, parent); return m; };
  GATE.leaves = [];
  for (const sx of [-1, 1]) {                                               // hinge at x = sx*2.2, leaf runs toward the centre
    const hinge = new THREE.Group(); hinge.position.set(sx * 2.22, g0, z); g.add(hinge);
    const L = 2.18, xin = -sx * L;
    pipe(0, 0.12, 0, xin, 0.12, 0, 0.026, MAT.steel, hinge); pipe(0, 2.05, 0, xin, 2.05, 0, 0.026, MAT.steel, hinge);
    pipe(0, 0.12, 0, 0, 2.05, 0, 0.03, MAT.steel, hinge); pipe(xin, 0.12, 0, xin, 2.05, 0, 0.026, MAT.steel, hinge); pipe(0, 0.15, 0, xin, 2.0, 0, 0.018, MAT.steel, hinge);
    chainPanel(L - 0.05, 1.9, hinge, xin / 2, 1.085, 0);
    const lockBox = box(0.08, 0.22, 0.12, MAT.iron, 1, 70 + sx); lockBox.position.set(xin + sx * 0.05, 1.1, 0.02); hinge.add(lockBox);
    GATE.leaves.push({ hinge, sx });
  }
  const signTex = (txt, col) => { const c = document.createElement('canvas'); c.width = 512; c.height = 150; const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace; t.userData = { c, txt, col }; return t; };
  GATE.texOff = signTex('NO POWER', '#e8453a'); GATE.texOn = signTex('GATE OPEN', '#3fe07a');
  GATE.signMat = new THREE.MeshBasicMaterial({ map: GATE.texOff, toneMapped: false });
  for (const [dz, ry] of [[0.035, 0], [-0.035, Math.PI]]) { const s = mesh(new THREE.PlaneGeometry(1.25, 0.37), GATE.signMat, 0, g0 + 2.6, z + dz, g); s.rotation.y = ry; s.castShadow = false; }
  mesh(new THREE.BoxGeometry(1.3, 0.42, 0.05), MAT.iron, 0, g0 + 2.6, z, g);
  pipe(-0.5, g0 + 2.81, z, -0.5, g0 + 2.95, z, 0.012); pipe(0.5, g0 + 2.81, z, 0.5, g0 + 2.95, z, 0.012);
  mesh(new THREE.CylinderGeometry(0.09, 0.1, 0.06, 16), MAT.iron, 0.9, g0 + 3.03, z, g);
  GATE.beaconMat = new THREE.MeshBasicMaterial({ color: new THREE.Color(2, 0.1, 0.05), transparent: true, opacity: 0.95 });
  GATE.beacon = mesh(new THREE.SphereGeometry(0.085, 18, 12, 0, Math.PI * 2, 0, Math.PI / 2), GATE.beaconMat, 0.9, g0 + 3.06, z, g); GATE.beacon.castShadow = false;
  GATE.beaconGlow = glowSprite(new THREE.Color(1, 0.1, 0.05), 1.3, 0.9); GATE.beaconGlow.position.set(0.9, g0 + 3.12, z); g.add(GATE.beaconGlow);
  GATE.beaconLight = new THREE.PointLight('#ff2a1a', 2, 12, 2); GATE.beaconLight.position.set(0.9, g0 + 3.25, z + 0.1); g.add(GATE.beaconLight);
  const cbY = gY(2.75, 31.75);                                              // control box on its post (the cable runs into it)
  pipe(2.75, cbY - 0.2, 31.9, 2.75, cbY + 1.0, 31.9, 0.035);
  mesh(new THREE.BoxGeometry(0.42, 0.55, 0.22), MAT.steel, 2.75, cbY + 1.0, 31.75, g);
  GATE.ledMat = new THREE.MeshBasicMaterial({ color: new THREE.Color(2.5, 0.15, 0.1) }); mesh(new THREE.SphereGeometry(0.018, 10, 8), GATE.ledMat, 2.68, cbY + 1.16, 31.63, g);
  // fence: posts every 3 m, chain-link panels, top rail, three barbed strands (merged geometry)
  const posts = [], rails = [], panels = [];
  const addXform = (arr, geo, pos, quat) => { geo.applyQuaternion(quat); geo.translate(pos.x, pos.y, pos.z); arr.push(geo); };
  for (const sx of [-1, 1]) for (let x = 2.5; x <= 58; x += 3) {
    const xa = sx * x, xb = sx * Math.min(58, x + 3), ya = gY(xa, z), yb = gY(xb, z);
    posts.push(new THREE.CylinderGeometry(0.04, 0.045, 2.5, 8).translate(xa, ya + 0.95, z));
    if (x + 3 > 58.5) continue;
    const pg = new THREE.PlaneGeometry(3, 2.0), uv = pg.attributes.uv; for (let i = 0; i < uv.count; i++) uv.setXY(i, uv.getX(i) * 3 / 0.22, uv.getY(i) * 2 / 0.22);
    const p = pg.attributes.position; for (let i = 0; i < p.count; i++) { const k = (p.getX(i) + 1.5) / 3; p.setY(i, p.getY(i) + lerp(ya, yb, sx > 0 ? k : 1 - k) + 1.08); }
    pg.translate((xa + xb) / 2, 0, z); panels.push(pg);
    for (const hgt of [2.12, 2.24, 2.34]) { const a = new V3(xa, ya + hgt, z), b = new V3(xb, yb + hgt, z), cg = new THREE.CylinderGeometry(hgt > 2.2 ? 0.006 : 0.02, hgt > 2.2 ? 0.006 : 0.02, a.distanceTo(b), 5); addXform(rails, cg, a.clone().add(b).multiplyScalar(0.5), new THREE.Quaternion().setFromUnitVectors(new V3(0, 1, 0), b.clone().sub(a).normalize())); }
  }
  for (const [arr, mat] of [[posts, MAT.steel], [rails, MAT.steel], [panels, MAT.chain]]) { const m = new THREE.Mesh(mergeGeometries(arr), mat); m.castShadow = m.receiveShadow = true; g.add(m); }
}
function drawSigns() {                                                       // after the SF Pro face has loaded
  for (const t of [GATE.texOff, GATE.texOn]) {
    const { c, txt, col } = t.userData, g = c.getContext('2d');
    g.fillStyle = '#121212'; g.fillRect(0, 0, c.width, c.height); g.strokeStyle = col; g.lineWidth = 6; g.strokeRect(8, 8, c.width - 16, c.height - 16);
    g.fillStyle = col; g.font = '800 78px "SF Pro"'; g.textAlign = 'center'; g.textBaseline = 'middle'; g.fillText(txt, c.width / 2, c.height / 2 + 4); t.needsUpdate = true;
  }
}

// ------------------------------------------------------------------ the black power cable: gate box -> trail -> porch -> stapled along the foundation -> generator
{
  const pts = S.smoothPath(S.CABLE, 0.25).map(([x, z]) => {
    if (Math.abs(x) > 2.9 && Math.abs(x) < 3.45 && z > -3.65 && z < 3.6) return new V3(Math.sign(x) * 3.19, S.CAB_Y + 0.32, z);
    return new V3(x, fY(x, z) + 0.03, z);
  });
  pts.unshift(new V3(2.75, gY(2.75, 31.75) + 0.7, 31.8)); pts.push(new V3(21.06, S.PADS[3].h + 0.12 + 0.45, -17.45));
  const m = mesh(new THREE.TubeGeometry(new THREE.CatmullRomCurve3(pts, false, 'centripetal'), pts.length * 3, 0.026, 7, false), MAT.rubber); world.add(m);
}

// ------------------------------------------------------------------ tool shed (lean-to, corrugated roof, worklamp, crates) + watchtower
const SHED = {};
{
  const { x0, x1, z0, z1 } = S.SHED, gs = gY(S.SHED.x, S.SHED.z), g = new THREE.Group(); world.add(g);
  const B = (w, h, d, mat, x, y, z, unit = 2) => { const m = box(w, h, d, mat, unit, x * 13 + z * 7 + y); m.position.set(x, y, z); g.add(m); return m; };
  const hiY = gs + 2.75, loY = gs + 2.2;
  B(0.12, 2.9, z1 - z0, MAT.woodDark, x0 + 0.01, gs + 1.35, (z0 + z1) / 2);
  for (const zz of [z0 + 0.03, z1 - 0.03]) B(x1 - x0, 2.4, 0.12, MAT.woodDark, (x0 + x1) / 2, gs + 1.1, zz);
  for (const zz of [z0 + 0.03, z1 - 0.03]) { const p = B(0.14, 2.35, 0.14, MAT.woodDark, x1, gs + 1.1, zz); }
  const roofW = x1 - x0 + 0.9, roofD = z1 - z0 + 0.6, rg = new THREE.PlaneGeometry(roofW, roofD, 2, Math.ceil(roofD / 0.019)), rp = rg.attributes.position;
  for (let i = 0; i < rp.count; i++) rp.setZ(i, 0.025 * Math.sin(rp.getY(i) * 2 * Math.PI / 0.076));
  rg.computeVertexNormals(); const uv = rg.attributes.uv; for (let i = 0; i < uv.count; i++) uv.setXY(i, uv.getY(i) * roofD / 1.2, uv.getX(i) * roofW / 1.2);
  const roof = mesh(rg, MAT.tin, (x0 + x1) / 2 + 0.25, (hiY + loY) / 2 + 0.1, (z0 + z1) / 2, g);
  roof.rotation.set(-Math.PI / 2, 0, 0); roof.rotateOnWorldAxis(new V3(0, 0, 1), -Math.atan2(hiY - loY, x1 - x0));   // high at the back wall, low at the open front
  B(x1 - x0 + 0.2, 0.12, 0.12, MAT.woodDark, (x0 + x1) / 2, (hiY + loY) / 2 - 0.02, (z0 + z1) / 2);
  const crates = [[-25.85, -27.05, -24.95, -26.15, 0.8], [-26.0, -28.3, -25.0, -27.5, 0.72], [-25.9, -24.6, -24.9, -23.6, 0.9], [-24.8, -28.45, -24.1, -27.75, 0.56]];
  SHED.crateTop = {};
  SHED.crates = crates; SHED.crateBox = []; SHED.group = g;
  crates.forEach(([a, b, c, d2, h], i) => { const y0 = gY((a + c) / 2, (b + d2) / 2); const m = B(c - a, h, d2 - b, MAT.crate, (a + c) / 2, y0 + h / 2, (b + d2) / 2, 1.2); m.rotation.y = (hash2(i, 3) - 0.5) * 0.06; SHED.crateTop[i] = y0 + h; SHED.crateBox.push(m); });
  mesh(new THREE.CylinderGeometry(0.3, 0.3, 0.88, 18), MAT.olive, -22.4, gY(-22.4, -23.95) + 0.44, -23.95, g);
  B(0.22, 0.28, 0.15, new THREE.MeshStandardMaterial({ color: '#8c1e17', roughness: 0.5, metalness: 0.3 }), -25.5, SHED.crateTop[1] + 0.14, -27.9);
  B(0.03, 1.0, 1.6, MAT.crate, x0 + 0.1, gs + 1.6, -25.0); for (let i = 0; i < 5; i++) B(0.03, 0.08 + hash2(i, 8) * 0.3, 0.05, MAT.iron, x0 + 0.13, gs + 1.55 + hash2(i, 2) * 0.3, -25.6 + i * 0.28);
  const lampY = gs + 2.3, cage = new THREE.Group(); cage.position.set(-25.2, lampY, -25.4); g.add(cage);
  for (let i = 0; i < 4; i++) { const a = i * Math.PI / 2; mesh(new THREE.CylinderGeometry(0.005, 0.005, 0.2, 5), MAT.iron, Math.cos(a) * 0.06, 0, Math.sin(a) * 0.06, cage); }
  mesh(new THREE.CylinderGeometry(0.07, 0.05, 0.05, 14), MAT.iron, 0, 0.11, 0, cage);
  SHED.bulb = mesh(new THREE.SphereGeometry(0.04, 12, 10), new THREE.MeshBasicMaterial({ color: new THREE.Color(5, 3.6, 2.0) }), 0, -0.01, 0, cage); SHED.bulb.castShadow = false;
  mesh(new THREE.CylinderGeometry(0.004, 0.004, hiY - lampY - 0.3, 5), MAT.iron, -25.2, (hiY + lampY) / 2 - 0.05, -25.4, g);
  SHED.glow = glowSprite(new THREE.Color(1, 0.75, 0.45), 0.9, 0.7); cage.add(SHED.glow); SHED.cage = cage;
  SHED.light = new THREE.PointLight('#ffd29a', 16, 10, 2); SHED.light.position.set(-25.2, lampY - 0.08, -25.4); g.add(SHED.light);
  // watchtower
  const tx = S.TOWER.x, tz = S.TOWER.z, gt = gY(tx, tz), th = 6.4, legs = [];
  for (const [sx, sz] of [[-1, -1], [1, -1], [-1, 1], [1, 1]]) { const l = B(0.22, th + 0.6, 0.22, MAT.woodDark, tx + sx * 1.175, gt + th / 2 - 0.3, tz + sz * 1.175); legs.push(l); }
  for (const [a, b] of [[[-1, -1], [1, -1]], [[1, -1], [1, 1]], [[1, 1], [-1, 1]], [[-1, 1], [-1, -1]]]) for (const yy of [1.6, 4.2]) {
    const p0 = new V3(tx + a[0] * 1.175, gt + yy - 1.2, tz + a[1] * 1.175), p1 = new V3(tx + b[0] * 1.175, gt + yy + 1.2, tz + b[1] * 1.175), m = box(0.08, p0.distanceTo(p1), 0.06, MAT.woodDark, 2, yy + a[0]);
    m.position.copy(p0).add(p1).multiplyScalar(0.5); m.quaternion.setFromUnitVectors(new V3(0, 1, 0), p1.clone().sub(p0).normalize()); g.add(m);
  }
  B(3.0, 0.12, 3.0, MAT.woodDark, tx, gt + th, tz);
  for (const [sx, sz, w2, d2] of [[0, -1.45, 3.0, 0.08], [0, 1.45, 3.0, 0.08], [-1.45, 0, 0.08, 3.0], [1.45, 0, 0.08, 1.4]]) { B(w2, 0.08, d2, MAT.woodDark, tx + sx, gt + th + 1.0, tz + sz); B(w2, 0.35, d2 * 0.6, MAT.woodDark, tx + sx, gt + th + 0.25, tz + sz); }
  const cap = mesh(new THREE.ConeGeometry(2.4, 1.2, 4, 1), MAT.tin, tx, gt + th + 2.55, tz, g); cap.rotation.y = Math.PI / 4;
  for (const [sx, sz] of [[-1, -1], [1, -1], [-1, 1], [1, 1]]) B(0.1, 1.95, 0.1, MAT.woodDark, tx + sx * 1.4, gt + th + 1.0, tz + sz * 1.4);
  for (const zz of [-0.25, 0.25]) B(0.06, th + 0.2, 0.06, MAT.woodDark, tx + 1.42, gt + th / 2, tz + zz);
  for (let i = 0; i < 18; i++) B(0.05, 0.04, 0.5, MAT.woodDark, tx + 1.42, gt + 0.3 + i * 0.35, tz);
}
placeFuse(2, -25.08, SHED.crateTop[0] + 0.035, S.FUSE_POS[2][1], 0.25);

// ------------------------------------------------------------------ generator (+22, -18): concrete pad, 3 sockets, lever, floodlight mast
const GEN = {};
{
  const g = new THREE.Group(); world.add(g); const top = S.PADS[3].h + 0.12; GEN.top = top;
  const slab = box(4.6, 0.6, 3.4, MAT.concrete, 1.5, 81); slab.position.set(22.1, top - 0.3, -17.9); g.add(slab);
  const body = new THREE.Group(); body.position.set(22, top, -18); g.add(body); GEN.body = body;
  const B = (w, h, d, mat, x, y, z, parent = body) => { const m = box(w, h, d, mat, 1, x * 11 + y * 5 + z * 3); m.position.set(x, y, z); parent.add(m); return m; };
  B(1.8, 1.05, 2.0, MAT.olive, 0, 0.6, 0); B(1.9, 0.1, 2.1, MAT.iron, 0, 0.05, 0); B(1.84, 0.06, 2.04, MAT.iron, 0, 1.15, 0);
  for (let i = 0; i < 9; i++) B(0.03, 0.6, 0.04, MAT.iron, 0.91, 0.62, -0.8 + i * 0.2);                   // east grille
  const tank = mesh(new THREE.CylinderGeometry(0.3, 0.3, 1.5, 20), MAT.olive, 0.25, 1.45, 0, body); tank.rotation.x = Math.PI / 2;
  mesh(new THREE.CylinderGeometry(0.06, 0.06, 0.7, 12), MAT.iron, 0.55, 1.5, 0.75, body);
  mesh(new THREE.CylinderGeometry(0.08, 0.07, 0.08, 12), MAT.iron, 0.55, 1.88, 0.75, body);
  B(0.04, 0.72, 1.45, MAT.steel, -0.92, 0.85, -0.1);                                                      // west fuse panel
  GEN.leds = []; GEN.slots = [];
  [-0.4, 0.0, 0.4].forEach((dz, k) => {
    B(0.05, 0.22, 0.13, MAT.iron, -0.945, 0.82, dz);
    const led = mesh(new THREE.SphereGeometry(0.02, 10, 8), new THREE.MeshBasicMaterial({ color: new THREE.Color(2.4, 0.12, 0.08) }), -0.95, 1.02, dz, body); led.castShadow = false; GEN.leds.push(led);
    const f = makeFuse(); f.rotation.z = Math.PI / 2; f.position.set(-0.985, 0.82, dz); f.scale.setScalar(0.95); body.add(f); GEN.slots.push(f);
  });
  const lever = new THREE.Group(); lever.position.set(-0.95, 0.85, -0.75); body.add(lever); GEN.lever = lever;
  B(0.04, 0.3, 0.04, MAT.iron, -0.02, 0.15, 0, lever); mesh(new THREE.SphereGeometry(0.035, 12, 10), new THREE.MeshStandardMaterial({ color: '#9c1d16', roughness: 0.4 }), -0.02, 0.31, 0, lever);
  const warnC = document.createElement('canvas'); warnC.width = 256; warnC.height = 96; GEN.warn = warnC;
  GEN.warnTex = new THREE.CanvasTexture(warnC); GEN.warnTex.colorSpace = THREE.SRGBColorSpace;
  const warn = mesh(new THREE.PlaneGeometry(0.5, 0.19), new THREE.MeshStandardMaterial({ map: GEN.warnTex, roughness: 0.7 }), -0.945, 0.37, -0.1, body); warn.rotation.y = -Math.PI / 2;
  GEN.sparkLight = new THREE.PointLight('#a8dcff', 0, 6, 2); GEN.sparkLight.position.set(21.0, top + 0.9, -18); world.add(GEN.sparkLight);
  GEN.sparks = []; for (let i = 0; i < 10; i++) { const s = glowSprite(new THREE.Color(0.7, 0.9, 1.0), 0.12, 0); s.position.set(21.0, top + 0.9, -18); world.add(s); GEN.sparks.push(s); }
  // floodlight mast
  const [mx, mz] = S.GEN.mast, gm = gY(mx, mz), mh = 7.0;
  mesh(new THREE.CylinderGeometry(0.08, 0.12, mh, 12), MAT.steel, mx, gm + mh / 2 - 0.2, mz, g);
  mesh(new THREE.BoxGeometry(1.6, 0.08, 0.08), MAT.steel, mx, gm + mh - 0.3, mz, g).rotation.y = 0.6;
  GEN.floods = [];
  for (const [ox, oz, aim] of [[0.62, -0.42, [27.0, -21.5]], [-0.62, 0.42, [20.4, -18.2]]]) {
    const hx = mx + ox * Math.cos(0.6) - 0 * Math.sin(0.6), hz = mz - ox * Math.sin(0.6), hy = gm + mh - 0.1;
    const head = new THREE.Group(); head.position.set(hx, hy, hz); g.add(head); head.lookAt(aim[0], gY(aim[0], aim[1]), aim[1]);
    mesh(new THREE.BoxGeometry(0.46, 0.34, 0.22), MAT.iron, 0, 0, -0.02, head);
    const lensMat = new THREE.MeshBasicMaterial({ color: new THREE.Color(0.05, 0.05, 0.05) }); const lens = mesh(new THREE.PlaneGeometry(0.4, 0.28), lensMat, 0, 0, 0.095, head); lens.castShadow = false;
    const glow = glowSprite(new THREE.Color(1, 0.96, 0.85), 2.2, 0); glow.position.set(0, 0, 0.2); head.add(glow);
    const sl = new THREE.SpotLight('#fff2dc', 0, 40, 0.62, 0.45, 2); sl.position.set(hx, hy, hz); sl.target.position.set(aim[0], gY(aim[0], aim[1]), aim[1]); world.add(sl, sl.target);
    GEN.floods.push({ sl, lensMat, glow });
  }
}
function drawWarn() { const c = GEN.warn, g = c.getContext('2d'); g.fillStyle = '#c9b25a'; g.fillRect(0, 0, c.width, c.height); g.fillStyle = '#141414'; g.font = '800 30px "SF Pro"'; g.textAlign = 'center'; g.fillText('DANGER', c.width / 2, 40); g.font = '600 20px "SF Pro"'; g.fillText('HIGH VOLTAGE', c.width / 2, 72); GEN.warnTex.needsUpdate = true; }

// ------------------------------------------------------------------ fallen log (Fuse #3), broken lantern, boulder, lantern stakes, reflective markers, puddles
const LOGSITE = {};
{
  const { x0, x1, z, r } = S.LOG3, yc = gY((x0 + x1) / 2, z) + r * 0.78;
  const lgg = new THREE.CylinderGeometry(r * 0.92, r, x1 - x0, 18, 4), luv = lgg.attributes.uv; for (let i = 0; i < luv.count; i++) luv.setXY(i, luv.getX(i) * 1.6, luv.getY(i) * (x1 - x0) / 1.6);
  const lg = mesh(lgg, MAT.moss, (x0 + x1) / 2, yc, z); lg.rotation.z = Math.PI / 2; world.add(lg);
  const endCap = mesh(new THREE.CircleGeometry(r * 0.92, 18), new THREE.MeshStandardMaterial({ color: '#8d7a5c', roughness: 1 }), x1 + 0.002, yc, z); endCap.rotation.y = Math.PI / 2; world.add(endCap);
  for (let i = 0; i < 9; i++) { const a = (i / 9) * Math.PI * 2, root = mesh(new THREE.ConeGeometry(0.09, 1.2 + hash2(i, 1) * 0.6, 6), MAT.bark, x0 - 0.15, yc + Math.sin(a) * 0.45, z + Math.cos(a) * 0.45); root.rotation.set(Math.cos(a) * 1.1, 0, Math.PI / 2 + Math.sin(a) * 0.9); world.add(root); }
  for (let i = 0; i < 7; i++) { const m = mesh(new THREE.SphereGeometry(0.22 + hash2(i, 4) * 0.2, 10, 8), new THREE.MeshStandardMaterial({ color: '#3c5a2e', roughness: 1 }), x0 + 0.6 + i * 0.9, yc + r * 0.62, z + (hash2(i, 5) - 0.5) * 0.3); m.scale.y = 0.35; world.add(m); }
  const { lan } = makeLantern(false); lan.position.set(5.4, gY(5.4, -34.3) + 0.08, -34.3); lan.rotation.set(0.3, 0.8, 1.45); world.add(lan);
  for (let i = 0; i < 6; i++) { const sh = mesh(new THREE.PlaneGeometry(0.05 + hash2(i, 2) * 0.04, 0.04), new THREE.MeshStandardMaterial({ color: '#7e6a4a', roughness: 0.2, metalness: 0.2, side: THREE.DoubleSide }), 5.55 + hash2(i, 3) * 0.35, gY(5.6, -34.2) + 0.01, -34.2 + hash2(i, 6) * 0.3); sh.rotation.x = -Math.PI / 2; world.add(sh); }
  const bg = new THREE.IcosahedronGeometry(1, 3), bp = bg.attributes.position;
  for (let i = 0; i < bp.count; i++) { const v = new V3().fromBufferAttribute(bp, i), k = 0.8 + 0.35 * fbm(v.x * 1.3 + 2, v.z * 1.3 + v.y * 1.6, 3); bp.setXYZ(i, v.x * k * 1.5, v.y * k * 1.45, v.z * k * 1.5); }
  bg.computeVertexNormals(); LOGSITE.boulder = mesh(bg, MAT.rock, S.BOULDER.x, gY(S.BOULDER.x, S.BOULDER.z) + 0.75, S.BOULDER.z); world.add(LOGSITE.boulder);
}
placeFuse(3, S.FUSE_POS[3][0], gY(S.FUSE_POS[3][0], S.FUSE_POS[3][1]) + 0.04, S.FUSE_POS[3][1], -0.6);
const MARKERS = { pos: [] };
{
  const r = mulberry32(99), stakes = [];
  const along = (pts, every, off, fn) => { const p = new S.Path(S.smoothPath(pts, 0.3)); for (let s = every * 0.5; s < p.len; s += every) { const [x, z] = p.at(s), a = p.dir(s), sd = (Math.floor(s / every) % 2 ? 1 : -1); fn(x + Math.cos(a) * off * sd, z - Math.sin(a) * off * sd); } };
  for (const [pts, every] of [[S.TRAILS.main, 7.5], [S.TRAILS.gen, 8], [S.TRAILS.fog, 11]]) along(pts, every, 1.7, (x, z) => { if (!offLimits(x, z) && clearOf(x, z, 1.15)) stakes.push([x, z]); });
  for (const [x, z] of stakes) {
    const y = gY(x, z); world.add(mesh(new THREE.BoxGeometry(0.05, 1.15, 0.05), MAT.woodDark, x, y + 0.55, z));
    mesh(new THREE.BoxGeometry(0.11, 0.15, 0.11), MAT.iron, x, y + 1.2, z, world);
    mesh(new THREE.SphereGeometry(0.022, 8, 6), new THREE.MeshBasicMaterial({ color: new THREE.Color(4, 1.7, 0.45) }), x, y + 1.2, z, world).castShadow = false;
    const s = glowSprite(new THREE.Color(1, 0.55, 0.2), 0.7, 0.55); s.position.set(x, y + 1.22, z); world.add(s);
  }
  const marks = [];
  for (const [pts, every] of [[S.TRAILS.cable, 6], [S.TRAILS.fog, 6.5], [S.TRAILS.dead, 6]]) along(pts, every, 1.25, (x, z) => { if (!offLimits(x, z) && clearOf(x, z, 1.0)) marks.push([x, z]); });
  const postM = new THREE.InstancedMesh(new THREE.BoxGeometry(0.045, 0.95, 0.045), MAT.woodDark, marks.length), plateM = new THREE.InstancedMesh(new THREE.BoxGeometry(0.07, 0.16, 0.07), new THREE.MeshBasicMaterial({ color: '#ffffff' }), marks.length);
  const m4 = new THREE.Matrix4(), q = new THREE.Quaternion();
  marks.forEach(([x, z], i) => { const y = gY(x, z); postM.setMatrixAt(i, m4.compose(new V3(x, y + 0.45, z), q, new V3(1, 1, 1))); plateM.setMatrixAt(i, m4.compose(new V3(x, y + 0.84, z), q, new V3(1, 1, 1))); plateM.setColorAt(i, new THREE.Color(0, 0, 0)); MARKERS.pos.push(new V3(x, y + 0.84, z)); });
  postM.castShadow = true; world.add(postM, plateM); MARKERS.plates = plateM;
  const pud = []; for (const pts of [S.TRAILS.main, S.TRAILS.fog, S.TRAILS.gen, S.TRAILS.dead]) { const p = new S.Path(S.smoothPath(pts, 0.3)); for (let s = 3 + r() * 4; s < p.len; s += 6 + r() * 7) { const [x, z] = p.at(s); if (!(Math.abs(x) < 4 && z > -5 && z < 7)) pud.push([x + (r() - 0.5) * 0.8, z + (r() - 0.5) * 0.8, 0.35 + r() * 0.5, 0.25 + r() * 0.35, r() * 3]); } }
  for (const [x, z, a, b, rot] of pud) { const m = mesh(new THREE.CircleGeometry(1, 20), MAT.puddle, x, gY(x, z) + 0.035, z); m.rotation.set(-Math.PI / 2, 0, rot); m.scale.set(a, b, 1); m.castShadow = false; world.add(m); }
}

// ------------------------------------------------------------------ scanned props: forest scatter (ferns, grass, rocks, stumps, logs, branches) + cabin and shed furniture
async function loadProps() {
  const ids = ['fern_02', 'grass_medium_01', 'rock_moss_set_01', 'rock_moss_set_02', 'tree_stump_01', 'dead_tree_trunk', 'dry_branches_medium_01', 'wooden_bookshelf_worn', 'barrel_stove',
    'Rockingchair_01', 'wooden_bucket_01', 'wooden_axe', 'old_bed_frame', 'wooden_stool_02', 'metal_tool_chest', 'wooden_crate_01'];
  const M = {}; (await Promise.all(ids.map(gltf))).forEach((r, i) => (M[ids[i]] = r));
  const m4 = new THREE.Matrix4(), q = new THREE.Quaternion(), eu = new THREE.Euler();
  const tune = (mat, { tint = null, ds = false, cutout = false } = {}) => { const ms = Array.isArray(mat) ? mat : [mat]; for (const m of ms) { if (tint) m.color.multiply(new THREE.Color(tint)); if (ds) m.side = THREE.DoubleSide; if (cutout) { m.transparent = false; m.alphaTest = 0; m.depthWrite = true; } m.envMap = null; m.needsUpdate = true; } };
  function scatter(vars, count, { seed, area = [-50, 50, -64, 36], clear = 1, s0 = 1, s1 = 1, cast = true, sink = 0, tilt = 0, where = null, fit = null }) {
    if (!vars.length) return 0;
    const r = mulberry32(seed), lists = vars.map(() => []); let n = 0;
    for (let i = 0; n < count && i < count * 30; i++) {
      const x = lerp(area[0], area[1], r()), z = lerp(area[2], area[3], r());
      if (where && !where(x, z, r)) continue; if (offLimits(x, z) || !clearOf(x, z, clear)) continue;
      const v = (r() * vars.length) | 0; lists[v].push([x, z, lerp(s0, s1, r()) * (fit ? fit / Math.max(vars[v].size.x, vars[v].size.z) : 1), r() * 6.283, (r() - 0.5) * tilt, (r() - 0.5) * tilt]); n++;
    }
    vars.forEach((vr, v) => {
      for (const group of patches(lists[v], (p) => p[0], (p) => p[1])) {
        const im = new THREE.InstancedMesh(vr.geo, vr.mat, group.length);
        group.forEach(([x, z, s, a, tx, tz], i) => {
          im.setMatrixAt(i, m4.compose(new V3(x, gY(x, z) - sink * s * vr.size.y, z), q.setFromEuler(eu.set(tx, a, tz)), new V3(s, s, s)));
        });
        im.castShadow = cast;
        im.receiveShadow = true;
        addForestBatch(im, touch ? 26 : 40);
      }
    });
    return n;
  }
  const moss = (x, z) => fbm(x * 0.09, z * 0.09, 3) > 0.42;
  const ferns = variants(M.fern_02); ferns.forEach((v) => tune(v.mat, { tint: '#7f8f78', ds: true, cutout: true }));
  const grass = variants(M.grass_medium_01).filter((v) => v.size.y > 0.18); grass.forEach((v) => tune(v.mat, { tint: '#7a8270', ds: true, cutout: true }));
  const rocks = [...variants(M.rock_moss_set_01), ...variants(M.rock_moss_set_02)]; rocks.forEach((v) => tune(v.mat, { tint: '#a8aca4' }));
  const stumps = variants(M.tree_stump_01), logs = variants(M.dead_tree_trunk), twigs = variants(M.dry_branches_medium_01);
  [...stumps, ...logs].forEach((v) => tune(v.mat, { tint: '#b4aea6' })); twigs.forEach((v) => tune(v.mat, { tint: '#8e8478', ds: true }));
  const counts = {
    ferns: scatter(ferns, touch ? 230 : 420, { seed: 71, clear: 1.3, s0: 1.2, s1: 2.2, cast: true, sink: 0.05 }),
    grass: scatter(grass, touch ? 350 : 620, { seed: 72, clear: 1.0, s0: 1.4, s1: 2.4, cast: false, where: moss }),
    rocks: scatter(rocks, touch ? 66 : 105, { seed: 73, clear: 1.35, s0: 0.35, s1: 1.0, sink: 0.18, tilt: 0.3 }),
    stumps: scatter(stumps, touch ? 14 : 21, { seed: 74, clear: 1.8, s0: 0.7, s1: 1.15, sink: 0.05 }),
    logs: scatter(logs, touch ? 5 : 8, { seed: 75, clear: 3.2, s0: 1.0, s1: 1.8, sink: 0.12 }),
    twigs: scatter(twigs, touch ? 90 : 145, { seed: 76, clear: 0.9, s0: 0.8, s1: 1.4, cast: false }),
  };
  // the boulder by the dead-tree trail: the biggest scanned rock, fitted to the old collider
  const big = rocks.slice().sort((a, b) => b.size.x * b.size.y * b.size.z - a.size.x * a.size.y * a.size.z)[0];
  if (big) { LOGSITE.boulder.visible = false; const bm = new THREE.Mesh(big.geo, big.mat); bm.scale.set(3.0 / big.size.x, 2.2 / big.size.y, 3.0 / big.size.z); bm.position.set(S.BOULDER.x, gY(S.BOULDER.x, S.BOULDER.z) - 0.3, S.BOULDER.z); bm.rotation.y = 0.6; bm.castShadow = bm.receiveShadow = true; world.add(bm); }
  // cabin furniture (local cabin coords, floor = F)
  const g = CABIN.group, F = CABIN.F, fitTo = (w, key, size) => size / w.size[key];
  const put = (id, x, z, ry, size, key = 'y', y = F) => { const w = whole(M[id]); if (!w) return null; const k = fitTo(w, key, size); return placeWhole(w, g, x, y, z, { ry, sx: k, sy: k, sz: k }); };
  put('wooden_bookshelf_worn', -2.5, 1.34, Math.PI / 2, 1.38, 'x');
  put('barrel_stove', 2.35, -2.45, 0.4, 0.86);
  { const pipe = mesh(new THREE.CylinderGeometry(0.065, 0.065, S.CAB.H - 0.86, 14), MAT.iron, 2.35, F + 0.86 + (S.CAB.H - 0.86) / 2, -2.45, g); pipe.castShadow = true; }
  put('Rockingchair_01', 1.45, -2.2, -0.5, 1.1);
  put('wooden_bucket_01', 2.5, -0.45, 0.3, 0.32);
  { const ax = put('wooden_axe', 2.62, -1.9, -Math.PI / 2, 0.72); if (ax) ax.rotation.z = 0.22; }
  if (whole(M.old_bed_frame)) { CABIN.cot[0].visible = false; put('old_bed_frame', 2.36, 1.8, 0, 2.0, 'z'); for (const m of CABIN.cot.slice(1)) m.position.y += 0.12; }
  put('wooden_stool_02', 1.75, -1.55, 0.7, 0.45);
  put('metal_tool_chest', -2.58, -0.95, Math.PI / 2, 0.3, 'y', F + 0.9);
  // shed: scanned crates stacked into every crate footprint (tops kept exactly where the fuse sits)
  const cw = whole(M.wooden_crate_01);
  if (cw) SHED.crates.forEach(([a, b, c, d2, h], i) => {
    const box0 = SHED.crateBox[i], nx = Math.max(1, Math.round((c - a) / cw.size.x)), nz = Math.max(1, Math.round((d2 - b) / cw.size.z)), ny = Math.max(1, Math.round(h / cw.size.y));
    const sx = (c - a) / (nx * cw.size.x), sz = (d2 - b) / (nz * cw.size.z), sy = h / (ny * cw.size.y), y0 = SHED.crateTop[i] - h;
    box0.visible = false;
    for (let ix = 0; ix < nx; ix++) for (let iz = 0; iz < nz; iz++) for (let iy = 0; iy < ny; iy++)
      placeWhole(cw, SHED.group, a + (ix + 0.5) * (c - a) / nx, y0 + iy * cw.size.y * sy, b + (iz + 0.5) * (d2 - b) / nz, { ry: box0.rotation.y + (hash2(i * 9 + ix, iz + iy * 3) - 0.5) * 0.08, sx, sy, sz });
  });
  { const tc = whole(M.metal_tool_chest); if (tc) placeWhole(tc, SHED.group, -25.95, gY(-25.95, -25.2), -25.2, { ry: Math.PI / 2 }); }
  { const bk = whole(M.wooden_bucket_01); if (bk) { const k = 0.32 / bk.size.y; placeWhole(bk, SHED.group, -22.6, gY(-22.6, -28.0), -28.0, { sx: k, sy: k, sz: k }); } }
  log('props ' + JSON.stringify(counts));
}

// ------------------------------------------------------------------ flashlight (bottom-left hand) + volumetric beam
const FL = { group: new THREE.Group(), offset: new V3(-0.27, -0.22, -0.4), lens: 0.205 };
{
  const f = FL.group, cyl = (r0, r1, len, z, mat, sg = 24) => { const m = new THREE.Mesh(new THREE.CylinderGeometry(r0, r1, len, sg), mat); m.rotation.x = Math.PI / 2; m.position.z = z; f.add(m); return m; };
  cyl(0.019, 0.019, 0.16, 0.04, MAT.torch);
  for (let i = 0; i < 9; i++) cyl(0.0205, 0.0205, 0.006, -0.02 + i * 0.011, MAT.torch, 16);
  cyl(0.031, 0.021, 0.065, 0.152, MAT.torch);
  const bezel = new THREE.Mesh(new THREE.TorusGeometry(0.03, 0.004, 8, 32), MAT.torch); bezel.position.z = 0.186; f.add(bezel);
  cyl(0.021, 0.021, 0.022, -0.05, MAT.torch);
  FL.lensMat = new THREE.MeshBasicMaterial({ color: new THREE.Color(9, 7, 4.5) });
  const lens = new THREE.Mesh(new THREE.CircleGeometry(0.027, 32), FL.lensMat); lens.position.z = FL.lens - 0.017; f.add(lens);
  const sw = new THREE.Mesh(new THREE.BoxGeometry(0.012, 0.008, 0.02), MAT.iron); sw.position.set(0, 0.021, 0.095); f.add(sw);
  for (let i = 0; i < 4; i++) { const fin = new THREE.Mesh(new THREE.TorusGeometry(0.028, 0.0115, 10, 18, 3.6), MAT.glove); fin.rotation.set(0, Math.PI / 2, Math.PI * 0.62); fin.position.set(-0.001, 0, 0.004 + i * 0.022); f.add(fin); }
  const thumb = new THREE.Mesh(new THREE.CapsuleGeometry(0.011, 0.045, 4, 10), MAT.glove); thumb.rotation.x = Math.PI / 2 - 0.15; thumb.position.set(0.013, 0.02, 0.07); f.add(thumb);
  const palm = new THREE.Mesh(new THREE.SphereGeometry(0.045, 16, 12), MAT.glove); palm.scale.set(0.85, 0.75, 1.25); palm.position.set(-0.028, -0.006, 0.03); f.add(palm);
  const cuff = new THREE.Mesh(new THREE.CylinderGeometry(0.042, 0.05, 0.3, 16), MAT.sleeve); cuff.rotation.set(Math.PI / 2 + 0.25, 0, 0.5); cuff.position.set(-0.07, -0.04, -0.11); f.add(cuff);
  scene.add(f);
}
const BEAM = new THREE.Mesh((() => { const g = new THREE.ConeGeometry(1, 1, 64, 1, true); g.translate(0, -0.5, 0); g.rotateX(-Math.PI / 2); return g; })(), new THREE.ShaderMaterial({
  transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, side: THREE.FrontSide,
  uniforms: { uColor: { value: new THREE.Color(1.0, 0.84, 0.64) }, uTip: { value: new V3() }, uAxis: { value: new V3(0, 0, -1) }, uTan: { value: 0.35 }, uLen: { value: 16 }, uInt: { value: 0.4 }, uTime: { value: 0 }, uDepth: { value: null }, uRes: { value: new THREE.Vector2(W, H) }, uNear: { value: 0.03 }, uFar: { value: 420 }, uNearA: { value: 0.03 }, uNearB: { value: 0.55 } },
  vertexShader: `varying vec3 vW;
    void main(){ vec4 w = modelMatrix * vec4(position, 1.0); vW = w.xyz; gl_Position = projectionMatrix * viewMatrix * w; }`,
  fragmentShader: `#include <packing>
    uniform vec3 uColor, uTip, uAxis; uniform float uTan, uLen, uInt, uTime, uNear, uFar, uNearA, uNearB; uniform vec2 uRes; uniform sampler2D uDepth; varying vec3 vW;
    float h(vec3 p){ return fract(sin(dot(p, vec3(12.9898, 78.233, 37.719))) * 43758.5453); }
    float n3(vec3 p){ vec3 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f);
      return mix(mix(mix(h(i), h(i + vec3(1,0,0)), f.x), mix(h(i + vec3(0,1,0)), h(i + vec3(1,1,0)), f.x), f.y),
                 mix(mix(h(i + vec3(0,0,1)), h(i + vec3(1,0,1)), f.x), mix(h(i + vec3(0,1,1)), h(i + vec3(1,1,1)), f.x), f.y), f.z); }
    void main(){
      vec3 d = normalize(vW - cameraPosition), co = vW - uTip;
      float c2 = 1.0 / (1.0 + uTan * uTan), da = dot(d, uAxis), ca = dot(co, uAxis);
      float A = da * da - c2, B = 2.0 * (da * ca - c2 * dot(d, co));
      float t1 = abs(A) > 1e-5 ? -B / A : -1.0; if (t1 <= 0.0 || ca + t1 * da <= 0.0) t1 = 1e4;
      float tc = da > 1e-4 ? (uLen - ca) / da : 1e4; if (tc <= 0.0) tc = 1e4;
      float L = min(min(t1, tc), uLen * 1.5);
      float sz = perspectiveDepthToViewZ(texture2D(uDepth, gl_FragCoord.xy / uRes).x, uNear, uFar), fz = perspectiveDepthToViewZ(gl_FragCoord.z, uNear, uFar);
      float dv = length(vW - cameraPosition); L = min(L, max(0.0, dv * (sz / fz) - dv));
      float sum = 0.0;
      for (int i = 0; i < 18; i++) {
        vec3 p = vW + d * (L * (float(i) + 0.5) / 18.0), q = p - uTip; float z = dot(q, uAxis);
        if (z <= 0.0) continue;
        float R = uTan * z, r = length(q - z * uAxis);
        float dust = 0.62 + 0.38 * n3(p * 1.4 + vec3(0.0, uTime * 0.22, uTime * 0.12)) + 0.14 * n3(p * 5.0 - uTime * 0.3);
        sum += pow(1.0 - smoothstep(0.0, 1.0, r / R), 1.6) * exp(-z * 0.1) * clamp(1.0 - z / uLen, 0.0, 1.0) * smoothstep(uNearA, uNearB, z) / (R * R * 5.0 + 0.08) * dust;   // shaft from the lens, fading with distance
      }
      gl_FragColor = vec4(uColor * (sum / 18.0) * min(L, 4.0) * uInt * 0.8 * mix(1.0, 0.25, smoothstep(0.9, 0.995, da)), 1.0); }`,   // capped path length: no end-on glow blob
}));
BEAM.renderOrder = 8; BEAM.frustumCulled = false; scene.add(BEAM);
const BOUNCE = new THREE.PointLight('#ffe2c0', 0, 6, 2); scene.add(BOUNCE);       // warm bounce from wherever the beam lands (fills the room the torch points into)
function bounceAt(hit, k) { BOUNCE.position.copy(hit).addScaledVector(hit.clone().sub(camera.position).normalize(), -1.0); BOUNCE.intensity = 0.025 * spot.intensity * k; BOUNCE.visible = spot.visible && k > 0; }
const DEPTH_RT = new THREE.WebGLRenderTarget(W, H); DEPTH_RT.depthTexture = new THREE.DepthTexture(W, H, THREE.FloatType);
BEAM.material.uniforms.uDepth.value = DEPTH_RT.depthTexture;
function depthPrepass() {
  const v = BEAM.visible, au = renderer.shadowMap.autoUpdate; BEAM.visible = false; renderer.shadowMap.autoUpdate = false;
  renderer.setRenderTarget(DEPTH_RT); renderer.render(scene, camera); renderer.setRenderTarget(null);
  BEAM.visible = v; renderer.shadowMap.autoUpdate = au;
  const u = BEAM.material.uniforms; u.uNear.value = camera.near; u.uFar.value = camera.far; u.uRes.value.set(DEPTH_RT.width, DEPTH_RT.height);
}
function aimFlashlight(target, { offset = FL.offset, len = 16, angle = spot.angle, fit = 0 } = {}) {
  FL.group.position.copy(camera.localToWorld(offset.clone())); FL.group.lookAt(target); FL.group.updateMatrixWorld(true);
  const lens = FL.group.localToWorld(new V3(0, 0, FL.lens));
  if (fit) len = Math.min(len, Math.max(2.5, lens.distanceTo(target) * fit));
  spot.position.copy(lens); spot.target.position.copy(target); spot.angle = angle; spot.updateMatrixWorld(); spot.target.updateMatrixWorld();
  const k = Math.tan(angle) * len; BEAM.position.copy(lens); BEAM.quaternion.copy(FL.group.quaternion); BEAM.scale.set(k, k, len); BEAM.updateMatrixWorld();
  const u = BEAM.material.uniforms; u.uTip.value.copy(lens); u.uLen.value = len; u.uTan.value = Math.tan(angle);
  u.uAxis.value.set(0, 0, 1).applyQuaternion(FL.group.quaternion).normalize();
}

// ------------------------------------------------------------------ fog puffs (billboards lit by the flashlight)
class PuffField {
  constructor(max) {
    const base = new THREE.PlaneGeometry(1, 1), g = new THREE.InstancedBufferGeometry();
    g.index = base.index; g.setAttribute('position', base.getAttribute('position')); g.setAttribute('uv', base.getAttribute('uv'));
    this.aPos = new THREE.InstancedBufferAttribute(new Float32Array(max * 3), 3); this.aDat = new THREE.InstancedBufferAttribute(new Float32Array(max * 3), 3); this.aGnd = new THREE.InstancedBufferAttribute(new Float32Array(max), 1);
    g.setAttribute('aPos', this.aPos); g.setAttribute('aDat', this.aDat); g.setAttribute('aGnd', this.aGnd); g.instanceCount = 0; this.g = g; this.max = max; this.list = [];
    this.mat = new THREE.ShaderMaterial({
      transparent: true, depthWrite: false,
      uniforms: { uMap: { value: TEX.puff }, uColor: { value: new THREE.Color('#4b6d74') }, uOpacity: { value: 1 }, uSpotPos: { value: new V3() }, uSpotDir: { value: new V3(0, 0, -1) },
        uSpotCos: { value: 0.9 }, uSpotCol: { value: new THREE.Color(1.0, 0.84, 0.66) }, uSpotInt: { value: 1 }, uFogCol: { value: new THREE.Color() }, uFogDen: { value: 0.05 } },
      vertexShader: `attribute vec3 aPos; attribute vec3 aDat; attribute float aGnd; varying vec2 vUv; varying vec3 vW; varying float vD, vA, vG;
        void main(){
          float c = cos(aDat.z), s = sin(aDat.z); vec2 p = mat2(c, -s, s, c) * position.xy * aDat.x;
          vec3 right = vec3(viewMatrix[0][0], viewMatrix[1][0], viewMatrix[2][0]), up = vec3(viewMatrix[0][1], viewMatrix[1][1], viewMatrix[2][1]);
          vW = aPos + right * p.x + up * p.y; vec4 mv = viewMatrix * vec4(vW, 1.0);
          vUv = uv; vA = aDat.y; vD = -mv.z; vG = vW.y - aGnd; gl_Position = projectionMatrix * mv; }`,
      fragmentShader: `uniform sampler2D uMap; uniform vec3 uColor, uSpotPos, uSpotDir, uSpotCol, uFogCol; uniform float uOpacity, uSpotCos, uSpotInt, uFogDen;
        varying vec2 vUv; varying vec3 vW; varying float vD, vA, vG;
        void main(){
          float a = texture2D(uMap, vUv).r * vA * uOpacity * smoothstep(0.35, 2.6, vD) * smoothstep(-0.05, 0.7, vG);
          vec3 L = vW - uSpotPos; float dist = length(L);
          float lit = smoothstep(uSpotCos, mix(uSpotCos, 1.0, 0.55), dot(L / dist, uSpotDir)) * uSpotInt / (1.0 + dist * dist * 0.22) * 0.32 * smoothstep(1.2, 4.5, dist);
          vec3 col = mix(uColor, uFogCol, (1.0 - exp(-uFogDen * uFogDen * vD * vD)) * 0.5) + uSpotCol * lit;
          gl_FragColor = vec4(col, a); }`,
    });
    this.mesh = new THREE.Mesh(g, this.mat); this.mesh.frustumCulled = false; this.mesh.renderOrder = 6;
  }
  begin() { this.list.length = 0; }
  add(x, y, z, size, alpha, rot, gnd = y - size) { if (this.list.length < this.max && alpha > 0.001) this.list.push([x, y, z, size, alpha, rot, 0, gnd]); }
  end() {
    const c = camera.position; for (const p of this.list) p[6] = (p[0] - c.x) ** 2 + (p[1] - c.y) ** 2 + (p[2] - c.z) ** 2;
    this.list.sort((a, b) => b[6] - a[6]);
    this.list.forEach((p, i) => { this.aPos.setXYZ(i, p[0], p[1], p[2]); this.aDat.setXYZ(i, p[3], p[4], p[5]); this.aGnd.setX(i, p[7]); });
    this.aPos.needsUpdate = this.aDat.needsUpdate = this.aGnd.needsUpdate = true; this.g.instanceCount = this.list.length;
    const u = this.mat.uniforms; u.uSpotPos.value.copy(spot.position); u.uSpotDir.value.copy(spot.target.position).sub(spot.position).normalize();
    u.uSpotCos.value = Math.cos(spot.angle); u.uSpotInt.value = spot.visible ? spot.intensity / 140 : 0; u.uFogCol.value.copy(scene.fog.color); u.uFogDen.value = scene.fog.density;
  }
}
const PUFFS = new PuffField(1500); scene.add(PUFFS.mesh);
const FOREST_PUFFS = [];
{
  const r = mulberry32(77), ok = (x, z) => !(Math.abs(x) < 3.5 && z > -3.8 && z < 5.8) && !(x > S.SHED.x0 - 0.2 && x < S.SHED.x1 && z > S.SHED.z0 && z < S.SHED.z1);
  for (let i = 0; i < 1000; i++) { const x = (r() * 2 - 1) * 48, z = -62 + r() * 102; if (ok(x, z)) FOREST_PUFFS.push({ x, z, h: 0.25 + r() * r() * 1.3, s: 2.2 + r() * 3.8, a: 0.08 + r() * 0.12, rot: r() * 6.28, sd: r() }); }
  for (const pts of [S.TRAILS.fog, S.TRAILS.dead]) { const p = new S.Path(S.smoothPath(pts, 0.3)); for (let i = 0; i < 260; i++) { const [x0, z0] = p.at(r() * p.len), x = x0 + (r() * 2 - 1) * 5, z = z0 + (r() * 2 - 1) * 5; if (ok(x, z)) FOREST_PUFFS.push({ x, z, h: 0.15 + r() * 0.8, s: 1.8 + r() * 2.6, a: 0.12 + r() * 0.12, rot: r() * 6.28, sd: r() }); } }
}
function forestPuffs(t, amount, near = 40) {
  const c = camera.position;
  for (const p of FOREST_PUFFS) {
    const x = p.x + 0.16 * Math.sin(t * 0.05 + p.sd * 4) * 3 + 0.35 * Math.sin(t * 0.21 + p.sd * 9), z = p.z + 0.3 * Math.cos(t * 0.17 + p.sd * 7);
    if ((x - c.x) ** 2 + (z - c.z) ** 2 > near * near) continue;
    const gy = gY(x, z); PUFFS.add(x, gy + p.h + 0.08 * Math.sin(t * 0.5 + p.sd * 5), z, p.s, p.a * amount, p.rot + t * 0.04 * (p.sd - 0.5), gy);
  }
}

// ------------------------------------------------------------------ the Wendigo (rigged FBX + Mixamo mocap + antlers + glowing eyes)
const MON = { root: new THREE.Group(), actions: {}, bones: {}, eyes: [], glows: [], stride: {}, height: 2.55 };
scene.add(MON.root);
function taperTube(points, r0, r1, sg = 28, radial = 9) {
  const curve = new THREE.CatmullRomCurve3(points), g = new THREE.TubeGeometry(curve, sg, 1, radial, false), p = g.attributes.position, c = new V3(), v = new V3();
  for (let i = 0; i <= sg; i++) {
    const t = i / sg, r = lerp(r0, r1, Math.pow(t, 0.85)) * (1 + 0.1 * Math.sin(t * 41) * (1 - t));
    curve.getPointAt(t, c);
    for (let j = 0; j <= radial; j++) { const k = i * (radial + 1) + j; v.fromBufferAttribute(p, k).sub(c).multiplyScalar(r).add(c); p.setXYZ(k, v.x, v.y, v.z); }
  }
  g.computeVertexNormals(); return { g, curve };
}
function tint(g, rings, radial, colAt) {                                   // per-ring vertex colours for a taperTube
  const c = new Float32Array(g.attributes.position.count * 3);
  for (let i = 0; i <= rings; i++) { const k = colAt(i / rings); for (let j = 0; j <= radial; j++) c.set(k, (i * (radial + 1) + j) * 3); }
  g.setAttribute('color', new THREE.BufferAttribute(c, 3)); return g;
}
function buildAntlers(Sc, xOff) {                                                 // wide pale rack, tines rising off the beam, darker toward the points
  const grp = new THREE.Group(), mat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.74, bumpMap: TEX.bark, bumpScale: 1.4 });
  const BASE = [0.8, 0.75, 0.64], TIP = [0.36, 0.31, 0.26], col = (t) => BASE.map((b, i) => lerp(b, TIP[i], smooth((t - 0.15) / 0.85)));
  const P = (x, y, z) => new V3(x * Sc, y * Sc, z * Sc);
  for (const sd of [-1, 1]) {
    const SG = 44, RD = 12;
    const main = taperTube([P(0, 0, 0), P(sd * 0.07, 0.06, -0.02), P(sd * 0.18, 0.15, -0.05), P(sd * 0.28, 0.29, -0.05), P(sd * 0.33, 0.44, -0.01), P(sd * 0.32, 0.57, 0.04)], 0.044 * Sc, 0.007 * Sc, SG, RD);
    const parts = [tint(main.g, SG, RD, (t) => col(t * 0.85))];
    const tine = (u, a, b, r0) => {
      const s0 = main.curve.getPointAt(u), tg = taperTube([s0, s0.clone().add(P(a[0] * 0.5, a[1] * 0.5, a[2] * 0.5)), s0.clone().add(P(...a)), s0.clone().add(P(...b))], r0 * Sc * 1.7, 0.0035 * Sc, 20, 9);
      parts.push(tint(tg.g, 20, 9, (t) => col(lerp(u * 0.85, 1, t))));
    };
    tine(0.14, [sd * 0.0, 0.05, 0.07], [-sd * 0.01, 0.1, 0.12], 0.011);      // brow tine, forward
    tine(0.36, [-sd * 0.02, 0.1, 0.0], [-sd * 0.03, 0.2, 0.02], 0.011);
    tine(0.55, [-sd * 0.015, 0.1, 0.01], [-sd * 0.02, 0.21, 0.03], 0.0095);
    tine(0.72, [-sd * 0.02, 0.09, 0.02], [-sd * 0.035, 0.17, 0.04], 0.0085);
    tine(0.47, [sd * 0.06, 0.06, -0.02], [sd * 0.1, 0.13, -0.02], 0.008);
    tine(0.86, [sd * 0.035, 0.07, -0.02], [sd * 0.05, 0.13, -0.01], 0.007);
    const burr = new THREE.DodecahedronGeometry(0.045 * Sc, 1); tint(burr, 0, burr.attributes.position.count - 1, () => [0.62, 0.57, 0.48]);
    parts.push(burr);
    const m = new THREE.Mesh(mergeGeometries(parts.map((x) => (x.index ? x.toNonIndexed() : x))), mat); m.castShadow = true; m.position.set(sd * xOff, 0, 0); m.rotation.z = -sd * 0.08; grp.add(m);
  }
  return grp;
}
// a deer skull lofted along a drooping centreline, in head-rig units (u = width of the model's own skull)
function buildDeerSkull(u) {
  const PROF = [[0, 0.06, 0.06, 0.05], [0.05, 0.33, 0.34, 0.06], [0.14, 0.47, 0.44, 0.08], [0.25, 0.5, 0.45, 0.08], [0.36, 0.46, 0.4, 0.05], [0.44, 0.47, 0.33, 0],
    [0.52, 0.36, 0.28, -0.05], [0.65, 0.27, 0.24, -0.13], [0.8, 0.2, 0.19, -0.23], [0.92, 0.15, 0.14, -0.32], [0.98, 0.11, 0.1, -0.37], [1, 0.03, 0.03, -0.38]];
  const prof = (t) => { let i = 1; while (i < PROF.length - 1 && PROF[i][0] < t) i++; const a = PROF[i - 1], b = PROF[i], k = smooth((t - a[0]) / (b[0] - a[0]));
    return { a: lerp(a[1], b[1], k) * u, b: lerp(a[2], b[2], k) * u, y: lerp(a[3], b[3], k) * u, z: lerp(-0.62, 1.25, t) * u }; };
  const C = (t) => { const p = prof(t); return new V3(0, p.y, p.z); };
  const frame = (t) => { const T = C(Math.min(1, t + 0.004)).sub(C(Math.max(0, t - 0.004))).normalize(), X = new V3(1, 0, 0); return { T, X, Y: new V3().crossVectors(T, X).normalize() }; };
  const SOCK = [-1, 1].map((sd) => { const t = 0.42, p = prof(t), f = frame(t), th = 1.12;
    const c = C(t).addScaledVector(f.X, sd * p.a * Math.sin(th)).addScaledVector(f.Y, p.b * Math.cos(th)); return { c, n: c.clone().sub(C(t)).normalize(), R: 0.17 * u }; });
  const FOSSA = [-1, 1].map((sd) => { const t = 0.58, p = prof(t), f = frame(t); return C(t).addScaledVector(f.X, sd * p.a * 0.97).addScaledVector(f.Y, p.b * 0.1); });
  const loft = (N, M, at, bone) => {                                         // at(t) -> {c, f, a, b}; returns indexed geometry with colour + uv
    const pos = [], col = [], uv = [], ind = [], v = new V3();
    for (let i = 0; i <= N; i++) {
      const t = i / N, s = at(t);
      for (let j = 0; j <= M; j++) {
        const th = (j / M) * Math.PI * 2, cy = Math.cos(th), by = cy < 0 ? 0.82 : 1;
        v.copy(s.c).addScaledVector(s.f.X, s.a * Math.sin(th)).addScaledVector(s.f.Y, s.b * cy * by);
        let k = bone(t, th, v);
        pos.push(v.x, v.y, v.z); col.push(...k); uv.push(j / M * 2, t * 3);
      }
    }
    for (let i = 0; i < N; i++) for (let j = 0; j < M; j++) { const a = i * (M + 1) + j, b = a + M + 1; ind.push(a, b, a + 1, b, b + 1, a + 1); }
    const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3)); g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
    g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2)); g.setIndex(ind); return g;
  };
  const BONE = [0.86, 0.83, 0.75];
  const skull = loft(56, 40, (t) => { const p = prof(t); return { c: C(t), f: frame(t), a: p.a, b: p.b }; }, (t, th, v) => {
    const n = fbm(t * 9 + th * 0.7, th * 2.3, 3), ctr = C(t), r = v.clone().sub(ctr).normalize(); let dark = 0;
    for (const S of SOCK) { const d = v.distanceTo(S.c) / S.R;
      if (d < 1) { v.addScaledVector(r, -0.13 * u * (1 - d * d) ** 2); dark = Math.max(dark, smooth((1 - d) / 0.45)); }
      else if (d < 1.4) v.addScaledVector(r, 0.03 * u * Math.sin(((d - 1) / 0.4) * Math.PI)); }
    for (const F of FOSSA) { const d = v.distanceTo(F) / (0.12 * u); if (d < 1) { v.addScaledVector(r, -0.04 * u * (1 - d * d)); dark = Math.max(dark, 0.55 * (1 - d)); } }
    if (t > 0.9 && Math.cos(th) > -0.2) dark = Math.max(dark, smooth((t - 0.9) / 0.07) * 0.85);   // nasal opening
    if (t > 0.18 && t < 0.3 && Math.abs(Math.sin(th)) < 0.08) dark = Math.max(dark, 0.3);        // sagittal suture
    if (t > 0.42 && t < 0.97 && Math.cos(th) < -0.5) dark = Math.max(dark, 0.8 * smooth((-Math.cos(th) - 0.5) / 0.3) * smooth((t - 0.42) / 0.08));   // v4: dark palate (seen when the jaw drops)
    const age = 0.88 + 0.16 * n - 0.1 * smooth((t - 0.6) / 0.4);
    return BONE.map((b, i) => lerp(b * age, [0.05, 0.045, 0.04][i], dark));
  });
  const parts = [skull];
  const jawP = (t) => prof(lerp(0.38, 0.97, t));
  const hinge = C(0.38).add(new V3(0, -prof(0.38).b * 0.8, 0)), JAW = 0.05;
  const jawAt = (t) => { const p = jawP(t), tt = lerp(0.38, 0.97, t); return { c: C(tt).add(new V3(0, -p.b * 0.82 - 0.04 * u, -0.02 * u)), f: frame(tt), a: p.a * lerp(0.72, 0.55, t), b: 0.07 * u * lerp(1.2, 0.7, t) }; };
  const jaw = loft(30, 18, jawAt, (t, th) => { const k = 0.82 + 0.1 * fbm(t * 7, 3.1, 2), gum = Math.cos(th) > 0.45 && t > 0.08 ? smooth((Math.cos(th) - 0.45) / 0.3) : 0;
    return BONE.map((b, i) => lerp(b * k, [0.09, 0.02, 0.018][i], gum)); });
  const jawParts = [jaw];
  const toothC = (g, rgb) => { const c = new Float32Array(g.attributes.position.count * 3); for (let i = 0; i < c.length; i += 3) c.set(rgb, i); g.setAttribute('color', new THREE.BufferAttribute(c, 3)); return g; };
  for (const sd of [-1, 1]) for (let i = 0; i < 5; i++) {                   // v4: lower teeth, only seen when it opens up
    const t = lerp(0.3, 0.85, i / 4), s = jawAt(t), h = 0.045 * u * (i % 2 ? 0.75 : 1), g = new THREE.ConeGeometry(0.02 * u, h, 6); g.translate(0, h / 2, 0);
    g.applyQuaternion(new THREE.Quaternion().setFromUnitVectors(new V3(0, 1, 0), s.f.Y.clone())); const b = s.c.clone().addScaledVector(s.f.X, sd * s.a * 0.55).addScaledVector(s.f.Y, s.b * 0.75); g.translate(b.x, b.y, b.z);
    jawParts.push(toothC(g, [0.72, 0.66, 0.5]));
  }
  for (const g of jawParts) if (!g.attributes.normal) g.computeVertexNormals();
  const jawGeo = mergeGeometries(jawParts.map((g) => (g.index ? g.toNonIndexed() : g)));
  jawGeo.translate(-hinge.x, -hinge.y, -hinge.z); jawGeo.rotateX(JAW); jawGeo.translate(hinge.x, hinge.y, hinge.z);
  const tooth = (p, dir, h) => { const g = new THREE.ConeGeometry(0.024 * u, h, 6); g.translate(0, h / 2, 0);
    g.applyQuaternion(new THREE.Quaternion().setFromUnitVectors(new V3(0, 1, 0), dir)); g.translate(p.x, p.y, p.z);
    const c = new Float32Array(g.attributes.position.count * 3); for (let i = 0; i < c.length; i += 3) c.set([0.74, 0.68, 0.52], i); g.setAttribute('color', new THREE.BufferAttribute(c, 3)); return g; };
  for (const sd of [-1, 1]) for (let i = 0; i < 6; i++) {
    const t = lerp(0.56, 0.88, i / 5), p = prof(t), f = frame(t), base = C(t).addScaledVector(f.X, sd * p.a * 0.62).addScaledVector(f.Y, -p.b * 0.78);
    parts.push(tooth(base, f.Y.clone().negate(), 0.05 * u * (i % 2 ? 0.7 : 1)));
  }
  for (const sd of [-1, 1]) {                                                // ears: flat leaves swept back off the cranium
    const e = new THREE.ConeGeometry(0.13 * u, 0.5 * u, 10, 1); e.scale(1, 1, 0.32); e.translate(0, 0.25 * u, 0);
    e.applyQuaternion(new THREE.Quaternion().setFromEuler(new THREE.Euler(-0.55, 0, -sd * 1.15))); e.translate(sd * 0.4 * u, 0.3 * u, -0.22 * u);
    const c = new Float32Array(e.attributes.position.count * 3); for (let i = 0; i < c.length; i += 3) c.set(BONE.map((b) => b * 0.8), i); e.setAttribute('color', new THREE.BufferAttribute(c, 3));
    parts.push(e);
  }
  for (const g of parts) { if (!g.attributes.normal) g.computeVertexNormals(); }   // smooth normals per part before the non-indexed merge
  const geo = mergeGeometries(parts.map((g) => (g.index ? g.toNonIndexed() : g)));
  const PITCH = 0.62, cc = C(0.22), M = new THREE.Matrix4().makeRotationX(PITCH).multiply(new THREE.Matrix4().makeTranslation(-cc.x, -cc.y, -cc.z));
  geo.applyMatrix4(M);                                                        // cranium centre at the origin, snout pitched down toward the viewer
  const mesh = new THREE.Mesh(geo, new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.7, bumpMap: TEX.concrete, bumpScale: 0.9 }));
  mesh.castShadow = true;
  const H = hinge.clone().applyMatrix4(M); jawGeo.applyMatrix4(M); jawGeo.translate(-H.x, -H.y, -H.z);   // M only pitches about x, so the hinge axis stays x
  const jawPivot = new THREE.Group(); jawPivot.position.copy(H); mesh.add(jawPivot);
  const jawMesh = new THREE.Mesh(jawGeo, mesh.material); jawMesh.castShadow = true; jawPivot.add(jawMesh);
  return { mesh, jaw: jawPivot, eyes: SOCK.map((S) => S.c.clone().addScaledVector(S.n, -0.075 * u).applyMatrix4(M)), antlerBase: new V3(0, cc.y + prof(0.22).b - 0.1 * u, cc.z).applyMatrix4(M) };
}
// thin the body and stretch the arms and fingers by re-binding: verts and joints move together in bind space, then the skeleton is re-inverted
const THIN = [[/^Hips$/, 0.78], [/^Spine$/, 0.62], [/^Spine1$/, 0.72], [/^Spine2$/, 0.84], [/^Neck$/, 0.66], [/^Head$/, 0.3], [/Shoulder$/, 0.85],
  [/^(Left|Right)(Fore)?Arm$/, 0.6], [/Hand$/, 0.8], [/Hand(Thumb|Index|Middle|Ring|Pinky)\d$/, 0.72], [/(UpLeg|Leg)$/, 0.68], [/Foot$/, 0.9]];
const LONG = [[/^(Left|Right)Arm$/, 1.18], [/ForeArm$/, 1.25], [/Hand$/, 1.15], [/Hand(Index|Middle|Ring|Pinky)[123]$/, 1.6], [/HandThumb[123]$/, 1.3], [/^Neck$/, 1.35]];
function reshapeMonster() {
  const mesh = MON.mesh, sk = mesh.skeleton, bones = []; MON.fbx.traverse((o) => { if (o.isBone) bones.push(o); });
  const idx = new Map(bones.map((b, i) => [b, i])), skI = sk.bones.map((b) => idx.get(b));
  const nm = (b) => b.name.replace(/^mixamorig:?/, ''), pick = (tbl, n) => (tbl.find(([re]) => re.test(n)) || [0, 1])[1];
  sk.pose(); MON.root.updateMatrixWorld(true);
  const J = bones.map((b) => b.getWorldPosition(new V3()));
  const kid = (b) => { if (nm(b) === 'Head') return null; const cs = b.children.filter((c) => idx.has(c)); return cs.find((c) => /Middle1$/.test(nm(c))) || cs.find((c) => /(Spine\d?|Neck)$/.test(nm(c))) || cs[0] || null; };
  const A = bones.map(() => null), L = bones.map(() => 0), S = bones.map((b) => pick(LONG, nm(b))), F = bones.map((b) => pick(THIN, nm(b)));
  bones.forEach((b, i) => { const c = kid(b); if (c) { const d = J[idx.get(c)].clone().sub(J[i]); L[i] = d.length(); A[i] = d.divideScalar(L[i] || 1); } });
  bones.forEach((b, i) => { if (!A[i]) { let p = b.parent; while (p && idx.has(p) && !A[idx.get(p)]) p = p.parent; A[i] = p && idx.has(p) ? A[idx.get(p)].clone() : new V3(0, 1, 0); S[i] = 1; } });
  const D = bones.map(() => new V3()), roots = bones.filter((b) => !idx.has(b.parent)), order = [];
  const walk = (b) => { order.push(b); const i = idx.get(b); for (const c of b.children) { if (!idx.has(c)) continue; const j = idx.get(c);
    D[j].copy(D[i]).addScaledVector(A[i], (S[i] - 1) * clamp(J[j].clone().sub(J[i]).dot(A[i]), 0, L[i])); walk(c); } };
  roots.forEach(walk);
  const geo = mesh.geometry, pos = geo.attributes.position, si = geo.attributes.skinIndex, sw = geo.attributes.skinWeight, v = new V3(), o = new V3(), p = new V3(), q = new V3();
  for (let k = 0; k < pos.count; k++) {
    v.fromBufferAttribute(pos, k).applyMatrix4(mesh.bindMatrix); o.set(0, 0, 0); let wt = 0;
    for (let c = 0; c < 4; c++) {
      const w = sw.getComponent(k, c); if (w <= 0) continue; const i = skI[si.getComponent(k, c)], t = clamp(q.copy(v).sub(J[i]).dot(A[i]), 0, L[i]);
      p.copy(J[i]).addScaledVector(A[i], t);
      q.copy(v).sub(p).multiplyScalar(F[i]).add(p).add(D[i]).addScaledVector(A[i], (S[i] - 1) * t);
      o.addScaledVector(q, w); wt += w;
    }
    if (wt > 0) { o.divideScalar(wt).applyMatrix4(mesh.bindMatrixInverse); pos.setXYZ(k, o.x, o.y, o.z); }
  }
  pos.needsUpdate = true; geo.computeBoundingBox(); geo.computeBoundingSphere();
  for (const b of order) { const i = idx.get(b); if (D[i].lengthSq() > 1e-14) { b.parent.updateWorldMatrix(true, false); b.position.copy(b.parent.worldToLocal(J[i].clone().add(D[i]))); } b.updateMatrixWorld(true); }
  sk.calculateInverses();
  const Jn = (n) => { const b = bones.find((x) => nm(x) === n); return b ? J[idx.get(b)].clone().add(D[idx.get(b)]) : null; };
  const O = Jn('Spine1'), U = Jn('Neck').sub(Jn('Spine')).normalize(), R0 = Jn('LeftArm').sub(Jn('RightArm'));
  const R = R0.clone().addScaledVector(U, -R0.dot(U)).normalize(), Fw = new V3().crossVectors(R, U).normalize();
  const yS = Jn('Spine').sub(O).dot(U), yN = Jn('Neck').sub(O).dot(U), yS2 = Jn('Spine2').sub(O).dot(U), hw = R0.length() * 0.5 * 0.85;
  MON.ribs = { O, U, R, F: Fw, Y: new THREE.Vector4(yS + 0.3 * -yS, yN - 0.2 * (yN - yS2), hw, hw * 0.75) };
  log(`ribs frame: half width ${hw.toFixed(3)} rib zone ${MON.ribs.Y.x.toFixed(3)}..${MON.ribs.Y.y.toFixed(3)} U ${U.toArray().map((x) => x.toFixed(2))} F ${Fw.toArray().map((x) => x.toFixed(2))}`);
  const J0 = (n) => { const b = bones.find((x) => nm(x) === n); return b ? J[idx.get(b)] : null; }, reach = Jn('LeftHandMiddle4') ? Jn('LeftHandMiddle4').distanceTo(Jn('LeftArm')) / J0('LeftHandMiddle4').distanceTo(J0('LeftArm')) : 0;
  log(`wendigo reshaped: ${pos.count} verts, ${bones.length} bones, hips parent scale ${MON.bones.Hips.parent.getWorldScale(new V3()).x.toFixed(4)}, arm reach x${reach.toFixed(2)}`);
}
function addClaws(bh) {
  const mat = new THREE.MeshStandardMaterial({ color: '#2a251f', roughness: 0.38 }); MON.root.updateMatrixWorld(true); let n = 0;
  for (const [name, b] of Object.entries(MON.bones)) {
    const m = /^(Left|Right)Hand(Thumb|Index|Middle|Ring|Pinky)4$/.exec(name); if (!m || !b.parent) continue;
    const tip = b.getWorldPosition(new V3()), base = b.parent.getWorldPosition(new V3()), ax = tip.clone().sub(base).normalize(), dn = new V3(0, -1, 0);
    const Lc = 0.05 * bh * (m[2] === 'Thumb' ? 0.65 : 1);
    const { g } = taperTube([tip.clone().addScaledVector(ax, -0.25 * Lc), tip.clone().addScaledVector(ax, 0.4 * Lc).addScaledVector(dn, 0.05 * Lc), tip.clone().addScaledVector(ax, 0.85 * Lc).addScaledVector(dn, 0.25 * Lc), tip.clone().addScaledVector(ax, Lc).addScaledVector(dn, 0.45 * Lc)], 0.13 * Lc, 0.01 * Lc, 14, 7);
    const c = new THREE.Mesh(g, mat); c.castShadow = true; b.parent.attach(c); n++;
  }
  log(`claws ${n}`);
}
async function loadMonster() {
  const loader = new FBXLoader(loading);
  const [fbx, tex] = await Promise.all([
    loader.loadAsync('./vendor/chars/Character_Monster_06.fbx'),
    new THREE.TextureLoader(loading).loadAsync('./vendor/chars/Character_Monster_06.png'),
  ]);
  tex.colorSpace = THREE.SRGBColorSpace; tex.anisotropy = 8;
  const skin = new THREE.MeshStandardMaterial({ map: tex, bumpMap: tex, bumpScale: 2.2, roughness: 0.64 });
  skin.onBeforeCompile = (shd) => {                                          // pale hide, ribs pressed through the chest (bind-space torso frame, so they ride the skinning)
    const R = MON.ribs;
    Object.assign(shd.uniforms, { uRO: { value: R.O }, uRU: { value: R.U }, uRR: { value: R.R }, uRF: { value: R.F }, uRY: { value: R.Y }, uRibBump: { value: 1.4 } });
    shd.vertexShader = shd.vertexShader.replace('#include <common>', '#include <common>\nvarying vec3 vBind;').replace('#include <skinning_vertex>', `#include <skinning_vertex>
      #ifdef USE_SKINNING
        vBind = (bindMatrix * vec4(position, 1.0)).xyz;
      #else
        vBind = position;
      #endif`);
    const nfm = THREE.ShaderChunk.normal_fragment_maps.replace('dHdxy_fwd()', '( dHdxy_fwd() + vec2( dFdx( ribH ), dFdy( ribH ) ) * uRibBump )');
    if (nfm === THREE.ShaderChunk.normal_fragment_maps) console.warn('rib bump patch missed');
    shd.fragmentShader = shd.fragmentShader.replace('#include <common>', '#include <common>\nuniform vec3 uRO, uRU, uRR, uRF; uniform vec4 uRY; uniform float uRibBump; varying vec3 vBind;')
      .replace('#include <map_fragment>', `
      vec4 texel = texture2D(map, vMapUv);
      float lum = dot(texel.rgb, vec3(0.299, 0.587, 0.114));
      float k = mix(0.5, 1.0, clamp(pow(lum / 0.1, 0.7), 0.16, 1.0));
      vec3 rq = vBind - uRO; float ry = dot(rq, uRU), rx = dot(rq, uRR), rz = dot(rq, uRF);
      float yy = (ry - uRY.x) / (uRY.y - uRY.x), ax = abs(rx) / uRY.z, front = smoothstep(-0.45, 0.2, rz / uRY.w);
      float ribM = smoothstep(0.0, 0.08, yy - 0.3 * (1.0 - smoothstep(0.05, 0.6, ax))) * (1.0 - smoothstep(0.86, 1.0, yy)) * front * (1.0 - smoothstep(0.85, 1.08, ax));
      float band = smoothstep(0.2, 0.9, 0.5 + 0.5 * cos(6.2831853 * (yy + 0.32 * ax * ax) * 7.0));
      float ribP = mix(0.72, band, smoothstep(0.035, 0.09, ax)), ribH = ribM * ribP;
      float hollow = front * smoothstep(-0.5, -0.12, yy) * (1.0 - smoothstep(-0.02, 0.2, yy)) * (1.0 - smoothstep(0.45, 0.9, ax));
      float shade = mix(1.0, mix(0.48, 1.06, ribP), ribM * 0.85) * (1.0 - 0.32 * hollow);
      diffuseColor.rgb *= mix(vec3(0.30, 0.31, 0.30), vec3(0.80, 0.78, 0.72), smoothstep(0.25, 1.0, k)) * k * shade;`)
      .replace('#include <normal_fragment_maps>', nfm);
  };
  MON.skin = skin;
  fbx.traverse((o) => {
    if (o.isMesh) { o.material = skin; o.castShadow = true; o.frustumCulled = false; MON.mesh = o; }
    if (o.isBone) MON.bones[o.name.replace('mixamorig', '')] = o;
  });
  MON.root.add(fbx); MON.fbx = fbx; MON.skeleton = MON.mesh.skeleton;
  MON.root.updateMatrixWorld(true);
  MON.bindHeight = new THREE.Box3().setFromObject(fbx).getSize(new V3()).y;
  MON.pScale = MON.bones.Hips.parent.getWorldScale(new V3()).y;
  const head = MON.bones.Head, hp = head.getWorldPosition(new V3()), headLen = hp.distanceTo(MON.bones.HeadTop_End.getWorldPosition(new V3()));
  const rig = new THREE.Group(); rig.quaternion.copy(head.getWorldQuaternion(new THREE.Quaternion())).invert(); rig.scale.setScalar(1 / head.getWorldScale(new V3()).x); head.add(rig);
  MON.headLen = headLen; MON.rig = rig;
  {
    MON.skeleton.pose(); MON.root.updateMatrixWorld(true);
    const geo = MON.mesh.geometry, si = geo.attributes.skinIndex, sw = geo.attributes.skinWeight, pos = geo.attributes.position;
    const hi = MON.skeleton.bones.indexOf(head), v = new V3(), bb = new THREE.Box3();
    for (let i = 0; i < pos.count; i++) {
      let w = 0; for (let k = 0; k < 4; k++) if (si.getComponent(i, k) === hi) w += sw.getComponent(i, k);
      if (w > 0.6) bb.expandByPoint(rig.worldToLocal(MON.mesh.localToWorld(v.fromBufferAttribute(pos, i))));
    }
    MON.skull = bb;
  }
  const SK = MON.skull, sh = SK.max.y - SK.min.y, sdep = SK.max.x - SK.min.x, swd = SK.max.z - SK.min.z, u = 0.5 * (sdep + swd);
  reshapeMonster(); MON.skeleton.pose(); MON.root.updateMatrixWorld(true); addClaws(MON.bindHeight);
  const face = new THREE.Group(); face.rotation.y = Math.PI / 2; face.position.set(0.5 * (SK.min.x + SK.max.x), 0, 0.5 * (SK.min.z + SK.max.z)); rig.add(face); MON.face = face;
  const DS = buildDeerSkull(u); DS.mesh.position.set(0, 0.24 * u, 0.04 * u); face.add(DS.mesh); MON.deerSkull = DS.mesh; MON.jaw = DS.jaw; log(`deer skull u ${u.toFixed(3)} head h/u ${(sh / u).toFixed(2)} depth ${sdep.toFixed(3)} width ${swd.toFixed(3)} bindH ${MON.bindHeight.toFixed(2)}`);
  const eyeMat = new THREE.MeshBasicMaterial({ color: new THREE.Color(0.8, 2.4, 2.8) });
  for (const e of DS.eyes) {
    const ep = e.clone().add(DS.mesh.position);
    const eye = new THREE.Mesh(new THREE.SphereGeometry(0.075 * u, 16, 12), eyeMat); eye.position.copy(ep); face.add(eye); MON.eyes.push(eye);
    const gl = new THREE.Sprite(new THREE.SpriteMaterial({ map: TEX.glow, color: new THREE.Color(0.55, 1.6, 1.8), blending: THREE.AdditiveBlending, depthWrite: false, transparent: true }));
    gl.position.copy(ep).add(new V3(0, 0, 0.06 * u)); gl.scale.setScalar(0.06); face.add(gl); MON.glows.push(gl);
    const halo = new THREE.Sprite(new THREE.SpriteMaterial({ map: TEX.glow, color: new THREE.Color(0.35, 1.1, 1.3), blending: THREE.AdditiveBlending, depthWrite: false, depthTest: false, transparent: true, opacity: 0 }));
    halo.renderOrder = 10; halo.position.copy(gl.position); face.add(halo); (MON.halos ||= []).push(halo);
  }
  MON.EYE = { up: DS.eyes[0].y + DS.mesh.position.y, fwd: DS.eyes[0].z + DS.mesh.position.z, side: Math.abs(DS.eyes[0].x) };
  MON.eyeMat = eyeMat; MON.eyeLight = new THREE.PointLight('#8ff2ff', 0.0, 2, 2); MON.eyeLight.position.set(0, MON.EYE.up, MON.EYE.fwd + 0.5 * u); face.add(MON.eyeLight);
  MON.antlers = buildAntlers(3.4 * u, 0.28 * u); MON.antlers.position.copy(DS.antlerBase).add(DS.mesh.position); MON.antlers.rotation.x = -0.12; face.add(MON.antlers);
  MON.skeleton.pose();
  // Mixamo mocap -> this rig: each bone follows the mocap's world rotation from its rest, applied to the monster's rest bent into the mocap's rest directions, baked to local keys at 30 fps.
  MON.mixer = new THREE.AnimationMixer(fbx);
  const files = { walk: 'Fantasy_SciFi_zombie_walk', run: 'Movement_run_1', roar: 'Fantasy_SciFi_mutant_roaring', attack: 'Fantasy_SciFi_zombie_attack', idle: 'Fantasy_SciFi_mutant_breathing_idle',
    swipe: 'Fantasy_SciFi_mutant_swiping', scream: 'Fantasy_SciFi_zombie_scream', flinch: 'Emoting_getting_hit', crawl: 'Fantasy_SciFi_zombie_crawl' };
  MON.skeleton.pose(); MON.root.updateMatrixWorld(true);
  const order = []; fbx.traverse((o) => { if (o.isBone) order.push(o); });
  const bare = (n) => n.replace(/^mixamorig:?/, ''), Qt = THREE.Quaternion;
  const lead = (b) => b.children.find((c) => /Middle1|Neck$|Spine\d?$|Leg$|Foot$|ToeBase$|ForeArm$|Hand$|Arm$|Head$/.test(bare(c.name)) && c.isBone) || null;
  const hb = MON.bones.Hips.position.clone(), restW = new Map(), restL = new Map();
  for (const b of order) { restW.set(b, b.getWorldQuaternion(new Qt())); restL.set(b, b.quaternion.clone()); }
  const mocap = await Promise.all(Object.entries(files).map(async ([id, file]) => [
    id, await loader.loadAsync(`./vendor/mocap/${file}.fbx`),
  ]));
  for (const [k, src] of mocap) {
    const clip = src.animations[0], SB = {};
    src.traverse((o) => { if (o.isBone) { o.name = bare(o.name); SB[o.name] = o; } });
    clip.tracks = clip.tracks.filter((tr) => !tr.name.endsWith('.scale'));
    src.updateMatrixWorld(true);
    const unit = hb.y / SB.Hips.position.y;                                   // mocap units -> rig units, from rest hip height
    const aligned = new Map(), sRestInv = new Map(); let matched = 0;
    for (const b of order) {
      const n = bare(b.name), s = SB[n]; if (!s) continue; matched++;
      sRestInv.set(b, s.getWorldQuaternion(new Qt()).invert());
      let q = restW.get(b).clone(); const bc = lead(b), sc = bc && SB[bare(bc.name)];
      if (bc && sc && n !== 'Hips') {
        const dC = bc.getWorldPosition(new V3()).sub(b.getWorldPosition(new V3())).normalize();
        const dS = sc.getWorldPosition(new V3()).sub(s.getWorldPosition(new V3())).normalize();
        q = new Qt().setFromUnitVectors(dC, dS).multiply(q);
      }
      aligned.set(b, q);
    }
    const mx = new THREE.AnimationMixer(src); mx.clipAction(clip).play();
    const N = Math.max(2, Math.round(clip.duration * 30) + 1), times = new Float32Array(N), vals = new Map(order.map((b) => [b, new Float32Array(N * 4)]));
    const hipsPos = new Float32Array(N * 3), Wq = new Map(), q = new Qt();
    for (let f = 0; f < N; f++) {
      const t = Math.min(clip.duration, f / 30); times[f] = t; mx.setTime(t); src.updateMatrixWorld(true);
      for (const b of order) {
        const s = SB[bare(b.name)], pw = b.parent.isBone ? Wq.get(b.parent) : b.parent.getWorldQuaternion(new Qt());
        const w = s && aligned.has(b) ? s.getWorldQuaternion(new Qt()).multiply(sRestInv.get(b)).multiply(aligned.get(b)) : pw.clone().multiply(restL.get(b));
        Wq.set(b, w); q.copy(pw).invert().multiply(w); vals.get(b).set([q.x, q.y, q.z, q.w], f * 4);
      }
      const p = SB.Hips.position; hipsPos.set([p.x, p.y, p.z], f * 3);
    }
    const x0 = hipsPos[0], z0 = hipsPos[2], dx = hipsPos[(N - 1) * 3] - x0, dz = hipsPos[(N - 1) * 3 + 2] - z0;
    MON.stride[k] = (Math.hypot(dx, dz) * unit) / clip.duration;                // rig units / s of root travel (0 for in-place clips)
    // hips stay over the root horizontally (only the vertical bob is kept): the body is always exactly where sim.js put it,
    // so verify.mjs collision checks match what renders (the zombie walk drifted the body up to 1.3 m off its root)
    let dev = 0;
    for (let f = 0; f < N; f++) { const o = f * 3, kf = f / (N - 1); dev = Math.max(dev, Math.hypot(hipsPos[o] - x0 - dx * kf, hipsPos[o + 2] - z0 - dz * kf) * unit); hipsPos[o] = hb.x; hipsPos[o + 1] *= unit; hipsPos[o + 2] = hb.z; }
    const tracks = order.filter((b) => SB[bare(b.name)]).map((b) => new THREE.QuaternionKeyframeTrack(`${b.name}.quaternion`, times, vals.get(b)));
    tracks.push(new THREE.VectorKeyframeTrack(`${MON.bones.Hips.name}.position`, times, hipsPos));
    const a = MON.mixer.clipAction(new THREE.AnimationClip(k, clip.duration, tracks)); a.play(); a.enabled = false; MON.actions[k] = a;
    log(`mocap ${k}: ${files[k]} ${clip.duration.toFixed(2)}s bones ${matched}/${order.length} travel ${(Math.hypot(dx, dz) * unit * MON.pScale).toFixed(2)} hipdrift ${(dev * MON.pScale).toFixed(2)} (pinned)`);
  }
  MON.skeleton.pose();
  MON.root.traverse((o) => { if (o.isMesh) for (const mt of [].concat(o.material)) wallClipMat(mt); });
}
// wall clip: camera in the cabin, Wendigo outside -> any part of it past a wall's inner face is discarded, except inside an open door's opening
const WCLIP = { uWcOn: { value: 0 }, uWcN: { value: new V3(0, 0, 1) }, uWcT: { value: new V3(1, 0, 0) }, uWcC: { value: new V3() }, uWcD: { value: 0 }, uWcHalf: { value: -1 }, uWcTop: { value: -1e9 } };
function wallClipMat(mat) {                                                 // shared materials (antlers, claws, eyes) are patched once
  if (mat.userData.wclip) return; mat.userData.wclip = true;
  const prev = mat.onBeforeCompile;
  mat.onBeforeCompile = (shd, r) => {
    if (prev) prev.call(mat, shd, r);
    Object.assign(shd.uniforms, WCLIP);
    shd.vertexShader = 'varying vec3 vWClip;\n' + shd.vertexShader.replace('#include <project_vertex>', '#include <project_vertex>\n  vWClip = (modelMatrix * vec4(transformed, 1.0)).xyz;');
    shd.fragmentShader = 'uniform vec3 uWcN, uWcT, uWcC; uniform float uWcOn, uWcD, uWcHalf, uWcTop; varying vec3 vWClip;\n' + shd.fragmentShader.replace('void main() {',
      'void main() {\n  if (uWcOn > 0.5 && dot(vWClip, uWcN) < uWcD && (abs(dot(vWClip - uWcC, uWcT)) > uWcHalf || vWClip.y > uWcTop)) discard;');
  };
  mat.customProgramCacheKey = () => 'wclip-' + mat.uuid;
}
function clipToWall(mx, mz, front, back) {
  const C = S.CAB, ox = Math.abs(mx - C.x) - C.W / 2, oz = Math.abs(mz - C.z) - C.D / 2, u = WCLIP;
  u.uWcOn.value = 1; u.uWcHalf.value = -1; u.uWcTop.value = -1e9;
  if (oz >= ox) {
    const sz = Math.sign(mz - C.z), open = (sz > 0 ? front : back) > 0.3;
    u.uWcN.value.set(0, 0, sz); u.uWcD.value = sz * C.z + C.D / 2 - C.T; u.uWcT.value.set(1, 0, 0); u.uWcC.value.set(C.x, 0, 0);
    if (open) { u.uWcHalf.value = (sz > 0 ? C.doorHalf : C.backHalf) - 0.03; u.uWcTop.value = S.CAB_Y + (sz > 0 ? C.doorH : C.backH) - 0.03; }
  } else { const sx = Math.sign(mx - C.x); u.uWcN.value.set(sx, 0, 0); u.uWcD.value = sx * C.x + C.W / 2 - C.T; }
}
const monSpeed = (k) => {                                                   // metres of root travel per second of clip, at the Wendigo's size
  const s = (MON.height / MON.bindHeight) * 0.93, v = (MON.stride[k] || 0) * MON.pScale * s;
  return v > (k === 'run' ? 1.2 : 0.45) ? v : k === 'run' ? 3.5 : 1.1;
};
function placeMonster(x, y, z, yaw) {
  const s = MON.height / MON.bindHeight; MON.root.scale.set(s * 0.93, s, s * 0.93);
  MON.root.position.set(x, y, z); MON.root.rotation.set(0, yaw, 0); MON.root.updateMatrixWorld(true);
}
function poseMonster(moves) {
  for (const [k, a] of Object.entries(MON.actions)) {
    const [w, tm] = moves[k] || [0, 0], d = a.getClip().duration;
    a.enabled = w > 0.001; a.setEffectiveWeight(w); a.time = ((tm % d) + d) % d;
  }
  MON.mixer.update(0); MON.root.updateMatrixWorld(true);
}
function headLook(target, amt) {
  if (amt <= 0) return;
  const head = MON.bones.Head; MON.root.updateMatrixWorld(true);
  const want = target.clone().sub(head.getWorldPosition(new V3())).normalize();
  const fwd = new V3(1, 0, 0).applyQuaternion(MON.rig.getWorldQuaternion(new THREE.Quaternion())).normalize();
  const full = new THREE.Quaternion().setFromUnitVectors(fwd, want), ang = 2 * Math.acos(Math.min(1, Math.abs(full.w)));
  const dq = new THREE.Quaternion().slerp(full, Math.min(amt, ang > 1e-4 ? 1.2 / ang : 1));
  const wq = head.getWorldQuaternion(new THREE.Quaternion()), pq = head.parent.getWorldQuaternion(new THREE.Quaternion()).invert();
  head.quaternion.copy(pq.multiply(dq.multiply(wq))); MON.root.updateMatrixWorld(true);
}
function setGlow(k, halo = 0) {                                            // halo: v4 stare boost so two eyes read on a phone from 14 m
  MON.eyeMat.color.setRGB(0.25 + 0.6 * k, 0.6 + 2.2 * k, 0.7 + 2.6 * k);
  for (const g of MON.glows) { g.material.opacity = Math.min(1, k) * 0.85; g.scale.setScalar(0.05 + 0.07 * k + 0.05 * halo); }
  const far = clamp(camera.position.distanceTo(MON.root.position) / 8, 1, 1.7);
  for (const g of MON.halos || []) { g.material.opacity = Math.min(1, 0.8 * halo); g.scale.setScalar((0.12 + 0.24 * halo) * far); }
  MON.eyeLight.intensity = 0.25 * k + 0.6 * halo;
}
const monsterHead = () => MON.bones.Head.getWorldPosition(new V3()).add(new V3(0, MON.headLen * 0.5 * MON.root.scale.y, 0));
const oneShot = (name, tt, idleT) => {                                      // play a one-shot clip, then settle into breathing idle
  const d = MON.actions[name].getClip().duration, w = 1 - smooth((tt - (d - 0.45)) / 0.4);
  return { [name]: [w, Math.min(d - 0.02, Math.max(0, tt))], idle: [1 - w, idleT] };
};

// ------------------------------------------------------------------ post: bloom + grade (vignette, fine grain, split tone)
const composer = new EffectComposer(renderer, new THREE.WebGLRenderTarget(W, H, { type: THREE.HalfFloatType, samples: touch ? 0 : 2 })); composer.setPixelRatio(1); composer.setSize(W, H);
composer.addPass(new RenderPass(scene, camera));
const bloom = new UnrealBloomPass(new THREE.Vector2(W, H), 0.45, 0.5, 1.0); composer.addPass(bloom);
composer.addPass(new OutputPass());
const grade = new ShaderPass({
  uniforms: { tDiffuse: { value: null }, uTime: { value: 0 }, uVig: { value: 0.55 }, uGrain: { value: 0.022 }, uCA: { value: 0.0025 }, uTone: { value: 1 }, uRed: { value: 0 }, uExpo: { value: 1 }, uGam: { value: 1 }, uCrush: { value: 0 }, uCold: { value: 0 } },
  vertexShader: 'varying vec2 vUv; void main(){ vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
  fragmentShader: `uniform sampler2D tDiffuse; uniform float uTime, uVig, uGrain, uCA, uTone, uRed, uExpo, uGam, uCrush, uCold; varying vec2 vUv;
    float h(vec2 p){ return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453); }
    void main(){
      vec2 c = vUv - 0.5; float r2 = dot(c, c); vec2 off = c * uCA * r2 * 4.0;
      vec3 col = vec3(texture2D(tDiffuse, vUv + off).r, texture2D(tDiffuse, vUv).g, texture2D(tDiffuse, vUv - off).b);
      col = pow(max(col * uExpo - uCrush, 0.0) / (1.0 - uCrush), vec3(uGam));                       // v4: darker exposure, crushed blacks, more contrast
      col *= mix(1.0, smoothstep(0.95, 0.12, r2 * 1.7), uVig);
      { float lc = dot(col, vec3(0.299, 0.587, 0.114)); col = mix(col, lc * vec3(0.78, 0.95, 1.12), uCold * (1.0 - smoothstep(0.05, 0.5, lc))); }   // cold blue-grey shadows
      col = mix(col, col * vec3(1.0, 0.55, 0.5) + vec3(0.06, 0.0, 0.0) * smoothstep(0.08, 0.5, r2), uRed * smoothstep(0.05, 0.45, r2));
      float l = dot(col, vec3(0.299, 0.587, 0.114));
      col += uTone * (vec3(-0.016, 0.014, 0.020) * (1.0 - l) + vec3(0.02, 0.008, -0.012) * l);
      col += (h(vUv * vec2(1920.0, 1080.0) + fract(uTime * 7.31) * 113.0) - 0.5) * uGrain;
      gl_FragColor = vec4(col, 1.0); }`,
});
composer.addPass(grade);

const dirOf = (yaw, pitch) => new V3(-Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch), -Math.cos(yaw) * Math.cos(pitch));
const insideCabin = (x, z) => (Math.abs(x) < 3.2 ? smooth(Math.min((3.6 - z) / 1.0, (z + 3.6) / 0.9)) : 0);
function nightLook({ fog = 0.05, ambient = 0.45, moonI = 0.5 } = {}) {
  MON.root.visible = true;
  scene.fog.color.set('#0f2a31'); scene.fog.density = fog; hemi.intensity = ambient * 1.9; hemi.color.set('#40707c'); hemi.groundColor.set('#0d1413'); moon.intensity = moonI * 1.7;
  bloom.strength = 0.35; bloom.threshold = 1.5; bloom.radius = 0.5; grade.uniforms.uVig.value = 0.55; grade.uniforms.uTone.value = 1; grade.uniforms.uGrain.value = 0.022; grade.uniforms.uRed.value = 0;
  grade.uniforms.uExpo.value = 1; grade.uniforms.uGam.value = 1; grade.uniforms.uCrush.value = 0; grade.uniforms.uCold.value = 0; DARK.on = false;
  spot.decay = 2; spot.penumbra = 0.3; spot.map = TEX.cookie; spot.color.set('#ffe8cc'); spot.visible = BEAM.visible = FL.group.visible = true; spot.shadow.bias = -0.0004;
  BEAM.material.uniforms.uInt.value = 0.4; BEAM.material.uniforms.uNearA.value = 0.0; BEAM.material.uniforms.uNearB.value = 0.12; FL.lensMat.color.setRGB(9, 7, 4.5); BOUNCE.intensity = 0; HOOK.reset();
}
function placeCam(x, y, z, yaw, pitch, roll = 0, fov = 62) {
  camera.position.set(x, y, z); camera.rotation.set(pitch, yaw, roll);
  if (camera.fov !== fov) { camera.fov = fov; camera.updateProjectionMatrix(); }
  camera.updateMatrixWorld(true); SKY.position.copy(camera.position);
}
function lookAtCam(pos, look, roll = 0, fov = 62) { const d = look.clone().sub(pos); placeCam(pos.x, pos.y, pos.z, Math.atan2(-d.x, -d.z), Math.atan2(d.y, Math.hypot(d.x, d.z)), roll, fov); }
const shake = (t, amp, f = 1.3, sd = 0) => new V3(n1(t * f, sd + 1) * amp, n1(t * f, sd + 2) * amp, n1(t * f, sd + 3) * amp);
// first solid surface along a ray (ground, cabin walls/floor/ceiling, props, trunks, the Wendigo); used for flashlight attenuation + the v2 debug rays
function probe(o, d, maxD, doors, mon) {
  for (let s = 0.12; s < maxD; s += 0.07) {
    const x = o.x + d.x * s, y = o.y + d.y * s, z = o.z + d.z * s;
    if (y < fY(x, z) - 0.01) return s;
    if (Math.abs(x) < 3.0 && Math.abs(z) < 3.5 && y > S.FLOOR_Y + S.CAB.H) return s;
    if (mon && Math.hypot(x - mon.x, z - mon.z) < 0.42 && y < mon.y + 2.5 && y > mon.y) return s;
    const hit = S.overlaps(x, z, 0.02, doors);
    if (hit) { const top = hit === 'cabin' || hit === 'frontDoor' || hit === 'backDoor' ? S.FLOOR_Y + S.CAB.H : hit === 'tree' ? 99 : hit === 'bench' ? S.FLOOR_Y + 0.9 : gY(x, z) + (hit === 'crate' ? 0.9 : hit === 'log' ? 0.8 : hit === 'generator' ? 1.4 : 2.4); if (y < top) return s; }
  }
  return maxD;
}
function updateMarkers() {                                                   // reflective markers flare when the beam sweeps across them
  const sp = spot.position, dir = spot.target.position.clone().sub(sp).normalize(), cosA = Math.cos(spot.angle * 1.05), c = new THREE.Color(), on = spot.visible && spot.intensity > 1;
  MARKERS.pos.forEach((p, i) => {
    const v = p.clone().sub(sp), d = v.length(), k = on && d < 26 ? smooth((v.dot(dir) / d - cosA) / 0.05) * (1 - smooth((d - 14) / 12)) : 0;
    MARKERS.plates.setColorAt(i, c.setRGB(0.05 + 2.6 * k, 0.02 + 0.55 * k, 0.015 + 0.3 * k));
  });
  MARKERS.plates.instanceColor.needsUpdate = true;
}
function updateLantern(t, k = 1) { CABIN.lanLight.intensity = 55 * k * (0.8 + 0.2 * n1(t * 9, 4)); CABIN.flame.scale.y = 2 + 0.3 * n1(t * 11, 6); }

// ------------------------------------------------------------------ v4: dark interiors, dying lantern, dust + moths in the light, the snapping sapling, the Wendigo's procedural life
const DARK = { on: false };
function updateBulb(t) {                                                    // the cabin's only lamp: a dying lantern, weak, sputters and drops out
  const drop = hash2(Math.floor(t * 2.7), 22) < 0.24 ? (hash2(Math.floor(t * 19), 21) < 0.6 ? 0.06 : 0.45) : 1;
  const k = (0.62 + 0.38 * n1(t * 13, 4)) * drop;
  CABIN.lanLight.intensity = 15 * k; CABIN.lanLight.distance = 9; CABIN.lanLight.color.set('#ffa652');
  CABIN.flame.scale.y = (1.1 + 0.45 * n1(t * 11, 6)) * (0.35 + 0.65 * drop); CABIN.candle.intensity = 0;
}
function darkGrade(inside, inShed) {                                        // cover look: low exposure, crushed blacks, cold shadows, heavy vignette + grain; deepest indoors
  const d = Math.max(inside, 0.85 * inShed), u = grade.uniforms; DARK.on = true;
  u.uExpo.value = lerp(1.12, 0.88, d); u.uGam.value = lerp(0.98, 1.14, d); u.uCrush.value = lerp(0.004, 0.016, d);   // outdoors stays at the cover's teal forest level
  u.uVig.value = lerp(0.62, 0.92, d); u.uGrain.value = lerp(0.03, 0.045, d); u.uCold.value = lerp(0.25, 0.6, d);
  for (const l of CABIN.moonSpots) { l.visible = inside > 0.01; l.intensity = 520 * inside; }
}
const insideShed = (x, z) => { const s = S.SHED; return smooth(Math.min(x - s.x0, s.x1 + 0.6 - x, z - s.z0, s.z1 - z) / 0.9); };
const MOTES = (() => {                                                      // dust in the flashlight cone + moths around every lamp
  const mk = (n, size) => { const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(n * 3), 3)); g.setAttribute('color', new THREE.BufferAttribute(new Float32Array(n * 3), 3));
    const m = new THREE.Points(g, new THREE.PointsMaterial({ size, map: TEX.glow, vertexColors: true, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, fog: false })); m.frustumCulled = false; m.renderOrder = 9; scene.add(m); return m; };
  const r = mulberry32(77), rnd = (n) => Array.from({ length: n }, () => [r(), r(), r(), r(), r()]);
  return { dust: mk(320, 0.013), moth: mk(36, 0.05), rd: rnd(320), rm: rnd(36) };
})();
function updateMotes(t, beamK, lamps) {                                     // lamps: [{ p: V3, k }]
  const { dust, moth, rd, rm } = MOTES, sp = spot.position, dir = spot.target.position.clone().sub(sp).normalize(), cosA = Math.cos(spot.angle * 0.95), c = camera.position, B = 4.0;
  const P = dust.geometry.attributes.position, Cc = dust.geometry.attributes.color, q = new V3();
  rd.forEach(([a, b, d, e, f], i) => {
    const wx = a * 97 + 0.3 * Math.sin(t * (0.3 + e * 0.4) + f * 6) + t * 0.06, wy = b * 41 + 0.2 * Math.sin(t * (0.25 + f * 0.3) + e * 5) - t * 0.035, wz = d * 89 + 0.3 * Math.cos(t * (0.28 + d * 0.3) + a * 6);
    const wrap = (w, o, s) => o - s / 2 + (((w - (o - s / 2)) % s) + s) % s;
    const x = wrap(wx, c.x, B), y = wrap(wy, c.y, 2.6), z = wrap(wz, c.z, B); P.setXYZ(i, x, y, z);
    q.set(x, y, z).sub(sp); const along = q.dot(dir), L = q.length(), edge = Math.max(Math.abs(x - c.x) / (B / 2), Math.abs(z - c.z) / (B / 2), Math.abs(y - c.y) / 1.3);
    const lit = beamK * (along > 0.25 ? smooth((along / L - cosA) / 0.03) : 0) * Math.exp(-along * 0.3) * (1 - smooth((edge - 0.7) / 0.3)) * (0.6 + 0.4 * Math.sin(t * 3 + i));
    Cc.setXYZ(i, 1.1 * lit, 0.95 * lit, 0.75 * lit);
  });
  P.needsUpdate = Cc.needsUpdate = true;
  const MP = moth.geometry.attributes.position, MC = moth.geometry.attributes.color;
  rm.forEach(([a, b, d, e, f], i) => {
    const L = lamps[i % Math.max(1, lamps.length)]; if (!L || L.k <= 0.02) { MC.setXYZ(i, 0, 0, 0); return; }
    const sp2 = 1.5 + 2.5 * a, R = 0.18 + 0.35 * b, x = L.p.x + R * Math.sin(t * sp2 + f * 6) + 0.08 * Math.sin(t * 13 * e + d * 9), y = L.p.y - 0.1 + 0.25 * Math.sin(t * (1.1 + d) + e * 4) + 0.05 * Math.sin(t * 17 * d), z = L.p.z + R * Math.cos(t * sp2 * 0.8 + a * 6);
    MP.setXYZ(i, x, y, z); const flap = 0.5 + 0.5 * Math.abs(Math.sin(t * (28 + 9 * e) + i)), k = L.k * flap * 0.55; MC.setXYZ(i, k, 0.85 * k, 0.6 * k);
  });
  MP.needsUpdate = MC.needsUpdate = true;
}
const SAPLING = (() => {                                                    // dead sapling outside the shed: snaps, whips, top folds over, twigs rain and settle
  const [sx, sz] = S.STALK_SNAP, gy = gY(sx, sz), g = new THREE.Group(); g.position.set(sx, gy - 0.05, sz); g.scale.setScalar(1.3); world.add(g);
  const mat = new THREE.MeshStandardMaterial({ color: '#c9c2b4', roughness: 0.9, bumpMap: TEX.bark, bumpScale: 1.4 });
  const tube = (pts, r0, r1, parent) => { const m = new THREE.Mesh(taperTube(pts.map((p) => new V3(...p)), r0, r1, 14, 7).g, mat); m.castShadow = true; parent.add(m); return m; };
  tube([[0, 0, 0], [0.04, 0.8, 0.02], [0.02, 1.55, -0.02], [0.03, 2.05, -0.03]], 0.11, 0.065, g);
  tube([[0.03, 1.1, 0.0], [0.35, 1.45, 0.12], [0.6, 1.6, 0.2]], 0.022, 0.004, g); tube([[0.02, 1.4, 0.0], [-0.3, 1.75, -0.1], [-0.5, 1.95, -0.05]], 0.02, 0.004, g);
  const top = new THREE.Group(); top.position.set(0.03, 2.05, -0.03); g.add(top);
  tube([[0, -0.04, 0], [-0.04, 0.8, 0.03], [0.03, 1.6, 0.0], [0.0, 2.2, 0.02]], 0.065, 0.01, top);
  tube([[0, 0.5, 0], [0.3, 0.8, -0.1], [0.45, 0.9, -0.15]], 0.014, 0.003, top); tube([[0, 0.9, 0], [-0.28, 1.15, 0.12], [-0.42, 1.3, 0.14]], 0.012, 0.003, top);
  const twigs = new THREE.InstancedMesh(new THREE.BoxGeometry(1, 1, 1), mat, 16); twigs.castShadow = true; twigs.frustumCulled = false; world.add(twigs);
  const r = mulberry32(912), sd = Array.from({ length: 16 }, () => ({ v: new V3((r() - 0.5) * 2.6, 0.5 + r() * 2.2, (r() - 0.5) * 2.6), s: new V3(0.012 + r() * 0.012, 0.08 + r() * 0.22, 0.012), w: new V3(r() - 0.5, r() - 0.5, r() - 0.5).multiplyScalar(20), ry: r() * 6.28 }));
  return { g, top, twigs, sd, base: new V3(sx, gy, sz) };
})();
function updateSapling(snap) {
  const T = SAPLING, m4 = new THREE.Matrix4(), q = new THREE.Quaternion(), e = new THREE.Euler();
  if (!(snap >= 0)) { T.g.rotation.set(0, 0, 0); T.top.rotation.set(0, 0, 0); T.twigs.visible = false; return; }
  const sw = 0.2 * Math.exp(-snap * 2.0) * Math.sin(snap * 19);
  T.g.rotation.set(sw * 0.5, 0, sw);
  const fall = smooth((snap - 0.04) / 0.5), bounce = snap > 0.54 ? 0.26 * Math.exp(-(snap - 0.54) * 3.0) * Math.sin((snap - 0.54) * 20) : 0;
  T.top.rotation.set(0.25 * fall, 0, -2.25 * fall + bounce);
  T.twigs.visible = true; const y0 = 2.0, gy = T.base.y;
  T.sd.forEach((d, k) => {
    const tl = (d.v.y + Math.sqrt(d.v.y * d.v.y + 2 * 9.8 * y0)) / 9.8, tt = Math.min(snap, tl), dragK = (1 - Math.exp(-1.5 * tt)) / 1.5;
    const p = new V3(T.base.x + d.v.x * dragK, gy + Math.max(0.015, y0 + d.v.y * tt - 4.9 * tt * tt), T.base.z + d.v.z * dragK);
    const rot = tt < tl ? d.w.clone().multiplyScalar(tt) : new V3(Math.PI / 2, d.ry, 0);
    T.twigs.setMatrixAt(k, m4.compose(p, q.setFromEuler(e.set(rot.x, rot.y + d.ry, rot.z)), d.s));
  });
  T.twigs.instanceMatrix.needsUpdate = true;
}
// the Wendigo never freezes: breath + shoulder heave, crouch/lean, recoil, claw flex (body, before headLook) and twitches, tilt, jaw (head, after headLook)
const UPV = new V3(0, 1, 0);
function rotW(b, axis, ang) {
  if (!b || !(Math.abs(ang) > 1e-5)) return;
  const wq = b.getWorldQuaternion(new THREE.Quaternion()), pq = b.parent.getWorldQuaternion(new THREE.Quaternion()).invert();
  b.quaternion.copy(pq.multiply(new THREE.Quaternion().setFromAxisAngle(axis, ang).multiply(wq))); b.updateMatrixWorld(true);
}
function twitch(t, rate, seed) {                                            // sparse sudden jerks: snap in 50 ms, bleed off over ~0.35 s
  const o = { roll: 0, yaw: 0, pitch: 0 }, c = Math.floor(t * rate);
  for (let k = c - 2; k <= c; k++) {
    if (hash2(k, seed) < 0.3) continue;
    const tau = t - (k + hash2(k, seed + 1) * 0.7) / rate; if (tau < 0) continue;
    const e = tau < 0.05 ? smooth(tau / 0.05) : Math.exp(-(tau - 0.05) / 0.35);
    o.roll += (hash2(k, seed + 2) - 0.5) * 2 * e; o.yaw += (hash2(k, seed + 3) - 0.5) * 2 * e; o.pitch += (hash2(k, seed + 4) - 0.5) * 2 * e;
  }
  return o;
}
const env = (dt, rise, decay) => (dt < 0 ? 0 : dt < rise ? smooth(dt / rise) : Math.exp(-(dt - rise) / decay));
function monBody(t, st) {                                                    // st: { t, an, tl, v, stalk, stareW, roarE, lunges, stunT, burstT, reach, run, crawl }
  const B = MON.bones, la = B.LeftArm.getWorldPosition(new V3()), ra = B.RightArm.getWorldPosition(new V3());
  const left = la.sub(ra).setY(0).normalize(), fwd = left.clone().cross(UPV).normalize();
  const exert = st.run || st.an === 'attack' || st.an === 'roar' || st.an === 'scream' ? 1 : 0;
  const hz = 0.4 + 0.45 * exert, ph = Math.sin(t * Math.PI * 2 * hz), inh = 0.5 + 0.5 * ph;
  // crouch / lean / duck: + bends forward
  let bend = st.crawl ? 0 : st.run ? 0.17 * clamp01(st.v / 3) : st.an === 'walk' ? 0.08 : 0.04 + 0.1 * st.stareW;
  for (const a of st.lunges) { const d = t - a; if (d > -0.65 && d < 0.4) bend += 0.5 * (d < 0 ? smooth((d + 0.65) / 0.45) : 1 - smooth(d / 0.35)); }
  if (st.reach && t >= st.burstT) bend += 0.34 * smooth((t - st.burstT) / 0.3);                 // ducks under the lintel
  if (st.an === 'roar') bend += 0.34 * (1 - smooth(st.tl / 0.4)) - 0.26 * smooth((st.tl - 0.25) / 0.45) * (1 - smooth((st.tl - 1.9) / 0.4));   // rears up into the roar
  const rec = env(t - st.stunT, 0.07, 0.65) * (t < st.stunT + 1.9 ? 1 : 0);
  bend -= 0.32 * rec;                                                         // recoils from the beam
  const shake = 0.04 * rec * Math.sin(t * 47) + 0.025 * st.roarE * Math.sin(t * 29);
  rotW(B.Spine, left, bend * 0.45 + shake); rotW(B.Spine1, left, bend * 0.35 - 0.05 * ph * (1 + exert)); rotW(B.Spine2, left, -0.04 * ph * (1 + exert) + 0.07 * st.roarE * ph);
  rotW(B.Neck, left, -bend * 0.3);                                            // neck counters so the face stays on the player
  const shrug = 0.07 * inh * (1 + 0.7 * exert) + 0.3 * rec + 0.12 * st.stareW + 0.1 * st.roarE * inh;
  rotW(B.LeftShoulder, fwd, shrug); rotW(B.RightShoulder, fwd, -shrug);
  if (rec > 0.01) { rotW(B.LeftArm, left, -0.7 * rec); rotW(B.RightArm, left, -0.7 * rec); rotW(B.LeftForeArm, left, -0.6 * rec); rotW(B.RightForeArm, left, -0.6 * rec); }   // arms up to shield the face
  // claws: curl / splay / grasp, each finger on its own beat
  const curlBase = st.an === 'roar' || st.an === 'scream' ? -0.3 + 0.12 * Math.sin(t * 31) : st.an === 'attack' ? 0.75 : st.reach ? 0.2 + 0.55 * (0.5 + 0.5 * Math.sin(t * 6.3)) : st.run ? 0.4 : rec > 0.1 ? 0.8 * rec : 0.25 + 0.35 * (0.5 + 0.5 * Math.sin(t * 1.6));
  for (const side of ['Left', 'Right']) {
    const H = B[side + 'Hand'], i1 = B[side + 'HandIndex1'], p1 = B[side + 'HandPinky1'], m1 = B[side + 'HandMiddle1'], th = B[side + 'HandThumb2'] || B[side + 'HandThumb1'];
    if (!H || !i1 || !p1 || !m1) continue;
    const hp = H.getWorldPosition(new V3()), lat = p1.getWorldPosition(new V3()).sub(i1.getWorldPosition(new V3())).normalize(), D = m1.getWorldPosition(new V3()).sub(hp).normalize();
    const v = th ? th.getWorldPosition(new V3()).sub(hp) : new V3(0, -1, 0), n = v.addScaledVector(D, -v.dot(D)).addScaledVector(lat, -v.dot(lat)).normalize();
    const sgn = Math.sign(lat.clone().cross(D).dot(n)) || 1;               // rotate about lat so the fingertips sweep toward the palm side
    ['Index', 'Middle', 'Ring', 'Pinky'].forEach((fn, fi) => {
      const own = 0.18 * Math.sin(t * (2.3 + fi * 0.7) + fi * 1.9 + (side === 'Left' ? 0 : 2)) + 0.35 * twitch(t + fi * 0.37, 0.9, 50 + fi).pitch;
      for (let j = 1; j <= 3; j++) rotW(B[`${side}Hand${fn}${j}`], lat, sgn * (curlBase + own) * [0.55, 0.5, 0.4][j - 1]);
    });
  }
}
function monHead(t, st) {
  const B = MON.bones, hq = MON.rig.getWorldQuaternion(new THREE.Quaternion()), hf = new V3(1, 0, 0).applyQuaternion(hq).normalize(), hs = hf.clone().cross(UPV).normalize();
  const tw = twitch(t, st.stareW > 0.3 ? 1.25 : 0.85, 31), twA = st.run ? 0.3 : st.crawl ? 0.6 : st.roarE > 0.3 ? 0.35 : 1;
  let roll = 0.26 * tw.roll * twA, yaw = 0.17 * tw.yaw * twA, pitch = 0.1 * tw.pitch * twA;
  roll += 0.46 * st.stareW * clamp(Math.sin(t * 0.23 + 1.3) * 1.8, -1, 1) + 0.05 * Math.sin(t * 0.9);   // the slow, wrong head tilt while it stares
  roll += 0.07 * st.roarE * Math.sin(t * 31); yaw += 0.06 * st.roarE * Math.sin(t * 23 + 1); pitch += 0.3 * st.roarE * (1 - smooth((st.tl - 0.6) / 0.8)) - 0.12 * st.roarE * smooth((st.tl - 0.6) / 0.8);
  const rec = env(t - st.stunT, 0.06, 0.6) * (t < st.stunT + 1.9 ? 1 : 0);
  pitch += 0.5 * rec; yaw += 0.35 * rec + 0.06 * rec * Math.sin(t * 41);
  rotW(B.Head, hf, roll); rotW(B.Head, UPV, yaw); rotW(B.Head, hs, pitch);
  // jaw: breathes through the teeth, gapes on the roar / scream / lunge / pain, clicks while it stares
  let jaw = 0.03 + 0.03 * (0.5 + 0.5 * Math.sin(t * Math.PI * 2 * 0.42));
  jaw = Math.max(jaw, (0.6 + 0.06 * Math.sin(t * 37)) * st.roarE);
  for (const a of st.lunges) jaw = Math.max(jaw, 0.55 * smooth((t - a + 0.35) / 0.2) * (1 - smooth((t - a - 0.55) / 0.3)));
  if (st.reach && t >= st.burstT) jaw = Math.max(jaw, 0.32 * env(t - st.burstT, 0.12, 0.6) + 0.1);
  jaw = Math.max(jaw, 0.45 * rec);
  if (st.run) jaw = Math.max(jaw, 0.16 + 0.06 * Math.sin(t * 9));
  if (st.stareW > 0.05) { const c = Math.floor(t / 1.9), u = t - c * 1.9 - hash2(c, 61) * 0.8; if (hash2(c, 62) < 0.65 && u > 0 && u < 0.7) jaw = Math.max(jaw, st.stareW * (0.22 * Math.sin(u / 0.7 * Math.PI) + 0.05 * Math.sin(t * 43))); }
  MON.jaw.rotation.x = jaw;
}

// ------------------------------------------------------------------ world state from a frame (shared by v3 + live play)
function applyWorld(f, t, camInside) {
  CABIN.front.pivot.rotation.y = f.front; CABIN.back.pivot.rotation.y = f.back;
  for (const hp of CABIN.front.handles) hp.rotation.z = f.frontHandle * 0.75;
  for (const hp of CABIN.back.handles) hp.rotation.z = f.backHandle * 0.75;
  CABIN.moonPlane.visible = camInside > 0.5;
  if (DARK.on) updateBulb(t); else updateLantern(t);
  { const lamp = f.lamp ?? 1, hum = DARK.on ? 0.82 + 0.18 * n1(t * 17, 23) : 1, k = lamp * hum;   // shed worklamp: weak, hums, sways on its cord
    SHED.light.intensity = (DARK.on ? 6.5 : 16) * k; SHED.bulb.material.color.setRGB(5 * k, 3.6 * k, 2 * k); SHED.glow.material.opacity = 0.7 * Math.min(1, k);
    SHED.cage.rotation.set(DARK.on ? 0.03 * Math.sin(t * 1.1 + 1) : 0, 0, DARK.on ? 0.05 * Math.sin(t * 1.3) + 0.02 * Math.sin(t * 2.9) : 0); }
  for (const n of [1, 2, 3]) {                                              // fuses: pulse until taken, fly to the hand for 0.3 s, then gone
    const F = FUSES[n], taken = f.fuse[n], since = taken ? t - (f.fuseT?.[n] ?? -9) : -1, pulse = 0.6 + 0.4 * Math.sin(t * 4.2 + n);
    if (!taken || since < 0.55) {                                            // v4: lifts, arcs up into the hand, tumbles, shrinks into the pocket
      F.g.visible = true; F.g.position.copy(F.rest); F.g.scale.setScalar(1);
      if (taken) { const u = smooth(since / 0.55), hand = camera.localToWorld(new V3(-0.16, -0.3, -0.4)); F.g.position.lerp(hand, u); F.g.position.y += 0.22 * Math.sin(u * Math.PI); F.g.scale.setScalar(1 - 0.55 * smooth((since - 0.3) / 0.25)); }
      F.g.rotation.x = taken ? since * 7 : 0; F.g.rotation.z = taken ? since * 3 : 0;
    } else F.g.visible = false;
    F.beacon.visible = !taken; F.beacon.material.opacity = 0.45 + 0.4 * pulse; F.beacon.scale.setScalar(0.42 + 0.22 * pulse);
    F.light.intensity = taken ? 0 : 0.5 * pulse;
  }
  GEN.slots.forEach((s, k) => { s.visible = f.sockets > k; });
  GEN.leds.forEach((l, k) => l.material.color.setRGB(...(f.sockets > k ? [0.15, 2.6, 0.5] : [2.4, 0.12, 0.08])));
  GEN.lever.rotation.z = lerp(0.85, -0.85, smooth(clamp01(f.genOn * 2.5)));
  const run = f.genOn; GEN.body.position.set(22 + (0.011 * Math.sin(t * 93) + 0.004 * Math.sin(t * 157)) * run, GEN.top + (0.008 * Math.abs(Math.sin(t * 71)) + 0.003 * Math.sin(t * 131)) * run, -18 + 0.005 * Math.sin(t * 83) * run);
  GEN.sparkLight.intensity = f.spark * 45;
  GEN.sparks.forEach((s, i) => { const r = hash2(Math.floor(t * 30), i * 7 + 1), q = hash2(Math.floor(t * 30), i * 7 + 2), w = hash2(Math.floor(t * 30), i * 7 + 3); s.material.opacity = f.spark * (r > 0.3 ? 1 : 0); s.position.set(21.0 - q * 0.35, GEN.top + 0.85 + (w - 0.3) * 0.4, -18 + (r - 0.5) * 0.7); s.scale.setScalar(0.06 + 0.1 * w); });
  GEN.floods.forEach((fl) => { fl.sl.intensity = f.flood * 420; fl.lensMat.color.setRGB(0.05 + 7 * f.flood, 0.05 + 6.7 * f.flood, 0.05 + 6 * f.flood); fl.glow.material.opacity = 0.75 * f.flood; });
  for (const { hinge, sx } of GATE.leaves) hinge.rotation.y = sx * f.gate * 1.4 + sx * (f.rattle || 0) * Math.sin(t * 41 + sx * 2) + (f.gate > 0 && f.gate < 0.98 ? sx * 0.012 * Math.sin(t * 29 + sx) : 0);   // both leaves swing out toward +z
  const powered = f.powered || f.gate > 0;
  GATE.signMat.map = powered ? GATE.texOn : GATE.texOff;
  const blink = powered ? 0.75 + 0.25 * Math.sin(t * 5) : (t % 1.2 < 0.55 ? 1 : 0.12);
  GATE.beaconMat.color.setRGB(...(powered ? [0.15, 2.4 * blink, 0.5 * blink] : [2.4 * blink, 0.12 * blink, 0.06]));
  GATE.beaconGlow.material.color.setRGB(...(powered ? [0.1, 1, 0.35] : [1, 0.1, 0.05])); GATE.beaconGlow.material.opacity = 0.85 * blink;
  GATE.beaconLight.color.set(powered ? '#2aff6a' : '#ff2a1a'); GATE.beaconLight.intensity = 2.2 * blink;
  GATE.ledMat.color.setRGB(...(powered ? [0.15, 2.5, 0.4] : [2.5, 0.15, 0.1]));
}

// ------------------------------------------------------------------ the hook (v3 30-37 s): handle rattles and turns by itself, the door bursts in (splinters + dust), cold rim light behind the Wendigo
const HOOK = { rim: new THREE.PointLight('#8fc8ff', 0, 8, 2), sd: [] };
{
  HOOK.rim.position.set(0.15, S.FLOOR_Y + 2.2, 5.2); world.add(HOOK.rim);
  for (const hp of CABIN.front.handles) hp.scale.setScalar(2);
  const r = mulberry32(606), n = 44;
  HOOK.shards = new THREE.InstancedMesh(new THREE.BoxGeometry(1, 1, 1), MAT.door, n); HOOK.shards.castShadow = true; HOOK.shards.frustumCulled = false; world.add(HOOK.shards);
  for (let k = 0; k < n; k++) HOOK.sd.push({ x: 0.05 + r() * 0.5, y: 0.6 + r() * 0.9, s: new V3(0.015 + r() * 0.04, 0.08 + r() * (k < 10 ? 0.45 : 0.2), 0.01 + r() * 0.018), v: new V3((r() - 0.5) * 2.4, 0.4 + r() * 2.4, -(2.0 + r() * 3.8)), w: new V3(r() - 0.5, r() - 0.5, r() - 0.5).multiplyScalar(22), ry: r() * 6.28 });
  HOOK.reset = () => { HOOK.rim.intensity = 0; HOOK.shards.visible = false; };
  const m4 = new THREE.Matrix4(), q = new THREE.Quaternion(), e = new THREE.Euler(), fz = S.CAB.D / 2 - S.CAB.T / 2;
  HOOK.update = (t, handleT, tb) => {
    const env = t > handleT && t < tb + 0.1 ? smooth((t - handleT) / 0.12) * (1 - smooth((t - tb + 0.08) / 0.12)) : 0;
    for (const hp of CABIN.front.handles) hp.rotation.z += env * (0.16 * Math.sin(t * 47) + 0.08 * Math.sin(t * 83 + 1));
    const leaf = CABIN.front.pivot.children[0]; leaf.position.z = env * 0.012 * Math.sin(t * 31); CABIN.front.pivot.rotation.y += env * 0.014 * (0.5 + 0.5 * Math.sin(t * 23));
    HOOK.rim.intensity = 12 * smooth(seg(t, tb - 0.1, tb + 0.4)) * (1 - smooth(seg(t, tb + 0.7, tb + 1.5)));
    const dt = t - tb; HOOK.shards.visible = dt >= 0;
    if (dt >= 0) HOOK.sd.forEach((d, k) => {
      const y0 = d.y, tl = (d.v.y + Math.sqrt(d.v.y * d.v.y + 2 * 9.8 * (y0 - d.s.z))) / 9.8, tt = Math.min(dt, tl), dragK = 1 - Math.exp(-2.2 * tt);
      const px = -0.1 + d.x + d.v.x * dragK / 2.2, py = Math.max(d.s.z / 2, y0 + d.v.y * tt - 4.9 * tt * tt), pz = fz - 0.05 + d.v.z * dragK / 2.2;
      const rot = tt < tl ? d.w.clone().multiplyScalar(tt) : new V3(Math.PI / 2, d.ry, 0);
      HOOK.shards.setMatrixAt(k, m4.compose(new V3(px, S.FLOOR_Y + py, pz), q.setFromEuler(e.set(rot.x, rot.y + d.ry, rot.z)), d.s));
    });
    HOOK.shards.instanceMatrix.needsUpdate = true;
  };
  HOOK.dust = (t, tb) => {                                                    // dust + splinter haze blown in by the burst
    const dt = t - tb; if (dt < 0 || dt > 3.2) return; const r = mulberry32(31);
    for (let k = 0; k < 26; k++) { const sx = (r() - 0.5) * 1.0, sy = 0.2 + r() * 2.0, sp = 1.2 + r() * 2.2, a = dt * (1 - 0.35 * dt / 3.2);
      PUFFS.add(sx * (1 + a * 0.6), S.FLOOR_Y + sy + a * 0.08, fz - 0.1 - a * sp * 0.55, 0.5 + r() * 0.6 + dt * 0.55, 0.22 * smooth(dt / 0.08) * (1 - smooth((dt - 1.4) / 1.8)), r() * 6.28 + dt * 0.4, S.FLOOR_Y - 0.2); }
  };
}


// ------------------------------------------------------------------ live player, menu and audio
const canvas = renderer.domElement;
const byId = (id) => document.getElementById(id);
const menu = byId('menu');
const playButton = byId('play');
const hud = byId('hud');
const ui = {
  byline: byId('byline'), title: byId('title'), premise: byId('premise'),
  controls: byId('keyboard-guide'), clock: byId('clock'), objective: byId('objective'),
  prompt: byId('prompt'), stamina: byId('stamina'), battery: byId('flashlight'),
  breath: byId('breath'), lookHint: byId('look-hint'), mute: byId('mute'), sprint: byId('touch-sprint'),
};
const R = S.RULES;
const controls = ['KeyW', 'KeyA', 'KeyS', 'KeyD', 'ShiftLeft', 'ShiftRight'];
const emptyFuses = () => ({ 1: false, 2: false, 3: false });
const closedDoors = { front: 0, back: 0, gate: 0 };

function nearCorner(x, z) {
  const near = 0.92;
  const { W, D, T } = S.CAB;
  const ax = Math.abs(x), az = Math.abs(z);
  const cabin = ax < W / 2 && az < D / 2 && ax > W / 2 - near - T && az > D / 2 - near - T;
  const shed = S.SHED;
  // The crates fill the shed's wall corners. Use the reachable pockets in front of them.
  const shedPocket = 1.75;
  return cabin || (x > shed.x0 && x < shed.x0 + shedPocket && z > shed.z0 && z < shed.z1 &&
    Math.min(z - shed.z0, shed.z1 - z) < shedPocket);
}

function clearGround(x, z, dx, dz) {
  const n = Math.ceil(Math.hypot(dx, dz) / 0.24);
  for (let i = 1; i < n; i++) {
    if (S.overlaps(x + dx * i / n, z + dz * i / n, 0.04, doors)) return false;
  }
  return true;
}

function renderWorld() {
  cullForest();
  if (BEAM.visible) depthPrepass();
  composer.render();
}

function resize() {
  const [w, h] = viewport();
  renderer.setSize(w, h, false);
  composer.setSize(w, h);
  DEPTH_RT.setSize(w, h);
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
}

function setMeter(meter, value) {
  const level = String(Math.round(value));
  if (meter.getAttribute('aria-valuenow') !== level) {
    meter.style.setProperty('--level', level + '%');
    meter.setAttribute('aria-valuenow', level);
  }
}

let doors = closedDoors;
function play(sound) {
  const keys = new Set();
  let mode = 'landing';
  let locked = false, drag = null, touchSprint = false;
  let previous = performance.now(), elapsed = 0, motion = 0, nextStep = 0;
  let yaw = 0, pitch = -0.035, fov = 62;
  let player, game, ai, ops;

  function reset() {
    player = { x: S.SPAWN[0], z: S.SPAWN[1], v: 0, stamina: 100, exhausted: false, restT: 9, sprinting: false };
    game = { fuse: emptyFuses(), fuseT: {}, fuses: 0, frontOpen: false, backOpen: false, powered: false,
      won: false, caughtAt: null, flash: true, battery: 100, panting: false };
    const [[x, z]] = S.MON_ROUTES.approach;
    ai = { x, z, yaw: -Math.PI / 2, active: false, alerted: false, windup: 0, stunAt: -9, lungeAt: -9,
      lungeDir: null, nextAttack: 0, side: 1, dodgeUntil: 0, walkD: 0, runD: 0, doorT: 0 };
    ops = { front: [], back: [], gen: null, gate: null, burst: null, snap: null };
    doors = closedDoors;
    elapsed = motion = nextStep = yaw = 0;
    pitch = -0.035;
    fov = 62;
    touchSprint = false;
    ui.sprint.setAttribute('aria-pressed', 'false');
    updateSapling(-1);
  }

  function requestLook() {
    if (touch || !canvas.requestPointerLock) return;
    try {
      canvas.requestPointerLock()?.catch(enableDragLook);
    } catch {
      enableDragLook();
    }
  }

  function enableDragLook() {
    if (mode !== 'playing' || locked || touch) return;
    view.classList.add('drag-look');
    ui.lookHint.hidden = false;
  }

  function start() {
    if (mode === 'playing') return;
    if (mode !== 'paused') reset();
    mode = 'playing';
    requestLook();
    menu.hidden = true;
    hud.hidden = false;
    previous = performance.now();
    sound.start();
    sound.setActive(true);
    if (!touch && !canvas.requestPointerLock) enableDragLook();
  }

  function showScreen(next) {
    mode = next;
    keys.clear();
    drag = null;
    locked = false;
    if (document.pointerLockElement === canvas) document.exitPointerLock();
    view.classList.remove('drag-look');
    ui.lookHint.hidden = true;
    hud.hidden = true;
    menu.dataset.state = next;
    menu.hidden = false;
    ui.byline.hidden = true;
    ui.controls.hidden = next !== 'paused';
    ui.title.textContent = { paused: 'PAUSED', caught: 'CAUGHT', escaped: 'ESCAPED' }[next];
    ui.premise.textContent = next === 'escaped' ? `3/3 fuses · ${S.clockText(elapsed)}` : '';
    ui.premise.hidden = next !== 'escaped';
    playButton.textContent = { paused: 'RESUME', caught: 'TRY AGAIN', escaped: 'PLAY AGAIN' }[next];
    playButton.focus({ preventScroll: true });
    if (next === 'paused') sound.setActive(false);
    else for (const id of ['crickets', 'heart', 'fatigue']) sound.loop(id, 0);
  }

  function pause() {
    if (mode === 'playing' && game.caughtAt === null && !game.won) showScreen('paused');
  }

  function mute() {
    const muted = sound.toggleMute();
    ui.mute.setAttribute('aria-pressed', String(muted));
    ui.mute.textContent = (touch ? '' : '[M] ') + (muted ? 'Unmute' : 'Mute');
  }

  function look(dx, dy, sensitivity) {
    yaw = (yaw - dx * sensitivity) % (Math.PI * 2);
    pitch = clamp(pitch - dy * sensitivity, -1.3, 1.3);
  }

  function offered() {
    const id = S.offered(game, player.x, player.z, yaw);
    return id === 'generator' && ops.gen !== null ? null : id;
  }

  function interact() {
    if (mode !== 'playing' || game.caughtAt !== null) return;
    const target = offered();
    if (target === 'frontDoor') {
      const open = !game.frontOpen;
      ops.front.push({ t: elapsed, kind: open ? 'open' : 'close', from: doors.front });
      game.frontOpen = open;
      sound.play(open ? 'open' : 'close', 0.52);
    } else if (target === 'backDoor') {
      ops.back.push({ t: elapsed, kind: 'kick' });
      game.backOpen = true;
      sound.play('open', 0.49);
    } else if (target?.startsWith('fuse')) {
      const n = Number(target[4]);
      game.fuse[n] = true;
      game.fuseT[n] = elapsed;
      game.fuses++;
      ai.active = true;
      sound.play('fuse', 0.6);
    } else if (target === 'generator') {
      ops.gen = elapsed;
    }
  }

  function toggleLight() {
    if (mode === 'playing') game.flash = !game.flash;
  }

  playButton.onclick = start;
  ui.mute.onclick = mute;
  ui.mute.textContent = touch ? 'Mute' : '[M] Mute';
  addEventListener('resize', resize);
  addEventListener('blur', pause);
  document.addEventListener('visibilitychange', () => { if (document.hidden) pause(); });
  document.addEventListener('pointerlockerror', enableDragLook);
  document.addEventListener('pointerlockchange', () => {
    const wasLocked = locked;
    locked = document.pointerLockElement === canvas;
    if (locked) {
      view.classList.remove('drag-look');
      ui.lookHint.hidden = true;
    }
    else if (wasLocked) pause();
  });
  addEventListener('keydown', (event) => {
    const { code, repeat } = event;
    if (mode !== 'playing') return;
    if (controls.includes(code)) { event.preventDefault(); keys.add(code); }
    if (repeat) return;
    if (code === 'KeyF') toggleLight();
    if (code === 'KeyE') interact();
    if (code === 'KeyM') mute();
    if (code === 'Escape') pause();
  });
  addEventListener('keyup', (event) => keys.delete(event.code));
  addEventListener('mousemove', (event) => {
    if (mode === 'playing' && locked && game.caughtAt === null) look(event.movementX, event.movementY, 0.0022);
  });
  canvas.addEventListener('pointerdown', (event) => {
    if (mode !== 'playing' || locked || drag || game.caughtAt !== null) return;
    drag = { id: event.pointerId, x: event.clientX, y: event.clientY };
    canvas.setPointerCapture(event.pointerId);
  });
  canvas.addEventListener('pointermove', (event) => {
    if (drag?.id !== event.pointerId || game.caughtAt !== null) return;
    look(event.clientX - drag.x, event.clientY - drag.y, 0.005);
    drag.x = event.clientX;
    drag.y = event.clientY;
  });
  canvas.addEventListener('lostpointercapture', () => { drag = null; });

  if (touch) {
    byId('touch-controls').hidden = false;
    for (const button of document.querySelectorAll('[data-move]')) {
      const code = button.dataset.move;
      button.addEventListener('pointerdown', (event) => {
        button.setPointerCapture(event.pointerId);
        keys.add(code);
      });
      button.addEventListener('lostpointercapture', () => keys.delete(code));
    }
    byId('touch-interact').onclick = interact;
    byId('touch-flash').onclick = toggleLight;
    byId('touch-pause').onclick = pause;
    ui.sprint.onclick = () => {
      touchSprint = !touchSprint;
      ui.sprint.setAttribute('aria-pressed', String(touchSprint));
    };
  }

  function movePlayer(dt) {
    const x = Number(keys.has('KeyD')) - Number(keys.has('KeyA'));
    const z = Number(keys.has('KeyW')) - Number(keys.has('KeyS'));
    const moving = x !== 0 || z !== 0;
    let cap = S.stepStamina(player, keys.has('ShiftLeft') || keys.has('ShiftRight') || touchSprint, moving, dt);
    if (insideCabin(player.x, player.z) > 0.5) cap = Math.min(cap, R.indoor + (player.sprinting ? 1.2 : 0));
    player.v = moving ? Math.min(cap, player.v + R.accel * dt) : Math.max(0, player.v - R.accel * 1.6 * dt);
    if (!moving) return;
    const step = player.v * dt / Math.hypot(x, z);
    const nx = clamp(player.x + (x * Math.cos(yaw) - z * Math.sin(yaw)) * step, -55, 55);
    const nz = clamp(player.z + (-x * Math.sin(yaw) - z * Math.cos(yaw)) * step, -64, 40);
    const [px, pz] = S.resolve(nx, nz, 0.28, doors);
    const walked = Math.hypot(px - player.x, pz - player.z);
    player.x = px;
    player.z = pz;
    motion += walked / (player.sprinting ? 1.26 : 1.04);
    if (motion >= nextStep && walked > 0.001) {
      nextStep = motion + 0.53;
      const wood = Math.abs(px) < S.CAB.W / 2 + 0.3 && pz >= -3.6 && pz <= 5.7;
      const rate = (player.sprinting ? 1.2 : 0.95) + Math.random() * 0.12;
      sound.play(wood ? 'wood' : 'mud', player.sprinting ? 0.38 : 0.3, { duration: 0.26, rate });
    }
  }

  function moveMonster(dt) {
    const t = elapsed;
    let dx = player.x - ai.x, dz = player.z - ai.z;
    const dist = Math.hypot(dx, dz);
    if (!ai.active) return 'idle';
    if (game.caughtAt !== null) return 'roar';
    const clear = dist < 9 && clearGround(ai.x, ai.z, dx, dz);
    const aim = dirOf(yaw, pitch);
    const fromPlayer = new V3(-dx, fY(ai.x, ai.z) + 1.6 - (fY(player.x, player.z) + 1.62), -dz).normalize();
    if (t - ai.stunAt > 6 && clear && game.flash && game.battery > 0 && aim.dot(fromPlayer) > Math.cos(0.22)) {
      ai.stunAt = t;
      ai.lungeAt = -9;
      ai.windup = 0;
    }
    if (t - ai.stunAt < 1.5) return 'flinch';
    if (dist < R.caught && clear) {
      game.caughtAt = t;
      keys.clear();
      sound.play('roar', 0.94);
      return 'roar';
    }
    if (dist < 2.8 && clear && t > ai.nextAttack && t - ai.lungeAt > 0.55 && !ai.windup) {
      ai.windup = t + 0.36;
      ai.nextAttack = t + 3.5;
      sound.play('roar', 0.46, { duration: 0.9, rate: 1.14 });
    }
    if (ai.windup && t >= ai.windup) {
      ai.lungeAt = t;
      ai.lungeDir = [dx / dist, dz / dist];
      ai.windup = 0;
    }

    const lunge = t - ai.lungeAt < 0.48;
    const hiding = insideCabin(player.x, player.z) > 0.5 && !game.frontOpen;
    if (hiding && !lunge) {
      dx = 0.15 - ai.x;
      dz = 4.22 - ai.z;
    }
    const remaining = Math.hypot(dx, dz);
    if (!lunge && hiding && remaining < 0.64) {
      const knock = Math.floor(ai.doorT / 1.4);
      ai.doorT += dt;
      if (Math.floor(ai.doorT / 1.4) !== knock) sound.play('knock', 0.47);
      if (ai.doorT > 4.1) {
        ops.front.push({ t, kind: 'kick' });
        ops.burst = t;
        game.frontOpen = true;
        ai.doorT = 0;
        sound.play('breach', 0.68);
      }
      return 'idle';
    }
    ai.doorT = 0;

    if (!ai.alerted && dist < 15) {
      ai.alerted = true;
      sound.play('roar', 0.38);
    } else if (dist > 24) ai.alerted = false;

    if (ai.windup) return 'idle';
    if (remaining < 0.22 && !lunge) return 'idle';
    const speed = lunge ? 6.0 : game.powered ? 3.4 : dist > 16 ? 1.42 : 3.15;
    let [ux, uz] = lunge ? ai.lungeDir : [dx / remaining, dz / remaining];
    if (!lunge && t < ai.dodgeUntil) [ux, uz] = [ux * 0.32 - uz * ai.side, uz * 0.32 + ux * ai.side];
    const [nextX, nextZ] = S.resolve(ai.x + ux * speed * dt, ai.z + uz * speed * dt, 0.34, doors);
    const moved = Math.hypot(nextX - ai.x, nextZ - ai.z);
    if (moved < speed * dt * 0.3 && t >= ai.dodgeUntil) {
      ai.dodgeUntil = t + 0.85;
      ai.side *= -1;
    }
    ai.x = nextX;
    ai.z = nextZ;
    const angle = Math.atan2(ux, uz) - ai.yaw;
    ai.yaw += Math.atan2(Math.sin(angle), Math.cos(angle)) * Math.min(1, dt * 8);
    if (speed > 2) ai.runD += moved;
    else ai.walkD += moved;
    return lunge ? 'attack' : speed > 2 ? 'run' : 'walk';
  }

  function updateGenerator() {
    const d = ops.gen === null ? -1 : elapsed - ops.gen;
    const sockets = d >= 2.25 ? 3 : d >= 1.3 ? 2 : d >= 0.35 ? 1 : 0;
    if (d >= 3 && !ops.soundStarted) {
      ops.soundStarted = true;
      sound.play('generator', 0.65);
    }
    if (d >= 4.45 && !game.powered) {
      game.powered = true;
      ops.gate = elapsed + 0.42;
      sound.play('gate', 0.44);
    }
    return { sockets, genOn: clamp01((d - 3) / 1.2), spark: clamp01(1 - Math.abs(d - 4.15) / 0.18),
      flood: game.powered ? 1 : 0, installing: d >= 0 && d < 3 };
  }

  function menuView(t) {
    nightLook({ fog: 0.047, ambient: 0.55, moonI: 0.58 });
    darkGrade(0, 0);
    MON.root.visible = false;
    setShadows(true);
    const x = -3.9 + Math.sin(t * 0.22) * 0.6, z = 22.3;
    placeCam(x, fY(x, z) + 1.72, z, 0.18 + Math.sin(t * 0.29) * 0.04, 0.053);
    grade.uniforms.uTime.value = WIND.value = BEAM.material.uniforms.uTime.value = t;
    applyWorld({ front: 0, frontHandle: 0, back: 0, backHandle: 0, fuse: game.fuse,
      sockets: 0, spark: 0, genOn: 0, flood: 0, gate: 0, powered: false }, t, 0);
    aimFlashlight(new V3(2.2 + Math.sin(t * 0.82) * 5.6, 0.68, 4.7), { len: 21, angle: 0.29 });
    FL.group.visible = false;
    spot.intensity = 180;
    PUFFS.begin();
    forestPuffs(t, 0.9);
    PUFFS.end();
    updateMarkers();
    renderWorld();
  }

  function tick(dt) {
    elapsed += dt;
    const t = elapsed;
    const front = S.doorCurve(ops.front, t), back = S.doorCurve(ops.back, t);
    const gen = updateGenerator();
    doors = { front: front.a, back: back.a, gate: ops.gate === null ? 0 : smooth((t - ops.gate) / 2.2) * 1.6 };
    if (game.caughtAt === null) movePlayer(dt);
    const anim = moveMonster(dt);
    const dist = Math.hypot(player.x - ai.x, player.z - ai.z);
    const dying = game.caughtAt !== null;
    const corner = !dying && ai.active && dist < 16 && nearCorner(player.x, player.z);
    const panting = !dying && (corner || player.stamina < R.red);
    if (panting && !game.panting) sound.play('gasp', corner ? 0.83 : 0.7, { duration: 1.7 });
    game.panting = panting;
    sound.loop('crickets', dying ? 0 : 0.34);
    sound.loop('heart', dying || !ai.active ? 0 : 0.49 * smooth((18 - dist) / 14));
    sound.loop('fatigue', panting ? (corner ? 0.6 : 0.48) : 0);

    const hands = clamp01(player.v / 2.8);
    const shake = panting ? (corner ? 1 : 0.7) : 0;
    fov = lerp(fov, player.sprinting ? 69 : 62, Math.min(1, dt * 4.5));
    let lookYaw = yaw, lookPitch = pitch;
    if (dying) {
      const wanted = Math.atan2(player.x - ai.x, player.z - ai.z) - yaw;
      lookYaw += Math.atan2(Math.sin(wanted), Math.cos(wanted)) * smooth((t - game.caughtAt) / 0.18);
      lookPitch = lerp(pitch, 0.28, smooth((t - game.caughtAt) / 0.25));
    }
    const bob = Math.sin(motion * Math.PI * 2);
    placeCam(player.x, fY(player.x, player.z) + 1.62 + Math.abs(bob) * hands * 0.027,
      player.z, lookYaw + Math.sin(t * 4.4) * 0.013 * shake, lookPitch + Math.sin(t * 6.8) * 0.02 * shake,
      bob * hands * 0.007 + Math.sin(t * 5.1) * 0.009 * shake, fov);
    const inside = insideCabin(player.x, player.z), shed = insideShed(player.x, player.z);
    nightLook({ fog: lerp(0.05, 0.031, inside), ambient: lerp(0.48, 0.17, Math.max(inside, 0.8 * shed)),
      moonI: lerp(0.55, 0.12, inside) });
    darkGrade(inside, shed);
    setShadows(true);
    grade.uniforms.uTime.value = WIND.value = BEAM.material.uniforms.uTime.value = t;

    applyWorld({ front: front.a, frontHandle: front.handle, back: back.a, backHandle: back.handle,
      fuse: game.fuse, fuseT: game.fuseT, gate: doors.gate / 1.6, powered: game.powered, ...gen }, t, inside);
    if (ai.active && ops.snap === null && Math.hypot(ai.x - S.STALK_SNAP[0], ai.z - S.STALK_SNAP[1]) < 1.65) ops.snap = t;
    if (ops.snap !== null) updateSapling(t - ops.snap);
    if (ops.burst !== null && t - ops.burst < 2.75) HOOK.update(t, ops.burst, ops.burst);
    MON.root.visible = ai.active && dist < 43;
    if (MON.root.visible) {
      if (dying) ai.yaw = Math.atan2(player.x - ai.x, player.z - ai.z);
      placeMonster(ai.x, fY(ai.x, ai.z), ai.z, ai.yaw);
      const run = anim === 'run', walk = anim === 'walk';
      const clipTime = anim === 'attack' ? t - ai.lungeAt : anim === 'flinch' ? t - ai.stunAt : t - game.caughtAt;
      const one = ['roar', 'attack', 'flinch'].includes(anim);
      poseMonster(run ? { run: [1, ai.runD / monSpeed('run')] } : walk ? { walk: [1, ai.walkD / monSpeed('walk')] } :
        one ? oneShot(anim, clipTime, t) : { idle: [1, t] });
      const pose = { an: anim, tl: one ? clipTime : 0, v: run ? 3.3 : 1.42, run, crawl: false,
        stareW: anim === 'idle' && dist < 16 ? 0.5 : 0, stunT: ai.stunAt, lunges: [ai.lungeAt],
        roarE: dying ? smooth((t - game.caughtAt) / 0.21) : 0, reach: false, burstT: -9 };
      if (dist < 24) {
        monBody(t, pose);
        headLook(camera.position, dist < 15 ? 0.45 : 0.2);
        monHead(t, pose);
      }
      const monsterOutside = Math.abs(ai.x) >= S.CAB.W / 2 || Math.abs(ai.z) >= S.CAB.D / 2;
      WCLIP.uWcOn.value = 0;
      if (inside > 0.42 && monsterOutside && dist < 7) clipToWall(ai.x, ai.z, doors.front, doors.back);
      setGlow(anim === 'flinch' ? 0.4 : 0.95 + 0.05 * Math.sin(t * 30));
    }

    game.battery = Math.max(0, game.battery - (game.flash ? R.batteryDrain * dt : 0));
    const on = game.flash && game.battery > 0;
    const near = ai.active && dist < R.flickerNear;
    const flicker = near && hash2(Math.floor(t * 14), 7) < 0.22 + 0.4 * clamp01((R.flickerNear - dist) / 10);
    const flick = flicker ? 0.22 + 0.55 * hash2(Math.floor(t * 30), 9) : 1;
    spot.visible = BEAM.visible = on;
    if (on) {
      const beam = dirOf(lookYaw, lookPitch - 0.045);
      aimFlashlight(camera.position.clone().addScaledVector(beam, 12), { len: 17, angle: 0.34 });
      const hit = probe(camera.position, beam, 12, doors, MON.root.visible ? { x: ai.x, z: ai.z, y: fY(ai.x, ai.z) } : null);
      const att = clamp((hit / 5.5) ** 2, 0.15, 1);
      spot.intensity = 150 * att * flick;
      BEAM.material.uniforms.uInt.value = 0.42 * (0.45 + 0.55 * att) * flick;
      if (hit < 6) bounceAt(camera.position.clone().addScaledVector(beam, hit), inside);
    } else {
      aimFlashlight(camera.position.clone().addScaledVector(dirOf(lookYaw, lookPitch), 12));
    }
    FL.lensMat.color.setRGB(9 * flick * (on ? 1 : 0.02), 7 * flick * (on ? 1 : 0.02), 4.5 * flick * (on ? 1 : 0.02));
    grade.uniforms.uRed.value = near ? 0.39 * clamp01((6 - dist) / 4) : 0;
    PUFFS.begin();
    forestPuffs(t, 0.9);
    if (ops.burst !== null) HOOK.dust(t, ops.burst);
    PUFFS.end();
    updateMarkers();
    updateMotes(t, on ? flick : 0, [{ p: CABIN.lanLight.getWorldPosition(new V3()), k: inside * 0.8 },
      { p: SHED.light.getWorldPosition(new V3()), k: shed * 0.6 }]);

    const objective = S.objectiveText(game);
    if (ui.objective.textContent !== objective) ui.objective.textContent = objective;
    const clock = S.clockText(t);
    if (ui.clock.textContent !== clock) ui.clock.textContent = clock;
    const target = dying ? null : offered();
    let prompt = gen.installing ? `INSTALLING FUSES… ${Math.max(1, gen.sockets)}/3` : target ? S.INTERACT[target].label(game) : '';
    if (touch) prompt = prompt.replace(/^\[E\] /, '');
    if (ui.prompt.textContent !== prompt) ui.prompt.textContent = prompt;
    ui.prompt.hidden = !prompt;
    setMeter(ui.stamina, player.stamina);
    setMeter(ui.battery, game.battery);
    ui.stamina.classList.toggle('danger', panting);
    ui.battery.classList.toggle('off', !on);
    ui.battery.classList.toggle('flicker', flicker && dist < R.batteryNear);
    const breath = corner ? 'OUT OF BREATH — HIDING' : 'OUT OF BREATH';
    if (ui.breath.textContent !== breath) ui.breath.textContent = breath;
    ui.breath.hidden = !panting;
    renderWorld();

    if (!dying && game.powered && player.z > S.GATE.z + 1.5 && Math.abs(player.x) < S.GATE.half && doors.gate > 0.8) {
      game.won = true;
      showScreen('escaped');
    } else if (dying && t - game.caughtAt > 1.3) {
      showScreen('caught');
    }
  }

  reset();
  menuView(0);
  menu.dataset.state = mode;
  playButton.hidden = false;
  byId('loading').hidden = true;

  const menuStart = performance.now();
  function frame(now) {
    const dt = Math.min(0.10, (now - previous) / 1000);
    previous = now;
    if (mode === 'landing') menuView((now - menuStart) / 1000);
    if (mode === 'playing') tick(dt);
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);
}

export async function boot() {
  setProgress(5);
  const [sound] = await Promise.all([
    loadSound(loading),
    loadMonster(),
    loadProps(),
    Promise.all(PEND),
    document.fonts.load('800 32px "SF Pro"'),
  ]);
  drawSigns();
  drawWarn();
  setProgress(100);
  play(sound);
}
