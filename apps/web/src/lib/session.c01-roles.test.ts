import { SecretBox } from '@ghostpay/secret-box';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildInvoiceLink, type InvoiceForm } from './invoiceCreate';
import {
  clearSession,
  generateSession,
  getSessionBackup,
  getSessionPublic,
  importSession,
  importSessionBytes,
  isSessionSuspended,
  suspendSession,
  trackEphemeralSecret,
  untrackEphemeralSecret,
  withMasterKeys,
  withMasterKeysAsync,
  withSigningKey,
  withSigningKeyAsync,
  withViewingAndSigningKey,
} from './session';

const scalarBytes = (fill: number): Uint8Array => new Uint8Array(32).fill(fill);
const scalarHex = (fill: number): string => fill.toString(16).padStart(2, '0').repeat(32);

const FORM: InvoiceForm = {
  chainId: 84532,
  token: '0x036cbd53842c5426634e7929541ec2318f3dcf7e',
  currency: 'USD',
  lineItems: [{ description: 'Item', quantity: '1', unitPrice: '10.00' }],
  taxRatePercent: '0',
  feePolicy: 'seller_pays',
  amountMode: 'fixed_token',
  tokenAmount: '10.00',
  expiryHours: 24,
  quoteTtlMinutes: 15,
  maxSlippageBps: 50,
  memo: 'Test',
  encrypt: false,
};

beforeEach(() => {
  clearSession();
});

afterEach(() => {
  vi.restoreAllMocks();
  clearSession();
});

function spyBoxLabels(): string[] {
  const labels: string[] = [];
  const proto = SecretBox.prototype;
  const desc = Object.getOwnPropertyDescriptor(proto, 'use')?.value as SecretBox['use'];
  vi.spyOn(proto, 'use').mockImplementation(function (this: SecretBox, fn) {
    labels.push(this.label);
    return desc.call(this, fn);
  });
  return labels;
}

describe('M04 role-scoped session helpers', () => {
  it('withSigningKey and withSigningKeyAsync only unbox the signing SecretBox and wipe on completion or throw', async () => {
    generateSession();
    const labels = spyBoxLabels();

    let borrowedSync!: Uint8Array;
    const syncRes = withSigningKey((key) => {
      borrowedSync = key;
      expect(key).toHaveLength(32);
      expect(key.some((b) => b !== 0)).toBe(true);
      return 'signed';
    });
    expect(syncRes).toBe('signed');
    expect(Array.from(borrowedSync).every((b) => b === 0)).toBe(true);
    expect(labels).toEqual(['signing']);

    labels.length = 0;
    let borrowedAsync!: Uint8Array;
    await expect(withSigningKeyAsync(async (key) => {
      borrowedAsync = key;
      await Promise.resolve();
      throw new Error('boom');
    })).rejects.toThrow('boom');
    expect(Array.from(borrowedAsync).every((b) => b === 0)).toBe(true);
    expect(labels).toEqual(['signing']);
  });

  it('withMasterKeys and withMasterKeysAsync never unbox the signing box and wipe on suspend', async () => {
    generateSession();
    const labels = spyBoxLabels();

    let borrowedSpend!: Uint8Array;
    let borrowedView!: Uint8Array;
    withMasterKeys(({ spendingSecret, viewingSecret }) => {
      borrowedSpend = spendingSecret;
      borrowedView = viewingSecret;
      expect(spendingSecret.some((b) => b !== 0)).toBe(true);
      expect(viewingSecret.some((b) => b !== 0)).toBe(true);
    });
    expect(Array.from(borrowedSpend).every((b) => b === 0)).toBe(true);
    expect(Array.from(borrowedView).every((b) => b === 0)).toBe(true);
    expect(labels.sort()).toEqual(['spending', 'viewing']);
    expect(labels).not.toContain('signing');

    labels.length = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const pending = withMasterKeysAsync(async ({ spendingSecret, viewingSecret }) => {
      borrowedSpend = spendingSecret;
      borrowedView = viewingSecret;
      await gate;
      return 'done';
    });
    expect(labels.sort()).toEqual(['spending', 'viewing']);
    expect(labels).not.toContain('signing');

    suspendSession();
    expect(Array.from(borrowedSpend).every((b) => b === 0)).toBe(true);
    expect(Array.from(borrowedView).every((b) => b === 0)).toBe(true);
    release();
    await expect(pending).rejects.toThrow(/changed during this action/);
  });

  it('withViewingAndSigningKey never unboxes the spending box', () => {
    const pub = generateSession();
    const labels = spyBoxLabels();
    let borrowedView!: Uint8Array;
    let borrowedSign!: Uint8Array;
    withViewingAndSigningKey(({ keys, signingKey }) => {
      borrowedView = keys.viewingSecret;
      borrowedSign = signingKey;
      const spendPubHex = Array.from(keys.spendingPublicKey, (b) => b.toString(16).padStart(2, '0')).join('');
      expect(spendPubHex).toBe(pub.spendingPublicKey);
    });
    expect(Array.from(borrowedView).every((b) => b === 0)).toBe(true);
    expect(Array.from(borrowedSign).every((b) => b === 0)).toBe(true);
    expect(labels.sort()).toEqual(['signing', 'viewing']);
    expect(labels).not.toContain('spending');
  });

  it('buildInvoiceLink only unboxes the signing key (never spending or viewing)', async () => {
    generateSession();
    const labels = spyBoxLabels();
    const created = await buildInvoiceLink(FORM, 'https://app.test/', 1_800_000_000);
    expect(created.link).toContain('#gpi=v1.');
    expect(labels).toEqual(['signing']);
  });
});

