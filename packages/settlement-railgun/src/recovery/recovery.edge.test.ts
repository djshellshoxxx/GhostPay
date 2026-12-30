import { describe, expect, it } from 'vitest';
import { SETTLEMENT_ERROR_CODES, SettlementError } from '@ghostpay/settlement-provider';
import { RECOVERY_REASON_CODES, RailgunRecoveryError, isRecoveryError, recoveryFail } from './errors.js';
import { buildInventory, checkInventoryCompleteness, decodeInventory, encodeInventory } from './inventory.js';
import { InMemoryRestoreSessionStore, SESSION_FORMAT_TAG, restoreRailgunWallet, restoreSessionKey } from './restore.js';
import { confirmRailgunBackup } from './backup.js';
import { assertRailgunSpendSafeguards } from './safeguards.js';
import * as recovery from './index.js';
import { ADDRESS_A, FakeRestorePort, baseInput, errReason, fingerprintOf, nodeSha256 } from './recovery.testutil.js';

describe('recovery errors', () => {
  it('every reason maps to a code of the closed SettlementError enum', () => {
    for (const [reason, code] of Object.entries(RECOVERY_REASON_CODES)) {
      expect(SETTLEMENT_ERROR_CODES, reason).toContain(code);
      const e = new RailgunRecoveryError(reason as keyof typeof RECOVERY_REASON_CODES, 'fixed text');
      expect(e).toBeInstanceOf(SettlementError);
      expect(e.code).toBe(code);
      expect(e.name).toBe('RailgunRecoveryError');
    }
  });

  it('isRecoveryError distinguishes reasons and look-alikes', () => {
    const e = new RailgunRecoveryError('WRONG_CREDENTIALS', 'x');
    expect(isRecoveryError(e)).toBe(true);
    expect(isRecoveryError(e, 'WRONG_CREDENTIALS')).toBe(true);
    expect(isRecoveryError(e, 'SCAN_STALE')).toBe(false);
    expect(isRecoveryError(new SettlementError('INVALID_INPUT', 'x'))).toBe(false);
    expect(isRecoveryError({ reason: 'WRONG_CREDENTIALS', code: 'RECOVERY_SAFEGUARD_UNMET' })).toBe(false);
    expect(() => recoveryFail('SCAN_STALE', 'x')).toThrow(RailgunRecoveryError);
  });

  it('the public entry re-exports the recovery API', () => {
    for (const name of ['buildInventory', 'decodeInventory', 'encodeInventory', 'assertRailgunSpendSafeguards', 'restoreRailgunWallet', 'RAILGUN_RECOVERY_REQUIREMENTS',
      'InMemoryRestoreSessionStore', 'readRestorePhase', 'assessLocalState', 'railgunWalletFingerprint', 'checkLocalState', 'RailgunRecoveryError',
      // R1 additions
      'confirmRailgunBackup', 'encodeBackupConfirmation', 'decodeBackupConfirmation', 'isVerifiedBackupConfirmation', 'BACKUP_CONFIRMATION_FORMAT_TAG',
      'applyReconciliation', 'effectiveFirstActivity', 'engineCovers', 'intentClass', 'checkJournalView', 'MAX_TX_DIGESTS_PER_INTENT', 'MAX_JOURNAL_VIEW']) {
      expect(recovery, name).toHaveProperty(name);
    }
  });
});

