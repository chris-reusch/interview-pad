// Syntax colours, in two layers.
//
// 1. The grammars tag most of the code (keywords, strings, numbers, types, calls), and `tagColours`
//    gives those tags their colours.
// 2. Names are where the grammars stop short. They don't say that Python's `print` is built in and
//    `int` is a type, that `LRUCache` is a class, that `add = (a, b) => a + b` defines a function, or
//    that `None` in Rust belongs with `Some`. `nameColours` works that out from the name and its place
//    in the syntax tree, for the lines on screen, and draws over layer 1.
//
// This reads the text only; nothing is compiled or looked up. So where only a compiler could be sure,
// it goes by convention: LRUCache is a type, MAX_N is a constant.

import { Prec } from '@codemirror/state';
import { Decoration, EditorView, ViewPlugin } from '@codemirror/view';
import { HighlightStyle, language, syntaxHighlighting, syntaxTree } from '@codemirror/language';
import { tags as t } from '@lezer/highlight';

// ---------- the colours

const colour = (name) => ({ color: `var(--syn-${name})` }); // style.css has them, light and dark
const bold = { fontWeight: '600' };

const KINDS = {
  keyword: colour('keyword'),
  string: colour('string'),
  escape: colour('escape'), // \n, and the ${…} and {…:>5} parts of strings
  constant: colour('constant'), // numbers, true, None, MAX_N
  comment: { ...colour('comment'), fontStyle: 'italic' },
  def: { ...colour('def'), ...bold }, // where a function or method is defined
  call: colour('call'),
  builtin: colour('builtin'), // print, console, std::cout, println!
  type: colour('type'),
  typeDef: { ...colour('type'), ...bold }, // where a class, struct or enum is defined
  field: colour('field'), // self.items, node->next
  module: colour('module'), // std::, heapq.
  meta: colour('meta'), // #include, @lru_cache, #[derive], 'a
  plain: { color: 'var(--text)', fontWeight: 'normal' }, // a name the grammar took for something else
};

const tagColours = HighlightStyle.define([
  { tag: [t.keyword, t.function(t.punctuation) /* => in JavaScript */], ...KINDS.keyword },
  { tag: [t.string, t.regexp], ...KINDS.string },
  { tag: [t.escape, t.special(t.brace)], ...KINDS.escape },
  { tag: [t.number, t.bool, t.null], ...KINDS.constant },
  { tag: t.comment, ...KINDS.comment },
  { tag: t.function(t.definition(t.variableName)), ...KINDS.def },
  { tag: [t.function(t.variableName), t.function(t.propertyName)], ...KINDS.call },
  { tag: t.macroName, ...KINDS.builtin },
  { tag: [t.typeName, t.className], ...KINDS.type },
  { tag: t.propertyName, ...KINDS.field },
  { tag: t.namespace, ...KINDS.module },
  { tag: [t.meta, t.labelName, t.special(t.variableName) /* 'a in Rust */], ...KINDS.meta },
]);

// ---------- names: shared helpers (suggest.js uses some of them too)

export const words = (s) => new Set(s.split(/\s+/).filter(Boolean));

const isType = (name) => /^_*[A-Z][A-Za-z0-9]*[a-z][A-Za-z0-9]*$/.test(name); // LRUCache, Node
const isConstant = (name) => /^_*[A-Z][A-Z0-9_]*[A-Z][A-Z0-9_]*$/.test(name); // MAX_N, PI; not N

export const is = (node, ...names) => !!node && names.includes(node.name);
export const same = (a, b) => !!a && a.from === b.from && a.to === b.to;

// Paths a called name can sit in: its place is last in `a.b` and `a::b`, first in `f::<T>` and `f<T>`.
const LAST_IN = words('ScopedIdentifier FieldExpression MemberExpression');
const FIRST_IN = words('GenericFunction TemplateFunction TemplateMethod');

const inPath = (p, n) => (LAST_IN.has(p.name) ? same(p.lastChild, n) : FIRST_IN.has(p.name) && same(p.firstChild, n));

/** Is this name being called: f(…), a.f(…), a::f(…), f::<T>(…)? */
function isCalled(node) {
  let n = node;
  while (n.parent && inPath(n.parent, n)) n = n.parent;
  return is(n.parent, 'CallExpression') && same(n.parent.firstChild, n);
}

