// What autocomplete looks for in each language's syntax tree, to find the code's names and classes
// (suggest-code.js). A reader has:
//   names     the nodes that are names
//   scopes    the nodes whose names are theirs alone
//   patterns  the nodes that take a value apart: `i, (a, b)`
//   classAt   the class whose method or body a node is in
//   rules     by node: what to note about it

import { BLANK, T, after, fill, lazy, parseType, parts, place, up } from './suggest-code.js';
import { is, isCppVariable, same, words } from './highlight.js';

const className = (code, node) => code.read(node.getChild('VariableName') ?? node.getChild('VariableDefinition') ?? node.getChild('TypeIdentifier'));

const PY_CLASS = words('ClassDefinition');
const PY_METHOD = words('FunctionDefinition ClassDefinition');

/** The class a Python function is a method of, if it is. */
const pyOwner = (fn) => {
  const body = is(fn.parent, 'DecoratedStatement') ? fn.parent.parent : fn.parent;
  return is(body, 'Body') && is(body.parent, 'ClassDefinition') ? body.parent : null;
};

/** The names a Python import brings in: each with the module it's from and its name there. */
function pyImport(code, node) {
  const from = is(node.firstChild, 'from');
  let module = '';
  let name = null;
  let n = node.firstChild.nextSibling;
  for (; from && n && !is(n, 'import'); n = n.nextSibling) module += code.read(n);
  if (from) n = n?.nextSibling;
  const add = () => {
    if (!name) return;
    const key = from ? module.split('.').at(-1) : name.path;
    const entry = from ? code.tables.modules.get(key)?.find((m) => m.name === name.path) : null;
    if (!from) code.bind(name.node, { kind: 'namespace', scope: code.scopeOf(node), type: () => ({ name: 'module', args: [], of: key }) });
    else if (entry) {
      const kind = code.kindOf(entry) === 'class' || code.tables.types.has(entry.name) ? 'class' : entry.sig ? 'function' : code.kindOf(entry);
      code.bind(name.node, { kind, scope: code.scopeOf(node), sig: () => entry.sig, type: () => (entry.sig ? null : entry.type), gives: (env) => (entry.type ? fill(entry.type, env) : null) });
    } else code.bind(name.node, { kind: /^[A-Z]/.test(name.path) ? 'class' : 'variable', scope: code.scopeOf(node) });
  };
  for (let as = false; n; n = n.nextSibling) {
    if (is(n, 'VariableName')) {
      if (as) name.node = n;
      else name ??= { node: n, path: code.read(n) };
      as = false;
    } else if (is(n, 'as')) as = !!name;
    else if (is(n, ',')) {
      add();
      name = null;
    }
  }
  add();
}

const PY_LOOPS = words('ForStatement ArrayComprehensionExpression DictionaryComprehensionExpression SetComprehensionExpression ComprehensionExpression');

