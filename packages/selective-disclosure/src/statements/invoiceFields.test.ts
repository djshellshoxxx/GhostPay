/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-call */
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { bytesToNumberBE, numberToBytesBE } from '@noble/curves/utils.js';
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { invoiceDigest, parseStrictJson, type Invoice } from '@ghostpay/invoice-schema';
import { CURVE_ORDER, canonicalBytes, parseHex, toHex } from '../encoding.js';
import { createVerifier } from '../verify.js';
import { SelectiveDisclosureError, ENVELOPE_SCHEMA, type HexString, type StatementContext } from '../types.js';
import { SecretBox } from '@ghostpay/secret-box';
import { NOW, pubHex, sampleInvoice, secretBox, secretKey, seededRng } from '../testutil/invoice.testutil.js';
import {
  checkInvoiceCommitment,
  createInvoiceFieldAttestationWithRng as createInvoiceFieldAttestation,
  fieldDigest,
  invoiceFieldLeaves,
  invoiceFieldsStatement as stmt,
  isValidFieldPath,
  presentInvoiceFields,
  type CreatedAttestation,
} from './invoiceFields.js';

const ISSUER = secretBox(21);
const HOLDER = secretBox(22);
const OTHER = secretBox(23);
const ISSUER_PUB = pubHex(21);
const HOLDER_PUB = pubHex(22);
const OTHER_PUB = pubHex(23);
const CTX: StatementContext = {
  audience: 'verifier.example',
  challenge: `0x${'ab'.repeat(32)}`,
  issuedAt: NOW,
  expiresAt: NOW + 600,
};
const EXP = { issuerPublicKey: ISSUER_PUB };

function make(seed = 'a', invoice: Invoice = sampleInvoice()): CreatedAttestation {
  return createInvoiceFieldAttestation({
    issuerSecret: ISSUER,
    holderPublicKey: HOLDER_PUB,
    invoice,
    issuedAt: NOW,
    expiresAt: NOW + 86_400,
    rng: seededRng(seed),
  });
}

function present(c: CreatedAttestation, select: string[], ctx = CTX, holder = HOLDER): string {
  return presentInvoiceFields({ attestation: c.attestation, openings: c.openings, select, holderSecret: holder, context: ctx });
}

type Body = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const bodyOf = (text: string): Body => (parseStrictJson(text) as Body)['body'] as Body;
const clone = (b: Body): Body => JSON.parse(JSON.stringify(b)) as Body;
const SELECT = ['fiat.currency', 'chainId', 'lineItems[1].description'];

function reason(body: unknown, exp: unknown = EXP): string {
  const r = stmt.check(body, exp as typeof EXP);
  return r.ok ? 'OK' : r.reason;
}

describe('invoiceFieldLeaves', () => {
  it('flattens a real invoice deterministically, sorted, scalars only', () => {
    const inv = sampleInvoice();
    const leaves = invoiceFieldLeaves(inv);
    const paths = leaves.map((l) => l.path);
    expect(paths).toEqual([...paths].sort());
    expect(new Set(paths).size).toBe(paths.length);
    expect(paths).toContain('lineItems[0].description');
    expect(paths).toContain('quote.maxSlippageBps');
    expect(paths).toContain('amountPolicy.mode');
    expect(leaves.find((l) => l.path === 'chainId')?.value).toBe(8453);
    expect(leaves.find((l) => l.path === 'memo')?.value).toBe('Thanks! Ref #42');
    expect(invoiceFieldLeaves(inv)).toEqual(leaves);
    for (const l of leaves) expect(['string', 'number', 'boolean']).toContain(typeof l.value);
  });

  it('represents v2 bufferPolicy and omits absent memo', () => {
    const v2 = sampleInvoice({ bufferPolicy: { accepted: true, maxWei: '1000', minWei: '10', refund: 'none' } });
    const paths = invoiceFieldLeaves(v2).map((l) => l.path);
    expect(paths).toContain('bufferPolicy.accepted');
    expect(invoiceFieldLeaves(v2).find((l) => l.path === 'bufferPolicy.accepted')?.value).toBe(true);
    const { memo: _m, ...noMemo } = sampleInvoice();
    void _m;
    expect(invoiceFieldLeaves(noMemo as Invoice).some((l) => l.path === 'memo')).toBe(false);
  });

  it('rejects invalid invoices', () => {
    const inv = { ...sampleInvoice(), chainId: -1 } as Invoice;
    expect(() => invoiceFieldLeaves(inv)).toThrow(SelectiveDisclosureError);
  });

  it('max-size invoice (50 line items) exceeds 120 leaves: BAD_INPUT', () => {
    const items = Array.from({ length: 50 }, (_, i) => ({ description: `item ${i}`, quantity: '1', unitMinorUnits: '1' }));
    const big = sampleInvoice({ lineItems: items });
    expect(invoiceFieldLeaves(big).length).toBeGreaterThan(120);
    expect(() => make('big', big)).toThrow(/BAD_INPUT/);
  });
});

