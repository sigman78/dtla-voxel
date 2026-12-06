import * as THREE from 'three';

// Renderer v2: one RGBA32UI texture holds every resident tile's 16-byte quad records
// (the v1 record layout, read as four little-endian uint32 words). Tiles own ranges;
// vertex shaders pull records by absolute index, so no per-tile texture binding is needed.
export const POOL_WIDTH_LOG2 = 11;
export const POOL_WIDTH = 1 << POOL_WIDTH_LOG2;

// Renderer v3 mirrors the pool into a GPU storage buffer (web/src/v3/v3.ts).
export interface PoolSink {
  grow(quads: number): void;
  write(start: number, words: Uint32Array): void;
}

export class QuadPool {
  sink: PoolSink | null = null;
  private rows: number;
  private data: Uint32Array;
  readonly texture: THREE.DataTexture;
  readonly uniform: THREE.IUniform<THREE.DataTexture>;
  // Sorted, coalesced free ranges [start, count] in quads.
  private free: number[][];
  used = 0;
  // While a whole-texture upload is pending (first upload, after growth or context loss),
  // partial row ranges must not be queued: Three would upload only those ranges.
  private full = true;

  // maxRows: the GPU's maximum texture height. Growth stops there and allocate() then reports failure.
  private readonly maxRows: number;
  constructor(initialRows = 128, maxRows = Infinity) {
    this.maxRows = maxRows;
    this.rows = Math.min(initialRows, maxRows);
    this.data = new Uint32Array(POOL_WIDTH * this.rows * 4);
    this.texture = new THREE.DataTexture(this.data, POOL_WIDTH, this.rows, THREE.RGBAIntegerFormat, THREE.UnsignedIntType);
    this.texture.internalFormat = 'RGBA32UI';
    this.texture.magFilter = this.texture.minFilter = THREE.NearestFilter;
    this.texture.generateMipmaps = false;
    this.texture.needsUpdate = true;
    this.texture.onUpdate = () => { this.full = false; };
    this.uniform = { value: this.texture };
    this.free = [[0, POOL_WIDTH * this.rows]];
  }

  get capacity() { return POOL_WIDTH * this.rows; }
  get bytes() { return this.data.byteLength; }

  // Start quad of a free range, or -1 when the pool is full and at its maximum size.
  allocate(count: number): number {
    for (;;) {
      for (let i = 0; i < this.free.length; i++) {
        const range = this.free[i];
        if (range[1] < count) continue;
        const start = range[0];
        range[0] += count; range[1] -= count;
        if (!range[1]) this.free.splice(i, 1);
        this.used += count;
        return start;
      }
      if (!this.grow()) return -1;
    }
  }

  release(start: number, count: number) {
    this.used -= count;
    let i = 0;
    while (i < this.free.length && this.free[i][0] < start) i++;
    this.free.splice(i, 0, [start, count]);
    // Coalesce with neighbours.
    if (i + 1 < this.free.length && start + count === this.free[i + 1][0]) {
      this.free[i][1] += this.free[i + 1][1]; this.free.splice(i + 1, 1);
    }
    if (i > 0 && this.free[i - 1][0] + this.free[i - 1][1] === start) {
      this.free[i - 1][1] += this.free[i][1]; this.free.splice(i, 1);
    }
  }

  write(start: number, records: Uint16Array) {
    if (records.byteOffset % 4) records = records.slice();
    const words = new Uint32Array(records.buffer, records.byteOffset, records.length >> 1);
    this.data.set(words, start * 4);
    this.sink?.write(start, words);
    this.texture.needsUpdate = true;
    if (this.full) return;
    // Three applies update ranges per row; split ranges at row boundaries.
    const end = start + (records.length >> 3);
    for (let q = start; q < end;) {
      const rowEnd = ((q >> POOL_WIDTH_LOG2) + 1) << POOL_WIDTH_LOG2, e = Math.min(end, rowEnd);
      this.texture.addUpdateRange(q * 4, (e - q) * 4);
      q = e;
    }
  }

  // The restored context needs the whole pool again.
  contextLost() {
    this.texture.clearUpdateRanges();
    this.full = true;
    this.texture.needsUpdate = true;
  }

  // Grow by 1.5x (in 64-row steps), not 2x: the pool is a resident texture plus its CPU mirror,
  // and doubling left up to half of both unused.
  private grow() {
    if (this.rows >= this.maxRows) return false;
    const rows = Math.min(this.maxRows, Math.ceil(this.rows * 1.5 / 64) * 64), data = new Uint32Array(POOL_WIDTH * rows * 4);
    data.set(this.data);
    const old = POOL_WIDTH * this.rows, added = POOL_WIDTH * (rows - this.rows), last = this.free.at(-1);
    if (last && last[0] + last[1] === old) last[1] += added; else this.free.push([old, added]);
    this.rows = rows; this.data = data;
    this.sink?.grow(this.capacity);
    // Keep the texture object (materials hold it); disposing forces fresh storage of the new size.
    this.texture.dispose();
    this.texture.clearUpdateRanges();
    this.full = true;
    this.texture.image = { data, width: POOL_WIDTH, height: rows };
    this.texture.needsUpdate = true;
    return true;
  }
}

// First-fit range allocator with coalescing (cluster slots).
export class RangeAllocator {
  private free: number[][];
  used = 0;
  readonly capacity: number;
  constructor(capacity: number) { this.capacity = capacity; this.free = [[0, capacity]]; }
  allocate(count: number): number {
    for (let i = 0; i < this.free.length; i++) {
      const r = this.free[i];
      if (r[1] < count) continue;
      const start = r[0];
      r[0] += count; r[1] -= count;
      if (!r[1]) this.free.splice(i, 1);
      this.used += count;
      return start;
    }
    throw new Error(`RangeAllocator: out of slots (${this.used}/${this.capacity})`);
  }
  release(start: number, count: number) {
    if (!count) return;
    this.used -= count;
    let i = 0;
    while (i < this.free.length && this.free[i][0] < start) i++;
    this.free.splice(i, 0, [start, count]);
    if (i + 1 < this.free.length && start + count === this.free[i + 1][0]) { this.free[i][1] += this.free[i + 1][1]; this.free.splice(i + 1, 1); }
    if (i > 0 && this.free[i - 1][0] + this.free[i - 1][1] === start) { this.free[i - 1][1] += this.free[i][1]; this.free.splice(i, 1); }
  }
}
