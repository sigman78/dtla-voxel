// Deferred shading from the visibility buffer: one full-screen pass shades every pixel once.
// Ported from the v2 visibility buffer (web/src/v2/visibility.ts) and the voxel surface
// (web/src/voxelMaterial.ts). Pixels without geometry draw the sky (web/src/sky.ts).
//
// Derivatives: hardware derivatives are used inside one plane; 2x2 blocks that straddle planes,
// palette entries or the sky take an analytic isotropic footprint (as v2 does). WGSL's uniformity
// analysis cannot see that, so it is switched off for this module.
diagnostic(off, derivative_uniformity);

@group(0) @binding(0) var<uniform> frame: Frame;
@group(0) @binding(1) var<storage, read> pool: array<vec4u>;
@group(0) @binding(2) var<storage, read> clusters: array<vec4u>;
@group(0) @binding(3) var<storage, read> visible: array<vec2u>;
@group(0) @binding(4) var<storage, read> tiles: array<vec4u>;
@group(0) @binding(5) var<storage, read> palette: array<u32>;
@group(0) @binding(6) var vis_tex: texture_2d<u32>;
@group(0) @binding(7) var lamp_tex: texture_2d<f32>;
@group(0) @binding(8) var ridge_tex: texture_2d<f32>;
@group(0) @binding(9) var samp_clamp: sampler;
@group(0) @binding(10) var samp_repeat: sampler;
@group(0) @binding(11) var light_tex: texture_2d<f32>; // ray traced: r sun visibility, g ambient occlusion, b plane key

// Material ids (meta.palette[i][3]); see MAT in voxelMaterial.ts.
const M_WALL: u32 = 1u; const M_GLASS: u32 = 2u; const M_LEAF: u32 = 3u; const M_WATER: u32 = 4u;
const M_LAMP: u32 = 5u; const M_METAL: u32 = 6u; const M_GRASS: u32 = 8u; const M_MARK: u32 = 9u;
const M_SOIL: u32 = 10u; const M_CAR: u32 = 11u; const M_CONCRETE: u32 = 13u; const M_BRONZE: u32 = 15u;
const M_SIGN: u32 = 16u; const M_SIGNBAND: u32 = 18u; const M_RIBBON: u32 = 19u; const M_CLASSIC: u32 = 20u;
const M_WINDOW: u32 = 21u; const M_STUCCO: u32 = 22u; const M_CITY_HALL: u32 = 23u; const M_BROAD: u32 = 24u;
const M_DISNEY: u32 = 25u; const M_MISSION: u32 = 26u; const M_US_BANK: u32 = 27u; const M_WILSHIRE: u32 = 28u;
const M_DISNEY_GLASS: u32 = 29u;

var<private> straddle: bool;
var<private> footprint: f32;
var<private> g_emissive: vec3f;
var<private> g_rough: f32;
var<private> g_metal: f32;

fn gmod(x: f32, y: f32) -> f32 { return x - y * floor(x / y); }
fn gmod2(x: vec2f, y: vec2f) -> vec2f { return x - y * floor(x / y); }
fn hash13(q: vec3f) -> f32 { var p = fract(q * 0.1031); p += dot(p, p.zyx + 31.32); return fract((p.x + p.y) * p.z); }
fn hash12(p: vec2f) -> f32 { var p3 = fract(vec3f(p.xyx) * 0.1031); p3 += dot(p3, p3.yzx + 33.33); return fract((p3.x + p3.y) * p3.z); }

// Hardware derivative unless the 2x2 block mixes surfaces (then the analytic pixel footprint).
fn vfw(x: f32) -> f32 { return select(fwidth(x), footprint, straddle); }
fn vfw2(x: vec2f) -> vec2f { return select(fwidth(x), vec2f(footprint), straddle); }

// Analytic coverage of a repeated rectangle; fade to its area average when subpixel.
fn facade_box(p: vec2f, period: vec2f, lo: vec2f, hi: vec2f) -> f32 {
  let fw = max(vfw2(p), vec2f(0.0001));
  let q = gmod2(p, period);
  let coverage = smoothstep(lo - fw, lo + fw, q) * (vec2f(1.0) - smoothstep(hi - fw, hi + fw, q));
  let average = (hi.x - lo.x) * (hi.y - lo.y) / (period.x * period.y);
  return mix(coverage.x * coverage.y, average, smoothstep(0.3, 1.0, max(fw.x / period.x, fw.y / period.y)));
}

fn room_light(cell: vec3f, room: vec2f, cool: f32) -> vec3f {
  let lit = frame.sun_color.w;
  let habit = 0.55 + 0.9 * hash12(floor(cell.xz / 24.0) + 0.37);
  if (hash12(room) >= lit * habit) { return vec3f(0.0); }
  let r = hash12(room + 7.1);
  var c: vec3f;
  if (hash12(room + 2.9) < cool) { c = mix(vec3f(0.84, 0.92, 1.0), vec3f(0.96, 0.97, 0.95), r); }
  else { c = mix(vec3f(1.0, 0.6, 0.3), vec3f(1.0, 0.75, 0.48), r); }
  return c * (0.55 + 0.35 * hash12(room + 3.3));
}

fn landmark_crown(i: u32) -> f32 { return frame.crown[i / 4u][i % 4u]; }
fn landmark_spire(i: u32) -> f32 { return frame.spire[i / 4u][i % 4u]; }

