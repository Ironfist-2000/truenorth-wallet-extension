// The wallet: keys from 12 recovery words, the chain seen through the explorer's light-wallet API,
// payments built and signed here (northtx.js). Only public addresses and signed transactions ever
// leave the extension. Adapted from the tncoin.xyz web wallet (src/lib/webwallet.js there): the
// same keys, coin selection and signing; storage is chrome.storage instead of localStorage, and
// the API is called directly instead of through the site.
import { deriveFromWords, wordsAreValid, normalizeWords, coreRestoreCommands, coreDescriptors, descriptorChecksum, addressFromXonly } from './northkeys.js';
import { schnorr } from '@noble/curves/secp256k1.js';
import { scryptAsync } from '@noble/hashes/scrypt.js';
import { bech32, bech32m } from '@scure/base';
import { masterFromKey } from './coreimport.js';
import { buildPayment, signTransaction, serialize, txid, scriptFromAddress, bytesToHex, hexToBytes, vsize, DUST_LIMIT, parseTx } from './northtx.js';
import { NET } from '../config.js';
import { serverUrl, serverError, reasonOf } from './server.js';
import { outgoing, scheduled, updateScheduled, forgetWallet, locks, escrows, escrowInvites, escrowJoins, escrowRequests, mutate, changeOutgoing, changeScheduled, changeLocks, changeEscrows, changeEscrowInvites, changeEscrowJoins, changeEscrowRequests } from './records.js';
import * as Relay from './relay.js';
import { sha256 as sha256h } from '@noble/hashes/sha2.js';
import * as E from './escrow.js';
import { lockKey, lockScript, lockAddress, lockDescriptor, spendLock } from './lock.js';
import { release, isTimeLock, LOCKTIME_THRESHOLD } from './scheduled.js';
import { assertUnlocked } from '../session.js';

export { outgoing, scheduled, locks, escrows, escrowInvites, escrowJoins, escrowRequests };

// Unused addresses in a row before we stop looking: BIP-44's usual 20 for a words wallet; 100 for a
// Core wallet, which hands out addresses from a 1,000-key pool and can leave long unused runs.
const GAP = { words: 20, core: 100 };
export const COINBASE_MATURITY = 100;

// ---------------------------------------------------------------- the wallets (chrome.storage.local)
//
// Any number of wallets, each with a name the user chooses. Each wallet's secret -- its 12 words,
// or a Core wallet's master private key (kind 'core') -- is encrypted on its own with AES-256-GCM (its own
// random IV), under a key from the one password the user unlocks the extension with: scrypt (N 2^17, r 8,
// p 1: 128 MiB of memory per guess, which is what makes guessing a stolen copy's password slow). The wallets
// share one scrypt salt, so unlocking runs scrypt once however many there are. Vaults from before 0.2.9 used
// PBKDF2-SHA-256 (600,000 rounds, a salt per wallet): they still open, and are moved to scrypt on the next
// unlock. The extension keeps no unencrypted copy on disk (a backup file the user saves is
// theirs: see saveFile in popup.js, which keeps it out of Chrome's download history). Stored as
//   wallets: { v: 2, active: <id>, list: [{ id, name, kind, net, address, vault }] }
// vault: { kdf: 'scrypt', N, r, p, salt, iv, data } (before 0.2.9: { iterations, salt, iv, data }).
// where `address` is the wallet's first receive address (public; shown in the wallet list).
// Version 1 kept a single wallet under `vault`; it becomes "Wallet 1".

const WALLETS = 'wallets';
const OLD_VAULT = 'vault';
const b64 = (bytes) => btoa(String.fromCharCode(...bytes));
const unb64 = (text) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));

async function passwordKey(password, salt, iterations) {
  const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

const SCRYPT = { N: 2 ** 17, r: 8, p: 1 };
// A fresh scrypt salt, for a first wallet or a new password.
const newKdf = () => ({ kdf: 'scrypt', ...SCRYPT, salt: b64(crypto.getRandomValues(new Uint8Array(16))) });
// The scrypt salt the saved wallets share, if any (a new wallet uses it too: one scrypt run unlocks all).
const sharedKdf = (store) => {
  const v = store.list.map((w) => w.vault).find((x) => x.kdf === 'scrypt');
  return v ? { kdf: 'scrypt', N: v.N, r: v.r, p: v.p, salt: v.salt } : null;
};

/**
 * The AES key for each vault from one password, with each scrypt result kept for the rest of the call, so
 * wallets sharing a salt cost one run. Vault parameters come from storage: anything other than what this
 * version writes, within sane bounds, is refused rather than run.
 */
function keyRing(password) {
  const cache = new Map();
  return (vault) => {
    if (!vault.kdf) return passwordKey(password, unb64(vault.salt), vault.iterations);   // before 0.2.9
    const { N, r, p } = vault;
    if (vault.kdf !== 'scrypt' || !(N >= 2 ** 14 && N <= 2 ** 20 && r >= 1 && r <= 16 && p >= 1 && p <= 4)) throw new Error('unknown vault');
    const id = `${vault.salt}/${N}/${r}/${p}`;
    if (!cache.has(id)) {
      cache.set(id, scryptAsync(new TextEncoder().encode(password), unb64(vault.salt), { N, r, p, dkLen: 32, maxmem: 2 ** 30 })
        .then((raw) => crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt'])));
    }
    return cache.get(id);
  };
}

async function seal(secret, ring, kdf) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await ring(kdf), new TextEncoder().encode(secret)));
  return { ...kdf, iv: b64(iv), data: b64(data) };
}

// The secret, or null if the password is wrong (AES-GCM refuses anything but the right one).
async function unseal(vault, ring) {
  try {
    return new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(vault.iv) }, await ring(vault), unb64(vault.data)));
  } catch {
    return null;
  }
}

async function load() {
  const got = await chrome.storage.local.get([WALLETS, OLD_VAULT]);
  if (!got[WALLETS] && got[OLD_VAULT]) return navigator.locks.request(`tnw:${WALLETS}`, loadOnce);   // a one-time move
  return normalize(got[WALLETS]);
}

function normalize(store) {
  store ??= { v: 2, active: null, list: [] };
  store.list = store.list.filter((w) => w.net === NET.hrp);
  if (!store.list.some((w) => w.id === store.active)) store.active = store.list[0]?.id ?? null;
  return store;
}

async function loadOnce() {
  const got = await chrome.storage.local.get([WALLETS, OLD_VAULT]);
  let store = got[WALLETS];
  if (!store && got[OLD_VAULT]) {   // version 1: one wallet
    const r = got[OLD_VAULT];
    const id = crypto.randomUUID();
    store = { v: 2, active: id, list: [{ id, name: 'Wallet 1', kind: r.kind || 'words', net: r.net, address: null, vault: { iterations: r.iterations, salt: r.salt, iv: r.iv, data: r.data } }] };
    await chrome.storage.local.set({ [WALLETS]: store });
    await chrome.storage.local.remove(OLD_VAULT);
  }
  store ??= { v: 2, active: null, list: [] };
  store.list = store.list.filter((w) => w.net === NET.hrp);
  if (!store.list.some((w) => w.id === store.active)) store.active = store.list[0]?.id ?? null;
  return store;
}

// Changes the wallet list under the lock (records.js mutate): fn(store) changes it and returns false to
// leave it unsaved; whatever else it returns is passed back.
async function changeStore(fn) {
  let out;
  await mutate(WALLETS, async (raw) => {
    const store = normalize(raw);
    out = await fn(store);
    return out === false ? undefined : store;
  });
  return out;
}

// [{ id, name, kind, address, backedUp }] and the active wallet's id. Nothing secret. backedUp is
// true once the user has shown they have the backup (words checked, restored from words, saved
// the backup, or said so); false or missing means remind them.
export async function listWallets() {
  const store = await load();
  return { active: store.active, list: store.list.map(({ id, name, kind, address, backedUp }) => ({ id, name, kind, address, backedUp: !!backedUp })) };
}

export async function setBackedUp(id, yes = true) {
  await changeStore((store) => {
    const w = store.list.find((x) => x.id === id);
    if (!w || !!w.backedUp === yes) return false;
    w.backedUp = yes;
  });
}

export async function hasVault() {
  return (await load()).list.length > 0;
}

// Every wallet's { kind, secret }, by id, or null if the password is wrong.
export async function unlockAll(password) {
  const store = await load();
  const ring = keyRing(password);
  const out = {};
  for (const w of store.list) {
    const secret = await unseal(w.vault, ring);
    if (secret === null) return null;
    out[w.id] = { kind: w.kind, secret };
  }
  if (store.list.some((w) => !w.vault.kdf)) await toScrypt(out, ring).catch(() => {});   // tried again next time
  return out;
}

