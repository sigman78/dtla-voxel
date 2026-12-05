import * as THREE from 'three';

// Renderer v2 research: mixed-resolution far field. Tiles whose nearest point lies beyond
// `split` x the focus distance (where the tilt-shift depth blur already softens the image) are
// shaded into a reduced-resolution colour+depth layer, then composited behind the full-resolution
// near layer with a depth-tested, depth-writing full-screen pass (N8AO and the blur still read
// one coherent depth buffer). Vertex work is unchanged; fragment work for far tiles drops by scale^2.
export class FarField {
  enabled = true;
  split = 1.5;
  scale = 0.5;
  readonly stats = { near: 0, far: 0 };
  private target: THREE.WebGLRenderTarget | null = null;
  private readonly quadScene = new THREE.Scene();
  private readonly quadCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  private readonly material: THREE.ShaderMaterial;
  private readonly box = new THREE.Box3();
  private readonly point = new THREE.Vector3();
  private readonly near: THREE.Object3D[] = [];
  private readonly far: THREE.Object3D[] = [];
  private readonly hidden: THREE.Object3D[] = [];

  constructor(
    private readonly scene: THREE.Scene,
    private readonly camera: THREE.PerspectiveCamera,
    private readonly tiles: THREE.Group,
    private readonly focus: () => number,
  ) {
    this.material = new THREE.ShaderMaterial({
      uniforms: { tColor: { value: null }, tDepth: { value: null } },
      vertexShader: 'varying vec2 vUv; void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }',
      fragmentShader: `uniform sampler2D tColor; uniform sampler2D tDepth; varying vec2 vUv;
        void main() { gl_FragColor = texture2D(tColor, vUv); gl_FragDepth = texture2D(tDepth, vUv).r; }`,
      depthTest: true, depthWrite: true, depthFunc: THREE.LessEqualDepth,
    });
    const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this.material);
    quad.frustumCulled = false;
    this.quadScene.add(quad);
  }

  // Wrap the composer's scene RenderPass.
  install(pass: { render: (...args: never[]) => void }) {
    const original = pass.render.bind(pass);
    pass.render = ((renderer: THREE.WebGLRenderer, inputBuffer: THREE.WebGLRenderTarget, ...rest: never[]) => {
      if (!this.enabled || !this.classify()) return original(renderer as never, inputBuffer as never, ...rest);
      this.renderSplit(renderer, inputBuffer);
    }) as typeof pass.render;
  }

  private classify() {
    const limit = this.split * this.focus(), eye = this.camera.position;
    this.near.length = this.far.length = 0;
    for (const m of this.tiles.children as THREE.Mesh[]) {
      if (!m.visible) continue;
      this.box.copy(m.geometry.boundingBox!).applyMatrix4(m.matrixWorld);
      (this.box.clampPoint(eye, this.point).distanceTo(eye) > limit ? this.far : this.near).push(m);
    }
    this.stats.near = this.near.length; this.stats.far = this.far.length;
    return this.far.length > 0;
  }

  private hide(list: Iterable<THREE.Object3D>) { for (const o of list) if (o.visible) { o.visible = false; this.hidden.push(o); } }
  private unhide() { for (const o of this.hidden) o.visible = true; this.hidden.length = 0; }

  private renderSplit(renderer: THREE.WebGLRenderer, inputBuffer: THREE.WebGLRenderTarget) {
    const w = Math.max(1, Math.round(inputBuffer.width * this.scale)), h = Math.max(1, Math.round(inputBuffer.height * this.scale));
    if (!this.target || this.target.width !== w || this.target.height !== h) {
      this.target?.dispose();
      this.target = new THREE.WebGLRenderTarget(w, h, { type: THREE.HalfFloatType, depthBuffer: true });
      this.target.depthTexture = new THREE.DepthTexture(w, h, THREE.FloatType);
      this.material.uniforms.tColor.value = this.target.texture;
      this.material.uniforms.tDepth.value = this.target.depthTexture;
    }
    const autoClear = renderer.autoClear;
    try {
      // Near layer first: it also refreshes the shadow map while near casters (fine foliage) are visible.
      // Lights stay; everything else outside the tile group (sky, terrain, beacons) goes to the far layer.
      for (const o of this.scene.children) if (o !== this.tiles && !(o as THREE.Light).isLight) this.hide([o]);
      this.hide(this.far);
      renderer.setRenderTarget(inputBuffer);
      renderer.autoClear = true;
      renderer.render(this.scene, this.camera);
      this.unhide();
      // Far layer at reduced resolution, reusing the shadow map just rendered.
      this.hide(this.near);
      const autoUpdate = renderer.shadowMap.autoUpdate, needsUpdate = renderer.shadowMap.needsUpdate;
      renderer.shadowMap.autoUpdate = false; renderer.shadowMap.needsUpdate = false;
      renderer.setRenderTarget(this.target);
      renderer.render(this.scene, this.camera);
      renderer.shadowMap.autoUpdate = autoUpdate; renderer.shadowMap.needsUpdate = needsUpdate;
      this.unhide();
      // Composite behind the near layer.
      renderer.setRenderTarget(inputBuffer);
      renderer.autoClear = false;
      renderer.render(this.quadScene, this.quadCamera);
    } finally {
      this.unhide();
      renderer.autoClear = autoClear;
    }
  }

  dispose() { this.target?.dispose(); this.target = null; }
}
