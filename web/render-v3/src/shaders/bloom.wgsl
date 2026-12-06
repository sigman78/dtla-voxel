// Bloom: the mip-chain blur of the v2 post chain (postprocessing's BloomEffect with mipmapBlur;
// web/src/post.ts). Down passes halve the image with a 13-tap filter (the first also keeps only
// pixels above the luminance threshold); up passes blend a 3 x 3 tent of the smaller level into
// the next larger one by `radius`. The half-resolution top of the up chain is added in composite.

@group(0) @binding(0) var<uniform> frame: Frame;
@group(0) @binding(1) var src: texture_2d<f32>;
@group(0) @binding(2) var support: texture_2d<f32>;
@group(0) @binding(3) var samp: sampler;

override FIRST: bool = false;

@vertex
fn vs(@builtin(vertex_index) v: u32) -> @builtin(position) vec4f {
  let p = vec2f(f32((v << 1u) & 2u), f32(v & 2u));
  return vec4f(p * 2.0 - 1.0, 0.0, 1.0);
}

fn tap(uv: vec2f) -> vec4f {
  // Taps outside the image count as black (the GL version's clampToBorder weights).
  if (any(uv < vec2f(0.0)) || any(uv > vec2f(1.0))) { return vec4f(0.0); }
  var c = textureSampleLevel(src, samp, uv, 0.0);
  if (!FIRST) { return c; }
  // A non-finite pixel would spread over the whole chain (comparisons with NaN are false).
  if (!all(abs(c) < vec4f(1e30))) { return vec4f(0.0); }
  let l = dot(c.rgb, vec3f(0.2126, 0.7152, 0.0722));
  return c * smoothstep(frame.bloom.y, frame.bloom.y + frame.bloom.z, l);
}

@fragment
fn down(@builtin(position) fc: vec4f) -> @location(0) vec4f {
  let out_size = vec2f(max(textureDimensions(src) / 2u, vec2u(1u)));
  let uv = fc.xy / out_size;
  let t = 1.0 / vec2f(textureDimensions(src));
  var c = 0.125 * (tap(uv + t * vec2f(-1.0, 1.0)) + tap(uv + t * vec2f(1.0, 1.0)) + tap(uv + t * vec2f(-1.0, -1.0)) + tap(uv + t * vec2f(1.0, -1.0)));
  c += 0.05556 * (tap(uv + t * vec2f(-2.0, 2.0)) + tap(uv + t * vec2f(0.0, 2.0)) + tap(uv + t * vec2f(2.0, 2.0)) + tap(uv + t * vec2f(-2.0, 0.0))
    + tap(uv + t * vec2f(2.0, 0.0)) + tap(uv + t * vec2f(-2.0, -2.0)) + tap(uv + t * vec2f(0.0, -2.0)) + tap(uv + t * vec2f(2.0, -2.0)) + tap(uv));
  return c;
}

@fragment
fn up(@builtin(position) fc: vec4f) -> @location(0) vec4f {
  let uv = fc.xy / vec2f(textureDimensions(support));
  let t = 1.0 / vec2f(textureDimensions(src));
  var c = vec4f(0.0);
  for (var y = -1; y <= 1; y++) {
    for (var x = -1; x <= 1; x++) {
      let w = select(0.5, 1.0, x == 0) * select(0.5, 1.0, y == 0) * 0.25;
      c += w * textureSampleLevel(src, samp, uv + t * vec2f(f32(x), f32(y)), 0.0);
    }
  }
  return mix(textureSampleLevel(support, samp, uv, 0.0), c, frame.bloom.w);
}
