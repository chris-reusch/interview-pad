// Closing a room for good (relay.mjs): room ids made from keys, sealing a closed room's code for its
// key (seal.mjs), the stores' closed and seals tables, the relay sending everyone away (4010) and
// turning everyone after them away, rooms closing by themselves when their time is up, the API a room's
// maker uses with its key (/api/rooms/close, code, forget, time), the private page's Close room, and a
// page's connection giving up on a closed room (and letting go of the lock that keeps its tab awake).
//   node --test test/close.test.mjs

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import * as Y from 'yjs';
import { WebSocket } from 'ws';
import { Awareness } from 'y-protocols/awareness';
import { digest as browserSha256 } from '../node_modules/lib0/hash/sha256.js'; // the one pages run
import { startServer } from '../server/server.mjs';
import { Relay, CLOSE } from '../server/relay.mjs';
import { MemoryStore, SqliteStore, roomKey, rowBytes } from '../server/store.mjs';
import { startAdmin } from '../server/admin.mjs';
import { seal, sealKey, unseal } from '../server/seal.mjs';
import { PROTOCOL, ROOM_KEY_RE, ID_ALPHABET, ADD_TIME_MIN, MAX_AHEAD_MIN, roomOfKey } from '../web/src/schema.js';

globalThis.window = new EventTarget();
globalThis.WebSocket = WebSocket;
const { RelayProvider, ROOM_LOCK } = await import('../web/src/provider.js');

