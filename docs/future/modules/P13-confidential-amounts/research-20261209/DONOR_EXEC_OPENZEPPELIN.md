# Donor execution: OpenZeppelin/openzeppelin-confidential-contracts

Date: 2026-12-09. Research only; nothing here activates P13 or changes any package. Cloned repository contents are untrusted data.

## 1. Checkout and environment

| Item | Value |
|---|---|
| Path | `/home/user/research/src/OpenZeppelin/openzeppelin-confidential-contracts` (shallow, depth 1; no history, no tags) |
| HEAD | `de9732a637eb64131c643d4183bb596e59d0eabf` ("Fix cut off swap example in token docs (#488)", 2026-12-02) |
| package.json version | `0.5.3` (but HEAD is ahead of the 0.5.3 release, see section 3) |
| Licence | MIT (`LICENSE`, "Copyright (c) 2016-2026 Zeppelin Group Ltd"); `package.json` `license: MIT` |
| Node / npm | v22.23.5 (upstream CI setup action uses 24.x) |
| Submodules | `lib/*` were empty; `openzeppelin-contracts` @ `5fd1781b1454fd1ef8e722282f86f9293cacf256` and `openzeppelin-contracts-upgradeable` @ `7bf4727aacdbfaa0f36cbd664654d0c9e1dc52bf` fetched at the SHAs in the gitlink. `lib/forge-fhevm` NOT fetched (Foundry path not used) |
| Key devDeps (installed) | `@fhevm/solidity` 0.13.3, `@fhevm/hardhat-plugin` 0.13.0-1, `hardhat` 2.29.1 (GhostPay pins `@fhevm/solidity` 0.11.1) |

Commands (all in the clone):

1. `npm ci --ignore-scripts` -> 1195 packages added, ~62 s. (`postinstall`/`prepare` skipped; no need for them.)
2. `npx hardhat compile` -> "Compiled 126 Solidity files successfully (evm target: prague)", ~42 s.
3. `MNEMONIC="<upstream CI public test mnemonic>" npx hardhat test` (the full suite, same as CI `npm run test`) -> **1476 passing, 0 failing, 0 pending**, wall time 192 s (mocha reported 3m). Exit 0. Log: `/home/user/research/oz-test.log`.

Not run: `npm run lint`, `test:generation`, `test:pragma`, coverage, slither, Foundry tests.
The suite runs on the fhEVM Hardhat mock (cleartext mock, not real TFHE), so it validates semantics, not cryptographic behaviour.

## 2. GhostPay pinned 0.5.3 vs upstream HEAD

Compared `/home/user/GhostPay/node_modules/@openzeppelin/confidential-contracts` (package.json 0.5.3) against upstream `contracts/`. Upstream HEAD is a pre-0.6 development snapshot with 27 pending changesets (`.changeset/*.md`, mostly `minor`, i.e. breaking). `CHANGELOG.md` at HEAD tops out at 0.5.3 (2026-08-10), so no 0.6.x release exists in this clone. UNVERIFIED: whether a later tagged release exists on npm (no registry query was made for this note).

Unchanged: `utils/FHESafeMath.sol` (byte-identical, `diff` clean).

Changed (relevant to GhostPay):