describe('invoice commitment (P12F-004)', () => {
  it('never puts the unsalted invoice digest in a presentation, even with all but one field disclosed', () => {
    const inv = sampleInvoice();
    const c = make('a', inv);
    const digestHex = toHex(invoiceDigest(inv)).slice(2);
    const paths = c.openings.map((o) => o.path);
    // Every leaf but one is disclosed: with the raw digest signed in, the verifier could enumerate the hidden
    // leaf's value against it. Only the salted commitment may appear.
    const text = present(c, paths.slice(0, Math.min(paths.length - 1, 64)));
    expect(text.toLowerCase()).not.toContain(digestHex);
    expect(JSON.stringify(c.attestation).toLowerCase()).not.toContain(digestHex);
    expect(c.attestation.payload.invoiceCommitment).not.toBe(toHex(invoiceDigest(inv)));
  });
  it('gives two issuances of the same invoice unlinkable commitments', () => {
    const inv = sampleInvoice();
    const a = make('a', inv);
    const b = make('b', inv);
    expect(a.invoiceOpening.invoiceDigest).toBe(b.invoiceOpening.invoiceDigest);
    expect(a.attestation.payload.invoiceCommitment).not.toBe(b.attestation.payload.invoiceCommitment);
    expect(checkInvoiceCommitment(a.attestation.payload.invoiceCommitment, b.invoiceOpening)).toBe(false);
  });
  it('rejects malformed or mismatching openings', () => {
    const c = make('a');
    const com = c.attestation.payload.invoiceCommitment;
    const o = c.invoiceOpening;
    expect(checkInvoiceCommitment(com, o)).toBe(true);
    expect(checkInvoiceCommitment(com.toUpperCase(), o)).toBe(false);
    expect(checkInvoiceCommitment('0x00', o)).toBe(false);
    expect(checkInvoiceCommitment(com, null)).toBe(false);
    expect(checkInvoiceCommitment(com, { ...o, extra: 1 })).toBe(false);
    expect(checkInvoiceCommitment(com, { salt: '0x00', invoiceDigest: o.invoiceDigest })).toBe(false);
    expect(checkInvoiceCommitment(com, { salt: o.salt, invoiceDigest: `0x${'44'.repeat(32)}` })).toBe(false);
    expect(checkInvoiceCommitment(com, { salt: `0x${'55'.repeat(32)}`, invoiceDigest: o.invoiceDigest })).toBe(false);
  });
  it('returns false, never throws, when reading the opening throws (R1-03)', () => {
    const com = make('a').attestation.payload.invoiceCommitment;
    const getter = Object.defineProperty({ invoiceDigest: `0x${'44'.repeat(32)}` }, 'salt', {
      enumerable: true,
      get() {
        throw new Error('boom');
      },
    });
    const proxy = new Proxy(
      {},
      {
        ownKeys() {
          throw new Error('boom');
        },
      },
    );
    expect(checkInvoiceCommitment(com, getter)).toBe(false);
    expect(checkInvoiceCommitment(com, proxy)).toBe(false);
  });
});

describe('end to end', () => {
  it('create -> present -> check is valid and matches invoice-schema digest', () => {
    const inv = sampleInvoice();
    const c = make('a', inv);
    expect(c.invoiceOpening.invoiceDigest).toBe(toHex(invoiceDigest(inv)));
    expect(checkInvoiceCommitment(c.attestation.payload.invoiceCommitment, c.invoiceOpening)).toBe(true);
    expect(c.attestation.payload.issuerPublicKey).toBe(ISSUER_PUB);
    const text = present(c, SELECT);
    const env = parseStrictJson(text) as Body;
    expect(env['schema']).toBe(ENVELOPE_SCHEMA);
    expect(env['statement']).toBe('ghostpay.sd.invoice-fields');
    expect(env['version']).toBe(1);
    expect(env['method']).toBe('salted-commitment+signature');
    expect(text.length).toBeLessThan(stmt.maxEnvelopeChars);
    const r = stmt.check(env['body'], EXP);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.established).toEqual(['issuer-attested-fields', 'holder-presentation-binding', 'audience-challenge-binding']);
    expect(r.notAfterSec).toBe(NOW + 86_400);
    expect(r.context).toEqual(CTX);
    expect(r.disclosed).toEqual({
      statement: 'ghostpay.sd.invoice-fields',
      issuerPublicKey: ISSUER_PUB,
      holderPublicKey: HOLDER_PUB,
      invoiceCommitment: c.attestation.payload.invoiceCommitment,
      fields: [
        { path: 'chainId', value: 8453 },
        { path: 'fiat.currency', value: 'USD' },
        { path: 'lineItems[1].description', value: 'Café — état des lieux' },
      ],
    });
  });

  it('module metadata', () => {
    expect(stmt.id).toBe('ghostpay.sd.invoice-fields');
    expect(stmt.version).toBe(1);
    expect(stmt.method).toBe('salted-commitment+signature');
    expect(stmt.maxEnvelopeChars).toBe(65_536);
    expect(stmt.notEstablished).toEqual([
      'invoice-paid',
      'invoice-valid-or-unexpired',
      'invoice-correspondence',
      'real-world-identity',
      'undisclosed-field-values',
      'absence-of-other-fields',
      'completeness',
    ]);
  });

  it('custom leaves form works and requiredPaths pass', () => {
    const c = createInvoiceFieldAttestation({
      issuerSecret: ISSUER,
      holderPublicKey: HOLDER_PUB,
      invoiceDigest: `0x${'11'.repeat(32)}`,
      leaves: [
        { path: 'b', value: null },
        { path: 'a', value: true },
      ],
      issuedAt: NOW,
      expiresAt: NOW + 10,
      rng: seededRng('c'),
    });
    expect(c.openings.map((o) => o.path)).toEqual(['a', 'b']);
    const b = bodyOf(present(c, ['b']));
    expect(stmt.check(b, { ...EXP, requiredPaths: ['b'] }).ok).toBe(true);
    expect(reason(b, { ...EXP, requiredPaths: ['a'] })).toBe('MISSING_REQUIRED_FIELD');
  });

  it('same seed is deterministic; different seed changes digests', () => {
    expect(make('x').attestation).toEqual(make('x').attestation);
    expect(make('x').attestation.payload.fieldDigests).not.toEqual(make('y').attestation.payload.fieldDigests);
  });

  it('default rng works', () => {
    const c = createInvoiceFieldAttestation({
      issuerSecret: ISSUER,
      holderPublicKey: HOLDER_PUB,
      invoice: sampleInvoice(),
      issuedAt: NOW,
      expiresAt: NOW + 5,
    });
    expect(stmt.check(bodyOf(present(c, ['chainId'])), EXP).ok).toBe(true);
  });
});

