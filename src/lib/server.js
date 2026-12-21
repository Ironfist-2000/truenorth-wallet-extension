// The server the extension asks for balances and sends payments through: tnexplore.com unless the user
// chose another in Settings (any server running the TrueNorth explorer, whose source is public).
import { EXPLORER } from '../config.js';

export const DEFAULT_SERVER = EXPLORER;

// The node's own reject codes (TrueNorth Core, as Bitcoin Core's), the only server text ever shown.
const NODE_CODES = /^(min-relay-fee-not-met|mempool-min-fee-not-met|insufficient fee|non-final|non-BIP68-final|missing-inputs|txn-already-known|txn-already-in-mempool|txn-mempool-conflict|txn-same-nonwitness-data-in-mempool|bad-txns-[a-z-]{1,32}|dust|tx-size|scriptpubkey|bad-witness-nonstandard|too-long-mempool-chain|replacement-adds-unconfirmed|max-fee-exceeded|mandatory-script-verify-flag-failed|non-mandatory-script-verify-flag|Locktime requirement not satisfied)(?=$|[\s,:;(])/;
// The error for a refusal from the server. The server's text isn't shown as is -- it would read as the
// wallet itself speaking, whatever it says -- only the node's reject code (a word like min-relay-fee-not-met)
// or the HTTP status. The full reason stays on err.reason, for matching known cases.
export function serverError(status, body) {
  const reason = String(body?.reason || body?.error || '');
  const code = NODE_CODES.exec(reason)?.[1];
  const err = new Error(code ? `The server refused this (${code}).` : `The server refused this (HTTP ${status}).`);
  err.status = status;
  err.reason = reason;
  return err;
}

// The text to match a refusal against: the server's own reason when there is one.
export const reasonOf = (e) => String(e?.reason ?? e?.message ?? e);

export async function serverUrl() {
  const { settings } = await chrome.storage.local.get('settings');
  return settings?.server || DEFAULT_SERVER;
}

// An explorer address the user typed, as an origin ('https://host[:port]'); throws with a plain message.
// Plain http only for this computer, where nothing crosses the network.
export function serverOrigin(text) {
  let u;
  try { u = new URL(String(text).trim()); } catch { throw new Error('Enter the server\'s address, like https://explorer.example.'); }
  const local = ['localhost', '127.0.0.1'].includes(u.hostname);
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local)) throw new Error('The server must use https:// (plain http only on this computer).');
  return u.origin;
}
