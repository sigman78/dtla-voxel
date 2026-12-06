// Dev probe: renderer v3's temporal accumulation of the ray-traced light after a camera jump.
//   node tools/probe-accum.mjs [views] [out-dir]   (URL=http://localhost:5177/, V3QUERY=extra query, DGPU=1 / LUID=)
// Per view: converge at the start camera, orbit 20 degrees around the target, and capture the k-th
// frame after the jump (only k frames are allowed to render) for k = 1, 2, 4, 8, 16, 32; then the
// converged image at the new camera. Reports PSNR of each against the converged one, for
// accumulation on and off: stale history (ghosting) would make frame 1 worse than without
// accumulation; convergence shows as rising PSNR.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { STREET } from '../src/bench/benchPage.js';

const views = (process.argv[2] || 'civic,street').split(',');
const outDir = process.argv[3] || 'probe-accum';
const pw = path.join(os.homedir(), 'AppData/Local/ms-playwright');
const executablePath = fs.readdirSync(pw).filter(n => /^chromium-\d+$/.test(n)).sort((a, b) => +b.split('-')[1] - +a.split('-')[1])
  .map(n => path.join(pw, n, 'chrome-win64/chrome.exe')).find(p => fs.existsSync(p));
function discreteLuid() {
  const ps = "Get-ChildItem 'HKLM:/SOFTWARE/Microsoft/DirectX' | ForEach-Object { $p = Get-ItemProperty $_.PSPath; " +
    "if ($p.Description -match 'NVIDIA|AMD|Radeon') { $l = [uint64]$p.AdapterLuid; '{0},{1}' -f ($l -shr 32), ($l -band 0xffffffff) } } | Select-Object -First 1";
  return execFileSync('powershell', ['-NoProfile', '-Command', ps], { encoding: 'utf8' }).trim();
}
const luid = process.env.LUID || (process.env.DGPU ? discreteLuid() : '');
const browser = await chromium.launch({ executablePath, headless: true, args: ['--enable-gpu', '--ignore-gpu-blocklist', ...(luid ? [`--use-adapter-luid=${luid}`] : [])] });
const FRAMES = [1, 2, 4, 8, 16, 32];
fs.mkdirSync(outDir, { recursive: true });

// PSNR (dB) of two same-size PNG screenshots, decoded in the page, over the 3D view (UI rows excluded).
async function psnr(page, a, b) {
  return page.evaluate(async ([a, b]) => {
    const load = async (b64) => {
      const img = await createImageBitmap(await (await fetch('data:image/png;base64,' + b64)).blob());
      const c = new OffscreenCanvas(img.width, img.height), g = c.getContext('2d');
      g.drawImage(img, 0, 0);
      return g.getImageData(0, 200, img.width, img.height - 300).data;
    };
    const [x, y] = await Promise.all([load(a), load(b)]);
    let s = 0, n = 0;
    for (let i = 0; i < x.length; i += 4) for (let k = 0; k < 3; k++) { const d = x[i + k] - y[i + k]; s += d * d; n++; }
    return 10 * Math.log10(255 * 255 / Math.max(s / n, 1e-9));
  }, [a.toString('base64'), b.toString('base64')]);
}

const report = {};
try {
  for (const view of views) {
    for (const accum of [1, 0]) {
      const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
      page.on('pageerror', e => console.log('pageerror', String(e)));
      const q = view === 'street' ? `cam=${STREET.pos.join(',')},${STREET.target.join(',')}` : `view=${view}`;
      await page.goto(`${process.env.URL || 'http://localhost:5177/'}?${q}&renderer=v3&continuous=1&hour=${process.env.HOUR || 13}&date=11-02&bench=probe&v3accum=${accum}${process.env.V3QUERY ? '&' + process.env.V3QUERY : ''}`);
      await page.waitForFunction(() => window.__city?.complete, null, { timeout: 300000 });
      if (view === 'street') await page.evaluate(({ pos, target, eye, look }) => {
        const { camera, controls } = window.__three, w = window.__bench.streamer.world, g = w.groundAt(pos[0], pos[2]);
        camera.position.set(pos[0], g + eye, pos[2]); controls.target.set(target[0], g + look, target[2]); controls.update();
      }, STREET);
      await page.waitForTimeout(3000);
      await page.waitForFunction(() => window.__city?.complete, null, { timeout: 300000 });
      // Freeze streaming; gate v3 frames; remember both cameras.
      await page.evaluate(() => {
        const T = window.__three, S = window.__bench.streamer, v3 = T.v3;
        S.update = () => {}; S.flush = () => {};
        const render = v3.render.bind(v3);
        window.__gate = { n: 0, limit: Infinity };
        v3.render = (...a) => { const g = window.__gate; if (g.n < g.limit) { g.n++; render(...a); } };
        const { camera, controls } = T, t = controls.target, p = camera.position.clone().sub(t);
        const yaw = 20 * Math.PI / 180, c = Math.cos(yaw), s = Math.sin(yaw);
        window.__cams = { a: camera.position.clone(), b: t.clone().add({ x: p.x * c - p.z * s, y: p.y, z: p.x * s + p.z * c }) };
        window.__go = (k) => { camera.position.copy(window.__cams[k]); controls.update(); };
      });
      const settle = async () => { await page.evaluate(() => { window.__gate.n = 0; window.__gate.limit = Infinity; }); await page.waitForTimeout(2500); };
      // Reference: converged at the jump target.
      await page.evaluate(() => window.__go('b'));
      await settle();
      const ref = await page.screenshot();
      fs.writeFileSync(path.join(outDir, `${view}-accum${accum}-ref.png`), ref);
      const rows = {};
      for (const k of FRAMES) {
        await page.evaluate(() => window.__go('a'));
        await settle();
        await page.evaluate((k) => { window.__gate.n = 0; window.__gate.limit = k; window.__go('b'); }, k);
        await page.waitForTimeout(800);
        const shot = await page.screenshot();
        if (k === 1 || k === 8) fs.writeFileSync(path.join(outDir, `${view}-accum${accum}-f${k}.png`), shot);
        rows[k] = +(await psnr(page, shot, ref)).toFixed(1);
      }
      (report[view] ??= {})[accum ? 'on' : 'off'] = rows;
      console.log(view, accum ? 'accumulation on ' : 'accumulation off', FRAMES.map(k => `f${k} ${rows[k]}`).join('  '));
      await page.close();
    }
  }
} finally {
  fs.writeFileSync(path.join(outDir, 'report.json'), JSON.stringify(report, null, 2));
  await browser.close();
}
