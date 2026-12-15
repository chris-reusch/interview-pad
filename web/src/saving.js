// Saving a room's code on the server (server/relay.mjs keeps it in its database), and choosing the
// copy of the room this page starts from.
//
// The page starts with an empty document and waits for the relay's hello (provider.js). The hello
// says whether this browser's own copy of the room (localStorage, main.js) may come in ("keep"), or
// the room starts again from its saved code ("restore"), or neither: then the page takes the room
// from the others in it or, alone in a room with nothing saved, starts it with the starter code.
// relay.mjs explains why (generations).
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
 * update>", or just the base64 from before generations (gen null). Null if there's none or it's broken.
 */
export function parseCopy(text) {
  if (typeof text !== 'string' || !text) return null;
  const gen = text.charAt(12) === ':' && GEN_RE.test(text.slice(0, 12)) ? text.slice(0, 12) : null;
  try {
    const update = fromBase64(gen ? text.slice(13) : text);
    return { gen, update, sv: Y.encodeStateVectorFromUpdate(update) };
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
   * @param {{ copy?: ReturnType<typeof parseCopy>, lang?: string | null, onState?: (state: string) => void, reload?: () => void }} opts
   *   copy: this browser's copy of the room; lang: the language a room this page starts begins in
   */
  constructor(doc, { copy = null, lang = null, onState = () => {}, reload = () => location.reload() } = {}) {
    this.doc = doc;
    this.copy = copy;
    this.lang = lang;
    this.onState = onState;
    this.reload = reload;
    this.provider = null;
    this.gen = null; // the room's generation, from the first hello on
    this.settled = false; // the first hello has been dealt with: the document is the room's now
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
    this.joinedAt = null; // set while the others in the room are still sending it (nothing to show yet)

    const onText = (ev) => this.onChange(ev.transaction.local);
    for (const id of LANG_IDS) doc.getText(LANGS[id].key).observe(onText);
    doc.getMap('pad').observe((ev) => ev.keysChanged.has('lang') && this.onChange(ev.transaction.local));
    window.addEventListener('pagehide', () => this.flush());
  }

  /** @param {import('./provider.js').RelayProvider} provider */
  attach(provider) {
    this.provider = provider;
    provider.on('status', (status) => {
      if (status === 'connected') return; // online once the hello is dealt with
      this.online = false;
      this.waiting = false;
      this.check();
    });
  }

  /** Query parameters for each connection (provider.js): what this browser brings into the room. */
  params() {
    const have = this.settled ? { gen: this.gen, sv: Y.encodeStateVector(this.doc) } : this.copy;
    if (!have) return { v: PROTOCOL };
    const sv = toBase64UrlEncoded(have.sv);
    return { v: PROTOCOL, local: 1, gen: have.gen, sv: sv.length <= MAX_SV_CHARS ? sv : null };
  }

  /** The relay's hello: true to go on and sync with the room, false when the page reloads instead. */
  onHello(h, first) {
    this.saved = h.saved ? { svMap: decodeSv(fromBase64(h.saved.sv)) ?? new Map(), h: h.saved.h } : null;
    this.waiting = false;
    if (!first) {
      // Back after losing the connection. Only a document of the room's generation may go on; the
      // room has started again from its saved code meanwhile otherwise, so start over with it.
      if (!h.keep || h.gen !== this.gen) {
        this.reload();
        return false;
      }
      this.online = true;
      this.check();
      return true;
    }
    const doc = this.doc;
    this.gen = h.gen;
    if (h.keep && this.copy) {
      Y.applyUpdate(doc, this.copy.update, 'local');
      this.mine = true; // what it has that wasn't saved (edits made just before it left) is this browser's to save
    } else if (h.restore) {
      Y.applyUpdate(doc, fromBase64(h.restore), 'restore');
      // The room's language had nothing saved: its starter code (nobody else is here yet).
      const lang = langOf(doc.getMap('pad'));
      if (doc.getText(LANGS[lang].key).length === 0) seed(doc, lang);
    } else if (h.peers.length === 0 && !h.saved) {
      // A new room, or one nobody saved anything in and nobody is in: this page starts it.
      for (const id of LANG_IDS) seed(doc, id);
      doc.getMap('pad').set('lang', isLang(this.lang) ? this.lang : DEFAULT_LANG);
    } else {
      this.joinedAt = performance.now(); // the others in the room fill this document in
    }
    this.copy = null;
    this.settled = true;
    this.online = true;
    this.check();
    return true;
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
    }
  }

  onChange(local) {
    if (!this.settled) return; // what the hello brought in isn't a change
    if (!local) this.joinedAt = null;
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
    // Just joined: the room's document is on its way from the others (a moment, usually).
    if (this.joinedAt != null && performance.now() < this.joinedAt + 3000) return this.arm(this.joinedAt + 3000);
    this.joinedAt = null;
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
