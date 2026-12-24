import { zeroAddress } from 'viem';
import { describe, expect, it } from 'vitest';
import { PoolSdkError } from './errors.js';
import { MAX_VALUE } from './field.js';
import { A1, A2, POOL, dep, foreignDeposit, synced, withSeed } from './fixtures.testutil.js';
import { prepareWithdrawal, type PrepareWithdrawArgs } from './flows.js';
import { deriveNoteSecrets, type Note } from './notes.js';
import { maxFee } from './withdrawal.js';

function errCode(fn: () => unknown): string {
  try {
    fn();
    return 'ok';
  } catch (e) {
    if (e instanceof PoolSdkError) return e.code;
    throw e;
  }
}

describe('ZK10 fee enforcement and rounding', () => {
  const s = deriveNoteSecrets(withSeed, 31337, POOL, 0);
  const bigValue = MAX_VALUE;
  const note: Note = { chainId: 31337, pool: POOL, index: 0, value: bigValue, label: 77n, ...s };
  const evts = [foreignDeposit(1, 1n), dep(withSeed, 0, bigValue, 77n, 2n, 0, A1)];
  const mirror = synced(evts, 2n);

  const base = (over: Partial<PrepareWithdrawArgs> = {}): PrepareWithdrawArgs => ({
    option: 'SP-EXIT',
    withSeed,
    synced: mirror,
    note,
    scope: 123n,
    withdrawnValue: 10_000n,
    recipient: '0x00000000000000000000000000000000000000d1',
    submitter: { kind: 'relayer', relayer: A2, feeTo: A2, fee: 1000n },
    asp: { kind: 'none' },
    deadline: 9999n,
    newIndex: 1,
    crowdConfirmed: true,
    ...over,
  });

  it('rejects out-of-range maxFeeBps and negative relayer fee', () => {
    expect(errCode(() => prepareWithdrawal(base({ maxFeeBps: -1n })))).toBe('INVALID_INPUT');
    expect(errCode(() => prepareWithdrawal(base({ maxFeeBps: 1001n })))).toBe('INVALID_INPUT');
    expect(errCode(() => prepareWithdrawal(base({ maxFeeBps: 10_000n })))).toBe('INVALID_INPUT');
    expect(errCode(() => prepareWithdrawal(base({ maxFeeBps: 0n, submitter: { kind: 'relayer', relayer: A2, feeTo: A2, fee: 0n } })))).toBe('ok');
    expect(errCode(() => prepareWithdrawal(base({ maxFeeBps: 1000n, submitter: { kind: 'relayer', relayer: A2, feeTo: A2, fee: 1000n } })))).toBe('ok');
    expect(errCode(() => prepareWithdrawal(base({ submitter: { kind: 'relayer', relayer: A2, feeTo: A2, fee: -1n } })))).toBe('INVALID_INPUT');
  });

  it('requires valid non-zero non-pool feeTo when fee > 0n, and normalizes feeTo to zeroAddress when fee === 0n', () => {
    expect(errCode(() => prepareWithdrawal(base({ submitter: { kind: 'relayer', relayer: A2, feeTo: zeroAddress, fee: 1n } })))).toBe('BAD_RECIPIENT');
    expect(errCode(() => prepareWithdrawal(base({ submitter: { kind: 'relayer', relayer: A2, feeTo: POOL, fee: 1n } })))).toBe('BAD_RECIPIENT');

    const zeroFeeRes = prepareWithdrawal(base({ submitter: { kind: 'relayer', relayer: A2, feeTo: zeroAddress, fee: 0n } }));
    expect(zeroFeeRes.withdrawal.feeTo).toBe(zeroAddress);
    expect(zeroFeeRes.withdrawal.relayerFee).toBe(0n);
  });

  it('enforces floor rounding on maxFee without overflow up to MAX_VALUE', () => {
    expect(errCode(() => maxFee(-1n, 100n))).toBe('INVALID_INPUT');
    expect(errCode(() => maxFee(100n, -1n))).toBe('INVALID_INPUT');
    expect(errCode(() => maxFee(100n, 10_001n))).toBe('INVALID_INPUT');

    for (const bps of [1n, 100n, 1000n]) {
      for (const value of [1n, 9n, 10n, 99n, 100n, 999n, 9999n]) {
        const cap = maxFee(value, bps);
        expect(cap).toBe((value * bps) / 10_000n);
      }
    }

    // Dust value=9n at 1000 bps -> max fee is 0n
    expect(errCode(() => prepareWithdrawal(base({ withdrawnValue: 9n, submitter: { kind: 'relayer', relayer: A2, feeTo: A2, fee: 0n } })))).toBe('ok');
    expect(errCode(() => prepareWithdrawal(base({ withdrawnValue: 9n, submitter: { kind: 'relayer', relayer: A2, feeTo: A2, fee: 1n } })))).toBe('FEE_TOO_HIGH');

    // Exact cap vs cap + 1n
    const cap1234 = maxFee(1234n, 1000n);
    expect(cap1234).toBe(123n);
    expect(errCode(() => prepareWithdrawal(base({ withdrawnValue: 1234n, submitter: { kind: 'relayer', relayer: A2, feeTo: A2, fee: cap1234 } })))).toBe('ok');
    expect(errCode(() => prepareWithdrawal(base({ withdrawnValue: 1234n, submitter: { kind: 'relayer', relayer: A2, feeTo: A2, fee: cap1234 + 1n } })))).toBe('FEE_TOO_HIGH');

    // MAX_VALUE (2^128 - 1) at 1000 bps: exact floor, no overflow
    const maxCap = maxFee(MAX_VALUE, 1000n);
    expect(maxCap).toBe((MAX_VALUE * 1000n) / 10_000n);
    const maxPrepared = prepareWithdrawal(base({ withdrawnValue: MAX_VALUE, submitter: { kind: 'relayer', relayer: A2, feeTo: A2, fee: maxCap } }));
    expect(maxPrepared.withdrawal.relayerFee).toBe(maxCap);
    expect(maxPrepared.changeNote.value).toBe(0n);
    expect(errCode(() => prepareWithdrawal(base({ withdrawnValue: MAX_VALUE, submitter: { kind: 'relayer', relayer: A2, feeTo: A2, fee: maxCap + 1n } })))).toBe('FEE_TOO_HIGH');
  });
});
