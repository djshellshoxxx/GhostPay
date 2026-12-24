/** P12 pre-mount hardening: L1 (secrets as SecretBox) and I4 (no public randomness injection). */
import { readFileSync } from 'node:fs';
import { bytesToHex } from '@noble/hashes/utils.js';
import { SecretBox, SecretScope } from '@ghostpay/secret-box';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as api from './index.js';
import { assertNoSecrets, useSecret } from './secrets.js';
import { EphemeralTestReceiptIssuanceRegistry } from './exportGuard.js';
import { createKeyPossession, keyPossessionStatement } from './statements/keyPossession.js';
import {
  createInvoiceFieldAttestation,
  createInvoiceFieldAttestationWithRng,
  invoiceFieldsStatement,
  presentInvoiceFields,
} from './statements/invoiceFields.js';
import { createStealthReceipt, stealthReceiptStatement } from './statements/stealthReceipt.js';
import { SelectiveDisclosureError } from './types.js';
import { SECRET, SECRET_BOX, context } from './testutil/fixtures.testutil.js';
import { NOW, pubHex, sampleInvoice, secretBox, secretKey, seededRng } from './testutil/invoice.testutil.js';
import { makeStealthFixture } from './testutil/stealth.testutil.js';

const hx = (b: Uint8Array): string => bytesToHex(b);
const f = makeStealthFixture('p12-hard');
const fresh = () => ({ ...f.input, registry: new EphemeralTestReceiptIssuanceRegistry() });
const CTX = { audience: 'verifier.example', challenge: `0x${'ab'.repeat(32)}` as const, issuedAt: NOW, expiresAt: NOW + 600 };
const attParams = () => ({
  issuerSecret: secretBox(21),
  holderPublicKey: pubHex(22),
  invoice: sampleInvoice(),
  issuedAt: NOW,
  expiresAt: NOW + 86_400,
});

const codeOf = async (p: () => unknown): Promise<string> => {
  try {
    await p();
  } catch (e) {
    if (e instanceof SelectiveDisclosureError) return e.code;
    throw e;
  }
  return 'none';
};
const bytesOf = (b: SecretBox): Uint8Array => b.use((x) => Uint8Array.from(x));

afterEach(() => vi.restoreAllMocks());

describe('L1 happy paths with SecretBox', () => {
  it('S1 issues a receipt that verifies', async () => {
    const text = await createStealthReceipt(fresh());
    const body = (JSON.parse(text) as { body: unknown }).body;
    expect(stealthReceiptStatement.check(body, { chainId: f.chainId, evidence: { mode: 'crypto-only' } }).ok).toBe(true);
  });
  it('S2 attest + present verify', () => {
    const c = createInvoiceFieldAttestation(attParams());
    const text = presentInvoiceFields({
      attestation: c.attestation,
      openings: c.openings,
      select: ['chainId'],
      holderSecret: secretBox(22),
      context: CTX,
    });
    const body = (JSON.parse(text) as { body: unknown }).body;
    expect(invoiceFieldsStatement.check(body, { issuerPublicKey: pubHex(21) }).ok).toBe(true);
  });
  it('S3 key possession verifies', () => {
    const body = (JSON.parse(createKeyPossession(SECRET_BOX, context())) as { body: unknown }).body;
    expect(keyPossessionStatement.check(body, {}).ok).toBe(true);
  });
});

describe('L1 raw Uint8Array and non-boxes are rejected with BAD_SECRET', () => {
  const raw = (n: number): Uint8Array => secretKey(n);
  it('S3 / S2 issuer / S2 holder', async () => {
    for (const bad of [raw(21), 'x', null, undefined, 5, { use: () => raw(21) }]) {
      expect(await codeOf(() => createKeyPossession(bad as never, context()))).toBe('BAD_SECRET');
      expect(await codeOf(() => createInvoiceFieldAttestation({ ...attParams(), issuerSecret: bad as never }))).toBe('BAD_SECRET');
      const c = createInvoiceFieldAttestation(attParams());
      expect(
        await codeOf(() =>
          presentInvoiceFields({ attestation: c.attestation, openings: c.openings, select: ['chainId'], holderSecret: bad as never, context: CTX }),
        ),
      ).toBe('BAD_SECRET');
    }
  });
  it('S1 viewing and stealth secrets', async () => {
    expect(await codeOf(() => createStealthReceipt({ ...fresh(), viewingSecret: f.viewingSecret as never }))).toBe('BAD_SECRET');
    expect(await codeOf(() => createStealthReceipt({ ...fresh(), stealthSecret: f.stealthSecret as never }))).toBe('BAD_SECRET');
  });
  it('a disposed box is rejected', async () => {
    const b = SecretBox.copyOf(SECRET, { wipeSource: false });
    b.dispose();
    expect(await codeOf(() => createKeyPossession(b, context()))).toBe('BAD_SECRET');
    expect(() => useSecret(b, () => 1)).toThrow(SelectiveDisclosureError);
  });
});

