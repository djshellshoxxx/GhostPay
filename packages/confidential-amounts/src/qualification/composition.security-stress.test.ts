/**
 * Deterministic composition stress, not a live FHE/relayer qualification. The authority and
 * guard are real; the external SDK port deliberately ignores cancellation until its gate opens.
 * Four seeds x 36 epochs x 15 requests = 2,160 mixed operation attempts, bounded to 30s/seed.
 */
import { describe, expect, it } from 'vitest';
import type { Hex } from 'viem';
import type { ZamaRequestOptions, ZamaSdkPort, ZamaSession } from '../backends/zama.js';
import { CtError } from '../errors.js';
import { PAYER, ROUTER, STEALTH_KEY } from '../fixtures.testutil.js';
import { evidence, publicDecryption } from '../backends/zama.testutil.js';
import { SessionAuthority, type AuthorityClock, type LeaseKind } from './authority.js';
import { GuardedZamaPort } from './composition.js';

const CHAIN = 11155111;
const HANDLE: Hex = `0x${'cd'.repeat(21)}00${BigInt(CHAIN).toString(16).padStart(16, '0')}0500`;
/** Known-answer encrypt evidence and KMS decryption proof (the guarded port checks their structure, P13-15). */
const EV = evidence(CHAIN);
const DPROOF = publicDecryption(CHAIN).decryptionProof;
const SEEDS = [0x50413001, 0x50413002, 0x50413003, 0x50413004];
const KINDS = ['encrypt', 'user-decrypt', 'public-decrypt'] as const;

function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

function nextRandom(seed: number): () => number {
  let value = seed >>> 0;
  return () => { value = (Math.imul(value, 1664525) + 1013904223) >>> 0; return value; };
}

