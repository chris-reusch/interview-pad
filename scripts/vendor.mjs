#!/usr/bin/env node
// Fetches the runtimes this site serves itself, from /vendor/ (server.mjs streams them from disk):
//
//   <dir>/pyodide/314.0.8/     Pyodide (CPython 3.14 for the browser), all of it, packages included.
//                              The Python worker loads it from here when jsDelivr, its first choice,
//                              doesn't answer.
//   <dir>/rustc/1.83-v0.2.1/   rustc 1.83 (with LLVM and lld) compiled to WebAssembly, and the
//                              wasm32-wasip1 standard library, from github.com/oligamiq/rust_wasm.
//                              Kept brotli-compressed, as published; browsers unpack them on the way in.
//   <dir>/clang/<version>/     clang and lld (LLVM 22) compiled to WebAssembly, with the C and C++
//                              libraries and headers for wasm32-wasip1: the files of the npm package
//                              @yowasp/clang (its gen/ folder), as published.
//   <dir>/clang-pch/<id>/      the C++ standard headers, precompiled (stdc++.pch): not downloaded but
//                              made here, by that clang, run in Node, with the settings in
//                              web/src/cpp-config.js (the folder name is a hash of them).
//
// Every download is checked against a pinned SHA-256 (the digests GitHub lists for the release
// assets; for the npm package, computed once and checked against the registry's own sha512) before
// anything is unpacked. Finished parts are marked with a .complete file and skipped next time, so this
// is safe to re-run.
//
//   node scripts/vendor.mjs <dir>

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { pipeline } from 'node:stream/promises';
import { Readable, Transform } from 'node:stream';

import { pathToFileURL } from 'node:url';

import { PYODIDE_VERSION, PYODIDE_LOCAL_PATH, RUSTC_PATH, CLANG_VERSION, CLANG_PATH } from '../web/src/versions.js';
import { CPP_PCH_FILE, CPP_PCH_PATH, pchArgs, includeTree } from '../web/src/cpp-config.js';

const PARTS = [
  {
    dir: PYODIDE_LOCAL_PATH.replace(/^\/vendor\/|\/$/g, ''),
    files: [
      {
        url: `https://github.com/pyodide/pyodide/releases/download/${PYODIDE_VERSION}/pyodide-${PYODIDE_VERSION}.tar.bz2`,
        sha256: 'ce4ac9b450c22b1cee278ddda7c12ee5b83acb1f967d0675fff189be6739e574',
        size: 337497951,
        unpack: 'tar.bz2', // a pyodide/ folder
      },
    ],
    notice: `Pyodide ${PYODIDE_VERSION} (https://github.com/pyodide/pyodide), the full distribution: CPython 3.14
compiled to WebAssembly, its standard library, and the packages Pyodide builds.

Pyodide: Mozilla Public License 2.0. CPython: Python Software Foundation License. Each package keeps
its own license, listed in its metadata (the .whl files).
`,
  },
  {
    dir: RUSTC_PATH.replace(/^\/vendor\/|\/$/g, ''),
    files: [
      {
        url: 'https://github.com/oligamiq/rust_wasm/releases/download/v0.2.1-release/rustc_opt.wasm.br',
        sha256: '10f06919521c61f177b432ae7fd08cc3d4547efc3b13c2f547560fb53cf05ca6',
        size: 19774341,
        as: 'rustc.wasm.br',
      },
      {
        url: 'https://github.com/oligamiq/rust_wasm/releases/download/v0.2.1-release/wasm32-wasip1.tar.br',
        sha256: 'bf29ba33cbf6267c10a1c1838edfff76d19750287159adfa08ab308db922bfdb',
        size: 18933366,
        as: 'wasm32-wasip1.tar.br',
      },
    ],
    notice: `rustc 1.83.0-dev for wasm32-wasip1-threads, with LLVM and lld linked in, and the matching
wasm32-wasip1 standard library. Built by github.com/oligamiq/rust_wasm (release v0.2.1) from
github.com/oligamiq/rust, a fork of github.com/rust-lang/rust.

Rust: MIT OR Apache-2.0 (https://github.com/rust-lang/rust/blob/master/COPYRIGHT).
LLVM and lld: Apache-2.0 WITH LLVM-exception (https://llvm.org/LICENSE.txt).
rust_wasm: MIT OR Apache-2.0.
`,
  },
  {
    dir: CLANG_PATH.replace(/^\/vendor\/|\/$/g, ''),
    files: [
      {
        url: `https://registry.npmjs.org/@yowasp/clang/-/clang-${CLANG_VERSION}.tgz`,
        // sha512 (the registry's "integrity"): nNIUdoQKrttdSEvO7gpkgczB1fhRtiWEqxYNJHloD9EBf0HBu1bvcYnkTYTmUacXDItRGTFWnogWKnfSe+04Cg==
        sha256: '1fb5582be2ef27b0d2452ea5972b59bbc64b6cbbf99c33c4ac3510c60f3f56d6',
        size: 26954747,
        unpack: 'npm-gen', // the package's gen/ folder: bundle.js, llvm.core*.wasm, llvm-resources.tar
      },
    ],
    notice: `clang and lld ${CLANG_VERSION} for WebAssembly, with wasi-libc, libc++, libc++abi and compiler-rt
for wasm32-wasip1: the npm package @yowasp/clang, built by YoWASP (https://github.com/YoWASP/clang) from
LLVM (https://github.com/llvm/llvm-project).

LLVM (clang, lld, libc++, libc++abi, compiler-rt): Apache-2.0 WITH LLVM-exception. YoWASP's build:
Apache-2.0; its JavaScript runtime (in bundle.js): ISC. wasi-libc: Apache-2.0 WITH LLVM-exception OR
Apache-2.0 OR MIT, with parts under MIT (musl), BSD-2-Clause (cloudlibc), BSD-3-Clause (musl-fts) and
CC0 (dlmalloc).
`,
  },
];

