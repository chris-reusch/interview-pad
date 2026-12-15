// Two fixes for the threads shim (@oligami/browser_wasi_shim-threads 0.5.0), applied by build.mjs.
//
// The shim passes rustc's file calls to rust-fs.js. One of rustc's threads writes a request into shared
// memory, lowers a flag and wakes rust-fs.js, which answers, lowers a second flag and wakes the thread. Each
// side took any wake-up for the one it was waiting for. But between lowering a flag and the wake-up, a
// thread can be held up for a moment. The other side may see the flag by itself, finish, and be waiting
// again when that wake-up comes. Then rust-fs.js took leftovers for a request and stopped for good
// ("Unknown function number"), or a thread read an answer that wasn't there yet, and the compile hung until
// the time limit. WebKit (Safari) did that in 3 of 25 compiles of a program with 60 errors.
//
// So now both sides look at their flag again. If the shim's code changes, the build stops here.

import fs from 'node:fs/promises';

const FIXES = [
  // rust-fs.js, waiting for a request
  [
    'Atomics.waitAsync(n, 1, 1);\n\t\t\tif (await r === "timed-out") throw Error("timed-out");\n',
    'Atomics.waitAsync(n, 1, 1);\n\t\t\tif (await r === "timed-out") throw Error("timed-out");\n\t\t\tif (Atomics.load(n, 1) === 1) continue;\n',
  ],
  // a thread, waiting for its answer
  [
    'Atomics.wait(t, 2, 1) === "timed-out" && console.error("wait call park_fd_func timed-out");',
    'while (Atomics.load(t, 2) === 1) Atomics.wait(t, 2, 1);',
  ],
];

/** An esbuild plugin. */
export const shimFixes = {
  name: 'shim-fixes',
  setup(build) {
    build.onLoad({ filter: /browser-wasi-shim-threads\.es\.js$/ }, async ({ path }) => {
      let code = await fs.readFile(path, 'utf8');
      for (const [was, now] of FIXES) {
        if (code.split(was).length !== 2) throw new Error(`scripts/shim-fixes.mjs doesn't fit this version of the threads shim: no single “${was.trim()}”`);
        code = code.replace(was, () => now);
      }
      return { contents: code, loader: 'js' };
    });
  },
};
