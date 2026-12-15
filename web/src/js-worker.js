// The JavaScript runner: runs one program in a Web Worker. The page starts a fresh worker for every
// run and throws it away afterwards (runner.js), so nothing carries over between runs, and Stop is
// simply terminate().
//
// The server sends this file with its own policy (JS_WORKER_CSP in server/server.mjs):
// default-src 'none'; script-src 'unsafe-eval'. The program may eval, but it can't fetch, import,
// open sockets or start workers, so it can't use the browser of whoever pressed Run to reach the
// network.
//
// Programs behave much like Node scripts. console.log and friends print Node-style (inspect.js);
// top-level await works; the run ends when the code has finished and no timers are left, or at
// process.exit(); an uncaught error or unhandled rejection ends it with exit code 1, showing the
// line like Node does. The Input box is stdin: readline(), prompt(), require('fs').readFileSync(0),
// require('readline') and process.stdin all read it.
//
// page -> worker:  {type: 'run', run, code, stdin}
// worker -> page:  {type: 'out', run, s: 'out' | 'err' | 'sys', t} | {type: 'done', run, exit, ms}

import { inspect, format, configure } from './inspect.js';

const OUTPUT_LIMIT = 100_000; // characters of output kept per run
const PREFIX = '(async () => {'; // the program is the body of an async function, on the same line 1
const post = self.postMessage.bind(self);
// The real timer functions, bound: called as methods of a plain object they would throw.
const T = Object.fromEntries([setTimeout, clearTimeout, setInterval, clearInterval].map((f) => [f.name, f.bind(self)]));
const EXIT = Object.freeze({ name: 'Exit', message: 'process.exit() was called' }); // thrown to unwind

// Browser storage the program has no use for. This site keeps nothing there (rooms live in
// localStorage, which workers can't reach at all), but there's no reason to hand it over either.
for (const name of ['indexedDB', 'caches', 'BroadcastChannel']) {
  for (let o = self; o; o = Object.getPrototypeOf(o)) {
    if (Object.hasOwn(o, name)) {
      try {
        delete o[name];
      } catch {}
    }
  }
}

let run = null;
let lines = [''];
let sent = 0;
let cut = false;
let over = false;
let compiling = false;
let mainDone = false;
let t0 = 0;
let stdin = '';
let pos = 0;
const live = new Set(); // pending timers: the run isn't over while there are any

// Each write is posted at once; the page batches them (see the note in py-worker.js).
function emit(s, t) {
  if (over || cut || !t) return;
  if (sent + t.length > OUTPUT_LIMIT) {
    t = t.slice(0, OUTPUT_LIMIT - sent);
    cut = true;
  }
  sent += t.length;
  if (t) post({ type: 'out', run, s, t });
  if (cut) post({ type: 'out', run, s: 'sys', t: `\n[output cut off at ${OUTPUT_LIMIT.toLocaleString('en-US')} characters]\n` });
}

function finish(exit) {
  if (over) return;
  over = true;
  post({ type: 'done', run, exit: Number(exit) | 0, ms: Math.round(performance.now() - t0) });
}

// ---------------------------------------------------------------- errors

