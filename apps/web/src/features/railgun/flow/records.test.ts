import { describe, expect, it } from 'vitest';
import { type SubmissionRecord, decodeInvoiceLink, decodeProfile, decodeSubmission, encodeInvoiceLink, encodeProfile, encodeSubmission } from './records';

const text = (v: unknown): Uint8Array => new TextEncoder().encode(typeof v === 'string' ? v : JSON.stringify(v));
const HASH = `0x${'ab'.repeat(32)}`;
const ID = `sha256:${'cd'.repeat(32)}`;
const TOKEN = `0x${'11'.repeat(20)}`;
const ADDRESS = `0zk1${'q'.repeat(123)}`;

describe('documents of the flow', () => {
  it('reads back what it wrote', () => {
    for (const p of [{ address: ADDRESS, exportedSequence: null }, { address: ADDRESS, exportedSequence: 7 }]) expect(decodeProfile(encodeProfile(p))).toEqual(p);
    const s: SubmissionRecord = { op: 'deposit', asset: TOKEN, amount: 1_250_000n, createdAt: 1_800_000_000, steps: ['approval', 'settlement'], hashes: [HASH, null], invoice: null };
    expect(decodeSubmission(encodeSubmission(s))).toEqual(s);
    const r = { ...s, op: 'private-transfer' as const, steps: [], hashes: [], invoice: { digest: HASH, request: HASH } };
    expect(decodeSubmission(encodeSubmission(r))).toEqual(r);
    expect(decodeInvoiceLink(encodeInvoiceLink({ intentDigest: ID, requestDigest: HASH }))).toEqual({ intentDigest: ID, requestDigest: HASH });
  });

  it('returns null for a missing, damaged, longer or newer document', () => {
    const p = { v: 1, address: ADDRESS, exportedSequence: null };
    for (const bad of [null, text('{'), text('null'), text({ ...p, v: 2 }), text({ ...p, extra: 1 }), text({ ...p, address: '0zk1' }), text({ ...p, exportedSequence: -1 }), text({ v: 1, address: ADDRESS })]) expect(decodeProfile(bad)).toBeNull();
    const s = { v: 1, op: 'deposit', asset: TOKEN, amount: '1', createdAt: 1, steps: ['settlement'], hashes: [null], invoice: null };
    expect(decodeSubmission(text(s))).not.toBeNull();
    for (const over of [{ op: 'exit-to-origin' }, { asset: 'native' }, { amount: '-1' }, { amount: '01' }, { amount: 1 }, { createdAt: 0 }, { steps: ['other'] }, { steps: 'settlement' }, { hashes: [] }, { hashes: ['0x1'] }, { hashes: null }, { invoice: {} }, { invoice: { digest: HASH, request: 1 } }, { v: 2 }]) {
      expect(decodeSubmission(text({ ...s, ...over })), JSON.stringify(over)).toBeNull();
    }
    for (const over of [{ intentDigest: HASH }, { requestDigest: ID }, { v: 3 }, { more: 1 }]) expect(decodeInvoiceLink(text({ v: 1, intentDigest: ID, requestDigest: HASH, ...over })), JSON.stringify(over)).toBeNull();
  });
});
