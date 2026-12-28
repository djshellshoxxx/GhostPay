# Release, reproducible build and deployment

Sources: `scripts/{release-build,repro-check,verify-release,lib-common}.sh`, `scripts/{gen-release-manifest,normalize-sbom}.mjs`,
`.github/workflows/{ci,nightly,release}.yml`, `docs/operators/{release-and-verify,deployment-runbook}.md`,
`docs/DEPLOYMENT_MANIFEST.md`, `deployments/README.md`. Operator-facing procedures (including user-side verification) live in
the operators docs; this page explains the machinery for developers. Evidence level: the workflows have **never run on GitHub**
(actionlint/shellcheck and local runs only); reproducibility was checked on one Linux host.

## 1. Workflows

| Workflow | Trigger | Jobs |
|---|---|---|
| `ci.yml` | PR, push to `main`, manual | `typescript` gate aggregating parallel `ts-typecheck`, `ts-lint`, `ts-check` (`npm ci --ignore-scripts`, `build:libs`, web build, `npm audit --omit=dev --audit-level=high`), sharded `ts-test` (with Foundry 1.8.5 and `REQUIRE_ANVIL=1`), and `ts-test-relayer`; `e2e` (Playwright Chromium `full` + `lean`); `contracts` (`forge fmt --check`, `build --sizes`, `test`, `snapshot --check`, coverage + lcov artifact, NatSpec, Slither); `secrets-and-egress` (`scan-secrets.sh`, `check-actions-pinned.sh`, `check-tx-origin.sh`) |
| `nightly.yml` | 03:17 UTC, manual | `forge test --fuzz-runs 100000`, Slither, dependency audit (+ `npm audit signatures`), `repro-check.sh --head` |
| `contract-analysis.yml` | contract PRs, called by nightly and release | Echidna and Mythril on the requested commit; uploads per-analyzer metadata and report evidence |
| `release.yml` | tag `v*` | `verify` -> `contract-analysis` (reusable workflow on the tagged commit) -> `build` (needs both; re-checks analyzer evidence for the tagged commit; environment `release`, manual approval) -> `draft-release` (environment `release`); ends at a **draft** GitHub release; the `publish-static` job is a disabled stub (`if: false`) |

All actions are pinned to full SHAs; permissions are least-privilege per job; no job receives deployment, RPC, pinning or signing
secrets. `packages/contracts/foundry.toml` already commits the portable `solc_version = "0.8.28"` setting directly.

## 2. The deterministic web build

```bash
VERSION=v0.0.0-test bash scripts/release-build.sh          # needs network for `npm ci` unless GP_SKIP_INSTALL=1
```

Environment: `VERSION` (default `git describe --tags --always`), `SOURCE_DATE_EPOCH` (default: HEAD commit time),
`GP_COMMIT` (needed when the tree has no `.git`), `OUT_DIR` (default `release-out/`), `GP_SKIP_INSTALL=1`.

Steps: `npm ci --ignore-scripts` -> delete every `packages/*/dist` and `apps/web/dist` (a pre-existing `dist` is never trusted)
-> `npm run build:libs` -> `npm run build -w @ghostpay/web` (type-check, Vite build, bundle scan) -> deterministic tar of
`apps/web/dist` renamed to `ghostpay-web/` -> CycloneDX SBOM -> `release-manifest.json` -> `SHA256SUMS`.

What makes it reproducible:

- `TZ=UTC`, `LC_ALL=C`, `SOURCE_DATE_EPOCH` = the (tag) commit time.
- `tar --sort=name --owner=0 --group=0 --numeric-owner --mode='u=rwX,go=rX' --mtime=@$SOURCE_DATE_EPOCH --format=posix` with
  `atime`/`ctime` pax headers deleted; `gzip -n -9` (no name, no timestamp).
- The SBOM comes from `npm sbom --sbom-format cyclonedx --omit dev --sbom-type application`; its random `serialNumber` and
  timestamp are replaced by values derived from the lockfile digest and the epoch (`normalize-sbom.mjs`).
- Vite config: `sourcemap: false`, `assetsInlineLimit: 0`, `cssCodeSplit: false`, `modulePreload.polyfill: false`, base `./`.
- Exact dependency pins and `npm ci` from the committed lockfile.

