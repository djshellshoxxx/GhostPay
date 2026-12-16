# Supply chain check

Worker W5, 2026-12-16. Branch `tor/w5-privacy-audit`, base `main` `d428dffc57472149bf64bfced016965a972e3b7a`.
Scope: the Tor-compatibility mission (five branches W1 to W5) must add no runtime or dev dependency, because
`package-lock.json` is a merge hotspot. This file records the checks and results. It is not a full software bill of
materials and it does not replace `THIRD_PARTY.md`.

## Verdict

- **No new dependency on any of the five branches.** `package.json`, `package-lock.json`, any workspace `package.json`,
  `THIRD_PARTY.md`, `.npmrc` and `.github/**` are unchanged on W1, W2, W3, W4 and W5.
- `npm audit --omit=dev`: 0 vulnerabilities.
- Lockfile: every entry has an integrity hash, every non-workspace entry resolves from `registry.npmjs.org`, no git or URL
  dependency.
- Registry signatures verify for every installed package.
- Every GitHub Actions `uses:` is pinned to a full commit SHA.

## Checks and results

All run from `/home/user/ghostpay-wt/w5` after `npm ci --ignore-scripts` and `npm run build:libs` (both exit 0), on
2026-12-16 with Node v22.23.5.

| Check | Command | Result |
|---|---|---|
| Production vulnerabilities | `npm audit --omit=dev --json` | Exit 0. info 0, low 0, moderate 0, high 0, critical 0. Dependency counts: production 292, development 524, optional 41, peer 13, total 820. The advisory service was reachable through the proxy, so this is a real query, not a cache. |
| Registry signatures and provenance | `npm audit signatures` | Exit 0. 654 packages have verified registry signatures. 218 packages have verified attestations. (654 is the number installed on this Linux machine; the lockfile lists 678 registry packages, and the difference is platform-specific optional packages that are not installed here.) |
| Lockfile shape | Node script over `package-lock.json` | `lockfileVersion` 3; 820 entries: 678 registry packages, 71 workspace directories, 71 workspace links. 0 entries without `integrity`; 0 without `resolved` (outside workspaces); 0 git, URL or file dependencies; every `resolved` starts with `https://registry.npmjs.org/`. |
| Install scripts | Node script over `package-lock.json` | 3 packages declare an install script: `fsevents@2.3.3` (macOS only), `keccak@3.0.4` and `secp256k1@4.0.5` (native-addon builds). The install used `--ignore-scripts`, so none ran. |
| Dependency tooling tests | `node --test scripts/tests/dependency-tooling.test.mjs` | 6 tests, 6 pass, 0 fail. |
| Production tree | `npm ls --omit=dev --depth=0` | Exit 0. |
| Actions pinning | `bash scripts/check-actions-pinned.sh` | "OK: 130 'uses:' reference(s) checked, all pinned to full SHAs with version comments". |
| Secret scan | `bash scripts/scan-secrets.sh` | "OK: no committed env files or key material found." Re-run before each commit. |
| No dependency edits, W5 | `git diff d428dff..HEAD -- package.json package-lock.json apps/*/package.json packages/*/package.json THIRD_PARTY.md .npmrc .github` | Empty. |
| No dependency edits, W1 to W4 | The same pathspec for each branch against its own base: W1 `d428dff..4d4449a`, W2 `d693c7a..45aaa83`, W3 `5895750..6a431d2`, W4 `d428dff..8082b44` | Empty for all four. The stacked bases `d693c7a` and `5895750` also change none of these paths relative to `main`. |

## What the W5 scripts import

| Import | Declared in | Version | Use |
|---|---|---|---|
| `@playwright/test` | `apps/web/package.json` devDependencies | 1.64.1 | Chromium driver for the runtime audit. |
| `fast-check` | `apps/web/package.json` devDependencies (also several packages) | 4.10.2 | Property tests of the analysis rules. |
| Node built-ins | Node 22 | | Everything else (file system, path, crypto, child process, test runner, os, url, assert). |

Both packages are existing dependencies at exact pinned versions. They resolve from the hoisted root `node_modules`. That
works only while `apps/web` keeps them and npm keeps hoisting them, because the root `package.json` does not declare them.
Not a defect today; it would break if the declaration moved. Proposal (not applied: lockfile hotspot): none needed now.

The W5 scripts do not download anything and do not call a network service. The runtime audit opens only the local files of
the built site in Chromium, with every off-site request aborted or answered by an in-process stub.

## Observations for the lead

1. **Dormant FHE workspace is still in the lockfile.** The 3 native-addon install-script packages enter only through
   `packages/confidential-contracts` (`hardhat`, `@nomicfoundation/hardhat-network-helpers`, `@zama-fhe/relayer-sdk`), a
   dev-only workspace for a canceled product. It is not imported by `apps/web`. The Pages build checks its exclusions ("Release
   exclusions verified: 386 rendered modules and 19 site files" in the W5 build), so none of it reaches the artifact. W5
   made no change: removing it is out of scope for a Tor change and touches the lockfile.
2. **Version pinning.** Workspace dependencies use exact versions (for example `fast-check` `4.10.2`, `@playwright/test`
   `1.64.1`), so a clean install is reproducible from the lockfile.
3. **Provenance.** 218 of 654 installed packages carry verified attestations. The rest are signed but not attested. No action.

## Not done

- No software composition analysis beyond `npm audit` (no license scan, no malware scan of tarballs).
- No review of the contents of third-party packages. Trust in the existing cryptography and chain libraries rests on the existing
  project decisions in `THIRD_PARTY.md`.
- `npm audit` covers production dependencies only in the headline result. The development tree (524 packages) was not
  scanned for advisories separately.
- Registry attestation checks need network access. They were run once; they are not part of CI.
