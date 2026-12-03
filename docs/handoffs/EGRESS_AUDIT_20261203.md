# Network egress audit — 2026-12-03

Worker W-I, assigned by the lead. Branch `fix/egress-audit-20261203`, base `c7621908`. #838's four commits are
cherry-picked unchanged (only the additive `docs/ai/ACTIVE_WORK.md` registry hunks were merged), then the audit
commit. The lead folds only the audit commit, because #838 is already in batch 3. Scope: every network call site in
`apps/web`, the packages the web app ships, other `packages/*` and the CLI, checked against
`docs/privacy/network-egress-inventory.json`.

## Method

1. **Source scan.** An AST scan covered every production `.ts`/`.tsx`/`.js` under `packages/*/src` and `apps/*/src`
   (70 files reference a network API). It looked for `fetch`, `fetchFn`, `fetchImpl`, `XMLHttpRequest`, `WebSocket`,
   `EventSource`, `sendBeacon` and `importScripts`, plus Node `http`/`https`/`net`/`tls`/`dgram`, `new Image()`/`.src=`
   and dynamic `import()`.
2. **Bundle ground truth.** I built lean and full with source maps (`vite build --sourcemap` on this base, after
   `npm run build:libs`). That gave 226 and 361 first-party sources, 150 package files in all. No bundle contains
   `sendBeacon`, `WebSocket`, `EventSource`, `XMLHttpRequest`, `importScripts` or `navigator.serviceWorker`.
3. Every app-owned dispatcher was read for a deadline that covers fetch and body, a streamed byte cap, `redirect:
   'error'`, `credentials: 'omit'`, `referrerPolicy: 'no-referrer'`, `cache: 'no-store'`, no pre-cancelled dispatch,
   and fixed error codes.

## Shipped dispatchers

