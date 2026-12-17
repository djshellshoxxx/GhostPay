# Scope reconciliation: owner scope of 2026-12-15

Documentation only. No runtime, dependency, contract or workflow change. Source pin: main `d428dffc57472149bf64bfced016965a972e3b7a`, stacked on the owner-scope document from PR #1008 (`docs/ai/OWNER_SCOPE_20261215_PPV2_HOLD.md`). Written 2026-12-16.

The owner scope is the authority. This file only records which older material it qualifies. It deletes nothing and decides nothing new. Where an older document says to build, finish, harden or activate a stopped item, read that instruction as history.

## How older material is classified

| Area | Owner decision (2026-12-15) | Older material | Disposition now |
| --- | --- | --- | --- |
| P13 confidential amounts, FHE and hybrid FHE (`packages/confidential-amounts`, `packages/confidential-contracts`, `docs/future/modules/P13-confidential-amounts/`) | FHE and hybrid FHE development canceled | Specs, implementation record, TFHE qualification and soak evidence, completion prompts | Preserved and dormant. No extension or activation. Evidence stays citable as evidence only. |
| P14 custom shielded pool (`packages/pool-circuits`, `pool-contracts`, `pool-prover`, `pool-sdk`, `pool-relayer`, `docs/agent-results/zk-p14/`) | Custom P14 circuits, settlement protocols and contracts frozen | Pool specs, the insecure dev ceremony notes, audit-fix and qualification records | Frozen. No new development. The insecure-ceremony warnings stay. |
| Privacy Pools adapter (`packages/external-pools-privacypools`) | Privacy Pools v2 selected; integration paused until official SDK access; do not recreate or substitute | Adapter README, hardening and fuzz work | Preserved and dormant. It predates the decision, is not the v2 integration and must not stand in for it. |
| RAILGUN adapter (`packages/external-pools-railgun`) | Deferred | Adapter README, hardening work | Preserved and dormant. |
| Shared external-pool interface (`packages/external-pools`) | Protocol-independent interfaces may continue only if useful to the wider app, dormant, with no settlement claim | Interface and review code | Dormant. Keep wording free of confidential-settlement claims. |
| Selective disclosure (`packages/selective-disclosure`) | Not named by the decision | Design notes that defer hidden-value proofs to P13 or P14 | Unchanged. Those deferrals now wait on an owner decision. |
| Standard-payment beta | Continue: recovery, encrypted backups, payment reliability, security remediation, release gates (P0); wallet, invoices, receipts, reconciliation, UI, Tor, portable modules (P1); performance, accessibility, mobile (P2) | Stop-work directive of 2026-11-25 and shared-core privacy clarification | Both still bind. The 2026-12-15 scope adds to them. |

## Edits made in this change

- Status notes under the title of the ten package READMEs and four P13 documents above. Each links the owner scope and this file. Nothing below the notes was changed.
- `README.md`: a short scope-update section before "Status", and a dormant-or-paused note on the privacy-options bullet.
- `AGENTS.md`, `CLAUDE.md`: a pointer to the owner scope. The 2026-11-25 text is untouched.
- `docs/INDEX.md`: a current-scope line above the reading order.
- `docs/ai/HANDOFF.md`: refreshed source pin and open-work counts.

## Deliberately not changed

- Frozen evidence and audit text (`docs/audits/`, `docs/qualification/`, `docs/handoffs/`, `docs/agent-results/`, the P13 `evidence/` folder, `docs/ai/ACTIVE_WORK.md` entries). Historical claims stay as written.
- `docs/ai/ACTIVE_WORK.md` is the single claim ledger and is edited by every worker; no old claim was reworded here.
- No ADR entry. An ADR for the owner decision needs the next free number, and PR #990 (owner cryptographic direction) is still open. Add it when #990 is resolved.
- No deletion of branches, archive refs or evidence.

## Open items for the owner or lead

1. Merge order: this change is stacked on PR #1008 and should follow it.
2. ADR number for the 2026-12-15 decision (see above).
3. PR #990 (owner cryptographic direction and future roadmap) is open and was not compared with this scope here. Reconcile the two before either merges.
4. Release-exclusion check: source absence is not proof. The emitted lean Pages artifact still needs a check that no paused or canceled module ships or is reachable (see `docs/ai/STOP_WORK_20261125.md`).
