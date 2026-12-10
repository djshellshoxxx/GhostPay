# P13 conservation and receipt verification, 2026-12-10

[PR #960](https://github.com/djshellshoxxx/GhostPay/pull/960) continues the dormant verifier landed in #901. The payer needs a pinned input attestation for a verified delivery. A chain reorganization still reaches the registry. Seller receipt evidence remains caller- and RPC-trusted. No confidential payment can be signed or submitted.

## Evidence by source revision

| Revision | Check | Recorded outcome |
| --- | --- | --- |
| `bc5382a2` | Base evidence suite and independent fee oracle | 24 tests and 34,523,064 model assertions passed. The old payer verdict accepted missing input signer pins. |
| `054f236d` | Initial pin fix | Two regression controls failed before the fix. Independent review identified a reorg signal masked by the first revision. |
| `fd4dc445` | Corrected payer, seller, and reorg tests | The reorg control failed before correction. All 27 evidence tests passed afterwards. All 83 package Node tests passed. |
| `fd4dc445` | Opt-in synthetic campaign | [170,000 cases](campaign.json), seed 131210, covering parser inputs, arithmetic, authorization binding and guarded verifier completions. Eight concurrent requests shared a mock seller receipt. The abort measurement includes waiting for batch observation. |
| `d24350e3` | Linux browser fixtures under self-only CSP | [Chromium](chromium-linux.json), [Firefox](firefox-linux.json) and [WebKit](webkit-linux.json) passed the four pin controls, 25 cross-tab races and 200 registry sequences each. All reported zero foreign page requests. Chromium and Firefox initially crashed in later stress phases under concurrent coverage load. Both passed isolated reruns. |
| `d24350e3` | Default-protection Tor Browser 16.0.4 | [Offline fixture receipt](tor-offline.json). The signed browser ran seven fixtures and the four pin controls. Transport and process-level egress remain separate gates. |
| `d24350e3` | Bounded local TFHE 1.5.3 via Node/WASM | [One real input-encryption round](tfhe-local.json), eight negative controls, verified receipt digest `65750100c40f82d3528143bcd20758c78ff5e53dc61238887eaf9829b4eeb72f`. Local key and 64-bit local CRS. The check concerns input proof validity and decryption. |
| `a21e2166` | Google Chrome on native platforms | [Windows](chrome-windows.json) and [macOS](chrome-macos.json) passed all four pin controls, 25 cross-tab races and 200 registry sequences. Clean source and identical served bundle digest verified independently from both [hosted artifacts](https://github.com/djshellshoxxx/GhostPay/actions/runs/48504369932). |
| `a21e2166` | Repository P13 release prerequisites | [Four local gates blocked and four user journeys unverified](release-prerequisites.json). The application has no P13 payment consumer. |

The complete local package run also exposed a missing upfront SDK handle length check, a regression test that treated a linked worktree as a primary checkout, and a killed worker in the 10,000-record store stress file. The first two have focused regression coverage. The PR records final full-package and CI outcomes separately. The repository's timing and workload budgets remain intact.

## Reproduce

Use the source revision in the receipt and install the pinned workspace dependencies with Node 22 or later. Build `@ghostpay/invoice-schema` first. From `packages/confidential-amounts` run:

```sh
../../node_modules/.bin/vitest run --maxWorkers=1 src/future/p13/settlement/evidence.test.ts
P13_CAMPAIGN_SEED=131210 ../../node_modules/.bin/vitest run --config src/future/p13/settlement/qualification/vitest.config.mjs
```

From the repository root run the browser harness with `node docs/agent-results/p13-cv/tools/browser-qa/run.mjs --browser firefox --output /tmp/p13-firefox.json`. Select `webkit`, `chromium`, or installed branded `chrome` for the other targets. Use a separate output path for each browser. Each completed run records the browser, Git state and served bundle digest. The Windows and macOS commands run in the P13 settlement receipt verification workflow.

From a clean checkout of `d24350e3`, reproduce the bounded TFHE run with:

```sh
node packages/confidential-amounts/qualification/tfhe-local.mjs /tmp/p13-tfhe --runs 1 --crs-bits 64 --concurrency 1 --seed 20261210000000012026121000000001 --require-clean
node packages/confidential-amounts/qualification/tfhe-verify.mjs /tmp/p13-tfhe/tfhe-local.json --require-clean --check-repo
```

## Release decision

Keep P13 disabled. CT-1 fixes its fee at 25 basis points and has no transaction-intent nullifier or independently verifiable proof of encrypted value conservation. The pinned SDK's signed input envelope contains handles, signatures and extra data. Its evidence does not establish the settlement equation. The withdrawal relation in #859 does not establish it either. Exact SDK source was inspected because Context7 served current FHE documentation for the historical pins. No dependency changed.

Owner decisions cover the fee basis, rounding, dust, fee replacement and the future authorization/archive lifecycle. A new router or ZK relation needs design approval. Reviewed network pins, the FZ-01 storage residual, end-to-end recovery, native Tor transport qualification, and professional cryptographic/contract review remain open. The full [protocol specification and decision request](../../../future/modules/P13-confidential-amounts/SETTLEMENT-VERIFICATION.md#8-blocked-requirements-and-approval-request) records the boundaries for each requirement. #944 owns the native arithmetic campaign.
