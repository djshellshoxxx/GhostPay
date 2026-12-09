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
encryption built with `ZkComputeLoad::Verify` (as `@fhevm/sdk` 0.13.2 does) against a local CRS of 2048 bits (the
capacity GhostPay pins for Sepolia; `--crs-bits` changes it), bound to fhEVM-style metadata (contract, user, ACL, chain
id). The input then passes the strict path GhostPay requires (`deserializeStrictProvenList`): conformance-checked
`safe_deserialize_conformant`, byte-for-byte canonical re-serialization, exactly one element, `verify_and_expand`.

Every decrypted intermediate is compared with `oracle.rs`, an independent u128 model written from the specification
text. For example, the oracle uses `floor(t * 25 / 10000)` while the model uses `t / 400`. Conservation is checked on
decrypted values, including the final balances of every multi-payment sequence. The campaign also covers:

- payments whose stealth address is the payer (allowed by the router's `_validate`; the push credits the balance the
  pull just wrote);
- `FHESafeMath` on every operation, including uninitialized left, right and both operands;
- sequences whose fee flush goes to a separate recipient or to a live payer balance;
- encrypt/decrypt cycles on the strict proven path and with client-key ciphertexts;
- negatives: metadata substitution (contract, user, chain, ACL, truncated, extended), wrong public key, wrong CRS,
  size limit, replay (recorded: the same bytes are accepted again), type-tag API checks (recorded as API checks only:
  the type tags sit in list information the proof does not cover), foreign-key decryption and ciphertext malleability
  (recorded observations);
- tamper probes: random bit flips, a trailing zero byte, 8 trailing random bytes, truncation, and flips aimed at the
  LWE size and count fields. Each blob runs in a child process (`probe`) on both the lenient path (plain
  `safe_deserialize`) and the strict path, so a verifier abort is recorded as `crashed` instead of ending the
  campaign. The strict path must reject every blob. On the lenient path only a different decrypted value fails the
  campaign; panics, crashes and acceptance of altered bytes that decrypt to the same value are counted as upstream
  findings (`upstream_lenient_path_findings`);
- mutation controls over every payment row, resumed rows included: six plaintext mutants must each disagree with at
  least one real-TFHE observation, and the unmutated rule must agree with all of them.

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

`run.sh` builds with `--locked`, writes `provenance-<UTC>.json` for each invocation (commit, dirty count, source, lock
and binary SHA-256, toolchain, host, argv), then appends to the JSONL checkpoints and writes `summary.jsonl` and
`finished-<UTC>.json`. Add `--resume` to continue after an interruption: recorded case ids are skipped, and a torn final
line is terminated and rerun. Every record carries a run key binding the source hash, seed and campaign flags, and
`--resume` refuses a checkpoint written under a different key. Negatives and tamper probes are rerun on every
invocation. `--limit N` caps every section at N cases for smoke runs and is recorded in the run key and summary.
`measure <out> --reps N [--crs-bits B]` records per-operation latency and object sizes. `cargo test --release` runs the
oracle, generator, PRNG, fee-policy and recorder unit tests.

Measured on 4 cores (`measure`, 2048-bit CRS, Verify load): a scalar division by 400 takes 7 to 10.5 s, an add, sub
or select about 0.7 to 1.1 s, encrypt-and-prove about 0.6 s and strict verify-and-expand about 0.37 s. One payment
costs about 12 FHE operations and 20 to 26 s; the full campaign takes several hours and is run in slices with
`--resume`.

## Dependencies and licence

- `tfhe` =1.5.3 (features `integer`, `zk-pok`). Pin `tfhe-zk-pok` to =0.8.0 in `Cargo.lock`: 0.8.3 pulls
  `tfhe-versionable` 0.8 and does not compile against `tfhe` 1.5.3. `serde` =1.0.230.
- The full closure is 107 crates, locked in `Cargo.lock`. Seven Zama crates (`tfhe`, `tfhe-csprng`, `tfhe-fft`,
  `tfhe-ntt`, `tfhe-versionable(-derive)`, `tfhe-zk-pok`) are under BSD-3-Clause-Clear. That licence grants no patent rights. Zama
  states that commercial use of its FHE technology needs a patent licence; this is an owner decision recorded in
  `THIRD_PARTY.md`. `r-efi` is offered under MIT OR Apache-2.0 OR LGPL-2.1-or-later; this crate uses it under MIT/Apache-2.0. All
  other crates are MIT, Apache-2.0, BSD-2-Clause, Zlib, CC0, MIT-0 or Unicode-3.0 permissive variants.
- The `tfhe` LICENSE SHA-256 is `5ac91e74b573c8afe1338cc475a64cc9479b1ff50b4a1641d040af9463b7d1ab`.
