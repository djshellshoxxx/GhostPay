import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { encodeFunctionData, type Address, type Hex } from 'viem';
import { ROUTER_ABI, UINT64_MAX } from '../../../abi.js';
import { manifestForChain } from '../../../manifest.js';
import { digestOf } from '../asset.js';
import { P13Error, toResult } from '../errors.js';
import { seededBytes } from '../fixtures.testutil.js';
import { SecretAmount, assertNoSecretAmount } from '../secret.js';
import { MAX_UINT256 } from '../units.js';
import { ct1Payment, ct1Pins, deploymentIndexOf, hexBytes, type Ct1FixturePayment } from './ct1-fixture.testutil.js';
import { protocolFixedTerms } from './fee-terms.js';
import { LIMITS, type AuthorizedAmounts, type FeeTermsV1, type PayerSettlementStatementV1 } from './model.js';
import { decodeSettlementPins, settlementPinsDigest } from './pins.js';
import {
  amountCommitment,
  assertSameStatement,
  buildSellerExpectation,
  checkCalldataBinding,
  decodePayerStatement,
  decodeSellerExpectation,
  lockPayerStatement,
  payerStatementDigest,
  verifyCommitments,
  type LockPayerStatementInput,
} from './statement.js';

type Label = Ct1FixturePayment['label'];
const LABELS: Label[] = [
  'seller-pays-1e6',
  'payer-pays-net-1e6',
  'fee-boundary-400',
  'zero-fee-399',
  'silent-zero-insufficient',
  'second-payer',
  'other-router-token',
];
const refusal = (fn: () => unknown): unknown => {
  try {
    fn();
  } catch (e) {
    return e;
  }
  throw new Error('expected a refusal');
};
const codeOf = (fn: () => unknown): string => {
  const r = toResult(fn);
  return r.ok ? 'ok' : r.code;
};
const sha = (n: string): string => `sha256:${n.repeat(64)}`;
const kec = (n: string): string => `keccak256:${n.repeat(64)}`;
const RECORD_ID = '00112233445566778899aabbccddeeff';
const addr = (n: number): string => `0x${n.toString(16).padStart(40, '0')}`;
const rec = (v: unknown): Record<string, unknown> => v as Record<string, unknown>;
const clone = (v: unknown): Record<string, unknown> => JSON.parse(JSON.stringify(v)) as Record<string, unknown>;
const omit = (o: Record<string, unknown>, k: string): Record<string, unknown> => Object.fromEntries(Object.entries(o).filter(([key]) => key !== k));
const revealOf = (s: SecretAmount): bigint => s.reveal((v) => v);

function lockInput(label: Label, seed = 1, over: Partial<LockPayerStatementInput> = {}): LockPayerStatementInput {
  const p = ct1Payment(label);
  const payerPays = label === 'payer-pays-net-1e6';
  const deadline = BigInt(p.deadline);
  return {
    invoiceDigest: kec('1'),
    invoiceExpiresAt: Number(deadline) + 1,
    feePolicy: payerPays ? 'payer_pays' : 'seller_pays',
    assetDigest: sha('2'),
    planDigest: sha('3'),
    disclosureDigest: sha('4'),
    recordId: RECORD_ID,
    pins: ct1Pins(deploymentIndexOf(label)),
    payer: p.payer,
    stealth: p.stealth,
    amountHandle: p.amountHandle,
    inputProof: hexBytes(p.inputProof),
    amount: SecretAmount.from(payerPays ? 1_000_000n : BigInt(p.gross)),
    feeTerms: protocolFixedTerms(payerPays ? 'payer_pays' : 'seller_pays'),
    deadline,
    maxBufferWei: BigInt(p.maxBufferWei),
    ephemeralPubKey: p.ephemeralPubKey,
    viewTag: p.viewTag,
    sessionEpoch: 3,
    nowSec: Number(deadline) - 100,
    rng: seededBytes(seed),
    ...over,
  };
}
const lock = (label: Label, seed = 1, over: Partial<LockPayerStatementInput> = {}): ReturnType<typeof lockPayerStatement> =>
  lockPayerStatement(lockInput(label, seed, over));
const txOf = (label: Label): Record<string, unknown> => {
  return omit(ct1Payment(label).tx as unknown as Record<string, unknown>, 'nonce');
};

describe('lockPayerStatement + checkCalldataBinding on the real CT-1 mock transactions', () => {
  for (const label of LABELS) {
    it(`binds the recorded ${label} transaction and verifies its commitments`, () => {
      const p = ct1Payment(label);
      const { statement, digest, amounts } = lock(label);
      expect(() => checkCalldataBinding(statement, txOf(label), hexBytes(p.inputProof))).not.toThrow();
      expect(digest).toBe(payerStatementDigest(statement));
      expect(digest).toBe(digestOf(statement));
      expect(() => verifyCommitments(statement, amounts)).not.toThrow();
      expect(revealOf(amounts.gross)).toBe(BigInt(p.gross));
      expect(revealOf(amounts.gross)).toBe(revealOf(amounts.net) + revealOf(amounts.fee));
      expect(statement.chainId).toBe(31337);
      expect(statement.value).toBe(p.maxBufferWei);
      expect(decodePayerStatement(JSON.parse(JSON.stringify(statement)))).toEqual(statement);
    });
  }

  it('payer-pays 1000000 locks gross 1002506 and net 1000000 (fixture differential)', () => {
    const { amounts } = lock('payer-pays-net-1e6');
    expect(revealOf(amounts.gross)).toBe(1_002_506n);
    expect(revealOf(amounts.net)).toBe(1_000_000n);
    expect(revealOf(amounts.fee)).toBe(2506n);
    const p = ct1Payment('payer-pays-net-1e6');
    expect(revealOf(amounts.net)).toBe(BigInt(p.decrypted.stealthNetSent));
  });

  it('seller-pays rows: locked net equals the decrypted net of the recorded payment', () => {
    for (const label of LABELS.filter((l) => l !== 'payer-pays-net-1e6' && l !== 'silent-zero-insufficient')) {
      const { amounts } = lock(label);
      expect(revealOf(amounts.net), label).toBe(BigInt(ct1Payment(label).decrypted.stealthNetSent));
    }
  });

  it('copies the pins and addresses from the reviewed pins, never from evidence', () => {
    const { statement } = lock('other-router-token');
    const pins = ct1Pins(1);
    expect(statement).toMatchObject({ router: pins.router, token: pins.token, announcer: pins.announcer, feeRecipient: pins.feeRecipient });
    expect(statement.pinsDigest).toBe(settlementPinsDigest(decodeSettlementPins(pins)));
    expect(codeOf(() => checkCalldataBinding(statement, txOf('seller-pays-1e6'), hexBytes(ct1Payment('seller-pays-1e6').inputProof)))).toBe('P13_MANIFEST_MISMATCH');
  });
});