describe('L1 the caller keeps ownership (boxes are used, never taken or disposed)', () => {
  it('contents unchanged and not disposed after every issuer call', async () => {
    const before = {
      view: bytesOf(f.input.viewingSecret),
      stealth: bytesOf(f.input.stealthSecret),
      s3: bytesOf(SECRET_BOX),
    };
    await createStealthReceipt(fresh());
    createKeyPossession(SECRET_BOX, context());
    const issuer = secretBox(21);
    const holder = secretBox(22);
    const c = createInvoiceFieldAttestation({ ...attParams(), issuerSecret: issuer });
    presentInvoiceFields({ attestation: c.attestation, openings: c.openings, select: ['chainId'], holderSecret: holder, context: CTX });
    for (const b of [f.input.viewingSecret, f.input.stealthSecret, SECRET_BOX, issuer, holder]) expect(b.disposed).toBe(false);
    expect(bytesOf(f.input.viewingSecret)).toEqual(before.view);
    expect(bytesOf(f.input.stealthSecret)).toEqual(before.stealth);
    expect(bytesOf(SECRET_BOX)).toEqual(before.s3);
    expect(bytesOf(issuer)).toEqual(secretKey(21));
    expect(bytesOf(holder)).toEqual(secretKey(22));
  });
});

describe('L1 temporaries are wiped', () => {
  /** Spies on `use` (lent copies) and `SecretScope.track` (derived buffers); returns what was seen. */
  function spyBuffers(): { lent: Uint8Array[]; lentNonZero: boolean[]; tracked: Uint8Array[] } {
    const lent: Uint8Array[] = [];
    const lentNonZero: boolean[] = [];
    const tracked: Uint8Array[] = [];
    // eslint-disable-next-line @typescript-eslint/unbound-method
    const realUse = SecretBox.prototype.use;
    vi.spyOn(SecretBox.prototype, 'use').mockImplementation(function (this: SecretBox, fn: (b: Uint8Array) => unknown): never {
      return realUse.call(this, (b: Uint8Array) => {
        lent.push(b);
        lentNonZero.push(b.some((x) => x !== 0));
        return fn(b);
      }) as never;
    });
    // eslint-disable-next-line @typescript-eslint/unbound-method
    const realTrack = SecretScope.prototype.track;
    vi.spyOn(SecretScope.prototype, 'track').mockImplementation(function (this: SecretScope, b: Uint8Array): never {
      tracked.push(b);
      return realTrack.call(this, b) as never;
    });
    return { lent, lentNonZero, tracked };
  }
  const allZero = (bs: Uint8Array[]): boolean => bs.every((b) => b.every((x) => x === 0));

  it('S1: both lent copies and every derived buffer (S, proof, signature) are zero after return, and held live data', async () => {
    const s = spyBuffers();
    const out = await createStealthReceipt(fresh());
    expect(s.lent).toHaveLength(2);
    expect(s.lentNonZero).toEqual([true, true]); // they really carried the secrets
    expect(s.tracked.length).toBeGreaterThanOrEqual(4); // S, c, s, signature
    expect(allZero([...s.lent, ...s.tracked])).toBe(true);
    expect(out).toContain('"signature"'); // the outputs are unaffected by the wipe
  });
  it('S3: lent copy and signature buffer are zero afterwards', () => {
    const s = spyBuffers();
    const text = createKeyPossession(SECRET_BOX, context());
    expect(s.lent).toHaveLength(1);
    expect(s.lentNonZero).toEqual([true]);
    expect(s.tracked.length).toBeGreaterThanOrEqual(1);
    expect(allZero([...s.lent, ...s.tracked])).toBe(true);
    expect(text).toContain('0x');
  });
  it('S2: lent copies, salts and decoys are zero afterwards but openings keep the salt hex', () => {
    const s = spyBuffers();
    const c = createInvoiceFieldAttestation(attParams());
    presentInvoiceFields({ attestation: c.attestation, openings: c.openings, select: ['chainId'], holderSecret: secretBox(22), context: CTX });
    expect(s.lent.length).toBe(4); // issuer pub + sign, holder pub + sign
    expect(s.lentNonZero.every(Boolean)).toBe(true);
    expect(s.tracked.length).toBeGreaterThanOrEqual(c.openings.length);
    expect(allZero([...s.lent, ...s.tracked])).toBe(true);
    expect(c.openings.every((o) => /^0x[0-9a-f]{64}$/.test(o.salt) && o.salt !== `0x${'00'.repeat(32)}`)).toBe(true);
  });
  it('S2: buffers handed to the RNG are wiped even when a later step fails', () => {
    const seen: Uint8Array[] = [];
    const inner = seededRng('w');
    const rng = {
      getRandomValues<T extends ArrayBufferView | null>(a: T): T {
        if (a !== null) seen.push(a as unknown as Uint8Array);
        return inner.getRandomValues(a as never);
      },
    };
    const stuck = { getRandomValues: <T extends ArrayBufferView | null>(a: T): T => { if (a !== null) seen.push(a as unknown as Uint8Array); (a as unknown as Uint8Array).fill(9); return a; } };
    createInvoiceFieldAttestationWithRng({ ...attParams(), rng });
    expect(seen.length).toBeGreaterThan(1);
    expect(allZero(seen)).toBe(true);
    seen.length = 0;
    expect(() => createInvoiceFieldAttestationWithRng({ ...attParams(), rng: stuck })).toThrow(SelectiveDisclosureError);
    expect(seen.length).toBeGreaterThan(0);
    expect(allZero(seen)).toBe(true);
  });
  it('S1: the random nonce aux buffers are wiped too', async () => {
    const seen: Uint8Array[] = [];
    const real: <T extends ArrayBufferView>(a: T) => T = crypto.getRandomValues.bind(crypto);
    vi.spyOn(crypto, 'getRandomValues').mockImplementation(((a: ArrayBufferView | null) => {
      // noble's own scalar-blinding calls also land here; keep only the DLEQ nonce aux.
      if (a !== null && /dleq\.ts/.test(new Error().stack ?? '') && !(new Error().stack ?? '').includes('@noble')) seen.push(a as unknown as Uint8Array);
      return real(a as Uint8Array);
    }));
    await createStealthReceipt(fresh());
    expect(seen).toHaveLength(1);
    expect(allZero(seen)).toBe(true);
  });
});

