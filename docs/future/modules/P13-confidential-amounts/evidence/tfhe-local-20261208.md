# P13 Local TFHE Qualification Summary

- **Run ID:** `tfhe-2026-12-08T19-55-05-845Z-c20104bc`
- **Overall Status:** `passed` (exitCode: `0`)
- **Receipt Schema:** `ghostpay.p13.tfhe-local-qualification/v2`
- **Receipt SHA-256 Digest:** `ecbb792a5b00c10a85af00d17eeb1694696e97244a206a95ef6b56a97852d497`
- **Git Commit / Dirty:** `74beff8fd2592cffcec7c4551d6a9c8913de5c55` (dirty=`false`)
- **Lockfile SHA-256:** `ff0cc82b4d74074d336de924d8fa57b24fb4b45ec04488c851ab3d8ea4a72505`
- **TFHE WASM:** v1.5.3 (`dd349c2e34834527890a80e1b70bf5ee57a02aabb7f65e32a1bca654db9201ec`)
- **Runtime:** Node `v22.23.5` (linux/x64)
- **Parameters:** `crsBits=64`, `targetRuns=3`, `concurrency=2`, `seed=20261208000000012026120800000001`

## Node Rounds & Negative Checks

- **Node Status:** `passed` (3/3 completed, failed=0, skipped=0, interrupted=0, peakRSS=909 MB)
- **Encrypt + Prove (ms):** min=17782.9, p50=18310.8, p95=18939.5, max=18939.5
- **Verify + Expand + Decrypt (ms):** min=40040.3, p50=40763.7, p95=43144.4, max=43144.4
- **Negative Checks:** `passed` (8/8 passed)

## Browser Matrix

| Browser | Requested | Status | Version | WASM Verified | Loopback Egress | Encrypt+Prove (ms) | Notes |
| --- | --- | --- | --- | --- | --- | --- | --- |
| chromium | true | passed | 159.0.8154.6 | true | true (blocked=0) | 11926 | - |

## Scope & Limits

- Uses a local disposable keypair and local compact PKE CRS (default 64-bit capacity), not Sepolia capacity 2048.
- Does not contact the Zama relayer, threshold KMS, or any JSON-RPC endpoint.
- Does not satisfy P13-07-A01 (approved network configuration) or P13-07-A05 (external audit); P13 settlement stays disabled.
