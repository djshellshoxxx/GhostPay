import { canonicalRecipientAddress, formatAmount, isTerminal, type AssetEntry, type InventoryStatus, type JournalRecord } from '@ghostpay/settlement-provider';
import {
  BALANCE_BUCKETS, DEFAULT_SPEND_SAFEGUARD_POLICY, RAILGUN_REQUIREMENT_IDS as REQUIREMENT, SEPOLIA_CANDIDATE, abandonReviewView, assessLocalState, authorizeProgressView, backupStatusView, decodeRailgunAddress,
  journalLossReviewView, localStateView, possiblyPaidReviewView, reconcileView, recoveryChecklistView, restoreReportView, syncProgressView, transactionStatusView, unreadableRecordsView, validateSelection,
  type LocalStateView, type ProgressView, type SpendSafeguardPolicy,
} from '@ghostpay/settlement-railgun';
import { isAddress } from 'viem';
import { railgunDescriptor } from '../config/descriptor';
import { LOCAL_CHAIN } from '../config/local-config';
import type {
  AssetView, ComposeCheck, ComposeInput, ComposeOperation, FlowPolicy, OperationBlock, PaymentSnapshot, Phase, PhaseKey, PublicWalletSnapshot, RecoverySnapshot, ReviewSnapshot, SepoliaSnapshot, ShieldedWalletSnapshot, ViewSnapshot,
} from '../contract';
import type { Core, Draft, Open } from './core';
import { RECOVERY_ITEMS, reportForThisApp } from './this-app';

/** Hides what an input means from the reader of a stack: a view never throws because of stored data. */
const maybe = <T>(make: () => T): T | null => {
  try {
    return make();
  } catch {
    return null;
  }
};

/** Freezes the whole tree. Everything in a snapshot is plain data. */
export function deepFreeze<T>(v: T): T {
  if (typeof v !== 'object' || v === null) return v;
  Object.freeze(v);
  for (const x of Object.values(v)) deepFreeze(x);
  return v;
}

export const IDLE_SEPOLIA: SepoliaSnapshot = Object.freeze({
  status: 'idle', block: null, shieldFeeBps: null, unshieldFeeBps: null, error: null, proxy: SEPOLIA_CANDIDATE.proxy, proxyCodeHash: SEPOLIA_CANDIDATE.proxyCodeHash,
  implementation: SEPOLIA_CANDIDATE.implementation ?? null, implementationCodeHash: SEPOLIA_CANDIDATE.implementationCodeHash ?? null,
});

export const assetView = (a: AssetEntry): AssetView => ({ address: a.address, symbol: a.symbol, decimals: a.decimals });
export const amountText = (units: bigint, a: AssetView): string => `${formatAmount(units, a.decimals)} ${a.symbol}`;
export const assetOf = (o: Pick<Open, 'config'>, address: string): AssetView | null => {
  const a = o.config.policy.assets.find((x) => x.address === address.toLowerCase());
  return a === undefined ? null : assetView(a);
};
export const spendPolicy = (p: FlowPolicy): SpendSafeguardPolicy => ({ ...DEFAULT_SPEND_SAFEGUARD_POLICY, allowAcceptedJournalLoss: p.allowAcceptedJournalLoss });
const checksum = (address: string): boolean => isAddress(address, { strict: true });

/** The own address is the recipient of a deposit, so that field is not asked for. */
export function checkCompose(o: Pick<Open, 'config'>, op: ComposeOperation, i: ComposeInput): ComposeCheck {
  const selection = validateSelection({ policy: o.config.policy, descriptor: railgunDescriptor(o.config.deployment), chainId: LOCAL_CHAIN, asset: i.asset, amountText: i.amountText, checksum });
  return { selection, recipient: op === 'deposit' ? 'ok' : checkRecipient(o, op, (i.recipient ?? '').trim()) };
}
function checkRecipient(o: Pick<Open, 'config'>, op: ComposeOperation, text: string): ComposeCheck['recipient'] {
  if (text === '') return 'missing';
  if (op === 'withdrawal') {
    const to = maybe(() => canonicalRecipientAddress(text, checksum));
    return to === null ? 'not-0x' : assetOf(o, to) === null ? 'ok' : 'token-contract'; // W4-FUNDS-1: the tokens would stay in that contract
  }
  const a = maybe(() => decodeRailgunAddress(text));
  if (a === null) return 'not-0zk';
  return a.chain === 'all' || (a.chain.type === 0 && a.chain.id === LOCAL_CHAIN) ? 'ok' : 'wrong-chain';
}
export const isValid = (c: ComposeCheck): boolean => c.selection.ok && c.recipient === 'ok';

