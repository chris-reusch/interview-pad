// IP locations (server/geo.mjs): the MaxMind DB reader against small files made here (each record
// size, IPv4 and IPv6 trees, pointers of each length, every value type), then against mmdb-lib on the
// real DB-IP file when it's here (~/interview-pad/geo, or GEO_DB), the labels, and the private page's
// Location column.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { Geo, ipBytes } from '../server/geo.mjs';
import { startAdmin } from '../server/admin.mjs';
import { MemoryStore, roomKey } from '../server/store.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ip-geo-'));
process.on('exit', () => fs.rmSync(tmp, { recursive: true, force: true }));

// ---------------------------------------------------------------- a MaxMind DB writer, for the tests

/** Encodes values as a MaxMind DB data section; a string seen before becomes a pointer to it. */
function encoder({ pointers = true } = {}) {
  const parts = [];
  let pos = 0;
  const seen = new Map();
  const put = (b) => {
    parts.push(b);
    pos += b.length;
  };
  const head = (type, size) => {
    const ext = type > 7;
    let first = (ext ? 0 : type) << 5;
    let extra = [];
    if (size < 29) first |= size;
    else if (size < 285) (first |= 29), (extra = [size - 29]);
    else if (size < 65821) (first |= 30), (extra = [(size - 285) >> 8, (size - 285) & 255]);
    else (first |= 31), (extra = [(size - 65821) >> 16, ((size - 65821) >> 8) & 255, (size - 65821) & 255]);
    put(Buffer.from([first, ...(ext ? [type - 7] : []), ...extra]));
  };
  const pointer = (p) => {
    if (p < 2048) return put(Buffer.from([0x20 | (p >> 8), p & 255]));
    if (p < 526336) return put(Buffer.from([0x28 | ((p - 2048) >> 16), ((p - 2048) >> 8) & 255, (p - 2048) & 255]));
    const n = p - 526336;
    put(Buffer.from([0x30 | Math.floor(n / 2 ** 24), (n >> 16) & 255, (n >> 8) & 255, n & 255]));
  };
  const uint = (type, n) => {
    const bytes = [];
    for (let x = BigInt(n); x > 0n; x >>= 8n) bytes.unshift(Number(x & 255n));
    head(type, bytes.length);
    put(Buffer.from(bytes));
  };
  const value = (v) => {
    if (typeof v === 'string') {
      if (pointers && seen.has(v)) return pointer(seen.get(v));
      seen.set(v, pos);
      const b = Buffer.from(v);
      head(2, b.length);
      put(b);
    } else if (typeof v === 'boolean') head(14, v ? 1 : 0);
    else if (typeof v === 'bigint') uint(9, v);
    else if (Number.isInteger(v) && v >= 0) uint(v < 65536 ? 5 : 6, v);
    else if (Number.isInteger(v)) {
      head(8, 4);
      const b = Buffer.alloc(4);
      b.writeInt32BE(v);
      put(b);
    } else if (typeof v === 'number') {
      head(3, 8);
      const b = Buffer.alloc(8);
      b.writeDoubleBE(v);
      put(b);
    } else if (Buffer.isBuffer(v)) {
      head(4, v.length);
      put(v);
    } else if (Array.isArray(v)) {
      head(11, v.length);
      v.forEach(value);
    } else {
      const keys = Object.keys(v);
      head(7, keys.length);
      for (const k of keys) {
        value(k);
        value(v[k]);
      }
    }
  };
  return { value, pos: () => pos, bytes: () => Buffer.concat(parts) };
}

