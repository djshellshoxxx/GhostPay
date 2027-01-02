---
paths:
  - ".github/**"
  - "scripts/release/**"
  - "scripts/pages/**"
  - "package.json"
  - "package-lock.json"
  - "THIRD_PARTY.md"
---

# CI, dependencies & release gates scoped rules

- **Supply chain:** Pin every GitHub Action by full commit SHA with a version comment (`bash scripts/check-actions-pinned.sh`). Pin runtime dependencies to exact versions and update `THIRD_PARTY.md`. All packages are `UNLICENSED`; never vendor GPL/AGPL code into the repository.
- **Required security & release gates:**
  - Secrets: `bash scripts/scan-secrets.sh`
  - Privacy retention: `node scripts/release/verify-core-privacy-retention.mjs` (asserts verbatim owner-clarification phrases in [AGENTS.md](../../AGENTS.md) — never paraphrase or truncate them)
  - Exclusions: `node scripts/release/verify-release-exclusions.mjs` and `node scripts/release/verify-paused-exclusions.mjs`
  - Script tests: `node --test scripts/tests/*.test.mjs scripts/agent/*.test.mjs`
- **Reproducible lean qualification:** `scripts/qualify-lean.sh` two-build SBOM checks require `npm 10.9.x` on `PATH` (`npm 12+` omits `cdx:npm:package:path` on workspace SBOM entries).
- **Wording invariants:** Never claim anonymous, unlinkable, audited, deployed, hosted, or mainnet-ready ([privacy-limits.md](../../docs/user/privacy-limits.md)).
