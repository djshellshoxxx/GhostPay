// Campaign L has two parts, and only the second compares against production:
//  1. ORACLE SELF-CONSISTENCY (L-1..L-4): the ConservationLedger is oracle code (src/oracle/ledger.ts), not production. It is driven
//     with random sequences and checked after every step against an independent shadow model and a restated settlement rule. This finds
//     oracle bugs only; it proves nothing about production.
//  2. dedupeClaims DIFFERENTIAL (L-2): production duplicate handling (chain-adapters dedupeClaims / claimPairKey) against the oracle
//     ledger's credited set.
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
  | { readonly t: 'credit'; readonly id: string; readonly key: string; readonly net: bigint; readonly rel: 'arb' | 'exact' | 'half' | 'over' }
  /**
   * Replays an already-credited key (the `pick`-th, in credit order) to ANOTHER open invoice (the `pick`-th other one) when one exists,
   * else to `id`. Without it short sequences almost never offer one payment to a second invoice (L-2 is ledger-wide).
   */
  | { readonly t: 'recredit'; readonly id: string; readonly pick: number; readonly net: bigint; readonly rel: 'arb' | 'exact' | 'half' | 'over' }
  /** Router payment whose metadata net differs from the computed net: must revert with InvalidMetadata and change nothing. */
  | { readonly t: 'badmeta'; readonly payer: string; readonly stealth: string; readonly feeRecipient: string; readonly gross: bigint; readonly kind: 'plus1' | 'minus1' | 'zero' | 'max' };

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
  { arbitrary: fc.record({ t: fc.constant('credit' as const), id: fc.constantFrom(...INVOICES), key: fc.constantFrom(...KEYS), net: amountArb, rel: fc.constantFrom('arb' as const, 'exact' as const, 'half' as const, 'over' as const) }), weight: 6 },
  { arbitrary: fc.record({ t: fc.constant('recredit' as const), id: fc.constantFrom(...INVOICES), pick: fc.nat(6), net: amountArb, rel: fc.constantFrom('arb' as const, 'exact' as const, 'half' as const, 'over' as const) }), weight: 3 },
  { arbitrary: fc.record({ t: fc.constant('badmeta' as const), payer: acct, stealth: acct, feeRecipient: acct, gross: amountArb, kind: fc.constantFrom('plus1' as const, 'minus1' as const, 'zero' as const, 'max' as const) }), weight: 2 },
);

const initialArb = fc.tuple(...ACCOUNTS.map(() => fc.oneof(fc.constant(0n), fc.bigInt({ min: 0n, max: 10n ** 6n }), fc.bigInt({ min: 0n, max: 10n ** 24n }), fc.bigInt({ min: 0n, max: UINT256_MAX / 4n })))).map((vs) => Object.fromEntries(ACCOUNTS.map((a, i) => [a, vs[i] ?? 0n])));