const python = {
  names: words('VariableName'),
  scopes: words(`Script FunctionDefinition ClassDefinition LambdaExpression ArrayComprehensionExpression
    DictionaryComprehensionExpression SetComprehensionExpression ComprehensionExpression`),
  patterns: words('TupleExpression ArrayExpression ParenthesizedExpression'),
  classAt: (code, node) => {
    const at = up(node, PY_CLASS);
    return at && className(code, at);
  },
  rules: {
    ImportStatement: pyImport,
    ClassDefinition(code, node) {
      const name = className(code, node);
      if (!name) return;
      code.classNamed(name).bases = parts(node.getChild('ArgList')).filter((n) => is(n, 'VariableName')).map((n) => code.read(n));
      const sig = () => code.classes.get(name).members.get('__init__')?.sig ?? '';
      code.bind(node.getChild('VariableName'), { kind: 'class', scope: code.scopeOf(node), sig, type: () => T(name), gives: () => T(name) });
    },
    FunctionDefinition(code, node) {
      const at = node.getChild('VariableName');
      if (!at) return;
      const hint = node.getChild('TypeDef');
      const gives = lazy(() => (hint ? code.hint(hint) : code.returned(node)));
      const owner = pyOwner(node);
      const sig = code.sig(node.getChild('ParamList'));
      if (!owner) return code.bind(at, { kind: 'function', scope: code.scopeOf(node), sig: () => sig, gives });
      const field = /@(property|cached_property|functools\.cached_property)\b/.test(code.text.slice(node.parent.from, node.from)) && is(node.parent, 'DecoratedStatement');
      const about = field ? { kind: 'property', type: gives } : { kind: 'method', sig: sig.replace(/^\((self|cls)(, |(?=\)))/, '('), gives };
      code.addMember(className(code, owner), code.read(at), about);
    },
    MemberExpression(code, node) {
      // self.items = [] in a method
      if (!is(node.firstChild, 'VariableName') || !is(node.lastChild, 'PropertyName') || code.read(node.firstChild) !== 'self') return;
      const { top, path } = code.unpack(node);
      if (!is(top.parent, 'AssignStatement') || !is(nextOf(top), 'AssignOp', 'TypeDef')) return;
      code.addMember(code.classAt(node)?.name, code.read(node.lastChild), { type: () => assigned(code, top, path) });
    },
    VariableName(code, node) {
      const { top, path } = code.unpack(node);
      const p = top.parent;
      if (is(p, 'ParamList') && top === node) {
        const prev = node.prevSibling;
        if (is(prev, 'AssignOp')) return; // the default value
        const fn = p.parent;
        const owner = is(fn, 'FunctionDefinition') && pyOwner(fn);
        const next = node.nextSibling;
        const type = () => {
          if (is(next, 'TypeDef')) return code.hint(next);
          if (is(prev, '*')) return T('tuple');
          if (is(prev, '**')) return T('dict', T('str'));
          if (is(next, 'AssignOp')) return code.typeOf(next.nextSibling);
          return owner && is(prev, '(') ? T(className(code, owner)) : null;
        };
        code.bind(node, { scope: fn, type });
      } else if (is(p, 'AssignStatement') && is(nextOf(top), 'AssignOp', 'TypeDef')) {
        const type = () => assigned(code, top, path);
        if (is(p.parent, 'Body') && is(p.parent.parent, 'ClassDefinition')) return code.addMember(className(code, p.parent.parent), code.read(node), { type, fixed: true });
        const lambda = after(top, 'AssignOp');
        if (is(lambda, 'LambdaExpression')) code.bind(node, { kind: 'function', sig: () => code.sig(lambda.getChild('ParamList')), gives: lazy(() => code.typeOf(lambda.lastChild)) });
        else code.bind(node, { type });
      } else if (PY_LOOPS.has(p?.name) && is(nextOf(top), 'in')) {
        const index = place(top);
        const way = index === null ? path : [index, ...path];
        code.bind(node, { type: () => code.project(code.elementOf(code.typeOf(after(top, 'in'))), way) });
      } else if (is(p, 'NamedExpression') && is(node.nextSibling, 'AssignOp')) {
        code.bind(node, { scope: up(p, PY_METHOD) ?? code.tree.topNode, type: () => code.typeOf(p.lastChild) });
      } else if (is(node.prevSibling, 'as') && is(p, 'WithStatement')) {
        code.bind(node, { type: () => code.typeOf(node.prevSibling.prevSibling) });
      } else if (is(node.prevSibling, 'as') && is(p, 'TryStatement')) {
        code.bind(node, { type: () => T('Exception') });
      }
    },
  },
};

/** In Python, what follows the targets that a name is one of: the `=` of `a, b = …`, the `in` of a loop. */
function nextOf(node) {
  let n = node.nextSibling;
  while (n && (n.name === ',' || is(n, 'VariableName', 'MemberExpression', 'TupleExpression', 'ArrayExpression', 'ParenthesizedExpression'))) n = n.nextSibling;
  return n;
}

/** What a target of a Python assignment gets. */
function assigned(code, target, path) {
  const hint = is(target.nextSibling, 'TypeDef') ? target.nextSibling : null;
  if (hint) return code.hint(hint);
  let op = target.nextSibling;
  while (op && !is(op, 'AssignOp')) op = op.nextSibling;
  // a = b = []: the value is after the last one
  for (let n = op; n; n = n.nextSibling) if (is(n, 'AssignOp')) op = n;
  const value = op?.nextSibling;
  const index = place(target);
  if (index === null) return code.project(code.typeOf(value), path);
  let each = value;
  if (is(value?.nextSibling, ',')) {
    for (let i = 0; i < index; i++) each = each?.nextSibling?.nextSibling; // lo, hi = 0, n
    return code.project(code.typeOf(each), path);
  }
  return code.project(code.typeOf(value), [index, ...path]);
}

