// Several wallets: create one, add a second from recovery words under the same password, name and
// rename them, switch, check each shows its own balance, lock and unlock both with one password,
// refuse a wrong password and a duplicate, pay from the second through the approval window's
// "Pay from", remove one, and migrate a version-1 install (one wallet under `vault`).
//   npm run build:regtest && node test/wallets-e2e.mjs <truenorth-cli> <regtest datadir>
import { chromium } from 'playwright';
import { execFileSync } from 'child_process';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { newWords } from '../src/lib/northkeys.js';

const [CLI, DATADIR] = process.argv.slice(2);
if (!CLI || !DATADIR) { console.error('usage: node test/wallets-e2e.mjs <truenorth-cli> <regtest datadir>'); process.exit(2); }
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
const launch = async () => {
  const profile = mkdtempSync(path.join(tmpdir(), 'tnw-wallets-'));
  const ctx = await chromium.launchPersistentContext(profile, { channel: 'chromium', headless: true, args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`] });
  let [worker] = ctx.serviceWorkers(); worker ??= await ctx.waitForEvent('serviceworker');
  return { ctx, worker, profile, url: `chrome-extension://${new URL(worker.url()).host}/popup.html` };
};
const errors = [];
const watch = (pg) => { pg.on('pageerror', (e) => errors.push(`${pg.url()}: ${e}`)); return pg; };
const spendable = async (p, want) => {
  for (let i = 0; i < 40; i++) {
    await p.waitForFunction(() => document.querySelector('[data-spendable]').textContent.trim() !== '–', null, { timeout: 30000 }).catch(() => {});
    if ((await p.textContent('[data-spendable]')).trim() === want) return true;
    await sleep(2000); await p.reload(); await p.waitForSelector('[data-view="open"]:not([hidden])', { timeout: 30000 });
  }
  return false;
};

let { ctx, worker, profile, url } = await launch();
let p = watch(await ctx.newPage());
await p.goto(url);

// ---- wallet A: create, named "Spending"
await p.click('[data-view="welcome"] [data-to="create"]');
const wordsA = (await p.$$eval('[data-create-words] li', (l) => l.map((x) => x.textContent))).join(' ');
await p.click('[data-create-written]');
for (const i of await p.$$('[data-check-inputs] input')) await i.fill(wordsA.split(' ')[Number(await i.getAttribute('data-index'))]);
await p.click('[data-check]');
await p.waitForSelector('[data-view="password"]:not([hidden])');
ok('first wallet: asks to create a password (two fields)', await p.isVisible('[data-pw2]'));
await p.fill('[data-wallet-name]', 'Spending');
await p.fill('[data-pw]', 'wallets pw 1'); await p.fill('[data-pw2]', 'wallets pw 1'); await p.click('[data-save]');
await until(p, '[data-address]', '', 60000);
ok('header shows the name', (await p.textContent('[data-name]')) === 'Spending');
const addrA = await p.textContent('[data-address]');
cli('sendtoaddress', addrA, '2'); mine();
ok('Spending: 2 NORTH', await spendable(p, '2'));

// ---- wallet B: add from recovery words; wrong password, then right one
const wordsB = newWords();
await p.click('[data-to="wallets"]');
await p.waitForSelector('[data-view="wallets"]:not([hidden])');
ok('wallet list shows one wallet, active', (await p.$$('[data-wallet-list] li')).length === 1 && (await p.$$('[data-wallet-list] li.active')).length === 1);
await p.click('[data-view="wallets"] [data-to="add"]');
await p.click('[data-view="add"] [data-to="restore"]');
ok('adding: no "replaces" warning', await p.isHidden('[data-restore-replaces]'));
await p.fill('[data-restore-words]', wordsB); await p.click('[data-restore]');
await p.waitForSelector('[data-view="password"]:not([hidden])');
ok('adding: asks only for the existing password', await p.isHidden('[data-pw2-row]') && (await p.textContent('[data-save]')) === 'Add wallet');
await p.fill('[data-wallet-name]', 'Savings');
await p.fill('[data-pw]', 'not the password'); await p.click('[data-save]');
ok('adding: wrong password refused', await until(p, '[data-pw-error]', 'Wrong password'));
await p.fill('[data-pw]', 'wallets pw 1'); await p.click('[data-save]');
await p.waitForFunction(() => document.querySelector('[data-name]').textContent === 'Savings', null, { timeout: 60000 });
await until(p, '[data-address]', '', 60000);
const addrB = await p.textContent('[data-address]');
ok('Savings opened with its own address', addrB !== addrA && addrB.startsWith('bcrt1z'), addrB);
cli('sendtoaddress', addrB, '3'); mine();
ok('Savings: 3 NORTH', await spendable(p, '3'));

// ---- duplicate refused
await p.click('[data-to="wallets"]'); await p.click('[data-view="wallets"] [data-to="add"]');
await p.click('[data-view="add"] [data-to="restore"]');
await p.fill('[data-restore-words]', wordsA); await p.click('[data-restore]');
await p.fill('[data-pw]', 'wallets pw 1'); await p.click('[data-save]');
ok('the same wallet twice is refused', await until(p, '[data-pw-error]', 'already here'));
await p.click('[data-view="password"]').catch(() => {});

// ---- list, switch, rename
await p.goto(url);
await p.waitForSelector('[data-view="open"]:not([hidden])', { timeout: 30000 });
await p.click('[data-to="wallets"]');
await p.waitForSelector('[data-view="wallets"]:not([hidden])');
const names = await p.$$eval('[data-wallet-list] .wname', (l) => l.map((x) => x.textContent));
ok('list: both wallets, Savings active', JSON.stringify(names) === '["Spending","Savings"]' && (await p.textContent('[data-wallet-list] li.active .wname')) === 'Savings', JSON.stringify(names));
await p.click('[data-wallet-list] li:first-child .info');
await p.waitForFunction(() => document.querySelector('[data-name]').textContent === 'Spending', null, { timeout: 30000 });
ok('switched to Spending: its balance', await spendable(p, '2'));
await p.click('[data-to="wallets"]');
await p.click('[data-wallet-list] li:first-child [data-rename]');
await p.fill('[data-rename-input]', 'Daily');
await p.press('[data-rename-input]', 'Enter');
await p.waitForFunction(() => document.querySelector('[data-wallet-list] li:first-child .wname')?.textContent === 'Daily', null, { timeout: 10000 }).catch(() => {});
ok('renamed to Daily (list and header)', (await p.textContent('[data-wallet-list] li:first-child .wname')) === 'Daily' && (await p.textContent('[data-name]')) === 'Daily');

// ---- lock, then one password unlocks both
await p.click('[data-to="open"]');
await p.click('[data-lock]');
await p.waitForSelector('[data-view="locked"]:not([hidden])');
await p.fill('[data-unlock-pw]', 'wallets pw 1'); await p.click('[data-unlock]');
await p.waitForSelector('[data-view="open"]:not([hidden])', { timeout: 30000 });
ok('unlocked: the active wallet (Daily) opens', (await p.textContent('[data-name]')) === 'Daily');
await p.click('[data-to="wallets"]');
await p.click('[data-wallet-list] li:nth-child(2) .info');
await p.waitForFunction(() => document.querySelector('[data-name]').textContent === 'Savings', null, { timeout: 30000 });
ok('the other wallet is unlocked too (Savings, 3)', await spendable(p, '3'));

// ---- pay from Savings through a page; the approval window offers both
const SHOP = cli('getnewaddress', '', 'bech32m');
await ctx.route('http://127.0.0.1:4400/shop.html', (r) => r.fulfill({ status: 200, contentType: 'text/html', body: `<!doctype html><button id="b">Pay</button><script>b.onclick=()=>window.truenorth.requestPayment('truenorth:${SHOP}?amount=0.5&label=Shop').then((r)=>{document.body.dataset.r=r.txid},(e)=>{document.body.dataset.r='err '+e.code})</script>` }));
// website payments are opt-in: turn them on in Settings first
await p.click('[data-to="settings"]'); await p.waitForSelector('[data-view="settings"]:not([hidden])');
await p.check('[data-sitepay]');
ok('website payments turned on', await until(p, '[data-sitepay-note]', 'On.'));
await p.click('[data-view="settings"] [data-to="open"]');
const shop = watch(await ctx.newPage());
await shop.goto('http://127.0.0.1:4400/shop.html');
await sleep(500);
const [ap] = await Promise.all([ctx.waitForEvent('page', { timeout: 15000 }), shop.click('#b')]);
watch(ap); await ap.waitForLoadState();
await ap.waitForFunction(() => document.querySelector('[data-from]')?.options.length === 2, null, { timeout: 30000 }).catch(() => {});
const opts = await ap.$$eval('[data-from] option', (l) => l.map((o) => [o.textContent, o.selected]));
ok('approval: "Pay from" lists both, Savings chosen', JSON.stringify(opts) === '[["Daily",false],["Savings",true]]', JSON.stringify(opts));
await ap.waitForFunction(() => !document.querySelector('[data-pay]').disabled, null, { timeout: 60000 }).catch(() => {});
ok('approval: balance is Savings\'s', (await ap.textContent('[data-r-have]')) === '3 NORTH', await ap.textContent('[data-r-have]'));
await ap.click('[data-pay]');
await shop.waitForFunction(() => document.body.dataset.r, null, { timeout: 30000 }).catch(() => {});
ok('paid from Savings', /^[0-9a-f]{64}$/.test(await shop.evaluate(() => document.body.dataset.r || '')));
mine();
ok('the shop received 0.5', cli('getreceivedbyaddress', SHOP) === '0.50000000');

// ---- remove Savings: Daily stays, still unlocked
await p.bringToFront();
await p.goto(url);
await p.waitForSelector('[data-view="open"]:not([hidden])', { timeout: 30000 });
await p.click('[data-to="settings"]');
ok('settings say which wallet', (await p.textContent('[data-settings-for]')) === 'For Savings');
await p.check('[data-forget-sure]'); await p.fill('[data-forget-pw]', 'wallets pw 1'); await p.click('[data-forget]');
await p.waitForFunction(() => document.querySelector('[data-name]').textContent === 'Daily', null, { timeout: 30000 }).catch(() => {});
ok('removed Savings: Daily open, no password asked', (await p.textContent('[data-name]')) === 'Daily' && await p.isVisible('[data-view="open"]'));
const left = await worker.evaluate(() => chrome.storage.local.get('wallets'));
ok('one wallet left in storage', left.wallets.list.length === 1 && left.wallets.list[0].name === 'Daily');
await ctx.close(); rmSync(profile, { recursive: true, force: true });

// ---- migration: a version-1 install (one wallet under `vault`) becomes "Wallet 1"
({ ctx, worker, profile, url } = await launch());
await worker.evaluate(async (words) => {
  const enc = new TextEncoder();
  const salt = crypto.getRandomValues(new Uint8Array(16)), iv = crypto.getRandomValues(new Uint8Array(12));
  const base = await crypto.subtle.importKey('raw', enc.encode('old pw 123'), 'PBKDF2', false, ['deriveKey']);
  const key = await crypto.subtle.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: 600000 }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt']);
  const data = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, enc.encode(words)));
  const b64 = (b) => btoa(String.fromCharCode(...b));
  await chrome.storage.local.set({ vault: { v: 1, kind: 'words', net: 'bcrt', iterations: 600000, salt: b64(salt), iv: b64(iv), data: b64(data) } });
}, wordsA);
p = watch(await ctx.newPage());
await p.goto(url);
await p.waitForSelector('[data-view="locked"]:not([hidden])', { timeout: 15000 });
await p.fill('[data-unlock-pw]', 'old pw 123'); await p.click('[data-unlock]');
await p.waitForSelector('[data-view="open"]:not([hidden])', { timeout: 30000 });
await until(p, '[data-address]', '', 60000);
ok('migrated (older) wallet: asked once about its backup', await until(p, '[data-backup-reminder]', 'recovery words'));
await p.click('[data-reminder-have]');
await p.reload(); await p.waitForSelector('[data-view="open"]:not([hidden])', { timeout: 30000 });
ok('"I have a backup": not asked again', await p.isHidden('[data-backup-reminder]'));
ok('migrated: opens as "Wallet 1" with the same coins', (await p.textContent('[data-name]')) === 'Wallet 1' && await spendable(p, '2'));
const migrated = await worker.evaluate(() => chrome.storage.local.get(null));
ok('migrated: old `vault` key gone, one wallet in `wallets`', !migrated.vault && migrated.wallets.list.length === 1);
await ctx.close(); rmSync(profile, { recursive: true, force: true });

ok('no script errors', errors.length === 0, errors[0]);
console.log(failures ? `${failures} FAILED` : 'ALL PASSED');
process.exit(failures ? 1 : 0);
