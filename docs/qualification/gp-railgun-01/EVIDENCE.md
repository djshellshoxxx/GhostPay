# GP-RAILGUN-01 evidence register

Status: evidence register for the owner. It records what was run, on which commit, with which result, and what was not
run. It approves, activates or merges nothing. RAILGUN stays disabled by default (`maturity: 'research',
enabledByDefault: false` in `packages/settlement-railgun/src/provider.ts`) and limited to synthetic or testnet use.
Date: 2026-12-31. First version: 2026-12-16.

- **Sections 1 to 8** are the dated record of 2026-12-16 at commit `6867d3e1`. Their `path:line` references are at that
  commit (`git show 6867d3e1:<path>`). Their results and numbers are unchanged. On 2026-12-30 only the text around them
  was corrected: local paths of ended sessions were removed, references to the other documents of this folder now name
  sections, and the words about the reviews and the pull request were brought up to date.
- **Section 9** lists which of their statements are out of date.
- **Section 10** describes `c86102383` and names the commit of every run. Section 10.4 is the final qualification on
  `ba52f807b`, the last own commit of this branch that changes product code or tools. A later merge of `main` is at the end of
  that section.

## Baseline and how to read this

- **Code of sections 1 to 8.** Integration head `6867d3e1` on `nodata/quirky-franklin-vz6apa`.
  - Draft PR #1013 was open and not merged on 2026-12-16. Its base is `main` and its head is `6867d3e1` (read with `gh
    api` at 2026-12-16T11:17Z, and again at 11:51:11Z and 11:55:58Z: draft, open, not merged, head
    `6867d3e1167b8e2a9f3965164c68c03cd0ba22a9`, `updated_at` 11:15:03Z).
  - The remediation round 1 (R1) merge is `48938cc4`.
  - `6867d3e1` changes only three files: `BN254.md`, `packages/settlement-railgun/README.md`, and
    `packages/settlement-railgun/src/deployment.ts`.
  - In `deployment.ts` it changes comments, updates one entry of the existing `SEPOLIA_CANDIDATE.provenance` array and
    adds one entry (`deployment.ts:157-159`). No pinned value changes.
  - `validateDeployment` checks these strings (`deployment.ts:102-103`). The array is not part of
    `railgunDeploymentDigest` (`deployment.ts:119-131`).
- **Counts.** Every count below is the number a named run reported, on the commit stated. Nothing is rounded and no
  count is inferred.
  - A suite that was not re-run on a later commit is marked as such.
  - "Configured" means a number written in test code, not a number printed by a run.
- **Markers.**
  - **NOT TESTED**: the environment was never exercised.
  - **NOT COVERED**: no test exercises the case.
  - **[UNVERIFIED]**: stated by a source, but not checked for this register.
- **Scope of claims.** Nothing here claims anonymity, untraceability, unlinkability, or resistance to chain analysis.
  - The evidence shows functional and fail-closed behaviour on a local chain and read-only facts on Sepolia.
  - Tor or Tor Browser compatibility is not on-chain confidentiality.
  - POI and privacy trust are in `PRIVACY.md` and are not restated here.
- **Reviews.** W6 below always means the first review, `w6-result.json`. The later passes are in `AUDIT.md`. All of
  them were made by AI agents of the same project; none is an independent audit.

### Commit timeline (from `git log`)

| Commit | Committed (UTC) | What |
|---|---|---|
| `d428dffc` | 2026-12-15T05:24:06Z | base `main` (Merge PR #1005) |
| `533f94a0` | 06:38:41 | W1 isolated SDK harness, harness lockfile, `licences.json`, `npm-audit.json`, local-e2e run1/run2 |
| `45470b92` | 07:34:51 | Merge W4 recovery module (PR head; CI 45 success, 3 skipped, 1 neutral, 0 failure; W6 reviewed this commit) |
| `99456de8` | 08:16:12 | W1c port E2E, recovery E2E, `provenance-sepolia.json` |
| `cc9fc499` | 08:20:57 | W5 browser harness and `browser-perf.json` |
| `0bec6764` | 08:23:35 | PR head; CI 45 success, 3 skipped, 1 neutral, 0 failure |
| `83af3d8a` | 08:55:20 | R1-A settlement-provider fixes |
| `01d001b3` | 08:57:38 | docs (PRIVACY, INFRASTRUCTURE, OWNER_DECISIONS); PR head; CI 45 success, 3 skipped, 1 neutral, 0 failure |
| `84e02a62` | 09:49:57 | R1-B, last commit (first commit `55d08397`) |
| `8d714535` | 09:39:54 | R1-C, last commit (first commit `cdf1ddb9`) |
| `9aeaccc9`, `92b54bb8` | 10:16:51 | R1 integration (R1-INT) |
| `10ae1934` | 10:52:50 | R1-F ui-model and web dormant UI |
| `0d2ce3a2` | 11:10:31 | R1-D harness on the FINAL API, regenerated evidence |
| `48938cc4` | 11:11:56 | Merge R1 |
| `6867d3e1` | 11:14:59 | docs and comments, Sepolia provenance string (head of sections 1 to 8; PR head; CI 45 success, 3 skipped, 1 neutral, 0 failure, §3.6) |

Facts about the diffs between these commits:
- `git diff 9aeaccc9 48938cc4 -- packages/ apps/` touches only `ui-model*` files and the apps/web dormant UI (21 files).
- `git diff 0d2ce3a2 48938cc4 -- tools/` is empty.

### Source shorthand

| Key | Source |
|---|---|
| repo `path:line` | file at `6867d3e1` |
| `<name>.json key` | harness evidence. The path is `tools/railgun-qualification/evidence/<name>.json` unless another path is given; `key` is the JSON key. In sections 1 to 8 read `local-e2e.json`, `port-e2e.json` and `recovery-e2e.json` at `6867d3e1` (`git show 6867d3e1:<path>`). The files in the tree are newer: they hold the runs on `ba52f807b` |
| `M1 <log>` | post-merge verification logs `m1-{sp,rg,web,webtc,build}.log`. They were never committed (`.gitignore:10` leaves out `*.log`) and are gone; section 9 says what can still be checked |
| `fixd-<log>` | R1-D logs. They were session files and are gone; the R1-D report holds their numbers |
| `CI <sha>` | `gh api repos/{owner}/{repo}/commits/<sha>/check-runs`, read-only, at the time stated; job logs via `gh api repos/{owner}/{repo}/actions/jobs/<id>/logs`, saved locally (not committed; re-fetch with the job-logs API) as `verif-ci/{rest1,rest2,web,tscheck}.log` |
| `RPT <name>:line` | worker report `docs/qualification/gp-railgun-01/sources/reports/<name>.md`, for example r1b-d, r1b-integ, r1b-f, r1-a, r1-b, r1-c, phase1-3 (W1a), phase1-4 (W1b), phase2a-1 (W4), phase2a-2 (W3), phase2a-3 (W5), phase2b-1 (W1c), coordinator-facts (CF) |
| `W6 <id>` | first review (separate agents of the same project), `docs/qualification/gp-railgun-01/sources/w6/w6-result.json`. Verifier verdict and severity are used. |
| `MISSION §n` | `owner mission prompt 2026-12-16 (not committed; quoted where used)` section n |
| `OD-nn` | `docs/qualification/gp-railgun-01/OWNER_DECISIONS.md` |

The scratch files and worktrees of that session are gone. Repo files and committed evidence JSON are the durable
citations.

---

## 1. Pinned upstream dependencies and provenance

### 1.1 Isolated harness: direct pins

The real RAILGUN SDK exists only in `tools/railgun-qualification`.
- That directory is not a root workspace and has its own lockfile.
- `.npmrc` sets `workspaces=false`, `ignore-scripts=true` and `save-exact=true`
  (`tools/railgun-qualification/.npmrc:2-6`).
- The pins are in `tools/railgun-qualification/package.json:19-25`. Integrity values come from
  `tools/railgun-qualification/package-lock.json`; only the prefix is shown here.

| Package | Version | Licence (lockfile) | Integrity (prefix) |
|---|---|---|---|
| `@railgun-community/wallet` | 11.3.5 | MIT | `sha512-huX9SWfeAXlRrJU…` |
| `@railgun-community/engine` | 9.9.1 | MIT | `sha512-4L6WP5ZlK6XRyXN…` |
| `@railgun-community/shared-models` | 8.2.3 | MIT | `sha512-Ea0Nn2e2pQ/LLwM…` |
| `snarkjs` | 0.7.6 | GPL-3.0 | `sha512-4uH1xA5JzVU5jaa…` |
| `circomlibjs` (iden3) | 0.1.7 | GPL-3.0 | `sha512-GRAUoAlKAsiiTa+…` |
| `ethers` | 6.14.3 | MIT | `sha512-qq7ft/oCJohoTcs…` |
| `memdown` | 6.1.1 | MIT | `sha512-vh2RiuVrn6Vv730…` |

Transitive packages of note, from the same lockfile:

| Package | Version | Licence | Integrity (prefix) |
|---|---|---|---|
| `@railgun-community/circomlibjs` (engine fork) | 0.0.8 | GPL-3.0 | `sha512-ZqDUxS1DkxoZ7Nz…` |
| `@railgun-community/ffjavascript` | 0.1.0 | GPL-3.0 | `sha512-wyFr5da1alJzahC…` |
| `@railgun-community/poseidon-hash-wasm` | 1.0.3 | MIT | `sha512-3kh6uh9e+rvvhgI…` |
| `@railgun-community/curve25519-scalarmult-wasm` | 0.1.5 | MIT | `sha512-Cur8uM/IdNW3WzU…` |
| `ffjavascript` | 0.2.63 (plus nested 0.3.0, and 0.3.1 three times) | GPL-3.0 | `sha512-dBgdsfGks58b66J…` (0.2.63) |
| `axios` | 1.7.2 (the wallet's exact pin) | MIT | `sha512-2A8QhOMrbomlDui…` |
| `web3` | 1.10.4 | LGPL-3.0 | `sha512-kgJvQZjkmjOEKim…` |

`@railgun-community/waku-broadcaster-client-web` is not in the harness lockfile. No broadcaster code was installed or
run (DEVIATIONS S5, `tools/railgun-qualification/DEVIATIONS.md:28`).

Lockfile facts:
- `tools/railgun-qualification/package-lock.json` has sha256
  `4c32e6a5755119c13b58e5cef299a7a01c26c940118be3c7988ec9e0ab2a0928`.
- It has been committed only once (`533f94a0`). R1-D did not change it (RPT r1b-d:3).
- It has 859 package entries. Every one resolves from `registry.npmjs.org` with a `sha512` integrity value: 0 are
  non-registry and 0 lack integrity.
- The W6 supply-config finder also reported two checks. Neither was re-run for this register (OD-19).
  - The installed tree equals the lockfile (859/859).
  - `npm audit signatures` gives 855 verified registry signatures and 92 attestations.
- `tools/railgun-qualification/browser/package-lock.json` has sha256
  `ddb2e9cdf94ce51e9c1e3c17483f0ac1b3ed0e0af30115a068d189d8b5dcc44a` and 40 entries, including esbuild 0.28.2 (MIT)
  and level-js 6.1.0 (MIT). It was committed in `cc9fc499`.

### 1.2 Root workspace: what entered the repository

- **Root lockfile.** `git diff d428dffc 6867d3e1 -- package-lock.json` is +47 lines, all workspace entries, with 0
  `@railgun-community` entries.
- **Root snarkjs.** The root `snarkjs` 0.7.6 (GPL-3.0) was already in the root lockfile at `d428dffc`. It is a dev
  dependency of other workspaces. The real-snarkjs test imports it only at test time (§3.1).
- **settlement-provider.** `packages/settlement-provider/package.json` declares no runtime dependencies.
- **settlement-railgun.** `packages/settlement-railgun/package.json:24-29` declares `@ghostpay/external-pools-railgun`
  and `@ghostpay/settlement-provider`, plus three third-party packages. All three are MIT in the root lockfile:
  `@scure/base` 1.2.6, `poseidon-lite` 0.3.0 and `viem` 2.57.13.
- **THIRD_PARTY.md drift.** W6-CRYPTO-05 (CONFIRMED, low) records that `poseidon-lite` and `@scure/base` are new direct
  crypto dependencies and that `THIRD_PARTY.md` was not updated. At `6867d3e1` the consumer lists still do not name
  settlement-railgun: `THIRD_PARTY.md:138` for `@scure/base` and `THIRD_PARTY.md:243` for `poseidon-lite` (OD-09).

### 1.3 Provenance gap (SDK)

- **npm is ahead of public GitHub.** Published versions are ahead of the public default branches (`RESEARCH.md` section
  0). `Railgun-Community/wallet` main is at 10.9.0 (`5c9d04c8`) and `engine` main is at 9.6.0 (`6e2614d5`). The pinned
  wallet 11.3.5 was published 2026-11-16 and engine 9.9.1 on 2026-10-12 (`RESEARCH.md` section 1).
- **No matched public source.** No public source commit was matched to the pinned 11.3.5 / 9.9.1 tarballs
  [UNVERIFIED that one exists].
- **What the pins do give.** The lockfile integrity pins fix the exact tarball bytes. W6 reported SLSA provenance on
  wallet, engine and shared-models; that check was finder-only (OD-19).
- `@railgun-community/curve25519-scalarmult-wasm` 0.1.5 was last published 2023-07-10 (`RESEARCH.md` section 1).

### 1.4 Contract provenance

- **Local chain pin.** The harness compiles upstream `Railgun-Privacy/contract` at
  `36bcf5ed7cf94bfafb6e1a303e1832c769c16780`. The working tree was clean (`local-e2e.json upstream.commit`,
  `upstream.workingTreeClean: true`). Build: solc `0.8.17+commit.8df45f5f`, optimizer 200 runs, forge 1.8.5
  (`local-e2e.json build`). The solc binary sha256 matches the official list (DEVIATIONS C1,
  `DEVIATIONS.md:11`).
- **Sepolia implementation provenance.** Recorded in `provenance-sepolia.json`: run at 2026-12-16T07:53:03Z, pinned block
  12348244, committed in `99456de8`. The implementation is `0x16dc2574cc30e4deecfb9ba22d95e5126a2fc0b3`, with 22,812
  runtime bytes, compiled with solc 0.8.17. The run built five upstream commits and compared each with the chain:

| Upstream commit | Date | Verdict (`builds[].compare.verdict`) | Differing code bytes | Length delta |
|---|---|---|---|---|
| `4beb117f2dc1fd603364cddd5b642175cac9dffd` | 2024-04-15 | MATCH MODULO LINKS+METADATA | 0 | 0 |
| `665a08e80d38c96e51316c30216edbb4168aaf69` | 2025-06-05 | MATCH MODULO LINKS+METADATA | 0 | 0 |
| `7b2834dbfb82b89d67308b385e0f126474ee12d8` | 2025-07-01 | MISMATCH | 19,695 | −123 |
| `3921efd7fd264b929cdcb3baca10fd5f13cccebb` | 2026-03-26 | MISMATCH | 21,126 | −913 |
| `36bcf5ed7cf94bfafb6e1a303e1832c769c16780` (harness pin) | 2026-08-15 | MISMATCH | 21,148 | −1,169 |

- **Matching commit.** `provenance-sepolia.json verdict` = "MATCH MODULO LINKS+METADATA" and `matchingCommit` =
  `4beb117f…`.
  - The only differences are the linked library addresses (PoseidonT3 `0xf799…de37`, PoseidonT4 `0xa8c1…b442`) and the
    metadata hash.
  - The 4beb117f build used OpenZeppelin 4.9.2 (`builds[0].why`).
- **Consequence (W6S-01, CONFIRMED, low).** Every local test ran against the 36bcf5ed source, which is not the code
  deployed on Sepolia. The R1 follow-up cites @4beb117f in `deployment.ts:157-159`, `BN254.md` section 4 and
  `sepolia-verification.json` (OD-06).
- **Not compared.** RelayAdapt `0x7e3d929EbD5bDC84d02Bd3205c777578f33A214D` has no local build to compare against;
  parity is [UNVERIFIED] (`BN254.md` section 7).

### 1.5 Circuit artifacts

- **Pinned shapes.** 54 shapes are pinned to IPFS root `QmUsmnK4PFc7zDp2cmC4wBZxYLjNyRgWfs5GNcJJ2uLcpU`
  (`packages/settlement-railgun/src/artifacts.ts:8-12`).
- **On-chain parity.** All 54/54 vkeys equal the on-chain Sepolia keys (`sepolia-verification.json verifierParity`,
  curve `bn128`, protocol `groth16`).
- **Hash checks.** Artifact hash checks ran 6 times and passed, covering shapes 1x2, 2x2 and 1x3. This fixed W6S-02, the
  earlier report of `artifactHashChecksPassed=true` with no check run (RPT r1b-d:22, `fixd-sepolia-regen2`).
- **Clean-cache download.** One run downloaded 10,082,188 bytes in 6 downloads from the wallet's IPFS gateway
  (`local-e2e-run1-clean-cache.json`).
- **Licence.** No licence statement was found for the circuits [UNVERIFIED]
  (`tools/railgun-qualification/NOTICE.md:46-48`; §8).

---

## 2. Networks and assets

### 2.1 Chain policy in code

- **Shared policy.** `LOCAL_CHAIN_ID` is 31337 (`packages/settlement-provider/src/network.ts:5`).
  `TESTNET_CHAIN_IDS` is `[31337, 11155111, 84532]` (`network.ts:8`). Mainnets are listed (`network.ts:14`) and
  refused with `MAINNET_REFUSED` (`network.ts:56`).
- **RAILGUN adapter.** It refuses 84532 with `PROVIDER_CHAIN_UNSUPPORTED` and chain 1 with `MAINNET_REFUSED`
  (`packages/settlement-railgun/src/provider.test.ts:123`).
- **Built-in deployments.** The only built-in deployment is `SEPOLIA_CANDIDATE` with status `testnet-candidate`
  (`deployment.ts:142-167`). It is not enabled: each deployment needs an owner approval record, and 31337 must be
  injected (`deployment.ts:166-167`, `core.test.ts:60`).

### 2.2 Local chain 31337 (unmodified upstream contracts)

- **Chain.** anvil 1.8.5 on Node v22.23.5, 4 vCPU Xeon @ 2.30 GHz, `totalMem` 16,868,511,744 bytes
  (`local-e2e.json environment`).
- **Contracts.** Upstream `RailgunSmartWallet`, PoseidonT3/T4, ProxyAdmin and PausableUpgradableProxy at 36bcf5ed, with
  no source change (`local-e2e.json upstream.workingTreeClean: true`).
- **Deviations from the upstream deployment** (`DEVIATIONS.md:11-18`):
  - only these contracts are deployed (C2)
  - treasury is a fresh EOA and governance is not exercised (C3)
  - the production implementation is used, not the stub (C4)
  - vkeys are set only for 01x02 and 02x02 (C5)
  - anvil is used instead of a hardhat node (C8)
- **Size.** Implementation runtime is 23,981 bytes, within EIP-170 (`local-e2e.json` check `contract.size.eip170`).
- **Addresses (local-e2e).** Proxy `0x610178dA211FEF7D417bC0e6FeD39F05609AD788`, token
  `0x68B1D87F95878fE05B998F19b66F4baba5De1aed` (`local-e2e.json deployment`, `token`).
- **Port E2E deployment.** Registered as `railgun-v2-local-31337` (`port-e2e.json deployment.id`).
- **POI on 31337.** The FINAL API refuses a POI-required deployment on 31337 (`port-e2e.json` checks
  `f.v.validateDeploymentRefusesPoiOn31337`, `f.v.factoryRefusesPoiRequiredDeploymentOn31337(W1c-D1)`). POI
  enforcement therefore cannot be exercised locally (§4, row 5).

### 2.3 Sepolia (11155111): read-only verification

Source: `tools/railgun-qualification/sepolia/evidence/sepolia-verification.json`, regenerated by R1-D (RPT r1b-d:21-22).

| Item | Value | Key |
|---|---|---|
| Pinned block | 12349130 (2026-12-16T11:06:48Z); run 11:06:49Z to 11:09:00Z | `pinnedBlock`, `blockTimestampIso`, `runStartedAt`, `runFinishedAt` |
| Mode | `readOnly: true`; POI probe not run (opt-in `--poi-probe`) | `readOnly`, RPT r1b-d:46 |
| Proxy | `0xeCFCf3b4eC647c4Ca6D49108b311b7a7C9543fea`, 1,493 bytes, keccak `0xe9bcdc3b…5a9` | `deployment.proxy` |
| Proxy admin | `0x3d11…f1ae`, a contract | `deployment.proxy.admin`, `adminIsContract` |
| Paused | false | `deployment.proxy.pausedFlag` |
| Owner / treasury | `0x90E1…C62d` / `0x0dCE…E1af` | `deployment.proxy.viaProxy` |
| Fees (shield / unshield / NFT) | 25 / 25 / 25 bps | `deployment.proxy.viaProxy` |
| Last event block | 12327266 | `deployment.proxy.viaProxy.lastEventBlock` |
| Implementation | `0x16dc…c0b3`, keccak `0xd9ed4f83…b016`; provenance MATCH @4beb117f (§1.4) | `deployment`, `provenance-sepolia.json` |
| Verifier parity | 54/54 shapes match, bn128/groth16; POI_3x3 and POI_13x13 vkeys recorded | `verifierParity` |
| POI config | launch block 5944700, deployment block 5784866, `supportsV3` false, no default POI node URL | `poi` |
| Liveness | blocks 12299131..12349130 (50,000 blocks, 10,000-block chunks), complete, 0 errors. Nullified 25, Shield 29, Transact 22, Unshield 18 | `liveness` |

- **Pins equal the code.** The proxy and implementation code hashes in `SEPOLIA_CANDIDATE` (`deployment.ts:146`, `:148`)
  equal this evidence. `core.test.ts:60` asserts this.
- **Earlier run.** Run 1 of the R1-D regeneration (block 12349112) had incomplete liveness: one Shield chunk failed
  with "error code 4444: pruned history unavailable". Run 2 (block 12349130) was complete and is the committed file
  (RPT r1b-d:21-22).
- **Caveat on liveness.** Event signatures for the liveness count come from the 36bcf5ed build
  (`liveness.eventSignaturesFromHarnessBuild36bcf5ed`), but Sepolia runs 4beb117f code. Upstream commits between them
  include "Event + unshield accuracy" and "Add in Action event" (`provenance-sepolia.json builds[2..3].why`).
  - All four counted topics (Nullified, Shield, Transact, Unshield) have non-zero counts. `liveness.note` says "A
    signature the deployment does not emit would count 0 here", so each of these four topics was emitted by the Sepolia
    proxy in the window.
  - The W6 verifier for W6S-01 (CONFIRMED, low) compared ABIs: all 14 ABI items the adapter uses are in both the
    4beb117 and the 36bcf5ed build, and only `event Action` is extra in 36bcf5ed. It also found that `665a08e`
    matches the chain (W6 W6S-01 verdict notes). That comparison was not re-run for this register.
  - Behaviour differences between the two sources (for example where the token blocklist is checked, and the Shield
    emit change) are not covered by signature equality (W6 W6S-01 finding; OD-06).
- **Disclosure (RPT r1b-d:42-46).** An earlier R1-D test run imported the old `verify.mjs` by accident, which then
  ran itself.
  - It made read-only Sepolia RPC calls.
  - It sent one `ppoi_health` POST, which the egress proxy refused with 502.
  - It sent no transaction.
  - The file it overwrote was restored. The script now runs only when executed directly.
- **No Sepolia transactions.** No transaction was sent to Sepolia in any run recorded here.
  - `sepolia-verification.json` has `readOnly: true`.
  - `provenance-sepolia.json scope` reads "Read-only: eth_chainId, eth_blockNumber, eth_getStorageAt, eth_getCode,
    eth_call on Ethereum Sepolia. No transaction was sent."
  - Testnet transactions are an open owner decision (OD-06).

### 2.4 Assets

| Asset | Where | Status | Source |
|---|---|---|---|
| `FIX` fixture TestToken (OZ ERC-20, 18 decimals, public mint) | every local 31337 run: local-e2e, port-e2e, recovery-e2e, browser | synthetic; the only asset ever moved | `local-e2e.json token`, `port-e2e.json token`, `recovery-e2e.json token`, `browser-perf.json token`; DEVIATIONS C7 |
| Sepolia USDC `0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238` | read only | 6 decimals, proxy implementation `0xda31…9068`, blocklisted false; **NOT APPROVED** | `sepolia-verification.json tokens` |
| Sepolia WETH `0xfFf9976782d46CC05630D1f6eBAb18b2324d6B14` | read only | 18 decimals; **NOT APPROVED** | `sepolia-verification.json tokens` |

- No real funds were used. A 6-decimal token was not tested on-chain. The port brief asked for one, but deploying a
  new token contract was out of scope (`port-e2e.json token.note`).
- Asset approval is OD-08.

---

## 3. Test inventory

### 3.1 Repository suites after the R1 merge (M1 run)

The M1 logs were written between 11:12:43Z and 11:13:59Z, in the main checkout of that session.
- That is after `48938cc4` (11:11:56Z) and before `6867d3e1` (11:14:59Z).
- The logs do not record the tree state. They are attributed to `48938cc4`.
- `6867d3e1` was not re-run locally. Its diff is docs, comments and two `provenance` strings. `validateDeployment`
  checks those strings when the module loads (`deployment.ts:102-103`, `:142`).
- CI on `6867d3e1` has since completed (§3.6). It ran on the GitHub merge ref `bc9244a` ("Merge 6867d3e1… into
  d428dffc…"). `d428dffc` is an ancestor of `6867d3e1` (`git merge-base --is-ancestor`), so that merge has the
  `6867d3e1` tree (inference). In that CI run, settlement-provider passed 164/164 and settlement-railgun passed 354/354.
  This register therefore no longer depends on M1 alone for those two packages.

| Suite | Command (from log or report) | Result | Duration | Source |
|---|---|---|---|---|
| `@ghostpay/settlement-provider` | `vitest run --coverage` | 15 files, **164/164** passed, exit 0 | 2.68 s | M1 m1-sp.log (`sp=0`) |
| ↳ coverage | | statements 99.17% (1197/1207), branches 98.45% (1149/1167), functions 98.48% (260/264), lines 99.88% (847/848) | | m1-sp.log:35-38 |
| `@ghostpay/settlement-railgun` | `vitest run --coverage` | 17 files, **354/354** passed, 0 skipped, exit 0 | 55.25 s | M1 m1-rg.log (`rg=0`) |
| ↳ coverage | | statements 98.39% (2576/2618), branches 95.59% (2452/2565), functions 99.61% (512/514), lines 99.89% (1931/1933) | | m1-rg.log:45-48 |
| apps/web dormant UI + invariants | not recorded in the log; the counts match the R1-F command `npx vitest run src/privacyInvariants.test.ts src/test/system-invariants src/features/future/railgun-settlement --coverage=false` | 10 files, **121/121** passed | 4.83 s | M1 m1-web.log; RPT r1b-f:31 (7 invariant files with 85 tests + the folder's 3 files with 36 tests) |
| apps/web typecheck | `tsc -p tsconfig.json --noEmit` | exit 0 | | M1 m1-webtc.log (`webtc=0`) |
| Build, typecheck, lint (both packages) | `tsc -p tsconfig.build.json`, `tsc --noEmit`, `eslint` | no error output; exit codes not recorded | | M1 m1-build.log |

**Real snarkjs in the M1 railgun run.**
- The test `calldata.test.ts:241` ("W6-CRYPTO-09/W6S-05: real snarkjs groth16.verify …") is
  `it.skipIf(!SNARKJS_PRESENT && !SNARKJS_REQUIRED)`.
- It resolves snarkjs with Node resolution from `tools/railgun-qualification` (`calldata.test.ts:21-35`). That
  directory has no `node_modules`, so resolution falls back to the root `node_modules/snarkjs/build/main.cjs`, version
  0.7.6. Checked with `createRequire` from `tools/railgun-qualification/` (re-checked at 2026-12-16T11:59:29Z).
- m1-rg.log shows 354 passed and no skipped tests, so the real-snarkjs test ran.
- R1-INT also ran it with `REQUIRE_SNARKJS=1` (RPT r1b-integ:24).
- In CI on `6867d3e1` (`ts-test (rest-2)`, job 153374370915) the test "W6-CRYPTO-09/W6S-05 …" is listed as passed
  (587 ms), inside 17 files, 354/354 (CI job log `rest-2`, re-fetch with the job-logs API).

**The apps/web tests run in jsdom** (`railgunSettlement.test.tsx:1`, `// @vitest-environment jsdom`), not in a
browser.

