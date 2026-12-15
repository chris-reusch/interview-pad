// Unit tests for the language support that doesn't need a browser: the JavaScript runner's console
// formatting (checked against Node's own util.inspect), the Rust helpers (against what the in-browser
// rustc and libtest printed, recorded in headless Chrome), the fixes to the shim that answers rustc's file
// calls, the C++ helpers and settings (against what the in-browser clang and its programs printed), and the
// starter-code seeding.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import util from 'node:util';
import { Worker } from 'node:worker_threads';
import * as esbuild from 'esbuild';
import * as Y from 'yjs';
import { shimFixes } from '../scripts/shim-fixes.mjs';
import { inspect, format } from '../web/src/inspect.js';
import {
  untar, isTestCrate, rustcArgs, cleanDiagnostics, prepareTests, parseTestList, testVerdict, testSummary, trapOutcome,
} from '../web/src/rust-util.js';
import { LANGS, langOf, seed } from '../web/src/langs.js';
import { cppTrapOutcome, cleanCppDiagnostics, hasMain, CPP_NOTES } from '../web/src/cpp-util.js';
import {
  STD_HEADERS, STDCXX_H, CPP_FLAGS, CPP_LINK_FLAGS, CPP_PCH_FILE, CPP_PCH_ID, CPP_PCH_PATH, compileArgs, pchArgs, includeTree,
} from '../web/src/cpp-config.js';
import { CLANG_PATH } from '../web/src/versions.js';

test('console.log formatting matches Node', () => {
  class Point {
    constructor() {
      this.x = 1;
      this.y = 2;
    }
  }
  class B extends Array {}
  const circular = { name: 'c' };
  circular.self = circular;
  const values = [
    1, -0, 1.5, NaN, -Infinity, 10n, true, null, undefined, Symbol('s'),
    'str', "it's", 'say "hi" it\'s', 'a\nb\tc\x01\x7f', '',
    [], [1, 2, 3], [1, 'a', null, undefined, [2, [3, [4, [5]]]]], [1, , 3], new Array(5),
    Array.from({ length: 30 }, (_, i) => i),
    Array.from({ length: 150 }, (_, i) => i),
    Array.from({ length: 26 }, (_, i) => String.fromCharCode(97 + i)),
    Array.from({ length: 8 }, (_, i) => i * 1000),
    Array.from({ length: 7 }, (_, i) => -i * 1.5),
    Array.from({ length: 10 }, (_, i) => ({ id: i, name: `user${i}` })),
    ['apple', 'banana', 'cherry', 'date', 'elderberry', 'fig', 'grape', 'honeydew'],
    [[1, 2], [3, 4]], [{ a: 1, b: 2 }, { a: 3, b: 4 }], [true, false, null, 'x', 1, 2, 3, 4],
    {}, { a: 1, b: 'x' }, { 'a-b': 1, 1: 2, $x: 3, [Symbol('k')]: 4 }, { a: { b: { c: { d: 1 } } } },
    { longkey1: 'aaaaaaaaaaaaaaaa', longkey2: 'bbbbbbbbbbbbbbbbbbbb', longkey3: 'cccccccccccccccccc', k4: 1 },
    { nested: { list: Array.from({ length: 20 }, (_, i) => i), more: { x: 'y' } } },
    { get g() { return 1; }, set s(v) {}, get gs() { return 1; }, set gs(v) {} },
    { fn() {}, arrow: () => 1 },
    new Map([['a', 1], ['b', { c: 2 }]]), new Map(), new Set([1, 'two', [3]]), new Set(),
    new Map([[{ k: 1 }, [1, 2]], [null, undefined]]),
    new Date(0), new Date(NaN), /ab+c/gi,
    function foo() {}, () => {}, async function bar() {}, function* gen() {}, class A {}, B,
    Object.create(null), Object.assign(Object.create(null), { x: 1 }), new Point(),
    new Uint8Array([1, 2, 3]), new Float64Array(0), new BigInt64Array([1n, -2n]),
    new Number(3), new String('s'), new Boolean(false),
    'x'.repeat(10_010), Math, JSON,
    circular,
  ];
  // Older versions of Node write a symbol key as [Symbol(k)]; newer ones, and this site, as Symbol(k).
  const node = (v) => util.inspect(v).replaceAll('[Symbol(k)]: ', 'Symbol(k): ');
  for (const v of values) assert.equal(inspect(v), node(v), node(v));
  assert.equal(inspect({ a: { b: { c: { d: { e: 1 } } } } }, { depth: 4 }), util.inspect({ a: { b: { c: { d: { e: 1 } } } } }, { depth: 4 }));
  assert.equal(inspect({ a: { b: { c: { d: 1 } } } }, { depth: null }), util.inspect({ a: { b: { c: { d: 1 } } } }, { depth: null }));

  const err = inspect(new TypeError('boom'));
  assert.match(err, /^TypeError: boom\n {4}at /);
});

