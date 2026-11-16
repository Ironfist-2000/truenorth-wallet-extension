// The wallet: keys from 12 recovery words, the chain seen through the explorer's light-wallet API,
// payments built and signed here (northtx.js). Only public addresses and signed transactions ever
// leave the extension. Adapted from the tncoin.xyz web wallet (src/lib/webwallet.js there): the
// same keys, coin selection and signing; storage is chrome.storage instead of localStorage, and
// the API is called directly instead of through the site.
import { deriveFromWords, wordsAreValid, normalizeWords, coreRestoreCommands, coreDescriptors, descriptorChecksum, addressFromXonly } from './northkeys.js';
import { schnorr } from '@noble/curves/secp256k1.js';
import { masterFromKey } from './coreimport.js';
import { buildPayment, signTransaction, serialize, txid, scriptFromAddress, bytesToHex, vsize, DUST_LIMIT } from './northtx.js';
import { NET, EXPLORER } from '../config.js';

// Unused addresses in a row before we stop looking: BIP-44's usual 20 for a words wallet; 100 for a
// Core wallet, which hands out addresses from a 1,000-key pool and can leave long unused runs.
const GAP = { words: 20, core: 100 };
export const COINBASE_MATURITY = 100;

// ---------------------------------------------------------------- the vault (chrome.storage.local)
//
// The wallet's secret -- its 12 words, or a Core wallet's master private key (kind 'core') --
// encrypted with the user's password (PBKDF2-SHA-256, 600,000 rounds, then AES-GCM). The extension
// always keeps the wallet this way: there is no unencrypted copy on disk.

const VAULT = 'vault';
const ITERATIONS = 600000;
const b64 = (bytes) => btoa(String.fromCharCode(...bytes));
const unb64 = (text) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));

async function passwordKey(password, salt, iterations) {
  const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

export async function saveVault({ kind, secret }, password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await passwordKey(password, salt, ITERATIONS);
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(secret)));
  await chrome.storage.local.set({ [VAULT]: { v: 1, kind, net: NET.hrp, iterations: ITERATIONS, salt: b64(salt), iv: b64(iv), data: b64(sealed) } });
}

export async function hasVault() {
  const { [VAULT]: record } = await chrome.storage.local.get(VAULT);
  return !!(record && record.v === 1 && record.net === NET.hrp);
}

// { kind, secret }, or null if the password is wrong.
export async function openVault(password) {
  const { [VAULT]: record } = await chrome.storage.local.get(VAULT);
  if (!record) return null;
  try {
    const key = await passwordKey(password, unb64(record.salt), record.iterations);
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(record.iv) }, key, unb64(record.data));
    return { kind: record.kind || 'words', secret: new TextDecoder().decode(plain) };
  } catch {
    return null;   // AES-GCM refuses anything but the right password
  }
}

export async function deleteVault() {
  await chrome.storage.local.remove(VAULT);
}

// ---------------------------------------------------------------- the chain, via the explorer

