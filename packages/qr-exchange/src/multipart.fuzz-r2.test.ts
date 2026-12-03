import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { QrExchangeError } from './errors.js';
import { RUNS, SEED, confusedJsonValue, mutateText, oracle } from './fuzz-r2.testutil.js';
import { MAX_CHUNK_TEXT_LEN, MAX_PAYLOAD_BYTES, crc32Ascii, encodeMultipart, parseChunk, type ParsedChunk } from './multipart.js';

const payload = fc.uint8Array({ minLength: 1, maxLength: 3000 });
const chunkChars = fc.option(fc.integer({ min: 32, max: 700 }), { nil: undefined });

/** Re-serialises a parsed chunk with the package grammar (the same text encodeMultipart would emit). */
function reserialise(c: ParsedChunk): string {
  const crc = crc32Ascii(`${c.session}/${String(c.index)}/${String(c.total)}/${c.data}`).toString(16).padStart(8, '0');
  return `GPQ1/${c.session}/${String(c.index)}/${String(c.total)}/${crc}/${c.data}`;
}

function checkParse(text: unknown): void {
  const r = oracle(() => parseChunk(text), QrExchangeError, 'QrExchangeError');
  if ('ok' in r) {
    const c = r.ok;
    expect(typeof text).toBe('string');
    expect(reserialise(c)).toBe(text);
    expect(parseChunk(reserialise(c))).toEqual(c);
    expect(c.index).toBeLessThan(c.total);
    expect(c.total).toBeLessThanOrEqual(64);
  } else {
    expect((r.err as QrExchangeError).code).toBe('BAD_CHUNK');
  }
}

/** Grammar-aware field replacement inside a valid chunk (CRC left stale or recomputed). */
function fieldMutation(valid: string): fc.Arbitrary<string> {
  const fields = valid.split('/');
  const replacement = fc.oneof(
    fc.constantFrom('', '0', '00', '-0', '+1', '1e1', '0x1', '64', '65', '99', '100', '999999999999', 'NaN', 'Infinity',
      ' 1', '1 ', '\u0661', '\uff11', 'gpq1', 'GPQ2', 'A'.repeat(701), 'A=', 'AA==', '\u200b', 'ffffffff', 'FFFFFFFF'),
    fc.string({ unit: 'binary', maxLength: 20 }),
    confusedJsonValue,
  );
  return fc.tuple(fc.nat({ max: fields.length - 1 }), replacement, fc.boolean()).map(([i, value, fixCrc]) => {
    const f = [...fields];
    f[i] = value;
    if (fixCrc && f.length === 6) {
      f[4] = crc32Ascii(`${f[1] ?? ''}/${f[2] ?? ''}/${f[3] ?? ''}/${f[5] ?? ''}`).toString(16).padStart(8, '0');
    }
    return f.join('/');
  });
}

describe('parseChunk / encodeMultipart fuzz (round 2)', () => {
  it('round-trips every generated payload and chunk size', () => {
    fc.assert(
      fc.property(payload, chunkChars, (bytes, size) => {
        const r = oracle(() => encodeMultipart(bytes, size === undefined ? {} : { chunkChars: size }), QrExchangeError, 'QrExchangeError');
        if ('err' in r) {
          expect((r.err as QrExchangeError).code).toBe('TOO_MANY_CHUNKS');
          return;
        }
        for (const text of r.ok) {
          expect(text.length).toBeLessThanOrEqual(MAX_CHUNK_TEXT_LEN);
          checkParse(text);
        }
      }),
      { seed: SEED(20261203), numRuns: RUNS(300) },
    );
  });

  it('rejects or exactly round-trips grammar-aware mutations of valid chunks', () => {
    const valid = fc.tuple(payload, chunkChars).chain(([bytes, size]) => {
      const chunks = encodeMultipart(bytes, { chunkChars: size ?? 700 });
      return fc.constantFrom(...chunks);
    });
    fc.assert(
      fc.property(valid.chain((v) => fc.oneof(mutateText(v), fieldMutation(v))), (text) => checkParse(text)),
      { seed: SEED(20261204), numRuns: RUNS(2000) },
    );
  });

  it('rejects type-confused and oversized inputs with BAD_CHUNK only', () => {
    const huge = 'GPQ1/' + '0'.repeat(16) + '/0/1/00000000/' + 'A'.repeat(MAX_CHUNK_TEXT_LEN);
    const odd: unknown[] = [undefined, null, 0, -0, NaN, Infinity, 1n, true, {}, [], ['GPQ1'], Symbol('x'), () => 'x',
      new String('GPQ1'), { toString: () => 'GPQ1' }, Object.create(null), huge, huge.repeat(100)];
    for (const v of odd) checkParse(v);
    fc.assert(fc.property(fc.anything(), (v) => checkParse(v)), { seed: SEED(20261205), numRuns: RUNS(300) });
  });

  it('rejects encode inputs outside the contract with typed errors', () => {
    const inputs = fc.oneof(
      fc.constant(new Uint8Array(0)),
      fc.constant(new Uint8Array(MAX_PAYLOAD_BYTES + 1)),
      fc.anything().filter((v) => !(v instanceof Uint8Array)),
    );
    const opts = fc.oneof(
      fc.constant({}),
      fc.record({ chunkChars: fc.oneof(fc.double(), fc.integer(), fc.constantFrom(NaN, -0, Infinity, 31, 701, 32.5)) }),
    );
    fc.assert(
      fc.property(inputs, opts, (bytes, o) => {
        const r = oracle(() => encodeMultipart(bytes as Uint8Array, o as { chunkChars?: number }), QrExchangeError, 'QrExchangeError');
        if ('ok' in r) for (const text of r.ok) checkParse(text);
      }),
      { seed: SEED(20261206), numRuns: RUNS(300) },
    );
  });
});
