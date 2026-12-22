// TrueNorth (NORTH) payments built and signed in the browser.
//
// A P2QRH output is OP_2 <32-byte commitment> (see northkeys.js). Spending one with
// scheme 0x01 (secp256k1 Schnorr, the only scheme active at launch) is a Taproot-style
// key-path spend (TrueNorth doc/p2qrh.md):
//   - the message is the BIP-341 signature hash, SIGHASH_DEFAULT, no annex
//   - the signature is BIP-340 Schnorr with the untweaked private key
//   - the witness is [signature (64 bytes), x-only public key (32), scheme id 0x01]
// The BIP-341 hash commits to the amount and script of every input, so callers must
// pass the exact output being spent for each input.
//
// Amounts are BigInt miettes (1 NORTH = 100,000,000 miettes) throughout.
import { schnorr } from '@noble/curves/secp256k1.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bech32, bech32m } from '@scure/base';
import { addressFromXonly, NETWORKS } from './northkeys.js';

export const MIETTES_PER_NORTH = 100_000_000n;
const SCHEME_SCHNORR = 0x01;
// Below this an output costs more to spend than it is worth; the node won't relay it.
export const DUST_LIMIT = 330n;

// ---------------------------------------------------------------- bytes

const concat = (...parts) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let i = 0;
  for (const p of parts) { out.set(p, i); i += p.length; }
  return out;
};
const u32le = (n) => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, n, true); return b; };
const u64le = (n) => { const b = new Uint8Array(8); new DataView(b.buffer).setBigUint64(0, BigInt(n), true); return b; };
function compactSize(n) {
  if (n < 0xfd) return Uint8Array.of(n);
  if (n <= 0xffff) return Uint8Array.of(0xfd, n & 0xff, n >> 8);
  return concat(Uint8Array.of(0xfe), u32le(n));
}
export const hexToBytes = (h) => Uint8Array.from(h.match(/../g) || [], (x) => parseInt(x, 16));
export const bytesToHex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
const reversed = (b) => Uint8Array.from(b).reverse();
const taggedHash = (tag, msg) => { const t = sha256(new TextEncoder().encode(tag)); return sha256(concat(t, t, msg)); };

// ---------------------------------------------------------------- addresses

// Output script for any SegWit address of this network: P2QRH (v2), Taproot (v1) or v0.
export function scriptFromAddress(address, net = NETWORKS.main) {
  const trimmed = address.trim();
  const bad = (why) => new Error(why);
  // bech32 addresses are all lower case or all upper case; a mix is a mistyped (or tampered) address
  if (/[a-z]/.test(trimmed) && /[A-Z]/.test(trimmed)) throw bad('That address is not valid (check for a typo).');
  const lower = trimmed.toLowerCase();
  if (!lower.startsWith(net.hrp + '1')) throw bad(`Not a ${net.hrp === 'north' ? 'TrueNorth' : 'test network'} address.`);
  let decoded = null, words, encoding;
  try { decoded = bech32m.decode(lower, 120); encoding = bech32m; } catch { /* maybe v0 */ }
  if (!decoded) {
    try { decoded = bech32.decode(lower, 120); encoding = bech32; } catch { throw bad('That address is not valid (check for a typo).'); }
  }
  if (decoded.prefix !== net.hrp) throw bad('That address is for another network.');
  words = decoded.words;
  const witnessVersion = words[0];
  // BIP-350: v0 uses bech32, v1 and later bech32m; anything else is a mistyped address.
  if ((witnessVersion === 0) !== (encoding === bech32)) throw bad('That address is not valid (check for a typo).');
  const program = encoding.fromWords(words.slice(1));
  const okLength = witnessVersion === 0 ? (program.length === 20 || program.length === 32) : program.length === 32;
  if (witnessVersion > 2 || !okLength) throw bad('That address type is not supported.');
  const opVersion = witnessVersion === 0 ? 0x00 : 0x50 + witnessVersion;
  return concat(Uint8Array.of(opVersion, program.length), program);
}

// ---------------------------------------------------------------- transactions
//
// tx = { version, locktime, inputs: [{ txid, vout, sequence, witness? }], outputs: [{ amount, script }] }
// txid is display hex (as the node prints it).

function serializeOutputs(outputs) {
  return concat(...outputs.map((o) => concat(u64le(o.amount), compactSize(o.script.length), o.script)));
}
const outpoint = (i) => concat(reversed(hexToBytes(i.txid)), u32le(i.vout));

