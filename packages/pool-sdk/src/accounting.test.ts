import { encodeMetaAddress, generateKeySet } from '@ghostpay/core-crypto';
import { bytesToHex, encodeAbiParameters, getAddress, hexToBytes, zeroAddress, type Address, type Hex } from 'viem';
import { describe, expect, it } from 'vitest';
import { buildSpPayAnnounce, validateSpPayAnnounce } from './announce.js';
import { PoolSdkError } from './errors.js';
import { MAX_VALUE } from './field.js';
import { A1, A2, POOL, dep, foreignDeposit, synced, withSeed } from './fixtures.testutil.js';
import { planDeposit, prepareWithdrawal } from './flows.js';
import { deriveNoteSecrets, type Note } from './notes.js';

const TOKEN: Address = '0x00000000000000000000000000000000000000c1';
const NATIVE_SENTINEL: Address = '0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE';

function errCode(fn: () => unknown): string {
  try {
    fn();
    throw new Error('expected throw');
  } catch (e) {
    if (e instanceof PoolSdkError) return e.code;
    throw e;
  }
}

function mkRawAnnounce(key: Uint8Array, meta: Uint8Array): Hex {
  return encodeAbiParameters([{ type: 'bytes' }, { type: 'bytes' }], [bytesToHex(key), bytesToHex(meta)]);
}

function validMeta(viewTag: number, marker: readonly [number, number, number, number], asset: Address, amount: bigint): Uint8Array {
  const out = new Uint8Array(57);
  out[0] = viewTag & 0xff;
  out.set(marker, 1);
  out.set(hexToBytes(asset), 5);
  let v = amount;
  for (let i = 56; i >= 25; i--) {
    out[i] = Number(v & 0xffn);
    v >>= 8n;
  }
  return out;
}