describe('L1 errors never include secret bytes', () => {
  it('failures across all issuers carry only the fixed message', async () => {
    const wrong = SecretBox.copyOf(Uint8Array.from({ length: 32 }, (_, i) => i + 1), { label: 'leaky-label' });
    const secrets = [hx(secretKey(21)), hx(secretKey(22)), hx(SECRET), hx(f.viewingSecret), hx(f.stealthSecret), hx(bytesOf(wrong))];
    const run: (() => unknown)[] = [
      () => createKeyPossession(wrong, { ...context(), audience: '' }),
      () => createKeyPossession(Uint8Array.from(SECRET) as never, context()),
      () => createInvoiceFieldAttestation({ ...attParams(), issuerSecret: wrong, expiresAt: 1 }),
      () => createInvoiceFieldAttestation({ ...attParams(), issuerSecret: SecretBox.copyOf(new Uint8Array(32)) }),
      () => createStealthReceipt({ ...fresh(), viewingSecret: wrong }),
      () => createStealthReceipt({ ...fresh(), stealthSecret: wrong }),
      () => createStealthReceipt({ ...fresh(), viewingSecret: f.viewingSecret as never }),
    ];
    for (const r of run) {
      let err: unknown;
      try {
        await r();
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(SelectiveDisclosureError);
      const e = err as SelectiveDisclosureError;
      expect(e.message).toMatch(/^Selective disclosure operation failed \(\w+\)\.$/);
      const dump = `${e.message}${e.stack ?? ''}${JSON.stringify(e)}${String(e)}`.toLowerCase();
      for (const s of secrets) expect(dump).not.toContain(s);
      expect(dump).not.toContain('leaky-label');
    }
  });
  it('assertNoSecrets maps a SecretBox in an output to BAD_INPUT', () => {
    expect(() => assertNoSecrets({ a: [SECRET_BOX] })).toThrow(SelectiveDisclosureError);
    expect(() => assertNoSecrets({ a: 'fine' })).not.toThrow();
  });
});

describe('I4 no public randomness injection', () => {
  it('index exports no rng/aux entry points', () => {
    const names = Object.keys(api);
    expect(names).toContain('createInvoiceFieldAttestation');
    expect(names).toContain('createStealthReceipt');
    for (const n of names) expect(n).not.toMatch(/rng|aux|random|withnonce|proveDleq/i);
    const src = readFileSync(new URL('./index.ts', import.meta.url), 'utf8');
    expect(src).not.toMatch(/WithRng|WithAux|proveDleq|buildStealthReceipt|\brng\b|\baux\b/);
  });
  it('public S2 issuer rejects an rng/aux key and never calls it', () => {
    const rng = { getRandomValues: vi.fn() };
    for (const extra of [{ rng }, { aux: new Uint8Array(32) }]) {
      expect(() => createInvoiceFieldAttestation({ ...attParams(), ...extra })).toThrow(SelectiveDisclosureError);
    }
    expect(rng.getRandomValues).not.toHaveBeenCalled();
    expect(() => createInvoiceFieldAttestation(null as never)).toThrow(SelectiveDisclosureError);
  });
  it('public S1 issuer rejects an aux/rng key', async () => {
    expect(await codeOf(() => createStealthReceipt({ ...fresh(), aux: new Uint8Array(32) } as never))).toBe('BAD_INPUT');
    expect(await codeOf(() => createStealthReceipt({ ...fresh(), rng: {} } as never))).toBe('BAD_INPUT');
    expect(await codeOf(() => createStealthReceipt(null as never))).toBe('BAD_INPUT');
  });
  it('public issuance is non-deterministic (platform CSPRNG)', async () => {
    const a = createInvoiceFieldAttestation(attParams());
    const b = createInvoiceFieldAttestation(attParams());
    expect(a.openings[0]?.salt).not.toBe(b.openings[0]?.salt);
    expect(await createStealthReceipt(fresh())).not.toBe(await createStealthReceipt(fresh()));
  });
});
