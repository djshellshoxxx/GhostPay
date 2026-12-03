// Migration, refusal, seeded fuzz and stress coverage for the version-4 removed-registration-time format.
// Legacy fixtures are built at the plaintext level and encrypted with the unchanged v1 envelope, so each case
// exercises exactly what an older build would have written.
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { createReconciliationApi, type Envelope, type ReconciliationVaultStore } from './reconciliation-portable.js';

const { ReconciliationVault, validateRegisteredInvoice } = createReconciliationApi();
const scope = { sellerKeyId: 'b'.repeat(64), chainId: 84532 };
const slot = `${scope.sellerKeyId}:${scope.chainId}`;
const viewingKey = new Uint8Array(32).fill(5);
// Fixed so CI is reproducible; a failure report prints its own seed and path.
const SEED = 20261203;

class Store implements ReconciliationVaultStore {
  readonly data = new Map<string, string>();
  writes = 0;
  read(key: string): Promise<string | null> { return Promise.resolve(this.data.get(key) ?? null); }
  compareAndSwap(key: string, expected: string | null, next: string, guard: () => void): Promise<boolean> {
    this.writes++;
    guard();
    if ((this.data.get(key) ?? null) !== expected) return Promise.resolve(false);
    this.data.set(key, next);
    return Promise.resolve(true);
  }
}
const hex = (n: number, width: number): string => n.toString(16).padStart(width, '0');
function invoice(n: number) {
  return { version: 1 as const, invoiceDigest: `0x${hex(n, 64)}`, nonce: hex(n, 32), chainId: scope.chainId, asset: 'native',
    expectedNetMinorUnits: String(100 + n), createdAt: 1_000 + n, expiresAt: 2_000 + n, registeredAt: 1_500_000 + n };
}
function record(n: number) {
  const item = { version: 1 as const, ...scope, transactionHash: `0x${hex(n, 64)}`, blockNumber: String(100 + n),
    blockHash: `0x${'d'.repeat(64)}`, blockTimestamp: '1500', logIndex: n, stealthAddress: `0x${'e'.repeat(40)}`, asset: 'native',
    amountMinorUnits: '100', viewTagMatched: true, recordedAt: 1_600_000, evidenceStatus: 'verified-at-scan' as const,
    evidenceSource: 'verified-router-scan' as const, provenance: 'live-scan' as const };
  return { ...item, id: `${item.sellerKeyId}:${item.chainId}:${item.transactionHash}:${item.stealthAddress}:${item.blockHash}:${item.logIndex}` };
}
const v1Doc = () => ({ version: 1, records: [record(1), record(2)], invalidatedFrom: '90', tombstones: [record(9).id], saturated: false });
const v2Doc = (count = 2) => ({ version: 2, records: [record(1)], invalidatedFrom: null, tombstones: [], saturated: false,
  invoices: Array.from({ length: count }, (_, i) => invoice(i + 1)), receipts: [] });
const v3Doc = () => ({ ...v2Doc(), version: 3, invalidatedAt: 1_400_000, invalidatedFrom: '90' });

function encrypt(body: unknown): string {
  const header = { format: 'ghostpay-reconciliation', version: 1, ...scope, salt: randomBytes(32).toString('hex'), iv: randomBytes(12).toString('hex') };
  const key = hkdfSync('sha256', viewingKey, Buffer.from(header.salt, 'hex'), `GhostPay/reconciliation/v1/aes-gcm|${slot}`, 32);
  const cipher = createCipheriv('aes-256-gcm', Buffer.from(key), Buffer.from(header.iv, 'hex'));
  cipher.setAAD(Buffer.from(JSON.stringify(header)));
  return JSON.stringify({ ...header, ciphertext: Buffer.concat([cipher.update(JSON.stringify(body)), cipher.final(), cipher.getAuthTag()]).toString('hex') });
}
function decrypt(text: string): Record<string, unknown> & { version: number; invoices: Record<string, unknown>[] } {
  const { ciphertext, ...header } = JSON.parse(text) as Envelope;
  const key = hkdfSync('sha256', viewingKey, Buffer.from(header.salt, 'hex'), `GhostPay/reconciliation/v1/aes-gcm|${slot}`, 32);
  const bytes = Buffer.from(ciphertext, 'hex');
  const cipher = createDecipheriv('aes-256-gcm', Buffer.from(key), Buffer.from(header.iv, 'hex'));
  cipher.setAAD(Buffer.from(JSON.stringify(header)));
  cipher.setAuthTag(bytes.subarray(-16));
  return JSON.parse(Buffer.concat([cipher.update(bytes.subarray(0, -16)), cipher.final()]).toString()) as never;
}
async function seeded(body: unknown) {
  const store = new Store();
  store.data.set(slot, encrypt(body));
  const before = store.data.get(slot)!;
  const vault = new ReconciliationVault(store, scope, () => undefined);
  await vault.unlock(Uint8Array.from(viewingKey));
  return { store, vault, before };
}
const stripTime = (i: Record<string, unknown>) => ({ ...i, version: 2, registeredAt: null });
type Vault = InstanceType<typeof ReconciliationVault>;
/** Every writing entry point must refuse a document this build cannot read, leaving its bytes and write count alone. */
async function expectWritesRefused(vault: Vault): Promise<void> {
  await expect(vault.registerInvoice(invoice(77))).rejects.toThrow();
  await expect(vault.removeInvoice(invoice(1).invoiceDigest)).rejects.toThrow();
  await expect(vault.clearInvoices()).rejects.toThrow();
  await expect(vault.previewInvoiceTimestampCleanup()).rejects.toThrow();
  await expect(vault.previewImport(encrypt(v3Doc()))).rejects.toThrow();
}

