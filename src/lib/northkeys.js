// TrueNorth (NORTH) keys from 12 recovery words, matching TrueNorth Core's own wallet:
//
//   words --BIP39--> seed --BIP32--> m/88'/<coin>'/0'/0/i --P2QRH--> north1z...
//
// Purpose 88' and coin type 1867' (1' on test networks) are Core's derivation for P2QRH
// (doc/p2qrh.md, src/wallet/walletutil.cpp). The address commits to the x-only public key:
//   SHA256("TrueNorth/QRH/v1" || 0x01 || xonly_pubkey || 32 zero bytes), bech32m witness v2.
// Everything runs in the browser; nothing here sends anything anywhere.
import { generateMnemonic, mnemonicToSeed, validateMnemonic } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english.js';
import { HDKey } from '@scure/bip32';
import { schnorr } from '@noble/curves/secp256k1.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bech32m } from '@scure/base';

export const NETWORKS = {
  main: { hrp: 'north', coin: 1867, xprv: 0x7e5c6544 },
  regtest: { hrp: 'bcrt', coin: 1, xprv: 0x04358394 },
};

const TAG = new TextEncoder().encode('TrueNorth/QRH/v1');

export function newWords() {
  return generateMnemonic(wordlist, 128); // 12 words from crypto.getRandomValues
}

export function wordsAreValid(words) {
  return validateMnemonic(normalizeWords(words), wordlist);
}

// Lowercase, single spaces; a word may be given by its first four letters.
export function normalizeWords(words) {
  return words.trim().toLowerCase().split(/\s+/).map((w) => {
    if (wordlist.includes(w) || w.length < 4) return w;
    const hit = wordlist.filter((x) => x.startsWith(w.slice(0, 4)));
    return hit.length === 1 ? hit[0] : w;
  }).join(' ');
}

export function addressFromXonly(xonly, net = NETWORKS.main) {
  const msg = new Uint8Array(TAG.length + 1 + 32 + 32);
  msg.set(TAG, 0);
  msg[TAG.length] = 0x01;
  msg.set(xonly, TAG.length + 1); // the last 32 bytes stay zero: no script tree
  const commitment = sha256(msg);
  return bech32m.encode(net.hrp, [2, ...bech32m.toWords(commitment)]);
}

// Derives the receiving (branch 0) or change (branch 1) key at `index`.
export async function deriveFromWords(words, { index = 0, branch = 0, net = NETWORKS.main } = {}) {
  const seed = await mnemonicToSeed(normalizeWords(words), '');
  const master = HDKey.fromMasterSeed(seed, { private: net.xprv, public: 0x0488b21e });
  const key = master.derive(`m/88'/${net.coin}'/0'/${branch}/${index}`);
  const xonly = schnorr.getPublicKey(key.privateKey);
  const out = { address: addressFromXonly(xonly, net), xonly, master };
  seed.fill(0);
  return out;
}

// Key and address at m/88'/<coin>'/0'/<branch>/<index> of a master key from
// deriveFromWords: branch 0 receives, branch 1 is change.
export function keyAt(master, branch, index, net = NETWORKS.main) {
  const key = master.derive(`m/88'/${net.coin}'/0'/${branch}/${index}`);
  const xonly = schnorr.getPublicKey(key.privateKey);
  return { privateKey: key.privateKey, xonly, address: addressFromXonly(xonly, net), branch, index };
}

// The two descriptors TrueNorth Core imports to hold this wallet (without checksums; Core's
// getdescriptorinfo adds them). Shown only on request: they contain the private key.
export function coreDescriptors(master, net = NETWORKS.main) {
  const xprv = master.privateExtendedKey;
  return {
    receive: `qrh(${xprv}/88h/${net.coin}h/0h/0/*)`,
    change: `qrh(${xprv}/88h/${net.coin}h/0h/1/*)`,
  };
}

// Bitcoin Core's descriptor checksum (src/script/descriptor.cpp), which TrueNorth Core requires
// on importdescriptors. 40-bit BCH code over the descriptor's characters.
const INPUT_CHARSET = "0123456789()[],'/*abcdefgh@:$%{}IJKLMNOPQRSTUVWXYZ&+-.;<=>?!^_|~ijklmnopqrstuvwxyzABCDEFGH`#\"\\ ";
const CHECKSUM_CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
const GEN = [0xf5dee51989n, 0xa9fdca3312n, 0x1bab10e32dn, 0x3706b1677an, 0x644d626ffdn];

function polymod(c, val) {
  const c0 = c >> 35n;
  c = ((c & 0x7ffffffffn) << 5n) ^ BigInt(val);
  for (let i = 0; i < 5; i++) if ((c0 >> BigInt(i)) & 1n) c ^= GEN[i];
  return c;
}

export function descriptorChecksum(desc) {
  let c = 1n, cls = 0, clscount = 0;
  for (const ch of desc) {
    const pos = INPUT_CHARSET.indexOf(ch);
    if (pos < 0) throw new Error('character not allowed in a descriptor: ' + ch);
    c = polymod(c, pos & 31);
    cls = cls * 3 + (pos >> 5);
    if (++clscount === 3) { c = polymod(c, cls); cls = 0; clscount = 0; }
  }
  if (clscount > 0) c = polymod(c, cls);
  for (let j = 0; j < 8; j++) c = polymod(c, 0);
  c ^= 1n;
  let out = '';
  for (let j = 0; j < 8; j++) out += CHECKSUM_CHARSET[Number((c >> BigInt(5 * (7 - j))) & 31n)];
  return out;
}

// TrueNorth mainnet launch: importing with this timestamp scans the whole chain.
export const MAINNET_LAUNCH = 1791763200;

// The commands that load these words into TrueNorth Core, as IronMiner's --restore prints them.
export function coreRestoreCommands(master, walletName = 'north', net = NETWORKS.main) {
  const d = coreDescriptors(master, net);
  const r = `${d.receive}#${descriptorChecksum(d.receive)}`;
  const c = `${d.change}#${descriptorChecksum(d.change)}`;
  return [
    `./truenorth-cli -named createwallet wallet_name=${walletName} blank=true passphrase="your passphrase"`,
    `./truenorth-cli -rpcwallet=${walletName} walletpassphrase "your passphrase" 60`,
    `./truenorth-cli -rpcwallet=${walletName} importdescriptors '[{"desc":"${r}","timestamp":${MAINNET_LAUNCH},"active":true,"internal":false},{"desc":"${c}","timestamp":${MAINNET_LAUNCH},"active":true,"internal":true}]'`,
    `./truenorth-cli -rpcwallet=${walletName} getbalance`,
  ];
}
