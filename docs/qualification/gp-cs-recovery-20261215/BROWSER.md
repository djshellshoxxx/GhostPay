# Portable vault recovery — browser qualification

## Outcome

Completed 2026-12-15T09:16:23.450000-07:00 (America/Vancouver). **14 browser checks passed:** Firefox 153.0, 7/7; Playwright WebKit 26.5 on Linux, 7/7. **The full matrix remains partial because Chromium could not launch.** Final harness exits 2 for incomplete engine coverage, 1 for failed checks, and 0 only for a fully passed matrix.

Both available engines executed the actual bundled GhostPay Vault and restoreVaultSnapshot source, native SubtleCrypto AES-GCM, and the existing @noble/hashes scrypt implementation. Storage publication was an explicitly synthetic, in-memory atomic port. No wallet, RPC, chain, deployed service, real funds, FHE, or application feature was exercised.

## Evidence

- Repository HEAD observed: `c665ad22dd242f88e979ca0f36395d5f21b456c1`. All seven tested source hashes match this commit.
- Harness SHA-256: `0076a94af4ff27071dfab8a521327a074c707969f2a4a2bef8d7e0a171b14450`.
- Browser bundle SHA-256: `2f6875430b2fbfdd95377debca01986e8b4b49e81c204dbd0b0acca8a1f0d99c`.
- Browser bundle size: 95,671 bytes (unminified).
- Toolchain: Playwright 1.62.1; esbuild 0.27.2; Node v24.24.0; host linux/x64.
- Full report: `final/browser-results.json`.
- Bundle and dependency graph: `final/recovery-browser-bundle.js`, `final/recovery-browser-metafile.json`.
- Runner: `browser-check.mjs`; command log: `browser-run-final.log`.

## Worktree provenance

- Dirty-worktree flag during the run: `true`.
- Root package-lock.json SHA-256: `7bb63054e81d1991447821b1c7f0437b3e750147aa9b186535df487d6625cbe9`.
- Tested production source versus recorded commit: exact match for every listed source.
- Worktree changes captured at run start are preserved verbatim in the JSON report, so unrelated documentation/test changes are distinguishable from compiled source.

## Checked behavior

1. An encrypted note, large bigint amount, signer reference, cache bytes and incomplete-scope state survive restoration and reopen. Validation runs before destination access. The validator view is frozen and exposes no write/export methods. Retained views are locked after validation.
2. An incorrect passphrase causes no validator call, destination read, CAS call or publication.
3. An occupied destination remains unchanged and receives no CAS call.
4. A throwing validator publishes nothing, locks the retained view, and does not disclose callback exception text.
5. An atomic port that commits then loses its acknowledgement leaves the ciphertext intact and reports RESTORE_PUBLICATION_UNKNOWN; the helper neither retries nor rolls back.
6. The production-cost KDF (N=131072, r=8, p=1) creates and restores a real encrypted cache successfully.
7. Two separate browser contexts validate the same encrypted fixture and contend through one Node-owned in-memory CAS model. Exactly one publication succeeds; the loser reports RESTORE_TARGET_NOT_EMPTY, with one stored bundle and two CAS calls.

Other cases use real scrypt with N=16384, r=8, p=1, a reduced test cost. The cross-context result validates the helper against the declared atomic contract; it is not proof of a native storage adapter, atomic disk operations, crash durability or IndexedDB behavior.

## CSP and observed page traffic

All three pages per available engine received `default-src 'none'; script-src 'self'; img-src data:; connect-src 'none'`. The two-context race uses Playwright bindings to the in-memory test port; it sends no HTTP data to a storage server. Every observed page request was for the loopback test document or local bundle. No external request attempt was observed, and both engines finished with zero page errors and zero console errors/warnings. This is page-level observation, not a packet capture of browser background traffic.

The first run passed all behavioral checks but recorded Firefox favicon CSP errors from the test page. The runner now declares a data favicon permitted by its image policy. The final run is clean; no product code was changed for that harness issue.

## Performance samples

| Engine | Default KDF create | Default KDF restore |
|---|---:|---:|
| Firefox 153.0 | 1488 ms | 1485 ms |
| Playwright WebKit 26.5 | 896 ms | 1028 ms |

These are single samples in this Linux test environment, not latency promises or a production performance benchmark. They do not establish mobile, Tor or native Safari performance.

## Chromium limitation

The packaged Playwright Chromium executable was absent. The system chromium wrapper also points to a missing executable. A targeted installation of the matching official Chrome Headless Shell 151.0.7922.34 was attempted in scratch; its official Playwright CDN returned HTTP 403 and the installation failed. No certificate checks, network restrictions or browser security controls were bypassed. Chromium is **unavailable**, not a passing or executed row.

## Reproduction

The runner does not install dependencies, change the repository lockfile or launch a signed-in browser profile. It resolves esbuild and Playwright from GP_BROWSER_TOOLING, the repository, or the primary runtime module directory. Repository dependencies must already be prepared.

```bash
GP_BROWSER_TOOLING=/workspace/scratch/97b976ac68a5/evidence/browser/tooling "$CODEX_PRIMARY_RUNTIME_NODE" /workspace/scratch/97b976ac68a5/evidence/browser/browser-check.mjs /workspace/scratch/97b976ac68a5/GhostPay /workspace/scratch/97b976ac68a5/evidence/browser/recheck
```

For another machine, use its absolute repository and output paths, install esbuild 0.27.2 and Playwright 1.62.1 in a separate tooling directory, and provide the required Playwright browser binaries. GP_BROWSER_CHROMIUM_EXECUTABLE can select an explicitly provided compatible Chromium test executable. Check the JSON matrix and process status; a partial run must not satisfy a full browser gate.

## Source digests

| Source | SHA-256 |
|---|---|
| `packages/external-pools/src/vaultRestore.ts` | `77fd8fb7c06366ed145b2ec379d2191638a414e5991dc2db79118dedfc225ff0` |
| `packages/external-pools/src/vault.ts` | `a4cace63b5d6216297a45109c0c0eba3ef42de3d5b27fc193ae29fd313660a4f` |
| `packages/external-pools/src/errors.ts` | `101a77326124ede8bf0b2503d4624f76e4af6a9bc4ba36cf45866edc3b31ab1b` |
| `packages/external-pools/src/guard.ts` | `3cae11cb99aac2748f56e314f34ed3c62ee049e75ab38bfcba810408e479da94` |
| `packages/secret-box/src/index.ts` | `aa995f9d389c8dda08727483b14cfedee843e0ba67dff297355997a2d1497422` |
| `packages/secret-box/src/secretBox.ts` | `21e03b4626a737e43940806a3c136abc7541b1a7e71f160f1b7920947ebbef24` |
| `packages/secret-box/src/scope.ts` | `b38e7cb86bae4720f26ee9c89057072b176549f813e852dc50515f742324b1c7` |

Hashes were compared with the current source after the final run and matched. The final run identifies the committed production source, records the dirty-worktree state and lockfile hash, and returns exit status 2 because Chromium remains unavailable. No further browser runs or scope expansion followed this run.

## Remaining qualification

Native atomic storage adapters, browser restart/crash durability, IndexedDB quota and concurrent-tab behavior, native Tor Browser, native Safari/macOS, Chromium, complete recovery semantics and freshness, wallet/reconciliation integration, and professional cryptographic audit remain unqualified. The helper does not supply an atomic adapter or authorize spending. Confidential-payment activation remains blocked.
