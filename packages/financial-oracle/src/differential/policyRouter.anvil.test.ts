// Differential: independent financial oracle vs the COMPILED GhostPayPolicyRouter on a local anvil.
// The policy router charges the same F-PAY fee as GhostPayRouter (CONTRACTS_SPEC section 5) but only pays
// the factory-predicted PolicyAccount address (counterfactual is enough: no deployment of the account needed).
// Skips when anvil or the forge artifacts are missing, unless REQUIRE_ANVIL=1 (CI), which turns that into a failure.
import { encodeAbiParameters, encodeFunctionData, getAddress, getCreate2Address, keccak256, concatHex, type Abi, type Address, type Hex } from 'viem';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ORACLE_MAX_GROSS, expectRouterPayment, oracleRouterFee, type RouterPaymentInput } from '../oracle/router.js';
import { SPEC, UINT256_MAX } from '../oracle/spec.js';
import {
  EPHEMERAL_KEY,
  FAR_DEADLINE,
  NATIVE,
  REQUIRE_ANVIL,
  anvilStatus,
  assertMatchesOracle,
  loadArtifact,
  makeRng,
  revertLabel,
  routerMetadata,
  snapBalances,
  startAnvil,
  syntheticAddress,
  type Anvil,
  type Parties,
} from './anvil.testutil.js';

const NAMES = ['GhostPayPolicyRouter', 'PolicyAccountFactory', 'PolicyAccount', 'ERC5564Announcer', 'MockERC20'];
const status = anvilStatus(NAMES);
const POLICY_SCHEME_ID = 0x47500002n;
const tally = { onChain: 0, rules: new Map<string, number>() };

const netOf = (gross: bigint): bigint => (gross > ORACLE_MAX_GROSS ? 0n : gross - oracleRouterFee(gross));