test('util.format matches Node', () => {
  const cases = [
    ['%s is %d years', 'Bob', 42],
    ['%i', 42.9],
    ['%f', '3.5'],
    ['%j', { a: 1 }],
    ['%O', { a: { b: { c: { d: {} } } } }],
    ['100%%', 1],
    ['%s', { a: 1 }],
    ['%s', [1, [2, [3]]]],
    ['%c styled', 'color: red'],
    ['a', 'b', 1, { c: 2 }],
    [1, 2, 3],
    ['%s'],
    ['%d', '42abc'],
    ['%d', {}],
    ['%s', -0],
    ['%s', 5n],
    ['%d', 5n],
    ['%x', 1],
    ['%s %s', 'only one'],
    ['no format', { x: [1, 2] }, 'tail'],
    [],
  ];
  for (const args of cases) assert.equal(format(...args), util.format(...args), JSON.stringify(args.map(String)));
});

// What the in-browser rustc and libtest printed for the program below, recorded in headless Chrome:
// each test run as `<name> --exact --nocapture --test-threads=1`, exit and why from rust-run.js.
const TEST_SRC = `pub fn add(a: i32, b: i32) -> i32 {
    a + b
}

#[test]
fn top_level() {
    assert_eq!(add(1, 1), 2);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn adds() {
        println!("adding");
        assert_eq!(add(2, 2), 4);
    }

    #[test]
    fn fails() {
        println!("before the assert");
        assert_eq!(add(2, 2), 5, "math is broken");
    }

    #[test]
    #[should_panic]
    fn panics() {
        panic!("boom");
    }

    #[test]
    #[should_panic(expected = "overflow")]
    fn panics_with_wrong_message() {
        panic!("something else");
    }

    #[test]
    #[should_panic(expected = "boom")]
    fn panics_with_right_message() {
        panic!("big boom here");
    }

    #[test]
    #[should_panic]
    fn does_not_panic() {}

    #[test]
    #[ignore]
    fn ignored() {}

    #[test]
    fn returns_err() -> Result<(), String> {
        Err("nope".to_string())
    }
}
`;
const TEST_LIST = "tests::adds: test\ntests::does_not_panic: test\ntests::fails: test\ntests::ignored: test\ntests::panics: test\ntests::panics_with_right_message: test\ntests::panics_with_wrong_message: test\ntests::returns_err: test\ntop_level: test\n";
const TEST_RUNS = {
  "tests::adds": {
    "exit": 0,
    "out": "\nrunning 1 test\ntest tests::adds ... adding\nok\n\ntest result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 8 filtered out; finished in 0.00s\n\n",
    "err": ""
  },
  "tests::does_not_panic": {
    "exit": 0,
    "out": "\nrunning 1 test\ntest tests::does_not_panic ... ok\n\ntest result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 8 filtered out; finished in 0.00s\n\n",
    "err": ""
  },
  "tests::fails": {
    "exit": 101,
    "why": "panic",
    "out": "\nrunning 1 test\ntest tests::fails ... before the assert\n",
    "err": "thread 'main' panicked at main.rs:23:9:\nassertion `left == right` failed: math is broken\n  left: 4\n right: 5\nnote: run with `RUST_BACKTRACE=1` environment variable to display a backtrace\n"
  },
  "tests::ignored": {
    "exit": 0,
    "out": "\nrunning 1 test\ntest tests::ignored ... ignored\n\ntest result: ok. 0 passed; 0 failed; 1 ignored; 0 measured; 8 filtered out; finished in 0.00s\n\n",
    "err": ""
  },
  "tests::panics": {
    "exit": 101,
    "why": "panic",
    "out": "\nrunning 1 test\ntest tests::panics ... ",
    "err": "thread 'main' panicked at main.rs:29:9:\nboom\nnote: run with `RUST_BACKTRACE=1` environment variable to display a backtrace\n"
  },
  "tests::panics_with_right_message": {
    "exit": 101,
    "why": "panic",
    "out": "\nrunning 1 test\ntest tests::panics_with_right_message ... ",
    "err": "thread 'main' panicked at main.rs:41:9:\nbig boom here\nnote: run with `RUST_BACKTRACE=1` environment variable to display a backtrace\n"
  },
  "tests::panics_with_wrong_message": {
    "exit": 101,
    "why": "panic",
    "out": "\nrunning 1 test\ntest tests::panics_with_wrong_message ... ",
    "err": "thread 'main' panicked at main.rs:35:9:\nsomething else\nnote: run with `RUST_BACKTRACE=1` environment variable to display a backtrace\n"
  },
  "tests::returns_err": {
    "exit": 101,
    "out": "\nrunning 1 test\ntest tests::returns_err ... FAILED\n\nfailures:\n\nfailures:\n    tests::returns_err\n\ntest result: FAILED. 0 passed; 1 failed; 0 ignored; 0 measured; 8 filtered out; finished in 0.00s\n\n",
    "err": "Error: \"nope\"\n"
  },
  "top_level": {
    "exit": 0,
    "out": "\nrunning 1 test\ntest top_level ... ok\n\ntest result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 8 filtered out; finished in 0.00s\n\n",
    "err": ""
  }
};

