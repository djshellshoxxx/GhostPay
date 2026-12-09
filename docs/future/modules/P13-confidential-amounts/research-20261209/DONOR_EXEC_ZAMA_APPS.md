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

Pending: FHECounterSepolia (Sepolia only) and 3 FHEwordle factory tests (`it.skip`-style, listed with `-`).

Deviation, disclosed: the first dapps install failed with `ERR_PNPM_FETCH_403 GET https://codeload.github.com/OpenZeppelin/openzeppelin-confidential-contracts/tar.gz/7defe3e7...` (proxy denies codeload). I exported the same locked SHA (7defe3e7521cb164a90e72b2fe80f578de1d691b, package.json version 0.3.1, name `openzeppelin-confidential-contracts`) with `git fetch --depth 1 origin <sha>` in the existing OZ clone plus `git archive` into /home/user/research/src/zama-ai/_oz-7defe3e, pointed the dep at it with `file:`, installed with `--no-frozen-lockfile`, then restored package.json and pnpm-lock.yaml via `git checkout` (git status clean). So the 90-pass result is for the lockfile SHA content, but with a non-frozen resolution of other deps (lockfile may have drifted; I did not diff resolved versions beyond the four above). The fetch added one object to the OZ clone's .git (no checkout change). Not run: the Next.js frontend (erc7984example), lint, coverage, Sepolia tests.

## 3. Complete confidential-token / payment examples (dapps/packages/hardhat/contracts)

