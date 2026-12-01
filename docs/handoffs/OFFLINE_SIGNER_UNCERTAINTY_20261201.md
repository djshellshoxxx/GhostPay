# Offline signer expiry and uncertain-effect specification amendment

Branch: `docs/offline-signer-unknown-effect-20261201`; base `4dda7bafef39e3a8e7d113609c8cfacf1337f794`. Documentation only. The CP-5 source/evidence branch remains frozen; no runtime, tool, legacy-spec, contract, dependency, workflow, deployment or feature-activation change.

## Verified conflict and correction

Legacy [idea06](../specs/ideas/06-watch-only-airgapped-signer.md) §3/§9 proposed automatically discarding/repeating expired exchanges and requiring a new request after nonce-used/service rejection. Its own §5.2/§6.1 distinguishes a request/review window of up to 15 minutes from a signed relayed-sweep deadline up to 30 minutes, while a direct signed transaction uses chain/account nonce binding. Local expiry therefore cannot establish revocation or absence of an earlier effect. These are proposal values, not newly accepted limits.

The modern [S06 amendment](../specs/advanced-privacy/SUPPORTING_PRIVACY.md#s06--watch-only-scanning-and-offline-signer) explicitly applies [COMMON §5](../future/modules/COMMON.md) and [COMPOSITION C05/C07](../specs/advanced-privacy/COMPOSITION.md). It preserves the legacy document as history and provides the controlling uncertainty rules:

- Separate review/session liveness, quote expiry and every signed protocol deadline.
- Preserve minimal authenticated evidence under the approved encrypted recovery/retention policy; never move spending secrets or one-time private keys online.
- A revoked callback cannot render, save, sign or submit. A late artifact needs a new authorized recovery-only import, bound to the original request/profile/chain/intent.
- Timeout, nonce-used/rejection, cancellation and expiry do not justify automatic new authority or duplicate payment. Reconcile possible prior effects or establish the accepted protocol's duplicate-prevention rule before a separately reviewed replacement.
- A provably unsigned, undispatched draft can be discarded; unknown signed effects remain recoverable.

S06-D1–D3 now specify lifecycle/evidence mapping, guarded recovery imports/replacements and required qualification work. S06-E1–E7 provide observable oracles for unsigned expiry, late-but-live signatures, lost successful submission responses, revocation/reload races, past deadlines with possible prior inclusion, malformed/wrong-domain evidence, storage failures and unavailable providers.

## Review and checks

- Independently reviewed against the full legacy idea06 and existing COMMON/COMPOSITION contracts; no actionable correction remained.
- Existing `validate_docs.py` run without `--report`: **14 Markdown documents, 105 local links, 73 immutable GitHub source links, zero errors**. External links were recorded, not fetched by this structural checker.
- Focused handoff links, staged whitespace and existing repository secret policy checked before publication. No validation report or historical spec was overwritten.
- No runtime tests, signer/device tests or cryptographic qualification were executed or implied by this documentation amendment.

The offline-signer registry entry remains **blocked**. Envelope/authentication/allowlist, accepted adapter, encrypted recovery/retention and offline-origin decisions remain gates. Private fee outputs already have detailed engineering/developer contracts but still require an accepted protocol/authority/recovery solution; no duplicate spec or invented implementation was added.

Integrate this amendment through normal review and legitimate integration ownership. The separate CP-5 hosted CI has an external Foundry attestation-download failure after one bounded retry; its source and the held main integration lease were not changed by this work.
