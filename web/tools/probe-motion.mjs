// Dev probe: renderer v3's accumulated lighting under camera motion, per configuration.
//   node tools/probe-motion.mjs out-dir [hour] [views]   (URL=http://localhost:5177/)
// For each view and configuration: converge, capture the still image; jump 20 degrees (orbit about
// the target) and capture frames 1, 8 and 32 after it; converge again, orbit 0.5 degrees per frame
// for 30 rendered frames and capture the last. Each capture is compared (PSNR, 3D view only) with a
// converged 62-sample reference at the same pose (configuration "ref", interleaving off).
// All configurations run in one page load per view (they are runtime settings), so streaming
// differences between page loads do not enter the comparison.
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { chromium } from 'playwright-core';
import { STREET } from '../src/bench/benchPage.js';
const pw = path.join(os.homedir(), 'AppData/Local/ms-playwright');
const exe = fs.readdirSync(pw).filter(n => /^chromium-\d+$/.test(n)).sort((a, b) => +b.split('-')[1] - +a.split('-')[1]).map(n => path.join(pw, n, 'chrome-win64/chrome.exe')).find(p => fs.existsSync(p));
const b = await chromium.launch({ executablePath: exe, headless: true, args: ['--enable-gpu', '--ignore-gpu-blocklist'] });
const [out, hour = '13', viewArg = 'civic,street'] = process.argv.slice(2);
fs.mkdirSync(out, { recursive: true });
const DEFAULTS = { history: 32, sunInterleave: true, moveCap: 4, accumulate: true };
const CONFIGS = [
  ['ref', { history: 62, sunInterleave: false }],
  ['default', {}],
  ['every-frame-sun', { sunInterleave: false }],
  ['no-motion-cap', { moveCap: 32 }],
  ['no-accumulation', { accumulate: false }],
  ['default-again', {}], // the same page's noise floor
];
const shots = {};
async function psnr(page, a, b) {
  return page.evaluate(async ([a, b]) => {
    const load = async (b64) => { const img = await createImageBitmap(await (await fetch('data:image/png;base64,' + b64)).blob());
      const c = new OffscreenCanvas(img.width, img.height), g = c.getContext('2d'); g.drawImage(img, 0, 0); return g.getImageData(0, 200, img.width, img.height - 300).data; };
    const [x, y] = await Promise.all([load(a), load(b)]); let s = 0, n = 0;
    for (let i = 0; i < x.length; i += 4) for (let k = 0; k < 3; k++) { const d = x[i + k] - y[i + k]; s += d * d; n++; }
    return +(10 * Math.log10(255 * 255 / Math.max(s / n, 1e-9))).toFixed(1);
  }, [a.toString('base64'), b.toString('base64')]);
}
const report = {};
for (const view of viewArg.split(',')) {
  report[view] = {};
  const p = await b.newPage({ viewport: { width: 1600, height: 1000 } });
  p.on('pageerror', e => console.log('pageerror', String(e)));
  {
    const vq = view === 'street' ? `cam=${STREET.pos.join(',')},${STREET.target.join(',')}` : `view=${view}`;
    await p.goto(`${process.env.URL || 'http://localhost:5177/'}?${vq}&renderer=v3&continuous=1&hour=${hour}&date=11-02&bench=probe&v3dof=tilt`);
    await p.waitForFunction(() => window.__city?.complete, null, { timeout: 300000 });
    if (view === 'street') await p.evaluate(({ pos, target, eye, look }) => {
      const { camera, controls } = window.__three, w = window.__bench.streamer.world, g = w.groundAt(pos[0], pos[2]);
      camera.position.set(pos[0], g + eye, pos[2]); controls.target.set(target[0], g + look, target[2]); controls.update();
    }, STREET);
    await p.waitForTimeout(3000);
    await p.waitForFunction(() => window.__city?.complete, null, { timeout: 300000 });
    await p.waitForTimeout(3000); // let late tile meshes land before freezing
    await p.evaluate(() => {
      const T = window.__three, S = window.__bench.streamer, v3 = T.v3;
      S.update = () => {}; S.flush = () => {};
      const render = v3.render.bind(v3); window.__gate = { n: 0, limit: Infinity };
      v3.render = (...a) => { const g = window.__gate; if (g.n < g.limit) { g.n++; render(...a); } };
      const { camera, controls } = T, t = controls.target.clone(), p0 = camera.position.clone().sub(t);
      window.__orbit = (deg) => { const y = deg * Math.PI / 180, c = Math.cos(y), s = Math.sin(y);
        camera.position.set(t.x + p0.x * c - p0.z * s, t.y + p0.y, t.z + p0.x * s + p0.z * c); controls.update(); };
    });
  }
  for (const [name, cfg] of CONFIGS) {
    await p.evaluate((c) => { const v3 = window.__three.v3; v3.history = c.history; v3.moveCap = c.moveCap;
      v3.options.sunInterleave = c.sunInterleave; v3.options.accumulate = c.accumulate; }, { ...DEFAULTS, ...cfg });
    const settle = async (deg) => { await p.evaluate((d) => { window.__gate.limit = Infinity; window.__orbit(d); }, deg); await p.waitForTimeout(3000); };
    const cap = {};
    await settle(0); cap.still = await p.screenshot();
    if (name === 'ref') {
      await settle(20); cap.ref20 = await p.screenshot();
      await settle(15); cap.ref15 = await p.screenshot();
      shots[view] = { still: cap.still, ref20: cap.ref20, ref15: cap.ref15 };
      continue;
    }
    for (const k of [1, 8, 32]) {
      await settle(0);
      await p.evaluate((k) => { const g = window.__gate; g.n = 0; g.limit = k; window.__orbit(20); }, k);
      await p.waitForTimeout(900);
      cap['jump' + k] = await p.screenshot();
    }
    await settle(0);
    for (let i = 1; i <= 30; i++) {
      await p.evaluate((i) => { const g = window.__gate; g.limit = g.n + 1; window.__orbit(i * 0.5); }, i);
      await p.waitForFunction(() => window.__gate.n >= window.__gate.limit, null, { timeout: 10000 });
    }
    await p.waitForTimeout(400);
    cap.moving = await p.screenshot();
    const R = shots[view], row = {};
    row.still = await psnr(p, cap.still, R.still);
    for (const k of [1, 8, 32]) row['jump' + k] = await psnr(p, cap['jump' + k], R.ref20);
    row.moving = await psnr(p, cap.moving, R.ref15);
    fs.writeFileSync(path.join(out, `${view}-${name}-moving.png`), cap.moving);
    report[view][name] = row;
    console.log(view, hour, name.padEnd(16), JSON.stringify(row));
  }
  await p.close();
}
fs.writeFileSync(path.join(out, 'report.json'), JSON.stringify({ hour, report }, null, 1));
await b.close();
