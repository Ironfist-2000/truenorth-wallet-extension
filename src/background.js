// Background service worker:
//   - locks the wallets when the auto-lock alarm fires (drops the unlocked secrets from
//     chrome.storage.session, which is memory only and readable only by the extension's own pages);
//   - opens the approval window for payment requests from web pages (bridge.js) and answers the page
//     if the window is closed without a decision;
//   - every 2 minutes, checks each wallet's public addresses for incoming payments (no keys needed,
//     works while locked) and shows a notification and a badge, unless turned off in Settings;
//   - every 2 minutes, sends scheduled payments whose time has come (already signed: no keys needed,
//     works while locked), with a notification.
import { LOCK_ALARM, lockNow } from './session.js';
import { serverUrl } from './lib/server.js';
import { formatNorth } from './lib/northtx.js';
import { SITE_ORIGINS } from './lib/sitepay.js';
import { releaseDue } from './lib/scheduled.js';

const WATCH_ALARM = 'watch';

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === LOCK_ALARM) lockNow();
  if (alarm.name === WATCH_ALARM) { dropStaleDraft(); checkIncoming(); sendDue(); }
});

// Make sure storage stays private to the extension's own pages: session (the unlocked secrets), whatever
// Chrome's default, and local too (the encrypted wallets), which content scripts could otherwise read -- the
// content script on websites never needs it. And that the payment watch is scheduled.
function restrictStorage() {
  chrome.storage.session.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
  chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' }).catch(() => {});
}
restrictStorage();   // each time the worker starts, as well as at install and browser start

function setUp() {
  restrictStorage();
  chrome.alarms.create(WATCH_ALARM, { periodInMinutes: 2 });
  syncSiteScripts();
}

// ---------------------------------------------------------------- website payments (opt-in)

// provider.js adds window.truenorth to pages (in the page's own world); bridge.js relays its requests and
// catches clicks on truenorth: links. Registered only while the setting is on and Chrome has granted the
// site origins; otherwise no script of ours runs on any website.
const SITE_SCRIPTS = [
  { id: 'provider', js: ['provider.js'], world: 'MAIN' },
  { id: 'bridge', js: ['bridge.js'] },
].map((s) => ({ matches: SITE_ORIGINS, runAt: 'document_start', allFrames: true, persistAcrossSessions: true, ...s }));

async function syncSiteScripts() {
  const { settings } = await chrome.storage.local.get('settings');
  const granted = await chrome.permissions.contains({ origins: SITE_ORIGINS });
  const want = Boolean(settings?.sitePayments) && granted;
  const have = (await chrome.scripting.getRegisteredContentScripts()).map((s) => s.id);
  if (have.length && (!want || have.length !== SITE_SCRIPTS.length)) await chrome.scripting.unregisterContentScripts();
  if (want && have.length !== SITE_SCRIPTS.length) await chrome.scripting.registerContentScripts(SITE_SCRIPTS);
  // access taken away in chrome://extensions: the setting follows
  if (settings?.sitePayments && !granted) await chrome.storage.local.set({ settings: { ...settings, sitePayments: false } });
}
chrome.permissions.onAdded.addListener(syncSiteScripts);
chrome.permissions.onRemoved.addListener(syncSiteScripts);
chrome.runtime.onMessage.addListener((msg, sender, respond) => {
  if (msg?.type !== 'site-payments' || sender.id !== chrome.runtime.id || sender.tab && !fromExtensionPage(sender)) return;
  syncSiteScripts().then(() => respond(true), () => respond(false));
  return true;   // answers once the scripts are (un)registered
});
chrome.runtime.onInstalled.addListener(setUp);

