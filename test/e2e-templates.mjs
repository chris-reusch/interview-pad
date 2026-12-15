// Templates made on the site, in a real browser (headless Chromium from the Playwright cache): the
// start page explains them; a new template gets its own link once something is typed, and says
// to bookmark it; code in all four languages is saved and comes back after a reload; "Make a room for
// a candidate" makes a room with that code and gives its link, which a candidate opens (and finds no
// way back to the template); a room that closes by itself (both told when, time added, warned near the
// end, then the candidate sent out while the interviewer keeps the code, and deletes it for good); two
// tabs that change the template are told so, and one can keep its version; deleting the template
// leaves its rooms alone; a link to nothing says so; another site's page can't write templates.
//
// Needs `npm run build` first. Runs on its own (no internet, no vendor folder needed).
//   node test/e2e-templates.mjs [--headed]
// Set CHROME=/path/to/chrome to use a different browser binary.

import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer } from '../server/server.mjs';
import { roomKey } from '../server/store.mjs';
import { roomOfKey } from '../web/src/schema.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const headed = process.argv.includes('--headed');

function findChrome() {
  if (process.env.CHROME) return process.env.CHROME;
  const base = path.join(os.homedir(), '.cache/ms-playwright');
  const dirs = fs.existsSync(base)
    ? fs.readdirSync(base).filter((d) => /^chromium-\d+$/.test(d)).sort((a, b) => b.split('-')[1] - a.split('-')[1])
    : [];
  for (const d of dirs) {
    for (const rel of ['chrome-linux64/chrome', 'chrome-linux/chrome']) {
      const p = path.join(base, d, rel);
      if (fs.existsSync(p)) return p;
    }
  }
  throw new Error('no Chromium found in ~/.cache/ms-playwright; set CHROME=/path/to/chrome');
}

let step = 0;
const log = (msg) => console.log(`${String(++step).padStart(2)}. ${msg}`);

/** An editor's text (in `sel`), without the hint that an empty one shows. */
const readEditor = (page, sel) =>
  page.evaluate(
    (sel) =>
      [...document.querySelectorAll(`${sel} .cm-line`)]
        .map((l) => (l.querySelector('.cm-placeholder') ? '' : l.textContent))
        .join('\n'),
    sel,
  );
const waitCode = (page, sel, code) =>
  page
    .waitForFunction(
      ({ sel, code }) =>
        [...document.querySelectorAll(`${sel} .cm-line`)]
          .map((l) => (l.querySelector('.cm-placeholder') ? '' : l.textContent))
          .join('\n') === code,
      { sel, code },
      { timeout: 15_000 },
    )
    .catch(async (err) => {
      throw new Error(`${err.message}; ${sel} shows ${JSON.stringify(await readEditor(page, sel))}`);
    });

/** Replace what the template's editor holds (the tab shown) with `text`, as typing would. */
async function typeCode(page, text) {
  await page.click('#tpl-editor .cm-content');
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.insertText(text);
}
const saved = (page) => page.waitForFunction(() => document.getElementById('tpl-save').dataset.state === 'saved', null, { timeout: 15_000 });

const app = await startServer({ port: 0, publicDir: path.join(root, 'dist/public') });
const pub = `http://127.0.0.1:${app.port}`;
// What the server answered requests from another site's page.
const foreign = [];
app.server.prependListener('request', (req, res) => {
  if (/^http:\/\/localhost:/.test(req.headers.origin || '')) res.on('finish', () => foreign.push(`${req.method} ${res.statusCode}`));
});
// Another site, whose page tries to write a template through the API.
const evil = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html' });
  res.end('<!doctype html><title>evil</title>');
});
await new Promise((r) => evil.listen(0, '127.0.0.1', r));

