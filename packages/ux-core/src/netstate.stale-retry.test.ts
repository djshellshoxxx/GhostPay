import { describe, expect, it } from 'vitest';
import { initNetState, reduceNet, summarize } from './netstate.js';

const NOW = 1_700_000_000_000;


describe('failed retries after stale endpoint evidence', () => {
  it.each(['rpc', 'relayer'] as const)('does not refresh stale %s success after a failed probe', (kind) => {
    let before = reduceNet(initNetState(true), { type: 'configure', chainsWithRpc: [1], hasRelayer: true }, NOW);
    for (const target of [{ kind: 'rpc', chainId: 1 }, { kind: 'relayer' }] as const) {
      before = reduceNet(before, { type: 'probe', target, result: { ok: true, latencyMs: 100 }, atMs: NOW }, NOW);
    }
    const later = NOW + 300_001;
    const target = kind === 'rpc' ? { kind, chainId: 1 } as const : { kind } as const;
    const other = kind === 'rpc' ? { kind: 'relayer' } as const : { kind: 'rpc', chainId: 1 } as const;
    before = reduceNet(before, { type: 'probe', target: other, result: { ok: true, latencyMs: 100 }, atMs: later }, later);
    expect(summarize(before, later).overall).toBe('unknown');
    const after = reduceNet(before, { type: 'probe', target, result: { ok: false, reason: 'timeout' }, atMs: later }, later);
    const endpoint = kind === 'rpc' ? after.rpc[1] : after.relayer;
    expect(endpoint?.reachability).not.toBe('reachable');
    expect(endpoint?.lastProbeAtMs).toBe(later);
    expect(endpoint?.failures).toBe(1);
    expect(summarize(after, later).overall).toBe('unknown');
    expect((kind === 'rpc' ? before.rpc[1] : before.relayer)?.failures).toBe(0);
    const failedAgain = reduceNet(after, { type: 'probe', target, result: { ok: false, reason: 'timeout' }, atMs: later + 1 }, later + 1);
    expect(summarize(failedAgain, later + 1).overall).toBe(kind === 'rpc' ? 'rpc-down' : 'relayer-down');
  });
});
