# Documentation qualification record

Scope: new advanced-privacy specifications and research notes only, 2026-12-01. Product source, manifests, lockfiles, workflows, contracts, deployment configuration and runtime settings are unchanged by this task. Source baseline is `0934ea094cb1db90293b74d2d1e9d9324e09a883`; the task branch is `docs/advanced-privacy-specs-20261201`.

## Reproducible checks

Run from the repository root with Python 3 standard library:

```powershell
python docs/specs/advanced-privacy/validate_docs.py --report docs/specs/advanced-privacy/validation.json
git diff --check
git diff --cached --check
```

The first command returns nonzero on missing required lane documents, broken relative links/Markdown heading anchors, conflict markers or unclosed code fences. [validation.json](validation.json) records actual counts, errors, timestamp and source-document SHA-256 hashes. It counts immutable GitHub links but does not request external URLs or certify their contents. VALIDATION.md itself is excluded from the digest map to avoid recursive evidence hashing. This is a focused checker for this bundle, not a complete Markdown/CommonMark parser or a product test.

Executed structural check: exit 0, 14 Markdown documents, 103 local links/anchors, 118 distinct external links recorded and 73 distinct immutable GitHub links; zero errors. Existing repository secret scanner executed through Git Bash: exit 0, `OK: no committed env files or key material found.` That scanner excludes docs; its scope must not be described as a comprehensive review of the research text. Staged whitespace/scope and the bounded added-document secret-pattern check are recorded in the handoff after execution.

Root repository secret-scan command is `npm run ci:scan-secrets` (`bash scripts/scan-secrets.sh`). Run the existing script on the checkpoint where the required shell is available; record the actual result in the handoff. No secrets, credentials, private invoices, real keys, note witnesses, signed transactions or raw upstream account responses belong in this bundle.

## Independent AI source/spec reviews

Three separate research workers authored disjoint tracks. The confidential worker reviewed portfolio/composition/supporting specs and later research/checker details; the network worker reviewed shielded specs against the current implementation and shared contracts; the shielded worker reviewed confidential specs and their current source. These are complementary AI-assisted source/spec reviews, not a third-party audit, cryptographic review, penetration test or runtime test.

Corrections incorporated during review:

- Browser stage 1 indexer/transport integration already exists; only advanced retrieval routes are unwired.
- Payer/pool/confidentiality method names cannot substitute for precise protocol/version/capability evidence.
- Native pool SP-PAY is a public withdrawal to a stealth destination, not an amount-confidential internal transfer.
- Privacy Pools v2 source/SDK/keystore/recovery semantics cannot be mixed with the old v1-like adapter.
- Stale backups cannot reconstruct abandoned off-chain derivation reservations or rule out another restored writer; new allocation is blocked while ambiguous, with existing-holding recovery preserved.
- Local epochs/expiry map explicitly to shared contract types and units; payer persistent-authority/liability decisions are separately gated.
- Actual package licenses and audit scopes control reuse; README badges and manifest labels alone are insufficient when they conflict or license text is unavailable.
- The checker restricts report output to this bundle's `validation.json`, preventing accidental overwrite of a Markdown/source input through its report argument.

The source/evidence pins and unresolved follow-ups are in each RESEARCH.md and the shared [decision register](COMPOSITION.md#decision-register). This review did not prove absence of all spec defects or exhaustively read every historical module branch.

## Checks deliberately outside this checkpoint

No product unit/integration/browser suite, stress/fuzz campaign, upstream build, real-device benchmark, protocol deployment, live service liveness test or full-app security audit ran as part of this documentation change. The developer plans define those future checks and their acceptance oracles; they are not recorded as passed. Existing invoice/QR runtime checkpoints were qualified separately and are not requalified by these specs.

No feature is newly activated, no experimental holding is production-qualified and no unresolved decision becomes a default because a document was merged. Exact-head CI/review and legitimate integration ownership still govern any future merge. Owner review of protocol/service/license/release decisions remains necessary where the decision register explicitly identifies it; bounded research and local task preparation can continue independently.