describe('policy router: oracle vs compiled GhostPayPolicyRouter (anvil)', () => {
  it('has anvil and artifacts when REQUIRE_ANVIL=1', () => {
    if (REQUIRE_ANVIL) expect(status.available, `REQUIRE_ANVIL=1 but ${status.reason}`).toBe(true);
  });

  describe.skipIf(!status.available)('on anvil', () => {
    let anvil: Anvil;
    let abi: Abi;
    let router: Address;
    let announcer: Address;
    let factory: Address;
    let impl: Address;
    let token: Address;
    let payer: Address;
    let target: Address;
    const feeRecipient = syntheticAddress(1);
    const policyOwner = syntheticAddress(0x20);
    const policyHash: Hex = keccak256('0x70');
    const policy = { owner: policyOwner, policyHash };
    const parties = (): Parties => ({ payer, stealth: target, feeRecipient, router });

    beforeAll(async () => {
      anvil = await startAnvil();
      payer = anvil.accounts[2] as Address;
      abi = loadArtifact('GhostPayPolicyRouter').abi;
      announcer = await anvil.deploy('ERC5564Announcer');
      impl = await anvil.deploy('PolicyAccount');
      factory = await anvil.deploy('PolicyAccountFactory', [impl, '0x0000000000000000000000000000000000000000', 0n, feeRecipient]);
      router = await anvil.deploy('GhostPayPolicyRouter', [announcer, feeRecipient, factory]);
      token = await anvil.deploy('MockERC20', ['Mock6', 'M6', 6]);
      await anvil.mint(token, payer, ORACLE_MAX_GROSS + 10n ** 30n);
      await anvil.approve(token, payer, router, UINT256_MAX);
      await anvil.setBalance(payer, 10n ** 24n);
      // Independent derivation of the counterfactual policy account: EIP-1167 clone of `impl`, CREATE2 from the factory.
      const initCode = concatHex(['0x3d602d80600a3d3981f3363d3d373d3d3d363d73', impl, '0x5af43d82803e903d91602b57fd5bf3']);
      const salt = keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'bytes32' }], [policyOwner, policyHash]));
      target = getCreate2Address({ from: factory, salt, bytecodeHash: keccak256(initCode) });
    }, 90_000);

    afterAll(() => {
      anvil.stop();
      console.log(`[policyRouter.anvil] on-chain cases=${String(tally.onChain)} outcomes=${JSON.stringify(Object.fromEntries(tally.rules))}`);
    });

    const record = (rule: string): string => {
      tally.onChain += 1;
      tally.rules.set(rule, (tally.rules.get(rule) ?? 0) + 1);
      return rule;
    };

    async function erc20(label: string, gross: bigint, over: { minNet?: bigint; metadataNet?: bigint; from?: Address; allowance?: bigint } = {}): Promise<string> {
      const from = over.from ?? payer;
      const net = netOf(gross);
      const minNet = over.minNet ?? net;
      const metaNet = over.metadataNet ?? net;
      const data = encodeFunctionData({ abi, functionName: 'payERC20', args: [token, target, policy, gross, minNet, FAR_DEADLINE, EPHEMERAL_KEY, routerMetadata('erc20', token, metaNet)] });
      const input: RouterPaymentInput = { gross, minNet, metadataNet: metaNet, payerBalance: await anvil.tokenBalance(token, from), allowance: over.allowance ?? UINT256_MAX };
      const who = { ...parties(), payer: from };
      const before = await snapBalances(anvil, token, who);
      const tx = await anvil.send({ from, to: router, data });
      const after = await snapBalances(anvil, token, who);
      return record(assertMatchesOracle({ label, outcome: expectRouterPayment(input), tx, token, before, after, router, announcer }));
    }

    async function native(label: string, gross: bigint): Promise<string> {
      const net = netOf(gross);
      const data = encodeFunctionData({ abi, functionName: 'payNative', args: [target, policy, net, FAR_DEADLINE, EPHEMERAL_KEY, routerMetadata('native', NATIVE, net)] });
      const before = await snapBalances(anvil, 'native', parties());
      const tx = await anvil.send({ from: payer, to: router, data, value: gross });
      const after = await snapBalances(anvil, 'native', parties());
      const outcome = expectRouterPayment({ gross, minNet: net, metadataNet: net });
      return record(assertMatchesOracle({ label, outcome, tx, token: 'native', before, after, router, announcer, payerGasWei: tx.gasUsed * tx.effectiveGasPrice }));
    }

    it('constants: FEE_BPS and BPS equal the spec; scheme id is the policy scheme', async () => {
      expect(await anvil.read<bigint>(router, abi, 'FEE_BPS')).toBe(SPEC.routerFeeBps);
      expect(await anvil.read<bigint>(router, abi, 'BPS')).toBe(SPEC.bps);
      expect(await anvil.read<bigint>(router, abi, 'SCHEME_ID')).toBe(POLICY_SCHEME_ID);
    });

    it('independently derived policy account equals the factory prediction', async () => {
      const predicted = await anvil.read<Address>(factory, loadArtifact('PolicyAccountFactory').abi, 'predictAddress', [policyOwner, policyHash]);
      expect(getAddress(predicted)).toBe(getAddress(target));
    });

    const BOUNDARY = [0n, 1n, 2n, 399n, 400n, 401n, 799n, 800n, 801n, 1_000_000n, 10n ** 18n + 1n, 2n ** 128n, ORACLE_MAX_GROSS, ORACLE_MAX_GROSS + 1n];

    it('ERC-20 boundary grosses match the oracle', async () => {
      const rules = new Set<string>();
      for (const gross of BOUNDARY) rules.add(await anvil.isolated(() => erc20(`policy erc20 gross=${gross.toString()}`, gross)));
      expect([...rules].sort()).toEqual(['ArithmeticOverflow', 'ZeroAmount', 'success']);
    });

    it('ERC-20: 50 seeded random grosses match the oracle', async () => {
      const rng = makeRng(0x706f_6c69_6379n);
      for (let i = 0; i < 50; i += 1) {
        // Up to 250 bits; the payer holds ORACLE_MAX_GROSS + 1e30, so balance never binds here.
        const gross = rng.bits(1 + Number(rng.next64() % 250n));
        await anvil.isolated(() => erc20(`policy erc20 random#${String(i)} gross=${gross.toString()}`, gross));
      }
    });

    it('ERC-20: payer balance and allowance at gross-1 / gross / gross+1 match the oracle (all-or-nothing)', async () => {
      const second = anvil.accounts[3] as Address;
      const seen = new Set<string>();
      for (const gross of [1n, 399n, 400n, 401n, 1_000_000n, 10n ** 18n + 1n]) {
        for (const [bal, allow] of [[gross - 1n, gross], [gross, gross - 1n], [gross, gross], [gross + 1n, gross + 1n], [gross, 0n], [gross - 1n, gross - 1n]] as const) {
          seen.add(
            await anvil.isolated(async () => {
              if (bal > 0n) await anvil.mint(token, second, bal);
              await anvil.approve(token, second, router, allow);
              return erc20(`policy erc20 bal=${bal.toString()} allow=${allow.toString()} gross=${gross.toString()}`, gross, { from: second, allowance: allow });
            }),
          );
        }
      }
      expect([...seen].sort()).toEqual(['InsufficientAllowance', 'InsufficientBalance', 'success']);
    });

    it('ERC-20: minNet = net ok, net+1 slippage, wrong metadata net rejected', async () => {
      for (const gross of [1n, 399n, 400n, 401n, 123_456_789n]) {
        const net = netOf(gross);
        expect(await anvil.isolated(() => erc20(`minNet=net ${gross.toString()}`, gross, { minNet: net }))).toBe('success');
        expect(await anvil.isolated(() => erc20(`minNet=net+1 ${gross.toString()}`, gross, { minNet: net + 1n }))).toBe('SlippageExceeded');
        expect(await anvil.isolated(() => erc20(`meta=net+1 ${gross.toString()}`, gross, { metadataNet: net + 1n }))).toBe('InvalidMetadata');
      }
    });

    it('native: boundary and 25 seeded random grosses match the oracle; payer debit is gross plus gas', async () => {
      for (const gross of [0n, 1n, 399n, 400n, 401n, 800n, 10n ** 18n, 10n ** 20n + 399n]) await anvil.isolated(() => native(`policy native gross=${gross.toString()}`, gross));
      const rng = makeRng(0x6e61_7469_7665n);
      for (let i = 0; i < 25; i += 1) {
        // Payer holds 1e24 wei (~2^79.7); 78 bits keeps every random gross affordable on-chain.
        const gross = rng.bits(1 + Number(rng.next64() % 78n));
        await anvil.isolated(() => native(`policy native random#${String(i)} gross=${gross.toString()}`, gross));
      }
    });

    it('non-oracle guard: a stealth address that is not the predicted policy account reverts with NotPolicyAccount and moves nothing', async () => {
      const wrong = syntheticAddress(0x77);
      const gross = 1_000_000n;
      const net = netOf(gross);
      const data = encodeFunctionData({ abi, functionName: 'payERC20', args: [token, wrong, policy, gross, net, FAR_DEADLINE, EPHEMERAL_KEY, routerMetadata('erc20', token, net)] });
      const before = await snapBalances(anvil, token, { ...parties(), stealth: wrong });
      const tx = await anvil.send({ from: payer, to: router, data });
      const after = await snapBalances(anvil, token, { ...parties(), stealth: wrong });
      expect(tx.status).toBe('reverted');
      expect(revertLabel(tx.revertData)).toBe('NotPolicyAccount');
      expect(after).toEqual(before);
    });
  });
});
