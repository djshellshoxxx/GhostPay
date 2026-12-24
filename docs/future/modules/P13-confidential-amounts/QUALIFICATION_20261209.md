# P13 qualification record: port of the phase C-F fixes onto main (2026-12-09)

Status: **experimental, dormant, testnet only, synthetic local fixtures.** AI-assisted work; no independent professional
review has taken place. Nothing here activates a mode, authorizes settlement or contacts a network. This record covers
code commit `9e225cbd9` (branch `nodata/friendly-hamilton-of2le4`, main plus one port commit). It is not a
qualification of main, of any live Sepolia deployment or of the Zama service.

The earlier record for the pre-port branch (`QUALIFICATION_20261203.md`, measured at `402eff33` to `cc939038`) and its
raw evidence stay in ref `backup/p13-phaseF-20261203` (last commit `5cba3062`). They were measured against code that
differs from main, so they are not carried over as evidence for this tree. Decision record:
[ADR-0030](../../../adr/ADR-0030-p13-confidential-amount-modes.md) (Proposed). Items: `packages/confidential-amounts/DEVIATIONS.md`
P13-33 onward.

## 1. What was ported

Each property had a test that failed on main first (fail-first counts are from the port workers' reports; they are
reproductions on the pre-port tree, not re-run for this record).

| Item | Property | Code | Fail-first on main |
|---|---|---|---|
| P13-33 | CT-1 evidence structure: euint64 input handle of the session chain, input proof with one handle and 1..32 low-s signatures and `extraData` `0x00`, KMS proof with 1..32 signatures and v0/v1 `extraData`, uint64 cleartext, unwrap request id a computed handle; enforced in `ZamaBackend` and the qualification port | `src/backends/zama-artifacts.ts`, `zama.ts`, `qualification/composition.ts` | 24 failures in the wiring tests |
| P13-34 | Cleartext-runtime proof (plaintext in `extraData`) refused | same checks | in the same set |
| P13-35 | Proof bytes in calldata: non-empty whole-byte hex, at most 64 KiB | `src/calldata.ts` (`assertProofBytes`) | accepted `0x` |
| P13-36 | Encrypt fails closed without a verified key off the local chain; key metadata must match chain and relayer | `src/backends/zama-sdk.ts`, `composition.ts` | 42 failures in the pins tests (with P13-37 to P13-42) |
| P13-37 | SDK chain preset compared with the manifest at open | `zama-sdk.ts` | in the same set |
| P13-38 | Gateway verifying contracts added to the manifest; pinned manifest digest updated | `src/manifest.ts`, `manifest/confidential.testnet.json`, `src/future/p13/asset.ts` | manifest test failed |
| P13-39 | Key read-back before the first encrypt of a session | `zama-sdk.ts` | in the pins set |
| P13-40 | Decrypt sessions carry no key and refuse to encrypt | `zama.ts`, `zama-sdk.ts`, `composition.ts` | forwarding test failed |
| P13-41 | Encrypt result count: none is `BACKEND_UNAVAILABLE`, more than one is `RESPONSE_INVALID` | `zama-sdk.ts` | wrong code `DECRYPT_FAILED` on main |
| P13-42 | Published declarations name no optional-SDK type | `zama-sdk.ts` | compile-time test |
| P13-43 | Three modes, only `standard` selectable; copy names the unwrap, pause, upgrade, relayer and RPC dependencies | `src/future/p13/modes.ts`, `copy.ts` | module absent |
| P13-44 | Seller-signed confidential terms; verified-copy use; settlement mode never substituted | `src/future/p13/terms.ts` | module absent |
| P13-45 | One transaction hash settles at most one record | `src/future/p13/store.ts` | 31 of 37 failed |
| P13-46 | Salted claim keys; a lost salt with claims present fails closed; the salt is read on every claim | `store.ts` | 4 of 5 failed against the earlier design |
| P13-47 | Wording guard refuses "break(s) the (on-chain) link" claims | `src/copy.ts` | test failed |
| P13-48 | `@noble/curves` and `@noble/hashes` 2.4.0 declared as exact runtime pins | `package.json`, `THIRD_PARTY.md` | boundary test failed |

## 2. Test evidence

Run by the lead on `9e225cbd9` (full package suite with coverage): **957 tests in 45 files pass**. Coverage:
statements **99.33%**, branches **96.85%**, functions **100%**, lines **99.94%**. Thresholds in `vitest.config.ts` are
unchanged. These figures were supplied to this record; they were not re-run by its author.

