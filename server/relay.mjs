// The room relay. Every binary frame a peer sends goes, unchanged, to the other peers in its room,
// prefixed with the sender's 4-byte peer id (big-endian). The relay never looks inside those frames
// (they are Yjs sync and awareness messages, see web/src/provider.js) and keeps no document.
//
// It does keep each room's code. The browsers send it as text ("save" below) and the relay writes it
// to the store (store.mjs) under a hash of the room id, so a room outlives everyone leaving it.
//
// Generations. Each browser also keeps its own copy of a room's document (localStorage), and Yjs
// merges any two copies of a document. Two copies that were each rebuilt from the saved text on their
// own would merge into the code twice over. So whenever a room starts again from its saved code, it
// gets a new generation id, and a browser may bring its copy into the room only if that copy is of
// the room's current generation; otherwise it starts empty and takes what the others have. The first
// browser into an empty room decides: if its copy is of the saved generation and has everything that
// was saved (the state vector it connects with covers the saved one), the room goes on with it
// ("keep"); otherwise the relay starts a new generation from the saved code and sends it the document
// to start from ("restore"). The relay decides as each browser connects, so two arriving together
// can't both decide. A room with nothing saved also takes copies from pages older than generations:
// those never started from saved code, so they can't hold it twice.
//
// Saves only move forward: each save carries the saver's Yjs state vector, and the relay takes it
// only if that copy has seen everything the last save had ("behind" otherwise; the browser tries
// again once it has caught up). So a slow browser can't put back older code.
//
// Nobody answers. Whoever joins a room with others in it gets the document from them. But they may be
// gone without a goodbye (a laptop shut, a network lost: the heartbeat takes up to a minute to notice),
// or their page is asleep while the browser still answers pings. So a page that was sent nothing says
// so ("nodoc"), and the relay asks the others who has the document ("who"). If nobody does ("have"), it
// sends everyone away to connect again (close code 4011): the first one back opens the room like any
// empty one.
//
// Closing. Whoever made a room has its key (schema.js, roomOfKey: the room's id is made from the key's
// hash, so the key proves it with nothing stored), and with it may close the room for good after the
// interview (POST /api/rooms/close, server.mjs; the private page can close any room). Everyone in the
// room is sent away with close code 4010, and the store remembers the room as closed, so its link opens
// nothing from then on: a browser connecting to it gets 4010 straight away, and its page forgets its
// own copy of the room. The room's saved code is kept, sealed so that only the room's key reads it
// (seal.mjs; POST /api/rooms/code), for whoever made the room. The seal needs the public half of the key
// pair made from the key: closing with the key brings it, and rooms the server made (createRoom) keep it
// in the store. A room with neither (closed on the private page, and made in a browser) has its code
// deleted.
//
// Closing by itself. A room made from a template closes when its time is up (createRoom's closes; the
// relay looks every heartbeat), just as if its maker had closed it. Its people are told when that is
// (hello's closes, and {"t":"closes"} when its maker adds time: POST /api/rooms/time).
//
// Its title. Whoever has the room's key may give it a name, which everyone in the room sees (hello's title,
// and {"t":"title"} when it changes: POST /api/rooms/title). The store keeps it under the room's hash, and it's
// sealed with the code when the room closes. (The private page has names of its own for rooms, which only it sees.)
//
// Server -> client text frames are JSON:
//   {"t":"hello","id":<your peer id>,"peers":[<ids already in the room>],"max":<room size cap>,
//    "gen":<generation>,"keep":<bring your copy?>,"saved":{"sv":<b64>,"h":<hash>}|null,
//    "closes":<when the room closes by itself (ms since 1970)>|null, "title":<the room's name, or "">,
//    "restore":<b64 Yjs update>}           restore only for the first one into a room starting again
//   {"t":"closes","at":<ms since 1970>|null}   the room's closing time changed
//   {"t":"title","title":<text>}   the room's name changed ("": it has none now)
//   {"t":"join","id":<id>}    someone arrived
//   {"t":"leave","id":<id>}   someone left (their socket closed)
//   {"t":"saved","sv":<b64>,"h":<hash>}   the room's code was saved (to everyone, the saver included)
//   {"t":"unsaved","why":"behind"|"too-big"|"full"|"quota"|"gen"|"bad"}   your save was turned down
//   {"t":"who"}   do you have the room's document, all that's saved of it? Then say "have"
// Client -> server text frames are JSON too:
//   {"t":"save","gen":..,"sv":<b64 state vector>,"lang":..,"code":{"python":<text|null>,...}}
//   {"t":"nodoc"}   the others were to send me the document, and it hasn't come
//   {"t":"have"}    the answer to "who"
// A browser connects to /ws/<room>?v=<PROTOCOL>&local=1&gen=<generation>&sv=<b64 state vector> when
// it has a copy of the room (local, gen and sv say about that copy), or ?v=<PROTOCOL> when it hasn't.

