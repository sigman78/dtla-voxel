import { resolvePerformanceProfile } from './performanceProfile';
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { Bar } from './bar';
import { Caption } from './caption';
import { installCity } from './city';
import { Daylight } from './daylight';
import { Hud } from './hud';
import { Labels } from './labels';
import { Nav } from './nav';
import { ObstructionLights } from './obstructionLights';
import { makePost } from './post';
import type { SearchItem } from './search';
import { TileStreamer } from './stream';
import { ShadowTiles } from './shadowTiles';
import { Stats } from './stats';
import { dateOf, dayOfYear, hourAt, losAngelesDate, SOLAR_YEAR, solarNoon, trueNorthRotation } from './sun';
import type { Facts, Label, Meta, View } from './types';
import { $, coarsePointer, dataUrl, ease, el, fetchJson, setDataAssets } from './util';
import { LOD_DEBUG_COLORS, makeUniforms, makeVoxelMaterial } from './voxelMaterial';
import { Meshlets } from './v2/meshlets';
import { POOL_WIDTH } from './v2/quadPool';
import { FarField } from './v2/farField';
import { VisibilityBuffer } from './v2/visibility';
import { ClusterOcclusion } from './v2/occlusion';
import type { V3 } from './v3/v3';
import './style.css';

declare global {
  interface Window { __ready?: boolean; __three?: object; __city?: { complete: boolean } }
}

const RAD = Math.PI / 180;
const TODAY = dayOfYear(losAngelesDate());
const DAYS = { midsummer: 172, midwinter: 355, today: TODAY };

const qs = new URLSearchParams(location.search);
const blurLod = Math.max(0, +(qs.get('blurlod') ?? 0) || 0);
const performanceProfile = resolvePerformanceProfile(qs, coarsePointer() && Math.min(screen.width, screen.height) < 600);
const renderer = makeRenderer();
// Renderer v3 (WebGPU via Rust/wasm; reuses v2's meshlet data) is the desktop default and falls back to v2
// (meshlets + visibility-buffer shading, WebGL2) when WebGPU or the wasm module is unavailable;
// ?renderer=v2 and ?renderer=v1 select the earlier renderers. The mobile profile stays on v1 until v2 / v3
// are measured on phone GPUs (?renderer=v2 or v3 opts in), and so does any GPU whose texture size cannot
// hold the quad pool at 1.5x the resident geometry budget.
const rendererChoice = chooseRenderer();
const meshlets = rendererChoice !== 'v1'
  ? new Meshlets({ maxRows: renderer.capabilities.maxTextureSize, keepRecords: qs.has('bench') }) : null;
