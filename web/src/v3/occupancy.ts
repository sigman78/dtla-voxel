import type { TileStreamer } from '../stream';
import type { ColumnData } from '../types';
import type { Renderer } from './pkg/dtla_render_v3';

// Ray-tracing scene for renderer v3 (render-v3/src/shaders/rt.wgsl): the voxel columns the streamer
// already keeps for CPU queries (World), mirrored into four GPU word arenas.
//   0 column offsets: per tile, (N + 2)^2 + 1 run offsets (CSR, as ColumnData.off) in bits 0..19,
//     with the column's top (in voxels, 4095 = unknown) in bits 20..31
//   1 runs: start | length << 16, in the tile's voxel size
//   2 block maxima: per tile, 16 x 16 blocks of 8 x 8 columns, tallest top in metres, followed by
//     4 x 4 mid-level maxima of 32 x 32 columns (BLOCK_WORDS in all)
//   3 directory: per 128 m cell, the finest loaded tile covering it (as World does) and the 1 m
//     foliage layer when loaded: [cols, runs, blocks, s] [f32 cell top, f.cols | NONE, f.runs, f.blocks]
// Tiles upload once when their data arrives and free their ranges on eviction; the directory is
// rebuilt whenever the streamer's resident data changes.

// Block maxima per BLOCK_COLS x BLOCK_COLS columns, mid-level maxima per MID_COLS x MID_COLS (rt.wgsl matches).
const BLOCK_COLS = 8, MID_COLS = 32;
const OFF_MASK = 0xfffff, CELL = 128, NONE = 0xffffffff, BLOCKS = 128 / BLOCK_COLS, MIDS = 128 / MID_COLS;
const BLOCK_WORDS = BLOCKS * BLOCKS + MIDS * MIDS, PER_MID = MID_COLS / BLOCK_COLS;

class Arena {
  size = 0;
  private free: [number, number][] = [];
  constructor(private readonly r: Renderer, private readonly kind: number) {}

  alloc(n: number): number {
    n = Math.max(n, 1);
    for (let i = 0; i < this.free.length; i++) {
      const f = this.free[i];
      if (f[1] < n) continue;
      const start = f[0];
      f[0] += n; f[1] -= n;
      if (!f[1]) this.free.splice(i, 1);
      return start;
    }
    const old = this.size, size = Math.max(old * 2, old + n, 1 << 16);
    if (!this.r.rt_reserve(this.kind, size)) throw new Error('renderer v3: ray-tracing scene is over the GPU buffer limit');
    this.size = size;
    this.release(old, size - old);
    return this.alloc(n);
  }

  release(start: number, n: number) {
    n = Math.max(n, 1);
    const f = this.free;
    let i = 0;
    while (i < f.length && f[i][0] < start) i++;
    f.splice(i, 0, [start, n]);
    // Coalesce with the next, then the previous range.
    if (i + 1 < f.length && f[i][0] + f[i][1] === f[i + 1][0]) { f[i][1] += f[i + 1][1]; f.splice(i + 1, 1); }
    if (i > 0 && f[i - 1][0] + f[i - 1][1] === f[i][0]) { f[i - 1][1] += f[i][1]; f.splice(i, 1); }
  }
}

interface Resident { col: number; cols: number; run: number; runs: number; blk: number; blocks: Uint32Array }

export class Occupancy {
  private readonly arenas: Arena[];
  private readonly resident = new Map<ColumnData, Resident>();
  private version = -1;
  private dir: Uint32Array;
  private dirF: Float32Array;
  private readonly cw: number;
  private readonly ch: number;
  uploadedWords = 0;

  constructor(private readonly r: Renderer, private readonly streamer: TileStreamer, W: number, D: number) {
    if (streamer.N !== 128 || Math.max(...streamer.levels) > CELL / 8) throw new Error('renderer v3: unsupported tile layout for ray tracing');
    this.arenas = [0, 1, 2].map((k) => new Arena(r, k));
    this.cw = Math.ceil(W / CELL); this.ch = Math.ceil(D / CELL);
    this.dir = new Uint32Array(this.cw * this.ch * 8);
    this.dirF = new Float32Array(this.dir.buffer);
    if (!r.rt_reserve(3, this.dir.length)) throw new Error('renderer v3: ray-tracing directory is over the GPU buffer limit');
  }

