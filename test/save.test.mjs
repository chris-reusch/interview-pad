// Saving rooms' code: the stores, the relay's generations and saves over real sockets, the read-only
// page, and the page's side of it (saving.js with provider.js, no browser) against a real server.
//   node --test test/save.test.mjs

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import * as Y from 'yjs';
import { WebSocket, WebSocketServer } from 'ws';
import { Awareness } from 'y-protocols/awareness';
import { startServer } from '../server/server.mjs';
import { MemoryStore, SqliteStore, roomKey, rowBytes } from '../server/store.mjs';
import { startAdmin } from '../server/admin.mjs';
import { Relay, CLOSE } from '../server/relay.mjs';
import { PROTOCOL, GEN_RE, MAX_CODE_CHARS, ROOM_KEY_RE, DEFAULT_CLOSE_AFTER_MIN, codeHash, roomOfKey } from '../web/src/schema.js';

// The page's modules expect a browser; these are the parts of one they use.
globalThis.window = new EventTarget();
globalThis.WebSocket = WebSocket;
const { RelayProvider } = await import('../web/src/provider.js');
const { codeState, parseCopy, formatCopy, RoomSaving } = await import('../web/src/saving.js');
const { LANGS } = await import('../web/src/langs.js');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(what, ms = 5000, label = 'condition') {
  const end = Date.now() + ms;
  while (!what()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${label}`);
    await sleep(20);
  }
}

let tmp;
let pub;
let store;
let app;
let host;

before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'interview-pad-save-'));
  pub = path.join(tmp, 'public');
  fs.mkdirSync(pub);
  fs.writeFileSync(path.join(pub, 'index.html'), '<!doctype html><title>t</title>');
  store = new MemoryStore();
  app = await startServer({ port: 0, publicDir: pub, store, connectBurst: 1000, relay: { writeEveryMs: 50, newRoomsPerHour: 1000 } });
  host = `127.0.0.1:${app.port}`;
});

const browsers = new Set(); // the page tests' browsers, closed at the end even if a test failed

after(async () => {
  for (const b of browsers) await b.close();
  await app.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

// ---------------------------------------------------------------- the stores

const row = (name, at, code = {}) => ({
  id: roomKey(name),
  lang: 'python',
  code: { python: null, javascript: null, rust: null, cpp: null, ...code },
  at,
  gen: 'abcdefghijkm',
  sv: new Uint8Array([1, 2, 3]),
});

for (const kind of ['MemoryStore', 'SqliteStore']) {
  test(`${kind}: rows, sizes, search, paging, expiry`, async () => {
    const s = kind === 'MemoryStore' ? new MemoryStore() : await SqliteStore.open(path.join(tmp, 'a.db'));
    try {
      assert.equal(s.get(roomKey('nope')), null);
      s.put(row('r1', 1000, { python: 'print("héllo")' }));
      s.put(row('r2', 3000, { rust: 'fn main() { let p = "100%_done"; }' }));
      s.put(row('r3', 2000, { javascript: 'console.log(1)' }));
      const r1 = s.get(roomKey('r1'));
      assert.deepEqual(r1.code, { python: 'print("héllo")', javascript: null, rust: null, cpp: null });
      assert.deepEqual([...r1.sv], [1, 2, 3]);
      assert.equal(r1.at, 1000);
      assert.equal(r1.gen, 'abcdefghijkm');
      s.put({ ...r1, code: { ...r1.code, python: 'print(2)' }, at: 4000 }); // the same room again
      assert.equal(s.get(roomKey('r1')).code.python, 'print(2)');

      const { rooms, bytes } = s.stats();
      assert.equal(rooms, 3);
      assert.equal(bytes, ['r1', 'r2', 'r3'].reduce((n, r) => n + rowBytes(s.get(roomKey(r))), 0));

      const all = s.list();
      assert.equal(all.total, 3);
      assert.deepEqual(all.rows.map((r) => r.id), [roomKey('r1'), roomKey('r2'), roomKey('r3')]); // newest first
      assert.deepEqual(all.rows[1].chars, { python: null, javascript: null, rust: 34, cpp: null });
      assert.deepEqual(s.list({ limit: 1, offset: 1 }).rows.map((r) => r.id), [roomKey('r2')]);
      // search: % and _ are plain characters, and ASCII case doesn't matter
      assert.deepEqual(s.list({ q: '100%_' }).rows.map((r) => r.id), [roomKey('r2')]);
      assert.equal(s.list({ q: '%' }).total, 1);
      assert.equal(s.list({ q: '_' }).total, 1);
      assert.equal(s.list({ q: 'CONSOLE' }).total, 1);
      assert.equal(s.list({ q: 'nothing like it' }).total, 0);

      s.touch(roomKey('r3'), 5000);
      assert.equal(s.expire(3500), 1); // r2, last used at 3000
      assert.equal(s.get(roomKey('r2')), null);
      assert.equal(s.stats().rooms, 2);
    } finally {
      s.close();
    }
  });

  test(`${kind}: who opened each room, capped, entries of unsaved rooms and old ones going first`, async () => {
    const opts = { maxVisits: 10, maxVisitsPerRoom: 4 };
    const s = kind === 'MemoryStore' ? new MemoryStore(opts) : await SqliteStore.open(path.join(tmp, 'v.db'), opts);
    try {
      const k = roomKey('v1');
      s.put(row('v1', 1000, { python: 'x' }));
      s.visit(k, '203.0.113.7', 'UA one', 1000);
      s.visit(k, '203.0.113.7', 'UA two\nsecond line', 2000);
      s.visit(k, '2001:db8::1', 'v6', 1500);
      let vs = s.visits(k);
      assert.deepEqual(vs.map((v) => [v.ip, v.n, v.first, v.last]), [['203.0.113.7', 2, 1000, 2000], ['2001:db8::1', 1, 1500, 1500]]);
      assert.equal(vs[0].ua, 'UA two second line'); // the latest one, without control characters
      assert.equal(s.list().rows[0].people, 2);
      assert.equal(s.stats().visits, 2);
      assert.deepEqual(s.visits(roomKey('never')), []);

      // At most maxVisitsPerRoom addresses per room: the ones seen longest ago go.
      for (let i = 0; i < 4; i++) s.visit(k, `198.51.100.${i}`, '', 3000 + i);
      assert.deepEqual(s.visits(k).map((v) => v.ip), ['198.51.100.3', '198.51.100.2', '198.51.100.1', '198.51.100.0']);

      // At most maxVisits in all: past that a tenth goes, from rooms with no saved code first.
      for (let i = 0; i < 6; i++) s.visit(roomKey(`unsaved-${i}`), '192.0.2.1', '', 4000 + i);
      assert.equal(s.stats().visits, 10);
      s.visit(roomKey('unsaved-6'), '192.0.2.1', '', 5000);
      assert.equal(s.stats().visits, 10);
      assert.deepEqual(s.visits(roomKey('unsaved-0')), []); // the oldest entry of a room with no code
      assert.equal(s.visits(k).length, 4); // the saved room's stay, older as they are
      assert.deepEqual(s.recentVisits(2).map((v) => [v.room, v.ip, v.last]), [[roomKey('unsaved-6'), '192.0.2.1', 5000], [roomKey('unsaved-5'), '192.0.2.1', 4005]]);

      // Expiry takes the visits from before then too.
      assert.equal(s.expire(4003), 1);
      assert.deepEqual(s.visits(k), []);
      assert.equal(s.stats().visits, 4);
    } finally {
      s.close();
    }
  });

  test(`${kind}: rooms' names and templates`, async () => {
    const s = kind === 'MemoryStore' ? new MemoryStore() : await SqliteStore.open(path.join(tmp, 'n.db'));
    try {
      const k = roomKey('named');
      s.put(row('named', 1000, { python: 'print(1)' }));
      s.put(row('other', 2000, { python: 'print(2)' }));
      assert.equal(s.nameOf(k), null);
      s.setName(k, 'Alex, backend', 1000);
      assert.equal(s.nameOf(k), 'Alex, backend');
      assert.deepEqual(s.list().rows.map((r) => r.name), [null, 'Alex, backend']);
      assert.deepEqual(s.list({ q: 'ALEX' }).rows.map((r) => r.id), [k]); // search finds names too
      assert.equal(s.list({ q: 'alex' }).total, 1);
      s.visit(k, '203.0.113.1', '', 1500);
      assert.equal(s.recentVisits(1)[0].name, 'Alex, backend');
      s.setName(roomKey('never-saved'), 'Just a name', 1000);
      s.setName(roomKey('gone-soon'), 'x', 1000);
      s.setName(roomKey('gone-soon'), '', 1000); // an empty name takes it away
      assert.equal(s.nameOf(roomKey('gone-soon')), null);
      // Expiry: a name goes with its room's code, or on its own once old, if the room has no code.
      s.expire(1500);
      assert.equal(s.nameOf(k), null);
      assert.equal(s.nameOf(roomKey('never-saved')), null);

      const a = s.putTemplate({ name: 'two sum', lang: 'python', code: { python: 'def f(): pass\n', rust: '' }, at: 1 });
      const b = s.putTemplate({ name: 'Arrays', lang: 'rust', code: { rust: 'fn main() {}' }, at: 2 });
      assert.deepEqual(s.templates().map((t) => t.name), ['Arrays', 'two sum']); // by name, any case
      assert.deepEqual(s.template(a).code, { python: 'def f(): pass\n', javascript: null, rust: null, cpp: null });
      assert.deepEqual(s.templates()[1].chars, { python: 14, javascript: null, rust: null, cpp: null });
      assert.equal(s.putTemplate({ id: a, name: 'Two sum', lang: 'javascript', code: { javascript: 'f()' }, at: 3 }), a);
      assert.deepEqual(s.template(a), { id: a, name: 'Two sum', lang: 'javascript', at: 3, code: { python: null, javascript: 'f()', rust: null, cpp: null } });
      assert.equal(s.deleteTemplate(b), true);
      assert.equal(s.deleteTemplate(b), false);
      assert.equal(s.template(b), null);
      assert.equal(s.template(9999), null);
    } finally {
      s.close();
    }
  });
}

