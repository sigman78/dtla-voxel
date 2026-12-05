// In-browser render benchmark for devices the Playwright harness cannot drive (MacBook, phones, tablets).
//
//   open /?bench=1            setup panel: views, variants, timing; Start
//   /?bench=run&...           one view per page load (fresh tile set, like the Node harness); progress
//                             lives in localStorage, so the runner survives the reloads between views
//   final page                summary table plus the JSON report (tools/bench-render.mjs format) to save
//
// Timing: GPU timer queries when the browser has EXT_disjoint_timer_query_webgl2; otherwise (Safari,
// most mobile browsers) each composer pass is timed up to a forced 1-pixel readback (`pass<i>SyncMs`).
// Sync timings include CPU submission and are only comparable between variants on the same device.
import { PAGE, STREET } from './benchPage.js';

const KEY = 'dtla-render-bench';
type Config = {
  views: string[]; variants: string[]; rounds: number; sampleMs: number; shadows: string[];
  images: boolean; repeat: number; sync: 'auto' | 'on' | 'off'; query: string;
};
type State = { config: Config; index: number; attempts?: number; report: Record<string, unknown> & { runs: Record<string, unknown>[] } };
// Variants that change the image on purpose (diagnostics, bounds): no broken-image flag for them.
const DIAGNOSTIC = /^(fsconst|flat|far\d|viskill|visnotiles|(vis)?dbg\d)/;
// A view that kills the tab (out of memory on phones) is skipped after this many loads.
const MAX_ATTEMPTS = 2;

const DEFAULTS: Config = {
  views: ['default', 'civic', 'bunkerhill', 'street'],
  variants: ['v1packed', 'v2', 'vis', 'visocc', 'fsconst', 'halfres'],
  rounds: 2, sampleMs: 3000, shadows: ['cached', 'forced'], images: true, repeat: 1, sync: 'auto',
  query: 'renderer=v2&occlusion=1&ui=0',
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const W = window as any;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (fn: () => unknown, timeout = 300000) => {
  for (const t0 = performance.now(); !fn();) {
    if (performance.now() - t0 > timeout) throw new Error('bench: timed out waiting for the city to load');
    await sleep(100);
  }
};
const load = (): State | null => { try { return JSON.parse(localStorage.getItem(KEY) ?? 'null'); } catch { return null; } };
const store = (s: State | null) => {
  try { if (s) localStorage.setItem(KEY, JSON.stringify(s)); else localStorage.removeItem(KEY); } catch { /* private mode: single-view runs still work */ }
};

function urlFor(c: Config, view: string) {
  const q = view === 'street' ? `cam=${STREET.pos.join(',')},${STREET.target.join(',')}` : `view=${view}`;
  return `${location.pathname}?bench=run&${q}&hour=13&date=11-02&continuous=1${c.query ? '&' + c.query : ''}`;
}

function panel() {
  const el = document.createElement('div');
  el.style.cssText = 'position:fixed;inset:12px auto auto 12px;max-width:min(560px,calc(100vw - 24px));max-height:calc(100vh - 24px);overflow:auto;'
    + 'z-index:1000;background:#111e;color:#eee;font:13px/1.45 system-ui,sans-serif;padding:14px 16px;border-radius:8px;box-shadow:0 4px 20px #0008';
  document.body.appendChild(el);
  return el;
}

function deviceInfo() {
  const gl = (W.__three?.renderer?.getContext?.() as WebGL2RenderingContext | undefined) ?? document.createElement('canvas').getContext('webgl2');
  const dbg = gl?.getExtension('WEBGL_debug_renderer_info');
  return {
    gpu: gl ? String(dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER)) : 'no WebGL2',
    timer: !!gl?.getExtension('EXT_disjoint_timer_query_webgl2'),
    dpr: devicePixelRatio, css: `${innerWidth}x${innerHeight}`,
  };
}

