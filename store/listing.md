# Chrome Web Store listing: TrueNorth Wallet

Everything to paste into the Chrome Web Store Developer Dashboard, field by field. Images are in this
folder (`screenshot-*.png`, `promo-small.png`, `marquee.png`); the icon is `src/icons/128.png`.

## Store listing tab

**Name** (from the manifest): TrueNorth Wallet

**Summary** (from the manifest, max 132 characters):
A self-custody NORTH wallet: keys stay on your device, payments are signed locally. Open source.

**Category:** Tools

**Language:** English

**Description:**

```text
TrueNorth Wallet keeps NORTH, the coin of the TrueNorth network, in your browser toolbar. Your keys are created and encrypted on your device, and every payment is signed there: only public addresses and signed payments ever leave your computer.

Independent and community-built: not made by the TrueNorth Core developers. Open source (MIT), reviewed for security by its developers but not yet independently audited, so start with small amounts.

Main features:
• 12 recovery words per wallet, encrypted with your password (PBKDF2-SHA-256, then AES-GCM)
• Send with a slow, normal or fast fee, review before you pay, and speed up a stuck payment
• Send later: schedule a payment for a date or block, sent automatically when the time comes
• Locked coins: put NORTH out of reach, even your own, until a date or block, enforced by the network
• A permanent address: return your change to one address of yours, so its balance stays in one place
• Receive to a fresh P2QRH address, with a QR code
• Several wallets under one password, an address book, and a notice when NORTH arrives
• Import a TrueNorth Core wallet, or restore one from its 12 words (the same words open the tncoin.xyz web wallet and Northbound)
• Optional: let shops' "Pay with NORTH" buttons request payments, which you approve in the wallet's own window
• No accounts, no analytics, no tracking, and a choice of explorer server

Nobody, including the developer, can recover a wallet for you: write your words down, or save them to a file kept offline.

Fake wallet extensions are a common way to lose coins. Check that this listing's ID matches the one in the source repository before installing.

Source code and privacy policy: https://github.com/Ironfist-2000/truenorth-wallet-extension
```

**Official URL:** none. (It only accepts a site verified in Google Search Console, which github.com can't be.)
**Homepage URL:** https://gitlab.com/ironfist-2000/truenorth-wallet-extension
**Support URL:** https://gitlab.com/ironfist-2000/truenorth-wallet-extension/-/issues (reading needs no account; reporting needs a free GitLab account, or use the contact email in the privacy policy)

## Privacy practices tab

**Single purpose:**

```text
A wallet for the NORTH cryptocurrency: create or import wallets, receive and send NORTH, and let websites request NORTH payments that the user approves in the extension's own window.
```

**Permission justifications:**

| Permission | Justification |
|---|---|
| storage | Keeps the user's encrypted wallets, settings, address book and record of sent payments on the device. |
| alarms | Locks the wallet after the chosen idle time, and checks for incoming payments every 2 minutes (if the user leaves notifications on). |
| notifications | Tells the user when NORTH arrives in one of their wallets. Can be turned off in Settings. |
| scripting | Registers the two website-payment scripts (provider.js and bridge.js, both bundled in the extension) with chrome.scripting, only after the user turns on "Let websites request NORTH payments" in Settings, and unregisters them when it's turned off. Nothing runs on any website by default. The scripts add window.truenorth so a shop's "Pay with NORTH" button can ask for a payment, and watch for clicks on truenorth: payment links; every request opens the extension's own approval window, where the user decides. No remote code is injected. |
| Host permission (one box covers both the install-time and the optional ones) | https://tnexplore.com/* is the community TrueNorth explorer: the extension reads balances, coins and history for the wallet's own public addresses, gets fee rates, and broadcasts payments the user has signed. No other data is sent. Optional host permissions (https://*/*, http://localhost/*, http://127.0.0.1/*) are never granted at install. They are requested only when the user turns on "Let websites request NORTH payments" in Settings (and removed when it is turned off), so a shop's "Pay with NORTH" button can reach the wallet: the scripts add window.truenorth (a request-a-payment call) and watch for clicks on truenorth: payment links, and read or send nothing else; every request opens the extension's own approval window, where the user decides. The same optional permission is requested for a single address if the user chooses another explorer server in Settings. |

**Remote code:** No, I am not using remote code. (Everything is bundled; the extension loads no scripts from anywhere.)

**Data usage:** tick **Financial and payment information** only (public wallet addresses and the payments the user signs are sent to the explorer server to show balances and broadcast payments). Leave every other category unticked: no personal information, health, authentication information (the password never leaves the device), personal communications, location, web history, user activity or website content is collected.

Then certify all three:
- I do not sell or transfer user data to third parties, outside of the approved use cases.
- I do not use or transfer user data for purposes that are unrelated to my item's single purpose.
- I do not use or transfer user data to determine creditworthiness or for lending purposes.

**Privacy policy URL:** https://www.tncoin.xyz/wallet-extension/privacy/ (a page the project controls, independent of any code-hosting account; the same text as PRIVACY.md)

## Distribution tab

- Visibility: Public
- Regions: all
- Payments: free

## Account (one time)

- Google account: 2-Step Verification on (the Web Store requires it to publish).
- Publisher display name: not a personal name (for example "Ironfist").
- Contact email: a project address, verified in the dashboard.
- Trader status: non-trader (already chosen).

## Package

From a clean checkout of the release tag: `npm ci && npm run build && npm run package` gives
`truenorth-wallet-<version>.zip`, the file to upload. After the listing is live, add its link and extension ID
to README.md ("Is this the real extension?").
