// Seeded hostile-input fuzzing of the address-book backup import path: backupFromText, the authenticated payload
// parser (parsePayload, reached through decodeBackup after AEAD) and decodeBackup on mutated blobs.
// Oracle: a fully valid result that re-serialises to an accepted input, or a VaultError with a closed code; never a
// raw TypeError/RangeError, no prototype pollution, at most ~250 ms per input.
import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { backupFromText, backupToText, createBackup, decodeBackup } from './backup.js';
import type { AddressBook } from './contacts.js';
import { type CryptoDeps, defaultCryptoDeps, newKeyContext, seal } from './envelope.js';
import { VaultError } from './errors.js';
import { parsePayload, serializePayload, validateBook } from './schema.js';
import { seededRng, TEST_KDF } from './memory.testutil.js';
import { utf8Encode } from './bytes.js';

const SEED = 0x5eed_b4c1;
const PW = 'correct horse battery staple 42';
const PROFILE = 'e'.repeat(32);
const PARSE_CODES = new Set(['CORRUPT', 'LIMIT', 'UNSUPPORTED_VERSION']);

function timed<T>(f: () => T): T {
  const started = performance.now();
  try { return f(); } finally { expect(performance.now() - started).toBeLessThan(250); }
}

function expectTyped(e: unknown, codes: ReadonlySet<string>): void {
  expect(e, `${(e as Error)?.constructor?.name}: ${(e as Error)?.message}`).toBeInstanceOf(VaultError);
  expect(codes.has((e as VaultError).code), (e as VaultError).code).toBe(true);
}

/** Oracle for one payload text. */
function checkPayload(text: string): void {
  let out: ReturnType<typeof parsePayload> | undefined;
  try { out = timed(() => parsePayload(text)); } catch (e) { expectTyped(e, PARSE_CODES); }
  expect(Object.prototype).not.toHaveProperty('polluted');
  if (out === undefined) return;
  // Fully valid: the book passes the strict validator, and its canonical form parses back to the same book.
  expect(validateBook(JSON.parse(serializePayload(out.payload.book)))).toEqual(out.payload.book);
  expect(parsePayload(serializePayload(out.payload.book, out.exportedAt)).payload).toEqual(out.payload);
}

const hex32 = fc.stringMatching(/^[0-9a-f]{32}$/);
const contact = fc.record({
  id: hex32,
  label: fc.constantFrom('Alice', 'Bob  Smith', 'ﬁle', 'Café', 'x'.repeat(64)),
  address: fc.constantFrom('0x' + 'ab'.repeat(20), 'bc1qxyz', 'T' + 'a'.repeat(33)),
  network: fc.constantFrom('eth', 'base', 'btc', 'tron'),
  tags: fc.array(fc.constantFrom('work', 'family', 'x-1'), { maxLength: 3 }),
  note: fc.constantFrom('', 'line1\nline2', 'n'.repeat(500)),
  createdAt: fc.integer({ min: 0, max: 1_000 }),
  updatedAt: fc.integer({ min: 1_000, max: 2_000 }),
});
const validDoc = fc.uniqueArray(contact, { maxLength: 4, selector: (c) => c.id })
  .map((contacts) => ({ schema: 2, exportedAt: 7, contacts: contacts.filter((c, i) => contacts.findIndex((d) => d.address === c.address && d.network === c.network) === i) }));

const HOSTILE: unknown[] = [null, true, false, 0, -0, -1, 1.5, 2 ** 53, Number.MAX_VALUE, '', ' ', '\u202e', '\u200b', 'А', '\u0000', [], {}, [[[]]], 'x'.repeat(10_000)];
const FIELDS = ['schema', 'exportedAt', 'contacts', 'id', 'label', 'address', 'network', 'tags', 'note', 'createdAt', 'updatedAt'];

/** Replace one field (top level or inside a random contact) by a hostile value, or delete it. */
const structural = fc.tuple(validDoc, fc.constantFrom(...FIELDS), fc.constantFrom(...HOSTILE, undefined), fc.nat()).map(([doc, field, value, at]) => {
  const d = structuredClone(doc) as Record<string, unknown> & { contacts: Record<string, unknown>[] };
  const target: Record<string, unknown> = ['schema', 'exportedAt', 'contacts'].includes(field) || d.contacts.length === 0 ? d : d.contacts[at % d.contacts.length]!;
  if (value === undefined) delete target[field]; else target[field] = value;
  return JSON.stringify(d);
});

/** Raw-text mutations JSON.stringify cannot produce. */
const textual = fc.tuple(validDoc, fc.nat(), fc.constantFrom(
  (t: string, n: number) => t.slice(0, n % (t.length + 1)),
  (t: string) => t.replace('"schema":2', '"schema":2,"schema":3'),
  (t: string) => t.replace('"schema":2', '"__proto__":{"polluted":1},"schema":2'),
  (t: string) => t.replace('"schema":2', '"constructor":{"prototype":{"polluted":1}},"schema":2'),
  (t: string) => t.replace('"exportedAt":7', '"exportedAt":NaN'),
  (t: string) => t.replace('"schema":2', '"schema":Infinity'),
  (t: string) => t.replace('"schema":2', '"schema":2.0000000000000001'),
  (t: string) => t.replace('"schema":2', '"schema":-0'),
  (t: string) => t.replace('"schema":2', '"schema":1e400'),
  (t: string) => t.replace('"contacts":[', `"contacts":${'['.repeat(20_000)}`),
  (t: string) => t.replace('"schema":2', '"schema":1,"entries":[{"id":"' + 'a'.repeat(32) + '","name":"n","address":"0xab","chain":" ETH ","tag":"a b","ts":1}]'),
  (t: string) => t.replace('"schema":2', '"schema":1,"entries":{"length":5001}'),
  (t: string) => t.replace('"schema":2', '"schema":99'),
  (t: string) => `\uFEFF${t}`,
)).map(([doc, n, f]) => f(JSON.stringify(doc), n));