describe('padding and openings', () => {
  it('digest count is a multiple of 8, 1..128, sorted unique; openings equal leaf count only', () => {
    for (const n of [1, 7, 8, 9, 16, 120]) {
      const leaves = Array.from({ length: n }, (_, i) => ({ path: `f${String(i).padStart(3, '0')}`, value: i }));
      const c = createInvoiceFieldAttestation({
        issuerSecret: ISSUER,
        holderPublicKey: HOLDER_PUB,
        invoiceDigest: `0x${'22'.repeat(32)}`,
        leaves,
        issuedAt: NOW,
        expiresAt: NOW + 5,
        rng: seededRng(`p${n}`),
      });
      const d = c.attestation.payload.fieldDigests;
      expect(d.length).toBe(Math.ceil(n / 8) * 8);
      expect(d.length).toBeLessThanOrEqual(128);
      expect(d).toEqual([...new Set(d)].sort());
      expect(c.openings.length).toBe(n);
    }
  });

  it('leaf count bounds 0 and 121 rejected', () => {
    const mk = (n: number) =>
      createInvoiceFieldAttestation({
        issuerSecret: ISSUER,
        holderPublicKey: HOLDER_PUB,
        invoiceDigest: `0x${'22'.repeat(32)}`,
        leaves: Array.from({ length: n }, (_, i) => ({ path: `f${String(i).padStart(3, '0')}`, value: i })),
        issuedAt: NOW,
        expiresAt: NOW + 5,
        rng: seededRng('n'),
      });
    expect(() => mk(0)).toThrow(SelectiveDisclosureError);
    expect(() => mk(121)).toThrow(SelectiveDisclosureError);
    expect(() => mk(120)).not.toThrow();
  });

  it('presentation reveals nothing about the decoy/real split beyond the multiple of 8', () => {
    const a = make('a');
    const text = present(a, ['chainId']);
    const body = bodyOf(text);
    expect(body['attestation'].payload.fieldDigests.length % 8).toBe(0);
    expect(body['disclosures']).toHaveLength(1);
    expect(Object.keys(body['disclosures'][0]).sort()).toEqual(['path', 'salt', 'value']);
  });
});