describe('checkCalldataBinding negatives (each is one mutation of a passing binding)', () => {
  const label: Label = 'seller-pays-1e6';
  const p = ct1Payment(label);
  const { statement } = lock(label);
  const proof = hexBytes(p.inputProof);
  const check = (tx: unknown, pb: Uint8Array = proof): string => codeOf(() => checkCalldataBinding(statement, tx, pb));
  const encode = (over: Partial<{ token: string; stealth: string; handle: string; proof: Uint8Array; deadline: bigint; buffer: bigint; eph: string; tag: string }> = {}): string =>
    encodeFunctionData({
      abi: ROUTER_ABI,
      functionName: 'payConfidential',
      args: [
        (over.token ?? statement.token) as Address,
        (over.stealth ?? statement.stealth) as Address,
        (over.handle ?? statement.amountHandle) as Hex,
        `0x${Buffer.from(over.proof ?? proof).toString('hex')}`,
        over.deadline ?? BigInt(statement.deadline),
        over.buffer ?? BigInt(statement.maxBufferWei),
        (over.eph ?? statement.ephemeralPubKey) as Hex,
        (over.tag ?? statement.viewTag) as Hex,
      ],
    });
  const withTx = (over: Record<string, unknown>): Record<string, unknown> => ({ ...txOf(label), ...over });

  it('baseline: the independent re-encoding equals the recorded calldata and passes', () => {
    expect(encode()).toBe(p.tx.input);
    expect(check(txOf(label))).toBe('ok');
  });

  it('accepts mixed-case RPC addresses (semantic compare) and the three allowed tx types', () => {
    expect(check(withTx({ from: p.tx.from.toUpperCase().replace('0X', '0x') }))).toBe('ok');
    expect(check(withTx({ to: p.tx.to?.toUpperCase().replace('0X', '0x') }))).toBe('ok');
    for (const type of [0, 1, 2]) expect(check(withTx({ type }))).toBe('ok');
    // the hash is shape-checked only (it keys the evidence elsewhere)
    expect(check(withTx({ hash: `0x${'ab'.repeat(32)}` }))).toBe('ok');
  });

  it('refuses a wrong router, a missing recipient and a wrong chain with P13_MANIFEST_MISMATCH', () => {
    expect(check(withTx({ to: addr(0x77) }))).toBe('P13_MANIFEST_MISMATCH');
    expect(check(withTx({ to: statement.token }))).toBe('P13_MANIFEST_MISMATCH');
    expect(check(withTx({ to: null }))).toBe('P13_MANIFEST_MISMATCH');
    expect(check(withTx({ chainId: 1 }))).toBe('P13_MANIFEST_MISMATCH');
    expect(check(withTx({ chainId: 11155111 }))).toBe('P13_MANIFEST_MISMATCH');
    expect(check(withTx({ input: encode({ token: addr(0x99) }) }))).toBe('P13_MANIFEST_MISMATCH');
  });

  it('refuses a wrong sender, value, tx type and malformed tx fields with P13_RECORD_INVALID', () => {
    expect(check(withTx({ from: addr(0x55) }))).toBe('P13_RECORD_INVALID');
    expect(check(withTx({ from: ct1Payment('second-payer').payer }))).toBe('P13_RECORD_INVALID');
    expect(check(withTx({ value: '1' }))).toBe('P13_RECORD_INVALID');
    expect(check(withTx({ value: '00' }))).toBe('P13_RECORD_INVALID');
    expect(check(withTx({ value: 0 }))).toBe('P13_RECORD_INVALID');
    for (const type of [3, 4, 5, -1, 1.5, '2', null, undefined]) expect(check(withTx({ type })), String(type)).toBe('P13_RECORD_INVALID');
    for (const hash of ['0x12', `0x${'AB'.repeat(32)}`, 5, null]) expect(check(withTx({ hash }))).toBe('P13_RECORD_INVALID');
    for (const chainId of ['31337', 31337.5, null, undefined]) expect(check(withTx({ chainId }))).toBe('P13_RECORD_INVALID');
    for (const from of ['0x12', 5, null, '']) expect(check(withTx({ from }))).toBe('P13_RECORD_INVALID');
    expect(check(withTx({ to: 'router' }))).toBe('P13_RECORD_INVALID');
  });

  it('refuses a transaction object that is not exactly the 7-field snapshot', () => {
    const missing = omit(txOf(label), 'type');
    expect(check(missing)).toBe('P13_RECORD_INVALID');
    expect(check({ ...txOf(label), nonce: 6 })).toBe('P13_RECORD_INVALID');
    const accessor = txOf(label);
    Object.defineProperty(accessor, 'input', { get: () => p.tx.input, enumerable: true });
    expect(check(accessor)).toBe('P13_RECORD_INVALID');
    for (const v of [null, undefined, 'tx', [], 1]) expect(check(v)).toBe('P13_RECORD_INVALID');
  });

  it('refuses every single-argument change of the calldata (re-encoded with one changed argument)', () => {
    const changed = ct1Payment('payer-pays-net-1e6');
    const cases: Record<string, string> = {
      stealth: encode({ stealth: addr(0x42) }),
      handle: encode({ handle: changed.amountHandle }),
      proof: encode({ proof: Uint8Array.from([...proof.slice(0, -1), (proof.at(-1) ?? 0) ^ 1]) }),
      deadline: encode({ deadline: BigInt(statement.deadline) + 1n }),
      buffer: encode({ buffer: 1n }),
      ephemeral: encode({ eph: `0x03${'11'.repeat(32)}` }),
      viewTag: encode({ tag: '0xac' }),
    };
    for (const [name, input] of Object.entries(cases)) expect(check(withTx({ input })), name).toBe('P13_RECORD_INVALID');
    // swapping the call to another statement's recorded call
    expect(check(withTx({ input: changed.tx.input }))).toBe('P13_RECORD_INVALID');
  });

  it('refuses trailing data, truncation, case changes, prefix changes, odd length and a wrong selector', () => {
    const input = p.tx.input;
    const cases: Record<string, string> = {
      appendByte: `${input}00`,
      appendWord: `${input}${'00'.repeat(32)}`,
      truncateByte: input.slice(0, -2),
      uppercaseDigits: `0x${input.slice(2).toUpperCase()}`,
      oneUppercase: input.replace(/[a-f]/, (c) => c.toUpperCase()),
      prefix: `0X${input.slice(2)}`,
      noPrefix: input.slice(2),
      oddLength: `${input}0`,
      selector: `0x6a5c9bb5${input.slice(10)}`,
      emptyData: '0x',
      selectorOnly: input.slice(0, 10),
      notHex: `${input.slice(0, -2)}zz`,
      oversize: `${input}${'00'.repeat(LIMITS.calldataBytes)}`,
    };
    for (const [name, v] of Object.entries(cases)) expect(check(withTx({ input: v })), name).toBe('P13_RECORD_INVALID');
    expect(check(withTx({ input: 5 }))).toBe('P13_RECORD_INVALID');
  });

  it('refuses dirty padding in every static argument word and non-canonical dynamic offsets', () => {
    const input = p.tx.input;
    const word = (i: number): number => 10 + i * 64;
    // head words: 0 token, 1 stealth, 2 handle, 3 proof offset, 4 deadline, 5 buffer, 6 ephemeral offset, 7 viewTag
    const setHex = (at: number, hex: string): string => `${input.slice(0, at)}${hex}${input.slice(at + hex.length)}`;
    expect(check(withTx({ input: setHex(word(0), '1') }))).toBe('P13_RECORD_INVALID');
    expect(check(withTx({ input: setHex(word(1), '1') }))).toBe('P13_RECORD_INVALID');
    expect(check(withTx({ input: setHex(word(4), 'f') }))).toBe('P13_RECORD_INVALID');
    expect(check(withTx({ input: setHex(word(5), 'f') }))).toBe('P13_RECORD_INVALID');
    expect(check(withTx({ input: setHex(word(7) + 63, '1') }))).toBe('P13_RECORD_INVALID');
    expect(check(withTx({ input: setHex(word(3) + 62, 'c0') }))).toBe('P13_RECORD_INVALID');
    expect(check(withTx({ input: setHex(word(6) + 61, '3c0') }))).toBe('P13_RECORD_INVALID');
    // dirty padding after the proof bytes (the proof length is not a multiple of 32)
    const padStart = word(8) + 64 + proof.length * 2;
    expect(input.slice(padStart, padStart + 2)).toBe('00');
    expect(check(withTx({ input: setHex(padStart, '01') }))).toBe('P13_RECORD_INVALID');
  });

  it('refuses a flip of any single hex digit of the recorded calldata', () => {
    const input = p.tx.input;
    const bad: number[] = [];
    for (let i = 2; i < input.length; i++) {
      const flipped = `${input.slice(0, i)}${input[i] === '0' ? '1' : '0'}${input.slice(i + 1)}`;
      const code = check(withTx({ input: flipped }));
      if (code !== 'P13_RECORD_INVALID' && code !== 'P13_MANIFEST_MISMATCH') bad.push(i);
    }
    expect(bad).toEqual([]);
  });

  it('refuses changed, empty, oversized and non-bytes proof bytes', () => {
    const flipped = Uint8Array.from(proof);
    flipped[0] = (flipped[0] ?? 0) ^ 1;
    expect(check(txOf(label), flipped)).toBe('P13_RECORD_INVALID');
    expect(check(txOf(label), new Uint8Array(0))).toBe('P13_RECORD_INVALID');
    expect(check(txOf(label), new Uint8Array(LIMITS.inputProofBytes + 1))).toBe('P13_RECORD_INVALID');
    expect(check(txOf(label), proof.slice(0, -1))).toBe('P13_RECORD_INVALID');
    expect(check(txOf(label), Uint8Array.from([...proof, 0]))).toBe('P13_RECORD_INVALID');
    expect(check(txOf(label), p.inputProof as unknown as Uint8Array)).toBe('P13_RECORD_INVALID');
  });

  it('validates the statement itself first (a hostile statement object is refused)', () => {
    expect(codeOf(() => checkCalldataBinding({ ...statement, viewTag: '0xAB' }, txOf(label), proof))).toBe('P13_RECORD_INVALID');
    expect(codeOf(() => checkCalldataBinding({ ...statement, extra: 1 } as PayerSettlementStatementV1, txOf(label), proof))).toBe('P13_RECORD_INVALID');
  });

  it('never echoes values in error messages', () => {
    const r = ((): string => {
      try {
        checkCalldataBinding(statement, withTx({ value: '123456789' }), proof);
      } catch (e) {
        return (e as Error).message;
      }
      return '';
    })();
    expect(r.length).toBeGreaterThan(0);
    for (const secret of ['123456789', p.tx.from, statement.router, p.inputProof.slice(2, 20)]) expect(r).not.toContain(secret);
  });
});

