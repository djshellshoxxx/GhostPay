import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { hash, submittedAttempt, unknownAttempt } from '../../test/journalFixtures';
import { compareToLive, fingerprint, fingerprintSync, inventory, mergeAttempts, previewMerge, relateRecords, unionRecords } from './records';

describe('relateRecords', () => {
  it('reports a record the journal does not hold as new', () => {
    expect(relateRecords(undefined, unknownAttempt(1))).toBe('new');
  });

  it('reports identical evidence as identical', () => {
    expect(relateRecords(submittedAttempt(1), submittedAttempt(1))).toBe('identical');
  });

  it('lets a returned hash upgrade an unknown record', () => {
    expect(relateRecords(unknownAttempt(1), submittedAttempt(1))).toBe('upgrade');
  });

  it('never downgrades a submitted record to the older unknown state', () => {
    expect(relateRecords(submittedAttempt(1), unknownAttempt(1))).toBe('kept-existing');
  });

  it('keeps the existing record when the backup lacks the nonce it observed', () => {
    expect(relateRecords(submittedAttempt(1, { nonce: 4 }), submittedAttempt(1))).toBe('kept-existing');
    expect(relateRecords(submittedAttempt(1), submittedAttempt(1, { nonce: 4 }))).toBe('upgrade');
  });

  it('merges disjoint replacement evidence in both directions', () => {
    const a = submittedAttempt(1, { nonce: 4, replacements: [hash(7)] });
    const b = submittedAttempt(1, { nonce: 4, replacements: [hash(8)] });
    expect(relateRecords(a, b)).toBe('merge');
    expect(mergeAttempts(a, b)?.replacements).toEqual([hash(7), hash(8)]);
  });

  it('refuses a different hash for the same id', () => {
    expect(relateRecords(submittedAttempt(1), submittedAttempt(1, { hash: hash(9999) }))).toBe('conflict');
  });

  it('refuses a different action for the same id', () => {
    expect(relateRecords(unknownAttempt(1), unknownAttempt(1, { chainId: 1 }))).toBe('conflict');
  });

  it('refuses conflicting nonces and conflicting call digests', () => {
    expect(relateRecords(submittedAttempt(1, { nonce: 1 }), submittedAttempt(1, { nonce: 2 }))).toBe('conflict');
    expect(relateRecords(unknownAttempt(1, { txDigest: hash(5) }), unknownAttempt(1, { txDigest: hash(6) }))).toBe('conflict');
  });

  it('refuses a replacement union above the per-record bound', () => {
    const first = Array.from({ length: 5 }, (_, i) => hash(100 + i));
    const second = Array.from({ length: 5 }, (_, i) => hash(200 + i));
    expect(relateRecords(
      submittedAttempt(1, { nonce: 1, replacements: first }),
      submittedAttempt(1, { nonce: 1, replacements: second }),
    )).toBe('conflict');
  });

  it('keeps the call digest an unknown record learned before the backup was taken', () => {
    const merged = mergeAttempts(unknownAttempt(1), submittedAttempt(1, { txDigest: hash(5) }));
    expect(merged).toMatchObject({ status: 'submitted', txDigest: hash(5) });
    expect(mergeAttempts(submittedAttempt(1), unknownAttempt(1, { txDigest: hash(5) }))).toMatchObject({ status: 'submitted', txDigest: hash(5) });
  });
});

describe('unionRecords', () => {
  it('unions by id and returns undefined on any conflict', () => {
    expect(unionRecords([unknownAttempt(1)], [unknownAttempt(2)])?.map((a) => a.id)).toHaveLength(2);
    expect(unionRecords([submittedAttempt(1)], [submittedAttempt(1, { hash: hash(9) })])).toBeUndefined();
  });
});