describe('check: failure reasons', () => {
  const c = make('a');
  const good = bodyOf(present(c, SELECT));
  const mutated = (f: (b: Body) => void): Body => {
    const b = clone(good);
    f(b);
    return b;
  };

  it('baseline valid', () => expect(reason(good)).toBe('OK'));

  it('BODY_SCHEMA: shapes', () => {
    for (const b of [
      null,
      [],
      'x',
      mutated((b) => (b['extra'] = 1)),
      mutated((b) => delete b['context']),
      mutated((b) => (b['attestation'].extra = 1)),
      mutated((b) => (b['attestation'].payload.extra = 1)),
      mutated((b) => (b['attestation'].payload.statement = 'ghostpay.sd.key-possession')),
      mutated((b) => (b['attestation'].payload.version = 2)),
      mutated((b) => (b['attestation'].payload.issuerPublicKey = b['attestation'].payload.issuerPublicKey.toUpperCase())),
      mutated((b) => (b['attestation'].payload.invoiceCommitment = '0x00')),
      mutated((b) => (b['attestation'].signature = '0x00')),
      mutated((b) => (b['holderSignature'] = '0x00')),
      mutated((b) => (b['attestation'].payload.issuedAt = b['attestation'].payload.expiresAt)),
      mutated((b) => (b['attestation'].payload.expiresAt = b['attestation'].payload.issuedAt + 31_622_401)),
      mutated((b) => (b['attestation'].payload.issuedAt = 1.5)),
      mutated((b) => (b['attestation'].payload.fieldDigests = [])),
      mutated((b) => b['attestation'].payload.fieldDigests.reverse()),
      mutated((b) => (b['attestation'].payload.fieldDigests[1] = b['attestation'].payload.fieldDigests[0])),
      mutated((b) => b['attestation'].payload.fieldDigests.push(`0x${'ff'.repeat(32)}`, ...Array(128).fill(`0x${'ff'.repeat(32)}`))),
      mutated((b) => (b['disclosures'] = [])),
      mutated((b) => b['disclosures'].reverse()),
      mutated((b) => b['disclosures'].push(b['disclosures'][0])),
      mutated((b) => (b['disclosures'][0].extra = 1)),
      mutated((b) => (b['disclosures'][0].salt = '0x00')),
      mutated((b) => (b['disclosures'][0].path = 'Bad Path')),
      mutated((b) => (b['disclosures'][0].value = { a: 1 })),
      mutated((b) => (b['disclosures'][0].value = -1)),
      mutated((b) => (b['disclosures'][0].value = 'x'.repeat(1025))),
      mutated((b) => (b['context'].audience = '')),
    ])
      expect(reason(b)).toBe('BODY_SCHEMA');
  });

  it('more than 64 disclosures is BODY_SCHEMA', () => {
    const b = mutated((b) => {
      b['disclosures'] = Array.from({ length: 65 }, (_, i) => ({
        salt: `0x${'00'.repeat(32)}`,
        path: `f${String(i).padStart(3, '0')}`,
        value: 1,
      }));
    });
    expect(reason(b)).toBe('BODY_SCHEMA');
  });

  it('BAD_CONTEXT: bad expectations', () => {
    for (const e of [
      null,
      {},
      { issuerPublicKey: '0x00' },
      { issuerPublicKey: `0x02${'00'.repeat(32)}` }, // not on curve
      { ...EXP, extra: 1 },
      { ...EXP, requiredPaths: ['BAD'] },
      { ...EXP, requiredPaths: 'chainId' },
      { ...EXP, requiredPaths: Array.from({ length: 65 }, (_, i) => `f${i}`) },
    ])
      expect(reason(good, e)).toBe('BAD_CONTEXT');
  });

  it('PIN_MISMATCH: unpinned / other issuer', () => {
    expect(reason(good, { issuerPublicKey: OTHER_PUB })).toBe('PIN_MISMATCH');
  });

  it('swapped attestation from other issuer: pin mismatch, or signature invalid when key claim is forged', () => {
    const other = createInvoiceFieldAttestation({
      issuerSecret: OTHER,
      holderPublicKey: HOLDER_PUB,
      invoice: sampleInvoice(),
      issuedAt: NOW,
      expiresAt: NOW + 86_400,
      rng: seededRng('a'),
    });
    const swapped = mutated((b) => (b['attestation'] = JSON.parse(JSON.stringify(other.attestation))));
    expect(reason(swapped)).toBe('PIN_MISMATCH');
    // other issuer's signature under the pinned issuer's claimed key
    const forged = mutated((b) => (b['attestation'].signature = other.attestation.signature));
    expect(reason(forged)).toBe('SIGNATURE_INVALID');
    // payload re-claiming pinned key but still signed by other
    const reclaim = clone({ attestation: other.attestation, disclosures: good['disclosures'], context: CTX, holderSignature: good['holderSignature'] });
    reclaim['attestation'].payload.issuerPublicKey = ISSUER_PUB;
    expect(reason(reclaim)).toBe('SIGNATURE_INVALID');
  });

  it('SIGNATURE_INVALID: payload edits break issuer signature', () => {
    expect(reason(mutated((b) => (b['attestation'].payload.expiresAt += 1)))).toBe('SIGNATURE_INVALID');
    expect(reason(mutated((b) => (b['attestation'].payload.invoiceCommitment = `0x${'33'.repeat(32)}`)))).toBe('SIGNATURE_INVALID');
    expect(reason(mutated((b) => (b['attestation'].payload.holderPublicKey = OTHER_PUB)))).toBe('SIGNATURE_INVALID');
    expect(reason(mutated((b) => (b['attestation'].payload.fieldDigests[0] = `0x${'00'.repeat(32)}`)))).toBe('SIGNATURE_INVALID');
  });

  it('high-s issuer signature rejected', () => {
    const b = mutated((b) => {
      const sig = parseHex(b['attestation'].signature, 64) as Uint8Array;
      const s = bytesToNumberBE(sig.subarray(32));
      expect(s <= CURVE_ORDER >> 1n).toBe(true);
      const flipped = new Uint8Array(sig);
      flipped.set(numberToBytesBE(CURVE_ORDER - s, 32), 32);
      b['attestation'].signature = toHex(flipped);
    });
    expect(reason(b)).toBe('SIGNATURE_INVALID');
  });

  it('high-s holder signature rejected', () => {
    const b = mutated((b) => {
      const sig = parseHex(b['holderSignature'], 64) as Uint8Array;
      const s = bytesToNumberBE(sig.subarray(32));
      const flipped = new Uint8Array(sig);
      flipped.set(numberToBytesBE(CURVE_ORDER - s, 32), 32);
      b['holderSignature'] = toHex(flipped);
    });
    expect(reason(b)).toBe('SIGNATURE_INVALID');
  });

  it('COMMITMENT_MISMATCH: altered value, path, salt', () => {
    expect(reason(mutated((b) => (b['disclosures'][0].value = 8454)))).toBe('COMMITMENT_MISMATCH');
    expect(reason(mutated((b) => (b['disclosures'][0].path = 'chainIx')))).toBe('COMMITMENT_MISMATCH');
    expect(reason(mutated((b) => (b['disclosures'][0].salt = `0x${'00'.repeat(32)}`)))).toBe('COMMITMENT_MISMATCH');
    expect(reason(mutated((b) => (b['disclosures'][0].value = '8453')))).toBe('COMMITMENT_MISMATCH');
  });

  it('a path-value pair never committed (e.g. opening claims another leaf value) fails', () => {
    // use a real salt of one leaf with another leaf's path
    const b = mutated((b) => {
      const other = c.openings.find((o) => o.path === 'fiat.minorUnits');
      b['disclosures'][0] = { salt: other?.salt, path: 'chainId', value: 8453 };
    });
    expect(reason(b)).toBe('COMMITMENT_MISMATCH');
  });

  it('disclosing a decoy-like random digest as if a field cannot be forged without preimage', () => {
    // A random digest in the set exists, but no (salt, path, value) is known that hashes to it.
    const decoy = c.attestation.payload.fieldDigests.find(
      (d) => !c.openings.some((o) => toHex(fieldDigest(parseHex(o.salt, 32) as Uint8Array, o.path, o.value)) === d),
    );
    expect(decoy).toBeDefined();
    const b = mutated((b) => (b['disclosures'] = [{ salt: decoy, path: 'memo', value: 'x' }]));
    expect(reason(b)).toBe('COMMITMENT_MISMATCH');
  });

  it('holder signature: other key, altered context, altered disclosure order digest', () => {
    const wrongHolder = clone(bodyOf(present(c, SELECT)));
    // Re-sign by another key is impossible via present (BAD_SECRET); craft by signing manually.
    expect(() => present(c, SELECT, CTX, OTHER)).toThrow(/BAD_SECRET/);
    // attestation naming OTHER as holder, but holder signature from HOLDER: SIGNATURE_INVALID after reissue
    const att2 = createInvoiceFieldAttestation({
      issuerSecret: ISSUER,
      holderPublicKey: OTHER_PUB,
      invoice: sampleInvoice(),
      issuedAt: NOW,
      expiresAt: NOW + 86_400,
      rng: seededRng('a'),
    });
    const crossed = clone(bodyOf(present(att2, SELECT, CTX, OTHER)));
    crossed['holderSignature'] = wrongHolder['holderSignature'];
    expect(reason(crossed)).toBe('SIGNATURE_INVALID');
  });

  it('replayed presentation with altered context fails signature', () => {
    expect(reason(mutated((b) => (b['context'].audience = 'evil.example')))).toBe('SIGNATURE_INVALID');
    expect(reason(mutated((b) => (b['context'].challenge = `0x${'cd'.repeat(32)}`)))).toBe('SIGNATURE_INVALID');
    expect(reason(mutated((b) => (b['context'].expiresAt += 1)))).toBe('SIGNATURE_INVALID');
    expect(reason(mutated((b) => (b['context'].issuedAt += 1)))).toBe('SIGNATURE_INVALID');
  });

  it('presentation of different disclosure set cannot reuse a holder signature', () => {
    const only = bodyOf(present(c, ['chainId']));
    const b = mutated((b) => (b['holderSignature'] = only['holderSignature']));
    expect(reason(b)).toBe('SIGNATURE_INVALID');
  });

  it('MISSING_REQUIRED_FIELD', () => {
    expect(reason(good, { ...EXP, requiredPaths: ['chainId', 'fiat.currency'] })).toBe('OK');
    expect(reason(good, { ...EXP, requiredPaths: ['memo'] })).toBe('MISSING_REQUIRED_FIELD');
  });

  it('BAD_POINT: holder key not a curve point (self-consistently signed by issuer)', () => {
    // find an x without a point
    let x = 5;
    let hex: string;
    for (; ; x++) {
      hex = `0x02${x.toString(16).padStart(64, '0')}`;
      try {
        secp256k1.Point.fromBytes(parseHex(hex, 33) as Uint8Array).assertValidity();
      } catch {
        break;
      }
    }
    const payload = { ...c.attestation.payload, holderPublicKey: hex as HexString };
    const b = mutated((b) => (b['attestation'].payload = payload));
    expect(reason(b)).toBe('BAD_POINT');
  });

  it('check never throws on hostile input', () => {
    for (const b of [undefined, 1, Symbol.iterator, { get attestation() { throw new Error('x'); } }])
      expect(() => stmt.check(b, EXP)).not.toThrow();
  });
});

