import fc from 'fast-check';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createReceipt, PRESETS } from './disclose.js';
import { record, RECIPIENT, SENDER } from './fixtures.testutil.js';
import { renderJson } from './render.js';
import type { Receipt } from './types.js';
import {
  verifyReceipt,
  type ChainLookupResult,
  type ChainStatus,
  type VerificationReport,
  type Verdict,
} from './verify.js';

// This package verifies unsigned digests and injected chain facts. None of these cases establishes seller identity.
const SEED = 0x0c100001;
const GENERATED_CASES = 10_000;
const OPERATIONS_PER_LEVEL = 2_000;
const LEVELS = [1, 2, 5, 10, 25] as const;
const CHAIN = 'eip155:11155111';
const ADAPTER_DETAIL = 'synthetic-adapter-detail-must-not-escape';
const txHash = (id: number): string => `0x${id.toString(16).padStart(64, '0')}`;

async function corpus(): Promise<Receipt[]> {
  return Promise.all(Array.from({ length: 16 }, (_, id) => createReceipt(record({
    chain: CHAIN,
    txHash: txHash(id + 1),
    amountBase: String(1_000 + id),
    memo: `synthetic-c10-memo-${id}`,
  }), PRESETS.full)));
}

function checkReport(report: VerificationReport, status: ChainStatus, verdict: Verdict): void {
  expect(report.chain.status).toBe(status);
  expect(report.verdict).toBe(verdict);
  expect(report.caveats).toContain('digest_not_signature');
  expect(JSON.stringify(report)).not.toContain(ADAPTER_DETAIL);
  expect(JSON.stringify(report)).not.toContain('synthetic-c10-memo-');
}

afterEach(() => { vi.unstubAllGlobals(); });

