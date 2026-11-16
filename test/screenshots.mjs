// Screenshots of the popup (dark and light) for review and the store listing.
//   npm run build:regtest && node test/screenshots.mjs <out dir>
import { chromium } from 'playwright';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';

const out = process.argv[2] || '.';
const ext = path.resolve('dist-regtest');
for (const scheme of ['dark', 'light']) {
  const profile = mkdtempSync(path.join(tmpdir(), 'tnw-shot-'));
  const ctx = await chromium.launchPersistentContext(profile, {
    channel: 'chromium', headless: true, colorScheme: scheme, viewport: { width: 360, height: 600 },
    args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`],
  });
  let [worker] = ctx.serviceWorkers(); worker ??= await ctx.waitForEvent('serviceworker');
  const p = await ctx.newPage();
  await p.goto(`chrome-extension://${new URL(worker.url()).host}/popup.html`);
  await p.waitForSelector('[data-view="welcome"]:not([hidden])');
  await p.screenshot({ path: `${out}/ext-${scheme}-1-welcome.png` });
  await p.click('[data-view="welcome"] [data-to="create"]');
  await p.screenshot({ path: `${out}/ext-${scheme}-2-words.png` });
  const words = (await p.$$eval('[data-create-words] li', (l) => l.map((x) => x.textContent)));
  await p.click('[data-create-written]');
  for (const i of await p.$$('[data-check-inputs] input')) await i.fill(words[Number(await i.getAttribute('data-index'))]);
  await p.click('[data-check]');
  await p.fill('[data-pw]', 'screenshot pw'); await p.fill('[data-pw2]', 'screenshot pw'); await p.click('[data-save]');
  await p.waitForFunction(() => (document.querySelector('[data-address]')?.textContent || '').length > 0, null, { timeout: 60000 });
  await p.waitForTimeout(500);
  await p.screenshot({ path: `${out}/ext-${scheme}-3-receive.png` });
  await p.click('[data-tab="receive"]');
  await p.screenshot({ path: `${out}/ext-${scheme}-3b-receive-tab.png` });
  await p.click('[data-tab="send"]');
  await p.screenshot({ path: `${out}/ext-${scheme}-4-send.png` });
  await p.click('[data-to="wallets"]');
  await p.waitForSelector('[data-view="wallets"]:not([hidden])');
  await p.screenshot({ path: `${out}/ext-${scheme}-6-wallets.png` });
  await p.click('[data-view="wallets"] [data-to="open"]');
  await p.click('[data-lock]');
  await p.screenshot({ path: `${out}/ext-${scheme}-5-locked.png` });
  await ctx.close();
  rmSync(profile, { recursive: true, force: true });
}
console.log('screenshots written to', out);