export function serialize(tx, withWitness = true) {
  const ins = concat(compactSize(tx.inputs.length), ...tx.inputs.map((i) => concat(outpoint(i), Uint8Array.of(0), u32le(i.sequence))));
  const outs = concat(compactSize(tx.outputs.length), serializeOutputs(tx.outputs));
  const hasWitness = withWitness && tx.inputs.some((i) => i.witness && i.witness.length);
  if (!hasWitness) return concat(u32le(tx.version), ins, outs, u32le(tx.locktime));
  const wit = concat(...tx.inputs.map((i) => {
    const items = i.witness || [];
    return concat(compactSize(items.length), ...items.map((it) => concat(compactSize(it.length), it)));
  }));
  return concat(u32le(tx.version), Uint8Array.of(0x00, 0x01), ins, outs, wit, u32le(tx.locktime));
}

export const txid = (tx) => bytesToHex(reversed(sha256(sha256(serialize(tx, false)))));

/**
 * A raw transaction's id and outputs ({ amount, script }), from its bytes alone. The id is computed here (from the
 * serialization without witnesses), so a caller that compares it with the id it asked for knows the outputs are
 * that transaction's, whoever supplied the bytes. Throws Error('bad transaction') on anything malformed.
 */
export function parseTx(bytes) {
  let i = 0;
  const take = (n) => { if (i + n > bytes.length) throw new Error('bad transaction'); const b = bytes.subarray(i, i + n); i += n; return b; };
  const varint = () => {
    const f = take(1)[0];
    const v = f < 0xfd ? f : f === 0xfd ? new DataView(take(2).slice().buffer).getUint16(0, true) : f === 0xfe ? new DataView(take(4).slice().buffer).getUint32(0, true) : Number(new DataView(take(8).slice().buffer).getBigUint64(0, true));
    if (v > bytes.length) throw new Error('bad transaction');
    return v;
  };
  const version = take(4);
  const segwit = bytes[i] === 0x00 && bytes[i + 1] === 0x01;
  if (segwit) i += 2;
  const start = i;
  const nIn = varint();
  if (!nIn) throw new Error('bad transaction');
  for (let k = 0; k < nIn; k++) { take(36); take(varint()); take(4); }
  const nOut = varint();
  const outputs = [];
  for (let k = 0; k < nOut; k++) {
    const amount = new DataView(take(8).slice().buffer).getBigUint64(0, true);
    outputs.push({ amount, script: take(varint()).slice() });
  }
  const end = i;
  if (segwit) for (let k = 0; k < nIn; k++) { const n = varint(); for (let j = 0; j < n; j++) take(varint()); }
  const locktime = take(4);
  if (i !== bytes.length) throw new Error('bad transaction');
  const stripped = concat(version, bytes.subarray(start, end), locktime);
  return { txid: bytesToHex(reversed(sha256(sha256(stripped)))), outputs };
}

// BIP-341 signature hash for a key-path spend of input `index`, SIGHASH_DEFAULT.
// prevouts[k] = { amount, script } of the output input k spends.
export function sighash(tx, index, prevouts) {
  if (prevouts.length !== tx.inputs.length) throw new Error('every input needs its previous output');
  const msg = concat(
    Uint8Array.of(0x00),                    // epoch
    Uint8Array.of(0x00),                    // hash type: SIGHASH_DEFAULT
    u32le(tx.version), u32le(tx.locktime),
    sha256(concat(...tx.inputs.map(outpoint))),
    sha256(concat(...prevouts.map((p) => u64le(p.amount)))),
    sha256(concat(...prevouts.map((p) => concat(compactSize(p.script.length), p.script)))),
    sha256(concat(...tx.inputs.map((i) => u32le(i.sequence)))),
    sha256(serializeOutputs(tx.outputs)),
    Uint8Array.of(0x00),                    // spend type: key path, no annex
    u32le(index),
  );
  return taggedHash('TapSighash', msg);
}

// Signs every input. keys[k] = { privateKey, xonly } for the P2QRH output input k spends;
// the key must be the one that output commits to.
export function signTransaction(tx, prevouts, keys) {
  tx.inputs.forEach((input, k) => {
    const { privateKey, xonly } = keys[k];
    const expected = p2qrhScript(xonly);
    if (bytesToHex(expected) !== bytesToHex(prevouts[k].script)) throw new Error(`input ${k}: key does not match the output being spent`);
    const msg = sighash(tx, k, prevouts);
    const signature = schnorr.sign(msg, privateKey);   // fresh random aux data each time
    if (!schnorr.verify(signature, msg, xonly)) throw new Error('signature check failed');
    input.witness = [signature, xonly, Uint8Array.of(SCHEME_SCHNORR)];
  });
  return tx;
}

