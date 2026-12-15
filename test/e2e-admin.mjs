// The private page in a real browser (headless Chromium from the Playwright cache): its forms are
// taken (a browser's form POST has to pass the page's own Origin check, which the unit tests can only
// fake), a template is added and given code in all four languages, a room is made from it, with a name for
// everyone in it and another only for this page, the link the page gives opens that room with the template's
// code in each language, the room is renamed and found by its name, and the template is deleted.
// Also: a POST from another site is refused, even with a browser's own form.
// Then closing rooms: the interviewer's own link (with the room's key) lets their page close the room,
// which sends the candidate out and keeps the code for that key alone (this page can't show it); and the
// page's own Close room form closes another.
//
// Needs `npm run build` first. Runs on its own (no internet, no vendor folder needed).
//   node test/e2e-admin.mjs [--headed]
// Set CHROME=/path/to/chrome to use a different browser binary.

import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer } from '../server/server.mjs';
import { startAdmin } from '../server/admin.mjs';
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

/** Wait until the editor shows `code`, and nothing else. */
const waitCode = (page, code) =>
  page
    .waitForFunction((code) => [...document.querySelectorAll('#editor .cm-line')].map((l) => l.textContent).join('\n') === code, code, { timeout: 15_000 })
    .catch(async (err) => {
      throw new Error(`${err.message}; the editor shows ${JSON.stringify(await readEditor(page))}`);
    });

const readEditor = (page) => page.$$eval('#editor .cm-line', (lines) => lines.map((l) => l.textContent).join('\n'));

const app = await startServer({ port: 0, publicDir: path.join(root, 'dist/public') });
const pub = `http://127.0.0.1:${app.port}`;
const admin = await startAdmin({ port: 0, store: app.store, relay: app.relay, publicUrl: pub });
const priv = `http://127.0.0.1:${admin.address().port}`;
// Another site, whose page holds a form aimed at the private page.
const evil = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html' });
  res.end(`<form method="post" action="${priv}/templates/new"><input name="name" value="planted"><button>Go</button></form>`);
});
await new Promise((r) => evil.listen(0, '127.0.0.1', r));

