import * as THREE from 'three';
import { SMAAEffect } from 'postprocessing';
import type { Daylight } from '../daylight';
import type { Meta } from '../types';
import type { Meshlets } from '../v2/meshlets';
import type { VoxelUniforms } from '../voxelMaterial';
import { FrameBlock, type FrameOptions, type FramePost } from './frame';
import { Occupancy } from './occupancy';
import type { Renderer } from './pkg/dtla_render_v3';
import type { TileStreamer } from '../stream';

// Renderer v3 (?renderer=v3): WebGPU via Rust/wgpu compiled to wasm (web/render-v3).
//
// The app is unchanged up to the GPU: the v2 mesher, quad pool allocator, cluster tables, tile
// streaming and LOD selection all stay in JavaScript. v3 mirrors pool writes and cluster tables
// into GPU buffers once, then per frame sends only the frame block and the visible tile list;
// culling, drawing and shading happen on the GPU (see render-v3/src/lib.rs).
//
// Falls back (returns null) when WebGPU or the wasm module is unavailable; main.ts then keeps v2.

export interface V3Stats {
  cullMs: number; geometryMs: number; hizMs: number; lightingMs: number; shadeMs: number; compositeMs: number; phase2Ms: number; swrMs: number;
  bloomMs: number; smaaMs: number; dofMs: number;
  // Drawn clusters: phase 1 (or without occlusion) and phase 2 (newly visible), base and foliage.
  baseClusters: number; foliageClusters: number; phase2Clusters: number; baseQuads: number; foliageQuads: number;
  testedClusters: number; tiles: number; occludedClusters: number; swrClusters: number;
  // ?v3rtstats=1: sun rays, their cell skips, block skips, column steps, rays out of steps, lit rays; AO steps, AO rays.
  rtCounters: number[];
}

export class V3 {
  readonly canvas: HTMLCanvasElement;
  readonly frameBlock = new FrameBlock();
  options: FrameOptions = { debugClusters: false, occlusion: false, shadows: false, ao: false, aoRadius: 6, swr: false, swrExtent: 32,
    bloom: true, dof: true, dofLens: true, dofScale: 1.5, smaa: true, accumulate: true, sunInterleave: true };
  // Accumulated ray-traced light keeps up to this many samples per pixel (at most 62).
  history = 32;
  // While the camera moves, history is resampled every frame and blurs; keep fewer samples.
  moveCap = 4;
  // Float64: float32 rounding of camera positions in the thousands alone exceeds the threshold.
  private readonly lastView = new Float64Array(16);
  private tileWords = new Uint32Array(4096);
  private tileFloats = new Float32Array(this.tileWords.buffer);
  private readonly words = new Uint32Array(4 * 4096);
  cpuMs = 0;
  // Diagnostics (?v3drop=4,8): tile levels left out of the draw.
  dropLevels = new Set<number>();
  // Diagnostics (?v3far=D, ?v3near=D): tiles whose footprint is farther / nearer than D metres
  // (horizontal distance from the camera) are left out of the draw.
  dropBeyond = Infinity;
  dropWithin = 0;
  private occupancy: Occupancy | null = null;
  // Accumulation: the sun direction the sun history was gathered under, and the traced scene's version.
  private readonly sunRef = new THREE.Vector3();
  private readonly sunNow = new THREE.Vector3();
  private sceneChanges = -1;
  private readonly post: FramePost = { bloomIntensity: 0, dof: { enabled: false, focus: 500, strength: 0, maxPx: 5 }, sunCap: 0, aoCap: 0 };

  private constructor(private readonly r: Renderer, canvas: HTMLCanvasElement) {
    this.canvas = canvas;
  }

  static async create(container: HTMLElement, width: number, height: number): Promise<V3 | null> {
    if (!('gpu' in navigator)) { console.warn('renderer v3: WebGPU is not available; using v2'); return null; }
    let wasm: typeof import('./pkg/dtla_render_v3');
    try {
      wasm = await import('./pkg/dtla_render_v3');
      await wasm.default();
    } catch (e) { console.warn('renderer v3: the wasm module is unavailable; using v2', e); return null; }
    const canvas = document.createElement('canvas');
    canvas.className = 'v3';
    canvas.width = width; canvas.height = height;
    // Above the (now idle) WebGL canvas; pointer input still reaches it and the controls.
    Object.assign(canvas.style, { position: 'fixed', left: '0', top: '0', width: '100vw', height: '100vh', pointerEvents: 'none' });
    container.appendChild(canvas);
    try {
      const r = await wasm.Renderer.create(canvas);
      const v3 = new V3(r, canvas);
      v3.loadSmaa().catch(e => console.warn('renderer v3: SMAA textures unavailable', e));
      return v3;
    } catch (e) {
      console.warn('renderer v3: WebGPU initialisation failed; using v2', e);
      canvas.remove();
      return null;
    }
  }

