// The wallet: keys from 12 recovery words, the chain seen through the explorer's light-wallet API,
// payments built and signed here (northtx.js). Only public addresses and signed transactions ever
// leave the extension. Adapted from the tncoin.xyz web wallet (src/lib/webwallet.js there): the
// same keys, coin selection and signing; storage is chrome.storage instead of localStorage, and
// the API is called directly instead of through the site.
import { deriveFromWords, keyAt, wordsAreValid, normalizeWords, coreRestoreCommands } from './northkeys.js';
import { buildPayment, signTransaction, serialize, txid, scriptFromAddress, bytesToHex, vsize, DUST_LIMIT } from './northtx.js';
import { NET, EXPLORER } from '../config.js';

const GAP = 20;                // unused addresses in a row before we stop looking (BIP-44's usual gap)
export const COINBASE_MATURITY = 100;

// ---------------------------------------------------------------- the vault (chrome.storage.local)
//
// The words, encrypted with the user's password (PBKDF2-SHA-256, 600,000 rounds, then AES-GCM).
// The extension always keeps the wallet this way: there is no unencrypted copy on disk.

const VAULT = 'vault';
const ITERATIONS = 600000;
const b64 = (bytes) => btoa(String.fromCharCode(...bytes));
const unb64 = (text) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));

async function passwordKey(password, salt, iterations) {
  const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

export async function saveVault(words, password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await passwordKey(password, salt, ITERATIONS);
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(words)));
  await chrome.storage.local.set({ [VAULT]: { v: 1, net: NET.hrp, iterations: ITERATIONS, salt: b64(salt), iv: b64(iv), data: b64(sealed) } });
}

export async function hasVault() {
  const { [VAULT]: record } = await chrome.storage.local.get(VAULT);
  return !!(record && record.v === 1 && record.net === NET.hrp);
}

// The words, or null if the password is wrong.
export async function openVault(password) {
  const { [VAULT]: record } = await chrome.storage.local.get(VAULT);
  if (!record) return null;
  try {
    const key = await passwordKey(password, unb64(record.salt), record.iterations);
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(record.iv) }, key, unb64(record.data));
    return new TextDecoder().decode(plain);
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

// ---------------------------------------------------------------- the wallet

export async function openWallet(text) {
  const words = normalizeWords(text);
  if (!wordsAreValid(words)) throw new Error('words');
  const { master } = await deriveFromWords(words, { net: NET });
  return { words, master, keys: new Map() };   // keys: address -> key, as they are derived
}

function key(wallet, branch, index) {
  const k = keyAt(wallet.master, branch, index, NET);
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
    let start = 0, lastUsed = -1;
    while (start - lastUsed <= GAP) {
      const batch = Array.from({ length: GAP }, (_, i) => key(wallet, branch, start + i));
      const r = await api(`activity?addresses=${batch.map((k) => k.address).join(',')}`);
      indexing ||= r.indexing;
      batch.forEach((k, i) => {
        if (r.activity[k.address].tx_count > 0) { used.push(k.address); lastUsed = start + i; }
      });
      start += GAP;
    }
    next[branch] = lastUsed + 1;
  }
  return { used, nextReceive: key(wallet, 0, next[0]), nextChange: key(wallet, 1, next[1]), indexing };
}

// Balances (miettes), the receive address, spendable coins and the used addresses.
export async function refresh(wallet) {
  const found = await discover(wallet);
  const coins = [];
  const balance = { spendable: 0n, maturing: 0n, sending: 0n };
  for (let i = 0; i < found.used.length; i += 100) {
    const r = await api(`utxos?addresses=${found.used.slice(i, i + 100).join(',')}`);
    for (const [address, list] of Object.entries(r.utxos)) {
      for (const u of list) {
        const amount = BigInt(u.amount);
        if (u.spent_in_mempool_by) balance.sending += amount;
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
export async function history(used) {
  const byTx = new Map();
  for (const address of used) {
    const r = await api(`history?address=${address}`);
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
  const r = await api('broadcast', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ hex: bytesToHex(serialize(plan.tx)) }) });
  if (r.txid !== txid(plan.tx)) throw new Error('The node returned a different transaction id.');
  return r.txid;
}

export async function txStatus(id) {
  try { return await api(`tx/${id}`); } catch { return null; }
}

// The TrueNorth Core commands that import this wallet (they contain its private key).
export function coreCommands(wallet) {
  return coreRestoreCommands(wallet.master, 'north', NET);
}