/** LRUCache is a type and MAX_N a constant, unless it's called: BFS(graph). */
const byCase = (node, name) => (isType(name) ? 'type' : isConstant(name) && !isCalled(node) ? 'constant' : undefined);

/** What a name is set to right here: the node after the `=` in `f = …`, or after the `:` in `{ f: … }`. */
function valueOf(node) {
  let n = node.nextSibling;
  while (is(n, '=', ':', 'Equals', 'AssignOp')) n = n.nextSibling;
  return n;
}

const isFunction = (node) => is(node, 'ArrowFunction', 'FunctionExpression', 'LambdaExpression', 'ClosureExpression');

// ---------- Python

const PY_TYPES = words(`int float complex bool str bytes bytearray memoryview list tuple dict set frozenset
  object type slice`);
const PY_BUILTINS = words(`abs aiter all anext any ascii bin breakpoint callable chr classmethod compile delattr dir
  divmod enumerate eval exec filter format getattr globals hasattr hash help hex id input isinstance issubclass iter
  len locals map max min next oct open ord pow print property range repr reversed round setattr sorted staticmethod
  sum super vars zip __import__ __name__ __file__ __doc__`);

const isComprehension = (node) => /Comprehension/.test(node.name);

/** Does this name get a value here: x = …, for x in …, … as x, a parameter, an import? */
function pyBinds(node) {
  let n = node;
  while (is(n.parent, 'TupleExpression', 'ArrayExpression', 'ParenthesizedExpression')) n = n.parent; // for i, (a, b) in …
  const p = n.parent;
  if (!p) return false;
  if (is(p, 'ParamList')) return !is(n.prevSibling, 'AssignOp');
  if (is(n.prevSibling, 'as')) return true;
  if (is(p, 'ImportStatement')) return !is(n.nextSibling, 'as', '.');
  const loop = is(p, 'ForStatement') || isComprehension(p);
  if (!loop && !is(p, 'AssignStatement', 'NamedExpression')) return false;
  let next = n.nextSibling;
  while (is(next, ',', 'VariableName', 'MemberExpression', 'TupleExpression', 'ArrayExpression', 'ParenthesizedExpression')) next = next.nextSibling;
  return loop ? is(next, 'in') : is(next, 'AssignOp', 'TypeDef');
}

/** The names a function, class or file gives values to itself, not counting the functions inside it. */
function pyOwnNames(scope, read) {
  const names = new Set();
  scope.cursor().iterate((ref) => {
    if (ref.from === scope.from && ref.name === scope.name) return true;
    if (ref.name === 'VariableName') {
      if (pyBinds(ref.node)) names.add(read(ref));
    } else if (ref.name === 'FunctionDefinition' || ref.name === 'ClassDefinition') {
      const name = ref.node.getChild('VariableName');
      if (name) names.add(read(name));
      return false;
    }
    return ref.name !== 'LambdaExpression';
  });
  return names;
}

/** Is a built-in's name the code's own here, as in `def __init__(self, val, next)` or `max = 0`? */
function pyRedefined(node, name, ctx) {
  let inner = true;
  for (let s = node.parent; s; s = s.parent) {
    const scope = is(s, 'FunctionDefinition', 'LambdaExpression', 'Script') || (inner && is(s, 'ClassDefinition'));
    if (!scope) continue;
    inner = false;
    if (s.to - s.from > 50_000) continue; // too long to go through on every keystroke
    const key = `${s.name} ${s.from}`;
    if (!ctx.ownNames.has(key)) ctx.ownNames.set(key, pyOwnNames(s, ctx.read));
    if (ctx.ownNames.get(key).has(name)) return true;
  }
  return false;
}

/** The modules a file imports by name: heapq and np, after `import heapq, numpy as np`. */
function pyModules(top, read) {
  const names = new Set();
  for (let s = top.firstChild; s; s = s.nextSibling) {
    if (!is(s, 'ImportStatement') || !is(s.firstChild, 'import')) continue;
    let name = null;
    for (let n = s.firstChild.nextSibling; n; n = n.nextSibling) {
      if (is(n, 'VariableName')) name ??= read(n); // `import os.path` makes the name os
      else if (!is(n, '.')) {
        if (is(n, ',') && name) names.add(name);
        name = null; // after `as` comes the name that counts
      }
    }
    if (name) names.add(name);
  }
  return names;
}

