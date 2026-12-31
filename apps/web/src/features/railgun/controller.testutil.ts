// Scripted fake of RailgunController for the panel tests. Synthetic data only: no key, no real address, no network. Every `*View`
// comes from the real ui-model functions, so the panels are tested with the text that the app shows.
import {
  RAILGUN_REQUEST_DISCLOSURE, RailgunSettlementError, SEPOLIA_CANDIDATE, abandonReviewView, authorizationSummary, authorizeProgressView, backupStatusView, buildInventory, decodeInventory,
  eligibilityView, encodeInventory, feeDisclosureView, journalLossReviewView, localStateView, possiblyPaidReviewView, providerSelectionEntries, railgunWalletFingerprint, reconcileView, recoveryChecklistView,
  restoreReportView, runtimeSupportView, settlementErrorView, syncProgressView, transactionStatusView, unreadableRecordsView, validateSelection,
  type JournalLossReviewInput, type Reconciliation, type ReconcileStatus, type RestoreReport,
} from '@ghostpay/settlement-railgun';
import {
  SYNTHETIC_FIXTURES, SYNTHETIC_NOW, SYNTHETIC_TUSD, assertPreparedOperation, createIntent, createMockProvider, createNetworkPolicy, intentDigest,
  type PreparedOperation, type ProviderDescriptor, type RuntimeReport, type SettlementState,
} from '@ghostpay/settlement-provider';
import {
  ACTION_PHASES, ALWAYS_ALLOWED_WHILE_BUSY, MAX_WORD_ATTEMPTS,
  type ActionName, type ActionResult, type AssetView, type BackupDownload, type ComposeCheck, type ComposeInput, type ComposeOperation, type MadeRequest, type PaymentSnapshot, type Phase, type PhaseKey, type RailgunController, type RecoverySnapshot,
  type ReviewSnapshot, type ShieldedWalletSnapshot, type ViewSnapshot,
} from './contract';
import { RECOVERY_ITEMS, reportForThisApp, reviewForThisApp } from './flow/this-app';

export const FAKE_NOW = SYNTHETIC_NOW;
/** Not from the BIP39 list and no valid phrase. No fixture snapshot may hold one of them. */
export const FAKE_WORDS: readonly string[] = Object.freeze(['alfa', 'bravo', 'charlie', 'deltaa', 'echoo', 'foxtrot', 'golff', 'hotell', 'indiaa', 'juliett', 'kiloo', 'limaa']);
export const FAKE_PASSPHRASE = 'fake passphrase 01';

const ALPHABET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
/** Has the alphabet and length of a 0zk address, but belongs to no key. */
function fake0zk(seed: number): string {
  let s = '';
  let x = seed;
  for (let i = 0; i < 123; i += 1) {
    x = (Math.imul(x, 1103515245) + 12345) >>> 0;
    s += ALPHABET[(x >>> 16) % 32] ?? 'q';
  }
  return `0zk1${s}`;
}
export const FAKE_0ZK = fake0zk(1);
export const FAKE_PAYEE_0ZK = fake0zk(2);
export const FAKE_ACCOUNT = '0x7e57000000000000000000000000000000000abc';
const FAKE_SIGNER = `02${'5e'.repeat(32)}`;
const digest = (byte: string): string => `sha256:${byte.repeat(32)}`;
const hash = (byte: string): string => `0x${byte.repeat(32)}`;
/** The second payment of the activity list, and the one that the restore reports name. */
export const OTHER_PAYMENT = digest('ab');

export function deepFreeze<T>(v: T): T {
  if (typeof v === 'object' && v !== null && !Object.isFrozen(v)) Object.freeze(v);
  if (typeof v === 'object' && v !== null) for (const x of Object.values(v)) deepFreeze(x);
  return v;
}

const ASSET: AssetView = { address: SYNTHETIC_TUSD.address, symbol: SYNTHETIC_TUSD.symbol, decimals: SYNTHETIC_TUSD.decimals };
const AMOUNT = 1_500_000n;
const AMOUNT_TEXT = '1.5 tUSD';
const POLICY = createNetworkPolicy({ chainIds: [31337], assets: [SYNTHETIC_TUSD] });
const RUNTIME = Object.freeze(['bigint', 'crypto-random', 'crypto-subtle', 'webassembly', 'web-worker', 'indexeddb'] as const);
const DESCRIPTOR: ProviderDescriptor = {
  id: 'railgun-v2', family: 'railgun', version: '0.3.0', interfaceVersion: 1, maturity: 'research', enabledByDefault: false, chainIds: [31337, 11155111], maxAmount: (1n << 120n) - 1n,
  eligibilityNotRequiredOn: [31337], runtime: RUNTIME, requiredFeeKinds: { deposit: ['protocol-shield'], 'private-transfer': [], withdrawal: ['protocol-unshield'], 'exit-to-origin': [] }, provenance: ['synthetic test descriptor'],
};
const REPORT: RuntimeReport = { bigint: true, 'crypto-random': true, 'crypto-subtle': true, webassembly: true, 'web-worker': true, 'shared-array-buffer': false, 'cross-origin-isolated': false, indexeddb: true };

