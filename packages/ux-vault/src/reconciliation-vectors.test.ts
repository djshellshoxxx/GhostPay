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
// The web app builds its vault scope as { chainId, sellerKeyId }, and the vault writes the header in the key order of the
// scope it was given, so its real backups carry chainId first. The associated data follows the file's own order.
const CHAIN_FIRST_ORDER = ['format', 'version', 'chainId', 'sellerKeyId', 'salt', 'iv', 'ciphertext'];
const CONTROL_ID = 'envelope-v1-document-v3-minimal-control';
const CHAIN_FIRST_ID = 'envelope-v1-document-v3-chain-id-first';
const SATURATED_ID = 'envelope-v1-document-v3-saturated-cutoff';
const NO_TIME_SATURATED_IDS = [
  'envelope-v1-document-v1-saturated-cutoff-no-time',
  'envelope-v1-document-v2-saturated-cutoff-no-time',
  'envelope-v1-document-v3-saturated-cutoff-null-time',
] as const;
const NO_TIME_UNSATURATED_ID = 'envelope-v1-document-v1-unsaturated-cutoff-no-time';
const BLOCK_ZERO_ID = 'envelope-v1-document-v3-cutoff-block-zero';
const TOMBSTONE_CAP_ID = 'envelope-v1-document-v3-tombstones-at-cap-2000';
const LATEST_TIME_ID = 'envelope-v1-document-v3-times-at-the-latest-time';
const PRETTY_ID = 'envelope-v1-document-v3-pretty-printed-envelope';
const DUPLICATE_KEY_PREFIX = 'header-duplicate-key';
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
// The vault persists the envelope text under this store key (sellerKeyId:chainId); the key format is frozen with the vectors.
const storeKey = `${vectors.scope.sellerKeyId}:${String(vectors.scope.chainId)}`;

const controlEnvelopeOf = (all: Vectors): Record<string, unknown> =>
  JSON.parse(all.valid.find((v) => v.id === CONTROL_ID)?.envelope ?? '{}') as Record<string, unknown>;

