import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { check, expectDetected, MARKER } from '../test/torqaKit';
import { PROOF_RETENTION_KEY, RETENTION_KEY, readRetentionDelay, writeRetentionDelay, type RetentionDelay, type RetentionScope } from './metadataRetention';

// Milestone G (fuzz): the retention preference only ever enables cleanup for an exact, scoped, unambiguous record.
const AREA = 'metadataRetention';
const DELAYS: readonly RetentionDelay[] = [0, 300_000, 900_000, 3_600_000];
const KEYS: Record<RetentionScope, string> = { invoice: RETENTION_KEY, proof: PROOF_RETENTION_KEY };
const SCOPES: readonly RetentionScope[] = ['invoice', 'proof'];

/** Oracle: a non-zero delay requires an exact single-key {"delay":N} record of <= 128 chars stored under this scope's own key. */
function retentionViolations(scope: RetentionScope, stored: Readonly<Record<string, unknown>>, delay: unknown): string[] {
  const v: string[] = [];
  if (!DELAYS.includes(delay as RetentionDelay)) return ['unsupported delay returned'];
  if (delay === 0) return v;
  const raw = stored[KEYS[scope]];
  if (typeof raw !== 'string') return ['enabled without a stored string'];
  if (raw.length > 128) v.push('enabled by oversized record');
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return [...v, 'enabled by unparseable record']; }
  if (JSON.stringify(parsed) !== JSON.stringify({ delay })) v.push('enabled by a record that is not exactly {"delay":N}');
  if ((raw.match(/"delay"/g) ?? []).length !== 1) v.push('enabled by a record with a repeated key');
  return v;
}

const recordText = fc.oneof(
  { weight: 3, arbitrary: fc.constantFrom(...DELAYS, 1, -1, 300_000.5).map((d) => JSON.stringify({ delay: d })) },
  { weight: 2, arbitrary: fc.constantFrom('{"delay":300000,"delay":0}', '{"delay":0,"delay":300000}', '{"__proto__":{"delay":300000}}', '{"delay":300000,"x":1}', ' {"delay":300000}', '{"delay":"300000"}', '[{"delay":300000}]', '{"delay":3600000}'.padEnd(129, ' '), '{"delay":900000}\u0000', '{"delay":9e5}', '{"delay":+900000}', '{"delay":900000.0}', '{"constructor":{"prototype":{"delay":300000}}}') },
  { weight: 2, arbitrary: fc.string({ unit: 'binary', maxLength: 200 }) },
  { weight: 1, arbitrary: fc.integer({ min: 100_000, max: 2_000_000 }).map((n) => '{"delay":300000,"p":"' + 'x'.repeat(n % 5000 + 120) + '"}') },
  { weight: 2, arbitrary: fc.tuple(fc.constantFrom(...DELAYS), fc.integer({ min: 100, max: 400 }), fc.boolean()).map(([d, n, lead]) => (lead ? ' '.repeat(n) : '') + JSON.stringify({ delay: d }) + (lead ? '' : ' '.repeat(n))) },
  { weight: 1, arbitrary: fc.anything().map((v) => { try { return JSON.stringify(v) ?? 'null'; } catch { return 'null'; } }) },
);
const slotArb = fc.oneof(fc.constant<string | null>(null), recordText, fc.constantFrom('throw', 'number', 'object'));

describe('retention preference reader under generated storage states', () => {
  it('any pair of scoped slots (including throwing/non-string reads) yields only supported delays, enabled only by exact scoped records', () => {
    check({ area: AREA, property: 'readRetentionDelay', campaign: 'config', baseRuns: 100, seedOffset: 60 }, fc.tuple(slotArb, slotArb, fc.constantFrom(...SCOPES)), ([invoice, proof, scope]) => {
      const slots: Record<string, unknown> = { [RETENTION_KEY]: invoice, [PROOF_RETENTION_KEY]: proof };
      const asked: string[] = [];
      const storage = { getItem: (key: string): string | null => {
        asked.push(key);
        const s = slots[key];
        if (s === 'throw') throw new Error(`denied ${MARKER}`);
        if (s === 'number') return 42 as unknown as string;
        if (s === 'object') return ({ toString: () => '{"delay":300000}', length: 1 }) as unknown as string;
        return s as string | null;
      } };
      const delay = readRetentionDelay(storage, scope);
      expect(asked.every((k) => k === KEYS[scope]), 'read a key outside its own scope').toBe(true);
      const stored: Record<string, unknown> = { [KEYS[scope]]: typeof slots[KEYS[scope]] === 'string' && !['throw', 'number', 'object'].includes(slots[KEYS[scope]] as string) ? slots[KEYS[scope]] : undefined };
      expect(retentionViolations(scope, stored, delay)).toEqual([]);
    });
  });

  it('a refused write (quota) leaves the previous preference intact and never throws; floods of reads are stable', () => {
    check({ area: AREA, property: 'write-quota+flood', campaign: 'storage-session', baseRuns: 100, seedOffset: 61 }, fc.tuple(fc.array(fc.tuple(fc.constantFrom(...DELAYS), fc.boolean(), fc.constantFrom(...SCOPES)), { minLength: 1, maxLength: 12 }), fc.integer({ min: 1, max: 200 })), ([writes, flood]) => {
      const map = new Map<string, string>();
      let quota = false;
      const storage = { getItem: (k: string): string | null => map.get(k) ?? null, setItem: (k: string, v: string): void => { if (quota) throw new DOMException('full', 'QuotaExceededError'); map.set(k, v); } };
      const model: Record<RetentionScope, RetentionDelay> = { invoice: 0, proof: 0 };
      for (const [delay, full, scope] of writes) {
        quota = full;
        const ok = writeRetentionDelay(delay, storage, scope);
        expect(ok).toBe(!full);
        if (ok) model[scope] = delay;
        for (const s of SCOPES) expect(readRetentionDelay(storage, s)).toBe(model[s]);
      }
      const first = readRetentionDelay(storage, 'invoice');
      for (let i = 0; i < flood; i++) expect(readRetentionDelay(storage, 'invoice')).toBe(first);
    });
  });

  it('control: retentionViolations flags enabling records that must not enable cleanup', async () => {
    const at = (raw: unknown): Record<string, unknown> => ({ [RETENTION_KEY]: raw });
    expect(retentionViolations('invoice', at('{"delay":300000,"delay":0}'), 300_000)).not.toEqual([]);
    expect(retentionViolations('invoice', at('{"delay":300000,"x":1}'), 300_000)).not.toEqual([]);
    expect(retentionViolations('invoice', at('{"delay":300000}'.padEnd(200, ' ')), 300_000)).not.toEqual([]);
    expect(retentionViolations('invoice', at(null), 900_000)).not.toEqual([]);
    expect(retentionViolations('proof', at('{"delay":300000}'), 300_000)).not.toEqual([]);
    expect(retentionViolations('invoice', at('{"delay":300000}'), 300_000)).toEqual([]);
    // A reader that accepts any object holding a valid delay is caught by the generated records.
    const lax = (raw: string): number => { try { const o = JSON.parse(raw) as { delay?: number }; return DELAYS.includes(o.delay as RetentionDelay) ? (o.delay as number) : 0; } catch { return 0; } };
    await expectDetected(recordText, (raw) => {
      const v = retentionViolations('invoice', at(raw), lax(raw));
      if (v.length > 0) throw new Error(v.join());
    });
  });
});
