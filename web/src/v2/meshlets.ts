import * as THREE from 'three';
import { POOL_WIDTH, POOL_WIDTH_LOG2, QuadPool, RangeAllocator } from './quadPool';
import { SLOT_CAPACITY } from './occlusion';

// Renderer v2 ("meshlets"): the worker orders each tile's quads by face direction, then
// spatially (Morton), and cuts them into clusters of CLUSTER_QUADS. One instanced draw per tile
// renders the clusters listed in a small per-pass instance attribute; an instance is a whole
// cluster (4 x CLUSTER_QUADS pulled vertices), not v1's single four-vertex quad.
// Per-pass lists drop clusters outside the pass frustum and clusters whose faces all point
// away from the eye (colour) or toward the sun (the shadow pass rasterizes back faces only).
// Both culls are lossless.
export { CLUSTER_QUADS } from './clusterize';
import { CLUSTER_QUADS } from './clusterize';
// Cluster metadata, 8 x uint16: lo x/y/z, hi x/y/z (tile-local three.js axes), direction, count.
export const CLUSTER_FIELDS = 8;

export const POOL_PARS = `
uniform highp usampler2D uQuadPool;
attribute uvec2 qCluster; // absolute pool start; quad count | cluster slot << 7
vec3 qOrigin; vec2 qSize; float qPal; vec2 qFlags; uint qSlot; uint qCount; bool qDead;
void loadQuad() {
  uint v = uint(gl_VertexID), slot = v >> 2u;
  qSlot = v & 3u;
  qCount = qCluster.y & 127u;
  qDead = slot >= qCount;
  uint q = qCluster.x + min(slot, qCount - 1u);
  uvec4 t = texelFetch(uQuadPool, ivec2(int(q & ${POOL_WIDTH - 1}u), int(q >> ${POOL_WIDTH_LOG2}u)), 0);
  qOrigin = vec3(float(t.x & 65535u), float(t.x >> 16u), float(t.y & 65535u));
  qSize = vec2(float(t.y >> 16u), float(t.z & 65535u));
  qPal = float(t.z >> 16u);
  qFlags = vec2(float(t.w & 65535u), float(t.w >> 16u));
}
vec3 quadPosition() {
  uint axis = (uint(qFlags.x) & 7u) >> 1u;
  uint corner = (uint(qFlags.y) >> (8u + qSlot * 2u)) & 3u;
  vec2 uv = vec2(float(corner & 1u), float(corner >> 1u)) * qSize;
  return qOrigin + (axis == 0u ? vec3(0.0, uv.y, uv.x) : axis == 1u ? vec3(uv.y, uv.x, 0.0) : vec3(uv.x, 0.0, uv.y));
}
`;
// Unused slots of a partial cluster collapse outside the clip volume.
export const POOL_KILL = 'if (qDead) gl_Position = vec4(2.0, 2.0, 2.0, 1.0);';

const NORMALS = [[-1, 0, 0], [1, 0, 0], [0, 0, -1], [0, 0, 1], [0, -1, 0], [0, 1, 0]];
// Normal index to the three.js component of its plane coordinate.
const PLANE = [0, 0, 2, 2, 1, 1];

function makeDepthMaterial(pool: QuadPool, distance: boolean) {
  const mat = distance ? new THREE.MeshDistanceMaterial() : new THREE.MeshDepthMaterial({ depthPacking: THREE.RGBADepthPacking });
  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uQuadPool = pool.uniform;
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\n' + POOL_PARS)
      .replace('#include <begin_vertex>', 'loadQuad(); vec3 transformed = quadPosition();')
      .replace('#include <project_vertex>', '#include <project_vertex>\n' + POOL_KILL);
  };
  mat.customProgramCacheKey = () => `voxel-pool-depth-v2-${distance}`;
  return mat;
}

export interface MeshletConfig {
  cameraDirection: boolean; cameraFrustum: boolean; lightDirection: boolean; lightFrustum: boolean;
  // Lossy: skip camera clusters projecting below this many pixels (0 = off).
  minPixels: number;
  // Lossy: skip shadow clusters whose largest extent is below this many metres (0 = off).
  shadowMinSize: number;
}

