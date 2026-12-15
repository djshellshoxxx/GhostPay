# Copy-Paste Prompt for Claude Fable (`GP-SYSTEM-INVARIANTS-B`)

Use this prompt directly with Claude Fable to minimize token usage. All repo inventory, peer PR diffs (`#885`, `#898`, `#900`, `#908`, `#914`, `#920`, `#928`), production call-site audits, and minimized reproductions are already pre-extracted.

---

```text
Mission: GP-SYSTEM-INVARIANTS-B — Architectural & Safety Decisions for 6 Pre-Isolated GhostPay Invariant Boundaries.

Token-saving rules:
- DO NOT scan the repository, grep all files, re-inspect open PRs, or re-run the full test suite.
- Read ONLY these 7 compact files first:
  1. docs/handoffs/GP-SYSTEM-INVARIANTS/FABLE_HANDOFF.md
  2. docs/handoffs/GP-SYSTEM-INVARIANTS/evidence/FABLE-P1.md
  3. docs/handoffs/GP-SYSTEM-INVARIANTS/evidence/FABLE-P2.md
  4. docs/handoffs/GP-SYSTEM-INVARIANTS/evidence/FABLE-P3.md
  5. docs/handoffs/GP-SYSTEM-INVARIANTS/evidence/FABLE-P4.md
  6. docs/handoffs/GP-SYSTEM-INVARIANTS/evidence/FABLE-P5.md
  7. docs/handoffs/GP-SYSTEM-INVARIANTS/evidence/FABLE-P6.md
- Open a production source file ONLY at the exact cited line range if a specific question cannot be answered from the embedded excerpt.
- Respect all GhostPay owner stop-work directives (static GitHub Pages, noncustodial, testnet-only beta; no hosted relayers, no stopped features F01/F02/F04/F08/F09/F11/F12/F13/F14/P07). Do not merge to main or modify other workers' active PR branches unless explicitly instructed.

For each of FABLE-P1 through FABLE-P6 (in priority order 1 → 6), output concisely:
1. Decision: FIX_BEFORE_BETA | ACCEPT_DOCUMENTED_LIMIT | POLICY_CLARIFICATION_NEEDED.
2. Exact invariant & security rationale (compare concrete fix options and trade-offs, e.g., lock ordering, crash rollback, metadata/RPC leakage, false-certainty risk).
3. Minimal surgical production diff specification (exact file, lines, guard/state transition) OR exact beta-limit wording if accepted.
4. Target owner PR routing (#920, #885, #914, #898/#900/#907-lane-B, #908, core scanner) and exact acceptance test assertion to flip in `apps/web/src/test/system-invariants/interleavings.test.ts`.

Do NOT re-analyze routine defects INV-C04/INV-C05/INV-C06 or refuted INV-C09 — those are already routed in FINDINGS.md.
```
