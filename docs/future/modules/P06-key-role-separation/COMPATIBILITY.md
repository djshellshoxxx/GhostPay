# P06 key-role boundary and compatibility matrix

**Status: source inspection of origin/main `09af80e3412f94eda138c331cc270cfe7b6de1aa` (2026-12-03).** This is an
AI-assisted source review, not a professional cryptographic audit. Line numbers refer to that commit. `S` below is
`apps/web/src/lib/session.ts`.

## 1. Existing key roles

| Role | Secret | Generation / import | Storage while loaded | Durable copies | Lifetime | Who can read the secret today |
|---|---|---|---|---|---|---|
| spend | secp256k1 scalar | `generateKeySet` (independent rejection-sampled scalar, `packages/core-crypto/src/keys.ts`); hex import `S:349` | `SecretBox` (`S:38-44`) | keystore v1 (scrypt N=2^17, AES-256-GCM, `packages/ux-vault/src/keystore-portable.ts`); browser vault (`apps/web/src/lib/keyVault.ts`); spec 18 master export (`packages/ux-vault/src/stealth-export-portable.ts`) | until clear/replace/idle wipe | every `withSessionSecrets` callback (`S:380`, `S:390`) |
| view | secp256k1 scalar | same as spend, sampled separately; `KEY_REUSE` refused (`keys.ts`) | `SecretBox` | same as spend | same | every `withSessionSecrets` callback; `revealViewingKey` plain copy (`S:407`) to the scan worker and local-storage key derivation |
| invoice-sign | secp256k1 scalar | `randomScalar` (`S:309`); optional hex import; must differ from spend and view (`S:291`, ADR-0002) | `SecretBox` | keystore v1, vault | same | every `withSessionSecrets` callback |
| identity-sign, device-auth, service-authorize | none | none | none | none | none | none (P06 reserved roles; no grant can be issued) |

Public identifiers: meta-address `st:eth:0x<spend33><view33>` (`encodeMetaAddress`), `SessionPublic` hex keys
(`S:233-239`), invoice `signer` field. None of these change in P06.

## 2. Operations and the authority they receive (least-privilege gaps)

| Call site | Needs | Receives today | Gap |
|---|---|---|---|
| `apps/web/src/lib/invoiceCreate.ts:172` sign invoice | invoice-sign | spend + view + invoice-sign | over-privileged (spend, view) |
| `apps/web/src/components/ReceiptPanel.tsx:161` receipt binding | public keys only | all secrets | over-privileged (all secrets) |
| `apps/web/src/components/ReceiptPanel.tsx:189` sign receipt | invoice-sign + public keys | all secrets | over-privileged (spend, view) |
| `apps/web/src/lib/sweep.ts:51` derive sweep key | spend + view | all secrets | invoice-sign unnecessary |
| `apps/web/src/lib/paymentKeyExport.ts:132,266` spec 18 export | spend + view | all secrets | invoice-sign unnecessary; export is a separately reviewed flow |
| `apps/web/src/features/policy/PolicyReceive.tsx:24` scheme-2 owner key | spend + view | all secrets | invoice-sign unnecessary |
| `apps/web/src/features/policy/PolicyReceive.tsx:278` scheme-2 match | view + spend public | all secrets | over-privileged (spend, invoice-sign) |
| `apps/web/src/lib/scannerCore.ts:75-80` scan worker | view + spend public | view (plain copy via `postMessage`) | none; the documented scan hand-off |
| `apps/web/src/lib/{invoiceDraft,scanCursorSlot,reconciliationVault}.ts`, `components/TagArchive.tsx` | local-record encryption key | view (HKDF input) | role overloading, see finding P06-F1 |

Seven of nine `withSessionSecrets` call sites receive more authority than they use. The P06 package does not change
them; [INTEGRATION.md](INTEGRATION.md) proposes the role-narrowed adapter.

## 3. Existing enforcement