Outputs: `ghostpay-web-<VERSION>.tar.gz`, `sbom.cdx.json`, `release-manifest.json` (commit, tag, epoch, tool versions,
lockfile hash, artifact hashes, deployment manifests found in `deployments/`, CI run URL, and explicit `not-recorded` entries for
IPFS CID, onion hash, source verification, audit summaries), and `SHA256SUMS` over those three. The release manifest contains
tool versions and so is **not** part of the reproducibility comparison.

## 3. Proving reproducibility

```bash
bash scripts/repro-check.sh --head                              # clone HEAD into two different directories and build both
bash scripts/repro-check.sh --head --json repro-evidence.json   # also emit atomic JSON digest summary
bash scripts/repro-check.sh --head --compare-against ./out-dir  # compare against an external release dir
bash scripts/repro-check.sh --worktree                          # copy tracked + untracked-not-ignored files
KEEP=1 VERSION=repro bash scripts/repro-check.sh --head         # keep temp dirs for inspection
```

It builds in `.../a-first/ghostpay` and `.../b-second/nested/GhostPay-repro` with the same `SOURCE_DATE_EPOCH`,
verifies `commit` and `lockfile.sha256` match across both manifests, and compares the raw tarball and SBOM bytes
(`SAME`/`DIFF`), printing a `diff -rq` of the safely extracted trees on mismatch and exiting non-zero. Claim scope:
same Node/npm major and a Linux GNU toolchain only; not tested across operating systems.

## 4. Verifying a download and running offline qualification tests (developer view)

```bash
bash scripts/verify-release.sh ghostpay-web-v1.2.3.tar.gz SHA256SUMS <40-hex-commit> release-manifest.json
node scripts/release/verify-release.mjs --strict-bundle --strict-dir --lockfile package-lock.json \
  --allowed-signers <external-allowed-signers> --signature SHA256SUMS.sig \
  --policy policy.json --policy-sig policy.json.sig --require-authenticity \
  --report verification-report.json \
  ghostpay-web-v1.2.3.tar.gz SHA256SUMS <40-hex-commit> release-manifest.json
gh attestation verify ghostpay-web-v1.2.3.tar.gz --repo <owner>/<repo>
bash scripts/verify-tag.sh --allowed-signers <external-allowed-signers> v1.2.3 <40-hex-commit>
```

`scripts/release/verify-release-core.mjs` + `scripts/release/verify-release.mjs` (used by `scripts/verify-release.sh`
whenever Node.js is available, with a hardened `python3 -I` fallback) check `SHA256SUMS`, strict RFC 8259
duplicate-key-free `release-manifest.json` (no type coercion, release-channel and `sourceTree` consistency),
CycloneDX SBOM integrity and optional lockfile provenance, bounded in-memory `.tar.gz` inspection (no disk
extraction; blocks decompression bombs, traversal, colons/backslashes, duplicate/case-colliding paths, links,
setuid/setgid, source maps, `sourceMappingURL`, unsafe HTML, broken local asset refs, leaked keys, and bad
`build-info.json`), external-only trust roots, optional detached SSH/PGP signatures, signed downgrade/revocation/stale
policies, and sanitized privacy-preserving JSON reports. Verification separates **integrity**, **authenticity**,
**reproducibility**, and **security qualification** (`not-established-offline`).

Offline test, fuzz, and stress qualification harnesses:

```bash
node --test scripts/tests/release-*.test.mjs
node scripts/release/fuzz-release-integrity.mjs --seed 20261208
node scripts/release/stress-release-integrity.mjs --seed 20261208 --soak-seconds 3600
```

Platform verification note: native execution is verified on Linux x86_64; macOS (Bash 3.2, `shasum`, `O_NOFOLLOW`
snapshot paths) and Windows (forbidden characters, reserved device names, fallback without POSIX `O_NOFOLLOW`) are
covered via compatibility checks on Linux rather than native macOS/Windows hardware. The in-app release-hash widget
is informational only.

## 5. Cutting a release (maintainers)

One-time repository settings: environment `release` with required reviewers; protected `v*` tag ruleset; your signing key
registered and its fingerprint published through an independent channel.

1. `main` is green (CI and the latest nightly), open audit findings acknowledged in the notes. The release run itself
   requires Echidna and Mythril to pass on the tagged commit.
2. `git tag -s v1.2.3 -m "GhostPay v1.2.3" && git push origin v1.2.3` (annotated and signed; `release.yml` rejects lightweight
   or unsigned tags; it can only confirm a signature block is *present*).
3. Approve the `release` environment for `build`, then for `draft-release`.
4. Download the draft's files on a separate machine, run `verify-release.sh`, `gh attestation verify`, optionally rebuild.
5. Publish the draft by hand. Hosting remains off (ADR-0015); publishing static copies needs a new ADR.

