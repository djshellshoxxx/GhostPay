# GP-RAILGUN-01 remediation round 2 (R2) — shared brief

Read MISSION.md and REMEDIATION.md (same folder) first. All their rules and principles hold unchanged
(fail closed, TDD red-first with finding ids in test names, no weakened/deleted tests unless the behaviour change is
the fix and you say so, no new dependencies, no custom crypto, local commits only with the two trailers, never push).

## Inputs
- Integration head: `b6de12eb` on `nodata/quirky-franklin-vz6apa` (R1 merged; CI green on 6867d3e1, same code).
- W6 pass 2 results (independent review of R1): `/tmp/claude-0/s/075276588083/scratchpad/w6b/w6b-result.json`;
  per work package: `w6b/wp2-{AB2,C2,F2,D2,OWNER}.json` (each entry has scenario, evidence, remediation and the
  adversarial verifier verdict; verifier severity wins). PoC tests from pass 2 live under `w6b/<lens>/` and
  `w6b/verify-*/` (read-only reference; reuse their scenarios as red tests).
- Docs-worker items: `/tmp/claude-0/s/075276588083/scratchpad/r2-items-from-docs.md`.
- R1 reports: `/tmp/claude-0/s/075276588083/scratchpad/reports/r1-*.md`, `r1b-*.md`.

## Work packages (exclusive ownership)
- **AB2** — `packages/settlement-provider/**` and `packages/settlement-railgun/**` EXCEPT `src/recovery/**` and
  `src/ui-model*`. Worktree `/home/user/wt/ab2`, branch `nodata/quirky-franklin-vz6apa-ab2`.
  Findings: wp2-AB2.json + docs items 1-4 (+ item 7 wording if touched).
- **C2** — `packages/settlement-railgun/src/recovery/**`. Worktree `/home/user/wt/c2`, branch `...-c2`.
  Findings: wp2-C2.json + docs item 6. Keep existing exports source-compatible (additive only) — AB2 runs in parallel
  and imports recovery exports as they exist at b6de12eb.
- **F2** (after AB2+C2 integrate) — `src/ui-model*`, `apps/web/src/features/future/railgun-settlement/**`, plus a new
  section in `packages/settlement-railgun/DEVIATIONS.md` for the R1-F-* / R2-F-* UI decisions (docs item 5).
- **D2** (after AB2+C2 integrate) — `tools/railgun-qualification/**`.
- **OWNER** items are owner decisions or files outside our ownership; nobody edits them (coordinator documents).

## Shared decisions for R2 (conservative; owner-ratifiable)
- Sealed journal payloads (REG-04/04b): every journal state or version change that keeps a payload must re-seal it
  for the new (intentDigest, version, state), or the seal context must stop binding fields that legal journal moves
  change. Pick the option that keeps RG-INFO-01's protection (a payload moved to another record must not open) and
  never leaves an unreadable record. Records that are already unreadable must fail closed with a recovery path, not brick.
- Retry exclusivity (REG-02): key on canonical identities (decoded 0zk master public key + viewing key, canonical
  token address, amount, chain) — never on raw strings or the submission mode.
- No dead ends (REG-03, REG-08, REG-08b, REG-2, REG-5, REG-1): every blocking state must have an explicit,
  evidence-gated or user-acknowledged exit that cannot create a double spend or double payment; when chain evidence is
  out of reach (log window, spam), refuse to *infer* but offer the acknowledged path with the residual disclosed.
- Bounded scans: log searches must be bounded and must not throw on dense ranges; split adaptively or stop with a
  typed "evidence unavailable" result instead.
- One read of untrusted or caller objects (REG-01, FV2-02, REG-07): snapshot inputs and options once; use only the
  snapshot afterwards.

## Report
Same caveman format, plus `ID | STATUS | TEST | NOTE` for every entry of your wp2 file and docs item assigned to you,
with commit hashes. End with "API CHANGES" (exact signatures) for the next stage.
