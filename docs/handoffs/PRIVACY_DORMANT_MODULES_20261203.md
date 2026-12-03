# Near-finished privacy modules port — 2026-12-03

Branch `privacy/dormant-modules-20261203`, from main `09af80e3`. Owner-authorized selective completion of near-finished
privacy work (not a blanket reactivation; see [STOP_WORK_20261125](../ai/STOP_WORK_20261125.md)). None of the ten stopped
products is touched. Integration and merge belong to the lead integration session.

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

## Not done here

Hosted CI, native-browser execution of `apps/web/e2e/invoice-timestamp-retention.spec.ts`, and release qualification
remain open. This is AI-assisted work and review, not an external audit.