import crypto from 'node:crypto';
import { LANG_IDS, DEFAULT_LANG, isLang, GEN_RE, MAX_CODE_CHARS, ID_ALPHABET, codeHash, decodeSv, covers, restoreUpdate, roomOfKey } from '../web/src/schema.js';
import { MemoryStore, roomKey, rowBytes, titleBytes } from './store.mjs';
import { seal, sealKey } from './seal.mjs';

export const CLOSE = {
  ROOM_FULL: 4001, // the room already has maxPeersPerRoom people in it
  SERVER_BUSY: 4002, // too many rooms or connections on this server, or its storage didn't answer
  PROTOCOL: 4003, // a client sent something it shouldn't
  RATE_LIMIT: 4008, // a client sent too many frames or bytes
  OUTDATED: 4009, // the page is older than the server: it should reload
  ROOM_CLOSED: 4010, // the room was closed for good (closeKey): there's nothing to come back to
  AGAIN: 4011, // nobody in the room has its document (ask): connect again
};

export const DEFAULTS = {
  maxPeersPerRoom: 8,
  maxRooms: 1000,
  maxConnections: 2000,
  // Per connection. Typing is ~2 frames per keystroke (edit + cursor); dragging a selection can send
  // ~60 cursor updates a second, and the host streams program output at <= 20 frames a second.
  msgsPerSec: 200,
  msgBurst: 1000,
  bytesPerSec: 512 * 1024,
  byteBurst: 8 * 1024 * 1024, // the first sync of a big document arrives in one frame
  // Per client address, all its connections together: one address can't keep the server busy
  // relaying (each frame goes out to everyone else in the room).
  ipBytesPerSec: 1024 * 1024,
  ipByteBurst: 16 * 1024 * 1024,
  maxBuffered: 8 * 1024 * 1024, // a peer whose send buffer grows past this is too slow: drop it
  heartbeatMs: 30_000, // ping every 30 s; a peer that missed the previous ping is dropped
  answerMs: 2500, // how long the others have to say that they have the room's document (ask())
  maxCodeChars: MAX_CODE_CHARS, // per language, as in the editor
  maxBytes: 64 * 1024 * 1024, // the whole store; when full, saves that would grow it are turned down
  ttlDays: 90, // rooms nobody opened or edited for this long are deleted (expire())
  newRoomsPerHour: 30, // per client address: rooms saved for the first time
  writeEveryMs: 1000, // a room's row is written at most this often; the newest code always wins
  touchAfterMs: 3600_000, // a visit counts as activity (for expiry), written at most hourly
  closesPerHour: 30, // per client address: rooms closed with their key (POST /api/rooms/close)
  titlesPerHour: 60, // per client address: names given to rooms, changes too (POST /api/rooms/title)
  closedTtlDays: 365, // a closed room's link opens nothing for this long (after that, an empty room)
  maxClosed: 50_000, // closed rooms remembered at most (about 100 bytes each); past that the oldest go
};

/** Token bucket: `rate` tokens a second, at most `burst` saved up. */
export class Bucket {
  constructor(rate, burst) {
    this.rate = rate;
    this.burst = burst;
    this.tokens = burst;
    this.t = performance.now();
  }
  take(n) {
    this.refill();
    if (this.tokens < n) return false;
    this.tokens -= n;
    return true;
  }
  refill() {
    const now = performance.now();
    this.tokens = Math.min(this.burst, this.tokens + ((now - this.t) / 1000) * this.rate);
    this.t = now;
    return this.tokens;
  }
}

