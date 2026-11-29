# Beta acceptance work — 2026-11-28

Engineering checkpoint for the owner's order **#4 → #1 → #2 → #3 → #5 → #6**. This is not release approval. Refresh every head and result before integration.

## Source and integration

- Main inspected: `0934ea094cb1db90293b74d2d1e9d9324e09a883`.
- Recovery/navigation candidate: [#789](https://github.com/djshellshoxxx/GhostPay/pull/789), commit `8ce1298ffe1aeec26525e8da42921593b489e6af`, tree `72175dc856dd1997672b4a90b1c52e54c5c7df6d`. It composes #770, #773, #779 and #776 with two interaction corrections. Hosted qualification of this head completed with 42 successful checks and three expected release/deployment skips. This supersedes the pending hosted status in the earlier [composition evidence](../ai/OWNER_ORDER_STAGE4_20261128.md); a later combined candidate still needs its own qualification.
- Scanner/recovery: [#784](https://github.com/djshellshoxxx/GhostPay/pull/784), head `3f3e69cb0d21033e149d4a0f56852ca874929408`. Separate corrective draft [#792](https://github.com/djshellshoxxx/GhostPay/pull/792), current head `4c8b0b27d5c0b351bce83b4c664aaead3a6064e1`, preserves the original branch/donors. It repairs synthetic storage and lock/replay/disclosure acceptance tests, without changing production code. The initial local coverage run had 4,870 passes, one failure and 49 skips. After correcting the real-vault cancellation test's bounded read-start wait, the complete command passed: 4,871 covered tests passed, 49 skipped, all coverage thresholds met, then four no-coverage tests passed. Hosted qualification completed with 36 successful checks and three expected release/deployment skips. Full/lean browser jobs passed (213/200 passes; three/six skips), including historical replay and private-checkpoint recovery.
- A merge analysis of the reviewed local recovery/navigation and scanner candidates found only an additive `docs/ai/ACTIVE_WORK.md` conflict; application files auto-merged. No combined candidate was run or merged into main. Preserve both ownership records and qualify the final combined application through the integration gate.
- The integration lease remains held. Elapsed time or a passing draft does not release ownership. This record changes no deployment, payment activation or publication gate.

## #2 — Payment, testnet and independent recovery

The target is one complete approved EVM chain/asset route: create → pay → discover → verify evidence → recover in a fresh profile → spend. Local mock tokens, Anvil transactions, public-testnet transactions and installed wallet interactions are different evidence classes.

| Evidence | Current checkpoint | Next requirement |
| --- | --- | --- |
| Portable backups/reader | #789 composition: 67 portable-format/property and 24 independent-reader cases passed, plus focused web tests. | Qualify the final integrated candidate. |
| ERC-20 browser recovery | #753 at `6bb0d3de76d863470d66040f184b7f961072f0df`: 43 successful checks, three expected skipped release/deployment jobs. Six browser/mode lanes use disposable Anvil tokens. | Review/integrate through the legitimate gate; qualify resulting bytes. |
| Sweep review/live expiry | Original #772 at `2d93f65db2cd6fa9ed313635011952ccc42e5a9f` has two redundant test-cast lint failures; isolated [#794](https://github.com/djshellshoxxx/GhostPay/pull/794) removes them. Original #774 at `329e59eb2272d46c4548c1da2db967a5134848ca` has a stale post-broadcast browser assertion; isolated [#793](https://github.com/djshellshoxxx/GhostPay/pull/793) checks the absent signing control and disabled review control. Both follow-up heads passed hosted qualification. | Select and review one carrier design, retain deadline and no-stale-signing assertions, and qualify the final integrated source. These repairs do not establish external-wallet recovery acceptance. |
| Public testnet | No external payment/recovery evidence produced here; demonstration has no enabled chains. | Approved deployment, signed manifest and operator-controlled funded test wallet. |
| External wallet | Portable-reader/synthetic-wallet results do not qualify an installed wallet. | Import a disposable payment key and spend the original payment; record versions and public evidence. |
| Release | Signing, analyzer, provenance, exclusion and publication gates remain. | Complete them for the final candidate; old runs do not qualify changed bytes. |

**Sweep dependency distinction:** #772 and #774 are competing implementations, not stacked fixes. #772 recomputes and binds a reviewed transaction digest, fee budget, proceeds and simulation. #774 targets `primary/sweep-review-20261128` and adds live expiry checks to its different `signReviewedDirectSweep` API, which #772 does not contain. Their original branches remain preserved. Keep their qualification corrections separate; select and review one carrier design before combining signing behavior. Independent external-wallet recovery acceptance can be prepared without silently choosing or merging both designs.

The corrections preserve that separation. #794 at `519777adc6851523efa5dd25e05e3a558ff54bb1` has the same tree as reviewed local `11f4ece1`; focused lint, web typecheck and all 89 affected lifecycle tests passed. Hosted qualification completed with 33 successful checks and three expected skips. #793 at `0f6d50de8fa8844aed7dbba0c86c9cfdc3fae18f` has the same tree as reviewed local `88a57f58`; affected lint, web typecheck, lean build and its 18-file bundle scan passed. Its hosted qualification completed with 30 successful checks and three expected skips. Full/lean browser jobs passed with 205/192 passing tests and three/six skips; all eight core-journey cases ran successfully in each profile. Its transaction fields, recovered signer, transaction hash, journal progression and final single-broadcast assertions remain. Neither changes production signing logic; neither was exercised in a local browser. Refresh these heads and results before integration.

### Prepared external execution

Follow the existing [Pages qualification](../pages/README.md#external-testnet-qualification), [testnet runbook](testnet-runbook.md) and [release gates](release-candidate-qualification.md). Select one approved Sepolia or Base Sepolia route already supported by the app. This preparation does not authorize more chains, a hosted relayer or public payment activation.

1. Record candidate commit, served hashes, build profile, manifest digest, chain ID and RPC origin. Verify the artifact before entering disposable test keys. Keys, seeds, passphrases and encrypted secret exports never belong in evidence attachments.
2. Save and verify the actual encrypted seller keystore. Create a signed fixed-amount invoice; record its public digest and asset. Check protocol and network fees separately.
3. Pay once with the named external wallet; retain public transaction hash, router, one-time destination, amount and fee result. Exercise a rejected request without broadcast and an interrupted request whose result remains unknown/pending.
4. Discover through the consented RPC route; verify inclusion/finality and the bound receipt. Exercise outage and explicit retry. Retain sanitized method/parameter classes, not full invoices or credentials.
5. Close original contexts. Restore only the retained backup in a clean profile, confirm identity and rediscover the **original** payment. Recover its single-payment key locally, import into the named wallet, confirm its address and spend that original payment to a disposable destination. Keep recovery secrets out of recordings.
6. For ERC-20, record the native gas top-up and its public link separately. Qualify the actual token/approval/permit behavior. A native-coin pass does not qualify tokens. Preserve sweep review, expiry and session-change checks.
7. Attach source-pinned redacted evidence and the agreed interruption outcomes. Missing identity binding, hidden failures or unverified bytes leave the route **not qualified**.

### Execution record

| Field | Current value |
| --- | --- |
| Status | **Prepared; external execution not performed** |
| Final commit / artifact hashes | Requires final integration and selection |
| Chain / manifest / router | Not supplied for this qualification |
| Device / OS / browser / wallet versions | Not executed |
| Payment / recovery-spend hashes | None produced |
| Original payment preserved after recovery | Not externally tested |
| Rejection, outage, account/network-change and retry evidence | Pending external execution |
| Fees and recovered/spent amounts | Pending external verification |
| Redacted evidence location / independent reviewer | Pending |

Do not fill a missing external result with a fixture result. Keep release approval separate.

## #3 — Device and P14 qualification

Device/browser failure triage and the remaining P14 evidence review have started. Passing a viewport profile is not a physical-device result.

| Qualification | Evidence required before a pass |
| --- | --- |
| Browser engines | Exact source/build and engine versions; all required journeys; no concealed retries or unclassified skips. |
| Android device and wallet | Physical device/OS/browser/wallet versions; actual file picker, background/foreground lifecycle, storage, camera optics and wallet handoff. Label emulators separately. |
| iPhone/iPad and installed browsers | Physical OS/browser/app versions; downloads, Files picker, interruption and wallet handoff. Playwright WebKit and Apple Simulator remain distinct evidence. |
| P14 endpoint/method disclosure | Sanitized trace covering startup, broad scan, matched-payment verification, optional token lookups, balance/sweep and secondary providers; compare actual requests to displayed disclosure. |
| P14 cross-document revocation | Two actual browser documents: change/revoke shared consent in one, attempt a read in the other, require no stale-authorized request and fresh explicit consent for retry. Synthetic storage events alone do not qualify this. |
| P14 cancellation/completion | No follow-up lookup after cancellation or seller/route/session change; incomplete, lagged and indexer-truncated scans retain truthful caveats; preserve safe replay. |
| Tor/network claims | Separately qualify actual Tor Browser/network behavior before making that claim. The page cannot force a wallet extension to use its route. No live Tor pass is claimed. |

Physical devices, installed external wallets and a live Tor route have not been demonstrated in this work. Their rows remain open. Use #783's device lab and #782's mobile harness as source-pinned tooling where suitable; historical evidence does not qualify a different build. #782 remains outside #778's separately authorized one-release scope.

Draft [#790](https://github.com/djshellshoxxx/GhostPay/pull/790), current head `c3602a9c4e05cdec54908bf7d472d7a1a25c8b26`, carries #783's QA tooling plus the bounded repair: a fixed snapshot/route map for the QA server, closed content-type values, explicit TLS 1.2 minimum and the five required action-version comments. Ten local functional tests and independent source review of the complete 13-file QA-only change passed. The draft now targets main to obtain fresh analysis; the original branch is preserved.

All 37 resulting-head checks succeeded, with none pending, failed or skipped. CodeQL reported no new alerts in changed code, all five hosted native desktop jobs passed, and the 126-pin policy check passed. Full/lean browser jobs passed (210/197 passes; three/six skips). The workflow records its tested merge commit `63e3a28c673d1d9d0251e7e64fcbedfe6018fc27`, whose tree matches the candidate. This does not qualify physical phones, installed-wallet return paths or live Tor. #782's unresolved emulator/simulator timeouts remain separate from demonstrated application failures.

## Documentation and fee follow-through

Priority #5 refreshes feature/privacy descriptions against implemented source and actual deployment, distinguishing experimental, deferred and unqualified capabilities. Priority #6 retains **0.25% (25 basis points)** through beta. See [fee policy](../product/BETA_FEE_POLICY.md) for later evaluation. Editing display text cannot change the contract fee.
