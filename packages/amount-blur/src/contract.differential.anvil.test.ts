import type { ChildProcess } from 'node:child_process';
import { routerSplit } from '@ghostpay/chain-adapters';
import { getAddress, type Address, type Hex } from 'viem';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AVAILABLE,
  ERC20_MARKER,
  FEE_RECIPIENT,
  NATIVE_ASSET,
  NATIVE_MARKER,
  PAYER,
  REQUIRE_ANVIL,
  deployEnv,
  deriveEphemeral,
  deriveStealth,
  encodeMetadata,
  erc20Balance,
  latestTimestamp,
  minedRevertReason,
  minedTxCount,
  nativeBalance,
  payErc20Data,
  payNativeData,
  revertReason,
  send,
  startAnvil,
  viewTagFor,
  type Env,
  type SendResult,
} from './anvil.testutil.js';
import { AmountBlurError } from './errors.js';
import { defaultMinPartBase } from './fees.js';
import {
  ORACLE_MAX_GROSS,
  oracleCheckPlan,
  oracleFee,
  oracleNet,
  oracleRemaining,
  type OracleInputs,
} from './financial.oracle.testutil.js';
import { seeded } from './rng.testutil.js';
import { assertDistinctPartKeys, planSplit, remainingAfter, reviewPlan, type PlanOptions } from './split.js';
import type { SplitPlan } from './types.js';

// Contract-level differential (GP-AMTSHAPE-FINAL, DEVIATIONS item 9): amount-blur plans executed on the COMPILED
// GhostPayRouter on a local anvil, compared against the independent oracle (financial.oracle.testutil.ts).
// Skips when anvil or the forge artifacts are missing, unless REQUIRE_ANVIL=1, which turns that into a failure.
// AMTSHAPE_FUZZ=full runs 4x the plans and random grosses; AMTSHAPE_REPORT=1 prints the counts and boundary table.
const FULL = process.env['AMTSHAPE_FUZZ'] === 'full';
const REPORT = FULL || process.env['AMTSHAPE_REPORT'] === '1';
const SCALE = FULL ? 4 : 1;
const N_RANDOM = 150 * SCALE;
const N_PLANS = 48 * SCALE;
const N_INTERRUPT = 12 * SCALE;
const FAR_DEADLINE = 1n << 40n;
const CHAIN_ID = 31337;

const counts = { boundary: 0, random: 0, rejection: 0, boundaryAccepted: 0, plans: 0, planParts: 0, planAttemptsSkipped: 0, native: 0, nativePlanParts: 0, interrupted: 0, expiredParts: 0, txs: 0, allTxs: 0 };
// counts.txs = router payment and rejection transactions only; counts.allTxs (set at the end) also includes deploy, mint, approve and T2 txs.
const table: string[] = [];
const out = (s: string): void => {
  if (REPORT) process.stderr.write(`${s}\n`);
};

/** Bigint with exactly `bits` bits, clamped to the router range, from a seeded byte stream. */
function bigWithBits(r: ReturnType<typeof seeded>, bits: number): bigint {
  const bytes = new Uint8Array(33);
  r.getRandomValues(bytes);
  let v = 0n;
  for (const b of bytes) v = (v << 8n) | BigInt(b);
  v &= (1n << BigInt(bits)) - 1n;
  v |= 1n << BigInt(bits - 1);
  return v > ORACLE_MAX_GROSS ? ORACLE_MAX_GROSS : v;
}
function below(r: ReturnType<typeof seeded>, n: number): number {
  const b = new Uint8Array(4);
  r.getRandomValues(b);
  return ((b[0] as number) * 16_777_216 + (b[1] as number) * 65_536 + (b[2] as number) * 256 + (b[3] as number)) % n;
}