describe('present: input errors', () => {
  const c = make('a');
  const code = (f: () => unknown): string => {
    try {
      f();
    } catch (e) {
      return (e as SelectiveDisclosureError).code;
    }
    return 'NONE';
  };
  it('wrong holder secret -> BAD_SECRET; invalid secret -> BAD_SECRET', () => {
    expect(code(() => present(c, ['chainId'], CTX, OTHER))).toBe('BAD_SECRET');
    expect(code(() => present(c, ['chainId'], CTX, SecretBox.copyOf(new Uint8Array(32))))).toBe('BAD_SECRET');
  });
  it('unknown path, empty, duplicate, >64 select -> BAD_INPUT', () => {
    expect(code(() => present(c, ['nope']))).toBe('BAD_INPUT');
    expect(code(() => present(c, []))).toBe('BAD_INPUT');
    expect(code(() => present(c, ['chainId', 'chainId']))).toBe('BAD_INPUT');
    expect(code(() => present(c, Array.from({ length: 65 }, () => 'chainId')))).toBe('BAD_INPUT');
  });
  it('bad context -> BAD_INPUT; bad issuer secret -> BAD_SECRET; bad holder key -> BAD_INPUT', () => {
    expect(code(() => present(c, ['chainId'], { ...CTX, audience: '' }))).toBe('BAD_INPUT');
    expect(
      code(() =>
        createInvoiceFieldAttestation({
          issuerSecret: SecretBox.copyOf(new Uint8Array(32)),
          holderPublicKey: HOLDER_PUB,
          invoice: sampleInvoice(),
          issuedAt: NOW,
          expiresAt: NOW + 5,
        }),
      ),
    ).toBe('BAD_SECRET');
    expect(
      code(() =>
        createInvoiceFieldAttestation({
          issuerSecret: ISSUER,
          holderPublicKey: '0x1234',
          invoice: sampleInvoice(),
          issuedAt: NOW,
          expiresAt: NOW + 5,
        }),
      ),
    ).toBe('BAD_INPUT');
  });
  it('error messages never contain secrets or values', () => {
    try {
      present(c, ['secret-path-xyz']);
    } catch (e) {
      expect((e as Error).message).not.toContain('secret-path-xyz');
    }
  });
});