### 3.2 Earlier repository runs (history)

| Run | Commit | Result | Source |
|---|---|---|---|
| W6 review baseline | `45470b92` | settlement-railgun 165/165 (11 files; includes the real-snarkjs test only because another worktree with the SDK existed on that host), settlement-provider 117/117 (13 files) | W6 (supply-config lens summary; W6S-05 evidence) |
| R1-A | `83af3d8a` | settlement-provider 14 files 156/156; red phase 38 failed / 1 passed of 39; railgun regression 199/199 | RPT r1-a:8, :13, :20 |
| R1-B | `55d08397`, `84e02a62` | settlement-railgun 14 files 252/252, 0 skipped; same with `REQUIRE_SNARKJS=1`; red phase 47 tests, 45 failed | RPT r1-b:15, :17, :25 |
| R1-C | `cdf1ddb9`, `8d714535` | settlement-railgun 14 files 245/245; red phase 41 tests, 40 failed | RPT r1-c:9, :14 |
| R1-INT | `9aeaccc9`, `92b54bb8` | settlement-provider 15 files 164/164; settlement-railgun 16 files 311/311 with `REQUIRE_SNARKJS=1`, 0 skipped; red runs 7 failed / 1 passed (sp) and 12 failed (rg) | RPT r1b-integ:18, :24, :37-38 |
| R1-F | `10ae1934` | settlement-railgun 17 files 354/354; apps/web folder 3 files 36/36; invariants 10 files 121/121 | RPT r1b-f:21, :27, :31 |

