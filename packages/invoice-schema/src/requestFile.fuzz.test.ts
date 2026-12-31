import fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  FRAGMENT_PREFIX,
  InvoiceError,
  MAX_DECODED_BYTES,
  MAX_PAYMENT_REQUEST_FILE_BYTES,
  PAYMENT_REQUEST_FILE_FORMAT,
  PAYMENT_REQUEST_FILE_VERSION,
  PaymentRequestFileError,
  encodeBase64Url,
  encodeFragment,
  parsePaymentRequestFile,
  serializePaymentRequestFile,
} from './index.js';
import { sampleSigned, seededRng } from './fixtures.testutil.js';

const SEED_BASE = 20_261_208;
const MAX_ENCODED_CHARS = Math.ceil((MAX_DECODED_BYTES * 4) / 3);
const PROTO_BASELINE = Object.getOwnPropertyNames(Object.prototype).sort();
const PASSPHRASE = 'cedar orbit velvet lantern meadow';
const SECRET_MARKER = 'confidential-fuzz-secret-token';

const B64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'.split('');

interface ValidFixtures {
  readonly plainFragment: string;
  readonly bearerFragment: string;
  readonly passphraseFragment: string;
  readonly plainFile: string;
}

let fixtures: ValidFixtures;

function assertPrototypeClean(): void {
  expect(Object.getOwnPropertyNames(Object.prototype).sort()).toEqual(PROTO_BASELINE);
  expect((Object.prototype as Record<string, unknown>)['polluted']).toBeUndefined();
}