describe('lockPayerStatement', () => {
  it('is deterministic for a seeded rng, hiding across seeds, and consumes exactly four 32-byte draws', () => {
    const a = lock('seller-pays-1e6', 7);
    const b = lock('seller-pays-1e6', 7);
    const c = lock('seller-pays-1e6', 8);
    expect(a.digest).toBe(b.digest);
    expect(c.digest).not.toBe(a.digest);
    expect(c.statement.commitments.gross).not.toBe(a.statement.commitments.gross);
    expect(c.statement.intentNonce).not.toBe(a.statement.intentNonce);
    const sizes: number[] = [];
    const rng = seededBytes(5);
    lock('seller-pays-1e6', 1, { rng: (n) => (sizes.push(n), rng(n)) });
    expect(sizes).toEqual([32, 32, 32, 32]);
    const { statement, amounts } = a;
    expect(new Set([statement.commitments.gross, statement.commitments.net, statement.commitments.fee]).size).toBe(3);
    expect(new Set([amounts.openings.gross, amounts.openings.net, amounts.openings.fee].map((o) => Buffer.from(o).toString('hex'))).size).toBe(3);
    expect(amounts.openings.gross).toHaveLength(32);
  });

  it('returns deeply frozen results and carries lock-time fields', () => {
    const { statement, amounts } = lock('payer-pays-net-1e6');
    expect(Object.isFrozen(statement)).toBe(true);
    expect(Object.isFrozen(statement.commitments)).toBe(true);
    expect(Object.isFrozen(statement.feeTerms)).toBe(true);
    expect(Object.isFrozen(amounts)).toBe(true);
    expect(Object.isFrozen(amounts.openings)).toBe(true);
    expect(() => {
      rec(statement)['payer'] = addr(1);
    }).toThrow(TypeError);
    expect(() => {
      rec(statement.commitments)['gross'] = sha('0');
    }).toThrow(TypeError);
    const p = ct1Payment('payer-pays-net-1e6');
    expect(statement).toMatchObject({
      schema: 'ghostpay.p13.settlement-statement/v1',
      protocolId: 'ct1-zama',
      protocolVersion: 1,
      sessionEpoch: 3,
      lockedAt: Number(p.deadline) - 100,
      deadline: p.deadline,
      maxBufferWei: p.maxBufferWei,
      recordId: RECORD_ID,
      invoiceDigest: kec('1'),
      assetDigest: sha('2'),
      planDigest: sha('3'),
      disclosureDigest: sha('4'),
    });
    expect(statement.feeTerms.responsibility).toBe('sender');
  });

  it('is private: no amount, SecretAmount or bigint in the statement, and the proof digest is sha256 of the proof', () => {
    const big = 1_234_567_891n;
    const { statement } = lock('seller-pays-1e6', 1, { amount: SecretAmount.from(big) });
    expect(() => assertNoSecretAmount(statement)).not.toThrow();
    const json = JSON.stringify(statement);
    for (const s of [big.toString(), (big - big / 400n).toString(), (big / 400n).toString()]) expect(json).not.toContain(s);
    expect(statement.inputProofDigest).toBe(`sha256:${createHash('sha256').update(hexBytes(ct1Payment('seller-pays-1e6').inputProof)).digest('hex')}`);
  });

  it('keeps value equal to the buffer and encodes a nonzero buffer canonically', () => {
    const { statement } = lock('seller-pays-1e6', 1, { maxBufferWei: 10n ** 18n });
    expect(statement.maxBufferWei).toBe('1000000000000000000');
    expect(statement.value).toBe(statement.maxBufferWei);
    expect(codeOf(() => lock('seller-pays-1e6', 1, { maxBufferWei: MAX_UINT256 }))).toBe('ok');
    expect(codeOf(() => lock('seller-pays-1e6', 1, { maxBufferWei: MAX_UINT256 + 1n }))).toBe('P13_AMOUNT_RANGE');
    expect(codeOf(() => lock('seller-pays-1e6', 1, { maxBufferWei: -1n }))).toBe('P13_AMOUNT_RANGE');
    expect(codeOf(() => lock('seller-pays-1e6', 1, { maxBufferWei: 5 as unknown as bigint }))).toBe('P13_RECORD_INVALID');
  });

  it('checks the deadline window: now < deadline <= invoiceExpiresAt - 1', () => {
    const base = BigInt(ct1Payment('seller-pays-1e6').deadline);
    const now = Number(base) - 100;
    const at = (deadline: bigint, expires: number, nowSec = now): string =>
      codeOf(() => lock('seller-pays-1e6', 1, { deadline, invoiceExpiresAt: expires, nowSec }));
    expect(at(base, Number(base) + 1)).toBe('ok');
    expect(at(base, Number(base))).toBe('P13_STALE');
    expect(at(base, Number(base) - 1)).toBe('P13_STALE');
    expect(at(BigInt(now) + 1n, now + 2)).toBe('ok');
    expect(at(BigInt(now), now + 5)).toBe('P13_STALE');
    expect(at(BigInt(now) - 1n, now + 5)).toBe('P13_STALE');
    expect(at(base, Number(base) + 1, Number(base))).toBe('P13_STALE');
    expect(at(base, Number(base) + 1, 1.5)).toBe('P13_RECORD_INVALID');
    expect(at(base, 0)).toBe('P13_RECORD_INVALID');
    expect(at(base, Number.NaN)).toBe('P13_RECORD_INVALID');
    expect(codeOf(() => lock('seller-pays-1e6', 1, { deadline: 5 as unknown as bigint }))).toBe('P13_RECORD_INVALID');
  });

  it('does not consume the rng when validation fails', () => {
    let calls = 0;
    const rng = (n: number): Uint8Array => (calls++, seededBytes(1)(n));
    const base = BigInt(ct1Payment('seller-pays-1e6').deadline);
    expect(codeOf(() => lock('seller-pays-1e6', 1, { rng, invoiceExpiresAt: Number(base) }))).toBe('P13_STALE');
    expect(calls).toBe(0);
    expect(codeOf(() => lock('seller-pays-1e6', 1, { rng, deadline: 5n }))).toBe('P13_STALE');
    expect(codeOf(() => lock('seller-pays-1e6', 1, { rng, feePolicy: 'payer_pays' }))).toBe('P13_FEE_UNSUPPORTED');
    expect(codeOf(() => lock('seller-pays-1e6', 1, { rng, inputProof: new Uint8Array(0) }))).toBe('P13_RECORD_INVALID');
    expect(calls).toBe(0);
  });

  it('enforces fee responsibility == feePolicy and refuses sampled terms (model-only, not enforceable on CT-1)', () => {
    const sellerTerms = protocolFixedTerms('seller_pays');
    expect(codeOf(() => lock('seller-pays-1e6', 1, { feePolicy: 'payer_pays', feeTerms: sellerTerms }))).toBe('P13_FEE_UNSUPPORTED');
    expect(codeOf(() => lock('payer-pays-net-1e6', 1, { feePolicy: 'seller_pays', feeTerms: protocolFixedTerms('payer_pays') }))).toBe('P13_FEE_UNSUPPORTED');
    expect(codeOf(() => lock('seller-pays-1e6', 1, { feePolicy: 'both' as 'payer_pays' }))).toBe('P13_FEE_UNSUPPORTED');
    const sampled: FeeTermsV1 = { ...sellerTerms, rateSource: 'sampled', ratePpm: 3199 };
    expect(codeOf(() => lock('seller-pays-1e6', 1, { feeTerms: sampled }))).toBe('P13_FEE_UNSUPPORTED');
    expect(codeOf(() => lock('seller-pays-1e6', 1, { feeTerms: sampled, amount: SecretAmount.from(1111n) }))).toBe('P13_FEE_UNSUPPORTED');
    expect(codeOf(() => lock('seller-pays-1e6', 1, { feeTerms: { ...sellerTerms, ratePpm: 899 } }))).toBe('P13_FEE_UNSUPPORTED');
    expect(codeOf(() => lock('seller-pays-1e6', 1, { feeTerms: { ...sellerTerms, basis: 'invoice' as 'transferred' } }))).toBe('P13_FEE_UNSUPPORTED');
  });

  it('zero-fee amounts lock with a zero fee commitment that verifies', () => {
    const { statement, amounts } = lock('zero-fee-399');
    expect(revealOf(amounts.fee)).toBe(0n);
    expect(() => verifyCommitments(statement, amounts)).not.toThrow();
  });

  it('refuses invalid amounts: disposed, not a SecretAmount, payer-pays overflow', () => {
    const disposed = SecretAmount.from(5n);
    disposed.dispose();
    expect(codeOf(() => lock('seller-pays-1e6', 1, { amount: disposed }))).toBe('P13_SECRET_DISPOSED');
    expect(codeOf(() => lock('seller-pays-1e6', 1, { amount: 5n as unknown as SecretAmount }))).toBe('P13_RECORD_INVALID');
    const amax = 18_400_627_213_525_277_736n;
    const payer = { feePolicy: 'payer_pays' as const, feeTerms: protocolFixedTerms('payer_pays') };
    expect(codeOf(() => lock('payer-pays-net-1e6', 1, { ...payer, amount: SecretAmount.from(amax) }))).toBe('ok');
    expect(codeOf(() => lock('payer-pays-net-1e6', 1, { ...payer, amount: SecretAmount.from(amax + 1n) }))).toBe('P13_AMOUNT_RANGE');
    expect(codeOf(() => lock('seller-pays-1e6', 1, { amount: SecretAmount.from(UINT64_MAX) }))).toBe('ok');
  });

  it('reads the amount through the brand-checked intrinsic: Proxy, subclass and prototype overrides are never called [FU-4]', () => {
    // a Proxy-wrapped genuine secret is not a genuine instance: a P13Error, never a raw TypeError
    const wrapped = new Proxy(SecretAmount.from(1_000_000n), {});
    const proxied = refusal(() => lock('seller-pays-1e6', 1, { amount: wrapped }));
    expect(proxied).toBeInstanceOf(P13Error);
    expect((proxied as P13Error).code).toBe('P13_RECORD_INVALID');
    expect((proxied as P13Error).message).toBe('amount must be a SecretAmount');
    // a subclass-like instance whose prototype overrides reveal keeps its private brand, but the override is never called
    let calls = 0;
    const liar = SecretAmount.from(BigInt(ct1Payment('seller-pays-1e6').gross));
    Object.setPrototypeOf(liar, (Object.create(SecretAmount.prototype, { reveal: { value: (fn: (v: bigint) => unknown) => (calls++, fn(7n)) } }) as object));
    const fromLiar = lock('seller-pays-1e6', 1, { amount: liar });
    const honest = lock('seller-pays-1e6', 1);
    expect(calls).toBe(0);
    expect(fromLiar.digest).toBe(honest.digest);
    expect(revealOf(fromLiar.amounts.gross)).toBe(BigInt(ct1Payment('seller-pays-1e6').gross));
    // an instance-level override on a genuine secret is ignored the same way
    const own = SecretAmount.from(BigInt(ct1Payment('seller-pays-1e6').gross));
    Object.defineProperty(own, 'reveal', { value: () => (calls++, { gross: 1n, net: 1n, fee: 0n }) });
    expect(lock('seller-pays-1e6', 1, { amount: own }).digest).toBe(honest.digest);
    expect(calls).toBe(0);
    // a prototype-only fake (no brand) and a plain object are refused
    const fake = Object.create(SecretAmount.prototype) as SecretAmount;
    expect(codeOf(() => lock('seller-pays-1e6', 1, { amount: fake }))).toBe('P13_RECORD_INVALID');
    expect(codeOf(() => lock('seller-pays-1e6', 1, { amount: { reveal: (f: (v: bigint) => unknown) => f(5n) } as unknown as SecretAmount }))).toBe('P13_RECORD_INVALID');
    // a disposed secret is refused (still P13_SECRET_DISPOSED, from the intrinsic reveal)
    const dead = SecretAmount.from(5n);
    dead.dispose();
    expect(codeOf(() => lock('seller-pays-1e6', 1, { amount: dead }))).toBe('P13_SECRET_DISPOSED');
  });

  it('an exception thrown by rng propagates unchanged, on the first draw and on a later one [FU-8]', () => {
    const sentinel = new Error('rng sentinel');
    expect(() => lock('seller-pays-1e6', 1, { rng: () => { throw sentinel; } })).toThrow(sentinel);
    const first = refusal(() => lock('seller-pays-1e6', 1, { rng: () => { throw sentinel; } }));
    expect(first).toBe(sentinel);
    let draws = 0;
    const base = seededBytes(5);
    const later = refusal(() =>
      lock('seller-pays-1e6', 1, {
        rng: (n) => {
          draws++;
          if (draws === 3) throw sentinel;
          return base(n);
        },
      }),
    );
    expect(later).toBe(sentinel);
    expect(draws).toBe(3);
  });

  it('refuses bad addresses, handles and key material', () => {
    const p = ct1Payment('seller-pays-1e6');
    const pins = ct1Pins(0);
    const bad: Partial<LockPayerStatementInput>[] = [
      { payer: addr(0) },
      { stealth: addr(0) },
      { payer: p.payer.toUpperCase().replace('0X', '0x') },
      { stealth: 'nope' },
      { stealth: p.payer },
      { payer: pins.router },
      { payer: pins.token },
      { payer: pins.feeRecipient },
      { stealth: pins.router },
      { stealth: pins.token },
      { stealth: pins.feeRecipient },
      { amountHandle: `0x${'00'.repeat(32)}` },
      { amountHandle: p.amountHandle.slice(0, -2) },
      { amountHandle: p.amountHandle.toUpperCase().replace('0X', '0x') },
      { amountHandle: `${p.amountHandle.slice(0, 44)}01${p.amountHandle.slice(46)}` },
      { amountHandle: `${p.amountHandle.slice(0, 46)}${'0000000000007a68'}${p.amountHandle.slice(62)}` },
      { amountHandle: `${p.amountHandle.slice(0, 46)}${'0000000000000001'}${p.amountHandle.slice(62)}` },
      { amountHandle: `${p.amountHandle.slice(0, 62)}0400` },
      { amountHandle: `${p.amountHandle.slice(0, 62)}0501` },
      { ephemeralPubKey: `0x04${'11'.repeat(32)}` },
      { ephemeralPubKey: `0x02${'11'.repeat(31)}` },
      { ephemeralPubKey: `0x02${'1F'.repeat(32)}` },
      { ephemeralPubKey: p.ephemeralPubKey.slice(2) },
      { viewTag: '0xAB' },
      { viewTag: '0xa' },
      { viewTag: '0xabc' },
      { viewTag: 'ab' },
      { invoiceDigest: 'sha256:ABC' },
      { assetDigest: `keccak256:${'1'.repeat(64)}` },
      { planDigest: sha('G') },
      { disclosureDigest: '' },
      { recordId: RECORD_ID.toUpperCase() },
      { recordId: RECORD_ID.slice(2) },
      { sessionEpoch: -1 },
      { sessionEpoch: 1.5 },
      { inputProof: new Uint8Array(0) },
      { inputProof: new Uint8Array(LIMITS.inputProofBytes + 1) },
      { inputProof: 'abcd' as unknown as Uint8Array },
    ];
    for (const [i, over] of bad.entries()) expect(codeOf(() => lock('seller-pays-1e6', 1, over)), `case ${String(i)} ${Object.keys(over).join()}`).toBe('P13_RECORD_INVALID');
    // The lock parses the proof (R1-SEC-13), so a proof of exactly the size limit is refused on its layout, not its size.
    expect(codeOf(() => lock('seller-pays-1e6', 1, { inputProof: new Uint8Array(LIMITS.inputProofBytes).fill(1) }))).toBe('P13_RECORD_INVALID');
    expect(codeOf(() => lock('seller-pays-1e6', 1, {}))).toBe('ok');
  });

  it('refuses invalid pins with the pin decoder codes', () => {
    expect(codeOf(() => lock('seller-pays-1e6', 1, { pins: { ...ct1Pins(0), router: ct1Pins(0).token } }))).toBe('P13_MANIFEST_MISMATCH');
    expect(codeOf(() => lock('seller-pays-1e6', 1, { pins: { ...ct1Pins(0), chainId: 1 } }))).toBe('P13_NETWORK_REFUSED');
    expect(codeOf(() => lock('seller-pays-1e6', 1, { pins: null as never }))).toBe('P13_MANIFEST_MISMATCH');
  });

  it('refuses a handle minted for another chain than the pins', () => {
    const p = ct1Payment('seller-pays-1e6');
    const base = ct1Pins(0);
    const iv = base.inputVerification as NonNullable<typeof base.inputVerification>;
    const m = manifestForChain(11155111);
    const pins = {
      ...base,
      chainId: 11155111,
      provenance: 'reviewed' as const,
      executor: m.protocol.coprocessor.toLowerCase(),
      inputVerification: {
        ...iv,
        domain: { ...iv.domain, chainId: m.gatewayChainId, verifyingContract: m.gateway.inputVerification.toLowerCase() },
        source: { ...iv.source, kind: 'reviewed-chain-read' as const },
      },
    };
    expect(codeOf(() => lock('seller-pays-1e6', 1, { pins, amountHandle: p.amountHandle }))).toBe('P13_RECORD_INVALID');
  });

  it('refuses a bad rng: wrong size, zero draw, non-bytes', () => {
    expect(codeOf(() => lock('seller-pays-1e6', 1, { rng: () => new Uint8Array(31) }))).toBe('P13_INTERNAL');
    expect(codeOf(() => lock('seller-pays-1e6', 1, { rng: () => new Uint8Array(32) }))).toBe('P13_INTERNAL');
    expect(codeOf(() => lock('seller-pays-1e6', 1, { rng: () => 'x' as unknown as Uint8Array }))).toBe('P13_INTERNAL');
    expect(codeOf(() => lock('seller-pays-1e6', 1, { rng: 5 as unknown as () => Uint8Array }))).toBe('P13_INTERNAL');
    let n = 0;
    const lateBad = (): Uint8Array => (n++ < 2 ? new Uint8Array(32).fill(3) : new Uint8Array(1));
    expect(codeOf(() => lock('seller-pays-1e6', 1, { rng: lateBad }))).toBe('P13_INTERNAL');
  });

  it('reads each input property once (a flipping getter cannot change the locked value)', () => {
    const input = lockInput('seller-pays-1e6');
    const p = ct1Payment('seller-pays-1e6');
    let reads = 0;
    const hostile = { ...input };
    Object.defineProperty(hostile, 'amountHandle', { get: () => (reads++ === 0 ? p.amountHandle : `0x${'00'.repeat(32)}`), enumerable: true });
    const { statement } = lockPayerStatement(hostile);
    expect(statement.amountHandle).toBe(p.amountHandle);
    expect(reads).toBe(1);
  });

  it('a throwing getter on an input field propagates its own exception unchanged, as for rng (FE-7)', () => {
    const boom = new RangeError('getter boom');
    const hostile = { ...lockInput('seller-pays-1e6') };
    Object.defineProperty(hostile, 'amountHandle', { get: () => { throw boom; }, enumerable: true });
    let caught: unknown;
    try {
      lockPayerStatement(hostile);
    } catch (e) {
      caught = e;
    }
    expect(caught).toBe(boom);
  });

  it('copies the proof before use (mutation after lock cannot change the locked digest)', () => {
    const input = lockInput('seller-pays-1e6');
    const original = Uint8Array.from(input.inputProof);
    const { statement } = lockPayerStatement(input);
    input.inputProof.fill(0);
    expect(statement.inputProofDigest).toBe(`sha256:${createHash('sha256').update(original).digest('hex')}`);
  });
});

