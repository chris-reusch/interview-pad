// console.log for the JavaScript runner: a small version of Node's util.inspect and util.format, so
// output looks the way people know it from Node: [ 1, 2, 3 ], { a: 1 }, Map(1) { 'a' => 1 }. It
// follows Node's layout rules (80 columns, two levels deep, long arrays of short items in columns)
// closely enough for interview code; test/lang.test.mjs compares it with the real thing. It is not
// a complete copy: no colours, no custom inspect hooks, and promises can't show their state.

const BREAK = 80;
const MAX_ITEMS = 100;
const MAX_STRING = 10_000;
const KEY = /^[a-zA-Z_][a-zA-Z_0-9]*$/;
const ESC = { 8: '\\b', 9: '\\t', 10: '\\n', 12: '\\f', 13: '\\r' };

let stackOf = (err) => (typeof err.stack === 'string' ? err.stack : '');

/** Set how error stacks are shown (the runner hides its own frames and fixes line numbers). */
export function configure({ stack } = {}) {
  if (stack) stackOf = stack;
}

export function inspect(value, { depth = 2 } = {}) {
  const ctx = { depth: depth == null ? Infinity : depth, indent: 0, seen: [], refs: new Map(), currentDepth: 0 };
  return formatValue(ctx, value, 0);
}

/** util.format: printf-style %s %d %i %f %j %o %O %c, then the remaining arguments. */
export function format(...args) {
  const parts = [];
  let a = 0;
  const first = args[0];
  if (typeof first === 'string' && args.length > 1 && first.includes('%')) {
    a = 1;
    let out = '';
    let last = 0;
    for (let i = 0; i < first.length - 1; i++) {
      if (first[i] !== '%') continue;
      const c = first[i + 1];
      if (c === '%') {
        out += first.slice(last, i) + '%';
        last = i + 2;
        i++;
        continue;
      }
      if (a >= args.length || !'sdifjoOc'.includes(c)) continue;
      const v = args[a];
      let rep;
      switch (c) {
        case 's':
          rep = typeof v === 'string' ? v : typeof v === 'bigint' ? `${v}n` : typeof v === 'object' && v !== null ? inspect(v, { depth: 0 }) : typeof v === 'number' ? num(v) : String(v);
          break;
        case 'd':
          rep = typeof v === 'bigint' ? `${v}n` : typeof v === 'symbol' || (typeof v === 'object' && v !== null) ? 'NaN' : num(Number(v));
          break;
        case 'i':
          rep = typeof v === 'bigint' ? `${v}n` : typeof v === 'symbol' ? 'NaN' : num(parseInt(v, 10));
          break;
        case 'f':
          rep = typeof v === 'symbol' ? 'NaN' : num(parseFloat(v));
          break;
        case 'j':
          try {
            rep = JSON.stringify(v);
          } catch {
            rep = '[Circular]';
          }
          break;
        case 'o':
          rep = inspect(v, { depth: 4 });
          break;
        case 'O':
          rep = inspect(v);
          break;
        case 'c':
          rep = '';
          break;
      }
      out += first.slice(last, i) + rep;
      last = i + 2;
      i++;
      a++;
    }
    parts.push(out + first.slice(last));
  }
  for (; a < args.length; a++) parts.push(typeof args[a] === 'string' ? args[a] : inspect(args[a]));
  return parts.join(' ');
}

function num(n) {
  return Object.is(n, -0) ? '-0' : String(n);
}

function quote(s) {
  let more = '';
  if (s.length > MAX_STRING) {
    const n = s.length - MAX_STRING;
    more = `... ${n} more character${n > 1 ? 's' : ''}`;
    s = s.slice(0, MAX_STRING);
  }
  let q = "'";
  if (s.includes("'")) {
    if (!s.includes('"')) q = '"';
    else if (!s.includes('`') && !s.includes('${')) q = '`';
  }
  let r = '';
  for (const ch of s) {
    const c = ch.codePointAt(0);
    if (ch === q || ch === '\\') r += '\\' + ch;
    else if (c < 0x20 || (c >= 0x7f && c <= 0x9f)) r += ESC[c] ?? '\\x' + c.toString(16).toUpperCase().padStart(2, '0');
    else r += ch;
  }
  return q + r + q + more;
}

