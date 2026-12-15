// Saving a room's code on the server (server/relay.mjs keeps it in its database), and choosing the
// copy of the room this page starts from.
//
// The page starts with an empty document and waits for the relay's hello (provider.js). The hello
// says whether this browser's own copy of the room (localStorage, main.js) may come in ("keep"), or
// the room starts again from its saved code ("restore"), or neither: then the page takes the room
// from the others in it or, alone in a room with nothing saved, starts it with the starter code.
// relay.mjs explains why (generations). Until the room's document is here, whole, nobody can type into
// this one; and if the others don't send it, the relay finds out whether they're really there.
//
// After that, the code (each language's text, and the room's language) goes to the relay as text
// whenever it changes: from the browser of whoever typed it, a second and a half later; from the
// others only when no save has come for a while (whoever typed left before saving).

import * as Y from 'yjs';
import { toBase64, fromBase64, toBase64UrlEncoded } from 'lib0/buffer';
import { LANGS, langOf, seed } from './langs.js';
import { LANG_IDS, DEFAULT_LANG, PROTOCOL, GEN_RE, MAX_SV_CHARS, MAX_CODE_CHARS, isLang, codeHash, decodeSv, covers } from './schema.js';

const LOCAL_DELAY = 1500; // after typing here, and between two saves from this browser
const REMOTE_DELAY = 6000; // after someone else's typing with no save since (plus up to 3 s, so not all at once)
const REFRESH = 250; // how soon after a change the save indicator catches up
const REPLY_WAIT = 10_000; // a save with no answer by then is sent again
const DOC_WAIT = 2500; // for the others in the room to send its document, before asking the relay who has it
const RETRY = { behind: 1500, full: 60_000, quota: 300_000 }; // after a save was turned down, by why

/** The code as it is saved: the room's language and each language's text (null: empty, or its starter code). */
export function codeState(doc) {
  const code = {};
  for (const id of LANG_IDS) {
    const text = doc.getText(LANGS[id].key).toString();
    code[id] = text && text !== LANGS[id].template ? text : null;
  }
  return { lang: langOf(doc.getMap('pad')), code };
}

const blank = (st) => LANG_IDS.every((id) => st.code[id] === null);
const tooBig = (st) => LANG_IDS.some((id) => (st.code[id]?.length ?? 0) > MAX_CODE_CHARS);

/**
 * This browser's copy of a room as main.js keeps it in localStorage: "<generation>:<base64 Yjs
 * update>", or just the base64 from before generations (gen null). Null if there's none, or it's broken
 * or empty.
 */
export function parseCopy(text) {
  if (typeof text !== 'string' || !text) return null;
  const gen = text.charAt(12) === ':' && GEN_RE.test(text.slice(0, 12)) ? text.slice(0, 12) : null;
  try {
    const update = fromBase64(gen ? text.slice(13) : text);
    const sv = Y.encodeStateVectorFromUpdate(update);
    return decodeSv(sv).size ? { gen, update, sv } : null;
  } catch {
    return null;
  }
}

export const formatCopy = (gen, doc) => `${gen}:${toBase64(Y.encodeStateAsUpdate(doc))}`;

/**
 * States (onState): '' nothing to save yet (a new room nobody has typed in), 'saved', 'saving',
 * 'offline' (changes, and no connection to save them on), or why the server turned the last save
 * down: 'too-big' (a language's code is over MAX_CODE_CHARS), 'full' (the server's storage is), 'quota'
 * (too many new rooms from this address).
 */
export class RoomSaving {
  /**
   * @param {Y.Doc} doc  empty until the first hello
   * @param {{ copy?: ReturnType<typeof parseCopy>, lang?: string | null, onState?: (state: string) => void, onSettled?: () => void, reload?: () => void }} opts
   *   copy: this browser's copy of the room; lang: the language a room this page starts begins in;
   *   onSettled: the room's document is here
   */
  constructor(doc, { copy = null, lang = null, onState = () => {}, onSettled = () => {}, reload = () => location.reload() } = {}) {
    this.doc = doc;
    this.copy = copy; // null once it's in the document, or can't come in
    this.lang = lang;
    this.onState = onState;
    this.onSettled = onSettled;
    this.reload = reload;
    this.provider = null;
    this.gen = null; // the room's generation, from the first hello on
    this.settled = false; // the document is the room's: all that was saved of it is in here
    this.online = false; // connected, and this connection's hello dealt with
    this.saved = null; // the room's last save as the relay last told it: {svMap, h}
    this.state = '';
    this.changedAt = null; // when the code first differed from what was saved, this round (performance.now())
    this.mine = false; // ...and whether this browser changed it
    this.remoteDelay = REMOTE_DELAY;
    this.lastSent = -Infinity;
    this.sentMine = false;
    this.lastSavedMsg = -Infinity;
    this.waiting = false; // a save is on its way and hasn't been answered
    this.retryAt = 0;
    this.problem = null; // 'too-big' | 'full' | 'quota': why the last save was turned down
    this.timer = null;
    this.timerAt = 0;
    this.docTimer = null; // runs while something of the room isn't here yet (look())

    const onText = (ev) => this.onChange(ev.transaction.local);
    for (const id of LANG_IDS) doc.getText(LANGS[id].key).observe(onText);
    doc.getMap('pad').observe((ev) => ev.keysChanged.has('lang') && this.onChange(ev.transaction.local));
    doc.on('update', () => this.online && !this.settled && this.look());
    window.addEventListener('pagehide', () => this.flush());
  }

