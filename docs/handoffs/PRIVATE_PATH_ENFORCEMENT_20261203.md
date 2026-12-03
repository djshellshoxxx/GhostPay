# Private-path enforcement: gap analysis and design note — 2026-12-03

Worker W-I, assigned by the lead. Branch `docs/private-path-enforcement-20261203`, base `c7621908` plus #838's four
commits cherry-picked unchanged (`c376d967`, `a7fbaa16`, `77559faf`, `5358c973`). This branch changes docs and tests
only; there are no production edits. This branch does not fix the bypasses; the fixes are proposed for the batch-3
base, where `scanPrivacy.ts`, `Pay.tsx`, #834 and #836 are integrated.

## 1. What "private path required" means today

- **The setting.** `ScanPrivacySettings` (`apps/web/src/lib/scanPrivacy.ts`) has `transport` (`direct` | `tor-browser`
  | `local-proxy`), per-chain `endpoints` and `requireProxy`. The predicate is `privatePathForbidsDirect(s) =
  s.unreadable || (s.requireProxy && s.transport === 'local-proxy')`. Its contract (JSDoc): *"nothing may contact the
  Settings RPCs directly on its own"*.
- **Tor Browser** (`tor-browser`). The browser routes every request, so the app cannot go direct. It also cannot verify
  that it is running in Tor Browser, and the Settings hint says so. Enforcement belongs to the browser.
- **Unreadable saved settings** count as required (`UNREADABLE_SCAN_PRIVACY`).
- **The UI frames it as scan privacy.** Settings shows "Scan privacy … These options change how announcements are
  fetched". The checkbox reads "Require the private path (block the scan instead of falling back; skip the direct second
  RPC behind a local proxy)". Sweep's disclosure row states that its balance read, signing and direct sweep use the
  Settings RPC directly.
- **Who consults it.** Only `views/Scan.tsx` (`planScan`, `openScanClients`) and `views/Sweep.tsx`
  (`privatePathRequired`) read it. The shared EVM client factory `AppState.getRpc` (`AppShell.tsx` `rpcFor`, which
  builds `services.createRpc(chain, settings.rpcUrls[id])`) does not.

## 2. Classification of every audited egress surface

Surface IDs are from `docs/privacy/network-egress-inventory.json`. Each row asks: when the private path is required
(`local-proxy` + `requireProxy`, or unreadable settings), can this request still go direct?

"Direct" in the reproductions means the app asked `services.createRpc` to build a client from the Settings RPC URL
(a recording stub), and sent requests through it. It is what the app attempts, not an observed socket.

