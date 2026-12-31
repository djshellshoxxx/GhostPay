# Privacy Pools V1 on Sepolia: where the contracts and circuit files come from

Testnet only, experimental and unaudited. This is about the upstream 0xbow contracts and circuit files that GhostPay would talk to. It is not a GhostPay deployment.

Scope and decisions: [DESIGN.md](DESIGN.md). Licence side: [LICENCES.md](LICENCES.md).

## Result

On 2026-12-30 the read-only check ran 117 checks with 0 failures at finalized block `12441184` (`0x53649a12d8fe31ecc21cb23ad650deb5a7c785b1e7ee3e05991b117cd4e52712`), on `ethereum-sepolia-rpc.publicnode.com` and `sepolia.drpc.org`. The full output is in [evidence-sepolia-2026-12-30.json](evidence-sepolia-2026-12-30.json).

The deployed contracts equal [`0xbow-io/privacy-pools-core`](https://github.com/0xbow-io/privacy-pools-core) at `6f82c0b7ca0e8cfdbcb693cc15af35a457ab978a` byte for byte.

## Contracts

| Contract | Address | Created in block |
| --- | --- | --- |
| Entrypoint proxy (`ERC1967Proxy`) | `0x34A2068192b1297f2a7f85D7D8CdE66F8F0921cB` | 8461453 |
| Entrypoint implementation | `0x457F219308Fd4f06ffb39dc7B532a51B1580F58b` | |
| ETH pool | `0x644d5A2554d36e27509254F32ccfeBe8cd58861f` | 8461454 |
| USDC pool | `0x0b062Fe33c4f1592D8EA63f9a0177FcA44374C0f` | 8587064 |
| USDT pool (not offered) | `0x6709277E170DEe3E54101cDb73a450E392ADfF54` | 8587114 |
| Withdrawal verifier | `0x822f33Ed5Ac1d33ceed4EEC60A99b06e5053A00a` | |
| Commitment (ragequit) verifier | `0xb4b9cE9aEbD6A2C82A7ba5B64E33Cc7Fb6eC1b60` | |
| `PoseidonT3` library | `0x8ffdA7Ed8B4aD98C2C34f54B76821711F4a6f2C5` | |
| `PoseidonT4` library | `0xe393dd7287Db9982e6f845824854Baf8b8e823AF` | |

Code hashes are in the evidence file and in [`sepolia-pins.mjs`](../../../scripts/privacy-pools/sepolia-pins.mjs).

Start log scans at block `8461453`. The upstream website uses `8587019` for every pool, which is wrong for the ETH pool: it was created at `8461454` and already held deposits before that block.

## Asset settings

| Pool | Minimum deposit | Vetting fee | Relay fee cap on chain |
| --- | --- | --- | --- |
| ETH | 0.001 ETH | 1% | 1% |
| USDC | 10 USDC | 1% | 30% |
| USDT | 10 USDT | 1% | 30% |

The ERC-20 cap was raised to 30% at blocks 8719755 and 8719756. The app has to enforce its own relay fee cap and show it (design D7).

## One key controls the Entrypoint

The Entrypoint is a UUPS proxy. `OWNER_ROLE` and `ASP_POSTMAN` are both held by one account, `0x696FE46495688fC9e99BAd2dAF2133B33de364eA`, which also deployed the contracts. It is an EIP-7702 delegated EOA (code `0xef0100` followed by `63c0c19a282a1b52b07dd5a65b58948a07dae32b`). We found no multisig and no timelock. `OWNER_ROLE` administers every role, including the default admin role, which the log history below shows was never granted.

That single key can upgrade the Entrypoint, register or remove pools, change minimums and fees, wind a pool down, and set the ASP root that relayed exits are checked against.

What follows for GhostPay:

- The proxy code hash does not change on upgrade. Read the EIP-1967 slot before a deposit or a relayed exit and stop if it names another implementation (D4).
- Approve exact ERC-20 amounts only (D10).
- Tell the user before they deposit (D12).
- Ragequit lives in the pool contracts, which are not proxies, and does not call the Entrypoint. An upgrade cannot block it.

## Method

### 1. Byte-for-byte build comparison

Compiler `0.8.28+commit.7893614a`, 10000 optimizer runs, `viaIR` off, EVM version `cancun`, no CBOR metadata. Dependencies are OpenZeppelin `contracts` 5.1.0 and `contracts-upgradeable` 5.0.2, `@zk-kit/lean-imt.sol` 2.0.0 and `poseidon-solidity` 0.0.5, whose sha512 integrity values equal the upstream `yarn.lock`. Immutables, library link slots and a library's own address are masked and checked separately.

Build the pinned commit in an empty directory (Foundry 1.8.5; `UPSTREAM` is your checkout of the upstream repository):

```bash
clear
mkdir -p build/packages/contracts && cd build
cp -r "$UPSTREAM"/packages/contracts/{src,foundry.toml,remappings.txt} packages/contracts/
echo '{"private":true}' > package.json
npm install --ignore-scripts --legacy-peer-deps @openzeppelin/contracts@5.1.0 @openzeppelin/contracts-upgradeable@5.0.2 @zk-kit/lean-imt.sol@2.0.0 poseidon-solidity@0.0.5
ln -s ../../node_modules packages/contracts/node_modules
# Forge 1.8.5 mangles a remapping target that ends in ".sol", so go through a link.
ln -s lean-imt.sol node_modules/@zk-kit/leanimtdir
sed -i 's#@zk-kit/lean-imt.sol$#@zk-kit/leanimtdir/#' packages/contracts/remappings.txt
cd packages/contracts
forge build --evm-version cancun src node_modules/@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol
```

Sourcify reports a runtime match for the proxy and the three pools. It has no entry for the implementation, verifiers or libraries, so those rest on the local build.

### 2. Run the check

Stage the circuit files, then compare the chain with the pins, the files and the build (run from the GhostPay repository root after `npm ci`; `FORGE_OUT` is `build/packages/contracts/out`):

```bash
clear
node scripts/privacy-pools/stage-artifacts.mjs /tmp/pp-v1 --from "$UPSTREAM"
node scripts/privacy-pools/verify-sepolia-deployment.mjs --artifacts /tmp/pp-v1/pp-artifacts --forge-out "$FORGE_OUT" --out evidence.json
```

It only reads (`eth_chainId`, `eth_getBlockByNumber`, `eth_getCode`, `eth_getStorageAt`, `eth_call`). Set `PP_SEPOLIA_RPC_A` and `PP_SEPOLIA_RPC_B` to use other nodes; only their host names are printed or recorded. Exit code 0 means everything matched, 1 means a mismatch, 2 means nothing could be verified. It checks, on both nodes at the same finalized block:

- code hashes of the proxy, implementation, verifiers, libraries, pools and tokens
- the EIP-1967 implementation slot, and that the admin slot is empty
- each pool's Entrypoint, asset, scope (also recomputed) and verifiers, and that it is not wound down
- the Entrypoint's `scopeToPool` and `assetConfig` for each asset, and a non-zero ASP root
- that the pinned account still holds both roles
- the six file digests against `manifest-data.ts`, and that every element of both verification keys is a constant in the matching verifier
- the byte comparison above

### 3. Circuit files

The six files at the pinned commit match the SHA-256 digests in [`manifest-data.ts`](../../../packages/external-pools/src/manifest-data.ts). The keys come from `packages/circuits/trusted-setup/final-keys`. The `groth16_pkey.zkey` files under `packages/circuits/build` are different development keys and must not be used.

A separate one-off run on 2026-12-30 made real commitment and withdrawal proofs with these files. Each verified locally, and both deployed verifiers accepted it through `eth_call` on both nodes and rejected a changed public signal. That run is not part of the script or the evidence file.

## History read during research

From a log read on 2026-12-30 covering blocks 8461453 to 12441013: one `Upgraded` event (the initial one), two role grants at set-up and no revocations, three pools registered, two configuration updates, no removals or wind-downs. Public RPCs serve logs poorly: one provider returned every range, a second agreed on the 68 of 80 ranges it could still serve. The check script does not repeat this.

## Not verified

- The trusted setup ceremony, and whether the `.wasm` files rebuild from the circom sources.
- No transaction was sent. Deposit, withdraw, ragequit and relay were not exercised on Sepolia.
- The contract that the admin account delegates to.
- Who can mint the test USDT, and what the test USDC issuer can do (it is an upgradeable proxy with a pause).
- Behaviour of the test ASP and relayers.
