// What the page and the server both need to know about a room's document. The server saves each
// room's code (server/store.mjs); when a room starts again from what was saved, the server builds the
// document it starts from (restoreUpdate) and tells the browsers which "generation" of the room they
// are in (relay.mjs explains generations).
//
// In the document, the Y.Map 'pad' holds the room's language (key 'lang') and each language's code is
// its own Y.Text, named in CODE_KEYS. Everything else in it (stdin, run requests, console output) is
// never saved.

import * as Y from 'yjs';
import { digest as sha256 } from 'lib0/hash/sha256';

export const LANG_IDS = ['python', 'javascript', 'rust', 'cpp'];
export const DEFAULT_LANG = 'python';
export const CODE_KEYS = { python: 'code.py', javascript: 'code.js', rust: 'code.rs', cpp: 'code.cpp' };
export const isLang = (id) => typeof id === 'string' && Object.hasOwn(CODE_KEYS, id);

/** Protocol version: the server turns away pages that speak an older one (they must reload). 3: rooms can
 * be closed (4010). 4: rooms can close by themselves (hello.closes, {"t":"closes"}). 5: C++ (a room's
 * language may be 'cpp', and its code has a code.cpp). 6: a page the others don't send the document to says
 * so ({"t":"nodoc"}), and the server asks who has it ({"t":"who"}, {"t":"have"}). */
export const PROTOCOL = 6;

/** A room made from a template closes by itself after one of these many minutes (0: it doesn't). */
export const CLOSE_AFTER_MIN = [30, 60, 120, 240, 480, 1440];
export const DEFAULT_CLOSE_AFTER_MIN = 120;
/** "More time": what each press adds, and how far ahead a room's closing time may go. */
export const ADD_TIME_MIN = 30;
export const MAX_AHEAD_MIN = 1440;
/** A generation id: 12 characters, like a room id. */
export const GEN_RE = /^[a-z0-9]{12}$/;
/** The longest state vector (base64url) a page puts in the address it connects to; one longer than
 * that (a room hundreds of people typed in) isn't sent, and the room starts again from its saved code. */
export const MAX_SV_CHARS = 6000;
/** Per language, the most code a room may have: the code editor stops there, and the server saves no more.
 * About 1,500 lines; interview code is rarely a tenth of it. */
export const MAX_CODE_CHARS = 50_000;

/** A room's name, which its maker gives it and everyone in the room sees, has at most this many characters. */
export const MAX_TITLE = 80;

/**
 * A room's name as it's kept and shown: one line, trimmed, at most MAX_TITLE characters ('' is no name).
 * Control characters and halves of characters go, and so do the marks that make text run the other way:
 * they would turn around what's next to the name, too.
 */
export const cleanTitle = (s) =>
  [...String(s ?? '').slice(0, 10 * MAX_TITLE).replace(/[\s\p{Cc}\p{Cs}\u202a-\u202e\u2066-\u2069]+/gu, ' ').trim()].slice(0, MAX_TITLE).join('').trimEnd();

/** Room ids, room keys and template ids are made of these 32 characters (no 0/o, 1/l). */
export const ID_ALPHABET = 'abcdefghijkmnpqrstuvwxyz23456789';
/** A room's key: 24 of those characters (120 bits). Whoever has it may close the room (relay.mjs). */
export const ROOM_KEY_RE = /^[a-km-np-z2-9]{24}$/;

/**
 * The room a key belongs to. A room made with a key takes its id (12 characters, 60 bits, like any
 * room id) from the key's SHA-256, so the key proves who made the room and the server keeps nothing
 * for it; the id doesn't give the key away.
 */
export function roomOfKey(key) {
  const h = sha256(new TextEncoder().encode(`interview-pad room key\n${key}`));
  return Array.from(h.subarray(0, 12), (b) => ID_ALPHABET[b & 31]).join('');
}

/** 32-bit FNV-1a, for made-up Yjs client ids (never 0). */
export function fnv1a(s) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0 || 1;
}

/** 53-bit string hash (cyrb53): says whether two browsers hold the same code, without sending it. */
function cyrb53(str) {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507);
  h1 ^= Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507);
  h2 ^= Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return 4294967296 * (2097151 & h2) + (h1 >>> 0);
}

/**
 * The saved form of a room's code: its language, and each language's code as text. null stands for a
 * language nobody has typed in (still its starter code, or empty). Same on both sides, so its hash is.
 */
export const codeHash = ({ lang, code }) => cyrb53(JSON.stringify([lang, ...LANG_IDS.map((id) => code[id] ?? null)])).toString(36);

/** Decode a Yjs state vector (client id -> clock); null if it isn't one. */
export function decodeSv(bytes) {
  try {
    return Y.decodeStateVector(bytes);
  } catch {
    return null;
  }
}

/** Has a document with state vector `sv` seen everything one with `base` has? (Both decoded.) */
export function covers(sv, base) {
  for (const [client, clock] of base) if ((sv.get(client) ?? 0) < clock) return false;
  return true;
}

/**
 * The update a room starts from when it starts again from its saved code: each language's code that
 * isn't null, and the language. A made-up client whose id comes from the generation builds it, so it
 * is the same bytes whoever builds it for that generation. Returns the update and its state vector.
 */
export function restoreUpdate(gen, { lang, code }) {
  const d = new Y.Doc();
  d.clientID = fnv1a(`restore\n${gen}`);
  d.transact(() => {
    for (const id of LANG_IDS) if (typeof code[id] === 'string' && code[id]) d.getText(CODE_KEYS[id]).insert(0, code[id]);
    d.getMap('pad').set('lang', isLang(lang) ? lang : DEFAULT_LANG);
  });
  const update = Y.encodeStateAsUpdate(d);
  const sv = Y.encodeStateVector(d);
  d.destroy();
  return { update, sv };
}