describe('leakage', () => {
  it('undisclosed values and salts never appear in the envelope text', () => {
    const c = make('leak');
    const text = present(c, ['chainId']);
    for (const o of c.openings) {
      if (o.path === 'chainId') continue;
      expect(text).not.toContain(o.salt);
      if (typeof o.value === 'string' && o.value.length > 3) expect(text).not.toContain(o.value);
    }
    expect(text).not.toContain('Consulting');
    expect(text).not.toContain('Thanks! Ref #42');
    expect(text).not.toContain('Café');
    expect(text).not.toContain(bytesHex(secretKey(21)));
    expect(text).not.toContain(bytesHex(secretKey(22)));
  });
});

const bytesHex = (b: Uint8Array): string => Buffer.from(b).toString('hex');

describe('path ambiguity (properties)', () => {
  const salt = new Uint8Array(32).fill(7);
  const value = fc.oneof(
    fc.string({ maxLength: 12, unit: fc.constantFrom('a', 'b', '.', ',', '"', '[', ']', '0', '\\', '\0', ' ', 'é') }),
    fc.nat(1000),
    fc.boolean(),
    fc.constant(null),
  );
  const path = fc.constantFrom('a', 'a.b', 'ab', 'a[0]', 'a[1]', 'a[0].b', 'a.b0', 'a.b.c', 'a.b[0]', 'ab.c', 'a0', 'lineItems[0].x', 'lineItems[0]', 'lineItems.0');

  it('distinct (path,value) never share canonical input or digest', () => {
    fc.assert(
      fc.property(fc.tuple(path, value), fc.tuple(path, value), ([p1, v1], [p2, v2]) => {
        fc.pre(p1 !== p2 || v1 !== v2);
        const b1 = Buffer.from(canonicalBytes([p1, v1])).toString('hex');
        const b2 = Buffer.from(canonicalBytes([p2, v2])).toString('hex');
        expect(b1).not.toBe(b2);
        expect(toHex(fieldDigest(salt, p1, v1))).not.toBe(toHex(fieldDigest(salt, p2, v2)));
      }),
      { numRuns: 500 },
    );
  });

  it('string "1" vs number 1 vs true differ', () => {
    const ds = [fieldDigest(salt, 'a', '1'), fieldDigest(salt, 'a', 1), fieldDigest(salt, 'a', true), fieldDigest(salt, 'a', null)].map(toHex);
    expect(new Set(ds).size).toBe(4);
  });

  it('flattened invoice leaf paths are unique and none prefix-ambiguous', () => {
    const leaves = invoiceFieldLeaves(sampleInvoice());
    const ds = new Set(leaves.map((l) => Buffer.from(canonicalBytes([l.path, l.value])).toString('hex')));
    expect(ds.size).toBe(leaves.length);
  });
});

describe('fuzz: random corruption never passes', () => {
  const c = make('fuzz');
  const text = JSON.stringify(bodyOf(present(c, SELECT)));
  it('baseline text valid', () => {
    expect(stmt.check(JSON.parse(text), EXP).ok).toBe(true);
  });
  it('single character substitution anywhere in the body is rejected', () => {
    fc.assert(
      fc.property(fc.nat(text.length - 1), fc.integer({ min: 1, max: 255 }), (pos, delta) => {
        const orig = text.charCodeAt(pos);
        const repl = String.fromCharCode(32 + ((orig - 32 + delta) % 95));
        fc.pre(repl !== text[pos]);
        let parsed: unknown;
        try {
          parsed = JSON.parse(text.slice(0, pos) + repl + text.slice(pos + 1));
        } catch {
          return;
        }
        expect(stmt.check(parsed, EXP).ok).toBe(false);
      }),
      { numRuns: 600 },
    );
  });
  it('random byte deletion or truncation is rejected', () => {
    fc.assert(
      fc.property(fc.nat(text.length - 1), (pos) => {
        let parsed: unknown;
        try {
          parsed = JSON.parse(text.slice(0, pos) + text.slice(pos + 1));
        } catch {
          return;
        }
        expect(stmt.check(parsed, EXP).ok).toBe(false);
      }),
      { numRuns: 300 },
    );
  });
});

