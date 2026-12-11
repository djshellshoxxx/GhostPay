# P13 Local TFHE Qualification Summary

- **Run ID:** `tfhe-2026-12-08T21-51-12-974Z-165582a3`
- **Overall Status:** `passed` (exitCode: `0`)
- **Receipt Schema:** `ghostpay.p13.tfhe-local-qualification/v2`
- **Receipt SHA-256 Digest:** `0ae4d5559449c4ba12055a66e3436559b02d9ac34f05916824c1f9fbe36772d1`
- **Git Commit / Dirty:** `82a6cc964cf5063f883d576b4d792863f55f05dd` (dirty=`false`)
- **Lockfile SHA-256:** `ff0cc82b4d74074d336de924d8fa57b24fb4b45ec04488c851ab3d8ea4a72505`
- **TFHE WASM:** v1.5.3 (`dd349c2e34834527890a80e1b70bf5ee57a02aabb7f65e32a1bca654db9201ec`)
- **Runtime:** Node `v22.23.5` (linux/x64)
- **Parameters:** `crsBits=64`, `targetRuns=100`, `concurrency=2`, `seed=20261208100100102026120810010010`

## Node Rounds & Negative Checks

- **Node Status:** `passed` (100/100 completed, failed=0, skipped=0, interrupted=0, peakRSS=902 MB)
- **Encrypt + Prove (ms):** min=16156.7, p50=17222.6, p95=18105.5, max=18929.3
- **Verify + Expand + Decrypt (ms):** min=39951.3, p50=41544.5, p95=42839, max=44421
- **Negative Checks:** `passed` (8/8 passed)

## Browser Matrix

| Browser | Requested | Status | Version | WASM Verified | Loopback Egress | Encrypt+Prove (ms) | Notes |
| --- | --- | --- | --- | --- | --- | --- | --- |
| (none) | false | skipped | - | false | - | - | No browsers requested |

## Scope & Limits

- Uses a local disposable keypair and local compact PKE CRS (default 64-bit capacity), not Sepolia capacity 2048.
- Does not contact the Zama relayer, threshold KMS, or any JSON-RPC endpoint.
- Does not satisfy P13-07-A01 (approved network configuration) or P13-07-A05 (external audit); P13 settlement stays disabled.
