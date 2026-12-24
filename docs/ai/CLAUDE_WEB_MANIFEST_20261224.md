# claude-web work manifest and handoff (2026-12-24)

Session: https://claude.ai/code/session_01KtKj8iqEwgvybFF4Hzppio. Branch `nodata/nice-keller-2nvqsu`, base `origin/main` `7c72d5dab32ac600a59aa4e72dff73e094c8b3d2`.
One draft PR. Nothing is merged by this session; no other remote branch was written. All work ran in isolated local worktrees
(`claude-web/<lane>`) and was integrated here by cherry-pick, so the history is linear.

## Scope kept

Existing code only: no new backend, relayer, database, contract, crypto protocol or runtime dependency; no FHE, no stopped, paused,
frozen or archived product. Fiat quote work (`quote-heartbeat`, WP-BC-1) was verified as F13 fiat conversion (archived) and discarded.
Fuzz suites were deferred by the testing policy; the two ported ones are the last two commits and can be dropped without effect on
anything else.

## Ownership (claims while this PR is open)

| Lane | Paths owned |
| --- | --- |
| web-payment-safety | `apps/web/src/lib/{walletDisclosure,sweepAttemptStore,appLock,receipts}*`, `apps/web/src/state.sweep.test.ts`, `apps/web/src/lib/c03.vaultLockState.test.ts`, `ReceiptPanel.archive.rejection.test.tsx` |
| cli-backup-integrity | `packages/cli/src/commands/backup.ts`, `packages/cli/src/backup-*` |
| cli-io-safety | `packages/cli/src/{bin,ctx,secrets,node-extras}.ts`, `commands/{payment,receipt,registry,reconcile (not archiveReceipt),invoice}.ts` |
| tor-hardening, tor-followups | `packages/net-transport/src/{errors,socks5,resilience,torFactory,onion}*`, `packages/chain-adapters/src/rpc.ts`, `packages/cli/src/payment-context.ts`, `packages/cli/src/{tor-retry-semantics,network-egress.tripwire}.test.ts`, `docs/operators/tor-compatibility.md`, `packages/net-transport/README.md` |
| offline-recovery | `tools/offline-recovery/**`, `tools/payment-journal-reader/**`, `tools/offline-bundle-guard.mjs` |
| vault-tests-docs | `scripts/tests/p12-dormancy.test.mjs`, `packages/ux-vault/src/{backup-inventory.fuzz,reconciliation-import.p12f}.test.ts` |
| backup-ux-locales, web-sweep-disclosure | `packages/ux-vault/src/{reconciliation-portable,portable-errors,tag-archive-portable}.ts`, `apps/web/src/lib/{backupInventory,reconciliationVault,tagArchive}*`, `apps/web/src/views/Sweep.tsx`, locale catalogs and `securityKeys.ts` (additive keys only) |
| real-chain-recovery | `apps/web/src/lib/erc20{SweepInterrupted,RelayedSweep}.anvil.test.ts`, `erc20Anvil.testutil.ts` |
| small-fixes | `packages/chain-adapters/src/permit.ts`, `packages/cli/src/commands/i18n.ts`, `packages/net-transport/src/fetchAdapter.ts` |
| web-failclosed | `apps/web/src/lib/{appLock,sweepAttemptStore}.ts` |
| cli-io-polish | `packages/cli/src/ctx.ts` (hint text), `tools/offline-recovery/test.mjs` |
| tor-hard-deadline (round 3) | `packages/net-transport/src/{resilience,torFactory}.ts` (deadlineAtMs, probe limit), `packages/cli/src/payment-context.ts` (session clock and deadline wiring in `rpcSession` only), `docs/operators/tor-compatibility.md` |
| cli-tty-input, cli-tty-followup (rounds 3 and 4) | `packages/cli/src/ctx.ts` (`invoiceInput`), `packages/cli/src/commands/{invoice (readInvoiceInput, top of link, usage),qr}.ts`, `packages/cli/src/{invoice-tty,qr-tty}.test.ts` |

Paths held by others and not touched: the peer swarm (`packages/{qr-exchange,invoice-schema,ux-links,ux-intake,sdk}`, `examples/**`,
`test-vectors/**`, `archiveReceipt`, `AppShell.tsx`), and live drafts #1100 (CLI Tor retry, export bounds, invoice escaping),
#1101, #1106, #1086 and the stack around it.

## What changed (62 commits)

Payment safety and recovery: hostile wallet-gate objects refuse with the typed cancelled error; sweep journal discard keeps unresolved
locks for a missing or malformed authority row; receipt JSON parse failures map to the localized malformed error; app lock broadcast is
bounded, validates listeners and fails closed on an unknown reason; classifyPermit rethrows RPC outages instead of reporting
`unsupported_token`; Sweep discloses that the relayer route bypasses a required private scan path; backup inventory explains why a check
fails and counts payments held only in the journal snapshot; reconciliation vaults, backups and tag archives from a newer GhostPay are
reported as such; real-chain Anvil qualification of interrupted direct sweeps and of a client-signed relayed sweep.

