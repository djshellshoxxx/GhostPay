// @vitest-environment jsdom
import { encodeMetaAddress, parseCompressedPoint } from '@ghostpay/core-crypto';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import fc from 'fast-check';
import { beforeAll, describe, expect, it } from 'vitest';
import { UserFacingError } from './errors';
import { MAX_KEYSTORE_BYTES, encryptKeystore, validateKeystoreEnvelope } from './keystore';
import { VECTORS } from './paymentKeyExport.testutil';
import { recognizeRecoveryFile, type RecoveryFile } from './recoveryFile';
import { STEALTH_EXPORT_LIMITS, detectStealthExportFormat } from './stealthExport';

// Fixed seeds: every failure is reproducible. Keep each seed that ever found a defect.
const SEEDS = [0x52454331, 20261202, 0xc0ffee] as const;
const RUNS = 150;

const FORMATS = {
  public: 'ghostpay-stealth-public-v1',
  keypair: 'ghostpay-stealth-keypair-v1',
  master: 'ghostpay-stealth-master-v1',
} as const;

/** Error keys recognition may report. Anything else (a raw SyntaxError, TypeError or a decryption key) is a defect. */
const REFUSAL = /^(?:recoveryFile\.unrecognized|error\.keystore\.unsupportedVersion|error\.stealthExport\.[A-Za-z]+)$/;

let keystore = '';
let valid: readonly { readonly kind: RecoveryFile['kind']; readonly text: string }[] = [];

beforeAll(async () => {
  const pub = (seed: number): Uint8Array => secp256k1.getPublicKey(new Uint8Array(32).fill(seed));
  keystore = await encryptKeystore(
    { spendingKey: new Uint8Array(32).fill(1), viewingKey: new Uint8Array(32).fill(2), signingKey: new Uint8Array(32).fill(3) },
    { metaAddress: encodeMetaAddress({ spendingPublicKey: parseCompressedPoint(pub(1)), viewingPublicKey: parseCompressedPoint(pub(2)) }), signer: bytesToHex(pub(3)) },
    'violet comet maple lantern',
    { N: 1 << 14 },
  );
  valid = [
    { kind: 'keystore', text: keystore },
    { kind: 'public', text: VECTORS.files.public.text },
    { kind: 'keypair', text: VECTORS.files.single.text },
    { kind: 'keypair', text: VECTORS.files.archive.text },
    { kind: 'master', text: VECTORS.files.master.text },
  ];
});

type Outcome = { readonly ok: RecoveryFile } | { readonly refused: string };

async function recognize(content: BlobPart, name = 'renamed.json'): Promise<Outcome> {
  try {
    return { ok: await recognizeRecoveryFile(new File([content], name)) };
  } catch (error) {
    // Fail closed with a localized refusal, never an unhandled parser error.
    expect(error).toBeInstanceOf(UserFacingError);
    const key = (error as UserFacingError).translation?.key ?? '';
    expect(key).toMatch(REFUSAL);
    return { refused: key };
  }
}

/** An accepted file is the exact text inspected, of exactly one recognized kind. */
function assertConsistent(input: string, result: RecoveryFile): void {
  expect(result.text).toBe(input);
  const detected = detectStealthExportFormat(input);
  if (result.kind === 'keystore') {
    expect(detected).toBeUndefined();
    expect(() => validateKeystoreEnvelope(input)).not.toThrow();
  } else {
    expect(detected).toBe(result.kind);
  }
}

function swapFormat(text: string, from: string, to: string): string {
  return text.replace(`"format":"${from}"`, `"format":"${to}"`).replace(`"format": "${from}"`, `"format": "${to}"`);
}

const mutation = fc.oneof(
  fc.record({ op: fc.constant('flip' as const), at: fc.nat(), char: fc.constantFrom('{', '}', '"', ':', ',', '[', ']', '0', 'a', 'z', ' ', '\\', '\u0000', 'é') }),
  fc.record({ op: fc.constant('delete' as const), at: fc.nat(), length: fc.integer({ min: 1, max: 16 }) }),
  fc.record({ op: fc.constant('insert' as const), at: fc.nat(), chunk: fc.string({ maxLength: 12 }) }),
  fc.record({ op: fc.constant('truncate' as const), at: fc.nat() }),
);

function mutate(text: string, m: typeof mutation extends fc.Arbitrary<infer T> ? T : never): string {
  const at = m.at % Math.max(1, text.length);
  switch (m.op) {
    case 'flip': return text.slice(0, at) + m.char + text.slice(at + 1);
    case 'delete': return text.slice(0, at) + text.slice(at + m.length);
    case 'insert': return text.slice(0, at) + m.chunk + text.slice(at);
    case 'truncate': return text.slice(0, at);
  }
}

