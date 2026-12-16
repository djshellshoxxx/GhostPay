import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { confirmRailgunBackup } from './backup.js';
import { buildInventory, decodeInventory, encodeInventory, type InventoryInput, type VerifiedRailgunInventory } from './inventory.js';
import { DEFAULT_SPEND_SAFEGUARD_POLICY, assertRailgunSpendSafeguards, type SpendSafeguardInput } from './safeguards.js';
import type { LocalEngineState } from './state.js';
import { ADDRESS_A, ADDRESS_B, FakeRestorePort, baseInput, digestN, errReason, fingerprintOf, txN } from './recovery.testutil.js';

const NOW = 1_800_000_100;
const FP = fingerprintOf(ADDRESS_A);
const verified = async (over: Partial<InventoryInput> = {}): Promise<VerifiedRailgunInventory> => decodeInventory(await encodeInventory(buildInventory(baseInput(over))));
/** Engine state of this wallet scanned from block 10 (the scan plan start) to `to` (R1: identity and lower bound). */
const L = (to: number | null, at: number | null, over: Partial<LocalEngineState> = {}): LocalEngineState =>
  ({ walletLoaded: true, scannedToBlock: to, scannedAt: at, walletFingerprint: FP, scannedFromBlock: 10, ...over });

async function input(over: Partial<SpendSafeguardInput> = {}, inv: Partial<InventoryInput> = {}): Promise<SpendSafeguardInput> {
  return {
    inventory: await verified(inv),
    chainId: 31337,
    backupConfirmation: await confirmRailgunBackup({ walletFingerprint: FP, port: new FakeRestorePort(), now: NOW - 50 }),
    openJournal: [],
    local: L(130, NOW - 10),
    headBlock: 140,
    now: NOW,
    restorePhase: null,
    ...over,
  };
}