describe('F4 canonical paths and strings', () => {
  const leafAttest = (leaves: unknown[]) =>
    createInvoiceFieldAttestation({
      issuerSecret: ISSUER,
      holderPublicKey: HOLDER_PUB,
      invoiceDigest: `0x${'33'.repeat(32)}`,
      leaves: leaves as { path: string; value: string }[],
      issuedAt: NOW,
      expiresAt: NOW + 5,
      rng: seededRng('f4'),
    });
  const code = (f: () => unknown): string => {
    try {
      f();
    } catch (e) {
      return (e as SelectiveDisclosureError).code;
    }
    return 'NONE';
  };
  it('path grammar: dot segments start with a letter; indices without leading zeros', () => {
    for (const ok of ['a', 'a.b', 'a.bC1', 'a[0]', 'a[10]', 'a[999]', 'a[0].b[7]', 'lineItems[12].unitMinorUnits']) {
      expect(isValidFieldPath(ok)).toBe(true);
    }
    for (const bad of ['a.1', 'a.1b', 'a.0', 'a[00]', 'a[01]', 'a[1000]', 'a[]', 'A', '1a', 'a.', 'a..b', 'a.b.', '', 'a b', 'a.b-c', 'a[-1]', 5, null]) {
      expect(isValidFieldPath(bad)).toBe(false);
    }
    expect(isValidFieldPath('a' + '.b'.repeat(7))).toBe(true);
    expect(isValidFieldPath('a' + '.b'.repeat(8))).toBe(false);
  });
  it('non-canonical path rejected on create (BAD_INPUT) and verify (BODY_SCHEMA)', () => {
    expect(code(() => leafAttest([{ path: 'a.1', value: 1 }]))).toBe('BAD_INPUT');
    expect(code(() => leafAttest([{ path: 'a[01]', value: 1 }]))).toBe('BAD_INPUT');
    const c = leafAttest([{ path: 'a.b', value: 1 }]);
    const b = bodyOf(present(c, ['a.b']));
    ((b['disclosures'] as { path: string }[])[0] as { path: string }).path = 'a.1';
    expect(reason(b, EXP)).toBe('BODY_SCHEMA');
  });
  it.each([
    ['NUL', 'a\u0000b'],
    ['newline', 'a\nb'],
    ['tab', 'a\tb'],
    ['DEL', 'a\u007fb'],
    ['C1', 'a\u0085b'],
    ['C1 end', 'a\u009fb'],
    ['ALM', 'a\u061cb'],
    ['LRM', 'a\u200eb'],
    ['RLM', 'a\u200fb'],
    ['LRE', 'a\u202ab'],
    ['RLO', 'a\u202eb'],
    ['LRI', 'a\u2066b'],
    ['PDI', 'a\u2069b'],
    ['lone high surrogate', 'a\ud800b'],
    ['lone low surrogate', 'a\udc00b'],
    ['non-NFC (e + combining acute)', 'cafe\u0301'],
    ['non-NFC (angstrom sign)', '\u212b'],
  ])('string value with %s: BAD_INPUT on create, BODY_SCHEMA on verify', (_n, v) => {
    expect(code(() => leafAttest([{ path: 'a', value: v }]))).toBe('BAD_INPUT');
    const c = leafAttest([{ path: 'a', value: 'ok' }]);
    const b = bodyOf(present(c, ['a']));
    ((b['disclosures'] as { value: unknown }[])[0] as { value: unknown }).value = v;
    expect(reason(b, EXP)).toBe('BODY_SCHEMA');
  });
  it('NFC strings, astral chars and boundary code points are accepted', () => {
    for (const v of ['caf\u00e9', '\ud83d\ude00', '\u00a0', '\u0020', '\u00a0\u2065\u206a', '\u202f', '']) {
      expect(() => leafAttest([{ path: 'a', value: v }])).not.toThrow();
    }
  });
  it('duplicate leaf paths -> BAD_INPUT (one leaf per path)', () => {
    expect(
      code(() =>
        leafAttest([
          { path: 'a', value: 1 },
          { path: 'a', value: 2 },
        ]),
      ),
    ).toBe('BAD_INPUT');
    expect(code(() => leafAttest([{ path: 'a', value: 1 }, { path: 'b', value: 1 }]))).toBe('NONE');
  });
});

