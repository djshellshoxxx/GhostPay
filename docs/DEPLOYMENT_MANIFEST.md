# Deployment manifest

A deployment manifest is the per-chain record of which GhostPay contracts exist, who receives the fees, and how to recognise the deployed code. The web app, the relayer and the scanner read contract addresses and the fee recipient **only** from it (FEE_SCHEDULE principle 4, ADR-0007). Without a manifest for a chain, the web app disables payment and the relayer refuses the chain.

The web app compiles reviewed deployment manifests into the hashed bundle, verifies a configured release signature, and reads the deployed code and immutables back before enabling payment flows. The relayer and ops monitor now use the same structured signature check before trusting a deployment manifest. No production deployment or release key is configured.

Related: [`deployments/README.md`](../deployments/README.md) (field table, original procedure), [`deployments/schema.json`](../deployments/schema.json), [deployment runbook](operators/deployment-runbook.md), [release and verify](operators/release-and-verify.md), [ADR-0007](adr/ADR-LOG.md), [ADR-0015](adr/ADR-LOG.md).

## 1. Format (implemented)

One JSON file per chain, named `<chainId>.json`, at most 16 KiB (`MAX_MANIFEST_BYTES`). Fields, as accepted by `validateManifest` in `packages/chain-adapters/src/deployments.ts` and described by `deployments/schema.json`:

| Field | Required | Notes |
|---|---|---|
| `chainId` | yes | Must equal the file name and the chain the caller is about to use (`CHAIN_MISMATCH` otherwise). |
| `announcer` | yes | ERC-5564 announcer. Canonical `0x55649E01B5Df198D18D95b5cc5051630cfD45564` unless a documented alternative is used. |
| `router`, `sweepRelayer` | yes | `GhostPayRouter`, `GhostPaySweepRelayer`. `announcer`, `router`, `sweepRelayer` must be pairwise distinct. |
| `feeRecipient` | yes | Router `FEE_RECIPIENT`. Must differ from `router` and `sweepRelayer`. See the recipient requirements in the [deployment runbook](operators/deployment-runbook.md). |
| `feeBps` | yes | Must equal 25 in v1 (the validator rejects anything else). |
| `deployTx.router`, `deployTx.sweepRelayer` | yes | Deployment transaction hashes (bytes32). Format-checked only. |
| `solcVersion` | yes | For example `0.8.28+commit.7893614a`. |
| `commit` | yes | 40-hex git commit the contracts were built from. |
| `bytecodeHashes.router`, `.sweepRelayer` | yes | `keccak256` of the **runtime** bytecode read from the chain. Format-checked only today. |
| `date` | yes | RFC 3339 UTC, must be a real date. |
| `policyImplementation`, `policyFactory`, `policyFeeToken`, `policyFlatFee`, `policyFeeRecipient` | optional, all-or-none | Policy account (experimental, ADR-0014). `policyFlatFee` is a decimal string. When present, `deployTx` and `bytecodeHashes` must carry `policyImplementation` and `policyFactory` too. |
| `signature` | optional in shared schema | Web, relayer, and ops monitor require a compact low-s secp256k1 `r || s` signature (`0x` + 128 hex digits) over `manifestDigest(validatedManifest)`: `keccak256(utf8(STRUCTURED_MANIFEST_SIGNING_DOMAIN + canonicalManifestJson(manifest)))`. The exported domain is `GhostPay/structured-deployment-manifest/v1\n` with one newline byte. Missing keys, unsigned manifests, unprefixed signatures and invalid signatures fail closed. |

Validation order in `loadDeployment`: size cap, JSON parse rejecting `__proto__`-style keys, strict key allowlist, and field checks above. Vite reads `apps/web/deployments/<chainId>.json`, validates filename/chain/schema/signature at build and postbuild, then compiles the raw text and public keys into the bundle. Default services call `loadBundledManifest`; the explicit fetch-based `loadManifest` helper remains for controlled tests and is not used by default runtime flows. Pay, Scan, and Sweep then call the chain adapter's on-chain readback gate. The relayer loads files from `DEPLOYMENTS_DIR`.

Two things the format does **not** give you today:

- `bytecodeHashes` are not comparable across chains. `GhostPayRouter` stores `ANNOUNCER` and `FEE_RECIPIENT` as immutables, and `GhostPaySweepRelayer` (OpenZeppelin `EIP712`) caches its address and domain separator as immutables, so runtime code differs per deployment even from identical source. Comparing a hash therefore needs either the exact constructor arguments and deployment address, or an immutable-aware comparison. No tool in this repository does that yet.
- A compromised host can still replace the whole web bundle; compare the release hash out of band and use the signed release process.

## 2. Current trust status (honest)

| Property | State |
|---|---|
| Manifest signature verified | **Yes when configured.** Web build/runtime, relayer startup, and ops monitor use `verifyObjectManifestSignature` over `manifestDigest`; with no release key, deployment manifests are refused. |
| Manifest compared with chain | **Yes.** The web flow verifies runtime code hashes and router `FEE_RECIPIENT()`, `FEE_BPS()`, and `ANNOUNCER()` through the configured RPC; an optional second RPC must agree when supplied. |
| Manifest part of hashed release bundle | **Yes.** Vite compiles validated raw manifest text and release public keys into the JS bundle. |
| `preview == calldata` checks | Compare against a manifest that has passed release-signature validation and on-chain readback before payment is enabled. |
| Real manifests | None exist. `deployments/31337.json` is an unsigned local anvil devnet record, not a deployment of record. |

No real manifests or release keys exist yet. The release authenticity gate is implemented, but deployment and hosting remain gated ([ADR-0015](adr/ADR-LOG.md)).

## 3. Web trust design

### 3.1 Manifests compiled into the hashed bundle

- Reviewed manifests live in `apps/web/deployments/<chainId>.json` and are imported at build time into the JavaScript bundle. The bundle hash published in `SHA256SUMS` therefore covers router and fee-recipient addresses.
- The default app path does not fetch manifests at runtime. The manual/test fetch helper is separate and cannot supply the default service's deployment data.
- A manifest change is a code change: pull request, review, new release hash.

### 3.2 On-chain read-back before payment is enabled

Before enabling payment on a chain, using the user's RPC (ideally two independent providers through the existing `requestWithFallbackCheck`), the app checks and fails closed on any mismatch:

1. `eth_getCode(router)` and `eth_getCode(sweepRelayer)` hash to the expected manifest code hashes.
2. `router.FEE_RECIPIENT()` equals `feeRecipient`; `router.FEE_BPS()` equals 25; `router.ANNOUNCER()` equals `announcer`.
3. The fee recipient and contract addresses used in transaction review are taken from the verified deployment result.

### 3.3 Detached signature over the manifest