| Site | Inventory surface | Through `boundedRequest` | Deadline over fetch+body | Byte cap | Hygiene flags | Verdict |
|---|---|---|---|---|---|---|
| `apps/web/src/lib/relayerClient.ts` `post` | evm-relayer-quote/submit | yes (#838) | yes | 16 KiB | pinned | OK |
| `apps/web/src/lib/scanPrivacy.ts` `fetchHttpTransport` | evm-scan-indexer | yes (#838) | yes | caller cap | pinned | OK |
| `apps/web/src/features/btc/esplora.ts` `EsploraClient.request` | btc-esplora-bulk, btc-match-proof, btc-sweep | yes (#838) | yes | per call | pinned | OK |
| `apps/web/src/lib/release.ts` | release-hash | documented exception | race deadline | 8 MiB | all + same-origin | OK |
| `apps/web/src/lib/embedHost.ts` merchant profile | merchant-profile-fetch | documented exception | race deadline, caller signal | capped | all | OK |
| `apps/web/src/features/btc/scanWorkerSource.ts` | btc-worker-bridge | documented exception | race deadline (30 s) | `MAX_SOURCE_BYTES` | all | OK |
| `apps/web/src/features/btc/oracleBridge.ts` (BlindBit HTTP/gRPC-web) | btc-oracle-bridge | documented exception | race deadline (30 s) | `MAX_SOURCE_BYTES` | all | OK |
| `packages/solana-stealth/src/rpc.ts` via `features/solana/rpc.ts` | solana-rpc | package transport | `interruptible` race | 8 MiB | all | OK |
| `packages/tron-adapter/src/rpc.ts` via `features/tron/rpc.ts` | tron-rpc | package transport | race | 8 MiB | all | OK |
| `packages/net-transport/src/fetchTransport.ts` (local proxy) | evm-scan-bulk | package transport | race deadline | `maxBytes` | all | OK |
| `packages/chain-adapters/src/rpc.ts` `fetchTransport` (EVM JSON-RPC) | evm-* | package transport | abort at 10 s (global fetch only, which honours abort) | 2 MiB | all | OK, see AW-1 |
| `packages/btc-silent-payments/src/scan/{blindbit,blindbitGrpc,grpcWebUnary}.ts` | btc-oracle-bridge | transport injected by `oracleBridge` | from bridge | from bridge | from bridge | OK |

"Documented exception" means the dispatcher predates `boundedRequest` but implements the same guarantees itself. The
inventory records these properties per surface. Converging them on `boundedRequest` would be a refactor with no change
to the guarantees. I did not do it: the BTC bridges have their own worker message protocol, and `release.ts` needs a
same-origin mode and redirect checks.

Static and public assets (`index.html`, `help.html`, `privacy.html`, `public/ghostpay-embed-v{1,2}.js`) are covered by
the static-assets, external-navigation and merchant-embed surfaces. Dynamic `import()` in `i18n/catalog.ts` loads
same-origin bundle chunks only.

## Packages not shipped by the web app, and the CLI

The inventory scope excludes backend, Node-only and unshipped transports by design (`scope`). For the record:

- **CLI (`packages/cli`).** Its only network path is `chain-adapters` `fetchTransport` (`node-io.ts`
  `rpcTransport: fetchTransport`): bounded, `redirect: 'error'`, no credentials. The CLI has no other dispatcher.
- **Node services and tools** (`apps/relayer`, `packages/{net-transport (SOCKS5/CONNECT/request), net-harness,
  pool-relayer, pool-prover, payer-sponsor, pir-two-server, ops-monitor, sdk, external-pools-privacypools, btc-payjoin,
  chain-evm-extra, plugin-api, confidential-amounts}`). None is in either bundle (source-map check). They stay outside
  the browser inventory, as its `scope` states.
- **`scan-source` light/pir2/quorum/range.** These are exported but tree-shaken from both bundles, and they delegate to
  an injected source (`inner.fetch`); they never call the network themselves.

## Findings

| # | Finding | Severity | Status |
|---|---|---|---|
| AD-1 | The `manual-manifest-helper` surface described a runtime manifest fetch that no longer exists (removed, SEC-14). | Drift | Fixed. Same id, now zero-egress with its current symbols. |
| AD-2 | Stale symbols: `verifyPayment` (now `verifyClaimedPayment`/`verifyPaymentByTxHash`), `balanceAllowed` (the gate is now `routeCurrent`), `buildRegisterKeys` (`buildRegisterKeysCall`), `getBalance` (`readBalance`). | Drift | Fixed |
| AD-3 | No check tied the inventory to the package code the web app loads. The existing test scans only `apps/web/src`. | Gap in drift detection | Fixed: a new import-graph test, described below. |
| AD-4 | No check that inventory symbols still exist. | Gap in drift detection | Fixed: a new symbol test, red on the pre-audit inventory. |
| AW-1 | `chain-adapters` `RpcClient.request` takes no caller `AbortSignal`. An in-flight EVM JSON-RPC continues to its 10 s deadline after the user cancels or locks; callers discard late answers (`current()`/`routeCurrent()`). The inventory does not claim otherwise. | Low (residual) | Not fixed. Threading a signal through `RpcClient` changes a shared interface used by every EVM flow. It belongs with the deferred per-action authority work (see `NETWORK_AUTHORIZATION_SALVAGE_20261203.md`). |
| AW-2 | Five dispatchers implement bounded-request guarantees themselves rather than through `boundedRequest`. | Info | Accepted; see the table. |

No shipped dispatcher lacks a deadline, a byte cap or the hygiene flags, and no beacon, WebSocket, XHR or
EventSource exists in either bundle.

## Tests

- `apps/web/src/lib/transportCancellation.test.ts`: the cancellation cases deferred from #838, ported from
  `089a0081`. 21 cases. **Red-first:** with the three dispatchers at `c7621908` (no #838), 18 fail and 3 pass; with
  #838, 21 pass. I did not port the cases for features main does not have: a caller `signal`/`timeoutMs` option on the
  relayer client, the relayer padding compatibility retry, and relayer base-URL validation.
- `scripts/tests/network-egress-inventory.test.mjs`, four new tests:
  - Every package file reachable from `apps/web/src`, through value imports, re-exports and dynamic imports resolved via
    package export maps, that dispatches directly must be inventoried. Mutation check: removing
    `packages/tron-adapter/src/rpc.ts` from the inventory fails it.
  - The detector separates direct dispatch from delegation.
  - Each code symbol still exists in its surface's sources. Red on the pre-audit inventory.
  - Recorded audits name an exact commit and an existing record.
