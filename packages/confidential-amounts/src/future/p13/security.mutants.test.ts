/**
 * Killer tests found by mutation testing of the P13 signed-terms and mode-catalogue assertions
 * (scripts/mutate-security.mjs, task D2). Each test names the mutant ids it kills; written fail-first against the
 * surviving mutants. Public test keys and synthetic invoices only.
 */
import { describe, expect, it } from 'vitest';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { sha256, stringToBytes } from 'viem';
import { invoiceDigest, signInvoice, validateInvoice, type SignedInvoice } from '@ghostpay/invoice-schema';
import { createAesGcmSealer, generateRecordKey } from './cipher.js';
import { toResultAsync, P13Error } from './errors.js';
import { PINNED_MANIFEST_DIGESTS, assetDigest, digestOf } from './asset.js';
import { copyText } from './copy.js';
import { CTM_ASSET, NOW, sampleInvoice } from './fixtures.testutil.js';
import { modeDisclosureDigest, privacyModes } from './modes.js';
import { amountsFromGross, type ConfidentialRecordV1 } from './record.js';
import { ConfidentialRecordStore, createMemoryKv, type KvPort } from './store.js';
import {
  MAX_TERMS_JSON_BYTES,
  assertSettlementMode,
  bindTermsToInvoice,
  confidentialTermsDigest,
  confidentialTermsJson,
  parseConfidentialTerms,
  verifyConfidentialTerms,
  signConfidentialTerms,
  type TermsPayloadInput,
} from './terms.js';

const key = (n: number): Uint8Array => {
  const out = new Uint8Array(32);
  out[31] = n;
  return out;
};
const SELLER = key(7);
const MANIFEST = PINNED_MANIFEST_DIGESTS['ct1-zama'];
const signed = (): SignedInvoice => signInvoice(sampleInvoice({}, 7), SELLER);
const base = (s: SignedInvoice = signed()): TermsPayloadInput => ({
  invoiceDigest: `0x${bytesToHex(invoiceDigest(s.invoice))}`,
  chainId: s.invoice.chainId,
  privacyMode: 'confidential-fhe',
  asset: { protocolId: 'ct1-zama', manifestDigest: MANIFEST },
});

function terms(fn: () => unknown): { code: string; message: string } {
  try {
    fn();
  } catch (e) {
    if (e instanceof P13Error) return { code: e.code, message: e.message };
    throw e;
  }
  return { code: 'ok', message: '' };
}
const sign = (over: Record<string, unknown>) => (): unknown => signConfidentialTerms({ ...base(), ...over }, SELLER);