### 3.3 Harness suites (R1-D)

These ran in the worktree of R1-D (base `9aeaccc9`) and were committed as `0d2ce3a2`.
- The settlement packages were imported from the built `dist` of that worktree (`recovery-e2e.json scope`).
- Package code outside `ui-model*` and the web UI is the same at `9aeaccc9` and `48938cc4`. The harness tree is the
  same at `0d2ce3a2` and `48938cc4` (Baseline).
- The harness was not re-run on `48938cc4` or `6867d3e1`. CI does not run it either: it is not a root workspace, and
  none of the four CI job logs read for this register (`ts-check`, `ts-test (web)`, `ts-test (rest-1)`,
  `ts-test (rest-2)` on `6867d3e1`) mentions `railgun-qualification`.

Time is the shell `real` line of each log (wall clock). The report rounds these to one decimal.

| Command | Result | Time (`real`) | Source |
|---|---|---|---|
| `node --test test/port.unit.test.mjs test/sepolia.unit.test.mjs` | 22 tests, 22 pass, 0 fail | 3.061 s | RPT r1b-d:12; fixd-unit3.log |
| `npm test` (offline; anvil gated) | 33 tests: 30 pass, 0 fail, **3 skipped** (the anvil tests; a skip is not a pass) | 3.387 s | RPT r1b-d:14; fixd-npmtest.log |
| `REQUIRE_ANVIL=1 node --test test/port.e2e.test.mjs`, run 1 | 75 tests: 74 pass, 1 todo (residual R1-W1c-D1) | 21.567 s | RPT r1b-d:15; fixd-port-e2e-test1.log |
| same, run 2 | 75 tests: 74 pass, 1 todo | 21.098 s | RPT r1b-d:16; fixd-port-e2e-test2.log |
| `REQUIRE_ANVIL=1 node --test test/recovery.e2e.test.mjs`, run 1 | 61/61 pass | 14.674 s | RPT r1b-d:17; fixd-rec-e2e-test1.log |
| same, run 2 | 61/61 pass | 14.168 s | RPT r1b-d:18; fixd-rec-e2e-test2.log |
| `npm run test:e2e` | 167 tests: 166 pass, 1 todo | 24.609 s | RPT r1b-d:19; fixd-test-e2e.log |
| `npm run e2e -- --label r1-fix-d` | `local-e2e.json` PASS 55/55 | 10.918 s | RPT r1b-d:20; fixd-npm-e2e.log |
| `node sepolia/verify.mjs`, runs 1 and 2 | block 12349112 (liveness incomplete); block 12349130 (complete) | 2m34.593s; 2m11.068s | RPT r1b-d:21-22; fixd-sepolia-regen.log, fixd-sepolia-regen2.log |

The 167 tests in `test:e2e` break down as 8 offline, 22 unit, 1 local-e2e runner, 75 port and 61 recovery tests
(`tools/railgun-qualification/package.json` `test:e2e` runs `test/*.test.mjs`).

### 3.4 Harness evidence files (runs recorded inside the JSON)

| Evidence | Generated (UTC) | Committed | Result | Notes |
|---|---|---|---|---|
| `local-e2e.json` | 11:05:05 | `0d2ce3a2` | PASS 55/55 (`summary`) | label `r1-fix-d`; warm cache |
| `local-e2e-run1-clean-cache.json` | 06:26:22 | `533f94a0` | PASS 56/56 | W1 run; clean artifact cache; includes `sepoliaVkeyCrossCheck` |
| `local-e2e-run2-warm-cache.json` | 06:26:46 | `533f94a0` | PASS 55/55 | W1 run |
| `port-e2e.json` | R1: 11:03:08, 11:03:29, 11:04:31 | `0d2ce3a2` | 73/73 checks, 0 defects; residual `R1-W1c-D1.engineAssertedPoi` (medium) | `runs[]` also keeps 3 pre-R1 runs (08:10 to 08:12): 57/57 "PASS" with defect `f.v.poiLieNotDetectable` reproduced |
| `recovery-e2e.json` | R1: 11:03:54, 11:04:08, 11:04:36 | `0d2ce3a2` | 60/60 checks, 0 defects, 0 residuals | `runs[]` also keeps 3 pre-R1 runs (08:11 to 08:12): 45/45 "PASS" with defects `7b.creationBlockBetweenFirstAndLastActivityUndetected` and `5b.restoreConfirmsDepositFromUnrelatedReceipt` reproduced |
| `browser/evidence/browser-perf.json` | 08:13:10 | `cc9fc499` | `result` recorded per scenario (§5, §6) | bundles only the pinned SDK |
| `provenance-sepolia.json` | 07:53:03 | `99456de8` | 5 builds compared (§1.4) | |
| `sepolia/evidence/sepolia-verification.json` | 11:06:49 to 11:09:00 | `0d2ce3a2` | read-only verification (§2.3) | |

### 3.5 Property-based and fuzz tests (configured case counts)

All properties use fixed seeds. The vitest logs do not print executed case counts, so the numbers below are the
configured `numRuns` from the code at `6867d3e1`.
- With no failure, fast-check runs `numRuns` cases per property.
- `fuzz.test.ts:205` asserts that the configured total is at least 10,000.

| Package / file | Configured `numRuns` | Lines |
|---|---|---|
| settlement-provider `network.test.ts` | 2,000 + 3,000 + 3,000 = 8,000 | :91, :160, :180 |
| settlement-provider `lifecycle.test.ts` | 1,000 + 3,000 = 4,000 | :79, :158 |
| settlement-provider `eligibility`, `activation`, `fees`, `journal` | 1,000 + 1,000 + 1,500 + 1,000 = 4,500 | `eligibility.test.ts:62`, `activation.test.ts:63`, `fees.test.ts:120`, `journal.test.ts:139` |
| settlement-provider `robustness.test.ts` | 14 validators × 400 + 1,500 + 500 = 7,600 | :35-53, :58, :65 |
| settlement-provider `remediation-r1.test.ts` | 3,000 + 2,000 = 5,000 | :690, :704 |
| **settlement-provider total** | **29,100** | |
| settlement-railgun `fuzz.test.ts` | 2 × 2,500 + 2,000 + 1,500 + 1,500 + 1,000 + 1,000 + 1,000 = 13,000 | :68, :90, :107, :119, :134, :154, :200 |
| settlement-railgun `ui-model*.test.ts` | 500 + 400 + 500 + 1,000 + 600 = 3,000 | `ui-model.test.ts:157`, `:243`; `ui-model-status.test.ts:70`, `:121`; `ui-model-r1.test.ts:457` |
| settlement-railgun `recovery/inventory.fuzz.test.ts` | 1,200 + 1,500 + 800 + 1,000 + 600 + 400 = 5,500 | :71, :86, :100, :113, :130, :156 |
| settlement-railgun `recovery/safeguards.test.ts`, `recovery/remediation-r1.test.ts` | 1,500 + 300 = 1,800 | `safeguards.test.ts:169`, `remediation-r1.test.ts:607` |
| **settlement-railgun total** | **23,300** | |

Review-time checks run by W6 at `45470b92`. These are not repo tests (W6 crypto lens):
- `feeFromBps` (floor) against upstream `getFee(isInclusive=true)`: 120,042 cases, 0 mismatches.
- 0zk address decoding against engine `decodeAddress`/`encodeAddress`: 4,000 cases, 0 disagreements.

### 3.6 CI on PR #1013 (2026-12-16)

Read-only `gh api` check-runs, first at 2026-12-16T11:17:12Z and repeated at 11:26:10Z with the same result for the
three pre-R1 heads. `6867d3e1` was read again at 11:51:11Z and 11:55:58Z, after its last check run completed
(11:35:59Z); both reads gave the same counts.

| Head | Check runs | success | skipped | neutral | failure | Notes |
|---|---|---|---|---|---|---|
| `45470b92` | 49 | 45 | 3 | 1 | 0 | pre-R1 code |
| `0bec6764` | 49 | 45 | 3 | 1 | 0 | pre-R1 code |
| `01d001b3` | 49 | 45 | 3 | 1 | 0 | pre-R1 code; example run `actions/runs/49758599176` |
| `48938cc4` | 0 | | | | | no check runs recorded at 11:17:12Z or 11:51:11Z |
| `6867d3e1` | 49 | 45 | 3 | 1 | 0 | R1 code; completed. Jobs checked out the merge ref `bc9244a` ("Merge 6867d3e1… into d428dffc…") |

Every head above that has check runs has the same non-success checks:
- Skipped: "Post-deployment smoke test", "Deploy to GitHub Pages", and "Release gates (typecheck, lint, unit, mocked
  lean browser suite)". **A skipped check is not a pass.**
- Neutral: "Mergify Merge Queue".

**The pre-R1 heads do not contain R1.** At `45470b92`, `0bec6764` and `01d001b3`, the real-snarkjs test was hard-wired
to a path of another worktree and skipped in CI (`git show <sha>:packages/settlement-railgun/src/calldata.test.ts` lines
223-225; W6S-05, W6-CRYPTO-09).

**CI on `6867d3e1` (R1 code).** Job logs read with `gh api repos/{owner}/{repo}/actions/jobs/<id>/logs`. They are not
committed; the same command reads them again:

| Job (id) | What ran | Result |
|---|---|---|
| `ts-test (rest-1)` (153374370952) | `@ghostpay/settlement-provider` test | 15 files, 164/164 passed (`rest1.log`) |
| `ts-test (rest-2)` (153374370915) | `@ghostpay/settlement-railgun` test | 17 files, 354/354 passed; the real-snarkjs test passed (587 ms) (`rest2.log`) |
| `ts-test (web)` (153374370781) | apps/web unit tests | main run 380 files passed, 1 skipped (`src/features/btc/regtest.e2e.test.ts`); 5,064 tests passed, 1 skipped; `nocov` run 7 files, 20/20. The RAILGUN folder: `railgunSettlementR1.test.tsx` 17, `railgunSettlement.test.tsx` 13, `dormant.test.ts` 6 tests, all passed (`web.log`) |
| `ts-check` (153374370548) | build, guards, `npm audit --omit=dev --audit-level=high` | success; the audit step printed "found 0 vulnerabilities" (`tscheck.log`) |

- This is the first completed CI run that contains R1 code. The harness is not in it (§3.3).
- The skipped "Release gates" check means the release-gate suite did not run on `6867d3e1` either.

**How CI reaches these packages.**
- The `rest-*` shards run every root workspace except five excluded ones (`.github/workflows/ci.yml:128`, `:166-169`).
  At `6867d3e1`, settlement-provider sorts into `rest-1` and settlement-railgun into `rest-2` (computed with
  `npm query '.workspace'`).
- Root CI runs `npm audit --omit=dev --audit-level=high` for the root workspace only (`ci.yml:114`). It does not audit
  the harness lockfile (W6S-08).

### 3.7 Mission §9 test types: where each stands

| Test type (MISSION §9) | Evidence | Status |
|---|---|---|
| Unit | §3.1, §3.3 unit | run |
| Integration | `integration-r1.test.ts` (both packages); harness port E2E with the real SDK against the FINAL adapter | run |
| SDK compatibility | harness offline tests; `port-e2e.json` with wallet 11.3.5 / engine 9.9.1 / shared-models 8.2.3 | run (pinned versions only) |
| Contract interface | `local-e2e.json` against unmodified upstream contracts at 36bcf5ed; Sepolia read-only interface and verifier parity | run (local code ≠ Sepolia code, §1.4) |
| End-to-end synthetic | local-e2e, port-e2e, recovery-e2e, browser baseline | run on 31337 only |
| Property-based / fuzz | §3.5 | run (configured counts) |
| Stress | 50 concurrent acquires, exactly 1 wins (`settlement-provider/src/journal.test.ts:52`); interleaved-tab fuzz (`journal.test.ts:114`) | partial: no load or soak test against a chain |
| Browser compatibility | §6 | Chromium headless only |
| Mobile performance | §5.4 | CDP emulation only; physical devices NOT TESTED |
| Recovery | §7 | run on 31337 with memdown |
| Regression | R1 `remediation-r1.test.ts` suites with red phases (§3.2); port/recovery `runs[]` before and after R1 | run |
| Dependency and licensing | §8 | run on the harness tree |
| Production build verification | M1 m1-build.log (tsc builds, typecheck, lint); apps/web typecheck; CI `ts-check` on `6867d3e1`: the "Run npm run build" step succeeded and its log shows the `@ghostpay/settlement-provider`, `@ghostpay/settlement-railgun` (`tsc -p tsconfig.build.json`) and `@ghostpay/web` (`tsc -p tsconfig.json --noEmit && vite build`) builds (`tscheck.log`) | partial: `apps/web` production bundle on R1 code built only in CI, not locally; the lean-build profile does not list `settlement-*` (RPT r1b-f:122; OD-21) |

---

## 4. Negative and boundary case matrix (MISSION §9)

Abbreviations:
- `sp/` = `packages/settlement-provider/src/`
- `rg/` = `packages/settlement-railgun/src/`
- `rec/` = `packages/settlement-railgun/src/recovery/`
- `port:`, `rec-e2e:` and `local:` = check IDs in `port-e2e.json`, `recovery-e2e.json` and `local-e2e.json`

