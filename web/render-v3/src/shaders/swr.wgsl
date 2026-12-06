// Compute rasterization of small clusters (?v3swr=1, experimental). The cull pass routes base
// clusters whose screen rectangle is at most frame.raster.y pixels across to list 4 (phase 1 or no
// occlusion) or 5 (occlusion phase 2) instead of the hardware draw. One workgroup per cluster, one
// thread per quad: the quad's four projected corners bound a convex polygon, each covered pixel
// centre gets the plane's depth.
//
// WebGPU has no 64-bit atomics, so depth and id cannot be resolved in one atomic. PASS 0 keeps the
// nearest depth per pixel (reverse-Z: atomicMax of positive float bits); PASS 1 repeats the same
// arithmetic and writes the id where its depth won. The merge pass (swmerge.wgsl) then writes the
// winners into the visibility buffer under the hardware depth test.

override LIST: u32 = 4u;
override PASS: u32 = 0u;

@group(0) @binding(0) var<uniform> frame: Frame;
@group(0) @binding(1) var<storage, read> pool: array<vec4u>;
@group(0) @binding(2) var<storage, read> clusters: array<vec4u>;
@group(0) @binding(3) var<storage, read> visible: array<vec2u>;
@group(0) @binding(4) var<storage, read> tiles: array<vec4u>;
@group(0) @binding(5) var<storage, read_write> sw_depth: array<atomic<u32>>;
@group(0) @binding(6) var<storage, read_write> sw_id: array<u32>;

// Rectangle corner c (0..3, cyclic) of a quad record, tile-local.
fn corner(r: vec4u, c: u32) -> vec3f {
  let origin = vec3f(f32(r.x & 65535u), f32(r.x >> 16u), f32(r.y & 65535u));
  let size = vec2f(f32(r.y >> 16u), f32(r.z & 65535u));
  let axis = ((r.w & 65535u) & 7u) >> 1u;
  let uv = vec2f(select(0.0, 1.0, c == 1u || c == 2u), select(0.0, 1.0, c >= 2u)) * size;
  if (axis == 0u) { return origin + vec3f(0.0, uv.y, uv.x); }
  if (axis == 1u) { return origin + vec3f(uv.y, uv.x, 0.0); }
  return origin + vec3f(uv.x, 0.0, uv.y);
}

fn edge(a: vec2f, b: vec2f, p: vec2f) -> f32 {
  return (b.x - a.x) * (p.y - a.y) - (b.y - a.y) * (p.x - a.x);
}

@compute @workgroup_size(64)
fn main(@builtin(workgroup_id) wg: vec3u, @builtin(local_invocation_index) li: u32) {
  let vi = LIST * LIST_SIZE + wg.x;
  let e = visible[vi];
  let k = clusters[e.x];
  if (li >= (k.w & 127u)) { return; }
  let r = pool[k.z + li];
  let o = tile_origin(tiles[e.y]);
  let size = frame.viewport.xy;
  var s: array<vec3f, 4>;
  for (var c = 0u; c < 4u; c++) {
    let clip = frame.view_proj * vec4f(o + corner(r, c), 1.0);
    // The cull pass only routes clusters entirely in front of the eye.
    let ndc = clip.xyz / clip.w;
    s[c] = vec3f((ndc.x * 0.5 + 0.5) * size.x, (0.5 - ndc.y * 0.5) * size.y, ndc.z);
  }
  // Depth plane z = z0 + g . (p - p0) from three corners (the quad is planar, and depth is affine in
  // screen space for a plane).
  let d1 = s[1].xy - s[0].xy;
  let d2 = s[2].xy - s[0].xy;
  let det = d1.x * d2.y - d1.y * d2.x;
  if (abs(det) < 1e-6) { return; }
  let dz1 = s[1].z - s[0].z;
  let dz2 = s[2].z - s[0].z;
  let g = vec2f(dz1 * d2.y - dz2 * d1.y, dz2 * d1.x - dz1 * d2.x) / det;
  let flip = select(1.0, -1.0, det < 0.0);
  let lo = min(min(s[0].xy, s[1].xy), min(s[2].xy, s[3].xy));
  let hi = max(max(s[0].xy, s[1].xy), max(s[2].xy, s[3].xy));
  // Pixel centres inside the bounds, clamped to the screen (and to a sane footprint).
  let x0 = i32(max(ceil(lo.x - 0.5), 0.0));
  let y0 = i32(max(ceil(lo.y - 0.5), 0.0));
  let x1 = min(min(i32(floor(hi.x - 0.5)), i32(size.x) - 1), x0 + 63);
  let y1 = min(min(i32(floor(hi.y - 0.5)), i32(size.y) - 1), y0 + 63);
  let id = ((vi << 6u) | li) + 1u;
  let w = u32(size.x);
  for (var y = y0; y <= y1; y++) {
    for (var x = x0; x <= x1; x++) {
      let p = vec2f(f32(x), f32(y)) + 0.5;
      // Inside all four edges (inclusive; shared edges may be covered twice at equal depth).
      if (edge(s[0].xy, s[1].xy, p) * flip < 0.0 || edge(s[1].xy, s[2].xy, p) * flip < 0.0 ||
          edge(s[2].xy, s[3].xy, p) * flip < 0.0 || edge(s[3].xy, s[0].xy, p) * flip < 0.0) { continue; }
      let z = s[0].z + dot(g, p - s[0].xy);
      if (z <= 0.0) { continue; }
      let zb = bitcast<u32>(z);
      let i = u32(y) * w + u32(x);
      if (PASS == 0u) { atomicMax(&sw_depth[i], zb); }
      else if (atomicLoad(&sw_depth[i]) == zb) { sw_id[i] = id; }
    }
  }
}
