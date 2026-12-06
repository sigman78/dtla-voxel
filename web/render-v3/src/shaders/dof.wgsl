// Depth of field as a thin lens (renderer v3's own; ?v3dof=tilt keeps v2's depth blur, in
// composite.wgsl). shade.wgsl writes each pixel's signed circle of confusion in alpha: in pixels,
// proportional to 1 - focus / distance, negative in front of the focus.
//
// down: a half-resolution copy. Each 2 x 2 keeps its strongest CoC (never an average: across a
// near / far edge that would read as in focus), and averages the colours that agree with it.
// gather, two loops. Own blur: taps over the pixel's own CoC; a tap counts when its CoC reaches
// the centre, and a tap behind the centre counts only up to twice the centre's CoC, so a blurred
// background does not spread over a nearer subject (after Gustafsson's single-pass bokeh). Near
// spill: taps over the largest CoC, counting only layers well in front of the centre and of the
// focus, blurred by at least 6 px; each spreads its light over its own disc, so it covers (tap area / its disc area) of the
// centre. Colours stay linear HDR, so a bright tap keeps its weight and a highlight opens into a
// disc. Alpha out: the near layers' coverage, which composite uses to blend the spill over the
// sharp full-resolution pixels.
// tiles: the nearest CoC of each 16 x 16 block of the half-resolution copy. gather reads the 3 x 3
// blocks around a pixel: without a blurred near layer in reach it skips the near loop, and with one
// it samples only as far as that layer's blur. The own loop takes taps by its disc's area.

@group(0) @binding(0) var<uniform> frame: Frame;
@group(0) @binding(1) var src: texture_2d<f32>;
// gather: the tiles; otherwise unused.
@group(0) @binding(2) var support: texture_2d<f32>;
@group(0) @binding(3) var samp: sampler;

const OWN_TAPS: i32 = 32;
const TILE: i32 = 16;
const NEAR_TAPS: i32 = 24;
const GOLDEN: f32 = 2.39996323;

@vertex
fn vs(@builtin(vertex_index) v: u32) -> @builtin(position) vec4f {
  let p = vec2f(f32((v << 1u) & 2u), f32(v & 2u));
  return vec4f(p * 2.0 - 1.0, 0.0, 1.0);
}

@fragment
fn down(@builtin(position) fc: vec4f) -> @location(0) vec4f {
  let last = vec2i(textureDimensions(src)) - 1;
  let b = vec2i(fc.xy) * 2;
  var t: array<vec4f, 4>;
  var pick = 0.0;
  for (var i = 0; i < 4; i++) {
    var s = textureLoad(src, min(b + vec2i(i & 1, i >> 1), last), 0);
    // A non-finite pixel would spread over the whole disc.
    if (!all(abs(s) < vec4f(1e30))) { s = vec4f(0.0); }
    t[i] = s;
    if (abs(s.a) > abs(pick)) { pick = s.a; }
  }
  var c = vec3f(0.0);
  var w = 0.0;
  for (var i = 0; i < 4; i++) {
    let k = 1.0 / (1.0 + abs(t[i].a - pick));
    c += t[i].rgb * k;
    w += k;
  }
  return vec4f(c / w, pick * 0.5);
}

@fragment
fn tiles(@builtin(position) fc: vec4f) -> @location(0) vec4f {
  let last = vec2i(textureDimensions(src)) - 1;
  let b = vec2i(fc.xy) * TILE;
  var m = 0.0;
  for (var y = 0; y < TILE; y++) {
    for (var x = 0; x < TILE; x++) {
      m = min(m, textureLoad(src, min(b + vec2i(x, y), last), 0).a);
    }
  }
  return vec4f(m, 0.0, 0.0, 1.0);
}

@fragment
fn gather(@builtin(position) fc: vec4f) -> @location(0) vec4f {
  let last = vec2i(textureDimensions(src)) - 1;
  let p = vec2i(fc.xy);
  let c = textureLoad(src, p, 0);
  // The largest CoC in half-resolution pixels: the near cap (twice the far limit; shade.wgsl), halved.
  let reach = frame.dof.y * frame.dof.z;
  if (reach < 0.5) { return vec4f(c.rgb, 0.0); }
  let r0 = abs(c.a);
  var col = c.rgb;
  if (r0 >= 0.5) {
    var tot = 1.0;
    // About two taps per (half-resolution) pixel of the disc.
    let n = clamp(i32(ceil(r0 * r0 * 2.0)), 6, OWN_TAPS);
    for (var i = 0; i < n; i++) {
      let r = sqrt((f32(i) + 0.5) / f32(n)) * r0;
      let o = vec2f(cos(f32(i) * GOLDEN), sin(f32(i) * GOLDEN)) * r;
      // The CoC from the nearest texel (filtering it would blend near and far into "in focus"); the
      // colour filtered, so a small disc does not come out blocky next to the full-resolution path.
      let q = textureLoad(src, clamp(p + vec2i(round(o)), vec2i(0), last), 0);
      let qc = textureSampleLevel(src, samp, (fc.xy + o) / vec2f(last + 1), 0.0).rgb;
      var size = abs(q.a);
      if (q.a > c.a) { size = min(size, r0 * 2.0); }
      let m = smoothstep(r - 0.5, r + 0.5, size);
      // A tap that does not reach adds the running mean, so it leaves the result unchanged.
      col += mix(col / tot, qc, m);
      tot += 1.0;
    }
    col /= tot;
  }
  // Only layers clearly in front, with a large blur (3 half-resolution px): a smaller one is within
  // reach of few taps, each of which would claim a large share of the centre.
  let front = min(c.a - 1.0, -3.0);
  let tile = vec2i(fc.xy) / TILE;
  let tlast = vec2i(textureDimensions(support)) - 1;
  var nearest = 0.0;
  for (var k = 0; k < 9; k++) {
    nearest = min(nearest, textureLoad(support, clamp(tile + vec2i(k % 3, k / 3) - 1, vec2i(0), tlast), 0).r);
  }
  if (nearest >= front) { return vec4f(col, 0.0); }
  // The 3 x 3 tiles cover at least one tile in every direction; a farther layer was not looked for.
  let span = min(min(reach, -nearest), f32(TILE));
  var nc = vec3f(0.0);
  var cover = 0.0;
  for (var i = 0; i < NEAR_TAPS; i++) {
    let r = sqrt((f32(i) + 0.5) / f32(NEAR_TAPS)) * span;
    let a = f32(i) * GOLDEN + 1.0;
    let q = textureLoad(src, clamp(p + vec2i(round(vec2f(cos(a), sin(a)) * r)), vec2i(0), last), 0);
    if (q.a < front) {
      let size = -q.a;
      let w = smoothstep(r - 0.5, r + 0.5, size) * min(span * span / (size * size), 16.0);
      nc += q.rgb * w;
      cover += w;
    }
  }
  if (cover <= 0.0) { return vec4f(col, 0.0); }
  let alpha = min(cover / f32(NEAR_TAPS), 1.0);
  return vec4f(mix(col, nc / cover, alpha), alpha);
}
