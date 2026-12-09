# GP-P13-CV mission ledger

Run: `GP-P13-CV`. Branch `nodata/ecstatic-edison-63nu1t`. Base main `ed1f19d13cb45c31cc42dff7f79a1c326bfa1cb3`.
Claim: [ACTIVE_WORK.md](../../ai/ACTIVE_WORK.md) entry "GP-P13-CV". P13 stays dormant; settlement stays disabled.

## Models

| Role | Model id (actual) | Notes |
|---|---|---|
| Coordinator, integration, acceptance | `claude-opus-5-5` | `get_session` reported `last_served_model=claude-opus-5-5` |
| M0 readers | `sonnet`, `haiku`, `fable`, `opus` aliases via workflow `wf_cf4c6846-82e` | inventory, overlap, SDK proof trace |
| M1 adversarial spec reviewer | `fable` alias (workflow `wf_de19153d-f19`) | did not author the spec; read-only |
| M1 correctness / oracle reviewer | `claude-opus-5-5` (workflow `wf_de19153d-f19`) | did not author the spec or oracle; read-only |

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

## M1 result (spec revision 2)

Spec: [SETTLEMENT-VERIFICATION.md](../../future/modules/P13-confidential-amounts/SETTLEMENT-VERIFICATION.md).
Fixtures: `src/future/p13/settlement/fixtures/ct1-mock-v1.json` (7 real fhEVM-mock payments, chain 31337, generator
`tools/gen-ct1-fixtures.cts`, run with `npx hardhat test` in `packages/confidential-contracts`).

Review disposition (Fable F1-F16, Opus sections 1-9): all accepted, none rejected.

| Finding | Disposition in revision 2 |
|---|---|
| F1 seller cannot hold the payer statement | split into `PayerSettlementStatementV1` and `SellerExpectationV1`; seller verdict scope stated (s3.2) |
| F2 handle source / uniqueness | exactly-one extraction rules; malformed pinned logs refused (s5.2) |
| F3 symbolic graph not linked to ends | full chain `VerifyInput -> IfThenElse(t) -> FheDiv -> FheSub -> IfThenElse(h)` + TrivialEncrypt(0) (s5.3) |
| F4 decryptions not bound | `{handle, contractAddress, value}` bound to log handles; `caller-attested` (s5.4) |
| F5 registry | single sealed document, reservation by recordId/invoiceDigest, evidence key (chainId, txHash), RPC-trust release, replacement -> manual review (s6) |
| F6 finality | status, same-snapshot canonical hash, head >= block, removed, logIndex; reason -> state table (s5.5) |
| F7-F8 V-IP stricter than chain; mutable pins | stated; pins carry source; `pin-stale` (s4) |
| F9 calldata | byte equality with `encodeFunctionData`; exact `value`; tx types 0/1/2 only (s3.1) |
| F10-F16, Opus 4/6/8 | one state name; ZKPoK as assumption; executor/token upgradeability; no raw handle in verdict; inputProofDigest sealed; commitment opening rule; structural handle checks; never key on t; own registry namespace (record v1 unchanged); deadline <= invoice expiry - 1; plan/disclosure/pins digests; canonical encodings; `lockedAt` replaces `recordRevision` |
| Opus 1-3 oracle and D5 | oracle rewritten (closed form, overflow, sampler enumeration, dust, fixture differential, effective rates); basis, rounding, dust and replace-vs-add are open owner decisions OD-1..OD-4, not guessed; zero-fee refusal only for sampled terms and decided before sampling; disclosure requirement stated |

Oracle: `node docs/agent-results/p13-cv/feemath-oracle.mjs` -> `ok 34523064` (3.5 s; xorshift seed `0x9e3779b97f4a7c15`).
