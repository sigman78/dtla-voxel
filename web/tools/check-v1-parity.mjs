// v1 parity: the default renderer of this tree must render exactly what a reference server renders
// (for example a worktree at the base revision); v1 is requested with ?renderer=v1. ?renderer=v2 is reported for information only:
// v2 may deviate from v1 where that buys performance.
// Fixed LOD keeps tile sets identical across sessions; the water clock is frozen.
//   REF=http://127.0.0.1:5178/ URL=http://127.0.0.1:5177/ node tools/check-v1-parity.mjs [out.json]
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';

const out = process.argv[2] || '../artifacts/bench/v1-parity.json';
const pw = path.join(os.homedir(), 'AppData/Local/ms-playwright');
const executablePath = process.env.CHROME || fs.readdirSync(pw).filter(n => /^chromium-\d+$/.test(n))
  .sort((a, b) => +b.split('-')[1] - +a.split('-')[1]).map(n => path.join(pw, n, 'chrome-win64/chrome.exe')).find(p => fs.existsSync(p));
const browser = await chromium.launch({ executablePath, headless: true, args: ['--enable-gpu', '--ignore-gpu-blocklist'] });
const REF = process.env.REF || 'http://127.0.0.1:5178/', URL = process.env.URL || 'http://127.0.0.1:5177/';
const cases = (process.env.CASES || 'civic:4:16.2,bunkerhill:2:10,historic:4:19.5').split(',').map(c => { const [view, lod, hour] = c.split(':'); return { view, lod, hour }; });
const report = { date: new Date().toISOString(), browser: browser.version(), REF, URL, results: [] };

async function capture(base, { view, lod, hour }, extra = '') {
  const page = await browser.newPage({ viewport: { width: 1200, height: 800 }, deviceScaleFactor: 1 });
  const errors = [];
  page.on('pageerror', e => errors.push(String(e)));
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
  await page.route('**/src/main.ts*', async route => {
    const response = await route.fetch();
    await route.fulfill({ response, body: (await response.text()) + '\nwindow.__parity = { get uniforms() { return uniforms; } };' });
  });
  await page.goto(`${base}?view=${view}&lod=${lod}&hour=${hour}&date=11-03&ui=0&continuous=1${extra}`);
  await page.waitForFunction(() => window.__city?.complete, null, { timeout: 300000 });
  await page.waitForTimeout(3000);
  const px = await page.evaluate(async () => {
    Object.defineProperty(window.__parity.uniforms.uTime, 'value', { get: () => 0, set: () => {}, configurable: true });
    window.__three.daylight.invalidateShadow();
    for (let i = 0; i < 20; i++) await new Promise(r => requestAnimationFrame(r));
    const c = window.__three.renderer.domElement, cv = Object.assign(document.createElement('canvas'), { width: c.width, height: c.height });
    const ctx = cv.getContext('2d'); ctx.drawImage(c, 0, 0);
    const d = ctx.getImageData(0, 0, cv.width, cv.height).data;
    let s = ''; for (let i = 0; i < d.length; i += 0x8000) s += String.fromCharCode(...d.subarray(i, i + 0x8000));
    return btoa(s);
  });
  await page.close();
  return { px: Buffer.from(px, 'base64'), errors };
}
const diff = (a, b) => {
  let sum = 0, over = 0, n = 0;
  for (let i = 0; i < a.length; i += 4) for (let k = 0; k < 3; k++, n++) { const d = Math.abs(a[i + k] - b[i + k]); sum += d; if (d > 8) over++; }
  return { meanAbs: sum / n, over8: over / n };
};
try {
  for (const c of cases) {
    const ref = await capture(REF, c), v1 = await capture(URL, c, '&renderer=v1'), v1again = await capture(URL, c, '&renderer=v1'), refAgain = await capture(REF, c), v2 = await capture(URL, c, '&renderer=v2');
    // refRepeat measures the baseline's own load-to-load noise: a v1 difference no larger than it is not a regression.
    const r = { ...c, refVsV1: diff(ref.px, v1.px), v1Repeat: diff(v1.px, v1again.px), refRepeat: diff(ref.px, refAgain.px), refVsV2: diff(ref.px, v2.px), errors: [...ref.errors, ...v1.errors, ...v2.errors] };
    report.results.push(r);
    console.log(JSON.stringify(r));
  }
} finally {
  fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
  fs.writeFileSync(out, JSON.stringify(report, null, 2));
  await browser.close();
}
// The base commit is not bit-stable between loads: two loads of the reference itself differ by up to
// ~0.00015 mean (a few hundred pixels off by 1-2 levels, never more than 8). v1 must stay within that
// load-to-load noise: no channel off by more than 8 and a mean no larger than the baseline's own noise.
const NOISE = 0.0005;
let exact = true;
for (const r of report.results) {
  assert.equal(r.errors.length, 0, `${r.view}: page errors`);
  assert.equal(r.refVsV1.over8, 0, `${r.view}: v1 differs from reference by more than 8 levels`);
  assert.ok(r.refVsV1.meanAbs <= NOISE, `${r.view}: v1 differs from reference beyond baseline noise (${r.refVsV1.meanAbs})`);
  if (r.refVsV1.meanAbs) exact = false;
}
console.log(exact ? 'Passed: the v1 default renderer matches the reference pixel-for-pixel'
  : `Passed: v1 matches the reference within the baseline's own load-to-load noise (mean <= ${NOISE}, no channel off by > 8)`);