const browser = await chromium.launch({ executablePath: findChrome(), headless: !headed, args: ['--no-sandbox'] });
const problems = [];
const watch = (page, what) => {
  page.on('pageerror', (err) => problems.push(`${what} error: ${err.message}`));
  page.on('console', (m) => m.type() === 'error' && !/the server responded with a status of (404|409)/.test(m.text()) && problems.push(`${what} console: ${m.text()}`));
};
try {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await ctx.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: pub });
  const page = await ctx.newPage();
  watch(page, 'template page');
  const py = 'def two_sum(nums, target):\n    """Return the indexes of the two numbers that add up to target."""\n    pass\n';
  const js = 'function twoSum(nums, target) {\n  return [];\n}\n';
  const rs = 'fn two_sum(nums: &[i32], target: i32) -> Vec<usize> {\n    vec![]\n}\n';
  const cc = '#include <vector>\n\nstd::vector<int> twoSum(const std::vector<int>& nums, int target) {\n    return {};\n}\n';

  // 1. The start page explains templates, and that there are no accounts.
  await page.goto(pub);
  const intro = await page.textContent('.tpl-intro');
  assert.match(intro, /no accounts or profiles/);
  assert.match(intro, /bookmark it/);
  await page.click('a:has-text("New template")');
  await page.waitForURL(`${pub}/t/new`);
  assert.match(await page.textContent('#tpl-keep'), /No accounts here/);
  assert.equal(await page.isDisabled('#tpl-start'), true);
  assert.equal(await page.isVisible('#tpl-link-row'), false);
  assert.equal(app.store.stats().linkTemplates, 0); // nothing saved before anything is typed
  log('the start page explains templates (no accounts: bookmark the link); /t/new saves nothing yet');

  // 2. Typing saves it under its own link, which the page then shows and asks to bookmark.
  await page.fill('#tpl-name', 'Two Sum, then follow-ups');
  await page.waitForURL(/\/t\/[a-km-np-z2-9]{16}$/);
  const id = /\/t\/([a-z2-9]{16})$/.exec(page.url())[1];
  await saved(page);
  const keep = await page.textContent('#tpl-keep');
  assert.match(keep, /Bookmark this page: its link is the only way back to this template/);
  assert.match(keep, /no profiles or sign-ins/);
  assert.equal(await page.inputValue('#tpl-link'), `${pub}/t/${id}`);
  assert.equal(await page.title(), 'Two Sum, then follow-ups · Interview Pad template');
  await page.click('#tpl-copy');
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), `${pub}/t/${id}`);
  log(`typing a name saved it as ${pub}/t/${id}; the page shows the link, says to bookmark it, and copies it`);

  // 3. Code in all four languages; rooms start in Rust.
  await typeCode(page, py);
  await page.click('#tpl-tab-javascript');
  assert.match(await page.textContent('#tpl-tab-javascript'), /\(empty\)/);
  await typeCode(page, js);
  await page.click('#tpl-tab-rust');
  await typeCode(page, rs);
  await page.click('#tpl-tab-cpp');
  assert.match(await page.textContent('#tpl-tab-cpp'), /C\+\+.*\(empty\)/);
  await typeCode(page, cc);
  await page.selectOption('#tpl-lang', 'rust');
  await saved(page);
  const row = app.store.linkTemplate(roomKey(id));
  assert.deepEqual(row.code, { python: py, javascript: js, rust: rs, cpp: cc });
  assert.equal(row.lang, 'rust');
  assert.equal(row.name, 'Two Sum, then follow-ups');
  assert.equal(app.store.linkTemplate(id), null); // kept under the hash of its link only
  log('code in Python, JavaScript, Rust and C++ was saved, with rooms starting in Rust');

  // 4. A reload brings it all back; the start page lists it, for this browser only.
  await page.reload();
  await saved(page);
  assert.equal(await page.inputValue('#tpl-name'), 'Two Sum, then follow-ups');
  assert.equal(await page.inputValue('#tpl-lang'), 'rust');
  await waitCode(page, '#tpl-editor', rs);
  await page.click('#tpl-tab-python');
  await waitCode(page, '#tpl-editor', py);
  await page.click('#tpl-tab-javascript');
  await waitCode(page, '#tpl-editor', js);
  await page.click('#tpl-tab-cpp');
  await waitCode(page, '#tpl-editor', cc);
  await page.goto(pub);
  assert.match(await page.textContent('#recent-tpls'), /Two Sum, then follow-ups/);
  await page.click('#recent-tpls a');
  await page.waitForURL(`${pub}/t/${id}`);
  await saved(page);
  log('after a reload the name, language and all four files are back; the start page lists it');

  // 5. Make a room for a candidate: the dialog gives its link, and the page lists the room. It closes
  // by itself in two hours unless picked otherwise.
  assert.equal(await page.inputValue('#tpl-close-after'), '120');
  await page.click('#tpl-start');
  await page.waitForSelector('#room-dialog[open]');
  const link = await page.inputValue('#room-link');
  const room = new RegExp(`^${pub}/r/([a-z2-9]{12})$`).exec(link)?.[1];
  assert.ok(room, link);
  await page.click('#room-copy');
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), link);
  assert.deepEqual(app.store.get(roomKey(room)).code, { python: py, javascript: js, rust: rs, cpp: cc });
  assert.ok(Math.abs(app.store.sealOf(roomKey(room)).closes - (Date.now() + 120 * 60_000)) < 10_000);
  assert.match(await page.textContent('#room-closes'), /It closes by itself at .+ \(in 2 hours\)/);
  // This browser keeps the room's key, which closes the room after the interview; the dialog also
  // gives the interviewer their own link, with the key.
  const keys = JSON.parse(await page.evaluate(() => localStorage.getItem('ip:keys')));
  assert.equal(roomOfKey(keys[room].k), room);
  assert.equal(await page.inputValue('#room-own'), `${link}#key=${keys[room].k}`);
  // It can have a name, which the page's list then shows too.
  await page.fill('#room-title-input', 'Two Sum with Sam');
  await page.click('#room-title-save');
  await page.waitForFunction(() => document.getElementById('room-title-note').textContent === 'It’s called “Two Sum with Sam” now.');
  assert.equal(app.store.titleOf(roomKey(room)), 'Two Sum with Sam');
  await page.click('#room-close');
  assert.match(await page.textContent('#tpl-rooms'), /Rooms made from it in this browser:\s*Two Sum with Sam made just now, closes /);
  log(`“Make a room for a candidate” made ${link}, with the template’s code, closing by itself in 2 hours; its link was copied, and it was named`);

  // 6. The candidate opens the room: the template's code, in Rust first, and no way back to the template.
  const candCtx = await browser.newContext();
  const cand = await candCtx.newPage();
  watch(cand, 'candidate’s room page');
  await cand.goto(link);
  await cand.waitForSelector('#name-dialog[open]');
  await cand.waitForFunction(() => document.getElementById('name-title').textContent === 'Join “Two Sum with Sam”');
  await cand.fill('#name-input', 'Sam');
  await cand.click('#name-submit');
  await waitCode(cand, '#editor', rs);
  assert.equal(await cand.innerText('#room-name'), 'Two Sum with Sam');
  assert.equal(await cand.inputValue('#lang'), 'rust');
  await cand.selectOption('#lang', 'python');
  await waitCode(cand, '#editor', py);
  await cand.selectOption('#lang', 'cpp');
  await waitCode(cand, '#editor', cc);
  await cand.selectOption('#lang', 'javascript');
  await waitCode(cand, '#editor', js);
  assert.ok(!(await cand.content()).includes(id));
  assert.ok(!(await cand.evaluate(() => JSON.stringify(localStorage))).includes(id));
  assert.equal(await cand.evaluate(() => localStorage.getItem('ip:keys')), null);
  assert.equal(await cand.isVisible('#close-room'), false);
  // The interviewer opens it from the template's page too.
  await page.click('#tpl-rooms a');
  await page.waitForURL(link);
  await page.waitForSelector('#name-dialog[open]');
  await page.fill('#name-input', 'Robin');
  await page.click('#name-submit');
  await waitCode(page, '#editor', js); // the room is in JavaScript now: the candidate switched it
  assert.equal(await page.isVisible('#close-room'), true); // the interviewer can close it
  await page.goBack();
  await saved(page);
  log('the candidate’s room has the code in all four languages, and nothing that leads to the template');

  // 7. A room that closes by itself, picked to close in 30 minutes: both see when; the interviewer adds
  // time and the candidate's page hears; near the end both are warned; when time is up the candidate
  // is sent out and forgets the room, while the interviewer keeps the code, read-only, sees it again
  // after a reload, and deletes it for good.
  await page.selectOption('#tpl-close-after', '30');
  await page.click('#tpl-start');
  await page.waitForSelector('#room-dialog[open]');
  assert.match(await page.textContent('#room-closes'), /It closes by itself at .+ \(in 30 minutes\)/);
  const link2 = await page.inputValue('#room-link');
  const room2 = new RegExp(`^${pub}/r/([a-z2-9]{12})$`).exec(link2)[1];
  const closes0 = app.store.sealOf(roomKey(room2)).closes;
  assert.ok(Math.abs(closes0 - (Date.now() + 30 * 60_000)) < 10_000);
  // This dialog has nothing of the first room's name. A name that's only typed, with “Open the room” clicked straight
  // after, counts too.
  assert.deepEqual([await page.inputValue('#room-title-input'), await page.textContent('#room-title-note')], ['', '']);
  assert.match(await page.textContent('#tpl-rooms'), /Room \S+ made just now, closes .*Two Sum with Sam made /);
  await page.fill('#room-title-input', 'Follow-ups');
  await page.click('#room-open');
  await page.waitForURL(link2);
  await page.waitForFunction(() => document.getElementById('room-name').textContent === 'Follow-ups');
  assert.equal(app.store.titleOf(roomKey(room2)), 'Follow-ups');
  await cand.goto(link2);
  await waitCode(page, '#editor', rs);
  await waitCode(cand, '#editor', rs);
  for (const p of [page, cand]) await p.waitForFunction(() => /^Closes at /.test(document.getElementById('closes').textContent));
  assert.equal(await page.isVisible('#add-time'), true);
  assert.equal(await cand.isVisible('#add-time'), false);
  const was = await cand.textContent('#closes');
  await page.click('#add-time');
  await page.waitForFunction(() => /now closes at/.test(document.getElementById('toast').textContent));
  assert.equal(app.store.sealOf(roomKey(room2)).closes, closes0 + 30 * 60_000);
  await cand.waitForFunction((was) => /^Closes at /.test(document.getElementById('closes').textContent) && document.getElementById('closes').textContent !== was, was);
  const answer = 'fn main() {\n    println!("done");\n}';
  await cand.click('#editor .cm-content');
  await cand.keyboard.press('ControlOrMeta+a');
  await cand.keyboard.insertText(answer);
  for (const end = Date.now() + 15_000; app.relay.rooms.get(room2)?.row?.code.rust !== answer; ) {
    if (Date.now() > end) throw new Error('the candidate’s code never reached the server');
    await new Promise((r) => setTimeout(r, 100));
  }
  app.relay.setCloses(room2, Date.now() + 5 * 60_000 - 2000);
  for (const p of [page, cand]) {
    await p.waitForFunction(() => document.getElementById('closes').textContent === 'Closes in 5 min' && document.getElementById('closes').dataset.soon === 'true');
  }
  assert.equal(await cand.textContent('#toast'), 'This room closes in 5 minutes.');
  assert.match(await page.textContent('#toast'), /^This room closes in 5 minutes: “\+30 min”/);
  app.relay.setCloses(room2, Date.now() - 1000);
  assert.equal(app.relay.closeDue(), 1);
  await cand.waitForSelector('#closed:not([hidden])');
  assert.match(await cand.textContent('#closed-text'), /Only the person who made the room can still see its code/);
  assert.equal(await cand.evaluate((r) => localStorage.getItem(`ip:doc:${r}`), room2), null);
  await page.waitForSelector('#kept:not([hidden])');
  assert.equal(await page.textContent('#kept-title'), 'Time’s up: this room is closed');
  await waitCode(page, '#editor', answer);
  assert.equal(await page.isVisible('#closes'), false);
  assert.equal(await page.isVisible('#add-time'), false);
  assert.equal(await page.innerText('#room-name'), 'Follow-ups');
  const sealed = app.store.sealedCode(roomKey(room2));
  assert.ok(sealed && !Buffer.from(sealed).includes('done'));
  // Later: the room's link in this browser shows the code the server kept, in every language.
  await page.reload();
  await page.waitForSelector('#kept:not([hidden])');
  await waitCode(page, '#editor', answer);
  assert.equal(await page.isVisible('.side-pane'), false);
  await page.selectOption('#lang', 'python');
  await waitCode(page, '#editor', py);
  page.once('dialog', (d) => d.accept());
  await page.click('#kept-forget');
  await page.waitForSelector('#closed:not([hidden])');
  assert.match(await page.textContent('#closed-text'), /you deleted its code for good/);
  assert.equal(app.store.sealedCode(roomKey(room2)), null);
  assert.ok(app.store.closedAt(roomKey(room2)));
  assert.ok(!(await page.evaluate(() => localStorage.getItem('ip:keys'))).includes(room2));
  await page.goto(`${pub}/t/${id}`);
  await saved(page);
  log('a room picked to close in 30 minutes: time added and heard, both warned near the end, then the candidate was sent out and the interviewer kept the code (sealed on the server) until deleting it');

  // 8. Two tabs: the second one's save is turned down, says so, and can keep its version.
  const tab2 = await ctx.newPage();
  watch(tab2, 'second tab');
  await tab2.goto(`${pub}/t/${id}`);
  await saved(tab2);
  await page.fill('#tpl-name', 'Two Sum (tab 1)');
  await saved(page);
  await tab2.fill('#tpl-name', 'Two Sum (tab 2)');
  await tab2.waitForFunction(() => document.getElementById('tpl-save').dataset.state === 'conflict');
  assert.match(await tab2.textContent('#tpl-save'), /changed elsewhere/);
  assert.equal(app.store.linkTemplate(roomKey(id)).name, 'Two Sum (tab 1)');
  await tab2.click('button:has-text("Keep mine")');
  await saved(tab2);
  assert.equal(app.store.linkTemplate(roomKey(id)).name, 'Two Sum (tab 2)');
  await page.reload();
  await saved(page);
  assert.equal(await page.inputValue('#tpl-name'), 'Two Sum (tab 2)');
  await tab2.close();
  log('a save from a stale tab was turned down and said so; “Keep mine” then saved it');

  // 9. Another site's page can't write templates or start rooms, with or without CORS.
  const evilPage = await ctx.newPage();
  await evilPage.goto(`http://localhost:${evil.address().port}/`);
  const tried = await evilPage.evaluate(async ({ pub, id }) => {
    const out = [];
    for (const [url, init] of [
      [`${pub}/api/templates`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"name":"planted"}' }],
      [`${pub}/api/templates`, { method: 'POST', mode: 'no-cors', headers: { 'Content-Type': 'text/plain' }, body: '{"name":"planted"}' }],
      [`${pub}/api/templates/${id}/rooms`, { method: 'POST', mode: 'no-cors', body: '{}' }],
      [`${pub}/api/templates/${id}`, { method: 'DELETE' }],
      [`${pub}/api/templates/${id}`, {}],
    ]) {
      try {
        const r = await fetch(url, init);
        out.push(r.type === 'opaque' ? 'opaque' : r.status);
      } catch {
        out.push('blocked');
      }
    }
    return out;
  }, { pub, id });
  // CORS stops the first, fourth and fifth (the server answers their preflight or request with 403 and
  // no CORS headers); the no-cors ones reach the server, which turns them down (403: another site's
  // Origin), and their answers are blocked as well (Cross-Origin-Resource-Policy: same-origin).
  assert.deepEqual(tried, ['blocked', 'blocked', 'blocked', 'blocked', 'blocked']);
  assert.ok(foreign.filter((x) => x === 'POST 403').length >= 2, foreign.join(', ')); // the no-cors ones got there
  assert.ok(foreign.every((x) => / 403$/.test(x)), foreign.join(', '));
  assert.equal(app.store.stats().linkTemplates, 1);
  assert.equal(app.store.linkTemplate(roomKey(id)).name, 'Two Sum (tab 2)');
  assert.equal(app.store.stats().rooms, 1);
  await evilPage.close();
  log(`another site’s page couldn’t make, change, delete or read a template, or start a room from one (server: ${foreign.join(', ')})`);

  // 10. Deleting the template: its link stops working; the room keeps its code.
  page.once('dialog', (d) => d.accept());
  await page.click('#tpl-delete');
  await page.waitForURL(`${pub}/`);
  assert.match(await page.textContent('#toast'), /Template deleted/);
  assert.equal(await page.isVisible('#recent-tpls'), false);
  assert.equal(app.store.stats().linkTemplates, 0);
  assert.deepEqual(app.store.get(roomKey(room)).code, { python: py, javascript: js, rust: rs, cpp: cc });
  await page.goto(`${pub}/t/${id}`);
  await page.waitForFunction(() => /No template at this link/.test(document.getElementById('tpl-keep').textContent));
  assert.equal(await page.isVisible('#tpl-pane'), false);
  log('deleting it took it off the start page and its link now says “No template at this link”; the room kept its code');

  // 11. Nothing at all was saved by visiting /t/new and leaving.
  await page.goto(`${pub}/t/new`);
  await page.goto(pub);
  assert.equal(app.store.stats().linkTemplates, 0);
  log('opening /t/new and leaving without typing saved nothing');

  await candCtx.close();
  assert.deepEqual(problems, []);
  console.log('\nall good');
} catch (err) {
  console.error('\nFAILED:', err);
  if (problems.length) console.error('problems seen:\n  ' + problems.join('\n  '));
  process.exitCode = 1;
} finally {
  await browser.close();
  evil.close();
  await app.close();
}