interface Shadow {
  readonly balances: Map<string, bigint>;
  readonly invoices: Map<string, { expected: bigint; received: bigint }>;
  /** L-2 is ledger-wide: payment key -> the one invoice it was credited to (never per invoice). */
  readonly creditedTo: Map<string, string>;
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

/** What a sequence actually exercised; the campaign asserts every counter is non-zero so a dead branch cannot hide. */
interface SeqStats {
  routerSuccess: number;
  sweepSuccess: number;
  reverts: number;
  /** Same key replayed to the invoice it was already credited to (refused only because of the key). */
  dups: number;
  /** Key already credited to invoice X offered to a different open invoice Y with a positive amount (refused only because of the key). */
  crossInvoiceDups: number;
  credits: number;
  badMetadata: number;
  status: Record<'unpaid' | 'partial' | 'paid' | 'overpaid', number>;
}
const newSeqStats = (): SeqStats => ({ routerSuccess: 0, sweepSuccess: 0, reverts: 0, dups: 0, crossInvoiceDups: 0, credits: 0, badMetadata: 0, status: { unpaid: 0, partial: 0, paid: 0, overpaid: 0 } });

function runSequence(initial: Readonly<Record<string, bigint>>, ops: readonly Op[], acc: SeqStats): void {
  const ledger = new ConservationLedger(initial);
  const shadow: Shadow = { balances: new Map(ACCOUNTS.map((a) => [a, initial[a] ?? 0n] as const)), invoices: new Map(), creditedTo: new Map() };
  const supply = sum(shadow.balances);
  let reverts = 0;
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
        if (wantOk && expected !== null) shadow.invoices.set(op.id, { expected, received: 0n });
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
          acc.routerSuccess += 1;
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
          acc.sweepSuccess += 1;
        } else {
          reverts += 1;
          expect(sameBalances(snapshot(ledger), before), 'reverted sweep changed a balance').toBe(true);
        }
        break;
      }
      case 'credit':
      case 'recredit': {
        // a recredit with nothing credited yet falls back to an ordinary key; with no other open invoice it targets `id`
        const credited = [...shadow.creditedTo.keys()];
        const key = op.t === 'credit' ? op.key : credited[op.pick % Math.max(1, credited.length)] ?? KEYS[op.pick % KEYS.length] ?? 'k1';
        const others = [...shadow.invoices.keys()].filter((x) => x !== shadow.creditedTo.get(key));
        const id = op.t === 'credit' ? op.id : others[op.pick % Math.max(1, others.length)] ?? op.id;
        const inv = shadow.invoices.get(id);
        // `rel` makes the exact / partial / over-payment statuses reachable: the amount is stated relative to the expected net
        const net = inv === undefined || op.rel === 'arb' ? op.net : op.rel === 'exact' ? inv.expected : op.rel === 'half' ? inv.expected / 2n : inv.expected + 1n;
        const owner = shadow.creditedTo.get(key);
        const wantOk = inv !== undefined && net > 0n && owner === undefined;
        expect(ledger.credit(id, key, net), `${op.t}(${id}, ${key}) with key owned by ${owner ?? 'none'}`).toBe(wantOk);
        if (wantOk && inv !== undefined) {
          shadow.creditedTo.set(key, id);
          inv.received += net;
          acc.credits += 1;
        } else if (inv !== undefined && net > 0n && owner !== undefined) {
          // the offer was refused only because the key is already credited; count which kind of duplicate it was
          if (owner === id) acc.dups += 1;
          else acc.crossInvoiceDups += 1;
        }
        expect(sameBalances(snapshot(ledger), before), 'credit moved a balance').toBe(true);
        break;
      }
      case 'badmeta': {
        // The ledger model has no metadata input (its router path always carries the correct net), so the mismatched call is evaluated
        // against the oracle router rule and applied to the shadow: a revert, with no balance change on either side.
        const fee = op.gross > 0n ? oracleRouterFee(op.gross) : 0n;
        const net = op.gross - fee;
        const wrongNet = op.kind === 'plus1' ? net + 1n : op.kind === 'minus1' ? net - 1n : op.kind === 'zero' ? 0n : UINT256_MAX;
        const metadataNet = wrongNet === net || wrongNet < 0n ? net + 1n : wrongNet;
        const base = { gross: op.gross, minNet: 0n, payerBalance: before.get(op.payer) ?? 0n };
        const good = expectRouterPayment({ ...base, metadataNet: net });
        const bad = expectRouterPayment({ ...base, metadataNet });
        expect(metadataNet).not.toBe(net);
        if (op.gross > 0n && op.gross <= ORACLE_MAX_GROSS && metadataNet <= UINT256_MAX) {
          expect(bad.kind, `metadata ${metadataNet} != net ${net} must revert`).toBe('revert');
          if (bad.kind === 'revert') expect(bad.violations).toContain('InvalidMetadata');
          // when the payment would otherwise succeed, InvalidMetadata is the ONLY reason it reverts
          if (good.kind === 'success' && bad.kind === 'revert') expect(bad.violations).toEqual(['InvalidMetadata']);
          acc.badMetadata += 1;
        }
        expect(bad.kind === 'success', 'a mismatched-metadata payment must never succeed').toBe(false);
        expect(sameBalances(snapshot(ledger), before), 'mismatched metadata changed a balance').toBe(true);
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
    // L-2 / L-3: per-invoice received equals the sum of the credits whose key was first credited to it (ledger-wide); status follows the rule
    for (const [id, inv] of shadow.invoices) {
      expect(ledger.received(id), `received(${id})`).toBe(inv.received);
      expect(ledger.status(id), `status(${id})`).toBe(statusOf(inv.received, inv.expected));
      acc.status[statusOf(inv.received, inv.expected) as keyof SeqStats['status']] += 1;
    }
    expect(ledger.received('never-opened')).toBeNull();
    expect(ledger.status('never-opened')).toBeNull();
  }
  expect(ledger.reverted).toBe(reverts);
  acc.reverts += reverts;
}

