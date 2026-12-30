/*
 * Ported from this repository's branch `fix/privacypools-hardening-and-fuzz` (commit 300a74bb, "harden
 * validation, zeroization, and add 10k-case fuzz suite"). The hardening it exercises landed separately; only
 * this suite was left behind. Deterministic (seeded) so a failure reproduces.
 */
import { describe, expect, it } from 'vitest';
import {
  D1,
  ExternalPoolError,
  S1,
  makeSeed,
  parseManifest,
  stubTransport,
  type ChainReader,
  type PoolNote,
} from '@ghostpay/external-pools';
import { encodeAbiParameters, encodeFunctionData, getAddress, keccak256, type Address, type Hex } from 'viem';
import {
  NATIVE_ASSET,
  decodeCalldataWithSelector,
  decodeRelayData,
  encodeRelayData,
  entrypointAbi,
  erc20Abi,
  poolAbi,
  relayDataParams,
} from './abi.js';
import { decodeNoteData, encodeNoteData, formatProof } from './adapter.js';
import { PP_HKDF_INFO, withEntropy, withEntropyAsync } from './derive.js';
import { RelayerClient, parseDetails, parseQuote, parseResult } from './relayer.js';
import { poseidon1, treeDepth } from './sdk-crypto.js';
import { decodeProofCache, encodeProofCache } from './state.js';
import { BN254_BASE_FIELD, MAX_UINT256, SNARK_SCALAR_FIELD, ZERO_ADDRESS } from './validate.js';
import { ENTRYPOINT, ENTRY_CODE, FEE_RECEIVER, POOL, POOL_CODE, PoolEnv, TOKEN, TOKEN_POOL, TOKEN_POOL_CODE } from './fakes.testutil.js';
import { DIGESTS, rig } from './harness.testutil.js';
import type { PpNoteData, ProofBundle } from './types.js';

/** Deterministic 32-bit PRNG seed (no Math.random per ADR-0004). */
export const FUZZ_SEED = 0xc6505001;
export const FUZZ_CASES_PER_SUITE = 2_000;
export const FUZZ_TOTAL_CASES = FUZZ_CASES_PER_SUITE * 5;

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return (): number => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

class Rng {
  private readonly nextFloat: () => number;

  public constructor(seed: number) {
    this.nextFloat = mulberry32(seed);
  }

  public int(min: number, maxInclusive: number): number {
    return min + Math.floor(this.nextFloat() * (maxInclusive - min + 1));
  }

  public pick<T>(items: readonly T[]): T {
    return items[this.int(0, items.length - 1)]!;
  }

  public hex(byteLen: number): Hex {
    const out: string[] = ['0x'];
    for (let i = 0; i < byteLen; i++) {
      out.push(this.int(0, 255).toString(16).padStart(2, '0'));
    }
    return out.join('') as Hex;
  }

  public nonZeroAddress(): Address {
    let raw = this.hex(20);
    if (raw.toLowerCase() === ZERO_ADDRESS) {
      raw = '0x0000000000000000000000000000000000000001';
    }
    return this.int(0, 1) === 0 ? getAddress(raw) : (raw.toLowerCase() as Address);
  }

  public bigU256(max: bigint = SNARK_SCALAR_FIELD - 1n): bigint {
    let v = 0n;
    for (let i = 0; i < 8; i++) {
      v = (v << 32n) | BigInt(this.int(0, 0xffff_ffff));
    }
    return v % (max + 1n);
  }

  public nonZeroField(): bigint {
    const v = this.bigU256(SNARK_SCALAR_FIELD - 2n);
    return v + 1n;
  }
}

function expectPoolError(fn: () => unknown, label: string): void {
  let threw = false;
  try {
    fn();
  } catch (e) {
    threw = true;
    expect(e, `${label}: expected ExternalPoolError`).toBeInstanceOf(ExternalPoolError);
  }
  expect(threw, `${label}: expected throw`).toBe(true);
}

