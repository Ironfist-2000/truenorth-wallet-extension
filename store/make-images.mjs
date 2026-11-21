// Chrome Web Store images: five 1280x800 screenshots and the 440x280 small promo tile, into store/.
// The extension is built for mainnet against a local demo explorer (this script serves it), holding a
// demo wallet restored from the BIP39 test words ("abandon ... about"): real north1z addresses, demo
// balances and history, and a demo shop page with a Pay with NORTH link.
//   node scripts/build.mjs --demo=http://127.0.0.1:3499 && node store/make-images.mjs
import { chromium } from 'playwright';
import { createServer } from 'http';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { deriveFromWords, keyAt, NETWORKS } from '../src/lib/northkeys.js';

const PORT = 3499;
const WORDS = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const { master } = await deriveFromWords(WORDS);
const r0 = keyAt(master, 0, 0, NETWORKS.main).address, c0 = keyAt(master, 1, 0, NETWORKS.main).address;
const shop = (await deriveFromWords('legal winner thank year wave sausage worth useful legal winner thank yellow')).address;

// ---- the demo explorer: a block reward and a payment received, one payment sent with change
const TIP = 28400, now = Math.floor(Date.now() / 1000);
const tx = (n) => n.repeat(64).slice(0, 64);
const at = (h) => ({ height: h, confirmations: TIP - h + 1, time: now - (TIP - h) * 120 });
const history = {
  [r0]: [
    { txid: tx('c3'), ...at(28390), coinbase: false, amount: 25, direction: 'sent' },
    { txid: tx('b2'), ...at(28310), coinbase: false, amount: 25, direction: 'received' },
    { txid: tx('a1'), ...at(27980), coinbase: true, amount: 512, direction: 'received' },
  ],
  [c0]: [{ txid: tx('c3'), ...at(28390), coinbase: false, amount: 12.49999775, direction: 'received' }],
};
const utxos = {
  [r0]: [{ txid: tx('a1'), vout: 0, amount: '51200000000', spendable: true }],
  [c0]: [{ txid: tx('c3'), vout: 1, amount: '1249999775', spendable: true }],
};
const json = (res, body, status = 200) => { res.writeHead(status, { 'content-type': 'application/json', 'access-control-allow-origin': '*' }); res.end(JSON.stringify(body)); };
const server = createServer((req, res) => {
  const u = new URL(req.url, `http://127.0.0.1:${PORT}`);
  const addrs = (u.searchParams.get('addresses') || '').split(',').filter(Boolean);
  if (u.pathname === '/shop.html') {
    res.writeHead(200, { 'content-type': 'text/html' });
    return res.end(`<!doctype html><title>Maple Coffee</title><body style="font:16px system-ui;background:#f5f4f0;display:grid;place-items:center;height:90vh">
      <div style="background:#fff;padding:32px 40px;border-radius:14px;box-shadow:0 2px 12px #0002;text-align:center">
      <h1 style="margin:0 0 6px">Maple Coffee</h1><p>1 kg house roast · 4.20 NORTH</p>
      <a id="pay" href="truenorth:${shop}?amount=4.2&label=Maple%20Coffee&message=Order%201043" style="display:inline-block;margin-top:10px;padding:12px 22px;border-radius:999px;background:#1b1a17;color:#e5b53e;text-decoration:none;font-weight:600">Pay with NORTH</a></div>`);
  }
  if (u.pathname === '/api/v1/wallet/activity') return json(res, { indexing: false, activity: Object.fromEntries(addrs.map((a) => [a, { tx_count: history[a]?.length || 0, balance: (utxos[a] || []).reduce((n, x) => n + Number(x.amount), 0) }])) });
  if (u.pathname === '/api/v1/wallet/utxos') return json(res, { utxos: Object.fromEntries(addrs.map((a) => [a, utxos[a] || []])) });
  if (u.pathname === '/api/v1/wallet/fees') return json(res, { minimum: 1, normal: 2, fast: 4 });
  const m = u.pathname.match(/^\/api\/v1\/address\/([^/]+)\/summary$/);
  if (m) return json(res, { indexed_height: TIP, recent_transactions: history[m[1]] || [] });
  return json(res, { error: 'not in the demo' }, 404);
});
await new Promise((r) => server.listen(PORT, '127.0.0.1', r));

