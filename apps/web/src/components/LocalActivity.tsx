import { useState, type ReactNode } from 'react';
import { FallbackSpan, SOURCE_TRANSLATOR, useI18nOptional } from '../i18n/context';
import type { WalletAttempt } from '../lib/duplicateAttemptJournal';
import type { VaultRecord } from '../lib/reconciliationVault';
import { ActivityHistory } from './ActivityHistory';

type LocalActivityProps = { readonly chainId: number } & (
  | { readonly sellerKeyId: string; readonly records: readonly VaultRecord[] }
  | { readonly account: string; readonly attempts: readonly WalletAttempt[] }
);

/** Each view lends only the snapshot it already has permission to display.
 * Keep wallet attempts separate from seller history and discard filters on close. */
export function LocalActivity(props: LocalActivityProps): ReactNode {
  const [open, setOpen] = useState(false);
  const seller = 'records' in props;
  const t = useI18nOptional()?.t ?? SOURCE_TRANSLATOR.t;
  const heading = seller ? t('activityHistory.sellerHeading') : t('activityHistory.walletHeading');
  return <details onToggle={event => { setOpen(event.currentTarget.open); }}>
    <summary>{seller ? t('activityHistory.sellerSummary') : t('activityHistory.walletSummary')}</summary>
    {open && <>
      <p className="hint">{seller
        ? <FallbackSpan id="activityHistory.sellerHint" />
        : <FallbackSpan id="activityHistory.walletHint" />}</p>
      <ActivityHistory heading={heading} {...(seller
        ? { scope: { sellerKeyId: props.sellerKeyId, chainId: props.chainId }, incomingRecords: props.records }
        : { scope: { account: props.account, chainId: props.chainId }, outgoingAttempts: props.attempts })} />
    </>}
  </details>;
}

// i18n-use: activityHistory.sellerHint activityHistory.walletHint