// The voxel surface: colour, roughness, metalness and emission per material id.
fn surface(vox: vec3f, vn: vec3f, facade_n: vec3f, gz: f32, pe: vec4f, m: u32) -> vec3f {
  let night = frame.sun_dir.w;
  let base = pow(pe.rgb, vec3f(2.2));
  let cell = floor(vox - vn * 0.5 + 1e-3);
  let lvl = cell.y - gz;
  let vert = abs(vn.y) < 0.5;
  let xface = abs(vn.x) > 0.5;
  let u = select(cell.x, cell.z, xface);
  let wpos = select(cell.z, cell.x, xface);
  let h = hash13(cell);
  g_emissive = vec3f(0.0); g_rough = 0.88; g_metal = 0.0;
  var col = base * (0.97 + 0.06 * h);
  let shop_lvl = lvl > 0.5 && lvl < 3.5;
  if (m == M_WALL) {
    if (vert) {
      let along = select(vox.x, vox.z, xface);
      let up = vox.y - gz;
      let fy = max(vfw(up), 0.0001);
      let shop = smoothstep(1.0 - fy, 1.0 + fy, up) * (1.0 - smoothstep(4.0 - fy, 4.0 + fy, up));
      let upper_win = facade_box(vec2f(along + 0.5, vox.y - 0.5), vec2f(2.0, 3.0), vec2f(0.5), vec2f(1.5, 2.5));
      let shop_win = facade_box(vec2f(along - 0.5, 1.5), vec2f(5.0, 3.0), vec2f(0.5, 0.0), vec2f(4.5, 3.0));
      let win = mix(upper_win, shop_win, shop);
      let glass = mix(base * 0.42, vec3f(0.10, 0.13, 0.17), 0.55) + 0.025 * h;
      col = mix(col, glass, win);
      g_rough = mix(g_rough, 0.12, win); g_metal = 0.6 * win;
      let room = vec2f(floor(along / 4.0) + wpos * 17.31 + vn.x * 3.1, floor(vox.y / 3.0) + vn.z * 5.7);
      var shop_light = vec3f(0.0);
      if (hash12(vec2f(floor(along / 6.0), wpos * 3.7)) < 0.8) { shop_light = vec3f(1.0, 0.78, 0.52) * 1.5; }
      g_emissive = mix(room_light(cell, room, 0.15), shop_light, shop) * win * night;
    }
  } else if (m == M_CONCRETE) {
    if (vert) {
      let shop = lvl < 4.0 && lvl >= 1.0;
      if (shop && gmod(u, 4.0) > 0.5) {
        col = mix(base * 0.42, vec3f(0.10, 0.13, 0.17), 0.55) + 0.025 * h;
        g_rough = 0.12; g_metal = 0.6;
        if (hash12(vec2f(floor(u / 6.0), wpos * 3.7)) < 0.8) { g_emissive = vec3f(1.0, 0.78, 0.52) * 1.5 * night; }
      }
    }
  } else if (m >= M_CITY_HALL && m <= M_WILSHIRE) {
    let li = m - M_CITY_HALL;
    let fr = frame.landmarks[li];
    let axis = vec2f(cos(fr.w), sin(fr.w));
    let cross_axis = vec2f(-axis.y, axis.x);
    let delta = vox.xz - fr.xz;
    let local = vec2f(dot(delta, axis), dot(delta, cross_axis));
    let across = abs(dot(facade_n.xz, axis)) > abs(dot(facade_n.xz, cross_axis));
    let along = select(local.x, local.y, across);
    let depth = select(local.y, local.x, across);
    let side = select(2.0, 1.0, across) * select(1.0, -1.0, depth < 0.0);
    let up = vox.y - fr.y;
    let p = vec2f(along, up);
    var room = vec2f(floor(along / 3.6) + side * 137.31, floor(up / 4.0));
    var opening = 0.0;
    var broad_eye = 0.0;
    var glazing = vec3f(0.055, 0.075, 0.09);
    col = base * (0.985 + 0.03 * h);
    if (m == M_WILSHIRE && up >= landmark_spire(li)) {
      col = vec3f(0.28, 0.31, 0.33) * (0.985 + 0.03 * h);
      g_rough = 0.5; g_metal = 0.45;
    } else if (m == M_DISNEY) {
      g_rough = 0.38; g_metal = 0.72;
      if (vert) {
        let panel = facade_box(p, vec2f(3.0, 5.0), vec2f(0.025), vec2f(2.975, 4.975));
        col *= mix(0.87, 1.0, panel);
      }
      let lit_face = 0.65 + 0.35 * max(0.0, dot(normalize(facade_n), normalize(vec3f(-0.4, 0.7, 0.6))));
      let steel_wash = (0.12 + 0.22 * exp(-max(up, 0.0) / 38.0)) * lit_face;
      g_emissive = base * (vec3f(0.9, 0.94, 1.0) * steel_wash + vec3f(1.0, 0.77, 0.53) * 0.07 * exp(-max(up, 0.0) / 12.0)) * night;
    } else if (vert) {
      if (m == M_CITY_HALL) {
        let crown = 1.0 - step(landmark_crown(li), up);
        opening = facade_box(p, vec2f(3.6, 4.2), vec2f(1.12, 0.95), vec2f(2.48, 3.65)) * crown;
        let pier = facade_box(p, vec2f(3.6, 4.2), vec2f(0.10, 0.0), vec2f(0.38, 4.2)) * crown;
        col *= 1.0 - 0.065 * pier;
        room.y = floor(up / 4.2);
        g_rough = 0.9;
      } else if (m == M_BROAD) {
        let veil_along = select(p.x, -p.x, across);
        let front = select(0.0, 1.0, across && depth > 0.0);
        var eye = vec2f((veil_along + 4.8) / 5.8, (up - 11.5) / 4.5);
        eye.y += 0.10 * eye.x;
        let eye_radius = length(eye);
        let depression = (1.0 - smoothstep(0.35, 1.35, eye_radius)) * front;
        let warped = vec2f(veil_along, up) + eye * vec2f(1.4, 1.1) * depression;
        let lattice = vec2f(warped.x / 1.55 - 1.5 * warped.y / 1.45, warped.y / 1.45);
        let q = fract(lattice) - 0.5;
        let sx = q.x / 0.30; let sy = q.y / 0.49;
        let scoop_edge = sx * sx + sy * sy;
        let tx = q.x / 0.14; let ty = (q.y - 0.05) / 0.37;
        let throat_edge = tx * tx + ty * ty;
        let scoop_aa = max(vfw(scoop_edge), 0.001);
        let throat_aa = max(vfw(throat_edge), 0.001);
        let lw = vfw2(lattice);
        let fade = smoothstep(0.3, 0.85, max(lw.x, lw.y));
        let scoop = (1.0 - smoothstep(1.0 - scoop_aa, 1.0 + scoop_aa, scoop_edge)) * (1.0 - fade);
        opening = mix(1.0 - smoothstep(1.0 - throat_aa, 1.0 + throat_aa, throat_edge), 0.16, fade);
        let bowl_shade = mix(0.08, 0.48, smoothstep(-0.3, 0.35, q.x));
        col *= mix(1.0 - scoop * bowl_shade, 0.94, fade);
        col *= 1.0 - depression * (0.32 + 0.28 * smoothstep(-0.4, 0.6, eye.y));
        let eye_aa = max(vfw(eye_radius), 0.012);
        broad_eye = (1.0 - smoothstep(0.53 - eye_aa, 0.53 + eye_aa, eye_radius)) * front;
        let mullion = 1.0 - smoothstep(0.03, 0.075, abs(eye.x + 0.09 * eye.y));
        opening = mix(opening, 0.98 - 0.12 * mullion, broad_eye);
        glazing = vec3f(0.075, 0.085, 0.088);
        g_rough = 0.94;
      } else if (m == M_MISSION) {
        let q = gmod2(p, vec2f(6.0, 7.0));
        let fw = max(vfw2(p), vec2f(0.001));
        let arch_top = 4.35 + sqrt(max(0.0, 1.1 * 1.1 - (q.x - 3.0) * (q.x - 3.0)));
        opening = facade_box(p, vec2f(6.0, 7.0), vec2f(1.9, 1.0), vec2f(4.1, 5.45));
        opening *= 1.0 - smoothstep(arch_top - fw.y, arch_top + fw.y, q.y);
        let fade = smoothstep(0.5, 1.6, max(fw.x, fw.y));
        opening = mix(opening, 0.22, fade);
        room = vec2f(floor(along / 6.0) + side * 137.31, floor(up / 7.0));
        glazing = vec3f(0.065, 0.052, 0.037);
        g_rough = 0.96;
      } else if (m == M_US_BANK) {
        opening = facade_box(p, vec2f(2.8, 4.0), vec2f(0.45, 0.32), vec2f(2.35, 3.82));
        glazing = mix(base * 0.30, vec3f(0.10, 0.16, 0.19), 0.7);
        room.x = floor(along / 2.8) + side * 137.31;
        g_rough = 0.72;
      } else {
        opening = facade_box(p, vec2f(1.55, 4.1), vec2f(0.055, 0.32), vec2f(1.495, 4.00));
        glazing = mix(base * 0.65, vec3f(0.08, 0.15, 0.21), 0.5);
        col = base * 0.65;
        room = vec2f(floor(along / 4.65) + side * 137.31, floor(up / 4.1));
        g_rough = 0.5;
      }
      col = mix(col, glazing, opening);
      g_rough = mix(g_rough, select(0.20, 0.65, m == M_BROAD), opening);
      g_metal = opening * select(0.38, 0.08, m == M_BROAD);
      if (m == M_BROAD) {
        let wash = 0.22 + 0.50 * exp(-max(up, 0.0) / 26.0);
        let gallery = smoothstep(11.0, 14.0, up) * (1.0 - smoothstep(20.0, 23.0, up));
        g_emissive = (col * vec3f(1.0, 0.98, 0.93) * wash + vec3f(0.92, 0.95, 1.0) * (0.018 + 0.15 * gallery) * opening) * night;
        g_emissive += vec3f(1.0, 0.91, 0.77) * broad_eye * 0.09 * night;
      } else {
        let strength = select(0.65, 0.4, m == M_MISSION);
        g_emissive = room_light(fr.xyz, room, select(0.15, 0.6, m >= M_US_BANK)) * opening * night * strength;
      }
    }
  } else if (m == M_STUCCO) {
    g_rough = 0.96;
    col = base * (0.95 + 0.07 * h);
    if (vert) {
      let along = select(vox.x, vox.z, xface);
      let up = vox.y - gz;
      let p = vec2f(along, up);
      let fw = max(vfw2(p), vec2f(1e-4));
      let ground = up < 3.5;
      let period = vec2f(3.0, 3.5);
      let lo = select(vec2f(0.7, 0.9), vec2f(0.35, 0.35), ground);
      let hi = select(vec2f(2.3, 3.2), vec2f(2.65, 2.9), ground);
      let q = gmod2(p, period);
      let inside = smoothstep(lo - fw, lo + fw, q) * (vec2f(1.0) - smoothstep(hi - fw, hi + fw, q));
      let far = smoothstep(0.35, 1.1, max(fw.x, fw.y));
      let win = mix(inside.x * inside.y, select(0.35, 0.55, ground), far);
      let reveal = (step(hi.y - 0.28, q.y) + step(q.x, lo.x + 0.18) * 0.6) * (1.0 - far);
      let sill = (1.0 - far) * step(lo.y - 0.12, q.y) * step(q.y, lo.y) * step(lo.x - 0.1, q.x) * step(q.x, hi.x + 0.1);
      let glass = mix(base * 0.3, vec3f(0.07, 0.09, 0.12), 0.65) * (1.0 - 0.45 * min(reveal, 1.0));
      col = mix(col * (1.0 + 0.12 * sill), glass, win);
      g_rough = mix(g_rough, 0.2, win); g_metal = 0.45 * win;
      let room = vec2f(floor(along / 3.0) + wpos * 17.31 + vn.x * 3.1, floor(up / 3.5) + vn.z * 5.7);
      var light: vec3f;
      if (ground) { light = select(vec3f(0.0), vec3f(1.0, 0.76, 0.5) * 1.3, hash12(room + 1.7) < 0.7); }
      else { light = room_light(cell, room, 0.1); }
      g_emissive = light * win * (1.0 - 0.5 * min(reveal, 1.0)) * night;
    }
  } else if (m == M_DISNEY_GLASS) {
    col = base * (0.72 + 0.04 * h);
    g_rough = 0.16; g_metal = 0.22;
    g_emissive = vec3f(1.0, 0.68, 0.36) * 0.8 * night;
  } else if (m == M_GLASS) {
    if (vert) {
      if (gmod(lvl, 4.0) < 0.5) { col = base * 0.55 + 0.04; g_rough = 0.5; }
      else {
        col = base * (0.8 + 0.12 * step(0.5, gmod(u, 2.0)));
        g_rough = 0.08; g_metal = mix(0.35, 0.6, night);
        let zone = vec2f(floor(u / 6.0) + wpos * 13.7 + vn.x * 2.3, floor(lvl / 4.0) + vn.z * 4.1);
        if (shop_lvl && lvl < 4.0) { g_emissive = vec3f(1.0, 0.84, 0.64) * 1.3 * night; }
        else { g_emissive = room_light(cell, zone, 0.6) * 1.2 * night; }
      }
    } else { g_rough = 0.3; g_metal = 0.4; }
  } else if (m == M_CLASSIC) {
    g_rough = 0.8;
    if (vert && lvl < 7.5) { col *= select(1.0, 0.9, gmod(lvl, 2.0) < 1.0); }
  } else if (m == M_RIBBON) {
    g_rough = 0.75; g_metal = 0.0;
    if (vert) {
      let win = facade_box(vec2f(1.0, vox.y - 0.8), vec2f(2.0, 4.0), vec2f(0.0, 0.8), vec2f(2.0, 3.2));
      let glass = mix(base * 0.4, vec3f(0.12, 0.16, 0.2), 0.6) + 0.02 * h;
      col = mix(col, glass, win);
      g_rough = mix(g_rough, 0.08, win); g_metal = 0.55 * win;
      let zone = vec2f(floor(u / 12.0) + wpos * 13.7 + vn.x * 2.3, floor(vox.y / 4.0) + vn.z * 4.1);
      g_emissive = room_light(cell, zone, 0.5) * win * night;
    }
  } else if (m == M_WINDOW) {
    g_rough = 0.15; g_metal = 0.35;
    col *= 0.6;
    g_emissive = room_light(cell, floor(cell.xz / 2.0) + floor(cell.y / 2.0) * 7.3, 0.3) * night;
  } else if (m == M_LEAF) {
    col = base * vec3f(0.97, 0.97, 0.86) * (0.8 + 0.35 * h); g_rough = 0.95;
  } else if (m == M_GRASS) {
    col = base * (0.88 + 0.2 * h); g_rough = 1.0;
  } else if (m == M_WATER) {
    let time = frame.cam.w;
    let r = sin(cell.x * 0.9 + time * 1.3) * sin(cell.z * 1.1 - time) * 0.5 + 0.5;
    col = mix(vec3f(0.07, 0.12, 0.095), vec3f(0.15, 0.22, 0.17), r * r) * (0.94 + 0.12 * h); g_rough = 0.22; g_metal = 0.12;
    let v = normalize(frame.cam.xyz - vox);
    var fres = 1.0 - clamp(dot(vn, v), 0.0, 1.0); fres *= fres; fres *= fres;
    col = mix(col, frame.horizon.rgb * 0.7, clamp(0.05 + 0.3 * fres, 0.0, 0.3));
    if (vn.y > 0.5 && hash12(cell.xz * 0.37 + floor(time * 1.7 + h * 9.0)) < 0.004) { col += vec3f(0.3, 0.32, 0.26) * (1.0 - night) * (1.0 - night); }
  } else if (m == M_LAMP) {
    col = base; g_emissive = vec3f(1.0, 0.8, 0.55) * (0.15 + 3.2 * night);
  } else if (m == M_METAL) {
    g_rough = 0.4; g_metal = 0.5;
    if (base.r > 0.3 && base.r > base.b * 2.0) { g_emissive = base * 1.2 * night; }
  } else if (m == M_SOIL) {
    col = base * select(1.0, 0.82, gmod(cell.y, 5.0) < 1.0) * (0.9 + 0.2 * h); g_rough = 1.0;
  } else if (m == M_CAR) {
    g_rough = 0.25; g_metal = 0.3;
    if (night > 0.0 && vert && lvl < 1.0) {
      g_emissive = mix(vec3f(1.0, 0.12, 0.08), vec3f(1.0, 0.95, 0.85), step(0.5, h)) * 1.4 * night * step(0.55, fract(h * 7.0));
    }
  } else if (m == M_BRONZE) {
    if (vert) {
      if (gmod(lvl, 4.0) < 0.5) { col = vec3f(0.025, 0.024, 0.022); g_rough = 0.5; }
      else if (gmod(u, 3.0) < 0.5) {
        col = vec3f(0.16, 0.12, 0.065); g_rough = 0.55; g_metal = 0.25;
        g_emissive = vec3f(1.0, 0.75, 0.4) * 0.35 * night;
      } else {
        col = base * 0.6; g_rough = 0.06; g_metal = 0.5;
        if (hash12(vec2f(floor(u / 2.0) + cell.x * 0.17, floor(lvl / 4.0))) > 0.6) { g_emissive = vec3f(1.0, 0.85, 0.6) * 0.5 * night; }
      }
    }
  } else if (m == M_SIGNBAND) {
    col = base; g_rough = 0.35; g_metal = 0.7;
  } else if (m == M_SIGN) {
    col = base; g_rough = 0.3; g_metal = 0.6;
    g_emissive = base * (0.15 + 2.2 * night);
  } else if (m == M_MARK) {
    col = base * (0.95 + 0.05 * h);
  }
  if (night > 0.0) {
    let lm = textureSampleLevel(lamp_tex, samp_clamp, vox.xz / frame.misc.yz, 0.0).rgb;
    let fall = clamp(1.0 - (vox.y - gz) / 16.0, 0.0, 1.0);
    var under = 1.0;
    if (m == M_LEAF) { under = select(1.7, 2.6, vn.y < -0.5); }
    if (m == M_WATER) { g_emissive += lm * vec3f(1.0, 0.72, 0.42) * fall * night * 0.45; }
    else { g_emissive += col * lm * fall * night * 2.2 * under; }
  }
  if (m != M_LAMP && m != M_SIGN) {
    col *= mix(1.0, frame.hemi_ground.w, smoothstep(0.2, 0.6, dot(col, vec3f(0.2126, 0.7152, 0.0722))));
  }
  return col;
}

