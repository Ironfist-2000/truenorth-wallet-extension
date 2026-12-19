// Records of this wallet's payments, kept per wallet in chrome.storage.local: public details only (amounts,
// scripts, the coins spent and their addresses), never keys. Shared by the popup (wallet.js) and the
// background worker (scheduled.js), which has no keys.
const OUTGOING = 'outgoing';
const SCHEDULED = 'scheduled';
const LOCKS = 'locks';
const ESCROWS = 'escrows';
const KEEP = 50;

async function listOf(name, walletId) {
  const { [name]: all = {} } = await chrome.storage.local.get(name);
  return all[walletId] || [];
}

async function saveListOf(name, walletId, list) {
  const { [name]: all = {} } = await chrome.storage.local.get(name);
  all[walletId] = list.slice(0, KEEP);
  await chrome.storage.local.set({ [name]: all });
}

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

// Adds (or replaces) a payment record, newest first.
export async function addOutgoing(walletId, rec) {
  await saveOutgoing(walletId, [rec, ...(await outgoing(walletId)).filter((r) => r.txid !== rec.txid)]);
}

export async function updateScheduled(walletId, id, patch) {
  const list = await scheduled(walletId);
  const r = list.find((x) => x.txid === id);
  if (r) { Object.assign(r, patch); await saveScheduled(walletId, list); }
  return r;
}

// A removed wallet's records go with it: a scheduled payment of a wallet that's gone isn't sent. (Its locks
// can be found again from its words and their lock times: wallet.js findLock.)
export async function forgetWallet(walletId) {
  for (const name of [OUTGOING, SCHEDULED, LOCKS, ESCROWS, 'permanent']) {
    const { [name]: all = {} } = await chrome.storage.local.get(name);
    if (walletId in all) { delete all[walletId]; await chrome.storage.local.set({ [name]: all }); }
  }
}
