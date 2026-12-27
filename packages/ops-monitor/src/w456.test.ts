import { describe, expect, it } from 'vitest';
import { erc5564AnnouncerAbi, ghostPayRouterAbi, type LogFilter, type RpcLog } from '@ghostpay/chain-adapters';
import { getAbiItem, toEventSelector } from 'viem';
import { A, FakeRpc, manifest, numWord } from './fixtures.testutil.js';
import { createW4Probe, type W4Inputs } from './w4.js';
import { createW5Probe } from './w5.js';
import { createW6Probe } from './w6.js';
import type { MonitorContext } from './types.js';

const dummy = (rpcs: FakeRpc[]): MonitorContext => ({ rpcs, manifests: [manifest()], now: 0 });

describe('W4', () => {
  const base: W4Inputs = {
    chainId: 1,
    address: A.hot,
    balanceWei: 10n ** 18n,
    balanceFloorWei: 10n ** 17n,
    latestNonce: 5,
    pendingNonce: 5,
    maxNonceGap: 2,
    unreimbursedGasWeiToday: 0n,
    dailyUnreimbursedCapWei: 100n,
  };
  const run = (o: Partial<W4Inputs>): ReturnType<ReturnType<typeof createW4Probe>['run']> =>
    createW4Probe(() => Promise.resolve({ ...base, ...o })).run(dummy([]));

  it('healthy', async () => {
    expect(await run({})).toEqual([expect.objectContaining({ severity: 'info', subject: A.hot })]);
  });
  it('balance tiers', async () => {
    expect((await run({ balanceWei: 10n ** 17n + 1n }))[0]?.severity).toBe('warn');
    expect((await run({ balanceWei: 1n }))[0]?.severity).toBe('page');
  });
  it('nonce gap tiers', async () => {
    expect((await run({ pendingNonce: 8 }))[0]?.severity).toBe('warn');
    expect((await run({ pendingNonce: 20 }))[0]?.severity).toBe('page');
    expect(await run({ pendingNonce: 7 })).toHaveLength(1);
  });
  it('loss tiers', async () => {
    expect((await run({ unreimbursedGasWeiToday: 80n }))[0]?.severity).toBe('warn');
    expect((await run({ unreimbursedGasWeiToday: 79n }))[0]?.severity).toBe('info');
    expect((await run({ unreimbursedGasWeiToday: 100n }))[0]?.severity).toBe('page');
  });
  it('multiple findings and sync source', async () => {
    const f = await createW4Probe(() => ({ ...base, balanceWei: 0n, pendingNonce: 99 })).run(dummy([]));
    expect(f).toHaveLength(2);
  });
  it('rejects invalid inputs', async () => {
    for (const bad of [
      { pendingNonce: 4 },
      { latestNonce: -1 },
      { latestNonce: 1.5 },
      { maxNonceGap: -1 },
      { balanceWei: -1n },
      { dailyUnreimbursedCapWei: 0n },
      { unreimbursedGasWeiToday: -1n },
      { chainId: 0 },
      { address: 'not-an-address' },
    ]) {
      await expect(run(bad)).rejects.toMatchObject({ code: 'INVALID_CONFIG' });
    }
  });

  it('fails closed when unreimbursedGasWeiToday is omitted without relayerMetrics, and respects live relayerMetrics signals', async () => {
    const noMetrics = await createW4Probe(() => ({
      chainId: 1,
      address: A.hot,
      balanceWei: 10n ** 18n,
      balanceFloorWei: 10n ** 17n,
      latestNonce: 5,
      pendingNonce: 5,
      maxNonceGap: 2,
      dailyUnreimbursedCapWei: 100n,
    })).run(dummy([]));
    expect(noMetrics).toEqual([expect.objectContaining({ severity: 'warn', subject: A.hot })]);

    const healthyLive = await createW4Probe(() => ({
      chainId: 1,
      address: A.hot,
      balanceWei: 10n ** 18n,
      balanceFloorWei: 10n ** 17n,
      latestNonce: 5,
      pendingNonce: 5,
      maxNonceGap: 2,
      dailyUnreimbursedCapWei: 100n,
      relayerMetrics: {
        chainId: 1,
        breakerState: 0,
        dailyBudgetUsedWei: 10n,
        dailyBudgetRemainingWei: 90n,
        hotBalanceWei: undefined,
        gasSpentWeiTotal: 10n,
        lossWeiTotal: undefined,
        minedRevertsTotal: undefined,
        lossBudgetDeniedTotal: undefined,
        lossBudgetOverflowTotal: undefined,
        quoteBudgetDeniedTotal: undefined,
      },
    })).run(dummy([]));
    expect(healthyLive).toEqual([expect.objectContaining({ severity: 'info', subject: A.hot })]);
    expect(healthyLive[0]?.detail).toContain('loss counter absent');

    const degradedLive = await createW4Probe(() => ({
      chainId: 1,
      address: A.hot,
      balanceWei: 10n ** 18n,
      balanceFloorWei: 10n ** 17n,
      latestNonce: 5,
      pendingNonce: 5,
      maxNonceGap: 2,
      dailyUnreimbursedCapWei: 100n,
      relayerMetrics: {
        chainId: 1,
        breakerState: 2,
        dailyBudgetUsedWei: 100n,
        dailyBudgetRemainingWei: 0n,
        hotBalanceWei: 100n,
        gasSpentWeiTotal: 100n,
        lossWeiTotal: undefined,
        minedRevertsTotal: 1n,
        lossBudgetDeniedTotal: 1n,
        lossBudgetOverflowTotal: 1n,
        quoteBudgetDeniedTotal: 1n,
      },
    })).run(dummy([]));
    expect(degradedLive.filter((x) => x.severity === 'page')).toHaveLength(2);
    expect(degradedLive.filter((x) => x.severity === 'warn')).toHaveLength(4);

    const halfOpen = await createW4Probe(() => ({
      chainId: 1,
      address: A.hot,
      balanceWei: 10n ** 18n,
      balanceFloorWei: 10n ** 17n,
      latestNonce: 5,
      pendingNonce: 5,
      maxNonceGap: 2,
      dailyUnreimbursedCapWei: 100n,
      unreimbursedGasWeiToday: 0n,
      relayerMetrics: {
        chainId: 1,
        breakerState: 1,
        dailyBudgetUsedWei: 0n,
        dailyBudgetRemainingWei: 100n,
        hotBalanceWei: undefined,
        gasSpentWeiTotal: undefined,
        lossWeiTotal: 0n,
        minedRevertsTotal: undefined,
        lossBudgetDeniedTotal: undefined,
        lossBudgetOverflowTotal: undefined,
        quoteBudgetDeniedTotal: undefined,
      },
    })).run(dummy([]));
    expect(halfOpen).toEqual([expect.objectContaining({ severity: 'warn', detail: 'relayer circuit breaker is half_open' })]);
  });
});