| Surface | Trigger | Class | Evidence |
|---|---|---|---|
| evm-scan-bulk | Start scan | **enforced** | `planScan` blocks without a proxy endpoint; the base client is built on the loopback endpoint (`openScanClients`). |
| evm-scan-indexer | Start scan | **enforced** | `checkIndexerUrl` rejects a non-loopback indexer under `local-proxy`. |
| evm-secondary-verification | Start scan | **enforced** | `useSecondary: !privatePathForbidsDirect(s)`; the second RPC is skipped. |
| evm-scan-verification | Scan | **enforced** | `verifyClaimedPayment` uses the scan client. |
| evm-deployment-readback (Scan) | Scan | **enforced** | `verifyManifestState(manifest, rpc)` uses `clients.base`, the private client. |
| evm-payment-recovery-export | Export in Scan | **enforced** | `exportRpc` wraps the scan base with `assertScanRoute`. |
| evm-payment-preflight | **Automatic** on invoice open | **bypass: PP-1** | `Pay.tsx` `refreshContext` → `app.getRpc` → `verifyManifestForFlow` and `createPayContext` (`eth_call`, `eth_getCode`). |
| evm-deployment-readback (Pay) | **Automatic** on invoice open | **bypass: PP-1** | Same path. The known logged gap; see section 4. |
| evm-payment-status | Automatic follow-up after send, and Wallet attempts → check | **bypass: PP-1 / PP-2** | Pay `runtime()` → `app.getRpc` → `payExec`/`transactionOutcome` (`Pay.tsx:943-945`; `payExec` does not call `getRpc` itself), and `WalletAttempts` via `app.getRpc`. |
| registry-lookup, registry-publication | Look up / Publish | **bypass: PP-2** | `RegistryView` `rpcFor` → `app.getRpc`. No private-path notice. |
| policy-account | Verify on-chain, Receive, Pay | **bypass: PP-2** | `PolicyView`/`PolicyReceive`/`PolicyPay` → `app.getRpc`. Experimental flag. |
| evm-sweep-balance | "Read balance" button | **disclosed-only** | On request only, with `sweep.balanceRead.warning` under a required path. |
| evm-direct-sweep, evm-sweep-status | Sign / Check status | **disclosed-only** | `scanPrivacy.disclosure.sweepOnRequest`: "Signing a sweep also reads from it, and a direct sweep is sent through it … directly, not through the scan path." |
| evm-relayer-quote, evm-relayer-submit | Get quote / Submit | **bypass: PP-3** | `relayerClient` via `services.fetchFn`, sent directly to `settings.relayerUrl`. Neither the Sweep disclosure nor the scan-privacy table mentions the relayer. |
| evm-deployment-readback (Sweep) | Get relayer quote, relayer submit, direct sweep | **bypass: PP-4** | `Sweep.tsx` `verified(rpc)` at lines 269 (`onQuote`), 300 (`onRelay`) and 365 (direct). The disclosure covers balance read and signing, not the quote read-back. |
| evm-payment-preflight (gas buffer) | Ticking the buffer option, and on send | **bypass: PP-2** | `Pay.tsx` `refreshBuffer` (713) → `app.getRpc` (717) → `quoteBuffer`; triggered at 1526 and 1023. |
| evm-rpc-health | Settings → check | disclosed-only (n/a) | Explicit check of the endpoint being configured. |
| merchant-profile-fetch | Load profile | disclosed-only | `merchantProfile.load.privacy` (IP and URL; no request until chosen). |
| btc-esplora-bulk, btc-match-proof, btc-worker-bridge, btc-oracle-bridge, btc-sweep | BTC view actions | disclosed-only (no control) | BTC has its own endpoint settings. `btc.verification.limit.privacy` and `btc.oracle.disclosure` state that the server learns the IP. The EVM private-path setting does not claim to cover BTC. |
| solana-rpc, tron-rpc | View actions | disclosed-only (no control) | `sol.rpc.hint` and `tron.node.hint` say what the provider sees. There is no private-path control. |
| release-hash, static-assets | Page load / About | n/a | Same origin as the page itself. |
| external-wallet-provider, merchant-embed, external-navigation | Wallet or user | external boundary | Outside app control (inventory `unavoidableOrExternal`). |
| bundled-manifest, local-*, wallet-icons, workers-without-direct-network, manual-manifest-helper | — | zero egress | — |

## 3. Bypass list

| ID | Bypass | Severity | Why | Repro |
|---|---|---|---|---|
| **PP-1** | Opening an invoice in Pay **automatically** reads the Settings RPC directly (manifest read-back, `eth_call`, `eth_getCode`), and so does the automatic status follow-up after a send, while the private path is required or the settings are unreadable. No notice is shown. | **Medium** | The contract says nothing may contact the Settings RPC directly *on its own*. The provider learns the IP plus the chain, router and token of an invoice just opened, which correlates with a pending payment. Payer and merchant can be the same browser profile. | `src/test/repro/privatePath.repro.tsx`, PP-1 (two cases). Observed: `create https://rpc.test/`, 3× `eth_call`, 3× `eth_getCode` with no user action. |
| **PP-2** | The shared factory `AppState.getRpc` ignores the private path. Every user-initiated EVM read outside Scan and Sweep goes direct with no notice: Registry lookup and publish, Policy views, Wallet attempts → check status, and Pay's gas-buffer quote (`refreshBuffer`, on ticking the buffer option and on send). | **Low** | User-initiated, but the requirement is silently not honoured and nothing says so. This is the root cause of PP-1. | `privatePath.repro.tsx`, PP-2: a probe inside the real `AppShell` obtains and uses a direct Settings-RPC client. |
| **PP-3** | Sweep relayer quote and submit are sent directly to the relayer with a required private path. They are absent from the Sweep disclosure. | **Medium** | The relayer learns the IP, the one-time (stealth) address, the destination and the amount: the most linkable data in the app. The user asked for the private path and is told about Settings-RPC directness, not relayer directness. | Manual (below). The view-level harness needs a JSON-RPC-over-proxy fixture for the private scan; it is listed in the test plan. |
| **PP-4** | Sweep's relayer quote, relayer submit and direct sweep each first read the manifest back from the Settings RPC directly (`verified(rpc)`, `Sweep.tsx:269/300/365`); the disclosure names the balance read and signing but not the quote read-back, until `fix/sweep-private-path-disclosure-20261203`. | **Low** | On request, and the same provider as the disclosed reads, but the disclosure is incomplete. Same family as the logged Pay/Sweep read-back gap. | Manual (below). |

