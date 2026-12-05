import * as THREE from 'three';

// Renderer v2: two-phase GPU occlusion culling for meshlet clusters (WebGL2, no compute, no indirect draws).
//
// Every resident cluster owns a slot in two R8 bit textures: `prev` (visible last frame) and `cur`.
//   phase 1  draw clusters whose prev bit is set (the visibility pass kills the rest in the vertex shader)
//   build    a max-depth pyramid (HZB) from the phase-1 depth
//   test     one point per frustum-surviving cluster: its projected box against the HZB writes the cur bit
//   phase 2  draw clusters with cur set and prev clear (newly visible); then cur becomes prev
// Nothing is read back, so culling decisions never lag the camera. The cost WebGL2 cannot avoid is that
// culled clusters are still submitted: their vertices exit at the top of the vertex shader.
export const SLOT_WIDTH_LOG2 = 10;
export const SLOT_ROWS = 1024;
export const SLOT_CAPACITY = (1 << SLOT_WIDTH_LOG2) * SLOT_ROWS;
const MAX_LEVELS = 12;

const QUAD_VERTEX = 'in vec3 position; void main() { gl_Position = vec4(position.xy, 0.0, 1.0); }';
const REDUCE = `precision highp float; precision highp int;
uniform highp sampler2D uSrc;
layout(location = 0) out highp vec4 outDepth;
void main() {
  ivec2 size = textureSize(uSrc, 0) - 1, base = ivec2(gl_FragCoord.xy) * 2;
  float d = 0.0;
  // 3x3 window: conservative for odd source sizes.
  for (int y = 0; y < 3; y++) for (int x = 0; x < 3; x++) d = max(d, texelFetch(uSrc, min(base + ivec2(x, y), size), 0).r);
  outDepth = vec4(d);
}`;

const TEST_VERTEX = `precision highp float; precision highp int;
in vec3 position; in uvec2 qCluster; in uvec3 qBounds;
uniform mat4 modelMatrix; uniform mat4 uViewProj; uniform vec2 uSize; uniform int uLevels;
${Array.from({ length: MAX_LEVELS }, (_, i) => `uniform highp sampler2D uH${i};`).join('\n')}
flat out float vVisible;
float hzb(int level, ivec2 p) {
  ${Array.from({ length: MAX_LEVELS }, (_, i) => `if (level == ${i}) return texelFetch(uH${i}, clamp(p, ivec2(0), textureSize(uH${i}, 0) - 1), 0).r;`).join('\n  ')}
  return 1.0;
}
void main() {
  uint slot = qCluster.y >> 7u;
  gl_PointSize = 1.0;
  gl_Position = vec4((vec2(float(slot & ${(1 << SLOT_WIDTH_LOG2) - 1}u), float(slot >> ${SLOT_WIDTH_LOG2}u)) + 0.5)
    / vec2(${1 << SLOT_WIDTH_LOG2}.0, ${SLOT_ROWS}.0) * 2.0 - 1.0, 0.0, 1.0);
  vec3 o = modelMatrix[3].xyz;
  vec3 lo = vec3(float(qBounds.x & 65535u), float(qBounds.x >> 16u), float(qBounds.y & 65535u)) + o;
  vec3 hi = vec3(float(qBounds.y >> 16u), float(qBounds.z & 65535u), float(qBounds.z >> 16u)) + o;
  vec2 mn = vec2(1e9), mx = vec2(-1e9); float zmin = 1e9;
  vVisible = 1.0;
  for (int i = 0; i < 8; i++) {
    vec4 p = uViewProj * vec4((i & 1) == 0 ? lo.x : hi.x, (i & 2) == 0 ? lo.y : hi.y, (i & 4) == 0 ? lo.z : hi.z, 1.0);
    if (p.w <= 1e-3) return; // crosses the camera plane: keep
    vec3 n = p.xyz / p.w;
    mn = min(mn, n.xy); mx = max(mx, n.xy); zmin = min(zmin, n.z);
  }
  vec2 a = clamp(mn * 0.5 + 0.5, 0.0, 1.0) * uSize, b = clamp(mx * 0.5 + 0.5, 0.0, 1.0) * uSize;
  // Level k texels cover 2^(k+1) pixels: the box then spans at most 2 x 2 texels.
  float extent = max(max(b.x - a.x, b.y - a.y), 1.0);
  int level = clamp(int(ceil(log2(extent))) - 1, 0, uLevels - 1);
  float texel = exp2(float(level + 1));
  ivec2 ia = ivec2(floor(a / texel)), ib = ivec2(floor(b / texel));
  float far = max(max(hzb(level, ia), hzb(level, ib)), max(hzb(level, ivec2(ia.x, ib.y)), hzb(level, ivec2(ib.x, ia.y))));
  vVisible = zmin * 0.5 + 0.5 <= far + 1e-6 ? 1.0 : 0.0;
}`;
const TEST_FRAGMENT = `precision highp float;
flat in float vVisible;
layout(location = 0) out highp vec4 outBit;
void main() { if (vVisible < 0.5) discard; outBit = vec4(1.0); }`;

export class ClusterOcclusion {
  enabled = true;
  private prev: THREE.WebGLRenderTarget;
  private cur: THREE.WebGLRenderTarget;
  private levels: THREE.WebGLRenderTarget[] = [];
  private readonly reduce: THREE.RawShaderMaterial;
  private readonly test: THREE.RawShaderMaterial;
  private readonly quadScene = new THREE.Scene();
  private readonly quadCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  private readonly testScene = new THREE.Group();
  private readonly points = new Map<THREE.BufferGeometry, THREE.Points>();
  private readonly clear = new THREE.Color();
  // Shared with the visibility materials.
  readonly uniforms = { uPrevVis: { value: null as THREE.Texture | null }, uCurVis: { value: null as THREE.Texture | null } };

