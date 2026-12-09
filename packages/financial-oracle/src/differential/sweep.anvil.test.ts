// Differential: independent financial oracle vs the COMPILED GhostPaySweepRelayer on a local anvil.
// Skips when anvil or the forge artifacts are missing, unless REQUIRE_ANVIL=1 (CI), which turns that into a failure.
import { buildSweepTypedData, eip712DomainSeparator, sweepDigest } from '@ghostpay/chain-adapters';
import { encodeFunctionData, hashDomain, hashTypedData, parseAbi, parseSignature, serializeSignature, type Abi, type Address, type Hex } from 'viem';
import { privateKeyToAccount, sign } from 'viem/accounts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { expectSweep } from '../oracle/sweep.js';
import {
  CHAIN_ID,
  FAR_DEADLINE,
  REQUIRE_ANVIL,
  anvilStatus,
  erc20Abi,
  loadArtifact,
  makeRng,
  revertLabel,
  startAnvil,
  sweepRuleOf,
  syntheticAddress,
  type Anvil,
} from './anvil.testutil.js';

const status = anvilStatus(['GhostPaySweepRelayer', 'MockERC20', 'PermitToken', 'FeeOnTransferToken']);
const tally = { onChain: 0, signatureChecks: 0, rules: new Map<string, number>() };
const SEED = 0x7377_6565_7000n;
const ZERO: Address = '0x0000000000000000000000000000000000000000';

const sweepTypes = {
  Sweep: [
    { name: 'token', type: 'address' },
    { name: 'owner', type: 'address' },
    { name: 'destination', type: 'address' },
    { name: 'feeTo', type: 'address' },
    { name: 'amount', type: 'uint256' },
    { name: 'fee', type: 'uint256' },
    { name: 'deadline', type: 'uint256' },
    { name: 'nonce', type: 'uint256' },
  ],
} as const;
const domainTypes = [
  { name: 'name', type: 'string' },
  { name: 'version', type: 'string' },
  { name: 'chainId', type: 'uint256' },
  { name: 'verifyingContract', type: 'address' },
] as const;
const permitTypes = {
  Permit: [
    { name: 'owner', type: 'address' },
    { name: 'spender', type: 'address' },
    { name: 'value', type: 'uint256' },
    { name: 'nonce', type: 'uint256' },
    { name: 'deadline', type: 'uint256' },
  ],
} as const;
const sweptAbi = parseAbi(['event Swept(address indexed token, address indexed owner, address indexed destination, uint256 amount, uint256 fee)']);

interface Order {
  token: Address;
  owner: Address;
  destination: Address;
  feeTo: Address;
  amount: bigint;
  fee: bigint;
  deadline: bigint;
  nonce: bigint;
}

