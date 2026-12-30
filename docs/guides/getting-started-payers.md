# Getting started: payers

> **Experimental, testnet development.** The ordinary payment flow remains unavailable without accepted deployment signatures and on-chain verification. A hosted preview or listed network does not establish a qualified deployment. See the [current product guide](../user/product-guide.md).

A seller sends you an invoice link. Your wallet pays the **GhostPay router**, which takes a 0.25% fee and sends the rest to a fresh one-time address derived for this payment. You cannot recognise that address; that is normal.

![Fee flow: payer to router, fee to the fee recipient, net to the one-time address, direct payments bypass the router](../assets/diagrams/fee-flow.svg)

## What is and is not private for you

Your payer address, the token, the amounts, the time and the router use are **public on-chain**. Your wallet, RPC provider and the sites you use may see your requests. The seller does not learn your identity from the invoice, but you can watch the one-time address you paid, and anyone can. See [Privacy limits](../user/privacy-limits.md).

## Before you open the link

1. **A link containing its decryption key is a bearer secret.** Passphrase-protected links need the separate passphrase. Share either mode deliberately.
2. **Prefer pasting** it into the app's Pay page, or use a private window. Browsers may save the part after `#` in history even though the app clears the address bar.
3. **Check where it came from.** A valid signature means the invoice was not altered, not that the seller is who they claim.
4. Make sure you are using the intended build and host. A familiar-looking page does not establish release authenticity.

## Review screen

| Check | Good sign | Stop if |
|---|---|---|
| Chain and token | What you expected | Different network or token |
| Gross / fee / net | Gross is what you pay; fee 0.25% of gross | Numbers do not add up |
| Expiry | In the future | Expired (blocked) |
| Signature | "matches key" and, if you pinned it, the key you know | Invalid (hard stop) |
| Router and fee recipient | Match reviewed deployment information; the app accepts the bundled manifest signature and on-chain readback | Addresses differ, deployment information is absent, or verification is incomplete |

Fiat-priced invoices require a configured feed for the exact chain, asset and currency, a fresh valid quote, and accepted deployment information. The full build has ETH/USD and USDC/USD feed configurations for Sepolia and Base Sepolia; other pairs can remain unavailable, and the lean build uses fixed-token invoices. If a required feed is unavailable, ask for a token-priced invoice.

## Paying

1. Connect the intended browser wallet account and chain. A separate WalletConnect session-model package does not establish an operational relay integration in this flow.
2. For ERC-20, approve **exactly the gross amount** shown, or sign a permit if the token supports it.
3. Confirm. The wallet should show the **router** address, not the seller.
4. The app compares what your wallet sent with the preview and refuses if the target, amount or data changed. Configure your own RPC in Settings so it can verify.
5. "Included" means mined, not final. Keep the transaction reference, original invoice and digital receipt. A reference alone does not prove the correct recipient, asset or amount.

An unknown broadcast outcome may already have been sent. Check the wallet and any known transaction reference
before clearing an attempt or retrying. Clearing local state cannot cancel an on-chain transaction. An approval
or permit is separate from the payment and may remain effective if a later payment step fails.

## Back up wallet attempts

Clearing a payment from the list hides it but keeps the record that blocks another payment of the same invoice.
It can reappear after a reload. Clearing other actions, such as approvals, can allow a repeat request.

GhostPay keeps that record for up to 10,000 cleared payments, or about 5 MB of records. If the list is full,
clearing and restoring refuse with a message and remove nothing. Older copies of GhostPay cannot read the
compact list of cleared payments: once this version has saved it, an older copy in the same browser refuses new
wallet requests, and it cannot restore a backup that contains cleared payments.

1. In **Pay**, connect the wallet you used and choose **Back up wallet attempts**. Set a strong, unique passphrase of at least 14 characters.
2. GhostPay reopens the new file in memory before the download starts. It cannot see whether your browser saved it, so check that. To compare your saved copy with the records in this browser, use step 3 and stop before merging. Keep the passphrase separately. Repeat for each account and network, and make a new backup after further attempts.
3. Before paying from a new browser profile, open **Pay** and select **Restore wallet attempts**. Choose your own file, enter its passphrase and select **Check this file**. GhostPay shows how many records are new, already here or conflicting, and changes nothing. Select **Restore and merge attempts** to add the new records. Until then this browser cannot use them to stop a repeat payment. A file that conflicts with records here is refused. This step works offline once the page has loaded.
4. Connect the matching wallet to review the records. Check the wallet and chain separately for the actual outcome. The file cannot recover keys or prove payment.

Closing a private session, using New Identity in Tor Browser or clearing site data can erase local records.
A backup only covers attempts it contains. Other devices can still send the same payment.

## Optional extras (off by default)

- **Payment delay:** a random wait in a range you choose. Timing friction only; keep the tab open. Not anonymity.
- **Gas buffer** (ERC-20): sends a little native coin to the one-time address so the seller can sweep. It is public and **visibly links you to that address**.

## Mistakes to avoid

- Paying the wrong network or token. Funds can be lost.
- Paying twice: invoices are not single-use on-chain.
- Sending straight to a one-time address instead of via the router: no fee, but also none of the router's checks.

## If something goes wrong

See [Troubleshooting by symptom](troubleshooting-by-symptom.md). Never post keys, seed phrases or full invoice links in public.

Next: [Privacy do and don't checklist](privacy-checklist.md).