const DAY = 86_400_000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(what, ms = 5000, label = 'condition') {
  const end = Date.now() + ms;
  while (!what()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${label}`);
    await sleep(20);
  }
}
const newKey = () => Array.from(crypto.randomBytes(24), (b) => ID_ALPHABET[b & 31]).join('');

let tmp;
let pub;
before(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'interview-pad-close-'));
  pub = path.join(tmp, 'public');
  fs.mkdirSync(pub);
  fs.writeFileSync(path.join(pub, 'index.html'), '<!doctype html><title>t</title>');
});
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

/** A server for one test (the caller closes it), and ways in as this site's own page would come. */
async function serve(opts = {}) {
  const store = opts.store ?? new MemoryStore();
  const app = await startServer({ port: 0, publicDir: pub, store, ...opts });
  const origin = `http://127.0.0.1:${app.port}`;
  /** POST /api/rooms/<action> (or `method`); a header set to null is left out. Resolves to { status, body }. */
  const api = (action, body, headers = {}, method = 'POST') =>
    new Promise((resolve, reject) => {
      const h = { 'Sec-Fetch-Site': 'same-origin', Origin: origin, 'Content-Type': 'application/json', ...headers };
      for (const k of Object.keys(h)) if (h[k] === null) delete h[k];
      const data = method === 'GET' ? null : JSON.stringify(body ?? {});
      if (data !== null) h['Content-Length'] = Buffer.byteLength(data); // Node leaves it out of a DELETE
      const req = http.request(`${origin}/api/rooms/${action}`, { method, headers: h }, (res) => {
        let raw = '';
        res.on('data', (c) => (raw += c));
        res.on('end', () => {
          let parsed = raw;
          try {
            parsed = JSON.parse(raw);
          } catch {}
          resolve({ status: res.statusCode, body: parsed });
        });
      });
      req.on('error', reject);
      if (data !== null) req.end(data);
      else req.end();
    });
  const call = (body, headers, method) => api('close', body, headers, method);
  /** A socket in room `room`: next() gives its messages in order; `closed` resolves to the close code. */
  const connect = (room) =>
    new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${app.port}/ws/${room}?v=${PROTOCOL}`, { headers: { Origin: origin } });
      const inbox = [];
      const waiting = [];
      ws.on('message', (data, isBinary) => {
        const msg = isBinary ? { bin: Buffer.from(data) } : JSON.parse(data.toString());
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
      ws.closed = new Promise((res) => ws.on('close', (code) => res(code)));
      ws.on('open', () => resolve(ws));
      ws.on('error', reject);
    });
  return { app, store, origin, api, call, connect };
}

/** Enough of a WebSocket for the relay, to look at what it sends and whether it closed it. */
function fakeSocket() {
  const ws = new EventEmitter();
  Object.assign(ws, {
    readyState: 1,
    sent: [],
    closedWith: null,
    send: (d) => ws.sent.push(String(d)),
    close: (code) => {
      ws.closedWith = code;
      ws.readyState = 2;
    },
    ping() {},
    terminate() {},
  });
  return ws;
}

// ---------------------------------------------------------------- room ids from keys

test('a room id made from a key: 12 characters of SHA-256, the same in browsers (lib0) and Node', () => {
  const key = newKey();
  assert.match(key, ROOM_KEY_RE);
  const id = roomOfKey(key);
  assert.match(id, /^[a-km-np-z2-9]{12}$/);
  assert.equal(roomOfKey(key), id);
  const node = crypto.createHash('sha256').update(`interview-pad room key\n${key}`).digest();
  assert.equal(id, Array.from(node.subarray(0, 12), (b) => ID_ALPHABET[b & 31]).join(''));
  assert.deepEqual([...browserSha256(new TextEncoder().encode(`interview-pad room key\n${key}`))], [...node]);
  assert.notEqual(roomOfKey(newKey()), id);
  assert.ok(!ROOM_KEY_RE.test(key.toUpperCase()) && !ROOM_KEY_RE.test(key.slice(1)) && !ROOM_KEY_RE.test(`${key}a`));
});

// ---------------------------------------------------------------- sealing

test('sealed code opens only with the room’s key, and not once changed', () => {
  const key = newKey();
  const pub = sealKey(key);
  assert.equal(pub.length, 32);
  assert.deepEqual(sealKey(key), pub); // made from the key: the same every time
  assert.notDeepEqual(sealKey(newKey()), pub);
  const data = { lang: 'rust', code: { python: null, javascript: 'const a = 1;\n', rust: 'fn main() {}\n'.repeat(100) }, at: 1234 };
  const a = seal(pub, data);
  const b = seal(pub, data);
  assert.notDeepEqual(a, b); // a new key pair and nonce for each seal
  assert.deepEqual(unseal(key, a), data);
  assert.deepEqual(unseal(key, b), data);
  assert.ok(a.length < 200, `deflated before sealing (${a.length} bytes)`);
  assert.ok(!Buffer.from(a).includes('fn main'));
  assert.throws(() => unseal(newKey(), a));
  for (const i of [0, 5, 40, 50, a.length - 1]) {
    const t = Uint8Array.from(a);
    t[i] ^= 1;
    assert.throws(() => unseal(key, t), undefined, `byte ${i}`);
  }
  assert.throws(() => unseal(key, a.subarray(0, 40)));
});

// ---------------------------------------------------------------- the stores

for (const [kind, open] of [
  ['MemoryStore', async () => new MemoryStore()],
  ['SqliteStore', async () => SqliteStore.open(path.join(tmp, `closed-${Date.now()}.db`))],
]) {
  test(`${kind}: closing a room moves its code into the closed table, sealed, and remembers it closed, for a while`, async () => {
    const s = await open();
    const key = roomKey('closed-room');
    const row = { id: key, lang: 'python', code: { python: 'print(1)\n', javascript: null, rust: null, cpp: null }, at: 1000, gen: 'abcdefghijkm', sv: new Uint8Array([1, 2]) };
    s.put(row);
    s.putSeal(key, new Uint8Array(32).fill(7), 4000, 1000);
    s.setName(key, 'Alex', 1000);
    s.visit(key, '203.0.113.9', 'UA', 1000);
    assert.equal(s.closedAt(key), null);
    assert.equal(s.sealedCode(key), null);
    const sealed = new Uint8Array([1, 2, 3, 4, 5]);
    assert.deepEqual(s.closeRoom(key, 5000, sealed), row); // the row it deleted
    assert.equal(s.get(key), null);
    assert.equal(s.sealOf(key), null); // its seal goes: it's closed now
    assert.equal(s.closedAt(key), 5000);
    assert.deepEqual(s.sealedCode(key), sealed);
    assert.equal(s.closeRoom(key, 9000, new Uint8Array([9])), null); // again: nothing changes
    assert.equal(s.closedAt(key), 5000);
    assert.deepEqual(s.sealedCode(key), sealed);
    assert.deepEqual(s.visits(key).map((v) => v.ip), ['203.0.113.9']); // who came stays, and the name
    assert.deepEqual(s.closedRooms(), [{ room: key, at: 5000, kept: true, name: 'Alex' }]);
    assert.deepEqual([s.stats().closed, s.stats().rooms, s.stats().bytes], [1, 0, 5]); // the sealed code counts
    // Its maker can delete the code; the room stays closed.
    assert.equal(s.dropSealed(key), true);
    assert.equal(s.dropSealed(key), false);
    assert.equal(s.sealedCode(key), null);
    assert.equal(s.closedAt(key), 5000);
    assert.deepEqual([s.closedRooms()[0].kept, s.stats().bytes], [false, 0]);
    // Rooms with nothing saved close too. Entries go by age, then past a cap, the oldest first.
    s.closeRoom(roomKey('b'), 6000, new Uint8Array([1]));
    s.closeRoom(roomKey('c'), 7000);
    assert.equal(s.expireClosed(5500), 1);
    assert.equal(s.closedAt(key), null);
    assert.equal(s.expireClosed(0, 1), 1);
    assert.equal(s.closedAt(roomKey('b')), null);
    assert.equal(s.closedAt(roomKey('c')), 7000);
    assert.deepEqual(s.closedRooms().map((c) => c.room), [roomKey('c')]);
    assert.equal(s.stats().bytes, 0);
    s.close();
  });

  test(`${kind}: seals: the public half of a room's key pair, and when the room closes by itself`, async () => {
    const s = await open();
    const [a, b, c] = ['a', 'b', 'c'].map((x) => roomKey(`seal-${x}`));
    const pub = new Uint8Array(32).fill(3);
    s.putSeal(a, pub, 2000, 100);
    s.putSeal(b, pub, null, 100);
    s.putSeal(c, pub, 1000, 100);
    assert.deepEqual(s.sealOf(a), { pub, closes: 2000, at: 100 });
    assert.deepEqual(s.sealOf(b), { pub, closes: null, at: 100 });
    assert.equal(s.sealOf(roomKey('none')), null);
    assert.deepEqual(s.dueRooms(999), []);
    assert.deepEqual(s.dueRooms(2000), [c, a]); // the earliest first; never-closing rooms never
    assert.deepEqual(s.dueRooms(2000, 1), [c]);
    assert.equal(s.setCloses(a, 5000), true);
    assert.equal(s.setCloses(b, 1500), true);
    assert.equal(s.setCloses(roomKey('none'), 1), false);
    assert.deepEqual(s.dueRooms(2000), [c, b]);
    assert.equal(s.setCloses(b, null), true);
    assert.deepEqual(s.dueRooms(1e15), [c, a]);
    // A seal goes with its room's saved code (expire), not before.
    s.put({ id: a, lang: 'python', code: { python: null, javascript: null, rust: null }, at: 50_000, gen: 'abcdefghijkm', sv: new Uint8Array([0]) });
    s.expire(10_000);
    assert.ok(s.sealOf(a));
    assert.equal(s.sealOf(b), null);
    assert.equal(s.sealOf(c), null);
    s.close();
  });
}

