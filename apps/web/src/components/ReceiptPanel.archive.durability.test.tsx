// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UserFacingError } from '../lib/errors';
import { ReconciliationVault, type ReconciliationVaultStore } from '../lib/reconciliationVault';
import { captureSessionGuard, clearSession, generateSession, getSessionPublic, revealViewingKey } from '../lib/session';
import { checkpointKeyId, type ScanMatch } from '../lib/scanClient';
import { verifyReceipt } from '../lib/receipts';
import { ReceiptPanel } from './ReceiptPanel';

class MemoryStore implements ReconciliationVaultStore {
  public readonly data = new Map<string, string>();
  public failNextWrite: Error | undefined;
  public read(key: string): Promise<string | null> {
    return Promise.resolve(this.data.get(key) ?? null);
  }
  public compareAndSwap(key: string, expected: string | null, next: string, guard: () => void): Promise<boolean> {
    guard();
    if (this.failNextWrite !== undefined) {
      const error = this.failNextWrite;
      this.failNextWrite = undefined;
      return Promise.reject(error);
    }
    if ((this.data.get(key) ?? null) !== expected) return Promise.resolve(false);
    this.data.set(key, next);
    return Promise.resolve(true);
  }
}

const vaultState = vi.hoisted(() => ({
  createOverride: undefined as ((chainId: number, sellerKeyId: string) => Promise<ReconciliationVault>) | undefined,
}));

vi.mock('../lib/reconciliationVault', async (original) => {
  const mod = await original<typeof import('../lib/reconciliationVault')>();
  return {
    ...mod,
    createCurrentReconciliationVault: (chainId: number, sellerKeyId: string) => {
      if (vaultState.createOverride !== undefined) return vaultState.createOverride(chainId, sellerKeyId);
      return mod.createCurrentReconciliationVault(chainId, sellerKeyId);
    },
  };
});

async function openMemoryVault(store: MemoryStore, chainId: number, sellerKeyId: string): Promise<ReconciliationVault> {
  const guard = captureSessionGuard();
  const session = getSessionPublic();
  if (session === undefined || checkpointKeyId(session.spendingPublicKey, session.viewingPublicKey) !== sellerKeyId) {
    throw new UserFacingError({ key: 'error.reconciliationVault.theCurrentSellerScopeChanged' });
  }
  const vault = new ReconciliationVault(store, { chainId, sellerKeyId }, guard);
  try {
    await vault.unlock(revealViewingKey());
    guard();
    return vault;
  } catch (error) {
    vault.lock();
    throw error;
  }
}

function verifiedMatch(): ScanMatch {
  return {
    chainId: 84532,
    announcement: { transactionHash: `0x${'c'.repeat(64)}` },
    stealthAddress: `0x${'a'.repeat(40)}`,
    metadata: { kind: 'native', token: '0x', netAmount: 123_456n, viewTag: 1 },
    viaRouter: true,
    receipt: 'verified',
  } as unknown as ScanMatch;
}

function displayedReceipt(): Record<string, unknown> {
  const parsed: unknown = JSON.parse(screen.getByLabelText<HTMLTextAreaElement>('Signed receipt JSON').value);
  expect(verifyReceipt(parsed)).toBe(true);
  return parsed as Record<string, unknown>;
}

async function signWithDigest(user: ReturnType<typeof userEvent.setup>, hexChar: string): Promise<Record<string, unknown>> {
  const digestInput = screen.getByLabelText<HTMLInputElement>('Invoice digest (entered manually)');
  await user.clear(digestInput);
  await user.type(digestInput, `0x${hexChar.repeat(64)}`);
  await user.click(screen.getByRole('button', { name: 'Sign receipt' }));
  await screen.findByLabelText('Signed receipt JSON');
  return displayedReceipt();
}

