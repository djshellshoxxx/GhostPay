import { CHAINS, type RpcClient } from '@ghostpay/chain-adapters';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { FAKE_ANNOUNCER } from '../test/fakeManifest';
import { MARKER, checkAsync, expectDetected, flush, leaks, recordExtra } from '../test/torqaKit';
import { UserFacingError } from './errors';
import { DEFAULT_SCAN_PRIVACY, SCAN_ROUTE_CHANGED, guardScanClient, isScanRouteChanged, openScanClients, planScan } from './scanPrivacy';

// Milestone G (fuzz): consent revocation / cancellation interleavings and network faults around the scan route guard.
const AREA = 'scanGuard';
const chain = CHAINS.find((c) => c.chainId === 84532)!;

// ------------------------------------------------------------------------------------------- guard sequences
type Kind = 'request' | 'blockNumber' | 'getBlock' | 'getLogs';
type Op =
  | { readonly t: 'call'; readonly kind: Kind }
  | { readonly t: 'answer'; readonly pick: number; readonly mode: 'ok' | 'fail' }
  | { readonly t: 'revoke'; readonly why: 'consent' | 'settings' | 'lock' }
  | { readonly t: 'cancel' }
  | { readonly t: 'tick' };
const opArb: fc.Arbitrary<Op> = fc.oneof(
  { weight: 5, arbitrary: fc.record({ t: fc.constant('call' as const), kind: fc.constantFrom<Kind>('request', 'blockNumber', 'getBlock', 'getLogs') }) },
  { weight: 5, arbitrary: fc.record({ t: fc.constant('answer' as const), pick: fc.nat(), mode: fc.constantFrom<'ok' | 'fail'>('ok', 'ok', 'fail') }) },
  { weight: 2, arbitrary: fc.record({ t: fc.constant('revoke' as const), why: fc.constantFrom<'consent' | 'settings' | 'lock'>('consent', 'settings', 'lock') }) },
  { weight: 1, arbitrary: fc.constant({ t: 'cancel' as const }) },
  { weight: 1, arbitrary: fc.constant({ t: 'tick' as const }) },
);

type GuardFactory = (inner: RpcClient, assertCurrent: () => void) => RpcClient;
interface Tracked { settled?: { ok: true; value: unknown } | { ok: false; error: unknown }; startedRevoked: boolean; deliveredRevoked?: boolean; innerError?: Error }
interface Pending { readonly tracked: Tracked; resolve(v: unknown): void; reject(e: unknown): void }

