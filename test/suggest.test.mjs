// Autocomplete (web/src/suggest.js): what it offers where, in real code with ‸ for the cursor.
// Run: npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pythonLanguage } from '@codemirror/lang-python';
import { javascriptLanguage } from '@codemirror/lang-javascript';
import { rustLanguage } from '@codemirror/lang-rust';
import { cppLanguage } from '@codemirror/lang-cpp';
import { fits, suggest } from '../web/src/suggest.js';
import { NAMES } from '../web/src/suggest-names.js';

const LANGUAGES = { python: pythonLanguage, javascript: javascriptLanguage, rust: rustLanguage, cpp: cppLanguage };

/** What's offered at the ‸: the names that start with what's typed, the likeliest first, or null. */
function at(lang, marked, { asked = false } = {}) {
  const pos = marked.indexOf('‸');
  assert.ok(pos >= 0, 'no ‸ in the code');
  const code = marked.replace('‸', '');
  const found = suggest(lang, LANGUAGES[lang].parser, code, pos, asked);
  if (!found) return null;
  const typed = code.slice(found.from, pos).toLowerCase();
  return found.options
    .filter((o) => o.label.toLowerCase().startsWith(typed))
    .sort((a, b) => (b.boost ?? 0) - (a.boost ?? 0) || a.label.localeCompare(b.label));
}
const labels = (lang, marked, opts) => at(lang, marked, opts)?.map((o) => o.label) ?? null;
const detail = (lang, marked, label) => at(lang, marked).find((o) => o.label === label)?.detail;

/** Each piece of code, and some of what must be offered there (and with !, what must not). */
function offers(lang, cases) {
  for (const [marked, ...wanted] of cases) {
    const got = labels(lang, marked);
    assert.ok(got, `nothing offered in:\n${marked}`);
    for (const name of wanted) {
      if (name.startsWith('!')) assert.ok(!got.includes(name.slice(1)), `${name.slice(1)} offered in:\n${marked}\n→ ${got.slice(0, 12)}`);
      else assert.ok(got.includes(name), `${name} missing in:\n${marked}\n→ ${got.slice(0, 12)}`);
    }
  }
}

test('Python: the members of what is before the dot', () => {
  offers('python', [
    ['seen = {}\nseen.‸', 'get', 'items', 'setdefault', '!append'],
    ['seen = set()\nseen.‸', 'add', 'discard', '!append', '!get'],
    ['def f():\n    xs = []\n    xs.‸\n    return xs\n', 'append', 'sort', '!add'],
    ['def f(s: str, nums: List[int]):\n    s.‸', 'split', 'strip', 'isalnum', '!append'],
    ['def f(s: str, nums: List[int]):\n    nums.‸\n    return 1', 'append', '!split'],
    ['def f(words: list[str]):\n    for w in words:\n        w.‸', 'split', '!append'],
    ['def f(words: list[str]):\n    for i, w in enumerate(words):\n        w.‸', 'split', '!append'],
    ['d: dict[str, list[int]] = {}\nfor k, v in d.items():\n    v.‸', 'append', '!split'],
    ['d: dict[str, list[int]] = {}\nd["a"].‸', 'append', '!items'],
    ['from collections import defaultdict\ng = defaultdict(list)\ng[1].‸', 'append', '!items'],
    ['from collections import deque\nq = deque([1])\nwhile q:\n    q.‸', 'popleft', 'append'],
    ['import collections\nq = collections.deque()\nq.‸', 'popleft'],
    ['from collections import Counter as C\nC("abc").‸', 'most_common', 'items'],
    ['from collections import Counter\nfor ch, n in Counter("abc").most_common(2):\n    ch.‸', 'upper'],
    ['name = input().strip()\nname.split().‸', 'append', '!split'],
    ['"a b".‸', 'split'],
    ['", ".join(sorted(x)).‸', 'upper', '!append'],
    ['xs = [[0] * 3 for _ in range(3)]\nxs[0].‸', 'append'],
    ['xs = sorted("cab")\nxs[0].‸', 'upper'],
    ['lo, words = 0, []\nwords.‸', 'append'],
    ['a = b = []\na.‸', 'append'],
    ['x = None\nx = {}\nx.‸', 'items'],
    ['if (n := {}):\n    n.‸', 'items'],
    ['def f(node: Optional["Node"]):\n    node.‸\n\nclass Node:\n    def __init__(self, val):\n        self.val = val\n        self.next = None\n', 'val', 'next', '!__init__'],
    ['f = lambda s="": s.‸', 'split'],
    ['s = "x"\nt = f"{s.‸}"', 'upper'],
    ['ok = 3 if x else 4\nwords = s or []\nwords.‸', 'append'],
  ]);
});

