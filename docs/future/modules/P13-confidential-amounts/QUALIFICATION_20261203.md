# P13 CT-1 native input-proof qualification record

Date: 2026-12-03. Branch `nodata/friendly-hamilton-of2le4`. Code under test: Phase C commit `402eff33` (stacked on PR
#844); this record was written at HEAD `118c5bff` (docs-only commit on top of `402eff33`) and completed with the Phase D
results. Node v22.23.5.
Status: structural qualification on local synthetic fixtures only. No Zama relayer, RPC, key host or testnet was
contacted. This is not a cryptographic verification and not a live qualification. Decision context:
[ADR-0030](../../../adr/ADR-0030-p13-confidential-amount-modes.md) (proposed); research:
[HYBRID_FHE_ZK_RESEARCH_20261203.md](HYBRID_FHE_ZK_RESEARCH_20261203.md).

## Scope

GhostPay receives three pieces of CT-1 evidence from the Zama SDK: the encrypted-input **handle**, the **input proof**
(coprocessor threshold signatures; the ZKPoK itself never reaches GhostPay) and the KMS **decryption proof**. This
record covers what GhostPay checks about their structure before they reach calldata, the backend-neutral proof-bytes
guard, FHE key pinning (K-1) and the binding of the privacy mode to the invoice. Facts are from
`packages/confidential-amounts/DEVIATIONS.md` items P13-15 to P13-20.

## What is checked structurally

Line numbers are at `402eff33` (unchanged at `118c5bff`). Paths are under `packages/confidential-amounts/`.

| Rule | GhostPay source | Refusal | Pinned reference |
|---|---|---|---|
| Handle is 32 bytes of `0x` hex | `src/backends/zama-proof.ts:113` | `INPUT_PROOF_INVALID` or `INVALID_INPUT` | `@fhevm/sdk` 0.13.2 `handle/FhevmHandle.js:46-51` |
| Handle version 0, type euint64 (5), chain id bytes 22-29 equal the chain | `zama-proof.ts:129-133` | as above | `@fhevm/host-contracts` 0.10.0 `FHEVMExecutor.sol:779-802`, `shared/FheType.sol`, `shared/Constants.sol:4` |
| Input handle has index 0 (one value per request) | `zama-proof.ts:152` | `INPUT_PROOF_INVALID` | `InputVerifier.sol:270-271` |
| Unwrap request id is a computed handle (index 0xff) of this chain, checked before any session | `zama-proof.ts:164`; applied at `src/backends/zama.ts:215` | `INVALID_INPUT` | `FHEVMExecutor.sol:793-802` |
| Input proof carries exactly one handle | `zama-proof.ts:237` | `INPUT_PROOF_INVALID` | `@fhevm/sdk` `coprocessor/InputProof-p.js:93-130` |
| `1 <= numSigners <= 32` (32 is a reviewed policy value; the format allows 255) | `zama-proof.ts:239` | `INPUT_PROOF_INVALID` | `InputVerifier.sol:239-328` |
| extraData exactly `0x00`, so length is exactly `35 + 65 * numSigners`; this also refuses cleartext-runtime proofs that carry the plaintext (P13-16) | `zama-proof.ts:241` | `INPUT_PROOF_INVALID` | `@fhevm/sdk` `coprocessor/encrypt.js:7`; `modules/encrypt/mock.js:102-103` |
| Handle embedded in the proof equals the returned handle | `zama-proof.ts:243` | `INPUT_PROOF_INVALID` | `InputVerifier.sol:315-324` |
| Each signature: `v` in {27, 28}, `0 < r < n`, `0 < s <= n/2`; no byte-identical duplicates | `zama-proof.ts:216-220` | `INPUT_PROOF_INVALID` or `DECRYPTION_PROOF_INVALID` | `InputVerifier.sol:440-475`; OZ `ECDSA.sol` |
| Decryption proof: `1 <= numSigners <= 32`; extraData empty (KMS v0) or `0x01 \|\| contextId`, contextId != 0 (v1); v2 refused | `zama-proof.ts:294-302` | `DECRYPTION_PROOF_INVALID` | `KMSVerifier.sol:190-232`; `@fhevm/sdk` `kms/PublicDecryptionProof-p.js:58-71`, `kms/kmsExtraData-p.js` |
| Decrypted value is in `[0, 2^64)` | `zama-proof.ts:311`; applied at `zama.ts:182` (`DECRYPT_FAILED`) and `zama.ts:226` | `DECRYPTION_PROOF_INVALID` or `DECRYPT_FAILED` | euint64 |
| Backend applies the input checks on every encryption | `zama.ts:140` (`encryptAmount`, used by `buildPayCalldata` at `zama.ts:152`) | `INPUT_PROOF_INVALID` | |
| Proof bytes in calldata: non-empty, even-length `0x` hex, at most 65,536 bytes, strings only | `src/calldata.ts:14, 46-50`; applied at `calldata.ts:112` (`encodePayConfidential`) and `:157` (`encodeFinalizeUnwrap`) (P13-17) | `INVALID_INPUT` | `@fhevm/solidity` 0.11.1 `lib/FHE.sol:8598-8609` (an empty proof means handle reuse) |
| FHE public key and CRS match sha256 pins before they are injected as `fheEncryptionKey`; outside 31337, `encrypt` refuses without pins (P13-18) | `src/backends/zama-sdk.ts:189` (pin shape), `:216-236` (load once, digest checks), `:311` (no pins) | `MANIFEST_MISMATCH`, `BACKEND_UNAVAILABLE` | `@zama-fhe/sdk` 3.7.1 `relayer/fhevm-relayer.ts:106-116`; `@fhevm/sdk` `core/runtime/CoreFhevm-p.js:262-265` |
| SDK chain preset equals the manifest (id, gateway chain id, ACL, KMS verifier, input verifier, wrappers registry, the two gateway EIP-712 verifying contracts since phase E; executor on 31337) | `zama-sdk.ts` `assertPresetMatchesManifest`, called when a session opens | `MANIFEST_MISMATCH` | `@zama-fhe/sdk` 3.7.1 `chains/configs.ts:38-49` |
| Privacy mode bound to the invoice by signed terms when the terms are present; no downgrade of present terms and no substitution; only `standard` selectable (P13-19). Absent terms are not authenticated: removing them makes the invoice standard (ADR-0030 gate 11) | `src/future/p13/terms.ts:121-122` (digest), `:198-216` (bind), `:223-226` (resolve), `:235-246` (`assertSettlementMode`); `src/future/p13/modes.ts:165-168` (`selectableModes`) | `P13_TERMS_INVALID`, `P13_TERMS_MISMATCH`, `P13_MODE_UNAVAILABLE`, `P13_MODE_MISMATCH` | `packages/invoice-schema` receipts pattern |

## Tests and commands

| Test file | Covers |
|---|---|
| `src/zama.proof.test.ts` | (a) known-answer vectors pinned to `@fhevm/sdk` 0.13.2 for chains 31337 and 11155111, with RFC 6979 signatures from the public test signer; (b) differential against the pinned SDK parsers; (c) one minimal mutation per rule; (d) mutation and size properties; the `assertProofBytes` guard; (e) `ZamaBackend` refusals that still close the session |
| `src/zama-sdk.pins.test.ts` | K-1 pins: injection, load once, substituted bytes, loader failure, oversize bytes, zero pin; refusal without pins on Sepolia; 31337 unaffected; preset vs manifest |
| `src/future/p13/terms.test.ts` | Domain separation, round trip, tamper and malformed input, signature checks across domains, invoice binding, size cap, the no-downgrade matrix, single-character mutation property |
| `src/future/p13/modes.test.ts` | Exactly three modes and no hybrid; completeness; wording check; content accuracy; `selectableModes` cannot be widened; disclosure digest |

Commands (in `packages/confidential-amounts`):

```bash
# the four qualification files, no coverage
npx vitest run src/zama.proof.test.ts src/zama-sdk.pins.test.ts src/future/p13/terms.test.ts src/future/p13/modes.test.ts --coverage=false
# whole package with coverage thresholds (vitest.config.ts: statements 95, branches 90, functions 95, lines 95)
npm test
```

## Phase C results

- At `402eff33`, as recorded by the lead: the whole package passes, **606 tests**, coverage **99.28% statements, 95.89%
  branches, 100% functions, 99.86% lines**. Not re-run by the author of this record.
- Spot check by the author of this record, 2026-12-03, Node v22.23.5, HEAD `118c5bff` working tree (which also holds
  uncommitted Phase D edits to `zama.proof.test.ts`, `terms.test.ts` and `modes.test.ts`): the first command above
  passed **190 of 190** tests in 4 files (`zama.proof.test.ts` 60, `zama-sdk.pins.test.ts` 46, `terms.test.ts` 65,
  `modes.test.ts` 19). These counts are for that working tree, not for `402eff33`.

## What is not done

- No signature recovery, signer-set or threshold check by GhostPay (the SDK does these; GhostPay checks structure only).
- No ZKPoK verification: the proof never reaches GhostPay; on-chain the input is a coprocessor threshold attestation.
- The cleartext is not bound to the KMS signature by GhostPay; two different signatures by one signer are not detected.
- A proof that passes these checks can still revert on-chain.
- Live Sepolia signer counts, thresholds and `KMSVerifier` version are unverified. If Sepolia returns more than 32
  signatures, every pay and finalize fails closed.
- No FHE key or CRS pin values exist: the real key bytes have not been downloaded or reviewed.
- The Hardhat suite, the R-1 empty-proof replay test and the on-chain differential corpus were not run (P13-20).
- No real Zama input proof or KMS decryption proof has been used in any test; all evidence is synthetic.

## Fuzz ledger

Evidence: [`evidence/fuzz-ledger-20261203.md`](evidence/fuzz-ledger-20261203.md) (`.json` alongside). Command, in
`packages/confidential-amounts`: `node scripts/p13-qual-fuzz.mjs` (sets `P13_QUAL_RUNS=100000` and
`P13_QUAL_LEDGER`; helper `src/qual.testutil.ts`). HEAD `118c5bff`, Node v22.23.5, fast-check 4.10.2, seeds `20261203`
and `20261125`.

- Thresholds met: **20 critical properties at 100,000 executed cases each (2,000,000)**, 11 supporting properties at
  100,000 each; **3,100,000 aggregate** over 31 distinct property names. Elapsed 107.2 s. No property failed.
- Counting: one ledger row per property name (largest run count); repeats are collapsed, never summed; a name reused
  across files is an error; `fc.pre` skips are not counted.
- Caveat: counts are executed cases, not distinct inputs. The single-byte mutation and single-character tamper
  properties revisit a domain of about 50,000 inputs; exhaustive tests in the same files cover those domains.
- Default CI runs are unchanged (100 to 500 per property).
- Re-run on the final code `cc939038` after the phase E and re-qualification fixes: thresholds met again (31
  properties, 3,100,000 aggregate, 2,000,000 critical), elapsed 99.6 s; the evidence files now record that commit.

## Mutation testing

Evidence: [`evidence/mutation-20261203.md`](evidence/mutation-20261203.md) (`.json` alongside). Harness
`scripts/mutate-security.mjs` (one exact mutant at a time in a disposable worktree, mapped test files, `--bail=1`).
Code at `402eff33`.

- Before: 233 mutants, 170 killed, 63 survived (72.96%).
- After adding `src/security.mutants.test.ts` (30 tests) and `src/future/p13/security.mutants.test.ts` (10 tests):
  220 killed, 13 survived (94.42%). All 13 survivors are argued equivalent in the evidence file; every non-equivalent
  mutant is killed.
- The 50 closed gaps were missing tests, not wrong production code. The main ones: two-handle and zero-signer input
  proofs; the `userDecrypt` chain guard; `assertProofBytes` (empty, odd-length and over-cap proofs); odd-length hex;
  over-long handles; the KMS v1 `extraData` length and `contextId` offset; the pinned SDK `telemetry:false` and
  `MemoryStorage`; terms with chain id 0, an unknown mode id (`hybrid`) or an off-curve signer key; and the low-s
  signing check, which before was killed only because the fixture digests happen to sign to a high-s value without
  `lowS` (about half of digests do); the killer checks 64 digests.
- Out of scope by design: signature recovery and KMS/coprocessor signer-set checks (GhostPay checks structure only).

## TFHE ZK-PoK benchmark

Evidence: [`evidence/tfhe-zkpok-bench-20261203.md`](evidence/tfhe-zkpok-bench-20261203.md) (`.json` alongside).
Scripts: `bench/tfhe-zkpok.bench.mjs` (Node) and `bench/tfhe-zkpok.browser.mjs` (Chromium via Playwright, local
127.0.0.1 server). Locally generated synthetic keys and a 2048-bit CRS; `@fhevm/sdk` 0.13.2 tfhe wasm v1.6.2
(sha256 `ecd1841a...`), single-threaded, 4-core host. No network access.

| Measurement | Result |
|---|---|
| Prove one euint64 input, Node (`ZkComputeLoad.Verify`, n=5) | median 9,212 ms, p95 9,803 ms |
| Prove, Chromium 158 (n=5) | median 7,026 ms, p95 7,262 ms; 0 external requests |
| Verify and expand, Node | median 19,530 ms (expansion about 18 s); invalid proof rejected in 1.49 to 2.10 s (run 1, `run1_negative_rejections`) and 1.49 to 1.71 s (run 2, `negative`) |
| Proven list size | 18,794 B (Verify load), 19,374 B (Proof load) |
| Public key / CRS size | 33,018 B / 4,571,368 B |
| Node peak RSS | 411.8 MiB |
| Negative checks | 4/4 wrong-metadata and 3/3 tampered-byte proofs rejected; a browser proof verified in Node |

The exact production parameter set is not exposed by name in the SDK, so the parameter match is unverified;
multi-threaded proving was not measured. These figures bound client cost; on-chain the input is a coprocessor
attestation, not a proof check.

## P13-A09

Test: `src/future/p13/a09.reorg-delayed-decrypt.test.ts`, 15 of 15 pass. Covers: a reorg rolls a verified record
back to `submitted` and keeps its transaction hash; re-observing the same hash verifies the same single record; a second
verified write, a different hash after a reorg and a duplicate create are refused; a late verdict cannot verify a
reverted or cancelled record; `guarded()` drops a verdict on epoch change, abort or deadline and persists nothing.

Gaps found (not fixed here; sent to Phase E review): no duplicate-settlement guard across records (two records with the
same transaction hash can both reach `verified`); no `reorg` evidence reason, so a rolled-back record keeps
`delivered`; `ConfidentialRecordStore.update()` does not check the session epoch itself.

## Browser regression

Command: `npm run test:browser` (Chromium, local vite build). Exit 0, `P13 browser qualification: PASS`,
`problems: []`: persistence, ciphertext-only storage, wrong key refused (`P13_RECORD_AUTH`), backup restore, two-tab
race 25/25 with one winner (`P13_RECORD_CONFLICT` for the loser), 300-record stress. The harness prints no
per-assertion count. Firefox, WebKit and mobile were not run.

Re-run on the final code: PASS. The harness (`browser/harness.ts`, `browser/run.mjs`) now asserts the stored key
classes (2 records, 1 settlement claim, 1 sealed claim salt, nothing else) and that the paid transaction hash appears
in no storage key or value; the earlier "2 stored values" assertion failed after the settlement claims were added
(DEVIATIONS P13-29, P13-32) and was replaced by these checks.

## Hardhat / on-chain differential (blocked)

Not run. Running the downloaded and checksum-verified solc 0.8.28 binary
(sha256 `9a0fb7e0db2c0641dbae1c5cc645dc686820c83af516226abb1c0a2f76636f25`) was refused by this session's
permission policy, so the Hardhat suite, the R-1 empty-proof replay test and the on-chain differential corpus were not
run (`DEVIATIONS.md` P13-20). R-1 stays unverified: source reading suggests a replay reverts with
`SenderNotAllowedToUseHandle`, because `fromExternal` runs as an internal library call. Needs owner permission to run
solc, or a solc 0.8.28 from an approved source.

## Phase E: AI-assisted review and fixes

Six independent AI reviewers (cryptographic implementation, protocol and trust, bug hunt, security and supply chain,
QA, code and architecture) reviewed `d5c08682..adbaf766`. Each finding above info level was given to two or three
skeptical verifiers told to refute it (reproduce, scope and source lenses). This is not an independent professional
audit. Result: 0 critical, 0 high; 19 confirmed, 7 disputed, 9 refuted, 8 info. Full record:
[`evidence/review-20261203.md`](evidence/review-20261203.md).

- Fixed with fail-first tests: DEVIATIONS P13-25 to P13-31 (key copy, decrypt sessions without the key, key read-back,
  gateway verifying contracts, deadlines and async close, structural public types, terms snapshot, catalogue-checked
  settlement mode, one transaction per record, mode copy, script argument checks).
- Not fixed, documented: absent signed terms are not authenticated (ADR-0030 gate 11, owner decision D3); the register
  regeneration (`THIRD_PARTY.md`) stays with its owner.
- Historical findings: all 22 issues of `docs/audits/P13_CONFIDENTIAL_AMOUNTS_QA_20261125.md` have passing regression
  tests; of the CT-xx items in `docs/remote/privacy-specs/audit-confidential-tokens.md`, 10 remain open as before
  (owner decisions or live qualification), none regressed.
- Re-qualification of the fixes (`91f07e1f`): a fresh AI-assisted review of the fix diff found two low issues
  (R3-01: the claim key could be tested against public transaction hashes; R3-03: a timed-out session open could still
  use the stealth key) and one disputed residual (R3-02). Both lows were fixed fail-first in `cc939038`, together with
  a reviewer follow-up (a removed claim salt fails closed); R3-02 is recorded as residual (DEVIATIONS P13-32, P13-33).
- Mutation re-run ([`evidence/mutation-phaseE-20261203.md`](evidence/mutation-phaseE-20261203.md)): 337 mutants
  (233 earlier, 15 re-anchored; 104 new for the phase E and re-qualification code) plus ST31; every non-equivalent
  mutant is killed; 14 equivalent survivors are argued in the evidence file.
- Final code `cc939038`: 31 test files, 833 tests pass; coverage 99.35% statements, 96.28% branches, 100% functions,
  99.87% lines; typecheck, lint, KAT check, package map and secret scan clean; fuzz ledger re-run passes.

## Remaining professional audit, approval and activation requirements

1. Independent professional cryptographic review of CT-1 evidence handling, signed terms and key pinning.
2. Independent contract audit, including OpenZeppelin Confidential Contracts 0.5.3 (no separate audit of 0.5.1 to 0.5.3
   was found) and `GhostPayConfidentialRouter`.
3. Live Sepolia qualification with pinned code hashes, FHE key and CRS pins, live signer counts and thresholds, and the
   `KMSVerifier` version.
4. The Hardhat suite on solc 0.8.28, the R-1 replay test and the on-chain differential corpus.
5. Owner decisions D1-D8 (`IMPLEMENTATION.md` section 8).
6. Licensing: Zama BSD-3-Clause-Clear plus commercial patent licence (D7).
7. CSP (`worker-src 'self' blob:` for the SDK worker) and the about 50 MB key download.
8. P06 key roles.
9. Vault and backup integration (P05, D6).
10. Browser matrix: Firefox, WebKit, mobile.
11. A separately authorized testnet phase.
12. No mainnet.
