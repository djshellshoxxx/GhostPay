import { describe, expect, it } from 'vitest';
import { payeeFingerprint, safeText } from './displayText';

describe('safeText (S3-12)', () => {
  it('passes clean text through unchanged', () => {
    expect(safeText('Consulting, March 2026')).toEqual({ text: 'Consulting, March 2026', flagged: false });
    // the schema rejects C0 controls other than a memo line feed; a tab arriving anyway stays readable but flags the text
    expect(safeText('line one\nline two\tend')).toEqual({ text: 'line one\nline two\tend', flagged: true });
  });

  it('treats the line feed a memo may contain as a line break, not as a hostile character', () => {
    expect(safeText('Order 12\nThanks\n\nSee you')).toEqual({ text: 'Order 12\nThanks\n\nSee you', flagged: false });
    // Every other control stays visible and flagged, including a carriage return beside the line feed.
    expect(safeText('Order 12\r\nThanks')).toEqual({ text: 'Order 12⟦U+000D⟧\nThanks', flagged: true });
  });

  it('keeps the mixed-script marker on any line of a multi-line memo, also beside a hostile line', () => {
    expect(safeText('Pay the usual\nраyраl account')).toEqual({ text: 'Pay the usual\n⚠раyраl account', flagged: true });
    expect(safeText('раyраl\nbad\u0007end')).toEqual({ text: '⚠раyраl\nbad⟦U+0007⟧end', flagged: true });
  });

  it.each([
    ['a control character beside it', 'раyраl \u0007', '⚠раyраl ⟦U+0007⟧'],
    ['a hidden character inside it', 'ра\u200Byраl now', '⚠ра⟦U+200B⟧yраl now'],
    // Only the hidden character separates the Latin letters from the Cyrillic ones.
    ['an invisible character that counts as white space', 'pay\uFEFFра', '⚠pay⟦U+FEFF⟧ра'],
    ['a bidi control before it', '\u202Eраyраl', '⚠⟦U+202E⟧раyраl'],
  ])('keeps the mixed-script marker on a refused line with %s', (_name, input, text) => {
    expect(safeText(input)).toEqual({ text, flagged: true });
  });

  it('marks Latin words that mix in Armenian, Cherokee, Coptic, Lisu or Canadian Syllabics letters, also on a refused line', () => {
    expect(safeText('pay \u0585al now')).toEqual({ text: 'pay ⚠\u0585al now', flagged: true });
    expect(safeText('pay \u0585al \u0007')).toEqual({ text: 'pay ⚠\u0585al ⟦U+0007⟧', flagged: true });
    expect(safeText('\u13AAlice \uA4EEmazon')).toEqual({ text: '⚠\u13AAlice ⚠\uA4EEmazon', flagged: true });
    expect(safeText('\u2C82ob \u0007')).toEqual({ text: '⚠\u2C82ob ⟦U+0007⟧', flagged: true });
    expect(safeText('\u1455ash \u0007')).toEqual({ text: '⚠\u1455ash ⟦U+0007⟧', flagged: true });
    // Pure scripts and CJK beside Latin are not look-alike mixes.
    expect(safeText('\u0562\u0561\u0580\u0565\u0582 Pay \u5317\u4EAC')).toEqual({ text: '\u0562\u0561\u0580\u0565\u0582 Pay \u5317\u4EAC', flagged: false });
  });

  it.each([
    ['a noncharacter', 'a\uFFFEb', 'a⟦U+FFFE⟧b'],
    ['a noncharacter in a supplementary plane', 'a\u{10FFFF}b', 'a⟦U+10FFFF⟧b'],
    ['U+2800 blank Braille', 'pay\u2800now', 'pay⟦U+2800⟧now'],
  ])('shows %s as a visible code-point marker instead of an invisible or blank glyph', (_name, input, text) => {
    expect(safeText(input)).toEqual({ text, flagged: true });
  });

  it.each([
    ['interlinear annotation anchor U+FFF9', 'a\uFFF9b', 'a⟦U+FFF9⟧b'],
    ['interlinear annotation separator U+FFFA', 'a\uFFFAb', 'a⟦U+FFFA⟧b'],
    ['interlinear annotation terminator U+FFFB', 'a\uFFFBb', 'a⟦U+FFFB⟧b'],
    ['Arabic number sign U+0600', 'a\u0600b', 'a⟦U+0600⟧b'],
    ['Arabic end of ayah U+06DD', 'a\u06DDb', 'a⟦U+06DD⟧b'],
    ['Egyptian hieroglyph format control U+13430', 'a\u{13430}b', 'a⟦U+13430⟧b'],
    ['variation selector U+FE00', 'a\uFE00b', 'a⟦U+FE00⟧b'],
    ['variation selector U+FE0F', 'a\uFE0Fb', 'a⟦U+FE0F⟧b'],
    ['variation selector supplement U+E0100', 'a\u{E0100}b', 'a⟦U+E0100⟧b'],
    ['line separator U+2028', 'a\u2028b', 'a⟦U+2028⟧b'],
    ['paragraph separator U+2029', 'a\u2029b', 'a⟦U+2029⟧b'],
  ])('shows format or variation-selector character (%s) as a visible code-point marker', (_name, input, text) => {
    expect(safeText(input)).toEqual({ text, flagged: true });
  });

  it('marks no word of a refused line for the letters of its code-point markers alone', () => {
    expect(safeText('Привет\u202E мир \u200Bαβ')).toEqual({ text: 'Привет⟦U+202E⟧ мир ⟦U+200B⟧αβ', flagged: true });
  });

  it('caps multi-line text without splitting a visible marker', () => {
    const long = safeText(`${'x'.repeat(4000)}\n${'‮'.repeat(20)}`);
    expect(long).toEqual({ text: `${'x'.repeat(4000)}\n${'⟦U+202E⟧'.repeat(11)}`, flagged: true });
    // A marker that expands a later line past the cap never leaves half a surrogate pair behind.
    const pair = safeText(`${'x'.repeat(4089)}\nраy \u{1f600}`);
    expect(pair.text).toBe(`${'x'.repeat(4089)}\n⚠раy `);
    expect(pair.flagged).toBe(true);
  });

  it('makes every hostile character visible instead of reordering or hiding text', () => {
    const rlo = safeText('Pay ‮evil‬ total');
    expect(rlo.flagged).toBe(true);
    expect(rlo.text).toContain('⟦U+202E⟧');
    expect(rlo.text).not.toContain('‮');
    const hidden = safeText('a​b⁦c\u{E0041}de\u0007f');
    expect(hidden.text).toBe('a⟦U+200B⟧b⟦U+2066⟧c⟦U+E0041⟧d⟦U+E000⟧e⟦U+0007⟧f');
    expect(hidden.flagged).toBe(true);
  });

  it('flags mixed-script homoglyph tokens with the visible marker', () => {
    const r = safeText('раyраl invoice'); // Cyrillic a/p inside a Latin word
    expect(r.flagged).toBe(true);
    expect(r.text).toContain('⚠');
  });

  it('truncates overlong text and handles lone surrogates', () => {
    const long = safeText('x'.repeat(5000));
    expect(long.text.length).toBeLessThanOrEqual(4096);
    expect(long.flagged).toBe(true);
    expect(safeText('bad\uD800end').text).toContain('⟦U+D800⟧');
  });

  it('fingerprints a meta-address in a stable, grouped form', () => {
    const f = payeeFingerprint('st:eth:0xabc');
    expect(f).toMatch(/^[0-9a-f]{4}(-[0-9a-f]{4}){4}$/);
    expect(payeeFingerprint('st:eth:0xabc')).toBe(f);
    expect(payeeFingerprint('st:eth:0xabd')).not.toBe(f);
  });

  it('escapes narrow non-ASCII spaces and flags mixed scripts separated by them', () => {
    const hair = safeText('P\u200A\u0430\u200Ay\u200A\u0440\u200Aal');
    expect(hair.flagged).toBe(true);
    expect(hair.text).toContain('⟦U+200A⟧');
    expect(hair.text).toContain('⚠');

    const nbsp = safeText('P\u00A0\u0430y');
    expect(nbsp.flagged).toBe(true);
    expect(nbsp.text).toContain('⚠');

    const ideo = safeText('P\u3000\u0430y');
    expect(ideo.flagged).toBe(true);
    expect(ideo.text).toContain('⚠');
    expect(safeText('\u8ACB\u6C42\u66F8\u3000\u30C6\u30B9\u30C8')).toEqual({
      text: '\u8ACB\u6C42\u66F8\u3000\u30C6\u30B9\u30C8',
      flagged: false,
    });
  });
});
