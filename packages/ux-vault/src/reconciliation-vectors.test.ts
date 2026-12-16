import { execFileSync } from 'node:child_process';
import { createDecipheriv, hkdfSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { createReconciliationApi, type ReconciliationScope, type ReconciliationVaultStore } from './portable.js';

// Frozen byte-level vectors for the reconciliation vault envelope (format `ghostpay-reconciliation` v1) carrying document
// versions 1, 2 and 3 (test-vectors/reconciliation.json). The file is written by test-vectors/generate-reconciliation.mjs
// with node:crypto only (plus @noble for the signed receipts); that generator never imports GhostPay code, so this is a
// cross-implementation check. It uses only the public `createReconciliationApi` surface (`previewImport`,
// `activateImport`, `readState`, `exportEncrypted`) so it stays valid while the vault internals change.
// If a vector and the code disagree, decide which one is right; never edit expected values to make this pass.

interface Authentic {
  /** Parameters under which the ciphertext really decrypts: proves a refusal comes from the one deliberate defect. */
  readonly viewingKeyHex: string;
  readonly scope: ReconciliationScope;
  readonly aad: string;
}
interface PreviewFields {
  readonly readOnly: boolean;
  readonly recordCount: number;
  readonly invalidatedCount: number;
  readonly invoiceCount: number;
  readonly receiptCount: number;
  readonly receiptSkippedCount: number;
}
interface ValidVector {
  readonly id: string;
  readonly note: string;
  readonly documentVersion: 1 | 2 | 3;
  readonly envelope: string;
  readonly aad: string;
  readonly document: Record<string, unknown>;
  readonly expected: { readonly preview: PreviewFields; readonly migrated: Record<string, unknown> };
}
interface InvalidVector {
  readonly id: string;
  readonly note: string;
  readonly envelope: string;
  readonly error: string;
  readonly authentic: Authentic | null;
}
interface Vectors {
  readonly scope: ReconciliationScope;
  readonly viewingKeyHex: string;
  readonly limits: { readonly maxRecords: number };
  readonly valid: readonly ValidVector[];
  readonly invalid: readonly InvalidVector[];
}

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
const vectors = JSON.parse(readFileSync(new URL('../../../test-vectors/reconciliation.json', import.meta.url), 'utf8')) as Vectors;
const HEADER_ORDER = ['format', 'version', 'sellerKeyId', 'chainId', 'salt', 'iv', 'ciphertext'];
const NOW = 1_700_000_000_000;
const api = createReconciliationApi();

class MemoryStore implements ReconciliationVaultStore {
  public readonly data = new Map<string, string>();
  public read(key: string): Promise<string | null> {
    return Promise.resolve(this.data.get(key) ?? null);
  }
  public compareAndSwap(key: string, expected: string | null, next: string, guard: () => void): Promise<boolean> {
    guard();
    if ((this.data.get(key) ?? null) !== expected) return Promise.resolve(false);
    this.data.set(key, next);
    return Promise.resolve(true);
  }
}

async function openVault(store: MemoryStore): Promise<InstanceType<typeof api.ReconciliationVault>> {
  const vault = new api.ReconciliationVault(store, vectors.scope, () => undefined, () => NOW);
  await vault.unlock(Uint8Array.from(Buffer.from(vectors.viewingKeyHex, 'hex')));
  return vault;
}

/** Reference decryption straight from the format description: HKDF-SHA256, AES-256-GCM, 128-bit tag at the end. */
function nodeDecrypt(envelopeText: string, authentic: Authentic): string {
  const envelope = JSON.parse(envelopeText) as { salt: string; iv: string; ciphertext: string };
  const key = Buffer.from(
    hkdfSync(
      'sha256',
      Buffer.from(authentic.viewingKeyHex, 'hex'),
      Buffer.from(envelope.salt, 'hex'),
      `GhostPay/reconciliation/v1/aes-gcm|${authentic.scope.sellerKeyId}:${String(authentic.scope.chainId)}`,
      32,
    ),
  );
  const sealed = Buffer.from(envelope.ciphertext, 'hex');
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(envelope.iv, 'hex'));
  decipher.setAAD(Buffer.from(authentic.aad, 'utf8'));
  decipher.setAuthTag(sealed.subarray(sealed.length - 16));
  return Buffer.concat([decipher.update(sealed.subarray(0, sealed.length - 16)), decipher.final()]).toString('utf8');
}

const canonical = (aad: string): Authentic => ({ viewingKeyHex: vectors.viewingKeyHex, scope: vectors.scope, aad });
const storeKey = `${vectors.scope.sellerKeyId}:${String(vectors.scope.chainId)}`;

