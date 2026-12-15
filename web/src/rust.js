// Rust, compiled and run in the browser of whoever presses Run. rustc 1.83 itself (with LLVM and
// lld), compiled to WebAssembly, turns main.rs into a wasm32-wasip1 program, which then runs in a
// worker of its own. Nothing leaves the browser.
//
//   rust-fs.js      the files rustc sees: the standard library, main.rs, what it writes
//   rust-rustc.js   rustc; each compile starts rust-bg.js, which starts rust-thread.js workers for
//                   rustc's threads, all on one shared WebAssembly memory
//   rust-run.js     the program (a fresh worker per run)
//
// The compiler (20 MB) and the standard library (19 MB) come from this server's /vendor/ the first
// time; after that the browser has them. rustc's threads share memory, so this needs SharedArrayBuffer
// (the server makes the page cross-origin isolated) and Atomics.waitAsync: current Chrome, Edge, Safari
// and Firefox have both.

import { rustcArgs, cleanDiagnostics, parseTestList, testVerdict, testSummary } from './rust-util.js';

export { isTestCrate, prepareTests } from './rust-util.js';

/** Why this browser can't compile Rust, or null if it can. */
export function rustUnsupported() {
  if (typeof SharedArrayBuffer !== 'function' || !globalThis.crossOriginIsolated) {
    return 'shared memory is off on this page (it isn’t cross-origin isolated)';
  }
  if (typeof Atomics.waitAsync !== 'function') return 'this browser lacks Atomics.waitAsync';
  return null;
}

/** Requests to a worker, one at a time: post a message, wait for the reply of the given type. (cpp.js
 * uses it too.) */
export function channel(worker, onOther) {
  let pending = null;
  let dead = null;
  const fail = (err) => {
    dead ??= err;
    const p = pending;
    pending = null;
    p?.reject(err);
  };
  worker.onmessage = (e) => {
    const m = e.data;
    if (m && m.type === 'load-error') fail(new Error(String(m.error)));
    else if (pending && m && m.type === pending.type) {
      const p = pending;
      pending = null;
      p.resolve(m);
    } else onOther?.(m);
  };
  worker.onerror = (e) => {
    e.preventDefault();
    fail(new Error(e.message || 'a compiler worker didn’t start'));
  };
  return {
    request(msg, type, transfer = []) {
      if (dead) return Promise.reject(dead);
      return new Promise((resolve, reject) => {
        pending = { type, resolve, reject };
        if (msg) worker.postMessage(msg, transfer);
      });
    },
    fail,
  };
}

/** The compiler's workers, started on first use and kept. */
export class RustToolchain {
  constructor(onState = () => {}) {
    this.onState = onState;
    this.state = 'idle'; // idle | loading | ready | error | unsupported
    this.loading = null;
    this.workers = [];
    this.fs = null;
    this.rustc = null;
    this.diag = '';
    this.gen = 0;
  }

  setState(state, error = '') {
    this.state = state;
    this.onState(state, error);
  }

  /** Start the workers and load the compiler and the standard library. Idempotent. */
  load() {
    if (this.loading) return this.loading;
    const why = rustUnsupported();
    if (why) {
      this.setState('unsupported', why);
      return Promise.reject(new Error(why));
    }
    const gen = ++this.gen;
    this.setState('loading');
    const fsw = new Worker('/rust-fs.js', { type: 'module', name: 'rust-files' });
    const rcw = new Worker('/rust-rustc.js', { type: 'module', name: 'rustc' });
    this.workers = [fsw, rcw];
    this.fs = channel(fsw, (m) => {
      if (m && m.type === 'diag') this.diag += String(m.t);
    });
    this.rustc = channel(rcw);
    const { fs, rustc } = this;
    this.loading = (async () => {
      try {
        const { ref } = await fs.request(null, 'ready');
        await rustc.request({ type: 'init', refs: [ref] }, 'ready');
        if (gen === this.gen) this.setState('ready');
      } catch (err) {
        if (gen === this.gen) this.reset('error', String((err && err.message) || err));
        throw err;
      }
    })();
    return this.loading;
  }

