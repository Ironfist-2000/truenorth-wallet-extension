// The escrow relay: a mailbox on the explorer's server (truenorth-escrow-relay) through which the three wallets
// in an escrow reach each other, instead of their owners copying text around. Messages are addressed to an
// escrow key (m/88'/<coin>'/0'/4/0, escrow.js), encrypted to it and signed inside the encryption by the sender's
// escrow key. The relay sees only which key a message is for, its size and when; it holds no keys and no coins.
//
// Encryption: a fresh key pair per message; AES-256-GCM with SHA-256("truenorth-escrow-relay/v1 box" || the
// x coordinate of the shared ECDH point) as its key. Box = one-time public key (33) || nonce (12) || ciphertext.
// Signatures: compact ECDSA, low S, over SHA-256 of a UTF-8 text (the relay checks the inbox and ack ones).
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { hexToBytes, bytesToHex } from './northtx.js';

export const PREFIX = 'truenorth-escrow-relay/v1';
const utf8 = (s) => new TextEncoder().encode(s);
const b64u = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64u = (t) => Uint8Array.from(atob(t.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
const cat = (...a) => { const out = new Uint8Array(a.reduce((n, x) => n + x.length, 0)); let i = 0; for (const x of a) { out.set(x, i); i += x.length; } return out; };

export const signText = (privateKey, text) => bytesToHex(secp256k1.sign(sha256(utf8(text)), privateKey, { prehash: false, format: 'compact', lowS: true }));
const verifyText = (publicKeyHex, text, sigHex) => {
  try { return secp256k1.verify(hexToBytes(sigHex), sha256(utf8(text)), hexToBytes(publicKeyHex), { prehash: false, format: 'compact', lowS: true }); } catch { return false; }
};

async function aesKey(sharedPoint, use) {
  const raw = sha256(cat(utf8(`${PREFIX} box`), sharedPoint.slice(1)));
  return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, [use]);
}

// What the signature inside a message covers: everything in it, so nothing can be moved to another message.
const signedPart = (m) => `${PREFIX} msg ${JSON.stringify([m.type, m.from, m.to, m.t, m.body])}`;

/** Seals { type, body } from `sender` ({ privateKey, publicKey }) to the escrow key `toHex`. Returns the box text. */
export async function seal(sender, toHex, type, body) {
  const m = { v: 1, type, from: bytesToHex(sender.publicKey), to: toHex, t: Math.floor(Date.now() / 1000), body };
  m.sig = signText(sender.privateKey, signedPart(m));
  const eph = secp256k1.utils.randomSecretKey();
  const key = await aesKey(secp256k1.getSharedSecret(eph, hexToBytes(toHex), true), 'encrypt');
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, utf8(JSON.stringify(m))));
  return b64u(cat(secp256k1.getPublicKey(eph, true), iv, ct));
}

/** Opens a box addressed to `me` ({ privateKey, publicKey }): { type, from, t, body }, or null if it can't be
 * read, isn't for this key, or its signature doesn't match its sender. */
export async function open(me, box) {
  try {
    const raw = unb64u(box);
    const key = await aesKey(secp256k1.getSharedSecret(me.privateKey, raw.slice(0, 33), true), 'decrypt');
    const m = JSON.parse(new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: raw.slice(33, 45) }, key, raw.slice(45))));
    if (m.v !== 1 || m.to !== bytesToHex(me.publicKey) || !/^0[23][0-9a-f]{64}$/.test(m.from) || !verifyText(m.from, signedPart(m), m.sig)) return null;
    return { type: m.type, from: m.from, t: m.t, body: m.body };
  } catch { return null; }
}

// ---------------------------------------------------------------- the relay's three calls

async function call(base, path, payload) {
  let res;
  try {
    res = await fetch(`${base}${path}`, { method: 'POST', cache: 'no-store', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload), signal: AbortSignal.timeout(20000) });
  } catch { throw new Error('The escrow relay is not responding.'); }
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.ok) throw new Error(body.error || `The escrow relay answered HTTP ${res.status}.`);
  return body;
}

export const send = (base, toHex, box) => call(base, '/v1/send', { to: toHex, box });

export async function inbox(base, me) {
  const key = bytesToHex(me.publicKey), ts = Math.floor(Date.now() / 1000);
  return (await call(base, '/v1/inbox', { key, ts, sig: signText(me.privateKey, `${PREFIX} inbox ${key} ${ts}`) })).messages;
}

export async function ack(base, me, ids) {
  if (!ids.length) return;
  const key = bytesToHex(me.publicKey), ts = Math.floor(Date.now() / 1000);
  await call(base, '/v1/ack', { key, ts, ids, sig: signText(me.privateKey, `${PREFIX} ack ${key} ${ts} ${ids.join(',')}`) });
}
