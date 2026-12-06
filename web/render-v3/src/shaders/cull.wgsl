// GPU cluster culling: one workgroup per visible tile, threads stride over its clusters.
// Survivors are appended to a visible list and counted into its indirect draw arguments.
//
// PHASE 0: no occlusion. Face direction and frustum (both lossless) -> lists 0 (base), 1 (foliage).
// Two-phase occlusion (Hi-Z), no readback and no reprojection:
// PHASE 1: clusters that were visible last frame (per-slot bits) -> lists 0, 1. They are drawn,
//          and the depth pyramid is built from that depth.
// PHASE 2: every cluster passing direction and frustum is tested against this frame's pyramid.
//          Visible ones set this frame's bit; those not drawn in phase 1 go to lists 2, 3.
// Disoccluded geometry is therefore always drawn in the same frame (no holes in motion).

override PHASE: u32 = 0u;

@group(0) @binding(0) var<uniform> frame: Frame;
@group(0) @binding(1) var<storage, read> clusters: array<vec4u>;
@group(0) @binding(2) var<storage, read> tiles: array<vec4u>;
@group(0) @binding(3) var<storage, read_write> visible: array<vec2u>;
@group(0) @binding(4) var<storage, read_write> args: array<atomic<u32>>;
@group(0) @binding(5) var hiz: texture_2d<f32>;
// Two halves of SLOT_CAPACITY bits, alternating by frame: last frame's and this frame's.
@group(0) @binding(6) var<storage, read_write> bits: array<atomic<u32>>;

const BIT_WORDS: u32 = 32768u;

fn plane_axis(dir: u32) -> u32 {
  // Normal index to the three.js component of its plane coordinate: x, x, z, z, y, y.
  if (dir < 2u) { return 0u; }
  if (dir < 4u) { return 2u; }
  return 1u;
}

// True when the world-space box lies entirely behind this frame's depth pyramid.
// Reverse-Z: larger is nearer; the pyramid keeps the farthest (minimum) depth.
fn occluded(lo: vec3f, hi: vec3f) -> bool {
  var mn = vec2f(1e9);
  var mx = vec2f(-1e9);
  var znear = 0.0;
  for (var i = 0u; i < 8u; i++) {
    let p = vec3f(select(lo.x, hi.x, (i & 1u) != 0u), select(lo.y, hi.y, (i & 2u) != 0u), select(lo.z, hi.z, (i & 4u) != 0u));
    let c = frame.view_proj * vec4f(p, 1.0);
    if (c.w <= 0.05) { return false; } // crosses the eye plane: keep
    let ndc = c.xyz / c.w;
    mn = min(mn, ndc.xy);
    mx = max(mx, ndc.xy);
    znear = max(znear, ndc.z);
  }
  let size = frame.viewport.xy;
  // Pixel rectangle (y down), clamped to the screen.
  let a = clamp(vec2f(mn.x * 0.5 + 0.5, 0.5 - mx.y * 0.5) * size, vec2f(0.0), size - 1.0);
  let b = clamp(vec2f(mx.x * 0.5 + 0.5, 0.5 - mn.y * 0.5) * size, vec2f(0.0), size - 1.0);
  // Level 0 of the pyramid is half resolution. Pick the level where the rectangle spans <= 4 texels.
  let extent = max(b.x - a.x, b.y - a.y) * 0.5;
  let levels = u32(frame.options.z);
  let level = u32(clamp(ceil(log2(max(extent / 4.0, 1.0))), 0.0, f32(levels - 1u)));
  let scale = 1.0 / f32(2u << level);
  let dims = vec2i(textureDimensions(hiz, level)) - 1;
  let t0 = min(vec2i(floor(a * scale)), dims);
  let t1 = min(vec2i(floor(b * scale)), dims);
  var zfar = 1.0;
  for (var y = t0.y; y <= min(t1.y, t0.y + 5); y++) {
    for (var x = t0.x; x <= min(t1.x, t0.x + 5); x++) {
      zfar = min(zfar, textureLoad(hiz, vec2i(x, y), i32(level)).r);
    }
  }
  return znear < zfar;
}

