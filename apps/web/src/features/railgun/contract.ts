/**
 * Contract between the two halves of the RAILGUN view: the flow (`config/`, `runtime/`, `flow/`) and the panels
 * (`RailgunView.tsx`, `panels/`, `ui/`). Types and frozen lists only. Experimental, local test chain only.
 *
 * Three rules hold everywhere:
 * 1. A panel shows what is in the {@link ViewSnapshot}. An action result is used only for a field error or for the value it returns.
 * 2. Text inside a `*View` from the ui-model is English and ready to show (`lang="en" dir="ltr"`). A code from a list in this
 *    file is not text: the panels own its translated words.
 * 3. No secret is in the snapshot. See "Who holds a secret" below.
 *
 * Who holds a secret, and until when. JavaScript strings cannot be overwritten; "dropped" means that no reference is kept.
 * - Passphrases (vault, backup file, invoice link): the panel holds them in its input state and clears that state in the same
 *   handler that calls the action, before it awaits. The controller passes them on once and keeps nothing.
 * - Seed words of a new wallet: the controller holds the bytes from `createWallet` until the first `confirmSeed` succeeds, `lock`,
 *   `wipeAll` or `dispose`, then overwrites them. `revealSeed` makes a new array of strings for the panel. The panel drops it
 *   on hide, on window blur, when the phase changes and on unmount.
 * - Seed words that the user types: the panel clears the inputs in the handler that calls the action. The controller turns them
 *   into bytes, and overwrites the bytes when that one action ends. Every later restore asks for the words again.
 * - Backup file text (encrypted): `exportBackup` returns it once. The panel makes the download and drops it. For a restore the
 *   panel reads the file, passes the text and drops it. The controller drops it after the import.
 * - Vault keys, store key and the unlocked vault: only in the controller, dropped by `lock`.
 * - The invoice signing key: never in this feature. {@link SellerDeps.sign} borrows it inside the app session.
 */
import type {
  AbandonConsent, AbandonReviewView, AuthorizationConsent, AuthorizationSummary, BackupStatusView, BalanceBucket, DisclosureText, EligibilityView,
  FeeDisclosureView, InvoiceFacts, JournalLossConsent, JournalLossReviewView, LocalStateView, PossiblyPaidConsent, PossiblyPaidReviewView,
  ProgressView, ProviderSelectionEntry, RailgunRequestBody, RailgunRequestErrorView, ReconcileStatus, ReconcileView, RecoveryChecklistView,
  RestorePhase, RestoreReportView, RuntimeClient, RuntimeClientOptions, RuntimeInstance, RuntimeState, RuntimeSupportView, SelectionResult,
  SettlementErrorView, SignedRailgunRequest, TransactionStatusView, UnreadableRecordsView,
} from '@ghostpay/settlement-railgun';
import type { Operation } from '@ghostpay/settlement-provider';
import type { clearAttemptLocked, readAttempts } from '../../lib/duplicateAttemptJournal';
import type { connectWallet, observeConnectedWallet, pollReceipt, sendViaWallet, walletAttemptKey, WalletInfo } from '../../lib/wallet';
import type { WalletDisclosureGate } from '../../lib/walletDisclosure';
import type { createVault, deleteAllRailgunData, exportRailgunBackup, importRailgunBackup, openVault, VaultError, vaultExists, withRailgunTabLock } from './storage';

// ---------------------------------------------------------------- codes (the panels translate each one)

/** Why the view cannot start. `no-storage`: Web Locks or IndexedDB are missing. `config-invalid`: a local config exists and was refused. */
export const UNAVAILABLE_REASONS = Object.freeze(['no-runtime', 'runtime-mismatch', 'no-config', 'config-invalid', 'not-approved', 'no-storage'] as const);
export type UnavailableReason = (typeof UNAVAILABLE_REASONS)[number];

/** Why the vault is locked, besides a {@link VaultError}. `runtime-stopped`: the runtime failed. `tab-lock-lost`: another tab or the browser took the lock. */
export const LOCK_REASONS = Object.freeze(['too-many-word-attempts', 'runtime-stopped', 'tab-lock-lost'] as const);
export type LockReason = (typeof LOCK_REASONS)[number];

/**
 * Why a restore is needed before normal use.
 * - `engine-empty`, `engine-corrupt`: the store of the runtime is gone or damaged. The payment record of the app is still there.
 * - `rolled-back`, `anchor-missing`: the app store may miss payments. This includes every import of a backup file.
 * - `restore-required`: a restore was started and not finished, or was cancelled.
 * - `unresolved`: the last restore ended, but a payment has no final result yet.
 * - `wallet-unseen`: the runtime holds a wallet whose address the app never stored, because the reply to "create" was lost.
 *   Nobody saw its words or its address. `wipeAll` is the only way on.
 * - `import-unfinished`: a restore into a new vault stopped before the app stored the address, so nothing here can go on. The wallet may
 *   have funds and payments. `wipeAll` deletes what was begun, and then the same restore can be started again (V3-ASM-F2).
 */
export const RECOVERY_REASONS = Object.freeze(['engine-empty', 'engine-corrupt', 'rolled-back', 'anchor-missing', 'restore-required', 'unresolved', 'wallet-unseen', 'import-unfinished'] as const);
export type RecoveryReasonCode = (typeof RECOVERY_REASONS)[number];

