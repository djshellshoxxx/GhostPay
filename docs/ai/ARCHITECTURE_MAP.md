# GhostPay Architecture & Navigation Map

> **Commit pin:** `b07732f0455ed2d4960c511c3b62a9592fdfc2cd` (`main`, 2026-12-27).
> **Machine-readable index:** [NAV_INDEX.json](NAV_INDEX.json) (verify/query via `node scripts/agent/nav-index.mjs --check` or `--query <topic>`).
> **Workspace dependency graph:** [PACKAGE_MAP.md](../../.claude/skills/ghostpay-package-map/PACKAGE_MAP.md) (verify via `node scripts/agent/package-map.mjs --check`).
> **Note:** Structural maps verify path presence and manifest edges only — verify runtime semantics directly against source.

## Release posture

GhostPay's beta/v1.0 target is a **static GitHub Pages browser client** (`apps/web`, `lean` profile) for noncustodial EVM stealth-address payments, encrypted invoices, local scanning/reconciliation, and independent encrypted recovery. Nothing is audited or deployed to mainnet; testnets remain disabled without owner-signed manifests and release trust keys.

Binding scope directives (override older specs, handoffs, trackers, and branch prompts):
- Ten stopped/deferred products + mandatory shared-core privacy preservation: [AGENTS.md](../../AGENTS.md) and [STOP_WORK_20261125.md](STOP_WORK_20261125.md).
- Established-cryptography-first scope (Privacy Pools v2 paused pending official SDK, custom P14 frozen, FHE canceled): [OWNER_SCOPE_20261215_PPV2_HOLD.md](OWNER_SCOPE_20261215_PPV2_HOLD.md) and [SCOPE_RECONCILIATION_20261216.md](SCOPE_RECONCILIATION_20261216.md). The [2026-12-29 owner directive](OWNER_SCOPE_20261229_SUPPLEMENTAL.md) reverses the RAILGUN deferral for testnet-only, default-off development.

## Active subsystems

