# TrueNorth Wallet (Chrome extension)

A NORTH wallet in the browser toolbar. Your wallet is 12 recovery words, encrypted with your password and kept in
this browser; payments are built and signed inside the extension. Balances and broadcasting go through the
community explorer's light-wallet API at [tnexplore.com](https://tnexplore.com): only public addresses and signed
transactions ever leave the extension.

The same 12 words open the same wallet in the [tncoin.xyz web wallet](https://www.tncoin.xyz/wallet/) and in
Northbound, and can be moved into TrueNorth Core.

It can also **import a TrueNorth Core wallet**: paste the output of `listdescriptors true` and the extension takes
the wallet's master key from its `qrh(...)` descriptors, so it sees and spends the same `north1z…` coins as Core
(Core's default address type; older types stay in Core). Such a wallet has no recovery words: its backup is the
private key, which Settings shows as the two descriptors.

Status: in development, not yet published.

## Build

    npm install
    npm run build            # dist/ -- load it from chrome://extensions with "Load unpacked"
    npm run build:regtest    # dist-regtest/, for the end-to-end test

## Tests

    npm run build:regtest && node test/e2e.mjs <truenorth-cli> <regtest datadir>
    node test/core-import-e2e.mjs <truenorth-cli> <regtest datadir>
    node test/keys-test.mjs

Drives the real extension in Chromium against a regtest node (wallet `core`) and an explorer on 127.0.0.1:3399:
create, check words, password, receive, send, Max, transactions, lock/unlock, auto-lock, show words, remove and
restore. `core-import-e2e.mjs` makes a fresh Core wallet with coins 35 addresses in (past a words wallet's
20-address look-ahead; Core wallets get 100) and on a Taproot address, imports it, spends from the extension and
checks Core sees the spend.

## Security notes

- The words are stored only encrypted (PBKDF2-SHA-256 600,000 rounds, AES-GCM) in `chrome.storage.local`.
- While unlocked, the words are held in `chrome.storage.session` (memory only, cleared when the browser closes,
  readable only by the extension's own pages) until the auto-lock alarm (15 minutes without use).
- Everything is bundled; the extension loads no remote code. Permissions: `storage`, `alarms`, and the explorer's
  host.

## Credits

`src/lib/northkeys.js`, `northtx.js` and `payuri.js` come from the tncoin.xyz site (`src/lib/`); `wallet.js` is
adapted from its `webwallet.js`. The maple leaf artwork and the visual design are tncoin.xyz's. Fonts: Sora and
IBM Plex, under the SIL Open Font License (see `src/fonts/`).
