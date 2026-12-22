// Escrow end to end: three people (buyer, seller, referee), each with the real extension (dist-regtest/) in their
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
    out[a].push({ txid: u.txid, vout: u.vout, amount: Math.round(u.amount * 1e8) - (a === lowered ? 1000 : 0), height: u.height, confirmations, coinbase: u.coinbase,
      spendable: !by && (!u.coinbase || confirmations >= 100), spent_in_mempool_by: by });
  }
  return { indexed_height: height, tip: height, indexing: false, utxos: out };
}
let lowered = null;   // an address whose coins this stand-in reports 1,000 miettes short (a lying server)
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
    if (p.startsWith('/api/tx/')) {   // the explorer's own API: the transaction with its raw bytes
      try { const t = cliJson('getrawtransaction', p.split('/').pop(), 'true'); return json({ txid: t.txid, hex: t.hex }); }
      catch { return json({ success: false }); }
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
const people = [];
async function person(name, words) {
  const profile = mkdtempSync(path.join(tmpdir(), `tnw-escrow-${name}-`));
  const ctx = await chromium.launchPersistentContext(profile, { channel: 'chromium', headless: true, args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`] });
  let [worker] = ctx.serviceWorkers(); worker ??= await ctx.waitForEvent('serviceworker');
  const base = `chrome-extension://${new URL(worker.url()).host}`;
  await worker.evaluate((port) => chrome.storage.local.set({ settings: { server: `http://127.0.0.1:${port}` } }), EXPLORER_PORT);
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

  // ---- 1. each person's escrow key
  const keys = {};
  for (const x of [buyer, seller, referee]) {
    await x.openEscrow();
    keys[x.name] = (await x.p.textContent('[data-e-mykey]')).trim();
    await x.p.click('[data-e-copykey]');
    ok(`${x.name}: the screen shows an escrow key, and Copy copies it`, /^0[23][0-9a-f]{64}$/.test(keys[x.name]) && (await x.clip()) === keys[x.name]);
  }
  ok('the screen warns it isn\'t a P2QRH address', (await buyer.p.textContent('[data-view="escrow"] .warn')).includes('P2QRH'));
  ok('no escrows yet', await until(buyer.p, '[data-escrows-empty]'));
  if (process.env.SHOTS) await buyer.p.screenshot({ path: `${process.env.SHOTS}/escrow-empty.png`, fullPage: true });

  // ---- 2. the buyer creates it from the other two keys; bad keys are refused
  await buyer.p.click('[data-e-keys-alt] summary');   // keys by hand: the alternative to an invite
  await buyer.p.fill('[data-e-label]', 'Car sale');
  await buyer.p.fill('[data-e-key1]', keys.seller);
  await buyer.p.fill('[data-e-key2]', keys.seller.slice(0, 40));
  await buyer.p.click('[data-e-create] button[type="submit"]');
  ok('a damaged key is refused', await until(buyer.p, '[data-e-create-error]', '66 characters'));
  await buyer.p.fill('[data-e-key2]', keys.buyer);
  await buyer.p.click('[data-e-create] button[type="submit"]');
  ok('your own key in the boxes is refused', await until(buyer.p, '[data-e-create-error]', 'yours is added automatically'));
  await buyer.p.fill('[data-e-key2]', keys.referee);
  await buyer.p.click('[data-e-create] button[type="submit"]');
  ok('created: listed as Car sale', await until(buyer.p, '[data-escrows] li', 'Car sale'));
  ok('creating says so next to the button', await until(buyer.p, '[data-e-create-ok]', 'Created “Car sale”'));
  const escrow = (await buyer.stored()).escrows[(await buyer.stored()).wallets.list[0].id][0];
  ok('kept: address, label, the three keys (public only)', escrow.address.startsWith('bcrt1q') && escrow.keys.length === 3 && !JSON.stringify(escrow).match(/xprv|private/i));
  const desc = `wsh(sortedmulti(2,${[keys.referee, keys.buyer, keys.seller].join(',')}))`;
  ok('Core derives the same address from wsh(sortedmulti(2, the three keys))', cliJson('deriveaddresses', `${desc}#${cliJson('getdescriptorinfo', desc).checksum}`)[0] === escrow.address);
  ok('Core decodes it as a 2-of-3 multisig', /^2 [0-9a-f]{66} [0-9a-f]{66} [0-9a-f]{66} 3 OP_CHECKMULTISIG$/.test(cliJson('decodescript', escrow.script).asm));
  await buyer.p.click(`[data-e-copy-details="${escrow.address}"]`);
  const details = await buyer.clip();
  ok('Copy details gives truenorth-escrow:…', details.startsWith('truenorth-escrow:'));
  await buyer.p.click(`[data-e-copy-addr="${escrow.address}"]`);
  ok('Copy address gives the escrow address', (await buyer.clip()) === escrow.address);

  // ---- 3. the other two add it from the details; a stranger's wallet can't
  for (const x of [seller, referee]) {
    await x.p.fill('[data-e-details]', details);
    await x.p.click('[data-e-add] button[type="submit"]');
    ok(`${x.name} adds it from the details, with its name`, await until(x.p, '[data-escrows] li', 'Car sale'));
    ok(`${x.name}: adding says so next to the button`, await until(x.p, '[data-e-add-ok]', 'Added “Car sale”'));
  }
  await seller.p.fill('[data-e-details]', details);
  await seller.p.click('[data-e-add] button[type="submit"]');
  ok('adding it twice is refused', await until(seller.p, '[data-e-add-error]', 'already'));
  const other = JSON.parse(unb64u(details.slice('truenorth-escrow:'.length)));
  await buyer.p.fill('[data-e-details]', 'truenorth-escrow:' + b64u(JSON.stringify({ ...other, keys: [keys.seller, keys.referee, cliJson('-rpcwallet=core', 'getaddressinfo', w('getnewaddress', '', 'bech32')).pubkey] })));
  await buyer.p.click('[data-e-add] button[type="submit"]');
  ok('an escrow without this wallet\'s key is refused', await until(buyer.p, '[data-e-add-error]', 'doesn\'t include this wallet'));
  await buyer.p.fill('[data-e-details]', 'truenorth-escrow:zzz');
  await buyer.p.click('[data-e-add] button[type="submit"]');
  ok('damaged details are refused', await until(buyer.p, '[data-e-add-error]', 'damaged'));

  // ---- 4. pay 10 NORTH in; everyone sees it
  w('sendtoaddress', escrow.address, '10'); mine(1);
  for (const x of [buyer, seller, referee]) { await x.openEscrow(); ok(`${x.name} sees 10 NORTH in the escrow`, await until(x.p, `[data-escrows] li[data-escrow="${escrow.address}"] .num`, '10')); }
  if (process.env.SHOTS) await buyer.p.screenshot({ path: `${process.env.SHOTS}/escrow-list.png`, fullPage: true });
  // Activity lists it too, for every party (the seller and referee never go to Send), and opens the Escrow screen
  for (const x of [seller, referee]) {
    await x.p.reload(); await x.p.waitForSelector('[data-view="open"]:not([hidden])', { timeout: 30000 });
    ok(`${x.name}'s Activity shows the escrow with its 10 NORTH`, await until(x.p, `[data-h-escrow="${escrow.address}"]`, '10'));
  }
  if (process.env.SHOTS) await seller.p.screenshot({ path: `${process.env.SHOTS}/activity-escrows.png`, fullPage: true });
  await seller.p.click(`[data-h-escrow="${escrow.address}"]`);
  ok('clicking it opens the Escrow screen', await until(seller.p, '[data-view="escrow"]:not([hidden]) [data-escrows] li', 'Car sale'));

  // ---- 5. the deal goes through: the buyer prepares 6 to the seller, the seller checks and signs
  await buyer.p.click(`[data-e-payout="${escrow.address}"]`);
  ok('Pay out opens for Car sale', await until(buyer.p, '[data-e-pay-name]', 'Car sale'));
  await buyer.p.fill('[data-e-to]', seller.address);
  await buyer.p.fill('[data-e-amount]', '6');
  await buyer.p.click('[data-e-pay-go]');
  ok('the request is made: 6 NORTH, the rest stays in the escrow', await until(buyer.p, '[data-e-request-sum]', 'Pays 6 NORTH') && (await buyer.p.textContent('[data-e-request-sum]')).includes('stays in the escrow'));
  if (process.env.SHOTS) await buyer.p.screenshot({ path: `${process.env.SHOTS}/escrow-request.png`, fullPage: true });
  await buyer.p.click('[data-e-copyreq]');
  const request = await buyer.clip();
  ok('Copy the request gives truenorth-escrow-request:…', request.startsWith('truenorth-escrow-request:') && request === await buyer.p.inputValue('[data-e-request]'));
  ok('nothing is sent yet', cliJson('getrawmempool').length === 0);

  // a tampered request (more to the seller) is caught
  const r = JSON.parse(unb64u(request.slice('truenorth-escrow-request:'.length)));
  const tampered = structuredClone(r); tampered.outputs[0].amount = String(9 * N);
  await seller.p.fill('[data-e-req-in]', 'truenorth-escrow-request:' + b64u(JSON.stringify(tampered)));
  await seller.p.click('[data-e-req-read]');
  ok('a changed request is refused', await until(seller.p, '[data-e-req-error]', 'changed since it was signed'));
  // the buyer can't co-sign their own request
  await buyer.p.fill('[data-e-req-in]', request);
  await buyer.p.click('[data-e-req-read]');
  ok('the person who made a request can\'t sign it again', await until(buyer.p, '[data-e-req-error]', 'other two people'));

  await seller.p.fill('[data-e-req-in]', request);
  await seller.p.click('[data-e-req-read]');
  ok('the seller sees the review', await until(seller.p, '[data-e-review]'));
  const rows = await seller.p.textContent('[data-e-review-rows]');
  ok('review: Car sale, pays 6 NORTH to the seller\'s address, what stays, the fee', rows.includes('Car sale') && rows.includes('6 NORTH') && rows.includes(seller.address) && rows.includes('Stays in the escrow') && rows.includes('Network fee'), rows);
  if (process.env.SHOTS) await seller.p.screenshot({ path: `${process.env.SHOTS}/escrow-review.png`, fullPage: true });
  await seller.p.click('[data-e-sign]');
  ok('signed and sent: a Paid out panel with the amount and status', await until(seller.p, '[data-e-sent]', 'Paid out of the escrow')
    && (await seller.p.textContent('[data-e-sent-rows]')).includes('6 NORTH') && (await seller.p.textContent('[data-e-sent-status]')).includes('Pending'));
  ok('the panel links the transaction on the explorer', /\/tx\/[0-9a-f]{64}$/.test(await seller.p.getAttribute('[data-e-sent-link]', 'href')));
  ok('the escrow\'s history shows the payout as pending, with its exact amount', await until(seller.p, `[data-e-history="${escrow.address}"]`, 'Paid out −6', 15000)
    && (await seller.p.textContent(`[data-e-history="${escrow.address}"]`)).includes('Pending'));
  if (process.env.SHOTS) { await seller.p.locator('[data-e-sent]').scrollIntoViewIfNeeded(); await seller.p.screenshot({ path: `${process.env.SHOTS}/escrow-paid.png` }); await seller.p.locator(`[data-e-history="${escrow.address}"]`).scrollIntoViewIfNeeded(); await seller.p.screenshot({ path: `${process.env.SHOTS}/escrow-history.png` }); }
  await buyer.openEscrow();
  ok('the other wallets see a payout on its way before it confirms', await until(buyer.p, `[data-e-history="${escrow.address}"]`, 'Payout on its way', 15000));
  const pool = cliJson('getrawmempool');
  ok('the payout is in the mempool', pool.length === 1);
  const tx = cliJson('decoderawtransaction', cli('getrawtransaction', pool[0]));
  ok('it pays 6 to the seller and the rest back to the escrow', tx.vout.some((o) => o.value === 6 && o.scriptPubKey.address === seller.address) && tx.vout.some((o) => o.scriptPubKey.address === escrow.address && o.value > 3.99));
  ok('with two signatures in the witness', tx.vin[0].txinwitness.length === 4 && tx.vin[0].txinwitness[0] === '');
  mine(1);

  // ---- 6. a dispute: the referee pays the rest back to the buyer (Max), the buyer signs
  await referee.openEscrow();
  ok('the referee sees what\'s left', await until(referee.p, `[data-escrows] li[data-escrow="${escrow.address}"] .num`, '3.99'));
  await referee.p.click(`[data-e-payout="${escrow.address}"]`);
  await referee.p.fill('[data-e-to]', buyer.address);
  await referee.p.click('[data-e-max]');
  await sleep(500);
  const max = await referee.p.inputValue('[data-e-amount]');
  ok(`Max fills everything less the fee (${max})`, Number(max) > 3.99 && Number(max) < 4);
  await referee.p.click('[data-e-pay-go]');
  ok('nothing stays in the escrow', await until(referee.p, '[data-e-request-sum]', 'Pays') && !(await referee.p.textContent('[data-e-request-sum]')).includes('stays'));
  const refund = await referee.p.inputValue('[data-e-request]');
  await buyer.openEscrow();
  await buyer.p.fill('[data-e-req-in]', refund);
  await buyer.p.click('[data-e-req-read]');
  ok('the buyer\'s review shows the payment to their own address', await until(buyer.p, '[data-e-review-rows]', buyer.address));
  await buyer.p.click('[data-e-sign]');
  ok('sent: the Paid out panel', await until(buyer.p, '[data-e-sent]', 'Paid out of the escrow'));
  // signing the same request again (a second click after a slow answer): it's already on its way, so it's done, not an error
  await buyer.p.fill('[data-e-req-in]', refund);
  await buyer.p.click('[data-e-req-read]');
  if (await until(buyer.p, '[data-e-review]', null, 10000)) {
    await buyer.p.click('[data-e-sign]');
    ok('sending the same payout twice shows Paid out, not txn-already-in-mempool', await until(buyer.p, '[data-e-sent]', 'Paid out of the escrow')
      && !(await buyer.p.isVisible('[data-e-req-error]')));
  } else ok('sending the same payout twice shows Paid out, not txn-already-in-mempool', false, await buyer.p.textContent('[data-e-req-error]'));
  const t2 = cliJson('decoderawtransaction', cli('getrawtransaction', cliJson('getrawmempool')[0]));
  ok('one output, to the buyer', t2.vout.length === 1 && t2.vout[0].scriptPubKey.address === buyer.address);
  mine(1);
  await seller.openEscrow();
  ok('a paid-out escrow leaves Activity', await (async () => { await referee.p.reload(); await referee.p.waitForSelector('[data-view="open"]:not([hidden])'); await sleep(3000); return referee.p.$eval('[data-h-escrows]', (e) => e.hidden); })());
  ok('the escrow is empty for everyone, with no Pay out button', await until(seller.p, `[data-escrows] li[data-escrow="${escrow.address}"] .num`, '0') && !(await seller.p.$(`[data-e-payout="${escrow.address}"]`)));
  // a request for coins already spent is refused by the network, with the reason shown
  await seller.p.fill('[data-e-req-in]', request);
  await seller.p.click('[data-e-req-read]');
  await until(seller.p, '[data-e-review]');
  await seller.p.click('[data-e-sign]');
  ok('re-sending a spent request says it was already paid out', await until(seller.p, '[data-e-req-error]', 'already been paid out'), await seller.p.textContent('[data-e-req-error]'));

  // ---- 7. a payout spending two coins: their amounts are checked against the transactions that made them, as
  // segwit v0 signatures commit only to each one's own amount
  w('sendtoaddress', escrow.address, '2'); w('sendtoaddress', escrow.address, '3'); mine(1);
  await buyer.openEscrow();
  ok('two new coins: 5 NORTH in the escrow', await until(buyer.p, `[data-escrows] li[data-escrow="${escrow.address}"] .num`, '5'));
  lowered = escrow.address;
  await buyer.openEscrow();
  await buyer.p.click(`[data-e-payout="${escrow.address}"]`);
  await buyer.p.fill('[data-e-to]', seller.address);
  await buyer.p.fill('[data-e-amount]', '4');
  await buyer.p.click('[data-e-pay-go]');
  ok('a server under-reporting the amounts: the payout isn\'t signed', await until(buyer.p, '[data-e-pay-error]', 'don\'t match the blockchain'), await buyer.p.textContent('[data-e-pay-error]'));
  lowered = null;
  await buyer.openEscrow();
  await buyer.p.click(`[data-e-payout="${escrow.address}"]`);
  await buyer.p.fill('[data-e-to]', seller.address);
  await buyer.p.fill('[data-e-amount]', '4');
  await buyer.p.click('[data-e-pay-go]');
  ok('an honest server: the request is made', await until(buyer.p, '[data-e-request-sum]', 'Pays 4 NORTH'));
  const two = await buyer.p.inputValue('[data-e-request]');
  ok('it spends both coins', JSON.parse(unb64u(two.slice('truenorth-escrow-request:'.length))).inputs.length === 2);
  await seller.openEscrow();
  await seller.p.fill('[data-e-req-in]', two);
  await seller.p.click('[data-e-req-read]');
  ok('the seller\'s wallet checks the amounts too, and shows the review', await until(seller.p, '[data-e-review]'));
  await seller.p.click('[data-e-sign]');
  ok('signed by both and sent', await until(seller.p, '[data-e-sent]', 'Paid out of the escrow'));
  const t3 = cliJson('decoderawtransaction', cli('getrawtransaction', cliJson('getrawmempool')[0]));
  ok('two inputs, 4 NORTH to the seller', t3.vin.length === 2 && t3.vout.some((o) => o.value === 4 && o.scriptPubKey.address === seller.address));

  ok('no page errors', errors.length === 0, errors.join(' | '));
} catch (e) {
  console.log('FAIL exception', e.stack || e);
  failures++;
} finally {
  for (const x of people) { await x.ctx.close().catch(() => {}); rmSync(x.profile, { recursive: true, force: true }); }
  server.close();
  try { cli('stop'); } catch { /* already stopped */ }
  await sleep(1500);
  node.kill();
  rmSync(datadir, { recursive: true, force: true });
}
console.log(failures ? `${failures} FAILED` : 'ALL PASSED');
process.exit(failures ? 1 : 0);