const OPEN = 1; // WebSocket.OPEN
const b64 = (bytes) => Buffer.from(bytes).toString('base64');
const randomText = (n) => Array.from(crypto.randomBytes(n), (b) => ID_ALPHABET[b & 31]).join('');
const newGen = () => randomText(12);

function sendControl(ws, msg) {
  if (ws.readyState === OPEN) ws.send(JSON.stringify(msg));
}

export class Relay {
  constructor(opts = {}) {
    this.o = { ...DEFAULTS, ...opts };
    this.store = opts.store || new MemoryStore();
    this.log = opts.log || (() => {});
    this.used = this.store.stats().bytes; // bytes in the store, kept up to date as rows change
    this.rooms = new Map(); // room id -> room (see open())
    this.quotas = new Map(); // client address -> Bucket of new rooms
    this.closes = new Map(); // client address -> Bucket of rooms closed
    this.titles = new Map(); // client address -> Bucket of names given to rooms
    this.traffic = new Map(); // client address -> Bucket of bytes, shared by its connections
    this.connections = 0;
    this.lastId = 0;
    // Saves since the server started: taken, and turned down by why (shown on the private page).
    this.saves = { since: Date.now(), ok: 0, behind: 0, 'too-big': 0, full: 0, quota: 0, gen: 0, bad: 0 };
    this.timer = setInterval(() => this.heartbeat(), this.o.heartbeatMs);
    this.timer.unref?.();
  }

  stats() {
    return { rooms: this.rooms.size, connections: this.connections };
  }

  /**
   * Put an accepted WebSocket into a room. The caller has already checked the room id and Origin.
   * `local`: this browser holds a copy of the room; `gen`: that copy's generation (null: from a page
   * older than generations); `sv`: its decoded state vector (null: not sent); `ip`: its address as the
   * limits count it (an IPv6 /64); `addr` and `ua`: its own address and User-Agent, for the room's
   * list of who opened it (store.mjs).
   */
  join(roomId, ws, { gen = null, sv = null, local = false, ip = '', addr = '', ua = '' } = {}) {
    let room = this.rooms.get(roomId);
    if (this.connections >= this.o.maxConnections || (!room && this.rooms.size >= this.o.maxRooms)) {
      ws.close(CLOSE.SERVER_BUSY, 'server busy');
      return null;
    }
    if (room && room.peers.size >= this.o.maxPeersPerRoom) {
      ws.close(CLOSE.ROOM_FULL, 'room full');
      return null;
    }
    const theirs = local && GEN_RE.test(gen || '') ? gen : null;
    let keep = local && (theirs === room?.gen || (theirs === null && !!room?.fresh));
    let restore = null;
    if (!room) {
      try {
        if (this.store.closedAt(roomKey(roomId)) != null) {
          ws.close(CLOSE.ROOM_CLOSED, 'room closed');
          return null;
        }
        ({ room, keep, restore } = this.open(roomId, theirs, sv, local));
      } catch (err) {
        this.log(`storage error: ${err.message}`);
        ws.close(CLOSE.SERVER_BUSY, 'server busy');
        return null;
      }
      this.rooms.set(roomId, room);
    }

    this.lastId = this.lastId >= 0xfffffff0 ? 1 : this.lastId + 1;
    const peer = {
      id: this.lastId,
      ws,
      ip,
      alive: true,
      msgs: new Bucket(this.o.msgsPerSec, this.o.msgBurst),
      bytes: new Bucket(this.o.bytesPerSec, this.o.byteBurst),
      shared: this.traffic.get(ip) ?? this.traffic.set(ip, new Bucket(this.o.ipBytesPerSec, this.o.ipByteBurst)).get(ip),
    };
    const others = [...room.peers.keys()];
    room.peers.set(peer.id, peer);
    this.connections++;
    try {
      this.store.visit(room.key, addr || ip, ua, Date.now());
    } catch (err) {
      this.log(`storage error: ${err.message}`);
    }

    ws.on('pong', () => (peer.alive = true));
    ws.on('message', (data, isBinary) => this.onMessage(room, peer, data, isBinary));
    ws.on('close', () => this.leave(room, peer));
    ws.on('error', () => {}); // 'close' always follows

    const hello = { t: 'hello', id: peer.id, peers: others, max: this.o.maxPeersPerRoom, gen: room.gen, keep, saved: savedNote(room), closes: room.closes, title: room.title };
    if (restore) hello.restore = b64(restore);
    sendControl(ws, hello);
    for (const p of room.peers.values()) if (p !== peer) sendControl(p.ws, { t: 'join', id: peer.id });
    return peer.id;
  }

