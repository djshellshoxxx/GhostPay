// Campaign L: model-based stateful fuzz of ConservationLedger (L-1..L-4) plus a differential of production duplicate
// handling (chain-adapters dedupeClaims / claimPairKey) against the oracle ledger's credited set (L-2).
import { claimPairKey, dedupeClaims, type ClaimedPayment } from '@ghostpay/chain-adapters';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { ConservationLedger, expectedInvoiceNet, type FeePolicy } from '../oracle/ledger.js';
import { ORACLE_MAX_GROSS, expectRouterPayment, oracleRouterFee } from '../oracle/router.js';
import { UINT256_MAX } from '../oracle/spec.js';
import { expectSweep } from '../oracle/sweep.js';
import { campaign } from './campaign.testutil.js';

const ACCOUNTS = ['alice', 'bob', 'carol', 'feeRecipient', 'dest', 'feeTo', 'stealth1', 'stealth2'] as const;
const INVOICES = ['inv1', 'inv2', 'inv3', 'ghost'] as const;
const KEYS = ['k1', 'k2', 'k3', 'k4', 'k5', '0xhash:0', '0xhash:1'] as const;
const acct = fc.constantFrom(...ACCOUNTS);

const amountArb: fc.Arbitrary<bigint> = fc.oneof(
  { arbitrary: fc.constantFrom(0n, 1n, 2n, 399n, 400n, 401n, 10_000n), weight: 3 },
  { arbitrary: fc.bigInt({ min: 0n, max: 100_000n }), weight: 3 },
  { arbitrary: fc.bigInt({ min: 0n, max: 10n ** 24n }), weight: 2 },
  { arbitrary: fc.bigInt({ min: ORACLE_MAX_GROSS - 3n, max: ORACLE_MAX_GROSS + 3n }), weight: 1 },
  { arbitrary: fc.bigInt({ min: UINT256_MAX - 3n, max: UINT256_MAX + 3n }), weight: 1 },
);

type Op =
  | { readonly t: 'open'; readonly id: string; readonly amount: bigint; readonly policy: FeePolicy }
  | { readonly t: 'pay'; readonly payer: string; readonly stealth: string; readonly feeRecipient: string; readonly gross: bigint; readonly minNet: bigint; readonly allowance: bigint | undefined }
  | { readonly t: 'sweep'; readonly owner: string; readonly destination: string; readonly feeTo: string; readonly amount: bigint; readonly fee: bigint }
  | { readonly t: 'credit'; readonly id: string; readonly key: string; readonly net: bigint };

const opArb: fc.Arbitrary<Op> = fc.oneof(
  { arbitrary: fc.record({ t: fc.constant('open' as const), id: fc.constantFrom(...INVOICES), amount: amountArb, policy: fc.constantFrom<FeePolicy>('payer_pays', 'seller_pays') }), weight: 3 },
  {
    arbitrary: fc.record({
      t: fc.constant('pay' as const), payer: acct, stealth: acct, feeRecipient: acct, gross: amountArb,
      minNet: fc.oneof(fc.constant(0n), amountArb), allowance: fc.option(amountArb, { nil: undefined }),
    }),
    weight: 5,
  },
  { arbitrary: fc.record({ t: fc.constant('sweep' as const), owner: acct, destination: acct, feeTo: acct, amount: amountArb, fee: amountArb }), weight: 3 },
  { arbitrary: fc.record({ t: fc.constant('credit' as const), id: fc.constantFrom(...INVOICES), key: fc.constantFrom(...KEYS), net: amountArb }), weight: 5 },
);

const initialArb = fc.tuple(...ACCOUNTS.map(() => fc.oneof(fc.constant(0n), fc.bigInt({ min: 0n, max: 10n ** 6n }), fc.bigInt({ min: 0n, max: 10n ** 24n }), fc.bigInt({ min: 0n, max: UINT256_MAX / 4n })))).map((vs) => Object.fromEntries(ACCOUNTS.map((a, i) => [a, vs[i] ?? 0n])));

interface Shadow {
  readonly balances: Map<string, bigint>;
  readonly invoices: Map<string, { expected: bigint; received: bigint; keys: Set<string> }>;
}