describe('W5', () => {
  const log = {} as RpcLog;
  const make = (ann: number, fees: number, head = 1000n): FakeRpc =>
    new FakeRpc({
      head,
      handler: () => null,
      logs: (f: LogFilter) => {
        if (f.address === A.router) return Array<RpcLog>(fees).fill(log);
        return Array<RpcLog>(ann / 2).fill(log);
      },
    });
  const p = createW5Probe({ baselinePerBlock: 1, windowBlocks: 100 });

  it.each([
    { name: 'default schemes', options: {}, expected: [1n, 0x47500002n], count: 11, severity: 'page' },
    { name: 'explicit override', options: { schemeIds: [0x47500001n] }, expected: [0x47500001n], count: 1, severity: 'info' },
  ])('requests the exact announcement topics for $name', async ({ options, expected, count, severity }) => {
    const announcement = toEventSelector(getAbiItem({ abi: erc5564AnnouncerAbi, name: 'Announcement' }));
    const fee = toEventSelector(getAbiItem({ abi: ghostPayRouterAbi, name: 'FeeCollected' }));
    const filters: LogFilter[] = [];
    const rpc = new FakeRpc({
      chainId: 84532,
      head: 100n,
      handler: () => null,
      logs: (filter) => {
        filters.push(filter);
        if (filter.address === A.router && filter.topics[0] === fee) return [log];
        if (filter.address !== A.announcer || filter.topics[0] !== announcement) return [];
        // Ordinary announcements use GhostPayRouter.SCHEME_ID. Other schemes have only one event each.
        const active = filter.topics[1] === numWord(1n) ? 10 : 1;
        return [...Array<RpcLog>(active).fill(log), { removed: true } as RpcLog];
      },
    });
    const probe = createW5Probe({ baselinePerBlock: 0.1, windowBlocks: 10, ...options });
    const findings = await probe.run({ rpcs: [rpc], manifests: [manifest({ chainId: rpc.chainId })], now: 0 });

    const range = { fromBlock: 91n, toBlock: 100n };
    expect(filters).toEqual([
      ...expected.map((id) => ({ ...range, address: A.announcer, topics: [announcement, numWord(id)] })),
      { ...range, address: A.router, topics: [fee] },
    ]);
    expect(findings[0]).toMatchObject({ severity, subject: A.announcer });
    expect(findings[0]?.detail).toContain(`${String(count)} announcements in 10 blocks`);
  });

  it('normal', async () => {
    const f = await p.run(dummy([make(100, 50)]));
    expect(f[0]).toMatchObject({ severity: 'info', subject: A.announcer });
  });
  it('elevated with fee share is warn; without share is page', async () => {
    expect((await p.run(dummy([make(400, 200)])))[0]?.severity).toBe('warn');
    expect((await p.run(dummy([make(400, 0)])))[0]?.severity).toBe('page');
  });
  it('very high is page', async () => {
    expect((await p.run(dummy([make(1200, 1200)])))[0]?.severity).toBe('page');
  });
  it('zero announcements and short chains', async () => {
    const f = await p.run(dummy([make(0, 0, 5n)]));
    expect(f[0]?.severity).toBe('info');
    expect(f[0]?.detail).toContain('in 6 blocks');
  });
  it('failures warn', async () => {
    expect((await p.run(dummy([new FakeRpc({ handler: () => null })])))[0]?.severity).toBe('warn');
    expect((await p.run(dummy([])))[0]?.severity).toBe('warn');
  });
  it('validates config', () => {
    for (const o of [
      { baselinePerBlock: 0 },
      { baselinePerBlock: Infinity },
      { baselinePerBlock: 1, windowBlocks: 0 },
      { baselinePerBlock: 1, windowBlocks: 5001 },
      { baselinePerBlock: 1, warnFactor: 5, pageFactor: 2 },
      { baselinePerBlock: 1, schemeIds: [] },
      { baselinePerBlock: 1, minFeeShare: Number.NaN },
      { baselinePerBlock: 1, minFeeShare: -0.1 },
      { baselinePerBlock: 1, minFeeShare: 1.5 },
      { baselinePerBlock: 1, pageFactor: Number.POSITIVE_INFINITY },
      { baselinePerBlock: 1, schemeIds: [1n, 1n] },
      { baselinePerBlock: 1, schemeIds: [-1n] },
    ]) {
      expect(() => createW5Probe(o)).toThrow();
    }
  });
  it('ignores removed logs and rejects negative head', async () => {
    const spamWithRemoved = new FakeRpc({
      head: 1000n,
      handler: () => null,
      logs: () => Array.from({ length: 1000 }, () => ({ removed: true } as RpcLog)),
    });
    const f = await p.run(dummy([spamWithRemoved]));
    expect(f[0]?.severity).toBe('info');
    const negHead = new FakeRpc({ head: -1n, handler: () => null, logs: () => [] });
    expect((await p.run(dummy([negHead])))[0]?.severity).toBe('warn');
  });
});