Re-run by this record's author on the same tree (no coverage): `src/backends/zama-evidence.test.ts`,
`src/backends/zama-sdk.pins.test.ts`, `src/future/p13/modes.test.ts`, `src/future/p13/terms.test.ts`,
`src/future/p13/settlement-claims.test.ts` and `src/calldata.test.ts`: 6 files, 259 tests pass.

Known-answer vectors (`src/backends/fixtures/ct1-kat.json`) were generated from the pinned `@fhevm/sdk` 0.13.2 with
public test-mnemonic keys for chains 11155111 and 31337. They do not come from a live network. The package does not
depend on `@fhevm/sdk`, so no differential test against the SDK parsers runs here (DEVIATIONS P13-49).

## 3. What the checks do not establish

- The evidence checks are structural. Signatures are not verified against the coprocessor or KMS signer sets; that
  stays on-chain. A proof that passes can still revert.
- If live Sepolia returns more than 32 signatures or a KMS `extraData` version 2, every pay and finalize fails closed.
  Neither was observed (no live run).
- The key read-back covers the first encrypt of a session and relies on the SDK's process-global key cache (P13-39).
- The qualification composition still downloads the key before it returns a backend, so decryption is blocked during a
  key-host outage (P13-40).
- Absent confidential terms are not authenticated: removing them in transit makes the invoice standard (ADR-0030
  gate 11, owner decision D3).
- Claims do not survive storage loss; a namespace whose claim salt is lost while claims remain has no in-app recovery
  (P13-46).

## 4. Fuzz, mutation and browser

Run against HEAD 9e225cbd9 plus the qualification files of this change; synthetic fixtures only, no network.

| Check | Command | Result |
|---|---|---|
| Property/fuzz ledger (P13-50) | `node scripts/p13-qual-fuzz.mjs --runs 100000 --min-per-property 100000 --min-aggregate 1000000 --date 20261209` | Thresholds met: 19 critical properties at 100,000 executed cases each, 1,900,000 aggregate, seed 20261209, 1216.7 s. `evidence/fuzz-ledger-20261209.*` |
| Mutation (P13-51) | `node scripts/mutate-security.mjs <worktree> --killers` | 291 mutants: 283 killed, 8 declared equivalent with written arguments, 0 undeclared survivors, 0 errors (100% of non-equivalent). `evidence/mutation-20261209.*` |
| Browser storage (P13-52) | `npm run test:browser -w @ghostpay/confidential-amounts` | PASS on Chromium: key classes records 2, claims 1, salt 1, other 0; key store holds only `record-key`; `txLeak` false; 300 stress plans. Non-positive or malformed `P13_BROWSER_STRESS` exits 2 before any build. |
| Package suite after the tooling files | `npx vitest run --coverage` | 52 files, 1062 tests passed, none skipped; coverage 99.42 / 97.17 / 100 / 99.94. |

Residuals: the browser leak check has no planted-leak negative control; Chromium only.

## 5. Not run

- Hardhat suite on solc 0.8.28, the R-1 empty-proof replay test and the on-chain differential corpus: not run.
- Any network call to Zama, an RPC or a key host: none made.
- Firefox, WebKit and mobile browsers: no evidence.

## 6. Remaining professional audit, approval and activation requirements

None of these is met. They are the gates in ADR-0030 plus the open owner decisions:

1. Independent professional cryptographic review of CT-1 evidence handling, signed terms and key pinning (owner picks
   reviewer and scope, D8).
2. Independent contract audit of `GhostPayConfidentialRouter` and OpenZeppelin Confidential Contracts 0.5.3.
3. Live qualification on Sepolia, separately authorized: pinned code hashes (manifest `codeHashes` are `null` today),
   reviewed FHE key and CRS pins (`CT1_FHE_KEY_PINS` has none), live signer counts, thresholds and `KMSVerifier` version.
4. Hardhat suite on solc 0.8.28 with the R-1 test and the on-chain differential corpus.
5. Owner decisions D1 to D8 (`IMPLEMENTATION.md` section 8), including D3 (an invoice field the seller's signature
   covers, closing ADR-0030 gate 11) and D7 (licensing).
6. Acceptance of ADR-0030 by the owner (it is Proposed).
7. Browser constraints: CSP `worker-src 'self' blob:`, no COEP on GitHub Pages, about 50 MB key download, the "no new
   egress" acceptance line; browser matrix beyond Chromium.
8. Key roles (P06), vault and backup integration (P05, D6).
9. `shielded-zk` only: a multi-party trusted setup with a public transcript, and an independent audit of the pool
   contracts, circuits and association-set publisher.
10. No mainnet: mainnet chain ids are refused in code.

Until then P13 stays dormant: not exported to any app, settlement refused in every configuration, testnet only.