// Moves vaults from before 0.2.9 (PBKDF2) to scrypt, with the password just checked. Each new vault is opened
// again before it's saved, and only vaults still as they were are replaced (in the store's lock, against a
// fresh read), so a failure or another page's change at the same moment loses nothing.
async function toScrypt(secrets, ring) {
  await mutate(WALLETS, async (store) => {   // as stored: wallets of every network
    if (!store?.list) return undefined;
    const kdf = sharedKdf(store) || newKdf();
    let changed = false;
    for (const w of store.list) {
      if (w.vault.kdf || !secrets[w.id]) continue;
      const vault = await seal(secrets[w.id].secret, ring, kdf);
      if ((await unseal(vault, ring)) !== secrets[w.id].secret) throw new Error('re-encryption check failed');
      w.vault = vault;
      changed = true;
    }
    return changed ? store : undefined;
  });
}

// One wallet's { kind, secret } (the active one by default), or null if the password is wrong.
export async function openVault(password, id = null) {
  const store = await load();
  const w = store.list.find((x) => x.id === (id ?? store.active));
  if (!w) return null;
  const secret = await unseal(w.vault, keyRing(password));
  return secret === null ? null : { kind: w.kind, secret };
}

/**
 * Adds a wallet and makes it the active one; returns its id. With wallets already saved, the
 * password must be the one they use (every wallet shares it) -- unless `replaceAll`, which removes
 * them first (a forgotten password: start again from backups). Throws Error('password') or
 * Error('duplicate').
 */
export async function addWallet({ kind, secret }, password, { name = null, address = null, replaceAll = false, backedUp = false } = {}) {
  return changeStore(async (store) => {
    if (replaceAll) { store.list = []; store.active = null; }
    const ring = keyRing(password);
    if (store.list.length && (await unseal(store.list[0].vault, ring)) === null) throw new Error('password');
    if (address && store.list.some((w) => w.address === address)) throw new Error('duplicate');
    const id = crypto.randomUUID();
    const n = store.list.length + 1;
    store.list.push({ id, name: (name || '').trim() || (kind === 'core' ? `Core wallet ${n}` : `Wallet ${n}`), kind, net: NET.hrp, address, backedUp, vault: await seal(secret, ring, sharedKdf(store) || newKdf()) });
    store.active = id;
    return id;
  });
}

export async function setActiveWallet(id) {
  await changeStore((store) => { if (!store.list.some((w) => w.id === id)) return false; store.active = id; });
}

export async function renameWallet(id, name) {
  const clean = String(name).trim().slice(0, 40);
  await changeStore((store) => { const w = store.list.find((x) => x.id === id); if (!w || !clean) return false; w.name = clean; });
}

// Records a wallet's first receive address (for the list, and to spot the same wallet added twice).
export async function setWalletAddress(id, address) {
  await changeStore((store) => { const w = store.list.find((x) => x.id === id); if (!w || w.address === address) return false; w.address = address; });
}

// Removes one wallet; returns the id of the wallet that is active now, or null if none is left.
export async function removeWallet(id) {
  const active = await changeStore((store) => {
    store.list = store.list.filter((w) => w.id !== id);
    if (store.active === id) store.active = store.list[0]?.id ?? null;
    return store.active;
  });
  await forgetWallet(id);
  return active;
}

// Re-encrypts every wallet under a new password. False if the current password is wrong.
export async function changePassword(current, next) {
  const done = await changeStore(async (store) => {
    const secrets = [];
    const old = keyRing(current);
    for (const w of store.list) {
      const secret = await unseal(w.vault, old);
      if (secret === null) return false;
      secrets.push(secret);
    }
    const ring = keyRing(next), kdf = newKdf();   // a new salt with the new password
    for (let i = 0; i < store.list.length; i++) store.list[i].vault = await seal(secrets[i], ring, kdf);
    return true;
  });
  return done === true;
}

// The public addresses the background checks for incoming payments (no secrets). True if changed.
export async function setWatched(id, addresses) {
  const list = [...new Set(addresses)].slice(0, 100);
  return (await changeStore((store) => {
    const w = store.list.find((x) => x.id === id);
    if (!w || JSON.stringify(w.watch) === JSON.stringify(list)) return false;
    w.watch = list;
    return true;
  })) === true;
}

// ---------------------------------------------------------------- settings, address book

const SETTINGS = 'settings';
// What's wrong with a new password, or null. The vault is encrypted with a key from the password, so a
// copy of it (a stolen browser profile) can be attacked offline at the attacker's own pace: the password
// has to hold up to that. Checked only when a password is set or changed; existing passwords still unlock.
export const MIN_PASSWORD = 12;
const COMMON = /^(.)\1*$|^(?:password|passw0rd|qwerty|azerty|abc|123|letmein|iloveyou|truenorth|north|wallet|bitcoin|admin|welcome)+[\d\W_]*$/i;
export function passwordProblem(pw) {
  if (pw.length < MIN_PASSWORD) return `Use at least ${MIN_PASSWORD} characters. A few unrelated words work well.`;
  if (new Set(pw).size < 5 || COMMON.test(pw) || /^\d+$/.test(pw)) return 'That password is too easy to guess. A few unrelated words work well.';
  return null;
}

export const DEFAULT_SETTINGS = { autoLockMinutes: 15, notify: true, wholeAddresses: false, sitePayments: false };

export async function getSettings() {
  const { [SETTINGS]: s } = await chrome.storage.local.get(SETTINGS);
  return { ...DEFAULT_SETTINGS, ...s };
}

export async function setSettings(patch) {
  await mutate(SETTINGS, (s) => ({ ...DEFAULT_SETTINGS, ...s, ...patch }));
}

const CONTACTS = 'contacts';

// [{ name, address }], by name.
export async function listContacts() {
  const { [CONTACTS]: list = [] } = await chrome.storage.local.get(CONTACTS);
  return list.filter((c) => c.net === NET.hrp).sort((a, b) => a.name.localeCompare(b.name));
}

// Adds or renames a contact. Throws if the address isn't valid on this network.
export async function saveContact(name, address) {
  const addr = String(address).trim().toLowerCase();
  scriptFromAddress(addr, NET);
  const clean = String(name).trim().slice(0, 40);
  if (!clean) throw new Error('Give the contact a name.');
  await mutate(CONTACTS, (list = []) => [...list.filter((c) => !(c.address === addr && c.net === NET.hrp)), { name: clean, address: addr, net: NET.hrp }]);
}

export async function removeContact(address) {
  await mutate(CONTACTS, (list = []) => list.filter((c) => !(c.address === address && c.net === NET.hrp)));
}

export async function deleteVault() {
  await chrome.storage.local.remove([WALLETS, OLD_VAULT]);
}

// ---------------------------------------------------------------- the chain, via the explorer