test('SqliteStore: a database from before closed rooms kept their code gets the column, and its closed rooms stay closed', async () => {
  const file = path.join(tmp, 'old-closed.db');
  const { DatabaseSync } = await import('node:sqlite');
  const old = new DatabaseSync(file);
  old.exec(`CREATE TABLE closed (room TEXT PRIMARY KEY, at INTEGER NOT NULL) WITHOUT ROWID;
    CREATE INDEX closed_at ON closed (at);
    INSERT INTO closed (room, at) VALUES ('${roomKey('old')}', 777);`);
  old.close();
  for (let i = 0; i < 2; i++) {
    const s = await SqliteStore.open(file);
    assert.equal(s.closedAt(roomKey('old')), 777);
    assert.equal(s.sealedCode(roomKey('old')), null);
    if (i === 0) s.closeRoom(roomKey('new'), 888, new Uint8Array([4, 2]));
    assert.deepEqual(s.sealedCode(roomKey('new')), new Uint8Array([4, 2]));
    assert.deepEqual(s.closedRooms().map((c) => [c.at, c.kept]), [[888, true], [777, false]]);
    s.close();
  }
});

test('SqliteStore: closed rooms outlive a restart, and the file holds no room ids', async () => {
  const file = path.join(tmp, 'restart.db');
  const id = roomOfKey(newKey());
  let s = await SqliteStore.open(file);
  s.closeRoom(roomKey(id), 1234);
  s.close();
  s = await SqliteStore.open(file);
  assert.equal(s.closedAt(roomKey(id)), 1234);
  s.close();
  const bytes = Buffer.concat(['', '-wal'].filter((x) => fs.existsSync(file + x)).map((x) => fs.readFileSync(file + x)));
  assert.ok(bytes.includes(roomKey(id)));
  assert.ok(!bytes.includes(id));
});

