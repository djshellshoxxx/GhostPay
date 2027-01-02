/**
 * EP-UX-4: what can connect this withdrawal to its deposit, shown with the quote. Advice only: nothing here blocks it.
 * The checks are `lintExit` (EP-LINT-1) on what this app knows; DEVIATIONS.md lists the inputs it does not have.
 */
import type { RpcClient } from '@ghostpay/chain-adapters';
import { lintExit, type ExitQuote, type LintWarning, type PoolNote } from '@ghostpay/external-pools';
import type { ReactNode } from 'react';
import type { Address } from 'viem';
import { Notice } from '../../components/Common';
import type { MessageKey } from '../../i18n/catalog';
import type { Services } from '../../lib/services';
import { usePoolText } from './hooks';
import { SEPOLIA } from './review';

/** lintExit's own default, passed so that the "less than an hour" text stays true. */
const MIN_DELAY_SEC = 3600;

/** The codes that can come up with the inputs given below. */
const TEXT: Readonly<Partial<Record<LintWarning['code'], MessageKey>>> = {
  AMOUNT_LINKAGE: 'privacyPools.exit.warnAmount',
  TOO_SOON: 'privacyPools.exit.warnSoon',
  DESTINATION_IS_GHOSTPAY: 'privacyPools.exit.warnGhostpay',
};
// i18n-use: privacyPools.exit.warnAmount privacyPools.exit.warnSoon privacyPools.exit.warnGhostpay privacyPools.exit.warnTimeUnknown privacyPools.exit.warnReuse

/** Sepolia's slot time. Missed slots only make a deposit older than counted, so the timing warning errs towards showing. */
const SLOT_SEC = 12;

/** The head read is advice only: a node that does not answer it must not hold the quote back while the quote expires. */
const HEAD_TIMEOUT_MS = 3000;

const HEX_QTY = /^0x[0-9a-fA-F]+$/;

/**
 * When the deposit was made, counted back from the head block. No read names the deposit's block: that would be one
 * more hint connecting it to this withdrawal. Undefined when the block is not known (0) or the head cannot be read in time.
 */
async function depositTime(rpc: Pick<RpcClient, 'request'>, block: bigint, now: number): Promise<number | undefined> {
  if (block <= 0n) return undefined;
  try {
    const head = await rpc.request('eth_blockNumber', [], AbortSignal.timeout(HEAD_TIMEOUT_MS));
    if (typeof head !== 'string' || !HEX_QTY.test(head)) return undefined;
    const age = BigInt(head) - block;
    if (age < 0n) return undefined;
    const depositedAt = now - Number(age) * SLOT_SEC;
    return Number.isSafeInteger(depositedAt) && depositedAt > 0 ? depositedAt : undefined;
  } catch {
    return undefined;
  }
}

/** From the signed manifest in this bundle; none without one. */
async function ghostpayAddresses(services: Pick<Services, 'loadManifest'>): Promise<readonly Address[]> {
  const found = await services.loadManifest(SEPOLIA).catch(() => undefined);
  if (found?.status !== 'loaded') return [];
  const { router, sweepRelayer, feeRecipient, policy } = found.manifest;
  return [router, sweepRelayer, feeRecipient, ...(policy === undefined ? [] : [policy.implementation, policy.factory, policy.feeRecipient])];
}

export async function exitWarnings(
  note: PoolNote, quote: ExitQuote, rpc: Pick<RpcClient, 'request'>, services: Pick<Services, 'loadManifest' | 'nowMs'>,
): Promise<readonly MessageKey[]> {
  const now = Math.floor(services.nowMs() / 1000);
  const [depositedAt, ghostpay] = await Promise.all([depositTime(rpc, note.depositBlock, now), ghostpayAddresses(services)]);
  const found = lintExit({
    depositedAmount: note.depositedAmount,
    // The whole note leaves the pool on chain; the relayer's fee is taken out of it.
    exitAmount: quote.grossAmount,
    // 0 makes lintExit say nothing about timing; the line added below says it was not checked.
    depositedAt: depositedAt ?? 0,
    now,
    destination: quote.destination,
    ghostpayAddresses: ghostpay,
    minDelaySec: MIN_DELAY_SEC,
  });
  return [
    ...found.flatMap((w) => TEXT[w.code] ?? []),
    ...(depositedAt === undefined ? ['privacyPools.exit.warnTimeUnknown' as const] : []),
    'privacyPools.exit.warnReuse',
  ];
}

export function ExitWarnings({ keys }: { readonly keys: readonly MessageKey[] }): ReactNode {
  const t = usePoolText();
  return (
    <Notice kind="warn">
      <ul className="plain-list">
        {keys.map((key) => <li key={key}>{t(key)}</li>)}
      </ul>
    </Notice>
  );
}