let counter = 0;
const notRandom = (b: Uint8Array): Uint8Array => { counter = (counter + 1) & 0xff; b.fill(0); b[0] = counter; b[15] = 0x42; return b; };

async function preparedFor(op: ComposeOperation): Promise<PreparedOperation> {
  const provider = createMockProvider();
  const intent = createIntent({
    providerId: provider.descriptor.id, operation: op, submission: 'self-submission', chainId: 31337, asset: SYNTHETIC_TUSD.address, amount: AMOUNT, recipient: SYNTHETIC_FIXTURES.recipient, createdAt: FAKE_NOW, expiresAt: FAKE_NOW + 600,
  }, notRandom);
  const prepare = { deposit: provider.prepareDeposit, 'private-transfer': provider.preparePrivateTransfer, withdrawal: provider.prepareWithdrawal }[op];
  if (prepare === undefined) throw new Error('the mock does not offer this operation');
  return assertPreparedOperation(await prepare(intent), intent, await intentDigest(intent), provider.descriptor, FAKE_NOW);
}

const recipientOf = (op: ComposeOperation): string => (op === 'deposit' ? FAKE_0ZK : op === 'withdrawal' ? FAKE_ACCOUNT : FAKE_PAYEE_0ZK);

/** A review with the real fee and authorization views. */
export async function fakeReview(op: ComposeOperation, over: { readonly from?: 'form' | 'request'; readonly repeat?: boolean; readonly feesUnknown?: boolean; readonly connected?: boolean } = {}): Promise<ReviewSnapshot> {
  const prepared = await preparedFor(op);
  const fees = over.feesUnknown === true ? { ...prepared.fees, components: prepared.fees.components.map((c) => (c.kind === 'network-gas' ? { ...c, amount: { kind: 'unknown' as const } } : c)) } : prepared.fees;
  const connected = over.connected ?? true;
  const view = reviewForThisApp(authorizationSummary({ prepared, chainId: 31337, recipient: recipientOf(op), externalServices: ['rpc-provider'], ...(connected ? { gasPayerAddress: FAKE_ACCOUNT } : {}), ...(over.repeat === true ? { repeatPayment: true } : {}) }));
  // The mock puts its operation code into the step text. The RAILGUN provider does not, so the fixture has plain words here.
  const summary = { ...view, signs: view.signs.map((x) => ({ ...x, description: x.description.replace('private-transfer', 'transfer') })) };
  const authorization = over.from === 'request'
    ? { ...summary, acknowledgements: [...summary.acknowledgements, { id: 'invoice-not-updated', text: 'I understand that the invoice status in GhostPay does not change by this payment, and that the Pay screen does not know it.' }] }
    : summary;
  const blocked = over.feesUnknown === true ? 'fees-blocked' : connected ? null : 'wallet-not-connected';
  return {
    intentDigest: prepared.intentDigest, op, from: over.from ?? 'form', fees: { ...feeDisclosureView(fees, { requiredKinds: DESCRIPTOR.requiredFeeKinds[op], nowSeconds: FAKE_NOW, asOfBlock: 1000 }), expiresText: null }, authorization,
    eligibility: op === 'deposit' ? null : eligibilityView(undefined, 'not-required', FAKE_NOW, 600), expiresAt: prepared.fees.expiresAt, canContinue: blocked === null, blocked,
  };
}

export function fakePayment(intent: string, state: SettlementState, status: ReconcileStatus | null, over: Partial<PaymentSnapshot> = {}): PaymentSnapshot {
  const everSubmitted = !['authorized', 'proving', 'proved'].includes(state);
  return {
    intentDigest: intent, op: 'private-transfer', asset: ASSET, amountText: AMOUNT_TEXT, txHashes: [hash('c1')], txSteps: ['settlement'],
    status: transactionStatusView({ state, everSubmitted, ...(state === 'included' ? { confirmations: 3, requiredConfirmations: 12 } : {}) }),
    reconcile: status === null ? null : reconcileView({ status, state, evidence: status === 'confirmed' ? 'receipt' : 'no-receipt', abandonable: status === 'pending', feeCheck: status === 'confirmed' ? 'match' : 'not-applicable', everSubmitted, intentDigest: intent }),
    notSent: false, canRetrySend: false, ...over,
  };
}

