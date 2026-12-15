// The runtimes this site serves itself, from /vendor/ (scripts/vendor.mjs fetches them; the server
// streams them from disk). Each folder name carries its version, so browsers may cache them for good.

export const PYODIDE_VERSION = '314.0.8';
export const PYODIDE_CDN_URL = `https://cdn.jsdelivr.net/pyodide/v${PYODIDE_VERSION}/full/`;
export const PYODIDE_LOCAL_PATH = `/vendor/pyodide/${PYODIDE_VERSION}/`;

export const RUSTC_VERSION = '1.83';
export const RUSTC_PATH = '/vendor/rustc/1.83-v0.2.1/';

// clang and lld (LLVM 22) built to WebAssembly by YoWASP: the npm package @yowasp/clang, as published.
export const CLANG_VERSION = '22.0.0-git20695-13';
export const CLANG_LABEL = 'clang 22';
export const CLANG_PATH = `/vendor/clang/${CLANG_VERSION}/`;
