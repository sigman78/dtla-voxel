import * as THREE from 'three';
import { makeVoxelMaterial, type VoxelUniforms } from '../voxelMaterial';
import { BALANCED_PROFILE, type ViewerPerformanceProfile } from '../performanceProfile';
import { POOL_KILL, POOL_PARS } from './meshlets';
import type { ClusterOcclusion } from './occlusion';

// Renderer v2: visibility buffer (deferred shading for voxel quads).
//
// The forward voxel shader is expensive and most tiles are drawn as 1-2 px triangles, so the GPU
// shades each triangle in 2x2 pixel blocks many times over. Here the geometry pass only writes, per
// pixel, the absolute pool index of the visible quad plus its tile origin (RG32UI) and depth. One
// full-screen pass then runs the unchanged surface shader once per pixel. Every primitive is an
// axis-aligned voxel rectangle stored in the quad pool, so the shading pass recovers the exact
// world position by intersecting the pixel ray with the quad's plane (no depth-precision error in
// the cell lookups) and every former varying from the record: normals, palette, ground, and the AO
// corners interpolated with the same triangle split as the rasterizer.
//
// Known difference: screen-space derivatives (fwidth in the facade anti-aliasing) are taken across
// 2x2 pixel blocks that may span different quads, so silhouette pixels can fall back to the
// pattern's average colour.

const VIS_VERTEX = `precision highp float; precision highp int; precision highp usampler2D;
#define attribute in
uniform mat4 modelMatrix; uniform mat4 modelViewMatrix; uniform mat4 projectionMatrix;
in vec3 position;
${POOL_PARS}
uniform highp sampler2D uPrevVis; uniform highp sampler2D uCurVis; uniform int uPhase;
// The tile's LOD index (log2 of its scale) while the F4 LOD view is on, else 0.
uniform uint uLod;
flat out uint vQuad; flat out uint vOrigin;
void main() {
  // Occlusion phases (occlusion.ts): 1 = clusters visible last frame, 2 = newly visible ones.
  if (uPhase != 0) {
    uint slot = qCluster.y >> 7u;
    ivec2 sp = ivec2(int(slot & ${(1 << 10) - 1}u), int(slot >> ${10}u));
    bool prev = texelFetch(uPrevVis, sp, 0).r > 0.5;
    if (uPhase == 1 ? !prev : (prev || texelFetch(uCurVis, sp, 0).r < 0.5)) {
      gl_Position = vec4(2.0, 2.0, 2.0, 1.0); vQuad = 0u; vOrigin = 0u; return;
    }
  }
  loadQuad();
  vQuad = qCluster.x + min(uint(gl_VertexID) >> 2u, qCount - 1u) + 1u;
  vec3 o = modelMatrix[3].xyz;
  // Tile origins are multiples of the 128 m tile size: the low two bits carry the LOD index.
  vOrigin = (uint(o.x + 0.5) | uLod) | (uint(o.z + 0.5) << 16u);
  gl_Position = projectionMatrix * (modelViewMatrix * vec4(quadPosition(), 1.0));
  ${POOL_KILL}
}`;
const VIS_FRAGMENT = `precision highp float; precision highp int;
flat in uint vQuad; flat in uint vOrigin;
layout(location = 0) out highp uvec4 visOut;
void main() { visOut = uvec4(vQuad, vOrigin, 0u, 0u); }`;

function makeVisMaterial(uniforms: VoxelUniforms, polygonOffset: boolean, phase: number, bits: Record<string, THREE.IUniform>) {
  const mat = new THREE.RawShaderMaterial({
    glslVersion: THREE.GLSL3, vertexShader: VIS_VERTEX, fragmentShader: VIS_FRAGMENT,
    uniforms: { uQuadPool: uniforms.uQuadPool, uPhase: { value: phase }, uLod: { value: 0 }, ...bits },
  });
  if (polygonOffset) Object.assign(mat, { polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -2 });
  return mat;
}

