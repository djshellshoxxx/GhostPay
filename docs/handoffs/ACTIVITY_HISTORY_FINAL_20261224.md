# Activity history: state at 2026-12-24 (GP-ACTIVITY-HISTORY-FINAL)

Branch `claude/vibrant-bardeen-mn6l4l`, merged with `origin/main` `7c72d5dab` on 2026-12-24. PR #957 (a docs-only record of this work) was closed by the owner as superseded; no PR is open for the code below.

## What exists

`apps/web/src/lib/activity/` is a dormant, pure presentation layer. Nothing imports it. No existing component, route, locale file, package, workflow or contract was edited. See its `README.md` for the contract and `MUTATIONS.md` for the mutation record.

- Row model for incoming payments (`ReconciliationRecord`) and outgoing wallet requests (`WalletAttempt` + optional `AttemptResolution`), validated against the sources' own validators.
- Bigint-only exact amounts, a truthful lossy flag on the short form, a masked display that holds no digit, untrusted symbols made visible.
- A read-only status mapping onto nine codes. `finalized` is produced only from an explicit verified-finality input, which no current source supplies.
- Deterministic filter, sort and search; counts for rows a filter cannot place; truncation reported; malformed queries refused visibly.
- Account isolation for late asynchronous results: stale generation and scope mismatch rejected, accepted snapshots are an own frozen deep copy.

## Evidence (run by the lead on the exact head, current main dependencies)

| Check | Result |
|---|---|
| `tsc --noEmit` (apps/web) | pass |
| `eslint src/lib/activity` | pass |
| Unit tests, `src/lib/activity` | 708 passed, 8 files |
| Fuzz + stress (`vitest.nocov.config.ts`) | 9 passed; about 41,000 fuzz cases, 10,000-row stress run |
| Coverage of `src/lib/activity/**/*.ts` | 100% statements, branches, functions, lines |
| Mutation run | 23 mutants, all killed (one needed a test added first; see `MUTATIONS.md`) |
| `node scripts/agent/affected.mjs --run --checks typecheck,lint,test` (apps/web, head `32a34564f`) | exit 0: typecheck and lint (src and e2e) pass; 478 test files, 7075 tests passed (1 expected fail, 53 skipped); global coverage 94.14% statements, 91.25% branches, 96.33% functions, 97.66% lines (thresholds 90/85/90/90); nocov suite 44 passed |
| `bash scripts/scan-secrets.sh` | OK: no committed env files or key material |
| Independent review (Opus, read-only) | 11 findings, all addressed with regression tests; see below |

Review findings and disposition: F1 validators looser than the source (fixed: case-strict, couplings, id recomputation, key and prototype checks); F2 snapshot kept the producer's array and read accessors once (fixed: deep frozen copy, row-shape guard); F3 Proxy or subclass finality set (fixed: copied with the intrinsic iterator); F4 sort tie-break incomplete (fixed: full-content canonical tie-break); F5 second-granularity sort (fixed: milliseconds; ranges take integer seconds); F6 unusable block time silently replaced by the device clock (fixed: `unknown`); F7 unverified scans shared a code with verified ones (fixed: new `unverified` status); F8 exclusion counters over-claimed (fixed: counted only when that limitation alone excludes the row); F9 unknown filter values returned "no matches" (fixed: `invalid-query`); F10 inherited `state` read (fixed: own properties only); F11 masking failed open on truthy non-booleans, compatibility-form symbols unflagged (fixed).

## Not done, not verified, or blocked

- No UI. There is no `ActivityHistory` component, no wiring into any view, no i18n strings. Mobile layout, accessibility and keyboard behaviour are therefore untested.
- No browser qualification. Chromium, Chrome, Firefox, WebKit, Tor Browser and mobile viewports were NOT run; Playwright browsers were not installable in the worker environments. Nothing here claims they pass. The layer is not in any page yet, so there is nothing for a browser to load.
- No export. The repo has no history export, and a ledger export borders the stopped merchant-ledger product, so it was left out and not enabled. If an export is wanted it needs an owner decision on scope and format.
- Outgoing rows have no amount, fee, recipient or block time because the attempt journal does not record them. Showing them needs a journal change, which is outside this scope and touches wallet-attempt code owned elsewhere. Until then the layer says "not recorded" and never shows zero.
- The status mapping is a presentation mapping, not an approved lifecycle. `TransactionPhase` `failed` has no producer found in a quick search; whether it can mean "before broadcast" was not confirmed.
- Context7 was unreachable for most of the session and answered one vitest documentation query late; no other library documentation was consulted.
- Fuzz and stress use fixed seeds; other seeds were not swept.
- Hosted CI has not run on this branch (no PR is open), and the Playwright e2e suite was not run. The local `affected.mjs` run below is a fast path, not a replacement for CI.

## Team B (consolidation)

Nothing was merged, closed, rebased or deleted by this work. The classification made on 2026-12-10 was superseded by `docs/beta/dispositions/pull-requests.jsonl` and removed from this branch rather than kept as a competing ledger. Two items remain for the owner: #770 was qualified locally by a worker (reported, not independently verified: no conflicts, typecheck, lint, unit tests and secret scan passed, e2e not run) but hosted CI never ran on the merged tree and it overlaps #906, so it was not merged; and 243 remote branches were ancestors of main on 2026-12-10 (cleanup candidates only, not re-checked since, nothing deleted).

## Owner decisions needed

1. Open a new draft PR for this branch, or leave it as a kept branch. The harness forbids reopening or replacing #957 without a request.
2. Whether a presentational `ActivityHistory` component should follow, given the 2026-12-15 scope (protocol-independent work may continue dormant).
3. Whether the journal should record amount and fee for outgoing attempts (needed for a complete history), and whether any export is in scope.
