// How the editor looks, in a real browser (headless Chromium from the Playwright cache), in light and
// dark mode: a selection shows on the line the caret is on, your own and the other person's; another
// person's caret shows their name, which never gets into the code; the syntax
// colours of all four languages are the ones meant, both what the grammars tag and what the name rules
// add (web/src/highlight.js); every colour is readable on the editor's background.
//
// Needs `npm run build` first. Runs on its own (no internet, no vendor folder needed).
//   node test/e2e-editor.mjs [--headed]
// Set CHROME=/path/to/chrome to use a different browser binary.

import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer } from '../server/server.mjs';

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

// A name, and the colour it should have (--syn-… in style.css; `text` is the editor's own). + is bold.
const CODE = {
  python: {
    code: `import heapq

class LRUCache:
    def get(self, key: int) -> int:
        heapq.heappush(self.items, key)
        print(f"{key:>5}\\n", MAX_N, None)  # done`,
    want: {
      heapq: 'module', class: 'keyword', LRUCache: 'type+', get: 'def+', self: 'keyword', int: 'type', heappush: 'call',
      items: 'field', print: 'builtin', '>5': 'escape', '\\n': 'escape', MAX_N: 'constant', None: 'constant', '# done': 'comment',
    },
  },
  javascript: {
    code: `class Queue {
  #items = new Map();
  push(item) { this.#items.set(item, undefined); }
}
const add = (a, b) => a + b;
console.log(\`\${add(1, 2)}\`, 'x', /\\d/);`,
    want: {
      Queue: 'type+', '#items': 'field', Map: 'type', push: 'def+', this: 'keyword', set: 'call', undefined: 'constant',
      add: 'def+', '=>': 'keyword', console: 'builtin', log: 'call', '${': 'escape', "'x'": 'string', '/\\d/': 'string',
    },
  },
  rust: {
    code: `use std::collections::HashMap;
#[derive(Debug)]
struct Graph<'a> { name: &'a str, seen: HashMap<u32, u32> }
const MAX_N: usize = 3;
fn main() {
    let m: Option<u32> = None;
    let seen: HashMap<u32, u32> = HashMap::new();
    if !seen.is_empty() { println!("{}", MAX_N); }
}`,
    want: {
      std: 'module', HashMap: 'type', '#[derive(Debug)]': 'meta', Graph: 'type+', "'a": 'meta', name: 'field', MAX_N: 'constant',
      main: 'def+', None: 'type', new: 'call', '!': 'text', println: 'builtin',
    },
  },
  cpp: {
    code: `#include <vector>
struct Node { int val; int get() const { return val; } };
int main() {
    int n = 3;
    std::vector<int> seen(n);
    std::cout << Node{1}.get() << '\\n';
}`,
    want: {
      '#include': 'meta', '<vector>': 'string', Node: 'type+', val: 'field', get: 'def+', int: 'type', std: 'module', vector: 'type',
      seen: 'text', cout: 'builtin', '\\n': 'escape',
    },
  },
};

let step = 0;
const log = (msg) => console.log(`${String(++step).padStart(2)}. ${msg}`);

const server = await startServer({ port: 0, publicDir: path.join(root, 'dist/public') });
const browser = await chromium.launch({ executablePath: findChrome(), headless: !headed, args: ['--no-sandbox'] });
const problems = [];

async function join(name, url) {
  const page = await (await browser.newContext({ viewport: { width: 1200, height: 700 } })).newPage();
  page.on('pageerror', (err) => problems.push(`${name} page error: ${err.message}`));
  // Without the vendor folder, the languages can't load; that isn't what this tests.
  page.on('console', (m) => m.type() === 'error' && !/vendor|Failed to load|404|import/i.test(m.text()) && problems.push(`${name}: ${m.text()}`));
  await page.goto(url);
  if (/\/r\//.test(url)) {
    await page.fill('#name-input', name);
    await page.click('#name-submit');
  } else {
    await page.fill('#start-name', name);
    await page.click('#start-form button[type=submit]');
  }
  await page.waitForFunction(() => document.querySelector('#editor .cm-content')?.textContent.includes('Hello, world!'));
  return page;
}

