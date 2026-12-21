// Escrow with the wallet switcher: three wallets in ONE browser profile (the user's QA setup). Was: three people (buyer, seller, referee), each with the real extension (dist-regtest/) in their
// own Chromium profile, a real regtest node, and the stand-in explorer on 127.0.0.1:3499 answering from it.
// Keys are shared, the escrow is made and added from its details, paid into, paid out by two of the three
// (each in their own browser), with tampered and wrong requests refused. Starts and stops its own node.
//   npm run build:regtest && node test/escrow-e2e.mjs <truenorthd> <truenorth-cli>
import { chromium } from 'playwright';
import { execFileSync, spawn } from 'child_process';
import { createServer } from 'http';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';

const [TRUENORTHD, CLI] = process.argv.slice(2);
if (!TRUENORTHD || !CLI) { console.error('usage: node test/escrow-e2e.mjs <truenorthd> <truenorth-cli>'); process.exit(2); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
const ok = (name, cond, extra = '') => { console.log(`${cond ? 'ok  ' : 'FAIL'} ${name}${extra ? ' -- ' + extra : ''}`); if (!cond) failures++; };

// ---- the node
const datadir = mkdtempSync(path.join(tmpdir(), 'tnw-escrow-node-'));
const RPCPORT = 28473;
const EXPLORER_PORT = 3499;   // not the regtest build's default 3399, which a long-running local explorer may hold
const node = spawn(TRUENORTHD, ['-regtest', `-datadir=${datadir}`, `-rpcport=${RPCPORT}`, '-port=28474', '-listen=0', '-txindex=1', '-fallbackfee=0.0001', '-printtoconsole=0'], { stdio: 'ignore' });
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

const N = 100_000_000;
mine(101);   // spendable coins for the node's own wallet

// ---- the extension: three browser profiles, one person each
const ext = path.resolve('dist-regtest');
const errors = [];
const until = (pg, sel, has = null, timeout = 30000) => pg.waitForFunction(({ sel, has }) => {
  const el = document.querySelector(sel);
  if (!el || el.hidden || el.offsetParent === null) return false;
  return has === null || el.textContent.includes(has);
}, { sel, has }, { timeout }).then(() => true, () => false);

const WORDS = { A: 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about',
  B: 'legal winner thank year wave sausage worth useful legal winner thank yellow',
  C: 'letter advice cage absurd amount doctor acoustic avoid letter advice cage above' };
const profile = mkdtempSync(path.join(tmpdir(), 'tnw-escrow-switch-'));
const ctx = await chromium.launchPersistentContext(profile, { channel: 'chromium', headless: true, args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`] });
try {
  let [worker] = ctx.serviceWorkers(); worker ??= await ctx.waitForEvent('serviceworker');
  const base = `chrome-extension://${new URL(worker.url()).host}`;
  await worker.evaluate((port) => chrome.storage.local.set({ settings: { server: `http://127.0.0.1:${port}` } }), EXPLORER_PORT);
  const p = await ctx.newPage();
  await p.setViewportSize({ width: 380, height: 640 });
  p.on('pageerror', (e) => errors.push(String(e)));
  p.on('dialog', (d) => d.accept());
  await p.addInitScript(() => { window.copied = null; navigator.clipboard.writeText = async (t) => { window.copied = t; }; });
  await p.goto(`${base}/popup.html`);
  const openReady = () => p.waitForFunction(() => (document.querySelector('[data-address]')?.textContent || '').length > 0 && !document.querySelector('[data-view="open"]').hidden, null, { timeout: 60000 });
  // A: first wallet
  await p.waitForSelector('[data-view="welcome"]:not([hidden])');
  await p.click('[data-view="welcome"] [data-to="restore"]');
  await p.fill('[data-restore-words]', WORDS.A); await p.click('[data-restore]');
  await p.fill('[data-pw]', 'switch pw 1 ok'); await p.fill('[data-pw2]', 'switch pw 1 ok'); await p.click('[data-save]');
  await openReady();
  const ids = {};
  ids.A = (await worker.evaluate(() => chrome.storage.local.get('wallets'))).wallets.active;
  for (const n of ['B', 'C']) {
    await p.click('[data-to="wallets"].account-name');
    await p.click('[data-view="wallets"] [data-to="add"]');
    await p.click('[data-view="add"] [data-to="restore"]');
    await p.fill('[data-restore-words]', WORDS[n]); await p.click('[data-restore]');
    if (await p.isVisible('[data-pw]')) await p.fill('[data-pw]', 'switch pw 1 ok');
    if (await p.isVisible('[data-pw2]')) await p.fill('[data-pw2]', 'switch pw 1 ok');
    await p.click('[data-save]');
    await openReady(); await sleep(500);
    ids[n] = (await worker.evaluate(() => chrome.storage.local.get('wallets'))).wallets.active;
  }
  ok('three different wallets', new Set(Object.values(ids)).size === 3, JSON.stringify(ids));
  const switchTo = async (n) => {
    await p.click('[data-to="wallets"].account-name');
    await p.click(`[data-wallet-list] li[data-wallet-id="${ids[n]}"]`);
    await openReady(); await sleep(1500);
  };
  const openEscrow = async () => { await p.click('[data-tab="send"]'); await p.click('[data-to-escrow]'); await p.waitForSelector('[data-view="escrow"]:not([hidden])'); await sleep(1500); };
  const keys = {};
  for (const n of ['A', 'B', 'C']) { await switchTo(n); await openEscrow(); keys[n] = (await p.textContent('[data-e-mykey]')).trim(); }
  ok('three different escrow keys', new Set(Object.values(keys)).size === 3, JSON.stringify(keys));
  // A creates
  await switchTo('A'); await openEscrow();
  await p.click('[data-e-keys-alt] summary');
  await p.fill('[data-e-label]', 'Switch test'); await p.fill('[data-e-key1]', keys.B); await p.fill('[data-e-key2]', keys.C);
  await p.click('[data-e-create] button[type="submit"]');
  ok('A created it', await until(p, '[data-escrows] li', 'Switch test'), await p.textContent('[data-e-create-error]'));
  const st = await worker.evaluate(() => chrome.storage.local.get('escrows'));
  const escrow = st.escrows[ids.A][0];
  await p.click(`[data-e-copy-details="${escrow.address}"]`);
  const details = await p.evaluate(() => window.copied);
  ok('details copied', details?.startsWith('truenorth-escrow:'));
  for (const n of ['B', 'C']) {
    await switchTo(n); await openEscrow();
    await p.fill('[data-e-details]', details); await p.click('[data-e-add] button[type="submit"]');
    const added = await until(p, '[data-escrows] li', 'Switch test', 10000);
    ok(`${n} adds it`, added, await p.textContent('[data-e-add-error]'));
  }
  console.log('stored escrows per wallet:', JSON.stringify(Object.fromEntries(Object.entries((await worker.evaluate(() => chrome.storage.local.get('escrows'))).escrows).map(([k, v]) => [Object.keys(ids).find((n) => ids[n] === k) || k, v.map((x) => x.label)]))));
  w('sendtoaddress', escrow.address, '10'); mine(1);
  for (const n of ['A', 'B', 'C']) {
    await switchTo(n);
    ok(`${n}: Activity shows the escrow`, await until(p, `[data-h-escrow="${escrow.address}"]`, '10', 15000));
    if (process.env.SHOTS) await p.screenshot({ path: `${process.env.SHOTS}/switch-${n}.png`, fullPage: true });
    await openEscrow();
    ok(`${n}: Escrow screen shows it with 10`, await until(p, `[data-escrows] li[data-escrow="${escrow.address}"] .num`, '10', 15000));
  }
  // text left in A's Escrow screen doesn't follow into B
  await switchTo('A'); await openEscrow();
  await p.fill('[data-e-req-in]', 'truenorth-escrow-request:left-over'); await p.fill('[data-e-details]', 'truenorth-escrow:left-over');
  await switchTo('B'); await openEscrow();
  ok('switching wallets clears the Escrow screen\'s boxes', (await p.inputValue('[data-e-req-in]')) === '' && (await p.inputValue('[data-e-details]')) === '');
  // a wallet without the escrow: switching to it from one with it never shows the escrow, not even for a moment
  await worker.evaluate(async (id) => { const { escrows } = await chrome.storage.local.get('escrows'); delete escrows[id]; await chrome.storage.local.set({ escrows }); }, ids.C);
  await switchTo('A'); await switchTo('B');
  ok('B still shows it', await until(p, `[data-h-escrow="${escrow.address}"]`, '10', 15000));
  await p.click('[data-to="wallets"].account-name');
  const watch = p.evaluate(() => new Promise((res) => { let seen = false; const t0 = Date.now();
    const tick = () => { const el = document.querySelector('[data-h-escrows]'); if (el && !el.hidden && el.offsetParent !== null) seen = true; if (Date.now() - t0 < 5000) requestAnimationFrame(tick); else res(seen); }; tick(); }));
  await p.click(`[data-wallet-list] li[data-wallet-id="${ids.C}"]`);
  ok('switching to a wallet without it never shows the previous wallet\'s escrow', !(await watch));
  // ---- Activity's Refresh: a new payment shows at once, not at the next 30-second refresh (this test's
  // explorer stand-in has no history list, so the balance is what's checked)
  await openReady(); await sleep(1500);
  await p.click('[data-tab="receive"]');
  const cAddr = (await p.textContent('[data-address]')).trim();
  await p.click('[data-tab="history"]');
  ok('Activity says when it last updated', await until(p, '[data-h-updated]', 'Updated', 10000));
  ok('the balance doesn\'t include the payment yet', !(await p.textContent('[data-spendable]')).includes('3.21'), await p.textContent('[data-spendable]'));
  w('sendtoaddress', cAddr, '3.21'); mine(1);
  await sleep(2500);   // the explorer stand-in sees the block
  const t0 = Date.now();
  await p.click('[data-h-refresh]');
  const shown = await until(p, '[data-spendable]', '3.21', 8000);
  ok('Refresh shows a new payment straight away', shown && Date.now() - t0 < 8000, `${Date.now() - t0} ms`);
  ok('the button is ready again afterwards', await p.waitForFunction(() => { const b = document.querySelector('[data-h-refresh]'); return !b.disabled && b.textContent.trim() === 'Refresh'; }, null, { timeout: 10000 }).then(() => true, () => false));
  ok('no page errors', errors.length === 0, errors.join(' | '));
} catch (e) { ok('exception', false, String(e.stack || e).slice(0, 600)); }
finally {
  await ctx.close().catch(() => {});
  server.close(); try { cli('stop'); } catch {}
  await sleep(1500); rmSync(datadir, { recursive: true, force: true });
  console.log(failures ? `${failures} FAILED` : 'ALL PASSED'); process.exit(failures ? 1 : 0);
}
