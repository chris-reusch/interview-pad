// Autocomplete in real browsers (headless Chromium from the Playwright cache): the list at a dot in all
// four languages; Tab, Enter, Escape, the arrows and Ctrl+Space; whole programs typed with Enter after
// every line, which must come out as typed; Run with the list open; no list in strings, comments, new
// names and the Input box; two people typing at once, where one must not see the other's list or move
// what it puts in; that the list can be read; the template page. Then every name in the tables
// (web/src/suggest-names.js) is looked up in the languages themselves, on the page's own runtimes.
//
// Needs `npm run build` first, and the /vendor/ folder (`node scripts/vendor.mjs ~/interview-pad/vendor`;
// VENDOR_DIR says where, if elsewhere).
//   node test/e2e-suggest.mjs [--headed]
// Set CHROME=/path/to/chrome to use a different browser binary.

import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer } from '../server/server.mjs';
import { checks, missing } from './real-names.mjs';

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

const vendorDir = process.env.VENDOR_DIR || path.join(os.homedir(), 'interview-pad/vendor');
if (!fs.existsSync(vendorDir)) {
  console.error(`no ${vendorDir}: run \`node scripts/vendor.mjs ${vendorDir}\` first (or set VENDOR_DIR)`);
  process.exit(1);
}

let step = 0;
const t0 = Date.now();
const log = (msg) => console.log(`${String(++step).padStart(2)}. ${msg}  (${((Date.now() - t0) / 1000).toFixed(1)} s)`);

const server = await startServer({ port: 0, publicDir: path.join(root, 'dist/public'), vendorDir });
const base = `http://127.0.0.1:${server.port}`;
const browser = await chromium.launch({ executablePath: findChrome(), headless: !headed, args: ['--no-sandbox'] });
const problems = [];

async function newPage(who) {
  const page = await (await browser.newContext({ viewport: { width: 1200, height: 800 } })).newPage();
  page.on('pageerror', (err) => problems.push(`${who} page error: ${err.message}`));
  page.on('console', (m) => m.type() === 'error' && problems.push(`${who} console error: ${m.text()}`));
  return page;
}

async function join(who, url) {
  const page = await newPage(who);
  await page.goto(url);
  if (/\/r\//.test(url)) {
    await page.fill('#name-input', who);
    await page.click('#name-submit');
  } else {
    await page.fill('#start-name', who);
    await page.click('#start-form button[type=submit]');
  }
  await page.waitForFunction(() => document.querySelector('#editor .cm-content')?.textContent.includes('Hello, world!'));
  return page;
}

// ---- the editor

const textOf = (page, sel = '#editor') => page.$$eval(`${sel} .cm-line`, (lines) => lines.map((l) => l.textContent).join('\n'));

/** Waits until the editors of all these people hold this text. */
async function same(text, ...pages) {
  for (const page of pages) {
    for (let i = 0; (await textOf(page)) !== text && i < 50; i++) await page.waitForTimeout(100);
    assert.equal(await textOf(page), text);
  }
}

/** Puts code in the editor all at once, with the cursor at its ‸ (or at its end). */
async function setCode(page, marked, sel = '#editor') {
  const code = marked.replace('‸', '');
  await page.click(`${sel} .cm-content`);
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.press('Backspace');
  if (code) await page.keyboard.insertText(code);
  const back = marked.includes('‸') ? code.length - marked.indexOf('‸') : 0;
  for (let i = 0; i < back; i++) await page.keyboard.press('ArrowLeft');
}

/** Each language has an editor of its own: waits until the old one is gone and the new one is there. */
async function pickLanguage(page, lang) {
  if ((await page.$eval('#lang', (e) => e.value)) === lang) return;
  await page.$eval('#editor .cm-editor', (e) => e.classList.add('the-old-one'));
  await page.selectOption('#lang', lang);
  await page.waitForFunction(() => document.querySelector('#editor .cm-editor:not(.the-old-one)') && !document.querySelector('#editor .the-old-one'));
}

// ---- the list

const LIST = '.cm-tooltip-autocomplete';
const isOpen = async (page) => !!(await page.$(LIST));
const names = (page) => page.$$eval(`${LIST} .cm-completionLabel`, (els) => els.map((e) => e.textContent));
const chosen = (page) => page.$eval(`${LIST} li[aria-selected]`, (e) => e.textContent);
// The editor waits 0.1 s after a key before it looks for names, and for 75 ms ignores keys meant for the line.
const settle = (page) => page.waitForTimeout(350);

