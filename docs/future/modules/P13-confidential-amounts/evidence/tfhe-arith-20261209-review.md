# tfhe-arith harness review and dispositions (2026-12-09)

Scope: `packages/confidential-amounts/native/tfhe-arith` harness v1 (commits `84eb0455`, `e97a9030`). An
AI-assisted review ran in this session with independent reviewers for fidelity, coverage and robustness, and each
finding was then checked by a separate verifier. It is not an independent professional audit.
The v1 campaign was stopped after 73 payments, all of which passed. Its output is kept outside the repository as
superseded and is not used as evidence. Harness v2 addresses every confirmed finding below. The v2 results are in
`tfhe-arith-20261209.json` and `tfhe-arith-20261209.md`.

| Id | Severity | Finding (v1) | Verdict | v2 disposition |
|---|---|---|---|---|
| F0 | info | Model vs source fidelity: `_move`, `flushFees`, `ERC7984._update` and `FHESafeMath` against the source, operation by operation | confirmed faithful; no arithmetic divergence | kept |
| F1 | medium | Inputs proved with `ZkComputeLoad::Proof` against a 64-bit CRS. `@fhevm/sdk` 0.13.2 uses `Verify`, and GhostPay pins a 2048-bit CRS | confirmed | `ZkComputeLoad::Verify`; `--crs-bits` defaults to 2048 and is recorded in the summary |
| F2 | medium | Sequence conservation compared the oracle with itself, not with the decrypted ciphertexts | confirmed | every intermediate decrypted per step; final conservation summed over decrypted balances (both payers, stealth, router, recipient) |
| F3 | medium | Payment to self (stealth = payer, allowed by `_validate`) not modelled | confirmed | `router_payment_to_self` (the push reads the balance the pull wrote) and `oracle::payment_to_self`; self-payment cases at the fee edges |
| F4 | medium | `FHESafeMath` uninitialized-operand branches never executed | confirmed | `Option` operands in the model; uninitialized a, b and both cases; oracle applies `FHE.sol` zero semantics |
| F5 | medium | `--resume` was not bound to source or flags; mutation controls skipped resumed rows; a partly written `FHESafeMath` case counted as done | confirmed | run key (source SHA-256, seed, flags, CRS bits, limit) on every record and checked on resume; payment rows store all 10 observations and resumed rows enter the mutation controls; `FHESafeMath` resumes per (case, operation) |
| F6 | medium | Flips in the LWE size or count fields can panic or abort inside the tfhe-rs verifier on the non-conformant path and would end the campaign | confirmed (upstream behaviour) | tamper blobs run in a child process; a crash is recorded for the blob in flight and the child restarts; targeted size and count flips added; lenient-path panics and crashes are counted as upstream findings |
| F7 | medium | Trailing bytes after a proven list are accepted by `safe_deserialize`, so the same proof under new bytes yields a fresh fhEVM handle. This conflicts with GhostPay's `deserializeStrictProvenList` | confirmed (corroborates the padded-proof finding of 2026-12-08) | the harness input path is strict (conformance plus canonical re-serialization); the lenient path is probed and its acceptance of altered bytes is reported, not passed silently |
| F8 | low | Type-tag rejections (`FheUint32`, `FheInt64`) were labelled as rejections, but the tags sit in list information the proof does not cover | confirmed | relabelled `info/type-tag-api-check-*` (API check only) |
| F9 | low | "key-substitution" check only decrypted with a foreign client key | confirmed | relabelled `info/foreign-key-decrypt-differs` |
| F10 | low | `fhe_ops` hardcoded at 12 per payment | confirmed | computed: 10 when the payer balance is uninitialized, otherwise 12 |
| F11 | low | Generator overflow at `cases.rs:155` for large operands | confirmed | saturating arithmetic; unit test `safe_cases_cover_every_uninitialized_shape_and_never_overflow` |
| F12 | low | No high-magnitude rounding edges for the fee division | confirmed | added `(MAX/400)*400 ± 1`, `(2^50)*400 - 1, + 0, + 1`, `2^63 ± 1` |
| R1 | — | `router_flush(None)` mis-modelled | refuted: unreachable on chain (`FlushTooEarly`, zero-handle transfer) | model now requires an initialized router balance |
| R2 | — | Oracle duplicated a model branch | refuted: the oracle uses the 25 bps formula, not `t / 400` | none |

Found while building v2: the v1 boundary list contained `MAX / 2 + 1`, which equals `1 << 63`, already in the list
(the compiler caught it through the array length). It was replaced by `2^63 - 1` and `2^63 + 1`.

Upstream items for Zama (to report, not fixed here):

1. `safe_deserialize` of a `ProvenCompactCiphertextList` accepts trailing bytes (bincode `deserialize_from` does not
   check the end of input). Every consumer that hashes the received bytes into a handle should use the conformant,
   canonical path.
2. On the non-conformant path, length fields that are not checked before allocation or indexing can panic or abort the
   verifier. The probe matrix in `tfhe-arith-20261209.json` records the exact outcome for each targeted field.