// Renderer v3: receives each tile's cluster table at its global slots (web/src/v3/v3.ts).
export interface ClusterSink {
  clusters(slotStart: number, clusters: Uint16Array, starts: Uint32Array): void;
}

export class Meshlets {
  clusterSink: ClusterSink | null = null;
  readonly pool: QuadPool;
  // Per-tile copies of the cluster-ordered records: only the in-page benchmark's A/B variants need them.
  private readonly keepRecords: boolean;
  // Global cluster slots (occlusion bits); slot = slotStart + cluster index.
  private readonly slots = new RangeAllocator(SLOT_CAPACITY);
  readonly depth: THREE.Material;
  readonly distance: THREE.Material;
  // Research oracle: absolute pool starts of clusters known to be hidden (static camera only).
  occluded: Set<number> | null = null;
  config: MeshletConfig = { cameraDirection: true, cameraFrustum: true, lightDirection: true, lightFrustum: true, minPixels: 0, shadowMinSize: 0 };
  readonly stats = { clusters: 0, drawn: 0, quads: 0, drawnQuads: 0, cpuMs: 0, lightClusters: 0, lightDrawn: 0, lightQuads: 0, lightDrawnQuads: 0, lightCpuMs: 0 };
  private readonly frustum = new THREE.Frustum();
  private readonly matrix = new THREE.Matrix4();
  private readonly box = new THREE.Box3();
  private readonly lightDir = new THREE.Vector3();

  constructor({ maxRows = Infinity, keepRecords = false }: { maxRows?: number; keepRecords?: boolean } = {}) {
    this.pool = new QuadPool(512, maxRows);
    this.keepRecords = keepRecords;
    this.depth = makeDepthMaterial(this.pool, false);
    this.distance = makeDepthMaterial(this.pool, true);
  }

  // records: v2 cluster order. The pool copy is what renders. Null when the pool is full (it cannot grow
  // past the GPU's texture size): the caller drops the tile rather than failing every frame.
  geometry(records: Uint16Array, clusters: Uint16Array, bounds: number[]) {
    const quads = records.length >> 3, start = this.pool.allocate(quads);
    if (start < 0) return null;
    this.pool.write(start, records);
    const n = clusters.length / CLUSTER_FIELDS, starts = new Uint32Array(n);
    for (let c = 0, s = start; c < n; c++) { starts[c] = s; s += clusters[c * CLUSTER_FIELDS + 7]; }
    const geo = this.instances(n);
    const slotStart = this.slots.allocate(n);
    this.clusterSink?.clusters(slotStart, clusters, starts);
    geo.userData = { meshlet: true, records: this.keepRecords ? records : null, clusters, starts, poolStart: start, quads, poolBytes: quads * 16, complete: true, slotStart };
    this.fill(geo, null);
    geo.boundingBox = new THREE.Box3(new THREE.Vector3(...bounds.slice(0, 3)), new THREE.Vector3(...bounds.slice(3, 6)));
    geo.boundingSphere = geo.boundingBox.getBoundingSphere(new THREE.Sphere());
    return geo;
  }

  // Separate instance lists for the shadow pass; the pool range is shared.
  twin(source: THREE.BufferGeometry) {
    const geo = this.instances(source.userData.starts.length);
    geo.userData = { ...source.userData, twin: true };
    this.fill(geo, null);
    geo.boundingBox = source.boundingBox!.clone();
    geo.boundingSphere = source.boundingSphere!.clone();
    return geo;
  }

  release(geo: THREE.BufferGeometry) {
    const u = geo.userData;
    if (u.meshlet && !u.twin && !u.released) { u.released = true; this.pool.release(u.poolStart, u.quads); this.slots.release(u.slotStart, u.starts.length); }
  }