describe('payerStatementDigest / assertSameStatement', () => {
  const { statement, digest } = lock('seller-pays-1e6');
  const mutateValue = (v: unknown): unknown => {
    if (typeof v === 'string') return `${v.slice(0, -1)}${v.endsWith('0') ? '1' : '0'}`;
    if (typeof v === 'number') return v + 1;
    const o = clone(v);
    const key = Object.keys(o)[0] as string;
    o[key] = mutateValue(o[key]);
    return o;
  };

  it('changes for every field of the statement', () => {
    const keys = Object.keys(statement);
    expect(keys).toHaveLength(28);
    for (const k of keys) {
      const changed = { ...statement, [k]: mutateValue(rec(statement)[k]) } as PayerSettlementStatementV1;
      expect(payerStatementDigest(changed), k).not.toBe(digest);
    }
    for (const k of Object.keys(statement.commitments)) {
      const changed = { ...statement, commitments: { ...statement.commitments, [k]: sha('0') } };
      expect(payerStatementDigest(changed), k).not.toBe(digest);
    }
    for (const k of Object.keys(statement.feeTerms)) {
      const changed = { ...statement, feeTerms: { ...statement.feeTerms, [k]: mutateValue(rec(statement.feeTerms)[k]) } } as PayerSettlementStatementV1;
      expect(payerStatementDigest(changed), `feeTerms.${k}`).not.toBe(digest);
    }
  });

  it('assertSameStatement accepts equal content and refuses any difference with P13_RECORD_CONFLICT', () => {
    expect(() => assertSameStatement(statement, decodePayerStatement(clone(statement)))).not.toThrow();
    const other = lock('seller-pays-1e6', 2).statement;
    expect(codeOf(() => assertSameStatement(statement, other))).toBe('P13_RECORD_CONFLICT');
    expect(codeOf(() => assertSameStatement(statement, { ...statement, lockedAt: statement.lockedAt + 1 }))).toBe('P13_RECORD_CONFLICT');
  });
});

