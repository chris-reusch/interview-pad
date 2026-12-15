// Autocomplete: the names in scope, the language's own, and the members of whatever is before a dot.
//
// This is no language server. It reads the code's syntax tree and works out types as far as that goes
// easily (suggest-code.js, with the languages' own names from suggest-names.js). When that isn't enough to
// tell what's before the dot, it offers every member that fits the letters typed so far, with the types
// that have it.
//
// suggest() finds the names and knows nothing of the editor; codeSuggestions is the editor's part.
// Nothing is sent anywhere or run, and nobody else in the room sees the list.

import { Prec } from '@codemirror/state';
import { keymap } from '@codemirror/view';
import { language } from '@codemirror/language';
import { acceptCompletion, autocompletion, closeCompletion, completionKeymap, selectedCompletion } from '@codemirror/autocomplete';
import { Code, SELDOM, inRust, showType, tablesOf } from './suggest-code.js';
import { READERS, inUse } from './suggest-readers.js';
import { is, same } from './highlight.js';

/** The tree of the code as it will be once the name at the cursor is there, so the code around it holds together. */
function finished(lang, parser, text, pos, word) {
  let best = null;
  for (const end of lang === 'python' ? [''] : ['', ';']) {
    let code = text.slice(0, pos) + (word ? '' : 'x') + end + text.slice(pos);
    if (lang === 'rust') code = inRust(code);
    const tree = parser.parse(code);
    let errors = 0;
    tree.iterate({ enter: (n) => void (n.type.isError && errors++) });
    if (!best || errors < best.errors) best = { tree, text: code, errors };
    if (!errors) break;
  }
  return best;
}

const UNREADABLE = /String|Comment|Char|RegExp|Escape|^Format(Spec|Conversion)$|Interpolation(Start|End)/;

/** Names whose own place is here: typing a new one, the old ones are only in the way. */
const isNew = (code, node) =>
  is(node, 'PropertyDefinition', 'PrivatePropertyDefinition', 'FieldIdentifier') ||
  (is(node, 'BoundIdentifier') && !/^[A-Z]/.test(code.read(node)) && !inUse(node)) ||
  (is(node.parent, 'ForStatement') && is(node.prevSibling, 'for', ',')) || // for x| (no `in` yet)
  (code.names.get(code.read(node)) ?? []).some((b) => b.at === node.from);

const ICON = { function: 'function', method: 'method', class: 'class', constant: 'constant', namespace: 'namespace', property: 'property', variable: 'variable' };

/**
 * What could go at a place in the code.
 * @param {string} lang  the CodeMirror language's name
 * @param {{ parse(text: string): import('@lezer/common').Tree }} parser
 * @param {boolean} asked  whether someone asked for it (Ctrl+Space), rather than typing
 * @returns {{ from: number, options: { label: string, type: string, detail?: string, boost?: number, apply?: string }[], sure?: boolean } | null}
 *   sure: it can only be one of these
 */
export function suggest(lang, parser, text, pos, asked = false) {
  const tables = tablesOf(lang);
  const found = tables && find(lang, tables, parser, text, pos, asked);
  // Among names that fit equally well, those that programs use most come first.
  for (const option of found?.options ?? []) if (tables.common.has(option.label)) option.boost = (option.boost ?? 0) + 5;
  return found;
}

