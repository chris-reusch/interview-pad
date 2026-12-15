// One of rustc's threads (web/src/rust-rustc-worker.js): rust-bg.js starts these on rustc's request,
// and each instantiates rustc.wasm on the shared memory and runs the thread's start function.
import { thread_spawn_on_worker } from '@oligami/browser_wasi_shim-threads';

self.onmessage = (event) => {
  thread_spawn_on_worker(event.data);
};
