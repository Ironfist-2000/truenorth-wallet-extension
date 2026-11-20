// End to end for "Import a TrueNorth Core wallet": makes a fresh regtest Core wallet, funds a
// north1z-style (qrh) address 35 addresses in (past a words wallet's 20-address look-ahead) and a
// Taproot address (which the extension doesn't import), imports it through the popup, spends from
// the extension and checks Core sees the same coins.
//   npm run build:regtest && node test/core-import-e2e.mjs <truenorth-cli> <regtest datadir>
import { chromium } from 'playwright';
import { execFileSync } from 'child_process';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';

const [CLI, DATADIR] = process.argv.slice(2);
if (!CLI || !DATADIR) { console.error('usage: node test/core-import-e2e.mjs <truenorth-cli> <regtest datadir>'); process.exit(2); }
const run = (...a) => execFileSync(CLI, ['-regtest', `-datadir=${DATADIR}`, ...a]).toString().trim();
const core = (...a) => run('-rpcwallet=core', ...a);
const SRC = `import-src-${Date.now()}`;
const src = (...a) => run(`-rpcwallet=${SRC}`, ...a);
const mine = (n = 1) => core('generatetoaddress', String(n), core('getnewaddress'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
const ok = (name, cond, extra = '') => { console.log(`${cond ? 'ok  ' : 'FAIL'} ${name}${extra ? ' -- ' + extra : ''}`); if (!cond) failures++; };
const until = (pg, sel, has = null, timeout = 20000) => pg.waitForFunction(({ sel, has }) => {
  const el = document.querySelector(sel);
  if (!el || el.hidden || el.offsetParent === null) return false;
  return has === null || (has === '' ? el.textContent.length > 0 : el.textContent.includes(has));
}, { sel, has }, { timeout }).then(() => true, () => false);

// ---- a Core wallet with coins 35 addresses in, and on a Taproot address
run('createwallet', SRC);
const addrs = Array.from({ length: 36 }, () => src('getnewaddress'));   // default type: qrh
ok('Core hands out qrh addresses by default', addrs.every((a) => a.startsWith('bcrt1z')), addrs[0]);
const deep = addrs[35];
core('sendtoaddress', deep, '3');
core('sendtoaddress', src('getnewaddress', '', 'bech32m'), '1');        // Taproot: not imported
mine();
const json = src('listdescriptors', 'true');
const pub = src('listdescriptors');

const ext = path.resolve('dist-regtest');
const profile = mkdtempSync(path.join(tmpdir(), 'tnw-core-'));
const ctx = await chromium.launchPersistentContext(profile, {
  channel: 'chromium', headless: true,
  args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`],
});
let [worker] = ctx.serviceWorkers(); worker ??= await ctx.waitForEvent('serviceworker');
const p = await ctx.newPage();
const errors = [];
p.on('pageerror', (e) => errors.push(String(e)));
p.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
await p.goto(`chrome-extension://${new URL(worker.url()).host}/popup.html`);
await p.waitForSelector('[data-view="welcome"]:not([hidden])');
await p.click('[data-view="welcome"] [data-to="core"]');

// ---- bad input
await p.fill('[data-core-text]', pub); await p.click('[data-core-import]');
ok('watch-only (public) descriptors refused', await until(p, '[data-core-error]', 'public'));
const qrhLine = JSON.parse(json).descriptors.find((d) => d.desc.startsWith('qrh(') && !d.internal).desc;
const tampered = qrhLine.replace(/#(.)/, (m, c) => `#${c === 'a' ? 'b' : 'a'}`);
await p.fill('[data-core-text]', tampered); await p.click('[data-core-import]');
ok('changed checksum refused', await until(p, '[data-core-error]', 'checksum'));
await p.fill('[data-core-text]', JSON.stringify({ descriptors: JSON.parse(json).descriptors.filter((d) => !d.desc.startsWith('qrh(')) }));
await p.click('[data-core-import]');
ok('only older address types: explained', await until(p, '[data-core-error]', 'older address types'));

// ---- the real thing: the whole listdescriptors output
ok('import screen warns that listdescriptors true prints the master private key', (await p.textContent('[data-view="core"]')).includes('prints your Core wallet\'s master private key'));
ok('import screen unlocks with -stdinwalletpassphrase', (await p.textContent('[data-view="core"]')).includes('-stdinwalletpassphrase walletpassphrase 60'));
await p.fill('[data-core-text]', json); await p.click('[data-core-import]');
ok('pasted descriptors cleared from the box', (await p.inputValue('[data-core-text]')) === '');
await p.waitForSelector('[data-view="password"]:not([hidden])');
ok('the pasted key is cleared from the screen', (await p.inputValue('[data-core-text]')) === '');
await p.fill('[data-pw]', 'core import pw'); await p.fill('[data-pw2]', 'core import pw'); await p.click('[data-save]');
await p.waitForSelector('[data-view="open"]:not([hidden])', { timeout: 60000 });
const stored = await worker.evaluate(() => chrome.storage.local.get(null));
ok('Core import: backup reminder shown', await until(p, '[data-backup-reminder]', 'private key'));
ok('vault marked as a Core wallet, key encrypted', stored.wallets?.list?.[0]?.kind === 'core' && !JSON.stringify(stored).includes('prv'));
let spendable = '';
for (let i = 0; i < 30 && spendable !== '3'; i++) {
  await p.waitForFunction(() => document.querySelector('[data-spendable]').textContent.trim() !== '–', null, { timeout: 60000 }).catch(() => {});
  spendable = (await p.textContent('[data-spendable]')).trim();
  if (spendable !== '3') { await sleep(2000); await p.reload(); await p.waitForSelector('[data-view="open"]:not([hidden])', { timeout: 30000 }); }
}
ok('found the coins 35 addresses in; Taproot coins not counted', spendable === '3', spendable);
const firstReceive = await p.textContent('[data-address]');
ok('next receive address is Core\'s next unused one', firstReceive === src('getnewaddress'), firstReceive);

// ---- spend from the extension; Core sees it
const shop = core('getnewaddress', '', 'bech32m');
await p.click('[data-tab="send"]');
await p.fill('[data-to-address]', shop); await p.fill('[data-amount]', '1.5'); await p.click('[data-review]');
await p.waitForSelector('[data-review-box]:not([hidden])', { timeout: 20000 });
await p.click('[data-confirm]');
await p.waitForSelector('[data-sent]:not([hidden])', { timeout: 30000 });
mine();
ok('the shop received 1.5', core('getreceivedbyaddress', shop) === '1.50000000');
const coreBal = Number(JSON.parse(src('getbalances')).mine.trusted);
ok(`Core's wallet sees the spend and the change (${coreBal})`, coreBal > 2.49 && coreBal < 2.5, String(coreBal));

// ---- settings show the private key, not words
await p.click('[data-to="settings"]');
ok('settings: backup is the private key', (await p.textContent('[data-backup-title]')) === 'Private key');
await p.fill('[data-show-pw]', 'core import pw'); await p.click('[data-show-words]');
await until(p, '[data-shown-key]');
const shown = await p.$$eval('[data-shown-key] pre', (l) => l.map((x) => x.textContent));
const coreQrh = JSON.parse(json).descriptors.filter((d) => d.desc.startsWith('qrh(')).map((d) => d.desc).sort();
const [dl] = await Promise.all([p.waitForEvent('download', { timeout: 10000 }), p.click('[data-save-shown]')]);
const savedKey = await (await import('fs')).promises.readFile(await dl.path(), 'utf8');
ok('Core key saved to a file (both descriptors)', coreQrh.every((d) => savedKey.includes(d)));
await p.click('[data-view="settings"] [data-to="open"]');
ok('after saving the key: reminder gone', await p.isHidden('[data-backup-reminder]'));
await p.click('[data-to="settings"]');
ok('shown descriptors match Core\'s exactly (with checksums)', JSON.stringify(shown.slice().sort()) === JSON.stringify(coreQrh), shown[0]?.slice(0, 20));

ok('no script or CSP errors', errors.length === 0, errors[0]);
await ctx.close();
rmSync(profile, { recursive: true, force: true });
run('unloadwallet', SRC);
console.log(failures ? `${failures} FAILED` : 'ALL PASSED');
process.exit(failures ? 1 : 0);
