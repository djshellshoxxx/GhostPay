# P13 Historical TFHE Evidence Reconciliation (2026-12-08)

- **Schema:** `ghostpay.p13.tfhe-reconciliation/v1`
- **Repo HEAD at reconciliation:** `c421830afb2082118ca07a249b7d805ab302dc95`
- **Lockfile SHA-256:** `ff0cc82b4d74074d336de924d8fa57b24fb4b45ec04488c851ab3d8ea4a72505`
- **Pinned TFHE WASM:** `@fhevm/sdk/wasm/tfhe/v1.5.3/tfhe_bg.wasm` (4997890 bytes, SHA-256 `dd349c2e34834527890a80e1b70bf5ee57a02aabb7f65e32a1bca654db9201ec`, local match: `true`)

## Historical Receipts

### `p13-07-tfhe-local-20261204`

- **Path:** `docs/future/modules/P13-confidential-amounts/evidence/p13-07-tfhe-local-20261204.json` (supporting doc: `docs/future/modules/P13-confidential-amounts/P13-07-QUALIFICATION.md`)
- **Classification:** `LEGACY_INCOMPLETE_SCHEMA_V0`
- **Legacy validator (`assertTfheQualification`):** REJECTED (TFHE Node verification and decryption did not pass)
- **File SHA-256 / Git blob SHA-1:** `4c03a79e4f3fcb7125dee2d41c6ffdb4e4f2c1a7fddd935c49cd51bade5a2956` / `5aedc08eb1e489f16ac949a6465221619f5a6789`
- **Evidence commit / Runner commit:** `69e5d872c5a409e41ebc77a590095f8e68ab52ef` / `6507ca9b0b0b4ff55da5078c5a6964d41d87ade3`
- **Runtime / Browser:** Node `v22.23.5` (linux-x64), Chromium `158.0.8127.36`, crossOriginIsolated=`false`
- **Coverage:** 3 Node rounds, 7/7 negative checks passed, browser passed=`true`, Node RSS peak=`354 MB`
- **Missing metadata:** schema, integrity.digest, nodeVerifiedAndDecrypted, provenance.gitCommit, provenance.lockfileSha256, provenance.dependencies, seed
- **Diagnostic issues:** browser.servedPaths includes incidental /favicon.ico 404 probe
- **Invalidated / superseded by commits:** `61f65ec2`, `2027bbd6`, `1d019377`, `604ecbb7`, `617eac77`, `3714fc98`

### `continuation-20261204-tfhe-local`

- **Path:** `docs/future/modules/P13-confidential-amounts/evidence/continuation-20261204-tfhe-local.json` (supporting doc: `docs/handoffs/P13_FHE_CONTINUATION_20261204.md`)
- **Classification:** `LEGACY_UNVERSIONED_STALE`
- **Legacy validator (`assertTfheQualification`):** PASS
- **File SHA-256 / Git blob SHA-1:** `978025ac2c48cd9cf867a3dda16ab6cdd6df658423a7ba203cc8488368d28a09` / `28d0362469ce8264dd1bee284221124cc0b697ba`
- **Evidence commit / Runner commit:** `2027bbd6b8180e69a549874c86b2f3315ae4134e` / `2027bbd6b8180e69a549874c86b2f3315ae4134e`
- **Runtime / Browser:** Node `v24.22.3` (linux-x64), Chromium `158.0.8127.0`, crossOriginIsolated=`false`
- **Coverage:** 1 Node rounds, 7/7 negative checks passed, browser passed=`true`, Node RSS peak=`366 MB`
- **Missing metadata:** schema, integrity.digest, recordedOn, environment, provenance.gitCommit, provenance.lockfileSha256, provenance.dependencies, seed
- **Diagnostic issues:** browser.egressOrigins leaks raw ephemeral TCP port: http://127.0.0.1:36579
- **Invalidated / superseded by commits:** `1d019377`, `604ecbb7`, `617eac77`, `3714fc98`

## Browser Artifacts Pin Drift

- **Evidence file:** `docs/future/modules/P13-confidential-amounts/evidence/continuation-20261204-browser-artifacts.json`
- **Archived pinSource SHA-256:** `6c4384375c723436ae3679fc94c4d5e86651155f38fe992d3b60398b6a37e285`
- **Current zama-artifacts.ts SHA-256:** `b82db39e85c871fa88572d578827ef737cd60ab2a224b57e65f588e36f341b49`
- **Drifted:** `true` (commits: `604ecbb7`, `617eac77`)

## Independent vs Duplicate Coverage

### Independent
- Node runtime major version coverage: v22.23.5 (p13-07, 3 rounds) vs v24.22.3 (continuation, 1 round).
- CRS lifecycle paths: fresh local CRS generation (crsGenerate 51,725.5 ms in p13-07) vs cached CRS load (crsLoad 54.3 ms in continuation).
- Chromium minor patch builds: 158.0.8127.36 (p13-07) vs 158.0.8127.0 (continuation).

### Duplicate
- Both runs use identical TFHE v1.5.3 WASM (dd349c2e...01ec, 4,997,890 bytes).
- Both runs use identical local PKE parameters (PARAM_PKE_MESSAGE_2_CARRY_2_KS_PBS_TUNIFORM_2M128) and local crsBits=64.
- Both runs verify the exact same 7 negative cases (wrongUser, wrongContract, wrongChain, tamperedProof, truncated, wrongPublicKey, kindIsUint64).
- Both browser runs encrypt the single hardcoded plaintext 123456789 in headless Chromium with crossOriginIsolated=false.

## Remaining Qualification Gaps

- Both 2026-12-04 receipts predate current HEAD and lack v2 schema, integrity digest, commit/lockfile/dep pins, and per-round deterministic IDs.
- p13-07-tfhe-local-20261204.json fails current assertTfheQualification because top-level nodeVerifiedAndDecrypted was not emitted before commit 2027bbd6.
- continuation-20261204-browser-artifacts.json pinSource SHA-256 drifted after commits 604ecbb7 and 617eac77.
- Firefox, WebKit, and Tor Browser real-WASM execution remain unqualified in historical 2026-12-04 receipts.
- No atomic per-round checkpointing, interrupt/resume deduplication, concurrent worker stress, or 100-round / fuzz evidence exists in historical 2026-12-04 receipts.
- Approved Sepolia network key/CRS (capacity 2048), live Zama relayer/KMS/RPC execution (P13-07-A01), and independent external audit (P13-07-A05) remain blocked.
