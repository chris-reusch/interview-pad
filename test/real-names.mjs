// Programs that check autocomplete's tables (web/src/suggest-names.js) against the languages themselves:
// each one tells which of the names its language doesn't have. test/e2e-suggest.mjs runs them in the page,
// on the very Python, JavaScript, Rust and C++ that people's code runs on.
//
// Each program also uses one name that nobody has. If that's all a run complains about, the check works
// and the names are real.

import { tablesOf } from '../web/src/suggest-code.js';

const names = (members) => members.map((m) => m.name);
const withMembers = (lang) => [...tablesOf(lang).types.values()].filter((t) => t.members.length);

// One value, or for Rust and C++ one type, of each type in the tables.
const PYTHON = {
  list: '[]', dict: '{}', defaultdict: 'collections.defaultdict(list)', OrderedDict: 'collections.OrderedDict()', Counter: 'collections.Counter()',
  set: 'set()', frozenset: 'frozenset()', deque: 'collections.deque()', tuple: '()', str: '""', bytes: 'b""', int: '1', float: '1.0',
  TextIO: 'io.StringIO()', Match: 're.match("a", "a")', Pattern: 're.compile("a")', Exception: 'Exception()', range: 'range(3)',
};
const JAVASCRIPT = {
  Array: '[]', string: '""', number: '1', Map: 'new Map()', Set: 'new Set()', WeakMap: 'new WeakMap()', WeakSet: 'new WeakSet()', Iterator: '[].values()',
  Promise: 'Promise.resolve()', RegExp: '/a/', Date: 'new Date()', Error: 'new Error("x", { cause: 1 })', Function: 'function () {}',
};
const RUST = {
  slice: '[i32]', Vec: 'Vec<i32>', str: 'str', String: 'String', HashMap: 'HashMap<i32, i32>', BTreeMap: 'BTreeMap<i32, i32>', HashSet: 'HashSet<i32>',
  BTreeSet: 'BTreeSet<i32>', VecDeque: 'VecDeque<i32>', BinaryHeap: 'BinaryHeap<i32>', Option: 'Option<i32>', Result: 'Result<i32, i32>',
  Iter: "std::slice::Iter<'static, i32>", Peekable: "std::iter::Peekable<std::slice::Iter<'static, i32>>",
  Entry: "std::collections::hash_map::Entry<'static, i32, i32>", char: 'char', i32: 'i32', u32: 'u32', f64: 'f64', RefCell: 'std::cell::RefCell<i32>',
  Cell: 'std::cell::Cell<i32>', Stdin: 'std::io::Stdin', Ordering: 'std::cmp::Ordering', Rc: 'std::rc::Rc<i32>', Box: 'Box<i32>',
};
// Members that only some of a type have.
const RUST_ONLY = {
  'slice.concat': '[Vec<i32>]', 'slice.join': '[String]', 'slice.into_iter': "&'static [i32]",
  'Option.as_deref': 'Option<String>', 'Option.cloned': "Option<&'static i32>", 'Option.copied': "Option<&'static i32>", 'Option.flatten': 'Option<Option<i32>>',
  'Iter.flatten': 'std::vec::IntoIter<Vec<i32>>', 'Iter.unzip': 'std::vec::IntoIter<(i32, i32)>',
};
const CPP = {
  vector: 'vector<int>', deque: 'deque<int>', list: 'list<int>', array: 'array<int, 3>', string: 'string', string_view: 'string_view', set: 'set<int>',
  multiset: 'multiset<int>', unordered_set: 'unordered_set<int>', unordered_multiset: 'unordered_multiset<int>', map: 'map<int, int>',
  multimap: 'multimap<int, int>', unordered_map: 'unordered_map<int, int>', queue: 'queue<int>', stack: 'stack<int>', priority_queue: 'priority_queue<int>',
  pair: 'pair<int, int>', optional: 'optional<int>', unique_ptr: 'unique_ptr<int>', shared_ptr: 'shared_ptr<int>', weak_ptr: 'weak_ptr<int>',
  bitset: 'bitset<8>', stringstream: 'stringstream', istream: 'istream', ostream: 'ostream', numeric_limits: 'numeric_limits<int>',
};

const MADE_UP = 'nonesuch';

const sample = (samples, name) => {
  if (!Object.hasOwn(samples, name)) throw new Error(`no sample of ${name} in test/real-names.mjs`);
  return samples[name];
};