describe('terms.ts killers', () => {
  it('sanity: the base payload signs and verifies', () => {
    expect(terms(sign({})).code).toBe('ok');
  });

  it('T02: signing always yields a low-s signature (verification refuses high-s, so a high-s signature would be unusable)', () => {
    const half = secp256k1.Point.Fn.ORDER >> 1n;
    for (let chainId = 1; chainId <= 64; chainId++) {
      const t = signConfidentialTerms({ ...base(), chainId }, SELLER);
      expect(BigInt(`0x${t.signature.slice(64)}`) <= half).toBe(true);
      expect(verifyConfidentialTerms(t)).toBe(true);
    }
  });

  it('T31: chainId 0 is not a valid terms chain', () => {
    expect(terms(sign({ chainId: 0 })).code).toBe('P13_TERMS_INVALID');
    expect(terms(sign({ chainId: 1 })).code).toBe('ok');
  });

  it('T32: an unknown privacy mode (for example "hybrid") is refused even with a well-formed asset', () => {
    const asset = { protocolId: 'shielded-pool', manifestDigest: `sha256:${'ab'.repeat(32)}` };
    expect(terms(sign({ privacyMode: 'hybrid', asset })).code).toBe('P13_TERMS_INVALID');
    expect(terms(sign({ privacyMode: 'shielded-zk', asset })).code).toBe('ok');
  });

  it('T25: standard terms need an explicit null asset, not undefined', () => {
    expect(terms(sign({ privacyMode: 'standard', asset: undefined })).code).toBe('P13_TERMS_INVALID');
    expect(terms(sign({ privacyMode: 'standard', asset: null })).code).toBe('ok');
  });

  it('T33: a signer key that matches the shape but is not a curve point is refused when hashing', () => {
    const t = signConfidentialTerms(base(), SELLER);
    let off: string | undefined;
    for (let x = 1n; off === undefined; x++) {
      const candidate = `02${x.toString(16).padStart(64, '0')}`;
      try {
        secp256k1.Point.fromHex(candidate);
      } catch {
        off = candidate;
      }
    }
    const { signature: _signature, ...payload } = t;
    void _signature;
    expect(terms(() => confidentialTermsDigest({ ...payload, signerPublicKey: off }))).toEqual({
      code: 'P13_TERMS_INVALID',
      message: 'signer key is not a curve point',
    });
  });

  it('T35: the invoice digest must be lower-case hex', () => {
    const b = base();
    const upper = `0x${b.invoiceDigest.slice(2).toUpperCase()}`;
    expect(upper).not.toBe(b.invoiceDigest);
    expect(terms(sign({ invoiceDigest: upper })).code).toBe('P13_TERMS_INVALID');
  });

  it('T36: the manifest digest must be a full 32-byte digest', () => {
    for (const manifestDigest of ['sha256:', 'sha256:abc', `sha256:${'ab'.repeat(31)}`, `sha256:${'ab'.repeat(33)}`]) {
      expect(terms(sign({ asset: { protocolId: 'ct1-zama', manifestDigest } })).code).toBe('P13_TERMS_INVALID');
    }
  });

  it('T38 T39: the size cap is measured in bytes and is inclusive', () => {
    const json = confidentialTermsJson(signConfidentialTerms(base(), SELLER));
    const pad = (n: number): string => `${json}${' '.repeat(n - new TextEncoder().encode(json).byteLength)}`;
    expect(terms(() => parseConfidentialTerms(pad(MAX_TERMS_JSON_BYTES))).code).toBe('ok');
    expect(terms(() => parseConfidentialTerms(pad(MAX_TERMS_JSON_BYTES + 1)))).toEqual({ code: 'P13_TERMS_INVALID', message: 'terms too large' });
    // 40 000 two-byte characters: under the cap as UTF-16 units, over it as bytes.
    expect(terms(() => parseConfidentialTerms('é'.repeat(40_000)))).toEqual({ code: 'P13_TERMS_INVALID', message: 'terms too large' });
  });

  it('T40: settlement availability comes from the catalogue, not from the caller list (E2-protocol-3)', () => {
    // Kills a mutant that drops the selectableModes(undefined) intersection in assertSettlementMode.
    expect(terms(() => assertSettlementMode('confidential-fhe', 'confidential-fhe', ['confidential-fhe']))).toEqual({
      code: 'P13_MODE_UNAVAILABLE',
      message: 'the required privacy mode is not available',
    });
    expect(terms(() => assertSettlementMode('standard', 'standard', ['standard'])).code).toBe('ok');
  });

  it('T41: binding returns a frozen copy of the verified asset, not the caller object (E1-crypto-03)', () => {
    // Kills a mutant that returns `terms.asset` from the live object or skips the freeze of the copy.
    const s = signed();
    const t = signConfidentialTerms(base(s), SELLER);
    const bound = bindTermsToInvoice(t, s);
    expect(bound.asset).not.toBe(t.asset);
    expect(Object.isFrozen(bound.asset)).toBe(true);
  });
});

describe('modes.ts killers', () => {
  it('M13: the disclosure digest covers the exact text of every shown line', () => {
    for (const d of privacyModes()) {
      const expected = digestOf({ mode: d, lines: d.copyKeys.map((k) => ({ key: k, text: copyText(k) ?? '' })) });
      expect(modeDisclosureDigest(d.id)).toBe(expected);
      expect(modeDisclosureDigest(d)).toBe(expected);
    }
  });
});