/** Runs one interleaving against `makeGuard` and returns every oracle violation (empty = fail-closed). */
async function runTrace(makeGuard: GuardFactory, ops: readonly Op[]): Promise<{ violations: string[]; unauthorizedInnerCalls: number; pendingAtEnd: number }> {
  let revoked = false;
  let unauthorized = 0;
  const pending: Pending[] = [];
  const all: Tracked[] = [];
  const start = (): { promise: Promise<unknown>; tracked: Tracked } => {
    const tracked: Tracked = { startedRevoked: revoked };
    if (revoked) unauthorized++;
    return { tracked, promise: new Promise<unknown>((resolve, reject) => { pending.push({ tracked, resolve, reject }); }) };
  };
  const innerCall = (): Promise<unknown> => { const s = start(); return s.promise; };
  const inner: RpcClient = {
    chainId: 84532,
    request: () => innerCall(),
    blockNumber: async () => { await innerCall(); return 1n; },
    getBlock: async () => { await innerCall(); return null; },
    getLogs: async () => { await innerCall(); return []; },
  };
  const assertCurrent = (): void => { if (revoked) throw new UserFacingError(SCAN_ROUTE_CHANGED); };
  const guarded = makeGuard(inner, assertCurrent);
  const deliver = async (p: Pending, mode: 'ok' | 'fail'): Promise<void> => {
    p.tracked.deliveredRevoked = revoked;
    if (mode === 'ok') p.resolve('answer'); else { const e = new Error('inner failure'); p.tracked.innerError = e; p.reject(e); }
    await flush();
  };
  const launch = (kind: Kind): void => {
    const t: Tracked = { startedRevoked: revoked };
    all.push(t);
    const before = pending.length;
    const call = kind === 'request' ? guarded.request('eth_blockNumber', []) : kind === 'blockNumber' ? guarded.blockNumber() : kind === 'getBlock' ? guarded.getBlock(1n) : guarded.getLogs({ address: FAKE_ANNOUNCER, topics: [], fromBlock: 0n, toBlock: 1n });
    // The inner call (if any) is registered synchronously or after one microtask; link it once it exists.
    void flush().then(() => { for (let i = before; i < pending.length; i++) { const p = pending[i]!; if (p.tracked.settled === undefined) { p.tracked.startedRevoked = t.startedRevoked; Object.defineProperty(p, 'link', { value: t }); } } });
    call.then((value) => { t.settled = { ok: true, value }; }, (error: unknown) => { t.settled = { ok: false, error }; });
    (t as Tracked & { call?: Promise<unknown> }).call = call;
  };
  for (const op of ops) {
    if (op.t === 'call') { launch(op.kind); await flush(); }
    else if (op.t === 'answer') {
      const open = pending.filter((p) => !(p as Pending & { done?: boolean }).done);
      const p = open[op.pick % Math.max(open.length, 1)];
      if (p !== undefined) { (p as Pending & { done?: boolean }).done = true; await deliver(p, op.mode); }
    }
    else if (op.t === 'revoke') { revoked = true; await flush(); }
    else if (op.t === 'cancel') { for (const p of pending.filter((q) => !(q as Pending & { done?: boolean }).done)) { (p as Pending & { done?: boolean }).done = true; await deliver(p, 'fail'); } }
    else await flush();
  }
  // Late answers for everything still in flight (a revoked route's answers must be discarded).
  for (const p of pending.filter((q) => !(q as Pending & { done?: boolean }).done)) { (p as Pending & { done?: boolean }).done = true; await deliver(p, 'ok'); }
  await flush();
  const violations: string[] = [];
  let unsettled = 0;
  for (const t of all) {
    if (t.settled === undefined) { unsettled++; violations.push('promise never settled'); continue; }
    const linked = pending.find((p) => (p as Pending & { link?: Tracked }).link === t);
    const delivered = linked?.tracked.deliveredRevoked;
    if (t.startedRevoked && !(t.settled.ok === false && isScanRouteChanged(t.settled.error))) violations.push('call after revocation was not refused as route-changed');
    if (t.settled.ok && (delivered === true || t.startedRevoked)) violations.push('answer from a revoked route was delivered');
    if (!t.settled.ok && delivered === true && !isScanRouteChanged(t.settled.error)) violations.push('failure after revocation not reported as route change');
    if (!t.settled.ok && delivered === false && !t.startedRevoked && t.settled.error !== linked?.tracked.innerError && !isScanRouteChanged(t.settled.error)) violations.push('unexpected error identity');
  }
  if (unauthorized > 0) violations.push(`${unauthorized} inner call(s) started after revocation`);
  return { violations, unauthorizedInnerCalls: unauthorized, pendingAtEnd: unsettled };
}

const noPostCheck: GuardFactory = (inner, assertCurrent) => ({
  chainId: inner.chainId,
  request: async (m, p) => { assertCurrent(); return inner.request(m, p); },
  blockNumber: async () => { assertCurrent(); return inner.blockNumber(); },
  getBlock: async (n) => { assertCurrent(); return inner.getBlock(n); },
  getLogs: async (f) => { assertCurrent(); return inner.getLogs(f); },
});
const noPreCheck: GuardFactory = (inner, assertCurrent) => {
  const post = async <T>(call: () => Promise<T>): Promise<T> => { try { const out = await call(); assertCurrent(); return out; } catch (e) { assertCurrent(); throw e; } };
  return { chainId: inner.chainId, request: (m, p) => post(() => inner.request(m, p)), blockNumber: () => post(() => inner.blockNumber()), getBlock: (n) => post(() => inner.getBlock(n)), getLogs: (f) => post(() => inner.getLogs(f)) };
};
const noFailureRecheck: GuardFactory = (inner, assertCurrent) => {
  const wrap = async <T>(call: () => Promise<T>): Promise<T> => { assertCurrent(); const out = await call(); assertCurrent(); return out; };
  return { chainId: inner.chainId, request: (m, p) => wrap(() => inner.request(m, p)), blockNumber: () => wrap(() => inner.blockNumber()), getBlock: (n) => wrap(() => inner.getBlock(n)), getLogs: (f) => wrap(() => inner.getLogs(f)) };
};