describe.each(SEEDS)('recovery-file classification fuzz (seed %i)', (seed) => {
  it('refuses random bytes without a passphrase-bearing classification', async () => {
    await fc.assert(fc.asyncProperty(fc.uint8Array({ maxLength: 2048 }), async (bytes) => {
      const outcome = await recognize(bytes);
      // Random bytes cannot form a valid envelope at these sizes.
      expect('refused' in outcome).toBe(true);
    }), { seed, numRuns: RUNS });
  });

  it('refuses every strict prefix of each supported file', async () => {
    await fc.assert(fc.asyncProperty(fc.nat({ max: 4 }), fc.nat(), async (which, cut) => {
      const file = valid[which]!;
      const outcome = await recognize(file.text.slice(0, cut % file.text.length));
      expect('refused' in outcome).toBe(true);
    }), { seed, numRuns: RUNS });
  });

  it('either refuses a mutated file or returns exactly the text it inspected', async () => {
    const seen = { accepted: 0, refused: 0 };
    await fc.assert(fc.asyncProperty(fc.nat({ max: 4 }), fc.array(mutation, { minLength: 1, maxLength: 3 }), async (which, edits) => {
      const text = edits.reduce((acc, m) => mutate(acc, m), valid[which]!.text);
      const outcome = await recognize(text);
      if ('ok' in outcome) { assertConsistent(text, outcome.ok); seen.accepted += 1; } else seen.refused += 1;
    }), { seed, numRuns: RUNS });
    expect(seen.accepted).toBeGreaterThan(0);
    expect(seen.refused).toBeGreaterThan(0);
  });

  it('refuses arbitrary JSON values of the wrong type or shape', async () => {
    const value = fc.oneof(
      fc.jsonValue({ maxDepth: 3 }),
      fc.record({ format: fc.oneof(fc.constantFrom(...Object.values(FORMATS)), fc.jsonValue({ maxDepth: 1 })) }, { requiredKeys: [] }),
      fc.dictionary(fc.constantFrom('format', 'version', 'v', 'kdf', 'cipher', 'ciphertext', '__proto__', 'constructor', 'kdfParams'), fc.jsonValue({ maxDepth: 2 })),
    );
    await fc.assert(fc.asyncProperty(value, async (v) => {
      const outcome = await recognize(JSON.stringify(v));
      expect('refused' in outcome).toBe(true);
    }), { seed, numRuns: RUNS });
  });
});

describe('recovery-file classification edge cases', () => {
  it('refuses a stealth export whose format tag names another family', async () => {
    const tags = Object.values(FORMATS);
    for (const file of valid) {
      if (file.kind === 'keystore') continue;
      const own = FORMATS[file.kind];
      for (const other of tags.filter((tag) => tag !== own)) {
        const swapped = swapFormat(file.text, own, other);
        expect(swapped).not.toBe(file.text);
        expect('refused' in await recognize(swapped)).toBe(true);
      }
    }
  });

  it('refuses a keystore that also claims a stealth export format', async () => {
    for (const tag of Object.values(FORMATS)) {
      const mixed = `{"format":"${tag}",${keystore.trimStart().slice(1)}`;
      expect('refused' in await recognize(mixed)).toBe(true);
    }
  });

  it('refuses files over each size limit, before decryption is possible', async () => {
    const huge = await recognize(VECTORS.files.public.text + ' '.repeat(STEALTH_EXPORT_LIMITS.keypairFileBytes));
    expect(huge).toEqual({ refused: 'error.stealthExport.tooLarge' });
    // A keystore padded past its own limit is no longer a keystore, however valid its JSON.
    expect(await recognize(keystore + ' '.repeat(MAX_KEYSTORE_BYTES))).toEqual({ refused: 'recoveryFile.unrecognized' });
    expect('refused' in await recognize(VECTORS.files.public.text + ' '.repeat(STEALTH_EXPORT_LIMITS.publicRecordBytes))).toBe(true);
    expect('refused' in await recognize(VECTORS.files.master.text + ' '.repeat(STEALTH_EXPORT_LIMITS.masterFileBytes))).toBe(true);
  });

  it('refuses BOM-prefixed and UTF-16 stealth exports, which are not byte-exact ASCII', async () => {
    const bom = new Uint8Array([0xef, 0xbb, 0xbf]);
    for (const file of valid.filter((f) => f.kind !== 'keystore')) {
      const body = new TextEncoder().encode(file.text);
      expect('refused' in await recognize(new Blob([bom, body]))).toBe(true);
      for (const le of [true, false]) {
        const utf16 = new Uint8Array(2 + file.text.length * 2);
        utf16.set(le ? [0xff, 0xfe] : [0xfe, 0xff]);
        for (let i = 0; i < file.text.length; i++) utf16[2 + 2 * i + (le ? 0 : 1)] = file.text.charCodeAt(i);
        expect('refused' in await recognize(utf16)).toBe(true);
      }
    }
  });

  it('refuses a UTF-16 keystore and accepts a UTF-8 BOM keystore only as the unchanged envelope', async () => {
    const utf16 = new Uint8Array(2 + keystore.length * 2);
    utf16.set([0xff, 0xfe]);
    for (let i = 0; i < keystore.length; i++) utf16[2 + 2 * i] = keystore.charCodeAt(i);
    expect('refused' in await recognize(utf16)).toBe(true);
    // The keystore importer always read files with File.text(), which drops a UTF-8 BOM; keep that format working,
    // and never hand the importer anything but the envelope it validated.
    expect(await recognize(new Blob([new Uint8Array([0xef, 0xbb, 0xbf]), keystore]))).toEqual({ ok: { kind: 'keystore', text: keystore } });
  });

  it('recognizes every supported file unchanged, whatever its name', async () => {
    for (const file of valid) {
      expect(await recognize(file.text, 'x')).toEqual({ ok: { kind: file.kind, text: file.text } });
    }
  });
});
