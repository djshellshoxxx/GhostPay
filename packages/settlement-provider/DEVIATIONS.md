# Deviations from the GP-RAILGUN-01 W2 brief

Intentional departures and additions, each with the reason. The brief is the coordinator's task text of 2026-12-16.

| # | Brief | Implemented | Reason |
|---|---|---|---|
| 1 | Amount bound "<= 2^120" for RAILGUN | `UINT120_MAX = 2^120 - 1`, configurable per provider via `descriptor.maxAmount` (1..2^256-1) | 2^120 does not fit a `uint120` note value; matches `MAX_UINT120` in `external-pools-railgun/src/abi.ts` |
| 2 | `PrivacyGuarantees` per operation | Per operation **and** submission mode | Self-submission reveals the user's public wallet; relayed submission reveals data to the broadcaster or relayer. One table per operation would hide that difference |
| 3 | Capabilities as an enum with a report | Operation reports also carry `submissionModes` | A RAILGUN shield or a Privacy Pools deposit/ragequit cannot be relayed; a withdrawal can. Without it the contract would imply identical transaction models |
| 4 | Operation names shield/unshield/ragequit | Neutral names `deposit`, `private-transfer`, `withdrawal`, `exit-to-origin` | Provider-neutral contract; the README maps each provider's terms. `exit-to-origin` only reports a path; exit transactions stay with `@ghostpay/external-pools` |
| 5 | Fee kinds list | Unchanged list; `broadcaster` also covers Privacy Pools relayer fees; a relayed operation must disclose a `broadcaster` component | Keeps the closed list the brief gave while never letting a relayed fee go undisclosed |
| 6 | `exactness` field on fee components | The amount union's `kind` (`exact` / `bounded` / `unknown`) is the exactness | One source of truth; a separate field could contradict the amount |
| 7 | — | `grossAmount` of a fee disclosure must equal the intent amount and asset | Binds the reviewed amount to the provider's quote |
| 8 | Eligibility `authorizes()` | Also requires a fresh result (`now`, `maxAge`) and refuses future-dated results | A verified status can go stale (lists change); fail closed |
| 9 | Journal codes | Added `JOURNAL_UNAVAILABLE` | A storage failure must stop the flow, distinct from a version conflict |
| 10 | "release only on terminal states" | `release` marks a terminal record released; the digest can never be acquired again | One authorization per digest, ever; a retry is a new intent |
| 11 | Activation record `{approvalId, scope, chainIds, expiresAt}` | Plus: at most 90 days validity, test doubles only on 31337, any mainnet in the record refuses it | Prevents a silently permanent approval and synthetic providers on public testnets |
| 12 | Asset status values | Non-local chains require `owner-approved` to resolve; `synthetic` and `testnet-candidate` resolve only on 31337 | No asset is approved for any public testnet (GP-CS-01 D2) |
| 13 | Checksummed address format check | Lowercase canonical; mixed or upper case only with an injected `ChecksumValidator` | No keccak in this package (no custom cryptography, zero dependencies) |
| 14 | Module list | Added `mock.ts` (MockProvider, fixtures) and internal `input.ts` (dense-array guard) | Keeps `conformance.ts` framework-only; holes in untrusted arrays were silently skipped before the guard (found by `robustness.test.ts`) |
| 15 | `ProviderMaturity` | `test-double`, `research`, `testnet-candidate`; no production value | Describes GhostPay's integration, which is pre-audit and dormant |
| 16 | Wording | `assertNoForbiddenClaims` refuses anonymity, untraceability and unlinkability claims, including negations and "anonymity set" | Repo invariant: never claim anonymity; a keyword filter cannot tell negation apart |
| 17 | `SettlementProvider` "methods" | Function-valued properties (no `this`) | Providers are plain objects; avoids unbound-method hazards (lint rule) |
| 18 | — | Lifecycle owns the `OPERATIONS` and `SUBMISSION_MODES` vocabulary | Breaks a runtime import cycle (`portability.test.ts` checks for cycles) |
| 19 | — | No authorization orchestrator | Out of the brief's module list; the README gives the gate order for adapters |
| 20 | Source size target < ~1500 lines | 1,741 lines including JSDoc; 1,276 code lines (non-blank, non-comment) | Doc comments carry the security contract; code itself is within target |

## Unverified

- Privacy Pools v2 capabilities and transaction model: not characterized.
- RAILGUN `exit-to-origin` (self-broadcast unshield to the original shielder during an incomplete PPOI period): from docs
  quoted in W1 research only; enforcement in engine code not read.
- Whether RAILGUN self-submission can spend funds that are not PPOI-valid.
- Tor Browser behaviour per security level (WebAssembly, IndexedDB persistence, WebSockets).