describe('ReceiptPanel real-vault archive durability', () => {
  let store: MemoryStore;

  beforeEach(() => {
    clearSession();
    store = new MemoryStore();
    vaultState.createOverride = (chainId, sellerKeyId) => openMemoryVault(store, chainId, sellerKeyId);
  });

  afterEach(() => {
    cleanup();
    vaultState.createOverride = undefined;
    vi.restoreAllMocks();
  });

  it('commits the signed receipt to the real encrypted vault', async () => {
    const seller = generateSession();
    const user = userEvent.setup();
    render(<ReceiptPanel match={verifiedMatch()} sellerSignerPublicKey={seller.signerPublicKey} />);
    const signed = await signWithDigest(user, 'd');

    await user.click(screen.getByRole('button', { name: 'Archive in encrypted vault' }));
    await screen.findByRole('button', { name: 'Receipt archived' });

    const scopeKeyId = checkpointKeyId(seller.spendingPublicKey, seller.viewingPublicKey);
    const reader = await openMemoryVault(store, 84532, scopeKeyId);
    const state = await reader.readState();
    expect(state.receipts).toHaveLength(1);
    expect(state.receipts[0]?.receipt.signature).toBe(signed.signature);
    expect(store.data.get(`${scopeKeyId}:84532`)).not.toContain(signed.signature as string);
  });

  it('surfaces a quota failure without false success and commits on retry', async () => {
    const seller = generateSession();
    const user = userEvent.setup();
    render(<ReceiptPanel match={verifiedMatch()} sellerSignerPublicKey={seller.signerPublicKey} />);
    const signed = await signWithDigest(user, 'd');

    store.failNextWrite = new UserFacingError({ key: 'error.reconciliationVault.encryptedReconciliationStorageIsFull' });
    await user.click(screen.getByRole('button', { name: 'Archive in encrypted vault' }));

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toMatch(/storage is full/i);
    expect(screen.queryByRole('button', { name: 'Receipt archived' })).toBeNull();
    const archiveButton = screen.getByRole<HTMLButtonElement>('button', { name: 'Archive in encrypted vault' });
    expect(archiveButton.disabled).toBe(false);

    const scopeKeyId = checkpointKeyId(seller.spendingPublicKey, seller.viewingPublicKey);
    const reader = await openMemoryVault(store, 84532, scopeKeyId);
    expect((await reader.readState()).receipts).toHaveLength(0);

    await user.click(archiveButton);
    await screen.findByRole('button', { name: 'Receipt archived' });
    expect((await reader.readState()).receipts.map((entry) => entry.receipt.signature)).toEqual([signed.signature]);
  });

  it('refuses a regenerated receipt for the same payment until the prior archived copy is removed', async () => {
    const seller = generateSession();
    const user = userEvent.setup();
    render(<ReceiptPanel match={verifiedMatch()} sellerSignerPublicKey={seller.signerPublicKey} />);
    const first = await signWithDigest(user, 'd');
    await user.click(screen.getByRole('button', { name: 'Archive in encrypted vault' }));
    await screen.findByRole('button', { name: 'Receipt archived' });

    // Regenerate receipt B for the same scan match with a corrected invoice digest.
    fireEvent.change(screen.getByLabelText('Signed invoice link or fragment'), { target: { value: 'corrected invoice' } });
    const second = await signWithDigest(user, 'e');
    expect(second.signature).not.toBe(first.signature);

    await user.click(screen.getByRole('button', { name: 'Archive in encrypted vault' }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toMatch(/Duplicate archived receipt/i);
    expect(screen.queryByRole('button', { name: 'Receipt archived' })).toBeNull();

    const scopeKeyId = checkpointKeyId(seller.spendingPublicKey, seller.viewingPublicKey);
    const vault = await openMemoryVault(store, 84532, scopeKeyId);
    expect((await vault.readState()).receipts.map((entry) => entry.receipt.signature)).toEqual([first.signature]);

    await vault.removeReceipt(first.signature as string);
    await user.click(screen.getByRole('button', { name: 'Archive in encrypted vault' }));
    await screen.findByRole('button', { name: 'Receipt archived' });
    await waitFor(async () => {
      expect((await vault.readState()).receipts.map((entry) => entry.receipt.signature)).toEqual([second.signature]);
    });
  });
});
