// The Python runner: a module Web Worker that loads Pyodide (CPython 3.14 compiled to WebAssembly)
// and runs one program at a time. Each participant's page starts one when the room is in Python
// (web/src/runner.js).
//
// Pyodide comes from jsDelivr. If that fails or stalls, the page starts this worker again as
// /py-worker.js?from=local, which loads this server's own copy (/vendor/pyodide/, fetched by
// scripts/vendor.mjs): the same version, packages included.
//
// To stop a run, the page terminates this worker and starts a new one, so nothing here has to cope
// with being interrupted. The server sends this file with its own strict CSP (pyWorkerCsp in
// server/server.mjs): the code it runs may have been typed by someone else in the room, and that
// policy lets it load Pyodide (from jsDelivr or this server) and nothing else, so it can't use the
// browser of whoever pressed Run to reach the network, their LAN, or other sites.
//
// page -> worker:  {type: 'run', run, code, stdin}
// worker -> page:  {type: 'ready', version, python, from: 'cdn' | 'local'} | {type: 'load-error', error}
//                  {type: 'out', run, s: 'out' | 'err' | 'sys', t}
//                  {type: 'done', run, exit, ms} | {type: 'fatal', run, error}

import { PYODIDE_CDN_URL, PYODIDE_LOCAL_PATH } from './src/versions.js';

const LOCAL = new URL(self.location.href).searchParams.get('from') === 'local';
const INDEX_URL = LOCAL ? new URL(PYODIDE_LOCAL_PATH, self.location.href).href : PYODIDE_CDN_URL;

// A CDN that is down usually fails fast, but one that stalls would leave Python loading forever.
function deadline(promise, ms, what) {
  if (LOCAL) return promise;
  return Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(new Error(`${what} took too long`)), ms))]);
}
const OUTPUT_LIMIT = 100_000; // characters of output kept per run

// Runs the program as __main__ in a fresh namespace, with the room's stdin, and prints tracebacks
// without this wrapper's frame. Afterwards it puts back anything a program may have changed that
// would leak into the next run (std streams, builtins, recursion limit).
const HELPER = `
import builtins, io, linecache, sys, traceback

_ip_builtins = dict(builtins.__dict__)
_ip_recursion = sys.getrecursionlimit()

def _ip_run(code, stdin):
    name = "main.py"
    linecache.cache[name] = (len(code), None, code.splitlines(True), name)
    sys.stdin = io.TextIOWrapper(io.BytesIO(stdin.encode("utf-8")), encoding="utf-8")
    status = 0
    try:
        exec(compile(code, name, "exec"), {"__name__": "__main__", "__file__": name})
    except SystemExit as e:
        if e.code is None:
            status = 0
        elif isinstance(e.code, int):
            status = e.code
        else:
            print(e.code, file=sys.stderr)
            status = 1
    except BaseException as e:
        tb = e.__traceback__.tb_next if e.__traceback__ else None
        traceback.print_exception(type(e), e, tb)
        status = 1
    finally:
        for f in (sys.stdout, sys.stderr):
            try:
                f.flush()
            except Exception:
                pass
        sys.stdin, sys.stdout, sys.stderr = sys.__stdin__, sys.__stdout__, sys.__stderr__
        builtins.__dict__.clear()
        builtins.__dict__.update(_ip_builtins)
        sys.setrecursionlimit(_ip_recursion)
    return status
`;

let pyodide = null;
let runPy = null;
let runId = null;
let total = 0;
let truncated = false;

// Each write is posted at once. Batching has to happen on the page's side: while Python runs it holds
// this thread, so a timer here would never fire, and the last print before a long silent stretch
// (or an endless loop) would sit unseen in a buffer.
function emit(s, t) {
  if (!t || truncated) return;
  if (total + t.length > OUTPUT_LIMIT) {
    t = t.slice(0, OUTPUT_LIMIT - total);
    truncated = true;
  }
  total += t.length;
  if (t) postMessage({ type: 'out', run: runId, s, t });
  if (truncated) {
    postMessage({ type: 'out', run: runId, s: 'sys', t: `\n[output cut off at ${OUTPUT_LIMIT.toLocaleString('en-US')} characters]\n` });
  }
}

function writer(stream) {
  const decoder = new TextDecoder();
  return {
    isatty: false,
    write(buffer) {
      emit(stream, decoder.decode(buffer, { stream: true }));
      return buffer.length;
    },
  };
}

const ready = (async () => {
  const { loadPyodide } = await deadline(import(INDEX_URL + 'pyodide.mjs'), 15_000, 'jsDelivr');
  // Unbuffered, so prints show up as they happen and stdout/stderr keep their order.
  pyodide = await deadline(loadPyodide({ indexURL: INDEX_URL, env: { PYTHONUNBUFFERED: '1' } }), 120_000, 'Pyodide from jsDelivr');
  pyodide.setStdout(writer('out'));
  pyodide.setStderr(writer('err'));
  pyodide.runPython(HELPER);
  runPy = pyodide.globals.get('_ip_run');
  const python = pyodide.runPython('import sys; sys.version.split()[0]');
  postMessage({ type: 'ready', version: pyodide.version, python, from: LOCAL ? 'local' : 'cdn' });
})().catch((err) => {
  postMessage({ type: 'load-error', error: String((err && err.message) || err) });
});

self.onmessage = async (e) => {
  const m = e.data;
  if (!m || m.type !== 'run' || typeof m.code !== 'string') return;
  await ready;
  if (!runPy) return;
  runId = m.run;
  total = 0;
  truncated = false;
  try {
    // Pulls in packages Pyodide ships (numpy, pandas, ...) when the code imports them.
    await pyodide.loadPackagesFromImports(m.code, {
      messageCallback: (msg) => emit('sys', `[${msg}]\n`),
      errorCallback: (msg) => emit('sys', `[${msg}]\n`),
    });
  } catch (err) {
    emit('sys', `[could not load packages: ${(err && err.message) || err}]\n`);
  }
  const t0 = performance.now();
  let exit;
  try {
    exit = runPy(m.code, typeof m.stdin === 'string' ? m.stdin : '');
  } catch (err) {
    postMessage({ type: 'fatal', run: runId, error: String((err && err.message) || err) });
    return;
  }
  postMessage({ type: 'done', run: runId, exit: Number(exit) || 0, ms: Math.round(performance.now() - t0) });
};
