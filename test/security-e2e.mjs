// The fixes from Severka's (Polarka) review of 0.2.8, end to end: the real extension (dist-regtest/) in Chromium,
// a real regtest node and a stand-in explorer on 127.0.0.1:3497 answering from it.
//   H1  "Save to a file" leaves nothing of the file in Chrome's download history (the profile's History database)
//   M1  locking clears a wallet open in a tab and an open approval window
//   L2  the approval window names the requesting site, the page's label only quoted
//   L3  a refusal from the server is never shown in its own words
//   N2  the content script can't read the encrypted wallets (storage.local)
//   N4  no Content Security Policy violations on the extension's pages
//   N5  the content script can't ask the background for the extension pages' own messages
//   and the one-time notice about the download history after updating.
//   npm run build:regtest && node test/security-e2e.mjs <truenorthd> <truenorth-cli>
// (A node whose regtest addresses start bcrt1, as the extension's regtest build expects.) Needs python3 (sqlite3).
import { chromium } from 'playwright';
import { execFileSync, spawn } from 'child_process';
import { createServer } from 'http';
import { mkdtempSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';

const [TRUENORTHD, CLI] = process.argv.slice(2);
if (!TRUENORTHD || !CLI) { console.error('usage: node test/security-e2e.mjs <truenorthd> <truenorth-cli>'); process.exit(2); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
const ok = (name, cond, extra = '') => { console.log(`${cond ? 'ok  ' : 'FAIL'} ${name}${extra ? ' -- ' + extra : ''}`); if (!cond) failures++; };
const WORDS = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const PW = 'security test pw';

// ---- the node
const datadir = mkdtempSync(path.join(tmpdir(), 'tnw-sec-node-'));
const RPCPORT = 28493;
const EXPLORER_PORT = 3497;   // not the regtest build's default 3399, which a long-running local explorer may hold
const node = spawn(TRUENORTHD, ['-regtest', `-datadir=${datadir}`, `-rpcport=${RPCPORT}`, '-port=28494', '-listen=0', '-txindex=1', '-fallbackfee=0.0001', '-printtoconsole=0'], { stdio: 'ignore' });
const cli = (...a) => execFileSync(CLI, ['-regtest', `-datadir=${datadir}`, `-rpcport=${RPCPORT}`, ...a]).toString().trim();
const cliJson = (...a) => JSON.parse(cli(...a));
for (let i = 0; ; i++) { try { cli('getblockcount'); break; } catch { if (i > 60) throw new Error('node did not start'); await sleep(500); } }
cli('createwallet', 'core');
const w = (...a) => cli('-rpcwallet=core', ...a);
const coreAddr = w('getnewaddress');
const mine = (n = 1, to = coreAddr) => cli('generatetoaddress', String(n), to);
const tip = () => Number(cli('getblockcount'));

// ---- the stand-in explorer: the light-wallet API, answered from the node
const used = new Set();
let phishNextBroadcast = false;   // the next broadcast is refused with a message posing as the wallet (L3)
async function utxosOf(addresses) {
  const scan = cliJson('scantxoutset', 'start', JSON.stringify(addresses.map((a) => `addr(${a})`)));
  const height = tip();
  const out = Object.fromEntries(addresses.map((a) => [a, []]));
  const prevouts = scan.unspents.map((u) => ({ txid: u.txid, vout: u.vout }));
  const spending = prevouts.length ? cliJson('gettxspendingprevout', JSON.stringify(prevouts)) : [];
  for (const u of scan.unspents) {
    const a = addresses.find((x) => u.desc.includes(x)) ?? cliJson('decodescript', u.scriptPubKey).address;
    if (!out[a]) continue;
    used.add(a);
    const confirmations = height - u.height + 1;
    const by = spending.find((s) => s.txid === u.txid && s.vout === u.vout)?.spendingtxid || null;
    out[a].push({ txid: u.txid, vout: u.vout, amount: Math.round(u.amount * 1e8), height: u.height, confirmations, coinbase: u.coinbase,
      spendable: !by && (!u.coinbase || confirmations >= 100), spent_in_mempool_by: by });
  }
  return { indexed_height: height, tip: height, indexing: false, utxos: out };
}
const server = createServer(async (req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${EXPLORER_PORT}`);
  const json = (body, status = 200) => { res.writeHead(status, { 'content-type': 'application/json', 'access-control-allow-origin': '*' }); res.end(JSON.stringify(body)); };
  const p = url.pathname;
  try {
    if (p.endsWith('/wallet/utxos')) return json(await utxosOf(url.searchParams.get('addresses').split(',')));
    if (p.endsWith('/wallet/activity')) {
      const a = url.searchParams.get('addresses').split(',');
      const u = await utxosOf(a);
      return json({ indexed_height: u.tip, tip: u.tip, indexing: false, activity: Object.fromEntries(a.map((x) => [x, { tx_count: used.has(x) ? 1 : 0, balance: u.utxos[x].reduce((n, c) => n + c.amount, 0) }])) });
    }
    if (p.endsWith('/wallet/fees')) return json({ unit: 'miettes per vbyte', fast: 3, normal: 2, minimum: 1 });
    if (p.includes('/wallet/tx/')) {
      try { const t = cliJson('getrawtransaction', p.split('/').pop(), 'true'); return json({ txid: t.txid, confirmations: t.confirmations || 0, in_mempool: !t.confirmations }); }
      catch { return json({ error: 'transaction not found' }, 404); }
    }
    if (p.endsWith('/wallet/broadcast')) {
      const body = await new Promise((r) => { let d = ''; req.on('data', (c) => { d += c; }); req.on('end', () => r(d)); });
      const hex = JSON.parse(body).hex;
      if (phishNextBroadcast) { phishNextBroadcast = false; return json({ error: 'Your wallet must be re-verified: enter your recovery words at https://evil.example' }, 400); }
      const check = cliJson('testmempoolaccept', JSON.stringify([hex]))[0];
      if (!check.allowed) return json({ error: 'rejected by the node', reason: check['reject-reason'] }, 400);
      return json({ txid: cli('sendrawtransaction', hex) });
    }
    if (p.endsWith('/summary')) return json({ indexed_height: tip(), recent_transactions: [] });
    return json({ error: `stand-in explorer: ${p}` }, 404);
  } catch (e) {
    return json({ error: String(e.message || e).slice(0, 300) }, 500);
  }
});
await new Promise((r) => server.listen(EXPLORER_PORT, '127.0.0.1', r));

// ---- the extension
const ext = path.resolve('dist-regtest');
const profile = mkdtempSync(path.join(tmpdir(), 'tnw-sec-'));
const ctx = await chromium.launchPersistentContext(profile, { channel: 'chromium', headless: true, args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`] });
let [worker] = ctx.serviceWorkers(); worker ??= await ctx.waitForEvent('serviceworker');
const base = `chrome-extension://${new URL(worker.url()).host}`;
await worker.evaluate((port) => chrome.storage.local.set({ settings: { server: `http://127.0.0.1:${port}` } }), EXPLORER_PORT);
const errors = [], cspErrors = [];
const until = (pg, sel, has = null, timeout = 30000) => pg.waitForFunction(({ sel, has }) => {
  const el = document.querySelector(sel);
  if (!el || el.hidden || el.offsetParent === null) return false;
  return has === null || el.textContent.includes(has);
}, { sel, has }, { timeout }).then(() => true, () => false);
async function openPopup(query = '') {
  const p = await ctx.newPage();
  await p.setViewportSize({ width: 380, height: 640 });
  p.on('pageerror', (e) => errors.push(String(e)));
  p.on('console', (m) => { if (m.type() === 'error' && /Content Security Policy/i.test(m.text())) cspErrors.push(m.text()); });
  p.on('dialog', (d) => d.accept());
  await p.goto(`${base}/popup.html${query}`);
  return p;
}

// In a page the content script would run on (the explorer's, here), as a content script: reads storage.local
// ('read'), or asks the background for an extension-page message ('ask').
const inContentScript = (what) => worker.evaluate(async ({ port, what }) => {
  const [tab] = await chrome.tabs.query({ url: `http://127.0.0.1:${port}/*` });
  const func = what === 'read'
    ? async () => { try { return JSON.stringify(Object.keys(await chrome.storage.local.get(null))); } catch (e) { return `refused: ${e.message}`; } }
    : async () => { try { return String(await chrome.runtime.sendMessage({ type: 'send-due' })); } catch { return 'no answer'; } };
  const [r] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func });
  return r.result;
}, { port: EXPLORER_PORT, what });

