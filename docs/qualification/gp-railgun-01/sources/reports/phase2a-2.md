TASK
W3: RAILGUN wallet and transaction integration in `@ghostpay/settlement-railgun`. Built with TDD; nothing committed. The provider is complete and every required check passes. Nothing was sent to any public chain; mainnet is refused everywhere.

SCOPE (owned paths touched)
- `packages/settlement-railgun/**`, except `src/recovery/**` (W4) and `src/ui-model*` (W5).
- `src/index.ts` exports my modules and still ends with `export * from './recovery/index.js';`.
- No test depends on recovery exports.
- Outside the package, `package-lock.json` changed by 2 lines in the settlement-railgun entry only (the brief allows this).

RESULT
Modules:
- **`port.ts`** defines the injected interfaces:
  - `RailgunEnginePort`, mapped to the harness SDK calls.
  - `RailgunBroadcasterPort` (Waku client), `ChainReader` and `ProofVerifier`.
  - Strict validators for every port output, which is treated as untrusted.
- **`deployment.ts`**:
  - `RailgunDeployment` pins and `validateDeployment`.
  - `SEPOLIA_CANDIDATE` (`testnet-candidate`). It is not usable without an owner approval record; 31337 deployments are injected by the caller.
  - `verifyDeployment` checks, before every operation: chain id, keccak of the proxy code, the EIP-1967 implementation and its code hash, the pause flag, and fees at or below the pin.
- **`artifacts.ts`**: all 54 official shapes. The vkey is pinned by a canonical digest, and also compared with the on-chain `getVerificationKey`.
- **`calldata.ts`**:
  - Accepts only canonical ABI encoding, and one Transaction per call.
  - Applies the upstream `validateTransaction` rules, with line references to contract @36bcf5ed.
  - Checks the unshield preimage, rebuilds the public signals and recomputes the Poseidon commitment of each output note.
  - The recipient's npk is derived from the 0zk master key; change notes must belong to the sender's own key.
  - Shield checks follow EP-RG-2, and the approval must be exactly `approve(proxy, amount)`.
- **`verify.ts`**: checks artifact pins, vkey digest and the on-chain key; the verifier must return exactly `true`. Then root history, unspent nullifiers, and a simulation from the submitter (never from `0x…dEaD`).
- **`provider.ts`**: `createRailgunSettlementProvider`.
  - Disabled by default, maturity `research`, per-chain capability matrix, guarantees, availability, recovery requirements.
  - Eligibility from POI buckets; 31337 reports `not-required`.
  - Quotes disclose every fee: on-chain shield/unshield fees, a gas upper bound, the broadcaster fee when relayed, and the GhostPay service fee as an exact 0 ("not applied (D5 open)").
  - `authorize`: activation is checked before any port or chain call. The intent is recorded as `submitted` in the journal before the unsigned transaction is returned. A repeat is refused with `DUPLICATE_AUTHORIZATION`. An abort ends in `abandoned`; a refused proof ends in `failed`.
  - `reconcile` uses receipts, log matching and nullifier state, with outcomes pending / included / confirmed / failed / needs-scan, and handles reorgs.
  - There is no fallback to a broadcaster or to a public payment.
- Docs: `README.md` (interfaces, checks with sources, error codes, limitations, what is not verified locally) and `DEVIATIONS.md` (W3-D1..D14).

EVIDENCE (worktree `/home/user/wt/w3-adapter`)
- `npm run build -w @ghostpay/settlement-railgun`: exit 0, 6s.
- `npm run typecheck -w …`: exit 0, 2s.
- `npm run lint -w …`: exit 0, 4s.
- `npm test -w @ghostpay/settlement-railgun`: exit 0, 20s. 5 test files, 79 tests passed, 0 failed.
  - Coverage: statements 98.89% (893/903), branches 97.39% (749/769), functions 98.91% (183/185), lines 99.84% (646/647).
  - Thresholds 95/90/95/95 unchanged.
- Fuzz/property tests (fast-check, fixed seeds): 13,000 cases in total, enforced by a final test.
  - Byte flips: 2,500 on transfer calldata, 2,500 on unshield calldata, 2,000 on shield calldata.
  - 0zk addresses: 1,500 round-trip and 1,500 corruption cases.
  - 1,000 arbitrary inputs to the port validators.
  - 1,000 fee-conservation cases.
  - 1,000 reconcile sequences.
- Conformance (`runProviderConformance`): 0 failed checks on two runs.
  - Deposit + private-transfer with a 0zk recipient and the captured FIX token.
  - Withdrawal with W2's default `SYNTHETIC_FIXTURES`.
