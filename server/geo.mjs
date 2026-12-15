// Roughly where an internet address is (city, region, country), for the private page's visit lists,
// from DB-IP's free "IP to City Lite" database (CC BY 4.0, https://db-ip.com; scripts/geo.mjs fetches
// it). Addresses are looked up in that file, on the server: none is ever sent anywhere.
//
// The file is a MaxMind DB (.mmdb, https://maxmind.github.io/MaxMind-DB/): a binary search tree over
// the address bits, then a data section of typed values. It is ~125 MB and the container has 256 MB,
// so it's read in place, never loaded whole: positioned reads into one fixed 1 MB block cache, so
// lookups allocate next to nothing. Answers are cached per address.

import fs from 'node:fs';
import net from 'node:net';

const MARKER = Buffer.from('abcdef4d61784d696e642e636f6d', 'hex'); // "\xAB\xCD\xEFMaxMind.com"
const BLOCK = 4096;
const MAX_BLOCKS = 256;
const MAX_CACHED = 5000;
const MAX_DEPTH = 32;

/** An address as bytes (4 or 16), or null. */
export function ipBytes(ip) {
  if (net.isIPv4(ip)) return Buffer.from(ip.split('.').map(Number));
  if (!net.isIPv6(ip)) return null;
  let s = ip.replace(/%.*$/, '');
  const v4 = /^(.*:)(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(s);
  if (v4) s = `${v4[1]}${((+v4[2] << 8) | +v4[3]).toString(16)}:${((+v4[4] << 8) | +v4[5]).toString(16)}`;
  const [head, rest] = s.split('::');
  const h = head ? head.split(':') : [];
  const r = rest === undefined ? null : rest ? rest.split(':') : [];
  const groups = r === null ? h : [...h, ...Array(8 - h.length - r.length).fill('0'), ...r];
  if (groups.length !== 8) return null;
  const b = Buffer.alloc(16);
  groups.forEach((g, i) => b.writeUInt16BE(parseInt(g, 16), i * 2));
  return b;
}

/** Addresses no database places: this server, private networks, a tailnet (Tailscale). */
function special(b) {
  if (b.length === 4) {
    if (b[0] === 127) return 'this server';
    if (b[0] === 10 || (b[0] === 172 && (b[1] & 0xf0) === 16) || (b[0] === 192 && b[1] === 168)) return 'private network';
    if (b[0] === 100 && (b[1] & 0xc0) === 64) return 'tailnet or carrier network';
    return null;
  }
  if (b.every((x, i) => x === (i === 15 ? 1 : 0))) return 'this server';
  if ((b[0] & 0xfe) === 0xfc) return b[0] === 0xfd && b[1] === 0x7a && b[2] === 0x11 && b[3] === 0x5c ? 'tailnet' : 'private network';
  if (b[0] === 0xfe && (b[1] & 0xc0) === 0x80) return 'link-local';
  return null;
}

export class Geo {
  /** Opens a .mmdb file; throws if it isn't one. */
  constructor(file) {
    this.file = file;
    this.fd = fs.openSync(file, 'r');
    this.pool = Buffer.alloc(MAX_BLOCKS * BLOCK);
    this.slots = new Map(); // block number -> its slot in the pool, least recently used first
    this.cache = new Map();
    try {
      this.size = fs.fstatSync(this.fd).size;
      const tail = Math.min(this.size, 128 * 1024);
      const at = this.read(this.size - tail, tail).lastIndexOf(MARKER);
      if (at < 0) throw new Error('not a MaxMind DB file');
      const metaStart = this.size - tail + at + MARKER.length;
      this.meta = this.decode(metaStart, metaStart)[0];
      const { node_count: nodes, record_size: bits, ip_version: v } = this.meta;
      if (!Number.isInteger(nodes) || ![24, 28, 32].includes(bits) || ![4, 6].includes(v)) throw new Error('unexpected metadata');
      this.nodes = nodes;
      this.bits = bits;
      this.nodeBytes = bits / 4;
      this.treeSize = nodes * this.nodeBytes;
      this.dataStart = this.treeSize + 16;
      if (this.dataStart > metaStart) throw new Error('search tree runs past the data');
      this.v4Root = null;
    } catch (err) {
      fs.closeSync(this.fd);
      throw err;
    }
  }

  close() {
    fs.closeSync(this.fd);
  }

  /** "DBIP-City-Lite, built 2026-12-01" */
  describe() {
    const built = this.meta.build_epoch ? new Date(Number(this.meta.build_epoch) * 1000).toISOString().slice(0, 10) : '?';
    return `${this.meta.database_type}, built ${built}`;
  }

  read(pos, len) {
    const b = Buffer.alloc(len);
    const n = fs.readSync(this.fd, b, 0, len, pos);
    return n === len ? b : b.subarray(0, n);
  }

  /**
   * `len` bytes at `off`. Within one block, a view into the cache, good only until the next read:
   * use it at once, and copy what you keep.
   */
  bytes(off, len) {
    if (off < 0 || off + len > this.size) throw new Error('read past the end of the file');
    const i = Math.floor(off / BLOCK);
    if (Math.floor((off + len - 1) / BLOCK) !== i) return this.read(off, len);
    let slot = this.slots.get(i);
    if (slot === undefined) {
      if (this.slots.size < MAX_BLOCKS) slot = this.slots.size;
      else {
        const [old, free] = this.slots.entries().next().value;
        this.slots.delete(old);
        slot = free;
      }
      fs.readSync(this.fd, this.pool, slot * BLOCK, Math.min(BLOCK, this.size - i * BLOCK), i * BLOCK);
    } else {
      this.slots.delete(i); // most recently used last
    }
    this.slots.set(i, slot);
    const s = slot * BLOCK + off - i * BLOCK;
    return this.pool.subarray(s, s + len);
  }

  /** The record (`bit` 0: left, 1: right) of a search tree node. */
  record(node, bit) {
    const b = this.bytes(node * this.nodeBytes, this.nodeBytes);
    if (this.bits === 24) return bit ? b.readUIntBE(3, 3) : b.readUIntBE(0, 3);
    if (this.bits === 28) return bit ? ((b[3] & 0x0f) << 24) | b.readUIntBE(4, 3) : ((b[3] & 0xf0) << 20) | b.readUIntBE(0, 3);
    return bit ? b.readUInt32BE(4) : b.readUInt32BE(0);
  }

  /** Decode the value at file offset `off`; pointers count from `base`. Returns [value, next offset]. */
  decode(off, base = this.dataStart, depth = 0) {
    if (depth > MAX_DEPTH) throw new Error('data nested too deep');
    const ctrl = this.bytes(off++, 1)[0];
    let type = ctrl >> 5;
    if (type === 1) {
      const ss = (ctrl >> 3) & 3;
      const v = ctrl & 7;
      const b = this.bytes(off, ss + 1);
      off += ss + 1;
      const p =
        ss === 0 ? (v << 8) | b[0]
        : ss === 1 ? ((v << 16) | (b[0] << 8) | b[1]) + 2048
        : ss === 2 ? (v * 2 ** 24 + b.readUIntBE(0, 3)) + 526336
        : b.readUInt32BE(0);
      return [this.decode(base + p, base, depth + 1)[0], off];
    }
    if (type === 0) type = 7 + this.bytes(off++, 1)[0];
    let size = ctrl & 0x1f;
    if (size >= 29) {
      const n = size - 28;
      const b = this.bytes(off, n);
      off += n;
      size = n === 1 ? 29 + b[0] : n === 2 ? 285 + b.readUInt16BE(0) : 65821 + b.readUIntBE(0, 3);
    }
    switch (type) {
      case 2: // UTF-8 string
        return [this.bytes(off, size).toString('utf8'), off + size];
      case 3: // double
        return [this.bytes(off, 8).readDoubleBE(0), off + 8];
      case 4: // bytes
        return [Buffer.from(this.bytes(off, size)), off + size];
      case 5: // uint16
      case 6: // uint32
      case 9: // uint64
      case 10: { // uint128
        let n = 0n;
        for (const x of this.bytes(off, size)) n = (n << 8n) | BigInt(x);
        return [n <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(n) : n, off + size];
      }
      case 7: { // map
        const m = {};
        for (let i = 0; i < size; i++) {
          let k, v;
          [k, off] = this.decode(off, base, depth + 1);
          [v, off] = this.decode(off, base, depth + 1);
          m[k] = v;
        }
        return [m, off];
      }
      case 8: // int32
        return [size ? this.bytes(off, size).readIntBE(0, size) : 0, off + size];
      case 11: { // array
        const a = [];
        for (let i = 0; i < size; i++) {
          let v;
          [v, off] = this.decode(off, base, depth + 1);
          a.push(v);
        }
        return [a, off];
      }
      case 14: // boolean
        return [size !== 0, off];
      case 15: // float
        return [this.bytes(off, 4).readFloatBE(0), off + 4];
      default:
        throw new Error(`unknown data type ${type}`);
    }
  }

  /** The database's record for an address, or null. */
  lookup(ip) {
    const b = typeof ip === 'string' ? ipBytes(ip) : ip;
    if (!b || (b.length === 16 && this.meta.ip_version === 4)) return null;
    let node = 0;
    if (b.length === 4 && this.meta.ip_version === 6) {
      // IPv4 addresses sit in the IPv6 tree as ::a.b.c.d: 96 zero bits first.
      if (this.v4Root === null) {
        let n = 0;
        for (let i = 0; i < 96 && n < this.nodes; i++) n = this.record(n, 0);
        this.v4Root = n;
      }
      node = this.v4Root;
    }
    for (let i = 0; i < b.length * 8 && node < this.nodes; i++) node = this.record(node, (b[i >> 3] >> (7 - (i & 7))) & 1);
    if (node <= this.nodes) return null; // not in it
    return this.decode(this.treeSize + (node - this.nodes))[0];
  }

  /** "Toronto, Ontario, Canada"; a word for private addresses; null when it isn't known. */
  where(ip) {
    if (this.cache.has(ip)) return this.cache.get(ip);
    const b = ipBytes(String(ip));
    let out = b ? special(b) : null;
    if (b && !out) {
      const r = this.lookup(b);
      const en = (x) => (typeof x?.names?.en === 'string' ? x.names.en : null);
      const parts = [en(r?.city), en(r?.subdivisions?.[0]), en(r?.country) ?? r?.country?.iso_code ?? null].filter(Boolean);
      out = parts.filter((p, i) => i === 0 || p.toLowerCase() !== parts[i - 1].toLowerCase()).join(', ') || null;
    }
    if (this.cache.size >= MAX_CACHED) this.cache.delete(this.cache.keys().next().value);
    this.cache.set(ip, out);
    return out;
  }
}

/** Open the database at `file`, or say why not (the private page then shows no locations). */
export function openGeo(file, log = () => {}) {
  try {
    const geo = new Geo(file);
    log(`IP locations: ${file} (${geo.describe()})`);
    return geo;
  } catch (err) {
    log(`IP locations off: ${file}: ${err.message}`);
    return null;
  }
}