| Subsystem (`--query` id) | Role | Primary entry points | Scoped guide |
|---|---|---|---|
| **Payment & checkout** (`payment`) | Invoice review, pre-sign calldata verification, wallet handoff, router tx execution, durable attempt journal | `apps/web/src/views/Pay.tsx`, `apps/web/src/lib/{pay,payExec,txGuard,attemptStatus,duplicateAttemptJournal,transactionOutcome}.ts`, `packages/chain-adapters/src/{router,payments}.ts`, `packages/tx-review/src/{decode,review}.ts` | [apps/web/AGENTS.md](../../apps/web/AGENTS.md) |
| **Invoices, links, QR & SDK** (`invoices`) | Canonical v1 invoice schema, fragment/passphrase envelopes, multipart QR, payment URIs, typed SDK | `apps/web/src/views/CreateInvoice.tsx`, `apps/web/src/lib/invoiceCreate.ts`, `packages/invoice-schema/src/{schema,envelope,sign}.ts`, `packages/payment-uri/src/parse.ts`, `packages/qr-exchange/src/readers.ts`, `packages/sdk/src/client.ts` | [apps/web/AGENTS.md](../../apps/web/AGENTS.md) |
| **Recovery, backups & vault** (`recovery`) | IndexedDB seller key vault, Spec 18 keystore & stealth-export formats, Spec 19 backup inventory, reconciliation backups, offline recovery readers | `apps/web/src/views/SellerKeys.tsx`, `apps/web/src/lib/{keyVault,keystore,idbStore,backupInventory,recoveryFile,stealthExport,paymentKeyExport,storageHealth}.ts`, `packages/ux-vault/src/{keystore-portable,backup-inventory,reconciliation-portable}.ts`, `packages/secret-box/src/secretBox.ts`, `tools/offline-recovery/`, `tools/payment-journal-reader/` | [packages/ux-vault/AGENTS.md](../../packages/ux-vault/AGENTS.md) |
| **Scanning, receipts & reconciliation** (`scanning`) | ERC-5564 log scanning, worker isolation, spam filtering, private scan storage, receipt verification, encrypted local reconciliation | `apps/web/src/views/Scan.tsx`, `apps/web/src/lib/{scanClient,scannerCore,privateScanStore,reconciliationLedger,reconciliationVault}.ts`, `apps/web/src/components/{ReconciliationLedger,ReceiptPanel}.tsx`, `packages/scan-source/src/indexer.ts`, `packages/ux-receipts/src/verify.ts` | [apps/web/AGENTS.md](../../apps/web/AGENTS.md) |
| **Sweep & optional relayer** (`sweep`) | Direct & relayed sweeping from stealth addresses, sweep attempt journal & salvage, optional non-Pages relayer | `apps/web/src/views/Sweep.tsx`, `apps/web/src/lib/{sweep,sweepAttemptJournal,sweepAttemptStore,sweepJournalSalvage,relayerClient}.ts`, `packages/chain-adapters/src/sweep.ts`, `apps/relayer/src/{index,main}.ts` | [apps/web/AGENTS.md](../../apps/web/AGENTS.md) |
| **RPC, network privacy & manifests** (`rpc`) | Fail-closed JSON-RPC client, `eth_getLogs` range splitting, signed deployment manifests, RPC disclosure, Tor compatibility | `packages/chain-adapters/src/{rpc,logs,deployments,deploymentsVerify,quote}.ts`, `packages/net-transport/src/profiles.ts`, `apps/web/src/views/Settings.tsx`, `apps/web/src/lib/{services,manifest,scanPrivacy,settingsExchange,walletDisclosure}.ts`, `apps/web/src/components/NeedsRpcNotice.tsx` | [packages/chain-adapters/AGENTS.md](../../packages/chain-adapters/AGENTS.md) |
| **Web UI shell, masking & i18n** (`ui`) | Lean (`AppLean.tsx`) vs full (`App.tsx`) shell, session lock & masking, bidi/display sanitization, 4 locale catalogs | `apps/web/src/{AppLean,AppShell,App,state}.tsx`, `apps/web/src/components/{Common,SensitiveContent,PrivacyControls,NeedsRpcNotice}.tsx`, `apps/web/src/i18n/securityKeys.ts`, `packages/address-safety/src/address.ts` | [apps/web/AGENTS.md](../../apps/web/AGENTS.md) |
| **Core stealth crypto** (`crypto`) | ERC-5564 scheme-1 secp256k1 stealth math (ADR-0001) and closure-held secret zeroization | `packages/core-crypto/src/{index,stealth}.ts`, `packages/secret-box/src/{index,secretBox}.ts` | — |
| **Contracts (non-Pages)** (`contracts`) | Immutable, ownerless Solidity contracts (`GhostPayRouter`, `GhostPaySweepRelayer`, `PolicyAccount`) | `packages/contracts/src/` (Foundry project; `forge test --root packages/contracts`) | — |
| **Release & privacy gates** (`release-gates`) | Pages lean build, bundle scan, core-privacy-retention gate, stopped/paused exclusion checks, secret & pin scans | `scripts/pages/{build-pages.sh,verify-pages-site.mjs}`, `scripts/release/{verify-core-privacy-retention,verify-release-exclusions,verify-paused-exclusions}.mjs`, `apps/web/scripts/{stoppedProducts,scan-bundle}.mjs`, `scripts/{scan-secrets.sh,check-actions-pinned.sh,check-tx-review-guard.mjs}` | — |
| **Agent & build tooling** (`agent-tooling`) | Workspace graph, affected-check selector, deterministic navigation index, scoped search | `scripts/agent/{nav-index,search,affected,package-map,workspaces}.mjs`, `scripts/agent/nav-subsystems.json` | — |

## Workspace lifecycle summary (71 npm workspaces + 3 Foundry projects)

Do not assume every directory under `packages/` is shipped in the beta or authorized for feature work. The exact per-package classification is enforced in `scripts/agent/nav-subsystems.json` and emitted to [NAV_INDEX.json](NAV_INDEX.json).

