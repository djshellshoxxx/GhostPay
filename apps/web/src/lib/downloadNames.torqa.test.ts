import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { check, expectDetected, MARKER } from '../test/torqaKit';
import { DOWNLOAD_NAMES, neutralDownloadName } from './downloadNames';

// Milestone G (fuzz): a suggested download name never carries path structure, control characters or invoice data.
const AREA = 'downloadNames';
const ADDRESS = '0x5555555555555555555555555555555555555555';
const FIXED = new Set<string>(DOWNLOAD_NAMES);
const FALLBACK = /^export\.(json|svg|gpa|txt|csv|pdf|png|zip|bin)$/;

function nameViolations(out: string, input: unknown): string[] {
  const v: string[] = [];
  if (!FIXED.has(out) && !FALLBACK.test(out)) v.push(`not a fixed or fallback name: ${JSON.stringify(out)}`);
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f-\u009f]/.test(out)) v.push('control character');
  if (/[/\\:*?"<>|%]/.test(out) || out.includes('..')) v.push('path or reserved character');
  if (/\p{Cf}|\p{Co}/u.test(out)) v.push('format/private character');
  if (out.length > 64) v.push('too long');
  if (out.includes(MARKER) || /0x[0-9a-fA-F]{8,}/.test(out) || /\d{3,}/.test(out)) v.push('invoice, amount or address data');
  if (typeof input === 'string' && !FIXED.has(input) && out !== 'export.bin' && !FALLBACK.test(out)) v.push('echoed requested text');
  return v;
}

const piece = fc.constantFrom(ADDRESS, MARKER, '1.50-USDC', '1500000', 'invoice-', '../', '..\\', '/etc/passwd', 'C:\\', '\u0000', '\n', '\u202e', '\u200b', '.json', '.JSON', '.svg', '.exe', '.bin', ' ', 'ghostpay-keystore.json', 'ghostpay-', '%2e%2e%2f', '\uD800', '😀');
const requested = fc.oneof(
  { weight: 4, arbitrary: fc.array(piece, { maxLength: 8 }).map((p) => p.join('')) },
  { weight: 2, arbitrary: fc.string({ unit: 'binary', maxLength: 80 }) },
  { weight: 2, arbitrary: fc.constantFrom(...DOWNLOAD_NAMES) },
  { weight: 1, arbitrary: fc.tuple(fc.string({ maxLength: 40 }), fc.constantFrom('.json', '.svg', '.gpa', '.txt', '.csv', '.pdf', '.png', '.zip', '.JSON', '.Zip', '.tar', '')).map(([a, b]) => a + b) },
  { weight: 1, arbitrary: fc.integer({ min: 100_000, max: 1_200_000 }).map((n) => 'a'.repeat(n) + '.json') },
  { weight: 1, arbitrary: fc.anything().filter((v) => typeof v !== 'string') },
);

describe('neutralDownloadName under generated names', () => {
  it('always returns a fixed name or export.<allowed extension>, with nothing of the request', () => {
    check({ area: AREA, property: 'neutralDownloadName', campaign: 'config', baseRuns: 200, seedOffset: 70 }, requested, (input) => {
      const t = performance.now();
      const out = neutralDownloadName(input);
      expect(performance.now() - t).toBeLessThan(500);
      expect(nameViolations(out, input)).toEqual([]);
      expect(neutralDownloadName(out)).toBe(out);
      if (typeof input === 'string' && FIXED.has(input)) expect(out).toBe(input);
    });
  });

  it('control: the oracle flags names that keep path separators, control characters or request text', async () => {
    expect(nameViolations('../x.json', '../x.json')).not.toEqual([]);
    expect(nameViolations('a\u0000.json', 'a\u0000.json')).not.toEqual([]);
    expect(nameViolations(`export-${ADDRESS}.json`, 'x')).not.toEqual([]);
    expect(nameViolations('invoice-1500000.txt', 'invoice-1500000.txt')).not.toEqual([]);
    expect(nameViolations(`${MARKER}.json`, 'x')).not.toEqual([]);
    expect(nameViolations('export.json', 'a/b.json')).toEqual([]);
    const keepsBasename = (s: string): string => (/\.json$/.test(s) ? s : 'export.bin');
    await expectDetected(requested, (input) => { if (typeof input === 'string') { const v = nameViolations(keepsBasename(input), input); if (v.length > 0) throw new Error(v.join()); } });
  });
});