function key(k) {
  if (typeof k === 'symbol') return k.toString();
  return KEY.test(k) ? k : quote(k);
}

function formatValue(ctx, v, level) {
  if (v === null) return 'null';
  switch (typeof v) {
    case 'string':
      return quote(v);
    case 'number':
      return num(v);
    case 'bigint':
      return `${v}n`;
    case 'boolean':
      return String(v);
    case 'undefined':
      return 'undefined';
    case 'symbol':
      return v.toString();
  }
  if (ctx.seen.includes(v)) {
    if (!ctx.refs.has(v)) ctx.refs.set(v, ctx.refs.size + 1);
    return `[Circular *${ctx.refs.get(v)}]`;
  }
  const out = formatObject(ctx, v, level);
  return ctx.refs.has(v) ? `<ref *${ctx.refs.get(v)}> ${out}` : out;
}

function formatObject(ctx, v, level) {
  if (typeof v === 'function') {
    const base = functionName(v);
    const keys = ownKeys(v);
    if (!keys.length || level > ctx.depth) return base;
    return nest(ctx, v, level, (l) => props(ctx, v, keys, l), `${base} `, '{', '}', null);
  }
  if (Array.isArray(v)) {
    const name = ctorName(v);
    const prefix = name === 'Array' ? '' : `${name ?? '[Array: null prototype]'}(${v.length}) `;
    const keys = ownKeys(v).filter((k) => typeof k === 'symbol' || !/^(0|[1-9]\d*)$/.test(k));
    if (v.length === 0 && !keys.length) return `${prefix}[]`;
    if (level > ctx.depth) return '[Array]';
    return nest(ctx, v, level, (l) => [...arrayItems(ctx, v, l), ...props(ctx, v, keys, l)], prefix, '[', ']', v);
  }
  if (ArrayBuffer.isView(v) && !(v instanceof DataView)) {
    const name = ctorName(v) ?? 'TypedArray';
    const prefix = `${name}(${v.length}) `;
    if (v.length === 0) return `${prefix}[]`;
    if (level > ctx.depth) return `[${name}]`;
    return nest(ctx, v, level, () => typedItems(v), prefix, '[', ']', v);
  }
  if (v instanceof Map) {
    const name = ctorName(v) ?? 'Map';
    if (v.size === 0) return `${name}(0) {}`;
    if (level > ctx.depth) return `[${name}]`;
    return nest(ctx, v, level, (l) => collection(v, ([k, x]) => `${formatValue(ctx, k, l)} => ${formatValue(ctx, x, l)}`), `${name}(${v.size}) `, '{', '}', null);
  }
  if (v instanceof Set) {
    const name = ctorName(v) ?? 'Set';
    if (v.size === 0) return `${name}(0) {}`;
    if (level > ctx.depth) return `[${name}]`;
    return nest(ctx, v, level, (l) => collection(v, (x) => formatValue(ctx, x, l)), `${name}(${v.size}) `, '{', '}', null);
  }
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? 'Invalid Date' : v.toISOString();
  if (v instanceof RegExp) return String(v);
  if (v instanceof Error) return errorText(ctx, v);
  if (v instanceof Promise) return 'Promise { <state unknown> }';
  if (v instanceof WeakMap || v instanceof WeakSet) return `${v instanceof WeakMap ? 'WeakMap' : 'WeakSet'} { <items unknown> }`;
  if (v instanceof Number) return `[Number: ${num(v.valueOf())}]`;
  if (v instanceof String) return `[String: ${quote(v.valueOf())}]`;
  if (v instanceof Boolean) return `[Boolean: ${v.valueOf()}]`;
  if (typeof BigInt === 'function' && v instanceof BigInt) return `[BigInt: ${v.valueOf()}n]`;
  if (v instanceof Symbol) return `[Symbol: ${v.valueOf().toString()}]`;
  if (v instanceof ArrayBuffer) return `ArrayBuffer { byteLength: ${v.byteLength} }`;

  const keys = ownKeys(v);
  const prefix = objectPrefix(v);
  if (!keys.length) return `${prefix}{}`;
  if (level > ctx.depth) return `[${ctorName(v) ?? 'Object: null prototype'}]`;
  return nest(ctx, v, level, (l) => props(ctx, v, keys, l), prefix, '{', '}', null);
}

