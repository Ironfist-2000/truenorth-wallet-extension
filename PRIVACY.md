# Privacy policy: TrueNorth Wallet (Chrome extension)

Last updated: 21 December 2026

Also published at https://www.tncoin.xyz/wallet-extension/privacy/ (the address the Chrome Web Store listing uses).

TrueNorth Wallet is a wallet for NORTH (TrueNorth) that runs in your browser. It has no accounts, no
analytics and no tracking. This page says what it keeps, what it sends, and to whom.

## What stays on your device

- **Your wallets' secrets** (12 recovery words, or an imported TrueNorth Core wallet's private key), each
  encrypted with your password (scrypt, which takes 128 MiB of memory per guess, then AES-256-GCM) in the browser's extension
  storage. Without your password they can't be read, by us or anyone else. Nobody can recover them for you.
- **While the wallet is unlocked**, the decrypted secrets are kept in the browser's memory only (not on
  disk), readable only by the extension's own pages, and cleared when it locks, auto-locks or the browser
  closes. A wallet you are part-way through adding is kept the same way, for at most 5 minutes after you
  leave it.
- **Public information**: wallet names, each wallet's public addresses, your address book, your settings,
  and a record of payments the extension sent (amounts, recipient addresses, fees and transaction ids),
  so pending payments can be shown and sped up.
- **Scheduled payments**: each one's signed transaction, until it's sent or cancelled. It's kept
  unencrypted, as it needs no key to send: anyone who could read the extension's storage could send it
  too, but only to its recipient and not before its time, which is what it's for.
- **Locked coins**: each lock's address, lock time and number (public details; no key).
- **Escrows**: each escrow's name, address, script and its three people's public escrow keys, names and
  payout addresses (no private keys), and the payouts this wallet signed for it.

Removing a wallet, or uninstalling the extension, deletes what it kept (but not a backup file you saved, nor,
before version 0.2.9, its entry in Chrome's download history: see below). Your NORTH stays on the
blockchain; your recovery words or private key bring the wallet back.

## What is sent, and to whom

The extension talks to one server: by default **tnexplore.com**, the community TrueNorth explorer, run by the
same developer. In Settings you can choose another server running the TrueNorth explorer (its source is public),
such as your own; the extension then asks Chrome for permission to reach it, and sends it what is listed here
instead. To show balances and history, find your coins and send payments, it sends that server:

- your wallets' **public addresses** (when you open a wallet, and, if "Notify me when NORTH arrives" is on,
  every 2 minutes from the background, even while the wallet is locked);
- **signed transactions** you approve, to be passed to the TrueNorth network, including scheduled payments,
  which the background sends when their time comes (checking every 2 minutes, even while locked);
- the addresses of your **locked coins**, to show them and to find a lock again;
- the addresses of your **escrows**, and the transactions that paid them, to show their coins and check a
  payout's amounts against the blockchain;
- requests for fee rates and the status of transactions.

Like any web server, the server sees the IP address your requests come from. It does not receive your
recovery words, private keys or password: those never leave your device, and payments are signed inside
the extension. Addresses and transactions are public on the blockchain anyway; what the server could learn
is that these addresses are looked up together, from your IP address.

**The escrow relay.** If you invite people to an escrow or pay out of one through the relay (rather than copying
the details or the request yourself), the extension also uses the escrow relay on the same server
(`/escrow-relay`; Settings can name another relay or turn it off). Each message is encrypted inside the extension
to the recipient's escrow key and signed by yours: the relay can't read it, and sees only which escrow key it is
for, its size, when it was sent, and your IP address. It holds no keys and no coins. Messages are deleted once
the recipient's wallet has read them, and after 30 days at most.

Nothing is sent to the developer, Google or anyone else. The extension loads no remote code.

## Websites

- **Website payments are off unless you turn them on** (Settings → Websites). While they're off, no script
  of the extension runs on any website, and websites can't tell it's installed.
- **When they're on**, the extension adds `window.truenorth` to web pages so shops can ask for payments,
  and watches for clicks on payment links. Any page can then see that it's installed (as with other
  browser wallets). Websites learn nothing else: not your addresses, balances or wallets.
- **When a website asks for a payment**, the extension opens its own window showing the site, the amount
  and the recipient. Nothing is sent unless you click Pay. If you do, the site receives only the payment's
  transaction id; if you don't, it is told you declined.

## Downloads, notifications and clipboard

- **Save to a file** writes your recovery words or private key to a file you choose to save. Keep it
  offline; anyone who gets the file can take your NORTH. Since version 0.2.9 the file's contents are not kept
  in Chrome's download history. Before 0.2.9 they were: if you saved a file with an older version, remove its
  entry from Chrome's downloads page (chrome://downloads), or click Clear downloads on the notice the
  extension shows once after the update.
- **Notifications** ("Received ... NORTH") are shown by your browser; nothing about them leaves your device.
- **Copy** puts your public address on the clipboard, only when you click it.

## Permissions, and why

- **storage**: to keep your encrypted wallets, settings and address book.
- **alarms**: to auto-lock, and to check for incoming payments every 2 minutes.
- **notifications**: to tell you when NORTH arrives (can be turned off in Settings).
- **tnexplore.com**: to read balances and send payments, as above.
- **A server you choose** (optional, asked for only when you choose it in Settings): the same, through that server.
- **scripting**: to add the website-payments scripts to pages, only while website payments are on.
- **Manage your downloads** (optional, asked for only if you click Clear downloads on the notice shown after
  updating to 0.2.9, and given back straight away): to remove from Chrome's download history the entries left by
  "Save to a file" in older versions. It removes only those entries, not the files, and nothing else.
- **Read and change data on all websites** (optional, asked for only when you turn website payments on, and
  removed when you turn them off): so that any shop's "Pay with NORTH" button can open the extension. On web
  pages it only adds `window.truenorth` and watches for clicks on payment links; it doesn't read or send
  anything else from the pages you visit.

## Changes and contact

If this policy changes, the new version will be published at the address above and in the extension's
repository, with the date at the top. Questions or concerns: email ironfist_2000@proton.me, or open an issue at
https://gitlab.com/ironfist-2000/truenorth-wallet-extension (also on GitHub, Ironfist-2000/truenorth-wallet-extension).

The extension's code is open source (MIT). Its developers have reviewed it for security, and it was reviewed
independently in December 2026 (the issues found are fixed in 0.2.9). It has not had a paid professional audit.
