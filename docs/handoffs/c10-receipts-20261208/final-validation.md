# C10 final validation and coordinator handoff

Date: 2026-12-08 Pacific. Production candidate: `97e9bf6b9ffcb04b9d33307aa46729ba840dec2e`.
Target main: `ed1f19d13cb45c31cc42dff7f79a1c326bfa1cb3`, included in the candidate's ancestry.

**Disposition: scoped repairs and engineering qualification are complete. Full C10 qualification and main integration remain held.**
The original 75–85% estimate was not a measured baseline. The final audit supports 13 of 18 functional groups, with five
partial groups; four of seven qualification gate groups pass. These ratios measure this explicit checklist, not code volume.

## Final engineering results

| Suite | Passed | Failed | Skipped | Source/evidence |
| --- | ---: | ---: | ---: | --- |
| Complete invoice-schema package, coverage enabled | 880 | 0 | 0 | 19 files, 426.45 seconds; `schema-final-full.txt` |
| Complete unsigned receipt package, coverage enabled | 184 | 0 | 0 | 10 files, 7.95 seconds; unchanged source blobs in `unsigned-qualification.md` |
| Production web consumers | 182 | 0 | 0 | 11 files; `web-final.txt` and `web-final-panel.txt` |
| **Distinct library/component tests** | **1,246** | **0** | **0** | Focused repeats and independent reruns are excluded |
| Native full/lean distinct engine/profile cases | 22 | 2 | 0 | Firefox 12/12; WebKit 10 passed and two unchanged CSP failures |
| Supplemental final-source full native rerun | 8 | 0 | 0 | Repeated affected cases, excluded from distinct coverage |

The final schema command started at commit `6740650dc0f428e2b72bc2fb34ccd39fcd1a28e8`. Its package source and tests stayed
unchanged throughout execution; subsequent commits added browser evidence only. Signed codec blob:
`7e3a2d345662c9a7bb97654252e0f72cca1cc1b5`. Unsigned verifier blob:
`5fa563d7fa667d2e4fb69f037ca5255611db9b21`. Machine-readable results and hashes are in `engineering-results.json`.

Schema coverage is 97.97% statements, 97.60% branches, 100% functions and 99.34% lines. The signed receipt module itself
is 97.76/97.67/100/98.97%. Unsigned package coverage is 99.76/98.32/98.14/99.69%. Existing thresholds are unchanged.
Both affected packages passed typecheck, lint and build. Final full and lean web builds/typechecks and bundle scans passed;
the scans covered 21 and 19 files. New browser test/config typed lint, secret scanning and diff whitespace checks passed.

### Executed commands and reproduction

```sh
# Repository root; final complete signed package run.
npm run test --workspace packages/invoice-schema -- --maxWorkers=1 --reporter=dot
npm run typecheck --workspace packages/invoice-schema
npm run lint --workspace packages/invoice-schema
npm run build --workspace packages/invoice-schema

# packages/ux-receipts; complete recorded unsigned package run.
npx vitest run --coverage --silent=false --reporter=verbose

# Repository root; focused final signed regressions and independent review selection.
npm exec -w packages/invoice-schema -- vitest run src/receipts.test.ts src/receipts.c10-boundary.test.ts --maxWorkers=1 --reporter=dot
npm exec -w packages/invoice-schema -- vitest run src/receipts.c10-boundary.test.ts --reporter=dot
bash scripts/scan-secrets.sh
git diff --check
```

Exact web selection commands are preserved in `engineering-results.json`. The first run matched seven files and passed
167 tests; four unmatched filename filters were not counted. The other four actual ReceiptPanel suites were then run
explicitly and passed 15 tests. Build, browser, bundle-scan and lint commands are preserved in `browser-quality.txt` and
`browser-qualification.md`. The complete browser selections retain their original failures.

Retained text logs omit trailing spaces and terminal blank lines so the complete PR passes whitespace checks. No
substantive output line was removed. Original and retained SHA-256 values are mapped in `evidence-normalization.json`;
hashes identifying raw `*.log` execution outputs in earlier reports keep their original meaning.

## Generated and repeated workloads

- Ordinary signed receipts: 100,000 generated cases in ten 10,000-case campaigns, seeds `12610001` through `12610010`.
- Separate unsigned utility: 10,000 generated cases, seed `202375169`; 9,155 exact chain/hash-only queries and 845 invalid
  digests rejected before lookup. No generated counterexample remained in either qualified campaign.
