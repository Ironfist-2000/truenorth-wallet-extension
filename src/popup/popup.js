// The toolbar popup: create or restore a wallet, unlock it, receive, send and see transactions.
import encodeQR from '@paulmillr/qr';
import { newWords, normalizeWords, wordsAreValid } from '../lib/northkeys.js';
import { formatNorth, parseNorth } from '../lib/northtx.js';
import * as W from '../lib/wallet.js';
import { masterKeyFromCore } from '../lib/coreimport.js';
import { startSession, sessionSecret, touchSession, lockNow } from '../session.js';
import { NAME, REGTEST, NET, EXPLORER, AUTO_LOCK_MINUTES } from '../config.js';

const q = (sel) => document.querySelector(sel);
const fmt = (m) => formatNorth(m);
const NOT_ENOUGH = 'Not enough NORTH for this amount plus the network fee.';

let wallet = null;        // { words, master, keys } while open
let state = null;         // the last refresh
let plan = null;          // the payment under review
let sendAll = false;      // the amount came from Max
let pendingWords = null;  // new words being written down and checked (create)
let pending = null;       // { kind, secret } waiting for a password (create / restore / Core import)
let checkAt = [];         // which words the check asks for
let session = 0;          // bumped on open/lock, so slow work never paints a closed wallet

// ---------------------------------------------------------------- views

function show(name) {
  for (const el of document.querySelectorAll('[data-view]')) el.hidden = el.dataset.view !== name;
  for (const el of document.querySelectorAll('[data-when-open]')) el.hidden = !wallet;
  if (name === 'settings') resetSettings();
  const first = q(`[data-view="${name}"] input, [data-view="${name}"] textarea`);
  if (first) first.focus();
}

function error(sel, text) {
  const el = q(sel);
  el.textContent = text || '';
  el.hidden = !text;
}

// "welcome" offers to create a wallet, which would replace a saved one: with a wallet saved,
// going back means the unlock screen instead.
async function back() {
  show(wallet ? 'open' : (await W.hasVault()) ? 'locked' : 'welcome');
}

for (const b of document.querySelectorAll('[data-to]')) {
  b.addEventListener('click', () => (b.dataset.to === 'welcome' ? back() : show(b.dataset.to)));
}

// ---------------------------------------------------------------- create, check, restore

for (const b of document.querySelectorAll('[data-to="create"]')) {   // "Create" and "Show the words again"
  b.addEventListener('click', () => {
    if (!pendingWords) pendingWords = newWords();
    q('[data-create-words]').replaceChildren(...pendingWords.split(' ').map((w) => Object.assign(document.createElement('li'), { textContent: w })));
  });
}
for (const b of document.querySelectorAll('[data-to="welcome"]')) b.addEventListener('click', () => { pendingWords = null; });
for (const b of document.querySelectorAll('[data-to="restore"]')) {   // from welcome and from the unlock screen
  b.addEventListener('click', async () => { q('[data-restore-replaces]').hidden = !(await W.hasVault()); });
}
for (const b of document.querySelectorAll('[data-to="core"]')) {
  b.addEventListener('click', async () => {
    q('[data-core-text]').value = '';
    error('[data-core-error]');
    q('[data-core-replaces]').hidden = !(await W.hasVault());
  });
}

q('[data-create-written]').addEventListener('click', () => {
  // ask for 4 of the 12, in order, so a skipped or misordered paper copy is caught
  const all = [...Array(12).keys()];
  checkAt = [];
  while (checkAt.length < 4) checkAt.push(all.splice(crypto.getRandomValues(new Uint32Array(1))[0] % all.length, 1)[0]);
  checkAt.sort((a, b) => a - b);
  q('[data-check-inputs]').replaceChildren(...checkAt.map((i) => {
    const label = document.createElement('label');
    label.textContent = `Word ${i + 1}`;
    const input = Object.assign(document.createElement('input'), { type: 'text', autocomplete: 'off', spellcheck: false, autocapitalize: 'off' });
    input.dataset.index = String(i);
    label.append(input);
    return label;
  }));
  error('[data-check-error]');
  show('check');
});

q('[data-check]').addEventListener('click', () => {
  const words = pendingWords.split(' ');
  const ok = [...document.querySelectorAll('[data-check-inputs] input')].every((i) => i.value.trim().toLowerCase() === words[Number(i.dataset.index)]);
  if (!ok) return error('[data-check-error]', "That doesn't match. Check your paper copy.");
  pending = { kind: 'words', secret: pendingWords };
  choosePassword();
});

q('[data-restore]').addEventListener('click', () => {
  const words = normalizeWords(q('[data-restore-words]').value);
  if (!wordsAreValid(words)) return error('[data-restore-error]', "These aren't 12 valid recovery words. Check the spelling and order.");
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
  pending = { kind: 'core', secret: key };
  choosePassword();
});

