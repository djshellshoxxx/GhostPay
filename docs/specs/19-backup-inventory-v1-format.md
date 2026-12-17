# 19 — Backup inventory v1 (`ghostpay-backup-inventory-v1`)

**Status:** Normative specification for the portable encrypted backup inventory and ephemeral-session recovery verifier implemented in `packages/ux-vault/src/backup-inventory.ts` (re-exported from `@ghostpay/ux-vault/portable`).

**Purpose:** In ephemeral or Tor Browser sessions (where closing the browser or container wipes `IndexedDB` and `localStorage`), recovery fails silently if the user misses one backup file, mixes files from different seller meta-addresses or chains, or holds a truncated/corrupted download. `ghostpay-backup-inventory-v1` binds a manifest of downloaded GhostPay backup artifacts (SHA-256 digests, exact byte lengths, artifact kinds, optional chain IDs and canonical meta-addresses) inside a passphrase-encrypted AEAD envelope (`ghostpay-backup-inventory.json`) so recovery completeness and file integrity can be verified offline before or after storage loss without leaking filenames, artifact counts by type, notes, or seller identities in plaintext.

---

## 1. File container

- **Fixed secret-free download filename:** `ghostpay-backup-inventory.json`.
- **Encoding & formatting:** Printable ASCII UTF-8 JSON (`/^[\t\n\r\x20-\x7e]*$/`), max file size **262,144 bytes (256 KiB)** checked before parsing. Writers serialize with `JSON.stringify(file, null, 2)` (2-space indentation, outer/nested key order per section 2, no trailing newline).
- **Strict JSON:** Parsed with `parseStrictJson` — duplicate keys, `__proto__` / `constructor` / `prototype`, floats, negative numbers, exponents, leading zeros, nesting depth >= 8, trailing bytes, BOM, NUL, and non-ASCII characters are rejected fail closed.
- **Exact key sets:** Unknown or missing keys at any level (outer envelope, `kdf`, `cipher`, decrypted body, or entries) are rejected.

---

## 2. Outer public header

Outer keys in writer order:

| Key | Value / constraint |
|---|---|
| `format` | `"ghostpay-backup-inventory-v1"`. Any other `"ghostpay-backup-inventory-v<digits>"` is rejected as an unsupported version before checking the key set. |
| `version` | Integer `1`. Any other safe integer is rejected as an unsupported version. |
| `sessionProfile` | `"standard"` or `"tor-ephemeral"`. |
| `createdAt` | RFC 3339 UTC timestamp with whole seconds (`/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/`, valid calendar date). Sub-second `Date` inputs are truncated down, never rounded up. |
| `count` | Safe integer `1 <= count <= 256`. Must equal the decrypted `entries.length`. |
| `kdf` | `{ "name": "scrypt", "N", "r", "p", "dkLen": 32, "salt" }`. Validated **before** any KDF work: `N` power of 2 in `[2^14, 2^18]` (writer default `2^17`), `r` in `[1, 8]` (default `8`), `p` in `[1, 2]` (default `1`), `dkLen === 32`, `salt` lowercase `0x`-prefixed hex of 16..64 bytes (writer uses 16 random bytes). |
| `cipher` | `{ "name": "AES-256-GCM", "iv", "tagLength": 128 }`. `iv` is lowercase `0x`-prefixed hex of exactly 12 bytes (96 bits). |
| `ciphertext` | Lowercase `0x`-prefixed even-length hex; byte length in `[18, 130_560]` (127.5 KiB, strictly reachable inside the 262,144-byte outer ASCII hex envelope) checked **before** any KDF work. |

Public header inspection (`inspectBackupInventoryHeader`) validates the entire outer structure and returns the header without ciphertext, performing zero KDF work and exposing no plaintext entries or notes.

---

## 3. Key derivation, AAD, encryption, and memory hygiene

1. **Passphrase policy (export):** Checked with the keystore passphrase policy (`passphraseProblemMessage`: NFKC-normalized length >= 14 and strength score >= 2).
2. **KDF:** `scrypt(UTF-8(NFKC(passphrase)), salt, N, r, p, dkLen = 32, maxmem = 2^29)`, imported as a non-extractable WebCrypto `AES-GCM` `CryptoKey`. Passphrase UTF-8 bytes and raw derived key bytes are zero-filled in `finally`.
3. **AAD domain separation:**
   ```text
   UTF-8("GhostPay.backup-inventory.v1\n" + canonicalize(headerWithoutCiphertext))
   ```
   Every public outer header field (`format`, `version`, `sessionProfile`, `createdAt`, `count`, `kdf`, `cipher`) is bound into the AEAD tag.
