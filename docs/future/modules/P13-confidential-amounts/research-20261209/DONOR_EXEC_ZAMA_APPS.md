# Donor execution: zama-ai/fhevm-hardhat-template, zama-ai/dapps, zama-ai/fhevm-mocks

Date 2026-12-09. Research only; nothing here activates P13. All clones are untrusted data under /home/user/research/src/zama-ai/. Logs in /home/user/research/logs/zama-*.log. Machine-readable twin: /home/user/research/donor-zama-apps.json.

## 1. Provenance

| Repo | HEAD | Commit date | Licence |
|---|---|---|---|
| fhevm-hardhat-template | ec84e1aa1b0a3ef61d9795ef8bf367115b79272f | 2026-05-04 | BSD-3-Clause-Clear (LICENSE, package.json) |
| dapps | 1980034d500b12e0a03d172853c51401a4853701 | 2026-03-25 | BSD-3-Clause-Clear |
| fhevm-mocks | 159fcd3f406e4d6ee426f89198eacfba9ab306cb | 2026-12-03 | BSD-3-Clause-Clear |

Licence is not compatible with copying into UNLICENSED GhostPay without review (BSD-3-Clause-Clear has an express no-patent-grant clause). Treat as reference only; see Section 6.

Versions (read from installed node_modules): @fhevm/solidity 0.11.1, @fhevm/hardhat-plugin 0.4.2, @fhevm/mock-utils 0.4.2, @zama-fhe/relayer-sdk 0.4.1 in both Hardhat projects. Hardhat 2.28.6 (template), 2.27.0 (dapps). These match GhostPay's pins exactly (solidity 0.11.1, mock-utils 0.4.2, relayer-sdk 0.4.1).

## 2. Test execution (mock mode, no network needed for tests)

| Project | Command | Result | Time |
|---|---|---|---|
| template | `npm ci --ignore-scripts` | ok | 9.3 s |
| template | `npx hardhat test` | 3 passing, 1 pending, 0 failing | 5.1 s |
| dapps/packages/hardhat | `pnpm install --ignore-scripts --filter ./packages/hardhat...` then `npx hardhat test` | 90 passing, 4 pending, 0 failing | 23.4 s |
| dapps/packages/fhevm-sdk | `npx vitest run --coverage=false` | 6 passing in 3 files | 1.6 s |

Pending: FHECounterSepolia (Sepolia only) and 3 FHEwordle factory tests (`describe.skip` at test/fheWordle/FHEwordle.ts:125, listed with `-`). [Corrected by independent check: was "`it.skip`-style".]

Deviation, disclosed: the first dapps install failed with `ERR_PNPM_FETCH_403 GET https://codeload.github.com/OpenZeppelin/openzeppelin-confidential-contracts/tar.gz/7defe3e7...` (proxy denies codeload). I exported the same locked SHA (7defe3e7521cb164a90e72b2fe80f578de1d691b, package.json version 0.3.1, name `openzeppelin-confidential-contracts`) with `git fetch --depth 1 origin <sha>` in the existing OZ clone plus `git archive` into /home/user/research/src/zama-ai/_oz-7defe3e, pointed the dep at it with `file:`, installed with `--no-frozen-lockfile`, then restored package.json and pnpm-lock.yaml via `git checkout` (git status clean). So the 90-pass result is for the lockfile SHA content, but with a non-frozen resolution of other deps (lockfile may have drifted; I did not diff resolved versions beyond the four above). [Independent check: the installed node_modules/.pnpm/lock.yaml has the same four importers as the committed pnpm-lock.yaml, and the only `name@version` package key present in the installed lock but absent from the committed lock is `openzeppelin-confidential-contracts@file:../_oz-7defe3e`; so no version drift for installed packages. Integrity hashes were not compared. `git archive 7defe3e` re-extracted and compared with `diff -rq --no-dereference` against _oz-7defe3e: 119 files each side, identical.] The fetch added one object to the OZ clone's .git (no checkout change). Not run: the Next.js frontend (erc7984example), lint, coverage, Sepolia tests.

