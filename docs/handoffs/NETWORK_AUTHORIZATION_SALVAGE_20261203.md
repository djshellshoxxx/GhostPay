# Network-authorization salvage from PR #251 — gap analysis (2026-12-03)

Branch `salvage/network-authorization-20261203` from main `09af80e3`. Source: PR #251
(`codex/network-isolation-complete-20261119`, head `3ae0b4f6`; commits `fc992c2a`, `e8857bfa`, `089a0081`, `325a9156`,
`5ec15534`). The same modules ride on PRs #262 … #613; the newest reviewed blobs (PR #278 and later, identical through
#613) were used: `networkAuthorization.ts` `04defade`, `networkOperation.ts` `e0cae13f`, `networkSelection.ts`
`cd580335`, `boundedRequest.ts` `1867f9ad`. Nothing was merged from those branches; code was ported by file.

Scope rule (AGENTS.md owner clarification, 2026-11-25): RPC/network disclosure, consent, own-node, no silent downgrade
and cancellation are shared-core privacy. This salvage extends main's architecture and does not add a second consent
system.

## Main's current architecture (evidence)

- Consent and disclosure live per surface: `apps/web/src/lib/scanPrivacy.ts` (scan plan, `requireProxy`,
  fail-closed `UNREADABLE_SCAN_PRIVACY` at lines ~157/203, local-proxy and indexer checks), `components/WalletDisclosure.tsx`
  (revoked on app lock and session change, lines ~184-185), `views/Scan.tsx` (`assertScanPath`, session guards),
  `components/StealthExportCommon.tsx` (stops operations on lock/session).
- `lib/defaultServices.ts` forwards `fetchFn` to browser `fetch`; `docs/privacy/network-egress-inventory.json`
  states it "does not implement universal private-path enforcement" and lists every dispatcher.
- Package transports (`net-transport/fetchTransport.ts`, `solana-stealth/rpc.ts`, `tron-adapter/rpc.ts`, `web/lib/release.ts`)
  already carry the `fc992c2a` isolation hardening: their blobs on main equal the PR #613 blobs.
- Main has no browser network-profile selection layer: no `WEB_NETWORK_SELECTION_KEY`, `WebNetworkSelection`,
  `checkOwnNodeRpcUrl` or session-only RPC (`isRpcSessionOnly`) in `apps/web` or `packages/net-transport`.

## Guarantees

| #251 guarantee | Status | Evidence / reason |
|---|---|---|
| Deadline over fetch **and** streamed body, settles when an injected fetch/reader ignores abort | **Ported** | `lib/boundedRequest.ts`; adopted in `relayerClient.post`, `scanPrivacy.fetchHttpTransport`, `EsploraClient.request`. Closes the inventory's recorded "abort-only/non-cooperative injected transport deadline" residual. |
| Max-bytes cap (declared and streamed), cleanup never awaits a hostile `cancel()` | **Ported** | same; `esplora.isolation.test.ts`, `boundedRequest.test.ts` |
| Already-cancelled operation never dispatches | **Ported** | Esplora reads/broadcast and indexer requests; `networkDeadline.salvage.test.ts` |
| Wall-clock recheck after suspension (late response after the deadline, rolled-back clock) | **Ported (per request)** | `boundedRequest` `assertActive` rejects `now < start` or `now ≥ deadline` |
| Response integrity: refused redirected/URL-mismatched response, invalid status, fixed error classes without remote text | **Ported** | `boundedRequest`; redirect test in `networkDeadline.salvage.test.ts` |
| Esplora deadline validation (non-integer/out-of-range timeout refused before any request) | **Ported** | `EsploraClient` constructor |
| Request hygiene (`credentials: omit`, no referrer, no cache, `redirect: error`) | Already on main | relayerClient, esplora, scanPrivacy, `btc/oracleBridge.ts`; now pinned centrally for the three ported sites |
| Unowned SDK/transport isolation (`fc992c2a`, `e8857bfa`) | Already on main | identical blobs (see above) |
| No silent downgrade of private scan path; unreadable settings fail closed | Already on main | `scanPrivacy.ts` `UNREADABLE_SCAN_PRIVACY`, `requireProxy` checks |
| Disclosure/consent revoked on app lock and session change | Already on main (per surface) | WalletDisclosure, StealthExportCommon, Scan, ReconciliationLedger, SessionPresentationBoundary |
| Per-action authority (action, category, selected endpoint, network, signal, settings/session revision) | Deferred | `networkAuthorization.ts` reads the browser network-profile selection (`networkSelection.ts`, own-node, session-only RPC) that main does not have; porting it means porting that selection layer and migrating every view, which is a parallel consent system to main's per-surface model. Needs a scoped core task. |
| Production unscoped `fetchFn`/RPC refusal | Deferred | Only safe after every caller holds a grant; `defaultServices.ts` is also edited by sibling W-E (#228/#249). |
| Own-node check per RPC dispatch, retries recheck selection (#228) | Deferred to W-E | No web own-node mode on main. |
| Per-action EVM method allowlist (read-only, `eth_sendRawTransaction` only for sweep submit), header allowlist | Deferred | Bound to the authority grant; candidate for a standalone transport decorator in a later core task. |
| Grant idle expiry and permanent revocation on invalid clock | Deferred | Grant concept not on main; per-request clock check ported. |
| `e2e/network-authorization.spec.ts`, AppShell/Policy/Registry network tests | Deferred | Exercise the deferred authority UI. |

## Independent review (AI subagent, not a professional audit)

Fixed: Esplora non-2xx replies are again classified by status without reading the error body
(`readErrorBody: false`), and an exhausted block budget is `INVALID_RESPONSE` as on main, not `TRANSPORT_FAILURE`;
`keepalive` is pinned to `false`. Kept by design (#251 fail-closed): a backwards wall-clock step or a reply completing
after the deadline (e.g. tab sleep) fails as `TIMEOUT`; for a relayer submission or Esplora broadcast this is reported as
uncertain and is never automatically resent. Residual (low): a hostile injected reader that ignores `cancel()` can keep
up to `maxBytes` of buffered chunks reachable from its detached read; the caller still settles.

## Overlap with #222/#249 (relayer padding)

`relayerClient.post` now dispatches through `boundedRequest`. Relayer padding (#222/#249 lineage) should layer on top by
encoding the wire body before `post()` and passing it in (as the #251 lineage did with `post(base, path, wireBody, …)`);
it must not add a second dispatcher. A caller `signal` for relayer cancellation belongs to that same follow-up.

## Tests

New/ported: `apps/web/src/lib/boundedRequest.test.ts`, `boundedRequest.browser.test.ts` (jsdom realm),
`features/btc/esplora.isolation.test.ts`, `lib/networkDeadline.salvage.test.ts`. See the PR for commands and results,
including the check that the new regression cases fail against main's sources.
