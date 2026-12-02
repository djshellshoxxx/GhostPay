// @vitest-environment jsdom
/** LATE-M1 at the vault factory: the presence marker on real vault writes, and the page checks run without a vault. */
import { routerNet } from '@ghostpay/chain-adapters';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReconciliationRecord } from './reconciliationLedger';
import { NOW } from './reconciliationMatch.testutil';
import { browserPresenceContext, readPresence } from './reconciliationPresence';
import {
  authorizeCheckpointWithoutVault, createCurrentReconciliationVault, IdbReconciliationVaultStore, isReconciliationStorageUnavailable,
  watchReconciliationActivity,
} from './reconciliationVault';
import { checkpointKeyId } from './scanClient';
import { sessionViewingKey } from './scanCursorSlot';
import { clearSession, generateSession } from './session';
import { UserFacingError } from './errors';

const CHAIN = 84532;
let keyId = '';
const ctx = () => sessionViewingKey(keyId, (vk) => browserPresenceContext(vk, CHAIN, keyId))!;
function rec(n: number, overrides: Partial<ReconciliationRecord> = {}): ReconciliationRecord {
  const tx = `0x${n.toString(16).padStart(64, '0')}`;
  const base = {
    version: 1 as const, sellerKeyId: keyId, chainId: CHAIN, transactionHash: tx, blockHash: `0x${'c'.repeat(64)}`,
    blockNumber: String(100 + n), blockTimestamp: String(NOW + 60), stealthAddress: `0x${'d'.repeat(40)}`, logIndex: 0,
    asset: 'native', amountMinorUnits: routerNet(1_000_000n).toString(), viewTagMatched: true, recordedAt: (NOW + 60) * 1000,
    evidenceStatus: 'verified-at-scan' as const, evidenceSource: 'verified-router-scan' as const, ...overrides,
  };
  return { ...base, id: `${keyId}:${base.chainId}:${tx}:${base.stealthAddress}:${base.blockHash}:0` };
}
const page = (retryFrom = vi.fn()) => ({
  from: 100n, through: 200n, finalizedThrough: 150n, resumed: false, deep: false,
  canonicalHash: () => Promise.resolve(`0x${'c'.repeat(64)}` as const), retryFrom,
});

beforeEach(() => {
  clearSession();
  localStorage.clear();
  const pub = generateSession();
  keyId = checkpointKeyId(pub.spendingPublicKey, pub.viewingPublicKey);
});
afterEach(() => { clearSession(); vi.unstubAllGlobals(); });

describe('reconciliation vault presence (LATE-M1)', () => {
  it('a first vault write records present; an empty read beforehand recorded absent', async () => {
    const vault = await createCurrentReconciliationVault(CHAIN, keyId);
    await vault.read();
    expect(readPresence(ctx())).toBe('absent');
    await vault.save(rec(1));
    expect(readPresence(ctx())).toBe('present');
    vault.lock();
    // A later empty-looking scope never goes back to absent.
    const again = await createCurrentReconciliationVault(CHAIN, keyId);
    expect(await again.read()).toHaveLength(1);
    expect(readPresence(ctx())).toBe('present');
  });

  it('grants a consistent page for an absent scope, with no replay and nothing written', async () => {
    localStorage.setItem(ctx().slot, 'absent');
    const retryFrom = vi.fn();
    const grant = await authorizeCheckpointWithoutVault(CHAIN, keyId, [rec(1), rec(2)], undefined, page(retryFrom));
    expect(grant?.active).toBe(true);
    expect(retryFrom).not.toHaveBeenCalled();
    let saved = false;
    expect(grant?.commit(() => { saved = true; })).toBe(true);
    expect(saved).toBe(true);
    expect(readPresence(ctx())).toBe('absent');
  });

  it('refuses a contradictory page for an absent scope, exactly as a stored empty vault would', async () => {
    localStorage.setItem(ctx().slot, 'absent');
    const first = rec(1);
    const contradiction = { ...first, amountMinorUnits: '1' };
    await expect(authorizeCheckpointWithoutVault(CHAIN, keyId, [first, contradiction], undefined, page())).rejects.toBeInstanceOf(UserFacingError);
    // The lock was released: a first vault write goes ahead at once.
    const vault = await createCurrentReconciliationVault(CHAIN, keyId);
    await vault.save(rec(3));
    expect(readPresence(ctx())).toBe('present');
  });

  it('refuses a scope that is present or unknown without running the page checks', async () => {
    for (const state of ['present', null] as const) {
      if (state === null) localStorage.removeItem(ctx().slot); else localStorage.setItem(ctx().slot, state);
      await expect(authorizeCheckpointWithoutVault(CHAIN, keyId, [rec(1), { ...rec(1), amountMinorUnits: '1' }], undefined, page())).resolves.toBeUndefined();
    }
  });

  it('refuses for keys that are not the loaded ones', async () => {
    await expect(authorizeCheckpointWithoutVault(CHAIN, 'f'.repeat(64), [], undefined, page())).rejects.toBeInstanceOf(UserFacingError);
  });

  it('reports vault activity announced by any tab, an older build included, with no data in the signal', async () => {
    const heard = vi.fn();
    const stop = watchReconciliationActivity(heard);
    const olderBuild = new BroadcastChannel('ghostpay:reconciliation-invalidation');
    olderBuild.postMessage('something else');
    olderBuild.postMessage('changed');
    await vi.waitFor(() => { expect(heard).toHaveBeenCalledOnce(); });
    stop();
    olderBuild.postMessage('changed');
    await new Promise((resolve) => { setTimeout(resolve, 20); });
    expect(heard).toHaveBeenCalledOnce();
    olderBuild.close();
  });

  it('classifies only a database that cannot open as unavailable storage, including a throwing indexedDB.open', async () => {
    vi.stubGlobal('indexedDB', { open: () => { throw new DOMException('denied', 'SecurityError'); } });
    const error = await new IdbReconciliationVaultStore().read('k').catch((e: unknown) => e);
    expect(isReconciliationStorageUnavailable(error)).toBe(true);
    expect(isReconciliationStorageUnavailable(new UserFacingError({ key: 'error.reconciliationVault.encryptedReconciliationStorageCouldNotBeRead' }))).toBe(false);
    expect(isReconciliationStorageUnavailable(new UserFacingError({ key: 'error.reconciliationVault.couldNotDecryptOrValidateTheReconciliationData' }))).toBe(false);
    expect(isReconciliationStorageUnavailable(new Error('x'))).toBe(false);
  });
});