/** A tar archive: [name, body, type] entries, ustar headers (checksums left out; untar ignores them). */
function tar(entries) {
  const enc = new TextEncoder();
  const blocks = [];
  const header = (name, size, type, prefix = '') => {
    const h = new Uint8Array(512);
    h.set(enc.encode(name).subarray(0, 100), 0);
    h.set(enc.encode(size.toString(8).padStart(11, '0')), 124);
    h[156] = type.charCodeAt(0);
    h.set(enc.encode('ustar\0'), 257);
    h.set(enc.encode(prefix), 345);
    return h;
  };
  const data = (bytes) => {
    const b = new Uint8Array(Math.ceil(bytes.length / 512) * 512);
    b.set(bytes);
    return b;
  };
  for (const [name, text, type = '0', prefix] of entries) {
    const body = enc.encode(text);
    if (type === 'L') {
      blocks.push(header('././@LongLink', body.length + 1, 'L'), data(enc.encode(text + '\0')));
      continue;
    }
    blocks.push(header(name, body.length, type, prefix), data(body));
  }
  blocks.push(new Uint8Array(1024));
  const out = new Uint8Array(blocks.reduce((n, b) => n + b.length, 0));
  let off = 0;
  for (const b of blocks) out.set(b, off), (off += b.length);
  return out.buffer;
}

test('Rust: reading the standard library out of its tar', () => {
  const long = 'lib/rustlib/wasm32-wasip1/lib/' + 'x'.repeat(120) + '.rlib';
  const files = untar(tar([
    ['./lib/', '', '5'],
    ['./lib/libcore.rlib', 'core'],
    ['libstd.rlib', 'std '.repeat(200), '0', 'lib/rustlib'], // a ustar prefix
    [null, long, 'L'], // a GNU long name for the next entry
    ['cut-off-name', 'long'],
    ['empty.txt', ''],
  ]));
  const dec = new TextDecoder();
  assert.deepEqual([...files.keys()], ['lib/libcore.rlib', 'lib/rustlib/libstd.rlib', long, 'empty.txt']);
  assert.equal(dec.decode(files.get('lib/libcore.rlib')), 'core');
  assert.equal(dec.decode(files.get('lib/rustlib/libstd.rlib')), 'std '.repeat(200));
  assert.equal(dec.decode(files.get(long)), 'long');
  assert.equal(files.get('empty.txt').byteLength, 0);
  assert.equal(untar(new ArrayBuffer(1024)).size, 0);
});

test('Rust: what gets compiled, and how', () => {
  assert.equal(isTestCrate('fn main() {}\n'), false);
  assert.equal(isTestCrate('#[test]\nfn t() {}\n'), true);
  assert.equal(isTestCrate('# [ test ]\nfn t() {}\n'), true);
  assert.equal(isTestCrate('fn main() {}\n#[test]\nfn t() {}\n'), false); // main() wins, as with cargo run
  assert.equal(isTestCrate('#[cfg(test)]\nmod tests {}\nfn helper() {}\n'), false);

  const args = rustcArgs();
  assert.equal(args[0], 'main.rs');
  const flag = (name) => args[args.indexOf(name) + 1];
  assert.equal(flag('--edition'), '2021');
  assert.equal(flag('--target'), 'wasm32-wasip1');
  assert.equal(flag('--sysroot'), '/sysroot');
  assert.equal(flag('-o'), 'main.wasm');
  for (const c of ['opt-level=2', 'debug-assertions=on', 'overflow-checks=on', 'link-arg=-zstack-size=8388608', 'link-arg=--max-memory=1073741824']) {
    assert.ok(args.includes(c), c);
  }
  assert.ok(!args.includes('--test'));
  assert.deepEqual(rustcArgs({ test: true }), [...args, '--test']);
});

