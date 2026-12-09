import { describe, expect, it, vi } from 'vitest';
import { createReceipt, PRESETS } from './disclose.js';
import { record } from './fixtures.testutil.js';
import { verifyReceipt, type ChainLookupResult, type ChainVerifier } from './verify.js';

const createdAtMs = Date.parse('2026-03-04T05:06:07.089Z');
const makeReceipt = () => createReceipt(record({ chain: 'eip155:11155111' }), PRESETS.full);
const missing = (): Promise<ChainLookupResult> => Promise.resolve({ status: 'not_found' });
const corroborated = (): Promise<ChainLookupResult> => Promise.resolve({
  status: 'found', facts: { confirmed: true, amountBase: '1500000' },
});

describe('C10 unsigned receipt verification operation options', () => {
  it('retains the initial clock while asynchronous hashing is pending', async () => {
    const receipt = await makeReceipt();
    const options = { nowMs: createdAtMs - 600_000, maxSkewMs: 0 };
    const pending = verifyReceipt(receipt, options);
    options.nowMs = createdAtMs;
    expect((await pending).verdict).toBe('invalid');
  });

  it('retains the initial allowed clock skew while hashing is pending', async () => {
    const receipt = await makeReceipt();
    const options = { nowMs: createdAtMs - 600_000, maxSkewMs: 0 };
    const pending = verifyReceipt(receipt, options);
    options.maxSkewMs = 600_000;
    expect((await pending).verdict).toBe('invalid');
  });

  it('does not redirect an in-flight verification to a replacement provider', async () => {
    const receipt = await makeReceipt();
    const original = vi.fn(missing);
    const replacement = vi.fn(corroborated);
    const options: { verifier: ChainVerifier } = { verifier: { lookup: original } };
    const pending = verifyReceipt(receipt, options);
    options.verifier = { lookup: replacement };
    expect((await pending).chain.status).toBe('not_found');
    expect(original).toHaveBeenCalledTimes(1);
    expect(replacement).not.toHaveBeenCalled();
    // A later operation may explicitly use the replacement; only the pending operation is fenced.
    expect((await verifyReceipt(receipt, options)).chain.status).toBe('confirmed');
    expect(replacement).toHaveBeenCalledTimes(1);
  });

  it('retains the original lookup method and its receiver while hashing is pending', async () => {
    const receipt = await makeReceipt();
    const replacement = vi.fn(corroborated);
    let originalCalls = 0;
    const verifier = {
      status: 'not_found' as const,
      lookup(): Promise<ChainLookupResult> {
        originalCalls += 1;
        return Promise.resolve({ status: this.status });
      },
    };
    const pending = verifyReceipt(receipt, { verifier });
    verifier.lookup = replacement;
    expect((await pending).chain.status).toBe('not_found');
    expect(originalCalls).toBe(1);
    expect(replacement).not.toHaveBeenCalled();
  });
});
