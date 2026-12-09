import { createCipheriv, hkdfSync, randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  PortableVaultError,
  checkpointKeyId,
  createInvoicePaymentSummarizer,
  createReconciliationApi,
  summarizeInvoicePayments,
  type RegisteredInvoice,
  type ReconciliationRecord,
  type ReconciliationScope,
  type VaultRecord,
} from './portable.js';
import { MemoryCasStore, openVault, receiptFor, scope, storeKey, VIEWING_KEY_FILL } from './reconciliation-receipts.testutil.js';

const api = createReconciliationApi();

const invoice: RegisteredInvoice = {
  version: 1,
  invoiceDigest: `0x${'b'.repeat(64)}`,
  nonce: 'c'.repeat(32),
  chainId: scope.chainId,
  asset: 'native',
  expectedNetMinorUnits: '100',
  createdAt: 1_000,
  expiresAt: 2_000,
  registeredAt: 1_000_000,
};

function encryptRawText(plaintext: string, target: ReconciliationScope = scope, keyFill = VIEWING_KEY_FILL): string {
  const header = {
    format: 'ghostpay-reconciliation',
    version: 1,
    sellerKeyId: target.sellerKeyId,
    chainId: target.chainId,
    salt: randomBytes(32).toString('hex'),
    iv: randomBytes(12).toString('hex'),
  };
  const key = hkdfSync(
    'sha256',
    Buffer.alloc(32, keyFill),
    Buffer.from(header.salt, 'hex'),
    `GhostPay/reconciliation/v1/aes-gcm|${target.sellerKeyId}:${target.chainId}`,
    32,
  );
  const cipher = createCipheriv('aes-256-gcm', Buffer.from(key), Buffer.from(header.iv, 'hex'));
  cipher.setAAD(Buffer.from(JSON.stringify(header)));
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final(), cipher.getAuthTag()]);
  return JSON.stringify({ ...header, ciphertext: encrypted.toString('hex') });
}