async function api(path, options) {
  const url = path.startsWith('history?')
    ? `${EXPLORER}/api/v1/address/${new URLSearchParams(path.slice(8)).get('address')}/summary?limit=50`
    : `${EXPLORER}/api/v1/wallet/${path}`;
  let res;
  try {
    res = await fetch(url, { cache: 'no-store', ...options, signal: AbortSignal.timeout(20000) });
  } catch {
    throw new Error('The explorer is not responding. Try again shortly.');
  }
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(body.reason || body.error || `HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return body;
}

// ---------------------------------------------------------------- coins we just spent
//
// Right after a payment is mined, the explorer can still list the coins it spent as unspent for a
// few seconds (its index catches up every 10 s), and they're no longer in the mempool either. A
// second payment then picks them again and the network refuses it (missing-inputs). So remember
// the coins each payment spends, for 30 minutes, in session storage (shared by the popup and the
// approval window), and never offer them again in that time.

const SPENT = 'recently-spent';
const SPENT_FOR_MS = 30 * 60 * 1000;

async function recentlySpent() {
  const { [SPENT]: list = {} } = await chrome.storage.session.get(SPENT);
  const now = Date.now();
  return new Set(Object.entries(list).filter(([, at]) => now - at < SPENT_FOR_MS).map(([k]) => k));
}

async function rememberSpent(inputs) {
  const { [SPENT]: list = {} } = await chrome.storage.session.get(SPENT);
  const now = Date.now();
  for (const k of Object.keys(list)) if (now - list[k] >= SPENT_FOR_MS) delete list[k];
  for (const i of inputs) list[`${i.txid}:${i.vout}`] = now;
  await chrome.storage.session.set({ [SPENT]: list });
}

// ---------------------------------------------------------------- the wallet

// A wallet from its vault secret: { kind: 'words', secret: '12 words' } or { kind: 'core', secret: xprv }.
export async function openWallet({ kind, secret }) {
  let master;
  if (kind === 'core') {
    master = masterFromKey(secret, NET);
  } else {
    secret = normalizeWords(secret);
    if (!wordsAreValid(secret)) throw new Error('words');
    ({ master } = await deriveFromWords(secret, { net: NET }));
  }
  return { kind, secret, master, keys: new Map() };   // keys: address -> key, as they are derived
}

// The key at m/88'/<coin>'/0'/<branch>/<index> (northkeys.js keyAt), derived from the branch key
// rather than the master each time: a Core wallet's 100-address look-ahead derives hundreds.
function key(wallet, branch, index) {
  wallet.branches ??= [0, 1].map((b) => wallet.master.derive(`m/88'/${NET.coin}'/0'/${b}`));
  const node = wallet.branches[branch].deriveChild(index);
  const xonly = schnorr.getPublicKey(node.privateKey);
  const k = { privateKey: node.privateKey, xonly, address: addressFromXonly(xonly, NET), branch, index };
  wallet.keys.set(k.address, k);
  return k;
}

// Finds the used receiving and change addresses: looks ahead in batches until GAP unused
// addresses in a row. Returns { used: [address], nextReceive, nextChange, indexing }.
async function discover(wallet) {
  const used = [];
  const next = [0, 0];
  let indexing = false;
  for (const branch of [0, 1]) {
    const gap = GAP[wallet.kind];
    let start = 0, lastUsed = -1;
    while (start - lastUsed <= gap) {
      const batch = Array.from({ length: gap }, (_, i) => key(wallet, branch, start + i));
      const r = await api(`activity?addresses=${batch.map((k) => k.address).join(',')}`);
      indexing ||= r.indexing;
      batch.forEach((k, i) => {
        if (r.activity[k.address].tx_count > 0) { used.push(k.address); lastUsed = start + i; }
      });
      start += gap;
    }
    next[branch] = lastUsed + 1;
  }
  return { used, nextReceive: key(wallet, 0, next[0]), nextChange: key(wallet, 1, next[1]), indexing };
}

// Balances (miettes), the receive address, spendable coins and the used addresses.
export async function refresh(wallet) {
  const found = await discover(wallet);
  const spent = await recentlySpent();
  const coins = [];
  const balance = { spendable: 0n, maturing: 0n, sending: 0n };
  for (let i = 0; i < found.used.length; i += 100) {
    const r = await api(`utxos?addresses=${found.used.slice(i, i + 100).join(',')}`);
    for (const [address, list] of Object.entries(r.utxos)) {
      for (const u of list) {
        const amount = BigInt(u.amount);
        if (u.spent_in_mempool_by || spent.has(`${u.txid}:${u.vout}`)) balance.sending += amount;
        else if (!u.spendable) balance.maturing += amount;
        else {
          balance.spendable += amount;
          coins.push({ txid: u.txid, vout: u.vout, amount, script: scriptFromAddress(address, NET), key: wallet.keys.get(address) });
        }
      }
    }
  }
  return { balance, coins, receive: found.nextReceive.address, change: found.nextChange, used: found.used, indexing: found.indexing };
}

// Confirmed history across the wallet's addresses, newest first: one entry per transaction,
// with its net effect on the wallet (a payment to someone else shows the amount that left).
// The explorer answers one address per request and keeps each answer for 30 seconds, so right
// after a block one address can still show the moment before it while another is current (a
// payment's change counted but not the coins it spent). Every answer carries its indexed_height:
// until they all match, wait and read again (up to about 36 seconds; the caller keeps showing
// the previous list meanwhile).
export async function history(used) {
  for (let attempt = 0; ; attempt++) {
    const answers = [];
    for (const address of used) answers.push(await api(`history?address=${address}`));
    const heights = new Set(answers.map((r) => r.indexed_height));
    if (heights.size <= 1 || attempt === 12) return mergeHistory(answers);
    await new Promise((r) => setTimeout(r, 3000));
  }
}

function mergeHistory(answers) {
  const byTx = new Map();
  for (const r of answers) {
    for (const t of r.recent_transactions || []) {
      const entry = byTx.get(t.txid) || { txid: t.txid, time: t.time, height: t.height, confirmations: t.confirmations, coinbase: t.coinbase, delta: 0n };
      const miettes = BigInt(Math.round(t.amount * 1e8));
      entry.delta += t.direction === 'received' ? miettes : -miettes;
      byTx.set(t.txid, entry);
    }
  }
  return [...byTx.values()].sort((a, b) => b.height - a.height);
}

export async function feeRate() {
  try { return BigInt((await api('fees')).normal); } catch { return 2n; }
}

// An unsigned payment, ready to review. amount is miettes, or 'max' for everything spendable.
export function preparePayment(state, toAddress, amount, rate) {
  const toScript = scriptFromAddress(toAddress, NET);
  if (amount === 'max') {
    const total = state.coins.reduce((n, c) => n + c.amount, 0n);
    const fee = rate * BigInt(vsize(state.coins.length, [toScript]));
    amount = total - fee;
    if (amount < DUST_LIMIT) throw new Error('funds');
  }
  return buildPayment({ utxos: state.coins, toScript, amount, changeScript: scriptFromAddress(state.change.address, NET), feeRate: rate });
}

// Signs the reviewed payment and sends it; returns its transaction id.
export async function send(plan) {
  signTransaction(plan.tx, plan.prevouts, plan.keys);
  let r;
  try {
    r = await api('broadcast', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ hex: bytesToHex(serialize(plan.tx)) }) });
  } catch (e) {
    if (/missing-inputs|bad-txns-inputs-missingorspent|txn-already-known|txn-already-in-mempool/.test(e.message)) {
      throw new Error('Some of these coins were spent a moment ago and your balance hasn\'t caught up yet. Wait a few seconds and try again.');
    }
    throw e;
  }
  if (r.txid !== txid(plan.tx)) throw new Error('The node returned a different transaction id.');
  await rememberSpent(plan.tx.inputs);
  return r.txid;
}

export async function txStatus(id) {
  try { return await api(`tx/${id}`); } catch { return null; }
}

// The TrueNorth Core commands that import this wallet (they contain its private key).
export function coreCommands(wallet) {
  return coreRestoreCommands(wallet.master, 'north', NET);
}

// A Core wallet's backup: its two P2QRH descriptors with checksums (they contain the private key).
export function coreBackup(wallet) {
  const { receive, change } = coreDescriptors(wallet.master, NET);
  return [receive, change].map((d) => `${d}#${descriptorChecksum(d)}`);
}
