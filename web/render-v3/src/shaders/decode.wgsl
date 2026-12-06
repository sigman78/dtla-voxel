// Visibility-buffer decode, shared by the shading and ray-tracing passes. Expects the bindings
// `frame`, `pool`, `clusters`, `visible` and `tiles` in the including module.

struct Surf {
  empty: bool,
  world: vec3f,     // exact: the pixel ray against the quad's axis-aligned plane
  n_ax: u32,        // face normal index 0..5 (-x, +x, -z, +z, -y, +y)
  n_ang: u32,       // angled-wall plan direction (0 = none)
  axis: u32,
  dim: u32,         // world component of the plane coordinate
  plane: f32,
  rec: vec4u,       // quad record
  tile_o: vec3f,
  q_o: vec3f,
  q_s: vec2f,
  slot: u32,        // cluster slot
  tile: u32,        // tile entry index
};

fn normal_from_idx(i: u32) -> vec3f {
  switch i {
    case 0u: { return vec3f(-1.0, 0.0, 0.0); }
    case 1u: { return vec3f(1.0, 0.0, 0.0); }
    case 2u: { return vec3f(0.0, 0.0, -1.0); }
    case 3u: { return vec3f(0.0, 0.0, 1.0); }
    case 4u: { return vec3f(0.0, -1.0, 0.0); }
    default: { return vec3f(0.0, 1.0, 0.0); }
  }
}

fn ray_dir(frag: vec2f) -> vec3f {
  let ndc = vec2f(frag.x * frame.viewport.z * 2.0 - 1.0, 1.0 - frag.y * frame.viewport.w * 2.0);
  let near = frame.inv_view_proj * vec4f(ndc, 1.0, 1.0);
  return near.xyz / near.w - frame.cam.xyz;
}

// The pixel ray against an axis-aligned plane, snapped exactly onto it (patterns floor() this).
fn vis_ray(frag: vec2f, dim: u32, plane: f32) -> vec3f {
  let d = ray_dir(frag);
  var p = frame.cam.xyz + d * ((plane - frame.cam[dim]) / d[dim]);
  p[dim] = plane;
  return p;
}

fn decode(id: u32, frag: vec2f) -> Surf {
  var s: Surf;
  s.empty = id == 0u;
  let idm = max(id, 1u) - 1u;
  let e = visible[idm >> 6u];
  s.slot = e.x;
  s.tile = e.y;
  let k = clusters[e.x];
  s.rec = pool[k.z + (idm & 63u)];
  s.tile_o = tile_origin(tiles[e.y]);
  s.q_o = vec3f(f32(s.rec.x & 65535u), f32(s.rec.x >> 16u), f32(s.rec.y & 65535u));
  s.q_s = vec2f(f32(s.rec.y >> 16u), f32(s.rec.z & 65535u));
  let n_byte = s.rec.w & 255u;
  s.n_ax = n_byte & 7u;
  s.n_ang = n_byte >> 3u;
  s.axis = s.n_ax >> 1u;
  s.dim = 1u;
  if (s.axis == 0u) { s.dim = 0u; } else if (s.axis == 1u) { s.dim = 2u; }
  s.plane = s.tile_o[s.dim] + s.q_o[s.dim];
  s.world = vis_ray(frag, s.dim, s.plane);
  return s;
}

// A key that is equal for pixels on the same face plane (filters must not cross planes).
fn plane_key(s: Surf) -> f32 {
  return select(f32(s.n_ax) * 8192.0 + s.plane, -1.0, s.empty);
}
