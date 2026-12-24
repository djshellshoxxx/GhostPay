# `@ghostpay/ux-connect` Completion, Security Hardening & Qualification Handoff

- **Mission:** `GP-CORE-INDEPENDENT`
- **PR / Branch:** `#949` / `feat/ux-connect-wallet-security`
- **Base `origin/main`:** `ff5588a695ba99ef70371540a12f297da212af27` (initially branched from `27b2acd0ea2098636ec3c8c69916eb649faa5bf1`)
- **Status:** `MILESTONE_8_QUALIFIED` (ready for Milestone 9 hosted CI verification & merge)
- **Authoritative Specs:**
  - `docs/remote/usability/specs/smart-wallet-compat.md` (`SMART-1`..`SMART-5`, `T-1`..`T-3`)
  - `docs/remote/usability/specs/hw-signer.md` (`HWSIG-1`..`HWSIG-4`, `T-1`..`T-2`)
  - `docs/remote/usability/specs/wallet-connect.md` (`WALLE-1`..`WALLE-6`, `T-1`..`T-4`)
  - `docs/remote/usability/wiring/ux-connect.md`
- **Stop-Work & Architectural Compliance:**
  - Respects `docs/ai/STOP_WORK_20261125.md` (`F01/F02/F04/F08/F09/F11/F12/F13/F14/P07` excluded; `P13/P14/F18` untouched).
  - Pure client-side ESM TypeScript, zero runtime dependencies added, no hard-coded relay or project ID, no backend/relayer/DB/contract changes, static GitHub Pages & Tor/HTTPS compatible.
  - `apps/web` intentionally untouched (library remains dormant until post-merge single-session wiring per `docs/remote/usability/wiring/ux-connect.md`), maintaining zero overlap across all open PRs.

## 1. Delivered Implementation (`packages/ux-connect/`)

1. **Opt-In WalletConnect v2 EIP-1193 Provider (`src/wcprovider.ts`, `WALLE-1`..`WALLE-4`, `T-1`..`T-4`):**
   - Transport-injected `createWcProvider` with `WcProviderError`, `WcEip1193Provider`, `WcRelayTransport`, and optional inbound `onEvent` (`accountsChanged`, `chainChanged`, `disconnect`).
   - Snapshots `RelaySettings` once and enforces `relayGate(settings) === 'ok'` with zero transport calls before opt-in (`T-4`).
   - Strict 5-method allowlist returning `{ code: 4200 }` (`T-1`); strict per-request response-ID binding (`SEC-01`), chain/origin/account/signature validation (`T-2`/`T-3`), validated `AbortSignal` cancellation, bad-clock isolation, re-entrancy-safe `close()` cleanup, and pairing-URI secret clearing.
2. **Hardware Signer Boundary & Reviewed Signing Orchestrator (`src/signer.ts`, `HWSIG-1`, `HWSIG-2`, `HWSIG-4`):**
   - `createInMemorySigner`: copies 32-byte key into closure, checks secp256k1 key range `1 <= key < N`, wipes ephemeral call copies in `finally`, catches 32-byte key-return bugs via 65-byte low-s signature validation (`HWSIG-2`), and zeroizes on `destroy()`.
   - `createGuardedSigner`: builds and freezes `SignSession` / `SigningDisplay` *before* user review and signs ONLY the frozen snapshotted request (blocking TOCTOU and Proxy `get`-trap smuggling), enforces explicit `blindSigningAcked: true` on `display.blind || warnings.includes('nested-structure')`, checks expiry & canonical low-s signature before racing `recoverAddress` against abort/destroy, and discards late signatures.
3. **Smart-Wallet Pending Proposal Resolution Lifecycle (`src/compat.ts`, `SMART-1`..`SMART-5`):**
   - `createPendingWait`, `resolvePendingProposal`, `advancePendingWait`: enforces `SMART-3` (off-chain `safeTxHash` / `userOpHash` cannot confirm/revert until resolved to a single 32-byte `txHash`), rejects pre-resolution receipts and equivocation, transitions resolved proposals to `'waiting'`, and fails counterfactual contract/4337/async wallets safe to `approve` + unbounded polling.