- Ordinary signed stress: 2,500 import/bind/verify/export cycles, 10,000 verification operations. Eight real synthetic
  fixture signatures and their preparation exports are excluded from that operation count.
- Unsigned stress: 10,000 real-digest import/export verification operations at concurrency 1, 2, 5, 10 and 25. Maximum
  outstanding calls: 25; pending at completion: zero. Confirmed corroboration, unconfirmed, not-found and unavailable
  outcomes each occurred 2,500 times. Replies were reordered within batches.

The qualified workload totals are **110,000 generated cases and 20,000 stress verification operations**. Repeated runs
and inherited unrelated campaigns are not added as unique C10 coverage. All fixtures are synthetic. No signing was
invoked by verification fuzzing, and the measured campaigns made zero fetch calls. The unsigned confirmed status is
adapter corroboration only; it neither authenticates a seller nor credits an invoice.

Final signed stress took 29,347 ms. Heap started at 19,429,168 bytes, ended at 22,037,560, and peaked at 34,919,896.
RSS started at 76,058,624 bytes, ended at 96,903,168, and peaked at 97,628,160. Unsigned stress took 2,760 ms; its complete
memory samples are retained in the JSON and unsigned report. These are bounded process measurements without forced
garbage collection, not a long-duration leak proof or a claim of 10,000 native account/session changes.

## Review and historical failures

Fresh independent review is complete for both changed modules and traced production callers. It identified the final
reflection diagnostic defect, reproduced it before repair, reviewed the correction and independently passed all 27
boundary tests. No concrete defect remained in the changed APIs. The existing archive admission finding remains owned
by #873 and is not waived. Details: `final-review.md`.

Regression logs intentionally retain the original failures. A full package run begun before the last review repair ended
with 878 passed and the two new diagnostic regressions failed while files were changing. It is preserved as
`schema-review-transition.txt` and is excluded from final qualification. The stable-source 880/880 run above supersedes
it. Earlier failed setup attempts and unsupported browsers are also not counted as successful execution.

## Native QA limits

Actual Firefox and WebKit sign/download/import workflows passed in both profiles. Correctly signed wrong invoice,
chain, asset, amount and signer inputs were refused. Repeated import, delayed invoice/trust changes, local URL parsing,
unavailable RPC, keyboard activation and a 390-by-844 receipt region were checked. The generation case checks recipient
and hash against staged transfer facts; import-negative tests do not supply independent expected recipient/hash facts.

Both WebKit failures are the existing broader zero-CSP-events assertion. A minimal page reproduces an inline-style event
when creating a native select without GhostPay, React or axe; the gate remains failed. Chromium and mobile Chromium
remain unverified after the pinned official engine download returned HTTP 403. Their 24 collected cases across both
profiles are not Playwright skips or passing tests. Axe recorded no violations in 26 observed states, but one rule remained
incomplete throughout; later WebKit states and native assistive technology remain unverified.

## Integration handoff

1. The #873 owner must verify and store the same detached receipt snapshot. Exact head
   `080d22b35e15aa3593f420cbdf7b698b538533dc` still verifies the original argument before copying it. Its backup-import
   verification fixes a separate path and should be preserved.
2. The authorized coordinator must compose #796, #873, #885 and #886. Requalify exact amount/recipient, late/expired
   invoices, durable duplicates/recovery, invalid archive admission and account/session isolation on that composition.
3. The #587 owner should align the guide with verified canonical block timestamps. Observation time is not payment time.
4. Execute pinned Chromium full/lean QA in an available runner. Resolve the WebKit CSP gate through the authorized
   engine/test process without silently removing or weakening the assertion. Repeat affected dependency browser cases.
5. Require all exact-head hosted checks and integration authority before merging. The pre-handoff CI snapshot remains
   queued/skipped/neutral, not qualified. The final PR comment records the final published head's check status.

Main was rechecked unchanged, the PR was mechanically mergeable, and the requested ownership inventories overlap
only at additive `ACTIVE_WORK.md`. The integration lock remains held by `codex-ghostpay-f483cf413900`, generation 81.
Its expiry does not authorize takeover. **PR #898 stays draft and unmerged.** No fee/archive/wallet/P12 owner code,
deployment, release, chain scope or stopped product was changed. Non-custodial client-side static testnet architecture
and fail-closed settlement semantics remain intact.
