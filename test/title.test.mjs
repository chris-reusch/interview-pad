// Rooms' names, which their makers give them and everyone in the room sees ("titles" in the code): what one may be
// (cleanTitle), where it's kept (the stores' titles table), who may give one and how the room hears of it
// (POST /api/rooms/title, the relay's hello and title messages), what becomes of it when the room closes or is
// forgotten, and the private page, which shows it next to its own name for the room.
//   node --test test/title.test.mjs

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import * as Y from 'yjs';
import { WebSocket } from 'ws';
import { startServer } from '../server/server.mjs';
import { CLOSE } from '../server/relay.mjs';
import { MemoryStore, SqliteStore, roomKey, rowBytes, titleBytes } from '../server/store.mjs';
import { startAdmin } from '../server/admin.mjs';
import { seal, sealKey, unseal } from '../server/seal.mjs';
import { PROTOCOL, ID_ALPHABET, MAX_TITLE, cleanTitle, roomOfKey } from '../web/src/schema.js';

const DAY = 86_400_000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const newKey = () => Array.from(crypto.randomBytes(24), (b) => ID_ALPHABET[b & 31]).join('');

let tmp;
let pub;
before(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'interview-pad-title-'));
  pub = path.join(tmp, 'public');
  fs.mkdirSync(pub);
  fs.writeFileSync(path.join(pub, 'index.html'), '<!doctype html><title>t</title>');
});
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

/** One HTTP request. Resolves to { status, headers, body } (body parsed when it's JSON). */
const request = (url, { method = 'GET', headers = {}, body = null } = {}) =>
  new Promise((resolve, reject) => {
    const req = http.request(url, { method, headers }, (res) => {
      let raw = '';
      res.on('data', (c) => (raw += c));
      res.on('end', () => {
        let parsed = raw;
        try {
          parsed = JSON.parse(raw);
        } catch {}
        resolve({ status: res.statusCode, headers: res.headers, body: parsed });
      });
    });
    req.on('error', reject);
    req.end(body);
  });

