// @vitest-environment jsdom
import { createCipheriv, hkdfSync, randomBytes } from 'node:crypto';
import { cleanup, configure, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ReconciliationVault, type ReconciliationVaultStore } from '../lib/reconciliationVault';
import { clearSession, generateSession } from '../lib/session';
import { checkpointKeyId } from '../lib/scanClient';
import { ReconciliationLedger } from './ReconciliationLedger';

/**
 * BL-03: the preview of an encrypted backup whose merge would pass the observation limit says so and offers no
 * activation; an activation that the limit refuses after the vault grew shows the same message. The real vault and a
 * real compare-and-swap store back every case. Synthetic data only.
 */
configure({ asyncUtilTimeout: 10_000 });
const factory = vi.hoisted(() => ({ create: vi.fn() }));
vi.mock('../lib/reconciliationVault', async (original) => ({
  ...(await original<typeof import('../lib/reconciliationVault')>()),
  createCurrentReconciliationVault: factory.create,
}));

const PREVIEW = 'Preview encrypted backup';
const ACTIVATE = 'Activate previewed historical records';
const UNLOCK = 'Unlock encrypted reconciliation vault';

let keyId: string;
let storeKey: string;
let data: Map<string, string>;
let writes: number;
/** While set, every compare-and-swap loses, as if another tab kept writing first. */
let loseSwaps: boolean;

function observation(n: number): Record<string, unknown> {
  const tx = `0x${(n + 1).toString(16).padStart(64, '0')}`;
  const blockHash = `0x${(n + 0x10_0000).toString(16).padStart(64, '0')}`;
  const stealthAddress = `0x${(0x66 + n).toString(16).padStart(40, '0')}`;
  return {
    version: 1,
    sellerKeyId: keyId,
    chainId: 84532,
    transactionHash: tx,
    blockNumber: String(100 + n),
    blockHash,
    blockTimestamp: '1500',
    logIndex: 0,
    stealthAddress,
    asset: 'native',
    amountMinorUnits: '100',
    viewTagMatched: true,
    recordedAt: 1_700_000_000_000,
    evidenceStatus: 'verified-at-scan',
    evidenceSource: 'verified-router-scan',
    id: `${keyId}:84532:${tx}:${stealthAddress}:${blockHash}:0`,
    provenance: 'live-scan',
  };
}
const range = (from: number, to: number): Record<string, unknown>[] => Array.from({ length: to - from }, (_, i) => observation(from + i));

/** Encrypts a document under the test viewing key with the vault's own HKDF and AES-GCM construction. */
function encrypt(records: readonly Record<string, unknown>[]): string {
  const header = {
    format: 'ghostpay-reconciliation', version: 1, sellerKeyId: keyId, chainId: 84532,
    salt: randomBytes(32).toString('hex'), iv: randomBytes(12).toString('hex'),
  };
  const key = hkdfSync('sha256', Buffer.alloc(32, 7), Buffer.from(header.salt, 'hex'), `GhostPay/reconciliation/v1/aes-gcm|${keyId}:84532`, 32);
  const cipher = createCipheriv('aes-256-gcm', Buffer.from(key), Buffer.from(header.iv, 'hex'));
  cipher.setAAD(Buffer.from(JSON.stringify(header)));
  const body = { version: 3, records, invalidatedFrom: null, invalidatedAt: null, tombstones: [], saturated: false, invoices: [], receipts: [] };
  const sealed = Buffer.concat([cipher.update(JSON.stringify(body)), cipher.final(), cipher.getAuthTag()]);
  return JSON.stringify({ ...header, ciphertext: sealed.toString('hex') });
}

beforeEach(() => {
  window.localStorage.clear();
  clearSession();
  const session = generateSession();
  keyId = checkpointKeyId(session.spendingPublicKey, session.viewingPublicKey);
  storeKey = `${keyId}:84532`;
  data = new Map();
  writes = 0;
  loseSwaps = false;
  const store: ReconciliationVaultStore = {
    read: (key) => Promise.resolve(data.get(key) ?? null),
    compareAndSwap: (key, expected, next, guard) => {
      guard();
      if (loseSwaps || (data.get(key) ?? null) !== expected) return Promise.resolve(false);
      data.set(key, next);
      writes++;
      return Promise.resolve(true);
    },
  };
  factory.create.mockImplementation(async () => {
    const opened = new ReconciliationVault(store, { chainId: 84532, sellerKeyId: keyId }, () => undefined);
    await opened.unlock(new Uint8Array(32).fill(7));
    return opened;
  });
});