describe('L-2/L-3/L-4 oracle self-consistency: ConservationLedger (oracle code) vs an independent shadow model (25,000 sequences full budget)', () => {
  it('after every step balances are conserved and non-negative, reverts (including mismatched metadata) change nothing, a payment key credits at most one invoice once (ledger-wide, not per invoice), status follows the rule; every branch is exercised', () => {
    const acc = newSeqStats();
    campaign('L-oracle-self-consistency-sequences', 140, 25_000, fc.tuple(initialArb, fc.array(opArb, { minLength: 1, maxLength: 40 })), ([initial, ops]) => {
      runSequence(initial, ops, acc);
    });
    expect(acc.routerSuccess, 'no router payment ever succeeded').toBeGreaterThan(0);
    expect(acc.sweepSuccess, 'no sweep ever succeeded').toBeGreaterThan(0);
    expect(acc.reverts, 'no router payment or sweep ever reverted').toBeGreaterThan(0);
    expect(acc.credits, 'no payment was ever credited').toBeGreaterThan(0);
    expect(acc.dups, 'no duplicate payment key was ever replayed').toBeGreaterThan(0);
    expect(acc.crossInvoiceDups, 'no payment key credited to one invoice was ever offered to another').toBeGreaterThan(0);
    expect(acc.badMetadata, 'no mismatched-metadata router step was checked').toBeGreaterThan(0);
    for (const s of ['unpaid', 'partial', 'paid', 'overpaid'] as const) expect(acc.status[s], `status ${s} never occurred`).toBeGreaterThan(0);
  });

  it('settlement walk: partial, exact, over-payment and duplicate discovery of the same payment (L-2, L-3)', () => {
    campaign('L-oracle-self-consistency-settlement-walk', 141, 5_000, fc.tuple(fc.bigInt({ min: 400n, max: 10n ** 20n }), fc.constantFrom<FeePolicy>('payer_pays', 'seller_pays'), fc.array(fc.tuple(fc.constantFrom(...KEYS), fc.bigInt({ min: 1n, max: 10n ** 20n })), { minLength: 1, maxLength: 12 })), ([amount, policy, pays]) => {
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

describe('L-2 dedupeClaims differential: production duplicate discovery vs the oracle ledger credited set (20,000 full budget)', () => {
  const logArb: fc.Arbitrary<LogSpec> = fc.record({
    pair: fc.integer({ min: 0, max: 3 }),
    blockHash: fc.constantFrom(...[1, 2, 3, 4].map((n) => hex(n * 7919, 64))),
    logIndex: fc.integer({ min: 0, max: 3 }),
    viaRouter: fc.boolean(),
  });

  it('one credit per distinct router log whatever the repetition, casing or order; non-router replays never credit', () => {
    const seen = { duplicates: 0, routerLogs: 0, nonRouterKept: 0, mixedPairs: 0 };
    campaign('L-dedupeClaims-differential', 142, 20_000, fc.tuple(fc.array(logArb, { minLength: 0, maxLength: 12 }), fc.array(fc.boolean(), { minLength: 12, maxLength: 12 }), fc.nat(5)), ([logs0, casing, repeats]) => {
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
      if (out.duplicates > 0) seen.duplicates += 1;
      if (oracleKeys.size > 0) seen.routerLogs += 1;
      if (nonRouterOut.length > 0) seen.nonRouterKept += 1;
      if (pairsWithRouter.size > 0 && [...pairsAll].some((k) => !pairsWithRouter.has(k))) seen.mixedPairs += 1;
      expect(dedupeClaims(out.items).items).toEqual(out.items);
      expect(dedupeClaims(out.items).duplicates).toBe(0);
      // order independence of what can be credited
      const reversed = dedupeClaims([...discovered].reverse()).items.filter((c) => c.viaRouter).map((c) => `${c.announcement.blockHash.toLowerCase()}:${String(c.announcement.logIndex)}`);
      expect(new Set(reversed)).toEqual(oracleKeys);
    });
    expect(seen.duplicates, 'no case produced a duplicate').toBeGreaterThan(0);
    expect(seen.routerLogs, 'no case carried a router log').toBeGreaterThan(0);
    expect(seen.nonRouterKept, 'no case kept a non-router item').toBeGreaterThan(0);
    expect(seen.mixedPairs, 'no case mixed router and non-router pairs').toBeGreaterThan(0);
  });
});