// ---------------------------------------------------------------- what blocks an operation

/** The record of earlier payments is gone, or may miss some, and nothing says that this is all right. */
const isRecordLost = (o: Open, policy: FlowPolicy): boolean =>
  o.vault.freshness !== 'ok' || (o.inventory?.journalCoverage === 'lost' && ((o.inventory.journalLossAcceptance ?? null) === null || !policy.allowAcceptedJournalLoss));
const isRestoreOpen = (o: Open): boolean => o.inventory === null || !o.loaded || (o.restorePhase !== null && o.restorePhase !== 'restored');
const backupOf = (o: Open, now: number) => backupStatusView({ confirmedAt: o.confirmation?.confirmedAt ?? null, now });

function blockOfAll(o: Open, policy: FlowPolicy): OperationBlock | null {
  if (isRecordLost(o, policy)) return 'journal-lost';
  if (isRestoreOpen(o)) return 'restore-unfinished';
  if (!['ready', 'busy'].includes(o.client.state()) || o.provider === null) return 'runtime-not-ready';
  if (o.vault.failed() !== null) return 'storage-read-only';
  if (!o.approved) return 'not-approved';
  if (o.bindings === null && o.records.length > 0) return 'records-unreadable';
  if ((o.bindings?.unreadable ?? []).some((id) => o.records.some((r) => r.intentDigest === id && r.state !== 'confirmed'))) return 'records-unreadable';
  return o.records.some((r) => !isTerminal(r.state)) ? 'payment-open' : null;
}
export function blocksOf(o: Open, policy: FlowPolicy, now: number): ShieldedWalletSnapshot['blocks'] {
  const all = blockOfAll(o, policy);
  const spend = all ?? (backupOf(o, now).blocksSpending ? 'backup-not-current' : null);
  return { deposit: all, 'private-transfer': spend, withdrawal: spend };
}

// ---------------------------------------------------------------- parts of the snapshot

function walletOf(o: Open, c: Core): ShieldedWalletSnapshot | null {
  if (o.address === null || !o.loaded) return null;
  const failed = o.vault.failed();
  const { policy, clock } = c.deps;
  return {
    address: o.address, asOfBlock: o.local?.scannedToBlock ?? null, refreshing: o.refreshing, storage: failed === null ? 'ok' : failed === 'quota' ? 'quota' : 'write-failed',
    blocks: blocksOf(o, policy, clock.now()), canRequest: failed === null && !isRecordLost(o, policy) && !isRestoreOpen(o),
    balances: o.config.policy.assets.map(assetView).flatMap((asset) => {
      const b = o.balances.get(asset.address);
      return b === undefined ? [] : [{ asset, lines: BALANCE_BUCKETS.map((bucket) => ({ bucket, amountText: amountText(b[bucket], asset) })) }];
    }),
  };
}

/** What a payment is about. After an import only the journal knows it, and the journal does not name amounts. */
const operationOf = (o: Open, id: string): ComposeOperation =>
  o.submissions.get(id)?.op ?? ((o.bindings?.intents.find((i) => i.intentDigest === id)?.npk ?? null) === null ? 'private-transfer' : 'deposit');

function paymentOf(o: Open, r: JournalRecord, now: number): PaymentSnapshot {
  const id = r.intentDigest;
  const { state, everSubmitted } = r;
  const known = o.submissions.get(id) ?? null;
  const asset = known === null ? null : assetOf(o, known.asset);
  const checked = o.checks.get(id);
  const notSent = o.unsent?.id === id && state === 'submitted' && (checked === undefined || checked.evidence === 'no-receipt');
  return {
    intentDigest: id, op: operationOf(o, id), asset, amountText: known === null || asset === null ? null : amountText(known.amount, asset), txHashes: known?.hashes ?? [], txSteps: known?.steps ?? [],
    status: transactionStatusView({ state, everSubmitted }), reconcile: checked === undefined ? null : reconcileView({ ...checked, everSubmitted }),
    notSent, canRetrySend: notSent && o.authorized?.signed.intentDigest === id && now < o.authorized.signed.fees.expiresAt,
  };
}
const byAge = (o: Open) => (a: JournalRecord, b: JournalRecord): number => (o.submissions.get(b.intentDigest)?.createdAt ?? 0) - (o.submissions.get(a.intentDigest)?.createdAt ?? 0);
/** The payments of the list. One that was given up before it was sent is not in it. */
const listedOf = (o: Open): JournalRecord[] => o.records.filter((r) => !r.released);
export const recordOf = (o: Open, id: string | null): JournalRecord | undefined => o.records.find((r) => r.intentDigest === id);