function choosePassword() {
  q('[data-pw]').value = q('[data-pw2]').value = '';
  error('[data-pw-error]');
  show('password');
}

q('[data-save]').addEventListener('click', async () => {
  const pw = q('[data-pw]').value, pw2 = q('[data-pw2]').value;
  if (pw.length < 8) return error('[data-pw-error]', 'Use at least 8 characters.');
  if (pw !== pw2) return error('[data-pw-error]', "The passwords don't match.");
  const btn = q('[data-save]');
  btn.disabled = true;
  try {
    await W.saveVault(pending, pw);   // replaces any earlier wallet (restore after a forgotten password)
    const secret = pending;
    pending = pendingWords = null;
    q('[data-pw]').value = q('[data-pw2]').value = '';
    await open(secret);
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
    const secret = await W.openVault(q('[data-unlock-pw]').value);
    if (!secret) return error('[data-unlock-error]', 'Wrong password.');
    q('[data-unlock-pw]').value = '';
    await open(secret);
  } finally {
    btn.disabled = false;
  }
});

q('[data-lock]').addEventListener('click', async () => {
  await lockNow();
  closeWallet();
  show('locked');
});

function closeWallet() {
  wallet = state = plan = null;
  session++;
  q('[data-address]').textContent = '';
  q('[data-qr]').replaceChildren();
  q('[data-spendable]').textContent = '–';
  q('[data-pending]').textContent = '';
  q('[data-history]').replaceChildren();
  q('[data-shown-words]').replaceChildren();
  q('[data-shown-key]').replaceChildren();
  resetSend();
}

// While the wallet is open, refresh every 30 seconds (the explorer's index catches up that often),
// so the balance and list update while the popup is in view.
setInterval(() => { if (wallet && !document.hidden) reload(); }, 30000);

async function open(secret) {
  wallet = await W.openWallet(secret);
  session++;
  await startSession({ kind: wallet.kind, secret: wallet.secret });
  show('open');
  tab('receive');
  await reload();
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
    state = s;
  } catch (e) {
    if (mine === session) q('[data-pending]').textContent = String(e.message || e);
    return;
  }
  const b = state.balance;
  q('[data-spendable]').textContent = fmt(b.spendable);
  const parts = [];
  if (b.maturing > 0n) parts.push(`${fmt(b.maturing)} maturing (mined coins need 100 blocks)`);
  if (b.sending > 0n) parts.push(`${fmt(b.sending)} on its way out`);
  q('[data-pending]').textContent = parts.join(' · ');
  q('[data-indexing]').hidden = !state.indexing;
  if (q('[data-address]').textContent !== state.receive) {
    q('[data-address]').textContent = state.receive;
    q('[data-qr]').innerHTML = encodeQR(state.receive.toUpperCase(), 'svg');   // our own SVG; upper case is a denser bech32 QR
  }
  if (!q('[data-pane="history"]').hidden) loadHistory();
}

q('[data-copy]').addEventListener('click', async () => {
  if (!state) return;
  try { await navigator.clipboard.writeText(state.receive); } catch { return; }
  q('[data-copy-icon]').toggleAttribute('hidden', true);
  q('[data-copied-icon]').toggleAttribute('hidden', false);
  setTimeout(() => {
    q('[data-copy-icon]').toggleAttribute('hidden', false);
    q('[data-copied-icon]').toggleAttribute('hidden', true);
  }, 1500);
});

// ---------------------------------------------------------------- tabs

function tab(name) {
  for (const b of document.querySelectorAll('[data-tab]')) b.setAttribute('aria-selected', String(b.dataset.tab === name));
  for (const p of document.querySelectorAll('[data-pane]')) p.hidden = p.dataset.pane !== name;
  if (name === 'history' && wallet) reload();   // re-scan first: reload() then builds the list with any new change address
}
for (const b of document.querySelectorAll('[data-tab]')) b.addEventListener('click', () => { tab(b.dataset.tab); touchSession(); });

// ---------------------------------------------------------------- send

function resetSend() {
  plan = null;
  sendAll = false;
  q('[data-to-address]').value = q('[data-amount]').value = '';
  error('[data-send-error]');
  error('[data-confirm-error]');
  q('[data-send-form]').hidden = false;
  q('[data-review-box]').hidden = true;
  q('[data-sent]').hidden = true;
}

