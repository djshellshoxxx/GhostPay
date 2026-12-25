# Offline backup recovery

This testnet utility opens as a single local HTML file. It works without the payment app or a wallet. The built file uses bundled Noble libraries and browser WebCrypto. Its content security policy blocks network connections and permits only the bundled script and style by SHA-256 hash.

This reader needs JavaScript. With scripts off, keep Tor Browser’s protections unchanged. Open the trusted local file in another browser on the same computer with the network disconnected. The reader asks for no credentials while scripts are off.

## Before going offline

Download `ghostpay-offline-recovery.html` from the GitHub Pages site (Help) or a release, or prepare it using the [build instructions](#build-and-check). The web release archive excludes this standalone file. Keep the HTML and a separately trusted record of its SHA-256 digest. The HTML requires no installation on the recovery device.

In **Seller keys**, choose **Download encrypted keystore** and keep `ghostpay-keystore.json`. Use **Verify backup** with the saved file before closing the session. Store the passphrase separately. **Download master backup** saves only spending and viewing keys in `ghostpay-stealth-master.json`. Keep the keystore to preserve the invoice signer.

To make an inventory, open **Encrypted backup inventory** in **Seller keys**, select the saved files under their original names and add files from other folders if needed. Check **Tor or temporary session** when appropriate, including a seller keystore or master backup. Set a separate passphrase, choose **Download encrypted inventory** and verify the saved inventory against the files before leaving the session.

## Using the file

1. Compare the HTML's SHA-256 digest with your trusted record before opening it. A content security policy cannot authenticate the file itself.
2. Disconnect from the network and open the file from disk on a trusted device. Keep the original backup and any temporary browser session until you have checked the restored identity.
3. In **Open Backup File**, choose your backup. For a key backup, enter the expected seller meta-address or payment chain ID under **Optional verification checks** when available. For encrypted files, enter the backup passphrase and select **Unlock & Verify**. Confirm the result against a separate, trusted record.
4. To retrieve a payment key using a seller keystore or master backup, open **Derive Payment Key** and load the matching public record or announcement. Check the destination address before revealing any key. Keep the payment key private, including from the original payer and anyone with access to the private viewing key.
5. To check a saved inventory, use **Verify Backup Set**. Choose the files you saved, then use **Add files from another folder** for other copies with the same name. Each file must match a distinct inventory entry. **Clear file selection** starts a new comparison. SHA-256 matches show that the files match the inventory. They cannot confirm that a passphrase works or that the backup contains the latest activity. Restore the key backup separately and save any unresolved payment or sweep records before ending a temporary session.
6. Use **Clear & wipe screen**, then close the tab. The utility clears its inputs and overwrites owned key buffers. Browser memory, internal library values, rendered text and operating system copies cannot be guaranteed erased.

To load the seller keys in the app, choose **Seller keys** and **Import an encrypted keystore**. For a master backup or payment key archive, see [Recover from a file](../../docs/user/recover-stealth-payment-keys.md#option-a-ghostpay-in-a-fresh-browser). The standalone utility leaves the app unchanged. Check chain activity and finality separately before sending anything. This tool cannot broadcast, recover a forgotten passphrase or restore the app's duplicate-payment protection.

## Supported files

- Seller Keystore v1. All three keys are checked. The invoice-signing private key is never displayed.
- Spec 18 public, encrypted keypair and master stealth records, raw single payment keys and scheme 1 announcements.
- GPA1 tag archives. The tool lists the chain IDs of embedded encrypted history without opening the inner vaults.
- Spec 19 encrypted backup inventories. A Tor or ephemeral inventory requires a matching seller keystore or master backup. Distinct files with the same fixed name may match separate entries. Repeated copies cannot cover missing files.
- Use the [payment journal reader](../payment-journal-reader/README.md) for encrypted payment attempts.

## Build and check

Use a trusted, clean checkout with Node.js 22 or later. Run from the repository root before disconnecting. The builder refuses to overwrite existing files and prints the SHA-256 digest.

```sh
npm ci --ignore-scripts
node tools/offline-recovery/build.mjs ./ghostpay-offline-recovery.html
sha256sum ./ghostpay-offline-recovery.html
```

The browser test uses the built portable writers to generate synthetic archives and inventories. Browser checks require Playwright Chromium or a compatible executable selected with `GHOSTPAY_CHROMIUM`. The browser must allow local file navigation and WebCrypto.

```sh
npx --no-install tsc -p tools/offline-recovery/tsconfig.json --noEmit
npx --no-install eslint tools/offline-recovery/crypto-core.ts tools/offline-recovery/app.ts
node --test tools/offline-recovery/test.mjs
npm run build:libs
node tools/offline-recovery/browser-test.mjs
```