test('Python: a class’s own members, with what they hold', () => {
  const lru = (line) => `class LRUCache(Base):
    MAX = 10

    def __init__(self, cap: int):
        self.cap = cap
        self.map: dict[int, Node] = {}
        self.order = []

    def get(self, key: int) -> int:
        ${line}

    @property
    def size(self) -> int:
        return len(self.map)


class Base:
    def describe(self): pass

class Node:
    def __init__(self, k): self.k = k

c = LRUCache(2)
`;
  offers('python', [
    [lru('self.‸'), 'cap', 'map', 'order', 'get', 'size', 'MAX', 'describe', '!__init__'],
    [lru('self.map.‸'), 'items', 'pop', '!append'],
    [lru('self.map[key].‸'), 'k'],
    [lru('self.order.‸'), 'append'],
    [lru('pass') + 'c.‸', 'get', 'cap', 'size'],
    [lru('pass') + 'LRUCache(1).‸', 'get'],
  ]);
  assert.equal(detail('python', lru('self.‸'), 'get'), '(key: int)');
  assert.equal(detail('python', lru('self.‸'), 'map'), 'dict[int, Node]');
  assert.equal(detail('python', lru('pass') + 'LRU‸', 'LRUCache'), '(cap: int)');
});

test('Python: modules and imports', () => {
  offers('python', [
    ['import heapq\nheapq.‸', 'heappush', 'heapify'],
    ['import heapq as hq\nhq.heappu‸', 'heappush'],
    ['import math, sys\nmath.‸', 'inf', 'gcd', '!argv'],
    ['from collections import ‸', 'deque', 'defaultdict'],
    ['from collections import deque, Cou‸', 'Counter'],
    ['import ‸', 'heapq', 'math'],
    ['from coll‸', 'collections'],
    ['from heapq import heappush\nheap‸', 'heappush', '!heapify'],
    ['import functools\n@functools.‸\ndef f(): pass', 'lru_cache', 'cache'],
  ]);
});

test('Python: names in scope', () => {
  const code = `import math
LIMIT = 10

def helper(xs, k=3):
    total = 0
    for item in xs:
        tot‸
    return total

def other():
    totally_different = 1

class Stack:
    pass
`;
  assert.deepEqual(labels('python', code), ['total']);
  offers('python', [
    [code.replace('tot‸', 'LIM‸'), 'LIMIT'],
    [code.replace('tot‸', 'hel‸'), 'helper', 'help'].slice(0, 2),
    [code.replace('tot‸', 'Sta‸'), 'Stack'],
    [code.replace('tot‸', 'it‸'), 'item'],
    [code.replace('tot‸', 'ma‸'), 'math', 'map', 'max'],
    [code.replace('tot‸', 'ret‸'), 'return'],
    ['def f():\n    dfs(1)\n    df‸', 'dfs'], // used, not written yet
    ['ys = [yy for yy in z]\ny‸', 'ys', '!yy'],
  ]);
  assert.equal(detail('python', code.replace('tot‸', 'hel‸'), 'helper'), '(xs, k=3)');
  assert.equal(detail('python', code, 'total'), 'int');
});

