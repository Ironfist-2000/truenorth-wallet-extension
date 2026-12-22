// The permanent address end to end: the real extension (dist-regtest/) in Chromium, a real regtest node,
// and a small stand-in explorer on 127.0.0.1:3499 (set as the extension's server) answering from that node.
// Set in Settings (one of the wallet's own addresses only); when sending, "Return the change to my permanent
// address" is offered and ticked by default; ticked, the change (or a scheduled split's rest) goes there.
//   npm run build:regtest && node test/permanent-e2e.mjs <truenorthd> <truenorth-cli>
// (A node whose regtest addresses start bcrt1, as the extension's regtest build expects.)
import { chromium } from 'playwright';
import { execFileSync, spawn } from 'child_process';
import { createServer } from 'http';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';

const [TRUENORTHD, CLI] = process.argv.slice(2);
if (!TRUENORTHD || !CLI) { console.error('usage: node test/scheduled-e2e.mjs <truenorthd> <truenorth-cli>'); process.exit(2); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
const ok = (name, cond, extra = '') => { console.log(`${cond ? 'ok  ' : 'FAIL'} ${name}${extra ? ' -- ' + extra : ''}`); if (!cond) failures++; };

// ---- the node
const datadir = mkdtempSync(path.join(tmpdir(), 'tnw-perm-node-'));
const RPCPORT = 28463;
const EXPLORER_PORT = 3499;   // not the regtest build's default 3399, which a long-running local explorer may hold
const node = spawn(TRUENORTHD, ['-regtest', `-datadir=${datadir}`, `-rpcport=${RPCPORT}`, '-port=28464', '-listen=0', '-txindex=1', '-fallbackfee=0.0001', '-printtoconsole=0'], { stdio: 'ignore' });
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
let refuseNextBroadcast = false;   // the next broadcast fails (to test falling back when the split can't be sent)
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
      if (refuseNextBroadcast) { refuseNextBroadcast = false; return json({ error: 'the explorer is busy' }, 503); }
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
const profile = mkdtempSync(path.join(tmpdir(), 'tnw-perm-'));
const ctx = await chromium.launchPersistentContext(profile, { channel: 'chromium', headless: true, args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`] });
let [worker] = ctx.serviceWorkers(); worker ??= await ctx.waitForEvent('serviceworker');
const base = `chrome-extension://${new URL(worker.url()).host}`;
await worker.evaluate((port) => chrome.storage.local.set({ settings: { server: `http://127.0.0.1:${port}` } }), EXPLORER_PORT);
const errors = [];
const until = (pg, sel, has = null, timeout = 30000) => pg.waitForFunction(({ sel, has }) => {
  const el = document.querySelector(sel);
  if (!el || el.hidden || el.offsetParent === null) return false;
  return has === null || el.textContent.includes(has);
}, { sel, has }, { timeout }).then(() => true, () => false);
async function openPopup() {
  const p = await ctx.newPage();
  await p.setViewportSize({ width: 380, height: 640 });
  p.on('pageerror', (e) => errors.push(String(e)));
  p.on('dialog', (d) => d.accept());
  await p.goto(`${base}/popup.html`);
  return p;
}
const stored = () => worker.evaluate(() => chrome.storage.local.get(['scheduled', 'outgoing', 'wallets', 'kept', 'locks']));
// as the popup asks (a worker's own messages don't reach its own listeners)
let page = null;
const sendDue = () => page.evaluate(() => chrome.runtime.sendMessage({ type: 'send-due' }));
const N = 100_000_000;

try {
  let p = await openPopup();
  page = await openPopup();
  await p.waitForSelector('[data-view="welcome"]:not([hidden])');
  await p.click('[data-view="welcome"] [data-to="restore"]');
  await p.fill('[data-restore-words]', 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about');
  await p.click('[data-restore]');
  await p.fill('[data-pw]', 'keep test 1 pw'); await p.fill('[data-pw2]', 'keep test 1 pw'); await p.click('[data-save]');
  await p.waitForFunction(() => (document.querySelector('[data-address]')?.textContent || '').length > 0, null, { timeout: 60000 });
  const addr0 = await p.textContent('[data-address]');
  mine(1, addr0);
  const reopen = async () => { await p.reload(); await p.waitForSelector('[data-view="open"]:not([hidden])', { timeout: 30000 }); };
  const num = async (sel) => Number((await p.textContent(sel)).replace(/,/g, ''));
  const reloadUntil = async (fn) => { for (let i = 0; i < 30; i++) { await reopen(); await sleep(1500); if (await fn()) return true; } return false; };
  await reloadUntil(async () => (await p.textContent('[data-address]')) !== addr0);
  const addr1 = await p.textContent('[data-address]');
  mine(1, addr1);
  mine(101);
  w('sendtoaddress', addr1, '100'); mine(1);
  ok('funded: 512 on one address, 612 on another', await reloadUntil(async () => (await num('[data-spendable]')) === 1124));
  const walletId = (await stored()).wallets.list[0].id;
  const decoded = (txid) => cliJson('decoderawtransaction', cli('getrawtransaction', txid));
  const prevAddr = (vin) => decoded(vin.txid).vout[vin.vout].scriptPubKey.address;

  // ---- no permanent address: no box
  await p.click('[data-tab="send"]');
  ok('no permanent address: no "return the change" box', await p.isHidden('[data-to-permanent-row]'));

  // ---- set one in Settings: picked from the wallet's addresses; another wallet's is refused
  await p.click('[data-to="settings"]');
  await p.waitForSelector('[data-view="settings"]:not([hidden])');
  const options = await p.$$eval('[data-perm-select] option', (o) => o.map((x) => x.value).filter(Boolean));
  ok('the list offers the wallet\'s addresses', options.includes(addr0) && options.includes(addr1));
  await p.fill('[data-perm-input]', w('getnewaddress'));
  await p.click('[data-perm-form] button[type="submit"]');
  ok('another wallet\'s address is refused (change there would be lost)', await until(p, '[data-perm-error]', 'isn\'t one of this wallet\'s addresses'));
  await p.selectOption('[data-perm-select]', addr0);
  await p.click('[data-perm-form] button[type="submit"]');
  ok('set from the list, and shown', await until(p, '[data-perm-current]', addr0));
  if (process.env.SHOTS) await p.screenshot({ path: `${process.env.SHOTS}/perm-settings.png`, fullPage: true });
  ok('the Settings page stays within the popup\'s width', await p.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    String(await p.evaluate(() => `${document.documentElement.scrollWidth} > ${window.innerWidth}`)));
  await p.click('[data-view="settings"] [data-to="open"]');
  await reopen();

  // ---- ticked by default: the change goes to the permanent address
  await p.click('[data-tab="send"]');
  ok('the box appears, ticked by default', await p.isVisible('[data-to-permanent]') && await p.isChecked('[data-to-permanent]'));
  const to1 = w('getnewaddress');
  await p.fill('[data-to-address]', to1);
  await p.fill('[data-amount]', '50');
  const amountIn = (t) => Number(String(t).replace(/,/g, '').match(/[\d.]+/)[0]);
  const before = amountIn(await p.textContent('[data-spendable]'));
  await p.click('[data-review]');
  await until(p, '[data-r-after]', 'NORTH');
  const after = amountIn(await p.textContent('[data-r-after]')), fee = amountIn(await p.textContent('[data-r-fee]'));
  ok(`review shows the balance after: ${after} = ${before} - 50 - ${fee}`, Math.abs(after - (before - 50 - fee)) < 1e-8);
  ok('review says the change goes to the permanent address', await until(p, '[data-r-change]', 'back to your permanent address') && (await p.textContent('[data-r-change]')).includes(addr0.slice(0, 10)), await p.textContent('[data-r-change]'));
  await p.click('[data-confirm]');
  await until(p, '[data-sent-title]', 'Sent');
  let out = (await stored()).outgoing[walletId][0];
  let tx = decoded(out.txid);
  const change = tx.vout.find((o) => o.scriptPubKey.address !== to1);
  ok(`the change (${change?.value}) went to the permanent address`, change?.scriptPubKey.address === addr0 && tx.vout.some((o) => o.scriptPubKey.address === to1 && o.value === 50));
  mine(1);

  // ---- unticked: a new change address, as before
  await p.click('[data-send-another]');
  await reopen(); await p.click('[data-tab="send"]');
  ok('ticked again for the next payment', await p.isChecked('[data-to-permanent]'));
  await p.uncheck('[data-to-permanent]');
  await p.fill('[data-to-address]', w('getnewaddress'));
  await p.fill('[data-amount]', '20');
  await p.click('[data-review]');
  ok('unticked: no change line on the review', await until(p, '[data-confirm]') && await p.isHidden('[data-r-change]'));
  await p.click('[data-confirm]');
  await until(p, '[data-sent-title]', 'Sent');
  out = (await stored()).outgoing[walletId][0];
  tx = decoded(out.txid);
  ok('unticked: the change goes to a new address, not the permanent one', tx.vout.every((o) => o.scriptPubKey.address !== addr0) && tx.vout.length === 2);
  mine(1);

  // ---- a scheduled payment: the split's rest goes to the permanent address
  await p.click('[data-send-another]');
  await reopen(); await p.click('[data-tab="send"]');
  await p.fill('[data-to-address]', w('getnewaddress'));
  await p.fill('[data-amount]', '5');
  await p.check('[data-later]');
  await p.click('[data-later-kind="block"]');
  await p.fill('[data-later-block]', String(tip() + 20));
  await p.click('[data-review]');
  ok('scheduled review: the rest goes to the permanent address', await until(p, '[data-r-change]', 'back to your permanent address'));
  await p.click('[data-schedule]');
  await until(p, '[data-sent-title]', 'Scheduled');
  const sch = (await stored()).scheduled[walletId][0];
  const split = decoded(sch.inputs[0].txid);
  const exact = (Number(sch.amount) + Number(sch.fee)) / 1e8;
  ok('the split\'s rest went to the permanent address', split.vout.some((o) => o.scriptPubKey.address === addr0 && o.value !== exact),
    JSON.stringify(split.vout.map((o) => [o.scriptPubKey.address.slice(0, 12), o.value])));

  // ---- remove it: no box
  await p.click('[data-send-another]');
  await p.click('[data-to="settings"]');
  await p.waitForSelector('[data-view="settings"]:not([hidden])');
  await p.click('[data-perm-clear]');
  ok('removed', await p.waitForSelector('[data-perm-current]', { state: 'hidden', timeout: 10000 }).then(() => true, () => false));
  await p.click('[data-view="settings"] [data-to="open"]');
  await reopen(); await p.click('[data-tab="send"]');
  ok('no permanent address: the box is gone again', await p.isHidden('[data-to-permanent-row]'));

  ok('no page errors', errors.length === 0, errors.join(' | '));
} catch (e) {
  console.log('FAIL exception', e.stack || e);
  failures++;
} finally {
  await ctx.close().catch(() => {});
  server.close();
  try { cli('stop'); } catch { /* already stopped */ }
  await sleep(1500);
  node.kill();
  rmSync(profile, { recursive: true, force: true });
  rmSync(datadir, { recursive: true, force: true });
}
console.log(failures ? `${failures} FAILED` : 'ALL PASSED');
process.exit(failures ? 1 : 0);
