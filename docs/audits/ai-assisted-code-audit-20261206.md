# AI-assisted code audit (2026-12-06)

**Status:** self-run, AI-assisted source review and test run. **Not an independent or professional audit.** It does not
make GhostPay audited, deployed or mainnet-ready. Testnet-only experimental software stays that way.

- Reviewer: Claude Code session (Sonnet 5.5), instruction "do an audit of ghostpay".
- Reviewed head: `7567d0f3` (tests and tool runs). Source-only findings were re-checked on `3d233bc0` (main at the
  time of writing, adds the dormant P13 FHE stack).
- Scope guard: [owner stop-work record](../ai/STOP_WORK_20261125.md). No product code changed. Stopped products were
  only checked for dormancy.

## Method

1. Read AGENTS.md, workflow, handoff, stop-work record and the open-findings index of the security-invariants skill.
2. Read by hand: `GhostPayRouter`, `GhostPayPolicyRouter`, `GhostPaySweepRelayer`, `PolicyAccount`,
   `PolicyAccountFactory`; `core-crypto` `stealth.ts` and `secret.ts`; relayer `quoteToken.ts`, `log.ts`, `clientip.ts`
   and the quote/fee path of `service.ts`; web `wallet.ts` send path, `lib/sweep.ts`, `views/Sweep.tsx` call sites;
   the AI automation workflows.
3. Ran the commands below. Foundry 1.8.5 and solc 0.8.28 were fetched into a scratch directory (not committed).

## Results of commands run (reviewed head `7567d0f3`)

| Check | Result |
|---|---|
| `bash scripts/scan-secrets.sh` | OK, no key material |
| `bash scripts/check-actions-pinned.sh` | OK, 120 refs pinned by SHA |
| `npm audit --omit=dev --audit-level=high` | 0 vulnerabilities |
| `npm run typecheck` (all workspaces) | exit 0 |
| `npm run lint` (all workspaces) | exit 0, 1 warning (see L-5) |
| `forge test` packages/contracts | 445 passed; fuzz and invariant (dev profile, reduced runs) 45 passed |
| `forge fmt --check`, `check-natspec.sh`, `forge snapshot --check` (contracts) | clean |
| `forge test` pool-contracts / payer-hiding-contracts | 86 / 109 passed |
| core-crypto, secret-box, tx-review, address-safety, relayer-guard | 76, 47, 170, 77, 167 passed |
| apps/relayer (`REQUIRE_ANVIL=1`) | 475 passed, 0 skipped |
| chain-solana, chain-tron, btc-family, btc-silent-payments, solana-stealth, payment-uri, invoice-schema | 115, 55, 162, 575, 137, 292, 829 passed |
| web: privacyInvariants, scanBundle, releaseKeyDenylist, claimsWording | 135 passed |
| script tests (`node --test`, with forge on PATH) | all pass |
| chain-adapters (`REQUIRE_ANVIL=1`) | 1 failure without `SOLC_BIN` (environment), 5 anvil tests pass with it |

**Not run:** full web unit suite, web e2e, mobile and native browser lanes, the full CI suite, Echidna, Slither,
Mythril, mutation tests. Fuzz and invariant runs used the reduced `dev` profile, not 10 000 runs.

## Findings

No critical or high defect was found in the code read or run. Severity is the reviewer's, not a CVSS rating.

| ID | Sev | Finding | Evidence | Suggested action |
|---|---|---|---|---|
| M-1 | Medium | `main` has no branch protection. The AI auto-merge gate (`ghostpay-codex-cloud.yml`) is enforced only inside the workflow, so a writer can bypass it by pushing to `main`. | `gh api repos/djshellshoxxx/ghostpay/branches/main/protection` returns 404 (also SEC-02 in the 2026-12-03 spot check) | Owner applies [BRANCH_PROTECTION.md](../handoffs/consolidation-20261118/BRANCH_PROTECTION.md) |
| M-2 | Medium | No clickjacking defence on the Pages build. CSP is a `<meta>` tag, so `frame-ancestors` has no effect, and no frame-busting code exists. `connect-src 'self' https: wss:` also allows any HTTPS host if script were ever injected. Wallet confirmation still gates signing. | `.github/workflows/pages.yml:6-7`, `apps/web/index.html:13` | Accepted limit of static hosting (S3-11); keep it stated in release notes. Use headers-capable hosting for any qualified deployment |
| M-3 | Medium | The sweep attempt journal is tab-scoped `sessionStorage`, so a second tab or a new session does not see the lock. Open as REC-P1-03. | `apps/web/src/lib/sweepAttemptJournal.ts:8,43`; [register](fund-recovery-register-20261203.md) | Design change with its own PR and tests: move to the cross-tab durable journal used by the wallet path |
| L-1 | Low | The saved-destination lookalike check (S3-12/S3-22) never runs against prior destinations: every call omits `known`. The web app has no saved-destination store. `describeDestination` is dead code and its comment says the UI uses it. The linkability warning does exist through `DestinationReuseNotice` and `sweep.payerFollow.body`. | `apps/web/src/views/Sweep.tsx:273,303,368,490`; `apps/web/src/lib/sweep.ts:67,87-90` | Delete the dead function and fix the comment, or add a destination history and pass it in |
| L-2 | Low | `THIRD_PARTY.md` lists `@zama-fhe/sdk` 3.7.0 as "transitive". `packages/confidential-amounts/package.json` and the lockfile pin 3.7.1 as a direct optional dependency. The licence is BSD-3-Clause-Clear (no patent grant). P13 stays dormant and unimported by the apps. | `THIRD_PARTY.md:444`; `packages/confidential-amounts/package.json` | Correct the entry and version; record the licence decision |
| L-3 | Low | `docs/ai/HANDOFF.md` says `npm audit` exits 1 with 14 high. It exits 0 now. | `docs/ai/HANDOFF.md:13` | Update the handoff |
| L-4 | Low | A clean checkout cannot run the full gate from the CLAUDE.md steps alone: `payer-hiding-contracts` tests need `scripts/fetch-entrypoint.sh`, and `chain-adapters` anvil tests need `solc` on PATH or `SOLC_BIN`. | `packages/payer-hiding-contracts/scripts/fetch-entrypoint.sh`; `packages/chain-adapters/src/quote.anvil.test.ts:11,31` | Add both steps to the setup section |
| L-5 | Low | Unused `eslint-disable` directive. | `packages/btc-silent-payments/src/scan/proto/indexing_server_pb.ts:3` | Remove the directive |
| I-1 | Info | Immutable fee recipient that rejects ETH or is blacklisted bricks payments of 400 units or more (M-01, ADR-0013). Open by design. | `GhostPayRouter._sendNative` | Operational: choose a plain EOA or multisig recipient |
| I-2 | Info | Stealth secret derivation uses `BigInt` arithmetic: not constant-time and not wipeable. `SecretScalar` redaction is a best-effort guardrail by its own docs. Acceptable for a browser client. | `packages/core-crypto/src/stealth.ts:221`; `secret.ts:12-21` | None |
| I-3 | Info | `REVIEWED_LOCALES` is empty (all non-English catalogs are machine drafts). Release trust roots and pinned deployments are empty. No qualified deployment exists. | handoff; `releaseKeys.ts` | Already tracked |