const inventoryOf = async (record: 'complete' | 'lost' | 'loss-accepted') => decodeInventory(await encodeInventory(buildInventory({
  walletFingerprint: await railgunWalletFingerprint(FAKE_0ZK), derivationIndex: 0, usesMnemonicPassword: false, sequence: 3, journalCoverage: record === 'complete' ? 'complete' : 'lost', journalRecordCount: record === 'complete' ? 1 : record === 'lost' ? null : 0,
  ...(record === 'loss-accepted' ? { journalLossAcceptance: { acceptedAt: FAKE_NOW, intents: [OTHER_PAYMENT] } } : {}),
  chains: [{ chainId: 31337, creationBlock: 10, firstActivityBlock: 100, lastFullScanBlock: 120, lastFullScanAt: FAKE_NOW, lastActivityBlock: 100 }],
  intents: [{ intentDigest: OTHER_PAYMENT, chainId: 31337, state: record === 'loss-accepted' ? 'abandoned' : 'submitted', everSubmitted: true, txHash: null, nullifiers: [{ treeNumber: 0, nullifier: hash('0b') }], includedBlock: null }],
})));

async function reportOf(over: Partial<RestoreReport> = {}): Promise<RestoreReport> {
  return {
    phase: 'restored', walletFingerprint: await railgunWalletFingerprint(FAKE_0ZK), inventorySequence: 3, canSpend: false, journalLost: false, flags: [], unresolved: [], nextInventory: null, journalCoverage: 'complete', journalLossAccepted: false,
    chains: [{ chainId: 31337, startBlock: 10, source: 'creation-block', checkpointBlock: 200, scannedToBlock: 200, scannedAt: FAKE_NOW }], reconciliations: [], ...over,
  };
}
const LOST = { journalLost: true, journalCoverage: 'lost' } as const;
const MAYBE_PAID: Reconciliation = { intentDigest: OTHER_PAYMENT, chainId: 31337, evidence: 'nullifiers-spent', outcome: 'unresolved', block: 150, recommendedState: null, detail: 'spender-unbindable' };
const UNRESOLVED: Reconciliation = { intentDigest: OTHER_PAYMENT, chainId: 31337, evidence: 'not-found', outcome: 'unresolved', block: null, recommendedState: null };

/** `loss.review` in each state that a panel has to show. */
export async function fakeLoss(kind: 'ready' | 'waiting' | 'switched-off'): Promise<NonNullable<RecoverySnapshot['loss']>> {
  const since = kind === 'waiting' ? 4 : 12;
  const input: JournalLossReviewInput = { report: await reportOf(LOST), ownerAllows: kind !== 'switched-off', inputs: null, blocksSinceFound: since, blocksNeeded: 12 };
  return { review: journalLossReviewView(input), blocksSinceFound: since, blocksNeeded: 12 };
}

const recovery = (over: Partial<RecoverySnapshot> = {}): RecoverySnapshot => ({
  checklist: recoveryChecklistView(RECOVERY_ITEMS, Object.fromEntries(RECOVERY_ITEMS.map(({ id }) => [id, 'verified' as const]))),
  backup: backupStatusView({ confirmedAt: FAKE_NOW - 86_400, now: FAKE_NOW }), file: { currentSequence: 4, exportedSequence: 3, behind: true },
  local: localStateView({ chainId: 31337, status: 'consistent' }), report: null, viewOnly: false, loss: null, possiblyPaid: null, unreadable: null, ...over,
});

const NO_BLOCKS: ShieldedWalletSnapshot['blocks'] = { deposit: null, 'private-transfer': null, withdrawal: null };
export const allBlocked = (why: NonNullable<ShieldedWalletSnapshot['blocks'][ComposeOperation]>): ShieldedWalletSnapshot['blocks'] => ({ deposit: why, 'private-transfer': why, withdrawal: why });
const WALLET: ShieldedWalletSnapshot = {
  address: FAKE_0ZK,
  balances: [{ asset: ASSET, lines: [{ bucket: 'Spendable', amountText: '12.25 tUSD' }, { bucket: 'ShieldPending', amountText: '3 tUSD' }, { bucket: 'ProofSubmitted', amountText: '0 tUSD' }] }],
  asOfBlock: 200, refreshing: false, storage: 'ok', blocks: NO_BLOCKS, canRequest: true,
};
const PUBLIC_WALLET: ViewSnapshot['publicWallet'] = { status: 'connected', choices: [{ id: 'fake-wallet', name: 'Test wallet', icon: null, conflict: false }], name: 'Test wallet', address: FAKE_ACCOUNT };
const PAY_REQUEST: NonNullable<ViewSnapshot['payRequest']> = {
  requestDigest: hash('d1'), invoiceDigest: hash('d2'), recipient: FAKE_PAYEE_0ZK, asset: ASSET, amountText: AMOUNT_TEXT, expiresAt: FAKE_NOW + 3600, signer: FAKE_SIGNER, trust: 'valid-not-pinned',
};
const inputFor = (op: ComposeOperation): ComposeInput => ({ asset: ASSET.address, amountText: '1.5', recipient: op === 'deposit' ? null : recipientOf(op) });

