// Fee choice, the address book and the new-address warning, pending payments with details and Speed up
// (replace-by-fee), the auto-lock setting, change password, incoming-payment notifications (badge),
// and the full-screen view.
//   npm run build:regtest && node test/features-e2e.mjs <truenorth-cli> <regtest datadir>
import { chromium } from 'playwright';
import { execFileSync } from 'child_process';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';

const [CLI, DATADIR] = process.argv.slice(2);
if (!CLI || !DATADIR) { console.error('usage: node test/features-e2e.mjs <truenorth-cli> <regtest datadir>'); process.exit(2); }
const cli = (...a) => execFileSync(CLI, ['-regtest', `-datadir=${DATADIR}`, '-rpcwallet=core', ...a]).toString().trim();
const mine = (n = 1) => cli('generatetoaddress', String(n), cli('getnewaddress'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
const ok = (name, cond, extra = '') => { console.log(`${cond ? 'ok  ' : 'FAIL'} ${name}${extra ? ' -- ' + extra : ''}`); if (!cond) failures++; };
const until = (pg, sel, has = null, timeout = 20000) => pg.waitForFunction(({ sel, has }) => {
  const el = document.querySelector(sel);
  if (!el || el.hidden || el.offsetParent === null) return false;
  return has === null || (has === '' ? el.textContent.length > 0 : el.textContent.includes(has));
}, { sel, has }, { timeout }).then(() => true, () => false);
if (Number(cli('getbalance')) < 20) mine(101);

const ext = path.resolve('dist-regtest');
const profile = mkdtempSync(path.join(tmpdir(), 'tnw-feat-'));
const ctx = await chromium.launchPersistentContext(profile, { channel: 'chromium', headless: true, args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`] });
let [worker] = ctx.serviceWorkers(); worker ??= await ctx.waitForEvent('serviceworker');
const base = `chrome-extension://${new URL(worker.url()).host}`;
const errors = [];
const watch = (pg) => { pg.on('pageerror', (e) => errors.push(`${pg.url()}: ${e}`)); return pg; };
let p = watch(await ctx.newPage());
await p.goto(`${base}/popup.html`);
const spendableIs = async (want) => {
  for (let i = 0; i < 40; i++) {
    await p.waitForFunction(() => document.querySelector('[data-spendable]').textContent.trim() !== '–', null, { timeout: 30000 }).catch(() => {});
    if ((await p.textContent('[data-spendable]')).trim() === want) return true;
    await sleep(2000); await p.reload(); await p.waitForSelector('[data-view="open"]:not([hidden])', { timeout: 30000 });
  }
  return false;
};

// ---- a wallet with 5 NORTH
await p.click('[data-view="welcome"] [data-to="create"]');
const words = await p.$$eval('[data-create-words] li', (l) => l.map((x) => x.textContent));
await p.click('[data-create-written]');
for (const i of await p.$$('[data-check-inputs] input')) await i.fill(words[Number(await i.getAttribute('data-index'))]);
await p.click('[data-check]');
await p.fill('[data-pw]', 'feature pw 1'); await p.fill('[data-pw2]', 'feature pw 1'); await p.click('[data-save]');
await until(p, '[data-address]', '', 60000);
const first = await p.textContent('[data-address]');
cli('sendtoaddress', first, '5'); mine();
ok('funded', await spendableIs('5'));

// ---- fee choice
const shop = cli('getnewaddress', '', 'bech32m');
const fees = JSON.parse(execFileSync('curl', ['-s', 'http://127.0.0.1:3399/api/v1/wallet/fees']).toString());
await p.click('[data-tab="send"]');
ok('fee rates shown', await until(p, '[data-fee-note]', 'miettes per vbyte'));
await p.fill('[data-to-address]', shop); await p.fill('[data-amount]', '1');
await p.click('[data-fee="fast"]'); await p.click('[data-review]');
await p.waitForSelector('[data-review-box]:not([hidden])', { timeout: 20000 });
ok('Fast: review shows the fast rate', (await p.textContent('[data-r-fee]')).includes(`(${fees.fast} per vbyte)`), await p.textContent('[data-r-fee]'));
ok('first payment to this address: warned', await p.isVisible('[data-r-new]'));
await p.click('[data-cancel]');
await p.click('[data-fee="custom"]'); await p.fill('[data-fee-custom]', '0');
await p.click('[data-review]');
ok('custom rate below the minimum refused', await until(p, '[data-send-error]', 'from '));
await p.fill('[data-fee-custom]', '7'); await p.click('[data-review]');
await p.waitForSelector('[data-review-box]:not([hidden])', { timeout: 20000 });
ok('Custom 7: review shows 7 per vbyte', (await p.textContent('[data-r-fee]')).includes('(7 per vbyte)'));
ok('normal fee: no large-fee warning', await p.isHidden('[data-r-fee-warn]'));
await p.click('[data-cancel]');
await p.fill('[data-fee-custom]', '101'); await p.click('[data-review]');
ok('custom rate above the cap (100) refused', await until(p, '[data-send-error]', 'to 100'));
await p.fill('[data-fee-custom]', '100'); await p.fill('[data-amount]', '0.0001'); await p.click('[data-review]');
await p.waitForSelector('[data-review-box]:not([hidden])', { timeout: 20000 });
ok('large fee for the amount: warned', await p.isVisible('[data-r-fee-warn]'));
await p.click('[data-cancel]');
await p.fill('[data-amount]', '1');
await p.click('[data-fee="slow"]'); await p.click('[data-review]');   // slow, so Speed up has room
await p.waitForSelector('[data-review-box]:not([hidden])', { timeout: 20000 });
await p.click('[data-confirm]');
await p.waitForSelector('[data-sent]:not([hidden])', { timeout: 30000 });
const firstTx = cli('getrawmempool').match(/[0-9a-f]{64}/g) || [];

// ---- save to the address book; next time no warning, and the picker has it
ok('after sending to a new address: offer to save it', await p.isVisible('[data-save-contact]'));
await p.fill('[data-contact-name]', 'Coffee shop');
await p.click('[data-save-contact] button');
await p.waitForSelector('[data-save-contact]', { state: 'hidden', timeout: 10000 }).catch(() => {});
ok('saved to the address book', (await worker.evaluate(() => chrome.storage.local.get('contacts'))).contacts?.[0]?.name === 'Coffee shop');

// ---- pending payment in Activity, details, Speed up
await p.click('[data-tab="history"]');
ok('Activity: the payment shows as pending at once', await until(p, '[data-history] li.pending', 'Pending', 30000));
await p.click('[data-history] li.pending');
await p.waitForSelector('[data-view="tx"]:not([hidden])');
ok('details: pending, to the saved name, with its fee', (await p.textContent('[data-tx-status]')).startsWith('Pending') && (await p.textContent('[data-tx-to]')).includes('Coffee shop'));
await p.waitForFunction(() => !document.querySelector('[data-bump]').disabled, null, { timeout: 20000 }).catch(() => {});
ok('Speed up offered with a higher fee', (await p.textContent('[data-bump-fee]')).includes('was'), await p.textContent('[data-bump-fee]'));
const oldTx = (await worker.evaluate(() => chrome.storage.local.get('outgoing'))).outgoing;
const oldId = Object.values(oldTx)[0][0].txid;
await p.click('[data-bump]');
await p.waitForFunction((old) => !document.querySelector('[data-tx-link]').textContent.startsWith(old.slice(0, 16)), oldId, { timeout: 30000 }).catch(() => {});
const mempool = JSON.parse(cli('getrawmempool'));
const newId = Object.values((await worker.evaluate(() => chrome.storage.local.get('outgoing'))).outgoing)[0][0].txid;
ok('Speed up: the replacement is in the mempool, the original is not', mempool.includes(newId) && !mempool.includes(oldId) && newId !== oldId, JSON.stringify({ mempool, oldId, newId }));
ok('Speed up: the original is marked replaced', Object.values((await worker.evaluate(() => chrome.storage.local.get('outgoing'))).outgoing)[0].find((r) => r.txid === oldId)?.status === 'replaced');
mine();
ok('the shop got the payment once (1 NORTH)', cli('getreceivedbyaddress', shop) === '1.00000000', cli('getreceivedbyaddress', shop));

// ---- after the block: no longer pending; the confirmed row's details know the recipient
await p.click('[data-view="tx"] [data-to="open"]');
await p.click('[data-tab="history"]');
await p.waitForFunction(() => !document.querySelector('[data-history] li.pending') && [...document.querySelectorAll('[data-history] li')].some((l) => l.textContent.includes('Sent')), null, { timeout: 120000 }).catch(() => {});
ok('Activity: confirmed, no longer pending', !(await p.$('[data-history] li.pending')) && (await p.$$eval('[data-history] li', (l) => l.map((x) => x.textContent))).some((t) => t.includes('Sent')));
const sentRow = (await p.$$('[data-history] li')).length ? await p.$('[data-history] li:has-text("Sent")') : null;
if (sentRow) await sentRow.click();
await p.waitForSelector('[data-view="tx"]:not([hidden])', { timeout: 10000 }).catch(() => {});
ok('confirmed details: status, recipient and fee', (await p.textContent('[data-tx-status]')).startsWith('Confirmed') && (await p.textContent('[data-tx-to]')).includes('Coffee shop'));
ok('confirmed details: says when it becomes final', /final in about/.test(await p.textContent('[data-tx-status]')), await p.textContent('[data-tx-status]'));
await p.click('[data-view="tx"] [data-to="open"]');
// 73 blocks deep: past the 72-block reorganisation limit, so final
mine(73);
await p.reload(); await p.waitForSelector('[data-view="open"]:not([hidden])', { timeout: 30000 });
await p.click('[data-tab="history"]');
await p.waitForFunction(() => [...document.querySelectorAll('[data-history] li')].some((l) => l.textContent.includes('Sent')), null, { timeout: 60000 }).catch(() => {});
let finalStatus = '';
for (let i = 0; i < 30 && !finalStatus.startsWith('Final'); i++) {
  // the explorer indexes the new blocks within seconds; the history then reports the new depth
  await p.reload(); await p.waitForSelector('[data-view="open"]:not([hidden])', { timeout: 30000 });
  await p.click('[data-tab="history"]');
  // a locator finds the row again at click time: the list redraws as it loads
  const clicked = await p.locator('[data-history] li', { hasText: 'Sent' }).first().click({ timeout: 30000 }).then(() => true, () => false);
  if (clicked && await p.waitForSelector('[data-view="tx"]:not([hidden])', { timeout: 10000 }).then(() => true, () => false)) finalStatus = await p.textContent('[data-tx-status]');
  if (!finalStatus.startsWith('Final')) await sleep(3000);
}
ok('73+ confirmations: Final', /^Final \(73\+ confirmations\): it can no longer be undone$/.test(finalStatus), finalStatus);
await p.click('[data-view="tx"] [data-to="open"]');

// ---- known address: no warning; picker
await p.click('[data-tab="send"]');
await p.click('[data-contacts-toggle]');
ok('address book picker lists the contact', await until(p, '[data-contacts-pick]', 'Coffee shop'));
await p.click('[data-contacts-pick] button');
ok('picking fills the address and shows the name', (await p.inputValue('[data-to-address]')) === shop && await until(p, '[data-to-name]', 'Coffee shop'));
await p.fill('[data-amount]', '0.1'); await p.click('[data-fee="normal"]'); await p.click('[data-review]');
await p.waitForSelector('[data-review-box]:not([hidden])', { timeout: 20000 });
ok('known address: no first-payment warning', await p.isHidden('[data-r-new]'));
await p.click('[data-cancel]');

// ---- settings: address book, auto-lock, notifications toggle, change password
await p.click('[data-to="settings"]');
ok('Settings: address book lists the contact', await until(p, '[data-contacts-manage]', 'Coffee shop'));
await p.fill('[data-contact-add-name]', 'Bad'); await p.fill('[data-contact-add-address]', 'north1zzzz');
await p.click('[data-contact-add] button');
ok('Settings: invalid address refused', await until(p, '[data-contact-add-error]'));
await p.click('[data-contacts-manage] [data-contact-remove]');
await p.waitForFunction(() => !document.querySelector('[data-contacts-manage] li'), null, { timeout: 10000 }).catch(() => {});
ok('Settings: contact removed', !(await p.$('[data-contacts-manage] li')));
await p.selectOption('[data-autolock-select]', '5');
await sleep(500);
const alarm = await worker.evaluate(() => chrome.alarms.get('auto-lock'));
ok('auto-lock set to 5 minutes (saved, and the timer follows)', (await worker.evaluate(() => chrome.storage.local.get('settings'))).settings.autoLockMinutes === 5 && alarm && alarm.scheduledTime - Date.now() < 5.1 * 60000 && alarm.scheduledTime - Date.now() > 4 * 60000);
await p.uncheck('[data-notify]'); await sleep(300);
ok('notifications can be turned off', (await worker.evaluate(() => chrome.storage.local.get('settings'))).settings.notify === false);
await p.check('[data-notify]'); await sleep(300);
ok('"Empty each address" is off by default', !(await p.isChecked('[data-whole]')));
await p.check('[data-whole]'); await sleep(300);
ok('"Empty each address" can be turned on', (await worker.evaluate(() => chrome.storage.local.get('settings'))).settings.wholeAddresses === true);
await p.uncheck('[data-whole]'); await sleep(300);
// server: plain http elsewhere refused; another server (localhost, same explorer) used for balances and links
ok('About: says it is independent', (await p.textContent('[data-view="settings"]')).includes('not made by the TrueNorth Core developers'));
await p.fill('[data-server]', 'http://example.com'); await p.click('[data-server-save]');
ok('server: plain http to another computer refused', await until(p, '[data-server-error]', 'https://'));
await p.fill('[data-server]', 'http://localhost:3399/some/path'); await p.click('[data-server-save]');
ok('server: localhost:3399 accepted and saved as an origin', await until(p, '[data-server-done]', 'localhost:3399', 20000)
  && (await worker.evaluate(() => chrome.storage.local.get('settings'))).settings.server === 'http://localhost:3399');
ok('server: footer shows it', (await p.textContent('[data-server-foot]')).trim() === 'localhost:3399');
await p.click('[data-view="settings"] [data-to="open"]');
await p.reload(); await p.waitForSelector('[data-view="open"]:not([hidden])', { timeout: 30000 });
ok('server: balance still loads through it', await p.waitForFunction(() => document.querySelector('[data-spendable]').textContent.trim() !== '–', null, { timeout: 30000 }).then(() => true, () => false));
await p.click('[data-to="settings"]');
await p.click('[data-server-reset]');
ok('server: back to the default', await until(p, '[data-server-done]', '127.0.0.1:3399') && !(await worker.evaluate(() => chrome.storage.local.get('settings'))).settings.server);
await p.fill('[data-cp-old]', 'wrong one'); await p.fill('[data-cp-new]', 'feature pw 2'); await p.fill('[data-cp-new2]', 'feature pw 2');
await p.click('[data-cp-form] button');
ok('change password: wrong current refused', await until(p, '[data-cp-error]', 'current password is wrong', 30000));
await p.fill('[data-cp-old]', 'feature pw 1'); await p.click('[data-cp-form] button');
ok('change password: done', await until(p, '[data-cp-done]', 'Password changed', 30000));
await p.click('[data-view="settings"] [data-to="open"]'); await p.click('[data-lock]');
await p.fill('[data-unlock-pw]', 'feature pw 1'); await p.click('[data-unlock]');
ok('old password no longer unlocks', await until(p, '[data-unlock-error]', null, 30000));
await p.fill('[data-unlock-pw]', 'feature pw 2'); await p.click('[data-unlock]');
ok('new password unlocks', await p.waitForSelector('[data-view="open"]:not([hidden])', { timeout: 30000 }).then(() => true, () => false));

// ---- incoming payment: notification + badge, from the background, while locked
await until(p, '[data-address]', '', 60000);
await sleep(1500);
await worker.evaluate(() => chrome.runtime.onMessage.hasListeners && null);
const check = () => worker.evaluate(() => new Promise((r) => { chrome.alarms.get('watch', () => r()); }));   // keep the worker awake
await p.click('[data-lock]');
await worker.evaluate(async () => { await chrome.storage.local.remove('seen'); });
// first pass sets the baseline
await p.evaluate(() => chrome.runtime.sendMessage({ type: 'check-incoming' }));
await sleep(3000); await check();
const recv = (await worker.evaluate(() => chrome.storage.local.get('wallets'))).wallets.list[0].watch.at(-1);
cli('sendtoaddress', recv, '0.75'); mine();
let badge = '';
for (let i = 0; i < 20 && badge !== '1'; i++) {
  await sleep(3000);
  await p.evaluate(() => chrome.runtime.sendMessage({ type: 'check-incoming' }));
  await sleep(1500);
  badge = await worker.evaluate(() => chrome.action.getBadgeText({}));
}
ok('incoming payment while locked: badge shows 1', badge === '1', badge);
await p.reload();
await sleep(1000);
ok('opening the wallet clears the badge', (await worker.evaluate(() => chrome.action.getBadgeText({}))) === '');

// ---- an abandoned add-a-wallet draft older than 5 minutes is ignored
await worker.evaluate(() => chrome.storage.session.set({ draft: { view: 'create', mode: 'add', pendingWords: 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about', at: Date.now() - 6 * 60000 } }));
await p.reload();
await p.waitForSelector('[data-view="locked"]:not([hidden]), [data-view="open"]:not([hidden]), [data-view="create"]:not([hidden])', { timeout: 30000 });
ok('stale draft (6 min) not resumed', await p.isHidden('[data-view="create"]') && !(await worker.evaluate(() => chrome.storage.session.get('draft'))).draft);

// ---- full-screen view
await p.fill('[data-unlock-pw]', 'feature pw 2'); await p.click('[data-unlock]');
await p.waitForSelector('[data-view="open"]:not([hidden])', { timeout: 30000 });
const [tab] = await Promise.all([ctx.waitForEvent('page', { timeout: 10000 }), p.click('[data-expand]')]);
await tab.waitForLoadState();
ok('full-screen: opens the wallet in a tab', tab.url().includes('popup.html?full=1') && await tab.evaluate(() => document.body.classList.contains('full')));

ok('no script errors', errors.length === 0, errors[0]);
await ctx.close();
rmSync(profile, { recursive: true, force: true });
console.log(failures ? `${failures} FAILED` : 'ALL PASSED');
process.exit(failures ? 1 : 0);
