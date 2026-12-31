import { describe, expect, it } from 'vitest';
import { canonicalJson } from './canonical.js';
import { digestBody } from './digest.js';
import { createReceipt, PRESETS, validatePolicy } from './disclose.js';
import { record } from './fixtures.testutil.js';
import { parseReceipt } from './parse.js';
import { renderText } from './render.js';
import { isSafeMemo, sanitizeForDisplay } from './validate.js';
import { verifyReceipt } from './verify.js';
import { analyzeDisclosure } from './warnings.js';

describe('ux-receipts policy, Unicode hygiene, and canonicalization hardening', () => {
  it('rejects out-of-range truncation values in validatePolicy', () => {
    for (const form of [
      { head: 0, tail: 4 },
      { head: -1, tail: 4 },
      { head: 4, tail: 0 },
      { head: 17, tail: 4 },
      { head: 4, tail: 17 },
      { head: 999, tail: 999 },
    ]) {
      expect(() => validatePolicy({ ...PRESETS.full, sender: form })).toThrow(
        expect.objectContaining({ code: 'INVALID_POLICY' }),
      );
    }
    expect(() => validatePolicy({ ...PRESETS.full, sender: { head: 1, tail: 16 } })).not.toThrow();
  });

  it('rejects and strips expanded invisible, line-separator, private-use, and tag characters', () => {
    for (const ch of [
      '\u200b',
      '\u200c',
      '\u200d',
      '\u2028',
      '\u2029',
      '\u2800',
      '\u00ad',
      '\u034f',
      '\u2060',
      '\ue000',
      '\u{e0001}',
      '\u{e0061}',
      '\u{e007f}',
    ]) {
      expect(isSafeMemo(`a${ch}b`)).toBe(false);
      expect(sanitizeForDisplay(`a${ch}b`)).toBe('a\ufffdb');
    }
    expect(isSafeMemo('Invoice #42')).toBe(true);
  });

  it('allows emoji variation selectors, keycaps, and flag tag sequences while rejecting standalone/malformed tags', () => {
    const england = '\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}';
    for (const memo of [
      '\u2764\uFE0F thanks',
      '\u2600\uFE0E sun',
      '\u{1F3F3}\uFE0F flag',
      '1\uFE0F\u20E3 keycap',
      `Match ${england}`,
    ]) {
      expect(isSafeMemo(memo)).toBe(true);
      expect(sanitizeForDisplay(memo)).toBe(memo);
    }

    expect(isSafeMemo(`${england}\u{E0061}`)).toBe(false);
    expect(sanitizeForDisplay(`${england}\u{E0061}`)).toBe(`${england}\ufffd`);
    expect(isSafeMemo('\u{1F3F4}\u{E0067}')).toBe(false);
    expect(sanitizeForDisplay('\u{1F3F4}\u{E0067}')).toBe('\u{1F3F4}\ufffd');
    expect(isSafeMemo('\u{1F3F4}\u{E007F}')).toBe(false);
    expect(sanitizeForDisplay('\u{1F3F4}\u{E007F}')).toBe('\u{1F3F4}\ufffd');
    expect(isSafeMemo('\u{1F3F4}\u{E0001}\u{E007F}')).toBe(false);
    expect(sanitizeForDisplay('\u{1F3F4}\u{E0001}\u{E007F}')).toBe('\u{1F3F4}\ufffd\ufffd');
    expect(isSafeMemo('\u{1F3F4}\u{E0020}\u{E0050}\u{E0061}\u{E0079}\u{E007F}')).toBe(false);
    expect(sanitizeForDisplay('\u{1F3F4}\u{E0020}\u{E0050}\u{E0061}\u{E0079}\u{E007F}')).toBe(
      '\u{1F3F4}\ufffd\ufffd\ufffd\ufffd\ufffd',
    );
    expect(isSafeMemo('\u{1F3F4}\u{E0020}\u{E007F}')).toBe(false);
    expect(sanitizeForDisplay('\u{1F3F4}\u{E0020}\u{E007F}')).toBe('\u{1F3F4}\ufffd\ufffd');
    expect(
      isSafeMemo('\u{1F3F4}\u{E0061}\u{E0062}\u{E0063}\u{E0064}\u{E0065}\u{E0066}\u{E0067}\u{E007F}'),
    ).toBe(false);

    for (const bad of ['\uFE0F', ' \uFE0F', 'a\u200b\uFE0F', 'a\uFE0F\uFE0F', '\u2764\uFE0F\uFE0F', `${england}\uFE0F`]) {
      expect(isSafeMemo(bad)).toBe(false);
    }
    // Reading keeps the rule receipts were made under; only display and issuing drop these selectors.
    for (const readable of ['a\uFE0F', 'a\uFE0E', 'p\uFE0Fa\uFE0Fy', '1\uFE0F', '1\uFE0E', '#\uFE0F']) {
      expect(isSafeMemo(readable)).toBe(true);
    }
    expect(sanitizeForDisplay('\uFE0F')).toBe('\ufffd');
    expect(sanitizeForDisplay(' \uFE0F')).toBe(' \ufffd');
    expect(sanitizeForDisplay('a\uFE0F')).toBe('a\ufffd');
    expect(sanitizeForDisplay('a\uFE0E')).toBe('a\ufffd');
    expect(sanitizeForDisplay('p\uFE0Fa\uFE0Fy')).toBe('p\ufffda\ufffdy');
    expect(sanitizeForDisplay('1\uFE0F')).toBe('1\ufffd');
    expect(sanitizeForDisplay('1\uFE0E')).toBe('1\ufffd');
    expect(sanitizeForDisplay('#\uFE0F')).toBe('#\ufffd');
    expect(sanitizeForDisplay('a\u200b\uFE0F')).toBe('a\ufffd\ufffd');
    expect(sanitizeForDisplay('a\uFE0F\uFE0F')).toBe('a\ufffd\ufffd');
    expect(sanitizeForDisplay('\u2764\uFE0F\uFE0F')).toBe('\u2764\uFE0F\ufffd');
    expect(sanitizeForDisplay(`${england}\uFE0F`)).toBe(`${england}\ufffd`);
  });

  it('keeps only the three recommended emoji tag sequences after a black flag', () => {
    const tags = (s: string): string =>
      [...s].map((c) => String.fromCodePoint(0xe0000 + c.charCodeAt(0))).join('');
    const flag = (s: string): string => `\u{1F3F4}${tags(s)}\u{E007F}`;
    for (const code of ['gbeng', 'gbsct', 'gbwls']) {
      const memo = `Match ${flag(code)}`;
      expect(isSafeMemo(memo), code).toBe(true);
      expect(sanitizeForDisplay(memo), code).toBe(memo);
    }
    for (const code of [
      'usca',
      'ustx',
      'gbnir',
      'secret',
      'pay',
      'to',
      'gben',
      'gbengx',
      'gbsco',
      'engsct',
      '123456',
    ]) {
      const memo = `Match ${flag(code)}`;
      expect(isSafeMemo(memo), code).toBe(false);
      expect(sanitizeForDisplay(memo), code).toBe(`Match \u{1F3F4}${'\ufffd'.repeat(code.length + 1)}`);
    }
    // The recommended tags are kept only after the black flag, not after another base character.
    const white = `\u{1F3F3}${tags('gbeng')}\u{E007F}`;
    expect(isSafeMemo(white)).toBe(false);
    expect(sanitizeForDisplay(white)).toBe(`\u{1F3F3}${'\ufffd'.repeat(6)}`);
  });

  it('reads a receipt whose memo has a variation selector after plain text, and displays it without', async () => {
    const memo = 'a\uFE0F item 1\uFE0F';
    const made = await createReceipt(record({ memo: 'x' }), PRESETS.full);
    const { digest, ...body } = { ...made, memo };
    const receipt = { ...body, digest: { ...digest, hex: await digestBody(body) } };
    expect(parseReceipt(JSON.stringify(receipt))).toMatchObject({ ok: true, receipt: { memo } });
    await expect(verifyReceipt(receipt)).resolves.toMatchObject({ selfConsistent: true });
    expect(renderText(receipt)).toContain('a\ufffd item 1\ufffd');
  });

  it('discloses such a memo, leaving the selectors that display refuses out of the receipt', async () => {
    const receipt = await createReceipt(record({ memo: 'a\uFE0F \u2764\uFE0F 1\uFE0F 2\uFE0F\u20E3 #\uFE0E' }), PRESETS.full);
    expect(receipt.memo).toBe('a \u2764\uFE0F 1 2\uFE0F\u20E3 #');
    await expect(verifyReceipt(receipt)).resolves.toMatchObject({ selfConsistent: true });
  });

  it('refuses a key that only shows once the selectors are left out, or only while they are there', async () => {
    const split = [...'0123456789abcdef'.repeat(4)].join('\uFE0F');
    const fused = `abc\uFE0F${'ab'.repeat(32)}`;
    for (const memo of [split, fused]) {
      await expect(createReceipt(record({ memo }), PRESETS.full)).rejects.toMatchObject({ code: 'SECRET_LIKE_MEMO' });
      expect(analyzeDisclosure(record({ memo }), PRESETS.full).map((w) => w.code)).toContain('memo_secret_like');
    }
  });

  it('rejects circular references and DAG exponential blowups in canonicalJson', () => {
    const cycle: Record<string, unknown> = {};
    cycle['self'] = cycle;
    expect(() => canonicalJson(cycle)).toThrow(expect.objectContaining({ code: 'NOT_CANONICALIZABLE' }));

    let dag: unknown = { leaf: 1 };
    for (let i = 0; i < 15; i++) dag = [dag, dag];
    expect(() => canonicalJson(dag)).toThrow(expect.objectContaining({ code: 'NOT_CANONICALIZABLE' }));
  });
});
