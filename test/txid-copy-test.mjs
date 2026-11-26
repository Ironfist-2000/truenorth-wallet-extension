// The transaction ID is shown shortened; the copy buttons beside it (Sent card and transaction details)
// must copy all 64 characters. Needs no node or explorer: the test fills in an ID as the popup does after
// a payment or when details open.   npm run build && node test/txid-copy-test.mjs
import { chromium } from 'playwright';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';

const ext = path.resolve('dist');
const profile = mkdtempSync(path.join(tmpdir(), 'tnw-txid-'));
const ctx = await chromium.launchPersistentContext(profile, { channel: 'chromium', headless: true, args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`] });
const TXID = 'c898027c188b49728f86cec44c51461fa1978aabdf8e3d3ad810be4ea04c8618';
let failures = 0;
const ok = (name, cond, extra = '') => { console.log(`${cond ? 'ok  ' : 'FAIL'} ${name}${extra ? ' -- ' + extra : ''}`); if (!cond) failures++; };
try {
  let [worker] = ctx.serviceWorkers(); worker ??= await ctx.waitForEvent('serviceworker');
  const base = `chrome-extension://${new URL(worker.url()).host}`;
  const p = await ctx.newPage();
  await p.setViewportSize({ width: 380, height: 600 });
  await p.goto(`${base}/popup.html`);
  await p.click('[data-view="welcome"] [data-to="create"]');
  const words = (await p.$$eval('[data-create-words] li', (l) => l.map((x) => x.textContent))).join(' ').split(' ');
  await p.click('[data-create-written]');
  for (const input of await p.$$('[data-check-inputs] input')) await input.fill(words[Number(await input.getAttribute('data-index'))]);
  await p.click('[data-check]');
  await p.fill('[data-pw]', 'txid test 12'); await p.fill('[data-pw2]', 'txid test 12'); await p.click('[data-save]');
  await p.waitForSelector('[data-view="open"]:not([hidden])', { timeout: 30000 });
  // Tests can't be granted clipboard access on an extension page: record what the button writes.
  await p.evaluate(() => { window.copied = null; navigator.clipboard.writeText = async (t) => { window.copied = t; }; });
  const copied = () => p.evaluate(() => window.copied);

  // Sent card, as after a payment: the shortened link and the button carrying the whole ID
  await p.evaluate((id) => {
    document.querySelector('[data-send-form]')?.setAttribute('hidden', '');
    document.querySelector('[data-pane="send"]')?.removeAttribute('hidden');
    document.querySelector('[data-sent]').hidden = false;
    document.querySelector('[data-sent-link]').textContent = `${id.slice(0, 16)}…`;
    document.querySelector('[data-sent-copy]').dataset.txid = id;
  }, TXID);
  await p.click('[data-tab="send"]').catch(() => {});
  await p.evaluate((id) => { document.querySelector('[data-sent]').hidden = false; document.querySelector('[data-sent-copy]').dataset.txid = id; }, TXID);
  const sentBtn = p.locator('[data-sent-copy]');
  ok('Sent: a copy button beside the transaction link', await sentBtn.isVisible());
  await sentBtn.click();
  ok('Sent: copies the full 64-character ID', (await copied()) === TXID);
  ok('Sent: shows a tick after copying', await p.locator('[data-sent-copy] [data-copy-on]').isVisible());
  const link = await p.locator('[data-sent-link]').boundingBox(), btn = await sentBtn.boundingBox();
  ok('Sent: the button sits on the link\'s line', Math.abs((link.y + link.height / 2) - (btn.y + btn.height / 2)) < 12, JSON.stringify({ link, btn }));
  await p.screenshot({ path: path.join(tmpdir(), 'tnw-txid-sent.png') });

  // Transaction details
  await p.evaluate((id) => {
    for (const v of document.querySelectorAll('[data-view]')) v.hidden = v.dataset.view !== 'tx';
    document.querySelector('[data-tx-link]').textContent = `${id.slice(0, 16)}…`;
    document.querySelector('[data-tx-copy]').dataset.txid = id;
  }, TXID);
  await p.evaluate(() => { window.copied = null; });
  await p.click('[data-tx-copy]');
  ok('details: copies the full 64-character ID', (await copied()) === TXID);
  await p.screenshot({ path: path.join(tmpdir(), 'tnw-txid-details.png') });
  await p.waitForTimeout(1700);
  ok('the tick goes back to the copy icon', await p.locator('[data-tx-copy] [data-copy-off]').isVisible());
} finally {
  await ctx.close();
  rmSync(profile, { recursive: true, force: true });
}
console.log(failures ? `${failures} FAILED` : 'ALL PASSED');
process.exit(failures ? 1 : 0);