| Mechanism | Type-level | Runtime |
|---|---|---|
| `SecretScalar` brand, redacting `toJSON`/`toString`/inspect/slice | brand only (any `Uint8Array` subtype at runtime) | throws on text/serialization paths; `structuredClone`, spread, `toHex` still read bytes (audit S3-08, L4-I3) |
| `SecretBox` WeakMap storage, `assertNoSecretBox` | class | clone yields `{}`; access only via `use`/`useAsync`/`take` |
| Distinct spend/view/invoice keys | none | `KEY_REUSE` in `generateKeySet`, `encodeMetaAddress`, `decodeMetaAddress`; `S:291` signing-key independence |
| Session revision / guards | none | `captureSessionGuard`, `captureSessionVersionGuard` (`S:419-445`) reject results after key change or lock |
| Role separation per operation | none (`SessionSecrets` carries all three) | none: any callback can read any secret |

## 4. Format and recovery compatibility

| Format | Version | P06 effect |
|---|---|---|
| Scheme-1 derivation (ADR-0001), `test-vectors/scheme1.json` | scheme 1 | unchanged; P06 calls `checkAnnouncement`/`deriveStealthSecret` as-is and its tests replay `scheme1-001` |
| Invoice signature (`SIGNING_DOMAIN = 'GhostPay.Invoice.v1\0'`), receipt (`RECEIPT_DOMAIN`) | v1 | unchanged; P06 calls `signInvoice`/`signReceipt` as-is; tests pin cross-domain rejection |
| Seller keystore v1 (`test-vectors/seller-keystore-v1.json`) | v1 | unchanged; P06 neither reads nor writes it |
| Browser vault records (`keyVault.ts`) | current | unchanged |
| Spec 18 stealth exports (`ghostpay-stealth-{public,keypair,master}-v1`) | v1 | unchanged; P06 never exports keys or one-time keys |
| Local encrypted drafts, scan cursors (slot v4), reconciliation vault, tag archive | current | unchanged; still keyed from the viewing key (P06-F1) |
| `KeyDescriptorV1` (new, public, not persisted by any consumer) | 1 | new; refuses every other version; contains only public keys, local labels and an epoch |
| `KeyGrantV1` (new, in-memory) | 1 | new; never persisted. TypeScript `KeyGrantV1<R>` narrows purposes at compile time only; the runtime shape is unchanged |

Recovery: P06 creates no key, derives no replacement, changes no address and adds no recovery path, guardian, publisher
key or remote copy (P06-A08/A10). Existing keystore, vault and spec 18 recovery remain the only recovery paths. A
revoked in-memory handle cannot revoke a key already exported (spec section 3); the package states this in its README.
Rollback is deletion of the unwired workspace; no persisted data depends on it.

## 5. Findings from this review

| ID | Severity | Finding | Evidence | Disposition |
|---|---|---|---|---|
| P06-F1 | Medium (design) | The viewing key is also the HKDF input keying material for local encrypted drafts, scan-cursor slots, the reconciliation vault and the tag archive. A future view-only delegate or exported viewing key would therefore also decrypt those local records, which is broader than payment discovery. Domain separation between these uses is by HKDF `info` labels and is not itself a defect. | `invoiceDraft.ts:155,183-189`; `scanCursorSlot.ts:38,58`; `reconciliationVault.ts:218`; `TagArchive.tsx:180` | Not changed: re-keying is a persisted-format migration outside P06. Any view delegation/export design must either re-key local records under a separate local-storage role or disclose this reach. Recorded in THREAT_MODEL.md and INTEGRATION.md. |
| P06-F2 | Medium | Seven `withSessionSecrets` call sites receive spend, view and invoice-sign secrets but use fewer (section 2). A bug or compromise in any one callback reaches all three. | Section 2 | Adapter contract delivered (`KeyMaterialPort`); production change proposed, not made. |
| P06-F3 | Info (pinned) | Viewing key plus any single one-time key plus public chain data recovers the master spending key (audit B-1). | `packages/core-crypto/src/viewing-key-boundary.test.ts` | P06 spend operations never return one-time keys; view handles never reach the spending secret. |

Review and bug-hunt findings against the package itself (F1-F4, I1-I4, H01-H20, S1-S7), with dispositions and
commits, are recorded in [REQUIREMENTS.md](REQUIREMENTS.md) section 3.
