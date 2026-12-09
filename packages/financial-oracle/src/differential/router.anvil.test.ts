// Differential: independent financial oracle vs the COMPILED GhostPayRouter on a local anvil.
// Skips when anvil or the forge artifacts are missing, unless REQUIRE_ANVIL=1 (CI), which turns that into a failure.
import {
  assertPreviewMatchesCalldata,
  buildPaymentTx,
  findChain,
  routerSplit,
  validateManifest,
} from '@ghostpay/chain-adapters';
import { encodeFunctionData, getAddress, hexToBytes, parseAbi, parseSignature, type Abi, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ORACLE_MAX_GROSS, expectRouterPayment, oracleRouterFee, type RouterPaymentInput } from '../oracle/router.js';
import { SPEC, UINT256_MAX } from '../oracle/spec.js';
import {
  CHAIN_ID,
  EPHEMERAL_KEY,
  FAR_DEADLINE,
  REQUIRE_ANVIL,
  anvilStatus,
  assertMatchesOracle,
  erc20Abi,
  loadArtifact,
  NATIVE,
  makeRng,
  metadataNet,
  revertLabel,
  routerMetadata,
  routerRuleOf,
  snapBalances,
  startAnvil,
  syntheticAddress,
  type Anvil,
  type Parties,
  type TxRequest,
} from './anvil.testutil.js';

const eventsAbi = parseAbi([
  'event FeeCollected(address indexed token, uint256 amount)',
  'event Announcement(uint256 indexed schemeId, address indexed stealthAddress, address indexed caller, bytes ephemeralPubKey, bytes metadata)',
]);
const status = anvilStatus(['GhostPayRouter', 'ERC5564Announcer', 'MockERC20', 'PermitToken']);
const DECIMALS = [0, 2, 6, 18] as const;
const RANDOM_PER_DECIMALS = 160;
const SEED = 0x6770_6f72_6163_6c65n;
const MAX_NET_SLACK = 10n ** 30n;
const tally = { onChain: 0, simulated: 0, rules: new Map<string, number>() };

function tallyRule(rule: string): void {
  tally.onChain += 1;
  tally.rules.set(rule, (tally.rules.get(rule) ?? 0) + 1);
}

function netOf(gross: bigint): bigint {
  return gross > ORACLE_MAX_GROSS ? 0n : gross - oracleRouterFee(gross);
}

