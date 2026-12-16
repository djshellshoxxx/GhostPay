# Offline payment journal reader

Build a single HTML file from the same source as the GhostPay v1 encrypted payment-attempt journal. Open the HTML from disk, select an encrypted export and enter the journal passphrase. The reader displays evidence from the file, including dismissed payments, the original transaction hash and linked replacements when recorded. It cannot determine chain finality. An absent record or hash cannot establish that a payment failed. A backup covers only activity captured at export time, and the page says so above the records: "This file shows what this export contained when it was saved; it cannot show payments made after it, or whether any record is absent from it."

A copy that an editor or mail client re-saved still opens: one leading byte-order mark, ASCII whitespace at either end and upper-case hex are undone before decryption (`normalize.ts`). Any other change, such as whitespace inside the text, a missing character or a different prefix, is refused with the same message as a wrong passphrase, and the authenticated decryption still decides whether the content is intact.

The reader is a script. With scripting off (for example at Tor Browser's Safest level) the page shows a notice that it needs JavaScript, says not to lower Tor Browser's protections, and points to a different browser on the same computer with the network off. The Node recovery script (`scripts/recovery/stealth-export-recover.mjs`) opens stealth key exports and seller keystores only; it cannot open a payment journal and no other tool in this repository does.

The reader does not need an extension, wallet connection, previous browser profile or server. Opening a backup here does not restore duplicate-payment protection to the payment app. The current candidate has no app controls for download or restore. A fresh profile cannot rely on this reader to prevent duplicate payments.

## Build and verify

Use the repository's locked dependencies and build workspace libraries before running the commands below from the repository root. Choose a new output path.

```sh
node tools/payment-journal-reader/build.mjs ./payment-journal-reader.html
node --test tools/payment-journal-reader/test.mjs
npx --no-install tsc -p tools/payment-journal-reader/tsconfig.json
npx --no-install eslint tools/payment-journal-reader/reader.ts
```

The browser test defaults to Playwright Chromium. Set `GHOSTPAY_READER_BROWSER` to `firefox` or `webkit` to run the same test in those engines. Use the corresponding `GHOSTPAY_CHROMIUM`, `GHOSTPAY_FIREFOX` or `GHOSTPAY_WEBKIT` variable to select a compatible local executable if required. The fixture uses synthetic records, the actual app exporter, and an offline browser context for the reader. The standalone build reuses the app's decryption and record validation and pins the inline script and style by hash in its content security policy.

## Deferred post-merge qualification mission

At the merged payment-recovery SHA, record the exact build bytes, supported browser versions, testnet fixtures and seeds. Use synthetic wallets and a loopback chain. Run randomized journal transitions, crash injection around each persistence and wallet boundary, long-lived and concurrent tabs, replacement and nonce reconciliation, delayed or inconsistent RPC responses, and a complete independent security review. Compare retained evidence, wallet request counts and verified on-chain transfers after each case. Preserve redacted failures with a reproducible seed. In Tor Browser, exercise user-driven export, process exit, clean-profile import, offline inspection and refusal of a duplicate while a distinct invoice remains payable. Record failures and skipped cases separately and retain release gates until the required checks pass.
