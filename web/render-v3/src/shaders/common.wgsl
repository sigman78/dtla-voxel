// Renderer v3 shared declarations. Rust prepends this file to every shader module.
//
// Frame block: written by web/src/v3/frame.ts as 236 floats (all vec4/mat4, so the
// uniform layout equals the flat array). Keep FRAME_* offsets there in sync with this struct.
struct Frame {
  view_proj: mat4x4f,       // reverse-Z, infinite far plane
  inv_view_proj: mat4x4f,
  prev_view_proj: mat4x4f,  // last frame's view_proj (occlusion reprojection)
  planes: array<vec4f, 6>,  // world-space frustum planes (finite far), inside when dot(n, p) + w >= 0
  cam: vec4f,               // xyz camera position, w time (s)
  viewport: vec4f,          // width, height, 1/width, 1/height (pixels)
  sun_dir: vec4f,           // xyz direction to the sun (or the night fill), w night 0..1
  sun_color: vec4f,         // rgb sun irradiance (colour x intensity), w lit-window share
  hemi_sky: vec4f,          // rgb hemisphere sky irradiance, w environment intensity
  hemi_ground: vec4f,       // rgb hemisphere ground irradiance, w albedo compression
  fog: vec4f,               // rgb fog colour, w near
  misc: vec4f,              // x fog far, y map W, z map D, w eye elevation (m above sea level)
  horizon: vec4f,           // rgb material horizon (water reflections), w true-north rotation
  sky_top: vec4f,           // w golden
  sky_mid: vec4f,           // w deep night
  sky_horizon: vec4f,       // w mountains enabled
  sky_warm: vec4f,          // w camera forward x
  sky_ground: vec4f,        // w camera forward y
  sky_haze: vec4f,          // w camera forward z
  sky_sun_dir: vec4f,
  sky_true_sun: vec4f,
  sky_sun_col: vec4f,
  sky_afterglow: vec4f,
  sky_dusk: vec4f,
  sky_city: vec4f,
  cloud_lit: vec4f,
  cloud_dark: vec4f,
  landmarks: array<vec4f, 6>, // origin xyz, angle
  crown: array<vec4f, 2>,     // 6 crown bases
  spire: array<vec4f, 2>,     // 6 spire bases
  post: vec4f,              // x exposure, y saturation, z contrast, w vignette darkness
  options: vec4f,           // x debug view, y occlusion on, z hi-z mip count, w frame parity (0/1)
  shadow: vec4f,            // x ray-traced shadows on, y ray-traced AO on, z AO radius, w scene top (m)
  raster: vec4f,            // x compute rasterization on, y max cluster screen extent (px) for it, z F4 LOD view
  bloom: vec4f,             // x intensity (0 off), y luminance threshold, z threshold smoothing, w mip blur radius
  dof: vec4f,               // x focus distance (m), y strength (0 off), z max blur radius (px), w 1: thin lens (dof.wgsl), 0: v2's depth blur
  temporal: vec4f,          // x frame index (renderer), y accumulation on, z sun history cap, w AO history cap (samples)
  aa: vec4f,                // x SMAA on
};

const PI: f32 = 3.141592653589793;
// Visible-cluster lists of LIST_SIZE entries each: 0 base, 1 foliage (phase 1 or no occlusion),
// 2 base, 3 foliage (occlusion phase 2: clusters newly visible this frame); 4, 5 base clusters for
// the compute rasterizer (phase 1 / phase 2).
const SW_MAX: u32 = 65535u; // compute raster lists dispatch one workgroup per cluster
const LIST_SIZE: u32 = 262144u;
// Draw arguments and statistics (words): list l's DrawIndexedIndirect at l * 5; then
const A_BASE_QUADS: u32 = 20u; const A_FOLIAGE_QUADS: u32 = 21u; const A_TESTED: u32 = 22u; const A_TILES: u32 = 23u;
const A_OCCLUDED: u32 = 24u; const A_PHASE2: u32 = 25u;
// Compute raster dispatch arguments (x, 1, 1) for lists 4 and 5.
const A_SW: u32 = 26u;

// Cluster record (16 bytes): lo xyz and hi xyz packed 11/10/11 bits (tile-local, three.js axes),
// absolute pool start, quad count | direction << 7.
fn cluster_lo(k: vec4u) -> vec3f { return vec3f(f32(k.x & 2047u), f32((k.x >> 11u) & 1023u), f32(k.x >> 21u)); }
fn cluster_hi(k: vec4u) -> vec3f { return vec3f(f32(k.y & 2047u), f32((k.y >> 11u) & 1023u), f32(k.y >> 21u)); }

// Tile entry (16 bytes): first cluster slot, cluster count | foliage << 31, origin x and z (f32 bits).
fn tile_origin(t: vec4u) -> vec3f { return vec3f(bitcast<f32>(t.z), 0.0, bitcast<f32>(t.w)); }

// Quad corner position, tile-local (the v1/v2 record layout; see web/src/v2/meshlets.ts POOL_PARS).
fn quad_corner(r: vec4u, corner_slot: u32) -> vec3f {
  let origin = vec3f(f32(r.x & 65535u), f32(r.x >> 16u), f32(r.y & 65535u));
  let size = vec2f(f32(r.y >> 16u), f32(r.z & 65535u));
  let axis = ((r.w & 65535u) & 7u) >> 1u;
  let corner = ((r.w >> 16u) >> (8u + corner_slot * 2u)) & 3u;
  let uv = vec2f(f32(corner & 1u), f32(corner >> 1u)) * size;
  if (axis == 0u) { return origin + vec3f(0.0, uv.y, uv.x); }
  if (axis == 1u) { return origin + vec3f(uv.y, uv.x, 0.0); }
  return origin + vec3f(uv.x, 0.0, uv.y);
}
