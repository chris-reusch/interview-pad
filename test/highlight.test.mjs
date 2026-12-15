// The name rules of web/src/highlight.js: «name:kind» marks every name that gets a colour beyond what
// the grammar gives it, and nothing else may get one.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pythonLanguage } from '@codemirror/lang-python';
import { javascriptLanguage } from '@codemirror/lang-javascript';
import { rustLanguage } from '@codemirror/lang-rust';
import { cppLanguage } from '@codemirror/lang-cpp';
import { nameKinds } from '../web/src/highlight.js';

const LANGUAGES = { python: pythonLanguage, javascript: javascriptLanguage, rust: rustLanguage, cpp: cppLanguage };
const strip = (marked) => marked.replace(/«(.*?):[a-zA-Z]+»/g, '$1');

/** The code with each name's kind written in. */
function mark(lang, code, from, to) {
  let out = '';
  let at = 0;
  for (const n of nameKinds(lang, LANGUAGES[lang].parser.parse(code), (a, b) => code.slice(a, b), from, to)) {
    if (n.from < at) continue; // inside one already marked: the name in an f-string's {…:>{width}}
    out += `${code.slice(at, n.from)}«${code.slice(n.from, n.to)}:${n.kind}»`;
    at = n.to;
  }
  return out + code.slice(at);
}

const check = (lang, marked) => assert.equal(mark(lang, strip(marked)), marked);

test('Python: types, self, built-ins, modules, constants', () => {
  check('python', `
import «os:module».«path:module» as «p:module», «heapq:module»
from «collections:module» import «Counter:type», deque
from «typing:module» import «List:type», «Optional:type»

«INF:constant» = «float:type»("inf")

@«lru_cache:meta»(«maxsize:plain»=None)
def two_sum(nums: «List:type»[«int:type»], target: «int:type») -> «Optional:type»[«tuple:type»[«int:type», «int:type»]]:
    seen = {}
    for i, n in «enumerate:builtin»(nums):
        «heapq:module».heappush(seen, «min:builtin»(n, «INF:constant»))
    BFS(nums)
    «key:def» = lambda x: x[0]
    return «sorted:builtin»(nums, «key:plain»=key), «p:module».join("a"), «Counter:type»(nums), N

class «Cache:typeDef»(«Base:type», «metaclass:plain»=«Meta:type»):
    @«property:meta»
    def size(«self:keyword», other: "Cache") -> «np:module».«ndarray:type»:
        return «len:builtin»(«self:keyword».items) + «self:keyword».«MAX_N:constant»

if «__name__:builtin» == "__main__":
    «print:builtin»(f"total=«{:escape»total«:>5:escape»«}:escape» «{:escape»x«!r:escape»«}:escape»")
`);
});

test('Python: a built-in name the code uses for itself is not a built-in', () => {
  check('python', `
class «ListNode:typeDef»:
    def __init__(«self:keyword», val=0, next=None):
        «self:keyword».val = val
        «self:keyword».next = next

class «Item:typeDef»(«NamedTuple:type»):
    id: «int:type»
    next: «Optional:type»["Item"] = None

def solve(nums, input):
    max = 0
    for i, (a, sum) in «enumerate:builtin»(nums):
        max = «min:builtin»(max, sum)
    with «open:builtin»("f") as file:
        «next:builtin»(file)
    return [id for id in nums if «isinstance:builtin»(id, «str:type»)], input

def other(nums):
    return «max:builtin»(«sum:builtin»(nums), «id:builtin»(nums))
`);
});

test('JavaScript: methods, arrow functions, classes, constants, globals', () => {
  check('javascript', `
const fs = «require:builtin»('fs');
const «MAX_N:constant» = 5, «add:def» = (a, b) => a + b, «A:typeDef» = class {};
const o = { «run:def»() {}, «go:def»: () => 1, key: 2, «MAX:constant»: 3, get «size:def»() { return 1; } };

class «Queue:typeDef» extends «Base:type» {
  #items = new «Map:type»();
  «peek:def» = () => this.#items;
  «constructor:def»() { super(); this.«#grow:call»(); this.n = «Number:type».«MAX_VALUE:constant»; }
  «#grow:def»() { return «undefined:constant»; }
}

function main(n) {
  «console:builtin».log(\`\${n}\`, «Math:builtin».max(n, «MAX_N:constant»), «parseInt:builtin»('3', 10), BFS(n), N);
}
`);
});