Most relevant to GhostPay P13 (all use OZ ERC7984, which is what GhostPay's router uses):
- `openzeppelin-confidential-contracts/ERC7984Example.sol` (40 lines): ERC7984 + Ownable2Step, plaintext `mint(address,uint64)` that is unrestricted (anyone can mint; demo only), grants owner `FHE.allow` on total supply in `_update`. Tests: `test/.../confidentialToken/confToken.test.ts` (17 passing).
- `ERC7984ERC20WrapperMock.sol` + test `ERC7984Wrapper.test.ts` (wrap via transferFrom and via ERC1363 callback, unwrap with `publicDecrypt` + `finalizeUnwrap`, operator unwrap, bad signature, decimals 6/more than 9/less than 6, rate rounding). Closest to a shield/unshield lifecycle.
- `ERC7984ETHWrapper.sol` + `confidentialETH` tests (wrap/unwrap ETH).
- `SwapERC7984ToERC20.sol` / `SwapERC7984ToERC7984.sol`: `confidentialTransferFrom` then `FHE.makePubliclyDecryptable` then `finalizeSwap` with `FHE.checkSignatures`. No tests for these. Code-reading caveat (not exploited): `finalizeSwap` decodes `cleartexts` and never compares `handlesList[0]` to the stored pending handle (SwapERC7984ToERC20.sol, the `finalizeSwap` body), so a valid public-decryption proof for any other handle could settle the swap. GhostPay must bind handle to request when it adds public-decrypt settlement.
- `auctions/BlindAuction.sol`, `ConfidentialDutchAuction.sol`: use the "transferred amount = balanceAfter - balanceBefore" pattern (BlindAuction.sol:121, ConfidentialDutchAuction.sol:204), `FHE.select` for non-reverting failure (BlindAuction.sol:141-142, Dutch:190), `FHE.ge` (Dutch:134), `FHE.sub` of encrypted balances without a guard (Dutch:235, 248). Lower relevance; payroll/voting not present; Airdrop, FHEWordle are irrelevant.
- `basic/fhe-operators/FHEAdd.ts`, `FHEIfThenElse.ts`, `basic/decrypt/*`, `basic/encrypt/*`: minimal operator and decrypt examples.

## 4. Frontend encryption and decryption flow (dapps)

- fhevm-sdk/src/internal/RelayerSDKLoader.ts + constants.ts:1-2: loads `https://cdn.zama.org/relayer-sdk-js/0.4.1/relayer-sdk-js.umd.cjs` by injecting a script tag; erc7984example layout also uses `<Script src=...>`. A runtime CDN script is a hosted dependency; GhostPay's stop-work forbids adding that.
- fhevm-sdk/src/internal/fhevm.ts:287-307: `relayerSDK.SepoliaConfig` spread, `relayerUrl: SepoliaConfig.relayerUrl + "/v2"`, `relayerRouteVersion: 2`, public key and params cached in storage, then `createInstance`. Mock chains map 31337 to http://localhost:8545 (fhevm.ts:192).
- Encrypt: react/useFHEEncryption.ts:89-91 `instance.createEncryptedInput(contract, user)` then typed `addNN` then `.encrypt()` (add64 for euint64).
- User decrypt: FhevmDecryptionSignature.ts:238-251 generates a keypair, builds EIP-712 via `instance.createEIP712(publicKey, contractAddresses, startTimestamp, durationDays=365)`, signs with the wallet, stores the signature; `useFHEDecrypt` calls userDecrypt with that. A 365-day signature is a long authorization window; GhostPay's decrypt scheduler should choose a shorter one.
- erc7984example/hooks/erc7984/useERC7984Wagmi.tsx:137-172 calls `confidentialTransfer(address,bytes32,bytes)` with handle plus input proof.
- External endpoints seen: relayer https://relayer.testnet.zama.org (relayer-sdk@0.4.1 lib/node.cjs:5074; mainnet https://relayer.mainnet.zama.org at :5043), the CDN above, Alchemy or publicnode Sepolia RPC, Privy wallet connect. The KMS and gateway are reached only through the relayer (SDK config carries gatewayChainId and verifying contracts); the dapps code names no KMS URL directly.

## 5. fhevm-mocks arithmetic semantics (the question that matters for the 25 bp fee)

Source: fhevm-mocks packages/mock-utils/src/fhevm/coprocessor/CoprocessorEventsHandler.ts at 159fcd3f.
- FheAdd (lines 108-121): `(l + r) % 2^bits`. Wraps modulo 2^bits; no overflow revert.
- FheSub (123-137): `l - r`, if negative add 2^bits, then `% 2^bits`. Wraps on underflow; no revert. So `FHE.sub(t, fee)` is only safe because fee <= t by construction; an encrypted balance `sub` without a `ge`/`select` guard silently wraps (the Dutch auction uses unguarded sub at :235/:248).
- FheMul (139-152): `% 2^bits`.
- FheDiv (154-171): BigInt integer division, scalar only. Non-scalar throws "Non-scalar div not implemented yet". Zero divisor is not guarded (JS BigInt throws RangeError). GhostPay's `FHE.div(t, 400)` is scalar, so it is supported.
- FheGe (333-342): `l >= r ? 1 : 0`. FheIfThenElse (467-492): control must be 0 or 1 or `assertFhevm` fails; picks ifTrue/ifFalse clear text.

GhostPay's installed @fhevm/mock-utils 0.4.2 (/home/user/GhostPay/node_modules/@fhevm/mock-utils/_cjs/fhevm/coprocessor/CoprocessorEventsHandler.js): FheAdd :64-72 (`% 2n ** bitLength`), FheSub :73-82 (same negative wrap), FheDiv :93-101 (scalar-only error present). Same semantics as the repo HEAD, whose package.json also says 0.4.2. I compared logic by reading, not by a byte diff of build output. Limit: this is the mock's clear-text emulation. Whether production TFHE-rs evaluates add/sub as wrapping on the same types is a separate fact (the real coprocessor is not exercised by any of these tests); I did not verify it here, so UNVERIFIED for the real network.

I did not run the fhevm-mocks repo's own test suite (not needed once the semantics were read; the installed package was exercised through the 93 Hardhat tests above).

## 6. Category C reuse for GhostPay (patterns, not code)

Reusable as test patterns (re-implement, do not copy, given the licence):
1. `fhevm.createEncryptedInput(contract, user).add64(x).encrypt()` then pass `handles[0]` and `inputProof` (FHECounter.ts:55-58 in template, approximate lines).
2. `fhevm.userDecryptEuint(FhevmType.euint64, handle, contractAddr, signer)` to assert balances (template test/FHECounter.ts:66; dapps wrapper tests).
3. `fhevm.publicDecrypt([handle])` returning `abiEncodedClearValues` and `decryptionProof`, plus negative test passing a truncated proof (`slice(0, len-2)`) expecting revert (ERC7984Wrapper.test.ts:259-270). GhostPay's epoch fee flush can use the same to prove settlement.
4. Wrap rounding tests (value below rate yields 0) as a model for fee-rounding tests: `FHE.div(t,400)` truncates, so amounts under 400 pay zero fee.
5. `fhevm.isMock` guard so the suite skips on Sepolia (template).
Add GhostPay-specific tests the donors lack: wrap-around of `sub` when fee > amount, handle-to-request binding on public decrypt, and ACL after `select`.

## 7. Unverified / not done
- Frontend (Next.js) not built or run; its behaviour is from reading.
- Real-coprocessor arithmetic semantics: UNVERIFIED.
- dapps lockfile frozen install impossible here (codeload 403); results are for a non-frozen install with the OZ SHA pinned.
- Did not diff fhevm-mocks HEAD sources against installed _cjs byte for byte.
