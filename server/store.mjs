// Where the server keeps each room's code, so a room outlives everyone leaving it. One row per room,
// and only what's needed to bring the room back:
//
//   id          SHA-256 of the room id in the invite link (hex). The link itself is never stored, so
//               the database alone doesn't let anyone into a room.
//   lang        the language the room was showing
//   python, javascript, rust, cpp
//               each language's code, as plain text; NULL while it's untouched starter code (or empty)
//   at          last edit or visit (ms since 1970). Rooms left alone for ROOM_TTL_DAYS are deleted.
//   gen, sv     bookkeeping that keeps two browsers from both bringing back the same code (relay.mjs):
//               which generation of the room the code came from, and that copy's Yjs state vector.
//
// Nothing else of the room: no output, stdin, people's names or edit history. The relay caps each language's
// code (MAX_CODE_CHARS) and the whole store (MAX_DB_MB); rooms are never deleted to make room.
//
// Who opened each room (table visits, for the private page, admin.mjs): one row per room and client
// address, under the same room hash, with the address, its browser (User-Agent), when it first and
// last opened the room and how many times (each WebSocket connection counts, reconnects too). At most
// MAX_VISITS_PER_ROOM addresses per room and MAX_VISITS in all: past that the oldest go, those of rooms
// with no saved code first. Visits go after ROOM_TTL_DAYS too, like rooms.
//
// What rooms are called (table titles: room hash -> title): the name a room's maker gave it, which everyone
// in the room sees. It counts toward the cap like code, and goes when nothing else of the room is left; when the room
// closes it's sealed along with the code (below).
//
// The private page's own names for rooms (table names: room hash -> name), and the code templates
// rooms can start from (table templates). Both only ever reach the private page (admin.mjs): a
// template's code goes into a room only when a room is made from it there.
//
// Templates anyone makes on the site (table link_templates, templates.mjs): there are no accounts, so
// each one lives at its own secret link (/t/<id>) and is kept, like a room, under the SHA-256 of the id
// in that link. A row holds its name, the language a room made from it starts in, each language's code
// (NULL: the usual starter code), how many times it was saved (rev), when it was made, and when it was
// last opened, saved or used (at). Their bytes count toward the same cap as rooms' code.
//
// Closed rooms (table closed: room hash -> when it was closed, and its code, sealed). Whoever made a
// room can close it for good after the interview (relay.mjs, closeKey), and a room made from a template
// closes by itself when its time is up. Its link opens nothing from then on, which is what this table
// remembers, and its saved code moves here sealed (seal.mjs): only the room's key reads it, and the
// server never has that key. Code that couldn't be sealed (a room closed on the private page whose key
// the server never saw) is deleted. Entries go after a year (CLOSED_TTL_DAYS), and only the newest
// MAX_CLOSED are kept; a link whose entry went opens an empty room again.
//
// Seals (table seals: room hash -> the public half of the key pair made from the room's key, and when
// the room closes by itself, or NULL). Kept for the rooms the server made (the private page's, and those
// made from templates), so their code can be sealed when they close with no key at hand. A row goes
// when its room closes, or with its room's saved code.
//
// SqliteStore keeps the rows in a file (node:sqlite, built into Node 22.13+); MemoryStore keeps them
// in memory (tests, and `npm run dev` without DB_PATH). Both are synchronous, with the same methods.
//
// What's deleted leaves the file too. SQLite alone only marks its place as free, so the code of a closed room would
// stay there in plain text: here it's overwritten (secure_delete), and the write-ahead log, which has earlier copies
// of pages, is emptied as soon as a room closes, and hourly (purge()).

import crypto from 'node:crypto';
import { LANG_IDS } from '../web/src/schema.js';

// SQL for the code columns, one per language (LANG_IDS are fixed identifiers, never input).
const LANGS = LANG_IDS.join(', ');
const LANG_COLS = LANG_IDS.map((l) => `${l} TEXT`).join(',\n        ');
const LANG_QS = LANG_IDS.map(() => '?').join(', ');
const LANG_SET = LANG_IDS.map((l) => `${l} = excluded.${l}`).join(', ');
const LANG_LENGTHS = LANG_IDS.map((l) => `LENGTH(${l}) AS ${l}`).join(', ');
const LANG_LIKE = LANG_IDS.map((l) => `${l} LIKE :q ESCAPE '\\'`).join(' OR ');

/** The key a room is saved under. */
export const roomKey = (roomId) => crypto.createHash('sha256').update(roomId).digest('hex');

/** About how much a row takes, in bytes (what the size cap counts). */
export const rowBytes = (r) =>
  64 + r.lang.length + r.gen.length + r.sv.length + 16 +
  LANG_IDS.reduce((n, id) => n + (r.code[id] == null ? 0 : Buffer.byteLength(r.code[id])), 0);