/** Imports a vector into an empty vault through the public surface and decrypts what the vault stored, with the reference reader. */
async function importAndDecryptStored(vector: ValidVector): Promise<{
  readonly state: Awaited<ReturnType<InstanceType<typeof api.ReconciliationVault>['readState']>>;
  readonly stored: Record<string, unknown>;
}> {
  const store = new MemoryStore();
  const vault = await openVault(store);
  await vault.activateImport(await vault.previewImport(vector.envelope));
  const text = store.data.get(storeKey);
  expect(text).toBeDefined();
  const { ciphertext: sealed, ...header } = JSON.parse(text!) as Record<string, unknown>;
  void sealed;
  return {
    state: await vault.readState(),
    stored: JSON.parse(nodeDecrypt(text!, canonical(JSON.stringify(header)))) as Record<string, unknown>,
  };
}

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

  describe('positive control for the shared base document', () => {
    // About a third of the refusals are built on one minimal version 3 document. Refusals collapse into one generic code
    // when that document is itself defective, so the document must be proven acceptable on its own, and every refusal built
    // on it must differ from the accepted envelope by exactly one deliberate defect.
    const control = vectors.valid.find((v) => v.id === CONTROL_ID);
    const controlText = control === undefined ? '' : JSON.stringify(control.document);
    const controlEnvelope = JSON.parse(control?.envelope ?? '{}') as Record<string, unknown>;
    const byFamily = (prefixes: readonly string[]): readonly InvalidVector[] =>
      vectors.invalid.filter((v) => prefixes.some((prefix) => v.id.startsWith(prefix)));

    it('exists and is accepted by previewImport with exactly one record', async () => {
      expect(control).toBeDefined();
      const vault = await openVault(new MemoryStore());
      expect(await vault.previewImport(control!.envelope)).toMatchObject({ recordCount: 1, invalidatedCount: 0, readOnly: false });
    });

    const sealedOverControl = byFamily(['reordered-header-keys', 'aad-', 'wrong-viewing-key', 'other-seller-scope', 'other-chain-scope', 'scope-header-rewritten']);
    it('lists the refusals sealed over the control document', () => {
      expect(sealedOverControl.length).toBeGreaterThanOrEqual(11);
    });
    it.each(sealedOverControl)('refusal $id carries the control document under its stated parameters', (vector) => {
      expect(vector.authentic).not.toBeNull();
      expect(nodeDecrypt(vector.envelope, vector.authentic!)).toBe(controlText);
    });

    it.each(byFamily(['reordered-header-keys']))('refusal $id is the control envelope with only its key order changed', (vector) => {
      const parsed = JSON.parse(vector.envelope) as Record<string, unknown>;
      expect(parsed).toEqual(controlEnvelope);
      expect(Object.keys(parsed)).not.toEqual(HEADER_ORDER);
    });

    // The duplicate-key refusal is damaged in the text only: the parsed object is the control envelope.
    const textual = vectors.invalid.filter((v) => v.id.startsWith(DUPLICATE_KEY_PREFIX));
    const damaged = vectors.invalid.filter((v) => v.authentic === null && !v.id.startsWith(DUPLICATE_KEY_PREFIX));
    it('lists the damaged-envelope refusals', () => {
      expect(damaged.length).toBeGreaterThanOrEqual(18);
      expect(textual).toHaveLength(1);
    });
    it.each(textual)('refusal $id reads as exactly the control envelope under a lenient parser but repeats a key in the text', (vector) => {
      expect(JSON.parse(vector.envelope)).toEqual(controlEnvelope);
      expect(vector.envelope).not.toBe(control?.envelope);
      expect(vector.envelope.match(/"iv":/g)).toHaveLength(2);
    });
    it.each(damaged)('refusal $id differs from the control envelope in exactly one field', (vector) => {
      const parsed = JSON.parse(vector.envelope) as Record<string, unknown>;
      const names = new Set([...Object.keys(parsed), ...Object.keys(controlEnvelope)]);
      const differing = [...names].filter((name) => JSON.stringify(parsed[name]) !== JSON.stringify(controlEnvelope[name]));
      expect(differing, vector.id).toHaveLength(1);
    });
  });

  describe('saturated cutoff boundaries', () => {
    // Hand-listed, independent of the generated expectations: a saturated import invalidates a record exactly when its block
    // is at or above invalidatedFrom AND it was recorded strictly before invalidatedAt. Both edges are on both sides.
    const vector = vectors.valid.find((v) => v.id === SATURATED_ID);
    const CUT_BLOCK = 100n;
    const CUT_AT = 1_700_000_000_000;
    const records = ((vector?.document['records'] ?? []) as readonly { blockNumber: string; recordedAt: number; id: string }[]).map((r) => ({
      id: r.id,
      block: BigInt(r.blockNumber),
      at: r.recordedAt,
    }));
    const invalidIds = new Set(
      ((vector?.expected.migrated['records'] ?? []) as readonly { id: string; evidenceStatus: string }[])
        .filter((r) => r.evidenceStatus === 'invalidated-after-reorg')
        .map((r) => r.id),
    );
    const cases: readonly { name: string; pick: (r: { block: bigint; at: number }) => boolean; invalid: boolean }[] = [
      { name: 'block exactly at the cutoff block, recorded before the cutoff time', pick: (r) => r.block === CUT_BLOCK && r.at < CUT_AT, invalid: true },
      { name: 'block one below the cutoff block, recorded before the cutoff time', pick: (r) => r.block === CUT_BLOCK - 1n && r.at < CUT_AT, invalid: false },
      { name: 'block above the cutoff block, recorded one millisecond before the cutoff time', pick: (r) => r.block > CUT_BLOCK && r.at === CUT_AT - 1, invalid: true },
      { name: 'block above the cutoff block, recorded exactly at the cutoff time', pick: (r) => r.block > CUT_BLOCK && r.at === CUT_AT, invalid: false },
    ];
    it('document carries the cutoff the cases assume', () => {
      expect(vector?.document['invalidatedFrom']).toBe(CUT_BLOCK.toString());
      expect(vector?.document['invalidatedAt']).toBe(CUT_AT);
      expect(vector?.document['saturated']).toBe(true);
    });
    it.each(cases)('$name', async ({ pick, invalid }) => {
      const picked = records.filter(pick);
      expect(picked).toHaveLength(1);
      expect(invalidIds.has(picked[0]!.id)).toBe(invalid);
      // And the code agrees, through the public surface.
      const vault = await openVault(new MemoryStore());
      await vault.activateImport(await vault.previewImport(vector!.envelope));
      const stored = (await vault.readState()).records.find((r) => r.id === picked[0]!.id);
      expect(stored?.evidenceStatus === 'invalidated-after-reorg').toBe(invalid);
    });
  });

  describe('cutoff block without a cutoff time', () => {
    // Hand-listed, independent of the generated expectations. Without a cutoff time a saturated import covers every record
    // at or above the cutoff block, whatever its recorded time (the block-150 record was recorded in the far future); the
    // record one block below the cutoff is not covered. The unsaturated twin invalidates nothing and only carries the cutoff.
    const CUT_BLOCK = 100;
    const find = (id: string): ValidVector | undefined => vectors.valid.find((v) => v.id === id);
    const recordAt = (vector: ValidVector | undefined, block: number): { id: string; recordedAt: number } => {
      const matching = ((vector?.document['records'] ?? []) as readonly { id: string; blockNumber: string; recordedAt: number }[]).filter(
        (r) => r.blockNumber === String(block),
      );
      expect(matching).toHaveLength(1);
      return matching[0]!;
    };
    const cases = NO_TIME_SATURATED_IDS.flatMap((id) =>
      [
        { block: CUT_BLOCK - 1, invalid: false },
        { block: CUT_BLOCK, invalid: true },
        { block: 150, invalid: true },
      ].map((c) => ({ id, ...c })),
    );

    it.each(NO_TIME_SATURATED_IDS)('%s carries a saturated cutoff block and no cutoff time', (id) => {
      const vector = find(id);
      expect(vector?.document['invalidatedFrom']).toBe(String(CUT_BLOCK));
      expect(vector?.document['saturated']).toBe(true);
      expect(vector?.document['invalidatedAt'] ?? null).toBeNull();
      expect(vector?.documentVersion).toBe(Number(/document-v(\d)/.exec(id)![1]));
      expect(recordAt(vector, 150).recordedAt).toBeGreaterThan(NOW);
    });
    it.each(cases)('$id: record at block $block is stored invalid = $invalid', async ({ id, block, invalid }) => {
      const vector = find(id);
      const picked = recordAt(vector, block);
      const migrated = ((vector?.expected.migrated['records'] ?? []) as readonly { id: string; evidenceStatus: string }[]).find((r) => r.id === picked.id);
      expect(migrated?.evidenceStatus === 'invalidated-after-reorg').toBe(invalid);
      const { state, stored } = await importAndDecryptStored(vector!);
      expect(state.readOnly).toBe(true);
      expect(state.records.find((r) => r.id === picked.id)?.evidenceStatus === 'invalidated-after-reorg').toBe(invalid);
      expect(stored['invalidatedFrom']).toBe(String(CUT_BLOCK));
      expect(stored['invalidatedAt']).toBeNull();
    });
    it('the unsaturated twin invalidates nothing and only carries the cutoff over', async () => {
      const vector = find(NO_TIME_UNSATURATED_ID);
      expect(vector?.document['saturated']).toBe(false);
      expect(vector?.document['invalidatedFrom']).toBe(String(CUT_BLOCK));
      const { state, stored } = await importAndDecryptStored(vector!);
      expect(state.readOnly).toBe(false);
      expect(state.records).toHaveLength(3);
      expect(state.records.filter((r) => r.evidenceStatus === 'invalidated-after-reorg')).toHaveLength(0);
      expect(stored['invalidatedFrom']).toBe(String(CUT_BLOCK));
      expect(stored['invalidatedAt']).toBeNull();
      expect(stored['saturated']).toBe(false);
    });
  });

  describe('accepted boundaries of the document validator', () => {
    it('cutoff block "0" is accepted and stays "0" (not null) after activation', async () => {
      const vector = vectors.valid.find((v) => v.id === BLOCK_ZERO_ID);
      expect(vector?.document['invalidatedFrom']).toBe('0');
      const { state, stored } = await importAndDecryptStored(vector!);
      expect(state.readOnly).toBe(false);
      expect(state.records).toHaveLength(1);
      expect(stored['invalidatedFrom']).toBe('0');
      expect(stored['invalidatedAt']).toBeNull();
    });
    it('exactly 2000 tombstones are accepted, all kept, and do not saturate the vault', async () => {
      const vector = vectors.valid.find((v) => v.id === TOMBSTONE_CAP_ID);
      const tombstones = (vector?.document['tombstones'] ?? []) as readonly string[];
      expect(tombstones).toHaveLength(2000);
      expect(new Set(tombstones).size).toBe(2000);
      expect(tombstones.every((id) => id.startsWith(`${storeKey}:`))).toBe(true);
      const { state, stored } = await importAndDecryptStored(vector!);
      expect(state.readOnly).toBe(false);
      expect(stored['saturated']).toBe(false);
      expect(stored['tombstones']).toEqual(tombstones);
    });
    it('a cutoff time and an archive time of exactly 8640000000000000 are accepted and kept', async () => {
      const vector = vectors.valid.find((v) => v.id === LATEST_TIME_ID);
      expect(vector?.document['invalidatedAt']).toBe(8_640_000_000_000_000);
      const { state, stored } = await importAndDecryptStored(vector!);
      expect(state.receipts).toHaveLength(1);
      expect(stored['invalidatedAt']).toBe(8_640_000_000_000_000);
      expect((stored['receipts'] as readonly { archivedAt: number }[])[0]?.archivedAt).toBe(8_640_000_000_000_000);
    });
  });

  describe('envelope whitespace', () => {
    it('a pretty-printed envelope is the control envelope with only its whitespace changed', () => {
      const vector = vectors.valid.find((v) => v.id === PRETTY_ID);
      expect(vector?.envelope).toContain('\n  "format"');
      expect(JSON.parse(vector?.envelope ?? '{}')).toEqual(controlEnvelopeOf(vectors));
      expect(vector?.aad).toBe(JSON.stringify(Object.fromEntries(Object.entries(controlEnvelopeOf(vectors)).filter(([key]) => key !== 'ciphertext'))));
    });
  });

  describe.each(vectors.valid)('valid $id', (vector) => {
    it('is an authentic envelope: the reference decryption returns the exact legacy document bytes, header in format order', () => {
      expect(Object.keys(JSON.parse(vector.envelope) as object)).toEqual(vector.id === CHAIN_FIRST_ID ? CHAIN_FIRST_ORDER : HEADER_ORDER);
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
      expect([...store.data.keys()]).toEqual([storeKey]);
      const header = JSON.parse(stored!) as Record<string, unknown>;
      const { ciphertext: _sealed, ...unsealed } = header;
      void _sealed;
      expect(unsealed).toMatchObject({ format: 'ghostpay-reconciliation', version: 1, ...vectors.scope });
      // Writer side: the header spreads the vault's scope, so a scope given in the documented key order must be written in
      // the documented key order. The associated data is the header text in file order, so this pins what a reader sees.
      expect(Object.keys(header)).toEqual(HEADER_ORDER);
      const source = JSON.parse(vector.envelope) as { salt: string; iv: string };
      expect(header['salt']).not.toBe(source.salt);
      expect(header['iv']).not.toBe(source.iv);
      expect(JSON.parse(nodeDecrypt(stored!, canonical(JSON.stringify(unsealed))))).toEqual(migrated);
    });
  });

  // The frozen file still states the generic format and limit codes for these two refusals. The vault now names a later
  // version instead (a deliberate change); both remain refusals that write nothing. A file that states the new code passes.
  const NEWER = 'error.reconciliationVault.thisReconciliationDataWasMadeByANewerGhostPayAndCannot';
  const refusal = (vector: { readonly id: string; readonly error: string }): string =>
    vector.id === 'header-envelope-version-2' || vector.id === 'document-version-4' ? NEWER : vector.error;

  describe.each(vectors.invalid)('invalid $id', (vector) => {
    if (vector.authentic !== null) {
      const authentic = vector.authentic;
      it('is authentic under its stated parameters, so only the deliberate defect can cause the refusal', () => {
        const plaintext: unknown = JSON.parse(nodeDecrypt(vector.envelope, authentic));
        expect(plaintext).toBeTypeOf('object');
      });
    }

    it(`fails closed with ${refusal(vector)} and writes nothing`, async () => {
      const store = new MemoryStore();
      const vault = await openVault(store);
      await expect(vault.previewImport(vector.envelope)).rejects.toMatchObject({ code: refusal(vector) });
      expect(store.data.size).toBe(0);
      expect((await vault.readState()).records).toEqual([]);
    });
  });
});