test('JavaScript: members and names', () => {
  const lru = (line) => `class LRU extends Base {
  #max = 3;
  static made = 0;
  constructor(cap) { super(); this.cap = cap; this.map = new Map(); }
  get size() { return this.map.size; }
  has(key) { ${line} }
  static of(...xs) { return new LRU(xs.length); }
}
class Base { describe() { return "x"; } }
const c = new LRU(2);
`;
  offers('javascript', [
    ['const seen = new Map();\nseen.‸\nfoo();', 'get', 'set', 'has', '!push'],
    ['const xs = [];\nxs.‸', 'push', 'map', 'length', '!add'],
    ['const xs = [1, 2].map((x) => x);\nxs.‸', 'push'],
    ['const s = "a,b";\ns.split(",").‸', 'map', '!trim'],
    ['const words = ["a"];\nfor (const w of words) { w.‸ }', 'trim', '!push'],
    ['const words = "a b".split(" ");\nwords.map((w) => w.‸)', 'trim', '!push'],
    ['const words = ["a"];\nwords.forEach(w => { w.‸ })', 'trim'],
    ['const m = new Map();\nfor (const [k, v] of Object.entries({})) { k.‸ }', 'trim'],
    ['`${[1].‸}`', 'join'],
    ['Math.‸', 'max', 'floor', 'PI'],
    ['Object.‸', 'keys', 'entries', '!max'],
    ['JSON.‸', 'parse', 'stringify'],
    ['console.‸', 'log', 'error'],
    ['const node = { val: 1, next: null, go(x) {} };\nnode.‸', 'val', 'next', 'go'],
    ['const a = x ?? [];\na?.‸', 'push'],
    [lru('return this.‸;'), 'cap', 'map', 'size', 'has', 'describe', '!made', '!constructor'],
    [lru('return this.#‸;'), '#max'],
    [lru('return this.map.‸'), 'get', 'has'],
    [lru('') + 'c.‸', 'has', 'cap', 'size', '!made'],
    [lru('') + 'LRU.‸', 'of', 'made', '!cap'],
    [lru('') + 'LRU.of(1).‸', 'has'],
    ['function Node(val) { this.val = val; this.next = null; }\nconst n = new Node(1);\nn.‸', 'val', 'next'],
    ['function build() { const out = {}; return new Set(); }\nbuild().‸', 'add'],
    ['const counts = {};\nfunction f() { const total = 1; if (true) { let tota = 2; } tot‸ }', 'total', '!tota'],
    ['const add = (a, b) => a + b;\nad‸', 'add'],
    ['import("x");\nretur‸', 'return'],
    ['let seen2 = 1;\nconst f = () => { see‸ }', 'seen2'],
  ]);
  assert.equal(detail('javascript', 'const add = (a, b) => a + b;\nad‸', 'add'), '(a, b)');
  assert.equal(detail('javascript', 'const xs = ["a"];\nx‸', 'xs'), 'Array<string>');
  assert.equal(detail('javascript', lru('') + 'LR‸', 'LRU'), '(cap)');
});