test('Rust: what rustc printed, tidied', () => {
  // What the compiler wrote for the program `fn main() { let x = 5; println!("hi"); }`, then one with
  // an undefined name (recorded, already tidied, so tidying them again must change nothing).
  const warn = "warning: unused variable: `x`\n --> main.rs:2:9\n  |\n2 |     let x = 5;\n  |         ^ help: if this is intentional, prefix it with an underscore: `_x`\n  |\n  = note: `#[warn(unused_variables)]` on by default\n\n";
  const err = "error[E0425]: cannot find value `y` in this scope\n --> main.rs:2:20\n  |\n2 |     println!(\"{}\", y);\n  |                    ^ not found in this scope\n\nerror: aborting due to 1 previous error\n\nFor more information about this error, try `rustc --explain E0425`.\n";
  assert.equal(cleanDiagnostics(warn), warn);
  assert.equal(cleanDiagnostics(err), err);
  assert.match(err, /^error\[E0425\]: cannot find value `y` in this scope\n --> main\.rs:2:20\n/);
  // The raw text: the linker's command line first, absolute paths.
  const raw = 'Linking using LC_ALL="C" "rust-lld" "-flavor" "wasm" "main.o"\n\nwarning: unused variable: `x`\n --> /main.rs:2:9\n  |\n\n\n\nnote: at (/main.rs) and `/main.rs`\nsee /sysroot/main.rs\n';
  assert.equal(cleanDiagnostics(raw), 'warning: unused variable: `x`\n --> main.rs:2:9\n  |\n\nnote: at (main.rs) and `main.rs`\nsee /sysroot/main.rs\n');
  assert.equal(cleanDiagnostics(''), '');
  assert.equal(cleanDiagnostics(undefined), '');
});

test('Rust: #[should_panic] is taken out, keeping every line and column where it was', () => {
  const { src, shouldPanic } = prepareTests(TEST_SRC);
  assert.equal(src.length, TEST_SRC.length);
  assert.deepEqual(src.split('\n').map((l) => l.length), TEST_SRC.split('\n').map((l) => l.length));
  assert.doesNotMatch(src, /should_panic/);
  assert.deepEqual([...shouldPanic], [
    ['panics', null],
    ['panics_with_wrong_message', 'overflow'],
    ['panics_with_right_message', 'boom'],
    ['does_not_panic', null],
  ]);
  // Every other character is untouched.
  for (let i = 0; i < src.length; i++) if (src[i] !== TEST_SRC[i]) assert.match(TEST_SRC[i], /\S/);

  const odd = prepareTests('#[should_panic(expected = "a \\"quoted\\" ) word")]\n#[test]\npub(crate) fn q() {}\n#[ should_panic ]\nfn\nr() {}\n');
  assert.deepEqual([...odd.shouldPanic], [['q', 'a "quoted" ) word'], ['r', null]]);
  assert.equal(prepareTests('fn main() {}\n').shouldPanic.size, 0);
});