/** Why an operation cannot be started now. The panel disables the button and shows the reason. */
export const OPERATION_BLOCKS = Object.freeze([
  /** No confirmed words, or the confirmation is older than allowed. Use `recheckBackup`. Spends only. */
  'backup-not-current',
  /** The payment record is lost and the loss is not accepted, or accepted losses do not open spends. All operations. */
  'journal-lost',
  /** The restore is not finished. All operations. */
  'restore-unfinished',
  /** The app store is full or cannot be written. Reading and `exportBackup` still work. All operations. */
  'storage-read-only',
  /** A stored payment cannot be read. See `recovery.unreadable`. All operations. */
  'records-unreadable',
  /** Another payment has no final result yet. All operations. */
  'payment-open',
  /** The runtime is stopped, starting or failed. All operations. */
  'runtime-not-ready',
  /** The approval ended or does not match. All operations. */
  'not-approved',
] as const);
export type OperationBlock = (typeof OPERATION_BLOCKS)[number];

/** Problems with what the user gave to one action. Storage problems use {@link VaultError}, payment and request problems a ui-model view. */
export const INPUT_PROBLEMS = Object.freeze([
  'words-malformed', 'words-wrong', 'fields-invalid', 'invoice-missing', 'invoice-invalid', 'invoice-passphrase-needed', 'invoice-passphrase-wrong', 'invoice-unavailable',
  'invoice-wrong-chain', 'invoice-wrong-token', 'invoice-already-used', 'session-missing', 'signer-mismatch', 'wallet-not-connected', 'wallet-refused', 'wallet-wrong-chain', 'operation-blocked', 'no-sepolia-rpc',
] as const);
export type InputProblem = (typeof INPUT_PROBLEMS)[number];

/** v1 operations. `exit-to-origin` is not implemented by the provider. */
export const COMPOSE_OPERATIONS = Object.freeze(['deposit', 'private-transfer', 'withdrawal'] as const satisfies readonly Operation[]);
export type ComposeOperation = (typeof COMPOSE_OPERATIONS)[number];

/** Wrong attempts at `confirmSeed` in one unlock. The last one locks the vault. */
export const MAX_WORD_ATTEMPTS = 5;
export const SEED_WORD_COUNT = 12;

// ---------------------------------------------------------------- phases

export type Phase =
  | { readonly k: 'checking' }
  | { readonly k: 'unsupported'; readonly view: RuntimeSupportView }
  | { readonly k: 'unavailable'; readonly why: UnavailableReason }
  /** Another tab holds the RAILGUN lock. */
  | { readonly k: 'elsewhere' }
  /** `error`: why the last create or restore left no vault behind. */
  | { readonly k: 'no-vault'; readonly error: VaultError | null }
  | { readonly k: 'locked'; readonly error: VaultError | LockReason | null }
  | { readonly k: 'unlocking'; readonly doing: 'create' | 'open' | 'import' }
  | { readonly k: 'seed-show' }
  /**
   * `first`: a new wallet, no address or operation is shown before it is done. `recheck`: the confirmation is too old.
   * `canShowAgain` is false after a lock or reload: the words cannot be read back. If the user did not write them down, only
   * `wipeAll` is left. Nothing is lost by that, because the address was never shown.
   */
  | { readonly k: 'seed-confirm'; readonly purpose: 'first' | 'recheck'; readonly attemptsLeft: number; readonly canShowAgain: boolean }
  | { readonly k: 'needs-recovery'; readonly why: RecoveryReasonCode }
  /** `pass` 2 is the restore that carries an acceptance. */
  | { readonly k: 'restoring'; readonly pass: 1 | 2; readonly phase: RestorePhase; readonly block: number | null }
  /** The restore found that the payment record is lost. `recovery.loss` says whether it can be accepted now or after more blocks. */
  | { readonly k: 'loss-review' }
  /** Review of one payment that may already be paid, found by a restore. */
  | { readonly k: 'possibly-paid-review'; readonly intentDigest: string }
  | { readonly k: 'ready' }
  | { readonly k: 'compose'; readonly op: ComposeOperation; readonly from: 'form' | 'request' }
  | { readonly k: 'quoting' }
  /** `repeat`: the provider found the same payment in the record, so the review has one more acknowledgement. */
  | { readonly k: 'review'; readonly repeat: boolean }
  /** `prepare`: a deposit, or before the first progress event. It has no fraction, so `progress` is null. */
  | { readonly k: 'authorizing'; readonly step: 'prepare' | 'sync' | 'prove'; readonly fraction: number }
  /** `ask`: the disclosure or the wallet is open. `confirming`: the approval was sent and must confirm before the next step. */
  | { readonly k: 'wallet'; readonly index: number; readonly total: number; readonly step: 'approval' | 'settlement'; readonly stage: 'ask' | 'confirming' }
  /** The wallet refused step `index`. The record already says `submitted`, so the payment is still watched. */
  | { readonly k: 'not-sent'; readonly index: number; readonly total: number; readonly step: 'approval' | 'settlement' }
  | { readonly k: 'submitted' }
  | { readonly k: 'reconciling' }
  | { readonly k: 'result'; readonly status: ReconcileStatus }
  | { readonly k: 'abandon-review' }
  | { readonly k: 'wiping' }
  /** The deletion is NOT finished. Other tabs may hold the data. Ask the user to close them and try again. */
  | { readonly k: 'wipe-failed' }
  /** A fault that ends this session. `locked` follows by `lock`. */
  | { readonly k: 'failed'; readonly view: SettlementErrorView };
export type PhaseKey = Phase['k'];

export const PANELS = Object.freeze(['SetupPanel', 'UnlockPanel', 'SeedPanel', 'WalletPanel', 'ComposePanel', 'PayRequestPanel', 'ReviewPanel', 'ProgressPanel', 'ActivityPanel', 'RecoveryPanel', 'DangerPanel'] as const);
export type PanelName = (typeof PANELS)[number];