const JS_FUNCTIONS = words('FunctionDeclaration FunctionExpression ArrowFunction MethodDeclaration');
const JS_THIS = words('ClassBody FunctionDeclaration');

/** The class `this` is in JavaScript, or the function that's used as one: function Node(val) { this.val = val } */
function jsThis(code, node) {
  const at = up(node, JS_THIS);
  if (is(at, 'FunctionDeclaration')) return className(code, at);
  if (!at) return null;
  const named = at.parent.getChild('VariableDefinition');
  return code.read(named ?? (is(at.parent.parent, 'VariableDeclaration') ? at.parent.parent.getChild('VariableDefinition') : null));
}

function jsMember(code, node) {
  const p = node.parent;
  if (!is(p, 'MethodDeclaration', 'PropertyDeclaration')) return;
  const params = p.getChild('ParamList');
  const name = code.read(node);
  const value = after(node, 'Equals');
  const owner = jsThis(code, node);
  if (name === 'constructor') return void (code.classNamed(owner).sig = code.sig(params));
  const isField = !params || p.getChild('get') || p.getChild('set');
  const fn = is(value, 'ArrowFunction', 'FunctionExpression') ? value : null;
  code.addMember(owner, name, {
    fixed: !!p.getChild('static'),
    kind: isField && !fn ? 'property' : 'method',
    sig: isField ? (fn ? code.sig(fn.getChild('ParamList')) : '') : code.sig(params),
    type: () => (value ? code.typeOf(value) : p.getChild('get') ? code.returned(p) : null),
    gives: isField ? undefined : lazy(() => code.returned(p)),
  });
}

const javascript = {
  names: words('VariableName VariableDefinition'),
  scopes: words('Script Block FunctionDeclaration FunctionExpression ArrowFunction MethodDeclaration ForStatement CatchClause SwitchBody'),
  patterns: words('ArrayPattern ObjectPattern PatternProperty'),
  classAt: jsThis,
  rules: {
    PropertyDefinition: jsMember,
    PrivatePropertyDefinition: jsMember,
    MemberExpression(code, node) {
      const p = node.parent;
      if (!is(node.firstChild, 'this') || !is(p, 'AssignmentExpression') || !same(p.firstChild, node) || node.lastChild.name === ']') return;
      const value = after(node, 'Equals');
      const fn = is(value, 'ArrowFunction', 'FunctionExpression') ? value : null;
      code.addMember(jsThis(code, node), code.read(node.lastChild), { kind: fn ? 'method' : 'property', sig: fn ? code.sig(fn.getChild('ParamList')) : '', type: () => code.typeOf(value) });
    },
    ClassDeclaration(code, node) {
      const at = node.getChild('VariableDefinition');
      if (!at) return;
      const name = code.read(at);
      const base = node.getChild('extends')?.nextSibling;
      const own = code.classNamed(name);
      if (is(base, 'VariableName')) own.bases = [code.read(base)];
      code.bind(at, { kind: 'class', scope: code.scopeOf(node), sig: () => own.sig, type: () => ({ ...T('statics'), statics: name }), gives: () => T(name) });
    },
    VariableDefinition(code, node) {
      const { top, path } = code.unpack(node);
      const p = top.parent;
      if (is(p, 'ClassDeclaration')) return;
      if (is(p, 'FunctionDeclaration', 'FunctionExpression')) {
        const name = code.read(node);
        const gives = lazy(() => code.returned(p));
        const isClass = /\bthis\.[\w$]+\s*=[^=]/.test(code.read(p)) && is(p, 'FunctionDeclaration');
        code.bind(node, { kind: isClass ? 'class' : 'function', scope: is(p, 'FunctionDeclaration') ? code.scopeOf(p) : p, sig: () => code.sig(p.getChild('ParamList')), gives: isClass ? () => T(name) : gives });
      } else if (is(p, 'VariableDeclaration')) {
        const value = is(top.nextSibling, 'Equals') ? top.nextSibling.nextSibling : null;
        if (is(value, 'ArrowFunction', 'FunctionExpression') && !path.length) {
          const body = value.lastChild;
          const gives = lazy(() => (is(body, 'Block') ? code.returned(value) : code.typeOf(body)));
          code.bind(node, { kind: 'function', sig: () => code.sig(value.getChild('ParamList') ?? value.getChild('VariableDefinition')), gives });
        } else if (is(value, 'ClassExpression')) code.bind(node, { kind: 'class', gives: () => T(code.read(node)) });
        else code.bind(node, { type: () => code.project(code.typeOf(value), path) });
      } else if (is(p, 'ForOfSpec')) {
        code.bind(node, { type: () => code.project(code.elementOf(code.typeOf(after(top, 'of'))), path) });
      } else if (is(p, 'ForInSpec')) {
        code.bind(node, { type: () => T('string') });
      } else if (is(p, 'ParamList', 'ArrowFunction')) {
        const fn = is(p, 'ParamList') ? p.parent : p;
        const index = is(p, 'ParamList') ? (place(top) ?? 0) : 0;
        const value = is(top.nextSibling, 'Equals') ? top.nextSibling.nextSibling : null;
        code.bind(node, { scope: fn, type: () => code.project(code.typeOf(value) ?? code.passed(fn, index), path) });
      } else if (is(p, 'CatchClause')) {
        code.bind(node, { type: () => T('Error') });
      } else if (p) code.bind(node, { scope: up(node, JS_FUNCTIONS) ?? code.tree.topNode });
    },
  },
};

