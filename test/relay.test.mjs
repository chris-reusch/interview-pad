// The relay and the static server, over real sockets (no browser): node --test test/relay.test.mjs

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { WebSocket } from 'ws';
import { startServer, addressKey, pyWorkerCsp, PYODIDE_CDN, JS_WORKER_CSP, RUST_WORKER_CSP, CPP_WORKER_CSP } from '../server/server.mjs';
import { CLANG_PATH } from '../web/src/versions.js';
import { CPP_PCH_PATH } from '../web/src/cpp-config.js';
import { CLOSE } from '../server/relay.mjs';
import { PROTOCOL, GEN_RE } from '../web/src/schema.js';

let app;
let host;
let dir;
let vendor;
let outside; // holds vendor/ and a file next to it that /vendor/ must never reach
const WASM = Buffer.from('\0asm\x01\0\0\0'.repeat(500)); // stands in for rustc.wasm
const MJS = 'export const loadPyodide = () => 42;\n'.repeat(40);

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'interview-pad-test-'));
  fs.mkdirSync(path.join(dir, 'assets'));
  fs.writeFileSync(path.join(dir, 'index.html'), '<!doctype html><title>t</title>');
  fs.writeFileSync(path.join(dir, 'py-worker.js'), '// worker');
  fs.writeFileSync(path.join(dir, 'js-worker.js'), '// worker');
  for (const f of [...Object.keys(RUST_WORKER_CSP), ...Object.keys(CPP_WORKER_CSP)]) fs.writeFileSync(path.join(dir, f), '// worker');
  // A /vendor/ folder: a file kept only brotli-compressed (as the Rust ones are), one kept both ways
  // (as Pyodide's are), a marker that must stay hidden, and a symlink that must not be followed.
  outside = fs.mkdtempSync(path.join(os.tmpdir(), 'interview-pad-vendor-'));
  vendor = path.join(outside, 'vendor');
  fs.mkdirSync(path.join(vendor, 'rustc/1.0-test'), { recursive: true });
  fs.mkdirSync(path.join(vendor, 'pyodide/1.0'), { recursive: true });
  fs.writeFileSync(path.join(vendor, 'rustc/1.0-test/rustc.wasm.br'), zlib.brotliCompressSync(WASM));
  fs.writeFileSync(path.join(vendor, 'pyodide/1.0/pyodide.mjs'), MJS);
  fs.writeFileSync(path.join(vendor, 'pyodide/1.0/pyodide.mjs.br'), zlib.brotliCompressSync(MJS));
  fs.writeFileSync(path.join(vendor, 'pyodide/1.0/.complete'), 'x');
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'not for /vendor/');
  fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(vendor, 'pyodide/1.0/link.txt'));
  const js = 'console.log("hi");\n'.repeat(200);
  fs.writeFileSync(path.join(dir, 'assets/app.js'), js);
  fs.writeFileSync(path.join(dir, 'assets/app.js.gz'), zlib.gzipSync(js));
  app = await startServer({ port: 0, publicDir: dir, vendorDir: vendor, relay: { maxPeersPerRoom: 3, msgsPerSec: 20, msgBurst: 40 } });
  host = `127.0.0.1:${app.port}`;
});

after(async () => {
  await app.close();
  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(outside, { recursive: true, force: true });
});

/** Open a socket to a room. Messages queue up in an inbox; next() takes the oldest. */
function connect(room, { origin, server = host, headers = {}, query = { v: PROTOCOL } } = {}) {
  return new Promise((resolve, reject) => {
    const url = `ws://${server}/ws/${room}?${new URLSearchParams(query)}`;
    const ws = new WebSocket(url, { headers: { ...(origin ? { Origin: origin } : {}), ...headers } });
    const inbox = [];
    const waiting = [];
    ws.on('message', (data, isBinary) => {
      const msg = isBinary ? { bin: Buffer.from(data) } : { ctl: JSON.parse(data.toString()) };
      const w = waiting.shift();
      if (w) w(msg);
      else inbox.push(msg);
    });
    ws.next = (ms = 2000) =>
      inbox.length
        ? Promise.resolve(inbox.shift())
        : new Promise((res, rej) => {
            const t = setTimeout(() => rej(new Error('no message')), ms);
            waiting.push((m) => {
              clearTimeout(t);
              res(m);
            });
          });
    ws.closed = new Promise((res) => ws.on('close', (code, reason) => res({ code, reason: reason.toString() })));
    ws.on('open', () => resolve(ws));
    ws.on('unexpected-response', (_req, res) => reject(Object.assign(new Error(`refused: ${res.statusCode}`), { status: res.statusCode })));
    ws.on('error', reject);
  });
}

