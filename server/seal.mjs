// Sealing a closed room's code, so that only whoever has the room's key can read it (relay.mjs,
// "Closing"). The server never stores a room's key. From the key comes a key pair (X25519): its
// private half is made from the key whenever it's needed and never kept; its public half (sealKey) is
// kept for rooms the server made, so a room can be sealed when it closes by itself, with no key at
// hand. A room closed with its key is sealed with the public half made from that key.
//
// Sealing: a new key pair for each seal, its X25519 agreement with the room's public half, HKDF-SHA256
// to an AES-256-GCM key, and the code (JSON, deflated) encrypted with it. The sealed bytes:
//   1        version (1)
//   32       the seal's own public key
//   12       nonce
//   16       GCM tag
//   rest     the encrypted code
// Reading it back (unseal) takes the room's key, so the server can show the code only to whoever
// sends the key, and nothing on the server (the private page, the database file) can read it without.

import crypto from 'node:crypto';
import zlib from 'node:zlib';

const VERSION = 1;
const PKCS8 = Buffer.from('302e020100300506032b656e04220420', 'hex'); // X25519 private key, DER, then the 32 bytes
const SPKI = Buffer.from('302a300506032b656e032100', 'hex'); // X25519 public key, DER, then the 32 bytes
const HEAD = 1 + 32 + 12 + 16;

const privateOf = (key) =>
  crypto.createPrivateKey({
    key: Buffer.concat([PKCS8, Buffer.from(crypto.hkdfSync('sha256', Buffer.from(String(key)), Buffer.alloc(0), 'interview-pad room seal', 32))]),
    format: 'der',
    type: 'pkcs8',
  });
const rawPublic = (keyObject) => crypto.createPublicKey(keyObject).export({ format: 'der', type: 'spki' }).subarray(SPKI.length);
const publicOf = (raw) => crypto.createPublicKey({ key: Buffer.concat([SPKI, Buffer.from(raw)]), format: 'der', type: 'spki' });
const aesKey = (shared, sealPub, roomPub) =>
  Buffer.from(crypto.hkdfSync('sha256', shared, Buffer.concat([sealPub, roomPub]), 'interview-pad sealed code', 32));

/** The public half of the key pair made from room key `key` (32 bytes). */
export function sealKey(key) {
  return new Uint8Array(rawPublic(privateOf(key)));
}

/** Seal `data` (anything JSON) for the room whose public half is `pub`. */
export function seal(pub, data) {
  pub = Buffer.from(pub);
  if (pub.length !== 32) throw new Error('bad public key');
  const mine = crypto.generateKeyPairSync('x25519');
  const sealPub = rawPublic(mine.privateKey);
  const shared = crypto.diffieHellman({ privateKey: mine.privateKey, publicKey: publicOf(pub) });
  const nonce = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', aesKey(shared, sealPub, pub), nonce);
  const body = Buffer.concat([c.update(zlib.deflateRawSync(JSON.stringify(data))), c.final()]);
  return new Uint8Array(Buffer.concat([Buffer.from([VERSION]), sealPub, nonce, c.getAuthTag(), body]));
}

/** What `sealed` holds, read with room key `key`. Throws if the key isn't the room's or the bytes were changed. */
export function unseal(key, sealed) {
  const b = Buffer.from(sealed);
  if (b.length < HEAD || b[0] !== VERSION) throw new Error('not sealed code');
  const sealPub = b.subarray(1, 33);
  const priv = privateOf(key);
  const shared = crypto.diffieHellman({ privateKey: priv, publicKey: publicOf(sealPub) });
  const d = crypto.createDecipheriv('aes-256-gcm', aesKey(shared, sealPub, rawPublic(priv)), b.subarray(33, 45));
  d.setAuthTag(b.subarray(45, 61));
  const plain = Buffer.concat([d.update(b.subarray(HEAD)), d.final()]);
  return JSON.parse(zlib.inflateRawSync(plain, { maxOutputLength: 4 * 1024 * 1024 }).toString('utf8'));
}
