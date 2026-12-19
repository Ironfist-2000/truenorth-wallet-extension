// relay.js against the real relay server (truenorth-escrow-relay's relay.py, started here on a free port):
// sealing and opening, tampering and wrong recipients, and send / inbox / ack with signatures the server checks.
//   node test/relay-test.mjs <path to relay.py>
import { spawn } from 'child_process';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import * as R from '../src/lib/relay.js';

const RELAY_PY = process.argv[2];
if (!RELAY_PY) { console.error('usage: node test/relay-test.mjs <relay.py>'); process.exit(2); }
let failures = 0;
const ok = (name, cond, extra = '') => { console.log(`${cond ? 'ok  ' : 'FAIL'} ${name}${extra ? ' -- ' + extra : ''}`); if (!cond) failures++; };
const person = () => { const privateKey = secp256k1.utils.randomSecretKey(); return { privateKey, publicKey: secp256k1.getPublicKey(privateKey, true) }; };
const hex = (k) => Buffer.from(k.publicKey).toString('hex');

const dir = mkdtempSync(path.join(tmpdir(), 'relay-test-'));
const PORT = 18994;
const server = spawn('python3', [RELAY_PY], { env: { ...process.env, RELAY_PORT: String(PORT), RELAY_DB: path.join(dir, 'r.db') }, stdio: 'ignore' });
const base = `http://127.0.0.1:${PORT}`;
for (let i = 0; ; i++) { try { await fetch(`${base}/health`); break; } catch { if (i > 50) throw new Error('relay did not start'); await new Promise((r) => setTimeout(r, 100)); } }

try {
  const a = person(), b = person(), c = person();
  const box = await R.seal(a, hex(b), 'request', { request: 'truenorth-escrow-request:abc', n: 1 });
  const got = await R.open(b, box);
  ok('B opens what A sealed to B', got && got.type === 'request' && got.from === hex(a) && got.body.request === 'truenorth-escrow-request:abc');
  ok('C can\'t open it', (await R.open(c, box)) === null);
  const raw = Buffer.from(box, 'base64url'); raw[60] ^= 1;
  ok('a changed box doesn\'t open', (await R.open(b, raw.toString('base64url'))) === null);
  ok('two seals of the same message differ (fresh key and nonce)', (await R.seal(a, hex(b), 'x', 1)) !== (await R.seal(a, hex(b), 'x', 1)));

  // through the server
  await R.send(base, hex(b), box);
  await R.send(base, hex(b), await R.seal(c, hex(b), 'join', { invite: 'i1' }));
  await R.send(base, hex(c), await R.seal(a, hex(c), 'escrow', {}));
  const inb = await R.inbox(base, b);
  ok('B\'s inbox has B\'s two messages', inb.length === 2);
  const opened = await Promise.all(inb.map((m) => R.open(b, m.box)));
  ok('both open, from A and from C', opened.map((m) => m?.from).sort().join() === [hex(a), hex(c)].sort().join());
  let refused = false;
  try { await R.inbox(base, { privateKey: a.privateKey, publicKey: b.publicKey }); } catch (e) { refused = /signature/.test(e.message); }
  ok('A can\'t read B\'s inbox', refused);
  await R.ack(base, b, [inb[0].id]);
  ok('ack deletes', (await R.inbox(base, b)).length === 1);
  ok('C\'s message is still there', (await R.inbox(base, c)).length === 1);
} catch (e) { ok('exception', false, String(e.stack || e)); }
finally {
  server.kill(); rmSync(dir, { recursive: true, force: true });
  console.log(failures ? `${failures} FAILED` : 'ALL PASSED'); process.exit(failures ? 1 : 0);
}
