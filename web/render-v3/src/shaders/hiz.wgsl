// Depth pyramid (reverse-Z: each texel keeps the farthest, i.e. minimum, depth of its footprint).
// Level 0 is half resolution. Sizes round up, so a 2x2 footprint clamped at the edge covers every
// source texel (conservative for odd sizes).

@group(0) @binding(0) var src_depth: texture_depth_2d;
@group(0) @binding(1) var src: texture_2d<f32>;
@group(0) @binding(2) var dst: texture_storage_2d<r32float, write>;

@compute @workgroup_size(8, 8)
fn first(@builtin(global_invocation_id) id: vec3u) {
  let d = textureDimensions(dst);
  if (id.x >= d.x || id.y >= d.y) { return; }
  let m = vec2i(textureDimensions(src_depth)) - 1;
  let p = vec2i(id.xy) * 2;
  let z = min(min(textureLoad(src_depth, min(p, m), 0), textureLoad(src_depth, min(p + vec2i(1, 0), m), 0)),
              min(textureLoad(src_depth, min(p + vec2i(0, 1), m), 0), textureLoad(src_depth, min(p + vec2i(1, 1), m), 0)));
  textureStore(dst, vec2i(id.xy), vec4f(z, 0.0, 0.0, 0.0));
}

@compute @workgroup_size(8, 8)
fn down(@builtin(global_invocation_id) id: vec3u) {
  let d = textureDimensions(dst);
  if (id.x >= d.x || id.y >= d.y) { return; }
  let m = vec2i(textureDimensions(src)) - 1;
  let p = vec2i(id.xy) * 2;
  let z = min(min(textureLoad(src, min(p, m), 0).r, textureLoad(src, min(p + vec2i(1, 0), m), 0).r),
              min(textureLoad(src, min(p + vec2i(0, 1), m), 0).r, textureLoad(src, min(p + vec2i(1, 1), m), 0).r));
  textureStore(dst, vec2i(id.xy), vec4f(z, 0.0, 0.0, 0.0));
}
