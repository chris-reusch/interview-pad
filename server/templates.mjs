// Templates anyone can make on the site (/t/<id>): starter code in any of the three languages, and the
// language a room made from one starts in. There are no accounts, so a template lives at its own
// secret link, like a room: the server keeps it under the SHA-256 of the id in that link (store.mjs,
// link_templates), and anyone who has the link can open it, change it, delete it, or start a room from
// it. Starting a room copies the template's code into a new room, whose link doesn't lead back to the
// template, so an interviewer sends candidates the room's link and keeps the template's to themselves.
// Nothing lists templates, except the private page (admin.mjs).
//
// Saves are whole: a page sends the name, language and code with the number of the save it started
// from (rev). A save from an older one is turned down ('conflict'), so two tabs can't overwrite each
// other without noticing.
//
// A room made from a template closes by itself after a while (two hours unless its maker picks
// otherwise, startRoom), so a candidate's link stops working without anyone having to remember.
//
// Limits: MAX_CODE_CHARS per language and MAX_TEMPLATE_NAME characters of name; the bytes count toward
// the store's cap (relay.used, maxBytes); per client address, newPerHour new templates and saves at
// savesPerSec (savesBurst in a row); a room started from a template counts as a new room for the
// address (relay.quota). A template nobody opens, saves or uses for ttlDays is deleted.

import crypto from 'node:crypto';
import { LANG_IDS, DEFAULT_LANG, MAX_CODE_CHARS, CLOSE_AFTER_MIN, DEFAULT_CLOSE_AFTER_MIN, isLang } from '../web/src/schema.js';
import { roomKey, linkTemplateBytes } from './store.mjs';
import { Bucket } from './relay.mjs';

const ALPHABET = 'abcdefghijkmnpqrstuvwxyz23456789'; // as room ids: no 0/o, 1/l
/** A template's id: 16 of those characters (80 bits), made by the server. */
export const TEMPLATE_ID_RE = /^[a-km-np-z2-9]{16}$/;
export const MAX_TEMPLATE_NAME = 100;
const DAY = 86_400_000;

export const TEMPLATE_DEFAULTS = {
  newPerHour: 20,
  savesPerSec: 1,
  savesBurst: 30,
  ttlDays: 365,
};

/** Why a request was turned down; `why` is what the page is told. */
export class TemplateError extends Error {
  constructor(why, extra = {}) {
    super(why);
    this.why = why;
    this.extra = extra;
  }
}

/** A template as a page sends it: { name, lang, code: { python, javascript, rust } }, checked and tidied. */
export function cleanTemplate(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new TemplateError('bad');
  const { name = '', lang = DEFAULT_LANG, code = {} } = body;
  if (typeof name !== 'string' || !isLang(lang) || !code || typeof code !== 'object' || Array.isArray(code)) throw new TemplateError('bad');
  const out = { name: name.replace(/[\s\x00-\x1f\x7f]+/g, ' ').trim().slice(0, MAX_TEMPLATE_NAME), lang, code: {} };
  for (const l of LANG_IDS) {
    const c = code[l] ?? null;
    if (c !== null && typeof c !== 'string') throw new TemplateError('bad');
    if (c && c.length > MAX_CODE_CHARS) throw new TemplateError('too-big');
    out.code[l] = c ? c.replace(/\r\n?/g, '\n') : null;
  }
  return out;
}

export class LinkTemplates {
  /** @param {import('./relay.mjs').Relay} relay  its store, byte count (used, maxBytes), new-room quota and createRoom */
  constructor(relay, opts = {}) {
    this.relay = relay;
    this.o = { ...TEMPLATE_DEFAULTS, ...opts };
    this.made = new Map(); // client address -> Bucket of new templates
    this.saves = new Map(); // client address -> Bucket of saves
  }

  get store() {
    return this.relay.store;
  }

  take(map, ip, rate, burst) {
    let b = map.get(ip);
    if (!b) map.set(ip, (b = new Bucket(rate, burst)));
    return b.take(1);
  }

  /** Room for `grow` more bytes under the store's cap? (Counts them if so.) */
  fits(grow) {
    if (grow > 0 && this.relay.used + grow > this.relay.o.maxBytes) return false;
    this.relay.used += grow;
    return true;
  }