export function p2qrhScript(xonly, net = NETWORKS.main) {
  return scriptFromAddress(addressFromXonly(xonly, net), net);
}

// ---------------------------------------------------------------- sizes and fees

// Weight of one P2QRH key-path input's witness: item count + 64-byte signature
// + 32-byte key + 1-byte scheme id, each with its length byte.
const P2QRH_WITNESS_BYTES = 1 + 65 + 33 + 2;
const INPUT_BASE_BYTES = 32 + 4 + 1 + 4;   // outpoint, empty scriptSig, sequence

export function vsize(nInputs, outputScripts) {
  const base = 4 + compactSize(nInputs).length + nInputs * INPUT_BASE_BYTES
    + compactSize(outputScripts.length).length
    + outputScripts.reduce((n, s) => n + 8 + compactSize(s.length).length + s.length, 0) + 4;
  const witness = 2 + nInputs * P2QRH_WITNESS_BYTES;   // marker and flag, then the witnesses
  return Math.ceil((base * 4 + witness) / 4);
}

// Picks coins and builds an unsigned payment of `amount` to `toScript`, paying
// `feeRate` miettes per vbyte, with change to `changeScript` (dropped into the fee
// when it would be dust). utxos: [{ txid, vout, amount, script, key }] with amount
// in miettes. Returns { tx, prevouts, keys, fee, change } or throws if funds fall short.
export function buildPayment({ utxos, toScript, amount, changeScript, feeRate, wholeAddresses = false, locktime = 0 }) {
  amount = BigInt(amount); feeRate = BigInt(feeRate);
  if (amount < DUST_LIMIT) throw new Error(`The amount must be at least ${DUST_LIMIT} miettes.`);
  // Largest coins first. With wholeAddresses, coins are taken a whole address at a time (addresses holding
  // the most first): the first spend from a P2QRH address reveals its public key, so nothing is left behind
  // on it, at the cost of a slightly bigger fee. Otherwise each coin is its own group.
  const byAddress = new Map();
  for (const [i, coin] of utxos.entries()) {
    const k = wholeAddresses ? coin.script.join(',') : i;
    if (!byAddress.has(k)) byAddress.set(k, { total: 0n, coins: [] });
    const g = byAddress.get(k); g.coins.push(coin); g.total += coin.amount;
  }
  const groups = [...byAddress.values()].sort((a, b) => (b.total > a.total ? 1 : b.total < a.total ? -1 : 0));
  const chosen = [];
  let total = 0n;
  for (const g of groups) {
    for (const coin of g.coins) { chosen.push(coin); total += coin.amount; }
    const feeWithChange = feeRate * BigInt(vsize(chosen.length, [toScript, changeScript]));
    if (total >= amount + feeWithChange) break;
  }
  const feeWithChange = feeRate * BigInt(vsize(chosen.length, [toScript, changeScript]));
  const feeNoChange = feeRate * BigInt(vsize(chosen.length, [toScript]));
  let outputs, fee, change = 0n;
  if (total >= amount + feeWithChange + DUST_LIMIT) {
    change = total - amount - feeWithChange;
    fee = feeWithChange;
    outputs = [{ amount, script: toScript }, { amount: change, script: changeScript }];
  } else if (total >= amount + feeNoChange) {
    fee = total - amount;                     // the small remainder goes to the fee
    outputs = [{ amount, script: toScript }];
  } else {
    throw new Error('Not enough NORTH for this amount plus the network fee.');
  }
  const tx = {
    version: 2, locktime,   // non-zero: not valid before that block (or time); the sequence below lets it apply
    inputs: chosen.map((c) => ({ txid: c.txid, vout: c.vout, sequence: 0xfffffffd })),   // replaceable
    outputs,
  };
  return { tx, prevouts: chosen.map((c) => ({ amount: c.amount, script: c.script })), keys: chosen.map((c) => c.key), fee, change };
}

// Parses "1.5" / "0.00000001" NORTH into miettes, exactly. Throws on anything else.
export function parseNorth(text) {
  const t = String(text).trim();
  if (!/^\d{1,8}(\.\d{1,8})?$/.test(t)) throw new Error('Enter an amount like 1.5 (at most 8 decimal places).');
  const [whole, frac = ''] = t.split('.');
  return BigInt(whole) * MIETTES_PER_NORTH + BigInt(frac.padEnd(8, '0'));
}

export function formatNorth(miettes) {
  const m = BigInt(miettes);
  const whole = m / MIETTES_PER_NORTH, frac = (m % MIETTES_PER_NORTH).toString().padStart(8, '0').replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : `${whole}`;
}
