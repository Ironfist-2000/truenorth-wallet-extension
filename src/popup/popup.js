// The toolbar popup: create, restore or import wallets (any number, each with a name, all under one
// password), unlock them, switch between them, receive, send and see transactions.
import encodeQR from 'qr';
import { newWords, normalizeWords, wordsAreValid } from '../lib/northkeys.js';
import { formatNorth, parseNorth } from '../lib/northtx.js';
import * as W from '../lib/wallet.js';
import { masterKeyFromCore } from '../lib/coreimport.js';
import { mutate } from '../lib/records.js';
import { startSession, sessionSecrets, addToSession, removeFromSession, touchSession, lockNow, onLock } from '../session.js';
import { NAME, REGTEST, NET, AUTO_LOCK_MINUTES } from '../config.js';
import { DEFAULT_SERVER, serverUrl, serverOrigin } from '../lib/server.js';
import { SITE_ORIGINS } from '../lib/sitepay.js';

let explorer = DEFAULT_SERVER;   // for transaction links; the server chosen in Settings
const loadServer = async () => {
  explorer = await serverUrl();
  q('[data-server-now]').textContent = q('[data-server-foot]').textContent = new URL(explorer).host;
  q('[data-server-foot]').href = explorer;
};

const q = (sel) => document.querySelector(sel);
const fmt = (m) => formatNorth(m);
const NOT_ENOUGH = 'Not enough NORTH for this amount plus the network fee.';
const sendError = (msg) => (/enough|funds/i.test(msg) ? NOT_ENOUGH : msg);
let permanent = null;   // the wallet's permanent address (W.permanentAddress), or null

let wallet = null;        // { id, kind, secret, master, keys } while open
let payingFrom = null;     // the escrow being paid out of
let review = null;         // a request read for signing
let state = null;         // the last refresh
let plan = null;          // the payment under review
let sendAll = false;      // the amount came from Max
let planRate = null;      // its fee rate, and where it goes
let planTo = null;
let planLock = 0;         // a scheduled payment's lock time (0: send now)
let planPrep = null;      // a scheduled payment's preparation (W.prepareScheduled): its plan, split and fallback
let pendingWords = null;  // new words being written down and checked (create)
let pending = null;       // { kind, secret } waiting for a password (create / restore / Core import)
// How a new wallet is being added: 'first' (no wallets yet: choose a password), 'add' (unlocked:
// confirm the password the others use), or 'reset' (locked, password forgotten: replaces them all).
let mode = 'first';
let checkAt = [];         // which words the check asks for
let session = 0;          // bumped on open/lock, so slow work never paints a closed wallet

// ---------------------------------------------------------------- views

function show(name) {
  for (const el of document.querySelectorAll('[data-view]')) el.hidden = el.dataset.view !== name;
  for (const el of document.querySelectorAll('[data-when-open]')) el.hidden = !wallet;
  for (const el of document.querySelectorAll('[data-when-closed]')) el.hidden = !!wallet;
  if (name === 'settings') resetSettings();
  if (name === 'wallets') renderWallets();
  const first = q(`[data-view="${name}"] input, [data-view="${name}"] textarea`);
  if (first) first.focus();
}

function error(sel, text) {
  const el = q(sel);
  el.textContent = text || '';
  el.hidden = !text;
}

// Cancel: back to the wallet list while adding one, to the unlock screen when wallets are saved but
// locked ("welcome" would offer to create one), else to the welcome screen.
async function back() {
  await clearDraft();
  show(wallet ? 'wallets' : (await W.hasVault()) ? 'locked' : 'welcome');
}

// ---------------------------------------------------------------- an add in progress
//
// Chrome closes the popup whenever it loses focus. So the step of an add in progress -- the new
// words, which ones the check asks for, a restore or import waiting for its password -- is kept in
// chrome.storage.session (memory only, the extension's own pages only, gone when the browser
// closes; cleared on finishing, cancelling or locking) and picked up when the popup opens again.
// Passwords are never kept.
const DRAFT = 'draft';
const DRAFT_MAX_AGE_MS = 5 * 60 * 1000;   // background.js also clears older ones

async function saveDraft(view) {
  await chrome.storage.session.set({ [DRAFT]: {
    view, mode, pendingWords, pending, checkAt, at: Date.now(),
    restoreText: q('[data-restore-words]').value, walletName: q('[data-wallet-name]').value,
  } });
}

async function clearDraft() {
  await chrome.storage.session.remove(DRAFT);
}

// Back to the step a draft was saved at; false if there's none for this state.
async function resumeDraft() {
  const { [DRAFT]: d } = await chrome.storage.session.get(DRAFT);
  const fresh = d && Date.now() - (d.at || 0) < DRAFT_MAX_AGE_MS;   // an abandoned add expires
  const fits = fresh && (wallet ? d.mode === 'add' : (await W.hasVault()) ? d.mode === 'reset' : d.mode === 'first');
  if (!fits) { await clearDraft(); return false; }
  ({ mode, pendingWords, pending } = d);
  checkAt = d.checkAt || [];
  if (d.view === 'create' && pendingWords) { renderWords(); show('create'); }
  else if (d.view === 'check' && pendingWords && checkAt.length) { renderCheck(); show('check'); }
  else if (d.view === 'restore') { await setMode(); q('[data-restore-words]').value = d.restoreText || ''; show('restore'); }
  else if (d.view === 'password' && pending) { await choosePassword(); q('[data-wallet-name]').value = d.walletName || ''; }
  else { await clearDraft(); return false; }
  return true;
}

for (const b of document.querySelectorAll('[data-to]')) {
  b.addEventListener('click', () => (b.dataset.to === 'welcome' ? back() : show(b.dataset.to)));
}

// ---------------------------------------------------------------- create, check, restore

function renderWords() {
  q('[data-create-words]').replaceChildren(...pendingWords.split(' ').map((w) => Object.assign(document.createElement('li'), { textContent: w })));
}
for (const b of document.querySelectorAll('[data-to="create"]')) {   // "Create" and "Show the words again"
  b.addEventListener('click', async () => {
    await setMode();
    if (!pendingWords) pendingWords = newWords();
    renderWords();
    await saveDraft('create');
  });
}
for (const b of document.querySelectorAll('[data-to="welcome"]')) b.addEventListener('click', () => { pendingWords = null; });
// Which way a wallet is being added (see `mode`), and the warning when it replaces saved ones.
async function setMode() {
  const saved = (await W.listWallets()).list.length;
  mode = wallet ? 'add' : saved ? 'reset' : 'first';
  const text = mode === 'reset'
    ? `Without the password, the ${saved === 1 ? 'wallet' : `${saved} wallets`} saved here can't be opened. Continuing removes ${saved === 1 ? 'it' : 'them all'} from this browser; restore each from its own backup afterwards.`
    : '';
  for (const sel of ['[data-restore-replaces]', '[data-core-replaces]']) { q(sel).textContent = text; q(sel).hidden = !text; }
}
for (const b of document.querySelectorAll('[data-to="restore"]')) {
  b.addEventListener('click', async () => { await setMode(); await saveDraft('restore'); });
}
q('[data-restore-words]').addEventListener('input', () => saveDraft('restore'));
q('[data-wallet-name]').addEventListener('input', () => saveDraft('password'));
for (const b of document.querySelectorAll('[data-to="core"]')) {
  b.addEventListener('click', async () => {
    q('[data-core-text]').value = '';
    error('[data-core-error]');
    await setMode();
  });
}

// Saves text as a file (Downloads, or wherever the browser asks), from a blob: URL, revoked at once.
// Never a data: URL: Chrome keeps every download's URL in its history (chrome://downloads, the profile's
// History file), and a data: URL is the file itself -- recovery words or a private key, kept in plain text
// after the file is deleted. A blob: URL is an opaque id. Chrome takes the data when the link is clicked,
// so revoking it straight away, or the popup closing, doesn't stop the download.
function saveFile(filename, lines) {
  const url = URL.createObjectURL(new Blob([[...lines, ''].join('\r\n')], { type: 'text/plain' }));
  try {
    Object.assign(document.createElement('a'), { href: url, download: filename }).click();
  } finally {
    URL.revokeObjectURL(url);
  }
}

// The recovery-words file: numbered lines, which "Restore a wallet" also reads back.
function saveWordsFile(words, walletName = null) {
  saveFile('truenorth-wallet-recovery-words.txt', [
    `${NAME}: recovery words${walletName ? ` for "${walletName}"` : ''}`,
    `Saved ${new Date().toISOString().slice(0, 10)}`,
    '',
    ...words.split(' ').map((w, i) => `${String(i + 1).padStart(2, ' ')}. ${w}`),
    '',
    `These ${words.split(' ').length} words are the wallet. Anyone who has them can take its NORTH.`,
    'Keep this file offline (for example on a USB stick), not in email or cloud storage,',
    'and keep a copy on paper too. Nobody can recover the words for you.',
  ]);
}

q('[data-save-words]').addEventListener('click', () => { if (pendingWords) saveWordsFile(pendingWords); });

// The recovery words from whatever was pasted: plain words, or numbered ("1. abandon", one per line
// or in a row, in any order) as in the saved file, whose other lines are then ignored. A numbered list
// is read in full: 12 words (this wallet's own), or 15 to 24 (a phrase restored from another wallet).
const PHRASE_LENGTHS = [24, 21, 18, 15, 12];
function wordsFromText(text) {
  const numbered = [...String(text).matchAll(/(?:^|\s)(\d{1,2})[.)]\s*([A-Za-z]+)/g)];
  if (numbered.length >= 12) {
    const byNumber = new Map(numbered.map((m) => [Number(m[1]), m[2]]));
    const n = PHRASE_LENGTHS.find((len) => [...Array(len).keys()].every((i) => byNumber.has(i + 1)));
    if (n) return normalizeWords([...Array(n).keys()].map((i) => byNumber.get(i + 1)).join(' '));
  }
  return normalizeWords(text);
}

q('[data-create-written]').addEventListener('click', () => {
  // ask for 4 of the 12, in order, so a skipped or misordered paper copy is caught
  const all = [...Array(12).keys()];
  checkAt = [];
  while (checkAt.length < 4) checkAt.push(all.splice(crypto.getRandomValues(new Uint32Array(1))[0] % all.length, 1)[0]);
  checkAt.sort((a, b) => a - b);
  renderCheck();
  error('[data-check-error]');
  show('check');
  saveDraft('check');
});

function renderCheck() {
  q('[data-check-inputs]').replaceChildren(...checkAt.map((i) => {
    const label = document.createElement('label');
    label.textContent = `Word ${i + 1}`;
    const input = Object.assign(document.createElement('input'), { type: 'text', autocomplete: 'off', spellcheck: false, autocapitalize: 'off' });
    input.dataset.index = String(i);
    label.append(input);
    return label;
  }));
}

q('[data-check]').addEventListener('click', () => {
  const words = pendingWords.split(' ');
  const ok = [...document.querySelectorAll('[data-check-inputs] input')].every((i) => i.value.trim().toLowerCase() === words[Number(i.dataset.index)]);
  if (!ok) return error('[data-check-error]', "That doesn't match. Check your paper copy.");
  pending = { kind: 'words', secret: pendingWords };
  choosePassword();
});

q('[data-restore]').addEventListener('click', () => {
  const words = wordsFromText(q('[data-restore-words]').value);
  if (!wordsAreValid(words)) return error('[data-restore-error]', "These aren't valid recovery words. Check the spelling, the order, and that none are missing.");
  error('[data-restore-error]');
  q('[data-restore-words]').value = '';
  pending = { kind: 'words', secret: words };
  choosePassword();
});

q('[data-core-import]').addEventListener('click', () => {
  let key;
  try {
    key = masterKeyFromCore(q('[data-core-text]').value, NET);
  } catch (e) {
    return error('[data-core-error]', String(e.message || e));
  }
  error('[data-core-error]');
  q('[data-core-text]').value = '';   // it holds the private key: don't leave it on screen
  // nor on the clipboard, where the next paste anywhere would give it away
  navigator.clipboard.writeText('').catch(() => { /* clipboard blocked: nothing we can do */ });
  pending = { kind: 'core', secret: key };
  choosePassword();
});

async function choosePassword() {
  const adding = mode === 'add';
  const count = adding ? (await W.listWallets()).list.length : 0;
  q('[data-pw-title]').textContent = adding ? 'Name it, and confirm your password' : 'Create a password';
  q('[data-pw-note]').textContent = adding
    ? 'Enter the password you unlock your wallets with; this one will use it too.'
    : 'It unlocks your wallets on this device. It can\'t recover a wallet: only its backup can.';
  q('[data-pw-label]').textContent = adding ? 'Password' : `Password (at least ${W.MIN_PASSWORD} characters)`;
  q('[data-pw2-row]').hidden = adding;
  q('[data-save]').textContent = adding ? 'Add wallet' : 'Create wallet';
  q('[data-wallet-name]').value = '';
  q('[data-wallet-name]').placeholder = pending.kind === 'core' ? `Core wallet ${count + 1}` : `Wallet ${count + 1}`;
  q('[data-pw]').value = q('[data-pw2]').value = '';
  q('[data-pw]').autocomplete = adding ? 'current-password' : 'new-password';
  error('[data-pw-error]');
  show('password');
  await saveDraft('password');
}