/** Is `text` anywhere in the database's files, in their free space too? */
const inFile = (file, text) => ['', '-wal'].some((x) => fs.existsSync(file + x) && fs.readFileSync(file + x).includes(text));

test('SqliteStore: what’s deleted leaves the file: a closed room’s code at once, the rest with the hourly expiry', async () => {
  const file = path.join(tmp, 'deleted.db');
  const s = await SqliteStore.open(file);
  const code = (word) => ({ python: `${word} = 1\n`.repeat(300), javascript: null, rust: null, cpp: null });
  const put = (name, at) => s.put({ id: roomKey(name), lang: 'python', code: code(name), at, gen: 'abcdefghijkm', sv: new Uint8Array([1]) });
  for (const name of ['before', 'closing', 'idle', 'after']) put(name, name === 'idle' ? 1000 : 9000);
  s.putLinkTemplate({ id: 't'.repeat(64), name: 'old_template', lang: 'python', code: code('in_template'), rev: 1, made: 1000, at: 1000 });
  for (const word of ['closing', 'idle', 'in_template']) assert.ok(inFile(file, `${word} = 1`), word);

  s.closeRoom(roomKey('closing'), 9500, new Uint8Array(400).fill(0x5a));
  assert.ok(!inFile(file, 'closing = 1'));
  assert.ok(inFile(file, 'Z'.repeat(400))); // what it was sealed into
  assert.equal(s.dropSealed(roomKey('closing')), true);
  assert.ok(!inFile(file, 'Z'.repeat(400)));

  assert.equal(s.deleteLinkTemplate('t'.repeat(64)), true);
  assert.equal(s.expire(5000), 1);
  for (const word of ['idle = 1', 'in_template = 1', 'old_template']) assert.ok(!inFile(file, word), word);
  for (const name of ['before', 'after']) assert.equal(s.get(roomKey(name)).code.python, code(name).python);
  s.close();
});

test('SqliteStore: a file from before that is written anew, once, without what was deleted from it', async () => {
  const file = path.join(tmp, 'leftovers.db');
  const row = (name) => ({ id: roomKey(name), lang: 'python', code: { python: `${name} = 1\n`.repeat(300), javascript: null, rust: null, cpp: null }, at: 1000, gen: 'abcdefghijkm', sv: new Uint8Array([1]) });
  let s = await SqliteStore.open(file);
  s.db.exec('PRAGMA secure_delete = OFF; PRAGMA user_version = 0'); // as an older version left it
  for (const name of ['kept_room', 'old_room', 'third_room']) s.put(row(name));
  s.closeRoom(roomKey('old_room'), 2000, new Uint8Array([1]));
  s.close();
  assert.ok(inFile(file, 'old_room = 1'));

  s = await SqliteStore.open(file);
  assert.ok(!inFile(file, 'old_room = 1'));
  assert.deepEqual(['kept_room', 'third_room'].map((n) => s.get(roomKey(n)).code.python), ['kept_room', 'third_room'].map((n) => row(n).code.python));
  assert.equal(s.closedAt(roomKey('old_room')), 2000);
  assert.equal(Number(s.db.prepare('PRAGMA user_version').get().user_version), 1);
  s.close();
});

// ---------------------------------------------------------------- the relay and the API