  /** The first one into a room: decide which generation the room goes on with (see the top). */
  open(roomId, theirs, sv, local) {
    const key = roomKey(roomId);
    const row = this.store.get(key);
    // fresh: nothing was saved, so nothing in the room started from saved code (see join()).
    const closes = this.store.sealOf(key)?.closes ?? null;
    const title = this.store.titleOf(key);
    const room = { id: roomId, key, peers: new Map(), gen: null, saved: null, row, fresh: !row, dirty: false, lastWrite: 0, timer: null, asking: null, answered: false, closes, title };
    const savedSv = row ? decodeSv(row.sv) : null;
    if (row && theirs === row.gen && savedSv && sv && covers(sv, savedSv)) {
      room.gen = row.gen;
      room.saved = { sv: row.sv, svMap: savedSv, h: codeHash(row) };
      const now = Date.now();
      if (now - row.at > this.o.touchAfterMs) {
        row.at = now;
        this.store.touch(key, now);
      }
      return { room, keep: true, restore: null };
    }
    if (!row) {
      // Nothing saved: a new room, or one saved before this server kept code. A browser that has a
      // copy brings it, and the room's code is saved from that.
      room.gen = theirs || newGen();
      return { room, keep: local, restore: null };
    }
    return { room, keep: false, restore: this.regenerate(room) };
  }

  /**
   * A new room made on the private page (admin.mjs) or from a template made on the site (templates.mjs),
   * its code saved at once (from a template, or none), so the first browser in starts from it. `title` is
   * what everyone in it sees it called, and `name` what only the private page does. It
   * closes by itself at `closes` (ms since 1970; null: it doesn't). Returns { id, key, closes }: the
   * room's id (the secret part of its link) and its key, which closes it and reads its code once it's
   * closed (see the top). Throws 'too-big' or 'full' as a save would be turned down.
   */
  createRoom({ lang = DEFAULT_LANG, code = {}, name = '', title = '', closes = null } = {}) {
    const clean = Object.fromEntries(LANG_IDS.map((l) => [l, typeof code[l] === 'string' && code[l] ? code[l] : null]));
    if (LANG_IDS.some((l) => (clean[l]?.length ?? 0) > this.o.maxCodeChars)) throw new Error('too-big');
    let id, key;
    do id = roomOfKey((key = randomText(24)));
    while (this.rooms.has(id) || this.store.get(roomKey(id)) || this.store.closedAt(roomKey(id)) != null);
    const gen = newGen();
    const row = { id: roomKey(id), lang: isLang(lang) ? lang : DEFAULT_LANG, code: clean, at: Date.now(), gen };
    row.sv = restoreUpdate(gen, row).sv;
    const bytes = rowBytes(row) + titleBytes(title);
    if (this.used + bytes > this.o.maxBytes) throw new Error('full');
    this.store.put(row);
    this.used += bytes;
    this.store.putSeal(row.id, sealKey(key), closes, row.at);
    if (title) this.store.setTitle(row.id, title, row.at);
    if (name) this.store.setName(row.id, name, row.at);
    return { id, key, closes };
  }

  /**
   * Close room `roomId` for good (see the top), its code sealed with `pub` (the public half made from
   * its key) when given. False if there's no such room.
   */
  closeRoom(roomId, now = Date.now(), pub = null) {
    return this.closeKey(roomKey(roomId), now, pub);
  }

