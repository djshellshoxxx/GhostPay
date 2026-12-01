# Feature Qualification Toolkit Implementation Plan

> For agentic workers: execute one reviewable toolkit slice at a time; separate parallel campaigns own separate new directories. Read the registry and worker guide before changing acceptance evidence.

**Goal:** Provide runnable, bounded, per-feature fuzz/stress/fault qualification and explicit missing-acceptance results for all authorized unfinished core/privacy work.

**Architecture:** One local Node coordinator runs trusted feature campaigns in isolated child processes, records source/seed/config and outcomes, and never equates package/helper success with end-to-end completeness. Reuse repository source/test frameworks and existing deep test suites rather than fork runtime code or cryptography. Missing implementations and external/audit/recovery gates remain blocked.

**Tech stack:** Node >=22, existing Vitest/TypeScript/property tooling, synthetic in-memory fixtures; no new production dependency, network service, contract or CI workflow.

**Spec:** User instruction 2026-12-01; `docs/specs/advanced-privacy/COMPOSITION.md` and per-track engineering/developer specs.

## Global constraints

- Preserve AGENTS.md's November 25 directive, all ten exclusions, testnet restrictions, current runtime flags and independent recovery.
- No deployed/third-party target, real keys, credentials, remote proving or live wallet/RPC/service calls. Tests use local/in-memory fixtures.
- Seed, case count, worker/concurrency, duration/output/resource limits and source identity must be explicit and replayable.
- Fail, timeout, blocked, skipped and passed are distinct; unsupported/missing checks never count as passed or complete.
- A campaign certifies only its named tested assertions. Feature completion also needs all declared acceptance and independent evidence gates.
- User requested Haiku workers. Installed CLI launch returned credit-balance error before model work; do not claim Haiku work or substitute a model without the user's answer.

## File ownership and slices

1. **Shared runner and contracts**: new `tools/feature-qualification/{run.mjs,registry.mjs,lib/*.mjs,tests/*.test.mjs}`; coordinator. Write meaningful failing runner tests before implementation. Cover malformed selectors/config, path containment, deterministic seeds, failure/timeout propagation, bounded output, cancellation and fail-closed completion reporting.
2. **Core campaigns**: new `tools/feature-qualification/campaigns/core/` only; assigned worker after model decision. Cover invoice/QR, payment/evidence, recovery/key authority, vault/retention; map current existing tests and distinguish donor-only fixes.
3. **Network/composition campaigns**: new `tools/feature-qualification/campaigns/network/` only; assigned worker. Cover scan/PIR/transport/evidence, consent/cancellation/composition input guards, metadata policy. No edits to active executor/scanPrivacy source.
4. **Shielded/confidential campaigns**: new `tools/feature-qualification/campaigns/settlement/` only; assigned worker. Cover exact note/context/accounting, wrong chain/asset, encrypted-zero payment, manifest/authority/expiry and unknown-state expectations where existing APIs support them. No crypto implementation or protocol activation.
5. **Discovery and coverage inventory**: `docs/testing/feature-qualification/`, additive AGENTS/WORKFLOW links, handoff and registry. Every authorized feature gets campaign/suite mappings, resource parameters, requirements and explicit missing browser/contract/service/audit gates. Excluded products receive no completion campaigns.
6. **Qualification and review**: runner self-tests, actual new campaigns, bounded fuzz/stress profiles, repeatability and deliberate failing-fixture checks; independent review; report exact results, active source defects and unavailable environments; commit/push without changing main/lease.

## Planned profiles and evidence

Smoke uses small deterministic samples; qualification increases fuzz cases and mutation/scheduling breadth; stress repeats under finite time/concurrency limits. Values are validated against hard caps. The registry owns per-feature acceptance/gaps and permitted test entry points. Reports contain public source identifiers, seed, normalized options, per-check results and coarse timings, not raw test stdout or private fixtures. A command crash or missing test file cannot produce a green feature.

Implementation and execution evidence are recorded in `docs/handoffs/FEATURE_QUALIFICATION_TOOLS_20261201.md`; this plan records intended work, not executed passes.