Manual repro for PP-3 and PP-4, on a local build:

1. In Settings, set a Base Sepolia RPC and a relayer URL. Under Scan privacy, choose **Local proxy**, give
   `http://127.0.0.1:<port>` and tick **Require the private path**.
2. Scan through the proxy, open **Sweep this payment** and enter a destination.
3. Click **Get relayer quote**. In DevTools → Network:
   - `POST <Settings RPC>` (`eth_getCode` and `eth_call`: manifest read-back, PP-4);
   - `POST <relayer>/v1/quote`, a direct connection from the browser (PP-3).

   Neither request goes to the loopback proxy.

Running the reproductions (excluded from `npm test` and from coverage; they fail by design):

```sh
cd apps/web && npx vitest run --config vitest.repro.config.ts
```

## 4. Known logged gap: Pay/Sweep manifest read-back on a required private path (#834)

Per the batch-3 diff reviewed by W-I (not present on this base):

#834 (L2-I4, batch 3) adds a second-RPC manifest read-back before Pay, Sweep and Scan (`createReconciledClient`). It
correctly does **not** contact the second RPC behind a required private path. The *primary* read-back in Pay and Sweep
still uses `app.getRpc`, the direct Settings RPC, so #834 neither closes nor widens PP-1 or PP-4. After batch 3 the
fix must route or refuse the primary read-back, and must keep #834's "never fall back to one provider" rule:

- With a required private path and a configured proxy endpoint, both read-backs should use the proxy route. The proxy
  forwards JSON-RPC to the chain, so it is a valid primary.
- The second RPC stays skipped, as #834 does now. The UI must then say that the read-back was single-provider through
  the private path. It must not silently reduce L2-I4 to one provider without saying so.

## 5. Design note: the deferred authority layer (#251), measured against main

### 5.1 What #251 had

`apps/web/src/lib/networkAuthorization.ts` (merge `089a0081`):

- A `NetworkAuthority` with `authorize({ action, category, endpoint, network, signal, scope, allowDirectOnce })`. It
  returns a per-action `NetworkAuthorization { fetchFn, signal, assertCurrent, cancel, dispose }`.
- 20 actions mapped to categories (`rpc`, `indexer`, `relayer`, `resource`).
- In-memory grants revoked by any change to the stored policy keys, lock or session.
- An EVM method allowlist per action.
- A one-action visible exception (`allowDirectOnce`) for the Sweep and merchant-profile actions.
- `assertRpcAuthorization` before constructing an RPC client.

It also read a browser network *selection* layer (`networkSelection.ts`, own-node, session-only RPC) that main does
not have. That is why #838 deferred it (`NETWORK_AUTHORIZATION_SALVAGE_20261203.md`).

### 5.2 Fitted to main (proposal)

1. **One policy source.** `privatePathPolicy(storage)` derives `{ required, route: 'proxy' | 'browser' | 'direct',
   endpoints }` from the existing `loadScanPrivacy` and `privatePathForbidsDirect`, plus a revision counter bumped on
   `storage` events for `SETTINGS_KEY`/`SCAN_PRIVACY_KEY`, lock and session changes. No new stored keys and no
   selection layer: main's per-surface model stays the source of truth. Porting #251's `networkSelection` would create
   a second consent system, which `AGENTS.md` forbids.
2. **Authority without new storage.** Port #251's `authorize` shape with main's actions only. Rules when the policy is
   required:
   - `rpc` for EVM routes to the chain's proxy endpoint when the action is in a routable set (payment preflight and
     status, registry read, policy reads, Sweep reads). It is refused with a fixed error when there is no proxy endpoint
     for the chain.
   - `relayer` and `resource` are refused unless the action carries `allowDirectOnce` from a visible one-action
     consent: the Sweep quote and submit, and merchant profile, which already has its own notice.
   - BTC, Solana and TRON keep their own disclosed endpoints. Extending the requirement to them is an owner decision
     (see 5.5).
