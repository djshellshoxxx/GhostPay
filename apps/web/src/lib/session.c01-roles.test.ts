import { SecretBox } from '@ghostpay/secret-box';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearSession,
  generateSession,
  getSessionBackup,
  getSessionPublic,
  importSessionBytes,
  isSessionSuspended,
  suspendSession,
  trackEphemeralSecret,
  untrackEphemeralSecret,
  withMasterKeys,
  withMasterKeysAsync,
  withSigningKey,
  withViewingAndSigningKey,
} from './session';

const scalarBytes = (fill: number): Uint8Array => new Uint8Array(32).fill(fill);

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
  it('withSigningKey unboxes only the signing SecretBox and wipes on completion or throw', () => {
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
    let borrowedOnThrow!: Uint8Array;
    expect(() => withSigningKey((key) => {
      borrowedOnThrow = key;
      throw new Error('boom');
    })).toThrow('boom');
    expect(Array.from(borrowedOnThrow).every((b) => b === 0)).toBe(true);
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
});

describe('importSessionBytes', () => {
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
