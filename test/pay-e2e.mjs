// End to end for payment requests from web pages: a test shop on http://127.0.0.1:4400 (served by
// the test itself) asks the extension for payments through window.truenorth and through "Pay with
// NORTH" links; the approval window pays, rejects, unlocks a locked wallet and refuses bad requests.
//   npm run build:regtest && node test/pay-e2e.mjs <truenorth-cli> <regtest datadir>
import { chromium } from 'playwright';
import { execFileSync } from 'child_process';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';

const [CLI, DATADIR] = process.argv.slice(2);
if (!CLI || !DATADIR) { console.error('usage: node test/pay-e2e.mjs <truenorth-cli> <regtest datadir>'); process.exit(2); }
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

const SHOP = cli('getnewaddress', '', 'bech32m');
const shopHtml = `<!doctype html><meta charset="utf-8"><title>Test shop</title>
<button id="js">Pay 0.5</button>
<button id="any">Tip</button>
<button id="bad">Bad</button>
<a id="link" href="https://tncoin.xyz/wallet/#truenorth:${SHOP}?amount=0.25&label=Link%20Shop">Pay with NORTH</a>
<iframe id="ad" src="http://localhost:4400/frame.html" width="300" height="60"></iframe>
<script>
  const done = (r) => { document.body.dataset.result = r.txid; };
  const fail = (e) => { document.body.dataset.error = String(e.code); };
  const reset = () => { delete document.body.dataset.result; delete document.body.dataset.error; };
  document.getElementById('js').onclick = () => { reset(); window.truenorth.requestPayment('truenorth:${SHOP}?amount=0.5&label=Test%20Shop&message=Order%20%237').then(done, fail); };
  document.getElementById('any').onclick = () => { reset(); window.truenorth.requestPayment({ address: '${SHOP}', label: 'Tip jar' }).then(done, fail); };
  // on load, with no click at all: must be refused, and no window may open
  // like a real shop, only when the wallet is there (website payments can be off)
  setTimeout(() => window.truenorth && window.truenorth.requestPayment('truenorth:${SHOP}?amount=1').then(() => { document.body.dataset.noclick = 'paid'; }, (e) => { document.body.dataset.noclick = String(e.code); }), 300);
  document.getElementById('bad').onclick = () => { reset(); window.truenorth.requestPayment('truenorth:${SHOP}?amount=1,5').then(done, fail); };
</script>`;