test('closing with the key: everyone in the room is sent away (4010), its link opens nothing, and only the key reads its code', async () => {
  const { app, store, api, call, connect } = await serve();
  try {
    const { id, key } = app.relay.createRoom({ lang: 'rust', code: { python: 'print("q1")\n', rust: 'fn main() { println!("q1"); }\n' } });
    const used = app.relay.used;
    const bytes = rowBytes(store.get(roomKey(id)));
    const a = await connect(id);
    assert.equal((await a.next()).t, 'hello');
    const b = await connect(id);
    assert.equal((await b.next()).t, 'hello');
    assert.equal((await a.next()).t, 'join');
    // Not closed yet: there's no code to read with the key.
    assert.deepEqual((await api('code', { room: id, key })).body, { error: 'gone' });

    const r = await call({ room: id, key });
    assert.deepEqual([r.status, r.body], [200, { closed: true }]);
    assert.equal(await a.closed, CLOSE.ROOM_CLOSED);
    assert.equal(await b.closed, CLOSE.ROOM_CLOSED);
    assert.equal(store.get(roomKey(id)), null);
    const closedAt = store.closedAt(roomKey(id));
    assert.ok(closedAt > Date.now() - 5000);
    const sealed = store.sealedCode(roomKey(id));
    assert.ok(sealed && !Buffer.from(sealed).includes('q1'));
    assert.equal(app.relay.used, used - bytes + sealed.length);
    assert.equal(app.relay.stats().rooms, 0);
    await until(() => app.relay.stats().connections === 0, 2000, 'the sockets to close at the server too');

    // The code, with the key; nobody else gets it, whatever they send.
    const code = await api('code', { room: id, key });
    assert.equal(code.status, 200);
    assert.deepEqual(code.body, { closed: closedAt, saved: code.body.saved, lang: 'rust', code: { python: 'print("q1")\n', javascript: null, rust: 'fn main() { println!("q1"); }\n', cpp: null }, title: '' });
    assert.ok(code.body.saved <= closedAt);
    for (const body of [{ room: id, key: newKey() }, { room: id }, { key }, {}]) assert.equal((await api('code', body)).status, 403);
    assert.equal((await api('code', { room: id, key }, { Origin: 'https://evil.example' })).status, 403);
    assert.equal((await api('code', { room: id, key }, {}, 'GET')).status, 405);

    // Coming back: turned away at once, before any hello, and not logged as a visit.
    const visits = store.visits(roomKey(id)).length;
    const c = await connect(id);
    assert.equal(await c.closed, CLOSE.ROOM_CLOSED);
    await assert.rejects(c.next(100), /no message/);
    assert.equal(store.visits(roomKey(id)).length, visits);
    // Closing it again is fine, and changes nothing.
    assert.deepEqual((await call({ room: id, key })).body, { closed: true });
    assert.deepEqual(store.sealedCode(roomKey(id)), sealed);

    // Its maker deletes the code for good: the room stays closed, and there's nothing to read.
    assert.equal((await api('forget', { room: id, key: newKey() })).status, 403);
    assert.deepEqual((await api('forget', { room: id, key })).body, { deleted: true });
    assert.equal(store.sealedCode(roomKey(id)), null);
    assert.equal(app.relay.used, used - bytes);
    assert.deepEqual((await api('code', { room: id, key })).body, { error: 'gone' });
    assert.deepEqual((await api('forget', { room: id, key })).body, { error: 'gone' });
    assert.ok(store.closedAt(roomKey(id)));
  } finally {
    await app.close();
  }
});

test('a room made in a browser, closed with its key, keeps its code for the key too', async () => {
  const { app, store, api, call, connect } = await serve();
  try {
    const key = newKey();
    const id = roomOfKey(key);
    const p = await connect(id);
    const hello = await p.next();
    assert.equal(hello.t, 'hello');
    assert.equal(hello.closes, null);
    // The page saves what's typed (saving.js): text, with the copy's state vector.
    const d = new Y.Doc();
    d.getText('code.js').insert(0, 'console.log("browser");\n');
    d.getMap('pad').set('lang', 'javascript');
    p.send(JSON.stringify({ t: 'save', gen: hello.gen, sv: Buffer.from(Y.encodeStateVector(d)).toString('base64'), lang: 'javascript', code: { python: null, javascript: 'console.log("browser");\n', rust: null } }));
    assert.equal((await p.next()).t, 'saved');
    assert.equal(store.sealOf(roomKey(id)), null); // the server never had its key
    assert.equal((await call({ room: id, key })).status, 200);
    assert.equal(await p.closed, CLOSE.ROOM_CLOSED);
    const code = await api('code', { room: id, key });
    assert.deepEqual([code.body.lang, code.body.code.javascript], ['javascript', 'console.log("browser");\n']);
    // A room nobody typed in closes with nothing to keep.
    const k2 = newKey();
    const q = await connect(roomOfKey(k2));
    assert.equal((await q.next()).t, 'hello');
    assert.equal((await call({ room: roomOfKey(k2), key: k2 })).status, 200);
    assert.equal(await q.closed, CLOSE.ROOM_CLOSED);
    assert.deepEqual((await api('code', { room: roomOfKey(k2), key: k2 })).body, { error: 'gone' });
  } finally {
    await app.close();
  }
});