function python() {
  const t = tablesOf('python');
  const checks = withMembers('python').map((type) => [type.name, sample(PYTHON, type.name), names(type.members)]);
  return [`import builtins, collections, importlib, io, keyword, re
def check(where, owner, names):
    for name in names.split():
        if not hasattr(owner, name): print('missing:', where, name)
${checks.map(([name, value, members]) => `check('${name}', ${value}, '${members.join(' ')}')`).join('\n')}
${[...t.modules].map(([name, members]) => `check('${name}', importlib.import_module('${name}'), '${names(members).join(' ')}')`).join('\n')}
check('builtins', builtins, '${names([...t.functions, ...t.classes, ...t.constants]).join(' ')} ${MADE_UP}')
for word in '${t.keywords.join(' ')}'.split():
    if not (keyword.iskeyword(word) or keyword.issoftkeyword(word)): print('missing: keyword', word)
for word in keyword.kwlist:
    if word not in '${[...t.keywords, ...names(t.constants)].join(' ')}'.split(): print('missing: from the table', word)`];
}

function javascript() {
  const t = tablesOf('javascript');
  const checks = withMembers('javascript').map((type) => `check('${type.name}', ${sample(JAVASCRIPT, type.name)}, '${names(type.members).join(' ')}');`);
  const globals = [...names([...t.functions, ...t.classes, ...t.constants]), MADE_UP];
  return [`const check = (where, owner, names) => names.split(' ').forEach((name) => name in Object(owner) || console.log('missing:', where, name));
${checks.join('\n')}
${[...t.modules].map(([name, members]) => `check('${name}', ${name}, '${names(members).join(' ')}');`).join('\n')}
${globals.map((name) => `if (typeof ${name} === 'undefined') console.log('missing:', '${name}');`).join('\n')}`];
}

const RUST_RUNS = 150; // names to a program: the page cuts a run's output at 100,000 characters

/** Rust has no hasattr. Each name is used in a function of its own, and the compiler tells which don't exist. */
function rust() {
  const t = tablesOf('rust');
  const lines = [];
  const use = (path) => lines.push(`fn check${lines.length}() { let _ = ${path}; }`);
  const bring = (path) => lines.push(`use std::${path} as name${lines.length};`);
  for (const type of withMembers('rust')) for (const name of names(type.members)) use(`<${RUST_ONLY[`${type.name}.${name}`] ?? sample(RUST, type.name)}>::${name}`);
  for (const [owner, members] of t.modules)
    for (const name of names(members)) {
      if (owner === 'std') bring(name);
      else if (owner === 'Ordering') use(`std::cmp::Ordering::${name}`);
      else if (/^[A-Z]|^([iuf]\d+|[iu]size|char)$/.test(owner)) use(`<${RUST[owner] ?? owner}>::${name}`);
      else bring(`${owner}::${name}`);
    }
  // Debug comes with derive, and the Fn traits can't be named without their arguments.
  for (const name of names(t.classes)) if (!/^[a-z]|^Debug$|^Fn(Mut|Once)?$/.test(name)) bring(`prelude::v1::${name}`);
  const programs = [];
  for (let i = 0; i < lines.length; i += RUST_RUNS)
    programs.push(`#![allow(unused, non_camel_case_types, non_upper_case_globals)]
use std::collections::*;
${lines.slice(i, i + RUST_RUNS).join('\n')}
fn made_up() { let _ = <Vec<i32>>::${MADE_UP}; }
fn main() {}`);
  return programs;
}

/** C++: a using-declaration compiles only if the name exists. */
function cpp() {
  const t = tablesOf('cpp');
  const structs = [...withMembers('cpp'), ...[...t.modules].filter(([name]) => name !== 'std').map(([name, members]) => ({ name, members }))];
  const has = ({ name, members }, i) => `struct Check${i} : std::${sample(CPP, name)} { ${names(members).map((m) => `using std::${CPP[name]}::${m};`).join(' ')} };`;
  const macros = [...names(t.constants), 'assert'];
  return [`#include <bits/stdc++.h>
${t.headers.map((h) => `#if !__has_include(<${h}>)\n#error missing header ${h}\n#endif`).join('\n')}
${macros.map((name) => `#ifndef ${name}\n#error missing ${name}\n#endif`).join('\n')}
namespace checked {
${names(t.modules.get('std')).map((name) => (/^(ranges|views)$/.test(name) ? `namespace ${name} = std::${name};` : `using std::${name};`)).join('\n')}
${names([...t.classes, ...t.functions]).filter((name) => name !== 'assert').map((name) => `using ::${name};`).join('\n')}
using std::${MADE_UP};
}
${structs.map(has).join('\n')}
int main() {}`];
}

export const checks = { python, javascript, rust, cpp };

/** The names a program's output says don't exist, as it says it; without the made-up one, if that was noticed. */
export function missing(output) {
  const said = (output.match(/^missing: .*|.*\berror(\[E\d+\])?: .*/gm) ?? [])
    // Rust: a generic name is there, or it couldn't want to know more about its types.
    .filter((line) => !/^error\[E028\d\]: type annotations needed|^error: aborting due to/.test(line));
  return said.some((line) => line.includes(MADE_UP)) ? said.filter((line) => !line.includes(MADE_UP)) : [...said, `the check itself doesn't work: ${MADE_UP} wasn't noticed`];
}
