import { describe, expect, it } from 'vitest';
import { isReason, reject } from './errors.js';
import { MIXED_SCRIPT_MARKER, isMixedScriptToken, sanitizeDisplayText } from './text.js';

describe('sanitizeDisplayText rejections (S3-12)', () => {
  it.each([
    ['U+202E RLO', 'pay‮fdp.exe', 'bidi_control'],
    ['U+2066 LRI', 'a⁦b', 'bidi_control'],
    ['U+200E LRM', 'a‎b', 'bidi_control'],
    ['U+200B ZWSP', 'a​b', 'default_ignorable'],
    ['U+200D ZWJ', 'a‍b', 'default_ignorable'],
    ['U+00AD soft hyphen', 'a­b', 'default_ignorable'],
    ['U+E0041 tag A', 'a\u{E0041}b', 'tag_character'],
    ['U+E000 private use', 'ab', 'private_use'],
    ['U+000A newline', 'a\nb', 'control_character'],
    ['lone high surrogate', 'a\uD800b', 'unpaired_surrogate'],
    ['lone low surrogate', 'a\uDC00', 'unpaired_surrogate'],
  ])('rejects %s', (_n, s, reason) => {
    expect(sanitizeDisplayText(s)).toEqual(reject(reason as 'bidi_control'));
  });

  it('rejects non-strings and over-long text', () => {
    expect(sanitizeDisplayText(1 as unknown as string)).toEqual(reject('not_a_string'));
    expect(sanitizeDisplayText('a'.repeat(4097))).toEqual(reject('too_long'));
  });
});

describe('sanitizeDisplayText acceptance and marking', () => {
  it('passes plain text and normalises to NFC', () => {
    expect(sanitizeDisplayText('café ok')).toEqual({
      ok: true,
      text: 'café ok',
      replaced: 0,
      mixedScript: false,
    });
  });

  it('accepts astral characters (valid surrogate pairs)', () => {
    expect(isReason(sanitizeDisplayText('a \u{1F600} b'))).toBe(false);
  });

  it('marks Latin + Cyrillic а tokens', () => {
    const r = sanitizeDisplayText('pаypal ok');
    expect(r).toEqual({
      ok: true,
      text: `${MIXED_SCRIPT_MARKER}pаypal ok`,
      replaced: 1,
      mixedScript: true,
    });
  });

  it('marks Latin + Greek tokens, counts each token', () => {
    const r = sanitizeDisplayText('bοb xοx fine');
    expect(r).toMatchObject({ replaced: 2, mixedScript: true });
  });

  it('does not flag pure Cyrillic or pure Greek words', () => {
    expect(sanitizeDisplayText('привет καλη')).toMatchObject({ replaced: 0 });
  });

  // Letters with Latin look-alikes in scripts beyond Cyrillic and Greek: Armenian o, Cherokee A, Coptic B, Lisu A, Canadian Syllabics C.
  it.each([
    ['Armenian', 'pay\u0585al'],
    ['Cherokee', '\u13AAlice'],
    ['Coptic', '\u2C82ob'],
    ['Lisu', '\uA4EEmazon'],
    ['Canadian Aboriginal Syllabics', '\u1455ash'],
  ])('marks a Latin token that mixes in %s', (_script, word) => {
    expect(sanitizeDisplayText(`pay ${word}`)).toEqual({ ok: true, text: `pay ${MIXED_SCRIPT_MARKER}${word}`, replaced: 1, mixedScript: true });
    expect(isMixedScriptToken(word)).toBe(true);
  });

  it('does not flag legitimate words: pure scripts, accents, CJK beside Latin, separate tokens', () => {
    for (const ok of ['\u0562\u0561\u0580\u0565\u0582', '\u13E3\u13B3\u13A9', '\u2C80\u2C82', 'Caf\u00E9', 'Pay \u5317\u4EAC', 'A\u30B9\u30BF\u30A4\u30EB', 'abc123', 'Привет world']) {
      expect(sanitizeDisplayText(ok), ok).toMatchObject({ ok: true, replaced: 0, mixedScript: false });
      expect(isMixedScriptToken(ok.split(' ')[0] ?? ''), ok).toBe(false);
    }
  });

  it('allowZwjEmoji permits joiners between visible characters only', () => {
    const family = '\u{1F468}‍\u{1F469}️';
    expect(isReason(sanitizeDisplayText(family))).toBe(true);
    expect(isReason(sanitizeDisplayText(family, { allowZwjEmoji: true }))).toBe(false);
    expect(sanitizeDisplayText('‍x', { allowZwjEmoji: true })).toEqual(reject('default_ignorable'));
    expect(sanitizeDisplayText('x‍', { allowZwjEmoji: true })).toEqual(reject('default_ignorable'));
    expect(sanitizeDisplayText('x ‍ y', { allowZwjEmoji: true })).toEqual(reject('default_ignorable'));
    expect(sanitizeDisplayText('x‍ ', { allowZwjEmoji: true })).toEqual(reject('default_ignorable'));
  });

  it('allowZwjEmoji still rejects other invisibles and bidi', () => {
    expect(sanitizeDisplayText('a​b', { allowZwjEmoji: true })).toEqual(reject('default_ignorable'));
    expect(sanitizeDisplayText('a‮b', { allowZwjEmoji: true })).toEqual(reject('bidi_control'));
  });

  it('is linear time on long adversarial input', () => {
    const inputs = [
      'a'.repeat(4096),
      'а'.repeat(2048) + 'a'.repeat(2048),
      ' a'.repeat(2048),
      '\u{1F600}'.repeat(2048),
    ];
    const t0 = performance.now();
    for (const s of inputs) sanitizeDisplayText(s);
    sanitizeDisplayText('a'.repeat(1_000_000));
    expect(performance.now() - t0).toBeLessThan(2000);
  });

  it('rejects narrow/ambiguous non-ASCII spaces and keeps U+00A0/U+3000 inside mixed-script tokens', () => {
    for (const space of ['\u1680', '\u2000', '\u2006', '\u2009', '\u200A', '\u202F', '\u205F']) {
      expect(sanitizeDisplayText(`P${space}\u0430y`)).toMatchObject({ ok: false, reason: 'default_ignorable' });
    }
    for (const space of ['\u00A0', '\u3000']) {
      const mixed = sanitizeDisplayText(`P${space}\u0430y`);
      expect(mixed).toMatchObject({ ok: true, mixedScript: true, replaced: 1 });
      if (mixed.ok) expect(mixed.text.startsWith('⚠')).toBe(true);
    }
    expect(sanitizeDisplayText('\u8ACB\u6C42\u66F8\u3000\u30C6\u30B9\u30C8')).toMatchObject({
      ok: true,
      mixedScript: false,
      replaced: 0,
    });
  });
});