const silent = (ws, ms = 300) => ws.next(ms).then((m) => assert.fail(`unexpected message ${JSON.stringify(m)}`), () => {});

test('hello, join and leave', async () => {
  const a = await connect('room-hello');
  const ha = (await a.next()).ctl;
  assert.equal(ha.t, 'hello');
  assert.deepEqual(ha.peers, []);
  assert.equal(ha.max, 3);
  // a new room: a new generation, nothing saved, nothing to keep
  assert.match(ha.gen, GEN_RE);
  assert.equal(ha.keep, false);
  assert.equal(ha.saved, null);
  assert.equal(ha.restore, undefined);

  const b = await connect('room-hello');
  const hb = (await b.next()).ctl;
  assert.deepEqual(hb.peers, [ha.id]);
  assert.deepEqual((await a.next()).ctl, { t: 'join', id: hb.id });

  b.close();
  assert.deepEqual((await a.next()).ctl, { t: 'leave', id: hb.id });
  a.close();
  await a.closed;
});

test('binary frames reach the others, prefixed with the sender id, and never echo back', async () => {
  const [a, b, c] = [await connect('room-relay'), await connect('room-relay'), await connect('room-relay')];
  const idA = (await a.next()).ctl.id;
  await b.next(); // hello
  await c.next();
  await a.next(); // b joined
  await a.next(); // c joined
  await b.next(); // c joined

  a.send(Buffer.from([1, 2, 3]));
  for (const ws of [b, c]) {
    const { bin } = await ws.next();
    assert.equal(bin.readUInt32BE(0), idA);
    assert.deepEqual([...bin.subarray(4)], [1, 2, 3]);
  }
  await silent(a);
  for (const ws of [a, b, c]) ws.close();
});

test('rooms are separate', async () => {
  const x = await connect('room-x-1');
  const y = await connect('room-y-1');
  await x.next();
  await y.next();
  x.send(Buffer.from('secret'));
  await silent(y);
  x.close();
  y.close();
});

test('a text frame from a client that is not a save closes it (4003)', async () => {
  for (const frame of ['hello', '{"t":"reset"}', '[1]', 'null']) {
    const a = await connect('room-text');
    await a.next();
    a.send(frame);
    assert.equal((await a.closed).code, CLOSE.PROTOCOL, frame);
  }
});

test('a page older than the server is told to reload (4009)', async () => {
  for (const query of [{}, { v: '1' }, { v: String(PROTOCOL + 1) }]) {
    const a = await connect('room-old', { query });
    assert.equal((await a.closed).code, CLOSE.OUTDATED, JSON.stringify(query));
  }
  assert.ok(!app.relay.rooms.has('room-old'));
});

test('a full room turns the next person away (4001)', async () => {
  const peers = [await connect('room-full'), await connect('room-full'), await connect('room-full')];
  const extra = await connect('room-full');
  assert.equal((await extra.closed).code, CLOSE.ROOM_FULL);
  for (const ws of peers) ws.close();
});

test('flooding gets a client cut off (4008)', async () => {
  const a = await connect('room-flood');
  await a.next();
  for (let i = 0; i < 60; i++) a.send(Buffer.from([i]));
  assert.equal((await a.closed).code, CLOSE.RATE_LIMIT);
});

test('empty rooms are forgotten', async () => {
  const a = await connect('room-gone');
  await a.next();
  assert.ok(app.relay.rooms.has('room-gone'));
  a.close();
  await a.closed;
  await new Promise((r) => setTimeout(r, 50));
  assert.ok(!app.relay.rooms.has('room-gone'));
});

test('bad room ids and paths are refused before the upgrade', async () => {
  for (const room of ['short', 'has space', 'x'.repeat(65), 'a/b/c']) {
    await assert.rejects(connect(room), (e) => e.status === 404 || e.status === undefined, room);
  }
  await assert.rejects(connect('room-slashes', { server: `${host}//x` }), (e) => e.status === 404);
});

test('browsers from other sites are refused (Origin must match Host)', async () => {
  await assert.rejects(connect('room-origin', { origin: 'https://evil.example' }), (e) => e.status === 403);
  const ok = await connect('room-origin', { origin: `http://${host}` });
  ok.close();
});

