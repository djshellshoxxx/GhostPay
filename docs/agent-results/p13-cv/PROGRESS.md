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
| M2 implementers W-A, W-B, W-C2 | `sonnet` alias, effort high (workflows `wf_5d2a1e7a-06f`, `wf_e420cabc-ed3`) | one worktree each (`/home/user/wt-p13cv/{A,B,C}`), disjoint owned files, local branches only |
| M2 implementer W-C1, separate tester W-D | `sonnet` alias, effort high (workflow `wf_54dcabdd-07a`) | W-D tests against the spec, did not write the code |
| M3 testers W-Q1 (mutation matrix, stress), W-Q2 (Chromium QA) | `sonnet` alias | wrote tests only; harness under `docs/agent-results/p13-cv/tools/browser-qa/` |
| M3 separate AI review R1 (security, 15 lenses) | `fable` alias (workflow `wf_4794aae6-8ad`, 41 agents incl. verifiers) | did not author the code; read-only |
| M3 separate AI review R2 (spec conformance, test quality) | `claude-opus-5-5` (same workflow) | did not author the code; read-only |
| M3 fix rounds W-E, W-S, W-R (round 1), W-E2, W-S2, W-R2 (round 2), W-R3 (round 3), B and D (round 4) | `sonnet` alias implementers and fixers; `fable` alias per-fix reviewers (workflows `wf_2636814f-b25`, `wf_a8db86c8-d12`, `wf_ce077df6-94f`, `wf_bdaa30bc-968`, `wf_a107b861-de3`) | one worktree each, disjoint owned files; coordinator integrates |
| M3 final pre-merge review (claims, follow-ups, interaction lenses) | `fable` alias reviewers; `claude-opus-5-5` verifiers for the 10 blocking findings (workflow `wf_c620f952-041`) | did not author the code; read-only |
| M3 closure review of round 4 (closure, fresh-eyes code, claims lenses) | `fable` alias reviewers; `claude-opus-5-5` verifiers for every blocking or minor finding (workflow `wf_1ddc8d2f-f50`) | did not author the code; read-only; first review of the coordinator follow-ups `c641191a2` |
| M3 round 5 worker, reviewer, fixer | `sonnet` alias worker and fixer, `fable` alias reviewer (workflow `wf_63975b80-aa8`) | one worktree, local branch only |
| M4 final claims check (docs, ledger, PR text since the closure review) | `claude-fable-5-2` checker; `claude-opus-5-5` verifiers for every minor finding (workflow `wf_23280603-183`) | did not author the text; read-only; first review of the round-5 fixer commit `cc5d43d4c` |

Worker commits carry the session's `Co-Authored-By` trailer because every brief told workers to use it; this table,
not the trailer, records the model that wrote each change. Every review in this ledger was AI-assisted, by separate
agents that did not write the code; there was no independent human or third-party review and no audit.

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

## M2 progress

| Component | Files (`src/future/p13/settlement/`) | Worker | Mission commit | Tests | Coverage (stmts/branches/funcs/lines) |
|---|---|---|---|---|---|
| Fixture loader | `ct1-fixture.testutil.ts` | coordinator | `6564d1145` | n/a | excluded (testutil) |
| A: pins, fee terms, payer statement, seller expectation, calldata binding | `pins.ts`, `fee-terms.ts`, `statement.ts` + tests | W-A | `fa70504aa` (cherry-pick of `9034840bc`) | 96 | 100/100/100/100 each |
| B: inputProof parse + coprocessor attestation | `input-proof.ts` + test | W-B | `8251a883e` (cherry-pick of `94c110769`) | 52 | 100/100/100/100 |
| C2: sealed local registry | `registry.ts` + test + model-fuzz (seeds `0x130c01..03`, 3 x 2000 ops) | W-C2 | `6f6eafe33` (cherry-pick of `f187db6d7`) | 99 + 3 | 99.47/97.02/100/100 |

Integrated check at `8251a883e` (Node v22.23.5): `npx tsc -p tsconfig.json --noEmit` 0; `npx eslint --config
../../eslint.config.js src browser` 0; `npx vitest run --coverage` 47 files, 962 passed, 0 failed; package coverage
99.43/97.01/100/99.95 (thresholds 95/90/95/95).

Accepted worker deviations (recorded, spec aligned where needed): registry `manual-review` entries are exempt from the
decode-time invoice uniqueness check but still block new reservations (spec s6 updated); unknown record id ->
`P13_TRANSITION`; `checkCalldataBinding` takes exactly the seven `TxView` keys (RPC adapters must project);
`verifyInputAttestation` refuses any unpinned or repeated recovered signer (stricter than counting); high-s variants
recover a different address under viem/noble, and the parser refuses them first. Open for M3: `lockPayerStatement`
draws randomness before address/handle validation (no output retained on failure).

