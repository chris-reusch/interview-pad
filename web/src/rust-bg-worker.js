// The threads shim's coordinator (@oligami/browser_wasi_shim-threads): starts rustc's thread workers
// (rust-thread.js) when rustc asks, since a worker blocked in WebAssembly can't start one itself.
// Served from this file rather than the shim's default blob: URL, which the policies don't allow.
import start from '@oligami/browser_wasi_shim-threads/worker_background_worker';

// The shim waits for "ready" and takes anything else as a failure. Without this, a first message that
// the browser can't decode would leave Run waiting until the time limit.
addEventListener('messageerror', () => postMessage('undecodable'));
start();

// It waits on shared memory like rust-fs.js, which has the same timer and says why. This worker lives for
// one compile.
setInterval(() => {}, 25);
