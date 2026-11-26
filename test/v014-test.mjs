// 0.1.4 fixes, in the real extension against a stand-in explorer (Playwright answers its requests):
//   - a payment to one of the wallet's own addresses (Max) is the wallet's at once, labelled as a move
//   - a 24-word wallet's saved file says 24 words and restores (Mlurp's report)
//   - Activity says so when the explorer's history fails; Copy address is off without an address
//   - the address book changed in another window updates the picker and the "Saved as" label
// Needs no node or explorer.   npm run build && node test/v014-test.mjs
import { chromium } from 'playwright';
import { createHash } from 'crypto';
import { mkdtempSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { generateMnemonic } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english.js';

const ext = path.resolve('dist');
let failures = 0;
const ok = (name, cond, extra = '') => { console.log(`${cond ? 'ok  ' : 'FAIL'} ${name}${extra ? ' -- ' + extra : ''}`); if (!cond) failures++; };
const N = 100_000_000n;

// ---- the stand-in explorer
const ex = { coins: new Map(), used: new Set(), history: new Map(), height: 100, historyDown: false, down: false };
function txidOf(hex) {   // txid of a (witness) transaction: the hash of it without marker, flag and witnesses
  const b = Buffer.from(hex, 'hex');
  let i = 4;
  const vi = () => { const f = b[i++]; if (f < 0xfd) return f; if (f === 0xfd) { const v = b.readUInt16LE(i); i += 2; return v; } const v = b.readUInt32LE(i); i += 4; return v; };
  const segwit = b[4] === 0 && b[5] === 1;
  if (segwit) i = 6;
  const start = i;
  // (vi() moves i itself, so its result is added in a separate step: "i += vi()" would lose that move)
  const nIn = vi(); for (let k = 0; k < nIn; k++) { i += 36; const len = vi(); i += len + 4; }
  const nOut = vi(); for (let k = 0; k < nOut; k++) { i += 8; const len = vi(); i += len; }
  const end = i;
  const stripped = Buffer.concat([b.subarray(0, 4), b.subarray(start, end), b.subarray(b.length - 4)]);
  const h = createHash('sha256').update(createHash('sha256').update(stripped).digest()).digest();
  return Buffer.from(h).reverse().toString('hex');
}
async function explorer(route) {
  const url = new URL(route.request().url());
  const json = (body, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
  if (ex.down) return route.abort();
  const p = url.pathname;
  if (p.endsWith('/wallet/activity')) {
    const a = url.searchParams.get('addresses').split(',');
    return json({ indexing: false, activity: Object.fromEntries(a.map((x) => [x, { tx_count: ex.used.has(x) ? 1 : 0 }])) });
  }
  if (p.endsWith('/wallet/utxos')) {
    const a = url.searchParams.get('addresses').split(',');
    return json({ utxos: Object.fromEntries(a.map((x) => [x, [...ex.coins.values()].filter((c) => c.address === x)
      .map((c) => ({ txid: c.txid, vout: c.vout, amount: String(c.amount), spendable: true, spent_in_mempool_by: c.spentBy || null }))])) });
  }
  if (p.endsWith('/wallet/fees')) return json({ minimum: 1, normal: 2, fast: 3 });
  if (p.endsWith('/wallet/broadcast')) {
    const id = txidOf(JSON.parse(route.request().postData()).hex);
    for (const c of ex.coins.values()) if (!c.spentBy) c.spentBy = id;   // Max: every coin
    ex.broadcast = id;
    return json({ txid: id });
  }
  if (p.includes('/wallet/tx/')) return json({ txid: p.split('/').pop(), confirmations: 0 });
  if (p.endsWith('/summary')) {
    if (ex.historyDown) return json({ error: 'history temporarily unavailable' }, 503);
    const a = p.split('/').at(-2);
    return json({ address: a, indexed_height: ex.height, recent_transactions: ex.history.get(a) || [] });
  }
  return json({ error: `stand-in explorer: ${p}` }, 404);
}

async function launch() {
  const profile = mkdtempSync(path.join(tmpdir(), 'tnw-014-'));
  const ctx = await chromium.launchPersistentContext(profile, { channel: 'chromium', headless: true, acceptDownloads: true, args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`] });
  await ctx.route('https://tnexplore.com/**', explorer);
  let [worker] = ctx.serviceWorkers(); worker ??= await ctx.waitForEvent('serviceworker');
  return { ctx, profile, base: `chrome-extension://${new URL(worker.url()).host}` };
}
async function popup(ctx, base) {
  const p = await ctx.newPage();
  await p.setViewportSize({ width: 380, height: 640 });
  p.on('dialog', (d) => d.accept());
  await p.goto(`${base}/popup.html`);
  return p;
}
async function setPassword(p, pw) {
  await p.fill('[data-pw]', pw); await p.fill('[data-pw2]', pw); await p.click('[data-save]');
  await p.waitForSelector('[data-view="open"]:not([hidden])', { timeout: 30000 });
}

const runs = [];
try {
  // ======== 24 words: restore, save the file, restore from the file
  {
    const { ctx, profile, base } = await launch(); runs.push([ctx, profile]);
    const words24 = generateMnemonic(wordlist, 256);
    const p = await popup(ctx, base);
    await p.click('[data-view="welcome"] [data-to="restore"]');
    await p.fill('[data-restore-words]', words24);
    await p.click('[data-restore]');
    await setPassword(p, 'twenty four 1');
    await p.waitForFunction(() => /^north1/.test(document.querySelector('[data-address]').textContent), null, { timeout: 20000 });
    const firstAddr = await p.textContent('[data-address]');
    await p.click('[data-to="settings"]');
    await p.fill('[data-show-pw]', 'twenty four 1');
    await p.click('[data-show-words]');
    await p.waitForSelector('[data-shown-words]:not([hidden])', { timeout: 20000 });
    const [download] = await Promise.all([p.waitForEvent('download'), p.click('[data-save-shown]')]);
    const file = readFileSync(await download.path(), 'utf8');
    ok('saved file: 24 numbered words', /24\. \w+/.test(file));
    ok('saved file: says "These 24 words"', file.includes('These 24 words are the wallet.'));
    ok('saved file: doesn\'t say 12', !/\b12 words\b/.test(file));

    const second = await launch(); runs.push([second.ctx, second.profile]);
    const q = await popup(second.ctx, second.base);
    await q.click('[data-view="welcome"] [data-to="restore"]');
    await q.fill('[data-restore-words]', file);
    await q.click('[data-restore]');
    ok('the saved file restores (no "aren\'t valid recovery words")', await q.isHidden('[data-restore-error]'), await q.textContent('[data-restore-error]'));
    await setPassword(q, 'twenty four 2');
    await q.waitForFunction(() => /^north1/.test(document.querySelector('[data-address]').textContent), null, { timeout: 20000 });
    ok('...to the same wallet (same first address)', (await q.textContent('[data-address]')) === firstAddr);
  }

  // ======== a Max payment to the wallet's own address
  {
    const { ctx, profile, base } = await launch(); runs.push([ctx, profile]);
    const p = await popup(ctx, base);
    await p.click('[data-view="welcome"] [data-to="create"]');
    const words = (await p.$$eval('[data-create-words] li', (l) => l.map((x) => x.textContent))).join(' ').split(' ');
    await p.click('[data-create-written]');
    for (const input of await p.$$('[data-check-inputs] input')) await input.fill(words[Number(await input.getAttribute('data-index'))]);
    await p.click('[data-check]');
    await setPassword(p, 'self pay test 1');
    await p.waitForFunction(() => /^north1/.test(document.querySelector('[data-address]').textContent), null, { timeout: 20000 });
    ok('Copy address is on once there is an address', !(await p.isDisabled('[data-copy]')));
    const addr1 = await p.textContent('[data-address]');
    // fund it: 10 NORTH, confirmed
    ex.used.add(addr1);
    ex.coins.set('f:0', { txid: 'f'.repeat(64), vout: 0, amount: 10n * N, address: addr1 });
    ex.history.set(addr1, [{ txid: 'f'.repeat(64), time: 1_800_000_000, height: 99, confirmations: 2, direction: 'received', amount: 10 }]);
    await p.reload();
    await p.waitForFunction(() => document.querySelector('[data-spendable]').textContent.startsWith('10'), null, { timeout: 20000 });
    const addr2 = await p.textContent('[data-address]');
    ok('funded: 10 NORTH, a new receive address', addr2 !== addr1, addr2);

    await p.click('[data-tab="send"]');
    await p.fill('[data-to-address]', addr2);
    await p.click('[data-max]');
    await p.waitForFunction(() => document.querySelector('[data-amount]').value !== '', null, { timeout: 10000 });
    await p.click('[data-review]');
    await p.waitForSelector('[data-review-box]:not([hidden])', { timeout: 20000 });
    await p.click('[data-confirm]');
    await p.waitForSelector('[data-sent]:not([hidden])', { timeout: 30000 });
    ok('sent (broadcast to the stand-in)', Boolean(ex.broadcast));

    await p.click('[data-tab="receive"]').catch(() => {});
    await p.waitForFunction(() => /^9\.99/.test(document.querySelector('[data-spendable]').textContent), null, { timeout: 20000 }).catch(() => {});
    const spendable = await p.textContent('[data-spendable]');
    ok('while pending: the coins are still the wallet\'s (not 0)', /^9\.99/.test(spendable), spendable);
    ok('while pending: nothing shown as "Sent … confirming"', !/Sent/.test(await p.textContent('[data-pending]')), await p.textContent('[data-pending]'));
    await p.click('[data-tab="history"]');
    await p.waitForSelector('[data-history] li.pending', { timeout: 20000 });
    const row = await p.textContent('[data-history] li.pending');
    ok('Activity: "To your own address", only the fee leaving', row.includes('To your own address') && /−0\.0000/.test(row), row);
    await p.click('[data-history] li.pending');
    await p.waitForSelector('[data-view="tx"]:not([hidden])');
    ok('details: "Moving to your own address"', (await p.textContent('[data-tx-title]')) === 'Moving to your own address');

    // ======== the explorer's history fails (balances still work): say so
    await p.click('[data-view="tx"] [data-to="open"]');
    ex.historyDown = true;
    await p.reload();
    await p.waitForFunction(() => document.querySelector('[data-spendable]').textContent !== '–', null, { timeout: 20000 });
    await p.click('[data-tab="history"]');
    ok('history down: a message, not a blank list', await p.waitForSelector('[data-history-error]:not([hidden])', { timeout: 60000 }).then(() => true, () => false));
    ok('history down: not "No transactions yet"', await p.isHidden('[data-history-empty]'));
    ex.historyDown = false;

    // ======== the explorer can't be reached: no address, so no Copy address
    ex.down = true;
    await p.reload();
    await p.waitForFunction(() => document.querySelector('[data-pending]').textContent.length > 0, null, { timeout: 40000 }).catch(() => {});
    ok('explorer down: Copy address is off', await p.isDisabled('[data-copy]') && await p.isDisabled('[data-head-copy]'));
    ex.down = false;

    // ======== the address book changed in another window
    await p.reload();
    await p.waitForFunction(() => /^north1/.test(document.querySelector('[data-address]').textContent), null, { timeout: 20000 });
    const other = await popup(ctx, base);
    await other.waitForSelector('[data-view="open"]:not([hidden])', { timeout: 20000 });
    await other.click('[data-to="settings"]');
    const added = await other.evaluate(async (a) => {
      const { contacts = [] } = await chrome.storage.local.get('contacts');
      await chrome.storage.local.set({ contacts: [...contacts, { name: 'Coffee shop', address: a, net: 'north' }] });
      return true;
    }, addr1);
    await p.click('[data-tab="send"]');
    await p.click('[data-contacts-toggle]');
    ok('picker lists the contact', added && (await p.textContent('[data-contacts-pick]')).includes('Coffee shop'));
    await p.fill('[data-to-address]', addr1); await p.dispatchEvent('[data-to-address]', 'input');
    await p.click('[data-contacts-toggle]'); await p.click('[data-contacts-toggle]');
    ok('"Saved as" shows', await p.isVisible('[data-to-name]'));
    await other.goto(`${base}/popup.html`);
    await other.waitForSelector('[data-view="open"]:not([hidden])', { timeout: 20000 });
    await other.click('[data-to="settings"]');
    await other.waitForSelector('[data-contact-remove]', { timeout: 10000 });
    await other.click('[data-contact-remove]');
    await p.waitForFunction(() => !document.querySelector('[data-contacts-pick]').textContent.includes('Coffee shop'), null, { timeout: 5000 }).catch(() => {});
    ok('deleted in the other window: gone from this picker at once', !(await p.textContent('[data-contacts-pick]')).includes('Coffee shop'));
    ok('...and the "Saved as" label is gone', await p.isHidden('[data-to-name]'));
  }
} finally {
  for (const [ctx, profile] of runs) { await ctx.close().catch(() => {}); rmSync(profile, { recursive: true, force: true }); }
}
console.log(failures ? `${failures} FAILED` : 'ALL PASSED');
process.exit(failures ? 1 : 0);