// ---- sky (web/src/sky.ts) ----
fn sky_hash(q: vec3f) -> f32 { var p = fract(q * 0.3183099 + 0.1); p *= 17.0; return fract(p.x * p.y * p.z * (p.x + p.y + p.z)); }
fn h2(p: vec2f) -> f32 { return fract(sin(dot(p, vec2f(127.1, 311.7))) * 43758.5453); }
fn noise(p: vec2f) -> f32 {
  let i = floor(p); var f = fract(p); f = f * f * (3.0 - 2.0 * f);
  return mix(mix(h2(i), h2(i + vec2f(1.0, 0.0)), f.x), mix(h2(i + vec2f(0.0, 1.0)), h2(i + vec2f(1.0, 1.0)), f.x), f.y);
}
fn fbm(q: vec2f) -> f32 {
  var p = q; var a = 0.5; var s = 0.0;
  for (var i = 0; i < 5; i++) { s += a * noise(p); p = p * 2.03 + 3.1; a *= 0.5; }
  return s;
}

// The sky's colour without sun disc, clouds or mountains (reflections and ambient light).
fn sky_base(d: vec3f) -> vec3f {
  let h = d.y; let hp = max(h, 0.0);
  let golden = frame.sky_top.w;
  let sh = normalize(frame.sky_sun_dir.xz + 1e-5); let dh = normalize(d.xz + 1e-5);
  let toward = pow(max(dot(sh, dh), 0.0), 2.0);
  var col = mix(mix(frame.sky_horizon.rgb, frame.sky_warm.rgb, golden * (0.3 + 0.7 * toward)), frame.sky_mid.rgb, smoothstep(0.0, 0.2, h));
  col = mix(col, frame.sky_top.rgb, smoothstep(0.12, 0.75, h));
  col = mix(col, frame.sky_haze.rgb, exp(-hp * 12.0) * 0.6);
  let tw = pow(max(dot(normalize(frame.sky_true_sun.xz + 1e-5), dh), 0.0), 3.0);
  col += frame.sky_afterglow.rgb * tw * exp(-hp * 10.0);
  col += frame.sky_dusk.rgb * exp(-abs(h - 0.14) * 7.0) * (0.45 + 0.55 * tw);
  col += frame.sky_city.rgb * exp(-hp * 16.0);
  col = mix(col, frame.sky_ground.rgb, smoothstep(0.0, -0.25, h));
  return col;
}