async function api(path, options) {
  const base = await serverUrl();
  const url = path.startsWith('history?')
    ? `${base}/api/v1/address/${new URLSearchParams(path.slice(8)).get('address')}/summary?limit=50`
    : `${base}/api/v1/wallet/${path}`;
  let res;
  try {
    res = await fetch(url, { cache: 'no-store', ...options, signal: AbortSignal.timeout(20000) });
  } catch {
    throw new Error('The explorer is not responding. Try again shortly.');
  }
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw serverError(res.status, body);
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

// The wallet's first receive address (m/88'/<coin>'/0'/0/0).
export function firstAddress(wallet) {
  return key(wallet, 0, 0).address;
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
// Balances (miettes): spendable (confirmed coins, plus change from this wallet's own payments still waiting for
// a block: spendable at once, as in TrueNorth Core), maturing (mined, not yet 100 blocks), sent (those
// payments' amounts, shown as confirming) and sending (coins spent by a payment this wallet didn't make, e.g.
// another wallet with the same private key).
export async function refresh(wallet) {
  const found = await discover(wallet);
  const spent = await recentlySpent();
  const coins = [];
  const balance = { spendable: 0n, maturing: 0n, sending: 0n, sent: 0n, scheduled: 0n };
  // coins a scheduled payment will spend: not offered to other payments, counted apart
  const reserved = new Set();
  if (wallet.id) for (const r of await scheduled(wallet.id)) if (r.status === 'waiting') for (const i of r.inputs) reserved.add(`${i.txid}:${i.vout}`);
  const outgoingCoins = [];   // coins the explorer still shows, spent by a pending payment
  for (let i = 0; i < found.used.length; i += 100) {
    const r = await api(`utxos?addresses=${found.used.slice(i, i + 100).join(',')}`);
    for (const [address, list] of Object.entries(r.utxos)) {
      for (const u of list) {
        const amount = BigInt(u.amount);
        if (u.spent_in_mempool_by || spent.has(`${u.txid}:${u.vout}`)) { balance.sending += amount; outgoingCoins.push(`${u.txid}:${u.vout}`); }
        else if (!u.spendable) balance.maturing += amount;
        else if (reserved.has(`${u.txid}:${u.vout}`)) balance.scheduled += amount;
        else {
          balance.spendable += amount;
          coins.push({ txid: u.txid, vout: u.vout, amount, script: scriptFromAddress(address, NET), key: wallet.keys.get(address) });
        }
      }
    }
  }
  // This wallet's own payments still waiting for a block (the explorer shows only confirmed coins). A payment
  // is still waiting while the explorer shows its coins as spent, or while its coins are the change of an
  // earlier waiting payment (a chain). Its amount counts as sent, not its coins as "on their way out", and its
  // change becomes a spendable coin, built from the record of the payment. Oldest first, so a chain follows
  // itself. Once a payment confirms its coins disappear from the explorer and its change is an ordinary coin
  // there: nothing is counted twice.
  if (wallet.id) {
    const keyByScript = new Map([...wallet.keys.values()].map((k) => [bytesToHex(scriptFromAddress(k.address, NET)), k]));
    const out = new Set(outgoingCoins);
    const own = new Map();   // 'txid:vout' -> change coin of a waiting payment
    for (const r of (await outgoing(wallet.id)).slice().reverse()) {
      if (r.status !== 'pending') continue;
      const ins = r.inputs.map((i) => `${i.txid}:${i.vout}`);
      if (!ins.some((c) => out.has(c) || own.has(c))) continue;   // confirmed (or dropped by the network)
      r.inputs.forEach((i, k) => { if (out.delete(ins[k])) balance.sending -= BigInt(i.amount); own.delete(ins[k]); });
      // A payment to one of this wallet's own addresses (moving coins, e.g. with Max) isn't sent anywhere:
      // its output is the wallet's at once, like change.
      if (!keyByScript.has(r.outputs[0]?.script)) balance.sent += BigInt(r.amount);
      r.outputs.forEach((o, vout) => {
        const key = keyByScript.get(o.script);
        if (key) own.set(`${r.txid}:${vout}`, { txid: r.txid, vout, amount: BigInt(o.amount), script: hexToBytes(o.script), key, unconfirmed: true });
      });
    }
    for (const [c, coin] of own) {
      if (spent.has(c)) continue;   // just spent by a payment not yet in the records
      if (reserved.has(c)) { balance.scheduled += coin.amount; continue; }
      balance.spendable += coin.amount;
      coins.push(coin);
    }
  }
  const { wholeAddresses } = await getSettings();   // coin selection's choice, for preparePayment
  return { balance, coins, receive: found.nextReceive.address, change: found.nextChange, used: found.used, indexing: found.indexing, wholeAddresses };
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
  return (await fees()).normal;
}

// The highest fee rate the wallet uses or accepts, in miettes per vbyte. TrueNorth's rates are a few
// miettes; the cap keeps a wrong or compromised explorer from talking the wallet into a huge fee
// (Speed up picks its rate from the explorer's "fast" without the user typing a number).
export const MAX_FEE_RATE = 100n;
// A fee worth a second look: over 0.001 NORTH, or over a tenth of the amount sent.
export const isLargeFee = (fee, amount) => fee > 100_000n || fee * 10n > amount;

const clampRate = (v, floor = 1n) => { const r = BigInt(v); return r < floor ? floor : r > MAX_FEE_RATE ? MAX_FEE_RATE : r; };

// Fee rates in miettes per vbyte: slow (the relay minimum), normal (~6 blocks), fast (~2 blocks),
// each kept within 1..MAX_FEE_RATE whatever the explorer says.
export async function fees() {
  try {
    const f = await api('fees');
    const slow = clampRate(f.minimum);
    return { slow, normal: clampRate(f.normal, slow), fast: clampRate(f.fast, slow) };
  } catch {
    return { slow: 1n, normal: 2n, fast: 2n };
  }
}

// ---------------------------------------------------------------- payments this wallet sent
//
// The explorer lists confirmed coins only, so a payment shows as pending (and can be sped up) from
// the wallet's own record of it: public details only -- amounts, scripts, the coins it spends and
// their addresses (to find their keys again) -- kept per wallet in chrome.storage.local.

export async function recordOutgoing(walletId, plan, id, to, rate) {
  const rec = {
    txid: id, time: Math.floor(Date.now() / 1000), to, status: 'pending',
    amount: String(plan.tx.outputs[0].amount), fee: String(plan.fee), rate: String(rate),
    version: plan.tx.version, locktime: plan.tx.locktime,
    inputs: plan.tx.inputs.map((inp, k) => ({ txid: inp.txid, vout: inp.vout, amount: String(plan.prevouts[k].amount), script: bytesToHex(plan.prevouts[k].script), address: plan.keys[k].address })),
    outputs: plan.tx.outputs.map((o) => ({ amount: String(o.amount), script: bytesToHex(o.script) })),
    ...(plan.max ? { max: true } : {}),   // sent with Max: speeding it up may take the fee from the amount
  };
  await changeOutgoing(walletId, (list) => [rec, ...list.filter((r) => r.txid !== id)]);
  return rec;
}

// Is a recorded payment to one of this wallet's own addresses?
export function toSelf(wallet, rec) {
  return Boolean(rec && wallet?.keys?.has(rec.to));
}

export async function updateOutgoing(walletId, id, patch) {
  await changeOutgoing(walletId, (list) => { const r = list.find((x) => x.txid === id); if (r) Object.assign(r, patch); });
}

/**
 * A replacement for a pending payment at a higher fee rate (replace-by-fee): the same coins, the
 * same payment, the extra fee taken from the change -- or, only for a payment sent with Max, from
 * the amount sent. Throws Error('funds') if the change can't cover it, Error('no-change') for any
 * other payment without change (one whose change would have been dust: the amount must stay what the
 * recipient asked for), Error('keys') if the wallet can't find a key (refresh first).
 */
export function prepareBump(rec, wallet, rate) {
  rate = BigInt(rate);
  const prevouts = rec.inputs.map((i) => ({ amount: BigInt(i.amount), script: hexToBytes(i.script) }));
  const keys = rec.inputs.map((i) => wallet.keys.get(i.address));
  if (keys.some((k) => !k)) throw new Error('keys');
  const total = prevouts.reduce((n, p) => n + p.amount, 0n);
  const pay = { amount: BigInt(rec.outputs[0].amount), script: hexToBytes(rec.outputs[0].script) };
  const change = rec.outputs[1] ? hexToBytes(rec.outputs[1].script) : null;
  const n = prevouts.length;
  let outputs, fee;
  if (change) {
    const feeWith = rate * BigInt(vsize(n, [pay.script, change]));
    const left = total - pay.amount - feeWith;
    if (left >= DUST_LIMIT) { outputs = [pay, { amount: left, script: change }]; fee = feeWith; }
    else if (total - pay.amount >= rate * BigInt(vsize(n, [pay.script]))) { outputs = [pay]; fee = total - pay.amount; }
    else throw new Error('funds');
  } else {
    if (!rec.max) throw new Error('no-change');
    fee = rate * BigInt(vsize(n, [pay.script]));
    if (total - fee < DUST_LIMIT) throw new Error('funds');
    outputs = [{ amount: total - fee, script: pay.script }];
  }
  // a replacement must pay more in total, by at least the relay rate (1/vbyte) for its own size
  if (fee < BigInt(rec.fee) + BigInt(vsize(n, outputs.map((o) => o.script)))) throw new Error('too-small');
  const tx = { version: rec.version, locktime: rec.locktime, inputs: rec.inputs.map((i) => ({ txid: i.txid, vout: i.vout, sequence: 0xfffffffd })), outputs };
  return { tx, prevouts, keys, fee, change: outputs[1]?.amount ?? 0n, max: Boolean(rec.max) };
}

// An unsigned payment, ready to review. amount is miettes, or 'max' for everything spendable.
/**
 * An unsigned payment, ready to review. amount is miettes, or 'max' for everything spendable. changeAddress
 * (the wallet's permanent address) receives the change instead of a new change address.
 */
export function preparePayment(state, toAddress, amount, rate, locktime = 0, { changeAddress = null } = {}) {
  const toScript = scriptFromAddress(toAddress, NET);
  if (changeAddress) state = { ...state, change: { address: changeAddress } };
  if (amount === 'max') {
    const total = state.coins.reduce((n, c) => n + c.amount, 0n);
    const fee = rate * BigInt(vsize(state.coins.length, [toScript]));
    amount = total - fee;
    if (amount < DUST_LIMIT) throw new Error('funds');
    return { ...buildPayment({ utxos: state.coins, toScript, amount, changeScript: scriptFromAddress(state.change.address, NET), feeRate: rate, wholeAddresses: state.wholeAddresses, locktime }), max: true };
  }
  return buildPayment({ utxos: state.coins, toScript, amount, changeScript: scriptFromAddress(state.change.address, NET), feeRate: rate, wholeAddresses: state.wholeAddresses, locktime });
}

// ---------------------------------------------------------------- escrow (escrow.js)
//
// 2 of 3 people hold the coins. Each wallet has one escrow key (m/88'/<coin>'/0'/4/0), shared as hex. An escrow
// is made from three keys; its "details" text lets the other two add the same escrow. A payout is prepared and
// signed by one, sent to another as a "request" text, checked, signed and broadcast by them.

const DETAILS = 'truenorth-escrow:';
const REQUEST = 'truenorth-escrow-request:';
const b64u = (s) => btoa(unescape(encodeURIComponent(s))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64u = (t) => decodeURIComponent(escape(atob(t.replace(/-/g, '+').replace(/_/g, '/'))));

export const myEscrowKey = (wallet) => bytesToHex(E.escrowKey(wallet.master, NET).publicKey);

async function keepEscrow(walletId, keys, label, people = {}) {
  const script = E.escrowScript(keys);
  const escrow = { address: E.escrowAddress(script, NET), label: String(label || '').trim().slice(0, 40), script: bytesToHex(script),
    keys: keys.map(bytesToHex).sort(), created: Math.floor(Date.now() / 1000), people };
  await changeEscrows(walletId, (list) => {
    if (list.some((x) => x.address === escrow.address)) throw new Error('This escrow is already in this wallet.');
    return [escrow, ...list];
  });
  return escrow;
}

// A new escrow from the other two people's keys (hex). Returns it.
export async function createEscrow(walletId, wallet, otherKeys, label, name = '') {
  const mine = E.escrowKey(wallet.master, NET).publicKey;
  const keys = [mine, ...otherKeys.map(E.parseKey)];
  if (keys.slice(1).some((k) => bytesToHex(k) === bytesToHex(mine))) throw new Error('Use the other two people\'s keys: yours is added automatically.');
  const escrow = await keepEscrow(walletId, keys, label, { [bytesToHex(mine)]: me(wallet, name) });
  escrow.relayed = await shareEscrow(wallet, escrow, name);
  return escrow;
}

// The text that lets the other two add the same escrow (public: the three keys and the label).
export const escrowDetails = (escrow) => DETAILS + b64u(JSON.stringify({ v: 1, label: escrow.label, keys: escrow.keys }));

// Adds an escrow from its details text; this wallet's key must be one of its three.
export async function addEscrowFromDetails(walletId, wallet, text, label = null) {
  const t = String(text || '').trim();
  if (!t.startsWith(DETAILS)) throw new Error('That isn\'t escrow details (they start with "truenorth-escrow:").');
  let d;
  try { d = JSON.parse(unb64u(t.slice(DETAILS.length))); } catch { throw new Error('These escrow details are damaged. Ask for them again.'); }
  const keys = (d.keys || []).map(E.parseKey);
  if (!keys.some((k) => bytesToHex(k) === myEscrowKey(wallet))) throw new Error('This escrow doesn\'t include this wallet\'s escrow key, so this wallet can\'t sign for it. Check you\'re in the right wallet.');
  const escrow = await keepEscrow(walletId, keys, label || d.label, { [myEscrowKey(wallet)]: me(wallet, '') });
  await introduce(wallet, escrow, '').catch(() => {});
  return escrow;
}

export async function removeEscrow(walletId, address) {
  await changeEscrows(walletId, (list) => list.filter((x) => x.address !== address));
}

// Each escrow with its coins: [{ ...escrow, coins, total, outgoing }]. outgoing: the transactions in the
// mempool spending its coins (a payout on its way, seen by all three wallets, not only the one that sent it).
export async function escrowBalances(walletId) {
  const list = await escrows(walletId);
  if (!list.length) return [];
  const r = await api(`utxos?addresses=${list.map((x) => x.address).join(',')}`);
  return list.map((x) => {
    const all = r.utxos[x.address] || [];
    const coins = all.filter((u) => !u.spent_in_mempool_by).map((u) => ({ txid: u.txid, vout: u.vout, amount: BigInt(u.amount) }));
    const outgoing = [...new Set(all.map((u) => u.spent_in_mempool_by).filter(Boolean))];
    return { ...x, coins, total: coins.reduce((n, c) => n + c.amount, 0n), outgoing };
  });
}

// An escrow's payments in and out, newest first: [{ txid, time, delta, confirmations, pending }]. Confirmed ones
// from the explorer; payouts this wallet sent (exact amounts) and any in the mempool are added as pending.
export async function escrowHistory(walletId, escrow) {
  let list = [];
  try { list = await history([escrow.address]); } catch { /* shown without the confirmed part */ }
  const known = new Set(list.map((t) => t.txid));
  const sent = ((await escrows(walletId)).find((x) => x.address === escrow.address)?.payouts || []);
  const extra = [
    ...sent.filter((p) => !known.has(p.txid)).map((p) => ({ txid: p.txid, time: p.time, delta: -(BigInt(p.amount) + BigInt(p.fee)), pending: true, paid: BigInt(p.amount), to: p.to })),
    ...(escrow.outgoing || []).filter((id) => !known.has(id) && !sent.some((p) => p.txid === id)).map((id) => ({ txid: id, time: Math.floor(Date.now() / 1000), delta: null, pending: true })),
  ];
  const byId = new Map(sent.map((p) => [p.txid, p]));
  return [...extra, ...list.map((t) => ({ ...t, paid: byId.has(t.txid) ? BigInt(byId.get(t.txid).amount) : null, to: byId.get(t.txid)?.to }))];
}

/**
 * Checks the amounts of the escrow coins a payout spends against the transactions that made them, fetched as raw
 * bytes from the server's explorer API and checked here by their id. Needed when a payout spends more than one coin:
 * an escrow's signatures (segwit v0, BIP-143) commit only to the amount of the coin each one signs, so amounts from
 * the server, wrong in different ways on different attempts, could add up to a valid payout that pays more fee than
 * shown. With one coin, a wrong amount only makes the payout invalid, so there's nothing to check.
 */
async function checkEscrowCoins(coins, script) {
  if (coins.length < 2) return;
  const base = await serverUrl();
  const want = bytesToHex(E.escrowOutputScript(script));
  const txs = new Map();
  for (const c of coins) {
    if (!txs.has(c.txid)) {
      let tx;
      try {
        const res = await fetch(`${base}/api/tx/${c.txid}`, { cache: 'no-store', signal: AbortSignal.timeout(20000) });
        tx = parseTx(hexToBytes(String((await res.json()).hex || '')));
      } catch {
        throw new Error('The server couldn\'t confirm the amounts of this escrow\'s coins, which is needed for a payout that spends more than one. Try again shortly.');
      }
      if (tx.txid !== c.txid) throw new Error('The server sent the wrong transaction for one of this escrow\'s coins, so it isn\'t safe to sign. Try again later, or choose another server in Settings.');
      txs.set(c.txid, tx);
    }
    const out = txs.get(c.txid).outputs[c.vout];
    if (!out || out.amount !== BigInt(c.amount) || bytesToHex(out.script) !== want) {
      throw new Error('The coin amounts for this payout don\'t match the blockchain, so it isn\'t safe to sign. Try again later, or choose another server in Settings.');
    }
  }
}

/**
 * Prepares a payout from an escrow (escrowBalances' entry) to `toAddress` and signs it with this wallet's key.
 * Returns { request (text for a co-signer), amount, fee, change }.
 */
export async function prepareEscrowPayout(wallet, escrow, toAddress, amount, rate) {
  await assertUnlocked();   // it signs (the first of two signatures)
  const script = hexToBytes(escrow.script);
  const p = E.preparePayout({ coins: escrow.coins, script, toScript: scriptFromAddress(toAddress, NET), amount, feeRate: rate });
  await checkEscrowCoins(p.coins, script);
  const key = E.escrowKey(wallet.master, NET);
  const req = {
    v: 1, escrow: escrow.address, script: escrow.script,
    inputs: p.tx.inputs.map((i, k) => ({ txid: i.txid, vout: i.vout, amount: String(p.coins[k].amount) })),
    outputs: p.tx.outputs.map((o) => ({ amount: String(o.amount), script: bytesToHex(o.script) })),
    signer: bytesToHex(key.publicKey), signatures: E.signPayout(p, script, key).map(bytesToHex),
  };
  return { request: REQUEST + b64u(JSON.stringify(req)), amount: p.tx.outputs[0].amount, fee: p.fee, change: p.change };
}

/**
 * Reads a payout request for review: { escrow (this wallet's), pays: [{ address, amount }], change, fee, signer
 * label, ready }, or throws with a plain message. The first signer's signatures are checked against the payout.
 */
export async function readEscrowRequest(walletId, wallet, text) {
  const t = String(text || '').trim();
  if (!t.startsWith(REQUEST)) throw new Error('That isn\'t an escrow request (it starts with "truenorth-escrow-request:").');
  let r;
  try { r = JSON.parse(unb64u(t.slice(REQUEST.length))); } catch { throw new Error('This request is damaged. Ask for it again.'); }
  const escrow = (await escrows(walletId)).find((x) => x.address === r.escrow && x.script === r.script);
  if (!escrow) throw new Error('This request is for an escrow that isn\'t in this wallet. Add the escrow first (from its details), or switch wallets.');
  const script = hexToBytes(escrow.script);
  const prepared = {
    tx: { version: 2, locktime: 0, inputs: r.inputs.map((i) => ({ txid: i.txid, vout: i.vout, sequence: 0xfffffffd })), outputs: r.outputs.map((o) => ({ amount: BigInt(o.amount), script: hexToBytes(o.script) })) },
    coins: r.inputs.map((i) => ({ txid: i.txid, vout: i.vout, amount: BigInt(i.amount) })),
  };
  const signer = hexToBytes(r.signer);
  if (!escrow.keys.includes(r.signer) || r.signer === myEscrowKey(wallet)) throw new Error('This request isn\'t signed by one of the other two people in the escrow.');
  const signatures = r.signatures.map(hexToBytes);
  if (!E.checkSignatures(prepared, script, signer, signatures)) throw new Error('This request has been changed since it was signed, so it can\'t be used. Ask for a new one.');
  await checkEscrowCoins(prepared.coins, script);   // the amounts came from the other person's server
  const back = bytesToHex(E.escrowOutputScript(script));
  const total = prepared.coins.reduce((n, c) => n + c.amount, 0n);
  const outs = prepared.tx.outputs;
  return {
    walletId, id: idOf(t), escrow, prepared, script, first: { publicKey: signer, signatures },
    pays: outs.filter((o) => bytesToHex(o.script) !== back).map((o) => ({ address: addressOf(o.script), amount: o.amount })),
    change: outs.filter((o) => bytesToHex(o.script) === back).reduce((n, o) => n + o.amount, 0n),
    fee: total - outs.reduce((n, o) => n + o.amount, 0n),
  };
}

// Signs a reviewed request with this wallet's key, finishes it and sends it. Returns the transaction id.
export async function signAndSendEscrowRequest(wallet, review) {
  await assertUnlocked();
  const key = E.escrowKey(wallet.master, NET);
  const mine = { publicKey: key.publicKey, signatures: E.signPayout(review.prepared, review.script, key) };
  const tx = E.finishPayout(review.prepared, review.script, review.escrow.keys.map(hexToBytes), review.first, mine);
  const id = txid(tx);
  let r;
  try {
    r = await api('broadcast', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ hex: bytesToHex(serialize(tx)) }) });
  } catch (e) {
    // Sent already (an earlier click whose answer was slow or lost): the network has this very payout, so it's
    // done, not an error. Same when the explorer didn't answer but the payout reached it anyway.
    const sentAlready = /txn-already-known|txn-already-in-mempool|already in block chain/.test(e.message)
      || (/not responding/.test(e.message) && (await txStatus(id)) !== null);
    if (!sentAlready) throw e;
    r = { txid: id };
  }
  if (r.txid !== id) throw new Error('The node returned a different transaction id.');
  // kept with the escrow, so its history shows the exact amount and recipient (the explorer only knows totals)
  const pay = review.pays[0];
  if (pay) {
    await changeEscrows(review.walletId, (list) => {
      const e = list.find((x) => x.address === review.escrow.address);
      if (e && !(e.payouts || []).some((x) => x.txid === r.txid)) {
        e.payouts = [{ txid: r.txid, amount: String(pay.amount), to: pay.address, fee: String(review.fee), time: Math.floor(Date.now() / 1000) }, ...(e.payouts || [])].slice(0, 50);
      }
    });
  }
  // tell the other two (the one who asked sees it approved; the third stops being asked)
  const base = await relayBase();
  if (base && pay) {
    const sender = E.escrowKey(wallet.master, NET), body = { escrow: review.escrow.address, txid: r.txid, request: review.id, amount: String(pay.amount), to: pay.address, fee: String(review.fee) };
    await Promise.allSettled(review.escrow.keys.filter((k) => k !== bytesToHex(sender.publicKey)).map(async (k) => Relay.send(base, k, await Relay.seal(sender, k, 'done', body))));
  }
  await changeEscrowRequests(review.walletId, (list) => list.filter((x) => x.id !== review.id));
  return r.txid;
}