  private upload(d: ColumnData): Resident {
    const { off, runs, S, s } = d, N = S - 2;
    const col = this.arenas[0].alloc(off.length);
    // Pack each column's top above its offset: rays that pass above a column skip reading its runs.
    if (off[off.length - 1] > OFF_MASK) throw new Error('renderer v3: tile has too many runs for the ray-tracing layout');
    const packedOff = new Uint32Array(off.length);
    for (let i = 0; i < off.length; i++) {
      const a = off[i], b = i + 1 < off.length ? off[i + 1] : a;
      const top = b > a ? Math.min(runs[(b - 1) * 2] + runs[(b - 1) * 2 + 1], 4095) : 0;
      packedOff[i] = (a | (top << 20)) >>> 0;
    }
    this.r.rt_write(0, col, packedOff);
    const n = runs.length >> 1, packed = new Uint32Array(Math.max(n, 1));
    for (let k = 0; k < n; k++) packed[k] = (runs[k * 2] | (runs[k * 2 + 1] << 16)) >>> 0;
    const run = this.arenas[1].alloc(packed.length);
    this.r.rt_write(1, run, packed);
    const blocks = new Uint32Array(BLOCK_WORDS);
    for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
      const i = (y + 1) * S + x + 1, a = off[i], b = off[i + 1];
      if (b <= a) continue;
      const top = (runs[(b - 1) * 2] + runs[(b - 1) * 2 + 1]) * s, bi = Math.floor(y / BLOCK_COLS) * BLOCKS + Math.floor(x / BLOCK_COLS);
      if (top > blocks[bi]) blocks[bi] = top;
    }
    for (let y = 0; y < BLOCKS; y++) for (let x = 0; x < BLOCKS; x++) {
      const mi = BLOCKS * BLOCKS + Math.floor(y / PER_MID) * MIDS + Math.floor(x / PER_MID);
      blocks[mi] = Math.max(blocks[mi], blocks[y * BLOCKS + x]);
    }
    const blk = this.arenas[2].alloc(blocks.length);
    this.r.rt_write(2, blk, blocks);
    this.uploadedWords += off.length + packed.length + blocks.length;
    return { col, cols: off.length, run, runs: packed.length, blk, blocks };
  }

  private release(e: Resident) {
    this.arenas[0].release(e.col, e.cols);
    this.arenas[1].release(e.run, e.runs);
    this.arenas[2].release(e.blk, BLOCK_WORDS);
  }

  // Tallest top over the blocks of `e` inside cell (lx, ly) of a tile with s cells per side.
  private cellTop(e: Resident, s: number, lx: number, ly: number) {
    const per = BLOCKS / s;
    let top = 0;
    for (let y = ly * per; y < (ly + 1) * per; y++) for (let x = lx * per; x < (lx + 1) * per; x++) top = Math.max(top, e.blocks[y * BLOCKS + x]);
    return top;
  }

  // Mirror resident column data; returns true while a scene exists.
  private failed = false;
  // Bumped whenever the traced scene changes (renderer v3 then shortens the light history).
  changes = 0;

  sync(): boolean {
    if (this.failed) return false;
    try { return this.syncScene(); }
    catch (e) { console.warn(String(e)); this.failed = true; return false; }
  }

  private syncScene(): boolean {
    const st = this.streamer;
    if (st.version === this.version) return this.version >= 0;
    this.version = st.version;
    this.changes++;
    const live = new Set<ColumnData>();
    for (const n of st.nodes.values()) if (n.data) live.add(n.data);
    for (const [d, e] of this.resident) if (!live.has(d)) { this.release(e); this.resident.delete(d); }
    for (const d of live) if (!this.resident.has(d)) this.resident.set(d, this.upload(d));
    const { dir, dirF, cw, ch } = this, levels = [...st.levels].sort((a, b) => a - b);
    for (let cy = 0; cy < ch; cy++) for (let cx = 0; cx < cw; cx++) {
      const o = (cy * cw + cx) * 8;
      dir[o + 3] = 0; dir[o + 5] = NONE;
      for (const s of levels) {
        const tx = Math.floor(cx / s), ty = Math.floor(cy / s), d = st.columns(st.key(s, tx, ty));
        const e = d && this.resident.get(d);
        if (!e) continue;
        dir[o] = e.col; dir[o + 1] = e.run; dir[o + 2] = e.blk; dir[o + 3] = s;
        let top = this.cellTop(e, s, cx - tx * s, cy - ty * s);
        const f = s === 1 ? st.nodes.get(st.foliageKey(cx, cy))?.data : undefined, fe = f && this.resident.get(f);
        if (fe) {
          dir[o + 5] = fe.col; dir[o + 6] = fe.run; dir[o + 7] = fe.blk;
          top = Math.max(top, this.cellTop(fe, 1, 0, 0));
        }
        dirF[o + 4] = top;
        break;
      }
    }
    this.r.rt_write(3, 0, dir);
    return true;
  }
}
