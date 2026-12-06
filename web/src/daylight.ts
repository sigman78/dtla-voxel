import { BALANCED_PROFILE } from './performanceProfile';
import * as THREE from 'three';
import { Sky } from './sky';
import { beam, sunAt } from './sun';
import { clamp, lerp, smooth } from './util';
import type { VoxelUniforms } from './voxelMaterial';

// Share of windows lit after dark: up to ~45 % in the evening (whenever dusk falls), down to ~20 % at 2 am and
// ~12 % before dawn; next to nothing by day (night: 0 by day .. 1 after dusk)
export function litShare(hour: number, night: number) {
  const h = ((hour % 24) + 24) % 24;
  const curve = h >= 12 ? (h < 22 ? 0.45 : lerp(0.45, 0.2, (h - 22) / 4))
    : h < 2 ? lerp(0.325, 0.2, h / 2) : h < 5 ? lerp(0.2, 0.12, (h - 2) / 3) : lerp(0.12, 0.25, smooth(5, 6.5, h));
  return curve * (0.06 + 0.94 * night);
}

export class Daylight {
  get shadowDirty() { return this.sun.shadow.needsUpdate; }
  hour = 0;
  exposure = 1.15;
  day = 306;
  night = 0;
  readonly sky = new Sky();
  uniforms: VoxelUniforms | null = null;
  bloom: { intensity: number } | null = null;
  private readonly sun = new THREE.DirectionalLight(0xffffff, 3);
  private readonly hemi = new THREE.HemisphereLight(0xbfd6ff, 0x6b5a48, 0.6);
  private pmrem: THREE.PMREMGenerator;
  private readonly lightDir = new THREE.Vector3(0, 1, 0);
  private env: THREE.WebGLRenderTarget | null = null;
  private envKey = '';
  private shadowX = NaN;
  private shadowZ = NaN;
  private shadowRadius = NaN;
  private shadowMapSize = 0;
  private shadowHeight = NaN;
  private readonly shadowCenter = new THREE.Vector3();
  private readonly shadowUp = new THREE.Vector3(0, 1, 0);
  private readonly shadowInverse = new THREE.Matrix4();
  private readonly shadowCorner = new THREE.Vector3();
  private readonly shadowBounds = new THREE.Box3();
  private northTheta = 0;
  private sunY = 1;

  constructor(private readonly renderer: THREE.WebGLRenderer, private readonly scene: THREE.Scene,
    private readonly profile = BALANCED_PROFILE.shadows) {
    const sun = this.sun, size = Math.min(profile.mapSize, renderer.capabilities.maxTextureSize);
    sun.castShadow = true;
    renderer.shadowMap.autoUpdate = false;
    this.invalidateShadow();
    sun.shadow.mapSize.set(size, size);
    sun.shadow.bias = -0.0004;
    sun.shadow.radius = profile.filterRadius;
    scene.add(sun, sun.target, this.hemi, this.sky.mesh);
    this.pmrem = new THREE.PMREMGenerator(renderer);
  }

  // Both gates must be opened: the renderer skips the shadow pass while the scene is unchanged.
  invalidateShadow() { this.renderer.shadowMap.needsUpdate = this.sun.shadow.needsUpdate = true; }
  // Renderer v3 has no shadow map: a pending three.js shadow update would otherwise keep the loop redrawing.
  shadowRendered() { this.renderer.shadowMap.needsUpdate = this.sun.shadow.needsUpdate = false; }
  get direction() { return this.lightDir.clone(); }
  copyDirection(target: THREE.Vector3) { return target.copy(this.lightDir); }
  contextLost() {
    // Dispose old-context listeners/handles while the context is lost, not after restoration.
    this.pmrem.dispose();
    this.env?.dispose(); this.env = null; this.scene.environment = null;
    this.sun.shadow.map?.dispose(); this.sun.shadow.map = null;
  }
  restore() {
    this.pmrem = new THREE.PMREMGenerator(this.renderer);
    this.envKey = '';
    this.apply(this.hour);
    this.invalidateShadow();
  }