// ---------------------------------------------------------------- the escrow relay (relay.js)
//
// The wallets in an escrow reach each other through the relay on the explorer's server, so their owners don't
// copy text around: an invite gathers the other two's keys, names and payout addresses; the escrow then appears
// in all three wallets; a payout request reaches both co-signers, and an approval tells the others. What a person
// says about themselves (name, payout address) is only taken from a message signed by that person's own key.

const INVITE = 'truenorth-escrow-invite:';
const idOf = (text) => bytesToHex(sha256h(new TextEncoder().encode(text))).slice(0, 16);
const cleanName = (n) => String(n || '').replace(/[\u0000-\u001f]/g, '').trim().slice(0, 30);
const cleanAddress = (a) => { try { scriptFromAddress(String(a), NET); return String(a); } catch { return null; } };
const me = (wallet, name) => ({ name: cleanName(name), address: firstAddress(wallet) });

// The relay's address: Settings can name another or turn it off (''); otherwise the explorer's /escrow-relay.
export async function relayBase() {
  const { settings } = await chrome.storage.local.get('settings');
  if (settings && 'relay' in settings) return settings.relay || null;
  return `${await serverUrl()}/escrow-relay`;
}

async function relaySend(wallet, toHex, type, body) {
  const base = await relayBase();
  if (!base) throw new Error('The escrow relay is turned off in Settings.');
  await Relay.send(base, toHex, await Relay.seal(E.escrowKey(wallet.master, NET), toHex, type, body));
}