describe(`@ghostpay/external-pools-privacypools 10,000-case deterministic fuzz suite (seed=${String(FUZZ_SEED)})`, () => {
  it(`abi boundary: ${String(FUZZ_CASES_PER_SUITE)} seeded valid/hostile cases`, () => {
    const rng = new Rng(FUZZ_SEED ^ 0x1111);
    let cases = 0;

    // 1,000 valid RelayData + calldata selector round-trips
    for (let i = 0; i < 1_000; i++) {
      const rec = rng.nonZeroAddress();
      const feeRec = rng.nonZeroAddress();
      const bps = BigInt(rng.int(0, 10_000));
      const encoded = encodeRelayData(rec, feeRec, bps);
      const decoded = decodeRelayData(encoded);
      expect(decoded.recipient.toLowerCase()).toBe(rec.toLowerCase());
      expect(decoded.feeRecipient.toLowerCase()).toBe(feeRec.toLowerCase());
      expect(decoded.relayFeeBPS).toBe(bps);

      const mode = i % 4;
      if (mode === 0) {
        const pre = rng.nonZeroField();
        const cd = encodeFunctionData({ abi: entrypointAbi, functionName: 'deposit', args: [pre] });
        expect(decodeCalldataWithSelector(entrypointAbi, 'deposit', cd)).toEqual([pre]);
      } else if (mode === 1) {
        const asset = rng.nonZeroAddress();
        const val = rng.bigU256(10n ** 24n) + 1n;
        const pre = rng.nonZeroField();
        const cd = encodeFunctionData({ abi: entrypointAbi, functionName: 'deposit', args: [asset, val, pre] });
        const args = decodeCalldataWithSelector(entrypointAbi, 'deposit', cd);
        expect(String(args[0]).toLowerCase()).toBe(asset.toLowerCase());
        expect(args[1]).toBe(val);
        expect(args[2]).toBe(pre);
      } else if (mode === 2) {
        const spender = rng.nonZeroAddress();
        const val = rng.bigU256();
        const cd = encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [spender, val] });
        const args = decodeCalldataWithSelector(erc20Abi, 'approve', cd);
        expect(String(args[0]).toLowerCase()).toBe(spender.toLowerCase());
        expect(args[1]).toBe(val);
      } else {
        const p = {
          pA: [rng.bigU256(BN254_BASE_FIELD - 1n), rng.bigU256(BN254_BASE_FIELD - 1n)] as const,
          pB: [
            [rng.bigU256(BN254_BASE_FIELD - 1n), rng.bigU256(BN254_BASE_FIELD - 1n)],
            [rng.bigU256(BN254_BASE_FIELD - 1n), rng.bigU256(BN254_BASE_FIELD - 1n)],
          ] as const,
          pC: [rng.bigU256(BN254_BASE_FIELD - 1n), rng.bigU256(BN254_BASE_FIELD - 1n)] as const,
          pubSignals: [rng.bigU256(), rng.bigU256(), rng.bigU256(), rng.bigU256()] as const,
        };
        const cd = encodeFunctionData({ abi: poolAbi, functionName: 'ragequit', args: [p] });
        const args = decodeCalldataWithSelector(poolAbi, 'ragequit', cd);
        expect(args).toHaveLength(1);
      }
      cases += 1;
    }

    // 1,000 hostile ABI mutations
    for (let i = 0; i < 1_000; i++) {
      const rec = rng.nonZeroAddress();
      const feeRec = rng.nonZeroAddress();
      const bps = BigInt(rng.int(0, 10_000));
      const validRelay = encodeRelayData(rec, feeRec, bps);
      const kind = i % 8;
      if (kind === 0) {
        expectPoolError(() => encodeRelayData(ZERO_ADDRESS, feeRec, bps), `abi:${String(i)}`);
      } else if (kind === 1) {
        expectPoolError(() => encodeRelayData(rec, '0x1234', bps), `abi:${String(i)}`);
      } else if (kind === 2) {
        const badBps = rng.int(0, 1) === 0 ? -BigInt(rng.int(1, 100)) : 10_001n + BigInt(rng.int(0, 10_000));
        expectPoolError(() => encodeRelayData(rec, feeRec, badBps), `abi:${String(i)}`);
      } else if (kind === 3) {
        const truncLen = rng.int(0, validRelay.length - 1);
        expectPoolError(() => decodeRelayData(validRelay.slice(0, truncLen)), `abi:${String(i)}`);
      } else if (kind === 4) {
        expectPoolError(() => decodeRelayData(`${validRelay}${rng.hex(rng.int(1, 32)).slice(2)}`), `abi:${String(i)}`);
      } else if (kind === 5) {
        const slotOffset = rng.int(0, 1) === 0 ? 2 : 66;
        const dirty = `${validRelay.slice(0, slotOffset)}ff${validRelay.slice(slotOffset + 2)}`;
        expectPoolError(() => decodeRelayData(dirty), `abi:${String(i)}`);
      } else if (kind === 6) {
        const zeroPayload = encodeAbiParameters(relayDataParams, [
          rng.int(0, 1) === 0 ? ZERO_ADDRESS : rec,
          rng.int(0, 1) === 0 ? feeRec : ZERO_ADDRESS,
          ZERO_ADDRESS === rec ? bps : 10_001n,
        ]);
        expectPoolError(() => decodeRelayData(zeroPayload), `abi:${String(i)}`);
      } else {
        const approveCd = encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [rec, 42n] });
        const mutateMode = rng.int(0, 2);
        if (mutateMode === 0) {
          expectPoolError(() => decodeCalldataWithSelector(erc20Abi, 'allowance', approveCd), `abi:${String(i)}`);
        } else if (mutateMode === 1) {
          expectPoolError(() => decodeCalldataWithSelector(erc20Abi, 'approve', `${approveCd}00`), `abi:${String(i)}`);
        } else {
          const badSel = `0x${rng.hex(4).slice(2)}${approveCd.slice(10)}`;
          if (badSel.slice(0, 10).toLowerCase() !== approveCd.slice(0, 10).toLowerCase()) {
            expectPoolError(() => decodeCalldataWithSelector(erc20Abi, 'approve', badSel), `abi:${String(i)}`);
          } else {
            expectPoolError(() => decodeCalldataWithSelector(erc20Abi, 'approve', '0x1234'), `abi:${String(i)}`);
          }
        }
      }
      cases += 1;
    }

    expect(cases).toBe(FUZZ_CASES_PER_SUITE);
  });

  it(`derive + sdk-crypto bounds + formatProof: ${String(FUZZ_CASES_PER_SUITE)} seeded valid/hostile cases`, async () => {
    const rng = new Rng(FUZZ_SEED ^ 0x2222);
    let cases = 0;
    const baseSeed = makeSeed(rng.int(1, 250));
    const baseHex = withEntropy(baseSeed, (e) => Buffer.from(e).toString('hex'));

    // 700 derive cases (sync, async, domain separation, thenable rejection, tampered fill)
    for (let i = 0; i < 700; i++) {
      if (i % 5 === 0) {
        const seed = makeSeed(rng.int(1, 250));
        let lent: Uint8Array | undefined;
        const hex = withEntropy(seed, (e) => {
          lent = e;
          Object.defineProperty(e, 'fill', { value: () => e });
          return Buffer.from(e).toString('hex');
        });
        expect(hex).toMatch(/^[0-9a-f]{32}$/);
        expect(lent).toEqual(new Uint8Array(16));
      } else if (i % 5 === 1) {
        const customInfo = `${PP_HKDF_INFO}/fuzz/${String(i)}`;
        const other = withEntropy(baseSeed, (e) => Buffer.from(e).toString('hex'), customInfo);
        expect(other).not.toBe(baseHex);
      } else if (i % 5 === 2) {
        let lent: Uint8Array | undefined;
        expectPoolError(
          () =>
            withEntropy(baseSeed, (e) => {
              lent = e;
              return Promise.resolve('race');
            }),
          `derive:${String(i)}`,
        );
        expect(lent).toEqual(new Uint8Array(16));
      } else if (i % 5 === 3) {
        let lent: Uint8Array | undefined;
        const out = await withEntropyAsync(baseSeed, async (e) => {
          lent = e;
          await Promise.resolve();
          expect(e.some((b) => b !== 0)).toBe(true);
          return e[0]!;
        });
        expect(out).toBeGreaterThanOrEqual(0);
        expect(lent).toEqual(new Uint8Array(16));
      } else {
        const badInfo = rng.int(0, 1) === 0 ? '' : (123 as unknown as string);
        expectPoolError(() => withEntropy(baseSeed, () => 1, badInfo), `derive:${String(i)}`);
      }
      cases += 1;
    }

    // 700 treeDepth + poseidon1 scalar bound cases
    for (let i = 0; i < 700; i++) {
      if (i % 2 === 0) {
        const pow = rng.int(0, 32);
        const n = pow === 32 ? 2 ** 32 : Math.min(2 ** 32, Math.max(1, (1 << pow) - rng.int(0, 3)));
        const d = treeDepth(n);
        expect(d).toBeGreaterThanOrEqual(0n);
        expect(d).toBeLessThanOrEqual(32n);
        const p = poseidon1(rng.bigU256());
        expect(p).toBeGreaterThanOrEqual(0n);
        expect(p).toBeLessThan(SNARK_SCALAR_FIELD);
      } else {
        const badN = rng.pick([0, -1, -rng.int(2, 1000), 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 32 + 1]);
        expectPoolError(() => treeDepth(badN), `depth:${String(i)}`);
        const badX = rng.int(0, 1) === 0 ? -(rng.bigU256(1_000_000n) + 1n) : SNARK_SCALAR_FIELD + rng.bigU256(1_000_000n);
        expectPoolError(() => poseidon1(badX), `poseidon:${String(i)}`);
      }
      cases += 1;
    }

    // 600 formatProof valid/hostile cases
    for (let i = 0; i < 600; i++) {
      const nSignals: 4 | 8 = i % 2 === 0 ? 4 : 8;
      const validBundle: ProofBundle = {
        proof: {
          pi_a: [rng.bigU256(BN254_BASE_FIELD - 1n).toString(), rng.bigU256(BN254_BASE_FIELD - 1n).toString(), '1'],
          pi_b: [
            [rng.bigU256(BN254_BASE_FIELD - 1n).toString(), rng.bigU256(BN254_BASE_FIELD - 1n).toString()],
            [rng.bigU256(BN254_BASE_FIELD - 1n).toString(), rng.bigU256(BN254_BASE_FIELD - 1n).toString()],
          ],
          pi_c: [rng.bigU256(BN254_BASE_FIELD - 1n).toString(), rng.bigU256(BN254_BASE_FIELD - 1n).toString(), '1'],
        },
        publicSignals: Array.from({ length: nSignals }, () => rng.bigU256().toString()),
      };
      if (i < 300) {
        const formatted = formatProof(validBundle, nSignals);
        expect(formatted.pubSignals).toHaveLength(nSignals);
        expect(formatted.pB[0][0]).toBe(BigInt(validBundle.proof.pi_b[0]![1]!));
        expect(formatted.pB[0][1]).toBe(BigInt(validBundle.proof.pi_b[0]![0]!));
      } else {
        const mode = i % 6;
        if (mode === 0) {
          const s = [...validBundle.publicSignals];
          s[0] = (SNARK_SCALAR_FIELD + BigInt(rng.int(0, 1000))).toString();
          expectPoolError(() => formatProof({ ...validBundle, publicSignals: s }, nSignals), `fp:${String(i)}`);
        } else if (mode === 1) {
          const a = [...validBundle.proof.pi_a];
          a[0] = (BN254_BASE_FIELD + BigInt(rng.int(0, 1000))).toString();
          expectPoolError(() => formatProof({ ...validBundle, proof: { ...validBundle.proof, pi_a: a } }, nSignals), `fp:${String(i)}`);
        } else if (mode === 2) {
          const holeIdx = rng.int(0, nSignals - 1);
          const sparse = new Array<string>(nSignals);
          for (let k = 0; k < nSignals; k++) if (k !== holeIdx) sparse[k] = validBundle.publicSignals[k]!;
          expectPoolError(() => formatProof({ ...validBundle, publicSignals: sparse }, nSignals), `fp:${String(i)}`);
        } else if (mode === 3) {
          const leadingZero = [...validBundle.publicSignals];
          leadingZero[0] = `0${String(rng.int(1, 9))}`;
          expectPoolError(() => formatProof({ ...validBundle, publicSignals: leadingZero }, nSignals), `fp:${String(i)}`);
        } else if (mode === 4) {
          expectPoolError(
            () => formatProof({ ...validBundle, proof: { ...validBundle.proof, pi_b: ['12' as unknown as string[], ['1', '2']] } }, nSignals),
            `fp:${String(i)}`,
          );
        } else {
          expectPoolError(
            () => formatProof({ ...validBundle, publicSignals: validBundle.publicSignals.slice(0, -1) }, nSignals),
            `fp:${String(i)}`,
          );
        }
      }
      cases += 1;
    }

    expect(cases).toBe(FUZZ_CASES_PER_SUITE);
  });

  it(`relayer boundary: ${String(FUZZ_CASES_PER_SUITE)} seeded valid/hostile cases`, async () => {
    const rng = new Rng(FUZZ_SEED ^ 0x3333);
    let cases = 0;

    // 1,000 valid parseDetails / parseQuote / parseResult + RelayerClient URL/body checks
    for (let i = 0; i < 1_000; i++) {
      const fee = BigInt(rng.int(0, 10_000));
      const baseFee = BigInt(rng.int(0, Number(fee)));
      const feeReceiver = rng.nonZeroAddress();
      const asset = rng.nonZeroAddress();
      const chainId = rng.pick([31337, 11155111, 84532]);
      const minW = rng.bigU256(10n ** 18n);
      const det = parseDetails({
        feeBPS: i % 2 === 0 ? fee.toString() : Number(fee),
        feeReceiverAddress: feeReceiver,
        chainId,
        assetAddress: asset,
        minWithdrawAmount: minW.toString(),
        maxGasPrice: i % 3 === 0 ? null : rng.bigU256(10n ** 12n).toString(),
      });
      expect(det.feeBPS).toBe(fee);
      expect(det.chainId).toBe(chainId);

      const q = parseQuote({
        baseFeeBPS: baseFee.toString(),
        feeBPS: fee.toString(),
        gasPrice: rng.bigU256(10n ** 12n).toString(),
        detail: { tier: i, flags: [true, false, null, 'ok'] },
        feeCommitment: {
          expiration: rng.int(1, 2_000_000_000_000),
          withdrawalData: encodeRelayData(rng.nonZeroAddress(), feeReceiver, fee),
          asset,
          signedRelayerCommitment: rng.hex(65),
          extraGas: false,
          amount: rng.bigU256(MAX_UINT256).toString(),
        },
      });
      expect(q.feeBPS).toBe(fee);

      const res = parseResult({
        success: i % 2 === 0,
        timestamp: rng.int(0, 2_000_000_000_000),
        requestId: `req-${String(i)}`,
        txHash: rng.hex(32),
        txSwap: rng.hex(rng.int(1, 16)),
        error: i % 2 === 0 ? 'ok' : 'err'.repeat(rng.int(1, 80)),
      });
      expect(res.error === undefined || res.error.length <= 200).toBe(true);
      cases += 1;
    }

    // 1,000 hostile relayer cases
    for (let i = 0; i < 1_000; i++) {
      const a = rng.nonZeroAddress();
      const mode = i % 14;
      if (mode === 0) {
        expectPoolError(() => parseDetails({ feeBPS: (10_001 + rng.int(0, 50_000)).toString(), feeReceiverAddress: a }), `rel:${String(i)}`);
      } else if (mode === 1) {
        expectPoolError(() => parseDetails({ feeBPS: -rng.int(1, 100), feeReceiverAddress: a }), `rel:${String(i)}`);
      } else if (mode === 2) {
        expectPoolError(() => parseDetails({ feeBPS: '01', feeReceiverAddress: a }), `rel:${String(i)}`);
      } else if (mode === 3) {
        expectPoolError(() => parseDetails({ feeBPS: '1', feeReceiverAddress: ZERO_ADDRESS }), `rel:${String(i)}`);
      } else if (mode === 4) {
        expectPoolError(() => parseDetails({ feeBPS: '1', feeReceiverAddress: a, chainId: rng.pick([0, -1, 1.5, Number.NaN]) }), `rel:${String(i)}`);
      } else if (mode === 5) {
        expectPoolError(() => parseDetails({ feeBPS: '1', feeReceiverAddress: a, minWithdrawAmount: (MAX_UINT256 + 1n).toString() }), `rel:${String(i)}`);
      } else if (mode === 6) {
        const protoObj = JSON.parse(`{"baseFeeBPS":"1","feeBPS":"2","gasPrice":"3","detail":{"nested":{"__proto__":{}}}}`) as unknown;
        expectPoolError(() => parseQuote(protoObj), `rel:${String(i)}`);
      } else if (mode === 7) {
        expectPoolError(
          () => parseQuote({ baseFeeBPS: '1', feeBPS: '2', gasPrice: '3', feeCommitment: { expiration: 1, withdrawalData: '0x', asset: a, signedRelayerCommitment: '0x11', extraGas: false, amount: '1' } }),
          `rel:${String(i)}`,
        );
      } else if (mode === 8) {
        expectPoolError(() => parseResult({ success: true, timestamp: rng.pick([Number.NaN, Number.POSITIVE_INFINITY, -1, 1.5]) }), `rel:${String(i)}`);
      } else if (mode === 9) {
        expectPoolError(() => parseDetails({ get feeBPS() { throw new Error('boom'); }, feeReceiverAddress: a }), `rel:${String(i)}`);
      } else if (mode === 10) {
        expectPoolError(() => parseDetails(new Date()), `rel:${String(i)}`);
      } else if (mode === 11) {
        const badUrl = rng.pick(['http://evil.example', 'ftp://a.example', 'https://u:p@a.example', 'https://a.example?q=1', 'not-url']);
        expectPoolError(() => new RelayerClient({ transport: stubTransport(() => new Response()).transport, baseUrl: badUrl, allowed: [badUrl], allowCustomRelayer: true }), `rel:${String(i)}`);
      } else if (mode === 12) {
        const st = stubTransport(() => new Response(`{"feeBPS":"1","feeBPS":"99","feeReceiverAddress":"${a}"}`, { status: 200 }));
        const client = new RelayerClient({ transport: st.transport, baseUrl: 'https://a.example', allowed: ['https://a.example'] });
        await expect(client.details(31337, a)).rejects.toMatchObject({ code: 'RELAYER_SCHEMA_DRIFT' });
      } else {
        const st = stubTransport(() => new Response('{}', { status: 200 }));
        const client = new RelayerClient({ transport: st.transport, baseUrl: 'https://a.example', allowed: ['https://a.example'] });
        await expect(client.details(31337, `${a}&x=1` as Address)).rejects.toMatchObject({ code: 'INVALID_INPUT' });
      }
      cases += 1;
    }

    expect(cases).toBe(FUZZ_CASES_PER_SUITE);
  });

  it(`state boundary: ${String(FUZZ_CASES_PER_SUITE)} seeded valid/hostile cases`, () => {
    const rng = new Rng(FUZZ_SEED ^ 0x4444);
    let cases = 0;

    // 1,000 valid ProofCache encode/decode round-trips
    for (let i = 0; i < 1_000; i++) {
      const sCount = rng.int(0, 6);
      const aCount = rng.int(0, 6);
      const stateLeaves = Array.from({ length: sCount }, (_, idx) =>
        idx === 0 && i % 10 === 0 ? SNARK_SCALAR_FIELD - 1n : idx === 1 && i % 10 === 1 ? 0n : rng.bigU256(),
      );
      const aspLeaves = Array.from({ length: aCount }, (_, idx) =>
        idx === 0 && i % 10 === 2 ? SNARK_SCALAR_FIELD - 1n : rng.bigU256(),
      );
      const encoded = encodeProofCache({ stateLeaves, aspLeaves });
      const decoded = decodeProofCache(encoded);
      expect(decoded).toEqual({ stateLeaves, aspLeaves });
      cases += 1;
    }

    // 1,000 hostile ProofCache inputs
    for (let i = 0; i < 1_000; i++) {
      const mode = i % 10;
      if (mode === 0) {
        const txt = `{"v":1,"s":["1"],"s":["2"],"a":[]}`;
        expectPoolError(() => decodeProofCache(new TextEncoder().encode(txt)), `st:${String(i)}`);
      } else if (mode === 1) {
        const protoKey = rng.pick(['__proto__', 'constructor', 'prototype', '\\u005f\\u005fproto\\u005f\\u005f']);
        const txt = `{"v":1,"s":[],"a":[],"${protoKey}":{}}`;
        expectPoolError(() => decodeProofCache(new TextEncoder().encode(txt)), `st:${String(i)}`);
      } else if (mode === 2) {
        const over = (SNARK_SCALAR_FIELD + BigInt(rng.int(0, 10_000))).toString();
        expectPoolError(() => decodeProofCache(new TextEncoder().encode(`{"v":1,"s":["${over}"],"a":[]}`)), `st:${String(i)}`);
      } else if (mode === 3) {
        const leadZero = `0${String(rng.int(1, 999))}`;
        expectPoolError(() => decodeProofCache(new TextEncoder().encode(`{"v":1,"s":[],"a":["${leadZero}"]}`)), `st:${String(i)}`);
      } else if (mode === 4) {
        expectPoolError(() => decodeProofCache(new TextEncoder().encode(`{"v":1,"s":[],"a":["-${String(rng.int(1, 999))}"]}`)), `st:${String(i)}`);
      } else if (mode === 5) {
        expectPoolError(() => decodeProofCache(new TextEncoder().encode(`{"v":1,"s":[],"a":[],"extra":${String(i)}}`)), `st:${String(i)}`);
      } else if (mode === 6) {
        expectPoolError(() => decodeProofCache(new Uint8Array([0xff, 0xfe, rng.int(0, 255)])), `st:${String(i)}`);
      } else if (mode === 7) {
        const sab = new SharedArrayBuffer(16);
        const view = new Uint8Array(sab).fill(0x7b);
        expectPoolError(() => decodeProofCache(view), `st:${String(i)}`);
      } else if (mode === 8) {
        const holeIdx = rng.int(0, 1);
        const sparse = new Array<bigint>(2);
        sparse[holeIdx === 0 ? 1 : 0] = 1n;
        expectPoolError(() => encodeProofCache({ stateLeaves: sparse, aspLeaves: [1n] }), `st:${String(i)}`);
      } else {
        const badVal = rng.int(0, 1) === 0 ? -1n : SNARK_SCALAR_FIELD + BigInt(rng.int(0, 50));
        expectPoolError(() => encodeProofCache({ stateLeaves: [badVal], aspLeaves: [1n] }), `st:${String(i)}`);
      }
      cases += 1;
    }

    expect(cases).toBe(FUZZ_CASES_PER_SUITE);
  });

  it(`adapter boundary: ${String(FUZZ_CASES_PER_SUITE)} seeded valid/hostile cases (notes, validation, dormancy, zero egress)`, async () => {
    const rng = new Rng(FUZZ_SEED ^ 0x5555);
    let cases = 0;

    // 800 valid PpNoteData encode/decode round-trips
    for (let i = 0; i < 800; i++) {
      const noteData: PpNoteData = {
        v: 1,
        entrypoint: rng.nonZeroAddress(),
        pool: rng.nonZeroAddress(),
        scope: rng.nonZeroField(),
        label: rng.nonZeroField(),
        value: rng.nonZeroField(),
        nullifier: rng.nonZeroField(),
        secret: rng.nonZeroField(),
        commitment: rng.nonZeroField(),
        nullifierHash: rng.nonZeroField(),
        index: rng.int(0, 1_000_000),
        newNullifier: rng.nonZeroField(),
        newSecret: rng.nonZeroField(),
      };
      const decoded = decodeNoteData(encodeNoteData(noteData));
      expect(decoded.v).toBe(1);
      expect(decoded.entrypoint.toLowerCase()).toBe(noteData.entrypoint.toLowerCase());
      expect(decoded.pool.toLowerCase()).toBe(noteData.pool.toLowerCase());
      expect(decoded.scope).toBe(noteData.scope);
      expect(decoded.label).toBe(noteData.label);
      expect(decoded.value).toBe(noteData.value);
      expect(decoded.nullifier).toBe(noteData.nullifier);
      expect(decoded.secret).toBe(noteData.secret);
      expect(decoded.commitment).toBe(noteData.commitment);
      expect(decoded.nullifierHash).toBe(noteData.nullifierHash);
      expect(decoded.index).toBe(noteData.index);
      expect(decoded.newNullifier).toBe(noteData.newNullifier);
      expect(decoded.newSecret).toBe(noteData.newSecret);
      cases += 1;
    }

    const baseNoteData: PpNoteData = {
      v: 1,
      entrypoint: ENTRYPOINT,
      pool: POOL,
      scope: 111n,
      label: 77n,
      value: 990_000n,
      nullifier: 123n,
      secret: 456n,
      commitment: 789n,
      nullifierHash: 321n,
      index: 0,
      newNullifier: 654n,
      newSecret: 987n,
    };
    const baseJson = new TextDecoder().decode(encodeNoteData(baseNoteData));

    // 800 hostile note serialization cases
    for (let i = 0; i < 800; i++) {
      const mode = i % 10;
      if (mode === 0) {
        const dup = baseJson.replace('"v":1', '"v":1,"v":1');
        expectPoolError(() => decodeNoteData(new TextEncoder().encode(dup)), `note:${String(i)}`);
      } else if (mode === 1) {
        const key = rng.pick(['__proto__', 'constructor', 'prototype', '\\u005f\\u005fproto\\u005f\\u005f']);
        const inj = baseJson.replace('"v":1', `"v":1,"${key}":{"polluted":1}`);
        expectPoolError(() => decodeNoteData(new TextEncoder().encode(inj)), `note:${String(i)}`);
      } else if (mode === 2) {
        const extra = baseJson.replace('"v":1', `"v":1,"extra_${String(i)}":1`);
        expectPoolError(() => decodeNoteData(new TextEncoder().encode(extra)), `note:${String(i)}`);
      } else if (mode === 3) {
        const badB = rng.pick(['""', '"-1"', '"0x10"', '"01"', `"${(SNARK_SCALAR_FIELD + BigInt(rng.int(0, 99))).toString()}"`]);
        const mut = baseJson.replace(`"$b":"${baseNoteData.value.toString()}"`, `"$b":${badB}`);
        expectPoolError(() => decodeNoteData(new TextEncoder().encode(mut)), `note:${String(i)}`);
      } else if (mode === 4) {
        const mut = baseJson.replace(POOL, rng.int(0, 1) === 0 ? ZERO_ADDRESS : 'bad-addr');
        expectPoolError(() => decodeNoteData(new TextEncoder().encode(mut)), `note:${String(i)}`);
      } else if (mode === 5) {
        const badIdx = rng.pick(['-1', '1.5', 'null', '"0"', String(Number.MAX_SAFE_INTEGER + 1)]);
        const mut = baseJson.replace('"index":0', `"index":${badIdx}`);
        expectPoolError(() => decodeNoteData(new TextEncoder().encode(mut)), `note:${String(i)}`);
      } else if (mode === 6) {
        expectPoolError(() => decodeNoteData(new Uint8Array([0xfe, 0xff, rng.int(0, 255)])), `note:${String(i)}`);
      } else if (mode === 7) {
        const sab = new SharedArrayBuffer(16);
        expectPoolError(() => decodeNoteData(new Uint8Array(sab).fill(0x7b)), `note:${String(i)}`);
      } else if (mode === 8) {
        const badVal = rng.int(0, 1) === 0 ? -1n : SNARK_SCALAR_FIELD + BigInt(rng.int(0, 50));
        expectPoolError(() => encodeNoteData({ ...baseNoteData, value: badVal }), `note:${String(i)}`);
      } else {
        expectPoolError(() => encodeNoteData({ ...baseNoteData, pool: ZERO_ADDRESS }), `note:${String(i)}`);
      }
      cases += 1;
    }

    // 400 adapter boundary, dormancy (`unverified` refusal), chain guard, and zero-egress cases
    const r = rig();
    const validNote = await r.enter();
    const validExitQ = await r.adapter.quoteExit(validNote, { destination: D1 });
    const unverifiedManifest = parseManifest({
      schema: 1,
      retrieved: '2026-10-21',
      entries: [
        {
          route: 'privacy-pools',
          chainId: 31337,
          status: 'unverified',
          contracts: { entrypoint: ENTRYPOINT, 'pool:native': POOL },
          codeHashes: { entrypoint: keccak256(ENTRY_CODE), 'pool:native': keccak256(POOL_CODE) },
          artifactSha256: DIGESTS,
          relayers: ['http://127.0.0.1:3000'],
          sources: ['test'],
        },
        {
          route: 'privacy-pools',
          chainId: 11155111,
          status: 'unverified',
          contracts: {},
          codeHashes: {},
          artifactSha256: DIGESTS,
          sources: ['test'],
        },
      ],
    });
    const dormantRig = rig({ manifest: unverifiedManifest });
    expect((await dormantRig.adapter.health()).lifecycle).toBe('unknown');

    // Verify EP-GEN-2: no global network egress in adapter execution
    const origFetch = globalThis.fetch;
    const poisonFetch = (): never => {
      throw new Error('EP-GEN-2 global fetch must never be called');
    };
    globalThis.fetch = poisonFetch;
    try {
      for (let i = 0; i < 400; i++) {
        const mode = i % 8;
        if (mode === 0) {
          const badChain = rng.pick([1, 10, 137, 8453, 42161, 0, -1, 1.5, Number.NaN]);
          await expect(r.adapter.quoteEntry({ ...r.req, chainId: badChain })).rejects.toMatchObject({ code: 'CHAIN_NOT_ALLOWED' });
        } else if (mode === 1) {
          await expect(dormantRig.adapter.quoteEntry(dormantRig.req)).rejects.toMatchObject({ code: 'POOL_NOT_ACTIVE' });
        } else if (mode === 2) {
          const badAmt = rng.int(0, 1) === 0 ? -BigInt(rng.int(0, 100)) : SNARK_SCALAR_FIELD + BigInt(rng.int(0, 100));
          await expect(r.adapter.quoteEntry({ ...r.req, amount: badAmt })).rejects.toMatchObject({ code: 'INVALID_INPUT' });
        } else if (mode === 3) {
          const badDest = rng.int(0, 1) === 0 ? ZERO_ADDRESS : ('0x123' as Address);
          await expect(r.adapter.quoteExit(validNote, { destination: badDest })).rejects.toMatchObject({ code: 'INVALID_INPUT' });
        } else if (mode === 4) {
          const badMaxBps = rng.pick([-1, 10_001, 1.5, Number.NaN]);
          await expect(r.adapter.quoteExit(validNote, { destination: D1, maxFeeBps: badMaxBps })).rejects.toMatchObject({ code: 'INVALID_INPUT' });
        } else if (mode === 5) {
          const badNote: PoolNote =
            i % 2 === 0
              ? { ...validNote, state: 'pending' }
              : { ...validNote, depositedAmount: validNote.depositedAmount + 1n };
          await expect(r.adapter.quoteExit(badNote, { destination: D1 })).rejects.toBeInstanceOf(ExternalPoolError);
        } else if (mode === 6) {
          await expect(
            r.adapter.executeExit(validNote, { ...validExitQ, feeBps: 101 }, r.transport),
          ).rejects.toMatchObject({ code: 'FEE_TOO_HIGH' });
        } else {
          await expect(
            r.adapter.executeExit(
              validNote,
              { ...validExitQ, adapterData: { ...validExitQ.adapterData, withdrawalData: `${validExitQ.adapterData['withdrawalData']}00` } },
              r.transport,
            ),
          ).rejects.toMatchObject({ code: 'RELAYER_SCHEMA_DRIFT' });
        }
        cases += 1;
      }
    } finally {
      globalThis.fetch = origFetch;
    }

    expect(cases).toBe(FUZZ_CASES_PER_SUITE);
    void PoolEnv;
    void TOKEN;
    void TOKEN_POOL;
    void TOKEN_POOL_CODE;
    void FEE_RECEIVER;
    void NATIVE_ASSET;
    void S1;
    void (null as unknown as ChainReader);
  });
});
