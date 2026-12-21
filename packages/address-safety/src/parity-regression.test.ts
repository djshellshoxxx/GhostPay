import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Address } from 'viem';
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
  nativeTokenLabel,
  parseStrictAddress,
  payeeTrust,
  reject,
  sanitizeDisplayText,
  type DestinationContext,
  type InvoiceTrustInput,
  type LookalikeOptions,
  type PinnedSellers,
  type SanitizePolicy,
} from './index.js';

const VECTORS: readonly Address[] = [
  '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed',
  '0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359',
  '0xdbF03B407c01E7cD3CBea99509d93f8DDDC8C6FB',
  '0xD1220A0cf47c7B9Be7A2E6BA89F429762e7b9aDb',
];
const SAVED = VECTORS[0]!;
const OTHER = VECTORS[1]!;
const STEALTH = VECTORS[2]!;
const FEE = VECTORS[3]!;

function makeLookalike(base: Address, n = 4): Address {
  const h = base.slice(2).toLowerCase();
  const mid = h.slice(n, 40 - n);
  const flipped = (mid[0] === 'a' ? 'b' : 'a') + mid.slice(1);
  const candidate = `0x${h.slice(0, n)}${flipped}${h.slice(40 - n)}`;
  const parsed = parseStrictAddress(candidate);
  if (isReason(parsed)) throw new Error(`unexpected ${parsed.reason}`);
  return parsed;
}

function nodeSha256Fingerprint(meta: string): string {
  const hex = createHash('sha256').update(Buffer.from(meta, 'utf8')).digest('hex').slice(0, 20);
  return `${hex.slice(0, 4)}-${hex.slice(4, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}`;
}

