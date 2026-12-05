// Worker-safe (no three.js): renderer v2 cluster ordering.
export const CLUSTER_QUADS = 64;

// Worker side: reorder quad records direction-major, Morton within a direction, and cut clusters.
export function clusterize(records: Uint16Array, size = CLUSTER_QUADS) {
  const n = records.length >> 3, codes = new Uint32Array(n), dirs = new Uint8Array(n);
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
    codes[q] = (part((box[0] + box[3]) >> 2) | (part((box[1] + box[4]) >> 2) << 1) | (part((box[2] + box[5]) >> 2) << 2)) >>> 0;
    dirs[q] = records[q * 8 + 6] & 7;
  }
  // Order by (direction, Morton code), stable: LSD radix passes over the 30-bit code, then direction.
  let order = new Uint32Array(n), spare = new Uint32Array(n);
  for (let q = 0; q < n; q++) order[q] = q;
  const counts = new Uint32Array(2048);
  const pass = (digit: (q: number) => number, buckets: number) => {
    counts.fill(0, 0, buckets);
    for (let i = 0; i < n; i++) counts[digit(order[i])]++;
    for (let b = 0, sum = 0; b < buckets; b++) { const c = counts[b]; counts[b] = sum; sum += c; }
    for (let i = 0; i < n; i++) { const q = order[i]; spare[counts[digit(q)]++] = q; }
    const t = order; order = spare; spare = t;
  };
  pass((q) => codes[q] & 1023, 1024);
  pass((q) => (codes[q] >>> 10) & 1023, 1024);
  pass((q) => codes[q] >>> 20, 1024);
  pass((q) => dirs[q], 8);
  const out = new Uint16Array(records.length), meta: number[] = [];
  for (let i = 0; i < n;) {
    const dir = dirs[order[i]];
    let j = i;
    let lx = 65535, ly = 65535, lz = 65535, hx = 0, hy = 0, hz = 0;
    for (; j < n && j - i < size && dirs[order[j]] === dir; j++) {
      const k = order[j] * 8, o = j * 8;
      for (let f = 0; f < 8; f++) out[o + f] = records[k + f];
      quadBox(k);
      if (box[0] < lx) lx = box[0]; if (box[1] < ly) ly = box[1]; if (box[2] < lz) lz = box[2];
      if (box[3] > hx) hx = box[3]; if (box[4] > hy) hy = box[4]; if (box[5] > hz) hz = box[5];
    }
    meta.push(lx, ly, lz, hx, hy, hz, dir, j - i);
    i = j;
  }
  return { records: out, clusters: Uint16Array.from(meta) };
}
