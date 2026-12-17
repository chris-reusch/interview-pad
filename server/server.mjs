// Interview Pad server: serves the built web app from memory, streams the big runtimes (Pyodide, the
// Rust and C++ compilers) from disk under /vendor/, relays WebSocket frames between the browsers in
// a room (relay.mjs), and saves each room's code (store.mjs). It never runs code; the browsers do.
// Run directly (node dist/server.mjs) or import startServer() from tests.
//
// Environment: PORT (8122), HOST (127.0.0.1), PUBLIC_DIR (./public next to this file), VENDOR_DIR
// (what scripts/vendor.mjs fetched; unset means /vendor/ is 404), ALLOWED_ORIGINS (comma-separated;
// empty means "the Origin must match the Host header"), TRUST_PROXY (1: a reverse proxy in front
// sets X-Forwarded-For, so the client's address is its last entry), MAX_SOCKETS_PER_IP (16),
// DB_PATH (the SQLite file rooms' code is saved in; unset: kept in memory, gone on restart),
// MAX_DB_MB (64), ROOM_TTL_DAYS (90), NEW_ROOMS_PER_HOUR (30, per address), VENDOR_MB_PER_HOUR
// (1024, per address: how much of /vendor/ one address may download), ADMIN_PORT (unset: none; the
// private page: saved code, visits, rooms' names, templates, new rooms; admin.mjs, on HOST),
// ADMIN_HOSTS (names that page answers to, besides IP addresses), PUBLIC_URL (the site's address, for
// the links of rooms made on the private page), GEO_DB (unset: none; the IP-location database that page
// shows rough locations from: DB-IP's City Lite .mmdb, scripts/geo.mjs), NEW_TEMPLATES_PER_HOUR (20, per
// address: templates made on the site, templates.mjs), TEMPLATE_TTL_DAYS (365), GITHUB_URL (unset: none;
// where the source of this copy is, an https address: the start page links to it).
//
// The API, for templates made on the site (templates.mjs), JSON both ways:
//   POST   /api/templates                 {name, lang, code}        -> 201 {id, rev}
//   GET    /api/templates/<id>                                      -> {name, lang, code, rev, made}
//   PUT    /api/templates/<id>            {name, lang, code, rev}   -> {rev}   (409 {rev}: changed meanwhile)
//   DELETE /api/templates/<id>                                      -> 204
//   POST   /api/templates/<id>/rooms      {closeAfter}              -> 201 {room, key, closes}
//          closeAfter: minutes until the room closes by itself (CLOSE_AFTER_MIN; 0: never; default 120)
// and for what a room's maker can do with the key that came with it (relay.mjs, "Closing"):
//   POST   /api/rooms/close               {room, key}               -> {closed: true}
//   POST   /api/rooms/code                {room, key}               -> {closed, saved, lang, code, title}
//          a closed room's code (kept sealed, seal.mjs), and its name; gone if it wasn't kept
//   POST   /api/rooms/forget              {room, key}               -> {deleted: true}   that code, for good
//   POST   /api/rooms/time                {room, key}               -> {closes}   ADD_TIME_MIN more minutes
//   POST   /api/rooms/title               {room, key, title}        -> {title}
//          the name everyone in the room sees, as it's kept ("" takes it away)
// Errors are {error}: bad 400, forbidden 403 (not this site's page, or not the room's key), gone 404,
// conflict 409, too-big 413, quota/rate/slow 429, full 507.

import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { WebSocketServer } from 'ws';
import { Relay, Bucket, CLOSE } from './relay.mjs';
import { MemoryStore, SqliteStore, roomKey } from './store.mjs';
import { PROTOCOL, MAX_SV_CHARS, ROOM_KEY_RE, ADD_TIME_MIN, MAX_AHEAD_MIN, cleanTitle, decodeSv, roomOfKey } from '../web/src/schema.js';
import { sealKey, unseal } from './seal.mjs';
import { startAdmin } from './admin.mjs';
import { LinkTemplates, TemplateError, TEMPLATE_ID_RE } from './templates.mjs';
import { openGeo } from './geo.mjs';
import { CLANG_PATH } from '../web/src/versions.js';
import { CPP_PCH_PATH } from '../web/src/cpp-config.js';

export const ROOM_RE = /^[A-Za-z0-9_-]{6,64}$/;