describe('browser parity', () => {
  it('contains zero node:* imports or Node-only runtime globals in production source', () => {
    const srcDir = fileURLToPath(new URL('.', import.meta.url));
    const files = readdirSync(srcDir).filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts') && !f.endsWith('.testutil.ts'));
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const code = readFileSync(join(srcDir, file), 'utf8');
      expect(code, file).not.toMatch(/['"]node:/);
      expect(code, file).not.toMatch(/\bBuffer\b/);
      expect(code, file).not.toMatch(/\bprocess\b/);
      expect(code, file).not.toMatch(/\brequire\s*\(/);
    }
  });

  it('tsconfig.build.json isolates production build from Node types', () => {
    const pkgRoot = fileURLToPath(new URL('..', import.meta.url));
    const buildCfg = JSON.parse(readFileSync(join(pkgRoot, 'tsconfig.build.json'), 'utf8')) as {
      compilerOptions?: { types?: string[] };
    };
    expect(buildCfg.compilerOptions?.types).toEqual([]);
  });

  it('metaAddressFingerprint matches node:crypto SHA-256 byte-for-byte on diverse UTF-8 inputs', () => {
    const inputs = [
      'x',
      'abc',
      'gp1meta',
      'st:eth:0x02' + 'ab'.repeat(32) + '03' + 'cd'.repeat(32),
      'cafe\u0301',
      'caf\u00e9',
      '\u{1F600}\u{1F468}\u200D\u{1F469}\uFE0F',
      '\uFFFD',
      'm'.repeat(4096),
    ];
    for (const input of inputs) {
      expect(metaAddressFingerprint(input)).toBe(nodeSha256Fingerprint(input));
    }
    expect(metaAddressFingerprint('cafe\u0301')).not.toBe(metaAddressFingerprint('caf\u00e9'));
  });
});

describe('address validation and destination classification gaps', () => {
  it('findLookalikes validates candidate even when known is empty', () => {
    expect(() => findLookalikes('not-an-address' as Address, [])).toThrow(AddressSafetyError);
    expect(() => findLookalikes('' as Address, [])).toThrow(AddressSafetyError);
  });

  it('rejects non-string objects with toString coercion in address helpers', () => {
    const spoofed = { toString: () => SAVED } as unknown as Address;
    expect(() => lookalikeScore(spoofed, SAVED)).toThrow(AddressSafetyError);
    expect(() => findLookalikes(spoofed, [SAVED])).toThrow(AddressSafetyError);
    expect(() => classifyDestination(spoofed, { saved: [SAVED], ownStealth: [], feeRecipients: [] })).toThrow(AddressSafetyError);
    expect(() => fingerprint(spoofed)).toThrow(AddressSafetyError);
  });

  it('rejects bad container arguments in findLookalikes and classifyDestination with AddressSafetyError', () => {
    expect(() => findLookalikes(SAVED, null as unknown as readonly Address[])).toThrow(AddressSafetyError);
    expect(() => findLookalikes(SAVED, [OTHER], null as unknown as { prefix?: number })).toThrow(AddressSafetyError);
    expect(() => classifyDestination('bad' as Address, { saved: [], ownStealth: [], feeRecipients: [] })).toThrow(AddressSafetyError);
    expect(() => classifyDestination(SAVED, null as unknown as DestinationContext)).toThrow(AddressSafetyError);
    expect(() =>
      classifyDestination(SAVED, {
        saved: null as unknown as readonly Address[],
        ownStealth: [],
        feeRecipients: [],
      }),
    ).toThrow(AddressSafetyError);
    expect(() =>
      classifyDestination(SAVED, {
        saved: [SAVED],
        ownStealth: ['bad' as Address],
        feeRecipients: [],
      }),
    ).toThrow(AddressSafetyError);
  });

  it('classifyDestination flags lookalikes of ownStealth, feeRecipients, and recentCounterparties', () => {
    const ctx: DestinationContext = {
      saved: [SAVED],
      ownStealth: [STEALTH],
      feeRecipients: [FEE],
      recentCounterparties: [OTHER],
    };
    expect(classifyDestination(makeLookalike(STEALTH, 4), ctx)).toBe('lookalike_of_saved');
    expect(classifyDestination(makeLookalike(FEE, 4), ctx)).toBe('lookalike_of_saved');
    expect(classifyDestination(makeLookalike(OTHER, 4), ctx)).toBe('lookalike_of_saved');
    expect(classifyDestination(OTHER, ctx)).toBe('new');
  });

  it('a poisoned recentCounterparties entry matching saved prefix/suffix is still flagged as lookalike_of_saved', () => {
    const poisoned = makeLookalike(SAVED, 4);
    const ctx: DestinationContext = {
      saved: [SAVED],
      ownStealth: [STEALTH],
      feeRecipients: [FEE],
      recentCounterparties: [poisoned],
    };
    expect(classifyDestination(poisoned, ctx)).toBe('lookalike_of_saved');
  });

  it('exact saved/own_stealth/fee_recipient match wins even if lookalike of another entry', () => {
    const nearStealth = makeLookalike(STEALTH, 4);
    expect(
      classifyDestination(nearStealth, {
        saved: [nearStealth],
        ownStealth: [STEALTH],
        feeRecipients: [FEE],
      }),
    ).toBe('saved');
    expect(
      classifyDestination(nearStealth, {
        saved: [SAVED],
        ownStealth: [nearStealth, STEALTH],
        feeRecipients: [FEE],
      }),
    ).toBe('own_stealth');
    expect(
      classifyDestination(nearStealth, {
        saved: [SAVED],
        ownStealth: [STEALTH],
        feeRecipients: [nearStealth, FEE],
      }),
    ).toBe('fee_recipient');
  });
});

describe('payeeTrust fail-closed validation', () => {
  it('fails closed on non-boolean truthy signatureValid or malformed inv object', () => {
    expect(payeeTrust({ signatureValid: 'false' as unknown as boolean, signer: 'K1' }, ['K1'])).toBe('invalid');
    expect(payeeTrust({ signatureValid: 1 as unknown as boolean, signer: 'K1' }, ['K1'])).toBe('invalid');
    expect(payeeTrust(null as unknown as InvoiceTrustInput, ['K1'])).toBe('invalid');
    expect(payeeTrust(undefined as unknown as InvoiceTrustInput, ['K1'])).toBe('invalid');
  });

  it('fails closed on empty, whitespace, control, bidi, non-ASCII Kelvin sign, or overlong signer', () => {
    expect(payeeTrust({ signatureValid: true, signer: '' }, [''])).toBe('invalid');
    expect(payeeTrust({ signatureValid: true, signer: '   ' }, ['   '])).toBe('invalid');
    expect(payeeTrust({ signatureValid: true, signer: ' k1 ' }, [' k1 '])).toBe('invalid');
    expect(payeeTrust({ signatureValid: true, signer: 'k1\n' }, ['k1\n'])).toBe('invalid');
    expect(payeeTrust({ signatureValid: true, signer: 'k1\u202E' }, ['k1\u202E'])).toBe('invalid');
    expect(payeeTrust({ signatureValid: true, signer: '\u212A1' }, ['K1'])).toBe('invalid');
    expect(payeeTrust({ signatureValid: true, signer: 'a'.repeat(4097) }, ['a'.repeat(4097)])).toBe('invalid');
    expect(payeeTrust({ signatureValid: true, signer: undefined as unknown as string }, ['k1'])).toBe('invalid');
  });

  it('rejects non-collection pinned containers with AddressSafetyError', () => {
    expect(() => payeeTrust({ signatureValid: true, signer: 'k' }, 'k1' as unknown as PinnedSellers)).toThrow(AddressSafetyError);
    expect(() => payeeTrust({ signatureValid: true, signer: 'k1' }, null as unknown as PinnedSellers)).toThrow(AddressSafetyError);
    expect(() => payeeTrust({ signatureValid: true, signer: 'k1' }, {} as unknown as PinnedSellers)).toThrow(AddressSafetyError);
  });

  it('ignores non-string or invalid entries in pinned without crashing', () => {
    const dirtyPinned = [null as unknown as string, '', '  ', '\u212A1', '02AbCd'] as const;
    expect(payeeTrust({ signatureValid: true, signer: '02abcd' }, dirtyPinned)).toBe('pinned');
    expect(payeeTrust({ signatureValid: true, signer: '02ef01' }, new Set(dirtyPinned))).toBe('unpinned_valid_signature');
  });
});

describe('sanitizeDisplayText separators, Cf format chars, ZWJ/VS16 and NFC/NFKC interplay', () => {
  it('rejects U+2028 and U+2029 line/paragraph separators (parity with invoice-schema)', () => {
    expect(sanitizeDisplayText('abc\u2028\u03B1\u03B2')).toEqual(reject('control_character'));
    expect(sanitizeDisplayText('abc\u2029\u03B1\u03B2')).toEqual(reject('control_character'));
  });

  it('rejects Cf format controls outside Default_Ignorable_Code_Point (e.g. U+FFF9..U+FFFB, U+0600, U+06DD)', () => {
    for (const ch of ['\uFFF9', '\uFFFA', '\uFFFB', '\u0600', '\u06DD', '\u{13430}']) {
      expect(sanitizeDisplayText(`a${ch}b`)).toEqual(reject('default_ignorable'));
    }
  });

  it('enforces adjacent non-space visible characters for U+FE0F and no double ZWJ under allowZwjEmoji', () => {
    expect(isReason(sanitizeDisplayText('\u{1F468}\u200D\u{1F469}\u200D\u{1F467}', { allowZwjEmoji: true }))).toBe(false);
    expect(isReason(sanitizeDisplayText('\u{1F3F3}\uFE0F\u200D\u{1F308}', { allowZwjEmoji: true }))).toBe(false);
    expect(sanitizeDisplayText('\uFE0F', { allowZwjEmoji: true })).toEqual(reject('default_ignorable'));
    expect(sanitizeDisplayText(' \uFE0F', { allowZwjEmoji: true })).toEqual(reject('default_ignorable'));
    expect(sanitizeDisplayText('a\u200D\u200Db', { allowZwjEmoji: true })).toEqual(reject('default_ignorable'));
  });

  it('handles null policy safely and enforces normalized length bound', () => {
    expect(sanitizeDisplayText('hello', null as unknown as SanitizePolicy)).toEqual({
      ok: true,
      text: 'hello',
      replaced: 0,
      mixedScript: false,
    });
    // 'a' keeps the nonspacing-mark run at one; U+0F73 decomposes under NFC, so 4096 units grow to 6144.
    expect(sanitizeDisplayText('a\u0F73'.repeat(2048))).toEqual(reject('too_long'));
  });

  it('NFC/NFKC interplay: normalizes NFD/canonical singletons idempotently without destructive NFKC collapsing', () => {
    // Non-NFC forms normalize to NFC (which invoice-schema text() requires pre-normalized)
    const nfd = sanitizeDisplayText('cafe\u0301 \u212B');
    expect(nfd).toEqual({ ok: true, text: 'caf\u00e9 \u00c5', replaced: 0, mixedScript: false });
    if (!isReason(nfd)) {
      expect(nfd.text).toBe(nfd.text.normalize('NFC'));
      expect(sanitizeDisplayText(nfd.text)).toEqual(nfd);
    }

    // Canonical singleton Kelvin sign normalizes to Latin K and triggers mixed-script with Cyrillic а
    const kelvinMix = sanitizeDisplayText('\u212A\u0430');
    expect(kelvinMix).toEqual({
      ok: true,
      text: `${MIXED_SCRIPT_MARKER}K\u0430`,
      replaced: 1,
      mixedScript: true,
    });

    // Compatibility NFKC forms stay distinct (not collapsed to ASCII), and legitimate symbols do not false-positive
    const compat = sanitizeDisplayText('2\u00B9\u2070 \uFB01nance 10\u00B5g \u041F\u0440\u0438\u0432\u0435\u0442\u2122 \u0422\u043E\u0432\u0430\u0440\u21161');
    expect(compat).toEqual({
      ok: true,
      text: '2\u00B9\u2070 \uFB01nance 10\u00B5g \u041F\u0440\u0438\u0432\u0435\u0442\u2122 \u0422\u043E\u0432\u0430\u0440\u21161',
      replaced: 0,
      mixedScript: false,
    });

    // Any single-line accepted NFC string passes invoice-schema FORBIDDEN_RE invariants
    // eslint-disable-next-line no-control-regex
    const schemaForbidden = /[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060\u2066-\u2069\ufeff\u{e0000}-\u{e007f}]/u;
    const clean = sanitizeDisplayText('Order #42 \u2014 Caf\u00e9 \u6771\u4EAC \u041F\u0440\u0438\u0432\u0435\u0442 \u{1F600}');
    expect(isReason(clean)).toBe(false);
    if (!isReason(clean)) {
      expect(clean.text).toBe(clean.text.normalize('NFC'));
      expect(schemaForbidden.test(clean.text)).toBe(false);
    }
  });
});

describe('nativeTokenLabel input validation', () => {
  it('ignores non-string objects with toString coercion', () => {
    expect(nativeTokenLabel({ toString: () => 'ETH' } as unknown as string)).toBe('native currency (not a token contract)');
    expect(nativeTokenLabel(123 as unknown as string)).toBe('native currency (not a token contract)');
  });
});

describe('hostile objects, prototype pollution, throwing getters, and sparse arrays', () => {
  it('payeeTrust rejects prototype-inherited inv fields and throwing inv getters cleanly', () => {
    const protoFull = Object.create({ signatureValid: true, signer: '02abcd' }) as InvoiceTrustInput;
    const protoFlag = Object.assign(Object.create({ signatureValid: true }) as object, {
      signer: '02abcd',
    }) as InvoiceTrustInput;
    const protoSigner = Object.assign(Object.create({ signer: '02abcd' }) as object, {
      signatureValid: true,
    }) as InvoiceTrustInput;
    expect(payeeTrust(protoFull, ['02abcd'])).toBe('invalid');
    expect(payeeTrust(protoFlag, ['02abcd'])).toBe('invalid');
    expect(payeeTrust(protoSigner, ['02abcd'])).toBe('invalid');

    const throwingSig = { signer: '02abcd' };
    Object.defineProperty(throwingSig, 'signatureValid', {
      enumerable: true,
      get() {
        throw new Error('sig getter boom');
      },
    });
    expect(payeeTrust(throwingSig as unknown as InvoiceTrustInput, ['02abcd'])).toBe('invalid');

    const throwingSigner = { signatureValid: true };
    Object.defineProperty(throwingSigner, 'signer', {
      enumerable: true,
      get() {
        throw new Error('signer getter boom');
      },
    });
    expect(payeeTrust(throwingSigner as unknown as InvoiceTrustInput, ['02abcd'])).toBe('invalid');
  });

  it('payeeTrust throws AddressSafetyError on non-callable iterator, throwing pinned getters, and hostile iterables', () => {
    const validInv: InvoiceTrustInput = { signatureValid: true, signer: '02abcd' };

    const badIter = { has: () => true, [Symbol.iterator]: 123 };
    expect(() => payeeTrust(validInv, badIter as unknown as PinnedSellers)).toThrow(AddressSafetyError);

    const throwingHas = { [Symbol.iterator]: function* () { yield '02abcd'; } };
    Object.defineProperty(throwingHas, 'has', {
      get() {
        throw new Error('has getter boom');
      },
    });
    expect(() => payeeTrust(validInv, throwingHas as unknown as PinnedSellers)).toThrow(AddressSafetyError);

    const throwingIterGetter = { has: () => true };
    Object.defineProperty(throwingIterGetter, Symbol.iterator, {
      get() {
        throw new Error('iterator getter boom');
      },
    });
    expect(() => payeeTrust(validInv, throwingIterGetter as unknown as PinnedSellers)).toThrow(AddressSafetyError);

    const throwingMidIter = {
      has: () => true,
      *[Symbol.iterator]() {
        yield '029999';
        throw new Error('mid-iteration boom');
      },
    };
    expect(() => payeeTrust(validInv, throwingMidIter as unknown as PinnedSellers)).toThrow(AddressSafetyError);
  });

  it('findLookalikes and classifyDestination reject sparse arrays and throwing element getters with AddressSafetyError', () => {
    const sparseKnown = new Array<Address>(2);
    sparseKnown[1] = SAVED;
    const lookalike = makeLookalike(SAVED, 4);

    expect(() => findLookalikes(lookalike, sparseKnown)).toThrow(AddressSafetyError);
    expect(() => findLookalikes(lookalike, [undefined] as unknown as readonly Address[])).toThrow(AddressSafetyError);
    expect(() =>
      classifyDestination(lookalike, { saved: sparseKnown, ownStealth: [], feeRecipients: [] }),
    ).toThrow(AddressSafetyError);
    expect(() =>
      classifyDestination(lookalike, { saved: [], ownStealth: new Array<Address>(1), feeRecipients: [] }),
    ).toThrow(AddressSafetyError);
    expect(() =>
      classifyDestination(lookalike, { saved: [], ownStealth: [], feeRecipients: new Array<Address>(1) }),
    ).toThrow(AddressSafetyError);
    expect(() =>
      classifyDestination(lookalike, {
        saved: [],
        ownStealth: [],
        feeRecipients: [],
        recentCounterparties: new Array<Address>(1),
      }),
    ).toThrow(AddressSafetyError);

    const throwingKnown: Address[] = [];
    Object.defineProperty(throwingKnown, 0, {
      enumerable: true,
      get() {
        throw new Error('element getter boom');
      },
    });
    expect(() => findLookalikes(lookalike, throwingKnown)).toThrow(AddressSafetyError);
    expect(() =>
      classifyDestination(lookalike, { saved: throwingKnown, ownStealth: [], feeRecipients: [] }),
    ).toThrow(AddressSafetyError);
  });

  it('findLookalikes opts and classifyDestination ctx ignore prototype properties and catch throwing getters', () => {
    const oneNibbleLook = makeLookalike(SAVED, 1);
    const protoOpts = Object.create({ prefix: 1, suffix: 1 }) as LookalikeOptions;
    // Defaults (4,4) must apply, ignoring inherited prefix=1/suffix=1.
    expect(findLookalikes(oneNibbleLook, [SAVED], protoOpts)).toEqual([]);

    for (const field of ['prefix', 'suffix'] as const) {
      const badOpts: Record<string, unknown> = {};
      Object.defineProperty(badOpts, field, {
        enumerable: true,
        get() {
          throw new Error(`${field} boom`);
        },
      });
      expect(() => findLookalikes(oneNibbleLook, [SAVED], badOpts as LookalikeOptions)).toThrow(AddressSafetyError);
    }

    const protoCtx = Object.create({
      saved: [SAVED],
      ownStealth: [],
      feeRecipients: [],
    }) as DestinationContext;
    expect(() => classifyDestination(SAVED, protoCtx)).toThrow(AddressSafetyError);

    const look = makeLookalike(SAVED, 4);
    const ownCtxInheritedRecent = Object.assign(
      Object.create({ recentCounterparties: [SAVED] }) as object,
      { saved: [], ownStealth: [], feeRecipients: [] },
    ) as DestinationContext;
    expect(classifyDestination(look, ownCtxInheritedRecent)).toBe('new');

    for (const field of ['saved', 'ownStealth', 'feeRecipients', 'recentCounterparties'] as const) {
      const badCtx: Record<string, unknown> = {
        saved: [],
        ownStealth: [],
        feeRecipients: [],
      };
      Object.defineProperty(badCtx, field, {
        enumerable: true,
        get() {
          throw new Error(`${field} ctx boom`);
        },
      });
      expect(() => classifyDestination(look, badCtx as unknown as DestinationContext)).toThrow(AddressSafetyError);
    }
  });

  it('sanitizeDisplayText fails closed (false) on inherited or throwing allowZwjEmoji policy', () => {
    const protoPolicy = Object.create({ allowZwjEmoji: true }) as SanitizePolicy;
    expect(sanitizeDisplayText('\u{1F468}\u200D\u{1F469}', protoPolicy)).toEqual(reject('default_ignorable'));

    const throwingPolicy = {};
    Object.defineProperty(throwingPolicy, 'allowZwjEmoji', {
      enumerable: true,
      get() {
        throw new Error('policy getter boom');
      },
    });
    expect(sanitizeDisplayText('\u{1F468}\u200D\u{1F469}', throwingPolicy as SanitizePolicy)).toEqual(
      reject('default_ignorable'),
    );
    expect(sanitizeDisplayText('hello', throwingPolicy as SanitizePolicy)).toEqual({
      ok: true,
      text: 'hello',
      replaced: 0,
      mixedScript: false,
    });
  });
});
