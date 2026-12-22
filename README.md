# TrueNorth Wallet (Chrome extension)

> **Independent and community-built.** TrueNorth Wallet is not made by the TrueNorth Core developers. It is open
> source (MIT). Its developers have reviewed it for security (see *Security notes*), and Severka (Polarka)
> reviewed 0.2.8 independently in December 2026; the issues found are fixed in 0.2.9. It has not had a paid
> professional audit.

## Is this the real extension?

Fake wallet extensions are a common way to lose coins. The only genuine listing is:

- Chrome Web Store: https://chromewebstore.google.com/detail/truenorth-wallet/bkoohcaiklcmlabjgfjlamcoijjmkigi
- Extension ID: `bkoohcaiklcmlabjgfjlamcoijjmkigi`
- Source code: https://github.com/Ironfist-2000/truenorth-wallet-extension, mirrored at
  https://gitlab.com/ironfist-2000/truenorth-wallet-extension (the same commits and tags)

Check that the listing you install has this ID (it's in the address of the store page, and in
`chrome://extensions` with Developer mode on). Any other "TrueNorth Wallet" is not this one.

Every store version is built from a tagged release here (`v0.1.0`, ...), and you can check that what Chrome
installed is that release byte for byte: see [Check the store copy](#check-the-store-copy).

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

**Send later** schedules a payment for a date or a block: it's signed at once with that lock time (the network
refuses it before then), exactly its amount and fee are set aside (if no coin is that size, a payment to yourself
splits one now; failing that, the smallest coin that covers it is set aside, its change returning when it's sent),
and the background sends it when the time comes, even while the
wallet is locked, as long as the browser is open. Activity lists it at the top, where it can be cancelled or its
signed transaction copied, to be sent from anywhere later (once copied, cancelling
means moving its coins first).

**Locked coins** (Send > Locked coins) puts an amount out of reach, including your own, until a date or block: the
network enforces it. A lock is a P2WSH address (`<key> CHECKSIGVERIFY <lock time> CHECKLOCKTIMEVERIFY`, keys at
`m/88'/coin'/0'/2/i`), because P2QRH addresses can't hold conditions until their v3 upgrade, so it is signed with
ECDSA and has no route to post-quantum signatures; the app says so before you lock. Once open, *Move to my wallet*
brings the coins back. Finding a lock again needs the words and its date (midnight UTC) or block: *Find a lock*. Its
details file gives a TrueNorth Core descriptor, so Core can watch and spend it too.

A **permanent address** (Settings) is one address of the wallet that payments return their change to, so its
balance stays in one place, for example when the address is published. With one set, sending offers "Return the
change to my permanent address", ticked by default (it must be one of the wallet's own addresses).

**Escrow** (Send > Escrow) holds NORTH in a 2-of-3 multisig between three people, for example a buyer, a seller
and a referee: any two of them can pay it out, none can alone. Each wallet has an escrow key
(`m/88'/coin'/0'/4/0`); the escrow is `wsh(sortedmulti(2, the three keys))`, so TrueNorth Core can watch and spend
it too. One person creates it, the others add it, and a payout is prepared by one and checked and signed by
another, who sees exactly what it pays before signing. Like locked coins it is a P2WSH (ECDSA) address, not P2QRH,
and the app says so. Invitations and payout requests can go through the **escrow relay** on the explorer's server
(encrypted to the recipient's escrow key; the relay can't read them), or be copied and pasted by hand. Funded
escrows are listed at the top of Activity for all three people.

It can also **import a TrueNorth Core wallet**: paste the output of `listdescriptors true` and the extension takes
the wallet's master key from its `qrh(...)` descriptors, so it sees and spends the same `north1z…` coins as Core
(Core's default address type; older types stay in Core). Such a wallet has no recovery words: its backup is the
private key, which Settings shows as the two descriptors.

## Paying from websites

Off by default: the user turns it on in Settings → Websites, which asks Chrome for access to websites (an
optional host permission) and only then registers the two page scripts (`chrome.scripting`). Off again, the
scripts are unregistered and the access removed; while it's off no script of the extension runs on any website.

Pages can then ask the wallet for a payment. The extension opens its own approval window showing the requesting
site (as Chrome reports it), what is asked, the fee and the balance; nothing is sent until the user clicks Pay.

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
- Permission note: to offer this on any shop, the scripts run on all https pages (plus http://localhost and
  127.0.0.1 for testing) while the feature is on. They only add `window.truenorth` and watch for clicks on payment
  links. Shops should check for `window.truenorth` before using it, since it's absent while the feature is off.

Status: in development, not yet published.

## Build

    npm ci                   # exact versions from package-lock.json
    npm run build            # dist/ -- load it from chrome://extensions with "Load unpacked"
    npm run build:regtest    # dist-regtest/, for the end-to-end test

## Tests

    npm run build:regtest && node test/e2e.mjs <truenorth-cli> <regtest datadir>
    node test/core-import-e2e.mjs <truenorth-cli> <regtest datadir>
    node test/pay-e2e.mjs <truenorth-cli> <regtest datadir>
    node test/wallets-e2e.mjs <truenorth-cli> <regtest datadir>
    node test/features-e2e.mjs <truenorth-cli> <regtest datadir>
    node test/scheduled-e2e.mjs <truenorthd> <truenorth-cli>
    node test/locks-e2e.mjs <truenorthd> <truenorth-cli>
    node test/permanent-e2e.mjs <truenorthd> <truenorth-cli>
    node test/security-e2e.mjs <truenorthd> <truenorth-cli>   # the fixes from the 0.2.8 review
    node test/keys-test.mjs

Drives the real extension in Chromium against a regtest node (wallet `core`) and an explorer on 127.0.0.1:3399:
create, check words, password, receive, send, Max, transactions, lock/unlock, auto-lock, show words, remove and
restore. `core-import-e2e.mjs` makes a fresh Core wallet with coins 35 addresses in (past a words wallet's
20-address look-ahead; Core wallets get 100) and on a Taproot address, imports it, spends from the extension and
checks Core sees the spend. `pay-e2e.mjs` runs a test shop page through window.truenorth and payment links: pay,
reject, close, busy, no amount, a bad request, a locked wallet, and a page trying to call it without a click.
`scheduled-e2e.mjs` and `locks-e2e.mjs` start their own regtest node and a stand-in explorer (port 3499) that
answers from it, so the node's own rules decide: a scheduled payment refused before its lock time and sent by the
background at it, both ways of cancelling, a lock not movable before its block and moved at it, a date lock, its
Core descriptor, and finding a lock from its date.

## Security notes

- Each wallet's words or Core key is stored only encrypted (scrypt N 2^17, r 8, p 1, then AES-256-GCM with its own IV;
  vaults from before 0.2.9, PBKDF2-SHA-256 600,000 rounds, move to scrypt at the next unlock),
  all under one password (at least 12 characters for a new one; no symbols needed, a few words work well), in
  `chrome.storage.local`, which only the extension's own pages can read (not its content script on websites).
  A single-wallet install from before is migrated as "Wallet 1".
- While unlocked, the words are held in `chrome.storage.session` (memory only, cleared when the browser closes,
  readable only by the extension's own pages) until the auto-lock alarm (15 minutes without use). Locking, or the
  auto-lock, also clears every open page of the extension: the wallet in a tab and any approval window.
- "Save to a file" downloads from a `blob:` link, revoked at once, so the file's contents are not kept in Chrome's
  download history. (Before 0.2.9 it used a `data:` link, which left them there; 0.2.9 shows a notice once, whose
  Clear downloads button removes those entries, asking for the optional `downloads` permission and giving it
  back straight away.)
- Everything is bundled; the extension loads no remote code, and its pages have a strict content security
  policy. Permissions: `storage`, `alarms`, `notifications`, `scripting` (only for website payments), and the
  explorer's host. Optional, asked for only when used: `downloads` (Clear downloads, above), a server chosen in
  Settings, and access to websites
  (`https://*/*`) while website payments are on. With website payments on, a site can tell that the extension is
  installed (it sees `window.truenorth`).
- What the explorer (tnexplore.com, run by this extension's developer, or a server you choose) can and can't do.
  It sees your addresses and your IP address, and can link them; it could show a wrong balance or history, claim a
  payment was sent when it wasn't, or hold one back. It can't take your NORTH or change a payment: the recipient
  and change are decided in the extension, and each signature covers every coin's amount, so a wrong amount from
  the server makes the payment invalid; fee rates are capped; its messages are never shown as the wallet's own
  words. To trust no one else, run the explorer yourself and choose it in Settings -> Server.
- Each receive is to a fresh address, and change goes to a new change address. Optionally (Settings -> "Empty each
  address I spend from"), coins are spent a whole address at a time: the first spend from a P2QRH address reveals
  its public key, so nothing is left behind on it, for a slightly bigger fee.
- Payment requests show the requesting origin as Chrome reports it (`sender.origin`), never anything the page
  supplies, and say so when the request comes from a frame inside another site. Pay works only once the
  approval window has been in front for a second.
- Fee rates from the server are kept within 1-100 miettes per vbyte, and unusually large fees are flagged.
- Core import: `listdescriptors true` prints the master private key; the screen says so, suggests
  `-stdinwalletpassphrase` (so the passphrase stays out of shell history), and clears the pasted text and the
  clipboard once read.
- Builds are reproducible: esbuild (0.28.2) and every library are pinned in `package-lock.json`, and the output
  doesn't depend on the Node version: releases are built with Node 22, and an outside reviewer matched the store
  copy of 0.2.8 byte for byte with Node 25.8.1.
- The developer account that publishes to the Chrome Web Store uses two-factor authentication; Chrome updates
  every user automatically, so that account is the most valuable thing to protect.

## Check a release's signature

Releases from 0.2.9 on are tagged with a signed tag (an SSH signature; earlier tags are unsigned). The key is
in `allowed_signers` in this repository, and is the same one shown as a signing key on the GitHub and GitLab
accounts:

    SHA256:fs9ZVpxCQWytDv92O5G8h6jtVcnsw9fiWG0Vs8JULPE  (ed25519, ironfist_2000@proton.me)

To check a tag without trusting either site, compare the key's fingerprint
(`awk '{print $3, $4}' allowed_signers | ssh-keygen -lf -`) with the one above, then:

    git -c gpg.ssh.allowedSignersFile=allowed_signers tag -v v<version>

It should say `Good "git" signature for ironfist_2000@proton.me`.

## Check the store copy

    git checkout v<version>             # the version shown in chrome://extensions
    npm ci && npm run build
    node scripts/verify-store.mjs <the .crx, or the folder Chrome unpacked it to>

The .crx can be downloaded with
`https://clients2.google.com/service/update2/crx?response=redirect&prodversion=131&acceptformat=crx3&x=id%3D<extension id>%26uc`;
an installed copy is in Chrome's profile folder under `Extensions/<extension id>/<version>`. Every file must be
identical to the build, apart from what the store adds (its `_metadata/` signatures and `update_url` in the
manifest). Releases are packed with `npm run package` from a clean checkout of the tag.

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

MIT (see `LICENSE`). Bundled: noble/scure libraries (MIT), qr (MIT or Apache-2.0), IBM Plex Mono (SIL
Open Font License, `src/fonts/`).

## Credits

`src/lib/northkeys.js`, `northtx.js` and `payuri.js` come from the tncoin.xyz site (`src/lib/`); `wallet.js` is
adapted from its `webwallet.js`. The maple leaf artwork and the visual design are tncoin.xyz's. Fonts: Sora and
IBM Plex, under the SIL Open Font License (see `src/fonts/`).