fn sky(d: vec3f, ridge_aa: f32) -> vec3f {
  let h = d.y; let hp = max(h, 0.0);
  let golden = frame.sky_top.w; let deep = frame.sky_mid.w; let night = frame.sun_dir.w;
  let dh = normalize(d.xz + 1e-5);
  let tw = pow(max(dot(normalize(frame.sky_true_sun.xz + 1e-5), dh), 0.0), 3.0);
  var col = sky_base(d);
  let atmosphere = col;
  var mountain = 0.0;
  let eye = frame.misc.w;
  if (frame.sky_horizon.w > 0.0 && h > -0.08 && h < 0.18) {
    let bearing = atan2(d.x, -d.z) - frame.horizon.w;
    let row = (clamp(eye / 500.0, 0.0, 7.0) + 0.5) / 8.0;
    let ridge = textureSampleLevel(ridge_tex, samp_repeat, vec2f(bearing / 6.28318530718 + 0.5 / 2048.0, row), 0.0);
    let elevation = dot(ridge.ba, vec2f(256.0, 1.0)) / 257.0 * 4095.0;
    let slope = dot(ridge.rg, vec2f(256.0, 1.0)) / 257.0 * 0.4 - 0.25;
    let top = slope / sqrt(1.0 + slope * slope);
    let base = -eye / 40000.0;
    mountain = (1.0 - smoothstep(top - ridge_aa, top + ridge_aa, h))
      * smoothstep(base - 0.012, base + 0.025, h)
      * smoothstep(-0.08, -0.06, h)
      * (1.0 - smoothstep(3000.0, 3500.0, eye))
      * smoothstep(150.0, 650.0, elevation) * frame.sky_horizon.w;
    var tint = mix(vec3f(0.19, 0.25, 0.33), vec3f(0.23, 0.17, 0.25), golden);
    tint = mix(tint, vec3f(0.025, 0.025, 0.055), night);
    let contrast = mix(0.19, 0.24, golden) * mix(1.0, 0.55, deep);
    col = mix(col, mix(atmosphere, tint, contrast), mountain);
  }
  let s = max(dot(d, frame.sky_sun_dir.xyz), 0.0);
  col += frame.sky_sun_col.rgb * (pow(s, 600.0) * 6.0 * (1.0 - mountain) + pow(s, 12.0) * 0.4 + pow(s, 3.0) * 0.14) * (1.0 - night);
  if (h > 0.02) {
    let uv = d.xz / (h + 0.12) * 1.4;
    let f = fbm(uv * vec2f(0.55, 2.4) + vec2f(3.7, 1.2));
    let cov = smoothstep(0.6, 0.86, f) * smoothstep(0.04, 0.3, h) * 0.6;
    let under = 1.0 - smoothstep(0.02, 0.5, h);
    let cl = mix(frame.cloud_dark.rgb, frame.cloud_lit.rgb, clamp(0.35 + 0.65 * under, 0.0, 1.0)) + frame.sky_afterglow.rgb * tw * 0.8 + frame.sky_dusk.rgb * 0.5;
    col = mix(col, cl, cov * (1.0 - mountain));
    if (deep > 0.01) {
      col += vec3f(step(0.998, sky_hash(floor(d * 380.0)))) * deep * 0.12 * smoothstep(0.15, 0.5, h) * (1.0 - cov) * (1.0 - mountain);
    }
  }
  return col;
}

