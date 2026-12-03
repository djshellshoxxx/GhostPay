# P13 — FHE + ZK research and engineering decision proposal
Date: 2026-12-03. Status: research only; no activation, deployment, contract changes or new privacy claims authorized.

## Decision
Complete CT-1 FHE first with its native mandatory ZK input proofs. Do not market this as a separate stronger privacy mode. Preserve independent ZK settlement as the second planned adapter. A fourth hybrid mode is conditional on a reviewed existing protocol demonstrating additional user-relevant guarantees, compatible asset accounting, recovery, licensing and practical browser costs. No custom cryptography or cross-protocol bridge is proposed.

## Evidence and repository baseline
- Existing candidate privacy/p13-audit-fixes-20261203, PR #844; packages/confidential-amounts/src/backends/zama-sdk.ts blob 7564d91512c8197aa8124796682dc9a8e5f5aadc calls pinned SDK 3.7.1 encrypt with euint64, contractAddress and userAddress and returns handle plus inputProof. Live RPC/relayer qualification explicitly unverified. Public decryption returns a separate decryptionProof. Do not confuse either proof with a proof of every computation or with shielded settlement.
- Zama whitepaper v3.1 (2025-06-30): https://raw.githubusercontent.com/zama-ai/fhevm/main/fhevm-whitepaper.pdf — FHE, threshold MPC and ZK proofs of knowledge already coexist; coprocessors and KMS remain dependencies.
- https://docs.zama.org/protocol/solidity-guides/smart-contract/inputs — encrypted input validation.
- https://docs.zama.org/tfhe-rs/fhe-computation/advanced-features/zk-pok — compact public-key encryption proofs and CRS assumptions.
- https://docs.zama.org/protocol/protocol/overview — host contracts, coprocessors, gateway, KMS and relayer.
- https://eips.ethereum.org/EIPS/eip-7984 — pointer-based confidential token interface; not itself a security proof; transfer events expose from/to; actual delivered amount must be verified.
- https://docs.openzeppelin.com/confidential-contracts/token — implementation documentation and inputProof/operator semantics.
- Knabenhans et al., vFHE, WAHC 2024, https://doi.org/10.1145/3689945.3694806 — integrity research and circomlib-FHE/zkOpenFHE prototypes; not evidence of drop-in TFHE settlement support.
- Atapoor et al., https://eprint.iacr.org/2024/032 — lattice SNARKs for verifiable FHE, research benchmark not GhostPay browser benchmark.
- Tremblay Thibault and Walter, CCS 2025, https://doi.org/10.1145/3719027.3765097 — proof of TFHE bootstrapping, reported under 20 minutes on AWS Hpc7a, about 200 kB proof and under 10 ms verification. Not an end-to-end payment benchmark.
- Systematic review, April 2026, https://doi.org/10.1145/3797902 — significant remaining gaps across verifiable encryption, computation and decryption. Scope differs from vendor-specific input proofs.
- https://docs.aztec.network/developers/docs/foundational-topics/state_management — example of private note architecture, not a compatible GhostPay adapter or authorization to add a chain.

## User-facing copy (only for qualified capabilities)
Standard: payment amount is public on-chain. Existing GhostPay invoice and destination protections still apply.
FHE — encrypted amounts with input proofs: supported token amounts are encrypted; zero-knowledge input proofs validate encrypted inputs. Public addresses and other transaction metadata may remain visible. External protocol computation and threshold decryption are required.
ZK — shielded settlement: proofs establish validity of private state transitions under the selected protocol. Only claim the specific verified confidentiality properties; deposits, withdrawals and other public metadata may remain visible.
Hybrid — research only: a distinct mode is unavailable unless an established reviewed construction adds a verified guarantee beyond native FHE input proofs. Do not show a selectable unavailable mode in shipped beta.

## Engineering handoff
Read SPEC.md, IMPLEMENTATION.md, COMMON.md, current main AGENTS.md, STOP_WORK, active ownership and existing #844/#816/#830 work. Reuse existing candidate with owner coordination; zero new branches/PRs for research. Keep FHE-first order and existing P13 acceptance IDs. Inventory exact pinned SDK and verifier versions, proof statement, trust assumptions, CRS/artifact provenance and decryption evidence. Compare official documentation to actual source and contract behavior. Document what is proven and what is only attested. Verify existing input-proof handling in authorized synthetic fixtures; check rejection of invalid or mismatched evidence, unsupported versions, cancellation, accounting and recovery. No new circuits or contracts without separate approval. Compare verifiable FHE research for scheme compatibility, independent audit, licensing, browser memory/time, proof size, gas and recovery. Use published benchmarks only as research context. If no established compatible construction passes the gate, retain three modes and record no-go; do not manufacture a fourth. If a candidate passes, submit a source-pinned ADR, threat model, acceptance matrix and explicit owner approval request before implementation. Require independent professional cryptographic review, full code/security/bug review, fuzz/stress/QA and exact-SHA post-merge checks for authorized work. No live funds or deployment. Preserve existing dormancy and scope restrictions.