describe('inventory edge cases', () => {
  it('refuses non-plain objects, invalid included blocks, wrong backupVersion and bad deployment tables', async () => {
    class Fake { public walletFingerprint = 'x'; }
    expect(await errReason(() => buildInventory(new Fake() as never))).toBe('INVALID_INPUT/INVENTORY_MALFORMED');
    const nullProto = Object.assign(Object.create(null) as object, baseInput());
    expect(await errReason(() => buildInventory(nullProto as never))).toBe('NO_ERROR');
    expect(await errReason(() => buildInventory(baseInput({ intents: [{ ...baseInput().intents[0]!, includedBlock: -1 }] })))).toBe('INVALID_INPUT/INVENTORY_MALFORMED');
    const inv = buildInventory(baseInput());
    expect(await errReason(() => encodeInventory({ ...inv, backupVersion: 2 as never }))).toBe('INVALID_INPUT/INVENTORY_MALFORMED');
    expect(await errReason(() => encodeInventory(null as never))).toBe('INVALID_INPUT/INVENTORY_MALFORMED');
    expect(await errReason(() => checkInventoryCompleteness(inv, { journal: [], deploymentBlocks: 'x' as never }))).toBe('INVALID_INPUT/INVENTORY_MALFORMED');
    expect(await errReason(() => checkInventoryCompleteness(inv, { journal: [], deploymentBlocks: { abc: 1 } as never }))).toBe('INVALID_INPUT/INVENTORY_MALFORMED');
  });

  it('the spend gate honours a caller deployment table', async () => {
    const inv = await decodeInventory(await encodeInventory(buildInventory(baseInput({ chains: [{ chainId: 84532, creationBlock: null, lastFullScanBlock: null, lastFullScanAt: null, lastActivityBlock: null }], intents: [] }))));
    const input = {
      inventory: inv, chainId: 84532, backupConfirmation: await confirmRailgunBackup({ walletFingerprint: fingerprintOf(ADDRESS_A), port: new FakeRestorePort(), now: 10 }),
      openJournal: [], local: { walletLoaded: true, scannedToBlock: 50, scannedAt: 100, walletFingerprint: fingerprintOf(ADDRESS_A), scannedFromBlock: 3 }, headBlock: 50, now: 100,
      restorePhase: null,
    };
    expect(await errReason(() => assertRailgunSpendSafeguards(input))).toBe('RECOVERY_SAFEGUARD_UNMET/INVENTORY_INCOMPLETE');
    expect(assertRailgunSpendSafeguards({ ...input, deploymentBlocks: { 84532: 3 } }).scanPlan).toEqual({ chainId: 84532, startBlock: 3, source: 'deployment-block', lastActivityBlock: null });
  });
});

