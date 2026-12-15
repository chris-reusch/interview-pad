// Reads a program for autocomplete: what its names stand for, and what can come after a dot. Types are
// worked out only as far as that goes easily: from a literal, a type hint or a declaration, a constructor,
// or a method whose result is known (suggest-names.js). null is "can't tell".
//
// What to look for in each language's syntax tree is in suggest-readers.js.

import { NAMES } from './suggest-names.js';
import { is, words } from './highlight.js';

// ---------- types: { name, args }, or null for "can't tell"

export const T = (name, ...args) => ({ name, args });

const NOT_A_TYPE = words('const mut dyn impl ref typename struct class enum volatile static constexpr inline mutable register');

/** Reads a type as any of the languages write it: `dict[str, Node | None]`, `&mut Vec<(i32, f64)>`. */
export function parseType(text) {
  const tokens = text.replace(/->|'[a-z_]\w*\b(?!')/g, ' ').match(/[\w$]+|::|[<>[\](),;|=]/g) ?? []; // no lifetimes
  let i = 0;
  const list = (close) => {
    const types = [];
    while (i < tokens.length && tokens[i] !== close) {
      const start = i;
      const type = one();
      if (tokens[i] === '=') i++; // impl Iterator<Item = T>: T is what counts
      else {
        types.push(type);
        if (tokens[i] === ',' || tokens[i] === ';' || i === start) i++;
      }
    }
    i++;
    return types;
  };
  const one = () => {
    let type = null;
    while (i < tokens.length) {
      const token = tokens[i];
      if (token === '::' || NOT_A_TYPE.has(token)) i++;
      else if (/^[\w$]/.test(token)) {
        i++;
        // vector<int>::iterator goes through ints, map<K, V>::iterator through pairs
        const of = tokens[i - 2] === '::' && type ? type.args : [];
        type = T(token, ...(of.length > 1 ? [T('pair', ...of)] : of));
      } else if (token === '(' && !type) {
        i++;
        type = T('tuple', ...list(')'));
      } else if (token === '[' && !type) {
        i++;
        type = T('slice', ...list(']').slice(0, 1));
      } else if (token === '<' || token === '[') {
        i++;
        const args = list(token === '<' ? '>' : ']');
        if (type) type.args = args;
      } else if (token === '|') {
        i++;
        const other = one();
        if (!type || type.name === 'None') type = other;
      } else break;
    }
    return type;
  };
  return one();
}

/** A type as its language writes it; without its parameters if one of those isn't known. */
export function showType(type, lang) {
  if (!type) return '';
  const args = type.args.map((arg) => showType(arg, lang));
  if (type.name === 'slice') return args[0] ? `[${args[0]}]` : '';
  if (type.name === 'tuple' && lang === 'rust') return args.every(Boolean) ? `(${args.join(', ')})` : '';
  if (!args.length || !args.every(Boolean)) return type.name;
  return lang === 'python' ? `${type.name}[${args.join(', ')}]` : `${type.name}<${args.join(', ')}>`;
}

// The stand-ins suggest-names.js uses for types that depend on the call or the value.
const STAND_INS = words('A B C E F G K T V Self unknown');
const SELF = words('Self');
export const BLANK = words('_'); // in Rust, what the compiler is to find out
// Types that code rarely holds without it being clear that it does.
export const SELDOM = words(`bytes TextIO Match Pattern Exception range Iterator RegExp Date Error Function WeakMap WeakSet Promise
  Stdin Ordering Cell bitset stringstream istream ostream weak_ptr string_view`);

/** A type with its stand-ins replaced; null for the ones nothing is known about. */
export function fill(type, env, standIns = STAND_INS) {
  if (!type) return null;
  if (standIns.has(type.name) && !type.args.length) return env[type.name]?.() ?? null;
  return T(type.name, ...type.args.map((arg) => fill(arg, env, standIns)));
}

/** Finds something when it's first asked for. Asked again while still looking, it doesn't know. */
export function lazy(find) {
  let asked = false;
  let found = null;
  return () => {
    if (!asked) {
      asked = true;
      found = find() ?? null;
    }
    return found;
  };
}

// ---------- the tables