const others = (wallet, escrow) => escrow.keys.filter((k) => k !== myEscrowKey(wallet));

// Sends this wallet's own name and payout address to the other two in the escrow.
async function introduce(wallet, escrow, name) {
  if (!(await relayBase())) return;
  await Promise.all(others(wallet, escrow).map((k) => relaySend(wallet, k, 'member', { escrow: escrow.address, ...me(wallet, name) })));
}

// Sends a new escrow to the other two (who add it by themselves), with this wallet's name and address.
async function shareEscrow(wallet, escrow, name) {
  if (!(await relayBase())) return false;
  try {
    await Promise.all(others(wallet, escrow).map((k) => relaySend(wallet, k, 'escrow', { details: escrowDetails(escrow), ...me(wallet, name) })));
    return true;
  } catch { return false; }
}

/** An invite for the other two: they open it in their wallets, which send this wallet their keys, names and
 * payout addresses; when both have, the escrow is made here and sent to them. Returns the invite text. */
export async function createInvite(walletId, wallet, label, name) {
  label = String(label || '').trim().slice(0, 40);
  if (!label) throw new Error('Give the escrow a name first, so the others know what they\'re joining.');
  if (!(await relayBase())) throw new Error('Invites need the escrow relay, which is turned off in Settings. Exchange escrow keys instead.');
  const id = bytesToHex(crypto.getRandomValues(new Uint8Array(8)));
  await changeEscrowInvites(walletId, (list) => [{ id, label, name: cleanName(name), created: Math.floor(Date.now() / 1000), joined: [] }, ...list]);
  return INVITE + b64u(JSON.stringify({ v: 1, id, k: myEscrowKey(wallet), label, name: cleanName(name) }));
}

export const inviteText = (wallet, inv) => INVITE + b64u(JSON.stringify({ v: 1, id: inv.id, k: myEscrowKey(wallet), label: inv.label, name: inv.name }));
export const isInvite = (text) => String(text || '').trim().startsWith(INVITE);

/** Joins an invite: sends the inviter this wallet's escrow key, name and payout address. */
export async function joinInvite(walletId, wallet, text, name) {
  let inv;
  try { inv = JSON.parse(unb64u(String(text).trim().slice(INVITE.length))); } catch { throw new Error('This invite is damaged. Ask for it again.'); }
  E.parseKey(inv.k);
  if (inv.k === myEscrowKey(wallet)) throw new Error('This is this wallet\'s own invite: send it to the other two people. (Switch wallets if you meant to join from another.)');
  if ((await escrowJoins(walletId)).some((j) => j.id === inv.id)) throw new Error('This wallet has already joined this invite. The escrow appears by itself once everyone has joined.');
  await relaySend(wallet, inv.k, 'join', { invite: inv.id, ...me(wallet, name) });
  const j = { id: inv.id, label: String(inv.label || '').slice(0, 40), inviter: inv.k, inviterName: cleanName(inv.name), name: cleanName(name), at: Math.floor(Date.now() / 1000) };
  await changeEscrowJoins(walletId, (list) => [j, ...list.filter((x) => x.id !== j.id)]);
  return j;
}

