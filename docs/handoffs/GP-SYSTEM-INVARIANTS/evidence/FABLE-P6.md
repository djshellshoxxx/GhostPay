# Evidence Bundle: FABLE-P6 (`FABLE-INV-06` — Formal Liveness vs Missed-Payment Boundary)

- **Priority:** 6 (Scanner checkpoint liveness vs missed-payment safety under reorgs & unreadable vault)
- **Risk class:** Formal liveness/safety boundary in scanner checkpoint persistence (`scanClient.ts` + `reconciliationVault`)
- **Base SHA:** `e0ddf7598fdadd266a674d96f9126107174cbea1` (`origin/main`)
- **Source lines & verbatim excerpts:**
  - `apps/web/src/lib/scanClient.ts:613-623`:
    ```ts
    const resumed = p.cursor.last !== undefined;
    if (canSaveCheckpoint && await p.onPageMatches?.(pageMatches, {
      from: pageFrom, through: res.cursor.last?.number ?? pageFrom - 1n, finalizedThrough, resumed, deep: p.deep === true,
      canonicalHash: (height) => canonicalHashAt(p, height),
      retryFrom: (height) => {
        const retry = height > pageHead ? pageHead + 1n : height;
        // A resumed scan may need to revisit a linked observation quarantined during an earlier interruption.
        if (retry >= 0n && (resumed || retry > finalizedThrough) && retry < persistenceFloor) persistenceFloor = retry;
        if (retryHeight === undefined || retry < retryHeight) retryHeight = retry;
      },
    }) === false) canSaveCheckpoint = false;
    ```
  - `apps/web/src/lib/scanClient.ts:797-798` (`persistable`):
    ```ts
    if (retryHeight !== undefined && retryHeight < next) next = retryHeight;
    if (next < floor) next = floor;
    ```
  - Existing confirmed liveness characterization test: `apps/web/src/lib/reconciliationVault.replay.fuzz.test.ts:369-396` (already proves an unlinked quarantined `verified-router-scan` candidate that never re-verifies pins `retryFrom(300)` across 25 resumed runs until the invoice is removed or the block is replaced).
  - Related security register entry: `docs/engineering/SECURITY_FINDINGS.md:31` (`LATE-M1` — unreadable vault blocks checkpoint saving fail-closed).

## Exact Reproduction Command (Existing Confirmed Pin Characterization)
```bash
npx --workspace apps/web vitest run src/lib/reconciliationVault.replay.fuzz.test.ts -t "characterises the pin"
```

## Two Specific Formal Questions for Fable
1. **Safety (`!resumed` floor clamp):** When a non-resumed scan (`p.cursor.last === undefined`, starting at block `floor`) invokes `retryFrom(h)` for a quarantined observation at `h < floor` and `h <= finalizedThrough`, line 620 does NOT lower `persistenceFloor`, so line 798 clamps the saved checkpoint `next >= floor` — skipping `h`. Confirm whether this is intentionally scoped to "never drag a fresh manual-range scan behind its user-requested start block" or whether a quarantined vault record below `floor` can be missed after a fresh scan overwrites the checkpoint.
2. **Liveness (infinite retry pin):** `reconciliationVault.replay.fuzz.test.ts:369-396` confirms an unlinked quarantined `verified-router-scan` candidate that stops verifying pins `retryFrom` forever on resumed scans until the invoice is deleted. Should beta retain this fail-closed pin (no silent drop), or cap retries / surface an explicit user dismissal control?
