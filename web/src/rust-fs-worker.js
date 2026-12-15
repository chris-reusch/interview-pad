// The Rust compiler's files (web/src/rust.js). A WASIFarm (@oligami/browser_wasi_shim-threads) owns
// the filesystem rustc sees and answers its file calls, which come from rustc's own workers through
// shared memory. One folder, "/":
//
//   /sysroot/lib/rustlib/wasm32-wasip1/lib/   the standard library (wasm32-wasip1.tar, from /vendor/)
//   /main.rs                                  the program, written before each compile
//   /main.wasm                                what rustc makes of it
//   /tmp, /rustcXXXXXX                        rustc's scratch space (it ignores TMPDIR and uses "/")
//
// rustc's stdout and stderr (its diagnostics) are posted to the page as they're written.
//
// page -> worker:  {type: 'write', text}   replace /main.rs and drop everything the last compile left
//                  {type: 'take'}           send /main.wasm (null if rustc didn't write one)
// worker -> page:  {type: 'ready', ref} | {type: 'load-error', error}
//                  {type: 'diag', t} | {type: 'written'} | {type: 'wasm', bytes}

import { WASIFarm } from '@oligami/browser_wasi_shim-threads';
import { File, Directory, PreopenDirectory, ConsoleStdout, OpenFile } from '@bjorn3/browser_wasi_shim';
import { RUSTC_PATH } from './versions.js';
import { untar } from './rust-util.js';

const dec = new TextDecoder();
const dir = (entries) => new Directory(new Map(entries));

function tree(files) {
  const root = new Map();
  for (const [p, data] of files) {
    const parts = p.split('/').filter(Boolean);
    if (!parts.length || parts.includes('..')) continue;
    let d = root;
    for (const name of parts.slice(0, -1)) {
      let next = d.get(name);
      if (!(next instanceof Directory)) d.set(name, (next = new Directory(new Map())));
      d = next.contents;
    }
    d.set(parts[parts.length - 1], new File(data, { readonly: true }));
  }
  return root;
}

let root = null;

// rustc's requests wake this worker through shared memory (Atomics.waitAsync). Safari's engine can miss such
// a wake-up until something else wakes the worker, and then rustc waited until the time limit: 7 of 70
// compiles of a program with 60 errors. So while rustc works, a timer keeps waking the worker.
const TICK_MS = 25;
let ticking = null;

async function start() {
  const res = await fetch(`${RUSTC_PATH}wasm32-wasip1.tar`);
  if (!res.ok) throw new Error(`the Rust standard library didn’t download (HTTP ${res.status})`);
  const libs = tree(untar(await res.arrayBuffer()));
  const sysroot = dir([['lib', dir([['rustlib', dir([['wasm32-wasip1', dir([['lib', new Directory(libs)]])]])]])]]);
  root = new PreopenDirectory('/', new Map([['sysroot', sysroot], ['tmp', dir([])]]));
  const diag = new ConsoleStdout((b) => postMessage({ type: 'diag', t: dec.decode(b) }));
  const stdin = new OpenFile(new File(new ArrayBuffer(0)));
  // allocator_size: the shared buffer file data crosses on its way to rustc; rustc reads whole rlibs
  // (libcore's is 32 MB) in one go.
  const farm = new WASIFarm(stdin, diag, diag, [root], { allocator_size: 128 * 1024 * 1024 });
  postMessage({ type: 'ready', ref: farm.get_ref() });
}

onmessage = (e) => {
  const m = e.data;
  if (!root || !m || typeof m !== 'object') return;
  if (m.type === 'write' && typeof m.text === 'string') {
    ticking ??= setInterval(() => {}, TICK_MS);
    for (const name of [...root.dir.contents.keys()]) if (name !== 'sysroot') root.dir.contents.delete(name);
    root.dir.contents.set('tmp', dir([]));
    root.dir.contents.set('main.rs', new File(new TextEncoder().encode(m.text)));
    postMessage({ type: 'written' });
  } else if (m.type === 'take') {
    clearInterval(ticking);
    ticking = null;
    const f = root.dir.contents.get('main.wasm');
    const bytes = f instanceof File && f.data.byteLength ? f.data.slice().buffer : null;
    postMessage({ type: 'wasm', bytes }, bytes ? [bytes] : []);
  }
};

start().catch((err) => postMessage({ type: 'load-error', error: String((err && err.message) || err) }));