/**
 * Who a client is, for the per-address limits: its IPv4 address, or its IPv6 address's /64 (a single
 * host usually has a whole /64, and could otherwise use a new address for every request).
 */
export function addressKey(ip) {
  ip = String(ip).replace(/%.*$/, ''); // an IPv6 zone
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(ip);
  if (mapped) return mapped[1];
  if (!net.isIPv6(ip)) return ip;
  const [head, tail] = ip.split('::');
  const groups = (s) => (s ? s.split(':').flatMap((g) => (g.includes('.') ? ['0', '0'] : [g])) : []);
  const h = groups(head);
  const all = tail === undefined ? h : [...h, ...Array(8 - h.length - groups(tail).length).fill('0'), ...groups(tail)];
  return `${all.slice(0, 4).map((g) => parseInt(g, 16).toString(16)).join(':')}::/64`;
}
const ROOM_PAGE_RE = /^\/r\/[A-Za-z0-9_-]{6,64}\/?$/;
const TEMPLATE_PAGE_RE = /^\/t\/(new|[a-km-np-z2-9]{16})\/?$/;
const API_TEMPLATES_RE = /^\/api\/templates(?:\/([^/]+)(\/rooms)?)?\/?$/;
const API_ROOMS_RE = /^\/api\/rooms\/(close|code|forget|time|title)\/?$/; // the room's id goes in the body, so no log has it
const MAX_API_BODY = 1024 * 1024; // three languages at MAX_CODE_CHARS (50,000), as JSON at its worst
const API_STATUS = { bad: 400, forbidden: 403, gone: 404, conflict: 409, 'too-big': 413, quota: 429, rate: 429, full: 507, error: 500 };

/** A request's JSON body (at most MAX_API_BODY bytes). Throws TemplateError 'bad' or 'too-big'. */
function readJson(req) {
  return new Promise((resolve, reject) => {
    if (Number(req.headers['content-length']) > MAX_API_BODY) return reject(new TemplateError('too-big'));
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      if (size > MAX_API_BODY) return; // the rest is read and dropped (the response closes the connection)
      size += c.length;
      if (size <= MAX_API_BODY) return chunks.push(c);
      chunks.length = 0;
      reject(new TemplateError('too-big'));
    });
    req.on('end', () => {
      if (size > MAX_API_BODY) return;
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null'));
      } catch {
        reject(new TemplateError('bad'));
      }
    });
    req.on('error', reject);
  });
}

/**
 * The address a request asks for. Throws if it makes no sense. Two slashes in front are part of the
 * path: on its own, `new URL` takes "//blog/" for the start page of a host called blog, and bots got
 * a 200 for whatever they tried that way. (A proxy may send the whole address, "http://...".)
 */
const requestUrl = (req) => new URL(req.url.startsWith('/') ? `http://localhost${req.url}` : req.url, 'http://localhost');

const WS_RE = /^\/ws\/([A-Za-z0-9_-]{6,64})$/;
const MAX_FRAME = 4 * 1024 * 1024;

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
};

const BASE_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Robots-Tag': 'noindex, nofollow',
  'Strict-Transport-Security': 'max-age=31536000',
  'Cross-Origin-Resource-Policy': 'same-origin',
  // Together with the page's Cross-Origin-Opener-Policy this makes the page "cross-origin isolated",
  // the condition for SharedArrayBuffer: the in-browser Rust compiler runs on several threads that
  // share memory. It also means the page may load from other sites only what they mark as fine to
  // embed (jsDelivr does, for Pyodide).
  'Cross-Origin-Embedder-Policy': 'require-corp',
  // Nothing here needs a camera, a microphone, a location or the like.
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=(), serial=(), bluetooth=(), hid=()',
};

// A host the policies below may name. WebSocket URLs need it spelled out (older Safari doesn't let
// 'self' cover them), and the workers' policies use it to allow one folder of this server rather
// than all of it.
const WS_HOST_RE = /^[A-Za-z0-9.\-:[\]]{1,255}$/;
const HOST_RE = /^[A-Za-z0-9.-]{1,253}(:\d{1,5})?$/;
const folder = (host, dir) => (HOST_RE.test(host || '') ? `${host}${dir}` : "'self'");