/**
 * The main panel of each phase: it owns the heading that gets the focus. `RequestPanel` (payee) and the activity list are extra
 * panels of `ready`. `SepoliaPanel` is below every phase. `compose` from a request uses `PayRequestPanel`.
 */
export const PHASE_PANEL: Readonly<Record<PhaseKey, PanelName>> = Object.freeze({
  checking: 'SetupPanel', unsupported: 'SetupPanel', unavailable: 'SetupPanel', elsewhere: 'SetupPanel',
  'no-vault': 'UnlockPanel', locked: 'UnlockPanel', unlocking: 'UnlockPanel', failed: 'UnlockPanel',
  'seed-show': 'SeedPanel', 'seed-confirm': 'SeedPanel',
  'needs-recovery': 'RecoveryPanel', restoring: 'RecoveryPanel', 'loss-review': 'RecoveryPanel', 'possibly-paid-review': 'RecoveryPanel',
  ready: 'WalletPanel', compose: 'ComposePanel', quoting: 'ComposePanel', review: 'ReviewPanel',
  authorizing: 'ProgressPanel', wallet: 'ProgressPanel',
  'not-sent': 'ActivityPanel', submitted: 'ActivityPanel', reconciling: 'ActivityPanel', result: 'ActivityPanel', 'abandon-review': 'ActivityPanel',
  wiping: 'DangerPanel', 'wipe-failed': 'DangerPanel',
});

/** Events of the pure state machine in `flow/machine.ts`. Internal to the flow; the panels never send one. */
export type FlowEvent =
  | { readonly t: 'recheck' }
  | { readonly t: 'probed'; readonly view: RuntimeSupportView }
  | { readonly t: 'gate'; readonly why: UnavailableReason }
  | { readonly t: 'lock-state'; readonly vault: 'elsewhere' | 'none' | 'present' }
  | { readonly t: 'unlock-start'; readonly doing: 'create' | 'open' | 'import' }
  /** `vault`: whether one exists afterwards. It picks `locked` or `no-vault`. */
  | { readonly t: 'unlock-failed'; readonly error: VaultError; readonly vault: 'none' | 'present' }
  | { readonly t: 'created' }
  | { readonly t: 'unlocked' }
  | { readonly t: 'recovery-needed'; readonly why: RecoveryReasonCode }
  /** `attemptsLeft`: the tries are counted for one unlock, so looking at the words again gives no new ones. */
  | { readonly t: 'seed-needed'; readonly purpose: 'first' | 'recheck'; readonly canShowAgain: boolean; readonly attemptsLeft: number }
  | { readonly t: 'seed-seen'; readonly attemptsLeft: number } | { readonly t: 'seed-again' } | { readonly t: 'seed-wrong' } | { readonly t: 'seed-confirmed' }
  | { readonly t: 'restore-start'; readonly pass: 1 | 2 }
  | { readonly t: 'restore-progress'; readonly phase: RestorePhase; readonly block: number | null }
  | { readonly t: 'restored' } | { readonly t: 'loss-found' }
  | { readonly t: 'possibly-paid'; readonly intentDigest: string }
  | { readonly t: 'view-only' }
  | { readonly t: 'compose'; readonly op: ComposeOperation; readonly from: 'form' | 'request' }
  | { readonly t: 'quote' } | { readonly t: 'quoted'; readonly repeat: boolean }
  /** `to`: the `compose` phase that the quote came from. The phases in between do not hold its fields. */
  | { readonly t: 'terms-changed'; readonly to: Phase }
  /** `to` is the phase that `back` leads to when the flow keeps it, for example after a review of an earlier phase. */
  | { readonly t: 'back'; readonly to: Phase }
  | { readonly t: 'repeat-required' } | { readonly t: 'authorize' }
  | { readonly t: 'progress'; readonly step: 'sync' | 'prove'; readonly fraction: number }
  /** `to`: `compose` after a quote or proof, `needs-recovery` after a restore. */
  | { readonly t: 'cancel-work'; readonly to: Phase }
  | { readonly t: 'authorized'; readonly total: number; readonly step: 'approval' | 'settlement' }
  | { readonly t: 'wallet-step'; readonly index: number; readonly step: 'approval' | 'settlement'; readonly stage: 'ask' | 'confirming' }
  | { readonly t: 'all-sent' } | { readonly t: 'wallet-rejected' } | { readonly t: 'wallet-unknown' } | { readonly t: 'retry-send' }
  | { readonly t: 'open-payment'; readonly status: ReconcileStatus; readonly final: boolean }
  | { readonly t: 'reconcile' } | { readonly t: 'reconciled'; readonly status: ReconcileStatus; readonly final: boolean }
  | { readonly t: 'abandon' }
  | { readonly t: 'wipe-start' } | { readonly t: 'wipe-failed' } | { readonly t: 'wiped' }
  | { readonly t: 'fatal'; readonly view: SettlementErrorView }
  | { readonly t: 'lock'; readonly error: VaultError | LockReason | null };
/** Pure. An event that is not allowed in a phase returns the same object `p`. */
export type Reduce = (p: Phase, e: FlowEvent) => Phase;

// ---------------------------------------------------------------- snapshot

export interface AssetView { readonly address: string; readonly symbol: string; readonly decimals: number }

