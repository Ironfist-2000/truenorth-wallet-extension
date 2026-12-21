// The approval window for a payment request from a web page (opened by background.js). Shows which
// site asks and what for, unlocks the wallet if needed, and pays only when the user clicks Pay. The
// answer goes straight back to the requesting tab; closing the window counts as a refusal.
import { formatNorth, parseNorth } from '../lib/northtx.js';
import { parsePaymentUri } from '../lib/payuri.js';
import * as W from '../lib/wallet.js';
import { startSession, sessionSecrets, touchSession, onLock } from '../session.js';
import { NAME, REGTEST, NET } from '../config.js';
import { serverUrl } from '../lib/server.js';

const q = (sel) => document.querySelector(sel);
const fmt = (m) => formatNorth(m);
const key = `req:${location.hash.slice(1)}`;
const NOT_ENOUGH = 'Not enough NORTH for this amount plus the network fee.';
const haveText = () => `${fmt(state.balance.spendable)} NORTH`;

let req = null, request = null, wallet = null, state = null, plan = null, rate = null;

function step(name, on = true) {
  q(`[data-step="${name}"]`).hidden = !on;
  if (name === 'review') q('[data-pay]').hidden = !on;   // Pay sits in the footer, beside Reject
}
function error(sel, text) { const el = q(sel); el.textContent = text || ''; el.hidden = !text; }

// Sends the answer to the page, forgets the request, and closes the window (after `delay` ms).
async function finish(answer, delay = 0) {
  if (!req) return window.close();
  await chrome.storage.session.remove(key);   // answered: closing the window no longer counts as a refusal
  // to the document that asked: if the frame has since moved to another page, the answer is dropped
  await chrome.tabs.sendMessage(req.tabId, { type: 'payment-answer', id: req.id, ...answer }, req.documentId ? { documentId: req.documentId } : { frameId: req.frameId }).catch(() => {});
  req = null;
  setTimeout(() => window.close(), delay);
}

q('[data-reject]').addEventListener('click', () => finish({ error: { code: 4001, message: 'The user declined the payment.' } }));

async function start() {
  q('[data-name]').textContent = NAME;
  q('[data-net]').hidden = !REGTEST;
  ({ [key]: req } = await chrome.storage.session.get(key));
  if (!req) return window.close();
  const site = new URL(req.origin);
  q('[data-origin]').textContent = site.host;
  q('[data-avatar]').textContent = site.hostname.replace(/^www\./, '').charAt(0) || '?';
  q('[data-insecure]').hidden = site.protocol === 'https:' || ['localhost', '127.0.0.1'].includes(site.hostname);
  if (req.topOrigin && req.topOrigin !== req.origin) {   // e.g. an ad or widget inside another site's page
    let host = req.topOrigin;
    try { host = new URL(req.topOrigin).host; } catch { /* 'unknown' */ }
    q('[data-in-frame]').textContent = host === 'unknown'
      ? 'This request comes from a frame inside another page. Only pay if you expected it.'
      : `This request comes from a frame inside ${host}, not from ${host} itself. Only pay if you expected it.`;
    q('[data-in-frame]').hidden = false;
  }
  try {
    request = parsePaymentUri(req.uri, NET);
  } catch (e) {
    q('.request').hidden = true;
    error('[data-bad]', `This request can't be paid: ${e.message}`);
    q('[data-reject]').textContent = 'Close';
    return;
  }
  // the requester is always the site as Chrome reports it; label and message come from the site: text
  // only, and quoted, so a label like "Amazon" can't pass for who is asking
  const who = site.host;
  q('[data-asks]').textContent = request.amount !== null ? `${who} asks for ${fmt(request.amount)} NORTH` : `${who} asks for a payment (you choose the amount)`;
  q('[data-label]').textContent = request.label ? `Label: “${request.label}”` : '';
  q('[data-label]').hidden = !request.label;
  q('[data-message]').textContent = request.message || '';
  q('[data-message]').hidden = !request.message;
  q('[data-address]').textContent = request.address;

  if (!(await W.hasVault())) return step('nowallet');
  if (await sessionSecrets()) return chooseWallet();
  step('unlock');
  q('[data-pw]').focus();
}

q('[data-step="unlock"]').addEventListener('submit', async (e) => {
  e.preventDefault();
  const btn = q('[data-unlock]');
  btn.disabled = true;
  error('[data-pw-error]');
  try {
    const all = await W.unlockAll(q('[data-pw]').value);
    if (!all) return error('[data-pw-error]', 'Wrong password.');
    q('[data-pw]').value = '';
    await startSession(all);
    step('unlock', false);
    await chooseWallet();
  } finally {
    btn.disabled = false;
  }
});

// Fills "Pay from" with the user's wallets (the active one first chosen) and opens that one.
async function chooseWallet() {
  const { list, active } = await W.listWallets();
  const select = q('[data-from]');
  select.replaceChildren(...list.map((w) => Object.assign(document.createElement('option'), { value: w.id, textContent: w.name, selected: w.id === active })));
  select.closest('label').hidden = list.length < 2;   // nothing to choose with one wallet
  await open(select.value);
}

q('[data-from]').addEventListener('change', async (e) => {
  plan = state = null;
  q('[data-pay]').disabled = true;
  q('[data-totals]').hidden = true;
  q('[data-loading]').hidden = false;
  error('[data-pay-error]');
  await open(e.target.value);
});