q('[data-save]').addEventListener('click', async () => {
  const pw = q('[data-pw]').value, pw2 = q('[data-pw2]').value;
  if (mode !== 'add') {
    const problem = W.passwordProblem(pw);
    if (problem) return error('[data-pw-error]', problem);
    if (pw !== pw2) return error('[data-pw-error]', "The passwords don't match.");
  }
  const btn = q('[data-save]');
  btn.disabled = true;
  error('[data-pw-error]');
  try {
    const opened = await W.openWallet(pending);
    let id;
    try {
      // words: just checked (create) or typed in (restore), so the user has them; a Core key was only pasted
      id = await W.addWallet(pending, pw, { name: q('[data-wallet-name]').value, address: W.firstAddress(opened), replaceAll: mode === 'reset', backedUp: pending.kind === 'words' });
    } catch (e) {
      if (e.message === 'password') return error('[data-pw-error]', 'Wrong password: use the one your other wallets unlock with.');
      if (e.message === 'duplicate') {
        // nothing left to add: don't bring this step back if the popup is closed and reopened
        await clearDraft();
        return error('[data-pw-error]', 'This wallet is already here.');
      }
      throw e;
    }
    if (mode === 'add') await addToSession(id, pending);
    else await startSession({ [id]: pending });
    await clearDraft();
    pending = pendingWords = null;
    q('[data-pw]').value = q('[data-pw2]').value = '';
    closeWallet();
    await open(id);
  } finally {
    btn.disabled = false;
  }
});

// ---------------------------------------------------------------- lock and unlock

q('[data-unlock-form]').addEventListener('submit', async (e) => {
  e.preventDefault();
  const btn = q('[data-unlock]');
  btn.disabled = true;
  error('[data-unlock-error]');
  try {
    const all = await W.unlockAll(q('[data-unlock-pw]').value);
    if (!all) return error('[data-unlock-error]', 'Wrong password.');
    q('[data-unlock-pw]').value = '';
    await startSession(all);
    await open((await W.listWallets()).active);
  } finally {
    btn.disabled = false;
  }
});

q('[data-lock]').addEventListener('click', async () => {
  await lockNow();
  closeWallet();
  show('locked');
});

// The copy-address buttons work only while a receive address is known (not before the first load,
// nor while the explorer can't be reached).
function setCopyEnabled() {
  for (const sel of ['[data-copy]', '[data-head-copy]']) q(sel).disabled = !state?.receive;
}

function closeWallet() {
  wallet = state = plan = null;
  session++;
  setCopyEnabled();
  q('[data-address]').textContent = '';
  q('[data-head-address]').textContent = '…';
  q('[data-qr]').replaceChildren();
  q('[data-spendable]').textContent = '–';
  q('[data-pending]').textContent = '';
  q('[data-history]').replaceChildren();
  q('[data-h-escrows]').hidden = true;   // the next wallet's own escrows replace these, not a moment later
  // the Escrow screen's work in progress belongs to this wallet: nothing typed or pasted follows into the next
  for (const sel of ['[data-e-req-in]', '[data-e-details]', '[data-e-key1]', '[data-e-key2]', '[data-e-label]', '[data-e-to]', '[data-e-amount]', '[data-e-request]']) q(sel).value = '';
  for (const sel of ['[data-e-pay]', '[data-e-review]', '[data-e-sent]', '[data-e-request-box]']) q(sel).hidden = true;
  payingFrom = review = null;
  q('[data-h-escrow-rows]').replaceChildren();
  q('[data-shown-words]').replaceChildren();
  q('[data-shown-key]').replaceChildren();
  q('[data-h-updated]').textContent = '';
  resetSend();
}

// While the wallet is open, refresh every 30 seconds (the explorer's index catches up that often),
// so the balance and list update while the popup is in view.
// Open screens that show a moment's state follow along too: a pending payment's details turn confirmed, a
// scheduled payment's turn sent, and Locked coins shows Move to my wallet once a lock opens.
setInterval(() => {
  if (!wallet || document.hidden) return;
  reload();
  if (!q('[data-view="tx"]').hidden && shown) recheckShownTx();
  if (!q('[data-view="scheduled"]').hidden && shownScheduled) recheckShownScheduled();
  if (!q('[data-view="locks"]').hidden && q('[data-lock-review-box]').hidden) renderLocks();
}, 30000);

// Opens one of the unlocked wallets (by id) and makes it the active one.
async function open(id) {
  const all = await sessionSecrets();
  if (!all?.[id]) throw new Error('locked');
  wallet = Object.assign(await W.openWallet(all[id]), { id });
  session++;
  await W.setActiveWallet(id);
  await W.setWalletAddress(id, W.firstAddress(wallet));   // wallets from before names had none recorded
  await touchSession();
  const { list } = await W.listWallets();
  q('[data-name]').textContent = list.find((w) => w.id === id)?.name || 'Wallet';
  showReminder(list.find((w) => w.id === id));
  showHistoryNotice();
  show('open');
  tab('history');   // Activity first, like the home screen of most wallets
  await reload();
}

// ---------------------------------------------------------------- backup reminder

function showReminder(w) {
  const box = q('[data-backup-reminder]');
  box.hidden = !w || w.backedUp;
  if (box.hidden) return;
  q('[data-reminder-text]').textContent = w.kind === 'core'
    ? 'This wallet came from TrueNorth Core, so it has no recovery words. Save its private key (Settings) or keep your Core wallet file backed up: your password can\'t bring it back.'
    : 'Make sure you have its recovery words saved or written down. Your password can\'t bring the wallet back if you forget it or lose this browser.';
}

async function markBackedUp() {
  await W.setBackedUp(wallet.id, true);
  q('[data-backup-reminder]').hidden = true;
}

q('[data-reminder-have]').addEventListener('click', markBackedUp);

// Once, after updating from a version whose "Save to a file" left the file in Chrome's download history
// (background.js sets the flag): how to remove it, or "Clear downloads", which asks for the optional
// downloads permission, erases only this extension's old entries and gives the permission back.
async function showHistoryNotice() {
  const { notices } = await chrome.storage.local.get('notices');
  q('[data-history-notice]').hidden = !notices?.downloadHistory;
}
async function dismissHistoryNotice() {
  const { notices = {} } = await chrome.storage.local.get('notices');
  await chrome.storage.local.set({ notices: { ...notices, downloadHistory: false } });
  q('[data-history-notice]').hidden = true;
}
q('[data-history-notice-done]').addEventListener('click', dismissHistoryNotice);
q('[data-history-notice-open]').addEventListener('click', () => chrome.tabs.create({ url: 'chrome://downloads/' }));

// The old files' download addresses: a data: URL holding the file itself, which began like this whatever the
// file was named or renamed to (saveWordsFile and the Core key file both start with the wallet's name).
const OLD_SAVE = '^data:text/plain;charset=utf-8,TrueNorth%20Wallet%3A%20';
q('[data-history-notice-clear]').addEventListener('click', async () => {
  const out = q('[data-history-notice-result]');
  // asked first, while the click still counts as the user's: Chrome shows its prompt only then
  const granted = await chrome.permissions.request({ permissions: ['downloads'] }).catch(() => false);
  if (!granted) {
    out.textContent = 'Chrome didn\'t give the permission, so nothing was removed. You can remove them yourself: Open downloads.';
    out.hidden = false;
    return;
  }
  let n = 0;
  try {
    for (const d of await chrome.downloads.search({ urlRegex: OLD_SAVE })) {
      if ((await chrome.downloads.erase({ id: d.id })).length) n++;
    }
  } finally {
    await chrome.permissions.remove({ permissions: ['downloads'] }).catch(() => {});
  }
  out.textContent = n ? `Removed ${n} ${n === 1 ? 'entry' : 'entries'} from Chrome's download history.` : 'There were none in this browser profile\'s download history.';
  out.hidden = false;
  q('[data-history-notice-clear]').hidden = true;
  const { notices = {} } = await chrome.storage.local.get('notices');
  await chrome.storage.local.set({ notices: { ...notices, downloadHistory: false } });   // done: not shown again
});
q('[data-reminder-now]').addEventListener('click', () => show('settings'));

// ---------------------------------------------------------------- the wallet list

async function renderWallets() {
  const { list, active } = await W.listWallets();
  const short = (a) => (a ? `${a.slice(0, 8)}…${a.slice(-4)}` : '');
  q('[data-wallet-list]').replaceChildren(...list.map((w) => {
    const li = document.createElement('li');
    li.dataset.walletId = w.id;
    if (w.id === active) li.className = 'active';
    const avatar = Object.assign(document.createElement('span'), { className: 'avatar', textContent: w.name.trim().charAt(0) || '?' });
    const info = Object.assign(document.createElement('span'), { className: 'info' });
    const name = Object.assign(document.createElement('span'), { className: 'wname', textContent: w.name });
    if (w.kind === 'core') name.append(Object.assign(document.createElement('span'), { className: 'badge', textContent: 'Core' }));
    info.append(name, Object.assign(document.createElement('span'), { className: 'wmeta', textContent: short(w.address) }));
    const edit = Object.assign(document.createElement('button'), { type: 'button', className: 'icon', title: 'Rename' });
    edit.setAttribute('aria-label', `Rename ${w.name}`);
    edit.dataset.rename = w.id;
    edit.innerHTML = '<svg class="ic"><use href="#i-edit" /></svg>';   // our own markup, no user text
    li.append(avatar, info, edit);
    li.addEventListener('click', (e) => { if (!e.target.closest('[data-rename], form')) switchTo(w.id); });
    edit.addEventListener('click', () => renameRow(li, w));
    return li;
  }));
}

async function switchTo(id) {
  if (wallet?.id === id) return show('open');
  closeWallet();
  await open(id);
}

// Turns a row into a small form: the name, Save.
function renameRow(li, w) {
  const form = document.createElement('form');
  const input = Object.assign(document.createElement('input'), { type: 'text', value: w.name, maxLength: 40 });
  input.setAttribute('aria-label', 'Wallet name');
  input.dataset.renameInput = '';
  const save = Object.assign(document.createElement('button'), { type: 'submit', className: 'btn primary', textContent: 'Save' });
  form.append(input, save);
  li.replaceChildren(form);
  input.focus();
  input.select();
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    await W.renameWallet(w.id, input.value);
    if (wallet?.id === w.id) q('[data-name]').textContent = input.value.trim() || w.name;
    renderWallets();
  });
}

// ---------------------------------------------------------------- balance and receive

// One refresh at a time: the explorer allows 120 requests a minute, and a refresh is several. A
// refresh asked for while one runs happens once, right after it.
let reloading = false, reloadAgain = false;
async function reload() {
  if (reloading) { reloadAgain = true; return; }
  reloading = true;
  try {
    do {
      reloadAgain = false;
      await reloadOnce();
    } while (reloadAgain && wallet);
  } finally {
    reloading = false;
  }
}

async function reloadOnce() {
  const mine = session;
  try {
    const s = await W.refresh(wallet);
    if (mine !== session) return;
    // locked coins aren't spendable: shown apart, from the wallet's lock records
    s.balance.locked = 0n;
    if ((await W.locks(wallet.id)).some((l) => l.status === 'locked')) {
      try { s.balance.locked = (await W.lockBalances(wallet.id)).reduce((n, l) => n + l.total, 0n); } catch { /* shown next time */ }
    }
    if (mine !== session) return;
    state = s;
  } catch (e) {
    if (mine === session) { q('[data-pending]').textContent = String(e.message || e); setCopyEnabled(); }
    return;
  }
  setCopyEnabled();
  permanent = await W.permanentAddress(wallet.id);
  q('[data-to-permanent-row]').hidden = !permanent;
  const b = state.balance;
  q('[data-spendable]').textContent = fmt(b.spendable);   // includes change from your own payments, spendable at once
  const parts = [];
  if (b.sent > 0n) parts.push(`Sent ${fmt(b.sent)} NORTH, confirming (usually about 2 minutes, sometimes longer)`);
  if (b.maturing > 0n) parts.push(`${fmt(b.maturing)} maturing (mined coins need 100 blocks)`);
  if (b.scheduled > 0n) parts.push(`${fmt(b.scheduled)} set aside for scheduled payments`);
  if (b.locked > 0n) parts.push(`${fmt(b.locked)} locked`);
  // coins spent by a payment this extension didn't make (the same words in another wallet): only the coins
  // are known here, not how much of them comes back, so they're left out of the balance until it confirms
  if (b.sending > 0n) parts.push(`A payment from another wallet with the same private key is confirming (${fmt(b.sending)} NORTH in coins)`);
  q('[data-pending]').textContent = parts.join(' · ');
  q('[data-indexing]').hidden = !state.indexing;
  q('[data-head-address]').textContent = `${state.receive.slice(0, 8)}…${state.receive.slice(-4)}`;
  if (await W.setWatched(wallet.id, [...state.used, state.receive])) chrome.runtime.sendMessage({ type: 'check-incoming' }).catch(() => {});
  checkPending(mine);
  sendDueNow(mine);
  if (q('[data-address]').textContent !== state.receive) {
    q('[data-address]').textContent = state.receive;
    q('[data-qr]').innerHTML = encodeQR(state.receive.toUpperCase(), 'svg');   // our own SVG; upper case is a denser bech32 QR
  }
  if (!q('[data-pane="history"]').hidden) loadHistory();
}

// Copies the receive address and shows a tick (and "Copied") for a moment.
async function copyAddress(icon, done, label) {
  if (!state) return;
  try { await navigator.clipboard.writeText(state.receive); } catch { return; /* clipboard blocked: the address is selectable */ }
  q(icon).toggleAttribute('hidden', true);   // SVG has no .hidden property
  q(done).toggleAttribute('hidden', false);
  if (label) q(label).textContent = 'Copied';
  setTimeout(() => {
    q(icon).toggleAttribute('hidden', false);
    q(done).toggleAttribute('hidden', true);
    if (label) q(label).textContent = 'Copy address';
  }, 1500);
}
q('[data-copy]').addEventListener('click', () => copyAddress('[data-copy-icon]', '[data-copied-icon]', '[data-copy-label]'));