describe('phase E killers (P13-28): the verified snapshot is the only thing read after verification', () => {
  const OTHER_KEY = `02${'11'.repeat(32)}`;
  /** A Proxy that passes every descriptor trap through (so it verifies) but answers `get` with other values. */
  const liar = <T extends object>(target: T, lies: Record<string, unknown>): T =>
    new Proxy(target, { get: (t, k, r): unknown => (typeof k === 'string' && Object.hasOwn(lies, k) ? lies[k] : Reflect.get(t, k, r)) });

  it('T59 T61: signer key, digest and chain of the terms are compared and returned from the snapshot, not from a get trap', () => {
    const s = signed();
    const t = signConfidentialTerms(base(s), SELLER);
    const lying = liar(t, { signerPublicKey: OTHER_KEY, invoiceDigest: `0x${'00'.repeat(32)}`, chainId: 999 });
    const bound = bindTermsToInvoice(lying, s);
    expect(bound.signerPublicKey).toBe(t.signerPublicKey);
    expect(bound.privacyMode).toBe('confidential-fhe');
    expect(bound.asset).toEqual(t.asset);
  });

  it('T17: signer and chain of the invoice come from the validated copy, never from a second read of the caller invoice', () => {
    const s = signed();
    const t = signConfidentialTerms(base(s), SELLER);
    // Count how often one validation of the invoice reads each field (validateInvoice reads a field more than once; counted
    // with the schema function itself, not with the code under test), then lie only from the next read on: only code that
    // reads the caller's invoice again after validating it once sees a lie.
    const reads = new Map<string, number>();
    const budget = new Map<string, number>();
    const spy = new Proxy(s.invoice, {
      get: (target, k, r): unknown => {
        reads.set(String(k), (reads.get(String(k)) ?? 0) + 1);
        return Reflect.get(target, k, r);
      },
    });
    validateInvoice(spy);
    for (const [k, n] of reads) budget.set(k, n);
    expect(budget.get('signer')).toBeGreaterThan(0);
    expect(budget.get('chainId')).toBeGreaterThan(0);
    reads.clear();
    const lyingInvoice = new Proxy(s.invoice, {
      get: (target, k, r): unknown => {
        const key = String(k);
        const n = (reads.get(key) ?? 0) + 1;
        reads.set(key, n);
        const lie = key === 'signer' ? OTHER_KEY : key === 'chainId' ? 999 : undefined;
        return n > (budget.get(key) ?? 0) && lie !== undefined ? lie : Reflect.get(target, k, r);
      },
    });
    const bound = bindTermsToInvoice(t, { ...s, invoice: lyingInvoice });
    expect(bound.signerPublicKey).toBe(t.signerPublicKey);
    expect(bound.privacyMode).toBe('confidential-fhe');
  });
});

