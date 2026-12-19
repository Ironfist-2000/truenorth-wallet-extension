// Records of this wallet's payments, kept per wallet in chrome.storage.local: public details only (amounts,
// scripts, the coins spent and their addresses), never keys. Shared by the popup (wallet.js) and the
// background worker (scheduled.js), which has no keys.
const OUTGOING = 'outgoing';
const SCHEDULED = 'scheduled';
const LOCKS = 'locks';
const ESCROWS = 'escrows';
const KEEP = 50;

/**
 * Changes one stored key safely: reads it, lets `fn` change it, writes it back, all while holding a lock
 * that the popup, a full-tab page and the background worker share (Web Locks, per extension origin). Without
 * it, two of them changing the same key at once would each write back what they read, and one change would
 * be lost. `fn` gets the current value and returns the new one (undefined: leave it as it is). Keep `fn`
 * quick and don't call mutate() for the same key inside it (the lock isn't reentrant).
 */
export function mutate(key, fn) {
  return navigator.locks.request(`tnw:${key}`, async () => {
    const { [key]: cur } = await chrome.storage.local.get(key);
    const next = await fn(cur);
    if (next !== undefined) await chrome.storage.local.set({ [key]: next });
    return next === undefined ? cur : next;
  });
}

async function listOf(name, walletId) {
  const { [name]: all = {} } = await chrome.storage.local.get(name);
  return all[walletId] || [];
}

// Changes one wallet's list: fn(list) changes it in place or returns a new one. Returns the list kept.
export async function changeListOf(name, walletId, fn) {
  let kept;
  await mutate(name, async (all = {}) => {
    const list = all[walletId] || [];
    const r = await fn(list);
    kept = (Array.isArray(r) ? r : list).slice(0, KEEP);
    all[walletId] = kept;
    return all;
  });
  return kept;
}

const saveListOf = (name, walletId, list) => changeListOf(name, walletId, () => list);

export const outgoing = (walletId) => listOf(OUTGOING, walletId);
export const saveOutgoing = (walletId, list) => saveListOf(OUTGOING, walletId, list);
export const scheduled = (walletId) => listOf(SCHEDULED, walletId);
export const saveScheduled = (walletId, list) => saveListOf(SCHEDULED, walletId, list);
// Locks: { index, locktime, address, script, created, txid, status: 'locked' | 'unlocked', unlockedBy }
export const locks = (walletId) => listOf(LOCKS, walletId);
export const saveLocks = (walletId, list) => saveListOf(LOCKS, walletId, list);
// Escrows: [{ address, label, keys (hex, sorted), script (hex), created }]: public details, no key
export const escrows = (walletId) => listOf(ESCROWS, walletId);
export const saveEscrows = (walletId, list) => saveListOf(ESCROWS, walletId, list);
// The escrow relay's work in progress (relay.js), public details only:
// invites this wallet sent: { id, label, name, created, joined: [{ key, name, address }], escrow (address, once made) }
export const escrowInvites = (walletId) => listOf('escrowInvites', walletId);
export const saveEscrowInvites = (walletId, list) => saveListOf('escrowInvites', walletId, list);
// invites this wallet joined, waiting for the escrow: { id, label, inviter (key), inviterName, name, at }
export const escrowJoins = (walletId) => listOf('escrowJoins', walletId);
export const saveEscrowJoins = (walletId, list) => saveListOf('escrowJoins', walletId, list);
// payout requests sent to this wallet to approve: { id, escrow (address), from (key), request (text), at }
export const escrowRequests = (walletId) => listOf('escrowRequests', walletId);
export const saveEscrowRequests = (walletId, list) => saveListOf('escrowRequests', walletId, list);

export const changeOutgoing = (walletId, fn) => changeListOf(OUTGOING, walletId, fn);
export const changeScheduled = (walletId, fn) => changeListOf(SCHEDULED, walletId, fn);
export const changeLocks = (walletId, fn) => changeListOf(LOCKS, walletId, fn);
export const changeEscrows = (walletId, fn) => changeListOf(ESCROWS, walletId, fn);
export const changeEscrowInvites = (walletId, fn) => changeListOf('escrowInvites', walletId, fn);
export const changeEscrowJoins = (walletId, fn) => changeListOf('escrowJoins', walletId, fn);
export const changeEscrowRequests = (walletId, fn) => changeListOf('escrowRequests', walletId, fn);

// Adds (or replaces) a payment record, newest first.
export async function addOutgoing(walletId, rec) {
  await changeOutgoing(walletId, (list) => [rec, ...list.filter((r) => r.txid !== rec.txid)]);
}

export async function updateScheduled(walletId, id, patch) {
  let r;
  await changeScheduled(walletId, (list) => { r = list.find((x) => x.txid === id); if (r) Object.assign(r, patch); });
  return r;
}

// A removed wallet's records go with it: a scheduled payment of a wallet that's gone isn't sent. (Its locks
// can be found again from its words and their lock times: wallet.js findLock.)
export async function forgetWallet(walletId) {
  for (const name of [OUTGOING, SCHEDULED, LOCKS, ESCROWS, 'escrowInvites', 'escrowJoins', 'escrowRequests', 'permanent']) {
    await mutate(name, (all) => { if (all && walletId in all) { delete all[walletId]; return all; } return undefined; });
  }
}