let opening = 0;      // bumped per open, so a slow refresh of the previous wallet can't land after a switch
let recheckTimer = null;
async function open(id) {
  const mine = ++opening;
  const all = await sessionSecrets();
  if (!all?.[id]) return step('unlock');
  const secret = all[id];
  wallet = await W.openWallet(secret);
  await touchSession();
  step('review');
  q('[data-amount-row]').hidden = request.amount !== null;
  let fresh;
  try {
    fresh = await Promise.all([W.refresh(wallet), W.feeRate()]);
  } catch (e) {
    if (mine !== opening) return;
    q('[data-loading]').hidden = true;
    return error('[data-pay-error]', String(e.message || e));
  }
  if (mine !== opening) return;
  [state, rate] = fresh;
  q('[data-loading]').hidden = true;
  q('[data-r-have]').textContent = haveText();
  if (request.amount !== null) prepare(request.amount);
  else q('[data-amount]').focus();
  // NORTH received moments ago may not be indexed yet: while Pay can't go ahead, look again
  recheckTimer ??= setInterval(recheck, 15000);
}

async function recheck() {
  if (plan || !state || q('[data-step="review"]').hidden || q('[data-pay]').textContent !== 'Pay') return;
  try {
    state = await W.refresh(wallet);
  } catch {
    return;
  }
  q('[data-r-have]').textContent = haveText();
  const typed = q('[data-amount]').value.trim();
  if (request.amount !== null) prepare(request.amount);
  else if (typed) { try { prepare(parseNorth(typed)); } catch { /* still typing */ } }
}

// Pay only works once this window has been in front for a second, and again a second after any
// switch away: so a click aimed at the page (a double-click, say) can't land on Pay as the window
// opens over it.
let armed = false, armTimer = null;
function updatePay() { q('[data-pay]').disabled = !(plan && armed); }
function arm() {
  clearTimeout(armTimer);
  armed = false;
  updatePay();
  armTimer = setTimeout(() => { armed = true; updatePay(); }, 1000);
}
function disarm() { clearTimeout(armTimer); armed = false; updatePay(); }
window.addEventListener('focus', arm);
window.addEventListener('blur', disarm);
document.addEventListener('visibilitychange', () => (document.hidden ? disarm() : arm()));
arm();

function prepare(amount) {
  plan = null;
  q('[data-pay]').disabled = true;
  error('[data-pay-error]');
  try {
    plan = W.preparePayment(state, request.address, amount, rate);
  } catch (e) {
    q('[data-totals]').hidden = false;
    q('[data-r-amount]').textContent = `${fmt(amount)} NORTH`;
    q('[data-r-fee]').textContent = q('[data-r-total]').textContent = '–';
    const msg = String(e.message || e);
    return error('[data-pay-error]', /enough|funds/i.test(msg) ? NOT_ENOUGH : msg);
  }
  const sent = plan.tx.outputs[0].amount;
  q('[data-totals]').hidden = false;
  q('[data-r-amount]').textContent = `${fmt(sent)} NORTH`;
  q('[data-r-fee]').textContent = `${fmt(plan.fee)} NORTH`;
  q('[data-fee-warn]').hidden = !W.isLargeFee(plan.fee, sent);
  q('[data-r-total]').textContent = `${fmt(sent + plan.fee)} NORTH`;
  updatePay();
}

q('[data-amount]').addEventListener('input', () => {
  if (!state) return;
  let amount;
  try {
    amount = parseNorth(q('[data-amount]').value);
  } catch (e) {
    plan = null;
    q('[data-pay]').disabled = true;
    q('[data-totals]').hidden = true;
    return error('[data-pay-error]', q('[data-amount]').value.trim() ? String(e.message) : '');
  }
  prepare(amount);
});

q('[data-pay]').addEventListener('click', async () => {
  if (!plan || !armed) return;
  const btn = q('[data-pay]');
  btn.disabled = true;
  q('[data-reject]').disabled = true;
  q('[data-from]').disabled = true;   // the payment is recorded under the wallet chosen now
  error('[data-pay-error]');
  try {
    const txid = await W.send(plan);
    // recorded like a payment from the popup: Activity shows it as pending, and it can be sped up
    await W.recordOutgoing(q('[data-from]').value, plan, txid, request.address, rate);
    plan = null;
    step('review', false);
    step('done');
    q('[data-reject]').hidden = true;
    const link = q('[data-tx-link]');
    link.href = `${await serverUrl()}/tx/${txid}`;
    link.textContent = `${txid.slice(0, 16)}…`;
    await finish({ result: { txid } }, 2500);
  } catch (e) {
    error('[data-pay-error]', String(e.message || e));
    q('[data-reject]').disabled = false;
    q('[data-from]').disabled = false;
    if (/spent a moment ago/.test(String(e.message))) {
      plan = null;   // recheck() refreshes the coins and prepares the payment again
      setTimeout(recheck, 5000);
    } else {
      updatePay();   // after a failed send, Pay comes back only if still armed
    }
  }
});

// The wallets locked (auto-lock, or Lock in the wallet) while this window is open: forget the keys and
// start over, which asks for the password again. The request itself stays open.
onLock(() => { wallet = state = plan = null; location.reload(); });

start();
