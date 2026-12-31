/** Everything behind the unlocked pool vault. */
import type { RpcClient } from '@ghostpay/chain-adapters';
import type { ManifestEntry, Vault } from '@ghostpay/external-pools';
import type { Reconciliation } from '@ghostpay/external-pools-privacypools';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { Address } from 'viem';
import type { DisplayMessage } from '../../lib/errors';
import { useApp } from '../../state';
import { BackupSection } from './BackupSection';
import { DepositSection } from './DepositSection';
import { NotesSection } from './NotesSection';
import { RecoverSection } from './RecoverSection';
import { TaskError } from './common';
import type { PoolEngine } from './engine';
import { BusyContext, useBusyGate, usePoolText } from './hooks';
import { poolPayments, readLinks, withLedgerInvoices } from './invoices';
import { poolMessage } from './messages';
import { ASSETS } from './terms';
import { EMPTY_DATA, WorkspaceContext, type PoolData, type Workspace } from './workspace';

export function PoolWorkspace(props: {
  readonly engine: PoolEngine;
  readonly entry: ManifestEntry;
  readonly vault: Vault;
  readonly rpc: RpcClient;
  readonly deposits: boolean;
  readonly relayedExit: boolean;
  readonly onLock: () => void;
}): ReactNode {
  const { entry, vault } = props;
  const t = usePoolText();
  const app = useApp();
  const gate = useBusyGate();
  // A newer client is taken up between operations only: a running one keeps the client and session it started with.
  const taken = useRef(props);
  if (!gate.busy) taken.current = props;
  const { engine, rpc, deposits, relayedExit } = taken.current;
  const session = useMemo(() => engine.session(vault), [engine, vault]);
  const [data, setData] = useState<PoolData>(EMPTY_DATA);
  const [reconciliation, setReconciliation] = useState<Reconciliation>();
  const [error, setError] = useState<DisplayMessage>();

  const refresh = useCallback(async (): Promise<void> => {
    const [notes, pending, backedUp] = await Promise.all([session.notes(), session.pendingDeposits(), session.backupVerified()]);
    const found = ASSETS.flatMap((a) => poolPayments(app.matches, a.id));
    // The ledger is display only: without it payments are labelled by their transaction.
    const payments = await withLedgerInvoices(found).catch(() => found);
    const depositors = new Set<Address>([...notes.map((n) => n.note.depositor), ...pending.map((p) => p.depositor), ...payments.map((p) => p.stealthAddress)]);
    setData({ notes, pending, backedUp, payments, links: await readLinks(vault, [...depositors]) });
  }, [session, vault, app.matches]);

  const latest = useRef(refresh);
  latest.current = refresh;
  const newest = useRef(session);
  newest.current = session;
  const check = useCallback(async (): Promise<void> => {
    const found = await session.reconcile();
    // A run with an older client that ends late must not replace what the newer one found.
    if (newest.current === session) setReconciliation(found);
    await latest.current();
  }, [session]);

  useEffect(() => { refresh().catch((e: unknown) => { setError(poolMessage(e)); }); }, [refresh]);
  // Reconcile on open (D8), and again with a newer client. It sends nothing.
  useEffect(() => {
    let live = true;
    // What an earlier client failed at is not shown for this one.
    setError(undefined);
    check().catch((e: unknown) => { if (live) setError(poolMessage(e)); });
    return () => { live = false; };
  }, [check]);

  const workspace = useMemo<Workspace>(
    () => ({ engine, entry, vault, session, rpc, deposits, relayedExit, data, reconciliation, refresh, check }),
    [engine, entry, vault, session, rpc, deposits, relayedExit, data, reconciliation, refresh, check],
  );

  return (
    <BusyContext.Provider value={gate}>
      <WorkspaceContext.Provider value={workspace}>
        <TaskError error={error} />
        <BackupSection />
        {deposits && <DepositSection />}
        <NotesSection />
        <RecoverSection />
        <button type="button" className="btn btn-secondary" onClick={props.onLock}>{t('privacyPools.vault.lock')}</button>
      </WorkspaceContext.Provider>
    </BusyContext.Provider>
  );
}