/** Sends a signed payout request to the other two, either of whom can approve it. */
export async function sendRequest(wallet, escrow, request) {
  await Promise.all(others(wallet, escrow).map((k) => relaySend(wallet, k, 'request', { escrow: escrow.address, request })));
}

/** Who is paid, by name when the address is one of the people's in the escrow. */
export function personFor(escrow, address) {
  const hit = Object.entries(escrow.people || {}).find(([, p]) => p.address === address);
  return hit ? { key: hit[0], name: hit[1].name } : null;
}

// One pass over this wallet's relay inbox. Returns what changed: { added: [escrow labels], requests: n }.
// One pass at a time across the extension's pages (popup, full tab): a page that finds another pass under way
// skips its own rather than read and handle the same messages again.
export function syncRelay(walletId, wallet) {
  return navigator.locks.request('tnw:relay-pass', { ifAvailable: true },
    (lock) => (lock ? syncOnce(walletId, wallet) : { added: [], requests: 0 }));
}

async function syncOnce(walletId, wallet) {
  const base = await relayBase();
  const out = { added: [], requests: 0 };
  if (!base) return out;
  const mine = E.escrowKey(wallet.master, NET);
  const msgs = await Relay.inbox(base, mine);
  const done = [];
  for (const m of msgs) {
    done.push(m.id);
    const o = await Relay.open(mine, m.box);
    if (!o || !o.body || typeof o.body !== 'object') continue;   // not for us, damaged, or not signed by its sender
    try {
      if (o.type === 'join') await onJoin(walletId, wallet, o);
      else if (o.type === 'escrow') { const x = await onEscrow(walletId, wallet, o); if (x) out.added.push(x.label || 'Escrow'); }
      else if (o.type === 'member') await onMember(walletId, o);
      else if (o.type === 'request') out.requests += await onRequest(walletId, o);
      else if (o.type === 'done') await onDone(walletId, o);
    } catch { /* a message that doesn't fit is dropped */ }
  }
  await Relay.ack(base, mine, done).catch(() => {});
  return out;
}

async function onJoin(walletId, wallet, o) {
  let full = null;
  await changeEscrowInvites(walletId, (invites) => {
    const inv = invites.find((x) => x.id === o.body.invite && !x.escrow);
    if (!inv || o.from === myEscrowKey(wallet) || inv.joined.some((j) => j.key === o.from) || inv.joined.length >= 2) return;
    inv.joined.push({ key: o.from, name: cleanName(o.body.name), address: cleanAddress(o.body.address) });
    if (inv.joined.length === 2) full = structuredClone(inv);
  });
  if (!full) return;
  const people = { [myEscrowKey(wallet)]: me(wallet, full.name) };
  for (const j of full.joined) people[j.key] = { name: j.name, address: j.address };   // each said by themselves
  const escrow = await keepEscrow(walletId, [E.escrowKey(wallet.master, NET).publicKey, ...full.joined.map((j) => hexToBytes(j.key))], full.label, people);
  await changeEscrowInvites(walletId, (invites) => { const inv = invites.find((x) => x.id === full.id); if (inv) inv.escrow = escrow.address; });
  await shareEscrow(wallet, escrow, full.name);
}

async function onEscrow(walletId, wallet, o) {
  const t = String(o.body.details || '');
  if (!t.startsWith(DETAILS)) return null;
  const d = JSON.parse(unb64u(t.slice(DETAILS.length)));
  const keys = (d.keys || []).map(E.parseKey).map(bytesToHex);
  if (!keys.includes(myEscrowKey(wallet)) || !keys.includes(o.from)) return null;   // must include us, and come from one of the three
  const fromSays = { name: cleanName(o.body.name), address: cleanAddress(o.body.address) };
  const address = E.escrowAddress(E.escrowScript(keys.map(hexToBytes)), NET);
  let known = false;
  await changeEscrows(walletId, (list) => {
    const x = list.find((e) => e.address === address);
    if (x) { known = true; x.people = { ...(x.people || {}), [o.from]: fromSays }; }
  });
  if (known) return null;
  const j = (await escrowJoins(walletId)).find((x) => x.inviter === o.from && x.label === d.label);
  const escrow = await keepEscrow(walletId, keys.map(hexToBytes), d.label, { [myEscrowKey(wallet)]: me(wallet, j?.name || ''), [o.from]: fromSays });
  if (j) await changeEscrowJoins(walletId, (list) => list.filter((x) => x.id !== j.id));
  await introduce(wallet, escrow, j?.name || '').catch(() => {});
  return escrow;
}

async function onMember(walletId, o) {
  await changeEscrows(walletId, (list) => {
    const x = list.find((e) => e.address === o.body.escrow && e.keys.includes(o.from));
    if (x) x.people = { ...(x.people || {}), [o.from]: { name: cleanName(o.body.name), address: cleanAddress(o.body.address) } };
  });
}

async function onRequest(walletId, o) {
  const x = (await escrows(walletId)).find((e) => e.address === o.body.escrow && e.keys.includes(o.from));
  const text = String(o.body.request || '');
  if (!x || !text.startsWith(REQUEST)) return 0;
  const id = idOf(text);
  let added = 0;
  await changeEscrowRequests(walletId, (list) => {
    if (list.some((r) => r.id === id)) return;
    added = 1;
    return [{ id, escrow: x.address, from: o.from, request: text, at: o.t }, ...list];
  });
  return added;
}

async function onDone(walletId, o) {
  const txid = String(o.body.txid || '');
  const entry = /^[0-9a-f]{64}$/.test(txid) ? { txid, amount: String(BigInt(o.body.amount)), to: cleanAddress(o.body.to), fee: String(BigInt(o.body.fee)), time: o.t, by: o.from } : null;
  let ours = false;
  await changeEscrows(walletId, (list) => {
    const x = list.find((e) => e.address === o.body.escrow && e.keys.includes(o.from));
    if (!x) return;
    ours = true;
    if (entry && !(x.payouts || []).some((p) => p.txid === txid)) x.payouts = [entry, ...(x.payouts || [])].slice(0, 50);
  });
  if (!ours) return;
  await changeEscrowRequests(walletId, (list) => list.filter((r) => r.id !== o.body.request));   // the same request text has the same id everywhere
}

// ---------------------------------------------------------------- the permanent address
//
// One address of the wallet that payments can send their change back to (a ticked box when sending), so
// its balance stays in one place, for example when the address is published somewhere. Kept per wallet in
// chrome.storage.local (public data). It must be one of the wallet's own addresses: change sent anywhere
// else would be lost.

const PERMANENT = 'permanent';

export async function permanentAddress(walletId) {
  const { [PERMANENT]: all = {} } = await chrome.storage.local.get(PERMANENT);
  return all[walletId] || null;
}

// Sets (or, with an empty value, clears) the permanent address. Throws unless it's this wallet's.
export async function setPermanentAddress(walletId, wallet, address) {
  const addr = String(address || '').trim().toLowerCase();
  if (addr) {
    scriptFromAddress(addr, NET);   // throws if it isn't an address of this network
    if (!wallet.keys.has(addr)) throw new Error('That isn\'t one of this wallet\'s addresses. Change sent there would be lost, so only this wallet\'s own addresses can be used.');
  }
  const all = await mutate(PERMANENT, (cur = {}) => { if (addr) cur[walletId] = addr; else delete cur[walletId]; return cur; });
  return all[walletId] || null;
}

// The wallet's addresses that have been used, and its receive address, with what's spendable on each.
export function walletAddresses(state) {
  const totals = new Map();
  for (const c of state.coins) totals.set(c.key.address, (totals.get(c.key.address) || 0n) + c.amount);
  return [...new Set([...state.used, state.receive])].map((address) => ({ address, amount: totals.get(address) || 0n }));
}

// The address of one of this network's output scripts (for showing where change goes).
export function addressOf(script) {
  const program = script.slice(2);
  const version = script[0] === 0 ? 0 : script[0] - 0x50;
  const enc = version === 0 ? bech32 : bech32m;
  return enc.encode(NET.hrp, [version, ...enc.toWords(program)], 120);
}

