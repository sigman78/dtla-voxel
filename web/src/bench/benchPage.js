// In-page half of the render benchmark (see tools/bench-render.mjs and src/bench/benchMode.ts).
// Self-contained: Playwright serializes PAGE into the page, and the in-browser runner calls it directly.
// Needs window.__three and window.__bench (main.ts exposes __bench with ?bench).
/* eslint-disable */
export const PAGE = () => {
  const B = window.__bench, { renderer, post, daylight, camera, controls, scene } = window.__three;
  const S = B.streamer, gl = renderer.getContext(), timer = gl.getExtension('EXT_disjoint_timer_query_webgl2');
  const p = window.__rb = { data: {}, active: false, pending: [], epoch: 0, forceShadows: false, variant: 'base', sync: false };
  // Variants toggle the visibility buffer from this baseline (off), whatever the page's default is.
  if (window.__three.visibility) window.__three.visibility.enabled = false;
  // Without EXT_disjoint_timer_query (Safari, many mobile browsers) p.sync times each composer pass
  // CPU-side up to a forced 1-pixel readback: submit + GPU execution, comparable across variants on one device.
  const syncTarget = new B.THREE.WebGLRenderTarget(1, 1), syncPixel = new Uint8Array(4);
  renderer.setRenderTarget(syncTarget); renderer.clear(); renderer.setRenderTarget(null);
  const sync = () => renderer.readRenderTargetPixels(syncTarget, 0, 0, 1, 1, syncPixel);
  const record = (k, v) => { if (p.active) (p.data[k] ??= []).push(v); };
  // Freeze selection/streaming: identical tile sets for every variant.
  S.update = () => {}; S.flush = () => {};
  const meshes = () => [...S.nodes.values()].filter(n => n.mesh).map(n => n.mesh);
  // v1 geometry carries records as its instance buffer; v2 keeps the cluster-ordered copy in userData.
  const recordsOf = g => g.attributes.qOrigin?.data.array ?? g.userData.records;
  const proxies = () => [...B.shadowTiles.proxies.values()];
  p.keys = [...S.nodes.values()].filter(n => n.mesh?.visible).map(n => n.key).sort();
  for (const [i, pass] of post.composer.passes.entries()) {
    const fn = pass.render;
    pass.render = function (...a) {
      const q = timer && p.active ? gl.createQuery() : null;
      if (q) gl.beginQuery(timer.TIME_ELAPSED_EXT, q);
      if (p.sync && p.active && i === 0) sync();
      const t = performance.now(), v = fn.apply(this, a);
      record(`pass${i}CpuMs`, performance.now() - t);
      if (p.sync && p.active) { sync(); record(`pass${i}SyncMs`, performance.now() - t); }
      if (q) { gl.endQuery(timer.TIME_ELAPSED_EXT); p.pending.push({ q, k: `pass${i}GpuMs`, epoch: p.epoch }); }
      if (i === 0 && p.afterScene) p.afterScene(a[1]);
      return v;
    };
  }
  const drain = () => {
    if (!timer) return;
    const disjoint = gl.getParameter(timer.GPU_DISJOINT_EXT);
    p.pending = p.pending.filter(e => {
      if (!disjoint && !gl.getQueryParameter(e.q, gl.QUERY_RESULT_AVAILABLE)) return true;
      if (!disjoint && e.epoch === p.epoch) record(e.k, gl.getQueryParameter(e.q, gl.QUERY_RESULT) / 1e6);
      gl.deleteQuery(e.q); return false;
    });
  };
  const render = post.composer.render;
  renderer.info.autoReset = false;
  let last = 0;
  // REPEAT > 1 renders each animation frame several times, keeping a fast GPU at steady clocks
  // (headless Chromium paces rAF at ~32 Hz; an idle discrete GPU otherwise drops clocks between frames).
  p.repeat = 1;
  post.composer.render = function (...a) {
    const now = performance.now();
    if (last) record('frameMs', now - last);
    last = now;
    let v;
    for (let i = 0; i < p.repeat; i++) v = renderOnce.apply(this, a);
    return v;
  };
  const renderOnce = function (...a) {
    drain();
    if (p.forceShadows) daylight.invalidateShadow();
    p.beforeFrame?.();
    renderer.info.reset();
    const t = performance.now(), v = render.apply(this, a);
    record('composerCpuMs', performance.now() - t);
    if (p.sync && p.active) record('syncFrameMs', performance.now() - t);
    record('calls', renderer.info.render.calls); record('triangles', renderer.info.render.triangles);
    const ms = window.__three.meshlets?.stats;
    const ff = window.__three.farField;
    if (ff?.enabled) { record('farTiles', ff.stats.far); record('nearTiles', ff.stats.near); }
    if (ms) { record('cullCpuMs', ms.cpuMs); record('drawnQuads', ms.drawnQuads); if (p.forceShadows) { record('lightCullCpuMs', ms.lightCpuMs); record('lightDrawnQuads', ms.lightDrawnQuads); } }
    return v;
  };
  // Shadow pass CPU/calls (its GPU time is nested in pass0; isolate it as forced minus cached).
  const shadowRender = renderer.shadowMap.render;
  renderer.shadowMap.render = function (...a) {
    const before = renderer.info.render.calls, tris = renderer.info.render.triangles, t = performance.now();
    const v = shadowRender.apply(this, a);
    if (renderer.shadowMap.needsUpdate === false && p.active) {
      record('shadowCpuMs', performance.now() - t); record('shadowCalls', renderer.info.render.calls - before);
      record('shadowTriangles', renderer.info.render.triangles - tris);
    }
    return v;
  };

  // ---- variants ----
  const saved = new Map();
  const restore = () => {
    for (const [m, s] of saved) Object.assign(m, s);
    saved.clear();
    p.beforeFrame = null; p.prepass = false;
    p.restoreV2?.(); p.restoreV2 = null;
    p.restoreRes?.(); p.restoreRes = null;
    p.restoreFF?.(); p.restoreFF = null;
  };
  const save = (m, ...keys) => { if (!saved.has(m)) saved.set(m, Object.fromEntries(keys.map(k => [k, m[k]]))); };
  const expanded = new Map();
  const bounds = new B.THREE.Box3(), near = new B.THREE.Vector3();
  const distanceTo = m => bounds.copy(m.geometry.boundingBox).applyMatrix4(m.matrixWorld).clampPoint(camera.position, near).distanceTo(camera.position);
  // Depth prepass: voxel tiles write depth only, then the normal colour pass shades with LEQUAL.
  const depthSource = meshes()[0]?.customDepthMaterial ?? S.depth;
  const depthOnly = (offset) => {
    const m = depthSource.clone();
    Object.assign(m, { colorWrite: false, onBeforeCompile: depthSource.onBeforeCompile, customProgramCacheKey: depthSource.customProgramCacheKey });
    if (offset) Object.assign(m, { polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -2 });
    return m;
  };
  const prepassMaterial = depthOnly(false), prepassFoliage = depthOnly(true);
  const prepassScene = new B.THREE.Scene();
  const renderScene = renderer.render;
  renderer.render = function (sc, cam) {
    if (p.prepass && sc === scene) {
      const items = meshes().filter(m => m.visible);
      const shadow = renderer.shadowMap.enabled;
      renderer.shadowMap.enabled = false;
      const parents = items.map(m => [m, m.parent, m.material]);
      for (const m of items) { m.material = m.material === B.foliageMaterial ? prepassFoliage : prepassMaterial; prepassScene.add(m); }
      const autoClear = renderer.autoClear; renderer.autoClear = false;
      renderScene.call(this, prepassScene, cam);
      renderer.autoClear = autoClear;
      for (const [m, parent, material] of parents) { parent.add(m); m.material = material; }
      renderer.shadowMap.enabled = shadow;
    }
    return renderScene.apply(this, arguments);
  };
  p.configure = async (variant, forced) => {
    restore();
    p.variant = variant; p.forceShadows = forced;
    daylight.invalidateShadow();
    const v2 = window.__three.meshlets;
    if (/^v2(nocull|dir|frustum)?$/.test(variant)) {
      if (!v2) throw new Error('v2 variants need ?renderer=v2');
      const on = variant === 'v2' ? 'df' : variant === 'v2nocull' ? '' : variant === 'v2dir' ? 'd' : variant === 'v2frustum' ? 'f' : null;
      if (on === null) throw new Error(`unknown variant ${variant}`);
      p.v2Saved ??= { ...v2.config };
      v2.config = { ...p.v2Saved, cameraDirection: on.includes('d'), cameraFrustum: on.includes('f'), lightDirection: on.includes('d'), lightFrustum: on.includes('f') };
      p.restoreV2 = () => { v2.config = { ...p.v2Saved }; };
    } else if (variant === 'expanded' || variant === 'v1expanded' || variant === 'v1packed') {
      const packed = variant === 'v1packed';
      const [{ makeQuadGeometry }, { makeVoxelMaterial }] = await Promise.all([import('/src/quadGeometry.ts'), import('/src/voxelMaterial.ts')]);
      const key = packed ? 'packed' : 'expanded';
      p.mats ??= {};
      if (!p.mats[key]) {
        const m = makeVoxelMaterial(B.uniforms, packed, undefined, B.profile), f = makeVoxelMaterial(B.uniforms, packed, undefined, B.profile);
        Object.assign(f, { polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -2 });
        p.mats[key] = { m, f };
      }
      for (const m of [...meshes(), ...proxies()]) {
        const g = m.geometry, records = recordsOf(g);
        const source = g.userData.twin ? meshes().find(x => x.geometry.userData.records === records)?.geometry ?? g : g;
        const k2 = key + source.uuid;
        if (!expanded.has(k2)) expanded.set(k2, makeQuadGeometry(records, [...g.boundingBox.min.toArray(), ...g.boundingBox.max.toArray()], packed));
        save(m, 'geometry', 'material', 'customDepthMaterial', 'customDistanceMaterial');
        const foliage = m.material === B.foliageMaterial;
        Object.assign(m, { geometry: expanded.get(k2), material: foliage ? p.mats[key].f : p.mats[key].m,
          customDepthMaterial: packed ? S.depth : undefined, customDistanceMaterial: packed ? S.distance : undefined });
      }
    } else if (/^v2(px|sh)[\d.]+$/.test(variant)) {
      // Lossy v2 knobs on top of full v2 culling: cluster screen-size floor (px), small shadow casters (m).
      if (!v2) throw new Error('v2 variants need ?renderer=v2');
      p.v2Saved ??= { ...v2.config };
      const k = +variant.slice(4);
      v2.config = { ...p.v2Saved, ...(variant.startsWith('v2px') ? { minPixels: k } : { shadowMinSize: k }) };
      p.restoreV2 = () => { v2.config = { ...p.v2Saved }; };
    } else if (variant === 'fsconst' || variant === 'norecv') {
      // Cost split: fsconst keeps the full vertex shader but writes a constant colour (the rest of the
      // fragment shader is dead code); norecv keeps shading but skips shadow-map lookups.
      for (const m of meshes()) {
        save(m, 'material', 'receiveShadow');
        if (variant === 'norecv') { m.receiveShadow = false; continue; }
        const src = m.material, mat = src.clone(), before = src.onBeforeCompile, key = src.customProgramCacheKey?.() ?? '';
        mat.onBeforeCompile = (shader, r) => {
          before.call(mat, shader, r);
          shader.fragmentShader = shader.fragmentShader.replace(/void main\(\) \{/, 'void main() { gl_FragColor = vec4(0.5, 0.5, 0.5, 1.0); return;');
        };
        mat.customProgramCacheKey = () => key + '-fsconst';
        m.material = mat;
      }
    } else if (variant === 'visnorecv') {
      const vb = window.__three.visibility, quad = window.__three.scene.getObjectByName('v2-visibility-shading');
      vb.enabled = true; if (vb.occlusion) vb.occlusion.enabled = false; quad.receiveShadow = false;
      p.restoreV2 = () => { vb.enabled = false; quad.receiveShadow = true; };
    } else if (variant === 'visnotiles') {
      // Deferred-path floor: no voxel tiles submitted at all (pairs with viskill for the vertex-kill cost).
      const vb = window.__three.visibility;
      vb.enabled = true; if (vb.occlusion) vb.occlusion.enabled = false;
      for (const m of meshes()) { save(m, 'visible'); m.visible = false; }
      p.restoreV2 = () => { vb.enabled = false; if (vb.occlusion) vb.occlusion.enabled = true; };
    } else if (variant === 'viskill') {
      // Cost of submitting every cluster and killing all of them in the vertex shader (image: sky only).
      const vb = window.__three.visibility;
      if (!vb?.occlusion) throw new Error('viskill needs ?renderer=v2&occlusion=1');
      vb.enabled = true; vb.occlusion.enabled = true; vb.occMode = 'notest'; vb.occlusion.reset(renderer);
      p.restoreV2 = () => { vb.enabled = false; vb.occMode = 'full'; vb.occlusion.reset(renderer); };
    } else if (/^vis(occ(p1|draw)?)?$/.test(variant)) {
      // Visibility-buffer (deferred) shading; visocc adds two-phase GPU cluster occlusion (?occlusion=1).
      // Cost breakdown (static camera): visoccdraw = phase 1 only with frozen bits (draw + vertex kill),
      // visoccp1 = phase 1 + pyramid + cluster tests, visocc = everything (adds the phase-2 resubmission).
      const vb = window.__three.visibility;
      if (!vb) throw new Error('vis variants need ?renderer=v2');
      if (variant !== 'vis' && !vb.occlusion) throw new Error('visocc needs ?occlusion=1');
      vb.enabled = true;
      if (vb.occlusion) vb.occlusion.enabled = variant !== 'vis';
      // Frozen bits must come from full frames at this camera.
      if (variant === 'visoccdraw') { vb.occMode = 'full'; await new Promise(r => setTimeout(r, 400)); }
      vb.occMode = variant === 'visoccp1' ? 'nophase2' : variant === 'visoccdraw' ? 'notest' : 'full';
      p.restoreV2 = () => { vb.enabled = false; vb.occMode = 'full'; if (vb.occlusion) vb.occlusion.enabled = true; };
    } else if (variant === 'v2cam' || variant === 'viscam') {
      // Bound for camera-culling shadow-casting tiles too (they currently keep complete lists so the
      // shadow pass can reuse them). The cached shadow map is rendered first with casters intact.
      await new Promise(r => setTimeout(r, 400));
      for (const m of meshes()) if (m.castShadow && m.geometry.userData.meshlet) { save(m, 'castShadow'); m.castShadow = false; m.geometry.userData.complete = false; }
      const vb = window.__three.visibility;
      if (variant === 'viscam') { vb.enabled = true; if (vb.occlusion) vb.occlusion.enabled = false; }
      p.restoreV2 = () => { vb.enabled = false; if (vb.occlusion) vb.occlusion.enabled = true; };
    } else if (variant === 'v2occ' || variant === 'visoracle') {
      // Upper bound for occlusion culling: v2 culling plus the static-camera hidden-cluster oracle
      // (hidden clusters never submitted: what CPU-side list compaction could reach). visoracle: deferred.
      const v2m = window.__three.meshlets;
      if (!v2m || !p.hiddenClusters) throw new Error('v2occ needs ?renderer=v2 and the cluster occlusion oracle');
      v2m.occluded = p.hiddenClusters;
      const vb = window.__three.visibility;
      if (variant === 'visoracle') { vb.enabled = true; if (vb.occlusion) vb.occlusion.enabled = false; }
      p.restoreV2 = () => { v2m.occluded = null; vb.enabled = false; if (vb.occlusion) vb.occlusion.enabled = true; };
    } else if (/^ff[\d.]+x[\d.]+$/.test(variant)) {
      const ff = window.__three.farField, [split, scale] = variant.slice(2).split('x').map(Number);
      if (!ff) throw new Error('far-field variants need ?renderer=v2');
      const old = { enabled: ff.enabled, split: ff.split, scale: ff.scale };
      Object.assign(ff, { enabled: true, split, scale });
      p.restoreFF = () => Object.assign(ff, old);
    } else if (variant === 'ssaa2' || variant === 'visssaa2') {
      // Fidelity reference: 2x2 supersampled (captures are box-downsampled to the viewport).
      const ratio = renderer.getPixelRatio();
      renderer.setPixelRatio(ratio * 2); post.composer.setSize(innerWidth, innerHeight);
      p.restoreRes = () => { renderer.setPixelRatio(ratio); post.composer.setSize(innerWidth, innerHeight); };
      if (variant === 'visssaa2') {
        const vb = window.__three.visibility; vb.enabled = true; if (vb.occlusion) vb.occlusion.enabled = false;
        p.restoreV2 = () => { vb.enabled = false; };
      }
    } else if (/^(vis)?dbg\d+$/.test(variant)) {
      // Shading diagnostics: the same debug output injected into the forward and deferred materials.
      const vis = variant.startsWith('vis'), k = +variant.replace(/\D/g, '');
      const EXPR = ['', 'vec3(vAO)', 'vN * 0.5 + 0.5', 'fract(vVox * 0.25)', 'diffuseColor.rgb', 'vec3(float(vPal & 255) / 255.0, float((vPal >> 8) & 15) / 15.0, vGz / 400.0)',
        'vec3(roughnessFactor, metalnessFactor, 0.0)', 'normal * 0.5 + 0.5', 'reflectedLight.directDiffuse', 'reflectedLight.indirectDiffuse', 'totalEmissiveRadiance', 'vFacadeN * 0.5 + 0.5', 'normalize(vNormal) * 0.5 + 0.5', 'vec3(fract(vVox.y * 0.25))'][k];
      const wrap = (src) => {
        const mat = src.clone(), before = src.onBeforeCompile, key = src.customProgramCacheKey?.() ?? '';
        mat.onBeforeCompile = (shader, r) => { before.call(mat, shader, r); shader.fragmentShader = shader.fragmentShader.replace('#include <opaque_fragment>', `outgoingLight = ${EXPR};\n#include <opaque_fragment>`); };
        mat.customProgramCacheKey = () => key + '-dbg' + k;
        return mat;
      };
      if (vis) {
        const vb = window.__three.visibility, quad = window.__three.scene.getObjectByName('v2-visibility-shading');
        vb.enabled = true; if (vb.occlusion) vb.occlusion.enabled = false;
        const old = quad.material; quad.material = wrap(old);
        p.restoreV2 = () => { vb.enabled = false; quad.material = old; };
      } else for (const m of meshes()) { save(m, 'material'); m.material = wrap(m.material); }
    } else if (variant === 'halfres') {
      // Fragment-bound share: halve the drawing-buffer resolution for every pass.
      const ratio = renderer.getPixelRatio();
      renderer.setPixelRatio(ratio / 2); post.composer.setSize(innerWidth, innerHeight);
      p.restoreRes = () => { renderer.setPixelRatio(ratio); post.composer.setSize(innerWidth, innerHeight); };
    } else if (variant === 'flat') {
      // Geometry-bound share: the same tiles with a trivial (depth-packing) fragment shader, no shadow lookups.
      for (const m of meshes()) { save(m, 'material', 'receiveShadow'); m.material = m.material === B.foliageMaterial ? prepassFoliage.clone() : depthSource; m.receiveShadow = false; }
      for (const m of meshes()) if (m.material !== depthSource) Object.assign(m.material, { colorWrite: true, onBeforeCompile: depthSource.onBeforeCompile, customProgramCacheKey: depthSource.customProgramCacheKey });
    } else if (variant === 'prepass') p.prepass = true;
    else if (/^far\d+$/.test(variant)) {
      const R = +variant.slice(3);
      for (const m of meshes()) if (m.visible && distanceTo(m) > R) { save(m, 'visible'); m.visible = false; }
    } else if (/^farshadow\d+$/.test(variant)) {
      const R = +variant.slice(9);
      for (const m of proxies()) if (distanceTo(m) > R) { save(m, 'visible'); m.visible = false; }
    } else if (variant === 'noshadowcast') {
      for (const m of proxies()) { save(m, 'visible'); m.visible = false; }
    } else if (variant !== 'base' && !p.extraVariant?.(variant, save)) throw new Error(`unknown variant ${variant}`);
    // Compile and upload before sampling.
    await new Promise(r => setTimeout(r, 50));
  };
  Object.defineProperty(B.uniforms.uTime, 'value', { get: () => 0, set: () => {}, configurable: true });
  p.capture = async (name) => {
    // Programs compile asynchronously; redraw shadows and let several frames settle.
    daylight.invalidateShadow();
    for (let i = 0; i < 15; i++) await new Promise(r => requestAnimationFrame(r));
    // Always compare at viewport resolution: supersampled variants are box-downsampled here.
    const c = renderer.domElement, W0 = innerWidth, H0 = innerHeight;
    let src = c;
    for (let w = c.width, h = c.height; w > W0 * 1.5;) {
      w = Math.round(w / 2); h = Math.round(h / 2);
      const half = Object.assign(document.createElement('canvas'), { width: w, height: h });
      const hc = half.getContext('2d'); hc.imageSmoothingEnabled = true; hc.imageSmoothingQuality = 'high';
      hc.drawImage(src, 0, 0, w, h); src = half;
    }
    const cv = Object.assign(document.createElement('canvas'), { width: W0, height: H0 });
    const ctx = cv.getContext('2d'); ctx.drawImage(src, 0, 0, W0, H0);
    const px = ctx.getImageData(0, 0, cv.width, cv.height).data;
    p.images ??= {};
    // Debug pairs: visdbgN compares against dbgN; everything else against the first capture.
    const ref = /^visdbg/.test(name) && p.images[name.slice(3)] ? p.images[name.slice(3)] : p.images.__ref;
    if (/^dbg/.test(name)) p.images[name] = { name, px };
    if (!ref) { p.images.__ref = { name, px }; return { name, reference: true }; }
    let sum = 0, sq = 0, over = 0, n = 0;
    for (let i = 0; i < px.length; i += 4) for (let k = 0; k < 3; k++, n++) { const d = Math.abs(px[i + k] - ref.px[i + k]); sum += d; sq += d * d; if (d > 8) over++; }
    // Fidelity: PSNR over RGB and mean SSIM of luma over 8x8 windows (fidelity cost, not a parity gate).
    const W = cv.width, H = cv.height, luma = (a, i) => 0.299 * a[i] + 0.587 * a[i + 1] + 0.114 * a[i + 2];
    const C1 = (0.01 * 255) ** 2, C2 = (0.03 * 255) ** 2;
    let ssim = 0, windows = 0;
    for (let y = 0; y + 8 <= H; y += 8) for (let x = 0; x + 8 <= W; x += 8) {
      let ma = 0, mb = 0, va = 0, vb = 0, cov = 0;
      for (let j = 0; j < 8; j++) for (let i = 0; i < 8; i++) { const o = ((y + j) * W + x + i) * 4, a = luma(px, o), b = luma(ref.px, o); ma += a; mb += b; va += a * a; vb += b * b; cov += a * b; }
      ma /= 64; mb /= 64; va = va / 64 - ma * ma; vb = vb / 64 - mb * mb; cov = cov / 64 - ma * mb;
      ssim += ((2 * ma * mb + C1) * (2 * cov + C2)) / ((ma * ma + mb * mb + C1) * (va + vb + C2)); windows++;
    }
    const mse = sq / n;
    return { name, against: ref.name, meanAbs: sum / n, over8: over / n, psnr: mse ? 10 * Math.log10(255 * 255 / mse) : Infinity, ssim: ssim / windows };
  };
  // GL errors raised while a variant renders invalidate its timings (a broken pass is fast).
  p.start = () => { while (gl.getError() !== gl.NO_ERROR); p.data = {}; p.epoch++; last = 0; p.active = true; };
  p.stop = () => {
    p.active = false;
    const stats = {}, glError = gl.getError();
    if (glError !== gl.NO_ERROR) stats.glError = { n: 1, mean: glError, p50: glError, p95: glError };
    for (const [k, vals] of Object.entries(p.data)) {
      const a = [...vals].sort((x, y) => x - y);
      stats[k] = { n: a.length, mean: a.reduce((s, v) => s + v, 0) / a.length, p50: a[a.length >> 1], p95: a[Math.min(a.length - 1, Math.floor(a.length * 0.95))] };
    }
    return stats;
  };

  // ---- oracles ----
  // Quad records: x, y(up), z local; w, h; palette; normal|ground<<8; ao|order<<8. Axis: 0 x-normal, 1 z-normal, 2 y-normal.
  const quadBox = (r, k, out) => {
    const axis = (r[k + 6] & 7) >> 1, w = r[k + 3], h = r[k + 4];
    out[0] = r[k]; out[1] = r[k + 1]; out[2] = r[k + 2];
    out[3] = r[k] + (axis === 0 ? 0 : axis === 1 ? h : w);
    out[4] = r[k + 1] + (axis === 0 ? h : axis === 1 ? w : 0);
    out[5] = r[k + 2] + (axis === 0 ? w : axis === 1 ? 0 : h);
  };
  const NORMALS = [[-1, 0, 0], [1, 0, 0], [0, 0, -1], [0, 0, 1], [0, -1, 0], [0, 1, 0]];
  // Visible iff the eye is strictly in front of the face plane. Cluster/tile groups use plane ranges.
  const groupCulled = (dir, lo, hi, eye) => {
    const a = dir >> 1, sign = dir & 1 ? 1 : -1, c = [0, 2, 1][a];
    return sign > 0 ? eye[c] <= lo[c] : eye[c] >= hi[c];
  };
  const frustum = new B.THREE.Frustum(), m4 = new B.THREE.Matrix4(), box = new B.THREE.Box3();
  // Build direction-major, Morton-ordered 64-quad clusters (the v2 layout) for counting.
  const CL = 64;
  const clustersOf = (g) => {
    if (g.userData.oracleClusters) return g.userData.oracleClusters;
    const r = recordsOf(g), n = r.length / 8, keys = new Float64Array(n), order = new Uint32Array(n);
    const part = v => { v &= 1023; v = (v | (v << 16)) & 0x30000ff; v = (v | (v << 8)) & 0x300f00f; v = (v | (v << 4)) & 0x30c30c3; return (v | (v << 2)) & 0x9249249; };
    const b = new Uint16Array(6);
    for (let q = 0; q < n; q++) {
      quadBox(r, q * 8, b);
      const m = part((b[0] + b[3]) >> 4) | (part((b[1] + b[4]) >> 4) << 1) | (part((b[2] + b[5]) >> 4) << 2);
      keys[q] = (r[q * 8 + 6] & 7) * 2 ** 32 + m; order[q] = q;
    }
    order.sort((a, c) => keys[a] - keys[c]);
    const clusters = [];
    for (let i = 0; i < n;) {
      const dir = r[order[i] * 8 + 6] & 7, lo = [1e9, 1e9, 1e9], hi = [-1e9, -1e9, -1e9];
      let j = i;
      for (; j < n && j - i < CL && (r[order[j] * 8 + 6] & 7) === dir; j++) {
        quadBox(r, order[j] * 8, b);
        for (let c = 0; c < 3; c++) { lo[c] = Math.min(lo[c], b[c]); hi[c] = Math.max(hi[c], b[c + 3]); }
      }
      clusters.push({ dir, count: j - i, lo, hi });
      i = j;
    }
    return g.userData.oracleClusters = clusters;
  };
  p.cullingOracle = () => {
    camera.updateMatrixWorld();
    frustum.setFromProjectionMatrix(m4.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse));
    const res = { tiles: 0, quads: 0, tileDirCulled: 0, clusterFrustumCulled: 0, clusterDirCulled: 0, clusterBothCulled: 0, exactBackfacing: 0, clusters: 0 };
    for (const m of meshes()) {
      if (!m.visible || !m.intersectsFrustum(frustum)) continue;
      const g = m.geometry, r = recordsOf(g), n = r.length / 8;
      const eye = camera.position.clone().sub(m.position).toArray();
      res.tiles++; res.quads += n;
      const counts = new Array(6).fill(0);
      for (let q = 0; q < n; q++) {
        const k = q * 8, dir = r[k + 6] & 7, a = dir >> 1, c = [0, 2, 1][a], sign = dir & 1 ? 1 : -1;
        counts[dir]++;
        if (sign > 0 ? eye[c] <= r[k + c] : eye[c] >= r[k + c]) res.exactBackfacing++;
      }
      const tlo = g.boundingBox.min.toArray(), thi = g.boundingBox.max.toArray();
      for (let d = 0; d < 6; d++) if (groupCulled(d, tlo, thi, eye)) res.tileDirCulled += counts[d];
      for (const cl of clustersOf(g)) {
        res.clusters++;
        box.min.fromArray(cl.lo).add(m.position); box.max.fromArray(cl.hi).add(m.position);
        const fc = !frustum.intersectsBox(box), dc = groupCulled(cl.dir, cl.lo, cl.hi, eye);
        if (fc) res.clusterFrustumCulled += cl.count;
        if (dc) res.clusterDirCulled += cl.count;
        if (fc || dc) res.clusterBothCulled += cl.count;
      }
    }
    // Shadow casters: the shadow pass rasterizes back faces (Three's default shadowSide for FrontSide),
    // so quads facing the sun are vertex-shaded and then discarded by face culling.
    const L = daylight.direction, shadow = { tiles: 0, quads: 0, sunFacing: 0 };
    for (const m of proxies()) {
      if (!m.visible) continue;
      const r = recordsOf(m.geometry), n = r.length / 8;
      shadow.tiles++; shadow.quads += n;
      for (let q = 0; q < n; q++) {
        const nn = NORMALS[r[q * 8 + 6] & 7];
        if (nn[0] * L.x + nn[1] * L.y + nn[2] * L.z >= 0) shadow.sunFacing++;
      }
    }
    return { camera: res, shadow };
  };

  // Occlusion: test boxes against the finished scene depth with ANY_SAMPLES_PASSED_CONSERVATIVE.
  const vs = `#version 300 es
  uniform mat4 vp; uniform vec3 bmin, bmax;
  const int idx[36] = int[36](0,2,6,0,6,4, 1,3,7,1,7,5, 0,1,5,0,5,4, 2,3,7,2,7,6, 0,1,3,0,3,2, 4,5,7,4,7,6);
  void main() { int c = idx[gl_VertexID]; vec3 t = vec3(float(c & 1), float((c >> 1) & 1), float((c >> 2) & 1));
    gl_Position = vp * vec4(mix(bmin, bmax, t), 1.0); }`;
  const fs = `#version 300 es
  precision mediump float; out vec4 o; void main() { o = vec4(1.0); }`;
  const sh = (type, src) => { const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s); if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s)); return s; };
  const prog = gl.createProgram();
  gl.attachShader(prog, sh(gl.VERTEX_SHADER, vs)); gl.attachShader(prog, sh(gl.FRAGMENT_SHADER, fs)); gl.linkProgram(prog);
  const uvp = gl.getUniformLocation(prog, 'vp'), umin = gl.getUniformLocation(prog, 'bmin'), umax = gl.getUniformLocation(prog, 'bmax');
  const vao = gl.createVertexArray();
  // v2: query every cluster box in the camera frustum against finished depth; record hidden cluster starts.
  p.clusterOcclusion = () => new Promise((resolve) => {
    camera.updateMatrixWorld();
    frustum.setFromProjectionMatrix(m4.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse));
    const items = [];
    for (const m of meshes()) {
      const u = m.geometry.userData;
      if (!m.visible || !u.meshlet || !m.intersectsFrustum(frustum)) continue;
      for (let c = 0; c < u.starts.length; c++) {
        const b = c * 8, lo = new B.THREE.Vector3(u.clusters[b], u.clusters[b + 1], u.clusters[b + 2]).add(m.position);
        const hi = new B.THREE.Vector3(u.clusters[b + 3], u.clusters[b + 4], u.clusters[b + 5]).add(m.position);
        if (!frustum.intersectsBox(box.set(lo, hi))) continue;
        items.push({ lo, hi, start: u.starts[c], quads: u.clusters[b + 7] });
      }
    }
    p.runBoxQueries(items, () => {
      const hidden = new Set(); let quads = 0, hiddenQuads = 0;
      for (const it of items) { quads += it.quads; if (!it.visible) { hidden.add(it.start); hiddenQuads += it.quads; } }
      p.hiddenClusters = hidden;
      p.oracleItems = items;
      resolve({ clusters: items.length, hidden: hidden.size, quads, hiddenQuads });
    });
  });
  p.occlusionOracle = (cell = 32) => new Promise((resolve) => {
    camera.updateMatrixWorld();
    frustum.setFromProjectionMatrix(m4.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse));
    const items = [];
    for (const m of meshes()) {
      if (!m.visible || !m.intersectsFrustum(frustum)) continue;
      const g = m.geometry, r = recordsOf(g), n = r.length / 8, cells = new Map(), b = new Uint16Array(6);
      for (let q = 0; q < n; q++) {
        quadBox(r, q * 8, b);
        const key = Math.floor((b[0] + b[3]) / 2 / cell) * 4096 + Math.floor((b[2] + b[5]) / 2 / cell);
        let c = cells.get(key);
        if (!c) cells.set(key, c = { lo: [1e9, 1e9, 1e9], hi: [-1e9, -1e9, -1e9], quads: 0 });
        c.quads++;
        for (let k = 0; k < 3; k++) { c.lo[k] = Math.min(c.lo[k], b[k]); c.hi[k] = Math.max(c.hi[k], b[k + 3]); }
      }
      const tile = { key: m.name, quads: n, cells: [] };
      items.push({ tile, lo: g.boundingBox.min.clone().add(m.position), hi: g.boundingBox.max.clone().add(m.position), quads: n, isTile: true });
      for (const c of cells.values()) {
        const lo = new B.THREE.Vector3(...c.lo).add(m.position), hi = new B.THREE.Vector3(...c.hi).add(m.position);
        if (!frustum.intersectsBox(box.set(lo, hi))) continue; // already removable by cluster frustum culling
        const item = { tile, lo, hi, quads: c.quads };
        tile.cells.push(item); items.push(item);
      }
    }
    p.runBoxQueries(items, () => {
        const res = { cell, tiles: 0, tilesOccluded: 0, tileQuads: 0, tileOccludedQuads: 0, cells: 0, cellsOccluded: 0, cellQuads: 0, cellOccludedQuads: 0 };
        for (const it of items) {
          if (it.isTile) { res.tiles++; res.tileQuads += it.quads; if (!it.visible) { res.tilesOccluded++; res.tileOccludedQuads += it.quads; } }
          else { res.cells++; res.cellQuads += it.quads; if (!it.visible) { res.cellsOccluded++; res.cellOccludedQuads += it.quads; } }
        }
        resolve(res);
    });
  });
  p.runBoxQueries = (items, done) => {
    p.afterScene = (target) => {
      p.afterScene = null;
      renderer.setRenderTarget(target);
      gl.useProgram(prog); gl.bindVertexArray(vao);
      gl.enable(gl.DEPTH_TEST); gl.depthFunc(gl.LEQUAL); gl.depthMask(false); gl.colorMask(false, false, false, false);
      gl.disable(gl.CULL_FACE); gl.disable(gl.BLEND); gl.disable(gl.POLYGON_OFFSET_FILL);
      gl.uniformMatrix4fv(uvp, false, m4.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse).elements);
      const eps = 0.05;
      for (const it of items) {
        if (box.set(it.lo, it.hi).expandByScalar(1).containsPoint(camera.position)) { it.visible = true; continue; }
        it.q = gl.createQuery();
        gl.uniform3f(umin, it.lo.x - eps, it.lo.y - eps, it.lo.z - eps); gl.uniform3f(umax, it.hi.x + eps, it.hi.y + eps, it.hi.z + eps);
        gl.beginQuery(gl.ANY_SAMPLES_PASSED_CONSERVATIVE, it.q); gl.drawArrays(gl.TRIANGLES, 0, 36); gl.endQuery(gl.ANY_SAMPLES_PASSED_CONSERVATIVE);
      }
      gl.colorMask(true, true, true, true); gl.depthMask(true); gl.bindVertexArray(null);
      renderer.resetState();
      const poll = () => {
        for (const it of items) if (it.q) {
          if (!gl.getQueryParameter(it.q, gl.QUERY_RESULT_AVAILABLE)) return setTimeout(poll, 30);
        }
        for (const it of items) if (it.q) { it.visible = !!gl.getQueryParameter(it.q, gl.QUERY_RESULT); gl.deleteQuery(it.q); }
        done();
      };
      poll();
    };
  };
  return { keys: p.keys.length, gpu: (() => { const e = gl.getExtension('WEBGL_debug_renderer_info'); return e ? gl.getParameter(e.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER); })(),
    timer: !!timer, multiDraw: !!gl.getExtension('WEBGL_multi_draw'), passes: post.composer.passes.map(x => x.name),
    tiles: meshes().filter(m => m.visible).length, proxies: proxies().length };
};

// Street level: inside the Historic Core looking north-east up the grid toward Bunker Hill and Civic Center.
export const STREET = { pos: [1610, 0, 1360], target: [2350, 0, 760], eye: 3, look: 40 };
