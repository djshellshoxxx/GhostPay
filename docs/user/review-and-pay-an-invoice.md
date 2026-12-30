# Review and pay an invoice

An invoice arrives as a link (or QR code) that starts with the app address followed by `#gpi=v1.`. Everything after the `#` stays in your browser and is not sent to the web server.

> Testnet only for now. No deployment manifest ships in this repository. The app refuses payment without accepted signed deployment information and RPC verification; code support is not live qualification.

## Before you open a link

- **The link is a bearer secret.** Anyone who has it can read the invoice, including line items and memo if the seller encrypted them. Do not post it publicly.
- **Prefer pasting over clicking.** Browsers can save visited addresses, including the part after `#`, in their history database even though the app removes it from the address bar after reading it (audit S3-03). Pasting the link into the app's Pay page, or opening it in a private window, reduces this. A private window helps with history, not with a compromised device.
- **Check where you got the link.** The signature on an invoice shows it was not altered after the seller signed it. It does **not** prove who the seller is unless you already know and have pinned the seller's signing key.

## Review screen: what to check

The Pay page shows, before anything is sent:

| Item | What to check |
|---|---|
| Chain and token | Is it the network and asset you expect? Wrong-network payments can be lost. |
| Destination | A one-time address derived for this payment. You cannot recognise it; that is normal. |
| Gross, fee, net | Gross is what you pay. The 0.25 % checkout fee is deducted from it; net reaches the seller. Depending on the seller's setting, the fee is added on top or absorbed. See [Fees](fees.md). |
| Expiry | Expired invoices are blocked. |
| Quote source and time | Only for fiat-priced invoices in the full build. ETH/USD and USDC/USD feeds are configured for Sepolia and Base Sepolia; the exact pair, quote freshness and deployment checks must pass. Other pairs show "No price feed is configured ...", and lean builds accept only fixed-token invoices. |
| Signature | "Signature matches key ..." is a consistency check, not seller identity. An *invalid* signature is a hard stop. |
| Fee recipient and contract addresses | Read from the bundled deployment manifest. The app requires a valid signature from a configured release key and checks deployment data and runtime code against its RPC before payment. Missing or invalid deployment information keeps payment disabled. Compare displayed addresses with a channel you trust; see [deployment verification](../DEPLOYMENT_MANIFEST.md). |
| "What becomes public" | Payer address, amount, token and time are public on-chain. |

If anything fails to parse, is too large, or looks tampered with, the app shows an error and sends nothing.

## Optional features (off by default)

- **Payment delay.** Waits a random time inside a range you choose before letting you send. Nothing is signed while waiting, you can cancel or send now, and the app re-checks the invoice when the timer ends. It is timing friction, **not anonymity**. You must keep the tab open.
- **Gas buffer** (ERC-20 invoices). Adds a small amount of native coin to the one-time address in the same transaction so the seller can pay gas to move the tokens. It is public, adds no GhostPay fee, and **links you (the payer) to the one-time address** more visibly. It is capped, based on a live gas price, and needs an RPC.

## Paying

Before you can pay, save an RPC endpoint for the invoice's chain in **Settings**. The app checks the contracts through it.

1. When the review looks right, choose **Continue**. If you ticked the payment delay, the button reads **Start the delay**: wait for the timer, or choose **Send now**.
2. Under **Wallet**, choose the button that reads **Connect** followed by your wallet's name. The app looks for browser wallets; if none are found, install or unlock one, then open the invoice link again. Reloading the page is not enough, because by default the app removes the invoice from the address bar.
3. Choose **Prepare payment**. For some ERC-20 tokens the wallet asks you to sign a permit message for exactly the gross amount.
4. Check the **Final check before your wallet** screen, choose **Send payment in my wallet** and confirm in your wallet. If an approval is needed, the button reads **Approve exactly, then send payment in my wallet**; approve only the amount shown. The wallet should show the **router contract** address, not the seller's address.
5. The app compares the transaction your wallet actually sends with the reviewed preview. If your wallet or its provider changes the target, amount or data, the app reports it as a refusal or failure instead of success. If it cannot read the transaction through your RPC, it says that it could not verify it.
6. If offered, choose **Download local receipt**. "Included" means the transaction was mined, not that it is final.

If a token approval takes longer than about 40 seconds, the page shows that the approval was sent but not confirmed. Wait a moment, then choose **Check approval again**. This only reads the result from your RPC. It does not ask your wallet for anything and does not send the payment. When the approval is confirmed, the page shows the payment step and you decide whether to send it. Do not approve a second time while the first approval can still confirm.

## After paying

The seller needs their viewing key to see your payment. The seller may ask for your transaction hash; with the transaction hash a seller can confirm the payment in one step. Paying the same invoice twice is possible; the invoice is not single-use on-chain (ADR-0003).

If you reject the payment or a token approval in your wallet, this browser still blocks a second try for the same invoice, so that nobody pays it twice by accident. Check your wallet to be sure nothing was sent, then ask the seller for a new invoice. If you only rejected the connection or a permit message, no payment was requested and you can try again.

## Things the app cannot protect you from

A compromised device, browser extension or wallet; a malicious website pretending to be GhostPay (there is no official host yet); a dishonest seller. Keep the amount small and use testnets until an independent audit exists.
