/**
 * Shared fixture for the evidence suites (not a test file, no suite runs on import): one CT-1 payment built into a locked
 * statement, a seller expectation and mutable evidence, plus the no-leak verdict assertion.
 */
import { sha256 } from 'viem';
import { expect } from 'vitest';
import { UINT64_MAX } from '../../../abi.js';
import { seededBytes } from '../fixtures.testutil.js';
import { SecretAmount } from '../secret.js';
import { ct1Payment, ct1Pins, deploymentIndexOf, hexBytes, type Ct1FixturePayment } from './ct1-fixture.testutil.js';
import { verifyPayerEvidence, verifySellerEvidence } from './evidence.js';
import { protocolFixedTerms } from './fee-terms.js';
import type {
  AuthorizedAmounts,
  ChainView,
  PayerSettlementStatementV1,
  ReceiptLogView,
  ReceiptView,
  SellerExpectationV1,
  SettlementPinsV1,
  SettlementVerdict,
  TxView,
} from './model.js';
import { buildSellerExpectation, decodePayerStatement, lockPayerStatement } from './statement.js';

export type Label = Ct1FixturePayment['label'];
export type Mut<T> = { -readonly [K in keyof T]: T[K] };
export type MLog = Omit<Mut<ReceiptLogView>, 'topics'> & { topics: string[] };
export interface Ev {
  tx: Mut<TxView> | null;
  receipt: (Omit<Mut<ReceiptView>, 'logs'> & { logs: MLog[] }) | null;
  chain: Mut<ChainView>;
  decryptions: Array<{ handle: string; contractAddress: string; value: unknown; source: string }>;
  proofBytes?: Uint8Array;
}
export const LABELS: Label[] = [
  'seller-pays-1e6',
  'payer-pays-net-1e6',
  'fee-boundary-400',
  'zero-fee-399',
  'silent-zero-insufficient',
  'second-payer',
  'other-router-token',
];
const sha = (n: string): string => `sha256:${n.repeat(64)}`;
const kec = (n: string): string => `keccak256:${n.repeat(64)}`;
const RECORD_ID = '00112233445566778899aabbccddeeff';
const UINT64_OK = { min: 0n, max: UINT64_MAX };
export const secret = (v: bigint): SecretAmount => SecretAmount.from(v, UINT64_OK);

/** Everything one fixture payment needs, built fresh (statements, amounts and SecretAmounts are single-use friendly). */
export interface Case {
  readonly label: Label;
  readonly p: Ct1FixturePayment;
  readonly pins: SettlementPinsV1;
  readonly statement: PayerSettlementStatementV1;
  readonly amounts: AuthorizedAmounts;
  readonly expectation: SellerExpectationV1;
  readonly expectedNet: bigint;
  readonly t: string;
  readonly h: string;
  /** Fresh evidence; `view` selects decryptions (payer: t,h; seller: h) and proof bytes (payer only). */
  readonly evidence: (view: 'payer' | 'seller') => Ev;
  readonly payer: (ev: unknown, opts?: { minPinBlock?: number }) => Promise<SettlementVerdict>;
  readonly seller: (ev: unknown, net?: SecretAmount) => Promise<SettlementVerdict>;
}

export function buildCase(label: Label, over: { pins?: SettlementPinsV1; proof?: Uint8Array } = {}): Case {
  const p = ct1Payment(label);
  const pins = over.pins ?? ct1Pins(deploymentIndexOf(label));
  const payerPays = label === 'payer-pays-net-1e6';
  const deadline = BigInt(p.deadline);
  const feePolicy = payerPays ? 'payer_pays' : 'seller_pays';
  const terms = protocolFixedTerms(feePolicy);
  const proof = over.proof ?? hexBytes(p.inputProof);
  const locked = lockPayerStatement({
    invoiceDigest: kec('1'),
    invoiceExpiresAt: Number(deadline) + 1,
    feePolicy,
    assetDigest: sha('2'),
    planDigest: sha('3'),
    disclosureDigest: sha('4'),
    recordId: RECORD_ID,
    pins,
    payer: p.payer,
    stealth: p.stealth,
    amountHandle: p.amountHandle,
    inputProof: hexBytes(p.inputProof),
    amount: SecretAmount.from(payerPays ? 1_000_000n : BigInt(p.gross)),
    feeTerms: terms,
    deadline,
    maxBufferWei: BigInt(p.maxBufferWei),
    ephemeralPubKey: p.ephemeralPubKey,
    viewTag: p.viewTag,
    sessionEpoch: 3,
    nowSec: Number(deadline) - 100,
    rng: seededBytes(1),
  });
  // Lock over the real proof (the lock parses it); a test-supplied proof only changes the bound digest.
  const { amounts } = locked;
  const statement =
    over.proof === undefined
      ? locked.statement
      : decodePayerStatement({ ...locked.statement, inputProofDigest: `sha256:${sha256(over.proof).slice(2)}` });
  const { expectation } = buildSellerExpectation({
    pins,
    invoiceDigest: kec('1'),
    stealth: p.stealth,
    ephemeralPubKey: p.ephemeralPubKey,
    viewTag: p.viewTag,
    feeTerms: terms,
  });
  const gross = BigInt(p.gross);
  const expectedNet = payerPays ? 1_000_000n : gross - gross / 400n;
  const tx = (): Mut<TxView> => {
    const { nonce: _nonce, ...rest } = p.tx;
    void _nonce;
    return structuredClone(rest);
  };
  const evidence = (view: 'payer' | 'seller'): Ev => ({
    tx: tx(),
    receipt: structuredClone(p.receipt) as unknown as NonNullable<Ev['receipt']>,
    chain: { headNumber: p.receipt.blockNumber + 2, canonicalHashAtReceiptHeight: p.receipt.blockHash, minConfirmations: 3 },
    decryptions:
      view === 'payer'
        ? [
            { handle: p.handles.transferred, contractAddress: pins.token, value: secret(BigInt(p.decrypted.payerTransferred)), source: 'user-decrypt' },
            { handle: p.handles.netSent, contractAddress: pins.token, value: secret(BigInt(p.decrypted.payerNetSent)), source: 'user-decrypt' },
          ]
        : [{ handle: p.handles.netSent, contractAddress: pins.token, value: secret(BigInt(p.decrypted.stealthNetSent)), source: 'user-decrypt' }],
    ...(view === 'payer' ? { proofBytes: new Uint8Array(proof) } : {}),
  });
  return {
    label,
    p,
    pins,
    statement,
    amounts,
    expectation,
    expectedNet,
    t: p.handles.transferred,
    h: p.handles.netSent,
    evidence,
    payer: (ev, opts) => verifyPayerEvidence(statement, amounts, ev, pins, opts),
    seller: (ev, net) => verifySellerEvidence(expectation, net ?? secret(expectedNet), ev, pins),
  };
}

/** No verdict may carry an address, handle, hash or amount-like value. */
export function expectNoLeak(v: SettlementVerdict): void {
  const text = JSON.stringify(v);
  expect(text).not.toMatch(/0x[0-9a-fA-F]{40}/);
  expect(text).not.toMatch(/0x[0-9a-fA-F]{64}/);
  expect(Object.isFrozen(v) && Object.isFrozen(v.checks)).toBe(true);
  expect(v.trust).toBe('trust-based');
}