class Clock implements AuthorityClock {
  #now = 0;
  #id = 0;
  readonly timers = new Map<number, { at: number; fn: () => void }>();
  readonly now = (): number => this.#now;
  readonly setTimer = (fn: () => void, ms: number): number => {
    const id = ++this.#id;
    this.timers.set(id, { at: this.#now + ms, fn });
    return id;
  };
  readonly clearTimer = (id: unknown): void => { this.timers.delete(id as number); };
  advance(ms: number, fire: boolean): void {
    this.#now += ms;
    if (fire) for (const [id, timer] of [...this.timers]) {
      if (timer.at <= this.#now && this.timers.delete(id)) timer.fn();
    }
  }
}

async function invoke(session: ZamaSession, kind: LeaseKind): Promise<void> {
  if (kind === 'encrypt') {
    expect(await session.encrypt({ contractAddress: ROUTER, userAddress: PAYER, value: 1000n }))
      .toEqual(EV);
  } else if (kind === 'user-decrypt') {
    expect(await session.decryptValue({ handle: HANDLE, contractAddress: ROUTER })).toBe(42n);
  } else {
    expect(await session.decryptPublic(HANDLE)).toEqual({ cleartext: 9n, decryptionProof: DPROOF });
  }
}

describe('P13 repeated guarded SDK epochs with uncancellable underlying work', () => {
  it.each(SEEDS)('preserves single-session authority, FIFO survivors and late-result refusal, seed %i', async seed => {
    const random = nextRandom(seed);
    const clock = new Clock();
    const authority = new SessionAuthority({ maxQueued: 8, deadlineMs: 100 }, clock);
    let attempts = 0;
    for (let round = 0; round < 36; round++) {
      authority.unlock();
      const mode = round % 6;
      const phase = Math.floor(round / 6) % 2 === 0 ? 'open' : 'request';
      const entered = gate();
      const release = gate();
      const opened: number[] = [];
      const closed: number[] = [];
      const fences: (() => void)[] = [];
      const options: ZamaRequestOptions[] = [];
      let live = 0;
      let peakLive = 0;
      let pending = 0;
      let peakPending = 0;
      const controllers = Array.from({ length: 15 }, () => new AbortController());
      const outcomes = new Map<number, Promise<string>>();
      const waitForSdk = async (): Promise<void> => {
        pending++;
        peakPending = Math.max(peakPending, pending);
        entered.resolve();
        try { await release.promise; } finally { pending--; }
      };
      const run = (id: number): Promise<string> => {
        attempts++;
        const kind = KINDS[(id + random()) % KINDS.length]!;
        const inner: ZamaSdkPort = {
          async open(input) {
            input.fence?.();
            if (input.fence !== undefined) fences.push(input.fence);
            opened.push(id);
            live++;
            peakLive = Math.max(peakLive, live);
            if (id === 0 && phase === 'open') await waitForSdk();
            let isClosed = false;
            const request = async (o?: ZamaRequestOptions): Promise<void> => {
              options.push(o ?? {});
              if (id === 0 && phase === 'request') await waitForSdk();
            };
            return {
              encrypt: async (_p, o) => { await request(o); return EV; },
              decryptValue: async (_p, o) => { await request(o); return 42n; },
              decryptPublic: async (_h, o) => { await request(o); return { cleartext: 9n, decryptionProof: DPROOF }; },
              close: () => { if (!isClosed) { isClosed = true; closed.push(id); live--; } },
            };
          },
        };
        const port = new GuardedZamaPort({ inner, authority, chainId: CHAIN, requestTimeoutMs: 37, kind, signal: controllers[id]!.signal });
        const result = (async () => {
          const session = await port.open({ chainId: CHAIN, ...(kind === 'user-decrypt' ? { stealthKey: STEALTH_KEY } : {}) });
          try { await invoke(session, kind); } finally { session.close(); }
        })().then(() => 'ok', (error: unknown) => {
          if (!(error instanceof CtError)) throw error;
          return error.code;
        });
        outcomes.set(id, result);
        return result;
      };

      try {
        void run(0);
        await entered.promise;
        for (let id = 1; id < 14; id++) void run(id);
        expect(authority.stats()).toMatchObject({ active: 1, queued: 8 });
        const cancelled = new Set<number>();
        while (cancelled.size < 2) cancelled.add(1 + random() % 8);
        for (const id of cancelled) controllers[id]!.abort();

        const reason = ['ok', 'CANCELLED', 'SESSION_LOCKED', 'STALE_RESULT', 'TIMEOUT', 'TIMEOUT'][mode]!;
        if (mode === 1) controllers[0]!.abort();
        else if (mode === 2) { authority.lock(); authority.unlock(); }
        else if (mode === 3) authority.unlock();
        else if (mode >= 4) clock.advance(101, mode === 4);
        void run(14); // Accepted in the current epoch, after the old deadline where applicable.

        if (mode >= 1 && mode <= 4) {
          expect(await outcomes.get(0)!).toBe(reason);
          // Rejection/termination is not proof that uncancellable work stopped. The next SDK must wait.
          expect(opened).toEqual([0]);
          expect(pending).toBe(1);
          expect(authority.stats().active).toBe(1);
        }
        release.resolve();
        const result = await Promise.all([...outcomes].map(async ([id, outcome]) => [id, await outcome] as const));
        for (const [id, outcome] of result) {
          const expected = id === 14 ? 'ok' : id >= 9 ? 'QUEUE_FULL' : cancelled.has(id) ? 'CANCELLED'
            : id === 0 ? reason : mode <= 1 ? 'ok' : reason;
          expect(outcome, `round=${String(round)} phase=${phase} job=${String(id)}`).toBe(expected);
        }
        const survivors = mode <= 1 ? Array.from({ length: 8 }, (_, i) => i + 1).filter(id => !cancelled.has(id)) : [];
        expect(opened).toEqual([0, ...survivors, 14]);
        expect({ live, pending, peakLive, peakPending }, `round=${String(round)} phase=${phase} mode=${String(mode)}`)
          .toEqual({ live: 0, pending: 0, peakLive: 1, peakPending: 1 });
        expect(closed).toEqual(opened);
        expect(options.length).toBeGreaterThan(0);
        for (const option of options) {
          expect(option.signal?.aborted).toBe(true);
          expect(option.timeout).toBeGreaterThanOrEqual(1);
          expect(option.timeout).toBeLessThanOrEqual(37);
        }
        for (const fence of fences) expect(fence).toThrow(CtError);
        expect(authority.stats()).toMatchObject({ active: 0, queued: 0, peakActive: 1, peakQueued: 8 });
        expect(clock.timers.size).toBe(0);
      } finally {
        release.resolve();
        authority.lock();
        await Promise.allSettled([...outcomes.values()]);
      }
    }
    expect(attempts).toBe(540);
    expect(authority.stats().refusedQueueFull).toBe(36 * 5);
  }, 30_000);
});
