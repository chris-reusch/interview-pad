// Runs the room's code for this participant and writes the output into the shared document, so
// everyone sees the same console. Every participant has one: whoever presses Run runs the code on
// their own machine. Nobody's tab is special, so anyone can leave without stopping the others.
//
//   Python      a Pyodide worker (/py-worker.js), loaded when the room is set to Python and kept.
//               Pyodide comes from jsDelivr, or from this server's copy when jsDelivr doesn't answer.
//   JavaScript  a fresh worker per run (/js-worker.js)
//   Rust        rustc compiled to WebAssembly, loaded when the room is set to Rust and kept; the
//               program it makes runs in a fresh worker per run (rust.js)
//   C++         clang compiled to WebAssembly, loaded when the room is set to C++ and kept; its
//               program runs the way Rust's does (cpp.js)
//
// Shared state (all inside the Yjs document):
//   run.request  {id, by, runner, lang, at}   set by the person pressing Run; `runner` is their client id
//   run.stop     {run, by, at}                anyone sets it to stop run `run`
//   run.state    {id, n, lang, status, by, runner, phase?, ms?, compileMs?, exit?, stoppedBy?, note?}
//                written by the runner
//                status: starting | running | ok | error | stopped | timeout | crashed
//                phase (Rust and C++, while running): loading | compiling | running
//   output       Y.Array, oldest first, written by the runners. The console shows it run by run:
//                  {r: run id, s: 'run', st: {id, n, lang, by, runner, at}}   a run begins
//                  {r: run id, s: 'out' | 'err' | 'sys', t: text}             what it printed
//                  {r: run id, s: 'end', st: <its last run.state>}            how it ended
//                A new run drops the oldest ones (KEEP_RUNS, KEEP_CHARS); Clear drops them all.
//
// If two people press Run at the same moment, both start, the shared `state` settles on one of the
// two runs, and the other runner drops out: it ends its run as 'abandoned', which the console hides.
// Output is tagged with its run id, so the two never mix. A run whose runner has left (its tab
// closed) is treated as over by everyone else (see inProgress in main.js).

import { LANGS, isLang, langOf } from './langs.js';
import { RustToolchain, runProgram, runTests, isTestCrate, prepareTests } from './rust.js';
import { CppToolchain } from './cpp.js';
import { CPP_NOTES, hasMain } from './cpp-util.js';
import { trimPoint } from './history.js';

export const TIME_LIMIT_MS = 30_000;
/** The languages compiled before they run, and what each one's toolchain state is called in awareness. */
const COMPILED = { rust: { key: 'rs', name: 'Rust' }, cpp: { key: 'cc', name: 'C++' } };
const OUTPUT_LIMIT = 100_000; // the engines cut output here; this side only guards against floods
const FLUSH_MS = 50; // the workers post every write; they reach the shared document in batches

export class Runner {
  constructor(doc, awareness) {
    this.doc = doc;
    this.awareness = awareness;
    this.run = doc.getMap('run');
    this.pad = doc.getMap('pad');
    this.output = doc.getArray('output');
    this.stdin = doc.getText('stdin');
    this.worker = null; // Python's, kept between runs
    this.py = null;
    this.pyLocal = false; // Pyodide from this server's copy (jsDelivr didn't answer)
    this.rust = new RustToolchain((state, error) => this.setTool('rust', state, error));
    this.cpp = new CppToolchain((state, error) => this.setTool('cpp', state, error));
    this.job = null; // how to stop the current JavaScript, Rust or C++ run
    this.current = null;
    this.opened = null; // the run whose header this browser last put in the console
    this.timer = null;
    this.pending = [];
    this.flushTimer = null;
    this.lastFlush = 0;
    this.run.observe(() => this.check());
    // Load Python as soon as the room turns out to be in Python (from jsDelivr, ~6 MB the first
    // time), so Run is instant. A browser that just joined learns the room's language when it syncs;
    // if nothing has said by then (an old room, or nobody else here), the room is in Python.
    // Rust's and C++'s compilers load the same way (40 and 35 MB from this server the first time,
    // then cached).
    this.pad.observe(() => {
      this.wantPython();
      this.wantCompiler();
    });
    this.wantPython();
    this.wantCompiler();
    this.startTimer = setTimeout(() => this.wantPython(true), 2000);
    this.stopped = false;
  }