  /** @param {import('./provider.js').RelayProvider} provider */
  attach(provider) {
    this.provider = provider;
    provider.on('status', (status) => {
      if (status === 'connected') return; // online once the hello is dealt with
      this.online = false;
      this.waiting = false;
      clearTimeout(this.docTimer);
      this.docTimer = null;
      this.check();
    });
  }

  /** The room is closed for good: nothing more to wait for, or to save. */
  stop() {
    this.online = false;
    for (const timer of [this.timer, this.docTimer]) clearTimeout(timer);
    this.timer = this.docTimer = null;
  }

  /** Has the document anything in it? */
  get begun() {
    return decodeSv(Y.encodeStateVector(this.doc)).size > 0;
  }

  /** Is a document with state vector `sv` the room's, with all that was saved of it? */
  whole(sv = Y.encodeStateVector(this.doc)) {
    const has = decodeSv(sv);
    return !!has?.size && (!this.saved || covers(has, this.saved.svMap));
  }

  /** Query parameters for each connection (provider.js): what this browser brings into the room. */
  params() {
    const have = this.begun ? { gen: this.gen, sv: Y.encodeStateVector(this.doc) } : this.copy;
    if (!have) return { v: PROTOCOL };
    const sv = toBase64UrlEncoded(have.sv);
    return { v: PROTOCOL, local: 1, gen: have.gen, sv: sv.length <= MAX_SV_CHARS ? sv : null };
  }

  /** The relay's hello: true to go on and sync with the room, false when the page reloads instead. */
  onHello(h) {
    this.saved = h.saved ? { svMap: decodeSv(fromBase64(h.saved.sv)) ?? new Map(), h: h.saved.h } : null;
    this.waiting = false;
    const doc = this.doc;
    if (this.begun) {
      // Back after losing the connection. Only a document of the room's generation may go on; the
      // room has started again from its saved code meanwhile otherwise, so start over with it.
      if (!h.keep || h.gen !== this.gen) {
        this.reload();
        return false;
      }
    } else {
      this.gen = h.gen;
      if (!h.keep) this.copy = null;
      if (h.restore) {
        Y.applyUpdate(doc, fromBase64(h.restore), 'restore');
        // The room's language had nothing saved: its starter code (nobody else is here yet).
        const lang = langOf(doc.getMap('pad'));
        if (doc.getText(LANGS[lang].key).length === 0) seed(doc, lang);
      } else if (h.peers.length === 0 && !h.saved && !this.copy) {
        // A new room, or one nobody saved anything in and nobody is in: this page starts it.
        for (const id of LANG_IDS) seed(doc, id);
        doc.getMap('pad').set('lang', isLang(this.lang) ? this.lang : DEFAULT_LANG);
      }
      // Otherwise the room is in this browser's copy, or the others in it send it (look()).
    }
    this.online = true;
    this.look();
    this.check();
    return true;
  }

  /**
   * Is all of the room here now? Asked at each hello, and at what the others send until it is. If they
   * don't send it, the relay asks them who has it, and with nobody there who does, it sends everyone to
   * connect again (relay.mjs, "Nobody answers").
   */
  look() {
    // The copy goes in if it has all that was saved, or else on top of what the others sent.
    if (this.copy && (this.whole(this.copy.sv) || this.whole())) {
      const { update } = this.copy;
      this.copy = null;
      this.mine = true; // what it has that wasn't saved (edits made just before it left) is this browser's to save
      Y.applyUpdate(this.doc, update, 'local');
    }
    if (!this.whole()) return void (this.docTimer ??= setTimeout(() => this.ask(), DOC_WAIT));
    clearTimeout(this.docTimer);
    this.docTimer = null;
    if (this.settled) return;
    this.settled = true;
    this.onSettled();
    this.check();
  }