/** A server for one test (the caller closes it), and ways in as this site's own page would come. */
async function serve(opts = {}) {
  const store = opts.store ?? new MemoryStore();
  const logged = [];
  const app = await startServer({ port: 0, publicDir: pub, store, log: (msg) => logged.push(msg), ...opts });
  const origin = `http://127.0.0.1:${app.port}`;
  /** POST /api/rooms/<action>; a header set to null is left out. */
  const api = (action, body, headers = {}, method = 'POST') => {
    const h = { 'Sec-Fetch-Site': 'same-origin', Origin: origin, 'Content-Type': 'application/json', ...headers };
    for (const k of Object.keys(h)) if (h[k] === null) delete h[k];
    return request(`${origin}/api/rooms/${action}`, { method, headers: h, body: method === 'GET' ? null : JSON.stringify(body ?? {}) });
  };
  const name = (room, key, title, headers) => api('title', { room, key, title }, headers);
  /** A socket in room `room`: next() gives its messages in order; `closed` resolves to the close code. */
  const connect = (room) =>
    new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${app.port}/ws/${room}?v=${PROTOCOL}`, { headers: { Origin: origin } });
      const inbox = [];
      const waiting = [];
      ws.on('message', (data, isBinary) => {
        if (isBinary) return;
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
  const leave = async (...sockets) => {
    for (const ws of sockets) ws.close();
    await Promise.all(sockets.map((ws) => ws.closed));
    await sleep(30);
  };
  return { app, store, origin, logged, api, name, connect, leave };
}

/** Some code in a room, as its page would save it (saving.js). */
async function type(ws, hello, code) {
  const d = new Y.Doc();
  d.getText('code.py').insert(0, code);
  d.getMap('pad').set('lang', 'python');
  ws.send(JSON.stringify({ t: 'save', gen: hello.gen, sv: Buffer.from(Y.encodeStateVector(d)).toString('base64'), lang: 'python', code: { python: code } }));
  assert.equal((await ws.next()).t, 'saved');
}

const row = (name, at, code = {}) => ({
  id: roomKey(name),
  lang: 'python',
  code: { python: null, javascript: null, rust: null, cpp: null, ...code },
  at,
  gen: 'abcdefghijkm',
  sv: new Uint8Array([1, 2, 3]),
});

// ---------------------------------------------------------------- what a name may be

test('cleanTitle: one line, trimmed, at most MAX_TITLE characters, and nothing that turns the text around it', () => {
  for (const [typed, kept] of [
    ['Sam’s interview', 'Sam’s interview'],
    ["  Sam's\t\n interview \r\n", "Sam's interview"],
    ['<b>Sam</b> & "co"', '<b>Sam</b> & "co"'], // plain text: whoever shows it escapes it
    ['a\x00b\x1b[31mc\x7f\x85d', 'a b [31mc d'],
    ['Ana\u202eweivretni\u202c \u2066x\u2069', 'Ana weivretni x'], // "right to left from here", "isolate"
    ['面接 — מראיין 👩‍💻', '面接 — מראיין 👩‍💻'], // any script, and emoji made of several characters
    ['half \ud83d of one', 'half of one'],
    ['\ud83d', ''],
    ['', ''],
    [' \n\t\u00a0\ufeff ', ''],
    [undefined, ''],
    [null, ''],
    [42, '42'],
  ]) assert.equal(cleanTitle(typed), kept, JSON.stringify(typed));
  assert.equal(cleanTitle('x'.repeat(MAX_TITLE + 20)), 'x'.repeat(MAX_TITLE));
  assert.equal(cleanTitle('👋'.repeat(MAX_TITLE + 1)), '👋'.repeat(MAX_TITLE)); // characters, never half of one
  assert.equal(cleanTitle(`${'x'.repeat(MAX_TITLE - 1)} y`), 'x'.repeat(MAX_TITLE - 1)); // no space left at the end
  for (const s of ['Sam’s interview', '👋'.repeat(200), ' a  b ', '\u202e\u202e']) assert.equal(cleanTitle(cleanTitle(s)), cleanTitle(s));
  const t = performance.now();
  cleanTitle(' \u202e'.repeat(500_000));
  assert.ok(performance.now() - t < 100, 'a megabyte takes no time');
});

// ---------------------------------------------------------------- the stores

for (const [kind, open] of [
  ['MemoryStore', async () => new MemoryStore()],
  ['SqliteStore', async () => SqliteStore.open(path.join(tmp, `titles-${crypto.randomUUID()}.db`))],
]) {
  test(`${kind}: a room's title: given, changed, taken away, counted, listed and found`, async () => {
    const s = await open();
    try {
      const k = roomKey('one');
      assert.equal(s.titleOf(k), '');
      s.put(row('one', 1000, { python: 'print(1)' }));
      s.put(row('two', 2000, { python: 'print(2)' }));
      const code = s.stats().bytes;
      assert.equal(code, rowBytes(s.get(k)) + rowBytes(s.get(roomKey('two'))));
      s.setTitle(k, 'Sam’s interview', 1000);
      assert.equal(s.titleOf(k), 'Sam’s interview');
      assert.equal(s.stats().bytes, code + titleBytes('Sam’s interview'));
      s.setTitle(k, '面接 100%_', 1500);
      assert.equal(s.titleOf(k), '面接 100%_');
      assert.equal(s.stats().bytes, code + titleBytes('面接 100%_')); // the new one instead of the old
      assert.equal(titleBytes('面接') - titleBytes('ab'), 4); // in bytes, not characters

      // The private page's own name is something else.
      assert.equal(s.nameOf(k), null);
      s.setName(roomKey('two'), 'Alex, backend', 1000);
      assert.equal(s.titleOf(roomKey('two')), '');
      s.visit(k, '203.0.113.1', '', 1500);
      s.visit(roomKey('two'), '203.0.113.1', '', 1400);
      s.visit(roomKey('never-saved'), '203.0.113.1', '', 1300);
      s.setTitle(roomKey('never-saved'), 'Nobody typed', 1300);
      assert.deepEqual(s.list().rows.map((r) => [r.name, r.title]), [['Alex, backend', ''], [null, '面接 100%_']]);
      assert.deepEqual(s.recentVisits().map((v) => [v.name, v.title]), [[null, '面接 100%_'], ['Alex, backend', ''], [null, 'Nobody typed']]);
      // Search finds titles as it finds names and code: % and _ are plain characters.
      for (const [q, found] of [['面接', 1], ['0%_', 1], ['%%', 0], ['backend', 1], ['print', 2], ['Nobody', 0]]) {
        const l = s.list({ q });
        assert.deepEqual([l.total, l.rows.length], [found, found], q);
      }

      s.setTitle(k, '', 2000);
      s.setTitle(roomKey('never-saved'), '', 2000);
      assert.equal(s.titleOf(k), '');
      assert.equal(s.stats().bytes, code);
    } finally {
      s.close();
    }
  });

  test(`${kind}: a title goes when its room closes, or when nothing else of the room is left`, async () => {
    const s = await open();
    try {
      for (const r of ['closed', 'saved', 'visited', 'alone', 'alone-new']) s.setTitle(roomKey(r), r, r === 'alone-new' ? 9000 : 1000);
      const titled = () => ['closed', 'saved', 'visited', 'alone', 'alone-new'].filter((r) => s.titleOf(roomKey(r)));
      s.put(row('closed', 1000, { python: 'x' }));
      s.put(row('saved', 9000, { python: 'x' }));
      s.visit(roomKey('visited'), '203.0.113.1', '', 9000);
      s.closeRoom(roomKey('closed'), 2000, new Uint8Array([1]));
      assert.deepEqual(titled(), ['saved', 'visited', 'alone', 'alone-new']);
      s.expire(5000);
      assert.deepEqual(titled(), ['saved', 'visited', 'alone-new']); // given long ago, but still of use
      s.expire(9500);
      assert.deepEqual(titled(), []);
      assert.deepEqual([s.stats().bytes, s.stats().visits], [1, 0]); // the sealed code of the closed room
    } finally {
      s.close();
    }
  });
}

