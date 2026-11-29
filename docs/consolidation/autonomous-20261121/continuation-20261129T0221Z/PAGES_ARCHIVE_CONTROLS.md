# Actual Pages archive: full-commit negative control

**Pass.** On 2026-11-29 at 03:10:25 UTC, the unchanged current-main verifier accepted the exact full source commit and rejected a different valid full commit against the **same downloaded deployment archive, extracted files and separately retained checksums**. Only the `--expect-commit` argument changed.

This is bounded evidence assistance to the existing Pages owner. No repository file, branch, PR, tracker, lease, workflow or deployment was changed. No build, archive recreation, browser, live endpoint or real-funds test was performed.

## Immutable inputs and source

Source/main: `0934ea094cb1db90293b74d2d1e9d9324e09a883`, freshly re-read before testing. Current-main AGENTS, stop-work, workflow and handoff instructions were read; all ten exclusions and shared-core requirements remain binding.

| Input | Exact identity |
| --- | --- |
| Hosted workflow | [Pages run 46140248213](https://github.com/djshellshoxxx/GhostPay/actions/runs/46140248213), main `0934ea...` |
| Deployment ZIP | Artifact **15264362977**, 818,091 bytes; SHA-256 `22cd29dfe7634d9217fdc7a62730118238e363afc701342edb012751d8ed2ae7` |
| Separate evidence ZIP | Artifact **15263814541**, 842,041 bytes; SHA-256 `cdf2903b248fc2cf5318a8a2f3aa591175a5a23a3b2e9ca13a7acf8a0ec1f68d` |
| Original extracted tar | SHA-256 `52f1869abb8e0660b46cbd0e1d6cc24bed2077606d4572815db8a68ffb79d0cd` |
| Separately retained SHA256SUMS | SHA-256 `f58340ce8f9163af01079771ad3777a0d17e49be4dd3cc5f1fe59d6088196787` |
| Unchanged verifier | `scripts/pages/verify-pages-artifact.mjs`, Git blob `56a1753d5181a6c5f9738ab62fd5f32911b6b516`, SHA-256 `1b745f52fb5a7333e5c2a3b27be199ece737fadee5a30a60d7c60b46068b0b67` |
| Current workflow source | `.github/workflows/pages.yml`, Git blob `f34c723c422fbfc42dff51eabd2848caa28b6bf0` |

Both downloaded ZIPs matched the pinned hashes and sizes returned by GitHub. The deployment ZIP contained the original `artifact.tar`; it was extracted with ordinary GNU tar and the workflow's `--no-same-owner --no-same-permissions` flags, without repackaging. The checksum file came from the separate immutable evidence ZIP, not the extracted deployment site. The copied verifier was verified against its Git blob before execution. Local execution used Node `v24.22.3` on Linux x86_64; this is a local verifier result, not a claim to reproduce the complete hosted Node 22 environment.

## Executed controls

The complete absolute commands, timestamps, exit codes, stdout/stderr and log digests are in `VERIFIER_PROOF.json`. From this evidence directory, their portable form is:

```sh
node source/scripts/pages/verify-pages-artifact.mjs archive-site separate-evidence/SHA256SUMS --expect-commit 0934ea094cb1db90293b74d2d1e9d9324e09a883
node source/scripts/pages/verify-pages-artifact.mjs archive-site separate-evidence/SHA256SUMS --expect-commit 70458ebe3ae4a5502d7c39ae25d37342dbde971b
```

| Control | Actual exit | Actual result |
| --- | ---: | --- |
| Correct full source SHA `0934ea...` | **0** | `Pages artifact verified: 17 files match trusted SHA256SUMS.` |
| Different full commit SHA `70458ebe...` | **1** | `build-info.json: unexpected source commit` |

The negative value is an existing Git commit, not a malformed or abbreviated SHA. Its only diagnostic was the expected source-identity mismatch; there was no checksum, missing-file or argument-format failure. Content snapshots before and after each invocation prove that all 17 extracted files, both ZIPs, the tar, checksums and verifier remained unchanged. The positive/negative commands differ only in their final argument.

## Existing owner and hosted evidence preserved

#762 remains merged as `70458ebe3ae4a5502d7c39ae25d37342dbde971b`. Its live description already records a wrong-full-commit rejection for an **older** PR archive, artifact 15243347491 with separate evidence 15242917995. That historical result was retained as history rather than attributed to the requested main archive. The two live #762 comments and the bounded set of relevant current-main Pages handoffs did not contain the requested artifact-pair control; the checked paths are recorded in `HISTORICAL_SOURCE_CHECK.json`.

For the requested run, uploaded-tar verification job **140990162819** succeeded. Its retained hosted log excerpt records both `17 files match trusted SHA256SUMS` and the expected `.nojekyll: listed file missing or unsafe` output from the existing missing-dotfile negative control. `HOSTED_MISSING_DOTFILE.json` preserves this evidence separately; no missing-dotfile test was rerun or weakened here.

The target run's historical metadata also records successful deployment and post-deployment smoke jobs. Those are prior hosted actions, not operations performed by this worker. This task did not visit the deployed endpoint or request another deployment. The archive's own evidence says lean demonstration build, zero bundled deployment manifests/payment-enabled chains and the shared-origin limitations. This identity control does not replace manifest review, ten-product exclusion verification, origin checks, signing, deployment approval or any other release gate.

## Evidence contents and limits

`downloads/` preserves the two exact immutable ZIPs; `artifact.tar` preserves the original uploaded tar; `archive-site/` is its unmodified extraction; `separate-evidence/` preserves the independent checksums and build evidence. Source copies, raw public GitHub metadata, local stdout/stderr and all content hashes are retained alongside this report. Temporary download credentials/URLs and private tracker content are absent.

This closes the requested **actual-archive expected-full-commit negative-control evidence gap** for the pinned artifact pair. It makes no new product, browser, deployment, public-payment or release qualification claim. The root coordinator's independent review and notification to the existing owner remain separate.