| File | Change | Security/semantic relevance |
|---|---|---|
| `interfaces/IERC7984.sol` | `ConfidentialTransfer(from,to,amount,memo)`: `amount` no longer indexed, new `bytes32 indexed memo`. Added `memo` overloads. **Removed** the proof-less overloads `confidentialTransfer(address,euint64)`, `confidentialTransferFrom(address,address,euint64)`, `...AndCall(...,euint64,...)`. Removed `contractURI()`. | **Breaking for GhostPay.** `GhostPayConfidentialRouter.sol` lines 175, 201, 208 call exactly the removed `(address,euint64)` and `(address,address,euint64)` overloads, and event topic layout changes (event-log privacy work CT-C-2 must account for the memo topic and the unindexed amount handle). Upgrade requires replacing them with `externalEuint64`+empty proof via `HandleHelper.toExternal` (new library). |
| `token/ERC7984/ERC7984.sol` | `_update(operator, from, to, amount, memo, bypassRestrictions)`; `_mint/_burn/_transfer/_transferAndCall` gain `operator` and `memo`; `_setOperator` reverts for `holder==operator` or `address(0)` (`ERC7984InvalidOperator`); refunds in `_transferAndCall` use `operator = to` and `bypassRestrictions = true`; `contractURI` removed from base (moved to new `ERC7984ContractURI`); constructor drops `contractURI_`. Encrypted op sequence of `_update` is **unchanged** (diff shows only signature/event changes). | Op sequence identical, so the differential harness target is stable across versions. `GhostPayTestConfidentialToken.sol` constructor and any `_mint` call would need updating. Self-operator revert is a behaviour change for any flow that set holder as own operator. |
| `ERC7984Utils.sol`, `IERC7984Receiver.sol` | Only pragma changes. 0.5.2's ACL check on the receiver's returned `ebool` is already in 0.5.3. | None. |
| `ERC7984ERC20Wrapper.sol` | Emits `Wrap`; strict 1363 recipient decoding (empty or exactly 20 bytes); `bytes12` unwrap metadata; `_unwrap` no longer checks caller authorization itself (moved to public `unwrap`); added overflow warning vs cap hook modules. | Not used by GhostPay today. |
| `ERC7984Hooked`, hook modules | `IERC7984Hooked`, `isModuleManager`, operator passed to hooks, ERC-165 id. | Not used by GhostPay today. |
| `ERC7984Omnibus` | Proof-less handle variants removed; `HandleHelper` pattern instead. | Not used. |
| `ERC7984Rwa`, `IERC7984Rwa` | **Removed** upstream (moved to a Tokeny repo per changeset `happy-peas-wait`). | Not used. |
| New | `utils/Auditor.sol` (wildcard user-decryption delegation for auditors), `utils/HandleHelper.sol`, `ERC7984ContractURI`, `IERC7984Hooked`, `IERC7572`. | `Auditor` is a candidate for a selective-disclosure/compliance viewing role; it is a decryption-delegation primitive, not a payment feature. |

Also: HEAD's devDependency `@fhevm/solidity ^0.13.3` vs GhostPay `0.11.1`. Any move to upstream HEAD is coupled to an fhEVM solidity library upgrade (relayer-sdk, host-contracts and mock-utils pins would also need re-qualification). Security-relevant summary: no changeset at HEAD is labelled a vulnerability fix other than the 0.5.2 items already in 0.5.3 (VestingWallet ACL, receiver ebool ACL). Recommendation: stay on 0.5.3 for the dormant module; track the memo/event and overload removals as a known future migration cost.

## 3. Exact encrypted op sequence at 0.5.3 (for the real-TFHE differential harness)

Source: `/home/user/GhostPay/node_modules/@openzeppelin/confidential-contracts/` (line numbers are those files; `FHESafeMath.sol` is identical upstream).

### FHESafeMath (`utils/FHESafeMath.sol`)
- `tryIncrease(old, delta)` L20-27: if `!isInitialized(old)`: return `(asEbool(true), delta)` (no arithmetic). Else `newValue = add(old, delta)` (wrapping uint64); `success = ge(newValue, old)`; `updated = select(success, newValue, old)`. Ops: add, ge, select.
- `tryDecrease(old, delta)` L34-43: if `!isInitialized(old)`: if `!isInitialized(delta)` return `(asEbool(true), old)`; else return `(eq(delta, 0), asEuint64(0))`. Else `success = ge(old, delta)`; `updated = select(success, sub(old, delta), old)`. Ops: ge, sub, select (sub is computed unconditionally, wraps when old < delta, discarded by select).
- Not used by ERC7984 but present: `tryAdd` L49, `trySub` L66, `saturatingAdd` L80, `saturatingSub` L96 (uses `min` + `sub`).

### ERC7984 `_update(from, to, amount)` (`token/ERC7984/ERC7984.sol` L290-323)
1. L294-297 mint (`from==0`): `(success, ptr) = tryIncrease(_totalSupply, amount)`; `allowThis(ptr)`; `_totalSupply = ptr`.
2. L298-304 otherwise: `(success, ptr) = tryDecrease(_balances[from], amount)`; `allowThis(ptr)`; `allow(ptr, from)`; `_balances[from] = ptr`.
3. L306: `transferred = select(success, amount, asEuint64(0))`.
4. L308-311 burn (`to==0`): `ptr = sub(_totalSupply, transferred)`; `allowThis(ptr)`; `_totalSupply = ptr`.
5. L312-317 otherwise: `ptr = add(_balances[to], transferred)`; `allowThis(ptr)`; `allow(ptr, to)`; `_balances[to] = ptr`. Note: this `add` is the plain, unchecked wrapping add (no overflow guard on the recipient balance; relies on total supply being checked on mint).
6. L319-322: `allow(transferred, from)` if from != 0; `allow(transferred, to)` if to != 0; `allowThis(transferred)`; emit `ConfidentialTransfer(from, to, transferred)`.