const RUST_IMPL = words('ImplItem TraitItem');
const RUST_FIELDS = words('StructItem EnumVariant'); // what can have fields
const RUST_ENUM = words('EnumItem');
const RUST_USE = words('UseDeclaration');

/** The type an `impl` or a trait is for. */
function rustImpl(node) {
  const at = node.getChild('for')?.nextSibling;
  if (at) return at;
  for (let n = node.firstChild; n; n = n.nextSibling) if (is(n, 'TypeIdentifier', 'GenericType', 'ScopedTypeIdentifier')) return n;
  return null;
}

function rustStruct(code, node) {
  const at = node.getChild('TypeIdentifier');
  if (!at) return;
  const name = code.read(at);
  const own = code.classNamed(name);
  if (is(node, 'TypeItem')) own.alias = lazy(() => code.hint(after(at, '=')));
  code.bind(at, { kind: 'class', scope: code.scopeOf(node), sig: () => code.sig(node.getChild('OrderedFieldDeclarationList')), gives: () => T(name) });
}

const rust = {
  names: words('Identifier BoundIdentifier'),
  scopes: words('SourceFile Block FunctionItem ClosureExpression ForExpression WhileExpression IfExpression MatchArm ModItem'),
  patterns: words('TuplePattern SlicePattern ReferencePattern RefPattern StructPattern FieldPattern FieldPatternList'),
  classAt(code, node) {
    const at = up(node, RUST_IMPL);
    return at ? code.hint(rustImpl(at))?.name : null;
  },
  rules: {
    StructItem: rustStruct,
    EnumItem: rustStruct,
    UnionItem: rustStruct,
    TraitItem: rustStruct,
    TypeItem: rustStruct,
    FieldDeclaration(code, node) {
      const owner = up(node, RUST_FIELDS);
      const at = node.getChild('FieldIdentifier');
      if (is(owner, 'StructItem') && at) code.addMember(className(code, owner), code.read(at), { type: () => code.hint(after(at, ':')) });
    },
    EnumVariant(code, node) {
      const owner = up(node, RUST_ENUM);
      const name = owner && className(code, owner);
      const at = node.getChild('Identifier');
      if (name && at) code.addMember(name, code.read(at), { fixed: true, kind: 'constant', sig: code.sig(node.getChild('OrderedFieldDeclarationList')), type: () => T(name), gives: () => T(name) });
    },
    BoundIdentifier(code, node) {
      const { top, path } = code.unpack(node);
      const p = top.parent;
      if (/^[A-Z]/.test(code.read(node)) && !is(p, 'ConstItem', 'StaticItem') && !inUse(node)) return; // None in a pattern
      if (is(p, 'FunctionItem')) {
        const params = p.getChild('ParamList');
        const gives = lazy(() => code.hint(after(params, '->')));
        const impl = is(p.parent, 'DeclarationList') ? p.parent.parent : null;
        const sig = code.sig(params);
        if (!impl) return code.bind(node, { kind: 'function', scope: code.scopeOf(p), sig: () => sig, gives });
        const method = params?.getChild('SelfParameter');
        const about = { kind: method ? 'method' : 'function', sig: sig.replace(/^\(\s*&?\s*(mut )?self(, |(?=\)))/, '('), gives, fixed: !method };
        return code.addMember(code.classAt(p)?.name, code.read(node), about);
      }
      if (is(p, 'LetDeclaration')) {
        const value = after(top, '=');
        if (is(value, 'ClosureExpression')) return code.bind(node, { kind: 'function', sig: () => code.sig(value.getChild('ParamList')), gives: lazy(() => code.typeOf(value.lastChild)) });
        // let v: Vec<_> = it.collect(): the blank is what `it` goes through
        const through = () => code.elementOf(code.typeOf(value?.firstChild?.firstChild));
        return code.bind(node, { type: () => code.project(fill(code.hint(after(top, ':')), { _: through }, BLANK) ?? code.typeOf(value), path) });
      }
      if (is(p, 'Parameter')) {
        const fn = p.parent.parent;
        const hint = is(top.nextSibling, ':') ? top.nextSibling.nextSibling : null;
        return code.bind(node, { scope: fn, type: () => code.project(hint ? code.hint(hint) : code.passed(fn, place(p) ?? 0), path) });
      }
      if (is(p, 'ForExpression')) return code.bind(node, { scope: p, type: () => code.project(code.elementOf(code.typeOf(after(top, 'in'))), path) });
      if (is(p, 'MatchArm')) return code.bind(node, { scope: p, type: () => code.project(code.typeOf(parts(p.parent.parent)[0]), path) });
      if (is(p, 'ConstItem', 'StaticItem')) return code.bind(node, { kind: 'constant', scope: code.scopeOf(p), type: () => code.hint(after(node, ':')) });
      if (is(p, 'ModItem')) return code.bind(node, { kind: 'namespace', scope: code.scopeOf(p) });
      if (inUse(node)) return code.bind(node, { kind: /^[A-Z]/.test(code.read(node)) ? 'class' : 'namespace', gives: undefined });
      return undefined;
    },
  },
};

