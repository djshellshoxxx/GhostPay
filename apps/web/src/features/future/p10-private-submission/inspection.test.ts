import { beforeAll, describe, expect, it } from 'vitest';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { keccak256, parseTransaction, serializeTransaction, toHex } from 'viem/utils';
import type { Hex } from 'viem';
import { classifySubmissionOutcome, inspectPrivateSubmission, type PrivateSubmissionInspection, type PrivateSubmissionReview } from './inspection';

let signed: Hex;
let review: PrivateSubmissionReview;
const nowMs = 1_800_000_000_000;
const genesisHash = '0x' + 'a1'.repeat(32);

beforeAll(async () => {
  // Synthetic zero-value Sepolia transaction, signed in memory. No transport exists in this fixture.
  const account = privateKeyToAccount(generatePrivateKey());
  signed = await account.signTransaction({
    type: 'eip1559', chainId: 11155111, nonce: 0, gas: 21_000n,
    maxFeePerGas: 2n, maxPriorityFeePerGas: 1n, value: 0n,
    to: '0x0000000000000000000000000000000000000001',
  });
  review = {
    version: 1, requiredMode: 'private-only', chainId: '11155111', genesisHash,
    serviceId: 'fixture', adapterVersion: 'v1', endpointPolicyRevision: 'fixture-revision-1',
    intentDigest: '0x' + '12'.repeat(32), payloadHash: keccak256(signed), signerAddress: account.address, sessionEpoch: 7,
    expiryTime: String(nowMs + 10_000), expiryBlock: '105',
  };
});

function fixture(): PrivateSubmissionInspection {
  return {
    review: { ...review }, current: { ...review }, signedPayload: signed, route: 'explicit-private-service',
    signal: new AbortController().signal,
    clock: { nowMs, latestObservedMs: nowMs, rollbackObservedSinceReview: false, deadlineMs: nowMs + 20_000 },
    block: { chainId: review.chainId, genesisHash, height: '104', observedAtMs: nowMs, freshUntilMs: nowMs + 1000 },
  };
}

describe('offline P10 review and acknowledgement', () => {
  it('compares signed bytes with the exact testnet review and classifies a matching response', async () => {
    const input = fixture();
    expect(await inspectPrivateSubmission(input)).toEqual({ matchesReview: true });
    const response = new TextEncoder().encode(JSON.stringify({ jsonrpc: '2.0', id: 8, result: review.payloadHash }));
    expect(classifySubmissionOutcome(8, review.payloadHash, response)).toBe('acknowledged');
    expect(classifySubmissionOutcome(8, review.payloadHash, 'timeout')).toBe('unknown');
  });

  it('invalidates a prior review on each independently changed binding', async () => {
    for (const change of [
      { chainId: '84532' }, { genesisHash: '0x' + 'b2'.repeat(32) }, { serviceId: 'other' },
      { adapterVersion: 'v2' }, { endpointPolicyRevision: 'revision-2' }, { intentDigest: '0x' + '44'.repeat(32) },
      { payloadHash: '0x' + '21'.repeat(32) }, { signerAddress: '0x' + '42'.repeat(20) }, { sessionEpoch: 8 }, { expiryBlock: '106' },
      { expiryTime: String(nowMs + 60_000) },
    ]) {
      expect(await inspectPrivateSubmission({ ...fixture(), current: { ...review, ...change } })).toEqual({
        matchesReview: false, reason: 'review-changed',
      });
    }
  });

  it('refuses cancellation, wallet-controlled routing, and a disabled chain', async () => {
    expect((await inspectPrivateSubmission({ ...fixture(), signal: AbortSignal.abort() })).matchesReview).toBe(false);
    expect((await inspectPrivateSubmission({ ...fixture(), route: 'wallet-managed' })).matchesReview).toBe(false);
    for (const chainId of ['1', '0xAA36A7', '00011155111']) {
      const unsupported = { ...review, chainId };
      expect((await inspectPrivateSubmission({ ...fixture(), current: unsupported, review: unsupported })).matchesReview).toBe(false);
    }
  });

  it('fails closed for missing block evidence, an expired review, and different payload bytes', async () => {
    const { block, ...noBlock } = fixture();
    expect((await inspectPrivateSubmission(noBlock)).matchesReview).toBe(false);
    expect((await inspectPrivateSubmission({ ...fixture(), block: { ...block!, height: '105' } })).matchesReview).toBe(false);
    for (const payload of ['0x', '0x0', '0xzz', signed + '00', '0x' + '11'.repeat(128 * 1024 + 1)]) {
      expect((await inspectPrivateSubmission({ ...fixture(), signedPayload: payload as Hex })).matchesReview).toBe(false);
    }
  });

  it('rejects cross-chain, unsigned and invalid envelopes even with a matching hash', async () => {
    const tx = { type: 'eip1559', chainId: 11155111, nonce: 0, gas: 21_000n, maxFeePerGas: 2n, maxPriorityFeePerGas: 1n, value: 0n } as const;
    const otherAccount = privateKeyToAccount(generatePrivateKey());
    for (const bytes of ['0x01' as const, serializeTransaction(tx), await otherAccount.signTransaction({ ...tx, chainId: 84532 }), await otherAccount.signTransaction(tx)]) {
      const misidentified = { ...review, payloadHash: keccak256(bytes) };
      expect((await inspectPrivateSubmission({ ...fixture(), review: misidentified, current: misidentified, signedPayload: bytes })).matchesReview).toBe(false);
    }
  });

  it('rejects missing cancellation state and an abort during signer recovery', async () => {
    const controller = new AbortController();
    const pending = inspectPrivateSubmission({ ...fixture(), signal: controller.signal });
    controller.abort();
    expect(await pending).toEqual({ matchesReview: false, reason: 'cancelled' });
    expect((await inspectPrivateSubmission({ ...fixture(), signal: {} as AbortSignal })).matchesReview).toBe(false);
  });

  it('accepts replay-protected legacy and access-list testnet transactions', async () => {
    const signer = privateKeyToAccount(generatePrivateKey());
    for (const type of ['legacy', 'eip2930'] as const) {
      const signedPayload = await signer.signTransaction({ type, chainId: 11155111, nonce: 0, gas: 21_000n, gasPrice: 2n });
      const bound = { ...review, payloadHash: keccak256(signedPayload), signerAddress: signer.address };
      expect(await inspectPrivateSubmission({ ...fixture(), signedPayload, review: bound, current: bound })).toEqual({ matchesReview: true });
    }
  });

  it('rejects a high-s EVM envelope even when its reviewed hash matches', async () => {
    const tx = parseTransaction(signed);
    if (tx.type !== 'eip1559' || !tx.r || !tx.s || tx.yParity === undefined) throw new Error('Missing signed fixture');
    const order = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
    const signedPayload = serializeTransaction(tx, { r: tx.r, s: toHex(order - BigInt(tx.s), { size: 32 }), yParity: tx.yParity === 0 ? 1 : 0 });
    const bound = { ...review, payloadHash: keccak256(signedPayload) };
    expect(await inspectPrivateSubmission({ ...fixture(), signedPayload, review: bound, current: bound })).toEqual({ matchesReview: false, reason: 'invalid-signed-transaction' });
  });
});
