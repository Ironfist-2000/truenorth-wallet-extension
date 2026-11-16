// Importing a TrueNorth Core wallet. Core's descriptor wallets hold one master private key and use
// it for every address type; the default type, P2QRH (north1z...), is derived exactly like a
// recovery-words wallet: qrh(<master xprv>/88h/<coin>h/0h/0/*) receives, .../1/* is change. So the
// extension takes the master key from Core's `listdescriptors true` output and derives the same keys.
//
// Accepts the whole JSON that listdescriptors prints, or just the qrh descriptor line(s).
import { HDKey } from '@scure/bip32';
import { descriptorChecksum } from './northkeys.js';

const QRH = /qrh\((?<key>[^/)]+)\/88h\/(?<coin>\d+)h\/0h\/(?<branch>[01])\/\*\)(?:#(?<sum>[a-z0-9]{8}))?/g;

/**
 * Returns the master extended private key (a string) from Core's descriptor output, or throws an
 * Error whose message can be shown as is.
 */
export function masterKeyFromCore(text, net) {
  const found = [...String(text).matchAll(QRH)];
  if (found.length === 0 && /qrh\(\[[^\]]*\][a-z]pub/.test(text)) {
    throw new Error('This is the public (watch-only) version, which can\'t spend. Run listdescriptors with true at the end to include the private key.');
  }
  if (found.length === 0) {
    if (/\b(tr|wpkh|pkh|sh)\(/.test(text)) {
      throw new Error('No north1z… (qrh) descriptor found. This wallet only has older address types; in TrueNorth Core, send its coins to a north1z… address first.');
    }
    throw new Error('Paste the output of the listdescriptors true command (see the steps above).');
  }
  const keys = new Set();
  for (const m of found) {
    const { key, coin, sum } = m.groups;
    if (sum && descriptorChecksum(m[0].replace(/#.*$/, '')) !== sum) {
      throw new Error('A descriptor\'s checksum doesn\'t match: part of it was changed or cut off. Copy it again.');
    }
    if (Number(coin) !== net.coin) throw new Error('These descriptors are for a different network.');
    keys.add(key);
  }
  if (keys.size > 1) throw new Error('These descriptors use more than one key. Paste the output of one wallet only.');
  const [key] = keys;
  if (/^[a-z]pub/.test(key)) {
    throw new Error('This is the public (watch-only) version, which can\'t spend. Run listdescriptors with true at the end to include the private key.');
  }
  let master;
  try {
    master = HDKey.fromExtendedKey(key, { private: net.xprv, public: 0x0488b21e });
  } catch {
    throw new Error('The key in these descriptors isn\'t a valid private key for this network.');
  }
  if (!master.privateKey) throw new Error('This is the public (watch-only) version, which can\'t spend. Run listdescriptors with true at the end.');
  if (master.depth !== 0) throw new Error('This descriptor uses a sub-key, not the wallet\'s master key. Paste the output of listdescriptors true unchanged.');
  return key;
}

export function masterFromKey(xprv, net) {
  return HDKey.fromExtendedKey(xprv, { private: net.xprv, public: 0x0488b21e });
}