  /** Has anyone in the room got what this page hasn't? The relay finds out. */
  ask() {
    clearTimeout(this.docTimer);
    this.docTimer = null;
    if (!this.online) return; // the next hello looks again
    if (!this.whole()) this.provider.sendControl({ t: 'nodoc' });
    this.look();
  }

  /** Every relay message (provider.js). */
  onControl(msg) {
    if (msg.t === 'saved') {
      this.saved = { svMap: decodeSv(fromBase64(String(msg.sv))) ?? new Map(), h: msg.h };
      this.lastSavedMsg = performance.now();
      this.waiting = false;
      this.problem = null;
      this.retryAt = 0;
      this.check();
    } else if (msg.t === 'unsaved') {
      this.waiting = false;
      this.mine ||= this.sentMine;
      if (msg.why === 'too-big' || msg.why === 'full' || msg.why === 'quota') this.problem = msg.why;
      else if (msg.why !== 'behind') console.warn('interview-pad: the server turned a save down:', msg.why);
      this.retryAt = performance.now() + (RETRY[msg.why] ?? 30_000);
      this.check();
    } else if (msg.t === 'who') {
      // Somebody in the room has no document: this page has it, so they needn't start over.
      if (this.settled && this.whole()) this.provider.sendControl({ t: 'have' });
    } else if (msg.t === 'leave') {
      if (!this.whole()) this.ask(); // whoever was sending it may have just gone
    }
  }

  onChange(local) {
    if (!this.settled) return; // the room coming in isn't a change
    const now = performance.now();
    if (this.changedAt == null) {
      this.changedAt = now;
      this.remoteDelay = REMOTE_DELAY + Math.random() * 3000;
    }
    if (local) this.mine = true;
    if (this.problem === 'too-big') this.problem = null;
    this.arm(now + REFRESH);
  }

  arm(at) {
    if (this.timer && this.timerAt <= at) return;
    clearTimeout(this.timer);
    this.timerAt = at;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.check();
    }, Math.max(0, at - performance.now()));
  }

  show(state) {
    if (state === this.state) return;
    this.state = state;
    this.onState(state);
  }

  /** Bring the indicator up to date, and save if it's time to. */
  check() {
    clearTimeout(this.timer);
    this.timer = null;
    if (!this.settled) return;
    const st = codeState(this.doc);
    if (this.saved ? codeHash(st) === this.saved.h : blank(st)) {
      this.changedAt = null;
      this.mine = false;
      this.problem = null;
      return this.show(this.saved ? 'saved' : '');
    }
    const now = performance.now();
    if (this.changedAt == null) {
      this.changedAt = now;
      this.remoteDelay = REMOTE_DELAY + Math.random() * 3000;
    }
    if (!this.online) return this.show('offline');
    if (tooBig(st)) {
      this.problem = 'too-big';
      return this.show('too-big'); // until the code changes
    }
    this.show(this.problem || 'saving');
    if (this.waiting && now >= this.lastSent + REPLY_WAIT) this.waiting = false;
    const due = Math.max(
      this.mine ? this.changedAt + LOCAL_DELAY : Math.max(this.changedAt, this.lastSavedMsg) + this.remoteDelay,
      this.lastSent + (this.waiting ? REPLY_WAIT : LOCAL_DELAY),
      this.retryAt,
    );
    if (due > now) return this.arm(due);
    // Saves only move forward (relay.mjs): first get everything the last save had.
    const sv = Y.encodeStateVector(this.doc);
    if (this.saved && !covers(decodeSv(sv), this.saved.svMap)) return this.arm(now + 1000);
    if (!this.send(st, sv)) return this.show('offline');
    this.waiting = true;
    this.lastSent = now;
    this.sentMine = this.mine;
    this.mine = false;
    this.changedAt = null; // changes from here on are the next save's
    this.arm(now + REPLY_WAIT);
  }

  send(st, sv) {
    return !!this.provider?.sendControl({ t: 'save', gen: this.gen, sv: toBase64(sv), lang: st.lang, code: st.code });
  }

  /** The page is going away: send what isn't saved yet now rather than in a moment. */
  flush() {
    if (!this.settled || !this.online || this.problem) return;
    const st = codeState(this.doc);
    if (this.saved ? codeHash(st) === this.saved.h : blank(st)) return;
    const sv = Y.encodeStateVector(this.doc);
    if (tooBig(st) || (this.saved && !covers(decodeSv(sv), this.saved.svMap))) return;
    this.send(st, sv);
  }
}