describe('amount-blur plans vs compiled router (anvil differential)', () => {
  it('has anvil and artifacts when REQUIRE_ANVIL=1', () => {
    if (REQUIRE_ANVIL) expect(AVAILABLE, 'REQUIRE_ANVIL=1 but anvil or contracts/out artifacts are missing (run forge build)').toBe(true);
  });

  describe.skipIf(!AVAILABLE)('on anvil', () => {
    let proc: ChildProcess | undefined;
    let env: Env;
    let seq = 0;
    const started = Date.now();

    beforeAll(async () => {
      const a = await startAnvil();
      proc = a.proc;
      env = await deployEnv(a.url);
    }, 60_000);

    afterAll(() => {
      proc?.kill('SIGKILL');
      counts.allTxs = minedTxCount();
      out(`counts ${JSON.stringify(counts)} elapsedMs=${Date.now() - started} mode=${FULL ? 'full' : 'default'}`);
    });

    interface Obs {
      readonly res: SendResult;
      readonly debit: bigint;
      readonly stealthDelta: bigint;
      readonly feeDelta: bigint;
      readonly stealth: Address;
    }

    /** One ERC-20 payment with every per-tx assertion; returns what was observed. */
    async function payErc20(a: {
      dec: 6 | 18;
      gross: bigint;
      label: string;
      expectFee?: bigint;
      expectNet?: bigint;
      deadline?: bigint;
      nextTimestamp?: bigint;
      stealth?: Address;
      eph?: Hex;
    }): Promise<Obs> {
      const token = env.tokens[a.dec];
      const stealth = a.stealth ?? deriveStealth(a.label);
      const eph = a.eph ?? deriveEphemeral(a.label);
      const fee = oracleFee(a.gross);
      const net = oracleNet(a.gross);
      const split = routerSplit(a.gross);
      expect({ fee: split.fee, net: split.net }, `routerSplit ${a.gross}`).toEqual({ fee, net });
      if (a.expectFee !== undefined) expect(a.expectFee, `plan fee ${a.gross}`).toBe(fee);
      if (a.expectNet !== undefined) expect(a.expectNet, `plan net ${a.gross}`).toBe(net);
      const metadata = encodeMetadata(viewTagFor(a.label), ERC20_MARKER, token, net);
      const before = await Promise.all([erc20Balance(env, token, PAYER), erc20Balance(env, token, stealth), erc20Balance(env, token, FEE_RECIPIENT)]);
      const res = await send(env, {
        to: env.router,
        data: payErc20Data(env, { token, stealth, gross: a.gross, minNet: net, deadline: a.deadline ?? FAR_DEADLINE, eph, metadata }),
        forceGas: true,
        ...(a.nextTimestamp === undefined ? {} : { nextTimestamp: a.nextTimestamp }),
      });
      counts.txs += 1;
      expect(res.status, `status gross=${a.gross}`).toBe('success');
      const after = await Promise.all([erc20Balance(env, token, PAYER), erc20Balance(env, token, stealth), erc20Balance(env, token, FEE_RECIPIENT)]);
      const obs: Obs = { res, debit: (before[0]) - (after[0]), stealthDelta: (after[1]) - (before[1]), feeDelta: (after[2]) - (before[2]), stealth };
      expect(obs.debit, `payer debit gross=${a.gross}`).toBe(a.gross);
      expect(obs.stealthDelta, `stealth delta gross=${a.gross}`).toBe(net);
      expect(obs.feeDelta, `fee delta gross=${a.gross}`).toBe(fee);
      expect(res.feeCollected, `FeeCollected gross=${a.gross}`).toEqual(fee === 0n ? [] : [{ asset: getAddress(token), fee }]);
      expect(res.announcements).toHaveLength(1);
      const ann = res.announcements[0];
      expect(ann?.stealth).toBe(stealth);
      expect(ann?.caller).toBe(env.router);
      expect(ann?.ephemeralPubKey).toBe(eph);
      expect(ann?.metadata).toBe(metadata);
      expect(BigInt(`0x${(ann?.metadata ?? '0x').slice(2 + 2 * 25)}`), `announced net gross=${a.gross}`).toBe(net);
      return obs;
    }

    /** One native payment; payer debit is gross plus gas actually used. */
    async function payNative(a: { gross: bigint; label: string; expectFee?: bigint; expectNet?: bigint; deadline?: bigint; nextTimestamp?: bigint; stealth?: Address; eph?: Hex }): Promise<Obs> {
      const stealth = a.stealth ?? deriveStealth(a.label);
      const eph = a.eph ?? deriveEphemeral(a.label);
      const fee = oracleFee(a.gross);
      const net = oracleNet(a.gross);
      expect(routerSplit(a.gross)).toMatchObject({ fee, net });
      if (a.expectFee !== undefined) expect(a.expectFee).toBe(fee);
      if (a.expectNet !== undefined) expect(a.expectNet).toBe(net);
      const metadata = encodeMetadata(viewTagFor(a.label), NATIVE_MARKER, NATIVE_ASSET, net);
      const before = await Promise.all([nativeBalance(env, PAYER), nativeBalance(env, stealth), nativeBalance(env, FEE_RECIPIENT)]);
      const res = await send(env, {
        to: env.router,
        data: payNativeData(env, { stealth, minNet: net, deadline: a.deadline ?? FAR_DEADLINE, eph, metadata }),
        value: a.gross,
        forceGas: true,
        ...(a.nextTimestamp === undefined ? {} : { nextTimestamp: a.nextTimestamp }),
      });
      counts.txs += 1;
      expect(res.status, `native status gross=${a.gross}`).toBe('success');
      const after = await Promise.all([nativeBalance(env, PAYER), nativeBalance(env, stealth), nativeBalance(env, FEE_RECIPIENT)]);
      const obs: Obs = { res, debit: (before[0]) - (after[0]) - res.gasUsed * res.effectiveGasPrice, stealthDelta: (after[1]) - (before[1]), feeDelta: (after[2]) - (before[2]), stealth };
      expect(obs.debit, `native debit (net of gas) gross=${a.gross}`).toBe(a.gross);
      expect(obs.stealthDelta).toBe(net);
      expect(obs.feeDelta).toBe(fee);
      expect(res.feeCollected).toEqual(fee === 0n ? [] : [{ asset: NATIVE_ASSET, fee }]);
      expect(res.announcements).toHaveLength(1);
      expect(res.announcements[0]?.metadata).toBe(metadata);
      expect(res.announcements[0]?.stealth).toBe(stealth);
      return obs;
    }

    const label = (kind: string): string => `${kind}:${(seq += 1)}`;

    it('(a) boundary grosses: on-chain fee/net equal oracle and routerSplit', async () => {
      const boundary = [1n, 2n, 399n, 400n, 401n, 799n, 800n, 801n, 10n ** 6n, 10n ** 18n, 2n ** 128n, ORACLE_MAX_GROSS - 1n, ORACLE_MAX_GROSS];
      for (const gross of boundary) {
        const o = await payErc20({ dec: 18, gross, label: label('boundary') });
        counts.boundary += 1;
        table.push(`| ${gross.toString()} | ${oracleFee(gross)} | ${o.feeDelta} | ${oracleNet(gross)} | ${o.stealthDelta} | ${o.debit} | ${o.res.feeCollected.length === 0 ? 'absent' : o.res.feeCollected[0]?.fee.toString()} |`);
      }
      out('| gross | oracle fee | observed fee | oracle net | observed net | observed debit | FeeCollected |');
      for (const row of table) out(row);
      expect(counts.boundary).toBe(13);
    });

    it('(a) seeded random grosses spread over magnitudes', async () => {
      const r = seeded(0x61a_0001);
      for (let i = 0; i < N_RANDOM; i += 1) {
        const bits = 1 + Math.floor((i * 251) / (N_RANDOM - 1));
        await payErc20({ dec: i % 2 === 0 ? 6 : 18, gross: bigWithBits(r, bits), label: label('random') });
        counts.random += 1;
      }
      expect(counts.random).toBe(N_RANDOM);
    }, 600_000);

    it('(b) rejections revert with the documented error and change no balance', async () => {
      const dec = 6;
      const token = env.tokens[dec];
      const gross = 123_456n;
      const net = oracleNet(gross);
      const eph = deriveEphemeral('rej');
      const stealth = deriveStealth('rej');
      const md = (n: bigint): Hex => encodeMetadata('5a', ERC20_MARKER, token, n);
      const base = { token, stealth, gross, minNet: net, deadline: FAR_DEADLINE, eph, metadata: md(net) };
      const watch = [PAYER, stealth, FEE_RECIPIENT, env.router];
      const snap = async (): Promise<bigint[]> => Promise.all(watch.map((w) => erc20Balance(env, token, w)));

      const reject = async (name: string, expected: string, args: typeof base, gasGross?: bigint): Promise<void> => {
        const data = payErc20Data(env, { ...args, gross: gasGross ?? args.gross });
        const before = await snap();
        expect(await revertReason(env, { to: env.router, data }), `${name} eth_call`).toBe(expected);
        const res = await send(env, { to: env.router, data, forceGas: true });
        expect(res.status, `${name} mined`).toBe('reverted');
        expect(await minedRevertReason(env, res.hash), `${name} mined reason`).toBe(expected);
        expect(res.feeCollected).toEqual([]);
        expect(res.announcements).toEqual([]);
        expect(await snap(), `${name} balances`).toEqual(before);
        counts.rejection += 1;
        counts.txs += 1;
      };

      await reject('zero gross', 'ZeroAmount', { ...base, gross: 0n, minNet: 0n, metadata: md(0n) });
      await reject('gross above max', 'Panic(0x11)', { ...base, gross: ORACLE_MAX_GROSS + 1n, minNet: 0n, metadata: md(0n) });
      await reject('minNet = net + 1', 'SlippageExceeded', { ...base, minNet: net + 1n });
      await reject('stale net(g) - 1', 'InvalidMetadata', { ...base, metadata: md(net - 1n) });
      await reject('stale net(g + 400)', 'InvalidMetadata', { ...base, metadata: md(oracleNet(gross + 400n)) });
      await reject('wrong marker', 'InvalidMetadata', { ...base, metadata: encodeMetadata('5a', NATIVE_MARKER, token, net) });
      await reject('wrong asset', 'InvalidMetadata', { ...base, metadata: encodeMetadata('5a', ERC20_MARKER, env.tokens[18], net) });
      await reject('metadata 56 bytes', 'InvalidMetadata', { ...base, metadata: base.metadata.slice(0, -2) as Hex });
      await reject('ephemeral 32 bytes', 'InvalidEphemeralKey', { ...base, eph: `0x02${'11'.repeat(31)}` });
      await reject('ephemeral 34 bytes', 'InvalidEphemeralKey', { ...base, eph: `0x02${'11'.repeat(33)}` });
      await reject('ephemeral prefix 04', 'InvalidEphemeralKey', { ...base, eph: `0x04${'11'.repeat(32)}` });
      await reject('ephemeral prefix 00', 'InvalidEphemeralKey', { ...base, eph: `0x00${'11'.repeat(32)}` });
      await reject('stealth = fee recipient', 'InvalidStealth', { ...base, stealth: FEE_RECIPIENT });
      await reject('stealth = router', 'InvalidStealth', { ...base, stealth: env.router });
      await reject('stealth = zero', 'InvalidStealth', { ...base, stealth: '0x0000000000000000000000000000000000000000' });

      // Deadline: stale (deadline in the past) reverts Expired.
      const ts = await latestTimestamp(env);
      await reject('deadline = latest - 1', 'Expired', { ...base, deadline: ts - 1n });

      // deadline == block.timestamp passes; deadline == block.timestamp - 1 reverts (both mined at a pinned timestamp).
      const T = ts + 100n;
      const ok = await payErc20({ dec, gross, label: label('deadline-eq'), deadline: T, nextTimestamp: T });
      expect(ok.res.blockTimestamp).toBe(T);
      counts.boundaryAccepted += 1; // an acceptance (counted by payErc20 in txs), not a rejection
      const T2 = T + 100n;
      const before = await snap();
      const data = payErc20Data(env, { ...base, deadline: T2 - 1n });
      const res = await send(env, { to: env.router, data, forceGas: true, nextTimestamp: T2 });
      expect(res.blockTimestamp).toBe(T2);
      expect(res.status).toBe('reverted');
      expect(await minedRevertReason(env, res.hash)).toBe('Expired');
      expect(res.feeCollected).toEqual([]);
      expect(res.announcements).toEqual([]);
      expect(await snap()).toEqual(before);
      // eth_call pre-flight after the pinned block: latest timestamp is now >= T2 > deadline, so it reverts Expired too.
      expect(await latestTimestamp(env)).toBeGreaterThanOrEqual(T2);
      expect(await revertReason(env, { to: env.router, data }), 'pinned T2 eth_call').toBe('Expired');
      counts.rejection += 1;
      counts.txs += 1;

      // Native: zero value, slippage, stale metadata, bad key.
      const nstealth = deriveStealth('rej-native');
      const nnet = oracleNet(gross);
      const nmd = encodeMetadata('5a', NATIVE_MARKER, NATIVE_ASSET, nnet);
      const nreject = async (name: string, expected: string, a: { value: bigint; minNet: bigint; metadata: Hex; eph?: Hex }): Promise<void> => {
        const data = payNativeData(env, { stealth: nstealth, minNet: a.minNet, deadline: FAR_DEADLINE, eph: a.eph ?? eph, metadata: a.metadata });
        const bal = async (): Promise<bigint[]> => Promise.all([nstealth, FEE_RECIPIENT, env.router].map((w) => nativeBalance(env, w)));
        const b0 = await bal();
        const p0 = await nativeBalance(env, PAYER);
        expect(await revertReason(env, { to: env.router, data, value: a.value }), `${name} eth_call`).toBe(expected);
        const r = await send(env, { to: env.router, data, value: a.value, forceGas: true });
        expect(r.status, `${name} mined`).toBe('reverted');
        expect(await minedRevertReason(env, r.hash), `${name} mined reason`).toBe(expected);
        expect(r.feeCollected, `${name} FeeCollected`).toEqual([]);
        expect(r.announcements, `${name} Announcement`).toEqual([]);
        expect(await bal(), `${name} balances`).toEqual(b0);
        // payer pays only gas actually used; no value moved
        expect(p0 - (await nativeBalance(env, PAYER)), `${name} payer debit is gas only`).toBe(r.gasUsed * r.effectiveGasPrice);
        counts.rejection += 1;
        counts.txs += 1;
      };
      await nreject('native zero value', 'ZeroAmount', { value: 0n, minNet: 0n, metadata: encodeMetadata('5a', NATIVE_MARKER, NATIVE_ASSET, 0n) });
      await nreject('native slippage', 'SlippageExceeded', { value: gross, minNet: nnet + 1n, metadata: nmd });
      await nreject('native stale metadata', 'InvalidMetadata', { value: gross, minNet: nnet, metadata: encodeMetadata('5a', NATIVE_MARKER, NATIVE_ASSET, nnet - 1n) });
      await nreject('native bad key', 'InvalidEphemeralKey', { value: gross, minNet: nnet, metadata: nmd, eph: `0x05${'22'.repeat(32)}` });
      expect(counts.rejection).toBe(21);
      expect(counts.boundaryAccepted).toBe(1);
    }, 120_000);

    // Plan generation: seeded planSplit plans over the requested parameter grid.
    interface Case {
      readonly plan: SplitPlan;
      readonly opts: PlanOptions;
      readonly dec: 6 | 18;
      readonly seed: number;
    }
    function buildCases(count: number, seedBase: number): Case[] {
      const r = seeded(seedBase);
      const cases: Case[] = [];
      const roundChoices = [0, 100, 500];
      let attempts = 0;
      while (cases.length < count && attempts < count * 400) {
        const i = cases.length;
        attempts += 1;
        const mode: 'split' | 'denom' = i % 2 === 0 ? 'split' : 'denom';
        const dec: 6 | 18 = Math.floor(i / 2) % 2 === 0 ? 6 : 18;
        const roundMaxBps = roundChoices[Math.floor(i / 4) % 3] as number;
        let kMax = 2 + below(r, 7);
        let invoiceNet: bigint;
        if (i < 4 && mode === 'split') {
          // net 799 is the smallest splittable invoice (minimal gross 801 >= 2 x 400); net 798 has minimal gross 799
          invoiceNet = i === 0 ? 799n : 1_199n;
          kMax = 2;
        } else if (mode === 'split') {
          invoiceNet = bigWithBits(r, i % 6 === 2 ? 100 : 11 + below(r, 90));
        } else {
          const e = Math.max(0, dec - 2) + below(r, 7) + below(r, 6);
          invoiceNet = BigInt(1 + below(r, 9)) * 10n ** BigInt(e);
        }
        const seed = seedBase * 1000 + attempts;
        const opts: PlanOptions = {
          mode,
          chainId: CHAIN_ID,
          decimals: dec,
          invoiceNet,
          kMin: 2,
          kMax,
          minPartBase: mode === 'split' ? 400n : defaultMinPartBase(dec),
          gapMinSec: 1,
          gapMaxSec: 30,
          horizonSec: 3600,
          expiresInSec: 7200,
          roundMaxBps,
          random: seeded(seed),
        };
        try {
          const plan = planSplit(opts);
          expect(oracleCheckPlan(plan, opts as OracleInputs)).toEqual([]);
          cases.push({ plan, opts, dec, seed });
        } catch (e) {
          if (!(e instanceof AmountBlurError)) throw e;
          counts.planAttemptsSkipped += 1;
        }
      }
      return cases;
    }

    function partKeys(c: Case, tag: string): { stealth: Address[]; eph: Hex[] } {
      const stealth = c.plan.parts.map((p) => deriveStealth(`${tag}:${c.seed}:${p.index}`));
      const eph = c.plan.parts.map((p) => deriveEphemeral(`${tag}:${c.seed}:${p.index}`));
      assertDistinctPartKeys(stealth.map((s, i) => ({ stealthAddress: s, ephemeralPubKey: eph[i] as string })));
      return { stealth, eph };
    }

    it('(c) planSplit plans executed on chain match the plan, review figures and oracle', async () => {
      const cases = buildCases(N_PLANS, 0xc0ffee);
      expect(cases).toHaveLength(N_PLANS);
      const tally = new Map<string, number>();
      const ks = new Set<number>();
      let maxNet = 0n;
      let minNet: bigint | undefined;
      expect(() => planSplit({ ...(cases[0] as Case).opts, mode: 'split', invoiceNet: 798n, kMin: 2, kMax: 2, minPartBase: 400n, random: seeded(1) })).toThrow(/too small to split/);
      for (const c of cases) {
        const { plan, opts } = c;
        const keys = partKeys(c, 'plan');
        const base = await latestTimestamp(env);
        let debit = 0n;
        let credits = 0n;
        let feeTotal = 0n;
        for (const p of plan.parts) {
          const o = await payErc20({
            dec: c.dec,
            gross: p.gross,
            label: `plan:${c.seed}:${p.index}`,
            expectFee: p.fee,
            expectNet: p.net,
            deadline: base + BigInt(Math.ceil(p.deadlineOffsetMs / 1000)),
            stealth: keys.stealth[p.index] as Address,
            eph: keys.eph[p.index] as Hex,
          });
          expect(o.feeDelta).toBe(p.fee);
          expect(o.stealthDelta).toBe(p.net);
          debit += o.debit;
          credits += o.stealthDelta;
          feeTotal += o.feeDelta;
          counts.planParts += 1;
        }
        const rev = reviewPlan(plan);
        expect(rev.walletPrompts).toBe(plan.parts.length);
        expect(credits).toBe(plan.netTotal);
        expect(credits).toBeGreaterThanOrEqual(opts.invoiceNet);
        expect(feeTotal).toBe(plan.feeTotal);
        expect(debit).toBe(plan.grossTotal);
        expect({ g: rev.grossTotal, f: rev.feeTotal, n: rev.netTotal }).toEqual({ g: debit, f: feeTotal, n: credits });
        expect(rev.feeDeltaBase).toBe(oracleFee(debit) - feeTotal);
        const overpay = credits - opts.invoiceNet;
        expect(overpay).toBe(plan.overpayNet);
        expect(rev.overpayNet).toBe(overpay);
        expect(overpay).toBeLessThanOrEqual(plan.snapSlackGross + BigInt(plan.parts.length) - 1n);
        expect(oracleCheckPlan(plan, opts as OracleInputs)).toEqual([]);
        counts.plans += 1;
        const key = `${opts.mode}/d${opts.decimals}/bps${opts.roundMaxBps}`;
        tally.set(key, (tally.get(key) ?? 0) + 1);
        ks.add(plan.parts.length);
        if (opts.invoiceNet > maxNet) maxNet = opts.invoiceNet;
        if (minNet === undefined || opts.invoiceNet < minNet) minNet = opts.invoiceNet;
      }
      out(`plan part counts ${JSON.stringify([...ks].sort())} invoiceNet range ${minNet}..${maxNet}`);
      out(`plan categories ${JSON.stringify([...tally.entries()])}`);
      expect(counts.plans).toBe(N_PLANS);
      // every mode x decimals x roundMaxBps combination is exercised
      expect(tally.size).toBe(12);
    }, 600_000);

    it('(d) native payments incl. 399/400 and one plan executed natively', async () => {
      const grosses = [1n, 399n, 400n, 401n, 799n, 800n, 801n, 10n ** 6n, 10n ** 15n + 3n, 10n ** 18n, 5n * 10n ** 18n + 17n, 2n ** 70n + 5n, 10n ** 21n - 1n, 3n * 10n ** 22n + 401n];
      for (const gross of grosses) {
        await payNative({ gross, label: label('native') });
        counts.native += 1;
      }
      const c = buildCases(1, 0xd00d).at(0);
      expect(c).toBeDefined();
      const cs = c as Case;
      const keys = partKeys(cs, 'native-plan');
      const base = await latestTimestamp(env);
      let credits = 0n;
      let fee = 0n;
      let debit = 0n;
      for (const p of cs.plan.parts) {
        const o = await payNative({ gross: p.gross, label: `native-plan:${cs.seed}:${p.index}`, expectFee: p.fee, expectNet: p.net, deadline: base + BigInt(Math.ceil(p.deadlineOffsetMs / 1000)), stealth: keys.stealth[p.index] as Address, eph: keys.eph[p.index] as Hex });
        credits += o.stealthDelta;
        fee += o.feeDelta;
        debit += o.debit;
        counts.nativePlanParts += 1;
      }
      expect({ debit, fee, credits }).toEqual({ debit: cs.plan.grossTotal, fee: cs.plan.feeTotal, credits: cs.plan.netTotal });
      expect(credits).toBeGreaterThanOrEqual(cs.opts.invoiceNet);
      expect(counts.native).toBeGreaterThanOrEqual(12);
    }, 120_000);

    it('(e) interrupted sequences: remainingAfter equals on-chain progress; an expired part reverts and stays unpaid', async () => {
      const cases = buildCases(N_INTERRUPT, 0xe0e0e0);
      expect(cases).toHaveLength(N_INTERRUPT);
      const r = seeded(0x1234);
      for (const c of cases) {
        const { plan } = c;
        const k = plan.parts.length;
        const keys = partKeys(c, 'intr');
        const base = await latestTimestamp(env);
        const abs = (idx: number): bigint => base + BigInt(Math.ceil((plan.parts[idx] as { deadlineOffsetMs: number }).deadlineOffsetMs / 1000));
        // random strict subset: pay size in [1, k-1] parts chosen by seeded shuffle; one more unpaid part gets an expired attempt
        const order = [...Array(k).keys()];
        for (let i = k - 1; i > 0; i -= 1) {
          const j = below(r, i + 1);
          [order[i], order[j]] = [order[j] as number, order[i] as number];
        }
        const size = 1 + below(r, k - 1);
        const paid = new Set<number>(order.slice(0, size));
        let debit = 0n;
        for (const idx of [...paid].sort((a, b) => a - b)) {
          const p = plan.parts[idx] as SplitPlan['parts'][number];
          const o = await payErc20({ dec: c.dec, gross: p.gross, label: `intr:${c.seed}:${idx}`, deadline: abs(idx), stealth: keys.stealth[idx] as Address, eph: keys.eph[idx] as Hex });
          debit += o.debit;
        }
        // an unpaid part whose deadline has passed at the (pinned) block time reverts Expired
        const lateIdx = order[size] as number;
        const late = plan.parts[lateIdx] as SplitPlan['parts'][number];
        const token = env.tokens[c.dec];
        const lateStealth = keys.stealth[lateIdx] as Address;
        const lateBefore = await Promise.all([PAYER, lateStealth, FEE_RECIPIENT].map((w) => erc20Balance(env, token, w)));
        const lateRes = await send(env, {
          to: env.router,
          data: payErc20Data(env, { token, stealth: lateStealth, gross: late.gross, minNet: late.net, deadline: abs(lateIdx), eph: keys.eph[lateIdx] as Hex, metadata: encodeMetadata('77', ERC20_MARKER, token, late.net) }),
          forceGas: true,
          nextTimestamp: abs(lateIdx) + 1n,
        });
        expect(lateRes.status).toBe('reverted');
        expect(await minedRevertReason(env, lateRes.hash)).toBe('Expired');
        expect(await Promise.all([PAYER, lateStealth, FEE_RECIPIENT].map((w) => erc20Balance(env, token, w)))).toEqual(lateBefore);
        counts.expiredParts += 1;
        counts.txs += 1;

        const prog = remainingAfter(plan, paid);
        expect(prog.paidGross).toBe(debit);
        expect(prog.unpaidGross).toBe(plan.grossTotal - debit);
        expect(prog.paidGross + prog.unpaidGross).toBe(plan.grossTotal);
        expect(prog.unpaidIndexes).toContain(lateIdx);
        const o = oracleRemaining(plan, paid);
        expect({ p: prog.paidGross, u: prog.unpaidGross, i: [...prog.unpaidIndexes] }).toEqual({ p: o.paidGross, u: o.unpaidGross, i: o.unpaidIndexes });
        expect(paid.size).toBeLessThan(k);
        counts.interrupted += 1;
      }
      expect(counts.interrupted).toBe(N_INTERRUPT);
    }, 600_000);
  });
});
