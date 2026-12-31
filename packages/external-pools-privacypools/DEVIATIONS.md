# Deviations and open points (@ghostpay/external-pools-privacypools)

Spec: `external-pools.md` section 6.3. Design: [privacy-pools-v1](../../docs/qualification/privacy-pools-v1/DESIGN.md). Date 2026-12-30.

## Trust and limits

1. **Third-party deployment.** The Sepolia Entrypoint is an upgradeable proxy and one key holds both the owner and the ASP postman roles (design research, 2026-12-30). It can upgrade the logic, change fees, wind a pool down and set the association root. An upgrade blocks deposits and relayed exits here until the pin is reviewed; ragequit stays available.
2. **ASP.** `OxbowAsp` reads a third-party service whose API has no stability promise: unknown fields fail closed. Its association set is checked against the on-chain root, its state leaves against the pool's roots. Review statuses cannot be checked.
3. **RPC linkage.** Spent state is read per nullifier hash (`noteEvidence`, `reconcile`, exit confirmation, recovery, ragequit preflight), which lets the RPC provider link a note to its exit. Not mitigated.
4. **Recovery without logs depends on the ASP.** It needs the whole deposit list (with amounts) and state leaves (from the ASP, or a full log scan). Without the list, old receipts or logs must be available from the RPC. It searches all labels of a pool per deposit and refuses a pool with more than 2^20 deposits. It stops after five unused indexes.
5. `recoverNotes` of `@ghostpay/external-pools` stores nothing from an adapter that throws and dedupes by note id only. The session facade does not use it: it merges by commitment.
6. **Live relayer.** `/relayer/details` answered for both listed relayers on 2026-12-30. No withdrawal was ever sent to one; `/relayer/request` behaviour is taken from the upstream source and the in-test stand-in.
7. **Audit scope.** Reports exist upstream; findings were not reviewed against the deployed revision. GhostPay has not audited the contracts, circuits or SDK.
8. **Licence.** `@0xbow/privacy-pools-core-sdk` 1.5.0 declares Apache-2.0 but its bundle contains GPL-3.0 `snarkjs` and `ffjavascript`. The repository is `UNLICENSED`. OWNER DECISION, not resolved here. The SDK is imported only dynamically, from the `./sdk-crypto` entry. `maci-crypto@2.5.0` has no `license` field.
9. ERC-20 deposit, approval cleanup and USDC exits are tested with fakes and the viem encoders; the anvil test covers the native pool only.

## Not implemented

10. Direct `pool.withdraw` for a pool the Entrypoint has removed: only ragequit works then.
11. Relayer choice compares the advertised base fee, not the quoted fee. The quoted fee is still capped.
12. EP-4337/7702 sponsored deposit (spec Q4): only direct deposits from `S1`.
13. Partial withdrawals (non-goal G1). Recovery would call a note partially withdrawn by another tool `ragequit`.
14. Browser bundling (assert shim, proving worker, artifact provider) belongs to the application.

## Differences from the spec

15. A note is `exited` only on chain evidence; a relayer's success alone gives `exiting`.
16. Proofs may use any of the pool's last 64 state roots, as the contract does, not only the current one.
17. Cached proof inputs (EP-VAULT-5) still need the chain: their roots are compared with it.
18. The client caps the relay fee at 100 bps by default, below the pool maximum.
19. No Entrypoint `deposit` retry loop beyond `maxProbes` (default 3, option `startIndex`): the spec's "retry up to 3" is `maxProbes`; callers that already hold notes pass `startIndex`.
20. The proof withdraws the whole note and the change note has value 0.
21. `stateTreeDepth` and `ASPTreeDepth` public signals are the true lean-IMT depth (`ceil(log2 n)`), not the SDK's 32-padded sibling count. The circuit only requires `<= 32` and the contract only checks `<= MAX_TREE_DEPTH`.
22. EP-PP-2 specifies `Entrypoint.usedPrecommitments`; implemented as such.

## Corrections found while building (also in code comments)

