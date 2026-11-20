// Checks that the extension Chrome installs from the Web Store is exactly this source's build.
//   git checkout v<version> && npm ci && npm run build
//   node scripts/verify-store.mjs <downloaded .crx, or a folder it was unpacked to>
// Every file must match dist/ byte for byte, except what the store adds: the _metadata/ folder (its
// signatures) and "update_url" (and "key") in manifest.json. Needs the `unzip` command for a .crx.
import { createHash } from 'crypto';
import { execFileSync } from 'child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join, relative } from 'path';

const arg = process.argv[2];
if (!arg || !existsSync(arg)) { console.error('usage: node scripts/verify-store.mjs <file.crx | unpacked folder>'); process.exit(2); }
if (!existsSync('dist/manifest.json')) { console.error('build first: npm ci && npm run build'); process.exit(2); }

let store = arg, tmp = null;
if (statSync(arg).isFile()) {
  const crx = readFileSync(arg);
  if (crx.toString('latin1', 0, 4) !== 'Cr24' || crx.readUInt32LE(4) !== 3) { console.error('not a CRX3 file'); process.exit(2); }
  tmp = mkdtempSync(join(tmpdir(), 'tn-verify-'));
  writeFileSync(join(tmp, 'ext.zip'), crx.subarray(12 + crx.readUInt32LE(8)));   // the zip follows the CRX3 header
  execFileSync('unzip', ['-q', join(tmp, 'ext.zip'), '-d', join(tmp, 'ext')]);
  store = join(tmp, 'ext');
}

const files = (dir) => readdirSync(dir, { recursive: true })
  .map((f) => String(f).replaceAll('\\', '/'))
  .filter((f) => statSync(join(dir, f)).isFile() && !f.startsWith('_metadata/') && f !== 'ext.zip');
const sha = (p) => createHash('sha256').update(readFileSync(p)).digest('hex');
const manifest = (dir) => { const m = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')); delete m.update_url; delete m.key; return JSON.stringify(m); };

const ours = new Set(files('dist')), theirs = new Set(files(store));
const problems = [];
for (const f of ours) if (!theirs.has(f)) problems.push(`missing from the store package: ${f}`);
for (const f of theirs) if (!ours.has(f)) problems.push(`only in the store package: ${f}`);
for (const f of ours) {
  if (!theirs.has(f)) continue;
  const same = f === 'manifest.json' ? manifest('dist') === manifest(store) : sha(join('dist', f)) === sha(join(store, f));
  if (!same) problems.push(`differs: ${f}`);
}
if (tmp) rmSync(tmp, { recursive: true, force: true });

const version = JSON.parse(readFileSync('dist/manifest.json', 'utf8')).version;
if (problems.length) { console.log(problems.join('\n')); console.log(`\nNOT a match for this build (${version}).`); process.exit(1); }
console.log(`Match: all ${ours.size} files are identical to this build (version ${version}), apart from the store's own signatures.`);
