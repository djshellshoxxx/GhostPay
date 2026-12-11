import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  FEE_SCHEDULE,
  MAX_ROUTER_GROSS,
  assertPreviewMatchesCalldata,
  buildPaymentTx,
  decodePaymentCalldata,
  findChain,
  grossForNet,
  routerFee,
  routerNet,
  routerSplit,
  validateManifest,
  type Address,
  type BuildPaymentInput,
  type ChainConfig,
  type Hex,
} from '@ghostpay/chain-adapters';
import { privateKeyToAccount } from 'viem/accounts';
import { getAddress, hexToBytes } from 'viem/utils';
import { describe, expect, it } from 'vitest';
import { ABS_MIN_PART_BASE, assertPlanInvariants, feeDelta, pickBufferPart, splitPart } from './fees.js';
import { assertDistinctPartKeys, planSplit, reviewPlan, type PlanOptions } from './split.js';
import { seeded } from './rng.testutil.js';

const CHAIN_ID = 84532;
const BASE_SEPOLIA = findChain(CHAIN_ID) as ChainConfig;
const TOKEN = getAddress('0x036CbD53842c5426634e7929541eC2318f3dCF7e');
const ROUTER_ADDR = getAddress('0x0000000000000000000000000000000000000b22');
const ANNOUNCER_ADDR = getAddress('0x0000000000000000000000000000000000000a11');
const RELAYER_ADDR = getAddress('0x0000000000000000000000000000000000000c33');
const FEE_RECIPIENT = getAddress('0x0000000000000000000000000000000000000d44');

const DEPLOYMENT = validateManifest(
  {
    chainId: CHAIN_ID,
    announcer: ANNOUNCER_ADDR,
    router: ROUTER_ADDR,
    sweepRelayer: RELAYER_ADDR,
    feeRecipient: FEE_RECIPIENT,
    feeBps: 25,
    deployTx: { router: `0x${'1'.repeat(64)}`, sweepRelayer: `0x${'2'.repeat(64)}` },
    solcVersion: '0.8.28+commit.7893614a',
    commit: 'a'.repeat(40),
    bytecodeHashes: { router: `0x${'3'.repeat(64)}`, sweepRelayer: `0x${'4'.repeat(64)}` },
    date: '2026-01-01T00:00:00Z',
  },
  CHAIN_ID,
);

function derivedPartPayment(index: number): {
  stealthAddress: Address;
  ephemeralPublicKey: BuildPaymentInput['payment']['ephemeralPublicKey'];
  viewTag: BuildPaymentInput['payment']['viewTag'];
  ephemeralPubKeyHex: Hex;
} {
  const keyHex: Hex = `0x${(index + 1).toString(16).padStart(64, '0')}`;
  const acct = privateKeyToAccount(keyHex);
  const xHex = acct.publicKey.slice(4, 68);
  const yLast = Number.parseInt(acct.publicKey.slice(130, 132), 16);
  const prefix = (yLast & 1) === 0 ? '02' : '03';
  const compressedHex = `0x${prefix}${xHex}` as Hex;
  return {
    stealthAddress: acct.address,
    ephemeralPublicKey: hexToBytes(compressedHex) as unknown as BuildPaymentInput['payment']['ephemeralPublicKey'],
    viewTag: new Uint8Array([(0x10 + index) & 0xff]),
    ephemeralPubKeyHex: compressedHex,
  };
}

/** Independent integer-only specification of GhostPayRouter.sol fee math. */
function solRouterModel(gross: bigint): { fee: bigint; net: bigint } {
  const fee = (gross * 25n) / 10_000n;
  return { fee, net: gross - fee };
}

