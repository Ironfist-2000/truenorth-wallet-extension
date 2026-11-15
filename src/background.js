// Background service worker. For now it only locks the wallet: when the auto-lock alarm fires,
// the unlocked words are dropped from chrome.storage.session (kept in memory only, never on disk,
// and readable only by the extension's own pages, not by websites' content scripts).
import { LOCK_ALARM, lockNow } from './session.js';

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === LOCK_ALARM) lockNow();
});

// Make sure storage.session stays private to the extension's own pages, whatever Chrome's default.
chrome.runtime.onInstalled.addListener(() => {
  chrome.storage.session.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
});
chrome.runtime.onStartup.addListener(() => {
  chrome.storage.session.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
});