test('SqliteStore: a database from before rooms had titles gets the table, and titles outlive a restart', async () => {
  const file = path.join(tmp, 'before-titles.db');
  let s = await SqliteStore.open(file);
  s.put(row('old', 5, { python: 'x = 1' }));
  s.db.exec('DROP TABLE titles'); // as it was
  s.close();
  s = await SqliteStore.open(file);
  assert.equal(s.titleOf(roomKey('old')), '');
  assert.equal(s.list().rows[0].title, '');
  s.setTitle(roomKey('old'), 'Sam’s interview', 10);
  s.close();
  s = await SqliteStore.open(file);
  assert.equal(s.titleOf(roomKey('old')), 'Sam’s interview');
  assert.equal(s.get(roomKey('old')).code.python, 'x = 1');
  s.close();
});

// ---------------------------------------------------------------- the relay and the API

test('whoever has the key names the room, and everyone in it sees the name, whoever comes later too', async () => {
  const { app, store, logged, name, connect, leave } = await serve();
  try {
    const key = newKey();
    const id = roomOfKey(key);
    const maker = await connect(id);
    assert.equal((await maker.next()).title, ''); // no name yet
    const guest = await connect(id);
    assert.equal((await guest.next()).title, '');
    assert.equal((await maker.next()).t, 'join');

    const r = await name(id, key, '  Sam’s \n interview ');
    assert.deepEqual([r.status, r.body], [200, { title: 'Sam’s interview' }]); // as it's kept
    for (const ws of [maker, guest]) assert.deepEqual(await ws.next(), { t: 'title', title: 'Sam’s interview' });
    assert.equal(store.titleOf(roomKey(id)), 'Sam’s interview');
    assert.equal(app.relay.used, store.stats().bytes);
    const late = await connect(id);
    assert.equal((await late.next()).title, 'Sam’s interview');
    for (const ws of [maker, guest]) assert.equal((await ws.next()).t, 'join');

    // Changed, and taken away. Markup stays the text it is: pages show names as text.
    for (const title of ['<img src=x onerror=alert(1)>', '']) {
      assert.deepEqual((await name(id, key, title)).body, { title });
      for (const ws of [maker, guest, late]) assert.deepEqual(await ws.next(), { t: 'title', title });
    }
    assert.equal(app.relay.used, 0);
    // The name outlives everyone leaving, with nothing typed in the room.
    await name(id, key, 'Second round');
    await leave(maker, guest, late);
    const back = await connect(id);
    assert.equal((await back.next()).title, 'Second round');
    await leave(back);
    // Another room has nothing of it.
    const other = await connect(roomOfKey(newKey()));
    assert.equal((await other.next()).title, '');
    await leave(other);
    assert.ok(!logged.some((l) => /Sam|round|img/.test(l)), 'names stay out of the log');
  } finally {
    await app.close();
  }
});