  // SMAA's lookup textures, as postprocessing ships them (PNG data URLs; no colour metadata).
  private async loadSmaa() {
    const decode = async (url: string) => {
      const bitmap = await createImageBitmap(await (await fetch(url)).blob(), { colorSpaceConversion: 'none', premultiplyAlpha: 'none' });
      const c = document.createElement('canvas');
      c.width = bitmap.width; c.height = bitmap.height;
      const g = c.getContext('2d')!;
      g.drawImage(bitmap, 0, 0);
      const px = g.getImageData(0, 0, c.width, c.height).data;
      return new Uint8Array(px.buffer, px.byteOffset, px.byteLength);
    };
    const [area, search] = await Promise.all([decode(SMAAEffect.areaImageDataURL), decode(SMAAEffect.searchImageDataURL)]);
    if (!this.r.set_smaa(area, search)) console.warn('renderer v3: unexpected SMAA texture sizes');
  }

  // Frames to keep rendering after the view settles: until the traced light has converged.
  get settleFrames() {
    // Interleaved sun tracing gives each texel a new sun sample every other frame.
    if (!(this.options.shadows || this.options.ao) || !this.options.accumulate) return 8;
    return (this.options.shadows && this.options.sunInterleave ? 2 : 1) * this.history + 2;
  }

  // Mirror the v2 quad pool and cluster tables. Call before any tile is admitted.
  attach(meshlets: Meshlets) {
    const pool = meshlets.pool;
    if (!this.r.pool_reserve(pool.capacity)) throw new Error('renderer v3: initial pool too large');
    pool.sink = {
      grow: (quads) => { if (!this.r.pool_reserve(quads)) console.warn('renderer v3: GPU pool cannot grow to', quads); },
      write: (start, words) => this.r.pool_write(start, words),
    };
    meshlets.clusterSink = {
      clusters: (slotStart, c, starts) => {
        const n = starts.length, w = n * 4 <= this.words.length ? this.words : new Uint32Array(n * 4);
        for (let i = 0; i < n; i++) {
          const b = i * 8;
          w[i * 4] = (c[b] | (c[b + 1] << 11) | (c[b + 2] << 21)) >>> 0;
          w[i * 4 + 1] = (c[b + 3] | (c[b + 4] << 11) | (c[b + 5] << 21)) >>> 0;
          w[i * 4 + 2] = starts[i];
          w[i * 4 + 3] = c[b + 7] | (c[b + 6] << 7);
        }
        this.r.clusters_write(slotStart, w.subarray(0, n * 4));
      },
    };
  }

  // Ray-traced shadows and AO trace the streamer's resident voxel columns (and foliage layers).
  attachStreamer(streamer: TileStreamer, meta: Meta) {
    streamer.keepFoliage = true;
    try { this.occupancy = new Occupancy(this.r, streamer, meta.W, meta.D); }
    catch (e) { console.warn(String(e)); }
  }

  // Static scene inputs: palette, street-lamp map.
  setScene(meta: Meta, uniforms: VoxelUniforms) {
    const pal = new Uint32Array(meta.palette.length);
    meta.palette.forEach(([r, g, b, m], i) => { pal[i] = (r | (g << 8) | (b << 16) | (m << 24)) >>> 0; });
    this.r.set_palette(pal);
    const lamp = uniforms.uLampMap.value.image as HTMLCanvasElement;
    const pixels = lamp.getContext('2d')!.getImageData(0, 0, lamp.width, lamp.height).data;
    this.r.set_lamp_map(lamp.width, lamp.height, new Uint8Array(pixels.buffer, pixels.byteOffset, pixels.byteLength));
  }