23. `LeafInserted._index` is the tree size after insertion (first leaf = 1).
24. The SDK's `Commitment.nullifierHash` field is the precommitment, not the circuit's `Poseidon(nullifier)`.
25. The relayer quote lasts 60 s in code (its README says 20 s); the quote body needs `extraGas`.
26. Solidity proof encoding swaps the G2 coordinates of `pB` (`formatProof`, as the SDK does).

## Dependencies and tests

27. The SDK package pins `viem 2.22.14`. The root `package.json` `overrides` maps it to the workspace `viem` (owner-approved, 2026-10-28; fixes `npm sbom` and `npm audit` failures). Only `snarkjs`, `dotenv` and `@zk-kit/*` stay nested under the SDK.
28. `@scure/bip39` 1.6.0 and `@zk-kit/poseidon-cipher` 0.3.2 are direct dependencies because the glue imports them.
29. No file is excluded from coverage and thresholds are unchanged. Tests that need circuit artifacts or the upstream contract build skip unless the environment variables in the README are set; `sdk-crypto.mock.test.ts` covers the glue without them.
30. `scripts/integration/external-fixtures.pins.json` still builds upstream `d494b63`; the Sepolia bytecode matches `6f82c0b`. The anvil test passed with both on 2026-12-30.

## Session facade

31. A note recovered or reconciled without its receipt has `noteId = computeNoteId(route, chain, precommitment, 0)`, `depositBlock = 0` and the ASP list's transaction hash (a hint). The same deposit can therefore carry different ids in different vaults.
32. Locks are per vault instance. **Two tabs or processes on one vault storage are not excluded** and could both send; the application must prevent that.
33. `abandon` forgets an attempt, it cancels nothing. An abandoned or reverted deposit index is reused only by the same address, or when the sender reported that nothing was sent (`TxNotSentError`); another address takes the next one, so the two do not publish the same precommitment. If the old transaction is then mined, `recover` finds it. After five such indexes in a row another address is refused, because recovery stops there. This rests on the attempt journal: a vault restored from a backup older than the attempt does not know of it, and the RPC provider may have seen the calldata of a transaction that was simulated and never sent.
34. A verified backup is required once per root seed. A later backup is not forced; signer references added after it are not in it.
35. A restore cut short by the process dying leaves records without a header. Clear that store before restoring again.
36. The `ragequit` receipt is taken from the caller's sender; only the pool's own event with the note's label moves the note. Otherwise `reconcile` decides.
37. The backup file is format 2: the vault bundle sealed in records of 256 KiB, because the shared `Vault` cannot read back a record of several MiB. Files of format 1, which only unreleased builds wrote, are refused. A vault too large for the 16 MiB file limit (about 4 MiB of records) cannot be exported (`NOT_SUPPORTED`).
38. **The vault at rest** still names its records by unsalted SHA-256 of depositing addresses and note ids, so whoever reads the browser storage can match them against the public deposit list. Only the backup file hides them. The naming is in `Vault` of `@ghostpay/external-pools`.
39. A relayed exit is journalled as `unsent`, and the mark is removed before its request is posted. `reconcile` closes an attempt that still has the mark as `failed` without chain evidence, unless that exit is still running on the same vault. If the vault is locked while the mark is being removed, nothing is posted but the attempt stays open until abandoned. A deposit or ragequit stopped by a lock stays open as before.
40. `@0xbow/privacy-pools-core-sdk` 1.5.0 carries its own copy of `ws` inside its Node build (`dist/node/index-BtC_fNPW.js`). That copy is `ws` 8.17.1, the version `ethers` 6.13.5 (also bundled) pins, so it lacks every `ws` security fix released since, several of them rated high (GHSA-rx28-c24h-x234 among them). Neither the root override nor `npm audit` reaches it. The browser build resolves to `dist/esm/`, which has no copy. In Node only tests and the fork harness load the SDK; GhostPay uses its key, commitment and proof functions and calls no WebSocket transport.