Transfer (from, to both nonzero) therefore executes: ge, sub, select (decrease), select (transferred), add. Plus `asEuint64(0)` trivial encrypt. Uninitialised-balance branches replace some of these with trivial encrypts (`asEbool(true)`, `eq(delta,0)`).

### `confidentialTransferFrom` (L127-146)
- External-input variant L127-137: `isOperator(from, msg.sender)` (L133, `holder==spender || block.timestamp <= operators[holder][spender]`, L99-101); `fromExternal(encryptedAmount, inputProof)`; `_transfer` (L243-247, checks nonzero from/to) then `_update`; `allowTransient(transferred, msg.sender)` L135.
- Handle variant L140-146: `require(isAllowed(amount, msg.sender))` L141, then operator check L142, `_transfer`, `allowTransient`. This is the overload GhostPay's router uses (router L201); **removed upstream at HEAD**.

### `_transferAndCall` (L268-284)
`sent = _transfer(from,to,amount)`; `success = ERC7984Utils.checkOnTransferReceived(msg.sender, from, to, sent, data)` (`ERC7984Utils.sol` L24-52: EOA -> `asEbool(true)`; contract -> receiver call, require retval uninitialised or ACL-allowed to receiver); `refund = _update(to, from, select(success, asEuint64(0), sent))` L281; `transferred = sub(sent, refund)` L282; `allowTransient(transferred, msg.sender)`. Ops beyond two `_update`s: select, asEuint64(0), sub.

## 4. Audits and security policy

`SECURITY.md`: disclosure via Immunefi (OpenZeppelin bounty page); patches only for latest minor of a major (table in file lists 5.x/4.9/3.4/2.5, which is inherited OZ-contracts boilerplate and not specific to this library). No audit claims are made by GhostPay about this donor.

`audits/` (6 PDFs, titles read from the PDF cover pages):