function chooseRenderer() {
  const requested = qs.get('renderer');
  if (requested === 'v1') return 'v1';
  if (requested === 'v3') return 'v3';
  if (!requested && performanceProfile.name === 'mobile') return 'v1';
  const poolQuads = renderer.capabilities.maxTextureSize * POOL_WIDTH, needed = 1.5 * performanceProfile.streaming.residentBytes / 16;
  if (poolQuads < needed) { console.warn(`renderer v2 needs ${Math.ceil(needed / POOL_WIDTH)} texture rows; using v1`); return 'v1'; }
  return requested === 'v2' ? 'v2' : 'v3';
}
const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(28, innerWidth / innerHeight, 0.5, 9000);
const controls = makeControls();
const post = makePost(renderer, scene, camera);
let farField: FarField | null = null;
let visibility: VisibilityBuffer | null = null;
let v3: V3 | null = null;
let v3Meta: Meta | null = null;
// Zero-index draw: Three uploads attributes while preparing the render list, but draws no pixels.
// This spreads hidden replacement uploads across frames before an atomic LOD switch.
const uploadScene = new THREE.Scene();
const uploadMaterial = new THREE.MeshBasicMaterial({colorWrite:false,depthWrite:false});
function prepareTile(mesh:THREE.Mesh) {
  const material=mesh.material, start=mesh.geometry.drawRange.start, count=mesh.geometry.drawRange.count, autoClear=renderer.autoClear, shadows=renderer.shadowMap.enabled;
  mesh.geometry.setDrawRange(0,0);mesh.material=uploadMaterial;mesh.visible=true;mesh.frustumCulled=false;
  renderer.autoClear=false;renderer.shadowMap.enabled=false;uploadScene.add(mesh);
  try { renderer.render(uploadScene,camera); }
  finally {
    uploadScene.remove(mesh);mesh.material=material;mesh.visible=false;mesh.frustumCulled=true;
    mesh.geometry.setDrawRange(start,count);renderer.autoClear=autoClear;renderer.shadowMap.enabled=shadows;
  }
}
const daylight = new Daylight(renderer, scene, performanceProfile.shadows);
renderer.domElement.addEventListener('webglcontextlost',()=>{
  daylight.contextLost();
  meshlets?.pool.contextLost();
  farField?.dispose();
  visibility?.dispose();
  scene.traverse(object=>{
    if(object instanceof THREE.Mesh || object instanceof THREE.Points) object.geometry.dispose();
  });
});
renderer.domElement.addEventListener('webglcontextrestored',()=>{daylight.restore();});
const nav = new Nav(camera, controls, renderer.domElement, (v) => flyTo(v));
const bar = new Bar({ days: DAYS, onDay: (d) => { setDay(d); share(); }, onHour: (h) => { setHour(h); share(); } });
const stats = new Stats();
stats.info = rendererInfo;
const map = new THREE.Box3();
const selectionLight = new THREE.Vector3();
const tiltShift = qs.get('tilt') !== '0' && (innerWidth >= 600 || qs.get('tilt') === '1');
let labels: Labels | null = null, hud: Hud | null = null;
let world: TileStreamer['world'] | null = null, streamer: TileStreamer | null = null;
let city: Awaited<ReturnType<typeof installCity>> | null = null;
let shadowTiles: ShadowTiles | null = null;
let obstructionLights: ObstructionLights | null = null;
let uniforms: ReturnType<typeof makeUniforms> | null = null, views: Record<string, View> = {};
let fly: ((now: number) => void) | null = null;
let barRect: DOMRect | null = null;
let roam = 1500; // how far the camera may stray beyond the map's edge
let elevationBase = 0;
let debugLod = false;
let lodMaterials: Map<number, THREE.Material> | null = null;
let lodFoliageMaterial: THREE.Material | null = null;
let renderDirty = true;
const lodLegend = el('aside', 'lod-legend', `<b>Tile LOD · F4 to hide</b>${LOD_DEBUG_COLORS.map(([s, color]) => `<span><i style="background:${color}"></i>${s} m</span>`).join('')}`);
lodLegend.hidden = true;
// F3: the active renderer and what it can report about the frame.
const gpuName = (() => {
  const gl = renderer.getContext(), ext = gl.getExtension('WEBGL_debug_renderer_info');
  let s = String(ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER));
  // ANGLE wraps it: "ANGLE (Intel, Intel(R) UHD Graphics 770 (0x00004680) Direct3D11 vs_5_0 ps_5_0, D3D11)".
  const m = /^ANGLE \((.*)\)$/.exec(s);
  if (m) { const parts = m[1].split(', '); s = parts[1] ?? parts[0]; }
  return s.replace(/^ANGLE Metal Renderer: /, '').replace(/\s*\(0x[0-9a-f]+\)/i, '').replace(/\s+(Direct3D|vs_|OpenGL).*$/, '').trim();
})();
function rendererInfo(): (string | false)[] {
  const ms = (v: number) => v.toFixed(2);
  const n = (v: number) => new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 }).format(v);
  const c = renderer.domElement, common = [
    `GPU             ${gpuName.slice(0, 26)}`,
    `Canvas          ${c.width} x ${c.height} @ ${renderer.getPixelRatio().toFixed(2)}x`,
    `Profile         ${performanceProfile.name}`,
  ];
  if (v3) {
    const s = v3.stats, o = v3.options;
    const geo = s.cullMs + s.geometryMs + s.hizMs + s.phase2Ms + s.swrMs, post = s.bloomMs + s.dofMs + s.compositeMs + s.smaaMs;
    const total = geo + s.lightingMs + s.shadeMs + post;
    return ['Renderer        v3 WebGPU (Rust/wasm)', ...common,
      total > 0 ? `GPU frame       ${ms(total)} ms` : 'GPU timing      unavailable',
      total > 0 && `  geometry ${ms(geo)}  light ${ms(s.lightingMs)}`,
      total > 0 && `  shade ${ms(s.shadeMs)}  post ${ms(post)}`,
      total > 0 && `  bloom ${ms(s.bloomMs)} dof ${ms(s.dofMs)} comp ${ms(s.compositeMs)}`,
      total > 0 && `  smaa ${ms(s.smaaMs)}`,
      `Clusters        ${n(s.baseClusters + s.foliageClusters)} drawn`,
      `  ${n(s.occludedClusters)} occluded, ${n(s.phase2Clusters)} in phase 2`,
      `Quads drawn     ${n(s.baseQuads + s.foliageQuads)}`,
      `Light           ${o.shadows ? 'RT sun' : 'no sun'}, ${o.ao ? 'RT AO' : 'no AO'}, ${o.accumulate ? `hist ${v3.history}` : 'no accum'}`,
      `Depth of field  ${!o.dof ? 'off' : o.dofLens ? `lens x${o.dofScale}` : 'v2 blur'}`,
      ''];
  }
  const fellBack = rendererChoice === 'v3' ? ' (no WebGPU)' : '';
  if (visibility) {
    return [`Renderer        v2 WebGL2${fellBack}`, ...common,
      `Shading         ${visibility.enabled ? 'visibility buffer' : 'forward (compiling)'}`,
      `Tiles drawn     ${visibility.stats.tiles}`,
      `Occlusion       ${visibility.occlusion?.enabled ? 'GPU Hi-Z' : 'off'}`,
      'GPU timing      with ?bench=1', ''];
  }
  return [`Renderer        v1 WebGL2 forward${fellBack}`, ...common, 'GPU timing      with ?bench=1', ''];
}

