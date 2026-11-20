// Packs dist/ into the zip uploaded to the Chrome Web Store: truenorth-wallet-<version>.zip.
// Run on a clean checkout of a tag (npm ci && npm run build && npm run package), so the store copy can be
// checked against that tag with scripts/verify-store.mjs.
import { execFileSync } from 'child_process';
import { readFileSync, rmSync } from 'fs';

const { version } = JSON.parse(readFileSync('dist/manifest.json', 'utf8'));
if (/regtest/i.test(readFileSync('dist/manifest.json', 'utf8'))) throw new Error('dist/ is a regtest build');
const out = `truenorth-wallet-${version}.zip`;
rmSync(out, { force: true });
execFileSync('zip', ['-q', '-X', '-r', `../${out}`, '.'], { cwd: 'dist' });
console.log(`packed ${out}`);
