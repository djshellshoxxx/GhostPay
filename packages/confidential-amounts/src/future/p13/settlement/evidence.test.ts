import { describe, expect, it } from 'vitest';
import { UINT64_MAX } from '../../../abi.js';
import { digestOf } from '../asset.js';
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
import { buildSellerExpectation, lockPayerStatement, payerStatementDigest } from './statement.js';

type Label = Ct1FixturePayment['label'];
type Mut<T> = { -readonly [K in keyof T]: T[K] };
type MLog = Omit<Mut<ReceiptLogView>, 'topics'> & { topics: string[] };
interface Ev {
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
const RECORD_ID = '00112233445566778899aabbccddeeff';
const UINT64_OK = { min: 0n, max: UINT64_MAX };
const secret = (v: bigint): SecretAmount => SecretAmount.from(v, UINT64_OK);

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
  const { statement, amounts } = lockPayerStatement({
    invoiceDigest: sha('1'),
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
    inputProof: proof,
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
  const { expectation } = buildSellerExpectation({
    pins,
    invoiceDigest: sha('1'),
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

const rejects = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
    return 'ok';
  } catch (e) {
    return (e as { code?: string }).code ?? 'other';
  }
};

describe('real CT-1 mock payments are verified in both views (mock trust only)', () => {
  for (const label of LABELS.filter((l) => l !== 'silent-zero-insufficient')) {
    it(`${label}: payer and seller verdicts are verified/delivered`, async () => {
      const c = buildCase(label);
      const pv = await c.payer(c.evidence('payer'));
      const sv = await c.seller(c.evidence('seller'));
      for (const v of [pv, sv]) {
        expect(v).toMatchObject({ state: 'verified', reason: 'delivered', retryable: false, trust: 'trust-based' });
        expectNoLeak(v);
      }
      expect(pv.view).toBe('payer');
      expect(sv.view).toBe('seller');
      expect(pv.checks).toEqual({ receipt: 'ok', calldata: 'ok', announcement: 'ok', symbolic: 'ok', inputProof: 'ok', decryption: 'caller-attested', finality: 'ok' });
      expect(sv.checks).toEqual({ receipt: 'ok', calldata: 'not-applicable', announcement: 'ok', symbolic: 'ok', inputProof: 'not-applicable', decryption: 'caller-attested', finality: 'ok' });
      expect(pv.subjectDigest).toBe(payerStatementDigest(c.statement));
      expect(sv.subjectDigest).toBe(digestOf(c.expectation));
      expect(pv.evidenceKeyDigest).toBe(digestOf({ chainId: 31337, txHash: c.p.receipt.transactionHash }));
      expect(sv.evidenceKeyDigest).toBe(pv.evidenceKeyDigest);
    });
  }

  it('silent-zero-insufficient: payer and seller both report zero-delivery (not an error, not delivered)', async () => {
    const c = buildCase('silent-zero-insufficient');
    const pv = await c.payer(c.evidence('payer'));
    const sv = await c.seller(c.evidence('seller'));
    for (const v of [pv, sv]) {
      expect(v).toMatchObject({ state: 'unknown', reason: 'zero-delivery', retryable: false });
      expect(v.checks).toMatchObject({ receipt: 'ok', announcement: 'ok', symbolic: 'ok', finality: 'ok', decryption: 'caller-attested' });
      expectNoLeak(v);
    }
  });

  it('the evidence the harness builds is accepted for the other fixture deployment with its own pins only', async () => {
    const c = buildCase('other-router-token');
    expect(c.pins.router).not.toBe(ct1Pins(0).router);
    expect((await c.payer(c.evidence('payer'))).reason).toBe('delivered');
  });

  it('accepts mixed-case hex and checksummed addresses in evidence (compared lowercase)', async () => {
    const c = buildCase('seller-pays-1e6');
    const ev = c.evidence('payer');
    const up = (s: string): string => `0x${s.slice(2).toUpperCase()}`;
    ev.tx!.from = up(ev.tx!.from);
    ev.tx!.hash = up(ev.tx!.hash);
    ev.receipt!.from = up(ev.receipt!.from);
    ev.receipt!.blockHash = up(ev.receipt!.blockHash);
    ev.chain.canonicalHashAtReceiptHeight = up(ev.chain.canonicalHashAtReceiptHeight!);
    ev.receipt!.logs.forEach((l) => {
      l.address = up(l.address);
      l.topics = l.topics.map(up);
      l.blockHash = up(l.blockHash);
    });
    ev.decryptions.forEach((d) => (d.handle = up(d.handle)));
    expect((await c.payer(ev)).reason).toBe('delivered');
  });

  it('a receipt with extra Allowed-style logs from other addresses and an explicit removed:false is accepted', async () => {
    const c = buildCase('zero-fee-399');
    const ev = c.evidence('seller');
    ev.receipt!.logs.forEach((l) => (l.removed = false));
    expect((await c.seller(ev)).state).toBe('verified');
  });
});

describe('pin-dependent paths', () => {
  it('unpinned executor: symbolic is unpinned and the verdict is capped at unknown/unverified-source (both views)', async () => {
    const pins = ct1Pins(0, { executor: false });
    const c = buildCase('seller-pays-1e6', { pins });
    const full = buildCase('seller-pays-1e6');
    expect((await full.payer(full.evidence('payer'))).state).toBe('verified');
    const pv = await c.payer(c.evidence('payer'));
    const sv = await c.seller(c.evidence('seller'));
    for (const v of [pv, sv]) {
      expect(v).toMatchObject({ state: 'unknown', reason: 'unverified-source', retryable: false });
      expect(v.checks.symbolic).toBe('unpinned');
      expect(v.checks).toMatchObject({ receipt: 'ok', announcement: 'ok', finality: 'ok', decryption: 'caller-attested' });
    }
  });

  it('the cap also turns a retryable outcome into a final one (retrying cannot change an unpinned executor)', async () => {
    const c = buildCase('seller-pays-1e6', { pins: ct1Pins(0, { executor: false }) });
    const ev = c.evidence('payer');
    ev.decryptions = [];
    const v = await c.payer(ev);
    expect(v).toMatchObject({ state: 'unknown', reason: 'unverified-source', retryable: false });
    const ev2 = c.evidence('payer');
    ev2.chain.headNumber = ev2.receipt!.blockNumber;
    expect((await c.payer(ev2)).reason).toBe('unverified-source');
  });

  it('the cap does not hide a definitive value failure', async () => {
    const c = buildCase('seller-pays-1e6', { pins: ct1Pins(0, { executor: false }) });
    const ev = c.evidence('seller');
    ev.decryptions[0]!.value = secret(1n);
    expect((await c.seller(ev)).reason).toBe('underpaid');
  });

  it('unpinned inputVerification is allowed: verified with inputProof reported as unpinned', async () => {
    const c = buildCase('seller-pays-1e6', { pins: ct1Pins(0, { inputVerification: false }) });
    const v = await c.payer(c.evidence('payer'));
    expect(v).toMatchObject({ state: 'verified', reason: 'delivered' });
    expect(v.checks.inputProof).toBe('unpinned');
  });

  it('pin-stale input verification caps the verdict; a fresh enough pin passes', async () => {
    const c = buildCase('seller-pays-1e6');
    const stale = await c.payer(c.evidence('payer'), { minPinBlock: 1 });
    expect(stale).toMatchObject({ state: 'unknown', reason: 'unverified-source', retryable: false });
    expect(stale.checks.inputProof).toBe('pin-stale');
    const fresh = await c.payer(c.evidence('payer'), { minPinBlock: 0 });
    expect(fresh.state).toBe('verified');
  });

  it('pin-stale also makes the retryable outcomes final (spec 5.3): retrying cannot refresh a stale pin', async () => {
    const c = buildCase('seller-pays-1e6');
    // too few confirmations: retryable `confirmations` with a fresh pin
    const few = c.evidence('payer');
    few.chain.headNumber = few.receipt!.blockNumber + 1;
    const v1 = await c.payer(few, { minPinBlock: 1 });
    expect(v1.checks.inputProof).toBe('pin-stale');
    expect(v1).toMatchObject({ state: 'unknown', reason: 'unverified-source', retryable: false });
    // no decryptions: retryable `not-decrypted` with a fresh pin
    const none = c.evidence('payer');
    none.decryptions = [];
    const v2 = await c.payer(none, { minPinBlock: 1 });
    expect(v2.checks.inputProof).toBe('pin-stale');
    expect(v2).toMatchObject({ state: 'unknown', reason: 'unverified-source', retryable: false });
    // control: the same evidence with a fresh enough pin stays retryable
    const ctl = c.evidence('payer');
    ctl.chain.headNumber = ctl.receipt!.blockNumber + 1;
    expect(await c.payer(ctl, { minPinBlock: 0 })).toMatchObject({ state: 'unknown', reason: 'confirmations', retryable: true });
  });

  it('a pinned signer set that does not contain the coprocessor signer fails V-IP', async () => {
    const pins = ct1Pins(0);
    const bad: SettlementPinsV1 = { ...pins, inputVerification: { ...pins.inputVerification!, signers: [`0x${'11'.repeat(20)}`] } };
    const c = buildCase('seller-pays-1e6', { pins: bad });
    const v = await c.payer(c.evidence('payer'));
    expect(v).toMatchObject({ state: 'unknown', reason: 'binding-mismatch' });
    expect(v.checks.inputProof).toBe('failed');
    expect((await c.seller(c.evidence('seller'))).state).toBe('verified');
  });
});

describe('verdict shape', () => {
  it('no-receipt: unknown, retryable, no evidence key, every check not-run (tx may be null only then)', async () => {
    const c = buildCase('seller-pays-1e6');
    const ev = c.evidence('payer');
    ev.receipt = null;
    ev.tx = null;
    const v = await c.payer(ev);
    expect(v).toMatchObject({ state: 'unknown', reason: 'no-receipt', retryable: true, evidenceKeyDigest: null });
    expect(Object.values(v.checks).every((x) => x === 'not-run')).toBe(true);
    const sv = await c.seller({ ...c.evidence('seller'), receipt: null, tx: null });
    expect(sv.checks).toEqual({ receipt: 'not-run', calldata: 'not-applicable', announcement: 'not-run', symbolic: 'not-run', inputProof: 'not-applicable', decryption: 'not-run', finality: 'not-run' });
    const ev2 = c.evidence('payer');
    ev2.tx = null;
    expect((await c.payer(ev2)).reason).toBe('binding-mismatch');
  });

  it('retryable states: confirmations, reorged, not-decrypted; reverted is its own state', async () => {
    const c = buildCase('seller-pays-1e6');
    const a = c.evidence('payer');
    a.chain.headNumber = a.receipt!.blockNumber + 1;
    expect(await c.payer(a)).toMatchObject({ state: 'unknown', reason: 'confirmations', retryable: true });
    const b = c.evidence('payer');
    b.chain.canonicalHashAtReceiptHeight = null;
    expect(await c.payer(b)).toMatchObject({ state: 'unknown', reason: 'reorged', retryable: true });
    const d = c.evidence('payer');
    d.decryptions = [];
    expect(await c.payer(d)).toMatchObject({ state: 'unknown', reason: 'not-decrypted', retryable: true });
    const r = c.evidence('payer');
    r.receipt!.status = 0;
    expect(await c.payer(r)).toMatchObject({ state: 'reverted', reason: 'reverted', retryable: false });
  });

  it('is deterministic and does not retain or mutate the caller evidence', async () => {
    const c = buildCase('payer-pays-net-1e6');
    const ev = c.evidence('payer');
    const before = JSON.stringify({ tx: ev.tx, receipt: ev.receipt, chain: ev.chain });
    const v1 = await c.payer(ev);
    const v2 = await c.payer(ev);
    expect(v2).toEqual(v1);
    expect(JSON.stringify({ tx: ev.tx, receipt: ev.receipt, chain: ev.chain })).toBe(before);
  });

  // The proof-bytes snapshot is pinned in evidence.review-fixes.test.ts (R2-TQ-5): every read of the proof happens before
  // the first await, so a mutation after the call returns cannot be observed and a test written that way cannot fail.
});

describe('local inputs are checked and throw (evidence never does)', () => {
  it('statement or expectation that disagrees with the pins throws P13_MANIFEST_MISMATCH', async () => {
    const c = buildCase('seller-pays-1e6');
    const other = ct1Pins(1);
    expect(await rejects(verifyPayerEvidence(c.statement, c.amounts, c.evidence('payer'), other))).toBe('P13_MANIFEST_MISMATCH');
    expect(await rejects(verifySellerEvidence(c.expectation, secret(1n), c.evidence('seller'), other))).toBe('P13_MANIFEST_MISMATCH');
    const changed: SettlementPinsV1 = { ...c.pins, provenance: 'reviewed' };
    expect(await rejects(c.payer(c.evidence('payer')).then(() => verifyPayerEvidence(c.statement, c.amounts, c.evidence('payer'), changed)))).toBe('P13_MANIFEST_MISMATCH');
    expect(await rejects(verifyPayerEvidence(c.statement, c.amounts, c.evidence('payer'), { ...c.pins, router: 'nope' }))).toBe('P13_MANIFEST_MISMATCH');
  });

  it('a statement whose pinned addresses differ from the pins throws even when the pins digest matches', async () => {
    const c = buildCase('seller-pays-1e6');
    const forged = { ...c.statement, router: `0x${'77'.repeat(20)}` };
    expect(await rejects(verifyPayerEvidence(forged, c.amounts, c.evidence('payer'), c.pins))).toBe('P13_MANIFEST_MISMATCH');
    const forgedS = { ...c.expectation, token: `0x${'77'.repeat(20)}` };
    expect(await rejects(verifySellerEvidence(forgedS, secret(1n), c.evidence('seller'), c.pins))).toBe('P13_MANIFEST_MISMATCH');
  });

  it('amounts that do not open the commitments throw P13_RECORD_CONFLICT', async () => {
    const c = buildCase('seller-pays-1e6');
    const other = buildCase('seller-pays-1e6');
    const wrong = { ...c.amounts, gross: secret(1n) } as AuthorizedAmounts;
    expect(await rejects(verifyPayerEvidence(c.statement, wrong, c.evidence('payer'), c.pins))).toBe('P13_RECORD_CONFLICT');
    expect(await rejects(verifyPayerEvidence(c.statement, other.amounts, c.evidence('payer'), c.pins))).toBe('ok');
    expect(await rejects(verifyPayerEvidence(c.statement, null as unknown as AuthorizedAmounts, c.evidence('payer'), c.pins))).toBe('P13_RECORD_INVALID');
  });

  it('malformed statement, expectation, expected net and options throw the record codes', async () => {
    const c = buildCase('seller-pays-1e6');
    expect(await rejects(verifyPayerEvidence({ ...c.statement, schema: 'x' } as unknown as PayerSettlementStatementV1, c.amounts, c.evidence('payer'), c.pins))).toBe('P13_RECORD_INVALID');
    expect(await rejects(verifySellerEvidence({ ...c.expectation, viewTag: '0xzz' }, secret(1n), c.evidence('seller'), c.pins))).toBe('P13_RECORD_INVALID');
    expect(await rejects(verifySellerEvidence(c.expectation, 5n as unknown as SecretAmount, c.evidence('seller'), c.pins))).toBe('P13_RECORD_INVALID');
    const gone = secret(5n);
    gone.dispose();
    expect(await rejects(verifySellerEvidence(c.expectation, gone, c.evidence('seller'), c.pins))).toBe('P13_SECRET_DISPOSED');
    expect(await rejects(c.payer(c.evidence('payer'), { minPinBlock: -1 }))).toBe('P13_RECORD_INVALID');
    expect(await rejects(c.payer(c.evidence('payer'), { minPinBlock: 1, extra: 1 } as { minPinBlock: number }))).toBe('P13_RECORD_INVALID');
    expect(await rejects(c.payer(c.evidence('payer'), {}))).toBe('ok');
    expect(await rejects(c.payer(c.evidence('payer'), {}))).toBe('ok');
    expect(await rejects(c.payer(c.evidence('payer'), { minPinBlock: undefined } as unknown as { minPinBlock: number }))).toBe('ok');
  });
});
