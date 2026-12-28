import { decodeMetaAddress, encodeMetaAddress, generateKeySet } from '@ghostpay/core-crypto';
import { utf8ToBytes } from '@noble/hashes/utils.js';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  BACKUP_INVENTORY_FORMAT,
  BACKUP_INVENTORY_KINDS,
  BACKUP_INVENTORY_LIMITS,
  BACKUP_INVENTORY_SESSION_PROFILES,
  buildInventoryEntry,
  createBackupInventory,
  inspectBackupInventoryHeader,
  openBackupInventory,
  sealBackupInventory,
  sha256Hex,
  verifyBackupInventoryFiles,
  type BackupArtifactKind,
  type BackupInventoryDocument,
  type BackupInventoryEntry,
  type BackupInventoryFileInput,
  type BackupInventoryVerificationOptions,
  type BackupSessionProfile,
} from './backup-inventory.js';
import { PortableVaultError } from './portable-errors.js';

const PASS = 'cobalt lantern cedar harbor';
const FAST_N = 1 << 14;
const ENVELOPE_CODES = new Set([
  'error.stealthExport.invalidFile',
  'error.stealthExport.tooLarge',
  'error.stealthExport.unsupportedVersion',
]);
const INPUT_CODES = new Set([
  'error.stealthExport.invalidRecord',
  'error.stealthExport.invalidChain',
  'error.stealthExport.invalidTime',
  'error.stealthExport.duplicate',
  'error.stealthExport.tooMany',
  'error.stealthExport.tooLarge',
]);
const OPEN_CODES = new Set([...ENVELOPE_CODES, 'error.stealthExport.wrongPassphraseOrModified']);

const ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const FILENAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SHA256_RE = /^0x[0-9a-f]{64}$/;

function makeMetaAddress(seedByte: number): string {
  let ctr = seedByte;
  const rng = {
    getRandomValues: <T extends ArrayBufferView | null>(out: T): T => {
      if (out !== null) {
        const view = new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
        for (let i = 0; i < view.length; i++) view[i] = (ctr++ * 29 + 7) & 0xff;
      }
      return out;
    },
  };
  const ks = generateKeySet(rng);
  return encodeMetaAddress({ spendingPublicKey: ks.spendingPublicKey, viewingPublicKey: ks.viewingPublicKey });
}

const META_A = makeMetaAddress(3);
const META_B = makeMetaAddress(41);

function codeOf(error: unknown): string {
  return error instanceof PortableVaultError ? error.code : `RAW:${(error as Error).name}:${(error as Error).message}`;
}

const arbJson: fc.Arbitrary<unknown> = fc.letrec((tie) => ({
  value: fc.oneof(
    { depthSize: 'small' },
    fc.constant(null),
    fc.boolean(),
    fc.double(),
    fc.integer(),
    fc.string({ maxLength: 40 }),
    fc.string({ unit: fc.constantFrom(...'0123456789abcdef'), maxLength: 80 }),
    fc.array(tie('value'), { maxLength: 4 }),
    fc.dictionary(fc.string({ maxLength: 10 }), tie('value'), { maxKeys: 4 }),
  ),
})).value;

const arbId = fc
  .tuple(
    fc.constantFrom(...'abcdefghijklmnopqrstuvwxyz0123456789'),
    fc.string({ unit: fc.constantFrom(...'abcdefghijklmnopqrstuvwxyz0123456789._-'), maxLength: 16 }),
  )
  .map(([head, tail]) => head + tail);

const arbSafeFilename = fc
  .tuple(
    fc.constantFrom(...'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'),
    fc.string({ unit: fc.constantFrom(...'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789._-'), maxLength: 20 }),
  )
  .map(([head, tail]) => (head + tail).replace(/\.{2,}/g, '.'));

const arbPrintableNotes = fc.string({
  unit: fc.integer({ min: 0x20, max: 0x7e }).map((c) => String.fromCharCode(c)),
  minLength: 1,
  maxLength: 80,
});

const arbTime = fc
  .integer({ min: 0, max: 4_102_444_800 })
  .map((sec) => `${new Date(sec * 1000).toISOString().slice(0, 19)}Z`);

const arbKind: fc.Arbitrary<BackupArtifactKind> = fc.constantFrom(...BACKUP_INVENTORY_KINDS);
const arbProfile: fc.Arbitrary<BackupSessionProfile> = fc.constantFrom(...BACKUP_INVENTORY_SESSION_PROFILES);

