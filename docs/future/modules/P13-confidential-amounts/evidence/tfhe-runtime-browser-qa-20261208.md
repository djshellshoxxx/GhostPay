# P13 TFHE Runtime and Browser QA Matrix (2026-12-08)

- **Schema:** `ghostpay.p13.tfhe-runtime-browser-qa/v1`
- **Git Commit:** `74beff8fd2592cffcec7c4551d6a9c8913de5c55`
- **Lockfile SHA-256:** `ff0cc82b4d74074d336de924d8fa57b24fb4b45ec04488c851ab3d8ea4a72505`
- **Pinned TFHE WASM:** v1.5.3 (`dd349c2e34834527890a80e1b70bf5ee57a02aabb7f65e32a1bca654db9201ec`)

| Target | Node | Browser / Version | Status | Node Rounds | Neg Checks | WASM Verified | Loopback Only | Enc+Prove (ms) | Receipt Digest |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Node v22.23.5 + Chromium (primary) | v22.23.5 | chromium 159.0.8154.6 | `passed` | 3 | 8/8 | true | true | 11926 | `ecbb792a5b00...` |
| Node v22.23.5 + Firefox | v22.23.5 | firefox 159.0 | `passed` | 1 | 8/8 | true | true | 15208 | `73b83357f3b0...` |
| Node v22.23.5 + WebKit | v22.23.5 | webkit 27.2 | `passed` | 1 | 8/8 | true | true | 14833 | `8f9f62c68b25...` |
| Node v22.23.5 + Tor Browser | v22.23.5 | tor-browser N/A | `unqualified` | 1 | 8/8 | false | true | - | `a1707ff8e9e2...` |
| Node v24.23.0 + Chromium | v24.23.0 | chromium 159.0.8154.6 | `passed` | 1 | 8/8 | true | true | 13227 | `9de48028d82e...` |

## Package Browser Recovery & Concurrency Suite

- **Command:** `GHOSTPAY_CHROMIUM=/usr/bin/google-chrome npm run test:browser -w @ghostpay/confidential-amounts`
- **Result:** `PASS` (Chrome `158.0.8127.36`, settlementGate=`P13_SETTLEMENT_DISABLED`, two-tab CAS races `25/25`, stress records `300`, foreign requests `0`)

## Unqualified Environments

- **Tor Browser:** Recorded strictly as `unqualified` (overall runner exit code `1`); `P13_TOR_BROWSER` binary unavailable in VM environment and Chromium is never substituted.
- **Sepolia Network Key / CRS (capacity 2048), KMS & Relayer (`P13-07-A01`):** Remain blocked; FHE settlement stays disabled.
