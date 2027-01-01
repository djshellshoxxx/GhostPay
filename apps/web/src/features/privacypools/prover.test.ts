import type { PrivacyPoolsCrypto } from '@ghostpay/external-pools-privacypools';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { webCrypto, type ProverWorker } from './proverClient';
import type { ProverJob, ProverReply } from './proverProtocol';

const factory = vi.hoisted(() => ({ create: vi.fn() }));
vi.mock('@ghostpay/external-pools-privacypools/sdk-crypto', () => ({ createSdkCrypto: factory.create }));

const base = { precommitment: () => 3n, artifactDigests: () => Promise.resolve({}) } as unknown as PrivacyPoolsCrypto;
const artifacts = (circuit: string, kind: string) => Promise.resolve(new TextEncoder().encode(`${circuit}.${kind}`));
const bundle = { proof: { pi_a: [], pi_b: [], pi_c: [] }, publicSignals: [] };

function fakeWorker(answer?: ProverReply | 'error') {
  const jobs: ProverJob[] = [];
  const worker: ProverWorker & { terminated: boolean } = {
    terminated: false, onmessage: null, onerror: null,
    postMessage(job) {
      jobs.push(job);
      queueMicrotask(() => {
        if (answer === 'error') worker.onerror?.(new Event('error'));
        else if (answer !== undefined) worker.onmessage?.({ data: answer });
      });
    },
    terminate() { worker.terminated = true; },
  };
  return { worker, jobs };
}

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.resetModules(); factory.create.mockReset(); });

describe('prover client', () => {
  it('keeps hashing on the page and proves in a fresh worker that it then terminates', async () => {
    const { worker, jobs } = fakeWorker({ ok: true, value: bundle });
    const crypto = webCrypto(base, artifacts, () => worker);
    expect(crypto.precommitment(1n, 2n)).toBe(3n);
    await expect(crypto.proveRagequit({ value: 1n, label: 2n, nullifier: 3n, secret: 4n })).resolves.toEqual(bundle);
    expect(jobs[0]!.op).toBe('proveRagequit');
    expect(Object.keys(jobs[0]!.artifacts).sort()).toEqual(['commitment.vkey', 'commitment.wasm', 'commitment.zkey']);
    expect(worker.terminated).toBe(true);
  });

  it.each([['a refusal', { ok: false } as const], ['a crash', 'error' as const], ['silence', undefined]])('fails closed on %s', async (_n, answer) => {
    const { worker } = fakeWorker(answer);
    const crypto = webCrypto(base, artifacts, () => worker, 20);
    await expect(crypto.verifyWithdrawal(bundle)).rejects.toThrow(/proof/i);
    expect(worker.terminated).toBe(true);
  });

  it('does not spawn a worker when aborted while loading artifacts', async () => {
    const controller = new AbortController();
    const spawn = vi.fn(() => fakeWorker().worker);
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const slowArtifacts = async (circuit: string, kind: string) => {
      await held;
      return new TextEncoder().encode(`${circuit}.${kind}`);
    };
    const crypto = webCrypto(base, slowArtifacts, spawn, 60_000, () => controller.signal);
    const pending = crypto.proveRagequit({ value: 1n, label: 2n, nullifier: 3n, secret: 4n });
    try {
      controller.abort();
      await expect(pending).rejects.toMatchObject({ code: 'VAULT_LOCKED' });
      expect(spawn).not.toHaveBeenCalled();
    } finally {
      release();
    }
  });

  it('terminates an in-flight worker immediately when aborted before timeoutMs', async () => {
    const controller = new AbortController();
    const { worker } = fakeWorker(undefined);
    const crypto = webCrypto(base, artifacts, () => worker, 60_000, () => controller.signal);
    const pending = crypto.proveRagequit({ value: 1n, label: 2n, nullifier: 3n, secret: 4n });
    await vi.waitFor(() => { expect(worker.onmessage).not.toBeNull(); });
    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: 'VAULT_LOCKED' });
    expect(worker.terminated).toBe(true);
  });
});

describe('prover worker', () => {
  async function start(job: ProverJob) {
    let reply: ((r: ProverReply) => void) | undefined;
    const done = new Promise<ProverReply>((resolve) => { reply = resolve; });
    const scope = { Worker: class {}, onmessage: null as ((e: { data: ProverJob }) => void) | null, postMessage: (r: ProverReply) => { reply!(r); } };
    vi.stubGlobal('self', scope);
    await import('./prover.worker');
    scope.onmessage!({ data: job });
    return { done, scope };
  }

  async function run(job: ProverJob): Promise<ProverReply> {
    const { done, scope } = await start(job);
    const result = await done;
    expect(scope.Worker).toBeUndefined();
    return result;
  }

  it('runs one operation with the artifact bytes it was given and never spawns workers', async () => {
    const prove = vi.fn(() => Promise.resolve(bundle));
    factory.create.mockImplementation(async (provider: (c: string, k: string) => Promise<Uint8Array>) => {
      await expect(provider('withdraw', 'zkey')).resolves.toEqual(new Uint8Array([9]));
      return { proveWithdrawal: prove };
    });
    await expect(run({ op: 'proveWithdrawal', input: { value: 1n }, artifacts: { 'withdraw.zkey': new Uint8Array([9]) } }))
      .resolves.toEqual({ ok: true, value: bundle });
    expect(prove).toHaveBeenCalledWith({ value: 1n });
  });

  it('reports failure without any detail, which could carry note secrets', async () => {
    factory.create.mockRejectedValue(new Error('secret=123'));
    await expect(run({ op: 'proveRagequit', input: {}, artifacts: {} })).resolves.toEqual({ ok: false });
  });

  it.each([['success', true], ['failure', false]])('keeps a timer running only while the job is pending, through %s', async (_n, ok) => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    let settle: (() => void) | undefined;
    const pending = new Promise((resolve, reject) => { settle = () => { if (ok) resolve(bundle); else reject(new Error('no')); }; });
    factory.create.mockResolvedValue({ proveRagequit: () => pending });
    expect(vi.getTimerCount()).toBe(0);
    const { done } = await start({ op: 'proveRagequit', input: {}, artifacts: {} });
    await vi.advanceTimersByTimeAsync(500);
    expect(vi.getTimerCount()).toBe(1);
    settle!();
    await expect(done).resolves.toMatchObject({ ok });
    await new Promise((resolve) => { setTimeout(resolve); });
    expect(vi.getTimerCount()).toBe(0);
  });
});