// ---- lighting (three.js MeshStandardMaterial, physical) ----
// Depth-of-field radius (px) at a view distance, for the post passes. Lens (dof.w = 1): a thin
// lens's circle of confusion, proportional to 1 - focus / distance, less an in-focus band of 0.12
// (as v2 keeps the subject's whole plane sharp: a tower's top as much as its base); signed,
// negative in front of the focus, from the far limit (strength x dof.z) to twice that in front.
// Otherwise v2's DepthBlur (web/src/post.ts): by how far, in ratio, the distance is from the focus.
fn blur_px(d: f32) -> f32 {
  if (frame.dof.y <= 0.0) { return 0.0; }
  if (frame.dof.w > 0.5) {
    let k = frame.dof.y * frame.dof.z;
    let x = 1.0 - frame.dof.x / max(d, 1e-3);
    return clamp(k * sign(x) * max(abs(x) - 0.12, 0.0), -2.0 * k, k);
  }
  return frame.dof.y * frame.dof.z * smoothstep(0.12, 0.9, abs(log(max(d, 1e-3) / frame.dof.x)));
}

fn brdf_ggx(l: vec3f, v: vec3f, n: vec3f, f0: vec3f, roughness: f32) -> vec3f {
  let alpha = roughness * roughness;
  let hd = normalize(l + v);
  let nl = clamp(dot(n, l), 0.0, 1.0); let nv = clamp(dot(n, v), 0.0, 1.0);
  let nh = clamp(dot(n, hd), 0.0, 1.0); let vh = clamp(dot(v, hd), 0.0, 1.0);
  let fresnel = exp2((-5.55473 * vh - 6.98316) * vh);
  let f = f0 * (1.0 - fresnel) + vec3f(fresnel);
  let a2 = alpha * alpha;
  let gv = nl * sqrt(a2 + (1.0 - a2) * nv * nv);
  let gl = nv * sqrt(a2 + (1.0 - a2) * nl * nl);
  let vis = 0.5 / max(gv + gl, 1e-6);
  let denom = nh * nh * (a2 - 1.0) + 1.0;
  let d = a2 / (PI * denom * denom);
  return f * (vis * d);
}