CLI: encrypted backup output is decrypt-verified before it is published (create, generate, rekey); deliberate backup error mapping and
damaged-keystore classification; secret `--*-stdin` refused from a terminal; an invoice or payment link is refused from a terminal for `invoice inspect|verify`, `receipt verify --invoice -` and `qr encode|decode --kind invoice` (`INVOICE_STDIN_TERMINAL`), and a stdin document plus a stdin passphrase is `STDIN_TWICE` before any read (also `invoice link`); `--out` preflight before RPC and keystore work; `--out`
escaped in invoice output; `i18n check` refuses a locale given twice; the CLI uses the resilient Tor transport with circuit rotation and
`GHOSTPAY_TOR_RETRIES` / `GHOSTPAY_TOR_BASE_DELAY_MS`; `GHOSTPAY_TOR_STRICT=1` no longer refuses an explicit `--tor`.

Tor transport: SOCKS reply classification (retry only transient replies); every retry attempt has its own time limit with a bounded
total (one hung attempt no longer ends the command); the factory refuses local and private destinations, including NAT64, 6to4 and
IPv4-translated literals; the command's session time limit is a hard limit for retried requests (whole-second CLI clock, about 1 s slack; the Tor self-test counts against it); `diagnostics tor` uses `--tor-timeout-ms` as its probe limit; one v3 onion checksum implementation with parity tests; `transportToFetch` forwards the abort signal; a
structural no-clearnet tripwire for `packages/cli/src`.

Offline recovery: wrong-tool guidance between the recovery utility and the journal reader; seeded parity between the production and
standalone backup-inventory verifiers; one shared offline bundle guard and a pinned ES2022 target for the journal reader; P12
dormancy guard test.

## Evidence

Per lane: red-first tests, independent re-run, mutation check of every production commit (tests fail when the fix is reverted),
ownership audit, adversarial review, and a fix round for every medium finding. Peer Tor probe (SOCKS5h stub plus once-failing HTTP RPC)
against the integrated CLI: all 18 single-fault cases exit 0 with networkFailure false; permanent 429 exits 4 after four attempts; a
401 is not re-sent. Combined results of the final run are in the PR description.

Not run: hosted CI (blocked by the account billing cap), Playwright e2e of the web app, Firefox and WebKit qualification, any
mainnet or public-testnet traffic.

## Collisions with live drafts (resolve at merge; this session edits none of them)

| PR | Overlap | Recipe |
| --- | --- | --- |
| #1100 | `packages/cli/src/payment-context.ts` (git conflict). Same defect as lane tor-hardening: #1100 keeps `createClient` retries and subtracts recovered failures; this PR retries below `wrapTransport` with rotation and sets `createClient` retries to 0. `commands/invoice.ts` escaping is the same change and merges cleanly. | Keep this PR's `rpcSession` retry wiring (resilience options with `now` and `deadlineAtMs`, session clock started above the transports) and `resolveCliTorConfig`. Keep from #1100 the `RPC_URL_REJECTED` mapping for config errors and the `ABORTED` / `RESPONSE_TOO_LARGE` pass-through in `wrapTransport`; drop its `pendingFailures` subtraction (dead code once retries sit below the wrapper). Re-run `tor-retry-semantics.test.ts` and its own `payment-commands.test.ts` case. |
| #1101 | `tools/offline-recovery/app.ts` (message branches next to each other) and `tools/payment-journal-reader/build.mjs` (it hardens the guard regex this PR replaces by the shared `assertOfflineBundle`). | Keep both app.ts branches; take this PR's `assertOfflineBundle` call and move #1101's extra patterns into `tools/offline-bundle-guard.mjs`. |

Dropped because a live draft covers them: malformed observation `blockNumber` as INVALID_INPUT (donor #218, in #1106) and the idle-lock
wording on `help.html` and `privacy.html` (donor #770, in #1086 and #1106). Dropped as out of scope: WP-BC-1.

Hand-offs: the peer swarm takes the `packages/cli/README.md` Tor and limits text after this branch is on origin (new defaults: up to
`GHOSTPAY_TOR_RETRIES` retries, default 3, circuit rotated each time, transient failures only; `--tor-timeout-ms` is per attempt).

## Owner actions and open work

- Hosted CI is blocked by the billing cap and `main` is unprotected; this PR was not run by hosted CI.
- Open, not started: WP-A3 (router-deadline classification, touches locales and `WalletAttempts.tsx`), WP-A4 (Pages devnet e2e),
  ctx-aware dash hints (needs `scan.ts` and `payment-context.ts`), `docs/specs/04-permit-griefing-fallback.md` and `apps/web/DEVIATIONS.md`
  item 13 wording for the new permit rethrow, an e2e for the idle-lock wording, the Teredo and ISATAP forms in the destination guard.
- Follow-ups found by review, not fixed: the CLI command deadline can be overshot by one retry chain (bounded: about three more
  attempts); `payExec.classifyPayerPermit` still maps any `buildPermit` failure to `unsupported_token` (safe fallback to exact
  approval); the web `permitPreflightReader` raises a user-facing error for an empty `DOMAIN_SEPARATOR` answer (fail closed).