describe('decodePayerStatement', () => {
  const { statement } = lock('seller-pays-1e6');
  const valid = (): Record<string, unknown> => clone(statement);
  const refuse = (k: string, v: unknown): string => codeOf(() => decodePayerStatement({ ...valid(), [k]: v }));
  const upper = (s: unknown): string => String(s).toUpperCase().replace('0X', '0x').replace('SHA256:', 'sha256:');

  it('returns a frozen deep copy equal to the statement', () => {
    const src = valid();
    const d = decodePayerStatement(src);
    expect(d).toEqual(statement);
    expect(Object.isFrozen(d)).toBe(true);
    expect(Object.isFrozen(d.commitments)).toBe(true);
    expect(Object.isFrozen(d.feeTerms)).toBe(true);
    rec(src['commitments'])['gross'] = sha('9');
    expect(d.commitments.gross).toBe(statement.commitments.gross);
  });

  it('refuses non-canonical hex, digests and addresses', () => {
    for (const k of ['assetDigest', 'planDigest', 'disclosureDigest', 'pinsDigest', 'inputProofDigest']) {
      expect(refuse(k, upper(rec(statement)[k]).replace('sha256:', 'SHA256:')), k).toBe('P13_RECORD_INVALID');
      expect(refuse(k, `sha256:${'A'.repeat(64)}`), k).toBe('P13_RECORD_INVALID');
      expect(refuse(k, `sha256:${'a'.repeat(63)}`), k).toBe('P13_RECORD_INVALID');
      expect(refuse(k, `keccak256:${'a'.repeat(64)}`), k).toBe('P13_RECORD_INVALID');
      expect(refuse(k, 7), k).toBe('P13_RECORD_INVALID');
    }
    // invoiceDigest is the P13 core form `keccak256:` + 64 lowercase hex (record.ts KECCAK_RE): sha256 is refused.
    expect(rec(statement)['invoiceDigest']).toMatch(/^keccak256:[0-9a-f]{64}$/);
    expect(decodePayerStatement({ ...clone(statement), invoiceDigest: kec('7') }).invoiceDigest).toBe(kec('7'));
    for (const v of [sha('1'), `keccak256:${'A'.repeat(64)}`, `keccak256:${'a'.repeat(63)}`, `KECCAK256:${'a'.repeat(64)}`, `0x${'a'.repeat(64)}`, 7]) {
      expect(refuse('invoiceDigest', v), String(v)).toBe('P13_RECORD_INVALID');
    }
    for (const k of ['router', 'token', 'announcer', 'feeRecipient', 'payer', 'stealth']) {
      expect(refuse(k, upper(rec(statement)[k])), k).toBe('P13_RECORD_INVALID');
      expect(refuse(k, addr(0)), k).toBe('P13_RECORD_INVALID');
      expect(refuse(k, String(rec(statement)[k]).slice(2)), k).toBe('P13_RECORD_INVALID');
    }
    expect(refuse('amountHandle', upper(statement.amountHandle))).toBe('P13_RECORD_INVALID');
    expect(refuse('intentNonce', upper(statement.intentNonce))).toBe('P13_RECORD_INVALID');
    expect(refuse('intentNonce', `0x${'00'.repeat(32)}`)).toBe('P13_RECORD_INVALID');
    expect(refuse('recordId', RECORD_ID.toUpperCase())).toBe('P13_RECORD_INVALID');
    expect(refuse('recordId', `${RECORD_ID}0`)).toBe('P13_RECORD_INVALID');
    expect(refuse('ephemeralPubKey', `0x02${'1F'.repeat(32)}`)).toBe('P13_RECORD_INVALID');
    expect(refuse('ephemeralPubKey', `0x04${'11'.repeat(32)}`)).toBe('P13_RECORD_INVALID');
    expect(refuse('ephemeralPubKey', `0x02${'11'.repeat(31)}`)).toBe('P13_RECORD_INVALID');
    for (const tag of ['0xAB', '0xa', '0xabc', 'ab', 5]) expect(refuse('viewTag', tag)).toBe('P13_RECORD_INVALID');
  });

  it('refuses non-canonical and oversize decimals', () => {
    for (const k of ['deadline', 'maxBufferWei', 'value']) {
      for (const bad of ['01', '+1', '-1', '1e3', '1.0', ' 1', '', 'x', '0x1', 5, null, '9'.repeat(79), (MAX_UINT256 + 1n).toString()]) {
        expect(refuse(k, bad), `${k} ${String(bad).slice(0, 12)}`).toBe('P13_RECORD_INVALID');
      }
    }
    expect(codeOf(() => decodePayerStatement({ ...valid(), deadline: MAX_UINT256.toString() }))).toBe('ok');
    expect(refuse('value', '1')).toBe('P13_RECORD_INVALID');
    expect(codeOf(() => decodePayerStatement({ ...valid(), maxBufferWei: '7', value: '7' }))).toBe('ok');
  });

  it('refuses structure errors: handle layout, protocol, schema, chain, integers', () => {
    const h = statement.amountHandle;
    expect(refuse('amountHandle', `${h.slice(0, 44)}01${h.slice(46)}`)).toBe('P13_RECORD_INVALID');
    expect(refuse('amountHandle', `${h.slice(0, 46)}0000000000007a68${h.slice(62)}`)).toBe('P13_RECORD_INVALID');
    expect(refuse('amountHandle', `${h.slice(0, 62)}0600`)).toBe('P13_RECORD_INVALID');
    expect(refuse('amountHandle', `${h.slice(0, 62)}0501`)).toBe('P13_RECORD_INVALID');
    expect(refuse('schema', 'ghostpay.p13.settlement-statement/v2')).toBe('P13_RECORD_INVALID');
    expect(refuse('protocolId', 'ctm-cleartext')).toBe('P13_RECORD_INVALID');
    expect(refuse('protocolVersion', 2)).toBe('P13_RECORD_INVALID');
    for (const chainId of [1, 0, -1, 31337.5, '31337', null]) expect(refuse('chainId', chainId)).toBe('P13_RECORD_INVALID');
    for (const k of ['sessionEpoch', 'lockedAt']) for (const v of [-1, 1.5, '1', null, 2 ** 53]) expect(refuse(k, v), k).toBe('P13_RECORD_INVALID');
  });

  it('refuses address collisions', () => {
    const s = valid();
    expect(codeOf(() => decodePayerStatement({ ...s, stealth: s['payer'] }))).toBe('P13_RECORD_INVALID');
    for (const [a, b] of [['payer', 'router'], ['payer', 'token'], ['payer', 'feeRecipient'], ['stealth', 'router'], ['stealth', 'token'], ['stealth', 'feeRecipient'], ['router', 'token'], ['token', 'announcer'], ['announcer', 'feeRecipient'], ['router', 'feeRecipient']] as const) {
      expect(codeOf(() => decodePayerStatement({ ...s, [a]: s[b] })), `${a}=${b}`).toBe('P13_RECORD_INVALID');
    }
  });

  it('refuses malformed nested objects and fee terms', () => {
    const s = valid();
    expect(codeOf(() => decodePayerStatement({ ...s, commitments: { ...rec(s['commitments']), extra: sha('1') } }))).toBe('P13_RECORD_INVALID');
    const noFee = omit(rec(s['commitments']), 'fee');
    expect(codeOf(() => decodePayerStatement({ ...s, commitments: noFee }))).toBe('P13_RECORD_INVALID');
    for (const k of ['gross', 'net', 'fee']) {
      expect(codeOf(() => decodePayerStatement({ ...s, commitments: { ...rec(s['commitments']), [k]: 'sha256:xyz' } })), k).toBe('P13_RECORD_INVALID');
    }
    expect(codeOf(() => decodePayerStatement({ ...s, feeTerms: { ...rec(s['feeTerms']), ratePpm: 3200 } }))).toBe('P13_FEE_UNSUPPORTED');
    expect(codeOf(() => decodePayerStatement({ ...s, feeTerms: { ...rec(s['feeTerms']), basis: 'invoice' } }))).toBe('P13_FEE_UNSUPPORTED');
    expect(codeOf(() => decodePayerStatement({ ...s, feeTerms: { ...rec(s['feeTerms']), extra: 1 } }))).toBe('P13_RECORD_INVALID');
    expect(codeOf(() => decodePayerStatement({ ...s, feeTerms: 'x' }))).toBe('P13_RECORD_INVALID');
    expect(codeOf(() => decodePayerStatement({ ...s, commitments: null }))).toBe('P13_RECORD_INVALID');
  });

  it('refuses extra keys, missing keys, accessors and non-plain values', () => {
    expect(codeOf(() => decodePayerStatement({ ...valid(), extra: 1 }))).toBe('P13_RECORD_INVALID');
    for (const k of Object.keys(statement)) {
      const rest = omit(valid(), k);
      expect(codeOf(() => decodePayerStatement(rest)), `missing ${k}`).toBe('P13_RECORD_INVALID');
    }
    const accessor = valid();
    Object.defineProperty(accessor, 'payer', { get: () => statement.payer, enumerable: true });
    expect(codeOf(() => decodePayerStatement(accessor))).toBe('P13_RECORD_INVALID');
    for (const v of [null, undefined, 'x', 5, [], new Map()]) expect(codeOf(() => decodePayerStatement(v))).toBe('P13_RECORD_INVALID');
  });
});