describe('differential check against @ghostpay/chain-adapters and GhostPayRouter invariants', () => {
  it('fee constants and dust floor match GhostPayRouter.sol source', () => {
    const routerSrc = readFileSync(
      resolve(import.meta.dirname, '../../contracts/src/GhostPayRouter.sol'),
      'utf8',
    );
    const feeBps = /uint256 public constant FEE_BPS\s*=\s*(\d+);/.exec(routerSrc)?.[1];
    const bps = /uint256 public constant BPS\s*=\s*([\d_]+);/.exec(routerSrc)?.[1]?.replaceAll('_', '');
    const schemeId = /uint256 public constant SCHEME_ID\s*=\s*(\d+);/.exec(routerSrc)?.[1];

    expect(feeBps).toBe(FEE_SCHEDULE.ROUTER_FEE_BPS.toString());
    expect(bps).toBe(FEE_SCHEDULE.BPS.toString());
    expect(schemeId).toBe('1');
    // Smallest gross that yields fee >= 1: ceil(BPS / FEE_BPS) = 400n.
    const dustBoundary = (BigInt(bps!) + BigInt(feeBps!) - 1n) / BigInt(feeBps!);
    expect(ABS_MIN_PART_BASE).toBe(dustBoundary);
    expect(solRouterModel(dustBoundary - 1n).fee).toBe(0n);
    expect(solRouterModel(dustBoundary).fee).toBe(1n);
  });

  it('splitPart matches chain-adapters routerSplit, Solidity fee formula, and calldata preview across boundary values', () => {
    const boundaries = [
      1n,
      398n,
      399n,
      400n,
      401n,
      799n,
      800n,
      801n,
      9_999n,
      10_000n,
      10_001n,
      1_000_000n,
      123_456_789_012_345_678n,
      MAX_ROUTER_GROSS,
    ];
    for (let i = 0; i < boundaries.length; i += 1) {
      const gross = boundaries[i]!;
      const part = splitPart(gross);
      const ca = routerSplit(gross);
      const model = solRouterModel(gross);
      expect(part).toEqual(ca);
      expect(part.fee).toBe(routerFee(gross));
      expect(part.net).toBe(routerNet(gross));
      expect(part.fee).toBe(model.fee);
      expect(part.net).toBe(model.net);
      expect(part.fee + part.net).toBe(gross);

      const p = derivedPartPayment(i);
      const built = buildPaymentTx({
        chain: BASE_SEPOLIA,
        deployment: DEPLOYMENT,
        invoice: { chainId: CHAIN_ID, token: TOKEN.toLowerCase() },
        payment: p,
        grossAmount: gross,
        minNet: part.net,
        deadline: 4_000_000_000n,
        findTokenFn: (_c, a) => ({ chainId: CHAIN_ID, address: a as Address, permit: false }) as never,
      });
      assertPreviewMatchesCalldata(built.preview, built.tx, CHAIN_ID);
      const decoded = decodePaymentCalldata(built.tx, CHAIN_ID);
      expect(decoded.gross).toBe(part.gross);
      expect(decoded.fee).toBe(part.fee);
      expect(decoded.net).toBe(part.net);
    }
  });

  it.each([
    { mode: 'split' as const, invoiceNet: 799n, decimals: 2, minPartBase: 400n, roundMaxBps: 0 },
    { mode: 'split' as const, invoiceNet: 104_370_000n, decimals: 6, minPartBase: 10_000n, roundMaxBps: 100 },
    { mode: 'denom' as const, invoiceNet: 100_000_000n, decimals: 6, minPartBase: 10_000n, roundMaxBps: 100 },
    { mode: 'denom' as const, invoiceNet: 99_990_000n, decimals: 6, minPartBase: 10_000n, roundMaxBps: 500 },
    { mode: 'split' as const, invoiceNet: routerNet(MAX_ROUTER_GROSS - 100_000n), decimals: 18, minPartBase: 10n ** 16n, roundMaxBps: 100 },
  ])('planSplit ($mode, invoiceNet=$invoiceNet) reconciles part-by-part through buildPaymentTx & decodePaymentCalldata', (tc) => {
    for (let s = 0; s < 5; s += 1) {
      const opts: PlanOptions = {
        mode: tc.mode,
        chainId: CHAIN_ID,
        decimals: tc.decimals,
        invoiceNet: tc.invoiceNet,
        kMin: 2,
        kMax: tc.invoiceNet === 799n ? 2 : 5,
        minPartBase: tc.minPartBase,
        gapMinSec: 60,
        gapMaxSec: 120,
        horizonSec: 3600,
        expiresInSec: 86_400,
        roundMaxBps: tc.roundMaxBps,
        random: seeded(2026 + s),
      };
      const plan = planSplit(opts);
      assertPlanInvariants(plan.parts, tc.invoiceNet, plan.snapSlackGross, tc.minPartBase);
      const rev = reviewPlan(plan);
      const bufferIndex = pickBufferPart(plan.parts);

      const keys = plan.parts.map((_, idx) => derivedPartPayment(idx + s * 10));
      assertDistinctPartKeys(
        keys.map((k) => ({ stealthAddress: k.stealthAddress, ephemeralPubKey: k.ephemeralPubKeyHex })),
      );

      let decodedGrossSum = 0n;
      let decodedFeeSum = 0n;
      let decodedNetSum = 0n;

      for (let i = 0; i < plan.parts.length; i += 1) {
        const part = plan.parts[i]!;
        const key = keys[i]!;
        const isNative = s % 2 === 1 && tc.decimals === 18;
        const built = buildPaymentTx({
          chain: BASE_SEPOLIA,
          deployment: DEPLOYMENT,
          invoice: { chainId: CHAIN_ID, token: isNative ? 'native' : TOKEN.toLowerCase() },
          payment: key,
          grossAmount: part.gross,
          minNet: part.net,
          deadline: BigInt(1_700_000_000 + Math.ceil(part.deadlineOffsetMs / 1000)),
          // AB-F3: buffer attaches ONLY to the single buffer part and only on ERC-20.
          ...(i === bufferIndex && !isNative ? { buffer: { bufferWei: 250_000_000_000_000n } } : {}),
          findTokenFn: (_c, a) => ({ chainId: CHAIN_ID, address: a as Address, permit: false }) as never,
        });
        assertPreviewMatchesCalldata(built.preview, built.tx, CHAIN_ID);
        const decoded = decodePaymentCalldata(built.tx, CHAIN_ID);
        expect(decoded.gross).toBe(part.gross);
        expect(decoded.fee).toBe(part.fee);
        expect(decoded.net).toBe(part.net);
        expect(decoded.minNet).toBe(part.net);
        expect(decoded.fee).toBe(routerFee(part.gross));
        expect(decoded.net).toBe(routerNet(part.gross));
        if (i === bufferIndex && !isNative) {
          expect(decoded.method).toBe('payERC20WithBuffer');
          expect(decoded.value).toBe(250_000_000_000_000n);
        } else if (!isNative) {
          expect(decoded.method).toBe('payERC20');
          expect(decoded.value).toBe(0n);
        }
        decodedGrossSum += decoded.gross;
        decodedFeeSum += decoded.fee;
        decodedNetSum += decoded.net;
      }

      expect(decodedGrossSum).toBe(plan.grossTotal);
      expect(decodedFeeSum).toBe(plan.feeTotal);
      expect(decodedNetSum).toBe(plan.netTotal);
      expect(decodedNetSum).toBeGreaterThanOrEqual(tc.invoiceNet);
      expect(decodedGrossSum).toBe(grossForNet(tc.invoiceNet) + plan.snapSlackGross);
      expect(rev.feeDeltaBase).toBe(feeDelta(decodedGrossSum, decodedFeeSum));
      expect(rev.feeDeltaBase).toBe(routerFee(decodedGrossSum) - decodedFeeSum);
      expect(rev.feeDeltaBase).toBeGreaterThanOrEqual(0n);
      expect(rev.feeDeltaBase).toBeLessThanOrEqual(BigInt(plan.parts.length - 1));
    }
  });
});