// The page loads everything from this server and talks only to it.
export function pageCsp(host) {
  const ws = WS_HOST_RE.test(host || '') ? ` ws://${host} wss://${host}` : '';
  return (
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; " +
    `font-src 'self'; connect-src 'self'${ws}; worker-src 'self'; object-src 'none'; ` +
    "base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
  );
}

// The workers run code someone else in the room may have typed, so each gets its own, much tighter
// policy. This is what stops that code from using the browser of whoever pressed Run to reach the
// network, their LAN, or other sites.
//
// Python: may load Pyodide, from jsDelivr or from this server's copy, and fetch nothing else. No eval,
// no other hosts, no nested workers.
export const PYODIDE_CDN = 'https://cdn.jsdelivr.net/pyodide/';
export function pyWorkerCsp(host) {
  const local = folder(host, '/vendor/pyodide/');
  return `default-src 'none'; script-src ${PYODIDE_CDN} ${local} 'wasm-unsafe-eval'; connect-src ${PYODIDE_CDN} ${local}`;
}
// JavaScript: may eval (that's how it runs the program) and nothing else: no fetch, no imports, no
// sockets, no nested workers.
export const JS_WORKER_CSP = "default-src 'none'; script-src 'unsafe-eval'";
// Rust (web/src/rust.js): the compiler's workers may fetch the compiler and the standard library and
// start each other; nothing else. The program itself runs in rust-run.js, which can't fetch, start
// workers or load anything: all it gets is stdin, stdout and stderr (a WASI shim with no files).
export const RUST_WORKER_CSP = {
  '/rust-fs.js': (host) => `default-src 'none'; connect-src ${folder(host, '/vendor/rustc/')}`,
  '/rust-rustc.js': (host) =>
    `default-src 'none'; script-src 'wasm-unsafe-eval'; connect-src ${folder(host, '/vendor/rustc/')}; ` +
    `worker-src ${folder(host, '/rust-bg.js')}`,
  // rust-bg.js compiles nothing, but rustc.wasm passes through it on its way to the threads, and Firefox
  // can't receive a compiled module where WebAssembly isn't allowed.
  '/rust-bg.js': (host) =>
    `default-src 'none'; script-src 'wasm-unsafe-eval'; worker-src ${folder(host, '/rust-thread.js')}`,
  '/rust-thread.js': () => "default-src 'none'; script-src 'wasm-unsafe-eval'",
  '/rust-run.js': () => "default-src 'none'; script-src 'wasm-unsafe-eval'",
};
// C++ (web/src/cpp.js): the compiler's worker may load the compiler (a module, which fetches its
// WebAssembly, headers and libraries) and the precompiled headers; nothing else. Its programs run in
// rust-run.js, like Rust's.
export const CPP_WORKER_CSP = {
  '/cpp-clang.js': (host) =>
    `default-src 'none'; script-src ${folder(host, CLANG_PATH)} 'wasm-unsafe-eval'; ` +
    `connect-src ${folder(host, CLANG_PATH)} ${folder(host, CPP_PCH_PATH)}`,
};

/** The page with its link to the source (GITHUB_URL) filled in, or without the link when there's no address. */
function sourceLink(html, url) {
  if (!url) return html.replace(/\s*<a id="source"[^]*?<\/a>/, '');
  const escaped = url.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
  return html.replace('href="GITHUB_URL"', () => `href="${escaped}"`);
}

/**
 * Read the whole public folder into memory, with the .br/.gz files the build wrote next to each file. The page
 * gets its link to the source on the way, so its compressed copies are made here.
 */
export function loadPublic(dir, githubUrl = '') {
  const files = new Map();
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile() && !p.endsWith('.br') && !p.endsWith('.gz')) add(p);
    }
  };
  const add = (p) => {
    const rel = '/' + path.relative(dir, p).split(path.sep).join('/');
    const page = rel === '/index.html';
    const body = page ? Buffer.from(sourceLink(fs.readFileSync(p, 'utf8'), githubUrl)) : fs.readFileSync(p);
    const hash = crypto.createHash('sha256').update(body).digest('base64url').slice(0, 22);
    const variants = { identity: { body, etag: `"${hash}"` } };
    const packed = (ext, pack) => (page ? pack(body) : fs.readFileSync(p + ext));
    if (fs.existsSync(p + '.br')) variants.br = { body: packed('.br', zlib.brotliCompressSync), etag: `"${hash}-br"` };
    if (fs.existsSync(p + '.gz')) variants.gzip = { body: packed('.gz', zlib.gzipSync), etag: `"${hash}-gz"` };
    files.set(rel, { type: TYPES[path.extname(p)] || 'application/octet-stream', variants });
  };
  walk(dir);
  return files;
}

