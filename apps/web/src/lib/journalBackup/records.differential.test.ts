// @vitest-environment jsdom
import fc from 'fast-check';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { hash, submittedAttempt, unknownAttempt } from '../../test/journalFixtures';
import { memoryIndexedDb } from '../../test/memoryIndexedDb';
import { ATTEMPT_JOURNAL_KEY, importAttemptJournal, readAttempts, type WalletAttempt } from '../duplicateAttemptJournal';
import { fingerprint, previewMerge, unionRecords } from './records';

// Only the KDF/cipher layer is replaced (its cost is irrelevant to merge semantics). The journal's real validation,
// merge, capacity and IndexedDB paths run unchanged. The real cipher is covered by service.test.ts.
vi.mock('../attemptJournalPortable', () => ({
  sealJournal: async (_passphrase: string, snapshot: () => Promise<string>): Promise<string> => `PLAIN:${await snapshot()}`,
  openJournalBackup: (file: string): Promise<string> => file.startsWith('PLAIN:') ? Promise.resolve(file.slice(6)) : Promise.reject(new Error('Invalid journal backup')),
}));

const file = (records: readonly WalletAttempt[]): string => `PLAIN:${JSON.stringify([records, []])}`;

beforeEach(() => {
  window.localStorage.clear();
  window.sessionStorage.clear();
  vi.stubGlobal('indexedDB', memoryIndexedDb());
});

async function runImport(live: readonly WalletAttempt[], incoming: readonly WalletAttempt[]): Promise<{ ok: boolean; after: readonly WalletAttempt[] }> {
  window.localStorage.clear();
  vi.stubGlobal('indexedDB', memoryIndexedDb());
  if (live.length > 0) window.localStorage.setItem(ATTEMPT_JOURNAL_KEY, JSON.stringify(live));
  let ok = true;
  try { await importAttemptJournal(file(incoming), 'unused'); } catch { ok = false; }
  return { ok, after: readAttempts() };
}

const variant = (n: number): fc.Arbitrary<WalletAttempt> => fc.oneof(
  fc.constant(unknownAttempt(n)),
  fc.integer({ min: 1, max: 2 }).map((d) => unknownAttempt(n, { txDigest: hash(d) })),
  fc.record({
    nonce: fc.option(fc.integer({ min: 0, max: 1 }), { nil: undefined }),
    h: fc.integer({ min: 1, max: 2 }),
    d: fc.option(fc.integer({ min: 1, max: 2 }), { nil: undefined }),
    r: fc.array(fc.integer({ min: 1, max: 8 }), { maxLength: 8 }),
  }).map(({ nonce, h, d, r }) => {
    const replacements = [...new Set(r)].map((x) => hash(4000 + x));
    return submittedAttempt(n, {
      hash: hash(3000 + h),
      ...(d === undefined ? {} : { txDigest: hash(d) }),
      ...(nonce === undefined ? {} : { nonce, ...(replacements.length === 0 ? {} : { replacements }) }),
    });
  }),
);
const journalArb = fc.uniqueArray(fc.integer({ min: 1, max: 3 }), { maxLength: 3 })
  .chain((ids) => fc.tuple(...ids.map(variant)));

describe('preview agrees with the journal import (differential)', () => {
  it('predicts success, the merged evidence and the refusal of conflicts for random live and incoming sets', async () => {
    let successes = 0;
    let refusals = 0;
    await fc.assert(fc.asyncProperty(journalArb, journalArb, async (live, incoming) => {
      const preview = previewMerge(live, incoming);
      const { ok, after } = await runImport(live, incoming);
      expect(ok).toBe(preview.withinLimits);
      if (ok) {
        successes += 1;
        expect(await fingerprint(after)).toBe(await fingerprint(unionRecords(live, incoming) ?? []));
        expect(after).toHaveLength(preview.resultCount);
      } else {
        refusals += 1;
        // A refused import changes nothing.
        expect(await fingerprint(after)).toBe(await fingerprint(live));
      }
    }), { numRuns: 400 });
    expect(successes).toBeGreaterThan(5);
    expect(refusals).toBeGreaterThan(5);
  }, 120_000);

  const conflicts: readonly (readonly [string, readonly WalletAttempt[], readonly WalletAttempt[]])[] = [
    ['different returned hash', [submittedAttempt(1)], [submittedAttempt(1, { hash: hash(9) })]],
    ['different nonce', [submittedAttempt(1, { nonce: 1 })], [submittedAttempt(1, { nonce: 2 })]],
    ['different call digest', [unknownAttempt(1, { txDigest: hash(5) })], [unknownAttempt(1, { txDigest: hash(6) })]],
    ['different action', [unknownAttempt(1)], [unknownAttempt(1, { chainId: 1 })]],
    ['replacement union of nine', [submittedAttempt(1, { nonce: 1, replacements: [hash(11), hash(12), hash(13), hash(14), hash(15)] })],
      [submittedAttempt(1, { nonce: 1, replacements: [hash(21), hash(22), hash(23), hash(24)] })]],
  ];
  it.each(conflicts)('agrees that %s is refused and leaves the journal unchanged', async (_name, live, incoming) => {
    expect(previewMerge(live, incoming)).toMatchObject({ conflicts: 1, withinLimits: false });
    const { ok, after } = await runImport(live, incoming);
    expect(ok).toBe(false);
    expect(await fingerprint(after)).toBe(await fingerprint(live));
  });

  it('agrees that a replacement union of exactly eight is kept', async () => {
    const live = [submittedAttempt(1, { nonce: 1, replacements: [hash(11), hash(12), hash(13), hash(14)] })];
    const incoming = [submittedAttempt(1, { nonce: 1, replacements: [hash(21), hash(22), hash(23), hash(24)] })];
    expect(previewMerge(live, incoming)).toMatchObject({ merged: 1, withinLimits: true });
    const { ok, after } = await runImport(live, incoming);
    expect(ok).toBe(true);
    expect(after[0]?.replacements).toHaveLength(8);
  });

  it('agrees at the 128 record bound', async () => {
    const live = Array.from({ length: 100 }, (_, i) => unknownAttempt(i + 1));
    const fits = Array.from({ length: 28 }, (_, i) => unknownAttempt(i + 1000));
    const over = [...fits, unknownAttempt(2000)];
    expect(previewMerge(live, fits).withinLimits).toBe(true);
    expect((await runImport(live, fits)).ok).toBe(true);
    expect(previewMerge(live, over).withinLimits).toBe(false);
    expect((await runImport(live, over)).ok).toBe(false);
  }, 60_000);

  it('agrees at the byte bound, where record count alone would fit', async () => {
    const fat = (n: number): WalletAttempt => submittedAttempt(n, { nonce: 1, replacements: Array.from({ length: 8 }, (_, i) => hash(5000 + n * 10 + i)) });
    const live = Array.from({ length: 60 }, (_, i) => fat(i + 1));
    let boundary = 0;
    for (let extra = 1; extra < 70; extra += 1) {
      const incoming = Array.from({ length: extra }, (_, i) => fat(1000 + i));
      if (!previewMerge(live, incoming).withinLimits) { boundary = extra; break; }
    }
    expect(boundary).toBeGreaterThan(1);
    expect(boundary + 60).toBeLessThanOrEqual(128);
    const below = Array.from({ length: boundary - 1 }, (_, i) => fat(1000 + i));
    const above = Array.from({ length: boundary }, (_, i) => fat(1000 + i));
    expect((await runImport(live, below)).ok).toBe(true);
    expect((await runImport(live, above)).ok).toBe(false);
  }, 60_000);
});
