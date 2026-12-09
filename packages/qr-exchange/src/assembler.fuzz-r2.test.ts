import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { Assembler } from './assembler.js';
import { QrExchangeError, type QrExchangeErrorCode } from './errors.js';
import { RUNS, SEED, mutateText, oracle } from './fuzz-r2.testutil.js';
import { crc32Ascii, encodeMultipart, parseChunk, sessionIdOf } from './multipart.js';

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const MAX_AGE = 1000;

/** A chunk with a correct CRC but attacker-chosen fields (CRC is corruption detection, not authentication). */
function forge(session: string, index: number, total: number, data: string): string {
  const crc = crc32Ascii(`${session}/${String(index)}/${String(total)}/${data}`).toString(16).padStart(8, '0');
  return `GPQ1/${session}/${String(index)}/${String(total)}/${crc}/${data}`;
}

const b64Data = fc.string({ unit: fc.constantFrom(...B64), minLength: 1, maxLength: 120 });

interface Scenario {
  readonly payloads: readonly Uint8Array[];
  readonly steps: readonly { readonly text: string; readonly dt: number }[];
}

const scenario: fc.Arbitrary<Scenario> = fc
  .tuple(
    fc.array(fc.uint8Array({ minLength: 1, maxLength: 900, size: 'large' }), { minLength: 1, maxLength: 3 }),
    fc.integer({ min: 32, max: 80 }),
  )
  .chain(([payloads, size]) => {
    const transfers = payloads.map((p) => encodeMultipart(p, { chunkChars: Math.max(size, Math.ceil((p.length * 4) / 3 / 64) + 1) }));
    const all = transfers.flat();
    const sessions = payloads.map((p) => sessionIdOf(p));
    const genuine = fc.constantFrom(...all);
    const forged = fc.oneof(
      // Same session, conflicting or reshaped body for an existing index / total.
      fc.tuple(fc.nat({ max: transfers.length - 1 }), fc.nat({ max: 70 }), b64Data).map(([t, i, d]) => {
        const total = transfers[t]!.length;
        return forge(sessions[t]!, i % total, total, d);
      }),
      // Huge counts and foreign sessions.
      fc.tuple(fc.string({ unit: fc.constantFrom(...'0123456789abcdef'), minLength: 16, maxLength: 16 }), fc.integer({ min: 1, max: 64 }), fc.nat({ max: 63 }), b64Data)
        .map(([s, total, i, d]) => forge(s, i % total, total, d)),
      // Same session with a wrong total.
      fc.tuple(fc.nat({ max: transfers.length - 1 }), fc.integer({ min: 1, max: 64 }), b64Data).map(([t, total, d]) => forge(sessions[t]!, total - 1, total, d)),
    );
    // A genuine chunk's header with a different body (the conflicting-retransmission case).
    const conflicting = fc.tuple(genuine, b64Data).map(([g, d]) => {
      const c = parseChunk(g);
      return forge(c.session, c.index, c.total, c.data === d ? `${d}A` : d);
    });
    const mutated = genuine.chain((g) => mutateText(g));
    const text = fc.oneof({ arbitrary: genuine, weight: 6 }, { arbitrary: forged, weight: 1 }, { arbitrary: conflicting, weight: 1 }, { arbitrary: mutated, weight: 2 });
    const step = fc.record({
      text,
      dt: fc.oneof({ arbitrary: fc.nat({ max: 50 }), weight: 9 }, { arbitrary: fc.integer({ min: MAX_AGE - 5, max: MAX_AGE * 3 }), weight: 1 }),
    });
    return fc.record({ payloads: fc.constant(payloads), steps: fc.array(step, { minLength: 1, maxLength: 200, size: 'medium' }) });
  });

const ALLOWED: ReadonlySet<QrExchangeErrorCode> = new Set(['BAD_CHUNK', 'SESSION_MISMATCH', 'CHUNK_CONFLICT', 'INTEGRITY_FAILED', 'SESSION_EXPIRED']);
const hex = (b: Uint8Array): string => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');