4. **Encryption:** AES-256-GCM with 12-byte random `iv`, 128-bit authentication tag, and AAD above. Writers check before KDF that ciphertext byte length will not exceed 130,560 bytes and serialized JSON output will not exceed 262,144 bytes.
5. **Opaque authentication failure:** A wrong passphrase and any modification of the header, AAD, `salt`, `iv`, or `ciphertext` produce the exact same opaque error (`error.stealthExport.wrongPassphraseOrModified`).
6. **Plaintext zeroization:** Plaintext byte buffers are zero-filled in `finally` on both seal and open (success and error paths).

---

## 4. Plaintext body and entry schema

The plaintext encrypted under AES-256-GCM is exact `canonicalize(body)` (printable ASCII bytes `0x20..0x7e`, sorted keys, no whitespace). Readers verify byte-for-byte equality between the decrypted text and `canonicalize(validatedBody)`.

`body` has exact keys:
- `entries` (required): array of `1..256` entries, length equal to `header.count`, sorted strictly ascending by `id` (ASCII/UTF-16 code unit order), with unique `id` values.
- `notes` (optional; omitted when undefined): non-empty printable ASCII string of `1..280` characters (`/^[\x20-\x7e]{1,280}$/`, no control characters).

Each entry has required keys `id`, `kind`, `filename`, `sha256`, `byteLength`, `required` and optional keys `chainId`, `metaAddress` (omitted when undefined):

| Key | Constraint |
|---|---|
| `id` | `/^[a-z0-9][a-z0-9._-]{0,63}$/` |
| `kind` | One of `"seller-keystore-v1"`, `"stealth-master-v1"`, `"stealth-keypair-v1"`, `"stealth-public-v1"`, `"reconciliation-vault-v1"`, `"tag-archive-v1"`, `"payment-journal-v1"`, `"sweep-journal-v1"`, `"settings-exchange-v1"` |
| `filename` | `/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/` and must not contain `".."` (no path separators, traversal, leading dots, or whitespace) |
| `sha256` | `/^0x[0-9a-f]{64}$/` (SHA-256 of the raw artifact bytes) |
| `byteLength` | Safe integer `1 <= byteLength <= 20_971_520` (20 MiB) |
| `required` | Boolean (`buildInventoryEntry` defaults to `true`) |
| `chainId` (optional) | Positive safe integer (`>= 1`) |
| `metaAddress` (optional) | Canonical lowercase scheme-1 meta-address `/^st:eth:0x[0-9a-f]{132}$/`, additionally validated with `decodeMetaAddress` (two valid, distinct compressed secp256k1 points) |

---

## 5. Offline file & ephemeral-session recovery verification

`verifyBackupInventoryFiles(doc, files, options?)` validates the document, options, and supplied files fail closed (rejecting duplicate filenames in `files`, unsafe filenames, non-`Uint8Array` payloads, or files > 20 MiB; truncated 0-byte files are hashed so corruption is reported cleanly as tampered rather than crashing):

1. **Two-pass matching:**
   - **Pass 1 (exact match):** Matches entries (in ascending `id` order) by exact `(filename, sha256, byteLength)` first, consuming matched files. This cleanly supports multiple inventory entries that share a fixed secret-free filename (such as `ghostpay-stealth-keypairs.json` across chains or snapshots).
   - **Pass 2 (tampered vs missing):** Any remaining unconsumed supplied file whose `filename` matches an unmatched entry is reported in `tampered` (paired deterministically in `id` order); remaining entries go to `missing`.
   - **Pass 3 (extra):** Unconsumed supplied files not matching any entry are reported in `extra` (sorted ascending by `filename`).
   - Partition invariants: `|matched| + |tampered| + |missing| === |doc.entries|` and `|matched| + |tampered| + |extra| === |files|`.
2. **Recovery blockers:**
   - `tampered-artifact`: `tampered.length > 0`.
   - `meta-address-mismatch`: `doc.entries` contain more than one distinct `metaAddress`, or `options.expectedMetaAddress` disagrees with any entry's `metaAddress`.
   - `chain-mismatch`: `options.expectedChainIds` is provided and any entry with a `chainId` is not in that set.
   - `missing-required-artifact`: any entry in `missing` has `required === true`.
   - `missing-key-backup`: `(options.requireKeyBackup ?? doc.sessionProfile === 'tor-ephemeral')` is true and neither a `seller-keystore-v1` nor a `stealth-master-v1` entry is matched and verified.
   - `missing-payment-journal`: `options.hasUnresolvedPayments === true` and no `payment-journal-v1` entry is matched and verified.
   - `missing-sweep-journal`: `options.hasUnresolvedSweeps === true` and no `sweep-journal-v1` entry is matched and verified.
3. **Result status & precedence:** Frozen object `{ ok, status, matched, missing, tampered, extra, blockers }` with `ok === (blockers.length === 0)` and precedence `tampered` > `mismatched` (`meta-address-mismatch` or `chain-mismatch`) > `incomplete` (any remaining blocker) > `complete`.