describe('sweep: oracle vs compiled GhostPaySweepRelayer (anvil)', () => {
  it('has anvil and artifacts when REQUIRE_ANVIL=1', () => {
    if (REQUIRE_ANVIL) expect(status.available, `REQUIRE_ANVIL=1 but ${status.reason}`).toBe(true);
  });

  describe.skipIf(!status.available)('on anvil', () => {
    let anvil: Anvil;
    let relayer: Address;
    let relayerAbi: Abi;
    let submitter: Address;
    const OWNER_PK: Hex = `0x${'5c'.repeat(32)}`;
    const ownerKey = privateKeyToAccount(OWNER_PK);
    const owner = ownerKey.address;
    const destination = syntheticAddress(0x10);
    const feeTo = syntheticAddress(0x11);
    const plain = new Map<number, Address>();
    const permitTokens = new Map<number, Address>();
    let nonceCounter = 1_000n;

    beforeAll(async () => {
      anvil = await startAnvil();
      submitter = anvil.accounts[4] as Address;
      relayer = await anvil.deploy('GhostPaySweepRelayer');
      relayerAbi = loadArtifact('GhostPaySweepRelayer').abi;
      for (const d of [6, 18]) {
        plain.set(d, await anvil.deploy('MockERC20', [`Mock${String(d)}`, `M${String(d)}`, d]));
        permitTokens.set(d, await anvil.deploy('PermitToken', [d]));
      }
      await anvil.impersonate(owner);
    }, 90_000);

    afterAll(() => {
      anvil.stop();
      console.log(`[sweep.anvil] on-chain cases=${String(tally.onChain)} signature-only checks=${String(tally.signatureChecks)} outcomes=${JSON.stringify(Object.fromEntries(tally.rules))}`);
    });

    const order = (token: Address, amount: bigint, fee: bigint): Order => {
      nonceCounter += 1n;
      return { token, owner, destination, feeTo, amount, fee, deadline: FAR_DEADLINE, nonce: nonceCounter };
    };
    const signOrder = (o: Order): Promise<Hex> =>
      ownerKey.signTypedData({
        domain: { name: 'GhostPaySweepRelayer', version: '1', chainId: CHAIN_ID, verifyingContract: relayer },
        types: sweepTypes,
        primaryType: 'Sweep',
        message: o,
      });
    const tuple = (o: Order): Order => ({ ...o });

    interface SweepCase {
      readonly label: string;
      readonly token: Address;
      readonly amount: bigint;
      readonly fee: bigint;
      readonly ownerBalance?: bigint;
      /** Allowance granted with a normal approve before the sweep (owner is briefly funded for gas, then drained to 0). */
      readonly allowance?: bigint;
      /** Use sweepWithPermit: `declared` is PermitSig.value, `signed` the value the owner actually signed. */
      readonly permit?: { readonly declared: bigint; readonly signed: bigint };
      readonly tamper?: (o: Order) => Order;
    }

    const balances = async (token: Address): Promise<{ owner: bigint; dest: bigint; feeTo: bigint; relayer: bigint }> => {
      const [o, d, f, r] = await Promise.all([anvil.tokenBalance(token, owner), anvil.tokenBalance(token, destination), anvil.tokenBalance(token, feeTo), anvil.tokenBalance(token, relayer)]);
      return { owner: o, dest: d, feeTo: f, relayer: r };
    };

    /** Runs one sweep and compares it with the oracle. Returns 'success' or the contract's revert label. */
    async function sweepCase(c: SweepCase): Promise<string> {
      return anvil.isolated(async () => {
        const ownerBalance = c.ownerBalance ?? c.amount;
        if (ownerBalance > 0n) await anvil.mint(c.token, owner, ownerBalance);
        let allowance = 0n;
        if (c.allowance !== undefined && c.allowance > 0n) {
          await anvil.setBalance(owner, 10n ** 20n);
          await anvil.approve(c.token, owner, relayer, c.allowance);
          allowance = c.allowance;
        }
        await anvil.setBalance(owner, 0n);
        const o = order(c.token, c.amount, c.fee);
        const signature = await signOrder(o);
        const sent = c.tamper === undefined ? o : c.tamper(o);

        let data: Hex;
        if (c.permit === undefined) {
          data = encodeFunctionData({ abi: relayerAbi, functionName: 'sweep', args: [tuple(sent), signature] });
        } else {
          const nonce = await anvil.read<bigint>(c.token, erc20Abi, 'nonces', [owner]);
          const ps = parseSignature(
            await ownerKey.signTypedData({
              domain: { name: 'PermitToken', version: '1', chainId: CHAIN_ID, verifyingContract: c.token },
              types: permitTypes,
              primaryType: 'Permit',
              message: { owner, spender: relayer, value: c.permit.signed, nonce, deadline: FAR_DEADLINE },
            }),
          );
          const v = 27 + (ps.yParity ?? 0);
          data = encodeFunctionData({
            abi: relayerAbi,
            functionName: 'sweepWithPermit',
            args: [tuple(sent), signature, { value: c.permit.declared, deadline: FAR_DEADLINE, v, r: ps.r, s: ps.s }],
          });
          // The token only honours the permit when the signed value is the declared one; otherwise it is swallowed and ignored.
          if (c.permit.signed === c.permit.declared) allowance = c.permit.declared;
        }

        const before = await balances(c.token);
        const tx = await anvil.send({ from: submitter, to: relayer, data });
        const after = await balances(c.token);
        const label = `${c.label} amount=${c.amount.toString()} fee=${c.fee.toString()}`;

        const outcome = expectSweep({
          amount: c.amount,
          fee: c.fee,
          ownerBalance,
          allowance,
          ...(c.permit === undefined ? {} : { permitValue: c.permit.declared }),
        });
        if (c.tamper !== undefined) {
          // Not an oracle financial rule: the relayer must not be able to alter signed fields.
          expect(tx.status, `${label}: tampered order must revert`).toBe('reverted');
          expect(revertLabel(tx.revertData), `${label}: tampered order`).toBe('InvalidSignature');
          expect(after, `${label}: state unchanged after tamper`).toEqual(before);
          tally.signatureChecks += 1;
          return 'InvalidSignature';
        }
        tally.onChain += 1;
        expect(after.relayer, `${label}: relayer must hold nothing`).toBe(0n);
        expect(await anvil.nativeBalance(owner), `${label}: owner never needs gas`).toBe(0n);
        if (outcome.kind === 'invalid') throw new Error(`${label}: oracle invalid input: ${outcome.reason}`);
        if (outcome.kind === 'revert') {
          expect(tx.status, `${label}: oracle predicts ${outcome.violations.join('|')} but tx succeeded`).toBe('reverted');
          const rule = sweepRuleOf(revertLabel(tx.revertData));
          expect(outcome.violations as readonly string[], `${label}: revert ${revertLabel(tx.revertData)} is not an oracle violation`).toContain(rule);
          expect(after, `${label}: balances changed on revert`).toEqual(before);
          expect(await anvil.read<boolean>(relayer, relayerAbi, 'nonceUsed', [owner, o.nonce]), `${label}: nonce consumed on revert`).toBe(false);
          tally.rules.set(rule, (tally.rules.get(rule) ?? 0) + 1);
          return rule;
        }
        expect(tx.status, `${label}: oracle predicts success but reverted with ${revertLabel(tx.revertData)}`).toBe('success');
        expect(before.owner - after.owner, `${label}: owner debit`).toBe(outcome.ownerDebit);
        expect(after.dest - before.dest, `${label}: destination credit`).toBe(outcome.destinationCredit);
        expect(after.feeTo - before.feeTo, `${label}: feeTo credit`).toBe(outcome.feeToCredit);
        expect(await anvil.read<boolean>(relayer, relayerAbi, 'nonceUsed', [owner, o.nonce]), `${label}: nonce`).toBe(true);
        const swept = anvil.events(sweptAbi, tx.logs, relayer);
        expect(swept, `${label}: Swept event`).toHaveLength(1);
        expect(swept[0]?.args['amount'], `${label}: Swept.amount`).toBe(c.amount);
        expect(swept[0]?.args['fee'], `${label}: Swept.fee`).toBe(c.fee);
        tally.rules.set('success', (tally.rules.get('success') ?? 0) + 1);
        return 'success';
      });
    }

    it('production buildSweepTypedData domain hashes to the deployed DOMAIN_SEPARATOR()/eip712Domain(), and a signature over the production sweepDigest is accepted on-chain', async () => {
      const token = plain.get(6) as Address;
      const o = order(token, 1_000_000n, 3_000n);
      const td = buildSweepTypedData(CHAIN_ID, relayer, o);
      const own = hashTypedData({ domain: td.domain, types: sweepTypes, primaryType: 'Sweep', message: o });
      expect(sweepDigest(td)).toBe(own);

      // Domain separator: production domain (viem hashDomain and the manual chain-adapters hash) == deployed contract.
      const prodSeparator = hashDomain({ domain: { ...td.domain, chainId: BigInt(td.domain.chainId) }, types: { EIP712Domain: domainTypes } });
      expect(eip712DomainSeparator(td.domain), 'manual separator == viem hashDomain').toBe(prodSeparator);
      const sep = await anvil.read<Hex>(relayer, relayerAbi, 'DOMAIN_SEPARATOR');
      expect(sep, 'on-chain DOMAIN_SEPARATOR == production domain separator').toBe(prodSeparator);
      const dom = await anvil.read<readonly [Hex, string, string, bigint, Address, Hex, readonly bigint[]]>(relayer, relayerAbi, 'eip712Domain');
      expect(dom[1], 'eip712Domain().name').toBe(td.domain.name);
      expect(dom[2], 'eip712Domain().version').toBe(td.domain.version);
      expect(dom[3], 'eip712Domain().chainId').toBe(BigInt(td.domain.chainId));
      expect(dom[4].toLowerCase(), 'eip712Domain().verifyingContract').toBe(td.domain.verifyingContract.toLowerCase());

      // Digest: sign the raw production digest (no signer-side typed-data code); one mined sweep must accept it.
      const runSweep = async (digestTd: typeof td): Promise<Awaited<ReturnType<Anvil['send']>>> => {
        const signature = serializeSignature(await sign({ hash: sweepDigest(digestTd), privateKey: OWNER_PK }));
        await anvil.mint(token, owner, o.amount);
        await anvil.setBalance(owner, 10n ** 20n);
        await anvil.approve(token, owner, relayer, o.amount);
        await anvil.setBalance(owner, 0n);
        return anvil.send({ from: submitter, to: relayer, data: encodeFunctionData({ abi: relayerAbi, functionName: 'sweep', args: [tuple(o), signature] }) });
      };
      await anvil.isolated(async () => {
        const tx = await runSweep(td);
        expect(tx.status, `sweep over production digest: ${revertLabel(tx.revertData)}`).toBe('success');
        expect(await anvil.read<boolean>(relayer, relayerAbi, 'nonceUsed', [owner, o.nonce]), 'nonce consumed').toBe(true);
        expect(await anvil.tokenBalance(token, destination), 'destination credited').toBe(o.amount - o.fee);
        expect(await anvil.tokenBalance(token, feeTo), 'feeTo credited').toBe(o.fee);
      });
      // Negative control: a production digest over a different domain is rejected, so acceptance above is not vacuous.
      await anvil.isolated(async () => {
        const tx = await runSweep(buildSweepTypedData(CHAIN_ID + 1, relayer, o));
        expect(tx.status).toBe('reverted');
        expect(revertLabel(tx.revertData)).toBe('InvalidSignature');
      });
    });

    for (const d of [6, 18]) {
      const unit = 10n ** BigInt(d);
      const amounts: [bigint, bigint][] = [
        [1n, 0n], [1n, 1n], [1n, 2n], [0n, 0n], [2n, 1n], [2n, 2n], [3n, 1n], [3n, 2n], [3n, 3n],
        [unit, 0n], [unit, 1n], [unit, unit - 1n], [unit, unit], [unit, unit + 1n],
        [1_000n * unit, 25n * unit / 1000n], [1_000n * unit, 1_000n * unit - 1n], [1_000n * unit, 1_000n * unit],
        [2n ** 128n, 2n ** 128n - 1n], [2n ** 128n, 2n ** 128n], [2n ** 200n, 0n], [2n ** 200n, 2n ** 200n - 1n], [2n ** 200n, 2n ** 200n], [2n ** 255n, 2n ** 255n - 1n],
      ];

      it(`decimals=${String(d)}: amount/fee boundaries (fee = amount-1 ok, fee = amount reverts, fee 0 ok), plain allowance path`, async () => {
        const token = plain.get(d) as Address;
        const rules = new Set<string>();
        for (const [amount, fee] of amounts) rules.add(await sweepCase({ label: `d${String(d)} plain`, token, amount, fee, allowance: amount }));
        expect(rules.has('success')).toBe(true);
        expect(rules.has('FeeNotBelowAmount')).toBe(true);
      });

      it(`decimals=${String(d)}: 60 seeded random amount/fee pairs`, async () => {
        const token = plain.get(d) as Address;
        const rng = makeRng(SEED + BigInt(d));
        for (let i = 0; i < 60; i += 1) {
          const amount = rng.bits(1 + Number(rng.next64() % 200n));
          const k = rng.next64() % 5n;
          const fee = k === 0n ? 0n : k === 1n ? amount : k === 2n ? (amount === 0n ? 0n : amount - 1n) : rng.bits(Math.max(1, amount.toString(2).length)) % (amount + 2n);
          await sweepCase({ label: `d${String(d)} random#${String(i)}`, token, amount, fee, allowance: amount });
        }
      });

      it(`decimals=${String(d)}: insufficient balance and insufficient allowance revert with all-or-nothing`, async () => {
        const token = plain.get(d) as Address;
        for (const [amount, fee] of [[unit, 0n], [unit, unit / 100n], [400n, 1n], [2n, 1n]] as const) {
          expect(await sweepCase({ label: 'balance-1', token, amount, fee, ownerBalance: amount - 1n, allowance: amount })).toBe('InsufficientBalance');
          expect(await sweepCase({ label: 'balance=0', token, amount, fee, ownerBalance: 0n, allowance: amount })).toBe('InsufficientBalance');
          expect(await sweepCase({ label: 'allowance-1', token, amount, fee, allowance: amount - 1n })).toBe('InsufficientAllowance');
          expect(await sweepCase({ label: 'allowance=0', token, amount, fee })).toBe('InsufficientAllowance');
          expect(await sweepCase({ label: 'allowance>amount', token, amount, fee, allowance: amount + 1n })).toBe('success');
        }
      });

      it(`decimals=${String(d)}: permit path (permit value >= amount ok, < amount reverts, bad permit falls back to allowance)`, async () => {
        const token = permitTokens.get(d) as Address;
        for (const [amount, fee] of [[unit, 0n], [unit, unit - 1n], [unit, unit], [401n, 1n], [2n, 1n], [10n * unit, 25n * unit / 1000n]] as const) {
          const mk = (label: string, declared: bigint, signed: bigint, extra: Partial<SweepCase> = {}): Promise<string> =>
            sweepCase({ label: `d${String(d)} permit ${label}`, token, amount, fee, permit: { declared, signed }, ...extra });
          const feeOk = amount > fee;
          expect(await mk('value=amount', amount, amount)).toBe(feeOk ? 'success' : 'FeeNotBelowAmount');
          expect(await mk('value=amount+1', amount + 1n, amount + 1n)).toBe(feeOk ? 'success' : 'FeeNotBelowAmount');
          expect(await mk('value=max', 2n ** 256n - 1n, 2n ** 256n - 1n)).toBe(feeOk ? 'success' : 'FeeNotBelowAmount');
          // sweepCase already requires the label to be one of the oracle's violations. sweepWithPermit runs
          // _authorize (fee < amount) before the permit-value check, so the label is fixed by that order.
          expect(await mk('value=amount-1', amount - 1n, amount - 1n)).toBe(feeOk ? 'PermitBelowAmount' : 'FeeNotBelowAmount');
          // Declared value passes the contract's check but the signature covers less: permit is swallowed, allowance stays 0.
          expect(await mk('signed<declared', amount, amount - 1n)).toBe(feeOk ? 'InsufficientAllowance' : 'FeeNotBelowAmount');
          // ...unless the owner already approved enough, in which case the sweep still succeeds.
          expect(await mk('signed<declared+allowance', amount, amount - 1n, { allowance: amount })).toBe(feeOk ? 'success' : 'FeeNotBelowAmount');
          expect(await mk('balance-1', amount, amount, { ownerBalance: amount - 1n })).toBe(feeOk ? 'InsufficientBalance' : 'FeeNotBelowAmount');
        }
      });
    }

    it('relayer cannot alter amount, fee, destination, feeTo, token, deadline or nonce (signature rejects)', async () => {
      const token = plain.get(6) as Address;
      const other = syntheticAddress(0x99);
      const tampers: [string, (o: Order) => Order][] = [
        ['amount+1', (o) => ({ ...o, amount: o.amount + 1n })],
        ['amount-1', (o) => ({ ...o, amount: o.amount - 1n })],
        ['fee+1', (o) => ({ ...o, fee: o.fee + 1n })],
        ['fee-1', (o) => ({ ...o, fee: o.fee - 1n })],
        ['destination', (o) => ({ ...o, destination: other })],
        ['feeTo', (o) => ({ ...o, feeTo: other })],
        ['deadline', (o) => ({ ...o, deadline: o.deadline - 1n })],
        ['nonce', (o) => ({ ...o, nonce: o.nonce + 1n })],
      ];
      for (const [name, f] of tampers) {
        await sweepCase({ label: `tamper ${name}`, token, amount: 1_000_000n, fee: 5_000n, allowance: 2_000_000n, tamper: f });
      }
    });

    it('non-oracle guards: replayed nonce and expired order revert and move nothing', async () => {
      const token = plain.get(6) as Address;
      await anvil.isolated(async () => {
        await anvil.mint(token, owner, 2_000_000n);
        await anvil.setBalance(owner, 10n ** 20n);
        await anvil.approve(token, owner, relayer, 2_000_000n);
        await anvil.setBalance(owner, 0n);
        const o = order(token, 1_000_000n, 5_000n);
        const sig = await signOrder(o);
        const data = encodeFunctionData({ abi: relayerAbi, functionName: 'sweep', args: [tuple(o), sig] });
        expect((await anvil.send({ from: submitter, to: relayer, data })).status).toBe('success');
        const replay = await anvil.send({ from: submitter, to: relayer, data });
        expect(replay.status).toBe('reverted');
        expect(revertLabel(replay.revertData)).toBe('NonceAlreadyUsed');
        expect(await anvil.tokenBalance(token, owner)).toBe(1_000_000n);
        const late = { ...order(token, 1_000_000n, 5_000n), deadline: (await anvil.blockTimestamp()) - 1n };
        const lateData = encodeFunctionData({ abi: relayerAbi, functionName: 'sweep', args: [tuple(late), await signOrder(late)] });
        const before = await balances(token);
        const r = await anvil.send({ from: submitter, to: relayer, data: lateData });
        expect(r.status).toBe('reverted');
        expect(revertLabel(r.revertData)).toBe('Expired');
        expect(await balances(token)).toEqual(before);
        tally.signatureChecks += 2;
      });
    });

    it('non-oracle guards: zero/self addresses and inexact token deltas revert and move nothing', async () => {
      const token = plain.get(6) as Address;
      const amount = 1_000_000n;
      const fee = 5_000n;
      const cases: [string, (o: Order) => Order, string][] = [
        ['destination=0', (o) => ({ ...o, destination: ZERO }), 'ZeroAddress'],
        ['feeTo=0', (o) => ({ ...o, feeTo: ZERO }), 'ZeroAddress'],
        ['token=0', (o) => ({ ...o, token: ZERO }), 'ZeroAddress'],
        ['owner=0', (o) => ({ ...o, owner: ZERO }), 'ZeroAddress'],
        ['destination=relayer', (o) => ({ ...o, destination: relayer }), 'SelfAddress'],
        ['feeTo=relayer', (o) => ({ ...o, feeTo: relayer }), 'SelfAddress'],
        ['token=relayer', (o) => ({ ...o, token: relayer }), 'SelfAddress'],
        ['owner=relayer', (o) => ({ ...o, owner: relayer }), 'SelfAddress'],
      ];
      for (const [name, f, expected] of cases) {
        await anvil.isolated(async () => {
          await anvil.mint(token, owner, amount);
          await anvil.setBalance(owner, 10n ** 20n);
          await anvil.approve(token, owner, relayer, amount);
          await anvil.setBalance(owner, 0n);
          const o = f(order(token, amount, fee));
          const data = encodeFunctionData({ abi: relayerAbi, functionName: 'sweep', args: [tuple(o), await signOrder(o)] });
          const before = await balances(token);
          const r = await anvil.send({ from: submitter, to: relayer, data });
          expect(r.status, name).toBe('reverted');
          expect(revertLabel(r.revertData), name).toBe(expected);
          expect(await balances(token), name).toEqual(before);
          tally.signatureChecks += 1;
        });
      }
      // A 1%-burn token delivers less than the signed amounts: the exact-delta check must revert the whole sweep.
      await anvil.isolated(async () => {
        const fot = await anvil.deploy('FeeOnTransferToken');
        await anvil.mint(fot, owner, amount);
        await anvil.setBalance(owner, 10n ** 20n);
        await anvil.approve(fot, owner, relayer, amount);
        await anvil.setBalance(owner, 0n);
        const o = order(fot, amount, fee);
        const data = encodeFunctionData({ abi: relayerAbi, functionName: 'sweep', args: [tuple(o), await signOrder(o)] });
        const before = await balances(fot);
        const r = await anvil.send({ from: submitter, to: relayer, data });
        expect(r.status).toBe('reverted');
        expect(revertLabel(r.revertData)).toBe('UnexpectedBalanceDelta');
        expect(await balances(fot)).toEqual(before);
        tally.signatureChecks += 1;
      });
    });
  });
});