/** The real asset and amount check. The recipient check looks at the prefix and at the token of the fixtures; the real one is the flow's. */
export function fakeCheck(op: ComposeOperation, i: ComposeInput): ComposeCheck {
  const r = i.recipient ?? '';
  const recipient = op === 'deposit' ? 'ok' : r === '' ? 'missing' : op === 'private-transfer' && !r.startsWith('0zk1') ? 'not-0zk' : op === 'withdrawal' && !/^0x[0-9a-f]{40}$/i.test(r) ? 'not-0x' : r.toLowerCase() === ASSET.address.toLowerCase() ? 'token-contract' : 'ok';
  return { selection: validateSelection({ policy: POLICY, descriptor: DESCRIPTOR, chainId: 31337, asset: i.asset, amountText: i.amountText }), recipient };
}

const base = (): ViewSnapshot => ({
  phase: { k: 'checking' }, busy: null, error: null, runtime: 'stopped',
  providers: providerSelectionEntries([{ descriptor: DESCRIPTOR, activation: { enabled: true, reason: 'synthetic approval', approvalId: 'synthetic-approval-1', authenticated: true }, runtime: REPORT }], 31337),
  assets: [ASSET], publicWallet: { status: 'none', choices: [], name: null, address: null }, wallet: null, compose: null, payRequest: null, review: null, progress: null, payment: null, abandon: null, activity: [], recovery: null,
  sepolia: {
    status: 'idle', block: null, shieldFeeBps: null, unshieldFeeBps: null, proxy: SEPOLIA_CANDIDATE.proxy, proxyCodeHash: SEPOLIA_CANDIDATE.proxyCodeHash, implementation: SEPOLIA_CANDIDATE.implementation ?? null,
    implementationCodeHash: SEPOLIA_CANDIDATE.implementationCodeHash ?? null, error: null,
  }, stored: false,
});

export interface FakeSnapshots {
  /** One realistic snapshot per phase. */
  readonly phases: Readonly<Record<PhaseKey, ViewSnapshot>>;
  /** Other states of the same phases that a panel has to show. */
  readonly variants: Readonly<Record<
    | 'unavailable-not-approved' | 'unavailable-with-wallet' | 'locked-wrong-passphrase' | 'locked-corrupt' | 'seed-confirm-lost' | 'seed-recheck' | 'recovery-wallet-unseen' | 'recovery-import-unfinished' | 'recovery-unresolved' | 'loss-waiting' | 'loss-switched-off'
    | 'possibly-paid-loss-accepted' | 'ready-view-only' | 'ready-backup-old' | 'ready-storage-full' | 'ready-unreadable' | 'compose-deposit' | 'compose-withdrawal' | 'compose-invalid' | 'compose-request' | 'compose-error' | 'review-deposit' | 'review-withdrawal' | 'review-request'
    | 'review-repeat' | 'review-fees-blocked' | 'review-no-wallet' | 'authorizing-prepare' | 'wallet-approval-confirming' | 'submitted-pending' | 'result-failed' | 'result-abandoned' | 'abandon-blocked' | 'sepolia-matches' | 'sepolia-failed', ViewSnapshot>>;
}

