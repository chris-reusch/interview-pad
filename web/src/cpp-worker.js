// C++, compiled in the browser of whoever presses Run. clang and lld (LLVM 22), built to WebAssembly by
// YoWASP (github.com/YoWASP/clang), turn main.cpp into a wasm32-wasip1 program, which then runs in
// rust-run.js, as a Rust program does. Nothing leaves the browser.
//
// The compiler (17 MB), its C and C++ libraries (3 MB) and the precompiled standard headers (15 MB)
// come from this server's /vendor/ the first time; after that the browser has them. The server sends
// this file with a policy that lets it load those and compile WebAssembly, and nothing else. A Stop in
// the middle of a compile terminates this worker (the page starts a new one).
//
// worker -> page:  {type: 'ready'} | {type: 'load-error', error}      once everything has loaded
// page -> worker:  {type: 'compile', code}
// worker -> page:  {type: 'compiled', wasm?, diagnostics, error?, ms}

import { CLANG_PATH } from './versions.js';
import { CPP_PCH_FILE, CPP_PCH_PATH, compileArgs, includeTree } from './cpp-config.js';

let clang = null; // the YoWASP module: runClang, Exit
let pch = null;

async function load() {
  const at = (p) => new URL(p, self.location.origin).href;
  const [mod, bytes] = await Promise.all([
    import(at(`${CLANG_PATH}bundle.js`)),
    fetch(at(CPP_PCH_PATH + CPP_PCH_FILE)).then((r) => {
      if (!r.ok) throw new Error(`the precompiled headers didn’t load (HTTP ${r.status})`);
      return r.arrayBuffer();
    }),
  ]);
  // Fetch and compile clang, and unpack its headers and libraries (quietly: by default it logs progress).
  await mod.runClang(null, {}, { fetchProgress: () => {} });
  clang = mod;
  pch = new Uint8Array(bytes);
}

async function compile(code) {
  const t0 = performance.now();
  const dec = new TextDecoder();
  let text = '';
  const sink = (bytes) => {
    if (bytes) text += dec.decode(bytes, { stream: true });
  };
  let wasm = null;
  let error;
  try {
    const out = await clang.runClang(compileArgs(), { 'main.cpp': code, [CPP_PCH_FILE]: pch, ...includeTree() }, { stdout: sink, stderr: sink });
    wasm = out['main.wasm'] ?? null;
  } catch (err) {
    // Exit: clang said why on stderr (a compile error). Anything else is the compiler failing.
    if (!(err instanceof clang.Exit)) error = String((err && err.message) || err).slice(0, 300);
  }
  return { wasm, diagnostics: text, error, ms: Math.round(performance.now() - t0) };
}

const loading = load().then(
  () => postMessage({ type: 'ready' }),
  (err) => postMessage({ type: 'load-error', error: String((err && err.message) || err).slice(0, 300) }),
);

onmessage = async (e) => {
  const m = e.data;
  if (!m || m.type !== 'compile' || typeof m.code !== 'string') return;
  await loading;
  if (!clang) return postMessage({ type: 'compiled', wasm: null, diagnostics: '', error: 'the compiler didn’t load', ms: 0 });
  const r = await compile(m.code);
  // A fresh copy for the page, so nothing in the compiler's file tree is handed over.
  const wasm = r.wasm && new Uint8Array(r.wasm);
  postMessage({ type: 'compiled', ...r, wasm }, wasm ? [wasm.buffer] : []);
};
