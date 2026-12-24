# Deployment manifests

One JSON file per chain, named `<chainId>.json` (for example `84532.json`), validated against
[`schema.json`](./schema.json). **This directory contains no deployment of record yet** (the only file, `31337.json`, is an unsigned local anvil record). A manifest is
written only after a real, verified deployment and is the single source of truth the UI, relayer and
scanner read for contract addresses and the fee recipient. The fee recipient is never hard-coded in
source (see `docs/FEE_SCHEDULE.md`).

## Fields

| Field | Type | Meaning |
|---|---|---|
| `chainId` | integer | EIP-155 chain id; must equal the file name and `block.chainid` at deployment. |
| `announcer` | address | ERC-5564 announcer the router announces through (canonical `0x55649E01B5Df198D18D95b5cc5051630cfD45564` unless the chain uses a documented alternative). |
| `router` | address | `GhostPayRouter`. |
| `sweepRelayer` | address | `GhostPaySweepRelayer`. |
| `feeRecipient` | address | Router `FEE_RECIPIENT` (immutable). Must be a hardware wallet or multisig. |
| `feeBps` | integer | Router `FEE_BPS` (25 in v1). Cross-checked against the on-chain constant. |
| `deployTx` | object | `{ "router": <tx hash>, "sweepRelayer": <tx hash> }` deployment transaction hashes. |
| `solcVersion` | string | Exact compiler, e.g. `0.8.28+commit.7893614a`. |
| `commit` | string | 40-hex git commit the contracts were built from. |
| `bytecodeHashes` | object | `{ "router": <bytes32>, "sweepRelayer": <bytes32> }`: `keccak256` of the **deployed (runtime) bytecode** read from the chain (`cast codehash`). |
| `policyImplementation`, `policyFactory`, `policyFeeToken`, `policyFlatFee`, `policyFeeRecipient` | address / decimal string, optional | Policy-guarded account (scheme `0x47500002`, `docs/CONTRACTS_SPEC.md` section 4), written by `forge script script/DeployPolicy.s.sol`. All five are required together once `policyFactory` is present. `policyFlatFee` is a decimal string in `policyFeeToken` base units (F-SECURE; may exceed 2^53). `deployTx` and `bytecodeHashes` may carry matching optional `policyImplementation` / `policyFactory` entries. Manifests without these fields stay valid. |
| `date` | string | RFC 3339 UTC deployment timestamp. |
| `signature` | string, optional in the shared schema | Compact low-s secp256k1 `r || s` signature (`0x` + 128 hex digits) over `manifestDigest(validatedManifest)`, i.e. `keccak256(utf8(STRUCTURED_MANIFEST_SIGNING_DOMAIN + canonicalManifestJson(manifest)))`. The exported domain is `GhostPay/structured-deployment-manifest/v1\n` with one newline byte. Required for any web deployment file because builds fail closed without configured release keys and a valid signature. |

## Procedure

1. Run `packages/contracts/scripts/pre-deploy-check.sh router|policy` with the intended environment (prints the effective
   configuration, never broadcasts). Then run `forge script script/Deploy.s.sol --rpc-url <rpc> --broadcast --account <keystore|--ledger>` with
   `FEE_RECIPIENT` set (and `ALLOWED_CHAIN_IDS` for any non-testnet chain). The canonical announcer is mandatory unless
   `ALLOW_CUSTOM_ANNOUNCER=1`; `DeployPolicy.s.sol` additionally needs `FEE_TOKEN`, `FLAT_FEE` and `MAX_FLAT_FEE`. Chain id 31337 needs `ALLOW_LOCAL=1`.
2. The scripts already read back every immutable; additionally verify the sources on the block explorer and read back `FEE_RECIPIENT`, `FEE_BPS`, `ANNOUNCER` and the
   runtime code hashes from the chain.

### Owner steps: write, sign and stage the manifest

Testnets only. Run from the repository root after `npm ci --ignore-scripts && npm run build:libs`. The example chain is
Base Sepolia (`84532`).

