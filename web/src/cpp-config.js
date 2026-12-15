// How C++ is compiled. The browser compiles with these settings (cpp-worker.js), and
// scripts/vendor.mjs builds the precompiled header with the very same ones: every standard header,
// parsed once, ahead of time, which halves each compile. clang refuses a precompiled header made with
// other settings, so the header's folder is named after a hash of the settings, the header list and
// the compiler's version: change any of them and it gets a new URL, and no browser mixes an old header
// with new settings.

import { CLANG_VERSION } from './versions.js';

/** What GCC's <bits/stdc++.h> brings in, as far as this toolchain has it: not <csetjmp> or <csignal>
 * (WebAssembly has neither longjmp nor signals). */
export const STD_HEADERS = [
  'cassert', 'cctype', 'cerrno', 'cfenv', 'cfloat', 'cinttypes', 'climits', 'clocale', 'cmath', 'cstdarg',
  'cstddef', 'cstdint', 'cstdio', 'cstdlib', 'cstring', 'ctime', 'cuchar', 'cwchar', 'cwctype',
  'algorithm', 'any', 'array', 'atomic', 'barrier', 'bit', 'bitset', 'charconv', 'chrono', 'codecvt',
  'compare', 'complex', 'concepts', 'condition_variable', 'coroutine', 'deque', 'exception', 'execution',
  'expected', 'filesystem', 'format', 'forward_list', 'fstream', 'functional', 'future',
  'initializer_list', 'iomanip', 'ios', 'iosfwd', 'iostream', 'istream', 'iterator', 'latch', 'limits',
  'list', 'locale', 'map', 'memory', 'memory_resource', 'mutex', 'new', 'numbers', 'numeric', 'optional',
  'ostream', 'print', 'queue', 'random', 'ranges', 'ratio', 'regex', 'scoped_allocator', 'semaphore',
  'set', 'shared_mutex', 'source_location', 'span', 'sstream', 'stack', 'stdexcept', 'stop_token',
  'streambuf', 'string', 'string_view', 'syncstream', 'system_error', 'thread', 'tuple', 'type_traits',
  'typeindex', 'typeinfo', 'unordered_map', 'unordered_set', 'utility', 'valarray', 'variant', 'vector',
  'version',
];

/** <bits/stdc++.h>, which libc++ doesn't have. The precompiled header is made from it, so every
 * program starts with all of it, whatever it includes. It also has GCC's __gcd and __lg, which
 * competitive programmers use (libc++ has neither). */
export const STDCXX_H = `// <bits/stdc++.h> for this site's C++: every standard header (not <csetjmp> or <csignal>),
// and GCC's std::__gcd and std::__lg.
#pragma once
${STD_HEADERS.map((h) => `#include <${h}>`).join('\n')}
namespace std {
template <class _Tp> constexpr _Tp __gcd(_Tp __m, _Tp __n) {
  while (__n != 0) { _Tp __t = __m % __n; __m = __n; __n = __t; }
  return __m;
}
template <class _Tp> constexpr int __lg(_Tp __n) { return std::bit_width(static_cast<std::make_unsigned_t<_Tp>>(__n)) - 1; }
}
`;

/** Compiling (and making the precompiled header). */
export const CPP_FLAGS = [
  '-std=gnu++20',
  '-O1', // compiles about a third faster than -O2; the programs here are small
  '-fno-exceptions', // the C++ library here has no exception support (see cleanCppDiagnostics)
  // v[i] out of range, front() of an empty vector and the like stop the program, saying what went wrong
  // (by default libc++ checks nothing; its "fast" checks trap without a word unless told to print).
  '-D_LIBCPP_HARDENING_MODE=_LIBCPP_HARDENING_MODE_FAST',
  '-fexperimental-library', // which choosing the assertion semantic needs
  '-D_LIBCPP_ASSERTION_SEMANTIC=_LIBCPP_ASSERTION_SEMANTIC_ENFORCE',
  '-D_WASI_EMULATED_PROCESS_CLOCKS', // clock()
  '-Wall',
];

/** Linking: an 8 MiB stack (as on Linux; the default is 64 KiB), at most 1 GiB of memory (so a runaway
 * program can't take the browser's), and clock(). */
export const CPP_LINK_FLAGS = ['-Wl,-z,stack-size=8388608', '-Wl,--max-memory=1073741824', '-lwasi-emulated-process-clocks'];

/** The precompiled header's file name, and its folder under /vendor/. */
export const CPP_PCH_FILE = 'stdc++.pch';
export const CPP_PCH_ID = cyrb53(JSON.stringify([CLANG_VERSION, CPP_FLAGS, STDCXX_H])).toString(36);
export const CPP_PCH_PATH = `/vendor/clang-pch/${CPP_PCH_ID}/`;

/** The arguments that compile main.cpp to main.wasm, with the precompiled header. */
export const compileArgs = () => [
  'clang++', ...CPP_FLAGS, '-isystem', 'include', '-include-pch', CPP_PCH_FILE, 'main.cpp', ...CPP_LINK_FLAGS, '-o', 'main.wasm',
];

/** The arguments that make the precompiled header from include/bits/stdc++.h. */
export const pchArgs = () => [
  'clang++', ...CPP_FLAGS, '-Xclang', '-fno-pch-timestamp', '-x', 'c++-header', 'include/bits/stdc++.h', '-o', CPP_PCH_FILE,
];

/** The files besides main.cpp that every compile sees: the header behind <bits/stdc++.h>. */
export const includeTree = () => ({ include: { bits: { 'stdc++.h': STDCXX_H } } });

// A 53-bit string hash (cyrb53, public domain), for naming the header's folder.
function cyrb53(str, seed = 0) {
  let h1 = 0xdeadbeef ^ seed;
  let h2 = 0x41c6ce57 ^ seed;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return 4294967296 * (2097151 & h2) + (h1 >>> 0);
}