- The web release key signs the exact 32-byte `manifestDigest(validatedManifest)` output: `keccak256(utf8(STRUCTURED_MANIFEST_SIGNING_DOMAIN + canonicalManifestJson(manifest)))`. The exact exported domain is `GhostPay/structured-deployment-manifest/v1\n` with one U+000A newline byte. `canonicalManifestJson` still sorts object keys, uses compact JSON, and omits `signature`. The signature is 64-byte compact low-s secp256k1 `r || s` encoded as `0x` + 128 hex digits.
- `verifyTextManifestSignature` remains an explicitly named legacy raw-text API for compatibility tests and downstream callers. Production web, relayer, and ops monitor paths do not accept that format; existing manifests signed with it must be re-signed using `manifestDigest` before deployment. Use the [offline testnet helper](#offline-testnet-signing) for the structured format only.
- The verifying public key is obtained **out of band** (published fingerprint, signed tag) and compiled into the bundle, so a host cannot substitute both manifest and key.
- No key is currently configured. Builds with no manifest remain valid, but any deployment JSON requires a configured public key and valid signature.

Structured signatures made over the old unprefixed canonical JSON must be signed
again using the updated `manifestDigest` helper before use. They are not accepted
by a migration fallback. This signing-byte change does not select a production
key, change the canonical JSON/schema, or change the separate legacy text API.

### 3.4 Release linkage

`release-manifest.json` (produced by `scripts/gen-release-manifest.mjs`, see [release and verify](operators/release-and-verify.md)) lists the web bundle hashes together with the compiled-in chain ids and addresses, so a user comparing hashes from a separate machine is also comparing the router and recipient.

## 4. Producing a manifest

Step by step in the [deployment runbook](operators/deployment-runbook.md). Summary of the manual flow that exists today:

1. Deploy with `forge script script/Deploy.s.sol --broadcast` (hardware wallet or keystore, never a raw key on a shared machine).
2. Read back `FEE_RECIPIENT`, `FEE_BPS`, `ANNOUNCER` and the runtime code hash (`cast codehash`) from the chain; verify sources on the explorer.
3. `scripts/testnet/make-manifest.mjs` writes the unsigned `deployments/<chainId>.json`. Review every address, amount, deployment transaction and runtime hash against independent evidence.
4. Use the [offline signing procedure](#offline-testnet-signing) on a private copy of the reviewed manifest. Keep the approved public key pinned separately. The legacy `manifestSigningBytes` scheme produces a different signature.
5. After independent verification, explicitly stage the same signed file in both `deployments/<chainId>.json` and `apps/web/deployments/<chainId>.json`. Check that both files exist, are nonempty and match byte for byte. An empty web deployment directory passes validation without testing a manifest.
6. Run `GHOSTPAY_RELEASE_PUBKEYS=<compressed-hex-key> npm run validate:deployments -w @ghostpay/web` with the independently approved key. Configure the same comma-separated public-key allowlist for the relayer and ops monitor. Vite build and postbuild repeat validation. Review both copies, the build inputs and the signer identity with someone other than the deployer.

### Offline testnet signing

This helper is for a human operator on a trusted offline machine. It requires an enabled testnet in the client chain table, the canonical announcer and a valid unsigned manifest whose filename matches its chain ID. It never deploys, selects a trusted key or adds a manifest to the web build. The release decision remains separate.

Build `@ghostpay/chain-adapters` from the reviewed checkout with the pinned dependencies. Keep the unsigned original and work on a separate copy in a private directory. For example, with a reviewed Base Sepolia manifest and an approved offline signer, run these commands from the repository root.

```sh
npm run build -w packages/chain-adapters
node scripts/testnet/sign-manifest.mjs /private/review/84532.json --digest
```

Compare the displayed digest against an independent calculation. Have the signer sign those 32 bytes directly, without a wallet message prefix or additional hashing. Supply the public signature and approved public key. The helper accepts compact low-s signatures with an optional recovery byte and compressed or uncompressed public keys.

```sh
node scripts/testnet/sign-manifest.mjs /private/review/84532.json \
  --signature "$PUBLIC_SIGNATURE" --public-key "$APPROVED_PUBLIC_KEY"
```

Where the operator has approved local file signing, supply only `--key-file /private/keys/release.hex` on a POSIX system. The file must contain a 32-byte hexadecimal key with owner-only access (mode 0600). The helper also accepts a single key through `GHOSTPAY_MANIFEST_SIGNING_KEY` from an isolated process. Prefer an external signer. Keep secrets out of command arguments, history, repositories, logs and connected build machines. Clear that environment variable before using another mode. Published test keys are refused.

A file named `.<chainId>.json.signing` in the working directory blocks another signer using this tool. If a previous process was interrupted, preserve the pending file and the unsigned original for review. Avoid any other concurrent edits. After an interrupted command or a lost receipt, verify the current file against the approved public key before deciding whether any further action is needed.

The helper verifies the exact output using the application's structured verifier before replacing the working copy. It prints the digest and compressed public key. Verify that key against the approved out-of-band fingerprint before transferring the signed manifest. Only the reviewed signed file belongs in both deployment directories. A valid signature alone cannot establish chain state or authorize release.

## 5. Migrating to a new router

Routers are immutable; a defect, a blacklisted recipient or a recipient that cannot receive ETH means deploying a replacement. Procedure in the runbook; manifest-wise:

- Publish a new manifest for the same chain with the new `router` (and `feeRecipient`); keep the old one in git history.
- A "deprecated router" marker so clients can warn on old links is **not built** (suggested by contracts review M-01). Invoice links contain no router address, so old invoices follow the manifest the app ships with.
- Release a new signed build; users on an old build keep paying the old router until they update.

## 6. Open items

- Generate and publish the release key fingerprint out of band; keep its private key offline.
- Obtain independent operator approval of the offline signing procedure and the release key ceremony.
- Immutable-aware bytecode comparison tool.
- A CI job that validates the root `deployments/*.json` files on every pull request.
