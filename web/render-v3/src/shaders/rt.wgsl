// Ray-traced lighting over the voxel columns the viewer already streams (web/src/v3/occupancy.ts).
//
// Scene: a directory of 128 m cells, each pointing at the finest loaded tile covering it (as the
// CPU's World queries do): per-column run offsets, runs (start | length << 16, in that tile's voxel
// size s), and a 16 x 16 grid of block maxima (tallest top per 8 x 8 columns, metres) followed by
// a 4 x 4 grid of mid-level maxima (per 32 x 32 columns). 1 m cells
// may add a foliage layer (trees), tested alongside.
//
// A ray walks columns with a 2D DDA and tests the height interval it spans in each column against
// that column's runs. Rays that rise (all sun rays by day) skip a whole cell, 32-column square or
// block once they are above its tallest top.
//
// Output per pixel: r sun visibility (one ray, jittered over a small sun disc), g ambient occlusion
// (AO_RAYS short cosine-weighted rays), b the plane key the shading pass filters within, a the
// accumulated sample counts (sun + 64 x AO).
//
// Temporal accumulation (frame.temporal.y): each frame draws new random rays and blends them into last frame's result, reprojected through the previous
// view-projection and kept only where it lies on the same plane. The blend weight is 1 / n with n
// capped at frame.temporal.z (sun) and .w (AO); JavaScript lowers the caps for one frame when the
// sun moves (sun history to 0) or the traced scene changes (both to a few samples).

@group(0) @binding(0) var<uniform> frame: Frame;
@group(0) @binding(1) var<storage, read> pool: array<vec4u>;
@group(0) @binding(2) var<storage, read> clusters: array<vec4u>;
@group(0) @binding(3) var<storage, read> visible: array<vec2u>;
@group(0) @binding(4) var<storage, read> tiles: array<vec4u>;
@group(0) @binding(5) var vis_tex: texture_2d<u32>;
@group(0) @binding(6) var light_out: texture_storage_2d<rgba32float, write>;
@group(0) @binding(7) var<storage, read> dir: array<vec4u>;
@group(0) @binding(8) var<storage, read> cols: array<u32>;
@group(0) @binding(9) var<storage, read> runs: array<u32>;
@group(0) @binding(10) var<storage, read> blocks: array<u32>;
@group(0) @binding(11) var history_tex: texture_2d<f32>;
// Diagnostics (frame.aa.y): step counters in the stats words 32..39.
@group(0) @binding(12) var<storage, read_write> stats: array<atomic<u32>>;
var<private> n_cell: u32;
var<private> n_block: u32;
var<private> n_col: u32;

const CELL: f32 = 128.0;
// Block and mid-level grids per tile (occupancy.ts): BLK_N^2 maxima of BLK x BLK columns, then
// 4 x 4 maxima of 32 x 32 columns at MID_OFF.
const BLK: f32 = 8.0;
const BLK_N: u32 = 16u;
const MID_OFF: u32 = 256u;
const S: u32 = 130u; // columns per tile row, including the one-column border
const NONE: u32 = 0xffffffffu;
const AO_RAYS: u32 = 1u;
const AO_STRENGTH: f32 = 0.6;
const MAX_STEPS: i32 = 640;

fn cells_x() -> u32 { return u32(ceil(frame.misc.y / CELL)); }

// Exit distance of a ray from an axis-aligned rectangle in (x, r) that contains p.
fn exit_t(p: vec2f, d: vec2f, lo: vec2f, hi: vec2f) -> f32 {
  let tx = select(select(1e30, (lo.x - p.x) / d.x, d.x < 0.0), (hi.x - p.x) / d.x, d.x > 0.0);
  let ty = select(select(1e30, (lo.y - p.y) / d.y, d.y < 0.0), (hi.y - p.y) / d.y, d.y > 0.0);
  return max(min(tx, ty), 0.0);
}

