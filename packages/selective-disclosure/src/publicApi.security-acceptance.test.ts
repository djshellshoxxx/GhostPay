/**
 * Composition acceptance through the public P12 issuer/verifier APIs, using real signatures, commitments and DLEQ.
 * Only evidence/storage failure scheduling is simulated. The registries below are explicitly in-memory fixtures:
 * passing these tests does not establish durable app integration, trustworthy chain evidence or a security audit.
 */
import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { canonicalize, invoiceDigest } from '@ghostpay/invoice-schema';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { bytesToNumberBE, numberToBytesBE } from '@noble/curves/utils.js';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js';
import {
  createInvoiceFieldAttestation,
  createKeyPossession,
  createStealthReceipt,
  EphemeralTestReceiptIssuanceRegistry,
  MemoryReplayStore,
  presentInvoiceFields,
  reserveStealthKeyExport,
  verifyStatement,
  type AnnouncementEvidence,
  type AnnouncementLookup,
  type ExpectationsByStatement,
  type HexString,
  type ReceiptIssuanceRegistry,
  type ReplayPolicy,
  type StatementContext,
  type StatementId,
  type VerificationContext,
  type VerificationResult,
} from './index.js';
import { NOW, pubHex, sampleInvoice, secretBox } from './testutil/invoice.testutil.js';
import { EMITTER, foundEvidence, makeStealthFixture } from './testutil/stealth.testutil.js';

const S1 = 'ghostpay.sd.stealth-receipt' as const;
const S2 = 'ghostpay.sd.invoice-fields' as const;
const S3 = 'ghostpay.sd.key-possession' as const;
const AUDIENCE = 'p12-acceptance.example';
const CHALLENGE: HexString = `0x${'12'.repeat(32)}`;
const NEXT_CHALLENGE: HexString = `0x${'34'.repeat(32)}`;
const REUSABLE = { policy: 'reusable-evidence' } as const;

function signedContext(challenge: HexString = CHALLENGE): StatementContext {
  return { audience: AUDIENCE, challenge, issuedAt: NOW - 5, expiresAt: NOW + 600 };
}

function verifierContext<S extends StatementId>(
  statement: S,
  expectations: ExpectationsByStatement[S],
  replay: ReplayPolicy = REUSABLE,
  challenge: HexString = CHALLENGE,
): VerificationContext<S> {
  return {
    statement,
    audience: AUDIENCE,
    challenge,
    challengeIssuedAtSec: NOW - 10,
    nowSec: NOW,
    maxAgeSec: 600,
    clockSkewSec: 0,
    replay,
    expectations,
  };
}