/** The review of "stop waiting" for one payment, from its own record. */
export function abandonOf(o: Open, id: string): ReturnType<typeof abandonReviewView> | null {
  const r = recordOf(o, id);
  if (r === undefined) return null;
  const known = o.submissions.get(id) ?? null;
  const asset = known === null ? null : assetOf(o, known.asset);
  return abandonReviewView({
    payment: { intentDigest: id, chainId: LOCAL_CHAIN, amount: known === null || asset === null ? null : { value: known.amount, asset: { id: asset.address, symbol: asset.symbol, decimals: asset.decimals } } },
    operation: operationOf(o, id), state: r.state, everSubmitted: r.everSubmitted, reconcile: o.checks.get(id),
  });
}

function localOf(o: Open): LocalStateView | null {
  const { inventory, local } = o;
  if (inventory === null || local === null) return null;
  const state = maybe(() => assessLocalState(inventory, [{ chainId: LOCAL_CHAIN, state: local }])[0]);
  return state === null || state === undefined ? null : localStateView(state);
}

/** `loss.review`, or null when the last restore did not find a loss that is still open. */
export function lossOf(o: Open, policy: FlowPolicy): RecoverySnapshot['loss'] {
  const { restored } = o;
  if (restored === null || restored.report.journalCoverage !== 'lost' || restored.report.journalLossAccepted === true) return null;
  const [blocksSinceFound, blocksNeeded] = [Math.max(0, restored.head - restored.foundAt), o.config.deployment.minConfirmations];
  const review = journalLossReviewView({ report: restored.report, inputs: restored.inputs, ownerAllows: policy.allowAcceptedJournalLoss, lastError: restored.lastError, blocksSinceFound, blocksNeeded });
  // An earlier acceptance still holds. What is left open then is a payment, not the loss.
  return review.kind === 'accepted' ? null : { blocksSinceFound, blocksNeeded, review };
}

function recoveryOf(o: Open, c: Core): RecoverySnapshot {
  const { inventory, bindings, restored } = o;
  const { policy, clock } = c.deps;
  const backup = backupOf(o, clock.now());
  const local = localOf(o);
  const scanned: InventoryStatus = local?.status === 'consistent' ? 'verified' : o.local === null ? 'missing' : 'present-unverified';
  const journal: InventoryStatus = isRecordLost(o, policy) || inventory === null ? 'missing' : inventory.journalCoverage === 'complete' ? 'verified' : 'present-unverified';
  const [current, exported] = [inventory?.sequence ?? 0, o.exportedSequence];
  const phase = c.phase;
  const viewOnly = isRecordLost(o, policy) && !policy.allowAcceptedJournalLoss;
  return {
    checklist: recoveryChecklistView(RECOVERY_ITEMS, {
      [REQUIREMENT.seed]: backup.status === 'current' ? 'verified' : o.confirmation === null ? 'missing' : 'present-unverified',
      [REQUIREMENT.inventory]: inventory === null ? 'missing' : 'verified', [REQUIREMENT.journal]: journal,
      [REQUIREMENT.creationBlocks]: inventory?.chains.some((x) => x.creationBlock !== null) === true ? 'verified' : 'missing',
      [REQUIREMENT.utxoTree]: scanned, [REQUIREMENT.notes]: scanned, [REQUIREMENT.nullifiers]: scanned, [REQUIREMENT.txidTree]: 'missing', [REQUIREMENT.poi]: 'missing',
    }, { watchedIntents: o.records.filter((r) => r.state === 'abandoned' && r.everSubmitted).map((r) => r.intentDigest) }),
    backup, local, file: { currentSequence: current, exportedSequence: exported, behind: exported === null || exported < current },
    report: restored === null ? null : reportForThisApp(restoreReportView(restored.report, restored.inputs), { viewOnly, listed: listedOf(o).length > 0 }), viewOnly, loss: lossOf(o, policy),
    possiblyPaid: phase.k === 'possibly-paid-review' && restored !== null ? possiblyPaidReviewView({ report: restored.report, inputs: restored.inputs, intentDigest: phase.intentDigest }) : null,
    unreadable: bindings === null || bindings.unreadable.length === 0 ? null : unreadableRecordsView({ bindings, chainId: LOCAL_CHAIN, previous: inventory }),
  };
}

