// Templates made on the site (server/templates.mjs): both stores' link_templates, and the JSON API
// (/api/templates) against a real server: making, reading, saving with save numbers, deleting,
// starting rooms, the checks on who may write, sizes, limits and expiry.
//   node --test test/templates.test.mjs

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { startServer } from '../server/server.mjs';
import { MemoryStore, SqliteStore, roomKey, linkTemplateBytes } from '../server/store.mjs';
import { TEMPLATE_ID_RE, MAX_TEMPLATE_NAME, cleanTemplate } from '../server/templates.mjs';
import { MAX_CODE_CHARS, DEFAULT_CLOSE_AFTER_MIN, roomOfKey } from '../web/src/schema.js';

const DAY = 86_400_000;
let tmp;
let pub;

before(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'interview-pad-tpl-'));
  pub = path.join(tmp, 'public');
  fs.mkdirSync(pub);
  fs.writeFileSync(path.join(pub, 'index.html'), '<!doctype html><title>t</title>');
});
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

/** A server for one test; closed by the caller. */
async function serve(opts = {}) {
  const store = opts.store ?? new MemoryStore();
  const app = await startServer({ port: 0, publicDir: pub, store, ...opts });
  const origin = `http://127.0.0.1:${app.port}`;
  /**
   * One request, as this site's page would send it unless `headers` says otherwise (a header set to
   * null is left out). Resolves to { status, headers, body (parsed JSON, or the text), raw }.
   */
  const call = (method, p, body, headers = {}) =>
    new Promise((resolve, reject) => {
      const write = !['GET', 'HEAD'].includes(method);
      const h = { 'Sec-Fetch-Site': 'same-origin', ...(write ? { Origin: origin, 'Content-Type': 'application/json' } : {}), ...headers };
      for (const k of Object.keys(h)) if (h[k] === null) delete h[k];
      const data = body === undefined ? (write ? '{}' : null) : typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
      if (data !== null) h['Content-Length'] = Buffer.byteLength(data); // Node leaves it out of a DELETE
      const req = http.request(`${origin}${p}`, { method, headers: h }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          let parsed = raw;
          try {
            parsed = JSON.parse(raw);
          } catch {}
          resolve({ status: res.statusCode, headers: res.headers, body: parsed, raw });
        });
      });
      req.on('error', reject);
      if (data !== null) req.end(data);
      else req.end();
    });
  return { app, store, origin, call };
}

const T = {
  name: 'Two  Sum,\tthen follow-ups',
  lang: 'rust',
  code: {
    python: 'def two_sum(nums, target):\r\n    pass\r\n',
    javascript: 'function twoSum(nums, target) {}\n',
    rust: 'fn two_sum(nums: &[i32], target: i32) -> (usize, usize) {\n    todo!()\n}\n',
  },
};

// ---------------------------------------------------------------- the stores

for (const [kind, open] of [
  ['MemoryStore', async () => new MemoryStore()],
  ['SqliteStore', async () => SqliteStore.open(path.join(tmp, `links-${Date.now()}.db`))],
]) {
  test(`${kind}: templates made on the site, by the hash of their link`, async () => {
    const s = await open();
    const key = roomKey('abcdefghijkmnpqr');
    assert.equal(s.linkTemplate(key), null);
    assert.equal(s.stats().linkTemplates, 0);
    const bytesBefore = s.stats().bytes;
    const row = { id: key, name: 'Q1', lang: 'javascript', code: { python: null, javascript: 'let x = 1;\n', rust: '' }, rev: 1, made: 1000, at: 1000 };
    s.putLinkTemplate(row);
    const got = s.linkTemplate(key);
    assert.deepEqual(got, { ...row, code: { python: null, javascript: 'let x = 1;\n', rust: null, cpp: null } }); // '' is kept as null
    got.code.javascript = 'changed'; // a copy, not the stored row
    assert.equal(s.linkTemplate(key).code.javascript, 'let x = 1;\n');
    assert.equal(s.stats().linkTemplates, 1);
    assert.equal(s.stats().bytes - bytesBefore, linkTemplateBytes(row));
    s.putLinkTemplate({ ...row, name: 'Q1 again', rev: 2, at: 2000 });
    assert.equal(s.linkTemplate(key).rev, 2);
    assert.equal(s.stats().linkTemplates, 1);
    s.touchLinkTemplate(key, 5000);
    assert.equal(s.linkTemplate(key).at, 5000);
    const other = roomKey('zzzzzzzzzzzzzzzz');
    s.putLinkTemplate({ ...row, id: other, name: 'Older', at: 3000, made: 3000 });
    assert.deepEqual(s.linkTemplates().map((t) => [t.name, t.chars.javascript, t.chars.python]), [['Q1 again', 11, null], ['Older', 11, null]]);
    assert.equal(s.expireLinkTemplates(4000), 1);
    assert.equal(s.linkTemplate(other), null);
    assert.equal(s.deleteLinkTemplate(key), true);
    assert.equal(s.deleteLinkTemplate(key), false);
    assert.equal(s.stats().linkTemplates, 0);
    assert.equal(s.stats().bytes, bytesBefore);
    s.close();
  });
}