test('ALLOWED_ORIGINS replaces the same-host rule', async () => {
  const other = await startServer({ port: 0, publicDir: dir, allowedOrigins: ['https://pad.example'] });
  const server = `127.0.0.1:${other.port}`;
  try {
    const ok = await connect('room-allow', { origin: 'https://pad.example', server });
    ok.close();
    await assert.rejects(connect('room-allow', { origin: `http://${server}`, server }), (e) => e.status === 403);
  } finally {
    await other.close();
  }
});

test('one client address gets at most maxSocketsPerIp sockets (429); behind a proxy, X-Forwarded-For says who', async () => {
  const proxied = await startServer({ port: 0, publicDir: dir, trustProxy: true, maxSocketsPerIp: 2 });
  const direct = await startServer({ port: 0, publicDir: dir, maxSocketsPerIp: 2 });
  try {
    const p = `127.0.0.1:${proxied.port}`;
    const as = (ip) => ({ server: p, headers: { 'X-Forwarded-For': ip } });
    const a1 = await connect('ipcap-room1', as('203.0.113.7'));
    const a2 = await connect('ipcap-room2', as('203.0.113.7'));
    await assert.rejects(connect('ipcap-room3', as('203.0.113.7')), { status: 429 });
    // The proxy's own entry is the last one; anything a client put before it doesn't count.
    await assert.rejects(connect('ipcap-room3', as('198.51.100.1, 203.0.113.7')), { status: 429 });
    const b1 = await connect('ipcap-room3', as('203.0.113.7, 198.51.100.9'));
    // A socket that closes gives its place back.
    a1.close();
    await a1.closed;
    await new Promise((r) => setTimeout(r, 50));
    const a3 = await connect('ipcap-room4', as('203.0.113.7'));
    for (const ws of [a2, a3, b1]) ws.close();

    // Without trustProxy the header is ignored: everyone here is 127.0.0.1.
    const d = `127.0.0.1:${direct.port}`;
    const d1 = await connect('ipcap-room1', { server: d, headers: { 'X-Forwarded-For': '203.0.113.1' } });
    const d2 = await connect('ipcap-room2', { server: d, headers: { 'X-Forwarded-For': '203.0.113.2' } });
    await assert.rejects(connect('ipcap-room3', { server: d, headers: { 'X-Forwarded-For': '203.0.113.3' } }), { status: 429 });
    for (const ws of [d1, d2]) ws.close();
  } finally {
    await proxied.close();
    await direct.close();
  }
});

test('per-address limits count an IPv6 client by its /64', () => {
  assert.equal(addressKey('203.0.113.7'), '203.0.113.7');
  assert.equal(addressKey('::ffff:203.0.113.7'), '203.0.113.7');
  assert.equal(addressKey('2001:db8:1:2:aaaa:bbbb:cccc:dddd'), '2001:db8:1:2::/64');
  assert.equal(addressKey('2001:db8:1:2::1'), '2001:db8:1:2::/64');
  assert.equal(addressKey('2001:0DB8:0001:0002::9'), '2001:db8:1:2::/64');
  assert.equal(addressKey('2001:db8::1'), '2001:db8:0:0::/64');
  assert.equal(addressKey('fe80::1%eth0'), 'fe80:0:0:0::/64');
  assert.equal(addressKey('::1'), '0:0:0:0::/64');
  assert.equal(addressKey('64:ff9b::192.0.2.1'), '64:ff9b:0:0::/64');
  assert.equal(addressKey(''), '');
});

test('one address can open only so many connections in a row (429)', async () => {
  // No new allowance to speak of while this runs, however slow the machine is.
  const s = await startServer({ port: 0, publicDir: dir, trustProxy: true, connectsPerSec: 0.001 });
  const at = `127.0.0.1:${s.port}`;
  try {
    const as = (ip) => ({ server: at, headers: { 'X-Forwarded-For': ip } });
    for (let i = 0; i < 30; i++) {
      const ws = await connect(`burst-room-${i % 10}`, as('2001:db8:7:7::1'));
      ws.close();
      await ws.closed;
    }
    // ...the 31st in a row is refused, from any address in the same /64,
    await assert.rejects(connect('burst-room-x', as('2001:db8:7:7:ffff::2')), { status: 429 });
    // ...and others aren't affected.
    const other = await connect('burst-room-x', as('2001:db8:7:8::1'));
    other.close();
  } finally {
    await s.close();
  }
});

