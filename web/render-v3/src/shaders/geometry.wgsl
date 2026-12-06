// Visibility-buffer geometry pass: one indexed instanced draw per list (base, foliage); an
// instance is a whole cluster of up to 64 quads pulled from the pool storage buffer. Writes
// (visible-list index << 6 | quad in cluster) + 1, so 0 means empty, plus reverse-Z depth.

override LIST_BASE: u32 = 0u;

@group(0) @binding(0) var<uniform> frame: Frame;
@group(0) @binding(1) var<storage, read> pool: array<vec4u>;
@group(0) @binding(2) var<storage, read> clusters: array<vec4u>;
@group(0) @binding(3) var<storage, read> visible: array<vec2u>;
@group(0) @binding(4) var<storage, read> tiles: array<vec4u>;

struct VOut {
  @builtin(position) pos: vec4f,
  @location(0) @interpolate(flat) id: u32,
};

@vertex
fn vs(@builtin(vertex_index) v: u32, @builtin(instance_index) inst: u32) -> VOut {
  var out: VOut;
  out.pos = vec4f(2.0, 2.0, 2.0, 1.0);
  out.id = 0u;
  if (inst >= LIST_SIZE) { return out; }
  let vi = LIST_BASE + inst;
  let e = visible[vi];
  let k = clusters[e.x];
  let count = k.w & 127u;
  let slot = v >> 2u;
  // Unused slots of a partial cluster collapse outside the clip volume.
  if (slot >= count) { return out; }
  let r = pool[k.z + slot];
  let p = tile_origin(tiles[e.y]) + quad_corner(r, v & 3u);
  out.pos = frame.view_proj * vec4f(p, 1.0);
  out.id = ((vi << 6u) | slot) + 1u;
  return out;
}

@fragment
fn fs(in: VOut) -> @location(0) u32 {
  return in.id;
}
