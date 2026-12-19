// Stored records changed from several extension pages at once (the popup, a full tab, the background worker):
// each change must survive. Builds a test page from the real records.js into a copy of dist-regtest/, opens it
// twice, and has both pages add records to the same lists at the same moment. The same burst through a plain
// read-then-write (no lock) is run first, to show the test does catch lost changes.
//   npm run build:regtest && node test/records-race-test.mjs
import { chromium } from 'playwright';
import { build } from 'esbuild';
import { cpSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';

let failures = 0;
const ok = (name, cond, extra = '') => { console.log(`${cond ? 'ok  ' : 'FAIL'} ${name}${extra ? ' -- ' + extra : ''}`); if (!cond) failures++; };

const ext = mkdtempSync(path.join(tmpdir(), 'tnw-race-ext-'));
cpSync(path.resolve('dist-regtest'), ext, { recursive: true });
writeFileSync(path.join(ext, 'race.html'), '<!DOCTYPE html><meta charset="utf-8"><script type="module" src="race.js"></script>');
writeFileSync(path.join(ext, 'race-entry.js'), `
import * as R from '${path.resolve('src/lib/records.js')}';
window.R = R;
// the old way: read, change, write back, with nothing stopping another page in between
window.naiveAdd = async (walletId, rec) => {
  const { naive: all = {} } = await chrome.storage.local.get('naive');
  await new Promise((r) => setTimeout(r, Math.random() * 5));
  all[walletId] = [rec, ...(all[walletId] || [])];
  await chrome.storage.local.set({ naive: all });
};
window.ready = true;`);
await build({ entryPoints: [path.join(ext, 'race-entry.js')], bundle: true, format: 'esm', outfile: path.join(ext, 'race.js'), logLevel: 'warning' });

const profile = mkdtempSync(path.join(tmpdir(), 'tnw-race-profile-'));
const ctx = await chromium.launchPersistentContext(profile, { channel: 'chromium', headless: true, args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`] });
try {
  let [worker] = ctx.serviceWorkers(); worker ??= await ctx.waitForEvent('serviceworker');
  const base = `chrome-extension://${new URL(worker.url()).host}`;
  const pages = [];
  for (let i = 0; i < 2; i++) {
    const p = await ctx.newPage();
    await p.goto(`${base}/race.html`);
    await p.waitForFunction(() => window.ready);
    pages.push(p);
  }
  const N = 20;   // per page and wallet (lists keep 50)
  const burst = (fn) => Promise.all(pages.map((p, k) => p.evaluate(async ({ k, N, fn }) => {
    const jobs = [];
    for (let i = 0; i < N; i++) for (const w of ['w1', 'w2']) {
      const rec = { txid: `${w}-${k}-${i}` };
      jobs.push(fn === 'naive' ? window.naiveAdd(w, rec) : window.R.addOutgoing(w, rec));
    }
    await Promise.all(jobs);
  }, { k, N, fn })));
  const count = (key) => pages[0].evaluate(async (key) => { const { [key]: all = {} } = await chrome.storage.local.get(key); return Object.fromEntries(Object.entries(all).map(([w, l]) => [w, l.length])); }, key);

  await burst('naive');
  const naive = await count('naive');
  ok('without the lock, changes are lost (the test can see the race)', (naive.w1 || 0) + (naive.w2 || 0) < 4 * N, JSON.stringify(naive));

  await burst('locked');
  const locked = await count('outgoing');
  ok(`with the lock, all ${4 * N} records from both pages are kept`, locked.w1 === 2 * N && locked.w2 === 2 * N, JSON.stringify(locked));

  // a change that fails leaves the record as it was, and the lock is released for the next one
  const r = await pages[0].evaluate(async () => {
    try { await window.R.changeLocks('w1', () => { throw new Error('refused'); }); } catch (e) { var err = e.message; }
    await window.R.changeLocks('w1', (l) => [{ address: 'a' }, ...l]);
    return { err, n: (await window.R.locks('w1')).length };
  });
  ok('a refused change saves nothing and doesn\'t hold the lock', r.err === 'refused' && r.n === 1, JSON.stringify(r));

  // the background worker shares the same locks
  await Promise.all([
    worker.evaluate(async () => { for (let i = 0; i < 30; i++) { const { unseen = 0 } = await chrome.storage.local.get('unseen'); void unseen; } }),
    ...pages.map((p) => p.evaluate(async () => { await Promise.all(Array.from({ length: 25 }, () => window.R.mutate('unseen', (n = 0) => n + 1))); })),
  ]);
  ok('a counter bumped 50 times from two pages ends at 50', (await pages[0].evaluate(async () => (await chrome.storage.local.get('unseen')).unseen)) === 50);
} catch (e) { ok('exception', false, String(e.stack || e).slice(0, 600)); }
finally {
  await ctx.close().catch(() => {});
  rmSync(ext, { recursive: true, force: true }); rmSync(profile, { recursive: true, force: true });
  console.log(failures ? `${failures} FAILED` : 'ALL PASSED'); process.exit(failures ? 1 : 0);
}
