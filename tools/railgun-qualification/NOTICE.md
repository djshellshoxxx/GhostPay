# NOTICE: third-party code in this harness

This directory is an isolated test harness. It is not an npm workspace, is never bundled, and is never shipped
to GitHub Pages. Nothing here is a runtime dependency of `packages/*`. Licence data comes from
`evidence/licences.json` (`node src/licence-report.mjs`), which reads every installed `package.json`
and the harness `package-lock.json`.

## Direct dependencies (exact pins)

| Package | Version | Declared licence | Licence file shipped | Why it is here |
|---|---|---|---|---|
| @railgun-community/wallet | 11.3.5 | MIT | LICENSE | SDK under test |
| @railgun-community/engine | 9.9.1 | MIT | LICENSE | SDK under test (wallet peer) |
| @railgun-community/shared-models | 8.2.3 | MIT | LICENSE | SDK under test (network config) |
| snarkjs | 0.7.6 | **GPL-3.0** | COPYING | Groth16 prover the wallet requires (`getProver().setSnarkJSGroth16`) |
| circomlibjs | 0.1.7 | **GPL-3.0** | none shipped | Poseidon bytecode generator, as used by upstream `tasks/overrides.ts` (pinned there via yarn.lock) |
| ethers | 6.14.3 | MIT | LICENSE.md | RPC and signing for the synthetic EOAs |
| memdown | 6.1.1 | MIT | LICENSE | In-memory LevelDB for the engine |

## Flagged licences in the installed tree (859 packages)

Counts by declared licence: MIT 709, ISC 48, Apache-2.0 24, **LGPL-3.0 21**, **GPL-3.0 15**, BSD-3-Clause 14,
BSD-2-Clause 8, MPL-2.0 5, 0BSD 3, BSD 2, Unlicense 2, and one each of Python-2.0, CC-BY-4.0, WTFPL,
BlueOak-1.0.0, (MIT OR Apache-2.0), (AFL-2.1 OR BSD-3-Clause), (MIT AND BSD-3-Clause), (MIT OR CC0-1.0).

- **GPL-3.0 (15):** snarkjs 0.7.6; circomlibjs 0.1.7; @railgun-community/circomlibjs 0.0.8 (engine dependency,
  no licence file shipped); @railgun-community/ffjavascript 0.1.0; ffjavascript 0.2.63 / 0.3.0 / 0.3.1 (x3);
  wasmcurves 0.2.2; wasmbuilder 0.0.16; fastfile 0.0.20; r1csfile 0.0.48; @iden3/bigarray 0.0.2 and
  @iden3/binfileutils 0.0.12 (no licence file shipped).
  The RAILGUN wallet SDK cannot produce a proof without a GPL-3.0 prover stack (snarkjs, ffjavascript, wasmcurves).
  Shipping it in a browser bundle is a licence decision for the owner (gate D7), not a harness decision.
- **LGPL-3.0 (21):** web3 1.10.4 and its 20 sub-packages, pulled in by
  `@railgun-community/engine -> @railgun-community/circomlibjs -> web3`.
- **MPL-2.0 (5, file-level copyleft):** @ethereumjs/rlp 4.0.1, @ethereumjs/tx 3.5.2, @ethereumjs/util 8.1.0,
  ethereumjs-util 7.1.5, rlp 2.2.7.
- **No licence file shipped:** `evidence/licences.json` flags 142 packages. 110 of them ship no licence file (102 of
  these declare MIT or ISC in `package.json`). The other 32 are flagged for LGPL-3.0 (21) or GPL-3.0 (11).

## Not npm packages

- **Upstream RAILGUN contracts** (https://github.com/Railgun-Privacy/contract @ 36bcf5ed7cf94bfafb6e1a303e1832c769c16780):
  every compiled source carries `SPDX-License-Identifier: UNLICENSED`, `package.json` says `"license": "UNLICENSED"`,
  and the repository ships no LICENSE file. The harness compiles and deploys them only on a local anvil chain (31337),
  for testing. It does not copy or redistribute any contract source. **Owner decision needed before anything
  derived from them is distributed.**
- **Circuit artifacts** (zkey, wasm and vkey files that the wallet downloads from IPFS root
  QmUsmnK4PFc7zDp2cmC4wBZxYLjNyRgWfs5GNcJJ2uLcpU): no licence statement was found next to them [UNVERIFIED].
  The files are cached under `.cache/` (gitignored). zkey and wasm files are never committed. The content of one vkey file
  is: the 01x02 verification key is in three files of `packages/settlement-railgun/src` (`verifier-kat.ts`,
  `fixtures/anvil-capture.json`, `runtime/protocol.vectors.json`). The first one is production code, so a web build with
  the RAILGUN flag holds the key too. **Owner decision needed (OD-03).**
- **OpenZeppelin Contracts 4.9.6** (MIT): used to compile the upstream contracts, taken read-only from the
  repo's integration fixtures.

## Install scripts

Install with `npm ci --ignore-scripts` (`.npmrc` sets `ignore-scripts=true`). The packages that declare install
scripts are: @railgun-community/wallet 11.3.5 (its postinstall only patches React Native projects; reviewed),
blake-hash, bufferutil, es5-ext, keccak, secp256k1, utf-8-validate, web3, web3-bzz, web3-shh. None of these scripts
runs, but that does NOT mean only JavaScript runs (W6S-04):

- Five packages ship **precompiled native binaries** (`prebuilds/<platform>/*.node`, loaded by `node-gyp-build`
  without any install script): blake-hash 2.0.0, bufferutil 4.2.0, keccak 3.0.4, secp256k1 4.0.5,
  utf-8-validate 5.0.10. Their `.node` files come from the npm tarballs; the harness does not build or verify them
  beyond the lockfile integrity hash.
- Measured on linux-x64 (Node 22): importing the wallet SDK and `src/port-engine.mjs` maps
  `blake-hash/prebuilds/linux-x64/node.napi.node` and `bufferutil/prebuilds/linux-x64/bufferutil.node` into the
  process (from `/proc/self/maps`). keccak, secp256k1 and utf-8-validate were not mapped at import; whether a full E2E
  loads their prebuilds or their JS fallbacks is [UNVERIFIED].
- Shipping any of this to a browser is out of scope here: browsers cannot load `.node` binaries, so a browser build
  would use other code paths (gate D7 covers the licence side).

## Known advisories

`npm audit` (2026-12-16) reports 95 vulnerable packages: 3 critical, 42 high, 29 moderate, 21 low. They rest on 85
advisory entries. Summary in `evidence/npm-audit.json`. Notable ones: axios 1.7.2 (the wallet's exact pin, used for artifact download),
the web3 1.x / request / tar / form-data tree, @graphql-mesh/*, and elliptic.