function setup(prev: State | null) {
  const c = prev?.config ?? DEFAULTS, d = deviceInfo(), el = panel();
  const field = (id: string, label: string, value: string) =>
    `<label style="display:block;margin:6px 0">${label}<br><input id="${id}" value="${value}" style="width:100%;box-sizing:border-box;font:inherit"></label>`;
  el.innerHTML = `<b>DTLA render benchmark</b>
    <p style="margin:6px 0">GPU: ${d.gpu}<br>Timer queries: ${d.timer ? 'yes' : 'no (sync timing)'} | DPR ${d.dpr} | viewport ${d.css}</p>
    <p style="margin:6px 0;opacity:.8">Plug in power, close other tabs, keep this tab in front and the screen awake. One view takes
    about ${Math.round((c.variants.length * c.shadows.length * c.rounds * (c.sampleMs + 900)) / 60000 + 1)} min.</p>
    ${field('b-views', 'Views', c.views.join(','))}${field('b-variants', 'Variants', c.variants.join(','))}
    ${field('b-rounds', 'Rounds', String(c.rounds))}${field('b-sample', 'Sample ms', String(c.sampleMs))}
    ${field('b-shadows', 'Shadow modes', c.shadows.join(','))}${field('b-repeat', 'Renders per frame (repeat)', String(c.repeat))}
    ${field('b-sync', 'Sync timing (auto/on/off)', c.sync)}${field('b-query', 'Extra query', c.query)}
    <label style="display:block;margin:6px 0"><input id="b-images" type="checkbox" ${c.images ? 'checked' : ''}> Image fidelity (SSIM/PSNR vs first variant)</label>
    <button id="b-start" style="font:inherit;padding:6px 14px">Start</button>
    ${prev?.report.runs.length ? '<button id="b-results" style="font:inherit;padding:6px 14px;margin-left:8px">Last results</button>' : ''}`;
  const v = (id: string) => (el.querySelector(`#${id}`) as HTMLInputElement).value.trim();
  const list = (id: string) => v(id).split(',').map((s) => s.trim()).filter(Boolean);
  el.querySelector('#b-results')?.addEventListener('click', () => { el.remove(); results(prev!); });
  el.querySelector('#b-start')!.addEventListener('click', () => {
    const config: Config = {
      views: list('b-views'), variants: list('b-variants'), rounds: Math.max(1, +v('b-rounds') || 1),
      sampleMs: Math.max(500, +v('b-sample') || 3000), shadows: list('b-shadows'), repeat: Math.max(1, +v('b-repeat') || 1),
      sync: (['auto', 'on', 'off'].includes(v('b-sync')) ? v('b-sync') : 'auto') as Config['sync'],
      images: (el.querySelector('#b-images') as HTMLInputElement).checked, query: v('b-query').replace(/^[?&]/, ''),
    };
    const report = {
      date: new Date().toISOString(), browser: navigator.userAgent, gpuFlag: 'inpage', args: [],
      viewport: { width: innerWidth, height: innerHeight, dpr: devicePixelRatio }, sampleMs: config.sampleMs, rounds: config.rounds,
      repeat: config.repeat, lodScale: 1, revision: 'inpage', query: config.query, device: d, runs: [],
    };
    store({ config, index: 0, report });
    location.href = urlFor(config, config.views[0]);
  });
}

async function runView(state: State) {
  const { config } = state, view = config.views[state.index];
  const el = panel(), status = (s: string) => { el.textContent = `Benchmark ${state.index + 1}/${config.views.length} ${view}: ${s}`; };
  const errors: string[] = [];
  addEventListener('error', (e) => errors.push(String(e.message)));
  let hidden = false;
  document.addEventListener('visibilitychange', () => { if (document.hidden) hidden = true; });
  let lock: { release(): Promise<void> } | null = null;
  try { lock = await (navigator as unknown as { wakeLock?: { request(t: string): Promise<{ release(): Promise<void> }> } }).wakeLock?.request('screen') ?? null; } catch { /* optional */ }
  const started = performance.now();
  status('loading');
  await until(() => W.__ready && W.__city?.complete);
  if (view === 'street') {
    const { camera, controls } = W.__three, w = W.__bench.streamer.world, g = w.groundAt(STREET.pos[0], STREET.pos[2]);
    camera.position.set(STREET.pos[0], g + STREET.eye, STREET.pos[2]);
    controls.target.set(STREET.target[0], g + STREET.look, STREET.target[2]);
    controls.update();
    await sleep(500);
  }
  await until(() => W.__city?.complete);
  await sleep(3000);
  await until(() => W.__city?.complete);
  const env = PAGE(), rb = W.__rb;
  rb.repeat = config.repeat;
  rb.sync = config.sync === 'on' || (config.sync === 'auto' && !env.timer);
  const run: Record<string, unknown> & { measurements: unknown[]; images?: unknown[] } = {
    view, loadMs: Math.round(performance.now() - started), env: { ...env, sync: rb.sync, drawingBuffer: [W.__three.renderer.domElement.width, W.__three.renderer.domElement.height] },
    errors, churn: null, measurements: [], oracles: null,
  };
  state.report.runs.push(run);
  const total = config.rounds * config.shadows.length * config.variants.length;
  let done = 0;
  for (let round = 0; round < config.rounds; round++) {
    for (const forced of config.shadows) {
      for (const variant of round % 2 ? [...config.variants].reverse() : config.variants) {
        status(`${variant} ${forced} round ${round + 1} (${++done}/${total})`);
        try {
          await rb.configure(variant, forced === 'forced');
        } catch (e) {
          errors.push(`${variant}: ${e}`);
          continue;
        }
        await sleep(800);
        if (config.images && round === 0 && forced === config.shadows[0]) (run.images ??= []).push(await rb.capture(variant));
        hidden = false;
        rb.start();
        await sleep(config.sampleMs);
        const stats = rb.stop();
        run.measurements.push({ variant, shadows: forced, round, stats, ...(hidden ? { hidden: true } : {}) });
        store(state);
      }
    }
  }
  await rb.configure('base', false);
  await lock?.release().catch(() => {});
  state.index++; state.attempts = 0;
  store(state);
  if (state.index < config.views.length) location.href = urlFor(config, config.views[state.index]);
  else { el.remove(); results(state); }
}