// ------------------------------------------------------------------------------- scheduler model (calls interleaved with revocations)
type SStep =
  | { readonly t: 'call'; readonly kind: 'request' | 'blockNumber' | 'getLogs'; readonly fails: boolean }
  | { readonly t: 'revoke' }
  | { readonly t: 'release' };
const schedulerCase = fc.tuple(fc.scheduler(), fc.array(fc.oneof(
  { weight: 5, arbitrary: fc.record({ t: fc.constant('call' as const), kind: fc.constantFrom<'request' | 'blockNumber' | 'getLogs'>('request', 'blockNumber', 'getLogs'), fails: fc.boolean() }) },
  { weight: 2, arbitrary: fc.constant({ t: 'revoke' as const }) },
  { weight: 3, arbitrary: fc.constant({ t: 'release' as const }) },
), { minLength: 2, maxLength: 14 }));

interface SchedulerOutcome { calls: number; startedAfterRevoke: number; answersAfterRevoke: number; innerStartedAfterRevoke: number; leaks: number; routeRefusals: number; violations: string[] }
/**
 * Calls start one by one; between them the scheduler releases queued answers, and a revocation lands as a scheduled task.
 * So some calls start before the revocation (their answers may arrive after it) and others start after it (they must be
 * refused before any inner call).
 */
async function runSchedulerCase(makeGuard: GuardFactory, [s, steps]: readonly [fc.Scheduler, readonly SStep[]]): Promise<SchedulerOutcome> {
  let revoked = false;
  let innerStartedAfterRevoke = 0;
  const innerAnswerRevoked = new Map<number, boolean>();
  let n = 0;
  const mk = (fails: boolean): Promise<unknown> => {
    if (revoked) innerStartedAfterRevoke++;
    const i = n++;
    return s.schedule(fails ? Promise.reject(new Error('late failure')) : Promise.resolve('x'), `answer ${i}`).finally(() => { innerAnswerRevoked.set(i, revoked); });
  };
  let pendingFails = false;
  const next = (): Promise<unknown> => { return mk(pendingFails); };
  const inner: RpcClient = { chainId: 84532, request: () => next(), blockNumber: async () => { await next(); return 1n; }, getBlock: async () => { await next(); return null; }, getLogs: async () => { await next(); return []; } };
  const guarded = makeGuard(inner, () => { if (revoked) throw new UserFacingError(SCAN_ROUTE_CHANGED); });
  const calls: { startedRevoked: boolean; innerIdx: number | undefined; outcome: Promise<'ok' | 'route' | 'inner'> }[] = [];
  for (const step of steps) {
    if (step.t === 'call') {
      pendingFails = step.fails;
      const before = n;
      const startedRevoked = revoked;
      const call = step.kind === 'request' ? guarded.request('m', []) : step.kind === 'blockNumber' ? guarded.blockNumber() : guarded.getLogs({ address: FAKE_ANNOUNCER, topics: [], fromBlock: 0n, toBlock: 1n });
      calls.push({ startedRevoked, innerIdx: n > before ? before : undefined, outcome: call.then(() => 'ok' as const, (e: unknown) => (isScanRouteChanged(e) ? 'route' as const : 'inner' as const)) });
    } else if (step.t === 'revoke') {
      await s.waitFor(s.schedule(Promise.resolve(), 'revoke').then(() => { revoked = true; }));
    } else if (s.count() > 0) {
      await s.waitOne();
    }
  }
  // Revocation is monotonic; if none happened yet, answers for the remaining calls are simply delivered in scheduler order.
  await s.waitAll();
  const outcomes = await Promise.all(calls.map((c) => c.outcome));
  const violations: string[] = [];
  let leaks = 0; let startedAfterRevoke = 0; let answersAfterRevoke = 0; let routeRefusals = 0;
  calls.forEach((c, k) => {
    const outcome = outcomes[k]!;
    if (outcome === 'route') routeRefusals++;
    const answeredRevoked = c.innerIdx === undefined ? undefined : innerAnswerRevoked.get(c.innerIdx);
    if (c.startedRevoked) {
      startedAfterRevoke++;
      if (outcome !== 'route') { leaks++; violations.push(`LEAK: call started after revocation ended as ${outcome}`); }
      if (c.innerIdx !== undefined) violations.push('inner call started after revocation');
    }
    if (answeredRevoked === true) { answersAfterRevoke++; if (outcome !== 'route') { leaks++; violations.push(`answer delivered after revocation ended as ${outcome}`); } }
    if (outcome === 'ok' && answeredRevoked !== false) violations.push('success without an answer from an unrevoked route');
  });
  if (innerStartedAfterRevoke > 0) violations.push(`${innerStartedAfterRevoke} inner call(s) started after revocation`);
  return { calls: calls.length, startedAfterRevoke, answersAfterRevoke, innerStartedAfterRevoke, leaks, routeRefusals, violations };
}