test('a room closes by itself when its time is up: everyone is sent away, and its code is kept for the key', async () => {
  // The heartbeat closes rooms, and drops whoever didn't answer the one before: leave a busy machine time for that.
  const { app, store, api, connect } = await serve({ relay: { heartbeatMs: 1000 } });
  try {
    const closes = Date.now() + 600;
    const { id, key } = app.relay.createRoom({ lang: 'javascript', code: { javascript: 'let answer = 42;\n' }, closes });
    const p = await connect(id);
    const hello = await p.next();
    assert.equal(hello.closes, closes);
    assert.equal(await p.closed, CLOSE.ROOM_CLOSED);
    assert.ok(Date.now() >= closes);
    const at = store.closedAt(roomKey(id));
    assert.ok(at >= closes && at < closes + 2000);
    assert.equal(store.sealOf(roomKey(id)), null);
    assert.deepEqual((await api('code', { room: id, key })).body.code.javascript, 'let answer = 42;\n');
    // Rooms that don't close by themselves don't.
    const open = app.relay.createRoom({ closes: null });
    await sleep(1200);
    assert.equal(store.closedAt(roomKey(open.id)), null);
    assert.equal(app.relay.closeDue(Date.now() + 365 * DAY), 0);
  } finally {
    await app.close();
  }
});

test('more time: whoever has the key adds ADD_TIME_MIN minutes, up to MAX_AHEAD_MIN ahead, and everyone in the room hears', async () => {
  const { app, store, api, connect } = await serve();
  try {
    const t0 = Date.now();
    const { id, key } = app.relay.createRoom({ closes: t0 + 10 * 60_000 });
    const p = await connect(id);
    assert.equal((await p.next()).closes, t0 + 10 * 60_000);
    const r = await api('time', { room: id, key });
    assert.deepEqual([r.status, r.body], [200, { closes: t0 + (10 + ADD_TIME_MIN) * 60_000 }]);
    assert.deepEqual(await p.next(), { t: 'closes', at: r.body.closes });
    assert.equal(store.sealOf(roomKey(id)).closes, r.body.closes);
    // Never more than MAX_AHEAD_MIN from now.
    let last = r.body.closes;
    for (let i = 0; i < MAX_AHEAD_MIN / ADD_TIME_MIN + 2; i++) last = (await api('time', { room: id, key })).body.closes;
    assert.ok(last <= Date.now() + MAX_AHEAD_MIN * 60_000 && last > Date.now() + MAX_AHEAD_MIN * 60_000 - 5000);
    // Time that ran out counts from now (the server hadn't closed it yet).
    app.relay.setCloses(id, Date.now() - 60_000);
    const late = (await api('time', { room: id, key })).body.closes;
    assert.ok(Math.abs(late - (Date.now() + ADD_TIME_MIN * 60_000)) < 5000);
    // Not without the key; not for a room that doesn't close by itself, one made in a browser, or a closed one.
    assert.equal((await api('time', { room: id, key: newKey() })).status, 403);
    const never = app.relay.createRoom({});
    assert.deepEqual((await api('time', { room: never.id, key: never.key })).body, { error: 'gone' });
    const k = newKey();
    assert.deepEqual((await api('time', { room: roomOfKey(k), key: k })).body, { error: 'gone' });
    assert.equal((await api('close', { room: id, key })).status, 200);
    assert.deepEqual((await api('time', { room: id, key })).body, { error: 'gone' });
  } finally {
    await app.close();
  }
});

test('closing: only with the room’s own key, from this site’s page, in JSON; a room never opened is 404; a limit per address', async () => {
  const { app, store, call, connect } = await serve({ relay: { closesPerHour: 2 } });
  try {
    const { id, key } = app.relay.createRoom({});
    const other = newKey();
    for (const body of [{ room: id, key: other }, { room: id }, { key }, { room: id, key: key.toUpperCase() }, { room: id, key: key.slice(1) }, { room: roomOfKey(other), key }, {}, [], 'x']) {
      const r = await call(body);
      assert.deepEqual([r.status, r.body], [403, { error: 'forbidden' }], JSON.stringify(body));
    }
    // Not this site's own page, or not JSON: refused before anything else.
    assert.equal((await call({ room: id, key }, { Origin: 'https://evil.example' })).status, 403);
    assert.equal((await call({ room: id, key }, { Origin: null })).status, 403);
    assert.equal((await call({ room: id, key }, { 'Content-Type': 'text/plain' })).status, 403);
    assert.equal((await call({ room: id, key }, { 'Sec-Fetch-Site': 'cross-site' })).status, 403);
    assert.equal((await call(undefined, {}, 'GET')).status, 405);
    assert.equal(store.closedAt(roomKey(id)), null);

    // A room nobody ever opened (nothing saved, nobody in it, no visits): 404.
    const fresh = newKey();
    assert.deepEqual((await call({ room: roomOfKey(fresh), key: fresh })).body, { error: 'gone' });
    assert.equal(store.closedAt(roomKey(roomOfKey(fresh))), null);
    // A room someone is in, with nothing saved: it closes.
    const k2 = newKey();
    const p = await connect(roomOfKey(k2));
    assert.equal((await p.next()).t, 'hello');
    assert.equal((await call({ room: roomOfKey(k2), key: k2 })).status, 200);
    assert.equal(await p.closed, CLOSE.ROOM_CLOSED);
    // That was this address's second close this hour (the 404 counted): the third waits.
    assert.deepEqual((await call({ room: id, key })).body, { error: 'quota' });
    assert.equal(store.closedAt(roomKey(id)), null);
  } finally {
    await app.close();
  }
});