describe('backup-inventory deterministic 10,000+ case fuzz suite', () => {
  it('envelope header inspection rejects arbitrary hostile text with fixed diagnostics only (3,500 cases)', () => {
    fc.assert(
      fc.property(
        fc.oneof(
          fc.string({ maxLength: 400 }),
          fc.string({ unit: 'binary', maxLength: 200 }),
          arbJson.map((v) => JSON.stringify(v) ?? ''),
        ),
        (raw) => {
          try {
            const header = inspectBackupInventoryHeader(raw);
            expect(header.format).toBe(BACKUP_INVENTORY_FORMAT);
            expect(header.version).toBe(1);
            expect(header.count).toBeGreaterThanOrEqual(1);
            expect(header.count).toBeLessThanOrEqual(BACKUP_INVENTORY_LIMITS.maxEntries);
          } catch (error) {
            const code = codeOf(error);
            expect(ENVELOPE_CODES.has(code), code).toBe(true);
          }
        },
      ),
      { numRuns: 3500, seed: 2026121701 },
    );
  });

  it('mutating fields or characters in a real sealed envelope never escapes fixed envelope diagnostics (2,500 cases)', async () => {
    const e1 = buildInventoryEntry({
      id: 'ks',
      kind: 'seller-keystore-v1',
      filename: 'ghostpay-keystore.json',
      bytes: utf8ToBytes('keystore-sample'),
      metaAddress: META_A,
    });
    const doc = createBackupInventory({ sessionProfile: 'tor-ephemeral', createdAt: '2026-12-17T07:00:00Z', entries: [e1] });
    const sealed = await sealBackupInventory(doc, { passphrase: PASS, N: FAST_N });
    const base = JSON.parse(sealed) as Record<string, unknown>;

    const outerFields = ['format', 'version', 'sessionProfile', 'createdAt', 'count', 'kdf', 'cipher', 'ciphertext'] as const;
    const nested = {
      kdf: ['name', 'N', 'r', 'p', 'dkLen', 'salt'] as const,
      cipher: ['name', 'iv', 'tagLength'] as const,
    };

    const arbMutation = fc.oneof(
      fc.record({
        mode: fc.constant('field' as const),
        path: fc.oneof(
          fc.constantFrom(...outerFields).map((k) => [k] as const),
          fc.constantFrom('kdf' as const, 'cipher' as const).chain((outer) =>
            fc.constantFrom(...nested[outer]).map((inner) => [outer, inner] as const),
          ),
        ),
        value: arbJson,
        remove: fc.boolean(),
      }),
      fc.record({
        mode: fc.constant('char' as const),
        at: fc.nat({ max: sealed.length - 1 }),
        op: fc.constantFrom('replace' as const, 'insert' as const, 'delete' as const),
        ch: fc.oneof(
          fc.integer({ min: 0x20, max: 0x7e }).map((c) => String.fromCharCode(c)),
          fc.constantFrom('\n', '\t', '\u0000', '\u00e9', '\u2028', '"', '\\'),
        ),
      }),
    );

    fc.assert(
      fc.property(arbMutation, (m) => {
        let mutated: string;
        if (m.mode === 'field') {
          const copy = structuredClone(base);
          const target = m.path.length === 1 ? copy : (copy[m.path[0]] as Record<string, unknown>);
          const key = m.path[m.path.length - 1]!;
          if (m.remove) delete target[key];
          else target[key] = m.value;
          mutated = JSON.stringify(copy);
        } else if (m.op === 'delete') {
          mutated = sealed.slice(0, m.at) + sealed.slice(m.at + 1);
        } else if (m.op === 'insert') {
          mutated = sealed.slice(0, m.at) + m.ch + sealed.slice(m.at);
        } else {
          mutated = sealed.slice(0, m.at) + m.ch + sealed.slice(m.at + 1);
        }
        try {
          const header = inspectBackupInventoryHeader(mutated);
          expect(header.format).toBe(BACKUP_INVENTORY_FORMAT);
          expect(header.version).toBe(1);
          expect(header.kdf.dkLen).toBe(32);
          expect(header.cipher.tagLength).toBe(128);
        } catch (error) {
          const code = codeOf(error);
          expect(ENVELOPE_CODES.has(code), code).toBe(true);
        }
      }),
      { numRuns: 2500, seed: 2026121702 },
    );
  });

  it('entry and document builders accept only canonical valid inputs and fail closed on hostile fields (2,500 cases)', () => {
    fc.assert(
      fc.property(
        fc.oneof(arbId, fc.string({ maxLength: 80 })),
        fc.oneof(arbKind, fc.string({ maxLength: 30 })),
        fc.oneof(arbSafeFilename, fc.string({ maxLength: 140 })),
        fc.uint8Array({ minLength: 0, maxLength: 64 }),
        fc.oneof(fc.boolean(), fc.constant(undefined), fc.integer()),
        fc.oneof(fc.constant(undefined), fc.integer({ min: -5, max: 1_000_000 }), fc.double()),
        fc.oneof(fc.constant(undefined), fc.constant(META_A), fc.constant(META_B), fc.string({ maxLength: 150 })),
        fc.oneof(fc.constant(undefined), arbPrintableNotes, fc.string({ maxLength: 300 })),
        (id, kind, filename, bytes, required, chainId, metaAddress, notes) => {
          let entry: BackupInventoryEntry | undefined;
          try {
            entry = buildInventoryEntry({
              id,
              kind: kind as BackupArtifactKind,
              filename,
              bytes,
              required: required as boolean | undefined,
              chainId,
              metaAddress,
            });
          } catch (error) {
            const code = codeOf(error);
            expect(INPUT_CODES.has(code), code).toBe(true);
            return;
          }
          expect(ID_RE.test(entry.id)).toBe(true);
          expect(FILENAME_RE.test(entry.filename)).toBe(true);
          expect(entry.filename.includes('..')).toBe(false);
          expect(SHA256_RE.test(entry.sha256)).toBe(true);
          expect(entry.sha256).toBe(sha256Hex(bytes));
          expect(entry.byteLength).toBe(bytes.byteLength);
          expect(entry.byteLength).toBeGreaterThanOrEqual(1);
          if (entry.metaAddress !== undefined) {
            expect(() => decodeMetaAddress(entry.metaAddress!)).not.toThrow();
          }

          try {
            const doc = createBackupInventory({
              sessionProfile: 'standard',
              createdAt: '2026-12-17T07:00:00Z',
              entries: [entry],
              notes,
            });
            expect(doc.entries).toEqual([entry]);
            if (doc.notes !== undefined) {
              expect(doc.notes.length).toBeGreaterThanOrEqual(1);
              expect(doc.notes.length).toBeLessThanOrEqual(BACKUP_INVENTORY_LIMITS.maxNotesLength);
              expect(/^[\x20-\x7e]+$/.test(doc.notes)).toBe(true);
            }
          } catch (error) {
            const code = codeOf(error);
            expect(INPUT_CODES.has(code), code).toBe(true);
          }
        },
      ),
      { numRuns: 2500, seed: 2026121703 },
    );
  });

  it('verifyBackupInventoryFiles preserves exact partition, digest soundness, policy oracle, and permutation invariance (1,500 cases)', () => {
    const filenamePool = [
      'ghostpay-keystore.json',
      'ghostpay-stealth-master.json',
      'ghostpay-stealth-keypairs.json',
      'ghostpay-reconciliation.json',
      'payment-journal.json',
      'sweep-journal.json',
      'ghostpay-settings.json',
    ] as const;

    const arbScenario = fc.record({
      profile: arbProfile,
      entrySpecs: fc
        .array(
          fc.record({
            kind: arbKind,
            filename: fc.constantFrom(...filenamePool),
            payload: fc.uint8Array({ minLength: 1, maxLength: 32 }),
            required: fc.boolean(),
            chainId: fc.option(fc.constantFrom(1, 11155111, 84532, 421614), { nil: undefined }),
            metaAddress: fc.option(fc.constantFrom(META_A, META_B), { nil: undefined }),
          }),
          { minLength: 1, maxLength: 7 },
        )
        .map((specs) => specs.map((s, idx) => ({ ...s, id: `e${String(idx).padStart(2, '0')}` }))),
      fileModes: fc.array(fc.constantFrom('absent' as const, 'intact' as const, 'tampered' as const, 'empty' as const), {
        minLength: filenamePool.length,
        maxLength: filenamePool.length,
      }),
      extraNames: fc.uniqueArray(fc.constantFrom('extra-1.json', 'extra-2.txt', 'readme.md'), { maxLength: 2 }),
      expectedMetaAddress: fc.option(fc.constantFrom(META_A, META_B), { nil: undefined }),
      expectedChainIds: fc.option(fc.uniqueArray(fc.constantFrom(1, 11155111, 84532, 421614), { maxLength: 3 }), { nil: undefined }),
      requireKeyBackup: fc.option(fc.boolean(), { nil: undefined }),
      hasUnresolvedPayments: fc.option(fc.boolean(), { nil: undefined }),
      hasUnresolvedSweeps: fc.option(fc.boolean(), { nil: undefined }),
    });

    fc.assert(
      fc.property(arbScenario, (s) => {
        const entries = s.entrySpecs.map((spec) =>
          buildInventoryEntry({
            id: spec.id,
            kind: spec.kind,
            filename: spec.filename,
            bytes: spec.payload,
            required: spec.required,
            chainId: spec.chainId,
            metaAddress: spec.metaAddress,
          }),
        );
        const doc = createBackupInventory({
          sessionProfile: s.profile,
          createdAt: '2026-12-17T07:00:00Z',
          entries,
        });

        // Build candidate supplied files (unique filenames) from entry specs + extra files
        const payloadByFilename = new Map<string, Uint8Array>();
        for (const spec of s.entrySpecs) {
          // Pick the last entry's payload for a shared filename to exercise non-first exact matching!
          payloadByFilename.set(spec.filename, spec.payload);
        }
        const files: BackupInventoryFileInput[] = [];
        filenamePool.forEach((fname, idx) => {
          const mode = s.fileModes[idx];
          const basePayload = payloadByFilename.get(fname);
          if (mode === 'absent') return;
          if (mode === 'intact' && basePayload !== undefined) {
            files.push({ filename: fname, bytes: basePayload });
          } else if (mode === 'empty') {
            files.push({ filename: fname, bytes: new Uint8Array(0) });
          } else {
            files.push({ filename: fname, bytes: utf8ToBytes(`tampered-${fname}-${String(idx)}`) });
          }
        });
        for (const extraName of s.extraNames) {
          files.push({ filename: extraName, bytes: utf8ToBytes(`extra-${extraName}`) });
        }

        const options: BackupInventoryVerificationOptions = {
          ...(s.expectedMetaAddress === undefined ? {} : { expectedMetaAddress: s.expectedMetaAddress }),
          ...(s.expectedChainIds === undefined ? {} : { expectedChainIds: s.expectedChainIds }),
          ...(s.requireKeyBackup === undefined ? {} : { requireKeyBackup: s.requireKeyBackup }),
          ...(s.hasUnresolvedPayments === undefined ? {} : { hasUnresolvedPayments: s.hasUnresolvedPayments }),
          ...(s.hasUnresolvedSweeps === undefined ? {} : { hasUnresolvedSweeps: s.hasUnresolvedSweeps }),
        };

        const res = verifyBackupInventoryFiles(doc, files, options);

        // 1. Exact partition of entries
        expect(res.matched.length + res.tampered.length + res.missing.length).toBe(doc.entries.length);
        const allIds = [...res.matched.map((m) => m.entry.id), ...res.tampered.map((t) => t.entry.id), ...res.missing.map((e) => e.id)].sort();
        expect(allIds).toEqual(doc.entries.map((e) => e.id));

        // 2. Exact partition of supplied files
        expect(res.matched.length + res.tampered.length + res.extra.length).toBe(files.length);
        const allFilenames = [...res.matched.map((m) => m.filename), ...res.tampered.map((t) => t.filename), ...res.extra.map((x) => x.filename)].sort();
        expect(allFilenames).toEqual(files.map((f) => f.filename).sort());

        // 3. Digest & length soundness
        for (const m of res.matched) {
          expect(m.filename).toBe(m.entry.filename);
          expect(m.sha256).toBe(m.entry.sha256);
          expect(m.byteLength).toBe(m.entry.byteLength);
        }
        for (const t of res.tampered) {
          expect(t.filename).toBe(t.entry.filename);
          expect(t.actualSha256 !== t.expectedSha256 || t.actualByteLength !== t.expectedByteLength).toBe(true);
        }

        // 4. Deterministic sorting & immutability
        expect(Object.isFrozen(res)).toBe(true);
        for (let i = 1; i < res.extra.length; i++) {
          expect(res.extra[i - 1]!.filename < res.extra[i]!.filename).toBe(true);
        }

        // 5. Independent oracle for blockers and status precedence
        const distinctMeta = new Set(doc.entries.map((e) => e.metaAddress).filter((m): m is string => m !== undefined));
        const expectedMetaMismatch =
          distinctMeta.size > 1 || (s.expectedMetaAddress !== undefined && [...distinctMeta].some((m) => m !== s.expectedMetaAddress));
        const chainSet: ReadonlySet<number> | undefined =
          s.expectedChainIds === undefined ? undefined : new Set<number>(s.expectedChainIds);
        const expectedChainMismatch =
          chainSet !== undefined && doc.entries.some((e) => e.chainId !== undefined && !chainSet.has(e.chainId));
        const expectedMissingReq = res.missing.some((e) => e.required);
        // Main requires the key backup when requireKeyBackup is true OR the session is
        // tor-ephemeral (backup-inventory.ts verifyBackupInventoryFiles). A Tor/ephemeral
        // session cannot waive the key backup by passing requireKeyBackup: false, because
        // its keys die with the tab and no other copy exists.
        const requireKey = s.requireKeyBackup === true || doc.sessionProfile === 'tor-ephemeral';
        const expectedMissingKey =
          requireKey && !res.matched.some((m) => m.entry.kind === 'seller-keystore-v1' || m.entry.kind === 'stealth-master-v1');
        const expectedMissingPay = s.hasUnresolvedPayments === true && !res.matched.some((m) => m.entry.kind === 'payment-journal-v1');
        const expectedMissingSweep = s.hasUnresolvedSweeps === true && !res.matched.some((m) => m.entry.kind === 'sweep-journal-v1');

        expect(res.blockers.includes('tampered-artifact')).toBe(res.tampered.length > 0);
        expect(res.blockers.includes('meta-address-mismatch')).toBe(expectedMetaMismatch);
        expect(res.blockers.includes('chain-mismatch')).toBe(expectedChainMismatch);
        expect(res.blockers.includes('missing-required-artifact')).toBe(expectedMissingReq);
        expect(res.blockers.includes('missing-key-backup')).toBe(expectedMissingKey);
        expect(res.blockers.includes('missing-payment-journal')).toBe(expectedMissingPay);
        expect(res.blockers.includes('missing-sweep-journal')).toBe(expectedMissingSweep);

        const expectedStatus =
          res.tampered.length > 0
            ? 'tampered'
            : expectedMetaMismatch || expectedChainMismatch
              ? 'mismatched'
              : res.blockers.length > 0
                ? 'incomplete'
                : 'complete';
        expect(res.status).toBe(expectedStatus);
        expect(res.ok).toBe(res.blockers.length === 0);

        // 6. Permutation invariance on reversed files list
        const reversed = verifyBackupInventoryFiles(doc, [...files].reverse(), options);
        expect(reversed).toEqual(res);
      }),
      { numRuns: 1500, seed: 2026121704 },
    );
  });

  it('real scrypt + AES-256-GCM seal/open roundtrips and refuses tampered copies without returning modified data (6 cases)', async () => {
    const arbDoc: fc.Arbitrary<BackupInventoryDocument> = fc
      .record({
        sessionProfile: arbProfile,
        createdAt: arbTime,
        entries: fc
          .uniqueArray(
            fc.record({
              id: arbId,
              kind: arbKind,
              filename: arbSafeFilename,
              bytes: fc.uint8Array({ minLength: 1, maxLength: 48 }),
              required: fc.boolean(),
              chainId: fc.option(fc.integer({ min: 1, max: 999_999 }), { nil: undefined }),
              metaAddress: fc.option(fc.constantFrom(META_A, META_B), { nil: undefined }),
            }),
            { minLength: 1, maxLength: 6, selector: (x) => x.id },
          )
          .map((items) => items.map((item) => buildInventoryEntry(item))),
        notes: fc.option(arbPrintableNotes, { nil: undefined }),
      })
      .map((input) => createBackupInventory(input));

    await fc.assert(
      fc.asyncProperty(arbDoc, fc.nat(), async (doc, pos) => {
        const sealed = await sealBackupInventory(doc, { passphrase: PASS, N: FAST_N });
        const header = inspectBackupInventoryHeader(sealed);
        const opened = await openBackupInventory(sealed, PASS);
        expect(opened.header).toEqual(header);
        expect(opened.document).toEqual(doc);

        // Flip a hex character inside ciphertext -> guaranteed opaque auth failure
        const parsed = JSON.parse(sealed) as Record<string, unknown>;
        const ct = parsed['ciphertext'] as string;
        const idx = 2 + (pos % (ct.length - 2));
        const flippedChar = ct[idx] === '0' ? '1' : '0';
        const tampered = JSON.stringify({ ...parsed, ciphertext: ct.slice(0, idx) + flippedChar + ct.slice(idx + 1) }, null, 2);
        try {
          await openBackupInventory(tampered, PASS);
          expect.unreachable('tampered ciphertext must never open');
        } catch (error) {
          const code = codeOf(error);
          expect(OPEN_CODES.has(code), code).toBe(true);
          expect(code).toBe('error.stealthExport.wrongPassphraseOrModified');
        }
      }),
      { numRuns: 6, seed: 2026121705 },
    );
  }, 120_000);
});
