# P13 TFHE Qualification Fuzz Report (2026-12-08)

- **Schema:** `ghostpay.p13.tfhe-fuzz-report/v1`
- **Seed:** `20261208a1b2c3d4e5f60718293a4b5c`
- **Status:** `failed`
- **Git Commit:** `93e9a464512c94598ed9d979579270872e8eab20`
- **TFHE WASM:** v1.5.3 (`dd349c2e34834527890a80e1b70bf5ee57a02aabb7f65e32a1bca654db9201ec`)

## Phase Counts

- **Lightweight malformed inputs:** 100000 executed, 0 failures
- **Receipt corruption & validation:** 1000 executed, 0 failures
- **Real TFHE cryptographic negatives:** 100 executed (+ 4 positive u64 boundary controls), 5 failures

## Real Crypto Negative Categories

- `wrongUser`: 15
- `wrongContract`: 15
- `wrongAcl`: 10
- `wrongChain`: 10
- `wrongPublicKey`: 5
- `tamperedProof`: 20
- `truncatedProof`: 10
- `paddedProof`: 5
- `garbageProof`: 5
- `malformedMetadataLength`: 3
- `wrongFheType`: 2

## Failures

- [paddedProof] iter=85: paddedProof was unexpectedly accepted
- [paddedProof] iter=86: paddedProof was unexpectedly accepted
- [paddedProof] iter=87: paddedProof was unexpectedly accepted
- [paddedProof] iter=88: paddedProof was unexpectedly accepted
- [paddedProof] iter=89: paddedProof was unexpectedly accepted
