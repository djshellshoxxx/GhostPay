/**
 * Seeded cancellation/termination race schedules for proveInWorker. Each run places an abort, worker replies,
 * crashes and the deadline at distinct fake-clock times; the earliest event must decide the single outcome,
 * the worker must be terminated exactly once, and later events (including through handlers captured before
 * cleanup) must be ignored. The seeds are the regression record; add minimized failing seeds, never replace.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProverError, type ProveRequest, type WorkerRequest } from './prover.js';
import { proveInWorker, type ProverWorker } from './workerClient.js';

const SEEDS = [0x5eed0001, 0x5eed0002, 0x0c0ffee5, 0x00816816, 0x7e57f00d];
const RUNS = 40;
const SECRET = 'synthetic-witness-do-not-include-in-errors';
const proof = { pi_a: ['1', '2', '1'], pi_b: [['3', '4'], ['5', '6'], ['1', '0']], pi_c: ['7', '8', '1'], protocol: 'groth16', curve: 'bn128' };
const publicSignals = Array.from({ length: 9 }, (_, i) => String(i));
const request: ProveRequest = {
  kind: 'withdraw',
  chainId: 31337,
  inputs: { noteSecret: SECRET },
  artifacts: {
    wasmUrl: 'https://example.invalid/withdraw.wasm',
    zkeyUrl: 'https://example.invalid/withdraw.zkey',
    sha256: { wasm: 'a'.repeat(64), zkey: 'b'.repeat(64) },
    label: 'INSECURE-LOCAL',
  },
};

type Kind = 'abort' | 'success' | 'failure' | 'wrongId' | 'crash' | 'messageError';
const KINDS: readonly Kind[] = ['abort', 'success', 'failure', 'wrongId', 'crash', 'messageError'];
const EXPECTED: Record<Kind | 'timeout', string> = {
  abort: 'ABORTED', success: 'ok', failure: 'PROVE_FAILED', wrongId: 'BAD_PROOF', crash: 'WORKER_FAILED', messageError: 'WORKER_FAILED', timeout: 'TIMEOUT',
};

function prng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

class RaceWorker implements ProverWorker {
  public onmessage: ProverWorker['onmessage'] = null;
  public onerror: ProverWorker['onerror'] = null;
  public onmessageerror: ProverWorker['onmessageerror'] = null;
  public sent: WorkerRequest[] = [];
  public terminations = 0;
  public postMessage(message: WorkerRequest): void { this.sent.push(message); }
  public terminate(): void { this.terminations++; }
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

describe.each(SEEDS)('seeded worker race schedules %#', (seed) => {
  it('settles once on the earliest event, terminates once and ignores late events', async () => {
    const rnd = prng(seed);
    for (let run = 0; run < RUNS; run++) {
      // Distinct times in 1..1000 so the oracle never depends on timer tie ordering.
      const times = new Set<number>();
      const draw = (): number => { let t: number; do { t = 1 + Math.floor(rnd() * 1000); } while (times.has(t)); times.add(t); return t; };
      const timeoutMs = draw();
      const events = Array.from({ length: 1 + Math.floor(rnd() * 4) }, () => ({ kind: KINDS[Math.floor(rnd() * KINDS.length)] as Kind, at: draw() }));
      const preAbort = rnd() < 0.1;

      const worker = new RaceWorker();
      const factory = vi.fn(() => worker);
      const controller = new AbortController();
      if (preAbort) controller.abort();
      const settled = proveInWorker(request, { signal: controller.signal, timeoutMs, workerFactory: factory })
        .then(() => 'ok', (e: unknown) => {
          expect(e).toBeInstanceOf(ProverError);
          expect(String((e as Error).message)).not.toContain(SECRET);
          return (e as ProverError).code;
        });

      // Capture the live handlers once, so late events also exercise the closed guard, not only null handlers.
      const message = worker.onmessage;
      const error = worker.onerror;
      const messageError = worker.onmessageerror;
      const id = worker.sent[0]?.id;
      for (const e of events) {
        setTimeout(() => {
          if (e.kind === 'abort') controller.abort();
          else if (e.kind === 'success') message?.({ data: { id, ok: true, result: { proof, publicSignals } } });
          else if (e.kind === 'failure') message?.({ data: { id, ok: false, code: 'PROVE_FAILED' } });
          else if (e.kind === 'wrongId') message?.({ data: { id: (id ?? 0) + 1, ok: true, result: { proof, publicSignals } } });
          else if (e.kind === 'crash') error?.({ preventDefault: () => undefined });
          else messageError?.();
        }, e.at);
      }
      await vi.advanceTimersByTimeAsync(1001);

      const first = [...events, { kind: 'timeout' as const, at: timeoutMs }].sort((a, b) => a.at - b.at)[0];
      const expected = preAbort ? 'ABORTED' : EXPECTED[first?.kind ?? 'timeout'];
      const schedule = { seed, run, preAbort, timeoutMs, events };
      expect({ schedule, outcome: await settled }).toEqual({ schedule, outcome: expected });
      if (preAbort) {
        expect(factory).not.toHaveBeenCalled();
      } else {
        expect(worker.sent.length).toBe(1);
        expect(worker.terminations).toBe(1);
        expect([worker.onmessage, worker.onerror, worker.onmessageerror]).toEqual([null, null, null]);
      }
      expect(vi.getTimerCount()).toBe(0);
    }
  });
});
