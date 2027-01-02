/**
 * Parse failures that get their own class: an unsigned link, a newer version, and local cryptography that could not
 * run. Every case here is rejected either way; only the class, code and message differ. The neighbouring cases pin
 * that malformed, tampered and wrong-passphrase inputs keep their previous codes.
 */
import { gcm } from '@noble/ciphers/aes.js';
import { scrypt } from '@noble/hashes/scrypt.js';
import { bytesToHex, concatBytes, hexToBytes, utf8ToBytes } from '@noble/hashes/utils.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  FRAGMENT_PREFIX,
  isNewerInvoiceFragment,
  InvoiceError,
  SchemaError,
  UnsupportedError,
  canonicalize,
  decodeBase64Url,
  encodeBase64Url,
  encodeFragment,
  openFragment,
  parseFragment,
} from './index.js';
import { SIGNER, sampleSigned } from './fixtures.testutil.js';
import { buildPassphraseAad } from './passphrase.js';

const kdf = vi.hoisted(() => ({ rejects: undefined as Error | undefined }));
vi.mock('@noble/hashes/scrypt.js', async (load) => {
  const actual = await load<typeof import('@noble/hashes/scrypt.js')>();
  return {
    ...actual,
    scryptAsync: (...args: Parameters<typeof actual.scryptAsync>) =>
      kdf.rejects === undefined ? actual.scryptAsync(...args) : Promise.reject(kdf.rejects),
  };
});

type Mode = 'none' | 'A256GCM' | 'A256GCM-PW';
const MODES: readonly Mode[] = ['none', 'A256GCM', 'A256GCM-PW'];
const PASS = 'correct horse battery staple';
const good = sampleSigned();

const fragmentOf = (body: unknown): string => FRAGMENT_PREFIX + encodeBase64Url(utf8ToBytes(canonicalize(body)));
const bodyOf = (fragment: string): Record<string, unknown> =>
  JSON.parse(new TextDecoder().decode(decodeBase64Url(fragment.slice(FRAGMENT_PREFIX.length)))) as Record<string, unknown>;

interface Craft {
  /** Invoice fields to add or replace. */
  readonly invoice?: Record<string, unknown>;
  /** `null` leaves `sig` out. */
  readonly sig?: unknown;
  /** Extra fields beside `sig`. */
  readonly extra?: Record<string, unknown>;
}

/** Builds a fragment with independent AES-GCM, so changed contents still authenticate. */
function craft(mode: Mode, { invoice = {}, sig = good.signature, extra = {} }: Craft = {}): string {
  const inv = { ...good.invoice, ...invoice };
  const signature = sig === null ? {} : { sig };
  if (mode === 'none') return fragmentOf({ alg: mode, inv, ...signature, ...extra });
  const nonce = new Uint8Array(12).fill(9);
  if (mode === 'A256GCM-PW') {
    const salt = new Uint8Array(16).fill(8);
    const params = { N: 1 << 15, r: 8, p: 1 };
    const key = scrypt(utf8ToBytes(PASS), salt, { ...params, dkLen: 32 });
    const aad = buildPassphraseAad(good.invoice.chainId, SIGNER, params, salt);
    const ct = gcm(key, nonce, aad).encrypt(utf8ToBytes(canonicalize({ inv, ...signature, ...extra })));
    return fragmentOf({ alg: mode, chainId: good.invoice.chainId, signer: SIGNER,
      kdf: { ...params, s: encodeBase64Url(salt) }, enc: { n: encodeBase64Url(nonce), c: encodeBase64Url(ct) } });
  }
  const { lineItems, memo, ...pub } = inv;
  const key = new Uint8Array(32).fill(7);
  const chain = new Uint8Array(8);
  new DataView(chain.buffer).setBigUint64(0, BigInt(good.invoice.chainId));
  const aad = concatBytes(utf8ToBytes('GPI1'), chain, hexToBytes(SIGNER));
  const ct = gcm(key, nonce, aad).encrypt(utf8ToBytes(canonicalize({ lineItems, memo })));
  return fragmentOf({ alg: mode, pub, enc: { k: bytesToHex(key), n: bytesToHex(nonce), c: bytesToHex(ct) },
    ...signature, ...extra });
}

const withPass = (mode: Mode): { passphrase?: string } => (mode === 'A256GCM-PW' ? { passphrase: PASS } : {});