M2 round 2: evidence composition W-C1 `51a7fa238`; separately written vectors and property/fuzz suites W-D `bb2d558e8`;
own-data decoders `d6a81999a`; validate-before-rng `9172d8c9c` (closes the M2 open item).

## M3 review, fuzz, stress and QA

Seeds (all fixed in source, read from the test files at `2634746a5`): fee-terms properties `130201..130207`,
`130211..130215`, `130221..130223` (15); statement properties `130301..130304`, `130311..130312`, `130321..130325`
(11); input-proof fuzz `130401..130404`, `130411`, `130421..130422`, `130431..130432` (9); registry model fuzz
`0x130c01..03` in two modes (lockstep and stale views), 2000 steps each, plus 8 extra stale-mode seeds `0x770005`,
`0x770016`, `0x77001d`, `0x770028`, `0x77002b`, `0x77002e`, `0x770031`, `0x770036`; stress CAS contention
`0x13c0de01..03`, stress sealer rng `0x5ea1`, stress addresses `0xa11c`, signer keys `0x7000 + i`; mutation matrix rng
`seededBytes(1)` and address `0x5eed`; registry unit `0x1313`; crash recovery `0xc13`; vectors `0x2500`; fee-terms
unit `0x9e3779b1`, `0xc0ffee11`. Bounded stress: 2048-entry registry fill (worst case with the `keccak256:` invoice
digest: 948,342 sealed bytes < 1 MiB, round 4), oversize inputs at every bound +1.

| Run | Result |
|---|---|
| W-Q1 mutation matrix + stress (`b5aee5038`) | every bound field of statement, expectation, pins, calldata, proof, receipt and logs mutated end to end: each refused or downgraded; CI green at `b5aee5038` |
| W-Q2 Chromium 158.0.8127.88 QA (`87683fd0b`; reruns `b30510f2b`, `2da707d64`, `a7faf99dd` on source `c4eb6b27a`, `c641191a2` on the round-4 tree, and the round-5 tree `d3b6fb4b6`) | 7 fixtures classified as expected (verified 12, zero-delivery 2, tampered payer and seller never verified); sealed registry reload with zero plaintext leak hits (37 needles, positive control detected); two-tab CAS race 25/25 one winner, loser `P13_RECORD_CONFLICT`; latest run (round-5 tree): 200 sequences mean 30.4 ms, p95 61.3 ms; 6 requests, 0 foreign ([result](browser-qa-result.json)) |
| R1 security review (fable) | 15 findings SEC-01..15 (ranked; verifier-confirmed); SEC-09, SEC-14 doc-only |
| R2 conformance/test-quality review (opus) | TQ-1..7 non-decisive tests, SC-1..3 spec drift, CV-GAP, CV-13 |
| Fix round 1 (`617500029`, `ae4ea3454`, `1413d44c3`, `7ec5f6e8b`, `125e64cd8`, `7f4ad3eab`, `f37a705f3`, `f44001915`, `9edbd7069`) | intrinsic brand-checked `SecretAmount` reads; amounts snapshot once; judge reason whitelist; calldata before `reverted`; fee gate at lock/decode; pin distinctness and mock-only-on-31337; lock-time proof parse; pairwise-distinct draws; registry `signing` phase with attempt nonce, tx-bound release, evidence-key check, 2048 cap, prune, rollback descent; intrinsic byte length/copy helper |
| Spec (`da6207f39`, `51033dcda`, `ca8283b05`, `1bc9c8ef7`, `c4eb6b27a`, `b20dc6762`, `c641191a2`, `2634746a5`) | revision 3: sections 1-9 aligned with the code after review rounds 1-4 |

Fix round 2 (workflow `wf_a8db86c8-d12`, interrupted by a container restart after the three fixes and one review;
the remaining two reviews re-run in `wf_ce077df6-94f`): W-E2 `6c14ea6d1` (decisive seller `pinsDigest` test,
intrinsic proof bytes, shared `evidence.testutil.ts`), W-S2 `73b7f6a6b` + fixup `d49077269` (every caller byte read
through `copyUint8` incl. the fee sampler, mock source only on 31337, non-zero rng draws), W-R2 `11d5407a5`
(descent rule, late hash kept, idempotent prune, `compareWithRecord(submitted, verified)` record-behind, isolated
crash-recovery classification, measured `LIMITS` bound). Separate AI-assisted reviews: W-E2 0 blocking; W-S2 1 blocking
(sampler rng read, fixed in `d49077269`); W-R2 0 blocking, 4 non-blocking registry items taken into round 3.
Small non-blocking items fixed by the coordinator in `1bc9c8ef7` (seller Proxy trap counter, kills a caller-code
mutant; rng exception documented; comment and title fixes).