test('cleanTemplate tidies names and line ends, and turns down odd templates', () => {
  const t = cleanTemplate(T);
  assert.equal(t.name, 'Two Sum, then follow-ups');
  assert.equal(t.code.python, 'def two_sum(nums, target):\n    pass\n');
  assert.equal(cleanTemplate({ name: 'x'.repeat(500) }).name.length, MAX_TEMPLATE_NAME);
  assert.deepEqual(cleanTemplate({}), { name: '', lang: 'python', code: { python: null, javascript: null, rust: null, cpp: null } });
  for (const bad of [null, [], 'x', { lang: 'cobol' }, { name: 5 }, { code: [] }, { code: { python: 5 } }]) {
    assert.throws(() => cleanTemplate(bad), (e) => e.why === 'bad', JSON.stringify(bad));
  }
  assert.throws(() => cleanTemplate({ code: { rust: 'x'.repeat(MAX_CODE_CHARS + 1) } }), (e) => e.why === 'too-big');
});

// ---------------------------------------------------------------- the API

test('the API makes, reads, saves (with save numbers), starts rooms from, and deletes a template', async () => {
  const { app, store, call } = await serve();
  try {
    const usedBefore = app.relay.used;
    const made = await call('POST', '/api/templates', T);
    assert.equal(made.status, 201);
    assert.match(made.body.id, TEMPLATE_ID_RE);
    assert.equal(made.body.rev, 1);
    assert.equal(made.headers['cache-control'], 'no-store');
    assert.match(made.headers['content-type'], /^application\/json/);
    const { id } = made.body;
    // Kept under the hash of its id, never the id itself.
    assert.ok(store.linkTemplate(roomKey(id)));
    assert.equal(store.linkTemplate(id), null);
    assert.equal(app.relay.used - usedBefore, linkTemplateBytes(store.linkTemplate(roomKey(id))));

    const got = await call('GET', `/api/templates/${id}`);
    assert.equal(got.status, 200);
    assert.equal(got.body.name, 'Two Sum, then follow-ups');
    assert.equal(got.body.lang, 'rust');
    assert.equal(got.body.code.python, 'def two_sum(nums, target):\n    pass\n');
    assert.equal(got.body.code.rust, T.code.rust);
    assert.equal(got.body.rev, 1);
    assert.equal(typeof got.body.made, 'number');
    const head = await call('HEAD', `/api/templates/${id}`);
    assert.equal(head.status, 200);
    assert.equal(head.raw, '');
    assert.equal((await call('GET', `/api/templates/${id}/`)).status, 200);

    // Saves are whole, and must follow the latest save.
    const saved = await call('PUT', `/api/templates/${id}`, { ...T, name: 'Renamed', code: { ...T.code, javascript: '' }, rev: 1 });
    assert.deepEqual([saved.status, saved.body], [200, { rev: 2 }]);
    const stale = await call('PUT', `/api/templates/${id}`, { ...T, rev: 1 });
    assert.deepEqual([stale.status, stale.body], [409, { error: 'conflict', rev: 2 }]);
    const now = (await call('GET', `/api/templates/${id}`)).body;
    assert.equal(now.name, 'Renamed');
    assert.equal(now.code.javascript, null);
    assert.equal(now.rev, 2);

    // A room from it: a copy of the code as saved, in its language; the room's link has nothing of
    // the template's. The page also gets the room's key, which closes the room (relay.mjs), and when the
    // room closes by itself: in two hours unless the page asks otherwise.
    const t0 = Date.now();
    const r = await call('POST', `/api/templates/${id}/rooms`);
    assert.equal(r.status, 201);
    assert.deepEqual(Object.keys(r.body).sort(), ['closes', 'key', 'room']);
    assert.match(r.body.room, /^[a-z2-9]{12}$/);
    assert.equal(roomOfKey(r.body.key), r.body.room);
    assert.ok(r.body.closes >= t0 + DEFAULT_CLOSE_AFTER_MIN * 60_000 && r.body.closes <= Date.now() + DEFAULT_CLOSE_AFTER_MIN * 60_000);
    assert.equal(store.sealOf(roomKey(r.body.room)).closes, r.body.closes);
    const half = await call('POST', `/api/templates/${id}/rooms`, { closeAfter: 30 });
    assert.ok(Math.abs(half.body.closes - (Date.now() + 30 * 60_000)) < 5000);
    const never = await call('POST', `/api/templates/${id}/rooms`, { closeAfter: 0 });
    assert.deepEqual([never.status, never.body.closes, store.sealOf(roomKey(never.body.room)).closes], [201, null, null]);
    for (const closeAfter of [45, -1, '120', 1e9, true]) {
      assert.deepEqual((await call('POST', `/api/templates/${id}/rooms`, { closeAfter })).body, { error: 'bad' }, String(closeAfter));
    }
    for (const r2 of [half, never]) assert.ok(app.relay.closeRoom(r2.body.room));
    const row = store.get(roomKey(r.body.room));
    assert.equal(row.lang, 'rust');
    assert.deepEqual(row.code, { python: now.code.python, javascript: null, rust: T.code.rust, cpp: null });
    assert.ok(!r.body.room.includes(id.slice(0, 6)));
    // ...and later changes to the template leave the room alone.
    assert.equal((await call('PUT', `/api/templates/${id}`, { ...T, code: { rust: 'fn main() {}\n' }, rev: 2 })).status, 200);
    assert.equal(store.get(roomKey(r.body.room)).code.rust, T.code.rust);

    // Delete.
    const del = await call('DELETE', `/api/templates/${id}`);
    assert.equal(del.status, 204);
    assert.equal(app.relay.used, store.stats().bytes); // the room's bytes, none of the template's
    assert.equal((await call('DELETE', `/api/templates/${id}`)).status, 404);
    assert.deepEqual((await call('GET', `/api/templates/${id}`)).body, { error: 'gone' });
    assert.equal((await call('PUT', `/api/templates/${id}`, { ...T, rev: 3 })).status, 404);
    assert.equal((await call('POST', `/api/templates/${id}/rooms`)).status, 404);
    // The room made from it carries on.
    assert.equal(store.get(roomKey(r.body.room)).code.rust, T.code.rust);
  } finally {
    await app.close();
  }
});

