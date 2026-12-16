TASK | W1c: real-SDK port glue + E2E qualification of @ghostpay/settlement-railgun (local anvil 31337) + Sepolia impl provenance. Nothing committed.

SCOPE | Owned paths only, under /home/user/wt/w1-sdk/tools/railgun-qualification/: src/port*.mjs, src/provenance.mjs, test/port*.test.mjs, test/recovery*.test.mjs, evidence/{port,recovery,provenance}-*.json, additive README section. browser/** and packages/** not touched. packages/** read only (git diff -- packages: empty). Adapter imported from repo dist via pathToFileURL (../../packages/settlement-railgun/dist, ../../packages/settlement-provider/dist), never /home/user/ghostpay.

RESULT | DONE. All 4 tasks built and run. Port E2E: 57/57 checks pass, 2/2 runs. Recovery E2E: 45/45 checks pass, 2/2 runs. 3 MEDIUM adapter defects reproduced as `todo` tests: each asserts the defect is still reproduced and flips to a failure once fixed. Provenance: the Sepolia impl matches upstream 4beb117 (and 665a08e) MODULO LINKS+METADATA. It does NOT match the harness pin 36bcf5e.

EVIDENCE |
- Setup: `npm ci --ignore-scripts --prefer-offline --no-audit --no-fund && npm run build:libs` → exit 0.
- `node --test test/port.unit.test.mjs` → 6 tests, 6 pass, 0 fail, 1.96 s.
- `npm test` (harness, offline) → 17 tests, 14 pass, 0 fail, 3 skipped (anvil-gated; a skip is not a pass), 2.1 s.
- `node --test test/port.e2e.test.mjs test/recovery.e2e.test.mjs` without REQUIRE_ANVIL → 2 skipped, 0 pass (gate works).
- `REQUIRE_ANVIL=1 node --test test/port.e2e.test.mjs`
  - run1: 59 tests, 58 pass, 0 fail, 1 todo. Wall 19.0 s, runner 17.4 s.
  - run2: 59 tests, 58 pass, 0 fail, 1 todo. Wall 18.8 s, runner 17.2 s.
  - Each run = 57/57 checks + 1 defect todo.
  - Proof gen ms: run1 1880/2212/1943/1544, run2 1903/1988/2020/1726 (01x02 xfer, 02x02 xfer ×2, 01x02 unshield). Proof CPU about 3.0–3.5 s each.
  - Gas: approve 46,194; first shield 852,675 (limit 1,200,000). Port gasEstimate: xfer 01x02 1,101,032; 02x02 1,133,364; unshield 1,152,264.
  - Verifier: 6 snarkjs calls. POI sentinel requests 0. Engine RPC goes only through the loopback fault proxy to anvil.
- `REQUIRE_ANVIL=1 node --test test/recovery.e2e.test.mjs`
  - run1: 48 tests, 46 pass, 0 fail, 2 todo. Wall 17.8 s, runner 16.2 s.
  - run2: 48 tests, 46 pass, 0 fail, 2 todo. Wall 17.9 s, runner 16.3 s.
  - Restore ms (run2): creation-block 202/166; deployment-block 246/163; interrupted 834 then resumed 452 (resumed from checkpoint 999, fault at 721, 1 getLogs range); wrong creds 40/36 (0 session writes, 0 scans).
  - The chain is tiny (about 1,240 blocks), so these scan times do not predict Sepolia or mainnet.
- `npm run test:e2e` (all harness files in parallel, includes the existing e2e.test) → 122 tests, 119 pass, 0 fail, 3 todo, 28.9 s.
- `NODE_USE_ENV_PROXY=1 node --disable-warning=UNDICI-EHPA src/provenance.mjs --out evidence/provenance-sepolia.json` → exit 0, 21.2 s, 5 builds. Read-only RPC https://ethereum-sepolia-rpc.publicnode.com, block 12348244.
- Port coverage, all via createRailgunSettlementProvider:
  - (a) deposit: approve + shield, net 997500 after 2500 fee, reconcile confirmed (terminal stays confirmed), private balance = amount − fee.
  - (b) private transfer: verifier called once; reconcile pending before send, needs-scan with no hash, confirmed after; payee 250000, payer change 747500.
  - (c) withdrawal: recipient gets 99750 (25 bps on-chain fee), reconcile confirmed.
  - (d) duplicate: DUPLICATE_AUTHORIZATION, no populate, no 2nd tx, journal unchanged.
  - (e) interrupted: open record `submitted`; retry → RECONCILIATION_REQUIRED; reauthorize → DUPLICATE_AUTHORIZATION; new instance reconciles confirmed; confirmed then retry → ILLEGAL_TRANSITION.
  - (f) malicious port, each refused, no tx returned, nonce unchanged:
    - i recipient swap → RECIPIENT_MISMATCH
    - ii proof byte flip → PROOF_INVALID
    - iii commitment mutation → RECIPIENT_MISMATCH
    - iv target → TARGET_MISMATCH
    - honest-replay control accepted
    - v: status/POI mismatch → ACTIVATION_REFUSED/ENGINE_MISMATCH; POI node unreachable → ELIGIBILITY_NOT_MET; pending buckets → ELIGIBILITY_NOT_MET; POI lie → ACCEPTED (defect D1).
  - (g) RPC failures and relayed:
    - root-history RPC failure after proof → CAPABILITY_BLOCKED/RPC_UNAVAILABLE, journal failed
    - failure at quote → no record
    - engine getLogs failure → CAPABILITY_BLOCKED/WALLET_UNAVAILABLE
    - relayed (no broadcaster / broadcaster unavailable) → CAPABILITY_UNSUPPORTED, 0 port calls, 0 broadcaster calls, no fallback.
- Recovery coverage: (1)-(8) all pass. Includes:
  - offline derivation equals the engine wallet, fingerprint matches
  - wrong password/index → WRONG_CREDENTIALS before any write or scan
  - corrupted/truncated/undecoded/incomplete inventory and unknown scan start refused
  - spend gate: RESTORE_REQUIRED (before, during, after wipe, while reconciling); UNRECONCILED_INTENTS; BACKUP_UNCONFIRMED; passes only after restore + reconcile
  - minConf 12: included, not final
  - creation block after all activity: flagged, deployment block used, repair works.

FINDINGS |
- D1 MEDIUM — the adapter cannot detect a port that lies about POI.
  - Repro: src/port-e2e.mjs case f.v.poiLie; todo in test/port.e2e.test.mjs.
  - Input: deployment = validated local deployment spread with poiRequired:true. Port status poiRequired:true, poiNodeStatus 'reachable', balances = real SDK buckets (all Spendable on Hardhat).
  - Expected: refused before any tx is returned. Actual: authorize returns tx, journal `submitted`.
  - Cause: packages/settlement-railgun/src/provider.ts:327-345 checkEligibility trusts the port's buckets (W3-D11). The contract does not enforce POI.
- D1b LOW — createRailgunSettlementProvider (provider.ts:192) does not re-run validateDeployment.
  - validateDeployment itself refuses poiRequired on 31337 (DEPLOYMENT_INVALID, checked).
  - So a caller-built deployment object bypasses it. That is how D1 was injected.
- D2 MEDIUM — a creation block set between the first and last activity goes undetected.
  - Repro: src/port-recovery-e2e.mjs case 7b; todo in test/recovery.e2e.test.mjs.
  - Input: payee activity at blocks 23..1240; inventory creationBlock=1227 (B4).
  - Expected: flag creation-block-after-activity and scan from the deployment block, or refuse.
  - Actual: phase restored, flags [], source creation-block, payee balance 70000 (true balance 320000).
  - Cause: recovery/inventory.ts:290-298 compares the creation block only to effectiveLastActivity (inventory.ts:251). The inventory has no first-activity block.
- D3 MEDIUM — restore confirms a deposit from any successful receipt.
  - Repro: case 5b; todo in test/recovery.e2e.test.mjs.
  - Input: deposit intent txHash = the mined ERC-20 approve tx; shield() never sent.
  - Expected: unresolved (the receipt does not carry the shield effect).
  - Actual: reconciliation receipt-success, outcome confirmed, recommendedState confirmed.
  - Cause: recovery/restore.ts:341 treats receipt status success as inclusion. RailgunRestorePort.receipt (restore.ts:41) returns only status/block, no target/log check.
  - The adapter's own reconcile correctly gives RECEIPT_INVALID (check 5b.adapterReconcileRejectsForeignReceipt passes).
- INFO:
  - An authorized-but-never-sent deposit stays `submitted` (pending) with no abandon path; retry → RECONCILIATION_REQUIRED.
  - The adapter bounds gas only from above. A port gas limit that is too low would burn the fee [UNVERIFIED on chain].
  - The adapter does not check token decimals on chain.
  - The BROADCASTER_UNAVAILABLE branch is unreachable on 31337 (provider.ts:206 relayOffered = !local && broadcaster).
  - The ethers v6 cache keeps a failed identical request for about 250 ms, and the engine does not retry a failed getLogs. Mitigated in the port with a 300 ms backoff and 3 attempts.
  - The engine starts decrypting at the last commitment block ≤ creationBlock (one-commitment margin).
  - Restore minConfirmations default is 12 vs adapter 1 on local.
- PROVENANCE (sources: https://github.com/Railgun-Privacy/contract and Sepolia RPC above):
  - proxy 0xecfcf3b4ec647c4ca6d49108b311b7a7c9543fea; implementation slot = 0x16dc2574cc30e4deecfb9ba22d95e5126a2fc0b3 (equal: true). Runtime 22812 B, sha256 caaeab32…b37f, solc 0.8.17 (CBOR), 200 runs, london.
  - 4beb117f2dc1fd603364cddd5b642175cac9dffd (2024-04-15, OZ 4.9.2): MATCH MODULO LINKS+METADATA (0 code bytes differ; metadata hash differs).
  - 665a08e (2025-06-05, OZ 4.9.6): same verdict.
  - MISMATCH controls: 7b2834d (Δ−123 B, 19695 B differ), 3921efd (Δ−913, 21126), 36bcf5e (Δ−1169, 21148). 36bcf5e is the harness pin and adds the TXConfig struct and Action event.
  - Linked libraries: PoseidonT3 0xf799c805287c104c998aafac772c51beb8d0de37 (eth_call [1,2] = known answer 0x115cc0f5…189a, equal) and PoseidonT4 0xa8c1da10b822c3e5697fe476c0a9ecd98ffeb442.
  - This is not a byte-identical rebuild, not an audit, and not a deployment claim.
- Harness deviations, in README:
  - The test journal seal tags bytes only. It is NOT encryption.
  - The fixture token has 18 decimals (6 would need a new contract, which is forbidden).
  - Shield gas fallback is 1,000,000.
  - On Hardhat, POI reports all unspent as Spendable and poiNodeStatus 'not-configured'.
  - No anonymity or untraceability claim is made.

UNVERIFIED |
- Live Sepolia or real-size scan and restore timing (tested only on about 1,240 local blocks).
- POI behaviour on a real network.
- BROADCASTER_UNAVAILABLE path.
- 6-decimal token.
- PoseidonT4 library behaviour (not called).
- Whether the Sepolia impl was built exactly from 4beb117 or 665a08e (metadata hash differs; both match the code).
- Effect of an under-estimated port gas on chain.

BLOCKERS | none. Note: anvil pid 31675 (parent `node src/measure.mjs`, started 08:13) is not mine and was left running. All anvils I started stopped (checked with pgrep after each run).

OWNER DECISIONS NEEDED |
1. D1: accept "POI trusts the port" (W3-D11) or require independent POI evidence. Also whether createRailgunSettlementProvider should re-validate the deployment.
2. D2: add firstActivityBlock to the inventory, or always restore from the deployment block.
3. D3: extend RailgunRestorePort.receipt to target/logs (Shield event or nullifiers), or never accept receipt-only evidence.
4. Abandon path for authorized-but-never-sent `submitted` intents.
5. The harness pin 36bcf5e ≠ Sepolia-deployed code (4beb117/665a08e era): qualify against the deployed-era commit? The SEPOLIA_CANDIDATE note in deployment.ts can now cite this match.
6. Accept the 18-decimal synthetic token.

FILES CHANGED |
All under /home/user/wt/w1-sdk/tools/railgun-qualification/:
- New, src/: port.mjs, port-engine.mjs, port-faults.mjs, port-testkit.mjs, port-e2e.mjs, port-recovery-e2e.mjs, port-testrunner.mjs, provenance.mjs
- New, test/: port.unit.test.mjs, port.e2e.test.mjs, recovery.e2e.test.mjs
- New, evidence/: port-e2e.json (2 dedicated runs + 1 test:e2e run in `runs`), recovery-e2e.json (same), provenance-sepolia.json
- Modified: README.md (+56 lines, additive sections only)
- Side effects: .cache/provenance/ (gitignored builds); evidence/test-run.tmp.json was rewritten by the existing e2e.test during `npm run test:e2e` (gitignored)
- Scratch logs: /tmp/claude-0/s/075276588083/scratchpad/{port-run1,port-run2,rec-run1,rec-run2,all-e2e}.log