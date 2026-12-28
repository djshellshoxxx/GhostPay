import { describe, expect, it } from 'vitest';
import { createReceipt, PRESETS } from './disclose.js';
import { record } from './fixtures.testutil.js';
import { MAX_RECEIPT_CHARS, parseReceipt } from './parse.js';

function withExtraKeys(base: Record<string, unknown>, extraCount: number): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base };
  for (let i = 0; i < extraCount; i++) {
    out[`extra${i}`] = i;
  }
  return out;
}

describe('parseReceipt snapshot bounds for parsed objects (R3)', () => {
  it('accepts up to 64 own keys through snapshot() and rejects 65 as MALFORMED', async () => {
    const receipt = (await createReceipt(record(), PRESETS.full)) as unknown as Record<string, unknown>;
    const baseCount = Object.keys(receipt).length;

    const atCap = parseReceipt(withExtraKeys(receipt, 64 - baseCount));
    expect(atCap.ok).toBe(false);
    if (!atCap.ok) {
      expect(atCap.issues.length).toBe(64 - baseCount);
      expect(atCap.issues.every((issue) => issue.code === 'UNKNOWN_FIELD')).toBe(true);
    }

    const overCap = parseReceipt(withExtraKeys(receipt, 65 - baseCount));
    expect(overCap.ok).toBe(false);
    if (!overCap.ok) {
      expect(overCap.issues).toEqual([
        { code: 'MALFORMED', path: '', message: 'receipt must be plain data' },
      ]);
    }
  });

  it('rejects a nested object exceeding 64 own keys as MALFORMED', async () => {
    const receipt = await createReceipt(record(), PRESETS.full);
    const asset = withExtraKeys({ symbol: 'USDC', decimals: 6 }, 63);
    expect(Object.keys(asset).length).toBe(65);
    const res = parseReceipt({ ...receipt, asset });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.issues.map((i) => i.code)).toEqual(['MALFORMED']);
    }
  });

  it('rejects oversized string values in parsed objects as TOO_LARGE', async () => {
    const receipt = await createReceipt(record(), PRESETS.full);
    const res = parseReceipt({ ...receipt, extra: 'x'.repeat(MAX_RECEIPT_CHARS + 1) });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.issues).toEqual([{ code: 'TOO_LARGE', path: '', message: 'receipt too large' }]);
    }
  });

  it('rejects oversized object keys in parsed objects as TOO_LARGE without echoing the key', async () => {
    const receipt = await createReceipt(record(), PRESETS.full);
    const hugeKey = 'k'.repeat(MAX_RECEIPT_CHARS + 1);
    const res = parseReceipt({ ...receipt, [hugeKey]: 1 });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.issues).toEqual([{ code: 'TOO_LARGE', path: '', message: 'receipt too large' }]);
      expect(JSON.stringify(res)).not.toContain('kkkk');
    }
  });

  it('rejects parsed objects whose combined string values exceed MAX_RECEIPT_CHARS', async () => {
    const receipt = await createReceipt(record(), PRESETS.full);
    const res = parseReceipt({
      ...receipt,
      a: 'x'.repeat(5000),
      b: 'y'.repeat(4000),
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.issues).toEqual([{ code: 'TOO_LARGE', path: '', message: 'receipt too large' }]);
    }
  });

  it('enforces the UTF-8 byte ceiling for multi-byte values and keys in parsed objects', async () => {
    const receipt = await createReceipt(record(), PRESETS.full);
    // 3000 euro signs = 3000 UTF-16 code units (< 8192) but 9000 UTF-8 bytes (> 8192).
    const multiByte = '€'.repeat(3000);

    const badVal = parseReceipt({ ...receipt, extra: multiByte });
    expect(badVal.ok).toBe(false);
    if (!badVal.ok) {
      expect(badVal.issues.map((i) => i.code)).toEqual(['TOO_LARGE']);
    }

    const badKey = parseReceipt({ ...receipt, [multiByte]: 1 });
    expect(badKey.ok).toBe(false);
    if (!badKey.ok) {
      expect(badKey.issues).toEqual([{ code: 'TOO_LARGE', path: '', message: 'receipt too large' }]);
      expect(JSON.stringify(badKey)).not.toContain('€');
    }
  });

  it('rejects shared-reference DAG amplification via snapshot node budget', () => {
    let node: Record<string, unknown> = { leaf: 1 };
    for (let i = 0; i < 14; i++) {
      node = { a: node, b: node };
    }
    const res = parseReceipt(node);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.issues).toEqual([
        { code: 'MALFORMED', path: '', message: 'receipt must be plain data' },
      ]);
    }
  });

  it('preserves path reporting for small unknown/forbidden fields and valid receipt parsing', async () => {
    const receipt = await createReceipt(record(), PRESETS.full);
    expect(parseReceipt(receipt).ok).toBe(true);
    expect(parseReceipt(JSON.stringify(receipt)).ok).toBe(true);

    const unk = parseReceipt({ ...receipt, extraField: 1 });
    expect(unk.ok).toBe(false);
    if (!unk.ok) {
      expect(unk.issues).toEqual([{ code: 'UNKNOWN_FIELD', path: 'extraField', message: 'unknown field' }]);
    }

    const forb = parseReceipt({ ...receipt, viewingKey: 'abc' });
    expect(forb.ok).toBe(false);
    if (!forb.ok) {
      expect(forb.issues).toEqual([
        { code: 'FORBIDDEN_FIELD', path: 'viewingKey', message: 'key material field present' },
      ]);
    }
  });
});