- Real snarkjs 0.7.6 `groth16.verify` (the W1 harness copy) accepted my rebuilt signals and proof for the captured transfer and rejected a tampered signal. This test runs only when the harness exists, so CI without it skips it.
- Real fixtures: `node packages/settlement-railgun/scripts/capture-fixtures.mjs --work <scratch>` exited 0 with `{"transferVerified":true,"unshieldVerified":true,"transferStatus":1,"unshieldStatus":1}`.
  - SDK: wallet 11.3.5, engine 9.9.1, unmodified upstream contracts on local anvil.
  - The rebuilt `boundParamsHash`, public signals and proof equal the captured values exactly.
- Negative cases covered in `provider.test.ts`, `calldata.test.ts` and `core.test.ts`:
  - invalid network, mainnet, unsupported or unapproved asset, wrong amounts, invalid proof
  - eligibility pending, blocked or unavailable; consent missing
  - wallet init failure, engine mismatch, failed sync
  - abort before sync and during proving
  - broadcaster unavailable (no proving starts, no journal record); broadcaster fee too high; broadcaster quote expired
  - RPC failures, insufficient balance, interrupted submission, duplicate attempts
  - code-hash mismatch, implementation swap (including one during proving), paused contract, fee above the pin, simulation revert
- `bash scripts/scan-secrets.sh`: exit 0. `bash scripts/check-tx-origin.sh`: exit 0.
- `npm ci --dry-run --ignore-scripts --prefer-offline`: no lockfile sync error.
- `node docs/tools/third-party-table.mjs --check`: exit 1. It already failed at 506a24d7, before my change.

FINDINGS
- **[medium] Fixed:** viem `decodeFunctionData` does not range-check narrow integers. A uint120 value above 2^120 decodes silently, and re-encoding then throws a non-adapter error. The fuzz test found it. Fix: `calldata.ts` refuses with CALLDATA_INVALID unless re-encoding is exact. `external-pools-railgun` decodes the same way without this check; its impact there is [UNVERIFIED], and that is not my path.
- **[medium] W2 conformance:** the suite uses one `recipient` for every operation. A RAILGUN instance offering transfer (needs a 0zk recipient) and withdrawal (needs a 0x recipient) fails `prepare.binding` with INVALID_INPUT. A test pins this behaviour.
- **[low] W2 interface gaps:** `guarantees()` takes no chain id, so I bound one instance to one chain. There is no "unavailable" error code (I map those cases to CAPABILITY_BLOCKED plus a `reason`) and no "synthetic-only" maturity value. `canonicalAddress` refuses the zero address with ASSET_INVALID, which is the wrong code for a recipient.
- **[low] Reconcile limitation (D9):** `ChainReader` has no `getTransaction`, so a reverted receipt cannot be proven to belong to this intent. Spends stay safe because nullifier state decides; a deposit relies on the transaction hash the wallet reported.
- **[info]** Shield ciphertext cannot be checked locally; the fuzz test shows that changing only the ciphertext passes the static checks. Whether the recipient can recover the note needs a scan after inclusion.
- **[info]** The harness snarkjs is 0.7.6. The harness engine 9.9.1 contains clear-sign and unshield-to-origin code paths; whether it is identical to the npm upstream package is [UNVERIFIED].

UNVERIFIED
- POI end to end: `verified` comes from the engine's POI buckets, which are port output. The Sepolia aggregator was unreachable in phase 1, and the SDK has no default POI node.
- Sepolia: the pins come from a read-only snapshot at block 12347890. The implementation bytecode is NO_MATCH_OR_PARTIAL against a local build of @36bcf5ed. Nothing was broadcast.
- Waku broadcaster behaviour: only fakes were used.
- Recipient spendability, and recovery of notes from ciphertext.

BLOCKERS
None for W3. The coordinator must regenerate THIRD_PARTY.md (`--write`); I must not edit it.

OWNER DECISIONS NEEDED
1. Approve the ADR-0004 exception: `poseidon-lite` 0.3.0 and `@scure/base` 1.2.6. Both are already in the lockfile and in THIRD_PARTY.md; Poseidon parity is guarded by known-answer vectors.
2. Sepolia candidate: an approval record would be needed, plus a choice of POI node, given the implementation mismatch.
3. USDC on Sepolia (`0x1c7D…7238`) is not approved.
4. D5: the GhostPay service fee is currently disclosed as an exact 0, not applied.
5. The integration must supply real journal encryption through `seal`/`open`.
6. Optionally, add `getTransaction` to `ChainReader` to close D9.

FILES CHANGED
Modified:
- `package-lock.json` (+2 lines)
- `packages/settlement-railgun/package.json`
- `packages/settlement-railgun/src/index.ts`

Created, under `packages/settlement-railgun/`:
- `README.md`, `DEVIATIONS.md`
- `scripts/capture-fixtures.mjs`
- `src/{address,artifacts,calldata,chain,deployment,errors,port,poseidon,provider,util,verify}.ts`
- `src/{calldata,core,fuzz,poseidon,provider}.test.ts`
- `src/{fixtures,testkit}.testutil.ts`
- `src/fixtures/anvil-capture.json` (synthetic)