test('a name outlives a restart of the server', async () => {
  const file = path.join(tmp, 'restart.db');
  const key = newKey();
  const id = roomOfKey(key);
  let { app, store, name, connect, leave } = await serve({ store: await SqliteStore.open(file) });
  const a = await connect(id);
  await a.next();
  assert.equal((await name(id, key, 'Sam’s interview')).status, 200);
  await leave(a);
  await app.close();
  store.close();
  ({ app, store, name, connect, leave } = await serve({ store: await SqliteStore.open(file) }));
  try {
    const b = await connect(id);
    assert.equal((await b.next()).title, 'Sam’s interview');
    assert.equal(app.relay.used, titleBytes('Sam’s interview'));
    await leave(b);
  } finally {
    await app.close();
    store.close();
  }
  const bytes = Buffer.concat(['', '-wal'].filter((x) => fs.existsSync(file + x)).map((x) => fs.readFileSync(file + x)));
  assert.ok(bytes.includes(roomKey(id)) && !bytes.includes(id)); // under the room's hash, as everything else of it
});

test('naming: only with the room’s own key, from this site’s page, in JSON; not a closed room, or one that isn’t there', async () => {
  const { app, store, api, name, connect } = await serve();
  try {
    const { id, key } = app.relay.createRoom({ code: { python: 'x = 1\n' } });
    const k = roomKey(id);
    const other = newKey();
    for (const body of [{ room: id, key: other }, { room: id }, { key }, { room: id, key: key.toUpperCase() }, { room: roomOfKey(other), key }, {}, [], 'x']) {
      const r = await api('title', typeof body === 'object' && !Array.isArray(body) ? { ...body, title: 'Mine' } : body);
      assert.deepEqual([r.status, r.body], [403, { error: 'forbidden' }], JSON.stringify(body));
    }
    for (const headers of [{ Origin: 'https://evil.example' }, { Origin: null }, { 'Content-Type': 'text/plain' }, { 'Sec-Fetch-Site': 'cross-site' }]) {
      assert.equal((await name(id, key, 'Mine', headers)).status, 403, JSON.stringify(headers));
    }
    assert.equal((await api('title', null, {}, 'GET')).status, 405);
    for (const title of [undefined, null, 7, ['a'], { a: 1 }]) {
      const r = await name(id, key, title);
      assert.deepEqual([r.status, r.body], [400, { error: 'bad' }], JSON.stringify(title));
    }
    assert.equal(store.titleOf(k), '');

    // Saved code is enough (a room made from a template, before anyone opens it).
    assert.equal((await name(id, key, 'From a template')).status, 200);
    const p = await connect(id);
    assert.equal((await p.next()).title, 'From a template');
    // A room with nobody in it and nothing saved isn't there, so nobody fills the store with names of such rooms.
    assert.deepEqual((await name(roomOfKey(other), other, 'Nobody here')).body, { error: 'gone' });
    assert.equal(store.titleOf(roomKey(roomOfKey(other))), '');
    // A closed one has no name to change.
    assert.equal((await api('close', { room: id, key })).status, 200);
    assert.equal(await p.closed, CLOSE.ROOM_CLOSED);
    const late = await name(id, key, 'Too late');
    assert.deepEqual([late.status, late.body], [404, { error: 'gone' }]);
    assert.equal(store.titleOf(k), '');
  } finally {
    await app.close();
  }
});