| Lifecycle | Count | Workspaces / projects |
|---|---:|---|
| **Lean Pages beta core** (`lean-beta-core`) | 12 | `apps/web`, `packages/{address-safety,chain-adapters,core-crypto,invoice-schema,net-transport,payment-uri,qr-exchange,scan-source,secret-box,tx-review,ux-vault}` |
| **Core supporting** (`core-supporting`) | 5 | `packages/{cli,contracts,i18n,sdk,ux-receipts}` |
| **Full-profile / experimental / non-beta** (`full-profile-experimental`) | 15 | `apps/relayer`, `packages/{btc-family,btc-payjoin,btc-silent-payments,chain-evm-extra,chain-solana,chain-tron,light-indexer,payer-hiding-contracts,payer-sponsor,pir-two-server,policy-scheme,relayer-guard,solana-stealth,tron-adapter}` |
| **Dormant / optional pure logic** (`dormant-optional`) | 30 | `packages/{amount-blur,donation,hops,hygiene,merchant-billing,merchant-ledger,merchant-multisig,metadata-hardening,metadata-timing-policy,net-harness,ops-monitor,plugin-api,privacy-pipeline,privacy-profiles,sandbox,selective-disclosure}` plus 14 dormant `ux-*` (`ux-{connect,core,export,fees,flow,guide,i18n,intake,links,notify,presets,privacy,sandbox,schedule}`; note `ux-links/src/tip.ts` is stopped F01) |
| **Stopped / archived products** (`stopped-archived`) | 2 | `packages/merchant-hooks` (F09 GhostPOS), `packages/ux-fiat` (F13 fiat conversion); plus stopped UI/feature patterns guarded in `apps/web/scripts/stoppedProducts.mjs` |
| **Paused / deferred external pools** (`paused-deferred-crypto`) | 5 | `packages/external-pools`, `packages/external-pools-privacypools` (Privacy Pools v2 paused pending official SDK), `packages/external-pools-railgun`, `packages/settlement-provider`, `packages/settlement-railgun` (RAILGUN: dormant, default off, never in the lean build) |
| **Frozen custom ZK pool** (`frozen-crypto`) | 5 | `packages/{pool-circuits,pool-contracts,pool-prover,pool-relayer,pool-sdk}` (custom P14 frozen; GPL-3.0 toolchain isolated) |
| **Canceled FHE** (`canceled-crypto`) | 2 | `packages/{confidential-amounts,confidential-contracts}` (P13 FHE **canceled** — never reactivate) |

Standalone tools under `tools/`: `tools/offline-recovery`, `tools/payment-journal-reader` (kept separate from the hosted Pages site), `tools/portable-hosting-kit`, `tools/device-compatibility`.

## Documentation authority

`docs/` holds 1,700+ files (~41 MB), most of which are preserved historical consolidation records, dated handoffs, or unapproved future proposals. Use this classification before reading files in `docs/`:

| Category | Paths | How to treat |
|---|---|---|
| **Authoritative current** | [AGENTS.md](../../AGENTS.md), [SESSION_START.md](SESSION_START.md), [ARCHITECTURE_MAP.md](ARCHITECTURE_MAP.md), [WORKFLOW.md](WORKFLOW.md), [HANDOFF_TEMPLATE.md](HANDOFF_TEMPLATE.md), [STOP_WORK_20261125.md](STOP_WORK_20261125.md), [OWNER_SCOPE_20261215_PPV2_HOLD.md](OWNER_SCOPE_20261215_PPV2_HOLD.md), [SCOPE_RECONCILIATION_20261216.md](SCOPE_RECONCILIATION_20261216.md), top section of [HANDOFF.md](HANDOFF.md), [CONTRACTS_SPEC.md](../CONTRACTS_SPEC.md), [APP_AND_RELAYER_SPEC.md](../APP_AND_RELAYER_SPEC.md), `docs/specs/*.md`, [ADR-LOG.md](../adr/ADR-LOG.md), [CORE_PRIVACY_RETENTION.md](../privacy/CORE_PRIVACY_RETENTION.md), [privacy-limits.md](../user/privacy-limits.md), workspace `DEVIATIONS.md` | Binding for scope, invariants, and specs; still verify runtime behavior in source. |
| **Generated structural** | [NAV_INDEX.json](NAV_INDEX.json), [PACKAGE_MAP.md](../../.claude/skills/ghostpay-package-map/PACKAGE_MAP.md), `THIRD_PARTY.md` | Regenerate via scripts; check `--check` / `--freshness`; never treat as proof of semantics. |
| **Historical / preserved records** (excluded by `.rgignore` by default) | `docs/consolidation/` (~20 MB), `docs/handoffs/` (~9 MB), `docs/remote/` (~4 MB), `docs/beta/dispositions/`, `docs/agent-results/`, `docs/research/`, `docs/future/` (unapproved/paused proposals), `docs/HANDOFF.md` (2026-10-22), `docs/HANDOFF-2026-10-23.md`, `docs/HANDOFF-2026-10-24-PR26-CAS.md`, `docs/audits/CHATGPT_RANDOM_AUDIT_LEDGER.md`, historical entries in `docs/ai/ACTIVE_WORK.md` (~984 KB) | Preserved history only — do **not** read by default or treat old prompts/plans as current authorization. Pass `rg --no-ignore` or `scripts/agent/search.mjs --all` when intentionally inspecting history. |
| **Outstanding unmerged work** | Open GitHub PRs and remote branches (104 open PRs and 1,307 remote branches at commit `b07732f0`, including consolidation batches `#1185–#1190`, draft `#1152`, and agent/cleanup PRs `#1161`, `#1163`, `#1171`, `#1094`) | Inspect via bounded `gh api` metadata queries and `node scripts/agent/search.mjs --claims <path>` before editing shared files. Never assume work absent from `main` is obsolete or complete. |
