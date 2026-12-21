// The unlocked wallets between popup openings. The popup closes whenever the user clicks away, so
// their secrets (words or Core keys, by wallet id) are kept in chrome.storage.session (memory only,
// cleared when the browser closes) until the auto-lock alarm, which every use pushes back.
import { AUTO_LOCK_MINUTES } from './config.js';

export const LOCK_ALARM = 'auto-lock';
const KEY = 'unlocked';

// all: { <wallet id>: { kind, secret } }
export async function startSession(all) {
  await chrome.storage.session.set({ [KEY]: { all } });
  await touchSession();
}

// Every unlocked wallet's { kind, secret } by id, or null if locked.
export async function sessionSecrets() {
  const { [KEY]: s } = await chrome.storage.session.get(KEY);
  return s?.all && Object.keys(s.all).length ? s.all : null;
}

// Adds (or replaces) one wallet in the unlocked set.
export async function addToSession(id, secret) {
  const all = (await sessionSecrets()) || {};
  all[id] = secret;
  await startSession(all);
}

export async function removeFromSession(id) {
  const all = (await sessionSecrets()) || {};
  delete all[id];
  await chrome.storage.session.set({ [KEY]: { all } });
}

// Pushes the auto-lock back: the user's setting (Settings -> Security), AUTO_LOCK_MINUTES by default.
export async function touchSession() {
  const { settings } = await chrome.storage.local.get('settings');
  const minutes = Number(settings?.autoLockMinutes) || AUTO_LOCK_MINUTES;
  await chrome.alarms.create(LOCK_ALARM, { delayInMinutes: minutes });
}

export async function lockNow() {
  await chrome.storage.session.remove([KEY, 'draft']);   // and any wallet being added (popup.js)
  await chrome.alarms.clear(LOCK_ALARM);
}

// Throws Error('locked') unless the wallets are unlocked: checked again right before anything is signed,
// so a page left open past the auto-lock can't sign with keys it still holds in memory.
export async function assertUnlocked() {
  if (!(await sessionSecrets())) throw new Error('locked');
}

// Calls fn() when the wallets lock (the auto-lock alarm, or Lock in any of the extension's pages). Open
// pages -- the wallet in a tab, an approval window -- use it to drop the keys they hold in memory.
export function onLock(fn) {
  chrome.storage.session.onChanged.addListener((changes) => {
    if (KEY in changes && changes[KEY].oldValue && !changes[KEY].newValue) fn();
  });
}
