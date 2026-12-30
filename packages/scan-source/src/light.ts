import { ScanSourceError } from './errors.js';
import { assertTestnetChainId } from './guard.js';
import type { FetchRequest, FetchResult, LightClient, PublicLogSource } from './types.js';

/** Options for {@link createLightSource}. */
export interface LightSourceOptions {
  readonly chainId: number;
  readonly lc: LightClient;
  readonly inner: PublicLogSource;
}

/**
 * Light-client scan source (`scanMode = light-client`): runs the `inner` source and checks, against the light
 * client's verified header chain, the block hash of the returned head and of every announcement's block.
 * Any mismatch, or a block the light client cannot vouch for, is a hard error.
 *
 * @security "Verifies answers, does not hide queries": the inner source still sees everything it would see
 * without the light client (NP-L-1). Integrity remains `unverified`: this wrapper checks block identity,
 * not log inclusion or interval completeness. The client's `verifiesLogs` capability is not per-result
 * proof evidence; this interface has no inclusion-proof operation. A server can still omit or alter logs
 * inside a real block. Helios WASM/browser support is UNVERIFIED.
 */
export function createLightSource(o: LightSourceOptions): PublicLogSource {
  assertTestnetChainId(o.chainId);
  return {
    kind: 'light',
    integrity: 'unverified',
    async fetch(req: FetchRequest, signal?: AbortSignal): Promise<FetchResult> {
      assertTestnetChainId(req.chainId);
      if (req.chainId !== o.chainId) throw new ScanSourceError('INVALID_ARGUMENT', 'chain id mismatch');
      const res = await o.inner.fetch(req, signal);
      // Hex case is not identity: compare lowercase, as the quorum and range sources do.
      const blocks = new Map<bigint, string>([[res.head.number, res.head.hash.toLowerCase()]]);
      for (const a of [...res.announcements, ...(res.posted ?? [])]) {
        const hash = a.blockHash.toLowerCase();
        const prev = blocks.get(a.blockNumber);
        if (prev !== undefined && prev !== hash) throw new ScanSourceError('HEAD_MISMATCH', 'inconsistent block hashes in result');
        blocks.set(a.blockNumber, hash);
      }
      for (const [n, h] of blocks) {
        const v = await o.lc.blockHash(n);
        if (v === undefined || v.toLowerCase() !== h) {
          throw new ScanSourceError('HEAD_MISMATCH', 'light client could not confirm a block hash');
        }
      }
      return res;
    },
  };
}