/** Whether a name is part of a `use std::…;`. */
export const inUse = (node) => !!up(node, RUST_USE);

const CPP_DECLARATORS = words('PointerDeclarator ReferenceDeclarator ArrayDeclarator InitDeclarator ParenthesizedDeclarator FunctionDeclarator StructuredBindingDeclarator');
const CPP_OWNERS = words('StructSpecifier ClassSpecifier UnionSpecifier FunctionDefinition');
const CPP_BODIES = words('FunctionDefinition LambdaExpression Declaration FieldDeclaration');
const CPP_TYPES = words('TemplateType PrimitiveType SizedTypeSpecifier TypeIdentifier ScopedTypeIdentifier StructSpecifier ClassSpecifier EnumSpecifier auto');

/** The declaration a name belongs to in C++, through its pointers and brackets; null if it's only used. */
function cppDeclared(node) {
  let n = node;
  let params = null;
  const path = [];
  while (CPP_DECLARATORS.has(n.parent?.name)) {
    const p = n.parent;
    if (is(p, 'InitDeclarator', 'ArrayDeclarator', 'FunctionDeclarator') && !same(p.firstChild, n)) return null;
    if (is(p, 'FunctionDeclarator')) params = p.getChild('ParameterList');
    if (is(p, 'StructuredBindingDeclarator')) path.push(place(n, true));
    n = p;
  }
  const p = n.parent;
  if (is(p, 'ForRangeLoop')) return CPP_TYPES.has(n.prevSibling?.name) ? { declaration: p, top: n, params, path } : null;
  if (!is(p, 'Declaration', 'ParameterDeclaration', 'OptionalParameterDeclaration', 'FieldDeclaration', 'FunctionDefinition')) return null;
  if (same(p.firstChild, n) && !params) return null;
  return { declaration: p, top: n, params, path };
}

function cppType(code, { declaration, top, path }) {
  let at = declaration.firstChild;
  while (at && !CPP_TYPES.has(at.name)) at = at.nextSibling;
  if (!at || at.from >= top.from) return null;
  if (!is(at, 'auto')) return code.hint(at);
  if (is(declaration, 'ForRangeLoop')) return code.project(code.elementOf(code.typeOf(top.nextSibling)), path);
  return is(top, 'InitDeclarator') ? code.project(code.typeOf(top.lastChild), path) : null;
}

function cppMember(code, node) {
  const found = cppDeclared(node);
  const body = found?.declaration.parent;
  if (!found || !is(body, 'FieldDeclarationList')) return;
  const owner = className(code, body.parent);
  const type = () => cppType(code, found);
  const fixed = !!found.declaration.getChild('static') || /^\s*static\b/.test(code.read(found.declaration));
  if (found.params) code.addMember(owner, code.read(node), { kind: 'method', sig: code.sig(found.params), gives: lazy(type), fixed });
  else code.addMember(owner, code.read(node), { type, fixed });
}

