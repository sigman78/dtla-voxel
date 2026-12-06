// Rendering technique benchmark: per-pass GPU timing of A/B variants on a frozen tile set,
// plus headroom oracles (occlusion, face direction, cluster culling, far field).
//
// Run Vite (npx vite --port 5177 --host 127.0.0.1), then from web/:
//   GPU=igpu|dgpu VIEWS=civic,street VARIANTS=base,expanded,prepass node tools/bench-render.mjs out.json
// GPU=dgpu launches Chromium with ANGLE/Vulkan (on this machine the only way headless Chromium
// selects the discrete GPU); GPU=igpu uses the default ANGLE/D3D11 adapter. CHROME overrides the binary.
// Variants are toggled inside one page with streaming frozen, so every variant draws the same tiles.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { chromium } from 'playwright-core';
import { PAGE, STREET } from '../src/bench/benchPage.js';

const out = process.argv[2] || 'bench-render.json';
const gpu = process.env.GPU || 'igpu';
const pw = path.join(os.homedir(), 'AppData/Local/ms-playwright');
const executablePath = process.env.CHROME || (fs.existsSync(pw) && fs.readdirSync(pw)
  .filter(n => /^chromium-\d+$/.test(n)).sort((a, b) => +b.split('-')[1] - +a.split('-')[1])
  .map(n => path.join(pw, n, 'chrome-win64/chrome.exe')).find(p => fs.existsSync(p)));
const args = ['--enable-gpu', '--ignore-gpu-blocklist',
  ...(gpu === 'dgpu' ? ['--use-angle=vulkan'] : [])];
const browser = await chromium.launch({ ...(executablePath ? { executablePath } : { channel: 'chrome' }), headless: true, args });
const viewport = { width: +(process.env.WIDTH || 1600), height: +(process.env.HEIGHT || 1000) };
const sampleMs = +(process.env.SAMPLE_MS || 4000), rounds = +(process.env.ROUNDS || 2);
const views = (process.env.VIEWS || 'default,civic,bunkerhill,street').split(',');
const variants = (process.env.VARIANTS || 'base,expanded,prepass,far600,far1200').split(',');
const shadowModes = (process.env.SHADOWS || 'cached,forced').split(',');
const oracles = process.env.ORACLES !== '0';
// The WebGL timer harness measures v1 / v2; without a renderer in QUERY it runs v2 (v3 is the app default; tools/bench-v3.mjs times it).
const query = /(^|&)renderer=/.test(process.env.QUERY || '') ? process.env.QUERY : ['renderer=v2', process.env.QUERY].filter(Boolean).join('&');
const report = { date: new Date().toISOString(), browser: browser.version(), gpuFlag: gpu, args, viewport, sampleMs, rounds, repeat: +(process.env.REPEAT || 1), lodScale: +(process.env.LODSCALE || 1),
  revision: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
  worktreeDirty: !!execFileSync('git', ['status', '--porcelain'], { encoding: 'utf8' }).trim(), query, runs: [] };
const save = () => { fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true }); fs.writeFileSync(out, JSON.stringify(report, null, 2)); };