describe('W6', () => {
  const GOOD = `0x${'aa'.repeat(32)}`;
  const BAD = `0x${'bb'.repeat(32)}`;
  const node = (o: { id?: unknown; head?: bigint | undefined; hash?: string | null | undefined; throwId?: boolean }): FakeRpc =>
    new FakeRpc({
      head: 'head' in o ? o.head : 100n,
      blockHash: 'hash' in o ? (o.hash === undefined ? undefined : () => o.hash as string | null) : () => GOOD,
      handler: () => {
        if (o.throwId === true) throw new Error('boom');
        return 'id' in o ? o.id : '0x1';
      },
    });
  const p = createW6Probe();

  it('agreeing providers', async () => {
    const f = await p.run(dummy([node({}), node({ head: 103n })]));
    expect(f).toEqual([expect.objectContaining({ severity: 'info', subject: A.announcer })]);
    expect(f[0]?.detail).toContain('block 94');
  });
  it('lying provider returns different hash', async () => {
    const f = await p.run(dummy([node({}), node({ hash: BAD })]));
    expect(f).toEqual([expect.objectContaining({ severity: 'page' })]);
  });
  it('wrong chain id is a page', async () => {
    const f = await p.run(dummy([node({}), node({ id: '0x2' })]));
    expect(f.map((x) => x.severity)).toEqual(['page']);
  });
  it('unreachable providers warn', async () => {
    const f = await p.run(dummy([node({}), node({ head: undefined }), node({ throwId: true }), node({ id: 'x', head: undefined })]));
    expect(f.filter((x) => x.severity === 'warn').length).toBeGreaterThanOrEqual(3);
  });
  it('one live provider cannot cross-check', async () => {
    const f = await p.run(dummy([node({}), node({ head: undefined })]));
    expect(f.map((x) => x.severity)).toEqual(['warn']);
    const g = await p.run(dummy([node({}), node({ id: '0x2' })]));
    expect(g.map((x) => x.severity)).toEqual(['page']);
    const h = await p.run(dummy([node({}), node({}), node({ head: undefined })]));
    expect(h.map((x) => x.severity)).toEqual(['warn']);
  });
  it('single provider warns', async () => {
    expect((await p.run(dummy([node({})])))[0]?.severity).toBe('warn');
  });
  it('missing block or failing getBlock warns; young chains clamp to 0', async () => {
    const f = await p.run(dummy([node({}), node({ hash: null })]));
    expect(f.some((x) => x.severity === 'warn')).toBe(true);
    const g = await p.run(dummy([node({}), node({ hash: undefined })]));
    expect(g.some((x) => x.severity === 'warn')).toBe(true);
    const y = await p.run(dummy([node({ head: 2n }), node({ head: 3n })]));
    expect(y[0]?.detail).toContain('block 0');
  });
  it('validates confirmations', () => {
    expect(() => createW6Probe({ confirmations: -1 })).toThrow();
    expect(() => createW6Probe({ confirmations: Number.NaN })).toThrowError(/INVALID_CONFIG|confirmations/);
    expect(() => createW6Probe({ confirmations: 1.5 })).toThrowError(/INVALID_CONFIG|confirmations/);
  });

  it('does not leak arbitrary eth_chainId payload text and normalizes block hash hex case', async () => {
    const secretNode = new FakeRpc({
      head: 100n,
      blockHash: () => GOOD,
      handler: () => 'https://provider.invalid/secret-api-key',
    });
    const f = await p.run(dummy([node({}), secretNode]));
    expect(f.some((x) => x.severity === 'warn')).toBe(true);
    expect(JSON.stringify(f)).not.toContain('secret-api-key');

    const upper = await p.run(dummy([node({ hash: GOOD.toLowerCase() }), node({ hash: `0x${GOOD.slice(2).toUpperCase()}` })]));
    expect(upper).toEqual([expect.objectContaining({ severity: 'info' })]);
  });
});