  /** A new template; returns its id (the secret part of its link) and rev 1. */
  make(ip, body) {
    const t = cleanTemplate(body);
    if (!this.take(this.made, ip, this.o.newPerHour / 3600, this.o.newPerHour)) throw new TemplateError('quota');
    let id;
    do id = Array.from(crypto.randomBytes(16), (b) => ALPHABET[b & 31]).join('');
    while (this.store.linkTemplate(roomKey(id)));
    const now = Date.now();
    const row = { id: roomKey(id), ...t, rev: 1, made: now, at: now };
    if (!this.fits(linkTemplateBytes(row))) throw new TemplateError('full');
    this.store.putLinkTemplate(row);
    return { id, rev: 1 };
  }

  /** The template at link id `id`, or null. Opening it counts as using it (written at most daily). */
  get(id) {
    if (!TEMPLATE_ID_RE.test(id)) return null;
    const t = this.store.linkTemplate(roomKey(id));
    if (!t) return null;
    const now = Date.now();
    if (now - t.at > DAY) this.store.touchLinkTemplate(t.id, now);
    return { name: t.name, lang: t.lang, code: t.code, rev: t.rev, made: t.made };
  }

  /** Save the whole template; body.rev is the save the page started from. Returns the new rev. */
  save(ip, id, body) {
    const t = cleanTemplate(body);
    const old = TEMPLATE_ID_RE.test(id) ? this.store.linkTemplate(roomKey(id)) : null;
    if (!old) throw new TemplateError('gone');
    if (body.rev !== old.rev) throw new TemplateError('conflict', { rev: old.rev });
    if (!this.take(this.saves, ip, this.o.savesPerSec, this.o.savesBurst)) throw new TemplateError('rate');
    const row = { ...old, ...t, rev: old.rev + 1, at: Date.now() };
    if (!this.fits(linkTemplateBytes(row) - linkTemplateBytes(old))) throw new TemplateError('full');
    this.store.putLinkTemplate(row);
    return { rev: row.rev };
  }

  remove(id) {
    return TEMPLATE_ID_RE.test(id) && this.removeKey(roomKey(id));
  }

  /** Delete by the hash of its link (the private page knows templates only by that). */
  removeKey(key) {
    const t = this.store.linkTemplate(key);
    if (!t) return false;
    this.store.deleteLinkTemplate(key);
    this.relay.used -= linkTemplateBytes(t);
    return true;
  }

  /**
   * A new room with the template's code (saved, so the first browser in gets it), which closes by
   * itself body.closeAfter minutes from now (one of CLOSE_AFTER_MIN; 0: it doesn't; unset:
   * DEFAULT_CLOSE_AFTER_MIN). Returns { room, key, closes }: the room's id, the key that closes it and
   * reads its code once it's closed (relay.mjs), and when it closes by itself (null: never).
   */
  startRoom(ip, id, body = null) {
    const after = body?.closeAfter ?? DEFAULT_CLOSE_AFTER_MIN;
    if ((body !== null && (typeof body !== 'object' || Array.isArray(body))) || (after !== 0 && !CLOSE_AFTER_MIN.includes(after))) throw new TemplateError('bad');
    const t = TEMPLATE_ID_RE.test(id) ? this.store.linkTemplate(roomKey(id)) : null;
    if (!t) throw new TemplateError('gone');
    if (!this.relay.quota(ip)) throw new TemplateError('quota');
    let made;
    try {
      made = this.relay.createRoom({ lang: t.lang, code: t.code, closes: after ? Date.now() + after * 60_000 : null });
    } catch (err) {
      throw new TemplateError(err.message === 'full' || err.message === 'too-big' ? err.message : 'error');
    }
    this.store.touchLinkTemplate(t.id, Date.now());
    return { room: made.id, key: made.key, closes: made.closes };
  }

  /** Delete the templates nobody has opened, saved or used for ttlDays. Returns how many went. */
  expire(now = Date.now()) {
    const n = this.store.expireLinkTemplates(now - this.o.ttlDays * DAY);
    if (n) this.relay.used = this.store.stats().bytes;
    return n;
  }

  /** Forget addresses that are back to a full allowance (hourly). */
  sweep() {
    for (const map of [this.made, this.saves]) for (const [ip, b] of map) if (b.refill() >= b.burst) map.delete(ip);
  }
}