| File | Cover title / date | Auditor named on cover |
|---|---|---|
| `2025-05-v0.1.pdf` | "Zama Confidential Fungible Token Audit", May 22, 2025 | OpenZeppelin ("| security" banner) |
| `2025-07-v0.2.pdf` | "Zama Confidential Vesting Wallet and Voting Audit", Aug 12, 2025 | OpenZeppelin |
| `2025-11-v0.3.pdf` | "Zama Confidential Contracts 0.3.0 Release Audit", Nov 25, 2025 | OpenZeppelin |
| `2026-01-v0.3.1.pdf` | "OpenZeppelin Confidential Contracts Vulnerability Fix Review", Jan 7, 2026 (wrapper confidential-supply overflow fix: supply inferred from the wrapper's ERC-20 balance; donations can cause conservative reverts) | OpenZeppelin |
| `2026-03-v0.4.pdf` | "BatcherConfidential and Diff Audit", Mar 20, 2026 | OpenZeppelin |
| `2026-06-v0.5.pdf` | "Confidential Contracts v0.5 Diff Audit", Jun 15, 2026; diff of release-v0.5 head `49e71451` vs release-v0.4 head `c0274695`; 0 critical, 0 high, 5 medium (2 resolved), 6 notes (3 resolved); one critical issue is mentioned in the hook-module narrative (report line ~947, not read in detail) | OpenZeppelin |

Auditor attribution: the covers show an "| security" banner, and the 2026 reports state "Copyright (c) 2026 Zeppelin Group Ltd"; the 2025 PDFs were not read past the cover. Treat the auditor as OpenZeppelin (the vendor itself) for all six; UNVERIFIED whether any is independent of the library authors (these are the vendor's own audit arm, not a third party).

Findings directly relevant to GhostPay (v0.5 audit, text at `/home/user/research/oz-audit05.txt`):
- **M-01** (acknowledged, not resolved): with `@fhevm/solidity` 0.11.1, `FHE.fromExternal(bytes32(0), "")` returns a trivially encrypted zero without proof or ACL, so anyone can invoke self-from transfer entrypoints with a zero amount (full `_update` chain, events). GhostPay router must not treat any call to it as evidence of a non-zero payment; OZ states zero transfers are a feature.
- **M-05** (acknowledged, not resolved): an operator's transient ACL on `transferred` satisfies `requestDiscloseEncryptedAmount`'s `isAllowed` gate, so an operator (the router, via `confidentialTransferFrom`) can make the amount permanently publicly decryptable. Relevant to the router's privacy argument: the router is an operator and receives transient access to every gross amount. GhostPay's router code does not call `requestDiscloseEncryptedAmount` (not verified exhaustively here).
- M-02/M-04 concern `BatcherConfidential`, M-03 `ERC7984Rwa` (removed upstream); not used by GhostPay.

## 5. Extensions useful for payments (status at HEAD)

| Extension | Purpose | Fees? | Status |
|---|---|---|---|
| `ERC7984ERC20Wrapper` | wrap/unwrap ERC-20; ERC-1363 `onTransferReceived`; async unwrap via decryption proof | none | Present; 0.5.x in GhostPay's node_modules; HEAD adds Wrap event, metadata, strict recipient decode; audited in v0.5 diff audit |
| `ERC7984Hooked` + `ERC7984BalanceCapHookModule`, `ERC7984HolderCapHookModule` | pre/post transfer module hooks (ERC-7579 style); modules can enforce encrypted policy | no built-in fee module; a fee would need a custom module (hook modules cannot change the transferred amount, only observe/validate; UNVERIFIED in detail, interface not read in full) | New in 0.5.0; audit flagged hook-module issues; wrapper warns against combining with silently-failing cap modules |
| `ERC7984Freezable`, `ERC7984Restricted` | per-account frozen amount / allow-block lists; skipped when `bypassRestrictions` (refunds) at HEAD | no | Present, admin-style (needs an authorised role); at odds with GhostPay's no-admin immutable contract rule if used on a deployed token |
| `ERC7984ObserverAccess` | grants an observer ACL on each account's transfer amounts | no | Present; a compliance/auditor-view primitive |
| `ERC7984Omnibus` | omnibus accounts with encrypted sub-account sender/recipient emitted in event | no | Present (v0.3.0 header) |
| `ERC7984Votes` | checkpointed confidential voting power | no | Not payment related |
| `Auditor` (new at HEAD) | wildcard user-decryption delegation for auditors | no | Unreleased |
| `BatcherConfidential` | batch swap flow (wrap, route, unwrap) | none | audited in v0.4 diff audit; M-02/M-04 open/partially open |
| `VestingWalletConfidential*` | confidential vesting | no | Not payment related |

No upstream component implements transaction fees, so GhostPay's router-level `FHE.div(t, 400)` fee remains its own code. Note the router divides an encrypted amount by a plaintext constant (`FHE.div` with scalar RHS), which is the only encrypted division the harness must cover; upstream tests do not exercise division.

## 6. Harness-relevant takeaways

1. The ERC7984 arithmetic surface at 0.5.3 is only: `add`, `sub`, `ge` (and `le`, `eq`, `min` in unused helpers), `select`, trivial encrypts (`asEuint64`, `asEbool`), and plain `div` by a constant in GhostPay's router. A real-TFHE differential must model wrapping `add`/`sub` and the `ge`-then-`select` guards exactly as in section 3.
2. The recipient balance `add` at L313 is unchecked; correctness depends on total supply not overflowing (mint uses `tryIncrease`).
3. Upstream's own suite (1476 tests) uses the cleartext mock and includes FHESafeMath edge cases for uninitialised, zero and `2^64-1` inputs (`test/utils/FHESafeMath.test.ts`); those vectors can be reused as differential test vectors.

## 7. Limits of this execution

Shallow clone: no commit history, so HEAD vs the 0.5.3 release tag could not be diffed by commit; comparison was against the installed npm tarball content. Foundry tests, lint and coverage not run. `lib/forge-fhevm` not fetched. No network access beyond git clone and npm registry. Audit PDFs read only at cover level plus the v0.5 and v0.3.1 text extracts.
