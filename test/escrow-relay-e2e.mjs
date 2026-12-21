// Escrow through the relay: three people, each in their own browser profile with the real extension, the real
// relay server (truenorth-escrow-relay's relay.py) and a regtest node. Invite, join, the escrow appearing by
// itself, names and payout addresses, a request reaching both co-signers, approval from Activity, and the others
// told. Starts and stops its own node and relay.
//   npm run build:regtest && node test/escrow-relay-e2e.mjs <truenorthd> <truenorth-cli> <relay.py>
// Keys are shared, the escrow is made and added from its details, paid into, paid out by two of the three
// (each in their own browser), with tampered and wrong requests refused. Starts and stops its own node.
//   npm run build:regtest && node test/escrow-e2e.mjs <truenorthd> <truenorth-cli>
import { chromium } from 'playwright';
import { execFileSync, spawn } from 'child_process';
import { createServer } from 'http';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';

const [TRUENORTHD, CLI, RELAY_PY] = process.argv.slice(2);
if (!TRUENORTHD || !CLI || !RELAY_PY) { console.error('usage: node test/escrow-e2e.mjs <truenorthd> <truenorth-cli>'); process.exit(2); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
const ok = (name, cond, extra = '') => { console.log(`${cond ? 'ok  ' : 'FAIL'} ${name}${extra ? ' -- ' + extra : ''}`); if (!cond) failures++; };

// ---- the node
const datadir = mkdtempSync(path.join(tmpdir(), 'tnw-escrow-node-'));
const RPCPORT = 28483;
const EXPLORER_PORT = 3499;   // not the regtest build's default 3399, which a long-running local explorer may hold
const node = spawn(TRUENORTHD, ['-regtest', `-datadir=${datadir}`, `-rpcport=${RPCPORT}`, '-port=28484', '-listen=0', '-txindex=1', '-fallbackfee=0.0001', '-printtoconsole=0'], { stdio: 'ignore' });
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
// ---- the relay
const RELAY_PORT = 18995, RELAY = `http://127.0.0.1:${RELAY_PORT}`;
const relayDir = mkdtempSync(path.join(tmpdir(), 'tnw-relay-'));
const relay = spawn('python3', [RELAY_PY], { env: { ...process.env, RELAY_PORT: String(RELAY_PORT), RELAY_DB: path.join(relayDir, 'r.db') }, stdio: 'ignore' });
for (let i = 0; ; i++) { try { await fetch(`${RELAY}/health`); break; } catch { if (i > 50) throw new Error('relay did not start'); await sleep(100); } }
mine(101);   // spendable coins for the node's own wallet

// ---- the extension: three browser profiles, one person each
const ext = path.resolve('dist-regtest');
const errors = [];
const until = (pg, sel, has = null, timeout = 30000) => pg.waitForFunction(({ sel, has }) => {
  const el = document.querySelector(sel);
  if (!el || el.hidden || el.offsetParent === null) return false;
  return has === null || el.textContent.includes(has);
}, { sel, has }, { timeout }).then(() => true, () => false);
const people = [];
async function person(name, words) {
  const profile = mkdtempSync(path.join(tmpdir(), `tnw-escrow-${name}-`));
  const ctx = await chromium.launchPersistentContext(profile, { channel: 'chromium', headless: true, args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`] });
  let [worker] = ctx.serviceWorkers(); worker ??= await ctx.waitForEvent('serviceworker');
  const base = `chrome-extension://${new URL(worker.url()).host}`;
  await worker.evaluate(([port, relay]) => chrome.storage.local.set({ settings: { server: `http://127.0.0.1:${port}`, relay } }), [EXPLORER_PORT, RELAY]);
  const p = await ctx.newPage();
  await p.setViewportSize({ width: 380, height: 640 });
  p.on('pageerror', (e) => errors.push(`${name}: ${e}`));
  p.on('dialog', (d) => d.accept());
  await p.goto(`${base}/popup.html`);
  // tests can't be granted clipboard access on an extension page: record what Copy writes (after every load)
  await p.addInitScript(() => { window.copied = null; navigator.clipboard.writeText = async (t) => { window.copied = t; }; });
  await p.reload();
  await p.waitForSelector('[data-view="welcome"]:not([hidden])');
  await p.click('[data-view="welcome"] [data-to="restore"]');
  await p.fill('[data-restore-words]', words);
  await p.click('[data-restore]');
  await p.fill('[data-pw]', `escrow ${name} pw 1`); await p.fill('[data-pw2]', `escrow ${name} pw 1`); await p.click('[data-save]');
  await p.waitForFunction(() => (document.querySelector('[data-address]')?.textContent || '').length > 0, null, { timeout: 60000 });
  const me = { name, ctx, worker, p, profile, address: await p.textContent('[data-address]') };
  me.openEscrow = async () => {
    await p.reload(); await p.waitForSelector('[data-view="open"]:not([hidden])', { timeout: 30000 });
    await p.click('[data-tab="send"]');
    if (process.env.SHOTS && name === 'buyer') await p.screenshot({ path: `${process.env.SHOTS}/send-plan-ahead.png`, fullPage: true });
    await p.click('[data-to-escrow]');
    await p.waitForSelector('[data-view="escrow"]:not([hidden])'); await sleep(1500);
  };
  me.clip = () => p.evaluate(() => window.copied);
  me.stored = () => worker.evaluate(() => chrome.storage.local.get(['escrows', 'wallets']));
  people.push(me);
  return me;
}
const b64u = (s) => Buffer.from(s).toString('base64url');
const unb64u = (t) => Buffer.from(t, 'base64url').toString();

try {
  const buyer = await person('buyer', 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about');
  const seller = await person('seller', 'legal winner thank year wave sausage worth useful legal winner thank yellow');
  const referee = await person('referee', 'letter advice cage absurd amount doctor acoustic avoid letter advice cage above');
  const activity = async (x) => { await x.p.reload(); await x.p.waitForSelector('[data-view="open"]:not([hidden])', { timeout: 30000 }); };

  // ---- 1. the buyer makes an invite
  await buyer.openEscrow();
  await buyer.p.fill('[data-e-inv-label]', 'Bike sale'); await buyer.p.fill('[data-e-inv-name]', 'Buyer');
  await buyer.p.click('[data-e-invite] button[type="submit"]');
  ok('an invite is made', await until(buyer.p, '[data-e-inv-box]', 'Send it to the other two'));
  const invite = await buyer.p.inputValue('[data-e-inv-text]');
  ok('it is an invite text', invite.startsWith('truenorth-escrow-invite:'));
  ok('the buyer\'s screen lists it as waiting', await until(buyer.p, '[data-e-waiting]', '0 of 2 joined'));
  await buyer.p.fill('[data-e-details]', invite); await buyer.p.click('[data-e-add] button[type="submit"]');
  ok('the buyer can\'t join their own invite', await until(buyer.p, '[data-e-add-error]', 'own invite'));

  // ---- 2. the other two join
  for (const [x, name] of [[seller, 'Seller'], [referee, 'Referee']]) {
    await x.openEscrow();
    await x.p.fill('[data-e-details]', invite); await x.p.fill('[data-e-join-name]', name);
    await x.p.click('[data-e-add] button[type="submit"]');
    ok(`${x.name} joins`, await until(x.p, '[data-e-add-ok]', 'Joined “Bike sale”'), await x.p.textContent('[data-e-add-error]'));
  }
  await activity(seller);
  ok('the seller\'s Activity says it waits for the Buyer', await until(seller.p, '[data-h-escrow-rows]', 'waiting for Buyer'));
  await seller.openEscrow();
  await seller.p.fill('[data-e-details]', invite); await seller.p.click('[data-e-add] button[type="submit"]');
  ok('joining twice is refused', await until(seller.p, '[data-e-add-error]', 'already joined'));

  // ---- 3. the escrow appears in all three wallets by itself
  await buyer.openEscrow();
  ok('the buyer\'s wallet sets it up once both have joined', await until(buyer.p, '[data-escrows] li', 'Bike sale', 20000));
  const escrow = (await buyer.stored()).escrows[(await buyer.stored()).wallets.list[0].id][0];
  ok('the invite is no longer waiting', await buyer.p.isHidden('[data-e-waiting]'));
  for (const x of [seller, referee]) {
    await x.openEscrow();
    ok(`it appears in the ${x.name}'s wallet by itself`, await until(x.p, `[data-escrows] li[data-escrow="${escrow.address}"]`, 'Bike sale', 20000));
  }
  // everyone learns the others' names and payout addresses, each from that person (a pass or two)
  const names = async (x) => { const st = await x.stored(); const e = st.escrows[st.wallets.list[0].id].find((y) => y.address === escrow.address); return Object.values(e.people || {}).filter((p) => p.address).map((p) => p.name).sort().join(','); };
  for (const x of [buyer, seller, referee]) {
    let got = '';
    for (let i = 0; i < 4 && got !== 'Buyer,Referee,Seller'; i++) { await x.openEscrow(); got = await names(x); }
    ok(`${x.name} knows all three by name, with payout addresses`, got === 'Buyer,Referee,Seller', got);
  }

  // ---- 4. paid in; the buyer asks to pay the seller, picking them by name
  w('sendtoaddress', escrow.address, '10'); mine(1);
  await buyer.openEscrow();
  await until(buyer.p, `[data-e-payout="${escrow.address}"]`);
  await buyer.p.click(`[data-e-payout="${escrow.address}"]`);
  ok('Pay out offers the three by name', await until(buyer.p, '[data-e-people]', 'Seller') && (await buyer.p.textContent('[data-e-people]')).includes('Buyer (you)'));
  await buyer.p.click('[data-e-people] button:has-text("Seller")');
  const sellerPay = await buyer.p.inputValue('[data-e-to]');
  ok('picking the Seller fills their payout address', /^bcrt1z/.test(sellerPay));
  await buyer.p.fill('[data-e-amount]', '6');
  await buyer.p.click('[data-e-pay-go]');
  ok('the request goes to both co-signers through the relay', await until(buyer.p, '[data-e-request-sum]', 'Sent to Seller and Referee'), await buyer.p.textContent('[data-e-request-sum]'));

  // ---- 5. both see it on Activity; the seller approves from there
  for (const x of [seller, referee]) {
    await activity(x);
    ok(`the ${x.name}'s Activity asks them to approve it`, await until(x.p, '[data-h-escrow-rows]', 'Approve a payout?', 20000)
      && (await x.p.textContent('[data-h-escrow-rows]')).includes('Asked by Buyer'));
  }
  ok('for the seller it reads "6 NORTH to you"', (await seller.p.textContent('[data-h-escrow-rows]')).includes('6 NORTH to you'));
  ok('for the referee it reads "6 NORTH to Seller"', (await referee.p.textContent('[data-h-escrow-rows]')).includes('6 NORTH to Seller'));
  if (process.env.SHOTS) await seller.p.screenshot({ path: `${process.env.SHOTS}/relay-approve.png`, fullPage: true });
  await seller.p.click('[data-h-request]');
  ok('the row opens the request, checked', await until(seller.p, '[data-e-review]', 'You ('));
  ok('no warning: it pays one of the three', await seller.p.isHidden('[data-e-review-stranger]'));
  if (process.env.SHOTS) { await seller.p.locator('[data-e-review]').scrollIntoViewIfNeeded(); await seller.p.screenshot({ path: `${process.env.SHOTS}/relay-review.png` }); }
  await seller.p.click('[data-e-sign]');
  ok('approved: Paid out', await until(seller.p, '[data-e-sent]', 'Paid out of the escrow'));
  const t = cliJson('decoderawtransaction', cli('getrawtransaction', cliJson('getrawmempool')[0]));
  ok('the seller is paid 6 NORTH at the address they gave', t.vout.some((o) => o.value === 6 && o.scriptPubKey.address === sellerPay));

  // ---- 6. the others are told
  await activity(referee);
  await sleep(2000);
  ok('the referee is no longer asked', !(await referee.p.textContent('[data-h-escrow-rows]')).includes('Approve a payout?'));
  await referee.openEscrow();
  ok('the referee\'s history has the exact payout', await until(referee.p, `[data-e-history="${escrow.address}"]`, 'Paid out −6', 15000));
  mine(1);

  // ---- 7. a payout to someone outside the three is flagged
  await referee.openEscrow();
  await until(referee.p, `[data-e-payout="${escrow.address}"]`);
  await referee.p.click(`[data-e-payout="${escrow.address}"]`);
  await referee.p.fill('[data-e-to]', coreAddr); await referee.p.fill('[data-e-amount]', '1');
  await referee.p.click('[data-e-pay-go]');
  await until(referee.p, '[data-e-request-sum]', 'Sent to');
  await activity(buyer);
  ok('the buyer is asked too', await until(buyer.p, '[data-h-escrow-rows]', 'Approve a payout?', 20000));
  await buyer.p.click('[data-h-request]');
  ok('paying an address outside the three shows a warning', await until(buyer.p, '[data-e-review-stranger]', 'isn\'t one of the three'));

  ok('no page errors', errors.length === 0, errors.join(' | '));
} catch (e) {
  ok('exception', false, String(e.stack || e).slice(0, 800));
} finally {
  for (const x of people) await x.ctx.close().catch(() => {});
  server.close(); relay.kill();
  try { cli('stop'); } catch {}
  await sleep(1500);
  rmSync(datadir, { recursive: true, force: true }); rmSync(relayDir, { recursive: true, force: true });
  for (const x of people) rmSync(x.profile, { recursive: true, force: true });
  console.log(failures ? `${failures} FAILED` : 'ALL PASSED');
  process.exit(failures ? 1 : 0);
}
