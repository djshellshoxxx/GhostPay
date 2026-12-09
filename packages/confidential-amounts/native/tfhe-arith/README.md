# P13 native real-TFHE settlement arithmetic qualification

Qualification tool only. Not an npm workspace, not built by CI, not shipped, not imported by any GhostPay package.
P13 stays dormant and settlement stays disabled; this crate does not change that.

## What it checks

The pinned client TFHE WASM (`tfhe` 1.5.3 inside `@fhevm/sdk` 0.13.2) can encrypt, prove and decrypt, but exposes no
arithmetic on `FheUint64`. Encrypted arithmetic runs only in the fhEVM coprocessor. This crate runs that arithmetic
natively with `tfhe` =1.5.3, the same library version, on real ciphertexts:

| Model | Source mirrored operation for operation |
|---|---|
| `fhe_model::router_payment` | `GhostPayConfidentialRouter._move`: pull `gross` to the router, `fee = FHE.div(t, 400)`, `net = FHE.sub(t, fee)`, push `net` to the stealth address |
| `fhe_model::router_flush` | `GhostPayConfidentialRouter.flushFees`: send the router's whole balance to the fee recipient |
| `fhe_model::erc7984_transfer` | OpenZeppelin `ERC7984._update` 0.5.3: `tryDecrease` on the sender, `select(success, amount, 0)`, unchecked `add` on the recipient |
| `fhe_model::try_*`, `saturating_*` | OpenZeppelin `FHESafeMath` 0.5.3 |
| uninitialized operands | `@fhevm/solidity` 0.11.1 `FHE.sol`: an uninitialized handle is replaced by `asEuint64(0)` |

Each payment input enters the same way an fhEVM user input does: compact public-key encryption with a ZK proof of
encryption bound to fhEVM-style metadata (contract, user, ACL, chain id), then size-limited deserialization and
`verify_and_expand`. Every decrypted intermediate is compared with `oracle.rs`, an independent u128 model written from
the specification text. For example, the oracle uses `floor(t * 25 / 10000)` while the model uses `t / 400`. Conservation is
checked on the decrypted values. The campaign also runs `FHESafeMath` boundary pairs, multi-payment sequences followed by a fee
flush, encrypt/decrypt cycles, negative and tamper checks on the input path, and mutation controls that must
disagree with the real-TFHE observations.

## What it does not check

- Zama's network key, the Sepolia CRS, the relayer input-proof attestation, the KMS, ACL and handle logic, gas, or any
  chain. The keys and CRS are local and synthetic.
- The browser. Arithmetic is not available in the browser. Browser encrypt/prove/decrypt is covered by
  `qualification/tfhe-*.mjs`.
- Ciphertext-level malleability is recorded only as an observation (`info/ciphertext-malleability`). fhEVM does not
  rely on ciphertext integrity.

## Run

```bash
bash run.sh <out_dir> --seed 20261209 --payments-seeded 60 --safe-seeded 80 --sequences 20 --io-proven 1000 --io-plain 1000 --neg-lists 40
```

`run.sh` builds with `--locked`, writes `provenance.json` (commit, dirty count, source, lock and binary SHA-256,
toolchain, host), then the JSONL checkpoints, `summary.jsonl` and `finished.json`. Add `--resume` to continue after
an interruption: recorded case ids are skipped, and a torn final line is ignored and rerun. `measure <out> --reps N` records per-operation
latency and object sizes. `cargo test --release` runs the oracle, generator, PRNG and recorder unit tests.

The full campaign needs about 3 hours on 4 cores. The measured cost of a scalar division by 400 is about 10.5 s, and one
payment costs about 23 s.

## Dependencies and licence

- `tfhe` =1.5.3 (features `integer`, `zk-pok`). Pin `tfhe-zk-pok` to =0.8.0 in `Cargo.lock`: 0.8.3 pulls
  `tfhe-versionable` 0.8 and does not compile against `tfhe` 1.5.3. `serde` =1.0.230.
- The full closure is 107 crates, locked in `Cargo.lock`. Seven Zama crates (`tfhe`, `tfhe-csprng`, `tfhe-fft`,
  `tfhe-ntt`, `tfhe-versionable(-derive)`, `tfhe-zk-pok`) are under BSD-3-Clause-Clear. That licence grants no patent rights. Zama
  states that commercial use of its FHE technology needs a patent licence; this is an owner decision recorded in
  `THIRD_PARTY.md`. `r-efi` is offered under MIT OR Apache-2.0 OR LGPL-2.1-or-later; this crate uses it under MIT/Apache-2.0. All
  other crates are MIT, Apache-2.0, BSD-2-Clause, Zlib, CC0, MIT-0 or Unicode-3.0 permissive variants.
- The `tfhe` LICENSE SHA-256 is `5ac91e74b573c8afe1338cc475a64cc9479b1ff50b4a1641d040af9463b7d1ab`.