| # | Negative case (MISSION §9) | Unit / property coverage | Real-SDK or on-chain coverage (31337) | Status and gaps |
|---|---|---|---|---|
| 1 | Invalid network configuration | `sp/network.test.ts:24` (mainnet refused even when allowlisted), `:33` (junk), `:42` (mainnet, unknown chain, mismatched assets); `rg/provider.test.ts:123` (84532, chain 1), `:143` (code-hash mismatch, implementation swap, pause, fee above pin, chain mismatch, mainnet RPC); `rg/core.test.ts:71`, `:104`; `rg/remediation-r1.test.ts:270` (public deployment without POI refused); `rec/inventory.test.ts:126` | `port:f.v.validateDeploymentRefusesPoiOn31337`, `port:f.v.factoryRefusesPoiRequiredDeploymentOn31337(W1c-D1)`; `local:negative.d1.boundParams.chainID=1` ("ChainID mismatch"), `local:negative.d3.eip155.wrongChainIdSignature` | COVERED |
| 2 | Unsupported assets | `sp/network.test.ts:42` (mismatched or duplicate assets), `:99`; `rg/provider.test.ts:123` (`ASSET_UNKNOWN`), `:425` (`ASSET_NOT_APPROVED`) | none: the refusal happens before any chain call | COVERED (unit only) |
| 3 | Incorrect amounts | `rg/provider.test.ts:123` (`AMOUNT_OUT_OF_BOUNDS` for 2^120), `:348` (`AMOUNT_MISMATCH`, 250,001); `sp/fees.test.ts:50` (bigint conservation); `sp/robustness.test.ts` `parseAmount` property; `rg/fuzz.test.ts:154` (fee conservation) | `local:negative.u3.unshieldValueInflation` ("Invalid Withdraw Note"); `local:conservation.noValueCreated` | COVERED |
| 4 | Invalid proofs | `rg/calldata.test.ts:70`, `:103`, `:212`, `:231`, `:241` (real snarkjs); `rg/provider.test.ts:348` (`PROOF_INVALID`); `rg/remediation-r1.test.ts:595` (a.x + p refused); `rg/fuzz.test.ts:68` (proof and signal mutation, 2 × 2,500 configured) | `local:negative.a1` to `a6` ("Snark: Invalid negation", "Invalid Snark Proof", "Snark: Input > SNARK_SCALAR_FIELD"), `local:negative.u2`; `local-e2e.json snarkjsVerify` (real true, mutatedProof false, mutatedSignal false); `port:f.ii.proofByteRefused(chain gas estimate rejects)` (`CALLDATA_INVALID`), `port:f.iii.commitmentRefused`, `port:f.iv.targetRefused` | COVERED. State was unchanged after every local negative (`local-e2e.json negatives`). |
| 5 | Failed eligibility verification | `sp/eligibility.test.ts:10` onward; `rg/provider.test.ts:405` (POI buckets; unreachable gives unavailable or degraded), `:425` (`ELIGIBILITY_NOT_MET`, `CONSENT_REQUIRED`); `rg/remediation-r1.test.ts:283` (engine enforces other, missing or stale POI lists) | `port:f.v.statusPoiMismatchRefused(ENGINE_MISMATCH)`, `port:f.v.realPortPoiListsRefusedOnHardhat(engine enforces none)` | **PARTIAL.** No live POI node was contacted (`port-e2e.json egress`: 0 POI requests). Residual R1-W1c-D1 (medium): POI status is asserted by the engine port and a lying port is not detectable (`port-e2e.json residuals`). This cannot run on 31337 (§2.2). |
| 6 | Failed wallet initialization | `rg/provider.test.ts:311`; `sp/runtime.test.ts:35` (WASM disabled fails closed) | `port:setup.otherPinnedWalletRefused(ENGINE_MISMATCH)`; browser `ghostpayCsp` and `wasmDisabled` (`--jitless`) fail at `engineInit` (`browser-perf.json summary`) | COVERED |
| 7 | Interrupted proof generation | `rg/provider.test.ts:335` (interrupted gives abandoned; prove failure gives failed), `:348` (implementation swap while proving); `rg/remediation-r1.test.ts:229` (expiry passes while proving), `:634` (a proving call that never returns times out with `DEPENDENCY_UNAVAILABLE`; journal failed); harness `test/port.unit.test.mjs:309` (abort signal) | none: no E2E check aborts a real prover run. The SDK call cannot be cancelled and keeps running in the background (DEVIATIONS P3, `DEVIATIONS.md:41`) | **PARTIAL** (unit and port-unit only) |
| 8 | Failed synchronization | `rg/provider.test.ts:321` (`SYNC_FAILED`, no journal record); `rec/restore.test.ts:264` | `rec-e2e:4.interrupted.SCAN_INTERRUPTED`; `port:g.engineRpcFailure.failClosed` | COVERED |
| 9 | External service unavailability | `rg/provider.test.ts:405` (POI unreachable), `:437` (broadcaster unavailable, no fallback); `rg/remediation-r1.test.ts:327` (relayed without consent makes no broadcaster, RPC or engine call), `:454` (names POI node, indexer, artifact host) | `port:g.relayed.noBroadcaster.refusedNoFallback`, `port:g.relayed.unavailableBroadcaster.refusedNoFallback`, `port:g.relayed.broadcasterNeverCalledOnLocal`; `port:f.vi.tamperedCachedArtifactRefused(ARTIFACT_MISMATCH)` | **PARTIAL.** NOT COVERED: live Waku broadcaster, live POI aggregator, quick-sync indexer outage, and a live IPFS outage (artifacts came from cache or a local mirror; the clean-cache run only tested success). |
| 10 | RPC failures | `rg/provider.test.ts:123` (getCode down gives `DEPENDENCY_UNAVAILABLE`/`RPC_UNAVAILABLE`), `:157` (engine gas estimate failure); `rec/restore.test.ts:264` | `port:g.rpcFailureAtQuote.noRecord`, `port:g.rpcFailureAfterProof.failClosed` (journal failed), `port:g.engineRpcFailure.failClosed` | COVERED (simulated). One real Sepolia RPC error (4444, pruned history) was recorded as incomplete liveness, not hidden (§2.3). |
| 11 | Insufficient balances | `rg/provider.test.ts:348` (`INSUFFICIENT_BALANCE`, fake port) | none: no harness check spends above the shielded balance | **PARTIAL** (unit with a fake port only) |
| 12 | Interrupted transaction processing | `sp/remediation-r1.test.ts:52` (submitted leaves only with chain evidence); `rg/remediation-r1.test.ts:141` (abandon at depth, evidence recorded, late inclusion still found); `rec/remediation-r1.test.ts:73` (snapshot while proving, journal lost) | `port:e.afterCrash.openRecordSubmitted`, `port:e.retryRefusedUntilReconciled`, `port:e.reauthorizeRefused`, `port:e.newInstanceReconcilesConfirmed(noHash, Shield log by npk)`, `port:e.unsentDepositAbandoned(watched)`, `port:e.abandonWithoutAcknowledgementRefused(CONSENT_REQUIRED)`; `port:a.journal.submittedBeforeReturn` | COVERED |
| 13 | Browser storage loss | `rec/restore.test.ts:45`, `:68` onward; `rec/safeguards.test.ts:67` | `rec-e2e:8.gate.afterWipe.RESTORE_REQUIRED`, `rec-e2e:3.balancesEqualPreWipe(creationBlock)`, `rec-e2e:3.balancesEqualPreWipe(deploymentBlock)`, `rec-e2e:6.balanceAfterRestoreEqualsPreWipe` | **PARTIAL.** The wipe is "stop the engine, drop its memdown store and port metadata, start over a new empty store" (`recovery-e2e.json wipeMeaning`). Loss of real browser IndexedDB is NOT TESTED. |
| 14 | Incorrect recovery credentials | `rec/restore.test.ts:121` | `rec-e2e:2.wrongPassword.WRONG_CREDENTIALS.beforeAnySessionWriteOrScan`, `rec-e2e:2.wrongIndex.WRONG_CREDENTIALS.beforeAnySessionWriteOrScan` (0 session writes) | COVERED |
| 15 | Corrupted backups | `rec/inventory.test.ts:144`, `:156`, `:166`; `rec/inventory.fuzz.test.ts:75` (any single byte), `:90` (truncation or extension); `rec/remediation-r1.test.ts:178` (self-made backup confirmation refused), `:791` (confirmation envelope) | `rec-e2e:8.corruptedByteRefused`, `rec-e2e:8.truncatedRefused`, `rec-e2e:8.undecodedInventoryRefused`, `rec-e2e:8.gate.plainBackupObjectRefused(BACKUP_UNCONFIRMED, RG-REC-03)` | COVERED for the recovery inventory. The inventory is not in GhostPay's shipped backup format (OD-18, `OWNER_DECISIONS.md` "OD-18 Recovery policy and finality depth"; `packages/settlement-railgun/src/recovery/README.md:97-99`), so a corrupted shipped backup that carries it is NOT COVERED. |
| 16 | Incomplete recovery inventories | `rec/inventory.test.ts:229`, `:237`, `:252`, `:258`; `rec/restore.test.ts:144`; `rec/safeguards.test.ts:59` | `rec-e2e:8.scanStartUnknownRefused`, `rec-e2e:8.unreconcilableIntentStaysUnresolved(RG-REC-06)`, `rec-e2e:8.unresolvedRestoreStillBlocksSpends`, `rec-e2e:7b.creationBetweenFirstAndLastActivity.flaggedAndAllNotesRecovered(W1c-D2)` | COVERED |
| 17 | Duplicate operation attempts | `sp/journal.test.ts:40`, `:52` (50 concurrent tabs: exactly 1 wins), `:114`; `sp/remediation-r1.test.ts:196`; `rg/provider.test.ts:196`, `:221` (`DUPLICATE_AUTHORIZATION`); `rec/restore.test.ts:162` (concurrent restore refused) | `port:d.duplicateRefused`, `port:d.noSecondTx`, `port:d.journalUnchanged`; `local:negative.b1` ("nonce too low"), `local:negative.b2`/`b3` ("RailgunLogic: Note already spent") | COVERED |

Observations recorded by design, not as failures (`local-e2e.json`):
- `verificationBypassObservation`: an `eth_call` from `0x…dEaD` succeeds.
- `staleRoot`: a stale Merkle root is accepted.
- `negative.d2.otherRailgunInstance` is labelled `stateSeparation-notProofBinding` and was refused with "Invalid Merkle
  Root".

---

## 5. Performance benchmarks

### 5.1 Node proof generation (anvil 31337, 4 vCPU Xeon @ 2.30 GHz)

| Run | Transfer 01x02 | Unshield 01x02 | Transfer 02x02 (multi-input) | Source |
|---|---|---|---|---|
| R1-D, warm cache (11:05:05Z) | 1,037 ms (CPU 3,000) | 903 ms (CPU 2,551) | 1,166 ms (CPU 3,362) | `local-e2e.json proofs[0..2]` |
| W1 run 1, clean cache (06:26:22Z) | 1,060 ms (CPU 2,994) | 990 ms (CPU 2,808) | 1,107 ms (CPU 3,164) | `local-e2e-run1-clean-cache.json proofs` |
| W1 run 2, warm cache (06:26:46Z) | 1,171 ms (CPU 3,114) | 888 ms (CPU 2,466) | 1,178 ms (CPU 3,360) | `local-e2e-run2-warm-cache.json proofs` |

- **Port E2E, latest R1 run (11:04:31Z).** Six proofs: transfer 01x02 1,096 ms; transfer 02x02 1,889 / 1,068 /
  1,290 / 1,180 ms; unshield 01x02 1,225 ms (`port-e2e.json proofs`). The step
  `b.authorize(sync+prove+verify)` took 2,025 ms (`port-e2e.json timings`). Verifier calls: 65.
- **Port E2E, other two R1 runs.** `[1055, 1095, 1178, 1214, 1278, 871]` and `[1094, 1172, 1108, 1118, 1075, 910]` ms
  (`port-e2e.json runs[3..4].proofMs`).
- **Whole runs** (`metrics`):

| Run | Total | CPU | Engine init | Other |
|---|---|---|---|---|
| R1-D warm (`local-e2e.json`) | 10,066 ms | 11,679 ms | 98 ms | |
| W1 run 1, clean cache | 17,440 ms | 12,494 ms | | artifact fetch 1,534 ms (01x02) and 1,283 ms (02x02); forge build 4,064 ms |
| W1 run 2, warm cache | 10,353 ms | 11,480 ms | | |

### 5.2 Gas (anvil 31337, upstream 36bcf5ed)

| Operation | gasUsed | Source |
|---|---|---|
| ERC-20 approve | 46,194 | `port-e2e.json a.gasUsed[0]` |
| Shield | 852,687 | `port-e2e.json a.gasUsed[1]`; `local-e2e.json` |
| Transfer 01x02 | 1,079,198 (R1-D); 1,079,174 (run 1); 1,079,210 (run 2; also port-e2e, limit 1,321,224) | `local-e2e*.json proofs[0]`; `port-e2e.json b` |
| Unshield 01x02 | 1,134,937 (R1-D); 1,134,949 (run 1); 1,134,973 (run 2); 1,129,610 (port-e2e) | `local-e2e*.json proofs[1]`; `port-e2e.json c.gasUsed` |
| Transfer 02x02 | 1,111,057 (R1-D); 1,111,021 (run 1); 1,111,045 (run 2) | `local-e2e*.json proofs[2]` |
| setVerificationKey (setup only) | 724,267 (1x2); 770,192 (2x2) | `local-e2e.json verificationKeys` |
| Transfer 01x02 in browser baseline | 1,079,198 | `browser-perf.json runs.baseline.checks.transferGasUsed` |

Gas on Sepolia was not measured; no Sepolia transaction was sent.

### 5.3 Browser (headless Chromium 158.0.8127.88, Playwright 1.63.0, same host)

Source: `browser/evidence/browser-perf.json summary.baseline`, run at 2026-12-16T08:13:10Z and committed in `cc9fc499`.
Baseline viewport 1280×800, CPU throttle 1.

| Step | Time |
|---|---|
| SDK load | 484 ms |
| Engine start | 2 ms |
| Load provider | 148 ms |
| Wallet create | 133 / 59 ms |
| Artifact fetch 01x02 | 420 ms for 4,429,517 bytes served |
| Shield | 176 ms |
| Scan after shield / after transfer | 144 / 114 ms |
| Transfer submit | 57 ms |

| Proof mode | Samples (ms) | Median | snarkjs fullProve median | Max heartbeat gap (ms) | Peak JS heap | Peak Chromium-tree RSS |
|---|---|---|---|---|---|---|
| Main thread | 1202, 1127, 1169 | 1169 | 1022 | 143, 127, 125 | 55,940,208 B | 1,452,511,232 B |
| Web Worker | 1465, 1142, 1236 | 1236 | 1012 | 79, 100, 137 | 39,323,024 B | 1,027,174,400 B |
| Main thread, single-threaded | 2776, 2650, 2844 | 2776 | 2621 | 2527, 2389, 2609 | 59,202,304 B | 1,264,807,936 B |

- The circuit artifacts sit in IndexedDB as 9,132,186 bytes (`runs.baseline.stats.artifactStoreBytes`).
- They were served from a local mirror, not from IPFS (`summary.baseline.artifactBytesServed`).

### 5.4 Mobile: CDP emulation only

**EMULATION ONLY.** These runs use CDP CPU throttling and a 412×915 mobile viewport on desktop Chromium. They are not a
physical device. Each mode was sampled once. Physical mobile devices are **NOT TESTED** (`browser-perf.json notTested`,
`runs.throttle*Mobile.emulation.note`).

| Scenario | SDK load | Artifact fetch | Main-thread proof (heartbeat gap) | Worker proof (gap) | Single-threaded proof (gap) |
|---|---|---|---|---|---|
| CPU throttle 4× | 1,454 ms | 1,409 ms | 2,531 ms (501 ms) | 2,395 ms (394 ms) | not run |
| CPU throttle 6× | 2,825 ms | 2,409 ms | 3,919 ms (887 ms) | 3,093 ms (584 ms) | 18,805 ms (17,112 ms) |

Peak Chromium-tree RSS was 1,099,517,952 B (4×, main thread) and 1,130,688,512 B (6×, main thread)
(`summary.throttle4Mobile`, `summary.throttle6Mobile`).

### 5.5 Bundle sizes (esbuild 0.28.2, minified, ESM)