  /** The room closed: stop Python (and loading anything) for good. */
  stop() {
    this.stopped = true;
    clearTimeout(this.startTimer);
    this.job?.stop();
    this.worker?.terminate();
    this.worker = null;
  }

  /** The toolchain that compiles a language, if it's compiled. */
  tool(lang) {
    return lang === 'rust' ? this.rust : lang === 'cpp' ? this.cpp : null;
  }

  wantCompiler() {
    if (this.stopped || this.pad.get('lang') === undefined) return;
    const tool = this.tool(langOf(this.pad));
    if (tool?.state === 'idle') tool.load().catch(() => {}); // the state says how it went
  }

  /** Tell the others how this browser's compiler is doing (awareness rs / cc, and rsError / ccError). */
  setTool(lang, state, error = '') {
    const { key } = COMPILED[lang];
    const s = this.awareness.getLocalState();
    if (s) this.awareness.setLocalState({ ...s, [key]: state, [`${key}Error`]: String(error).slice(0, 300) });
  }

  wantPython(assumeDefault = false) {
    if (this.stopped || (this.pad.get('lang') === undefined && !assumeDefault)) return;
    if (langOf(this.pad) === 'python' && !this.worker && this.py !== 'error') this.startPython();
  }

  setPy(py, extra = {}) {
    this.py = py;
    const s = this.awareness.getLocalState();
    if (s) this.awareness.setLocalState({ ...s, py, ...extra });
  }

  startPython(local = this.pyLocal) {
    this.worker?.terminate();
    this.pyLocal = local;
    this.setPy('loading');
    const w = new Worker(local ? '/py-worker.js?from=local' : '/py-worker.js', { type: 'module', name: 'python' });
    this.worker = w;
    w.onmessage = (e) => this.onPython(w, e.data);
    w.onerror = (e) => {
      e.preventDefault();
      if (w === this.worker) this.pythonFailed(e.message || 'the Python worker would not start');
    };
  }

  onPython(w, msg) {
    if (w !== this.worker || !msg || typeof msg !== 'object') return;
    if (msg.type === 'ready') {
      this.setPy('ready', { pyVersion: String(msg.python || '').slice(0, 16), pyFrom: msg.from === 'local' ? 'local' : 'cdn' });
      this.check();
    } else if (msg.type === 'load-error' && !this.pyLocal) {
      // jsDelivr didn't deliver Pyodide: load this server's copy instead.
      console.warn('interview-pad: Pyodide from jsDelivr failed, using this server’s copy:', msg.error);
      this.startPython(true);
    } else if (msg.type === 'load-error') {
      this.pythonFailed(String(msg.error || 'unknown error').slice(0, 300));
    } else if (!this.current || msg.run !== this.current.id) {
      // output from a run that is already over
    } else if (msg.type === 'out') {
      this.queue(msg.s, msg.t);
    } else if (msg.type === 'done') {
      const exit = Number(msg.exit) | 0;
      this.finish(exit === 0 ? 'ok' : 'error', { exit, ms: Math.max(0, Number(msg.ms) | 0) });
    } else if (msg.type === 'fatal') {
      this.queue('sys', `\n[Python crashed: ${String(msg.error).slice(0, 300)}. Restarting it.]\n`);
      this.py = 'loading';
      this.finish('crashed');
      this.startPython();
    }
  }

  pythonFailed(detail) {
    console.error('interview-pad: Python failed:', detail);
    if (this.current?.lang === 'python') {
      this.queue('sys', `\n[Python stopped working: ${detail}]\n`);
      this.py = 'error';
      this.finish('crashed');
    }
    this.worker?.terminate();
    this.worker = null;
    this.setPy('error', { pyError: detail });
    // A run that was waiting here for Python to load won't get it: end it, so Run works again (and
    // retries the load).
    const st = this.run.get('state');
    if (!this.current && st?.status === 'starting' && st.runner === this.doc.clientID) {
      const state = { ...st, status: 'crashed', note: 'Python didn’t load' };
      this.doc.transact(() => {
        this.openRun(st);
        this.output.push([{ r: st.id, s: 'sys', t: `[Python didn’t load: ${detail}]\n` }, { r: st.id, s: 'end', st: state }]);
        this.run.set('state', state);
      });
    }
  }