## Scan client pass (added 2026-12-06, source `3d233bc0`)

Read in full: `apps/web/src/lib/scanClient.ts`, `scanPrivacy.ts` (settings, plan, wiring), `scannerCore.ts`,
`scanner.worker.ts`, `scanCursorSlot.ts`, `matchCover.ts`; and the limits in `packages/chain-adapters/src/logs.ts`.
Ran `npx vitest run src/lib/scan src/lib/matchCover src/lib/scanner --coverage=false` in `apps/web`: 24 files, 434 tests passed.

No defect found. Two informational notes:

| ID | Sev | Note | Evidence |
|---|---|---|---|
| I-4 | Info | `all.some(...)` on the match list is quadratic: once per claim and again per page match. With the 10 000-match cap that is on the order of 10^8 string compares in the worst case. Announcer-only spam does not trigger RPC lookups, so the cost is local CPU only. | `scanClient.ts:523,572` |
| I-5 | Info | `tor-browser` is a user declaration the page cannot verify (stated in the file header). With `requireProxy` plus `tor-browser`, `privatePathForbidsDirect` is false, so the second RPC is still contacted directly. Only a real local proxy forbids direct contact. A user who picks it outside Tor Browser leaks their IP to both providers. | `scanPrivacy.ts:253-256,288` |

Found sound:

- Viewing key: copied into the worker once, zeroized by the worker, zeroized again in the caller on every exit path.
  The worker core has no network API (a test enforces it).
- Fail-closed settings: any saved scan-privacy value that does not survive sanitising unchanged, or a refused read,
  gives `unreadable` settings with the private path required and scanning blocked. It never falls back to Direct.
- Route changes: every request, retry and answer is checked against the saved route (`guardScanClient`, `guardTransport`).
- Checkpoints: slot names are HKDF of the viewing key, so the public meta-address cannot find them. Legacy v1 to v3
  slots are purged and never read. Writes are compare-and-swap and yield to another writer. A stored cursor ahead of
  the chain head is refused by the fetch layer (`logs.ts:307`). One fetch is capped at 10 000 logs, below the 100 000
  per-scan cap, so a flooded page cannot stall a scan.
- Reorg and provider checks: a checkpoint anchor is read from both providers plus a second primary read. A
  disagreement withholds the page and the checkpoint. A rollback is confirmed twice before anything is invalidated.
- Cover lookups are keyed by the viewing key, deterministic per announcement, and off by default.

## Checked and found sound

- Contracts: no owner, proxy, pause, `delegatecall` or arbitrary call in any `src/`; `FEE_BPS = 25`; solc 0.8.28; every
  router entry `nonReentrant`; exact balance-delta checks; sweep and policy nonces consumed before external calls;
  signatures bound to chain id and contract. The factory fee-waiver path cannot be forced by gas starvation (the
  caller keeps only 1/64 of gas, far below what clone and init need).
- Relayer: stateless HMAC quote tokens with constant-time compare and key rotation; the MAC binds chain, token,
  owner, destination, amount, fee, feeTo and expiry; the logger has a field allowlist with no free-form field;
  `X-Forwarded-For` is honoured only from configured proxy CIDRs.
- Web: the wallet send path freezes the reviewed request, rechecks authority around the prompt and journals before the
  provider call. The sweep path re-validates the quote after every await and zeroizes the derived key.
- No real use of `eval`, `new Function`, `innerHTML` or `Math.random` in source (all hits are comments or scanner rules).
- AI automation workflows: cron or manual only, human approval at the current head required to merge, path allowlist
  excludes workflows, gate scripts, bundle scanner and CSP files.
- P13 FHE: not imported by `apps/web`, `apps/relayer`, `packages/sdk` or `packages/cli`.

## Not covered

Solana, Tron and Bitcoin wallet UI; the scan indexer client and `scanSpam.ts` internals; the remaining ~55 workspaces; the 100+ open pull requests; any live or deployed system.
Re-verify any statement against source before relying on it.
