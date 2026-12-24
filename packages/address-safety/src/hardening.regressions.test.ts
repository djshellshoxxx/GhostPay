import { describe, expect, it } from 'vitest';
import {
  AddressSafetyError,
  MAX_ADDRESS_LIST,
  MAX_PINNED_SELLERS,
  classifyDestination,
  findLookalikes,
  payeeTrust,
  reject,
  sanitizeDisplayText,
} from './index.js';
import type { Address } from 'viem';
import type { PinnedSellers } from './index.js';

const A = '0x1111111111111111111111111111111111111111' as Address;
const B = '0x2222222222222222222222222222222222222222' as Address;
const cp = (n: number): string => String.fromCodePoint(n);

function addr(i: number): Address {
  return `0x${i.toString(16).padStart(40, '0')}`;
}

describe('collection bounds (unbounded caller-controlled work)', () => {
  it('findLookalikes refuses a list over MAX_ADDRESS_LIST before scanning it', () => {
    const known = Array.from({ length: MAX_ADDRESS_LIST + 1 }, (_, i) => addr(i + 1));
    expect(() => findLookalikes(B, known)).toThrow(AddressSafetyError);
  });

  it('findLookalikes accepts a list of exactly MAX_ADDRESS_LIST', () => {
    const known = Array.from({ length: MAX_ADDRESS_LIST }, (_, i) => addr(i + 1));
    expect(findLookalikes(B, known)).toEqual([]);
  });

  it('findLookalikes reads the length once, so a growing array-like cannot extend the scan', () => {
    let lengthReads = 0;
    const known = new Proxy([A, A, A], {
      get(target, prop, receiver) {
        if (prop === 'length') lengthReads++;
        return Reflect.get(target, prop, receiver) as unknown;
      },
    });
    findLookalikes(B, known);
    expect(lengthReads).toBe(1);
  });

  it('findLookalikes refuses a huge array-like without iterating it', () => {
    let indexReads = 0;
    const isIndex = (prop: string | symbol): boolean => typeof prop === 'string' && /^\d+$/.test(prop);
    const huge = new Proxy([] as Address[], {
      get(target, prop, receiver) {
        if (prop === 'length') return MAX_ADDRESS_LIST * 5;
        if (isIndex(prop)) {
          indexReads++;
          return A;
        }
        return Reflect.get(target, prop, receiver) as unknown;
      },
      getOwnPropertyDescriptor(target, prop) {
        if (isIndex(prop)) return { value: A, enumerable: true, configurable: true, writable: true };
        return Reflect.getOwnPropertyDescriptor(target, prop);
      },
    });
    expect(() => findLookalikes(B, huge)).toThrow(AddressSafetyError);
    expect(indexReads).toBe(0);
  });

  it.each([
    ['a throwing length getter', (): unknown => { throw new Error('boom'); }],
    ['a non-numeric length', (): unknown => 'many'],
    ['a fractional length', (): unknown => 1.5],
    ['a negative length', (): unknown => -1],
  ])('findLookalikes refuses %s', (_name, length) => {
    const known = new Proxy([A], {
      get(target, prop, receiver) {
        if (prop === 'length') return length();
        return Reflect.get(target, prop, receiver) as unknown;
      },
    });
    expect(() => findLookalikes(B, known)).toThrow(AddressSafetyError);
  });

  it.each(['saved', 'ownStealth', 'feeRecipients', 'recentCounterparties'] as const)(
    'classifyDestination refuses an oversized %s list',
    (field) => {
      const ctx = { saved: [A], ownStealth: [A], feeRecipients: [A], recentCounterparties: [A] };
      ctx[field] = Array.from({ length: MAX_ADDRESS_LIST + 1 }, (_, i) => addr(i + 1));
      expect(() => classifyDestination(B, ctx)).toThrow(AddressSafetyError);
    },
  );

  it('classifyDestination reads each list length once', () => {
    let lengthReads = 0;
    const saved = new Proxy([A, A], {
      get(target, prop, receiver) {
        if (prop === 'length') lengthReads++;
        return Reflect.get(target, prop, receiver) as unknown;
      },
    });
    classifyDestination(B, { saved, ownStealth: [A], feeRecipients: [A] });
    expect(lengthReads).toBe(1);
  });

  it('payeeTrust stops scanning an oversized pinned collection and throws', () => {
    let yielded = 0;
    const pinned = {
      has: () => false,
      *[Symbol.iterator](): Generator<string> {
        for (let i = 0; i < MAX_PINNED_SELLERS * 2; i++) {
          yielded++;
          yield `key${i}`;
        }
      },
    };
    expect(() => payeeTrust({ signatureValid: true, signer: '0xabc' }, pinned as unknown as PinnedSellers)).toThrow(
      AddressSafetyError,
    );
    expect(yielded).toBeLessThanOrEqual(MAX_PINNED_SELLERS + 1);
  });

  it('payeeTrust still finds a match inside the bound', () => {
    const pinned = new Set(Array.from({ length: MAX_PINNED_SELLERS }, (_, i) => `key${i}`));
    expect(payeeTrust({ signatureValid: true, signer: `KEY${MAX_PINNED_SELLERS - 1}` }, pinned)).toBe('pinned');
  });
});