/** The wallet that pays the gas. `connected` means: on the local chain, with this account. */
export interface PublicWalletSnapshot {
  readonly status: 'none' | 'connecting' | 'connected';
  /** Filled by `findWallets`. `conflict`: a second wallet used the same id; warn and do not preselect. `icon` is a checked data URI. */
  readonly choices: readonly { readonly id: string; readonly name: string; readonly icon: string | null; readonly conflict: boolean }[];
  readonly name: string | null;
  readonly address: string | null;
}

export interface BalanceLine { readonly bucket: BalanceBucket; readonly amountText: string }

/** The opened RAILGUN wallet. */
export interface ShieldedWalletSnapshot {
  /** Full 0zk address. Not secret, but whoever has it can link requests to it. */
  readonly address: string;
  /** One entry per configured asset. Only `Spendable` can be spent; the panel explains every other line that is not zero. */
  readonly balances: readonly { readonly asset: AssetView; readonly lines: readonly BalanceLine[] }[];
  /** Block of the last finished scan, or null when none finished. */
  readonly asOfBlock: number | null;
  readonly refreshing: boolean;
  /** `quota` and `write-failed`: read and export only. */
  readonly storage: 'ok' | 'quota' | 'write-failed';
  readonly blocks: Readonly<Record<ComposeOperation, OperationBlock | null>>;
  /** Payee requests need no spend, so they have their own switch. */
  readonly canRequest: boolean;
}

/** Text fields exactly as typed. The controller checks them; the panel does not parse amounts. */
export interface ComposeInput {
  /** Address of one of `snapshot.assets`. */
  readonly asset: string;
  readonly amountText: string;
  /** 0zk address for a private transfer, 0x address for a withdrawal, null for a deposit (always the own 0zk address). */
  readonly recipient: string | null;
}

/** Problem of the recipient field, next to the ui-model result for asset and amount. */
export interface ComposeCheck { readonly selection: SelectionResult; readonly recipient: 'ok' | 'missing' | 'not-0zk' | 'not-0x' | 'token-contract' | 'wrong-chain' }

export interface ComposeSnapshot {
  readonly op: ComposeOperation;
  readonly from: 'form' | 'request';
  /** Last values given to `quote`, so that "back" keeps them. From a request: the fixed values, shown read only. */
  readonly input: ComposeInput | null;
  /** Null before the first `quote`. */
  readonly check: ComposeCheck | null;
}

/** What a payer sees of an opened request. */
export interface PayRequestSnapshot {
  readonly requestDigest: string;
  readonly invoiceDigest: string;
  readonly recipient: string;
  readonly asset: AssetView;
  readonly amountText: string;
  /** Unix seconds; the earlier of the request and the invoice. */
  readonly expiresAt: number;
  readonly signer: string;
  /** Trust of the invoice signer. Never name it "verified seller". */
  readonly trust: 'pinned' | 'valid-not-pinned';
}

export interface ReviewSnapshot {
  readonly intentDigest: string;
  readonly op: ComposeOperation;
  readonly from: 'form' | 'request';
  readonly fees: FeeDisclosureView;
  /** For a request, the flow adds the acknowledgement `invoice-not-updated` to the list, so one form covers everything. */
  readonly authorization: AuthorizationSummary;
  readonly eligibility: EligibilityView | null;
  /** Unix seconds. At this time the flow goes back to `compose` by itself. */
  readonly expiresAt: number;
  /** False keeps Continue disabled, whatever is ticked: fees blocked, not eligible, no wallet, or an operation block. */
  readonly canContinue: boolean;
  readonly blocked: OperationBlock | 'wallet-not-connected' | 'fees-blocked' | 'not-eligible' | null;
}

export interface PaymentSnapshot {
  readonly intentDigest: string;
  readonly op: ComposeOperation;
  readonly asset: AssetView | null;
  readonly amountText: string | null;
  /** Hashes that the wallet returned, in step order. Null for a step without a known hash. */
  readonly txHashes: readonly (string | null)[];
  /** What each entry of `txHashes` was for. Empty while the transactions are not known. Comes from the record, so it is there after a reload too. */
  readonly txSteps: readonly ('approval' | 'settlement')[];
  readonly status: TransactionStatusView;
  /** Null until the first check in this session. */
  readonly reconcile: ReconcileView | null;
  /**
   * The wallet did not send the last step, and the chain does not say otherwise. The record says `submitted` all the same, so its text
   * ("was sent") must not be shown then (ASMV-F2). Only in memory: false after a lock or reload.
   */
  readonly notSent: boolean;
  /** True only together with `notSent`. The signed-off transactions are only in memory, so this is false after a lock or reload. */
  readonly canRetrySend: boolean;
}

export interface RecoverySnapshot {
  readonly checklist: RecoveryChecklistView;
  readonly backup: BackupStatusView;
  /** `behind`: the record changed after the last export. Shown in words; it does not block anything. */
  readonly file: { readonly currentSequence: number; readonly exportedSequence: number | null; readonly behind: boolean };
  readonly local: LocalStateView | null;
  /** Of the last restore in this session. */
  readonly report: RestoreReportView | null;
  /** The payment record is lost, and this version does not let anybody accept that: the wallet can only be viewed. Also after a reload, when `loss` and `report` are null. */
  readonly viewOnly: boolean;
  readonly loss: { readonly review: JournalLossReviewView; readonly blocksSinceFound: number | null; readonly blocksNeeded: number } | null;
  /** Set in `possibly-paid-review` only. */
  readonly possiblyPaid: PossiblyPaidReviewView | null;
  readonly unreadable: UnreadableRecordsView | null;
}