// Column words: run offset in bits 0..19, the column's top (voxels) in bits 20..31.
fn column_hit(colbase: u32, runbase: u32, ci: u32, s: f32, z0: f32, z1: f32) -> bool {
  let wa = cols[colbase + ci];
  let lo = min(z0, z1);
  // Most steps of a low ray pass above the column: no need to read its runs.
  if (lo >= f32(wa >> 20u) * s) { return false; }
  let a = wa & 0xfffffu;
  let b = cols[colbase + ci + 1u] & 0xfffffu;
  let hi = max(z0, z1);
  for (var k = a; k < b; k++) {
    let r = runs[runbase + k];
    let r0 = f32(r & 65535u) * s;
    let r1 = r0 + f32(r >> 16u) * s;
    if (hi > r0 && lo < r1) { return true; }
    if (r0 >= hi) { break; } // runs ascend
  }
  return false;
}

// Distance to the first solid voxel along d (three.js axes, unit), or tmax when none. A ray that
// runs out of steps has stayed below the local tops for hundreds of columns (grazing sun in a dense
// city) and counts as blocked: leaking light there is worse than an occasional false shadow.
fn trace(o3: vec3f, d3: vec3f, tmax: f32) -> f32 {
  // Data axes: x east, r south (three.js z), z up (three.js y).
  let o = vec3f(o3.x, o3.z, o3.y);
  let d = vec3f(d3.x, d3.z, d3.y);
  let top = frame.shadow.w;
  let size = frame.misc.yz;
  let cw = cells_x();
  let inv = select(vec2f(1e30), 1.0 / d.xy, abs(d.xy) > vec2f(1e-8));
  let dirpos = d.xy > vec2f(0.0);
  var t = 0.0;
  // The directory entry and block maximum are reloaded only when the ray enters a new cell or block.
  var cur_cell = vec2u(0xffffffffu);
  var e0 = vec4u(0u);
  var e1 = vec4u(0u);
  var cur_mid = vec2u(0xffffffffu);
  var mmax = 0.0;
  // Short rays (AO) stay within a block or two: the mid level only costs them a load.
  // (frame.aa.z: diagnostics, mid level off.)
  let use_mid = tmax > 64.0 && frame.aa.z < 0.5;
  var steps = 0;
  loop {
    if (t >= tmax) { return tmax; }
    if (steps >= MAX_STEPS) { return t; }
    steps++;
    let p = o + d * t;
    if (p.z < 0.0) { return t; }
    if ((p.z >= top && d.z >= 0.0) || any(p.xy < vec2f(0.0)) || any(p.xy >= size)) { return tmax; }
    let cell = vec2u(p.xy / CELL);
    let clo = vec2f(cell) * CELL;
    let t_cell = t + exit_t(p.xy, d.xy, clo, clo + CELL);
    if (any(cell != cur_cell)) {
      cur_cell = cell;
      cur_mid = vec2u(0xffffffffu); // the next cell may hold a tile of another voxel size
      e0 = dir[(cell.y * cw + cell.x) * 2u];
      e1 = dir[(cell.y * cw + cell.x) * 2u + 1u];
    }
    if (e0.w == 0u || (d.z >= 0.0 && p.z >= bitcast<f32>(e1.x))) { n_cell++; t = t_cell + 1e-3; continue; }
    let s = f32(e0.w);
    // Tile origin at this level, and the block of 8 x 8 columns holding p.
    let span = CELL * s;
    let tile0 = floor(p.xy / span) * span;
    let fol = e1.y != NONE;
    // Mid level: 32 x 32 columns, loaded once per square the ray enters.
    let ms = 32.0 * s;
    let mid = vec2u(p.xy / ms);
    let mlo = vec2f(mid) * ms;
    if (use_mid && any(mid != cur_mid)) {
      cur_mid = mid;
      let lm = vec2u((mlo - tile0) / ms);
      mmax = f32(blocks[e0.z + MID_OFF + lm.y * 4u + lm.x]);
      if (fol) { mmax = max(mmax, f32(blocks[e1.w + MID_OFF + lm.y * 4u + lm.x])); }
    }
    let t_mid = min(t + exit_t(p.xy, d.xy, mlo, mlo + ms), t_cell);
    if (use_mid && d.z >= 0.0 && p.z >= mmax) { n_cell++; t = t_mid + 1e-3; continue; }
    let bs = BLK * s;
    let blo = floor(p.xy / bs) * bs;
    let lb = vec2u((blo - tile0) / bs);
    var bmax = f32(blocks[e0.z + lb.y * BLK_N + lb.x]);
    if (fol) { bmax = max(bmax, f32(blocks[e1.w + lb.y * BLK_N + lb.x])); }
    let t_blk = min(t + exit_t(p.xy, d.xy, blo, blo + bs), select(t_cell, t_mid, use_mid));
    if (d.z >= 0.0 && p.z >= bmax) { n_block++; t = t_blk + 1e-3; continue; }
    // Below the block's top: walk its columns with an incremental 2D DDA.
    var col = floor(p.xy / s);
    var lc = vec2i(col - tile0 / s) + 1;
    // An axis the ray does not move along is never crossed (not at -1e30 x a negative distance).
    let moves = abs(d.xy) > vec2f(1e-8);
    var tnext = select(vec2f(1e30), (select(col, col + 1.0, dirpos) * s - o.xy) * inv, moves);
    let tdelta = s * abs(inv);
    let stepi = select(vec2i(-1), vec2i(1), dirpos);
    loop {
      let t_out = min(min(tnext.x, tnext.y), t_blk);
      let z0 = o.z + d.z * t;
      let z1 = o.z + d.z * min(t_out, tmax);
      if (min(z0, z1) < 0.0) { return t; }
      let ci = u32(lc.y) * S + u32(lc.x);
      n_col++;
      if (frame.aa.y > 0.5 && tmax > 64.0) {
        // Diagnostics: column steps where the ray passes entirely above the column's top.
        if (min(z0, z1) >= f32(cols[e0.x + ci] >> 20u) * s) { atomicAdd(&stats[43], 1u); }
      }
      if (column_hit(e0.x, e0.y, ci, s, z0, z1)) { return t; }
      if (fol && column_hit(e1.y, e1.z, ci, 1.0, z0, z1)) { return t; }
      if (t_out >= t_blk || t_out >= tmax) { t = t_out + 1e-3; break; }
      steps++;
      if (tnext.x < tnext.y) { lc.x += stepi.x; t = tnext.x; tnext.x += tdelta.x; }
      else { lc.y += stepi.y; t = tnext.y; tnext.y += tdelta.y; }
      // Rising rays above the block's top can leave early.
      if (d.z >= 0.0 && o.z + d.z * t >= bmax) { t = t_blk + 1e-3; break; }
    }
  }
}

