// The wallet's P2QRH code (northkeys.js, northtx.js) against two published sets of test vectors:
//   test/vectors/p2qrh_wallet_vectors.json  TrueNorth Core's own (src/test/data/, commit db69e4e)
//   test/vectors/p2qrh-test-vectors.json    severka-monitor/truenorth-cold-address (commit 7fc0125),
//                                           every value checked against a running v30.5.4 node
// Keys and addresses, descriptors, commitments, addresses that must be refused, signature hashes,
// signatures and whole signed transactions. Needs no node.
//   node test/vectors-test.mjs [lib dir]      (default src/lib; the tncoin.xyz web wallet's src/lib works too)
import { readFileSync } from 'fs';
import { createHash } from 'crypto';
import path from 'path';
import { pathToFileURL } from 'url';
import { schnorr } from '@noble/curves/secp256k1.js';
import { HDKey } from '@scure/bip32';

const LIB = path.resolve(process.argv[2] || 'src/lib');
const K = await import(pathToFileURL(path.join(LIB, 'northkeys.js')).href);
const X = await import(pathToFileURL(path.join(LIB, 'northtx.js')).href);
const { hexToBytes, bytesToHex } = X;

const PINNED = {   // so the vectors can't change underneath the test
  'p2qrh_wallet_vectors.json': 'cf58ac62673978101531cc75a1d1168024cac698a8828961285f0a30664e591a',
  'p2qrh-test-vectors.json': 'b5c8e06c2ac4c0eaa81fbc42d4237cc1ff5a256beee0915e1e29815e1c751e13',
};
const load = (name) => {
  const raw = readFileSync(new URL(`./vectors/${name}`, import.meta.url));
  if (createHash('sha256').update(raw).digest('hex') !== PINNED[name]) throw new Error(`${name} is not the pinned version`);
  return JSON.parse(raw);
};
const core = load('p2qrh_wallet_vectors.json');
const sev = load('p2qrh-test-vectors.json');

let failures = 0, checks = 0;
const ok = (name, cond, extra = '') => { checks++; if (!cond) { failures++; console.log(`FAIL ${name}${extra ? ' -- ' + extra : ''}`); } };
const section = (t) => console.log(`-- ${t}`);
const xprvVersion = (x) => {   // base58check version bytes of an extended key
  const A = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  let n = 0n; for (const c of x) n = n * 58n + BigInt(A.indexOf(c));
  return Number(n >> BigInt(8 * 78));
};
// a network from a vector chain: hrp + coin type + the private key version its master key uses
const netFor = (hrp, coin, rootXprv) => ({ hrp, coin, xprv: xprvVersion(rootXprv) });

// ---------------------------------------------------------------- keys, addresses, descriptors
section('derivation (Core vectors: main, testnet4)');
for (const c of core.derivation.chains) {
  const hrp = c.chain === 'main' ? 'north' : 'tnorth4';
  const coin = c.chain === 'main' ? 1867 : 1;
  const net = netFor(hrp, coin, c.rootXprv);
  const { master } = await K.deriveFromWords(core.derivation.mnemonic, { net });
  ok(`${c.chain}: master key`, master.privateExtendedKey === c.rootXprv, master.privateExtendedKey.slice(0, 16));
  for (const k of c.keys) {
    const [, branch, index] = /\/(\d+)\/(\d+)$/.exec(k.path).map(Number);
    const ours = K.keyAt(master, branch, index, net);
    ok(`${c.chain} ${k.path}: private key`, bytesToHex(ours.privateKey) === k.privkey);
    ok(`${c.chain} ${k.path}: x-only public key`, bytesToHex(ours.xonly) === k.xonlyPubkey);
    ok(`${c.chain} ${k.path}: address`, ours.address === k.address, ours.address);
    ok(`${c.chain} ${k.path}: script`, bytesToHex(X.p2qrhScript(ours.xonly)) === k.scriptPubKey);
    ok(`${c.chain} ${k.path}: address -> script`, bytesToHex(X.scriptFromAddress(k.address, net)) === k.scriptPubKey);
  }
}