function applyDebugLod() {
  renderDirty = true;
  // v2 and v3 shade tiles in their own passes: they tint by LOD there. v1 swaps tile materials.
  if (visibility) visibility.lodDebug = debugLod;
  if (v3) v3.options.debugLod = debugLod;
  if (visibility || v3 || !streamer || !uniforms) return;
  const mode = meshlets ? 'pool' as const : streamer.packed;
  if (debugLod) lodMaterials ??= new Map(LOD_DEBUG_COLORS.map(([s, color]) => [s, makeVoxelMaterial(uniforms!, mode, color, performanceProfile)]));
  if (debugLod) lodFoliageMaterial ??= makeVoxelMaterial(uniforms, mode, LOD_DEBUG_COLORS[0][1], performanceProfile);
  streamer.setDebugMaterials(debugLod ? lodMaterials : null, debugLod ? lodFoliageMaterial : null);
}

nav.cancelFly = () => { fly = null; };
new ResizeObserver(() => { barRect = null; }).observe(bar.el);
el('div', '', `<div>Map data <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">© OpenStreetMap contributors</a></div>
  <div>Disney Hall model: <a href="https://doi.org/10.5281/zenodo.10382043" target="_blank" rel="noopener">Russell.Zazueta.Rivera</a> · <a href="https://creativecommons.org/licenses/by/4.0/" target="_blank" rel="noopener">CC BY 4.0</a></div>`).id = 'credits';
if (qs.get('ui') === '0') document.body.classList.add('noui');
addEventListener('resize', onResize);
addEventListener('keydown', (e) => {
  if (e.code === 'F4' && !e.repeat && !(e.metaKey || e.ctrlKey || e.altKey || e.shiftKey)) {
    e.preventDefault();
    debugLod = !debugLod;
    lodLegend.hidden = !debugLod;
    applyDebugLod();
  }
  if (e.key === '/' && !(e.metaKey || e.ctrlKey || e.altKey) && !(e.target as Element).closest?.('input')) { bar.search.input.focus(); e.preventDefault(); }
});
tamePinch(renderer.domElement);
boot().catch((e) => { $('#loading-text').textContent = `Could not load the map data (${e instanceof Error ? e.message : e})`; throw e; });

