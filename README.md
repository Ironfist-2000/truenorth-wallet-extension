# TrueNorth Wallet (Chrome extension)

A NORTH wallet in the browser toolbar. Your wallet is 12 recovery words, encrypted with your password and kept in
this browser; payments are built and signed inside the extension. Balances and broadcasting go through the
community explorer's light-wallet API at [tnexplore.com](https://tnexplore.com): only public addresses and signed
transactions ever leave the extension.

The same 12 words open the same wallet in the [tncoin.xyz web wallet](https://www.tncoin.xyz/wallet/) and in
Northbound, and can be moved into TrueNorth Core.

It holds **any number of wallets**, each with a name you choose, all unlocked by one password; switch
between them from the header, and pick which one pays in the approval window.

Payments show as **pending** in Activity straight away (tap any row for details), and a pending payment can be
**sped up** (replace-by-fee: the same coins, a higher fee taken from the change). Sending offers **Slow / Normal /
Fast** fees (the explorer's estimates) or a custom rate, an **address book** (with a warning before a first payment
to an address), and Settings has **change password**, the **auto-lock** time, and **notifications**: every 2 minutes
the background checks your wallets' public addresses and shows a notification and a badge when NORTH arrives, even
while locked. The wallet also opens **in a tab**.

It can also **import a TrueNorth Core wallet**: paste the output of `listdescriptors true` and the extension takes
the wallet's master key from its `qrh(...)` descriptors, so it sees and spends the same `north1z…` coins as Core
(Core's default address type; older types stay in Core). Such a wallet has no recovery words: its backup is the
private key, which Settings shows as the two descriptors.

## Paying from websites

Pages can ask the wallet for a payment. The extension opens its own approval window showing the requesting site
(as Chrome reports it), what is asked, the fee and the balance; nothing is sent until the user clicks Pay.

```js
if (window.truenorth?.isTrueNorthWallet) {
  button.onclick = async () => {
    try {
      const { txid } = await window.truenorth.requestPayment('truenorth:north1z…?amount=12.5&label=Shop&message=Order%2042');
      // or requestPayment({ address: 'north1z…', amount: '12.5', label: 'Shop', message: 'Order 42' })
    } catch (e) {
      // e.code: 4001 declined (Reject, or window closed), 4100 another request open in this tab,
      //         -32602 bad request or not called from a click, -32603 wallet error
    }
  };
}
```

- Only calls made while handling a click or key press are accepted, so a page can't open windows on its own.
- Sites learn nothing else: no addresses, no balances. Payment links follow TrueNorth's `doc/payment-uri.md`.
- Existing "Pay with NORTH" links (`truenorth:…`, or the tncoin.xyz web wallet's `/wallet/#truenorth:…`, as made
  on tncoin.xyz/merchants/) open the extension when it's installed and work as plain links when it isn't.
- Permission note: to offer this on any shop, the content scripts run on all https pages (plus http://localhost and
  127.0.0.1 for testing). They only add `window.truenorth` and watch for clicks on payment links.

Status: in development, not yet published.

## Build

    npm install
    npm run build            # dist/ -- load it from chrome://extensions with "Load unpacked"
    npm run build:regtest    # dist-regtest/, for the end-to-end test

## Tests

    npm run build:regtest && node test/e2e.mjs <truenorth-cli> <regtest datadir>
    node test/core-import-e2e.mjs <truenorth-cli> <regtest datadir>
    node test/pay-e2e.mjs <truenorth-cli> <regtest datadir>
    node test/wallets-e2e.mjs <truenorth-cli> <regtest datadir>
    node test/features-e2e.mjs <truenorth-cli> <regtest datadir>
    node test/keys-test.mjs

Drives the real extension in Chromium against a regtest node (wallet `core`) and an explorer on 127.0.0.1:3399:
create, check words, password, receive, send, Max, transactions, lock/unlock, auto-lock, show words, remove and
restore. `core-import-e2e.mjs` makes a fresh Core wallet with coins 35 addresses in (past a words wallet's
20-address look-ahead; Core wallets get 100) and on a Taproot address, imports it, spends from the extension and
checks Core sees the spend. `pay-e2e.mjs` runs a test shop page through window.truenorth and payment links: pay,
reject, close, busy, no amount, a bad request, a locked wallet, and a page trying to call it without a click.

## Security notes

- Each wallet's words or Core key is stored only encrypted (PBKDF2-SHA-256 600,000 rounds, AES-GCM, its own salt),
  all under one password, in `chrome.storage.local`. A single-wallet install from before is migrated as "Wallet 1".
- While unlocked, the words are held in `chrome.storage.session` (memory only, cleared when the browser closes,
  readable only by the extension's own pages) until the auto-lock alarm (15 minutes without use).
- Everything is bundled; the extension loads no remote code. Permissions: `storage`, `alarms`, `notifications`, and the
  explorer's host.

## Test vectors

`test/vectors-test.mjs` checks the key, address and signing code (111 checks, no node needed) against TrueNorth
Core's own P2QRH vectors (`src/test/data/p2qrh_wallet_vectors.json`, commit `db69e4e`) and severka-monitor's
node-checked set (`truenorth-cold-address`, commit `7fc0125`), both pinned by SHA-256 in `test/vectors/`:
derivation on mainnet, testnet4 and regtest, Core import descriptors, commitments, addresses that must be refused,
signature hashes, signatures and a whole transaction Core mined.

## Privacy

See `PRIVACY.md`: what the extension keeps, what it sends (only to tnexplore.com), what websites can see, and
why each permission is needed.

## License

MIT (see `LICENSE`). Bundled: noble/scure libraries (MIT), @paulmillr/qr (MIT or Apache-2.0), IBM Plex Mono (SIL
Open Font License, `src/fonts/`).

## Credits

`src/lib/northkeys.js`, `northtx.js` and `payuri.js` come from the tncoin.xyz site (`src/lib/`); `wallet.js` is
adapted from its `webwallet.js`. The maple leaf artwork and the visual design are tncoin.xyz's. Fonts: Sora and
IBM Plex, under the SIL Open Font License (see `src/fonts/`).