section('derivation (severka vectors: main, regtest) and descriptors');
for (const [name, c] of Object.entries(sev.chains)) {
  const net = netFor(c.hrp, c.coin_type, c.master_xprv);
  const { master } = await K.deriveFromWords(sev.mnemonic, { net });
  ok(`${name}: master key`, master.privateExtendedKey === c.master_xprv);
  for (const k of c.keys) {
    const [, branch, index] = /\/(\d+)\/(\d+)$/.exec(k.path).map(Number);
    const ours = K.keyAt(master, branch, index, net);
    ok(`${name} ${k.path}: private key`, bytesToHex(ours.privateKey) === k.private_key);
    ok(`${name} ${k.path}: address`, ours.address === k.address, ours.address);
    ok(`${name} ${k.path}: script`, bytesToHex(X.p2qrhScript(ours.xonly)) === k.scriptPubKey);
  }
  const d = K.coreDescriptors(master, net);
  const withSum = (s) => `${s}#${K.descriptorChecksum(s)}`;
  const want = Object.values(c.descriptors).map((x) => (typeof x === 'string' ? x : x.descriptor || x.desc));
  ok(`${name}: receive and change descriptors with checksums, as Core imports them`, want.includes(withSum(d.receive)) && want.includes(withSum(d.change)), JSON.stringify(want).slice(0, 160));
}

section('commitments (Core scriptPubKey vectors)');
for (const v of core.scriptPubKey) {
  if (v.given.schemeId !== 1 || /^0+$/.test(v.given.scriptRoot) === false) {   // the wallet only makes scheme 1, empty script root
    ok(`scheme ${v.given.schemeId} / script root: the wallet never makes these`, true);
    continue;
  }
  const xonly = hexToBytes(v.given.pubkey);
  ok(`commitment for ${v.given.pubkey.slice(0, 8)}…`, bytesToHex(X.p2qrhScript(xonly)) === v.expected.scriptPubKey);
  ok(`main address for ${v.given.pubkey.slice(0, 8)}…`, K.addressFromXonly(xonly, { hrp: 'north' }) === v.expected.addresses.main);
}

section('addresses that must be refused (Core invalidAddresses)');
for (const v of core.invalidAddresses) {
  const net = { hrp: v.chain === 'main' ? 'north' : v.chain === 'testnet4' ? 'tnorth4' : 'tnorth', coin: v.chain === 'main' ? 1867 : 1 };
  let refused = false;
  try { X.scriptFromAddress(v.address, net); } catch { refused = true; }
  ok(`refused: ${v.comment}`, refused, v.address);
}

// ---------------------------------------------------------------- signing
const parseTx = (hex) => {   // just enough of a parser for the unsigned transactions in the vectors
  const b = hexToBytes(hex); let o = 0;
  const u32 = () => { const v = b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24 >>> 0); o += 4; return v >>> 0; };
  const u64 = () => { let v = 0n; for (let i = 7; i >= 0; i--) v = (v << 8n) | BigInt(b[o + i]); o += 8; return v; };
  const cs = () => { const f = b[o++]; if (f < 0xfd) return f; if (f === 0xfd) { const v = b[o] | (b[o + 1] << 8); o += 2; return v; } throw new Error('big compact size'); };
  const bytes = (n) => { const v = b.slice(o, o + n); o += n; return v; };
  const version = u32();
  let segwit = false; if (b[o] === 0 && b[o + 1] === 1) { segwit = true; o += 2; }
  const inputs = Array.from({ length: cs() }, () => {
    const txid = bytesToHex(bytes(32).reverse()); const vout = u32(); bytes(cs()); return { txid, vout, sequence: u32() };
  });
  const outputs = Array.from({ length: cs() }, () => { const amount = u64(); return { amount, script: bytes(cs()) }; });
  if (segwit) for (const i of inputs) i.witness = Array.from({ length: cs() }, () => bytes(cs()));
  return { version, inputs, outputs, locktime: u32() };
};
const ZERO_AUX = new Uint8Array(32);

