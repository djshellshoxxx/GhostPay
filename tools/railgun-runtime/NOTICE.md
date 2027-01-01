# Third-party code

The exact list for a build is `dist/railgun-runtime/LICENSES.txt`. The rules for the output are in
[LICENSE-NOTICE.md](LICENSE-NOTICE.md): the bundle contains GPL-3.0 and LGPL code and circuit files without a known
licence, `dist/` is for local use and CI only, and the release and Pages workflows must never publish it.

## Direct dependencies (exact pins)

| Package | Version | Declared licence | Use |
|---|---|---|---|
| @railgun-community/wallet | 11.3.5 | MIT | SDK |
| @railgun-community/engine | 9.9.1 | MIT | SDK |
| @railgun-community/shared-models | 8.2.3 | MIT | SDK, network table |
| snarkjs | 0.7.6 | **GPL-3.0** | Groth16 prover |
| ethers | 6.14.3 | MIT | ABI and recovery words, already used by the SDK |
| memdown | 6.1.1 | MIT | Index of the engine database in memory |
| buffer | 6.0.3 | MIT | Browser replacement for a Node module |
| crypto-browserify | 3.12.0 | MIT | Browser replacement for a Node module |
| path-browserify | 1.0.1 | MIT | Browser replacement for a Node module |
| process | 0.11.10 | MIT | Browser replacement for a Node module |
| stream-browserify | 3.0.0 | MIT | Browser replacement for a Node module |
| esbuild | 0.28.2 | MIT | Build only |
| playwright | 1.64.1 | Apache-2.0 | Tests only |

## In the bundle with a licence other than MIT, ISC, BSD or Apache-2.0

| Package | Version | Declared licence |
|---|---|---|
| snarkjs | 0.7.6 | GPL-3.0 |
| ffjavascript | 0.3.1, 0.3.0 | GPL-3.0 |
| wasmcurves | 0.2.2 | GPL-3.0, inside the prebuilt file of ffjavascript |
| wasmbuilder | 0.0.16 | GPL-3.0, dependency of the same file |
| fastfile, r1csfile, @iden3/binfileutils, @iden3/bigarray | 0.0.20, 0.0.48, 0.0.12, 0.0.2 | GPL-3.0, inside the prebuilt file of snarkjs or a dependency of it |
| @railgun-community/ffjavascript | 0.1.0 | GPL-3.0 |
| @railgun-community/circomlibjs | 0.0.8 | GPL-3.0, no licence file in the package |
| web3-utils | 1.10.4 | LGPL-3.0 |
| @ethereumjs/rlp | 4.0.1 | MPL-2.0 |
| @ethereumjs/util | 8.1.0 | MPL-2.0 |
| big-integer | 1.6.52 | Unlicense |
| esprima | 1.2.5 | BSD, dependency of the prebuilt file of snarkjs |
| tslib | 2.7.0 | 0BSD |

snarkjs and ffjavascript ship prebuilt browser files that already hold other packages. For these two the build lists all
their dependencies, so the list can name a few packages that are not inside.

## Not npm packages

- Circuit files for 01x02, 02x02 and 03x02 (`wasm`, `zkey`, `vkey.json`), from the address the SDK uses. No licence
  statement was found. They stay in `.cache/` and `dist/`, which git ignores.
- The local stack compiles and deploys the upstream contracts of `Railgun-Privacy/contract` at `36bcf5ed`. Their source
  says `UNLICENSED`. They run only on the local anvil chain, and no source is copied here.

## Install scripts

`.npmrc` sets `ignore-scripts=true`, so no lifecycle script runs. esbuild uses its prebuilt binary package.