describe('sanitizeDisplayText blank, noncharacter and stacked-mark hardening', () => {
  it.each([
    ['U+FFFE', 0xfffe],
    ['U+FFFF', 0xffff],
    ['U+FDD0', 0xfdd0],
    ['U+FDEF', 0xfdef],
    ['U+1FFFE', 0x1fffe],
    ['U+10FFFF', 0x10ffff],
  ])('rejects the noncharacter %s', (_name, code) => {
    expect(sanitizeDisplayText(`a${cp(code)}b`)).toEqual(reject('noncharacter'));
  });

  it('rejects the blank Braille pattern U+2800 but keeps visible Braille dots', () => {
    expect(sanitizeDisplayText(`a${cp(0x2800)}b`)).toEqual(reject('default_ignorable'));
    expect(sanitizeDisplayText(`a${cp(0x2801)}b`)).toMatchObject({ ok: true });
  });

  it('rejects five stacked combining marks and accepts four', () => {
    const mark = cp(0x300);
    expect(sanitizeDisplayText(`a${mark.repeat(5)}`)).toEqual(reject('excessive_marks'));
    expect(sanitizeDisplayText(`a${mark.repeat(4)}`)).toMatchObject({ ok: true });
  });

  it('resets the mark run on the next base character', () => {
    const mark = cp(0x300);
    expect(sanitizeDisplayText(`a${mark.repeat(4)}b${mark.repeat(4)}`)).toMatchObject({ ok: true });
  });

  it('counts a mark run that spans an allowed joiner', () => {
    const mark = cp(0x300);
    const text = `a${mark.repeat(3)}${cp(0x200d)}${mark.repeat(3)}`;
    expect(sanitizeDisplayText(text, { allowZwjEmoji: true })).toEqual(reject('excessive_marks'));
  });

  it('counts the run on the original text, not on the NFC form', () => {
    const decomposed = `e${cp(0x323)}${cp(0x302)}${cp(0x301)}${cp(0x300)}${cp(0x303)}`;
    expect(sanitizeDisplayText(decomposed)).toEqual(reject('excessive_marks'));
  });

  it('accepts realistic stacked marks: decomposed Vietnamese, Arabic, emoji keycap', () => {
    expect(sanitizeDisplayText(`Vie${cp(0x323)}${cp(0x302)}t`)).toMatchObject({ ok: true });
    expect(sanitizeDisplayText(`${cp(0x628)}${cp(0x64e)}${cp(0x651)}`)).toMatchObject({ ok: true });
    expect(sanitizeDisplayText(`1${cp(0xfe0f)}${cp(0x20e3)}`, { allowZwjEmoji: true })).toMatchObject({ ok: true });
  });

  it('does not count spacing combining marks (Mc) as stacked marks', () => {
    expect(sanitizeDisplayText(`${cp(0x915)}${cp(0x93e).repeat(6)}`)).toMatchObject({ ok: true });
  });

  it('still reports the earlier, more specific rejection first', () => {
    expect(sanitizeDisplayText(`a${cp(0x202e)}${cp(0x300).repeat(9)}`)).toEqual(reject('bidi_control'));
  });
});