test('the relay ignores whatever a closed room’s people still send', () => {
  const store = new MemoryStore();
  const relay = new Relay({ store });
  try {
    const { id } = relay.createRoom({ code: { python: 'x = 1\n' } });
    const ws = fakeSocket();
    relay.join(id, ws, { ip: '203.0.113.1' });
    const hello = JSON.parse(ws.sent[0]);
    assert.ok(relay.closeRoom(id));
    assert.equal(ws.closedWith, CLOSE.ROOM_CLOSED);
    // A save that would have been taken a moment before (it has everything saved) brings nothing back.
    ws.emit('message', Buffer.from(JSON.stringify({ t: 'save', gen: hello.gen, sv: hello.saved.sv, lang: 'python', code: { python: 'x = 2\n' } })), false);
    assert.equal(store.get(roomKey(id)), null);
    assert.equal(ws.sent.length, 1);
    ws.emit('close');
    assert.deepEqual(relay.stats(), { rooms: 0, connections: 0 });
    // Anyone after that is turned away.
    const late = fakeSocket();
    assert.equal(relay.join(id, late, { ip: '203.0.113.2' }), null);
    assert.equal(late.closedWith, CLOSE.ROOM_CLOSED);
  } finally {
    relay.close();
  }
});

test('closed rooms are remembered for closedTtlDays, and only the newest maxClosed', async () => {
  const { app, store, connect } = await serve({ relay: { maxClosed: 2 } });
  try {
    const ids = [];
    for (let i = 0; i < 3; i++) {
      const { id } = app.relay.createRoom({});
      assert.ok(app.relay.closeRoom(id, 1000 + i));
      ids.push(id);
    }
    assert.deepEqual(ids.map((id) => store.closedAt(roomKey(id))), [null, 1001, 1002]);
    assert.ok(ids.slice(1).every((id) => store.sealedCode(roomKey(id))));
    // A year on, they're forgotten, their code too: the link opens a room again (an empty one).
    app.relay.expire(1003 + 365 * DAY);
    assert.deepEqual([store.stats().closed, store.stats().bytes, app.relay.used], [0, 0, 0]);
    const c = await connect(ids[2]);
    const hello = await c.next();
    assert.equal(hello.t, 'hello');
    assert.equal(hello.saved, null);
    c.close();
  } finally {
    await app.close();
  }
});

// ---------------------------------------------------------------- the private page

