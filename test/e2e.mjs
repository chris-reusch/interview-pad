// End-to-end check in real browsers (headless Chromium from the Playwright cache). Three people share a
// room, which its maker named on the start page and renames, for everyone in it: live edits both ways
// (including at the same time); either side presses Run and the code runs
// in their own browser while the output reaches everyone, and the console keeps the earlier runs;
// tracebacks, stdin (and folding its box away), streaming output, Stop from the other side, packages,
// the worker sandbox, two Runs at once; then
// JavaScript (Node-style output, errors, its sandbox, Stop) and Rust (compiled in the browser: stdin,
// warnings, compile errors, panics, deep recursion, tests, Stop while compiling and while running),
// and back to Python; a reload, a newcomer whose browser can't reach jsDelivr (Python comes from this
// server's copy), a runner leaving mid-run; then the code saved on the server: the size limit, everyone
// leaving and a new browser getting the code back, and an old copy coming back without doubling it;
// and a Rust room whose language and code arrive in one go (a reload, a newcomer) showing its code once;
// a first person who hasn't given a name, or whose page is asleep, not holding up the next one;
// then a room closed after the interview: the candidate sent out and their browser forgetting it, the
// link dead, and the code and the room's name kept for the interviewer alone (sealed on the server, shown read-only).
//
// Needs `npm run build` first, internet access (Pyodide comes from jsDelivr first), and the /vendor/
// folder (`node scripts/vendor.mjs ~/interview-pad/vendor`; VENDOR_DIR says where, if elsewhere).
//   node test/e2e.mjs [--shots DIR] [--headed] [--url https://deployed.example]
// --url tests a running deployment instead of starting a server here, and closes the rooms it opened there.
// Set CHROME=/path/to/chrome to use a different browser binary.

import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as Y from 'yjs';
import { startServer } from '../server/server.mjs';
import { roomKey } from '../server/store.mjs';
import { LANGS } from '../web/src/langs.js';
import { KEEP_RUNS } from '../web/src/history.js';
import { MAX_CODE_CHARS, fnv1a } from '../web/src/schema.js';
import { parseCopy } from '../web/src/saving.js';
import { ROOM_LOCK } from '../web/src/provider.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const shots = args.includes('--shots') ? path.resolve(args[args.indexOf('--shots') + 1]) : null;
const headed = args.includes('--headed');
const remote = args.includes('--url') ? args[args.indexOf('--url') + 1].replace(/\/+$/, '') : null;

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
const t0 = Date.now();
function log(msg) {
  console.log(`${String(++step).padStart(2)}. ${msg}  (${((Date.now() - t0) / 1000).toFixed(1)} s)`);
}

// ---- page helpers

const readEditor = (page, sel = '#editor') => page.$$eval(`${sel} .cm-line`, (lines) => lines.map((l) => l.textContent).join('\n'));

async function setEditor(page, text, sel = '#editor') {
  await page.click(`${sel} .cm-content`);
  await page.keyboard.press('ControlOrMeta+a');
  if (text) await page.keyboard.insertText(text);
  else await page.keyboard.press('Backspace');
}

async function waitEditor(page, expected, sel = '#editor') {
  await page.waitForFunction(
    ({ sel, expected }) => [...document.querySelectorAll(`${sel} .cm-line`)].map((l) => l.textContent).join('\n') === expected,
    { sel, expected },
    { timeout: 10_000 },
  ).catch(async (e) => {
    const [want, got] = [expected.split('\n'), (await readEditor(page, sel)).split('\n')];
    const i = want.findIndex((l, n) => l !== got[n]);
    throw new Error(`the editor doesn’t show the code: line ${i + 1} is ${JSON.stringify(got[i])}, not ${JSON.stringify(want[i])} (${got.length} lines, not ${want.length})`, { cause: e });
  });
}

/** The newest run's output (the console has a section per run). */
const output = (page) => page.$eval('#output', (e) => e.querySelector('.run.newest .run-out')?.textContent ?? '');
/** The console's sections, oldest first: their headers and outputs. */
const runs = (page) =>
  page.$$eval('#output .run:not([hidden])', (els) =>
    els.map((e) => ({
      head: `${e.querySelector('.run-tag').textContent} · ${e.querySelector('.run-detail').textContent}`,
      time: e.querySelector('.run-time').textContent,
      out: e.querySelector('.run-out').textContent,
      open: e.open,
    })),
  );
const status = (page) => page.$eval('#run-status', (e) => e.textContent);
const hint = (page) => page.$eval('#run-hint', (e) => e.textContent);
const people = (page) => page.$$eval('#people .pname', (els) => els.map((e) => e.textContent));
/** The room's name at the top, as `page` shows it: '' when there's none to see, and whether clicking it renames the room. */
const roomName = (page) =>
  page.$eval('#room-name', (e) => ({ text: e.checkVisibility() ? e.innerText : '', mine: !!e.querySelector('button'), tab: document.title }));
const waitRoomName = (page, text) =>
  page.waitForFunction((t) => { const e = document.querySelector('#room-name'); return (e.hidden ? '' : e.textContent) === t; }, text, { timeout: 10_000 });

async function waitOutput(page, needle, timeout = 20_000) {
  await page.waitForFunction((n) => (document.querySelector('#output .run.newest .run-out')?.textContent ?? '').includes(n), needle, { timeout });
}
async function waitStatus(page, needle, timeout = 20_000) {
  await page.waitForFunction((n) => document.querySelector('#run-status').textContent.includes(n), needle, { timeout });
}
async function waitPeople(page, n) {
  await page.waitForFunction((n) => document.querySelectorAll('#people .person').length === n, n, { timeout: 10_000 });
}
async function waitReady(page, timeout = 30_000) {
  await page.waitForFunction(() => !document.querySelector('#run').disabled, null, { timeout });
}

const made = []; // the rooms started here, with their keys: { room, key }
/** Press Start on the start page, and wait for the room's page. */
async function startRoom(page) {
  await page.click('#start-form button[type=submit]');
  await page.waitForURL(/\/r\/[a-z2-9]{12}$/);
  const room = page.url().split('/').pop();
  made.push({ room, key: await page.evaluate((r) => JSON.parse(localStorage.getItem('ip:keys'))[r].k, room) });
}
/** Close those rooms and delete their code, on a site that others use. */
async function closeRooms(base) {
  for (const body of made.map((m) => JSON.stringify(m))) {
    for (const action of ['close', 'forget']) {
      const r = await fetch(`${base}/api/rooms/${action}`, { method: 'POST', headers: { Origin: base, 'Content-Type': 'application/json' }, body });
      assert.ok(r.ok || r.status === 404, `${action}: ${r.status}`); // 404: closed already, or nothing was typed in it
    }
  }
  console.log(`the ${made.length} rooms opened on ${base} are closed, and their code is deleted`);
}

/** Set the code (as `who`), press Run (as `who`), wait until every page in `watch` shows that run's end. */
async function runCode(who, code, { watch = [who], finished = 'finished' } = {}) {
  await setEditor(who, code);
  for (const p of watch) await waitEditor(p, code);
  await waitReady(who);
  const next = Number(/^Run (\d+)/.exec(await status(who))?.[1] || 0) + 1;
  await who.click('#run');
  for (const p of watch) {
    await p.waitForFunction(
      ({ next, finished }) => {
        const t = document.querySelector('#run-status').textContent;
        return t.startsWith(`Run ${next} `) && t.includes(finished);
      },
      { next, finished },
      { timeout: 60_000 },
    );
  }
}

// ---- the test

const vendorDir = process.env.VENDOR_DIR || path.join(os.homedir(), 'interview-pad/vendor');
if (!remote && !fs.existsSync(vendorDir)) {
  console.error(`no ${vendorDir}: run \`node scripts/vendor.mjs ${vendorDir}\` first (or set VENDOR_DIR)`);
  process.exit(1);
}
const server = remote ? null : await startServer({ port: 0, publicDir: path.join(root, 'dist/public'), vendorDir });
const base = remote || `http://127.0.0.1:${server.port}`;
const browser = await chromium.launch({ executablePath: findChrome(), headless: !headed, args: ['--no-sandbox'] });
const problems = [];
const pages = new Map();
const consoleLog = [];
const watchPage = (page, who, { offline = false } = {}) => {
  pages.set(who, page);
  page.on('pageerror', (err) => problems.push(`${who} page error: ${err.message}`));
  page.on('console', (msg) => {
    consoleLog.push(`${who} ${msg.type()}: ${msg.text()}`);
    if (msg.type() !== 'error') return;
    const text = msg.text();
    // The sandbox check below provokes these on purpose.
    if (/Content Security Policy|Refused to connect|violates the following|NetworkError|Failed to execute 'send'/i.test(text)) return;
    // A browser cut off from jsDelivr logs its failed requests.
    if (offline && /Failed to load resource|ERR_FAILED/.test(text)) return;
    problems.push(`${who} console error: ${text}`);
  });
};

