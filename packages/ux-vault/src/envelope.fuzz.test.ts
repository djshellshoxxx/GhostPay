import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { backupFromText, backupToText } from './backup.js';
import {
  MAX_ITERATIONS,
  MAX_PASSWORD_LENGTH,
  MIN_PASSWORD_LENGTH,
  defaultCryptoDeps,
  newKeyContext,
  normalizeNewPassword,
  normalizePasswordForUnlock,
  open,
  parseHeader,
  seal,
} from './envelope.js';
import { VaultError } from './errors.js';

/* Seeded properties for untrusted backup text, header policy and passwords (from the C03 fuzz suite of #914). */

const ID = '00112233445566778899aabbccddeeff';
const PASSWORD = 'valid-passphrase-1234';
const PLAINTEXT = new Uint8Array([1, 2, 3, 4]);
const FAST = defaultCryptoDeps({ iterations: 1, minIterations: 1 });

/** The code of the typed refusal; anything else is an escape and fails the property. */
function refusal(run: () => unknown): string | undefined {
  try {
    run();
    return undefined;
  } catch (error) {
    if (!(error instanceof VaultError)) throw error;
    return error.code;
  }
}

async function sealed(purpose: 'profile' | 'backup'): Promise<Uint8Array<ArrayBuffer>> {
  return seal(FAST, await newKeyContext(FAST, PASSWORD, ID, purpose), PLAINTEXT);
}