// The transaction ID is shown shortened; these buttons copy all 64 characters (wallets and the bounty
// board ask for the whole ID). The ID is kept on the button when the link is filled in.
for (const k of ['sent', 'tx']) {
  const button = q(`[data-${k}-copy]`);
  button.addEventListener('click', async () => {
    if (!button.dataset.txid) return;
    try { await navigator.clipboard.writeText(button.dataset.txid); } catch { return; /* clipboard blocked */ }
    button.querySelector('[data-copy-off]').toggleAttribute('hidden', true);
    button.querySelector('[data-copy-on]').toggleAttribute('hidden', false);
    button.title = 'Copied';
    setTimeout(() => {
      button.querySelector('[data-copy-off]').toggleAttribute('hidden', false);
      button.querySelector('[data-copy-on]').toggleAttribute('hidden', true);
      button.title = 'Copy the full transaction ID';
    }, 1500);
  });
}
q('[data-head-copy]').addEventListener('click', () => copyAddress('[data-head-copy-icon]', '[data-head-copied-icon]'));

// ---------------------------------------------------------------- tabs

function tab(name) {
  for (const b of document.querySelectorAll('[data-tab]')) b.setAttribute('aria-selected', String(b.dataset.tab === name));
  for (const p of document.querySelectorAll('[data-pane]')) p.hidden = p.dataset.pane !== name;
  if (name === 'history' && wallet) reload();
  if (name === 'send') {
    if (!q('[data-sent]').hidden) resetSend();   // a finished payment: start a fresh one
    loadRates(); loadContacts();
  }   // re-scan first: reload() then builds the list with any new change address
}
q('[data-expand]').addEventListener('click', () => {
  chrome.tabs.create({ url: chrome.runtime.getURL('popup.html?full=1') });
  window.close();
});

for (const b of document.querySelectorAll('[data-tab]')) b.addEventListener('click', () => { tab(b.dataset.tab); touchSession(); });

// ---------------------------------------------------------------- send

// ---- fee choice: slow / normal / fast from the explorer's estimates, or a custom rate
let feeChoice = 'normal';
let rates = null;   // { slow, normal, fast } in miettes per vbyte

async function loadRates() {
  rates = await W.fees();
  q('[data-fee-note]').textContent = `Slow ${rates.slow}, normal ${rates.normal}, fast ${rates.fast} miettes per vbyte. Higher confirms sooner when blocks are full.`;
}

function chosenRate() {
  if (feeChoice !== 'custom') return rates[feeChoice];
  const v = q('[data-fee-custom]').value.trim();
  if (!/^\d{1,6}$/.test(v) || BigInt(v) < rates.slow || BigInt(v) > W.MAX_FEE_RATE) throw new Error(`Enter a whole number of miettes per vbyte, from ${rates.slow} to ${W.MAX_FEE_RATE}.`);
  return BigInt(v);
}

for (const b of document.querySelectorAll('[data-fee]')) {
  b.addEventListener('click', () => {
    feeChoice = b.dataset.fee;
    for (const x of document.querySelectorAll('[data-fee]')) x.setAttribute('aria-checked', String(x === b));
    q('[data-fee-custom-row]').hidden = feeChoice !== 'custom';
    sendAll = false;
  });
}

// ---- address book
let contacts = [];
const shortAddr = (a) => `${a.slice(0, 10)}…${a.slice(-6)}`;

async function loadContacts() {
  contacts = await W.listContacts();
}

function showToName() {
  const to = q('[data-to-address]').value.trim().toLowerCase();
  const c = contacts.find((x) => x.address === to);
  q('[data-to-name]').textContent = c ? `Saved as “${c.name}”` : '';
  q('[data-to-name]').hidden = !c;
}
q('[data-to-address]').addEventListener('input', showToName);

q('[data-contacts-toggle]').addEventListener('click', async () => {
  const list = q('[data-contacts-pick]');
  if (!list.hidden) { list.hidden = true; return; }
  await renderPicker();
  list.hidden = false;
});

async function renderPicker() {
  const list = q('[data-contacts-pick]');
  await loadContacts();
  list.replaceChildren(...(contacts.length ? contacts.map((c) => {
    const li = document.createElement('li');
    const b = Object.assign(document.createElement('button'), { type: 'button' });
    b.append(Object.assign(document.createElement('span'), { className: 'cname', textContent: c.name }), Object.assign(document.createElement('span'), { className: 'caddr', textContent: c.address }));
    b.addEventListener('click', () => { q('[data-to-address]').value = c.address; list.hidden = true; showToName(); q('[data-amount]').focus(); });
    li.append(b);
    return li;
  }) : [Object.assign(document.createElement('li'), { className: 'muted small', textContent: 'No saved addresses yet. You can save one after sending, or in Settings.' })]));
}

// Another window of the extension (a second popup, or the full-screen view) changed the address book:
// update the open picker, the "Saved as" label and the Settings list here too.
chrome.storage.onChanged.addListener(async (changes, area) => {
  if (area !== 'local' || !changes.contacts) return;
  await loadContacts();
  if (!q('[data-contacts-pick]').hidden) await renderPicker();
  showToName();
  if (!q('[data-view="settings"]').hidden) renderContacts();
});

function resetSend() {
  plan = null;
  sendAll = false;
  q('[data-contacts-pick]').hidden = true;
  q('[data-to-name]').hidden = true;
  q('[data-save-contact]').hidden = true;
  q('[data-to-address]').value = q('[data-amount]').value = '';
  error('[data-send-error]');
  error('[data-confirm-error]');
  q('[data-send-form]').hidden = false;
  q('[data-review-box]').hidden = true;
  q('[data-sent]').hidden = true;
  q('[data-later]').checked = false;
  q('[data-later-box]').hidden = true;
  q('[data-to-permanent]').checked = true;   // ticked by default when a permanent address is set
  q('[data-later-block]').value = '';
  planLock = 0;
}

// ---- send later (scheduled payments)
let laterKind = 'time';
let tipNow = null;   // the chain's height when the form was filled in

const inAboutBlocks = (n) => { const m = n * 2; return m < 120 ? `about ${m} minutes` : m < 2 * 24 * 60 ? `about ${Math.round(m / 60)} hours` : `about ${Math.round(m / 1440)} days`; };
const localInput = (t) => { const d = new Date(t * 1000); d.setMinutes(d.getMinutes() - d.getTimezoneOffset()); return d.toISOString().slice(0, 16); };

async function laterNote() {
  const note = q('[data-later-note]');
  try { tipNow = await W.chainTip(state.receive); } catch { note.textContent = ''; return; }
  if (laterKind === 'block') {
    const n = Number(q('[data-later-block]').value.trim());
    note.textContent = Number.isInteger(n) && n > tipNow
      ? `The chain is at block ${tipNow}. Block ${n} is ${inAboutBlocks(n - tipNow)} away (blocks come about every 2 minutes, so this is an estimate).`
      : `The chain is at block ${tipNow}. Blocks come about every 2 minutes.`;
  } else {
    // the network's clock is the median time of its last 11 blocks: at ~2-minute blocks, typically 8-12
    // minutes behind (measured on mainnet: 4-19), plus up to 2 minutes for the extension's next check
    note.textContent = 'Sends usually 10 to 20 minutes after this time (the network\'s clock runs behind). For an exact moment, choose a block.';
  }
}

function laterLockTime() {
  if (laterKind === 'block') return W.lockTimeFor({ block: q('[data-later-block]').value.trim() }, tipNow);
  const v = q('[data-later-time]').value;
  if (!v) throw new Error('Choose a date and time.');
  return W.lockTimeFor({ time: new Date(v).getTime() / 1000 }, tipNow);
}

// "in about 45 minutes" / "in about 24 hours" / "in about 3 days": so a wrong date stands out on review
function fromNow(t) {
  const m = Math.max(0, Math.round((t - Date.now() / 1000) / 60));
  if (m < 90) return `in about ${m} minute${m === 1 ? '' : 's'}`;
  const h = Math.round(m / 60);
  if (h < 48) return `in about ${h} hours`;
  return `in about ${Math.round(h / 24)} days`;
}

const sendsText = (locktime) => W.isTimeLock(locktime)
  ? `After ${when(locktime)}`
  : `After block ${locktime}${tipNow !== null && locktime > tipNow ? ` (${inAboutBlocks(locktime - tipNow)} from now)` : ''}`;

q('[data-later]').addEventListener('change', async (e) => {
  q('[data-later-box]').hidden = !e.target.checked;
  sendAll = false;
  if (!e.target.checked) return;
  // pre-filled an hour ahead, rounded up to 5 minutes: changing just the time then keeps today's date
  if (!q('[data-later-time]').value) q('[data-later-time]').value = localInput(Math.ceil((Date.now() / 1000 + 3600) / 300) * 300);
  q('[data-later-time]').min = localInput(Math.floor(Date.now() / 1000));
  await laterNote();
});
for (const b of document.querySelectorAll('[data-later-kind]')) {
  b.addEventListener('click', () => {
    laterKind = b.dataset.laterKind;
    error('[data-send-error]');
    for (const x of document.querySelectorAll('[data-later-kind]')) x.setAttribute('aria-checked', String(x === b));
    q('[data-later-time]').hidden = laterKind !== 'time';
    q('[data-later-block]').hidden = laterKind !== 'block';
    laterNote();
  });
}
q('[data-later-block]').addEventListener('input', () => { error('[data-send-error]'); laterNote(); });
q('[data-later-time]').addEventListener('input', () => error('[data-send-error]'));

q('[data-max]').addEventListener('click', async () => {
  if (!state) return;
  error('[data-send-error]');
  const to = q('[data-to-address]').value.trim();
  try {
    if (!rates) await loadRates();
    const rate = chosenRate();
    const later = q('[data-later]').checked;
    if (later && tipNow === null) await laterNote();
    const p = later ? W.prepareScheduled(wallet, state, to || state.receive, 'max', rate, laterLockTime()).plan : W.preparePayment(state, to || state.receive, 'max', rate);
    q('[data-amount]').value = fmt(p.tx.outputs[0].amount);
    sendAll = true;
  } catch (e) {
    error('[data-send-error]', /enough|funds/i.test(String(e.message)) ? NOT_ENOUGH : String(e.message || e));
  }
});
q('[data-amount]').addEventListener('input', () => { sendAll = false; });


q('[data-review]').addEventListener('click', async () => {
  if (!state) return;
  error('[data-send-error]');
  touchSession();
  const to = q('[data-to-address]').value.trim().toLowerCase();
  let amount;
  try {
    if (!rates) await loadRates();
    planRate = chosenRate();
    amount = sendAll ? 'max' : parseNorth(q('[data-amount]').value);
    const changeAddress = permanent && q('[data-to-permanent]').checked ? permanent : null;
    if (q('[data-later]').checked) {
      if (tipNow === null) await laterNote();
      planLock = laterLockTime();
      planPrep = W.prepareScheduled(wallet, state, to, amount, planRate, planLock, { changeAddress });
      plan = planPrep.plan;
    } else {
      planLock = 0;
      plan = W.preparePayment(state, to, amount, planRate, 0, { changeAddress });
    }
  } catch (e) {
    return error('[data-send-error]', sendError(String(e.message || e)));
  }
  const sent = plan.tx.outputs[0].amount;
  if (sendAll) q('[data-amount]').value = fmt(sent);
  q('[data-r-to]').textContent = to;
  q('[data-r-amount]').textContent = `${fmt(sent)} NORTH`;
  q('[data-r-fee]').textContent = `${fmt(plan.fee)} NORTH (${planRate} per vbyte)`;
  q('[data-r-fee-warn]').hidden = !W.isLargeFee(plan.fee, sent);
  q('[data-r-total]').textContent = `${fmt(sent + plan.fee)} NORTH`;
  // where the change goes, when it's returned to the permanent address (a scheduled split's rest, or the change)
  const back = permanent && q('[data-to-permanent]').checked && !sendAll
    ? (planPrep?.split && planLock ? planPrep.split.tx.outputs[1] : plan.change > 0n ? plan.tx.outputs[1] : null) : null;
  q('[data-r-change]').textContent = back ? `${fmt(back.amount)} NORTH back to your permanent address ${permanent.slice(0, 10)}…${permanent.slice(-6)}` : '';
  q('[data-r-change]').hidden = q('[data-r-change-label]').hidden = !back;
  // what the wallet holds once this has gone out: the spendable balance less the amount (unless it pays one of
  // the wallet's own addresses) and every fee, a scheduled payment's splitting fee included. A payment spends
  // whole coins, so "Change" alone can look like money went missing; this shows that it didn't.
  const own = new Set(W.walletAddresses(state).map((a) => a.address));
  const leaving = (own.has(to) ? 0n : sent) + plan.fee + (planPrep?.split && planLock ? planPrep.split.fee : 0n);
  q('[data-r-after]').textContent = `${fmt(state.balance.spendable - leaving)} NORTH`;
  const later = planLock > 0;
  q('[data-r-label]').textContent = later ? 'You\'re scheduling' : 'You\'re sending';
  q('[data-r-when]').textContent = !later ? '' : W.isTimeLock(planLock) ? `${sendsText(planLock)} (${fromNow(planLock)})` : sendsText(planLock);
  for (const sel of ['[data-r-when]', '[data-r-when-label]', '[data-r-later]', '[data-schedule]']) q(sel).hidden = !later;
  // what's set aside: exactly the amount and fee (after splitting a coin now), or a whole coin
  const aside = later ? planPrep.aside : 0n;
  q('[data-r-aside]').textContent = !later ? ''
    : planPrep.split
      ? ` In order to set aside the ${fmt(aside)} NORTH for this payment (${fmt(sent)} NORTH plus its ${fmt(plan.fee)} NORTH fee), the wallet must split it from the primary balance, which requires a small transaction fee now (${fmt(planPrep.split.fee)} NORTH).`
      : aside > sent + plan.fee
        ? ` ${fmt(aside)} NORTH of your balance is set aside until then; ${fmt(aside - sent - plan.fee)} NORTH of it comes back to you when the payment is sent.`
        : ` ${fmt(aside)} NORTH of your balance is set aside until then.`;
  q('[data-confirm]').hidden = later;
  // a first payment to an address is where a typo or a look-alike address costs the most
  await loadContacts();
  const known = contacts.some((c) => c.address === to) || (await W.outgoing(wallet.id)).some((r) => r.to === to);
  q('[data-r-new]').hidden = known;
  planTo = to;
  q('[data-send-form]').hidden = true;
  q('[data-review-box]').hidden = false;
});

