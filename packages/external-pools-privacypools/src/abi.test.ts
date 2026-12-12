import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { encodeAbiParameters, encodeFunctionData, toEventSelector, toFunctionSelector, type Abi, type AbiEvent, type AbiFunction, type Hex } from 'viem';
import {
  entrypointAbi, erc20Abi, poolAbi, relayDataParams, NATIVE_ASSET,
  encodeRelayData, decodeRelayData, decodeCalldataWithSelector,
} from './abi.js';

const ref = JSON.parse(readFileSync(new URL('../reference/abi-reference.json', import.meta.url), 'utf8')) as {
  functions: Record<string, string>;
  events: Record<string, boolean[]>;
};

function sigOf(item: AbiFunction | AbiEvent): string {
  const t = (i: { type: string; components?: readonly { type: string; components?: readonly unknown[] }[] }): string =>
    i.type.startsWith('tuple') ? `(${(i.components ?? []).map((c) => t(c as never)).join(',')})${i.type.slice(5)}` : i.type;
  return `${item.name}(${item.inputs.map((i) => t(i as never)).join(',')})`;
}

describe('ABI subset matches the selectors solc produced from the upstream interfaces', () => {
  const all: Abi = [...entrypointAbi, ...poolAbi, ...erc20Abi];
  it('every function we use exists upstream with the same selector', () => {
    const fns = all.filter((x): x is AbiFunction => x.type === 'function');
    expect(fns.length).toBeGreaterThan(10);
    for (const f of fns) {
      const s = sigOf(f);
      expect(ref.functions[s], `missing upstream function ${s}`).toBeDefined();
      expect(toFunctionSelector(f)).toBe(ref.functions[s]);
    }
  });
  it('every event we use exists upstream with the same indexed layout', () => {
    const evs = all.filter((x): x is AbiEvent => x.type === 'event');
    expect(evs.length).toBe(5);
    for (const e of evs) {
      const s = sigOf(e);
      expect(ref.events[s], `missing upstream event ${s}`).toEqual(e.inputs.map((i) => i.indexed === true));
      expect(toEventSelector(e)).toMatch(/^0x[0-9a-f]{64}$/);
    }
  });
  it('constants match the upstream sources', () => {
    expect(NATIVE_ASSET).toBe('0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE');
    expect(relayDataParams.map((p) => p.type)).toEqual(['address', 'address', 'uint256']);
  });

  it('hardens encodeRelayData / decodeRelayData / decodeCalldataWithSelector against malformed hex, zero addresses, overflow BPS, dirty padding, and mismatched selectors', () => {
    const A = '0x1111111111111111111111111111111111111111' as const;
    const B = '0x2222222222222222222222222222222222222222' as const;
    const ZERO = '0x0000000000000000000000000000000000000000' as const;

    const encoded = encodeRelayData(A, B, 50n);
    expect(decodeRelayData(encoded)).toEqual({ recipient: A, feeRecipient: B, relayFeeBPS: 50n });

    expect(() => encodeRelayData(ZERO, B, 50n)).toThrow();
    expect(() => encodeRelayData(A, ZERO, 50n)).toThrow();
    expect(() => encodeRelayData('0x123', B, 50n)).toThrow();
    expect(() => encodeRelayData(A, B, -1n)).toThrow();
    expect(() => encodeRelayData(A, B, 10_001n)).toThrow();

    expect(() => decodeRelayData('0x')).toThrow();
    expect(() => decodeRelayData('0xzz')).toThrow();
    expect(() => decodeRelayData(`${encoded}00`)).toThrow();
    // Dirty high bits in address word 0
    const dirtyHighBits = (`0x01${encoded.slice(4)}`) as Hex;
    expect(() => decodeRelayData(dirtyHighBits)).toThrow();
    // Zero address inside encoded payload
    const zeroRec = encodeAbiParameters(relayDataParams, [ZERO, B, 50n]);
    expect(() => decodeRelayData(zeroRec)).toThrow();
    // Overflow BPS inside encoded payload
    const badBps = encodeAbiParameters(relayDataParams, [A, B, 10_001n]);
    expect(() => decodeRelayData(badBps)).toThrow();

    const approveData = encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [A, 100n] });
    expect(decodeCalldataWithSelector(erc20Abi, 'approve', approveData)).toEqual([A, 100n]);
    expect(() => decodeCalldataWithSelector(erc20Abi, 'allowance', approveData)).toThrow(/selector/i);
    expect(() => decodeCalldataWithSelector(erc20Abi, 'approve', '0x12')).toThrow();
    expect(() => decodeCalldataWithSelector(erc20Abi, 'approve', `${approveData}00`)).toThrow(/canonically/i);
    const dirtyApprove = (`${approveData.slice(0, 10)}01${approveData.slice(12)}`) as Hex;
    expect(() => decodeCalldataWithSelector(erc20Abi, 'approve', dirtyApprove)).toThrow(/canonically/i);
  });
});
