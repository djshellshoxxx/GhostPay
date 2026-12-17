# Redactions

All redaction was applied to copies only. Rules: invoice or payment links (`#gpi=`, `?i=`, `ghostpay:`), base64url blobs over 200 characters, the two synthetic passphrase constants from the harness (`PASSPHRASE` in `scripts/qa/tor-privacy/lib/cases.mjs` and `lib/chromium-driver.mjs`, `VAULT_PASS` in `scripts/qa/tor-privacy/native-stress.mjs`; their text is deliberately not repeated in this bundle), 0x-prefixed 64-hex values that are not labelled as tx or hash, and `-----BEGIN` blocks. All JSON files were re-parsed after redaction.

Result per file (files not listed had zero matches for every rule):

- 20261209T112132Z-final-tb-pages-https/report.json: 1 PEM block (the synthetic test CA certificate, `caCertPem`).
- 20261209T113635Z-final-tb-full/report.json: 1 PEM block (same synthetic test CA).
- 20261209T113928Z-final-ff-pages-https/report.json: 1 PEM block (same synthetic test CA).
- i2p-final/20261209T111508Z-i2p-ff/report.json: no pattern hits; trimmed by removing `control.proxyRecords` (size limit), see `_trimmed`.

Totals: invoice links 0, base64url blobs 0, passphrase occurrences 0, 0x-64-hex keys 0, PEM blocks 3.

Notes:
- The harness already scrubs passphrases and invoice links before writing reports, so the originals held no hits for those rules. A final grep of the bundle for `gpi=`, `ghostpay:` and the passphrase text found no hits outside the rule list in this file. A grep for base64url/alphanumeric runs of 120+ characters matches exactly one value, the stealth meta-address below.
- One value was kept on purpose: the `0x03...` value (132 hex digits, i.e. two 33-byte compressed public keys of 66 hex digits each) inside the `st:eth:` stealth meta-address at `control.backupForExternalRestore.meta` in the i2p report. It is a public meta-address of a synthetic test keystore, not a 64-hex private key, and the 64-hex rule does not match it. The keystore file itself is not in the bundle (only its original path).
- Absolute home and scratchpad paths are left in place.