/** Read-only look at the public test network. Never a base for a payment. */
export interface SepoliaSnapshot {
  readonly status: 'idle' | 'checking' | 'matches' | 'failed';
  readonly block: string | null;
  readonly shieldFeeBps: number | null;
  readonly unshieldFeeBps: number | null;
  readonly proxy: string;
  readonly proxyCodeHash: string;
  readonly implementation: string | null;
  readonly implementationCodeHash: string | null;
  readonly error: SettlementErrorView | null;
}

/**
 * Everything the panels show. Deeply frozen and replaced as a whole: the same object until something changes, so it works with
 * `useSyncExternalStore`. Holds no secret. After `lock` every field that came from the vault is null or empty.
 */
export interface ViewSnapshot {
  readonly phase: Phase;
  /** The action that is running. Every action except the ones in {@link ALWAYS_ALLOWED_WHILE_BUSY} is refused with `busy` meanwhile. Never `checkSepolia`: it runs next to the others. */
  readonly busy: ActionName | null;
  /** Problem of the last action or background check. Cleared when the next action starts. Show it with `SettlementErrorNotice`. */
  readonly error: SettlementErrorView | RailgunRequestErrorView | null;
  readonly runtime: RuntimeState;
  /** Shown in setup and as the header of the view. Always at least the RAILGUN entry after `checking`. */
  readonly providers: readonly ProviderSelectionEntry[];
  readonly assets: readonly AssetView[];
  readonly publicWallet: PublicWalletSnapshot;
  /** Null while locked, before the first confirmation of the words, and in a recovery phase while the runtime has no wallet. */
  readonly wallet: ShieldedWalletSnapshot | null;
  /** Set in `compose`, `quoting`, `review` and `authorizing`. */
  readonly compose: ComposeSnapshot | null;
  /** Set while a payment from a request is composed, reviewed or sent. */
  readonly payRequest: PayRequestSnapshot | null;
  /** Set in `review` and `authorizing`. */
  readonly review: ReviewSnapshot | null;
  /** Set in `authorizing` (after `prepare`) and `restoring`. */
  readonly progress: ProgressView | null;
  /** The payment that `wallet`, `not-sent`, `submitted`, `reconciling`, `result` and `abandon-review` are about. */
  readonly payment: PaymentSnapshot | null;
  /** Set in `abandon-review` only. */
  readonly abandon: AbandonReviewView | null;
  /** All payments that are not released, newest first. */
  readonly activity: readonly PaymentSnapshot[];
  /** Null while locked. Also set in `needs-recovery`, `restoring` and the two recovery reviews. */
  readonly recovery: RecoverySnapshot | null;
  readonly sepolia: SepoliaSnapshot;
  /** In `unsupported` and `unavailable`: a RAILGUN wallet is in this browser all the same. False in every other phase, and when the storage cannot be read. */
  readonly stored: boolean;
}

// ---------------------------------------------------------------- actions

export type Refusal =
  /** `not-allowed`: wrong phase, nothing changed. `stale`: the digest or consent is not the one on screen. `locked`: a lock came first. */
  | { readonly ok: false; readonly why: 'not-allowed' | 'busy' | 'stale' | 'cancelled' | 'locked' | 'disposed' }
  | { readonly ok: false; readonly why: 'input'; readonly code: InputProblem }
  | { readonly ok: false; readonly why: 'vault'; readonly code: VaultError }
  /** The same view is in `snapshot.error`. */
  | { readonly ok: false; readonly why: 'error'; readonly view: SettlementErrorView | RailgunRequestErrorView };
export type ActionResult<T = null> = { readonly ok: true; readonly value: T } | Refusal;

/** `words`: exactly as typed. The controller trims, lowercases and splits on white space. */
export type RestoreInput =
  /** New vault from the words alone. The payment record is lost, so `loss-review` follows. */
  | { readonly kind: 'words'; readonly words: string; readonly passphrase: string }
  /** New vault from the words and a backup file. The file has its own passphrase. A `wrong-passphrase` result means the file. */
  | { readonly kind: 'file'; readonly words: string; readonly passphrase: string; readonly file: { readonly text: string; readonly passphrase: string } }
  /** The vault that is open now. */
  | { readonly kind: 'again'; readonly words: string };

/** `text` null: use the invoice that is open in the app. */
export interface InvoiceInput { readonly text: string | null; readonly passphrase: string | null }

export interface MadeRequest { readonly text: string; readonly expiresAt: number; readonly asset: AssetView; readonly amountText: string; readonly disclosure: DisclosureText }
export interface BackupDownload { readonly fileName: string; readonly text: string; readonly sequence: number }

/**
 * One object per mounted view. Every method can be passed around without `this`.
 *
 * An action never rejects and never throws. In a phase that {@link ACTION_PHASES} does not list it returns `not-allowed` and
 * changes nothing. Its promise settles when the phase it leads to is reached; what comes after that arrives by snapshots.
 * A lock settles every running action with `locked`.
 */
export interface RailgunController {
  readonly getSnapshot: () => ViewSnapshot;
  /** Called after each new snapshot, never inside an action call. @returns unsubscribe. */
  readonly subscribe: (listener: () => void) => () => void;
  /** Locks, stops the runtime, removes the frame and frees the tab lock. Await it before a new controller is made (React StrictMode). */
  readonly dispose: () => Promise<void>;

  /**
   * Synchronous and allowed in every phase. Phases with an open vault go to `locked`; the others stay. Drops every secret before it returns.
   * A payment that the wallet already has cannot be called back: it is found again after the next unlock.
   * A payment that was still being proved is in the activity list after the next unlock: `openPayment` leads to `result` with
   * `not-submitted`, and `openAbandon` closes it.
   */
  readonly lock: () => void;
  /** Runs the start checks again. */
  readonly recheck: () => Promise<ActionResult>;