describe('reconciliation vault frozen vectors', () => {
  it('the committed file is exactly what the independent generator writes (only date and node version may differ)', () => {
    // Fails closed: a non-zero exit (drift, missing generator, missing file) throws.
    const out = execFileSync(process.execPath, ['test-vectors/generate-reconciliation.mjs', '--check'], { cwd: repoRoot, encoding: 'utf8' });
    expect(out).toContain('reconciliation.json is up to date');
  });

  it('covers envelope v1 with document versions 1, 2 and 3 and every required negative family', () => {
    expect(new Set(vectors.valid.map((v) => v.documentVersion))).toEqual(new Set([1, 2, 3]));
    const ids = vectors.invalid.map((v) => v.id);
    for (const family of ['reordered-header-keys', 'aad-', 'records-over-cap', 'wrong-viewing-key', 'other-seller-scope', 'other-chain-scope', 'scope-header-rewritten'])
      expect(ids.some((id) => id.includes(family)), family).toBe(true);
    expect(new Set(ids).size).toBe(ids.length);
    expect(vectors.limits.maxRecords).toBe(api.MAX_RECONCILIATION_RECORDS);
  });

  it('every write seals under a fresh salt and nonce, so no key and nonce pair is reused', async () => {
    const store = new MemoryStore();
    const vault = await openVault(store);
    await vault.activateImport(await vault.previewImport(vectors.valid[0]!.envelope));
    const salts = new Set<string>();
    const nonces = new Set<string>();
    for (let write = 0; write < 4; write++) {
      const header = JSON.parse(store.data.get(storeKey)!) as { salt: string; iv: string };
      salts.add(header.salt);
      nonces.add(header.iv);
      await vault.clearRecords(); // always rewrites the envelope
    }
    expect(salts.size).toBe(4);
    expect(nonces.size).toBe(4);
  });

  describe.each(vectors.valid)('valid $id', (vector) => {
    it('is an authentic envelope: the reference decryption returns the exact legacy document bytes, header in format order', () => {
      expect(Object.keys(JSON.parse(vector.envelope) as object)).toEqual(HEADER_ORDER);
      const { ciphertext, ...header } = JSON.parse(vector.envelope) as Record<string, unknown>;
      expect(typeof ciphertext).toBe('string');
      expect(vector.aad).toBe(JSON.stringify(header));
      expect(nodeDecrypt(vector.envelope, canonical(vector.aad))).toBe(JSON.stringify(vector.document));
      expect(vector.document['version']).toBe(vector.documentVersion);
    });

    it('previewImport decrypts it into an empty vault and reports the exact counts', async () => {
      const store = new MemoryStore();
      const vault = await openVault(store);
      const preview = await vault.previewImport(vector.envelope);
      expect(preview).toMatchObject(vector.expected.preview);
      expect(store.data.size).toBe(0);
    });

    it('activateImport migrates it to the exact version-3 document and re-encrypts under a fresh salt and nonce', async () => {
      const store = new MemoryStore();
      const vault = await openVault(store);
      await vault.activateImport(await vault.previewImport(vector.envelope));

      const migrated = vector.expected.migrated;
      const state = await vault.readState();
      expect(state.records).toEqual(migrated['records']);
      expect(state.invoices).toEqual(migrated['invoices']);
      expect(state.receipts).toEqual(migrated['receipts']);
      expect(state.readOnly).toBe(migrated['saturated']);

      // The stored ciphertext is the migrated document, checked with the reference decryption (cutoffs and tombstones
      // are not visible through readState).
      const stored = store.data.get(storeKey);
      expect(stored).toBeDefined();
      expect(await vault.exportEncrypted()).toBe(stored);
      const header = JSON.parse(stored!) as Record<string, unknown>;
      const { ciphertext: _sealed, ...unsealed } = header;
      void _sealed;
      expect(unsealed).toMatchObject({ format: 'ghostpay-reconciliation', version: 1, ...vectors.scope });
      const source = JSON.parse(vector.envelope) as { salt: string; iv: string };
      expect(header['salt']).not.toBe(source.salt);
      expect(header['iv']).not.toBe(source.iv);
      expect(JSON.parse(nodeDecrypt(stored!, canonical(JSON.stringify(unsealed))))).toEqual(migrated);
    });
  });

  describe.each(vectors.invalid)('invalid $id', (vector) => {
    if (vector.authentic !== null) {
      const authentic = vector.authentic;
      it('is authentic under its stated parameters, so only the deliberate defect can cause the refusal', () => {
        const plaintext: unknown = JSON.parse(nodeDecrypt(vector.envelope, authentic));
        expect(plaintext).toBeTypeOf('object');
      });
    }

    it(`fails closed with ${vector.error} and writes nothing`, async () => {
      const store = new MemoryStore();
      const vault = await openVault(store);
      await expect(vault.previewImport(vector.envelope)).rejects.toMatchObject({ code: vector.error });
      expect(store.data.size).toBe(0);
      expect((await vault.readState()).records).toEqual([]);
    });
  });
});