afterEach(() => {
  cleanup();
  clearSession();
  vi.restoreAllMocks();
});

const button = (name: string): HTMLButtonElement => screen.getByRole<HTMLButtonElement>('button', { name });

/** Unlocks the ledger, pastes a backup and previews it. */
async function previewBackup(user: ReturnType<typeof userEvent.setup>, backup: string): Promise<void> {
  render(<ReconciliationLedger chainId={84532} sellerKeyId={keyId} matches={[]} scanMatchesCurrentScope />);
  await user.click(button(UNLOCK));
  fireEvent.change(await screen.findByLabelText('Encrypted reconciliation backup'), { target: { value: backup } });
  await user.click(button(PREVIEW));
}

describe('reconciliation ledger: a backup that would pass the observation limit', () => {
  it('says so in the preview and offers no activation', async () => {
    // 150 observations stored, 1900 in the backup, none shared: 2050 would be held, 50 over.
    const stored = encrypt(range(0, 150));
    data.set(storeKey, stored);
    const activation = vi.spyOn(ReconciliationVault.prototype, 'activateImport');
    const user = userEvent.setup();
    await previewBackup(user, encrypt(range(1000, 2900)));

    expect(await screen.findByText(/would bring the ledger to 2050 observations, over the limit of 2000/)).toBeTruthy();
    expect(screen.getByText(/1,900 historical observations/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: ACTIVATE })).toBeNull();
    expect(screen.queryByText(/Activation merges records as untrusted history/)).toBeNull();
    expect(activation).not.toHaveBeenCalled();
    expect(data.get(storeKey)).toBe(stored);
    expect(writes).toBe(0);
  });

  it('offers activation for a backup that fits, with no limit message', async () => {
    data.set(storeKey, encrypt(range(0, 50)));
    const user = userEvent.setup();
    await previewBackup(user, encrypt(range(1000, 2900)));

    expect(await screen.findByRole('button', { name: ACTIVATE })).toBeTruthy();
    expect(screen.queryByText(/over the limit of/)).toBeNull();
    expect(screen.getByText(/Activation merges records as untrusted history/)).toBeTruthy();
  });

  it('refuses with the same message when the vault grew after a preview that fitted, and asks for a new preview', async () => {
    data.set(storeKey, encrypt(range(0, 50)));
    const user = userEvent.setup();
    await previewBackup(user, encrypt(range(1000, 2900)));
    const activate = await screen.findByRole<HTMLButtonElement>('button', { name: ACTIVATE });

    // Another tab stores 100 more observations after the preview: 150 held, 1900 to add.
    const grown = encrypt(range(0, 150));
    data.set(storeKey, grown);
    await user.click(activate);

    expect(await screen.findByText(/would bring the ledger to 2050 observations, over the limit of 2000/)).toBeTruthy();
    expect(data.get(storeKey)).toBe(grown);
    expect(writes).toBe(0);
    // The preview described the old vault, so it is gone; previewing again shows the limit state.
    await waitFor(() => expect(screen.queryByRole('button', { name: ACTIVATE })).toBeNull());
    await user.click(button(PREVIEW));
    expect(await screen.findAllByText(/would bring the ledger to 2050 observations, over the limit of 2000/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: ACTIVATE })).toBeNull();
  });

  it('keeps the preview after any other activation failure, so the same activation can be tried again', async () => {
    const stored = encrypt(range(0, 50));
    data.set(storeKey, stored);
    const user = userEvent.setup();
    await previewBackup(user, encrypt(range(1000, 2900)));
    const activate = await screen.findByRole<HTMLButtonElement>('button', { name: ACTIVATE });

    // Every swap is lost, so activation ends with the vault's "changed in another tab" error, not the limit error.
    loseSwaps = true;
    await user.click(activate);
    expect(await screen.findByText(/Reconciliation data changed in another tab/)).toBeTruthy();
    expect(screen.queryByText(/over the limit of/)).toBeNull();
    expect(screen.getByRole('button', { name: ACTIVATE })).toBeTruthy();
    expect(data.get(storeKey)).toBe(stored);
    expect(writes).toBe(0);

    // The preview was kept: with the store writable again, the same activation goes through.
    loseSwaps = false;
    await user.click(button(ACTIVATE));
    await waitFor(() => expect(screen.queryByRole('button', { name: ACTIVATE })).toBeNull());
    expect(writes).toBe(1);
    expect(data.get(storeKey)).not.toBe(stored);
  });
});
