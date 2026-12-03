# TFHE compact-PKE + ZK proof of knowledge: local benchmark (2026-12-03)

All numbers: [MEAS local, this container, synthetic keys, not Zama production keys]. Machine-readable data:
`tfhe-zkpok-bench-20261203.json`. Not a qualification of any Zama service; no remote host was contacted.

Setup: git HEAD 118c5bff (task text named its parent 402eff33), node v22.23.5, Intel Xeon @ 2.30GHz, 4 logical cores,
16 GiB RAM, Linux 6.18.44 x64, Chromium 158.0.8127.36. TFHE wasm: `@fhevm/sdk` 0.13.2, tfhe v1.6.2 (SDK default),
sha256 `ecd1841ad42226629c1a665ba784e073f2e780137f7986b00088c9227acb9760`, initialised standalone in Node (no fallback).
Single-threaded (no `initThreadPool`). Parameters: `TfheConfigBuilder.default()` + compact PKE parameter name index 0
(`PARAM_PKE_MESSAGE_2_CARRY_2_KS_PBS_TUNIFORM_2M128`), CRS capacity 2048 bits, `ZkComputeLoad.Verify` (the load
@fhevm/sdk 0.13.2 uses), one u64, 72-byte synthetic metadata (20 B contract, 20 B user, 32 B chain-id word). The Zama
production parameter set is not exposed by name; timings for it may differ [U].

| Item | Result |
|---|---|
| Client key / compact public key generation | 1.7 ms / 2.8 ms |
| CRS generation (2048 bits) | 70.2 s |
| Server key generation (only for verify/expand) | 9.3 s (7.7 s in run 2) |
| Compact public key, safe-serialized | 33,018 bytes |
| CRS, safe-serialized | 4,571,368 bytes |
| Client key, safe-serialized | 47,998 bytes |
| Proven list (1 x u64), safe-serialized | 18,794 bytes (Verify load); 19,374 bytes (Proof load) |
| Node proof generation, Verify load (n=5 after 1 warm-up) | median 9,212 ms, p95 9,803 ms |
| Node proof generation, Proof load (n=3, comparison) | median 10,445 ms, p95 10,608 ms |
| Node `verify_and_expand`, Verify load | median 19,530 ms (expansion alone 18,105 ms) |
| Node rejection of an invalid proof | 1.49 to 2.10 s across run 1 (per-variant ms in `run1_negative_rejections`); 1.49 to 1.71 s in run 2 (`negative`); proof check bound |
| Node peak RSS (whole process, incl. CRS/server key) | 411.8 MiB |
| Browser proof generation, Verify load (n=5 after 1 warm-up) | median 7,026 ms, p95 7,262 ms |
| Browser wasm init / key fetch / pk+CRS deserialize | 39 ms / 29 ms / 23 ms |
| Browser memory | wasm 25.6 MB (391 pages); JS heap 8.6 MB (`performance.memory`) |
| Browser proof verified in Node | accepted |
| Value round trip (decrypt after expand), all iterations | matched |

Negative checks (Node, all as expected): correct metadata accepted; wrong metadata (contract byte, user byte, chain-id
byte, empty) rejected with `InvalidZkProof` (4/4); one flipped bit at 2%, 50% and 98% of the serialized list rejected
with `InvalidZkProof` (3/3).

Caveats: the verification cost shown is `verify_and_expand` with a server key, dominated by expansion, which the client
does not run; the derived check-only figure (0.6 to 1.4 s) is a noisy difference of medians. Single host, single
thread; the SDK worker pool is not measured. Chromium: the Playwright-expected revision was absent, so the
preinstalled revision 1243 ran with `--no-sandbox`; the CRS was generated in Node and loaded in the page. The browser
was faster than Node here, which this run does not explain.

Reproduce (keys are synthetic and stay in the cache directory; never commit it):

```bash
node -v
K=$(mktemp -d)
node packages/confidential-amounts/bench/tfhe-zkpok.bench.mjs --out $K/bench.json --cache $K/keys   # generates keys, then iterates (about 7 min)
node packages/confidential-amounts/bench/tfhe-zkpok.bench.mjs --out $K/bench.json --cache $K/keys   # reuses keys
node packages/confidential-amounts/bench/tfhe-zkpok.browser.mjs --cache $K/keys --out $K/bench.json --iters 5
```