// Updating from before 0.2.9, whose "Save to a file" left the saved words or key in Chrome's download
// history: the popup says once how to clear it (popup.js showHistoryNotice), if there are wallets.
const HISTORY_FIXED_IN = [0, 2, 9];
chrome.runtime.onInstalled.addListener(async ({ reason, previousVersion }) => {
  if (reason !== 'update' || !previousVersion) return;
  const v = previousVersion.split('.').map(Number);
  const i = HISTORY_FIXED_IN.findIndex((n, k) => (v[k] || 0) !== n);
  const older = i >= 0 && (v[i] || 0) < HISTORY_FIXED_IN[i];
  const { wallets, notices = {} } = await chrome.storage.local.get(['wallets', 'notices']);
  if (older && wallets?.list?.length && notices.downloadHistory === undefined) await chrome.storage.local.set({ notices: { ...notices, downloadHistory: true } });
});

// Messages only the extension's own pages send (not the content script on websites, which runs with the
// extension's id too): the toolbar popup has no tab; a page opened in a tab has the extension's address.
function fromExtensionPage(sender) {
  return (sender.url || '').startsWith(`chrome-extension://${chrome.runtime.id}/`);
}
chrome.runtime.onStartup.addListener(setUp);

// ---------------------------------------------------------------- incoming payments

