import { isAddress } from 'viem';
import { requireConfig } from './errors.js';
import type { RelayerChainMetrics } from './metrics.js';
import { W4_CONDITION, type Finding, type Probe, type W4Condition } from './types.js';
import { mk } from './util.js';

/** Plain numeric snapshot of the relayer hot key and optional real relayer `/metrics` snapshot. */
export interface W4Inputs {
  readonly chainId: number;
  /** Configured hot key address. */
  readonly address: string;
  readonly balanceWei: bigint;
  readonly balanceFloorWei: bigint;
  /** `eth_getTransactionCount(address, 'latest')`. */
  readonly latestNonce: number;
  /** `eth_getTransactionCount(address, 'pending')`. */
  readonly pendingNonce: number;
  /** Largest tolerated pending-minus-latest gap. */
  readonly maxNonceGap: number;
  /** Gas paid without reimbursement (`relayer_loss_wei_total` or operator snapshot); undefined when absent/unmeasured. */
  readonly unreimbursedGasWeiToday?: bigint | undefined;
  readonly dailyUnreimbursedCapWei: bigint;
  /** Parsed real relayer `/metrics` gauges and counters for this chain when available. */
  readonly relayerMetrics?: RelayerChainMetrics | undefined;
  /** Safe error code if configured relayer `/metrics` failed to fetch or parse. */
  readonly metricsError?: string | undefined;
}

const isNonce = (n: number): boolean => Number.isSafeInteger(n) && n >= 0;

/**
 * W4 relayer hot key: balance vs floor, nonce gap (stuck tx, S3-18f), unreimbursed gas per day,
 * and real relayer `/metrics` breaker/budget/denial health.
 *
 * @remarks Thresholds: balance below the floor is `page`, below twice the floor `warn`; gap above
 * `maxNonceGap` is `warn`, above twice it `page`; losses at 80 percent of the cap `warn`, at the cap `page`.
 * Fails closed (`warn`) when loss metrics are unconfigured or `/metrics` scraping/parsing fails, without
 * fabricating zero losses and without masking balance or nonce pages.
 * @security Holds no key and signs nothing. Invalid inputs throw `INVALID_CONFIG` (the runner reports a `warn`).
 * @param source Supplies the current snapshot.
 */
export function createW4Probe(source: () => W4Inputs | Promise<W4Inputs>): Probe {
  return {
    id: 'W4',
    async run() {
      const i = await source();
      requireConfig(Number.isSafeInteger(i.chainId) && i.chainId >= 1, 'chainId');
      requireConfig(typeof i.address === 'string' && isAddress(i.address, { strict: false }), 'address');
      requireConfig(isNonce(i.latestNonce) && isNonce(i.pendingNonce) && i.pendingNonce >= i.latestNonce, 'nonces');
      requireConfig(isNonce(i.maxNonceGap), 'maxNonceGap');
      requireConfig(i.balanceWei >= 0n && i.balanceFloorWei >= 0n, 'balance');
      requireConfig(i.dailyUnreimbursedCapWei > 0n, 'loss budget');
      if (i.unreimbursedGasWeiToday !== undefined) {
        requireConfig(i.unreimbursedGasWeiToday >= 0n, 'loss budget');
      }

      const out: Finding[] = [];
      const add = (condition: W4Condition, sev: 'warn' | 'page', d: string): void => {
        out.push({ ...mk('W4', sev, i.address, d, i.chainId), [W4_CONDITION]: condition });
      };
      if (i.balanceWei < i.balanceFloorWei) add('balance', 'page', `balance ${i.balanceWei.toString()} wei below floor ${i.balanceFloorWei.toString()}`);
      else if (i.balanceWei < i.balanceFloorWei * 2n) add('balance', 'warn', `balance ${i.balanceWei.toString()} wei within 2x of floor ${i.balanceFloorWei.toString()}`);

      const gap = i.pendingNonce - i.latestNonce;
      if (gap > i.maxNonceGap * 2) add('nonce-gap', 'page', `nonce gap ${String(gap)} (stuck transaction)`);
      else if (gap > i.maxNonceGap) add('nonce-gap', 'warn', `nonce gap ${String(gap)} above ${String(i.maxNonceGap)}`);

      const loss = i.unreimbursedGasWeiToday;
      if (loss !== undefined) {
        if (loss >= i.dailyUnreimbursedCapWei) add('gas-loss', 'page', `unreimbursed gas ${loss.toString()} wei reached daily cap`);
        else if (loss * 5n >= i.dailyUnreimbursedCapWei * 4n) add('gas-loss', 'warn', `unreimbursed gas ${loss.toString()} wei at 80% of daily cap`);
      }

      if (i.metricsError !== undefined) {
        add('metrics-unavailable', 'warn', `relayer metrics unavailable (${i.metricsError})`);
      } else if (i.relayerMetrics !== undefined) {
        const rm = i.relayerMetrics;
        if (rm.breakerState === 2) add('breaker', 'page', 'relayer circuit breaker is open');
        else if (rm.breakerState === 1) add('breaker', 'warn', 'relayer circuit breaker is half_open');
        if (rm.dailyBudgetRemainingWei === 0n) add('gas-budget', 'page', 'relayer daily gas budget exhausted');
        if (rm.lossBudgetDeniedTotal !== undefined && rm.lossBudgetDeniedTotal > 0n) {
          add('loss-denied', 'warn', `relayer loss budget denials observed (${rm.lossBudgetDeniedTotal.toString()})`);
        }
        if (rm.lossBudgetOverflowTotal !== undefined && rm.lossBudgetOverflowTotal > 0n) {
          add('loss-overflow', 'warn', `relayer loss budget table overflow observed (${rm.lossBudgetOverflowTotal.toString()})`);
        }
        if (rm.quoteBudgetDeniedTotal !== undefined && rm.quoteBudgetDeniedTotal > 0n) {
          add('quote-denied', 'warn', `relayer quote budget denials observed (${rm.quoteBudgetDeniedTotal.toString()})`);
        }
        if (rm.minedRevertsTotal !== undefined && rm.minedRevertsTotal > 0n && loss === undefined) {
          add('mined-reverts', 'warn', 'relayer mined reverts observed without relayer_loss_wei_total');
        }
      } else if (loss === undefined) {
        add('gas-unmeasured', 'warn', 'unreimbursed gas unmeasured (relayer metrics not configured)');
      }

      if (out.length > 0) return out;
      const detail =
        loss !== undefined
          ? 'hot key balance, nonce gap and losses within limits'
          : 'hot key balance, nonce gap and relayer metrics within limits (loss counter absent)';
      return [mk('W4', 'info', i.address, detail, i.chainId)];
    },
  };
}