try {
  for (const view of views) {
    const context = await browser.newContext({ viewport, deviceScaleFactor: 1 });
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', e => errors.push(String(e)));
    page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
    if (process.env.LODSCALE) {
      // Session-level lossy knob: screen-space LOD scale (< 1 refines less), patched into the served profile.
      await page.route('**/src/performanceProfile.ts*', async route => {
        const response = await route.fetch(), body = await response.text();
        if (!body.includes('screenSpaceScale: 1,')) throw new Error('LODSCALE patch target missing');
        await route.fulfill({ response, body: body.replace('screenSpaceScale: 1,', `screenSpaceScale: ${+process.env.LODSCALE},`) });
      });
    }
    await page.route('**/src/main.ts*', async route => {
      const response = await route.fetch();
      await route.fulfill({ response, body: (await response.text()) + `
window.__bench = { THREE, get streamer() { return streamer; }, get shadowTiles() { return shadowTiles; }, get uniforms() { return uniforms; },
  get foliageMaterial() { return streamer.foliageMaterial; }, profile: performanceProfile };` });
    });
    const q = view === 'street' ? `cam=${STREET.pos.join(',')},${STREET.target.join(',')}` : `view=${view}`;
    const started = Date.now();
    await page.goto(`${process.env.URL || 'http://127.0.0.1:5177/'}?${q}&hour=${process.env.HOUR || 13}&date=11-02&continuous=1&bench=harness${query ? '&' + query : ''}`);
    await page.waitForFunction(() => window.__ready, null, { timeout: 120000 });
    if (view === 'street') {
      // Put the eye a few metres above the actual ground once queries exist.
      await page.waitForFunction(() => window.__city?.complete, null, { timeout: 300000 });
      await page.evaluate(({ pos, target, eye, look }) => {
        const { camera, controls, nav } = window.__three, w = window.__bench.streamer.world;
        camera.position.set(pos[0], w.groundAt(pos[0], pos[2]) + eye, pos[2]);
        controls.target.set(target[0], w.groundAt(pos[0], pos[2]) + look, target[2]);
        controls.update();
      }, STREET);
    }
    await page.waitForFunction(() => window.__city?.complete, null, { timeout: 300000 });
    await page.waitForTimeout(3000);
    await page.waitForFunction(() => window.__city?.complete, null, { timeout: 300000 });
    let churn = null;
    if (process.env.CHURN) {
      // Unfrozen robustness pass: fly through views (streaming, eviction, pool reuse, proxy churn),
      // lose and restore the WebGL context, then return. Image diffs below run on the churned state.
      const meta = JSON.parse(fs.readFileSync('public/data/meta.json', 'utf8'));
      churn = { flights: [], errorsBefore: errors.length };
      const home = await page.evaluate(() => { const { camera, controls } = window.__three; return { pos: camera.position.toArray(), target: controls.target.toArray() }; });
      for (const name of process.env.CHURN.split(',')) {
        const v = name === 'home' ? home : meta.views[name];
        const t = Date.now();
        await page.evaluate(v => window.__three.flyTo({ pos: v.pos, target: v.target, ms: 900 }), v);
        await page.waitForTimeout(1500);
        await page.waitForFunction(() => window.__city?.complete, null, { timeout: 300000 });
        churn.flights.push({ name, ms: Date.now() - t, stats: await page.evaluate(() => ({ ...window.__bench.streamer.stats })) });
      }
      await page.evaluate(() => {
        const ext = window.__three.renderer.getContext().getExtension('WEBGL_lose_context');
        ext.loseContext(); setTimeout(() => ext.restoreContext(), 500);
      });
      await page.waitForTimeout(2500);
      await page.evaluate(v => window.__three.flyTo({ pos: v.pos, target: v.target, ms: 600 }), home);
      await page.waitForTimeout(1500);
      await page.waitForFunction(() => window.__city?.complete, null, { timeout: 300000 });
      await page.waitForTimeout(2000);
      churn.accounting = await page.evaluate(() => {
        const m = window.__three.meshlets, S = window.__bench.streamer;
        if (!m) return null;
        let quads = 0, tiles = 0;
        for (const n of S.nodes.values()) if (n.mesh?.geometry.userData.meshlet) { quads += n.mesh.geometry.userData.quads; tiles++; }
        return { tiles, residentQuads: quads, poolUsed: m.pool.used, poolCapacity: m.pool.capacity, consistent: quads === m.pool.used };
      });
      churn.errors = errors.slice(churn.errorsBefore);
      console.log(view, 'churn', JSON.stringify({ flights: churn.flights.map(f => `${f.name}:${f.ms}ms`), accounting: churn.accounting, errors: churn.errors.length }));
    }
    const env = await page.evaluate(PAGE);
    await page.evaluate(([r, s]) => { window.__rb.repeat = r; window.__rb.sync = s; }, [+(process.env.REPEAT || 1), process.env.SYNC === '1']);
    const run = { view, loadMs: Date.now() - started, env, errors, churn, measurements: [], oracles: null };
    report.runs.push(run); save();
    console.log(view, JSON.stringify(env));
    if (oracles) {
      run.oracles = { culling: await page.evaluate(() => window.__rb.cullingOracle()) };
      for (const cell of [32, 128]) run.oracles[`occlusion${cell}`] = await page.evaluate(c => window.__rb.occlusionOracle(c), cell);
      if (!query.includes('renderer=v1')) run.oracles.clusterOcclusion = await page.evaluate(() => window.__rb.clusterOcclusion());
      console.log(view, 'oracles', JSON.stringify(run.oracles));
      save();
    }
    for (let round = 0; round < rounds; round++) {
      for (const forced of shadowModes) {
        for (const variant of round % 2 ? [...variants].reverse() : variants) {
          await page.evaluate(([v, f]) => window.__rb.configure(v, f === 'forced'), [variant, forced]);
          await page.waitForTimeout(800);
          if (process.env.IMAGES && round === 0 && forced === shadowModes[0]) {
            const image = await page.evaluate(v => window.__rb.capture(v), variant);
            if (process.env.SHOTS) { fs.mkdirSync(process.env.SHOTS, { recursive: true }); await page.screenshot({ path: path.join(process.env.SHOTS, `${view}-${variant}.png`) }); }
            (run.images ??= []).push(image);
            console.log(view, 'image', JSON.stringify(image));
          }
          await page.evaluate(() => window.__rb.start());
          await page.waitForTimeout(sampleMs);
          const stats = await page.evaluate(() => window.__rb.stop());
          run.measurements.push({ variant, shadows: forced, round, stats });
          save();
          const g = k => stats[k]?.mean?.toFixed(2) ?? '-';
          console.log(view, round, forced.padEnd(6), variant.padEnd(12), 'scene', g('pass0GpuMs'), 'ao', g('pass1GpuMs'),
            'bloom', g('pass2GpuMs'), 'dof', g('pass3GpuMs'), 'final', g('pass4GpuMs'), 'frame', g('frameMs'), 'calls', g('calls'), 'tris', stats.triangles?.mean?.toFixed(0));
        }
      }
    }
    await page.evaluate(() => window.__rb.configure('base', false));
    run.errors = errors;
    save();
    await context.close();
  }
} finally { save(); await browser.close(); }
