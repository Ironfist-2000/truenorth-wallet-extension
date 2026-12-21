// End to end: loads dist-regtest/ into Chromium and drives the popup against a regtest node and
// explorer (explorer API on 127.0.0.1:3399; the node's wallet "core" funds and receives).
//   npm run build:regtest && node test/e2e.mjs <truenorth-cli> <regtest datadir>
import { chromium } from 'playwright';
import { execFileSync } from 'child_process';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';

const [CLI, DATADIR] = process.argv.slice(2);
if (!CLI || !DATADIR) { console.error('usage: node test/e2e.mjs <truenorth-cli> <regtest datadir>'); process.exit(2); }
const cli = (...a) => execFileSync(CLI, ['-regtest', `-datadir=${DATADIR}`, '-rpcwallet=core', ...a]).toString().trim();
const mine = (n = 1) => cli('generatetoaddress', String(n), cli('getnewaddress'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// waits until the element is visible (and, if given, its text contains `has`, or is non-empty for
// has = ''); false on timeout. No code strings: the extension's CSP rightly forbids eval.
const until = (pg, sel, has = null, timeout = 20000) => pg.waitForFunction(({ sel, has }) => {
  const el = document.querySelector(sel);
  if (!el || el.hidden || el.offsetParent === null) return false;
  return has === null || (has === '' ? el.textContent.length > 0 : el.textContent.includes(has));
}, { sel, has }, { timeout }).then(() => true, () => false);
let failures = 0;
const ok = (name, cond, extra = '') => { console.log(`${cond ? 'ok  ' : 'FAIL'} ${name}${extra ? ' -- ' + extra : ''}`); if (!cond) failures++; };

const ext = path.resolve('dist-regtest');
const profile = mkdtempSync(path.join(tmpdir(), 'tnw-e2e-'));
const ctx = await chromium.launchPersistentContext(profile, {
  channel: 'chromium', headless: true,
  args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`],
});
let [worker] = ctx.serviceWorkers();
worker ??= await ctx.waitForEvent('serviceworker');
const id = new URL(worker.url()).host;
const popupUrl = `chrome-extension://${id}/popup.html`;
const errors = [];
const openPopup = async () => {
  const p = await ctx.newPage();
  p.on('pageerror', (e) => errors.push(String(e)));
  p.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  await p.goto(popupUrl);
  return p;
};
const waitSpendable = async (p, want) => {
  for (let i = 0; i < 40; i++) {
    if ((await p.textContent('[data-spendable]')).trim() === want) return true;
    await p.reload(); await p.waitForSelector('[data-view="open"]:not([hidden])', { timeout: 30000 }); await sleep(1500);
  }
  return false;
};

// ---- create
let p = await openPopup();
await p.waitForSelector('[data-view="welcome"]:not([hidden])');
ok('first run shows the welcome screen', true);
await p.click('[data-view="welcome"] [data-to="create"]');
const words = (await p.$$eval('[data-create-words] li', (l) => l.map((x) => x.textContent))).join(' ');
ok('12 words shown', words.split(' ').length === 12);
// Chrome closes the popup when it loses focus: reopening must come back to the same step
const reopen = async () => { await p.close(); p = await openPopup(); };
await reopen();
await p.waitForSelector('[data-view="create"]:not([hidden])', { timeout: 10000 }).catch(() => {});
ok('popup closed on the words: reopens there, same words', (await p.$$eval('[data-create-words] li', (l) => l.map((x) => x.textContent))).join(' ') === words);
const [download] = await Promise.all([p.waitForEvent('download', { timeout: 10000 }), p.click('[data-save-words]')]);
const saved = await (await import('fs')).promises.readFile(await download.path(), 'utf8');
ok('Save to a file: all 12 words, numbered, with the warning', download.suggestedFilename() === 'truenorth-wallet-recovery-words.txt'
  && words.split(' ').every((w, i) => saved.includes(`${String(i + 1).padStart(2, ' ')}. ${w}`)) && saved.includes('Anyone who has them'));
await p.click('[data-create-written]');
const askedFor = await p.$$eval('[data-check-inputs] input', (l) => l.map((x) => x.dataset.index).join(','));
await reopen();
await p.waitForSelector('[data-view="check"]:not([hidden])', { timeout: 10000 }).catch(() => {});
ok('popup closed on the check: reopens there, same words asked', (await p.$$eval('[data-check-inputs] input', (l) => l.map((x) => x.dataset.index).join(','))) === askedFor);
for (const input of await p.$$('[data-check-inputs] input')) await input.fill('wrong');
await p.click('[data-check]');
ok('wrong check words refused', await p.isVisible('[data-check-error]'));
for (const input of await p.$$('[data-check-inputs] input')) await input.fill(words.split(' ')[Number(await input.getAttribute('data-index'))]);
await p.click('[data-check]');
await p.waitForSelector('[data-view="password"]:not([hidden])');
await reopen();
ok('popup closed on the password: reopens there', await p.waitForSelector('[data-view="password"]:not([hidden])', { timeout: 10000 }).then(() => true, () => false));
await p.fill('[data-pw]', 'short'); await p.fill('[data-pw2]', 'short'); await p.click('[data-save]');
ok('short password refused', (await p.textContent('[data-pw-error]')).includes('12'));
await p.fill('[data-pw]', 'e2e password 1'); await p.fill('[data-pw2]', 'e2e password 1'); await p.click('[data-save]');
await p.waitForFunction(() => (document.querySelector('[data-address]')?.textContent || '').length > 0, null, { timeout: 60000 });
const address = await p.textContent('[data-address]');
ok('wallet open with a post-quantum receive address', address.startsWith('bcrt1z'), address);
ok('QR code drawn', (await p.$$('[data-qr] svg')).length === 1);
ok('a new wallet (words checked) shows no backup reminder', await p.isHidden('[data-backup-reminder]'));
const stored = await worker.evaluate(() => chrome.storage.local.get(null));
ok('only the encrypted vault is on disk', JSON.stringify(stored).indexOf(words.split(' ')[0] + ' ') < 0 && !!stored.wallets?.list?.[0]?.vault?.data);

// ---- receive, and the session survives closing the popup
cli('sendtoaddress', address, '5'); mine();
await p.close();
p = await openPopup();
await p.waitForSelector('[data-view="open"]:not([hidden])', { timeout: 30000 });
ok('reopening the popup stays unlocked', true);
ok('received 5 NORTH', await waitSpendable(p, '5'), await p.textContent('[data-spendable]'));
ok('receive address moved on after the payment', (await p.textContent('[data-address]')) !== address);

// ---- send
const shop = cli('getnewaddress', '', 'bech32m');
await p.click('[data-tab="send"]');
await p.fill('[data-to-address]', shop); await p.fill('[data-amount]', '1,5'); await p.click('[data-review]');
ok('comma amount refused', await until(p, '[data-send-error]'));
await p.fill('[data-amount]', '9'); await p.click('[data-review]');
ok('too much refused', await until(p, '[data-send-error]', 'Not enough'));
await p.fill('[data-amount]', '1.25'); await p.click('[data-review]');
await p.waitForSelector('[data-review-box]:not([hidden])');
ok('review shows 1.25 NORTH', (await p.textContent('[data-r-amount]')) === '1.25 NORTH');
const sentFee = Number((await p.textContent('[data-r-fee]')).split(' ')[0]);   // read while the review is shown
await p.click('[data-confirm]');
await p.waitForSelector('[data-sent]:not([hidden])', { timeout: 30000 });
// before the block: the balance is what's left (5 - 1.25 - fee, the change counted), and the payment shows as sent
await p.reload(); await p.waitForSelector('[data-view="open"]:not([hidden])', { timeout: 30000 });
await p.waitForFunction(() => /Sent/.test(document.querySelector('[data-pending]')?.textContent || ''), null, { timeout: 30000 }).catch(() => {});
const leftNow = Number((await p.textContent('[data-spendable]')).trim()), pendNow = await p.textContent('[data-pending]');
ok('pending: balance is what remains, not 0', Math.abs(leftNow - (5 - 1.25 - sentFee)) < 1e-8, `${leftNow} / ${pendNow}`);
ok('pending: says "Sent 1.25 NORTH, confirming", not the whole coin on its way out', pendNow.includes('Sent 1.25 NORTH, confirming') && !/way out|another wallet/.test(pendNow), pendNow);
// the change is spendable at once, as in TrueNorth Core: pay 0.5 more from it, before any block
await p.click('[data-tab="send"]');
await p.fill('[data-to-address]', shop); await p.fill('[data-amount]', '0.5'); await p.click('[data-review]');
await p.waitForSelector('[data-review-box]:not([hidden])', { timeout: 20000 });
await p.click('[data-confirm]');
ok('a payment from the unconfirmed change is sent', await p.waitForSelector('[data-sent]:not([hidden])', { timeout: 30000 }).then(() => true, () => false));
ok('both payments wait in the mempool, the second spending the first one\'s change', JSON.parse(cli('getrawmempool')).length === 2);
// speeding up the first would replace it and cancel the second: refused, with the reason
await p.click('[data-tab="history"]');
await until(p, '[data-history] li.pending', 'Pending', 30000);
// newest first: the 1.25 payment is the last pending row; a locator finds it again at click time (the list redraws)
await p.locator('[data-history] li.pending').last().click({ timeout: 30000 });
ok('Speed up refused for a payment whose change is already spent', await until(p, '[data-bump-error]', 'already spends this one'));
await p.click('[data-view="tx"] [data-to="open"]').catch(() => {});
mine();
ok('the shop received 1.25 + 0.5', cli('getreceivedbyaddress', shop) === '1.75000000', cli('getreceivedbyaddress', shop));

// ---- transactions
// open the tab once, as a person would; the list settles within about 40 seconds of the block
await p.click('[data-tab="history"]');
await p.waitForFunction(() => [...document.querySelectorAll('[data-history] li')].some((r) => r.textContent.includes('Sent')), null, { timeout: 120000 }).catch(() => {});
const rows = await p.$$eval('[data-history] li', (l) => l.map((r) => r.textContent));
ok('transactions list the payment in and out', rows.some((r) => r.includes('Received') && r.includes('+5')) && rows.some((r) => r.includes('Sent') && r.includes('−1.25')), JSON.stringify(rows));

// ---- Max sends everything
const all = cli('getnewaddress', '', 'bech32m');
await p.click('[data-tab="send"]');   // reopening Send after a payment starts a fresh form
ok('Send starts fresh after a payment', await p.isVisible('[data-send-form]') && await p.isHidden('[data-sent]'));
// wait for the first payment to confirm (no longer "confirming"), so its change is spendable
for (let i = 0; i < 40; i++) {
  const sp = (await p.textContent('[data-spendable]')).trim(), pend = await p.textContent('[data-pending]');
  if (sp !== '–' && !pend.includes('confirming')) break;
  await p.reload(); await p.waitForSelector('[data-view="open"]:not([hidden])', { timeout: 30000 }); await sleep(1500);
}
await p.click('[data-tab="send"]');
await p.fill('[data-to-address]', all); await p.click('[data-max]');
await p.waitForFunction(() => document.querySelector('[data-amount]').value !== '', null, { timeout: 20000 });
const maxAmount = await p.inputValue('[data-amount]');
await p.click('[data-review]'); await p.waitForSelector('[data-review-box]:not([hidden])');
const total = await p.textContent('[data-r-total]');
ok(`Max: total equals the spendable balance (${total})`, total === `${await p.textContent('[data-spendable]')} NORTH`);
await p.click('[data-confirm]'); await p.waitForSelector('[data-sent]:not([hidden])', { timeout: 30000 });
mine();
ok('Max payment arrived', cli('getreceivedbyaddress', all) === Number(maxAmount).toFixed(8), `${cli('getreceivedbyaddress', all)} vs ${maxAmount}`);

// ---- lock, unlock
await p.click('[data-lock]');
await p.waitForSelector('[data-view="locked"]:not([hidden])');
ok('locked: no wallet data on screen', (await p.textContent('[data-address]')) === '' && (await p.textContent('[data-spendable]')) === '–');
ok('locked: words gone from the session', !(await worker.evaluate(() => chrome.storage.session.get(null))).unlocked);
await p.fill('[data-unlock-pw]', 'nope'); await p.click('[data-unlock]');
ok('wrong password refused', await until(p, '[data-unlock-error]'));
// restore -> cancel must go back to the unlock screen, never to "create a new wallet"
await p.click('[data-view="locked"] [data-to="restore"]');
ok('restore warns it replaces the saved wallet', await until(p, '[data-restore-replaces]'));
await p.click('[data-view="restore"] [data-to="welcome"]');
await p.waitForSelector('[data-view="locked"]:not([hidden])');
ok('cancelling restore returns to unlock', true);
await p.fill('[data-unlock-pw]', 'e2e password 1'); await p.click('[data-unlock]');
await p.waitForSelector('[data-view="open"]:not([hidden])', { timeout: 30000 });
ok('unlocked with the password', true);

// ---- settings: show words
await p.click('[data-to="settings"]');
await p.fill('[data-show-pw]', 'nope'); await p.click('[data-show-words]');
ok('show words: wrong password refused', await until(p, '[data-show-error]'));
await p.fill('[data-show-pw]', 'e2e password 1'); await p.click('[data-show-words]');
await until(p, '[data-shown-words]');
ok('show words: the same 12 words', (await p.$$eval('[data-shown-words] li', (l) => l.map((x) => x.textContent))).join(' ') === words);
const [dl2] = await Promise.all([p.waitForEvent('download', { timeout: 10000 }), p.click('[data-save-shown]')]);
const saved2 = await (await import('fs')).promises.readFile(await dl2.path(), 'utf8');
ok('Settings: Save to a file has the words and the wallet name', words.split(' ').every((w, i) => saved2.includes(`${String(i + 1).padStart(2, ' ')}. ${w}`)) && saved2.includes('"Wallet 1"'));

// ---- auto-lock: fire the alarm now
await worker.evaluate(() => chrome.alarms.create('auto-lock', { when: Date.now() + 200 }));
await sleep(1500);
await p.close();
p = await openPopup();
await p.waitForSelector('[data-view="locked"]:not([hidden])', { timeout: 15000 });
ok('auto-lock locks the wallet', true);

// ---- remove, then restore the same wallet from its words
await p.fill('[data-unlock-pw]', 'e2e password 1'); await p.click('[data-unlock]');
await p.waitForSelector('[data-view="open"]:not([hidden])', { timeout: 30000 });
await until(p, '[data-address]', '', 60000);
const receiveBefore = await p.textContent('[data-address]');
await p.click('[data-to="settings"]');
ok('remove is disabled until confirmed', await p.isDisabled('[data-forget]'));
await p.check('[data-forget-sure]');
await p.fill('[data-forget-pw]', 'nope'); await p.click('[data-forget]');
ok('remove: wrong password refused, wallet kept', await until(p, '[data-forget-error]') && !!(await worker.evaluate(() => chrome.storage.local.get(null))).wallets?.list?.length);
await p.fill('[data-forget-pw]', 'e2e password 1'); await p.click('[data-forget]');
await p.waitForSelector('[data-view="welcome"]:not([hidden])');
ok('removed: vault deleted', !(await worker.evaluate(() => chrome.storage.local.get(null))).wallets?.list?.length);
// wait for the welcome screen the removal leads to, then for the restore screen: a click while the popup is
// still re-rendering can be lost
await p.waitForSelector('[data-view="welcome"]:not([hidden])', { timeout: 20000 });
await p.click('[data-view="welcome"] [data-to="restore"]');
await p.waitForSelector('[data-view="restore"]:not([hidden])', { timeout: 20000 });
await p.fill('[data-restore-words]', 'notaword ' + words.split(' ').slice(1).join(' '));   // not on the word list, so never valid
await p.click('[data-restore]');
ok('bad words refused', await until(p, '[data-restore-error]'));
await p.fill('[data-restore-words]', saved);   // the whole saved file: heading, numbered words, warning
await p.click('[data-restore]');
ok('restore reads the saved file (numbered list)', await p.waitForSelector('[data-view="password"]:not([hidden])', { timeout: 10000 }).then(() => true, () => false));
await p.fill('[data-pw]', 'e2e password 2'); await p.fill('[data-pw2]', 'e2e password 2'); await p.click('[data-save]');
await p.waitForFunction(() => (document.querySelector('[data-address]')?.textContent || '').length > 0, null, { timeout: 60000 });
ok('restored: same next receive address', (await p.textContent('[data-address]')) === receiveBefore);

ok('no script or CSP errors', errors.length === 0, errors[0]);
await ctx.close();
rmSync(profile, { recursive: true, force: true });
console.log(failures ? `${failures} FAILED` : 'ALL PASSED');
process.exit(failures ? 1 : 0);