function makeRenderer() {
  const r = new THREE.WebGLRenderer({ antialias: false, powerPreference: 'high-performance', preserveDrawingBuffer: true });
  r.setPixelRatio(Math.min(devicePixelRatio, performanceProfile.rendering.maxPixelRatio));
  r.setSize(innerWidth, innerHeight);
  r.shadowMap.enabled = true;
  r.shadowMap.type = THREE.PCFShadowMap;
  r.toneMapping = THREE.NoToneMapping;
  r.outputColorSpace = THREE.SRGBColorSpace;
  $('#app').appendChild(r.domElement);
  return r;
}

function makeControls() {
  const c = new OrbitControls(camera, renderer.domElement);
  Object.assign(c, { enableDamping: true, dampingFactor: 0.16, rotateSpeed: 0.3, minDistance: 4, maxDistance: 7000, screenSpacePanning: false, zoomToCursor: true, zoomSpeed: 2.0 });
  if (coarsePointer()) Object.assign(c, { panSpeed: 1.6, zoomSpeed: 1 }); // the map moves and scales with the fingers
  return c;
}

// Zero selects adaptive detail; ?lod=1|2|4|8 forces the diagnostic fixed-level path.
function pickLevel(meta: Meta) {
  const have = meta.tiles.levels.map((l) => l.s), asked = Number(qs.get('lod'));
  if (have.includes(asked)) return asked;
  return 0; // adaptive by default; explicit lod retains the fixed-level diagnostic path
}

// a trackpad pinch arrives as Ctrl+wheel, which OrbitControls amplifies 10x: re-sent as a plain wheel at ~3x
function tamePinch(dom: HTMLElement) {
  dom.addEventListener('wheel', (e) => {
    if (!e.ctrlKey || !e.isTrusted) return;
    e.stopImmediatePropagation(); e.preventDefault();
    dom.dispatchEvent(new WheelEvent('wheel', { deltaY: e.deltaY * 3, deltaMode: e.deltaMode, clientX: e.clientX, clientY: e.clientY, bubbles: true, cancelable: true }));
  }, { capture: true, passive: false });
}

function onResize() {
  renderDirty = true;
  camera.aspect = innerWidth / innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(innerWidth, innerHeight);
  post.composer.setSize(innerWidth, innerHeight);
  v3?.resize(renderer.domElement.width, renderer.domElement.height);
  barRect = null;
}

function setHour(h: number) {
  renderDirty = true;
  daylight.apply(h);
  bar.setHour(h);
}

// the marks on the hour slider for a day of the year
const timesOf = (d: number) => ({ morning: Math.max(7.5, hourAt(d, 6, false)), midday: solarNoon(d), 'golden hour': hourAt(d, 10, true),
  sunset: hourAt(d, -0.83, true), 'blue hour': hourAt(d, -7, true), night: Math.min(23.5, Math.max(22, hourAt(d, -14, true))) });

// a new day keeps the time of day it was at (golden hour stays golden hour), else the clock time
function setDay(d: number) {
  const times = timesOf(daylight.day), was = Object.entries(times).find(([, h]) => Math.abs(h - daylight.hour) < 1 / 3)?.[0] as keyof typeof times | undefined;
  daylight.day = d;
  const now = timesOf(d);
  bar.setDay(d, now);
  setHour(was ? now[was] : daylight.hour);
}

let shareT = 0;
function share() {
  clearTimeout(shareT);
  shareT = setTimeout(() => {
    const d = dateOf(daylight.day);
    qs.set('date', `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`);
    qs.set('hour', daylight.hour.toFixed(2));
    history.replaceState(null, '', `?${qs}`);
  }, 400);
}

function flyTo(v: Pick<View, 'pos' | 'target' | 'ms'>) {
  const p0 = camera.position.clone(), q0 = controls.target.clone(), t0 = performance.now();
  const p1 = new THREE.Vector3(...v.pos), q1 = new THREE.Vector3(...v.target);
  fly = (now) => {
    const t = Math.min(1, (now - t0) / (v.ms ?? 1600)), e = ease(t);
    camera.position.lerpVectors(p0, p1, e);
    controls.target.lerpVectors(q0, q1, e);
    if (t >= 1) fly = null;
  };
}