  /** Look at the shared run state and act on it. Runs after every change to `run`. */
  check() {
    const me = this.doc.clientID;
    const req = this.run.get('request');
    const st = this.run.get('state');
    const stop = this.run.get('stop');
    if (this.current) {
      if (st && st.id !== this.current.id) this.abandon(); // someone else's simultaneous run won
      else if (stop && stop.run === this.current.id) this.halt('stopped', stop.by);
      return;
    }
    if (!req || req.runner !== me || typeof req.id !== 'string') return; // not ours to run
    if (st && st.id === req.id && st.status !== 'starting') return; // already handled
    const lang = isLang(req.lang) ? req.lang : 'python';
    const head = { id: req.id, n: st?.id === req.id ? st.n : (st?.n || 0) + 1, lang, by: clip(req.by), runner: me, at: Date.now() };
    if (stop && stop.run === req.id) {
      const state = { ...head, status: 'stopped', stoppedBy: clip(stop.by) };
      this.doc.transact(() => {
        this.openRun(head);
        this.output.push([{ r: req.id, s: 'end', st: state }]);
        this.run.set('state', state);
      });
      return;
    }
    if (lang === 'python' && this.py !== 'ready') {
      if (!st || st.id !== req.id) {
        this.doc.transact(() => {
          this.openRun(head);
          this.run.set('state', { ...head, status: 'starting' });
        });
      }
      // A new Run is the retry button; after an error it tries jsDelivr again, then this server's copy.
      if (!this.worker || this.py === 'error') this.startPython(this.py === 'error' ? false : undefined);
      return;
    }
    this.start(head, lang);
  }

  /**
   * Begin a run's section of the console, once: first drop the oldest runs (history.js), then put
   * in its header. Called inside a transaction, together with the run state it goes with.
   */
  openRun(head) {
    if (this.opened === head.id) return;
    this.opened = head.id;
    const cut = trimPoint(this.output.toArray());
    if (cut) this.output.delete(0, cut);
    const { id, n, lang, by, runner, at } = head;
    this.output.push([{ r: id, s: 'run', st: { id, n, lang, by, runner, at } }]);
  }

  start(head, lang) {
    const { n } = head;
    // Set before the transaction: observers fire inside it and must see a run in progress.
    const cur = (this.current = { id: head.id, n, lang, by: head.by, t0: performance.now(), chars: 0, full: false });
    this.doc.transact(() => {
      this.openRun(head);
      this.run.set('state', { id: cur.id, n, lang, status: 'running', by: cur.by, runner: this.doc.clientID });
    });
    const code = this.doc.getText(LANGS[lang].key).toString();
    const stdin = this.stdin.toString();
    // Rust and C++ start the clock themselves, once the compiler has loaded: a slow first download
    // isn't the program's fault (Python's load happens before start(), while the run says "starting").
    if (!COMPILED[lang]) this.timer = setTimeout(() => this.halt('timeout'), TIME_LIMIT_MS);
    if (lang === 'python') {
      this.setPy('busy');
      this.worker.postMessage({ type: 'run', run: cur.id, code, stdin });
    } else if (lang === 'javascript') {
      this.startJavaScript(cur, code, stdin);
    } else {
      this.startCompiled(cur, code, stdin, lang);
    }
  }

