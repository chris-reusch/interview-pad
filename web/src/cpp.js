// C++, compiled and run in the browser of whoever presses Run. clang and lld, compiled to WebAssembly,
// turn main.cpp into a wasm32-wasip1 program in a worker of their own (cpp-worker.js, served as
// /cpp-clang.js), and the program then runs as a Rust program does (rust-run.js, a fresh worker per
// run). Nothing leaves the browser.
//
// The compiler, its libraries and the precompiled standard headers (35 MB in all) come from this
// server's /vendor/ the first time; after that the browser has them. clang runs on one thread, so
// unlike Rust this needs no shared memory.

import { channel } from './rust.js';
import { cleanCppDiagnostics } from './cpp-util.js';

export { runProgram } from './rust.js';

/** Why this browser can't compile C++, or null if it can. */
export function cppUnsupported() {
  if (typeof WebAssembly !== 'object' || typeof WebAssembly.instantiate !== 'function') return 'this browser has no WebAssembly';
  return null;
}

/** The compiler's worker, started on first use and kept. */
export class CppToolchain {
  constructor(onState = () => {}) {
    this.onState = onState;
    this.state = 'idle'; // idle | loading | ready | error | unsupported
    this.loading = null;
    this.worker = null;
    this.clang = null;
    this.gen = 0;
  }

  setState(state, error = '') {
    this.state = state;
    this.onState(state, error);
  }

  /** Start the worker and load the compiler, its libraries and the precompiled headers. Idempotent. */
  load() {
    if (this.loading) return this.loading;
    const why = cppUnsupported();
    if (why) {
      this.setState('unsupported', why);
      return Promise.reject(new Error(why));
    }
    const gen = ++this.gen;
    this.setState('loading');
    this.worker = new Worker('/cpp-clang.js', { type: 'module', name: 'clang' });
    this.clang = channel(this.worker);
    const { clang } = this;
    this.loading = (async () => {
      try {
        await clang.request(null, 'ready');
        if (gen === this.gen) this.setState('ready');
      } catch (err) {
        if (gen === this.gen) this.reset('error', String((err && err.message) || err));
        throw err;
      }
    })();
    return this.loading;
  }

  /** Throw the worker away (a Stop mid-compile does this); the next load() starts over. */
  reset(state = 'idle', error = '') {
    this.gen++;
    this.worker?.terminate();
    this.clang?.fail(new Error('stopped'));
    this.worker = this.clang = this.loading = null;
    this.setState(state, error);
  }

  /** Compile a program. Resolves to {ok, wasm, diagnostics, error, ms}. */
  async compile(code) {
    await this.load();
    const r = await this.clang.request({ type: 'compile', code }, 'compiled');
    const wasm = r.wasm instanceof Uint8Array && r.wasm.length ? r.wasm : null;
    return { ok: !!wasm, wasm, diagnostics: cleanCppDiagnostics(r.diagnostics), error: r.error, ms: r.ms };
  }
}
