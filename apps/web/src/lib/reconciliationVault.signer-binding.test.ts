import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { signReceipt } from './receipts';
import { checkpointKeyId } from './scanClient';
import { clearSession, importSession } from './session';
import { createCurrentReconciliationVault } from './reconciliationVault';

function installMemoryIndexedDb(backing: Map<string, string>): void {
  const db = {
    close: vi.fn(),
    onversionchange: null as (() => void) | null,
    onclose: null as (() => void) | null,
    objectStoreNames: { contains: () => true },
    transaction: () => {
      const queue: (() => void)[] = [];
      let scheduled = false;
      const tx = {
        oncomplete: null as (() => void) | null,
        onabort: null as (() => void) | null,
        onerror: null as (() => void) | null,
        error: null as unknown,
        aborted: false,
        abort: () => {
          tx.aborted = true;
          queueMicrotask(() => tx.onabort?.());
        },
        objectStore: () => ({
          get: (key: string) => {
            const req = { result: undefined as unknown, error: null, onsuccess: null as (() => void) | null, onerror: null as (() => void) | null };
            queue.push(() => {
              req.result = backing.get(key);
              req.onsuccess?.();
            });
            pump();
            return req;
          },
          put: (value: string, key: string) => {
            const req = { result: undefined as unknown, error: null, onsuccess: null as (() => void) | null, onerror: null as (() => void) | null };
            queue.push(() => {
              backing.set(key, value);
              req.onsuccess?.();
            });
            pump();
            return req;
          },
        }),
      };
      const pump = () => {
        if (scheduled) return;
        scheduled = true;
        queueMicrotask(() => {
          scheduled = false;
          if (tx.aborted) return;
          const next = queue.shift();
          if (next !== undefined) {
            next();
            pump();
            return;
          }
          tx.oncomplete?.();
        });
      };
      return tx;
    },
  };
  vi.stubGlobal('indexedDB', {
    open: () => {
      const req = {
        result: db as unknown as IDBDatabase,
        onsuccess: null as (() => void) | null,
        onerror: null as (() => void) | null,
        onblocked: null as (() => void) | null,
        onupgradeneeded: null as (() => void) | null,
      };
      queueMicrotask(() => req.onsuccess?.());
      return req;
    },
  });
}

const sellerSigningKey = new Uint8Array(32).fill(9);
const foreignSigningKey = new Uint8Array(32).fill(11);

beforeEach(() => clearSession());
afterEach(() => {
  clearSession();
  vi.unstubAllGlobals();
});

describe('createCurrentReconciliationVault signer binding', () => {
  it('binds archives in browser session to session.signerPublicKey and refuses foreign-signed receipts', async () => {
    const backing = new Map<string, string>();
    installMemoryIndexedDb(backing);
    const pub = importSession({
      spendingKeyHex: `${'00'.repeat(31)}01`,
      viewingKeyHex: `${'00'.repeat(31)}02`,
      signingKeyHex: Buffer.from(sellerSigningKey).toString('hex'),
    });
    const sellerKeyId = checkpointKeyId(pub.spendingPublicKey, pub.viewingPublicKey);
    const vault = await createCurrentReconciliationVault(84532, sellerKeyId);
    try {
      const basePayload = {
        invoiceDigest: `0x${'a'.repeat(64)}`,
        chainId: 84532,
        txHash: `0x${'b'.repeat(64)}`,
        stealthAddress: `0x${'c'.repeat(40)}`,
        asset: 'native',
        amountMinorUnits: '1000',
        issuedAt: 1_700_000_000,
      };
      const foreign = signReceipt(basePayload, foreignSigningKey);
      const mine = signReceipt(basePayload, sellerSigningKey);

      await expect(vault.archiveReceipt(foreign, 1_700_000_000_000)).rejects.toThrow(/Archived receipt has another scope\./);
      expect(backing.size).toBe(0);

      await expect(vault.archiveReceipt(mine, 1_700_000_000_000)).resolves.toBeUndefined();
      expect((await vault.readState()).receipts).toEqual([{ receipt: mine, archivedAt: 1_700_000_000_000 }]);
    } finally {
      vault.lock();
    }
  });
});