try {
  const hostCtx = await browser.newContext({ viewport: { width: 1360, height: 820 }, colorScheme: 'light' });
  const guestCtx = await browser.newContext({ viewport: { width: 1360, height: 820 }, colorScheme: 'dark' });
  const host = await hostCtx.newPage();
  const guest = await guestCtx.newPage();
  watchPage(host, 'host');
  watchPage(guest, 'guest');

  const pyReady = (page, timeout = 120_000) =>
    page.waitForFunction(() => /runs in your browser/.test(document.querySelector('#run-hint').textContent), null, { timeout });

  // 1. Alice starts a room, and names it. (The landing page links the licenses of what the site is built from.)
  await host.goto(base + '/');
  const licenses = await host.evaluate(async (href) => (await fetch(href)).text(), await host.$eval('a[href="/licenses.txt"]', (a) => a.href));
  for (const part of ['yjs 13.', '@codemirror/view', 'Rust: LICENSE-MIT', 'LLVM and lld', 'Pyodide: LICENSE', 'CPython: LICENSE']) {
    assert.ok(licenses.includes(part), `licenses.txt names ${part}`);
  }
  await host.fill('#start-name', 'Alice');
  await host.fill('#start-title', ' Sam’s  interview ');
  await startRoom(host);
  const roomUrl = host.url();
  await host.waitForSelector('#editor .cm-content');
  await host.waitForFunction(() => /def main\(\):/.test(document.querySelector('#editor .cm-content').textContent));
  // Shared memory is on (the Rust compiler's threads need it), so the page is cross-origin isolated.
  assert.equal(await host.evaluate(() => crossOriginIsolated), true);
  assert.deepEqual(await roomName(host), { text: 'Sam’s interview', mine: true, tab: 'Sam’s interview · Interview Pad' });
  log(`Alice started “Sam’s interview”, ${roomUrl.replace(base, '')}; the starter code is in the editor; the page is cross-origin isolated`);

  // 2. Bob joins through the invite link and is asked for a name. Both browsers load Python.
  await guest.goto(roomUrl);
  await guest.waitForSelector('#name-dialog[open]');
  await guest.waitForFunction(() => document.querySelector('#name-title').textContent === 'Join “Sam’s interview”', null, { timeout: 10_000 });
  await guest.fill('#name-input', 'Bob');
  await guest.click('#name-submit');
  await waitPeople(host, 2);
  await waitPeople(guest, 2);
  assert.deepEqual((await people(guest)).sort(), ['Alice', 'Bob']);
  await waitEditor(guest, await readEditor(host));
  await pyReady(host);
  await pyReady(guest);
  log(`Bob joined: both see ${JSON.stringify(await people(host))} and the same code; Python ready in both ("${await hint(guest)}")`);

  // 2a. Bob sees what the room is called, and only Alice can change it. He sees that at once, and a name is text
  // whatever is in it. Without a name, there's nothing of it on his page.
  assert.deepEqual(await roomName(guest), { text: 'Sam’s interview', mine: false, tab: 'Sam’s interview · Interview Pad' });
  const rename = async (page, text) => {
    await page.click('#room-name button');
    await page.waitForSelector('#rename-dialog[open]');
    await page.fill('#rename-input', text);
    await page.click('#rename-submit');
    await page.waitForSelector('#rename-dialog', { state: 'hidden' });
  };
  const markup = '<img src=x onerror="problems=1"><b>Round 1</b>';
  await rename(host, markup);
  await waitRoomName(guest, markup);
  assert.deepEqual(await roomName(guest), { text: markup, mine: false, tab: `${markup} · Interview Pad` });
  for (const page of [host, guest]) assert.equal(await page.$eval('#room-name', (e) => e.querySelectorAll('img, b').length), 0);
  await rename(host, '  ');
  await guest.waitForFunction(() => document.querySelector('#room-name').hidden, null, { timeout: 10_000 });
  assert.deepEqual(await roomName(guest), { text: '', mine: false, tab: 'Interview Pad' });
  assert.deepEqual(await roomName(host), { text: 'Name this room', mine: true, tab: 'Interview Pad' });
  await rename(host, 'Alice & Bob');
  await waitRoomName(guest, 'Alice & Bob');
  // Esc leaves the name as it is.
  await host.click('#room-name button');
  assert.equal(await host.inputValue('#rename-input'), 'Alice & Bob');
  await host.fill('#rename-input', 'Not this');
  await host.keyboard.press('Escape');
  await host.waitForSelector('#rename-dialog', { state: 'hidden' });
  assert.equal((await roomName(host)).text, 'Alice & Bob');
  log('Bob sees the room’s name, and each change Alice makes to it, as plain text; only Alice can rename the room');

  // 3. Live editing, both ways.
  const guestCode = 'print("hello from bob")\nprint(sum(range(10)))';
  await setEditor(guest, guestCode);
  await waitEditor(host, guestCode);
  await host.click('#editor .cm-content');
  await host.keyboard.press('ControlOrMeta+End');
  await host.keyboard.insertText('\n# alice was here');
  await waitEditor(guest, guestCode + '\n# alice was here');
  log('edits travel both ways');

  // 4. Both type at the same time, at different ends of the file.
  await guest.click('#editor .cm-content');
  await guest.keyboard.press('ControlOrMeta+Home');
  await host.keyboard.press('ControlOrMeta+End');
  await Promise.all([host.keyboard.type('AAAAAAAAAAAAAAAAAAAA', { delay: 15 }), guest.keyboard.type('#BBBBBBBBBBBBBBBBBBB\n', { delay: 15 })]);
  let a = '';
  let b = '';
  for (let i = 0; i < 50 && !(a === b && a.includes('A'.repeat(20)) && a.includes('B'.repeat(19))); i++) {
    await new Promise((r) => setTimeout(r, 100));
    [a, b] = [await readEditor(host), await readEditor(guest)];
  }
  assert.equal(a, b, 'both editors converge');
  assert.ok(a.startsWith('#BBBBBBBBBBBBBBBBBBB\n') && a.endsWith('AAAAAAAAAAAAAAAAAAAA'), a);
  log('simultaneous typing at both ends converges to the same text in both browsers');

  // 5. Bob presses Run: it runs in Bob's browser, and Alice sees the output too.
  await runCode(guest, guestCode, { watch: [guest, host] });
  assert.equal(await output(guest), 'hello from bob\n45\n');
  assert.equal(await output(host), 'hello from bob\n45\n');
  assert.match(await status(host), /^Run 1 by Bob · finished in/);
  log(`Bob ran it; both see ${JSON.stringify(await output(host))}, "${await status(host)}"`);

  // 6. A traceback points at the user's file and line, without the runner's own frame.
  await runCode(guest, 'def f(x):\n    return x / 0\n\nf(1)', { watch: [guest, host], finished: 'exited with code 1' });
  const tb = await output(host);
  assert.match(tb, /File "main\.py", line 2, in f\n\s+return x \/ 0/);
  assert.match(tb, /ZeroDivisionError: division by zero/);
  assert.doesNotMatch(tb, /_ip_run|exec\(/);
  log('a ZeroDivisionError shows a clean traceback into main.py, on both screens');

  // 7. Alice runs (in her browser) with stdin from the shared Input box.
  await setEditor(guest, '21\n', '#stdin');
  await waitEditor(host, '21\n', '#stdin');
  await runCode(host, 'n = int(input())\nprint(n * 2)', { watch: [host, guest] });
  assert.equal(await output(guest), '42\n');
  assert.match(await status(guest), /by Alice · finished/);
  log('Alice ran it in her browser; input() read the shared stdin box (21 -> 42)');

  // 7a. The console keeps the earlier runs, each under its own header, in both browsers. A header
  // folds its run away, in that browser only.
  const ms = (h) => h.replace(/ [\d.]+ m?s\b/g, ' …');
  for (const page of [host, guest]) {
    const hist = await runs(page);
    assert.deepEqual(hist.map((r) => ms(r.head)), ['Run 1 by Bob · finished in …', 'Run 2 by Bob · exited with code 1 after …', 'Run 3 by Alice · finished in …']);
    assert.equal(hist[0].out, 'hello from bob\n45\n');
    assert.match(hist[1].out, /ZeroDivisionError: division by zero\n$/);
    assert.equal(hist[2].out, '42\n');
    assert.ok(hist.every((r) => /\d:\d\d/.test(r.time) && r.open), JSON.stringify(hist));
  }
  await guest.click('#output .run:first-child .run-head');
  assert.deepEqual((await runs(guest)).map((r) => r.open), [false, true, true]);
  assert.equal(await guest.isVisible('#output .run:first-child .run-out'), false);
  assert.deepEqual((await runs(host)).map((r) => r.open), [true, true, true]);
  await guest.click('#output .run:first-child .run-head');
  assert.equal(await guest.isVisible('#output .run:first-child .run-out'), true);
  log('the console keeps runs 1-3 under their headers on both screens; Bob folded run 1 away (only for him) and back');

  // 7b. Alice folds the Input box away. Folded, its header still says what's in it; Bob's stays open.
  const folded = (page) => page.$eval('.side-pane', (e) => e.classList.contains('stdin-folded'));
  const stdinNote = (page) => page.$eval('#stdin-note', (e) => e.textContent);
  await host.click('#stdin-toggle');
  assert.equal(await folded(host), true);
  assert.equal(await host.isVisible('#stdin'), false);
  assert.equal(await host.$eval('#stdin-toggle', (e) => e.getAttribute('aria-expanded')), 'false');
  assert.equal(await stdinNote(host), '1 line');
  assert.equal(await guest.isVisible('#stdin'), true);
  assert.equal(await stdinNote(guest), '');
  await setEditor(guest, '', '#stdin');
  await host.waitForFunction(() => document.querySelector('#stdin-note').textContent === 'empty', null, { timeout: 10_000 });
  await host.click('#stdin-toggle');
  assert.equal(await folded(host), false);
  assert.equal(await host.isVisible('#stdin'), true);
  assert.equal(await host.evaluate(() => !!document.activeElement?.closest('#stdin')), true);
  log('Alice folded her Input box ("1 line", then "empty" when Bob cleared it); unfolded, it has the focus');

  // 8. Output streams while a program runs, and anyone can stop it: Bob's endless loop, Alice's Stop.
  const loop = 'print("started")\nwhile True:\n    pass';
  await setEditor(guest, loop);
  await waitEditor(host, loop);
  await waitReady(guest);
  await guest.click('#run');
  await waitOutput(host, 'started');
  assert.match(await status(host), /running/);
  await host.waitForSelector('#stop:not([hidden])');
  await host.click('#stop');
  await waitStatus(guest, 'stopped by Alice');
  await waitOutput(guest, '[stopped by Alice]');
  log(`output streamed mid-run; Alice stopped Bob's endless loop: "${await status(guest)}"`);
  await pyReady(guest, 60_000);
  await runCode(guest, 'print("back")', { watch: [guest, host] });
  assert.equal(await output(host), 'back\n');
  log("Python restarted in Bob's browser and runs again");

  // 9. The sandbox: code someone else typed runs in your browser, but can't use it to reach anything.
  const probe = [
    'import js',
    'for url in ["https://example.com/", "' + base + '/healthz", "https://cdn.jsdelivr.net/npm/left-pad@1.3.0/index.js"]:',
    '    try:',
    '        x = js.XMLHttpRequest.new()',
    '        x.open("GET", url, False)',
    '        x.send()',
    '        print("REACHED", url, x.status)',
    '    except Exception as e:',
    '        print("blocked", url.split("/")[2], type(e).__name__)',
    'try:',
    '    from pyodide.code import run_js',
    '    run_js("1 + 1")',
    '    print("EVAL WORKS")',
    'except Exception as e:',
    '    print("eval blocked", type(e).__name__)',
  ].join('\n');
  await runCode(host, probe, { watch: [host] });
  const sandbox = await output(host);
  assert.doesNotMatch(sandbox, /REACHED|EVAL WORKS/, `sandbox output: ${JSON.stringify(sandbox)}`);
  assert.equal((sandbox.match(/^blocked /gm) || []).length, 3, `sandbox output: ${JSON.stringify(sandbox)}`);
  assert.match(sandbox, /eval blocked/);
  log('sandbox: no requests to other sites, to this server, or to jsDelivr outside Pyodide; no eval');

  // 10. Packages Pyodide ships load on import (through the same locked-down worker).
  await runCode(guest, 'import numpy as np\nprint(int(np.arange(5).sum()))', { watch: [guest, host] });
  assert.match(await output(host), /\b10\n$/);
  log(`numpy loads on import: ${JSON.stringify(await output(guest))}`);

  // 11. Both press Run at the same moment: one run wins everywhere, and its output is the only output.
  const race = 'import random\nprint("winner", random.random())';
  await setEditor(guest, race);
  await waitEditor(host, race);
  await waitReady(host);
  await waitReady(guest);
  const next = Number(/^Run (\d+)/.exec(await status(host))[1]) + 1;
  const sectionsBefore = (await runs(host)).length;
  await Promise.all([host.click('#run'), guest.click('#run')]);
  for (const p of [host, guest]) {
    await p.waitForFunction(
      (n) => {
        const m = /^Run (\d+) by \w+ · finished/.exec(document.querySelector('#run-status').textContent);
        return !!m && Number(m[1]) >= n;
      },
      next,
      { timeout: 30_000 },
    );
  }
  let sh = '';
  let sg = '';
  for (let i = 0; i < 30; i++) {
    [sh, sg] = [await status(host), await status(guest)];
    if (sh === sg) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.equal(sh, sg, 'both settle on the same run');
  const [oh, og] = [await output(host), await output(guest)];
  assert.equal(oh, og);
  assert.match(oh, /^winner 0\.\d+\n$/, `one run's output only: ${JSON.stringify(oh)}`);
  // In the console: one new section if the runs really raced (the loser's is hidden), two if one
  // press came after the other's run was already over (Python's takes a millisecond). Either way
  // both browsers show the same, and each section holds only its own run's output.
  let fresh = [];
  for (let i = 0; i < 50; i++) {
    const [rh, rg] = [await runs(host), await runs(guest)];
    fresh = rh.slice(sectionsBefore);
    if (JSON.stringify(rh) === JSON.stringify(rg) && fresh.length && fresh.every((r) => /^winner 0\.\d+\n$/.test(r.out))) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.deepEqual(await runs(host), await runs(guest));
  assert.ok(fresh.length === 1 || fresh.length === 2, JSON.stringify(fresh));
  for (const r of fresh) assert.match(r.out, /^winner 0\.\d+\n$/, JSON.stringify(fresh));
  await pyReady(host, 60_000);
  await pyReady(guest, 60_000);
  log(`simultaneous Run: both settle on "${sh}", output ${JSON.stringify(oh)}; ${fresh.length === 1 ? 'they raced: one new section' : 'one after the other: two sections'} in the console`);

  // 12. Bob switches the room to JavaScript: everyone's editor follows, with the JavaScript starter.
  await guest.selectOption('#lang', 'javascript');
  await host.waitForFunction(() => document.querySelector('#lang').value === 'javascript', null, { timeout: 10_000 });
  await waitEditor(host, LANGS.javascript.template);
  assert.equal(await host.$eval('#filename', (e) => e.textContent), 'main.js');
  assert.match(await hint(host), /^JavaScript · runs in your browser/);
  await waitReady(host);
  const nextJs = Number(/^Run (\d+)/.exec(await status(host))[1]) + 1;
  await host.click('#run');
  await waitStatus(guest, `Run ${nextJs} by Alice · finished`);
  assert.equal(await output(guest), 'Hello, world!\n');
  log(`Bob switched to JavaScript; Alice's editor followed and she ran the starter: "${await status(guest)}"`);

  // 13. JavaScript behaves like Node: its console formatting, stdin, timers and top-level await.
  await setEditor(guest, '7\n', '#stdin');
  await waitEditor(host, '7\n', '#stdin');
  const jsProg = [
    'const n = Number(readline());',
    'console.log({ n, square: n * n }, [1, "a", null]);',
    'console.log(new Map([["k", [1, 2]]]), new Set([3]));',
    'setTimeout(() => console.log("later"), 50);',
    'await new Promise((r) => setTimeout(r, 10));',
    'console.log("awaited");',
    'process.stdout.write("no newline, ");',
  ].join('\n');
  await runCode(host, jsProg, { watch: [host, guest] });
  assert.equal(await output(guest), "{ n: 7, square: 49 } [ 1, 'a', null ]\nMap(1) { 'k' => [ 1, 2 ] } Set(1) { 3 }\nawaited\nno newline, later\n");
  await setEditor(guest, '', '#stdin');
  log('JavaScript prints like Node, reads stdin, and the run waits for its timers');
  if (shots) {
    fs.mkdirSync(shots, { recursive: true });
    await guest.screenshot({ path: path.join(shots, 'javascript.png') });
  }

  // 13b. The Node habits people bring: stdin events, readline, exit codes, rejections, assert.
  const nodeStyle = [
    [
      "process.stdin.resume();\nlet input = '';\nprocess.stdin.on('data', (d) => (input += d));\nprocess.stdin.on('end', () => console.log(input.trim().split('\\n')));",
      'a\nb\n',
      'finished',
      "[ 'a', 'b' ]\n",
    ],
    ["const rl = require('readline').createInterface({ input: process.stdin });\nfor await (const line of rl) console.log('got', line);", 'x\ny', 'finished', 'got x\ngot y\n'],
    ["console.log('before');\nprocess.exit(3);\nconsole.log('after');", '', 'exited with code 3', 'before\n'],
    [
      "async function f() {\n  throw new RangeError('bad');\n}\nf();",
      '',
      'exited with code 1',
      "main.js:2\n  throw new RangeError('bad');\n        ^\n\nRangeError: bad\n    at f (main.js:2:9)\n    at main.js:4:1\n",
    ],
    [
      "const assert = require('assert');\nassert.deepStrictEqual([1 - 2], [3]);",
      '',
      'exited with code 1',
      'main.js:2\nassert.deepStrictEqual([1 - 2], [3]);\n       ^\n\nAssertionError: Expected values to be strictly deep-equal:\n+ actual - expected\n\n+ [ -1 ]\n- [ 3 ]\n\n    at main.js:2:8\n',
    ],
  ];
  for (const [code, input, finished, expected] of nodeStyle) {
    await setEditor(host, input, '#stdin');
    await runCode(host, code, { watch: [host], finished });
    assert.equal(await output(host), expected, code);
  }
  await setEditor(host, '', '#stdin');
  log('Node habits work: process.stdin events, readline, process.exit codes, unhandled rejections, assert');

  // 14. Errors show the line, a caret and the program's own stack, like Node; syntax errors too.
  await runCode(guest, 'function f(o) {\n  return o.x.y;\n}\nf({});', { watch: [guest, host], finished: 'exited with code 1' });
  assert.equal(
    await output(host),
    "main.js:2\n  return o.x.y;\n             ^\n\nTypeError: Cannot read properties of undefined (reading 'y')\n    at f (main.js:2:14)\n    at main.js:4:1\n",
  );
  await runCode(guest, 'let x = 1;\nlet y = ;', { watch: [guest, host], finished: 'exited with code 1' });
  assert.equal(await output(host), "main.js:2\nlet y = ;\n        ^\n\nSyntaxError: Unexpected token ';'\n");
  await runCode(guest, 'function g() {\n  return 1;\n', { watch: [guest], finished: 'exited with code 1' });
  assert.match(await output(guest), /^main\.js:2\n {2}return 1;\n {11}\^\n\nSyntaxError: Unexpected end of input\n$/);
  log('a TypeError and two syntax errors point at main.js lines, with carets, on both screens');

  // 15. The JavaScript sandbox: eval works (it's how the code runs) but nothing can leave the worker.
  const jsProbe = [
    'for (const [what, go] of [',
    '  ["other site", () => fetch("https://example.com/")],',
    '  ["this server", () => fetch("/healthz")],',
    '  ["import", () => import("https://cdn.jsdelivr.net/npm/left-pad@1.3.0/index.js")],',
    '  ["websocket", () => new Promise((ok, no) => { const w = new WebSocket("wss://example.com/"); w.onopen = ok; w.onerror = no; })],',
    '  ["importScripts", () => importScripts("https://example.com/x.js")],',
    '  ["worker", () => new Promise((ok, no) => { const w = new Worker(URL.createObjectURL(new Blob(["postMessage(1)"]))); w.onmessage = ok; w.onerror = no; })],',
    ']) {',
    '  try { await go(); console.log("REACHED", what); } catch { console.log("blocked", what); }',
    '}',
    'console.log(typeof indexedDB, typeof caches, typeof localStorage, typeof document);',
  ].join('\n');
  await runCode(host, jsProbe, { watch: [host] });
  const jsSandbox = await output(host);
  assert.doesNotMatch(jsSandbox, /REACHED/, jsSandbox);
  assert.equal((jsSandbox.match(/^blocked /gm) || []).length, 6, jsSandbox);
  assert.match(jsSandbox, /^undefined undefined undefined undefined$/m);
  log('JavaScript sandbox: no fetch, imports, sockets or workers; no storage, no page');

  // 16. A JavaScript endless loop, stopped from the other side; the next run is fine.
  const jsLoop = 'console.log("spin");\nwhile (true) {}';
  await setEditor(host, jsLoop);
  await waitEditor(guest, jsLoop);
  await waitReady(host);
  await host.click('#run');
  await waitOutput(guest, 'spin');
  await guest.waitForSelector('#stop:not([hidden])');
  await guest.click('#stop');
  await waitStatus(host, 'stopped by Bob');
  await runCode(host, 'console.log([..."abc"].map((c) => c.toUpperCase()).join(""));', { watch: [host, guest] });
  assert.equal(await output(guest), 'ABC\n');
  log("Bob stopped Alice's endless JavaScript loop; the next run works");

  // 17. Rust, compiled in the browser: the starter runs, the Input box becomes stdin, warnings show.
  await host.selectOption('#lang', 'rust');
  await guest.waitForFunction(() => document.querySelector('#lang').value === 'rust', null, { timeout: 10_000 });
  await waitEditor(guest, LANGS.rust.template);
  const rsReady = (page) =>
    page.waitForFunction(() => /compiles and runs in your browser/.test(document.querySelector('#run-hint').textContent), null, { timeout: 180_000 });
  const tLoad = Date.now();
  await rsReady(guest);
  await rsReady(host);
  assert.match(await hint(guest), /^Rust 1\.83 · compiles and runs in your browser$/);
  log(`Alice switched to Rust; both browsers loaded the compiler in ${((Date.now() - tLoad) / 1000).toFixed(1)} s`);
  await waitReady(guest);
  const nextRs = Number(/^Run (\d+)/.exec(await status(guest))[1]) + 1;
  await guest.click('#run');
  await waitStatus(host, `Run ${nextRs} by Bob · finished`, 60_000);
  assert.equal(await output(host), 'Hello, world!\n');
  assert.match(await status(host), /\(compiled in [\d.]+ m?s\)$/);
  log(`Bob ran the starter in his browser: "${await status(host)}"`);

  await setEditor(guest, '1 2 3\n4\n', '#stdin');
  await waitEditor(host, '1 2 3\n4\n', '#stdin');
  const rsProg = [
    'use std::io::{self, BufRead};',
    '',
    'fn main() {',
    '    let unused = 1;',
    '    let total: i64 = io::stdin()',
    '        .lock()',
    '        .lines()',
    '        .map(|l| l.unwrap().split_whitespace().map(|w| w.parse::<i64>().unwrap()).sum::<i64>())',
    '        .sum();',
    '    println!("sum {total}");',
    '}',
  ].join('\n');
  await runCode(host, rsProg, { watch: [host, guest] });
  const rsOut = await output(guest);
  assert.match(rsOut, /^warning: unused variable: `unused`\n --> main\.rs:4:9\n/);
  assert.ok(rsOut.endsWith('sum 10\n'), rsOut);
  await setEditor(guest, '', '#stdin');
  log('Rust read the Input box as stdin (sum 10); the compiler warning shows first');
  if (shots) await host.screenshot({ path: path.join(shots, 'rust.png') });

  await runCode(host, 'fn main() {\n    println!("{}", y);\n}', { watch: [host, guest], finished: 'didn’t compile' });
  assert.match(await output(guest), /^error\[E0425\]: cannot find value `y` in this scope\n --> main\.rs:2:20\n/);
  assert.doesNotMatch(await output(guest), /Linking using|\/main\.rs/);
  log(`a Rust compile error: "${await status(guest)}", pointing at main.rs:2:20`);

  // 17b. A panic, integer overflow, and recursion deeper than the browser allows.
  await runCode(guest, 'fn main() {\n    let v: Vec<i32> = Vec::new();\n    println!("before");\n    println!("{}", v[3]);\n}', { watch: [guest, host], finished: 'panicked' });
  assert.equal(
    await output(host),
    "before\nthread 'main' panicked at main.rs:4:21:\nindex out of bounds: the len is 0 but the index is 3\nnote: run with `RUST_BACKTRACE=1` environment variable to display a backtrace\n",
  );
  await runCode(guest, 'fn main() {\n    let x: u8 = std::hint::black_box(200);\n    println!("{}", x + 100);\n}', { watch: [guest], finished: 'panicked' });
  assert.match(await output(guest), /attempt to add with overflow/);
  await runCode(guest, 'fn f(n: u64) -> u64 {\n    if n == 0 { 0 } else { 1 + f(n - 1) }\n}\n\nfn main() {\n    println!("{}", f(std::hint::black_box(3_000)));\n    println!("{}", f(std::hint::black_box(1_000_000)));\n}', { watch: [guest], finished: 'stack overflow' });
  const deep = await output(guest);
  assert.match(deep, /^3000\n\nthread 'main' has overflowed its stack\nfatal runtime error: stack overflow\n\[In the browser a program can nest only a few thousand calls/);
  log('a panic prints its message (exit 101); overflow checks are on; 3,000 calls deep is fine, 1,000,000 overflows with a note');

  // 17c. A file with #[test]s and no main() runs its tests, cargo-test style; #[should_panic] works.
  const rsTests = [
    'fn add(a: i32, b: i32) -> i32 {',
    '    a + b',
    '}',
    '',
    '#[cfg(test)]',
    'mod tests {',
    '    use super::*;',
    '',
    '    #[test]',
    '    fn adds() {',
    '        assert_eq!(add(2, 2), 4);',
    '    }',
    '',
    '    #[test]',
    '    fn wrong() {',
    '        println!("checking");',
    '        assert_eq!(add(2, 2), 5);',
    '    }',
    '',
    '    #[test]',
    '    #[should_panic(expected = "boom")]',
    '    fn explodes() {',
    '        panic!("boom");',
    '    }',
    '}',
  ].join('\n');
  await runCode(host, rsTests, { watch: [host, guest], finished: 'tests failed' });
  const testOut = await output(guest);
  for (const line of [
    'running 3 tests\n',
    'test tests::adds ... ok\n',
    'test tests::explodes - should panic ... ok\n',
    'test tests::wrong ... FAILED\n',
    "---- tests::wrong stdout ----\nchecking\nthread 'tests::wrong' panicked at main.rs:17:9:\nassertion `left == right` failed\n  left: 4\n right: 5\n",
    'failures:\n    tests::wrong\n',
  ]) {
    assert.ok(testOut.includes(line), `${JSON.stringify(line)} in ${JSON.stringify(testOut)}`);
  }
  assert.match(testOut, /\ntest result: FAILED\. 2 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out; finished in [\d.]+s\n$/);
  assert.doesNotMatch(testOut, /^warning/m); // add() is used, by the tests
  log(`tests: one passes, a should_panic passes, one fails with its output and message: "${await status(guest)}"`);

  // 17d. Stop, from the other side: once mid-compile (that takes rustc down; it comes back on the
  // next Run), once mid-run.
  const slowCompile = [
    '#![allow(long_running_const_eval)]',
    'const SLOW: u64 = {',
    '    let mut i = 0u64;',
    '    let mut s = 0u64;',
    '    while i < 2_000_000_000 {',
    '        s = s.wrapping_add(i);',
    '        i += 1;',
    '    }',
    '    s',
    '};',
    '',
    'fn main() {',
    '    println!("{}", SLOW);',
    '}',
  ].join('\n');
  await setEditor(host, slowCompile);
  await waitEditor(guest, slowCompile);
  await waitReady(host);
  await host.click('#run');
  await waitStatus(guest, 'compiling…', 30_000);
  await new Promise((r) => setTimeout(r, 1000));
  assert.match(await status(guest), /compiling…/);
  await guest.click('#stop');
  await waitStatus(host, 'stopped by Bob');
  assert.equal(await output(host), '\n[stopped by Bob]\n');
  log(`Bob stopped Alice's run while rustc was busy compiling: "${await status(host)}"`);
  const rsLoop = 'fn main() {\n    println!("spin");\n    loop {\n        std::hint::spin_loop();\n    }\n}';
  await setEditor(host, rsLoop);
  await waitEditor(guest, rsLoop);
  await waitReady(host);
  await host.click('#run');
  await waitOutput(guest, 'spin', 120_000); // Alice's browser loads the compiler again first
  await guest.click('#stop');
  await waitStatus(host, 'stopped by Bob');
  await runCode(host, 'fn main() {\n    println!("{}", (1..=10).map(|i| i * i).sum::<u32>());\n}', { watch: [host, guest] });
  assert.equal(await output(guest), '385\n');
  log("Bob stopped Alice's endless Rust loop too; her next run works");

  // 17e. C++, compiled in the browser by clang: the starter runs, std::cin reads the Input box,
  // warnings show, every standard header is there (and <bits/stdc++.h>), and errors say where.
  await host.selectOption('#lang', 'cpp');
  await guest.waitForFunction(() => document.querySelector('#lang').value === 'cpp', null, { timeout: 10_000 });
  await waitEditor(guest, LANGS.cpp.template);
  const tCpp = Date.now();
  await rsReady(guest);
  await rsReady(host);
  assert.match(await hint(guest), /^C\+\+20 \(clang 22\) · compiles and runs in your browser$/);
  log(`Alice switched to C++; both browsers loaded the compiler in ${((Date.now() - tCpp) / 1000).toFixed(1)} s`);
  await waitReady(guest);
  const nextCpp = Number(/^Run (\d+)/.exec(await status(guest))[1]) + 1;
  await guest.click('#run');
  await waitStatus(host, `Run ${nextCpp} by Bob · finished`, 60_000);
  assert.equal(await output(host), 'Hello, world!\n');
  assert.match(await status(host), /\(compiled in [\d.]+ m?s\)$/);
  log(`Bob ran the C++ starter in his browser: "${await status(host)}"`);

  await setEditor(guest, '4\n1 2 3 4\n', '#stdin');
  await waitEditor(host, '4\n1 2 3 4\n', '#stdin');
  const cppProg = [
    '#include <bits/stdc++.h>',
    'using namespace std;',
    '',
    'int main() {',
    '    int n, unused;',
    '    cin >> n;',
    '    vector<long long> v(n);',
    '    for (auto& x : v) cin >> x;',
    '    sort(v.rbegin(), v.rend());',
    '    cout << "sum " << accumulate(v.begin(), v.end(), 0LL) << ", first " << v[0] << ", gcd " << __gcd(12, 18) << "\\n";',
    '}',
  ].join('\n');
  await runCode(host, cppProg, { watch: [host, guest] });
  const cppOut = await output(guest);
  assert.match(cppOut, /^main\.cpp:5:12: warning: unused variable 'unused' \[-Wunused-variable\]\n/);
  assert.ok(cppOut.endsWith('sum 10, first 4, gcd 6\n'), cppOut);
  await setEditor(guest, '', '#stdin');
  log('C++ read the Input box with std::cin (sum 10); <bits/stdc++.h> and __gcd work; the warning shows first');
  if (shots) await host.screenshot({ path: path.join(shots, 'cpp.png') });

  await runCode(guest, '#include <iostream>\n\nint main() {\n    std::cout << y;\n}', { watch: [guest, host], finished: 'didn’t compile' });
  assert.match(await output(host), /^main\.cpp:4:18: error: use of undeclared identifier 'y'\n/);
  await runCode(guest, '#include <stdexcept>\n\nint main() {\n    throw std::runtime_error("no");\n}', { watch: [guest], finished: 'didn’t compile' });
  assert.match(await output(guest), /error: cannot use 'throw' with exceptions disabled[\s\S]*note: exceptions are off here/);
  log(`a C++ compile error: "${await status(guest)}", pointing at main.cpp:4:18; throw explains that exceptions are off`);

  // 17f. How C++ programs fail: a bounds check, .at() (an exception that ends the program), deep
  // recursion, division by zero.
  await runCode(guest, '#include <vector>\n#include <cstdio>\n\nint main() {\n    std::vector<int> v(3);\n    printf("before\\n");\n    return v[10];\n}', { watch: [guest, host], finished: 'a library check failed' });
  assert.match(await output(host), /^before\n.*libc\+\+ Hardening assertion __n < size\(\) failed: vector\[\] index out of bounds\n$/);
  await runCode(guest, '#include <vector>\n\nint main() {\n    std::vector<int> v(3);\n    return v.at(10);\n}', { watch: [guest], finished: 'an exception stopped it' });
  assert.match(await output(guest), /^out_of_range was thrown in -fno-exceptions mode with message "vector"\n\n\[An exception stops the program here/);
  // (The volatile keeps the optimizer from turning the recursion into a loop.)
  await runCode(guest, '#include <cstdio>\n\nint depth(int n) {\n    volatile int pad = n;\n    return n == 0 ? 0 : 1 + depth(n - 1) + pad * 0;\n}\n\nint main(int argc, char**) {\n    printf("%d\\n", depth(3000 * argc));\n    printf("%d\\n", depth(10000000 * argc));\n}', { watch: [guest], finished: 'stack overflow' });
  assert.match(await output(guest), /^3000\n\n\[Stack overflow: in the browser a program can nest only some tens of thousands of calls/);
  await runCode(guest, '#include <cstdio>\n\nint main(int argc, char**) {\n    printf("%d\\n", 10 / (argc - 1));\n}', { watch: [guest], finished: 'division by zero' });
  assert.match(await output(guest), /\[Floating point exception: an integer division by zero\.\]\n$/);
  log('C++ failures: v[10] stops with libc++’s message, .at(10) with out_of_range’s, deep recursion and division by zero with notes');

  // 17g. Stop, from the other side: once mid-compile (that takes clang down; it comes back on the next
  // Run), once mid-run.
  const cppSlow = [
    '#include <bits/stdc++.h>',
    '',
    'int main() {',
    '    std::regex re("([a-z]+)@([a-z]+)\\\\.com");',
    '    std::map<std::string, std::vector<std::pair<std::string, double>>> m;',
    '    std::unordered_map<std::string, std::set<int>> u;',
    '    std::cout << std::format("{} {}", m.size(), u.size()) << std::regex_match("a@example.com", re) << "\\n";',
    '}',
  ].join('\n');
  await setEditor(host, cppSlow);
  await waitEditor(guest, cppSlow);
  await waitReady(host);
  await host.click('#run');
  await waitStatus(guest, 'compiling…', 30_000);
  await guest.click('#stop');
  await waitStatus(host, 'stopped by Bob');
  assert.equal(await output(host), '\n[stopped by Bob]\n');
  log(`Bob stopped Alice's run while clang was busy compiling: "${await status(host)}"`);
  const cppLoop = '#include <cstdio>\n\nint main() {\n    printf("spin\\n");\n    fflush(stdout);\n    for (volatile int i = 0;; i++) {}\n}';
  await setEditor(host, cppLoop);
  await waitEditor(guest, cppLoop);
  await waitReady(host);
  await host.click('#run');
  await waitOutput(guest, 'spin', 120_000); // Alice's browser loads the compiler again first
  await guest.click('#stop');
  await waitStatus(host, 'stopped by Bob');
  await runCode(host, '#include <bits/stdc++.h>\n\nint main() {\n    std::vector<int> v(10);\n    std::iota(v.begin(), v.end(), 1);\n    std::cout << std::accumulate(v.begin(), v.end(), 0) << "\\n";\n}', { watch: [host, guest] });
  assert.equal(await output(guest), '55\n');
  log("Bob stopped Alice's endless C++ loop too; her next run works");

  // 18. By now there have been more than KEEP_RUNS runs: the console kept the newest KEEP_RUNS. Bob
  // clears it, for everyone. Then back to Python: its buffer kept the last Python program, and
  // Python is still loaded.
  const kept = await runs(host);
  assert.equal(kept.length, KEEP_RUNS);
  assert.deepEqual(kept, await runs(guest));
  assert.match(kept.at(-1).head, /^Run (\d+) by Alice · finished/);
  assert.equal(Number(/^Run (\d+)/.exec(kept.at(-1).head)[1]) - Number(/^Run (\d+)/.exec(kept[0].head)[1]), KEEP_RUNS - 1);
  await guest.click('#clear');
  for (const p of [host, guest]) await p.waitForFunction(() => document.querySelector('#output').classList.contains('empty'), null, { timeout: 10_000 });
  assert.deepEqual(await runs(host), []);
  log(`the console kept the newest ${KEEP_RUNS} runs (${kept[0].head.split(' by')[0]} to ${kept.at(-1).head.split(' by')[0]}); Bob cleared it for everyone`);
  await guest.selectOption('#lang', 'python');
  await waitEditor(host, race);
  await pyReady(host);
  await runCode(host, race, { watch: [host, guest] });
  assert.match(await output(guest), /^winner 0\.\d+\n$/);
  assert.equal((await runs(guest)).length, 1);
  log('back to Python: the Python code was kept while the room used the other languages');

  if (shots) {
    fs.mkdirSync(shots, { recursive: true });
    const demo = [
      'from collections import deque',
      '',
      '',
      'def shortest_path(grid, start, goal):',
      '    """Breadth-first search on a grid of 0 (open) and 1 (wall)."""',
      '    rows, cols = len(grid), len(grid[0])',
      '    queue = deque([(start, 0)])',
      '    seen = {start}',
      '    while queue:',
      '        (r, c), dist = queue.popleft()',
      '        if (r, c) == goal:',
      '            return dist',
      '        for dr, dc in ((1, 0), (-1, 0), (0, 1), (0, -1)):',
      '            nr, nc = r + dr, c + dc',
      '            if 0 <= nr < rows and 0 <= nc < cols and not grid[nr][nc] and (nr, nc) not in seen:',
      '                seen.add((nr, nc))',
      '                queue.append(((nr, nc), dist + 1))',
      '    return -1',
      '',
      '',
      'grid = [',
      '    [0, 0, 0, 1],',
      '    [1, 1, 0, 1],',
      '    [0, 0, 0, 0],',
      ']',
      'print("steps:", shortest_path(grid, (0, 0), (2, 0)))',
      'print("blocked:", shortest_path([[0, 1], [1, 0]], (0, 0), (1, 1)))',
    ].join('\n');
    await runCode(guest, demo, { watch: [guest, host] });
    await host.click('#editor .cm-content');
    await host.keyboard.press('ControlOrMeta+End');
    await guest.click('#editor .cm-line:nth-child(9)');
    await new Promise((r) => setTimeout(r, 400));
    await host.screenshot({ path: path.join(shots, 'host.png') });
    await guest.screenshot({ path: path.join(shots, 'guest.png') });
    log(`screenshots in ${shots}`);
  }

  // 19. Alice reloads: the room survives (Bob still has it, and so does Alice's localStorage), and so
  // does her folded Input box.
  const before = await readEditor(guest);
  await host.click('#stdin-toggle');
  await host.reload();
  await host.waitForSelector('#editor .cm-content');
  await waitPeople(host, 2);
  await waitEditor(host, before);
  assert.equal((await roomName(host)).text, 'Alice & Bob');
  assert.equal(await folded(host), true);
  await host.click('#stdin-toggle');
  await pyReady(host, 60_000);
  await runCode(host, 'print("still here")', { watch: [host, guest] });
  log('Alice reloaded: document intact, presence back, Input box still folded, she can run again');

  // 20. A third person joins and gets the document. Her browser can't reach jsDelivr, so Python comes
  // from this server's own copy.
  const thirdCtx = await browser.newContext();
  let cdnTries = 0;
  await thirdCtx.route('https://cdn.jsdelivr.net/**', (route) => {
    cdnTries++;
    return route.abort();
  });
  const third = await thirdCtx.newPage();
  watchPage(third, 'third', { offline: true });
  await third.goto(roomUrl);
  await third.fill('#name-input', 'Carol');
  await third.click('#name-submit');
  await waitPeople(host, 3);
  await waitEditor(third, await readEditor(host));
  await pyReady(third, 180_000);
  assert.ok(cdnTries > 0, 'Carol tried jsDelivr first');
  assert.match(await third.$eval('#run-hint', (e) => e.title), /this server’s copy/);
  await runCode(third, 'import sys\nprint("carol", sys.version_info[:2])', { watch: [third, host] });
  assert.equal(await output(host), 'carol (3, 14)\n');
  log(`a third person joined: ${JSON.stringify(await people(host))}; jsDelivr was blocked for her, Python came from this server and runs`);

  // 21. Bob leaves in the middle of his own run: the others see it as interrupted and can run again.
  await setEditor(guest, loop);
  await waitEditor(host, loop);
  await waitReady(guest);
  await guest.click('#run');
  await waitOutput(host, 'started');
  const left = Date.now();
  await guestCtx.close();
  await waitPeople(host, 2);
  await waitStatus(host, 'interrupted: Bob left during the run');
  log(`Bob closed his tab mid-run: gone from the list after ${Date.now() - left} ms, run shown as interrupted`);
  await runCode(host, 'print("carry on")', { watch: [host, third] });
  assert.equal(await output(third), 'carry on\n');
  const after = await runs(third);
  assert.match(after.at(-2).head, /by Bob · interrupted: Bob left during the run$/);
  assert.match(after.at(-2).out, /^started\n?$/); // the newline may not have left his browser
  log('Alice runs again right away; Carol sees the output, under Bob’s interrupted run');

  // 22. The code is saved on the server. A paste that would take it past the limit is refused.
  await host.waitForFunction(() => document.querySelector('#save-state').textContent === 'Saved', null, { timeout: 10_000 });
  const savedCode = await readEditor(host);
  await host.click('#editor .cm-content');
  await host.keyboard.press('ControlOrMeta+End');
  await host.keyboard.insertText('\n#' + 'x'.repeat(MAX_CODE_CHARS));
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(await readEditor(host), savedCode);
  log(`the code is saved on the server ("Saved"); a paste past ${MAX_CODE_CHARS.toLocaleString('en-US')} characters is refused`);

  // 23. Everyone leaves. Someone who has never been in the room opens the link: the code comes back
  // from the server (the Input box and the console don't).
  const lang = await host.$eval('#lang', (e) => e.value);
  await host.close();
  await third.close();
  const lateCtx = await browser.newContext();
  const late = await lateCtx.newPage();
  watchPage(late, 'late');
  await late.goto(roomUrl);
  await late.waitForFunction(() => document.querySelector('#name-title').textContent === 'Join “Alice & Bob”', null, { timeout: 10_000 });
  await late.fill('#name-input', 'Dave');
  await late.click('#name-submit');
  await waitEditor(late, savedCode);
  assert.equal(await late.$eval('#lang', (e) => e.value), lang);
  assert.ok(await late.$('#stdin .cm-placeholder'), 'the Input box is empty (its placeholder shows)');
  assert.equal((await runs(late)).length, 0);
  await late.waitForFunction(() => document.querySelector('#save-state').textContent === 'Saved', null, { timeout: 10_000 });
  log('everyone left; a new browser opened the link and got the saved code, and the room’s name, back from the server');

  // 24. Alice comes back. Her browser's copy is from before the room started again from the saved
  // code, so she takes the room from Dave instead: the code once, not twice.
  const back = await hostCtx.newPage();
  watchPage(back, 'host again');
  await back.goto(roomUrl);
  await waitPeople(back, 2);
  await waitEditor(back, savedCode);
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(await readEditor(back), savedCode);
  await setEditor(back, savedCode + '\n# back again');
  await waitEditor(late, savedCode + '\n# back again');
  assert.deepEqual(await roomName(back), { text: 'Alice & Bob', mine: true, tab: 'Alice & Bob · Interview Pad' });
  // Her start page lists the room by its name.
  const homePage = await hostCtx.newPage();
  watchPage(homePage, 'host’s start page');
  await homePage.goto(base + '/');
  assert.match(await homePage.textContent('#recent-list li:first-child a'), /^Alice & Bob\S/);
  await homePage.close();
  log('Alice came back with her old copy: she got the room as it is, the code once, and edits flow; her start page lists it by its name');

  // 25. A Rust room, started by a browser whose Yjs client id is higher than the Rust starter code's.
  // A reload brings the room's language and its code back in one transaction (this browser's copy),
  // and so does joining (from the others). With the higher id the transaction lists the language
  // first; the editor used to switch right then, from the text with the code already in it, and then
  // got the code's own event as well: the code showed twice. Ids are random, so this browser's is
  // fixed high, for its first page only (the reload gets a random one, as always).
  const highCtx = await browser.newContext();
  await highCtx.addInitScript(() => {
    if (!location.pathname.startsWith('/r/') || sessionStorage.getItem('e2e:high-id') !== '1') return;
    sessionStorage.removeItem('e2e:high-id');
    const fill = crypto.getRandomValues.bind(crypto);
    let n = 0;
    crypto.getRandomValues = (a) => {
      fill(a);
      if (a instanceof Uint32Array && a.length === 1) a[0] = 0xfffff000 + n++; // where Yjs gets its client ids
      return a;
    };
  });
  const erin = await highCtx.newPage();
  watchPage(erin, 'erin');
  await erin.goto(base + '/');
  await erin.evaluate(() => {
    localStorage.setItem('ip:lang', 'rust');
    sessionStorage.setItem('e2e:high-id', '1');
  });
  await erin.fill('#start-name', 'Erin');
  await startRoom(erin);
  const rustUrl = erin.url();
  const rustCode = LANGS.rust.template;
  await waitEditor(erin, rustCode);
  const copyKey = `ip:doc:${rustUrl.split('/').pop()}`;
  await erin.waitForFunction((k) => localStorage.getItem(k), copyKey);
  const { structs } = Y.decodeUpdate(parseCopy(await erin.evaluate((k) => localStorage.getItem(k), copyKey)).update);
  const langBy = structs.find((s) => s.parentSub === 'lang')?.id.client;
  assert.ok(langBy > fnv1a(`rust\n${rustCode}`), `the language was set by client ${langBy}, higher than the starter's`);

  await erin.reload();
  await waitEditor(erin, rustCode);
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(await readEditor(erin), rustCode);
  assert.equal(await erin.$eval('#lang', (e) => e.value), 'rust');

  const frankCtx = await browser.newContext();
  const frank = await frankCtx.newPage();
  watchPage(frank, 'frank');
  await frank.goto(rustUrl);
  await frank.fill('#name-input', 'Frank');
  await frank.click('#name-submit');
  await waitPeople(frank, 2);
  await waitEditor(frank, rustCode);
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(await readEditor(frank), rustCode);
  assert.equal(await frank.$eval('#lang', (e) => e.value), 'rust');
  await setEditor(frank, rustCode + '\n// from Frank');
  await waitEditor(erin, rustCode + '\n// from Frank');
  await highCtx.close();
  await frankCtx.close();
  log('a Rust room whose language and code arrive together: after a reload and for a newcomer, the code shows once and edits flow');

  // 25b. A language picked in a room's first moments, before the page has the room (each socket here
  // is held back 1.5 s, as on a slow network): a new room begins in it; someone joining switches the
  // room once its code has arrived, and nobody's code shows twice.
  const slowContext = async () => {
    const ctx = await browser.newContext();
    await ctx.routeWebSocket(/\/ws\//, async (ws) => {
      await new Promise((r) => setTimeout(r, 1500));
      ws.connectToServer();
    });
    return ctx;
  };
  const ivoCtx = await slowContext();
  const ivo = await ivoCtx.newPage();
  watchPage(ivo, 'ivo');
  await ivo.goto(base + '/');
  await ivo.fill('#start-name', 'Ivo');
  await startRoom(ivo);
  await ivo.selectOption('#lang', 'cpp');
  assert.equal(await ivo.textContent('#filename'), 'main.cpp');
  await waitEditor(ivo, LANGS.cpp.template);
  assert.equal(await ivo.$eval('#lang', (e) => e.value), 'cpp');
  const judyCtx = await slowContext();
  const judy = await judyCtx.newPage();
  watchPage(judy, 'judy');
  await judy.goto(ivo.url());
  await judy.fill('#name-input', 'Judy');
  await judy.click('#name-submit');
  await judy.selectOption('#lang', 'javascript');
  for (const p of [judy, ivo]) await waitEditor(p, LANGS.javascript.template);
  await new Promise((r) => setTimeout(r, 500));
  for (const p of [judy, ivo]) {
    assert.equal(await readEditor(p), LANGS.javascript.template);
    assert.equal(await p.$eval('#lang', (e) => e.value), 'javascript');
  }
  for (const c of [ivoCtx, judyCtx]) await c.close();
  log('a language picked before the room was there sticks: a new room began in C++, and a newcomer’s pick switched the room once its code was in');

  // 25c. Whoever is in the room first has its code for the next one, also when they can't be expected to
  // answer. Lou writes some code and leaves. Kim opens the link and leaves the name question open: she's
  // not in anyone's list and sees no code yet, but Max gets it from her at once.
  const louCtx = await browser.newContext();
  const lou = await louCtx.newPage();
  watchPage(lou, 'lou');
  await lou.goto(base + '/');
  await lou.fill('#start-name', 'Lou');
  await startRoom(lou);
  const quietUrl = lou.url();
  const quietCode = 'print("is anybody there?")';
  await waitEditor(lou, LANGS.python.template);
  await setEditor(lou, quietCode);
  const isSaved = (p) => p.waitForFunction(() => document.querySelector('#save-state').textContent === 'Saved', null, { timeout: 10_000 });
  await isSaved(lou);
  await louCtx.close();

  const kimCtx = await browser.newContext();
  const kim = await kimCtx.newPage();
  watchPage(kim, 'kim');
  await kim.goto(quietUrl);
  await waitEditor(kim, quietCode);
  const hidden = (sel) => kim.$eval(sel, (e) => getComputedStyle(e).visibility === 'hidden');
  for (const sel of ['#editor', '#output', '#stdin']) assert.equal(await hidden(sel), true, sel);
  const maxCtx = await browser.newContext();
  const max = await maxCtx.newPage();
  watchPage(max, 'max');
  await max.goto(quietUrl);
  await max.fill('#name-input', 'Max');
  await max.click('#name-submit');
  await waitEditor(max, quietCode);
  await isSaved(max);
  assert.deepEqual(await people(max), ['Max']);
  assert.equal(await max.textContent('#conn'), 'Live · nobody else here yet');
  await kim.fill('#name-input', 'Kim');
  await kim.click('#name-submit');
  await waitPeople(max, 2);
  for (const sel of ['#editor', '#output', '#stdin']) assert.equal(await hidden(sel), false, sel);
  await setEditor(kim, quietCode + '\n# me');
  await waitEditor(max, quietCode + '\n# me');
  await isSaved(max);
  await maxCtx.close();
  log('the first one in hadn’t given a name yet: the next one got the code from her all the same, and saw her once she had');

  // Then Kim's page stops, as in a tab the system has put to sleep: her browser still answers the
  // server's pings, so she counts as there, but the page answers nobody. (The debugger stops it, at the
  // next thing it does.) Nora gets the saved code after a few seconds. Kim's page starts over when it
  // wakes: the code once, and edits flow.
  const kimCdp = await kimCtx.newCDPSession(kim);
  await waitPeople(kim, 1);
  await kimCdp.send('Debugger.enable');
  await kimCdp.send('Debugger.pause');
  const noraCtx = await browser.newContext();
  const nora = await noraCtx.newPage();
  watchPage(nora, 'nora');
  await nora.goto(quietUrl);
  await nora.fill('#name-input', 'Nora');
  await nora.click('#name-submit');
  const asked = Date.now();
  await nora.waitForFunction(() => document.querySelector('#conn').textContent === 'Opening the room…', null, { timeout: 5000 });
  await nora.click('#editor .cm-content');
  await nora.keyboard.insertText('nobody has this yet'); // refused: the document isn't the room's yet
  assert.equal(await readEditor(nora), '');
  await nora.waitForFunction(() => document.querySelector('#save-state').textContent === 'Saved', null, { timeout: 20_000 });
  assert.equal(await readEditor(nora), quietCode + '\n# me');
  const tookMs = Date.now() - asked;
  const reloaded = kim.waitForEvent('load', { timeout: 15_000 });
  await kimCdp.send('Debugger.disable');
  await reloaded;
  await waitPeople(nora, 2);
  await waitEditor(kim, quietCode + '\n# me');
  await setEditor(nora, quietCode + '\n# us');
  await waitEditor(kim, quietCode + '\n# us');
  await kimCtx.close();
  await noraCtx.close();
  log(`the only other one there was a page asleep: the saved code came after ${(tookMs / 1000).toFixed(1)} s, and that page started over when it woke`);

  // 26. Closing a room after the interview. Grace starts a room (her browser keeps its key), Henry
  // joins and types; only Grace's page offers Close room. Closing it sends Henry out and his browser
  // forgets the room; Grace keeps the code on screen, read-only; the server keeps it sealed for her key;
  // the link opens nothing anymore, for Henry or for someone new; and Grace's browser shows her the code
  // again later.
  const graceCtx = await browser.newContext();
  const grace = await graceCtx.newPage();
  watchPage(grace, 'grace');
  await grace.goto(base + '/');
  await grace.fill('#start-name', 'Grace');
  await grace.fill('#start-title', 'Interview with Henry');
  await startRoom(grace);
  const closeUrl = grace.url();
  const closeId = closeUrl.split('/').pop();
  await grace.waitForFunction(() => /def main\(\):/.test(document.querySelector('#editor .cm-content').textContent));
  assert.equal(await grace.isVisible('#close-room'), true);
  const henryCtx = await browser.newContext();
  const henry = await henryCtx.newPage();
  watchPage(henry, 'henry');
  await henry.goto(closeUrl);
  await henry.fill('#name-input', 'Henry');
  await henry.click('#name-submit');
  await waitPeople(henry, 2);
  assert.equal(await henry.isVisible('#close-room'), false);
  const answer = 'print("my answer")';
  await setEditor(henry, answer);
  await waitEditor(grace, answer);
  await henry.waitForFunction((k) => localStorage.getItem(k), `ip:doc:${closeId}`);
  await grace.waitForFunction(() => document.querySelector('#save-state').textContent === 'Saved', null, { timeout: 10_000 });
  // Both pages hold the lock that keeps Chrome from freezing their tabs (provider.js), while the room's open.
  const holdsLock = (page) => page.evaluate(async (name) => (await navigator.locks.query()).held.some((l) => l.name === name), ROOM_LOCK);
  assert.deepEqual([await holdsLock(grace), await holdsLock(henry)], [true, true]);

  await grace.click('#close-room');
  await grace.waitForSelector('#close-dialog[open]');
  await grace.click('#close-confirm');
  await henry.waitForSelector('#closed:not([hidden])');
  assert.equal(await henry.isVisible('#room'), false);
  assert.equal(await henry.evaluate((k) => localStorage.getItem(k), `ip:doc:${closeId}`), null);
  assert.ok(!(await henry.evaluate(() => localStorage.getItem('ip:rooms') || '')).includes(closeId));
  assert.ok(!(await henry.evaluate(() => document.title + JSON.stringify(localStorage))).includes('Interview with'));
  await grace.waitForFunction(() => /Room closed · only you can see this/.test(document.querySelector('#conn').textContent));
  await grace.waitForSelector('#kept:not([hidden])');
  assert.match(await grace.textContent('#kept-text'), /only you can see its code/);
  assert.equal(await readEditor(grace), answer);
  await grace.click('#editor .cm-content');
  await grace.keyboard.insertText('more');
  await grace.keyboard.press('ControlOrMeta+z');
  assert.equal(await readEditor(grace), answer); // read-only now
  assert.deepEqual([await holdsLock(grace), await holdsLock(henry)], [false, false]);
  assert.equal(await grace.isVisible('#close-room'), false);
  assert.ok((await grace.evaluate(() => localStorage.getItem('ip:keys') || '')).includes(closeId)); // her key stays
  // The name stays too, but a closed room isn't renamed anymore.
  assert.deepEqual(await roomName(grace), { text: 'Interview with Henry', mine: false, tab: 'Interview with Henry · Interview Pad' });
  if (server) {
    assert.equal(server.store.get(roomKey(closeId)), null);
    assert.equal(server.store.titleOf(roomKey(closeId)), '');
    assert.ok(!Buffer.from(server.store.sealedCode(roomKey(closeId))).includes('my answer'));
  }

  // The link opens nothing now: Henry reloads, and Ivy, who has never been there, sees so at once.
  await henry.reload();
  await henry.waitForSelector('#closed:not([hidden])');
  const ivyCtx = await browser.newContext();
  const ivy = await ivyCtx.newPage();
  watchPage(ivy, 'ivy');
  await ivy.goto(closeUrl);
  await ivy.waitForSelector('#closed:not([hidden])');
  assert.equal(await ivy.$('#name-dialog[open]'), null);
  assert.match(await ivy.textContent('#closed-text'), /Only the person who made the room can still see its code/);
  assert.ok(!(await ivy.evaluate(() => document.title + document.body.textContent)).includes('Interview with Henry'));
  // Grace comes back: her browser has the key, so the room's link shows her the code and the name the server kept.
  // (Her browser's own note of the name is taken away first.)
  await grace.goto(base + '/');
  await grace.evaluate(() => localStorage.setItem('ip:rooms', JSON.stringify(JSON.parse(localStorage.getItem('ip:rooms')).map(({ n, ...x }) => x))));
  await grace.goto(closeUrl);
  await grace.waitForSelector('#kept:not([hidden])');
  assert.deepEqual(await roomName(grace), { text: 'Interview with Henry', mine: false, tab: 'Interview with Henry · Interview Pad' });
  await grace.waitForFunction((a) => document.querySelector('#editor .cm-content').textContent.includes(a), answer);
  assert.match(await grace.textContent('#kept-text'), /^Closed .*only you can see its code/);
  assert.equal(await grace.isVisible('#run'), false); // nothing runs in a closed room
  await grace.goto(base + '/');
  assert.match(await grace.textContent('#recent-list'), /^\s*Interview with Henry.*closed/);
  for (const c of [graceCtx, henryCtx, ivyCtx]) await c.close();
  log('Grace closed her room after the interview: Henry was sent out and his browser forgot it, the link opens nothing anymore, and only Grace still sees the code (sealed on the server)');

  // 27. Nothing unexpected went wrong along the way.
  assert.deepEqual(problems, []);
  log('no page errors or unexpected console errors');
  console.log('\nall good');
} catch (err) {
  console.error('\nFAILED:', err);
  if (problems.length) console.error('problems seen:\n  ' + problems.join('\n  '));
  for (const [who, page] of pages) {
    if (page.isClosed()) continue;
    const state = await page
      .evaluate(() => ({
        status: document.querySelector('#run-status')?.textContent,
        hint: document.querySelector('#run-hint')?.textContent,
        output: document.querySelector('#output .run.newest')?.textContent.slice(-600),
        editor: [...document.querySelectorAll('#editor .cm-line')].map((l) => l.textContent).join('\n').slice(0, 300),
        focus: document.activeElement?.id || document.activeElement?.className || document.activeElement?.tagName,
        toast: document.querySelector('#toast:not([hidden])')?.textContent,
      }))
      .catch((e) => String(e));
    console.error(`${who}:`, state);
  }
  if (consoleLog.length) console.error('console:\n  ' + consoleLog.slice(-30).join('\n  '));
  process.exitCode = 1;
} finally {
  await browser.close();
  if (remote) {
    await closeRooms(base).catch((e) => {
      console.error(`rooms opened on ${base} may still be open:`, e);
      process.exitCode = 1;
    });
  }
  await server?.close();
}
