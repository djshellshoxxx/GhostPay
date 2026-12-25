# Set up a stealth meta-address

A *stealth meta-address* is the one public address you give to customers. From it, each payer's wallet or the GhostPay app derives a fresh one-time address for every payment. Only you, holding your private keys, can find and spend from those addresses.

> Testnet only for now. GhostPay is pre-audit; no deployment manifest ships, and live qualification is not established. Use test funds.

## What you create

| Item | Public? | What it does |
|---|---|---|
| Meta-address | Yes, share it | Lets payers derive one-time addresses for you. Contains two public keys (spending and viewing). |
| Spending private key | **Never share** | Needed to move funds out of a one-time address. |
| Viewing private key | **Never share** | Lets software *find* your payments. Anyone holding it can see all your incoming payments (but not spend). |
| Invoice-signing key | Public key shown, private key secret | Signs invoices so a payer can check a link was not altered. A separate key from the two above, on purpose. |

## Steps

1. Open the app and go to **Seller keys**.
2. Choose **Generate new keys**. Keys are created inside the page using your browser's secure random generator. They live in memory only: reloading or closing the tab forgets them. Until you back them up they exist nowhere else, so the app shows a "no backup" banner and keeps the meta-address, Create invoice and registry publishing behind a typed waiver. The idle lock (Settings) retains an unbacked copy for encrypted recovery while suspending ordinary key use.
3. **Back up now.** Under *Back up (encrypted)*, keep the suggested passphrase (six random words: write it down) or choose your own of at least 14 characters, repeat it and download the encrypted keystore. Then check the file: under *Verify the backup*, select it and enter its passphrase. The file is encrypted with scrypt and AES-256-GCM. **Neither the file nor the passphrase can be recovered by anyone**, including the project. Store the file and the passphrase separately. The optional encrypted vault in this browser does not count as a backup, because browser data can be cleared. If you save one, keep the file as well and do not let the browser save the vault passphrase.
4. Copy your **meta-address**. This is what you share on your website, in invoices, or with customers.
5. To use the keys later, choose *Import an encrypted keystore*, select the file and enter the passphrase, or unlock the browser vault. You can also import raw hex keys, but typing private keys into any web page is riskier than using the keystore; avoid it unless you must. Enter the invoice-signing key too: left empty, a new one is generated that exists only in this tab. Save the encrypted vault or download and verify a keystore to keep that signer. The idle lock retains an unbacked signer for encrypted recovery only; importing the same two hex keys again creates a different signer. See [Session inactivity and retained keys](session-security.md) for the recovery steps and limits.
6. When you are done, choose **Wipe keys from memory** (under *Forget keys*). It asks for confirmation first unless a verified external copy exists or this browser's saved vault still holds the keys. The idle lock also wipes keys from memory after the minutes set in Settings, but only when a verified external copy exists: all three keys imported, or a downloaded keystore you verified. A saved browser vault is not an external backup and does not cause a wipe. Without a verified external copy, the keys stay loaded and protected operations are locked.

## Check backup files after moving them

1. In **Seller keys**, open **Encrypted backup inventory** and select the saved backup files. Use the original filenames. For a temporary browser profile, select **Tor or temporary session** and include the seller keystore.
2. Protect the inventory with its own passphrase and download it. The file exposes a count and the session profile. Keep it private along with your backups, and store the passphrase separately.
3. In a fresh browser profile choose **Check saved inventory**. Select the encrypted inventory and the copies of the backup files, then **Compare saved files**. A changed byte, including a newline added by a text editor, can cause a mismatch. Keep the original files until you have checked and restored the copies.
4. Import the keystore separately and confirm that the meta-address and signing identity match. The inventory records which files you had. It cannot recover a lost file, test a backup passphrase, unlock keys or verify that you backed up everything.

## What to know before you share the meta-address

- **It is a stable identifier.** Every invoice you create carries the same meta-address. Anyone holding two of your invoice links can tell they come from the same seller. If you publish it in the ERC-6538 registry it becomes publicly tied to the wallet that published it. (The app's *Public registry* page publishes it only after your explicit consent, and only for keys that are backed up or after the typed waiver.) A per-client meta-address mode does not exist yet (audit finding D3).
- **A bad actor can post fake payment notices to it** (see [Receive and scan](receive-and-scan.md)). Never ship goods because a notice exists; check that the money is actually there.
- **The viewing key is sensitive.** On its own it does not let anyone spend, but it reveals your whole payment history. Combined with the private key of **any single** one-time address (for example one you imported into another wallet or exported to a file), it lets an attacker compute your spending key and take every past and future payment: in scheme 1 the one-time key is the spending key plus a value the viewing key can recompute from public chain data. Keep it as private as the spending key. If you delegate a viewing key to another person or service, do not also give that recipient an exported one-time private key or access to its backup. Your trusted wallet app may derive one-time keys locally while it holds your own wallet keys.
- **Browser keystore security depends on your device.** A browser extension or malware on your computer can read page memory. GhostPay has had no external audit.
- **If you lose the spending key, funds in your one-time addresses are gone.** There is no recovery service.

## Checklist

- [ ] I downloaded the keystore and tested importing it (use a second browser profile).
- [ ] The passphrase is stored somewhere other than the keystore file.
- [ ] I only shared the meta-address, never a private key.
- [ ] I understand that anyone holding two of my invoices can link them to one seller.