/** Format the entries one level down, then lay them out. */
function nest(ctx, v, level, entries, prefix, open, close, array) {
  ctx.seen.push(v);
  ctx.currentDepth = level; // ends up as the level of the last object entered below this one
  ctx.indent += 2;
  let items;
  try {
    items = entries(level + 1);
  } finally {
    ctx.indent -= 2;
    ctx.seen.pop();
  }
  return layout(ctx, items, prefix, open, close, array, level);
}

// Node's reduceToSingleString: one line if it fits in 80 columns and holds at most three levels of
// nesting, else one entry per line, with arrays of more than six short entries grouped into columns.
function layout(ctx, items, prefix, open, close, array, level) {
  let out = items;
  if (array && items.length > 6) out = group(ctx, items, array);
  if (out === items && ctx.currentDepth - level < 3) {
    const start = items.length + ctx.indent + open.length + prefix.length + 10;
    if (fits(items, start)) {
      const joined = items.join(', ');
      if (!joined.includes('\n')) return `${prefix}${open} ${joined} ${close}`;
    }
  }
  const ind = `\n${' '.repeat(ctx.indent)}`;
  return `${prefix}${open}${ind}  ${out.join(`,${ind}  `)}${ind}${close}`;
}

function fits(items, start) {
  let total = items.length + start;
  if (total + items.length > BREAK) return false;
  for (const s of items) {
    total += s.length;
    if (total > BREAK) return false;
  }
  return true;
}

// Node's groupArrayElements.
function group(ctx, items, array) {
  let n = items.length;
  if (/^\.\.\. \d+ more items?$/.test(items[n - 1])) n--;
  const sep = 2;
  const lens = [];
  let total = 0;
  let max = 0;
  for (let i = 0; i < n; i++) {
    const len = items[i].length;
    lens.push(len);
    total += len + sep;
    if (len > max) max = len;
  }
  const actualMax = max + sep;
  if (actualMax * 3 + ctx.indent < BREAK && (total / actualMax > 5 || max <= 6)) {
    const averageBias = Math.sqrt(actualMax - total / items.length);
    const biasedMax = Math.max(actualMax - 3 - averageBias, 1);
    const columns = Math.min(
      Math.round(Math.sqrt(2.5 * biasedMax * n) / biasedMax),
      Math.floor((BREAK - ctx.indent) / actualMax),
      3 * 4,
      15,
    );
    if (columns <= 1) return items;
    const widths = [];
    for (let i = 0; i < columns; i++) {
      let w = 0;
      for (let j = i; j < n; j += columns) if (lens[j] > w) w = lens[j];
      widths.push(w + sep);
    }
    let numbers = true;
    for (let i = 0; i < n; i++) {
      if (typeof array[i] !== 'number' && typeof array[i] !== 'bigint') {
        numbers = false;
        break;
      }
    }
    const rows = [];
    for (let i = 0; i < n; i += columns) {
      const end = Math.min(i + columns, n);
      let row = '';
      let j = i;
      for (; j < end - 1; j++) {
        const cell = `${items[j]}, `;
        row += numbers ? cell.padStart(widths[j - i]) : cell.padEnd(widths[j - i]);
      }
      row += numbers ? items[j].padStart(widths[j - i] - sep) : items[j];
      rows.push(row);
    }
    if (n < items.length) rows.push(items[n]);
    return rows;
  }
  return items;
}