async function setCode(page, code) {
  await page.click('#editor .cm-content');
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.insertText(code);
}

/** Where `text` is on the page: the middle of its line, and its own box. */
const boxOf = (page, text) =>
  page.evaluate((text) => {
    const walk = document.createTreeWalker(document.querySelector('#editor .cm-content'), NodeFilter.SHOW_TEXT);
    for (let n = walk.nextNode(); n; n = walk.nextNode()) {
      const at = n.data.indexOf(text);
      if (at < 0) continue;
      const r = document.createRange();
      r.setStart(n, at);
      r.setEnd(n, at + text.length);
      const { x, y, width, height } = r.getBoundingClientRect();
      return { x, y, width, height };
    }
    throw new Error(`no ${text} in the editor`);
  }, text);

try {
  const ann = await join('Ann', `http://127.0.0.1:${server.port}/`);
  const ben = await join('Ben', ann.url());
  await setCode(ann, 'first line\nvalue = [1,      2]\nlast line');
  await ben.waitForFunction(() => document.querySelector('#editor .cm-content').textContent.includes('last line'));

  for (const scheme of ['light', 'dark']) {
    await ann.emulateMedia({ colorScheme: scheme });

    // 1. The blank part of a line, with the caret at the end of the line: only a selection can change its look.
    const gap = await boxOf(ann, '      ');
    const clip = { x: gap.x + gap.width / 4, y: gap.y + 2, width: gap.width / 2, height: gap.height - 4 };
    const look = async () => (await ann.waitForTimeout(150), ann.screenshot({ clip, caret: 'hide' }));
    await ann.mouse.click(gap.x + gap.width + 200, gap.y + gap.height / 2);
    const none = await look();
    await ann.keyboard.press('Shift+Home');
    const own = await look();
    assert.ok(!own.equals(none), `${scheme}: a selection on the caret's line can be seen`);

    // 2. Ben selects the same line, while Ann's caret is on it.
    await ann.mouse.click(gap.x + gap.width + 200, gap.y + gap.height / 2);
    assert.ok((await look()).equals(none), `${scheme}: no selection, no highlight`);
    const theirs = await boxOf(ben, '      ');
    await ben.mouse.click(theirs.x + theirs.width + 200, theirs.y + theirs.height / 2);
    await ben.keyboard.press('Shift+Home');
    await ann.waitForSelector('#editor .cm-ySelection');
    const other = await look();
    assert.ok(!other.equals(none) && !other.equals(own), `${scheme}: the other person's selection can be seen, in their colour`);
    await ben.keyboard.press('End');
    await ann.waitForSelector('#editor .cm-ySelection', { state: 'detached' });
  }
  log('light and dark: your own selection and the other person’s both show on the line the caret is on');

  // Typing over a selection that ends right at the other person's caret. The browser joins the lines itself
  // then, and takes along any text that the caret holds in the page: their name ended up in the code.
  const bothShow = async (code) => {
    for (const [who, page] of [['Ann', ann], ['Ben', ben]]) {
      const lines = () => page.$$eval('#editor .cm-line', (els) => els.map((e) => e.textContent).join('\n'));
      for (const until = Date.now() + 3000; (await lines()) !== code && Date.now() < until; ) await page.waitForTimeout(50);
      assert.equal(await lines(), code, `${who}'s page shows the code that was typed, and nothing else`);
    }
  };
  let code;
  for (let i = 0; i < 8; i++) {
    code = `for a in range(${i}):\n    print(a)\n\n# ${i}`;
    await setCode(i % 2 ? ben : ann, code); // and leaves that person's caret at the end, where the next selection ends
    await bothShow(code);
  }
  assert.equal(await ann.$eval('#editor .cm-ySelectionCaret', (e) => getComputedStyle(e, '::after').content), '"Ben"', 'Ben’s caret shows his name');
  // Single keys: a bracket goes around the selected lines, any other key replaces them, and undo brings them back.
  await ann.click('#editor .cm-content');
  await ann.keyboard.press('ControlOrMeta+a');
  for (const [key, then] of [['(', `(${code})`], ['x', '(x)'], ['ControlOrMeta+z', `(${code})`], ['ControlOrMeta+z', code]]) {
    await ann.waitForTimeout(600); // edits closer together than this are one step to undo
    await ann.keyboard.press(key);
    await bothShow(then);
  }
  log('typing over a selection that ends at the other person’s caret leaves their name out of the code');

  // 3. The colours.
  for (const [lang, { code, want }] of Object.entries(CODE)) {
    if (lang !== 'python') {
      await ann.selectOption('#lang', lang);
      await ann.waitForFunction(() => document.querySelector('#editor .cm-content')?.textContent.includes('Hello, world!'));
    }
    await setCode(ann, code);
    for (const scheme of ['light', 'dark']) {
      await ann.emulateMedia({ colorScheme: scheme });
      const got = await ann.evaluate((want) => {
        const probe = document.body.appendChild(document.createElement('i'));
        const name = (colour) => {
          for (const kind of new Set(['text', ...Object.values(want)])) {
            probe.style.color = kind === 'text' ? 'var(--text)' : `var(--syn-${kind.replace('+', '')})`;
            if (getComputedStyle(probe).color === colour) return kind.replace('+', '');
          }
          return colour;
        };
        const found = {};
        const walk = document.createTreeWalker(document.querySelector('#editor .cm-content'), NodeFilter.SHOW_TEXT);
        for (let n = walk.nextNode(); n; n = walk.nextNode()) {
          const text = n.data.trim();
          if (!Object.hasOwn(want, text) || Object.hasOwn(found, text)) continue;
          const css = getComputedStyle(n.parentElement);
          found[text] = name(css.color) + (Number(css.fontWeight) >= 600 ? '+' : '');
        }
        probe.remove();
        return found;
      }, want);
      // Two kinds may share one colour (escapes and built-ins do in light mode).
      const shared = scheme === 'light' ? (kind) => kind.replace('escape', 'builtin') : (kind) => kind;
      const plain = (o) => Object.fromEntries(Object.keys(want).map((k) => [k, shared(o[k] ?? 'not found')]));
      assert.deepEqual(plain(got), plain(want), `${lang}, ${scheme}`);
    }
    log(`${lang}: ${Object.keys(want).length} names and tokens have the colours they should, light and dark`);
  }

  // 4. Contrast: 4.5 to 1 is what WCAG asks for text this size.
  for (const scheme of ['light', 'dark']) {
    await ann.emulateMedia({ colorScheme: scheme });
    const low = await ann.evaluate(() => {
      const css = getComputedStyle(document.documentElement);
      const light = (hex) => {
        const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
        return 0.2126 * r + 0.7152 * g + 0.0722 * b;
      };
      const bg = light(css.getPropertyValue('--code-bg').trim());
      const kinds = ['keyword', 'string', 'escape', 'constant', 'comment', 'def', 'call', 'builtin', 'type', 'field', 'module', 'meta'];
      return kinds
        .map((k) => [k, light(css.getPropertyValue(`--syn-${k}`).trim())])
        .map(([k, l]) => [k, (Math.max(l, bg) + 0.05) / (Math.min(l, bg) + 0.05)])
        .filter(([, ratio]) => !(ratio >= 4.5));
    });
    assert.deepEqual(low, [], `${scheme}: every colour has a contrast of at least 4.5`);
  }
  log('every syntax colour has a contrast of 4.5 or more on the editor’s background');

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
