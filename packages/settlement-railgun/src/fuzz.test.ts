/**
 * Property-based and seeded fuzz tests (fast-check, fixed seeds so failures replay). Case counts are summed in
 * `CASES` and the last test asserts the total is at least 10,000.
 */
import {
  InMemoryIntentJournal, SYNTHETIC_NOW, SettlementError, SettlementGuard, assertPreparedOperation, canTransition, createIntent, createNetworkPolicy,
  type SettlementState,
} from '@ghostpay/settlement-provider';
import { bech32m } from '@scure/base';
import fc from 'fast-check';
import { afterAll, describe, expect, it } from 'vitest';
import { decodeRailgunAddress } from './address.js';
import { checkShieldTx, checkTransact } from './calldata.js';
import { isRailgunError } from './errors.js';
import { CAPTURE } from './fixtures.testutil.js';
import { checkBalances, checkBroadcasterQuote, checkProved, checkReceipt, checkUnsignedTx, type ProvedTransact } from './port.js';
import {
  EXIT, FIX, FakeChain, PAYER_0ZK, PROXY, TOKEN, transferRules, unshieldRules, authorizeReviewed, capturedVerifier, fakePort, harness, lower, receiptOf, spendReceipt, syntheticDeployment, toUnsigned,
  transferProved, unshieldProved,
} from './testkit.testutil.js';
import { SNARK_SCALAR_FIELD, type Hex } from './util.js';
import { verifyTransactProof } from './verify.js';

const CASES: Record<string, number> = {};
const count = (k: string, n: number): number => {
  CASES[k] = n;
  return n;
};
afterAll(() => {
  const total = Object.values(CASES).reduce((a, b) => a + b, 0);
  console.log(`fuzz/property cases: ${JSON.stringify(CASES)} total=${String(total)}`);
});

const hexToBytes = (h: string): Uint8Array => Uint8Array.from(h.slice(2).match(/../g) ?? [], (b) => parseInt(b, 16));
const bytesToHex = (b: Uint8Array): Hex => `0x${Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')}`;
const flips = (len: number) => fc.uniqueArray(fc.record({ at: fc.nat({ max: len - 1 }), x: fc.integer({ min: 1, max: 255 }) }), { minLength: 1, maxLength: 4, selector: (f) => f.at });
const apply = (data: Hex, fl: readonly { at: number; x: number }[]): Hex => {
  const b = hexToBytes(data);
  for (const f of fl) b[f.at] = (b[f.at] as number) ^ f.x;
  return bytesToHex(b);
};
const onlyRailgun = (e: unknown): boolean => isRailgunError(e) || e instanceof SettlementError;

describe('seeded calldata mutation fuzz: no mutated spend survives static checks + proof verification', () => {
  for (const [kind, spend, rules, proved] of [
    ['transfer', CAPTURE.transfer, transferRules(), transferProved()],
    ['unshield', CAPTURE.unshield, unshieldRules(), unshieldProved()],
  ] as const) {
    it(`${kind}: 2,500 byte-flip mutations are all refused with adapter errors`, async () => {
      const base = toUnsigned(spend.transaction);
      const len = hexToBytes(base.data).length;
      const deps = { port: fakePort(), reader: new FakeChain(), verifier: capturedVerifier };
      const d = syntheticDeployment();
      const reasons = new Map<string, number>();
      await fc.assert(fc.asyncProperty(flips(len), async (fl) => {
        const data = apply(base.data, fl);
        const p: ProvedTransact = { ...(proved), transaction: { ...base, data } };
        try {
          const c = checkTransact({ ...base, data }, p, rules);
          await verifyTransactProof(deps, d, c);
        } catch (e) {
          if (!onlyRailgun(e)) return false;
          const r = isRailgunError(e) ? e.reason : e instanceof SettlementError ? e.code : 'x';
          reasons.set(r, (reasons.get(r) ?? 0) + 1);
          return true;
        }
        return false;
      }), { numRuns: count(`${kind}-mutation`, 2500), seed: kind === 'transfer' ? 0x5eed01 : 0x5eed02 });
      // The fuzz must reach the verifier as well as the decoder.
      expect(reasons.get('PROOF_INVALID') ?? 0).toBeGreaterThan(50);
      expect(reasons.get('CALLDATA_INVALID') ?? 0).toBeGreaterThan(50);
    }, 120_000);
  }

  it('shield: 2,000 mutations are refused unless they only touch the (locally unverifiable) note ciphertext', () => {
    const base = toUnsigned(CAPTURE.shield.transaction);
    const len = hexToBytes(base.data).length;
    // selector 4 + offset 32 + length 32 + preimage (npk, tokenType, tokenAddress, tokenSubID, value) 5 * 32 = 228.
    const CT_START = 228;
    const CT_END = CT_START + 4 * 32;
    expect(len).toBe(CT_END);
    const rules = { chainId: 31337, proxy: PROXY, token: TOKEN, amount: 1_000_000n, recipientMasterPublicKey: decodeRailgunAddress(PAYER_0ZK).masterPublicKey };
    fc.assert(fc.property(flips(len), (fl) => {
      try {
        checkShieldTx({ ...base, data: apply(base.data, fl) }, null, lower(CAPTURE.shield.random), rules);
      } catch (e) {
        return onlyRailgun(e);
      }
      return fl.every((f) => f.at >= CT_START && f.at < CT_END);
    }), { numRuns: count('shield-mutation', 2000), seed: 0x5eed03 });
  });
});