  // True-north rotation includes the map's grid rotation and meridian convergence.
  set theta(t: number) { this.northTheta = t; this.sky.north = t; this.apply(this.hour); }

  // a compass bearing (0 north, clockwise) and elevation as a direction in the scene
  skyDir(az: number, el: number) {
    const a = az + this.northTheta;
    return new THREE.Vector3(Math.sin(a) * Math.cos(el), Math.sin(el), -Math.cos(a) * Math.cos(el));
  }

  apply(hour: number) {
    this.hour = hour;
    const { el, az } = sunAt(this.day, hour), elDeg = el * 180 / Math.PI;
    const night = this.night = 1 - smooth(-7, 1, elDeg), day = 1 - night;
    const deep = smooth(-9, -17, elDeg), golden = 1 - smooth(8, 34, elDeg);
    const trueSun = this.skyDir(az, el);
    const dir = elDeg > -2 ? trueSun : new THREE.Vector3(0.45, 0.75, 0.5).normalize(); // artistic night fill, not a calculated moon
    const sun = this.sun, hemi = this.hemi;
    const T = beam(elDeg), lumT = T[0] * 0.2126 + T[1] * 0.7152 + T[2] * 0.0722, sinEl = Math.max(0, Math.sin(el));
    const sky = Math.max(0.22 * sinEl * (1 - lumT), 0.025 * smooth(-7, 2, elDeg)), sunH = lumT * sinEl;
    const adapt = clamp((0.62 / (sunH + sky)) ** 0.72, 1, 8);
    // a touch warmer than the beam alone: the dry, dusty light of the basin
    sun.color.setRGB(1, T[1] / T[0] * 0.97, T[2] / T[0] * 0.9).lerp(new THREE.Color(0xa8acd0), night);
    sun.intensity = lerp(5.9 * lumT * adapt, 0.5, night) * (elDeg > -2 ? smooth(-2, 1, elDeg) * day + night : night);
    this.sunY = dir.y; // shadow biases are sized in fitShadow, from the shadow map's texel
    const skyRel = sky / 0.075 * adapt;
    hemi.color.setRGB(0.68, 0.8, 0.98).lerp(new THREE.Color(1, 0.78, 0.62), golden * 0.5)
      .lerp(new THREE.Color(0x4a447e).lerp(new THREE.Color(0x3e3648), deep), night);
    hemi.groundColor.copy(sun.color).multiplyScalar(0.42).lerp(new THREE.Color(0x4e3a2a), night);
    hemi.intensity = lerp(0.14 * skyRel, lerp(0.95, 0.5, deep), night);
    this.sky.set({ elDeg, sunDir: trueSun, trueSun, golden, night, deep });
    this.lightDir.copy(dir);
    this.shadowRadius = NaN; // Light-direction changes invalidate the numeric fit cache.
    if (this.uniforms) {
      this.uniforms.uNight.value = night;
      this.uniforms.uLit.value = litShare(hour, night);
      this.uniforms.uHorizon.value.copy(this.sky.horizon);
    }
    if (this.bloom) this.bloom.intensity = lerp(0.18, 0.95, night);
    this.scene.fog = new THREE.Fog(this.sky.horizon.clone(), 2400, 9000);
    const key = `${(elDeg / 0.6).toFixed(0)},${(az * 180 / Math.PI / 0.6).toFixed(0)},${this.northTheta}`;
    if (key !== this.envKey) {
      this.env?.dispose();
      this.env = this.pmrem.fromScene(this.sky.envScene(), 0, 1, 10000);
      this.scene.environment = this.env.texture;
      this.envKey = key;
    }
    this.scene.environmentIntensity = lerp(0.38 * Math.min(skyRel, 2), lerp(0.55, 0.3, deep), night);
    const e = lerp(this.exposure, 1, night);
    sun.intensity *= e; hemi.intensity *= e; this.scene.environmentIntensity *= e;
  }

