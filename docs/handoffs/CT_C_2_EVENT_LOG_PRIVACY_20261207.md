# CT-C-2 (#414) Confidential Payment Event-Log Privacy — Investigation, Repair & Qualification

- **Issue:** https://github.com/djshellshoxxx/GhostPay/issues/414
- **Branch:** `fix/ct-c-2-event-log-privacy-20261207`
- **Base `main` SHA:** `c421830afb2082118ca07a249b7d805ab302dc95`
- **Date:** 2026-12-07
- **Qualification Status:** **Partially qualified** (all local Hardhat mock fhEVM, TypeScript, lint, secret-scan, and `@ghostpay/confidential-amounts` checks pass; live Sepolia FHE coprocessor/KMS, Anvil chain-guard in this VM, Slither, and external human security audit remain unqualified/pending hosted CI).

## 1. Root-Cause Classification & Forensic Evidence

**Classification:** **D — False positive caused by overly broad cross-field / nibble-unaligned substring scanning in CT-C-2 (`packages/confidential-contracts/test/router.test.ts`).**

No on-chain plaintext disclosure of `gross`, `net`, or `fee` exists in `GhostPayConfidentialRouter.sol` or `GhostPayTestConfidentialToken.sol` during `payConfidential` or `flushFees`.

### Exact Mechanism Reproduced
- **Emitting contract:** `0xe3a9105a3a932253A70F126eb1E3b589C643dD24` is Zama's `FHEVMExecutor` (`@fhevm/host-contracts@0.10.0`), not `GhostPayConfidentialRouter`, `GhostPayTestConfidentialToken`, or `MockAnnouncer`.
- **Event ABI layout:** Every binary FHE operation emitted by `FHEVMExecutor` (`FheGe`, `FheSub`, `FheAdd`, `FheDiv` — 8 logs per `payConfidential` tx) has signature:
  `event Fhe*(address indexed caller, bytes32 lhs, bytes32 rhs, bytes1 scalarByte, bytes32 result)`
  In ABI-encoded `log.data`:
  - `bytes 64..95`: `bytes1 scalarByte`, right-padded with **31 zero bytes** (`0x00...00` or `0x0100...00`).
  - `bytes 96..127`: `bytes32 result`, whose leading 21 bytes are `keccak256(abi.encodePacked(op, lhs, rhs, scalar, acl, block.chainid))[0:21]` (uniform pseudorandom hash independent of plaintext values).
- **Historical failure string:** `log 0xe3a9105a3a932253A70F126eb1E3b589C643dD24 packed 19135`.
  For `gross = 7_654_321n`, `fee = 19_135n` has 8-byte hex representation `0000000000004abf` (6 zero bytes + 2 non-zero bytes).
  The legacy CT-C-2 test concatenated `[...log.topics, log.data]` and ran `ethers.hexlify(blob).includes(needle)` across ABI field boundaries. At `log.data` bytes `90..97`, the trailing 6 zero-padding bytes of `scalarByte` (`bytes 90..95`) concatenated with `result[0..1]` (`bytes 96..97`) matched `0000000000004abf` whenever any of the 8 binary ops produced a `keccak256` result starting with `0x4abf` (probability `~(16/15) * 2^-16` per op, `~1.30e-4` or ~1 in 7,680 transactions).
- **Deterministic live reproduction:** `packages/confidential-contracts/test/eventLogConfidentiality.test.ts` reproduces the exact legacy failure (`log 0xe3a9105a3a932253A70F126eb1E3b589C643dD24 packed 19135`, `dataByteOffset = 90`, `crossesWordBoundary = true`) on an actual Hardhat `payConfidential(7_654_321n)` transaction (`FheGe`, `ebool` handle `result[30] == 0x00`), proving zero plaintext fee leakage.

## 2. Changes Made (Zero Production Contract or ABI Changes)