async function failure(promise: Promise<unknown>): Promise<InvoiceError> {
  const error: unknown = await promise.then(
    () => { throw new Error('expected a rejection'); },
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(InvoiceError);
  const { message } = error as InvoiceError;
  for (const secret of [PASS, good.signature, good.invoice.metaAddress]) expect(message).not.toContain(secret);
  return error as InvoiceError;
}

afterEach(() => {
  vi.unstubAllGlobals();
  kdf.rejects = undefined;
});

describe.each(MODES)('classified parse failures (%s)', (mode) => {
  it('the crafted control fragment verifies', async () => {
    expect((await parseFragment(craft(mode), withPass(mode))).verification.signatureValid).toBe(true);
  });

  it('names a link without a signature, under any signer policy, and stays a schema violation', async () => {
    const fragment = craft(mode, { sig: null });
    for (const run of [
      () => parseFragment(fragment, withPass(mode)),
      () => openFragment(fragment, { ...withPass(mode), pinnedSigners: [SIGNER], requirePinnedSigner: true }),
    ]) {
      const error = await failure(run());
      expect(error).toMatchObject({ name: 'MissingSignatureError', code: 'MISSING_SIGNATURE', path: 'sig' });
      expect(error).toBeInstanceOf(SchemaError);
    }
  });

  it('does not report a missing signature when anything else is wrong with the field set', async () => {
    const error = await failure(parseFragment(craft(mode, { sig: null, extra: { other: 1 } }), withPass(mode)));
    expect(error.code).toBe('SCHEMA');
  });

  it('keeps a present but malformed signature as a schema violation at sig', async () => {
    for (const sig of ['', 'xx', 7, good.signature.toUpperCase(), `${good.signature}00`]) {
      const error = await failure(parseFragment(craft(mode, { sig }), withPass(mode)));
      expect(error).toMatchObject({ code: 'SCHEMA', path: 'sig' });
    }
  });

  it('names an invoice version above 2, also when it carries fields this version does not know', async () => {
    for (const invoice of [{ v: 3 }, { v: 4, somethingNew: 'x' }]) {
      const error = await failure(parseFragment(craft(mode, { invoice }), withPass(mode)));
      expect(error).toMatchObject({ name: 'NewerVersionError', code: 'NEWER_VERSION' });
    }
  });

  it('keeps other bad version values as schema violations', async () => {
    for (const v of [0, '3', null, 2]) {
      const error = await failure(parseFragment(craft(mode, { invoice: { v } }), withPass(mode)));
      expect(error.code).toBe('SCHEMA');
    }
  });
});

describe('authentication still comes before the version check', () => {
  it('reports a tampered A256GCM ciphertext as a decryption failure', async () => {
    const body = bodyOf(craft('A256GCM', { invoice: { v: 3 } }));
    const enc = body['enc'] as { c: string };
    enc.c = (enc.c.startsWith('0') ? '1' : '0') + enc.c.slice(1);
    expect((await failure(parseFragment(fragmentOf(body)))).code).toBe('DECRYPT');
  });

  it('reports a wrong passphrase as before', async () => {
    const fragment = craft('A256GCM-PW', { invoice: { v: 3 } });
    expect((await failure(parseFragment(fragment, { passphrase: 'a different passphrase' }))).code).toBe('PASSPHRASE');
  });

  it('reports newer private fields of an authenticated A256GCM link as a newer version', async () => {
    const body = bodyOf(craft('A256GCM'));
    const enc = body['enc'] as { k: string; n: string; c: string };
    const chain = new Uint8Array(8);
    new DataView(chain.buffer).setBigUint64(0, BigInt(good.invoice.chainId));
    const aad = concatBytes(utf8ToBytes('GPI1'), chain, hexToBytes(SIGNER));
    const priv = utf8ToBytes(canonicalize({ lineItems: [], somethingNew: 'x' }));
    enc.c = bytesToHex(gcm(hexToBytes(enc.k), hexToBytes(enc.n), aad).encrypt(priv));
    (body['pub'] as Record<string, unknown>)['v'] = 3;
    expect((await failure(parseFragment(fragmentOf(body)))).code).toBe('NEWER_VERSION');
  });
});

describe('newer link versions', () => {
  it('names a version above 1 without decoding its payload', async () => {
    for (const version of ['2', '3', '10', '100']) {
      for (const run of [parseFragment, openFragment]) {
        const error = await failure(run(`#gpi=v${version}.!!not-base64`));
        expect(error).toMatchObject({ name: 'NewerVersionError', code: 'NEWER_VERSION' });
      }
    }
  });

  it('keeps every other prefix a format error', async () => {
    for (const fragment of ['#gpi=v0.abc', '#gpi=v01.abc', '#gpi=v2', '#gpi=v1', '#gpi=V2.abc', '#GPI=v2.abc', ' #gpi=v2.abc', 'gpi=v2.abc']) {
      expect((await failure(parseFragment(fragment))).code).toBe('FRAGMENT_FORMAT');
      expect(isNewerInvoiceFragment(fragment)).toBe(false);
    }
  });

  it('lets a caller recognise a newer link before parsing it', () => {
    for (const version of ['2', '3', '10', '100']) expect(isNewerInvoiceFragment(`#gpi=v${version}.!!not-base64`)).toBe(true);
    expect(isNewerInvoiceFragment(`${FRAGMENT_PREFIX}abc`)).toBe(false);
  });
});

describe('local cryptography that could not run', () => {
  const encrypted: readonly Mode[] = ['A256GCM', 'A256GCM-PW'];
  const unavailable = async (promise: Promise<unknown>): Promise<void> => {
    expect(await failure(promise)).toMatchObject({ name: 'VerificationUnavailableError', code: 'VERIFICATION_UNAVAILABLE' });
  };

  it('names missing Web Crypto, while a plaintext link and an unknown algorithm are unaffected', async () => {
    const plain = craft('none');
    const fragments = encrypted.map((mode) => [mode, craft(mode)] as const);
    const unknownAlg = fragmentOf({ alg: 'dir', inv: good.invoice, sig: good.signature });
    vi.stubGlobal('crypto', undefined);
    for (const [mode, fragment] of fragments) await unavailable(parseFragment(fragment, withPass(mode)));
    expect((await parseFragment(plain)).verification.signatureValid).toBe(true);
    const pinned = await parseFragment(plain, { pinnedSigners: [SIGNER], requirePinnedSigner: true });
    expect(pinned.verification).toEqual({ signatureValid: true, signerPinned: true });
    expect((await failure(parseFragment(unknownAlg))).code).toBe('UNSUPPORTED');
  });

  it('names missing Web Crypto when encoding too', async () => {
    vi.stubGlobal('crypto', { getRandomValues: crypto.getRandomValues.bind(crypto) });
    await unavailable(encodeFragment(good, { encrypt: true }));
  });

  it.each(encrypted)('names a failed key import and hides the provider text (%s)', async (mode) => {
    const fragment = craft(mode);
    vi.stubGlobal('crypto', { subtle: { importKey: () => Promise.reject(new Error(PASS)) } });
    await unavailable(parseFragment(fragment, withPass(mode)));
  });

  it.each(encrypted)('names an aborted or unsupported decrypt, not a damaged link (%s)', async (mode) => {
    const fragment = craft(mode);
    for (const name of ['AbortError', 'NotSupportedError']) {
      vi.stubGlobal('crypto', { subtle: {
        importKey: () => Promise.resolve({}),
        decrypt: () => Promise.reject(new DOMException('provider text', name)),
      } });
      await unavailable(parseFragment(fragment, withPass(mode)));
    }
  });

  it.each([['A256GCM', 'DECRYPT'], ['A256GCM-PW', 'PASSPHRASE']] as const)(
    'keeps every other decrypt failure as before (%s)', async (mode, code) => {
      const fragment = craft(mode);
      for (const reason of [new DOMException('provider text', 'OperationError'), new Error('provider text'), undefined]) {
        vi.stubGlobal('crypto', { subtle: {
          importKey: () => Promise.resolve({}),
          decrypt: vi.fn().mockRejectedValue(reason),
        } });
        expect((await failure(parseFragment(fragment, withPass(mode)))).code).toBe(code);
      }
    });

  it('names a key derivation that could not run, not a wrong passphrase', async () => {
    const fragment = craft('A256GCM-PW');
    kdf.rejects = new RangeError('Array buffer allocation failed');
    await unavailable(parseFragment(fragment, { passphrase: PASS }));
  });

  it('keeps a typed error from the derivation path as it was', async () => {
    const fragment = craft('A256GCM-PW');
    kdf.rejects = new UnsupportedError();
    expect((await failure(parseFragment(fragment, { passphrase: PASS }))).code).toBe('UNSUPPORTED');
  });
});