// the whole map from the south-west (compass, not grid), 35° down, as close as fits the screen
function frameAll(meta: Meta): View {
  const { W, D } = meta, top = Math.min(meta.H, 200), target = new THREE.Vector3(W / 2, 20, D / 2);
  const dir = daylight.skyDir(225 * RAD, 35 * RAD), cam = camera.clone(), p = new THREE.Vector3();
  cam.far = 1e6;
  cam.updateProjectionMatrix();
  const corners = [0, W].flatMap((x) => [0, D].flatMap((z) => [0, top].map((y) => new THREE.Vector3(x, y, z))));
  const fits = (dist: number) => {
    cam.position.copy(target).addScaledVector(dir, dist);
    cam.lookAt(target);
    cam.updateMatrixWorld();
    return corners.every((c) => { p.copy(c).project(cam); return Math.abs(p.x) < 0.94 && Math.abs(p.y) < 0.9 && p.z < 1; });
  };
  let lo = 100, hi = 40000;
  for (let i = 0; i < 40; i++) { const m = (lo + hi) / 2; if (fits(m)) hi = m; else lo = m; }
  return { label: 'Whole map', pos: target.clone().addScaledVector(dir, hi).toArray(), target: target.toArray() };
}

// frame a place from the current compass direction, ~30° down, with a label on it
function goPlace(x: number, y: number, size: number, pin: Facts | null) {
  if (!world) return;
  const g = world.groundAt(x, y), top = world.top(Math.floor(x), Math.floor(y)), h = Math.max(0, top - g);
  labels?.pin(pin && { ...pin, x, y, z: Math.max(top, g + 2) });
  const t = new THREE.Vector3(x + 0.5, g + Math.min(h * 0.5, 60), y + 0.5);
  const dist = Math.min(800, Math.max(170, size * 1.6 + h * 1.8));
  const az = Math.atan2(camera.position.x - controls.target.x, camera.position.z - controls.target.z), el = 0.52;
  const pos = t.clone().add(new THREE.Vector3(Math.sin(az) * Math.cos(el), Math.sin(el), Math.cos(az) * Math.cos(el)).multiplyScalar(dist));
  flyTo({ pos: pos.toArray(), target: t.toArray() });
}

function goView(v: View) {
  labels?.pin(null);
  flyTo(v);
}

function onLabel(l: Label) {
  const v = Object.values(views).find((w) => w.label === l.name);
  if (v) goView(v);
  else goPlace(l.x, l.y, 60, null);
}

function searchItems(meta: Meta): SearchItem[] {
  return [
    ...Object.values(views).map((v) => ({ name: v.label, kind: 'viewpoint', featured: true, go: () => goView(v) })),
    ...(meta.labels ?? []).map((l) => ({ name: l.name, alt: [l.en, l.alt].join(' '), kind: l.kind, go: () => goPlace(l.x, l.y, Math.max(40, (l.R ?? 20) * 1.4), null) })),
  ];
}

// keep the focus over the city and the camera within `roam` of it
function keepInside() {
  if (map.isEmpty() || nav.turning) return;
  const t = controls.target, p = camera.position, m = 60, M = roam;
  const cx = THREE.MathUtils.clamp(t.x, map.min.x + m, map.max.x - m), cz = THREE.MathUtils.clamp(t.z, map.min.z + m, map.max.z - m);
  if (cx !== t.x || cz !== t.z) { p.x += cx - t.x; p.z += cz - t.z; t.x = cx; t.z = cz; }
  p.x = THREE.MathUtils.clamp(p.x, map.min.x - M, map.max.x + M);
  p.z = THREE.MathUtils.clamp(p.z, map.min.z - M, map.max.z + M);
}