Source: `browser-perf.json build`. Build time 796 ms, 0 warnings.

| File | Raw | gzip | brotli |
|---|---|---|---|
| `rg-sdk.js` | 10,114,245 | 2,740,003 | 2,105,533 |
| `rg-prove-worker.js` | 313,475 | 69,419 | 58,109 |
| poseidon-hash-wasm `.wasm` | 1,936,566 | 886,867 | 793,049 |
| curve25519-scalarmult-wasm `.wasm` | 29,793 | 13,717 | 11,560 |
| **SDK total** | **12,080,604** | **3,640,587** | **2,910,142** |

- **Largest bundle inputs.** wallet 11,081,436 B; circomlibjs fork 2,695,964 B; ethers 1,703,954 B; engine 1,481,205 B.
- **01x02 circuit download.** 4,429,517 B compressed: zkey.br 3,534,304 + wasm.br 891,957 + vkey 3,256.
- **Not in GhostPay's bundle.** None of this is in the apps/web bundle. The dormant UI imports no SDK, prover or
  settlement package (`apps/web/src/features/future/railgun-settlement/dormant.test.ts`, the tests "imports no SDK,
  prover, settlement package or network code" and W6S-07).

### 5.6 Memory (Node RSS)

| Run | Peak RSS (sampled) | maxRSS (`getrusage`) | Source |
|---|---|---|---|
| R1-D warm | 489,684,992 B | 479,232 KiB | `local-e2e.json metrics` |
| W1 run 1, clean cache | 535,232,512 B | 522,688 KiB | `local-e2e-run1-clean-cache.json metrics` |
| W1 run 2, warm cache | 503,291,904 B | 491,496 KiB | `local-e2e-run2-warm-cache.json metrics` |

Browser memory is in §5.3 and §5.4. Restore timings are in §7.

---

## 6. Browser compatibility matrix and CSP

### 6.1 Matrix

| Environment | Status | Result | Source |
|---|---|---|---|
| Chromium 158 headless (Linux, Playwright 1.63.0) | TESTED | full flow on 31337: shield, scan, transfer proof (main thread, worker, single-threaded), submit; `sdkFlowOnChainVerified: true` | `browser-perf.json runs.baseline` |
| Chromium 158 headless, mobile CDP emulation (4×, 6×) | TESTED (emulation) | full flow, `sdkFlowOnChainVerified: true` | `runs.throttle4Mobile`, `runs.throttle6Mobile` |
| Chromium with WebAssembly disabled (`--jitless`) | TESTED | `WebAssembly` undefined; `engineInit` fails "WebAssembly is not defined"; settlement-provider `assertRuntime` gives `RUNTIME_UNSUPPORTED` | `runs.wasmDisabled.variants`, RPT phase2a-3:14, :86 |
| Chromium with `--noexpose_wasm` | TESTED | no effect in Chromium 158 (`WebAssembly` still an object) | RPT phase2a-3:14 |
| Chromium headed | **NOT TESTED** | | `browser-perf.json notTested.chromiumHeaded` |
| Firefox | **NOT TESTED** | | `notTested.firefox` |
| WebKit / Safari | **NOT TESTED** | | `notTested.webkitSafari` |
| Tor Browser | **NOT TESTED** | `--jitless` only approximates its safer mode | `notTested.torBrowser` |
| Physical mobile (iOS, Android) | **NOT TESTED** | | `notTested.physicalMobile` |
| apps/web dormant UI | jsdom only (vitest) | 36/36 folder tests, axe-core checks, keyboard tests (R1-F at `10ae1934`); the same three files passed 17 + 13 + 6 tests in CI `ts-test (web)` on `6867d3e1` | `railgunSettlement.test.tsx:1`, `:22`, `:46`; RPT r1b-f:27; CI log `web.log` (§3.6) |

Tor Browser compatibility would only describe whether the client runs there. It is not on-chain confidentiality and
not a privacy result.

### 6.2 CSP results

GhostPay's production CSP does not allow the SDK to run.
- `apps/web/index.html:12-13` (meta) and `apps/web/public/_headers:5` both set `script-src 'self'` and
  `worker-src 'self'`.
- Neither has `'wasm-unsafe-eval'` or `blob:`.
- The harness used the meta CSP, adding only the loopback anvil origin to `connect-src`
  (`browser-perf.json cspScenarios.note`).

| Scenario | Result | Source |
|---|---|---|
| Exact GhostPay CSP | `engineInit` fails: "WebAssembly.instantiateStreaming(): … violates … because unsafe-eval is not an allowed source of script … \"script-src self\"" | `summary.ghostpayCsp.failures` |
| + `'wasm-unsafe-eval'` | init, wallet creation, shield and scan work. Both proof modes time out at 90 s. 4 CSP violations: "Creating a worker from 'blob:…' violates … worker-src 'self'" | `summary.ghostpayCspWasm`, `runs.ghostpayCspWasm.cspViolations` (4) |
| + `'wasm-unsafe-eval'` + `worker-src 'self' blob:` | main-thread proof 1,264 ms, worker proof 1,461 ms, 0 violations. Submit was not exercised in this scenario (`sdkFlowOnChainVerified: false`, no `transferSubmit` step) | `summary.ghostpayCspWasmBlob`, `runs.ghostpayCspWasmBlob.steps` |

- No POI sentinel requests were made in any scenario (`poiSentinelRequests` is empty).
- **Strict-CSP false positive (W5).** Under a strict CSP the synchronous runtime probe reports WebAssembly as available;
  the asynchronous probe does not. This is pinned in `sp/remediation-r1.test.ts:575`.
- Changing the CSP is OD-10.

---

## 7. Recovery qualification results

Source: `recovery-e2e.json`, generated at 11:04:36Z and committed in `0d2ce3a2`.
- Result: 60/60 checks, 0 defects, 0 residuals.
- Scope: local anvil 31337 only, synthetic assets and keys. The recovery module was imported from the built
  `packages/settlement-railgun/dist` (`scope`).
- Activity blocks: C0 21, B1 23, B2 1224, B3 1238, head 1250 (`activity`). Inventory size: 1,048 bytes
  (`inventoryBytes`).

### 7.1 Results by area

| Area | Outcome | Evidence |
|---|---|---|
| Storage loss (engine wipe) | Spends are refused until restore (`RESTORE_REQUIRED`). After restore, balances equal the pre-wipe values, whether the scan starts at the creation block or the deployment block. | checks `8.gate.afterWipe.RESTORE_REQUIRED`, `3.adapterSpendBeforeRestoreRefused`, `3.balancesEqualPreWipe(creationBlock)`, `3.balancesEqualPreWipe(deploymentBlock)`, `6.balanceAfterRestoreEqualsPreWipe`; unit `rec/restore.test.ts:45`, `:68` onward |
| Wrong credentials (password, derivation index) | `WRONG_CREDENTIALS` before any session write or scan; 0 session writes | `restores[0..1]` (`2.wrongPassword` 74 ms, `2.wrongIndex` 67 ms); unit `rec/restore.test.ts:121` |
| Corrupted inventory | single-byte corruption and truncation refused (`INVENTORY_INTEGRITY`); an undecoded inventory is refused (`INVENTORY_UNVERIFIED`, 0 ms, 0 session writes) | checks `8.corruptedByteRefused`, `8.truncatedRefused`, `8.undecodedInventoryRefused`; `restores[2]` |
| Incomplete inventory | unknown scan start refused (`INVENTORY_INCOMPLETE`, 0 session writes); an incomplete intent stays `reconciling` and still blocks spends | `restores[4]`, `restores[3]` (141 ms, phase `reconciling`); checks `8.scanStartUnknownRefused`, `8.unreconcilableIntentStaysUnresolved(RG-REC-06)`, `8.unresolvedRestoreStillBlocksSpends` |
| Interrupted scan | fault from block 721; synced to 999 at interruption; `SCAN_INTERRUPTED` (813 ms, 4 session writes); resumed from checkpoint 999 with 1 `getLogs` range (429 ms); balances equal pre-wipe | `interruption`, `restores[10..11]`; checks `4.*` |
| Idempotent restore | 41 ms, 0 session writes | `restores[7]` |
| Finality | an included intent is not final at minConf 12; confirmed after restore | checks `6.included.notFinalYet(minConf12)`, `6.confirmedAfterRestore` |
| Backup confirmation | a plain backup object is refused (`BACKUP_UNCONFIRMED`); the restore report carries a branded confirmation | checks `8.gate.plainBackupObjectRefused(BACKUP_UNCONFIRMED, RG-REC-03)`, `8.gate.noBackupConfirmation.BACKUP_UNCONFIRMED`, `6.restoreReportCarriesBrandedBackupConfirmation` |
| Spend gate after restore | `UNRECONCILED_INTENTS` while the journal is open; passes after restore and reconcile | checks `8.gate.restoredButJournalOpen.UNRECONCILED_INTENTS`, `8.gate.afterRestoreAndReconcile.passes` |
| Egress | 0 POI requests | check `egress.noPoiRequests` |

### 7.2 W1c defects D2 and D3: fixed in R1

| Defect | Pre-R1 (3 runs, 08:11 to 08:12Z) | R1 (3 runs, 11:03 to 11:04Z) | Evidence |
|---|---|---|---|
| D2: a creation block between first and last activity was not detected | reproduced (`7b.creationBlockBetweenFirstAndLastActivityUndetected`) | flagged `creation-block-after-activity`; all notes recovered | `runs[0..2].defectsReproduced`; check `7b.creationBetweenFirstAndLastActivity.flaggedAndAllNotesRecovered(W1c-D2)`; `restores[20]` (235 ms); unit `rec/remediation-r1.test.ts:275`, `:317` |
| D3: restore confirmed a deposit from an unrelated (approve) receipt | reproduced (`5b.restoreConfirmsDepositFromUnrelatedReceipt`) | approve receipt not bound; deposit not confirmed from it; an abandon naming it is refused (`RECONCILIATION_REQUIRED`); an abandoned deposit is restored as watched | checks `5b.adapterReconcileApproveReceiptNotBound(W6-03)`, `5b.restoreDoesNotConfirmDepositFromApproveReceipt(W1c-D3)`, `5b.abandonNamingApproveReceiptRefused(RECONCILIATION_REQUIRED)`, `5b.abandonedDepositRestoredAsWatched`; unit `rg/remediation-r1.test.ts:120`, `rec/remediation-r1.test.ts:440`, `:491` |

The pre-R1 runs show "PASS" because those harness checks expected the defect to reproduce. They are not evidence that
the defect was absent (`runs[0..2].defectsReproduced`).

### 7.3 Limits

- **No real browser storage.** The engine DB is memdown only; the port refuses any other store (RG-PRIV-02,
  `port-e2e.json engineDb`). Real IndexedDB loss and an encrypted persistent DB are NOT TESTED (DEVIATIONS P1,
  `DEVIATIONS.md:39`).
- **Test-only journal seal.** It is a tagged reversible wrapper, NOT encryption (`port-e2e.json journalSeal`; DEVIATIONS
  P6).
- **Inventory not in the shipped backup.** The recovery inventory is not in GhostPay's shipped backup format (OD-18).
- **Expected engine errors.** `engineErrorLogs` records 20 entries: `loadWalletByID` key-not-found, the expected result
  of the wipe.
- **Offline-capable requirements.** Wallet seed backup, recovery inventory, intent journal, wallet creation blocks and
  the engine DB key are offline-capable. The UTXO merkletree, wallet notes, nullifier status, txid merkletree and POI
  status are not (`rec/requirements.ts:33-51`).

---

## 8. Licences and dependency audit

### 8.1 Harness tree licences

Source: `licences.json`, 859 packages, committed in `533f94a0`; summary in `tools/railgun-qualification/NOTICE.md:20-37`.

- **By licence (`byLicence`).**
  - MIT 709, ISC 48, Apache-2.0 24, **LGPL-3.0 21**, **GPL-3.0 15**
  - BSD-3-Clause 14, BSD-2-Clause 8, MPL-2.0 5, 0BSD 3, BSD 2, Unlicense 2
  - one each of Python-2.0, CC-BY-4.0, WTFPL, BlueOak-1.0.0, (MIT OR Apache-2.0), (AFL-2.1 OR BSD-3-Clause),
    (MIT AND BSD-3-Clause), (MIT OR CC0-1.0)
- **GPL-3.0 (15).** @iden3/bigarray, @iden3/binfileutils, @railgun-community/circomlibjs 0.0.8 (engine dependency),
  @railgun-community/ffjavascript 0.1.0, circomlibjs 0.1.7, fastfile, ffjavascript 0.2.63 / 0.3.0 / 0.3.1 (×3),
  r1csfile, snarkjs 0.7.6, wasmbuilder, wasmcurves (`licences.json flagged`; NOTICE.md:24-29).
- **LGPL-3.0 (21).** web3 1.10.4 and 20 web3-* sub-packages, which come in through the engine's circomlibjs fork
  (`licences.json rows`; the fork's dependency `web3 ^1.6` is at `RESEARCH.md` section 1; the chain
  `@railgun-community/engine -> @railgun-community/circomlibjs -> web3` is at `NOTICE.md:32-33`).
- **Flagged packages.** 142 packages are flagged (`flagged`).
  - 110 of them ship no licence file (`licenceFiles` empty): MIT 100, ISC 2, GPL-3.0 4, Apache-2.0 2, BSD-3-Clause 1,
    (MIT OR Apache-2.0) 1. Every package without a licence file is flagged.
  - The other 32 flagged packages ship a licence file and are copyleft: LGPL-3.0 21 and GPL-3.0 11 (`rows[].flagged`,
    `rows[].licenceFiles`, `rows[].licence`).
  - NOTICE.md:36-37 says "No licence file shipped: 142 packages are flagged … 102 of them declare MIT or ISC … but
    ship no licence text". The 102 equals 100 + 2, but the heading overstates: 110 of the 142, not 142, ship no licence
    file.
- **Upstream contracts.** `SPDX-License-Identifier: UNLICENSED`; no LICENSE file. They are compiled and deployed only on
  local 31337; no source is copied or redistributed (NOTICE.md:41-45).
- **Circuit artifacts.** No licence statement was found [UNVERIFIED]. The files are cached under gitignored `.cache/`.
  zkey and wasm files are never committed (NOTICE.md, "Circuit artifacts"). Correction (W4-GATES-1): the official 01x02
  verification key is committed since `55d083970`, in `packages/settlement-railgun/src/verifier-kat.ts`,
  `src/fixtures/anvil-capture.json` and `src/runtime/protocol.vectors.json`, and a web build with the RAILGUN flag holds
  it. The key equals the public on-chain key. `RESEARCH.md` section 0 cites the circuit repos' `License.md`: "No License is
  provided for any party under any circumstances".
- **Nothing GPL is committed or bundled.** W6S-09 (CONFIRMED, info) found that nothing GPL is committed or bundled into
  GhostPay. A scan of committed evidence and fixture JSON for bytecode and long hex blobs found 0.
  - The repository's only GPL code is the root dev-time `snarkjs` 0.7.6, already present at `d428dffc`, which the
    real-snarkjs test imports at test time (§1.2, §3.1).
- **Licence gate D7.** Any shipped RAILGUN client would distribute GPL-3.0 prover code (snarkjs and the engine's
  circomlibjs fork) and LGPL-3.0 web3 inside UNLICENSED GhostPay, next to UNLICENSED contracts and unlicensed circuits.
  This is an open owner decision; the current default keeps the SDK isolated in the harness (OD-03, W6S-09).

### 8.2 Install scripts and native code

- **Install scripts.** Ten packages declare install scripts (`licences.json installScripts`; NOTICE.md:52-56):
  @railgun-community/wallet 11.3.5 (postinstall patches only React Native projects; reviewed), blake-hash, bufferutil,
  es5-ext, keccak, secp256k1, utf-8-validate, web3, web3-bzz, web3-shh.
- **Install command.** `npm ci --ignore-scripts` (`.npmrc`, `tools/railgun-qualification/README.md:43`).
- **Native code still loads.** Prebuilt native `.node` binaries for blake-hash and bufferutil are loaded at runtime
  (`/proc/self/maps`), so native code runs despite `--ignore-scripts`. NOTICE now records this (W6S-04, CONFIRMED,
  info; RPT r1b-d; NOTICE.md:52-68).

### 8.3 npm audit

- **Harness.** `evidence/npm-audit.json`, from `npm audit --json --workspaces=false` (tools/railgun-qualification,
  2026-12-16), committed in `533f94a0`.
  - Counts: **95** vulnerable packages; 21 low, 29 moderate, **42 high**, **3 critical** (`metadata.vulnerabilities`;
    the file has 95 `packages` entries). These are package counts, not advisory counts: the file lists 85 advisory
    entries in total under `packages[*].advisories`. `NOTICE.md:72` calls the 95 "advisories".
  - Critical: form-data, request, tar (`packages[*].severity`).
  - axios 1.7.2 (the wallet's exact pin and its artifact downloader) is high, with 34 advisories in the file (14 high,
    19 moderate, 1 low; `packages.axios.advisories`). The first three listed are GHSA-8hc4-vh64-cxmj,
    GHSA-jr5f-v2jv-69x6 and GHSA-4hjh-wcwx-xvwj.
  - Fixes: 33 of the 95 entries suggest the semver-major move to `@railgun-community/wallet` 10.0.5, 5 suggest engine
    5.1.6, 1 suggests shared-models 5.2.2, and 56 say `true` (`packages[*].fixAvailable`).
  - Artifact integrity is unaffected because SHA-256 is checked after download; the exposure is availability and
    proxy-credential handling (W6S-08, CONFIRMED, info).
- **Root workspace.** CI runs `npm audit --omit=dev --audit-level=high` for the root only
  (`.github/workflows/ci.yml:114`).
  - The step is in the `ts-check` job (`ci.yml:89`). `ts-check` succeeded on the three pre-R1 PR heads and on
    `6867d3e1` (§3.6). On `6867d3e1` the step "Run npm audit --omit=dev --audit-level=high" succeeded and printed
    "found 0 vulnerabilities" (job 153374370548, 11:23:46Z, `tscheck.log`). The PR does not change `.github/`
    (`git diff --stat d428dffc 6867d3e1 -- .github/` is empty).
  - It does not cover the harness lockfile.
- **Policy.** Harness audit and Dependabot policy is OD-22. Supply-chain decisions are OD-19.

---

## 9. Where the dated sections are out of date

The results in sections 1 to 8 are those of 2026-12-16. This table lists the statements that no longer describe
`c86102383`.

| Section | Statement of 2026-12-16 | State at `c86102383` |
|---|---|---|
| Baseline | Draft PR #1013 is open | closed on 2026-12-24 without a merge. The commits are in this branch through `ae86c69c0`; the current pull request is draft #1294 (read with `gh api repos/{owner}/{repo}/pulls/<n>` on 2026-12-31) |
| 1.1 | The SDK exists only in `tools/railgun-qualification` | a second private project has it too: `tools/railgun-runtime`, with the same exact versions and its own lockfile (section 10.5) |
| 1.2 | `THIRD_PARTY.md` does not name settlement-railgun | it does (`THIRD_PARTY.md:147`, `:252`); `node docs/tools/third-party-table.mjs --check` passes. The exception from ADR-0004 is still open (OD-09) |
| 1.3 | No public source commit was matched to the pinned SDK versions | public source tags exist on GitLab for all three (`RESEARCH.md` section 0). On 2026-12-31 the `.js` and `.json` files of the npm packages were found identical to a build of these tags (OD-19) |
| 3.7, 5.5 | The lean build does not list `settlement-*`; the UI folder is `features/future/railgun-settlement` | the lean build refuses the packages, the folder and the runtime (OD-21). The UI folder is `apps/web/src/features/railgun/ui/`; `boundary.test.ts` replaced `dormant.test.ts` |
| 3.1 | The M1 logs are the source of the local runs | the logs are gone. The CI jobs 153374370952 and 153374370915 on `6867d3e1` print the same test counts and the same coverage percentages for both settlement packages (read again with `gh api` on 2026-12-30). The web count of 121 tests is also in `sources/reports/r1b-f.md:31`. The durations and the covered and total numbers behind the percentages rest on this file alone |
| 5.3, 6.1 | The harness page in Chromium 158 is the only browser run | the runtime and the app view with the runtime also ran in Chrome for Testing 159 and 156, and a part of the runtime tests ran in the Firefox and WebKit builds of Playwright (sections 10.2 and 10.7). Safari, Tor Browser and physical phones: still **NOT TESTED** |
| 6.2 | GhostPay's page policy does not allow the SDK | still true for the app page. The runtime has its own page with its own policy (`tools/railgun-runtime/src/csp.mjs:3`), tested in Chrome for Testing 159 (RT-W01, RT-W02) |
| 7.3 | No real browser storage was tested | the runtime keeps the engine store encrypted in IndexedDB (RT-W05), and the app keeps its records in an encrypted vault (RT-S01 to RT-S14). The recovery drills RT-R02 to RT-R05 delete or replace these databases in a real browser profile (section 10.7). The harness itself still uses memory only |
| 8.1 | Nothing GPL is committed or bundled | nothing GPL is committed. A build of the runtime does hold GPL-3.0 and LGPL-3.0 code, and it must not be published (`tools/railgun-runtime/LICENSE-NOTICE.md`, OD-03). It is built on a developer machine or inside a job of the RAILGUN workflow. No job keeps the build or passes it on (section 10.5) |
| 8.3 | Only the harness has an unaudited npm tree | the runtime tree has findings as well (section 10.5, OD-22) |
| 8.3 | `NOTICE.md` of the harness calls the 95 vulnerable packages "advisories" | corrected: it says 95 vulnerable packages and 85 advisory entries |

Up to `0d8d5d3ba` the harness directory had not changed: `git diff --stat 6867d3e1 0d8d5d3ba --
tools/railgun-qualification` is empty. After it the harness was brought in line with the merged adapter, and
`local-e2e.json`, `port-e2e.json` and `recovery-e2e.json` were made again on `0497a5010`, and for the last time on
`ba52f807b` (section 10.4). Each file names its commit,
changed source files (none) and a digest of the built adapter in `base`. `local-e2e-run1-clean-cache.json`,
`local-e2e-run2-warm-cache.json`, `provenance-sepolia.json` and `sepolia-verification.json` are still the files of
2026-12-16.

---

## 10. State at `c86102383` (2026-12-31)

### 10.1 Local package runs

Run by the author of this file on 2026-12-31 in a checkout of `62c0025e1` with only document changes on top, Node
v22.24.0, 4 vCPU. The built files of the packages were compared first with a fresh build of the same commit: the
JavaScript is equal. Coverage is statements / branches / functions / lines. The thresholds are those of the packages and
were not changed.

| Workspace | Command | Result | Coverage |
|---|---|---|---|
| `@ghostpay/settlement-provider` | `npx vitest run --coverage --maxWorkers=2` | 17 files, 178 tests passed, 0 skipped | 99.19 / 98.46 / 98.51 / 99.88 |
| `@ghostpay/settlement-railgun` | `npx vitest run --coverage --maxWorkers=2` | 35 files, 1287 tests passed, 0 skipped | 98.97 / 97.08 / 99.88 / 99.93 |
| `@ghostpay/external-pools` | `npx vitest run --coverage --maxWorkers=2` | 16 files, 248 tests passed, 0 skipped | 97.37 / 96.41 / 100 / 99.64 |
| `@ghostpay/external-pools-railgun` | `npx vitest run --coverage --maxWorkers=2` with `REQUIRE_ANVIL=1` and a built contract folder in `RG_CONTRACTS_OUT` | 9 files, 86 tests passed, 0 skipped | 97.99 / 97.04 / 100 / 98.57 |
| `@ghostpay/web`, RAILGUN part | `npx vitest run src/features/railgun src/scanBundle.test.ts src/lib/walletDisclosure.callsites.test.ts --coverage=false --maxWorkers=2` | 33 files, 936 tests passed, 0 skipped | not measured |
| `tools/railgun-runtime`, unit tests | `npm test` | 133 passed, 0 failed, 0 skipped | not recorded |
| Gates | `node --test` on `lean-core-reachability`, `third-party-register`, `release-paused-exclusions`, `railgun-qualification-workflow` and `network-egress-inventory` in `scripts/tests/`, and on `apps/web/scripts/localBuildProfile.test.mjs` | 101 passed, 0 failed, 0 skipped | no coverage |

A skipped test is not a pass. The author of this file did not run the unit tests of the whole web app, the harness, the
browser tests of the runtime and the browser specs of the app. The last three ran on GitHub on this commit (section
10.2).

Run again by the author of this file on `c86102383` with only document changes on top, on the same machine and with the
same commands, but without coverage:

| Workspace | Result |
|---|---|
| `@ghostpay/settlement-railgun` | 36 files, 1296 tests passed, 0 skipped |
| `@ghostpay/web`, RAILGUN part | 33 files, 949 tests passed, 0 skipped |
| Gates | 102 passed, 0 failed, 0 skipped |

### 10.2 Other runs

**Runs of `RAILGUN qualification` on GitHub, for draft #1294.** The author of this file read the logs of these runs, and
for the first and the last run also the evidence files. GitHub deletes these files after 14 days. They are not
committed.

| Run | Commit | Result |
|---|---|---|
| 52880874421 | `62c0025e1` | **failed**: the Firefox job and the app job failed, four jobs passed |
| 52886304697 | `dcc58121f` | **failed**: the Firefox job and the job "Runtime in Node and Chromium" failed, four jobs passed |
| 52891428684 | `be2e9a639` | passed, all six jobs |
| 52909496745 | `c86102383` | passed, all six jobs. Finished on 2026-12-31 at 05:58 UTC |

| Job | `62c0025e1` | `dcc58121f` | `be2e9a639` | `c86102383` |
|---|---|---|---|---|
| Build | passed | passed | passed | passed |
| Runtime in Node and Chromium (Playwright build 156.0.8078.4) | passed: 133 Node tests, 27 browser tests and 5 E2E tests, 0 failed, 0 skipped | **failed**: 133 Node tests passed, 25 of 27 browser tests passed. RT-W08 and RT-W07/RT-W08 failed | passed: 133, 27 and 5 tests, 0 failed, 0 skipped | passed: 133, 27 and 6 tests, 0 failed, 0 skipped |
| SDK harness with real proofs | passed: local 55 of 55, port 80 of 80 with the one recorded residual `R1-W1c-D1.engineAssertedPoi` (OD-07, not decided), recovery 60 of 60. Adapter digest `88fa0683…`. In the offline part 37 of 40 tests passed; the other three are the E2E parts that run in steps of their own | passed | passed: local 55 of 55, port 81 tests passed and the same residual as one todo, recovery 61 tests passed (both counts include one surrounding test), offline 37 of 40 as before | passed: local 55 of 55 checks, port 80 of 80 with the same residual, recovery 60 of 60. Adapter digest `af167b17…`. Offline 38 of 41, the other three as before |
| Runtime in WebKit 27.2 (Playwright build, not Safari) | passed: the runtime starts in both header modes, 8 of 8 tests | passed: 8 of 8 | passed: 11 of 11 | passed: 11 of 11 |
| Runtime in Firefox 157.0 (Playwright build) | **failed**: the runtime starts in both header modes, 6 of 8 tests passed. Both forms of "RT-W01: inside the runtime worker every way out is gone" failed | **failed**: 6 of 8, the same two tests with the same message | passed: 11 of 11 | passed: 11 of 11 |
| RAILGUN view in the built app (Playwright build 156.0.8078.4) | **failed**: 33 of 38 passed. RT-E09 failed in all five device settings at the state "empty wallet": axe reports `color-contrast` (serious) for three submit buttons. The states after it were not reached | passed: 38 of 38, with RT-E09 5 of 5 | passed: 38 of 38 | passed: 42 of 42, no known defect |

Each run built the runtime twice with an equal result. In the first three runs the manifest SHA-256 was
`d559332b2c60ce09ea6793c80ccd126d0f9c489ec18498ecc820a9512700cac4`. That value belongs to builds before `b902e741c`. On
`c86102383` it was `c537987f0910529e5395c8c764d008d636ccb972d0b00e597073174126d43ad4`, the same as in a local build.

The tests that run in Firefox and WebKit were RT-W01 (4), RT-W02 (2) and RT-W08 (2) in the first two runs. Since
`0b58ab817` they are RT-W01 (4), RT-W02 (2), RT-W08 (2), RT-W09 (1) and W4-RUNTIME-01 (2), 11 in all.

Of the ten workflows that ran on `be2e9a639`, nine passed. "CLI operator qualification" (run 52891428727) counts as
failed: its macOS job got no machine from GitHub and was cancelled after 25 minutes. Its Ubuntu and Windows jobs passed.
That is not a test result, and this workflow does not test RAILGUN. On `c86102383` all ten workflows passed, this one
included (read with `gh api` on 2026-12-31).

**RT-E09, the contrast of waiting buttons. Cause known.** A button that stopped waiting changed its text colour at once
and faded its background for 120 ms. So axe could measure two colours that the finished page does not show together. Two
changes met here: `f2922f2e3` (W4-PEOPLE-04) marks the waiting buttons with `aria-disabled` instead of `disabled`, and
the merge of `main` in `712d97643` gave `.btn[aria-disabled='true']` its own background and text colour.
- Test change `5c0945bb9`: the spec waits until the running colour changes have ended. With this change alone RT-E09
  passed on `dcc58121f`.
- Change of `main`, `39b3b76f2` and `3472996b6`, in this branch since `be2e9a639`: the main button does not fade its
  background any more. With only that style file and the old spec, RT-E09 passed 8 of 8 local runs of another agent. The
  logs are not committed.

**RT-W01 in Firefox. Cause not known.** Both failed runs ended with "Execution context was destroyed, most likely
because of a navigation." before the test compared anything. Playwright 1.64.1 gives this text for almost every protocol
error of an evaluate call in Firefox, so the message does not name the cause. The exceptions are a closed or crashed
session and a result that is cyclic or cannot be serialised (`playwright-core` `lib/coreBundle.js`, the part from
`server/firefox/ffExecutionContext.ts`).
- `5c0945bb9` moved one step of the test and gave the end of the worker as the reason. The test failed again with that
  change (`dcc58121f`), so this reason is not proven.
- `0b58ab817` asks the worker in another way: test code in front of the built worker makes the tries and sends the
  answers over a BroadcastChannel. `worker.evaluate` is no longer used. With this change the test passed in Firefox and
  WebKit on `be2e9a639`. The runtime itself was not changed. The author of that commit broke five guards one at a time,
  and each time a test failed. This is not committed.

**RT-W08 and RT-W07/RT-W08 in Chromium. Cause known.** Both tests stopped a proof after a fixed 1500 ms. On the machine
of `dcc58121f` the proof was already done by then. Since `0b58ab817` the tests measure one whole proof and stop the next
one at half of that time.

**Runs by other agents of this project.**

Other agents of the same project made these runs. They are not independent. The three harness files name the same Node
version, number of processors and memory size as the machine of section 10.1. The logs are not committed. Where the
evidence of a run is committed, the table names the file. Every run names the commit it was made on. No run in this
section is the final run. The final run renewed the four evidence files, so the results of this table are in the older
version of each file (`git show 71c8957f1:<path>`).

| What | Commit | Result |
|---|---|---|
| Harness local E2E, `tools/railgun-qualification/evidence/local-e2e.json` | `0497a5010` | 55 of 55 checks |
| Harness port E2E, `evidence/port-e2e.json` | `0497a5010` | 80 of 80 checks, no reproduced defect, one recorded residual `R1-W1c-D1.engineAssertedPoi` (OD-07) |
| Harness recovery E2E, `evidence/recovery-e2e.json` | `0497a5010` | 60 of 60 checks |
| Runtime unit tests (`npm test` in `tools/railgun-runtime`) | `16b151ee3` | 133 passed, 0 failed, 0 skipped; line coverage 99.63 % |
| Runtime browser tests (`npm run test:browser`), Chrome for Testing 159.0.8154.112 | `16b151ee3` | 27 passed |
| Runtime E2E (`npm run test:e2e`), same browser, local anvil | `16b151ee3` | 5 passed. Manifest SHA-256 of the build: `d559332b2c60ce09ea6793c80ccd126d0f9c489ec18498ecc820a9512700cac4` |
| Runtime at the W5-LEADS-1 repair: Node tests, browser tests, E2E, Chrome for Testing 159.0.8154.112 | `b902e741c` | 133, 27 and 6 passed, 0 skipped; line coverage 99.63 %. Two builds are equal, manifest SHA-256 `c537987f0910529e5395c8c764d008d636ccb972d0b00e597073174126d43ad4`. The value `d559332b…` belongs to builds before this commit |
| Harness offline tests, port E2E and recovery E2E | `b902e741c` to `9ea80e38e` (same harness code) | 38 passed and 3 skipped by design; 81 passed with the one recorded residual; 61 passed. The evidence files were not renewed |
| Browser specs of the app, `apps/web/e2e/railgun/evidence/railgun-browser.json` | `89a8cdc4b` | 38 results: 37 passed, 1 known defect (section 10.7) |
| Browser specs of the app, same browser | `37a78097d` | 41 of 41 passed in 11.6 minutes. `railgun-browser.json` was not renewed |
| Browser spec W6-APPROVAL-1, Chromium, real SDK and contracts | `c86102383` | passed. The full run with it (42 results) passed on GitHub |
| `@ghostpay/settlement-railgun`, all tests | `37a78097d` | 1296 passed; coverage 98.97 / 97.10 / 99.88 / 99.93 % (statements, branches, functions, lines) |
| `@ghostpay/web`, all unit tests (`npm test -w @ghostpay/web`) | `34dbcb685` | pass 1: 584 files passed, 2 skipped; 8814 tests passed, 72 skipped; coverage 93.78 / 90.94 / 95.66 / 97.31. Pass 2: 41 files, 611 tests passed |
| `@ghostpay/web`, `src/features/railgun` only | `ce80f6df3` | 819 passed |
| `scripts/tests` | `304952e11` | 605 tests, 593 passed, 0 failed, 12 skipped |

What changed between these commits and `c86102383`:
- **Harness.** The adapter changed after `0497a5010` (`9e5f0ccad` and `35cd035b3` in comments only, `22fa69e67`,
  `687e8d9e9`, `47ae541ee`, `8dc135ad3`, `909776dda`), and the harness after it in `304c772be` and `b902e741c`. The
  harness results of `0497a5010` do not cover these changes. The run on `c86102383` on GitHub and the final run cover
  them.
- **Runtime.** After `16b151ee3` one source file changed, `src/engine-port.mjs` in `b902e741c` (W5-LEADS-1). The other
  changes are tests, the README and `DEVIATIONS.md` (`git diff --stat 16b151ee3 c86102383 -- tools/railgun-runtime`).
  The digest `8ccd88e3…` in the browser evidence of `89a8cdc4b` belongs to the build before `16b151ee3`.
- **App view.** `89a8cdc4b` does not have the repairs of passes 5 and 6 of the view, the adapter and the runtime. The
  run on `c86102383` on GitHub has them (`AUDIT.md` sections 9 and 10).

Earlier runs, kept for the record:

| What | Commit | Result |
|---|---|---|
| Settlement-provider, settlement-railgun, external-pools, external-pools-railgun | `0d8d5d3ba` | 178, 1268, 248 and 86 tests passed, 0 skipped |
| Harness port E2E | `0f0bdcff3`, R1 code before the fixes of pass 2 | 75 tests, 74 passed, 1 todo |
| Harness port E2E | `25b336b9` | 72 of 73 checks. `b.reconcileNoHash.needsScan` failed |
| `@ghostpay/web`, all unit tests | `095e93980` with uncommitted work | **3 failed**, 8294 passed, 63 skipped of 8360. All three were in `dormant.test.ts`, the old gate that forbade the settlement packages in the app. `0d8d5d3ba` replaced that gate on purpose (OD-21) |

At `0d8d5d3ba` the harness check `b.reconcileNoHash.needsScan` still expected the behaviour from before pass 2. It is
replaced by two checks: without logs from the node the state stays `needs-scan`, and a full log search gives
`confirmed`. The run on `0497a5010` passes 80 of 80 (REG-INFO-1, W6S-06).

### 10.3 Sepolia, read again

Read-only calls on 2026-12-30 through one public RPC (`ethereum-sepolia-rpc.publicnode.com`), at block 12441075. No
transaction was sent. Another agent of the same project made them; the result of this read is not committed as a JSON
file. `node sepolia/verify.mjs` in the harness repeats the read.

| Item | Pin or earlier evidence | Read on 2026-12-30 |
|---|---|---|
| Proxy and its code hash | `0xeCFCf3b4eC647c4Ca6D49108b311b7a7C9543fea`, `0xe9bcdc3b…` | same |
| Implementation and its code hash | `0x16dc2574cc30e4deecfb9ba22d95e5126a2fc0b3`, `0xd9ed4f83…` | same, not upgraded |
| Shield and unshield fee | at most 25 and 25 bps (`packages/settlement-railgun/src/deployment.ts`) | 25 and 25: no room below the limit |
| Paused | false | false |
| Relay adapt contract code hash | `0x49ad543a…` (harness evidence) | same |
| Finalized block | not recorded before | 12441013, 62 blocks behind the head. The adapter waits for 12 confirmations off 31337, which is less than finality (OD-18) |

The harness repeated the read on 2026-12-30 and its output is committed:
`tools/railgun-qualification/evidence/provenance-sepolia-2026-12-30.json` (block 12443161) and
`tools/railgun-qualification/sepolia/evidence/sepolia-verification-2026-12-30.json` (block 12443162,
2026-12-30T13:29:36Z). Same implementation address and code hashes, fees 25 and 25 bps, not paused, 54 of 54
verification keys equal, 6 of 6 sampled circuit files equal, MATCH MODULO LINKS+METADATA with `4beb117` and `665a08e`.
No transaction, no key.

### 10.4 Final qualification at `ba52f807b`

`ba52f807b7a3214f0cebc1ee4ed2b6458b3d56ad` is the last own commit that changes product code or tools. It has the repairs of the last review
round (`AUDIT.md` section 10) and `main` up to `bad4b682d`. The commits after it, up to
`fe255e8f9`, change documents, the four evidence files and three test files only: `git diff --stat ba52f807b fe255e8f9 -- . ':!docs' ':!tools/railgun-qualification/evidence'
':!apps/web/e2e/railgun/evidence'` lists `apps/web/DEVIATIONS.md`, the README of the harness, and the README and
`DEVIATIONS.md` of the runtime, and the three test files of `53fce4b67`, and nothing else.

The local runs were made on 2026-12-31 in a checkout without changed files, on the machine of section 10.1, by the agent
that coordinates this lane. The test steps are those of `.github/workflows/railgun-qualification.yml`, without
`scripts/railgun/prepare.sh` (the pinned files and the built contracts were already there) and without the Firefox and
WebKit job. Everything ran on the local chain 31337 with test tokens.

| What | Local result | Committed evidence |
|---|---|---|
| RAILGUN view in the built app (`npm run test:e2e:railgun -w @ghostpay/web`) | 43 of 43 passed in 731 seconds, no known defect | `apps/web/e2e/railgun/evidence/railgun-browser.json` |
| Settlement with the real SDK (`npm run e2e`) | 55 of 55 checks | `tools/railgun-qualification/evidence/local-e2e.json` |
| Adapter through the real SDK (`test/port.e2e.test.mjs`) | 80 of 80 checks and the one recorded residual `R1-W1c-D1.engineAssertedPoi` (OD-07, not decided) | `tools/railgun-qualification/evidence/port-e2e.json` |
| Recovery after lost storage (`test/recovery.e2e.test.mjs`) | 60 of 60 checks | `tools/railgun-qualification/evidence/recovery-e2e.json` |
| Harness, offline tests | 38 passed, 0 failed. 3 skipped by design, they are the three runs above | none |
| Runtime, Node tests (`npm test`) | 134 passed, 0 failed, 0 skipped | none |
| Runtime, browser tests (`npm run test:browser`) | 27 passed, 0 failed, 0 skipped | none |
| Runtime, deposit, transfer and withdrawal with real proofs (`npm run test:e2e`) | 6 passed, 0 failed, 0 skipped | none |
| Runtime, two builds | equal. SHA-256 of `manifest.json`: `62eec9d9ac665f41135d0f87cb8a1e4c0af8329347b223901c77328776c39999` | in `railgun-browser.json` |
| `npm run typecheck` and `npm run lint`, all workspaces | no error, on `ba52f807b` | none |
| Package suites with coverage, on `ba52f807b` | `settlement-provider` 178 passed, `settlement-railgun` 1303 passed (coverage 99 / 97.15 / 99.88 / 99.93), `external-pools` 248 passed, `external-pools-railgun` 86 passed (on `ccff4b350`, with `REQUIRE_ANVIL=1` and the built contracts in `RG_CONTRACTS_OUT`; without them 85 passed and 1 skipped) | none |
| Script tests of the repository, on `ccff4b350` | 868 passed, 0 failed, 11 skipped (they need `ssh-keygen`, which this machine does not have; the machines of GitHub do) | none |
| Whole web suite with coverage, on `ccff4b350` | 9149 passed, 0 failed, 64 skipped, and 612 of 612 in the second run without coverage. No test of `features/railgun` is among the skipped ones (840 of 840 passed) | none |

On GitHub all ten workflows passed on `ccff4b350`, which has the code of `ba52f807b`, the three repaired test files and the
new evidence: 53 jobs succeeded, none failed, and 3 were skipped (release gates, the deploy to Pages and its
smoke test, which run on `main` only). `RAILGUN qualification` is run 52943716347, with all six jobs. `CI` is run 52943716369. The runs on `ba52f807b` itself (52937054133 and 52937054110) were cancelled by that push. In the
first one five of the six jobs had passed, and the Firefox job had not started its tests.

**What failed before it.** The same qualification had passed on `71c8957f1`, locally and in the RAILGUN workflow (run
52914162371). In `CI` on that commit (run 52914162446) two tests failed, and the run was
then cancelled: WP6-V1 of `scripts/tests/release-paused-exclusions.test.mjs` and one test of
`apps/web/src/scanBundle.test.ts`. Both expected the
web build of `main` without its new second step, `apply-csp.mjs`, which came in with the merge `043a00f38`. `c994dd65a`
repairs the two tests and changes no product code. The runs of `CI` and `RAILGUN qualification` on it were cancelled by a
newer push before they ended (52919917063 and 52919916901). After it only two actions of the RAILGUN controller got another name
(`39fa1ee35`), and one browser spec was added (`4d1584ff7`).

The run on `4d1584ff7` was stopped. That commit named the new spec RT-S15 in the list of `e2e/railgun/evidence.mjs`, but
not in the second list that a control in `railgun-gates.spec.ts` keeps on purpose, so the control failed (COD-1).
`16bbe07f7` repairs the list. `31864b32e` gives an unfinished check of an invoice a text of its own (MRG-1). Both came from
the last review (`AUDIT.md` section 10).

The local RAILGUN run passed on `31864b32e` too. A check of that commit then found the same kind of mistake in five more places
(FIX-1 to FIX-5), and `69758e3b1` and `255dce73c` repair them. So the qualification was made again, and the RAILGUN
part of it passed on `255dce73c`. A check of these repairs found seven more points: one new mistake and two small side effects
of the repairs, and four older mistakes of the same kind (LAST-REG-1 to LAST-SWP-3). `c9eba4601` and `844f3051f` repair them.
`c9eba4601` changes the runtime, and the RAILGUN part passed on `844f3051f` as well. The check of those repairs found nothing
new that they had broken, but four more old points (LCO-1, LCO-2, LAP-1, LAP-2), one low and three info. `0de45c9e7` repairs
them. The check of that commit found two small mistakes that it had made itself (END-1, END-2), and `ecf2e5307` repairs those.
Then `main` had moved, and the branch took it over (`9097287bf`). `ba52f807b` brings its new start check into the RAILGUN tools,
and everything was run once more. Every RAILGUN step passed. In the suites of the whole repository
nine RAILGUN tests in two files failed (eight in `scanBundle.test.ts`, one in `release-paused-exclusions.test.mjs`): they run a
copy of `scan-bundle.mjs`, and since the merge that script needs a second file that they did not copy. A tenth test, in a third
file, failed only because the run before it had just written new evidence. `53fce4b67` repairs the three test files and changes no product
code, and both suites passed after it. The files of the runs on `31864b32e`, `255dce73c` and `844f3051f` are not kept.

| Browser | Version | Runtime | Result |
|---|---|---|---|
| Chromium, desktop | 159.0.8154.112 locally, 156.0.8078.4 on GitHub | starts | tested: the view and the runtime pass |
| Same browser with the device settings Pixel 7, iPhone SE, iPad Mini, and Pixel 7 in Arabic | same | starts | emulated: the layout and accessibility spec RT-E09 passes |
| Firefox of Playwright 1.64.1 | 157.0, on GitHub only | starts | runtime only: 11 of 11 tests passed. The view was **NOT TESTED** |
| WebKit of Playwright 1.64.1 | 27.2, on GitHub only | starts | runtime only: 11 of 11 tests passed. The view was **NOT TESTED** |
| Tor Browser, Safari, physical phones | none | not known | **NOT TESTED** |

This file cannot hold the CI result of the commit that adds it. That result is on pull request #1294.

**After it: `main` up to `1ed6a24a0`.** The merge `8e2bf6533` takes over consolidation batch 11 of `main`. There was no
conflict, and it changes no file in `packages/settlement-*`, `packages/external-pools*`, `tools/railgun-*`,
`apps/web/src/features/railgun`, `apps/web/e2e/railgun` or `scripts/railgun`. One changed function is used by the view:
`extractFragment` now lets a link of a newer invoice version through, and `openFragment` then refuses it. The view shows the
same answer as before, "invalid". On this merge, locally on 2026-12-31: typecheck, lint and build without an error, script
tests 868 passed, 0 failed, 11 skipped, whole web suite 9165 passed, 0 failed, 64 skipped, `settlement-provider` 178,
`settlement-railgun` 1303, `external-pools` 248 and `external-pools-railgun` 86 passed. The runs with real proofs and the
browser run of the table above were not repeated locally on it. GitHub runs them again on the pull request.

### 10.5 Isolated runtime: dependencies and build

- **Lockfile.** `tools/railgun-runtime/package-lock.json` has sha256
  `8236342ac7c084d5df2b2a0f805bb06600c26f3f14ee87646e32a037138ea523` and 870 package entries. All of them resolve
  from `registry.npmjs.org` and have an integrity value (counted with `node -e` over `packages`).
- **npm audit.** `npm audit --package-lock-only --json` in that directory on 2026-12-30: 89 vulnerable packages, 3
  critical, 42 high, 28 moderate, 16 low. These are package counts, not advisories. The file is not committed. OD-22
  has a table of the four packages with an advisory of their own and whether the runtime calls them, made by reading and
  by an import trace.
- **Licences.** `tools/railgun-runtime/NOTICE.md` lists the parts with another licence than MIT, ISC, BSD or Apache-2.0,
  among them snarkjs (GPL-3.0) and web3-utils (LGPL-3.0). The exact list of a build is `LICENSES.txt` next to it.
- **Same build twice.** A test builds the runtime two times and compares the output
  (`tools/railgun-runtime/test/build.test.mjs`, RT-B04).
- **CI.** `.github/workflows/railgun-qualification.yml` runs on pull requests that touch the RAILGUN paths. Once the
  file is on `main`, it also runs every night and can be started by hand. Until then neither happens, because GitHub
  starts such runs only for a workflow file on the default branch. On 2026-12-31 the file was not on `main`, and the
  four runs in section 10.2 were all started by the pull request (read with `gh api`). The workflow builds the
  packages, the runtime and the contract fixtures, then runs the runtime tests, the harness, the browser run of the
  app, and RT-W01, RT-W02, RT-W08, RT-W09 and W4-RUNTIME-01 in Firefox and WebKit.
  - A skipped test, a failing test marked todo, a reproduced defect in the harness evidence, a failed download, evidence
    of another commit and an engine result other than the expected one fail the job. The one allowed todo is the
    recorded residual R1-W1c-D1 (OD-07, not decided). The promises of the file have a test:
    `scripts/tests/railgun-qualification-workflow.test.mjs`.
  - It has no secrets and only read access to the repository. No artifact, cache or job output holds a runtime build or
    a circuit file. The artifacts are evidence JSON and are kept for 14 days.
  - The run steps passed locally in fresh clones of `72060be13` and `304952e11`, except the Firefox and WebKit runs and
    the Playwright downloads. These commits do not have the repairs of passes 5 and 6 of the view, the
    adapter and the runtime.
  - The runs on GitHub are in sections 10.2 and 10.4. The first two failed. The runs on `be2e9a639`, `c86102383`,
    `71c8957f1` and `ccff4b350` passed. The run on `ba52f807b` was cancelled by a newer push.
    `EXPECTED` in `scripts/railgun/engines.mjs` says `supported` for Firefox and WebKit. The runtime does start in both.
  - It tests the head of a pull request and not the merge with `main`. Since W6-SHARED-2 (`6bb989f68`) a change of the page
    policy, the build files, the bundle scan or `App.tsx` starts it too. A pull request that changes only files outside of
    its path filter, for example in `packages/secret-box`, `scripts/build-workspaces.mjs` or `apps/web/src/lib`, does not
    start it. Such a change is left to the nightly run, which starts once the workflow is on `main`. Until then this
    workflow does not test it.

### 10.6 Test types of the mission: what changed since section 3.7

| Test type | State at `c86102383` |
|---|---|
| Property-based and fuzz | plus a model fuzz over pay, land, lose and restore: 18 known and 600 random histories (`packages/settlement-railgun/src/model.fuzz.test.ts:13`, `:30`), a fuzz of equal notes (`packages/external-pools/src/equal-notes.fuzz.test.ts`) and one of the payment request (RT-Q07) |
| Browser | runtime tests and browser specs of the app view in Chrome for Testing 159.0.8154.112 and 156.0.8078.4. Eleven runtime tests in WebKit 27.2 and Firefox 157.0, without the app view. All passed on `be2e9a639`, `c86102383`, `71c8957f1` and `ccff4b350` (sections 10.2 and 10.4). Safari, Tor Browser and physical phones: **NOT TESTED** |
| Accessibility and layout | RT-E09: axe, sideways scroll and 44 px targets on the desktop and with four device settings. It failed on `62c0025e1` (colour contrast) and passed on `dcc58121f`, `be2e9a639`, `c86102383` and `ba52f807b`. These are emulation on the Chromium engine. No run with a screen reader is recorded |
| Recovery | plus the drills RT-R02 to RT-R05 with deleted and old databases in a real browser profile, and restores that a lock, a reload or a killed page stops (V3-ASM-F2, E2E-RG-01). A page that is killed at a write of a payment or of an import opens again (RT-S13, RT-S14, Chromium only). A payment record that cannot be read is repaired or cancelled (RT-S15, Chromium only). A stop of the whole browser was tried once in a review and is not part of the specs. A loss on a real device was **NOT TESTED** |
| Two tabs, aborted write, full storage | RT-S07, RT-S08 and RT-S09 in the built app |
| Production build | the default and the lean build have no RAILGUN file and make no RAILGUN request (RT-E01), and they refuse runtime files (RT-G01). Builds with the flag start nothing without a pin or with a wrong pin (RT-E02, RT-E03) |
| Stress | unchanged: no load test against a chain |

### 10.7 The app view and its browser specs

The view is in `apps/web/src/features/railgun/` (`RailgunView.tsx`, `flow/`, `panels/`, `ui/`, `storage/`, `runtime/`,
`config/`). A build has it only with `VITE_GHOSTPAY_EXPERIMENTAL_RAILGUN=1`. It starts the runtime only when the SHA-256
of the runtime manifest equals the pin of the build (`VITE_GHOSTPAY_RAILGUN_RUNTIME_SHA256`) and a local config and
approval file are there. Operations work on the local chain 31337 only. Sepolia is a read-only check of the pins
(`apps/web/DEVIATIONS.md`, "RAILGUN view").

The specs run the built app with the real runtime, a local anvil chain and test tokens. The command is `npm run
test:e2e:railgun -w @ghostpay/web`. It builds the packages, the runtime and five app builds from the source of the
commit, allows no second try, and stops when a tool or a file is missing instead of skipping a test. Every spec also
fails when a page asks another origin for something or writes an error to the console.

| File in `apps/web/e2e/` | IDs | What it shows |
|---|---|---|
| `railgun-gates.spec.ts` | RT-E01, RT-E02, RT-E03 | The default and the lean build have no RAILGUN entry, no RAILGUN file and no RAILGUN request. A build without a pin, or with the pin of another runtime, explains it and starts nothing |
| `railgun-payments.spec.ts` | RT-E04, RT-E05, RT-E06 | A wallet is created, 10 tokens are shielded and the balance is exactly 9.975. A signed request is paid inside the pool with exact amounts on both sides, and the same invoice is refused after that. A withdrawal of 2 pays exactly 1.995 |
| `railgun-payments.spec.ts` | RT-E07, RT-E08 | A reload while the wallet asks leads to no second payment, and the late one is found. A lock during the proof ends the runtime, and nothing reaches the wallet |
| `railgun-payments.spec.ts` | ASMV-F1, ASMV-F2, ASMV-F3 | A wallet that names the hash of another transaction, a second refusal in the wallet, and an approval file that is withdrawn while the app asks |
| `railgun-payments.spec.ts` | V5-FIX-1 | The wallet replaces the token approval with one that has the same nonce and pays a higher fee, before a block is made. The hash that it named never gets a receipt. The deposit still goes on, with one approval and one deposit |
| `railgun-payments.spec.ts` | W6-APPROVAL-1 | The user lowers the amount of the token approval in the wallet, and that approval succeeds. The wallet gets no request for the deposit, also not after "Ask the wallet again". The page says why, and no token leaves the account |
| `railgun-recovery.spec.ts` | RT-R02, RT-R03 | App database lost: the words and the backup file bring back the exact balance. New device: the words alone do it. In both cases the wallet can only be viewed (OD-18) |
| `railgun-recovery.spec.ts` | RT-R04, RT-R05 | Engine database lost: the words bring everything back, and payments go on. Old copy of the app database: it is noticed, and payments stay closed |
| `railgun-recovery.spec.ts` | V3-ASM-F2, E2E-RG-01, one spec without an ID | A restore that a lock, a reload or a killed page stops can start again. A deletion leaves nothing of RAILGUN in the browser |
| `railgun-storage.spec.ts` | RT-S07, RT-S08, RT-S09 | Two tabs, a transaction that aborts between two writes, and no space left |
| `railgun-storage.spec.ts` | RT-S13, RT-S14 | A page that is killed at a write of a payment opens with the old or the new state, and nothing is paid twice. A page that is killed while a backup file is imported opens without a payment, and the import can be made again |
| `railgun-storage.spec.ts` | RT-S15 | One stored payment does not open any more. The view closes the three operations. A payment that the wallet had is repaired, and one that never left the device is cancelled. The wallet gets no second request, and both results are still there after a reload |
| `railgun-layout.spec.ts` | RT-E09 | axe, sideways scroll and 44 px targets on the desktop, Pixel 7, iPhone SE, iPad Mini, and Pixel 7 in Arabic. These are device settings of the Chromium engine, not devices |

Eleven more results are controls. They prove that the checks of the specs can fail and that no recovery word is kept in
a page file or in an error text.

RT-S13 and RT-S14 guard behaviour that held before they were written. Both fail with a fault that was put into the
storage code on purpose. A stop of the whole browser is not part of them. V5-FIX-1 fails when the read of the allowance
is taken out. All three ran in Chromium only and are in the list of required specs of `evidence.mjs`. W6-APPROVAL-1 is
in that list too, and also ran in Chromium only. The wallet in these specs is a scripted one.

RT-S15 makes the decryption of one payload fail in the page. The rows on the disk stay as they are, because a changed row
would close the whole vault. It failed with each of three faults that were put into the app on purpose: the operations stay
open, the repair does nothing, and the cancelling does nothing. It is in the list of required specs too.

**Committed evidence.** `apps/web/e2e/railgun/evidence/railgun-browser.json`: commit `ba52f807b`, clean tree, started
2026-12-31T09:09:35Z, 731 seconds, Playwright 1.64.1, Chromium 159.0.8154.112, anvil 31337. 43 of 43 results passed, no
known defect. `evidence.mjs` refuses a report in which a required spec is missing, was skipped, failed or needed a second
try.

**Limits of these specs.**
- One engine, Chromium. The wallet is a scripted one, not a wallet extension.
- RT-R03 covers the closed state after a restore. The path after an accepted loss is covered by unit tests only
  (`packages/settlement-railgun/src/ui-model-r2-recovery.test.ts`,
  `apps/web/src/features/railgun/flow/session.test.ts`), because the app keeps that switch off (OD-18).
- The layout check measures the controls in the main part of the page and in an open dialog, not the frame of the app.
- No targeted change of the app code was tried against RT-E02, RT-E04, RT-E06 and RT-R04. RT-E04 did fail with faults
  that were put into a package, into the runtime and into the word list of the page.
- W6-APPROVAL-1 failed on 2026-12-31 when the line that the repair had removed was put back (the app took a successful
  approval as enough without reading the allowance). The page then never said "Not sent". The change was taken out again
  and is not committed.
- For each ID that the two points above do not name, at least one spec was seen to fail with app code that was changed
  on purpose or not yet repaired. RT-E01 has two specs. The one for the default build failed, and the one for the lean
  build stayed green under the same change. These trial runs are not committed.

---

## Appendix: inconsistencies noticed while compiling sections 1 to 8

1. **W6 severity counts.**
   - `w6-result.json` has 43 findings across 4 lenses (crypto 9, authz 12, recovery-privacy 12, supply-config 10).
   - Finder severities: 10 medium / 21 low / 12 info. Verifier severities: 4 medium / 20 low / 19 info.
   - Verdicts: 36 CONFIRMED / 7 PLAUSIBLE.
   - RPT coordinator-facts says "9 medium (after verification: 4 medium, 20 low, 19 info)". Its post-verification
     counts match the JSON; its finder count of 9 medium does not (the JSON has 10). This file uses the JSON (also
     noted in OWNER_DECISIONS Appendix B).
2. **CI.** "Release gates (typecheck, lint, unit, mocked lean browser suite)" is skipped, not passed, on every head
   with check runs, including `6867d3e1`. The first completed CI run with R1 code is the one on `6867d3e1` (merge ref
   `bc9244a`): 49 check runs, 45 success, 3 skipped, 1 neutral, 0 failure (§3.6). It does not run the harness.
3. **Command not recorded.** m1-web.log does not record its command. The command is attributed by matching counts with
   RPT r1b-f:31 (§3.1).
4. **Head tested only in CI.** `6867d3e1` was not re-tested locally. It changes one `SEPOLIA_CANDIDATE.provenance`
   string and adds another, and `validateDeployment` checks both at module load (§3.1). CI on its merge ref ran both
   settlement packages (164/164, 354/354) and the apps/web unit tests; the harness was not run on it (§3.3, §3.6).
5. **Pre-R1 "PASS" runs.** Pre-R1 `port-e2e.json` and `recovery-e2e.json` runs say "PASS" while they reproduce defects
   (§7.2). Read `defectsReproduced`, not `result`.