test('Rust: members, paths and names', () => {
  const lru = (line) => `use std::collections::HashMap;

struct Lru { cap: usize, map: HashMap<String, Vec<i32>>, head: Option<Box<Node>> }
struct Node { val: i32, next: Option<Box<Node>> }
enum Op { Add(i32), Stop }

impl Lru {
    const SIZE: usize = 3;
    fn new(cap: usize) -> Self { Self { cap, map: HashMap::new(), head: None } }
    fn get(&self, key: &str) -> Option<&Vec<i32>> { ${line} }
}

fn main() {
    let mut lru = Lru::new(2);
    MAIN
}
`;
  const main = (line) => lru('None').replace('MAIN', line);
  offers('rust', [
    ['fn main() {\n    let mut v = Vec::new();\n    v.‸\n}', 'push', 'iter', 'len', '!insert_str'],
    ['fn main() {\n    let v = vec![1, 2];\n    v.‸\n    let z = 1;\n}', 'push', 'iter'],
    ['fn main() {\n    let v = vec![vec![0; 3]; 3];\n    v[0].‸\n}', 'push'],
    ['fn main() {\n    let v = vec!["a"];\n    println!("{}", v[0].‸);\n}', 'trim', '!push'],
    ['fn f(s: &str) { s.‸ }', 'chars', 'trim', '!push_str'],
    ['fn f(s: &mut String) { s.‸ }', 'push_str', 'chars'],
    ['fn f(xs: &[i32]) { xs.‸ }', 'iter', 'len', '!push'],
    ['fn f(xs: &[String]) { for x in xs.iter() { x.‸ } }', 'push_str'],
    ['fn f(s: &str) { for (i, c) in s.chars().enumerate() { c.‸ } }', 'is_alphabetic', '!trim'],
    ['fn f(s: &str) { let v: Vec<_> = s.split(" ").collect();\n v[0].‸ }', 'trim'],
    ['fn f(s: &str) { let n = s.trim().parse::<i32>().unwrap();\n n.‸ }', 'pow', 'abs'],
    ['fn f(s: &str) { s.chars().filter(|c| c.‸) }', 'is_alphabetic'],
    ['fn f(v: Vec<String>) { if let Some(x) = v.iter().max() { x.‸ } }', 'push_str'],
    ['fn f(o: Option<String>) { match o { Some(s) => s.‸, None => {} } }', 'push_str'],
    ['use std::collections::HashMap;\nfn f() { let mut m: HashMap<char, usize> = HashMap::new();\n m.entry(\'a\').‸ }', 'or_insert', 'or_default'],
    ['use std::collections::{HashMap, ‸};', 'HashSet', 'BinaryHeap'],
    ['use std::‸;', 'collections', 'io'],
    ['use std::collections::‸;', 'HashMap'],
    ['fn f() { String::‸ }', 'new', 'from'],
    ['fn f() { let x = i64::‸; }', 'MAX'],
    ['fn f(c: std::cmp::Ordering) { std::cmp::Ordering::‸ }', 'Less'],
    ['fn f(x: &Rc<RefCell<Node>>) { x.borrow().‸ }\nstruct Node { val: i32 }', 'val'],
    ['fn f(p: (String, i32)) { p.0.‸ }', 'push_str'],
    [lru('self.‸'), 'cap', 'map', 'head', 'get', '!new'],
    [lru('self.map.‸'), 'get', 'contains_key'],
    [lru('self.map.get(key)?.‸'), 'iter', 'len'],
    [lru('Self::‸'), 'new'],
    [main('lru.‸'), 'cap', 'get', '!new'],
    [main('Lru::‸'), 'new'],
    [main('let op = Op::‸;'), 'Add', 'Stop'],
    [main('if let Some(node) = &lru.head { node.‸ }'), 'val', 'next'],
    [main('lr‸'), 'lru'],
    [main('printl‸'), 'println!'],
    [main('let x = So‸'), 'Some'],
  ]);
  assert.equal(detail('rust', main('lr‸'), 'lru'), 'Lru');
  assert.equal(detail('rust', lru('self.‸'), 'get'), '(key: &str)');
  assert.equal(detail('rust', 'fn f() { let v = vec![(1, "a")];\n v‸ }', 'v'), 'Vec<(i32, str)>');
});