4. **Hardening Across `src/hex.ts`, `src/compat.ts`, `src/hwsigner.ts`, `src/wcsession.ts`:**
   - Plain-object deep-freeze cloning with depth/node/string-byte caps, strict `uint256` Permit parsing, `EIP712Domain` field enforcement, `U+2028`/`U+2029`/BiDi/invisible-padding display hygiene, non-recursive `redactPairingUri` across queries/fragments/nested deep links, and SSRF-hardened `relayGate` blocking private/CGNAT/multicast/reserved IPv4, shorthand IPs, `localhost`/`*.localhost`/`*.local`/`*.internal`/`*.arpa` while preserving `.onion`.
5. **Documentation (`packages/ux-connect/DEVIATIONS.md`, `packages/ux-connect/README.md`):**
   - Records spec deviations and unverified device/relay/Tor boundaries honestly.

## 2. Qualification Evidence (Machine-Readable: `docs/handoffs/ux-connect-evidence/summary.json`)

| Milestone | Scope / Command | Commit | Verified Result |
|---|---|---|---|
| **M1 Baseline** | `npm test --workspace @ghostpay/ux-connect` on `27b2acd0e` | `4a96b4580` | 8/8 files, 173/173 tests, V8 99.63/99.34/100/100% |
| **M2–M3 Functional & Integration** | `typecheck`, `lint`, `build`, `test --coverage` | `97faeed2d`, `babb2d6c9`, `2f8911ca1` | Red-first TDD across all hardening + new modules; 173/173 baseline preserved |
| **M4 Stress Campaign** | `src/ux-connect.stress.test.ts` | `153b4adb2` -> `56ab58e28` | **30,500 ops** (`10k` compat + `10k` hwsigner + `5k` wcsession + `500` signer + `5k` async WcProvider), **0 failures**, `4.80s` |
| **M5 Fuzz Campaign** | `src/ux-connect.fuzz.test.ts` (`fast-check@4.10.2`) | `153b4adb2` -> `56ab58e28` | **51,000 seeded cases** (`2026120901`..`2026120906`, incl. `1,000` stateful model sequences), **0 failures**, `13.55s` |
| **M6 Security & M7 Bug Audits** | Separate read-only subagents (`9229f417`, `a35b80e5`) + Independent Re-Audit (`674d63ad`) | `c9dac9d00`, `157d0bf66`, `56ab58e28` | **PASS** — all Critical/High/Medium findings closed across 3 rounds (`0 Critical, 0 High, 0 Medium` remaining); 14 audit regression suites added |
| **Full Package Gate** | `typecheck`, `lint`, `build`, `test --coverage`, `ci:scan-secrets` | `56ab58e28` | **15/15 files, 234/234 tests PASS**, V8 **95.40% stmts / 93.08% branch / 99.36% funcs / 97.32% lines** (thresholds `95/90/95/95`), secret scan exit `0` |
| **M8 Native Browser QA** | `node packages/ux-connect/scripts/browser-qa.mjs` | `56ab58e28` | **84/84 PASS** across native **Chromium `156.0.8078.4`**, **Firefox `157.0`**, **WebKit `27.2`** × desktop `1280x800` & mobile `375x812`, keyboard `Tab`+`Enter`, offline mode (`setOffline(true)`), strict CSP, **0 console errors, 0 page errors, 0 external requests** |

## 3. Honest Verification Boundaries & Remaining Limitations

- **Not executed locally:** Native Tor Browser binary (not installed locally; pure client-side ESM, strict CSP, zero external egress, and `.onion` relay acceptance are verified), physical hardware wallets (Ledger/Trezor/GridPlus), live WalletConnect v2 relay, and live Safe/ERC-4337 testnet transactions.
- **Internal audits:** AI-assisted independent security and correctness audits do not replace an external human security audit.
- **Dormant library boundary:** `apps/web` is intentionally untouched to keep zero overlap with active web lanes; post-merge wiring follows `docs/remote/usability/wiring/ux-connect.md`.
- **Residual Low items:** Minor defense-in-depth notes (e.g., canonical JSON re-serialization vs forwarding raw validated JSON in `wcsession.ts`, exposing opt-in `requirePeerUrl` on `createWcProvider`) are non-blocking and documented for future hardening.
