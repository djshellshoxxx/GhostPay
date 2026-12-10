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

const verifiedRecord: ReconciliationRecord = {
  version: 1,
  ...scope,
  transactionHash: `0x${'4'.repeat(64)}`,
  blockNumber: '100',
  blockHash: `0x${'5'.repeat(64)}`,
  logIndex: 0,
  stealthAddress: `0x${'6'.repeat(40)}`,
  asset: 'native',
  amountMinorUnits: '100',
  viewTagMatched: true,
  blockTimestamp: '1500',
  recordedAt: 1_700_000_000_000,
  evidenceStatus: 'verified-at-scan',
  evidenceSource: 'verified-router-scan',
  id: `${scope.sellerKeyId}:${scope.chainId}:0x${'4'.repeat(64)}:0x${'6'.repeat(40)}:0x${'5'.repeat(64)}:0`,
};

describe('C09 encrypted reconciliation guards & seller isolation', () => {
  it('checks heights added by a second vault during reorg verification', async () => {
    const store = new MemoryCasStore();
    const vault = await openVault(store);
    const other = await openVault(store);
    await vault.save(verifiedRecord);
    const txHash = `0x${'7'.repeat(64)}`;
    const concurrent = {
      ...verifiedRecord, blockNumber: '101', transactionHash: txHash,
      id: verifiedRecord.id.replace(verifiedRecord.transactionHash, txHash),
    };
    let added = false;
    await vault.invalidateFrom(100n, [], async (height) => {
      if (!added) {
        added = true;
        await other.save(concurrent);
      }
      return height === 100n ? verifiedRecord.blockHash : `0x${'8'.repeat(64)}`;
    });
    const records = await other.read();
    expect(records.find((r) => r.id === verifiedRecord.id)?.evidenceStatus).toBe('verified-at-scan');
    expect(records.find((r) => r.id === concurrent.id)?.evidenceStatus).toBe('invalidated-after-reorg');
  });

  it('reports an unresolved reorg when competing commits exhaust CAS retries', async () => {
    const store = new MemoryCasStore();
    const vault = await openVault(store);
    const other = await openVault(store);
    await vault.save(verifiedRecord);
    let otherCommit = '';
    let reads = 0;
    const orphan = `0x${'8'.repeat(64)}`;
    await expect(vault.invalidateFrom(100n, [], async () => {
      reads++;
      await other.clearInvoices();
      otherCommit = await other.exportEncrypted();
      return orphan;
    })).rejects.toMatchObject({
      translation: { key: 'error.reconciliationVault.reconciliationDataChangedInAnotherTabReloadAndTryAgain' },
    });
    expect(reads).toBe(4);
    expect(await vault.exportEncrypted()).toBe(otherCommit);
    expect((await vault.read())[0]?.evidenceStatus).toBe('verified-at-scan');
    await vault.invalidateFrom(100n, [], () => Promise.resolve(orphan));
    expect((await vault.read())[0]?.evidenceStatus).toBe('invalidated-after-reorg');
  });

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

  it('audit fixes: handles empty caught-up pages, wraps ledger timestamp errors on decrypt, enforces outer revision across awaits, and quarantines conflicting tx orders symmetrically', async () => {
    expect(() => checkpointKeyId('02|aa', '03bb')).toThrow(TypeError);
    expect(() => checkpointKeyId('02aa', '03|bb')).toThrow(TypeError);

    // HIGH-1: caught-up empty pages (through === from - 1n) succeed; invalid finalizedThrough fails closed
    const emptyVault = await openVault(new MemoryCasStore());
    const hashFn = (): Promise<string> => Promise.resolve(`0x${'1'.repeat(64)}`);
    await expect(emptyVault.observeInvoicePayments([], undefined, { from: 10n, through: 9n, canonicalHash: hashFn })).resolves.toBeUndefined();
    await expect(emptyVault.observeInvoicePayments([], undefined, { from: 0n, through: -1n, canonicalHash: hashFn })).resolves.toBeUndefined();
    await expect(
      emptyVault.observeInvoicePayments([], undefined, { from: 1n, through: 2n, finalizedThrough: '1' as unknown as bigint, canonicalHash: hashFn }),
    ).rejects.toThrow(PortableVaultError);

    // HIGH-2: malformed blockTimestamp inside encrypted doc wraps into couldNotDecryptOrValidateTheReconciliationData
    const tsStore = new MemoryCasStore();
    const badRecord = {
      version: 1,
      ...scope,
      transactionHash: `0x${'1'.repeat(64)}`,
      blockNumber: '100',
      blockHash: `0x${'2'.repeat(64)}`,
      logIndex: 0,
      stealthAddress: `0x${'3'.repeat(40)}`,
      asset: 'native',
      amountMinorUnits: '100',
      viewTagMatched: true,
      blockTimestamp: '0x01',
      recordedAt: 1_700_000_000_000,
      evidenceStatus: 'verified-at-scan',
      evidenceSource: 'verified-router-scan',
      provenance: 'live-scan',
      id: `${scope.sellerKeyId}:${scope.chainId}:0x${'1'.repeat(64)}:0x${'3'.repeat(40)}:0x${'2'.repeat(64)}:0`,
    };
    const badCipherDoc = {
      version: 3,
      records: [badRecord],
      invalidatedFrom: null,
      invalidatedAt: null,
      tombstones: [],
      saturated: false,
      invoices: [],
      receipts: [],
    };
    const tsHeader = {
      format: 'ghostpay-reconciliation',
      version: 1,
      sellerKeyId: scope.sellerKeyId,
      chainId: scope.chainId,
      salt: randomBytes(32).toString('hex'),
      iv: randomBytes(12).toString('hex'),
    };
    const tsKey = hkdfSync('sha256', Buffer.alloc(32, VIEWING_KEY_FILL), Buffer.from(tsHeader.salt, 'hex'), `GhostPay/reconciliation/v1/aes-gcm|${scopeKeyId(scope)}`, 32);
    const tsCipher = createCipheriv('aes-256-gcm', Buffer.from(tsKey), Buffer.from(tsHeader.iv, 'hex'));
    tsCipher.setAAD(Buffer.from(JSON.stringify(tsHeader)));
    const tsEnc = Buffer.concat([tsCipher.update(JSON.stringify(badCipherDoc), 'utf8'), tsCipher.final(), tsCipher.getAuthTag()]);
    tsStore.data.set(storeKey, JSON.stringify({ ...tsHeader, ciphertext: tsEnc.toString('hex') }));
    const tsVault = await openVault(tsStore);
    await expect(tsVault.readState()).rejects.toMatchObject({
      translation: { key: 'error.reconciliationVault.couldNotDecryptOrValidateTheReconciliationData' },
    });

    // MEDIUM-4: invalid actionGuard fails cleanly with PortableVaultError when canonical reads trigger; lock/re-unlock mid-await fences commit
    const raceStore = new MemoryCasStore();
    const raceVault = await openVault(raceStore, { now: () => 1_700_000_000_000 });
    await raceVault.registerInvoice(invoice);
    const missingRec = verifiedRecord;
    await raceVault.save(missingRec);
    await expect(
      raceVault.observeInvoicePayments([], 'bad-guard' as unknown as () => void, {
        from: 99n,
        through: 101n,
        canonicalHash: hashFn,
      }),
    ).rejects.toThrow(PortableVaultError);
    await expect(
      raceVault.observeInvoicePayments([], undefined, {
        from: 99n,
        through: 101n,
        canonicalHash: async () => {
          raceVault.lock();
          await raceVault.unlock(new Uint8Array(32).fill(VIEWING_KEY_FILL));
          return `0x${'5'.repeat(64)}`;
        },
      }),
    ).rejects.toMatchObject({
      translation: { key: 'error.reconciliationVault.reconciliationVaultActionBecameStale' },
    });

    // MEDIUM-5: order-independent quarantine when same tx has an unrelated log A and candidate log B
    const txSame = `0x${'7'.repeat(64)}`;
    const bHash = `0x${'8'.repeat(64)}`;
    const unrelatedLog: ReconciliationRecord = {
      version: 1,
      ...scope,
      transactionHash: txSame,
      blockNumber: '100',
      blockHash: bHash,
      logIndex: 0,
      stealthAddress: `0x${'9'.repeat(40)}`,
      asset: 'native',
      amountMinorUnits: '999',
      viewTagMatched: true,
      blockTimestamp: '1500',
      recordedAt: 1_700_000_000_000,
      evidenceStatus: 'verified-at-scan',
      evidenceSource: 'verified-router-scan',
      id: `${scope.sellerKeyId}:${scope.chainId}:${txSame}:0x${'9'.repeat(40)}:${bHash}:0`,
    };
    const candidateLog: ReconciliationRecord = {
      ...unrelatedLog,
      logIndex: 1,
      stealthAddress: `0x${'a'.repeat(40)}`,
      amountMinorUnits: '100',
      id: `${scope.sellerKeyId}:${scope.chainId}:${txSame}:0x${'a'.repeat(40)}:${bHash}:1`,
    };
    const vAB = await openVault(new MemoryCasStore(), { now: () => 1_700_000_000_000 });
    await vAB.registerInvoice(invoice);
    await vAB.observeInvoicePayments([unrelatedLog, candidateLog]);
    const vBA = await openVault(new MemoryCasStore(), { now: () => 1_700_000_000_000 });
    await vBA.registerInvoice(invoice);
    await vBA.observeInvoicePayments([candidateLog, unrelatedLog]);
    const rAB = (await vAB.readState()).records.map((r) => [r.id, r.evidenceStatus]).sort();
    const rBA = (await vBA.readState()).records.map((r) => [r.id, r.evidenceStatus]).sort();
    expect(rAB).toEqual(rBA);
    expect(rAB.every(([, status]) => status === 'unverified-at-scan')).toBe(true);

    // LOW-9: getter-TOCTOU protection returns clean copies & snapshots records
    const toctouRec: Record<string, unknown> = {
      version: 1,
      ...scope,
      transactionHash: txSame,
      blockNumber: '100',
      blockHash: bHash,
      logIndex: 2,
      stealthAddress: `0x${'b'.repeat(40)}`,
      asset: 'native',
      amountMinorUnits: '100',
      viewTagMatched: true,
      invoiceDigest: invoice.invoiceDigest,
      recordedAt: 1_700_000_000_000,
      evidenceStatus: 'verified-at-scan',
      evidenceSource: 'verified-router-scan',
      provenance: 'live-scan',
      id: `${scope.sellerKeyId}:${scope.chainId}:${txSame}:0x${'b'.repeat(40)}:${bHash}:2`,
    };
    let reads = 0;
    Object.defineProperty(toctouRec, 'amountMinorUnits', {
      enumerable: true,
      get() {
        reads++;
        return reads === 1 ? '100' : '999999';
      },
    });
    const summary = createInvoicePaymentSummarizer([toctouRec as unknown as VaultRecord], scope)(invoice);
    expect(reads).toBe(1);
    expect(summary).toEqual({
      kind: 'equal',
      observedMinorUnits: '100',
      expectedMinorUnits: '100',
      observationCount: 1,
    });
  });
});

function scopeKeyId(target: ReconciliationScope): string {
  return `${target.sellerKeyId}:${target.chainId}`;
}
