# P13 SDK boundary qualification — 2026-12-08 Pacific

**Qualification completed; overall verdict: BLOCKED. P13 settlement remains disabled.**

This follow-up to [PR #888](https://github.com/djshellshoxxx/GhostPay/pull/888) qualifies three distinct boundaries: serialized TFHE proof bytes, the final attested SDK `inputProof`, and the output returned through GhostPay's existing SDK adapter. It adds qualification tooling and regression tests, plus a reproduced cleanup and size-preflight repair in the qualification-only strict deserializer. It does not repair or certify production SDK acceptance.

## Source and evidence

| Item | Exact reference |
| --- | --- |
| Isolated task branch | `qual/p13-sdk-boundaries-20261208` |
| Original #888 parent | `be4eecd2b69f2761e1022413b6110f7fde125d4a` |
| Refreshed #888 parent | `1717079d74ac65a78de663e2cc3e0134261f06bf` |
| Main included by that parent | `ed1f19d13cb45c31cc42dff7f79a1c326bfa1cb3` |
| Final executed source, clean before and after | `44ecb5b4c46809a4306d6775e4efe9ee595d3271` |
| Published source with identical Git tree | [`c874dc8edeb420535af06edd4f3cd11b014c0be4`](https://github.com/djshellshoxxx/GhostPay/commit/c874dc8edeb420535af06edd4f3cd11b014c0be4) |
| Final receipt | [sdk-boundaries.json](p13-sdk-boundaries-20261208/sdk-boundaries.json) |
| Readable generated result | [sdk-boundaries.md](p13-sdk-boundaries-20261208/sdk-boundaries.md) |
| Canonical receipt SHA-256 | `3c9fae0ff11a490c956f68ef88c814869133d0f952556ec3ac82f8293dc5e047` |
| Execution | Node `v24.22.3`, Linux x64; `170.799` seconds |
| Dependency pins | `@zama-fhe/sdk` **3.7.1**, `@fhevm/sdk` **0.13.2**, TFHE WASM **1.5.3** |
| TFHE WASM | 4,997,890 bytes; SHA-256 `dd349c2e34834527890a80e1b70bf5ee57a02aabb7f65e32a1bca654db9201ec` |
| Validation commands and logs | [validation.json](p13-sdk-boundaries-20261208/validation.json) |

The parent advanced during qualification. Its owner's checkpoint/count/concurrent-writer/stale-report fixes and merged main changes were incorporated without rewriting that branch. The earlier completed run at `d1c5ca0a521d8816ff7fc91267d354902f2aa7de` is retained as [pre-parent-sdk-boundaries.json](p13-sdk-boundaries-20261208/pre-parent-sdk-boundaries.json), digest `c4a29c298108bd6f2dfe6ee128806eaa660eff9c6764f1471b37c7307deacd5a`. The final report was generated again from the clean merged source. Later handoff/evidence-only commits do not replace the report's recorded source SHA.

The runner rebuilds both `invoice-schema` and `confidential-amounts` before importing the adapter. Its receipt binds the git SHA, clean-tree state, lockfile, installed package metadata, TypeScript compiler, qualification files, production source and freshly executed JavaScript, relevant upstream SDK source/executed files, and pinned WASM bytes. It checks source/build hashes again after execution. The receipt digest detects changes; it is not an authenticated independent audit attestation. Dependency integrities are recorded in the receipt; no pin was changed.

Command-line Git push credentials were unavailable, so the connected GitHub API published the same commits with new commit metadata. Every published Git tree was checked for exact equality with the corresponding local tree. [publication.json](p13-sdk-boundaries-20261208/publication.json) maps the original execution SHAs to their published equivalents and retains the original commit objects for exact SHA recovery after fetching the published branch. The reports retain their original execution SHAs and have not been resealed or rewritten to claim execution at the publication commits.

## Results and their meaning

| Tested boundary | Observed result | Qualification |
| --- | --- | --- |
| Strict qualification deserializer | Canonical proof accepted; 8/8 malformed raw inputs refused | Passed locally |
| Pinned SDK raw parser | 6/8 malformed encodings accepted | **Blocked** |
| Raw encoding versus handle identity | All six accepted variants deserialize to the original canonical object and produce a different SDK handle | Ambiguity reproduced |
| Real TFHE verification and decryption | Original proof, one-zero-byte suffix, and concatenated proof all verify and decrypt | Three successful local controls |
| Wrong raw-proof metadata | Changed contract, user, and chain all refused during verification; canonical encoding still accepted structurally | 3/3 expected refusals |
| Final attested `inputProof` signatures | Three positives accepted; fourteen negatives refused by the actual pinned verifier | Passed for local fixtures |
| GhostPay adapter with injected SDK outputs | 9/9 positive/format/error controls; 182/188 malformed outputs accepted, 6 refused | **Blocked** |

### 1. Raw serialized TFHE proof

The actual `@fhevm/sdk` parser, `parseTFHEProvenCompactCiphertextList`, calls the TFHE deserializer and reads ciphertext count/types. It is a structural parser, not a cryptographic verifier. Its deserializer accepts a valid serialized prefix and ignores the appended bytes in the six cases below. The SDK's `toZkProof` handle derivation hashes the full submitted byte sequence, so equal decoded proof objects can have different input handles.

| Mutation | SDK parser | Strict helper | Round-trip equals original | Handle equals original | Separate verify/decrypt |
| --- | --- | --- | --- | --- | --- |
| Append one zero byte | Accepts | Refuses | Yes | No | Passed |
| Append one nonzero byte | Accepts | Refuses | Yes | No | Not run |
| Append sixteen zero bytes | Accepts | Refuses | Yes | No | Not run |
| Append sixteen nonzero bytes | Accepts | Refuses | Yes | No | Not run |
| Append 4,096 nonzero bytes | Accepts | Refuses | Yes | No | Not run |
| Concatenate the proof with itself | Accepts | Refuses | Yes | No | Passed |
| Remove the last byte | Refuses | Refuses | Not applicable | Not applicable | Not run |
| Prefix a nonzero byte | Refuses | Refuses | Not applicable | Not applicable | Not run |

This demonstrates encoding/identity ambiguity. It does not demonstrate a forged proof, a signature bypass, a relayer/coprocessor accepting a transaction, or live settlement. Successful verification/decryption was executed only for the original and the two named mutations; the other rows explicitly retain `null` for that observation.

The fixture is one fresh local proof for `2^64 - 1`, using a locally generated CRS with 64-bit capacity. Its local input budget is 1 MiB and is not proposed as the production protocol limit. The seed `20261208888800012026120888880001` fixes metadata/mutation inputs, not the SDK's cryptographic randomness. Keys, raw proof buffers, and signatures are not stored in the receipt.

### 2. Final attested SDK `inputProof`

The final envelope has a different contract: handle count, signature count, 32 bytes per handle, 65 bytes per signature, then variable-length `extraData`. The generic SDK parser deliberately preserves that extra data. Therefore, a blanket rule rejecting every final-envelope suffix would incorrectly reject valid signed extra data.

The pinned one-`euint64` node/web encrypt route emits `00` as extra data; the local cleartext route emits the 32-byte value followed by `00`. The output-shape oracle is explicitly limited to those routes. Separately, the signature harness accepts a correctly signed variable-length extra-data control, proving that the generic envelope and the narrower route contract are treated separately.

The signature harness invokes the actual `@fhevm/sdk` `verifyInputProof` with fresh local EIP-712 signatures and real `viem` recovery. Positive controls cover one signer, signed variable-length extra data, and a two-signer threshold. Negative cases cover appended zero/nonzero bytes with an old signature, removed extra data, changed handle/user/contract/host chain/gateway chain/verifying contract, unknown signer, insufficient signatures, duplicate signer, corrupted signature, and missing access binding.

Signer registry and threshold reads use explicit in-memory fixtures. The handles are format-valid fixtures; these tests do not establish coprocessor validation of a real TFHE proof or authenticated live registry state.

### 3. GhostPay adapter output contract

The harness executes the compiled `createZamaSdkPort` and `ZamaBackend.encryptAmount`, with injected SDK modules returning synthetic outputs. The adapter currently selects `encryptedValues[0]`, rejects an undefined first handle, and forwards the proof. It does not fully enforce the return-array cardinality, handle encoding/type/chain/index, proof envelope shape, or embedded-handle binding at this boundary.

Thirty named malformed cases run under each of the node and web route labels, plus 128 seeded mutations (`0x888371`): 188 cases total. They cover missing/extra handles, wrong result types, malformed handles, wrong chain/type/version/index, missing/nonhex/truncated proofs, inconsistent counts, mismatched embedded handle, and route-specific extra-data errors. Six cases are refused; 182 pass through this adapter. The nine controls cover valid node/web/cleartext outputs, multiple signatures, generic extra-data preservation, and fixed-message handling of an SDK rejection with request-option forwarding.

These are robustness findings for an injected SDK response. The format fixtures use synthetic signatures and do not imply that the actual SDK or a relayer issued those outputs. Higher-level qualification composition adds handle checks and is not represented as bypassed. The node/web labels both execute in Node; they are not native-browser qualification. The aborted-signal fixture checks forwarding and error handling, not demonstrated cancellation of a real encryption operation.

## Repairs and regression protection

The strict deserializer repair is confined to [tfhe-provenance.mjs](../../packages/confidential-amounts/qualification/tfhe-provenance.mjs):

- Require a positive `bigint` limit and reject oversized input before deserialization/allocation.
- Compare the complete canonical serialization with the input, including byte-view offsets and same-length differences.
- Free an allocated list exactly once after mismatch or serialization failure, preserving the original refusal if cleanup also throws.
- Transfer ownership to the caller on success.

The regression first failed against #888's original helper: 3 passed, 8 failed. After the repair, the focused strict/provenance run passed all 15 tests, including 2,048 instrumented mock rejection cycles with matching deserialize/free call counts; real WASM containment is recorded separately in the boundary run. [Red](p13-sdk-boundaries-20261208/strict-red.tap) and [green](p13-sdk-boundaries-20261208/strict-green.tap) evidence is retained.

The report verifier rejects incomplete or contradictory observations, missing exact case IDs, missing source bindings, and mismatched derived verdicts. Markdown is generated only after receipt verification, and identity-divergence claims derive from validated observations. An independent AI-assisted review caught a reporting gap; [the failing regressions](p13-sdk-boundaries-20261208/report-red.tap) and subsequent fixes are retained. The reviewer independently confirmed the repaired reporting suite and the completed pre-parent receipt. This is bounded engineering review, not an external security audit.

The standalone runner requires a clean committed tree and an exclusive new output directory. It rebuilds before import, refuses SDK HTTP fetches, records attempted fetch count, and distinguishes completed `blocked` evidence from an incomplete harness execution. It does not resume or reuse an existing output directory. Unit tests verify argument/output-directory refusal and ensure detector failures cannot become passing security results.

## Validation

| Command or check | Actual outcome |
| --- | --- |
| Standalone clean-source qualification | Exit 1, complete **BLOCKED** receipt; zero SDK HTTP fetch attempts |
| `npm test -w @ghostpay/confidential-amounts` | 112 Node tests passed (29 new + 83 existing); 707 Vitest tests passed; 1 existing conditional skip |
| Package build | Passed, both in the standalone runner and package test command |
| Package typecheck and lint | Passed |
| `node scripts/agent/package-map.mjs --check` | Passed |
| `bash scripts/scan-secrets.sh` | Passed |
| Diff whitespace and scope checks | Passed; no task-owned production, contract, app, dependency, or activation changes |

The skipped test compares TypeScript ABI selectors with generated Hardhat artifacts, which are absent in this environment. No tests were newly skipped or weakened. Production coverage remains 99.32% statements, 96.68% branches, 100% functions, and 99.94% lines. Passing harness/unit tests confirm the detectors and expected behavior; the standalone qualification correctly remains blocked by the observed boundary failures.

Logs in the evidence directory normalize local checkout/scratch paths and remove ANSI formatting and trailing whitespace. `validation.json` records commands, exit codes, counts, and original/retained log hashes. Both qualification JSON receipts are copied byte-for-byte.

## Reproduction

Use the recorded source commit for exact reproduction, or a later clean checkout for a new source-bound observation. With the repository's pinned dependencies installed:

```bash
npm ci --ignore-scripts --no-audit --no-fund --workspace @ghostpay/confidential-amounts --include-workspace-root
npm run build -w @ghostpay/invoice-schema
npm test -w @ghostpay/confidential-amounts
node packages/confidential-amounts/qualification/sdk-boundaries/run.mjs /tmp/ghostpay-sdk-boundaries-new-run
```

The output directory must not already exist. Exit 0 means all measured local boundaries passed; exit 1 means completed evidence is blocked; exit 2 means a harness error/incomplete run. At the recorded source, exit 1 is the expected result.

Verify the saved receipt without rerunning cryptography:

```bash
node --input-type=module - <<'NODE'
import { readFileSync } from 'node:fs';
import { verifyBoundaryReport } from './packages/confidential-amounts/qualification/sdk-boundaries/report.mjs';
const receipt = JSON.parse(readFileSync('docs/handoffs/p13-sdk-boundaries-20261208/sdk-boundaries.json', 'utf8'));
console.log(verifyBoundaryReport(receipt));
NODE
```

This verifies receipt integrity and internal evidence consistency. It does not authenticate the person who ran it or independently compare every recorded source hash with a remote repository.

## Remaining acceptance work and integration

1. The SDK/raw-proof owner needs canonical byte validation before proof bytes become handle identities or transport/attestation inputs. Acceptance must cover suffixes, concatenation, exact byte equality, bounded input, and valid cryptographic controls; normalization must not silently change an already-bound handle.
2. The GhostPay adapter owner needs a separately owned production return-contract guard for the exact pinned encrypt route: one valid `euint64` handle, correct chain/index/version, well-formed proof counts/length, matching embedded handle, and expected route extra data. Signature authentication and a generic variable-extra-data parser remain separate responsibilities.
3. Live relayer/coprocessor/KMS behavior, authenticated registry state, production network CRS, native browsers/Tor, sustained runtime qualification, and the external audit remain unqualified by this task. P13 activation and settlement gates remain unchanged.

The follow-up is stacked on #888 and does not modify its owner's branch. Relative to the refreshed parent, owned changes are the new `qualification/sdk-boundaries/**`, narrow strict-helper repair, package test-command wiring, and additive claim/handoff/evidence. The parent's Graphify fixes are preserved; this task does not claim to audit those fixes. No main merge, deployment, coordinator-lease takeover, or numbered mission advancement is included. Integration must follow the existing coordinator and required checks on the eventual integration SHA.

## Primary source locations

- [Pinned published @fhevm/sdk 0.13.2 package](https://registry.npmjs.org/@fhevm/sdk/-/sdk-0.13.2.tgz): `core/coprocessor/{InputProof-p,ZkProof-p,verifyInputProof,createCoprocessorEip712}.ts`, `core/modules/encrypt/module/api-p.ts`, and their executed `_esm` counterparts. Relevant file SHA-256 values are recorded in the final receipt.
- [GhostPay adapter](../../packages/confidential-amounts/src/backends/zama-sdk.ts), [backend](../../packages/confidential-amounts/src/backends/zama.ts), and [qualification implementation](../../packages/confidential-amounts/qualification/sdk-boundaries/).
- [Original #888 handoff](P13_TFHE_QA_20261208.md), retained with its owner's updates. Its broader browser/stress results are not counted as executions of this new SDK-boundary campaign.