/** A MaxMind DB file with `nets`: [[address, prefix length, value]] (disjoint). */
function makeMmdb(file, { nets, recordSize, ipVersion = 6 }) {
  const root = [null, null];
  for (const [addr, len0, v] of nets) {
    let b = ipBytes(addr);
    let len = len0;
    if (b.length === 4 && ipVersion === 6) (b = Buffer.concat([Buffer.alloc(12), b])), (len += 96);
    let node = root;
    for (let i = 0; i < len; i++) {
      const bit = (b[i >> 3] >> (7 - (i & 7))) & 1;
      if (i === len - 1) node[bit] = { v };
      else node = Array.isArray(node[bit]) ? node[bit] : (node[bit] = [null, null]);
    }
  }
  const nodes = [];
  const index = new Map();
  for (let queue = [root]; queue.length; ) {
    const n = queue.shift();
    index.set(n, nodes.length);
    nodes.push(n);
    for (const c of n) if (Array.isArray(c)) queue.push(c);
  }
  const data = encoder();
  const at = new Map();
  for (const n of nodes) for (const c of n) if (c && !Array.isArray(c) && !at.has(c)) (at.set(c, data.pos()), data.value(c.v));
  const rec = (c) => (Array.isArray(c) ? index.get(c) : c ? nodes.length + 16 + at.get(c) : nodes.length);
  const nb = recordSize / 4;
  const tree = Buffer.alloc(nodes.length * nb);
  nodes.forEach(([l, r], i) => {
    const [L, R, o] = [rec(l), rec(r), i * nb];
    if (recordSize === 24) tree.writeUIntBE(L, o, 3), tree.writeUIntBE(R, o + 3, 3);
    else if (recordSize === 28) {
      tree.writeUIntBE(L & 0xffffff, o, 3);
      tree[o + 3] = ((L >>> 24) << 4) | (R >>> 24);
      tree.writeUIntBE(R & 0xffffff, o + 4, 3);
    } else tree.writeUInt32BE(L, o), tree.writeUInt32BE(R, o + 4);
  });
  const meta = encoder({ pointers: false });
  meta.value({
    node_count: nodes.length, record_size: recordSize, ip_version: ipVersion, database_type: 'Test-City',
    languages: ['en'], binary_format_major_version: 2, binary_format_minor_version: 0, build_epoch: 1796092966n,
    description: { en: 'made by geo.test.mjs' },
  });
  fs.writeFileSync(file, Buffer.concat([tree, Buffer.alloc(16), data.bytes(), Buffer.from('abcdef4d61784d696e642e636f6d', 'hex'), meta.bytes()]));
}

const place = (city, region, country, iso) => ({
  city: { names: { en: city } },
  subdivisions: [{ names: { en: region, de: region } }],
  country: { iso_code: iso, names: { en: country } },
});

// Strings that later values point back to, from near the start (1-byte pointers), past 2 KB (2-byte)
// and past 512 KB (3-byte).
const NETS = [
  ['10.0.0.0', 8, { names: { en: 'Near' }, filler: 'x'.repeat(3000) }],
  ['11.0.0.0', 8, { ...place('Toronto', 'Ontario', 'Canada', 'CA'), filler: 'y'.repeat(600_000) }],
  ['12.0.0.0', 8, place('Nairobi', 'Nairobi County', 'Kenya', 'KE')],
  ['8.8.8.0', 24, { ...place('Ashburn', 'Virginia', 'United States', 'US'), location: { latitude: 39.0438, longitude: -77.4874 } }],
  ['203.0.113.0', 24, { country: { iso_code: 'SG', names: { en: 'Singapore' } }, city: { names: { en: 'Singapore' } } }],
  ['198.51.100.0', 24, { n16: 513, n32: 70000, n64: 2n ** 60n, neg: -5, yes: true, no: false, blob: Buffer.from([1, 2, 3]), list: ['Near', 1.5], empty: {}, long: 'z'.repeat(70000) }],
  ['2001:db8::', 32, place('Berlin', 'Land Berlin', 'Germany', 'DE')],
  ['2001:db9:1::', 48, { country: { iso_code: 'FR' } }],
];

