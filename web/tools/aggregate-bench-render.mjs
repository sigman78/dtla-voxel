// Aggregate bench-render.mjs reports into one compact JSON (means across rounds) for the render v2 write-up:
//   node tools/aggregate-bench-render.mjs out.json label=a.json [label=b.json ...]
import fs from 'node:fs';

const [out, ...inputs] = process.argv.slice(2);
const PASSES = ['pass0GpuMs', 'pass1GpuMs', 'pass2GpuMs', 'pass3GpuMs', 'pass4GpuMs'];
// In-page runs on browsers without timer queries carry synced pass times instead (src/bench/benchMode.ts).
const SYNC = ['pass0SyncMs', 'pass1SyncMs', 'pass2SyncMs', 'pass3SyncMs', 'pass4SyncMs'];
const FIELDS = ['syncFrameMs', 'frameMs', 'calls', 'triangles', 'cullCpuMs', 'drawnQuads', 'lightCullCpuMs', 'lightDrawnQuads', 'farTiles', 'composerCpuMs'];
const mean = (v) => v.length ? v.reduce((a, b) => a + b, 0) / v.length : null;
const result = {};
for (const arg of inputs) {
  const [label, file] = arg.includes('=') ? arg.split('=') : [arg, arg];
  if (!fs.existsSync(file)) { console.warn('missing', file); continue; }
  const r = JSON.parse(fs.readFileSync(file, 'utf8'));
  const entry = { file, gpu: r.runs[0]?.env?.gpu, query: r.query, repeat: r.repeat ?? 1, lodScale: r.lodScale ?? 1, rounds: r.rounds, sampleMs: r.sampleMs, viewport: r.viewport, views: {} };
  for (const run of r.runs) {
    if (run.skipped) { entry.views[run.view] = { skipped: run.skipped }; continue; }
    const v = entry.views[run.view] = { tiles: run.env.tiles, proxies: run.env.proxies, errors: run.errors?.length ?? 0, variants: {}, images: run.images ?? null, oracles: run.oracles ?? null, churn: run.churn ?? null };
    const groups = new Map();
    for (const m of run.measurements) {
      const k = `${m.shadows}|${m.variant}`;
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(m.stats);
    }
    for (const [k, list] of groups) {
      const [shadows, variant] = k.split('|');
      const get = (f) => mean(list.map(s => s[f]?.mean).filter(x => x !== undefined));
      const sync = !list.some(s => s.pass0GpuMs) && list.some(s => s.pass0SyncMs);
      const passes = (sync ? SYNC : PASSES).map(get);
      const scenes = list.map(s => (sync ? s.pass0SyncMs : s.pass0GpuMs)?.mean).filter(x => x !== undefined);
      const row = { timing: sync ? 'sync' : 'gpu', rounds: list.length, scene: passes[0], ao: passes[1], bloom: passes[2], dof: passes[3], final: passes[4],
        gpuSum: passes.reduce((a, b) => a + (b ?? 0), 0), sceneSpread: scenes.length > 1 ? Math.max(...scenes) - Math.min(...scenes) : 0 };
      for (const f of FIELDS) row[f] = get(f);
      ((v.variants[variant] ??= {})[shadows] = row);
    }
  }
  result[label] = entry;
}
fs.writeFileSync(out, JSON.stringify(result, null, 1));
console.log('wrote', out, Object.keys(result).join(', '));
