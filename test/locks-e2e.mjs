// Locked coins end to end: the real extension (dist-regtest/) in Chromium, a real regtest node, and a small
// stand-in explorer on 127.0.0.1:3499 (set as the extension's server) answering from that node: the
// network's own rules decide when a lock can be spent. Starts and stops its own node.
//   npm run build:regtest && node test/locks-e2e.mjs <truenorthd> <truenorth-cli>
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
const datadir = mkdtempSync(path.join(tmpdir(), 'tnw-lock-node-'));
const RPCPORT = 28453;
const EXPLORER_PORT = 3499;   // not the regtest build's default 3399, which a long-running local explorer may hold
const node = spawn(TRUENORTHD, ['-regtest', `-datadir=${datadir}`, `-rpcport=${RPCPORT}`, '-port=28454', '-listen=0', '-txindex=1', '-fallbackfee=0.0001', '-printtoconsole=0'], { stdio: 'ignore' });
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

// ---- the extension
const ext = path.resolve('dist-regtest');
const profile = mkdtempSync(path.join(tmpdir(), 'tnw-lock-'));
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
const stored = () => worker.evaluate(() => chrome.storage.local.get(['scheduled', 'outgoing', 'wallets', 'locks']));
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
  await p.fill('[data-pw]', 'locks test 1'); await p.fill('[data-pw2]', 'locks test 1'); await p.click('[data-save]');
  await p.waitForFunction(() => (document.querySelector('[data-address]')?.textContent || '').length > 0, null, { timeout: 60000 });
  const address = await p.textContent('[data-address]');
  mine(1, address); mine(1, address); mine(101);
  const reopen = async () => { await p.reload(); await p.waitForSelector('[data-view="open"]:not([hidden])', { timeout: 30000 }); };
  const reloadUntil = async (fn) => { for (let i = 0; i < 30; i++) { await reopen(); await sleep(1500); if (await fn()) return true; } return false; };
  ok('funded', await reloadUntil(async () => Number((await p.textContent('[data-spendable]')).replace(/,/g, '')) > 0));
  const walletId = (await stored()).wallets.list[0].id;
  const openLocks = async () => { await p.click('[data-tab="send"]'); await p.click('[data-to-locks]'); await p.waitForSelector('[data-view="locks"]:not([hidden])'); await sleep(1500); };

  // ---- 1. lock 20 NORTH until a block a few ahead
  await openLocks();
  ok('the Locked coins screen opens, empty', await until(p, '[data-locks-empty]'));
  const L = tip() + 5;
  await p.fill('[data-lock-amount]', '20');
  await p.click('[data-lock-kind="block"]');
  await p.fill('[data-lock-block]', String(tip()));
  await p.click('[data-lock-review]');
  ok('a block already passed is refused', await until(p, '[data-lock-error]', 'after the current one'));
  await p.fill('[data-lock-block]', String(L));
  await p.click('[data-lock-review]');
  ok('review: amount, until, a north1 P2WSH lock address', await until(p, '[data-lr-until]', `Block ${L}`) && (await p.textContent('[data-lr-amount]')).includes('20') && (await p.textContent('[data-lr-address]')).startsWith('bcrt1q'));
  ok('review warns: no undo, older address type, keep the date', (await p.textContent('[data-lock-review-box]')).includes('there is no undo') && (await p.textContent('[data-lock-review-box]')).includes('P2WSH') && (await p.textContent('[data-lock-review-box]')).includes('recovery words and this date'));
  if (process.env.SHOTS) await p.screenshot({ path: `${process.env.SHOTS}/lock-review.png`, fullPage: true });
  ok('Lock stays off until "I understand" is ticked', await p.isDisabled('[data-lr-confirm]'));
  await p.check('[data-lr-understood]');
  await p.click('[data-lr-confirm]');
  await until(p, '[data-locks] li');
  let s = await stored();
  const lock = s.locks[walletId][0];
  ok('the lock is kept (public details only)', lock && lock.locktime === L && lock.index === 0 && !JSON.stringify(lock).match(/xprv|private/i));
  ok('the payment into it is in the mempool', cliJson('getrawmempool').includes(lock.txid));
  const lockOut = cliJson('decoderawtransaction', cli('getrawtransaction', lock.txid)).vout.find((o) => o.scriptPubKey.address === lock.address);
  ok('it pays 20 NORTH to a P2WSH address holding key + CLTV', lockOut?.value === 20 && lockOut.scriptPubKey.type === 'witness_v0_scripthash');
  ok('Core decodes the lock script as key, CHECKSIGVERIFY, lock time, CHECKLOCKTIMEVERIFY', new RegExp(`OP_CHECKSIGVERIFY ${L} OP_CHECKLOCKTIMEVERIFY`).test(cliJson('decodescript', lock.script).asm));
  mine(1);
  await reopen();
  ok('balance line: 20 locked', await until(p, '[data-pending]', '20 locked'), await p.textContent('[data-pending]'));
  await openLocks();
  ok('listed as locked until its block, 20 NORTH, no Move button', await until(p, `[data-locks] li[data-lock="${lock.address}"]`, `until block ${L}`) && (await p.textContent(`[data-locks] li[data-lock="${lock.address}"] .num`)).trim() === '20' && !(await p.$(`[data-unlock="${lock.address}"]`)));

  // ---- 2. its block arrives: Move to my wallet
  mine(L - tip());
  await reopen(); await openLocks();
  if (process.env.SHOTS) { await until(p, `[data-unlock="${lock.address}"]`); await p.screenshot({ path: `${process.env.SHOTS}/locks-list.png`, fullPage: true }); }
  ok('at its block: unlocked, with Move to my wallet', await until(p, `[data-unlock="${lock.address}"]`) && (await p.textContent(`[data-locks] li[data-lock="${lock.address}"] .t`)).includes('Unlocked'));
  const before = Number((await p.textContent('[data-spendable]')).replace(/,/g, '')) || 0;
  void before;
  await p.click(`[data-unlock="${lock.address}"]`);
  await sleep(2000);
  s = await stored();
  const unlockTx = s.locks[walletId].find((l) => l.address === lock.address).unlockedBy;
  ok('moved: the spend is in the mempool', !!unlockTx && cliJson('getrawmempool').includes(unlockTx), await p.textContent('[data-locks-error]'));
  const spend = cliJson('decoderawtransaction', cli('getrawtransaction', unlockTx));
  ok(`the spend carries the lock time ${L} and pays the wallet`, spend.locktime === L && spend.vout.length === 1 && spend.vout[0].value > 19.999 && spend.vout[0].scriptPubKey.address.startsWith('bcrt1z'));
  mine(1);
  ok('mined', cliJson('getrawtransaction', unlockTx, 'true').confirmations === 1);

  // ---- 3. a date lock; its details file; Core derives the same address from the descriptor
  await reopen(); await openLocks();
  await p.fill('[data-lock-amount]', '5');
  await p.click('[data-lock-kind="day"]');
  const day = new Date(Date.now() + 3 * 24 * 3600 * 1000).toISOString().slice(0, 10);
  await p.fill('[data-lock-day]', day);
  await p.click('[data-lock-review]');
  ok('a date lock reviews with midnight UTC', await until(p, '[data-lr-until]', 'midnight UTC'));
  await p.check('[data-lr-understood]');
  await p.click('[data-lr-confirm]');
  await sleep(1500);
  s = await stored();
  const dlock = s.locks[walletId].find((l) => l.status === 'locked');
  ok('a date lock at midnight UTC of that day', dlock && dlock.locktime === Date.UTC(...day.split('-').map((x, i) => Number(x) - (i === 1 ? 1 : 0))) / 1000 && dlock.index === 1);
  mine(1);
  const early = cliJson('getrawmempool').length === 0;
  ok('nothing else waiting in the mempool', early);
  await reopen(); await openLocks();
  await until(p, `[data-locks] li[data-lock="${dlock.address}"]`);
  const [dl] = await Promise.all([p.waitForEvent('download', { timeout: 10000 }), p.click(`[data-locks] li[data-lock="${dlock.address}"] .btn:not([data-unlock])`)]);
  const text = await (await import('fs')).promises.readFile(await dl.path(), 'utf8');
  const desc = /wsh\(and_v\(v:pk\([0-9a-f]{66}\),after\(\d+\)\)\)/.exec(text)?.[0];
  ok('Save lock details: address, date, lock number, descriptor, no private key', text.includes(dlock.address) && text.includes(day) && text.includes('Lock number: 1') && !!desc && !/[xt]prv[1-9A-HJ-NP-Za-km-z]{100,}/.test(text));   // a placeholder <xprv> in the instructions, no key
  ok('Core derives the lock address from that descriptor', cliJson('deriveaddresses', `${desc}#${cliJson('getdescriptorinfo', desc).checksum}`)[0] === dlock.address);

  // ---- 4. Find a lock: from the words and the date alone
  await worker.evaluate(async (wid) => { const { locks } = await chrome.storage.local.get('locks'); locks[wid] = []; await chrome.storage.local.set({ locks }); }, walletId);
  await reopen(); await openLocks();
  ok('records gone: no locks listed', await until(p, '[data-locks-empty]'));
  await p.click('[data-find-kind="day"]');
  await p.fill('[data-find-day]', day);
  await p.click('[data-find]');
  ok('Find a lock by its date finds it', await until(p, '[data-find-result]', 'Found lock number 1'));
  ok('and lists it again', await until(p, `[data-locks] li[data-lock="${dlock.address}"]`, 'until'));
  await p.click('[data-find-kind="block"]');
  await p.fill('[data-find-block]', String(L + 1000));
  await p.click('[data-find]');
  ok('a wrong block finds nothing', await until(p, '[data-find-result]', 'No lock'));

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