for (const recordSize of [24, 28, 32]) {
  test(`the reader: ${recordSize}-bit records, IPv6 tree with IPv4 inside, pointers, every type`, () => {
    const file = path.join(tmp, `t${recordSize}.mmdb`);
    makeMmdb(file, { nets: NETS, recordSize });
    const g = new Geo(file);
    try {
      assert.equal(g.meta.database_type, 'Test-City');
      assert.equal(g.describe(), 'Test-City, built 2026-12-01');
      for (const [addr, , v] of NETS) assert.deepEqual(g.lookup(addr), v, addr);
      assert.deepEqual(g.lookup('8.8.8.200'), NETS[3][2]);
      assert.deepEqual(g.lookup('11.255.255.255'), NETS[1][2]);
      assert.deepEqual(g.lookup('2001:db8:ffff::1'), NETS[6][2]);
      assert.deepEqual(g.lookup('::ffff:8.8.8.8'), null); // only ::8.8.8.8 is in this tree
      assert.deepEqual(g.lookup('::8.8.8.8'), NETS[3][2]);
      for (const nowhere of ['8.8.9.1', '9.255.255.255', '13.0.0.0', '2001:db7::1', '2001:db9:2::', '::', 'not an address', '']) {
        assert.equal(g.lookup(nowhere), null, nowhere);
      }
      assert.equal(g.where('8.8.8.8'), 'Ashburn, Virginia, United States');
      assert.equal(g.where('203.0.113.9'), 'Singapore'); // "Singapore, Singapore" once
      assert.equal(g.where('2001:db8::42'), 'Berlin, Land Berlin, Germany');
      assert.equal(g.where('2001:db9:1::5'), 'FR'); // no names: the country code
      assert.equal(g.where('8.8.9.1'), null);
      assert.equal(g.where('10.1.2.3'), 'private network'); // never looked up
      assert.equal(g.where('192.168.1.1'), 'private network');
      assert.equal(g.where('172.20.0.1'), 'private network');
      assert.equal(g.where('172.32.0.1'), null);
      assert.equal(g.where('100.64.1.2'), 'tailnet or carrier network');
      assert.equal(g.where('fd7a:115c:a1e0::1'), 'tailnet');
      assert.equal(g.where('fd00::1'), 'private network');
      assert.equal(g.where('fe80::1'), 'link-local');
      assert.equal(g.where('127.0.0.1'), 'this server');
      assert.equal(g.where('::1'), 'this server');
    } finally {
      g.close();
    }
  });
}

test('the reader: an IPv4-only tree, and files that are not MaxMind DBs', () => {
  const file = path.join(tmp, 'v4.mmdb');
  makeMmdb(file, { nets: NETS.slice(0, 6), recordSize: 24, ipVersion: 4 });
  const g = new Geo(file);
  assert.deepEqual(g.lookup('12.1.2.3'), NETS[2][2]);
  assert.equal(g.lookup('2001:db8::1'), null);
  g.close();
  fs.writeFileSync(path.join(tmp, 'junk.mmdb'), crypto.randomBytes(5000));
  assert.throws(() => new Geo(path.join(tmp, 'junk.mmdb')), /not a MaxMind DB/);
  assert.throws(() => new Geo(path.join(tmp, 'missing.mmdb')), /ENOENT/);
});

test('ipBytes', () => {
  assert.deepEqual([...ipBytes('1.2.3.4')], [1, 2, 3, 4]);
  assert.equal(ipBytes('2001:db8::1').toString('hex'), '20010db8000000000000000000000001');
  assert.equal(ipBytes('::').toString('hex'), '0'.repeat(32));
  assert.equal(ipBytes('fe80::').toString('hex'), 'fe80' + '0'.repeat(28));
  assert.equal(ipBytes('::ffff:1.2.3.4').toString('hex'), '00000000000000000000ffff01020304');
  assert.equal(ipBytes('1:2:3:4:5:6:7:8').toString('hex'), '00010002000300040005000600070008');
  for (const bad of ['', '1.2.3', '1.2.3.256', 'example.com', '1::2::3', null]) assert.equal(ipBytes(bad), null, String(bad));
});

// ---------------------------------------------------------------- the real file, against mmdb-lib

