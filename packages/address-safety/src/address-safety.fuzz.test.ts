import { createHash } from 'node:crypto';
import { getAddress, type Address } from 'viem';
import { describe, expect, it } from 'vitest';
import {
  AddressSafetyError,
  MIXED_SCRIPT_MARKER,
  classifyDestination,
  findLookalikes,
  fingerprint,
  isReason,
  lookalikeScore,
  metaAddressFingerprint,
  parseStrictAddress,
  parseTokenAddress,
  payeeTrust,
  sanitizeDisplayText,
  NATIVE_TOKEN_PLACEHOLDER,
  type DestinationContext,
  type InvoiceTrustInput,
  type PinnedSellers,
  type ReasonCode,
  type SanitizePolicy,
} from './index.js';

export const FUZZ_SEED = 20_261_209;

function makeRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function randInt(rng: () => number, maxExclusive: number): number {
  return Math.floor(rng() * maxExclusive);
}

function pick<T>(rng: () => number, items: readonly T[]): T {
  if (items.length === 0) throw new Error('empty pick pool');
  return items[randInt(rng, items.length)] as T;
}

const VALID_REASONS = new Set<ReasonCode>([
  'not_a_string',
  'bad_length',
  'bad_format',
  'bad_checksum',
  'all_uppercase',
  'too_long',
  'bidi_control',
  'default_ignorable',
  'private_use',
  'noncharacter',
  'excessive_marks',
  'tag_character',
  'control_character',
  'unpaired_surrogate',
  'native_placeholder',
  'zero_address',
]);

const HEX_CHARS = '0123456789abcdef';
const LATIN_POOL = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789.,-_/#';
const CYRILLIC_LOOKALIKES = ['\u0430', '\u0435', '\u043E', '\u0440', '\u0441', '\u0445', '\u0410', '\u041E'];
const GREEK_LOOKALIKES = ['\u03B1', '\u03BF', '\u03C1', '\u0391', '\u039F'];
const COMBINING_MARKS = ['\u0300', '\u0301', '\u0302', '\u0308', '\u0327'];
const COMPAT_CHARS = ['\u00B5', '\u212A', '\u212B', '\uFB01', '\u2122', '\u2116', '\u00B2'];
const BIDI_CHARS = ['\u202E', '\u202D', '\u202A', '\u202B', '\u202C', '\u2066', '\u2067', '\u2068', '\u2069', '\u200E', '\u200F', '\u061C'];
const IGNORABLE_NON_ZWJ = ['\u200B', '\u200C', '\u00AD', '\u2060', '\uFEFF', '\u180E', '\uFFF9', '\uFFFA', '\uFFFB', '\u0600', '\u06DD', '\u{13430}'];
const CONTROL_CHARS = ['\u0000', '\u0007', '\u000A', '\u000D', '\u001B', '\u007F', '\u0085', '\u009F', '\u2028', '\u2029'];
const TAG_CHARS = ['\u{E0001}', '\u{E0041}', '\u{E007F}'];
const PRIVATE_CHARS = ['\uE000', '\uF8FF', '\u{F0000}'];
const LONE_SURROGATES = ['\uD800', '\uDBFF', '\uDC00', '\uDFFF'];
const ASTRAL_EMOJI = ['\u{1F600}', '\u{1F680}', '\u{1F468}', '\u{1F469}', '\u{1F3F3}'];

const FORBIDDEN_OUTPUT_RE = /[\p{Bidi_Control}\p{Co}\p{Cc}\p{Cs}\u2028\u2029\u{E0000}-\u{E007F}]/u;
const FORMAT_OR_IGNORABLE_RE = /[\p{Default_Ignorable_Code_Point}\p{Cf}]/u;

function randomHex40(rng: () => number): string {
  let out = '';
  for (let i = 0; i < 40; i++) out += HEX_CHARS[randInt(rng, 16)]!;
  return out;
}

function randomLowerAddress(rng: () => number): Address {
  return `0x${randomHex40(rng)}`;
}

function randomChecksummedAddress(rng: () => number): Address {
  return getAddress(`0x${randomHex40(rng)}`);
}

