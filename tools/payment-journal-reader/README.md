# Offline payment journal reader

Use this reader to inspect the GhostPay v1 encrypted wallet attempts saved in a file without a wallet, extension or server. It shows dismissed payments and original and replacement transaction hashes when recorded. A missing record or hash cannot establish that a payment failed. The notice above the records explains that the export cannot show later payments or confirm whether anything was omitted. Check the wallet and chain before paying again.

This reader needs JavaScript. If scripts are off, keep Tor Browser’s security level and protections unchanged. Use a different trusted browser on the same computer with the network disconnected. The [Node recovery script](../../scripts/recovery/stealth-export-recover.mjs) opens seller keystores and stealth key exports only. It cannot open payment journals.

A backup that contains dismissed payments stores them in the compact guard format described in [attemptJournalGuards.ts](../../apps/web/src/lib/attemptJournalGuards.ts). The reader also opens backups that store them as full records. A reader built from older source refuses the compact format, so build the reader again after updating GhostPay.

## Inspect an encrypted backup

1. Prepare `payment-journal-reader.html` using the [build instructions](#build-and-verify) before disconnecting. The web release archive excludes this standalone file. Keep a separate trusted record of its SHA-256 digest.
2. In **Pay**, connect the intended wallet, choose **Back up wallet attempts**, set a strong passphrase and choose **Download encrypted attempts**. Check that the backup reopens cleanly before closing, keep `ghostpay-wallet-attempts.txt` and the passphrase separately, and compare the saved copy using step 3 (if it fails to open, do not rely on it as a backup and stop before restoring and merging in Pay). Repeat for each account and network, and back up again after further attempts.
3. On a trusted device, compare the HTML's digest with your trusted record. Disconnect from the network and open the HTML from disk. Under **Encrypted journal file**, select the saved text file, enter the journal passphrase and choose **Open journal**. Use **Clear** and close the tab after review.

**If opening fails**, keep all copies. Retry the original unedited download. Both this reader and Pay expect the exact v1 ASCII text. An editor may add a byte-order mark, spaces or a line ending that prevents recovery. A refused file says nothing about a payment’s outcome.

**To restore duplicate-payment protection**, use **Pay** in the fresh browser profile before sending. Choose **Restore wallet attempts**, select the file, enter its passphrase, choose **Check this file** and then choose **Restore and merge attempts**. The standalone reader leaves the app unchanged. See the [payer guide](../../docs/guides/getting-started-payers.md#back-up-wallet-attempts) for restore limits and the [offline backup utility](../offline-recovery/README.md) for seller keys.

## Build and verify

Use a trusted, clean checkout with Node.js 22 or later. Run from the repository root and choose a new output path.

```sh
npm ci --ignore-scripts
npm run build:libs
node tools/payment-journal-reader/build.mjs ./payment-journal-reader.html
sha256sum ./payment-journal-reader.html
```

Developer checks require a browser that permits local file navigation and WebCrypto.

```sh
node --test tools/payment-journal-reader/test.mjs
npx --no-install tsc -p tools/payment-journal-reader/tsconfig.json
npx --no-install eslint tools/payment-journal-reader/*.ts
```

The browser test defaults to Playwright Chromium. Set `GHOSTPAY_READER_BROWSER` to `firefox` or `webkit` to run the same test in those engines. Use the corresponding `GHOSTPAY_CHROMIUM`, `GHOSTPAY_FIREFOX` or `GHOSTPAY_WEBKIT` variable to select a compatible local executable if required. The fixture uses synthetic records, the actual app exporter, and an offline browser context for the reader. The standalone build reuses the app's decryption and record validation and pins the inline script and style by hash in its content security policy.