/** About how much a template made on the site takes, in bytes (it counts toward the same cap). */
export const linkTemplateBytes = (t) =>
  64 + Buffer.byteLength(t.name) + t.lang.length +
  LANG_IDS.reduce((n, id) => n + (t.code[id] == null ? 0 : Buffer.byteLength(t.code[id])), 0);

/** About how much a room's title takes, in bytes (it counts toward the same cap). */
export const titleBytes = (title) => (title ? TITLE_ROW + Buffer.byteLength(title) : 0);
const TITLE_ROW = 80;

export const MAX_VISITS_PER_ROOM = 100;
export const MAX_VISITS = 20_000;
const MAX_UA = 300; // characters of a User-Agent kept

const copy = (r) => ({ ...r, code: { ...r.code }, sv: Uint8Array.from(r.sv) });
const summary = (r, people = 0) => ({ id: r.id, lang: r.lang, at: r.at, people, chars: Object.fromEntries(LANG_IDS.map((l) => [l, r.code[l]?.length ?? null])) });
const cleanUa = (ua) => String(ua ?? '').replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, MAX_UA);
const tplSummary = (t) => ({ id: t.id, name: t.name, lang: t.lang, at: t.at, chars: Object.fromEntries(LANG_IDS.map((l) => [l, t.code[l]?.length ?? null])) });
const byName = (a, b) => a.name.localeCompare(b.name, 'en', { sensitivity: 'base' }) || a.id - b.id;
const linkCopy = (t) => ({ ...t, code: { ...t.code } });
const linkSummary = (t) => ({ id: t.id, name: t.name, lang: t.lang, rev: t.rev, made: t.made, at: t.at, chars: Object.fromEntries(LANG_IDS.map((l) => [l, t.code[l]?.length ?? null])) });

