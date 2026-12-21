import { describe, expect, it } from 'vitest';
import type { Address } from 'viem';
import {
  AddressSafetyError,
  MAX_ADDRESS_LIST,
  MAX_PINNED_SELLERS,
  classifyDestination,
  findLookalikes,
  isReason,
  payeeTrust,
  sanitizeDisplayText,
} from './index.js';

const SEED = 20_261_221;

function makeRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

const MARK_CLASS = /[\p{Mn}\p{Me}]/u;
const NONCHAR = /\p{Noncharacter_Code_Point}/u;
const SAFE_BASE = ['a', 'Z', '7', ' ', '-', 'é', 'я', 'α', '漢'];
const MARKS = ['\u0300', '\u0301', '\u0323', '\u064E', '\u20E3', '\uFE0F'];
const NONCHARS = ['\uFFFE', '\uFFFF', '\uFDD0', '\uFDEF', '\u{1FFFE}', '\u{10FFFF}'];
const HOSTILE = ['\u202E', '\u200B', '\u2800', '\u00AD', '\uE000', '\n', '\uD800', ...NONCHARS];

/** Longest run of nonspacing/enclosing marks, with ZWJ transparent, as an independent oracle. */
function longestMarkRun(s: string): number {
  let run = 0;
  let best = 0;
  for (const ch of s) {
    if (MARK_CLASS.test(ch)) best = Math.max(best, ++run);
    else if (ch !== '\u200D') run = 0;
  }
  return best;
}

function addr(i: number): Address {
  return `0x${i.toString(16).padStart(40, '0')}`;
}

describe('address-safety hardening fuzz (seed 20261221, 10,000 cases)', () => {
  it('sanitizeDisplayText: 6,000 cases never throw and agree with the mark-run and noncharacter oracles', () => {
    const rng = makeRng(SEED);
    const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rng() * xs.length)]!;
    const refused = new Map<string, number>();
    let accepted = 0;
    for (let i = 0; i < 6000; i++) {
      const ctx = `seed=${SEED} case=${i}`;
      const clean = rng() < 0.6;
      const len = 1 + Math.floor(rng() * 40);
      let s = '';
      for (let c = 0; c < len; c++) {
        const roll = rng();
        if (roll < 0.35) s += pick(SAFE_BASE);
        else if (roll < 0.9) s += pick(MARKS);
        else s += clean ? pick(SAFE_BASE) : pick(HOSTILE);
      }
      const res = sanitizeDisplayText(s, { allowZwjEmoji: rng() < 0.5 });
      if (isReason(res)) {
        refused.set(res.reason, (refused.get(res.reason) ?? 0) + 1);
        continue;
      }
      accepted++;
      expect(longestMarkRun(s), ctx).toBeLessThanOrEqual(4);
      expect(NONCHAR.test(res.text), ctx).toBe(false);
      expect(res.text.includes('\u2800'), ctx).toBe(false);
    }
    // Both branches must run, or the invariants above would pass on an empty set.
    expect(accepted).toBeGreaterThan(500);
    for (const reason of ['excessive_marks', 'noncharacter', 'default_ignorable']) {
      expect(refused.get(reason) ?? 0, reason).toBeGreaterThan(50);
    }
  });

  it('sanitizeDisplayText: mark-only inputs are refused exactly when a run exceeds four', () => {
    const rng = makeRng(SEED + 1);
    let refusedCount = 0;
    let acceptedCount = 0;
    for (let i = 0; i < 2000; i++) {
      let s = 'a';
      const parts = 1 + Math.floor(rng() * 6);
      for (let p = 0; p < parts; p++) {
        s += MARKS[Math.floor(rng() * 4)]!.repeat(Math.floor(rng() * 7));
        s += rng() < 0.5 ? 'b' : 'c';
      }
      const res = sanitizeDisplayText(s);
      const tooMany = longestMarkRun(s) > 4;
      if (tooMany) {
        refusedCount++;
        expect(res, `case=${i}`).toEqual({ ok: false, reason: 'excessive_marks' });
      } else {
        acceptedCount++;
        expect(isReason(res), `case=${i}`).toBe(false);
      }
    }
    expect(refusedCount).toBeGreaterThan(200);
    expect(acceptedCount).toBeGreaterThan(200);
  });

  it('list checks: 1,000 cases throw exactly when a list exceeds MAX_ADDRESS_LIST', () => {
    const rng = makeRng(SEED + 2);
    for (let i = 0; i < 1000; i++) {
      const size = rng() < 0.2 ? MAX_ADDRESS_LIST - 1 + Math.floor(rng() * 3) : Math.floor(rng() * 60);
      const list = Array.from({ length: size }, (_, k) => addr(k + 1));
      const over = size > MAX_ADDRESS_LIST;
      const run = (): unknown => findLookalikes(addr(0xabcdef), list);
      if (over) expect(run, `size=${size}`).toThrow(AddressSafetyError);
      else expect(run(), `size=${size}`).toEqual([]);
      const classify = (): unknown =>
        classifyDestination(addr(0xabcdef), { saved: list, ownStealth: [addr(1)], feeRecipients: [addr(2)] });
      if (over) expect(classify, `size=${size}`).toThrow(AddressSafetyError);
      else expect(classify(), `size=${size}`).toBe('new');
    }
  });

  it('payeeTrust: 1,000 cases stop at MAX_PINNED_SELLERS or answer from the entries seen', () => {
    const rng = makeRng(SEED + 3);
    for (let i = 0; i < 1000; i++) {
      const size = rng() < 0.2 ? MAX_PINNED_SELLERS - 1 + Math.floor(rng() * 3) : Math.floor(rng() * 40);
      const keys = Array.from({ length: size }, (_, k) => `key${k}`);
      const hit = size > 0 && rng() < 0.5 ? Math.floor(rng() * size) : -1;
      const signer = hit >= 0 ? `KEY${hit}` : 'unknown-signer';
      const call = (): unknown => payeeTrust({ signatureValid: true, signer }, new Set(keys));
      if (hit >= 0 && hit < MAX_PINNED_SELLERS) expect(call(), `size=${size}`).toBe('pinned');
      else if (size > MAX_PINNED_SELLERS) expect(call, `size=${size}`).toThrow(AddressSafetyError);
      else expect(call(), `size=${size}`).toBe('unpinned_valid_signature');
    }
  });
});