test('names count toward the store’s cap, and one address gives only so many an hour', async () => {
  const { app, store, name, connect } = await serve({ relay: { titlesPerHour: 6 } });
  try {
    const { id, key } = app.relay.createRoom({ code: { python: 'x = 1\n' } });
    const p = await connect(id);
    await p.next();
    app.relay.o.maxBytes = app.relay.used + titleBytes('twelve chars');
    assert.equal((await name(id, key, 'twelve chars')).status, 200);
    const full = await name(id, key, 'thirteen char');
    assert.deepEqual([full.status, full.body], [507, { error: 'full' }]);
    assert.equal(store.titleOf(roomKey(id)), 'twelve chars'); // it keeps the one it has
    assert.equal((await name(id, key, 'shorter')).status, 200); // a full store still takes these
    assert.equal((await name(id, key, '')).status, 200);
    assert.equal(app.relay.used, store.stats().bytes);
    assert.throws(() => app.relay.createRoom({ title: 'one more room' }), /full/);
    app.relay.o.maxBytes = 1e6;
    for (const status of [200, 200, 429]) assert.equal((await name(id, key, 'again')).status, status); // the 507 counted
    assert.deepEqual((await name(id, key, 'again')).body, { error: 'quota' });
    assert.equal(store.titleOf(roomKey(id)), 'again');
  } finally {
    await app.close();
  }
});

// ---------------------------------------------------------------- closing

test('closing seals the name with the code: only the key reads it again, and the database has no trace of either', async () => {
  const file = path.join(tmp, 'closing.db');
  const { app, store, api, name, connect } = await serve({ store: await SqliteStore.open(file) });
  const inFile = (text) => ['', '-wal'].some((x) => fs.existsSync(file + x) && fs.readFileSync(file + x).includes(text));
  try {
    const key = newKey();
    const id = roomOfKey(key);
    const p = await connect(id);
    await type(p, await p.next(), 'answer = 42  # the code\n');
    await name(id, key, 'Interview with Alex');
    assert.equal((await p.next()).t, 'title');
    assert.ok(inFile('Interview with Alex') && inFile('answer = 42'));
    const used = app.relay.used;
    assert.equal(used, store.stats().bytes);

    assert.equal((await api('close', { room: id, key })).status, 200);
    assert.equal(await p.closed, CLOSE.ROOM_CLOSED);
    assert.equal(store.titleOf(roomKey(id)), '');
    assert.ok(!inFile('Interview with Alex') && !inFile('answer = 42'));
    const sealed = store.sealedCode(roomKey(id));
    assert.equal(unseal(key, sealed).title, 'Interview with Alex');
    assert.equal(app.relay.used, sealed.length);
    assert.equal(app.relay.used, store.stats().bytes);
    const r = await api('code', { room: id, key });
    assert.deepEqual([r.body.title, r.body.code.python], ['Interview with Alex', 'answer = 42  # the code\n']);
    assert.equal((await api('code', { room: id, key: newKey() })).status, 403);
  } finally {
    await app.close();
    store.close();
  }
});

test('closing: rooms with no name, nothing typed, or sealed before there were names', async () => {
  const { app, store, api, name, connect } = await serve();
  try {
    const plain = app.relay.createRoom({ code: { python: 'x = 1\n' } });
    assert.equal((await api('close', { room: plain.id, key: plain.key })).status, 200);
    assert.equal((await api('code', { room: plain.id, key: plain.key })).body.title, '');
    // Nothing typed: there's nothing to keep, and the name goes too.
    const key = newKey();
    const p = await connect(roomOfKey(key));
    await p.next();
    await name(roomOfKey(key), key, 'Nobody typed');
    assert.equal((await api('close', { room: roomOfKey(key), key })).status, 200);
    assert.equal(store.titleOf(roomKey(roomOfKey(key))), '');
    assert.deepEqual((await api('code', { room: roomOfKey(key), key })).body, { error: 'gone' });
    assert.equal(app.relay.used, store.stats().bytes);
    // An older version's seal has no title in it.
    const old = newKey();
    store.closeRoom(roomKey(roomOfKey(old)), 5000, seal(sealKey(old), { lang: 'rust', code: { rust: 'fn main() {}\n' }, at: 4000 }));
    assert.deepEqual((await api('code', { room: roomOfKey(old), key: old })).body, { closed: 5000, saved: 4000, lang: 'rust', code: { rust: 'fn main() {}\n' }, title: '' });
  } finally {
    await app.close();
  }
});

