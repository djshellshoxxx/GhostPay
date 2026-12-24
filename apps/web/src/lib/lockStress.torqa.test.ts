import v8 from 'node:v8';
import vm from 'node:vm';
import { CHAINS, type RpcClient } from '@ghostpay/chain-adapters';
import { describe, expect, it } from 'vitest';
import { BASE_SEED, SCALE, flush, record, recordExtra, runsFor } from '../test/torqaKit';
import { UserFacingError } from './errors';
import * as session from './session';
import { DEFAULT_SCAN_PRIVACY, SCAN_ROUTE_CHANGED, guardScanClient, isScanRouteChanged, loadScanPrivacy, saveScanPrivacy, sanitizeScanPrivacy, type ScanPrivacySettings } from './scanPrivacy';

// Milestone H (model-level stress): thousands of bounded operations over lock/unlock, consent revocation during in-flight
// async work, two tabs sharing storage, quota exhaustion and repeated suspension. Model level only: no browser, no network.
const AREA = 'lockStress';
const OPS_BASE = 200; // x GP_TORQA_SCALE (50 => 10,000 operations)
void CHAINS;

/** Small deterministic PRNG (mulberry32): the whole run is reproducible from its seed. */
function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

/** A forced-GC function without needing --expose-gc on the command line (heap readings are only comparable after a collection). */
const forceGc: () => void = (() => {
  try { v8.setFlagsFromString('--expose_gc'); const gc = vm.runInNewContext('gc') as () => void; return () => { gc(); gc(); }; } catch { return () => undefined; }
})();
const settledHeap = (): number => { forceGc(); return process.memoryUsage().heapUsed; };

type GuardFactory = (inner: RpcClient, assertCurrent: () => void) => RpcClient;
const leakyGuard: GuardFactory = (inner, assertCurrent) => ({
  chainId: inner.chainId,
  request: async (m, p) => { assertCurrent(); return inner.request(m, p); },
  blockNumber: async () => { assertCurrent(); return inner.blockNumber(); },
  getBlock: async (n) => { assertCurrent(); return inner.getBlock(n); },
  getLogs: async (f) => { assertCurrent(); return inner.getLogs(f); },
});

const noPreCheckGuard: GuardFactory = (inner, assertCurrent) => {
  const post = async <T>(call: () => Promise<T>): Promise<T> => { try { const out = await call(); assertCurrent(); return out; } catch (e) { assertCurrent(); throw e; } };
  return { chainId: inner.chainId, request: (m, p) => post(() => inner.request(m, p)), blockNumber: () => post(() => inner.blockNumber()), getBlock: (n) => post(() => inner.getBlock(n)), getLogs: (f) => post(() => inner.getLogs(f)) };
};

interface StressResult {
  readonly ops: number; readonly ms: number; readonly heapDeltaBytes: number; readonly seed: number;
  readonly innerCalls: number; readonly unauthorizedInnerCalls: number; readonly fulfilledAfterRevoke: number;
  readonly staleGuardsAuthorized: number; readonly storageMismatches: number; readonly sessionMismatches: number;
  readonly pendingPromisesAtEnd: number; readonly settled: number; readonly maxInFlight: number; readonly byKind: Record<string, number>;
  /** Calls through a client whose route was just revoked; staleAnswered counts any that did not end as route-changed. */
  readonly staleCalls: number; readonly staleAnswered: number;
  /** Heap (bytes, after a forced GC) at 25/50/75/100% of the operations, relative to the start. */
  readonly heapAtQuarter: readonly [number, number, number, number];
}