  startJavaScript(cur, code, stdin) {
    const w = new Worker('/js-worker.js', { name: 'javascript' });
    this.job = { stop: () => w.terminate() };
    w.onmessage = (e) => {
      const msg = e.data;
      if (this.current !== cur || !msg || typeof msg !== 'object' || msg.run !== cur.id) return;
      if (msg.type === 'out') {
        this.queue(msg.s, msg.t);
      } else if (msg.type === 'done') {
        const exit = Number(msg.exit) | 0;
        this.endJob();
        this.finish(exit === 0 ? 'ok' : 'error', { exit, ms: Math.max(0, Number(msg.ms) | 0) });
      }
    };
    w.onerror = (e) => {
      e.preventDefault();
      if (this.current !== cur) return;
      this.queue('sys', `\n[JavaScript couldn’t start: ${String(e.message || 'the worker failed to load').slice(0, 300)}]\n`);
      this.endJob();
      this.finish('crashed', { note: 'JavaScript couldn’t start' });
    };
    w.postMessage({ type: 'run', run: cur.id, code, stdin });
  }

  /** Rust or C++: load the compiler (the first time), compile, run. */
  startCompiled(cur, code, stdin, lang) {
    const tool = this.tool(lang);
    const job = { live: true, prog: null, compiling: false };
    this.job = {
      stop: () => {
        job.live = false;
        job.prog?.stop();
        if (job.compiling) tool.reset(); // the only way to interrupt the compiler
      },
    };
    this.compiledRun(cur, job, code, stdin, lang, tool).catch((err) => {
      if (!job.live || this.current !== cur) return;
      const { name } = COMPILED[lang];
      const detail = String((err && err.message) || err).slice(0, 300);
      const who = lang === 'rust' ? ' Anyone using Chrome, Edge or Safari can press Run.' : '';
      this.queue('sys', `\n[${name} couldn’t run here: ${detail}.${who}]\n`);
      this.job = null;
      this.finish('crashed', { note: tool.state === 'unsupported' ? `this browser can’t compile ${name}` : `${name} couldn’t start` });
    });
  }

  async compiledRun(cur, job, code, stdin, lang, tool) {
    const live = () => job.live && this.current === cur;
    if (tool.state !== 'ready') this.setPhase(cur, 'loading');
    job.compiling = true;
    await tool.load();
    if (!live()) return;
    this.timer = setTimeout(() => this.halt('timeout'), TIME_LIMIT_MS); // compiling and running
    this.setPhase(cur, 'compiling');
    const test = lang === 'rust' && isTestCrate(code);
    const { src, shouldPanic } = test ? prepareTests(code) : { src: code, shouldPanic: new Map() };
    const c = await (lang === 'rust' ? tool.compile(src, { test }) : tool.compile(src));
    job.compiling = false;
    if (!live()) return;
    const compileMs = Math.round(performance.now() - cur.t0);
    if (!c.ok) {
      this.queue('err', c.diagnostics || `[the compiler stopped without a word: ${c.error || 'no output'}]\n`);
      this.job = null;
      this.finish('error', { exit: 1, note: 'didn’t compile', compileMs });
      return;
    }
    if (c.diagnostics) this.queue('sys', c.diagnostics.replace(/\n*$/, '\n\n')); // warnings
    this.setPhase(cur, 'running');
    const t0 = performance.now();
    const onOut = (s, t) => live() && this.queue(s, t);
    let res;
    if (test) {
      res = await runTests(c.wasm, shouldPanic, { onOut, track: (p) => (job.prog = p) });
    } else {
      job.prog = runProgram(c.wasm, { stdin, onOut, lang });
      res = await job.prog.done;
    }
    if (!live() || !res) return;
    this.job = null;
    const ms = Math.round(performance.now() - t0);
    if (res.exit === 0) return this.finish('ok', { exit: 0, ms, compileMs });
    if (lang === 'cpp' && res.why === 'abort' && !hasMain(code)) {
      this.queue('sys', '\n[This program has no main(): a C++ program starts in int main().]\n');
    }
    const note =
      test ? 'tests failed'
      : lang === 'cpp' ? CPP_NOTES[res.why]
      : res.why === 'panic' ? 'panicked'
      : res.why === 'stack' ? 'stack overflow'
      : res.why === 'oom' ? 'out of memory'
      : res.why === 'abort' ? 'aborted'
      : res.why === 'limit' ? 'stopped: too much output'
      : undefined;
    if (res.why === 'trap' || res.why === 'start') {
      if (res.error) this.queue('sys', `\n[${res.error}]\n`);
      return this.finish('crashed', { ms, compileMs, note: 'the program crashed' });
    }
    this.finish('error', { exit: res.exit ?? 1, ms, compileMs, note });
  }

