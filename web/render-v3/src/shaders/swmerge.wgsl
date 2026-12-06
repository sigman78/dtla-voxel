// Merge the compute rasterizer's winners (swr.wgsl) into the visibility buffer: a full-screen pass
// that writes the id with the pixel's software depth, under the hardware depth test (Greater).

@group(0) @binding(0) var<uniform> frame: Frame;
@group(0) @binding(1) var<storage, read> sw_depth: array<u32>;
@group(0) @binding(2) var<storage, read> sw_id: array<u32>;

@vertex
fn vs(@builtin(vertex_index) v: u32) -> @builtin(position) vec4f {
  let p = vec2f(f32((v << 1u) & 2u), f32(v & 2u));
  return vec4f(p * 2.0 - 1.0, 0.0, 1.0);
}

struct FOut {
  @location(0) id: u32,
  @builtin(frag_depth) depth: f32,
};

@fragment
fn fs(@builtin(position) fc: vec4f) -> FOut {
  let i = u32(fc.y) * u32(frame.viewport.x) + u32(fc.x);
  let d = sw_depth[i];
  if (d == 0u) { discard; }
  return FOut(sw_id[i], bitcast<f32>(d));
}