q('[data-cancel]').addEventListener('click', () => {
  plan = null;
  q('[data-send-form]').hidden = false;
  q('[data-review-box]').hidden = true;
});

q('[data-confirm]').addEventListener('click', async () => {
  const btn = q('[data-confirm]');
  btn.disabled = true;
  error('[data-confirm-error]');
  try {
    const id = await W.send(plan);
    await W.recordOutgoing(wallet.id, plan, id, planTo, planRate);
    plan = null;
    q('[data-review-box]').hidden = true;
    q('[data-sent]').hidden = false;
    q('[data-sent-title]').textContent = 'Sent';
    q('[data-sent-txline]').hidden = false;
    q('[data-contact-name]').value = '';
    q('[data-save-contact]').hidden = contacts.some((c) => c.address === planTo);
    const link = q('[data-sent-link]');
    link.href = `${explorer}/tx/${id}`;
    link.textContent = `${id.slice(0, 16)}…`;
    q('[data-sent-copy]').dataset.txid = id;
    follow(id);
    reload();
  } catch (e) {
    error('[data-confirm-error]', String(e.message || e));
  } finally {
    btn.disabled = false;
  }
});

q('[data-schedule]').addEventListener('click', async () => {
  const btn = q('[data-schedule]');
  btn.disabled = true;
  error('[data-confirm-error]');
  try {
    const rec = await W.schedule(wallet.id, planPrep, planTo, planRate);
    plan = planPrep = null;
    q('[data-review-box]').hidden = true;
    q('[data-sent]').hidden = false;
    q('[data-sent-title]').textContent = 'Scheduled';
    q('[data-sent-txline]').hidden = true;
    const sendsAt = W.isTimeLock(rec.locktime)
      ? `after ${when(rec.locktime)} (usually 10 to 20 minutes later)`
      : `after block ${rec.locktime}${tipNow !== null && rec.locktime > tipNow ? ` (${inAboutBlocks(rec.locktime - tipNow)} from now)` : ''}`;
    q('[data-sent-status]').textContent = `It will be sent ${sendsAt}, and you can copy or cancel it anytime under “Activity” until then.`
      + (rec.fellBack ? ` The wallet couldn't split the amount from your balance (${rec.fellBack}), so ${fmt(rec.aside)} NORTH of your balance is set aside instead; what the payment doesn't need comes back to you when it's sent.` : '');
    q('[data-contact-name]').value = '';
    q('[data-save-contact]').hidden = contacts.some((c) => c.address === planTo);
    reload();
  } catch (e) {
    error('[data-confirm-error]', String(e.message || e));
  } finally {
    btn.disabled = false;
  }
});

q('[data-send-another]').addEventListener('click', resetSend);

q('[data-save-contact]').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    await W.saveContact(q('[data-contact-name]').value, planTo);
  } catch (err) {
    return error('[data-confirm-error]', String(err.message || err));
  }
  await loadContacts();
  q('[data-save-contact]').hidden = true;
  q('[data-sent-status]').textContent = `Saved to your address book. ${q('[data-sent-status]').textContent}`;
});

// Shows the payment's confirmations until it has one, then refreshes the balance.
async function follow(id) {
  const mine = session;
  const status = q('[data-sent-status]');
  status.textContent = 'Waiting for the next block (usually about 2 minutes, sometimes longer)…';
  for (let i = 0; i < 90 && mine === session; i++) {
    await new Promise((r) => setTimeout(r, 10000));
    const s = await W.txStatus(id);
    if (mine !== session) return;
    if (s && s.confirmations > 0) {
      status.textContent = 'Confirmed.';
      // the explorer's address index catches up every 30 s (and keeps answers for 30 s), so look
      // again a few times rather than once
      for (const wait of [0, 15000, 20000, 30000]) {
        await new Promise((r) => setTimeout(r, wait));
        if (mine !== session) return;
        reload();
      }
      return;
    }
  }
}

// ---------------------------------------------------------------- transactions

// The label of the payment that splits a scheduled payment's amount from the balance (only its fee is spent).
const SPLIT_LABEL = 'Scheduling fee';
const PENDING_STATUS = 'Pending: confirms in the next block (usually about 2 minutes, sometimes longer)';

// Like reload(): one history load at a time, plus one more if asked for meanwhile.
let historyBusy = false, historyAgain = false;
async function loadHistory() {
  if (historyBusy) { historyAgain = true; return; }
  historyBusy = true;
  try {
    do {
      historyAgain = false;
      await loadHistoryOnce();
    } while (historyAgain && state);
  } finally {
    historyBusy = false;
  }
}