test('Rust: HashMap::new(), None, constants, calls in macros, modules', () => {
  check('rust', `
use std::«io:module»;
use std::collections::{«HashMap:type», «VecDeque:type»};
#[derive(Debug, Clone)]
enum «Shape:typeDef» { «Circle:type»(f64), «Unit:type» }
const «MAX_N:constant»: usize = 3;

impl<'a> Graph<'a> {
    fn new<const «N:constant»: usize>(name: &'a str) -> Self {
        let v = name.«parse:call»::<i32>().unwrap();
        let w = it.«collect:call»::<Vec<_>>();
        let «add:def» = |a, b| a + b;
        match v { «None:type» => «i32:type»::«MAX:constant», Some(x) if «!:plain»x.ok() => «Shape:type»::«Unit:type» }
        println!("{}", «two_sum:call»(&w, «Vec:type»::<«i32:type»>::«new:call»().«len:call»()));
        std::mem::«swap:call»(&mut v, &mut w);
        Self { name, edges: «HashMap:type»::«new:call»(), area: «P:type»(1, 2) }
    }
}
`);
});

test('C++: methods, variables that look like functions, lambdas, macros, std', () => {
  check('cpp', `
#include <bits/stdc++.h>
#define «MAXN:constant» 100
#define «ALL:def»(v) (v).begin(), (v).end()
using namespace «std:module»;
enum class «Color:typeDef» { «Red:constant», «Green:constant» };
struct Node;

struct «Node:typeDef» {
    int val;
    Node* next;
    Node(int x) : val(x), next(nullptr) {}
    int «get:def»() const { return val; }
};

int «Node:type»::«size:def»() { return 0; }
int solve(Node);
vector<int> «g:plain»(«MAXN:constant»);

int main() {
    int n = 5;
    vector<int> «seen:plain»(«n:plain»), dp(n + 1, 0);
    LRUCache «cache:plain»(«MAXN:constant»);
    auto «dfs:def» = [&](auto&& self, int u) -> void { self(self, u + 1); };
    auto p = «make_unique:call»<Node>(«static_cast:keyword»<int>(n));
    dp = «vector:type»<int>(n, 0);
    vector<vector<int>> dp2(n, «vector:type»<int>(n));
    «vector:type»<vector<vector<int>>> dp3(n);
    if (n < «MAXN:constant») void helper(int);
    sort(ALL(dp));
    if (s.find("x") == «string:type»::npos && «Color:type»::«Red:constant» != c) std::«cout:builtin» << «INT_MAX:constant» << «endl:builtin»;
}
`);
});

test('only the lines asked for, and no other language', () => {
  const code = 'print(1)\nprint(2)\nprint(3)\n';
  assert.equal(mark('python', code, 9, 17), 'print(1)\n«print:builtin»(2)\nprint(3)\n');
  const tree = pythonLanguage.parser.parse(code);
  for (const lang of ['ruby', '', undefined, 'constructor', '__proto__']) {
    assert.deepEqual(nameKinds(lang, tree, (a, b) => code.slice(a, b)), []);
  }
});

test('half-written code is fine', () => {
  const samples = {
    python: 'import a.b as c,\n@x.y(z=1)\nclass A(B, metaclass=C):\n  def f(self, next=None, *a) -> list[int]:\n    for i, (a, b) in zip(x): s = f"{x!r:>{w}}"\n    g = lambda max: max(1)\n',
    javascript: 'class A extends B { #p = 1; m() { this.#p(); } }\nconst f = (a) => `${a}`, o = { k() {}, g: function () {} };\n',
    rust: 'use a::{b, C};\nimpl<T> X for Y { fn f(&self) { println!("{}", a::<T>::b(!c)); let g = |x| x; } }\n',
    cpp: '#define A(x) x\nint A::b() { vector<int> v(n); auto f = [](int x) { return x; }; std::cout << a<int>(3)->b; }\n',
  };
  for (const [lang, code] of Object.entries(samples)) {
    for (let cut = 0; cut <= code.length; cut++) {
      for (const text of [code.slice(0, cut), code.slice(cut), code.slice(0, cut) + '(' + code.slice(cut)]) {
        const found = nameKinds(lang, LANGUAGES[lang].parser.parse(text), (a, b) => text.slice(a, b));
        for (const n of found) assert.ok(n.from < n.to && n.to <= text.length && typeof n.kind === 'string');
      }
    }
  }
});
