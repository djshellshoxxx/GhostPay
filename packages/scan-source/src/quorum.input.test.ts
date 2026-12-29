import { describe, expect, it, vi } from 'vitest';
import { createQuorumSource } from './quorum.js';
import { headOf } from './testutil.js';
import type { PublicLogSource } from './types.js';

const coverage = { fromBlock: 0n, toBlock: 10n };
const result = { announcements: [], head: headOf(10n), coverage, skipped: 0 };

function source() {
  return {
    kind: 'range',
    integrity: 'unverified',
    fetch: vi.fn<PublicLogSource['fetch']>().mockResolvedValue(result),
  } satisfies PublicLogSource;
}

describe('quorum source inputs', () => {
  it.each(['a hole', 'explicit undefined'])('rejects %s before dispatch even with two valid sources', (entry) => {
    const first = source();
    const second = source();
    const sources = [first, second];
    sources.length = 3;
    if (entry === 'explicit undefined') Object.defineProperty(sources, 2, { value: undefined });

    expect(() => createQuorumSource(sources, 2)).toThrowError(expect.objectContaining({ code: 'INVALID_ARGUMENT' }));
    expect(first.fetch).not.toHaveBeenCalled();
    expect(second.fetch).not.toHaveBeenCalled();
  });

  it('rejects the same source twice before dispatch', () => {
    const only = source();
    expect(() => createQuorumSource([only, only], 2)).toThrowError(expect.objectContaining({ code: 'INVALID_ARGUMENT' }));
    expect(only.fetch).not.toHaveBeenCalled();
  });

  it('reads each accessor once and queries each captured source once', async () => {
    const first = source();
    const second = source();
    const readFirst = vi.fn(() => first);
    const readSecond = vi.fn(() => second);
    const sources: PublicLogSource[] = [];
    Object.defineProperties(sources, { 0: { get: readFirst }, 1: { get: readSecond } });

    const quorum = createQuorumSource(sources, 2);
    expect(first.fetch).not.toHaveBeenCalled();
    expect(second.fetch).not.toHaveBeenCalled();
    await expect(quorum.fetch({ chainId: 31337, ...coverage })).resolves.toEqual(result);
    expect(readFirst).toHaveBeenCalledTimes(1);
    expect(readSecond).toHaveBeenCalledTimes(1);
    expect(first.fetch).toHaveBeenCalledTimes(1);
    expect(second.fetch).toHaveBeenCalledTimes(1);
  });
});