  /**
   * Close a room by its hash (the private page knows rooms only by that): send everyone in it away
   * (4010), seal its saved code and its title for whoever has its key (with `pub`, or the seal the store keeps;
   * with neither they're deleted), and remember it closed. Closing a closed room again changes nothing and
   * returns true; a room with nothing saved, nobody in it, no seal and no visits returns false.
   */
  closeKey(key, now = Date.now(), pub = null) {
    if (this.store.closedAt(key) != null) return true;
    let room = null;
    for (const r of this.rooms.values()) if (r.key === key) room = r;
    const stored = this.store.get(key);
    const kept = this.store.sealOf(key);
    if (!room && !stored && !kept && !this.store.visits(key).length) return false;
    // An open room's row in memory may be newer than the stored one; it's also what `used` counts.
    const row = room ? room.row : stored;
    const title = this.store.titleOf(key);
    pub ??= kept?.pub ?? null;
    const sealed = row && pub ? seal(pub, { lang: row.lang, code: row.code, at: row.at, title }) : null;
    this.store.closeRoom(key, now, sealed);
    this.used -= (row ? rowBytes(row) : 0) + titleBytes(title);
    if (sealed) this.used += sealed.length;
    if (room) this.sendAway(room, CLOSE.ROOM_CLOSED, 'room closed');
    if (this.store.expireClosed(now - this.o.closedTtlDays * 86_400_000, this.o.maxClosed)) this.used = this.store.stats().bytes;
    return true;
  }

  /** Everyone out of an open room, and the room out of memory: it's written no more, and what its people still send is ignored. */
  sendAway(room, code, reason) {
    clearTimeout(room.timer);
    clearTimeout(room.asking);
    Object.assign(room, { closed: true, timer: null, asking: null, row: null, dirty: false });
    this.rooms.delete(room.id);
    for (const p of room.peers.values()) p.ws.close(code, reason);
  }

  /** `peer` hasn't got the room's document from the others: does anyone there have it? (See the top, "Nobody answers".) */
  ask(room, peer) {
    if (room.asking) return;
    room.answered = false;
    for (const p of room.peers.values()) if (p !== peer) sendControl(p.ws, { t: 'who' });
    room.asking = setTimeout(() => {
      room.asking = null;
      if (room.answered || !room.peers.has(peer.id)) return;
      this.flush(room);
      if (room.dirty) return; // the store doesn't take it: what's in memory is all there is
      this.sendAway(room, CLOSE.AGAIN, 'connect again');
      this.log('nobody in a room had its document: everyone connects again');
    }, room.peers.size > 1 ? this.o.answerMs : 0);
  }

  /** Close the rooms whose time is up (every heartbeat; see the top). Returns how many closed. */
  closeDue(now = Date.now()) {
    let n = 0;
    try {
      for (const key of this.store.dueRooms(now)) if (this.closeKey(key, now)) n++;
    } catch (err) {
      this.log(`storage error: ${err.message}`);
    }
    if (n) this.log(`${n} room${n === 1 ? '' : 's'} closed by ${n === 1 ? 'itself' : 'themselves'}: time was up`);
    return n;
  }

  /**
   * Change when room `roomId` closes by itself (`closes`, ms since 1970; null: never), and tell
   * everyone in it. False if it can't: the room is closed, or the server didn't make it (no seal).
   */
  setCloses(roomId, closes) {
    const key = roomKey(roomId);
    if (this.store.closedAt(key) != null || !this.store.setCloses(key, closes)) return false;
    const room = this.rooms.get(roomId);
    if (room) {
      room.closes = closes;
      for (const p of room.peers.values()) sendControl(p.ws, { t: 'closes', at: closes });
    }
    return true;
  }

