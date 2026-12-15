# Licenses of the runtimes this site serves

`node build.mjs` puts these into `dist/public/licenses.txt`, after the licenses of the npm packages the
page bundles (read from `node_modules`). The landing page links to it. Fetched on 2026-12-14:

| File | From | Covers |
|---|---|---|
| `rust-COPYRIGHT` | rust-lang/rust tag 1.83.0, `COPYRIGHT` | rustc and its standard library: the copyright statement and the parts under other licenses |
| `rust-LICENSE-MIT` | rust-lang/rust tag 1.83.0, `LICENSE-MIT` | Rust is MIT OR Apache-2.0; served under MIT |
| `llvm-LICENSE.TXT` | llvm/llvm-project tag llvmorg-19.1.0, `llvm/LICENSE.TXT` | LLVM and lld inside rustc.wasm, and clang, lld, libc++, libc++abi and compiler-rt in the C++ compiler: Apache-2.0 WITH LLVM-exception (the same text in every LLVM release) |
| `rust_wasm-LICENSE-MIT` | oligamiq/rust_wasm main, `LICENSE-MIT` | the build of rustc.wasm (MIT OR Apache-2.0; served under MIT) |
| `pyodide-LICENSE` | pyodide/pyodide tag 314.0.8, `LICENSE` | Pyodide: MPL-2.0. Source: https://github.com/pyodide/pyodide |
| `cpython-LICENSE` | python/cpython tag v3.14.2, `LICENSE` | CPython in Pyodide: PSF License |
| `yowasp-clang-LICENSE.txt` | YoWASP/clang develop, `LICENSE.txt` (fetched 2026-12-14) | YoWASP's build of clang and lld (`@yowasp/clang`): Apache-2.0; LLVM itself is under `llvm-LICENSE.TXT` |
| `yowasp-runtime-LICENSE.txt` | YoWASP/runtime-js develop, `LICENSE.txt` | the JavaScript runtime bundled into `@yowasp/clang`'s `bundle.js`: ISC |
| `wasi-libc-LICENSE`, `wasi-libc-LICENSE-MIT` | WebAssembly/wasi-libc main | the C library in clang's sysroot: Apache-2.0 WITH LLVM-exception OR Apache-2.0 OR MIT; served under MIT |
| `musl-COPYRIGHT`, `cloudlibc-LICENSE`, `musl-fts-COPYING` | WebAssembly/wasi-libc main (`libc-top-half/musl/COPYRIGHT`, `libc-bottom-half/cloudlibc/LICENSE`, `fts/musl-fts/COPYING`) | the parts of wasi-libc under their own licenses (dlmalloc is CC0) |

Each Python package Pyodide ships keeps its own license in its wheel (`*.dist-info/`).
When a runtime's version changes (`web/src/versions.js`), fetch its files again from the new tag.

One npm package ships without its license file, so its text is here too:

| File | From | Covers |
|---|---|---|
| `browser_wasi_shim-threads-LICENSE-MIT` | oligamiq/browser_wasi_shim main, `LICENSE-MIT` | @oligami/browser_wasi_shim-threads 0.5.0 (MIT OR Apache-2.0; under MIT) |