// ---- capture the scenes from the demo build
const ext = path.resolve('dist-demo');
const profile = mkdtempSync(path.join(tmpdir(), 'tnw-store-'));
const ctx = await chromium.launchPersistentContext(profile, {
  channel: 'chromium', headless: true, colorScheme: 'dark', viewport: { width: 360, height: 600 }, deviceScaleFactor: 2,
  args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`],
});
let [worker] = ctx.serviceWorkers(); worker ??= await ctx.waitForEvent('serviceworker');
const base = `chrome-extension://${new URL(worker.url()).host}`;
const shots = {};
const p = await ctx.newPage();
await p.goto(`${base}/popup.html`);
await p.waitForSelector('[data-view="welcome"]:not([hidden])');
shots.welcome = await p.screenshot();
await p.click('[data-view="welcome"] [data-to="restore"]');
await p.waitForSelector('[data-view="restore"]:not([hidden])');
await p.fill('[data-restore-words]', WORDS); await p.click('[data-restore]');
await p.waitForSelector('[data-view="password"]:not([hidden])');
await p.fill('[data-pw]', 'store demo pw'); await p.fill('[data-pw2]', 'store demo pw');
await p.fill('[data-wallet-name]', 'Everyday');
await p.click('[data-save]');
await p.waitForFunction(() => /524\.4/.test(document.querySelector('[data-spendable]')?.textContent || ''), null, { timeout: 30000 });
await p.waitForFunction(() => document.querySelectorAll('[data-pane="history"] li').length >= 3, null, { timeout: 30000 }).catch(() => {});
await p.waitForTimeout(600);
shots.activity = await p.screenshot();
await p.click('[data-tab="receive"]'); await p.waitForTimeout(400);
shots.receive = await p.screenshot();
await p.click('[data-tab="send"]');
await p.fill('[data-to-address]', shop); await p.fill('[data-amount]', '4.2');
await p.click('[data-review]');
await p.waitForSelector('[data-review-box]:not([hidden])', { timeout: 20000 });
await p.waitForTimeout(400);
shots.send = await p.screenshot();
await p.click('[data-cancel]');
// website payments are opt-in: turn them on, as a user would, before visiting the shop
await p.click('[data-to="settings"]'); await p.waitForSelector('[data-view="settings"]:not([hidden])');
await p.check('[data-sitepay]'); await p.waitForFunction(() => /On\./.test(document.querySelector('[data-sitepay-note]')?.textContent || ''), null, { timeout: 15000 });
await p.click('[data-view="settings"] [data-to="open"]');

// the shop under a reserved .example name (never a real site), so the approval window shows a shop's origin
await ctx.route('https://maple-coffee.example/**', async (route) => route.fulfill({ status: 200, contentType: 'text/html', body: await (await fetch(`http://127.0.0.1:${PORT}/shop.html`)).text() }));
const page = await ctx.newPage();
await page.goto('https://maple-coffee.example/');
const [ap] = await Promise.all([ctx.waitForEvent('page', { timeout: 15000 }), page.click('#pay')]);
await ap.setViewportSize({ width: 380, height: 640 });
await ap.waitForFunction(() => !document.querySelector('[data-pay]')?.disabled, null, { timeout: 30000 }).catch(() => {});
await ap.waitForTimeout(600);
shots.approve = await ap.screenshot();
await ctx.close(); rmSync(profile, { recursive: true, force: true }); server.close();

// ---- frame them: 1280x800, caption on the left, the window on the right; plus the promo tile
const b64 = (buf) => buf.toString('base64');
const leaf = b64(readFileSync('assets/leaf-512.webp'));
const font = (w) => b64(readFileSync(`src/fonts/ibm-plex-mono-latin-${w}-normal.woff2`));
const b = await chromium.launch();
const pg = await b.newPage({ viewport: { width: 1280, height: 800 } });
const css = `@font-face { font-family: Plex; font-weight: 600; src: url(data:font/woff2;base64,${font(600)}); }
@font-face { font-family: Plex; font-weight: 500; src: url(data:font/woff2;base64,${font(500)}); }
* { box-sizing: border-box; } body { margin: 0; }
.frame { width: 1280px; height: 800px; display: grid; grid-template-columns: 600px 1fr; align-items: center; padding: 0 90px 0 96px;
  background: radial-gradient(circle at 78% 50%, #2c2922 0%, #1b1a17 55%, #121110 100%); color: #f3f1ea; font-family: Plex; position: relative; overflow: hidden; }
.brand { position: absolute; top: 56px; left: 96px; display: flex; align-items: center; gap: 14px; font: 600 22px Plex; color: #e5b53e; letter-spacing: .02em; }
.brand img { width: 40px; }
h1 { font: 600 52px/1.15 Plex; margin: 0 0 22px; letter-spacing: -.01em; }
p { font: 500 24px/1.5 Plex; color: #b9b2a2; margin: 0; max-width: 500px; }
.shot { justify-self: center; border-radius: 16px; overflow: hidden; box-shadow: 0 30px 80px rgba(0,0,0,.55), 0 0 0 1px rgba(229,181,62,.25); }
.shot img { display: block; height: 640px; }
.ghost { position: absolute; right: -120px; bottom: -160px; width: 620px; opacity: .05; }`;
const scenes = [
  ['activity', 'Your NORTH,<br>in your browser', 'Balance and activity at a glance. Your keys never leave your device.'],
  ['send', 'Check, then sign', 'Choose a fee, see the total, and only then sign the payment.'],
  ['receive', 'Receive with<br>a QR code', 'A fresh P2QRH address for every payment.'],
  ['approve', 'Pay with NORTH<br>on websites', 'A shop asks; you decide, in the wallet’s own window. Websites never see your balance.'],
  ['welcome', 'Ready in<br>a minute', 'Create a wallet with 12 recovery words, restore one, or import a TrueNorth Core wallet.'],
];
for (const [i, [id, title, text]] of scenes.entries()) {
  await pg.setContent(`<style>${css}</style><div class="frame"><img class="ghost" src="data:image/webp;base64,${leaf}">
    <div class="brand"><img src="data:image/webp;base64,${leaf}">TrueNorth Wallet</div>
    <div><h1>${title}</h1><p>${text}</p></div>
    <div class="shot"><img src="data:image/png;base64,${b64(shots[id])}"></div></div>`);
  await pg.waitForTimeout(150);
  writeFileSync(`store/screenshot-${i + 1}-${id}.png`, await pg.screenshot());
}
await pg.setViewportSize({ width: 440, height: 280 });
await pg.setContent(`<style>${css} .tile { width: 440px; height: 280px; display: grid; grid-template-columns: 150px 1fr; align-items: center; gap: 18px; padding: 0 30px;
  background: radial-gradient(circle at 30% 50%, #2c2922 0%, #1b1a17 60%, #121110 100%); font-family: Plex; color: #f3f1ea; }
  .tile img { width: 150px; } .tile b { display: block; font: 600 30px/1.15 Plex; } .tile span { display: block; margin-top: 12px; font: 600 15px Plex; color: #e5b53e; }</style>
  <div class="tile"><img src="data:image/webp;base64,${leaf}"><div><b>TrueNorth<br>Wallet</b><span>Your NORTH. Your keys.</span></div></div>`);
await pg.waitForTimeout(150);
writeFileSync('store/promo-small.png', await pg.screenshot());
// marquee (1400x560): the brand on the left, the wallet on the right, little text
await pg.setViewportSize({ width: 1400, height: 560 });
await pg.setContent(`<style>${css} .mq { width: 1400px; height: 560px; display: grid; grid-template-columns: 220px 560px 1fr; align-items: center; gap: 36px; padding: 0 70px;
  background: radial-gradient(circle at 75% 50%, #2c2922 0%, #1b1a17 55%, #121110 100%); font-family: Plex; color: #f3f1ea; overflow: hidden; }
  .mq > img { width: 220px; } .mq b { display: block; font: 600 60px/1.1 Plex; } .mq span { display: block; margin-top: 18px; font: 600 26px Plex; color: #e5b53e; }
  .mq .shot { justify-self: end; border-radius: 14px; overflow: hidden; box-shadow: 0 24px 70px rgba(0,0,0,.55), 0 0 0 1px rgba(229,181,62,.25); }
  .mq .shot img { display: block; height: 480px; }</style>
  <div class="mq"><img src="data:image/webp;base64,${leaf}"><div><b>TrueNorth<br>Wallet</b><span>Your NORTH. Your keys.</span></div>
  <div class="shot"><img src="data:image/png;base64,${b64(shots.activity)}"></div></div>`);
await pg.waitForTimeout(150);
writeFileSync('store/marquee.png', await pg.screenshot());
await b.close();
console.log('wrote store/screenshot-1..5-*.png, store/promo-small.png and store/marquee.png');
