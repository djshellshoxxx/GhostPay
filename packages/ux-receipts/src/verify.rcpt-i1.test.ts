import { afterEach, describe, expect, it, vi } from 'vitest';
import { createReceipt, PRESETS } from './disclose.js';
import { record, RECIPIENT, SENDER } from './fixtures.testutil.js';
import { verifyReceipt, type ChainFacts, type ChainLookupResult, type ChainVerifier, type VerifyOptions } from './verify.js';

const BLOCK_HASH = `0x${'ab'.repeat(32)}`;
const CONTRACT = '0x0000000000000000000000000000000000000001';

const verifierFor = (response: unknown): ChainVerifier => ({
  lookup: () => Promise.resolve(response as ChainLookupResult),
});

afterEach(() => {
  vi.useRealTimers();
});

describe('RCPT-I1 verifyReceipt timeout, confirmations, and extended ChainFacts', () => {
  describe('lookupTimeoutMs', () => {
    it('returns unavailable when lookup exceeds lookupTimeoutMs and clears the timer with no unhandled rejection', async () => {
      vi.useFakeTimers();
      const receipt = await createReceipt(record(), PRESETS.full);
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown): void => { unhandled.push(reason); };
      process.on('unhandledRejection', onUnhandled);
      let rejectLate!: (err: Error) => void;
      let markStarted!: () => void;
      const lookupStarted = new Promise<void>((resolve) => { markStarted = resolve; });
      try {
        const pending = verifyReceipt(receipt, {
          lookupTimeoutMs: 50,
          verifier: {
            lookup: () => {
              markStarted();
              return new Promise<ChainLookupResult>((_resolve, reject) => { rejectLate = reject; });
            },
          },
        });
        await lookupStarted;
        await vi.advanceTimersByTimeAsync(60);
        const report = await pending;
        expect(report.chain.status).toBe('unavailable');
        expect(report.verdict).toBe('self_consistent_unverified');
        expect(report.caveats).toContain('chain_unavailable');
        expect(vi.getTimerCount()).toBe(0);

        // Late rejection after timeout must not leak an unhandledRejection.
        rejectLate(new Error('late provider error'));
        await Promise.resolve();
        await Promise.resolve();
        expect(unhandled).toEqual([]);
      } finally {
        process.off('unhandledRejection', onUnhandled);
      }
    });

    it('clears the timer when lookup settles before lookupTimeoutMs', async () => {
      vi.useFakeTimers();
      const receipt = await createReceipt(record(), PRESETS.full);
      const pending = verifyReceipt(receipt, {
        lookupTimeoutMs: 5_000,
        verifier: verifierFor({ status: 'found', facts: { confirmed: true, amountBase: '1500000' } }),
      });
      await vi.advanceTimersByTimeAsync(0);
      const report = await pending;
      expect(report.chain.status).toBe('confirmed');
      expect(vi.getTimerCount()).toBe(0);
    });

    it('clears the timer when lookup rejects before lookupTimeoutMs', async () => {
      vi.useFakeTimers();
      const receipt = await createReceipt(record(), PRESETS.full);
      const pending = verifyReceipt(receipt, {
        lookupTimeoutMs: 5_000,
        verifier: { lookup: () => Promise.reject(new Error('boom')) },
      });
      await vi.advanceTimersByTimeAsync(0);
      const report = await pending;
      expect(report.chain.status).toBe('unavailable');
      expect(vi.getTimerCount()).toBe(0);
    });

    it('does not leave a timer when lookup throws synchronously', async () => {
      vi.useFakeTimers();
      const receipt = await createReceipt(record(), PRESETS.full);
      const pending = verifyReceipt(receipt, {
        lookupTimeoutMs: 5_000,
        verifier: {
          lookup: () => { throw new Error('sync boom'); },
        },
      });
      await vi.advanceTimersByTimeAsync(0);
      const report = await pending;
      expect(report.chain.status).toBe('unavailable');
      expect(vi.getTimerCount()).toBe(0);
    });

    it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 2_147_483_648])(
      'ignores invalid lookupTimeoutMs=%s instead of timing out immediately',
      async (lookupTimeoutMs) => {
        const receipt = await createReceipt(record(), PRESETS.full);
        const report = await verifyReceipt(receipt, {
          lookupTimeoutMs,
          verifier: verifierFor({ status: 'found', facts: { confirmed: true, amountBase: '1500000' } }),
        });
        expect(report.chain.status).toBe('confirmed');
      },
    );
  });

  describe('minConfirmations', () => {
    it('returns unconfirmed when confirmations are below minConfirmations', async () => {
      const receipt = await createReceipt(record(), PRESETS.full);
      const report = await verifyReceipt(receipt, {
        minConfirmations: 6,
        verifier: verifierFor({
          status: 'found',
          facts: { confirmed: true, amountBase: '1500000', confirmations: 5 },
        }),
      });
      expect(report.chain.status).toBe('unconfirmed');
      expect(report.verdict).toBe('chain_problem');
    });

    it('returns unconfirmed when minConfirmations is set and confirmations fact is missing (fail-safe)', async () => {
      const receipt = await createReceipt(record(), PRESETS.full);
      const report = await verifyReceipt(receipt, {
        minConfirmations: 6,
        verifier: verifierFor({
          status: 'found',
          facts: { confirmed: true, amountBase: '1500000' },
        }),
      });
      expect(report.chain.status).toBe('unconfirmed');
      expect(report.verdict).toBe('chain_problem');
    });

    it('returns unconfirmed when minConfirmations is 0 and confirmations fact is missing', async () => {
      const receipt = await createReceipt(record(), PRESETS.full);
      const report = await verifyReceipt(receipt, {
        minConfirmations: 0,
        verifier: verifierFor({
          status: 'found',
          facts: { confirmed: true, amountBase: '1500000' },
        }),
      });
      expect(report.chain.status).toBe('unconfirmed');
      expect(report.verdict).toBe('chain_problem');
    });

    it.each([
      [6, 6],
      [6, 12],
      [0, 0],
    ])('confirms when minConfirmations=%d and confirmations=%d', async (minConfirmations, confirmations) => {
      const receipt = await createReceipt(record(), PRESETS.full);
      const report = await verifyReceipt(receipt, {
        minConfirmations,
        verifier: verifierFor({
          status: 'found',
          facts: { confirmed: true, amountBase: '1500000', confirmations },
        }),
      });
      expect(report.chain.status).toBe('confirmed');
      expect(report.verdict).toBe('chain_confirmed');
    });

    it('keeps mismatch precedence over insufficient confirmations', async () => {
      const receipt = await createReceipt(record(), PRESETS.full);
      const report = await verifyReceipt(receipt, {
        minConfirmations: 6,
        verifier: verifierFor({
          status: 'found',
          facts: { confirmed: true, amountBase: '999', confirmations: 1 },
        }),
      });
      expect(report.chain.status).toBe('mismatch');
      expect(report.chain.mismatches).toContain('amount');
    });

    it.each([-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1])(
      'fails closed as unavailable without calling lookup for invalid minConfirmations=%s',
      async (minConfirmations) => {
        const receipt = await createReceipt(record(), PRESETS.full);
        const lookup = vi.fn(() => Promise.resolve<ChainLookupResult>({
          status: 'found',
          facts: { confirmed: true, amountBase: '1500000', confirmations: 100 },
        }));
        const report = await verifyReceipt(receipt, { minConfirmations, verifier: { lookup } });
        expect(report.chain.status).toBe('unavailable');
        expect(report.verdict).toBe('self_consistent_unverified');
        expect(lookup).not.toHaveBeenCalled();
      },
    );

    it('snapshots minConfirmations before hashing yields', async () => {
      const receipt = await createReceipt(record(), PRESETS.full);
      const opts: { verifier: ChainVerifier; minConfirmations: number } = {
        minConfirmations: 6,
        verifier: verifierFor({
          status: 'found',
          facts: { confirmed: true, amountBase: '1500000', confirmations: 2 },
        }),
      };
      const pending = verifyReceipt(receipt, opts);
      opts.minConfirmations = 1;
      expect((await pending).chain.status).toBe('unconfirmed');
    });

    it('fails closed when minConfirmations getter throws', async () => {
      const receipt = await createReceipt(record(), PRESETS.full);
      const opts: VerifyOptions = {
        verifier: verifierFor({ status: 'found', facts: { confirmed: true, amountBase: '1500000', confirmations: 10 } }),
        get minConfirmations(): number { throw new Error('bad option'); },
      };
      const report = await verifyReceipt(receipt, opts);
      expect(report.chain.status).toBe('unavailable');
      expect(report.caveats).toContain('chain_unavailable');
    });
  });

  describe('extended ChainFacts validation, comparison, and RCPT-L2 single-read snapshot', () => {
    it.each([
      ['negative confirmations', { confirmed: true, confirmations: -1 }],
      ['float confirmations', { confirmed: true, confirmations: 1.5 }],
      ['NaN confirmations', { confirmed: true, confirmations: Number.NaN }],
      ['Infinity confirmations', { confirmed: true, confirmations: Number.POSITIVE_INFINITY }],
      ['unsafe int confirmations', { confirmed: true, confirmations: Number.MAX_SAFE_INTEGER + 1 }],
      ['string confirmations', { confirmed: true, confirmations: '6' }],
      ['null confirmations', { confirmed: true, confirmations: null }],
      ['non-string blockHash', { confirmed: true, blockHash: 123 }],
      ['null blockHash', { confirmed: true, blockHash: null }],
      ['negative assetDecimals', { confirmed: true, assetDecimals: -1 }],
      ['too-large assetDecimals', { confirmed: true, assetDecimals: 37 }],
      ['float assetDecimals', { confirmed: true, assetDecimals: 6.5 }],
      ['NaN assetDecimals', { confirmed: true, assetDecimals: Number.NaN }],
      ['string assetDecimals', { confirmed: true, assetDecimals: '6' }],
      ['non-string assetContract', { confirmed: true, assetContract: 42 }],
      ['null assetContract', { confirmed: true, assetContract: null }],
    ])('returns unavailable for malformed %s', async (_label, facts) => {
      const receipt = await createReceipt(record(), PRESETS.full);
      const report = await verifyReceipt(receipt, {
        verifier: verifierFor({ status: 'found', facts }),
      });
      expect(report.chain.status).toBe('unavailable');
      expect(report.verdict).toBe('self_consistent_unverified');
      expect(report.caveats).toContain('chain_unavailable');
    });

    it('matches assetDecimals when equal and flags mismatch when different', async () => {
      const receipt = await createReceipt(record(), PRESETS.full);
      const ok = await verifyReceipt(receipt, {
        verifier: verifierFor({
          status: 'found',
          facts: { confirmed: true, amountBase: '1500000', assetSymbol: 'USDC', assetDecimals: 6 },
        }),
      });
      expect(ok.chain.status).toBe('confirmed');
      expect(ok.chain.matched).toContain('assetDecimals');
      expect(ok.chain.mismatches).toEqual([]);

      const bad = await verifyReceipt(receipt, {
        verifier: verifierFor({
          status: 'found',
          facts: { confirmed: true, amountBase: '1500000', assetSymbol: 'USDC', assetDecimals: 18 },
        }),
      });
      expect(bad.chain.status).toBe('mismatch');
      expect(bad.verdict).toBe('chain_problem');
      expect(bad.chain.mismatches).toContain('assetDecimals');
    });

    it('accepts valid blockHash and assetContract strings without breaking strict AssetInfo validation', async () => {
      const receipt = await createReceipt(record(), PRESETS.full);
      const facts: ChainFacts = {
        confirmed: true,
        amountBase: '1500000',
        assetSymbol: 'USDC',
        confirmations: 10,
        blockHash: BLOCK_HASH,
        assetDecimals: 6,
        assetContract: CONTRACT,
      };
      const report = await verifyReceipt(receipt, { verifier: verifierFor({ status: 'found', facts }) });
      expect(report.chain.status).toBe('confirmed');
      expect(report.verdict).toBe('chain_confirmed');
    });

    it('reads every ChainFacts accessor including confirmations, blockHash, assetDecimals, assetContract exactly once', async () => {
      const reads = new Map<string, number>();
      const counted = <T extends object>(label: string, target: T): T => {
        const out: Record<string, unknown> = {};
        for (const key of Object.keys(target)) {
          Object.defineProperty(out, key, {
            enumerable: true,
            get(): unknown {
              reads.set(`${label}.${key}`, (reads.get(`${label}.${key}`) ?? 0) + 1);
              return (target as Record<string, unknown>)[key];
            },
          });
        }
        return out as T;
      };
      const facts = counted('facts', {
        confirmed: true,
        amountBase: '1500000',
        assetSymbol: 'USDC',
        sender: SENDER,
        recipient: RECIPIENT,
        confirmations: 6,
        blockHash: BLOCK_HASH,
        assetDecimals: 6,
        assetContract: CONTRACT,
      });
      const lookup = counted('lookup', { status: 'found', facts });
      const receipt = await createReceipt(record(), PRESETS.full);
      const report = await verifyReceipt(receipt, {
        minConfirmations: 6,
        verifier: verifierFor(lookup),
      });
      expect(report.chain.status).toBe('confirmed');
      expect([...reads.keys()].sort()).toEqual([
        'facts.amountBase',
        'facts.assetContract',
        'facts.assetDecimals',
        'facts.assetSymbol',
        'facts.blockHash',
        'facts.confirmations',
        'facts.confirmed',
        'facts.recipient',
        'facts.sender',
        'lookup.facts',
        'lookup.status',
      ]);
      for (const [name, count] of reads) {
        expect({ name, count }).toEqual({ name, count: 1 });
      }
    });

    it.each(['confirmations', 'blockHash', 'assetDecimals', 'assetContract'] as const)(
      'treats a throwing %s getter as unavailable',
      async (property) => {
        const facts: Record<string, unknown> = { confirmed: true, amountBase: '1500000' };
        Object.defineProperty(facts, property, {
          enumerable: true,
          get(): never { throw new Error('adapter getter failed'); },
        });
        const receipt = await createReceipt(record(), PRESETS.full);
        const report = await verifyReceipt(receipt, { verifier: verifierFor({ status: 'found', facts }) });
        expect(report.chain.status).toBe('unavailable');
      },
    );

    it('does not return chain_confirmed when only asset symbol and decimals match', async () => {
      const receipt = await createReceipt(record(), PRESETS.full);
      const report = await verifyReceipt(receipt, {
        verifier: verifierFor({ status: 'found', facts: { confirmed: true, assetSymbol: 'USDC', assetDecimals: 6 } }),
      });
      expect(report.chain.status).toBe('tx_exists_only');
      expect(report.verdict).toBe('self_consistent_unverified');
      expect(report.caveats).toContain('tx_exists_but_unmatched');
    });

    it('rejects contradictory confirmed:true with confirmations:0 when minConfirmations is omitted', async () => {
      const receipt = await createReceipt(record(), PRESETS.full);
      const report = await verifyReceipt(receipt, {
        verifier: verifierFor({ status: 'found', facts: { confirmed: true, amountBase: '1500000', confirmations: 0 } }),
      });
      expect(report.chain.status).toBe('unconfirmed');
      expect(report.verdict).toBe('chain_problem');
    });

    it('treats blank blockHash and truncated adapter sender as unavailable', async () => {
      const receipt = await createReceipt(record(), PRESETS.full);
      const blankHash = await verifyReceipt(receipt, {
        verifier: verifierFor({ status: 'found', facts: { confirmed: true, amountBase: '1500000', blockHash: '   ' } }),
      });
      expect(blankHash.chain.status).toBe('unavailable');
      const truncatedSender = await verifyReceipt(receipt, {
        verifier: verifierFor({ status: 'found', facts: { confirmed: true, amountBase: '1500000', sender: '0x1234...abcd' } }),
      });
      expect(truncatedSender.chain.status).toBe('unavailable');
    });

    it.each([
      { nowMs: Number.NaN },
      { nowMs: 1_000, maxSkewMs: -1 },
      { nowMs: 1_000, maxSkewMs: Number.POSITIVE_INFINITY },
    ])('rejects invalid time options instead of bypassing future-date checks: %j', async (options) => {
      const receipt = await createReceipt(record(), PRESETS.full);
      const report = await verifyReceipt(receipt, options);
      expect(report.verdict).toBe('invalid');
      expect(report.selfConsistent).toBe(false);
    });
  });
});
