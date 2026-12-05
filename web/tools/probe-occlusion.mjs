// Dev probe: recall of the two-phase GPU cluster occlusion test against the exact oracle
// (per-cluster box occlusion queries against the full depth buffer).
//   node tools/probe-occlusion.mjs [views] [out.json]
// For clusters the camera actually draws that the oracle tests (in frustum), reports how many the oracle
// hides, how many the GPU test hides (recall), false culls, and why the misses were kept, by re-running
// the GPU test in JS on the read-back pyramid: near-plane crossing, sky in the footprint, or a merely
// conservative footprint. It also estimates recall for finer footprints (more texels at a lower level).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { PAGE, STREET } from '../src/bench/benchPage.js';

const pw = path.join(os.homedir(), 'AppData/Local/ms-playwright');
const executablePath = fs.readdirSync(pw).filter(n => /^chromium-\d+$/.test(n)).sort((a, b) => +b.split('-')[1] - +a.split('-')[1])
  .map(n => path.join(pw, n, 'chrome-win64/chrome.exe')).find(p => fs.existsSync(p));
const browser = await chromium.launch({ executablePath, headless: true, args: ['--enable-gpu', '--ignore-gpu-blocklist', ...(process.env.GPU === 'dgpu' ? ['--use-angle=vulkan'] : [])] });
const out = {};
for (const view of (process.argv[2] || 'civic,bunkerhill,street').split(',')) {
  const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
  page.on('pageerror', e => console.log('pageerror', String(e)));
  const q = view === 'street' ? `cam=${STREET.pos.join(',')},${STREET.target.join(',')}` : `view=${view}`;
  await page.goto(`http://127.0.0.1:5177/?${q}&renderer=v2&vis=1&occlusion=1&ui=0&continuous=1&hour=13&date=11-02&bench=probe`);
  await page.waitForFunction(() => window.__city?.complete, null, { timeout: 300000 });
  if (view === 'street') await page.evaluate(({ pos, target, eye, look }) => {
    const { camera, controls } = window.__three, w = window.__bench.streamer.world, g = w.groundAt(pos[0], pos[2]);
    camera.position.set(pos[0], g + eye, pos[2]); controls.target.set(target[0], g + look, target[2]); controls.update();
  }, STREET);
  await page.waitForTimeout(1500);
  await page.waitForFunction(() => window.__city?.complete, null, { timeout: 300000 });
  await page.waitForTimeout(1500);
  await page.evaluate(PAGE);
  // Oracle first (it renders its own box queries), then let the GPU test settle on the same camera.
  await page.evaluate(() => window.__rb.clusterOcclusion());
  const r = await page.evaluate(async () => {
    const { visibility, renderer, camera } = window.__three, rb = window.__rb, occ = visibility.occlusion;
    for (let i = 0; i < 10; i++) await new Promise(r => requestAnimationFrame(r));
    const W = 1024, bits = new Uint8Array(W * 1024 * 4);
    renderer.readRenderTargetPixels(occ.prev, 0, 0, W, 1024, bits);
    // Read back the max-depth pyramid used by the last test.
    // R32F targets read back as RED/FLOAT (the implementation read format): one float per texel.
    const levels = occ.levels.map(t => { const d = new Float32Array(t.width * t.height * 4); renderer.readRenderTargetPixels(t, 0, 0, t.width, t.height, d); return { w: t.width, h: t.height, d }; });
    const hz = (l, x, y) => { const L = levels[l]; x = Math.min(Math.max(x, 0), L.w - 1); y = Math.min(Math.max(y, 0), L.h - 1); return L.d[y * L.w + x]; };
    const size = [renderer.domElement.width, renderer.domElement.height], vp = new window.__bench.THREE.Matrix4();
    camera.updateMatrixWorld();
    vp.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    const e = vp.elements, oracle = new Map(rb.oracleItems.map(it => [it.start, it]));
    const proj = (x, y, z) => { const w = e[3] * x + e[7] * y + e[11] * z + e[15]; return [(e[0] * x + e[4] * y + e[8] * z + e[12]) / w, (e[1] * x + e[5] * y + e[9] * z + e[13]) / w, (e[2] * x + e[6] * y + e[10] * z + e[14]) / w, w]; };
    // JS twin of the TEST_VERTEX shader, with an optional finer footprint (levels below the shader's choice).
    const test = (it, finer = 0) => {
      let mn = [1e9, 1e9], mx = [-1e9, -1e9], zmin = 1e9;
      for (let i = 0; i < 8; i++) {
        const p = proj(i & 1 ? it.hi.x : it.lo.x, i & 2 ? it.hi.y : it.lo.y, i & 4 ? it.hi.z : it.lo.z);
        if (p[3] <= 1e-3) return { visible: true, why: 'near' };
        mn = [Math.min(mn[0], p[0]), Math.min(mn[1], p[1])]; mx = [Math.max(mx[0], p[0]), Math.max(mx[1], p[1])]; zmin = Math.min(zmin, p[2]);
      }
      const a = mn.map((v, k) => Math.min(Math.max(v * 0.5 + 0.5, 0), 1) * size[k]), b = mx.map((v, k) => Math.min(Math.max(v * 0.5 + 0.5, 0), 1) * size[k]);
      const extent = Math.max(b[0] - a[0], b[1] - a[1], 1);
      const level = Math.max(0, Math.min(Math.ceil(Math.log2(extent)) - 1 - finer, levels.length - 1)), texel = 2 ** (level + 1);
      let far = 0;
      for (let y = Math.floor(a[1] / texel); y <= Math.floor(b[1] / texel); y++) for (let x = Math.floor(a[0] / texel); x <= Math.floor(b[0] / texel); x++) far = Math.max(far, hz(level, x, y));
      const visible = zmin * 0.5 + 0.5 <= far + 1e-6;
      return { visible, why: !visible ? 'culled' : far >= 1 ? 'sky' : 'conservative', level, zmin: zmin * 0.5 + 0.5, far, a, b, texel };
    };
    const c = { drawnTested: 0, oracleHidden: 0, gpuHidden: 0, bothHidden: 0, falseCulls: 0, missNear: 0, missSky: 0, missConservative: 0, jsAgree: 0, finer1: 0, finer2: 0, finer3: 0, disagree: {}, agreeLevels: {}, nLevels: levels.length, level0: [levels[0].w, levels[0].h] };
    for (const m of window.__bench.streamer.group.children) {
      const g = m.geometry;
      if (!m.isMesh || !m.visible || !g.userData.meshlet) continue;
      const a = g.attributes.qCluster.array;
      for (let k = 0; k < g.instanceCount; k++) {
        const it = oracle.get(a[k * 2]);
        if (!it) continue;
        const gpuHidden = bits[(a[k * 2 + 1] >>> 7) * 4] === 0, oHidden = !it.visible;
        c.drawnTested++; if (oHidden) c.oracleHidden++; if (gpuHidden) c.gpuHidden++; if (gpuHidden && oHidden) c.bothHidden++; if (gpuHidden && !oHidden) c.falseCulls++;
        const t = test(it);
        if (t.visible !== !gpuHidden && !t.visible) { c.jsCullOracleHidden = (c.jsCullOracleHidden ?? 0) + (oHidden ? 1 : 0); c.jsCullOracleVisible = (c.jsCullOracleVisible ?? 0) + (oHidden ? 0 : 1); if (!c.sample) c.sample = { start: a[k * 2], slot: a[k * 2 + 1] >>> 7, count: a[k * 2 + 1] & 127, lo: it.lo, hi: it.hi, t, gpuBounds: [...g.attributes.qBounds.array.slice(k * 3, k * 3 + 3)], pos: m.position.toArray(), level: t.level }; }
        if (t.visible !== !gpuHidden) { const key = `L${t.level ?? 'n'}${t.visible ? 'jsVis' : 'jsCull'}`; c.disagree[key] = (c.disagree[key] ?? 0) + 1; continue; }
        c.agreeLevels[`L${t.level ?? 'n'}`] = (c.agreeLevels[`L${t.level ?? 'n'}`] ?? 0) + 1;
        c.jsAgree++;
        if (oHidden && !gpuHidden) c[t.why === 'near' ? 'missNear' : t.why === 'sky' ? 'missSky' : 'missConservative']++;
        if (oHidden) for (const f of [1, 2, 3]) if (!test(it, f).visible) c[`finer${f}`]++;
      }
    }
    return c;
  });
  const pct = (a, b) => b ? +(100 * a / b).toFixed(1) : 0;
  out[view] = { ...r, recallPct: pct(r.bothHidden, r.oracleHidden), finer1RecallPct: pct(r.finer1, r.oracleHidden), finer2RecallPct: pct(r.finer2, r.oracleHidden), finer3RecallPct: pct(r.finer3, r.oracleHidden) };
  console.log(view, JSON.stringify(out[view]));
  await page.close();
}
if (process.argv[3]) fs.writeFileSync(process.argv[3], JSON.stringify(out, null, 1));
await browser.close();
