# Deploy-preflight safety and L2-I4 salvage (2026-12-03)

Branch `salvage/deploy-safety-20261203`, draft PR #834, base main `09af80e3`. Worker W-G. The lead session merges.
These results come from a local run, not hosted CI. Nothing was deployed, and no contract source or bytecode changed.

## Ported

| Source | What | Notes |
|---|---|---|
| #217, #255 (deploy parts) | Nonzero-fee `DeployPolicy` needs `FEE_TOKEN_FREEZE_ACK` and the `FEE_TOKEN_FREEZE_ACK_CONFIG` digest; `pre-deploy-check.sh` mirrors it | #255 supersedes #217's offline-only rule. #217's invalid-fee message fix is kept. |
| lead follow-up | `pre-deploy-check.sh` refuses non-EIP-55 addresses and fees above uint256 on every path | `pre-deploy-static-parity.test.mjs` |
| #763 | `MythrilFactoryPostFeeRead.t.sol` | Test only, no disposition claim |
| #720 (web only) | L2-I4 two-provider manifest read-back before Pay, Sweep, Scan and the Pay re-check | Canonical announcer pinned where known; private-path gate; tests fail with the gate removed |
| #442 | `fee-log.forensics.test.ts` | Runs only with `CT_C2_FORENSICS=1`. The #442 privacy review is still open. |

## Not ported (owner decisions)

- #255 Mythril disposition schema, checker, evidence and CI edits wait on PR #819.
- The #720 router entry point `payERC20WithPermitAndBuffer` (ADR-0030), with its invariant, echidna and gas changes and
  the `txGuard` method. Spec 13 §2 on main still calls it a deferred contract change that needs re-audit.

## Follow-ups for other branches

- **#819:** `packages/contracts/test/MythrilFactoryPostFeeRead.t.sol` is now added here as well (add/add). #819 must
  rebase onto it and keep this test, or drop its own copy.
- **Superseded:** `apps/web/src/lib/deployment.ts` and `deployment.test.ts` are removed, together with the
  `hardening.test.ts` cases that imported them (the only importers). This supersedes
  [the 2026-11-24 deployment-diagnostic recovery](DEPLOYMENT_DIAGNOSTIC_RECOVERY_20261124.md) source.
- **Pre-existing, not changed:** `pre-deploy-check.sh` prints raw environment values in its configuration summary.