/** Types it, and gives what's on the list then, or null. */
async function type(page, text) {
  await page.keyboard.type(text, { delay: 15 });
  await settle(page);
  return (await isOpen(page)) ? names(page) : null;
}
/** Types it, and gives what's on the list, which must come (a browser busy loading a compiler takes a while). */
async function offered(page, text) {
  if (await type(page, text)) return names(page);
  await page.waitForSelector(LIST, { timeout: 10_000 });
  await settle(page);
  return names(page);
}
const includes = (list, ...wanted) => {
  assert.ok(list, `no list; wanted ${wanted}`);
  for (const name of wanted) assert.ok(list.includes(name), `${name} isn't on the list: ${list.slice(0, 12)}`);
};

/**
 * Types a program as people do, with Enter after every line. The editor does the indenting and puts in
 * the closing brackets. Gives its lines as they come out.
 */
async function typeProgram(page, code) {
  await setCode(page, '');
  let opened = 0;
  const indentNow = () =>
    page.evaluate(() => {
      let n = getSelection().focusNode;
      while (n && !n.classList?.contains('cm-line')) n = n.parentNode;
      return /^ */.exec(n.textContent)[0].length;
    });
  for (const line of code.split('\n')) {
    const text = line.trim();
    if (/^[}\])]/.test(text)) {
      await page.keyboard.press('ArrowDown'); // it's on the next line already
      await page.keyboard.press('End');
      await page.keyboard.type(text.replace(/^[}\])]+/, ''));
    } else {
      for (let i = 0; i < 9 && (await indentNow()) > /^ */.exec(line)[0].length; i++) await page.keyboard.press('Shift+Tab');
      if (await type(page, text)) opened++;
    }
    await page.keyboard.press('Enter');
  }
  const lines = (await textOf(page)).split('\n').map((l) => l.trimEnd());
  return { lines: lines.filter(Boolean), opened };
}

const runs = (page) => page.$eval('#run-status', (e) => Number(/^Run (\d+)/.exec(e.textContent)?.[1] ?? 0));
async function finished(page, n) {
  await page.waitForFunction((n) => new RegExp(`^Run ${n} .*(finished|exited|didn’t compile|stopped|crashed)`).test(document.querySelector('#run-status').textContent), n, { timeout: 90_000 });
  return page.$eval('#output .run.newest .run-out', (e) => e.textContent);
}
async function run(page, code) {
  await setCode(page, code);
  await page.waitForFunction(() => !document.querySelector('#run').disabled, null, { timeout: 60_000 });
  const n = (await runs(page)) + 1;
  await page.click('#run');
  return finished(page, n);
}

// ---- the test

const AT_A_DOT = {
  python: ['class Graph:\n    def __init__(self):\n        self.edges = {}\n\ng = Graph()\nwords = ["b", "a"]\nwords‸', ['append', 'pop', 'sort'], ['g', ['edges']]],
  javascript: ['class Queue {\n  items = [];\n  push(item) { this.items.push(item); }\n}\nconst q = new Queue();\nconst seen = new Map();\nseen‸', ['get', 'has', 'set'], ['q', ['items', 'push']]],
  rust: ['struct Node { val: i32 }\nfn main() {\n    let n = Node { val: 1 };\n    let mut words = vec!["b", "a"];\n    words‸\n}', ['push', 'sort', 'iter'], ['n', ['val']]],
  cpp: ['#include <vector>\nstruct Node { int val; };\nint main() {\n    Node n{1};\n    std::vector<int> nums = {2, 1};\n    nums‸\n}', ['push_back', 'size', 'begin'], ['n', ['val']]],
};

const TYPED = {
  python: `import heapq
from collections import deque
class Node:
    def __init__(self, val, next=None):
        self.val = val
        self.next = next
def two_sum(nums, target):
    result = None
    seen = {}
    for i, x in enumerate(nums):
        if target - x in seen:
            res = seen[target - x], i
            return res
        seen[x] = i
        if i > 99:
            break
        else:
            continue
    return None
total = in_order = heap = []
res = total
results = res
best = max
res
def later():
    pass`,
  javascript: `class Queue {
  constructor() {
    this.items = []
    this.head = null
  }
  get size() {
    return this.items.length
  }
}
const res = new Map()
const result = res
let best = result
best = null
for (const r of result) {
  if (!r) continue
  console.log(r)
}`,
  rust: `use std::collections::HashMap;
fn count(words: &[&str]) -> usize {
    let mut seen = HashMap::new();
    for w in words {
        *seen.entry(w).or_insert(0) += 1
    }
    let total = seen.len();
    total
}
fn main() {
    let ok = count(&["a"]) == 1;
    if ok { return }
}`,
  cpp: `#include <iostream>
using namespace std;
int main() {
    int n = 0;
    auto res = n;
    cout << res
        << endl;
    if (n)
        return 1;
    else
        return res;
}`,
};