test('Rust: each test’s verdict, from its own run', () => {
  const { shouldPanic } = prepareTests(TEST_SRC);
  const names = parseTestList(TEST_LIST);
  assert.deepEqual(names, [
    'tests::adds', 'tests::does_not_panic', 'tests::fails', 'tests::ignored', 'tests::panics',
    'tests::panics_with_right_message', 'tests::panics_with_wrong_message', 'tests::returns_err', 'top_level',
  ]);
  assert.deepEqual(parseTestList('\n0 tests, 0 benchmarks\n'), []);
  const v = Object.fromEntries(names.map((n) => [n, testVerdict(TEST_RUNS[n], n, shouldPanic)]));
  assert.deepEqual(v['tests::adds'], { status: 'ok' });
  assert.deepEqual(v['top_level'], { status: 'ok' });
  assert.deepEqual(v['tests::ignored'], { status: 'ignored' });
  assert.deepEqual(v['tests::panics'], { status: 'ok' });
  assert.deepEqual(v['tests::panics_with_right_message'], { status: 'ok' });
  assert.deepEqual(v['tests::does_not_panic'], { status: 'FAILED', body: 'note: test did not panic as expected\n' });
  assert.deepEqual(v['tests::fails'], {
    status: 'FAILED',
    body: "before the assert\nthread 'tests::fails' panicked at main.rs:23:9:\nassertion `left == right` failed: math is broken\n  left: 4\n right: 5\nnote: run with `RUST_BACKTRACE=1` environment variable to display a backtrace\n",
  });
  assert.deepEqual(v['tests::panics_with_wrong_message'], {
    status: 'FAILED',
    body: "thread 'tests::panics_with_wrong_message' panicked at main.rs:35:9:\nsomething else\nnote: run with `RUST_BACKTRACE=1` environment variable to display a backtrace\nnote: panic did not contain expected string\n expected substring: \"overflow\"\n",
  });
  // A test that returns Err: libtest's own failure report is dropped, the error kept.
  assert.deepEqual(v['tests::returns_err'], { status: 'FAILED', body: 'Error: "nope"\n' });

  // Output without a newline before the verdict, and a test that blew its stack.
  assert.deepEqual(
    testVerdict({ exit: 0, out: '\nrunning 1 test\ntest t ... partialok\n\ntest result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s\n\n', err: '' }, 't', new Map()),
    { status: 'ok' },
  );
  assert.deepEqual(
    testVerdict({ exit: 0, out: '\nrunning 1 test\ntest t ... partialok\n\ntest result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s\n\n', err: '' }, 't', new Map([['t', null]])),
    { status: 'FAILED', body: 'partialnote: test did not panic as expected\n' },
  );
  const deep = testVerdict({ exit: 134, why: 'stack', out: '\nrunning 1 test\ntest m::deep ... ', err: "\nthread 'main' has overflowed its stack\nfatal runtime error: stack overflow\n" }, 'm::deep', new Map([['deep', null]]));
  assert.deepEqual(deep, { status: 'FAILED', body: "\nthread 'm::deep' has overflowed its stack\nfatal runtime error: stack overflow\n" });
});

test('Rust: the summary reads like cargo test’s', () => {
  const { shouldPanic } = prepareTests(TEST_SRC);
  const names = parseTestList(TEST_LIST);
  const results = names.map((n) => ({ name: n, ...testVerdict(TEST_RUNS[n], n, shouldPanic) }));
  const sum = testSummary(results, 1234);
  assert.match(sum, /^\nfailures:\n\n---- tests::does_not_panic stdout ----\nnote: test did not panic as expected\n\n---- tests::fails stdout ----\nbefore the assert\n/);
  assert.match(sum, /\nfailures:\n {4}tests::does_not_panic\n {4}tests::fails\n {4}tests::panics_with_wrong_message\n {4}tests::returns_err\n\n/);
  assert.match(sum, /\ntest result: FAILED\. 4 passed; 4 failed; 1 ignored; 0 measured; 0 filtered out; finished in 1\.23s\n$/);
  assert.equal(
    testSummary([{ name: 'a', status: 'ok' }, { name: 'b', status: 'ok' }], 20),
    '\ntest result: ok. 2 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.02s\n',
  );
  // A body without a final newline still leaves a blank line before the next section.
  assert.match(testSummary([{ name: 'x', status: 'FAILED', body: 'no newline' }], 0), /---- x stdout ----\nno newline\n\nfailures:\n {4}x\n/);
});

