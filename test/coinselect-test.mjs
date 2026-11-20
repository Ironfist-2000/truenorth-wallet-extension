// buildPayment: largest coins first; with wholeAddresses, a whole address at a time (P2QRH: the first spend
// reveals the address's key).
import { buildPayment } from '../src/lib/northtx.js';

let failed = 0;
const ok = (name, cond) => { console.log(`${cond ? 'ok' : 'FAIL'} ${name}`); if (!cond) failed++; };
const A = new Uint8Array(34).fill(1), B = new Uint8Array(34).fill(2), TO = new Uint8Array(34).fill(9), CH = new Uint8Array(34).fill(3);
const coin = (script, amount, n) => ({ txid: String(n).padStart(64, '0'), vout: 0, amount, script, key: null });
const N = 100_000_000n;
const utxos = [coin(A, 6n * N, 1), coin(B, 4n * N, 2), coin(A, 1n * N, 3)];
const pay = (amount, wholeAddresses = true) => buildPayment({ utxos, toScript: TO, amount, changeScript: CH, feeRate: 2n, wholeAddresses });
const at = (p, s) => p.prevouts.filter((x) => x.script === s).length;

let p = pay(5n * N);
ok('5 NORTH: both coins at A spent, none of B', p.tx.inputs.length === 2 && at(p, A) === 2 && at(p, B) === 0);
p = pay(8n * N);
ok('8 NORTH: all of A, then all of B', p.tx.inputs.length === 3);
p = pay(1n * N);
ok('1 NORTH: still the whole of A (the richest address), not one coin of it', at(p, A) === 2 && at(p, B) === 0);
ok('change goes to the change address', p.tx.outputs[1].script === CH);
p = pay(1n * N, false);
ok('off (the default): only the 6 NORTH coin, the 1 NORTH coin stays on A', p.tx.inputs.length === 1 && p.prevouts[0].amount === 6n * N);
p = pay(5n * N, false);
ok('off: 5 NORTH also takes just one coin', p.tx.inputs.length === 1);

console.log(failed ? `${failed} FAILED` : 'ALL PASSED');
process.exit(failed ? 1 : 0);