// Pre-compress what isn't compressed already (wheels and zips are). The server sends the .br copy to
// browsers that accept it.
const COMPRESS = /\.(js|mjs|json|wasm|html|ts|map|txt|tar|pch)$/;

const log = (msg) => console.log(`vendor: ${msg}`);

async function download(url, dest, sha256, size) {
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok || !res.body) throw new Error(`${url}: HTTP ${res.status}`);
  const hash = crypto.createHash('sha256');
  let got = 0;
  let shown = 0;
  const count = new Transform({
    transform(chunk, _enc, cb) {
      hash.update(chunk);
      got += chunk.length;
      if (got - shown > 50e6) {
        shown = got;
        log(`  ${(got / 1e6).toFixed(0)} of ${(size / 1e6).toFixed(0)} MB`);
      }
      cb(null, chunk);
    },
  });
  await pipeline(Readable.fromWeb(res.body), count, fs.createWriteStream(dest));
  const digest = hash.digest('hex');
  if (digest !== sha256) {
    await fsp.rm(dest, { force: true });
    throw new Error(`${url}: SHA-256 ${digest}, expected ${sha256}; refusing to use it`);
  }
}

async function walk(dir) {
  const out = [];
  for (const e of await fsp.readdir(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...(await walk(p)));
    else if (e.isFile()) out.push(p);
    else throw new Error(`${p}: not a plain file or folder`); // the server refuses links anyway
  }
  return out;
}

async function precompress(dir) {
  let n = 0;
  for (const p of await walk(dir)) {
    if (!COMPRESS.test(p) || fs.existsSync(p + '.br')) continue;
    const body = await fsp.readFile(p);
    const quality = body.length > 4e6 ? 9 : 11; // 11 on the 10 MB wasm takes minutes for ~2% less
    const br = zlib.brotliCompressSync(body, {
      params: { [zlib.constants.BROTLI_PARAM_QUALITY]: quality, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: body.length },
    });
    if (br.length < body.length * 0.9) {
      await fsp.writeFile(p + '.br', br);
      n++;
    }
  }
  return n;
}