async function boot() {
  const meta = await fetchJson<Meta>(dataUrl('meta.json'));
  setDataAssets(meta.assets);
  uniforms = makeUniforms(meta);
  if (rendererChoice === 'v3' && meshlets) {
    const { V3 } = await import('./v3/v3');
    v3 = await V3.create($('#app'), renderer.domElement.width, renderer.domElement.height);
    if (v3) {
      v3Meta = meta;
      v3.attach(meshlets);
      v3.setScene(meta, uniforms);
      v3.options.debugClusters = qs.get('v3debug') === '1';
      // Two-phase occlusion and ray-traced sun shadows and AO are on unless ?v3occ=0, ?v3shadows=0, ?v3ao=0.
      v3.options.occlusion = qs.get('v3occ') !== '0';
      v3.options.shadows = qs.get('v3shadows') !== '0';
      v3.options.ao = qs.get('v3ao') !== '0';
      if (qs.has('v3aor')) v3.options.aoRadius = +qs.get('v3aor')!;
      for (const s of (qs.get('v3drop') ?? '').split(',')) if (+s > 0) v3.dropLevels.add(+s);
      if (+(qs.get('v3far') ?? 0) > 0) v3.dropBeyond = +qs.get('v3far')!;
      if (qs.get('v3rtstats') === '1') v3.options.rtStats = true;
      if (qs.get('v3rtmid') === '0') v3.options.rtNoMid = true;
      if (qs.get('v3sunil') === '0') v3.options.sunInterleave = false;
      if (qs.get('v3movecap')) v3.moveCap = Math.max(0, Math.min(62, +qs.get('v3movecap')!));
      if (+(qs.get('v3near') ?? 0) > 0) v3.dropWithin = +qs.get('v3near')!;
      v3.options.swr = qs.get('v3swr') === '1';
      if (qs.has('v3swrpx')) v3.options.swrExtent = +qs.get('v3swrpx')!;
      // The v2 post chain (bloom, depth blur, SMAA) and accumulation of the traced light: on unless
      // ?v3bloom=0, ?v3dof=0 (or ?tilt=0), ?v3aa=0, ?v3accum=0. The depth of field is a thin lens;
      // ?v3dof=tilt keeps v2's depth blur, ?v3dofk=X scales the lens blur (default 1.5).
      v3.options.bloom = qs.get('v3bloom') !== '0';
      v3.options.dof = qs.get('v3dof') !== '0';
      v3.options.dofLens = qs.get('v3dof') !== 'tilt';
      const dofk = +(qs.get('v3dofk') ?? NaN);
      if (Number.isFinite(dofk)) v3.options.dofScale = Math.max(0, dofk);
      v3.options.smaa = qs.get('v3aa') !== '0';
      v3.options.accumulate = qs.get('v3accum') !== '0';
      if (qs.has('v3hist')) v3.history = Math.max(1, Math.min(62, +qs.get('v3hist')! || 32));
    }
  }
  const packed = meshlets ? 'pool' as const : qs.get('geometry') !== 'expanded';
  if (meshlets) uniforms.uQuadPool = meshlets.pool.uniform;
  streamer = new TileStreamer(meta, makeVoxelMaterial(uniforms, packed, undefined, performanceProfile), scene, packed !== false, performanceProfile.streaming, meshlets);
  v3?.attachStreamer(streamer, meta);
  // Diagnostic comparisons: 1 uses visible detail; 2/4/8 cap distant casters.
  shadowTiles = new ShadowTiles(streamer, meta, renderer, scene, performanceProfile.shadows.minimumLevel, performanceProfile.shadows);
  if (meshlets && !v3) {
    const sun = scene.children.find((o): o is THREE.DirectionalLight => o instanceof THREE.DirectionalLight)!;
    shadowTiles.beforeShadow = (proxies) => meshlets.cullLight(proxies, sun);
    farField = new FarField(scene, camera, streamer.group, () => camera.position.distanceTo(controls.target));
    farField.enabled = qs.get('farfield') === '1';
    farField.install(post.composer.passes[0] as never);
    // Visibility-buffer (deferred) shading is on unless ?vis=0. ?occlusion=1 adds two-phase GPU cluster
    // occlusion (research: a net loss in WebGL2; its depth pyramid needs float render targets).
    const occlusion = qs.get('occlusion') === '1' && !!renderer.getContext().getExtension('EXT_color_buffer_float');
    visibility = new VisibilityBuffer(scene, camera, streamer.group, sun, uniforms, () => streamer!.foliageInUse, performanceProfile,
      occlusion ? new ClusterOcclusion() : null);
    visibility.install(post.composer.passes[0] as never);
    // Shade forward until the visibility programs have compiled in the background, so a cold shader
    // cache does not block the first frames (a 1-2 s stall on first visits otherwise).
    if (qs.get('vis') !== '0') void visibility.precompile(renderer).then(() => { visibility!.enabled = true; renderDirty = true; });
    // Camera cluster lists are rebuilt inside the scene pass (outermost wrapper), so every composer render
    // draws lists for the current camera, not only frames of the animation loop.
    const scenePass = post.composer.passes[0] as unknown as { render: (...args: unknown[]) => void }, renderScene = scenePass.render.bind(scenePass);
    scenePass.render = (...args: unknown[]) => {
      meshlets.cullCamera(streamer!.group.children as THREE.Mesh[], camera, renderer.domElement.height);
      renderScene(...args);
    };
  }
  applyDebugLod();
  world = nav.world = streamer.world;
  map.set(new THREE.Vector3(0, 0, 0), new THREE.Vector3(meta.W, meta.H, meta.D));
  daylight.uniforms = uniforms;
  daylight.bloom = post.bloom;
  elevationBase = meta.base;
  await daylight.sky.loadHorizon(qs.get('mountains') !== '0');
  v3?.setRidge(daylight);
  daylight.theta = trueNorthRotation(meta.theta_deg || 0, meta.center, meta.crs);

  const overview = frameAll(meta), reach = new THREE.Vector3(...overview.pos).distanceTo(new THREE.Vector3(...overview.target));
  views = { ...meta.views, ...(meta.views?.default ? {} : { default: overview }) };
  camera.far = Math.max(9000, reach * 2.2);
  camera.updateProjectionMatrix();
  controls.maxDistance = Math.max(7000, reach * 1.3);
  roam = Math.max(1500, reach);
  const v0 = views[qs.get('view') ?? ''] ?? views.default, cam = qs.get('cam')?.split(',').map(Number);
  camera.position.set(...(cam?.length === 6 ? [cam[0], cam[1], cam[2]] as const : v0.pos));
  controls.target.set(...(cam?.length === 6 ? [cam[3], cam[4], cam[5]] as const : v0.target));

  const md = qs.get('date')?.split('-').map(Number);
  setDay(md?.length === 2 ? dayOfYear(new Date(SOLAR_YEAR, md[0] - 1, md[1])) : TODAY);
  setHour(qs.get('hour') ? +qs.get('hour')! : timesOf(daylight.day)['golden hour']);

  const level = pickLevel(meta);
  const minimumLevel = streamer.levels.find(s => s <= performanceProfile.lod.minimumLevel) ?? 1;
  city = await installCity({ streamer, uniforms, meta, scene, shadowTiles, focus: () => controls.target, camera, caption: new Caption(bar.el), level,
    onCastersChanged: () => daylight.invalidateShadow(),
    light: () => daylight.copyDirection(selectionLight), height: () => renderer.domElement.height, minimumLevel, profile: performanceProfile,
    // v2 blur-aware LOD: detail the depth blur hides is not refined (?blurlod=weight, e.g. 0.5; off by default).
    detail: meshlets && blurLod > 0 ? (d: number) => 1 + blurLod * post.blurAt(d) : null });
  obstructionLights = new ObstructionLights(scene, meta, level || 1);
  labels = new Labels(meta.labels ?? [], onLabel);
  labels.gate = city.gate;
  hud = new Hud(renderer.domElement);
  bar.search.setItems(searchItems(meta));
  $('#loading').classList.add('hidden');
  window.__city = city;
  window.__ready = true;
}