  setRidge(daylight: Daylight) {
    const ridge = (daylight.sky.uniforms.uRidge.value as THREE.DataTexture).image as { data: Uint8Array; width: number; height: number };
    this.r.set_ridge(ridge.width, ridge.height, ridge.data);
  }

  resize(width: number, height: number) {
    this.canvas.width = width; this.canvas.height = height;
    this.r.resize(width, height);
  }

  render(camera: THREE.PerspectiveCamera, scene: THREE.Scene, daylight: Daylight, uniforms: VoxelUniforms, meta: Meta,
    tiles: THREE.Group, foliage: THREE.Material | null, time: number,
    post: { bloomIntensity: number; dof: FramePost['dof'] }) {
    const t0 = performance.now();
    let n = 0;
    if (tiles.visible) for (const o of tiles.children) {
      const m = o as THREE.Mesh;
      const u = m.geometry?.userData;
      if (!m.visible || !u?.meshlet || this.dropLevels.has(m.userData.s)) continue;
      if (this.dropBeyond < Infinity || this.dropWithin > 0) {
        const size = meta.tiles.N * (m.userData.s ?? 1), cx = camera.position.x, cz = camera.position.z;
        const dx = Math.max(m.position.x - cx, 0, cx - m.position.x - size), dz = Math.max(m.position.z - cz, 0, cz - m.position.z - size);
        const d = Math.hypot(dx, dz);
        if (d > this.dropBeyond || d < this.dropWithin) continue;
      }
      if ((n + 1) * 4 > this.tileWords.length) {
        const grown = new Uint32Array(this.tileWords.length * 2);
        grown.set(this.tileWords);
        this.tileWords = grown; this.tileFloats = new Float32Array(grown.buffer);
      }
      this.tileWords[n * 4] = u.slotStart;
      this.tileWords[n * 4 + 1] = (u.starts.length | (Math.log2(m.userData.s ?? 1) << 24) | (m.material === foliage ? 0x80000000 : 0)) >>> 0;
      this.tileFloats[n * 4 + 2] = m.position.x;
      this.tileFloats[n * 4 + 3] = m.position.z;
      n++;
    }
    if (this.options.shadows || this.options.ao) this.occupancy?.sync();
    // History caps: the sun's history restarts once the sun has moved by 0.1 degrees; a changed
    // traced scene (tiles streamed in or out) keeps a few samples of each.
    const p = this.post;
    p.bloomIntensity = post.bloomIntensity; p.dof = post.dof;
    p.sunCap = p.aoCap = this.history;
    daylight.copyDirection(this.sunNow);
    if (this.sunNow.angleTo(this.sunRef) > 0.00175) { p.sunCap = 0; this.sunRef.copy(this.sunNow); }
    const changes = this.occupancy?.changes ?? 0;
    if (changes !== this.sceneChanges) { p.sunCap = Math.min(p.sunCap, 4); p.aoCap = 4; this.sceneChanges = changes; }
    const m = camera.matrixWorld.elements;
    let moved = false;
    for (let i = 0; i < 16; i++) if (Math.abs(m[i] - this.lastView[i]) > 1e-5) { moved = true; this.lastView[i] = m[i]; }
    if (moved) { p.sunCap = Math.min(p.sunCap, this.moveCap); p.aoCap = Math.min(p.aoCap, this.moveCap); }
    this.r.set_tiles(this.tileWords.subarray(0, n * 4));
    this.r.set_frame(this.frameBlock.update(camera, this.canvas.width, this.canvas.height, time, scene, daylight, uniforms, meta, this.options, p));
    this.r.render();
    this.cpuMs = performance.now() - t0;
  }

  get stats(): V3Stats {
    const s = this.r.stats(), a = (i: number) => s[11 + i];
    return {
      cullMs: s[0], geometryMs: s[1], hizMs: s[2], lightingMs: s[3], shadeMs: s[4], compositeMs: s[5], phase2Ms: s[6], swrMs: s[7],
      bloomMs: s[8], smaaMs: s[9], dofMs: s[10],
      baseClusters: a(1) + a(11), foliageClusters: a(6) + a(16), phase2Clusters: a(11) + a(16), baseQuads: a(20), foliageQuads: a(21),
      testedClusters: a(22), tiles: a(23), occludedClusters: a(24), swrClusters: a(26) + a(29),
      rtCounters: [32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43].map(a),
    };
  }
}