fn hash2(p: vec2u, k: u32) -> vec2f {
  // PCG-style integer hash: stable per pixel and ray.
  var v = p.x * 1973u + p.y * 9277u + k * 26699u;
  v = v * 747796405u + 2891336453u;
  var w = ((v >> ((v >> 28u) + 4u)) ^ v) * 277803737u;
  w = (w >> 22u) ^ w;
  let w2 = w * 1664525u + 1013904223u;
  return vec2f(f32(w & 0xffffu), f32(w2 >> 16u)) / 65536.0;
}

fn basis(n: vec3f) -> mat3x3f {
  let a = select(vec3f(0.0, 1.0, 0.0), vec3f(1.0, 0.0, 0.0), abs(n.y) > 0.9);
  let t = normalize(cross(a, n));
  return mat3x3f(t, cross(n, t), n);
}

// Last frame's accumulated (sun, AO, sun samples, AO samples) for half-resolution texel `texel`,
// whose sample this frame is the world point `world` seen at pixel position `frag`, on plane `key`.
// The texel moves by that point's screen motion; a bilinear fetch over the four nearest texels
// skips those on other planes. (Moving the texel rather than the sample keeps a still view on
// exactly its own texels: resampling every frame would blur the history.)
fn reproject(world: vec3f, frag: vec2f, texel: vec2u, key: f32) -> vec4f {
  let clip = frame.prev_view_proj * vec4f(world, 1.0);
  if (clip.w <= 1e-6) { return vec4f(0.0); }
  let ndc = clip.xy / clip.w;
  let p = vec2f(ndc.x * 0.5 + 0.5, 0.5 - ndc.y * 0.5) * frame.viewport.xy;
  let hp = vec2f(texel) + (p - frag) * 0.5;
  let base = vec2i(floor(hp));
  let f = hp - floor(hp);
  let hd = vec2i(textureDimensions(history_tex));
  var acc = vec4f(0.0);
  var wsum = 0.0;
  for (var k = 0; k < 4; k++) {
    let o = vec2i(k & 1, k >> 1);
    let t = base + o;
    if (any(t < vec2i(0)) || any(t >= hd)) { continue; }
    let h = textureLoad(history_tex, t, 0);
    if (h.b != key || h.a < 1.0 || !all(abs(h.rg) <= vec2f(1.0))) { continue; }
    let w = select(1.0 - f.x, f.x, o.x == 1) * select(1.0 - f.y, f.y, o.y == 1) + 1e-4;
    let ns = h.a % 64.0;
    acc += w * vec4f(h.r, h.g, ns, (h.a - ns) / 64.0);
    wsum += w;
  }
  if (wsum <= 0.0) { return vec4f(0.0); }
  return acc / wsum;
}

