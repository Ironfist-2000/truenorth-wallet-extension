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
YOUR KEYS STAY ON YOUR DEVICE
• A wallet is 12 recovery words, created and kept on your computer.
• Each wallet is encrypted with your password (scrypt, then AES-256-GCM).
• Payments are built and signed inside the extension. Only public addresses and signed payments ever leave your device.
• Nobody, including the developer, can recover a wallet for you: write your words down, or save them to a file and keep it offline.

EVERYDAY PAYMENTS
• Receive to a fresh P2QRH address each time, with a QR code.
• Send with a slow, normal or fast fee, review before you pay, and speed up a payment that's stuck.
• Address book, activity with pending payments, and a notice when NORTH arrives.
• Several wallets under one password, each with its own name.
• Import a TrueNorth Core wallet, or restore one from its 12 words. The same words open the wallet at tncoin.xyz and in Northbound.

PLAN AHEAD
• Send later: schedule a payment for a date or a block. The wallet sends it when the time comes, and you can cancel it until then.
• Locked coins: put NORTH out of reach, even your own, until a date or block. The network enforces it.
• A permanent address: return your change to one address of yours, so its balance stays in one place.

ESCROW
• Hold NORTH in a 2-of-3 escrow between a buyer, a seller and a referee: any two can pay it out, nobody can alone.
• Invite the others and send payout requests through an encrypted relay, or copy them by hand. Every signer sees exactly what a payout pays before signing.

PAY ON WEBSITES
• Shops can show a "Pay with NORTH" button. The extension opens its own window with the shop, the amount and the address, and nothing is sent unless you click Pay.
• Websites can't see your addresses, balances or wallets.

PRIVACY
• No accounts, no analytics, no tracking.
• Balances and payments go through tnexplore.com, the community TrueNorth explorer, or a server of your choice in Settings.
```

**Official URL:** none. (It only accepts a site verified in Google Search Console, which github.com can't be.)
**Homepage URL:** https://gitlab.com/ironfist-2000/truenorth-wallet-extension
**Support URL:** https://github.com/Ironfist-2000/truenorth-wallet-extension/issues (opens without an account; reporting needs a free GitHub account, or use the contact email in the privacy policy). Not GitLab's issues page: it shows "not found" to visitors who aren't signed in, so the store's check fails.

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
| downloads (optional) | Never granted at install. Requested only if the user clicks "Clear downloads" on a one-time notice after updating to 0.2.9, to remove from Chrome's download history the entries that "Save to a file" left in earlier versions (identified by their content, which starts "TrueNorth Wallet:"). Nothing else is read or removed, files are not touched, and the permission is given back straight away. |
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
