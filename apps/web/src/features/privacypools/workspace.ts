import type { RpcClient } from '@ghostpay/chain-adapters';
import type { ManifestEntry, Vault } from '@ghostpay/external-pools';
import type { PendingDeposit, PrivacyPoolsSession, Reconciliation, SessionNote } from '@ghostpay/external-pools-privacypools';
import { createContext, useContext } from 'react';
import type { Address } from 'viem';
import type { PoolEngine } from './engine';
import type { InvoiceLink, PoolPayment } from './invoices';

export interface PoolData {
  readonly notes: readonly SessionNote[];
  readonly pending: readonly PendingDeposit[];
  readonly links: ReadonlyMap<Address, InvoiceLink>;
  readonly payments: readonly PoolPayment[];
  readonly backedUp: boolean;
}

export const EMPTY_DATA: PoolData = { notes: [], pending: [], links: new Map(), payments: [], backedUp: false };

export interface Workspace {
  readonly engine: PoolEngine;
  readonly entry: ManifestEntry;
  readonly vault: Vault;
  readonly session: PrivacyPoolsSession;
  readonly rpc: RpcClient;
  readonly deposits: boolean;
  readonly relayedExit: boolean;
  readonly data: PoolData;
  readonly reconciliation: Reconciliation | undefined;
  /** Re-reads the vault. */
  readonly refresh: () => Promise<void>;
  /** Reads the chain for unfinished work, then the vault. Sends nothing. */
  readonly check: () => Promise<void>;
}

export const WorkspaceContext = createContext<Workspace | undefined>(undefined);

export function useWorkspace(): Workspace {
  const value = useContext(WorkspaceContext);
  if (value === undefined) throw new Error('WorkspaceContext missing');
  return value;
}