const snapshot = (l: ConservationLedger): Map<string, bigint> => new Map(ACCOUNTS.map((a) => [a, l.balance(a)] as const));
const sameBalances = (a: ReadonlyMap<string, bigint>, b: ReadonlyMap<string, bigint>): boolean => ACCOUNTS.every((x) => a.get(x) === b.get(x));
const sum = (m: ReadonlyMap<string, bigint>): bigint => [...m.values()].reduce((s, v) => s + v, 0n);

/** Independent restatement of L-3 (not settlementStatus). */
function statusOf(received: bigint, expected: bigint): string {
  if (received === 0n) return 'unpaid';
  if (received < expected) return 'partial';
  if (received > expected) return 'overpaid';
  return 'paid';
}

function runSequence(initial: Readonly<Record<string, bigint>>, ops: readonly Op[]): { readonly reverts: number; readonly dups: number; readonly credits: number } {
  const ledger = new ConservationLedger(initial);
  const shadow: Shadow = { balances: new Map(ACCOUNTS.map((a) => [a, initial[a] ?? 0n] as const)), invoices: new Map() };
  const supply = sum(shadow.balances);
  let reverts = 0;
  let dups = 0;
  let credits = 0;
  const move = (from: string, to: string, amount: bigint): void => {
    shadow.balances.set(from, (shadow.balances.get(from) ?? 0n) - amount);
    shadow.balances.set(to, (shadow.balances.get(to) ?? 0n) + amount);
  };
  for (const op of ops) {
    const before = snapshot(ledger);
    const revertsBefore = ledger.reverted;
    const revertedBefore = reverts;
    switch (op.t) {
      case 'open': {
        const expected = expectedInvoiceNet(op.amount, op.policy);
        const wantOk = expected !== null && !shadow.invoices.has(op.id);
        expect(ledger.openInvoice(op.id, op.amount, op.policy)).toBe(wantOk);
        if (wantOk && expected !== null) shadow.invoices.set(op.id, { expected, received: 0n, keys: new Set() });
        // opening never touches balances (L-4)
        expect(sameBalances(snapshot(ledger), before)).toBe(true);
        break;
      }
      case 'pay': {
        const fee = op.gross > 0n ? oracleRouterFee(op.gross) : 0n;
        const out = expectRouterPayment({ gross: op.gross, minNet: op.minNet, metadataNet: op.gross - fee, payerBalance: before.get(op.payer) ?? 0n, ...(op.allowance === undefined ? {} : { allowance: op.allowance }) });
        const ok = ledger.routerPay({ payer: op.payer, stealth: op.stealth, feeRecipient: op.feeRecipient, gross: op.gross, minNet: op.minNet, ...(op.allowance === undefined ? {} : { allowance: op.allowance }) });
        expect(ok).toBe(out.kind === 'success');
        if (out.kind === 'success') {
          move(op.payer, op.feeRecipient, out.feeRecipientCredit);
          move(op.payer, op.stealth, out.stealthCredit);
          expect(out.feeRecipientCredit + out.stealthCredit).toBe(out.payerDebit);
        } else {
          reverts += 1;
          expect(sameBalances(snapshot(ledger), before), 'reverted router payment changed a balance').toBe(true);
        }
        break;
      }
      case 'sweep': {
        const out = expectSweep({ amount: op.amount, fee: op.fee, ownerBalance: before.get(op.owner) ?? 0n });
        const ok = ledger.sweep({ owner: op.owner, destination: op.destination, feeTo: op.feeTo, amount: op.amount, fee: op.fee });
        expect(ok).toBe(out.kind === 'success');
        if (out.kind === 'success') {
          move(op.owner, op.destination, out.destinationCredit);
          move(op.owner, op.feeTo, out.feeToCredit);
          expect(out.destinationCredit + out.feeToCredit).toBe(out.ownerDebit);
        } else {
          reverts += 1;
          expect(sameBalances(snapshot(ledger), before), 'reverted sweep changed a balance').toBe(true);
        }
        break;
      }
      case 'credit': {
        const inv = shadow.invoices.get(op.id);
        const wantOk = inv !== undefined && op.net > 0n && !inv.keys.has(op.key);
        expect(ledger.credit(op.id, op.key, op.net)).toBe(wantOk);
        if (wantOk && inv !== undefined) {
          inv.keys.add(op.key);
          inv.received += op.net;
          credits += 1;
        } else if (inv?.keys.has(op.key) === true) dups += 1;
        expect(sameBalances(snapshot(ledger), before), 'credit moved a balance').toBe(true);
        break;
      }
    }
    // reverted counter moves only for reverted router/sweep steps
    expect(ledger.reverted - revertsBefore, 'reverted counter').toBe(reverts - revertedBefore);
    // L-4: conservation and non-negativity after every step, against the shadow model
    ledger.assertInvariants();
    const now = snapshot(ledger);
    expect(sameBalances(now, shadow.balances), 'ledger balances diverged from the shadow model').toBe(true);
    expect(sum(now)).toBe(supply);
    for (const v of now.values()) expect(v >= 0n).toBe(true);
    // L-2 / L-3: per-invoice received equals the sum of first credits per key; status follows the explicit rule
    for (const [id, inv] of shadow.invoices) {
      expect(ledger.received(id), `received(${id})`).toBe(inv.received);
      expect(ledger.status(id), `status(${id})`).toBe(statusOf(inv.received, inv.expected));
    }
    expect(ledger.received('never-opened')).toBeNull();
    expect(ledger.status('never-opened')).toBeNull();
  }
  expect(ledger.reverted).toBe(reverts);
  return { reverts, dups, credits };
}