const ext = path.resolve('dist-regtest');
const profile = mkdtempSync(path.join(tmpdir(), 'tnw-pay-'));
const ctx = await chromium.launchPersistentContext(profile, {
  channel: 'chromium', headless: true,
  args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`],
});
await ctx.route('http://127.0.0.1:4400/shop.html', (r) => r.fulfill({ status: 200, contentType: 'text/html', body: shopHtml }));
// a frame from another site (localhost vs 127.0.0.1) inside the shop, like an ad or widget
await ctx.route('http://localhost:4400/frame.html', (r) => r.fulfill({ status: 200, contentType: 'text/html', body: `<!doctype html><a id="fb" href="truenorth:${SHOP}?amount=0.01&label=Ad">Pay</a>` }));
let [worker] = ctx.serviceWorkers(); worker ??= await ctx.waitForEvent('serviceworker');
const extUrl = `chrome-extension://${new URL(worker.url()).host}`;
const errors = [];
const watch = (pg) => { pg.on('pageerror', (e) => errors.push(`${pg.url()}: ${e}`)); return pg; };

// ---- a wallet with 5 NORTH
const popup = watch(await ctx.newPage());
await popup.goto(`${extUrl}/popup.html`);
await popup.click('[data-view="welcome"] [data-to="create"]');
const words = await popup.$$eval('[data-create-words] li', (l) => l.map((x) => x.textContent));
await popup.click('[data-create-written]');
for (const i of await popup.$$('[data-check-inputs] input')) await i.fill(words[Number(await i.getAttribute('data-index'))]);
await popup.click('[data-check]');
await popup.fill('[data-pw]', 'pay e2e password'); await popup.fill('[data-pw2]', 'pay e2e password'); await popup.click('[data-save]');
await until(popup, '[data-address]', '', 60000);
cli('sendtoaddress', await popup.textContent('[data-address]'), '5'); mine();
for (let i = 0; i < 40; i++) {
  await popup.waitForFunction(() => document.querySelector('[data-spendable]').textContent.trim() !== '–', null, { timeout: 30000 }).catch(() => {});
  if ((await popup.textContent('[data-spendable]')).trim() === '5') break;
  await sleep(2000);
  await popup.reload(); await popup.waitForSelector('[data-view="open"]:not([hidden])', { timeout: 30000 });
}
ok('wallet funded with 5 NORTH', (await popup.textContent('[data-spendable]')).trim() === '5');

// ---- website payments are off until turned on in Settings
{
  const before = watch(await ctx.newPage());
  await before.goto('http://127.0.0.1:4400/shop.html'); await sleep(1500);
  ok('off by default: no script registered on websites', (await worker.evaluate(() => chrome.scripting.getRegisteredContentScripts())).length === 0);
  ok('off by default: the page sees no window.truenorth', await before.evaluate(() => window.truenorth === undefined));
  await before.close();
}
await popup.click('[data-to="settings"]');
await popup.waitForSelector('[data-view="settings"]:not([hidden])');
ok('Settings: website payments switch off', !(await popup.isChecked('[data-sitepay]')));
await popup.check('[data-sitepay]');
ok('turned on: says so', await until(popup, '[data-sitepay-note]', 'On.'));
ok('turned on: both scripts registered', JSON.stringify((await worker.evaluate(() => chrome.scripting.getRegisteredContentScripts())).map((x) => x.id).sort()) === '["bridge","provider"]');
await popup.click('[data-view="settings"] [data-to="open"]');

// ---- the shop
const shop = watch(await ctx.newPage());
await shop.goto('http://127.0.0.1:4400/shop.html');
// The page's own call fires 300 ms after load. Don't touch the page before it settles: every
// page.evaluate / waitForFunction counts as a user gesture for a few seconds in Playwright.
await sleep(2000);
const noClick = await shop.evaluate(() => document.body.dataset.noclick);
ok('a call the page makes on its own is refused, no window opened', noClick === '-32602' && ctx.pages().filter((x) => x.url().includes('approve.html')).length === 0, String(noClick));
ok('the page sees window.truenorth', await shop.evaluate(() => window.truenorth?.isTrueNorthWallet === true));
ok('the provider gives away nothing else', await shop.evaluate(() => JSON.stringify(Object.keys(window.truenorth)) === '["isTrueNorthWallet","requestPayment"]'));
const resultOf = async () => {
  await shop.waitForFunction(() => document.body.dataset.result || document.body.dataset.error, null, { timeout: 30000 }).catch(() => {});
  return shop.evaluate(() => ({ result: document.body.dataset.result, error: document.body.dataset.error }));
};
const approval = async (sel) => {
  const [pg] = await Promise.all([ctx.waitForEvent('page', { timeout: 15000 }), shop.click(sel)]);
  watch(pg);
  await pg.waitForLoadState();
  return pg;
};

// ---- pay through window.truenorth
let ap = await approval('#js');
ok('approval shows the requesting site', await until(ap, '[data-origin]', '127.0.0.1:4400'));
ok('approval shows what is asked', (await ap.textContent('[data-asks]')) === 'Test Shop asks for 0.5 NORTH' && (await ap.textContent('[data-message]')) === 'Order #7');
ok('approval shows the address', (await ap.textContent('[data-address]')) === SHOP);
for (let i = 0; i < 30 && !(await ap.isEnabled('[data-pay]')); i++) await sleep(1000);
if (process.env.SHOTS) await ap.screenshot({ path: `${process.env.SHOTS}/ext-approve.png` });   // optional, for review
await ap.evaluate(() => window.dispatchEvent(new Event('blur')));
ok('Pay disarmed when the window loses focus', await ap.isDisabled('[data-pay]'));
await ap.evaluate(() => window.dispatchEvent(new Event('focus')));
const disabledRightAfter = await ap.isDisabled('[data-pay]');
await sleep(1300);
ok('Pay re-armed only a second after focus returns', disabledRightAfter && await ap.isEnabled('[data-pay]'));
ok('fee and total shown, Pay enabled', (await ap.textContent('[data-r-amount]')) === '0.5 NORTH' && (await ap.isEnabled('[data-pay]')));
await ap.click('[data-pay]');
let r = await resultOf();
ok('the site got the transaction id', /^[0-9a-f]{64}$/.test(r.result || ''), JSON.stringify(r));
await ap.waitForEvent('close', { timeout: 10000 }).catch(() => {});
ok('the approval window closed itself', ap.isClosed());
mine();
ok('the shop received 0.5', cli('getreceivedbyaddress', SHOP) === '0.50000000', cli('getreceivedbyaddress', SHOP));

// ---- reject, and closing the window
ap = await approval('#js');
await ap.click('[data-reject]');
r = await resultOf();
ok('Reject: the site hears 4001', r.error === '4001', JSON.stringify(r));
ap = await approval('#js');
await ap.close();
r = await resultOf();
ok('closing the window: the site hears 4001', r.error === '4001', JSON.stringify(r));

// ---- one request at a time per tab
ap = await approval('#js');
await shop.bringToFront();
await shop.click('#js');
r = await resultOf();
ok('a second request while one is open: 4100', r.error === '4100', JSON.stringify(r));
await ap.close();
await sleep(500);

// ---- Pay with NORTH link: opens the extension instead of the web wallet
ap = await approval('#link');
ok('link: approval opened with its request', await until(ap, '[data-asks]', 'Link Shop asks for 0.25 NORTH'));
ok('link: the page did not navigate away', shop.url() === 'http://127.0.0.1:4400/shop.html', shop.url());
await ap.click('[data-reject]');
await sleep(500);

// ---- a request from a frame of another site is labelled as such
{
  const [fap] = await Promise.all([ctx.waitForEvent('page', { timeout: 15000 }), shop.frameLocator('#ad').locator('#fb').click()]);
  watch(fap); await fap.waitForLoadState();
  ok('frame request: says it comes from a frame inside the shop', await until(fap, '[data-in-frame]', 'frame inside 127.0.0.1:4400'));
  await fap.click('[data-reject]');
  await sleep(500);
}

// ---- no amount: the user types it
ap = await approval('#any');
ok('no amount: asks the user', await until(ap, '[data-asks]', 'Tip jar asks for a payment'));
await until(ap, '[data-amount-row]');
await ap.fill('[data-amount]', '0.1');
await ap.waitForFunction(() => !document.querySelector('[data-pay]').disabled, null, { timeout: 30000 }).catch(() => {});
await ap.click('[data-pay]');
r = await resultOf();
ok('no amount: paid what the user typed', /^[0-9a-f]{64}$/.test(r.result || ''), JSON.stringify(r));
mine();
ok('the shop received 0.6 in all', cli('getreceivedbyaddress', SHOP) === '0.60000000', cli('getreceivedbyaddress', SHOP));

// ---- a bad request
ap = await approval('#bad');
ok('bad request explained', await until(ap, '[data-bad]', 'amount'));
await ap.click('[data-reject]');
r = await resultOf();
ok('bad request: the site hears 4001 after Close', r.error === '4001', JSON.stringify(r));

// ---- locked wallet: unlock in the approval window
await popup.bringToFront();
await popup.click('[data-lock]');
await popup.waitForSelector('[data-view="locked"]:not([hidden])');
await shop.bringToFront();
ap = await approval('#js');
ok('locked: asks for the password', await until(ap, '[data-step="unlock"]'));
await ap.fill('[data-pw]', 'nope'); await ap.click('[data-unlock]');
ok('locked: wrong password refused', await until(ap, '[data-pw-error]'));
await ap.fill('[data-pw]', 'pay e2e password'); await ap.click('[data-unlock]');
await ap.waitForFunction(() => !document.querySelector('[data-pay]').disabled, null, { timeout: 60000 }).catch(() => {});
await ap.click('[data-pay]');
r = await resultOf();
const diag = ap.isClosed() ? 'window closed' : await ap.evaluate(() => JSON.stringify({
  steps: [...document.querySelectorAll('[data-step]')].filter((e) => !e.hidden).map((e) => e.dataset.step),
  pay: document.querySelector('[data-pay]').disabled ? 'disabled' : 'enabled',
  error: document.querySelector('[data-pay-error]').textContent,
  have: document.querySelector('[data-r-have]').textContent,
  loading: !document.querySelector('[data-loading]').hidden,
}));
ok('locked: paid after unlocking', /^[0-9a-f]{64}$/.test(r.result || ''), `${JSON.stringify(r)} ${diag}`);

// ---- turned off again: scripts gone, pages see nothing
await popup.goto(`${extUrl}/popup.html`);
await popup.waitForSelector('[data-view="open"]:not([hidden]), [data-view="locked"]:not([hidden])', { timeout: 30000 });
if (await popup.isVisible('[data-view="locked"]')) { await popup.fill('[data-unlock-pw]', 'pay e2e password'); await popup.click('[data-unlock]'); await popup.waitForSelector('[data-view="open"]:not([hidden])', { timeout: 30000 }); }
await popup.click('[data-to="settings"]');
await popup.waitForSelector('[data-view="settings"]:not([hidden])');
ok('Settings: the switch shows on', await popup.isChecked('[data-sitepay]'));
await popup.uncheck('[data-sitepay]');
ok('turned off: says so', await until(popup, '[data-sitepay-note]', 'Off.'));
ok('turned off: no script registered', (await worker.evaluate(() => chrome.scripting.getRegisteredContentScripts())).length === 0);
{
  const after = watch(await ctx.newPage());
  await after.goto('http://127.0.0.1:4400/shop.html'); await sleep(1500);
  ok('turned off: a new page sees no window.truenorth', await after.evaluate(() => window.truenorth === undefined));
}

ok('no script errors', errors.length === 0, errors[0]);
await ctx.close();
rmSync(profile, { recursive: true, force: true });
console.log(failures ? `${failures} FAILED` : 'ALL PASSED');
process.exit(failures ? 1 : 0);