function find(lang, tables, parser, text, pos, asked) {
  const word = /(?:[\p{L}\p{N}_$]|(?<=\.)#)*$/u.exec(text.slice(Math.max(0, pos - 100), pos))[0];
  const from = pos - word.length;
  const before = text.slice(Math.max(0, from - 500), from);
  const line = before.slice(before.lastIndexOf('\n') + 1);
  if (/^\p{N}/u.test(word) || (!asked && /^[\p{L}\p{N}_$]/u.test(text.slice(pos, pos + 1)))) return null; // in a number, or inside a word

  if (lang === 'cpp' && /^\s*#\s*include\s*<[\w/]*$/.test(line)) {
    const start = from - /[\w/]*$/.exec(line)[0].length;
    return { from: start, options: tables.headers.map((label) => ({ label, type: 'namespace', apply: text[pos] === '>' ? label : `${label}>` })) };
  }

  const access = /(\?\.|->|::|\.)\s*$/.exec(before)?.[1];
  const dot = !!access && !/\.\.=?$/.test(before) && (access !== '->' || lang === 'cpp') && (access !== '::' || lang === 'rust' || lang === 'cpp');
  if (dot && /(^|[^\p{L}\p{N}_$.)\]])\p{N}[\p{N}_]*\.$/u.test(before)) return null; // 1.5
  const importing = lang === 'python' && /^\s*(from|import)\s/.test(line);
  const using = lang === 'rust' ? /\buse\s+(?:\w+::)*?(\w+)::\{[^}]*$/.exec(before)?.[1] : null; // use std::collections::{…
  if (!word && !dot && !asked && !importing && !using) return null;

  const { tree, text: full } = finished(lang, parser, text, pos, word);
  const node = tree.resolveInner(from, 1);
  if (UNREADABLE.test(node.name) && node.from < from) return null;
  const code = new Code(lang, READERS[lang], tree, full, from);

  if (importing) return imported(code, line, from);
  if (using) return { from, options: listed(code, code.pathMembers(using, node)) };
  if (access === '::' && dot) {
    const owner = /(\w+)(?:<[^;{}]*>)?(?:::<[^;{}]*>)?::\s*$/.exec(before)?.[1];
    return owner ? { from, options: listed(code, code.pathMembers(owner, node)) } : null;
  }
  if (dot) return memberOptions(code, node, access, before, word, from, asked);
  if (!asked && isNew(code, node)) return null;
  return { from, options: nameOptions(code, node, from) };
}

const listed = (code, members) =>
  members.map((m) => ({ label: m.name, type: ICON[m.kind], detail: m.sig || showType(m.type?.(), code.lang) || undefined, boost: /^_/.test(m.name) ? -20 : 0 }));

function imported(code, line, from) {
  const of = /^\s*from\s+([\w.]+)\s+import\b/.exec(line)?.[1];
  if (of) return { from, options: listed(code, (code.tables.modules.get(of.split('.').at(-1)) ?? []).map((m) => ({ ...m, kind: code.kindOf(m), type: () => (m.sig ? null : m.type) }))) };
  if (/\bas\s*$/.test(line)) return null;
  return { from, options: [...code.tables.modules.keys()].map((label) => ({ label, type: 'namespace' })) };
}

/** After a dot: the members of what's before it, or of everything, if there's no telling what that is. */
function memberOptions(code, node, access, before, word, from, asked) {
  const { tables, lang } = code;
  const p = node.parent;
  const simple = /([\p{L}\p{N}_$]+)\s*(\?\.|->|\.)\s*$/u.exec(before)?.[1];
  const read = is(p, 'MemberExpression', 'FieldExpression') && same(p.lastChild, node) ? code.typeOf(p.firstChild) : simple && !/\.\s*[\p{L}\p{N}_$]+\s*(\?\.|->|\.)\s*$/u.test(before) ? code.typeOfName(simple, from) : null;
  const type = access === '->' ? code.through(read) : code.resolve(read);
  const members = code.members(type);
  if (members.length) return { from, options: listed(code, members.filter((m) => !/^__/.test(m.name))), sure: true };
  if (type && (tables.types.has(type.name) || code.classes.has(type.name))) return null; // known, and there's nothing to offer
  if (type?.name === 'Object') return { from, options: properties(code, from).map((label) => ({ label, type: 'property' })) };
  if (!word && !asked) return null;

  const all = new Map();
  const add = (m, boost, of) => {
    const option = all.get(m.name) ?? { label: m.name, type: 'property', boost, of: [] };
    if (m.sig) option.type = 'method';
    if (of) option.of.push(of);
    all.set(m.name, option);
  };
  for (const own of code.classes.values()) for (const m of own.members.values()) if (!/^__/.test(m.name)) add(m, 10, own.name);
  if (lang === 'python' || lang === 'javascript') for (const name of properties(code, from)) add({ name }, 5);
  for (const [name, t] of tables.types) if (!SELDOM.has(name)) for (const m of t.members) add(m, 0, name);
  return { from, options: [...all.values()].map(({ of, ...option }) => ({ ...option, detail: of.slice(0, 3).join(', ') + (of.length > 3 ? ', …' : '') || undefined })) };
}

/** The names used after dots elsewhere in the code. */
function properties(code, at) {
  const found = new Set();
  code.tree.iterate({ enter: (n) => void (n.name === 'PropertyName' && n.from !== at && found.add(code.read(n))) });
  return [...found].filter((name) => !/^__/.test(name));
}

