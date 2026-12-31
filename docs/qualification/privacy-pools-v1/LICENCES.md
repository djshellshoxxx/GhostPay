# Privacy Pools V1: licences

Checked 2026-12-30. These are engineering readings of licence files, package metadata and built output, not legal advice.

**Short version:** the V1 build can be made and run locally. It cannot be published as things stand, because the SDK bundles GPL-3.0 code and GhostPay is `UNLICENSED`. Publishing needs an owner decision.

## What is involved

| Component | Licence | Would a V1 build ship it? | Note |
| --- | --- | --- | --- |
| `@0xbow/privacy-pools-core-sdk` 1.5.0, its own code | Apache-2.0 (`package.json` only) | yes | The npm tarball has no `LICENSE` or `NOTICE` file, so a distributor has to supply the text. |
| `snarkjs` 0.7.5, inlined in the SDK `dist` | GPL-3.0 | yes, whenever the SDK is imported | Blocks publishing. |
| `ffjavascript` with `wasmsnark`, `wasmcurves` and `wasmbuilder` code, inlined | GPL-3.0 | yes | Blocks publishing. |
| `fastfile`, `r1csfile`, `@iden3/binfileutils`, `@iden3/bigarray` | GPL-3.0 (lockfile) | partly | Covered by the same block. Which of them reach the browser bundle was not fully settled. |
| `circom_runtime` 0.1.28 | Apache-2.0 | yes | Notice only. |
| `maci-crypto` 2.5.0, `@zk-kit/*`, `ethers` 6.13.5 and other inlined MIT code; viem and noble | MIT (`tslib` 0BSD, `ieee754` BSD-3-Clause) | yes | Keep the copyright and permission notices. |
| Circuit files `commitment` and `withdraw` (`.wasm`, `.zkey`, `.vkey`) | No separate statement. The upstream repo is Apache-2.0; the circuits include `circomlib` 2.0.5, which is GPL-3.0. | never committed or published | Status of the compiled output is unverified. |
| `WithdrawalVerifier.sol`, `CommitmentVerifier.sol` | GPL-3.0 (file headers) | no | Not vendored. Upstream deployed them already; our anvil test compiles them outside the repo. |
| `privacy-pools-core` interfaces (source of GhostPay's `abi.ts`) | Apache-2.0 (file headers) | yes, as transcribed signatures | The repo also has an AGPL-3.0 file (`ICreateX.sol`). Nothing is taken from it. |
| `privacy-pools-website` | CC BY-NC 4.0 | no | Read for protocol facts only. No code or text copied. |

## Blockers to publishing

1. **GPL code in the SDK.** Any published build that imports the SDK entry (Pages, a release tarball, a CI artifact) conveys GPL-3.0 `snarkjs` and `ffjavascript`. The SDK's Apache-2.0 label does not cover the inlined code. The bundle itself still carries the GPL headers, so you can check this in `node_modules/@0xbow/privacy-pools-core-sdk/dist/esm/`.
2. **Tree-shaking does not help.** A scratch Vite build that imported only the hashing and derivation exports still contained `ffjavascript` fragments.
3. **Minification strips the licence headers.** Even with a licence decision, a notices file and a source offer have to be added by hand or by script. The staged circuit folder gets a `NOTICES.txt`, and the local build writes `THIRD_PARTY_LICENSES.txt` with the licence text of every package the SDK can pull in. Neither is a source offer.
4. **Proving needs `snarkjs`.** Withdrawal and ragequit proofs and their local verification all call it. The approved upstream stack has no prover without GPL.
5. **The release gates reject a V1 bundle**, and they stay that way. `scan-bundle.mjs`, `verify-pages-site.mjs` and `verify-paused-exclusions.mjs` refuse `@0xbow`, `groth16` and related markers. CI uploads `apps/web/dist` as an artifact, so V1 must not be wired into the `full` or `lean` profiles.

## The safe path (design D1 and D2)

- Keep the exactly pinned npm dependency and GhostPay's own adapter source in the repo. No upstream circuit file or GPL verifier source is tracked. We read depending on a package as different from conveying it, but that has not been legally checked.
- Offer V1 only as an opt-in local build with its own output folder, never uploaded or released. Building it for your own use is not conveying it.
- Put the circuit files in that folder with `scripts/privacy-pools/stage-artifacts.mjs`, which checks each SHA-256. Never commit them.
- Do not hand the built folder to anyone else.

## Owner options

| Option | What it takes |
| --- | --- |
| a. Stay unpublished (default) | Nothing more. |
| b. Publish the combined V1 build under GPL-3.0 | An explicit licence decision, the GPL-3.0 and Apache-2.0 texts, MIT and BSD notices, and matching source for everything conveyed. Settle the circuit files' status first. |
| c. Replace the prover | New scope. No alternative has been evaluated. |

See [THIRD_PARTY.md](../../../THIRD_PARTY.md) for the register entries.