function assertRejection(error: unknown, input: string): PaymentRequestFileError {
  expect(error).toBeInstanceOf(PaymentRequestFileError);
  expect(error).toBeInstanceOf(InvoiceError);
  const typed = error as PaymentRequestFileError;
  expect(typed.name).toBe('PaymentRequestFileError');
  expect(typed.reason === 'format' || typed.reason === 'size').toBe(true);
  if (typed.code === 'NEWER_VERSION') {
    // Allowed only for a file that holds a newer link prefix.
    expect(typed.reason).toBe('format');
    expect(input).toMatch(/#gpi=v(?:[2-9]|[1-9][0-9]+)\./);
  } else {
    expect(typed.code).toBe(typed.reason === 'size' ? 'FRAGMENT_TOO_LARGE' : 'FRAGMENT_FORMAT');
  }
  expect(typed.cause).toBeUndefined();
  expect(typed.path).toBeUndefined();
  expect(typed.message).not.toContain(SECRET_MARKER);
  expect(typed.message).not.toContain(PASSPHRASE);
  return typed;
}

function assertParseFailsClosedOrValid(input: string): void {
  try {
    const parsed = parsePaymentRequestFile(input);
    expect(parsed.format).toBe(PAYMENT_REQUEST_FILE_FORMAT);
    expect(parsed.version).toBe(PAYMENT_REQUEST_FILE_VERSION);
    expect(Object.keys(parsed)).toEqual(['format', 'version', 'fragment']);
    expect(parsed.fragment.startsWith(FRAGMENT_PREFIX)).toBe(true);
    expect(parsed.fragment.length).toBeGreaterThan(FRAGMENT_PREFIX.length);
    expect(parsed.fragment.length).toBeLessThanOrEqual(FRAGMENT_PREFIX.length + MAX_ENCODED_CHARS);
    expect(new TextEncoder().encode(input).byteLength).toBeLessThanOrEqual(MAX_PAYMENT_REQUEST_FILE_BYTES);
    expect(serializePaymentRequestFile(parsed.fragment)).toBe(
      JSON.stringify({
        format: PAYMENT_REQUEST_FILE_FORMAT,
        version: PAYMENT_REQUEST_FILE_VERSION,
        fragment: parsed.fragment,
      }),
    );
  } catch (error) {
    assertRejection(error, input);
  }
  assertPrototypeClean();
}

function assertMustReject(input: string, expectedReason?: 'format' | 'size'): void {
  let caught: unknown;
  try {
    parsePaymentRequestFile(input);
  } catch (error) {
    caught = error;
  }
  expect(caught, `expected rejection for ${input.slice(0, 80)}`).toBeDefined();
  const typed = assertRejection(caught, input);
  if (expectedReason !== undefined) expect(typed.reason).toBe(expectedReason);
  assertPrototypeClean();
}

describe('payment request file 25k fuzz suite', () => {
  beforeAll(async () => {
    const signed = sampleSigned({ memo: 'Synthetic fuzz memo' });
    const plainFragment = await encodeFragment(signed, { rng: seededRng('fuzz-plain') });
    const bearerFragment = await encodeFragment(signed, { encrypt: true, rng: seededRng('fuzz-bearer') });
    const passphraseFragment = await encodeFragment(signed, {
      passphrase: PASSPHRASE,
      scryptN: 2 ** 15,
      rng: seededRng('fuzz-passphrase'),
    });
    fixtures = {
      plainFragment,
      bearerFragment,
      passphraseFragment,
      plainFile: serializePaymentRequestFile(plainFragment),
    };
  });

  afterAll(() => {
    assertPrototypeClean();
  });

  it('case class 1 (3,500 runs): malformed JSON and arbitrary strings fail closed', () => {
    const token = fc.constantFrom('{', '}', '[', ']', ':', ',', '"', '\\', 'null', 'true', '1', 'format', 'version', 'fragment', SECRET_MARKER);
    const malformed = fc.oneof(
      fc.string({ unit: 'binary', maxLength: 400 }),
      fc.array(token, { maxLength: 40 }).map((parts) => parts.join('')),
    );
    fc.assert(
      fc.property(malformed, (text) => {
        assertParseFailsClosedOrValid(text);
      }),
      { seed: SEED_BASE + 1, numRuns: 3500 },
    );
  });

  it('case class 2 (3,000 runs): random byte sequences wrapped or raw fail closed', () => {
    const decoder = new TextDecoder('utf-8', { fatal: false });
    fc.assert(
      fc.property(fc.uint8Array({ maxLength: 2048 }), fc.boolean(), (bytes, asWrapper) => {
        if (asWrapper) {
          const text = JSON.stringify({
            format: PAYMENT_REQUEST_FILE_FORMAT,
            version: PAYMENT_REQUEST_FILE_VERSION,
            fragment: `${FRAGMENT_PREFIX}${encodeBase64Url(bytes)}`,
          });
          assertParseFailsClosedOrValid(text);
        } else {
          assertParseFailsClosedOrValid(decoder.decode(bytes));
        }
      }),
      { seed: SEED_BASE + 2, numRuns: 3000 },
    );
  });

  it('case class 3 (2,500 runs): invalid Unicode (lone surrogates, BOMs, control bytes) fails as format when <=24 KiB', () => {
    const oddUnit = fc.constantFrom('\ud800', '\udbff', '\udc00', '\udfff', '\ufeff', '\u0000', '\u0007', '\u001f', '\u200b', 'é', '😀', 'a', '"', '{', '}');
    const badText = fc.array(oddUnit, { minLength: 1, maxLength: 120 }).map((units) => units.join(''));
    fc.assert(
      fc.property(badText, fc.boolean(), (noise, wrapAroundValid) => {
        const candidate = wrapAroundValid ? `${noise}${fixtures.plainFile}` : noise;
        assertMustReject(candidate);
      }),
      { seed: SEED_BASE + 3, numRuns: 2500 },
    );
  });

  it('case class 4 (2,000 runs): duplicate JSON keys (literal and \\uXXXX-escaped) are rejected', () => {
    const dupKey = fc.constantFrom(
      ['format', '"format"', '"\\u0066ormat"'],
      ['version', '"version"', '"\\u0076ersion"'],
      ['fragment', '"fragment"', '"\\u0066ragment"'],
    );
    fc.assert(
      fc.property(dupKey, fc.boolean(), fc.boolean(), ([keyName, literalKey, escapedKey], useEscaped, escapedFirst) => {
        const val = JSON.stringify(
          keyName === 'version' ? 1 : keyName === 'format' ? PAYMENT_REQUEST_FILE_FORMAT : fixtures.plainFragment,
        );
        const secondKey = useEscaped ? escapedKey : literalKey;
        const pair = escapedFirst ? `${secondKey}:${val},${literalKey}:${val}` : `${literalKey}:${val},${secondKey}:${val}`;
        const raw = keyName === 'format'
          ? `{${pair},"version":1,"fragment":${JSON.stringify(fixtures.plainFragment)}}`
          : keyName === 'version'
            ? `{"format":${JSON.stringify(PAYMENT_REQUEST_FILE_FORMAT)},${pair},"fragment":${JSON.stringify(fixtures.plainFragment)}}`
            : `{"format":${JSON.stringify(PAYMENT_REQUEST_FILE_FORMAT)},"version":1,${pair}}`;
        assertMustReject(raw, 'format');
      }),
      { seed: SEED_BASE + 4, numRuns: 2000 },
    );
  });

  it('case class 5 (2,000 runs): deeply nested objects and arrays fail closed without throwing RangeError', () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 24 }), fc.boolean(), (depth, wrapFragment) => {
        const nestedObj = `${'{"k":'.repeat(depth)}1${'}'.repeat(depth)}`;
        const nestedArr = `${'['.repeat(depth)}1${']'.repeat(depth)}`;
        const payload = wrapFragment
          ? `{"format":${JSON.stringify(PAYMENT_REQUEST_FILE_FORMAT)},"version":1,"fragment":${nestedObj}}`
          : (depth % 2 === 0 ? nestedObj : nestedArr);
        assertMustReject(payload, 'format');
      }),
      { seed: SEED_BASE + 5, numRuns: 2000 },
    );
  });

  it('case class 6 (2,000 runs): oversized strings and exact 16 KiB / 24 KiB bounds enforce exact error classes', () => {
    const filler = fc.constantFrom(' ', '\t', '\n', 'é', '😀', 'A', '/');
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 25_000 }), filler, fc.boolean(), (len, ch, withValidPrefix) => {
        if (withValidPrefix) {
          const prefix = len % 2 === 0 ? FRAGMENT_PREFIX : 'https://example.test/';
          const candidate = prefix + 'A'.repeat(len);
          const wrapped = JSON.stringify({
            format: PAYMENT_REQUEST_FILE_FORMAT,
            version: PAYMENT_REQUEST_FILE_VERSION,
            fragment: candidate,
          });
          if (wrapped.length > MAX_PAYMENT_REQUEST_FILE_BYTES) {
            assertMustReject(wrapped, 'size');
          } else if (!candidate.startsWith(FRAGMENT_PREFIX)) {
            assertMustReject(wrapped, 'format');
          } else if (len === 0) {
            assertMustReject(wrapped, 'format');
          } else if (len > MAX_ENCODED_CHARS || len % 4 === 1) {
            assertMustReject(wrapped, len > MAX_ENCODED_CHARS ? 'size' : 'format');
          } else {
            assertParseFailsClosedOrValid(wrapped);
          }
        } else {
          const text = `${fixtures.plainFile}${ch.repeat(len)}`;
          const utf8Bytes = new TextEncoder().encode(text).byteLength;
          if (utf8Bytes > MAX_PAYMENT_REQUEST_FILE_BYTES) {
            assertMustReject(text, 'size');
          } else {
            assertParseFailsClosedOrValid(text);
          }
        }
      }),
      { seed: SEED_BASE + 6, numRuns: 2000 },
    );
  });

  it('case class 7 (2,000 runs): invalid numeric values for version are rejected as format errors', () => {
    const badVersionLiteral = fc.oneof(
      fc.constantFrom('0', '-0', '-1', '2', '01', '1.0', '1.5', '1e0', '1E0', '+1', 'NaN', 'Infinity', '-Infinity', '9007199254740992', '99999999999999999999'),
      fc.integer({ min: 2, max: 1_000_000 }).map(String),
      fc.integer({ min: -1_000_000, max: 0 }).map(String),
    );
    fc.assert(
      fc.property(badVersionLiteral, (ver) => {
        const raw = `{"format":${JSON.stringify(PAYMENT_REQUEST_FILE_FORMAT)},"version":${ver},"fragment":${JSON.stringify(fixtures.plainFragment)}}`;
        assertMustReject(raw, 'format');
      }),
      { seed: SEED_BASE + 7, numRuns: 2000 },
    );
  });

  it('case class 8 (3,000 runs): missing fields, wrong field types, unsupported formats and extra keys fail closed', () => {
    const wrongType = fc.oneof(
      fc.constant(null),
      fc.boolean(),
      fc.integer({ min: 0, max: 100 }),
      fc.string({ maxLength: 24 }),
      fc.array(fc.string({ maxLength: 8 }), { maxLength: 3 }),
      fc.dictionary(fc.constantFrom('a', 'b'), fc.integer({ min: 0, max: 5 }), { maxKeys: 2 }),
    );
    const mode = fc.constantFrom('missingFormat', 'missingVersion', 'missingFragment', 'badFormat', 'badVersionType', 'badFragmentType', 'extraProp');
    fc.assert(
      fc.property(mode, wrongType, fc.string({ maxLength: 20 }).filter((s) => s !== PAYMENT_REQUEST_FILE_FORMAT), (kind, val, altFormat) => {
        const obj: Record<string, unknown> = {
          format: PAYMENT_REQUEST_FILE_FORMAT,
          version: PAYMENT_REQUEST_FILE_VERSION,
          fragment: fixtures.plainFragment,
        };
        if (kind === 'missingFormat') delete obj['format'];
        else if (kind === 'missingVersion') delete obj['version'];
        else if (kind === 'missingFragment') delete obj['fragment'];
        else if (kind === 'badFormat') obj['format'] = altFormat;
        else if (kind === 'badVersionType') obj['version'] = val === PAYMENT_REQUEST_FILE_VERSION ? '1' : val;
        else if (kind === 'badFragmentType') obj['fragment'] = typeof val === 'string' && val.startsWith(FRAGMENT_PREFIX) ? 'invalid' : val;
        else obj['extra'] = val;
        const json = JSON.stringify(obj);
        if (new TextEncoder().encode(json).byteLength <= MAX_PAYMENT_REQUEST_FILE_BYTES) {
          assertMustReject(json, 'format');
        } else {
          assertMustReject(json, 'size');
        }
      }),
      { seed: SEED_BASE + 8, numRuns: 3000 },
    );
  });

  it('case class 9 (2,000 runs): prototype-pollution keys at any level are rejected without mutating prototypes', () => {
    const protoKey = fc.constantFrom('__proto__', 'constructor', 'prototype', '\\u005f_proto__', '\\u0063onstructor', '\\u0070rototype');
    const placement = fc.constantFrom('rootWithValid', 'rootOnly', 'nested');
    fc.assert(
      fc.property(protoKey, placement, (key, where) => {
        const raw = where === 'rootWithValid'
          ? `{"format":${JSON.stringify(PAYMENT_REQUEST_FILE_FORMAT)},"version":1,"fragment":${JSON.stringify(fixtures.plainFragment)},"${key}":{"polluted":true}}`
          : where === 'rootOnly'
            ? `{"${key}":{"polluted":true}}`
            : `{"format":${JSON.stringify(PAYMENT_REQUEST_FILE_FORMAT)},"version":1,"fragment":${JSON.stringify(fixtures.plainFragment)},"extra":{"${key}":{"polluted":true}}}`;
        assertMustReject(raw, 'format');
      }),
      { seed: SEED_BASE + 9, numRuns: 2000 },
    );
  });

  it('case class 10 (3,000 runs): mutated valid requests fail safely and valid plain/bearer/passphrase files remain compatible', () => {
    const ws = fc.array(fc.constantFrom(' ', '\t', '\r', '\n'), { maxLength: 6 }).map((c) => c.join(''));
    const validKind = fc.constantFrom('plain', 'bearer', 'passphrase');
    const mutation = fc.string({ unit: fc.constantFrom(...B64_CHARS, '=', '+', '/', '"', ' ', '\\', '{', '}', '\u0000'), minLength: 1, maxLength: 16 });
    fc.assert(
      fc.property(
        validKind,
        ws,
        ws,
        fc.nat(100),
        fc.nat(20),
        mutation,
        fc.boolean(),
        (kind, leadWs, trailWs, spliceOffset, deleteLen, insertStr, permuteKeys) => {
          const fragment = kind === 'plain' ? fixtures.plainFragment : kind === 'bearer' ? fixtures.bearerFragment : fixtures.passphraseFragment;
          const validJson = permuteKeys
            ? `${leadWs}{"fragment":${JSON.stringify(fragment)},"version":1,"format":${JSON.stringify(PAYMENT_REQUEST_FILE_FORMAT)}}${trailWs}`
            : `${leadWs}${serializePaymentRequestFile(fragment)}${trailWs}`;
          expect(parsePaymentRequestFile(validJson)).toEqual({
            format: PAYMENT_REQUEST_FILE_FORMAT,
            version: PAYMENT_REQUEST_FILE_VERSION,
            fragment,
          });

          const at = spliceOffset % validJson.length;
          const mutated = validJson.slice(0, at) + insertStr + validJson.slice(Math.min(validJson.length, at + deleteLen));
          if (mutated !== validJson) {
            assertParseFailsClosedOrValid(mutated);
          }
        },
      ),
      { seed: SEED_BASE + 10, numRuns: 3000 },
    );
  });
});
