TASK | W1a RAILGUN SDK and crypto compatibility: run the authentic pinned upstream SDK through a full synthetic private settlement, with real Groth16/BN254 proofs verified by unmodified upstream contracts on local anvil 31337.

SCOPE | Only tools/railgun-qualification/** was touched; sepolia/** (other worker) was not. No commit. Branch unchanged (nodata/quirky-franklin-vz6apa-w1-sdk). Root package-lock.json sha256 7bb63054e81d1991447821b1c7f0437b3e750147aa9b186535df487d6625cbe9 is unchanged before and after. `git status` shows only `?? tools/railgun-qualification/` and `git diff --stat` is empty. No public-chain writes; the only Sepolia access was one read-only eth_call getVerificationKey(1,2) plus getBlockNumber.

RESULT | PROVEN on local anvil. Upstream wallet 11.3.5 / engine 9.9.1 / shared-models 8.2.3 with snarkjs 0.7.6 did the whole flow: shield 1,000,000, scan, private balance 997,500 (value minus 25 bps fee), transfer 250,000 with change (01x02 proof), rescan, unshield 100,000 to a fresh EOA submitted by a third EOA (01x02), then a multi-input transfer (02x02).
- Every proof was verified on-chain by unmodified RailgunSmartWallet (Railgun-Privacy/contract @36bcf5ed7cf94bfafb6e1a303e1832c769c16780, clean checkout, solc 0.8.17, 200 runs), behind the upstream proxy at 0x610178dA211FEF7D417bC0e6FeD39F05609AD788. That address is the shared-models Hardhat proxyContract, at upstream deployer nonce 10.
- Poseidon is real circomlibjs 0.1.7 bytecode, not stubs. Known-answer checks: T3(1,2)=0x115cc0f5…189a, T4(1,2,3)=0x0e7732d8…d732.
- All 16 negatives were rejected with state unchanged.

EVIDENCE |
- Run 1, clean cache (artifacts and forge build wiped) plus Sepolia vkey check:
  `NODE_USE_ENV_PROXY=1 node --disable-warning=UNDICI-EHPA src/e2e.mjs --clean-cache --sepolia-vkey-check --label run1-clean-cache --out evidence/local-e2e-run1-clean-cache.json`
  - Exit 0, PASS 56/56 checks, wall 18.2 s, totalMs 17,440, CPU 12,494 ms.
  - Phases: forge build 4,064 ms, deploy 1,057 ms, engine init 97 ms (start 4 + loadProvider ~93).
  - Artifact fetch 01x02 1,534 ms, 02x02 1,283 ms; 10,082,188 B downloaded from ipfs-lb.com.
  - Proofs: transfer 01x02 1,060 ms (CPU 2,994), unshield 01x02 990 ms (CPU 2,808), transfer 02x02 1,107 ms (CPU 3,164).
  - Scans 38–86 ms. Peak RSS 535,232,512 B sampled, maxRSS 522,688 KiB.
  - Sepolia on-chain vkey(1,2) equals the SDK vkey; artifactsIPFSHash QmWFEVTTH3kdFxA8GLUKnCNZe5JwTVy7nJi2HgnzbVBLF4; block 12347851.
- Run 2, warm cache: `NODE_USE_ENV_PROXY=1 node --disable-warning=UNDICI-EHPA src/e2e.mjs --label run2-warm-cache --out evidence/local-e2e-run2-warm-cache.json`
  - Exit 0, PASS 55/55 (no Sepolia check), wall 11.1 s, totalMs 10,353, CPU 11,480 ms, 0 bytes downloaded (cached hashes re-checked).
  - Proofs 1,171 / 888 / 1,178 ms. maxRSS 491,496 KiB.
- Run 3: `npm run e2e` writes evidence/local-e2e.json. Exit 0, PASS 55/55, wall 11.1 s, proofs 1,138 / 891 / 1,143 ms.
- Gas: shield 852,687; transfer 01x02 ~1,079,200; unshield ~1,134,950; 02x02 ~1,111,000. Runtime size 23,981 B, within EIP-170; anvil ran with its default limit.
- Artifacts (sha256 matches the wallet's artifact-v2-hashes.json; vkey.json equals the vkey exported from the zkey):
  - 01x02: zkey 6,121,318 B (8ef8e7ab…557b), wasm 3,007,613 B (6ce87ddb…a1e3), vkey 3,255 B, nPublic 5.
  - 02x02: zkey 8,461,426 B (47c279ec…54e5), wasm 3,936,627 B (85950237…8829), vkey 3,421 B, nPublic 6.
- Negatives: each one fails eth_call, a mined tx with 3M gas has status 0, and the snapshot (root, nextLeafIndex, pool balance, nullifiers, plus nonce for node-level rejects) is unchanged.
  - a1 proof byte flip: "Snark: Invalid negation"
  - a2/a3/a4/a5 (wrong proof, commitment, nullifier, ciphertext tamper): "Invalid Snark Proof"
  - a6 input+p: "Snark: Input > SNARK_SCALAR_FIELD"
  - d1 chainID=1: "ChainID mismatch"
  - d2 other RAILGUN instance: "Invalid Merkle Root"
  - d3 EIP-155 wrong chain: node "invalid chain id for signer"
  - e1 unknown root: "Invalid Merkle Root"
  - b1 raw replay: "nonce too low"
  - b2/b3 same proof in a new tx or from another sender: "RailgunLogic: Note already spent"
  - u1/u3 recipient swap, value inflation: "Invalid Withdraw Note"
  - u2 swap with recomputed commitment: "Invalid Snark Proof"
- snarkjs verify: real proof true, mutated proof false, mutated signal false.
- Conservation: shielded 1,010,000; private 7,450 + 900,025 = pool 907,475; exit 99,750; treasury 2,775.
- POI sentinel requests: 0. Engine error logs: none.
- Tests:
  - `node --test 'test/*.test.mjs'` (npm test): 9 tests, 8 pass, 0 fail, 1 skipped (E2E skipped; NOT a pass), 0.9 s.
  - `REQUIRE_ANVIL=1 node --test 'test/*.test.mjs'`: 9/9 pass, 0 fail, 0 skip, 11.4 s.
- No anvil or harness processes left after the runs (ps). The secret-pattern scan (scripts/scan-secrets.sh patterns) found no matches in owned files.
- Licences: 859 packages. npm audit: 95 advisories (3 critical, 42 high, 29 moderate, 21 low).

FINDINGS |
- HIGH (licence gate D7): the proof path requires a GPL-3.0 stack: snarkjs 0.7.6, ffjavascript, wasmcurves, circomlibjs, @railgun-community/circomlibjs 0.0.8 (no licence file). web3 1.10.4 (LGPL-3.0, 21 packages) comes in via engine → @railgun-community/circomlibjs. Upstream RAILGUN contracts are SPDX UNLICENSED with no LICENSE file. Circuit artifact licence is unknown.
- HIGH (supply chain): npm audit reports 95 advisories. axios 1.7.2 is the wallet's exact pin and is the artifact downloader (GHSA-8hc4-vh64-cxmj, GHSA-jr5f-v2jv-69x6, GHSA-4hjh-wcwx-xvwj). The tree also has request/tar/form-data (critical), @graphql-mesh, react-native 0.85.3 via react-native-fs, and node_modules is 458 MB.
- MED (integrity): the wallet SHA-256-checks zkey and wasm only at download time. It never checks vkey.json, and it never re-checks cached artifacts. The harness re-hashes them and derives the vkey from the zkey on every run.
- LOW (SDK robustness): engine 9.9.1 builds POI.nodeInterface only when poiNodeURLs is passed. Without it, balanceForERC20Token throws a TypeError even on non-POI networks; the harness works around it with a loopback sentinel.
- LOW: shared-models Hardhat config says supportsV3:true, but V3 contracts are not deployed here; overridden in-process.
- LOW: engine promiseTimeout/delay timers (60 s in loadNetwork) are never cleared, so a Node process stays alive about 60 s after stopRailgunEngine. The CLI exits explicitly; recorded in evidence.shutdown.
- INFO (by design, upstream):
  - VERIFICATION_BYPASS: an eth_call from 0x…dEaD with an invalid proof succeeds. Estimate only; no one can sign as that address.
  - Older merkle roots stay valid in rootHistory: an unshield against a stale root was accepted. Nullifiers still block double spends.
  - Proofs are bound to chainID and to tree roots, not to the contract address or the submitter. Another instance is rejected only because its roots differ (d2).
- INFO: the existing repo fixture build (0.8.28 / 10000 runs) is 26,168 B, over EIP-170. The upstream settings give 23,981 B.

UNVERIFIED | browser or worker behaviour of the SDK; a full Sepolia flow; PPOI enforcement on real networks (Hardhat has no POI); trusted-setup provenance of the circuits; whether forge bytecode is byte-identical to upstream's hardhat build; the circuit artifact licence; BN254 ~100-bit security margin (D1 stays open; local proofs do not settle it); broadcaster paths; V3 contracts; shapes other than 01x02 and 02x02.

BLOCKERS | none for the local qualification.

OWNER DECISIONS NEEDED |
- D7: is a GPL-3.0 prover stack acceptable in a shipped static bundle?
- How to treat the UNLICENSED upstream contracts.
- Whether to accept the wallet's dependency tree and audit posture, or pin and vendor around axios 1.7.2.
- Whether to require a vkey check plus cache re-validation as an app-level control if RAILGUN is ever enabled.

FILES CHANGED (all new, untracked, under /home/user/wt/w1-sdk/tools/railgun-qualification/):
- package.json, package-lock.json, .npmrc, .gitignore
- README.md, NOTICE.md, DEVIATIONS.md
- src/anvil.mjs, src/contracts.mjs, src/engine.mjs, src/artifacts.mjs, src/e2e.mjs, src/licence-report.mjs
- test/offline.test.mjs, test/e2e.test.mjs
- evidence/local-e2e-run1-clean-cache.json, evidence/local-e2e-run2-warm-cache.json, evidence/local-e2e.json, evidence/licences.json, evidence/npm-audit.json
- Gitignored: node_modules/, .cache/ (rg-build, artifacts 21 MB, scratch), evidence/test-run.tmp.json.
- Side effect outside the repo: forge's svm installed solc 0.8.17 at /root/.local/share/svm/0.8.17/solc-0.8.17 (sha256 99f2070b776e9714f1f76c43c229cf99b8978a92938ee8d2364c6de11c1a03d4).