describe('ZK09 SP-PAY announce validation', () => {
  const keys = generateKeySet();
  const metaAddr = encodeMetaAddress(keys);
  const compressedKey = new Uint8Array(33).fill(7);
  compressedKey[0] = 0x02;

  it('accepts valid ERC-20 and native buildSpPayAnnounce outputs', () => {
    const erc = buildSpPayAnnounce(metaAddr, undefined, TOKEN, 12345n);
    const parsedErc = validateSpPayAnnounce(erc.announce, 12345n, TOKEN);
    expect(parsedErc.marker).toBe('0xa9059cbb');
    expect(parsedErc.asset).toBe(getAddress(TOKEN));
    expect(parsedErc.amount).toBe(12345n);

    const nat = buildSpPayAnnounce(metaAddr, undefined, zeroAddress, 99n);
    const parsedNat = validateSpPayAnnounce(nat.announce, 99n, zeroAddress);
    expect(parsedNat.marker).toBe('0xeeeeeeee');
    expect(parsedNat.asset).toBe(NATIVE_SENTINEL);
    expect(parsedNat.amount).toBe(99n);
  });

  it('rejects malformed ABI, trailing garbage, bad ephemeral key, wrong marker/asset, and net value mismatch', () => {
    const erc = buildSpPayAnnounce(metaAddr, undefined, TOKEN, 390n);
    expect(errCode(() => validateSpPayAnnounce('0x1234', 390n))).toBe('INVALID_INPUT');
    expect(errCode(() => validateSpPayAnnounce((`${erc.announce}00`) as Hex, 390n))).toBe('INVALID_INPUT');
    expect(errCode(() => validateSpPayAnnounce(erc.announce, 391n))).toBe('INVALID_INPUT');
    expect(errCode(() => validateSpPayAnnounce(erc.announce, 389n))).toBe('INVALID_INPUT');
    expect(errCode(() => validateSpPayAnnounce(erc.announce, 390n, A2))).toBe('INVALID_INPUT');
    expect(errCode(() => validateSpPayAnnounce(erc.announce, 390n, zeroAddress))).toBe('INVALID_INPUT');

    // key lengths 32/34/65 and prefixes 0x00/0x04
    const goodMeta = validMeta(1, [0xa9, 0x05, 0x9c, 0xbb], TOKEN, 390n);
    for (const badKey of [new Uint8Array(32).fill(2), new Uint8Array(34).fill(2), new Uint8Array(65).fill(4)]) {
      expect(errCode(() => validateSpPayAnnounce(mkRawAnnounce(badKey, goodMeta), 390n))).toBe('INVALID_INPUT');
    }
    for (const badPrefix of [0x00, 0x01, 0x04]) {
      const k = compressedKey.slice();
      k[0] = badPrefix;
      expect(errCode(() => validateSpPayAnnounce(mkRawAnnounce(k, goodMeta), 390n))).toBe('INVALID_INPUT');
    }
    // odd compressed prefix 0x03 is valid
    const oddKey = compressedKey.slice();
    oddKey[0] = 0x03;
    expect(validateSpPayAnnounce(mkRawAnnounce(oddKey, goodMeta), 390n).amount).toBe(390n);

    // wrong metadata length (56 / 58)
    expect(errCode(() => validateSpPayAnnounce(mkRawAnnounce(compressedKey, goodMeta.slice(0, 56)), 390n))).toBe('INVALID_INPUT');
    const longMeta = new Uint8Array(58);
    longMeta.set(goodMeta);
    expect(errCode(() => validateSpPayAnnounce(mkRawAnnounce(compressedKey, longMeta), 390n))).toBe('INVALID_INPUT');

    // bad marker / cross-marker asset mismatches
    expect(errCode(() => validateSpPayAnnounce(mkRawAnnounce(compressedKey, validMeta(1, [0xde, 0xad, 0xbe, 0xef], TOKEN, 390n)), 390n))).toBe('INVALID_INPUT');
    expect(errCode(() => validateSpPayAnnounce(mkRawAnnounce(compressedKey, validMeta(1, [0xee, 0xee, 0xee, 0xee], TOKEN, 390n)), 390n))).toBe('INVALID_INPUT');
    expect(errCode(() => validateSpPayAnnounce(mkRawAnnounce(compressedKey, validMeta(1, [0xa9, 0x05, 0x9c, 0xbb], zeroAddress, 390n)), 390n))).toBe('INVALID_INPUT');
    expect(errCode(() => validateSpPayAnnounce(mkRawAnnounce(compressedKey, validMeta(1, [0xa9, 0x05, 0x9c, 0xbb], NATIVE_SENTINEL, 390n)), 390n))).toBe('INVALID_INPUT');
  });

  it('prepareWithdrawal enforces SP-PAY announce net value and value conservation', () => {
    const s = deriveNoteSecrets(withSeed, 31337, POOL, 0);
    const note: Note = { chainId: 31337, pool: POOL, index: 0, value: 1000n, label: 77n, ...s };
    const evts = [foreignDeposit(1, 1n), dep(withSeed, 0, 1000n, 77n, 2n, 0, A1)];
    const mirror = synced(evts, 2n);

    const badGrossAnnounce = buildSpPayAnnounce(metaAddr, undefined, TOKEN, 400n).announce;
    const goodNetAnnounce = buildSpPayAnnounce(metaAddr, undefined, TOKEN, 390n).announce;

    const common = {
      synced: mirror,
      withSeed,
      note,
      option: 'SP-PAY' as const,
      withdrawnValue: 400n,
      newIndex: 1,
      recipient: A1,
      submitter: { kind: 'relayer' as const, relayer: A2, feeTo: A2, fee: 10n },
      deadline: 1000n,
      asp: { kind: 'none' as const },
      scope: 99n,
      crowdConfirmed: true,
    };

    expect(errCode(() => prepareWithdrawal({ ...common, announce: '0x1234' }))).toBe('INVALID_INPUT');
    expect(errCode(() => prepareWithdrawal({ ...common, announce: badGrossAnnounce }))).toBe('INVALID_INPUT');

    const ok = prepareWithdrawal({ ...common, announce: goodNetAnnounce });
    expect(ok.withdrawal.announce).toBe(goodNetAnnounce);
    const withdrawn = BigInt(ok.inputs.withdrawnValue);
    expect(withdrawn).toBe(400n);
    expect(withdrawn + ok.changeNote.value).toBe(note.value);
    expect((withdrawn - ok.withdrawal.relayerFee) + ok.withdrawal.relayerFee + ok.changeNote.value).toBe(note.value);
  });

  it('planDeposit enforces value bounds and domain-separated precommitments', () => {
    expect(errCode(() => planDeposit(withSeed, 31337, POOL, 0, 0n))).toBe('INVALID_INPUT');
    expect(errCode(() => planDeposit(withSeed, 31337, POOL, 0, MAX_VALUE + 1n))).toBe('INVALID_INPUT');
    const maxPlan = planDeposit(withSeed, 31337, POOL, 0, MAX_VALUE);
    const nextIdx = planDeposit(withSeed, 31337, POOL, 1, MAX_VALUE);
    const otherChain = planDeposit(withSeed, 11155111, POOL, 0, MAX_VALUE);
    expect(maxPlan.precommitment).not.toBe(nextIdx.precommitment);
    expect(maxPlan.precommitment).not.toBe(otherChain.precommitment);
  });
});
