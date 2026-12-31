# Privacy Pools V1 integration: design and acceptance checks

Scope: [owner instruction of 2026-12-30](../../ai/OWNER_SCOPE_20261230_PPV1.md). 0xbow Privacy Pools **V1**, Ethereum Sepolia, testnet only, experimental and unaudited. Nothing here is V2.

## Research findings the design rests on (2026-12-30)

- The deployed Sepolia V1 contracts equal `0xbow-io/privacy-pools-core` `6f82c0b7ca0e8cfdbcb693cc15af35a457ab978a` byte for byte: Entrypoint proxy and implementation, the ETH, USDC and USDT pools, both verifiers and both Poseidon libraries. Build: solc 0.8.28, 10000 optimizer runs, `viaIR` false, `cancun`, no CBOR metadata.
- The six circuit artifacts at that commit match the digests pinned in `manifest-data.ts`, and their keys are the ones embedded in the deployed verifiers. `build/<circuit>/groth16_pkey.zkey` upstream is a different development key and must never be used.
- The Entrypoint is a UUPS proxy. One key (an EIP-7702 account) holds both the owner and the ASP postman roles. A proxy code hash does not change on upgrade.
- The website's deployment block 8587019 is wrong for the ETH pool. The Entrypoint was deployed at 8461453.
- The test ASP's `mt-leaves` returns both trees. `aspLeaves` reproduces `Entrypoint.latestRoot()` and `stateTreeLeaves` reproduces the pool's `currentRoot()`.
- Public RPCs cannot reliably serve logs from the deployment block.
- The SDK 1.5.0 bundle inlines GPL-3.0 `snarkjs` and `ffjavascript`, although the package declares Apache-2.0.

## Decisions

| Id | Decision |
|---|---|
| D1 Distribution | The V1 UI exists only in an opt-in local build (`npm run build:privacy-pools -w @ghostpay/web`, `VITE_GHOSTPAY_PRIVACY_POOLS_V1=1`, output `dist-privacypools/`). It is never deployed, uploaded as a CI artifact or released. The `lean` and `full` builds stay free of `@0xbow`, `snarkjs` and the feature. Release gates are extended, never weakened. Publishing it needs an owner licence decision (GPL-3.0). |
| D2 Artifacts | Never committed. A script copies them from the pinned upstream commit into the local build, checking SHA-256. The app checks the digests again against the manifest before any proof. |
| D3 Assets | ETH and the approved Sepolia USDC `0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238`. The USDT pool is not offered. Base Sepolia has no V1 deployment and reports unavailable. |
| D4 Manifest | The Sepolia entry becomes `verified` with code hashes read from two independent RPCs, deployment block 8461453 and the pinned Entrypoint implementation. Before a deposit or a relayed exit the EIP-1967 slot must name that implementation, else fail closed. An upgrade must never block ragequit. |
| D5 Root seed | 32 random bytes from the platform CSPRNG, kept only in the encrypted vault. No new key derivation. A deposit stays disabled until an encrypted backup has been exported and verified by restoring it into a scratch store. |
| D6 ASP and state data | Only `mt-roots`, `mt-leaves` and `events`. Never `deposits-by-label`, which tells the ASP which deposits are the user's. ASP leaves are used only when their lean-IMT root equals `Entrypoint.latestRoot()`. State leaves are used only when their root is the pool's current root or one of its last 64. Anything else fails closed. |
| D7 Relayer | Upstream public testnet relayers, chosen by the user. A long `/request` timeout. A transport failure after sending means the outcome is unknown: no automatic retry. The client caps the relay fee at 100 bps unless the user raises it after seeing the quote. An expired quote is replaced before sending. |
| D8 Note state | A note becomes `exited` or `ragequit` only on chain evidence (nullifier spent or the event), never on a relayer's word. `pending` becomes `confirmed` only when the commitment is in the state tree. Each attempt is journalled in the encrypted vault before it is sent, and reconciled on load. A relayed exit is marked `unsent` until just before its request is posted; a vault lock, an app lock or a revoked direct connection before then cancels it, and reconciliation closes a still-marked attempt as failed. |
| D9 Emergency exit | Ragequit returns the funds to the depositing address. It needs no ASP, no relayer and only the commitment artifacts. The proof is verified locally and the call simulated before signing. |
| D10 Signing | The depositing stealth key is derived just before signing and wiped after. It is never stored or posted to a worker. The review shows exactly the calldata that is signed. ERC-20 approvals are for the exact amount. |
| D11 Proving | A module worker, single threaded (`self.Worker = undefined`), with an `assert` shim, a timeout and termination after each job. No change to the tracked CSP. |
| D12 Disclosure | Before a deposit: vetting fee, minimum, relay fee cap, gas, that the ASP may decline, that one key can upgrade the Entrypoint and set the ASP root, that the ASP and relayer see network metadata, and that the exit is experimental. No anonymity claim. |

## Acceptance checks

1. `lean` and `full` builds contain no V1 code; the release and paused-exclusion verifiers reject a build that does.
2. With the flag off there is no route, control, request or chunk.
3. Unknown chain, unverified manifest, code-hash or implementation mismatch, artifact digest mismatch, ASP root mismatch, unknown state root, excessive fee, expired quote and relayer substitution each refuse before anything is signed or sent.
4. Real circuits: ragequit and withdrawal proofs verify locally, and the deployed verifiers accept them on a Sepolia fork (no public transaction).
5. Encrypted export restores into an empty store; a wrong passphrase or tampered bundle restores nothing.
6. An interrupted deposit, relayed exit or ragequit reconciles from chain evidence after a restart and is never sent twice automatically.
7. Proving works in a built bundle in Chromium, and in Firefox and WebKit where CI provides them, including mobile viewports.
8. Package and web tests, typecheck, lint, i18n, claims wording, secret scan and action pinning pass with unchanged thresholds.

## Out of scope

Privacy Pools V2, partial withdrawals, USDT, mainnet, any new contract, custom cryptography, backend, GhostPay relayer or database, and publishing the V1 bundle.

## Follow-ups found during implementation (2026-12-30)

These are requirements for the web feature, the browser build and the review. They come from the adapter and
deployment-tooling work.

1. The default RPC matters. `ethereum-sepolia-rpc.publicnode.com` prunes old receipts and logs, so recovery of old
   deposits and the log fallback fail there. Use an RPC that serves history or let the user set one, and show a clear
   error when history is missing.
2. The D12 disclosure must also say that the RPC provider can link a deposit to its exit, because status checks query
   nullifier hashes.
3. `.gitignore` needs `dist-privacypools/`. `build:privacy-pools` runs
   `scripts/privacy-pools/stage-artifacts.mjs dist-privacypools` after the Vite build, and the app loads from
   `pp-artifacts/`.
4. The local V1 JavaScript bundle needs a notices file (GPL-3.0, Apache-2.0 and MIT texts), not only the circuit
   folder.
5. `scripts/release/verify-paused-exclusions.mjs` still treats `external-pools-privacypools` and the 0xbow SDK as
   paused. The opt-in build must handle that without weakening the lean or default-build exclusion.
6. The adapter picks a relayer by advertised base fee, not quoted fee. Let the user choose the relayer and show the
   quoted fee before review.