  /** Makes the vault and the wallet, then `seed-show`. On failure `no-vault` with the error, or `locked` when a vault is left. */
  readonly createWallet: (passphrase: string) => Promise<ActionResult>;
  /** Leads to `ready`, `seed-confirm` (first confirmation missing) or `needs-recovery`. A wrong passphrase stays in `locked`. */
  readonly unlock: (passphrase: string) => Promise<ActionResult>;

  /** Synchronous. A new array of 12 words in `seed-show`, null in any other phase. The one way to the words. */
  readonly revealSeed: () => readonly string[] | null;
  /** "I wrote them down": `seed-show` to `seed-confirm`. */
  readonly seedWritten: () => ActionResult;
  /** Back to `seed-show`. Refused with `not-allowed` when `canShowAgain` is false. */
  readonly showSeedAgain: () => ActionResult;
  /** All 12 words. Wrong words: `words-wrong` and one attempt less; the last one locks. Malformed text costs no attempt. */
  readonly confirmSeed: (words: string) => Promise<ActionResult>;
  /** The confirmation is too old: `ready` to `seed-confirm` with purpose `recheck`. */
  readonly recheckBackup: () => ActionResult;

  /**
   * `words` and `file` only in `no-vault`, `again` only with an open vault; the other way round is `not-allowed`.
   * Leads to `restoring`, then `ready`, `loss-review` or `needs-recovery`. When the words or the file are wrong, nothing is left of a new
   * vault: `no-vault` again. `words-wrong` also means that the words belong to another wallet than the file or the open vault.
   */
  readonly restore: (input: RestoreInput) => Promise<ActionResult>;
  /** Second restore with the consent of `recovery.loss.review`. `stale` when the review does not allow it (any more). */
  readonly acceptLoss: (input: { readonly words: string; readonly consent: JournalLossConsent }) => Promise<ActionResult>;
  /**
   * For an item of the restore report with `acknowledgedExit: 'possibly-paid'`. The review can still say no: a payment that has its record
   * on this device is stopped from the activity list. `not-allowed` while the loss review is `switched-off`.
   */
  readonly openPossiblyPaid: (intentDigest: string) => ActionResult;
  /**
   * Restores again with this acknowledgement. `words` is null exactly when the review says `needsLossAcceptance`: then the answer is
   * kept for this unlock, the phase is `loss-review`, and `acceptLoss` sends both.
   */
  readonly confirmPossiblyPaid: (input: { readonly words: string | null; readonly consent: PossiblyPaidConsent }) => Promise<ActionResult>;
  /** To `ready` without finishing: balances are visible, every operation is blocked. In `needs-recovery` only for `unresolved`. */
  readonly continueViewOnly: () => ActionResult;
  /** A record with action `repair`. Reads the chain and rewrites the record. */
  readonly repairRecord: (intentDigest: string) => Promise<ActionResult>;
  /** A record with action `cancel`: it never left this device. */
  readonly cancelRecord: (intentDigest: string) => Promise<ActionResult>;
  /** The new passphrase protects the file only. The seed words are not in the file. */
  readonly exportBackup: (passphrase: string) => Promise<ActionResult<BackupDownload>>;
  /**
   * Deletes the RAILGUN wallet of this browser: runtime store, vault, payment record. Leads to `wiping`, then `no-vault` or
   * `wipe-failed`. When a start check had stopped the view, the start checks run again after it, so a closed gate stays closed.
   * The panel asks first and says that funds can be reached only with the words.
   */
  readonly wipeAll: (consent: { readonly understood: true }) => Promise<ActionResult>;

  readonly findWallets: () => Promise<ActionResult>;
  /** In `review` a new or lost account runs the quote again: the review gets another digest, so every tick is cleared. */
  readonly connectPayer: (walletId: string) => Promise<ActionResult>;
  /** Also while `connectPayer` runs: then it ends the wait for the wallet, and `connectPayer` answers `cancelled`. */
  readonly disconnectPayer: () => ActionResult;
  readonly refreshBalances: () => Promise<ActionResult>;