async function loadHistoryOnce() {
  const mine = session;
  let list;
  try {
    list = await W.history(state.used);
  } catch (e) {
    // Keep what's shown; say why it may be out of date (or empty) instead of a blank list.
    if (mine === session) {
      q('[data-history-error]').textContent = `Can't load your activity right now (${String(e.message || e)}). Your balance isn't affected; it will try again.`;
      q('[data-history-error]').hidden = false;
      q('[data-history-empty]').hidden = true;
    }
    return;
  }
  if (mine !== session) return;
  q('[data-history-error]').hidden = true;
  q('[data-h-updated]').textContent = `Updated ${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
  renderActivityEscrows(mine);
  const mineOut = await W.outgoing(wallet.id);
  const waiting = (await W.scheduled(wallet.id)).filter((r) => r.status === 'waiting');
  const lockAddrs = new Set((await W.locks(wallet.id)).map((l) => l.address));
  if (mine !== session) return;
  const confirmed = new Set(list.map((t) => t.txid));
  const pending = mineOut.filter((r) => r.status === 'pending' && !confirmed.has(r.txid));
  historyList = list;
  q('[data-history-empty]').hidden = list.length + pending.length + waiting.length > 0;
  const svg = (id) => {
    const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    s.setAttribute('class', 'ic');
    const u = document.createElementNS('http://www.w3.org/2000/svg', 'use');
    u.setAttribute('href', id);
    s.append(u);
    return s;
  };
  const pendingRows = pending.map((r) => {
    const li = Object.assign(document.createElement('li'), { className: 'pending' });
    const kind = Object.assign(document.createElement('span'), { className: 'kind' });
    kind.append(svg('#i-clock'));
    const what = Object.assign(document.createElement('span'), { className: 'what' });
    const self = W.toSelf(wallet, r);
    const a = Object.assign(document.createElement('span'), { className: 't', textContent: r.split ? SPLIT_LABEL : self ? 'To your own address' : 'Sending' });
    a.append(Object.assign(document.createElement('span'), { className: 'tag', textContent: 'Pending' }));
    const when = Object.assign(document.createElement('span'), { className: 'when', textContent: new Date(r.time * 1000).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) });
    what.append(a, when);
    const amount = Object.assign(document.createElement('span'), { className: 'num', textContent: `−${fmt(self ? BigInt(r.fee) : BigInt(r.amount) + BigInt(r.fee))}` });
    li.append(kind, what, amount);
    li.addEventListener('click', () => showTx({ pending: r }));
    return li;
  });
  const scheduledRows = waiting.map((r) => {
    const li = Object.assign(document.createElement('li'), { className: 'pending' });
    const kind = Object.assign(document.createElement('span'), { className: 'kind' });
    kind.append(svg('#i-clock'));
    const what = Object.assign(document.createElement('span'), { className: 'what' });
    const a = Object.assign(document.createElement('span'), { className: 't', textContent: 'Sending' });
    a.append(Object.assign(document.createElement('span'), { className: 'tag', textContent: 'Scheduled' }));
    what.append(a, Object.assign(document.createElement('span'), { className: 'when', textContent: sendsText(r.locktime) }));
    const amount = Object.assign(document.createElement('span'), { className: 'num', textContent: `−${fmt(BigInt(r.amount) + BigInt(r.fee))}` });
    li.append(kind, what, amount);
    li.dataset.scheduled = r.txid;
    li.addEventListener('click', () => showScheduled(r));
    return li;
  });
  q('[data-history]').replaceChildren(...scheduledRows, ...pendingRows, ...list.map((t) => {
    const incoming = t.delta >= 0n;
    const rec = mineOut.find((r) => r.txid === t.txid);
    const self = !incoming && W.toSelf(wallet, rec);   // only the fee left the wallet
    const li = document.createElement('li');
    li.addEventListener('click', () => showTx({ confirmed: t, rec }));
    if (incoming) li.className = 'in';
    const kind = Object.assign(document.createElement('span'), { className: 'kind' });
    kind.append(svg(t.coinbase ? '#i-mined' : incoming ? '#i-receive' : '#i-send'));
    const what = Object.assign(document.createElement('span'), { className: 'what' });
    // the whole row opens the details (which link to the explorer)
    const a = Object.assign(document.createElement('span'), { className: 't', textContent: t.coinbase ? 'Mined' : incoming ? 'Received' : rec?.split ? SPLIT_LABEL : self ? 'To your own address' : rec && lockAddrs.has(rec.to) ? 'Locked' : 'Sent' });
    const when = Object.assign(document.createElement('span'), { className: 'when' });
    when.textContent = new Date(t.time * 1000).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
    what.append(a, when);
    const amount = Object.assign(document.createElement('span'), { className: 'num' });
    amount.textContent = `${incoming ? '+' : '−'}${fmt(incoming ? t.delta : -t.delta)}`;
    li.append(kind, what, amount);
    return li;
  }));
}

let historyList = [];

// Pending payments: confirmed now? (Then the next history load lists them.)
async function checkPending(mine) {
  const list = await W.outgoing(wallet.id);
  let changed = false;
  for (const r of list.filter((x) => x.status === 'pending')) {
    const s = await W.txStatus(r.txid);
    if (mine !== session) return;
    if (s && s.confirmations > 0) { await W.updateOutgoing(wallet.id, r.txid, { status: 'confirmed' }); changed = true; }
  }
  if (changed && !q('[data-pane="history"]').hidden) loadHistory();
}

// ---------------------------------------------------------------- transaction details, speed up

let shown = null;   // the pending record shown, for Speed up
let bumpPlan = null, bumpRate = null;
const when = (t) => new Date(t * 1000).toLocaleString(undefined, { year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

// TrueNorth nodes refuse a reorganisation that would undo more than 72 blocks (max_reorg_depth), so a
// transaction 73 blocks deep can't be undone on any running node: final. Mined rewards also need 100 blocks
// before they can be spent.
const FINAL_AT = 73, MATURE_AT = 100;
function confirmedStatus({ confirmations: n, coinbase }) {
  if (typeof n !== 'number') return 'Confirmed';
  const count = `${n} confirmation${n === 1 ? '' : 's'}`;
  const inAbout = (blocks) => { const m = blocks * 2; return m < 60 ? `${m} minutes` : `${Math.floor(m / 60)} h ${m % 60} min`; };
  const final = n >= FINAL_AT ? 'final' : `final in about ${inAbout(FINAL_AT - n)}`;
  if (coinbase && n < MATURE_AT) return `Mined (${count}): ${final}, spendable in about ${inAbout(MATURE_AT - n)}`;
  return n >= FINAL_AT ? `Final (${FINAL_AT}+ confirmations)` : `Confirmed (${count}): ${final}`;
}

async function showTx({ pending, confirmed, rec }) {
  shown = pending || null;
  bumpPlan = null;
  error('[data-bump-error]');
  const r = pending || rec;
  const id = pending ? pending.txid : confirmed.txid;
  const self = W.toSelf(wallet, r);
  q('[data-tx-note]').hidden = true;
  if (pending) {
    q('[data-tx-title]').textContent = self ? 'Moving to your own address' : 'Sending';
    q('[data-tx-amount]').textContent = self ? `${fmt(BigInt(r.amount))} NORTH` : `−${fmt(BigInt(r.amount))} NORTH`;
    q('[data-tx-status]').textContent = PENDING_STATUS;
    q('[data-tx-date]').textContent = when(r.time);
  } else {
    const incoming = confirmed.delta >= 0n;
    q('[data-tx-title]').textContent = confirmed.coinbase ? 'Mined' : incoming ? 'Received' : self ? 'Moved to your own address' : 'Sent';
    q('[data-tx-amount]').textContent = self && r ? `${fmt(BigInt(r.amount))} NORTH` : `${incoming ? '+' : '−'}${fmt(incoming ? confirmed.delta : -confirmed.delta)} NORTH`;
    q('[data-tx-status]').textContent = confirmedStatus(confirmed);
    q('[data-tx-date]').textContent = when(confirmed.time);
  }
  for (const k of ['to', 'fee']) { q(`[data-tx-${k}]`).hidden = !r; q(`[data-tx-${k}-label]`).hidden = !r; }
  if (r) {
    const c = contacts.find((x) => x.address === r.to);
    q('[data-tx-to]').textContent = c ? `${c.name} · ${r.to}` : r.to;
    q('[data-tx-fee]').textContent = `${fmt(BigInt(r.fee))} NORTH (${r.rate} per vbyte)`;
  }
  // a split for a scheduled payment: only its fee left the wallet; say what it was for
  if (r?.split) {
    q('[data-tx-title]').textContent = SPLIT_LABEL;
    q('[data-tx-amount]').textContent = `−${fmt(BigInt(r.fee))} NORTH`;
    q('[data-tx-to]').hidden = q('[data-tx-to-label]').hidden = true;
    const sched = (await W.scheduled(wallet.id)).find((x) => x.inputs[0]?.txid === id);
    const at = sched && (W.isTimeLock(sched.locktime) ? `after ${when(sched.locktime)}` : `after block ${sched.locktime}`);
    q('[data-tx-note]').textContent = sched
      ? `Paid to split ${fmt(BigInt(r.amount))} NORTH from your balance for the ${fmt(BigInt(sched.amount))} NORTH payment scheduled for ${at}.`
      : `Paid to split ${fmt(BigInt(r.amount))} NORTH from your balance for a scheduled payment.`;
    q('[data-tx-note]').hidden = false;
    if (pending && sched) q('[data-tx-status]').textContent = `${PENDING_STATUS}. The scheduled payment itself is sent ${at}.`;
  }
  q('[data-tx-link]').href = `${explorer}/tx/${id}`;
  q('[data-tx-link]').textContent = `${id.slice(0, 16)}…`;
  q('[data-tx-copy]').dataset.txid = id;
  q('[data-bump-box]').hidden = !pending;
  show('tx');
  if (pending) prepareBumpView();
}

// A pending payment's details: confirmed now? Then show it as confirmed (its block's details come with the
// next history load; the status says so meanwhile).
async function recheckShownTx() {
  const rec = shown;
  const st = await W.txStatus(rec.txid);
  if (shown !== rec || !st || !(st.confirmations > 0)) return;
  await W.updateOutgoing(wallet.id, rec.txid, { status: 'confirmed' });
  q('[data-tx-status]').textContent = confirmedStatus({ confirmations: st.confirmations });
  q('[data-bump-box]').hidden = true;
  shown = null;
  if (!q('[data-pane="history"]').hidden) loadHistory();
}

// A scheduled payment's details: sent (or found impossible) by the background meanwhile?
async function recheckShownScheduled() {
  const rec = shownScheduled;
  const now = (await W.scheduled(wallet.id)).find((r) => r.txid === rec.txid);
  if (shownScheduled !== rec || !now || now.status === 'waiting') return;
  q('[data-s-status]').textContent = now.status === 'sent' ? 'Sent: it\'s on its way (see “Activity”)'
    : now.status === 'spent' ? 'Can\'t be sent: its coins were spent by another payment' : 'Cancelled';
  q('[data-s-actions]').hidden = true;
}

async function prepareBumpView() {
  q('[data-bump]').disabled = true;
  q('[data-bump-amount]').hidden = q('[data-bump-amount-row]').hidden = true;
  if (shown.split) {
    q('[data-bump-fee]').textContent = q('[data-bump-rate]').textContent = '–';
    return error('[data-bump-error]', 'The scheduled payment spends exactly this transaction, so it can\'t be replaced. It confirms like any other.');
  }
  // speeding a payment up replaces it, which would cancel a later payment that spends its change
  const later = (await W.outgoing(wallet.id)).find((r) => r.status === 'pending' && r.inputs.some((i) => i.txid === shown.txid));
  if (later) {
    q('[data-bump-fee]').textContent = q('[data-bump-rate]').textContent = '–';
    return error('[data-bump-error]', `A later payment (${fmt(BigInt(later.amount))} NORTH) already spends this one's change, so it can't be replaced. Speed up that one instead: miners then take both.`);
  }
  try {
    if (!rates) await loadRates();
    const old = BigInt(shown.rate);
    bumpRate = [rates.fast, old + old / 2n, old + 1n].reduce((a, b) => (b > a ? b : a));
    bumpPlan = W.prepareBump(shown, wallet, bumpRate);
  } catch (e) {
    q('[data-bump-fee]').textContent = q('[data-bump-rate]').textContent = '–';
    return error('[data-bump-error]', e.message === 'funds' ? 'The change in this payment is too small to pay a higher fee.'
      : e.message === 'no-change' ? 'This payment has no change to take a higher fee from, and taking it from the amount would pay the recipient less than they asked for. It will confirm once the network is less busy.'
      : e.message === 'keys' ? 'Refreshing the wallet first: try again in a moment.' : String(e.message || e));
  }
  q('[data-bump-fee]').textContent = `${fmt(bumpPlan.fee)} NORTH (was ${fmt(BigInt(shown.fee))})`;
  q('[data-bump-warn]').hidden = !W.isLargeFee(bumpPlan.fee, BigInt(shown.amount));
  q('[data-bump-rate]').textContent = `${bumpRate} per vbyte (was ${shown.rate})`;
  // a Max payment pays the higher fee from the amount sent: say what the recipient gets now
  const gets = bumpPlan.tx.outputs[0].amount;
  q('[data-bump-amount]').textContent = `${fmt(gets)} NORTH (was ${fmt(BigInt(shown.amount))})`;
  q('[data-bump-amount]').hidden = q('[data-bump-amount-row]').hidden = gets === BigInt(shown.amount);
  q('[data-bump]').disabled = false;
}

q('[data-bump]').addEventListener('click', async () => {
  if (!bumpPlan) return;
  const btn = q('[data-bump]');
  btn.disabled = true;
  error('[data-bump-error]');
  try {
    const id = await W.send(bumpPlan);
    await W.updateOutgoing(wallet.id, shown.txid, { status: 'replaced', replacedBy: id });
    const rec = await W.recordOutgoing(wallet.id, bumpPlan, id, shown.to, bumpRate);
    bumpPlan = null;
    await showTx({ pending: rec });
    q('[data-tx-status]').textContent = 'Pending, with the higher fee: waiting for a block';
    loadHistory();
  } catch (e) {
    error('[data-bump-error]', String(e.message || e));
    btn.disabled = false;
  }
});

// ---------------------------------------------------------------- locked coins

let lockKind = 'day', findKind = 'day';
let lockPrep = null, lockRate = null;
let locksShown = [];
const untilText = (locktime) => W.isTimeLock(locktime)
  ? `until ${new Date(locktime * 1000).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric', timeZone: 'UTC' })}`
  : `until block ${locktime}`;

function segment(attr, value) {
  for (const x of document.querySelectorAll(`[${attr}]`)) x.setAttribute('aria-checked', String(x.getAttribute(attr) === value));
}

function resetLockForm() {
  lockPrep = null;
  q('[data-lock-form]').hidden = false;
  q('[data-lock-review-box]').hidden = true;
  q('[data-lock-amount]').value = q('[data-lock-block]').value = '';
  q('[data-lr-understood]').checked = false;
  q('[data-lr-confirm]').disabled = true;
  q('[data-find-result]').hidden = true;
  error('[data-lock-error]'); error('[data-lr-error]'); error('[data-locks-error]');
  const tomorrow = new Date(Date.now() + 24 * 3600 * 1000).toISOString().slice(0, 10);
  q('[data-lock-day]').min = q('[data-lock-day]').value = tomorrow;
}

q('[data-to-locks]').addEventListener('click', async () => {
  resetLockForm();
  show('locks');
  await renderLocks();
});

async function renderLocks() {
  const mine = session;
  let list, tip = null;
  try {
    list = await W.lockBalances(wallet.id);
    tip = await W.chainTip(state?.receive || wallet.address || (await W.locks(wallet.id))[0]?.address);
  } catch (e) {
    if (mine === session) error('[data-locks-error]', `Can't load your locks right now (${String(e.message || e)}).`);
    if (!list) return;
  }
  if (mine !== session) return;
  error('[data-locks-error]');
  locksShown = list;
  q('[data-locks-empty]').hidden = list.length > 0;
  q('[data-locks]').replaceChildren(...list.map((l) => {
    const open = tip !== null && W.lockIsOpen(l, tip);
    const li = document.createElement('li');
    li.dataset.lock = l.address;
    const kind = Object.assign(document.createElement('span'), { className: 'kind' });
    kind.innerHTML = '<svg class="ic"><use href="#i-lock" /></svg>';   // our own markup
    const what = Object.assign(document.createElement('span'), { className: 'what' });
    const t = Object.assign(document.createElement('span'), { className: 't', textContent: open ? 'Unlocked' : 'Locked' });
    if (l.confirming) t.append(Object.assign(document.createElement('span'), { className: 'tag', textContent: 'Confirming' }));
    what.append(t, Object.assign(document.createElement('span'), { className: 'when', textContent: open ? `since ${untilText(l.locktime).slice(6)}` : untilText(l.locktime) }));
    const amount = Object.assign(document.createElement('span'), { className: 'num', textContent: fmt(l.total) });
    const actions = Object.assign(document.createElement('span'), { className: 'lock-actions' });
    if (open && l.coins.length) {
      const move = Object.assign(document.createElement('button'), { type: 'button', className: 'btn primary small', textContent: 'Move to my wallet' });
      move.dataset.unlock = l.address;
      move.addEventListener('click', () => unlockNow(l, move));
      actions.append(move);
    }
    const save = Object.assign(document.createElement('button'), { type: 'button', className: 'btn small', textContent: 'Save lock details' });
    save.addEventListener('click', () => saveFile(`truenorth-lock-${l.index}.txt`, W.lockDetails(wallet, l).split('\n')));
    actions.append(save);
    li.append(kind, what, amount, actions);
    return li;
  }));
}

async function unlockNow(l, btn) {
  btn.disabled = true;
  error('[data-locks-error]');
  try {
    if (!rates) await loadRates();
    const r = await W.unlock(wallet.id, wallet, state, l, rates.normal);
    q('[data-find-result]').hidden = true;
    error('[data-locks-error]');
    // one coin per move (wallet.js unlock): a lock holding several takes one click each
    btn.textContent = r.left ? `Moved ${fmt(r.amount)} NORTH; ${r.left} more to move` : `Moved ${fmt(r.amount)} NORTH`;
    reload();
    setTimeout(renderLocks, 3000);
  } catch (e) {
    const m = String(e.message || e);
    error('[data-locks-error]', m === 'funds' ? 'The locked coins are too small to pay the fee for moving them.' : m);
    btn.disabled = false;
  }
}

for (const b of document.querySelectorAll('[data-lock-kind]')) {
  b.addEventListener('click', () => {
    lockKind = b.dataset.lockKind;
    segment('data-lock-kind', lockKind);
    q('[data-lock-day]').hidden = lockKind !== 'day';
    q('[data-lock-block]').hidden = lockKind !== 'block';
    q('[data-lock-note]').textContent = lockKind === 'day' ? 'Unlocks usually 10 to 20 minutes after midnight UTC at the start of that day (the network\'s clock runs behind).' : 'Blocks come about every 2 minutes.';
    error('[data-lock-error]');
  });
}
for (const b of document.querySelectorAll('[data-find-kind]')) {
  b.addEventListener('click', () => {
    findKind = b.dataset.findKind;
    segment('data-find-kind', findKind);
    q('[data-find-day]').hidden = findKind !== 'day';
    q('[data-find-block]').hidden = findKind !== 'block';
  });
}

async function chosenLockTime(kind, daySel, blockSel) {
  const tip = await W.chainTip(state.receive);
  if (kind === 'block') return W.lockTimeFor({ block: q(blockSel).value.trim() }, tip);
  const t = W.dayLockTime(q(daySel).value);
  return W.lockTimeFor({ time: t }, tip);
}

q('[data-lock-max]').addEventListener('click', async () => {
  if (!state) return;
  error('[data-lock-error]');
  try {
    if (!rates) await loadRates();
    const locktime = await chosenLockTime(lockKind, '[data-lock-day]', '[data-lock-block]');
    const { plan } = await W.prepareLock(wallet.id, wallet, state, 'max', rates.normal, locktime);
    q('[data-lock-amount]').value = fmt(plan.tx.outputs[0].amount);
  } catch (e) {
    error('[data-lock-error]', /enough|funds/i.test(String(e.message)) ? NOT_ENOUGH : String(e.message || e));
  }
});

q('[data-lock-review]').addEventListener('click', async () => {
  if (!state) return;
  error('[data-lock-error]');
  touchSession();
  try {
    if (!rates) await loadRates();
    lockRate = rates.normal;
    const locktime = await chosenLockTime(lockKind, '[data-lock-day]', '[data-lock-block]');
    lockPrep = await W.prepareLock(wallet.id, wallet, state, parseNorth(q('[data-lock-amount]').value), lockRate, locktime);
  } catch (e) {
    const m = String(e.message || e);
    return error('[data-lock-error]', /enough|funds/i.test(m) ? NOT_ENOUGH : m);
  }
  const { plan, lock } = lockPrep;
  q('[data-lr-amount]').textContent = `${fmt(plan.tx.outputs[0].amount)} NORTH`;
  q('[data-lr-until]').textContent = W.isTimeLock(lock.locktime) ? `${untilText(lock.locktime).slice(6)} (usually 10 to 20 minutes after midnight UTC)` : `Block ${lock.locktime}`;
  q('[data-lr-fee]').textContent = `${fmt(plan.fee)} NORTH`;
  q('[data-lr-address]').textContent = lock.address;
  q('[data-lr-understood]').checked = false;
  q('[data-lr-confirm]').disabled = true;
  q('[data-lock-form]').hidden = true;
  q('[data-lock-review-box]').hidden = false;
});
q('[data-lr-understood]').addEventListener('change', (e) => { q('[data-lr-confirm]').disabled = !e.target.checked; });
q('[data-lr-back]').addEventListener('click', () => { lockPrep = null; q('[data-lock-form]').hidden = false; q('[data-lock-review-box]').hidden = true; });

q('[data-lr-confirm]').addEventListener('click', async () => {
  if (!lockPrep || !q('[data-lr-understood]').checked) return;
  const btn = q('[data-lr-confirm]');
  btn.disabled = true;
  error('[data-lr-error]');
  try {
    const { plan, lock } = lockPrep;
    const id = await W.send(plan);
    await W.recordOutgoing(wallet.id, plan, id, lock.address, lockRate);
    await W.recordLock(wallet.id, lock, id);
    resetLockForm();
    reload();
    await renderLocks();
  } catch (e) {
    error('[data-lr-error]', String(e.message || e));
    btn.disabled = false;
  }
});

q('[data-find]').addEventListener('click', async () => {
  const out = q('[data-find-result]');
  out.hidden = false;
  out.textContent = 'Looking…';
  try {
    const locktime = findKind === 'block' ? Number(q('[data-find-block]').value.trim()) : W.dayLockTime(q('[data-find-day]').value);
    if (!Number.isInteger(locktime) || locktime < 1) throw new Error('Enter the lock\'s block number.');
    const hit = await W.findLock(wallet.id, wallet, locktime);
    out.textContent = hit ? `Found lock number ${hit.index} (${untilText(locktime)}).` : 'No lock of this wallet with that date or block (among its first 20 locks).';
    if (hit) await renderLocks();
  } catch (e) {
    out.textContent = String(e.message || e);
  }
});

// ---------------------------------------------------------------- escrow

let escrowsShown = [];

q('[data-to-escrow]').addEventListener('click', openEscrows);
async function openEscrows() {
  show('escrow');
  q('[data-e-mykey]').textContent = W.myEscrowKey(wallet);
  q('[data-e-pay]').hidden = true;
  for (const sel of ['[data-e-review]', '[data-e-sent]']) q(sel).hidden = true;
  for (const sel of ['[data-e-error]', '[data-e-req-error]', '[data-e-create-error]', '[data-e-add-error]', '[data-e-create-ok]', '[data-e-add-ok]', '[data-e-inv-error]']) error(sel);
  await renderEscrows();
  if (await relayPass()) await renderEscrows();
}

// The escrow relay: at most one pass every 15 s per wallet (Activity's refresh and the Escrow screen both ask).
// Returns whether anything came in. Failures are quiet: everything still works by copying text.
let lastRelayPass = { id: null, at: 0 };
async function relayPass(force = false) {
  const id = wallet?.id;
  if (!id || (!force && lastRelayPass.id === id && Date.now() - lastRelayPass.at < 15000)) return false;
  lastRelayPass = { id, at: Date.now() };
  try { const r = await W.syncRelay(id, wallet); return r.added.length + r.requests > 0; } catch { return false; }
}

// Activity's Refresh: balance, list and escrow messages now, rather than at the next 30-second refresh.
q('[data-h-refresh]').addEventListener('click', async () => {
  const btn = q('[data-h-refresh]');
  if (!wallet || btn.disabled) return;
  const mine = session;
  btn.disabled = true;
  q('[data-h-refresh-icon]').classList.add('spin');
  q('[data-h-refresh-label]').textContent = 'Refreshing…';
  try {
    lastRelayPass = { id: null, at: 0 };   // check the relay now, not after its 15 s pause
    await reload();
    if (mine === session && state) {
      await loadHistory();
      await renderActivityEscrows(mine);
    }
  } finally {
    btn.disabled = false;
    q('[data-h-refresh-icon]').classList.remove('spin');
    q('[data-h-refresh-label]').textContent = 'Refresh';
  }
});

// Invites waiting for people to join, and invites this wallet joined, waiting for the escrow.
async function renderWaiting(mine) {
  const [invites, joins] = [await W.escrowInvites(wallet.id), await W.escrowJoins(wallet.id)];
  if (mine !== session) return;
  const rows = [
    ...invites.filter((i) => !i.escrow).map((i) => ({ i, t: i.label, sub: `Invite: ${i.joined.length} of 2 joined${i.joined.length ? ` (${i.joined.map((j) => j.name || 'someone').join(', ')})` : ''}` })),
    ...joins.map((j) => ({ t: j.label, sub: `Joined: waiting for ${j.inviterName || 'the person who invited you'} to set it up` })),
  ];
  q('[data-e-waiting]').hidden = !rows.length;
  q('[data-e-waiting]').replaceChildren(...rows.map((r) => {
    const li = document.createElement('li');
    li.innerHTML = '<span class="kind"><svg class="ic"><use href="#i-clock" /></svg></span><span class="what"><span class="t"></span><span class="when"></span></span>';   // our own markup
    li.querySelector('.t').textContent = r.t;
    li.querySelector('.when').textContent = r.sub;
    if (r.i) {
      const b = Object.assign(document.createElement('button'), { type: 'button', className: 'btn small', textContent: 'Copy the invite' });
      b.addEventListener('click', (e) => copyText(W.inviteText(wallet, r.i), e.target, 'Copied'));
      li.append(Object.assign(document.createElement('span'), { className: 'lock-actions' }));
      li.lastChild.append(b);
    }
    li.dataset.eWaiting = r.t;
    return li;
  }));
}

// Activity: what needs this wallet's owner (payouts to approve), invites under way, and the escrows holding coins,
// for every party, not only the one who sent to it (the others never open Send). Rows open the Escrow screen.
// A relay pass first, so requests and new escrows arrive without opening anything.
async function renderActivityEscrows(mine) {
  if (await relayPass() && mine !== session) return;
  let list, requests, invites, joins;
  try {
    list = await W.escrowBalances(wallet.id);
    [requests, invites, joins] = [await W.escrowRequests(wallet.id), await W.escrowInvites(wallet.id), await W.escrowJoins(wallet.id)];
  } catch { return; }   // the Escrow screen itself says why
  if (mine !== session) return;
  const rows = [];
  const row = (icon, t, sub, onClick, data) => {
    const b = Object.assign(document.createElement('button'), { type: 'button', className: 'plan-row' });
    b.innerHTML = `<span class="kind"><svg class="ic"><use href="${icon}" /></svg></span><span class="what"><span class="t"></span><span class="sub"></span></span><svg class="ic sm chev"><use href="#i-chevron" /></svg>`;   // our own markup
    b.querySelector('.t').textContent = t;
    b.querySelector('.sub').textContent = sub;
    Object.assign(b.dataset, data);
    b.addEventListener('click', onClick);
    rows.push(b);
  };
  for (const r of requests) {
    let rv;
    try { rv = await W.readEscrowRequest(wallet.id, wallet, r.request); } catch { continue; }
    const e = list.find((x) => x.address === r.escrow);
    if (e && rv.prepared.coins.some((c) => !e.coins.some((k) => k.txid === c.txid && k.vout === c.vout))) continue;   // paid out already
    const from = rv.escrow.people?.[r.from]?.name || 'Someone in the escrow';
    const to = rv.pays.map((x) => { const p = W.personFor(rv.escrow, x.address); return `${fmt(x.amount)} NORTH to ${p ? (p.key === W.myEscrowKey(wallet) ? 'you' : p.name || 'one of the three') : `${x.address.slice(0, 10)}…`}`; }).join(', ');
    row('#i-send', 'Approve a payout?', `${rv.escrow.label || 'Escrow'}: ${to}. Asked by ${from}.`, () => openRequest(r.request), { hRequest: r.id });
  }
  for (const i of invites.filter((x) => !x.escrow)) row('#i-clock', i.label, `Invite: ${i.joined.length} of 2 joined`, openEscrows, { hInvite: i.id });
  for (const j of joins) row('#i-clock', j.label, `Joined: waiting for ${j.inviterName || 'the person who invited you'} to set it up`, openEscrows, { hJoin: j.id });
  for (const x of list.filter((e) => e.total > 0n)) row('#i-book', x.label || 'Escrow', `${fmt(x.total)} NORTH held, 2 of 3 to pay out`, openEscrows, { hEscrow: x.address });
  q('[data-h-escrows]').hidden = !rows.length;
  q('[data-h-escrow-rows]').replaceChildren(...rows);
}

// Opens the Escrow screen with a request ready to check.
async function openRequest(text) {
  await openEscrows();
  q('[data-e-req-in]').value = text;
  q('[data-e-req-read]').click();
  q('[data-e-req-in]').scrollIntoView({ block: 'start' });
}

const copyText = async (text, btn, done) => {
  try { await navigator.clipboard.writeText(text); const was = btn.textContent; btn.textContent = done; setTimeout(() => { btn.textContent = was; }, 1500); }
  catch (e) { error('[data-e-error]', `Couldn't copy (${String(e.message || e)}).`); }
};
q('[data-e-copykey]').addEventListener('click', (e) => copyText(W.myEscrowKey(wallet), e.target, 'Copied'));

async function renderEscrows() {
  const mine = session;
  let list;
  try { list = await W.escrowBalances(wallet.id); } catch (e) { return error('[data-e-error]', `Can't load your escrows right now (${String(e.message || e)}).`); }
  if (mine !== session) return;
  renderWaiting(mine);
  escrowsShown = list;
  q('[data-escrows-empty]').hidden = list.length > 0;
  q('[data-escrows]').replaceChildren(...list.map((x) => {
    const li = document.createElement('li');
    li.dataset.escrow = x.address;
    const kind = Object.assign(document.createElement('span'), { className: 'kind' });
    kind.innerHTML = '<svg class="ic"><use href="#i-book" /></svg>';   // our own markup
    const what = Object.assign(document.createElement('span'), { className: 'what' });
    what.append(Object.assign(document.createElement('span'), { className: 't', textContent: x.label || 'Escrow' }),
      Object.assign(document.createElement('span'), { className: 'when mono', textContent: `${x.address.slice(0, 12)}…${x.address.slice(-6)}` }));
    const amount = Object.assign(document.createElement('span'), { className: 'num', textContent: fmt(x.total) });
    const actions = Object.assign(document.createElement('span'), { className: 'lock-actions' });
    const btn = (text, fn, attr) => { const b = Object.assign(document.createElement('button'), { type: 'button', className: 'btn small', textContent: text }); if (attr) b.dataset[attr] = x.address; b.addEventListener('click', (e) => fn(e.target)); return b; };
    actions.append(
      btn('Copy address', (b) => copyText(x.address, b, 'Copied'), 'eCopyAddr'),
      btn('Copy details', (b) => copyText(W.escrowDetails(x), b, 'Copied'), 'eCopyDetails'),
      ...(x.total > 0n ? [btn('Pay out', () => startPayout(x), 'ePayout')] : []),
    );
    li.append(kind, what, amount, actions);
    const hist = Object.assign(document.createElement('ul'), { className: 'e-history' });
    hist.dataset.eHistory = x.address;
    li.append(hist);
    fillEscrowHistory(x, hist, mine);
    return li;
  }));
}

// Under each escrow: what was paid in and out, with status; a line opens the transaction on the explorer.
async function fillEscrowHistory(x, ul, mine) {
  const list = await W.escrowHistory(wallet.id, x);
  if (mine !== session) return;
  const day = (t) => new Date(t * 1000).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  ul.replaceChildren(...list.slice(0, 6).map((t) => {
    const li = document.createElement('li');
    li.dataset.eTx = t.txid;
    const what = t.delta === null ? 'Payout on its way'
      : t.delta >= 0n ? `Paid in +${fmt(t.delta)}`
        : t.paid !== null && t.paid !== undefined ? `Paid out −${fmt(t.paid)}` : `Paid out −${fmt(-t.delta)} (with the fee)`;
    const left = Object.assign(document.createElement('span'), { textContent: what });
    const right = Object.assign(document.createElement('span'), { textContent: t.pending || !t.confirmations ? 'Pending' : day(t.time) });
    if (t.pending || !t.confirmations) right.className = 'pending';
    li.title = t.to ? `To ${t.to}` : t.txid;
    li.append(left, right);
    li.addEventListener('click', () => chrome.tabs.create({ url: `${explorer}/tx/${t.txid}` }));
    return li;
  }));
}

function startPayout(x) {
  payingFrom = x;
  q('[data-e-pay-name]').textContent = x.label || 'the escrow';
  q('[data-e-to]').value = q('[data-e-amount]').value = '';
  q('[data-e-request-box]').hidden = true;
  error('[data-e-pay-error]');
  // the people who said where they're paid: a tap fills the address
  const people = Object.entries(x.people || {}).filter(([, p]) => p.address);
  q('[data-e-people]').hidden = !people.length;
  q('[data-e-people]').replaceChildren(...people.map(([k, p]) => {
    const b = Object.assign(document.createElement('button'), { type: 'button', className: 'chip', textContent: k === W.myEscrowKey(wallet) ? `${p.name || 'Me'} (you)` : p.name || `Person ${k.slice(0, 6)}…` });
    b.dataset.ePerson = k;
    b.addEventListener('click', () => { q('[data-e-to]').value = p.address; });
    return b;
  }));
  q('[data-e-pay]').hidden = false;
  q('[data-e-to]').focus();
}
q('[data-e-pay-cancel]').addEventListener('click', () => { payingFrom = null; q('[data-e-pay]').hidden = true; });
q('[data-e-max]').addEventListener('click', async () => {
  if (!payingFrom) return;
  try {
    if (!rates) await loadRates();
    const p = await W.prepareEscrowPayout(wallet, payingFrom, q('[data-e-to]').value.trim() || state.receive, 'max', rates.normal);
    q('[data-e-amount]').value = fmt(p.amount);
  } catch (e) { error('[data-e-pay-error]', /funds/i.test(String(e.message)) ? NOT_ENOUGH : String(e.message || e)); }
});
q('[data-e-pay-go]').addEventListener('click', async () => {
  if (!payingFrom) return;
  error('[data-e-pay-error]');
  touchSession();
  try {
    if (!rates) await loadRates();
    const p = await W.prepareEscrowPayout(wallet, payingFrom, q('[data-e-to]').value.trim().toLowerCase(), parseNorth(q('[data-e-amount]').value), rates.normal);
    q('[data-e-request]').value = p.request;
    const pays = `Pays ${fmt(p.amount)} NORTH (fee ${fmt(p.fee)} NORTH)${p.change > 0n ? `; ${fmt(p.change)} NORTH stays in the escrow` : ''}.`;
    q('[data-e-request-sum]').textContent = `${pays} Signed by you. Asking the other two…`;
    q('[data-e-request-box]').hidden = false;
    const who = payingFrom.keys.filter((k) => k !== W.myEscrowKey(wallet)).map((k) => payingFrom.people?.[k]?.name).filter(Boolean);
    try {
      await W.sendRequest(wallet, payingFrom, p.request);
      q('[data-e-request-sum]').textContent = `${pays} Sent to ${who.length === 2 ? who.join(' and ') : 'the other two'} to approve: either can, in their wallet. (You can also copy the request below.)`;
    } catch (err) {
      q('[data-e-request-sum]').textContent = `${pays} Signed by you, but the escrow relay couldn't be reached (${String(err.message || err)}): copy the request below and send it to one of the other two.`;
    }
  } catch (e) { error('[data-e-pay-error]', /funds/i.test(String(e.message)) ? NOT_ENOUGH : String(e.message || e)); }
});
q('[data-e-copyreq]').addEventListener('click', (e) => copyText(q('[data-e-request]').value, e.target, 'Copied'));

q('[data-e-req-read]').addEventListener('click', async () => {
  error('[data-e-req-error]');
  q('[data-e-review]').hidden = q('[data-e-sent]').hidden = true;
  try {
    review = await W.readEscrowRequest(wallet.id, wallet, q('[data-e-req-in]').value);
  } catch (e) { review = null; return error('[data-e-req-error]', String(e.message || e)); }
  const dl = q('[data-e-review-rows]');
  const row = (k, v, mono) => [Object.assign(document.createElement('dt'), { textContent: k }), Object.assign(document.createElement('dd'), { textContent: v, className: mono ? 'mono small' : '' })];
  dl.replaceChildren(
    ...row('Escrow', review.escrow.label || review.escrow.address),
    ...review.pays.flatMap((x) => {
      const p = W.personFor(review.escrow, x.address);
      return [...row('Pays', `${fmt(x.amount)} NORTH`), ...row('To', p ? `${p.key === W.myEscrowKey(wallet) ? 'You' : p.name || 'One of the three'} (${x.address})` : x.address, !p)];
    }),
    ...row('Stays in the escrow', `${fmt(review.change)} NORTH`),
    ...row('Network fee', `${fmt(review.fee)} NORTH`),
  );
  const known = Object.values(review.escrow.people || {}).some((p) => p.address);
  const stranger = known && review.pays.some((x) => !W.personFor(review.escrow, x.address));
  q('[data-e-review-stranger]').hidden = !stranger;
  q('[data-e-review]').hidden = false;
});
q('[data-e-sign]').addEventListener('click', async (e) => {
  if (!review) return;
  const btn = e.target, was = btn.textContent;
  btn.disabled = true;
  btn.textContent = 'Signing and sending…';
  error('[data-e-req-error]');
  try {
    const r = review;
    const id = await W.signAndSendEscrowRequest(wallet, r);
    q('[data-e-review]').hidden = true;
    const dl = q('[data-e-sent-rows]');
    const row = (k, v, mono) => [Object.assign(document.createElement('dt'), { textContent: k }), Object.assign(document.createElement('dd'), { textContent: v, className: mono ? 'mono small' : '' })];
    dl.replaceChildren(
      ...row('From', r.escrow.label || 'the escrow'),
      ...r.pays.flatMap((x) => [...row('Paid', `${fmt(x.amount)} NORTH`), ...row('To', x.address, true)]),
      ...row('Stays in the escrow', `${fmt(r.change)} NORTH`),
      ...row('Network fee', `${fmt(r.fee)} NORTH`),
    );
    q('[data-e-sent-link]').href = `${explorer}/tx/${id}`;
    q('[data-e-sent]').hidden = false;
    q('[data-e-sent]').scrollIntoView({ block: 'nearest' });
    q('[data-e-req-in]').value = '';
    review = null;
    followEscrowPayout(id);
    setTimeout(renderEscrows, 3000);
  } catch (err) {
    error('[data-e-req-error]', payoutRefusal(String(err.message || err)));
  } finally { btn.disabled = false; btn.textContent = was; }
});

// What the network's refusal of a payout means, in words (its codes, like "insufficient fee", aren't for people).
// Anything not listed still says plainly that nothing was sent, with the code at the end for support.
function payoutRefusal(why) {
  if (/missing-inputs|inputs-missingorspent|conflict/i.test(why)) return 'These coins have already been paid out of the escrow, so this request can\'t be sent. Nothing was sent.';
  if (/fee|feerate/i.test(why)) return 'The network wants a higher fee for this payout. Ask the person to make a new request (it picks today\'s fee). Nothing was sent.';
  if (/dust/i.test(why)) return 'One of the amounts is too small for the network to accept. Ask for a new request with a larger amount. Nothing was sent.';
  if (/script-verify|signature|witness/i.test(why)) return 'The network didn\'t accept the signatures on this payout. Ask for a new request. Nothing was sent.';
  if (/not responding|HTTP 5/i.test(why)) return 'The explorer didn\'t answer, so it isn\'t known whether the payout went out. Wait a minute and look at the escrow\'s history before trying again.';
  if (/^[a-z0-9-]+(\s*\(.*\))?$/i.test(why.trim())) return `The network refused this payout (${why.trim()}). Nothing was sent.`;
  return why;
}

// The sent payout's status, until it's confirmed (then the escrow's history shows it from the explorer).
async function followEscrowPayout(id) {
  const mine = session, status = q('[data-e-sent-status]');
  status.textContent = PENDING_STATUS;
  for (let i = 0; i < 90 && mine === session && !q('[data-e-sent]').hidden; i++) {
    await new Promise((r) => setTimeout(r, 10000));
    const s = await W.txStatus(id);
    if (mine !== session) return;
    if (s && s.confirmations > 0) {
      status.textContent = confirmedStatus(s);
      for (const wait of [0, 20000, 30000]) { await new Promise((r) => setTimeout(r, wait)); if (mine === session) renderEscrows(); }
      return;
    }
  }
}

q('[data-e-invite]').addEventListener('submit', async (e) => {
  e.preventDefault();
  error('[data-e-inv-error]');
  touchSession();
  let text;
  try { text = await W.createInvite(wallet.id, wallet, q('[data-e-inv-label]').value, q('[data-e-inv-name]').value); }
  catch (err) { return error('[data-e-inv-error]', String(err.message || err)); }
  q('[data-e-inv-text]').value = text;
  q('[data-e-inv-note]').textContent = `Invite made for “${q('[data-e-inv-label]').value.trim()}”. Send it to the other two (chat or email is fine: it holds no secrets). When both have joined, the escrow appears in all three wallets.`;
  q('[data-e-inv-box]').hidden = false;
  q('[data-e-inv-label]').value = '';
  await renderEscrows();
});
q('[data-e-inv-copy]').addEventListener('click', (e) => copyText(q('[data-e-inv-text]').value, e.target, 'Copied'));

q('[data-e-create]').addEventListener('submit', async (e) => {
  e.preventDefault();
  error('[data-e-create-ok]');
  let x;
  try {
    x = await W.createEscrow(wallet.id, wallet, [q('[data-e-key1]').value, q('[data-e-key2]').value], q('[data-e-label]').value, q('[data-e-inv-name]').value);
  } catch (err) { return error('[data-e-create-error]', String(err.message || err)); }
  error('[data-e-create-error]');
  q('[data-e-key1]').value = q('[data-e-key2]').value = q('[data-e-label]').value = '';
  await renderEscrows();
  error('[data-e-create-ok]', x.relayed
    ? `Created “${x.label || 'Escrow'}”: it's at the top of “Your escrows”, and it's on its way to the other two wallets, where it appears by itself.`
    : `Created “${x.label || 'Escrow'}”: it's at the top of “Your escrows”. Next, Copy details there and send them to the other two, so they can add it.`);
});
q('[data-e-add]').addEventListener('submit', async (e) => {
  e.preventDefault();
  error('[data-e-add-ok]');
  const text = q('[data-e-details]').value;
  if (W.isInvite(text)) {
    let j;
    try { j = await W.joinInvite(wallet.id, wallet, text, q('[data-e-join-name]').value); }
    catch (err) { return error('[data-e-add-error]', String(err.message || err)); }
    error('[data-e-add-error]');
    q('[data-e-details]').value = '';
    await renderEscrows();
    return error('[data-e-add-ok]', `Joined “${j.label}”. When everyone has joined, it appears here and on Activity by itself.`);
  }
  let x;
  try { x = await W.addEscrowFromDetails(wallet.id, wallet, text); }
  catch (err) { return error('[data-e-add-error]', String(err.message || err)); }
  error('[data-e-add-error]');
  q('[data-e-details]').value = '';
  await renderEscrows();
  error('[data-e-add-ok]', `Added “${x.label || 'Escrow'}”: it's at the top of “Your escrows”, and on Activity while it holds coins.`);
});

// ---------------------------------------------------------------- scheduled payment details

let shownScheduled = null;
let cancelPlan = null;

async function showScheduled(rec) {
  shownScheduled = rec;
  cancelPlan = null;
  error('[data-s-error]');
  const c = contacts.find((x) => x.address === rec.to);
  q('[data-s-amount]').textContent = `−${fmt(BigInt(rec.amount))} NORTH`;
  q('[data-s-status]').textContent = 'Waiting: signed, not sent yet';
  q('[data-s-when]').textContent = sendsText(rec.locktime);
  q('[data-s-to]').textContent = c ? `${c.name} · ${rec.to}` : rec.to;
  q('[data-s-fee]').textContent = `${fmt(BigInt(rec.fee))} NORTH (${rec.rate} per vbyte)`;
  q('[data-s-created]').textContent = when(rec.created);
  q('[data-s-cancel-note]').textContent = rec.exported
    ? 'You copied this payment, so it can\'t just be deleted: cancelling moves its coins to a new address of yours now (a normal payment with a small fee), after which the copy can never be sent.'
    : 'It hasn\'t left this extension, so cancelling simply deletes it and its coins are free again. Nothing is sent.';
  q('[data-s-cancel]').textContent = rec.exported ? 'Cancel by moving the coins' : 'Cancel payment';
  q('[data-s-cancel]').disabled = false;
  q('[data-s-actions]').hidden = false;
  show('scheduled');
}

q('[data-s-copy]').addEventListener('click', async () => {
  if (!shownScheduled) return;
  // copy first, and only then count it as copied: a failed copy leaves nothing anyone could send
  try {
    await navigator.clipboard.writeText(shownScheduled.hex);
  } catch (e) {
    return error('[data-s-error]', `Couldn't copy it (${String(e.message || e)}). Try again.`);
  }
  await W.exportScheduled(wallet.id, shownScheduled);
  shownScheduled.exported = true;
  await showScheduled(shownScheduled);
  q('[data-s-status]').textContent = 'Waiting: signed, not sent yet. Copied.';
});

q('[data-s-cancel]').addEventListener('click', async () => {
  if (!shownScheduled) return;
  const btn = q('[data-s-cancel]');
  btn.disabled = true;
  error('[data-s-error]');
  try {
    if (!rates) await loadRates();
    cancelPlan = await W.prepareCancel(wallet.id, shownScheduled, wallet, state, rates.normal);
    if (cancelPlan) {
      const id = await W.send(cancelPlan);
      await W.recordOutgoing(wallet.id, cancelPlan, id, state.change.address, rates.normal);
      await W.cancelled(wallet.id, shownScheduled, id);
    }
    shownScheduled = null;
    show('open');
    reload();
  } catch (e) {
    const m = String(e.message || e);
    error('[data-s-error]', m === 'keys' ? 'Refreshing the wallet first: try again in a moment.' : m === 'funds' ? 'These coins are too small to pay the fee for moving them.' : m);
    btn.disabled = false;
  }
});

// Scheduled payments are sent by the background worker every 2 minutes; when the popup is open and one
// of this wallet's is due, ask for it now. Then refresh, so the balance and Activity show it as sent.
let dueAsked = 0;
async function sendDueNow(mine) {
  const waiting = (await W.scheduled(wallet.id)).filter((r) => r.status === 'waiting');
  if (!waiting.length || Date.now() - dueAsked < 60000) return;
  dueAsked = Date.now();
  let tip;
  try { tip = await W.chainTip(waiting[0].inputs[0].address); } catch { return; }
  if (!waiting.some((r) => (W.isTimeLock(r.locktime) ? Date.now() / 1000 >= r.locktime : tip >= r.locktime))) return;
  await chrome.runtime.sendMessage({ type: 'send-due' }).catch(() => {});
  if (mine === session) { reload(); if (!q('[data-pane="history"]').hidden) loadHistory(); }
}

// ---------------------------------------------------------------- settings

async function renderContacts() {
  await loadContacts();
  q('[data-contacts-empty]').hidden = contacts.length > 0;
  q('[data-contacts-manage]').replaceChildren(...contacts.map((c) => {
    const li = document.createElement('li');
    const info = document.createElement('span');
    info.append(Object.assign(document.createElement('span'), { className: 'cname', textContent: c.name }), Object.assign(document.createElement('span'), { className: 'caddr', textContent: c.address }));
    const del = Object.assign(document.createElement('button'), { type: 'button', className: 'icon', title: `Remove ${c.name}` });
    del.setAttribute('aria-label', `Remove ${c.name}`);
    del.dataset.contactRemove = c.address;
    del.innerHTML = '<svg class="ic"><use href="#i-x" /></svg>';   // our own markup, no user text
    del.addEventListener('click', async () => { await W.removeContact(c.address); renderContacts(); });
    li.append(info, del);
    return li;
  }));
}

// ---- permanent address
async function renderPermanent() {
  permanent = await W.permanentAddress(wallet.id);
  const cur = q('[data-perm-current]');
  cur.textContent = permanent ? `Now: ${permanent}` : '';
  cur.hidden = !permanent;
  q('[data-perm-clear]').hidden = !permanent;
  const sel = q('[data-perm-select]');
  const list = state ? W.walletAddresses(state) : [];
  sel.replaceChildren(
    Object.assign(document.createElement('option'), { value: '', textContent: 'Choose one of this wallet’s addresses' }),
    ...list.map((a) => Object.assign(document.createElement('option'), {
      value: a.address, textContent: `${a.address.slice(0, 12)}…${a.address.slice(-6)} · ${fmt(a.amount)} NORTH${a.address === state.receive ? ' (receive address)' : ''}`,
    })),
  );
  sel.value = list.some((a) => a.address === permanent) ? permanent : '';
  q('[data-perm-input]').value = '';
  error('[data-perm-error]');
}
q('[data-perm-select]').addEventListener('change', () => { q('[data-perm-input]').value = ''; });
q('[data-perm-form]').addEventListener('submit', async (e) => {
  e.preventDefault();
  const typed = q('[data-perm-input]').value.trim();
  const choice = typed || q('[data-perm-select]').value;
  if (!choice) return error('[data-perm-error]', 'Choose or paste one of this wallet’s addresses.');
  try {
    await W.setPermanentAddress(wallet.id, wallet, choice);
  } catch (err) {
    return error('[data-perm-error]', String(err.message || err));
  }
  await renderPermanent();
  reload();
});
q('[data-perm-clear]').addEventListener('click', async () => {
  await W.setPermanentAddress(wallet.id, wallet, '');
  await renderPermanent();
  reload();
});

q('[data-contact-add]').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    await W.saveContact(q('[data-contact-add-name]').value, q('[data-contact-add-address]').value);
  } catch (err) {
    return error('[data-contact-add-error]', String(err.message || err));
  }
  error('[data-contact-add-error]');
  q('[data-contact-add-name]').value = q('[data-contact-add-address]').value = '';
  renderContacts();
});