  /** Throw the workers away (a Stop mid-compile does this); the next load() starts over. */
  reset(state = 'idle', error = '') {
    this.gen++;
    for (const w of this.workers) w.terminate();
    const stopped = new Error('stopped');
    this.fs?.fail(stopped);
    this.rustc?.fail(stopped);
    this.workers = [];
    this.fs = this.rustc = this.loading = null;
    this.setState(state, error);
  }

  /** Compile a program (or, with test, its tests). Resolves to {ok, wasm, diagnostics, error, ms}. */
  async compile(code, { test = false } = {}) {
    await this.load();
    const { fs, rustc } = this;
    this.diag = '';
    await fs.request({ type: 'write', text: code }, 'written');
    const r = await rustc.request({ type: 'compile', args: rustcArgs({ test }) }, 'compiled');
    // rust-fs.js posts rustc's output before it answers this, so this.diag is complete after it.
    const { bytes } = await fs.request({ type: 'take' }, 'wasm');
    return { ok: !!bytes, wasm: bytes, diagnostics: cleanDiagnostics(this.diag), error: r.error, ms: r.ms };
  }
}

/**
 * Run a compiled program (Rust's or C++'s: lang says which, for what a crash means) in a fresh worker;
 * onOut(s, t) gets its output as it's written. Returns {done, stop}: done resolves to {exit, why, ms},
 * or to null if stopped.
 */
export function runProgram(wasm, { stdin = '', args = [], lang = 'rust', onOut = () => {} } = {}) {
  const w = new Worker('/rust-run.js', { type: 'module', name: 'rust-program' });
  let settle;
  const done = new Promise((resolve) => (settle = resolve));
  const end = (res) => {
    w.terminate();
    settle(res);
  };
  w.onmessage = (e) => {
    const m = e.data;
    if (m && m.type === 'out') onOut(m.s, String(m.t));
    else if (m && m.type === 'done') end({ exit: m.exit, why: m.why, ms: m.ms });
  };
  w.onerror = (e) => {
    e.preventDefault();
    end({ exit: null, why: 'start', error: e.message || 'the program’s worker didn’t start' });
  };
  w.postMessage({ type: 'run', wasm, stdin, args, lang });
  return { done, stop: () => end(null) };
}

/**
 * Run a test program (compiled with --test) the way `cargo test` reports, one test per run: a failing
 * test aborts its program here, and this way the rest still run. `track` gets each run, so a Stop can
 * end it. Resolves to {exit, failed}, or null if stopped.
 */
export async function runTests(wasm, shouldPanic, { onOut, track }) {
  const t0 = performance.now();
  const collect = async (args) => {
    let out = '';
    let err = '';
    const p = runProgram(wasm, {
      args,
      onOut: (s, t) => {
        if (s === 'out') out += t;
        else err += t;
      },
    });
    track(p);
    const res = await p.done;
    return res && { ...res, out, err };
  };
  const list = await collect(['--list', '--format', 'terse']);
  if (!list) return null;
  if (list.exit !== 0) {
    onOut('err', list.out + list.err);
    return { exit: list.exit ?? 1, failed: 0 };
  }
  const names = parseTestList(list.out);
  onOut('out', `\nrunning ${names.length} test${names.length === 1 ? '' : 's'}\n`);
  const results = [];
  for (const name of names) {
    const res = await collect([name, '--exact', '--nocapture', '--test-threads=1']);
    if (!res) return null;
    const v = testVerdict(res, name, shouldPanic);
    const label = shouldPanic.has(name.split('::').pop()) ? `${name} - should panic` : name;
    onOut('out', `test ${label} ... ${v.status}\n`);
    results.push({ name, ...v });
  }
  onOut('out', testSummary(results, performance.now() - t0));
  const failed = results.filter((r) => r.status === 'FAILED').length;
  return { exit: failed ? 101 : 0, failed };
}
