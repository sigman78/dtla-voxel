// Dev probe: renderer v3's ray-walk statistics (?v3rtstats=1) and lighting time per view and hour.
//   node tools/probe-rt.mjs [views] [hours] [extra query]   (URL=http://localhost:5177/)
// Prints, per sun ray: cell skips, block skips, column steps, share of rays that run out of steps,
// share lit; per AO ray: steps; and the median lighting-pass time with sun only / AO only / both.
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { chromium } from 'playwright-core';
import { STREET } from '../src/bench/benchPage.js';
const pw = path.join(os.homedir(), 'AppData/Local/ms-playwright');
const exe = fs.readdirSync(pw).filter(n => /^chromium-\d+$/.test(n)).sort((a, b) => +b.split('-')[1] - +a.split('-')[1]).map(n => path.join(pw, n, 'chrome-win64/chrome.exe')).find(p => fs.existsSync(p));
const b = await chromium.launch({ executablePath: exe, headless: true, args: ['--enable-gpu', '--ignore-gpu-blocklist', '--disable-dawn-features=timestamp_quantization'] });
const views = (process.argv[2] || 'civic,street').split(','), hours = (process.argv[3] || '13,16').split(','), extra = process.argv[4] || '';
const out = {};
for (const view of views) for (const hour of hours) {
  const row = {};
  for (const [name, q] of [['both', 'v3rtstats=1'], ['sun', 'v3ao=0'], ['ao', 'v3shadows=0']]) {
    const p = await b.newPage({ viewport: { width: 1600, height: 1000 } });
    p.on('pageerror', e => console.log('pageerror', String(e)));
    const vq = view === 'street' ? `cam=${STREET.pos.join(',')},${STREET.target.join(',')}` : `view=${view}`;
    await p.goto(`${process.env.URL || 'http://localhost:5177/'}?${vq}&renderer=v3&continuous=1&hour=${hour}&date=11-02&bench=probe&${q}${extra ? '&' + extra : ''}`);
    await p.waitForFunction(() => window.__city?.complete, null, { timeout: 300000 });
    if (view === 'street') await p.evaluate(({ pos, target, eye, look }) => {
      const { camera, controls } = window.__three, w = window.__bench.streamer.world, g = w.groundAt(pos[0], pos[2]);
      camera.position.set(pos[0], g + eye, pos[2]); controls.target.set(target[0], g + look, target[2]); controls.update();
    }, STREET);
    await p.waitForTimeout(3000);
    await p.evaluate(() => { const S = window.__bench.streamer; S.update = () => {}; S.flush = () => {}; });
    await p.waitForTimeout(1500);
    const samples = [];
    for (let i = 0; i < 30; i++) { samples.push(await p.evaluate(() => { const s = window.__three.v3.stats; return { ms: s.lightingMs, c: s.rtCounters }; })); await p.waitForTimeout(60); }
    const ms = samples.map(s => s.ms).filter(x => x > 0).sort((x, y) => x - y);
    row[name] = +ms[ms.length >> 1].toFixed(2);
    if (name === 'both') {
      const c = samples[samples.length - 1].c, r = Math.max(c[0], 1);
      row.sunRays = c[0]; row.cellSkips = +(c[1] / r).toFixed(1); row.blockSkips = +(c[2] / r).toFixed(1); row.colSteps = +(c[3] / r).toFixed(1);
      row.outOfSteps = +(c[4] / r).toFixed(3); row.lit = +(c[5] / r).toFixed(3); row.aoSteps = +(c[6] / Math.max(c[7], 1)).toFixed(1);
      row.over32 = +(c[8] / r).toFixed(3); row.over64 = +(c[9] / r).toFixed(3); row.over128 = +(c[10] / r).toFixed(3);
      row.colAbove = +(c[11] / Math.max(c[3], 1)).toFixed(2); // share of column steps passing above the column
    }
    await p.close();
  }
  out[`${view}@${hour}`] = row;
  console.log(view, hour, JSON.stringify(row));
}
if (process.env.OUT) fs.writeFileSync(process.env.OUT, JSON.stringify(out, null, 1));
await b.close();
