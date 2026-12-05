// Drives the in-browser benchmark (/?bench=1) end to end in headless Chromium, the way a person would
// on another device: fill the setup panel, Start, wait for the results page, save the JSON.
//   node tools/test-bench-page.mjs [out.json]    (env: URL, GPU=igpu|dgpu, VIEWS, VARIANTS, SYNC=on|off|auto, NOTIMER=1, BROWSER=webkit)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium, webkit } from 'playwright-core';

const out = process.argv[2] || 'bench-page.json';
const pw = path.join(os.homedir(), 'AppData/Local/ms-playwright');
const executablePath = process.env.CHROME || fs.readdirSync(pw).filter(n => /^chromium-\d+$/.test(n)).sort((a, b) => +b.split('-')[1] - +a.split('-')[1])
  .map(n => path.join(pw, n, 'chrome-win64/chrome.exe')).find(p => fs.existsSync(p));
// BROWSER=webkit uses Playwright's WebKit (no timer queries, like Safari); WEBKIT overrides its binary.
const browser = process.env.BROWSER === 'webkit'
  ? await webkit.launch({ headless: true, executablePath: process.env.WEBKIT || fs.readdirSync(pw).filter(n => /^webkit-\d+$/.test(n)).sort().map(n => path.join(pw, n, 'Playwright.exe')).reverse().find(p => fs.existsSync(p)) })
  : await chromium.launch({ executablePath, headless: true,
    args: ['--enable-gpu', '--ignore-gpu-blocklist', ...(process.env.GPU === 'dgpu' ? ['--use-angle=vulkan'] : [])] });
try {
  const context = await browser.newContext({ viewport: { width: 1600, height: 1000 }, acceptDownloads: true });
  // NOTIMER=1 hides EXT_disjoint_timer_query_webgl2, as on Safari: exercises the sync-timing path.
  if (process.env.NOTIMER) await context.addInitScript(() => {
    const get = WebGL2RenderingContext.prototype.getExtension;
    WebGL2RenderingContext.prototype.getExtension = function (name) { return /disjoint_timer_query/i.test(name) ? null : get.call(this, name); };
  });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(String(e)));
  await page.goto(`${process.env.URL || 'http://127.0.0.1:5177/'}?bench=1`);
  await page.waitForSelector('#b-start', { timeout: 300000 });
  const fill = async (id, v) => { if (v != null) await page.fill(`#${id}`, v); };
  await fill('b-views', process.env.VIEWS || 'civic,street');
  await fill('b-variants', process.env.VARIANTS || 'v2,vis,visocc');
  await fill('b-rounds', process.env.ROUNDS || '1');
  await fill('b-sample', process.env.SAMPLE_MS || '2000');
  await fill('b-shadows', 'cached');
  await fill('b-sync', process.env.SYNC || 'on');
  await page.click('#b-start');
  await page.waitForSelector('#b-save', { timeout: 1800000 });
  const [download] = await Promise.all([page.waitForEvent('download'), page.click('#b-save')]);
  await download.saveAs(out);
  const table = await page.evaluate(() => [...document.querySelectorAll('table tr')].map(r => r.innerText.replace(/\t/g, ' | ')).join('\n'));
  console.log(table);
  console.log('saved', out, 'page errors:', errors.length, errors.slice(0, 3));
} finally { await browser.close(); }