describe('review repairs R2/R3/R4/R9/R10', () => {
  const code = (f: () => unknown): string => {
    try {
      f();
    } catch (e) {
      return e instanceof SelectiveDisclosureError ? e.code : `NON-SDE:${String(e)}`;
    }
    return 'NONE';
  };
  const constRng = (byte: number) => ({
    getRandomValues<T extends ArrayBufferView | null>(a: T): T {
      if (a !== null) new Uint8Array(a.buffer, a.byteOffset, a.byteLength).fill(byte);
      return a;
    },
  });
  const sequenceRng = (chunks: Uint8Array[]) => {
    let i = 0;
    const fallback = seededRng('seq');
    return {
      getRandomValues<T extends ArrayBufferView | null>(a: T): T {
        const next = chunks[i++];
        if (next === undefined) {
          if (a !== null) fallback.getRandomValues(a);
          return a;
        }
        if (a !== null) new Uint8Array(a.buffer, a.byteOffset, a.byteLength).set(next);
        return a;
      },
    };
  };
  const leaves = (n: number) => Array.from({ length: n }, (_, i) => ({ path: `f${String(i).padStart(3, '0')}`, value: i }));
  const mk = (n: number, rng: ReturnType<typeof constRng>) => () =>
    createInvoiceFieldAttestation({
      issuerSecret: ISSUER,
      holderPublicKey: HOLDER_PUB,
      invoiceDigest: `0x${'22'.repeat(32)}`,
      leaves: leaves(n),
      issuedAt: NOW,
      expiresAt: NOW + 5,
      rng,
    });

  it('R2: constant-byte RNG -> RNG_FAILURE (repeated salt), incl. leaf count multiple of 8', () => {
    for (const n of [1, 2, 8, 16, 120]) expect(code(mk(n, constRng(7)))).toBe('RNG_FAILURE');
  });
  it('R2: decoy equal to a field digest or a salt -> RNG_FAILURE', () => {
    const salt = new Uint8Array(32).fill(1);
    const dig = fieldDigest(salt, 'f000', 0);
    expect(code(mk(1, sequenceRng([salt, dig])))).toBe('RNG_FAILURE');
    expect(code(mk(1, sequenceRng([salt, salt])))).toBe('RNG_FAILURE');
  });

  it('R3: attestation issuedAt beyond skew -> invalid ATTESTATION_NOT_YET_VALID; check exposes notBeforeSec', async () => {
    const future = createInvoiceFieldAttestation({
      issuerSecret: ISSUER,
      holderPublicKey: HOLDER_PUB,
      invoice: sampleInvoice(),
      issuedAt: NOW + 1000,
      expiresAt: NOW + 5000,
      rng: seededRng('f'),
    });
    const text = present(future, ['chainId']);
    const r = stmt.check(bodyOf(text), EXP);
    expect(r.ok && r.notBeforeSec).toBe(NOW + 1000);
    const verify = createVerifier([stmt]);
    const vctx = (now: number) => ({
      statement: 'ghostpay.sd.invoice-fields' as const,
      audience: CTX.audience,
      challenge: CTX.challenge,
      challengeIssuedAtSec: NOW - 60,
      nowSec: now,
      maxAgeSec: 3600,
      replay: { policy: 'reusable-evidence' as const },
      expectations: EXP,
    });
    expect(await verify(text, vctx(NOW))).toMatchObject({ status: 'invalid', reason: 'ATTESTATION_NOT_YET_VALID', established: [] });
    expect((await verify(text, vctx(NOW + 700))).reason).not.toBe('ATTESTATION_NOT_YET_VALID');
    // exactly at now + skew is still accepted
    const edge = vctx(NOW + 1000 - 300);
    expect((await verify(text, { ...edge, challengeIssuedAtSec: NOW - 60 })).reason).not.toBe('ATTESTATION_NOT_YET_VALID');
  });

  it('R4: memo with line break cannot be attested (BAD_INPUT); documented v1 limitation', () => {
    const inv = sampleInvoice({ memo: 'line one\nline two' });
    expect(code(() => invoiceFieldLeaves(inv))).toBe('BAD_INPUT');
    expect(
      code(() =>
        createInvoiceFieldAttestation({ issuerSecret: ISSUER, holderPublicKey: HOLDER_PUB, invoice: inv, issuedAt: NOW, expiresAt: NOW + 5 }),
      ),
    ).toBe('BAD_INPUT');
  });

  it('R9: present rejects a forged/tampered attestation signature', () => {
    const c = make('a');
    const bad = { payload: c.attestation.payload, signature: (c.attestation.signature.slice(0, -2) + '00') as HexString };
    expect(code(() => present({ ...c, attestation: bad }, ['chainId']))).toBe('SIGNATURE_INVALID');
    const other = createInvoiceFieldAttestation({
      issuerSecret: ISSUER,
      holderPublicKey: HOLDER_PUB,
      invoice: sampleInvoice(),
      issuedAt: NOW,
      expiresAt: NOW + 5,
      rng: seededRng('z'),
    });
    const swapped = { payload: c.attestation.payload, signature: other.attestation.signature };
    expect(code(() => present({ ...c, attestation: swapped }, ['chainId']))).toBe('SIGNATURE_INVALID');
    const tampered = { payload: { ...c.attestation.payload, expiresAt: c.attestation.payload.expiresAt + 1 }, signature: c.attestation.signature };
    expect(code(() => present({ ...c, attestation: tampered }, ['chainId']))).toBe('SIGNATURE_INVALID');
  });
  it('R9: hostile attestation / openings only ever throw SelectiveDisclosureError', () => {
    const c = make('a');
    const p = c.attestation.payload;
    const junk: unknown[] = [
      null,
      undefined,
      {},
      { payload: null, signature: 'x' },
      { payload: { ...p, fieldDigests: [1n] }, signature: c.attestation.signature },
      { payload: { ...p, issuedAt: 1n }, signature: c.attestation.signature },
      { payload: { ...p, fieldDigests: 5 }, signature: c.attestation.signature },
      { payload: p, signature: 5 },
    ];
    for (const attestation of junk) {
      const out = code(() => presentInvoiceFields({ attestation: attestation as never, openings: c.openings, select: ['chainId'], holderSecret: HOLDER, context: CTX }));
      expect(out).not.toMatch(/^NON-SDE/);
      expect(out).not.toBe('NONE');
    }
    for (const openings of [null, [null], [{ path: 'chainId', salt: 5, value: 1n }]]) {
      const out = code(() => presentInvoiceFields({ attestation: c.attestation, openings: openings as never, select: ['chainId'], holderSecret: HOLDER, context: CTX }));
      expect(out).not.toMatch(/^NON-SDE/);
    }
  });

  it('R10: bad issuer signature wins over pin mismatch (design order 3 -> 4)', () => {
    const c = make('a');
    const good2 = bodyOf(present(c, SELECT));
    const b = clone(good2);
    b['attestation'].payload.issuerPublicKey = OTHER_PUB; // claims other key, signature by ISSUER
    expect(reason(b)).toBe('SIGNATURE_INVALID');
    expect(reason(good2, { issuerPublicKey: OTHER_PUB })).toBe('PIN_MISMATCH');
  });
});
