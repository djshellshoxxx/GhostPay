# Other lanes: local qualification of main while hosted CI is blocked (2026-12-22)

Worker: Claude Code, session `session_01Tj2YcxuZG3pyFjLRpcZ7vh`, branch `claude/beautiful-euler-li21j2`, base `origin/main` `a9a42a25` (Merge PR #1069, Consolidation Batch 5). This note is updated on every push.

## Why
Hosted GitHub Actions jobs end in about 3 seconds with no step run: "The job was not started because recent account payments have failed or your spending limit needs to be increased." Batch 5 could not run Foundry, `forge`, `anvil` or `solc` in its VM (see `docs/ai/HANDOFF.md`), so the contract suites and every anvil-backed test were skipped or unrun. A skip is not a pass. This note records a local run of those lanes on `a9a42a25`.

## Done
- **#1062 merged** (`cc5edc6d`): `@ghostpay/address-safety` list bounds, blank, noncharacter and stacked-mark rejection. Follow-up still open, see below.
- **Foundry v1.8.5** (the version pinned in `.github/actions/setup-forge/action.yml`) installed from the GitHub release tarball into a scratch directory. `solc` 0.8.28 downloaded by `forge`.

| Check | Result on `a9a42a25` |
| --- | --- |
| `packages/contracts`: `forge build`, `forge test` | 36 suites, 492 passed, 0 failed, 0 skipped |
| `packages/contracts`: `forge fmt --check`, `bash scripts/check-natspec.sh` | both exit 0 |
| `packages/contracts`: `forge snapshot --check --no-match-test "testFuzz\|invariant"` | exit 0 (447 tests) |
| `packages/pool-contracts`: `forge test`, `forge fmt --check` | 12 suites, 86 passed; fmt exit 0 |
| `packages/payer-hiding-contracts`: `fetch-entrypoint.sh`, `forge test`, `forge fmt --check` | 7 suites, 109 passed; fmt exit 0 |
| `REQUIRE_ANVIL=1`: `packages/chain-adapters` | 37 files, 780 passed, 0 skipped |
| `REQUIRE_ANVIL=1`: `packages/policy-scheme` | 9 files, 118 passed |
| `REQUIRE_ANVIL=1`: `packages/light-indexer` | 12 files, 92 passed |
| `REQUIRE_ANVIL=1`: `npm test -w apps/web` (coverage run, then no-coverage run) | 469 of 470 files passed, 1 file skipped (not identified); 6398 tests passed, 1 expected fail, 1 skipped; no-coverage run 11 files, 35 passed; exit 0 |
| `REQUIRE_ANVIL=1 node --test scripts/recovery/*.test.mjs` | 50 passed, 0 failed, 0 skipped |
| `npm test` for the other 67 workspaces, with `REQUIRE_ANVIL=1` set for all of them (stricter than CI) | 875 files passed, 2 failed, 10 skipped; 15,961 tests passed, 2 failed, 85 skipped |
| The 2 failures rerun the way CI runs them (no `REQUIRE_ANVIL`) | `external-pools-privacypools` 76 passed, 4 skipped; `external-pools-railgun` 28 passed, 1 skipped; exit 0 |

## The 2 failures and the 5 skips behind them
Both failures are `src/anvil.integration.test.ts` in `packages/external-pools-privacypools` (needs real contracts and circuits) and `packages/external-pools-railgun` (needs the RAILGUN contracts). Each throws "REQUIRE_ANVIL=1 but contracts, circuits or anvil are missing" because those artifacts are not built in this VM. CI sets `REQUIRE_ANVIL=1` only for `apps/web`, `chain-adapters`, `policy-scheme` and `light-indexer`, so there those tests skip. **Five tests are therefore unverified here**: they stay unrun until the contracts and circuits are built. Both products are on hold (`OWNER_SCOPE_20261215_PPV2_HOLD.md`, #1013 evaluation), so this is outside the beta scope; it is not a defect found in code.

## In progress
Nothing running.

## Not run
- `scripts/qualify-lean.sh` two-build check (needs npm 10.9.x; this VM has a newer npm).
- Playwright browser suites (Batch 5 ran 47 lean Chromium cases).
- `packages/confidential-contracts` is in the rest run only as a workspace test; it is a canceled/frozen product.
- Hosted CI, CodeQL, Mythril and Claude Approvals.

## Traps found
- **Stale `dist` gives false reds.** After `main` moved, `scripts/recovery` failed one case (`api.isUnsupportedStealthExportVersion is not a function`) because `packages/*/dist` still held the previous build. `npm run build:libs` on the current head fixed it: 50/50. Rebuild libraries after every `main` change before trusting a dependent suite.
- **`SOLC_BIN` path.** CI uses `$HOME/.svm/0.8.28/solc-0.8.28`. In this VM `forge` stored it at `/root/.local/share/svm/0.8.28/solc-0.8.28`. A wrong path made `chain-adapters` fail its `REQUIRE_ANVIL=1` guard (environment, not code).

## Open owner questions

> **Superseded 2026-12-30.** Both questions are closed on `main`; the text below is the 2026-12-22 record. Hosted
> Actions runs again (`CI` succeeded on `8b0e0c46`). The web view marks noncharacters, U+2800 and, since `85f7acce`,
> Latin mixed with Armenian, Cherokee, Coptic or Lisu. More than four stacked marks is flagged but not marked, by
> design (`packages/address-safety/DEVIATIONS.md` item 8, which lists what is still open).

1. Hosted Actions billing or spending limit (blocks every job, including #1061 and any new PR).
2. `apps/web/src/lib/displayText.ts` keeps its own script list and hostile-character class. The three new `address-safety` rejections (noncharacter, U+2800, more than four stacked marks) therefore only flag a line in the web view and are not shown as visible `U+XXXX` markers. Latin mixed with Armenian, Cherokee, Coptic or Lisu is unmarked in both places (`packages/address-safety/DEVIATIONS.md` items 8 and 8a). Needs a web-owner decision.

## Next unblocked
- If the owner wants the 5 skipped external-pools tests proven, build their contracts and circuits and run both workspaces with `REQUIRE_ANVIL=1`.
- Rerun this table after the next `main` change; rebuild libraries first.
- Remaining free core lanes by open-PR file map (2026-12-21): `ux-export`, `metadata-timing-policy`, `ux-guide`, `hops`. All four are unwired from `apps/web`, so expect low user impact.