test('the API: only this site’s pages may write, in JSON; odd requests are turned down', async () => {
  const { app, call } = await serve();
  try {
    const { id } = (await call('POST', '/api/templates', T)).body;
    // Writes need this site's Origin and a JSON body.
    assert.equal((await call('POST', '/api/templates', T, { Origin: null })).status, 403);
    assert.equal((await call('POST', '/api/templates', T, { Origin: 'https://evil.example' })).status, 403);
    assert.equal((await call('POST', '/api/templates', T, { Origin: 'null' })).status, 403);
    assert.equal((await call('PUT', `/api/templates/${id}`, { ...T, rev: 1 }, { 'Content-Type': 'text/plain' })).status, 403);
    assert.equal((await call('POST', '/api/templates', 'name=x', { 'Content-Type': 'application/x-www-form-urlencoded' })).status, 403);
    assert.equal((await call('DELETE', `/api/templates/${id}`, undefined, { Origin: 'https://evil.example' })).status, 403);
    assert.equal((await call('POST', `/api/templates/${id}/rooms`, undefined, { Origin: null })).status, 403);
    // Requests another site's page started are turned down, reads too.
    for (const site of ['cross-site', 'same-site']) {
      assert.equal((await call('GET', `/api/templates/${id}`, undefined, { 'Sec-Fetch-Site': site })).status, 403, site);
    }
    // A browser's address-bar visit (Sec-Fetch-Site: none) and clients that send none may read.
    assert.equal((await call('GET', `/api/templates/${id}`, undefined, { 'Sec-Fetch-Site': 'none' })).status, 200);
    assert.equal((await call('GET', `/api/templates/${id}`, undefined, { 'Sec-Fetch-Site': null })).status, 200);
    // The template survived all of that.
    assert.equal((await call('GET', `/api/templates/${id}`)).body.rev, 1);

    // Odd bodies and paths.
    assert.deepEqual((await call('POST', '/api/templates', '{nope')).body, { error: 'bad' });
    assert.equal((await call('POST', '/api/templates', '[]')).status, 400);
    assert.equal((await call('POST', '/api/templates', { lang: 'cobol' })).status, 400);
    assert.equal((await call('POST', '/api/templates', { code: { python: 5 } })).status, 400);
    assert.equal((await call('PUT', `/api/templates/${id}`, { ...T, rev: 'x' })).status, 409);
    const long = await call('POST', '/api/templates', { code: { python: 'x'.repeat(MAX_CODE_CHARS + 1) } });
    assert.deepEqual([long.status, long.body], [413, { error: 'too-big' }]);
    // A body bigger than any template could be is turned down before it is read.
    const huge = await new Promise((resolve, reject) => {
      const sock = net.connect(app.port, '127.0.0.1');
      let got = '';
      sock.on('data', (c) => (got += c));
      sock.on('end', () => resolve(got));
      sock.on('error', reject);
      sock.write(`POST /api/templates HTTP/1.1\r\nHost: 127.0.0.1:${app.port}\r\nOrigin: http://127.0.0.1:${app.port}\r\n` +
        'Content-Type: application/json\r\nContent-Length: 2000000\r\n\r\n{"name":"');
    });
    assert.match(huge, /^HTTP\/1\.1 413 /);
    assert.match(huge, /connection: close/i);
    assert.equal((await call('GET', '/api/templates/ABCDEFGHIJKLMNOP')).status, 404); // not an id
    assert.equal((await call('GET', '/api/templates/abcdefghijkmnpq')).status, 404); // one short
    assert.equal((await call('GET', '/api/templates/abcdefghijkmnpqr')).status, 404); // nobody's
    assert.equal((await call('GET', '/api/nothing')).status, 404);
    const list = await call('GET', '/api/templates');
    assert.deepEqual([list.status, list.headers.allow], [405, 'POST']); // nothing lists templates
    assert.equal((await call('PATCH', `/api/templates/${id}`, {})).status, 405);
    // Three languages at the limit fit in one request.
    const full = await call('POST', '/api/templates', { name: 'big', code: { python: 'é'.repeat(MAX_CODE_CHARS), javascript: '\n'.repeat(MAX_CODE_CHARS), rust: '一'.repeat(MAX_CODE_CHARS) } });
    assert.equal(full.status, 201);
    assert.equal((await call('GET', `/api/templates/${full.body.id}`)).body.code.rust.length, MAX_CODE_CHARS);
  } finally {
    await app.close();
  }
});

