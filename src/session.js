// The unlocked wallet between popup openings. The popup closes whenever the user clicks away, so
// the words are kept in chrome.storage.session (memory only, cleared when the browser closes)
// until the auto-lock alarm, which every use of the wallet pushes back.
import { AUTO_LOCK_MINUTES } from './config.js';

export const LOCK_ALARM = 'auto-lock';
const KEY = 'unlocked';

export async function startSession(words) {
  await chrome.storage.session.set({ [KEY]: { words } });
  await touchSession();
}

// The unlocked words, or null if the wallet is locked.
export async function sessionWords() {
  const { [KEY]: s } = await chrome.storage.session.get(KEY);
  return s?.words ?? null;
}

// Pushes the auto-lock back to AUTO_LOCK_MINUTES from now.
export async function touchSession() {
  await chrome.alarms.create(LOCK_ALARM, { delayInMinutes: AUTO_LOCK_MINUTES });
}

export async function lockNow() {
  await chrome.storage.session.remove(KEY);
  await chrome.alarms.clear(LOCK_ALARM);
}
