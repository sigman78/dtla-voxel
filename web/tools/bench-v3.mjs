// Renderer v3 vs v2 benchmark: same views, streaming frozen after load, GPU pass times.
// usage: node tools/bench-v3.mjs out.json
//   URL=http://127.0.0.1:5177/  VIEWS=default,civic,bunkerhill,street  RENDERERS=v2,v3  SAMPLE_MS=4000  ROUNDS=2
//   DGPU=1 or LUID=high,low (Windows: run WebGL and WebGPU on the discrete / given adapter)
//   V3QUERY / V2QUERY=extra query for v3 / v2 runs (e.g. v3occ=0, tilt=0)  SHOTS=dir (save a screenshot per view and renderer)
// v2 is timed with EXT_disjoint_timer_query_webgl2 around each composer pass (pass0 = scene incl. the
// visibility buffer; then SSAO, bloom, DOF, final). v3 reports WebGPU timestamps per pass.
// The headless Chromium WebGPU adapter is the default one (the iGPU on the reference machine).
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { STREET } from '../src/bench/benchPage.js';

const out = process.argv[2] || 'bench-v3.json';
const pw = path.join(os.homedir(), 'AppData/Local/ms-playwright');
const executablePath = process.env.CHROME || (fs.existsSync(pw) && fs.readdirSync(pw)
  .filter(n => /^chromium-\d+$/.test(n)).sort((a, b) => +b.split('-')[1] - +a.split('-')[1])
  .map(n => path.join(pw, n, 'chrome-win64/chrome.exe')).find(p => fs.existsSync(p)));
// Windows: pin Chromium's GPU process (WebGL and WebGPU) to an adapter by LUID. DGPU=1 looks up the
// first NVIDIA or AMD adapter in the DirectX registry (LUIDs change at every boot); LUID=high,low overrides.
function discreteLuid() {
  const ps = "Get-ChildItem 'HKLM:/SOFTWARE/Microsoft/DirectX' | ForEach-Object { $p = Get-ItemProperty $_.PSPath; " +
    "if ($p.Description -match 'NVIDIA|AMD|Radeon') { $l = [uint64]$p.AdapterLuid; '{0},{1}' -f ($l -shr 32), ($l -band 0xffffffff) } } | Select-Object -First 1";
  const v = execFileSync('powershell', ['-NoProfile', '-Command', ps], { encoding: 'utf8' }).trim();
  if (!v) throw new Error('DGPU=1: no discrete adapter found');
  return v;
}
const luid = process.env.LUID || (process.env.DGPU ? discreteLuid() : '');
const browser = await chromium.launch({ ...(executablePath ? { executablePath } : { channel: 'chrome' }), headless: true, args: ['--enable-gpu', '--ignore-gpu-blocklist', '--disable-dawn-features=timestamp_quantization', ...(luid ? [`--use-adapter-luid=${luid}`] : [])] });
const viewport = { width: +(process.env.WIDTH || 1600), height: +(process.env.HEIGHT || 1000) };
const sampleMs = +(process.env.SAMPLE_MS || 4000), rounds = +(process.env.ROUNDS || 2);
const views = (process.env.VIEWS || 'default,civic,bunkerhill,street').split(',');
const renderers = (process.env.RENDERERS || 'v2,v3').split(',');
const shots = process.env.SHOTS;
const report = { date: new Date().toISOString(), browser: browser.version(), luid, viewport, sampleMs, rounds,
  revision: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
  worktreeDirty: !!execFileSync('git', ['status', '--porcelain'], { encoding: 'utf8' }).trim(), runs: [] };

const mean = a => a.length ? a.reduce((s, x) => s + x, 0) / a.length : NaN;
const median = a => { if (!a.length) return NaN; const s = [...a].sort((x, y) => x - y); return s[s.length >> 1]; };