  constructor() {
    const bits = () => new THREE.WebGLRenderTarget(1 << SLOT_WIDTH_LOG2, SLOT_ROWS, {
      format: THREE.RGBAFormat, type: THREE.UnsignedByteType, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter,
      depthBuffer: false, generateMipmaps: false,
    });
    this.prev = bits(); this.cur = bits();
    this.reduce = new THREE.RawShaderMaterial({ glslVersion: THREE.GLSL3, vertexShader: QUAD_VERTEX, fragmentShader: REDUCE,
      uniforms: { uSrc: { value: null } }, depthTest: false, depthWrite: false });
    const testUniforms: Record<string, THREE.IUniform> = { uViewProj: { value: new THREE.Matrix4() }, uSize: { value: new THREE.Vector2() }, uLevels: { value: 1 } };
    for (let i = 0; i < MAX_LEVELS; i++) testUniforms[`uH${i}`] = { value: null };
    this.test = new THREE.RawShaderMaterial({ glslVersion: THREE.GLSL3, vertexShader: TEST_VERTEX, fragmentShader: TEST_FRAGMENT,
      uniforms: testUniforms, depthTest: false, depthWrite: false });
    const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this.reduce);
    quad.frustumCulled = false;
    this.quadScene.add(quad);
    this.bind();
  }

  private bind() { this.uniforms.uPrevVis.value = this.prev.texture; this.uniforms.uCurVis.value = this.cur.texture; }

  // Forget history (camera cut, context restore): everything is tested afresh against an empty pyramid.
  reset(renderer: THREE.WebGLRenderer) { this.clearTarget(renderer, this.prev); }

  private clearTarget(renderer: THREE.WebGLRenderer, target: THREE.WebGLRenderTarget) {
    const alpha = renderer.getClearAlpha();
    renderer.getClearColor(this.clear);
    renderer.setRenderTarget(target);
    renderer.setClearColor(0x000000, 0);
    renderer.clear(true, false, false);
    renderer.setClearColor(this.clear, alpha);
  }

  private ensureLevels(w: number, h: number) {
    const first = this.levels[0];
    if (first && first.width === Math.max(1, Math.ceil(w / 2)) && first.height === Math.max(1, Math.ceil(h / 2))) return;
    for (const t of this.levels) t.dispose();
    this.levels = [];
    for (let lw = w, lh = h; this.levels.length < MAX_LEVELS && (lw > 1 || lh > 1);) {
      lw = Math.max(1, Math.ceil(lw / 2)); lh = Math.max(1, Math.ceil(lh / 2));
      this.levels.push(new THREE.WebGLRenderTarget(lw, lh, { format: THREE.RedFormat, type: THREE.FloatType,
        minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter, depthBuffer: false, generateMipmaps: false }));
    }
    const u = this.test.uniforms;
    u.uLevels.value = this.levels.length;
    for (let i = 0; i < MAX_LEVELS; i++) u[`uH${i}`].value = (this.levels[i] ?? this.levels.at(-1))!.texture;
  }

  // After phase 1: build the pyramid from its depth and test every listed cluster into `cur`.
  cull(renderer: THREE.WebGLRenderer, depth: THREE.Texture, width: number, height: number, meshes: readonly THREE.Mesh[], camera: THREE.Camera) {
    this.ensureLevels(width, height);
    let src: THREE.Texture = depth;
    for (const level of this.levels) {
      this.reduce.uniforms.uSrc.value = src;
      renderer.setRenderTarget(level);
      renderer.render(this.quadScene, this.quadCamera);
      src = level.texture;
    }
    const u = this.test.uniforms;
    u.uViewProj.value.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    u.uSize.value.set(width, height);
    this.testScene.clear();
    for (const m of meshes) {
      const geo = m.geometry as THREE.InstancedBufferGeometry;
      let p = this.points.get(geo);
      if (!p) {
        const g = new THREE.InstancedBufferGeometry();
        g.setAttribute('position', new THREE.Float32BufferAttribute([0, 0, 0], 3));
        g.setAttribute('qCluster', geo.attributes.qCluster);
        g.setAttribute('qBounds', geo.attributes.qBounds);
        p = new THREE.Points(g, this.test);
        p.frustumCulled = false;
        p.matrixAutoUpdate = false;
        this.points.set(geo, p);
        geo.addEventListener('dispose', () => { g.dispose(); this.points.delete(geo); });
      }
      (p.geometry as THREE.InstancedBufferGeometry).instanceCount = geo.instanceCount;
      p.matrix.copy(m.matrixWorld);
      p.matrixWorldNeedsUpdate = true;
      this.testScene.add(p);
    }
    this.clearTarget(renderer, this.cur);
    renderer.setRenderTarget(this.cur);
    const autoClear = renderer.autoClear;
    renderer.autoClear = false;
    renderer.render(this.testScene, this.quadCamera);
    renderer.autoClear = autoClear;
    this.testScene.clear();
  }

  // After phase 2.
  swap() { [this.prev, this.cur] = [this.cur, this.prev]; this.bind(); }

  // Research readout (synchronous): number of set bits in `prev` after a swap.
  countVisible(renderer: THREE.WebGLRenderer) {
    const w = 1 << SLOT_WIDTH_LOG2, data = new Uint8Array(w * SLOT_ROWS * 4);
    renderer.readRenderTargetPixels(this.prev, 0, 0, w, SLOT_ROWS, data);
    let n = 0;
    for (let i = 0; i < data.length; i += 4) if (data[i]) n++;
    return n;
  }

  dispose() { this.prev.dispose(); this.cur.dispose(); for (const t of this.levels) t.dispose(); this.levels = []; }
}