describe('amountCommitment', () => {
  const blinding = (): Uint8Array => seededBytes(99)(32);
  const reference = (label: string, b: Uint8Array, v: bigint): string => {
    const value = Buffer.alloc(8);
    value.writeBigUInt64BE(v);
    const msg = Buffer.concat([Buffer.from('ghostpay.p13.amount-commitment/v1'), Buffer.from([0]), Buffer.from(label), Buffer.from([0]), Buffer.from(b), value]);
    return `sha256:${createHash('sha256').update(msg).digest('hex')}`;
  };

  it('matches an independent reference computation for every label and boundary value', () => {
    const zeroOk = { min: 0n, max: UINT64_MAX };
    for (const label of ['gross', 'net', 'fee'] as const) {
      for (const v of [0n, 1n, 1_000_000n, UINT64_MAX]) {
        expect(amountCommitment(label, SecretAmount.from(v, zeroOk), blinding()), `${label} ${String(v)}`).toBe(reference(label, blinding(), v));
      }
    }
  });

  it('separates labels, values and blindings', () => {
    const v = SecretAmount.from(500n);
    const base = amountCommitment('gross', v, blinding());
    expect(amountCommitment('net', v, blinding())).not.toBe(base);
    expect(amountCommitment('fee', v, blinding())).not.toBe(base);
    expect(amountCommitment('gross', SecretAmount.from(501n), blinding())).not.toBe(base);
    const other = blinding();
    other[31] = (other[31] ?? 0) ^ 1;
    expect(amountCommitment('gross', v, other)).not.toBe(base);
    expect(base).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  it('copies the blinding and refuses bad blindings, labels and disposed amounts', () => {
    const v = SecretAmount.from(500n);
    for (const len of [0, 31, 33, 64]) expect(codeOf(() => amountCommitment('gross', v, new Uint8Array(len)))).toBe('P13_INTERNAL');
    expect(codeOf(() => amountCommitment('gross', v, 'x' as unknown as Uint8Array))).toBe('P13_INTERNAL');
    expect(codeOf(() => amountCommitment('total' as 'gross', v, blinding()))).toBe('P13_INTERNAL');
    const d = SecretAmount.from(500n);
    d.dispose();
    expect(codeOf(() => amountCommitment('gross', d, blinding()))).toBe('P13_SECRET_DISPOSED');
    expect(codeOf(() => amountCommitment('gross', SecretAmount.from(1n), new Uint8Array(32)))).toBe('ok');
  });
});

describe('verifyCommitments', () => {
  const { statement, amounts } = lock('payer-pays-net-1e6');
  const zeroOk = { min: 0n, max: UINT64_MAX };
  const withAmounts = (over: Partial<AuthorizedAmounts>): AuthorizedAmounts => ({ ...amounts, ...over });
  const withOpening = (k: 'gross' | 'net' | 'fee'): AuthorizedAmounts => {
    const o = Uint8Array.from(amounts.openings[k]);
    o[0] = (o[0] ?? 0) ^ 1;
    return withAmounts({ openings: { ...amounts.openings, [k]: o } });
  };

  it('passes for the locked amounts and openings', () => {
    expect(() => verifyCommitments(statement, amounts)).not.toThrow();
  });

  it('refuses a wrong amount, wrong opening or wrong stored commitment for each label (P13_RECORD_CONFLICT)', () => {
    const wrongAmount = { gross: SecretAmount.from(1_002_507n), net: SecretAmount.from(1_000_001n), fee: SecretAmount.from(2507n, zeroOk) } as const;
    for (const k of ['gross', 'net', 'fee'] as const) {
      expect(codeOf(() => verifyCommitments(statement, withAmounts({ [k]: wrongAmount[k] }))), `amount ${k}`).toBe('P13_RECORD_CONFLICT');
      expect(codeOf(() => verifyCommitments(statement, withOpening(k))), `opening ${k}`).toBe('P13_RECORD_CONFLICT');
      const stored = { ...statement, commitments: { ...statement.commitments, [k]: sha('0') } };
      expect(codeOf(() => verifyCommitments(stored, amounts)), `stored ${k}`).toBe('P13_RECORD_CONFLICT');
    }
  });

  it('swapping the commitments of two labels is refused (label separation)', () => {
    const c = statement.commitments;
    expect(codeOf(() => verifyCommitments({ ...statement, commitments: { gross: c.net, net: c.gross, fee: c.fee } }, amounts))).toBe('P13_RECORD_CONFLICT');
  });

  it('refuses amounts whose commitments match but whose sum does not conserve', () => {
    const open = amounts.openings;
    const make = (g: bigint, n: bigint, f: bigint): { s: PayerSettlementStatementV1; a: AuthorizedAmounts } => {
      const a: AuthorizedAmounts = { gross: SecretAmount.from(g), net: SecretAmount.from(n), fee: SecretAmount.from(f, zeroOk), openings: open };
      const commitments = {
        gross: amountCommitment('gross', a.gross, open.gross),
        net: amountCommitment('net', a.net, open.net),
        fee: amountCommitment('fee', a.fee, open.fee),
      };
      return { s: { ...statement, commitments }, a };
    };
    const ok = make(100n, 90n, 10n);
    expect(() => verifyCommitments(ok.s, ok.a)).not.toThrow();
    for (const [g, n, f] of [[100n, 90n, 11n], [100n, 91n, 10n], [101n, 90n, 10n], [100n, 100n, 0n]] as const) {
      const bad = make(g, n, f);
      if (g === n + f) expect(() => verifyCommitments(bad.s, bad.a)).not.toThrow();
      else expect(codeOf(() => verifyCommitments(bad.s, bad.a)), `${String(g)}/${String(n)}/${String(f)}`).toBe('P13_RECORD_CONFLICT');
    }
  });

  it('refuses bad openings with P13_RECORD_INVALID and disposed amounts', () => {
    expect(codeOf(() => verifyCommitments(statement, withAmounts({ openings: { ...amounts.openings, gross: new Uint8Array(31) } })))).toBe('P13_RECORD_INVALID');
    const d = SecretAmount.from(5n);
    d.dispose();
    expect(codeOf(() => verifyCommitments(statement, withAmounts({ gross: d })))).toBe('P13_SECRET_DISPOSED');
  });
});

describe('seller expectation', () => {
  const p = ct1Payment('seller-pays-1e6');
  const input = (): Parameters<typeof buildSellerExpectation>[0] => ({
    pins: ct1Pins(0),
    invoiceDigest: kec('1'),
    stealth: p.stealth,
    ephemeralPubKey: p.ephemeralPubKey,
    viewTag: p.viewTag,
    feeTerms: protocolFixedTerms('seller_pays'),
  });
  const { expectation, digest } = buildSellerExpectation(input());

  it('builds a frozen, pin-bound expectation without any amount', () => {
    const pins = ct1Pins(0);
    expect(expectation).toEqual({
      schema: 'ghostpay.p13.seller-expectation/v1',
      protocolId: 'ct1-zama',
      chainId: 31337,
      pinsDigest: settlementPinsDigest(decodeSettlementPins(pins)),
      router: pins.router,
      token: pins.token,
      announcer: pins.announcer,
      invoiceDigest: kec('1'),
      stealth: p.stealth,
      ephemeralPubKey: p.ephemeralPubKey,
      viewTag: p.viewTag,
      feeTerms: protocolFixedTerms('seller_pays'),
    });
    expect(Object.isFrozen(expectation)).toBe(true);
    expect(Object.isFrozen(expectation.feeTerms)).toBe(true);
    expect(digest).toBe(digestOf(expectation));
    expect(Object.keys(expectation)).not.toContain('expectedNet');
    expect(() => assertNoSecretAmount(expectation)).not.toThrow();
  });

  it('digest changes with every input field and pin set', () => {
    const variants: Partial<ReturnType<typeof input>>[] = [
      { pins: ct1Pins(1) },
      { invoiceDigest: kec('9') },
      { stealth: ct1Payment('second-payer').stealth },
      { ephemeralPubKey: `0x03${'11'.repeat(32)}` },
      { viewTag: '0xac' },
      { feeTerms: protocolFixedTerms('payer_pays') },
    ];
    const seen = new Set([digest]);
    for (const v of variants) seen.add(buildSellerExpectation({ ...input(), ...v }).digest);
    expect(seen.size).toBe(variants.length + 1);
  });

  it('refuses bad inputs', () => {
    const pins = ct1Pins(0);
    const bad: Partial<ReturnType<typeof input>>[] = [
      { stealth: pins.router },
      { stealth: pins.token },
      { stealth: pins.feeRecipient },
      { stealth: addr(0) },
      { stealth: p.stealth.toUpperCase().replace('0X', '0x') },
      { invoiceDigest: 'sha256:xyz' },
      { ephemeralPubKey: `0x05${'11'.repeat(32)}` },
      { viewTag: '0xZZ' },
    ];
    for (const [i, v] of bad.entries()) expect(codeOf(() => buildSellerExpectation({ ...input(), ...v })), `case ${String(i)}`).toBe('P13_RECORD_INVALID');
    expect(codeOf(() => buildSellerExpectation({ ...input(), feeTerms: { ...protocolFixedTerms('seller_pays'), ratePpm: 3200 } }))).toBe('P13_FEE_UNSUPPORTED');
    expect(codeOf(() => buildSellerExpectation({ ...input(), pins: { ...pins, token: pins.router } }))).toBe('P13_MANIFEST_MISMATCH');
    expect(codeOf(() => buildSellerExpectation({ ...input(), pins: { ...pins, chainId: 1 } }))).toBe('P13_NETWORK_REFUSED');
  });

  it('decodes strictly: round trip, canonical encodings, exact keys, collisions, chain', () => {
    const src = clone(expectation);
    const d = decodeSellerExpectation(src);
    expect(d).toEqual(expectation);
    expect(d).not.toBe(expectation);
    expect(Object.isFrozen(d)).toBe(true);
    const refuse = (k: string, v: unknown): string => codeOf(() => decodeSellerExpectation({ ...src, [k]: v }));
    expect(refuse('schema', 'ghostpay.p13.seller-expectation/v2')).toBe('P13_RECORD_INVALID');
    expect(refuse('protocolId', 'ctm-cleartext')).toBe('P13_RECORD_INVALID');
    expect(refuse('pinsDigest', `sha256:${'A'.repeat(64)}`)).toBe('P13_RECORD_INVALID');
    for (const v of [`keccak256:${'A'.repeat(64)}`, sha('1'), `0x${'1'.repeat(64)}`]) expect(refuse('invoiceDigest', v), String(v)).toBe('P13_RECORD_INVALID');
    expect(decodeSellerExpectation({ ...src, invoiceDigest: kec('8') }).invoiceDigest).toBe(kec('8'));
    for (const k of ['router', 'token', 'announcer', 'stealth']) {
      expect(refuse(k, String(src[k]).toUpperCase().replace('0X', '0x')), k).toBe('P13_RECORD_INVALID');
      expect(refuse(k, addr(0)), k).toBe('P13_RECORD_INVALID');
    }
    expect(refuse('router', src['token'])).toBe('P13_RECORD_INVALID');
    expect(refuse('announcer', src['router'])).toBe('P13_RECORD_INVALID');
    expect(refuse('stealth', src['router'])).toBe('P13_RECORD_INVALID');
    expect(refuse('stealth', src['token'])).toBe('P13_RECORD_INVALID');
    expect(refuse('chainId', 1)).toBe('P13_RECORD_INVALID');
    expect(refuse('ephemeralPubKey', `0x02${'1F'.repeat(32)}`)).toBe('P13_RECORD_INVALID');
    expect(refuse('viewTag', '0xAB')).toBe('P13_RECORD_INVALID');
    expect(refuse('feeTerms', { ...rec(src['feeTerms']), basis: 'invoice' })).toBe('P13_FEE_UNSUPPORTED');
    expect(refuse('feeTerms', null)).toBe('P13_RECORD_INVALID');
    expect(codeOf(() => decodeSellerExpectation({ ...src, expectedNet: '1' }))).toBe('P13_RECORD_INVALID');
    const missing = omit(src, 'viewTag');
    expect(codeOf(() => decodeSellerExpectation(missing))).toBe('P13_RECORD_INVALID');
    for (const v of [null, undefined, 'x', [], 3]) expect(codeOf(() => decodeSellerExpectation(v))).toBe('P13_RECORD_INVALID');
  });
});
