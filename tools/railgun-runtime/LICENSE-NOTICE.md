# Licence notice for the build output

**The bundle in `dist/` contains GPL-3.0 and LGPL-3.0 code, and circuit files without a known licence.**
**`dist/` is for local use and CI only. The release and Pages workflows must never publish it.**

- GPL-3.0: `snarkjs`, `ffjavascript`, `@railgun-community/ffjavascript`, `@railgun-community/circomlibjs`, and the packages inside the
  prebuilt files of the first two: `wasmcurves`, `wasmbuilder`, `fastfile`, `r1csfile`, `@iden3/binfileutils`, `@iden3/bigarray`.
  The RAILGUN SDK cannot make a proof without them.
- LGPL-3.0: `web3-utils`, which `@railgun-community/circomlibjs` pulls in.
- MPL-2.0: `@ethereumjs/rlp`, `@ethereumjs/util`.
- `artifacts/*/{wasm,zkey,vkey.json}`: RAILGUN circuit files. No licence statement was found for them.
- The GhostPay code in this folder is `UNLICENSED`.

GPL-3.0 code and UNLICENSED code are in one file here. That is a reason not to give the file to anyone. A decision to
distribute it belongs to the owner and needs a licence review first.

What follows from this:

- `dist/` and `.cache/` are ignored by git. Do not commit them.
- Do not upload `dist/` or `.cache/` as a CI artifact, release file, container layer or web page.
- Do not copy source files of this folder's dependencies into `packages/` or `apps/`.
- `dist/railgun-runtime/LICENSES.txt` lists every bundled package with its licence text. The build writes it.
