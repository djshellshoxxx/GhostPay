// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionPublic } from './session';
import * as invoiceDraftMod from './invoiceDraft';
import { blankDraft, type DraftForm, type InvoiceDraft } from './invoiceDraft';
import { DRAFT_SLOT_PREFIX, purgeInvoiceDrafts } from './invoiceDraftSlots';
import { useInvoiceDraft } from './useInvoiceDraft';

vi.mock('./invoiceDraft', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./invoiceDraft')>();
  return {
    ...actual,
    readableDraftSlot: vi.fn(),
    openDraft: vi.fn(),
    sealDraft: vi.fn(),
  };
});

const SELLER_A: SessionPublic = {
  metaAddress: 'st:eth:0x' + '11'.repeat(66),
  signerPublicKey: '0x' + '22'.repeat(32),
  spendingPublicKey: '0x' + '33'.repeat(33),
  viewingPublicKey: '0x' + '44'.repeat(33),
};

const SELLER_B: SessionPublic = {
  metaAddress: 'st:eth:0x' + '55'.repeat(66),
  signerPublicKey: '0x' + '66'.repeat(32),
  spendingPublicKey: '0x' + '77'.repeat(33),
  viewingPublicKey: '0x' + '88'.repeat(33),
};

const FORM: DraftForm = { supportedOnly: true, quoteAvailable: () => false };

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('AUD-P2-09: useInvoiceDraft resume race & slot/session reset', () => {
  beforeEach(() => {
    sessionStorage.clear();
    vi.clearAllMocks();
    vi.mocked(invoiceDraftMod.readableDraftSlot).mockImplementation((s) => `${DRAFT_SLOT_PREFIX}${s.signerPublicKey.slice(2, 10)}`);
    vi.mocked(invoiceDraftMod.sealDraft).mockResolvedValue('sealed');
  });

  afterEach(() => {
    sessionStorage.clear();
  });

  it('ignores stale resume() resolution after user edits draft (change)', async () => {
    const slotA = `${DRAFT_SLOT_PREFIX}${SELLER_A.signerPublicKey.slice(2, 10)}`;
    sessionStorage.setItem(slotA, 'opaque-ciphertext');
    const pending = deferred<InvoiceDraft>();
    vi.mocked(invoiceDraftMod.openDraft).mockReturnValueOnce(pending.promise);

    const { result } = renderHook(() => useInvoiceDraft(SELLER_A, 84532, [84532], FORM));
    expect(result.current.status).toBe('available');

    act(() => { result.current.resume(); });
    expect(result.current.status).toBe('opening');

    act(() => {
      result.current.change({ memo: 'user-new-memo' });
    });
    expect(result.current.draft.memo).toBe('user-new-memo');

    const staleRestored: InvoiceDraft = { ...blankDraft(84532), memo: 'stale-resumed-memo' };
    await act(async () => {
      pending.resolve(staleRestored);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(result.current.draft.memo).toBe('user-new-memo');
  });

  it('ignores stale resume() rejection after purgeInvoiceDrafts / remove', async () => {
    const slotA = `${DRAFT_SLOT_PREFIX}${SELLER_A.signerPublicKey.slice(2, 10)}`;
    sessionStorage.setItem(slotA, 'opaque-ciphertext');
    const pending = deferred<InvoiceDraft>();
    vi.mocked(invoiceDraftMod.openDraft).mockReturnValueOnce(pending.promise);

    const { result } = renderHook(() => useInvoiceDraft(SELLER_A, 84532, [84532], FORM));
    act(() => { result.current.resume(); });
    act(() => {
      purgeInvoiceDrafts();
      result.current.remove();
    });
    const statusAfterRemove = result.current.status;

    await act(async () => {
      pending.reject(new Error('late failure'));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(result.current.status).toBe(statusAfterRemove);
    expect(result.current.status).not.toBe('openFailed');
  });

  it('resets draft and disables persistence when seller/slot switches', async () => {
    const slotA = `${DRAFT_SLOT_PREFIX}${SELLER_A.signerPublicKey.slice(2, 10)}`;
    const slotB = `${DRAFT_SLOT_PREFIX}${SELLER_B.signerPublicKey.slice(2, 10)}`;
    sessionStorage.setItem(slotA, 'cipher-a');
    const pending = deferred<InvoiceDraft>();
    vi.mocked(invoiceDraftMod.openDraft).mockReturnValueOnce(pending.promise);

    const initialProps: { session: SessionPublic | undefined } = { session: SELLER_A };
    const { result, rerender } = renderHook(
      ({ session }: { session: SessionPublic | undefined }) => useInvoiceDraft(session, 84532, [84532], FORM),
      { initialProps },
    );

    act(() => {
      result.current.resume();
    });

    rerender({ session: SELLER_B });
    expect(result.current.draft.memo).toBe('');
    expect(sessionStorage.getItem(slotB)).toBeNull();

    await act(async () => {
      pending.resolve({ ...blankDraft(84532), memo: 'leaked-seller-a' });
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(result.current.draft.memo).toBe('');
  });
});