/** Builds every fixture new, so a test may keep one without affecting another. All snapshots are deeply frozen. */
export async function loadFakeSnapshots(): Promise<FakeSnapshots> {
  const review = await fakeReview('private-transfer');
  const id = review.intentDigest;
  const open: ViewSnapshot = {
    ...base(), phase: { k: 'ready' }, runtime: 'ready', publicWallet: PUBLIC_WALLET, wallet: WALLET, recovery: recovery(), activity: [fakePayment(OTHER_PAYMENT, 'confirmed', 'confirmed')],
  };
  const at = (phase: Phase, over: Partial<ViewSnapshot> = {}): ViewSnapshot => ({ ...open, phase, ...over });
  const closed = (phase: Phase, over: Partial<ViewSnapshot> = {}): ViewSnapshot => ({ ...base(), phase, ...over });
  const sent = (phase: Phase, payment: PaymentSnapshot, over: Partial<ViewSnapshot> = {}): ViewSnapshot => at(phase, { payment, activity: [payment, ...open.activity], wallet: { ...WALLET, blocks: allBlocked('payment-open') }, ...over });
  const composing = (op: ComposeOperation, from: 'form' | 'request' = 'form', input: ComposeInput | null = inputFor(op)): Partial<ViewSnapshot> => ({
    compose: { op, from, input, check: input === null ? null : fakeCheck(op, input) }, payRequest: from === 'request' ? PAY_REQUEST : null,
  });
  const reviewed = async (op: ComposeOperation, over: Parameters<typeof fakeReview>[1] = {}): Promise<ViewSnapshot> =>
    at({ k: 'review', repeat: over.repeat === true }, { ...composing(op, over.from ?? 'form'), review: await fakeReview(op, over), ...(over.connected === false ? { publicWallet: base().publicWallet } : {}) });
  /** The words are not confirmed or the wallet is not usable yet: no wallet, no address, no public wallet. */
  const early = (phase: Phase, over: Partial<ViewSnapshot> = {}): ViewSnapshot => closed(phase, { runtime: 'ready', ...over });

  const lossReport = restoreReportView(await reportOf(LOST), { inventory: await inventoryOf('lost') });
  const paidReport = await reportOf({ ...LOST, phase: 'reconciling', reconciliations: [MAYBE_PAID], unresolved: [OTHER_PAYMENT] });
  const maybePaid = async (record: 'lost' | 'loss-accepted'): Promise<ViewSnapshot> => {
    const given = { inventory: await inventoryOf(record), journal: record === 'lost' ? undefined : [] };
    return at({ k: 'possibly-paid-review', intentDigest: OTHER_PAYMENT }, {
      wallet: { ...WALLET, blocks: allBlocked(record === 'lost' ? 'journal-lost' : 'restore-unfinished') }, activity: [],
      recovery: recovery({ report: restoreReportView(paidReport, given), possiblyPaid: possiblyPaidReviewView({ report: paidReport, inputs: given, intentDigest: OTHER_PAYMENT }) }),
    });
  };
  const inventory = await inventoryOf('complete');
  const inputs = { inventory, journal: [{ intentDigest: OTHER_PAYMENT, state: 'submitted' as const, everSubmitted: true }] };
  const unresolvedReport = restoreReportView(await reportOf({ phase: 'reconciling', reconciliations: [UNRESOLVED], unresolved: [OTHER_PAYMENT] }), inputs);
  const lossAt = async (kind: 'ready' | 'waiting' | 'switched-off'): Promise<ViewSnapshot> => at({ k: 'loss-review' }, { wallet: { ...WALLET, blocks: allBlocked('journal-lost') }, activity: [], recovery: recovery({ report: reportForThisApp(lossReport, { viewOnly: kind === 'switched-off', listed: false }), viewOnly: kind === 'switched-off', loss: await fakeLoss(kind) }) });
  const pending = fakePayment(id, 'submitted', 'pending');
  const abandonInput = { payment: { intentDigest: id, chainId: 31337, amount: { value: AMOUNT, asset: { id: ASSET.address, symbol: ASSET.symbol, decimals: ASSET.decimals } } }, operation: 'private-transfer' as const, everSubmitted: true };
  const fatal = settlementErrorView(new RailgunSettlementError('SYNC_FAILED', 'synthetic'));
  const working = { ...composing('private-transfer'), review };

  const phases: Record<PhaseKey, ViewSnapshot> = {
    checking: base(),
    unsupported: closed({ k: 'unsupported', view: runtimeSupportView(RUNTIME, { ...REPORT, webassembly: false }, { probe: 'active' }) }),
    unavailable: closed({ k: 'unavailable', why: 'no-runtime' }),
    elsewhere: closed({ k: 'elsewhere' }),
    'no-vault': closed({ k: 'no-vault', error: null }),
    locked: closed({ k: 'locked', error: null }),
    unlocking: closed({ k: 'unlocking', doing: 'open' }, { runtime: 'starting', busy: 'unlock' }),
    'seed-show': early({ k: 'seed-show' }),
    'seed-confirm': early({ k: 'seed-confirm', purpose: 'first', attemptsLeft: MAX_WORD_ATTEMPTS, canShowAgain: true }),
    'needs-recovery': early({ k: 'needs-recovery', why: 'engine-empty' }, { recovery: recovery({ local: localStateView({ chainId: 31337, status: 'restore-required' }) }) }),
    restoring: early({ k: 'restoring', pass: 1, phase: 'balances-unverified', block: 120 }, { runtime: 'busy', busy: 'restore', recovery: recovery(), progress: syncProgressView({ status: 'updated', progress: 0.4, source: 'chain-events' }) }),
    'loss-review': await lossAt('ready'),
    'possibly-paid-review': await maybePaid('lost'),
    ready: open,
    compose: at({ k: 'compose', op: 'private-transfer', from: 'form' }, { compose: { op: 'private-transfer', from: 'form', input: null, check: null } }),
    quoting: at({ k: 'quoting' }, { ...composing('private-transfer'), busy: 'quote' }),
    review: at({ k: 'review', repeat: false }, working),
    authorizing: at({ k: 'authorizing', step: 'prove', fraction: 0.55 }, { ...working, runtime: 'busy', busy: 'authorize', progress: authorizeProgressView({ phase: 'prove', fraction: 0.55 }) }),
    wallet: sent({ k: 'wallet', index: 0, total: 1, step: 'settlement', stage: 'ask' }, fakePayment(id, 'submitted', null, { txHashes: [null] })),
    'not-sent': sent({ k: 'not-sent', index: 0, total: 1, step: 'settlement' }, fakePayment(id, 'submitted', null, { txHashes: [null], canRetrySend: true })),
    submitted: sent({ k: 'submitted' }, fakePayment(id, 'submitted', null)),
    reconciling: sent({ k: 'reconciling' }, pending, { busy: 'reconcile' }),
    result: sent({ k: 'result', status: 'confirmed' }, fakePayment(id, 'confirmed', 'confirmed'), { wallet: WALLET }),
    'abandon-review': sent({ k: 'abandon-review' }, pending, {
      abandon: abandonReviewView({ ...abandonInput, state: 'submitted', reconcile: { status: 'pending', state: 'submitted', evidence: 'no-receipt', abandonable: true, feeCheck: 'not-applicable', everSubmitted: true } }),
    }),
    wiping: closed({ k: 'wiping' }, { busy: 'wipeAll' }),
    'wipe-failed': closed({ k: 'wipe-failed' }),
    failed: closed({ k: 'failed', view: fatal }, { runtime: 'failed', error: fatal }),
  };

  const badInput: ComposeInput = { asset: ASSET.address, amountText: '1.23456789', recipient: 'nobody' };
  const approval = { op: 'deposit' as const, txHashes: [hash('a1'), null], txSteps: ['approval', 'settlement'] as const };
  const variants: FakeSnapshots['variants'] = {
    'unavailable-not-approved': closed({ k: 'unavailable', why: 'not-approved' }, { providers: providerSelectionEntries([{ descriptor: DESCRIPTOR, activation: { enabled: false, reason: 'no owner approval' }, runtime: REPORT }], 31337) }),
    'unavailable-with-wallet': closed({ k: 'unavailable', why: 'not-approved' }, { stored: true }),
    'locked-wrong-passphrase': closed({ k: 'locked', error: 'wrong-passphrase' }),
    'locked-corrupt': closed({ k: 'locked', error: 'corrupt' }),
    'seed-confirm-lost': early({ k: 'seed-confirm', purpose: 'first', attemptsLeft: 4, canShowAgain: false }),
    'seed-recheck': at({ k: 'seed-confirm', purpose: 'recheck', attemptsLeft: MAX_WORD_ATTEMPTS, canShowAgain: false }),
    'recovery-wallet-unseen': early({ k: 'needs-recovery', why: 'wallet-unseen' }),
    'recovery-import-unfinished': early({ k: 'needs-recovery', why: 'import-unfinished' }),
    'recovery-unresolved': at({ k: 'needs-recovery', why: 'unresolved' }, { wallet: { ...WALLET, blocks: allBlocked('restore-unfinished') }, recovery: recovery({ report: unresolvedReport }) }),
    'loss-waiting': await lossAt('waiting'),
    'loss-switched-off': await lossAt('switched-off'),
    'possibly-paid-loss-accepted': await maybePaid('loss-accepted'),
    'ready-view-only': at({ k: 'ready' }, { wallet: { ...WALLET, blocks: allBlocked('journal-lost'), canRequest: false }, recovery: recovery({ report: reportForThisApp(lossReport, { viewOnly: true, listed: true }), viewOnly: true }) }),
    'ready-backup-old': at({ k: 'ready' }, {
      wallet: { ...WALLET, blocks: { deposit: null, 'private-transfer': 'backup-not-current', withdrawal: 'backup-not-current' } }, recovery: recovery({ backup: backupStatusView({ confirmedAt: FAKE_NOW - 100 * 86_400, now: FAKE_NOW }) }),
    }),
    'ready-storage-full': at({ k: 'ready' }, { wallet: { ...WALLET, storage: 'quota', blocks: allBlocked('storage-read-only'), canRequest: false } }),
    'ready-unreadable': at({ k: 'ready' }, {
      wallet: { ...WALLET, blocks: allBlocked('records-unreadable') },
      recovery: recovery({ unreadable: unreadableRecordsView({ bindings: { journal: [{ intentDigest: OTHER_PAYMENT, state: 'submitted', everSubmitted: true }], unreadable: [OTHER_PAYMENT] }, chainId: 31337, previous: inventory }) }),
    }),
    'compose-deposit': at({ k: 'compose', op: 'deposit', from: 'form' }, composing('deposit', 'form', null)),
    'compose-withdrawal': at({ k: 'compose', op: 'withdrawal', from: 'form' }, composing('withdrawal', 'form', null)),
    'compose-invalid': at({ k: 'compose', op: 'private-transfer', from: 'form' }, composing('private-transfer', 'form', badInput)),
    'compose-request': at({ k: 'compose', op: 'private-transfer', from: 'request' }, composing('private-transfer', 'request')),
    'compose-error': at({ k: 'compose', op: 'private-transfer', from: 'form' }, { ...composing('private-transfer'), error: settlementErrorView(new RailgunSettlementError('QUOTE_CHANGED', 'synthetic')) }),
    'review-deposit': await reviewed('deposit'),
    'review-withdrawal': await reviewed('withdrawal'),
    'review-request': await reviewed('private-transfer', { from: 'request' }),
    'review-repeat': await reviewed('private-transfer', { repeat: true }),
    'review-fees-blocked': await reviewed('private-transfer', { feesUnknown: true }),
    'review-no-wallet': await reviewed('private-transfer', { connected: false }),
    'authorizing-prepare': at({ k: 'authorizing', step: 'prepare', fraction: 0 }, { ...composing('deposit'), review: await fakeReview('deposit'), busy: 'authorize' }),
    'wallet-approval-confirming': sent({ k: 'wallet', index: 0, total: 2, step: 'approval', stage: 'confirming' }, fakePayment(id, 'submitted', null, approval)),
    'submitted-pending': sent({ k: 'submitted' }, pending),
    'result-failed': sent({ k: 'result', status: 'failed' }, fakePayment(id, 'failed', 'failed'), { wallet: WALLET }),
    'result-abandoned': sent({ k: 'result', status: 'abandoned' }, fakePayment(id, 'abandoned', 'abandoned'), { wallet: WALLET }),
    'abandon-blocked': sent({ k: 'abandon-review' }, fakePayment(id, 'included', 'included'), { abandon: abandonReviewView({ ...abandonInput, state: 'included' }) }),
    'sepolia-matches': closed({ k: 'unavailable', why: 'no-config' }, { sepolia: { ...base().sepolia, status: 'matches', block: '7000000', shieldFeeBps: 25, unshieldFeeBps: 25 } }),
    'sepolia-failed': closed({ k: 'unavailable', why: 'no-config' }, { sepolia: { ...base().sepolia, status: 'failed', error: settlementErrorView(new RailgunSettlementError('RPC_UNAVAILABLE', 'synthetic')) } }),
  };
  return deepFreeze({ phases, variants });
}