test('Rust: what a trap means', () => {
  const stack = "\nthread 'main' has overflowed its stack\nfatal runtime error: stack overflow\n";
  // Deep recursion: the browser's own stack ran out.
  const deep = trapOutcome(new RangeError('Maximum call stack size exceeded'), '');
  assert.equal(deep.exit, 134);
  assert.equal(deep.why, 'stack');
  assert.equal(deep.err, stack);
  assert.match(deep.sys, /few thousand calls/);
  // The program's own 8 MiB stack overflowed (a big array on it): an access below address 0.
  assert.deepEqual(trapOutcome(new Error('memory access out of bounds'), ''), { exit: 134, why: 'stack', err: stack });
  // A panic: its message is already out; exit 101 as natively.
  const panicked = "thread 'main' panicked at main.rs:4:21:\nindex out of bounds: the len is 0 but the index is 3\nnote: run with `RUST_BACKTRACE=1` environment variable to display a backtrace\n";
  assert.deepEqual(trapOutcome(new Error('unreachable'), panicked), { exit: 101, why: 'panic' });
  assert.deepEqual(trapOutcome(new Error('unreachable executed'), panicked), { exit: 101, why: 'panic' });
  const threads = trapOutcome(new Error('unreachable'), "thread 'main' panicked at /x/std/src/thread/mod.rs:678:29:\nfailed to spawn thread: Error { kind: Unsupported, message: \"operation not supported on this platform\" }\n");
  assert.equal(threads.why, 'panic');
  assert.match(threads.sys, /can’t start threads/);
  // Out of memory (the 1 GiB cap), and other aborts.
  assert.deepEqual(trapOutcome(new Error('unreachable'), 'memory allocation of 67108864 bytes failed\n'), { exit: 134, why: 'oom' });
  assert.deepEqual(trapOutcome(new Error('unreachable'), 'fatal runtime error: something\n'), { exit: 134, why: 'abort' });
  // Anything else is reported as it is.
  assert.deepEqual(trapOutcome(new Error('unreachable'), ''), { exit: 134, why: 'trap', sys: '\n[the program crashed: unreachable]\n' });
  assert.deepEqual(trapOutcome(new Error('divide by zero'), ''), { exit: 134, why: 'trap', sys: '\n[the program crashed: divide by zero]\n' });
  assert.equal(trapOutcome(new RangeError('Invalid array length'), '').why, 'trap');
  assert.equal(trapOutcome('x'.repeat(1000), '').sys.length, '\n[the program crashed: ]\n'.length + 300);
});

test('Rust: its file calls get through when a wake-up comes late (scripts/shim-fixes.mjs)', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'shim-'));
  t.after(() => fs.rm(dir, { recursive: true }));
  const outfile = path.join(dir, 'shim.mjs');
  await esbuild.build({
    stdin: { contents: "export * from '@oligami/browser_wasi_shim-threads'; export * from '@bjorn3/browser_wasi_shim';", resolveDir: path.dirname(import.meta.dirname) },
    outfile,
    bundle: true,
    format: 'esm',
    platform: 'node',
    logLevel: 'error',
    plugins: [shimFixes],
  });
  const url = pathToFileURL(outfile).href;
  const { WASIFarm, ConsoleStdout, OpenFile, File } = await import(url);

  // The farm (rust-fs.js in the page) answers here; one of rustc's threads asks from a worker.
  const printed = [];
  const stdout = new ConsoleStdout((bytes) => printed.push(new TextDecoder().decode(bytes)));
  const farm = new WASIFarm(new OpenFile(new File(new ArrayBuffer(0))), stdout, stdout, []);
  t.after(() => farm.destroy?.());
  const STDOUT = 1;
  const flags = new Int32Array(farm.get_ref().lock_fds, STDOUT * 12); // [locked, no request, no answer yet]
  const tick = () => new Promise((resolve) => setTimeout(resolve, 20));

  await tick();
  assert.equal(Atomics.notify(flags, 1), 1, 'the farm waits for a request');
  await tick();
  assert.equal(Atomics.notify(flags, 1), 1, 'woken without one, it waits again');
  await tick();

  const go = new Int32Array(new SharedArrayBuffer(4));
  const asking = new Worker(
    `const { parentPort, workerData: { url, ref, go } } = require('node:worker_threads');
    import(url).then(({ WASIFarmAnimal }) => {
      const { wasi_farm_refs: [farm] } = new WASIFarmAnimal([ref], [], []);
      parentPort.postMessage('ready');
      Atomics.wait(go, 0, 0);
      parentPort.postMessage(farm.fd_write(${STDOUT}, new TextEncoder().encode('hello')));
    });`,
    { eval: true, workerData: { url, ref: farm.get_ref(), go } },
  );
  t.after(() => asking.terminate());
  await once(asking, 'message');
  const answer = once(asking, 'message');
  Atomics.store(go, 0, 1);
  Atomics.notify(go, 0);
  // The farm is on this thread, so it can't answer while this loop runs: it wakes the worker too early.
  const deadline = Date.now() + 5000;
  while (Atomics.notify(flags, 2) === 0) assert.ok(Date.now() < deadline, 'the worker waits for its answer');
  const [[written, errno]] = await answer;
  assert.deepEqual({ written, errno, printed }, { written: 5, errno: 0, printed: ['hello'] });
});

