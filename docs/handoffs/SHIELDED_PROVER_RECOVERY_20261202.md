# Shielded browser proving and encrypted recovery: donor reconciliation

Date: 2026-12-02. Vehicle: draft #816, existing branch `finish/shielded-source-review-20261201`.
Experimental and **gated**: no application route or control, no activation, no release claim. No contract, circuit,
chain, deployment, dependency or workflow change. Not merged to main; the lead integrates.

## Identities

| Item | SHA |
| --- | --- |
| #816 start head | `53682bf34a0da7c3caaba217d8bd701659b9ddf0` (merge base with main `0934ea09`) |
| Main at intake | `b462329e` |
| #817 `fix/pool-spent-change-index-20261201` | `0607a4255246ea8dbbb4dd5b5cdeaf6e5fe8f963` |
| #808 `fix/pool-withdrawal-note-scope-20261130` | `f750e2a2c8a5be503f76609f89dcf4166ac14cf0` |
| #802 `fix/pool-note-store-validation-20261129` | `18c88e4c80916b820db1cb2281a48eaa37e24058` |
| #803 `test/pool-browser-fixture-preflight-20261129` | `5e416d1eb9eaa3a465811369644def6db8c4ed0b` |
| #805 `test/pool-combined-browser-qualification-20261129` | `9fa8fbbe89b0108a2d26092ac24450e70c75bef9` |

#816 is a squashed consolidation (`a929bb52`), so `git cherry` shows every donor commit as absent. Containment was
decided by blob comparison and semantic diff, not by patch IDs.

## Donor dispositions

| Donor | Disposition | Evidence |
| --- | --- | --- |
| #817 | **Carried** by `--no-ff` merge `34c30bf0` | Direct one-commit child of `53682bf3`; its guard was absent from #816. Merged cleanly. |
| #808 | **Already contained**; merged `93d6dc73` for ancestry | Not an ancestor of #816 or #805. Its four source paths (`flows.ts`, `flows.test.ts`, `recover.ts`, `recover.seed-scope.test.ts`) were byte-identical to `53682bf3`. Flows conflicts were resolved to the #817 side, a strict superset; packages unchanged by the merge. |
| #802 | **Already contained**; merged `8de0d42f` for ancestry | An ancestor of #805. `store.ts` and `store.test.ts` were byte-identical in #816. #816's two pool-note-recovery e2e paths are a pure-addition superset (independent legacy v1 vector); add/add conflicts resolved to that side. `ACTIVE_WORK.md` was resolved as a union (additions only). |
| #803 | **Not carried**: carrier-only harness, deliberately excluded | An ancestor of #805. It adds `pool-circuits/scripts/browser-proof-fixtures{,.test}.mjs` and changes the `pool-circuits` test script. Its only consumer is #805's real-browser runner, which #816 excluded with the other ten carrier-only paths. Nothing in #816 uses it. |
| #805 | **Source contained; harness superseded as vehicle** | All 25 runtime, test and e2e paths in #816 are blob-identical to `9fa8fbbe`. Of the 14 paths that differ, the carrier-only ones are the disposable qualification workflow and the `pool-circuits` runners and fixtures (including #803). The rest are docs. They stay on #805. |

## Changes added here

- `f3ca470a` **fix(pool-sdk): bound note and seed backup import, keep export parity.**
  - `openNotes` now refuses:
    - envelopes over 32 MiB,
    - IVs that are not 12 bytes,
    - more than 65,536 records.
  - `importSeedEncrypted` refuses:
    - envelopes over 4096 characters,
    - salts that are not 16 bytes and IVs that are not 12 bytes. Both are checked before scrypt.
    - seeds over 1024 bytes.
  - These limits match every existing v1 export; the format is unchanged.
  - Sole-copy defect fixed: `sealNotes` previously sealed any record, so one invalid record made the whole store unopenable. It now validates every record before deriving a key or drawing randomness. Export also refuses seeds that import would reject.
- `320c1eb4` **fix(pool-sdk): refuse a change index that already holds a deposit.**
  - The deposit's public precommitment shows that the index is taken. A change note there would share that note's nullifier, so one spend burns the other.
  - Found by the seeded pass: seeds `0x5eed0001` and `0x0c0ffee5` fail without the guard.
- `0768ead4` **test(pool): seeded adversarial pass.**
  - pool-sdk: 8 seeds over an independent lineage model and note-store mutations.
  - pool-prover: 5 seeds × 40 fake-clock races of abort, reply, crash and deadline.
  - The seeds are kept as regressions.
- `packages/pool-sdk/DEVIATIONS.md` items 12 and 13 describe these changes.

Regression-first check: with the pre-fix `store.ts` and `flows.ts` restored, the new tests failed 31 cases. With the fixes, they pass.

## Commands and results

Environment: Windows 10, Node 26.13.1 (CI uses Node 22), with low RAM; the owner's pacing rule was observed with one
15-minute pause.

