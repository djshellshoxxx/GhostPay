# GP-P13-CV mission ledger

Run: `GP-P13-CV`. Branch `nodata/ecstatic-edison-63nu1t`. Base main `ed1f19d13cb45c31cc42dff7f79a1c326bfa1cb3`.
Claim: [ACTIVE_WORK.md](../../ai/ACTIVE_WORK.md) entry "GP-P13-CV". P13 stays dormant; settlement stays disabled.

## Models

| Role | Model id (actual) | Notes |
|---|---|---|
| Coordinator, integration, acceptance | `claude-opus-5-5` | `get_session` reported `last_served_model=claude-opus-5-5` |
| M0 readers | `sonnet`, `haiku`, `fable`, `opus` aliases via workflow `wf_cf4c6846-82e` | per-agent served ids recorded below once confirmed |

Context7: unavailable in this session (the MCP server requires authorization). Library facts are taken from the
installed packages pinned in `package-lock.json`, with file:line citations.

## M0 baseline (main `ed1f19d1`, Node v22.23.5, 4 vCPU, 15 GiB RAM)

| Check | Command | Result |
|---|---|---|
| confidential-amounts unit/property tests | `npx vitest run --coverage` | 40 files, 708 passed, 0 failed, 23 s; coverage stmts 99.32, branches 96.68, funcs 100, lines 99.94 (thresholds 95/90/95/95) |
| confidential-amounts node tests | `node --test qualification/tfhe-result.test.mjs qualification/chromium-path.test.mjs qualification/browser-artifacts/verify.test.mjs` | 26 passed, 0 failed |
| typecheck | `npx tsc -p tsconfig.json --noEmit` | exit 0 |
| lint | `npx eslint --config ../../eslint.config.js src browser` | exit 0 |
| confidential-contracts (fhEVM mock) | `npx hardhat compile`; `FUZZ_RUNS=100 INV_SEQUENCES=2 npx hardhat test` | compiled 37 files; 36 passing, 9 pending, 42 s |

## M0 ownership and coordination (2026-12-09)

- Integration lock `automation/ghostpay-integration-lock` @`2878d92f`: generation 81, owner `codex-ghostpay-f483cf413900`,
  expired 2026-12-04T08:40:54Z. Expiry grants no takeover; this run does not touch the ref.
- Recent main merges (#884, #887, #892, #893) were PR merges by the repository owner account after CI.
- 201 open PRs scanned. Relevant P13 owners: #888 (TFHE qualification, no `src/**`), #866/#882 (decision and
  implementation records), #840 (held owner-decision PR touching many `src/**` files), #872 (event-log privacy tests).
  No open PR touches the GP-P13-CV owned paths.
- #888 finding (`tfhe-fuzz-padded-proof-finding-20261208`): tfhe 1.5.3 `ProvenCompactCiphertextList` deserialization
  accepts trailing bytes. Applies to the serialized proven list, not automatically to the fhEVM `inputProof`; see M1.

## Component matrix

| Component | Existing source | Evidence at base | Missing | Owner | Status |
|---|---|---|---|---|---|
| Exact units / cleartext conservation | `src/future/p13/units.ts` | unit + property tests | protocol conservation proof (not a client job) | P13 core | existing, not a proof |
| Settlement gate | `src/future/p13/gate.ts` | refuses all settlement | none for this mission (stays disabled) | P13 core | keep |
| Router fee split | `units.ts` `confidentialRouterSplit` (floor(t/400)) | unit tests | configurable confidential fee terms, rate sampling, lock | GP-P13-CV | M1 |
| Receipt provenance | `src/payment.ts` `verifyPaymentProvenance` | provenance tests | binding to receipt identity, chain, block, announcement, statement | GP-P13-CV (compose, reuse) | M1 |
| Evidence interpretation | `lifecycle.ts` `interpretEvidence` | lifecycle tests | debit/credit/fee consistency, reorg identity, local replay | GP-P13-CV (compose) | M1 |
| Plan without amount hashes | `plan.ts` | plan tests | settlement statement with hiding amount binding | GP-P13-CV | M1 |
| Input proof boundary | `backends/zama-sdk.ts` returns `{handle, inputProof}` | security tests | bounded inputProof parse, handle metadata binding | GP-P13-CV | M1 (format trace pending) |