export class MemoryStore {
  constructor({ maxVisits = MAX_VISITS, maxVisitsPerRoom = MAX_VISITS_PER_ROOM } = {}) {
    this.rows = new Map();
    this.byRoom = new Map(); // room -> Map(address -> visit)
    this.nVisits = 0;
    this.titles = new Map(); // room -> { title, at }
    this.names = new Map(); // room -> { name, at }
    this.tpls = new Map(); // template id -> template
    this.nextTpl = 1;
    this.links = new Map(); // hash of a template's link -> template made on the site
    this.shut = new Map(); // hash of a closed room's link -> { at: when it was closed, sealed: its code (seal.mjs) or null }
    this.seals = new Map(); // room hash -> { pub, closes, at } (see the top)
    this.maxVisits = maxVisits;
    this.maxVisitsPerRoom = maxVisitsPerRoom;
  }
  get(id) {
    const r = this.rows.get(id);
    return r ? copy(r) : null;
  }
  put(row) {
    this.rows.set(row.id, copy(row));
  }
  touch(id, at) {
    const r = this.rows.get(id);
    if (r) r.at = at;
  }
  /** rooms; bytes: rooms' (with their titles) and site templates' together, what the cap counts; visits; linkTemplates. */
  stats() {
    let bytes = 0;
    for (const r of this.rows.values()) bytes += rowBytes(r);
    for (const t of this.titles.values()) bytes += titleBytes(t.title);
    for (const t of this.links.values()) bytes += linkTemplateBytes(t);
    for (const c of this.shut.values()) bytes += c.sealed?.length ?? 0;
    return { rooms: this.rows.size, bytes, visits: this.nVisits, linkTemplates: this.links.size, closed: this.shut.size };
  }
  /** When room `room` was closed (ms since 1970), or null if it wasn't. */
  closedAt(room) {
    return this.shut.get(room)?.at ?? null;
  }
  /**
   * Close room `room`: delete its saved code, its title and its seal, and remember it closed, with `sealed` (its
   * code and title, sealed; null: not kept). Closing a closed room changes nothing. Returns the row deleted, or null.
   */
  closeRoom(room, at, sealed = null) {
    const row = this.get(room);
    this.rows.delete(room);
    this.titles.delete(room);
    this.seals.delete(room);
    if (!this.shut.has(room)) this.shut.set(room, { at, sealed: sealed ? Uint8Array.from(sealed) : null });
    return row;
  }
  /** A closed room's code, sealed; null if the room isn't closed or its code wasn't kept. */
  sealedCode(room) {
    const c = this.shut.get(room)?.sealed;
    return c ? Uint8Array.from(c) : null;
  }
  /** Delete a closed room's sealed code (the room stays closed); false if there was none. */
  dropSealed(room) {
    const c = this.shut.get(room);
    if (!c?.sealed) return false;
    c.sealed = null;
    return true;
  }
  /** The latest closed rooms, most recent first, with their names and whether their code is kept (the private page). */
  closedRooms(limit = 50) {
    return [...this.shut]
      .map(([room, c]) => ({ room, at: c.at, kept: !!c.sealed, name: this.nameOf(room) }))
      .sort((a, b) => b.at - a.at)
      .slice(0, limit);
  }
  /** Forget closed rooms closed before `before`, then all but the newest `max`; returns how many went. */
  expireClosed(before, max = Infinity) {
    let n = 0;
    for (const [room, c] of this.shut) if (c.at < before && this.shut.delete(room)) n++;
    if (this.shut.size > max) {
      for (const [room] of [...this.shut].sort((a, b) => a[1].at - b[1].at).slice(0, this.shut.size - max)) if (this.shut.delete(room)) n++;
    }
    return n;
  }
  /** Room `room`'s seal: { pub, closes, at }, or null. */
  sealOf(room) {
    const s = this.seals.get(room);
    return s ? { pub: Uint8Array.from(s.pub), closes: s.closes, at: s.at } : null;
  }
  putSeal(room, pub, closes, at) {
    this.seals.set(room, { pub: Uint8Array.from(pub), closes: closes ?? null, at });
  }
  /** When room `room` closes by itself (null: it doesn't); false if it has no seal. */
  setCloses(room, closes) {
    const s = this.seals.get(room);
    if (!s) return false;
    s.closes = closes ?? null;
    return true;
  }
  /** Rooms whose time was up by `now`, the earliest first. */
  dueRooms(now, limit = 50) {
    return [...this.seals].filter(([, s]) => s.closes != null && s.closes <= now).sort((a, b) => a[1].closes - b[1].closes).slice(0, limit).map(([room]) => room);
  }
  /** For the admin page: rooms by last activity, optionally only those whose code contains `q`. */
  list({ q = '', limit = 100, offset = 0 } = {}) {
    const has = (t) => t?.toLowerCase().includes(q.toLowerCase());
    const all = [...this.rows.values()]
      .filter((r) => !q || LANG_IDS.some((l) => has(r.code[l])) || has(this.nameOf(r.id)) || has(this.titleOf(r.id)))
      .sort((a, b) => b.at - a.at);
    return {
      total: all.length,
      rows: all.slice(offset, offset + limit).map((r) => ({ ...summary(r, this.byRoom.get(r.id)?.size ?? 0), name: this.nameOf(r.id), title: this.titleOf(r.id) })),
    };
  }
  /** What everyone in room `room` sees it called; '' if it has no name. */
  titleOf(room) {
    return this.titles.get(room)?.title ?? '';
  }
  /** Call room `room` `title` ('' takes the title away). */
  setTitle(room, title, at) {
    if (title) this.titles.set(room, { title, at });
    else this.titles.delete(room);
  }
  /** The private page's own name for room `room`, or null. */
  nameOf(room) {
    return this.names.get(room)?.name ?? null;
  }
  /** Name room `room` (an empty name takes the name away). */
  setName(room, name, at) {
    if (name) this.names.set(room, { name, at });
    else this.names.delete(room);
  }
  templates() {
    return [...this.tpls.values()].map(tplSummary).sort(byName);
  }
  template(id) {
    const t = this.tpls.get(Number(id));
    return t ? { ...t, code: { ...t.code } } : null;
  }
  /** Add a template (no id) or replace one; returns its id. */
  putTemplate({ id = null, name, lang, code, at }) {
    id ??= this.nextTpl++;
    this.tpls.set(id, { id, name, lang, code: Object.fromEntries(LANG_IDS.map((l) => [l, code[l] || null])), at });
    return id;
  }
  deleteTemplate(id) {
    return this.tpls.delete(Number(id));
  }
  /** A template made on the site, by the hash of its link: { id, name, lang, code, rev, made, at }. */
  linkTemplate(key) {
    const t = this.links.get(key);
    return t ? linkCopy(t) : null;
  }
  /** Add or replace one (the whole row). */
  putLinkTemplate(t) {
    this.links.set(t.id, { ...linkCopy(t), code: Object.fromEntries(LANG_IDS.map((l) => [l, t.code[l] || null])) });
  }
  touchLinkTemplate(key, at) {
    const t = this.links.get(key);
    if (t) t.at = at;
  }
  deleteLinkTemplate(key) {
    return this.links.delete(key);
  }
  /** For the private page: every template made on the site, the most recently used first. */
  linkTemplates() {
    return [...this.links.values()].map(linkSummary).sort((a, b) => b.at - a.at);
  }
  /** Delete the templates nobody has opened, saved or used since `before`; returns how many went. */
  expireLinkTemplates(before) {
    let n = 0;
    for (const [key, t] of this.links) if (t.at < before && this.links.delete(key)) n++;
    return n;
  }
  /** Note that `ip` opened room `room` at `at`, with browser `ua`. */
  visit(room, ip, ua, at) {
    let m = this.byRoom.get(room);
    const v = m?.get(ip);
    if (v) {
      v.last = at;
      v.n++;
      v.ua = cleanUa(ua);
      return;
    }
    if (!m) this.byRoom.set(room, (m = new Map()));
    m.set(ip, { ip, ua: cleanUa(ua), first: at, last: at, n: 1 });
    this.nVisits++;
    if (m.size > this.maxVisitsPerRoom) this.dropVisits([...m.values()].sort((a, b) => a.last - b.last).slice(0, m.size - this.maxVisitsPerRoom).map((x) => [room, x.ip]));
    if (this.nVisits > this.maxVisits) {
      const all = [];
      for (const [r, mm] of this.byRoom) for (const x of mm.values()) all.push([r, x.ip, this.rows.has(r) ? 1 : 0, x.last]);
      all.sort((a, b) => a[2] - b[2] || a[3] - b[3]); // rooms with no saved code first, then the oldest
      this.dropVisits(all.slice(0, Math.max(1, Math.ceil(this.maxVisits / 10))));
    }
  }
  dropVisits(pairs) {
    for (const [room, ip] of pairs) {
      const m = this.byRoom.get(room);
      if (m?.delete(ip)) this.nVisits--;
      if (m && !m.size) this.byRoom.delete(room);
    }
  }
  /** Who opened room `room`, most recent first. */
  visits(room) {
    return [...(this.byRoom.get(room)?.values() ?? [])].map((v) => ({ ...v })).sort((a, b) => b.last - a.last);
  }
  /** The latest visits to any room, most recent first, with the room's name and title. */
  recentVisits(limit = 50) {
    const all = [];
    for (const [room, m] of this.byRoom) for (const v of m.values()) all.push({ room, ...v, name: this.nameOf(room), title: this.titleOf(room) });
    return all.sort((a, b) => b.last - a.last).slice(0, limit);
  }
  /** Delete the rooms nobody has opened or edited since `before`, and the visits from before then. */
  expire(before) {
    let n = 0;
    for (const [id, r] of this.rows) {
      if (r.at < before) {
        this.rows.delete(id);
        n++;
      }
    }
    const old = [];
    for (const [room, m] of this.byRoom) for (const v of m.values()) if (v.last < before) old.push([room, v.ip]);
    this.dropVisits(old);
    for (const [room, x] of this.titles) if (x.at < before && !this.rows.has(room) && !this.byRoom.has(room)) this.titles.delete(room);
    for (const [room, x] of this.names) if (x.at < before && !this.rows.has(room)) this.names.delete(room);
    for (const [room, x] of this.seals) if (x.at < before && !this.rows.has(room)) this.seals.delete(room);
    return n;
  }
  close() {}
}

