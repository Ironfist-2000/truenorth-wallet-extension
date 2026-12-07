// Locked coins: coins nobody, not even the owner, can spend before a chosen block or date. The network
// enforces it. Adapted from the TrueNorth SDK's lock.js (truenorth-sdk), whose test checks it against Core.
//
// P2QRH addresses (witness v2) have no script conditions until P2QRH v3, so a lock is a P2WSH address
// (witness v0, north1q...) holding   <33-byte public key> OP_CHECKSIGVERIFY <locktime> OP_CHECKLOCKTIMEVERIFY
// (miniscript and_v(v:pk(KEY),after(LOCKTIME))), spent with an ECDSA signature (BIP-143). The public key
// stays hidden until the coins are spent, as with P2QRH, but there's no route to post-quantum signatures.
//
// Keys: m/88'/<coin>'/0'/2/<index>, beside receive (0) and change (1). A lock's address depends on its lock
// time, so finding a lock again from the recovery words needs that lock time too (findLock in wallet.js
// tries the first indexes). Date locks are at midnight UTC of the day, so the day is enough.
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bech32 } from '@scure/base';
import { hexToBytes, bytesToHex } from './northtx.js';

const OP_CHECKSIGVERIFY = 0xad;
const OP_CHECKLOCKTIMEVERIFY = 0xb1;
const SIGHASH_ALL = 0x01;
export const LOCK_BRANCH = 2;

const concat = (...parts) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let i = 0;
  for (const p of parts) { out.set(p, i); i += p.length; }
  return out;
};
const u32le = (n) => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, n, true); return b; };
const u64le = (n) => { const b = new Uint8Array(8); new DataView(b.buffer).setBigUint64(0, BigInt(n), true); return b; };
const compactSize = (n) => (n < 0xfd ? Uint8Array.of(n) : concat(Uint8Array.of(0xfd), Uint8Array.of(n & 0xff, n >> 8)));
const reversed = (b) => Uint8Array.from(b).reverse();
const dsha = (b) => sha256(sha256(b));

function scriptNum(n) {
  const out = [];
  let v = n;
  while (v > 0) { out.push(v & 0xff); v = Math.floor(v / 256); }
  if (out.length && out[out.length - 1] & 0x80) out.push(0);
  return Uint8Array.from(out);
}
function push(data) {
  if (data.length === 1 && data[0] >= 1 && data[0] <= 16) return Uint8Array.of(0x50 + data[0]);
  return concat(Uint8Array.of(data.length), data);
}

// The key for lock `index`: { privateKey, publicKey (33 bytes) }.
export function lockKey(master, index, net) {
  const k = master.derive(`m/88'/${net.coin}'/0'/${LOCK_BRANCH}/${index}`);
  return { privateKey: k.privateKey, publicKey: k.publicKey };
}

export function lockScript(publicKey, locktime) {
  if (!Number.isInteger(locktime) || locktime < 1 || locktime > 0xffffffff) throw new Error('a lock time is a block height or a Unix time');
  return concat(push(publicKey), Uint8Array.of(OP_CHECKSIGVERIFY), push(scriptNum(locktime)), Uint8Array.of(OP_CHECKLOCKTIMEVERIFY));
}

export const lockAddress = (script, net) => bech32.encode(net.hrp, [0, ...bech32.toWords(sha256(script))], 120);

// TrueNorth Core's descriptor for the lock (public key: Core can watch it; add a private key to spend).
export const lockDescriptor = (publicKey, locktime) => `wsh(and_v(v:pk(${bytesToHex(publicKey)}),after(${locktime})))`;

export function lockSighash(tx, index, script, amount) {
  const outpoints = concat(...tx.inputs.map((i) => concat(reversed(hexToBytes(i.txid)), u32le(i.vout))));
  const sequences = concat(...tx.inputs.map((i) => u32le(i.sequence)));
  const outputs = concat(...tx.outputs.map((o) => concat(u64le(o.amount), compactSize(o.script.length), o.script)));
  const inp = tx.inputs[index];
  return dsha(concat(
    u32le(tx.version), dsha(outpoints), dsha(sequences), reversed(hexToBytes(inp.txid)), u32le(inp.vout),
    compactSize(script.length), script, u64le(amount), u32le(inp.sequence), dsha(outputs), u32le(tx.locktime), u32le(SIGHASH_ALL),
  ));
}

export function lockSpendVsize(nInputs, scriptLength, outputScripts) {
  const base = 4 + compactSize(nInputs).length + nInputs * 41 + compactSize(outputScripts.length).length
    + outputScripts.reduce((n, s) => n + 8 + compactSize(s.length).length + s.length, 0) + 4;
  const witness = 2 + nInputs * (1 + 1 + 72 + compactSize(scriptLength).length + scriptLength);
  return Math.ceil((base * 4 + witness) / 4);
}

// A signed transaction moving all of a lock's coins ([{ txid, vout, amount }]) to `toScript`, minus the fee.
// Its lock time is the lock's: the network accepts it only once the lock has passed. { tx, fee }.
export function spendLock({ coins, script, locktime, key, toScript, feeRate }) {
  if (bytesToHex(lockScript(key.publicKey, locktime)) !== bytesToHex(script)) throw new Error('this key does not open this lock');
  const amounts = coins.map((c) => BigInt(c.amount));
  const total = amounts.reduce((a, b) => a + b, 0n);
  const fee = BigInt(feeRate) * BigInt(lockSpendVsize(coins.length, script.length, [toScript]));
  if (total - fee < 330n) throw new Error('funds');
  const tx = { version: 2, locktime, inputs: coins.map((c) => ({ txid: c.txid, vout: c.vout, sequence: 0xfffffffd })), outputs: [{ amount: total - fee, script: toScript }] };
  tx.inputs.forEach((inp, k) => {
    const sig = secp256k1.sign(lockSighash(tx, k, script, amounts[k]), key.privateKey, { prehash: false, format: 'der', lowS: true });
    inp.witness = [concat(sig, Uint8Array.of(SIGHASH_ALL)), script];
  });
  return { tx, fee };
}

// Shared with escrow.js (another P2WSH script).
export { concat, compactSize, push };