// Signs the reviewed payment and sends it; returns its transaction id.
export async function send(plan) {
  await assertUnlocked();
  signTransaction(plan.tx, plan.prevouts, plan.keys);
  let r;
  try {
    r = await api('broadcast', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ hex: bytesToHex(serialize(plan.tx)) }) });
  } catch (e) {
    if (/missing-inputs|bad-txns-inputs-missingorspent|txn-already-known|txn-already-in-mempool/.test(reasonOf(e))) {
      throw new Error('Some of these coins were spent a moment ago and your balance hasn\'t caught up yet. Wait a few seconds and try again.');
    }
    throw e;
  }
  if (r.txid !== txid(plan.tx)) throw new Error('The node returned a different transaction id.');
  await rememberSpent(plan.tx.inputs);
  return r.txid;
}

// ---------------------------------------------------------------- scheduled payments (scheduled.js)

// The latest lock time accepted: about ten years ahead. Anything later is far more likely a typo.
const MAX_AHEAD_SECONDS = 10 * 365 * 24 * 3600;

/**
 * The lock time for "send after": { block: n } (the payment is accepted once the chain reaches block n)
 * or { time: unixSeconds }. Throws with a plain message unless it's in the future and within ten years.
 */
export function lockTimeFor(when, tip, nowSeconds = Math.floor(Date.now() / 1000)) {
  if (when.block !== undefined) {
    const n = Number(when.block);
    if (!Number.isInteger(n) || n <= tip) throw new Error(`Choose a block after the current one (${tip}).`);
    if (n >= LOCKTIME_THRESHOLD || (n - tip) * 120 > MAX_AHEAD_SECONDS) throw new Error('That block is too far ahead (more than about ten years).');
    return n;
  }
  const t = Math.floor(Number(when.time));
  if (!Number.isFinite(t) || t <= nowSeconds + 60) throw new Error('Choose a date and time in the future.');
  if (t - nowSeconds > MAX_AHEAD_SECONDS) throw new Error('That date is too far ahead (more than about ten years).');
  return t;
}

// A coin within this much of what a scheduled payment needs is used as it is, without splitting it first.
const CLOSE_ENOUGH = 100_000n;   // 0.001 NORTH

// The smallest coin that covers `needed` on its own, or null.
const smallestCovering = (coins, needed) => coins.filter((c) => c.amount >= needed).sort((a, b) => (a.amount < b.amount ? -1 : a.amount > b.amount ? 1 : 0))[0] || null;

/**
 * A payment that can't be sent before `locktime`, ready to review. Coins can only be spent whole, and a
 * scheduled payment's coins are set aside until it's sent, so it sets aside exactly what it needs:
 *   - split: a payment to the wallet itself, sent now, breaks the coin(s) into one of exactly the amount plus
 *     the scheduled fee (which the scheduled payment then spends, without change) and the rest, spendable at
 *     once. The split is final (not replaceable): replacing it would remove the coin the scheduled payment
 *     spends.
 *   - no split, when the smallest coin that covers it is close enough to the amount, for Max, or as the
 *     `fallback` if the split can't be sent: that coin, its change coming back when the payment is sent.
 * Confirmed coins only (a waiting payment's change could vanish if that payment were replaced).
 * Returns { plan, split (or null), aside, fallback }.
 */
export function prepareScheduled(wallet, state, toAddress, amount, rate, locktime, { changeAddress = null } = {}) {
  rate = BigInt(rate);
  const coins = state.coins.filter((c) => !c.unconfirmed);
  // the split's rest, or the fallback's change, goes to the permanent address if asked
  const confirmed = { ...state, coins, ...(changeAddress ? { change: { address: changeAddress } } : {}) };
  const direct = (utxos) => preparePayment({ ...confirmed, coins: utxos }, toAddress, amount, rate, locktime);
  if (amount === 'max') { const plan = direct(coins); return { plan, split: null, aside: sumIn(plan), fallback: null }; }
  amount = BigInt(amount);
  const toScript = scriptFromAddress(toAddress, NET);
  const needed = amount + rate * BigInt(vsize(1, [toScript]));   // the exact coin: amount + the scheduled fee
  const single = smallestCovering(coins, needed);
  const fallback = single ? direct([single]) : direct(coins);
  // the coins to split: the smallest covering coin, or else the largest until they cover it and the split's fee
  let chosen = single ? [single] : [];
  if (!single) {
    let total = 0n;
    for (const c of [...coins].sort((a, b) => (b.amount > a.amount ? 1 : b.amount < a.amount ? -1 : 0))) {
      chosen.push(c); total += c.amount;
      if (total >= needed + rate * BigInt(vsize(chosen.length, [toScript, toScript])) + DUST_LIMIT) break;
    }
  }
  // "Empty each address I spend from": the split takes every other coin on those addresses too (into the rest)
  if (state.wholeAddresses) {
    const scripts = new Set(chosen.map((c) => bytesToHex(c.script)));
    chosen = coins.filter((c) => chosen.includes(c) || scripts.has(bytesToHex(c.script)));
  }
  const total = chosen.reduce((n, c) => n + c.amount, 0n);
  const exactKey = state.change;
  const restKey = key(wallet, 1, exactKey.index + 1);
  const exactScript = scriptFromAddress(exactKey.address, NET), restScript = scriptFromAddress(changeAddress || restKey.address, NET);
  const splitFee = rate * BigInt(vsize(chosen.length, [exactScript, restScript]));
  const rest = total - needed - splitFee;
  if (single && chosen.length === 1 && single.amount - needed < CLOSE_ENOUGH) return { plan: fallback, split: null, aside: sumIn(fallback), fallback: null };
  if (rest < DUST_LIMIT) return { plan: fallback, split: null, aside: sumIn(fallback), fallback: null };
  const splitTx = {
    version: 2, locktime: 0,
    inputs: chosen.map((c) => ({ txid: c.txid, vout: c.vout, sequence: 0xfffffffe })),   // final: not replaceable
    outputs: [{ amount: needed, script: exactScript }, { amount: rest, script: restScript }],
  };
  const split = { tx: splitTx, prevouts: chosen.map((c) => ({ amount: c.amount, script: c.script })), keys: chosen.map((c) => c.key), fee: splitFee, change: rest, moved: total };
  const plan = {
    tx: { version: 2, locktime, inputs: [{ txid: txid(splitTx), vout: 0, sequence: 0xfffffffd }], outputs: [{ amount, script: toScript }] },
    prevouts: [{ amount: needed, script: exactScript }], keys: [exactKey], fee: needed - amount, change: 0n,
  };
  return { plan, split, aside: needed, fallback };
}
const sumIn = (plan) => plan.prevouts.reduce((n, c) => n + c.amount, 0n);

/**
 * Sends the split first (if any), then signs the scheduled payment and keeps it, its coins set aside, until
 * its time. If the split can't be sent, the fallback (no split) is scheduled instead. Returns its record,
 * with fellBack (the reason) when that happened.
 */
export async function schedule(walletId, prep, to, rate) {
  await assertUnlocked();
  let { plan } = prep;
  let fellBack = null;
  if (prep.split) {
    try {
      const id = await send(prep.split);
      // a move within the wallet (shown as one), marked so it isn't offered for speeding up
      await recordOutgoing(walletId, prep.split, id, prep.plan.keys[0].address, rate);
      await updateOutgoing(walletId, id, { split: true });
    } catch (e) {
      if (e.message === 'locked') throw e;
      fellBack = String(e.message || e);
      plan = prep.fallback;
    }
  }
  signTransaction(plan.tx, plan.prevouts, plan.keys);
  const id = txid(plan.tx);
  const rec = {
    txid: id, hex: bytesToHex(serialize(plan.tx)), to, status: 'waiting', exported: false,
    created: Math.floor(Date.now() / 1000), locktime: plan.tx.locktime,
    amount: String(plan.tx.outputs[0].amount), fee: String(plan.fee), rate: String(rate),
    version: plan.tx.version,
    inputs: plan.tx.inputs.map((inp, k) => ({ txid: inp.txid, vout: inp.vout, amount: String(plan.prevouts[k].amount), script: bytesToHex(plan.prevouts[k].script), address: plan.keys[k].address })),
    outputs: plan.tx.outputs.map((o) => ({ amount: String(o.amount), script: bytesToHex(o.script) })),
  };
  await changeScheduled(walletId, (list) => [rec, ...list]);
  return fellBack ? { ...rec, fellBack, aside: sumIn(plan) } : rec;
}

// Marks a scheduled payment as copied out of the extension (call once the copy has succeeded). From then
// on it can't simply be deleted: whoever has a copy can send it.
export async function exportScheduled(walletId, rec) {
  await updateScheduled(walletId, rec.txid, { exported: true });
}

// Sends a scheduled payment now if its time has come: 'sent', 'early' or 'spent' (scheduled.js release).
export const sendScheduled = (walletId, rec) => release(walletId, rec);

/**
 * Cancels a waiting payment. Never copied out: it's simply deleted and its coins are free again (returns
 * null). Copied out: its coins must be spent elsewhere first, so this returns a payment moving them all to
 * the wallet's next change address, to send with send(); then call cancelled().
 */