function publicWalletOf(o: Open | null, c: Core): PublicWalletSnapshot {
  const session = o?.payer?.session;
  return {
    status: c.connecting ? 'connecting' : session === undefined ? 'none' : 'connected', name: session?.wallet.name ?? null, address: session?.account ?? null,
    choices: o === null ? [] : c.found.map((w) => ({ id: w.id, name: w.name, icon: w.icon ?? null, conflict: w.conflict === true })),
  };
}

/** The first thing that keeps Continue disabled. There is no way around it in the view. */
function reviewOf(o: Open, d: Draft, c: Core): ReviewSnapshot | null {
  const review = d.quoted?.review ?? null;
  if (review === null) return null;
  const blocked: ReviewSnapshot['blocked'] = blocksOf(o, c.deps.policy, c.deps.clock.now())[d.op] ?? (o.payer === null ? 'wallet-not-connected' : review.fees.status !== 'ready' || review.authorization.blockedReason !== null ? 'fees-blocked'
    : review.eligibility?.canSpend === false ? 'not-eligible' : null);
  return { ...review, blocked, canContinue: blocked === null };
}

function progressOf(p: Phase, o: Open | null): ProgressView | null {
  if (p.k === 'authorizing' && p.step !== 'prepare') return authorizeProgressView({ phase: p.step, fraction: p.fraction });
  if (p.k !== 'restoring') return null;
  const start = o?.config.deploymentBlock ?? 0;
  const span = Math.max(1, (o?.scanHead ?? 0) - start);
  // It never reads as complete: after the scan the payments are still compared with the chain.
  return syncProgressView({ status: 'updated', source: 'chain-events', progress: p.phase === 'reconciling' ? 1 : p.block === null ? 0 : Math.max(0, p.block - start) / span });
}

/** The request that the draft or the payment on the screen pays. The draft is gone when the user opened the payment from the list. */
function payRequestOf(o: Open): ViewSnapshot['payRequest'] {
  const { authorized: a, draft, current } = o;
  return (draft ?? (a?.signed.intentDigest === current ? a : null))?.request?.view ?? null;
}

const COMPOSING: readonly PhaseKey[] = ['compose', 'quoting', 'review', 'authorizing'];
const PAYING: readonly PhaseKey[] = ['wallet', 'not-sent', 'submitted', 'reconciling', 'result', 'abandon-review'];
const RECOVERING: readonly PhaseKey[] = ['needs-recovery', 'restoring', 'loss-review', 'possibly-paid-review'];

/** Whether the words were typed once. Before that the user sees neither the address nor an operation. */
const isKnown = (p: Phase): boolean => p.k === 'ready' || (p.k === 'seed-confirm' && p.purpose === 'recheck') || COMPOSING.includes(p.k) || PAYING.includes(p.k) || RECOVERING.includes(p.k);

/** Builds the whole snapshot. Every field that a phase does not have is null here and nowhere else. */
export function derive(c: Core): ViewSnapshot {
  const { phase } = c;
  const o = c.open;
  const seen = o !== null && isKnown(phase) ? o : null;
  const now = c.deps.clock.now();
  const draft = COMPOSING.includes(phase.k) ? seen?.draft ?? null : null;
  const current = seen !== null && PAYING.includes(phase.k) ? recordOf(seen, seen.current) : undefined;
  return deepFreeze<ViewSnapshot>({
    phase, busy: c.busy, error: c.error, runtime: o?.client.state() ?? (phase.k === 'failed' ? 'failed' : 'stopped'), providers: c.providers, assets: c.config?.policy.assets.map(assetView) ?? [],
    publicWallet: publicWalletOf(seen, c), wallet: seen === null ? null : walletOf(seen, c), recovery: seen === null ? null : recoveryOf(seen, c),
    compose: draft === null ? null : { op: draft.op, from: draft.from, input: draft.input, check: draft.check },
    payRequest: seen !== null && (draft !== null || PAYING.includes(phase.k)) ? payRequestOf(seen) : null,
    review: (phase.k === 'review' || phase.k === 'authorizing') && seen !== null && draft !== null ? reviewOf(seen, draft, c) : null, progress: progressOf(phase, seen),
    payment: seen === null || current === undefined ? null : paymentOf(seen, current, now), abandon: phase.k === 'abandon-review' && seen?.current != null ? abandonOf(seen, seen.current) : null,
    activity: seen === null ? [] : listedOf(seen).sort(byAge(seen)).map((r) => paymentOf(seen, r, now)), sepolia: c.sepolia,
    stored: (phase.k === 'unsupported' || phase.k === 'unavailable') && c.stored,
  });
}