describe('L-2/L-3/L-4 stateful conservation ledger (25,000 sequences full budget)', () => {
  it('after every step balances are conserved and non-negative, reverts change nothing, duplicate payment keys credit once, status follows the rule', () => {
    campaign('L-ledger-sequences', 140, 25_000, fc.tuple(initialArb, fc.array(opArb, { minLength: 1, maxLength: 40 })), ([initial, ops]) => {
      runSequence(initial, ops);
    });
  });

  it('settlement walk: partial, exact, over-payment and duplicate discovery of the same payment (L-2, L-3)', () => {
    campaign('L-settlement-walk', 141, 5_000, fc.tuple(fc.bigInt({ min: 400n, max: 10n ** 20n }), fc.constantFrom<FeePolicy>('payer_pays', 'seller_pays'), fc.array(fc.tuple(fc.constantFrom(...KEYS), fc.bigInt({ min: 1n, max: 10n ** 20n })), { minLength: 1, maxLength: 12 })), ([amount, policy, pays]) => {
      const l = new ConservationLedger({});
      expect(l.openInvoice('i', amount, policy)).toBe(true);
      const expected = expectedInvoiceNet(amount, policy);
      expect(expected).not.toBeNull();
      expect(l.status('i')).toBe('unpaid');
      const seen = new Set<string>();
      let received = 0n;
      for (const [k, net] of pays) {
        l.credit('i', k, net);
        l.credit('i', k, net); // immediate duplicate discovery
        if (!seen.has(k)) {
          seen.add(k);
          received += net;
        }
        expect(l.received('i')).toBe(received);
        expect(l.status('i')).toBe(statusOf(received, expected ?? 0n));
      }
    });
  });
});

// ---- production duplicate handling vs the oracle credited set ---------------------------------------------------------
interface LogSpec {
  readonly pair: number;
  readonly blockHash: string;
  readonly logIndex: number;
  readonly viaRouter: boolean;
}
const hex = (n: number, len: number): string => n.toString(16).padStart(len, '0');
const addressOf = (pair: number, upper: boolean): string => `0x${upper ? hex(pair + 1, 40).toUpperCase() : hex(pair + 1, 40)}`.replace('0X', '0x');
const keyOfPair = (pair: number): string => `0x02${hex(pair + 1, 64)}`;

function toClaim(log: LogSpec, upper: boolean): ClaimedPayment {
  const blockNumber = BigInt(Number.parseInt(log.blockHash, 16));
  return {
    stealthAddress: addressOf(log.pair, upper),
    viaRouter: log.viaRouter,
    metadata: undefined,
    announcement: {
      schemeId: 1n,
      stealthAddress: addressOf(log.pair, upper),
      ephemeralPublicKey: upper ? keyOfPair(log.pair).toUpperCase().replace('0X', '0x') : keyOfPair(log.pair),
      metadata: '0x',
      caller: '0x0000000000000000000000000000000000000001',
      blockNumber,
      blockHash: `0x${upper ? log.blockHash.toUpperCase() : log.blockHash}`,
      logIndex: log.logIndex,
      id: `0x${log.blockHash}:${String(log.logIndex)}`,
    },
  } as unknown as ClaimedPayment;
}