try {
  const ann = await join('Ann', `${base}/`);
  const ben = await join('Ben', ann.url());

  // 1. At a dot, in each language: the standard types, and the code's own.
  for (const [lang, [code, standard, [own, members]]] of Object.entries(AT_A_DOT)) {
    await pickLanguage(ann, lang);
    await setCode(ann, code);
    includes(await offered(ann, '.'), ...standard);
    assert.equal(await isOpen(ben), false, 'Ben sees Ann’s list');
    await ann.keyboard.press('Escape');
    await setCode(ann, code.replace(/\w+‸/, `${own}‸`));
    assert.deepEqual((await offered(ann, '.')).sort(), members, `${lang}: the code’s own ${own}`);
    await ann.keyboard.press('Escape');
  }
  log('Python, JavaScript, Rust and C++: a dot opens the list, with what the value has; nobody else sees it');

  // 2. The keys.
  await pickLanguage(ann, 'python');
  await setCode(ann, 'words = ["b", "a"]\n');
  includes(await offered(ann, 'words.so'), 'sort');
  assert.equal(await chosen(ann), 'sort(*, key=None, reverse=False)');
  await ann.keyboard.press('Tab');
  await same('words = ["b", "a"]\nwords.sort', ann, ben);
  assert.equal(await isOpen(ann), false);
  await offered(ann, '()\nprint(wo');
  await ann.keyboard.press('Enter');
  await same('words = ["b", "a"]\nwords.sort()\nprint(words)', ann, ben);
  await setCode(ann, 'words = []\n');
  await offered(ann, 'words.');
  await ann.keyboard.press('ArrowDown');
  await ann.keyboard.press('ArrowDown');
  const third = (await names(ann))[2];
  assert.ok((await chosen(ann)).startsWith(third));
  await ann.keyboard.press('Enter');
  await same(`words = []\nwords.${third}`, ann, ben);
  log('Tab and Enter take the chosen name, the arrows choose another');

  await setCode(ann, 'words = []\n');
  includes(await offered(ann, 'wor'), 'words');
  await ann.keyboard.press('Escape');
  assert.equal(await isOpen(ann), false);
  await same('words = []\nwor', ann, ben);
  await ann.keyboard.press('Control+Space');
  await ann.waitForSelector(LIST);
  includes(await names(ann), 'words');
  await ann.keyboard.press('Escape');
  await ann.keyboard.press('Enter');
  await ann.keyboard.press('Control+Space'); // on an empty line
  await ann.waitForSelector(LIST);
  includes(await names(ann), 'words', 'def', 'for'); // it shows the first hundred
  await ann.keyboard.press('Escape');
  await setCode(ann, 'if True:\n');
  await ann.keyboard.press('Tab');
  await same('if True:\n    ', ann); // no list: Tab indents
  log('Escape closes the list and leaves what was typed; Ctrl+Space opens it anywhere; without a list, Tab indents');

  // 3. The thing that would annoy people most: Enter changing a line that was finished.
  for (const [lang, code] of Object.entries(TYPED)) {
    await pickLanguage(ann, lang);
    const { lines, opened } = await typeProgram(ann, code);
    assert.deepEqual(lines, code.split('\n'), `${lang}: what was typed`);
    assert.ok(opened || lang === 'rust' || lang === 'cpp', `${lang}: the list never opened, so this tested nothing`);
  }
  log('whole programs typed with Enter after every line came out exactly as typed');

  // 4. Run, with the list open.
  await pickLanguage(ann, 'python');
  await ann.waitForFunction(() => !document.querySelector('#run').disabled, null, { timeout: 60_000 });
  await setCode(ann, 'words = ["ran"]\nprint(words[0])\n');
  await offered(ann, 'wor');
  const n = (await runs(ann)) + 1;
  await ann.keyboard.press('ControlOrMeta+Enter');
  assert.match(await finished(ann, n), /^ran\n[\s\S]*NameError: name 'wor' is not defined/);
  assert.equal(await isOpen(ann), false);
  await same('words = ["ran"]\nprint(words[0])\nwor', ann, ben);
  log('Ctrl+Enter with the list open closes it and runs the code, and puts nothing in');

  // 5. Where there's nothing to offer.
  for (const [code, typed] of [
    ['words = []\nprint("‸")', 'wor'],
    ['words = []\nprint(f"a ‸")', 'wor'],
    ['words = []\n# ', 'the wor'],
    ['words = []\ndef ', 'wor'],
    ['words = []\nfor ', 'wor'],
    ['words = []\nx = ', '1.'],
  ]) {
    await setCode(ann, code);
    assert.equal(await type(ann, typed), null, `a list in: ${code} + ${typed}`);
  }
  await setCode(ann, 'words = []\nprint(f"{‸}")');
  includes(await offered(ann, 'wor'), 'words'); // the braces of an f-string are code
  await ann.keyboard.press('Escape');
  if (!(await ann.isVisible('#stdin .cm-content'))) await ann.click('#stdin-toggle');
  await ann.click('#stdin .cm-content');
  assert.equal(await type(ann, 'wor'), null, 'a list in the Input box');
  log('no list in strings, comments, numbers, new names and the Input box');

  // 6. Two people at once: Ben writes above, then right before the word that Ann is finishing.
  await setCode(ann, 'words = []\n');
  await same('words = []\n', ben);
  includes(await offered(ann, 'words.app'), 'append');
  await ben.click('#editor .cm-line');
  await ben.keyboard.press('Home');
  await ben.keyboard.type('import re\n', { delay: 15 });
  await same('import re\nwords = []\nwords.app', ann);
  assert.equal(await isOpen(ann), true, 'Ben’s typing closed Ann’s list');
  await ann.keyboard.press('Tab');
  await same('import re\nwords = []\nwords.append', ann, ben);
  await setCode(ann, 'words = []\n');
  await same('words = []\n', ben);
  await offered(ann, 'wor');
  await ben.click('#editor .cm-line >> nth=1');
  await ben.keyboard.press('Home');
  await ben.keyboard.type('# ', { delay: 15 });
  await same('words = []\n# wor', ann);
  await ann.keyboard.press('Tab'); // the list may be gone by now, and then it's an indent
  await settle(ann);
  const after = await textOf(ann);
  assert.ok(['words = []\n# words', 'words = []\n    # wor', 'words = []\n# wor'].includes(after), `came out as ${after}`);
  await same(after, ben);
  log('what one person takes from the list lands in the right place while the other is typing');

  // 7. The list can be read: whole lines, and a contrast of 4.5 to 1 in every row, light and dark.
  await setCode(ann, 'words = []\n');
  await offered(ann, 'words.p');
  await ann.keyboard.press('Backspace');
  await offered(ann, 'p');
  for (const scheme of ['light', 'dark']) {
    await ann.emulateMedia({ colorScheme: scheme });
    await ann.waitForTimeout(100);
    const low = await ann.evaluate((LIST) => {
      const rgb = (css) => css.match(/[\d.]+/g).map(Number);
      const light = (css) => rgb(css).slice(0, 3).map((c) => c / 255).map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)).reduce((sum, c, i) => sum + c * [0.2126, 0.7152, 0.0722][i], 0);
      const behind = (el) => {
        for (let e = el; e; e = e.parentElement) {
          const css = getComputedStyle(e).backgroundColor;
          if ((rgb(css)[3] ?? 1) > 0) return css;
        }
        return 'rgb(255, 255, 255)';
      };
      const found = [];
      const els = [...document.querySelectorAll(`${LIST} li, ${LIST} li span`)].filter((e) => e.textContent.trim());
      for (const el of els) {
        const [a, b] = [light(getComputedStyle(el).color), light(behind(el))];
        const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
        if (ratio < 4.5) found.push(`${el.className || el.tagName} ${el.textContent}: ${ratio.toFixed(2)}`);
      }
      return els.length ? found : ['no list'];
    }, LIST);
    assert.deepEqual(low, [], scheme);
  }
  await setCode(ann, 'words = []\n');
  await offered(ann, 'words.');
  const cut = await ann.$eval(`${LIST} > ul`, (ul) => (ul.clientHeight - 8) % ul.firstElementChild.offsetHeight);
  assert.equal(cut, 0, 'the last row is cut off');
  await ann.keyboard.press('Escape');
  log('the list can be read in light and dark mode, and shows whole rows');

  // 8. The template page has the same editor.
  const writer = await newPage('the template page');
  await writer.goto(`${base}/t/new`);
  await setCode(writer, 'class Stack:\n    def push(self, x): pass\n\ns = Stack()\ns‸', '#tpl-editor');
  assert.deepEqual(await offered(writer, '.'), ['push']);
  await writer.keyboard.press('Tab');
  assert.match(await textOf(writer, '#tpl-editor'), /\ns\.push$/);
  log('the template page offers names too');

  // 9. Every name in the tables is real, on the runtimes that people's code runs on.
  for (const [lang, make] of Object.entries(checks)) {
    await pickLanguage(ann, lang);
    const programs = make();
    for (const program of programs) {
      const output = await run(ann, program);
      assert.deepEqual(missing(output), [], `${lang}: names its tables have and the language doesn’t`);
    }
    log(`${lang}: every name in the tables exists (${programs.length === 1 ? 'one program' : `${programs.length} programs`})`);
  }

  assert.deepEqual(problems, []);
  console.log('\nall good');
} catch (err) {
  console.error('\nFAILED:', err);
  if (problems.length) console.error('problems seen:\n  ' + problems.join('\n  '));
  process.exitCode = 1;
} finally {
  await browser.close();
  await server.close();
}
