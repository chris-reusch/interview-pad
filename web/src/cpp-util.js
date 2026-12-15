// C++ helpers that need no browser (the tests run them in Node): what a crash means, and the
// compiler's messages tidied up.

/** The hint's tooltip: how programs are built and what they get. */
export const CPP_BUILD_NOTE =
  'C++20 (with GNU extensions), built with -O1. Every standard header is there, and <bits/stdc++.h>. ' +
  'This is 32-bit WebAssembly: long is 32 bits, so use long long for 64. Exceptions are off: a failed ' +
  '.at() or stoi() ends the program with a message, and throw and try don’t compile. v[i] out of range ' +
  'stops the program, saying so. A program gets an 8 MiB stack and up to 1 GiB of memory, nests at most ' +
  'some tens of thousands of calls, and has no threads, files or network.';

const EXCEPTIONS_NOTE =
  'note: exceptions are off here: the C++ library this compiler (running in your browser) comes with has\n' +
  '      no exception support, so throw and try can’t be used. A failed .at() or stoi() still stops the\n' +
  '      program, with a message.\n';

/** What clang and wasm-ld printed, with the temporary object file named as main.o, and a note when the
 * code used exceptions. */
export function cleanCppDiagnostics(text) {
  let t = String(text || '')
    .replace(/(?:\/tmp\/)?main-[0-9a-f]+\.o\b/g, 'main.o')
    .replace(/^\n+/, '')
    .replace(/\n{3,}/g, '\n\n');
  if (/cannot use '(?:throw|try)' with exceptions disabled/.test(t)) t = t.replace(/\n*$/, '\n') + EXCEPTIONS_NOTE;
  return t;
}

/** Whether a program has a main() at all (after a crash, so a missing one can be named as the cause). */
export const hasMain = (code) => /\bmain\s*\(/.test(String(code).replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\//g, ''));

/**
 * What a trap that ended a program means, from the error and the program's last stderr: the exit code
 * a native run would give (128 + the signal), a reason, and what to print. There's no unwinding here:
 *  - abort() hits `unreachable`, after assert(), libc++'s checks (v[i] out of range: "libc++ Hardening
 *    assertion ... failed"), an exception the library would have thrown ("... was thrown in
 *    -fno-exceptions mode") or running out of memory (bad_alloc) said why on stderr;
 *  - nesting more calls than the browser's own stack holds throws a RangeError;
 *  - a bad pointer, or overflowing the program's 8 MiB stack (which sits at the bottom of its memory, so
 *    it runs below address 0), is an out-of-bounds access: a segmentation fault;
 *  - integer division by zero (or INT_MIN / -1) traps, where Linux would raise SIGFPE.
 */
export function cppTrapOutcome(error, stderr = '') {
  const msg = String((error && error.message) || error || '');
  if (error instanceof RangeError && /call stack/i.test(msg)) {
    return {
      exit: 139, why: 'stack',
      sys: '\n[Stack overflow: in the browser a program can nest only some tens of thousands of calls. For deeper recursion, use a loop and a std::vector as the stack.]\n',
    };
  }
  if (/memory access out of bounds/i.test(msg)) {
    return { exit: 139, why: 'segv', sys: '\n[Segmentation fault: the program used memory it doesn’t have (a bad pointer or index), or ran out of its 8 MiB stack.]\n' };
  }
  if (/divide by zero|division by zero/i.test(msg)) return { exit: 136, why: 'fpe', sys: '\n[Floating point exception: an integer division by zero.]\n' };
  if (/integer overflow/i.test(msg)) return { exit: 136, why: 'fpe', sys: '\n[Floating point exception: an integer division that overflows (INT_MIN / -1).]\n' };
  if (/unreachable/i.test(msg)) {
    if (/bad_alloc was thrown/.test(stderr)) return { exit: 134, why: 'oom', sys: '\n[A program here gets at most 1 GiB of memory.]\n' };
    if (/Assertion failed:/.test(stderr)) return { exit: 134, why: 'assert' };
    if (/libc\+\+ Hardening assertion/.test(stderr)) return { exit: 134, why: 'check' };
    if (/was thrown in -fno-exceptions mode/.test(stderr)) {
      return { exit: 134, why: 'exception', sys: '\n[An exception stops the program here: the C++ library in your browser has no exception support, so nothing can catch it.]\n' };
    }
    return { exit: 134, why: 'abort' };
  }
  return { exit: 134, why: 'trap', sys: `\n[the program crashed: ${msg.slice(0, 300)}]\n` };
}

/** The run's one-line note, after a C++ program ended with a trap. */
export const CPP_NOTES = {
  stack: 'stack overflow',
  segv: 'segmentation fault',
  fpe: 'division by zero',
  oom: 'out of memory',
  assert: 'assertion failed',
  check: 'a library check failed',
  exception: 'an exception stopped it',
  abort: 'aborted',
  limit: 'stopped: too much output',
};