async function stress(totalOps: number, seed: number, makeGuard: GuardFactory, leakBytesPerOp = 0): Promise<StressResult> {
  const rnd = prng(seed);
  const pick = (n: number): number => Math.floor(rnd() * n);
  session.clearSession();
  const heap0 = settledHeap();
  const heapAtQuarter: number[] = [];
  const leaked: unknown[] = []; // only used by the control that simulates a per-operation leak
  const t0 = performance.now();
  // route (consent / saved settings) epoch: unlock after a revocation starts a new one; old guards stay revoked forever
  type Epoch = { revoked: boolean; client: RpcClient };
  let innerCalls = 0; let unauthorized = 0; let fulfilledAfterRevoke = 0; let staleGuards = 0; let storageMismatch = 0; let sessionMismatch = 0;
  let settled = 0; let started = 0; let inFlight = 0; let maxInFlight = 0; let staleCalls = 0; let staleAnswered = 0;
  const pending: { resolve: () => void; epoch: Epoch; answeredRevoked?: boolean }[] = []; // unanswered inner calls only
  const newEpoch = (): Epoch => {
    const epoch: Epoch = { revoked: false, client: undefined as unknown as RpcClient };
    const call = (): Promise<unknown> => new Promise<unknown>((resolve) => {
      innerCalls++; if (epoch.revoked) unauthorized++;
      const rec = { resolve: () => { rec.answeredRevoked = epoch.revoked; resolve('x'); }, epoch } as { resolve: () => void; epoch: Epoch; answeredRevoked?: boolean };
      pending.push(rec);
    });
    const inner: RpcClient = { chainId: 84532, request: () => call(), blockNumber: async () => { await call(); return 1n; }, getBlock: async () => { await call(); return null; }, getLogs: async () => { await call(); return []; } };
    epoch.client = makeGuard(inner, () => { if (epoch.revoked) throw new UserFacingError(SCAN_ROUTE_CHANGED); });
    return epoch;
  };
  let epoch = newEpoch();
  // two tabs sharing storage
  const map = new Map<string, string>();
  let quotaFull = false;
  const store = { getItem: (k: string): string | null => map.get(k) ?? null, setItem: (k: string, v: string): void => { if (quotaFull) throw new DOMException('full', 'QuotaExceededError'); map.set(k, v); } };
  let savedModel: ScanPrivacySettings = DEFAULT_SCAN_PRIVACY;
  // session model
  let has = false; let suspended = false; let rev = 0;
  const guards: { run: () => void; rev: number }[] = [];
  const byKind: Record<string, number> = {};
  for (let i = 0; i < totalOps; i++) {
    const r = rnd();
    const kind = r < 0.20 ? 'call' : r < 0.42 ? 'answer' : r < 0.46 ? 'revoke-and-relock' : r < 0.56 ? 'suspend' : r < 0.60 ? 'repeat-suspend' : r < 0.63 ? 'clear' : r < 0.655 ? 'generate' : r < 0.70 ? 'capture' : r < 0.78 ? 'run-guard' : r < 0.90 ? 'tab-save' : 'tab-load';
    byKind[kind] = (byKind[kind] ?? 0) + 1;
    if (kind === 'call') {
      const c = epoch.client; const startedRevoked = epoch.revoked;
      const p = pick(3) === 0 ? c.request('eth_blockNumber', []) : pick(2) === 0 ? c.blockNumber() : c.getBlock(1n);
      started++; inFlight++; maxInFlight = Math.max(maxInFlight, inFlight);
      void p.then(() => { settled++; inFlight--; if (startedRevoked) fulfilledAfterRevoke++; }, () => { settled++; inFlight--; });
      // The answer flag is checked below through the pending record the inner call created.
      const rec = pending[pending.length - 1];
      void p.then(() => { if (rec?.answeredRevoked === true) fulfilledAfterRevoke++; }, () => undefined);
      await flush();
    } else if (kind === 'answer') {
      // Answered calls leave the queue (the record stays reachable through its own promise chain), so the harness itself holds O(in-flight).
      const at = pick(Math.max(pending.length, 1));
      const p = pending[at];
      if (p !== undefined) { pending.splice(at, 1); p.resolve(); }
      await flush();
    } else if (kind === 'revoke-and-relock') {
      // A view that kept the old client calls it once more: the refusal must come before any inner call. Without this,
      // every 'call' goes through the fresh epoch and unauthorizedInnerCalls could never be non-zero.
      const stale = epoch;
      stale.revoked = true; epoch = newEpoch();
      staleCalls++;
      void stale.client.blockNumber().then(() => { staleAnswered++; }, (e: unknown) => { if (!isScanRouteChanged(e)) staleAnswered++; });
    }
    else if (kind === 'suspend' || kind === 'repeat-suspend') {
      const times = kind === 'repeat-suspend' ? 2 + pick(8) : 1;
      for (let k = 0; k < times; k++) { session.suspendSession(); rev++; suspended = has; }
    }
    else if (kind === 'clear') { session.clearSession(); has = false; suspended = false; rev++; }
    else if (kind === 'generate') { session.generateSession(); has = true; suspended = false; rev++; }
    else if (kind === 'capture') { guards.push({ run: session.captureSessionVersionGuard(), rev }); if (guards.length > 64) guards.shift(); }
    else if (kind === 'run-guard') {
      const g = guards[pick(Math.max(guards.length, 1))];
      if (g !== undefined) { let ok = true; try { g.run(); } catch { ok = false; } if (ok !== (g.rev === rev)) staleGuards++; }
    } else if (kind === 'tab-save') {
      quotaFull = rnd() < 0.3;
      const next = sanitizeScanPrivacy({ transport: ['direct', 'tor-browser', 'local-proxy'][pick(3)], requireProxy: rnd() < 0.5, windowBlocks: pick(2000), endpoints: rnd() < 0.5 ? { 84532: 'http://127.0.0.1:8545' } : {} });
      const ok = saveScanPrivacy(store, next);
      if (ok === quotaFull) storageMismatch++;
      if (ok) savedModel = next;
    } else {
      const got = loadScanPrivacy(store);
      if (JSON.stringify(got) !== JSON.stringify(savedModel)) storageMismatch++;
    }
    if (session.hasSession() !== has || session.isSessionSuspended() !== suspended) sessionMismatch++;
    if (leakBytesPerOp > 0) leaked.push(new Array<number>(Math.ceil(leakBytesPerOp / 8)).fill(i));
    if ((i + 1) % Math.ceil(totalOps / 4) === 0 || i + 1 === totalOps) { if (heapAtQuarter.length < 4) heapAtQuarter.push(settledHeap() - heap0); }
  }
  while (heapAtQuarter.length < 4) heapAtQuarter.push(settledHeap() - heap0);
  // Drain: every late answer is delivered, then nothing may be pending.
  epoch.revoked = true;
  for (const p of pending.splice(0)) p.resolve();
  await flush();
  session.clearSession();
  const ms = performance.now() - t0;
  const heapDeltaBytes = settledHeap() - heap0;
  void leaked.length;
  return { ops: totalOps, ms, heapDeltaBytes, heapAtQuarter: heapAtQuarter as unknown as StressResult['heapAtQuarter'], seed, innerCalls, unauthorizedInnerCalls: unauthorized, fulfilledAfterRevoke, staleGuardsAuthorized: staleGuards, storageMismatches: storageMismatch, sessionMismatches: sessionMismatch, pendingPromisesAtEnd: started - settled, settled, maxInFlight, byKind, staleCalls, staleAnswered };
}