/** Inside a type hint (`x: list[int]`, `-> Node`) or the list of base classes. */
function inPyType(node) {
  for (let n = node, p = n.parent; p; n = p, p = p.parent) {
    if (is(p, 'TypeDef')) return true;
    if (is(p, 'ArgList')) return is(p.parent, 'ClassDefinition');
    if (is(p, 'Body', 'ParamList', 'Script')) return false;
  }
  return false;
}

const python = {
  VariableName(node, name, ctx) {
    const { parent, nextSibling: next } = node;
    if (is(parent, 'ClassDefinition')) return 'typeDef';
    if (is(parent, 'FunctionDefinition')) return undefined; // the grammar's: def
    if (is(parent, 'Decorator')) return 'meta';
    if (is(parent, 'ArgList') && is(next, 'AssignOp')) return 'plain'; // f(key=…)
    if (name === 'self' || name === 'cls') return 'keyword';
    if (is(parent, 'ImportStatement')) {
      const from = is(parent.firstChild, 'from');
      for (let n = node.prevSibling; from && n; n = n.prevSibling) if (is(n, 'import')) return byCase(node, name);
      return 'module';
    }
    if (inPyType(node)) return is(next, '.') ? 'module' : 'type';
    if (is(next, '.') && (ctx.modules ??= pyModules(ctx.top, ctx.read)).has(name)) return 'module';
    const builtin = PY_TYPES.has(name) ? 'type' : PY_BUILTINS.has(name) ? 'builtin' : null;
    if (builtin) return pyRedefined(node, name, ctx) ? undefined : builtin;
    if (is(parent, 'AssignStatement') && isFunction(valueOf(node))) return 'def'; // f = lambda …
    return byCase(node, name);
  },
  PropertyName: (node, name) => (inPyType(node) ? 'type' : byCase(node, name)),
  '.': (node) => (is(node.parent, 'Decorator') ? 'meta' : undefined),
  '{': (node) => (is(node.parent, 'FormatReplacement') ? 'escape' : undefined),
  '}': (node) => (is(node.parent, 'FormatReplacement') ? 'escape' : undefined),
  FormatSpec: () => 'escape',
  FormatConversion: () => 'escape',
};

// ---------- JavaScript

const JS_BUILTINS = words(`console process globalThis window self module exports require arguments Math JSON Intl
  Reflect Atomics parseInt parseFloat isNaN isFinite encodeURIComponent decodeURIComponent encodeURI decodeURI
  setTimeout setInterval setImmediate clearTimeout clearInterval clearImmediate queueMicrotask structuredClone
  readline`);

function jsProperty(node, name) {
  const method = is(node.parent, 'MethodDeclaration') || (is(node.parent, 'Property') && node.parent.getChild('ParamList'));
  return method || isFunction(valueOf(node)) ? 'def' : byCase(node, name);
}

const javascript = {
  VariableName(node, name) {
    if (name === 'undefined' || name === 'NaN' || name === 'Infinity') return 'constant';
    return JS_BUILTINS.has(name) ? 'builtin' : byCase(node, name);
  },
  VariableDefinition(node, name) {
    if (is(node.parent, 'ClassDeclaration', 'ClassExpression') || is(valueOf(node), 'ClassExpression')) return 'typeDef';
    if (is(node.parent, 'FunctionDeclaration')) return undefined; // the grammar's: def
    if (is(node.parent, 'FunctionExpression')) return 'def';
    if (is(node.parent, 'VariableDeclaration') && isFunction(valueOf(node))) return 'def'; // const add = (a, b) => …
    return byCase(node, name);
  },
  PropertyDefinition: jsProperty,
  PrivatePropertyDefinition: jsProperty,
  PropertyName: byCase,
  PrivatePropertyName: (node) => (isCalled(node) ? 'call' : undefined), // this.#grow()
};

// ---------- Rust

const RUST_TYPES = words('i8 i16 i32 i64 i128 isize u8 u16 u32 u64 u128 usize f32 f64 bool char str');

/** In Rust, types and variants are CamelCase and constants UPPER_CASE, down to N; P(1, 2) is a type. */
function rustCase(node, name, called) {
  if (!/^_*[A-Z]/.test(name)) return RUST_TYPES.has(name) ? 'type' : undefined;
  return called || isType(name) ? 'type' : 'constant';
}