describe('importSessionBytes', () => {
  it('derives the exact same SessionPublic as importSession without converting master keys to hex', () => {
    const expected = importSession({
      spendingKeyHex: scalarHex(0x11),
      viewingKeyHex: scalarHex(0x22),
      signingKeyHex: scalarHex(0x33),
    });
    clearSession();

    const actual = importSessionBytes({
      spendingKey: scalarBytes(0x11),
      viewingKey: scalarBytes(0x22),
      signingKey: scalarBytes(0x33),
    });
    expect(actual).toEqual(expected);
    expect(getSessionBackup()).toMatchObject({ backedUp: true, verified: true, signerOnly: false });
  });

  it('tracks C-R10 signerOnly custody when signingKey is omitted', () => {
    importSessionBytes({
      spendingKey: scalarBytes(0x11),
      viewingKey: scalarBytes(0x22),
    });
    expect(getSessionPublic()).toBeDefined();
    expect(getSessionBackup()).toMatchObject({ backedUp: false, verified: false, signerOnly: true });
    suspendSession();
    expect(isSessionSuspended()).toBe(true);
  });

  it('rejects wrong-length, zero/out-of-range scalars and duplicate pairwise keys', () => {
    expect(() => importSessionBytes({ spendingKey: new Uint8Array(31).fill(1), viewingKey: scalarBytes(2) })).toThrow();
    expect(() => importSessionBytes({ spendingKey: scalarBytes(0), viewingKey: scalarBytes(2) })).toThrow();
    expect(() => importSessionBytes({ spendingKey: scalarBytes(0xff), viewingKey: scalarBytes(2) })).toThrow();
    expect(() => importSessionBytes({ spendingKey: scalarBytes(1), viewingKey: scalarBytes(1) })).toThrow(/must differ/);
    expect(() => importSessionBytes({
      spendingKey: scalarBytes(1),
      viewingKey: scalarBytes(2),
      signingKey: scalarBytes(1),
    })).toThrow(/independent/);
    expect(() => importSessionBytes({
      spendingKey: scalarBytes(1),
      viewingKey: scalarBytes(2),
      signingKey: scalarBytes(2),
    })).toThrow(/independent/);
  });
});

describe('trackEphemeralSecret and untrackEphemeralSecret', () => {
  it('immediately wipes tracked buffers on suspendSession and clearSession, and stops wiping after untrack', () => {
    generateSession();
    const activeBuf = new Uint8Array(32).fill(0xaa);
    const untrackedBuf = new Uint8Array(32).fill(0xbb);
    trackEphemeralSecret(activeBuf);
    trackEphemeralSecret(activeBuf); // idempotent
    trackEphemeralSecret(untrackedBuf);
    untrackEphemeralSecret(untrackedBuf);

    suspendSession();
    expect(Array.from(activeBuf).every((b) => b === 0)).toBe(true);
    expect(Array.from(untrackedBuf).every((b) => b === 0xbb)).toBe(true);
    // Safe no-op after wipeAsyncCopies cleared registries.
    untrackEphemeralSecret(activeBuf);

    const clearBuf = new Uint8Array(32).fill(0xcc);
    trackEphemeralSecret(clearBuf);
    clearSession();
    expect(Array.from(clearBuf).every((b) => b === 0)).toBe(true);
  });
});
