/**
 * D11: proving runs off the main thread, single threaded. The page CSP allows only same-origin workers and no wasm
 * evaluation on the page, so snarkjs must not spawn blob workers.
 */
import { createSdkCrypto } from '@ghostpay/external-pools-privacypools/sdk-crypto';
import type { ProverJob, ProverReply } from './proverProtocol';

interface Scope {
  Worker?: unknown;
  onmessage: ((e: { readonly data: ProverJob }) => void) | null;
  postMessage(reply: ProverReply): void;
}

const scope = self as unknown as Scope;
scope.Worker = undefined;

async function perform({ op, input, artifacts }: ProverJob): Promise<unknown> {
  const crypto = await createSdkCrypto((circuit, kind) => {
    const bytes = artifacts[`${circuit}.${kind}`];
    return bytes === undefined ? Promise.reject(new Error('missing artifact')) : Promise.resolve(bytes);
  });
  return (crypto[op] as (i: unknown) => Promise<unknown>).call(crypto, input);
}

/**
 * Mitigation for WebKit bug 325822. Verified on the bug: fixed 2026-12-14 (330220@main); a dedicated worker's run loop
 * checked its timers before registering to be told of new ones, so an idle worker could leave a promise pending until
 * an unrelated event woke it. It was reported for Atomics.waitAsync. Our inference, not stated on the bug: the
 * WebAssembly compile and instantiate awaited here can stall the same way. A timer keeps waking the loop while a job is
 * pending. Released Safari and the pinned Playwright WebKit predate the fix.
 */
const WAKE_MS = 50;

scope.onmessage = (e) => {
  const wake = setInterval(() => undefined, WAKE_MS);
  void perform(e.data).then(
    (value) => { scope.postMessage({ ok: true, value }); },
    () => { scope.postMessage({ ok: false }); },
  ).finally(() => { clearInterval(wake); });
};