describe('0zk address decoder properties', () => {
  it('round trip: any version-1 payload with mpk in the field decodes to exactly its keys (1,500 runs)', () => {
    fc.assert(fc.property(fc.bigInt({ min: 1n, max: SNARK_SCALAR_FIELD - 1n }), fc.uint8Array({ minLength: 32, maxLength: 32 }), (mpk, vpk) => {
      const bytes = new Uint8Array(73);
      bytes[0] = 1;
      bytes.set(hexToBytes(`0x${mpk.toString(16).padStart(64, '0')}`), 1);
      // networkID 0xffffffffffffffff ("all chains"), first 7 bytes XOR "railgun" (engine bech32 encoding).
      bytes.set([...'railgun'].map((c) => 0xff ^ c.charCodeAt(0)), 33);
      bytes[40] = 0xff;
      bytes.set(vpk, 41);
      const addr = bech32m.encode('0zk', bech32m.toWords(bytes), 127);
      const out = decodeRailgunAddress(addr);
      return out.masterPublicKey === mpk && out.chain === 'all' && out.viewingPublicKey === bytesToHex(vpk);
    }), { numRuns: count('address-roundtrip', 1500), seed: 0x5eed04 });
  });
  it('arbitrary strings and single-character corruptions never decode to another key (1,500 runs)', () => {
    const good = PAYER_0ZK;
    const mpk = decodeRailgunAddress(good).masterPublicKey;
    fc.assert(fc.property(fc.oneof(fc.string({ maxLength: 140 }), fc.tuple(fc.nat({ max: good.length - 1 }), fc.constantFrom(...'qpzry9x8gf2tvdw0s3jn54khce6mua7l'.split(''))).map(([i, ch]) => good.slice(0, i) + ch + good.slice(i + 1))), (s) => {
      try {
        const out = decodeRailgunAddress(s);
        return s === good && out.masterPublicKey === mpk;
      } catch (e) {
        return isRailgunError(e) && e.reason === 'ADDRESS_INVALID';
      }
    }), { numRuns: count('address-corruption', 1500), seed: 0x5eed05 });
  });
});

describe('untrusted port output validators', () => {
  it('fc.anything() into every validator: valid output or a fixed adapter error, never a crash (1,000 runs)', () => {
    fc.assert(fc.property(fc.anything({ withBigInt: true, withNullPrototype: true, withTypedArray: true, withSparseArray: true }), (v) => {
      for (const f of [() => checkUnsignedTx(v, 31337), () => checkProved(v, 31337), () => checkBalances(v), () => checkReceipt(v), () => checkBroadcasterQuote(v)]) {
        try {
          f();
        } catch (e) {
          if (!isRailgunError(e)) return false;
        }
      }
      return true;
    }), { numRuns: count('validators-anything', 1000), seed: 0x5eed06 });
  });
});

const NOW = SYNTHETIC_NOW;
// R1: the factory is async and fully wired (wallet pin, content key, recovery gate, bound approval): the shared harness.
const provider = (chain = new FakeChain(), journal = new InMemoryIntentJournal(), wallet: 'payer' | 'payee' = 'payer') =>
  harness({ chain, journal, wallet, policy: createNetworkPolicy({ chainIds: [31337], assets: [FIX] }) });

describe('fee disclosure properties', () => {
  it('withdrawal quotes conserve value for any amount and on-chain fee (1,000 runs)', async () => {
    // R1: one provider over a shared fake chain (quotes read the fee from the chain each time) instead of one per run.
    const { provider: p, chain } = await provider();
    await fc.assert(fc.asyncProperty(fc.bigInt({ min: 1n, max: (1n << 120n) - 1n }), fc.integer({ min: 0, max: 25 }), async (amount, bps) => {
      chain.fees.unshieldFee = BigInt(bps);
      const i = createIntent({ providerId: 'railgun-v2', operation: 'withdrawal', submission: 'self-submission', chainId: 31337, asset: TOKEN, amount, recipient: EXIT, createdAt: NOW, expiresAt: NOW + 600 });
      const prepared = await (p.prepareWithdrawal as NonNullable<typeof p.prepareWithdrawal>)(i);
      assertPreparedOperation(prepared, i, prepared.intentDigest, p.descriptor, NOW);
      const fee = prepared.fees.components.find((c) => c.kind === 'protocol-unshield');
      return fee?.amount.kind === 'exact' && fee.amount.value === (amount * BigInt(bps)) / 10_000n && prepared.fees.netAmount === amount - fee.amount.value;
    }), { numRuns: count('fee-conservation', 1000), seed: 0x5eed07 });
  }, 120_000);
});

