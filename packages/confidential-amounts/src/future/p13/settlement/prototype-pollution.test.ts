/**
 * Regression (M2 W-C1 finding): `../strict.ts` `exactRecord` checks required keys with `key in out`, so a key
 * inherited from a polluted `Object.prototype` satisfied "required". Every settlement decoder must refuse a missing
 * own key even when `Object.prototype` carries that key. Each case: control passes, then the key is removed while
 * `Object.prototype[key]` holds a valid-looking value.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { P13Error } from '../errors.js';
import { SecretAmount } from '../secret.js';
import { ct1Payment, ct1Pins, hexBytes } from './ct1-fixture.testutil.js';
import { decodeFeeTerms, protocolFixedTerms } from './fee-terms.js';
import { parseInputProof, verifyInputAttestation } from './input-proof.js';
import { decodeSettlementPins } from './pins.js';
import { ownRecord } from './own-record.js';
import {
  buildSellerExpectation,
  checkCalldataBinding,
  decodePayerStatement,
  decodeSellerExpectation,
  lockPayerStatement,
} from './statement.js';
import { seededBytes } from '../fixtures.testutil.js';

const polluted: string[] = [];
function pollute(key: string, value: unknown): void {
  Object.defineProperty(Object.prototype, key, {
    value,
    configurable: true,
    writable: true,
    enumerable: false,
  });
  polluted.push(key);
}
afterEach(() => {
  for (const k of polluted.splice(0)) delete (Object.prototype as Record<string, unknown>)[k];
});

function without<T extends object>(obj: T, key: string): Record<string, unknown> {
  const copy = { ...(obj as Record<string, unknown>) };
  delete copy[key];
  return copy;
}

function codeOf(fn: () => unknown): string | undefined {
  try {
    fn();
    return undefined;
  } catch (e) {
    return e instanceof P13Error ? e.code : 'non-p13';
  }
}

const p = ct1Payment('seller-pays-1e6');
const pins = ct1Pins(0);
const terms = protocolFixedTerms('seller_pays');
const locked = lockPayerStatement({
  invoiceDigest: `keccak256:${'11'.repeat(32)}`,
  invoiceExpiresAt: Number(p.deadline) + 10,
  feePolicy: 'seller_pays',
  assetDigest: `sha256:${'22'.repeat(32)}`,
  planDigest: `sha256:${'33'.repeat(32)}`,
  disclosureDigest: `sha256:${'44'.repeat(32)}`,
  recordId: 'ab'.repeat(16),
  pins,
  payer: p.payer,
  stealth: p.stealth,
  amountHandle: p.amountHandle,
  inputProof: hexBytes(p.inputProof),
  amount: SecretAmount.from(BigInt(p.gross)),
  feeTerms: terms,
  deadline: BigInt(p.deadline),
  maxBufferWei: BigInt(p.maxBufferWei),
  ephemeralPubKey: p.ephemeralPubKey,
  viewTag: p.viewTag,
  sessionEpoch: 1,
  nowSec: 1_700_000_000,
  rng: seededBytes(7),
});
const tx: Record<string, unknown> = { ...p.tx };
delete tx['nonce'];

describe('ownRecord', () => {
  it('refuses a required key that is only inherited', () => {
    expect(codeOf(() => ownRecord({ a: 1 }, ['a', 'b'], [], 'P13_RECORD_INVALID'))).toBe(
      'P13_RECORD_INVALID',
    );
    pollute('b', 2);
    expect(codeOf(() => ownRecord({ a: 1 }, ['a', 'b'], [], 'P13_RECORD_INVALID'))).toBe(
      'P13_RECORD_INVALID',
    );
  });
  it('never reads an absent optional key through the prototype', () => {
    pollute('opt', 'inherited');
    const r = ownRecord({ a: 1 }, ['a'], ['opt'], 'P13_RECORD_INVALID');
    expect(r['opt']).toBeUndefined();
    expect(r['a']).toBe(1);
    expect(Object.isFrozen(r)).toBe(true);
  });
});

describe('settlement decoders refuse a prototype-supplied required key', () => {
  it('decodeSettlementPins', () => {
    expect(decodeSettlementPins(pins).router).toBe(pins.router);
    pollute('router', pins.router);
    expect(codeOf(() => decodeSettlementPins(without(pins, 'router')))).toBe('P13_MANIFEST_MISMATCH');
  });
  it('decodeSettlementPins nested inputVerification.source', () => {
    const iv = pins.inputVerification;
    if (iv === null) throw new Error('fixture pins lack inputVerification');
    pollute('blockNumber', 0);
    const bad = { ...pins, inputVerification: { ...iv, source: without(iv.source, 'blockNumber') } };
    expect(codeOf(() => decodeSettlementPins(bad))).toBe('P13_MANIFEST_MISMATCH');
  });
  it('decodeFeeTerms', () => {
    expect(decodeFeeTerms(terms).ratePpm).toBe(2500);
    pollute('collection', 'confidential');
    expect(codeOf(() => decodeFeeTerms(without(terms, 'collection')))).toBeDefined();
  });
  it('decodePayerStatement', () => {
    expect(decodePayerStatement(locked.statement).payer).toBe(p.payer);
    pollute('payer', p.payer);
    expect(codeOf(() => decodePayerStatement(without(locked.statement, 'payer')))).toBe('P13_RECORD_INVALID');
  });
  it('decodeSellerExpectation', () => {
    const { expectation } = buildSellerExpectation({
      pins,
      invoiceDigest: `keccak256:${'11'.repeat(32)}`,
      stealth: p.stealth,
      ephemeralPubKey: p.ephemeralPubKey,
      viewTag: p.viewTag,
      feeTerms: terms,
    });
    expect(decodeSellerExpectation(expectation).stealth).toBe(p.stealth);
    pollute('stealth', p.stealth);
    expect(codeOf(() => decodeSellerExpectation(without(expectation, 'stealth')))).toBe('P13_RECORD_INVALID');
  });
  it('checkCalldataBinding tx', () => {
    expect(codeOf(() => checkCalldataBinding(locked.statement, tx, hexBytes(p.inputProof)))).toBeUndefined();
    pollute('type', 2);
    expect(
      codeOf(() => checkCalldataBinding(locked.statement, without(tx, 'type'), hexBytes(p.inputProof))),
    ).toBe('P13_RECORD_INVALID');
  });
  it('parseInputProof expectation', () => {
    expect(
      parseInputProof(hexBytes(p.inputProof), { chainId: 31337, amountHandle: p.amountHandle }).handles,
    ).toHaveLength(1);
    pollute('chainId', 31337);
    expect(
      codeOf(() =>
        parseInputProof(
          hexBytes(p.inputProof),
          without({ chainId: 31337, amountHandle: p.amountHandle }, 'chainId') as never,
        ),
      ),
    ).toBe('P13_RECORD_INVALID');
  });
  it('verifyInputAttestation ctx', async () => {
    const parsed = parseInputProof(hexBytes(p.inputProof), { chainId: 31337, amountHandle: p.amountHandle });
    await expect(
      verifyInputAttestation(parsed, { payer: p.payer, router: pins.router, chainId: 31337 }, pins),
    ).resolves.toBe('ok');
    pollute('chainId', 31337);
    await expect(
      verifyInputAttestation(
        parsed,
        without({ payer: p.payer, router: pins.router, chainId: 31337 }, 'chainId') as never,
        pins,
      ),
    ).rejects.toMatchObject({
      code: 'P13_RECORD_INVALID',
    });
  });
});
