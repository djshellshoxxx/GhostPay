# @ghostpay/ux-connect

Pure client-side ESM TypeScript logic (no DOM, no network, no runtime dependencies; clock, transport, and signing primitives are injected) implementing three approved core wallet-connectivity and signing-safety specifications:

- `compat.ts` (`smart-wallet-compat`): `classifyAccount`, `isContractAccount`, `choosePath`, `pollPolicy`, `evaluateWait`, `assessAccount`, `validateMatrix`, `parsePendingRef`, `isVerifiable`, and the `PendingWaitSession` proposal-to-`txHash` resolution lifecycle (`createPendingWait`, `resolvePendingProposal`, `advancePendingWait`).
- `hwsigner.ts` & `signer.ts` (`hw-signer`): strict transaction & EIP-712 clear-signing display builders (`describeTx`, `describeTypedData`, `describeRequest`), risk descriptions (`describeSigningRisk`), hardware error taxonomy (`classifyHwError`), session state machine (`createSignSession`, `advance`), closure-isolated `createInMemorySigner`, and review-gated `createGuardedSigner`.
- `wcsession.ts` & `wcprovider.ts` (`wallet-connect`): exact 5-method allowlist, namespace/settlement validation, origin binding, request/response validation, pairing URI parsing & secret redaction, fail-closed opt-in `relayGate`, and transport-injected EIP-1193 `createWcProvider`.
- `hex.ts`: shared strict hex, address, bytes32, uint256, safe chainId, object-graph, display-text hygiene, and canonical low-s signature validators (`Result`).

## Specifications and Wiring

- Specs: `docs/remote/usability/specs/{smart-wallet-compat,hw-signer,wallet-connect}.md`
- Wiring plan: `docs/remote/usability/wiring/ux-connect.md`
- Deviations & unverified boundaries: [`DEVIATIONS.md`](DEVIATIONS.md)

## Verification Boundaries

This package is verified locally with unit, integration, stress (`>= 25,000` ops), seeded property/fuzz (`>= 50,000` cases), and native browser ESM tests (Chromium, Firefox, WebKit). No physical hardware wallet (Ledger/Trezor), live WalletConnect relay, external mobile wallet, or Tor Browser was exercised; `apps/web` wiring stays deferred to a dedicated post-merge wiring step.

## Checks

`npm run typecheck --workspace @ghostpay/ux-connect && npm run lint --workspace @ghostpay/ux-connect && npm run build --workspace @ghostpay/ux-connect && npm test --workspace @ghostpay/ux-connect` (V8 coverage thresholds: `95/90/95/95`).