  /**
   * Call room `roomId` `title` (as schema.js's cleanTitle leaves it; '' takes the name away), and tell everyone in it.
   * Returns null, or why it can't: 'full', or 'gone' (there's no such room: nobody in it and no code of it saved, as
   * when it's closed).
   */
  setTitle(roomId, title) {
    const key = roomKey(roomId);
    const room = this.rooms.get(roomId);
    if (!room && !this.store.get(key)) return 'gone';
    const grow = titleBytes(title) - titleBytes(this.store.titleOf(key));
    if (grow > 0 && this.used + grow > this.o.maxBytes) return 'full';
    this.store.setTitle(key, title, Date.now());
    this.used += grow;
    if (room) {
      room.title = title;
      for (const p of room.peers.values()) sendControl(p.ws, { t: 'title', title });
    }
    return null;
  }

  /** Delete closed room `roomId`'s sealed code for good (the room stays closed). False if there was none. */
  forgetCode(roomId) {
    const key = roomKey(roomId);
    const sealed = this.store.sealedCode(key);
    if (!sealed || !this.store.dropSealed(key)) return false;
    this.used -= sealed.length;
    return true;
  }

  /** When room `roomId` closes by itself (null: never), or undefined if it has no seal. */
  closesOf(roomId) {
    const s = this.store.sealOf(roomKey(roomId));
    return s ? s.closes : undefined;
  }

  /** May this address do one more of something, at most `perHour` an hour? `uses`: address -> its Bucket. */
  allowed(uses, ip, perHour) {
    let b = uses.get(ip);
    if (!b) uses.set(ip, (b = new Bucket(perHour / 3600, perHour)));
    return b.take(1);
  }

  /** May this address close one more room? */
  closeQuota(ip) {
    return this.allowed(this.closes, ip, this.o.closesPerHour);
  }

  /** May this address name one more room, or one again? */
  titleQuota(ip) {
    return this.allowed(this.titles, ip, this.o.titlesPerHour);
  }

  /** Start the room's next generation from its saved code; returns the update to start from. */
  regenerate(room) {
    const gen = newGen();
    const { update, sv } = restoreUpdate(gen, room.row);
    room.gen = gen;
    const before = rowBytes(room.row);
    room.row = { ...room.row, gen, sv, at: Date.now() };
    this.used += rowBytes(room.row) - before;
    room.saved = { sv, svMap: decodeSv(sv), h: codeHash(room.row) };
    this.write(room);
    return update;
  }

