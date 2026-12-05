// Fidelity of screenshots across bench sessions: node tools/compare-shots.mjs <refDir> <testDir> [out.json]
// Pairs files by name (view-variant.png). Reports mean absolute RGB error, share of channels off by more
// than 8, PSNR and mean 8x8 luma SSIM. Decoding uses headless Chromium (no image dependencies).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';

const [refDir, testDir, out] = process.argv.slice(2);
if (!refDir || !testDir) { console.error('usage: compare-shots.mjs <refDir> <testDir> [out.json]'); process.exit(2); }
const pw = path.join(os.homedir(), 'AppData/Local/ms-playwright');
const executablePath = process.env.CHROME || fs.readdirSync(pw).filter(n => /^chromium-\d+$/.test(n))
  .sort((a, b) => +b.split('-')[1] - +a.split('-')[1]).map(n => path.join(pw, n, 'chrome-win64/chrome.exe')).find(p => fs.existsSync(p));
const browser = await chromium.launch({ executablePath, headless: true });
const page = await browser.newPage();
const results = [];
const names = fs.readdirSync(testDir).filter(n => n.endsWith('.png') && fs.existsSync(path.join(refDir, n)));
for (const name of names) {
  const a = fs.readFileSync(path.join(testDir, name)).toString('base64'), b = fs.readFileSync(path.join(refDir, name)).toString('base64');
  const r = await page.evaluate(async ([a, b]) => {
    const load = async (s) => { const img = new Image(); img.src = 'data:image/png;base64,' + s; await img.decode(); return img; };
    const [ia, ib] = await Promise.all([load(a), load(b)]);
    const W = ia.width, H = ia.height, cv = Object.assign(document.createElement('canvas'), { width: W, height: H }), ctx = cv.getContext('2d');
    ctx.drawImage(ia, 0, 0); const px = ctx.getImageData(0, 0, W, H).data;
    ctx.clearRect(0, 0, W, H); ctx.drawImage(ib, 0, 0); const ref = ctx.getImageData(0, 0, W, H).data;
    let sum = 0, sq = 0, over = 0, n = 0;
    for (let i = 0; i < px.length; i += 4) for (let k = 0; k < 3; k++, n++) { const d = Math.abs(px[i + k] - ref[i + k]); sum += d; sq += d * d; if (d > 8) over++; }
    const luma = (q, i) => 0.299 * q[i] + 0.587 * q[i + 1] + 0.114 * q[i + 2], C1 = 6.5025, C2 = 58.5225;
    let ssim = 0, windows = 0;
    for (let y = 0; y + 8 <= H; y += 8) for (let x = 0; x + 8 <= W; x += 8) {
      let ma = 0, mb = 0, va = 0, vb = 0, cov = 0;
      for (let j = 0; j < 8; j++) for (let i = 0; i < 8; i++) { const o = ((y + j) * W + x + i) * 4, p = luma(px, o), q = luma(ref, o); ma += p; mb += q; va += p * p; vb += q * q; cov += p * q; }
      ma /= 64; mb /= 64; va = va / 64 - ma * ma; vb = vb / 64 - mb * mb; cov = cov / 64 - ma * mb;
      ssim += ((2 * ma * mb + C1) * (2 * cov + C2)) / ((ma * ma + mb * mb + C1) * (va + vb + C2)); windows++;
    }
    const mse = sq / n;
    return { meanAbs: sum / n, over8: over / n, psnr: mse ? 10 * Math.log10(65025 / mse) : null, ssim: ssim / windows };
  }, [a, b]);
  results.push({ name, ...r });
  console.log(`${name.padEnd(28)} mean ${r.meanAbs.toFixed(3)}  >8 ${(r.over8 * 100).toFixed(2)}%  psnr ${r.psnr == null ? 'inf' : r.psnr.toFixed(1)}  ssim ${r.ssim.toFixed(4)}`);
}
await browser.close();
if (out) fs.writeFileSync(out, JSON.stringify({ refDir, testDir, results }, null, 2));