describe('L-2 production duplicate discovery vs the oracle ledger credited set (20,000 full budget)', () => {
  const logArb: fc.Arbitrary<LogSpec> = fc.record({
    pair: fc.integer({ min: 0, max: 3 }),
    blockHash: fc.constantFrom(...[1, 2, 3, 4].map((n) => hex(n * 7919, 64))),
    logIndex: fc.integer({ min: 0, max: 3 }),
    viaRouter: fc.boolean(),
  });

  it('one credit per distinct router log whatever the repetition, casing or order; non-router replays never credit', () => {
    campaign('L-dedupe-vs-ledger', 142, 20_000, fc.tuple(fc.array(logArb, { minLength: 0, maxLength: 12 }), fc.array(fc.boolean(), { minLength: 12, maxLength: 12 }), fc.nat(5)), ([logs0, casing, repeats]) => {
      // A log is one on-chain event: it has exactly one (pair, router flag); keep the first spec per (blockHash, logIndex).
      const universe = new Map<string, LogSpec>();
      for (const l of logs0) if (!universe.has(`${l.blockHash}:${String(l.logIndex)}`)) universe.set(`${l.blockHash}:${String(l.logIndex)}`, l);
      const discovered: ClaimedPayment[] = [];
      [...universe.values()].forEach((l, i) => {
        for (let r = 0; r <= repeats % 3; r += 1) discovered.push(toClaim(l, casing[(i + r) % casing.length] === true));
      });
      // oracle: the ledger credits each router payment (txhash/log identity) once
      const ledger = new ConservationLedger({});
      expect(ledger.openInvoice('inv', 10n ** 9n, 'payer_pays')).toBe(true);
      const oracleKeys = new Set<string>();
      for (const c of discovered) {
        if (!c.viaRouter) continue;
        const key = `${c.announcement.blockHash.toLowerCase()}:${String(c.announcement.logIndex)}`;
        oracleKeys.add(key);
        ledger.credit('inv', key, 1n);
      }
      expect(ledger.received('inv')).toBe(BigInt(oracleKeys.size));

      const out = dedupeClaims(discovered);
      const routerOut = out.items.filter((c) => c.viaRouter);
      const prodKeys = routerOut.map((c) => `${c.announcement.blockHash.toLowerCase()}:${String(c.announcement.logIndex)}`);
      // production credits a distinct router log once: same count and same set as the oracle ledger
      expect(new Set(prodKeys).size, 'production kept a router log twice').toBe(prodKeys.length);
      expect(prodKeys.length).toBe(oracleKeys.size);
      expect(new Set(prodKeys)).toEqual(oracleKeys);
      // crediting production's output through a fresh oracle ledger reproduces the same total
      const fresh = new ConservationLedger({});
      fresh.openInvoice('inv', 10n ** 9n, 'payer_pays');
      for (const c of routerOut) fresh.credit('inv', `${c.announcement.blockHash.toLowerCase()}:${String(c.announcement.logIndex)}`, 1n);
      expect(fresh.received('inv')).toBe(ledger.received('inv'));
      // a pair with no router claim keeps exactly one (unverified) item; a pair with a router claim keeps no non-router item
      const pairsWithRouter = new Set(discovered.filter((c) => c.viaRouter).map(claimPairKey));
      const pairsAll = new Set(discovered.map(claimPairKey));
      const nonRouterOut = out.items.filter((c) => !c.viaRouter);
      expect(nonRouterOut.length).toBe(pairsAll.size - pairsWithRouter.size);
      for (const c of nonRouterOut) expect(pairsWithRouter.has(claimPairKey(c))).toBe(false);
      // accounting and idempotence
      expect(out.duplicates).toBe(discovered.length - out.items.length);
      expect(dedupeClaims(out.items).items).toEqual(out.items);
      expect(dedupeClaims(out.items).duplicates).toBe(0);
      // order independence of what can be credited
      const reversed = dedupeClaims([...discovered].reverse()).items.filter((c) => c.viaRouter).map((c) => `${c.announcement.blockHash.toLowerCase()}:${String(c.announcement.logIndex)}`);
      expect(new Set(reversed)).toEqual(oracleKeys);
    });
  });
});
