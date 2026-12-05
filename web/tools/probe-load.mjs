// Dev probe: tile streaming speed per renderer. Fresh browser context per run (cold HTTP cache).
// Measures time until the city reports complete after page load and after a 1 km fly-to, plus
// main-thread long tasks, quad-pool growth (v2) and memory pressure.
//   node tools/probe-load.mjs [queries;...] [out.json]     (env: URL, VIEW, RUNS, FLYTO=<view>)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';

const URL = process.env.URL || 'http://127.0.0.1:5177/', VIEW = process.env.VIEW || 'default', RUNS = +(process.env.RUNS || 2);
const queries = (process.argv[2] || 'renderer=v1;renderer=v2;renderer=v2&vis=1').split(';');
const pw = path.join(os.homedir(), 'AppData/Local/ms-playwright');
const executablePath = fs.readdirSync(pw).filter(n => /^chromium-\d+$/.test(n)).sort((a, b) => +b.split('-')[1] - +a.split('-')[1])
  .map(n => path.join(pw, n, 'chrome-win64/chrome.exe')).find(p => fs.existsSync(p));
const browser = await chromium.launch({ executablePath, headless: true, args: ['--enable-gpu', '--ignore-gpu-blocklist'] });
const results = [];
for (let run = 0; run < RUNS; run++) for (const q of run % 2 ? [...queries].reverse() : queries) {
  const context = await browser.newContext({ viewport: { width: 1600, height: 1000 } });
  await context.addInitScript(() => {
    window.__long = [];
    new PerformanceObserver(l => { for (const e of l.getEntries()) window.__long.push([Math.round(e.startTime), Math.round(e.duration)]); })
      .observe({ type: 'longtask', buffered: true });
  });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(String(e)));
  const t0 = Date.now();
  await page.goto(`${URL}?view=${VIEW}&${q}&ui=0&hour=13&date=11-02&bench=probe`);
  // Instrument pool growth as soon as the viewer exists.
  await page.waitForFunction(() => window.__three, null, { timeout: 120000 });
  await page.evaluate(() => {
    const pool = window.__three?.meshlets?.pool;
    window.__grow = [];
    if (pool) { const g = pool.grow.bind(pool); pool.grow = () => { const s = performance.now(); g(); window.__grow.push([Math.round(s), Math.round(performance.now() - s), pool.capacity]); }; }
  });
  await page.waitForFunction(() => window.__city?.complete, null, { timeout: 600000, polling: 100 });
  const loadMs = Date.now() - t0;
  const atLoad = await page.evaluate(() => {
    // Older builds (comparisons) expose no streamer.
    const s = window.__bench?.streamer, m = s?.memory;
    return { now: Math.round(performance.now()), tiles: s?.group.children.length, memMB: m && +(m.total / 1048576).toFixed(1), stats: s && { ...s.stats } };
  });
  // Fly 1 km and time until the new selection is complete again.
  const fly = await page.evaluate(async (dest) => {
    const { camera, controls, flyTo } = window.__three, t = controls.target.clone();
    const raf = () => new Promise(r => requestAnimationFrame(r));
    const views = dest ? (await (await fetch('data/meta.json')).json()).views : null;
    const start = performance.now();
    // FLYTO=<view>: fly to a saved view (large LOD change); otherwise pan 1 km at the same height.
    if (views?.[dest]) flyTo({ pos: views[dest].pos, target: views[dest].target, ms: 1500 });
    else flyTo({ pos: [t.x + 900, camera.position.y, t.z + 700], target: [t.x + 900, t.y, t.z + 200], ms: 1500 });
    for (let i = 0; i < 5; i++) await raf();
    let flightEnd = 0;
    while (performance.now() - start < 300000) {
      await raf();
      if (!flightEnd && performance.now() - start > 1500) flightEnd = performance.now();
      if (flightEnd && window.__city.complete) break;
    }
    return { completeAfterFlightMs: Math.round(performance.now() - flightEnd), totalMs: Math.round(performance.now() - start) };
  }, process.env.FLYTO || null);
  const tail = await page.evaluate(() => {
    const s = window.__bench?.streamer, m = s?.memory, long = window.__long;
    return { long, tiles: s?.group.children.length, memMB: m && +(m.total / 1048576).toFixed(1), grow: window.__grow,
      longTasks: long.length, longMs: long.reduce((a, e) => a + e[1], 0), worstLong: Math.max(0, ...long.map(e => e[1])) };
  });
  const r = { q, run, loadMs, atLoad, fly, ...tail, errors: errors.length };
  console.log(JSON.stringify({ q, run, loadMs, flyMs: fly.completeAfterFlightMs, tilesLoad: atLoad.tiles, memLoad: atLoad.memMB, grows: tail.grow.length,
    growMs: tail.grow.reduce((a, g) => a + g[1], 0), longTasks: tail.longTasks, longMs: tail.longMs, worstLong: tail.worstLong, errors: errors.length }));
  results.push(r);
  await context.close();
}
if (process.argv[3]) fs.writeFileSync(process.argv[3], JSON.stringify(results, null, 1));
await browser.close();