export interface RecordedAction {
  readonly name: ActionName | 'lock' | 'dispose' | 'revealSeed';
  readonly args: readonly unknown[];
  /** False: the call was refused by phase, by `busy` or after `dispose`. */
  readonly allowed: boolean;
}
type Values = { readonly makeRequest: MadeRequest; readonly exportBackup: BackupDownload };
type ValueOf<N extends ActionName> = N extends keyof Values ? Values[N] : null;

export interface FakeController {
  readonly controller: RailgunController;
  /** Calls in order. Clear it with `actions.length = 0`. */
  readonly actions: RecordedAction[];
  /** Shows a phase fixture, a variant or an own snapshot, and tells the subscribers. Wrap it in `act`. */
  readonly show: (s: PhaseKey | keyof FakeSnapshots['variants'] | ViewSnapshot) => void;
  /** Changes fields of the current snapshot. Wrap it in `act`. */
  readonly patch: (over: Partial<ViewSnapshot>) => void;
  /** Result of the next allowed calls of one action. Default: ok. A function sees the arguments; it can also call `show`. */
  readonly answer: <N extends ActionName>(name: N, result: ActionResult<ValueOf<N>> | ((...args: Parameters<RailgunController[N]>) => ActionResult<ValueOf<N>> | Promise<ActionResult<ValueOf<N>>>)) => void;
  readonly snapshots: FakeSnapshots;
  readonly listeners: () => number;
}