const opsArb = fc.array(opArb, { minLength: 1, maxLength: 24 });

describe('guardScanClient under consent revocation and cancellation interleavings', () => {
  it('after revoke/settings change/lock: no further inner call, late answers discarded, nothing left pending', async () => {
    let unauthorized = 0;
    let pendingAtEnd = 0;
    await checkAsync({ area: AREA, property: 'guard-sequences', campaign: 'consent', baseRuns: 240, seedOffset: 20 }, opsArb, async (ops) => {
      const r = await runTrace(guardScanClient, ops);
      unauthorized += r.unauthorizedInnerCalls;
      pendingAtEnd += r.pendingAtEnd;
      expect(r.violations).toEqual([]);
    }, () => ({ unauthorizedInnerCalls: unauthorized, pendingAtEnd }));
    expect(unauthorized).toBe(0);
    expect(pendingAtEnd).toBe(0);
  });

  it('fc.scheduler: calls start before AND after the revocation; answers in any order never leak across it', async () => {
    const stats = { calls: 0, startedAfterRevoke: 0, answersAfterRevoke: 0, innerAfterRevoke: 0, leaks: 0, routeRefusals: 0, cases: 0 };
    await checkAsync({ area: AREA, property: 'guard-scheduler', campaign: 'consent', baseRuns: 100, seedOffset: 21 }, schedulerCase, async (c) => {
      const r = await runSchedulerCase(guardScanClient, c);
      stats.cases++; stats.calls += r.calls; stats.startedAfterRevoke += r.startedAfterRevoke; stats.answersAfterRevoke += r.answersAfterRevoke;
      stats.innerAfterRevoke += r.innerStartedAfterRevoke; stats.leaks += r.leaks; stats.routeRefusals += r.routeRefusals;
      expect(r.violations).toEqual([]);
    }, () => ({ calls: stats.calls, callsStartedAfterRevoke: stats.startedAfterRevoke }));
    // Non-vacuous: a material share of calls really started after the revocation, answers really arrived after it, and the guard
    // refused (0 inner calls for those) rather than the calls simply never existing.
    expect(stats.calls).toBeGreaterThan(0);
    expect(stats.startedAfterRevoke / stats.calls, 'share of calls that started after the revocation').toBeGreaterThanOrEqual(0.15);
    expect(stats.answersAfterRevoke).toBeGreaterThan(0);
    expect(stats.innerAfterRevoke).toBe(0);
    expect(stats.leaks).toBe(0);
    expect(stats.routeRefusals).toBeGreaterThanOrEqual(stats.startedAfterRevoke);
    recordExtra('guardScheduler', { ...stats, shareStartedAfterRevoke: stats.startedAfterRevoke / stats.calls });
  });

  it('control: the scheduler property flags a guard without pre-check, post-check or failure re-check', async () => {
    for (const bad of [noPreCheck, noPostCheck, noFailureRecheck]) {
      await expectDetected(schedulerCase, async (c) => { const r = await runSchedulerCase(bad, c); if (r.violations.length > 0) throw new Error(r.violations.join()); }, 20261209, 400);
    }
    // The pre-check control is caught through "inner call started after revoke"; the post-check control through answers delivered after it.
    let inner = 0;
    await fc.assert(fc.asyncProperty(schedulerCase, async (c) => { const r = await runSchedulerCase(noPreCheck, c); inner += r.innerStartedAfterRevoke; }), { numRuns: 200, seed: 20261209 });
    expect(inner, 'no-pre-check guard: inner calls started after revoke').toBeGreaterThan(0);
    let postLeaks = 0;
    await fc.assert(fc.asyncProperty(schedulerCase, async (c) => { postLeaks += (await runSchedulerCase(noPostCheck, c)).leaks; }), { numRuns: 200, seed: 20261209 });
    expect(postLeaks, 'no-post-check guard: answers delivered after revocation (LEAK)').toBeGreaterThan(0);
  });

  it('control: the oracle flags guards with a missing post-answer re-check, pre-check or failure re-check', async () => {
    for (const bad of [noPostCheck, noPreCheck, noFailureRecheck]) {
      await expectDetected(opsArb, async (ops) => { const r = await runTrace(bad, ops); if (r.violations.length > 0) throw new Error(r.violations.join()); }, 20261209, 2000);
    }
    // And the reference guard passes the very same generator (no false positive).
    await fc.assert(fc.asyncProperty(opsArb, async (ops) => { expect((await runTrace(guardScanClient, ops)).violations).toEqual([]); }), { numRuns: 200, seed: 20261209 });
  });
});

