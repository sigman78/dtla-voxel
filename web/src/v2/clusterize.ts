// Worker-safe (no three.js): renderer v2 cluster ordering.
export const CLUSTER_QUADS = 64;

// Worker side: reorder quad records direction-major, Morton within a direction, and cut clusters.
export function clusterize(records: Uint16Array, size = CLUSTER_QUADS) {
  const n = records.length >> 3, keys = new Float64Array(n), order = new Uint32Array(n);
  const part = (v: number) => {
    v &= 1023; v = (v | (v << 16)) & 0x30000ff; v = (v | (v << 8)) & 0x300f00f; v = (v | (v << 4)) & 0x30c30c3;
    return (v | (v << 2)) & 0x9249249;
  };
  const box = new Uint32Array(6);
  const quadBox = (k: number) => {
    const axis = (records[k + 6] & 7) >> 1, w = records[k + 3], h = records[k + 4];
    box[0] = records[k]; box[1] = records[k + 1]; box[2] = records[k + 2];
    box[3] = records[k] + (axis === 0 ? 0 : axis === 1 ? h : w);
    box[4] = records[k + 1] + (axis === 0 ? h : axis === 1 ? w : 0);
    box[5] = records[k + 2] + (axis === 0 ? w : axis === 1 ? 0 : h);
  };
  for (let q = 0; q < n; q++) {
    quadBox(q * 8);
    // Centres at 2 m resolution; 10 bits per axis covers 2 km.
    const m = part((box[0] + box[3]) >> 2) | (part((box[1] + box[4]) >> 2) << 1) | (part((box[2] + box[5]) >> 2) << 2);
    keys[q] = (records[q * 8 + 6] & 7) * 2 ** 32 + m;
    order[q] = q;
  }
  order.sort((a, b) => keys[a] - keys[b]);
  const out = new Uint16Array(records.length), meta: number[] = [];
  for (let i = 0; i < n;) {
    const dir = records[order[i] * 8 + 6] & 7;
    let j = i;
    const lo = [65535, 65535, 65535], hi = [0, 0, 0];
    for (; j < n && j - i < size && (records[order[j] * 8 + 6] & 7) === dir; j++) {
      const k = order[j] * 8;
      out.set(records.subarray(k, k + 8), j * 8);
      quadBox(k);
      for (let c = 0; c < 3; c++) { lo[c] = Math.min(lo[c], box[c]); hi[c] = Math.max(hi[c], box[c + 3]); }
    }
    meta.push(...lo, ...hi, dir, j - i);
    i = j;
  }
  return { records: out, clusters: Uint16Array.from(meta) };
}
