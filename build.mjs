// Build: bundle the page script and the server, copy the static files, and pre-compress the text
// files (the server serves the .br/.gz copies to browsers that accept them).
//
//   dist/server.mjs            the server, with ws bundled in (needs only Node)
//   dist/public/index.html     + style.css, favicon.svg
//   dist/public/assets/app.js  the page (+ .map)
//   dist/public/py-worker.js   the Python runner (a module worker; loads Pyodide at run time)
//   dist/public/js-worker.js   the JavaScript runner (a classic worker script)
//   dist/public/rust-*.js      the Rust compiler's workers and the program runner (module workers;
//                              the runner runs C++ programs too)
//   dist/public/cpp-clang.js   the C++ compiler's worker (a module worker; loads clang at run time)
//   dist/public/licenses.txt   the licenses of everything above and of the runtimes (licenses/)
//
// Each worker is one self-contained file: the server gives each its own CSP, which allows no imports.
// The runtimes themselves (Pyodide, rustc, clang) aren't built here: scripts/vendor.mjs fetches them.

import * as esbuild from 'esbuild';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { promisify } from 'node:util';
import { shimFixes } from './scripts/shim-fixes.mjs';

const root = path.dirname(new URL(import.meta.url).pathname);
const dist = path.join(root, 'dist');
const pub = path.join(dist, 'public');
const brotli = promisify(zlib.brotliCompress);
const gzip = promisify(zlib.gzip);

await fs.rm(dist, { recursive: true, force: true });
await fs.mkdir(path.join(pub, 'assets'), { recursive: true });

// Which npm packages end up in which bundle, for licenses.txt.
const browserInputs = new Set();
const serverInputs = new Set();
const note = (into) => (result) => Object.keys(result.metafile.inputs).forEach((f) => into.add(f));

await esbuild.build({
  entryPoints: [path.join(root, 'web/src/main.js')],
  outfile: path.join(pub, 'assets/app.js'),
  bundle: true,
  format: 'esm',
  target: ['es2022', 'chrome100', 'firefox115', 'safari16'],
  minify: true,
  sourcemap: 'linked',
  legalComments: 'none', // licenses.txt has them, whole
  metafile: true,
  logLevel: 'warning',
}).then(note(browserInputs));

// The JavaScript runner: one plain script (it imports nothing at run time; its CSP allows no loads).
await esbuild.build({
  entryPoints: [path.join(root, 'web/src/js-worker.js')],
  outfile: path.join(pub, 'js-worker.js'),
  bundle: true,
  format: 'iife',
  target: ['es2022', 'chrome100', 'firefox115', 'safari16'],
  minify: true,
  legalComments: 'none',
  metafile: true,
  logLevel: 'warning',
}).then(note(browserInputs));

// The Python runner, the Rust workers and the C++ one: module workers, bundled into one file each.
const workers = {
  'py-worker.js': 'web/py-worker.js',
  'rust-fs.js': 'web/src/rust-fs-worker.js',
  'rust-rustc.js': 'web/src/rust-rustc-worker.js',
  'rust-thread.js': 'web/src/rust-thread-worker.js',
  'rust-bg.js': 'web/src/rust-bg-worker.js',
  'rust-run.js': 'web/src/rust-run-worker.js',
  'cpp-clang.js': 'web/src/cpp-worker.js',
};
for (const [out, src] of Object.entries(workers)) {
  await esbuild.build({
    entryPoints: [path.join(root, src)],
    outfile: path.join(pub, out),
    bundle: true,
    format: 'esm',
    target: ['es2022', 'chrome100', 'firefox115', 'safari16'],
    minify: true,
    legalComments: 'none',
    metafile: true,
    logLevel: 'warning',
    plugins: [shimFixes],
  }).then(note(browserInputs));
}

await esbuild.build({
  entryPoints: [path.join(root, 'server/server.mjs')],
  outfile: path.join(dist, 'server.mjs'),
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  external: ['bufferutil', 'utf-8-validate'], // optional native speedups for ws
  // ws is CommonJS and calls require() for Node built-ins.
  banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
  metafile: true,
  logLevel: 'warning',
}).then(note(serverInputs));