test('SqliteStore: rows outlive a restart, and the file holds no room ids', async () => {
  const file = path.join(tmp, 'b.db');
  let s = await SqliteStore.open(file);
  s.put(row('secret-room-id', 123, { python: 'x = 1' }));
  s.close();
  s = await SqliteStore.open(file);
  assert.equal(s.get(roomKey('secret-room-id')).code.python, 'x = 1');
  s.close();
  assert.ok(!fs.readFileSync(file).includes('secret-room-id'));
});

test('SqliteStore: a file from before C++ gets its cpp columns and keeps its rows', async () => {
  const file = path.join(tmp, 'before-cpp.db');
  const { DatabaseSync } = await import('node:sqlite');
  const old = new DatabaseSync(file);
  // The three tables with code, as they were before C++.
  old.exec(`
    CREATE TABLE pads (id TEXT PRIMARY KEY, lang TEXT NOT NULL, python TEXT, javascript TEXT, rust TEXT,
      at INTEGER NOT NULL, gen TEXT NOT NULL, sv BLOB NOT NULL) WITHOUT ROWID;
    CREATE TABLE templates (id INTEGER PRIMARY KEY, name TEXT NOT NULL, lang TEXT NOT NULL,
      python TEXT, javascript TEXT, rust TEXT, at INTEGER NOT NULL);
    CREATE TABLE link_templates (id TEXT PRIMARY KEY, name TEXT NOT NULL, lang TEXT NOT NULL,
      python TEXT, javascript TEXT, rust TEXT, rev INTEGER NOT NULL, made INTEGER NOT NULL, at INTEGER NOT NULL) WITHOUT ROWID;
  `);
  old.prepare('INSERT INTO pads VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(roomKey('old-room'), 'rust', null, null, 'fn main() {}', 5, 'abcdefghijkm', new Uint8Array([1]));
  old.prepare('INSERT INTO templates VALUES (?, ?, ?, ?, ?, ?, ?)').run(1, 'Old', 'python', 'x = 1', null, null, 6);
  old.prepare('INSERT INTO link_templates VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run('k'.repeat(43), 'Linked', 'javascript', null, 'f()', null, 1, 7, 7);
  old.close();

  const s = await SqliteStore.open(file);
  for (const table of ['pads', 'templates', 'link_templates'])
    assert.ok(s.db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === 'cpp'), `${table} has a cpp column`);
  assert.deepEqual(s.get(roomKey('old-room')).code, { python: null, javascript: null, rust: 'fn main() {}', cpp: null });
  assert.deepEqual(s.template(1).code, { python: 'x = 1', javascript: null, rust: null, cpp: null });
  assert.deepEqual(s.linkTemplate('k'.repeat(43)).code, { python: null, javascript: 'f()', rust: null, cpp: null });
  // C++ code goes in and out, and counts in the listings.
  s.put(row('new-room', 8, { cpp: 'int main() {}' }));
  assert.equal(s.get(roomKey('new-room')).code.cpp, 'int main() {}');
  assert.equal(s.list({ q: 'int main' }).rows[0].chars.cpp, 13);
  s.close();
  // A second open finds nothing to add.
  (await SqliteStore.open(file)).close();
});

// ---------------------------------------------------------------- the relay, at the protocol level

/** A socket to a room, with `query` as the page would send it. next() takes the oldest message. */
function connect(room, query = {}, server = host, headers = {}) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://${server}/ws/${room}?${new URLSearchParams({ v: PROTOCOL, ...query })}`, { headers });
    const inbox = [];
    const waiting = [];
    ws.on('message', (data, isBinary) => {
      if (isBinary) return; // only the relay's own messages matter here
      const msg = JSON.parse(data.toString());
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
}

const leave = async (...sockets) => {
  for (const ws of sockets) ws.close();
  await Promise.all(sockets.map((ws) => ws.closed));
  await sleep(30);
};

/** A document with some code in it, as a browser would have. */
function docWith(code, lang = 'python') {
  const d = new Y.Doc();
  for (const [id, text] of Object.entries(code)) d.getText(LANGS[id].key).insert(0, text);
  d.getMap('pad').set('lang', lang);
  return d;
}

const saveMsg = (gen, doc, over = {}) => {
  const st = codeState(doc);
  return JSON.stringify({ t: 'save', gen, sv: Buffer.from(Y.encodeStateVector(doc)).toString('base64'), lang: st.lang, code: st.code, ...over });
};
/** What a page with this copy of a room connects with. */
const brings = (gen, doc) => ({ local: '1', ...(gen ? { gen } : {}), sv: Buffer.from(Y.encodeStateVector(doc)).toString('base64url') });
const fromRestore = (hello) => {
  const d = new Y.Doc();
  Y.applyUpdate(d, Buffer.from(hello.restore, 'base64'));
  return d;
};

test('a save is kept as text under a hash of the room id, and the room starts again from it', async () => {
  const a = await connect('save-room-1');
  const ha = await a.next();
  const doc = docWith({ python: 'print("saved")', rust: 'fn main() {}' });
  a.send(saveMsg(ha.gen, doc));
  const saved = await a.next();
  assert.deepEqual(saved, { t: 'saved', sv: Buffer.from(Y.encodeStateVector(doc)).toString('base64'), h: codeHash(codeState(doc)) });
  await leave(a);

  const r = store.get(roomKey('save-room-1'));
  assert.deepEqual(r.code, { python: 'print("saved")', javascript: null, rust: 'fn main() {}', cpp: null });
  assert.equal(r.lang, 'python');
  assert.equal(r.gen, ha.gen);

  // Someone with no copy of the room opens it: a new generation, started from the saved code.
  const b = await connect('save-room-1');
  const hb = await b.next();
  assert.match(hb.gen, GEN_RE);
  assert.notEqual(hb.gen, ha.gen);
  assert.equal(hb.keep, false);
  assert.deepEqual(hb.saved, { sv: hb.saved.sv, h: saved.h });
  const back = fromRestore(hb);
  assert.deepEqual(codeState(back), codeState(doc));
  assert.equal(store.get(roomKey('save-room-1')).gen, hb.gen);
  // Whoever else comes in while it's open takes it from b: no restore for them.
  const c = await connect('save-room-1');
  const hc = await c.next();
  assert.equal(hc.gen, hb.gen);
  assert.equal(hc.restore, undefined);
  await leave(b, c);
});

test('the first one back keeps its copy only if it is of the saved generation and has everything saved', async () => {
  const a = await connect('save-room-2');
  const { gen } = await a.next();
  const early = docWith({ python: 'x = 1\n' });
  a.send(saveMsg(gen, early));
  await a.next();
  const later = new Y.Doc();
  Y.applyUpdate(later, Y.encodeStateAsUpdate(early));
  later.getText('code.py').insert(6, 'y = 2\n');
  a.send(saveMsg(gen, later));
  await a.next();
  await leave(a);

  // A copy from before the last save is behind: the room starts again from the saved code.
  const behind = await connect('save-room-2', brings(gen, early));
  const hb = await behind.next();
  assert.equal(hb.keep, false);
  assert.notEqual(hb.gen, gen);
  assert.equal(codeState(fromRestore(hb)).code.python, 'x = 1\ny = 2\n');
  await leave(behind);

  // A copy of the generation now saved, with everything in it, carries on.
  const { gen: gen2 } = hb;
  const copy = fromRestore(hb);
  copy.getText('code.py').insert(0, '# offline edit\n');
  const back = await connect('save-room-2', brings(gen2, copy));
  const hk = await back.next();
  assert.equal(hk.keep, true);
  assert.equal(hk.gen, gen2);
  assert.equal(hk.restore, undefined);
  // A copy of an older generation can't join it (it would hold the code twice): it starts empty.
  const old = await connect('save-room-2', brings(gen, later));
  assert.equal((await old.next()).keep, false);
  // ...and one that sent no state vector (too long for the address) can't be kept either.
  await leave(back, old);
  const nosv = await connect('save-room-2', { local: '1', gen: gen2 });
  const hn = await nosv.next();
  assert.equal(hn.keep, false);
  assert.ok(hn.restore);
  await leave(nosv);
});

test('two stale copies arriving together: the first decides, the second takes the room from it', async () => {
  const a = await connect('save-room-3');
  const { gen } = await a.next();
  const d1 = docWith({ javascript: 'let a = 1;' }, 'javascript');
  const d2 = new Y.Doc();
  Y.applyUpdate(d2, Y.encodeStateAsUpdate(d1));
  d2.getText('code.js').insert(10, ' let b = 2;');
  a.send(saveMsg(gen, d1));
  await a.next();
  a.send(saveMsg(gen, d2));
  await a.next();
  await leave(a);
  const [x, y] = await Promise.all([connect('save-room-3', brings(gen, d1)), connect('save-room-3', brings(gen, d1))]);
  const [hx, hy] = await Promise.all([x.next(), y.next()]);
  const [first, second] = hx.peers.length === 0 ? [hx, hy] : [hy, hx];
  assert.equal(first.keep, false);
  assert.ok(first.restore);
  assert.equal(second.keep, false);
  assert.equal(second.restore, undefined);
  assert.equal(second.gen, first.gen);
  await leave(x, y);
});

test('when nobody there has the room’s document, everyone is sent to connect again, and the first one back gets the saved code', async () => {
  const app = await startServer({ port: 0, publicDir: pub, store: new MemoryStore(), relay: { writeEveryMs: 50, answerMs: 150 } });
  const server = `127.0.0.1:${app.port}`;
  const nothing = (ws) => assert.rejects(ws.next(300), /no message/);
  try {
    const a = await connect('nodoc-room', {}, server);
    const { gen } = await a.next();
    const doc = docWith({ python: 'x = 1\n' });
    a.send(saveMsg(gen, doc));
    await a.next();
    const b = await connect('nodoc-room', {}, server);
    const hb = await b.next();
    assert.equal(hb.restore, undefined); // a has the document
    assert.equal((await a.next()).t, 'join');

    // b hasn't got it. a says it has it: nothing happens (it's on its way).
    b.send('{"t":"nodoc"}');
    assert.deepEqual(await a.next(), { t: 'who' });
    a.send('{"t":"have"}');
    await nothing(b);
    assert.equal(a.readyState + b.readyState, 2 * WebSocket.OPEN);

    // Asked again, a says nothing, as a laptop asleep or a tab frozen in the background would.
    const c = await connect('nodoc-room', {}, server);
    await c.next();
    b.send('{"t":"nodoc"}');
    c.send('{"t":"nodoc"}'); // one question at a time
    assert.equal((await a.next()).t, 'join');
    assert.deepEqual(await a.next(), { t: 'who' });
    assert.deepEqual(await Promise.all([a.closed, b.closed, c.closed]), [CLOSE.AGAIN, CLOSE.AGAIN, CLOSE.AGAIN]);
    await until(() => app.relay.stats().connections === 0, 2000, 'everyone gone');
    assert.equal(app.relay.stats().rooms, 0);

    // The first one back opens the room. With nobody else in it there's nobody to ask.
    const b2 = await connect('nodoc-room', {}, server);
    const h2 = await b2.next();
    assert.equal(codeState(fromRestore(h2)).code.python, 'x = 1\n');
    assert.notEqual(h2.gen, gen);
    b2.send('{"t":"nodoc"}');
    assert.equal(await b2.closed, CLOSE.AGAIN);
    // A page with everything that was saved carries on with its own copy, as after any lost connection.
    const row = app.relay.store.get(roomKey('nodoc-room'));
    const a2 = await connect('nodoc-room', brings(row.gen, fromRestore(h2)), server);
    assert.equal((await a2.next()).keep, true);
    await leave(a2);
  } finally {
    await app.close();
  }
});

test('copies from pages older than generations come in only while the room has nothing saved', async () => {
  const legacy = docWith({ python: 'print("from before")' });
  // Nobody here, nothing saved: the copy is the room.
  const a = await connect('save-room-4', brings(null, legacy));
  const ha = await a.next();
  assert.equal(ha.keep, true);
  assert.match(ha.gen, GEN_RE);
  // Someone with no copy opened a room first; another such copy still comes in.
  const n = await connect('save-room-5');
  await n.next();
  const l = await connect('save-room-5', brings(null, legacy));
  assert.equal((await l.next()).keep, true);
  // ...but a copy of another generation doesn't.
  const g = await connect('save-room-5', brings('zzzzzzzzzzzz', legacy));
  assert.equal((await g.next()).keep, false);
  await leave(n, l, g);
  // Once the room has saved code, the saved code wins.
  a.send(saveMsg(ha.gen, legacy));
  await a.next();
  await leave(a);
  const again = await connect('save-room-4', brings(null, legacy));
  const hg = await again.next();
  assert.equal(hg.keep, false);
  assert.ok(hg.restore);
  await leave(again);
});

test('each connection to a room is logged under its hash, with the address and browser; saves are counted', async () => {
  const k = roomKey('visit-room-1');
  const before = { ...app.relay.saves };
  const ua = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36';
  const a = await connect('visit-room-1', {}, host, { 'User-Agent': ua });
  const ha = await a.next();
  const doc = docWith({ python: 'print(1)' });
  a.send(saveMsg(ha.gen, doc));
  assert.equal((await a.next()).t, 'saved');
  a.send(saveMsg(ha.gen, doc, { lang: 'cobol' }));
  assert.deepEqual(await a.next(), { t: 'unsaved', why: 'bad' });
  await leave(a);
  let vs = store.visits(k);
  assert.equal(vs.length, 1);
  assert.equal(vs[0].ip, '127.0.0.1');
  assert.equal(vs[0].ua, ua);
  assert.equal(vs[0].n, 1);

  const b = await connect('visit-room-1');
  await b.next();
  await leave(b);
  vs = store.visits(k);
  assert.deepEqual([vs.length, vs[0].n], [1, 2]); // the same address again
  assert.ok(vs[0].last >= vs[0].first);
  assert.equal(app.relay.saves.ok, before.ok + 1);
  assert.equal(app.relay.saves.bad, before.bad + 1);

  // A page that's out of date is turned away before it joins: not a visit.
  const old = new WebSocket(`ws://${host}/ws/visit-room-2`);
  await new Promise((r) => old.on('close', r));
  assert.deepEqual(store.visits(roomKey('visit-room-2')), []);
});

test('a room made on the private page starts from its template, and has its name', async () => {
  const { id, key } = app.relay.createRoom({ lang: 'rust', code: { rust: 'fn main() { println!("t"); }\n', python: '' }, name: 'Template test' });
  assert.match(id, /^[a-z2-9]{12}$/);
  assert.match(key, ROOM_KEY_RE);
  assert.equal(roomOfKey(key), id); // the key that closes it
  assert.equal(store.nameOf(roomKey(id)), 'Template test');
  const a = await connect(id);
  const h = await a.next();
  assert.equal(h.keep, false);
  const d = fromRestore(h);
  assert.equal(d.getText(LANGS.rust.key).toString(), 'fn main() { println!("t"); }\n');
  assert.equal(d.getText(LANGS.python.key).toString(), '');
  assert.equal(d.getMap('pad').get('lang'), 'rust');
  await leave(a);
  // A template with code in all three languages: the room has all three.
  const all = { python: 'print("py")\n', javascript: 'console.log("js");\n', rust: 'fn main() {}\n' };
  const b = await connect(app.relay.createRoom({ lang: 'javascript', code: all }).id);
  const d3 = fromRestore(await b.next());
  for (const [l, text] of Object.entries(all)) assert.equal(d3.getText(LANGS[l].key).toString(), text, l);
  assert.equal(d3.getMap('pad').get('lang'), 'javascript');
  await leave(b);
  assert.throws(() => app.relay.createRoom({ code: { python: 'x'.repeat(MAX_CODE_CHARS + 1) } }), /too-big/);
});

test('saves only move forward, and odd ones are turned down', async () => {
  const a = await connect('save-room-6');
  const { gen } = await a.next();
  const b = await connect('save-room-6');
  await b.next();
  await a.next(); // b joined
  const da = docWith({ python: 'a = 1' });
  a.send(saveMsg(gen, da));
  assert.equal((await a.next()).t, 'saved');
  assert.equal((await b.next()).t, 'saved'); // everyone hears of it
  // b hasn't seen a's edits: its save would take them back out.
  const db = docWith({ python: 'b = 2' });
  b.send(saveMsg(gen, db));
  assert.deepEqual(await b.next(), { t: 'unsaved', why: 'behind' });
  // The same code again: nothing to write, and it says so (to the saver only).
  a.send(saveMsg(gen, da));
  assert.equal((await a.next()).t, 'saved');

  const turnedDown = [
    [{ gen: 'zzzzzzzzzzzz' }, 'gen'],
    [{ lang: 'cobol' }, 'bad'],
    [{ code: 'print(1)' }, 'bad'],
    [{ code: { python: 5 } }, 'bad'],
    [{ sv: 'not a state vector!' }, 'bad'],
    [{ sv: 'x'.repeat(70_000) }, 'bad'],
    [{ code: { python: 'x'.repeat(MAX_CODE_CHARS + 1) } }, 'too-big'],
  ];
  for (const [over, why] of turnedDown) {
    a.send(saveMsg(gen, da, over));
    assert.deepEqual(await a.next(), { t: 'unsaved', why }, JSON.stringify(over).slice(0, 80));
  }
  // Exactly the limit is fine.
  const big = new Y.Doc();
  Y.applyUpdate(big, Y.encodeStateAsUpdate(da));
  big.getText('code.py').delete(0, big.getText('code.py').length);
  big.getText('code.py').insert(0, 'x'.repeat(MAX_CODE_CHARS));
  a.send(saveMsg(gen, big));
  assert.equal((await a.next()).t, 'saved');
  await leave(a, b);
});

test('a full store turns down saves that would grow it, and one address only saves so many new rooms', async () => {
  const s = new MemoryStore();
  const small = await startServer({ port: 0, publicDir: pub, store: s, relay: { maxBytes: 3000, newRoomsPerHour: 2 } });
  const at = `127.0.0.1:${small.port}`;
  try {
    const save = async (room, text) => {
      const ws = await connect(room, {}, at);
      const hello = await ws.next();
      const d = hello.restore ? fromRestore(hello) : new Y.Doc();
      d.getText('code.py').delete(0, d.getText('code.py').length);
      d.getText('code.py').insert(0, text);
      ws.send(saveMsg(hello.gen, d));
      const answer = await ws.next();
      await leave(ws);
      return answer.t === 'saved' ? 'saved' : answer.why;
    };
    assert.equal(await save('full-room-1', 'x'.repeat(2000)), 'saved');
    assert.equal(await save('full-room-2', 'y'.repeat(1500)), 'full'); // would pass 3000 bytes
    assert.equal(s.get(roomKey('full-room-2')), null);
    assert.equal(await save('full-room-1', 'x'.repeat(100)), 'saved'); // shrinking is always fine
    assert.equal(await save('full-room-3', 'z'), 'saved'); // the second new room this hour
    assert.equal(await save('full-room-4', 'w'), 'quota'); // the third
    assert.equal(await save('full-room-1', 'x'), 'saved'); // rooms already saved don't count
  } finally {
    await small.close();
  }
});

test('rows are written at most every writeEveryMs, and when the room empties', async () => {
  const s = new MemoryStore();
  let puts = 0;
  const put = s.put.bind(s);
  s.put = (r) => (puts++, put(r));
  const slow = await startServer({ port: 0, publicDir: pub, store: s, relay: { writeEveryMs: 60_000 } });
  const at = `127.0.0.1:${slow.port}`;
  try {
    const ws = await connect('write-room', {}, at);
    const { gen } = await ws.next();
    const d = docWith({ python: 'v = 1' });
    ws.send(saveMsg(gen, d));
    await ws.next();
    assert.equal(puts, 1); // the first goes straight away
    for (let i = 2; i <= 4; i++) {
      d.getText('code.py').insert(d.getText('code.py').length, `\nv = ${i}`);
      ws.send(saveMsg(gen, d));
      await ws.next();
    }
    assert.equal(puts, 1); // the others wait
    await leave(ws);
    assert.equal(puts, 2); // the newest is written when the last one leaves
    assert.match(s.get(roomKey('write-room')).code.python, /v = 4$/);
  } finally {
    await slow.close();
  }
});

test('rooms nobody used for ttlDays are deleted, open ones too (they are saved again on the next edit)', async () => {
  const a = await connect('expire-room-1');
  const ha = await a.next();
  const d = docWith({ python: 'old' });
  a.send(saveMsg(ha.gen, d));
  await a.next();
  const b = await connect('expire-room-2');
  const hb = await b.next();
  b.send(saveMsg(hb.gen, docWith({ python: 'also old' })));
  await b.next();
  await leave(b);
  await sleep(60);
  const later = Date.now() + 91 * 86_400_000;
  assert.ok(app.relay.expire(later) >= 2);
  assert.equal(store.get(roomKey('expire-room-1')), null);
  assert.equal(store.get(roomKey('expire-room-2')), null);
  // The open room carries on: its next save is a new row, not a write that brings back the old one.
  d.getText('code.py').insert(3, ' and new');
  a.send(saveMsg(ha.gen, d));
  assert.equal((await a.next()).t, 'saved');
  await sleep(80);
  assert.equal(store.get(roomKey('expire-room-1')).code.python, 'old and new');
  await leave(a);
});

// ---------------------------------------------------------------- the read-only page

test('the read-only page lists, searches, shows a room, looks up links, escapes, and only reads', async () => {
  const s = new MemoryStore();
  s.put({ ...row('admin-room-1', Date.now(), { python: '<script>alert(1)</script>\nprint("hi")' }) });
  s.put({ ...row('admin-room-2', Date.now() - 1000, { rust: 'fn main() {}' }), lang: 'rust' });
  s.visit(roomKey('admin-room-1'), '203.0.113.9', 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1', Date.now() - 5000);
  s.visit(roomKey('admin-room-3'), '2001:db8::7', '<script>x()</script>', Date.now()); // opened, never typed in
  const server = await startAdmin({ port: 0, store: s, hosts: ['pads.example'] });
  const port = server.address().port;
  const get = (p, headers = {}, method = 'GET') =>
    new Promise((resolve, reject) => {
      http
        .request({ host: '127.0.0.1', port, path: p, method, headers: { Host: `127.0.0.1:${port}`, ...headers } }, (r) => {
          let body = '';
          r.on('data', (c) => (body += c));
          r.on('end', () => resolve({ status: r.statusCode, headers: r.headers, body }));
        })
        .on('error', reject)
        .end();
    });
  try {
    const list = await get('/');
    assert.equal(list.status, 200);
    assert.match(list.headers['content-security-policy'], /^default-src 'none'; style-src 'unsafe-inline'/);
    assert.equal(list.headers['cache-control'], 'no-store');
    assert.match(list.body, /2 rooms/);
    assert.ok(list.body.indexOf(roomKey('admin-room-1').slice(0, 12)) < list.body.indexOf(roomKey('admin-room-2').slice(0, 12)));
    assert.doesNotMatch(list.body, /admin-room/); // it never knew the room ids

    const found = await get('/?q=fn%20main');
    assert.match(found.body, /contains “fn main”: 1/);
    const odd = await get('/?q=%3Cb%3E');
    assert.match(odd.body, /“&lt;b&gt;”/);

    assert.match(list.body, /Visit log: 2 entries/);
    assert.match(list.body, /Latest visits/);
    assert.ok(list.body.indexOf('2001:db8::7') < list.body.indexOf('203.0.113.9')); // newest first
    assert.match(list.body, new RegExp(`/room/${roomKey('admin-room-3')}`)); // a room with no code, by its visit

    const one = await get(`/room/${roomKey('admin-room-1')}`);
    assert.equal(one.status, 200);
    assert.match(one.body, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
    assert.doesNotMatch(one.body, /<script/);
    assert.match(one.body, /Who opened it/);
    assert.match(one.body, /203\.0\.113\.9/);
    assert.match(one.body, /Safari 18, iPhone/);

    const visited = await get(`/room/${roomKey('admin-room-3')}`);
    assert.equal(visited.status, 200);
    assert.match(visited.body, /No saved code/);
    assert.match(visited.body, /2001:db8::7/);
    assert.match(visited.body, /title="&lt;script&gt;x\(\)&lt;\/script&gt;"/);
    assert.doesNotMatch(visited.body, /<script/);
    const byId = await get('/link?u=admin-room-3'); // a bare room id works too
    assert.equal(byId.status, 303);
    assert.equal(byId.headers.location, `/room/${roomKey('admin-room-3')}`);
    assert.equal((await get(`/room/${'0'.repeat(64)}`)).status, 404);
    assert.equal((await get('/room/../../etc/passwd')).status, 404);

    const link = await get(`/link?u=${encodeURIComponent('https://pad.example/r/admin-room-2')}`);
    assert.equal(link.status, 303);
    assert.equal(link.headers.location, `/room/${roomKey('admin-room-2')}`);
    assert.equal((await get(`/link?u=${encodeURIComponent('https://pad.example/r/no-such-room')}`)).status, 404);
    assert.equal((await get('/link?u=nonsense%20here')).status, 400);

    // Only by IP address or a name it was given: a page elsewhere can't reach it through DNS rebinding.
    assert.equal((await get('/', { Host: 'evil.example' })).status, 421);
    assert.equal((await get('/', { Host: 'pads.example:8476' })).status, 200);
    assert.equal((await get('/', { Host: 'PADS.example' })).status, 200);
    for (const method of ['PUT', 'DELETE']) assert.equal((await get('/', {}, method)).status, 405, method);
    assert.equal((await get('/new', {}, 'POST')).status, 403); // no Origin: not from its own form
  } finally {
    server.close();
  }
});

test('the private page: templates, new rooms and names, changed only through its own forms', async () => {
  const s = new MemoryStore();
  const relay = new Relay({ store: s });
  const server = await startAdmin({ port: 0, store: s, relay, hosts: [], publicUrl: 'https://pad.example/' });
  const port = server.address().port;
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
    // Changes come only from its own forms.
    const plain = { 'Content-Type': 'application/x-www-form-urlencoded' };
    assert.equal((await req('POST', '/templates/new', { headers: plain, body: 'name=x' })).status, 403);
    assert.equal((await form('/templates/new', { name: 'x' }, { Origin: 'https://evil.example' })).status, 403);
    assert.equal((await form('/templates/new', { name: 'x' }, { Origin: 'http://evil.example' })).status, 403);
    assert.equal((await req('POST', '/templates/new', { headers: { Origin: origin, 'Content-Type': 'text/plain' }, body: 'name=x' })).status, 415);
    assert.equal(s.templates().length, 0);

    // A template; textareas send CRLF line breaks.
    // Browsers send "Origin: null" on form POSTs from a page with Referrer-Policy: no-referrer.
    assert.equal((await req('GET', '/templates/new')).headers['referrer-policy'], 'same-origin');
    let r = await form('/templates/new', { name: 'Two <sum>', lang: 'rust', rust: 'fn main() {\r\n}\r\n', python: '' });
    assert.equal(r.status, 303);
    const [t] = s.templates();
    assert.equal(r.headers.location, `/templates/${t.id}?saved=1`);
    assert.equal(t.name, 'Two <sum>');
    assert.deepEqual(s.template(t.id).code, { python: null, javascript: null, rust: 'fn main() {\n}\n', cpp: null });
    const shown = await req('GET', `/templates/${t.id}`);
    assert.match(shown.body, /Two &lt;sum&gt;/);
    assert.doesNotMatch(shown.body, /Two <sum>/);
    assert.match((await req('GET', '/templates')).body, /Two &lt;sum&gt;/);
    r = await form(`/templates/${t.id}`, { name: 'Two sum', lang: 'python', python: 'def two_sum(nums, target):\n    pass\n' });
    assert.equal(r.status, 303);
    assert.deepEqual(s.template(t.id), { ...s.template(t.id), name: 'Two sum', lang: 'python', code: { python: 'def two_sum(nums, target):\n    pass\n', javascript: null, rust: null, cpp: null } });
    assert.equal((await form('/templates/new', { name: '   ' })).status, 400);
    assert.equal((await form('/templates/new', { name: 'big', python: 'x'.repeat(MAX_CODE_CHARS + 1) })).status, 400);
    assert.equal((await form('/templates/4242', { name: 'nope' })).status, 404);
    assert.equal(s.templates().length, 1);

    // A room from it: the code saved already, the name kept, and its links shown this once: the one to
    // send, and the interviewer's own, with the room's key after #.
    r = await form('/new', { name: 'Alex, backend', template: String(t.id) });
    assert.equal(r.status, 303);
    const m = /^\/room\/([0-9a-f]{64})\?made=([a-z2-9]{12})&key=([a-z2-9]{24})$/.exec(r.headers.location);
    assert.ok(m, r.headers.location);
    assert.equal(roomKey(m[2]), m[1]);
    assert.equal(roomOfKey(m[3]), m[2]);
    const made = (await req('GET', r.headers.location)).body;
    assert.match(made, new RegExp(`https://pad\\.example/r/${m[2]}<`));
    assert.match(made, new RegExp(`https://pad\\.example/r/${m[2]}#key=${m[3]}<`));
    // A key that isn't the room's shows no link with a key.
    const forged = (await req('GET', `/room/${m[1]}?made=${m[2]}&key=${'a'.repeat(24)}`)).body;
    assert.match(forged, /New room made/);
    assert.doesNotMatch(forged, /#key=/);
    assert.deepEqual(s.get(m[1]).code, { python: 'def two_sum(nums, target):\n    pass\n', javascript: null, rust: null, cpp: null });
    assert.equal(s.get(m[1]).lang, 'python');
    // It closes by itself in two hours, as rooms from the site's templates do (the form's first choice).
    assert.ok(Math.abs(s.sealOf(m[1]).closes - (Date.now() + DEFAULT_CLOSE_AFTER_MIN * 60_000)) < 10_000);
    assert.match(made, /It closes by itself .*\(in (1 h 59 min|2 h)\)<\/span>; your own link can add time/);
    assert.equal(s.nameOf(m[1]), 'Alex, backend');
    assert.match((await req('GET', r.headers.location)).body, new RegExp(`https://pad\\.example/r/${m[2]}`));
    const later = await req('GET', `/room/${m[1]}`);
    assert.match(later.body, /Alex, backend/);
    assert.doesNotMatch(later.body, new RegExp(m[2])); // the link isn't kept anywhere
    assert.doesNotMatch(later.body, new RegExp(m[3])); // nor the key
    assert.doesNotMatch((await req('GET', `/room/${m[1]}?made=abcdefghijkm`)).body, /New room made/);
    assert.match((await req('GET', '/?q=alex')).body, /Alex, backend/);

    // A room with no template: the language picked, starter code.
    r = await form('/new', { name: '', template: '', lang: 'javascript' });
    const blank = /^\/room\/([0-9a-f]{64})\?made=/.exec(r.headers.location)[1];
    assert.deepEqual(s.get(blank).code, { python: null, javascript: null, rust: null, cpp: null });
    assert.equal(s.get(blank).lang, 'javascript');
    // Picked otherwise: never, or another of the choices; nothing else.
    r = await form('/new', { template: '', closeAfter: '0' });
    assert.equal(s.sealOf(/^\/room\/([0-9a-f]{64})\?made=/.exec(r.headers.location)[1]).closes, null);
    r = await form('/new', { template: '', closeAfter: '30' });
    assert.ok(Math.abs(s.sealOf(/^\/room\/([0-9a-f]{64})\?made=/.exec(r.headers.location)[1]).closes - (Date.now() + 30 * 60_000)) < 10_000);
    assert.equal((await form('/new', { template: '', closeAfter: '45' })).status, 400);
    assert.match((await req('GET', '/new')).body, /<option value="120" selected>2 hours<\/option>/);
    assert.equal((await form('/new', { template: '4242' })).status, 404);
    assert.equal((await form('/new', { template: 'x' })).status, 404);

    // Names: given, changed, taken away.
    r = await form(`/room/${blank}/name`, { name: '  Sam \n frontend  ' });
    assert.equal(r.status, 303);
    assert.equal(s.nameOf(blank), 'Sam frontend');
    await form(`/room/${blank}/name`, { name: '' });
    assert.equal(s.nameOf(blank), null);
    const nothing = roomKey('nothing-here');
    assert.equal((await form(`/room/${nothing}/name`, { name: 'Ghost' })).headers.location, `/room/${nothing}`);
    assert.equal((await form(`/room/${nothing}/name`, { name: '' })).headers.location, '/');

    // Deleting a template needs the box ticked, and leaves its rooms alone.
    assert.equal((await form(`/templates/${t.id}/delete`, {})).status, 400);
    r = await form(`/templates/${t.id}/delete`, { sure: '1' });
    assert.equal(r.status, 303);
    assert.equal(s.template(t.id), null);
    assert.equal(s.get(m[1]).code.python, 'def two_sum(nums, target):\n    pass\n');
  } finally {
    server.close();
    relay.close();
  }
});

// ---------------------------------------------------------------- the page's side (saving.js)

/** A browser in a room: a document, its provider and its saving, as main.js wires them. */
function browser(room, { copy = null, lang = null, server = () => host } = {}) {
  const doc = new Y.Doc();
  const awareness = new Awareness(doc);
  const b = { doc, states: [], reloads: 0, saves: 0, hellos: 0 };
  b.saving = new RoomSaving(doc, { copy, lang, onState: (s) => b.states.push(s), reload: () => b.reloads++ });
  b.provider = new RelayProvider(`ws://${server()}/ws/${room}`, doc, awareness, {
    params: () => b.saving.params(),
    yields: () => !b.saving.whole(),
    onHello: (h) => (b.hellos++, b.saving.onHello(h)),
    onControl: (m) => b.saving.onControl(m),
  });
  const send = b.provider.sendControl.bind(b.provider);
  b.provider.sendControl = (msg) => (msg.t === 'save' && b.saves++, send(msg));
  b.saving.attach(b.provider);
  b.code = (id = 'python') => doc.getText(LANGS[id].key).toString();
  b.type = (text, id = 'python') => doc.getText(LANGS[id].key).insert(b.code(id).length, text);
  b.copy = () => parseCopy(formatCopy(b.saving.gen, doc));
  b.close = async () => {
    if (!browsers.delete(b)) return;
    b.provider.destroy();
    awareness.destroy();
    b.saving.stop();
    await sleep(50);
  };
  browsers.add(b);
  return b;
}

test('the page: a new room starts with the starter code, is saved once someone types, and comes back', async () => {
  const a = browser('page-room-1', { lang: 'rust' });
  await until(() => a.saving.settled, 3000, 'hello');
  assert.equal(a.doc.getMap('pad').get('lang'), 'rust');
  assert.equal(a.code('rust'), LANGS.rust.template);
  assert.equal(a.code('python'), LANGS.python.template);
  await sleep(300);
  assert.equal(a.saving.state, ''); // nothing typed: nothing to save
  assert.equal(store.get(roomKey('page-room-1')), null);

  a.type('// mine\n', 'rust');
  await until(() => a.saving.state === 'saved', 4000, 'saved');
  assert.deepEqual(a.states.slice(-2), ['saving', 'saved']);
  await sleep(80);
  const r = store.get(roomKey('page-room-1'));
  assert.deepEqual(r.code, { python: null, javascript: null, rust: LANGS.rust.template + '// mine\n', cpp: null });
  assert.equal(r.lang, 'rust');

  // Someone with no copy joins and takes the room from a.
  const b = browser('page-room-1');
  await until(() => b.code('rust') === a.code('rust'), 3000, 'sync');
  await until(() => b.saving.state === 'saved', 3000, 'b saved');
  assert.deepEqual(b.states, ['saved']); // no "Saving…" while the room arrived
  assert.equal(b.saves, 0);
  const aCopy = a.copy();
  await a.close();
  await b.close();
  await until(() => app.relay.stats().rooms === 0, 3000, 'everyone gone');

  // Everyone gone. A browser with no copy brings the room back from the saved code.
  const c = browser('page-room-1');
  await until(() => c.saving.settled, 3000, 'c hello');
  assert.equal(c.code('rust'), LANGS.rust.template + '// mine\n');
  assert.equal(c.doc.getMap('pad').get('lang'), 'rust');
  assert.equal(c.code('python'), ''); // seeded when someone switches to it (main.js)
  await until(() => c.saving.state === 'saved', 2000, 'c saved');
  assert.notEqual(c.saving.gen, aCopy.gen);

  // a comes back with its copy of the old generation while c is in: it takes c's, the code once.
  const a2 = browser('page-room-1', { copy: aCopy });
  await until(() => a2.saving.settled && a2.code('rust') === c.code('rust'), 3000, 'a2 sync');
  await sleep(200);
  assert.equal(a2.code('rust'), LANGS.rust.template + '// mine\n');
  assert.equal(a2.saving.gen, c.saving.gen);
  assert.equal(a2.reloads + c.reloads, 0);
  await a2.close();
  await c.close();
});

test('the page: edits that never reached the server are saved when their browser comes back', async () => {
  const a = browser('page-room-2');
  await until(() => a.saving.settled, 3000, 'hello');
  a.type('x = 1\n');
  await until(() => a.saving.state === 'saved', 4000, 'saved');
  a.type('y = 2\n');
  const copy = a.copy(); // closed before its next save
  await a.close();
  assert.doesNotMatch(store.get(roomKey('page-room-2')).code.python, /y = 2/);

  const back = browser('page-room-2', { copy });
  await until(() => back.saving.settled, 3000, 'hello again');
  assert.equal(back.saving.gen, copy.gen); // kept
  await until(() => back.saving.state === 'saved', 4000, 'saved again');
  await sleep(80);
  assert.match(store.get(roomKey('page-room-2')).code.python, /x = 1\ny = 2\n$/);
  await back.close();
});

test('the page: a copy from a page older than generations comes in and is saved, with no more typing', async () => {
  // What those pages kept in localStorage: just the room's Yjs update, in base64.
  const old = new Y.Doc();
  const rust = 'fn main() {\n    println!("from before");\n}\n';
  old.getText(LANGS.python.key).insert(0, LANGS.python.template);
  old.getText(LANGS.rust.key).insert(0, rust);
  old.getMap('pad').set('lang', 'rust');
  const copy = parseCopy(Buffer.from(Y.encodeStateAsUpdate(old)).toString('base64'));
  assert.equal(copy.gen, null);

  const a = browser('page-room-legacy', { copy });
  await until(() => a.saving.settled, 3000, 'hello');
  assert.equal(a.code('rust'), rust);
  await until(() => a.saving.state === 'saved', 4000, 'saved');
  await sleep(80);
  const r = store.get(roomKey('page-room-legacy'));
  assert.equal(r.lang, 'rust');
  assert.deepEqual(r.code, { python: null, javascript: null, rust, cpp: null });
  await a.close();
});

test('the page: a server that takes each connection and closes it at once is asked less and less often', async () => {
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise((r) => wss.once('listening', r));
  let n = 0;
  wss.on('connection', (ws) => {
    n++;
    ws.close(1013, 'busy');
  });
  const doc = new Y.Doc();
  const awareness = new Awareness(doc);
  const p = new RelayProvider(`ws://127.0.0.1:${wss.address().port}/ws/x`, doc, awareness);
  await sleep(3400);
  p.destroy();
  awareness.destroy();
  await new Promise((r) => wss.close(r));
  // Waits of 0.5-1 s, then 1-1.5 s, then 2-2.5 s: three connections in 3.4 s, not one every 0.5-1 s.
  assert.ok(n >= 2 && n <= 3, `${n} connections in 3.4 s`);
});

test('the page: people who are there but don’t answer hold nobody up', async () => {
  const a = browser('page-room-6');
  await until(() => a.saving.settled, 3000, 'hello');
  a.type('x = 1\n');
  await until(() => a.saving.state === 'saved', 4000, 'saved');
  const old = a.copy();
  a.type('y = 2\n');
  await until(() => a.saving.state === 'saving', 2000, 'saving');
  await until(() => a.saving.state === 'saved', 4000, 'saved again');
  const code = a.code();

  // a's page is frozen: its browser still answers the server's pings, but the page does nothing until it thaws.
  const missed = [];
  for (const on of ['onmessage', 'onclose']) {
    const handler = a.provider.ws[on];
    a.provider.ws[on] = (ev) => missed.push(() => handler(ev));
  }
  const b = browser('page-room-6');
  const c = browser('page-room-6', { copy: old }); // here before, with part of the code
  await until(() => b.hellos && c.hellos, 3000, 'hellos');
  await sleep(1000);
  assert.ok(!b.saving.settled && !c.saving.settled); // so nobody types into a document that isn't the room's
  assert.equal(b.code() + c.code(), '');
  await until(() => b.saving.state === 'saved' && c.saving.state === 'saved', 12_000, 'the saved code');
  for (const x of [b, c]) {
    assert.equal(x.code(), code);
    assert.deepEqual([x.states, x.saves, x.reloads], [['saved'], 0, 0]);
  }
  assert.equal(b.saving.gen, c.saving.gen);
  assert.notEqual(b.saving.gen, a.saving.gen);
  for (const handle of missed) handle();
  await until(() => a.reloads === 1, 3000, 'a starts over'); // its document is of the generation before
  assert.equal(b.reloads + c.reloads, 0);
  for (const x of [a, b, c]) await x.close();
});

test('the page: a copy from before comes in on top of what the others have', async () => {
  const a = browser('page-room-7');
  await until(() => a.saving.settled, 3000, 'hello');
  a.type('x = 1\n');
  const b = browser('page-room-7');
  await until(() => b.saving.settled && b.code() === a.code(), 3000, 'b sync');
  await until(() => a.saving.state === 'saved' && b.saving.state === 'saved', 4000, 'saved');
  b.provider.send = () => {}; // b's connection is gone, but b doesn't know yet and types on
  b.doc.getText('code.py').insert(0, '# b was here\n');
  const copy = b.copy();
  await b.close();
  a.type('y = 2\n');
  await until(() => a.saving.state === 'saving', 2000, 'saving');
  await until(() => a.saving.state === 'saved', 4000, 'saved without b’s line');

  const back = browser('page-room-7', { copy });
  await until(() => back.saving.settled, 2000, 'b is back');
  await until(() => a.code() === back.code() && /^# b was here\n[^]*x = 1\ny = 2\n$/.test(a.code()), 2000, 'both have everything');
  await until(() => store.get(roomKey('page-room-7')).code.python === a.code(), 5000, 'saved');
  assert.equal(a.reloads + back.reloads, 0);
  await a.close();
  await back.close();
});

test('the page: whoever types saves; the others save only if no save comes', async () => {
  const a = browser('page-room-3');
  await until(() => a.saving.settled, 3000, 'hello');
  const b = browser('page-room-3');
  await until(() => b.saving.settled && b.code() === a.code(), 3000, 'b sync');
  for (let i = 0; i < 12; i++) {
    a.type(`line ${i}\n`);
    await sleep(250);
  }
  await until(() => a.saving.state === 'saved' && b.saving.state === 'saved', 4000, 'both saved');
  assert.ok(a.saves >= 2);
  assert.equal(b.saves, 0);
  // a types and leaves before saving it: b notices nobody saved it, and does.
  a.type('last words\n');
  await until(() => b.code().endsWith('last words\n'), 2000, 'b has it');
  await a.close();
  const saved = () => store.get(roomKey('page-room-3'))?.code.python ?? '';
  assert.doesNotMatch(saved(), /last words/);
  await until(() => saved().endsWith('last words\n'), 12_000, 'b saves');
  await until(() => b.saving.state === 'saved', 1000, 'b hears it was saved'); // the row is written first
  assert.equal(b.saves, 1);
  await b.close();
});

test('the page: code past the limit is not saved, and says so', async () => {
  const a = browser('page-room-4');
  await until(() => a.saving.settled, 3000, 'hello');
  a.type('x'.repeat(MAX_CODE_CHARS + 5 - a.code().length)); // the editor stops typing at the limit; others' edits still arrive
  await until(() => a.saving.state === 'too-big', 2000, 'too-big');
  a.doc.getText('code.py').delete(0, 10);
  await until(() => a.saving.state === 'saved', 4000, 'saved');
  await a.close();
});

test('the page: after a server restart the room carries on, unless it started again from its saved code meanwhile', async () => {
  const s = new MemoryStore();
  let server = await startServer({ port: 0, publicDir: pub, store: s, relay: { writeEveryMs: 50 } });
  const port = server.port;
  const at = () => `127.0.0.1:${port}`;
  try {
    const a = browser('page-room-5', { server: at });
    await until(() => a.saving.settled, 3000, 'hello');
    const b = browser('page-room-5', { server: at });
    await until(() => b.saving.settled && b.code() === a.code(), 3000, 'b sync');
    a.type('before the restart\n');
    await until(() => a.saving.state === 'saved' && b.saving.state === 'saved', 4000, 'saved');
    const gen = a.saving.gen;

    await server.close();
    server = await startServer({ port, publicDir: pub, store: s, relay: { writeEveryMs: 50 } });
    await until(() => a.hellos === 2 && b.hellos === 2 && a.provider.synced && b.provider.synced, 5000, 'reconnected');
    assert.equal(a.reloads + b.reloads, 0);
    assert.equal(s.get(roomKey('page-room-5')).gen, gen);
    a.type('after\n');
    await until(() => b.code().endsWith('after\n'), 2000, 'still in sync');
    await until(() => s.get(roomKey('page-room-5'))?.code.python.endsWith('after\n'), 4000, 'saved after');

    // This time someone with no copy gets in first after the restart: the room starts again from
    // the saved code, so a and b, whose documents are of the old generation, reload.
    await server.close();
    server = await startServer({ port, publicDir: pub, store: s, relay: { writeEveryMs: 50 } });
    const c = browser('page-room-5', { server: at });
    await until(() => c.saving.settled, 3000, 'c hello');
    assert.notEqual(c.saving.gen, gen);
    await until(() => a.reloads === 1 && b.reloads === 1, 5000, 'reloads');
    assert.match(c.code(), /before the restart\nafter\n$/);
    for (const x of [a, b, c]) await x.close();
  } finally {
    await server.close();
  }
});

test('parseCopy reads both copy formats and refuses junk', () => {
  const d = docWith({ python: 'z = 3' });
  const now = parseCopy(formatCopy('abcdefghijkm', d));
  assert.equal(now.gen, 'abcdefghijkm');
  assert.deepEqual(now.sv, Y.encodeStateVector(d));
  const before = parseCopy(Buffer.from(Y.encodeStateAsUpdate(d)).toString('base64'));
  assert.equal(before.gen, null);
  assert.deepEqual(before.sv, Y.encodeStateVector(d));
  for (const junk of [null, '', 'abcdefghijkm:', 'not base64 at all!', '!!!!', formatCopy('abcdefghijkm', new Y.Doc())]) assert.equal(parseCopy(junk), null, String(junk));
});