3. **Composition with `boundedRequest` (#838).** The grant's `fetchFn` is `(url, init) => boundedRequest(rawFetch, url,
   init, { signal: grant.signal, timeoutMs, maxBytes })`. `boundedRequest` keeps the deadline, byte cap and pinned
   hygiene flags. The authority adds endpoint binding, policy and revocation. The authority never re-implements
   deadlines, and no call site passes `credentials`, `redirect`, `referrerPolicy` or `cache` itself.
4. **Composition with W-H's `RpcClient.withSignal` (`39e6cbf4`, under verification).** It adds a transport
   `init.signal`, `withSignal` and `ABORTED`. `AppState.getRpc(chainId, grant)` returns
   `client.withSignal(grant.signal)`, with the client built on a grant-bound transport when routed. Revocation aborts
   `grant.signal`, so in-flight JSON-RPC ends with `ABORTED` (this closes the egress-audit residual AW-1 for routed
   actions). The client cache stays keyed by `chainId|url|route`, and grants never enter the cache key.
5. **Production refusal of unscoped calls.** Only after every caller holds a grant should `defaultServices.fetchFn` and
   `createRpc` refuse calls without one. This is #251's "unscoped fetchFn refusal", which #838 deferred.

### 5.3 Migration order

1. Land the prerequisites: #838 (`boundedRequest`), W-H `39e6cbf4` (`withSignal`) and #834 (batch 3). Promote nothing
   from the repro file yet.
2. Add `privatePathPolicy` and the authority, both unused, with the action×policy unit matrix. Add an inventory test
   that maps each surface id to an action.
3. **PP-1 (Pay).** `refreshContext` and the status follow-up obtain the RPC through a `payment-preflight` or
   `payment-status` grant. Required policy routes it via the proxy endpoint, or refuses with a fixed notice when there
   is none. Move the PP-1 repro cases into `Pay.privatePath.test.tsx`. Primary read-back via the route, per section 4.
4. **PP-2 (`getRpc`).** Its signature requires a grant. Migrate Registry, Policy and Wallet attempts, then move the PP-2
   repro case.
5. **PP-3 and PP-4 (Sweep).** The relayer quote and submit, and the quote read-back, use `allowDirectOnce` with a new
   disclosure line naming the relayer and what it learns. The read-back is routed when a proxy exists.
6. Production refusal of unscoped `fetchFn` and `createRpc` (5.2 item 5).
7. Port #251's `e2e/network-authorization.spec.ts`, adapted to main's actions.

### 5.4 Test plan

- **Unit.** An action × {direct, tor-browser, local-proxy, local-proxy+required, unreadable} × {endpoint present or
  absent} matrix for `authorize`: routed, refused or allowed, with a fixed error and no endpoint in errors.
- **Revocation.** Storage events for both keys, app lock and session change abort grant signals. Late responses are
  discarded, and `ABORTED` comes through `withSignal`.
- **Composition.** A routed grant's `fetchFn` calls go through `boundedRequest`; assert the hygiene flags and the
  deadline using the `transportCancellation` style.
- **Promote the repro cases.** PP-1 and PP-2 move into the default suite as their fixes land. PP-3 and PP-4 get a Sweep
  harness with a JSON-RPC-over-loopback fixture served by `services.fetchFn`.
- **Inventory.** Every surface maps to an action, or to `zero-egress`/`external`, enforced in
  `scripts/tests/network-egress-inventory.test.mjs`.
- **e2e.** Lean and full: with a required private path, open an invoice and assert that no request leaves to a
  non-loopback RPC (Playwright request log).

### 5.5 Owner decisions needed

1. **Scope of "Require the private path".** Scan-only, as labelled today, or every EVM action, as the
   `privatePathForbidsDirect` contract implies. This note assumes every EVM action, and the label and Settings section
   would then move out of "Scan privacy".
2. **Payer role.** Should a payer's Pay flow honour a merchant-oriented setting saved in the same browser? It is
   recommended, because a shared profile is common.
3. **Routing or refusing.** Should Pay route through the local proxy (recommended; it forwards JSON-RPC), or refuse and
   require an explicit one-time direct consent?
4. **BTC, Solana and TRON.** Should the requirement extend to them, which would need proxy endpoints per chain family?
