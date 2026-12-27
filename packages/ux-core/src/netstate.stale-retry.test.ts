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

  it.each([100, 3001])('a tolerated timeout cannot extend a %i ms success beyond its original deadline', (latencyMs) => {
    const target = { kind: 'rpc', chainId: 84532 } as const;
    const initial = initNetState(true, { staleAfterMs: 100, failThreshold: 3 });
    const configured = reduceNet(initial, { type: 'configure', chainsWithRpc: [target.chainId], hasRelayer: false }, NOW);
    const success = { type: 'probe', target, result: { ok: true, latencyMs } } as const;
    const timeout = { type: 'probe', target, result: { ok: false, reason: 'timeout' } } as const;
    const healthy = reduceNet(configured, { ...success, atMs: NOW }, NOW);
    const first = reduceNet(healthy, { ...timeout, atMs: NOW + 99 }, NOW + 99);
    const last = reduceNet(first, { ...timeout, atMs: NOW + 100 }, NOW + 100);
    expect(last.rpc[target.chainId]?.lastProbeAtMs).toBe(NOW + 100);
    expect(summarize(last, NOW + 100).overall).toBe(summarize(healthy, NOW).overall);
    expect(summarize(last, NOW + 101).overall).toBe('unknown');
    const recovered = reduceNet(last, { ...success, atMs: NOW + 102 }, NOW + 102);
    expect(summarize(recovered, NOW + 102).overall).toBe(summarize(healthy, NOW).overall);
    expect(recovered.rpc[target.chainId]?.failures).toBe(0);
  });
});
