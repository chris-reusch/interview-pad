// What the pages share: small DOM helpers, localStorage, the toast, this browser's list of rooms, and
// the keys to the rooms it made (a key closes its room and reads its code once it's closed, relay.mjs).

import { ROOM_KEY_RE, roomOfKey } from './schema.js';

export const $ = (id) => document.getElementById(id);
export const MOD = /Mac|iPhone|iPad|iPod/.test(navigator.userAgentData?.platform || navigator.platform || '') ? '⌘' : 'Ctrl';
const KEEP_ROOMS = 20; // rooms whose documents this browser keeps
const KEEP_KEYS = 200; // keys to rooms this browser made: the newest this many

export const store = {
  get(k) {
    try {
      return localStorage.getItem(k);
    } catch {
      return null;
    }
  },
  set(k, v) {
    try {
      localStorage.setItem(k, v);
      return true;
    } catch {
      return false;
    }
  },
  del(k) {
    try {
      localStorage.removeItem(k);
    } catch {}
  },
};

export function cleanName(s) {
  return String(s ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 40);
}

export function randomId(n) {
  const alphabet = 'abcdefghijkmnpqrstuvwxyz23456789'; // 32 symbols, no 0/o, 1/l
  return Array.from(crypto.getRandomValues(new Uint8Array(n)), (b) => alphabet[b & 31]).join('');
}

/** Tiny DOM builder. Text always goes in as text nodes. */
export function el(tag, props = {}, ...children) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v == null || v === false) continue;
    if (k === 'class') e.className = v;
    else if (k === 'style') for (const [p, val] of Object.entries(v)) e.style.setProperty(p, val);
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else e.setAttribute(k, v === true ? '' : v);
  }
  e.append(...children.filter((c) => c != null && c !== false));
  return e;
}

let toastTimer = null;
export function toast(msg) {
  const t = $('toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), 2400);
}

export function hideToast() {
  clearTimeout(toastTimer);
  $('toast').hidden = true;
}

export function recentRooms() {
  try {
    const list = JSON.parse(store.get('ip:rooms') || '[]');
    return Array.isArray(list) ? list.filter((x) => x && typeof x.r === 'string') : [];
  } catch {
    return [];
  }
}

/**
 * Put a room at the top of this browser's list, with its name (`title`; left out: the one the list has),
 * and forget the ones that fall off the end.
 */
export function remember(room, title = recentRooms().find((x) => x.r === room)?.n) {
  const list = [{ r: room, t: Date.now(), ...(title ? { n: title } : {}) }, ...recentRooms().filter((x) => x.r !== room)];
  for (const old of list.slice(KEEP_ROOMS)) {
    store.del(`ip:doc:${old.r}`);
    store.del(`ip:host:${old.r}`);
  }
  store.set('ip:rooms', JSON.stringify(list.slice(0, KEEP_ROOMS)));
}

/**
 * Change what this browser's lists say of room `room`: the recent rooms, and on the template pages the rooms
 * made from each (template-page.js). `edit` gives the room's new entry, or null to take it out.
 */
function editEntries(room, edit) {
  const lists = ['ip:rooms'];
  try {
    for (let i = 0; i < localStorage.length; i++) if (localStorage.key(i).startsWith('ip:tplrooms:')) lists.push(localStorage.key(i));
  } catch {}
  for (const k of lists) {
    try {
      const list = JSON.parse(store.get(k) || '[]');
      if (!Array.isArray(list) || !list.some((x) => x?.r === room)) continue;
      store.set(k, JSON.stringify(list.map((x) => (x?.r === room ? edit(x) : x)).filter(Boolean)));
    } catch {}
  }
}

/** Room `room` is called `title` now ('': it has no name), in this browser's lists too. */
export function noteTitle(room, title) {
  editEntries(room, ({ n, ...rest }) => (title ? { ...rest, n: title } : rest));
}

/** Why a room didn't get its name: `r` is the server's answer, with its { error } in `body`, or null when it can't be reached. */
export const titleError = (r) =>
  !r ? 'Can’t reach the server. Try again in a moment.'
  : r.body?.error === 'quota' ? 'Too many rooms named from your network in the last hour. Try again later.'
  : r.body?.error === 'gone' ? 'This room is closed.'
  : 'The name wasn’t saved. Try again in a moment.';

/** This browser's keys to the rooms it made: { room: { k: key, t: when } }. */
function roomKeys() {
  try {
    const o = JSON.parse(store.get('ip:keys') || '{}');
    return o && typeof o === 'object' && !Array.isArray(o) ? o : {};
  } catch {
    return {};
  }
}

/** The key to room `room`, if this browser made the room (or opened it with its key), else null. */
export function keyOf(room) {
  const k = roomKeys()[room]?.k;
  return typeof k === 'string' && ROOM_KEY_RE.test(k) && roomOfKey(k) === room ? k : null;
}

/** Keep the key to a room. */
export function keepKey(room, key) {
  const all = Object.entries({ ...roomKeys(), [room]: { k: key, t: Date.now() } });
  all.sort((a, b) => (Number(b[1]?.t) || 0) - (Number(a[1]?.t) || 0));
  store.set('ip:keys', JSON.stringify(Object.fromEntries(all.slice(0, KEEP_KEYS))));
}

/**
 * Room `room` was closed. With `keep` (this browser has the room's key, which still reads the room's
 * code) everything stays, and the room is marked closed in this browser's list; otherwise this browser
 * forgets all it keeps of the room.
 */
export function forgetRoom(room, { keep = false } = {}) {
  if (keep) {
    store.set('ip:rooms', JSON.stringify(recentRooms().map((x) => (x.r === room ? { ...x, c: x.c || Date.now() } : x))));
    return;
  }
  store.del(`ip:doc:${room}`);
  store.del(`ip:host:${room}`);
  editEntries(room, () => null);
  const keys = roomKeys();
  if (keys[room]) {
    delete keys[room];
    store.set('ip:keys', JSON.stringify(keys));
  }
}

/** "3:45 PM", or "Dec 15, 9:00 AM" when it isn't today. */
export function clockTime(t) {
  const d = new Date(t);
  const today = d.toDateString() === new Date().toDateString();
  return d.toLocaleString(undefined, today ? { hour: 'numeric', minute: '2-digit' } : { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

/** "2 hours", for a number of minutes (CLOSE_AFTER_MIN). */
export const minutesLabel = (m) => (m === 1440 ? '1 day' : m % 60 ? `${m} minutes` : m === 60 ? '1 hour' : `${m / 60} hours`);

export function ago(t) {
  const s = Math.max(0, (Date.now() - t) / 1000);
  if (s < 90) return 'just now';
  if (s < 5400) return `${Math.round(s / 60)} min ago`;
  if (s < 129600) return `${Math.round(s / 3600)} h ago`;
  return new Date(t).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}