function pickEncoding(header, variants) {
  const accepted = new Set();
  for (const part of String(header || '').split(',')) {
    const [token, ...params] = part.trim().toLowerCase().split(';');
    const q = params.map((s) => s.trim()).find((s) => s.startsWith('q='));
    if (token && !(q && Number(q.slice(2)) === 0)) accepted.add(token);
  }
  if (variants.br && accepted.has('br')) return 'br';
  if (variants.gzip && accepted.has('gzip')) return 'gzip';
  return 'identity';
}

// /vendor/<path>: big, versioned files streamed from VENDOR_DIR. Each folder name carries a version, so
// the files never change and browsers may keep them for a year. A path is plain segments that don't
// start with a dot: no "..", no hidden files (the .complete markers), nothing outside the folder.
const VENDOR_RE = /^\/vendor\/((?:[A-Za-z0-9_+~-][A-Za-z0-9._+~-]{0,200}\/){1,8}[A-Za-z0-9_+~-][A-Za-z0-9._+~-]{0,200})$/;
const VENDOR_TYPES = {
  ...TYPES,
  '.wasm': 'application/wasm',
  '.tar': 'application/x-tar',
  '.zip': 'application/zip',
  '.whl': 'application/zip',
  '.ts': 'text/plain; charset=utf-8',
};

async function plainFile(p) {
  try {
    const st = await fsp.lstat(p); // lstat: a symlink is not a plain file, so it is never followed
    return st.isFile() ? st : null;
  } catch {
    return null;
  }
}

/**
 * Serve one /vendor/ file: the .br copy to browsers that take brotli, else the file itself, else the
 * .br copy unpacked on the fly (the Rust files are kept only compressed).
 */
