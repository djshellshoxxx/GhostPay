import { useState, type ReactNode } from 'react';
import type { WalletAttempt } from '../lib/duplicateAttemptJournal';
import type { VaultRecord } from '../lib/reconciliationVault';
import { ActivityHistory } from './ActivityHistory';

type LocalActivityProps = { readonly chainId: number } & (
  | { readonly sellerKeyId: string; readonly records: readonly VaultRecord[] }
  | { readonly account: string; readonly attempts: readonly WalletAttempt[] }
);

/** Each view lends only the snapshot it already has permission to display.
 * Keep wallet attempts separate from seller history and discard filters on close.
 * The activity component currently has English labels only. */
export function LocalActivity(props: LocalActivityProps): ReactNode {
  const [open, setOpen] = useState(false);
  const seller = 'records' in props;
  const heading = seller ? 'Saved payment observations' : 'Recorded wallet requests';
  return <details lang="en" dir="ltr" onToggle={event => { setOpen(event.currentTarget.open); }}>
    <summary>{seller ? 'Search saved payment activity' : 'Search wallet request history'}</summary>
    {open && <>
      <p className="hint">{seller
        ? 'Only observations saved for this seller and network appear here. Scan again to verify current payment status.'
        : 'These are local requests for this account and network. For the latest outcome use Check status in the attempt list.'}</p>
      <ActivityHistory heading={heading} {...(seller
        ? { scope: { sellerKeyId: props.sellerKeyId, chainId: props.chainId }, incomingRecords: props.records }
        : { scope: { account: props.account, chainId: props.chainId }, outgoingAttempts: props.attempts })} />
    </>}
  </details>;
}
