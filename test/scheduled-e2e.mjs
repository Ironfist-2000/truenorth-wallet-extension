// Scheduled payments end to end: the real extension (dist-regtest/) in Chromium, a real regtest node, and a
// small stand-in explorer on 127.0.0.1:3499 (set as the extension's server) answering from that node (so the network's own rules decide:
// a payment is refused before its lock time and accepted from it). Starts and stops its own node.
//   npm run build:regtest && node test/scheduled-e2e.mjs <truenorthd> <truenorth-cli>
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
const datadir = mkdtempSync(path.join(tmpdir(), 'tnw-sched-node-'));
const RPCPORT = 28443;
const EXPLORER_PORT = 3499;   // not the regtest build's default 3399, which a long-running local explorer may hold
const node = spawn(TRUENORTHD, ['-regtest', `-datadir=${datadir}`, `-rpcport=${RPCPORT}`, '-port=28444', '-listen=0', '-txindex=1', '-fallbackfee=0.0001', '-printtoconsole=0'], { stdio: 'ignore' });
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
const profile = mkdtempSync(path.join(tmpdir(), 'tnw-sched-'));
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
const stored = () => worker.evaluate(() => chrome.storage.local.get(['scheduled', 'outgoing', 'wallets']));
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
  await p.fill('[data-pw]', 'scheduled test 1'); await p.fill('[data-pw2]', 'scheduled test 1'); await p.click('[data-save]');
  await p.waitForFunction(() => (document.querySelector('[data-address]')?.textContent || '').length > 0, null, { timeout: 60000 });
  const address = await p.textContent('[data-address]');
  ok('wallet restored', address.startsWith('bcrt1z'), address);

  // fund: three mined rewards to the wallet, matured
  mine(1, address); mine(1, address); mine(1, address); mine(101);
  const reloadUntil = async (fn) => { for (let i = 0; i < 30; i++) { await p.reload(); await p.waitForSelector('[data-view="open"]:not([hidden])', { timeout: 30000 }); await sleep(1500); if (await fn()) return true; } return false; };
  ok('funded', await reloadUntil(async () => Number((await p.textContent('[data-spendable]')).replace(/,/g, '')) > 0), await p.textContent('[data-spendable]'));

  // ---- 0. an ordinary payment still sends at once (the send screen changed around it)
  const nowTo = w('getnewaddress');
  await p.click('[data-tab="send"]');
  await p.fill('[data-to-address]', nowTo);
  await p.fill('[data-amount]', '4');
  await p.click('[data-review]');
  ok('send now: review says sending, with Send and no schedule', await until(p, '[data-r-label]', "You're sending") && await p.isVisible('[data-confirm]') && await p.isHidden('[data-schedule]') && await p.isHidden('[data-r-when]') && await p.isHidden('[data-r-later]'));
  await p.click('[data-confirm]');
  ok('send now: "Sent", with its transaction', await until(p, '[data-sent-title]', 'Sent') && await p.isVisible('[data-sent-txline]'));
  mine(1);
  ok('send now: the recipient has 4 NORTH', cliJson('-rpcwallet=core', 'getreceivedbyaddress', nowTo) === 4);
  await p.click('[data-send-another]');
  await p.reload(); await p.waitForSelector('[data-view="open"]:not([hidden])');

  // ---- 1. schedule a payment for a block a few blocks ahead
  await reloadUntil(async () => !(await p.textContent('[data-pending]')).includes('Sent'));
  const spendable0 = Number((await p.textContent('[data-spendable]')).replace(/,/g, ''));
  const payTo = w('getnewaddress');
  const lockBlock = tip() + 4;
  await p.click('[data-tab="send"]');
  await p.fill('[data-to-address]', payTo);
  await p.fill('[data-amount]', '10');
  await p.check('[data-later]');
  ok('Send later shows the date choice, a date preset', await p.isVisible('[data-later-time]') && (await p.inputValue('[data-later-time]')).length === 16);
  await p.click('[data-later-kind="block"]');
  await p.fill('[data-later-block]', String(tip()));
  await p.click('[data-review]');
  ok('a block that has already passed is refused', await until(p, '[data-send-error]', 'after the current one'));
  await p.fill('[data-later-block]', String(lockBlock));
  ok('the note says how far away the block is', await until(p, '[data-later-note]', 'away'));
  if (process.env.SHOTS) await p.screenshot({ path: `${process.env.SHOTS}/send-later.png`, fullPage: true });
  await p.click('[data-review]');
  if (process.env.SHOTS) await p.screenshot({ path: `${process.env.SHOTS}/review.png`, fullPage: true });
  ok('review says scheduling, and when', await until(p, '[data-r-when]', `After block ${lockBlock}`) && (await p.textContent('[data-r-label]')).includes('scheduling'));
  ok('review explains it, Schedule instead of Send', await p.isVisible('[data-r-later]') && await p.isVisible('[data-schedule]') && await p.isHidden('[data-confirm]'));
  ok('review: the agreed wording', (await p.textContent('[data-r-later]')).startsWith('The wallet will send this payment at the chosen time or block height (the fee is set now). If the browser is closed before then, the payment will go out the next time you open it. Until then, you can cancel it under “Activity”.'));
  // the smallest coin that covers it: the 507.99... change of the payment above, not a 512 reward
  ok('review: sets aside exactly the amount and its fee, split from the balance for a small fee now',
    /In order to set aside the 10\.0000\d+ NORTH for this payment \(10 NORTH plus its 0\.0000\d+ NORTH fee\), the wallet must split it from the primary balance, which requires a small transaction fee now \(0\.0000\d+ NORTH\)\.$/.test(await p.textContent('[data-r-aside]')), await p.textContent('[data-r-aside]'));
  await p.click('[data-schedule]');
  ok('scheduled', await until(p, '[data-sent-title]', 'Scheduled') && await p.isHidden('[data-sent-txline]'));
  ok('done: one sentence, block wording', (await p.textContent('[data-sent-status]')).startsWith(`It will be sent after block ${lockBlock} (about `) && (await p.textContent('[data-sent-status]')).endsWith('from now), and you can copy or cancel it anytime under “Activity” until then.'), await p.textContent('[data-sent-status]'));
  let s = await stored();
  const walletId = s.wallets.list[0].id;
  let rec = s.scheduled[walletId][0];
  ok('kept as a waiting payment with its lock time', rec.status === 'waiting' && rec.locktime === lockBlock && rec.exported === false);
  ok('the scheduled payment itself was not sent', !cliJson('getrawmempool').includes(rec.txid));
  const splitId = rec.inputs[0].txid;
  const splitTx = cliJson('getrawtransaction', splitId, 'true');
  ok('the split was sent at once: a coin into exactly the payment + fee, and the rest', cliJson('getrawmempool').includes(splitId) && splitTx.vout.length === 2 && Math.round(splitTx.vout[0].value * 1e8) === Number(rec.amount) + Number(rec.fee));
  ok('the split is final (not replaceable)', splitTx.vin.every((i) => i.sequence === 0xfffffffe));
  ok('the scheduled payment spends exactly that coin, with no change', rec.inputs.length === 1 && rec.inputs[0].vout === 0 && rec.outputs.length === 1);
  const early = cliJson('testmempoolaccept', JSON.stringify([rec.hex]))[0];
  ok(`the node refuses it before block ${lockBlock} (${early['reject-reason']})`, early.allowed === false && early['reject-reason'] === 'non-final');
  ok('its lock time and sequence are what make it wait', (() => { const d = cliJson('decoderawtransaction', rec.hex); return d.locktime === lockBlock && d.vin.every((i) => i.sequence < 0xffffffff); })());

  await p.click('[data-tab="history"]');
  await p.reload(); await p.waitForSelector('[data-view="open"]:not([hidden])');
  ok('balance: exactly the payment is set aside', await until(p, '[data-pending]', `${(Number(rec.amount) + Number(rec.fee)) / 1e8} set aside for scheduled payments`), await p.textContent('[data-pending]'));
  ok('the split can\'t be sped up', await (async () => {
    await p.click('[data-tab="history"]');
    if (!(await until(p, '[data-history] li.pending:not([data-scheduled])'))) return false;
    const rowText = await p.textContent('[data-history] li.pending:not([data-scheduled])');
    ok('Activity: the split is "Scheduling fee", minus its fee only', rowText.includes('Scheduling fee') && rowText.includes('−0.0000'), rowText);
    await p.click('[data-history] li.pending:not([data-scheduled])');   // (a locator: survives the list being redrawn)
    ok('details: titled as the splitting fee, the fee as the amount, and what it was for',
      await until(p, '[data-tx-title]', 'Scheduling fee') && (await p.textContent('[data-tx-amount]')).startsWith('−0.0000')
      && await until(p, '[data-tx-note]', `for the 10 NORTH payment scheduled for after block ${lockBlock}.`), await p.textContent('[data-tx-note]'));
    const shown = await until(p, '[data-bump-error]', 'can\'t be replaced');
    ok('details: pending status says usually 2 minutes and when the payment itself goes', (await p.textContent('[data-tx-status]')).startsWith('Pending: confirms in the next block (usually about 2 minutes, sometimes longer). The scheduled payment itself is sent after block'), await p.textContent('[data-tx-status]'));
    mine(1);
    ok('details: turns confirmed by itself while open (30-second refresh)', await until(p, '[data-tx-status]', 'Confirmed', 45000), await p.textContent('[data-tx-status]'));
    await p.click('[data-view="tx"] [data-to="open"]');
    return shown;
  })());
  const spendable1 = Number((await p.textContent('[data-spendable]')).replace(/,/g, ''));
  ok('and not counted as spendable', spendable1 < spendable0, `${spendable0} -> ${spendable1}`);
  await p.click('[data-tab="history"]');
  if (process.env.SHOTS) { await until(p, '[data-history] li[data-scheduled]'); await p.screenshot({ path: `${process.env.SHOTS}/activity.png`, fullPage: true }); }
  ok('Activity lists it at the top, as scheduled', await until(p, '[data-history] li[data-scheduled]', `After block ${lockBlock}`));

  // not due yet: the background leaves it
  await sendDue();
  ok('before its block, the background does not send it', (await stored()).scheduled[walletId][0].status === 'waiting');

  // ---- 2. its block arrives: the background sends it
  mine(lockBlock - tip());
  ok(`chain at block ${lockBlock}`, tip() === lockBlock);
  await sendDue();
  s = await stored();
  rec = s.scheduled[walletId].find((r) => r.txid === rec.txid);
  ok('the background sent it at its block', rec.status === 'sent', rec.status);
  ok('the node has it in the mempool', cliJson('getrawmempool').includes(rec.txid));
  ok('it is now an ordinary pending payment', s.outgoing[walletId].some((r) => r.txid === rec.txid && r.status === 'pending'));
  mine(1);
  const got = cliJson('-rpcwallet=core', 'getreceivedbyaddress', payTo);
  ok('mined, and the recipient has exactly 10 NORTH', got === 10, String(got));

  // ---- 2b. for the next block, with the split still unconfirmed when it's due
  await p.reload(); await p.waitForSelector('[data-view="open"]:not([hidden])');
  await p.click('[data-tab="send"]');
  const nextTo = w('getnewaddress');
  await p.fill('[data-to-address]', nextTo);
  await p.fill('[data-amount]', '7');
  await p.check('[data-later]');
  await p.click('[data-later-kind="block"]');
  const nextBlock = tip() + 1;
  await p.fill('[data-later-block]', String(nextBlock));
  await p.click('[data-review]');
  await until(p, '[data-schedule]');
  await p.click('[data-schedule]');
  await until(p, '[data-sent-title]', 'Scheduled');
  const recN = (await stored()).scheduled[walletId].find((r) => r.status === 'waiting');
  const splitN = recN.inputs[0].txid;
  cli('prioritisetransaction', splitN, '0', '-100000000');   // keep the split out of the next block
  mine(1);
  ok(`block ${nextBlock} mined without the split`, tip() === nextBlock && cliJson('getrawmempool').includes(splitN));
  await sendDue();
  ok('due with its split still unconfirmed: sent anyway, as its child', (await stored()).scheduled[walletId].find((r) => r.txid === recN.txid).status === 'sent' && cliJson('getrawmempool').includes(recN.txid));
  cli('prioritisetransaction', splitN, '0', '100000000');
  mine(1);
  ok('both mined together; the recipient has 7 NORTH', cliJson('-rpcwallet=core', 'getreceivedbyaddress', nextTo) === 7 && cliJson('getrawmempool').length === 0);

  // ---- 2c. the split can't be sent: falls back to the smallest coin that covers it
  await p.reload(); await p.waitForSelector('[data-view="open"]:not([hidden])');
  await p.click('[data-tab="send"]');
  await p.fill('[data-to-address]', w('getnewaddress'));
  await p.fill('[data-amount]', '6');
  await p.check('[data-later]');
  await p.click('[data-later-kind="block"]');
  await p.fill('[data-later-block]', String(tip() + 50));
  await p.click('[data-review]');
  await until(p, '[data-schedule]');
  refuseNextBroadcast = true;
  await p.click('[data-schedule]');
  ok('split refused: still scheduled, and it says what it set aside instead', await until(p, '[data-sent-status]', 'couldn\'t split the amount from your balance'), await p.textContent('[data-sent-status]'));
  const recF = (await stored()).scheduled[walletId].find((r) => r.status === 'waiting');
  ok('the fallback spends one whole coin, with change back', recF.inputs.length === 1 && recF.outputs.length === 2);
  ok('nothing was sent for it', cliJson('getrawmempool').length === 0);
  await p.click('[data-tab="history"]');
  await p.click(`[data-history] li[data-scheduled="${recF.txid}"]`);
  await until(p, '[data-s-cancel-note]', 'simply deletes');
  await p.click('[data-s-cancel]');
  await p.waitForSelector('[data-view="open"]:not([hidden])');

  // ---- 3. a date lock, never copied: cancelling just deletes it
  await p.reload(); await p.waitForSelector('[data-view="open"]:not([hidden])');
  await p.click('[data-tab="send"]');
  await p.fill('[data-to-address]', w('getnewaddress'));
  await p.fill('[data-amount]', '3');
  await p.check('[data-later]');
  await p.click('[data-later-kind="time"]');
  await p.click('[data-review]');
  ok('a date lock reviews as "After <date> (in about N minutes)"', await until(p, '[data-r-when]', 'After ') && /\(in about (5[5-9]|6\d|70) minutes\)$/.test(await p.textContent('[data-r-when]')), await p.textContent('[data-r-when]'));
  ok('the date note says 10 to 20 minutes after, and suggests a block for an exact moment', (await p.textContent('[data-later-note]')).includes('usually 10 to 20 minutes after this time'));
  await p.click('[data-schedule]');
  await until(p, '[data-sent-title]', 'Scheduled');
  ok('done: one sentence, date wording', /^It will be sent after .+ \(usually 10 to 20 minutes later\), and you can copy or cancel it anytime under “Activity” until then\.$/.test(await p.textContent('[data-sent-status]')), await p.textContent('[data-sent-status]'));
  let rec2 = (await stored()).scheduled[walletId].find((r) => r.status === 'waiting');
  ok('the date is pre-filled an hour ahead (today, not tomorrow)', rec2.locktime > Date.now() / 1000 + 55 * 60 && rec2.locktime < Date.now() / 1000 + 70 * 60);
  ok('the node refuses it today', cliJson('testmempoolaccept', JSON.stringify([rec2.hex]))[0]['reject-reason'] === 'non-final');
  await p.click('[data-tab="history"]');
  await p.click(`[data-history] li[data-scheduled="${rec2.txid}"]`);
  if (process.env.SHOTS) { await until(p, '[data-s-cancel-note]'); await p.screenshot({ path: `${process.env.SHOTS}/details.png`, fullPage: true }); }
  ok('details: the agreed wording about copies', (await p.textContent('[data-s-actions]')).includes('This is the signed payment. Once its time comes, any TrueNorth node or explorer can send it (using sendrawtransaction), without requiring this or any browser. If you create a copy using the button below, whoever has access to the copy can send it once the time passes. The only way to prevent this would be to move the coins.'));
  ok('details: says cancelling only deletes it', await until(p, '[data-s-cancel-note]', 'simply deletes'));
  await p.click('[data-s-cancel]');
  await p.waitForSelector('[data-view="open"]:not([hidden])');
  rec2 = (await stored()).scheduled[walletId].find((r) => r.txid === rec2.txid);
  // (only its split went out, when it was scheduled; the coin it split off is free again)
  ok('cancelled without sending anything', rec2.status === 'cancelled' && !rec2.cancelledBy && !cliJson('getrawmempool').includes(rec2.txid)
    && cliJson('getrawmempool').every((id) => id === rec2.inputs[0].txid));

  // ---- 4. copied out, then cancelled: the coins move, and the copy can never be sent
  mine(1);
  await p.reload(); await p.waitForSelector('[data-view="open"]:not([hidden])');
  await p.click('[data-tab="send"]');
  await p.fill('[data-to-address]', w('getnewaddress'));
  await p.fill('[data-amount]', '2');
  await p.check('[data-later]');
  await p.click('[data-later-kind="block"]');
  await p.fill('[data-later-block]', String(tip() + 3));
  await p.click('[data-review]');
  await until(p, '[data-schedule]');
  await p.click('[data-schedule]');
  await until(p, '[data-sent-title]', 'Scheduled');
  let rec3 = (await stored()).scheduled[walletId].find((r) => r.status === 'waiting');
  await p.click('[data-tab="history"]');
  await p.click(`[data-history] li[data-scheduled="${rec3.txid}"]`);
  await p.click('[data-s-copy]');
  const copied = await until(p, '[data-s-status]', 'Copied', 5000);
  ok('Copy signed payment: copied, and counted as copied', copied && (await stored()).scheduled[walletId].find((r) => r.txid === rec3.txid).exported === true,
    copied ? '' : await p.textContent('[data-s-error]'));
  ok('after copying, cancelling means moving the coins', await until(p, '[data-s-cancel-note]', 'moves its coins') && (await p.textContent('[data-s-cancel]')).includes('moving'));
  await p.click('[data-s-cancel]');
  await p.waitForSelector('[data-view="open"]:not([hidden])', { timeout: 30000 });
  rec3 = (await stored()).scheduled[walletId].find((r) => r.txid === rec3.txid);
  ok('cancelled by a payment moving its coins', rec3.status === 'cancelled' && !!rec3.cancelledBy && cliJson('getrawmempool').includes(rec3.cancelledBy));
  mine(4);
  const late = cliJson('testmempoolaccept', JSON.stringify([rec3.hex]))[0];
  ok(`after its block, the copied payment can't be sent: its coins are gone (${late['reject-reason']})`, late.allowed === false && /missing|spent/.test(late['reject-reason']));

  // ---- 5. coins spent elsewhere: the background marks it and says so
  await p.reload(); await p.waitForSelector('[data-view="open"]:not([hidden])');
  await p.click('[data-tab="send"]');
  await p.fill('[data-to-address]', w('getnewaddress'));
  await p.fill('[data-amount]', '1');
  await p.check('[data-later]');
  await p.click('[data-later-kind="block"]');
  await p.fill('[data-later-block]', String(tip() + 1));
  await p.click('[data-review]');
  await until(p, '[data-schedule]');
  await p.click('[data-schedule]');
  await until(p, '[data-sent-title]', 'Scheduled');
  let rec4 = (await stored()).scheduled[walletId].find((r) => r.status === 'waiting');
  // as if another device with the same words spent those coins: move them (copy, then cancel), then put the
  // record back to waiting so the background still tries to send it
  await p.click('[data-tab="history"]');
  await p.click(`[data-history] li[data-scheduled="${rec4.txid}"]`);
  await p.click('[data-s-copy]');
  await until(p, '[data-s-cancel-note]', 'moves its coins');
  await p.click('[data-s-cancel]');
  await p.waitForSelector('[data-view="open"]:not([hidden])', { timeout: 30000 });
  await worker.evaluate(async ({ wid, id }) => {
    const { scheduled } = await chrome.storage.local.get('scheduled');
    const r = scheduled[wid].find((x) => x.txid === id); r.status = 'waiting'; delete r.cancelledBy;
    await chrome.storage.local.set({ scheduled });
  }, { wid: walletId, id: rec4.txid });
  mine(2);
  await sendDue();
  rec4 = (await stored()).scheduled[walletId].find((r) => r.txid === rec4.txid);
  ok('coins spent by another payment: marked as impossible to send', rec4.status === 'spent', rec4.status);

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