async function serveVendor(req, res, headers, vendorDir, rel, allow = () => true) {
  const file = path.join(vendorDir, ...rel.split('/'));
  const [raw, br] = await Promise.all([plainFile(file), plainFile(file + '.br')]);
  if (!raw && !br) return false;
  const wantsBr = pickEncoding(req.headers['accept-encoding'], { br: true }) === 'br';
  let src, st, tag;
  if (br && wantsBr) [src, st, tag] = [file + '.br', br, 'br'];
  else if (raw) [src, st, tag] = [file, raw, 'id'];
  else [src, st, tag] = [file + '.br', br, 'unbr'];
  Object.assign(headers, {
    'Content-Type': VENDOR_TYPES[path.extname(file)] || 'application/octet-stream',
    'Cache-Control': 'public, max-age=31536000, immutable',
    ETag: `"${st.size.toString(36)}-${Math.floor(st.mtimeMs).toString(36)}-${tag}"`,
    Vary: 'Accept-Encoding',
  });
  if (tag === 'br') headers['Content-Encoding'] = 'br';
  if (tag !== 'unbr') headers['Content-Length'] = st.size;
  const inm = req.headers['if-none-match'];
  if (inm && inm.split(',').some((t) => t.trim() === headers.ETag)) {
    delete headers['Content-Length'];
    res.writeHead(304, headers);
    res.end();
    return true;
  }
  if (req.method !== 'HEAD' && !allow(st.size)) {
    res.writeHead(429, { ...BASE_HEADERS, 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', 'Retry-After': '600' });
    res.end('too much downloaded from your address; try again in a few minutes\n');
    return true;
  }
  res.writeHead(200, headers);
  if (req.method === 'HEAD') {
    res.end();
    return true;
  }
  const steps = [fs.createReadStream(src)];
  if (tag === 'unbr') steps.push(zlib.createBrotliDecompress());
  pipeline(...steps, res).catch(() => res.destroy());
  return true;
}

function refuseUpgrade(socket, code) {
  socket.write(`HTTP/1.1 ${code} ${http.STATUS_CODES[code]}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  socket.destroy();
}

export async function startServer({
  port = 8122,
  host = '127.0.0.1',
  publicDir,
  vendorDir = null,
  githubUrl = '',
  allowedOrigins = [],
  trustProxy = false,
  maxSocketsPerIp = 16,
  connectBurst = 30, // new WebSocket connections per address: this many in a row,
  connectsPerSec = 0.5, // ...then this many a second
  vendorBytesPerHour = 1024 * 1024 * 1024,
  store = new MemoryStore(),
  relay: relayOpts = {},
  templates: templateOpts = {},
  apiPerSec = 5, // API requests per address: this many a second,
  apiBurst = 60, // ...after this many in a row
  log = () => {},
} = {}) {
  const source = /^https:\/\//i.test(githubUrl) && URL.canParse(githubUrl) ? new URL(githubUrl).href : '';
  if (githubUrl && !source) log('GITHUB_URL is not an https address: the start page gets no link to the source');
  const files = loadPublic(publicDir, source);
  const relay = new Relay({ ...relayOpts, store, log });
  const templates = new LinkTemplates(relay, templateOpts);
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME, perMessageDeflate: false });

  // Open sockets per client address, so that one client can't take all of the relay's connections.
  // Behind a reverse proxy every connection comes from the proxy; it says who the client is in
  // X-Forwarded-For, whose last entry is the one it added itself (Caddy replaces what clients send).
  const perIp = new Map();
  const clientAddr = (req) => {
    let a = req.socket.remoteAddress || '';
    if (trustProxy) {
      const xff = String(req.headers['x-forwarded-for'] || '').split(',').map((s) => s.trim()).filter(Boolean);
      if (xff.length) a = xff[xff.length - 1];
    }
    a = a.replace(/%.*$/, '').slice(0, 64);
    return /^::ffff:\d{1,3}(\.\d{1,3}){3}$/i.test(a) ? a.slice(7) : a; // an IPv4 address seen over IPv6
  };
  const clientIp = (req) => addressKey(clientAddr(req));
  // New WebSocket connections per address (30 in a row, then one every 2 s): opening a room with saved
  // code reads the database and may write it, so a client can't do that as fast as it likes.
  const upgrades = new Map();
  const upgradeOk = (ip) => {
    let b = upgrades.get(ip);
    if (!b) upgrades.set(ip, (b = new Bucket(connectsPerSec, connectBurst)));
    return b.take(1);
  };

  // How much of /vendor/ each address may download: plenty for a few people loading Python and Rust
  // for the first time (about 100 MB each; browsers then keep the files), not enough to tie up the
  // server's connection for long.
  const vendorUse = new Map();
  const vendorAllow = (ip) => (bytes) => {
    let b = vendorUse.get(ip);
    if (!b) vendorUse.set(ip, (b = new Bucket(vendorBytesPerHour / 3600, vendorBytesPerHour)));
    return b.take(bytes);
  };
  // API requests per address (templates, closing and naming rooms): each reads the database, and most write it.
  const apiUse = new Map();
  const apiOk = (ip) => {
    let b = apiUse.get(ip);
    if (!b) apiUse.set(ip, (b = new Bucket(apiPerSec, apiBurst)));
    return b.take(1);
  };
  // Hourly: forget addresses that are back to a full allowance, and delete rooms and templates idle
  // for too long.
  const hourly = setInterval(() => {
    for (const map of [vendorUse, upgrades, apiUse]) for (const [ip, b] of map) if (b.refill() >= b.burst) map.delete(ip);
    templates.sweep();
    const n = relay.expire();
    if (n) log(`deleted ${n} room${n === 1 ? '' : 's'} nobody had opened for ${relay.o.ttlDays} days`);
    try {
      const t = templates.expire();
      if (t) log(`deleted ${t} template${t === 1 ? '' : 's'} nobody had opened for ${templates.o.ttlDays} days`);
    } catch (err) {
      log(`storage error: ${err.message}`);
    }
  }, 3600_000);
  hourly.unref();

  const originOk = (req) => {
    const origin = req.headers.origin;
    if (!origin) return true; // not a browser (browsers always send Origin on WebSocket requests)
    if (allowedOrigins.length) return allowedOrigins.includes(origin);
    try {
      return new URL(origin).host === req.headers.host;
    } catch {
      return false;
    }
  };

  // The API: JSON, never cached, and only for this site's own pages. Browsers send Origin with every
  // request that changes something, and Sec-Fetch-Site with every request; a write must also say it
  // is JSON, which another site's page can't send here without a preflight this server never allows.
  async function api(req, res, pathname) {
    const json = (code, obj, extra = {}) => {
      res.writeHead(code, { ...BASE_HEADERS, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...extra });
      res.end(obj === undefined || req.method === 'HEAD' ? undefined : JSON.stringify(obj));
    };
    const ip = clientIp(req);
    if (!apiOk(ip)) return json(429, { error: 'slow' }, { 'Retry-After': '10' });
    const action = API_ROOMS_RE.exec(pathname)?.[1];
    const m = action ? [] : API_TEMPLATES_RE.exec(pathname);
    if (!m || (m[1] !== undefined && !TEMPLATE_ID_RE.test(m[1]))) return json(404, { error: 'gone' });
    const [, id, rooms] = m;
    const read = req.method === 'GET' || req.method === 'HEAD';
    const site = req.headers['sec-fetch-site'];
    if (site && site !== 'same-origin' && site !== 'none') return json(403, { error: 'forbidden' });
    if (!read && (!req.headers.origin || !originOk(req) || !/^application\/json\b/i.test(req.headers['content-type'] || ''))) {
      return json(403, { error: 'forbidden' });
    }
    try {
      if (action) return req.method === 'POST' ? json(200, roomAction(ip, action, await readJson(req))) : json(405, { error: 'method' }, { Allow: 'POST' });
      if (!id && req.method === 'POST') return json(201, templates.make(ip, await readJson(req)));
      if (id && !rooms && read) {
        const t = templates.get(id);
        return t ? json(200, t) : json(404, { error: 'gone' });
      }
      if (id && !rooms && req.method === 'PUT') return json(200, templates.save(ip, id, await readJson(req)));
      if (id && !rooms && req.method === 'DELETE') return templates.remove(id) ? json(204) : json(404, { error: 'gone' });
      if (id && rooms && req.method === 'POST') return json(201, templates.startRoom(ip, id, await readJson(req)));
      return json(405, { error: 'method' }, { Allow: !id ? 'POST' : rooms ? 'POST' : 'GET, HEAD, PUT, DELETE' });
    } catch (err) {
      if (err instanceof TemplateError) {
        return json(API_STATUS[err.why] ?? 400, { error: err.why, ...err.extra }, err.why === 'too-big' ? { Connection: 'close' } : {});
      }
      log(`api: ${err.message}`);
      return json(500, { error: 'error' });
    }
  }

  /** POST /api/rooms/<action> {room, key}: what a room's maker can do with its key (see the top). */
  function roomAction(ip, action, body) {
    const { room, key } = body && typeof body === 'object' ? body : {};
    if (typeof key !== 'string' || !ROOM_KEY_RE.test(key) || roomOfKey(key) !== room) throw new TemplateError('forbidden');
    if (action === 'close') {
      if (!relay.closeQuota(ip)) throw new TemplateError('quota');
      if (!relay.closeRoom(room, Date.now(), sealKey(key))) throw new TemplateError('gone');
      log('a room was closed with its key');
      return { closed: true };
    }
    if (action === 'code') {
      const closed = store.closedAt(roomKey(room));
      const sealed = closed == null ? null : store.sealedCode(roomKey(room));
      if (!sealed) throw new TemplateError('gone');
      const { lang, code, at, title = '' } = unseal(key, sealed); // no title: sealed before rooms had them
      return { closed, saved: at, lang, code, title };
    }
    if (action === 'forget') {
      if (!relay.forgetCode(room)) throw new TemplateError('gone');
      log('a closed room’s code was deleted with its key');
      return { deleted: true };
    }
    if (action === 'title') {
      if (typeof body.title !== 'string') throw new TemplateError('bad');
      if (!relay.titleQuota(ip)) throw new TemplateError('quota');
      const title = cleanTitle(body.title);
      const why = relay.setTitle(room, title);
      if (why) throw new TemplateError(why);
      return { title };
    }
    // time: ADD_TIME_MIN more minutes, and never more than MAX_AHEAD_MIN from now
    const closes = relay.closesOf(room);
    if (closes == null) throw new TemplateError('gone'); // no seal, or no closing time
    const now = Date.now();
    const next = Math.min(Math.max(closes, now) + ADD_TIME_MIN * 60_000, now + MAX_AHEAD_MIN * 60_000);
    if (!relay.setCloses(room, next)) throw new TemplateError('gone');
    return { closes: next };
  }

  const server = http.createServer((req, res) => {
    const headers = { ...BASE_HEADERS };
    const text = (code, body) => {
      res.writeHead(code, { ...headers, 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(req.method === 'HEAD' ? undefined : body);
    };
    let pathname;
    try {
      pathname = requestUrl(req).pathname;
    } catch {
      return text(400, 'bad request\n');
    }
    if (pathname.startsWith('/api/')) {
      api(req, res, pathname).catch((err) => {
        log(`api: ${err.message}`);
        if (!res.headersSent) text(500, 'error\n');
        else res.destroy();
      });
      return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      headers.Allow = 'GET, HEAD';
      return text(405, 'method not allowed\n');
    }
    if (pathname === '/healthz') return text(200, 'ok\n');
    if (pathname.startsWith('/vendor/')) {
      const m = vendorDir && VENDOR_RE.exec(pathname);
      if (!m) return text(404, 'not found\n');
      serveVendor(req, res, headers, vendorDir, m[1], vendorAllow(clientIp(req))).then(
        (found) => found || text(404, 'not found\n'),
        () => (res.headersSent ? res.destroy() : text(500, 'error\n')),
      );
      return;
    }

    const key = pathname === '/' || ROOM_PAGE_RE.test(pathname) || TEMPLATE_PAGE_RE.test(pathname) ? '/index.html' : pathname;
    const file = files.get(key);
    if (!file) return text(404, 'not found\n');

    const enc = pickEncoding(req.headers['accept-encoding'], file.variants);
    const v = file.variants[enc];
    Object.assign(headers, { 'Content-Type': file.type, 'Cache-Control': 'no-cache', ETag: v.etag, Vary: 'Accept-Encoding' });
    if (enc !== 'identity') headers['Content-Encoding'] = enc;
    if (key.endsWith('.html')) {
      headers['Content-Security-Policy'] = pageCsp(req.headers.host);
      headers['X-Frame-Options'] = 'DENY';
      headers['Cross-Origin-Opener-Policy'] = 'same-origin';
    }
    if (key === '/py-worker.js') headers['Content-Security-Policy'] = pyWorkerCsp(req.headers.host);
    if (key === '/js-worker.js') headers['Content-Security-Policy'] = JS_WORKER_CSP;
    if (RUST_WORKER_CSP[key]) headers['Content-Security-Policy'] = RUST_WORKER_CSP[key](req.headers.host);
    if (CPP_WORKER_CSP[key]) headers['Content-Security-Policy'] = CPP_WORKER_CSP[key](req.headers.host);

    const inm = req.headers['if-none-match'];
    if (inm && inm.split(',').some((t) => t.trim() === v.etag)) {
      res.writeHead(304, headers);
      return res.end();
    }
    headers['Content-Length'] = v.body.length;
    res.writeHead(200, headers);
    res.end(req.method === 'HEAD' ? undefined : v.body);
  });

  server.on('upgrade', (req, socket, head) => {
    let m = null;
    let query = new URLSearchParams();
    try {
      const url = requestUrl(req);
      m = WS_RE.exec(url.pathname);
      query = url.searchParams;
    } catch {}
    if (!m) return refuseUpgrade(socket, 404);
    if (!originOk(req)) return refuseUpgrade(socket, 403);
    const ip = clientIp(req);
    if ((perIp.get(ip) || 0) >= maxSocketsPerIp || !upgradeOk(ip)) return refuseUpgrade(socket, 429);
    perIp.set(ip, (perIp.get(ip) || 0) + 1);
    let counted = true;
    const uncount = () => {
      if (!counted) return;
      counted = false;
      const n = perIp.get(ip) - 1;
      if (n > 0) perIp.set(ip, n);
      else perIp.delete(ip);
    };
    socket.once('close', uncount); // also if the handshake never finishes
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.once('close', uncount);
      // A page from before the server saved code doesn't know about generations (relay.mjs).
      if (query.get('v') !== String(PROTOCOL)) return ws.close(CLOSE.OUTDATED, 'reload the page');
      const sv = query.get('sv');
      const join = {
        gen: query.get('gen'),
        sv: sv && sv.length <= MAX_SV_CHARS ? decodeSv(new Uint8Array(Buffer.from(sv, 'base64'))) : null,
        local: query.get('local') === '1',
        ip,
        addr: clientAddr(req),
        ua: String(req.headers['user-agent'] || ''),
      };
      if (relay.join(m[1], ws, join) == null) return;
      const s = relay.stats();
      log(`peer joined (rooms ${s.rooms}, peers ${s.connections})`);
      ws.once('close', () => {
        const s = relay.stats();
        log(`peer left (rooms ${s.rooms}, peers ${s.connections})`);
      });
    });
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });

  return {
    server,
    relay,
    templates,
    port: server.address().port,
    store,
    close: () =>
      new Promise((resolve) => {
        clearInterval(hourly);
        relay.close();
        wss.close();
        server.close(() => resolve());
        server.closeAllConnections?.();
      }),
  };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const env = process.env;
  const here = (rel) => fileURLToPath(new URL(rel, import.meta.url));
  const publicDir = path.resolve(
    env.PUBLIC_DIR || (fs.existsSync(here('./public')) ? here('./public') : here('../dist/public')),
  );
  const host = env.HOST || '127.0.0.1';
  const log = (msg) => console.log(`${new Date().toISOString()} ${msg}`);
  const vendorDir = env.VENDOR_DIR ? path.resolve(env.VENDOR_DIR) : null;
  const num = (v, dflt) => (Number(v) > 0 ? Number(v) : dflt);
  const store = env.DB_PATH ? await SqliteStore.open(path.resolve(env.DB_PATH)) : new MemoryStore();
  const app = await startServer({
    port: Number(env.PORT || 8122),
    host,
    publicDir,
    vendorDir,
    githubUrl: env.GITHUB_URL || '',
    allowedOrigins: (env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean),
    trustProxy: env.TRUST_PROXY === '1',
    maxSocketsPerIp: num(env.MAX_SOCKETS_PER_IP, 16),
    vendorBytesPerHour: num(env.VENDOR_MB_PER_HOUR, 1024) * 1024 * 1024,
    store,
    relay: {
      maxBytes: num(env.MAX_DB_MB, 64) * 1024 * 1024,
      ttlDays: num(env.ROOM_TTL_DAYS, 90),
      newRoomsPerHour: num(env.NEW_ROOMS_PER_HOUR, 30),
    },
    templates: {
      newPerHour: num(env.NEW_TEMPLATES_PER_HOUR, 20),
      ttlDays: num(env.TEMPLATE_TTL_DAYS, 365),
    },
    log,
  });
  const expired = app.relay.expire();
  app.templates.expire();
  const { rooms, bytes, linkTemplates } = store.stats();
  if (env.ADMIN_PORT) {
    const hosts = (env.ADMIN_HOSTS || '').split(',');
    const geo = env.GEO_DB ? openGeo(env.GEO_DB, log) : null;
    await startAdmin({ port: Number(env.ADMIN_PORT), host, store, relay: app.relay, templates: app.templates, hosts, publicUrl: env.PUBLIC_URL || '', geo, log });
    log(`private page (saved code, visits, names, templates) on http://${host}:${env.ADMIN_PORT}`);
  }
  log(`saved code: ${env.DB_PATH ? path.resolve(env.DB_PATH) : 'in memory only (no DB_PATH)'}; ${rooms} room${rooms === 1 ? '' : 's'}, ` +
    `${linkTemplates} template${linkTemplates === 1 ? '' : 's'} made on the site, ` +
    `${(bytes / 1048576).toFixed(1)} of ${app.relay.o.maxBytes / 1048576} MB` + (expired ? `; deleted ${expired} idle` : ''));
  const vendorNote = !vendorDir ? 'no /vendor/' : fs.existsSync(vendorDir) ? `/vendor/ from ${vendorDir}` : `/vendor/ from ${vendorDir}, which is MISSING`;
  const proxyNote = env.TRUST_PROXY === '1' ? '; client addresses from X-Forwarded-For' : '';
  log(`interview-pad listening on http://${host}:${app.port} (files from ${publicDir}; ${vendorNote}${proxyNote})`);
  for (const sig of ['SIGTERM', 'SIGINT']) {
    process.on(sig, () => {
      log(`${sig}: shutting down`);
      app.close().then(() => {
        store.close();
        process.exit(0);
      });
      setTimeout(() => process.exit(0), 2000).unref();
    });
  }
}
