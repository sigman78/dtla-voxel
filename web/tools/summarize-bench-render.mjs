// Summarize bench-render.mjs reports: node tools/summarize-bench-render.mjs a.json [b.json ...]
// Prints per view / shadow mode / variant means across rounds (GPU ms per pass, totals, counts).
import fs from 'node:fs';

const KEYS = [['scene', 'pass0GpuMs'], ['ao', 'pass1GpuMs'], ['bloom', 'pass2GpuMs'], ['dof', 'pass3GpuMs'], ['final', 'pass4GpuMs']];
for (const file of process.argv.slice(2)) {
  const r = JSON.parse(fs.readFileSync(file, 'utf8'));
  console.log(`\n# ${file}  ${r.runs[0]?.env?.gpu ?? ''}  ${r.viewport.width}x${r.viewport.height}  query=${r.query || '-'}`);
  for (const run of r.runs) {
    if (run.skipped) { console.log(`
## ${run.view}  skipped: ${run.skipped}`); continue; }
    const groups = new Map();
    // In-page runs without timer queries (src/bench/benchMode.ts) carry synced pass times instead.
    const sync = !run.measurements.some(m => m.stats.pass0GpuMs) && run.measurements.some(m => m.stats.pass0SyncMs);
    const keys = KEYS.map(([n, k]) => [n, sync ? k.replace('GpuMs', 'SyncMs') : k]), K0 = keys[0][1], FRAME = sync ? 'syncFrameMs' : 'frameMs';
    if (sync) console.log('(sync timing: CPU submit + GPU up to a forced readback per pass)');
    for (const m of run.measurements) {
      const k = `${m.shadows}|${m.variant}`;
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(m.stats);
    }
    const mean = (list, k) => { const v = list.map(s => s[k]?.mean).filter(x => x !== undefined); return v.length ? v.reduce((a, b) => a + b, 0) / v.length : NaN; };
    const spread = (list, k) => { const v = list.map(s => s[k]?.mean).filter(x => x !== undefined); return v.length > 1 ? Math.max(...v) - Math.min(...v) : 0; };
    console.log(`\n## ${run.view}  (tiles ${run.env.tiles}, proxies ${run.env.proxies})`);
    if (run.images) console.log('images', run.images.map(i => i.reference ? `${i.name}=ref` : `${i.name}: mean ${i.meanAbs.toFixed(3)} >8 ${(i.over8 * 100).toFixed(3)}%${i.ssim != null ? ` psnr ${Number.isFinite(i.psnr) ? i.psnr.toFixed(1) : 'inf'} ssim ${i.ssim.toFixed(4)}` : ''}`).join('; '));
    console.log('shadows variant        scene(+-)      ao   bloom  dof  final  gpuSum  frame  calls   Mtris  extra');
    const base = new Map();
    for (const [k, list] of groups) {
      const [shadows, variant] = k.split('|');
      const scene = mean(list, K0), sum = keys.reduce((a, [, kk]) => a + (mean(list, kk) || 0), 0);
      if (!base.has(shadows)) base.set(shadows, { scene, sum });
      const b = base.get(shadows);
      const extra = ['cullCpuMs', 'drawnQuads', 'lightCullCpuMs', 'lightDrawnQuads', 'farTiles', 'composerCpuMs']
        .filter(x => list[0][x]).map(x => `${x}=${mean(list, x) > 1000 ? (mean(list, x) / 1e6).toFixed(2) + 'M' : mean(list, x).toFixed(2)}`).join(' ');
      console.log(`${shadows.padEnd(7)} ${variant.padEnd(12)} ${scene.toFixed(2).padStart(7)}(${spread(list, K0).toFixed(2)}) ${(((scene / b.scene) - 1) * 100).toFixed(0).padStart(4)}%`
        + ` ${keys.slice(1).map(([, kk]) => mean(list, kk).toFixed(2).padStart(5)).join(' ')} ${sum.toFixed(1).padStart(6)} ${mean(list, FRAME).toFixed(1).padStart(6)}`
        + ` ${mean(list, 'calls').toFixed(0).padStart(5)} ${(mean(list, 'triangles') / 1e6).toFixed(2).padStart(6)}  ${extra}`);
    }
    if (run.oracles) {
      const c = run.oracles.culling.camera, sh = run.oracles.culling.shadow, pct = (a, b) => `${(100 * a / b).toFixed(1)}%`;
      console.log(`oracle camera: ${c.tiles} tiles ${(c.quads / 1e6).toFixed(2)}M quads in tile frustum; backfacing exact ${pct(c.exactBackfacing, c.quads)},`
        + ` tile-dir ${pct(c.tileDirCulled, c.quads)}, cluster-dir ${pct(c.clusterDirCulled, c.quads)}, cluster-frustum ${pct(c.clusterFrustumCulled, c.quads)}, cluster both ${pct(c.clusterBothCulled, c.quads)}`);
      console.log(`oracle shadow: ${sh.tiles} casters ${(sh.quads / 1e6).toFixed(2)}M quads; sun-facing (discarded after vertex shading) ${pct(sh.sunFacing, sh.quads)}`);
      for (const k of ['occlusion32', 'occlusion128']) {
        const o = run.oracles[k];
        if (o) console.log(`oracle ${k}: tiles occluded ${o.tilesOccluded}/${o.tiles} (${pct(o.tileOccludedQuads, o.tileQuads)} quads); ${o.cell} m cells occluded ${o.cellsOccluded}/${o.cells} (${pct(o.cellOccludedQuads, o.tileQuads)} of tile quads)`);
      }
      const co = run.oracles.clusterOcclusion;
      if (co) console.log(`oracle cluster occlusion: ${co.hidden}/${co.clusters} clusters hidden, ${pct(co.hiddenQuads, co.quads)} of in-frustum cluster quads`);
    }
  }
}