async function fetchPart(root, part) {
  const dest = path.join(root, part.dir);
  const marker = path.join(dest, '.complete');
  const want = part.files.map((f) => f.sha256).join('\n') + '\n';
  if (fs.existsSync(marker) && fs.readFileSync(marker, 'utf8') === want) {
    if (part.notice && !fs.existsSync(path.join(dest, 'NOTICE.txt'))) await fsp.writeFile(path.join(dest, 'NOTICE.txt'), part.notice);
    log(`${part.dir}: already here`);
    return;
  }
  const tmp = `${dest}.partial`;
  await fsp.rm(tmp, { recursive: true, force: true });
  await fsp.mkdir(tmp, { recursive: true });
  for (const f of part.files) {
    log(`${part.dir}: downloading ${f.url} (${(f.size / 1e6).toFixed(1)} MB)`);
    if (f.unpack === 'tar.bz2') {
      const archive = path.join(tmp, '..', `${path.basename(dest)}.download`);
      await download(f.url, archive, f.sha256, f.size);
      log(`${part.dir}: unpacking`);
      execFileSync('tar', ['-xjf', archive, '-C', tmp, '--no-same-owner', '--no-same-permissions', '--strip-components=1']);
      await fsp.rm(archive, { force: true });
    } else if (f.unpack === 'npm-gen') {
      const archive = path.join(tmp, '..', `${path.basename(dest)}.download`);
      await download(f.url, archive, f.sha256, f.size);
      log(`${part.dir}: unpacking`);
      execFileSync('tar', ['-xzf', archive, '-C', tmp, '--no-same-owner', '--no-same-permissions', '--strip-components=2', 'package/gen']);
      await fsp.rm(archive, { force: true });
    } else {
      await download(f.url, path.join(tmp, f.as), f.sha256, f.size);
    }
  }
  if (part.notice) await fsp.writeFile(path.join(tmp, 'NOTICE.txt'), part.notice);
  const n = await precompress(tmp);
  if (n) log(`${part.dir}: pre-compressed ${n} files`);
  await fsp.rm(dest, { recursive: true, force: true });
  await fsp.mkdir(path.dirname(dest), { recursive: true });
  await fsp.rename(tmp, dest);
  await fsp.writeFile(marker, want);
  log(`${part.dir}: done`);
}

/**
 * The precompiled C++ headers: clang (just fetched) run in Node, with the settings the browsers compile
 * with (web/src/cpp-config.js). About a minute; the folder's name changes whenever its inputs do.
 */
async function makePch(root) {
  const dir = CPP_PCH_PATH.replace(/^\/vendor\/|\/$/g, '');
  const dest = path.join(root, dir);
  if (fs.existsSync(path.join(dest, '.complete'))) {
    log(`${dir}: already here`);
    return;
  }
  log(`${dir}: precompiling the C++ standard headers (about a minute)`);
  const { runClang, Exit } = await import(pathToFileURL(path.join(root, CLANG_PATH.replace(/^\/vendor\//, ''), 'bundle.js')).href);
  let text = '';
  const dec = new TextDecoder();
  const sink = (bytes) => {
    if (bytes) text += dec.decode(bytes, { stream: true });
  };
  await runClang(null, {}, { fetchProgress: () => {} }); // load it, quietly (it logs progress otherwise)
  let out;
  try {
    out = await runClang(pchArgs(), includeTree(), { stdout: sink, stderr: sink });
  } catch (err) {
    throw new Error(`${dir}: clang failed${err instanceof Exit ? ` (exit ${err.code})` : `: ${err}`}\n${text}`);
  }
  const tmp = `${dest}.partial`;
  await fsp.rm(tmp, { recursive: true, force: true });
  await fsp.mkdir(tmp, { recursive: true });
  await fsp.writeFile(path.join(tmp, CPP_PCH_FILE), out[CPP_PCH_FILE]);
  await fsp.writeFile(path.join(tmp, 'NOTICE.txt'), `The C++ standard headers of libc++ (Apache-2.0 WITH LLVM-exception), precompiled by
clang ${CLANG_VERSION} (YoWASP's build) with the settings in web/src/cpp-config.js.
`);
  await precompress(tmp);
  await fsp.rm(dest, { recursive: true, force: true });
  await fsp.rename(tmp, dest);
  await fsp.writeFile(path.join(dest, '.complete'), `${CPP_PCH_FILE}\n`);
  log(`${dir}: done (${(out[CPP_PCH_FILE].length / 1e6).toFixed(1)} MB)`);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === new URL(import.meta.url).pathname;
if (isMain) {
  const root = process.argv[2];
  if (!root) {
    console.error('usage: node scripts/vendor.mjs <dir>');
    process.exit(2);
  }
  await fsp.mkdir(root, { recursive: true });
  for (const part of PARTS) await fetchPart(path.resolve(root), part);
  await makePch(path.resolve(root));
}