const huge = fc.constantFrom(
  JSON.stringify({ schema: 2, contacts: Array.from({ length: 5001 }, () => ({})) }),
  JSON.stringify({ schema: 1, entries: Array.from({ length: 5001 }, () => ({})) }),
  JSON.stringify({ schema: 2, contacts: Array.from({ length: 5000 }, (_, i) => ({ id: i.toString(16).padStart(32, '0'), label: 'L', address: `a${i}`, network: 'eth', tags: [], note: '', createdAt: 0, updatedAt: 0 })) }),
);

describe('address-book backup import under hostile input (seeded)', () => {
  it('payload parser: valid documents round-trip', () => {
    fc.assert(fc.property(validDoc, (doc) => { checkPayload(JSON.stringify(doc)); }), { seed: SEED, numRuns: 200 });
  });
  it('payload parser: structural field mutations', () => {
    fc.assert(fc.property(structural, checkPayload), { seed: SEED + 1, numRuns: 600 });
  });
  it('payload parser: raw-text mutations (duplicate keys, prototype keys, NaN/Infinity/-0, deep nesting, v1 migration, versions)', () => {
    fc.assert(fc.property(textual, checkPayload), { seed: SEED + 2, numRuns: 600 });
  });
  it('payload parser: maximum and over-limit sizes stay bounded', () => {
    fc.assert(fc.property(huge, checkPayload), { seed: SEED + 3, numRuns: 3 });
  });
  it('payload parser: arbitrary unicode text', () => {
    fc.assert(fc.property(fc.string({ unit: 'binary', maxLength: 200 }), checkPayload), { seed: SEED + 4, numRuns: 400 });
  });

  it('printable form: only canonical base64url with the exact prefix is accepted, and it round-trips', () => {
    const text = fc.oneof(
      fc.uint8Array({ maxLength: 64 }).map((b) => backupToText(b)),
      fc.tuple(fc.uint8Array({ maxLength: 64 }), fc.constantFrom(' ', '\n', '=', '+', '/', 'A', 'B', '\u00a0', '\u200b', 'Ａ', 'gpvb1.', 'GPVB1.GPVB1.')).map(([b, x]) => backupToText(b) + x),
      fc.tuple(fc.uint8Array({ minLength: 1, maxLength: 64 }), fc.nat()).map(([b, n]) => { const t = backupToText(b); return t.slice(0, Math.max(6, n % t.length)); }),
      fc.string({ unit: 'binary', maxLength: 80 }).map((s) => `GPVB1.${s}`),
    );
    fc.assert(fc.property(text, (t) => {
      let blob: Uint8Array | undefined;
      try { blob = timed(() => backupFromText(t)); } catch (e) { expectTyped(e, new Set(['CORRUPT'])); }
      if (blob !== undefined) expect(backupToText(blob)).toBe(t.trim());
    }), { seed: SEED + 5, numRuns: 800 });
  });

  it('decodeBackup: mutated blobs fail with a closed code; authenticated hostile payloads go through the same oracle', async () => {
    const deps: CryptoDeps = { ...defaultCryptoDeps(TEST_KDF), rng: seededRng(7) };
    const book: AddressBook = { contacts: [] };
    const blob = await createBackup(deps, book, PROFILE, PW, 5);
    const DECODE_CODES = new Set(['DECRYPT_FAILED', 'CORRUPT', 'UNSUPPORTED_VERSION', 'LIMIT']);
    // Bytes 6..9 hold the KDF iteration count; a blob may legitimately ask for up to MAX_ITERATIONS, which is slow by
    // design, so iteration bytes are left to the envelope's own tests.
    const mutation = fc.record({ cut: fc.nat(), flips: fc.array(fc.tuple(fc.nat(), fc.integer({ min: 0, max: 255 })), { maxLength: 3 }), extra: fc.uint8Array({ maxLength: 8 }) });
    await fc.assert(fc.asyncProperty(mutation, async ({ cut, flips, extra }) => {
      const b = Uint8Array.from([...blob.subarray(0, cut % (blob.length + 1)), ...extra]);
      for (const [i, v] of flips) if (b.length > 0 && (i % b.length < 6 || i % b.length > 9)) b[i % b.length] = v;
      const started = performance.now();
      try {
        const out = await decodeBackup(deps, b, PW);
        expect(validateBook(JSON.parse(serializePayload(out.book)))).toEqual(out.book);
      } catch (e) { expectTyped(e, DECODE_CODES); }
      expect(performance.now() - started).toBeLessThan(250);
    }), { seed: SEED + 6, numRuns: 120 });

    // Correctly authenticated but hostile plaintexts reach parsePayload through the real decode path.
    const ctx = await newKeyContext(deps, PW, PROFILE, 'backup');
    await fc.assert(fc.asyncProperty(fc.oneof(structural, textual), async (text) => {
      const sealed = await seal(deps, ctx, utf8Encode(text));
      try {
        const out = await decodeBackup(deps, sealed, PW);
        expect(out.sourceProfileId).toBe(PROFILE);
        expect(validateBook(JSON.parse(serializePayload(out.book)))).toEqual(out.book);
      } catch (e) { expectTyped(e, PARSE_CODES); }
      expect(Object.prototype).not.toHaveProperty('polluted');
    }), { seed: SEED + 7, numRuns: 120 });
  });
});