const real = process.env.GEO_DB || path.join(os.homedir(), 'interview-pad/geo/dbip-city-lite.mmdb');
test('the real DB-IP file: the same answers as mmdb-lib', { skip: !fs.existsSync(real) && `no ${real}` }, async () => {
  const mod = await import('mmdb-lib');
  const Reader = mod.Reader ?? mod.default.Reader;
  const ref = new Reader(fs.readFileSync(real));
  const g = new Geo(real);
  try {
    const rnd = (n) => crypto.randomBytes(n);
    const v4 = Array.from({ length: 20000 }, () => [...rnd(4)].join('.'));
    // IPv6: mostly where addresses are handed out (2000::/3), some anywhere.
    const v6 = Array.from({ length: 6000 }, (_, i) => {
      const b = rnd(16);
      if (i % 6) b[0] = 0x20 | (b[0] & 0x1f);
      if (i % 3 === 1) (b[0] = 0x2a), (b[1] &= 0x0f); // 2a00::/12 (RIPE), well filled
      return [...Array(8)].map((_, j) => b.readUInt16BE(j * 2).toString(16)).join(':');
    });
    const known = ['8.8.8.8', '1.1.1.1', '9.9.9.9', '2001:4860:4860::8888', '2606:4700:4700::1111', '0.0.0.0', '255.255.255.255', '::'];
    let found = { 4: 0, 6: 0 };
    for (const ip of [...known, ...v4, ...v6]) {
      const want = ref.get(ip);
      assert.deepEqual(g.lookup(ip), want, ip);
      if (want) found[ip.includes(':') ? 6 : 4]++;
    }
    assert.ok(found[4] > 10000, `only ${found[4]} IPv4 addresses found`);
    assert.ok(found[6] > 500, `only ${found[6]} IPv6 addresses found`);
    assert.match(g.where('8.8.8.8'), /, United States$/);
  } finally {
    g.close();
  }
});

// ---------------------------------------------------------------- the private page

test('the private page shows where visitors are, says where that comes from, and copes without it', async () => {
  const s = new MemoryStore();
  const k = roomKey('somewhere');
  s.visit(k, '8.8.8.8', 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36', 1000);
  s.visit(k, '203.0.113.7', '', 2000);
  s.visit(k, '198.18.0.1', '', 3000);
  const where = { '8.8.8.8': 'Ashburn, Virginia, <United States>', '203.0.113.7': null };
  const geo = {
    where: (ip) => {
      if (ip === '198.18.0.1') throw new Error('read failed');
      return where[ip];
    },
    describe: () => 'DBIP-City-Lite, built 2026-12-01',
  };
  const logged = [];
  const get = async (server, p) => {
    const port = server.address().port;
    return new Promise((resolve, reject) => {
      http.get({ host: '127.0.0.1', port, path: p }, (res) => {
        let b = '';
        res.on('data', (c) => (b += c));
        res.on('end', () => resolve(b));
      }).on('error', reject);
    });
  };
  const withGeo = await startAdmin({ port: 0, store: s, geo, log: (m) => logged.push(m) });
  const without = await startAdmin({ port: 0, store: s });
  try {
    for (const p of [`/room/${k}`, '/']) {
      const page = await get(withGeo, p);
      assert.match(page, /<th>Where \(roughly\)<\/th>/);
      assert.match(page, /Ashburn, Virginia, &lt;United States&gt;/);
      assert.equal(page.match(/<td>not known<\/td>/g)?.length, 2, p); // unknown, and the failed lookup
      assert.match(page, /<a href="https:\/\/db-ip\.com"[^>]*>IP Geolocation by DB-IP<\/a>/);
      assert.match(page, /DBIP-City-Lite, built 2026-12-01/);
      const plain = await get(without, p);
      assert.doesNotMatch(plain, /Where \(roughly\)|db-ip/);
      assert.match(plain, /8\.8\.8\.8/);
    }
    assert.ok(logged.some((m) => /read failed/.test(m)));
  } finally {
    withGeo.close();
    without.close();
  }
});
