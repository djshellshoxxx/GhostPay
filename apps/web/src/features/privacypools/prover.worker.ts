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

scope.onmessage = (e) => {
  perform(e.data).then(
    (value) => { scope.postMessage({ ok: true, value }); },
    () => { scope.postMessage({ ok: false }); },
  );
};

