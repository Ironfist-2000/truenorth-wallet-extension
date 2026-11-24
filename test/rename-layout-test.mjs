// The wallet list's rename form: the name box must span the row, so you can see what you type.
// Needs no node or explorer (renaming is local).   npm run build && node test/rename-layout-test.mjs
import { chromium } from 'playwright';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';

const ext = path.resolve('dist');
const profile = mkdtempSync(path.join(tmpdir(), 'tnw-rename-'));
const ctx = await chromium.launchPersistentContext(profile, { channel: 'chromium', headless: true, args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`] });
let failures = 0;
const ok = (name, cond, extra = '') => { console.log(`${cond ? 'ok  ' : 'FAIL'} ${name}${extra ? ' -- ' + extra : ''}`); if (!cond) failures++; };
try {
  let [worker] = ctx.serviceWorkers(); worker ??= await ctx.waitForEvent('serviceworker');
  const p = await ctx.newPage();
  await p.setViewportSize({ width: 380, height: 600 });
  await p.goto(`chrome-extension://${new URL(worker.url()).host}/popup.html`);
  await p.click('[data-view="welcome"] [data-to="create"]');
  const words = (await p.$$eval('[data-create-words] li', (l) => l.map((x) => x.textContent))).join(' ').split(' ');
  await p.click('[data-create-written]');
  for (const input of await p.$$('[data-check-inputs] input')) await input.fill(words[Number(await input.getAttribute('data-index'))]);
  await p.click('[data-check]');
  await p.fill('[data-pw]', 'rename test 1'); await p.fill('[data-pw2]', 'rename test 1'); await p.click('[data-save]');
  await p.waitForSelector('[data-view="open"]:not([hidden])', { timeout: 30000 });
  await p.click('[data-to="wallets"]');
  await p.waitForSelector('[data-view="wallets"]:not([hidden])');
  const row = await p.locator('[data-wallet-list] li').first().boundingBox();
  await p.click('[data-wallet-list] li:first-child [data-rename]');
  const box = await p.locator('[data-rename-input]').boundingBox();
  ok('the name box spans most of the row', box.width > row.width * 0.6, `box ${Math.round(box.width)}px, row ${Math.round(row.width)}px`);
  await p.fill('[data-rename-input]', 'Everyday spending');
  const fits = await p.$eval('[data-rename-input]', (el) => el.scrollWidth <= el.clientWidth + 1);
  ok('a typical name fits without scrolling inside the box', fits);
  await p.screenshot({ path: path.join(tmpdir(), 'tnw-rename.png') });
  await p.press('[data-rename-input]', 'Enter');
  await p.waitForFunction(() => document.querySelector('[data-wallet-list] .wname')?.textContent === 'Everyday spending', null, { timeout: 10000 }).catch(() => {});
  ok('saved', (await p.textContent('[data-wallet-list] .wname')) === 'Everyday spending');
} finally {
  await ctx.close();
  rmSync(profile, { recursive: true, force: true });
}
console.log(failures ? `${failures} FAILED` : 'ALL PASSED');
process.exit(failures ? 1 : 0);