describe('restore edge cases', () => {
  const seal = (body: string, version: number): Uint8Array => {
    const head = `${SESSION_FORMAT_TAG}/v${String(version)}`;
    return new TextEncoder().encode(`${head}\n${nodeSha256(`${head}\n${body}`)}\n${body}`);
  };
  const validBody = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
    walletFingerprint: fingerprintOf(ADDRESS_A), inventorySequence: 3, attemptId: '0'.repeat(31) + '1', leaseExpiresAt: 0, phase: 'balances-unverified',
    chains: [{ chainId: 31337, startBlock: 10, source: 'creation-block', checkpointBlock: 40, scannedToBlock: null, scannedAt: null }],
    reconciliations: [], ...over,
  });
  const DIGEST = fingerprintOf(ADDRESS_A);
  const LOSS = { heads: [{ chainId: 31337, block: 100 }], inventories: [DIGEST], journalRecords: 0 };
  const run = async (body: string, version: number) => {
    const sessions = new InMemoryRestoreSessionStore();
    await sessions.putIfAbsent({ key: restoreSessionKey(fingerprintOf(ADDRESS_A)), version: 1, payload: seal(body, version) });
    const inventory = await decodeInventory(await encodeInventory(buildInventory(baseInput())));
    return errReason(() => restoreRailgunWallet({ inventory, port: new FakeRestorePort(), sessions, now: () => 1_800_000_500, minConfirmations: 1 }));
  };

  it.each([1, 2])('digest-valid sessions (format %i) with invalid content fail closed', async (version) => {
    expect(await run(JSON.stringify(validBody()), version)).toBe('NO_ERROR');
    const bad = [
      validBody({ phase: 'done' }), validBody({ attemptId: 'zz' }), validBody({ inventorySequence: 0 }), validBody({ leaseExpiresAt: -1 }),
      validBody({ chains: [{ chainId: 31337, startBlock: 10, source: 'genesis', checkpointBlock: null, scannedToBlock: null, scannedAt: null }] }),
      validBody({ chains: [{ chainId: 31337, startBlock: 10, source: 'creation-block', checkpointBlock: null, scannedToBlock: null, scannedAt: 0 }] }),
      validBody({ reconciliations: [{ intentDigest: 'x', chainId: 31337, evidence: 'not-found', outcome: 'unresolved', block: null, recommendedState: null }] }),
      validBody({ reconciliations: [{ intentDigest: fingerprintOf(ADDRESS_A), chainId: 31337, evidence: 'vibes', outcome: 'unresolved', block: null, recommendedState: null }] }),
      validBody({ reconciliations: [{ intentDigest: fingerprintOf(ADDRESS_A), chainId: 31337, evidence: 'not-found', outcome: 'unresolved', block: null, recommendedState: 'gone' }] }),
      validBody({ reconciliations: [{ intentDigest: fingerprintOf(ADDRESS_A), chainId: 31337, evidence: 'not-found', outcome: 'unresolved', block: null, recommendedState: null, detail: 'vibes' }] }),
      validBody({ journalLossSeen: 'x' }), validBody({ journalLossSeen: [{ chainId: 31337, block: -1 }] }), validBody({ journalLossSeen: [{ chainId: 0, block: 1 }] }), validBody({ journalLossSeen: [{ chainId: 31337 }] }),
      // RV-C2-03: the record of a loss names the inventories it was found under and the journal size
      ...[{ heads: 'x' }, { heads: [{ chainId: 31337, block: -1 }] }, { heads: [{ chainId: 0, block: 1 }] }, { heads: [{ chainId: 31337 }] }, { inventories: ['x'] }, { inventories: [] },
        { inventories: Array.from({ length: 3 }, () => DIGEST) }, { journalRecords: -1 }, { extra: 1 }].map((x) => validBody({ journalLossSeen: { ...LOSS, ...x } })),
    ];
    expect(await run(JSON.stringify(validBody({ journalLossSeen: LOSS })), version)).toBe('NO_ERROR');
    for (const b of bad) expect(await run(JSON.stringify(b), version), JSON.stringify(b).slice(0, 80)).toBe('INVALID_INPUT/SESSION_CORRUPT');
    expect(await run(JSON.stringify(validBody(), null, 1), version)).toBe('INVALID_INPUT/SESSION_CORRUPT');
    expect(await run('{', version)).toBe('INVALID_INPUT/SESSION_CORRUPT');
  });

  it('malformed local engine state from the port is a chain read failure', async () => {
    const port = new FakeRestorePort();
    port.readLocalState = () => Promise.resolve({ walletLoaded: 'yes' } as never);
    const inventory = await decodeInventory(await encodeInventory(buildInventory(baseInput())));
    expect(await errReason(() => restoreRailgunWallet({ inventory, port, sessions: new InMemoryRestoreSessionStore(), now: () => 1_800_000_500 }))).toBe('RECOVERY_SAFEGUARD_UNMET/CHAIN_READ_FAILED');
  });

  it('a recovery error thrown by the port keeps its own reason', async () => {
    const port = new FakeRestorePort();
    port.scan = () => Promise.reject(new RailgunRecoveryError('SCAN_STALE', 'adapter says stale'));
    const inventory = await decodeInventory(await encodeInventory(buildInventory(baseInput())));
    expect(await errReason(() => restoreRailgunWallet({ inventory, port, sessions: new InMemoryRestoreSessionStore(), now: () => 1_800_000_500 }))).toBe('RECOVERY_SAFEGUARD_UNMET/SCAN_STALE');
  });

  it('a port that swallows a refused checkpoint still cannot complete the scan', async () => {
    const port = new FakeRestorePort();
    port.scan = async (_c: number, from: number, cp: (b: number) => Promise<void>) => {
      await cp(from + 10).catch(() => undefined);
      await cp(from + 5).catch(() => undefined);
      return 200;
    };
    const inventory = await decodeInventory(await encodeInventory(buildInventory(baseInput())));
    expect(await errReason(() => restoreRailgunWallet({ inventory, port, sessions: new InMemoryRestoreSessionStore(), now: () => 1_800_000_500 }))).toBe('RECOVERY_SAFEGUARD_UNMET/SCAN_INCOMPLETE');
  });

  it('missing WebCrypto stops the restore before any session write', async () => {
    const sessions = new InMemoryRestoreSessionStore();
    const inventory = await decodeInventory(await encodeInventory(buildInventory(baseInput())));
    expect(await errReason(() => restoreRailgunWallet({ inventory, port: new FakeRestorePort(), sessions, now: () => 1_800_000_500, subtle: null }))).toBe('RUNTIME_UNSUPPORTED/DIGEST_UNAVAILABLE');
    expect(await sessions.get(restoreSessionKey(fingerprintOf(ADDRESS_A)))).toBeUndefined();
  });
});