describe('registration-time format migration from older encrypted documents', () => {
  it('reads a version-1 document losslessly without writing, and cleanup with nothing eligible writes nothing', async () => {
    const { store, vault, before } = await seeded(v1Doc());
    const state = await vault.readState();
    expect(state.records).toEqual(v1Doc().records);
    expect(state.invoices).toEqual([]);
    const preview = await vault.previewInvoiceTimestampCleanup();
    expect(preview.count).toBe(0);
    await vault.confirmInvoiceTimestampCleanup(preview);
    expect(store.data.get(slot)).toBe(before);
    expect(store.writes).toBe(0);
  });

  it('migrates a version-2 document to version 4, changing only the explicit format and save times', async () => {
    const old = v2Doc();
    const { store, vault } = await seeded(old);
    expect((await vault.readState()).invoices).toEqual(old.invoices);
    await vault.confirmInvoiceTimestampCleanup(await vault.previewInvoiceTimestampCleanup());
    const next = decrypt(store.data.get(slot)!);
    expect(next).toEqual({ ...old, version: 4, invalidatedAt: null, invoices: old.invoices.map(stripTime) });
    expect(store.writes).toBe(1);
  });

  it('migrates a version-3 document to version 4 with every other field byte-for-byte equal', async () => {
    const old = v3Doc();
    const { store, vault } = await seeded(old);
    await vault.confirmInvoiceTimestampCleanup(await vault.previewInvoiceTimestampCleanup());
    expect(decrypt(store.data.get(slot)!)).toEqual({ ...old, version: 4, invoices: old.invoices.map(stripTime) });
  });

  it('keeps ordinary writes on version 3 and never silently downgrades a version-4 document', async () => {
    const legacy = await seeded(v3Doc());
    await legacy.vault.registerInvoice(invoice(7));
    expect(decrypt(legacy.store.data.get(slot)!).version).toBe(3);

    const cleaned = await seeded({ ...v3Doc(), version: 4, invoices: v3Doc().invoices.map(stripTime) });
    await cleaned.vault.registerInvoice(invoice(7));
    const after = decrypt(cleaned.store.data.get(slot)!);
    expect(after.version).toBe(4);
    expect(after.invoices).toEqual([...v3Doc().invoices.map(stripTime), invoice(7)]);
  });

  it.each([0, 5, 99, -1, 4.5, '4', null])('refuses unknown document version %s on read, preview and import without writing', async (version) => {
    const body = { ...v3Doc(), version };
    const { store, vault, before } = await seeded(body);
    await expect(vault.readState()).rejects.toThrow();
    await expectWritesRefused(vault);
    const fresh = new Store();
    const target = new ReconciliationVault(fresh, scope, () => undefined);
    await target.unlock(Uint8Array.from(viewingKey));
    await expect(target.previewImport(before)).rejects.toThrow();
    expect(store.data.get(slot)).toBe(before);
    expect(store.writes + fresh.writes).toBe(0);
  });

  it('refuses a removed-time row inside a pre-version-4 document (no mixed downgrade)', async () => {
    for (const version of [2, 3]) {
      const { store, vault, before } = await seeded({ ...v3Doc(), ...(version === 2 ? { invalidatedAt: undefined } : {}), version,
        invoices: [stripTime(invoice(1))] });
      await expect(vault.readState()).rejects.toThrow();
      await expectWritesRefused(vault);
      expect(store.data.get(slot)).toBe(before);
      expect(store.writes).toBe(0);
    }
  });

  // A build that predates version 4 validates versions 1-3 only, exactly as this build treats version 5: the same
  // refusal path pins that an older reader rejects a newer vault on every writing API without rewriting it.
  it('pins the older-reader boundary: a newer-than-known vault is refused by every writing API without a write', async () => {
    const { store, vault, before } = await seeded({ ...v3Doc(), version: 5, invoices: v3Doc().invoices.map(stripTime) });
    await expectWritesRefused(vault);
    expect(store.data.get(slot)).toBe(before);
    expect(store.writes).toBe(0);
  });
});