  private instances(clusters: number) {
    const geo = new THREE.InstancedBufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute([0, 0, 0, 1, 0, 0, 2, 0, 0, 3, 0, 0], 3));
    const index = new Uint16Array(CLUSTER_QUADS * 6);
    for (let q = 0; q < CLUSTER_QUADS; q++) index.set([q * 4, q * 4 + 1, q * 4 + 2, q * 4, q * 4 + 2, q * 4 + 3], q * 6);
    geo.setIndex(new THREE.BufferAttribute(index, 1));
    const list = new THREE.InstancedBufferAttribute(new Uint32Array(Math.max(1, clusters) * 2), 2);
    list.gpuType = THREE.IntType;
    list.setUsage(THREE.DynamicDrawUsage);
    geo.setAttribute('qCluster', list);
    // Packed cluster bounds per listed instance (occlusion tests): lo.x|lo.y, lo.z|hi.x, hi.y|hi.z.
    const bounds = new THREE.InstancedBufferAttribute(new Uint32Array(Math.max(1, clusters) * 3), 3);
    bounds.gpuType = THREE.IntType;
    bounds.setUsage(THREE.DynamicDrawUsage);
    geo.setAttribute('qBounds', bounds);
    return geo;
  }

  // Rebuild one geometry's instance list. eye: tile-local eye (camera) or null; L: direction to the sun or null.
  private fill(geo: THREE.BufferGeometry, cull: { eye?: number[]; light?: THREE.Vector3; frustum?: THREE.Frustum; origin?: THREE.Vector3; occluded?: Set<number> | null;
    // Lossy: local eye + pixels per metre at 1 m + threshold; minimum world size.
    detail?: { eye: number[]; focal: number; min: number }; minSize?: number } | null) {
    const { clusters, starts } = geo.userData as { clusters: Uint16Array; starts: Uint32Array };
    const attr = geo.attributes.qCluster as THREE.InstancedBufferAttribute, list = attr.array as Uint32Array;
    const battr = geo.attributes.qBounds as THREE.InstancedBufferAttribute, blist = battr.array as Uint32Array, slotStart = geo.userData.slotStart as number;
    const n = starts.length, detail = cull?.detail, minSize = cull?.minSize ?? 0, occluded = cull?.occluded, eye = cull?.eye, light = cull?.light, frustum = cull?.frustum, o = cull?.origin;
    let k = 0, drawnQuads = 0, quads = 0;
    // Direction culling is per face direction; precompute which directions survive.
    const keepDir = [true, true, true, true, true, true];
    if (light) for (let d = 0; d < 6; d++) {
      const nn = NORMALS[d];
      keepDir[d] = nn[0] * light.x + nn[1] * light.y + nn[2] * light.z < 0;
    }
    const planes = frustum?.planes;
    for (let c = 0; c < n; c++) {
      const b = c * CLUSTER_FIELDS, dir = clusters[b + 6], count = clusters[b + 7];
      quads += count;
      if (!keepDir[dir]) continue;
      if (occluded?.has(starts[c])) continue;
      if (minSize > 0 && Math.max(clusters[b + 3] - clusters[b], clusters[b + 4] - clusters[b + 1], clusters[b + 5] - clusters[b + 2]) < minSize) continue;
      if (detail) {
        const e = detail.eye;
        const dx = Math.max(clusters[b] - e[0], 0, e[0] - clusters[b + 3]);
        const dy = Math.max(clusters[b + 1] - e[1], 0, e[1] - clusters[b + 4]);
        const dz = Math.max(clusters[b + 2] - e[2], 0, e[2] - clusters[b + 5]);
        const size = Math.max(clusters[b + 3] - clusters[b], clusters[b + 4] - clusters[b + 1], clusters[b + 5] - clusters[b + 2]);
        if (size * detail.focal < detail.min * Math.sqrt(dx * dx + dy * dy + dz * dz)) continue;
      }
      if (eye) {
        const a = PLANE[dir];
        // A face is visible only with the eye strictly in front of its plane.
        if (dir & 1 ? eye[a] <= clusters[b + a] : eye[a] >= clusters[b + 3 + a]) continue;
      }
      if (planes && o) {
        let outside = false;
        for (let i = 0; i < 6 && !outside; i++) {
          const pn = planes[i].normal;
          const x = (pn.x > 0 ? clusters[b + 3] : clusters[b]) + o.x;
          const y = (pn.y > 0 ? clusters[b + 4] : clusters[b + 1]) + o.y;
          const z = (pn.z > 0 ? clusters[b + 5] : clusters[b + 2]) + o.z;
          outside = pn.x * x + pn.y * y + pn.z * z + planes[i].constant < 0;
        }
        if (outside) continue;
      }
      list[k * 2] = starts[c]; list[k * 2 + 1] = (count | ((slotStart + c) << 7)) >>> 0;
      blist[k * 3] = clusters[b] | (clusters[b + 1] << 16); blist[k * 3 + 1] = clusters[b + 2] | (clusters[b + 3] << 16); blist[k * 3 + 2] = clusters[b + 4] | (clusters[b + 5] << 16);
      k++;
      drawnQuads += count;
    }
    (geo as THREE.InstancedBufferGeometry).instanceCount = k;
    attr.clearUpdateRanges();
    attr.addUpdateRange(0, Math.max(1, k) * 2);
    attr.needsUpdate = true;
    battr.clearUpdateRanges();
    battr.addUpdateRange(0, Math.max(1, k) * 3);
    battr.needsUpdate = true;
    return { clusters: n, drawn: k, quads, drawnQuads };
  }

  // Colour pass. Meshes that also cast shadows (fine foliage) keep complete lists: the shadow
  // pass reuses their geometry.
  cullCamera(meshes: Iterable<THREE.Mesh>, camera: THREE.Camera, viewHeight = 0) {
    const t = performance.now(), s = this.stats, cfg = this.config;
    s.clusters = s.drawn = s.quads = s.drawnQuads = 0;
    camera.updateMatrixWorld();
    this.frustum.setFromProjectionMatrix(this.matrix.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse));
    // Pixels per metre at unit distance (perspective projection element [5] = cot(fov/2)).
    const focal = cfg.minPixels > 0 && viewHeight > 0 ? camera.projectionMatrix.elements[5] * viewHeight / 2 : 0;
    for (const mesh of meshes) {
      const geo = mesh.geometry;
      if (!geo.userData.meshlet || !mesh.visible) continue;
      // A caster may sit outside the camera frustum yet shade the view: restore its complete list
      // before any camera early-out (it may have been camera-culled while it was not casting).
      if (mesh.castShadow) {
        if (!geo.userData.complete) { this.fill(geo, null); geo.userData.complete = true; }
        s.quads += geo.userData.quads; s.drawnQuads += geo.userData.quads;
        continue;
      }
      if (!this.frustum.intersectsBox(this.box.copy(geo.boundingBox!).applyMatrix4(mesh.matrixWorld))) continue;
      geo.userData.complete = false;
      const eye = [camera.position.x - mesh.position.x, camera.position.y - mesh.position.y, camera.position.z - mesh.position.z];
      const r = this.fill(geo, {
        eye: cfg.cameraDirection ? eye : undefined, detail: focal ? { eye, focal, min: cfg.minPixels } : undefined,
        frustum: cfg.cameraFrustum ? this.frustum : undefined, origin: mesh.position, occluded: this.occluded,
      });
      s.clusters += r.clusters; s.drawn += r.drawn; s.quads += r.quads; s.drawnQuads += r.drawnQuads;
    }
    s.cpuMs = performance.now() - t;
  }

  // Shadow pass, for shadow proxies (twins). Call after scene matrices are current.
  cullLight(meshes: Iterable<THREE.Mesh>, light: THREE.DirectionalLight) {
    const t = performance.now(), s = this.stats, cfg = this.config;
    s.lightClusters = s.lightDrawn = s.lightQuads = s.lightDrawnQuads = 0;
    light.shadow.updateMatrices(light);
    const frustum = light.shadow.getFrustum();
    this.lightDir.setFromMatrixPosition(light.matrixWorld).sub(this.box.min.setFromMatrixPosition(light.target.matrixWorld)).normalize();
    for (const mesh of meshes) {
      const geo = mesh.geometry;
      if (!geo.userData.meshlet || !mesh.visible || !mesh.castShadow) continue;
      if (!frustum.intersectsBox(this.box.copy(geo.boundingBox!).applyMatrix4(mesh.matrixWorld))) continue;
      const r = this.fill(geo, { light: cfg.lightDirection ? this.lightDir : undefined, frustum: cfg.lightFrustum ? frustum : undefined, origin: mesh.position, minSize: cfg.shadowMinSize });
      s.lightClusters += r.clusters; s.lightDrawn += r.drawn; s.lightQuads += r.quads; s.lightDrawnQuads += r.drawnQuads;
    }
    s.lightCpuMs = performance.now() - t;
  }
}