// Confirmed balance and transaction count over a wallet's watched addresses (set by the popup).
async function totals(addresses) {
  let balance = 0n, count = 0;
  for (let i = 0; i < addresses.length; i += 100) {
    const res = await fetch(`${await serverUrl()}/api/v1/wallet/activity?addresses=${addresses.slice(i, i + 100).join(',')}`, { cache: 'no-store' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    for (const a of Object.values((await res.json()).activity)) { balance += BigInt(a.balance); count += a.tx_count; }
  }
  return { balance, count };
}

// An add-a-wallet left half done (popup.js keeps its step, perhaps new recovery words, in session
// memory) is dropped after 5 minutes even if the popup is never opened again (checked every 2).
async function dropStaleDraft() {
  const { draft } = await chrome.storage.session.get('draft');
  if (draft && Date.now() - (draft.at || 0) >= 5 * 60 * 1000) await chrome.storage.session.remove('draft');
}

async function checkIncoming() {
  const { wallets, settings, seen = {} } = await chrome.storage.local.get(['wallets', 'settings', 'seen']);
  if (settings?.notify === false || !wallets?.list?.length) return;
  let fresh = 0;
  for (const w of wallets.list) {
    if (!w.watch?.length) continue;
    let now;
    try { now = await totals(w.watch); } catch { continue; }   // explorer unreachable: try next time
    const before = seen[w.id];
    seen[w.id] = { balance: String(now.balance), count: now.count, watched: w.watch.length };
    // compare only like with like: the first look, or a changed address list, just sets the baseline
    if (!before || before.watched !== w.watch.length) continue;
    const gained = now.balance - BigInt(before.balance);
    if (now.count > before.count && gained > 0n) {
      fresh++;
      chrome.notifications.create(`in-${w.id}-${Date.now()}`, {
        type: 'basic', iconUrl: 'icons/128.png', title: `Received ${formatNorth(gained)} NORTH`, message: `In ${w.name}.`, priority: 1,
      });
    }
  }
  await chrome.storage.local.set({ seen });
  if (fresh) {
    const { unseen = 0 } = await chrome.storage.local.get('unseen');
    await chrome.storage.local.set({ unseen: unseen + fresh });
    chrome.action.setBadgeText({ text: String(Math.min(unseen + fresh, 99)) });
    chrome.action.setBadgeBackgroundColor({ color: '#141414' });
  }
}

// ---------------------------------------------------------------- scheduled payments

// One run at a time (the popup can ask while the alarm's run is still going).
let sending = null;
function sendDue() {
  sending ??= (async () => {
    try {
      const { wallets } = await chrome.storage.local.get('wallets');
      const names = new Map((wallets?.list || []).map((w) => [w.id, w.name]));
      for (const { walletId, rec, result } of await releaseDue()) {
        if (result === 'early') continue;
        const amount = formatNorth(BigInt(rec.amount));
        chrome.notifications.create(`sched-${rec.txid}`, result === 'sent'
          ? { type: 'basic', iconUrl: 'icons/128.png', title: `Sent ${amount} NORTH`, message: `Your scheduled payment from ${names.get(walletId) || 'your wallet'} is on its way.`, priority: 1 }
          : { type: 'basic', iconUrl: 'icons/128.png', title: 'A scheduled payment can\'t be sent', message: `The ${amount} NORTH payment from ${names.get(walletId) || 'your wallet'}: its coins were spent by another payment.`, priority: 2 });
      }
    } finally {
      sending = null;
    }
  })();
  return sending;
}

// The popup asks for a check right after it records new watched addresses.
chrome.runtime.onMessage.addListener((msg, sender, respond) => {
  if (sender.id !== chrome.runtime.id || sender.tab && !fromExtensionPage(sender)) return;
  if (msg?.type === 'check-incoming') checkIncoming();
  // the popup, when it opens: send what's due now rather than at the next alarm
  if (msg?.type === 'send-due') { sendDue().then(() => respond(true), () => respond(false)); return true; }
});

// ---------------------------------------------------------------- payment requests from pages

// to the document that asked (not whatever the frame shows now), when Chrome says which one it was
const reply = (req, answer) => chrome.tabs.sendMessage(req.tabId, { type: 'payment-answer', id: req.id, ...answer }, req.documentId ? { documentId: req.documentId } : { frameId: req.frameId }).catch(() => {});
const REJECTED = { code: 4001, message: 'The user declined the payment.' };

chrome.runtime.onMessage.addListener((msg, sender) => {
  if (msg?.type !== 'payment-request' || !sender.tab || sender.id !== chrome.runtime.id) return;
  if (typeof msg.uri !== 'string' || msg.uri.length > 2000) return;
  openRequest(msg, sender);
});

async function openRequest(msg, sender) {
  const req = {
    id: String(msg.id), uri: String(msg.uri),
    // the requesting site as Chrome reports it: the page can't change this
    origin: sender.origin || new URL(sender.url).origin,
    tabId: sender.tab.id, frameId: sender.frameId ?? 0, documentId: sender.documentId || null,
  };
  // a request from a frame inside another page: whose page (Chrome's tab address if it gives it, else
  // the frame's own view of its ancestors, from bridge.js)
  if (req.frameId !== 0) {
    let top = null;
    try { if (sender.tab.url) top = new URL(sender.tab.url).origin; } catch { /* no tab address */ }
    if (!top && typeof msg.top === 'string' && /^https?:\/\/[^/\s]+$/.test(msg.top)) top = msg.top;
    req.topOrigin = top || 'unknown';
  }
  // one open request per tab: claimed here before any await, so two quick requests can't both pass the check
  if (opening.has(req.tabId)) return reply(req, BUSY);
  opening.add(req.tabId);
  try {
    const all = await chrome.storage.session.get(null);
    if (Object.entries(all).some(([k, v]) => k.startsWith('req:') && v.tabId === req.tabId)) return reply(req, BUSY);
    const key = crypto.randomUUID();
    await chrome.storage.session.set({ [`req:${key}`]: req });
    const win = await chrome.windows.create({ url: `approve.html#${key}`, type: 'popup', width: 380, height: 640, focused: true });
    await chrome.storage.session.set({ [`req:${key}`]: { ...req, windowId: win.id } });
  } finally {
    opening.delete(req.tabId);
  }
}
const opening = new Set();
const BUSY = { error: { code: 4100, message: 'Another payment request from this tab is still open.' } };

// The approval window closed: if it didn't answer, the user declined.
chrome.windows.onRemoved.addListener(async (windowId) => {
  const all = await chrome.storage.session.get(null);
  for (const [k, req] of Object.entries(all)) {
    if (k.startsWith('req:') && req.windowId === windowId) {
      await chrome.storage.session.remove(k);
      reply(req, { error: REJECTED });
    }
  }
});