test('static files: routes, CSPs, compression, caching, methods', async () => {
  const base = `http://${host}`;
  for (const p of ['/', '/r/abcdef123', '/r/abcdef123/']) {
    const r = await fetch(base + p);
    assert.equal(r.status, 200, p);
    assert.match(r.headers.get('content-type'), /text\/html/);
    const csp = r.headers.get('content-security-policy');
    assert.match(csp, new RegExp(`connect-src 'self' ws://${host} wss://${host};`));
    assert.doesNotMatch(csp, /https?:|\*/); // the page talks to this server only
    assert.equal(r.headers.get('x-frame-options'), 'DENY');
    assert.match(r.headers.get('permissions-policy'), /^camera=\(\), microphone=\(\), geolocation=\(\)/);
    // cross-origin isolated: what the Rust compiler's shared memory needs
    assert.equal(r.headers.get('cross-origin-opener-policy'), 'same-origin');
    assert.equal(r.headers.get('cross-origin-embedder-policy'), 'require-corp');
  }
  const w = await fetch(base + '/py-worker.js');
  const pyCsp = w.headers.get('content-security-policy');
  assert.equal(pyCsp, pyWorkerCsp(host));
  assert.match(pyCsp, new RegExp(`script-src ${PYODIDE_CDN} ${host}/vendor/pyodide/ 'wasm-unsafe-eval'; connect-src ${PYODIDE_CDN} ${host}/vendor/pyodide/$`));
  assert.doesNotMatch(pyCsp, /'unsafe-eval'|'self'|\*/);
  assert.equal(pyWorkerCsp('bad host!'), pyWorkerCsp('').replace(/ {2}/g, ' ')); // a junk Host header gets 'self'
  assert.match(pyWorkerCsp('bad host!'), /connect-src https:\/\/cdn\.jsdelivr\.net\/pyodide\/ 'self'$/);
  const jw = await fetch(base + '/js-worker.js');
  assert.equal(jw.headers.get('content-security-policy'), JS_WORKER_CSP);
  assert.match(JS_WORKER_CSP, /^default-src 'none'; /);
  assert.doesNotMatch(JS_WORKER_CSP, /'self'|\*|https?:|blob:|data:|connect-src|worker-src/);
  // Rust: the compiler's workers may fetch /vendor/rustc/ and start each other; the program's worker
  // may compile its WebAssembly and nothing else.
  for (const [p, csp] of Object.entries(RUST_WORKER_CSP)) {
    const r = await fetch(base + p);
    assert.equal(r.headers.get('content-security-policy'), csp(host), p);
    assert.equal(r.headers.get('cross-origin-embedder-policy'), 'require-corp', p);
    assert.match(csp(host), /^default-src 'none'/, p);
    assert.doesNotMatch(csp(host), /'unsafe-eval'|'self'|\*|https?:|blob:|data:/, p);
  }
  assert.equal(RUST_WORKER_CSP['/rust-run.js'](host), "default-src 'none'; script-src 'wasm-unsafe-eval'");
  assert.match(RUST_WORKER_CSP['/rust-rustc.js'](host), new RegExp(`connect-src ${host}/vendor/rustc/; worker-src ${host}/rust-bg\\.js$`));
  // (without 'wasm-unsafe-eval' here, Firefox can't pass rustc.wasm on to the threads, and Rust hangs)
  assert.match(RUST_WORKER_CSP['/rust-bg.js'](host), new RegExp(`script-src 'wasm-unsafe-eval'; worker-src ${host}/rust-thread\\.js$`));
  // C++: the compiler's worker may load the compiler from its folder and fetch it and the precompiled
  // headers; it starts no workers. Its programs run in /rust-run.js, checked above.
  const cw = await fetch(base + '/cpp-clang.js');
  const cppCsp = cw.headers.get('content-security-policy');
  assert.equal(cppCsp, CPP_WORKER_CSP['/cpp-clang.js'](host));
  assert.equal(cw.headers.get('cross-origin-embedder-policy'), 'require-corp');
  assert.equal(cppCsp, `default-src 'none'; script-src ${host}${CLANG_PATH} 'wasm-unsafe-eval'; connect-src ${host}${CLANG_PATH} ${host}${CPP_PCH_PATH}`);
  assert.doesNotMatch(cppCsp, /'unsafe-eval'|'self'|\*|https?:|blob:|data:|worker-src/);

  const gz = await fetch(base + '/assets/app.js', { headers: { 'Accept-Encoding': 'gzip' } });
  assert.equal(gz.headers.get('content-encoding'), 'gzip');
  assert.match(await gz.text(), /console\.log/);
  const plain = await fetch(base + '/assets/app.js', { headers: { 'Accept-Encoding': 'gzip;q=0' } });
  assert.equal(plain.headers.get('content-encoding'), null);
  const etag = plain.headers.get('etag');
  const again = await fetch(base + '/assets/app.js', { headers: { 'Accept-Encoding': 'identity', 'If-None-Match': etag } });
  assert.equal(again.status, 304);

  // (files are looked up in an in-memory map, so there is no path to traverse)
  for (const p of ['/nope', '/r/x', '/assets/app.js.gz', '/%2e%2e/etc/passwd', '/server.mjs']) {
    assert.equal((await fetch(base + p)).status, 404, p);
  }
  // Two slashes in front don't make a host: //blog/ isn't the start page of a host called blog.
  for (const p of ['//', '//blog/', '//xmlrpc.php', '///blog/', '//x/healthz', '//x/r/room-slashes', '//x/assets/app.js', '//x/vendor/rustc/1.0-test/rustc.wasm']) {
    assert.equal((await fetch(base + p)).status, 404, p);
  }
  // (a proxy may send the whole address, and that one does name a host)
  const whole = await new Promise((resolve, reject) => http.get({ host: '127.0.0.1', port: app.port, path: 'http://pad.example/healthz' }, resolve).on('error', reject));
  whole.resume();
  assert.equal(whole.statusCode, 200);
  assert.equal((await fetch(base + '/', { method: 'POST' })).status, 405);
  assert.equal(await (await fetch(base + '/healthz')).text(), 'ok\n');
});

