// parseTx (northtx.js): a raw transaction's id and outputs from its bytes, used to check escrow coin amounts.
// Against the node-mined spend in the vectors (witness), the same without witnesses, and malformed input.
//   node test/parsetx-test.mjs
import { readFileSync } from 'fs';
import { parseTx, hexToBytes, bytesToHex } from '../src/lib/northtx.js';

let failures = 0;
const ok = (name, cond, extra = '') => { console.log(`${cond ? 'ok  ' : 'FAIL'} ${name}${extra ? ' -- ' + extra : ''}`); if (!cond) failures++; };
const throws = (fn) => { try { fn(); return false; } catch { return true; } };

const s = JSON.parse(readFileSync(new URL('./vectors/p2qrh-test-vectors.json', import.meta.url))).spend;
const t = parseTx(hexToBytes(s.signed_tx));
ok('the vector spend: its id, computed from the bytes', t.txid === s.txid, t.txid);
ok('its outputs: amounts and scripts', t.outputs.length === s.outputs.length
  && t.outputs.every((o, k) => o.amount === BigInt(s.outputs[k].amount_sat) && bytesToHex(o.script) === s.outputs[k].scriptPubKey));
const u = parseTx(hexToBytes(s.unsigned_tx));
ok('without witnesses: the same id', u.txid === s.txid);
ok('a truncated transaction is refused', throws(() => parseTx(hexToBytes(s.signed_tx.slice(0, -10)))));
ok('trailing bytes are refused', throws(() => parseTx(hexToBytes(s.signed_tx + '00'))));
ok('nothing is refused', throws(() => parseTx(new Uint8Array())));
// a changed output amount changes the id: a server can't pass off other amounts under the same id
const le = (n) => n.toString(16).padStart(16, '0').match(/../g).reverse().join('');   // an amount as in the bytes
const first = BigInt(s.outputs[0].amount_sat);
const forged = parseTx(hexToBytes(s.signed_tx.replace(le(first), le(first + 1n))));
ok('another amount gives another id', forged.txid !== s.txid && forged.outputs[0].amount === first + 1n);

console.log(failures ? `${failures} FAILED` : 'ALL PASSED');
process.exit(failures ? 1 : 0);