for (const f of ['index.html', 'style.css', 'favicon.svg']) {
  await fs.copyFile(path.join(root, 'web', f), path.join(pub, f));
}

// licenses.txt: each bundled npm package's license file, whole, then the runtimes' (licenses/).
async function packagesIn(inputs) {
  const dirs = new Map();
  for (const f of inputs) {
    const i = f.lastIndexOf('node_modules/');
    if (i < 0) continue;
    const parts = f.slice(i + 'node_modules/'.length).split('/');
    const name = parts[0].startsWith('@') ? `${parts[0]}/${parts[1]}` : parts[0];
    dirs.set(name, path.join(root, f.slice(0, i), 'node_modules', name));
  }
  const pkgs = [];
  for (const [name, dir] of [...dirs].sort(([a], [b]) => a.localeCompare(b))) {
    const meta = JSON.parse(await fs.readFile(path.join(dir, 'package.json'), 'utf8'));
    const file = (await fs.readdir(dir)).find((f) => /^(licen[cs]e|copying)(-mit)?(\.(md|txt))?$/i.test(f));
    // A package that ships without its license file: the text from its repository, in licenses/.
    const own = path.join(root, 'licenses', `${name.split('/').pop()}-LICENSE-MIT`);
    const from = file ? path.join(dir, file) : fsSync.existsSync(own) ? own : null;
    const text = from ? (await fs.readFile(from, 'utf8')).trim() : null;
    const license = typeof meta.license === 'string' ? meta.license : meta.license?.type || 'see the package';
    if (!text) throw new Error(`licenses.txt: ${name} has no license file; add its text to licenses/ by hand`);
    pkgs.push({ name, version: meta.version, license, text });
  }
  return pkgs;
}
{
  const rule = '='.repeat(100);
  const block = (title, text) => `${rule}\n${title}\n${rule}\n\n${text.trim()}\n\n`;
  const lic = (f) => fs.readFile(path.join(root, 'licenses', f), 'utf8');
  const { PYODIDE_VERSION, RUSTC_VERSION, CLANG_VERSION } = await import('./web/src/versions.js');
  let out = `Interview Pad: the open-source software in it, and its licenses

The page and its workers are built from the npm packages in part 1 (with two small fixes to
browser_wasi_shim-threads). The runtimes in part 2 are this
site's copies of other projects' releases, served unchanged from /vendor/ (Pyodide is also loaded
from cdn.jsdelivr.net). Part 3 is in the server only. Thank you to everyone who made them.

`;
  out += `PART 1. In the page and its workers\n\n`;
  const inPage = await packagesIn(browserInputs);
  for (const p of inPage) out += block(`${p.name} ${p.version} (${p.license})`, p.text);
  out += `PART 2. Runtimes this site serves\n\n`;
  out += block(
    `Rust compiler: rustc ${RUSTC_VERSION} for WebAssembly, with its standard library, LLVM and lld`,
    `Built by github.com/oligamiq/rust_wasm (release v0.2.1) from a fork of github.com/rust-lang/rust.
Rust is licensed MIT OR Apache-2.0 and served here under MIT; the parts of it under other licenses
are listed in its COPYRIGHT file, below. LLVM and lld are Apache-2.0 WITH LLVM-exception.
rust_wasm is MIT OR Apache-2.0, served here under MIT.`,
  );
  out += block('Rust: COPYRIGHT', await lic('rust-COPYRIGHT'));
  out += block('Rust: LICENSE-MIT', await lic('rust-LICENSE-MIT'));
  out += block('LLVM (in both compilers: LLVM, lld, clang, libc++, compiler-rt): LICENSE.TXT', await lic('llvm-LICENSE.TXT'));
  out += block('rust_wasm: LICENSE-MIT', await lic('rust_wasm-LICENSE-MIT'));
  out += block(
    `C++ compiler: clang and lld ${CLANG_VERSION} for WebAssembly, with wasi-libc, libc++ and libc++abi`,
    `The npm package @yowasp/clang ${CLANG_VERSION}, built by YoWASP (https://yowasp.org,
https://github.com/YoWASP/clang) from LLVM (https://github.com/llvm/llvm-project): clang, lld, libc++,
libc++abi and compiler-rt are Apache-2.0 WITH LLVM-exception (LLVM's LICENSE.TXT, above); YoWASP's build
of them is Apache-2.0; its JavaScript runtime (in bundle.js) is ISC. The C library, wasi-libc
(https://github.com/WebAssembly/wasi-libc), is Apache-2.0 WITH LLVM-exception OR Apache-2.0 OR MIT, served
here under MIT, with parts from musl (MIT), cloudlibc (BSD-2-Clause), musl-fts (BSD-3-Clause) and
dlmalloc (CC0). The precompiled standard headers this site serves are made from libc++'s headers with
that clang.`,
  );
  out += block('YoWASP clang: LICENSE.txt (Apache License 2.0)', await lic('yowasp-clang-LICENSE.txt'));
  out += block('YoWASP runtime: LICENSE.txt (ISC)', await lic('yowasp-runtime-LICENSE.txt'));
  out += block('wasi-libc: LICENSE', await lic('wasi-libc-LICENSE'));
  out += block('wasi-libc: LICENSE-MIT', await lic('wasi-libc-LICENSE-MIT'));
  out += block('wasi-libc: musl COPYRIGHT', await lic('musl-COPYRIGHT'));
  out += block('wasi-libc: cloudlibc LICENSE', await lic('cloudlibc-LICENSE'));
  out += block('wasi-libc: musl-fts COPYING', await lic('musl-fts-COPYING'));
  out += block(
    `Pyodide ${PYODIDE_VERSION}: CPython compiled to WebAssembly, with its standard library and packages`,
    `Pyodide is MPL-2.0; its source is at https://github.com/pyodide/pyodide. CPython is under the PSF
License. Each Python package keeps its own license, in its wheel's .dist-info folder.`,
  );
  out += block('Pyodide: LICENSE (Mozilla Public License 2.0)', await lic('pyodide-LICENSE'));
  out += block('CPython: LICENSE', await lic('cpython-LICENSE'));
  // The server also bundles some of part 1's packages (the room's document format: web/src/schema.js).
  const listed = new Set(inPage.map((p) => `${p.name}@${p.version}`));
  const inServer = await packagesIn(serverInputs);
  const shared = inServer.filter((p) => listed.has(`${p.name}@${p.version}`)).map((p) => p.name);
  out += `PART 3. In the server only\n\n`;
  const names = shared.length > 1 ? `${shared.slice(0, -1).join(', ')} and ${shared.at(-1)}` : shared[0];
  if (shared.length) out += `The server also uses ${names}; their licenses are in part 1.\n\n`;
  for (const p of inServer) if (!listed.has(`${p.name}@${p.version}`)) out += block(`${p.name} ${p.version} (${p.license})`, p.text);
  await fs.writeFile(path.join(pub, 'licenses.txt'), out);
}

const sizes = [];
async function compress(dir) {
  for (const e of await fs.readdir(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      await compress(p);
      continue;
    }
    if (!/\.(html|css|js|svg|map|json|txt)$/.test(e.name)) continue;
    const body = await fs.readFile(p);
    const br = await brotli(body, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11 } });
    await fs.writeFile(p + '.br', br);
    await fs.writeFile(p + '.gz', await gzip(body, { level: 9 }));
    sizes.push([path.relative(pub, p), body.length, br.length]);
  }
}
await compress(pub);

const kb = (n) => `${(n / 1024).toFixed(1)} KB`;
for (const [name, raw, br] of sizes.filter(([n]) => !n.endsWith('.map'))) {
  console.log(`${name.padEnd(22)} ${kb(raw).padStart(9)}  (${kb(br)} brotli)`);
}
const server = await fs.stat(path.join(dist, 'server.mjs'));
console.log(`${'server.mjs'.padEnd(22)} ${kb(server.size).padStart(9)}`);