/** Keep the program's own stack frames, with its line numbers, and drop this runner's. */
function cleanStack(stack) {
  const all = String(stack).split('\n');
  const first = all.findIndex((l) => /^ +at /.test(l));
  if (first < 0) return all.join('\n');
  const out = all.slice(0, first);
  const frames = all.slice(first);
  const at = (f) => {
    const m = /main\.js:(\d+):(\d+)/.exec(f);
    return m && +m[1] <= lines.length ? m : null;
  };
  let last = -1; // frames below the program's last one are this runner calling it
  frames.forEach((f, i) => at(f) && (last = i));
  for (let i = 0; i <= last; i++) {
    const f = frames[i];
    const m = at(f);
    if (m) {
      const col = m[1] === '1' ? Math.max(1, +m[2] - PREFIX.length) : +m[2];
      out.push(f.replace(/main\.js:\d+:\d+/, `main.js:${m[1]}:${col}`).replace(/^( +at )eval \((main\.js:\d+:\d+)\)$/, '$1$2'));
    } else if (/\((<anonymous>|native)\)$/.test(f) && !/^ +at eval \(/.test(f)) {
      out.push(f); // a built-in the program called, like Array.prototype.map
    }
  }
  return out.join('\n');
}

configure({ stack: (e) => (typeof e.stack === 'string' ? cleanStack(e.stack) : '') });

/** The offending line with a caret under the column, as Node prints it. */
function where(line, col) {
  const src = lines[line - 1];
  if (src === undefined) return '';
  return `main.js:${line}\n${src}\n${src.slice(0, Math.max(0, col - 1)).replace(/[^\t]/g, ' ')}^\n\n`;
}

function report(err) {
  if (err === EXIT) return;
  let text;
  if (err instanceof Error || (err && typeof err === 'object' && typeof err.stack === 'string')) {
    const stack = cleanStack(err.stack || String(err));
    const m = /main\.js:(\d+):(\d+)/.exec(stack);
    text = (m ? where(+m[1], +m[2]) : '') + stack;
  } else {
    text = `Uncaught ${inspect(err)}`;
  }
  emit('err', text + '\n');
}

// A syntax error stops eval() before anything runs. Only the error event knows where it was.
function reportSyntax(err, line, col) {
  let msg = `${err.name}: ${err.message}`;
  if (line === 1) col -= PREFIX.length;
  if (!line || line > lines.length) {
    // The parser ran into this runner's closing "})()": something in the program isn't closed.
    line = lines.length;
    while (line > 1 && !lines[line - 1].trim()) line--;
    col = lines[line - 1].length + 1;
    msg = 'SyntaxError: Unexpected end of input';
  }
  emit('err', where(line, Math.max(1, col)) + msg + '\n');
}

self.addEventListener('error', (e) => {
  e.preventDefault();
  if (over || e.error === EXIT) return;
  if (compiling && e.error instanceof SyntaxError) reportSyntax(e.error, e.lineno, e.colno);
  else report(e.error ?? e.message);
  finish(1);
});

self.addEventListener('unhandledrejection', (e) => {
  e.preventDefault();
  if (over || e.reason === EXIT) return;
  report(e.reason);
  finish(1);
});

// ---------------------------------------------------------------- timers

function later(fn, ms, args) {
  const id = T.setTimeout(() => {
    live.delete(id);
    if (typeof fn === 'function') fn(...args);
    else (0, eval)(String(fn));
    settle();
  }, ms);
  live.add(id);
  return id;
}

function settle() {
  if (over || !mainDone || live.size) return;
  // Two turns of the event loop, so promise callbacks and unhandled-rejection events come first.
  T.setTimeout(() => T.setTimeout(() => !over && !live.size && finish(proc.exitCode), 0), 0);
}

const timers = {
  setTimeout: (fn, ms, ...args) => later(fn, ms, args),
  clearTimeout(id) {
    if (live.delete(id)) T.clearTimeout(id);
    settle();
  },
  setInterval(fn, ms, ...args) {
    const id = T.setInterval(() => (typeof fn === 'function' ? fn(...args) : (0, eval)(String(fn))), ms);
    live.add(id);
    return id;
  },
  clearInterval(id) {
    if (live.delete(id)) T.clearInterval(id);
    settle();
  },
  setImmediate: (fn, ...args) => later(fn, 0, args),
  clearImmediate(id) {
    timers.clearTimeout(id);
  },
};

// ---------------------------------------------------------------- stdin

function readline() {
  if (pos >= stdin.length) return null;
  let end = stdin.indexOf('\n', pos);
  if (end < 0) end = stdin.length;
  const line = stdin.slice(pos, end);
  pos = end + 1;
  return line.endsWith('\r') ? line.slice(0, -1) : line;
}

function readRest() {
  const s = stdin.slice(pos);
  pos = stdin.length;
  return s;
}

function prompt(message) {
  if (message != null && message !== '') emit('out', String(message));
  return readline();
}

function emitter(events, start) {
  const on = Object.fromEntries(events.map((e) => [e, []]));
  const em = {
    on(ev, fn) {
      if (on[ev] && typeof fn === 'function') {
        on[ev].push(fn);
        start();
      }
      return em;
    },
    emit(ev, ...args) {
      for (const fn of on[ev] || []) fn(...args);
    },
    listeners: (ev) => on[ev]?.length || 0,
  };
  em.once = em.addListener = em.on;
  return em;
}

function makeStdin() {
  let started = false;
  const s = emitter(['data', 'end', 'readable', 'close'], () => {
    if (started) return;
    started = true;
    later(() => {
      if (s.listeners('data')) {
        const data = readRest();
        if (data) s.emit('data', data);
      }
      s.emit('readable');
      s.emit('end');
      s.emit('close');
    }, 0, []);
  });
  return Object.assign(s, {
    fd: 0,
    isTTY: false,
    setEncoding: () => s,
    resume: () => s,
    pause: () => s,
    read: () => readRest() || null,
    async *[Symbol.asyncIterator]() {
      const data = readRest();
      if (data) yield data;
    },
  });
}

function createInterface() {
  let started = false;
  let closed = false;
  const rl = emitter(['line', 'close'], () => {
    if (started) return;
    started = true;
    later(() => {
      let line;
      while (!closed && (line = readline()) !== null) rl.emit('line', line);
      rl.close();
    }, 0, []);
  });
  return Object.assign(rl, {
    close() {
      if (closed) return;
      closed = true;
      rl.emit('close');
    },
    question(query, cb) {
      emit('out', String(query));
      const answer = readline();
      later(cb, 0, [answer ?? '']);
    },
    setPrompt() {},
    prompt() {},
    write() {},
    pause: () => rl,
    resume: () => rl,
    [Symbol.asyncIterator]() {
      return {
        next: async () => {
          const line = closed ? null : readline();
          if (line === null) {
            rl.close();
            return { done: true, value: undefined };
          }
          return { done: false, value: line };
        },
        return: async () => {
          rl.close();
          return { done: true, value: undefined };
        },
        [Symbol.asyncIterator]() {
          return this;
        },
      };
    },
  });
}

// ---------------------------------------------------------------- console, process, require

function makeConsole() {
  let indent = '';
  const counts = new Map();
  const times = new Map();
  const print = (s, text) => emit(s, (indent ? text.replace(/^/gm, indent) : text) + '\n');
  const ms = (t) => (t < 1000 ? `${t.toFixed(3)}ms` : `${(t / 1000).toFixed(3)}s`);
  const log = (...a) => print('out', format(...a));
  const error = (...a) => print('err', format(...a));
  return {
    log,
    info: log,
    debug: log,
    dirxml: log,
    table: log,
    error,
    warn: error,
    dir: (v, o) => print('out', inspect(v, { depth: o?.depth })),
    trace: (...a) => print('err', `Trace${a.length ? `: ${format(...a)}` : ''}\n${cleanStack(new Error().stack).split('\n').slice(1).join('\n')}`),
    assert: (ok, ...a) => ok || print('err', a.length ? `Assertion failed: ${format(...a)}` : 'Assertion failed'),
    group: (...a) => {
      if (a.length) log(...a);
      indent += '  ';
    },
    groupCollapsed: (...a) => {
      if (a.length) log(...a);
      indent += '  ';
    },
    groupEnd: () => (indent = indent.slice(2)),
    count: (label = 'default') => {
      counts.set(label, (counts.get(label) || 0) + 1);
      print('out', `${label}: ${counts.get(label)}`);
    },
    countReset: (label = 'default') => counts.set(label, 0),
    time: (label = 'default') => times.set(label, performance.now()),
    timeLog: (label = 'default', ...a) =>
      times.has(label) && print('out', `${label}: ${ms(performance.now() - times.get(label))}${a.length ? ` ${format(...a)}` : ''}`),
    timeEnd: (label = 'default') => {
      if (!times.has(label)) return;
      print('out', `${label}: ${ms(performance.now() - times.get(label))}`);
      times.delete(label);
    },
  };
}

const proc = {
  argv: ['node', 'main.js'],
  env: {},
  platform: 'browser',
  exitCode: undefined,
  stdout: { write: (s) => (emit('out', String(s)), true), isTTY: false, columns: 80 },
  stderr: { write: (s) => (emit('err', String(s)), true), isTTY: false },
  stdin: makeStdin(),
  exit(code) {
    finish(code ?? proc.exitCode);
    throw EXIT;
  },
  nextTick: (fn, ...args) => queueMicrotask(() => fn(...args)),
  hrtime: Object.assign(
    (prev) => {
      const ns = BigInt(Math.round(performance.now() * 1e6));
      const t = [Number(ns / 1_000_000_000n), Number(ns % 1_000_000_000n)];
      if (!prev) return t;
      let [s, n] = [t[0] - prev[0], t[1] - prev[1]];
      if (n < 0) [s, n] = [s - 1, n + 1e9];
      return [s, n];
    },
    { bigint: () => BigInt(Math.round(performance.now() * 1e6)) },
  ),
  on: () => proc,
  once: () => proc,
};

class AssertionError extends Error {}
AssertionError.prototype.name = 'AssertionError';
AssertionError.prototype.code = 'ERR_ASSERTION';

function fail(message, fallback, caller) {
  if (message instanceof Error) throw message;
  const err = new AssertionError(message ?? fallback);
  Error.captureStackTrace?.(err, caller);
  throw err;
}

function deepEq(a, b, strict, seen = new Map()) {
  if (strict ? Object.is(a, b) : a == b || (a !== a && b !== b)) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (strict && Object.getPrototypeOf(a) !== Object.getPrototypeOf(b)) return false;
  if (seen.get(a) === b) return true;
  seen.set(a, b);
  if (a instanceof Date || b instanceof Date) return a instanceof Date && b instanceof Date && a.getTime() === b.getTime();
  if (a instanceof RegExp || b instanceof RegExp) return String(a) === String(b);
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (a instanceof Map || b instanceof Map) {
    if (!(a instanceof Map && b instanceof Map) || a.size !== b.size) return false;
    for (const [k, v] of a) if (!b.has(k) || !deepEq(v, b.get(k), strict, seen)) return false;
    return true;
  }
  if (a instanceof Set || b instanceof Set) {
    if (!(a instanceof Set && b instanceof Set) || a.size !== b.size) return false;
    outer: for (const v of a) {
      if (b.has(v)) continue;
      if (v && typeof v === 'object') for (const w of b) if (deepEq(v, w, strict, seen)) continue outer;
      return false;
    }
    return true;
  }
  const ka = Object.keys(a);
  if (ka.length !== Object.keys(b).length) return false;
  return ka.every((k) => Object.hasOwn(b, k) && deepEq(a[k], b[k], strict, seen));
}

function makeAssert() {
  const diff = (title, a, b) => `${title}\n+ actual - expected\n\n+ ${inspect(a)}\n- ${inspect(b)}\n`;
  const assert = (value, message) => value || fail(message, `The expression evaluated to a falsy value:\n\n  assert(${inspect(value)})\n`, assert);
  return Object.assign(assert, {
    ok: (value, message) => value || fail(message, `The expression evaluated to a falsy value:\n\n  assert.ok(${inspect(value)})\n`, assert.ok),
    equal: (a, b, message) => a == b || (a !== a && b !== b) || fail(message, `${inspect(a)} == ${inspect(b)}`, assert.equal),
    notEqual: (a, b, message) => a != b || fail(message, `${inspect(a)} != ${inspect(b)}`, assert.notEqual),
    strictEqual: (a, b, message) =>
      Object.is(a, b) || fail(message, `Expected values to be strictly equal:\n\n${inspect(a)} !== ${inspect(b)}\n`, assert.strictEqual),
    notStrictEqual: (a, b, message) =>
      !Object.is(a, b) || fail(message, `Expected "actual" to be strictly unequal to: ${inspect(b)}`, assert.notStrictEqual),
    deepEqual: (a, b, message) => deepEq(a, b, false) || fail(message, diff('Expected values to be loosely deep-equal:', a, b), assert.deepEqual),
    deepStrictEqual: (a, b, message) =>
      deepEq(a, b, true) || fail(message, diff('Expected values to be strictly deep-equal:', a, b), assert.deepStrictEqual),
    notDeepStrictEqual: (a, b, message) =>
      !deepEq(a, b, true) || fail(message, `Expected "actual" not to be strictly deep-equal to: ${inspect(b)}`, assert.notDeepStrictEqual),
    throws(fn, expected, message) {
      if (typeof expected === 'string') [message, expected] = [expected, undefined];
      try {
        fn();
      } catch (e) {
        if (expected === undefined) return;
        if (expected instanceof RegExp && expected.test(String(e?.message ?? e))) return;
        if (typeof expected === 'function' && expected.prototype !== undefined && e instanceof expected) return;
        if (typeof expected === 'function' && !(expected.prototype instanceof Error) && expected !== Error && expected(e) === true) return;
        fail(message, `The error thrown doesn't match: ${inspect(e)}`, assert.throws);
      }
      fail(message, 'Missing expected exception.', assert.throws);
    },
    async rejects(promise, expected, message) {
      try {
        await (typeof promise === 'function' ? promise() : promise);
      } catch {
        return;
      }
      fail(typeof expected === 'string' ? expected : message, 'Missing expected rejection.', assert.rejects);
    },
    fail: (message) => fail(message, 'Failed', assert.fail),
    AssertionError,
  });
}

const assert = makeAssert();
assert.strict = assert;
const MODULES = {
  fs: {
    readFileSync(file, options) {
      if (file === 0 || file === '/dev/stdin') return readRest();
      const err = new Error(`ENOENT: no such file or directory, open '${file}' (the only file here is stdin: readFileSync(0))`);
      err.code = 'ENOENT';
      throw err;
    },
  },
  readline: { createInterface },
  'readline/promises': {
    createInterface(...a) {
      const rl = createInterface(...a);
      rl.question = (query) => {
        emit('out', String(query));
        return Promise.resolve(readline() ?? '');
      };
      return rl;
    },
  },
  util: { inspect, format },
  assert,
  'assert/strict': assert,
  process: proc,
};

function require(name) {
  const id = String(name).replace(/^node:/, '');
  if (Object.hasOwn(MODULES, id)) return MODULES[id];
  const err = new Error(`Cannot find module '${name}'. This runner has fs (stdin only), readline, util, assert and process; nothing from npm.`);
  err.code = 'MODULE_NOT_FOUND';
  throw err;
}

// ---------------------------------------------------------------- run

self.onmessage = (e) => {
  const m = e.data;
  if (!m || m.type !== 'run' || typeof m.code !== 'string' || run !== null) return;
  self.onmessage = null;
  run = m.run;
  stdin = typeof m.stdin === 'string' ? m.stdin : '';
  const code = m.code.replace(/^#!/, '//'); // a shebang line would be a syntax error in a function
  lines = code.split('\n');

  const module = { exports: {} };
  Object.assign(self, timers, { console: makeConsole(), process: proc, require, module, exports: module.exports, global: self, readline, prompt });

  t0 = performance.now();
  compiling = true;
  // No try/catch: a syntax error has to reach the error event, the only place that says where it is.
  const main = (0, eval)(`${PREFIX}${code}\n})()\n//# sourceURL=main.js`);
  compiling = false;
  Promise.resolve(main).then(
    () => {
      mainDone = true;
      settle();
    },
    (err) => {
      if (err === EXIT || over) return;
      report(err);
      finish(1);
    },
  );
};
