// Renderer v2 unit checks: cluster ordering is a lossless permutation, cluster metadata bounds
// its quads, plane-based direction culling never drops a front-facing quad, and the quad pool
// allocator keeps ranges disjoint across release, coalescing and growth.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { stripTypeScriptTypes } from 'node:module';
import * as THREE from 'three';

const load = (file, names) => {
  const ctx = vm.createContext({ THREE });
  vm.runInContext(stripTypeScriptTypes(fs.readFileSync(file, 'utf8')).replace(/^import.*;$/gm, '').replace(/^export /gm, '')
    + `\n${names.map(n => `globalThis.${n}=${n};`).join('')}`, ctx);
  return ctx;
};
const { clusterize, CLUSTER_QUADS } = load('src/v2/clusterize.ts', ['clusterize', 'CLUSTER_QUADS']);

// Deterministic pseudo-random records in the v1 16-byte layout.
let seed = 12345;
const rand = (n) => { seed = (seed * 1103515245 + 12345) >>> 0; return seed % n; };
const quads = 5000, records = new Uint16Array(quads * 8);
for (let q = 0; q < quads; q++) {
  const k = q * 8, normal = rand(6) + 8 * (rand(4) ? 0 : 1 + rand(24));
  records.set([rand(1024), rand(360), rand(1024), 1 + rand(16), 1 + rand(16), rand(4096), normal | (rand(256) << 8), rand(65536)], k);
}
const key = (r, k) => Array.from(r.subarray(k, k + 8)).join(',');
const { records: out, clusters } = clusterize(records, CLUSTER_QUADS);
assert.equal(out.length, records.length);
const before = new Map();
for (let q = 0; q < quads; q++) before.set(key(records, q * 8), (before.get(key(records, q * 8)) ?? 0) + 1);
for (let q = 0; q < quads; q++) { const k = key(out, q * 8); assert(before.get(k) > 0, 'reordered records are a permutation'); before.set(k, before.get(k) - 1); }

const box = (r, k) => {
  const axis = (r[k + 6] & 7) >> 1, w = r[k + 3], h = r[k + 4];
  return [r[k], r[k + 1], r[k + 2], r[k] + (axis === 0 ? 0 : axis === 1 ? h : w), r[k + 1] + (axis === 0 ? h : axis === 1 ? w : 0), r[k + 2] + (axis === 0 ? w : axis === 1 ? 0 : h)];
};
const PLANE = [0, 0, 2, 2, 1, 1];
let total = 0, culledChecks = 0;
for (let c = 0, start = 0; c < clusters.length / 8; c++) {
  const m = clusters.subarray(c * 8, c * 8 + 8), dir = m[6], count = m[7];
  assert(count > 0 && count <= CLUSTER_QUADS, 'cluster size');
  for (let q = start; q < start + count; q++) {
    assert.equal(out[q * 8 + 6] & 7, dir, 'one face direction per cluster');
    const b = box(out, q * 8);
    for (let i = 0; i < 3; i++) assert(m[i] <= b[i] && b[i + 3] <= m[i + 3], 'cluster bounds contain quads');
  }
  // Direction culling (meshlets.ts): culled only if every quad faces away from the eye.
  for (let t = 0; t < 40; t++) {
    const eye = [rand(1400) - 200, rand(600) - 100, rand(1400) - 200], a = PLANE[dir];
    const culled = dir & 1 ? eye[a] <= m[a] : eye[a] >= m[3 + a];
    if (!culled) continue;
    culledChecks++;
    for (let q = start; q < start + count; q++) {
      const p = out[q * 8 + a];
      assert(dir & 1 ? !(eye[a] > p) : !(eye[a] < p), 'a culled cluster has no front-facing quad');
    }
  }
  start += count; total += count;
}
assert.equal(total, quads);
assert(culledChecks > 100, 'direction culling was exercised');

const { QuadPool, POOL_WIDTH } = load('src/v2/quadPool.ts', ['QuadPool', 'POOL_WIDTH']);
const pool = new QuadPool(1);
const owned = [];
const overlap = () => {
  const s = [...owned].sort((a, b) => a[0] - b[0]);
  for (let i = 1; i < s.length; i++) assert(s[i - 1][0] + s[i - 1][1] <= s[i][0], 'disjoint allocations');
};
for (let i = 0; i < 40; i++) {
  const n = 1 + rand(900);
  const start = pool.allocate(n);
  owned.push([start, n]);
  pool.write(start, new Uint16Array(n * 8).fill(i + 1));
  if (rand(3) === 0) { const [s, c] = owned.splice(rand(owned.length), 1)[0]; pool.release(s, c); }
  overlap();
}
assert(pool.capacity > POOL_WIDTH, 'pool grew past one row');
assert.equal(pool.used, owned.reduce((a, [, c]) => a + c, 0));
for (const [s, c] of owned.splice(0)) pool.release(s, c);
assert.equal(pool.used, 0);
assert.equal(pool.allocate(pool.capacity), 0, 'released ranges coalesce into one');
// A pool capped at the GPU texture height reports failure instead of growing forever, then recovers.
const capped = new QuadPool(1, 4);
const first = capped.allocate(3 * POOL_WIDTH);
assert.equal(capped.capacity, 4 * POOL_WIDTH, 'growth clamps to maxRows');
assert.equal(capped.allocate(2 * POOL_WIDTH), -1, 'full pool at maxRows returns -1');
capped.release(first, 3 * POOL_WIDTH);
assert.equal(capped.allocate(2 * POOL_WIDTH), 0, 'allocates again after release');
console.log(`Passed: lossless cluster permutation, bounds, direction culling (${culledChecks} culled cases), pool allocation/coalescing/growth/cap`);