test('a room that closes by itself keeps its name for the key too; forgotten rooms take theirs along', async () => {
  const { app, store, api, name, connect, leave } = await serve();
  try {
    const { id, key } = app.relay.createRoom({ code: { python: 'x = 1\n' }, title: 'Time is short', closes: Date.now() + 60_000 });
    assert.equal(app.relay.used, store.stats().bytes);
    const p = await connect(id);
    assert.equal((await p.next()).title, 'Time is short'); // named as it was made (the private page)
    assert.equal(app.relay.closeDue(Date.now() + 120_000), 1);
    assert.equal(await p.closed, CLOSE.ROOM_CLOSED);
    assert.equal((await api('code', { room: id, key })).body.title, 'Time is short');

    const k2 = newKey();
    const q = await connect(roomOfKey(k2));
    await q.next();
    await name(roomOfKey(k2), k2, 'Once opened');
    await leave(q);
    app.relay.expire(Date.now() + 89 * DAY);
    assert.equal(store.titleOf(roomKey(roomOfKey(k2))), 'Once opened');
    app.relay.expire(Date.now() + 91 * DAY);
    assert.equal(store.titleOf(roomKey(roomOfKey(k2))), '');
    assert.equal(app.relay.used, store.stats().bytes);
  } finally {
    await app.close();
  }
});

// ---------------------------------------------------------------- the private page

test('the private page shows what rooms are called next to its own names for them, which the rooms never see', async () => {
  const { app, store, name, connect } = await serve();
  const admin = await startAdmin({ port: 0, store, relay: app.relay, hosts: [], publicUrl: 'https://pad.example' });
  const origin = `http://127.0.0.1:${admin.address().port}`;
  const get = async (p) => (await request(origin + p)).body;
  const form = (p, fields) =>
    request(origin + p, { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(fields).toString() });
  try {
    const key = newKey();
    const id = roomOfKey(key);
    const k = roomKey(id);
    const p = await connect(id);
    const hello = await p.next();
    await name(id, key, 'Sam’s <i>interview</i>');
    assert.equal((await p.next()).t, 'title');
    // In the visits (nothing is saved yet), on its own page, and in the list of rooms and the search once it's saved.
    const shown = /“Sam’s &lt;i&gt;interview&lt;\/i&gt;”/;
    assert.match(await get('/'), shown);
    assert.match(await get(`/room/${k}`), shown);
    assert.match(await get(`/room/${k}`), /In the room it’s called/);
    await type(p, hello, 'x = 1\n');
    store.touch(k, Date.now());
    for (const at of ['/', '/?q=interview', `/room/${k}`]) {
      const page = await get(at);
      assert.match(page, shown, at);
      assert.doesNotMatch(page, /<i>/, at);
    }
    assert.match(await get('/?q=nothing'), /: 0/);

    // This page's own name comes first here, and people in the room hear nothing of it.
    assert.equal((await form(`/room/${k}/name`, { name: 'My own note' })).status, 303);
    assert.match(await get('/'), /My own note<\/a> <span class="muted">“Sam’s/);
    assert.match(await get(`/room/${k}`), /<h2>My own note<\/h2>/);
    await assert.rejects(p.next(150), /no message/);
    const q = await connect(id);
    const theirs = JSON.stringify(await q.next());
    assert.ok(theirs.includes('Sam’s <i>interview</i>') && !theirs.includes('My own note'));

    // "New room" asks for both, and says who sees which.
    const page = await get('/new');
    assert.match(page, /Interview name <span class="muted">\(optional; everyone in the room sees it\)/);
    assert.match(page, /Name on this page <span class="muted">\(optional; only this page shows it\)/);
    const r = await form('/new', { title: ' Alex’s\ninterview ', name: 'Alex, backend', template: '' });
    assert.equal(r.status, 303);
    const [, hash, room] = /^\/room\/([0-9a-f]{64})\?made=([a-z2-9]{12})&/.exec(r.headers.location);
    assert.deepEqual([store.titleOf(hash), store.nameOf(hash)], ['Alex’s interview', 'Alex, backend']);
    const made = await get(r.headers.location);
    assert.match(made, /In the room it’s called <strong>“Alex’s interview”/);
    const c = await connect(room);
    const first = JSON.stringify(await c.next());
    assert.ok(first.includes('Alex’s interview') && !first.includes('Alex, backend'));

    // Closed: the name is sealed with the code, so this page has only its own.
    assert.equal((await form(`/room/${hash}/close`, { sure: '1' })).status, 303);
    const closed = await get(`/room/${hash}`);
    assert.match(closed, /Alex, backend/);
    assert.doesNotMatch(closed, /Alex’s interview/);
  } finally {
    admin.close();
    await app.close();
  }
});
