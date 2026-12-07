// Escrow: coins held by 2 of 3 people (buyer, seller and a referee, say). Any two can pay them out; nobody
// can alone. Adapted from the TrueNorth SDK's escrow.js (truenorth-sdk), whose test checks it against Core.
//
// A P2WSH address holding Core's sortedmulti: OP_2 <three keys, sorted> OP_3 OP_CHECKMULTISIG, so the address
// doesn't depend on the order the keys were shared in, and TrueNorth Core can watch and spend it from
// wsh(sortedmulti(2,KEY,KEY,KEY)). Like locks, it isn't P2QRH (no script conditions until P2QRH v3): it's
// signed with ECDSA and the keys are revealed when it's spent.
//
// Keys: m/88'/<coin>'/0'/4/0, the wallet's escrow key, shared with the other two as hex.
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bech32 } from '@scure/base';
import { hexToBytes, bytesToHex } from './northtx.js';
import { lockSighash, concat, compactSize, push } from './lock.js';

export const ESCROW_BRANCH = 4;
const OP_CHECKMULTISIG = 0xae;
const SIGHASH_ALL = 0x01;
const SEQUENCE = 0xfffffffd;
const cmp = (a, b) => { for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] - b[i]; return 0; };

// The wallet's escrow key: { privateKey, publicKey (33 bytes) }.
export function escrowKey(master, net) {
  const k = master.derive(`m/88'/${net.coin}'/0'/${ESCROW_BRANCH}/0`);
  return { privateKey: k.privateKey, publicKey: k.publicKey };
}

// A public key typed or pasted as hex, checked.
export function parseKey(text) {
  const h = String(text || '').trim().toLowerCase();
  if (!/^0[23][0-9a-f]{64}$/.test(h)) throw new Error('An escrow key is 66 characters starting with 02 or 03. Ask the person to copy it from their wallet\'s Escrow screen.');
  const key = hexToBytes(h);
  secp256k1.Point.fromBytes(key);   // throws if it isn't a point on the curve
  return key;
}

export function escrowScript(keys) {
  if (keys.length !== 3 || new Set(keys.map(bytesToHex)).size !== 3) throw new Error('An escrow needs three different keys.');
  return concat(Uint8Array.of(0x52), ...[...keys].sort(cmp).map(push), Uint8Array.of(0x53, OP_CHECKMULTISIG));
}

export const escrowAddress = (script, net) => bech32.encode(net.hrp, [0, ...bech32.toWords(sha256(script))], 120);
export const escrowOutputScript = (script) => concat(Uint8Array.of(0x00, 32), sha256(script));
export const escrowDescriptor = (keys) => `wsh(sortedmulti(2,${[...keys].sort(cmp).map(bytesToHex).join(',')}))`;

function spendVsize(nInputs, script, outputScripts) {
  const base = 4 + compactSize(nInputs).length + nInputs * 41 + compactSize(outputScripts.length).length
    + outputScripts.reduce((n, s) => n + 8 + compactSize(s.length).length + s.length, 0) + 4;
  const witness = 2 + nInputs * (1 + 1 + 2 * 73 + compactSize(script.length).length + script.length);
  return Math.ceil((base * 4 + witness) / 4);
}

/**
 * The unsigned payout: every coin of the escrow ([{ txid, vout, amount }]) to `toScript`, the rest back to the
 * escrow (or into the fee if it's dust). amount: miettes, or 'max' for everything. { tx, coins, fee, change }.
 */
export function preparePayout({ coins, script, toScript, amount, feeRate }) {
  const total = coins.reduce((n, c) => n + BigInt(c.amount), 0n);
  const back = escrowOutputScript(script);
  const rate = BigInt(feeRate);
  const feeOne = rate * BigInt(spendVsize(coins.length, script, [toScript]));
  if (amount === 'max') amount = total - feeOne;
  amount = BigInt(amount);
  if (amount < 330n) throw new Error('funds');
  const feeTwo = rate * BigInt(spendVsize(coins.length, script, [toScript, back]));
  let outputs, fee, change = 0n;
  if (total - amount - feeTwo >= 330n) { change = total - amount - feeTwo; fee = feeTwo; outputs = [{ amount, script: toScript }, { amount: change, script: back }]; }
  else if (total - amount >= feeOne) { fee = total - amount; outputs = [{ amount, script: toScript }]; }
  else throw new Error('funds');
  const tx = { version: 2, locktime: 0, inputs: coins.map((c) => ({ txid: c.txid, vout: c.vout, sequence: SEQUENCE })), outputs };
  return { tx, coins: coins.map((c) => ({ txid: c.txid, vout: c.vout, amount: BigInt(c.amount) })), fee, change };
}

// This wallet's signatures for a payout (one per input), checked against its key's place in the escrow.
export function signPayout({ tx, coins }, script, key) {
  return tx.inputs.map((_, k) => concat(
    secp256k1.sign(lockSighash(tx, k, script, coins[k].amount), key.privateKey, { prehash: false, format: 'der', lowS: true }), Uint8Array.of(SIGHASH_ALL)));
}

// Whether a signature set from `publicKey` is valid for this payout.
export function checkSignatures({ tx, coins }, script, publicKey, signatures) {
  return tx.inputs.every((_, k) => {
    const sig = signatures[k];
    return sig && sig[sig.length - 1] === SIGHASH_ALL
      && secp256k1.verify(sig.slice(0, -1), lockSighash(tx, k, script, coins[k].amount), publicKey, { prehash: false, format: 'der', lowS: true });
  });
}

// The finished transaction from two signers' signatures ({ publicKey, signatures }), in the keys' order.
export function finishPayout({ tx }, script, keys, a, b) {
  const sorted = [...keys].sort(cmp).map(bytesToHex);
  const pair = [a, b].sort((x, y) => sorted.indexOf(bytesToHex(x.publicKey)) - sorted.indexOf(bytesToHex(y.publicKey)));
  tx.inputs.forEach((inp, k) => { inp.witness = [new Uint8Array(0), pair[0].signatures[k], pair[1].signatures[k], script]; });
  return tx;
}