function expectNoAcceptedClaims(result: VerificationResult): void {
  expect(result.status).not.toBe('valid');
  expect(result.established).toEqual([]);
  expect(result).not.toHaveProperty('disclosed');
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

// The helper derives synthetic ERC-5564 keys/payment using core-crypto. Every receipt under test is then issued
// through createStealthReceipt, with platform randomness and the public issuance/export guard.
const payment = makeStealthFixture('p12-public-api-acceptance', { context: signedContext() });
const payee = { spendingPublicKey: payment.spendingPublicKey, viewingPublicKey: payment.viewingPublicKey };
const cryptoExpectations = { chainId: payment.chainId, payee, evidence: { mode: 'crypto-only' } } as const;

function issueInvoice() {
  const invoice = sampleInvoice({}, 'p12-public-api-invoice');
  const issuerSecret = secretBox(7);
  try {
    return {
      invoice,
      ...createInvoiceFieldAttestation({
        invoice,
        issuerSecret,
        holderPublicKey: pubHex(9),
        issuedAt: NOW - 20,
        expiresAt: NOW + 1200,
      }),
    };
  } finally {
    issuerSecret.dispose();
  }
}

function present(
  issued: ReturnType<typeof issueInvoice>,
  select: readonly string[],
  challenge: HexString = CHALLENGE,
): string {
  const holderSecret = secretBox(9);
  try {
    return presentInvoiceFields({ ...issued, select, holderSecret, context: signedContext(challenge) });
  } finally {
    holderSecret.dispose();
  }
}

describe('P12 public API acceptance: typed evidence and alternative presentations', () => {
  it('accepts three real statement types in one challenge session without transferring their claims or replay slots', async () => {
    const registry = new EphemeralTestReceiptIssuanceRegistry();
    const receipt = await createStealthReceipt({ ...payment.input, registry });
    const issued = issueInvoice();
    const invoicePresentation = present(issued, ['feePolicy', 'token']);
    const key = secretBox(9);
    let possession: string;
    try {
      possession = createKeyPossession(key, signedContext());
    } finally {
      key.dispose();
    }
    const replayStore = new MemoryReplayStore(() => NOW);
    const replay = { policy: 'single-use', store: replayStore } as const;
    const contexts = [
      verifierContext(S1, cryptoExpectations, replay),
      verifierContext(S2, { issuerPublicKey: pubHex(7), requiredPaths: ['feePolicy', 'token'] }, replay),
      verifierContext(S3, {}, replay),
    ];
    const envelopes = [receipt, invoicePresentation, possession];
    const results = await Promise.all(envelopes.map((text, i) => verifyStatement(text, contexts[i]!)));
    expect(results.map((r) => r.status)).toEqual(['valid', 'valid', 'valid']);
    expect(replayStore.size).toBe(3);
    expect(results[0]!.established).toEqual([
      'stealth-key-control-at-issuance', 'audience-challenge-binding',
      'stealth-address-derivation', 'shared-secret-dleq', 'payee-meta-address-pinned',
    ]);
    expect(results[0]!.notEstablished).toEqual(expect.arrayContaining(['amount-or-asset', 'announcement-on-chain-final']));
    expect(results[1]!.established).toEqual(['issuer-attested-fields', 'holder-presentation-binding', 'audience-challenge-binding']);
    expect(results[1]!.notEstablished).toEqual(expect.arrayContaining(['invoice-paid', 'invoice-valid-or-unexpired', 'undisclosed-field-values']));
    expect(results[1]!.disclosed).toEqual({
      statement: S2,
      issuerPublicKey: pubHex(7),
      holderPublicKey: pubHex(9),
      invoiceCommitment: issued.attestation.payload.invoiceCommitment,
      fields: [{ path: 'feePolicy', value: issued.invoice.feePolicy }, { path: 'token', value: issued.invoice.token }],
    });
    expect(invoicePresentation).not.toContain(issued.invoice.memo);
    expect(results[2]!.established).toEqual(['key-possession-at-issuance', 'audience-challenge-binding']);
    expect(results[2]!.notEstablished).toEqual(expect.arrayContaining(['balance', 'payment-authority', 'verifier-origin-binding']));
    for (const [i, text] of envelopes.entries()) {
      const replayed = await verifyStatement(text, contexts[i]!);
      expect(replayed).toMatchObject({ status: 'invalid', reason: 'REPLAYED' });
      expectNoAcceptedClaims(replayed);
    }
  });

  it('consumes one challenge across differently signed disclosure sets, while a newly signed challenge remains usable', async () => {
    const issued = issueInvoice();
    const alternatives = [present(issued, ['token']), present(issued, ['feePolicy'])];
    expect(alternatives[0]).not.toBe(alternatives[1]);
    const expectations = { issuerPublicKey: pubHex(7) };
    for (const text of alternatives) {
      expect((await verifyStatement(text, verifierContext(S2, expectations))).status).toBe('valid');
    }
    const store = new MemoryReplayStore(() => NOW);
    const replay = { policy: 'single-use', store } as const;
    const results = await Promise.all(alternatives.map((text) => verifyStatement(text, verifierContext(S2, expectations, replay))));
    expect(results.filter((r) => r.status === 'valid')).toHaveLength(1);
    const loser = results.find((r) => r.status !== 'valid')!;
    expect(loser).toMatchObject({ status: 'invalid', reason: 'REPLAYED' });
    expectNoAcceptedClaims(loser);
    const fresh = present(issued, ['feePolicy', 'token'], NEXT_CHALLENGE);
    expect((await verifyStatement(fresh, verifierContext(S2, expectations, replay, NEXT_CHALLENGE))).status).toBe('valid');
    expect(store.size).toBe(2);
  });

  it('refuses openings transplanted between fresh issuances of the same invoice, issuer and holder', async () => {
    const first = issueInvoice();
    const second = issueInvoice();
    expect(first.invoiceOpening.invoiceDigest).toBe(`0x${bytesToHex(invoiceDigest(first.invoice))}`);
    expect(second.invoiceOpening.invoiceDigest).toBe(first.invoiceOpening.invoiceDigest);
    expect(first.attestation.payload.invoiceCommitment).not.toBe(second.attestation.payload.invoiceCommitment);
    const firstText = present(first, ['memo']);
    const secondText = present(second, ['memo']);
    const firstEnvelope = JSON.parse(firstText) as { body: { disclosures: unknown[]; holderSignature: string } };
    const secondEnvelope = JSON.parse(secondText) as { body: { disclosures: unknown[]; holderSignature: string } };
    const ctx = verifierContext(S2, { issuerPublicKey: pubHex(7), requiredPaths: ['memo'] });
    expect((await verifyStatement(firstText, ctx)).status).toBe('valid');
    expect((await verifyStatement(secondText, ctx)).status).toBe('valid');
    secondEnvelope.body.disclosures = firstEnvelope.body.disclosures;
    secondEnvelope.body.holderSignature = firstEnvelope.body.holderSignature;
    const transplanted = await verifyStatement(canonicalize(secondEnvelope), ctx);
    expect(transplanted).toMatchObject({ status: 'invalid', reason: 'COMMITMENT_MISMATCH' });
    expectNoAcceptedClaims(transplanted);
    expect(() => present({ ...second, openings: first.openings }, ['memo'])).toThrow(expect.objectContaining({ code: 'BAD_INPUT' }));
  });
});

describe('P12 public API acceptance: real receipt proof, evidence and replay composition', () => {
  it('retries unavailable, nonfinal and mismatching evidence without consuming the challenge, then accepts it once', async () => {
    const text = await createStealthReceipt({ ...payment.input, registry: new EphemeralTestReceiptIssuanceRegistry() });
    const store = new MemoryReplayStore(() => NOW);
    const queries: AnnouncementLookup[] = [];
    let evidence: AnnouncementEvidence = { kind: 'unavailable' };
    const ctx = verifierContext(S1, {
      chainId: payment.chainId,
      payee,
      evidence: {
        mode: 'required',
        approvedAnnouncers: [EMITTER],
        port: { lookup: (query) => { queries.push(query); return Promise.resolve(evidence); } },
      },
    }, { policy: 'single-use', store });
    const failures = [
      { evidence: { kind: 'unavailable' } as AnnouncementEvidence, status: 'indeterminate', reason: 'EVIDENCE_UNAVAILABLE' },
      { evidence: foundEvidence(payment, { final: false }), status: 'indeterminate', reason: 'EVIDENCE_NOT_FINAL' },
      { evidence: foundEvidence(payment, { stealthAddress: `0x${'11'.repeat(20)}` }), status: 'invalid', reason: 'EVIDENCE_MISMATCH' },
    ];
    for (const scenario of failures) {
      evidence = scenario.evidence;
      const result = await verifyStatement(text, ctx);
      expect(result).toMatchObject({ status: scenario.status, reason: scenario.reason });
      expectNoAcceptedClaims(result);
      expect(store.size).toBe(0);
    }
    evidence = foundEvidence(payment);
    const accepted = await verifyStatement(text, ctx);
    expect(accepted.status).toBe('valid');
    expect(accepted.established).toContain('announcement-on-chain-final');
    expect(accepted.notEstablished).toContain('announcement-authenticity');
    expect(accepted.notEstablished).toContain('amount-or-asset');
    expect(store.size).toBe(1);
    const replayed = await verifyStatement(text, ctx);
    expect(replayed).toMatchObject({ status: 'invalid', reason: 'REPLAYED' });
    expectNoAcceptedClaims(replayed);
    expect(queries).toEqual(Array.from({ length: 5 }, () => ({
      chainId: payment.chainId, txHash: payment.txHash, logIndex: payment.logIndex,
    })));
  });

  it('keeps the original payee, chain, announcer, challenge and replay store while evidence is pending', async () => {
    const text = await createStealthReceipt({ ...payment.input, registry: new EphemeralTestReceiptIssuanceRegistry() });
    const pending = deferred<AnnouncementEvidence>();
    const originalStore = new MemoryReplayStore(() => NOW);
    const replacementStore = new MemoryReplayStore(() => NOW);
    const queries: AnnouncementLookup[] = [];
    const ctx = {
      ...verifierContext(S1, cryptoExpectations),
      replay: { policy: 'single-use' as const, store: originalStore },
      expectations: {
        chainId: payment.chainId,
        payee: { ...payee },
        evidence: {
          mode: 'required' as const,
          approvedAnnouncers: [EMITTER],
          port: { lookup: (query: AnnouncementLookup) => { queries.push(query); return pending.promise; } },
        },
      },
    };
    const verification = verifyStatement(text, ctx);
    expect(queries).toHaveLength(1);
    ctx.audience = 'changed.example';
    ctx.challenge = NEXT_CHALLENGE;
    ctx.expectations.chainId = 1;
    ctx.expectations.payee.viewingPublicKey = pubHex(11);
    ctx.expectations.evidence.approvedAnnouncers[0] = `0x${'22'.repeat(20)}`;
    ctx.expectations.evidence.port.lookup = () => Promise.resolve({ kind: 'unavailable' });
    ctx.replay.store = replacementStore;
    pending.resolve(foundEvidence(payment));
    const accepted = await verification;
    expect(accepted.status).toBe('valid');
    expect(accepted.disclosed).toMatchObject({ chainId: payment.chainId, payee });
    expect(accepted.established).toContain('announcement-on-chain-final');
    expect(originalStore.size).toBe(1);
    expect(replacementStore.size).toBe(0);
    const changed = await verifyStatement(text, ctx);
    expect(changed).toMatchObject({ status: 'invalid', reason: 'CHAIN_MISMATCH' });
    expectNoAcceptedClaims(changed);
    expect(queries).toHaveLength(1);
  });
});

describe('P12 public API acceptance: irreversible disclosure and reservation failures', () => {
  it('preserves issuance after a lost registry acknowledgement and supports a safe idempotent receipt retry', async () => {
    const backing = new EphemeralTestReceiptIssuanceRegistry();
    let loseAcknowledgement = true;
    const registry: ReceiptIssuanceRegistry = {
      async markIssued(address) {
        const result = await backing.markIssued(address);
        if (loseAcknowledgement) {
          loseAcknowledgement = false;
          throw new Error('simulated acknowledgement loss after commit');
        }
        return result;
      },
      markExported: (address) => backing.markExported(address),
    };
    await expect(createStealthReceipt({ ...payment.input, registry })).rejects.toMatchObject({ code: 'REGISTRY_UNAVAILABLE' });
    await expect(reserveStealthKeyExport(registry, { stealthAddress: payment.stealthAddress })).rejects.toMatchObject({ code: 'EXPORT_BLOCKED' });
    const retried = await createStealthReceipt({ ...payment.input, registry });
    expect((await verifyStatement(retried, verifierContext(S1, cryptoExpectations))).status).toBe('valid');
    await expect(reserveStealthKeyExport(registry, { stealthAddress: payment.stealthAddress })).rejects.toMatchObject({ code: 'EXPORT_BLOCKED' });
  });

  it('preserves an export reservation after a lost acknowledgement and refuses later real receipt issuance', async () => {
    const backing = new EphemeralTestReceiptIssuanceRegistry();
    let loseAcknowledgement = true;
    const registry: ReceiptIssuanceRegistry = {
      markIssued: (address) => backing.markIssued(address),
      async markExported(address) {
        const result = await backing.markExported(address);
        if (loseAcknowledgement) {
          loseAcknowledgement = false;
          throw new Error('simulated acknowledgement loss after commit');
        }
        return result;
      },
    };
    await expect(reserveStealthKeyExport(registry, { stealthAddress: payment.stealthAddress })).rejects.toMatchObject({ code: 'REGISTRY_UNAVAILABLE' });
    await expect(createStealthReceipt({ ...payment.input, registry })).rejects.toMatchObject({ code: 'RECEIPT_BLOCKED' });
    await expect(reserveStealthKeyExport(registry, { stealthAddress: payment.stealthAddress })).resolves.toBeUndefined();
    await expect(createStealthReceipt({ ...payment.input, registry, chainId: payment.chainId + 1 })).rejects.toMatchObject({ code: 'RECEIPT_BLOCKED' });
  });

  it('does not release an issuance reservation when a verifier rejects the already disclosed receipt', async () => {
    const registry = new EphemeralTestReceiptIssuanceRegistry();
    const text = await createStealthReceipt({ ...payment.input, registry });
    const wrongChallenge = await verifyStatement(text, verifierContext(S1, cryptoExpectations, REUSABLE, NEXT_CHALLENGE));
    expect(wrongChallenge).toMatchObject({ status: 'invalid', reason: 'CHALLENGE_MISMATCH' });
    expectNoAcceptedClaims(wrongChallenge);
    const expired = await verifyStatement(text, { ...verifierContext(S1, cryptoExpectations), nowSec: NOW + 600 });
    expect(expired).toMatchObject({ status: 'stale', reason: 'EXPIRED' });
    expectNoAcceptedClaims(expired);
    await expect(reserveStealthKeyExport(registry, { stealthAddress: payment.stealthAddress })).rejects.toMatchObject({ code: 'EXPORT_BLOCKED' });
  });

  it('demonstrates on synthetic keys why a disclosed receipt and an exported payment key must never be combined', async () => {
    const registry = new EphemeralTestReceiptIssuanceRegistry();
    const text = await createStealthReceipt({ ...payment.input, registry });
    expect((await verifyStatement(text, verifierContext(S1, cryptoExpectations))).status).toBe('valid');
    const envelope = JSON.parse(text) as { body: { facts: { sharedSecret: string } } };
    const order = secp256k1.Point.Fn.ORDER;
    const tweak = bytesToNumberBE(keccak_256(hexToBytes(envelope.body.facts.sharedSecret.slice(2)))) % order;
    // q is held by this synthetic fixture, not obtained through the guarded export API.
    const recovered = numberToBytesBE((bytesToNumberBE(payment.stealthSecret) - tweak + order) % order, 32);
    try {
      expect(recovered).toEqual(payment.spendingSecret);
      expect(`0x${bytesToHex(secp256k1.getPublicKey(recovered, true))}`).toBe(payment.spendingPublicKey);
    } finally {
      recovered.fill(0);
    }
    await expect(reserveStealthKeyExport(registry, { stealthAddress: payment.stealthAddress })).rejects.toMatchObject({ code: 'EXPORT_BLOCKED' });
  });
});

describe('P12 bounded security stress: competing valid proofs and delayed evidence', () => {
  it('admits one of 4..12 independently presented requests per challenge under seeded order and duplicate pressure', async () => {
    const issued = issueInvoice();
    const selections = [['token'], ['feePolicy'], ['memo'], ['feePolicy', 'token']] as const;
    await fc.assert(fc.asyncProperty(
      fc.uint8Array({ minLength: 32, maxLength: 32 }),
      fc.shuffledSubarray([0, 1, 2, 3], { minLength: 4, maxLength: 4 }),
      fc.integer({ min: 1, max: 3 }),
      async (challengeBytes, order, repeats) => {
        const challenge: HexString = `0x${bytesToHex(challengeBytes)}`;
        const store = new MemoryReplayStore(() => NOW);
        const ctx = verifierContext(S2, { issuerPublicKey: pubHex(7) }, { policy: 'single-use', store }, challenge);
        const texts = order.map((i) => present(issued, selections[i]!, challenge));
        const requests = Array.from({ length: repeats }, () => texts).flat();
        const results = await Promise.all(requests.map((text) => verifyStatement(text, ctx)));
        expect(results.filter((r) => r.status === 'valid')).toHaveLength(1);
        expect(store.size).toBe(1);
        for (const result of results.filter((r) => r.status !== 'valid')) {
          expect(result).toMatchObject({ status: 'invalid', reason: 'REPLAYED' });
          expectNoAcceptedClaims(result);
        }
      },
    ), { seed: 0x5d120026, numRuns: 24, endOnFailure: true });
  });

  it('admits one of three genuine receipts while concurrent unavailable, nonfinal and mismatched evidence consumes nothing', async () => {
    await fc.assert(fc.asyncProperty(
      fc.shuffledSubarray([0, 1, 2, 3, 4, 5], { minLength: 6, maxLength: 6 }),
      async (completionOrder) => {
        const registry = new EphemeralTestReceiptIssuanceRegistry();
        const texts = await Promise.all(Array.from({ length: 6 }, () => createStealthReceipt({ ...payment.input, registry })));
        const evidence = [
          foundEvidence(payment),
          foundEvidence(payment),
          { kind: 'unavailable' } as AnnouncementEvidence,
          foundEvidence(payment, { final: false }),
          foundEvidence(payment, { stealthAddress: `0x${'11'.repeat(20)}` }),
          foundEvidence(payment),
        ];
        const pending = evidence.map(() => deferred<AnnouncementEvidence>());
        const store = new MemoryReplayStore(() => NOW);
        let lookups = 0;
        const requests = texts.map((text, i) => verifyStatement(text, verifierContext(S1, {
          chainId: payment.chainId,
          payee,
          evidence: {
            mode: 'required',
            approvedAnnouncers: [EMITTER],
            port: { lookup: () => { lookups++; return pending[i]!.promise; } },
          },
        }, { policy: 'single-use', store })));
        expect(lookups).toBe(6);
        expect(store.size).toBe(0);
        for (const i of completionOrder) pending[i]!.resolve(evidence[i]!);
        const results = await Promise.all(requests);
        expect(results.filter((r) => r.status === 'valid')).toHaveLength(1);
        expect(results.filter((r) => r.reason === 'REPLAYED')).toHaveLength(2);
        expect(results[2]).toMatchObject({ status: 'indeterminate', reason: 'EVIDENCE_UNAVAILABLE' });
        expect(results[3]).toMatchObject({ status: 'indeterminate', reason: 'EVIDENCE_NOT_FINAL' });
        expect(results[4]).toMatchObject({ status: 'invalid', reason: 'EVIDENCE_MISMATCH' });
        expect(store.size).toBe(1);
        for (const result of results.filter((r) => r.status !== 'valid')) expectNoAcceptedClaims(result);
      },
    ), { seed: 0x5d120027, numRuns: 12, endOnFailure: true });
  });
});