export class SqliteStore {
  /** Opens (or creates) the database file. node:sqlite is loaded only when a file is used. */
  static async open(file, opts) {
    const { DatabaseSync } = await import('node:sqlite');
    return new SqliteStore(new DatabaseSync(file), opts);
  }

  constructor(db, { maxVisits = MAX_VISITS, maxVisitsPerRoom = MAX_VISITS_PER_ROOM } = {}) {
    this.db = db;
    this.maxVisits = maxVisits;
    this.maxVisitsPerRoom = maxVisitsPerRoom;
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 2000;
      PRAGMA secure_delete = ON;
      CREATE TABLE IF NOT EXISTS pads (
        id TEXT PRIMARY KEY,
        lang TEXT NOT NULL,
        ${LANG_COLS},
        at INTEGER NOT NULL,
        gen TEXT NOT NULL,
        sv BLOB NOT NULL
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS pads_at ON pads (at);
      CREATE TABLE IF NOT EXISTS visits (
        room TEXT NOT NULL,
        ip TEXT NOT NULL,
        ua TEXT NOT NULL,
        first INTEGER NOT NULL,
        last INTEGER NOT NULL,
        n INTEGER NOT NULL,
        PRIMARY KEY (room, ip)
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS visits_last ON visits (last);
      CREATE TABLE IF NOT EXISTS titles (
        room TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        at INTEGER NOT NULL
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS names (
        room TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        at INTEGER NOT NULL
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS templates (
        id INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        lang TEXT NOT NULL,
        ${LANG_COLS},
        at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS link_templates (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        lang TEXT NOT NULL,
        ${LANG_COLS},
        rev INTEGER NOT NULL,
        made INTEGER NOT NULL,
        at INTEGER NOT NULL
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS link_templates_at ON link_templates (at);
      CREATE TABLE IF NOT EXISTS closed (
        room TEXT PRIMARY KEY,
        at INTEGER NOT NULL,
        sealed BLOB
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS closed_at ON closed (at);
      CREATE TABLE IF NOT EXISTS seals (
        room TEXT PRIMARY KEY,
        pub BLOB NOT NULL,
        closes INTEGER,
        at INTEGER NOT NULL
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS seals_closes ON seals (closes) WHERE closes IS NOT NULL;
    `);
    // Closed rooms from before their code was kept have no sealed column yet, and tables
    // from before C++ no cpp column: a language added later gets its column here.
    if (!db.prepare('PRAGMA table_info(closed)').all().some((c) => c.name === 'sealed')) db.exec('ALTER TABLE closed ADD COLUMN sealed BLOB');
    for (const table of ['pads', 'templates', 'link_templates']) {
      const have = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name));
      for (const l of LANG_IDS) if (!have.has(l)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${l} TEXT`);
    }
    // A file from before secure_delete may still hold what was deleted until then: written anew, once, it doesn't.
    if (Number(db.prepare('PRAGMA user_version').get().user_version) < 1) {
      try {
        // The copy this makes is kept in memory: in a container there may be nowhere to put a temporary file.
        db.exec('PRAGMA temp_store = MEMORY; VACUUM; PRAGMA temp_store = DEFAULT; PRAGMA user_version = 1');
      } catch {} // a full disk, say: the next start tries again
    }
    this.purge();
    const codeBytes = LANG_IDS.map((l) => `COALESCE(LENGTH(CAST(${l} AS BLOB)), 0)`).join(' + ');
    const size = `64 + LENGTH(lang) + LENGTH(gen) + LENGTH(sv) + 16 + ${codeBytes}`;
    this.q = {
      get: db.prepare(`SELECT id, lang, ${LANGS}, at, gen, sv FROM pads WHERE id = ?`),
      put: db.prepare(`INSERT INTO pads (id, lang, ${LANGS}, at, gen, sv) VALUES (?, ?, ${LANG_QS}, ?, ?, ?)
        ON CONFLICT (id) DO UPDATE SET lang = excluded.lang, ${LANG_SET}, at = excluded.at, gen = excluded.gen, sv = excluded.sv`),
      touch: db.prepare('UPDATE pads SET at = ? WHERE id = ?'),
      stats: db.prepare(`SELECT COUNT(*) AS rooms, COALESCE(SUM(${size}), 0) AS bytes FROM pads`),
      linkStats: db.prepare(`SELECT COUNT(*) AS n, COALESCE(SUM(64 + LENGTH(CAST(name AS BLOB)) + LENGTH(lang)
        + ${codeBytes}), 0) AS bytes FROM link_templates`),
      linkGet: db.prepare(`SELECT id, name, lang, ${LANGS}, rev, made, at FROM link_templates WHERE id = ?`),
      linkPut: db.prepare(`INSERT INTO link_templates (id, name, lang, ${LANGS}, rev, made, at) VALUES (?, ?, ?, ${LANG_QS}, ?, ?, ?)
        ON CONFLICT (id) DO UPDATE SET name = excluded.name, lang = excluded.lang, ${LANG_SET},
          rev = excluded.rev, made = excluded.made, at = excluded.at`),
      linkTouch: db.prepare('UPDATE link_templates SET at = ? WHERE id = ?'),
      linkDrop: db.prepare('DELETE FROM link_templates WHERE id = ?'),
      linkAll: db.prepare(`SELECT id, name, lang, rev, made, at, ${LANG_LENGTHS} FROM link_templates ORDER BY at DESC`),
      linkExpire: db.prepare('DELETE FROM link_templates WHERE at < ?'),
      expire: db.prepare('DELETE FROM pads WHERE at < ?'),
      closedAt: db.prepare('SELECT at FROM closed WHERE room = ?'),
      drop: db.prepare('DELETE FROM pads WHERE id = ?'),
      shut: db.prepare('INSERT INTO closed (room, at, sealed) VALUES (?, ?, ?) ON CONFLICT (room) DO NOTHING'),
      closedCount: db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(LENGTH(sealed)), 0) AS bytes FROM closed'),
      closedRooms: db.prepare(`SELECT closed.room AS room, closed.at AS at, closed.sealed IS NOT NULL AS kept, names.name AS name
        FROM closed LEFT JOIN names ON names.room = closed.room ORDER BY closed.at DESC LIMIT ?`),
      sealedCode: db.prepare('SELECT sealed FROM closed WHERE room = ?'),
      dropSealed: db.prepare('UPDATE closed SET sealed = NULL WHERE room = ? AND sealed IS NOT NULL'),
      sealOf: db.prepare('SELECT pub, closes, at FROM seals WHERE room = ?'),
      putSeal: db.prepare(`INSERT INTO seals (room, pub, closes, at) VALUES (?, ?, ?, ?)
        ON CONFLICT (room) DO UPDATE SET pub = excluded.pub, closes = excluded.closes, at = excluded.at`),
      setCloses: db.prepare('UPDATE seals SET closes = ? WHERE room = ?'),
      dropSeal: db.prepare('DELETE FROM seals WHERE room = ?'),
      due: db.prepare('SELECT room FROM seals WHERE closes IS NOT NULL AND closes <= ? ORDER BY closes LIMIT ?'),
      expireSeals: db.prepare('DELETE FROM seals WHERE at < ? AND room NOT IN (SELECT id FROM pads)'),
      expireClosed: db.prepare('DELETE FROM closed WHERE at < ?'),
      trimClosed: db.prepare('DELETE FROM closed WHERE room IN (SELECT room FROM closed ORDER BY at LIMIT ?)'),
      list: db.prepare(`SELECT pads.id AS id, lang, pads.at AS at, ${LANG_LENGTHS},
        names.name AS name, titles.title AS title, (SELECT COUNT(*) FROM visits WHERE visits.room = pads.id) AS people
        FROM pads LEFT JOIN names ON names.room = pads.id LEFT JOIN titles ON titles.room = pads.id
        ORDER BY pads.at DESC LIMIT ? OFFSET ?`),
      count: db.prepare('SELECT COUNT(*) AS n FROM pads'),
      search: db.prepare(`SELECT pads.id AS id, lang, pads.at AS at, ${LANG_LENGTHS},
        names.name AS name, titles.title AS title, (SELECT COUNT(*) FROM visits WHERE visits.room = pads.id) AS people
        FROM pads LEFT JOIN names ON names.room = pads.id LEFT JOIN titles ON titles.room = pads.id
        WHERE ${LANG_LIKE} OR names.name LIKE :q ESCAPE '\\' OR titles.title LIKE :q ESCAPE '\\'
        ORDER BY pads.at DESC LIMIT :limit OFFSET :offset`),
      searchCount: db.prepare(`SELECT COUNT(*) AS n FROM pads LEFT JOIN names ON names.room = pads.id LEFT JOIN titles ON titles.room = pads.id
        WHERE ${LANG_LIKE} OR names.name LIKE :q ESCAPE '\\' OR titles.title LIKE :q ESCAPE '\\'`),
      titleOf: db.prepare('SELECT title FROM titles WHERE room = ?'),
      setTitle: db.prepare('INSERT INTO titles (room, title, at) VALUES (?, ?, ?) ON CONFLICT (room) DO UPDATE SET title = excluded.title, at = excluded.at'),
      dropTitle: db.prepare('DELETE FROM titles WHERE room = ?'),
      titleStats: db.prepare(`SELECT COALESCE(SUM(${TITLE_ROW} + LENGTH(CAST(title AS BLOB))), 0) AS bytes FROM titles`),
      expireTitles: db.prepare('DELETE FROM titles WHERE at < ? AND room NOT IN (SELECT id FROM pads) AND room NOT IN (SELECT room FROM visits)'),
      nameOf: db.prepare('SELECT name FROM names WHERE room = ?'),
      setName: db.prepare('INSERT INTO names (room, name, at) VALUES (?, ?, ?) ON CONFLICT (room) DO UPDATE SET name = excluded.name, at = excluded.at'),
      dropName: db.prepare('DELETE FROM names WHERE room = ?'),
      expireNames: db.prepare('DELETE FROM names WHERE at < ? AND room NOT IN (SELECT id FROM pads)'),
      templates: db.prepare(`SELECT id, name, lang, at, ${LANG_LENGTHS} FROM templates ORDER BY name COLLATE NOCASE, id`),
      template: db.prepare(`SELECT id, name, lang, ${LANGS}, at FROM templates WHERE id = ?`),
      addTemplate: db.prepare(`INSERT INTO templates (name, lang, ${LANGS}, at) VALUES (?, ?, ${LANG_QS}, ?)`),
      setTemplate: db.prepare(`UPDATE templates SET name = ?, lang = ?, ${LANG_IDS.map((l) => `${l} = ?`).join(', ')}, at = ? WHERE id = ?`),
      dropTemplate: db.prepare('DELETE FROM templates WHERE id = ?'),
      seen: db.prepare('UPDATE visits SET last = ?, n = n + 1, ua = ? WHERE room = ? AND ip = ?'),
      firstVisit: db.prepare('INSERT INTO visits (room, ip, ua, first, last, n) VALUES (?, ?, ?, ?, ?, 1)'),
      roomVisits: db.prepare('SELECT ip, ua, first, last, n FROM visits WHERE room = ? ORDER BY last DESC'),
      recentVisits: db.prepare(`SELECT visits.room AS room, ip, ua, first, last, n, names.name AS name, titles.title AS title
        FROM visits LEFT JOIN names ON names.room = visits.room LEFT JOIN titles ON titles.room = visits.room
        ORDER BY last DESC LIMIT ?`),
      roomVisitCount: db.prepare('SELECT COUNT(*) AS n FROM visits WHERE room = ?'),
      dropRoomOldest: db.prepare(`DELETE FROM visits WHERE room = :room AND ip IN
        (SELECT ip FROM visits WHERE room = :room ORDER BY last LIMIT :n)`),
      // Rooms with no saved code first, then the oldest visits.
      dropOldest: db.prepare(`DELETE FROM visits WHERE (room, ip) IN
        (SELECT v.room, v.ip FROM visits v LEFT JOIN pads p ON p.id = v.room ORDER BY p.id IS NOT NULL, v.last LIMIT ?)`),
      visitCount: db.prepare('SELECT COUNT(*) AS n FROM visits'),
      expireVisits: db.prepare('DELETE FROM visits WHERE last < ?'),
    };
    this.nVisits = Number(this.q.visitCount.get().n);
  }

  visit(room, ip, ua, at) {
    if (Number(this.q.seen.run(at, cleanUa(ua), room, ip).changes)) return;
    this.q.firstVisit.run(room, ip, cleanUa(ua), at, at);
    this.nVisits++;
    const inRoom = Number(this.q.roomVisitCount.get(room).n);
    if (inRoom > this.maxVisitsPerRoom) this.nVisits -= Number(this.q.dropRoomOldest.run({ room, n: inRoom - this.maxVisitsPerRoom }).changes);
    if (this.nVisits > this.maxVisits) this.nVisits -= Number(this.q.dropOldest.run(Math.max(1, Math.ceil(this.maxVisits / 10))).changes);
  }

  visits(room) {
    return this.q.roomVisits.all(room).map((v) => ({ ip: v.ip, ua: v.ua, first: Number(v.first), last: Number(v.last), n: Number(v.n) }));
  }

  recentVisits(limit = 50) {
    return this.q.recentVisits.all(limit).map((v) => ({ room: v.room, ip: v.ip, ua: v.ua, first: Number(v.first), last: Number(v.last), n: Number(v.n), name: v.name ?? null, title: v.title ?? '' }));
  }

  titleOf(room) {
    return this.q.titleOf.get(room)?.title ?? '';
  }

  setTitle(room, title, at) {
    if (title) this.q.setTitle.run(room, title, at);
    else this.q.dropTitle.run(room);
  }

  nameOf(room) {
    return this.q.nameOf.get(room)?.name ?? null;
  }

  setName(room, name, at) {
    if (name) this.q.setName.run(room, name, at);
    else this.q.dropName.run(room);
  }

  templates() {
    return this.q.templates.all().map((t) => ({ id: Number(t.id), name: t.name, lang: t.lang, at: Number(t.at),
      chars: Object.fromEntries(LANG_IDS.map((l) => [l, t[l] == null ? null : Number(t[l])])) }));
  }

  template(id) {
    const t = this.q.template.get(Number(id));
    if (!t) return null;
    return { id: Number(t.id), name: t.name, lang: t.lang, at: Number(t.at), code: Object.fromEntries(LANG_IDS.map((l) => [l, t[l] ?? null])) };
  }

  putTemplate({ id = null, name, lang, code, at }) {
    const c = LANG_IDS.map((l) => code[l] || null);
    if (id == null) return Number(this.q.addTemplate.run(name, lang, ...c, at).lastInsertRowid);
    this.q.setTemplate.run(name, lang, ...c, at, Number(id));
    return Number(id);
  }

  deleteTemplate(id) {
    return Number(this.q.dropTemplate.run(Number(id)).changes) > 0;
  }

  list({ q = '', limit = 100, offset = 0 } = {}) {
    const row = (r) => ({ id: r.id, lang: r.lang, at: Number(r.at), people: Number(r.people), name: r.name ?? null, title: r.title ?? '',
      chars: Object.fromEntries(LANG_IDS.map((l) => [l, r[l] == null ? null : Number(r[l])])) });
    if (!q) return { total: Number(this.q.count.get().n), rows: this.q.list.all(limit, offset).map(row) };
    const like = `%${q.replace(/[\\%_]/g, (c) => '\\' + c)}%`;
    return { total: Number(this.q.searchCount.get({ q: like }).n), rows: this.q.search.all({ q: like, limit, offset }).map(row) };
  }

  get(id) {
    const r = this.q.get.get(id);
    if (!r) return null;
    return {
      id: r.id,
      lang: r.lang,
      code: Object.fromEntries(LANG_IDS.map((l) => [l, r[l] ?? null])),
      at: Number(r.at),
      gen: r.gen,
      sv: new Uint8Array(r.sv),
    };
  }

  put(row) {
    this.q.put.run(row.id, row.lang, ...LANG_IDS.map((l) => row.code[l] ?? null), row.at, row.gen, row.sv);
  }

  touch(id, at) {
    this.q.touch.run(at, id);
  }

  stats() {
    const r = this.q.stats.get();
    const t = this.q.linkStats.get();
    const c = this.q.closedCount.get();
    const bytes = [r, this.q.titleStats.get(), t, c].reduce((n, x) => n + Number(x.bytes), 0);
    return { rooms: Number(r.rooms), bytes, visits: this.nVisits, linkTemplates: Number(t.n), closed: Number(c.n) };
  }
  closedAt(room) {
    const r = this.q.closedAt.get(room);
    return r ? Number(r.at) : null;
  }
  closeRoom(room, at, sealed = null) {
    const row = this.get(room);
    this.db.exec('BEGIN');
    try {
      this.q.drop.run(room);
      this.q.dropTitle.run(room);
      this.q.dropSeal.run(room);
      this.q.shut.run(room, at, sealed ?? null);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    this.purge();
    return row;
  }
  /** Empty the write-ahead log into the database file: until then it may hold pages as they were before a delete. */
  purge() {
    try {
      this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    } catch {} // what's deleted is deleted all the same, and the next purge tries again
  }
  sealedCode(room) {
    const c = this.q.sealedCode.get(room)?.sealed;
    return c ? new Uint8Array(c) : null;
  }
  dropSealed(room) {
    const gone = Number(this.q.dropSealed.run(room).changes) > 0;
    if (gone) this.purge();
    return gone;
  }
  closedRooms(limit = 50) {
    return this.q.closedRooms.all(limit).map((c) => ({ room: c.room, at: Number(c.at), kept: !!Number(c.kept), name: c.name ?? null }));
  }
  sealOf(room) {
    const s = this.q.sealOf.get(room);
    return s ? { pub: new Uint8Array(s.pub), closes: s.closes == null ? null : Number(s.closes), at: Number(s.at) } : null;
  }
  putSeal(room, pub, closes, at) {
    this.q.putSeal.run(room, pub, closes ?? null, at);
  }
  setCloses(room, closes) {
    return Number(this.q.setCloses.run(closes ?? null, room).changes) > 0;
  }
  dueRooms(now, limit = 50) {
    return this.q.due.all(now, limit).map((r) => r.room);
  }
  expireClosed(before, max = Infinity) {
    let n = Number(this.q.expireClosed.run(before).changes);
    const over = Number(this.q.closedCount.get().n) - max;
    if (over > 0) n += Number(this.q.trimClosed.run(over).changes);
    return n;
  }
  linkTemplate(key) {
    const t = this.q.linkGet.get(key);
    return t
      ? { id: t.id, name: t.name, lang: t.lang, code: Object.fromEntries(LANG_IDS.map((l) => [l, t[l] ?? null])), rev: Number(t.rev), made: Number(t.made), at: Number(t.at) }
      : null;
  }
  putLinkTemplate(t) {
    this.q.linkPut.run(t.id, t.name, t.lang, ...LANG_IDS.map((l) => t.code[l] || null), t.rev, t.made, t.at);
  }
  touchLinkTemplate(key, at) {
    this.q.linkTouch.run(at, key);
  }
  deleteLinkTemplate(key) {
    return Number(this.q.linkDrop.run(key).changes) > 0;
  }
  linkTemplates() {
    return this.q.linkAll.all().map((t) => ({ id: t.id, name: t.name, lang: t.lang, rev: Number(t.rev), made: Number(t.made), at: Number(t.at),
      chars: Object.fromEntries(LANG_IDS.map((l) => [l, t[l] == null ? null : Number(t[l])])) }));
  }
  expireLinkTemplates(before) {
    return Number(this.q.linkExpire.run(before).changes);
  }

  expire(before) {
    const n = Number(this.q.expire.run(before).changes);
    this.nVisits -= Number(this.q.expireVisits.run(before).changes);
    this.q.expireTitles.run(before);
    this.q.expireNames.run(before);
    this.q.expireSeals.run(before);
    this.purge();
    return n;
  }

  close() {
    try {
      this.db.close();
    } catch {}
  }
}