// -------------------------------------------------------------------------------------------- network faults
type Fault = 'ok' | 'malformed' | 'wrong-id' | 'batch' | 'rpc-error' | 'http500' | 'http429' | 'throw' | 'abort' | 'oversize' | 'delay' | 'revoke-mid' | 'null-result' | 'wrong-chain' | 'empty';
const FAULTS: readonly Fault[] = ['ok', 'ok', 'ok', 'malformed', 'wrong-id', 'batch', 'rpc-error', 'http500', 'http429', 'throw', 'abort', 'oversize', 'delay', 'revoke-mid', 'null-result', 'wrong-chain', 'empty'];
type NetOp = { readonly t: 'call'; readonly on: 'base' | 'scan'; readonly kind: 'blockNumber' | 'request' | 'getBlock' | 'getLogs' } | { readonly t: 'revoke' };
const netOps: fc.Arbitrary<NetOp> = fc.oneof(
  { weight: 6, arbitrary: fc.record({ t: fc.constant('call' as const), on: fc.constantFrom<'base' | 'scan'>('base', 'scan'), kind: fc.constantFrom<'blockNumber' | 'request' | 'getBlock' | 'getLogs'>('blockNumber', 'request', 'getBlock', 'getLogs') }) },
  { weight: 2, arbitrary: fc.constant({ t: 'revoke' as const }) },
);
// Opening the clients performs the first few sends (chain-id and head checks). Most sequences therefore start with a benign run of
// answers so they reach the request/answer/revoke interleavings; a minority is fully chaotic so open-time failures stay covered.
const faultSeq = fc.tuple(fc.boolean(), fc.boolean(), fc.boolean(), fc.array(fc.constantFrom(...FAULTS), { minLength: 1, maxLength: 12 }), fc.nat(5)).map(([a, b, c, rest, k]) => {
  const chaos = !(a || b || c); // 7 in 8 sequences get the benign prefix
  const prefix: Fault[] = chaos ? [] : Array.from({ length: 2 + (k % 4) }, (_, i) => (i % 3 === 2 ? 'delay' : 'ok') as Fault);
  return [...prefix, ...rest];
});
const ALLOWED_ERRORS = new Set(['ChainAdapterError', 'UserFacingError', 'ScanSourceError']);