function arrayItems(ctx, a, level) {
  const out = [];
  const n = Math.min(a.length, MAX_ITEMS);
  for (let i = 0; i < n; i++) {
    if (!Object.hasOwn(a, i)) {
      let j = i;
      while (j < a.length && !Object.hasOwn(a, j)) j++;
      const holes = j - i;
      out.push(`<${holes} empty item${holes > 1 ? 's' : ''}>`);
      i = j - 1;
      continue;
    }
    out.push(formatValue(ctx, a[i], level));
  }
  if (a.length > MAX_ITEMS) out.push(more(a.length - MAX_ITEMS));
  return out;
}

function typedItems(a) {
  const out = [];
  const n = Math.min(a.length, MAX_ITEMS);
  for (let i = 0; i < n; i++) out.push(typeof a[i] === 'bigint' ? `${a[i]}n` : num(a[i]));
  if (a.length > MAX_ITEMS) out.push(more(a.length - MAX_ITEMS));
  return out;
}

function collection(c, fmt) {
  const out = [];
  for (const entry of c) {
    if (out.length === MAX_ITEMS) {
      out.push(more(c.size - MAX_ITEMS));
      break;
    }
    out.push(fmt(entry));
  }
  return out;
}

function more(n) {
  return `... ${n} more item${n > 1 ? 's' : ''}`;
}

function props(ctx, obj, keys, level) {
  return keys.map((k) => {
    const d = Object.getOwnPropertyDescriptor(obj, k);
    let val;
    if (!d) val = 'undefined';
    else if ('value' in d) val = formatValue(ctx, d.value, level);
    else val = d.get ? (d.set ? '[Getter/Setter]' : '[Getter]') : d.set ? '[Setter]' : 'undefined';
    return `${key(k)}: ${val}`;
  });
}

function ownKeys(v) {
  const symbols = Object.getOwnPropertySymbols(v).filter((s) => Object.prototype.propertyIsEnumerable.call(v, s));
  return [...Object.keys(v), ...symbols];
}

function ctorName(v) {
  for (let o = v; o; o = Object.getPrototypeOf(o)) {
    const d = Object.getOwnPropertyDescriptor(o, 'constructor');
    if (d && typeof d.value === 'function' && d.value.name) return d.value.name;
  }
  return null;
}

function toStringTag(v) {
  try {
    const t = v[Symbol.toStringTag];
    return typeof t === 'string' ? t : '';
  } catch {
    return '';
  }
}

function objectPrefix(v) {
  const name = ctorName(v);
  const tag = toStringTag(v);
  if (name === null) return `[${tag || 'Object'}: null prototype] `;
  if (name === 'Object') return tag && tag !== 'Object' ? `Object [${tag}] ` : '';
  return tag && tag !== name ? `${name} [${tag}] ` : `${name} `;
}

function functionName(f) {
  let src = '';
  try {
    src = Function.prototype.toString.call(f);
  } catch {}
  const name = typeof f.name === 'string' ? f.name : '';
  if (/^class\b/.test(src)) {
    const sup = Object.getPrototypeOf(f);
    const ext = sup && sup !== Function.prototype && sup.name ? ` extends ${sup.name}` : '';
    return `[class ${name || '(anonymous)'}${ext}]`;
  }
  const kind = ctorName(f) ?? 'Function';
  return `[${kind}${name ? `: ${name}` : ' (anonymous)'}]`;
}

function errorText(ctx, err) {
  let stack = '';
  try {
    stack = stackOf(err);
  } catch {}
  if (!stack) {
    let name = 'Error';
    let message = '';
    try {
      name = String(err.name);
      message = String(err.message);
    } catch {}
    return `[${message ? `${name}: ${message}` : name}]`;
  }
  return ctx.indent ? stack.replaceAll('\n', `\n${' '.repeat(ctx.indent)}`) : stack;
}