describe('C09 encrypted reconciliation guards & seller isolation', () => {
  it('checkpointKeyId fails closed on non-string or empty seller keys', () => {
    expect(() => checkpointKeyId('', '03bb')).toThrow(TypeError);
    expect(() => checkpointKeyId('02aa', '')).toThrow(TypeError);
    expect(() => checkpointKeyId(null as unknown as string, '03bb')).toThrow(TypeError);
    expect(() => checkpointKeyId('02aa', 42 as unknown as string)).toThrow(TypeError);
  });

  it('summarizeInvoicePayments refuses non-array records and null/non-object scopes', () => {
    expect(summarizeInvoicePayments(invoice, 'not-an-array' as unknown as readonly VaultRecord[], scope)).toEqual({
      kind: 'unavailable',
    });
    expect(summarizeInvoicePayments(invoice, [], null as unknown as ReconciliationScope)).toEqual({
      kind: 'unavailable',
    });
    const summarizer = createInvoicePaymentSummarizer('bad-records' as unknown as readonly VaultRecord[], scope);
    expect(summarizer(invoice)).toEqual({ kind: 'unavailable' });
  });

  it('unlock fails closed on non-Uint8Array keys and zeroizes valid key material', async () => {
    const store = new MemoryCasStore();
    const vault = new api.ReconciliationVault(store, scope, () => undefined);
    await expect(vault.unlock(null as unknown as Uint8Array)).rejects.toThrow(PortableVaultError);
    const badLen = new Uint8Array(16).fill(5);
    await expect(vault.unlock(badLen)).rejects.toThrow(PortableVaultError);
    expect(badLen.every((b) => b === 0)).toBe(true);

    const key = new Uint8Array(32).fill(VIEWING_KEY_FILL);
    await vault.unlock(key);
    expect(key.every((b) => b === 0)).toBe(true);
  });

  it('preserves PortableVaultError from session guard while wrapping raw crypto/JSON parse errors safely', async () => {
    const store = new MemoryCasStore();
    store.data.set(storeKey, encryptRawText('{"not_closed":'));
    const vault = await openVault(store);
    await expect(vault.readState()).rejects.toMatchObject({
      translation: { key: 'error.reconciliationVault.couldNotDecryptOrValidateTheReconciliationData' },
    });

    const staleStore = new MemoryCasStore();
    const seeded = await openVault(staleStore);
    await seeded.archiveReceipt(receiptFor(1), 5);
    let allow = true;
    const guarded = await openVault(staleStore, {
      guard: () => {
        if (!allow) {
          throw new PortableVaultError({ key: 'error.reconciliationVault.theReconciliationVaultIsLocked' });
        }
      },
    });
    allow = false;
    await expect(guarded.readState()).rejects.toMatchObject({
      translation: { key: 'error.reconciliationVault.theReconciliationVaultIsLocked' },
    });
  });

  it('rejects malformed inputs across registration, observation, quarantine, proposals, receipts, reorg, and envelopes', async () => {
    expect(() => api.registrationFromInvoice(null as unknown as Parameters<typeof api.registrationFromInvoice>[0], 1)).toThrow(PortableVaultError);
    expect(() =>
      api.registrationFromInvoice(
        {
          digest: `0x${'a'.repeat(64)}`,
          nonce: 'b'.repeat(32),
          chainId: scope.chainId,
          token: 'native',
          amountPolicy: { mode: 'fixed_token', tokenAmount: 'not-a-bigint' },
          createdAt: 1,
          expiresAt: 2,
        } as unknown as Parameters<typeof api.registrationFromInvoice>[0],
        1,
      ),
    ).toThrow(PortableVaultError);

    expect(() => api.exportReconciliationLedger('not-an-array' as unknown as readonly ReconciliationRecord[])).toThrow(PortableVaultError);
    expect(api.searchReconciliationRecords('not-an-array' as unknown as readonly ReconciliationRecord[], 'abc')).toEqual([]);
    expect(api.searchReconciliationRecords(['bad', null] as unknown as readonly ReconciliationRecord[], 'abc')).toEqual([]);
    expect(() => api.inspectReconciliationEnvelope(123 as unknown as string)).toThrow(PortableVaultError);
    expect(() => api.recordFromObservedMatch(null as unknown as Parameters<typeof api.recordFromObservedMatch>[0], scope.sellerKeyId)).toThrow(PortableVaultError);

    const vault = await openVault(new MemoryCasStore());
    await expect(vault.observeInvoicePayments('bad' as unknown as never)).rejects.toThrow(PortableVaultError);
    await expect(
      vault.observeInvoicePayments([], 'bad-guard' as unknown as () => void),
    ).rejects.toThrow(PortableVaultError);
    await expect(
      vault.observeInvoicePayments([], undefined, { from: 10n, through: 5n, canonicalHash: () => Promise.resolve(`0x${'1'.repeat(64)}`) }),
    ).rejects.toThrow(PortableVaultError);
    await expect(vault.quarantineInvoicePayments(-1n)).rejects.toThrow(PortableVaultError);
    await expect(
      vault.confirmProposal(null as unknown as VaultRecord, invoice.invoiceDigest),
    ).rejects.toThrow(PortableVaultError);
    await expect(
      vault.proposals('not-an-array' as unknown as readonly unknown[] as never),
    ).rejects.toThrow(PortableVaultError);
    await expect(vault.archiveReceipt(null as unknown as Parameters<typeof vault.archiveReceipt>[0])).rejects.toThrow(PortableVaultError);
    await expect(
      vault.invalidateFrom(-1n, [], () => Promise.resolve(`0x${'1'.repeat(64)}`)),
    ).rejects.toThrow(PortableVaultError);
    await expect(
      vault.invalidateFrom(1n, 'bad' as unknown as readonly VaultRecord[], () => Promise.resolve(`0x${'1'.repeat(64)}`)),
    ).rejects.toThrow(PortableVaultError);
    await expect(
      vault.invalidateFrom(1n, [], null as unknown as (block: bigint) => Promise<string>),
    ).rejects.toThrow(PortableVaultError);
  });
});