// Half resolution: each thread traces one full-resolution pixel of its 2 x 2 block and stores that
// pixel's plane key; shading gathers samples on its own plane. The pixel is a fixed per-block
// choice even when accumulating: a block that straddles two planes would otherwise switch planes
// from frame to frame and restart its history each time (visible as shimmer at edges and in
// foliage). Only the rays change from frame to frame.
@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) hid: vec3u) {
  let hdims = textureDimensions(light_out);
  if (hid.x >= hdims.x || hid.y >= hdims.y) { return; }
  let accum = frame.temporal.y > 0.5;
  // Fresh rays every frame when accumulating, a fixed pattern otherwise.
  let seed = select(0u, (u32(frame.temporal.x) & 4095u) * 16u, accum);
  let pick = vec2u(hash2(hid.xy, 11u) * 2.0);
  let dims = textureDimensions(vis_tex);
  let id = min(hid.xy * 2u + pick, dims - 1u);
  let px = vec2i(id);
  let out_px = vec2i(hid.xy);
  let vid = textureLoad(vis_tex, px, 0).x;
  let frag = vec2f(id) + 0.5;
  let sf = decode(vid, frag);
  if (sf.empty) { textureStore(light_out, out_px, vec4f(1.0, 1.0, -1.0, 0.0)); return; }
  // A view ray (nearly) parallel to the face reconstructs no usable point: leave the texel unlit
  // by rays and on no plane, so neither shading nor accumulation picks it up.
  if (!all(abs(sf.world) < vec3f(1e7))) { textureStore(light_out, out_px, vec4f(1.0, 1.0, -2.0, 0.0)); return; }
  let key = plane_key(sf);
  let n = normal_from_idx(sf.n_ax);
  // Start just off the face; coarser rendered tiles may disagree with finer loaded data by up to a voxel.
  let lod = f32(1u << ((tiles[sf.tile].y >> 24u) & 7u));
  let o = sf.world + n * select(0.04, 0.55 * lod, lod > 1.0);
  // History first. With sun interleaving (frame.aa.w), alternate 8 x 8 workgroups trace the sun on
  // alternate frames; the others carry their reprojected sun history, unless they have none
  // (uncovered surfaces, the sun just moved). Whole workgroups, not a per-texel checkerboard: a
  // wave runs as long as its slowest lane, so only skipping whole waves saves time (about 45%,
  // against 10% for a checkerboard).
  var h = vec4f(0.0);
  if (accum) { h = reproject(sf.world, frag, hid.xy, key); }
  let par = ((hid.x >> 3u) + (hid.y >> 3u) + u32(frame.temporal.x)) & 1u;
  let sun_hist = min(floor(h.z + 0.5), frame.temporal.z);
  let skip_sun = accum && frame.aa.w > 0.5 && par == 1u && sun_hist >= 1.0;
  var sun = 1.0;
  let l = frame.sun_dir.xyz;
  // Below the horizon or faded out (sunset), the sun contributes nothing worth a ray.
  let sun_live = l.y > 0.0 && dot(frame.sun_color.rgb, vec3f(0.333)) > 0.05;
  if (frame.shadow.x > 0.5 && sun_live) {
    if (dot(n, l) <= 0.0) { sun = 0.0; }
    else if (skip_sun) { sun = h.x; }
    else {
      // Jitter over a disc of ~0.6 degrees: soft edges once filtered.
      let j = hash2(id.xy, 7u + seed) * 2.0 - 1.0;
      let b = basis(l);
      let dl = normalize(l + (b[0] * j.x + b[1] * j.y) * 0.011);
      n_cell = 0u; n_block = 0u; n_col = 0u;
      let ts = trace(o, dl, 3000.0);
      sun = select(0.0, 1.0, ts >= 3000.0);
      if (frame.aa.y > 0.5) {
        atomicAdd(&stats[32], 1u); atomicAdd(&stats[33], n_cell); atomicAdd(&stats[34], n_block); atomicAdd(&stats[35], n_col);
        let total = n_cell + n_block + n_col;
        if (total >= u32(MAX_STEPS) - 1u) { atomicAdd(&stats[36], 1u); }
        if (total > 32u) { atomicAdd(&stats[40], 1u); }
        if (total > 64u) { atomicAdd(&stats[41], 1u); }
        if (total > 128u) { atomicAdd(&stats[42], 1u); }
        if (sun > 0.5) { atomicAdd(&stats[37], 1u); }
      }
    }
  }
  var ao = 1.0;
  if (frame.shadow.y > 0.5) {
    let radius = frame.shadow.z;
    let b = basis(n);
    var occ = 0.0;
    for (var k = 0u; k < AO_RAYS; k++) {
      let u = hash2(id.xy, k + 1u + seed);
      // Cosine-weighted hemisphere.
      let r = sqrt(u.x);
      let phi = 6.2831853 * u.y;
      let dv = normalize(b * vec3f(r * cos(phi), r * sin(phi), sqrt(max(0.0, 1.0 - u.x))));
      n_cell = 0u; n_block = 0u; n_col = 0u;
      let h = clamp(trace(o, dv, radius), 0.0, radius);
      if (frame.aa.y > 0.5) { atomicAdd(&stats[38], n_cell + n_block + n_col); atomicAdd(&stats[39], 1u); }
      let f = 1.0 - h / radius;
      occ += f * f;
    }
    ao = 1.0 - AO_STRENGTH * occ / f32(AO_RAYS);
  }
  ao = clamp(ao, 0.0, 1.0);
  if (!accum) { textureStore(light_out, out_px, vec4f(sun, ao, key, 0.0)); return; }
  // Sample counts so far (capped), then a running mean over them plus this frame.
  let na = min(floor(h.w + 0.5), frame.temporal.w);
  var ns = sun_hist;
  if (skip_sun) { ns -= 1.0; } // carried over, not a new sample
  else { sun = mix(h.x, sun, 1.0 / (ns + 1.0)); }
  ao = mix(h.y, ao, 1.0 / (na + 1.0));
  textureStore(light_out, out_px, vec4f(sun, ao, key, (ns + 1.0) + 64.0 * (na + 1.0)));
}