test('/vendor/: streamed from disk, brotli when accepted, unpacked when not, cached for good', async () => {
  const base = `http://${host}`;
  const br = await fetch(base + '/vendor/rustc/1.0-test/rustc.wasm', { headers: { 'Accept-Encoding': 'br' } });
  assert.equal(br.status, 200);
  assert.equal(br.headers.get('content-encoding'), 'br');
  assert.equal(br.headers.get('content-type'), 'application/wasm');
  assert.equal(br.headers.get('cache-control'), 'public, max-age=31536000, immutable');
  assert.equal(br.headers.get('cross-origin-resource-policy'), 'same-origin');
  assert.equal(br.headers.get('cross-origin-embedder-policy'), 'require-corp');
  assert.deepEqual(Buffer.from(await br.arrayBuffer()), WASM); // fetch undoes the brotli

  // A browser that doesn't take brotli gets the file unpacked on the fly.
  const plain = await fetch(base + '/vendor/rustc/1.0-test/rustc.wasm', { headers: { 'Accept-Encoding': 'gzip' } });
  assert.equal(plain.headers.get('content-encoding'), null);
  assert.deepEqual(Buffer.from(await plain.arrayBuffer()), WASM);

  // Kept both ways: the .br copy if accepted, else the file itself, with its length.
  const mjs = await fetch(base + '/vendor/pyodide/1.0/pyodide.mjs', { headers: { 'Accept-Encoding': 'gzip' } });
  assert.equal(mjs.headers.get('content-encoding'), null);
  assert.equal(mjs.headers.get('content-length'), String(Buffer.byteLength(MJS)));
  assert.match(mjs.headers.get('content-type'), /text\/javascript/);
  assert.equal(await mjs.text(), MJS);
  const mjsBr = await fetch(base + '/vendor/pyodide/1.0/pyodide.mjs', { headers: { 'Accept-Encoding': 'gzip, br' } });
  assert.equal(mjsBr.headers.get('content-encoding'), 'br');
  assert.equal(await mjsBr.text(), MJS);

  const etag = mjsBr.headers.get('etag');
  const again = await fetch(base + '/vendor/pyodide/1.0/pyodide.mjs', { headers: { 'Accept-Encoding': 'br', 'If-None-Match': etag } });
  assert.equal(again.status, 304);
  const head = await fetch(base + '/vendor/pyodide/1.0/pyodide.mjs', { method: 'HEAD', headers: { 'Accept-Encoding': 'br' } });
  assert.equal(head.status, 200);
  assert.equal(await head.text(), '');

  // Sent byte for byte (fetch would tidy the dots away first).
  const raw = (p) =>
    new Promise((resolve, reject) => {
      const [h, port] = host.split(':');
      http.get({ host: h, port, path: p }, (r) => {
        let body = '';
        r.on('data', (c) => (body += c));
        r.on('end', () => resolve({ status: r.statusCode, body }));
      }).on('error', reject);
    });
  for (const p of [
    '/vendor/',
    '/vendor/rustc',
    '/vendor/rustc/1.0-test',
    '/vendor/rustc/1.0-test/',
    '/vendor/rustc/1.0-test/nope.wasm',
    '/vendor/pyodide/1.0/.complete', // hidden files stay hidden
    '/vendor/pyodide/1.0/link.txt', // links aren't followed
    '/vendor/../secret.txt',
    '/vendor/pyodide/../../secret.txt',
    '/vendor/pyodide/%2e%2e/%2e%2e/secret.txt',
    '/vendor/pyodide/.%2e/.%2e/secret.txt',
    '/vendor/pyodide/1.0/..%2f..%2f..%2fsecret.txt',
    '/vendor/pyodide/1.0/%2e%2e%2f%2e%2e%2f%2e%2e%2fsecret.txt',
    '/vendor/pyodide/1.0/..\\..\\..\\secret.txt',
    '/vendor/pyodide/1.0/%5c..%5c..%5csecret.txt',
    '/vendor/pyodide/1.0/pyodide.mjs%00',
    '/vendor//pyodide/1.0/pyodide.mjs',
  ]) {
    const r = await raw(p);
    assert.equal(r.status, 404, p);
    assert.doesNotMatch(r.body, /not for/, p);
  }
  assert.equal((await fetch(base + '/vendor/rustc/1.0-test/rustc.wasm', { method: 'POST' })).status, 405);
});

