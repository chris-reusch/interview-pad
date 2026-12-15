// Runs one compiled program (wasm32-wasip1), Rust's or C++'s, and posts its output as it's written. A
// fresh worker per run; to stop a run, the page terminates it.
//
// The program's whole world is this WASI shim (@bjorn3/browser_wasi_shim): stdin (the Input box),
// stdout, stderr, args, a clock and random numbers. No files, no network. The server sends this file
// with a policy that lets it compile WebAssembly and nothing else: no fetch, no workers, no imports.
//
// page -> worker:  {type: 'run', run, wasm, stdin, args, lang}   lang: 'rust' | 'cpp'
// worker -> page:  {type: 'out', run, s: 'out' | 'err' | 'sys', t}
//                  {type: 'done', run, exit, why, ms}
//                  why: undefined (it returned or called exit) | 'limit' | 'trap', and what the
//                       language's trapOutcome says: 'panic' | 'stack' | 'oom' | 'abort' (Rust),
//                       'stack' | 'segv' | 'fpe' | 'oom' | 'assert' | 'check' | 'exception' | 'abort' (C++)

import { WASI, File, OpenFile, ConsoleStdout } from '@bjorn3/browser_wasi_shim';
import { trapOutcome } from './rust-util.js';
import { cppTrapOutcome } from './cpp-util.js';

const OUTPUT_LIMIT = 100_000; // characters of output kept per run

class OutputLimit extends Error {}

onmessage = async (e) => {
  const m = e.data;
  if (!m || m.type !== 'run') return;
  let total = 0;
  let stderr = '';
  let last = ''; // the last character written
  const post = (s, t) => {
    if (t) last = t[t.length - 1];
    postMessage({ type: 'out', run: m.run, s, t });
  };
  // A note (it starts with a line break) gets a blank line above it, also after output that ended
  // mid-line, like libc++'s "… was thrown in -fno-exceptions mode" message.
  const note = (t) => post('sys', last && last !== '\n' && t.startsWith('\n') ? '\n' + t : t);
  // Each write is posted at once; the page batches them.
  const emit = (s, t) => {
    if (!t) return;
    if (total + t.length > OUTPUT_LIMIT) {
      post(s, t.slice(0, OUTPUT_LIMIT - total));
      throw new OutputLimit();
    }
    total += t.length;
    if (s === 'err') stderr = (stderr + t).slice(-4000);
    post(s, t);
  };
  const stream = (s) => {
    const dec = new TextDecoder();
    return new ConsoleStdout((buf) => emit(s, dec.decode(buf, { stream: true })));
  };
  const stdin = new OpenFile(new File(new TextEncoder().encode(typeof m.stdin === 'string' ? m.stdin : ''), { readonly: true }));
  const args = ['main', ...(Array.isArray(m.args) ? m.args.map(String) : [])];
  const wasi = new WASI(args, [], [stdin, stream('out'), stream('err')], { debug: false }); // (no options turns its logging on)
  const t0 = performance.now();
  let exit = 0;
  let why;
  try {
    const { instance } = await WebAssembly.instantiate(m.wasm, { wasi_snapshot_preview1: wasi.wasiImport });
    exit = wasi.start(instance);
  } catch (err) {
    if (err instanceof OutputLimit) {
      note(`\n[output cut off at ${OUTPUT_LIMIT.toLocaleString('en-US')} characters; the program was stopped]\n`);
      [exit, why] = [null, 'limit'];
    } else {
      const o = (m.lang === 'cpp' ? cppTrapOutcome : trapOutcome)(err, stderr);
      if (o.err) post('err', o.err);
      if (o.sys) note(o.sys);
      [exit, why] = [o.exit, o.why];
    }
  }
  postMessage({ type: 'done', run: m.run, exit, why, ms: Math.round(performance.now() - t0) });
};