3. Write the unsigned manifest. `scripts/testnet/deploy.sh <network> broadcast` already does this; otherwise:

   ```bash
   node scripts/testnet/make-manifest.mjs --rpc <rpc-url>
   ```

   Compare every field of `deployments/84532.json` with the broadcast output, the block explorer and a second RPC
   provider. The signature vouches for exactly these values.

4. Create the release key once, on the machine that will sign (offline if you can). Use it for manifests only, never as
   the deployer, fee recipient or a wallet key. Back up the keystore file and its password. That machine needs Foundry's
   `cast` and this repository installed and built, so set both up before taking it offline.

   ```bash
   cast wallet new ghostpay-release
   ```

   This writes a password-encrypted keystore to `~/.foundry/keystores/ghostpay-release`.

5. Sign on that machine, with the reviewed unsigned manifest copied to it:

   ```bash
   m=deployments/84532.json
   digest=$(node scripts/testnet/sign-manifest.mjs "$m" --digest)
   sig=$(cast wallet sign --no-hash --account ghostpay-release "$digest")
   pub=$(cast wallet public-key --account ghostpay-release)
   node scripts/testnet/sign-manifest.mjs "$m" --signature "$sig" --public-key "$pub"
   ```

   The last command checks the signature with the verification function the app uses, writes it into the manifest and
   prints the compressed public key (66 hex digits). Record that key and publish it somewhere outside this repository.
   Bring only the signed manifest back.

   Another signer works too. It must sign the 32-byte digest itself (no `personal_sign` or EIP-191 prefix) and return a
   low-s signature (64 bytes, or 65 with a recovery byte). Pass its public key, compressed or uncompressed.

   With a raw key (32 bytes of hex) instead of a keystore, put it in a file only you can read, or in the
   `GHOSTPAY_MANIFEST_SIGNING_KEY` environment variable. Never put it on a command line.

   Create the key file once and back it up: a lost key cannot be recovered. `noclobber` makes the first command below
   fail if the file already exists, so running it again keeps the old key.

   ```bash
   (umask 077; set -o noclobber; openssl rand -hex 32 > ~/ghostpay-release.key)
   node scripts/testnet/sign-manifest.mjs deployments/84532.json --key-file ~/ghostpay-release.key
   ```

6. Set the repository variable (public key only), then stage and validate the signed copy:

   ```bash
   gh variable set GHOSTPAY_RELEASE_PUBKEYS --body <compressed-public-key>
   cp deployments/84532.json apps/web/deployments/84532.json
   GHOSTPAY_RELEASE_PUBKEYS=<compressed-public-key> npm run validate:deployments -w @ghostpay/web
   ```

7. Commit both copies in a pull request reviewed by someone other than the deployer. Known gap: `ci.yml`,
   `hosting-kit.yml` and `release.yml` do not pass `GHOSTPAY_RELEASE_PUBKEYS` to the web build, so their builds fail on a
   commit that contains a manifest until the workflows are changed. The Pages build also needs a serving origin
   ([owner checklist](../docs/pages/README.md#owner-checklist)).

Structured signatures over the old unprefixed canonical JSON must be signed again
with the updated `manifestDigest`; there is no migration fallback. This does not
change canonical JSON, the schema, the separate legacy text API, or selection of
the approved offline production key.

## Example (shape only, placeholder values)

```json
{
  "chainId": 84532,
  "announcer": "0x55649E01B5Df198D18D95b5cc5051630cfD45564",
  "router": "0x0000000000000000000000000000000000000001",
  "sweepRelayer": "0x0000000000000000000000000000000000000002",
  "feeRecipient": "0x0000000000000000000000000000000000000003",
  "feeBps": 25,
  "deployTx": {
    "router": "0x0000000000000000000000000000000000000000000000000000000000000001",
    "sweepRelayer": "0x0000000000000000000000000000000000000000000000000000000000000002"
  },
  "solcVersion": "0.8.28+commit.7893614a",
  "commit": "0000000000000000000000000000000000000000",
  "bytecodeHashes": {
    "router": "0x0000000000000000000000000000000000000000000000000000000000000003",
    "sweepRelayer": "0x0000000000000000000000000000000000000000000000000000000000000004"
  },
  "date": "2026-01-01T00:00:00Z"
}
```

The example is documentation, not a deployment; never copy these values.
