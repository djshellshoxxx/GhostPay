// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { harness } from '../../test/journalBackupHarness';
import { memoryStorage } from '../../test/journalFixtures';
import { submittedAttempt, unknownAttempt } from '../../test/journalFixtures';
import { UserFacingError } from '../errors';
import { PAYMENT_GATE_FLAG } from './enforcement';
import { checkPaymentSafeguards, checkPaymentSafeguardsLocked, type PaymentSafeguardRequest } from './gateSeam';
import { installPaymentBackupGate } from './installGate';

let uninstall: (() => void) | undefined;
afterEach(() => { uninstall?.(); uninstall = undefined; });

const ON = { [PAYMENT_GATE_FLAG]: 'enforce' };
const payment: PaymentSafeguardRequest = { kind: 'payment', lockHeld: false };
const records = () => [unknownAttempt(1), submittedAttempt(2, { nonce: 4 })];
const refusal = async (request: PaymentSafeguardRequest = payment): Promise<string | undefined> => {
  try { await checkPaymentSafeguards(request); } catch (error) { return (error as UserFacingError).translation?.key; }
  return undefined;
};

describe('installing the payment backup gate', () => {
  it('installs nothing unless the build enforces it, however bad the journal state', () => {
    const h = harness({ live: records() });
    h.health = 'unreadable';
    uninstall = installPaymentBackupGate({ env: {}, service: h.service });
    expect(checkPaymentSafeguards(payment)).toBeUndefined();
    expect(h.calls.readLive).toBe(0);
  });

  it('pauses a payment until a checked backup of the current records exists, then lets it through', async () => {
    const h = harness({ live: records() });
    uninstall = installPaymentBackupGate({ env: ON, service: h.service });
    expect(await refusal()).toBe('journalBackup.gate.backupRequired');
    expect((await h.service.exportBackup('a long enough passphrase')).ok).toBe(true);
    expect(await refusal()).toBeUndefined();
    h.live = [...h.live, unknownAttempt(3)];
    expect(await refusal()).toBe('journalBackup.gate.backupStale');
  });

  it('refuses even an empty journal without a backup or acknowledgement, because a restart looks the same', async () => {
    const h = harness();
    uninstall = installPaymentBackupGate({ env: ON, service: h.service });
    expect(await refusal()).toBe('journalBackup.gate.backupRequired');
  });

  it('accepts an informed acknowledgement, which expires', async () => {
    const h = harness({ live: records() });
    uninstall = installPaymentBackupGate({ env: ON, service: h.service });
    await h.service.acknowledge();
    expect(await refusal()).toBeUndefined();
    h.clock += 16 * 60_000;
    expect(await refusal()).toBe('journalBackup.gate.backupRequired');
  });

  it('refuses without any waiver when the journal cannot be read or stored', async () => {
    const h = harness({ live: records() });
    uninstall = installPaymentBackupGate({ env: ON, service: h.service });
    await h.service.acknowledge();
    h.health = 'unreadable';
    expect(await refusal()).toBe('journalBackup.error.unreadable');
    h.health = 'unavailable';
    expect(await refusal()).toBe('journalBackup.error.unavailable');
  });

  it('leaves approvals, registry calls and other transactions alone', async () => {
    const h = harness({ live: records() });
    uninstall = installPaymentBackupGate({ env: ON, service: h.service });
    for (const kind of ['approval', 'registry', 'transaction'] as const) {
      expect(await refusal({ kind, lockHeld: false }), kind).toBeUndefined();
    }
  });

  it('does not take the journal lock again when the caller already holds it', async () => {
    const h = harness({ live: records() });
    let passive = 0;
    const ports = { ...h.ports, readLivePassive: () => { passive += 1; return h.ports.readLive(); } };
    const { createJournalBackupService } = await import('./service');
    const service = createJournalBackupService(ports);
    uninstall = installPaymentBackupGate({ env: ON, service });
    await refusal({ kind: 'payment', lockHeld: true });
    expect(passive).toBeGreaterThan(0);
  });

  describe('the locked re-check it installs (F-W2-01)', () => {
    const lockedStore = memoryStorage();
    const lockedRefusal = (kind: PaymentSafeguardRequest['kind'] = 'payment'): string | undefined => {
      try { checkPaymentSafeguardsLocked({ kind, storage: lockedStore }); } catch (error) { return (error as UserFacingError).translation?.key; }
      return undefined;
    };

    it('installs nothing locked either unless the build enforces the gate', () => {
      const h = harness({ live: records() });
      uninstall = installPaymentBackupGate({ env: {}, service: h.service });
      expect(lockedRefusal()).toBeUndefined();
      expect(h.calls.readLiveLocked).toBe(0);
    });

    it('refuses when the acknowledgement that passed the early check has expired by the time the lock is held', async () => {
      const h = harness({ live: records() });
      uninstall = installPaymentBackupGate({ env: ON, service: h.service });
      await h.service.acknowledge();
      expect(await refusal()).toBeUndefined();
      expect(lockedRefusal()).toBeUndefined();
      h.clock += 16 * 60_000;
      expect(lockedRefusal()).toBe('journalBackup.gate.backupRequired');
    });

    it('refuses when the journal changed after a fresh backup passed the early check, and reads through the locked store', async () => {
      const h = harness({ live: records() });
      uninstall = installPaymentBackupGate({ env: ON, service: h.service });
      expect((await h.service.exportBackup('a long enough passphrase')).ok).toBe(true);
      expect(await refusal()).toBeUndefined();
      h.live = [...h.live, unknownAttempt(3)];
      expect(lockedRefusal()).toBe('journalBackup.gate.backupStale');
      expect(h.lockedStores.at(-1)).toBe(lockedStore);
    });

    it('refuses when the locked read itself throws', async () => {
      const h = harness({ live: records() });
      uninstall = installPaymentBackupGate({ env: ON, service: h.service });
      await h.service.acknowledge();
      (h.ports as { readLiveLocked: unknown }).readLiveLocked = () => { throw new Error('boom'); };
      expect(lockedRefusal()).toBe('journalBackup.error.unreadable');
    });

    it('leaves approvals, registry calls and other transactions alone', () => {
      const h = harness({ live: records() });
      uninstall = installPaymentBackupGate({ env: ON, service: h.service });
      for (const kind of ['approval', 'registry', 'transaction'] as const) expect(lockedRefusal(kind), kind).toBeUndefined();
    });
  });
});
