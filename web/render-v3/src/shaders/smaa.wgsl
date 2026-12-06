// SMAA 1x, the medium preset v2 uses (postprocessing's SMAAEffect defaults: colour edge detection,
// threshold 0.1, 8 search steps, no diagonal or corner detection). Ported from postprocessing's
// GLSL, which follows the reference implementation (Jimenez et al., 2012).
//
// Runs on the tone-mapped, display-space image. GL and WebGPU disagree on which way texture rows
// run; here everything (image, edges, weights) uses WebGPU's top-down rows, which only mirrors the
// image the algorithm sees. The lookup textures keep the GL orientation (see Post::set_smaa).
//
// Bindings: a = colour (edges, blend) or edges (weights); b = area texture (weights) or blend
// weights (blend); c = search texture (weights).

@group(0) @binding(0) var tex_a: texture_2d<f32>;
@group(0) @binding(1) var tex_b: texture_2d<f32>;
@group(0) @binding(2) var tex_c: texture_2d<f32>;
@group(0) @binding(3) var lin: sampler;
@group(0) @binding(4) var pnt: sampler;

const THRESHOLD: f32 = 0.1;
const LOCAL_CONTRAST: f32 = 2.0;
const STEPS: i32 = 8;
const AREA_MAX: f32 = 16.0;
const AREA_PIXEL: vec2f = vec2f(1.0 / 160.0, 1.0 / 560.0);
const SEARCH_SIZE: vec2f = vec2f(66.0, 33.0);
const SEARCH_PACKED: vec2f = vec2f(64.0, 16.0);

@vertex
fn vs(@builtin(vertex_index) v: u32) -> @builtin(position) vec4f {
  let p = vec2f(f32((v << 1u) & 2u), f32(v & 2u));
  return vec4f(p * 2.0 - 1.0, 0.0, 1.0);
}

fn color_at(p: vec2i) -> vec3f {
  let m = vec2i(textureDimensions(tex_a)) - 1;
  return textureLoad(tex_a, clamp(p, vec2i(0), m), 0).rgb;
}

fn maxc(v: vec3f) -> f32 { return max(max(v.r, v.g), v.b); }

// Pass 1: edges (r: left edge, g: top edge) where neighbouring colours differ.
@fragment
fn edges(@builtin(position) fc: vec4f) -> @location(0) vec4f {
  let p = vec2i(fc.xy);
  let c = color_at(p);
  let cl = color_at(p + vec2i(-1, 0));
  let ct = color_at(p + vec2i(0, -1));
  var delta = vec4f(maxc(abs(c - cl)), maxc(abs(c - ct)), 0.0, 0.0);
  var e = step(vec2f(THRESHOLD), delta.xy);
  if (e.x + e.y == 0.0) { discard; }
  delta.z = maxc(abs(c - color_at(p + vec2i(1, 0))));
  delta.w = maxc(abs(c - color_at(p + vec2i(0, 1))));
  var md = max(delta.xy, delta.zw);
  // (Colour mode compares the centre with the far neighbours, as the reference does.)
  delta.z = maxc(abs(c - color_at(p + vec2i(-2, 0))));
  delta.w = maxc(abs(c - color_at(p + vec2i(0, -2))));
  md = max(md, delta.zw);
  let fd = max(md.x, md.y);
  // Local contrast adaptation: drop edges much weaker than a neighbouring one.
  e *= step(vec2f(fd), LOCAL_CONTRAST * delta.xy);
  return vec4f(e, 0.0, 1.0);
}

fn edge_rg(uv: vec2f) -> vec2f { return textureSampleLevel(tex_a, lin, uv, 0.0).rg; }

fn search_length(e: vec2f, offset: f32) -> f32 {
  var scale = SEARCH_SIZE * vec2f(0.5, -1.0);
  var bias = SEARCH_SIZE * vec2f(offset, 1.0);
  scale += vec2f(-1.0, 1.0);
  bias += vec2f(0.5, -0.5);
  scale /= SEARCH_PACKED;
  bias /= SEARCH_PACKED;
  return textureSampleLevel(tex_c, pnt, scale * e + bias, 0.0).r;
}

fn rnd(v: vec2f) -> vec2f { return floor(v + 0.5); }

fn search_x_left(tc0: vec2f, end: f32, t: vec2f) -> f32 {
  var tc = tc0;
  var e = vec2f(0.0, 1.0);
  for (var i = 0; i < STEPS; i++) {
    if (!(tc.x > end && e.g > 0.8281 && e.r == 0.0)) { break; }
    e = edge_rg(tc);
    tc += vec2f(-2.0, 0.0) * t;
  }
  let offset = -(255.0 / 127.0) * search_length(e, 0.0) + 3.25;
  return t.x * offset + tc.x;
}

fn search_x_right(tc0: vec2f, end: f32, t: vec2f) -> f32 {
  var tc = tc0;
  var e = vec2f(0.0, 1.0);
  for (var i = 0; i < STEPS; i++) {
    if (!(tc.x < end && e.g > 0.8281 && e.r == 0.0)) { break; }
    e = edge_rg(tc);
    tc += vec2f(2.0, 0.0) * t;
  }
  let offset = -(255.0 / 127.0) * search_length(e, 0.5) + 3.25;
  return -t.x * offset + tc.x;
}