q('[data-autolock-select]').addEventListener('change', async (e) => {
  await W.setSettings({ autoLockMinutes: Number(e.target.value) });
  await touchSession();   // the new time applies from now
});
q('[data-notify]').addEventListener('change', (e) => W.setSettings({ notify: e.target.checked }));
q('[data-whole]').addEventListener('change', async (e) => {
  await W.setSettings({ wholeAddresses: e.target.checked });
  if (state) state.wholeAddresses = e.target.checked;   // the next payment uses it without a refresh
});

q('[data-cp-form]').addEventListener('submit', async (e) => {
  e.preventDefault();
  q('[data-cp-done]').hidden = true;
  const old = q('[data-cp-old]').value, next = q('[data-cp-new]').value, again = q('[data-cp-new2]').value;
  const problem = W.passwordProblem(next);
  if (problem) return error('[data-cp-error]', problem);
  if (next !== again) return error('[data-cp-error]', "The new passwords don't match.");
  const btn = q('[data-cp-form] button');
  btn.disabled = true;
  try {
    if (!(await W.changePassword(old, next))) return error('[data-cp-error]', 'The current password is wrong.');
  } finally {
    btn.disabled = false;
  }
  error('[data-cp-error]');
  for (const k of ['old', 'new', 'new2']) q(`[data-cp-${k}]`).value = '';
  q('[data-cp-done]').hidden = false;
});