test('the API: per-address limits on new templates, saves, rooms and requests; a full store', async () => {
  const { app, call } = await serve({ templates: { newPerHour: 2, savesBurst: 3, savesPerSec: 0.001 }, relay: { newRoomsPerHour: 1 } });
  try {
    const a = (await call('POST', '/api/templates', T)).body;
    assert.equal((await call('POST', '/api/templates', T)).status, 201);
    assert.deepEqual((await call('POST', '/api/templates', T)).body, { error: 'quota' });
    let rev = a.rev;
    for (let i = 0; i < 3; i++) rev = (await call('PUT', `/api/templates/${a.id}`, { ...T, rev })).body.rev;
    const slow = await call('PUT', `/api/templates/${a.id}`, { ...T, rev });
    assert.deepEqual([slow.status, slow.body], [429, { error: 'rate' }]);
    assert.equal((await call('POST', `/api/templates/${a.id}/rooms`)).status, 201);
    assert.deepEqual((await call('POST', `/api/templates/${a.id}/rooms`)).body, { error: 'quota' });
  } finally {
    await app.close();
  }

  const s2 = await serve({ apiBurst: 4, apiPerSec: 0.001 });
  try {
    for (let i = 0; i < 4; i++) assert.equal((await s2.call('GET', '/api/templates/abcdefghijkmnpqr')).status, 404);
    const r = await s2.call('GET', '/api/templates/abcdefghijkmnpqr');
    assert.deepEqual([r.status, r.body, r.headers['retry-after']], [429, { error: 'slow' }, '10']);
  } finally {
    await s2.app.close();
  }

  const s3 = await serve({ relay: { maxBytes: 600 } });
  try {
    const small = await s3.call('POST', '/api/templates', { name: 'tiny', code: { python: 'x = 1\n' } });
    assert.equal(small.status, 201);
    const big = await s3.call('POST', '/api/templates', { code: { python: 'x'.repeat(1000) } });
    assert.deepEqual([big.status, big.body], [507, { error: 'full' }]);
    const grow = await s3.call('PUT', `/api/templates/${small.body.id}`, { code: { python: 'x'.repeat(1000) }, rev: 1 });
    assert.deepEqual([grow.status, grow.body], [507, { error: 'full' }]);
    // Shrinking is always fine, and frees the bytes.
    assert.equal((await s3.call('PUT', `/api/templates/${small.body.id}`, { code: {}, rev: 1 })).status, 200);
    assert.equal(s3.app.relay.used, s3.store.stats().bytes);
  } finally {
    await s3.app.close();
  }
});