Packages are `0.1.0`, `private: true` and not published to npm; there is no version-bump automation. Dependency updates arrive
as grouped weekly Dependabot PRs (actions: one group; npm: a viem-only group, then a minor/patch group and a major group), each
needing review of the lockfile diff, `THIRD_PARTY.md` and a green CI. A viem bump has to move the root `overrides` entry
(`@0xbow/privacy-pools-core-sdk` subtree) and the workspace pins in one PR; `scripts/tests/dependency-tooling.test.mjs` fails
while `package-lock.json` resolves more than one viem version. Refresh the register with `node docs/tools/third-party-table.mjs --write`
(`--check` fails if stale, `--verify` compares the lockfile with `node_modules`).

## 6. Deploying contracts

Nothing has been deployed. The procedure (full text: `docs/operators/deployment-runbook.md`; mainnets are blocked until an
independent audit and the chain-enablement checklist):

1. Clean checkout of the exact commit to be recorded; `forge build`, `forge test`, `forge fmt --check` (`packages/contracts/foundry.toml` already pins `solc_version = "0.8.28"`).
2. `FEE_RECIPIENT=<hardware wallet or multisig> scripts/pre-deploy-check.sh router` (prints the effective configuration,
   never broadcasts), then
   `FEE_RECIPIENT=<...> forge script script/Deploy.s.sol --rpc-url "$RPC" --broadcast --account <keystore>` (or `--ledger`).
   Policy contracts: `pre-deploy-check.sh policy` then `DeployPolicy.s.sol`; then `DeployPolicyRouter.s.sol` with
   `POLICY_FACTORY`. Sign with a keystore or hardware wallet, never a raw key on the command line.
3. Verify sources on the explorer; read back with a *different* RPC:
   `cast call <router> "FEE_RECIPIENT()(address)"`, `"FEE_BPS()(uint256)"`, `"ANNOUNCER()(address)"`, and
   `cast codehash <addr>` for every contract.
4. From the repository root, use `scripts/testnet/make-manifest.mjs` to generate the **unsigned**
   `deployments/<chainId>.json`. It checks the schema and the chain adapter rules. Independently verify the
   exact deployment transactions, recipient, `feeBps == 25`, checksummed and distinct role addresses and runtime bytecode hashes including
   immutables. Check the compiler version with commit, 40-hex source revision, date and any policy fields.
   Keep this unsigned file out of the web app.
5. Only for an owner-approved testnet enabled in the client with the canonical announcer, follow the
   [offline signing procedure](../DEPLOYMENT_MANIFEST.md#offline-testnet-signing) on a private copy.
   Verify the compact low-s `r || s` signature of `manifestDigest(validatedManifest)` against the independently
   pinned secp256k1 release key. Refuse legacy raw-text signatures. After verification, stage the
   same signed bytes at both paths. From the repository root, set `chain_id` to the reviewed ID and
   `GHOSTPAY_RELEASE_PUBKEYS` to the approved compressed public key, then run the checks together.

   ```bash
   (
     set -eu
     : "${chain_id:?reviewed chain ID required}" "${GHOSTPAY_RELEASE_PUBKEYS:?approved release key required}"
     export GHOSTPAY_RELEASE_PUBKEYS
     test -s "deployments/$chain_id.json"
     test -s "apps/web/deployments/$chain_id.json"
     cmp "deployments/$chain_id.json" "apps/web/deployments/$chain_id.json"
     npm run build:libs
     npm run validate:deployments -w @ghostpay/web
   )
   ```

   An empty web directory can pass validation. Review both files and the build inputs independently.
   The web build bundles these manifests. It fetches no deployment files at startup. The relayer and ops
   monitor use the same structured digest and key allowlist. Keep mainnet disabled. Require the chain checklist
   and signer compatibility review before changing any enablement flags.
6. A replaced router follows the migration procedure in the runbook (new router, new manifest, new signed release; old clients
   keep the old router; the router holds nothing, stray funds are unrecoverable).

The testnet driver runs `packages/contracts/script/SmokeSepolia.s.sol`. A local rehearsal supplies no
public-chain deployment evidence. Owner approval, public readback and a verified signing-key fingerprint
remain separate requirements. Record the status of the testnet job, fork and mutation tests, relayer image
build and attestation, and CodeQL separately. Track release qualification in the
[operator runbook](../operators/release-candidate-qualification.md).