  onMessage(room, peer, data, isBinary) {
    if (room.closed) return;
    peer.alive = true;
    const buf = Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data);
    if (!peer.msgs.take(1) || !peer.bytes.take(buf.length) || !peer.shared.take(buf.length)) {
      peer.ws.close(CLOSE.RATE_LIMIT, 'rate limit');
      return;
    }
    if (!isBinary) return this.onText(room, peer, buf);
    if (room.peers.size < 2 || buf.length === 0) return;
    const framed = Buffer.allocUnsafe(4 + buf.length);
    framed.writeUInt32BE(peer.id, 0);
    buf.copy(framed, 4);
    for (const p of room.peers.values()) {
      if (p === peer || p.ws.readyState !== OPEN) continue;
      if (p.ws.bufferedAmount > this.o.maxBuffered) {
        p.ws.terminate(); // its 'close' handler removes it and tells the others
        continue;
      }
      p.ws.send(framed);
    }
  }

  onText(room, peer, buf) {
    let msg = null;
    try {
      msg = JSON.parse(buf.toString('utf8'));
    } catch {}
    if (msg?.t === 'save') return this.onSave(room, peer, msg);
    if (msg?.t === 'nodoc') return this.ask(room, peer);
    if (msg?.t === 'have') return void (room.answered = true);
    peer.ws.close(CLOSE.PROTOCOL, 'unknown message');
  }

  onSave(room, peer, msg) {
    const no = (why) => {
      this.saves[why]++;
      sendControl(peer.ws, { t: 'unsaved', why });
    };
    if (msg.gen !== room.gen) return no('gen');
    if (!isLang(msg.lang) || !msg.code || typeof msg.code !== 'object') return no('bad');
    const code = {};
    for (const id of LANG_IDS) {
      const v = msg.code[id];
      if (v == null) code[id] = null;
      else if (typeof v !== 'string') return no('bad');
      else if (v.length > this.o.maxCodeChars) return no('too-big');
      else code[id] = v;
    }
    if (typeof msg.sv !== 'string' || msg.sv.length > 65_536) return no('bad');
    const sv = new Uint8Array(Buffer.from(msg.sv, 'base64'));
    const svMap = decodeSv(sv);
    if (!svMap || svMap.size > 10_000) return no('bad');
    if (room.saved && !covers(svMap, room.saved.svMap)) return no('behind');
    const h = codeHash({ lang: msg.lang, code });
    if (room.saved && h === room.saved.h) {
      // The same code as saved: nothing to write.
      this.saves.ok++;
      sendControl(peer.ws, { t: 'saved', ...savedNote(room) });
      return;
    }
    const row = { id: room.key, lang: msg.lang, code, at: Date.now(), gen: room.gen, sv };
    const grow = rowBytes(row) - (room.row ? rowBytes(room.row) : 0);
    if (grow > 0 && this.used + grow > this.o.maxBytes) return no('full');
    if (!room.row && !this.quota(peer.ip)) return no('quota');
    this.used += grow;
    room.row = row;
    room.saved = { sv, svMap, h };
    this.saves.ok++;
    this.write(room);
    const note = { t: 'saved', ...savedNote(room) };
    for (const p of room.peers.values()) sendControl(p.ws, note);
  }

  /** Delete the rooms nobody has opened or edited for ttlDays. Returns how many went. */
  expire(now = Date.now()) {
    const before = now - this.o.ttlDays * 86_400_000;
    let n = 0;
    try {
      n = this.store.expire(before);
      this.store.expireClosed(now - this.o.closedTtlDays * 86_400_000, this.o.maxClosed);
      this.used = this.store.stats().bytes;
    } catch (err) {
      this.log(`storage error: ${err.message}`);
    }
    // An open room's row is in memory; if it was idle that long and just deleted, writing it again
    // would bring it back, so forget it here (the room carries on and is saved on its next edit).
    for (const room of this.rooms.values()) if (room.row && room.row.at < before) room.row = null;
    return n;
  }

  /** May this address save one more new room? */
  quota(ip) {
    return this.allowed(this.quotas, ip, this.o.newRoomsPerHour);
  }

  /** Write the room's row now, or as soon as writeEveryMs has passed since the last write. */
  write(room) {
    room.dirty = true;
    const wait = room.lastWrite + this.o.writeEveryMs - Date.now();
    if (wait <= 0) return this.flush(room);
    room.timer ??= setTimeout(() => this.flush(room), wait);
  }

  flush(room) {
    clearTimeout(room.timer);
    room.timer = null;
    if (!room.dirty || !room.row) return;
    room.dirty = false;
    room.lastWrite = Date.now();
    try {
      this.store.put(room.row);
    } catch (err) {
      room.dirty = true; // tried again with the next save, or when the room empties
      this.log(`storage error: ${err.message}`);
    }
  }

  leave(room, peer) {
    if (!room.peers.delete(peer.id)) return;
    this.connections--;
    if (room.peers.size === 0) {
      this.flush(room);
      if (this.rooms.get(room.id) === room) this.rooms.delete(room.id);
      return;
    }
    for (const p of room.peers.values()) sendControl(p.ws, { t: 'leave', id: peer.id });
  }

  heartbeat() {
    for (const room of this.rooms.values()) {
      for (const p of room.peers.values()) {
        if (!p.alive) {
          p.ws.terminate();
          continue;
        }
        p.alive = false;
        try {
          p.ws.ping();
        } catch {
          p.ws.terminate();
        }
      }
    }
    for (const map of [this.quotas, this.closes, this.titles]) for (const [ip, b] of map) if (b.refill() >= b.burst) map.delete(ip);
    for (const [ip, b] of this.traffic) if (b.refill() >= b.burst) this.traffic.delete(ip);
    this.closeDue();
  }

  close() {
    clearInterval(this.timer);
    for (const room of this.rooms.values()) {
      this.flush(room);
      clearTimeout(room.asking);
      for (const p of room.peers.values()) p.ws.terminate();
    }
  }
}

function savedNote(room) {
  return room.saved ? { sv: b64(room.saved.sv), h: room.saved.h } : null;
}