## 3. Complete confidential-token / payment examples (dapps/packages/hardhat/contracts)

Most relevant to GhostPay P13 (all use OZ ERC7984, which is what GhostPay's router uses):
- `openzeppelin-confidential-contracts/ERC7984Example.sol` (40 lines): ERC7984 + Ownable2Step, plaintext `mint(address,uint64)` that is unrestricted (anyone can mint; demo only), grants owner `FHE.allow` on total supply in `_update`. Tests: `test/.../confidentialToken/confToken.test.ts` (17 passing).
- `ERC7984ERC20WrapperMock.sol` + test `ERC7984Wrapper.test.ts` (wrap via transferFrom and via ERC1363 callback, unwrap with `publicDecrypt` + `finalizeUnwrap`, operator unwrap, bad signature, decimals 6/more than 9/less than 6, rate rounding). Closest to a shield/unshield lifecycle.
- `ERC7984ETHWrapper.sol` (abstract) + concrete `ETHWrapper.sol` (adds ZamaEthereumConfig) + `confidentialETH` tests (wrap/unwrap ETH). [Added by independent check:] `ERC7984ETHWrapper.finalizeUnwrap` (ERC7984ETHWrapper.sol:68-83) has the same unbound-handle flaw as the swap below: it checks KMS signatures over the caller-supplied `handlesList`, decodes the amount, and pays `amount * rate()` ETH to the pending receiver without comparing `handlesList[0]` to the stored `request.amount`. Exploited in mock mode: Alice unwraps 1 unit, Bob unwraps 100; anyone calls `finalizeUnwrap(alice, [bobHandle], ...)` and Alice receives 100 units of ETH; Bob's own finalize then reverts for lack of ETH. Compare the correct upstream pattern in OZ `ERC7984ERC20Wrapper.finalizeUnwrap` (OZ 7defe3e, contracts/token/ERC7984/extensions/ERC7984ERC20Wrapper.sol:114-133), which keys the request by the handle and verifies the proof against that stored handle.
- `SwapERC7984ToERC20.sol` (contract `SwapConfidentialToERC20`): `confidentialTransferFrom` then `FHE.makePubliclyDecryptable` then `finalizeSwap` with `FHE.checkSignatures`. `SwapERC7984ToERC7984.sol` is different [corrected by independent check]: it does a direct `confidentialTransferFrom` then `confidentialTransfer` of the encrypted amount, with no public decryption and no `finalizeSwap`. No tests for either. `finalizeSwap` (SwapERC7984ToERC20.sol:41-58) decodes `cleartexts` and never compares `handlesList[0]` to the stored pending handle, so a valid public-decryption proof for any other publicly decryptable handle settles the swap. [Independent check: confirmed by a mock-mode exploit test. Alice swaps 1, Bob swaps 500000; Alice finalizes her own request with Bob's handle and proof and receives 500000 ERC20. The contract as committed does not inherit ZamaEthereumConfig, so `swapConfidentialToERC20` reverts on 31337 ("function returned an unexpected amount of data"); the test used a harness `contract ZzSwapHarness is ZamaEthereumConfig, SwapConfidentialToERC20`. So the flaw is latent in the committed file and live in any deployment that adds the config.] GhostPay must bind handle to request when it adds public-decrypt settlement.
- `auctions/BlindAuction.sol`, `ConfidentialDutchAuction.sol`: use the "transferred amount = balanceAfter - balanceBefore" pattern (BlindAuction.sol:121, ConfidentialDutchAuction.sol:204), `FHE.select` for non-reverting failure (BlindAuction.sol:141-142, Dutch:190), `FHE.ge` (Dutch:134), `FHE.sub` of encrypted balances with no explicit `ge`/`select` at the call site (Dutch:235, 248). [Independent check nuance: :235 `tokensLeft - newTokenAmount` is bounded by `FHE.min(newTokenAmount, tokensLeft)` at :184; :248 `paidAmount - finalPrice*tokenAmount` relies on the price only falling over time. Neither is an unbounded underflow by construction; both depend on invariants rather than an encrypted check.] Lower relevance; payroll/voting not present; Airdrop, FHEWordle are irrelevant.
- `basic/fhe-operators/FHEAdd.ts`, `FHEIfThenElse.ts`, `basic/decrypt/*`, `basic/encrypt/*`: minimal operator and decrypt examples.

## 4. Frontend encryption and decryption flow (dapps)

- fhevm-sdk/src/internal/RelayerSDKLoader.ts + constants.ts:1-2: loads `https://cdn.zama.org/relayer-sdk-js/0.4.1/relayer-sdk-js.umd.cjs` by injecting a script tag; erc7984example layout also uses `<Script src=...>`. A runtime CDN script is a hosted dependency; GhostPay's stop-work forbids adding that.
- fhevm-sdk/src/internal/fhevm.ts:287-307: `relayerSDK.SepoliaConfig` spread, `relayerUrl: SepoliaConfig.relayerUrl + "/v2"`, `relayerRouteVersion: 2`, public key and params cached in storage, then `createInstance`. Mock chains map 31337 to http://localhost:8545 (fhevm.ts:192).
- Encrypt: react/useFHEEncryption.ts:89-91 `instance.createEncryptedInput(contract, user)` then typed `addNN` then `.encrypt()` (add64 for euint64).
- User decrypt: FhevmDecryptionSignature.ts:238-251 (keypair from `instance.generateKeypair()` at :286 in the load-or-sign path) builds EIP-712 via `instance.createEIP712(publicKey, contractAddresses, startTimestamp, durationDays=365)`, signs with the wallet, stores the signature; `useFHEDecrypt` calls userDecrypt with that. A 365-day signature is a long authorization window; GhostPay's decrypt scheduler should choose a shorter one.
- erc7984example/hooks/erc7984/useERC7984Wagmi.tsx:137-172 calls `confidentialTransfer(address,bytes32,bytes)` with handle plus input proof.
- External endpoints seen: relayer https://relayer.testnet.zama.org (relayer-sdk@0.4.1 lib/node.cjs:5074; mainnet https://relayer.mainnet.zama.org at :5043), the CDN above, Alchemy or publicnode Sepolia RPC, Privy wallet connect. The KMS and gateway are reached only through the relayer (SDK config carries gatewayChainId and verifying contracts); the dapps code names no KMS URL directly.

## 5. fhevm-mocks arithmetic semantics (the question that matters for the 25 bp fee)

Source: fhevm-mocks packages/mock-utils/src/fhevm/coprocessor/CoprocessorEventsHandler.ts at 159fcd3f.
- FheAdd (lines 108-121): `(l + r) % 2^bits`. Wraps modulo 2^bits; no overflow revert.
- FheSub (123-137): `l - r`, if negative add 2^bits, then `% 2^bits`. Wraps on underflow; no revert. So `FHE.sub(t, fee)` is only safe because fee <= t by construction; an encrypted balance `sub` without a `ge`/`select` guard silently wraps (the Dutch auction subs at :235/:248 have no explicit check but are bounded by invariants; see Section 3). [Independent check: executed in mock mode, `FHE.sub(5, 7)` on euint64 decrypts to 18446744073709551614 (2^64 - 2) and `FHE.add(2^64 - 1, 2)` to 1.]
- FheMul (139-152): `% 2^bits`.
- FheDiv (154-171): BigInt integer division, scalar only. Non-scalar throws "Non-scalar div not implemented yet". Zero divisor is not guarded in the mock handler (JS BigInt throws RangeError). [Independent check: both mock branches are unreachable from contracts, because the on-chain `FHEVMExecutor.fheDiv` in @fhevm/host-contracts 0.10.0 (contracts/FHEVMExecutor.sol:230-242, same version in GhostPay and the template) reverts `IsNotScalar` and `DivisionByZero` before emitting the event. Scalar-only division is a protocol rule, not only a mock gap. `FHE.div(x, 0)` reverted in a mock-mode run.] GhostPay's `FHE.div(t, 400)` is scalar, so it is supported. [Independent check: `FHE.sub(t, FHE.div(t, 400))` gave net 399 for t=399 (fee 0) and 998 for t=1000 (fee 2) in mock mode.]
- FheGe (333-342): `l >= r ? 1 : 0`. FheIfThenElse (467-492): control must be 0 or 1 or `assertFhevm` fails; picks ifTrue/ifFalse clear text.

GhostPay's installed @fhevm/mock-utils 0.4.2 (/home/user/GhostPay/node_modules/@fhevm/mock-utils/_cjs/fhevm/coprocessor/CoprocessorEventsHandler.js): FheAdd :64-72 (`% 2n ** bitLength`), FheSub :73-82 (same negative wrap), FheDiv :93-101 (scalar-only error present). Same semantics as the repo HEAD, whose package.json also says 0.4.2. I compared logic by reading, not by a byte diff of build output. Limit: this is the mock's clear-text emulation. Whether production TFHE-rs evaluates add/sub as wrapping on the same types is a separate fact (the real coprocessor is not exercised by any of these tests); I did not verify it here, so UNVERIFIED for the real network.

I did not run the fhevm-mocks repo's own test suite (not needed once the semantics were read; the installed package was exercised through the 93 Hardhat tests above).

## 6. Category C reuse for GhostPay (patterns, not code)

Reusable as test patterns (re-implement, do not copy, given the licence):
1. `fhevm.createEncryptedInput(contract, user).add64(x).encrypt()` then pass `handles[0]` and `inputProof` (the template's FHECounter.ts:56-58 uses `add32` for its euint32 counter; the `add64` form is in the dapps ERC7984 tests). [Corrected by independent check.]
2. `fhevm.userDecryptEuint(FhevmType.euint64, handle, contractAddr, signer)` to assert balances (template test/FHECounter.ts:66-67 uses `FhevmType.euint32`; `FhevmType.euint64` at dapps ERC7984Wrapper.test.ts:46, 62, 80).
3. `fhevm.publicDecrypt([handle])` returning `abiEncodedClearValues` and `decryptionProof`, plus negative test passing a truncated proof (`slice(0, len-2)`) expecting revert (ERC7984Wrapper.test.ts:259-270). GhostPay's epoch fee flush can use the same to prove settlement.
4. Wrap rounding tests (value below rate yields 0) as a model for fee-rounding tests: `FHE.div(t,400)` truncates, so amounts under 400 pay zero fee.
5. `fhevm.isMock` guard so the suite skips on Sepolia (template).
Add GhostPay-specific tests the donors lack: wrap-around of `sub` when fee > amount, handle-to-request binding on public decrypt, and ACL after `select`. [Independent check note: with the current formula `fee = t / 400`, fee <= t always, so the fee > amount case cannot arise; that test only guards a future formula change. The handle-binding test is the one with a demonstrated donor failure (Section 3).]

## 7. Unverified / not done
- Frontend (Next.js) not built or run; its behaviour is from reading.
- Real-coprocessor arithmetic semantics: UNVERIFIED.
- dapps lockfile frozen install impossible here (codeload 403); results are for a non-frozen install with the OZ SHA pinned. (Independent check found no name@version drift apart from the OZ `file:` substitution; see Section 2.)
- Did not diff fhevm-mocks HEAD sources against installed _cjs byte for byte.

## Verification log (independent check)

Checked 2026-12-09 by a separate verifier against the clones under /home/user/research/src/zama-ai/ and GhostPay's node_modules. Temporary verification sources (removed from the dapps clone afterwards, git status clean, typechain output regenerated with `npx hardhat compile --force`) are kept outside the repo at /tmp/claude-0/s/751757095920/scratchpad/zzverify-src/ (ZzVerify.sol, ZzVerify.ts, ZzVerify2.ts, ZzVerify3.ts); logs in the same scratchpad (hht-rerun.log, dapps-rerun.log, zzverify.log, zzverify3.log). The scratchpad is session-local and may be cleared.

| # | Claim | Verdict | Evidence |
|---|---|---|---|
| 1 | HEADs ec84e1aa…, 1980034d…, 159fcd3f… and commit dates 2026-05-04 / 2026-03-25 / 2026-12-03 | confirmed | `git rev-parse HEAD` and `git log -1 --format=%cI` in each clone (all shallow, depth 1) |
| 2 | All three repos BSD-3-Clause-Clear, with an express no-patent-grant clause | confirmed, with nuance | LICENSE files identical (md5 4890b0df…), line 19 "NO EXPRESS OR IMPLIED LICENSES TO ANY PARTY'S PATENT RIGHTS ARE GRANTED". Nuance: per-file SPDX headers are mixed. 9 of the 23 dapps contracts say `MIT` (including both Swap contracts, ETHWrapper, ERC7984ETHWrapper, ConfidentialDutchAuction, FHECounter), and the template's only contract (FHECounter.sol) says `MIT`. The dapps HEAD commit is "Update LICENSE to match tfhe-rs (remove patent addendum) (#44)". "Reference only, re-implement" still stands; the mixed headers make the licence of a given file a question for review |
| 3 | Template mock suite: 3 passing, 1 pending, 0 failing, 5.1 s | confirmed | log shows 3 passing / 1 pending / real 5.066 s; re-run gave 3 passing, 1 pending (2.7 s wall) |
| 4 | dapps hardhat mock suite: 90 passing, 4 pending, 0 failing, 23.4 s | confirmed | log shows 90 passing / 4 pending / real 23.408 s; re-run gave 90 passing, 4 pending (16.4 s wall); 90 check marks counted |
| 5 | fhevm-sdk vitest: 6 passing in 3 files | confirmed | log; re-run gave 3 files / 6 tests passed |
| 6 | Pending tests are FHECounterSepolia plus 3 FHEwordle tests (`it.skip`-style) | confirmed; mechanism corrected | `describe.skip` at test/fheWordle/FHEwordle.ts:125 |
| 7 | Donor dependency versions: solidity 0.11.1, hardhat-plugin 0.4.2, mock-utils 0.4.2, relayer-sdk 0.4.1; Hardhat 2.28.6 (template) and 2.27.0 (dapps); template package version 0.4.1 | confirmed | installed package.json in both projects (dapps hardhat-plugin read through the pnpm symlink) |
| 8 | These match GhostPay's pins | confirmed for the four FHE packages | GhostPay packages/confidential-contracts/package.json and root node_modules show the same four versions; Hardhat differs (GhostPay 2.29.2), and the report did not claim it matched |
| 9 | dapps install deviation: codeload 403, then a `file:` export of locked SHA 7defe3e (v0.3.1), package.json and lockfile restored | confirmed | zama-dapps-install.log shows ERR_PNPM_FETCH_403 on codeload; pnpm-lock.yaml:221-223 and :6395-6397 lock 7defe3e… version 0.3.1; the commit exists in the OZ clone (2026-01-08, "Merge release-v0.3 branch (#287)"); fresh `git archive` equals _oz-7defe3e (119 files); dapps `git status` clean; installed node_modules resolves the dep to `file+..+_oz-7defe3e` v0.3.1 |
| 10 | Exact install command `pnpm install --ignore-scripts --filter ./packages/hardhat...` | unverified | the command line is not recorded in any log; zama-dapps-install2.log shows peer warnings for packages/erc7984example too |
| 11 | "Lockfile may have drifted" | refuted for package versions (improved) | installed node_modules/.pnpm/lock.yaml has the same 4 importers; the only package key not in the committed lock is the OZ `file:` entry. Integrity hashes not compared |
| 12 | Mock FheAdd/FheSub wrap modulo 2^bits; FheMul mod; FheDiv scalar-only; FheGe; FheIfThenElse 0/1 assert (line ranges at 159fcd3f) | confirmed | CoprocessorEventsHandler.ts `case` lines 108, 123, 139, 154, 333, 467 match. Run in mock mode: sub(5,7) = 2^64-2, add(2^64-1,2) = 1 |
| 13 | Mock FheDiv "zero divisor not guarded" | confirmed for the mock handler, misleading for contracts | FHEVMExecutor.sol:230-242 (host-contracts 0.10.0) reverts `IsNotScalar` / `DivisionByZero` before the event; `FHE.div(x,0)` reverted in mock mode. Text corrected |
| 14 | GhostPay installed mock-utils 0.4.2 `_cjs` has the same logic at :64 / :73 / :93 | confirmed | GhostPay node_modules/@fhevm/mock-utils/_cjs/fhevm/coprocessor/CoprocessorEventsHandler.js lines 64-101 read; package.json version 0.4.2; fhevm-mocks root and mock-utils/src/package.json say 0.4.2 |
| 15 | 25 bp fee truncation: amounts under 400 pay zero fee | confirmed (mock) | `FHE.sub(t, FHE.div(t,400))`: t=399 gives 399, t=1000 gives 998 |
| 16 | SwapERC7984ToERC20.finalizeSwap does not bind handlesList[0] to the pending handle | confirmed by exploit (mock), with nuance | Alice (swapped 1) got 500000 ERC20 using Bob's handle and proof. The committed contract lacks ZamaEthereumConfig and its swap call reverts on 31337, so the flaw is latent until a deployment adds the config |
| 17 | SwapERC7984ToERC7984 uses makePubliclyDecryptable + finalizeSwap | refuted | SwapERC7984ToERC7984.sol:8-23 is a direct confidentialTransferFrom + confidentialTransfer, with no public decrypt. Text corrected |
| 18 | (new) ERC7984ETHWrapper.finalizeUnwrap has the same unbound-handle flaw | confirmed by exploit (mock) | ERC7984ETHWrapper.sol:68-83; concrete ETHWrapper (tested in the suite): Alice unwrapped 1 unit and received 100 units of ETH via Bob's handle; Bob's finalize then reverted. The report had missed this |
| 19 | ERC7984Example: 40 lines, unrestricted plaintext mint, Ownable2Step, owner FHE.allow on total supply; 17 confToken tests | confirmed | file read (40 lines, mint at :29-31 has no modifier, `_update` at :36-39); 17 ConfidentialToken check marks in the log |
| 20 | Auction citations BlindAuction.sol:121, 141-142; Dutch :134, :190, :204, :235, :248 | confirmed (lines); "without a guard" nuanced | :235 is bounded by FHE.min at :184; :248 relies on the price falling over time |
| 21 | Frontend citations: constants.ts:1-2 CDN URL; layout `<Script>`; fhevm.ts:192, 287-307; useFHEEncryption.ts:89-91; FhevmDecryptionSignature.ts:239 durationDays=365; useERC7984Wagmi.tsx confidentialTransfer(address,bytes32,bytes) | confirmed | lines re-opened (layout.tsx:17 for the Script tag; the transfer call is at useERC7984Wagmi.tsx:172-173; keypair generation is at FhevmDecryptionSignature.ts:286, not 238-251) |
| 22 | relayer-sdk 0.4.1 lib/node.cjs:5074 testnet relayer, :5043 mainnet relayer | confirmed | the same lines in GhostPay's and dapps' installed copies |
| 23 | Test pattern citations (template FHECounter.ts:55-58, :66; ERC7984Wrapper.test.ts:259-270) | confirmed with correction | the template uses add32 / euint32 (lines 56-58, 66-67); the truncated-proof revert test is at 259-269. Text corrected |
| 24 | Real coprocessor arithmetic wraps like the mock | unverified | the zama-ai/fhevm clone failed (logs/zama-ai_fhevm.log: GitHub asked for credentials), so the coprocessor source was not available. Supporting but not decisive: TFHE-rs docs at ad3a090f (tfhe/docs/fhe-computation/advanced-features/overflow-operations.md) say the default add/sub/mul "is modular, i.e on overflow the result wraps around". That is a library doc, not an execution against the coprocessor |
| 25 | "The fetch added one object to the OZ clone's .git" | unverified | the object count was not re-measured; the commit object 7defe3e is present and the OZ checkout is clean at de9732a6 |