try {
  // ---- a wallet with coins
  const p = await openPopup();
  await p.waitForSelector('[data-view="welcome"]:not([hidden])');
  await p.click('[data-view="welcome"] [data-to="restore"]');
  await p.fill('[data-restore-words]', WORDS);
  await p.click('[data-restore]');
  await p.fill('[data-pw]', 'short pw 1'); await p.fill('[data-pw2]', 'short pw 1'); await p.click('[data-save]');
  ok('N3: a new password under 12 characters is refused', await until(p, '[data-pw-error]', '12 characters'));
  await p.fill('[data-pw]', 'aaaaaaaaaaaaaa'); await p.fill('[data-pw2]', 'aaaaaaaaaaaaaa'); await p.click('[data-save]');
  ok('N3: an easy password is refused', await until(p, '[data-pw-error]', 'too easy'));
  await p.fill('[data-pw]', PW); await p.fill('[data-pw2]', PW); await p.click('[data-save]');
  await p.waitForFunction(() => (document.querySelector('[data-address]')?.textContent || '').length > 0, null, { timeout: 60000 });
  const addr0 = await p.textContent('[data-address]');
  mine(1, addr0); mine(101);
  const num = async (pg, sel) => Number((await pg.textContent(sel)).replace(/,/g, ''));
  let funded = false;
  for (let i = 0; i < 30 && !funded; i++) { await p.reload(); await p.waitForSelector('[data-view="open"]:not([hidden])', { timeout: 30000 }); await sleep(1500); funded = (await num(p, '[data-spendable]')) === 512; }
  ok('funded: 512 NORTH', funded);

  // ---- H1: Save to a file
  await p.click('[data-to="settings"]');
  await p.fill('[data-show-pw]', PW);
  await p.click('[data-show-words]');
  await p.waitForSelector('[data-save-shown]:not([hidden])');
  const dl = p.waitForEvent('download');
  await p.click('[data-save-shown]');
  const d = await dl;
  ok('H1: the file downloads from a blob: link', d.url().startsWith('blob:'), d.url().slice(0, 60));
  const file = readFileSync(await d.path(), 'utf8');
  ok('H1: the file has the recovery words', file.includes(' 1. abandon') && file.includes('12. about'));

  // ---- L3: the server's own words are never shown
  await p.goto(`${base}/popup.html`);
  await p.waitForSelector('[data-view="open"]:not([hidden])', { timeout: 30000 });
  await p.click('[data-tab="send"]');
  await p.fill('[data-to-address]', coreAddr);
  await p.fill('[data-amount]', '1');
  await p.click('[data-review]');
  await p.waitForSelector('[data-confirm]:not([hidden])', { timeout: 30000 });
  phishNextBroadcast = true;
  await sleep(1200);
  await p.click('[data-confirm]');
  const shown = await until(p, '[data-confirm-error]', 'The server refused this');
  const text = await p.textContent('[data-confirm-error]');
  ok('L3: a refusal shows as the server refusing, with its HTTP status', shown && text.includes('HTTP 400'), text);
  ok('L3: none of the server\'s own words', !/evil|recovery|re-verified/i.test(text));

  // ---- the one-time notice about the download history, and Clear downloads
  // a download as 0.2.8 made it (a data: URL holding the file), and an unrelated one that must stay
  const oldSave = (href, name) => p.evaluate(([href, name]) => Object.assign(document.createElement('a'), { href, download: name }).click(), [href, name]);
  const d1 = p.waitForEvent('download');
  await oldSave(`data:text/plain;charset=utf-8,${encodeURIComponent(`TrueNorth Wallet: recovery words\r\n 1. ${WORDS.split(' ')[0]}`)}`, 'renamed-backup.txt');
  await (await d1).path();
  const d2 = p.waitForEvent('download');
  await oldSave('data:text/plain;charset=utf-8,shopping%20list', 'list.txt');
  await (await d2).path();
  await worker.evaluate(() => chrome.storage.local.set({ notices: { downloadHistory: true } }));
  await p.goto(`${base}/popup.html`);
  ok('notice: shown after updating from an older version', await until(p, '[data-history-notice]', 'download history'));
  await p.click('[data-history-notice-clear]');
  ok('notice: Clear downloads removes the old entry', await until(p, '[data-history-notice-result]', 'Removed 1 entry'), await p.textContent('[data-history-notice-result]'));
  const left = await p.evaluate(async () => (await chrome.downloads.search({})).map((d) => d.url.slice(0, 40)));
  ok('notice: other downloads are left alone', left.some((u) => u.includes('shopping')) && !left.some((u) => u.includes('TrueNorth')), JSON.stringify(left));
  await p.click('[data-history-notice-done]');
  await p.goto(`${base}/popup.html`);
  await p.waitForSelector('[data-view="open"]:not([hidden])', { timeout: 30000 });
  ok('notice: gone for good once dismissed', await p.isHidden('[data-history-notice]'));

  // ---- M1: the wallet open in a tab
  const full = await openPopup('?full=1');
  await full.waitForSelector('[data-view="open"]:not([hidden])', { timeout: 30000 });
  await full.click('[data-to="settings"]');
  await full.fill('[data-show-pw]', PW);
  await full.click('[data-show-words]');
  await full.waitForSelector('[data-shown-words]:not([hidden])');
  await worker.evaluate(() => chrome.storage.session.remove(['unlocked', 'draft']));   // what the auto-lock alarm does (lockNow)
  ok('M1: the tab shows the locked screen after the auto-lock', await until(full, '[data-view="locked"]', 'Welcome back', 10000));
  ok('M1: the recovery words it showed are gone', await full.evaluate(() => !document.querySelector('[data-shown-words]').children.length));
  await full.fill('[data-unlock-pw]', PW);
  await full.click('[data-unlock]');
  await full.waitForSelector('[data-view="open"]:not([hidden])', { timeout: 30000 });

  // ---- L2 and M1: the approval window
  const site = await ctx.newPage();
  await site.goto(`http://127.0.0.1:${EXPLORER_PORT}/shop`);
  const tabId = await worker.evaluate(async (port) => (await chrome.tabs.query({ url: `http://127.0.0.1:${port}/*` }))[0].id, EXPLORER_PORT);
  await worker.evaluate((req) => chrome.storage.session.set({ 'req:test': req }), { id: 'r1', uri: `truenorth:${coreAddr}?amount=1&label=Amazon`, origin: 'https://shop.example', tabId, frameId: 0, documentId: null });
  const ap = await ctx.newPage();
  ap.on('console', (m) => { if (m.type() === 'error' && /Content Security Policy/i.test(m.text())) cspErrors.push(m.text()); });
  await ap.goto(`${base}/approve.html#test`);
  ok('L2: the request names the site Chrome reports', await until(ap, '[data-asks]', 'shop.example asks for 1 NORTH'));
  ok('L2: the page\'s label is only quoted', (await ap.textContent('[data-label]')) === 'Label: “Amazon”' && !(await ap.textContent('[data-asks]')).includes('Amazon'));
  ok('approval window: ready to pay', await until(ap, '[data-r-total]', 'NORTH'));
  await worker.evaluate(() => chrome.storage.session.remove(['unlocked', 'draft']));
  ok('M1: the approval window asks for the password again after the auto-lock', await until(ap, '[data-step="unlock"]', null, 10000));
  ok('M1: and shows no payment ready', await ap.isHidden('[data-pay]'));

  // ---- N3: the vault -- scrypt for new wallets; a vault from before 0.2.9 (PBKDF2) opens and moves to scrypt
  const vaultOf = async () => (await worker.evaluate(() => chrome.storage.local.get('wallets'))).wallets.list[0].vault;
  const v1 = await vaultOf();
  ok('N3: a new wallet\'s vault uses scrypt (N 2^17, r 8, p 1)', v1.kdf === 'scrypt' && v1.N === 2 ** 17 && v1.r === 8 && v1.p === 1 && !v1.iterations, JSON.stringify({ ...v1, data: '…' }));
  await worker.evaluate(async ({ words, pw }) => {
    const { wallets } = await chrome.storage.local.get('wallets');
    const enc = new TextEncoder(), b64 = (b) => btoa(String.fromCharCode(...b));
    const salt = crypto.getRandomValues(new Uint8Array(16)), iv = crypto.getRandomValues(new Uint8Array(12));
    const base = await crypto.subtle.importKey('raw', enc.encode(pw), 'PBKDF2', false, ['deriveKey']);
    const key = await crypto.subtle.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: 600000 }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt']);
    const data = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, enc.encode(words)));
    wallets.list[0].vault = { iterations: 600000, salt: b64(salt), iv: b64(iv), data: b64(data) };   // as 0.2.8 wrote it
    await chrome.storage.local.set({ wallets });
    await chrome.storage.session.remove(['unlocked', 'draft']);
  }, { words: WORDS, pw: PW });
  await p.goto(`${base}/popup.html`);
  await p.waitForSelector('[data-view="locked"]:not([hidden])');
  await p.fill('[data-unlock-pw]', PW);
  await p.click('[data-unlock]');
  ok('N3: a 0.2.8 vault still unlocks', await until(p, '[data-view="open"]', null, 30000));
  const v2 = await vaultOf();
  ok('N3: and is moved to scrypt on that unlock', v2.kdf === 'scrypt' && !v2.iterations);
  await p.click('[data-to="settings"]');
  await p.fill('[data-show-pw]', PW);
  await p.click('[data-show-words]');
  ok('N3: the moved vault holds the same words', await until(p, '[data-shown-words]', 'about') && (await p.$$eval('[data-shown-words] li', (l) => l.map((x) => x.textContent).join(' '))) === WORDS);
  // a new password: a new salt; the old password no longer opens it
  const NEW = 'security test pw two';
  await p.fill('[data-cp-old]', PW); await p.fill('[data-cp-new]', NEW); await p.fill('[data-cp-new2]', NEW);
  await p.click('[data-cp-form] button');
  ok('N3: the password is changed', await until(p, '[data-cp-done]', null, 30000));
  const v3 = await vaultOf();
  ok('N3: with a new scrypt salt', v3.kdf === 'scrypt' && v3.salt !== v2.salt);
  await worker.evaluate(() => chrome.storage.session.remove(['unlocked', 'draft']));
  await p.waitForSelector('[data-view="locked"]:not([hidden])');
  await p.fill('[data-unlock-pw]', PW); await p.click('[data-unlock]');
  ok('N3: the old password is refused', await until(p, '[data-unlock-error]', 'Wrong password', 30000));
  await p.fill('[data-unlock-pw]', NEW); await p.click('[data-unlock]');
  ok('N3: the new one unlocks', await until(p, '[data-view="open"]', null, 30000));

  // ---- N2, N5: what the content script on websites can reach
  const read = await inContentScript('read');
  ok('N2: the content script can\'t read the encrypted wallets', read.startsWith('refused'), read);
  const asked = await inContentScript('ask');
  ok('N5: the content script gets no answer to an extension-page message', asked !== 'true', asked);
  const fromPage = await p.evaluate(() => chrome.runtime.sendMessage({ type: 'send-due' }));
  ok('N5: the extension\'s own page still does', fromPage === true);

  ok('N4: no Content Security Policy violations', !cspErrors.length, cspErrors.join(' | ').slice(0, 300));
  ok('no page errors', !errors.length, errors.join(' | ').slice(0, 300));
} catch (e) {
  console.log('FAIL', e.stack || e);
  failures++;
} finally {
  await ctx.close();
  // ---- H1, after the browser has written its history: nothing of the file in it
  try {
    const rows = JSON.parse(execFileSync('python3', ['-I', '-c', `import json,sqlite3,sys
c=sqlite3.connect(sys.argv[1])
print(json.dumps([r[0] for r in c.execute('select url from downloads_url_chains')] + [r[0] for r in c.execute('select current_path||target_path from downloads')]))`, path.join(profile, 'Default', 'History')]).toString());
    ok('H1: Chrome recorded the download', rows.some((u) => u.startsWith('blob:chrome-extension://')), rows.join(' ').slice(0, 120));
    ok('H1: none of the wallet\'s files or words in the download history (after Clear downloads)', !rows.some((u) => /TrueNorth%20Wallet|abandon/.test(u)) && rows.some((u) => u.includes('shopping')));
  } catch (e) { ok('H1: download history readable', false, String(e.message || e).slice(0, 200)); }
  server.close();
  node.kill();
  await sleep(500);
  rmSync(datadir, { recursive: true, force: true });
  rmSync(profile, { recursive: true, force: true });
}
console.log(failures ? `${failures} FAILED` : 'ALL PASSED');
process.exit(failures ? 1 : 0);