fn dfg_approx(n: vec3f, v: vec3f, roughness: f32) -> vec2f {
  let nv = clamp(dot(n, v), 0.0, 1.0);
  let r = roughness * vec4f(-1.0, -0.0275, -0.572, 0.022) + vec4f(1.0, 0.0425, 1.04, -0.04);
  let a004 = min(r.x * r.x, exp2(-9.28 * nv)) * r.x + r.y;
  return vec2f(-1.04, 1.04) * a004 + r.zw;
}

// Prefiltered environment stand-in: the sky gradient, flattened toward the hemisphere average with roughness.
fn env_irradiance(n: vec3f) -> vec3f {
  return mix(mix(frame.sky_ground.rgb, frame.sky_horizon.rgb, 0.6), mix(frame.sky_mid.rgb, frame.sky_top.rgb, 0.5), clamp(n.y * 0.5 + 0.5, 0.0, 1.0));
}
fn env_radiance(r: vec3f, n: vec3f, roughness: f32) -> vec3f {
  return mix(sky_base(normalize(r)), env_irradiance(n), smoothstep(0.1, 0.8, roughness));
}

fn shade(world: vec3f, vn: vec3f, ao: f32, diffuse_color: vec3f, sun_vis: f32, rt_ao: f32) -> vec3f {
  let v = normalize(frame.cam.xyz - world);
  let n = vn;
  let l = frame.sun_dir.xyz;
  let roughness = min(max(g_rough, 0.0525), 1.0);
  let metal = g_metal;
  let diffuse = diffuse_color * (1.0 - metal);
  let spec = mix(vec3f(0.04), diffuse_color, metal);
  let nl = clamp(dot(n, l), 0.0, 1.0);
  let irradiance = nl * frame.sun_color.rgb * sun_vis;
  let direct_diffuse = irradiance * diffuse / PI;
  let direct_specular = irradiance * brdf_ggx(l, v, n, spec, roughness);
  let hemi = mix(frame.hemi_ground.rgb, frame.hemi_sky.rgb, 0.5 * n.y + 0.5);
  let env_i = frame.hemi_sky.w;
  let cos_w = env_irradiance(n) * env_i;
  let radiance = env_radiance(reflect(-v, n), n, roughness) * env_i;
  let fab = dfg_approx(n, v, roughness);
  let fss = spec * fab.x + vec3f(fab.y);
  let ess = fab.x + fab.y; let ems = 1.0 - ess;
  let favg = spec + (vec3f(1.0) - spec) * 0.047619;
  let fms = fss * favg / (vec3f(1.0) - ems * favg);
  let multi = fms * ems;
  let total = fss + multi;
  let diffuse_i = diffuse * (1.0 - max(total.r, max(total.g, total.b)));
  let occ = mix(0.55, 1.0, ao) * rt_ao;
  let indirect_diffuse = (hemi * diffuse / PI + diffuse_i * cos_w) * occ;
  let indirect_specular = (radiance * fss + multi * cos_w) * occ;
  return direct_diffuse + direct_specular + indirect_diffuse + indirect_specular + g_emissive;
}