describe('backup import across vault versions', () => {
  it('keeps a version-3 vault on version 3 when a version-4 backup brings no removed-time rows it lacks', async () => {
    const local = await seeded(v3Doc());
    const backup = encrypt({ ...v3Doc(), version: 4 });
    const preview = await local.vault.previewImport(backup);
    expect(preview.upgradesFormat).toBe(false);
    await local.vault.activateImport(preview);
    expect(decrypt(local.store.data.get(slot)!).version).toBe(3);
  });

  it('flags the upgrade when a backup brings removed-time rows, and writes version 4 only after that preview', async () => {
    const local = await seeded(v3Doc());
    const backup = encrypt({ ...v3Doc(), version: 4, invoices: [stripTime(invoice(9))] });
    const preview = await local.vault.previewImport(backup);
    expect(preview.upgradesFormat).toBe(true);
    await local.vault.activateImport(preview);
    const after = decrypt(local.store.data.get(slot)!);
    expect(after.version).toBe(4);
    expect(after.invoices).toEqual([...v3Doc().invoices, stripTime(invoice(9))]);
  });

  it('does not flag an upgrade for a vault that is already version 4', async () => {
    const local = await seeded({ ...v3Doc(), version: 4, invoices: v3Doc().invoices.map(stripTime) });
    const preview = await local.vault.previewImport(encrypt({ ...v3Doc(), version: 4, invoices: [stripTime(invoice(9))] }));
    expect(preview.upgradesFormat).toBe(false);
  });

  it('refuses activation without a write when a concurrent change makes the merge newly upgrade', async () => {
    // At preview the local vault already holds invoice 1 with its time, so the backup's removed-time copy is ignored.
    const local = await seeded(v3Doc());
    const backup = encrypt({ ...v3Doc(), version: 4, invoices: [stripTime(invoice(1))] });
    const preview = await local.vault.previewImport(backup);
    expect(preview.upgradesFormat).toBe(false);
    // Another handle removes invoice 1; the vault stays on version 3, but activation would now add the removed-time row.
    const other = new ReconciliationVault(local.store, scope, () => undefined);
    await other.unlock(Uint8Array.from(viewingKey));
    await other.removeInvoice(invoice(1).invoiceDigest);
    const afterOther = local.store.data.get(slot)!;
    const writes = local.store.writes;
    await expect(local.vault.activateImport(preview)).rejects.toThrow();
    expect(local.store.data.get(slot)).toBe(afterOther);
    expect(local.store.writes).toBe(writes);
    expect(decrypt(afterOther).version).toBe(3);
  });
});

describe('registration-time validation, seeded fuzz and stress', () => {
  it('accepts a registration exactly when its version and save-time representation agree', () => {
    const anyTime = fc.oneof(fc.constant(null), fc.constant(undefined), fc.integer({ min: -5, max: 5 }), fc.double(),
      fc.maxSafeInteger(), fc.constantFrom(8_640_000_000_000_000, 8_640_000_000_000_001, Number.MAX_SAFE_INTEGER + 2), fc.string({ maxLength: 4 }), fc.boolean());
    fc.assert(fc.property(fc.oneof(fc.constantFrom(0, 1, 2, 3), fc.string({ maxLength: 2 })), anyTime, (version, registeredAt) => {
      const candidate = { ...invoice(1), version, registeredAt };
      const ok = (version === 1 && Number.isSafeInteger(registeredAt) && (registeredAt as number) > 0 && (registeredAt as number) <= 8_640_000_000_000_000) ||
        (version === 2 && registeredAt === null);
      if (ok) expect(validateRegisteredInvoice(candidate)).toEqual(candidate);
      else expect(() => validateRegisteredInvoice(candidate)).toThrow();
    }), { numRuns: 1_000, seed: SEED });
  });

  it('never writes while reading arbitrary mutated document bodies', async () => {
    const keys = ['version', 'records', 'invoices', 'receipts', 'invalidatedFrom', 'invalidatedAt', 'tombstones', 'saturated'];
    await fc.assert(fc.asyncProperty(fc.constantFrom(...keys), fc.jsonValue({ maxDepth: 2 }), fc.boolean(), async (key, value, drop) => {
      const body: Record<string, unknown> = { ...v3Doc(), version: 4 };
      if (drop) delete body[key]; else body[key] = value;
      const { store, vault, before } = await seeded(body);
      await vault.readState().catch(() => undefined);
      const preview = await vault.previewInvoiceTimestampCleanup().catch(() => undefined);
      if (preview !== undefined) vault.cancelInvoiceTimestampCleanup(preview);
      expect(store.data.get(slot)).toBe(before);
      expect(store.writes).toBe(0);
    }), { numRuns: 150, seed: SEED });
  });

  it('cleans a full 500-registration vault in one write and keeps every registration', async () => {
    const old = { ...v3Doc(), invoices: Array.from({ length: 500 }, (_, i) => invoice(i + 1)) };
    const { store, vault } = await seeded(old);
    const preview = await vault.previewInvoiceTimestampCleanup();
    expect(preview.count).toBe(500);
    await vault.confirmInvoiceTimestampCleanup(preview);
    const next = decrypt(store.data.get(slot)!);
    expect(store.writes).toBe(1);
    expect(next.invoices).toHaveLength(500);
    expect(next).toEqual({ ...old, version: 4, invoices: old.invoices.map(stripTime) });
    // A second pass finds nothing eligible and writes nothing.
    const again = await vault.previewInvoiceTimestampCleanup();
    expect(again.count).toBe(0);
    await vault.confirmInvoiceTimestampCleanup(again);
    expect(store.writes).toBe(1);
  });
});
