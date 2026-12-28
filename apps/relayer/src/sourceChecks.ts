import { findChain, type RpcClient } from '@ghostpay/chain-adapters';
import type { AlertSink } from './alerts.js';
import { RelayerError } from './errors.js';
import type { Metrics } from './metrics.js';

/** Target wall-clock tolerance (3 minutes) for cross-provider tip lag, decoupled from multi-thousand-block L2 finalityDepth. */
const DEFAULT_MAX_LAG_MS = 180_000;
/** Fallback tip-lag ceiling in blocks when nominal chain block time is unavailable. */
const DEFAULT_MAX_LAG_BLOCKS = 120;
/** Hard block ceiling so very fast block times cannot restore multi-thousand-block lag tolerance. */
const HARD_MAX_LAG_BLOCKS = 1_000;

export interface SourceChecks { ensureAgreement(chainId: number): Promise<void> }
export interface SourcePair {
  readonly primary: RpcClient;
  readonly secondary: RpcClient;
  readonly finalityDepth: number;
  /** Optional explicit tip-lag ceiling in blocks (never weaker than `finalityDepth`). */
  readonly maxLagBlocks?: number;
}

/**
 * Effective cross-provider tip-lag ceiling in blocks.
 *
 * Bounded by a ~3-minute wall-clock window (or an explicit `maxLagBlocks` override) so multi-thousand-block L2
 * `finalityDepth` values cannot hide a stalled comparison RPC, while never weakening small-finality chains.
 */
export function resolveMaxLagBlocks(chainId: number, pair: Pick<SourcePair, 'finalityDepth' | 'maxLagBlocks'>): number {
  if (!Number.isSafeInteger(pair.finalityDepth) || pair.finalityDepth < 1) throw new RelayerError(503, 'rpc_unavailable');
  if (pair.maxLagBlocks !== undefined) {
    if (!Number.isSafeInteger(pair.maxLagBlocks) || pair.maxLagBlocks < 1) throw new RelayerError(503, 'rpc_unavailable');
    return Math.min(pair.finalityDepth, pair.maxLagBlocks);
  }
  const chain = findChain(chainId);
  const timeBound = chain !== undefined && Number.isFinite(chain.blockTimeMs) && chain.blockTimeMs > 0
    ? Math.max(1, Math.min(HARD_MAX_LAG_BLOCKS, Math.floor(DEFAULT_MAX_LAG_MS / chain.blockTimeMs)))
    : DEFAULT_MAX_LAG_BLOCKS;
  return Math.min(pair.finalityDepth, timeBound);
}

/** Checks canonical block identity, not provider independence or agreement about arbitrary contract state. */
export class CanonicalSourceChecks implements SourceChecks {
  private readonly pending = new Map<number, Promise<void>>();
  public constructor(private readonly sources: ReadonlyMap<number, SourcePair>, private readonly alerts: AlertSink, private readonly metrics: Metrics) {}
  public ensureAgreement(chainId: number): Promise<void> {
    const pair = this.sources.get(chainId);
    if (pair === undefined) return Promise.resolve();
    const current = this.pending.get(chainId);
    if (current !== undefined) return current;
    const checking = this.check(chainId, pair).finally(() => { this.pending.delete(chainId); });
    this.pending.set(chainId, checking);
    return checking;
  }
  private async check(chainId: number, pair: SourcePair): Promise<void> {
    try {
      if (pair.primary.chainId !== chainId || pair.secondary.chainId !== chainId)
        throw new RelayerError(503, 'rpc_unavailable');
      const maxLag = BigInt(resolveMaxLagBlocks(chainId, pair));
      const [primaryTip, secondaryTip] = await Promise.all([pair.primary.blockNumber(), pair.secondary.blockNumber()]);
      const lag = primaryTip >= secondaryTip ? primaryTip - secondaryTip : secondaryTip - primaryTip;
      if (lag > maxLag) throw new RelayerError(503, 'rpc_unavailable');
      const height = (primaryTip < secondaryTip ? primaryTip : secondaryTip) - BigInt(pair.finalityDepth) + 1n;
      if (height < 0n) throw new RelayerError(503, 'rpc_unavailable');
      const [a, b] = await Promise.all([pair.primary.getBlock(height), pair.secondary.getBlock(height)]);
      if (a?.timestamp === undefined || b?.timestamp === undefined) throw new RelayerError(503, 'rpc_unavailable');
      if (a.number !== height || b.number !== height || a.hash !== b.hash || a.parentHash !== b.parentHash || a.timestamp !== b.timestamp) {
        this.metrics.inc('relayer_rpc_disagreements_total', { chain_id: chainId });
        this.alerts.send({ kind: 'rpc_disagree', chainId });
        throw new RelayerError(503, 'rpc_disagree');
      }
      this.metrics.inc('relayer_rpc_agreement_checks_total', { chain_id: chainId });
    } catch (error) {
      if (error instanceof RelayerError) throw error;
      throw new RelayerError(503, 'rpc_unavailable');
    }
  }
}