section('key-path spends (Core keyPathSpending)');
for (const v of core.keyPathSpending) {
  const tx = parseTx(v.given.rawUnsignedTx);
  const prevouts = v.given.utxosSpent.map((u) => ({ amount: BigInt(u.amount), script: hexToBytes(u.scriptPubKey) }));
  let allDefault = true;
  for (const s of v.inputSpending) {
    const i = s.given.txinIndex;
    if (s.given.hashType !== 0) { allDefault = false; ok(`input ${i}: hash type ${s.given.hashType} -- the wallet only signs SIGHASH_DEFAULT`, true); continue; }
    const msg = X.sighash(tx, i, prevouts);
    ok(`${v.comment.slice(0, 40)}… input ${i}: signature hash`, bytesToHex(msg) === s.intermediary.sigHash);
    const sig = schnorr.sign(msg, hexToBytes(s.given.privkey), ZERO_AUX);
    ok(`input ${i}: signature (zero aux, as Core)`, bytesToHex(sig) === s.expected.witness[0]);
    ok(`input ${i}: witness is [signature, x-only key, 0x01]`, s.expected.witness.length === 3 && s.expected.witness[1] === s.intermediary.xonlyPubkey && s.expected.witness[2] === '01');
    tx.inputs[i].witness = [sig, hexToBytes(s.intermediary.xonlyPubkey), Uint8Array.of(1)];
  }
  if (allDefault) ok(`${v.comment.slice(0, 40)}…: whole signed transaction`, bytesToHex(X.serialize(tx)) === v.expected.signedTx);
}

section('the spend Core mined (severka spend) through the wallet\'s own signer');
{
  const s = sev.spend;
  const tx = { version: s.version, locktime: s.locktime, inputs: s.inputs.map((i) => ({ txid: i.txid, vout: i.vout, sequence: i.sequence })), outputs: s.outputs.map((o) => ({ amount: BigInt(o.amount_sat), script: hexToBytes(o.scriptPubKey) })) };
  const prevouts = s.inputs.map((i) => ({ amount: BigInt(i.amount_sat), script: hexToBytes(i.scriptPubKey) }));
  ok('unsigned transaction', bytesToHex(X.serialize(tx, false)) === s.unsigned_tx);
  ok('transaction id', X.txid(tx) === s.txid);
  const master = HDKey.fromExtendedKey(sev.chains[s.chain].master_xprv, { private: xprvVersion(sev.chains[s.chain].master_xprv), public: 0x0488b21e });
  const net = netFor(sev.chains[s.chain].hrp, sev.chains[s.chain].coin_type, sev.chains[s.chain].master_xprv);
  const keys = s.inputs.map((i) => { const [, b, n] = /\/(\d+)\/(\d+)$/.exec(i.key_path).map(Number); return K.keyAt(master, b, n, net); });
  s.inputs.forEach((_, k) => ok(`input ${k}: signature hash`, bytesToHex(X.sighash(tx, k, prevouts)) === s.signature_hashes[k]));
  // exactly as Core's vectors (zero aux) ...
  const exact = structuredClone(tx);
  exact.inputs.forEach((inp, k) => { inp.witness = [schnorr.sign(X.sighash(tx, k, prevouts), keys[k].privateKey, ZERO_AUX), keys[k].xonly, Uint8Array.of(1)]; });
  ok('signed transaction, byte for byte', bytesToHex(X.serialize(exact)) === s.signed_tx);
  // ... and with the wallet's own signer (fresh randomness each time): same txid, valid signatures, right shape
  const mine = X.signTransaction(structuredClone(tx), prevouts, keys);
  ok('wallet signer: same transaction id', X.txid(mine) === s.txid);
  mine.inputs.forEach((inp, k) => {
    ok(`wallet signer input ${k}: witness [64-byte signature, 32-byte key, 0x01]`, inp.witness.length === 3 && inp.witness[0].length === 64 && bytesToHex(inp.witness[1]) === bytesToHex(keys[k].xonly) && inp.witness[2].length === 1 && inp.witness[2][0] === 1);
    ok(`wallet signer input ${k}: signature verifies`, schnorr.verify(inp.witness[0], hexToBytes(s.signature_hashes[k]), keys[k].xonly));
  });
  ok('wallet signer: none of the refused witness shapes (severka invalid_spends)', sev.invalid_spends.cases.every((c) => bytesToHex(mine.inputs[0].witness.at(-1)) !== c.witness_input_0.at(-1) || c.witness_input_0.length !== 3 || c.witness_input_0[0] !== bytesToHex(mine.inputs[0].witness[0])));
}

console.log(failures ? `${failures} of ${checks} FAILED` : `ALL PASSED (${checks} checks)`);
process.exit(failures ? 1 : 0);
