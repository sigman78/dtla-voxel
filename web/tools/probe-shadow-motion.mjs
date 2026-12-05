// Dev probe: how often the cached shadow map re-renders during camera motion (orbit, zoom, pan, fly-to),
// i.e. whether motion frames look like the "cached" or the "forced" benchmark column.
//   node tools/probe-shadow-motion.mjs [view] [out.json]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';

const view = process.argv[2] || 'civic';
const pw = path.join(os.homedir(), 'AppData/Local/ms-playwright');
const executablePath = fs.readdirSync(pw).filter(n => /^chromium-\d+$/.test(n)).sort((a, b) => +b.split('-')[1] - +a.split('-')[1])
  .map(n => path.join(pw, n, 'chrome-win64/chrome.exe')).find(p => fs.existsSync(p));
const browser = await chromium.launch({ executablePath, headless: true, args: ['--enable-gpu', '--ignore-gpu-blocklist'] });
const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
page.on('pageerror', e => console.log('pageerror', String(e)));
await page.goto(`http://127.0.0.1:5177/?view=${view}&renderer=v2&vis=1&ui=0&continuous=1&hour=13&date=11-02&bench=probe`);
await page.waitForFunction(() => window.__city?.complete, null, { timeout: 300000 });
await page.waitForTimeout(3000);
const result = await page.evaluate(async () => {
  const { renderer, camera, controls, flyTo } = window.__three, sm = renderer.shadowMap;
  let frames = 0, shadows = 0;
  const render = sm.render;
  sm.render = function (...a) { if (sm.needsUpdate) shadows++; return render.apply(this, a); };
  const raf = () => new Promise(r => requestAnimationFrame(r));
  const count = async (name, step, n = 90) => {
    frames = shadows = 0;
    for (let i = 0; i < n; i++) { step(i, n); controls.update(); await raf(); frames++; }
    for (let i = 0; i < 10; i++) await raf();
    return { name, frames, shadowRenders: shadows, share: +(shadows / frames).toFixed(2) };
  };
  const t = controls.target.clone(), off = camera.position.clone().sub(t);
  const out = [];
  out.push(await count('static', () => {}));
  out.push(await count('orbit 90 deg', (i, n) => { camera.position.copy(t).add(off.clone().applyAxisAngle({ x: 0, y: 1, z: 0, isVector3: true }, (Math.PI / 2) * (i + 1) / n)); }));
  camera.position.copy(t).add(off); controls.update();
  out.push(await count('zoom in 2x', (i, n) => { camera.position.copy(t).add(off.clone().multiplyScalar(1 - 0.5 * (i + 1) / n)); }));
  out.push(await count('zoom out to 1x', (i, n) => { camera.position.copy(t).add(off.clone().multiplyScalar(0.5 + 0.5 * (i + 1) / n)); }));
  const pan = off.clone().setY(0).normalize().multiplyScalar(-600);
  out.push(await count('pan 600 m', (i, n) => { const d = pan.clone().multiplyScalar((i + 1) / n); controls.target.copy(t).add(d); camera.position.copy(t).add(d).add(off); }));
  controls.target.copy(t); camera.position.copy(t).add(off); controls.update();
  for (let i = 0; i < 30; i++) await raf();
  frames = shadows = 0;
  flyTo({ pos: [t.x + 900, camera.position.y, t.z + 700], target: [t.x + 900, t.y, t.z + 200], ms: 2000 });
  for (let i = 0; i < 75; i++) { await raf(); frames++; }
  out.push({ name: 'flyTo 1 km', frames, shadowRenders: shadows, share: +(shadows / frames).toFixed(2) });
  return out;
});
for (const r of result) console.log(view, JSON.stringify(r));
if (process.argv[3]) fs.writeFileSync(process.argv[3], JSON.stringify({ view, result }, null, 1));
await browser.close();
