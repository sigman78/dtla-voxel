// Builds renderer v3 (web/render-v3, Rust + wgpu) to web/src/v3/pkg with wasm-bindgen.
// Needs rustup's wasm32-unknown-unknown target and wasm-bindgen-cli at the version in
// render-v3/Cargo.lock. Without a Rust toolchain an existing pkg is kept (with a warning); with
// neither, the build stops here, since the TypeScript build imports the generated bindings.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const web = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const crate = path.join(web, 'render-v3');
const out = path.join(web, 'src/v3/pkg');
const exe = process.platform === 'win32' ? '.exe' : '';
const dirs = [...(process.env.PATH ?? '').split(path.delimiter), path.join(os.homedir(), '.cargo/bin'),
  path.join(os.homedir(), 'scoop/persist/rustup/.cargo/bin'), path.join(os.homedir(), 'scoop/apps/rustup/current/.cargo/bin')];
const find = (name) => dirs.map((d) => path.join(d, name + exe)).find((p) => p && fs.existsSync(p));
const cargo = find('cargo'), bindgen = find('wasm-bindgen');
if (!cargo || !bindgen) {
  const have = fs.existsSync(path.join(out, 'dtla_render_v3_bg.wasm'));
  const missing = !cargo ? 'cargo' : 'wasm-bindgen';
  if (have) { console.warn(`renderer v3: ${missing} not found; keeping the existing build in src/v3/pkg`); process.exit(0); }
  console.error(`renderer v3: ${missing} not found and src/v3/pkg has no build. Install Rust (rustup target add wasm32-unknown-unknown)
` +
    `and wasm-bindgen-cli at the version in render-v3/Cargo.lock (cargo install wasm-bindgen-cli --version <v>), or copy a built src/v3/pkg.`);
  process.exit(1);
}
const lock = fs.readFileSync(path.join(crate, 'Cargo.lock'), 'utf8');
const want = /name = "wasm-bindgen"\nversion = "([^"]+)"/.exec(lock)?.[1];
const got = execFileSync(bindgen, ['--version'], { encoding: 'utf8' }).trim().split(' ').pop();
if (want && got !== want) throw new Error(`wasm-bindgen ${got} does not match Cargo.lock ${want}: cargo install wasm-bindgen-cli --version ${want} --locked`);
const env = { ...process.env, PATH: [path.dirname(cargo), process.env.PATH].join(path.delimiter) };
execFileSync(cargo, ['build', '--target', 'wasm32-unknown-unknown', '--release', '--locked'], { cwd: crate, stdio: 'inherit', env });
const wasm = path.join(crate, 'target/wasm32-unknown-unknown/release/dtla_render_v3.wasm');
execFileSync(bindgen, ['--target', 'web', '--out-dir', out, wasm], { stdio: 'inherit' });
console.log(`renderer v3: ${(fs.statSync(path.join(out, 'dtla_render_v3_bg.wasm')).size / 1024).toFixed(0)} KiB wasm`);