const browser = await chromium.launch({ executablePath: findChrome(), headless: !headed, args: ['--no-sandbox'] });
const problems = [];
try {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await ctx.newPage();
  page.on('pageerror', (err) => problems.push(`private page error: ${err.message}`));
  const code = 'def two_sum(nums, target):\n    seen = {}\n    for i, n in enumerate(nums):\n        pass\n';

  // 1. A template, through the page's own form.
  await page.goto(`${priv}/templates/new`);
  await page.fill('input[name=name]', 'Two sum');
  await page.selectOption('select[name=lang]', 'python');
  await page.fill('textarea[name=python]', code);
  await page.click('button:has-text("Add template")');
  await page.waitForURL(/\/templates\/\d+\?saved=1$/);
  assert.match(await page.textContent('body'), /Saved\./);
  const tid = Number(/\/templates\/(\d+)/.exec(page.url())[1]);
  assert.deepEqual(app.store.template(tid).code, { python: code, javascript: null, rust: null, cpp: null });
  log('a template was added through its form (the browser’s POST passed the Origin check)');

  // 2. Changed: JavaScript, Rust and C++ too.
  const js = 'function twoSum(nums, target) {\n  return [];\n}\n';
  const rs = 'fn two_sum(nums: &[i32], target: i32) -> Vec<usize> {\n    vec![]\n}\n';
  const cc = '#include <vector>\n\nstd::vector<int> twoSum(const std::vector<int>& nums, int target) {\n    return {};\n}\n';
  await page.fill('textarea[name=javascript]', js);
  await page.fill('textarea[name=rust]', rs);
  await page.fill('textarea[name=cpp]', cc);
  await page.click('button:has-text("Save template")');
  await page.waitForURL(/\?saved=1$/);
  assert.deepEqual(app.store.template(tid).code, { python: code, javascript: js, rust: rs, cpp: cc });
  log('the template was changed: code in all four languages');

  // 3. A named room from it; the page shows its link this once.
  await page.goto(`${priv}/templates`);
  await page.click('a:has-text("New room from it")');
  await page.fill('input[name=title]', 'Interview with Sam');
  await page.fill('input[name=name]', 'Alex, backend');
  assert.equal(await page.inputValue('select[name=template]'), String(tid));
  await page.click('button:has-text("Make the room")');
  await page.waitForURL(/\/room\/[0-9a-f]{64}\?made=/);
  const link = (await page.textContent('.note .link')).trim();
  const id = new RegExp(`^${pub}/r/([a-z2-9]{12})$`).exec(link)?.[1];
  assert.ok(id, link);
  const ownLink = (await page.locator('.note .link').nth(1).textContent()).trim();
  const ownKey = new RegExp(`^${pub}/r/${id}#key=([a-z2-9]{24})$`).exec(ownLink)?.[1];
  assert.ok(ownKey && roomOfKey(ownKey) === id, ownLink);
  assert.match(await page.textContent('h2'), /Alex, backend/);
  assert.match(await page.textContent('body'), /In the room it’s called “Interview with Sam”/);
  log(`a room named “Alex, backend” was made from it; its link: ${link}, and the interviewer’s own, with the room’s key`);

  // 4. Someone opens that link: the template's code is there.
  const guestCtx = await browser.newContext();
  const guest = await guestCtx.newPage();
  guest.on('pageerror', (err) => problems.push(`room page error: ${err.message}`));
  await guest.goto(link);
  await guest.waitForSelector('#name-dialog[open]');
  await guest.fill('#name-input', 'Alex');
  await guest.click('#name-submit');
  await waitCode(guest, code);
  assert.equal(await guest.$eval('#save-state', (e) => e.textContent), 'Saved');
  await guest.selectOption('#lang', 'javascript');
  await waitCode(guest, js);
  await guest.selectOption('#lang', 'rust');
  await waitCode(guest, rs);
  await guest.selectOption('#lang', 'cpp');
  await waitCode(guest, cc);
  await guest.selectOption('#lang', 'python');
  await waitCode(guest, code);
  // It's called what the page said everyone in it would see; this page's own name for it is nowhere there.
  assert.equal(await guest.innerText('#room-name'), 'Interview with Sam');
  assert.ok(!(await guest.evaluate(() => document.documentElement.outerHTML + JSON.stringify(localStorage))).includes('Alex, backend'));
  log('opening the link (after giving a name) shows the template’s code, saved, in Python, JavaScript, Rust and C++, and the room’s name');

  // 5. The visit is on the room's page; rename it; find it by its new name.
  await page.goto(`${priv}/room/${roomKey(id)}`);
  assert.match(await page.textContent('body'), /127\.0\.0\.1/);
  assert.doesNotMatch(await page.textContent('body'), new RegExp(id)); // the link isn't shown again
  await page.fill('form[action$="/name"] input[name=name]', 'Alex, backend, round 2');
  await page.click('form[action$="/name"] button');
  await page.waitForURL(new RegExp(`/room/${roomKey(id)}$`));
  assert.match(await page.textContent('h2'), /Alex, backend, round 2/);
  assert.equal(await guest.innerText('#room-name'), 'Interview with Sam');
  for (const q of ['round+2', 'with+sam']) {
    await page.goto(`${priv}/?q=${q}`);
    assert.match(await page.textContent('table'), /Alex, backend, round 2 “Interview with Sam”/);
  }
  log('the visit shows on the room’s page; the room was renamed there, and found by either name');

  // 6. Another site's form can't add a template.
  const evilPage = await ctx.newPage();
  await evilPage.goto(`http://localhost:${evil.address().port}/`);
  await Promise.all([evilPage.waitForNavigation(), evilPage.click('button')]);
  assert.match(await evilPage.textContent('body'), /only taken from this page’s own forms/);
  assert.equal(app.store.templates().length, 1);
  log('another site’s form was refused (403)');

  // 7. Deleting the template needs the box ticked; the room keeps its code.
  await page.goto(`${priv}/templates/${tid}`);
  await page.check('input[name=sure]');
  await page.click('button:has-text("Delete template")');
  await page.waitForURL(/\/templates\?deleted=1$/);
  assert.equal(app.store.template(tid), null);
  assert.equal(app.store.get(roomKey(id)).code.python, code);
  log('the template was deleted; the room made from it kept its code');

  // 8. The interviewer opens their own link: the key stays in their browser and leaves the address
  // bar, and their page can close the room (Alex's can't). Closing it sends Alex out.
  const hostCtx = await browser.newContext();
  const host = await hostCtx.newPage();
  host.on('pageerror', (err) => problems.push(`interviewer page error: ${err.message}`));
  await host.goto(ownLink);
  await host.waitForSelector('#name-dialog[open]');
  await host.fill('#name-input', 'Sam');
  await host.click('#name-submit');
  await waitCode(host, code);
  assert.equal(host.url(), link);
  assert.equal(await host.isVisible('#close-room'), true);
  assert.equal(await guest.isVisible('#close-room'), false);
  // The key names the room, too: Alex's page and this one show the new name.
  await host.click('#room-name button');
  await host.fill('#rename-input', 'Second interview');
  await host.keyboard.press('Enter');
  await guest.waitForFunction(() => document.getElementById('room-name').textContent === 'Second interview');
  await page.goto(`${priv}/room/${roomKey(id)}`);
  assert.match(await page.textContent('body'), /In the room it’s called “Second interview”/);
  await host.click('#close-room');
  await host.click('#close-confirm');
  await guest.waitForSelector('#closed:not([hidden])');
  await host.waitForFunction(() => /Room closed/.test(document.querySelector('#conn').textContent));
  await host.waitForSelector('#kept:not([hidden])');
  assert.equal(await readEditor(host), code); // the interviewer keeps the code on screen
  assert.equal(app.store.get(roomKey(id)), null);
  assert.ok(app.store.sealedCode(roomKey(id)));
  await page.goto(`${priv}/room/${roomKey(id)}`);
  const closedPage = await page.textContent('body');
  assert.match(closedPage, /Closed/);
  assert.match(closedPage, /Its code is kept, sealed with the room’s key/);
  assert.ok(!closedPage.includes(code.split('\n')[0]) && !closedPage.includes('Second interview'));
  // The own link, opened anew (another browser), shows the interviewer the code the server kept.
  const laterCtx = await browser.newContext();
  const later = await laterCtx.newPage();
  later.on('pageerror', (err) => problems.push(`interviewer's later page error: ${err.message}`));
  await later.goto(ownLink);
  await later.waitForSelector('#kept:not([hidden])');
  await waitCode(later, code);
  assert.equal(await later.innerText('#room-name'), 'Second interview');
  await laterCtx.close();
  log('the interviewer’s own link let their page close the room: Alex was sent out, the code is kept sealed (the private page can’t show it), and the own link shows it again in any browser');

  // 9. The private page's own Close room, through its form: someone in that room is sent out.
  await page.goto(`${priv}/new`);
  await page.fill('input[name=name]', 'Closed from here');
  await page.click('button:has-text("Make the room")');
  await page.waitForURL(/\/room\/[0-9a-f]{64}\?made=/);
  const link2 = (await page.textContent('.note .link')).trim();
  const other = await guestCtx.newPage();
  other.on('pageerror', (err) => problems.push(`second room page error: ${err.message}`));
  await other.goto(link2);
  await other.waitForSelector('#editor .cm-content');
  await other.waitForFunction(() => document.querySelector('#conn').textContent.startsWith('Live'));
  await page.goto(`${priv}/room/${roomKey(/\/r\/([a-z2-9]{12})$/.exec(link2)[1])}`);
  await page.check('form[action$="/close"] input[name=sure]');
  await page.click('form[action$="/close"] button');
  await page.waitForURL(/\/room\/[0-9a-f]{64}$/);
  assert.match(await page.textContent('body'), /Closed/);
  await other.waitForSelector('#closed:not([hidden])');
  log('the private page’s Close room form closed another room, and sent the person in it out');

  assert.deepEqual(problems, []);
  console.log('\nall good');
} catch (err) {
  console.error('\nFAILED:', err);
  if (problems.length) console.error('problems seen:\n  ' + problems.join('\n  '));
  process.exitCode = 1;
} finally {
  await browser.close();
  admin.close();
  evil.close();
  await app.close();
}
