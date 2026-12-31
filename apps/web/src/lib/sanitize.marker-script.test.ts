import { describe, expect, it } from 'vitest';
import { sanitizeDisplayText } from './sanitize';

describe('generated Unicode markers and mixed-script notices', () => {
  it.each([
    ['αβ\u200Bγ', 'αβ⟨U+200B⟩γ'],
    ['Привет\u202E', 'Привет⟨U+202E⟩'],
    ['\u200Bαβ', '⟨U+200B⟩αβ'],
    ['α\uE000β', 'α⟨U+E000⟩β'],
    ['abc\u2028αβ', 'abc⟨U+2028⟩αβ'],
    ['pay\u200Bevil', 'pay⟨U+200B⟩evil'],
  ])('does not count generated marker letters as input letters (%s)', (input, text) => {
    expect(sanitizeDisplayText(input)).toEqual({ text, replaced: 1, mixedScript: false });
  });

  it('still reports genuinely mixed words even with an invisible character', () => {
    expect(sanitizeDisplayText('p\u200Bаypal')).toEqual({
      text: 'p⟨U+200B⟩аypal',
      replaced: 1,
      mixedScript: true,
    });
    expect(sanitizeDisplayText('pаypal').mixedScript).toBe(true);
    expect(sanitizeDisplayText('pay\uFEFFра')).toEqual({
      text: 'pay⟨U+FEFF⟩ра',
      replaced: 1,
      mixedScript: true,
    });
    expect(sanitizeDisplayText('p\u00A0аypal').mixedScript).toBe(true);
    expect(sanitizeDisplayText('p\u200Aаypal').mixedScript).toBe(true);
    expect(sanitizeDisplayText('p\u2028аypal').mixedScript).toBe(true);
  });

  it.each([
    ['U+FEFF', '\uFEFF'],
    ['U+200B', '\u200B'],
    ['U+200A', '\u200A'],
    ['U+2009', '\u2009'],
    ['U+202F', '\u202F'],
    ['U+205F', '\u205F'],
    ['U+3164', '\u3164'],
  ])('an unseen or very narrow %s cannot split a spoofed word into two single-script halves', (_code, ch) => {
    expect(sanitizeDisplayText(`pay\u0440\u0430`).mixedScript).toBe(true);
    expect(sanitizeDisplayText(`pay${ch}\u0440\u0430`).mixedScript).toBe(true);
  });

  it.each([
    ['a no-break space', '\u0432\u00A0Web3'],
    ['an ideographic space', 'Tokyo\u3000\u041C\u043E\u0441\u043A\u0432\u0430'],
    ['a line separator', 'pay\u2028\u0440\u0430'],
    ['a paragraph separator', 'pay\u2029\u0440\u0430'],
  ])('keeps words apart at %s', (_name, input) => {
    expect(sanitizeDisplayText(input).mixedScript).toBe(false);
  });

  it('preserves ordinary and separate-script words', () => {
    expect(sanitizeDisplayText('Привет world')).toEqual({
      text: 'Привет world',
      replaced: 0,
      mixedScript: false,
    });
    expect(sanitizeDisplayText('Café 日本語 😀')).toEqual({
      text: 'Café 日本語 😀',
      replaced: 0,
      mixedScript: false,
    });
  });

  it.each([
    ['Armenian', 'pay \u0585al now'],
    ['Cherokee', '\u13AAlice'],
    ['Coptic', '\u2C82ob'],
    ['Lisu', '\uA4EEmazon'],
    ['Canadian Syllabics', '\u1455ash'],
  ])('flags Latin mixed with %s via address-safety isMixedScriptToken', (_script, input) => {
    expect(sanitizeDisplayText(input)).toEqual({
      text: input,
      replaced: 0,
      mixedScript: true,
    });
  });

  it('keeps pure lookalike scripts and Latin beside CJK unmarked', () => {
    for (const input of ['Привет', 'αβγ', '\u0562\u0561\u0580\u0565\u0582', '\u0562\u0561\u0580\u0565\u0582 Pay \u5317\u4EAC', 'Pay\u5317\u4EAC']) {
      expect(sanitizeDisplayText(input)).toEqual({
        text: input,
        replaced: 0,
        mixedScript: false,
      });
    }
  });

  it.each([
    ['\uFFF9', 'U+FFF9'],
    ['\uFFFA', 'U+FFFA'],
    ['\uFFFB', 'U+FFFB'],
    ['\u0600', 'U+0600'],
    ['\u06DD', 'U+06DD'],
    ['\u{13430}', 'U+13430'],
    ['\uFE00', 'U+FE00'],
    ['\uFE0F', 'U+FE0F'],
    ['\u{E0100}', 'U+E0100'],
  ])('replaces format and variation-selector character %s with a visible marker', (ch, code) => {
    expect(sanitizeDisplayText(`a${ch}b`)).toEqual({
      text: `a⟨${code}⟩b`,
      replaced: 1,
      mixedScript: false,
    });
  });

  // A profile signed before the issue-time rule can still hold these, and they render as blank space or nothing.
  it.each([
    ['\u2800', 'U+2800'],
    ['\uFDD0', 'U+FDD0'],
    ['\uFFFE', 'U+FFFE'],
    ['\u{10FFFF}', 'U+10FFFF'],
  ])('replaces blank or noncharacter %s with a visible marker', (ch, code) => {
    expect(sanitizeDisplayText(`a${ch}b`)).toEqual({
      text: `a⟨${code}⟩b`,
      replaced: 1,
      mixedScript: false,
    });
    expect(sanitizeDisplayText(`pay${ch}\u0440\u0430`).mixedScript).toBe(true);
  });
});