test('the private page closes any room (with the box ticked), says when it was closed, and still finds it', async () => {
  const { app, store, connect } = await serve();
  const admin = await startAdmin({ port: 0, store, relay: app.relay, hosts: [], publicUrl: 'https://pad.example' });
  const port = admin.address().port;
  const origin = `http://127.0.0.1:${port}`;
  const req = (method, p, { headers = {}, body = null } = {}) =>
    new Promise((resolve, reject) => {
      const r = http.request({ host: '127.0.0.1', port, path: p, method, headers: { Host: `127.0.0.1:${port}`, ...headers } }, (res) => {
        let b = '';
        res.on('data', (c) => (b += c));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: b }));
      });
      r.on('error', reject);
      r.end(body);
    });
  const form = (p, fields, headers = {}) =>
    req('POST', p, { headers: { Origin: origin, 'Content-Type': 'application/x-www-form-urlencoded', ...headers }, body: new URLSearchParams(fields).toString() });
  try {
    const { id, key: roomKeyText } = app.relay.createRoom({ code: { python: 'print(2)\n' }, name: 'Sam, frontend', closes: Date.now() + 3600_000 });
    const key = roomKey(id);
    const before = (await req('GET', `/room/${key}`)).body;
    assert.match(before, /Close the room/);
    assert.match(before, /closes by itself .*\(in (59 min|1 h)\)/);
    assert.match(before, /Its code is kept, sealed/);
    const peer = await connect(id);
    assert.equal((await peer.next()).t, 'hello');

    assert.equal((await form(`/room/${key}/close`, {})).status, 400); // the box not ticked
    assert.equal((await form(`/room/${key}/close`, { sure: '1' }, { Origin: 'https://evil.example' })).status, 403);
    assert.equal(store.closedAt(key), null);
    const r = await form(`/room/${key}/close`, { sure: '1' });
    assert.deepEqual([r.status, r.headers.location], [303, `/room/${key}`]);
    assert.equal(await peer.closed, CLOSE.ROOM_CLOSED);
    assert.equal(store.get(key), null);

    const page = (await req('GET', `/room/${key}`)).body;
    assert.match(page, /<strong>Closed<\/strong>/);
    assert.match(page, /Sam, frontend/);
    assert.match(page, /Its code is kept, sealed with the room’s key/);
    assert.doesNotMatch(page, /Close the room|print\(2\)/);
    // Sealed for the key the room was made with (the interviewer's own link), so this page can't read it.
    assert.equal(unseal(roomKeyText, store.sealedCode(key)).code.python, 'print(2)\n');
    assert.match((await req('GET', '/')).body, /1 room closed/);
    const found = await req('GET', `/link?u=${encodeURIComponent(`https://pad.example/r/${id}`)}`);
    assert.equal(found.headers.location, `/room/${key}`);
    // Again: still closed. A room with nothing saved or logged: 404.
    assert.equal((await form(`/room/${key}/close`, { sure: '1' })).status, 303);
    assert.equal((await form(`/room/${roomKey('nothing-here')}/close`, { sure: '1' })).status, 404);
    // A room made in a browser: this page never had its key, so its code can't be kept for it.
    const k = newKey();
    const q = await connect(roomOfKey(k));
    assert.equal((await q.next()).t, 'hello');
    const qk = roomKey(roomOfKey(k));
    assert.match((await req('GET', `/room/${qk}`)).body, /Its code is deleted: the room was made in a browser/);
    assert.equal((await form(`/room/${qk}/close`, { sure: '1' })).status, 303);
    assert.equal(await q.closed, CLOSE.ROOM_CLOSED);
    assert.match((await req('GET', `/room/${qk}`)).body, /Its code isn’t kept/);
  } finally {
    admin.close();
    await app.close();
  }
});

// ---------------------------------------------------------------- a page's side

test('a page connecting to a closed room hears so (room-closed) and doesn’t try again', async () => {
  const { app } = await serve();
  try {
    const { id } = app.relay.createRoom({});
    app.relay.closeRoom(id);
    let upgrades = 0;
    app.server.on('upgrade', () => upgrades++);
    const doc = new Y.Doc();
    const awareness = new Awareness(doc);
    const statuses = [];
    const p = new RelayProvider(`ws://127.0.0.1:${app.port}/ws/${id}`, doc, awareness, { params: () => ({ v: PROTOCOL }) });
    p.on('status', (s) => statuses.push(s));
    await until(() => p.status === 'room-closed', 3000, 'room-closed');
    await sleep(1500);
    assert.equal(upgrades, 1);
    assert.deepEqual(statuses, ['connected', 'room-closed']);
    p.destroy();
    awareness.destroy();
  } finally {
    await app.close();
  }
});

test('a page in a room holds a Web Lock, so Chrome doesn’t freeze its tab, until it’s done with the room', async () => {
  const held = [];
  const request = async (name, { mode }, whileHeld) => {
    held.push(`${name} (${mode})`);
    await whileHeld({ name, mode });
    held.pop();
  };
  const real = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', { value: { locks: { request } }, configurable: true });
  const { app } = await serve();
  const awareness = new Awareness(new Y.Doc());
  try {
    const { id } = app.relay.createRoom({});
    const p = new RelayProvider(`ws://127.0.0.1:${app.port}/ws/${id}`, awareness.doc, awareness, { params: () => ({ v: PROTOCOL }) });
    await until(() => p.status === 'connected', 3000, 'connected');
    assert.deepEqual(held, [`${ROOM_LOCK} (shared)`]); // shared: several tabs may be in rooms
    p.destroy();
    await until(() => held.length === 0, 1000, 'the lock let go');
  } finally {
    if (real) Object.defineProperty(globalThis, 'navigator', real);
    else delete globalThis.navigator;
    awareness.destroy();
    await app.close();
  }
});