function results(state: State) {
  const el = panel(), json = JSON.stringify(state.report, null, 2);
  type M = { variant: string; shadows: string; stats: Record<string, { mean: number }>; hidden?: boolean };
  const rows: string[] = [];
  for (const run of state.report.runs as { view: string; measurements: M[]; images?: { name: string; ssim?: number }[] }[]) {
    const skipped = (run as { skipped?: string }).skipped;
    if (skipped) { rows.push(`<tr><td>${run.view}</td><td colspan="5">skipped: ${skipped}</td></tr>`); continue; }
    const by = new Map<string, M[]>();
    for (const m of run.measurements) {
      const k = `${m.shadows} ${m.variant}`;
      by.set(k, [...(by.get(k) ?? []), m]);
    }
    for (const [k, ms] of by) {
      const mean = (key: string) => {
        const v = ms.map((m) => m.stats[key]?.mean).filter((x): x is number => x != null);
        return v.length ? (v.reduce((a, b) => a + b, 0) / v.length).toFixed(2) : '-';
      };
      const scene = mean('pass0GpuMs') !== '-' ? mean('pass0GpuMs') : mean('pass0SyncMs');
      const frame = mean('syncFrameMs') !== '-' ? mean('syncFrameMs') : mean('frameMs');
      const ssim = run.images?.find((i) => i.name === ms[0].variant)?.ssim;
      // Flags: tab hidden during a sample, GL errors, or an image far from the reference (broken pass).
      const flags = [ms.some((m) => m.hidden) ? 'hidden' : '', ms.some((m) => m.stats.glError) ? 'GL error' : '',
        ssim != null && ssim < 0.6 && !DIAGNOSTIC.test(ms[0].variant) ? 'image?' : ''].filter(Boolean).join(' ');
      rows.push(`<tr><td>${run.view}</td><td>${k}</td><td>${scene}</td><td>${frame}</td><td>${ssim != null ? ssim.toFixed(3) : ''}</td><td>${flags}</td></tr>`);
    }
  }
  el.innerHTML = `<b>Benchmark results</b> <span style="opacity:.8">${(state.report as { device?: { gpu?: string } }).device?.gpu ?? ''}</span>
    <table style="border-collapse:collapse;margin:8px 0;font-variant-numeric:tabular-nums">
    <tr><th align=left>view</th><th align=left>variant</th><th>scene ms</th><th>frame ms</th><th>SSIM</th><th></th></tr>${rows.join('')}</table>
    <p style="margin:4px 0;opacity:.8">scene: GPU timer or synced pass 0. frame: synced frame or rAF interval.</p>
    <button id="b-save" style="font:inherit;padding:6px 14px">Save JSON</button>
    <button id="b-copy" style="font:inherit;padding:6px 14px;margin-left:6px">Copy JSON</button>
    <button id="b-new" style="font:inherit;padding:6px 14px;margin-left:6px">New run</button>
    <textarea readonly style="display:block;width:100%;height:120px;margin-top:8px;font:11px monospace">${json.replace(/</g, '&lt;')}</textarea>`;
  el.querySelector('#b-save')!.addEventListener('click', () => {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([json], { type: 'application/json' }));
    a.download = `bench-render-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-')}.json`;
    document.body.appendChild(a); a.click(); a.remove();
  });
  el.querySelector('#b-copy')!.addEventListener('click', () => navigator.clipboard?.writeText(json).catch(() => {}));
  el.querySelector('#b-new')!.addEventListener('click', () => { location.href = `${location.pathname}?bench=1`; });
}

export async function runBench(qs: URLSearchParams) {
  const state = load();
  // Skip views whose page never finished (tab crashed or was killed) after MAX_ATTEMPTS loads.
  while (qs.get('bench') === 'run' && state && state.index < state.config.views.length && (state.attempts ?? 0) >= MAX_ATTEMPTS) {
    state.report.runs.push({ view: state.config.views[state.index], skipped: `page did not finish after ${MAX_ATTEMPTS} loads`, measurements: [], errors: [] });
    state.index++; state.attempts = 0;
    store(state);
  }
  if (state && qs.get('bench') === 'run' && state.index >= state.config.views.length) { results(state); return; }
  if (qs.get('bench') === 'run' && state && state.index < state.config.views.length) {
    state.attempts = (state.attempts ?? 0) + 1;
    store(state);
    try { await runView(state); } catch (e) {
      const el = panel();
      el.textContent = `Benchmark stopped: ${e}. Results so far are kept; open ?bench=1 to view or restart.`;
      store(state);
    }
  } else if (qs.get('bench') === '1' || qs.get('bench') === '') setup(state);
  // Any other value (e.g. ?bench=probe) only exposes window.__bench for scripts.
}