async function open(view, renderer) {
  const context = await browser.newContext({ viewport, deviceScaleFactor: 1 });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(String(e)));
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
  const q = view === 'street' ? `cam=${STREET.pos.join(',')},${STREET.target.join(',')}` : `view=${view}`;
  const extra = (renderer === 'v3' ? process.env.V3QUERY : process.env.V2QUERY) ?? '';
  await page.goto(`${process.env.URL || 'http://127.0.0.1:5177/'}?${q}&hour=${process.env.HOUR || 13}&date=11-02&continuous=1&bench=harness&renderer=${renderer}${extra ? '&' + extra : ''}`);
  await page.waitForFunction(() => window.__ready, null, { timeout: 120000 });
  if (view === 'street') {
    await page.waitForFunction(() => window.__city?.complete, null, { timeout: 300000 });
    await page.evaluate(({ eye, look, pos, target }) => {
      const { camera, controls } = window.__three, w = window.__bench.streamer.world;
      camera.position.set(pos[0], w.groundAt(pos[0], pos[2]) + eye, pos[2]);
      controls.target.set(target[0], w.groundAt(pos[0], pos[2]) + look, target[2]);
      controls.update();
    }, STREET);
  }
  await page.waitForFunction(() => window.__city?.complete, null, { timeout: 300000 });
  await page.waitForTimeout(3000);
  await page.waitForFunction(() => window.__city?.complete, null, { timeout: 300000 });
  // Freeze streaming and selection; install timers.
  const info = await page.evaluate(() => {
    const S = window.__bench.streamer, T = window.__three;
    S.update = () => {}; S.flush = () => {};
    const keys = [...S.nodes.values()].filter(n => n.mesh?.visible).map(n => n.key).sort();
    const p = window.__v3b = { data: {}, active: false };
    const rec = (k, v) => { if (p.active && Number.isFinite(v)) (p.data[k] ??= []).push(v); };
    if (T.v3) {
      // Timestamps resolve asynchronously; sample once per animation frame.
      const tick = () => {
        const s = T.v3.stats;
        rec('cull', s.cullMs); rec('geometry', s.geometryMs); rec('hiz', s.hizMs); rec('lighting', s.lightingMs);
        rec('shade', s.shadeMs); rec('composite', s.compositeMs); rec('phase2', s.phase2Ms); rec('swr', s.swrMs); rec('swrClusters', s.swrClusters);
        rec('bloom', s.bloomMs); rec('smaa', s.smaaMs); rec('dof', s.dofMs ?? 0);
        const scene = s.cullMs + s.geometryMs + s.hizMs + s.phase2Ms + s.swrMs + s.lightingMs + s.shadeMs;
        const post = s.bloomMs + (s.dofMs ?? 0) + s.compositeMs + s.smaaMs;
        rec('scene', scene); rec('post', post);
        rec('frame', scene + post);
        rec('clusters', s.baseClusters + s.foliageClusters); rec('quads', s.baseQuads + s.foliageQuads); rec('tested', s.testedClusters);
        rec('occluded', s.occludedClusters); rec('phase2Clusters', s.phase2Clusters); rec('cpu', T.v3.cpuMs);
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
      return { keys, renderer: 'v3' };
    }
    const gl = T.renderer.getContext(), timer = gl.getExtension('EXT_disjoint_timer_query_webgl2');
    if (!timer) return { keys, renderer: 'v2', error: 'no timer query' };
    const pending = [];
    const names = ['scene', 'ssao', 'bloom', 'dof', 'final'];
    let frame = {};
    T.post.composer.passes.forEach((pass, i) => {
      const fn = pass.render;
      pass.render = function (...a) {
        const q = p.active ? gl.createQuery() : null;
        if (q) gl.beginQuery(timer.TIME_ELAPSED_EXT, q);
        const v = fn.apply(this, a);
        if (q) { gl.endQuery(timer.TIME_ELAPSED_EXT); pending.push({ q, k: names[i] ?? `pass${i}` }); }
        return v;
      };
    });
    const render = T.post.composer.render;
    T.post.composer.render = function (...a) {
      const disjoint = gl.getParameter(timer.GPU_DISJOINT_EXT);
      for (let i = pending.length - 1; i >= 0; i--) {
        const e = pending[i];
        if (!disjoint && !gl.getQueryParameter(e.q, gl.QUERY_RESULT_AVAILABLE)) continue;
        if (!disjoint) rec(e.k, gl.getQueryParameter(e.q, gl.QUERY_RESULT) / 1e6);
        gl.deleteQuery(e.q); pending.splice(i, 1);
      }
      return render.apply(this, a);
    };
    return { keys, renderer: 'v2', visibility: !!T.visibility?.enabled };
  });
  return { page, context, errors, info };
}

try {
  for (const view of views) {
    const runs = {};
    for (const renderer of renderers) {
      const t = Date.now();
      const { page, context, errors, info } = await open(view, renderer);
      const samples = [];
      for (let r = 0; r < rounds; r++) {
        await page.evaluate(() => { window.__v3b.data = {}; window.__v3b.active = true; });
        await page.waitForTimeout(sampleMs);
        samples.push(await page.evaluate(() => { window.__v3b.active = false; return window.__v3b.data; }));
      }
      const merged = {};
      for (const s of samples) for (const [k, v] of Object.entries(s)) (merged[k] ??= []).push(...v);
      const summary = Object.fromEntries(Object.entries(merged).map(([k, v]) => [k, { mean: +mean(v).toFixed(3), median: +median(v).toFixed(3), n: v.length }]));
      if (shots) { fs.mkdirSync(shots, { recursive: true }); await page.screenshot({ path: path.join(shots, `${view}-${renderer}.png`) }); }
      runs[renderer] = { ...info, keys: info.keys.length, summary, errors: errors.slice(0, 5), loadMs: Date.now() - t, keyList: info.keys };
      await context.close();
      const g = k => summary[k]?.median?.toFixed(2) ?? '-';
      console.log(view, renderer, renderer === 'v3'
        ? `scene ${g('scene')} (cull ${g('cull')} geo ${g('geometry')} swr ${g('swr')} [${g('swrClusters')}] hiz ${g('hiz')} p2 ${g('phase2')} light ${g('lighting')} shade ${g('shade')}) post ${g('post')} (bloom ${g('bloom')} dof ${g('dof')} composite ${g('composite')} smaa ${g('smaa')}) frame ${g('frame')} clusters ${g('clusters')} (p2 ${g('phase2Clusters')}, occluded ${g('occluded')}) quads ${g('quads')} cpu ${g('cpu')}`
        : `scene ${g('scene')} ssao ${g('ssao')} bloom ${g('bloom')} dof ${g('dof')} final ${g('final')}`, `tiles ${info.keys.length}`, errors.length ? `ERRORS ${errors.length}` : '');
    }
    if (runs.v2 && runs.v3) {
      const a = new Set(runs.v2.keyList), b = new Set(runs.v3.keyList);
      runs.sameTiles = a.size === b.size && [...a].every(k => b.has(k));
      if (!runs.sameTiles) console.log(view, 'tile sets differ:', a.size, b.size);
    }
    for (const r of Object.values(runs)) if (r && typeof r === 'object') delete r.keyList;
    report.runs.push({ view, ...runs });
    fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
    fs.writeFileSync(out, JSON.stringify(report, null, 2));
  }
} finally {
  await browser.close();
}