async function resetSettings() {
  const core = wallet?.kind === 'core';
  const settings = await W.getSettings();
  q('[data-autolock-select]').value = String(settings.autoLockMinutes);
  q('[data-notify]').checked = settings.notify;
  q('[data-whole]').checked = settings.wholeAddresses;
  q('[data-sitepay]').checked = settings.sitePayments && await chrome.permissions.contains({ origins: SITE_ORIGINS });
  q('[data-sitepay-note]').hidden = true;
  for (const k of ['old', 'new', 'new2']) q(`[data-cp-${k}]`).value = '';
  error('[data-cp-error]');
  q('[data-cp-done]').hidden = true;
  renderContacts();
  renderPermanent();
  q('[data-settings-for]').textContent = `For ${q('[data-name]').textContent}`;
  q('[data-backup-title]').textContent = core ? 'Private key' : 'Recovery words';
  q('[data-backup-note]').textContent = core
    ? 'This wallet came from TrueNorth Core, so it has no recovery words. Its backup is its private key (the two descriptors below), or your Core wallet file.'
    : 'Your recovery words are the only backup of this wallet.';
  q('[data-show-words]').textContent = core ? 'Show my private key' : 'Show my recovery words';
  q('[data-forget-note]').textContent = core
    ? 'Deletes the wallet from this browser. Your NORTH stays on the blockchain and in your Core wallet; its private key brings it back here.'
    : 'Deletes the wallet from this browser. Your NORTH stays on the blockchain, and your recovery words bring it back here or in any compatible wallet.';
  q('[data-forget-check]').textContent = core ? 'I have my Core wallet or its private key backed up' : 'I have my recovery words written down';
  q('[data-show-pw]').value = '';
  error('[data-show-error]');
  q('[data-show-box]').hidden = false;
  q('[data-shown-words]').hidden = true;
  q('[data-shown-words]').replaceChildren();
  q('[data-shown-key]').hidden = true;
  q('[data-shown-key]').replaceChildren();
  q('[data-save-shown]').hidden = true;
  q('[data-backup-confirm-row]').hidden = true;
  shownSecret = null;
  q('[data-forget-sure]').checked = false;
  q('[data-forget]').disabled = true;
  q('[data-forget-pw]').value = '';
  error('[data-forget-error]');
}

