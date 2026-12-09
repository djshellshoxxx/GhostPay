/**
 * Seeded light fuzz and stress for boundedRequest: random chunking, byte caps, abort timing and stalled streams.
 * Invariants: every exchange settles; success returns exactly the streamed bytes and only when within the cap;
 * failures carry only a fixed local code; an aborted caller never observes success.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { boundedRequest, BoundedRequestError } from './boundedRequest';

function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const URL = 'https://fuzz.test/api';
const CODES = new Set(['ABORTED', 'TIMEOUT', 'TOO_LARGE', 'INVALID_OPTIONS', 'TRANSPORT']);

afterEach(() => { vi.useRealTimers(); });

describe('boundedRequest seeded fuzz', () => {
  it('returns exact bytes within the cap and fixed codes otherwise (300 cases)', async () => {
    const next = rng(0x6a5f2026);
    for (let i = 0; i < 300; i++) {
      const chunks: Uint8Array[] = [];
      const n = Math.floor(next() * 6);
      let total = 0;
      for (let c = 0; c < n; c++) {
        const len = Math.floor(next() * 40);
        const chunk = new Uint8Array(len).map(() => Math.floor(next() * 256));
        chunks.push(chunk);
        total += len;
      }
      const maxBytes = 1 + Math.floor(next() * 120);
      const declare = next() < 0.3;
      const status = next() < 0.8 ? 200 : 500;
      const body = new ReadableStream<Uint8Array>({
        start(controller) { for (const chunk of chunks) controller.enqueue(chunk); controller.close(); },
      });
            const result = await boundedRequest(() => Promise.resolve(new Response(body, declare ? { status, headers: { 'content-length': String(total) } } : { status })), URL, {}, { timeoutMs: 5000, maxBytes })
        .then((r) => ({ ok: true as const, r }), (e: unknown) => ({ ok: false as const, e }));
      if (total > maxBytes) {
        expect(result.ok, `case ${String(i)}`).toBe(false);
        if (!result.ok) expect(result.e).toMatchObject({ code: 'TOO_LARGE' });
      } else {
        expect(result.ok, `case ${String(i)}`).toBe(true);
        if (result.ok) {
          expect(result.r.status).toBe(status);
          expect(Array.from(result.r.body)).toEqual(chunks.flatMap((c) => Array.from(c)));
        }
      }
      if (!result.ok) {
        expect(result.e).toBeInstanceOf(BoundedRequestError);
        expect(CODES.has((result.e as BoundedRequestError).code)).toBe(true);
      }
    }
  });

  it('never reports success after the caller aborted, under rapid random abort timing (200 cases)', async () => {
    vi.useFakeTimers();
    const next = rng(0x5eed0003);
    let pending = 0;
    for (let i = 0; i < 200; i++) {
      const ctl = new AbortController();
      const respondAt = Math.floor(next() * 40);
      const abortAt = Math.floor(next() * 40);
      const stall = next() < 0.3;
      const fetchFn = (): Promise<Response> => new Promise((resolve) => {
        setTimeout(() => {
          resolve(stall
            ? new Response(new ReadableStream<Uint8Array>({ pull: () => new Promise(() => undefined), cancel: () => new Promise(() => undefined) }))
            : new Response('ok'));
        }, respondAt);
      });
      let outcome: string = 'pending';
      let abortedBeforeSettle = false;
      void boundedRequest(fetchFn, URL, {}, { timeoutMs: 30, maxBytes: 16, signal: ctl.signal })
        .then(() => { outcome = abortedBeforeSettle ? 'success-after-abort' : 'success'; }, (e: unknown) => {
          outcome = e instanceof BoundedRequestError ? e.code : 'foreign';
        });
      setTimeout(() => { if (outcome === 'pending') abortedBeforeSettle = true; ctl.abort('private reason'); }, abortAt);
      await vi.advanceTimersByTimeAsync(60);
      if (outcome === 'pending') pending++;
      expect(['success', 'ABORTED', 'TIMEOUT']).toContain(outcome);
    }
    expect(pending).toBe(0);
  });
});
