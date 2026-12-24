# P13 confidential-amounts audit fixes port — 2026-12-03

Branch `privacy/p13-audit-fixes-20261203` from main `09af80e3`. Lead-directed split of #840: this branch carries only
the #678 P13 maintenance (`nodata/eloquent-shannon-gfv6t9` `6dd97323`, five commits cherry-picked with `-x`) plus the
provenance address-rule fix from the #840 independent review. The package stays dormant: no app imports it, the
shipped manifest pins no GhostPay contract, and mainnet chains are refused.

Conflicts: `docs/ai/ACTIVE_WORK.md` only (both entries kept). Main's later `store.test.ts` fix is retained.

Checks: `npm test -w packages/confidential-amounts` 409/409 with unchanged coverage thresholds; typecheck and lint
pass. Hosted CI pending. AI-assisted review only; not an external audit.