test('C++: members, paths and names', () => {
  const lru = (line) => `#include <bits/stdc++.h>
using namespace std;

struct Node {
    int val;
    Node* next = nullptr;
    vector<Node*> kids;
    Node(int v) : val(v) {}
    int sum() const { return val; }
};

enum class Color { Red, Green };

class LRU {
public:
    LRU(int cap) : cap_(cap) {}
    int get(int key) { ${line} }
    static LRU make() { return LRU(3); }
private:
    int cap_;
    unordered_map<int, list<pair<int, string>>::iterator> where_;
    list<pair<int, string>> items_;
};
`;
  const main = (line) => `${lru('return 0;')}\nint solve(vector<int>& nums, const string& s) {\n    Node* head = new Node(1);\n    LRU lru(2);\n    ${line}\n    return 0;\n}\n`;
  offers('cpp', [
    ['int main() {\n    vector<int> v;\n    v.‸\n}', 'push_back', 'size', '!substr'],
    ['int main() {\n    std::vector<int> v;\n    v.‸\n    return 0;\n}', 'push_back'],
    ['int f(string s) { s.‸ }', 'substr', 'find', '!push_front'],
    ['int f(const string& s) { for (char c : s) { } return s.‸; }', 'size'],
    ['int f(vector<string>& ws) { for (auto& w : ws) { w.‸ } }', 'substr'],
    ['int f(vector<string>& ws) { for (const auto& w : ws) w.‸; }', 'substr'],
    ['int f() { unordered_map<string, vector<int>> m;\n m["a"].‸ }', 'push_back', '!find'],
    ['int f() { unordered_map<string, vector<int>> m;\n for (auto& [k, v] : m) { v.‸ } }', 'push_back', '!find'],
    ['int f() { map<string, int> m;\n auto it = m.find("a");\n it->‸ }', 'first', 'second'],
    ['int f() { map<string, int> m;\n auto it = m.find("a");\n it->first.‸ }', 'substr'],
    ['int f() { priority_queue<int, vector<int>, greater<int>> pq;\n pq.‸ }', 'top', 'push'],
    ['int f() { vector<vector<int>> g(3, vector<int>(3));\n g[0].‸ }', 'push_back'],
    ['int f(int n) { vector<int> dp(n);\n dp.‸ }', 'size'],
    ['int f() { auto p = make_unique<string>();\n p->‸ }', 'substr', '!release'],
    ['int f() { auto p = make_unique<string>();\n p.‸ }', 'release'],
    ['using Graph = vector<vector<int>>;\nint f(Graph& g) { g.‸ }', 'push_back'],
    ['#include <‸', 'vector', 'bits/stdc++.h'],
    ['#include <unor‸>', 'unordered_map'],
    ['int f() { std::‸ }', 'sort', 'vector', 'cout'],
    ['int f() { std::so‸ }', 'sort'],
    ['int f() { return string::‸; }', 'npos'],
    ['int f() { return numeric_limits<int>::‸; }', 'max'],
    [lru('wh‸'), 'where_', 'while'],
    [lru('items_.‸'), 'push_front', 'splice'],
    [lru('items_.front().‸'), 'first', 'second'],
    [lru('this->‸'), 'cap_', 'items_', 'get'],
    [main('head->‸'), 'val', 'next', 'kids', 'sum'],
    [main('head->next->‸'), 'val'],
    [main('head->kids[0]->‸'), 'val'],
    [main('lru.‸'), 'get'],
    [main('LRU::‸'), 'make'],
    [main('auto c = Color::‸;'), 'Red', 'Green'],
    [main('nums.‸'), 'push_back'],
    [main('nu‸'), 'nums'],
    [main('so‸'), 'sort', 'solve'],
    [main('INT_‸'), 'INT_MAX'],
    [main('auto cmp = [&](const string& a, int b) { return a.‸; };'), 'size'],
    ['int f() { so‸ }', '!sort', 'some'].slice(0, 2),
  ]);
  assert.equal(detail('cpp', main('nu‸'), 'nums'), 'vector<int>');
  assert.equal(detail('cpp', main('sol‸'), 'solve'), '(vector<int>& nums, const string& s)');
  assert.equal(detail('cpp', main('head->‸'), 'sum'), '()');
});

test('with no telling what is before the dot, any member that fits', () => {
  for (const [lang, code] of [['python', 'def f(x):\n    x.‸'], ['javascript', 'function f(x) { x.‸ }'], ['rust', 'fn f() { mystery.‸ }'], ['cpp', 'int f() { mystery.‸ }']]) {
    assert.equal(at(lang, code), null, `${lang}: nothing until there's a letter`);
    assert.ok(labels(lang, code, { asked: true }).length > 50, `${lang}: unless asked`);
  }
  offers('python', [['def f(x):\n    x.app‸', 'append', 'appendleft'], ['def f(x):\n    x.val = 1\n    x.v‸', 'val', 'values']]);
  offers('javascript', [['function f(x) { x.pu‸ }', 'push']]);
  offers('rust', [['fn f() { mystery.is_e‸ }', 'is_empty']]);
  offers('cpp', [['int f() { mystery.push_b‸ }', 'push_back']]);
  assert.equal(detail('python', 'def f(x):\n    x.appendl‸', 'appendleft'), 'deque');
  assert.equal(detail('python', 'def f(x):\n    x.po‸', 'pop'), 'list, dict, set, …');
});

