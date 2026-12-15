// rustc (web/src/rust.js). Compiles rustc.wasm (95 MB of WebAssembly, from /vendor/; the browser caches
// both the download and the compiled code) once, then runs it once per Run.
//
// rustc is a WASI program built for wasm32-wasip1-threads, so it gets a WASIFarmAnimal
// (@oligami/browser_wasi_shim-threads): its file calls go to rust-fs.js through shared memory, and
// its threads are workers (rust-thread.js) that rust-bg.js starts on request, all sharing one
// WebAssembly.Memory. An Animal runs one program, so each compile gets a fresh one.
//
// page -> worker:  {type: 'init', refs}          refs: rust-fs.js's farm
//                  {type: 'compile', args}
// worker -> page:  {type: 'ready'} | {type: 'load-error', error}
//                  {type: 'compiled', code, error, ms}

import { WASIFarmAnimal } from '@oligami/browser_wasi_shim-threads';
import { RUSTC_PATH } from './versions.js';

// rustc's main thread wants a big stack; TMPDIR is set for form's sake (this build writes its scratch
// folders under "/" regardless).
const ENV = ['RUST_MIN_STACK=16777216', 'TMPDIR=/tmp', 'RUST_BACKTRACE=0'];
const here = (p) => new URL(p, self.location.href).href;

let rustc = null;
let refs = null;

onmessage = async (e) => {
  const m = e.data;
  if (!m || typeof m !== 'object') return;
  if (m.type === 'init') {
    refs = m.refs;
    try {
      rustc = await WebAssembly.compileStreaming(fetch(`${RUSTC_PATH}rustc.wasm`));
      postMessage({ type: 'ready' });
    } catch (err) {
      postMessage({ type: 'load-error', error: `the Rust compiler didn’t load: ${(err && err.message) || err}` });
    }
  } else if (m.type === 'compile' && rustc) {
    const t0 = performance.now();
    let code = null;
    let error = null;
    let wasi = null;
    try {
      wasi = new WASIFarmAnimal(refs, ['rustc', ...m.args], ENV, {
        can_thread_spawn: true,
        thread_spawn_worker_url: here('/rust-thread.js'),
        thread_spawn_wasm: rustc,
        worker_background_worker_url: here('/rust-bg.js'),
      });
      await wasi.wait_worker_background_worker();
      // rustc's memory must start bigger than the shim's default (16 MiB).
      wasi.get_share_memory().memory.grow(200);
      wasi.args = ['rustc', ...m.args];
      code = wasi.block_start_on_thread();
    } catch (err) {
      // A failed compile ends here too: rustc exits from one of its threads, which the shim reports
      // as a trap. Whether it worked is told by the diagnostics and by whether main.wasm exists.
      error = String((err && err.message) || err).slice(0, 500);
    }
    try {
      wasi?.destroy();
    } catch {}
    postMessage({ type: 'compiled', code, error, ms: Math.round(performance.now() - t0) });
  }
};