describe('assertRailgunSpendSafeguards', () => {
  it('passes when every safeguard holds and reports the generic requirement statuses', async () => {
    const r = assertRailgunSpendSafeguards(await input());
    expect(r.chainId).toBe(31337);
    expect(r.flags).toEqual([]);
    expect(r.recovery.complete).toBe(true);
    expect(r.statuses['wallet-seed-backup']).toBe('verified');
    expect(r.statuses['poi-status']).toBe('present-unverified');
    expect(Object.isFrozen(r)).toBe(true);
  });

  it('blocks an inventory that was built locally but never decoded and verified', async () => {
    const i = await input();
    expect(await errReason(() => assertRailgunSpendSafeguards({ ...i, inventory: buildInventory(baseInput()) as VerifiedRailgunInventory }))).toBe('RECOVERY_SAFEGUARD_UNMET/INVENTORY_UNVERIFIED');
    expect(await errReason(() => assertRailgunSpendSafeguards({ ...i, inventory: { ...i.inventory } }))).toBe('RECOVERY_SAFEGUARD_UNMET/INVENTORY_UNVERIFIED');
  });

  it('blocks until the seed-phrase backup confirmation for this exact wallet is recorded', async () => {
    const i = await input();
    const c = i.backupConfirmation!;
    for (const bad of [null, undefined, { ...c }, { ...c, walletFingerprint: digestN(5) }, { ...c, method: 'user-clicked-ok' }, { ...c, confirmedAt: NOW + 1 }, { ...c, confirmedAt: 0 }, 'yes']) {
      expect(await errReason(() => assertRailgunSpendSafeguards({ ...i, backupConfirmation: bad as never }))).toBe('RECOVERY_SAFEGUARD_UNMET/BACKUP_UNCONFIRMED');
    }
    // R1 (RG-REC-03): verified, but for another wallet or in the future
    const other = await confirmRailgunBackup({ walletFingerprint: fingerprintOf(ADDRESS_B), port: Object.assign(new FakeRestorePort(), { address: ADDRESS_B }), now: NOW - 50 });
    const future = await confirmRailgunBackup({ walletFingerprint: FP, port: new FakeRestorePort(), now: NOW + 1 });
    for (const bad of [other, future]) expect(await errReason(() => assertRailgunSpendSafeguards({ ...i, backupConfirmation: bad }))).toBe('RECOVERY_SAFEGUARD_UNMET/BACKUP_UNCONFIRMED');
  });

  it('blocks a chain the inventory does not cover, an incomplete inventory and a lost journal', async () => {
    expect(await errReason(async () => assertRailgunSpendSafeguards(await input({ chainId: 11155111 })))).toBe('RECOVERY_SAFEGUARD_UNMET/INVENTORY_INCOMPLETE');
    const missing = await input({ openJournal: [{ intentDigest: digestN(77), state: 'submitted' }] });
    expect(await errReason(() => assertRailgunSpendSafeguards(missing))).toBe('RECOVERY_SAFEGUARD_UNMET/INVENTORY_INCOMPLETE');
    expect(await errReason(async () => assertRailgunSpendSafeguards(await input({}, { journalCoverage: 'lost' })))).toBe('RECOVERY_SAFEGUARD_UNMET/INVENTORY_INCOMPLETE');
    expect(await errReason(async () => assertRailgunSpendSafeguards(await input({ chainId: 1 })))).toBe('MAINNET_REFUSED');
  });

  it('browser storage loss (no wallet in the engine) or an unfinished restore never authorizes spend', async () => {
    expect(await errReason(async () => assertRailgunSpendSafeguards(await input({ local: { walletLoaded: false, scannedToBlock: null, scannedAt: null } }))))
      .toBe('RECOVERY_SAFEGUARD_UNMET/RESTORE_REQUIRED');
    // R1 (RG-REC-03): a loaded engine that does not name this wallet
    expect(await errReason(async () => assertRailgunSpendSafeguards(await input({ local: L(130, NOW - 10, { walletFingerprint: fingerprintOf(ADDRESS_B) }) }))))
      .toBe('RECOVERY_SAFEGUARD_UNMET/ENGINE_WALLET_MISMATCH');
    for (const phase of ['restore-required', 'balances-unverified', 'reconciling'] as const) {
      expect(await errReason(async () => assertRailgunSpendSafeguards(await input({ restorePhase: phase })))).toBe('RECOVERY_SAFEGUARD_UNMET/RESTORE_REQUIRED');
    }
    expect(() => assertRailgunSpendSafeguards({ restorePhase: 'restored' } as never)).toThrow();
    expect(await errReason(async () => assertRailgunSpendSafeguards(await input({ restorePhase: 'restored' })))).toBe('NO_ERROR');
    expect(await errReason(async () => assertRailgunSpendSafeguards(await input({ restorePhase: 'bogus' as never })))).toBe('INVALID_INPUT');
  });

  it('blocks while any intent may still be on chain (journal or inventory, submitted/included/unknown)', async () => {
    for (const state of ['submitted', 'included', 'mystery'] as const) {
      const i = await input({ openJournal: [{ intentDigest: digestN(1), state: state as never }] });
      expect(await errReason(() => assertRailgunSpendSafeguards(i)), state).toBe('RECONCILIATION_REQUIRED/UNRECONCILED_INTENTS');
    }
    // R1 (RG-REC-01): the open journal must list the inventory's pending intent (else the journal was lost: incomplete)
    const pendingIntent = { intentDigest: digestN(2), chainId: 31337, state: 'included' as const, everSubmitted: true, txHash: txN(2), nullifiers: [], includedBlock: 90 };
    const pendingInInventory = await input({ openJournal: [{ intentDigest: digestN(2), state: 'included', everSubmitted: true }] }, { intents: [pendingIntent] });
    expect(await errReason(() => assertRailgunSpendSafeguards(pendingInInventory))).toBe('RECONCILIATION_REQUIRED/UNRECONCILED_INTENTS');
    expect(await errReason(async () => assertRailgunSpendSafeguards(await input({}, { intents: [pendingIntent] })))).toBe('RECOVERY_SAFEGUARD_UNMET/INVENTORY_INCOMPLETE');
    // R1 (W6-13): an inconsistent journal record (state contradicting everSubmitted) may be on chain
    const inconsistent = await input({ openJournal: [{ intentDigest: digestN(3), state: 'proved', everSubmitted: true }] });
    expect(await errReason(() => assertRailgunSpendSafeguards(inconsistent))).toBe('RECOVERY_SAFEGUARD_UNMET/INVENTORY_INCOMPLETE');
    // intents that never left the device do not block
    expect(await errReason(async () => assertRailgunSpendSafeguards(await input({ openJournal: [{ intentDigest: digestN(3), state: 'proved' }] })))).toBe('NO_ERROR');
  });

  it('blocks when the last full scan is missing, behind known activity, stale or inconsistent with the head', async () => {
    const cases: [Partial<SpendSafeguardInput>, string][] = [
      [{ local: L(null, null, { scannedFromBlock: null }) }, 'SCAN_INCOMPLETE'],
      [{ local: L(99, NOW) }, 'SCAN_INCOMPLETE'],
      [{ local: L(130, NOW, { scannedFromBlock: 11 }) }, 'SCAN_INCOMPLETE'],
      [{ local: L(130, NOW, { scannedFromBlock: null }) }, 'SCAN_INCOMPLETE'],
      [{ local: L(130, null) }, 'SCAN_STALE'],
      [{ local: L(130, NOW - DEFAULT_SPEND_SAFEGUARD_POLICY.maxScanAgeSeconds - 1) }, 'SCAN_STALE'],
      [{ local: L(130, NOW + 1) }, 'SCAN_STALE'],
      [{ headBlock: 130 + DEFAULT_SPEND_SAFEGUARD_POLICY.maxScanLagBlocks + 1 }, 'SCAN_STALE'],
      [{ headBlock: 129 }, 'SCAN_STALE'],
      [{ policy: { maxScanLagBlocks: 5, maxScanAgeSeconds: 600 } }, 'SCAN_STALE'],
    ];
    for (const [over, reason] of cases) {
      expect(await errReason(async () => assertRailgunSpendSafeguards(await input(over))), JSON.stringify(over)).toBe(`RECOVERY_SAFEGUARD_UNMET/${reason}`);
    }
    // a confirmed inclusion later than lastActivityBlock still counts as activity
    const later = await input({}, { intents: [{ ...baseInput().intents[0]!, includedBlock: 135 }] });
    expect(await errReason(() => assertRailgunSpendSafeguards(later))).toBe('RECOVERY_SAFEGUARD_UNMET/SCAN_INCOMPLETE');
    // exactly at the bounds passes
    const edge = await input({ headBlock: 130 + DEFAULT_SPEND_SAFEGUARD_POLICY.maxScanLagBlocks, local: L(130, NOW - DEFAULT_SPEND_SAFEGUARD_POLICY.maxScanAgeSeconds) });
    expect(await errReason(() => assertRailgunSpendSafeguards(edge))).toBe('NO_ERROR');
  });

  it('a missing creation block is flagged but does not block once a full scan from the deployment block is fresh', async () => {
    const chains = [{ chainId: 31337, creationBlock: null, lastFullScanBlock: 120, lastFullScanAt: 1_800_000_000, lastActivityBlock: 100 }];
    const i = await input({ local: L(130, NOW - 10, { scannedFromBlock: 0 }) }, { chains });
    expect(assertRailgunSpendSafeguards(i).flags).toEqual([{ chainId: 31337, flag: 'creation-block-missing' }]);
    // R1 (RG-REC-04): the engine must have scanned from the deployment block, not from the (unknown) creation block
    expect(await errReason(async () => assertRailgunSpendSafeguards(await input({}, { chains })))).toBe('RECOVERY_SAFEGUARD_UNMET/SCAN_INCOMPLETE');
  });

  it('rejects malformed input and policies', async () => {
    const i = await input();
    for (const bad of [{ ...i, headBlock: -1 }, { ...i, now: 1.5 }, { ...i, local: null }, { ...i, local: { walletLoaded: 'yes', scannedToBlock: 1, scannedAt: 1 } },
      { ...i, openJournal: 'x' }, { ...i, policy: { maxScanLagBlocks: 0, maxScanAgeSeconds: 600 } }, { ...i, policy: { maxScanLagBlocks: 10, maxScanAgeSeconds: 10 ** 9 } },
      { ...i, policy: null }, { ...i, openJournal: [{ intentDigest: 'x', state: 'proved' }] }, { ...i, openJournal: [{ intentDigest: digestN(1), state: 'proved', everSubmitted: 'no' }] },
      { ...i, journalRecordCount: -1 }, { ...i, policy: { ...DEFAULT_SPEND_SAFEGUARD_POLICY, maxBackupAgeSeconds: 10 ** 10 } }, { ...i, local: L(130, NOW, { scannedFromBlock: 131 }) }]) {
      expect(await errReason(() => assertRailgunSpendSafeguards(bad as never))).toMatch(/^INVALID_INPUT/);
    }
    expect(await errReason(() => assertRailgunSpendSafeguards(null as never))).toMatch(/^INVALID_INPUT/);
  });

  it('property: the gate passes if and only if every individual condition holds', async () => {
    const base = await input();
    const pendingInv = await verified({ intents: [{ intentDigest: digestN(2), chainId: 31337, state: 'submitted', everSubmitted: true, txHash: txN(2), nullifiers: [], includedBlock: null }] });
    await fc.assert(
      fc.asyncProperty(
        fc.record({
          confirmed: fc.boolean(), loaded: fc.boolean(), restored: fc.constantFrom<SpendSafeguardInput['restorePhase']>(null, 'restored', 'reconciling'),
          journalPending: fc.boolean(), inventoryPending: fc.boolean(), scanned: fc.integer({ min: 80, max: 200 }),
          ageSec: fc.integer({ min: -5, max: 1200 }), head: fc.integer({ min: 100, max: 260 }),
          ownWallet: fc.boolean(), scannedFrom: fc.integer({ min: 0, max: 20 }),
        }),
        async (c) => {
          const inp: SpendSafeguardInput = {
            ...base,
            inventory: c.inventoryPending ? pendingInv : base.inventory,
            backupConfirmation: c.confirmed ? base.backupConfirmation : null,
            local: c.loaded ? L(c.scanned, NOW - c.ageSec, { scannedFromBlock: c.scannedFrom, ...(c.ownWallet ? {} : { walletFingerprint: fingerprintOf(ADDRESS_B) }) })
              : { walletLoaded: false, scannedToBlock: null, scannedAt: null },
            restorePhase: c.restored,
            openJournal: c.journalPending ? [{ intentDigest: digestN(1), state: 'submitted' }] : [],
            headBlock: c.head,
          };
          const expectPass = c.confirmed && c.loaded && c.ownWallet && c.scannedFrom <= 10 && c.restored !== 'reconciling' && !c.journalPending && !c.inventoryPending &&
            c.scanned >= 100 && c.scanned <= c.head && c.head - c.scanned <= DEFAULT_SPEND_SAFEGUARD_POLICY.maxScanLagBlocks &&
            c.ageSec >= 0 && c.ageSec <= DEFAULT_SPEND_SAFEGUARD_POLICY.maxScanAgeSeconds;
          expect(await errReason(() => assertRailgunSpendSafeguards(inp)) === 'NO_ERROR').toBe(expectPass);
        },
      ),
      { seed: 0x5afe, numRuns: 1500 },
    );
  });
});