q('[data-max]').addEventListener('click', async () => {
  if (!state) return;
  error('[data-send-error]');
  const to = q('[data-to-address]').value.trim();
  try {
    const rate = await W.feeRate();
    const p = W.preparePayment(state, to || state.receive, 'max', rate);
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
    amount = sendAll ? 'max' : parseNorth(q('[data-amount]').value);
    plan = W.preparePayment(state, to, amount, await W.feeRate());
  } catch (e) {
    const msg = String(e.message || e);
    return error('[data-send-error]', /enough|funds/i.test(msg) ? NOT_ENOUGH : msg);
  }
  const sent = plan.tx.outputs[0].amount;
  if (sendAll) q('[data-amount]').value = fmt(sent);
  q('[data-r-to]').textContent = to;
  q('[data-r-amount]').textContent = `${fmt(sent)} NORTH`;
  q('[data-r-fee]').textContent = `${fmt(plan.fee)} NORTH`;
  q('[data-r-total]').textContent = `${fmt(sent + plan.fee)} NORTH`;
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
    plan = null;
    q('[data-review-box]').hidden = true;
    q('[data-sent]').hidden = false;
    const link = q('[data-sent-link]');
    link.href = `${EXPLORER}/tx/${id}`;
    link.textContent = `${id.slice(0, 16)}…`;
    follow(id);
    reload();
  } catch (e) {
    error('[data-confirm-error]', String(e.message || e));
  } finally {
    btn.disabled = false;
  }
});

q('[data-send-another]').addEventListener('click', resetSend);

// Shows the payment's confirmations until it has one, then refreshes the balance.
async function follow(id) {
  const mine = session;
  const status = q('[data-sent-status]');
  status.textContent = 'Waiting for the next block (about 2 minutes)…';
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
    return;
  }
  if (mine !== session) return;
  q('[data-history-empty]').hidden = list.length > 0;
  q('[data-history]').replaceChildren(...list.map((t) => {
    const tr = document.createElement('tr');
    const when = document.createElement('td');
    when.textContent = new Date(t.time * 1000).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
    const what = document.createElement('td');
    const a = Object.assign(document.createElement('a'), { href: `${EXPLORER}/tx/${t.txid}`, target: '_blank', rel: 'noopener' });
    a.textContent = t.coinbase ? 'Mined' : t.delta >= 0n ? 'Received' : 'Sent';
    what.append(a);
    const amount = document.createElement('td');
    amount.className = 'num';
    amount.textContent = `${t.delta >= 0n ? '+' : '−'}${fmt(t.delta >= 0n ? t.delta : -t.delta)}`;
    tr.append(when, what, amount);
    return tr;
  }));
}

// ---------------------------------------------------------------- settings

function resetSettings() {
  const core = wallet?.kind === 'core';
  q('[data-backup-title]').textContent = core ? 'Private key' : 'Recovery words';
  q('[data-backup-note]').textContent = core
    ? 'This wallet came from TrueNorth Core, so it has no recovery words. Its backup is its private key (the two descriptors below), or your Core wallet file.'
    : 'Your 12 words are the only backup of this wallet.';
  q('[data-show-words]').textContent = core ? 'Show my private key' : 'Show my recovery words';
  q('[data-forget-note]').textContent = core
    ? 'Deletes the wallet from this browser. Your NORTH stays on the blockchain and in your Core wallet; its private key brings it back here.'
    : 'Deletes the wallet from this browser. Your NORTH stays on the blockchain, and your 12 words bring it back here or in any compatible wallet.';
  q('[data-forget-check]').textContent = core ? 'I have my Core wallet or its private key backed up' : 'I have my 12 words written down';
  q('[data-show-pw]').value = '';
  error('[data-show-error]');
  q('[data-show-box]').hidden = false;
  q('[data-shown-words]').hidden = true;
  q('[data-shown-words]').replaceChildren();
  q('[data-shown-key]').hidden = true;
  q('[data-shown-key]').replaceChildren();
  q('[data-forget-sure]').checked = false;
  q('[data-forget]').disabled = true;
}

q('[data-show-words]').addEventListener('click', async () => {
  const secret = await W.openVault(q('[data-show-pw]').value);
  if (!secret) return error('[data-show-error]', 'Wrong password.');
  q('[data-show-pw]').value = '';
  error('[data-show-error]');
  q('[data-show-box]').hidden = true;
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

q('[data-forget-sure]').addEventListener('change', (e) => { q('[data-forget]').disabled = !e.target.checked; });
q('[data-forget]').addEventListener('click', async () => {
  await lockNow();
  await W.deleteVault();
  closeWallet();
  show('welcome');
});

// ---------------------------------------------------------------- start

async function start() {
  document.title = NAME;
  q('[data-name]').textContent = NAME;
  q('[data-net]').hidden = !REGTEST;
  q('[data-autolock]').textContent = String(AUTO_LOCK_MINUTES);
  q('[data-version]').textContent = `${NAME} ${chrome.runtime.getManifest().version}`;
  if (!(await W.hasVault())) return show('welcome');
  const secret = await sessionSecret();
  if (!secret) return show('locked');
  try {
    await open(secret);   // still unlocked from a moment ago
  } catch {
    await lockNow();
    show('locked');
  }
}
start();
