# GP-RAILGUN-01 remediation round 1 (R1) — shared brief

Read MISSION.md (same folder) first; all its rules hold. This file adds remediation rules.

## Inputs
- Integration head: `0bec6764` on `nodata/quirky-franklin-vz6apa` (/home/user/ghostpay). Do not touch /home/user/ghostpay.
- W6 independent review findings, split per work package (full text, scenario, evidence, remediation, verifier verdict):
  `/tmp/claude-0/s/075276588083/scratchpad/w6/wp-{A,B,C,D,E,F}.json`. Verdict CONFIRMED/PLAUSIBLE both need action
  (fix, or a documented, tested reason it is not fixed). Verifier severity overrides finder severity.
- W6 PoC files (read-only reference): `/tmp/claude-0/s/075276588083/scratchpad/w6/*.poc.test.ts`, `*.mjs`.
- Extra findings from other workers are listed below under "Extra".

## Principles
1. Fail closed. When a fix needs an owner decision, implement the conservative default (refuse / block / disclose),
   record the decision in the package DEVIATIONS.md (`R1-<id>` entries) and in your report under OWNER DECISIONS.
2. TDD: for every finding first write a failing regression test that reproduces it (negative case), then fix.
   Name tests with the finding id, e.g. `it('W6-03: foreign reverted receipt is not attributed to the intent')`.
3. Do not fake independence or guarantees. If a finding cannot be fixed within the mission restrictions
   (no custom EC arithmetic or crypto primitives, no GhostPay backend/relayer, no new contracts), keep or add the
   disclosure, add a test that pins the current behaviour, and mark it `ACCEPTED-RESIDUAL (owner decision)`.
4. Keep RAILGUN disabled by default. Mainnet refused everywhere. Synthetic assets only. No network sends.
5. Coverage thresholds 95/90/95/95 must still pass. Existing tests must not be weakened or deleted; adjust only
   when the behaviour change is the fix, and say so in the report.
6. Public API changes: additive where possible. Breaking changes only inside the dormant packages
   (`@ghostpay/settlement-provider`, `@ghostpay/settlement-railgun`) and only when the fix needs it; list them.
7. No new dependencies. Use what is already in the package (viem, poseidon-lite, @scure/base) or Node/Web APIs.
8. Commits: you MAY commit, locally only, on your own fix branch in your own worktree, narrowly scoped, with
   trailers:
   `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>` and
   `Claude-Session: https://claude.ai/code/session_01KtKj8iJxnX72qfAtVDbcF4`.
   Never push, never force, never touch another worktree or branch.
9. Checks before reporting (in your worktree): `npm run build`, `typecheck`, `lint`, `test` (with coverage) for
   each package you touched and for `@ghostpay/settlement-railgun` if you touched settlement-provider;
   `node scripts/agent/package-map.mjs --check`; `bash scripts/scan-secrets.sh`; `bash scripts/check-tx-origin.sh`.
   Report exact counts. A skip is not a pass.

## Work packages and ownership (exclusive)
- **A** `packages/settlement-provider/**` — branch `nodata/quirky-franklin-vz6apa-fix-a`, worktree `/home/user/wt/fix-a`.
- **B** `packages/settlement-railgun/**` except `src/recovery/**` and `src/ui-model*` — branch `...-fix-b`,
  worktree `/home/user/wt/fix-b`, created from fix-a HEAD.
- **C** `packages/settlement-railgun/src/recovery/**` — branch `...-fix-c`, worktree `/home/user/wt/fix-c`,
  created from fix-a HEAD.
- **D** `tools/railgun-qualification/**` (round 2, after A/B/C merge).
- **F** `packages/settlement-railgun/src/ui-model*`, `apps/web/src/features/future/railgun-settlement/**` (round 2).
- **E** docs (coordinator).

B and C run in parallel. Contract between them:
- C keeps every existing export of `src/recovery/index.ts` source-compatible (additive optional params/fields only).
  B may import from `./recovery/index.js` but only names that exist at fix-a HEAD or that C's brief says it adds.
- C adds (B may rely on these names; if C cannot add one, C reports it and B's call site must compile against
  fix-a HEAD anyway — B guards with feature detection only if needed; prefer B passing values in):
  none required. B wires the spend gate using the existing recovery exports at fix-a HEAD.
- Finality: B adds `minConfirmations` to `RailgunDeployment` (deployment.ts). C's restore must accept the minimum
  confirmations as a parameter (it already has one) — B passes the deployment value; C must not hardcode a
  different default for public chains without a parameter.