describe('previewMerge', () => {
  it('counts each relation and predicts the merged size', () => {
    const live = [unknownAttempt(1), submittedAttempt(2), submittedAttempt(3, { nonce: 1 })];
    const incoming = [unknownAttempt(1), submittedAttempt(1), submittedAttempt(2), submittedAttempt(3), unknownAttempt(4)];
    const backup = unionRecords(incoming.slice(1))!;
    expect(previewMerge(live, backup)).toMatchObject({
      incoming: 4, added: 1, identical: 1, upgraded: 1, keptExisting: 1, merged: 0, conflicts: 0, resultCount: 4, withinLimits: true,
    });
  });

  it('flags a conflict and predicts nothing about the result', () => {
    expect(previewMerge([submittedAttempt(1)], [submittedAttempt(1, { hash: hash(9) })])).toMatchObject({ conflicts: 1, withinLimits: false });
  });

  it('flags a result above the 128 record bound', () => {
    const live = Array.from({ length: 100 }, (_, i) => unknownAttempt(i + 1));
    const incoming = Array.from({ length: 29 }, (_, i) => unknownAttempt(i + 1000));
    expect(previewMerge(live, incoming)).toMatchObject({ resultCount: 129, withinLimits: false });
    expect(previewMerge(live, incoming.slice(1))).toMatchObject({ resultCount: 128, withinLimits: true });
  });
});

describe('inventory', () => {
  it('reports only what the decrypted records prove', () => {
    expect(inventory([])).toEqual({ count: 0, submitted: 0, unknown: 0, maxCreatedAt: 0 });
    expect(inventory([unknownAttempt(1), submittedAttempt(2), submittedAttempt(3)])).toEqual({
      count: 3, submitted: 2, unknown: 1, maxCreatedAt: unknownAttempt(3).createdAt,
    });
  });
});

describe('fingerprint', () => {
  it('is order independent and sensitive to every evidence field', async () => {
    const a = submittedAttempt(1, { nonce: 3, replacements: [hash(7), hash(8)] });
    const b = unknownAttempt(2);
    expect(await fingerprint([a, b])).toBe(await fingerprint([b, a]));
    expect(await fingerprint([a, b])).toMatch(/^[0-9a-f]{64}$/);
    expect(await fingerprint([a, b])).not.toBe(await fingerprint([{ ...a, nonce: 4 }, b]));
    expect(await fingerprint([a, b])).not.toBe(await fingerprint([a, { ...b, status: 'submitted', hash: hash(5) }]));
    expect(await fingerprint([a])).not.toBe(await fingerprint([a, b]));
    expect(await fingerprint([])).toMatch(/^[0-9a-f]{64}$/);
  });

  it('ignores replacement order, which carries no evidence', async () => {
    const a = submittedAttempt(1, { nonce: 3, replacements: [hash(7), hash(8)] });
    const reversed = { ...a, replacements: [hash(8), hash(7)] };
    expect(await fingerprint([a])).toBe(await fingerprint([reversed]));
  });
});

// The payment gate re-checks under the journal lock, where only a synchronous step is possible. It must agree with the
// asynchronous fingerprint that markers and verified backups carry, or a fresh backup would look stale (or the reverse).
describe('fingerprintSync', () => {
  it('equals the asynchronous fingerprint for empty, mixed and reordered record sets', async () => {
    const a = submittedAttempt(1, { nonce: 3, replacements: [hash(7), hash(8)] });
    const b = unknownAttempt(2);
    for (const records of [[], [a], [a, b], [b, a], [{ ...a, replacements: [hash(8), hash(7)] }, b]]) {
      expect(fingerprintSync(records)).toBe(await fingerprint(records));
    }
    expect(fingerprintSync([])).toMatch(/^[0-9a-f]{64}$/);
  });

  it('is sensitive to the same evidence as the asynchronous one', () => {
    const a = submittedAttempt(1, { nonce: 3 });
    expect(fingerprintSync([a])).not.toBe(fingerprintSync([{ ...a, nonce: 4 }]));
    expect(fingerprintSync([a])).not.toBe(fingerprintSync([a, unknownAttempt(2)]));
  });

  it('agrees with the asynchronous fingerprint on arbitrary records', async () => {
    await fc.assert(fc.asyncProperty(fc.uniqueArray(attemptArb, { selector: (record) => record.id, maxLength: 6 }), async (records) => {
      expect(fingerprintSync(records)).toBe(await fingerprint(records));
    }), { numRuns: 50 });
  });
});