describe('Assembler fuzz (round 2)', () => {
  it('keeps its invariants for mutated, duplicated, reordered, conflicting, huge-count and mixed-session chunks', () => {
    const seen = new Set<string>();
    fc.assert(
      fc.property(scenario, ({ payloads, steps }) => {
        let clock = 0;
        const a = new Assembler({ now: () => clock, maxAgeMs: MAX_AGE });
        const originals = new Map(payloads.map((p) => [sessionIdOf(p), hex(p)]));
        for (const step of steps) {
          clock += step.dt;
          const beforeSession = a.session;
          const beforeMissing = a.missing();
          const r = oracle(() => a.add(step.text), QrExchangeError, 'QrExchangeError');
          if ('err' in r) {
            const code = (r.err as QrExchangeError).code;
            seen.add(code);
            expect(ALLOWED.has(code)).toBe(true);
            if (code === 'INTEGRITY_FAILED' || code === 'SESSION_EXPIRED') {
              expect(a.session).toBeNull();
              expect(a.missing()).toEqual([]);
            } else {
              // Rejected chunks leave the state unchanged.
              expect(a.session).toBe(beforeSession);
              expect(a.missing()).toEqual(beforeMissing);
            }
            continue;
          }
          const res = r.ok;
          const c = parseChunk(step.text);
          expect(a.session).toBe(c.session);
          expect(res.total).toBe(c.total);
          expect(res.received).toBeGreaterThanOrEqual(1);
          expect(res.received).toBeLessThanOrEqual(res.total);
          expect(res.progress).toBe(res.received / res.total);
          if (res.complete) {
            seen.add('complete');
            expect(res.received).toBe(res.total);
            expect(a.missing()).toEqual([]);
            const bytes = res.payload!;
            // Completion is only possible with the exact bytes whose hash names the session.
            expect(sessionIdOf(bytes)).toBe(c.session);
            const original = originals.get(c.session);
            if (original !== undefined) expect(hex(bytes)).toBe(original);
            bytes.fill(0);
            const again = a.add(step.text);
            expect(sessionIdOf(again.payload!)).toBe(c.session);
            a.reset();
          } else {
            expect(res.payload).toBeUndefined();
            expect(a.missing().length).toBe(res.total - res.received);
          }
        }
      }),
      { seed: SEED(20261210), numRuns: RUNS(150) },
    );
    // The generator must actually reach every outcome, or the property proves little.
    expect([...seen].sort()).toEqual(['BAD_CHUNK', 'CHUNK_CONFLICT', 'INTEGRITY_FAILED', 'SESSION_EXPIRED', 'SESSION_MISMATCH', 'complete']);
  });

  it('completes every transfer under arbitrary order and duplication regardless of interleaved foreign chunks', () => {
    fc.assert(
      fc.property(
        fc.uint8Array({ minLength: 1, maxLength: 4000 }),
        fc.uint8Array({ minLength: 1, maxLength: 200 }),
        fc.array(fc.nat(), { minLength: 1, maxLength: 300 }),
        (bytes, other, order) => {
          const chunks = encodeMultipart(bytes, { chunkChars: 64 > Math.ceil((bytes.length * 4) / 3 / 32) ? 32 : 700 });
          const foreign = encodeMultipart(other);
          const seq = [...order.map((n) => chunks[n % chunks.length]!), ...chunks];
          const a = new Assembler();
          let done = false;
          for (const [i, text] of seq.entries()) {
            if (i % 7 === 3) {
              const f = foreign[i % foreign.length]!;
              const r = oracle(() => a.add(f), QrExchangeError, 'QrExchangeError');
              if ('err' in r) expect((r.err as QrExchangeError).code).toBe('SESSION_MISMATCH');
              else expect(sessionIdOf(other)).toBe(sessionIdOf(bytes));
            }
            const r = a.add(text);
            if (r.complete) {
              expect(hex(r.payload!)).toBe(hex(bytes));
              done = true;
            }
          }
          expect(done).toBe(true);
        },
      ),
      { seed: SEED(20261211), numRuns: RUNS(100) },
    );
  });

  it('rejects malformed constructor options with BAD_INPUT', () => {
    fc.assert(
      fc.property(fc.anything(), (maxAgeMs) => {
        const r = oracle(() => new Assembler({ maxAgeMs: maxAgeMs as number }), QrExchangeError, 'QrExchangeError');
        if ('ok' in r) expect(maxAgeMs === undefined || maxAgeMs === null || (Number.isSafeInteger(maxAgeMs) && (maxAgeMs as number) > 0)).toBe(true);
        else expect((r.err as QrExchangeError).code).toBe('BAD_INPUT');
      }),
      { seed: SEED(20261212), numRuns: RUNS(200) },
    );
  });
});