describe('envelope and backup text fuzz', () => {
  it('hostile backup text only ever parses to a valid header or a typed refusal', async () => {
    const valid = backupToText(await sealed('backup'));
    const alphabet = [...'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_+/= \t\n\u0000\uFDFA'];
    const junk = fc.string({ unit: fc.constantFrom(...alphabet), maxLength: 140 });
    const mutated = fc
      .record({
        dropped: fc.oneof(fc.constant(0), fc.nat({ max: valid.length })),
        at: fc.nat(),
        ch: fc.option(fc.constantFrom(...alphabet), { nil: undefined }),
      })
      .map(({ dropped, at, ch }) => {
        const chars = [...valid.slice(0, valid.length - dropped)];
        if (ch !== undefined && chars.length > 0) chars[at % chars.length] = ch;
        return chars.join('');
      });
    const seen = new Map<string, number>();
    fc.assert(
      fc.property(fc.oneof(mutated, junk, junk.map((s) => `GPVB1.${s}`)), (text) => {
        const code = refusal(() => {
          const header = parseHeader(FAST, backupFromText(text), 'backup');
          expect(header.purpose).toBe('backup');
          expect(header.profileId).toMatch(/^[0-9a-f]{32}$/);
          expect(header.iterations).toBeGreaterThanOrEqual(1);
          expect(header.iterations).toBeLessThanOrEqual(MAX_ITERATIONS);
        }) ?? 'accepted';
        expect(['accepted', 'CORRUPT', 'UNSUPPORTED_VERSION', 'LIMIT']).toContain(code);
        seen.set(code, (seen.get(code) ?? 0) + 1);
      }),
      { numRuns: 6000, seed: 2026120830 },
    );
    expect(seen.get('accepted')).toBeGreaterThan(0);
    expect(seen.get('CORRUPT')).toBeGreaterThan(0);
  });

  it('any single changed byte of a sealed envelope is refused and never returns plaintext', async () => {
    const blob = await sealed('backup');
    await fc.assert(
      fc.asyncProperty(fc.nat({ max: blob.length - 1 }), fc.integer({ min: 1, max: 255 }), async (at, xor) => {
        // Bytes 6 to 9 hold the PBKDF2 cost: change only its low byte, so no case runs a long derivation.
        const index = at >= 6 && at < 9 ? 9 : at;
        const changed = blob.slice();
        changed[index] = changed[index]! ^ xor;
        const error = await open(FAST, changed, PASSWORD, 'backup').then(() => undefined, (e: unknown) => e);
        expect(error).toBeInstanceOf(VaultError);
        expect(['CORRUPT', 'UNSUPPORTED_VERSION', 'DECRYPT_FAILED']).toContain((error as VaultError).code);
      }),
      { numRuns: 400, seed: 2026120836 },
    );
    expect([...(await open(FAST, blob, PASSWORD, 'backup')).plaintext]).toEqual([...PLAINTEXT]);
  });

  it('bounds the typed password, and a new one also in its normalized form, minimum included', () => {
    const unit = fc.constantFrom('a', 'Z', '0', ' ', '-', '\uFF50', '\uFF41', '\uFDFA', '\u00E9', 'e\u0301', '\u212B', '\u{1F512}');
    const password = fc.oneof(
      fc.string({ unit, maxLength: 25 }),
      fc.string({ unit, minLength: MAX_PASSWORD_LENGTH - 20, maxLength: MAX_PASSWORD_LENGTH + 40 }),
      fc.integer({ min: 50, max: 260 }).map((n) => '\uFDFA'.repeat(n)),
    );
    let expandedPastLimit = 0;
    let tooWeak = 0;
    let accepted = 0;
    fc.assert(
      fc.property(password, (raw) => {
        const nfkc = raw.normalize('NFKC');
        const typedOk = raw.length > 0 && raw.length <= MAX_PASSWORD_LENGTH;
        // Unlock keeps accepting an input whose NFKC form is over the limit: older profiles were created with one.
        if (typedOk) expect(normalizePasswordForUnlock(raw)).toBe(nfkc);
        else expect(refusal(() => normalizePasswordForUnlock(raw))).toBe('INVALID_INPUT');

        const expected = !typedOk || nfkc.length > MAX_PASSWORD_LENGTH
          ? 'INVALID_INPUT'
          : Math.min([...raw].length, [...nfkc].length) < MIN_PASSWORD_LENGTH ? 'WEAK_PASSWORD' : undefined;
        expect(refusal(() => normalizeNewPassword(raw))).toBe(expected);
        if (typedOk && nfkc.length > MAX_PASSWORD_LENGTH) expandedPastLimit += 1;
        if (expected === 'WEAK_PASSWORD') tooWeak += 1;
        if (expected === undefined) accepted += 1;
      }),
      { numRuns: 3000, seed: 2026120831 },
    );
    expect(expandedPastLimit).toBeGreaterThan(0);
    expect(tooWeak).toBeGreaterThan(0);
    expect(accepted).toBeGreaterThan(0);
  });

  it('a header parses only under a valid policy, for its own purpose and within the policy cost', async () => {
    const blob = await sealed('profile');
    const cost = fc.constantFrom(0, 1, 500, MAX_ITERATIONS, MAX_ITERATIONS + 1, Number.NaN, -1, 1.5);
    const costOk = (n: number): boolean => Number.isSafeInteger(n) && n >= 1 && n <= MAX_ITERATIONS;
    let accepted = 0;
    let refused = 0;
    await fc.assert(
      fc.asyncProperty(
        cost,
        cost,
        fc.constantFrom('profile', 'backup', 'other', '__proto__', 'constructor', 'toString', ''),
        fc.constantFrom('', 'aa', '00'.repeat(15), '00'.repeat(17), 'ZZ'.repeat(16)),
        async (iterations, minIterations, purpose, badId) => {
          const deps = { ...FAST, kdf: { iterations, minIterations } };
          const policyOk = costOk(iterations) && costOk(minIterations) && minIterations <= iterations;
          const code = refusal(() => parseHeader(deps, blob, purpose as 'profile'));
          if (!policyOk || (purpose !== 'profile' && purpose !== 'backup')) expect(code).toBe('INVALID_INPUT');
          // The sealed cost is 1: a policy that requires more refuses it, and a profile never opens as a backup.
          else if (purpose !== 'profile' || minIterations > 1) expect(code).toBe('CORRUPT');
          else expect(code).toBeUndefined();
          if (code === undefined) accepted += 1;
          else refused += 1;
          const error = await newKeyContext(deps, PASSWORD, badId, purpose as 'profile').then(() => undefined, (e: unknown) => e);
          expect((error as VaultError).code).toBe('INVALID_INPUT');
        },
      ),
      { numRuns: 1500, seed: 2026120832 },
    );
    expect(accepted).toBeGreaterThan(0);
    expect(refused).toBeGreaterThan(0);
  });
});
