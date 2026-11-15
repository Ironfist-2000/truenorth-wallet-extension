// Build-time settings (scripts/build.mjs fills __REGTEST__ and __EXPLORER__). The extension's
// name lives in manifest.json and NAME below; change both together.
import { NETWORKS } from './lib/northkeys.js';

export const NAME = 'TrueNorth Wallet';
export const REGTEST = __REGTEST__;
export const NET = REGTEST ? NETWORKS.regtest : NETWORKS.main;
// tnexplore.com: the community explorer's light-wallet API (the same one the tncoin.xyz web wallet uses).
export const EXPLORER = __EXPLORER__;
export const AUTO_LOCK_MINUTES = 15;
