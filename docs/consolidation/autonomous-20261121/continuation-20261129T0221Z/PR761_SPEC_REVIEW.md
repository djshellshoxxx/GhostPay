# Independent #761 specification and scope review

Reviewed 2026-11-29 UTC by the independent qualification worker. **Approved on the specification/scope axis; no blocking source finding.** This is a read-only source review, not a formal GitHub approval or a claim that this reviewer executed native tests.

## Exact source

- Main: `0934ea094cb1db90293b74d2d1e9d9324e09a883`.
- Public #761 head: `c5a4e07ce7129a525f857d7c5a4e35c44b92422e`.
- Reviewed local current-main composition: `64ff0ff375a3ce1ca927cfcf28a6bee7038d4873`.
- Reviewed tree: `e8e52390e112ce80d098765229658e95ad40f566`.
- Composition parents: public #761 head, then current main.
- Original #300 donor: `137628961463fc5abd8b7927b2efe6b18a0a206a`.

I read current-main `AGENTS.md` and `docs/ai/STOP_WORK_20261125.md`, the candidate's `docs/handoffs/QUICK_HIDE_300_DISPOSITION_20261127.md`, the live #300 description, the donor's implementation and both original test files, and the mounted main `PrivacyControls` and `SensitiveContent` implementations. The comparison was `git diff 0934ea094cb1db90293b74d2d1e9d9324e09a883...64ff0ff375a3ce1ca927cfcf28a6bee7038d4873`.

## Findings

The complete diff is 147 added lines in three paths: `PrivacyControls.donor300.test.tsx`, the disposition document, and an additive `ACTIVE_WORK.md` claim. There are no production, workflow, dependency, contract, persisted-format or existing-test changes. No stopped product is developed, activated or imported.

| Requirement | Source review result |
| --- | --- |
| One-way quick hide | The actual mounted hide button is tested while revealed. Repeated Alt+Shift+H remains hide-only. Explicitly choosing the subsequently labeled reveal action restores the same input node and value. The obsolete permanent hide-only button is not reintroduced. |
| Accessible keyboard affordance | The revealed control advertises `Alt+Shift+H`. Disabled privacy mode exposes no hide button and does not consume the chord. The production physical-key fallback remains unchanged. |
| Ordinary typing and composition | All nine original donor parameter cases are retained: ordinary typing, missing Alt, missing Shift, another letter, Escape, Ctrl, Meta, composition, and repeat. Each preserves the revealed draft and does not consume the event. |
| Already handled events | The test preserves a draft after an already-prevented event. |
| Listener lifecycle | Unmount and privacy-mode disable stop consuming the chord; remount restores the hide action. |
| Masking, draft and focus preservation | The mounted Create invoice test checks removal of the memo from the live document and markup, focus on the safe privacy switch, unchanged preference bytes, the same seller public-session object, and restoration of the exact memo node/value after deliberate reveal. |
| Obsolete independent history design | No `PrivateHistory` path exists in current `apps/web/src`. Its separate reveal/unlock assertions are explicitly inapplicable to the integrated global-reveal design, not claimed as passing. No such component or obsolete hide-only behavior is revived. |
| Ownership and excluded products | The additive claim names only the new test and disposition paths plus its registry entry; #742's separate masking/focus files are untouched. All ten owner exclusions and required shared-core privacy protections remain binding. |

The change preserves useful donor regression intent without changing the requested product behavior. It does not independently prove every recovery-material or transaction-authority invariant: this candidate leaves their production implementation unchanged, and broader qualification remains separate. Browser/OS delivery of the shortcut is not established by this source review.

## Integration boundary

The root coordinator separately reported 43/43 focused tests, all-library build, typed changed-file lint, full web typecheck and whitespace checks on this exact composition. Those are root execution results; this review did not rerun them. The standards/source-preservation review belongs to the other independent worker. Publishing the exact reviewed composition still needs the normal fresh hosted checks, ownership coordination and explicitly released cooperative lease before any main merge. No check, security finding or release requirement is waived by this review.
