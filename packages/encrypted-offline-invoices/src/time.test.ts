import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { epochMsToLegacySeconds, legacySecondsToEpochMs, parseEpochMs } from './time.js';
import { MAX_EPOCH_MS } from './types.js';

describe('parseEpochMs', () => {
  it('accepts canonical values', () => {
    expect(parseEpochMs('0')).toEqual({ ok: true, value: 0 });
    expect(parseEpochMs('1800000000000')).toEqual({ ok: true, value: 1_800_000_000_000 });
    expect(parseEpochMs(String(MAX_EPOCH_MS))).toEqual({ ok: true, value: MAX_EPOCH_MS });
  });
  it('rejects non-canonical and non-string input with DRAFT_INVALID', () => {
    for (const v of [
      '',
      '01',
      '-1',
      '1.5',
      ' 1',
      '1 ',
      '1e3',
      '0x10',
      '+1',
      '1'.repeat(16),
      5,
      null,
      undefined,
      {},
      10n,
    ]) {
      expect(parseEpochMs(v)).toMatchObject({ ok: false, code: 'DRAFT_INVALID' });
    }
  });
  it('rejects above MAX_EPOCH_MS with EXPIRY_OUT_OF_RANGE', () => {
    expect(parseEpochMs(String(MAX_EPOCH_MS + 1))).toMatchObject({ ok: false, code: 'EXPIRY_OUT_OF_RANGE' });
    expect(parseEpochMs('999999999999999')).toMatchObject({ ok: false, code: 'EXPIRY_OUT_OF_RANGE' });
  });
});

describe('epochMsToLegacySeconds', () => {
  it('converts aligned values exactly', () => {
    expect(epochMsToLegacySeconds(0)).toEqual({ ok: true, value: 0 });
    expect(epochMsToLegacySeconds(MAX_EPOCH_MS)).toEqual({ ok: true, value: MAX_EPOCH_MS / 1000 });
  });
  it('refuses non-aligned values', () => {
    expect(epochMsToLegacySeconds(1500)).toMatchObject({ ok: false, code: 'EXPIRY_NOT_SECOND_ALIGNED' });
    expect(epochMsToLegacySeconds(MAX_EPOCH_MS - 1)).toMatchObject({
      ok: false,
      code: 'EXPIRY_NOT_SECOND_ALIGNED',
    });
  });
  it('refuses out-of-range and invalid numbers', () => {
    for (const v of [
      -1000,
      MAX_EPOCH_MS + 1000,
      MAX_EPOCH_MS + 1,
      1.5,
      NaN,
      Infinity,
      2 ** 53,
      '1000' as unknown as number,
    ]) {
      expect(epochMsToLegacySeconds(v)).toMatchObject({ ok: false, code: 'EXPIRY_OUT_OF_RANGE' });
    }
  });
  it('property: aligned round trip exact, non-aligned always refused', () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: MAX_EPOCH_MS / 1000 }), (s) => {
        const ms = s * 1000;
        const r = epochMsToLegacySeconds(ms);
        expect(r).toEqual({ ok: true, value: s });
        expect(legacySecondsToEpochMs(s)).toBe(String(ms));
        expect(parseEpochMs(legacySecondsToEpochMs(s))).toEqual({ ok: true, value: ms });
      }),
    );
    fc.assert(
      fc.property(fc.integer({ min: 0, max: MAX_EPOCH_MS }), (ms) => {
        fc.pre(ms % 1000 !== 0);
        expect(epochMsToLegacySeconds(ms)).toMatchObject({ ok: false, code: 'EXPIRY_NOT_SECOND_ALIGNED' });
      }),
    );
  });
});

describe('legacySecondsToEpochMs', () => {
  it('converts boundaries', () => {
    expect(legacySecondsToEpochMs(0)).toBe('0');
    expect(legacySecondsToEpochMs(MAX_EPOCH_MS / 1000)).toBe(String(MAX_EPOCH_MS));
  });
  it('throws RangeError out of range', () => {
    for (const v of [-1, MAX_EPOCH_MS / 1000 + 1, 1.5, NaN, 2 ** 53, '1' as unknown as number]) {
      expect(() => legacySecondsToEpochMs(v)).toThrow(RangeError);
    }
  });
});