describe('scan clients over faulty networks (RpcClient answers malformed, delayed, failed, timed out, aborted)', () => {
  it('every outcome is a typed non-leaking error or a well-formed value, and nothing is sent after revocation', async () => {
    const errorNames = new Map<string, number>();
    // createClient's back-off uses the global setTimeout (openScanClients cannot inject a sleep into it): compress every delay
    // to 0 ms so retries still run in order but the campaign does not wait out real back-off.
    const realSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = ((fn: () => void, _ms?: number, ...rest: unknown[]) => realSetTimeout(fn, 0, ...rest)) as typeof setTimeout;
    let sequences = 0;
    let revokedSends = 0;
    // Where each sequence ended: open failed / opened but no call ran / calls only / calls before and after a revocation.
    const dist = { openFailed: 0, openedNoCall: 0, callsOnly: 0, callsAndRevoke: 0, callsBeforeAndAfterRevoke: 0, callsAfterRevokeOnly: 0, answersDelivered: 0, errorsAfterRequest: 0 };
    try { await checkAsync({ area: AREA, property: 'network-faults', campaign: 'network-fault', baseRuns: 200, seedOffset: 22 }, fc.tuple(faultSeq, fc.array(netOps, { minLength: 1, maxLength: 10 })), async ([faults, ops]) => {
      sequences++;
      let revoked = false;
      let sends = 0;
      let sendsAtRevoke = -1;
      const fetchImpl = async (_url: string, init: RequestInit): Promise<Response> => {
        const fault = faults[sends % faults.length]!;
        sends++;
        const body = JSON.parse(typeof init.body === 'string' ? init.body : '{}') as { id: number; method: string };
        const good = (result: unknown, id = body.id): Response => new Response(JSON.stringify({ jsonrpc: '2.0', id, result }), { status: 200, headers: { 'content-type': 'application/json' } });
        const okResult = body.method === 'eth_chainId' ? '0x14a34' : body.method === 'eth_blockNumber' ? '0x10' : null;
        switch (fault) {
          case 'ok': return good(okResult);
          case 'malformed': return new Response(`{"jsonrpc":"2.0",${MARKER}`, { status: 200 });
          case 'wrong-id': return good(okResult, body.id + 7);
          case 'batch': return new Response(JSON.stringify([{ jsonrpc: '2.0', id: body.id, result: okResult }]), { status: 200 });
          case 'rpc-error': return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, error: { code: -32000, message: `execution reverted ${MARKER}` } }), { status: 200 });
          case 'http500': return new Response(`upstream ${MARKER}`, { status: 500 });
          case 'http429': return new Response('slow down', { status: 429 });
          case 'throw': throw new TypeError(`network down ${MARKER}`);
          case 'abort': throw new DOMException(`aborted ${MARKER}`, 'AbortError');
          case 'oversize': return new Response('9'.repeat(3 * 1024 * 1024), { status: 200 });
          case 'delay': for (let i = 0; i < 25; i++) await Promise.resolve(); return good(okResult);
          case 'revoke-mid': revoked = true; sendsAtRevoke = sends; return good(okResult);
          case 'null-result': return good(null);
          case 'wrong-chain': return good(body.method === 'eth_chainId' ? '0x1' : okResult);
          case 'empty': return new Response('', { status: 200 });
        }
      };
      const assertCurrent = (): void => { if (revoked) throw new UserFacingError(SCAN_ROUTE_CHANGED); };
      const plan = planScan({ ...DEFAULT_SCAN_PRIVACY, transport: 'tor-browser', endpoints: { 84532: 'https://scan.example.org' } }, chain);
      if (plan.kind !== 'ready') throw new Error('plan');
      const check = (e: unknown, afterRevoke: boolean): void => {
        expect(e instanceof Error, `non-Error rejection ${String(e)}`).toBe(true);
        const name = (e as Error).name;
        errorNames.set(name, (errorNames.get(name) ?? 0) + 1);
        expect(ALLOWED_ERRORS.has(name), `unexpected error type ${name}`).toBe(true);
        expect(leaks(e), 'error text echoes remote/input data').toBe(false);
        if (afterRevoke) expect(isScanRouteChanged(e) || sendsAtRevoke < 0).toBe(true);
      };
      let clients: Awaited<ReturnType<typeof openScanClients>>;
      try {
        clients = await openScanClients({ plan, chain, announcer: FAKE_ANNOUNCER, appRpc: () => Promise.resolve(undefined), fetchImpl, sleep: () => Promise.resolve(), assertCurrent });
      } catch (e) { dist.openFailed++; check(e, revoked); if (revoked) { expect(sends).toBe(sendsAtRevoke); } return; }
      let callsRun = 0; let callsBeforeRevoke = 0; let callsAfterRevoke = 0; let sawRevoke = false;
      for (const op of ops) {
        if (op.t === 'revoke') { revoked = true; sawRevoke = true; if (sendsAtRevoke < 0) sendsAtRevoke = sends; continue; }
        callsRun++; if (revoked) callsAfterRevoke++; else callsBeforeRevoke++;
        const client = op.on === 'base' ? clients!.base : clients!.scan;
        const sentBefore = sends;
        const wasRevoked = revoked;
        try {
          const call = op.kind === 'blockNumber' ? client.blockNumber() : op.kind === 'request' ? client.request('eth_blockNumber', []) : op.kind === 'getBlock' ? client.getBlock(1n) : client.getLogs({ address: FAKE_ANNOUNCER, topics: [], fromBlock: 0n, toBlock: 1n });
          const value = await call;
          if (wasRevoked) throw new Error('a call started after revocation succeeded');
          dist.answersDelivered++;
          if (op.kind === 'blockNumber') expect(typeof value).toBe('bigint');
        } catch (e) {
          if (!wasRevoked) dist.errorsAfterRequest++;
          check(e, wasRevoked || revoked);
        }
        if (wasRevoked) expect(sends, 'bytes left the page after revocation').toBe(sentBefore);
        expect(sends - sentBefore).toBeLessThanOrEqual(40);
      }
      if (callsRun === 0) dist.openedNoCall++; else if (!sawRevoke) dist.callsOnly++; else { dist.callsAndRevoke++; if (callsBeforeRevoke > 0 && callsAfterRevoke > 0) dist.callsBeforeAndAfterRevoke++; else if (callsAfterRevoke > 0) dist.callsAfterRevokeOnly++; }
      if (sendsAtRevoke >= 0) { revokedSends += sends - sendsAtRevoke; expect(sends).toBe(sendsAtRevoke); }
    }, () => ({ sequences, sendsAfterRevocation: revokedSends })); } finally { globalThis.setTimeout = realSetTimeout; }
    expect(revokedSends).toBe(0);
    const reached = sequences - dist.openFailed - dist.openedNoCall;
    recordExtra('networkFaultDistribution', { sequences, ...dist, reachedRequestAnswerRevoke: reached, reachedShare: reached / sequences });
    // Rebalanced: at least 70% of sequences get past openScanClients and run request/answer calls (the rest exercise open-time failures).
    expect(reached / sequences, `sequences past openScanClients: ${reached}/${sequences}`).toBeGreaterThanOrEqual(0.7);
    expect(dist.callsAndRevoke, 'sequences with calls and a revocation').toBeGreaterThan(0);
    expect(dist.callsBeforeAndAfterRevoke, 'sequences with calls on both sides of a revocation').toBeGreaterThan(0);
    expect(dist.openFailed, 'open-time failures stay covered').toBeGreaterThan(0);
    expect(dist.answersDelivered).toBeGreaterThan(0);
    recordExtra('networkFaultErrorTypes', Object.fromEntries(errorNames));
  });
});