  // haze: thicker than Warsaw's, starting nearer, but never on what the camera looks at
  setFogFrom(dist: number) {
    const fog = this.scene.fog as THREE.Fog | null;
    if (!fog) return;
    fog.near = Math.max(2400, dist);
    fog.far = fog.near + 6500;
  }

  fitShadow(focus: THREE.Vector3, camera: THREE.Camera, viewDist: number, map: THREE.Box3) {
    if (map.isEmpty()) return;
    const sun = this.sun, f = focus, p = this.profile;
    const dist = viewDist + Math.max(0, camera.position.y - (map.min.y + 80));
    const wanted = clamp(dist * p.viewScale, p.minimumRadius, Math.max(map.max.x, map.max.z) * p.maximumMapFraction);
    // Shadows are world-space. Orbit/damping need not redraw an unchanged
    // light-space volume. Keep a padded fit until the requested square escapes
    // it, or zoom has shrunk enough to justify a higher-resolution fit.
    const offset = Math.max(Math.abs(f.x - this.shadowX), Math.abs(f.z - this.shadowZ));
    if (wanted + offset <= this.shadowRadius && wanted >= this.shadowRadius * p.refitShrinkRatio
      && this.shadowMapSize === sun.shadow.mapSize.x && this.shadowHeight === map.max.y) return;
    const R = Math.ceil(wanted * p.coveragePadding / p.radiusQuantum) * p.radiusQuantum, texel = (2 * R) / sun.shadow.mapSize.x;
    const L = this.lightDir;
    this.shadowX = Math.round(f.x / (texel * p.snapTexels)) * texel * p.snapTexels;
    this.shadowZ = Math.round(f.z / (texel * p.snapTexels)) * texel * p.snapTexels;
    this.shadowRadius = R;
    this.shadowMapSize = sun.shadow.mapSize.x; this.shadowHeight = map.max.y;
    const c = this.shadowCenter.set(this.shadowX, 0, this.shadowZ);
    sun.target.position.copy(c);
    sun.position.copy(c).addScaledVector(L, 2500);
    sun.updateMatrixWorld(); sun.target.updateMatrixWorld();
    const inv = this.shadowInverse.lookAt(sun.position, c, this.shadowUp).invert();
    const b = this.shadowBounds.makeEmpty(), corner = this.shadowCorner;
    for (let ix = -1; ix <= 1; ix += 2) for (let iz = -1; iz <= 1; iz += 2) for (let iy = 0; iy <= 1; iy++) {
      corner.set(c.x + ix * R, iy * map.max.y, c.z + iz * R).sub(sun.position).applyMatrix4(inv);
      b.expandByPoint(corner);
    }
    const cam = sun.shadow.camera;
    cam.left = Math.floor(b.min.x / texel) * texel; cam.right = cam.left + Math.ceil((b.max.x - b.min.x) / texel) * texel;
    cam.bottom = Math.floor(b.min.y / texel) * texel; cam.top = cam.bottom + Math.ceil((b.max.y - b.min.y) / texel) * texel;
    cam.near = Math.max(1, -b.max.z - 700); // towers outside the square still cast into it
    cam.far = -b.min.z + 10;
    cam.updateProjectionMatrix();
    // Bound contact error in world space, independently of the coarse caster
    // grid. A vertical receiver offset projects onto the ground as offset /
    // sin(elevation): increasing bias at low sun opened metre-wide light gaps.
    // Scale both offsets down with elevation instead; retain a small floor for
    // the horizon/night-fill transition. No extra geometry or shadow pass.
    const elevation = clamp(this.sunY, p.minimumSunElevation, 1);
    sun.shadow.normalBias = clamp(texel * p.normalBiasTexelScale, p.normalBiasMin, p.normalBiasMax) * elevation;
    sun.shadow.bias = -clamp(texel * p.depthBiasTexelScale, p.depthBiasMin, p.depthBiasMax) * elevation / (cam.far - cam.near);
    this.invalidateShadow();
  }
}