@vertex
fn vs(@builtin(vertex_index) v: u32) -> @builtin(position) vec4f {
  let p = vec2f(f32((v << 1u) & 2u), f32(v & 2u));
  return vec4f(p * 2.0 - 1.0, 0.0, 1.0);
}

// Ray-traced sun visibility and AO (half resolution), gathered 3 x 3 around this pixel from samples on
// its own plane (soft shadow edges, AO denoise). Thin features with no sample on their plane take
// the unweighted neighbourhood.
fn filtered_light(px: vec2i, key: f32) -> vec2f {
  var sum = vec2f(0.0);
  var n = 0.0;
  var any_sum = vec2f(0.0);
  let m = vec2i(textureDimensions(light_tex)) - 1;
  let c = px / 2;
  for (var y = -1; y <= 1; y++) {
    for (var x = -1; x <= 1; x++) {
      let l = textureLoad(light_tex, clamp(c + vec2i(x, y), vec2i(0), m), 0);
      any_sum += l.rg;
      if (l.b == key) { sum += l.rg; n += 1.0; }
    }
  }
  if (n > 0.0) { return sum / n; }
  return any_sum / 9.0;
}

@fragment
fn fs(@builtin(position) fc: vec4f) -> @location(0) vec4f {
  let px = vec2i(fc.xy);
  let id = textureLoad(vis_tex, px, 0).x;
  let sf = decode(id, fc.xy);
  let empty = sf.empty;
  let rec = sf.rec;
  let fx = rec.w & 65535u; let fy = rec.w >> 16u;
  let n_ax = sf.n_ax;
  var facade_n = normal_from_idx(n_ax);
  if (sf.n_ang > 0u) { let a = f32(sf.n_ang - 1u) * 0.261799; facade_n = vec3f(cos(a), 0.0, sin(a)); }
  let axis = sf.axis;
  let dir = ray_dir(fc.xy);
  var world = sf.world;
  var gdx = vis_ray(fc.xy + vec2f(1.0, 0.0), sf.dim, sf.plane) - world;
  var gdy = vis_ray(fc.xy + vec2f(0.0, 1.0), sf.dim, sf.plane) - world;
  if (empty) { world = frame.cam.xyz + normalize(dir) * 1000.0; gdx = vec3f(0.0); gdy = vec3f(0.0); }
  // Derivative bookkeeping in uniform control flow.
  let key = plane_key(sf);
  let pal_key = f32(rec.z >> 16u);
  straddle = fwidth(key) + fwidth(pal_key) > 0.0;
  footprint = length(gdx) + length(gdy);
  let nd = normalize(dir);
  let ridge_aa = max(fwidth(nd.y), 0.00015);

  // Alpha: the depth-blur radius (the sky is as far as it gets).
  if (empty) { return vec4f(sky(nd, ridge_aa), frame.dof.y * frame.dof.z); }
  var light = vec2f(1.0);
  if (frame.shadow.x > 0.5 || frame.shadow.y > 0.5) { light = filtered_light(px, key); }
  let sun_vis = select(1.0, light.x, frame.shadow.x > 0.5);
  let rt_ao = select(1.0, light.y, frame.shadow.y > 0.5);
  let tile_o = sf.tile_o; let q_o = sf.q_o; let q_s = sf.q_s;
  let e = vec2u(sf.slot, sf.tile);
  // AO: the rasterizer's triangles (slots 0,1,2 and 0,2,3) over permuted corners.
  let local = world - tile_o - q_o;
  var uv: vec2f;
  if (axis == 0u) { uv = vec2f(local.z, local.y); } else if (axis == 1u) { uv = vec2f(local.y, local.x); } else { uv = vec2f(local.x, local.z); }
  uv = clamp(uv, vec2f(0.0), q_s) / max(q_s, vec2f(1e-6));
  var cp: array<vec2f, 4>; var ca: array<f32, 4>;
  for (var s = 0u; s < 4u; s++) {
    let c = (fy >> (8u + s * 2u)) & 3u;
    cp[s] = vec2f(f32(c & 1u), f32(c >> 1u));
    ca[s] = f32((fy >> (s * 2u)) & 3u) / 3.0;
  }
  var e1 = cp[1] - cp[0]; var e2 = cp[2] - cp[0]; let d = uv - cp[0];
  var den = e1.x * e2.y - e1.y * e2.x;
  var b1 = (d.x * e2.y - d.y * e2.x) / den; var b2 = (e1.x * d.y - e1.y * d.x) / den;
  var ao: f32;
  if (b1 < -1e-4 || b2 < -1e-4 || b1 + b2 > 1.0001) {
    e1 = cp[2] - cp[0]; e2 = cp[3] - cp[0];
    den = e1.x * e2.y - e1.y * e2.x;
    b1 = (d.x * e2.y - d.y * e2.x) / den; b2 = (e1.x * d.y - e1.y * d.x) / den;
    ao = ca[0] + (ca[2] - ca[0]) * b1 + (ca[3] - ca[0]) * b2;
  } else { ao = ca[0] + (ca[1] - ca[0]) * b1 + (ca[2] - ca[0]) * b2; }

  let vn = normal_from_idx(n_ax);
  let gz = f32(fx >> 8u);
  let pal = rec.z >> 16u;
  let pe = unpack4x8unorm(palette[pal]);
  let m = palette[pal] >> 24u;
  let col = surface(world, vn, facade_n, gz, pe, m);
  let diffuse_color = col * mix(0.62, 1.0, ao);
  var c = shade(world, vn, ao, diffuse_color, sun_vis, rt_ao);
  let depth = dot(world - frame.cam.xyz, vec3f(frame.sky_warm.w, frame.sky_ground.w, frame.sky_haze.w));
  c = mix(c, frame.fog.rgb, smoothstep(frame.fog.w, frame.misc.x, depth));
  if (frame.raster.z > 0.5) {
    // F4: tiles tinted by LOD (log2 of the tile scale; v1's LOD_DEBUG_COLORS, linear).
    let lod = min((tiles[e.y].y >> 24u) & 127u, 3u);
    var lc = array<vec3f, 4>(vec3f(0.0561, 0.6939, 0.4342), vec3f(0.0931, 0.3763, 1.0), vec3f(1.0, 0.5089, 0.0595), vec3f(0.8070, 0.1845, 0.7305));
    c = mix(c, lc[lod] * mix(0.65, 1.0, ao), 0.7);
  }
  if (frame.options.x > 0.5) {
    // Debug: cluster colours.
    let hc = hash12(vec2f(f32(e.x & 4095u), f32(e.x >> 12u)));
    c = mix(c, vec3f(hc, fract(hc * 7.3), fract(hc * 13.1)), 0.7);
  }
  return vec4f(c, blur_px(depth));
}
