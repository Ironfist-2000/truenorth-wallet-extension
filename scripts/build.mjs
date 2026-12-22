// Builds the extension into dist/ (load it from chrome://extensions with "Load unpacked").
//   node scripts/build.mjs             mainnet, explorer https://tnexplore.com
//   node scripts/build.mjs --regtest   regtest, explorer http://127.0.0.1:3399 (for test/e2e.mjs)
//   node scripts/build.mjs --demo=URL  mainnet against a demo explorer at URL, into dist-demo/ (store/make-images.mjs)
// Everything is bundled: an extension may not load code from anywhere else.
import { build } from 'esbuild';
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs';

const regtest = process.argv.includes('--regtest');
const demo = process.argv.find((a) => a.startsWith('--demo='))?.slice(7);
const explorer = regtest ? 'http://127.0.0.1:3399' : demo || 'https://tnexplore.com';
const out = regtest ? 'dist-regtest' : demo ? 'dist-demo' : 'dist';

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
await build({
  entryPoints: { popup: 'src/popup/popup.js', background: 'src/background.js' },
  bundle: true,
  format: 'esm',
  target: 'chrome116',
  outdir: out,
  minify: false,          // readable for store review
  legalComments: 'inline',
  define: { __REGTEST__: String(regtest), __EXPLORER__: JSON.stringify(explorer) },
  logLevel: 'warning',
});
// the approval window is a module page like the popup; content scripts must be classic scripts
await build({
  entryPoints: { approve: 'src/approve/approve.js' },
  bundle: true, format: 'esm', target: 'chrome116', outdir: out, minify: false, legalComments: 'inline',
  define: { __REGTEST__: String(regtest), __EXPLORER__: JSON.stringify(explorer) }, logLevel: 'warning',
});
await build({
  entryPoints: { provider: 'src/provider.js', bridge: 'src/bridge.js' },
  bundle: true, format: 'iife', target: 'chrome116', outdir: out, minify: false, logLevel: 'warning',
});
const manifest = readFileSync('src/manifest.json', 'utf8').replaceAll('__EXPLORER__', explorer);
writeFileSync(`${out}/manifest.json`, regtest
  // regtest: downloads granted up front (the tests can't click Chrome's prompt for the optional permission)
  ? manifest.replace('"TrueNorth Wallet"', '"TrueNorth Wallet (regtest)"').replace('"permissions": ["storage"', '"permissions": ["downloads", "storage"').replace(`"${explorer}/*"]`, `"${explorer}/*", "http://localhost/*", "https://*/*", "http://127.0.0.1/*"]`)
  : demo ? manifest.replace(`"${explorer}/*"]`, `"${explorer}/*", "https://*/*", "http://localhost/*", "http://127.0.0.1/*"]`)   // demo: website access pre-granted, no prompt
  : manifest);
cpSync('src/popup/popup.html', `${out}/popup.html`);
cpSync('src/approve/approve.html', `${out}/approve.html`);
cpSync('src/popup/popup.css', `${out}/popup.css`);
cpSync('src/icons', `${out}/icons`, { recursive: true });
cpSync('src/fonts', `${out}/fonts`, { recursive: true });
console.log(`built ${out}/ (${regtest ? 'regtest' : 'mainnet'}, ${explorer})`);