const MEMBER = /([\w$]+!?)((?:(?:::)?<[^()\s]*>)?(?:\((?:[^()]|\([^()]*\))*\)|\[…\]))?(?::(\S+))?/g;

/** `pop(i=-1):T maxlen:int` → [{ name: 'pop', sig: '(i=-1)', type: T }, …] */
const readMembers = (text) =>
  [...text.matchAll(MEMBER)].map(([, name, sig = '', type]) => ({ name, sig, type: type ? parseType(type) : null }));

const readPairs = (text) => new Map([...words(text)].map((pair) => pair.split('=')));
const eachOf = (object, read) => new Map(Object.entries(object).map(([key, text]) => [key, read(text)]));

/** `Counter[K] is dict[K,int]` → { name: 'Counter', params: ['K'], parent: dict[K,int], of: null, … } */
function readHeading([heading, members]) {
  const [, name, params = '', parent, of] = /^(\w+)(?:[[<]([\w,]+)[\]>])?(?: is (\S+))?(?: of (\S+))?$/.exec(heading);
  return { name, params: params.split(',').filter(Boolean), parent: parent && parseType(parent), of: of && parseType(of), members: readMembers(members) };
}

const TABLES = {};

/** A language's tables, read when they're first needed. */
export function tablesOf(lang) {
  if (!Object.hasOwn(NAMES, lang)) return null;
  const N = NAMES[lang];
  return (TABLES[lang] ??= {
    keywords: [...words(N.keywords)],
    constants: readMembers(N.constants),
    functions: readMembers(N.functions),
    classes: readMembers(N.classes),
    macros: readMembers(N.macros ?? ''),
    types: new Map(Object.entries(N.types).map(readHeading).map((type) => [type.name, type])),
    modules: eachOf(N.modules, readMembers),
    headers: [...words(N.headers ?? '')],
    common: words(N.common),
    aliases: readPairs(N.aliases),
    wrappers: words(N.wrappers),
    derefs: words(N.derefs ?? ''),
    pointers: words(N.pointers ?? ''),
  });
}

// ---------- the code: what its names are, worked out from the tree

/** A node's children that are code, without the brackets, commas and operators. */
export const parts = (node) => {
  const found = [];
  for (let n = node?.firstChild; n; n = n.nextSibling) if (/^[A-Z]|^(self|this|super|boolean|None|null)$/.test(n.name) && !/Comment$|Op$|^(Arrow|Equals|Spread)$/.test(n.name)) found.push(n);
  return found;
};

export const up = (node, names) => {
  let n = node.parent;
  while (n && !names.has(n.name)) n = n.parent;
  return n;
};

/** The sibling after the next one with one of these names: the value after `=`, the list after `in`. */
export function after(node, ...names) {
  let n = node.nextSibling;
  while (n && !names.includes(n.name)) n = n.nextSibling;
  return n?.nextSibling ?? null;
}

/** Which one of `i, c` a name is: 0, 1…, or null when it's by itself. */
export function place(node, alone) {
  let index = 0;
  let grouped = alone;
  for (let n = node.prevSibling; n && (n.name === ',' || /^[A-Z]/.test(n.name)) && !is(n, 'AssignOp', 'Equals'); n = n.prevSibling) if (n.name === ',') index++;
  for (let n = node.nextSibling; n && !grouped && (n.name === ',' || /^[A-Z]/.test(n.name)) && !is(n, 'AssignOp', 'Equals'); n = n.nextSibling) grouped = n.name === ',';
  return index || grouped ? index : null;
}

export class Code {
  /**
   * @param {{ names: Set<string>, scopes: Set<string>, patterns: Set<string>, classAt: Function, rules: object }} reader
   *   what to look for in this language
   * @param {number} at  the cursor: the name there is still being typed, so it doesn't count as one there is
   */
  constructor(lang, reader, tree, text, at) {
    this.lang = lang;
    this.tables = tablesOf(lang);
    this.reader = reader;
    this.tree = tree;
    this.text = text;
    this.names = new Map(); // name → what it stands for, once per place that sets it
    this.classes = new Map(); // the code's own classes, structs and enums, by name
    this.seen = new Set(); // every name there is
    this.depth = 0;
    const { rules, names } = reader;
    tree.iterate({
      enter: (ref) => {
        // (Where the code is broken, the parser may put in a name without letters.)
        if (names.has(ref.name) && ref.to > ref.from && !(ref.from <= at && at <= ref.to)) this.seen.add(text.slice(ref.from, ref.to));
        if (Object.hasOwn(rules, ref.name)) rules[ref.name](this, ref.node);
      },
    });
  }