test('a method that only one type has tells what it was called on', () => {
  offers('python', [
    ['def f(s):\n    s.split(",").‸', 'append', 'sort', '!split'],
    ['def f(s):\n    for word in s.lower().split(): word.‸', 'strip', 'upper', '!append'],
    ['def f(d):\n    sorted(d.values()).‸', 'append', 'sort'],
  ]);
  offers('javascript', [
    ['const f = (s) => s.split("").‸', 'join', 'reverse', '!split'],
    ['const f = (s) => s.split("").sort().join("").‸', 'toUpperCase', '!push'],
    ['const f = (xs) => xs.map((x) => x).filter(Boolean).‸', 'length', 'map', 'reduce'],
  ]);
  // pop() may give anything, and copy() a list, a dict or a set.
  assert.equal(at('python', 'def f(x):\n    x.pop().‸'), null);
  assert.equal(at('python', 'def f(x):\n    x.copy().‸'), null);
});

test('the names that programs use most come first', () => {
  const first = (lang, marked, n) => labels(lang, marked).slice(0, n);
  assert.deepEqual(first('cpp', '#include <bits/stdc++.h>\nusing namespace std;\nint f() { int low = m‸ }', 3), ['map', 'max', 'min']);
  assert.deepEqual(first('python', 'p‸', 1), ['print']);
  assert.deepEqual(first('python', 'heap = []\nheap.‸', 3), ['append', 'pop', 'sort']);
  assert.deepEqual(first('python', 'perhaps = 1\np‸', 2), ['perhaps', 'print']); // after the code's own
});

test('nothing in strings, comments and numbers, inside a word, or where a name is being made up', () => {
  const quiet = {
    python: ['x = "pri‸"', '# pri‸', 'x = 12‸', 'x = 1.‸', 'x = 1.e‸', 'pri‸nt(1)', 'def ma‸', 'def ma‸():\n    pass', 'def f(ma‸):\n    pass', 'class Li‸', 'for it‸', 'for i, it‸', 'import math as ma‸', 'f = lambda pr‸', "x = '''\nnothing here pri‸\n'''", 'print("hi")‸', 'x = f"pri‸"', 'seen = {}\nseen.nothing.‸'],
    javascript: ['const ma‸', 'let ma‸ = 1', 'function pa‸() {}', 'class Ma‸ {}', '// con‸', '/* con‸ */', '"con‸"', '`con‸`', '/con‸/', '1.‸', 'const f = (con‸) => 1', 'const { con‸ } = x', 'class A { con‸() {} }'],
    rust: ['fn ma‸() {}', 'fn f() { let mu‸ = 1; }', 'fn f() { let mut pr‸; }', '// pri‸', 'fn f() { "pri‸" }', 'fn f() { 1.‸ }', 'struct So‸ {}', 'fn f(st‸: i32) {}', 'struct A { st‸: i32 }', 'fn f() { for pr‸ in 0..3 {} }'],
    cpp: ['int ma‸', 'int main() { int so‸; }', 'int main() { vector<int> so‸; }', '// so‸', 'int main() { "so‸"; }', "int main() { 'so‸'; }", 'struct No‸ {};', 'int f(int so‸) {}', 'struct A { int so‸; };', 'int main() { 1.‸; }'],
  };
  for (const [lang, codes] of Object.entries(quiet)) for (const code of codes) assert.equal(at(lang, code), null, `${lang} offered ${labels(lang, code)?.slice(0, 5)} in:\n${code}`);
});