const inside = (node, name) => {
  let n = node.parent;
  while (n && n.name !== name) n = n.parent;
  return !!n;
};

const rust = {
  ScopeIdentifier: (node, name) => ((/^[A-Z]/.test(name) || RUST_TYPES.has(name)) && !inside(node, 'Attribute') ? 'type' : undefined),
  Identifier(node, name) {
    const path = is(node.parent, 'ScopedIdentifier') ? node.parent : node;
    if (is(path.parent, 'MacroInvocation') || inside(node, 'Attribute')) return undefined; // the grammar's: println!, #[derive(Debug)]
    // What's inside a macro's brackets is only a list of tokens, so a call is a name before brackets.
    const inMacro = /Tokens$/.test(node.parent?.name) && is(node.nextSibling, 'ParenthesizedTokens');
    const called = inMacro || isCalled(node);
    return rustCase(node, name, called) ?? (called && !is(node.parent, 'CallExpression') ? 'call' : undefined);
  },
  BoundIdentifier(node, name) {
    if (is(node.parent, 'FunctionItem')) return undefined; // the grammar's: def
    if (is(node.parent, 'LetDeclaration') && isFunction(valueOf(node))) return 'def'; // let add = |a, b| …
    const kind = rustCase(node, name, false); // None in a pattern, HashMap in `use`
    return kind ?? (is(node.parent, 'ModItem') || inside(node, 'UseDeclaration') ? 'module' : undefined); // use std::io;
  },
  TypeIdentifier: (node) =>
    is(node.parent, 'StructItem', 'EnumItem', 'UnionItem', 'TraitItem', 'TypeItem') ? 'typeDef' : undefined,
  FieldIdentifier: (node) => (is(node.parent?.parent, 'GenericFunction') && isCalled(node) ? 'call' : undefined), // parse::<i32>()
  '!': (node) => (is(node.parent, 'MacroInvocation') ? undefined : 'plain'), // "not"; the grammar calls every ! a macro's
};

// ---------- C++

const CPP_BUILTINS = words('cout cin cerr clog endl');
const CPP_CASTS = words('static_cast dynamic_cast const_cast reinterpret_cast');
// Standard types that show up as `string::npos` and `vector<int>(n, 0)`, where the grammar only sees a name.
const CPP_TYPES = words(`string string_view vector array pair tuple optional variant function bitset complex numeric_limits
  map set multimap multiset unordered_map unordered_set queue deque priority_queue stack list forward_list
  shared_ptr unique_ptr`);

/**
 * `vector<int> seen(n);` in a function makes a variable, but without knowing what `n` is, the grammar
 * takes it for a function that takes an `n`. Parameters that are only a bare name give it away. Outside
 * functions that could be a real one (`int solve(Node);`), unless the names are constants.
 */
export function isCppVariable(declarator, ctx) {
  if (!is(declarator, 'FunctionDeclarator') || !is(declarator.parent, 'Declaration')) return false;
  const params = declarator.getChild('ParameterList')?.getChildren('ParameterDeclaration') ?? [];
  if (!params.length || !params.every((p) => is(p.firstChild, 'TypeIdentifier') && same(p.firstChild, p.lastChild))) return false;
  const block = declarator.parent.parent;
  const inFunction = is(block, 'CompoundStatement') && !is(block.parent, 'NamespaceDefinition');
  return inFunction || params.every((p) => isConstant(ctx.read(p)));
}