// Varyings of the forward shader become per-pixel globals filled from the visibility buffer.
const DECODE = (angledBias: string) => `
  {
    ivec2 visPx = ivec2(gl_FragCoord.xy);
    uvec2 vis = texelFetch(uVis, visPx, 0).xy;
    // Discard whole empty 2x2 blocks only: lanes of live blocks keep running so derivatives stay defined.
    float emptyF = vis.x == 0u ? 1.0 : 0.0;
    if (emptyF > 0.5 && abs(dFdx(emptyF)) + abs(dFdy(emptyF)) == 0.0) discard;
    visEmpty = vis.x == 0u;
    uint q = visEmpty ? 0u : vis.x - 1u;
    uvec4 rec = texelFetch(uQuadPool, ivec2(int(q & 2047u), int(q >> 11u)), 0);
    vec3 qO = vec3(float(rec.x & 65535u), float(rec.x >> 16u), float(rec.y & 65535u));
    vec2 qS = vec2(float(rec.y >> 16u), float(rec.z & 65535u));
    uint fx = rec.w & 65535u, fy = rec.w >> 16u;
    vec3 tileO = vec3(float(vis.y & 65532u), 0.0, float(vis.y >> 16u));
    gLod = vis.y & 3u;
    float nByte = float(fx & 255u), nAx = mod(nByte, 8.0), nAng = floor(nByte / 8.0 + 0.01);
    vec3 objectNormal = nAng > 0.5 ? vec3(cos((nAng - 1.0) * 0.261799), 0., sin((nAng - 1.0) * 0.261799)) : normalFromIdx(nAx);
    uint axis = uint(nAx + 0.5) >> 1u;
    // Exact position: the pixel ray against the quad's axis-aligned plane.
    int dim = axis == 0u ? 0 : axis == 1u ? 2 : 1;
    float plane = tileO[dim] + qO[dim];
    vec3 world = visRay(gl_FragCoord.xy, dim, plane);
    // Analytic screen derivatives on this pixel's own plane (neighbouring rays against the same plane).
    gDx = visRay(gl_FragCoord.xy + vec2(1.0, 0.0), dim, plane) - world;
    gDy = visRay(gl_FragCoord.xy + vec2(0.0, 1.0), dim, plane) - world;
    if (visEmpty) { world = cameraPosition + normalize(visRay(gl_FragCoord.xy, 1, cameraPosition.y - 1.0) - cameraPosition) * 1000.0; gDx = gDy = vec3(0.0); }
    // Blocks spanning different planes, faces or palette entries take the analytic footprint.
    float planeKey = visEmpty ? -1.0 : nAx * 8192.0 + plane;
    float palKey = float(rec.z >> 16u);
    gStraddle = abs(dFdx(planeKey)) + abs(dFdy(planeKey)) + abs(dFdx(palKey)) + abs(dFdy(palKey)) > 0.0;
    vec3 local = world - tileO - qO;
    vec2 uv = clamp(axis == 0u ? vec2(local.z, local.y) : axis == 1u ? vec2(local.y, local.x) : vec2(local.x, local.z), vec2(0.0), qS) / max(qS, vec2(1e-6));
    // AO: the rasterizer's triangles (slots 0,1,2 and 0,2,3) over permuted corners.
    vec2 P[4]; float A[4];
    for (int s = 0; s < 4; s++) {
      uint c = (fy >> (8u + uint(s) * 2u)) & 3u;
      P[s] = vec2(float(c & 1u), float(c >> 1u));
      A[s] = float((fy >> (uint(s) * 2u)) & 3u) / 3.0;
    }
    vec2 e1 = P[1] - P[0], e2 = P[2] - P[0], d = uv - P[0];
    float den = e1.x * e2.y - e1.y * e2.x;
    float b1 = (d.x * e2.y - d.y * e2.x) / den, b2 = (e1.x * d.y - e1.y * d.x) / den;
    if (b1 < -1e-4 || b2 < -1e-4 || b1 + b2 > 1.0001) {
      e1 = P[2] - P[0]; e2 = P[3] - P[0];
      den = e1.x * e2.y - e1.y * e2.x;
      b1 = (d.x * e2.y - d.y * e2.x) / den; b2 = (e1.x * d.y - e1.y * d.x) / den;
      vAO = A[0] + (A[2] - A[0]) * b1 + (A[3] - A[0]) * b2;
    } else vAO = A[0] + (A[1] - A[0]) * b1 + (A[2] - A[0]) * b2;
    vVox = world; vN = normalFromIdx(nAx); vFacadeN = objectNormal; vGz = float(fx >> 8u); vPal = int(float(rec.z >> 16u) + 0.5);
    vec4 viewPos = viewMatrix * vec4(world, 1.0);
    vViewPosition = -viewPos.xyz;
    // The forward tile material compiles FLAT_SHADED (no normal attribute): it lights the face itself.
    vNormal = normalize((viewMatrix * vec4(vN, 0.0)).xyz);
    #ifdef USE_FOG
      vFogDepth = -viewPos.z;
    #endif
    #if defined( USE_SHADOWMAP ) && NUM_DIR_LIGHT_SHADOWS > 0
      for (int i = 0; i < NUM_DIR_LIGHT_SHADOWS; i++) {
        vec4 sw = vec4(world, 1.0) + vec4(objectNormal * (directionalLightShadows[i].shadowNormalBias * (nAng > 0.5 ? ${angledBias} : 1.0)), 0.0);
        vDirectionalShadowCoord[i] = directionalShadowMatrix[i] * sw;
      }
    #endif
    gl_FragDepth = texelFetch(uVisDepth, visPx, 0).r;
  }`;

