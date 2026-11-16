// Background service worker: locks the wallet when the auto-lock alarm fires, and opens the approval
// window for payment requests from web pages (bridge.js). A request is kept in chrome.storage.session
// until the approval window answers it; if the window is closed without an answer, the page is told
// the user declined.
import { LOCK_ALARM, lockNow } from './session.js';

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === LOCK_ALARM) lockNow();
});

// Make sure storage.session stays private to the extension's own pages, whatever Chrome's default.
const privateSession = () => chrome.storage.session.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
chrome.runtime.onInstalled.addListener(privateSession);
chrome.runtime.onStartup.addListener(privateSession);

// ---------------------------------------------------------------- payment requests from pages

const reply = (req, answer) => chrome.tabs.sendMessage(req.tabId, { type: 'payment-answer', id: req.id, ...answer }, { frameId: req.frameId }).catch(() => {});
const REJECTED = { code: 4001, message: 'The user declined the payment.' };

chrome.runtime.onMessage.addListener((msg, sender) => {
  if (msg?.type !== 'payment-request' || !sender.tab || sender.id !== chrome.runtime.id) return;
  openRequest(msg, sender);
});

async function openRequest(msg, sender) {
  const req = {
    id: String(msg.id), uri: String(msg.uri),
    // the requesting site as Chrome reports it: the page can't change this
    origin: sender.origin || new URL(sender.url).origin,
    tabId: sender.tab.id, frameId: sender.frameId ?? 0,
  };
  const all = await chrome.storage.session.get(null);
  if (Object.entries(all).some(([k, v]) => k.startsWith('req:') && v.tabId === req.tabId)) {
    reply(req, { error: { code: 4100, message: 'Another payment request from this tab is still open.' } });
    return;
  }
  const key = crypto.randomUUID();
  await chrome.storage.session.set({ [`req:${key}`]: req });
  const win = await chrome.windows.create({ url: `approve.html#${key}`, type: 'popup', width: 380, height: 640, focused: true });
  await chrome.storage.session.set({ [`req:${key}`]: { ...req, windowId: win.id } });
}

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