/** Boundary grosses for a token with `decimals`: fee transitions, unit multiples, representable maximum. */
function boundaryGrosses(decimals: number): bigint[] {
  const unit = 10n ** BigInt(decimals);
  const s = new Set<bigint>([0n, 1n, 2n, 3n, 399n, 400n, 401n, 799n, 800n, 801n, 1199n, 1200n, 1201n, 3999n, 4000n, 4001n]);
  for (const k of [1n, 7n, 25n, 1000n, 123_457n]) for (const d of [-1n, 0n, 1n]) s.add(400n * k + d);
  for (const d of [-1n, 0n, 1n]) {
    s.add(unit + d);
    s.add(400n * unit + d);
    s.add(1_000_000n * unit + d);
  }
  for (const e of [64n, 128n, 200n]) for (const d of [-1n, 0n, 1n]) s.add(2n ** e + d);
  for (const d of [-2n, -1n, 0n]) s.add(ORACLE_MAX_GROSS + d);
  for (const d of [1n, 2n]) s.add(ORACLE_MAX_GROSS + d);
  s.add(UINT256_MAX);
  return [...s].filter((g) => g >= 0n && g <= UINT256_MAX).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function randomGrosses(seed: bigint, n: number): bigint[] {
  const rng = makeRng(seed);
  const out: bigint[] = [];
  for (let i = 0; i < n; i += 1) {
    const mode = Number(rng.next64() % 4n);
    const g = mode === 0 ? rng.bits(14) : mode === 1 ? rng.bits(40) : mode === 2 ? rng.bits(1 + Number(rng.next64() % 256n)) : 400n * rng.bits(30) + (rng.next64() % 3n) - 1n;
    out.push(g < 0n ? 0n : g > UINT256_MAX ? UINT256_MAX : g);
  }
  return out;
}

describe('router: oracle vs compiled GhostPayRouter (anvil)', () => {
  it('has anvil and artifacts when REQUIRE_ANVIL=1', () => {
    if (REQUIRE_ANVIL) expect(status.available, `REQUIRE_ANVIL=1 but ${status.reason}`).toBe(true);
  });

  describe.skipIf(!status.available)('on anvil', () => {
    let anvil: Anvil;
    let routerAbi: Abi;
    let announcer: Address;
    let router: Address;
    let payer: Address;
    const feeRecipient = syntheticAddress(1);
    const stealth = syntheticAddress(2);
    const tokens = new Map<number, Address>();
    let permitToken: Address | undefined;
    const permitKey: Hex = `0x${'7e'.repeat(32)}`;
    const parties = (): Parties => ({ payer, stealth, feeRecipient, router });

    beforeAll(async () => {
      anvil = await startAnvil();
      payer = anvil.accounts[2] as Address;
      routerAbi = loadArtifact('GhostPayRouter').abi;
      announcer = await anvil.deploy('ERC5564Announcer');
      router = await anvil.deploy('GhostPayRouter', [announcer, feeRecipient]);
      for (const d of DECIMALS) {
        const t = await anvil.deploy('MockERC20', [`Mock${String(d)}`, `M${String(d)}`, d]);
        await anvil.mint(t, payer, ORACLE_MAX_GROSS + MAX_NET_SLACK);
        await anvil.approve(t, payer, router, UINT256_MAX);
        tokens.set(d, t);
      }
      await anvil.setBalance(payer, 10n ** 24n);
      if (anvilStatus(['PermitToken']).available) permitToken = await anvil.deploy('PermitToken', [6]);
    }, 90_000);

    afterAll(() => {
      anvil.stop();
      console.log(`[router.anvil] on-chain cases=${String(tally.onChain)} simulated with transfer traces (eth_simulateV1, not on-chain)=${String(tally.simulated)} outcomes=${JSON.stringify(Object.fromEntries(tally.rules))}`);
    });

    const token = (d: number): Address => tokens.get(d) as Address;

    interface Erc20Case {
      readonly label: string;
      readonly token: Address;
      readonly gross: bigint;
      readonly minNet?: bigint;
      readonly metadataNet?: bigint;
      readonly from?: Address;
    }

    /** One ERC-20 payment, compared with the oracle using the payer's actual balance and allowance. */
    async function erc20Case(c: Erc20Case): Promise<string> {
      const from = c.from ?? payer;
      const net = netOf(c.gross);
      const minNet = c.minNet ?? net;
      const metaNet = c.metadataNet ?? net;
      const data = encodeFunctionData({
        abi: routerAbi,
        functionName: 'payERC20',
        args: [c.token, stealth, c.gross, minNet, FAR_DEADLINE, EPHEMERAL_KEY, routerMetadata('erc20', c.token, metaNet)],
      });
      const p = { ...parties(), payer: from };
      const [balance, allowance] = await Promise.all([anvil.tokenBalance(c.token, from), anvil.read<bigint>(c.token, erc20Abi, 'allowance', [from, router])]);
      const input: RouterPaymentInput = { gross: c.gross, minNet, metadataNet: metaNet, payerBalance: balance, allowance };
      const before = await snapBalances(anvil, c.token, p);
      const tx = await anvil.send({ from, to: router, data });
      const after = await snapBalances(anvil, c.token, p);
      const rule = assertMatchesOracle({ label: c.label, outcome: expectRouterPayment(input), tx, token: c.token, before, after, router, announcer });
      tallyRule(rule);
      return rule;
    }

    it('reads FEE_BPS and BPS from the deployed router and they equal the spec constants', async () => {
      expect(await anvil.read<bigint>(router, routerAbi, 'FEE_BPS')).toBe(SPEC.routerFeeBps);
      expect(await anvil.read<bigint>(router, routerAbi, 'BPS')).toBe(SPEC.bps);
      expect(SPEC.routerFeeMultiplierBps).toBe(SPEC.routerFeeBps);
    });

    for (const d of DECIMALS) {
      it(`payERC20 decimals=${String(d)}: boundary grosses match the oracle exactly`, async () => {
        const t = token(d);
        const rules = new Set<string>();
        for (const gross of boundaryGrosses(d)) {
          rules.add(await anvil.isolated(() => erc20Case({ label: `d${String(d)} boundary gross=${gross.toString()}`, token: t, gross })));
        }
        expect(rules.has('success')).toBe(true);
        expect(rules.has('ZeroAmount')).toBe(true);
        expect(rules.has('ArithmeticOverflow')).toBe(true);
      });

      it(`payERC20 decimals=${String(d)}: ${String(RANDOM_PER_DECIMALS)} seeded random grosses match the oracle`, async () => {
        const t = token(d);
        const grosses = randomGrosses(SEED + BigInt(d), RANDOM_PER_DECIMALS);
        for (const [i, gross] of grosses.entries()) {
          await anvil.isolated(() => erc20Case({ label: `d${String(d)} random#${String(i)} gross=${gross.toString()}`, token: t, gross }));
        }
      });
    }

    it('minNet boundaries, wrong metadata net and zero gross', async () => {
      const t = token(6);
      for (const gross of [1n, 2n, 399n, 400n, 401n, 799n, 800n, 1_000_000n, 123_456_789n, 10n ** 18n + 1n, ORACLE_MAX_GROSS]) {
        const net = netOf(gross);
        expect(await anvil.isolated(() => erc20Case({ label: `minNet=net gross=${gross.toString()}`, token: t, gross, minNet: net }))).toBe('success');
        expect(await anvil.isolated(() => erc20Case({ label: `minNet=0 gross=${gross.toString()}`, token: t, gross, minNet: 0n }))).toBe('success');
        expect(await anvil.isolated(() => erc20Case({ label: `minNet=net+1 gross=${gross.toString()}`, token: t, gross, minNet: net + 1n }))).toBe('SlippageExceeded');
        expect(await anvil.isolated(() => erc20Case({ label: `meta=net+1 gross=${gross.toString()}`, token: t, gross, metadataNet: net + 1n }))).toBe('InvalidMetadata');
        expect(await anvil.isolated(() => erc20Case({ label: `meta=net-1 gross=${gross.toString()}`, token: t, gross, metadataNet: net - 1n }))).toBe('InvalidMetadata');
        // A payer who forgot the fee: metadata carries the gross instead of the net.
        if (oracleRouterFee(gross) > 0n) expect(await anvil.isolated(() => erc20Case({ label: `meta=gross gross=${gross.toString()}`, token: t, gross, metadataNet: gross }))).toBe('InvalidMetadata');
      }
      expect(await anvil.isolated(() => erc20Case({ label: 'zero gross', token: t, gross: 0n, minNet: 0n, metadataNet: 0n }))).toBe('ZeroAmount');
      expect(await anvil.isolated(() => erc20Case({ label: 'zero gross, minNet 1', token: t, gross: 0n, minNet: 1n, metadataNet: 0n }))).toBe('ZeroAmount');
    });

    it('partial allowance and short balance are all-or-nothing', async () => {
      const t = token(6);
      const scenarioPayer = anvil.accounts[3] as Address;
      await anvil.setBalance(scenarioPayer, 10n ** 22n);
      const scenarios = (gross: bigint): { name: string; balance: bigint; allowance: bigint }[] => {
        const fee = oracleRouterFee(gross);
        return [
          { name: 'allowance=fee', balance: gross, allowance: fee },
          { name: 'allowance=gross-1', balance: gross, allowance: gross - 1n },
          { name: 'allowance=gross', balance: gross, allowance: gross },
          { name: 'allowance=gross+1', balance: gross + 1n, allowance: gross + 1n },
          { name: 'balance=gross-1', balance: gross - 1n, allowance: gross },
          { name: 'balance=gross-1,allowance=gross-1', balance: gross - 1n, allowance: gross - 1n },
          { name: 'balance=0', balance: 0n, allowance: gross },
        ];
      };
      for (const gross of [2n, 399n, 400n, 401n, 800n, 1_000_000n, 123_456_789n]) {
        for (const sc of scenarios(gross)) {
          const rule = await anvil.isolated(async () => {
            if (sc.balance > 0n) await anvil.mint(t, scenarioPayer, sc.balance);
            await anvil.approve(t, scenarioPayer, router, sc.allowance);
            const before = await anvil.read<bigint>(t, erc20Abi, 'allowance', [scenarioPayer, router]);
            const r = await erc20Case({ label: `${sc.name} gross=${gross.toString()}`, token: t, gross, from: scenarioPayer });
            const afterAllowance = await anvil.read<bigint>(t, erc20Abi, 'allowance', [scenarioPayer, router]);
            if (r === 'success') expect(before - afterAllowance, 'allowance consumed').toBe(gross);
            else expect(afterAllowance, 'allowance untouched on revert').toBe(before);
            return r;
          });
          const expectedOk = sc.balance >= gross && sc.allowance >= gross;
          expect(rule === 'success', `${sc.name} gross=${gross.toString()} -> ${rule}`).toBe(expectedOk);
        }
      }
    });

    describe('native', () => {
      async function nativeCase(label: string, gross: bigint, over: { minNet?: bigint; metadataNet?: bigint } = {}): Promise<string> {
        const net = netOf(gross);
        const metaNet = over.metadataNet ?? net;
        const minNet = over.minNet ?? net;
        const data = encodeFunctionData({
          abi: routerAbi,
          functionName: 'payNative',
          args: [stealth, minNet, FAR_DEADLINE, EPHEMERAL_KEY, routerMetadata('native', getAddress('0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE'), metaNet)],
        });
        const before = await snapBalances(anvil, 'native', parties());
        const tx = await anvil.send({ from: payer, to: router, data, value: gross });
        const after = await snapBalances(anvil, 'native', parties());
        const gas = tx.gasUsed * tx.effectiveGasPrice;
        const outcome = expectRouterPayment({ gross, minNet, metadataNet: metaNet });
        // payer debit = gross + gas exactly (success), gas only (revert); asserted inside, with `payerGasWei`.
        const rule = assertMatchesOracle({ label, outcome, tx, token: 'native', before, after, router, announcer, payerGasWei: gas });
        tallyRule(rule);
        return rule;
      }

      // anvil rejects eth_sendTransaction when value exceeds 2^128 (balance pre-check), so those grosses cannot be mined.
      // They run through eth_simulateV1 (traceTransfers, validation:false): status, every native value move, events and the
      // revert rule are asserted from the simulation; the eth_call result is kept as a cross-check.
      const SENDABLE_MAX = 2n ** 127n;
      async function nativeSimCase(label: string, gross: bigint, expectedFeeDelta = 0n): Promise<string> {
        const net = netOf(gross);
        const data = encodeFunctionData({
          abi: routerAbi,
          functionName: 'payNative',
          args: [stealth, net, FAR_DEADLINE, EPHEMERAL_KEY, routerMetadata('native', getAddress('0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE'), net)],
        });
        const outcome = expectRouterPayment({ gross, minNet: net, metadataNet: net });
        if (outcome.kind === 'invalid') throw new Error(`${label}: oracle rejected the input as invalid: ${outcome.reason}`);
        const tx: TxRequest = { from: payer, to: router, data, value: gross };
        const sim = await anvil.simulate(tx);
        const r = await anvil.call(tx);
        expect(sim.status === 'success', `${label}: simulation status vs eth_call`).toBe(r.ok);
        tally.simulated += 1;
        if (outcome.kind === 'success') {
          expect(sim.status, `${label}: oracle predicts success, simulation ${revertLabel(sim.revertData)}`).toBe('success');
          const fee = outcome.feeRecipientCredit + expectedFeeDelta;
          const expected = [{ from: payer, to: router, value: outcome.payerDebit }];
          if (fee > 0n) expected.push({ from: router, to: feeRecipient, value: fee });
          expected.push({ from: router, to: stealth, value: outcome.stealthCredit });
          expect(sim.transfers, `${label}: native transfers`).toEqual(expected);
          const fees = anvil.events(eventsAbi, sim.logs, router).filter((e) => e.eventName === 'FeeCollected');
          if (outcome.feeEvent === null) expect(fees, `${label}: FeeCollected absent`).toHaveLength(0);
          else {
            expect(fees, `${label}: FeeCollected count`).toHaveLength(1);
            expect(fees[0]?.args['amount'], `${label}: FeeCollected amount`).toBe(outcome.feeEvent);
            expect((fees[0]?.args['token'] as string).toLowerCase(), `${label}: FeeCollected token`).toBe(NATIVE.toLowerCase());
          }
          const ann = anvil.events(eventsAbi, sim.logs, announcer).filter((e) => e.eventName === 'Announcement');
          expect(ann, `${label}: exactly one announcement`).toHaveLength(1);
          expect(metadataNet((ann[0]?.args['metadata']) as Hex), `${label}: announced net`).toBe(outcome.net);
          expect(r.ok, `${label}: eth_call cross-check`).toBe(true);
          return 'success';
        }
        expect(sim.status, `${label}: oracle predicts revert ${outcome.violations.join('|')}`).toBe('reverted');
        const rule = routerRuleOf(revertLabel(sim.revertData));
        expect(outcome.violations as readonly string[], `${label}: simulated revert ${revertLabel(sim.revertData)}`).toContain(rule);
        expect(routerRuleOf(revertLabel(r.data)), `${label}: eth_call cross-check`).toBe(rule);
        expect(sim.transfers.filter((t) => t.to === stealth || t.to === feeRecipient), `${label}: no payout on revert`).toHaveLength(0);
        return rule;
      }

      it('boundary grosses and failures match the oracle; payer debit is gross plus gas exactly', async () => {
        // Every boundary gross: on-chain up to SENDABLE_MAX, eth_call-only above it (anvil cannot mine value > 2^128).
        const grosses = boundaryGrosses(18);
        const rules = new Set<string>();
        for (const gross of grosses) {
          rules.add(
            await anvil.isolated(async () => {
              await anvil.setBalance(payer, gross + 10n ** 24n > UINT256_MAX ? UINT256_MAX : gross + 10n ** 24n);
              return gross > SENDABLE_MAX ? nativeSimCase(`native simulated gross=${gross.toString()}`, gross) : nativeCase(`native boundary gross=${gross.toString()}`, gross);
            }),
          );
        }
        expect([...rules].sort()).toEqual(['ArithmeticOverflow', 'ZeroAmount', 'success']);
      });

      it('seeded random grosses match the oracle', async () => {
        for (const [i, gross] of randomGrosses(SEED ^ 0xabcdn, 100).filter((g) => g <= 10n ** 24n).entries()) {
          await anvil.isolated(() => nativeCase(`native random#${String(i)} gross=${gross.toString()}`, gross));
        }
      });

      it('minNet and metadata mismatches', async () => {
        for (const gross of [1n, 399n, 400n, 401n, 10n ** 18n]) {
          const net = netOf(gross);
          expect(await anvil.isolated(() => nativeCase(`native minNet+1 ${gross.toString()}`, gross, { minNet: net + 1n }))).toBe('SlippageExceeded');
          expect(await anvil.isolated(() => nativeCase(`native meta+1 ${gross.toString()}`, gross, { metadataNet: net + 1n }))).toBe('InvalidMetadata');
          expect(await anvil.isolated(() => nativeCase(`native minNet=net ${gross.toString()}`, gross, { minNet: net }))).toBe('success');
        }
      });
    });

    it('payERC20WithBuffer: BufferRequired, BufferTooLarge and a valid buffer forwarded without fee', async () => {
      const t = token(6);
      const buffer = async (label: string, gross: bigint, value: bigint, maxBufferWei: bigint): Promise<string> => {
        const net = netOf(gross);
        const data = encodeFunctionData({
          abi: routerAbi,
          functionName: 'payERC20WithBuffer',
          args: [t, stealth, gross, net, FAR_DEADLINE, maxBufferWei, EPHEMERAL_KEY, routerMetadata('erc20', t, net)],
        });
        const p = parties();
        const input: RouterPaymentInput = {
          gross,
          minNet: net,
          metadataNet: net,
          payerBalance: await anvil.tokenBalance(t, payer),
          allowance: UINT256_MAX,
          buffer: { value, maxBufferWei },
        };
        const [tBefore, nBefore] = await Promise.all([snapBalances(anvil, t, p), snapBalances(anvil, 'native', p)]);
        const tx = await anvil.send({ from: payer, to: router, data, value });
        const [tAfter, nAfter] = await Promise.all([snapBalances(anvil, t, p), snapBalances(anvil, 'native', p)]);
        const outcome = expectRouterPayment(input);
        const rule = assertMatchesOracle({ label, outcome, tx, token: t, before: tBefore, after: tAfter, router, announcer });
        tallyRule(rule);
        // Native side: buffer goes to the stealth address untouched, no fee on it, router keeps nothing.
        const gas = tx.gasUsed * tx.effectiveGasPrice;
        if (outcome.kind === 'success') {
          expect(nAfter.stealth - nBefore.stealth, `${label}: buffer to stealth`).toBe(outcome.bufferToStealth);
          expect(nAfter.fee - nBefore.fee, `${label}: no fee on buffer`).toBe(0n);
          expect(nBefore.payer - nAfter.payer, `${label}: payer native debit`).toBe(value + gas);
        } else {
          expect(nAfter.stealth, `${label}: buffer not delivered`).toBe(nBefore.stealth);
          expect(nBefore.payer - nAfter.payer, `${label}: payer native debit on revert`).toBe(gas);
        }
        expect(nAfter.router, `${label}: router native`).toBe(0n);
        return rule;
      };
      const ONE = 10n ** 15n;
      for (const gross of [1n, 399n, 400n, 401n, 1_000_000n, 10n ** 18n + 7n]) {
        expect(await anvil.isolated(() => buffer(`buffer ok gross=${gross.toString()}`, gross, ONE, ONE))).toBe('success');
        expect(await anvil.isolated(() => buffer(`buffer<max gross=${gross.toString()}`, gross, 1n, ONE))).toBe('success');
        expect(await anvil.isolated(() => buffer(`buffer 0 gross=${gross.toString()}`, gross, 0n, ONE))).toBe('BufferRequired');
        expect(await anvil.isolated(() => buffer(`buffer>max gross=${gross.toString()}`, gross, ONE + 1n, ONE))).toBe('BufferTooLarge');
        expect(await anvil.isolated(() => buffer(`buffer>max=0 gross=${gross.toString()}`, gross, 1n, 0n))).toBe('BufferTooLarge');
      }
    });

    describe('payERC20WithPermit', () => {
      const permitTypes = {
        Permit: [
          { name: 'owner', type: 'address' },
          { name: 'spender', type: 'address' },
          { name: 'value', type: 'uint256' },
          { name: 'nonce', type: 'uint256' },
          { name: 'deadline', type: 'uint256' },
        ],
      } as const;

      async function permitCase(label: string, gross: bigint, permitValue: bigint): Promise<string> {
        const t = permitToken as Address;
        const key = privateKeyToAccount(permitKey);
        const owner = key.address;
        await anvil.setBalance(owner, 10n ** 22n);
        await anvil.impersonate(owner);
        await anvil.mint(t, owner, gross);
        const nonce = await anvil.read<bigint>(t, erc20Abi, 'nonces', [owner]);
        const sig = await key.signTypedData({
          domain: { name: 'PermitToken', version: '1', chainId: CHAIN_ID, verifyingContract: t },
          types: permitTypes,
          primaryType: 'Permit',
          message: { owner, spender: router, value: permitValue, nonce, deadline: FAR_DEADLINE },
        });
        const { v, r, s } = parseSignature(sig);
        const net = netOf(gross);
        const data = encodeFunctionData({
          abi: routerAbi,
          functionName: 'payERC20WithPermit',
          args: [t, stealth, gross, net, FAR_DEADLINE, EPHEMERAL_KEY, routerMetadata('erc20', t, net), Number(v), r, s],
        });
        // The router asks the token for `permit(value = gross)`; a signature over another value fails inside try/catch,
        // so the allowance the transfer sees is 0 in that case and `permitValue` in none other.
        const allowance = permitValue === gross ? gross : 0n;
        const p = { ...parties(), payer: owner };
        const before = await snapBalances(anvil, t, p);
        const tx = await anvil.send({ from: owner, to: router, data });
        const after = await snapBalances(anvil, t, p);
        const rule = assertMatchesOracle({
          label,
          outcome: expectRouterPayment({ gross, minNet: net, metadataNet: net, payerBalance: before.payer, allowance }),
          tx,
          token: t,
          before,
          after,
          router,
          announcer,
        });
        tallyRule(rule);
        return rule;
      }

      it('permit for gross succeeds; a permit over a different value is all-or-nothing', async () => {
        for (const gross of [2n, 399n, 400n, 401n, 1_000_000n, 123_456_789n]) {
          expect(await anvil.isolated(() => permitCase(`permit=gross ${gross.toString()}`, gross, gross))).toBe('success');
          // Signed value gross-1: the router's permit(gross) recovers a different signer, is swallowed, allowance stays 0.
          expect(await anvil.isolated(() => permitCase(`permit=gross-1 ${gross.toString()}`, gross, gross - 1n))).toBe('InsufficientAllowance');
          expect(await anvil.isolated(() => permitCase(`permit=0 ${gross.toString()}`, gross, 0n))).toBe('InsufficientAllowance');
        }
      });
    });

    describe('three-way: oracle == chain-adapters preview == on-chain', () => {
      const chain = findChain(84532);
      const manifestJson = (): Record<string, unknown> => ({
        chainId: 84532,
        announcer: getAddress('0x0000000000000000000000000000000000000a11'),
        router,
        sweepRelayer: getAddress('0x0000000000000000000000000000000000000c33'),
        feeRecipient,
        feeBps: 25,
        deployTx: { router: `0x${'1'.repeat(64)}`, sweepRelayer: `0x${'2'.repeat(64)}` },
        solcVersion: '0.8.28+commit.7893614a',
        commit: 'a'.repeat(40),
        bytecodeHashes: { router: `0x${'3'.repeat(64)}`, sweepRelayer: `0x${'4'.repeat(64)}` },
        date: '2026-01-01T00:00:00Z',
      });
      const build = (gross: bigint, tokenAddr: Address | 'native'): ReturnType<typeof buildPaymentTx> => {
        if (chain === undefined) throw new Error('chain table lacks 84532');
        return buildPaymentTx({
          chain,
          deployment: validateManifest(manifestJson(), 84532),
          invoice: { chainId: 84532, token: tokenAddr === 'native' ? 'native' : tokenAddr.toLowerCase() },
          payment: { stealthAddress: stealth, ephemeralPublicKey: hexToBytes(EPHEMERAL_KEY), viewTag: Uint8Array.of(0xab) } as never,
          grossAmount: gross,
          deadline: FAR_DEADLINE,
          findTokenFn: (_c: number, a: string) => ({ chainId: 84532, address: a, permit: false }) as never,
        });
      };
      const SAMPLE = [1n, 2n, 399n, 400n, 401n, 799n, 800n, 123_456_789n, 10n ** 18n + 1n, 2n ** 100n + 12_345n, 2n ** 190n - 7n, ORACLE_MAX_GROSS];

      it('ERC-20: oracle, TypeScript preview and on-chain deltas agree', async () => {
        const t = token(6);
        for (const gross of SAMPLE) {
          await anvil.isolated(async () => {
            const built = build(gross, t);
            assertPreviewMatchesCalldata(built.preview, built.tx, 84532);
            const o = expectRouterPayment({ gross, minNet: built.preview.minNet, metadataNet: built.preview.net });
            if (o.kind !== 'success') throw new Error(`oracle rejects sample ${gross.toString()}`);
            expect(built.preview.fee, `preview fee ${gross.toString()}`).toBe(o.fee);
            expect(built.preview.net, `preview net ${gross.toString()}`).toBe(o.net);
            expect(routerSplit(gross)).toEqual({ gross, fee: o.fee, net: o.net });
            const before = await snapBalances(anvil, t, parties());
            const tx = await anvil.send({ from: payer, to: built.tx.to, data: built.tx.data, value: built.tx.value });
            const after = await snapBalances(anvil, t, parties());
            assertMatchesOracle({ label: `3way erc20 ${gross.toString()}`, outcome: o, tx, token: t, before, after, router, announcer });
            tallyRule('success');
            expect(after.fee - before.fee).toBe(built.preview.fee);
            expect(after.stealth - before.stealth).toBe(built.preview.net);
          });
        }
      });

      it('native: oracle, TypeScript preview and on-chain deltas agree', async () => {
        for (const gross of SAMPLE.filter((g) => g <= 10n ** 24n)) {
          await anvil.isolated(async () => {
            const built = build(gross, 'native');
            assertPreviewMatchesCalldata(built.preview, built.tx, 84532);
            const o = expectRouterPayment({ gross, minNet: built.preview.minNet, metadataNet: built.preview.net });
            if (o.kind !== 'success') throw new Error(`oracle rejects sample ${gross.toString()}`);
            expect(built.preview.fee).toBe(o.fee);
            expect(built.preview.net).toBe(o.net);
            const before = await snapBalances(anvil, 'native', parties());
            const tx = await anvil.send({ from: payer, to: built.tx.to, data: built.tx.data, value: built.tx.value });
            const after = await snapBalances(anvil, 'native', parties());
            assertMatchesOracle({ label: `3way native ${gross.toString()}`, outcome: o, tx, token: 'native', before, after, router, announcer, payerGasWei: tx.gasUsed * tx.effectiveGasPrice });
            tallyRule('success');
          });
        }
      });
    });

    it('revert labels decode: sanity check of the error mapping on a real zero-amount revert', async () => {
      const t = token(6);
      const data = encodeFunctionData({ abi: routerAbi, functionName: 'payERC20', args: [t, stealth, 0n, 0n, FAR_DEADLINE, EPHEMERAL_KEY, routerMetadata('erc20', t, 0n)] });
      const r = await anvil.call({ from: payer, to: router, data });
      expect(r.ok).toBe(false);
      expect(routerRuleOf(revertLabel(r.data))).toBe('ZeroAmount');
    });
  });
});
