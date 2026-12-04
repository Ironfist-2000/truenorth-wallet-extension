// Scheduled payments: payments signed now that the network accepts only from a chosen block or time.
//
// The transaction's lock time says when: below 500,000,000 it's a block height (accepted once the chain
// has reached that block, mined in the next one), otherwise a Unix time (accepted once the median time
// of the last 11 blocks has passed it: with TrueNorth's ~2-minute blocks, typically 8-12 minutes behind the
// clock, measured on mainnet 4-19). Nodes refuse it
// before then ("non-final"). It applies because every input's sequence is below 0xffffffff.
//
// Until it's sent, nothing is on the chain: the coins are still the wallet's, set aside so other payments
// don't use them, and the payment can be cancelled. Once the signed payment has been copied out of the
// extension, cancelling means spending those coins elsewhere first, since anyone holding it can send it.
//
// The signed payment is public data (it's sent to the network as is), so it's kept unencrypted with the
// other payment records. Sending it needs no key, so the background worker does it, even while locked.
import { serverUrl } from './server.js';
import { scheduled, updateScheduled, addOutgoing } from './records.js';

export const LOCKTIME_THRESHOLD = 500_000_000;
export const isTimeLock = (locktime) => locktime >= LOCKTIME_THRESHOLD;
export const BLOCK_SECONDS = 120;   // TrueNorth's block target: about 2 minutes

// Is a waiting payment's time here? (tip: the chain's current height.)
export function isDue(rec, tip, nowSeconds = Date.now() / 1000) {
  return isTimeLock(rec.locktime) ? nowSeconds >= rec.locktime : tip >= rec.locktime;
}

async function api(path, options) {
  const res = await fetch(`${await serverUrl()}/api/v1/wallet/${path}`, { cache: 'no-store', ...options, signal: AbortSignal.timeout(20000) });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(body.reason || body.error || `HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return body;
}

// The chain's height, as the explorer reports it.
export async function tipHeight(anyAddress) {
  return (await api(`activity?addresses=${anyAddress}`)).tip;
}

// Sends one scheduled payment. Returns 'sent', 'early' (the network says not yet), or 'spent' (its coins
// were spent by another payment: it can never be sent). Other errors (network trouble) throw: try later.
export async function release(walletId, rec) {
  try {
    const r = await api('broadcast', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ hex: rec.hex }) });
    if (r.txid !== rec.txid) throw new Error('The node returned a different transaction id.');
  } catch (e) {
    const m = String(e.message);
    if (/non-final/.test(m)) return 'early';
    if (/txn-already-known|txn-already-in-mempool|already in block chain/.test(m)) { /* sent already: record it below */ }
    // its coins are spent (in a block, or by a payment waiting in the mempool): it can't be sent any more
    else if (/missing-inputs|bad-txns-inputs-missingorspent|txn-mempool-conflict/.test(m)) {
      await updateScheduled(walletId, rec.txid, { status: 'spent', at: Math.floor(Date.now() / 1000) });
      return 'spent';
    } else throw e;
  }
  const now = Math.floor(Date.now() / 1000);
  await updateScheduled(walletId, rec.txid, { status: 'sent', at: now });
  // from here it's an ordinary pending payment (shown as pending, can be sped up, its change spendable)
  const { hex, created, status, exported, at, ...payment } = rec;
  await addOutgoing(walletId, { ...payment, time: now, status: 'pending', scheduledFor: rec.locktime });
  return 'sent';
}

// Sends every wallet's payments whose time has come. Returns [{ walletId, rec, result }] for those it tried.
export async function releaseDue() {
  const { wallets } = await chrome.storage.local.get('wallets');
  const done = [];
  for (const w of wallets?.list || []) {
    const waiting = (await scheduled(w.id)).filter((r) => r.status === 'waiting');
    if (!waiting.length) continue;
    let tip;
    try { tip = await tipHeight(waiting[0].inputs[0].address); } catch { continue; }   // explorer unreachable: next time
    for (const rec of waiting.filter((r) => isDue(r, tip))) {
      try { done.push({ walletId: w.id, rec, result: await release(w.id, rec) }); } catch { /* try next time */ }
    }
  }
  return done;
}