  /** Tell everyone how far a Rust or C++ run has got. */
  setPhase(cur, phase) {
    const st = this.run.get('state');
    if (this.current === cur && st?.id === cur.id && st.phase !== phase) this.run.set('state', { ...st, phase });
  }

  endJob() {
    this.job?.stop();
    this.job = null;
  }

  /** Collect output for the current run; it goes into the shared document at most every FLUSH_MS. */
  queue(s, t) {
    const cur = this.current;
    if (!cur || cur.full || typeof t !== 'string' || !t) return;
    const left = OUTPUT_LIMIT + 2000 - cur.chars;
    if (t.length >= left) {
      t = t.slice(0, Math.max(0, left));
      cur.full = true;
    }
    cur.chars += t.length;
    s = s === 'err' || s === 'sys' ? s : 'out';
    const last = this.pending[this.pending.length - 1];
    if (last && last.s === s) last.t += t;
    else if (t) this.pending.push({ r: cur.id, s, t });
    // Flush now if the last flush was a while ago, else soon. (In a background tab timers fire at
    // most once a second, so leading-edge flushes keep output prompt there too.)
    if (performance.now() - this.lastFlush >= FLUSH_MS) this.flushOutput();
    else this.flushTimer ??= setTimeout(() => this.flushOutput(), FLUSH_MS);
  }

  flushOutput() {
    clearTimeout(this.flushTimer);
    this.flushTimer = null;
    this.lastFlush = performance.now();
    if (this.pending.length) this.output.push(this.pending);
    this.pending = [];
  }

  finish(status, extra = {}) {
    const cur = this.current;
    if (!cur) return;
    clearTimeout(this.timer);
    this.current = null;
    const ms = extra.ms ?? Math.round(performance.now() - cur.t0);
    const state = { id: cur.id, n: cur.n, lang: cur.lang, status, by: cur.by, runner: this.doc.clientID, ...extra, ms };
    for (const k of Object.keys(state)) if (state[k] === undefined) delete state[k];
    // The last output, how the run ended (it stays with the run in the console) and the new state,
    // all in one update.
    this.doc.transact(() => {
      this.flushOutput();
      this.output.push([{ r: cur.id, s: 'end', st: state }]);
      this.run.set('state', state);
    });
    if (this.py === 'busy') this.setPy('ready');
    this.check();
  }

  /** Stop the current run. Killing the worker is the only way to interrupt a program mid-statement. */
  halt(status, by) {
    const cur = this.current;
    if (!cur) return;
    const python = cur.lang === 'python';
    if (python) {
      this.worker?.terminate();
      this.worker = null;
      this.py = 'loading'; // so finish() leaves it alone; startPython() announces it
    } else {
      this.endJob();
    }
    const note = status === 'timeout' ? `stopped after ${TIME_LIMIT_MS / 1000} s, the time limit` : `stopped by ${clip(by) || 'someone'}`;
    this.queue('sys', `\n[${note}]\n`);
    this.finish(status, status === 'stopped' ? { stoppedBy: clip(by) } : {});
    if (python) this.startPython();
  }

  /**
   * Drop the current run without a word: another run took its place in the shared state. Its header
   * (and any output) already went out, so it is marked 'abandoned', which hides it in every console.
   */
  abandon() {
    const cur = this.current;
    const python = cur?.lang === 'python';
    clearTimeout(this.timer);
    clearTimeout(this.flushTimer);
    this.flushTimer = null;
    this.pending = [];
    this.current = null;
    if (cur) {
      const st = { id: cur.id, n: cur.n, lang: cur.lang, status: 'abandoned', by: cur.by, runner: this.doc.clientID };
      this.output.push([{ r: cur.id, s: 'end', st }]);
    }
    if (python) {
      this.worker?.terminate();
      this.worker = null;
      this.startPython();
    } else {
      this.endJob();
    }
  }
}

function clip(s) {
  return String(s ?? '').slice(0, 40);
}