const cpp = {
  NamespaceIdentifier: (node, name) => (/^[A-Z]/.test(name) || CPP_TYPES.has(name) ? 'type' : undefined),
  Identifier(node, name, ctx) {
    const { parent, nextSibling: next } = node;
    if (is(parent, 'UsingDeclaration', 'NamespaceDefinition', 'NamespaceAliasDefinition')) return 'module';
    if (is(parent, 'PreprocDirective')) {
      if (is(node.prevSibling, '(', ',')) return undefined; // a macro's parameter
      return is(next, '(') ? 'def' : 'constant'; // #define ALL(v), #define MAXN
    }
    if (is(parent, 'Enumerator')) return 'constant';
    if (is(parent, 'FunctionDeclarator')) return isCppVariable(parent, ctx) ? 'plain' : undefined;
    if (is(parent, 'InitDeclarator') && isFunction(valueOf(node))) return 'def'; // auto dfs = [&](int u) …
    if (CPP_CASTS.has(name)) return 'keyword';
    if (CPP_BUILTINS.has(name)) return 'builtin';
    const called = isCalled(node);
    // The grammar takes vector<vector<vector<int>>> for a comparison: vector < vector…
    if (CPP_TYPES.has(name) && (called || (is(next, 'CompareOp') && next.from === node.to))) return 'type';
    if (called) return is(parent, 'TemplateFunction') ? 'call' : undefined; // make_unique<T>(…)
    if (is(parent, 'ScopedIdentifier')) {
      if (is(parent.parent, 'FunctionDeclarator')) return 'def'; // int Foo::get() { … }
      if (/^[A-Z]/.test(name)) return 'constant'; // Color::Red
    }
    return isConstant(name) ? 'constant' : undefined;
  },
  FieldIdentifier(node) {
    if (is(node.parent, 'FunctionDeclarator')) return 'def';
    return is(node.parent, 'TemplateMethod') && isCalled(node) ? 'call' : undefined; // x.get<int>()
  },
  TypeIdentifier(node, name, ctx) {
    const { parent } = node;
    if (is(parent, 'ClassSpecifier', 'StructSpecifier', 'UnionSpecifier', 'EnumSpecifier'))
      return is(parent.lastChild, 'FieldDeclarationList', 'EnumeratorList') ? 'typeDef' : undefined;
    if (is(parent, 'ParameterDeclaration') && isCppVariable(parent.parent?.parent, ctx)) return isConstant(name) ? 'constant' : 'plain';
    return undefined;
  },
};

// ---------- the layer

const RULES = { python, javascript, rust, cpp };

/**
 * The names between two positions that need a colour of their own.
 * @param {string} lang  the CodeMirror language's name
 * @param {import('@lezer/common').Tree} tree
 * @param {(from: number, to: number) => string} slice  reads the text
 * @returns {{ from: number, to: number, kind: keyof typeof KINDS }[]}
 */
export function nameKinds(lang, tree, slice, from = 0, to = tree.length) {
  const rules = Object.hasOwn(RULES, lang) ? RULES[lang] : null;
  const found = [];
  if (!rules) return found;
  const read = (node) => slice(node.from, node.to);
  const ctx = { top: tree.topNode, read, modules: null, ownNames: new Map() };
  tree.iterate({
    from,
    to,
    enter(ref) {
      if (!Object.hasOwn(rules, ref.name) || ref.from === ref.to) return;
      const kind = rules[ref.name](ref.node, read(ref), ctx);
      if (kind) found.push({ from: ref.from, to: ref.to, kind });
    },
  });
  return found;
}

const marks = Object.fromEntries(Object.keys(KINDS).map((kind) => [kind, Decoration.mark({ class: `cm-name-${kind}` })]));

class NameColours {
  constructor(view) {
    this.build(view, syntaxTree(view.state));
  }

  build(view, tree) {
    const { state } = view;
    const lang = state.facet(language)?.name;
    const slice = (from, to) => state.doc.sliceString(from, to);
    const ranges = view.visibleRanges.flatMap(({ from, to }) =>
      nameKinds(lang, tree, slice, from, to).map((n) => marks[n.kind].range(n.from, n.to)),
    );
    this.decorations = Decoration.set(ranges, true);
    this.tree = tree;
    this.to = view.viewport.to;
  }

  update({ state, view, changes, viewportChanged }) {
    const tree = syntaxTree(state);
    const to = changes.mapPos(this.to, 1);
    if (tree.length < view.viewport.to && tree.type === this.tree.type && to >= view.viewport.to) {
      // A long file isn't parsed this far yet: keep the colours it had, like layer 1 does.
      this.decorations = this.decorations.map(changes);
      this.to = to;
    } else if (tree !== this.tree || viewportChanged) {
      this.build(view, tree);
    }
  }
}

/** Both layers. The one with the higher precedence goes innermost in the page, so its colour wins. */
export const codeColours = [
  syntaxHighlighting(tagColours),
  Prec.highest(ViewPlugin.fromClass(NameColours, { decorations: (layer) => layer.decorations })),
  EditorView.theme(Object.fromEntries(Object.entries(KINDS).map(([kind, css]) => [`.cm-name-${kind}`, css]))),
];
