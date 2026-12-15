// Pure helpers for running Rust in the browser (rust.js and its workers use them; so do the tests).

const dec = new TextDecoder();

/** The files in a tar archive, by path. Plain ustar, plus GNU long names. */
export function untar(buf) {
  const u8 = new Uint8Array(buf);
  const files = new Map();
  let off = 0;
  let longName = null;
  const str = (o, n) => {
    let e = o;
    while (e < o + n && u8[e]) e++;
    return dec.decode(u8.subarray(o, e));
  };
  while (off + 512 <= u8.length && u8[off] !== 0) {
    let name = str(off, 100);
    const size = parseInt(str(off + 124, 12).trim() || '0', 8);
    const type = String.fromCharCode(u8[off + 156] || 48);
    const prefix = str(off + 345, 155);
    if (prefix && str(off + 257, 5) === 'ustar') name = `${prefix}/${name}`;
    if (longName !== null) [name, longName] = [longName, null];
    const data = off + 512;
    if (type === 'L') longName = str(data, size);
    else if (type === '0' || type === '7') files.set(name.replace(/^\.\//, ''), buf.slice(data, data + size));
    off = data + Math.ceil(size / 512) * 512;
  }
  return files;
}

/** A file with #[test]s and no main() runs its tests, as `cargo test` would. */
export function isTestCrate(code) {
  return /#\s*\[\s*test\s*\]/.test(code) && !/\bfn\s+main\s*\(/.test(code);
}

/**
 * rustc's command line. Edition 2021 (this rustc, 1.83, predates 2024). Optimized, as with --release,
 * but with a debug build's checks kept: integer overflow panics and debug_assert!s run. In the browser
 * an unoptimized build runs 5 to 10 times slower, compiles no faster, and its bigger stack frames
 * leave room for about a third as many nested calls. The program gets an 8 MiB stack, as a native main
 * thread does, and at most 1 GiB of memory, so a runaway allocation fails in the program (as "memory
 * allocation of N bytes failed") rather than taking the browser down with it.
 */
export function rustcArgs({ test = false } = {}) {
  return [
    'main.rs', '--crate-name', 'main', '--edition', '2021',
    '--sysroot', '/sysroot', '--target', 'wasm32-wasip1',
    '-C', 'opt-level=2', '-C', 'debug-assertions=on', '-C', 'overflow-checks=on',
    '-C', 'link-arg=-zstack-size=8388608', '-C', 'link-arg=--max-memory=1073741824',
    '-o', 'main.wasm',
    ...(test ? ['--test'] : []),
  ];
}

/** What the hint's tooltip says about how programs are built and what they can't do. */
export const RUST_BUILD_NOTE =
  'Built optimized (as with --release), with overflow checks and debug_assert! kept on. ' +
  'A program gets an 8 MiB stack and up to 1 GiB of memory, nests at most a few thousand calls, ' +
  'and has no threads, files or network.';

const STACK_OVERFLOW = "\nthread 'main' has overflowed its stack\nfatal runtime error: stack overflow\n";

/**
 * What a trap that ended a program means, from the error and the program's last stderr: the exit code
 * a native run would give, a reason, and what to print. There's no unwinding and no guard page here:
 *  - a panic prints its message, then aborts by hitting `unreachable` (exit 101, as for a native panic);
 *  - so do an allocation that fails ("memory allocation of N bytes failed") and other fatal errors;
 *  - nesting more calls than the browser's own stack holds throws a RangeError;
 *  - overflowing the program's 8 MiB stack, which sits at the bottom of its memory, runs it below
 *    address 0: an out-of-bounds access (safe Rust has no other way to make one).
 */
export function trapOutcome(error, stderr = '') {
  const msg = String((error && error.message) || error || '');
  if (error instanceof RangeError && /call stack/i.test(msg)) {
    return {
      exit: 134, why: 'stack', err: STACK_OVERFLOW,
      sys: '[In the browser a program can nest only a few thousand calls. For deeper recursion, use a loop and a Vec as the stack.]\n',
    };
  }
  if (/memory access out of bounds/i.test(msg)) return { exit: 134, why: 'stack', err: STACK_OVERFLOW };
  if (/unreachable/i.test(msg)) {
    if (/panicked at/.test(stderr)) {
      const threads = /failed to spawn thread/.test(stderr);
      return { exit: 101, why: 'panic', ...(threads && { sys: '\n[Programs that run in the browser can’t start threads.]\n' }) };
    }
    if (/memory allocation of \d+ bytes failed/.test(stderr)) return { exit: 134, why: 'oom' };
    if (/fatal runtime error/.test(stderr)) return { exit: 134, why: 'abort' };
  }
  return { exit: 134, why: 'trap', sys: `\n[the program crashed: ${msg.slice(0, 300)}]\n` };
}

/** What rustc printed, minus the linker command line this build of it adds, with paths as typed. */
export function cleanDiagnostics(text) {
  return String(text || '')
    .replace(/^Linking using [^\n]*\n?/gm, '')
    .replace(/(^|[\s(`])\/main\.rs\b/gm, '$1main.rs')
    .replace(/^\n+/, '')
    .replace(/\n{3,}/g, '\n\n');
}

// #[should_panic] can't work as written: a panic aborts the whole test program here (no unwinding in
// wasm32-wasip1), and libtest skips such tests on targets without processes. So the attribute is
// blanked out (same length, so line and column numbers stay right) and the runner checks for the
// panic itself.
const SHOULD_PANIC = /#\s*\[\s*should_panic\b(?:\s*\((?:[^()"]|"(?:[^"\\]|\\.)*")*\))?\s*\]/g;
const FN_AFTER = /^(?:\s*#\s*\[[^\]]*\])*\s*(?:pub(?:\s*\([^)]*\))?\s+)?(?:const\s+)?(?:async\s+)?(?:unsafe\s+)?fn\s+([A-Za-z_][A-Za-z0-9_]*)/;

/** The source to compile with --test, and which test functions should panic (with what message). */
export function prepareTests(code) {
  const shouldPanic = new Map();
  const src = code.replace(SHOULD_PANIC, (attr, offset) => {
    const fn = FN_AFTER.exec(code.slice(offset + attr.length));
    if (fn) {
      const exp = /expected\s*=\s*"((?:[^"\\]|\\.)*)"/.exec(attr);
      shouldPanic.set(fn[1], exp ? exp[1].replace(/\\(.)/g, (_, c) => ({ n: '\n', t: '\t', 0: '\0' })[c] ?? c) : null);
    }
    return attr.replace(/[^\n]/g, ' ');
  });
  return { src, shouldPanic };
}

/** Test names from `--list --format terse`. */
export function parseTestList(text) {
  return String(text || '')
    .split('\n')
    .map((l) => /^(.+): test$/.exec(l.trim())?.[1])
    .filter(Boolean);
}

/**
 * How one test went, from a run of the test program with `<name> --exact --nocapture`. `res` is
 * rust-run.js's done message plus the run's stdout and stderr.
 */
export function testVerdict(res, name, shouldPanic) {
  const fn = name.split('::').pop();
  const expectPanic = shouldPanic.has(fn);
  const out = res.out || '';
  const err = (res.err || '').replace(/thread 'main' (panicked|has overflowed)/g, `thread '${name}' $1`);
  // The test's own output: what libtest prints before the test ("running 1 test", "test x ... ") and
  // after it (the verdict, a failures list, "test result: ...") taken away.
  const head = `test ${name} ... `;
  const at = out.indexOf(head);
  const own = (at >= 0 ? out.slice(at + head.length) : out.replace(/^\s*running \d+ tests?\n/, ''))
    .replace(/(?:ok|FAILED|ignored(?:, [^\n]*)?)\n\n(?:failures:\n[\s\S]*?)?test result: [\s\S]*$/, '');
  if (res.exit === 0 && /^test result: ok\. 0 passed; 0 failed; 1 ignored/m.test(out)) return { status: 'ignored' };
  if (res.exit === 0) {
    return expectPanic ? { status: 'FAILED', body: own + 'note: test did not panic as expected\n' } : { status: 'ok' };
  }
  if (res.why === 'panic' && expectPanic) {
    const want = shouldPanic.get(fn);
    if (want == null || err.includes(want)) return { status: 'ok' };
    return { status: 'FAILED', body: `${own}${err}note: panic did not contain expected string\n expected substring: ${JSON.stringify(want)}\n` };
  }
  return { status: 'FAILED', body: own + err };
}

/** libtest's closing lines, from each test's verdict. */
export function testSummary(results, ms) {
  const count = (s) => results.filter((r) => r.status === s).length;
  const failed = results.filter((r) => r.status === 'FAILED');
  let t = '';
  if (failed.length) {
    t += '\nfailures:\n\n';
    for (const r of failed) {
      const body = r.body || '';
      t += `---- ${r.name} stdout ----\n${body}${body && !body.endsWith('\n') ? '\n' : ''}\n`;
    }
    t += `failures:\n${failed.map((r) => `    ${r.name}\n`).join('')}`;
  }
  const verdict = failed.length ? 'FAILED' : 'ok';
  t += `\ntest result: ${verdict}. ${count('ok')} passed; ${failed.length} failed; ${count('ignored')} ignored; 0 measured; 0 filtered out; finished in ${(ms / 1000).toFixed(2)}s\n`;
  return t;
}
