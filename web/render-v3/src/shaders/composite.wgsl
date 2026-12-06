// Final composite, as the v2 post chain (web/src/post.ts): the depth blur, bloom (screen blend),
// then Khronos PBR Neutral tone mapping and, in display space, saturation, contrast and vignette.
// Writes the canvas, or an intermediate the SMAA passes read.

@group(0) @binding(0) var<uniform> frame: Frame;
@group(0) @binding(1) var hdr_tex: texture_2d<f32>;
@group(0) @binding(2) var bloom_tex: texture_2d<f32>;
@group(0) @binding(3) var samp: sampler;
// The lens depth of field at half resolution (dof.wgsl): rgb, and the share of a near layer's spill.
@group(0) @binding(4) var dof_tex: texture_2d<f32>;

const SMALL_TAPS: i32 = 12;

@vertex
fn vs(@builtin(vertex_index) v: u32) -> @builtin(position) vec4f {
  let p = vec2f(f32((v << 1u) & 2u), f32(v & 2u));
  return vec4f(p * 2.0 - 1.0, 0.0, 1.0);
}

fn neutral(c0: vec3f) -> vec3f {
  let start = 0.8 - 0.04;
  let desat = 0.15;
  var c = c0;
  let x = min(c.r, min(c.g, c.b));
  let offset = select(0.04, x - 6.25 * x * x, x < 0.08);
  c -= offset;
  let peak = max(c.r, max(c.g, c.b));
  if (peak < start) { return c; }
  let d = 1.0 - start;
  let new_peak = 1.0 - d * d / (peak + d - start);
  c *= new_peak / peak;
  let g = 1.0 - 1.0 / (desat * (peak - new_peak) + 1.0);
  return mix(c, vec3f(new_peak), g);
}

fn to_srgb(c: vec3f) -> vec3f {
  let lo = c * 12.92;
  let hi = 1.055 * pow(c, vec3f(1.0 / 2.4)) - 0.055;
  return select(hi, lo, c <= vec3f(0.0031308));
}

// The lens depth of field (dof.w = 1). The half-resolution gather covers radii from 2.5 px and the
// near layers' spill. Below that, a half-resolution image cross-faded with the sharp one reads as a
// double image, so small radii gather here at full resolution (12 taps: dense enough up to 2.5 px;
// at 4 px, bright windows showed as separate copies).
fn lens(fc: vec2f, centre: vec4f) -> vec3f {
  let r = abs(centre.a);
  var base = centre.rgb;
  if (r >= 0.5 && r < 2.5) {
    var sum = base;
    var n = 1.0;
    for (var i = 1; i < SMALL_TAPS; i++) {
      let t = f32(i) / f32(SMALL_TAPS);
      let a = f32(i) * 2.39996;
      let o = vec2f(cos(a), sin(a)) * sqrt(t) * r;
      let l = length(o);
      let q = textureSampleLevel(hdr_tex, samp, (fc + o) * frame.viewport.zw, 0.0);
      // A tap behind the centre counts up to twice the centre's radius (as in dof.wgsl).
      let size = select(abs(q.a), min(abs(q.a), 2.0 * r), q.a > centre.a);
      let w = smoothstep(l - 1.0, l, size);
      sum += q.rgb * w;
      n += w;
    }
    base = sum / n;
  }
  // Sharp, with no near layer spilling over it: done (one tap, as for most of the image).
  let probe = textureSampleLevel(dof_tex, samp, fc * frame.viewport.zw, 0.0);
  if (r < 1.5 && probe.a <= 0.0) { return base; }
  // Four bilinear taps one pixel out: a small tent over the half-resolution result, which also
  // fills the gaps between the gather's taps.
  var b = vec4f(0.0);
  for (var i = 0; i < 4; i++) {
    let o = vec2f(f32(i & 1), f32(i >> 1)) * 2.0 - 1.0;
    b += textureSampleLevel(dof_tex, samp, (fc + o) * frame.viewport.zw, 0.0);
  }
  b *= 0.25;
  return mix(base, b.rgb, max(smoothstep(1.5, 2.5, r), clamp(b.a * 4.0, 0.0, 1.0)));
}

@fragment
fn fs(@builtin(position) fc: vec4f) -> @location(0) vec4f {
  let uv = fc.xy * frame.viewport.zw;
  // Alpha holds each pixel's blur radius (shade.wgsl).
  let centre = textureSampleLevel(hdr_tex, samp, uv, 0.0);
  var hdr = centre.rgb;
  let r = centre.a;
  if (frame.dof.w > 0.5) {
    if (frame.dof.y > 0.0) { hdr = lens(fc.xy, centre); }
  } else if (r >= 0.5) {
    // A gather over a disc; a sample counts only if it is itself as blurred as its offset, so sharp
    // edges don't smear out.
    var sum = hdr;
    var n = 1.0;
    for (var i = 1; i < 24; i++) {
      let t = f32(i) / 24.0;
      let a = f32(i) * 2.39996;
      let o = vec2f(cos(a), sin(a)) * sqrt(t) * r;
      let l = length(o);
      let q = textureSampleLevel(hdr_tex, samp, (fc.xy + o) * frame.viewport.zw, 0.0);
      let w = smoothstep(l - 1.0, l, q.a);
      sum += q.rgb * w;
      n += w;
    }
    hdr = sum / n;
  }
  // Bloom (screen blend). v2 blooms before the blur; the bloom is smooth enough that the order
  // makes no visible difference, and blurring after saves a fetch per tap.
  if (frame.bloom.x > 0.0) {
    let b = textureSampleLevel(bloom_tex, samp, uv, 0.0).rgb * frame.bloom.x;
    hdr = hdr + b - min(hdr * b, vec3f(1.0));
  }
  hdr *= frame.post.x;
  var c = to_srgb(clamp(neutral(max(hdr, vec3f(0.0))), vec3f(0.0), vec3f(1.0)));
  let sat = frame.post.y;
  let avg = (c.r + c.g + c.b) / 3.0;
  c += (avg - c) * (1.0 - 1.0 / (1.001 - sat));
  c = (c - 0.5) / (1.0 - frame.post.z) + 0.5;
  let dist = distance(uv, vec2f(0.5));
  let offset = 0.3;
  c *= smoothstep(0.8, offset * 0.799, dist * (frame.post.w + offset));
  return vec4f(clamp(c, vec3f(0.0), vec3f(1.0)), 1.0);
}