let lastT = performance.now();
const t0 = lastT;
const drawnWorld = new THREE.Matrix4(), drawnProjection = new THREE.Matrix4(), drawnTarget = new THREE.Vector3();
const animationFrustum = new THREE.Frustum(), animationMatrix = new THREE.Matrix4();
let drawnVisibility = -1, animatedWater = false;
// Brief settling allowance for initial post-processing resources and camera damping.
let settleFrames = 8;
renderer.domElement.addEventListener('webglcontextrestored', () => { renderDirty = true; settleFrames = 8; });
const continuous = qs.get('continuous') === '1'; // Diagnostic comparison path.
renderer.setAnimationLoop((now) => {
  fly?.(now);
  const dt = Math.min(0.1, (now - lastT) / 1000);
  lastT = now;
  nav.update(dt);
  controls.update(); nav.clamp(); keepInside();
  if (city?.complete) document.body.classList.remove('loading');
  streamer?.flush(performanceProfile.streaming.uploadBytesPerFrame,v3 ? undefined : prepareTile);
  streamer?.update(camera);
  camera.updateMatrixWorld();
  const visibility = city?.visibilityVersion ?? 0;
  const changed = renderDirty || visibility !== drawnVisibility
    || !drawnWorld.equals(camera.matrixWorld) || !drawnProjection.equals(camera.projectionMatrix) || !drawnTarget.equals(controls.target);
  if (changed) {
    animationFrustum.setFromProjectionMatrix(animationMatrix.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse));
    animatedWater = false;
    if (streamer?.group.visible) for (const node of streamer.nodes.values()) {
      if (node.waterBounds && node.mesh?.visible && animationFrustum.intersectsBox(node.waterBounds)) { animatedWater = true; break; }
    }
    settleFrames = v3?.settleFrames ?? 8;
  }
  // Nighttime beacons remain continuous. Water bounds conservatively enclose emitted faces.
  const rendered = continuous || changed || !city?.complete || animatedWater || daylight.night > 0.001 || settleFrames > 0 || daylight.shadowDirty;
  if (rendered) {
    const above = camera.position.y - (world ? world.groundAt(camera.position.x, camera.position.z) : 18) + 3;
    const viewDist = camera.position.distanceTo(controls.target);
    post.setHeight(above, tiltShift, viewDist);
    daylight.setFogFrom(viewDist);
    if (uniforms) uniforms.uTime.value = (now - t0) / 1000;
    daylight.sky.mesh.position.copy(camera.position);
    daylight.sky.eyeElevation = camera.position.y + elevationBase;
    daylight.fitShadow(controls.target, camera, viewDist, map);
    if (city) obstructionLights?.update((now - t0) / 1000, daylight.night, renderer.getPixelRatio(), city.gate, city.levelAt);
    if (v3 && uniforms && streamer && v3Meta) {
      v3.render(camera, scene, daylight, uniforms, v3Meta, streamer.group, streamer.foliageInUse, (now - t0) / 1000,
        { bloomIntensity: post.bloom.intensity, dof: post.dof() });
      daylight.shadowRendered();
    } else post.composer.render();
    drawnWorld.copy(camera.matrixWorld); drawnProjection.copy(camera.projectionMatrix); drawnTarget.copy(controls.target);
    drawnVisibility = visibility; renderDirty = false;
    if (settleFrames > 0) settleFrames--;
  }
  barRect ??= bar.rect;
  labels?.update(camera, world, barRect, hud?.rects ?? [], (streamer?.revision ?? 0) + (city?.visibilityVersion ?? 0));
  stats.update(now, streamer, camera, rendered);
});

window.__three = { performanceProfile, meshlets, get v3() { return v3; }, get farField() { return farField; }, get visibility() { return visibility; }, camera, controls, nav, bar, scene, renderer, flyTo, setHour, setDay, map, daylight, post, frameAll };

// In-browser render benchmark (?bench=1): for devices the Playwright harness cannot drive (src/bench/benchMode.ts).
if (qs.has('bench')) {
  (window as unknown as { __bench: object }).__bench = { THREE, get streamer() { return streamer; }, get shadowTiles() { return shadowTiles; },
    get uniforms() { return uniforms; }, get foliageMaterial() { return streamer?.foliageInUse; }, profile: performanceProfile };
  void import('./bench/benchMode').then((m) => m.runBench(qs));
}