function makeLookalikePair(rng: () => number, base: Address, prefix: number, suffix: number): Address {
  const h = base.slice(2).toLowerCase();
  const chars = h.split('');
  const mutCount = 1 + randInt(rng, Math.max(1, 40 - prefix - suffix));
  for (let k = 0; k < mutCount; k++) {
    const idx = prefix + randInt(rng, 40 - prefix - suffix);
    const cur = chars[idx]!;
    chars[idx] = cur === '0' ? '1' : '0';
  }
  if (chars.join('') === h) {
    const idx = prefix;
    chars[idx] = h[idx] === 'a' ? 'b' : 'a';
  }
  return `0x${chars.join('')}`;
}

function nodeSha256Prefix(meta: string): string {
  const hex = createHash('sha256').update(Buffer.from(meta, 'utf8')).digest('hex').slice(0, 20);
  return `${hex.slice(0, 4)}-${hex.slice(4, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}`;
}

describe(`@ghostpay/address-safety deterministic fuzz suite (seed=${FUZZ_SEED}, 12,000 cases)`, () => {
  it('fuzzes sanitizeDisplayText across 4,000 seeded Unicode, bidi, combining, NFC/NFKC, and oversized inputs', () => {
    const rng = makeRng(FUZZ_SEED + 1);
    const CASES = 4_000;
    const t0 = performance.now();

    for (let i = 0; i < CASES; i++) {
      const ctx = `seed=${FUZZ_SEED} sanitizeDisplayText case=${i}`;
      const policyRoll = randInt(rng, 4);
      const policy: SanitizePolicy | undefined =
        policyRoll === 0
          ? undefined
          : policyRoll === 1
            ? { allowZwjEmoji: false }
            : policyRoll === 2
              ? { allowZwjEmoji: true }
              : (null as unknown as SanitizePolicy);
      const allowZwj = policy?.allowZwjEmoji === true;

      let input: unknown;
      let expectedHostile = false;
      let expectedNonZwjAllowed = false;

      const mode = randInt(rng, 10);
      if (mode === 0) {
        input = pick(rng, [null, undefined, 42, {}, []]);
      } else if (mode === 1) {
        input = (randInt(rng, 2) === 0 ? 'a' : '\u0F73').repeat(4097 + randInt(rng, 200));
      } else if (mode === 2) {
        // Explicit hostile injection into an otherwise clean token
        const hostiles = [...BIDI_CHARS, ...IGNORABLE_NON_ZWJ, ...CONTROL_CHARS, ...TAG_CHARS, ...PRIVATE_CHARS, ...LONE_SURROGATES];
        const bad = pick(rng, hostiles);
        input = `pay${bad}pal`;
        expectedHostile = true;
      } else if (mode === 3) {
        // Emoji ZWJ / VS16 sequence vs malformed ZWJ / VS16
        if (randInt(rng, 2) === 0) {
          input = `\u{1F468}\u200D\u{1F469}\uFE0F test ${i}`;
          expectedNonZwjAllowed = true;
        } else {
          input = pick(rng, ['\uFE0F', ' \uFE0F', 'a\u200D\u200Db', '\u200Dx', 'x\u200D', 'a\u200D\uFE0F']);
          expectedHostile = true;
        }
      } else {
        const wordCount = 1 + randInt(rng, 6);
        const words: string[] = [];
        for (let w = 0; w < wordCount; w++) {
          const len = 1 + randInt(rng, 10);
          let word = '';
          for (let c = 0; c < len; c++) {
            const roll = randInt(rng, 100);
            if (roll < 62) word += LATIN_POOL[randInt(rng, LATIN_POOL.length)]!;
            else if (roll < 72) word += pick(rng, CYRILLIC_LOOKALIKES);
            else if (roll < 78) word += pick(rng, GREEK_LOOKALIKES);
            else if (roll < 86) word += pick(rng, COMBINING_MARKS);
            else if (roll < 92) word += pick(rng, COMPAT_CHARS);
            else if (roll < 97) word += pick(rng, ASTRAL_EMOJI);
            else {
              word += pick(rng, [...BIDI_CHARS, ...IGNORABLE_NON_ZWJ, ...CONTROL_CHARS, ...LONE_SURROGATES]);
              expectedHostile = true;
            }
          }
          words.push(word);
        }
        input = words.join(randInt(rng, 3) === 0 ? '\u00A0' : ' ');
      }

      const res = sanitizeDisplayText(input as string, policy);
      if (isReason(res)) {
        expect(res.ok, ctx).toBe(false);
        expect(VALID_REASONS.has(res.reason), ctx).toBe(true);
        if (typeof input !== 'string') expect(res.reason, ctx).toBe('not_a_string');
      } else {
        expect(expectedHostile, ctx).toBe(false);
        if (expectedNonZwjAllowed) expect(allowZwj, ctx).toBe(true);
        expect(res.ok, ctx).toBe(true);
        expect(res.text, ctx).toBe(res.text.normalize('NFC'));
        expect(res.mixedScript, ctx).toBe(res.replaced > 0);
        expect(FORBIDDEN_OUTPUT_RE.test(res.text), ctx).toBe(false);
        for (const ch of res.text) {
          if (FORMAT_OR_IGNORABLE_RE.test(ch)) {
            expect(allowZwj && (ch === '\u200D' || ch === '\uFE0F'), ctx).toBe(true);
          }
        }
        const markerMatches = res.text.match(new RegExp(MIXED_SCRIPT_MARKER, 'gu'))?.length ?? 0;
        expect(markerMatches, ctx).toBeGreaterThanOrEqual(res.replaced);
      }
    }

    expect(performance.now() - t0).toBeLessThan(5_000);
  });

  it('fuzzes parseStrictAddress, parseTokenAddress, and fingerprint across 3,000 seeded inputs', () => {
    const rng = makeRng(FUZZ_SEED + 2);
    const CASES = 3_000;

    for (let i = 0; i < CASES; i++) {
      const ctx = `seed=${FUZZ_SEED} address-parse case=${i}`;
      const base = randomChecksummedAddress(rng);
      const mode = randInt(rng, 9);
      let candidate: unknown;

      if (mode === 0) candidate = base;
      else if (mode === 1) candidate = base.toLowerCase();
      else if (mode === 2) candidate = `0x${base.slice(2).toUpperCase()}`;
      else if (mode === 3) {
        // Flip an alpha hex letter's case to corrupt EIP-55 checksum
        const chars = base.split('');
        const alphaIndices: number[] = [];
        for (let p = 2; p < chars.length; p++) {
          if (/[a-fA-F]/.test(chars[p]!)) alphaIndices.push(p);
        }
        if (alphaIndices.length > 0) {
          const pos = pick(rng, alphaIndices);
          const ch = chars[pos]!;
          chars[pos] = ch === ch.toLowerCase() ? ch.toUpperCase() : ch.toLowerCase();
        }
        candidate = chars.join('');
      } else if (mode === 4) {
        candidate = randInt(rng, 2) === 0 ? NATIVE_TOKEN_PLACEHOLDER : NATIVE_TOKEN_PLACEHOLDER.toLowerCase();
      } else if (mode === 5) {
        candidate = `0x${'0'.repeat(40)}`;
      } else if (mode === 6) {
        candidate = pick(rng, [`0X${base.slice(2)}`, ` ${base}`, `${base}\n`, base.slice(0, 41), `${base}0`, `0x${'z'.repeat(40)}`, `0x${'a'.repeat(5000)}`]);
      } else if (mode === 7) {
        candidate = { toString: () => base };
      } else {
        candidate = pick(rng, [null, undefined, 123, '']);
      }

      const strict = parseStrictAddress(candidate as string);
      if (isReason(strict)) {
        expect(VALID_REASONS.has(strict.reason), ctx).toBe(true);
      } else {
        expect(typeof candidate, ctx).toBe('string');
        expect(strict, ctx).toBe(getAddress(candidate as string));
        if (/[a-fA-F]/.test((candidate as string).slice(2))) {
          expect((candidate as string).slice(2), ctx).not.toBe((candidate as string).slice(2).toUpperCase());
        }
        const fp = fingerprint(strict);
        expect(fp, ctx).toMatch(/^0x([0-9a-fA-F]{4} ){9}[0-9a-fA-F]{4}$/);
        expect(fp.replaceAll(' ', ''), ctx).toBe(strict);
      }

      const tok = parseTokenAddress(candidate as string);
      if (isReason(tok)) {
        expect(VALID_REASONS.has(tok.reason), ctx).toBe(true);
      } else {
        expect(tok, ctx).toBe(strict);
        expect(tok.toLowerCase(), ctx).not.toBe(NATIVE_TOKEN_PLACEHOLDER.toLowerCase());
        expect(tok, ctx).not.toBe(`0x${'0'.repeat(40)}`);
      }

      if (mode === 6 || mode === 7 || mode === 8) {
        expect(() => fingerprint(candidate as Address), ctx).toThrow(AddressSafetyError);
      }
    }
  });

  it('fuzzes lookalikeScore, findLookalikes, and classifyDestination across 3,000 seeded pairs and contexts', () => {
    const rng = makeRng(FUZZ_SEED + 3);
    const CASES = 3_000;

    for (let i = 0; i < CASES; i++) {
      const ctxLabel = `seed=${FUZZ_SEED} lookalike-classify case=${i}`;
      const savedAddr = i % 20 === 0 ? randomChecksummedAddress(rng) : randomLowerAddress(rng);
      const stealthAddr = randomLowerAddress(rng);
      const feeAddr = randomLowerAddress(rng);
      const recentAddr = randomLowerAddress(rng);

      const prefix = 4 + randInt(rng, 5);
      const suffix = 4 + randInt(rng, 5);
      const nearSaved = makeLookalikePair(rng, savedAddr, prefix, suffix);
      const nearStealth = makeLookalikePair(rng, stealthAddr, prefix, suffix);
      const nearFee = makeLookalikePair(rng, feeAddr, prefix, suffix);
      const nearRecent = makeLookalikePair(rng, recentAddr, prefix, suffix);

      // Symmetry & reflexivity invariants
      const sc1 = lookalikeScore(savedAddr, nearSaved);
      const sc2 = lookalikeScore(nearSaved, savedAddr);
      expect(sc1, ctxLabel).toEqual(sc2);
      expect(sc1.prefix, ctxLabel).toBeGreaterThanOrEqual(prefix);
      expect(sc1.suffix, ctxLabel).toBeGreaterThanOrEqual(suffix);
      expect(sc1.hamming, ctxLabel).toBeGreaterThan(0);

      expect(findLookalikes(savedAddr, [savedAddr, savedAddr.toLowerCase() as Address]), ctxLabel).toEqual([]);
      expect(findLookalikes(nearSaved, [savedAddr], { prefix, suffix }), ctxLabel).toEqual([savedAddr]);

      const ctx: DestinationContext = {
        saved: [savedAddr],
        ownStealth: [stealthAddr],
        feeRecipients: [feeAddr],
        recentCounterparties: [recentAddr],
      };

      expect(classifyDestination(savedAddr.toLowerCase() as Address, ctx), ctxLabel).toBe('saved');
      if (stealthAddr.toLowerCase() !== savedAddr.toLowerCase()) {
        expect(classifyDestination(stealthAddr, ctx), ctxLabel).toBe('own_stealth');
      }
      if (feeAddr.toLowerCase() !== savedAddr.toLowerCase() && feeAddr.toLowerCase() !== stealthAddr.toLowerCase()) {
        expect(classifyDestination(feeAddr, ctx), ctxLabel).toBe('fee_recipient');
      }

      const probe = pick(rng, [nearSaved, nearStealth, nearFee, nearRecent]);
      const probeNib = probe.toLowerCase();
      if (
        probeNib !== savedAddr.toLowerCase() &&
        probeNib !== stealthAddr.toLowerCase() &&
        probeNib !== feeAddr.toLowerCase()
      ) {
        expect(classifyDestination(probe, ctx), ctxLabel).toBe('lookalike_of_saved');
      }

      // Exact recentCounterparties match (when unrelated to others) remains 'new'
      const scRecentSaved = lookalikeScore(recentAddr, savedAddr);
      const scRecentStealth = lookalikeScore(recentAddr, stealthAddr);
      const scRecentFee = lookalikeScore(recentAddr, feeAddr);
      const recentIsDistinct =
        recentAddr.toLowerCase() !== savedAddr.toLowerCase() &&
        recentAddr !== stealthAddr &&
        recentAddr !== feeAddr &&
        !(scRecentSaved.prefix >= 4 && scRecentSaved.suffix >= 4) &&
        !(scRecentStealth.prefix >= 4 && scRecentStealth.suffix >= 4) &&
        !(scRecentFee.prefix >= 4 && scRecentFee.suffix >= 4);
      if (recentIsDistinct) {
        expect(classifyDestination(recentAddr, ctx), ctxLabel).toBe('new');
      }

      // Malformed boundary probes
      if (i % 10 === 0) {
        const bad = pick(rng, ['', '0x123', `0x${'g'.repeat(40)}`, { toString: () => savedAddr }]) as Address;
        expect(() => findLookalikes(bad, []), ctxLabel).toThrow(AddressSafetyError);
        expect(() => classifyDestination(bad, { saved: [], ownStealth: [], feeRecipients: [] }), ctxLabel).toThrow(AddressSafetyError);
      }
    }
  });

  it('fuzzes metaAddressFingerprint and payeeTrust across 2,000 seeded inputs', () => {
    const rng = makeRng(FUZZ_SEED + 4);
    const CASES = 2_000;

    for (let i = 0; i < CASES; i++) {
      const ctxLabel = `seed=${FUZZ_SEED} meta-payee case=${i}`;
      const metaMode = randInt(rng, 5);
      if (metaMode < 3) {
        const len = 1 + randInt(rng, 128);
        let meta = '';
        for (let k = 0; k < len; k++) {
          const r = randInt(rng, 10);
          if (r < 7) meta += LATIN_POOL[randInt(rng, LATIN_POOL.length)]!;
          else if (r < 9) meta += pick(rng, ['\u00e9', 'e\u0301', '\u6771', '\uFFFD']);
          else meta += pick(rng, ASTRAL_EMOJI);
        }
        expect(metaAddressFingerprint(meta), ctxLabel).toBe(nodeSha256Prefix(meta));
      } else {
        const badMeta = pick(rng, ['', 'x'.repeat(4097), `abc${pick(rng, LONE_SURROGATES)}xyz`, null, 123]) as string;
        expect(() => metaAddressFingerprint(badMeta), ctxLabel).toThrow(AddressSafetyError);
      }

      // payeeTrust invariants
      const keyBase = `02${randomHex40(rng)}${randomHex40(rng).slice(0, 24)}`;
      const keyMixed = keyBase
        .split('')
        .map((ch) => (randInt(rng, 2) === 0 ? ch.toUpperCase() : ch.toLowerCase()))
        .join('');
      const sigRoll = randInt(rng, 5);
      const signatureValid = sigRoll < 3 ? true : sigRoll === 3 ? false : (pick(rng, ['false', 1, null]) as unknown as boolean);
      const signer =
        randInt(rng, 4) === 0
          ? pick(rng, ['', ' ', ` ${keyBase}`, `${keyBase}\n`, `${keyBase}\u202E`, '\u212A1', 'x'.repeat(4097), null as unknown as string])
          : keyMixed;
      const includePin = randInt(rng, 2) === 0;
      const pinList = includePin ? [keyBase.toLowerCase(), '02ff'] : ['02aa', '02bb'];
      const pinned: PinnedSellers = randInt(rng, 2) === 0 ? pinList : new Set(pinList);

      const inv = (randInt(rng, 20) === 0 ? null : { signatureValid, signer }) as InvoiceTrustInput;
      const trust = payeeTrust(inv, pinned);
      const validSigner = typeof signer === 'string' && /^[\x21-\x7e]{1,4096}$/.test(signer);
      if (inv === null || signatureValid !== true || !validSigner) {
        expect(trust, ctxLabel).toBe('invalid');
      } else {
        expect(trust, ctxLabel).toBe(includePin ? 'pinned' : 'unpinned_valid_signature');
      }
    }
  });
});