function cppStruct(code, node) {
  const at = node.getChild('TypeIdentifier');
  if (!at || !is(node.lastChild, 'FieldDeclarationList', 'EnumeratorList')) return;
  const name = code.read(at);
  const own = code.classNamed(name);
  const bases = node.getChild('BaseClassClause');
  if (bases) own.bases = parts(bases).filter((n) => CPP_TYPES.has(n.name)).map((n) => code.hint(n)?.name);
  code.bind(at, { kind: 'class', scope: code.scopeOf(node), sig: () => own.sig, gives: () => T(name) });
}

const cpp = {
  names: words('Identifier TypeIdentifier'),
  scopes: words('Program CompoundStatement FunctionDefinition LambdaExpression ForStatement ForRangeLoop IfStatement WhileStatement NamespaceDefinition CatchClause'),
  patterns: words(''),
  classAt(code, node) {
    const at = up(node, CPP_OWNERS);
    if (!is(at, 'FunctionDefinition')) return at && className(code, at);
    const scoped = at.getChild('FunctionDeclarator')?.getChild('ScopedIdentifier'); // int Stack::top() { … }
    return scoped ? code.read(scoped).split('::').at(-2)?.trim() : cpp.classAt(code, at);
  },
  rules: {
    StructSpecifier: cppStruct,
    ClassSpecifier: cppStruct,
    UnionSpecifier: cppStruct,
    EnumSpecifier: cppStruct,
    FieldIdentifier: cppMember,
    Enumerator(code, node) {
      const owner = node.parent.parent;
      const name = className(code, owner);
      const at = node.getChild('Identifier');
      if (!at) return;
      const about = { kind: 'constant', type: () => (name ? T(name) : null) };
      if (name) code.addMember(name, code.read(at), { ...about, fixed: true });
      if (!owner.getChild('class') && !owner.getChild('struct')) code.bind(at, { ...about, scope: code.scopeOf(owner) });
    },
    AliasDeclaration: cppAlias,
    TypeDefinition: cppAlias,
    Identifier(code, node) {
      if (is(node.parent, 'PreprocDirective')) {
        if (/^#\s*define\s*$/.test(code.text.slice(node.parent.from, node.from))) code.bind(node, { kind: 'constant', scope: code.tree.topNode });
        return;
      }
      const found = cppDeclared(node);
      if (!found) return;
      const { declaration, params } = found;
      if (is(declaration.parent, 'FieldDeclarationList')) {
        const own = code.classNamed(className(code, declaration.parent.parent));
        if (params && code.read(node) === own.name) own.sig ||= code.sig(params);
        return;
      }
      if (/Parameter/.test(declaration.name) && is(up(node, CPP_BODIES), 'Declaration', 'FieldDeclaration')) return; // a prototype's
      const type = () => cppType(code, found);
      const lambda = is(found.top, 'InitDeclarator') && is(found.top.lastChild, 'LambdaExpression') ? found.top.lastChild : null;
      const variable = params && isCppVariable(params.parent, { read: (n) => code.read(n) });
      if (lambda) code.bind(node, { kind: 'function', sig: () => code.sig(lambda.firstChild.nextSibling?.getChild('ParameterList')), gives: lazy(() => code.returned(lambda)) });
      else if (params && !variable) code.bind(node, { kind: 'function', scope: code.scopeOf(declaration), sig: () => code.sig(params), gives: lazy(type) });
      else code.bind(node, { type });
    },
  },
};

function cppAlias(code, node) {
  // using Graph = vector<vector<int>>;  typedef long long ll;
  const using = is(node, 'AliasDeclaration');
  const at = using ? node.getChild('TypeIdentifier') : node.getChildren('TypeIdentifier').at(-1);
  if (!at) return;
  const to = using ? code.text.slice(at.to, node.to).replace(/^\s*=/, '') : code.text.slice(node.from, at.from).replace(/^typedef\b/, '');
  code.classNamed(code.read(at)).alias = lazy(() => parseType(to));
  code.bind(at, { kind: 'class', gives: () => code.resolve(T(code.read(at))) });
}

export const READERS = { python, javascript, rust, cpp };