describe('phase E killers (P13-29): one transaction settles at most one record per namespace', () => {
  const NS = 'p13:killers:eip155-31337';
  const ID_A = 'aa'.repeat(16);
  const ID_B = 'bb'.repeat(16);
  const ID_Z = 'cc'.repeat(16);
  const TX = `0x${'5a'.repeat(32)}`;
  const isClaimKey = (k: string): boolean => /\/tx-[0-9a-f]{64}$/.test(k);

  const record = (recordId: string): ConfidentialRecordV1 => ({
    schema: 'ghostpay.confidential-record/v1',
    recordId,
    revision: 1,
    state: 'prepared',
    protocolId: 'ctm-cleartext',
    asset: CTM_ASSET,
    assetDigest: assetDigest(CTM_ASSET),
    invoiceDigest: `keccak256:${recordId.slice(0, 2).repeat(32)}`,
    planDigest: `sha256:${recordId.slice(0, 2).repeat(32)}`,
    feePolicy: 'seller_pays',
    amounts: amountsFromGross(15_000_037n),
    sessionEpoch: 1,
    createdAt: NOW,
    updatedAt: NOW,
  });
  const codeOf = async (fn: () => Promise<unknown>): Promise<string> => {
    const r = await toResultAsync(fn);
    return r.ok ? 'ok' : r.code;
  };
  /** Creates `id` and moves it to `authorized`; returns the next revision. */
  async function authorize(store: ConfidentialRecordStore, id: string): Promise<number> {
    await store.create(record(id));
    await store.update(id, 1, { state: 'reviewed', updatedAt: NOW });
    await store.update(id, 2, { state: 'authorized', updatedAt: NOW });
    return 3;
  }

  it('ST04 ST06: a verdict re-checks the claim, a rollback does not (history from before claims existed)', async () => {
    const kv = createMemoryKv();
    const store = new ConfidentialRecordStore(kv, createAesGcmSealer(await generateRecordKey()), NS);
    const a = await authorize(store, ID_A);
    const b = await authorize(store, ID_B);
    const subA = await store.update(ID_A, a, { state: 'submitted', updatedAt: NOW, evidence: { txHash: TX } });
    const verifiedA = await store.update(ID_A, subA.revision, { state: 'verified', updatedAt: NOW, evidence: { reason: 'delivered' } });
    // Claims did not exist when A recorded its hash: another record can now take it.
    for (const k of [...kv.raw.keys()]) if (isClaimKey(k)) kv.raw.delete(k);
    await store.update(ID_B, b, { state: 'submitted', updatedAt: NOW, evidence: { txHash: TX } });
    // ST06: rolling A back carries its hash (here named again in the patch evidence) and is never blocked, even though
    // B now holds the claim.
    const back = await store.update(ID_A, verifiedA.revision, { state: 'submitted', updatedAt: NOW + 1, evidence: { txHash: TX, reason: 'reloaded' } });
    expect(back.evidence?.txHash).toBe(TX);
    // ST04: filing a verdict claims again, and B holds the hash.
    expect(await codeOf(() => store.update(ID_A, back.revision, { state: 'verified', updatedAt: NOW + 2, evidence: { reason: 'delivered' } }))).toBe('P13_RECORD_CONFLICT');
    expect((await store.load(ID_A))?.state).toBe('submitted');
  });

  it('ST10 ST11: the claim key is `<namespace>/tx-` plus the sha256 of domain, salt, namespace and hash', async () => {
    const kv = createMemoryKv();
    const sealer = createAesGcmSealer(await generateRecordKey());
    const store = new ConfidentialRecordStore(kv, sealer, NS);
    const a = await authorize(store, ID_A);
    await store.update(ID_A, a, { state: 'submitted', updatedAt: NOW, evidence: { txHash: TX } });
    const saltKey = `${NS}/claim-salt`;
    const salt = await sealer.open(new TextEncoder().encode(`GhostPay/p13/tx-claim-salt/v1\n${saltKey}`), kv.raw.get(saltKey) ?? new Uint8Array());
    const prefix = stringToBytes('GhostPay/p13/tx-claim/v2\n');
    const tail = stringToBytes(`${NS}\n${TX}`);
    const input = new Uint8Array(prefix.length + salt.length + tail.length);
    input.set(prefix, 0);
    input.set(salt, prefix.length);
    input.set(tail, prefix.length + salt.length);
    const expected = `${NS}/tx-${sha256(input).slice(2)}`;
    expect([...kv.raw.keys()].filter(isClaimKey)).toEqual([expected]);
  });

  it('ST14: a claim that vanishes between the compare-and-set and the read is not treated as won', async () => {
    const base = createMemoryKv();
    const flaky: KvPort = {
      get: (k) => (isClaimKey(k) ? Promise.resolve(undefined) : base.get(k)),
      keys: (p) => base.keys(p),
      compareAndSet: (k, e, n) => (isClaimKey(k) ? Promise.resolve(false) : base.compareAndSet(k, e, n)),
    };
    const store = new ConfidentialRecordStore(flaky, createAesGcmSealer(await generateRecordKey()), NS);
    const a = await authorize(store, ID_A);
    expect(await codeOf(() => store.update(ID_A, a, { state: 'submitted', updatedAt: NOW, evidence: { txHash: TX } }))).toBe('P13_RECORD_CONFLICT');
    expect((await store.load(ID_A))?.state).toBe('authorized');
  });

  it('ST16: a claim value is bound to its key, so one moved to another namespace does not count as held', async () => {
    const sealer = createAesGcmSealer(await generateRecordKey());
    const kv1 = createMemoryKv();
    const kv2 = createMemoryKv();
    const ns2 = 'p13:killers:eip155-1';
    const one = new ConfidentialRecordStore(kv1, sealer, NS);
    const two = new ConfidentialRecordStore(kv2, sealer, ns2);
    // A claims TX in the first namespace.
    const a1 = await authorize(one, ID_A);
    await one.update(ID_A, a1, { state: 'submitted', updatedAt: NOW, evidence: { txHash: TX } });
    const claim1 = [...kv1.raw.keys()].find(isClaimKey) ?? '';
    // Learn the claim key of TX in the second namespace through another record, then free it.
    const z = await authorize(two, ID_Z);
    await two.update(ID_Z, z, { state: 'submitted', updatedAt: NOW, evidence: { txHash: TX } });
    const claim2 = [...kv2.raw.keys()].find(isClaimKey) ?? '';
    expect(claim1).not.toBe('');
    expect(claim2).not.toBe('');
    expect(claim2).not.toBe(claim1);
    // Plant A's first-namespace claim value (it names record A) under the second namespace's key for the same hash.
    kv2.raw.set(claim2, Uint8Array.from(kv1.raw.get(claim1) ?? []));
    // Record A of the second namespace (same id) must not inherit that claim.
    const a2 = await authorize(two, ID_A);
    expect(await codeOf(() => two.update(ID_A, a2, { state: 'submitted', updatedAt: NOW, evidence: { txHash: TX } }))).toBe('P13_RECORD_CONFLICT');
  });
});