test('templates nobody uses for ttlDays are deleted; opening one counts as using it, written at most daily', async () => {
  const { app, store, call } = await serve({ templates: { ttlDays: 10 } });
  try {
    const a = (await call('POST', '/api/templates', T)).body;
    const b = (await call('POST', '/api/templates', T)).body;
    const ka = roomKey(a.id);
    const kb = roomKey(b.id);
    // Make both look 9 days old; then open a.
    for (const k of [ka, kb]) store.touchLinkTemplate(k, Date.now() - 9 * DAY);
    const before = store.linkTemplate(kb).at;
    await call('GET', `/api/templates/${a.id}`);
    assert.ok(store.linkTemplate(ka).at > Date.now() - 60_000);
    // Opening again within a day writes nothing.
    store.touchLinkTemplate(ka, Date.now() - 3600_000);
    await call('GET', `/api/templates/${a.id}`);
    assert.ok(store.linkTemplate(ka).at < Date.now() - 3500_000);
    assert.equal(app.templates.expire(Date.now() + 2 * DAY), 1); // b: 11 days unused
    assert.equal(store.linkTemplate(kb), null);
    assert.ok(before);
    assert.equal(app.relay.used, store.stats().bytes);
    // Starting a room counts as using it.
    store.touchLinkTemplate(ka, Date.now() - 9 * DAY);
    await call('POST', `/api/templates/${a.id}/rooms`);
    assert.equal(app.templates.expire(Date.now() + 2 * DAY), 0);
  } finally {
    await app.close();
  }
});

test('a template page is the app page; template links that can’t be ids are 404', async () => {
  const { app, call } = await serve();
  try {
    for (const p of ['/t/new', '/t/abcdefghijkmnpqr', '/t/abcdefghijkmnpqr/']) {
      const r = await call('GET', p);
      assert.equal(r.status, 200, p);
      assert.match(r.raw, /<title>t<\/title>/);
    }
    for (const p of ['/t/', '/t/abc', '/t/ABCDEFGHIJKLMNOP', '/t/abcdefghijkmnpqr/x']) assert.equal((await call('GET', p)).status, 404, p);
    assert.equal((await call('POST', '/t/new', '{}')).status, 405);
  } finally {
    await app.close();
  }
});