const SYNC_ACTIONS: readonly ActionName[] = ['seedWritten', 'showSeedAgain', 'recheckBackup', 'openPossiblyPaid', 'continueViewOnly', 'disconnectWallet', 'startCompose', 'openPayment', 'openAbandon', 'back'];
const DEFAULT_VALUES: Values = deepFreeze({
  makeRequest: { text: '{"synthetic":"request"}', expiresAt: FAKE_NOW + 3600, asset: ASSET, amountText: AMOUNT_TEXT, disclosure: RAILGUN_REQUEST_DISCLOSURE },
  exportBackup: { fileName: 'ghostpay-railgun-backup.json', text: '{"synthetic":"backup"}', sequence: 4 },
});

/**
 * A controller that does nothing by itself: an action is recorded, checked against {@link ACTION_PHASES} and answered. The phase
 * changes only by `show`, except for `lock` and `dispose`, which behave like the real ones.
 */
export async function createFakeController(start: Parameters<FakeController['show']>[0] = 'ready'): Promise<FakeController> {
  const snapshots = await loadFakeSnapshots();
  const actions: RecordedAction[] = [];
  const listeners = new Set<() => void>();
  const answers = new Map<ActionName, unknown>();
  const pick = (s: Parameters<FakeController['show']>[0]): ViewSnapshot => (typeof s !== 'string' ? deepFreeze(s) : { ...snapshots.variants, ...snapshots.phases }[s]);
  let current = pick(start);
  let disposed = false;
  const set = (next: ViewSnapshot): void => { current = next; for (const l of [...listeners]) l(); };
  const refusal = (name: ActionName): ActionResult | null => {
    if (disposed) return { ok: false, why: 'disposed' };
    if (!ACTION_PHASES[name].includes(current.phase.k)) return { ok: false, why: 'not-allowed' };
    return current.busy !== null && !ALWAYS_ALLOWED_WHILE_BUSY.includes(name) && !(name === 'disconnectWallet' && current.busy === 'connectWallet') ? { ok: false, why: 'busy' } : null;
  };
  const run = (name: ActionName, args: readonly unknown[]): unknown => {
    const refused = refusal(name);
    actions.push({ name, args, allowed: refused === null });
    if (refused !== null) return refused;
    const scripted = answers.get(name);
    if (scripted !== undefined) return typeof scripted === 'function' ? (scripted as (...a: readonly unknown[]) => unknown)(...args) : scripted;
    return { ok: true, value: name === 'makeRequest' || name === 'exportBackup' ? DEFAULT_VALUES[name] : null };
  };
  const lock = (): void => {
    const k = current.phase.k;
    if (['checking', 'unsupported', 'unavailable', 'elsewhere', 'no-vault', 'locked', 'wiping', 'wipe-failed'].includes(k)) return;
    set(snapshots.phases.locked);
  };
  const methods = Object.fromEntries((Object.keys(ACTION_PHASES) as ActionName[]).map((name) => [
    name, SYNC_ACTIONS.includes(name) ? (...args: unknown[]) => run(name, args) : async (...args: unknown[]) => Promise.resolve(run(name, args)),
  ])) as unknown as Pick<RailgunController, ActionName>;
  const controller: RailgunController = Object.freeze({
    ...methods,
    getSnapshot: () => current,
    subscribe: (l: () => void) => { listeners.add(l); return () => { listeners.delete(l); }; },
    lock: () => { actions.push({ name: 'lock', args: [], allowed: !disposed }); if (!disposed) lock(); },
    dispose: async () => { actions.push({ name: 'dispose', args: [], allowed: !disposed }); if (!disposed) { lock(); disposed = true; } return Promise.resolve(); },
    revealSeed: () => {
      const allowed = !disposed && current.phase.k === 'seed-show';
      actions.push({ name: 'revealSeed', args: [], allowed });
      return allowed ? [...FAKE_WORDS] : null;
    },
    checkInput: (i: ComposeInput) => (current.phase.k === 'compose' && current.compose !== null ? fakeCheck(current.compose.op, i) : null),
  });
  return {
    controller, actions, snapshots, listeners: () => listeners.size,
    show: (s) => { set(pick(s)); },
    patch: (over) => { set(deepFreeze({ ...current, ...over })); },
    answer: (name, result) => { answers.set(name, result); },
  };
}