  /** Synchronous and pure: errors while typing. Null outside `compose`. */
  readonly checkInput: (input: ComposeInput) => ComposeCheck | null;
  /** `operation-blocked` when `wallet.blocks[op]` is not null. */
  readonly startCompose: (op: ComposeOperation) => ActionResult;
  /** Payer side: opens the invoice and the request, matches them, then `compose` with fixed values. */
  readonly openRequest: (input: { readonly requestText: string; readonly invoice: InvoiceInput }) => Promise<ActionResult>;
  /** Payee side: signs a request for an own invoice. No phase change. Show `disclosure` before the text can be copied or saved. */
  readonly makeRequest: (input: InvoiceInput) => Promise<ActionResult<MadeRequest>>;
  /** `compose` to `quoting` to `review`. Null for a payment from a request. `fields-invalid` fills `compose.check`. */
  readonly quote: (input: ComposeInput | null) => Promise<ActionResult>;
  /**
   * Continue of the review. `intentDigest` and `consent` come from `review.authorization`. The controller passes the contacts of that
   * review as acknowledged. Changed terms: `compose` with an error. A repeat: `review` with `repeat: true`. Then the wallet opens by itself.
   */
  readonly authorize: (input: { readonly intentDigest: string; readonly consent: AuthorizationConsent }) => Promise<ActionResult>;
  /** Stops a quote or proof (to `compose`) or a restore (to `needs-recovery`). Waits for the runtime to restart. */
  readonly cancelWork: () => Promise<ActionResult>;
  /** Same transaction again after the wallet refused it, only while `payment.canRetrySend`. Checks the chain first. `understood`: the first request may still be open in the wallet. */
  readonly retrySend: (consent: { readonly understood: true }) => Promise<ActionResult>;
  /** From the activity list: `submitted` or `result` for this payment. */
  readonly openPayment: (intentDigest: string) => ActionResult;
  /**
   * Checks the chain now, through `reconciling`. The flow also checks every 15 s in `submitted` while the page is visible. That check keeps
   * the phase and only replaces `payment`, so the focus does not move; a final result leads to `result`.
   */
  readonly reconcile: () => Promise<ActionResult>;
  /** "Stop waiting": opens `abandon-review` for `snapshot.payment`, with the reasons when it is not possible. */
  readonly openAbandon: () => ActionResult;
  readonly confirmAbandon: (input: { readonly intentDigest: string; readonly consent: AbandonConsent }) => Promise<ActionResult>;
  /**
   * One step back without a decision: `compose`, `submitted`, `result`, `not-sent` and `seed-confirm` (`recheck` only) to `ready`;
   * `review` to `compose`; `abandon-review` and `possibly-paid-review` to where they were opened; `failed` to `locked`.
   */
  readonly back: () => ActionResult;
  /** Asks the configured Sepolia RPC. Say on the button that this RPC provider sees the request. No phase change. Starts only while no other action runs, and then holds up none. */
  readonly checkSepolia: () => Promise<ActionResult>;
}

export type ActionName = Exclude<keyof RailgunController, 'getSnapshot' | 'subscribe' | 'dispose' | 'lock' | 'revealSeed' | 'checkInput'>;

const OPEN_FOR_WALLET = Object.freeze(['ready', 'compose', 'review', 'not-sent'] as const);
const EVERY_PHASE = Object.freeze([
  'checking', 'unsupported', 'unavailable', 'elsewhere', 'no-vault', 'locked', 'unlocking', 'seed-show', 'seed-confirm', 'needs-recovery',
  'restoring', 'loss-review', 'possibly-paid-review', 'ready', 'compose', 'quoting', 'review', 'authorizing', 'wallet', 'not-sent', 'submitted',
  'reconciling', 'result', 'abandon-review', 'wiping', 'wipe-failed', 'failed',
] as const);
export const PHASE_KEYS: readonly PhaseKey[] = EVERY_PHASE;

/** Phases in which an action does something. The flow guards with this table, and the panels may use it to hide a button. */
export const ACTION_PHASES: Readonly<Record<ActionName, readonly PhaseKey[]>> = Object.freeze({
  recheck: Object.freeze(['unsupported', 'unavailable', 'elsewhere'] as const),
  createWallet: Object.freeze(['no-vault'] as const),
  unlock: Object.freeze(['locked'] as const),
  seedWritten: Object.freeze(['seed-show'] as const),
  showSeedAgain: Object.freeze(['seed-confirm'] as const),
  confirmSeed: Object.freeze(['seed-confirm'] as const),
  recheckBackup: Object.freeze(['ready'] as const),
  restore: Object.freeze(['no-vault', 'needs-recovery', 'loss-review', 'ready'] as const),
  acceptLoss: Object.freeze(['loss-review'] as const),
  openPossiblyPaid: Object.freeze(['needs-recovery', 'loss-review'] as const),
  confirmPossiblyPaid: Object.freeze(['possibly-paid-review'] as const),
  continueViewOnly: Object.freeze(['loss-review', 'needs-recovery'] as const),
  repairRecord: Object.freeze(['ready', 'needs-recovery'] as const),
  cancelRecord: Object.freeze(['ready', 'needs-recovery'] as const),
  exportBackup: Object.freeze(['ready'] as const),
  /** In `unsupported` and `unavailable` the panel offers it only while `snapshot.stored`. */
  wipeAll: Object.freeze(['unsupported', 'unavailable', 'locked', 'seed-show', 'seed-confirm', 'needs-recovery', 'loss-review', 'ready', 'wipe-failed'] as const),
  findWallets: OPEN_FOR_WALLET,
  connectPayer: OPEN_FOR_WALLET,
  disconnectPayer: OPEN_FOR_WALLET,
  refreshBalances: Object.freeze(['ready'] as const),
  startCompose: Object.freeze(['ready'] as const),
  openRequest: Object.freeze(['ready'] as const),
  makeRequest: Object.freeze(['ready'] as const),
  quote: Object.freeze(['compose'] as const),
  authorize: Object.freeze(['review'] as const),
  cancelWork: Object.freeze(['quoting', 'authorizing', 'restoring'] as const),
  retrySend: Object.freeze(['not-sent', 'submitted'] as const),
  openPayment: Object.freeze(['ready'] as const),
  reconcile: Object.freeze(['not-sent', 'submitted', 'result'] as const),
  openAbandon: Object.freeze(['not-sent', 'submitted', 'result'] as const),
  confirmAbandon: Object.freeze(['abandon-review'] as const),
  back: Object.freeze(['compose', 'review', 'submitted', 'result', 'not-sent', 'seed-confirm', 'abandon-review', 'possibly-paid-review', 'failed'] as const),
  checkSepolia: EVERY_PHASE,
});

/** The one action that runs next to any other one. `disconnectPayer` does so next to `connectPayer` only. `lock`, `dispose`, `revealSeed` and `checkInput` are never refused as busy. */
export const ALWAYS_ALLOWED_WHILE_BUSY: readonly ActionName[] = Object.freeze(['cancelWork'] as const);

