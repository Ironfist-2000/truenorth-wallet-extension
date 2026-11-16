// The unlocked wallet between popup openings. The popup closes whenever the user clicks away, so
// its secret (words or Core key) is kept in chrome.storage.session (memory only, cleared when the browser closes)
// until the auto-lock alarm, which every use of the wallet pushes back.
import { AUTO_LOCK_MINUTES } from './config.js';

export const LOCK_ALARM = 'auto-lock';
const KEY = 'unlocked';

export async function startSession({ kind, secret }) {
  await chrome.storage.session.set({ [KEY]: { kind, secret } });
  await touchSession();
}

// The unlocked { kind, secret }, or null if the wallet is locked.
export async function sessionSecret() {
  const { [KEY]: s } = await chrome.storage.session.get(KEY);
  return s?.secret ? { kind: s.kind, secret: s.secret } : null;
}

// Pushes the auto-lock back to AUTO_LOCK_MINUTES from now.
export async function touchSession() {
  await chrome.alarms.create(LOCK_ALARM, { delayInMinutes: AUTO_LOCK_MINUTES });
}

export async function lockNow() {
  await chrome.storage.session.remove(KEY);
  await chrome.alarms.clear(LOCK_ALARM);
}
