import { TESTNET_MANIFEST, findEntry, type PreparedTx } from '@ghostpay/external-pools';
import { entrypointAbi, erc20Abi, poolAbi } from '@ghostpay/external-pools-privacypools';
import { encodeFunctionData, getAddress } from 'viem';
import { describe, expect, it } from 'vitest';
import assert from './assert-shim';
import { SEPOLIA, USDC_SEPOLIA, assertPlanTxs, assertRagequitTx, assertSameTx, describeTx } from './review';

const entry = findEntry(TESTNET_MANIFEST, 'privacy-pools', SEPOLIA)!;
const entrypoint = entry.contracts['entrypoint']!;
const S1 = getAddress('0x1111111111111111111111111111111111111111');
const PRE = 123456789n;
const tx = (over: Partial<PreparedTx>): PreparedTx => ({ from: S1, to: entrypoint, data: '0x', value: 0n, chainId: SEPOLIA, description: 'x', ...over });
const nativeTx = tx({ kind: 'deposit', data: encodeFunctionData({ abi: entrypointAbi, functionName: 'deposit', args: [PRE] }), value: 10n });
const erc20Txs = [
  tx({ kind: 'approve', to: USDC_SEPOLIA, data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [entrypoint, 10n] }) }),
  tx({ kind: 'deposit', data: encodeFunctionData({ abi: entrypointAbi, functionName: 'deposit', args: [USDC_SEPOLIA, 10n, PRE] }) }),
];
const expected = { asset: 'native' as const, amount: 10n, depositor: S1, precommitment: PRE };

describe('assert shim', () => {
  it('passes truthy and throws on falsy, as the SDK expects from node assert', () => {
    expect(() => { assert(1); }).not.toThrow();
    expect(() => { assert(0, 'bad input'); }).toThrow('bad input');
    expect(() => { assert(false); }).toThrow();
  });
});

describe('local review of prepared transactions', () => {
  it('accepts exactly the deposit calldata for ETH and for USDC', () => {
    expect(() => { assertPlanTxs(entry, expected, [nativeTx]); }).not.toThrow();
    expect(() => { assertPlanTxs(entry, { ...expected, asset: USDC_SEPOLIA }, erc20Txs); }).not.toThrow();
  });

  it.each([
    ['another amount', [{ ...nativeTx, value: 11n }]],
    ['another target', [{ ...nativeTx, to: USDC_SEPOLIA }]],
    ['other calldata', [{ ...nativeTx, data: encodeFunctionData({ abi: entrypointAbi, functionName: 'deposit', args: [PRE + 1n] }) }]],
    ['another sender', [{ ...nativeTx, from: USDC_SEPOLIA }]],
    ['another chain', [{ ...nativeTx, chainId: 1 }]],
    ['an extra transaction', [nativeTx, nativeTx]],
    ['no transaction', []],
  ])('refuses %s', (_name, txs) => {
    expect(() => { assertPlanTxs(entry, expected, txs); }).toThrow();
  });

  it('refuses an unlimited approval and an asset without a pool', () => {
    const unlimited = [{ ...erc20Txs[0]!, data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [entrypoint, 2n ** 256n - 1n] }) }, erc20Txs[1]!];
    expect(() => { assertPlanTxs(entry, { ...expected, asset: USDC_SEPOLIA }, unlimited); }).toThrow();
    expect(() => { assertPlanTxs(entry, { ...expected, asset: S1 }, erc20Txs); }).toThrow();
  });

  it('compares a re-built transaction with the reviewed one field by field', () => {
    expect(() => { assertSameTx({ ...nativeTx }, nativeTx); }).not.toThrow();
    expect(() => { assertSameTx({ ...nativeTx, data: `${nativeTx.data}00` }, nativeTx); }).toThrow();
    expect(() => { assertSameTx({ ...nativeTx, value: 1n }, nativeTx); }).toThrow();
  });

  it('checks a ragequit goes to the note pool, sends no value and proves this note', () => {
    const pool = entry.contracts['pool:native']!;
    const note = { pool, commitment: 5n, value: 9n, label: 7n };
    const proof = (signals: [bigint, bigint, bigint, bigint]): PreparedTx => tx({
      kind: 'ragequit', to: pool,
      data: encodeFunctionData({ abi: poolAbi, functionName: 'ragequit', args: [{ pA: [1n, 2n], pB: [[3n, 4n], [5n, 6n]], pC: [7n, 8n], pubSignals: signals }] }),
    });
    const good = proof([5n, 4n, 9n, 7n]);
    expect(() => { assertRagequitTx(entry, note, S1, good); }).not.toThrow();
    expect(() => { assertRagequitTx(entry, note, S1, proof([5n, 4n, 8n, 7n])); }).toThrow();
    expect(() => { assertRagequitTx(entry, note, S1, proof([5n, 4n, 9n, 6n])); }).toThrow();
    expect(() => { assertRagequitTx(entry, note, S1, { ...good, value: 1n }); }).toThrow();
    expect(() => { assertRagequitTx(entry, note, S1, { ...good, to: entrypoint }); }).toThrow();
    expect(() => { assertRagequitTx(entry, note, USDC_SEPOLIA, good); }).toThrow();
    expect(() => { assertRagequitTx(entry, { ...note, pool: entrypoint }, S1, { ...good, to: entrypoint }); }).toThrow();
  });

  it('names the call and its arguments for display', () => {
    expect(describeTx(nativeTx)).toEqual({ fn: 'deposit', args: [String(PRE)] });
    expect(describeTx(erc20Txs[0]!)).toEqual({ fn: 'approve', args: [getAddress(entrypoint), '10'] });
    expect(describeTx({ data: '0xdeadbeef' })).toEqual({ fn: '0xdeadbeef', args: [] });
  });
});