// Whether the box, entirely in front of the eye, spans at most `limit` pixels on screen.
fn small(lo: vec3f, hi: vec3f, limit: f32) -> bool {
  var mn = vec2f(1e9);
  var mx = vec2f(-1e9);
  for (var i = 0u; i < 8u; i++) {
    let p = vec3f(select(lo.x, hi.x, (i & 1u) != 0u), select(lo.y, hi.y, (i & 2u) != 0u), select(lo.z, hi.z, (i & 4u) != 0u));
    let c = frame.view_proj * vec4f(p, 1.0);
    if (c.w <= 0.05) { return false; }
    mn = min(mn, c.xy / c.w);
    mx = max(mx, c.xy / c.w);
  }
  let ext = (mx - mn) * 0.5 * frame.viewport.xy;
  return max(ext.x, ext.y) <= limit;
}

@compute @workgroup_size(64)
fn main(@builtin(workgroup_id) wg: vec3u, @builtin(local_invocation_index) li: u32) {
  let t = tiles[wg.x];
  let foliage = (t.y >> 31u) != 0u;
  let n = t.y & 0xffffffu; // bits 24..26: log2 voxel size
  let origin = tile_origin(t);
  let eye = frame.cam.xyz - origin;
  let parity = u32(frame.options.w) & 1u;
  let prev_base = (1u - parity) * BIT_WORDS;
  let cur_base = parity * BIT_WORDS;
  if (li == 0u && PHASE != 2u) { atomicAdd(&args[A_TESTED], n); atomicAdd(&args[A_TILES], 1u); }
  for (var c = li; c < n; c += 64u) {
    let slot = t.x + c;
    let k = clusters[slot];
    let lo = cluster_lo(k);
    let hi = cluster_hi(k);
    let count = k.w & 127u;
    let dir = (k.w >> 7u) & 7u;
    let a = plane_axis(dir);
    // A face is visible only with the eye strictly in front of its plane.
    if ((dir & 1u) == 1u) { if (eye[a] <= lo[a]) { continue; } }
    else { if (eye[a] >= hi[a]) { continue; } }
    var outside = false;
    for (var i = 0; i < 6; i++) {
      let p = frame.planes[i];
      let v = select(lo, hi, p.xyz > vec3f(0.0)) + origin;
      if (dot(p.xyz, v) + p.w < 0.0) { outside = true; break; }
    }
    if (outside) { continue; }
    var list = select(0u, 1u, foliage);
    if (PHASE != 0u) {
      let mask = 1u << (slot & 31u);
      let was = (atomicLoad(&bits[prev_base + (slot >> 5u)]) & mask) != 0u;
      if (PHASE == 1u) {
        if (!was) { continue; }
      } else {
        if (occluded(lo + origin, hi + origin)) { atomicAdd(&args[A_OCCLUDED], 1u); continue; }
        atomicOr(&bits[cur_base + (slot >> 5u)], mask);
        if (was) { continue; } // drawn in phase 1
        list += 2u;
        atomicAdd(&args[A_PHASE2], 1u);
      }
    }
    // Small base clusters go to the compute rasterizer while its list has room.
    if (!foliage && frame.raster.x > 0.5 && small(lo + origin, hi + origin, frame.raster.y)) {
      let sl = list / 2u; // 0: phase 1 / no occlusion, 1: phase 2
      let si = atomicAdd(&args[A_SW + sl * 3u], 1u);
      if (si < SW_MAX) {
        visible[(4u + sl) * LIST_SIZE + si] = vec2u(slot, wg.x);
        atomicAdd(&args[A_BASE_QUADS], count);
        continue;
      }
      atomicSub(&args[A_SW + sl * 3u], 1u); // full: undo, and draw it in hardware
    }
    let idx = atomicAdd(&args[list * 5u + 1u], 1u);
    if (idx < LIST_SIZE) {
      visible[list * LIST_SIZE + idx] = vec2u(slot, wg.x);
      atomicAdd(&args[select(A_BASE_QUADS, A_FOLIAGE_QUADS, foliage)], count);
    }
  }
}
