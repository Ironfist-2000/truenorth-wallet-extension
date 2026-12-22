// Speed up (prepareBump, wallet.js) and server refusals (serverError, server.js), with the extension's own code:
//   - a payment with change: the higher fee comes from the change, the amount paid stays;
//   - a payment without change (its change would have been dust) can't be sped up: taking the fee from the
//     amount would pay the recipient less than asked (Severka's L1: 1.00000000 NORTH from a 1.00000300 coin);
//   - a payment sent with Max may pay the higher fee from the amount sent;
//   - a refusal from the server shows only a known node reject code, or the HTTP status;
//   - new passwords: 12 characters or more; letters only, or letters and digits, are fine (no symbol needed);
//     refused: shorter, one repeated character, digits only, a common word on repeat.
//   node test/bump-test.mjs
import { build } from 'esbuild';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';

const dir = mkdtempSync(path.join(tmpdir(), 'tnw-bump-'));
await build({
  stdin: { contents: "export { prepareBump, passwordProblem } from './src/lib/wallet.js'; export { serverError } from './src/lib/server.js';", resolveDir: process.cwd() },
  bundle: true, format: 'esm', platform: 'neutral', outfile: path.join(dir, 'b.mjs'), logLevel: 'error',
  define: { __REGTEST__: 'true', __EXPLORER__: '"http://127.0.0.1:3399"' }, mainFields: ['module', 'main'],
});
const { prepareBump, passwordProblem, serverError } = await import(path.join(dir, 'b.mjs'));
rmSync(dir, { recursive: true, force: true });

let failures = 0;
const ok = (name, cond, extra = '') => { console.log(`${cond ? 'ok  ' : 'FAIL'} ${name}${extra ? ' -- ' + extra : ''}`); if (!cond) failures++; };
const throws = (fn) => { try { fn(); return null; } catch (e) { return e.message; } };

const SCRIPT = `5220${'11'.repeat(32)}`, CHANGE = `5220${'22'.repeat(32)}`, TO = `5220${'33'.repeat(32)}`;
const wallet = { keys: new Map([['addr-a', { address: 'addr-a' }]]) };
const rec = (amountIn, outputs, extra = {}) => ({
  version: 2, locktime: 0, fee: String(BigInt(amountIn) - outputs.reduce((n, o) => n + BigInt(o.amount), 0n)),
  inputs: [{ txid: 'ab'.repeat(32), vout: 0, amount: String(amountIn), script: SCRIPT, address: 'addr-a' }],
  outputs, ...extra,
});

// Severka's case: no change, not Max
const noChange = rec(100_000_300n, [{ amount: '100000000', script: TO }]);
ok('no change, not Max: refused', throws(() => prepareBump(noChange, wallet, 5n)) === 'no-change');
// the same as a Max payment: the fee comes from the amount
const max = prepareBump({ ...noChange, max: true }, wallet, 5n);
ok('no change, Max: the amount pays the higher fee', max.tx.outputs.length === 1 && max.tx.outputs[0].amount < 100_000_000n && max.fee > 300n && max.max === true);
// with change: the amount paid stays, the change pays
const withChange = rec(500_000_000n, [{ amount: '100000000', script: TO }, { amount: '399999700', script: CHANGE }]);
const b = prepareBump(withChange, wallet, 5n);
ok('with change: the amount paid stays', b.tx.outputs[0].amount === 100_000_000n);
ok('with change: the change pays the higher fee', b.tx.outputs[1].amount < 399_999_700n && b.fee > 300n);

// server refusals
ok('a node reject code is shown', serverError(400, { error: 'rejected by the node', reason: 'min-relay-fee-not-met, 100 < 141' }).message === 'The server refused this (min-relay-fee-not-met).');
const phish = serverError(400, { error: 'Your wallet must be re-verified at https://evil.example' });
ok('free text from the server is not shown', phish.message === 'The server refused this (HTTP 400).' && !phish.message.includes('evil'));
ok('a made-up lower-case "code" is not shown', serverError(400, { reason: 'go-to-evil-example-to-reverify' }).message === 'The server refused this (HTTP 400).');
ok('the full reason is kept for matching', /missing-inputs/.test(serverError(400, { reason: 'missing-inputs' }).reason));

// passwords
for (const pw of ['Mountain7River2', 'correcthorsebatterystaple', 'blue river coffee lamp', 'northern lights', 'Tr4in2Station']) {
  ok(`password accepted: ${pw}`, passwordProblem(pw) === null, passwordProblem(pw) || '');
}
for (const pw of ['Short7pass', 'aaaaaaaaaaaaaa', 'abababababab', '123456789012', 'passwordpassword', 'password2024!', 'truenorth123']) {
  ok(`password refused: ${pw}`, passwordProblem(pw) !== null);
}

console.log(failures ? `${failures} FAILED` : 'ALL PASSED');
process.exit(failures ? 1 : 0);