export async function prepareCancel(walletId, rec, wallet, state, rate) {
  if (!rec.exported) {
    await updateScheduled(walletId, rec.txid, { status: 'cancelled', at: Math.floor(Date.now() / 1000) });
    return null;
  }
  const keys = rec.inputs.map((i) => wallet.keys.get(i.address));
  if (keys.some((k) => !k)) throw new Error('keys');
  const prevouts = rec.inputs.map((i) => ({ amount: BigInt(i.amount), script: hexToBytes(i.script) }));
  const total = prevouts.reduce((n, p) => n + p.amount, 0n);
  const to = scriptFromAddress(state.change.address, NET);
  const fee = BigInt(rate) * BigInt(vsize(prevouts.length, [to]));
  if (total - fee < DUST_LIMIT) throw new Error('funds');
  const tx = { version: 2, locktime: 0, inputs: rec.inputs.map((i) => ({ txid: i.txid, vout: i.vout, sequence: 0xfffffffd })), outputs: [{ amount: total - fee, script: to }] };
  return { tx, prevouts, keys, fee, change: 0n };
}

export async function cancelled(walletId, rec, byTxid = null) {
  await updateScheduled(walletId, rec.txid, { status: 'cancelled', at: Math.floor(Date.now() / 1000), cancelledBy: byTxid });
}

export { isTimeLock };

// ---------------------------------------------------------------- locked coins (lock.js)

// A date lock is at midnight UTC of the chosen day ('2027-06-01'), so the day alone finds it again.
export function dayLockTime(day) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(day));
  if (!m) throw new Error('Choose a date.');
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) / 1000;
}

/**
 * A payment moving `amount` (miettes, or 'max') into a new lock until `locktime`, ready to review:
 * { plan, lock } where lock = { index, locktime, address, script }. Confirmed coins only.
 */
export async function prepareLock(walletId, wallet, state, amount, rate, locktime) {
  const used = await locks(walletId);
  const index = used.reduce((n, l) => Math.max(n, l.index + 1), 0);
  const key = lockKey(wallet.master, index, NET);
  const script = lockScript(key.publicKey, locktime);
  const address = lockAddress(script, NET);
  const confirmed = { ...state, coins: state.coins.filter((c) => !c.unconfirmed) };
  const plan = preparePayment(confirmed, address, amount, rate);
  return { plan, lock: { index, locktime, address, script: bytesToHex(script) } };
}

// Keeps a lock (public data) once the payment into it has been sent.
export async function recordLock(walletId, lock, id) {
  await changeLocks(walletId, (list) => [{ ...lock, created: Math.floor(Date.now() / 1000), txid: id, status: 'locked' }, ...list.filter((l) => l.address !== lock.address)]);
}

// Each kept lock with its coins: [{ ...lock, coins: [{ txid, vout, amount }], total }]. A lock still waiting
// for its first confirmation shows the amount sent into it (from its payment record).
export async function lockBalances(walletId) {
  const list = (await locks(walletId)).filter((l) => l.status === 'locked');
  if (!list.length) return [];
  const r = await api(`utxos?addresses=${list.map((l) => l.address).join(',')}`);
  const sent = await outgoing(walletId);
  const gone = await recentlySpent();   // moved a moment ago, perhaps not indexed yet
  return list.map((l) => {
    const coins = (r.utxos[l.address] || []).filter((u) => !u.spent_in_mempool_by && !gone.has(`${u.txid}:${u.vout}`)).map((u) => ({ txid: u.txid, vout: u.vout, amount: BigInt(u.amount) }));
    const total = coins.reduce((n, c) => n + c.amount, 0n);
    const pending = !coins.length && sent.some((x) => x.txid === l.txid && x.status === 'pending');
    return { ...l, coins, total: pending ? BigInt(sent.find((x) => x.txid === l.txid).amount) : total, confirming: pending };
  });
}

// Whether a lock is open now (its lock time has passed for the next block). A date lock counts against the
// network's clock, the median time of its last 11 blocks, which with TrueNorth's ~2-minute blocks runs
// typically 8-12 minutes behind (measured on mainnet: 4-19): shown as open 15 minutes after, and if the
// network still says it's early, unlock() says to try again shortly.
const DATE_LOCK_SLACK = 15 * 60;
export function lockIsOpen(lock, tip, nowSeconds = Date.now() / 1000) {
  return isTimeLock(lock.locktime) ? nowSeconds >= lock.locktime + DATE_LOCK_SLACK : tip >= lock.locktime;
}

// Moves a lock's coins (lockBalances' coins) to the wallet's receive address. Returns the transaction id.
/**
 * Moves a lock's coins back to the wallet once it's open: ONE coin per transaction (the largest first),
 * so a lock that holds several needs one call per coin; `left` says how many remain. A lock's signatures
 * (segwit v0, BIP-143) commit only to the amount of the coin each one signs, so a transaction spending
 * several coins, with amounts from the explorer, could be made to pay more fee than shown, by a server
 * that lied about the amounts over two attempts. With one coin, a wrong amount just makes it invalid.
 */
export async function unlock(walletId, wallet, state, lock, rate) {
  await assertUnlocked();
  const key = lockKey(wallet.master, lock.index, NET);
  const coin = [...lock.coins].sort((a, b) => (b.amount > a.amount ? 1 : b.amount < a.amount ? -1 : 0))[0];
  if (!coin) throw new Error('funds');
  const { tx, fee } = spendLock({ coins: [coin], script: hexToBytes(lock.script), locktime: lock.locktime, key, toScript: scriptFromAddress(state.receive, NET), feeRate: rate });
  let r;
  try {
    r = await api('broadcast', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ hex: bytesToHex(serialize(tx)) }) });
  } catch (e) {
    if (/non-final|Locktime requirement/.test(reasonOf(e))) throw new Error('The lock hasn\'t passed yet for the network. Try again in a little while.');
    throw e;
  }
  if (r.txid !== txid(tx)) throw new Error('The node returned a different transaction id.');
  const left = lock.coins.length - 1;
  if (!left) await changeLocks(walletId, (list) => { const l = list.find((x) => x.address === lock.address); if (l) { l.status = 'unlocked'; l.unlockedBy = r.txid; } });
  await rememberSpent(tx.inputs);
  return { txid: r.txid, fee, amount: coin.amount - fee, left };
}

// Looks for a lock of this wallet with lock time `locktime` among the first 20 lock keys (after restoring
// the words elsewhere, say). Keeps and returns it if found, else null.
export async function findLock(walletId, wallet, locktime) {
  const candidates = Array.from({ length: 20 }, (_, index) => {
    const script = lockScript(lockKey(wallet.master, index, NET).publicKey, locktime);
    return { index, locktime, address: lockAddress(script, NET), script: bytesToHex(script) };
  });
  const r = await api(`activity?addresses=${candidates.map((c) => c.address).join(',')}`);
  const hit = candidates.find((c) => r.activity[c.address]?.tx_count > 0);
  if (!hit) return null;
  await changeLocks(walletId, (list) => (list.some((l) => l.address === hit.address) ? list : [{ ...hit, created: Math.floor(Date.now() / 1000), txid: null, status: 'locked' }, ...list]));
  return hit;
}

// What to keep with a backup to recover a lock without this extension: TrueNorth Core can watch the lock
// from this descriptor, and spend it once the private key is added (see the lock details file).
export function lockDetails(wallet, lock) {
  const key = lockKey(wallet.master, lock.index, NET);
  const until = isTimeLock(lock.locktime) ? `${new Date(lock.locktime * 1000).toISOString().slice(0, 10)} (midnight UTC; lock time ${lock.locktime})` : `block ${lock.locktime}`;
  const desc = lockDescriptor(key.publicKey, lock.locktime);
  return [
    'TrueNorth Wallet: locked coins',
    '',
    `Address:     ${lock.address}`,
    `Locked until ${until}`,
    `Lock number: ${lock.index}  (key m/88'/${NET.coin}'/0'/2/${lock.index} of your recovery words)`,
    '',
    'To find this lock again: restore your recovery words in TrueNorth Wallet, then Locked coins >',
    'Find a lock, and enter the date (or block) above.',
    '',
    'To watch it in TrueNorth Core (add the checksum with getdescriptorinfo):',
    `  ${desc}`,
    'To spend it from Core after the lock, replace the public key with your master private key and the',
    `path: pk(<xprv>/88h/${NET.coin}h/0h/2/${lock.index}).`,
    '',
    'This file holds no private key: on its own it can\'t spend anything.',
  ].join('\n');
}

// The chain's current height, as the explorer reports it.
export async function chainTip(anyAddress) {
  return (await api(`activity?addresses=${anyAddress}`)).tip;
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
