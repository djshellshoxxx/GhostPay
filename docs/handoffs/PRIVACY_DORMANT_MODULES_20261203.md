# Near-finished privacy modules port — 2026-12-03

Branch `privacy/dormant-modules-20261203` (PR #840), from main `09af80e3`. **Status: owner decision package, do not
merge.** Lead review found owner records that block merge: spec 19 "Not implemented here" defers persistent timestamp
cleanup (#383/#587) until after the v1.0 beta without new owner approval, and the tracker holds #558/#559 as dormant
future modules ("do not merge"); the P06 keystore (#830) awaits owner review. The P13 item moved to PR #844
(`privacy/p13-audit-fixes-20261203`), which is the mergeable part. This branch still carries the P13 merge commit; it is
superseded by #844. None of the ten stopped products is touched.

| Item | Source PR / head | Disposition | Production caller |
| --- | --- | --- | --- |
| P13 confidential-amounts audit fixes A1-A11, B1-B10 | #678 `nodata/eloquent-shannon-gfv6t9` `6dd97323` | Merged; only `docs/ai/ACTIVE_WORK.md` conflicted (both entries kept). Main's later `store.test.ts` fix is retained. | None (package is not imported by any app) |
| P08-A04 local-history coverage classifier | #559 `feature/p08-local-history-coverage` `0419d360` | Ported with SPEC and handoff | None (`src/future/`, not exported) |
| P06 existing key-role inventory | #558 `qualification/p06-existing-role-inventory-20261123` `d2429260` | Ported with SPEC and handoff. Type-only imports; no keystore or derivation change (owner review of #830 still pending). | None |
| Invoice registration-time cleanup | #383 `feature/ghostpay-invoice-timestamp-retention-20261121-5ceb` `cfa8131b` | Ported (single commit). Locale/security-key conflicts resolved additively. `docs/privacy-release/` does not exist on main, so its STATUS/v11-04 edits were dropped and the evidence moved to [this directory](retention-invoice-time-20261121.md). | Ledger control, default-off consent per unlocked scope, preview then confirm |

## Persisted-format conditions for #383

The vault document gains version 4 and `RegisteredInvoice` version 2 (`registeredAt: null`). Conditions set for this port:

- Old documents load and migrate losslessly: `reconciliation-retention.migration.test.ts` encrypts v1, v2 and v3 fixtures
  with the unchanged v1 envelope, reads them, and checks the cleaned result equals the original apart from `version` and
  `registeredAt` (v2 gains `invalidatedAt: null`, as on any existing v2-to-v3 upgrade).
- Ordinary writes keep version 3; a version-4 document never downgrades and keeps its removed times.
- Unknown versions (0, 5, 99, -1, 4.5, "4", null) and removed-time rows inside v2/v3 documents are refused on read,
  preview and import without a write.
- Nothing deletes records: only the local `registeredAt` field is cleared after explicit consent and confirmation.
- PR #587 (vault v5, held) is not required.
- Compatibility boundary: older builds cannot open a version-4 vault. The control states this before approval.

## Review fixes applied for owner review (2026-12-03)

- Import writes version 4 only when merged rows include a removed time; the preview reports `upgradesFormat`, the ledger and
  tag-archive restore require a separate acknowledgement, and activation refuses a newly upgrading merge the preview did
  not disclose.
- A committed cleanup is always reported as done; Cancel is hidden while the write is in flight.
- Completion copy says earlier encrypted copies may still contain the times; es/ja/ar strings are machine-drafted like the
  rest of those catalogs.
- Migration tests exercise every writing API on refused documents and assert zero writes, including the older-reader
  boundary (simulated with a newer-than-known version, the same refusal path).
- ADR-LOG addendum (proposed) and user-guide backup note; donor evidence JSON dropped, donor claims marked historical.

## Not done here

Hosted CI, native-browser execution of `apps/web/e2e/invoice-timestamp-retention.spec.ts`, and release qualification
remain open. This is AI-assisted work and review, not an external audit.