Coordination incident (round 2): two workers ran `git stash` in different worktrees; the stash list is shared, so
their working-tree changes crossed. Both restored their own files; the coordinator verified that commits
`6fe0fe655` and `7b56f40af` equal the pre-incident diffs byte for byte and that the leftover W-R2 stash was a subset
of its commit (then dropped). Every later brief forbids `git stash`, `git reset` and foreign `git checkout --`.

Main merged into the mission branch at `def3dae39` (origin/main `b40f2eca4`, 35 commits incl. #905 P13 FHE/ZK port
and #831 P12); only conflict `docs/ai/ACTIVE_WORK.md` (both entries kept). Main's P13 store now claims each tx hash
per record namespace (#905); the settlement registry's own `(chainId, txHash)` uniqueness is independent and
complementary. Package at `11d5407a5`: typecheck 0, lint 0, `npm test` 26 node tests + 77 vitest files / 2013 tests
pass, coverage 99.57/97.5/100/99.96 (thresholds 95/90/95/95).

Fix round 3 (`wf_bdaa30bc-968`, done): W-R3 `f38a10b19` (tombstone for a cancelled signing attempt, `markSubmitted`
on `locked` goes to review with the hash kept, review entries always conflict, strict descent) and fixup `793ee33dd`.
First review: 3 blocking (B1 rollback false alarm on `signing -> submitted -> released`, fixed in `793ee33dd`; B2/B3
documentation), 10 non-blocking (fixed, tested or documented). Second review: 0 blocking; its one non-blocking item (a
lost-ack repeat of `bindEvidence` on a review entry got another code) fixed by the coordinator in `0b75169cc`, with
shuffle-safe ordering for the mutation matrix. Spec section 6 rewritten in `c4eb6b27a`; browser QA rerun `a7faf99dd`.
Package at `a7faf99dd`: 77 vitest files / 2092 tests pass, coverage 99.6/97.58/100/99.96.

Final pre-merge review (`wf_c620f952-041`; three `fable` alias lenses for claims, follow-ups and interaction with
main's P13 port; each blocking finding checked by a `claude-opus-5-5` verifier, 10 of 31; read-only, did not author the code): 31
findings, 10 blocking (some overlap): a wrong secp256k1 group order in `input-proof.ts` (MM-01: the constant was
`n + 2^128`, so `r` in `[n, n + 2^128)` and a band of high `s` passed the parser; the tests copied the same constant),
statement `invoiceDigest` refusing the core `keccak256:` form while the registry accepted both spellings (FU-1/MM-03),
worst-case registry sizes computed with `sha256:` invoice digests only (FU-2), a stale spec sentence on the manifest
gateway (MM-02), a stale ledger (FU-3, CW-1, CW-2; also the minor MM-12) and a stale PR description draft (CW-3, CW-4).

Fix round 4 (`wf_a107b861-de3`): worker B `277a3eedf` (correct `n`, checked against `@noble/curves` 2.4.0
`secp256k1.Point.Fn.ORDER`, with boundary vectors at `n`, `n - 1`, `n/2`, `n/2 + 1` and the old wrongly accepted
bands; `keccak256:` invoice digest in statement and expectation; signer bound 32 as main's P13-33; pins equal to the
manifest for the gateway domain, coprocessor and ACL; brand-checked amount reads at lock and in the fee sampler; rng
exception identity; all Proxy traps counted), review: pass, 6 notes. Worker D `dd24faf58` (registry digest forms per
field; `bound` vs `reverted` record-behind for a re-included tx; tx-less `released` rows; re-measured sizes) and
review fixes `4286a0223` (a decisive `bindEvidence` digest-form test, size pins), review: 1 minor, 2 notes. Coordinator
follow-ups `c641191a2`, `2634746a5`: `verifyInputAttestation` applies the parse `v`/`r`/`s` rules (a hand-built
parsed value with the high-s twin attested `ok` once `n` was right), a `released` entry holding a tx is consistent
only with `reverted`, manifest lookup as a P13 error, `@throws` text, model and spec sizes, browser harness on
`keccak256:` invoice digests. Every new rule except the manifest lookup was checked by putting the old code back (at
least one test fails); the manifest-lookup branch was unreachable then (both CT-1 chains have entries) and gets a
mocked-manifest test in round 5.
Spec revision 3 and DEVIATIONS P13-53 in `b20dc6762`. Measured worst case: `bound` entry 462 bytes (463 with comma),
tombstone 362, 2048 entries at generation 2^53 - 1 seal to 948,342 bytes, 100,234 bytes under the cap.
Package at `c641191a2` (unchanged by the doc-only `2634746a5`): typecheck 0, lint 0, `npm test` 26 node tests + 77
vitest files / 2136 tests pass, 0 skipped, coverage 99.6/97.55/100/99.96 (thresholds 95/90/95/95);
`bash scripts/scan-secrets.sh` OK.

Closure review of round 4 (`wf_1ddc8d2f-f50`; closure, fresh-eyes code and claims lenses, each blocking or minor finding
checked by a refuting verifier): all 31 final-review findings closed at `9496f26c6`; no blocking finding; 7 confirmed
minor items (a registry-first window `released` with a tx vs `verified` sent to manual review; missing tests for
manifest-role mix-ups and the attestation gate boundaries; ownership-claim and ledger/PR wording); 19 findings in all: 9
minor, of which 7 confirmed and 2 refuted (FE-2, FE-3), and 10 notes. It was the first separate review of the
coordinator follow-ups in `c641191a2`. Docs fixed by the coordinator in `98e75712d`.

Fix round 5 (`wf_63975b80-aa8`): worker `f7520cfa6` (the `released`-with-tx row is behind `verified` and no longer
behind `reviewed`, with a crash-recovery flow for `bound -> release(reverted)`; `compareWithRecord` decodes its entry
and checks the record state, `P13_RECORD_INVALID` otherwise; pins must also match a manifest GhostPay router or token
list once set, tested with a mocked manifest that also reaches the missing-chain branch; role-confusion tests and exact
`v`/`r`/`s` boundaries for the attestation gate through `canonicalSignatureForTest`; strict `opts` decoding in
`verifyInputAttestation`; P13 errors instead of foreign TypeErrors in the fee helpers and the registry factory).
Review: pass, 1 minor (spec table, fixed) and 3 notes; the reviewer ran 30 mutants, all killed. Fixer `cc5d43d4c`
(spec and JSDoc only; its trailer names its own model instead of the session trailer). Merged in `d3b6fb4b6` (spec
conflict resolved by hand). Package at `d3b6fb4b6`: typecheck 0, lint 0, `npm test` 26 node tests + 78 vitest files /
2178 tests pass, 0 skipped, coverage 99.6/97.62/100/99.96; scan-secrets OK; package map current; browser QA PASS.

Final claims check (`wf_23280603-183`, read-only at `dd8dc7891`, every minor finding checked by a refuting
verifier): 4 minor confirmed, 0 refuted, 1 note; no claims-rule violation and no code problem. CV-1 (closure-review
note count), CV-2 (spec section 6 named one two-write `manual-review` lag; `(bound, authorized)` is a second one) and
CV-3 (round-4 totals misplaced in the round-5 paragraph) fixed in `1d1b31cbb`, with a test that drives both two-write
lags through the real registry (adding `authorized` to the `bound` row or `reverted` to the `submitted` row fails
it). CV-4 (PR text said every fix was reviewed; the round-5 fixer commit `cc5d43d4c` was first reviewed by this
check, and the closure-review document items were fixed in `98e75712d`, not round 5) fixed in the PR body. CV-5:
scan-secrets and package-map logs were older than round 5; both reran clean at `dd8dc7891` and again after the
main merge.

Main merge `dbd8e709a` (origin/main `608fad6f8`, #888): `ACTIVE_WORK.md` keeps both entries, `DEVIATIONS.md` holds
P13-32 and P13-53 once each (the P13 number re-check that DEVIATIONS asks for after #888 is clean). At `dbd8e709a`:
typecheck 0, lint 0, `npm test` 83 node tests (main's #888 added the TFHE qualification tests) + 78 vitest files /
2178 tests pass, 0 skipped, coverage 99.6/97.62/100/99.96; package map current; scan-secrets OK; action pins OK.

Coordinator delta review (`wf_08573163-307`; merge, test/spec and claims lenses, `fable` alias reviewers, refuting
verifiers): the merge changes only the two resolved docs relative to both parents; TS-1 (minor): the new spec sentence
said no single registry write is `manual-review`, but a write that detects a conflict moves the entry to the
`manual-review` phase on purpose; spec and test comment qualified in `1a50d31fc` (verifier: real, resolved there).
The PR body's node test count (26 before the merge, 83 after) was corrected. Package with the new lag test: 83 node tests + 78
vitest files / 2180 tests pass, 0 skipped, coverage 99.6/97.62/100/99.96.

Integration lock: `automation/ghostpay-integration-lock` generation 81 (`codex-ghostpay-f483cf413900`, heartbeat
2026-12-04T07:10:54Z, expired 2026-12-04T08:40:54Z) was not touched or taken over. Main merges today (#895, #905,
#831, #888) were made by the repository owner's account. This PR will be merged only after the work is complete and CI is
green on the final head, under the owner's explicit instruction for this mission ("once completed and green merge
with main"), not under the lock.

Reported outside this mission's scope (P13 core owner): `strict.ts` `exactRecord` uses `key in out`, which consults
the prototype chain; settlement decoders do not depend on it (own-data `ownRecord`).