test('/vendor/ is 404 when no folder is configured', async () => {
  const bare = await startServer({ port: 0, publicDir: dir });
  try {
    assert.equal((await fetch(`http://127.0.0.1:${bare.port}/vendor/rustc/1.0-test/rustc.wasm`)).status, 404);
  } finally {
    await bare.close();
  }
});

test('the start page links to the source where GITHUB_URL says, in every encoding, and has no link without it', async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'interview-pad-page-'));
  const html = fs.readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  fs.writeFileSync(path.join(d, 'index.html'), html);
  fs.writeFileSync(path.join(d, 'index.html.br'), zlib.brotliCompressSync(html));
  fs.writeFileSync(path.join(d, 'index.html.gz'), zlib.gzipSync(html));
  /** The page a server with this GITHUB_URL gives, the same in every encoding; with its link's tag, and its ETag. */
  const page = async (githubUrl) => {
    const logged = [];
    const s = await startServer({ port: 0, publicDir: d, githubUrl, log: (m) => logged.push(m) });
    try {
      const got = [];
      for (const enc of ['identity', 'gzip', 'br']) {
        const r = await fetch(`http://127.0.0.1:${s.port}/`, { headers: { 'Accept-Encoding': enc } });
        assert.equal(r.headers.get('content-encoding'), enc === 'identity' ? null : enc);
        got.push({ body: await r.text(), etag: r.headers.get('etag') });
      }
      assert.ok(got.every((g) => g.body === got[0].body), 'the same page in every encoding');
      assert.equal(new Set(got.map((g) => g.etag)).size, 3);
      return { body: got[0].body, etag: got[0].etag, link: got[0].body.match(/<a id="source"[^>]*>/)?.[0], logged };
    } finally {
      await s.close();
    }
  };
  try {
    const set = await page('https://github.com/someone/pad');
    assert.match(set.link, / href="https:\/\/github\.com\/someone\/pad" /);
    assert.match(set.link, / target="_blank" rel="noopener noreferrer" /); // a new tab, which isn't told where from
    assert.equal(set.body, html.replace('href="GITHUB_URL"', 'href="https://github.com/someone/pad"')); // and nothing else changed

    const unset = await page(undefined);
    assert.equal(unset.link, undefined);
    assert.doesNotMatch(unset.body, /href="GITHUB_URL"/);
    assert.match(unset.body, /Interview Pad<\/h1>[^]*<p class="lede">/); // the rest is still there
    assert.notEqual(unset.etag, set.etag);

    for (const bad of ['javascript:alert(1)', 'http://github.com/someone/pad', 'github.com/someone/pad', 'https://', ' ']) {
      const p = await page(bad);
      assert.equal(p.body, unset.body, bad);
      assert.match(p.logged.join('\n'), /GITHUB_URL is not an https address/, bad);
    }
    const odd = await page('https://example.com/$&/a?b=1&c="><script>\'');
    assert.match(odd.link, / href="https:\/\/example\.com\/\$&#38;\/a\?b=1&#38;c=%22%3E%3Cscript%3E%27" /);
    assert.doesNotMatch(odd.body, /c="><script>/);
  } finally {
    fs.rmSync(d, { recursive: true, force: true });
  }
});
