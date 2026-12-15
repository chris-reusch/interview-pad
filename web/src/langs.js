// The languages a room can use. Each one has its own buffer in the shared document (code.py,
// code.js, code.rs, code.cpp), so switching languages loses nothing, and its own starter code.
// Which language the room is in lives in the shared map `pad` (key `lang`), so everyone switches
// together.

import * as Y from 'yjs';
import { CODE_KEYS, DEFAULT_LANG, isLang, fnv1a } from './schema.js';
import { python } from '@codemirror/lang-python';
import { javascript } from '@codemirror/lang-javascript';
import { rust } from '@codemirror/lang-rust';
import { cpp } from '@codemirror/lang-cpp';

export const LANGS = {
  python: {
    label: 'Python',
    key: CODE_KEYS.python,
    file: 'main.py',
    mime: 'text/x-python',
    indent: 4,
    support: () => python(),
    stdinHint: 'Optional: what input() and sys.stdin read',
    template: `# Welcome! Everyone in this room sees every keystroke.
# Run (Ctrl/Cmd+Enter) runs this file with Python 3.14 in your browser; everyone sees the output.


def main():
    print("Hello, world!")


if __name__ == "__main__":
    main()
`,
  },
  javascript: {
    label: 'JavaScript',
    key: CODE_KEYS.javascript,
    file: 'main.js',
    mime: 'text/javascript',
    indent: 2,
    support: () => javascript(),
    stdinHint: 'Optional: what readline() and fs.readFileSync(0) read',
    template: `// Welcome! Everyone in this room sees every keystroke.
// Run (Ctrl/Cmd+Enter) runs this file in your browser, much as Node would; everyone sees the output.
// readline() reads a line from the Input box.

function main() {
  console.log("Hello, world!");
}

main();
`,
  },
  rust: {
    label: 'Rust',
    key: CODE_KEYS.rust,
    file: 'main.rs',
    mime: 'text/x-rust',
    indent: 4,
    support: () => rust(),
    stdinHint: 'Optional: what std::io::stdin() reads',
    template: `// Welcome! Everyone in this room sees every keystroke.
// Run (Ctrl/Cmd+Enter) compiles and runs this file in your browser (rustc 1.83, edition 2021);
// everyone sees the output. A file with #[test]s and no main() runs its tests.

fn main() {
    println!("Hello, world!");
}
`,
  },
  cpp: {
    label: 'C++',
    key: CODE_KEYS.cpp,
    file: 'main.cpp',
    mime: 'text/x-c++src',
    indent: 4,
    support: () => cpp(),
    stdinHint: 'Optional: what std::cin and scanf read',
    template: `// Welcome! Everyone in this room sees every keystroke.
// Run (Ctrl/Cmd+Enter) compiles and runs this file in your browser (C++20, clang 22); everyone sees
// the output. Every standard header is available, <bits/stdc++.h> too. This is 32-bit WebAssembly,
// so long is 32 bits: use long long for 64-bit numbers.

#include <iostream>

int main() {
    std::cout << "Hello, world!\\n";
}
`,
  },
};

export { DEFAULT_LANG, isLang };

/** The room's language. The map comes from other people's browsers, so anything odd means Python. */
export const langOf = (pad) => (isLang(pad.get('lang')) ? pad.get('lang') : DEFAULT_LANG);

const seeds = new Map();

/**
 * Put a language's starter code into its buffer. The text goes in as an update from a made-up client
 * whose id is a hash of the text, so every browser builds the very same update: two people seeding
 * one buffer at the same moment get one copy, not two. (A changed template gets a new id, so two
 * versions never claim the same Yjs ids.)
 */
export function seed(doc, lang) {
  const L = LANGS[lang];
  let update = seeds.get(lang);
  if (!update) {
    const d = new Y.Doc();
    d.clientID = fnv1a(`${lang}\n${L.template}`);
    d.getText(L.key).insert(0, L.template);
    update = Y.encodeStateAsUpdate(d);
    d.destroy();
    seeds.set(lang, update);
  }
  Y.applyUpdate(doc, update, 'seed');
}