- `packages/confidential-contracts/test/eventLogLeakageCheck.ts` *(new)*: Field-boundary-aware, canonically ABI-verified, allow-listed confidential event-log verifier enforcing:
  1. Strict emitter & event allow-listing (`Router`, `Token`, `Announcer`, `FHEVMExecutor`, `ACL`; rejects unknown emitters/events, `AmountDisclosed`, `AllowedForDecryption`, `DelegatedForUserDecryption`, and ERC-20 `Transfer`).
  2. Canonical ABI round-trip equality (`iface.encodeEventLog` == raw `topics` + `data`) on every log (blocks trailing plaintext bytes, dirty `scalarByte`/dynamic-bytes padding, ABI offset gaps, dirty upper bits, and extra topics).
  3. Structured fhEVM handle layout validation (non-zero 21-byte prefix, exact `chainId`, exact `FheType` `0x05` for `euint64` / `0x00` for `ebool`, version `0x00`) plus `FHEVMExecutor` provenance verification for emitted handles.
  4. `FHEVMExecutor` caller and operand guards (`caller ∈ {router, token}`, `TrivialEncrypt.pt === 0`, `toType === 5`, `FheDiv` scalar-only `rhs === 400` in `payConfidential` only, all other binary ops `scalarByte === 0x00`, `VerifyInput` in `payConfidential` only).
  5. Principal allow-list enforcement on `ACL.Allowed` (`{router, token, payer, stealth}` excluding `feeRecipient` in `payConfidential`; `{router, token, feeRecipient}` in `flushFees`).
  6. Exact `ConfidentialTransfer` cardinality & binding (2 transfers in `payConfidential`; 1 `router -> feeRecipient` transfer matching `FeesFlushed.feeHandle` in `flushFees`), exact 57-byte `Announcement.metadata`, and 33-byte compressed `ephemeralPubKey`.
  7. Byte-aligned 8-byte BE/LE and 4-byte BE/LE (`[2^16, 2^32)`) scans on non-handle byte fields (`ephemeralPubKey`, `inputProof` tail, `metadata[0..25]`).
- `packages/confidential-contracts/test/router.test.ts`: Replaced the cross-field substring scan in CT-C-2 with per-word topic/data checks plus `assertNoConfidentialLogLeakage`, and fixed the pre-existing `ethers` v6 `Object.entries(l.args)` numeric-index check.
- `packages/confidential-contracts/test/eventLogConfidentiality.test.ts` *(new)*: 23 tests covering #414 deterministic reproduction (`scalarByte=0x00` and `0x01`), 13 adversarial leak-detection negative controls, silent-zero event-count parity, `flushFees` confidentiality & ACL isolation, public `wrap` contrast, payment/authorization/replay/atomic-revert safety, seeded fuzzing (`EVENT_FUZZ_SEED=4142026`, 60 runs), and a 50-tx high-volume stress sequence.
- `docs/ai/ACTIVE_WORK.md`: Recorded additive ownership claim preserving PR #442 and PR #834 untouched.

## 3. Ownership & Conflict Reconciliation

- **Untouched PR #442 / #834 paths:** `packages/confidential-contracts/test/fee-log.forensics.test.ts`, `docs/handoffs/CT_C_2_FEE_LOG_FORENSICS_20261121.md`.
- **Untouched production code:** No Solidity contract, ABI JSON, lockfile, or CI workflow was modified. No contract was deployed and no dormant feature was activated.

## 4. Verification & Unqualified Gaps

- **Executed locally (see PR body for exact final-head counts):**
  - `npx eslint packages/confidential-contracts/test/eventLogLeakageCheck.ts packages/confidential-contracts/test/eventLogConfidentiality.test.ts` — 0 errors, 0 warnings.
  - `npm run compile -w packages/confidential-contracts` & `npm run typecheck -w packages/confidential-contracts` — PASS.
  - `npx hardhat test test/eventLogConfidentiality.test.ts test/router.test.ts` — PASS (all 54 tests).
  - Full `npm test -w packages/confidential-contracts` (including `fuzz.test.ts` 1,000 runs + 4×40-step invariants) — PASS (9 Anvil chain-guard tests skipped due to missing `anvil` binary in VM; executed by hosted CI).
  - `npm run build:libs && npm run typecheck -w packages/confidential-amounts && npm run test -w packages/confidential-amounts` — PASS (40 files, 708 tests, 99.32% stmt coverage).
  - `npm run ci:scan-secrets` & `npm run ci:check-tx-origin` — PASS.
- **Second-pass review:** Conducted via an isolated read-only AI security-reviewer subagent (initial verdict: REQUEST CHANGES with 4 blocking verifier blind spots + 5 hardening items; all remediated and re-audited to PASS). This is an AI-assisted review, **not** an external human or third-party professional security audit.
- **Unqualified / pending:**
  - Exact-head GitHub Actions CI (`ts-test (confidential-contracts)` with `anvil` chain-guard, full workspace checks).
  - Live Sepolia fhEVM coprocessor/KMS qualification (`T9`, requires funded Sepolia testnet key and live relayer/RPC).
  - Local Slither / `forge fmt` (not installed in this remote VM; no Solidity files were modified; CI runs `contracts-slither`).
  - Independent human/coordinator security review and integration-lease approval before any merge to `main`.