function deVary(chunk: string, names: string[]) {
  for (const n of names) chunk = chunk.replace(new RegExp(`(flat\\s+)?varying\\s+(\\w+\\s+${n}\\b)`, 'g'), '$2');
  return chunk;
}

function makeShadingMaterial(uniforms: VoxelUniforms, vis: Record<string, THREE.IUniform>, profile: ViewerPerformanceProfile) {
  const mat = makeVoxelMaterial(uniforms, 'pool', undefined, profile);
  const forward = mat.onBeforeCompile;
  mat.onBeforeCompile = (shader, renderer) => {
    forward.call(mat, shader, renderer);
    Object.assign(shader.uniforms, vis);
    shader.vertexShader = 'void main() { gl_Position = vec4(position.xy, 0.0, 1.0); }';
    const S = THREE.ShaderChunk;
    let fs = shader.fragmentShader
      .replace('#include <normal_pars_fragment>', deVary(S.normal_pars_fragment, ['vNormal', 'vTangent', 'vBitangent']))
      .replace('#include <fog_pars_fragment>', deVary(S.fog_pars_fragment, ['vFogDepth']))
      .replace('#include <shadowmap_pars_fragment>', deVary(S.shadowmap_pars_fragment,
        ['vSpotLightCoord', 'vSunShadowWorldPosition', 'vSunShadowWorldNormal', 'vDirectionalShadowCoord', 'vPointShadowCoord'])
        + '\n#if defined( USE_SHADOWMAP ) && NUM_DIR_LIGHT_SHADOWS > 0\nuniform mat4 directionalShadowMatrix[ NUM_DIR_LIGHT_SHADOWS ];\n#endif\n');
    fs = deVary(fs, ['vViewPosition', 'vVox', 'vN', 'vFacadeN', 'vAO', 'vGz', 'vPal']);
    fs = fs.replace('#include <common>', `#include <common>
      uniform highp usampler2D uVis; uniform highp sampler2D uVisDepth; uniform highp usampler2D uQuadPool;
      uniform mat4 uInvViewProj; uniform vec2 uVisSize; uniform float uLodDebug;
      bool visEmpty; bool gStraddle; vec3 gDx; vec3 gDy; uint gLod;
      vec3 visRay(vec2 frag, int dim, float plane) {
        vec4 far = uInvViewProj * vec4(frag / uVisSize * 2.0 - 1.0, 1.0, 1.0);
        vec3 dir = far.xyz / far.w - cameraPosition;
        vec3 p = cameraPosition + dir * ((plane - cameraPosition[dim]) / dir[dim]);
        // Exactly on the face plane, as rasterized vertices are: patterns floor() this coordinate.
        p[dim] = plane;
        return p;
      }
      // Surface patterns are in metre-scale world units: an isotropic footprint stands in for their
      // derivatives where hardware derivatives would mix unrelated surfaces.
      float visFootprint() { return length(gDx) + length(gDy); }
      float visFwidth(float x) { float h = fwidth(x); return gStraddle ? visFootprint() : h; }
      vec2 visFwidth(vec2 x) { vec2 h = fwidth(x); return gStraddle ? vec2(visFootprint()) : h; }
      vec3 visFwidth(vec3 x) { vec3 h = fwidth(x); return gStraddle ? vec3(visFootprint()) : h; }
      #define fwidth(x) visFwidth(x)
      vec3 normalFromIdx(float i) {
        if (i < 0.5) return vec3(-1., 0., 0.); if (i < 1.5) return vec3(1., 0., 0.);
        if (i < 2.5) return vec3(0., 0., -1.); if (i < 3.5) return vec3(0., 0., 1.);
        if (i < 4.5) return vec3(0., -1., 0.); return vec3(0., 1., 0.);
      }`);
    fs = fs.replace(/void main\(\) \{/, `void main() {${DECODE(profile.shadows.angledWallBiasMultiplier.toFixed(6))}`);
    // F4 LOD view: v1's per-LOD debug tint (LOD_DEBUG_COLORS, linear), from the LOD index in the buffer.
    fs = fs.replace('#include <opaque_fragment>', `if (visEmpty) discard;
      if (uLodDebug > 0.5) {
        vec3 lodColors[4] = vec3[4](vec3(0.0561, 0.6939, 0.4342), vec3(0.0931, 0.3763, 1.0), vec3(1.0, 0.5089, 0.0595), vec3(0.8070, 0.1845, 0.7305));
        outgoingLight = mix(outgoingLight, lodColors[min(gLod, 3u)] * mix(0.65, 1.0, vAO), 0.7);
      }
      #include <opaque_fragment>`);
    if (/\bvarying\b/.test(fs)) throw new Error('visibility shading: unconverted varying');
    shader.fragmentShader = fs;
  };
  const key = mat.customProgramCacheKey;
  mat.customProgramCacheKey = () => key() + '-vis-shade';
  mat.depthFunc = THREE.LessEqualDepth;
  return mat;
}

// three.js calls onBeforeRender with the object as `this`, just before binding the material's program.
function setLod(this: THREE.Object3D, _r: unknown, _s: unknown, _c: unknown, _g: unknown, material: THREE.Material) {
  const m = material as THREE.RawShaderMaterial;
  m.uniforms.uLod.value = Math.min(3, Math.max(0, Math.round(Math.log2(this.userData.s ?? 1))));
  m.uniformsNeedUpdate = true;
}

// Colour-pass no-op for a tile that must stay camera-visible only so that it casts (see render step 2).
const skipColour = (_r: unknown, _s: unknown, _c: unknown, geometry: THREE.BufferGeometry) => {
  const g = geometry as THREE.InstancedBufferGeometry;
  g.userData.visInstances = g.instanceCount; g.instanceCount = 0;
};
const restoreColour = (_r: unknown, _s: unknown, _c: unknown, geometry: THREE.BufferGeometry) => {
  const g = geometry as THREE.InstancedBufferGeometry;
  g.instanceCount = g.userData.visInstances;
};

export class VisibilityBuffer {
  enabled = true;
  // F4: tint tiles by LOD (v1 swaps tile materials; here the LOD index rides in the visibility buffer).
  get lodDebug() { return this.visUniforms.uLodDebug.value > 0; }
  set lodDebug(on: boolean) { this.visUniforms.uLodDebug.value = on ? 1 : 0; }
  // Research: 'nophase2' skips the newly-visible pass, 'notest' also freezes the cluster bits (static camera only).
  occMode: 'full' | 'nophase2' | 'notest' = 'full';
  readonly stats = { tiles: 0 };
  private target: THREE.WebGLRenderTarget | null = null;
  // [phase 0 (no occlusion), 1, 2] x [tiles, foliage]
  private readonly vis: THREE.RawShaderMaterial[][];
  private readonly visUniforms = {
    uVis: { value: null as THREE.Texture | null }, uVisDepth: { value: null as THREE.Texture | null },
    uInvViewProj: { value: new THREE.Matrix4() }, uVisSize: { value: new THREE.Vector2(1, 1) },
    uLodDebug: { value: 0 },
  };
  private readonly quad: THREE.Mesh;
  private readonly meshes: THREE.Mesh[] = [];
  private readonly materials: THREE.Material[] = [];
  private readonly masks: number[] = [];
  private readonly hidden: THREE.Object3D[] = [];
  private readonly clear = new THREE.Color();

  constructor(
    private readonly scene: THREE.Scene,
    private readonly camera: THREE.PerspectiveCamera,
    private readonly tiles: THREE.Group,
    light: THREE.DirectionalLight,
    uniforms: VoxelUniforms,
    private readonly foliage: () => THREE.Material | null,
    profile: ViewerPerformanceProfile = BALANCED_PROFILE,
    readonly occlusion: ClusterOcclusion | null = null,
  ) {
    const bits = occlusion?.uniforms ?? { uPrevVis: { value: null }, uCurVis: { value: null } };
    this.vis = [0, 1, 2].map(phase => [makeVisMaterial(uniforms, false, phase, bits), makeVisMaterial(uniforms, true, phase, bits)]);
    this.quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), makeShadingMaterial(uniforms, this.visUniforms, profile));
    this.quad.frustumCulled = false;
    this.quad.receiveShadow = true;
    this.quad.visible = false;
    this.quad.name = 'v2-visibility-shading';
    scene.add(this.quad);
    // Tiles move to layer 1 during the forward pass: hidden from the camera, still shadow casters.
    light.shadow.camera.layers.enable(1);
  }

  // Start compiling the visibility and shading programs off the main thread (KHR_parallel_shader_compile)
  // while tiles stream; on a cold shader cache they otherwise stall the first frames for ~1 s each.
  // Program variants must match the real passes: the geometry pass renders the tile group alone (no
  // lights, no fog), and every pass renders into a target (no tone mapping, linear output).
  precompile(renderer: THREE.WebGLRenderer) {
    const previous = renderer.getRenderTarget(), target = new THREE.WebGLRenderTarget(1, 1);
    const ids = new THREE.Group(), plane = this.quad.geometry;
    for (const pair of this.vis) for (const material of pair) ids.add(new THREE.Mesh(plane, material));
    const shading = new THREE.Group();
    this.quad.visible = true;
    shading.add(this.quad);
    renderer.setRenderTarget(target);
    let done: Promise<unknown>;
    try {
      done = Promise.all([renderer.compileAsync(ids, this.camera, this.tiles as never), renderer.compileAsync(shading, this.camera, this.scene)]);
    } finally {
      renderer.setRenderTarget(previous);
      this.scene.add(this.quad);
      this.quad.visible = false;
    }
    return done.catch(() => {}).finally(() => target.dispose());
  }

  install(pass: { render: (...args: never[]) => void }) {
    const original = pass.render.bind(pass);
    pass.render = ((renderer: THREE.WebGLRenderer, inputBuffer: THREE.WebGLRenderTarget, ...rest: never[]) => {
      if (!this.enabled) return original(renderer as never, inputBuffer as never, ...rest);
      this.render(renderer, inputBuffer);
    }) as typeof pass.render;
  }

  private ensureTarget(w: number, h: number) {
    if (this.target && this.target.width === w && this.target.height === h) return this.target;
    this.target?.dispose();
    const t = new THREE.WebGLRenderTarget(w, h, {
      format: THREE.RGIntegerFormat, type: THREE.UnsignedIntType, internalFormat: 'RG32UI',
      minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter, depthBuffer: true, generateMipmaps: false,
    });
    t.depthTexture = new THREE.DepthTexture(w, h, THREE.FloatType);
    this.target = t;
    this.visUniforms.uVis.value = t.texture;
    this.visUniforms.uVisDepth.value = t.depthTexture;
    this.visUniforms.uVisSize.value.set(w, h);
    return t;
  }

  private hide(o: THREE.Object3D) { if (o.visible) { o.visible = false; this.hidden.push(o); } }
  private unhide() { for (const o of this.hidden) o.visible = true; this.hidden.length = 0; }

  render(renderer: THREE.WebGLRenderer, inputBuffer: THREE.WebGLRenderTarget) {
    const target = this.ensureTarget(inputBuffer.width, inputBuffer.height);
    const shadow = renderer.shadowMap, autoUpdate = shadow.autoUpdate;
    let needsUpdate = shadow.needsUpdate;
    const autoClear = renderer.autoClear, clearAlpha = renderer.getClearAlpha();
    renderer.getClearColor(this.clear);
    const foliage = this.foliage();
    this.meshes.length = this.materials.length = this.masks.length = 0;
    for (const o of this.tiles.children) {
      const m = o as THREE.Mesh;
      if (!m.isMesh || !m.visible || !m.geometry.userData.meshlet) continue;
      this.meshes.push(m); this.materials.push(m.material as THREE.Material); this.masks.push(m.layers.mask);
    }
    this.stats.tiles = this.meshes.length;
    try {
      // 1. Geometry: quad ids and depth. No shadow work here.
      shadow.autoUpdate = shadow.needsUpdate = false;
      const occ = this.occlusion?.enabled ? this.occlusion : null;
      const isFoliage = this.meshes.map(m => m.material === foliage ? 1 : 0);
      const phase = (k: number) => { for (let i = 0; i < this.meshes.length; i++) this.meshes[i].material = this.vis[k][isFoliage[i]]; };
      // The LOD view sets each tile's LOD index before its draw (materials are shared between tiles).
      if (this.lodDebug) for (const m of this.meshes) m.onBeforeRender = setLod;
      phase(occ ? 1 : 0);
      renderer.setRenderTarget(target);
      renderer.setClearColor(0x000000, 0);
      renderer.autoClear = true;
      renderer.render(this.tiles, this.camera);
      if (occ && this.occMode !== 'notest') {
        // Pyramid + cluster tests from the phase-1 depth, then the newly visible clusters.
        occ.cull(renderer, target.depthTexture!, target.width, target.height, this.meshes, this.camera);
        if (this.occMode === 'full') {
          phase(2);
          renderer.setRenderTarget(target);
          renderer.autoClear = false;
          renderer.render(this.tiles, this.camera);
          renderer.autoClear = true;
        }
        occ.swap();
      }
      for (let i = 0; i < this.meshes.length; i++) {
        const m = this.meshes[i]; m.material = this.materials[i]; delete (m as Partial<THREE.Mesh>).onBeforeRender;
      }
      for (const pair of this.vis) for (const v of pair) v.uniforms.uLod.value = 0;
      renderer.setClearColor(this.clear, clearAlpha);
      shadow.autoUpdate = autoUpdate; shadow.needsUpdate = needsUpdate;
      // 2. Forward pass for everything else (sky, beacons); refreshes the shadow map when it is due.
      // Tiles leave the camera's layers so the forward pass skips them, but three.js only lets objects
      // the camera can see cast shadows: on a shadow refresh, tiles that cast directly (near foliage)
      // stay on their layers and draw zero instances in colour (onBeforeShadow is a separate hook).
      const refresh = shadow.enabled && (autoUpdate || needsUpdate);
      for (const m of this.meshes) {
        if (refresh && m.castShadow) { m.onBeforeRender = skipColour; m.onAfterRender = restoreColour; }
        else m.layers.set(1);
      }
      renderer.setRenderTarget(inputBuffer);
      renderer.render(this.scene, this.camera);
      needsUpdate = shadow.needsUpdate;
      for (let i = 0; i < this.meshes.length; i++) { const m = this.meshes[i]; m.layers.mask = this.masks[i]; delete (m as Partial<THREE.Mesh>).onBeforeRender; delete (m as Partial<THREE.Mesh>).onAfterRender; }
      // 3. Deferred shading: one full-screen pass, depth-tested against the forward layer.
      shadow.autoUpdate = shadow.needsUpdate = false;
      for (const o of this.scene.children) if (!(o as THREE.Light).isLight && o !== this.quad) this.hide(o);
      this.quad.visible = true;
      this.camera.updateMatrixWorld();
      this.visUniforms.uInvViewProj.value.multiplyMatrices(this.camera.matrixWorld, this.camera.projectionMatrixInverse);
      renderer.autoClear = false;
      renderer.render(this.scene, this.camera);
    } finally {
      for (let i = 0; i < this.meshes.length; i++) {
        const m = this.meshes[i]; m.material = this.materials[i]; m.layers.mask = this.masks[i];
        delete (m as Partial<THREE.Mesh>).onBeforeRender; delete (m as Partial<THREE.Mesh>).onAfterRender;
      }
      this.quad.visible = false;
      this.unhide();
      renderer.autoClear = autoClear;
      renderer.setClearColor(this.clear, clearAlpha);
      shadow.autoUpdate = autoUpdate; shadow.needsUpdate = needsUpdate;
    }
  }

  dispose() { this.target?.dispose(); this.target = null; }
}