describe('compareToLive', () => {
  const live = [unknownAttempt(1), submittedAttempt(2)];
  it('is equal only when both sides carry the same evidence', () => {
    expect(compareToLive(live, [submittedAttempt(2), unknownAttempt(1)])).toBe('equal');
    expect(compareToLive([], [])).toBe('equal');
  });
  it('detects a backup that lacks a record or evidence the journal now holds', () => {
    expect(compareToLive(live, [unknownAttempt(1)])).toBe('backup-behind');
    expect(compareToLive(live, [submittedAttempt(1), submittedAttempt(2)])).toBe('backup-ahead');
    expect(compareToLive([submittedAttempt(2, { nonce: 5 })], [submittedAttempt(2)])).toBe('backup-behind');
  });
  it('detects a backup that holds more than the journal', () => {
    expect(compareToLive([unknownAttempt(1)], live)).toBe('backup-ahead');
  });
  it('reports diverged evidence in both directions or conflicts', () => {
    expect(compareToLive([unknownAttempt(1), unknownAttempt(3)], [unknownAttempt(1), unknownAttempt(4)])).toBe('diverged');
    expect(compareToLive([submittedAttempt(1)], [submittedAttempt(1, { hash: hash(9) })])).toBe('diverged');
  });
});

const variantArb = (n: number): fc.Arbitrary<ReturnType<typeof unknownAttempt>> => fc.oneof(
  fc.constant(unknownAttempt(n)),
  fc.integer({ min: 1, max: 3 }).map((d) => unknownAttempt(n, { txDigest: hash(d) })),
  fc.record({
    nonce: fc.option(fc.integer({ min: 0, max: 2 }), { nil: undefined }),
    h: fc.integer({ min: 1, max: 2 }),
    d: fc.option(fc.integer({ min: 1, max: 3 }), { nil: undefined }),
    r: fc.option(fc.integer({ min: 1, max: 4 }), { nil: undefined }),
  }).map(({ nonce, h, d, r }) => submittedAttempt(n, {
    hash: hash(3000 + h),
    ...(d === undefined ? {} : { txDigest: hash(d) }),
    ...(nonce === undefined ? {} : { nonce, ...(r === undefined ? {} : { replacements: [hash(4000 + r)] }) }),
  })),
);
const attemptArb = fc.integer({ min: 1, max: 6 }).chain(variantArb);

describe('properties', () => {
  it('a record set always equals itself and never reports a conflict with itself', async () => {
    await fc.assert(fc.asyncProperty(fc.uniqueArray(attemptArb, { selector: (a) => a.id, maxLength: 6 }), async (records) => {
      expect(compareToLive(records, [...records].reverse())).toBe('equal');
      expect(await fingerprint(records)).toBe(await fingerprint([...records].reverse()));
      expect(previewMerge(records, records)).toMatchObject({ identical: records.length, conflicts: 0, withinLimits: true });
    }), { numRuns: 100 });
  });

  it('merging is idempotent and never loses the existing record state', () => {
    const pair = fc.integer({ min: 1, max: 3 }).chain((n) => fc.tuple(variantArb(n), variantArb(n)));
    let merges = 0;
    fc.assert(fc.property(pair, ([existing, incoming]) => {
      const merged = mergeAttempts(existing, incoming);
      if (merged === undefined) return;
      merges += 1;
      expect(mergeAttempts(merged, incoming)).toEqual(merged);
      expect(mergeAttempts(merged, existing)).toEqual(merged);
      // A submitted record never returns to unknown and keeps its first returned hash.
      if (existing.status === 'submitted') expect(merged.status).toBe('submitted');
      if (existing.hash !== undefined) expect(merged.hash).toBe(existing.hash);
      if (existing.nonce !== undefined) expect(merged.nonce).toBe(existing.nonce);
    }), { numRuns: 500 });
    // Guards against a vacuous property: most generated pairs must be mergeable.
    expect(merges).toBeGreaterThan(100);
  });
});
