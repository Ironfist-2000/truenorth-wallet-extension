// The wallet's fast key derivation (from the branch key) must match northkeys.js keyAt (from the
// master) exactly, for both branches.   node test/keys-test.mjs
import { HDKey } from '@scure/bip32';
import { keyAt, NETWORKS } from '../src/lib/northkeys.js';
import { schnorr } from '@noble/curves/secp256k1.js';
import { addressFromXonly } from '../src/lib/northkeys.js';
let failures = 0;
for (const net of [NETWORKS.main, NETWORKS.regtest]) {
  const master = HDKey.fromMasterSeed(crypto.getRandomValues(new Uint8Array(32)), { private: net.xprv, public: 0x0488b21e });
  const branches = [0, 1].map((b) => master.derive(`m/88'/${net.coin}'/0'/${b}`));
  for (const b of [0, 1]) for (const i of [0, 1, 19, 20, 99, 150]) {
    const slow = keyAt(master, b, i, net);
    const node = branches[b].deriveChild(i);
    const fast = addressFromXonly(schnorr.getPublicKey(node.privateKey), net);
    if (fast !== slow.address) { failures++; console.log('FAIL', net.hrp, b, i); }
  }
}
console.log(failures ? `${failures} FAILED` : 'ALL PASSED (24 keys)');
process.exit(failures ? 1 : 0);
