/**
 * Regression (M2 W-A note): lockPayerStatement must validate every caller field before it draws randomness, so a
 * malformed request consumes no CSPRNG output and creates no nonce or blinding. Control: a valid request draws
 * exactly four 32-byte values (intent nonce, then gross, net and fee blindings).
 */
import { describe, expect, it } from 'vitest';
import { P13Error } from '../errors.js';
import { SecretAmount } from '../secret.js';
import { seededBytes } from '../fixtures.testutil.js';
import { ct1Payment, ct1Pins, hexBytes } from './ct1-fixture.testutil.js';
import { protocolFixedTerms } from './fee-terms.js';
import { lockPayerStatement, type LockPayerStatementInput } from './statement.js';

const p = ct1Payment('seller-pays-1e6');

function input(over: Partial<LockPayerStatementInput>, calls: number[]): LockPayerStatementInput {
  const inner = seededBytes(11);
  return {
    invoiceDigest: `keccak256:${'11'.repeat(32)}`,
    invoiceExpiresAt: Number(p.deadline) + 10,
    feePolicy: 'seller_pays',
    assetDigest: `sha256:${'22'.repeat(32)}`,
    planDigest: `sha256:${'33'.repeat(32)}`,
    disclosureDigest: `sha256:${'44'.repeat(32)}`,
    recordId: 'ab'.repeat(16),
    pins: ct1Pins(0),
    payer: p.payer,
    stealth: p.stealth,
    amountHandle: p.amountHandle,
    inputProof: hexBytes(p.inputProof),
    amount: SecretAmount.from(BigInt(p.gross)),
    feeTerms: protocolFixedTerms('seller_pays'),
    deadline: BigInt(p.deadline),
    maxBufferWei: BigInt(p.maxBufferWei),
    ephemeralPubKey: p.ephemeralPubKey,
    viewTag: p.viewTag,
    sessionEpoch: 1,
    nowSec: 1_700_000_000,
    rng: (n: number) => {
      calls.push(n);
      return inner(n);
    },
    ...over,
  };
}

function codeOf(fn: () => unknown): string | undefined {
  try {
    fn();
    return undefined;
  } catch (e) {
    return e instanceof P13Error ? e.code : 'non-p13';
  }
}

describe('lockPayerStatement validates before drawing randomness', () => {
  it('control: a valid request draws exactly four 32-byte values', () => {
    const calls: number[] = [];
    lockPayerStatement(input({}, calls));
    expect(calls).toEqual([32, 32, 32, 32]);
  });
  const bad: [string, Partial<LockPayerStatementInput>][] = [
    ['payer not lowercase', { payer: p.payer.toUpperCase().replace('0X', '0x') }],
    ['stealth equals payer', { stealth: p.payer }],
    ['handle with wrong type byte', { amountHandle: `${p.amountHandle.slice(0, -4)}0400` }],
    ['ephemeral key prefix', { ephemeralPubKey: `0x04${p.ephemeralPubKey.slice(4)}` }],
    ['view tag length', { viewTag: '0xabcd' }],
    ['record id length', { recordId: 'ab' }],
    ['invoice digest format', { invoiceDigest: 'sha256:xyz' }],
    ['session epoch negative', { sessionEpoch: -1 }],
    ['input proof that does not parse (R1-SEC-13)', { inputProof: new Uint8Array([9, 9, 9]) }],
    ['input proof for another handle (R1-SEC-13)', { inputProof: hexBytes(ct1Payment('second-payer').inputProof) }],
    ['input proof over the size bound', { inputProof: new Uint8Array(5000) }],
    ['re-prototyped BigInt64Array input proof', { inputProof: Object.setPrototypeOf(new BigInt64Array(40), Uint8Array.prototype) as Uint8Array }],
    ['re-prototyped Float64Array input proof carrying the real bytes', { inputProof: Object.setPrototypeOf(Float64Array.from(hexBytes(p.inputProof)), Uint8Array.prototype) as Uint8Array }],
  ];
  it('refuses fee terms the protocol cannot enforce with no rng call (R1-SEC-08)', () => {
    const calls: number[] = [];
    const sampled = { ...protocolFixedTerms('seller_pays'), rateSource: 'sampled' as const };
    expect(codeOf(() => lockPayerStatement(input({ feeTerms: sampled }, calls)))).toBe('P13_FEE_UNSUPPORTED');
    expect(calls).toEqual([]);
  });
  for (const [name, over] of bad) {
    it(`refuses ${name} with no rng call`, () => {
      const calls: number[] = [];
      expect(codeOf(() => lockPayerStatement(input(over, calls)))).toBe('P13_RECORD_INVALID');
      expect(calls).toEqual([]);
    });
  }
});