/**
 * Sub-linear heap oracle. With heap measured after a forced GC at 25/50/75/100% of the operations, a leak of b bytes per
 * operation grows the second half by b * ops / 2. The bound is a fixed allowance for allocator/GC noise (4 MiB) plus 64 bytes
 * per operation of the second half (the harness keeps a bounded in-flight queue and a capped guard list). It therefore flags
 * any leak above 64 B/op + 8 MiB/ops (about 900 B/op at the full 10,000 operations), while a flat or saw-tooth heap passes.
 */
const HEAP_NOISE_ALLOWANCE = 4 * 1024 * 1024;
const HEAP_BYTES_PER_OP_ALLOWANCE = 64;
const heapViolations = (r: StressResult): string[] => {
  const [, h50, h75, h100] = r.heapAtQuarter;
  const bound = HEAP_NOISE_ALLOWANCE + HEAP_BYTES_PER_OP_ALLOWANCE * (r.ops / 2);
  const v: string[] = [];
  if (h100 - h50 > bound) v.push(`second-half heap growth ${h100 - h50} B exceeds ${bound} B (not sub-linear)`);
  if (h100 - h75 > bound / 2) v.push(`last-quarter heap growth ${h100 - h75} B exceeds ${bound / 2} B`);
  return v;
};

describe('model-level stress: lock/unlock, consent revocation in flight, two tabs, quota exhaustion, repeated suspend', () => {
  it('executes the bounded operations with zero unauthorized calls, zero stale authorizations and nothing pending', async () => {
    const ops = runsFor(OPS_BASE);
    const seed = BASE_SEED + 200;
    const result = await stress(ops, seed, guardScanClient);
    record({ area: AREA, property: 'stress-sequence', campaign: 'stress-ops', numRuns: result.ops, seed, ops: result.ops });
    recordExtra('stress', { ...result, scale: SCALE, nodeVersion: process.version, rssBytes: process.memoryUsage().rss });
    expect(result.ops).toBe(ops);
    expect(result.staleCalls).toBeGreaterThan(0);
    expect(result.staleAnswered).toBe(0);
    expect(result.unauthorizedInnerCalls).toBe(0);
    expect(result.fulfilledAfterRevoke).toBe(0);
    expect(result.staleGuardsAuthorized).toBe(0);
    expect(result.storageMismatches).toBe(0);
    expect(result.sessionMismatches).toBe(0);
    expect(result.pendingPromisesAtEnd).toBe(0);
    // Bounded: heap growth stays far below anything an operation-per-byte leak would produce, and runtime stays linear.
    expect(result.heapDeltaBytes).toBeLessThan(64 * 1024 * 1024 + ops * 4096);
    // Linear growth would show in the checkpoints: heap after GC at 25/50/75/100% of the operations stays sub-linear.
    expect(result.heapAtQuarter).toHaveLength(4);
    expect(heapViolations(result), `heap at 25/50/75/100%: ${result.heapAtQuarter.join(', ')}`).toEqual([]);
    recordExtra('stressHeapCheckpoints', { ops, heapBytesAtQuarter: result.heapAtQuarter, noiseAllowanceBytes: HEAP_NOISE_ALLOWANCE, bytesPerOpAllowance: HEAP_BYTES_PER_OP_ALLOWANCE, secondHalfGrowthBytes: result.heapAtQuarter[3] - result.heapAtQuarter[1] });
    expect(result.ms).toBeLessThan(30_000 + ops * 20);
  });

  it('control: the same harness reports fulfilled-after-revoke answers for a guard without the post-answer check', async () => {
    const result = await stress(600, BASE_SEED + 201, leakyGuard);
    expect(result.fulfilledAfterRevoke).toBeGreaterThan(0);
    const clean = await stress(600, BASE_SEED + 201, guardScanClient);
    expect(clean.fulfilledAfterRevoke).toBe(0);
    expect(clean.unauthorizedInnerCalls).toBe(0);
    // ...and inner calls through a revoked client for a guard without the pre-send check.
    const noPreCheck = await stress(600, BASE_SEED + 201, noPreCheckGuard);
    expect(noPreCheck.staleCalls).toBeGreaterThan(0);
    expect(noPreCheck.unauthorizedInnerCalls).toBeGreaterThan(0);
    expect(isScanRouteChanged(new UserFacingError(SCAN_ROUTE_CHANGED))).toBe(true);
    void flush;
  });

  it('control: the heap oracle flags a harness that leaks 64 KiB per operation and passes the real run on the same seed', async () => {
    const leaky = await stress(400, BASE_SEED + 202, guardScanClient, 64 * 1024);
    expect(heapViolations(leaky), `leaky heap: ${leaky.heapAtQuarter.join(', ')}`).not.toEqual([]);
    const clean = await stress(400, BASE_SEED + 202, guardScanClient);
    expect(heapViolations(clean), `clean heap: ${clean.heapAtQuarter.join(', ')}`).toEqual([]);
  });
});