/** Anywhere else: what's in scope here, and the language's own names. */
function nameOptions(code, node, from) {
  const { tables, lang } = code;
  const options = new Map();
  const add = (label, option) => void (options.has(label) || options.set(label, { label, ...option }));
  const inFunction = code.functionAt(from);

  for (const name of code.names.keys()) {
    const [b] = code.meanings(name, from);
    if (!b || b.at === node.from) continue;
    const detail = b.sig() || (b.kind === 'class' || b.kind === 'namespace' ? '' : showType(b.type(), lang));
    add(name, { type: ICON[b.kind] ?? 'variable', detail: detail || undefined, boost: code.functionAt(b.at) === inFunction ? 30 : 20 });
  }
  if (lang === 'cpp') for (const m of code.members(code.classAt(node))) add(m.name, { ...listed(code, [m])[0], boost: 15 });
  const std = lang === 'cpp' && /\busing\s+namespace\s+std\b/.test(code.text) ? tables.modules.get('std') : [];
  for (const m of tables.constants) add(m.name, { type: 'constant' });
  for (const name of tables.keywords) add(name, { type: 'keyword' });
  for (const m of [...tables.functions, ...tables.macros, ...std]) add(m.name, { type: code.kindOf(m), detail: m.sig || undefined });
  for (const m of tables.classes) add(m.name, { type: 'class', detail: m.sig || undefined });
  if (lang === 'javascript') for (const name of tables.modules.keys()) add(name, { type: 'variable' });
  if (lang === 'cpp' && !std.length) add('std', { type: 'namespace' });
  // Used but never set: a helper that's still to be written, a name this reading of the code missed.
  for (const name of code.seen) if (!code.names.has(name)) add(name, { type: 'text', boost: -30 });
  return [...options.values()];
}

// ---------- the editor's part

const MAX_LENGTH = 50_000; // about 2,000 lines: past that, reading all of the code for each word starts to be felt

/**
 * Whether what's typed can be meant for this name: its letters are all there in that order, the first one
 * at the start of the name or of a word in it. CodeMirror alone would offer `tokens` for `ok`, and then
 * Enter would put it there.
 */
export function fits(label, typed) {
  const want = [...typed.toLowerCase()];
  const name = label.toLowerCase();
  const startsWord = (i) => i === 0 || !/[\p{L}\p{N}]/u.test(label[i - 1]) || /\p{Ll}\p{Lu}/u.test(label.slice(i - 1, i + 1));
  for (let at = name.indexOf(want[0]); want.length && at >= 0; at = name.indexOf(want[0], at + 1)) {
    let next = at;
    if (startsWord(at) && want.every((c) => (next = name.indexOf(c, next) + 1))) return true;
  }
  return !want.length;
}

/** @param {import('@codemirror/autocomplete').CompletionContext} context */
function source({ state, pos, explicit }) {
  const lang = state.facet(language);
  if (!lang || state.doc.length > MAX_LENGTH) return null;
  const found = suggest(lang.name, lang.parser, state.doc.toString(), pos, explicit);
  if (!found) return null;
  const { from, sure } = found;
  const fitting = (typed) => (sure ? found.options : found.options.filter((o) => fits(o.label, typed)));
  const toOffer = (typed) => {
    const options = fitting(typed);
    // With a word typed out in full and nothing longer to offer, the list has done its work.
    const longer = (o) => o.label !== typed && o.label.toLowerCase().startsWith(typed.toLowerCase());
    return options.some((o) => o.label === typed) && !options.some(longer) ? [] : options;
  };
  const typed = state.sliceDoc(from, pos);
  const options = explicit ? fitting(typed) : toOffer(typed);
  if (!options.length) return null;
  const update = (current, from, to, { state }) => {
    const typed = state.sliceDoc(from, to);
    return /^[\p{L}\p{N}_$#]*!?$/u.test(typed) ? { ...current, from, options: toOffer(typed) } : null;
  };
  return { from, options, update };
}

/** Enter takes the suggestion, except when it's what was typed already: then it's only Enter. */
function enter(view) {
  const picked = selectedCompletion(view.state);
  const { head } = view.state.selection.main;
  if (picked && !picked.apply && view.state.sliceDoc(head - picked.label.length, head) === picked.label) {
    closeCompletion(view);
    return false;
  }
  return acceptCompletion(view);
}

export const codeSuggestions = [
  autocompletion({ override: [source], defaultKeymap: false, icons: true }),
  Prec.highest(keymap.of([{ key: 'Enter', run: enter }, { key: 'Tab', run: acceptCompletion }, ...completionKeymap.filter((k) => k.key !== 'Enter')])),
];