test('SqliteStore: templates outlive a restart, and the file holds no template links', async () => {
  const file = path.join(tmp, 'restart.db');
  let s = await serve({ store: await SqliteStore.open(file) });
  let id;
  try {
    id = (await s.call('POST', '/api/templates', T)).body.id;
    assert.equal((await s.call('PUT', `/api/templates/${id}`, { ...T, name: 'Kept', rev: 1 })).status, 200);
  } finally {
    await s.app.close();
    s.store.close();
  }
  s = await serve({ store: await SqliteStore.open(file) });
  try {
    const got = await s.call('GET', `/api/templates/${id}`);
    assert.deepEqual([got.body.name, got.body.rev, got.body.code.rust], ['Kept', 2, T.code.rust]);
    assert.equal(s.app.relay.used, s.store.stats().bytes);
  } finally {
    await s.app.close();
    s.store.close();
  }
  assert.ok(!fs.readFileSync(file).includes(id));
});

test('the private page lists templates made on the site, shows them (never their links) and deletes them', async () => {
  const { startAdmin } = await import('../server/admin.mjs');
  const { app, store, call } = await serve();
  const admin = await startAdmin({ port: 0, store, relay: app.relay, templates: app.templates });
  const port = admin.address().port;
  const get = (p) =>
    new Promise((resolve, reject) => {
      http.get({ host: '127.0.0.1', port, path: p, headers: { Host: `127.0.0.1:${port}` } }, (res) => {
        let b = '';
        res.on('data', (c) => (b += c));
        res.on('end', () => resolve({ status: res.statusCode, body: b, location: res.headers.location }));
      }).on('error', reject);
    });
  const post = (p, fields) =>
    new Promise((resolve, reject) => {
      const r = http.request(
        { host: '127.0.0.1', port, path: p, method: 'POST', headers: { Host: `127.0.0.1:${port}`, Origin: `http://127.0.0.1:${port}`, 'Content-Type': 'application/x-www-form-urlencoded' } },
        (res) => {
          res.resume();
          res.on('end', () => resolve({ status: res.statusCode, location: res.headers.location }));
        },
      );
      r.on('error', reject);
      r.end(new URLSearchParams(fields).toString());
    });
  try {
    const { id } = (await call('POST', '/api/templates', { ...T, name: 'Two <b>Sum</b>' })).body;
    const key = roomKey(id);
    const list = await get('/templates');
    assert.match(list.body, /Templates made on the site/);
    assert.match(list.body, /Two &lt;b&gt;Sum&lt;\/b&gt;/);
    assert.match(list.body, new RegExp(`/site-templates/${key}`));
    assert.match(list.body, /1 template made on the site/);
    assert.ok(!list.body.includes(id));
    const view = await get(`/site-templates/${key}`);
    assert.equal(view.status, 200);
    assert.match(view.body, /fn two_sum\(nums: &amp;\[i32\]/);
    assert.match(view.body, /Rust <span class="muted">\(rooms start in it\)/);
    assert.ok(!view.body.includes(id));
    assert.equal((await get(`/site-templates/${'0'.repeat(64)}`)).status, 404);
    assert.equal((await get('/site-templates/nope')).status, 404);
    // Deleting needs the box ticked, and frees its bytes.
    assert.equal((await post(`/site-templates/${key}/delete`, {})).status, 400);
    const del = await post(`/site-templates/${key}/delete`, { sure: '1' });
    assert.deepEqual([del.status, del.location], [303, '/templates?deleted=1']);
    assert.equal(store.linkTemplate(key), null);
    assert.equal(app.relay.used, store.stats().bytes);
    assert.equal((await call('GET', `/api/templates/${id}`)).status, 404);
    assert.equal((await post(`/site-templates/${key}/delete`, { sure: '1' })).status, 404);
  } finally {
    admin.close();
    await app.close();
  }
});