test('ranges and spreads are not dots', () => {
  offers('rust', [['fn f(count: usize) { for i in 0..cou‸ {} }', 'count'], ['fn f(count: usize) { for i in 0..=cou‸ {} }', 'count']]);
  offers('javascript', [['const items = [];\nf(...ite‸)', 'items']]);
});

test('a half-typed line leaves the code around it readable', () => {
  offers('rust', [['fn main() {\n    let mut words: Vec<String> = Vec::new();\n    let first = &words[0];\n    first.‸\n    let z = 1;\n    match z { 1 => {}, _ => {} }\n}\nfn later() {}', 'push_str']]);
  offers('cpp', [['struct S {\n    vector<int> v;\n    int f(int key) {\n        v.‸\n    }\n};', 'push_back'], ['int f(vector<int> v) {\n    if (v.‸) {\n        return 1;\n    }\n    return 0;\n}', 'size']]);
  offers('javascript', [['const xs = [];\nif (xs.‸) {\n  f();\n}', 'length']]);
  offers('python', [['xs = []\nif xs.‸:\n    pass', 'append'], ['xs = []\nprint(xs.‸)', 'index'], ['xs = []\nwhile True:\n    xs.‸\n\ndef f(): pass', 'append']]);
});

test('the tables are written so that they can be read: name(parameters):type, with nothing left over', () => {
  const entry = /^(?:[\w$]+!?)(?:(?:::)?<[^()\s]*>)?(?:\((?:[^()]|\([^()]*\))*\)|\[…\])?(?::[\w<>[\],()]+)?(?=\s|$)\s*/;
  for (const [lang, names] of Object.entries(NAMES)) {
    const lists = [names.constants, names.functions, names.classes, names.macros ?? '', ...Object.values(names.types), ...Object.values(names.modules)];
    for (const list of lists) {
      let rest = list.trim();
      const seen = new Set();
      while (rest) {
        const [all] = entry.exec(rest) ?? assert.fail(`${lang}: can't read “${rest.slice(0, 60)}”`);
        const name = /^[\w$]+!?/.exec(all)[0];
        assert.ok(!seen.has(name), `${lang}: ${name} is there twice, in “${list.slice(0, 50)}…”`);
        seen.add(name);
        rest = rest.slice(all.length);
      }
    }
    const all = new Set(lists.flatMap((list) => [...list.matchAll(/(?<=^|\s)[\w$]+!?/g)].map(([name]) => name)).concat(names.keywords.split(/\s+/), Object.keys(names.modules)));
    for (const name of names.common.split(/\s+/)) assert.ok(all.has(name), `${lang}: ${name} is common, but in no table`);
    const known = new Set([...Object.keys(names.types).map((h) => h.match(/^\w+/)[0]), ...names.aliases.split(/\s+/).map((a) => a.split('=')[0])]);
    for (const alias of names.aliases.split(/\s+/).filter(Boolean)) assert.ok(known.has(alias.split('=')[1]), `${lang}: ${alias} leads nowhere`);
  }
});

test('a name fits what is typed if a word in it starts with it, or could', () => {
  for (const [typed, yes, no] of [
    ['ok', ['ok', 'okay', 'is_ok', 'isOk', 'OK'], ['tokens', 'book', 'look_out']],
    ['st', ['str', 'set', 'is_set', 'test_str', 'indexOfStart'], ['list', 'first', 'tests']],
    ['hp', ['heappush', 'hp'], ['graph', 'shape']],
    ['', ['anything'], []],
    ['HashMap', ['HashMap', 'std_hash_map', 'hashmap'], ['Hash', 'BTreeMap']],
    ['#it', ['#items'], ['items']],
    ['__i', ['__init__'], ['_id']],
    ['é', ['état', 'l_été'], ['café']],
  ]) {
    for (const name of yes) assert.ok(fits(name, typed), `${typed} should offer ${name}`);
    for (const name of no) assert.ok(!fits(name, typed), `${typed} should not offer ${name}`);
  }
});