**Blocker:** `npm ci --ignore-scripts` **failed with ENOSPC**. Drive C: had 0 GB free. I removed my partial
`node_modules`, which freed about 1 GB. Tests then used the main checkout's root `node_modules`:

- Its `package-lock.json` blob `79bcabf3` is identical to this head's.
- The exact pins were verified: vitest 5.0.5, viem 2.57.13, snarkjs 0.7.6, @noble/hashes 2.4.0, typescript 5.9.3, eslint 10.15.0, fast-check 4.10.2, @playwright/test 1.64.1.
- Uncommitted local junctions pointed `@ghostpay/{secret-box,core-crypto,pool-sdk,pool-prover}` at this worktree.
- **`npm run build:libs` was not run.** Only those four libraries were built, with `tsc -p tsconfig.build.json`.

| Check | Result |
| --- | --- |
| pool-sdk `vitest run --coverage` | **213/213 passed**. Coverage 99.38 / 97.55 / 99.18 / 100; gates are 95 / 90 / 95 / 95. |
| pool-prover `vitest run --coverage` | **159 passed, 1 failed**: `defaultLoader > reads files, file urls and loopback http`. The test passes a Windows `C:\` temp path, which the loader parses as a `c:` URL. The same test exists unchanged on main, so the failure is Windows-only and pre-existing. The new race file passed. The coverage summary was not emitted because of the failure. |
| pool-sdk and pool-prover `tsc --noEmit` | Passed |
| pool-sdk and pool-prover `tsc -p tsconfig.build.json` | Passed |
| pool-sdk and pool-prover eslint | Passed |
| Playwright Chromium: `pool-note-recovery.spec.ts` and `pool-prover-worker.spec.ts` | **4/4 passed**. Ran with a temporary, uncommitted config limited to these specs and no app webServer. They include the fixed legacy v1 archive restore under the stricter salt/IV bounds. |
| `bash scripts/scan-secrets.sh` | Passed |
| `git diff --check 53682bf3 HEAD` | Passed |
| Lean exclusion | Source check only. `verify-pages-site.mjs` `EXCLUDED_MODULE` and `localBuildProfile.mjs` both match `pool-[^/]+`. No `apps/web/src`, HTML, Vite config, web `package.json` or `scripts/pages` file references the pool packages or fixtures. **No Pages artifact was built.** |

**Skipped:**

- Full `npm ci` and `build:libs`, because of ENOSPC.
- Repository-wide typecheck, lint and build.
- The `apps/web` typecheck.
- Firefox and WebKit.
- Emitted lean/Pages artifact verification.
- Real-proof and local-chain qualification. The only evidence for those is #805 run 46614449286 at the carrier.
- `pool-circuits` and `forge` tests.

All of these must come from hosted CI on the pushed head.

**Main baseline (not fixed here, owned by #798):**

- `npm audit` high advisories via ws/viem.
- CDL palette/forced-colors e2e failures.

## Remaining before the feature can be called complete

1. Hosted CI on the final #816 head, plus emitted lean/Pages artifact verification. Fix only demonstrated failures.
2. **Change-index nonreuse (SP-D2).**
   - An index used only by a live or zero-value change note is invisible in public events.
   - Confirmed by probe: a change written to a reused zero-change index is not recovered from the seed. `recoverNotes` skips indices it has already used when matching change.
   - The durable reservation/intent store, and an accepted stale-restore policy, remain open. A recovery-layer rescue needs the SP-D3 cycle and duplicate design.
3. SP-D3:
   - block-hash and parent checkpoints,
   - completeness status (`maxIndex = 200` is a resource limit),
   - duplicate and conflicting log handling.
4. SP-D4 orchestration and reconciliation; SP-D5 fresh-device restore and emergency-exit drills.
5. Real-proof browser qualification on the #816 head: Chromium, Firefox and WebKit.
6. Device memory and time measurements.
7. The production artifact/ceremony decision, the GPL distribution decision and an independent audit.

## Owner decisions needed

- **Seed-backup KDF bound.** Import accepts scrypt `logN` up to 20, which is about 1 GiB of memory. A hostile backup file could crash a mobile tab. Lowering the bound could strand existing exports made at high cost.
- **Duplicate note records.** The contract accepts a reused precommitment, so same-index records can be real on-chain state. The store keeps duplicates verbatim. Decide whether a future schema version should reject them.
- **Real-proof qualification vehicle.** Decide whether #816 should carry it, meaning #803's fixture pin plus #805's runner and workflow, or whether it stays on the #805 carrier.

## 2026-12-03 consolidation and qualification (Linux, Node 22.23.5)

The lead asked for one merge candidate. The "real-proof qualification vehicle" decision above is resolved: **#816 carries it.**

### Donor containment (evidence)

| PR | Head | Disposition | Evidence |
| --- | --- | --- | --- |
| #799 | `339b9c50` | **Subsumed** | Ancestor of #805, merged here. Its `prover.ts` and `worker.ts` are older than #816's, which add the single-thread engine and the `=== true` check. Kept #816's side. |
| #802 | `18c88e4c` | **Subsumed** (already an ancestor) | `git merge-base --is-ancestor` succeeds. |
| #803 | `5e416d1e` | **Subsumed** | Ancestor of #805, merged here. `browser-proof-fixtures{,.test}.mjs` are now on #816 and run in the `pool-circuits` test script. |
| #804 | `b6be2965` | **Subsumed** | Ancestor of #805, merged here. `browser-proof-acceptance{,.test}.mjs` (independent verification plus changed-signal negative control) are now on #816. |
| #805 | `9fa8fbbe` | **Subsumed** | `--no-ff` merge `9282f00`. Runtime paths keep #816's reviewed superset. All harness paths are taken from #805. |

After the merge, every donor head is an ancestor of #816 (`git merge-base --is-ancestor`). The workflow had only fired for the disposable branch. At the lead's request (runner cost), it now runs on pushes to `main` that touch pool paths, weekly (Sunday 04:23 UTC) and on `workflow_dispatch`, never per pull request. Superseded runs are cancelled only outside `main`. Its steps and pins are unchanged. A dispatch on this branch qualifies the candidate before merge. #816 also merges lead batch PR #832 (`5d673707`: #807 sync preflight and #808): pool-sdk keeps #807's preflight-before-mutation and #816's append checks, and its tests pass 223/223 with unchanged coverage.

### Review fixes

Two independent reviewers looked at the code, one for pool-sdk and one for pool-prover plus the harness. Neither found a high or medium issue.

- `b46a2f1` fixes three low-severity issues; each has a regression test that fails without the fix:
  - `readProveResult` now requires public signals below the BN254 scalar field and proof coordinates below the base field;
  - `SyncedPool.append` now requires a bigint `blockNumber`, which closes a bypass of the duplicate-position check;
  - `append` now requires ragequit fields to be field elements, so one unreduced value can no longer block withdrawals.
- `df27b87` adds a seeded fuzz of `append`: 5 seeds × 60 steps. Every seed fails against the pre-fix code.

### Results on the final source

The final source is `df27b87` plus this docs commit. Commands were run locally with a clean `npm ci --ignore-scripts && npm run build:libs`.

| Check | Result |
| --- | --- |
| pool-sdk typecheck, lint, build, test | Passed. 223/223 tests; coverage 99.39 / 97.36 / 99.18 / 100. |
| pool-prover typecheck, lint, build, test | Passed. 161/161 tests; coverage 99.41 / 96.64 / 100 / 100. The Windows-only `defaultLoader` failure does not occur on Linux. |
| pool-circuits typecheck, lint, build | Passed. |
| pool-circuits test | `node --test` 30/30. With `REQUIRE_CIRCUITS=1`, 82/82 and zero skips. |
| `build:circuits` (circom 2.2.3, checksum-pinned) | Passed. `git diff --exit-code 0934ea09` on SHA256SUMS, vkeys, verifiers, the transcript and the vectors is clean. `check:verifiers` passed. |
| Real-browser proof qualification | **Passed on Chromium 156, Firefox 157 and WebKit 27.2** (repo-locked Playwright 1.64.1). It covers, for both circuits: real proofs with pinned signals; independent verification plus the negative control; wrong digest and redirect rejected before proving; abort during real proving, then a fresh proof; fresh-context encrypted recovery; and the SDK journey. Withdraw proof time was 5.9 s (Chromium), 6.5 s (Firefox) and 5.4 s (WebKit) on this container, which is not a supported-device measurement. |
| Browser self-signing on local Anvil (Foundry v1.8.5, SHA-256 verified) | Passed on all three engines. |
| pool-relayer `e2e.anvil.test.ts` (pinned blob `13dadc87`, `REQUIRE_POOL_E2E=1`) | 6/6 passed. |
| apps/web typecheck, lint, test | Passed (3/3). |
| apps/web build | **Failed on main's baseline**: the `scan-bundle` "unexpected origin" error in `index.html` comes from main `b462329` (CDL identity). #816 changes no `apps/web` source. Main's own checks also fail. |
| `pool-note-recovery` and `pool-prover-worker` e2e (Chromium, temporary config without a webServer) | 4/4 passed. |
| Secret scan, action pins, package map, automation-hardening tests, `git diff --check` | Passed. |
| Gating | Source check only. Nothing in `apps/web/src`, the HTML, the Vite config or the web `package.json` imports the pool packages. The Pages verifier still excludes `pool-[^/]+`. No activation, deployment, contract, circuit or dependency change was made. |

Remaining work: hosted CI on the pushed head. Items 2–7 above (SP-D2–D6, device measurements, ceremony/GPL/audit) remain open, as do the owner decisions.
