# Publication hygiene review

Checked **2026-11-29 02:57:29 UTC**. Scope: the existing `run29/qualification` and `run29/census` evidence only, including readable members of their ZIP and XZ/tar archives. **175 original files, 37,997,971 bytes**, were inventoried and hashed. All 175 original hashes were unchanged after review. No original evidence was edited, and no remote artifact, private page or external link was fetched for this review.

## Findings

**No temporary presigned artifact URL or unmasked credential was identified in this bounded review.** The scan found zero signed/token-bearing URL matches and zero GitHub-token, AWS-key-ID, Google-key, OpenAI-key, Slack-token or private-key-PEM pattern matches. The two downloaded main job logs were additionally inspected around credential-related lines: Git authorization and GH/GITHUB_TOKEN values are already masked as `***`; the API-key diagnostic contains secret names without values.

Saved artifact metadata uses ordinary public GitHub API artifact-download endpoints, without a presigned storage query or bearer value. Keep the public repository URLs, artifact IDs, run/job IDs, exact source hashes, synthetic fixtures and preserved original ZIP bytes as evidence.

The tracker pointer in STOP_WORK and the archive manifest was already present in public repository source. No newly retrieved tracker content is included. Public PR response bodies also contain ordinary ChatGPT/Claude attribution links; the review did not follow them or obtain any private conversation. The integration-lock `token` is the already-public cooperative nonce in the Git record, not an account credential. No unrelated private document or account content was identified.

This is a bounded source/publication review, not a guarantee against every possible secret encoding. There is **no identified privacy-driven file exclusion** in the inspected set.

## Compact inclusion plan

| Component | Files | Original bytes | Packaging recommendation |
| --- | ---: | ---: | --- |
| Qualification evidence, excluding the in-flight `permit/` subtree | 93 | 5,320,078 | One versioned tar.xz; an in-memory measurement at XZ preset 6 was 1,048,848 bytes |
| Census package, readable summary and one-pass #761 refresh | 7 | 1,140,499 | Retain the already verified census tar.xz plus the six listed sidecars |
| In-flight permit extraction | 6 | 122,163 | Add later as its own final source-pinned qualification section; this is a publication-boundary decision, not a credential finding |

The exact **100-file inclusion list**, byte counts and SHA-256 hashes are in `publication-hygiene-selection.json`. The seven census items are:

- `census-evidence-20261129T0227Z.tar.xz`
- `PACKAGE.json`
- `CENSUS_OWNERSHIP_REPORT.md`
- `REFRESH761_20261129T0250Z.md`
- `refresh761-20261129T0250Z-summary.json`
- `refresh761-20261129T0250Z-raw.json.xz`
- `refresh761-20261129T0250Z-manifest.json`

The census archive already preserves all 886 refs, all 174 open PRs, uncapped graph/path mappings, archive checks, source-review proofs and complete raw API payloads. Republishing its expanded raw copies, the older raw-cache version and the recovered baseline archive would add duplicate bytes; their original source locators and hashes remain preserved. Keep the initial artifact-verifier failure, corrected result and assumption note together so the validation history is reviewable. Keep the existing qualification manifest as historical evidence and create a new wrapper manifest for the final selection.

The two principal components total about **2.19 MB** before the final wrapper, this review and any later delta. Compression was measured in memory only; root will create the versioned bundle and publish it to the existing #380 ledger.

## Later ref delta

Root reported the claim-only branch `test/permit-postsign-expiry-donor-371d235-20261129` at `b2aa38a29fb13fab9c9a7a02c55c2f6c4aa5f754`. This hygiene task did not independently fetch that ref. Preserve the frozen 02:27 census and append the final ref/PR delta after publication of the new test candidate.