## Decisions fixed for this round (conservative defaults; all are owner-ratifiable)
- POI (W1c D1, W6-05): the adapter cannot independently verify POI without trusting the wallet engine (blinded
  commitments derive from engine-held note data). Do: factory re-runs `validateDeployment` (D1b); `validateDeployment`
  requires `poiRequired: true` on chain 1 and 11155111; pin the accepted POI list keys in the deployment and refuse if
  the port reports other/missing lists or stale status. Residual (port lies about buckets) = ACCEPTED-RESIDUAL,
  disclosed in guarantees ("POI status is asserted by the local wallet engine"); W1c todo test stays todo.
- Wallet pin (W6-CRYPTO-02, RG-REC-03): provider options require the expected 0zk address (or the recovery
  fingerprint); every authorize compares; mismatch → ENGINE_MISMATCH.
- Verifier KAT (W6-CRYPTO-03): factory runs a known-answer test of the injected verifier with the committed
  `fixtures/anvil-capture.json` (true for the honest case, false for one public signal +1); refuse construction otherwise.
- Tx binding (W6-03): `ChainReader.getTransaction` added; a receipt is attributed to an intent only if
  `to == proxy` and keccak(input) equals the journal's recorded tx digest; otherwise not attributed (needs-scan),
  never 'failed'.
- Abandon (W6-04, W1c INFO): settlement-provider adds an evidence-gated way out of `submitted`
  (e.g. `submitted → abandoned` only with reconciliation evidence: tx not found at ≥ finality depth AND, for spends,
  all nullifiers unspent). Late inclusion after abandon must still be detectable by reconcile (record keeps
  everSubmitted; define how). Residual: an unbroadcast signed tx has no deadline; disclose.
- Quote binding (W6-08): authorize must receive the reviewed quote (or its digest); re-quote differing in any fee
  term, amount or expiry beyond the reviewed one → refuse before the journal write (new code `QUOTE_CHANGED` in A
  if no suitable code exists).
- Finality (W6-10): one pinned `minConfirmations` per deployment used by reconcile and restore (public chains 12,
  31337 may be 1); reverted receipts final only at the same depth.
- Consent/activation before any external contact (W6-02).
- Delivery semantics (W6-CRYPTO-01): 'confirmed' means included at finality, not delivered; guarantees/README say
  so; memo must be empty; annotationData bounded to what the pinned SDK produces (verify from fixture + engine
  source in the harness node_modules, cite file:line).
- Fees (W6-CRYPTO-04): disclosure labelled as of block N with the governance caveat (fee may change before
  inclusion, upstream cap 50%); reconcile compares the on-chain event fee/amount with the disclosure and reports a
  discrepancy flag.
- Approval record (W6-07, W6S-10): add issuedAt + deployment digest binding + max validity from issuedAt + deployment
  status enforcement; authentication: injectable approval verifier, REQUIRED on chains other than 31337 (fail
  closed); key/scheme = owner decision.

## Extra (non-W6) findings
- W1c D1 (POI trusts port), D1b (factory does not re-validate deployment) → B.
- W1c D2 (creation block between first and last activity undetected; inventory has no first-activity block) → C.
- W1c D3 (restore confirms a deposit from any successful receipt) → C (restore) and B (provider.reconcile deposit).
- W1c INFO: authorized-but-never-sent deposit stays submitted forever → A+B (abandon); adapter bounds gas only from
  above → B (require port gas ≥ simulation estimate); adapter does not check token decimals on chain → B
  (verifyDeployment reads decimals()).
- W3: conformance suite uses one recipient for every op → A (per-operation recipients); guarantees() takes no chain
  id → A (additive optional param) ; no 'unavailable' error code → A (additive) ; canonicalAddress refuses the zero
  address with ASSET_INVALID (wrong code for a recipient) → A.
- W5: settlement-provider detectRuntime false positive under CSP (reports webassembly true while instantiation is
  blocked) → A (async probe: compile+instantiate a minimal module; optional blob-worker probe; keep sync API).
- W5: proving hangs forever when worker-src blocks blob: → B (per-port-call watchdog timeout with abort; journal
  failed; error code from A if needed).

## Report format
Same caveman format as MISSION.md, plus a table `ID | STATUS (FIXED / ACCEPTED-RESIDUAL / NOT-REPRODUCED) | TEST | NOTE`
covering every finding id in your wp file and every Extra item assigned to you. Include commit hashes.