test('C++: what a trap means', () => {
  // Deep recursion: the browser's own stack ran out (a segfault natively: 128 + 11).
  const deep = cppTrapOutcome(new RangeError('Maximum call stack size exceeded'), '');
  assert.equal(deep.exit, 139);
  assert.equal(deep.why, 'stack');
  assert.match(deep.sys, /^\n\[Stack overflow: .*tens of thousands of calls/);
  // A bad pointer, or the program's own 8 MiB stack run out: an out-of-bounds access.
  const segv = cppTrapOutcome(new Error('memory access out of bounds'), '');
  assert.deepEqual([segv.exit, segv.why], [139, 'segv']);
  assert.match(segv.sys, /Segmentation fault/);
  // Integer division by zero (SIGFPE natively: 128 + 8), in V8's and Firefox's words, and INT_MIN / -1.
  for (const m of ['divide by zero', 'integer divide by zero']) assert.deepEqual([cppTrapOutcome(new Error(m), '').exit, cppTrapOutcome(new Error(m), '').why], [136, 'fpe']);
  assert.match(cppTrapOutcome(new Error('integer overflow'), '').sys, /INT_MIN \/ -1/);
  // abort(): what the program printed just before says why (SIGABRT: 128 + 6).
  const stopped = (stderr) => cppTrapOutcome(new Error('unreachable'), stderr);
  assert.equal(stopped('libc++abi: bad_alloc was thrown in -fno-exceptions mode\n').why, 'oom');
  assert.match(stopped('libc++abi: bad_alloc was thrown in -fno-exceptions mode\n').sys, /1 GiB/);
  assert.deepEqual(stopped('Assertion failed: x == 3 (main.cpp: main: 2)\n'), { exit: 134, why: 'assert' });
  assert.deepEqual(stopped('/usr/include/c++/v1/__vector/vector.h:412: libc++ Hardening assertion __n < size() failed: vector[] index out of bounds\n'), { exit: 134, why: 'check' });
  const thrown = stopped('out_of_range was thrown in -fno-exceptions mode with message "vector"\n');
  assert.deepEqual([thrown.exit, thrown.why], [134, 'exception']);
  assert.match(thrown.sys, /no exception support/);
  assert.deepEqual(stopped(''), { exit: 134, why: 'abort' });
  assert.deepEqual(cppTrapOutcome(new Error('unreachable executed'), ''), { exit: 134, why: 'abort' }); // Firefox
  // Anything else is reported as it is; every reason has a note for the run's status line.
  assert.deepEqual(cppTrapOutcome(new Error('null function or function signature mismatch'), ''), { exit: 134, why: 'trap', sys: '\n[the program crashed: null function or function signature mismatch]\n' });
  for (const why of ['stack', 'segv', 'fpe', 'oom', 'assert', 'check', 'exception', 'abort', 'limit']) assert.ok(CPP_NOTES[why], why);
});

test('C++: what clang printed, tidied', () => {
  // The linker names the temporary object file; it's main.o here.
  assert.equal(cleanCppDiagnostics('\nwasm-ld: error: /tmp/main-62bf3f.o: undefined symbol: helper(int)\n'), 'wasm-ld: error: main.o: undefined symbol: helper(int)\n');
  // Using exceptions gets one note on why they're off, after clang's own errors.
  const out = cleanCppDiagnostics(
    "main.cpp:2:27: error: cannot use 'throw' with exceptions disabled\n    2 | int f() { throw 1; }\n      |           ^\n" +
      "main.cpp:3:14: error: cannot use 'try' with exceptions disabled\n2 errors generated.\n",
  );
  assert.match(out, /^main\.cpp:2:27: error: cannot use 'throw'[\s\S]*2 errors generated\.\nnote: exceptions are off here: /);
  assert.equal(out.match(/note: exceptions are off/g).length, 1);
  // Anything else stays as it is.
  const plain = "main.cpp:1:23: error: expected ';' at end of declaration\n    1 | int main() { int x = 1\n      |                       ^\n      |                       ;\n1 error generated.\n";
  assert.equal(cleanCppDiagnostics(plain), plain);
  assert.equal(cleanCppDiagnostics(''), '');
});

test('C++: whether a program has a main()', () => {
  assert.equal(hasMain('int main() {}'), true);
  assert.equal(hasMain('int main (int argc, char** argv) { return 0; }'), true);
  assert.equal(hasMain('int solve() { return 1; }'), false);
  assert.equal(hasMain('// int main() {}\nint solve();\n/* main( */'), false);
  assert.equal(hasMain('int domain(int x);'), false);
});

test('C++: the compiler settings, and the precompiled header made with the very same ones', () => {
  // The header has every standard header but the two WebAssembly lacks, plus GCC's __gcd and __lg.
  for (const h of STD_HEADERS) assert.ok(STDCXX_H.includes(`#include <${h}>\n`), h);
  assert.ok(!STDCXX_H.includes('#include <csetjmp>') && !STDCXX_H.includes('#include <csignal>'));
  assert.ok(STDCXX_H.includes('#pragma once') && /__gcd\(_Tp __m, _Tp __n\)/.test(STDCXX_H) && /int __lg\(/.test(STDCXX_H));
  assert.equal(new Set(STD_HEADERS).size, STD_HEADERS.length);
  // Compiling and precompiling share every flag (clang turns a header away otherwise).
  const compile = compileArgs();
  const pch = pchArgs();
  assert.deepEqual(compile.slice(0, 1 + CPP_FLAGS.length), ['clang++', ...CPP_FLAGS]);
  assert.deepEqual(pch.slice(0, 1 + CPP_FLAGS.length), ['clang++', ...CPP_FLAGS]);
  assert.deepEqual(compile.slice(-CPP_LINK_FLAGS.length - 2), [...CPP_LINK_FLAGS, '-o', 'main.wasm']);
  assert.ok(compile.join(' ').includes(`-isystem include -include-pch ${CPP_PCH_FILE} main.cpp`));
  assert.ok(pch.join(' ').endsWith(`-x c++-header include/bits/stdc++.h -o ${CPP_PCH_FILE}`));
  for (const f of ['-std=gnu++20', '-fno-exceptions', '-D_LIBCPP_HARDENING_MODE=_LIBCPP_HARDENING_MODE_FAST']) assert.ok(CPP_FLAGS.includes(f), f);
  assert.ok(CPP_LINK_FLAGS.includes('-Wl,-z,stack-size=8388608') && CPP_LINK_FLAGS.includes('-Wl,--max-memory=1073741824'));
  // Every compile sees the header as include/bits/stdc++.h.
  assert.deepEqual(includeTree(), { include: { bits: { 'stdc++.h': STDCXX_H } } });
  // The header's folder is named after all of it, so a change gets a new URL.
  assert.match(CPP_PCH_ID, /^[0-9a-z]{6,12}$/);
  assert.equal(CPP_PCH_PATH, `/vendor/clang-pch/${CPP_PCH_ID}/`);
  assert.match(CLANG_PATH, /^\/vendor\/clang\/[0-9a-z.-]+\/$/);
});

test('C++: the language', () => {
  assert.equal(LANGS.cpp.label, 'C++');
  assert.equal(LANGS.cpp.file, 'main.cpp');
  assert.match(LANGS.cpp.template, /int main\(\) \{\n    std::cout << "Hello, world!\\n";\n\}\n$/);
  assert.ok(hasMain(LANGS.cpp.template));
  const d = new Y.Doc();
  d.getMap('pad').set('lang', 'cpp');
  assert.equal(langOf(d.getMap('pad')), 'cpp');
  seed(d, 'cpp');
  assert.equal(d.getText('code.cpp').toString(), LANGS.cpp.template);
});

test('starter code: seeding twice, or in two browsers at once, gives one copy', () => {
  const a = new Y.Doc();
  const b = new Y.Doc();
  seed(a, 'rust');
  seed(b, 'rust');
  Y.applyUpdate(a, Y.encodeStateAsUpdate(b));
  Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
  assert.equal(a.getText('code.rs').toString(), LANGS.rust.template);
  assert.equal(b.getText('code.rs').toString(), LANGS.rust.template);

  // Someone clears it; seeding again (say, on a language switch) does not bring it back.
  a.getText('code.rs').delete(0, a.getText('code.rs').length);
  seed(a, 'rust');
  assert.equal(a.getText('code.rs').toString(), '');

  // Each language has its own buffer, and odd values for the room's language mean Python.
  seed(a, 'javascript');
  assert.equal(a.getText('code.js').toString(), LANGS.javascript.template);
  const pad = a.getMap('pad');
  for (const v of [undefined, 'cobol', '__proto__', 'toString', 42]) {
    pad.set('lang', v);
    assert.equal(langOf(pad), 'python');
  }
  pad.set('lang', 'rust');
  assert.equal(langOf(pad), 'rust');
});