fn search_y_up(tc0: vec2f, end: f32, t: vec2f) -> f32 {
  var tc = tc0;
  var e = vec2f(1.0, 0.0);
  for (var i = 0; i < STEPS; i++) {
    if (!(tc.y > end && e.r > 0.8281 && e.g == 0.0)) { break; }
    e = edge_rg(tc);
    tc -= vec2f(0.0, 2.0) * t;
  }
  let offset = -(255.0 / 127.0) * search_length(e.gr, 0.0) + 3.25;
  return t.y * offset + tc.y;
}

fn search_y_down(tc0: vec2f, end: f32, t: vec2f) -> f32 {
  var tc = tc0;
  var e = vec2f(1.0, 0.0);
  for (var i = 0; i < STEPS; i++) {
    if (!(tc.y < end && e.r > 0.8281 && e.g == 0.0)) { break; }
    e = edge_rg(tc);
    tc += vec2f(0.0, 2.0) * t;
  }
  let offset = -(255.0 / 127.0) * search_length(e.gr, 0.5) + 3.25;
  return -t.y * offset + tc.y;
}

fn area(dist: vec2f, e1: f32, e2: f32) -> vec2f {
  var tc = AREA_MAX * rnd(4.0 * vec2f(e1, e2)) + dist;
  tc = AREA_PIXEL * tc + 0.5 * AREA_PIXEL;
  return textureSampleLevel(tex_b, lin, tc, 0.0).rg;
}

// Pass 2: blending weights from the length of each edge run and the crossing edges at its ends.
@fragment
fn weights(@builtin(position) fc: vec4f) -> @location(0) vec4f {
  let res = vec2f(textureDimensions(tex_a));
  let t = 1.0 / res;
  let uv = fc.xy * t;
  let o0 = uv.xyxy + t.xyxy * vec4f(-0.25, -0.125, 1.25, -0.125);
  let o1 = uv.xyxy + t.xyxy * vec4f(-0.125, -0.25, -0.125, 1.25);
  let o2 = vec4f(o0.xz, o1.yw) + vec4f(-2.0, 2.0, -2.0, 2.0) * t.xxyy * f32(STEPS);
  var w = vec4f(0.0);
  let e = edge_rg(uv);
  if (e.g > 0.0) {
    // Edge at the top: search left and right along it.
    let coords = vec3f(search_x_left(o0.xy, o2.x, t), o1.y, search_x_right(o0.zw, o2.y, t));
    let e1 = edge_rg(coords.xy).r;
    let d = rnd(res.xx * vec2f(coords.x, coords.z) - fc.xx);
    let e2 = edge_rg(coords.zy + vec2f(t.x, 0.0)).r;
    w = vec4f(area(sqrt(abs(d)), e1, e2), w.zw);
  }
  if (e.r > 0.0) {
    // Edge at the left: search up and down along it.
    let coords = vec3f(o0.x, search_y_up(o1.xy, o2.z, t), search_y_down(o1.zw, o2.w, t));
    let e1 = edge_rg(coords.xy).g;
    let d = rnd(res.yy * vec2f(coords.y, coords.z) - fc.yy);
    let e2 = edge_rg(coords.xz + vec2f(0.0, t.y)).g;
    w = vec4f(w.xy, area(sqrt(abs(d)), e1, e2));
  }
  return w;
}

// Pass 3: blend each pixel with its neighbours by the weights of the edges around it.
@fragment
fn blend(@builtin(position) fc: vec4f) -> @location(0) vec4f {
  let t = 1.0 / vec2f(textureDimensions(tex_a));
  let uv = fc.xy * t;
  var a: vec4f;
  a.x = textureSampleLevel(tex_b, lin, uv + vec2f(t.x, 0.0), 0.0).a;
  a.y = textureSampleLevel(tex_b, lin, uv + vec2f(0.0, t.y), 0.0).g;
  let rb = textureSampleLevel(tex_b, lin, uv, 0.0).rb;
  a.w = rb.x;
  a.z = rb.y;
  var color = textureSampleLevel(tex_a, lin, uv, 0.0);
  if (dot(a, vec4f(1.0)) >= 1e-5) {
    let h = max(a.x, a.z) > max(a.y, a.w);
    var off = vec4f(0.0, a.y, 0.0, a.w);
    var bw = a.yw;
    if (h) { off = vec4f(a.x, 0.0, a.z, 0.0); bw = a.xz; }
    bw /= dot(bw, vec2f(1.0));
    let bc = off * vec4f(t, -t) + uv.xyxy;
    color = bw.x * textureSampleLevel(tex_a, lin, bc.xy, 0.0) + bw.y * textureSampleLevel(tex_a, lin, bc.zw, 0.0);
  }
  return vec4f(color.rgb, 1.0);
}
