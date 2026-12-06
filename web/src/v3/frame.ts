import * as THREE from 'three';
import type { Daylight } from '../daylight';
import type { VoxelUniforms } from '../voxelMaterial';

// Renderer v3 frame block: 236 floats, mirrored by `struct Frame` in render-v3/src/shaders/common.wgsl.
export const FRAME_FLOATS = 236;
export const F = {
  viewProj: 0, invViewProj: 16, prevViewProj: 32, planes: 48, cam: 72, viewport: 76, sunDir: 80, sunColor: 84,
  hemiSky: 88, hemiGround: 92, fog: 96, misc: 100, horizon: 104, skyTop: 108, skyMid: 112, skyHorizon: 116,
  skyWarm: 120, skyGround: 124, skyHaze: 128, skySunDir: 132, skyTrueSun: 136, skySunCol: 140, afterglow: 144,
  dusk: 148, city: 152, cloudLit: 156, cloudDark: 160, landmarks: 164, crown: 188, spire: 196, post: 204,
  options: 208, shadow: 212, raster: 216, bloom: 220, dof: 224, temporal: 228, aa: 232,
} as const;

export interface FrameOptions {
  debugClusters: boolean;
  // F4: tint tiles by LOD (v1's colours).
  debugLod?: boolean;
  occlusion: boolean;
  shadows: boolean;
  ao: boolean;
  aoRadius: number;
  // Experimental compute rasterization of clusters at most swrExtent pixels across.
  swr: boolean;
  swrExtent: number;
  // Post chain (v2's look): bloom, depth of field, SMAA; temporal accumulation of the traced light.
  bloom: boolean;
  dof: boolean;
  // Depth of field as a thin lens (dof.wgsl); false: v2's depth blur (tilt shift). dofScale: the lens's
  // background blur relative to v2's largest radius.
  dofLens: boolean;
  dofScale: number;
  smaa: boolean;
  rtStats?: boolean;
  rtNoMid?: boolean;
  sunInterleave: boolean;
  accumulate: boolean;
}

// Per-frame inputs from the v2 post chain (web/src/post.ts) and the accumulation state (v3.ts).
export interface FramePost {
  bloomIntensity: number;
  dof: { enabled: boolean; focus: number; strength: number; maxPx: number };
  // History caps (samples) this frame: sun, AO.
  sunCap: number;
  aoCap: number;
}

interface SkyUniforms { [k: string]: { value: THREE.Color | THREE.Vector3 | number } }

const proj = new THREE.Matrix4(), viewProj = new THREE.Matrix4(), inv = new THREE.Matrix4(), cull = new THREE.Matrix4();
const frustum = new THREE.Frustum(), dir = new THREE.Vector3(), forward = new THREE.Vector3();

export class FrameBlock {
  readonly data = new Float32Array(FRAME_FLOATS);
  private hasPrev = false;

  // Reverse-Z with an infinite far plane: depth = near / -z, 1 at the near plane, 0 at infinity.
  update(camera: THREE.PerspectiveCamera, width: number, height: number, time: number, scene: THREE.Scene, daylight: Daylight,
    uniforms: VoxelUniforms, meta: { W: number; D: number; H: number; base: number }, options: FrameOptions, post: FramePost) {
    const d = this.data;
    camera.updateMatrixWorld();
    // Last frame's projection for occlusion reprojection.
    d.copyWithin(F.prevViewProj, F.viewProj, F.viewProj + 16);
    const f = camera.zoom / Math.tan(THREE.MathUtils.degToRad(camera.fov) / 2), near = camera.near;
    proj.set(f / camera.aspect, 0, 0, 0, 0, f, 0, 0, 0, 0, 0, near, 0, 0, -1, 0);
    viewProj.multiplyMatrices(proj, camera.matrixWorldInverse);
    d.set(viewProj.elements, F.viewProj);
    if (!this.hasPrev) { d.set(viewProj.elements, F.prevViewProj); this.hasPrev = true; }
    d.set(inv.copy(viewProj).invert().elements, F.invViewProj);
    // Culling keeps the finite far plane, as v1/v2 do.
    frustum.setFromProjectionMatrix(cull.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse));
    frustum.planes.forEach((p, i) => d.set([p.normal.x, p.normal.y, p.normal.z, p.constant], F.planes + i * 4));
    d.set([camera.position.x, camera.position.y, camera.position.z, time], F.cam);
    d.set([width, height, 1 / width, 1 / height], F.viewport);