// ---------------------------------------------------------------- what the flow needs from outside

/** `RpcClient` of the app fits. */
export interface JsonRpc { readonly request: (method: string, params: readonly unknown[], signal?: AbortSignal) => Promise<unknown> }

/** Same-origin file reader for the two local files. The flow checks the host, the size, the hash and the schema. */
export interface HostDeps {
  /** `location.hostname`. Only `localhost`, `127.0.0.1` and `[::1]` read the local config; other hosts make no request. */
  readonly hostname: string;
  readonly fetch: (path: string, init: { readonly signal: AbortSignal; readonly redirect: 'error'; readonly credentials: 'omit' }) => Promise<Response>;
  /** `VITE_GHOSTPAY_RAILGUN_RUNTIME_SHA256`, read by its literal name. */
  readonly runtimePin: string | undefined;
  /**
   * What the app page needs, and whether WebAssembly and workers exist at all. Not `probeRuntimeSupport`: the policy of the app page forbids
   * to compile WebAssembly and to start a worker from a blob. The runtime frame may do both and checks that at each start.
   */
  readonly probe: () => Promise<RuntimeSupportView>;
}

export interface RuntimeDeps {
  /** Makes the hidden frame in `document.body` and its worker. The panels render no frame. */
  readonly start: () => Promise<RuntimeInstance>;
  readonly createClient: (o: RuntimeClientOptions) => RuntimeClient;
  /** JSON-RPC of the local chain, at the `rpcPath` of the config. */
  readonly localRpc: (rpcPath: '/rpc') => JsonRpc;
}

/** The functions of `./storage`, unchanged. */
export interface StorageDeps {
  readonly withTabLock: typeof withRailgunTabLock;
  readonly vaultExists: typeof vaultExists;
  readonly createVault: typeof createVault;
  readonly openVault: typeof openVault;
  readonly deleteAll: typeof deleteAllRailgunData;
  readonly exportBackup: typeof exportRailgunBackup;
  readonly importBackup: typeof importRailgunBackup;
}

/** The wallet functions of the app, unchanged. No other path to a wallet is allowed. */
export interface WalletDeps {
  readonly discover: () => Promise<readonly WalletInfo[]>;
  readonly connect: typeof connectWallet;
  readonly observe: typeof observeConnectedWallet;
  readonly send: typeof sendViaWallet;
  readonly pollReceipt: typeof pollReceipt;
  /** From `useWalletDisclosure()`. Passed to `connect`, which puts it on the session. */
  readonly disclosure: WalletDisclosureGate;
  readonly attemptKey: typeof walletAttemptKey;
  readonly readAttempts: typeof readAttempts;
  /** Only in `retrySend`, only for the exact key of the refused step. */
  readonly clearAttempt: typeof clearAttemptLocked;
}

export type OpenedInvoice =
  | { readonly status: 'ok'; readonly facts: InvoiceFacts; readonly trust: 'pinned' | 'valid-not-pinned' | 'invalid' }
  /** `unavailable`: the crypto of the browser could not finish, so nothing is known about the invoice or the passphrase. */
  | { readonly status: 'missing' | 'invalid' | 'needs-passphrase' | 'wrong-passphrase' | 'unavailable' };
export interface InvoiceDeps {
  /** `text` null: `useApp().fragment`. Uses `extractFragment`, `openFragment`, `invoiceDigest` and `trustView` with the current pins. */
  readonly open: (text: string | null, passphrase: string | null) => Promise<OpenedInvoice>;
}

export interface SellerDeps {
  /** Compressed signer key (66 hex) of the app session, or null without an open session. */
  readonly signer: () => string | null;
  /** `withSigningKey((key) => signRailgunRequest(body, key))`. The key is read before the first await and wiped by the session. */
  readonly sign: (body: Omit<RailgunRequestBody, 'v' | 'signer'>) => Promise<SignedRailgunRequest>;
}

export interface ClockDeps {
  /** Unix seconds. */
  readonly now: () => number;
  /** @returns cancel. */
  readonly after: (ms: number, run: () => void) => () => void;
  readonly visible: () => boolean;
  /** Fires when the page becomes visible or hidden. @returns unsubscribe. */
  readonly onVisibility: (listener: () => void) => () => void;
}

export interface FlowPolicy {
  /** Owner decision OD-18. `useRailgun` passes the literal false until it is decided; tests may pass true. */
  readonly allowAcceptedJournalLoss: boolean;
}

/**
 * Everything the flow takes from outside. `useRailgun` builds it from the app contexts; tests build it from fakes. Functions that
 * read app state (`invoice.open`, `seller.signer`, `sepoliaRpc`) read the current value on each call, so that a new render needs no new controller.
 */
export interface RailgunControllerDeps {
  readonly host: HostDeps;
  readonly runtime: RuntimeDeps;
  readonly storage: StorageDeps;
  readonly wallet: WalletDeps;
  readonly invoice: InvoiceDeps;
  readonly seller: SellerDeps;
  /** `useApp().getRpc(11155111)`. */
  readonly sepoliaRpc: () => Promise<JsonRpc | undefined>;
  readonly clock: ClockDeps;
  readonly policy: FlowPolicy;
}

/** `flow/session.ts` exports `createRailgunController` with this type. */
export type CreateRailgunController = (deps: RailgunControllerDeps) => RailgunController;
/** `flow/useRailgun.ts` exports `useRailgun` with this type. Null until the effect has made the controller. */
export type UseRailgun = () => RailgunController | null;