describe('reconcile state machine properties', () => {
  // R2 (REG-03/REG-05): the recorded hash and the proxy logs are read too, so a payment also confirms without a given hash,
  // and a spend is `failed` only when a final transaction with other outputs spent its notes (`superseded`).
  it('any chain observation leads to a legal journal state, fails a spend only when its notes were finally spent elsewhere, and never releases spent-unknown funds for retry (1,000 runs)', async () => {
    const p0 = await provider();
    const tIntent = createIntent({ providerId: 'railgun-v2', operation: 'private-transfer', submission: 'self-submission', chainId: 31337, asset: TOKEN, amount: 250_000n, recipient: CAPTURE.wallets.payee.railgunAddress, createdAt: NOW, expiresAt: NOW + 600 });
    await authorizeReviewed(p0, tIntent, { from: lower(CAPTURE.eoas.submitter) });
    const snapshot = await (await import('@ghostpay/settlement-provider')).intentDigest(tIntent);
    const steps = fc.array(fc.record({
      receipt: fc.constantFrom('none', 'success', 'reverted', 'foreign', 'superseded'), spent: fc.boolean(), depth: fc.integer({ min: 0, max: 4 }), withHash: fc.boolean(),
    }), { minLength: 1, maxLength: 5 });
    await fc.assert(fc.asyncProperty(steps, async (obs) => {
      const journal = new InMemoryIntentJournal();
      // Rebuild a submitted record in a fresh journal by re-authorizing with a fresh provider.
      const chain = new FakeChain();
      const h = await provider(chain, journal);
      const submittedAt = chain.block;
      const p = h.provider;
      await authorizeReviewed(h, tIntent, { from: lower(CAPTURE.eoas.submitter) });
      let prev: SettlementState = 'submitted';
      const hash = lower(CAPTURE.transfer.receipt.transactionHash);
      const spender = `0x${'0b'.repeat(32)}` as const;
      for (const o of obs) {
        chain.receipts.clear();
        chain.spent.clear();
        if (o.spent || o.receipt === 'success' || o.receipt === 'superseded') chain.spent.add(`0:${lower(CAPTURE.transfer.nullifiers[0] as string)}`);
        if (o.receipt === 'success') chain.receipts.set(hash, receiptOf(CAPTURE.transfer));
        if (o.receipt === 'reverted') chain.receipts.set(hash, receiptOf(CAPTURE.transfer, 'reverted'));
        if (o.receipt === 'foreign') chain.receipts.set(hash, { ...receiptOf(CAPTURE.unshield), transactionHash: hash });
        // The spender is searched from the submission block on; the captured receipt has its own (earlier) block.
        const block = o.receipt === 'superseded' ? submittedAt : BigInt(CAPTURE.transfer.receipt.blockNumber);
        if (o.receipt === 'superseded') {
          chain.receipts.set(spender, spendReceipt(spender, block, [[lower(CAPTURE.transfer.nullifiers[0] as string)]], [spender]));
          chain.txs.set(spender, { hash: spender, from: EXIT, to: PROXY, input: '0x00' });
        }
        chain.block = block + BigInt(o.depth) - 1n;
        const superseded = o.receipt === 'superseded' && o.depth >= 1;
        let r;
        try {
          r = await p.reconcile({ intentDigest: snapshot, ...(o.withHash ? { txHash: hash } : {}) });
        } catch (e) {
          if (!(isRailgunError(e) && e.reason === 'RECEIPT_INVALID' && o.receipt === 'foreign')) return false;
          continue;
        }
        if (r.state !== prev && !canTransition(prev, r.state) && !(prev === 'submitted' && r.state === 'confirmed')) return false;
        if (r.status === 'failed' && prev !== 'failed' && !superseded) return false;
        // R1 (W6-03/W6-10): a bound reverted spend with unspent nullifiers stays replayable, never `failed`.
        if (superseded && prev !== 'confirmed' && r.state !== 'failed') return false;
        if (r.status === 'confirmed' && o.receipt !== 'success' && prev !== 'confirmed') return false;
        prev = r.state;
      }
      const open = await new SettlementGuard(journal).open();
      return open.every((x) => x.record.state !== 'submitted' || x.interruption.mustReconcileBeforeRetry);
    }), { numRuns: count('reconcile-sequences', 1000), seed: 0x5eed08 });
  }, 180_000);
});

describe('fuzz budget', () => {
  it('at least 10,000 generated cases in total', () => {
    const total = Object.values(CASES).reduce((a, b) => a + b, 0);
    expect(total).toBeGreaterThanOrEqual(10_000);
  });
});