    const sun = scene.children.find((o): o is THREE.DirectionalLight => o instanceof THREE.DirectionalLight)!;
    const hemi = scene.children.find((o): o is THREE.HemisphereLight => o instanceof THREE.HemisphereLight)!;
    daylight.copyDirection(dir);
    d.set([dir.x, dir.y, dir.z, daylight.night], F.sunDir);
    d.set([sun.color.r * sun.intensity, sun.color.g * sun.intensity, sun.color.b * sun.intensity, uniforms.uLit.value], F.sunColor);
    const hi = hemi.intensity;
    d.set([hemi.color.r * hi, hemi.color.g * hi, hemi.color.b * hi, scene.environmentIntensity], F.hemiSky);
    d.set([hemi.groundColor.r * hi, hemi.groundColor.g * hi, hemi.groundColor.b * hi, uniforms.uAlbedo.value], F.hemiGround);
    const fog = scene.fog as THREE.Fog | null;
    d.set([fog?.color.r ?? 0, fog?.color.g ?? 0, fog?.color.b ?? 0, fog?.near ?? 1e9], F.fog);
    d.set([fog?.far ?? 2e9, meta.W, meta.D, camera.position.y + meta.base], F.misc);
    const sky = daylight.sky.uniforms as unknown as SkyUniforms;
    const c = (k: string) => { const v = sky[k].value as THREE.Color; return [v.r, v.g, v.b]; };
    const v3 = (k: string) => { const v = sky[k].value as THREE.Vector3; return [v.x, v.y, v.z]; };
    const n = (k: string) => sky[k].value as number;
    const h = uniforms.uHorizon.value;
    d.set([h.r, h.g, h.b, n('uNorth')], F.horizon);
    camera.getWorldDirection(forward);
    d.set([...c('uTop'), n('uGolden')], F.skyTop);
    d.set([...c('uMid'), n('uDeep')], F.skyMid);
    d.set([...c('uHorizon'), n('uMountains')], F.skyHorizon);
    d.set([...c('uWarm'), forward.x], F.skyWarm);
    d.set([...c('uGround'), forward.y], F.skyGround);
    d.set([...c('uHaze'), forward.z], F.skyHaze);
    d.set([...v3('uSunDir'), 0], F.skySunDir);
    d.set([...v3('uTrueSun'), 0], F.skyTrueSun);
    d.set([...c('uSunCol'), 0], F.skySunCol);
    d.set([...c('uAfterglow'), 0], F.afterglow);
    d.set([...c('uDusk'), 0], F.dusk);
    d.set([...c('uCityGlow'), 0], F.city);
    d.set([...c('uCloudLit'), 0], F.cloudLit);
    d.set([...c('uCloudDark'), 0], F.cloudDark);
    uniforms.uLandmarkFrames.value.forEach((v, i) => d.set([v.x, v.y, v.z, v.w], F.landmarks + i * 4));
    d.set(uniforms.uLandmarkCrownBases.value.slice(0, 8), F.crown);
    d.set(uniforms.uLandmarkSpireBases.value.slice(0, 8), F.spire);
    d.set([1, 0.15, 0.06, 0.45], F.post);
    d[F.options] = options.debugClusters ? 1 : 0;
    d[F.options + 1] = options.occlusion ? 1 : 0;
    // w: nothing solid above this height (rays rising past it escape).
    d.set([options.shadows ? 1 : 0, options.ao ? 1 : 0, options.aoRadius, meta.H + 2], F.shadow);
    // z: the F4 LOD view.
    d.set([options.swr ? 1 : 0, options.swrExtent, options.debugLod ? 1 : 0, 0], F.raster);
    // v2's BloomEffect settings (web/src/post.ts); its intensity follows the daylight.
    d.set([options.bloom ? post.bloomIntensity : 0, 0.92, 0.15, 0.55], F.bloom);
    const dof = post.dof;
    d.set([dof.focus, options.dof && dof.enabled ? dof.strength : 0, options.dofLens ? dof.maxPx * options.dofScale : dof.maxPx, options.dofLens ? 1 : 0], F.dof);
    // x: the frame index, written by the renderer.
    d.set([0, options.accumulate ? 1 : 0, options.accumulate ? post.sunCap : 0, options.accumulate ? post.aoCap : 0], F.temporal);
    d.set([options.smaa ? 1 : 0, options.rtStats ? 1 : 0, options.rtNoMid ? 1 : 0, options.sunInterleave ? 1 : 0], F.aa);
    return d;
  }
}