  read(node) {
    return node ? this.text.slice(node.from, node.to) : '';
  }

  /** Parameters as they're written, on one line. */
  sig(params) {
    const text = this.read(params).replace(/\s+/g, ' ');
    return text && !/^[(|]/.test(text) ? `(${text})` : text;
  }

  /** The type a hint or a declaration names. */
  hint(node) {
    const text = this.read(node).replace(/^\s*(->|:)/, '');
    const type = this.unwrap(parseType(this.lang === 'python' ? text.replace(/["']/g, '') : text));
    return /\bSelf\b/.test(text) ? fill(type, { Self: () => this.classAt(node) }, SELF) : type;
  }

  /** `Optional[Node]` is as good as `Node`. */
  unwrap(type) {
    if (!type) return null;
    if (this.tables.wrappers.has(type.name)) return this.unwrap(type.args.find((arg) => arg && arg.name !== 'None'));
    return T(type.name, ...type.args.map((arg) => this.unwrap(arg)));
  }

  scopeOf(node) {
    return up(node, this.reader.scopes) ?? this.tree.topNode;
  }

  /**
   * Notes what a name stands for.
   * @param {{ kind?: string, scope?: object, type?: () => object|null, gives?: (env: object) => object|null, sig?: () => string }} about
   *   type: what it is; gives: what calling it gives; sig: its parameters
   */
  bind(node, { name = this.read(node), kind = 'variable', scope = this.scopeOf(node), type = () => null, gives, sig = () => '' } = {}) {
    if (!name) return;
    if (!this.names.has(name)) this.names.set(name, []);
    this.names.get(name).push({ name, kind, sig, gives, at: node.from, from: scope.from, to: scope.to, type: lazy(type) });
  }

  classNamed(name) {
    if (!this.classes.has(name)) this.classes.set(name, { name, members: new Map(), statics: new Map(), bases: [], alias: null, sig: '' });
    return this.classes.get(name);
  }

  addMember(className, name, { kind = 'property', sig = '', type = () => null, gives, fixed = false }) {
    if (!className || !name) return;
    const list = this.classNamed(className)[fixed ? 'statics' : 'members'];
    const had = list.get(name);
    const found = lazy(type);
    // Set in several places, a field is what the first one that can tell says.
    if (had) had.type = lazy(((before) => () => before() ?? found())(had.type));
    else list.set(name, { name, kind, sig, gives, type: found });
  }

  // ---------- looking names up

  functionAt(pos) {
    let n = this.tree.resolveInner(pos, 1);
    while (n && !/Function|Lambda|Closure|Method(Declaration|Definition)/.test(n.name)) n = n.parent;
    return n?.from ?? -1;
  }

  /** Everything a name can stand for at a place: the innermost and latest first. */
  meanings(name, pos) {
    const here = this.functionAt(pos);
    return (this.names.get(name) ?? [])
      .filter((b) => b.from <= pos && pos <= b.to && (b.at <= pos || b.kind === 'function' || b.kind === 'class' || this.functionAt(b.at) !== here))
      .sort((a, b) => a.to - a.from - (b.to - b.from) || b.at - a.at);
  }

  typeOfName(name, pos) {
    const found = this.meanings(name, pos);
    for (const b of found) {
      const type = b.type();
      if (type) return type;
    }
    if (found.length) return null;
    const field = this.lang === 'cpp' && this.member(this.classAt(this.tree.resolveInner(pos, 1)), name); // C++ needs no this->
    if (field) return field.type();
    const { constants, modules } = this.tables;
    const builtin = constants.find((c) => c.name === name) ?? (this.lang === 'cpp' && modules.get('std').find((m) => m.name === name && !m.sig));
    if (builtin?.type) return builtin.type;
    return this.lang === 'javascript' && modules.has(name) ? { name: 'module', args: [], of: name } : null;
  }

  /** The class whose method or body a node is in. */
  classAt(node) {
    const name = this.reader.classAt(this, node);
    return name ? T(name) : null;
  }

  // ---------- members

  /** Every member of a type, its own first: the code's classes, then the tables. */
  members(type, seen = new Set()) {
    if (!type || seen.has(type.name)) return [];
    seen.add(type.name);
    if (type.node) return this.keys(type.node);
    if (type.statics) return [...this.classes.get(type.statics).statics.values()];
    if (type.of) return (this.tables.modules.get(type.of) ?? []).map((m) => this.known(m, {}));
    const own = this.classes.get(type.name);
    if (own?.alias) return this.members(own.alias(), seen);
    if (own) return [...own.members.values(), ...(this.lang === 'python' || this.lang === 'cpp' ? own.statics.values() : []), ...own.bases.flatMap((base) => this.members(T(base), seen))];
    const found = [];
    for (let t = this.table(type), env = this.envOf(type, t); t; ) {
      found.push(...t.members.map((m) => this.known(m, env)));
      const parent = t.parent && fill(t.parent, env);
      t = parent && this.table(parent);
      env = parent && { ...this.envOf(parent, t), Self: () => type };
    }
    return this.tables.derefs.has(type.name) ? [...found, ...this.members(type.args[0], seen)] : found;
  }

  member(type, name) {
    return type ? this.members(type).find((m) => m.name === name) : undefined;
  }

  table(type) {
    const { types, aliases } = this.tables;
    return types.get(type.name) ?? types.get(aliases.get(type.name));
  }

  envOf(type, table) {
    return { Self: () => type, ...Object.fromEntries((table?.params ?? []).map((param, i) => [param, () => type.args[i]])) };
  }

  /** A member from the tables, as the code's own look. */
  known({ name, sig, type }, env) {
    const kind = sig ? 'method' : /^[A-Z]/.test(name) && this.tables.types.has(name) ? 'class' : 'property';
    return { name, sig, kind, type: () => (sig ? null : fill(type, env)), gives: sig ? (call) => fill(type, { ...call, ...env }) : undefined };
  }

  /** The keys of a JavaScript object literal. */
  keys(object) {
    return object.getChildren('Property').flatMap((p) => {
      const key = p.getChild('PropertyDefinition') ?? p.getChild('VariableName');
      if (!key) return [];
      const params = p.getChild('ParamList');
      return [{ name: this.read(key), kind: params ? 'method' : 'property', sig: this.sig(params), type: lazy(() => (params ? null : this.typeOf(after(key, ':') ?? key))) }];
    });
  }

  resolve(type) {
    for (let i = 0; i < 8 && type && this.classes.get(type.name)?.alias; i++) type = this.classes.get(type.name).alias();
    return type;
  }

  /** What a loop over a value goes through. */
  elementOf(type) {
    type = this.resolve(type);
    for (let i = 0; i < 8 && type; i++) {
      const table = this.table(type);
      if (!table) return this.tables.derefs.has(type.name) ? this.elementOf(type.args[0]) : null;
      if (table.of) return fill(table.of, this.envOf(type, table));
      type = table.parent && fill(table.parent, this.envOf(type, table));
    }
    return null;
  }

  /** What `value[key]` gives: list[T] → T, dict[K, V] → V, "abc"[0] → a character. */
  itemOf(type, key) {
    type = this.resolve(type);
    while (type && this.tables.derefs.has(type.name)) type = type.args[0];
    if (!type) return null;
    const index = is(key, 'Number', 'Integer') ? Number(this.read(key)) : NaN;
    if (type.name === 'tuple' || type.name === 'pair' || (type.name === 'Array' && type.args.length > 1)) return type.args[index] ?? null;
    let table = this.table(type);
    while (table?.parent) [type, table] = [fill(table.parent, this.envOf(type, table)), this.table(table.parent)];
    if (!table) return null;
    return table.params.length ? (type.args[table.params.length - 1] ?? null) : this.elementOf(type);
  }

  /** Follows a path from unpack(): the second of `for i, c in enumerate(s)` is the str. */
  project(type, path) {
    for (const step of path) {
      type = this.resolve(type);
      if (!type) return null;
      if (typeof step === 'string') type = step === 'Err' ? type.args[1] : step === 'Some' || step === 'Ok' ? type.args[0] : null;
      else type = type.args.length > 1 || type.name === 'tuple' ? type.args[step] : this.elementOf(type);
    }
    return type ?? null;
  }

  /** Where a name stands in a pattern like `i, (a, b)`: the outermost pattern, and the way in from there. */
  unpack(node) {
    const { patterns } = this.reader;
    const path = [];
    let top = node;
    while (patterns.has(top.parent?.name)) {
      const p = top.parent;
      const variant = is(p, 'TuplePattern') && is(p.firstChild, 'TypeIdentifier', 'Identifier', 'ScopedTypeIdentifier', 'ScopedIdentifier') ? this.read(p.firstChild) : null;
      const index = variant ? variant : place(top, is(p, 'ArrayPattern', 'StructuredBindingDeclarator'));
      if (is(p, 'ObjectPattern', 'PatternProperty', 'FieldPattern', 'FieldPatternList', 'StructPattern')) path.unshift('?');
      else if (index !== null) path.unshift(index);
      top = p;
    }
    return { top, path };
  }

  // ---------- the type of an expression

  typeOf(node) {
    if (!node || this.depth > 24) return null;
    this.depth++;
    try {
      return this.typeOfNode(node);
    } finally {
      this.depth--;
    }
  }

  typeOfNode(node) {
    const { lang } = this;
    const python = lang === 'python';
    const js = lang === 'javascript';
    const kids = () => parts(node);
    const first = () => this.typeOf(kids()[0]);
    switch (node.name) {
      case 'VariableName':
      case 'Identifier':
        return this.typeOfName(this.read(node), node.from);
      case 'self':
      case 'this':
        return this.classAt(node);

      case 'String':
      case 'FormatString':
      case 'ContinuedString':
      case 'TemplateString':
      case 'RawString':
        if (python) return T(/^[rR]?[bB]/.test(this.read(node)) ? 'bytes' : 'str');
        return js ? T('string') : lang === 'rust' ? T('str') : null;
      case 'UserDefinedLiteral':
        return T('string'); // "abc"s
      case 'Number':
        if (js) return T('number');
        return /^0[xX]|^[^.eE]*$/.test(this.read(node)) ? T('int') : T(python ? 'float' : 'double');
      case 'Integer':
        return T(/[iu](\d+|size)$/.exec(this.read(node))?.[0] ?? 'i32');
      case 'Float':
        return T(/f32$/.test(this.read(node)) ? 'f32' : 'f64');
      case 'Char':
      case 'CharLiteral':
        return T('char');
      case 'Boolean':
      case 'boolean':
        return T('bool');
      case 'BooleanLiteral':
        return T('boolean');
      case 'RegExp':
        return T('RegExp');

      case 'ArrayExpression': {
        const spread = /^\[\s*(\.\.\.|\*)/.test(this.text.slice(node.from, node.from + 20)); // [...xs] holds what xs holds
        return T(python ? 'list' : js ? 'Array' : 'slice', spread ? this.elementOf(first()) : first());
      }
      case 'ArrayComprehensionExpression':
        return T('list', first());
      case 'SetExpression':
      case 'SetComprehensionExpression':
        return T('set', first());
      case 'DictionaryExpression':
      case 'DictionaryComprehensionExpression':
        return T('dict', first(), this.typeOf(kids()[1]));
      case 'ComprehensionExpression':
        return T('Iterator', first());
      case 'TupleExpression':
        return T('tuple', ...kids().map((n) => this.typeOf(n)));
      case 'RangeExpression':
        return T('Iter', first());
      case 'ObjectExpression':
        return { name: 'Object', args: [], node };
      case 'StructExpression':
        return this.hint(node.firstChild);

      case 'ParenthesizedExpression':
      case 'AwaitExpression':
      case 'ReferenceExpression':
      case 'ExpressionStatement':
        return first();
      case 'UnaryExpression':
        if (python && is(node.firstChild, 'not')) return T('bool');
        // vec![…], as inRust() spells it
        if (this.text.startsWith(VEC, node.from)) return T('Vec', this.elementOf(this.typeOf(node.lastChild.lastChild.lastChild.lastChild)));
        return first();
      case 'PointerExpression': {
        const type = first();
        return type && is(node.firstChild, '*', 'ArithOp') && this.tables.pointers.has(type.name) ? type.args[0] : type;
      }
      case 'TryExpression':
        return first()?.args[0] ?? null;
      case 'BinaryExpression': {
        if (node.getChild('CompareOp') || node.getChild('in') || node.getChild('is')) return T(js ? 'boolean' : 'bool');
        const [a, b] = kids().map((n) => this.typeOf(n));
        return js && b?.name === 'string' ? b : (a ?? b ?? null);
      }
      case 'ConditionalExpression': {
        const options = kids();
        return this.typeOf(options[python ? 0 : 1]) ?? this.typeOf(options[2]);
      }
      case 'AssignmentExpression':
      case 'NamedExpression':
        return this.typeOf(node.lastChild);
      case 'TypeCastExpression':
        return this.hint(node.lastChild);

      case 'MemberExpression':
      case 'FieldExpression':
      case 'IndexExpression':
      case 'SubscriptExpression':
        return this.typeOfAccess(node);
      case 'NewExpression':
        if (js) return this.call(kids()[0], parts(node.getChild('ArgList')));
        return this.hint(kids()[0]);
      case 'CallExpression':
        return this.call(node.firstChild, parts(node.getChild('ArgList') ?? node.getChild('ArgumentList')));
      case 'ScopedIdentifier':
        return this.pathMember(node)?.type() ?? null;
      default:
        return null;
    }
  }

  typeOfAccess(node) {
    const object = this.typeOf(node.firstChild);
    const { lastChild } = node;
    if (is(lastChild, 'Subscript', ']')) {
      const inside = is(lastChild, 'Subscript') ? lastChild : node;
      const keys = parts(inside).slice(inside === node ? 1 : 0);
      const slice = inside.getChild(':') || is(keys[0], 'RangeExpression');
      return slice ? object : this.itemOf(object, keys[0]);
    }
    if (is(lastChild, 'Integer')) return this.itemOf(object, lastChild); // pair.0
    return this.member(this.arrow(node) ? this.through(object) : object, this.read(lastChild))?.type() ?? null;
  }

  arrow(node) {
    return this.lang === 'cpp' && this.text.slice(node.firstChild.to, node.lastChild.from).includes('->');
  }

  /** What `->` reaches in C++: a smart pointer's or an iterator's target; a plain pointer counts as its target. */
  through(type) {
    const to = this.resolve(type);
    return to && this.tables.pointers.has(this.tables.aliases.get(to.name) ?? to.name) ? to.args[0] : to;
  }

  /** What calling something gives. */
  call(callee, args) {
    if (!callee) return null;
    let generic = null;
    if (is(callee, 'GenericFunction', 'TemplateFunction', 'TemplateMethod')) {
      const list = callee.getChild('TypeArgList') ?? callee.getChild('TemplateArgumentList');
      generic = list ? parseType(`x${this.read(list)}`).args : [];
      callee = callee.firstChild;
    }
    const env = {
      A: lazy(() => this.typeOf(args[0])),
      E: lazy(() => this.elementOf(env.A())),
      F: lazy(() => this.elementOf(this.typeOf(args[1]))),
      C: lazy(() => (is(args[0], 'LambdaExpression') ? this.typeOf(args[0].lastChild) : args[0] && this.call(args[0], []))),
      G: () => generic?.[0] ?? null,
    };
    if (is(callee, 'VariableName', 'Identifier', 'TypeIdentifier')) {
      const name = this.read(callee);
      const [own] = this.meanings(name, callee.from);
      if (own) return own.gives?.(env) ?? null;
      const { functions, classes, macros, modules, types } = this.tables;
      if (this.lang === 'cpp' && types.has(name)) return T(name, ...(generic ?? []));
      const known =
        functions.find((f) => f.name === name) ??
        classes.find((c) => c.name === name) ??
        macros.find((m) => m.name === `${name}!`) ??
        (this.lang === 'cpp' ? modules.get('std').find((f) => f.name === name && f.sig) : undefined);
      if (!known) return null;
      return known.type ? fill(known.type, env) : classes.includes(known) ? T(name) : null;
    }
    if (is(callee, 'MemberExpression', 'FieldExpression')) {
      const object = this.typeOf(callee.firstChild);
      const type = this.arrow(callee) ? this.through(object) : object;
      const name = this.read(callee.lastChild);
      const given = (type ? this.member(type, name)?.gives?.(env) : this.guess(name, env)) ?? null;
      // collect::<Vec<_>>() leaves what's in it to the compiler: it's what the loop went through
      return given && generic ? fill(given, { _: () => this.elementOf(type) }, BLANK) : given;
    }
    if (is(callee, 'ScopedIdentifier')) return this.pathMember(callee)?.gives?.(env) ?? null;
    if (is(callee, 'ParenthesizedExpression')) return this.call(parts(callee)[0], args);
    return null;
  }

  /** What a method gives when there's no telling what it's called on: only strings have a split(). */
  guess(name, env) {
    const own = [...this.classes.values()].flatMap((c) => (c.members.has(name) ? [c.members.get(name).gives?.(env)] : []));
    const known = [...this.tables.types.values()]
      .filter((t) => !SELDOM.has(t.name))
      .flatMap((t) => t.members.filter((m) => m.name === name).map((m) => (m.sig ? fill(m.type, { ...env, Self: () => T(t.name) }) : null)));
    const [first, ...others] = [...own, ...known];
    return first && others.every((type) => type?.name === first.name) ? first : null;
  }

  // ---------- paths: HashMap::new, Color::Red, std::max

  pathMember(node) {
    const segments = this.read(node).replace(/<.*>/s, '').split('::').map((s) => s.trim());
    const name = segments.pop();
    return this.pathMembers(segments.at(-1), node).find((m) => m.name === name);
  }

  /** What can come after `owner::`. */
  pathMembers(owner, node) {
    if (owner === 'Self' || owner === 'self') owner = this.classAt(node)?.name;
    const own = this.classes.get(owner);
    if (own?.alias) return this.pathMembers(own.alias()?.name, node);
    if (own) return [...own.statics.values()];
    const { modules, aliases } = this.tables;
    return (modules.get(owner) ?? modules.get(aliases.get(owner)) ?? []).map((m) => ({ ...this.known(m, {}), kind: this.kindOf(m) }));
  }

  kindOf({ name, sig }) {
    if (sig) return 'function';
    const { types, aliases, modules } = this.tables;
    if (types.has(name) || aliases.has(name)) return 'class';
    if (/^[A-Z][A-Z0-9_]*$/.test(name)) return 'constant';
    if (/^[A-Z]/.test(name)) return 'class';
    return modules.has(name) && this.lang === 'rust' ? 'namespace' : 'variable';
  }

  /** A function's result: what its type says, or else the first `return` that can tell. */
  returned(fn) {
    let found = null;
    const inner = (name) => /Function|Lambda|Closure|Class|Method(Declaration|Definition)/.test(name);
    fn.cursor().iterate((ref) => {
      if (found || (inner(ref.name) && ref.from !== fn.from)) return false;
      if (ref.name === 'ReturnStatement') found = this.typeOf(parts(ref.node)[0]);
      return true;
    });
    return found;
  }

  /** A closure's parameter takes what the list it's called on holds: words.map((w) => w.…). */
  passed(fn, index) {
    const call = fn.parent?.parent;
    if (!is(fn.parent, 'ArgList') || !is(call, 'CallExpression') || !is(call.firstChild, 'MemberExpression', 'FieldExpression')) return null;
    const method = this.read(call.firstChild.lastChild);
    const at = /^(reduce|reduceRight|fold|scan|try_fold)$/.test(method) ? 1 : 0;
    if (index !== at && !/^(sort|toSorted|sort_by|sort_unstable_by|max_by|min_by)$/.test(method)) return null;
    return this.elementOf(this.typeOf(call.firstChild.firstChild)) ?? this.typeOf(call.firstChild.firstChild)?.args[0] ?? null;
  }
}

// The Rust grammar sees a macro's brackets as loose tokens. So read `name!(…)` as a call, and `vec![…]` as
// an array behind four signs nobody writes; both keep every letter in its place.
const VEC = '-!-!';
export const inRust = (text) => text.replace(/\bvec!(?=\s*\[)/g, VEC).replace(/\b([a-z]\w*)!(?=\s*\()/g, '$1 ');