describe('C10 unsigned receipt generated boundaries and bounded concurrency', () => {
  it('checks 10,000 seeded lookup, mutation, failure and digest-boundary cases', async () => {
    const receipts = await corpus();
    const fetch = vi.fn((): never => { throw new Error('unexpected network request'); });
    vi.stubGlobal('fetch', fetch);
    const counts = Array<number>(12).fill(0);
    let queries = 0;
    let completed = 0;
    await fc.assert(fc.asyncProperty(
      fc.integer({ min: 0, max: receipts.length - 1 }),
      fc.integer({ min: 0, max: counts.length - 1 }),
      fc.integer({ min: 1, max: 0x7fff_ffff }),
      async (index, mode, salt) => {
        const source = receipts[index]!;
        const input = { ...source, digest: { ...source.digest }, redacted: [...source.redacted] };
        const amount = source.amount!;
        let expectedStatus: ChainStatus = 'unavailable';
        let expectedVerdict: Verdict = 'self_consistent_unverified';
        let response: unknown = { status: 'unavailable' };
        switch (mode) {
          case 0: break;
          case 1:
            response = { status: 'not_found' };
            expectedStatus = 'not_found'; expectedVerdict = 'chain_problem';
            break;
          case 2:
            response = { status: 'found', facts: { confirmed: false, amountBase: amount } };
            expectedStatus = 'unconfirmed'; expectedVerdict = 'chain_problem';
            break;
          case 3:
            response = { status: 'found', facts: {
              confirmed: true, amountBase: amount, assetSymbol: 'USDC', sender: SENDER, recipient: RECIPIENT,
            } };
            expectedStatus = 'confirmed'; expectedVerdict = 'chain_confirmed';
            break;
          case 4:
            response = { status: 'found', facts: { confirmed: true, amountBase: `${amount}${salt}` } };
            expectedStatus = 'mismatch'; expectedVerdict = 'chain_problem';
            break;
          case 5: response = { status: `unknown-${salt}` }; break;
          case 6: response = { status: 'found', facts: { confirmed: salt, amountBase: amount } }; break;
          case 7: response = { status: 'found', facts: { confirmed: true, amountBase: salt, recipient: RECIPIENT } }; break;
          case 8: break; // The adapter rejects below; its error details must not appear in the report.
          case 9:
            input.digest.hex = `${input.digest.hex[0] === '0' ? '1' : '0'}${input.digest.hex.slice(1)}`;
            expectedStatus = 'not_checked'; expectedVerdict = 'invalid';
            break;
          case 10:
            response = { status: 'found', facts: {
              confirmed: true,
              get amountBase(): string {
                // A result accessor cannot replace the receipt that was already digested.
                input.amount = `${amount}${salt}`;
                return input.amount;
              },
            } };
            expectedStatus = 'mismatch'; expectedVerdict = 'chain_problem';
            break;
          case 11:
            response = { status: 'found', facts: { confirmed: true } };
            expectedStatus = 'tx_exists_only';
            break;
        }
        const operationQueries: { chain: string; txHash: string }[] = [];
        const pending = verifyReceipt(input, { verifier: {
          lookup: (query) => {
            operationQueries.push(query); queries += 1;
            if (mode === 8) return Promise.reject(new Error(ADAPTER_DETAIL));
            return Promise.resolve(response as ChainLookupResult);
          },
        } });
        // Model a caller switching displayed records before hashing completes.
        input.txHash = txHash(100 + index);
        input.amount = '999999';
        input.asset = { symbol: 'DAI', decimals: 18 };
        checkReport(await pending, expectedStatus, expectedVerdict);
        expect(operationQueries).toEqual(mode === 9 ? [] : [{ chain: CHAIN, txHash: source.txHash }]);
        for (const query of operationQueries) expect(Reflect.ownKeys(query).sort()).toEqual(['chain', 'txHash']);
        counts[mode] = counts[mode]! + 1;
        completed += 1;
      },
    ), { seed: SEED, numRuns: GENERATED_CASES });
    expect(completed).toBe(GENERATED_CASES);
    expect(counts.every((count) => count > 0)).toBe(true);
    expect(fetch).not.toHaveBeenCalled();
    console.info('C10_UNSIGNED_GENERATED', JSON.stringify({ seed: SEED, cases: completed, counts, queries, fetchCalls: fetch.mock.calls.length }));
  });

  it('completes 10,000 real-digest import/export verifications with bounded, reordered replies', async () => {
    const receipts = await corpus();
    const exports = receipts.map((receipt) => renderJson(receipt));
    const fetch = vi.fn((): never => { throw new Error('unexpected network request'); });
    vi.stubGlobal('fetch', fetch);
    const start = performance.now();
    const before = process.memoryUsage();
    let peakHeap = before.heapUsed;
    let peakRss = before.rss;
    let completed = 0;
    let outstanding = 0;
    let maxOutstanding = 0;
    const counts = { confirmed: 0, unconfirmed: 0, not_found: 0, unavailable: 0 };
    for (const concurrency of LEVELS) {
      for (let offset = 0; offset < OPERATIONS_PER_LEVEL; offset += concurrency) {
        const batchSize = Math.min(concurrency, OPERATIONS_PER_LEVEL - offset);
        const replies: { resolve: (value: ChainLookupResult) => void; reject: (error: Error) => void; id: number; index: number; query: { chain: string; txHash: string } }[] = [];
        let allStarted!: () => void;
        const started = new Promise<void>((resolve) => { allStarted = resolve; });
        const pending = Array.from({ length: batchSize }, (_, position) => {
          const id = completed + position;
          const index = id % receipts.length;
          return verifyReceipt(exports[index]!, { verifier: {
            lookup: (query) => new Promise<ChainLookupResult>((resolve, reject) => {
              replies.push({ resolve, reject, id, index, query });
              outstanding += 1;
              maxOutstanding = Math.max(maxOutstanding, outstanding);
              if (replies.length === batchSize) allStarted();
            }),
          } });
        });
        await started;
        expect(outstanding).toBe(batchSize);
        // Complete callbacks in the opposite order to the submitted operations.
        for (const reply of replies.reverse()) {
          expect(reply.query).toEqual({ chain: CHAIN, txHash: receipts[reply.index]!.txHash });
          expect(Reflect.ownKeys(reply.query).sort()).toEqual(['chain', 'txHash']);
          const mode = reply.id % 4;
          if (mode === 0) reply.resolve({ status: 'found', facts: { confirmed: true, amountBase: receipts[reply.index]!.amount! } });
          else if (mode === 1) reply.resolve({ status: 'found', facts: { confirmed: false, amountBase: receipts[reply.index]!.amount! } });
          else if (mode === 2) reply.resolve({ status: 'not_found' });
          else reply.reject(new Error(ADAPTER_DETAIL));
          outstanding -= 1;
        }
        const reports = await Promise.all(pending);
        for (const [position, report] of reports.entries()) {
          const mode = (completed + position) % 4;
          const status = (['confirmed', 'unconfirmed', 'not_found', 'unavailable'] as const)[mode]!;
          const verdict = (['chain_confirmed', 'chain_problem', 'chain_problem', 'self_consistent_unverified'] as const)[mode]!;
          checkReport(report, status, verdict);
          counts[status] += 1;
        }
        completed += batchSize;
        expect(outstanding).toBe(0);
        const memory = process.memoryUsage();
        peakHeap = Math.max(peakHeap, memory.heapUsed);
        peakRss = Math.max(peakRss, memory.rss);
      }
    }
    expect(completed).toBe(10_000);
    expect(maxOutstanding).toBe(25);
    expect(counts).toEqual({ confirmed: 2_500, unconfirmed: 2_500, not_found: 2_500, unavailable: 2_500 });
    expect(fetch).not.toHaveBeenCalled();
    const after = process.memoryUsage();
    console.info('C10_UNSIGNED_STRESS', JSON.stringify({
      operations: completed, concurrency: LEVELS, maxOutstanding, pending: outstanding, counts,
      elapsedMs: Math.round(performance.now() - start),
      heapStart: before.heapUsed, heapEnd: after.heapUsed, peakHeap,
      rssStart: before.rss, rssEnd: after.rss, peakRss, fetchCalls: fetch.mock.calls.length,
    }));
  });
});