q('[data-show-words]').addEventListener('click', async () => {
  const secret = await W.openVault(q('[data-show-pw]').value, wallet.id);
  if (!secret) return error('[data-show-error]', 'Wrong password.');
  q('[data-show-pw]').value = '';
  error('[data-show-error]');
  q('[data-show-box]').hidden = true;
  shownSecret = secret;
  q('[data-save-shown]').hidden = false;
  q('[data-backup-confirm]').checked = false;
  q('[data-backup-confirm-row]').hidden = false;
  if (secret.kind === 'core') {
    const opened = await W.openWallet(secret);
    const lines = W.coreBackup(opened).map((d) => Object.assign(document.createElement('pre'), { className: 'mono', textContent: d }));
    const note = Object.assign(document.createElement('p'), { className: 'muted small', textContent: 'Anyone with these can spend your NORTH. To import them elsewhere, use importdescriptors (TrueNorth Core) or paste them into this import.' });
    q('[data-shown-key]').replaceChildren(...lines, note);
    q('[data-shown-key]').hidden = false;
  } else {
    q('[data-shown-words]').replaceChildren(...secret.secret.split(' ').map((w) => Object.assign(document.createElement('li'), { textContent: w })));
    q('[data-shown-words]').hidden = false;
  }
});

let shownSecret = null;   // what Settings is showing, for "Save to a file"
q('[data-save-shown]').addEventListener('click', async () => {
  if (!shownSecret) return;
  const name = q('[data-name]').textContent;
  await markBackedUp();   // a saved backup file counts as backed up
  if (shownSecret.kind !== 'core') return saveWordsFile(shownSecret.secret, name);
  saveFile('truenorth-wallet-core-key.txt', [
    `${NAME}: private key of "${name}" (a TrueNorth Core wallet)`,
    `Saved ${new Date().toISOString().slice(0, 10)}`,
    '',
    ...W.coreBackup(await W.openWallet(shownSecret)),
    '',
    'These two descriptors are the wallet\'s private key. Anyone who has them can take its NORTH.',
    'To use them: paste them into this extension\'s "Import a TrueNorth Core wallet", or import them',
    'into TrueNorth Core with importdescriptors. Keep this file offline, not in email or cloud storage.',
  ]);
});

q('[data-backup-confirm]').addEventListener('change', async (e) => { if (e.target.checked) await markBackedUp(); else await W.setBackedUp(wallet.id, false); });

q('[data-forget-sure]').addEventListener('change', (e) => { q('[data-forget]').disabled = !e.target.checked; });
q('[data-forget]').addEventListener('click', async () => {
  // the password, not just the checkbox: an unlocked wallet left open shouldn't be removable by anyone at the screen
  const btn = q('[data-forget]');
  btn.disabled = true;
  const ok = await W.openVault(q('[data-forget-pw]').value, wallet.id);
  q('[data-forget-pw]').value = '';
  btn.disabled = !q('[data-forget-sure]').checked;
  if (!ok) return error('[data-forget-error]', 'Wrong password.');
  error('[data-forget-error]');
  const gone = wallet.id;
  const next = await W.removeWallet(gone);
  await removeFromSession(gone);
  closeWallet();
  if (next) return open(next);   // the other wallets stay unlocked
  await lockNow();
  show('welcome');
});

// ---------------------------------------------------------------- start

// The wallets locked -- the auto-lock alarm, or Lock in another of the extension's pages -- while this page
// is open (the wallet in a tab stays open for hours): start the page over, which drops every key, recovery
// word and payment it holds in memory and shows the locked screen.
onLock(() => location.reload());

async function start() {
  document.title = NAME;
  q('.brand-title').textContent = NAME;
  q('[data-net]').hidden = !REGTEST;
  for (const el of document.querySelectorAll('[data-autolock]')) el.textContent = String(AUTO_LOCK_MINUTES);
  if (new URLSearchParams(location.search).has('full')) document.body.classList.add('full');
  // opening the wallet counts as seeing any "NORTH arrived" notifications
  chrome.action.setBadgeText({ text: '' });
  mutate('unseen', () => 0);
  q('[data-version]').textContent = `${NAME} ${chrome.runtime.getManifest().version}`;
  loadServer();
  if (!(await W.hasVault())) return (await resumeDraft()) || show('welcome');
  if (!(await sessionSecrets())) return (await resumeDraft()) || show('locked');
  try {
    await open((await W.listWallets()).active);   // still unlocked from a moment ago
    await resumeDraft();   // adding a wallet when the popup closed
  } catch {
    await lockNow();
    show('locked');
  }
}
start();

// ---- server: tnexplore.com, or another running the TrueNorth explorer

q('[data-server-save]').addEventListener('click', () => {
  error('[data-server-error]');
  q('[data-server-done]').hidden = true;
  let origin;
  try { origin = serverOrigin(q('[data-server]').value); } catch (e) { return error('[data-server-error]', e.message); }
  // asked straight from the click: Chrome only shows its permission prompt for a user action
  chrome.permissions.request({ origins: [`${origin}/*`] }).then(async (granted) => {
    if (!granted) return error('[data-server-error]', 'The extension needs permission to reach that server.');
    try {
      const res = await fetch(`${origin}/api/v1/wallet/fees`, { cache: 'no-store', signal: AbortSignal.timeout(15000) });
      const f = await res.json();
      if (!res.ok || f.normal === undefined) throw new Error();
    } catch {
      if (origin !== new URL(DEFAULT_SERVER).origin) chrome.permissions.remove({ origins: [`${origin}/*`] }).catch(() => {});
      return error('[data-server-error]', 'That server doesn\'t answer like a TrueNorth explorer. Check the address.');
    }
    await useServer(origin === new URL(DEFAULT_SERVER).origin ? '' : origin);
  }, (e) => error('[data-server-error]', String(e.message || e)));
});

q('[data-server-reset]').addEventListener('click', () => useServer(''));

async function useServer(origin) {
  const old = (await W.getSettings()).server;
  await W.setSettings({ server: origin });
  if (old && old !== origin) chrome.permissions.remove({ origins: [`${old}/*`] }).catch(() => {});
  q('[data-server]').value = '';
  await loadServer();
  q('[data-server-done]').textContent = `Now using ${new URL(explorer).host}.`;
  q('[data-server-done]').hidden = false;
  if (wallet) reload();
}

// ---- website payments: opt-in, with Chrome's permission

const sitePayNote = (text) => { q('[data-sitepay-note]').textContent = text; q('[data-sitepay-note]').hidden = !text; };
q('[data-sitepay]').addEventListener('change', (e) => {
  const box = e.target;
  sitePayNote('');
  if (box.checked) {
    // asked straight from the click: Chrome only shows its permission prompt for a user action
    chrome.permissions.request({ origins: SITE_ORIGINS }).then(async (granted) => {
      if (!granted) { box.checked = false; return sitePayNote('Website payments stay off: Chrome\'s access wasn\'t granted.'); }
      await W.setSettings({ sitePayments: true });
      await chrome.runtime.sendMessage({ type: 'site-payments' }).catch(() => {});
      sitePayNote('On. Reload any open shop page for its Pay with NORTH button to reach the wallet.');
    }, () => { box.checked = false; });
  } else {
    (async () => {
      await W.setSettings({ sitePayments: false });
      await chrome.runtime.sendMessage({ type: 'site-payments' }).catch(() => {});
      await chrome.permissions.remove({ origins: SITE_ORIGINS }).catch(() => {});
      // a server chosen in Settings may have been reachable only through that access
      const { server } = await W.getSettings();
      if (server && !(await chrome.permissions.contains({ origins: [`${server}/*`] }))) {
        await useServer('');
        return sitePayNote(`Off. ${new URL(server).host} was reachable only through the website access, so balances come from the default server again; choose it under Server to allow it on its own.`);
      }
      sitePayNote('Off. No script of the extension runs on websites now.');
    })();
  }
});
