/**
 * Status view-models: proof progress, sync progress, eligibility, transaction state, recovery checklist and
 * unsupported-runtime explanations. Pure data, no DOM. Re-exported by ./ui-model.ts.
 */
import {
  SETTLEMENT_STATES,
  authorizes,
  checkRecoveryInventory,
  classifyInterruption,
  classifyRecord,
  detectRuntimeAsync,
  explainMissing,
  isTerminal,
  lifecycleInvariantViolation,
  type EligibilityRequirement,
  type EligibilityResult,
  type EligibilityStatus,
  type ExternalParty,
  type InterruptionClass,
  type RecoveryInventory,
  type RecoveryKind,
  type RecoveryRequirement,
  type RuntimeFeature,
  type RuntimeGlobals,
  type RuntimeReport,
  type SettlementState,
} from '@ghostpay/settlement-provider';
import {
  CONFIRMED_LABEL,
  CONFIRMED_SUMMARY,
  EXTERNAL_SERVICE_TEXT,
  WATCHED_LABEL,
  WATCHED_NEXT,
  WATCHED_SUMMARY,
  clampPercent,
  disclosure,
  listText,
  orderedParties,
  say,
  sayAll,
  type DisclosureText,
  type Tone,
} from './ui-model-text.js';
import type { ProgressEvent } from './provider.js';

const freeze = Object.freeze;

// ---------------------------------------------------------------------------------------------------------------
// Determinate progress (proof generation and chain sync)

export type StepState = 'done' | 'current' | 'pending' | 'failed';

export interface ProgressView {
  /** Integer 0..100 for a determinate progress bar. */
  readonly percent: number;
  readonly label: string;
  /** For `aria-valuetext`: says what is happening, not only a number. */
  readonly valueText: string;
  readonly steps: readonly { readonly id: string; readonly label: string; readonly state: StepState }[];
  readonly detail: string;
  /** True when part of the percentage comes from a timer or estimate rather than measured work. */
  readonly estimated: boolean;
  readonly done: boolean;
  readonly failed: boolean;
}

export const PROOF_STAGES = Object.freeze(['load-artifacts', 'check-artifacts', 'prepare-inputs', 'generate-proof', 'check-proof', 'build-transaction'] as const);
export type ProofStage = (typeof PROOF_STAGES)[number];

const PROOF_STAGE_TEXT: Readonly<Record<ProofStage, string>> = freeze({
  'load-artifacts': 'Downloading proof files',
  'check-artifacts': 'Checking proof file fingerprints',
  'prepare-inputs': 'Preparing proof inputs from your keys on this device',
  'generate-proof': 'Generating the proof on this device',
  'check-proof': 'Checking the proof on this device',
  'build-transaction': 'Building the transaction',
});

/**
 * Presentation weights (sum 100). They are fixed shares of the bar, not time predictions. Browser measurement
 * (tools/railgun-qualification/browser/evidence/browser-perf.json, headless Chromium 158, 4 vCPU) put the 01x02
 * transfer proof at a 1.17 s median, 3.9 s under 6x CDP CPU throttling (emulation only) and 2.8 s single-threaded,
 * so `generate-proof` gets the largest share.
 */
const PROOF_WEIGHTS: Readonly<Record<ProofStage, number>> = freeze({
  'load-artifacts': 15, 'check-artifacts': 5, 'prepare-inputs': 5, 'generate-proof': 60, 'check-proof': 10, 'build-transaction': 5,
});

export interface ProofProgressInput {
  readonly stage: ProofStage | 'done' | 'failed';
  /** Progress inside the current stage, 0..100. For `generate-proof` this is the SDK callback value. */
  readonly stagePercent?: number;
  /** Stage that failed, when `stage` is `failed`. */
  readonly failedStage?: ProofStage;
}

/**
 * Determinate, stage-based proof progress. Upstream note (@railgun-community/engine 9.9.1
 * dist/prover/prover.js `setSnarkJSGroth16`): with snarkjs the SDK's progress callback is driven by a timer
 * (ProgressService 0 to 95 over 1500 ms), not by proving work, so the in-stage share of `generate-proof` is
 * flagged as estimated and the label says "about".
 */
export function proofProgressView(i: ProofProgressInput): ProgressView {
  const order = PROOF_STAGES as readonly string[];
  if (i.stage !== 'done' && i.stage !== 'failed' && !order.includes(i.stage)) {
    return freeze({
      percent: 0, label: say('Proof progress not known'), valueText: say('Proof progress not known'), estimated: false, done: false, failed: true,
      steps: freeze(PROOF_STAGES.map((s) => freeze({ id: s, label: say(PROOF_STAGE_TEXT[s]), state: 'pending' as const }))),
      detail: say('The app cannot tell how far the proof is. Check the transaction status before you try again.'),
    });
  }
  const failed = i.stage === 'failed';
  const done = i.stage === 'done';
  const currentIdx = done ? PROOF_STAGES.length : failed ? Math.max(0, order.indexOf(i.failedStage ?? 'load-artifacts')) : order.indexOf(i.stage);
  const inStage = clampPercent(i.stagePercent ?? 0);
  let percent = 0;
  PROOF_STAGES.forEach((s, idx) => {
    if (idx < currentIdx) percent += PROOF_WEIGHTS[s];
    else if (idx === currentIdx && !failed) percent += (PROOF_WEIGHTS[s] * inStage) / 100;
  });
  // 100 is reserved for `done`, so the bar never looks finished while work remains.
  percent = done ? 100 : Math.min(99, clampPercent(percent));
  const current = PROOF_STAGES[currentIdx];
  const estimated = !done && !failed && current === 'generate-proof';
  const steps = PROOF_STAGES.map((s, idx) => freeze({
    id: s, label: say(PROOF_STAGE_TEXT[s]),
    state: idx < currentIdx ? 'done' : idx === currentIdx ? (failed ? 'failed' : 'current') : 'pending',
  }));
  const label = done ? 'Proof ready' : failed ? `Failed while ${PROOF_STAGE_TEXT[current ?? 'load-artifacts'].toLowerCase()}` : PROOF_STAGE_TEXT[current ?? 'load-artifacts'];
  const valueText = done ? 'Proof ready, 100 percent' : `${label}, ${estimated ? 'about ' : ''}${String(percent)} percent`;
  const detail = failed
    ? 'Nothing was sent. You can try again; a new attempt starts from the beginning.'
    : estimated
      ? 'This takes about a second on a fast computer and longer on slower devices. Keep this page open.'
      : 'Keep this page open until the proof is ready. Nothing is sent before you confirm.';
  return freeze({ percent, label: say(label), valueText: say(valueText), steps: freeze(steps), detail: say(detail), estimated, done, failed });
}

/** Progress of `provider.authorize` (provider.ts `ProgressEvent`); the texts of its two phases. */
const PHASE_LABEL: Readonly<Record<ProgressEvent['phase'], string>> = freeze({
  sync: 'Updating your balance from the chain before this payment', prove: PROOF_STAGE_TEXT['generate-proof'],
});

/**
 * Plain progress of a running `authorize` call. It never reaches 100: only the returned submission means that the step is
 * done. An unknown phase or fraction shows that work goes on and nothing more.
 */
export function authorizeProgressView(e: ProgressEvent): ProgressView {
  const known = typeof e === 'object' && e !== null && typeof e.phase === 'string' && Object.hasOwn(PHASE_LABEL, e.phase);
  const label = known ? PHASE_LABEL[e.phase] : 'Working on this payment';
  const percent = known && typeof e.fraction === 'number' ? Math.min(99, clampPercent(e.fraction * 100)) : 0;
  // The engine reports proof progress from a timer (see proofProgressView).
  const estimated = known && e.phase === 'prove';
  return freeze({
    percent, label: say(label), valueText: say(`${label}, ${estimated ? 'about ' : ''}${String(percent)} percent`), steps: freeze([]),
    detail: say('Keep this page open. Nothing is sent to the chain during this step.'), estimated, done: false, failed: false,
  });
}

/** Upstream MerkletreeScanStatus (shared-models 8.2.3): Started, Updated, Complete, Incomplete; plus local states. */
export type SyncStatus = 'not-started' | 'started' | 'updated' | 'complete' | 'incomplete' | 'failed';

export interface SyncProgressInput {
  readonly status: SyncStatus;
  /** Upstream `MerkletreeScanUpdateEvent.progress`, 0..1. */
  readonly progress?: number;
  /** Where history comes from: contract event logs over the RPC, or an indexer. */
  readonly source: 'chain-events' | 'indexer';
  /**
   * R1 (RG-PRIV-01): other services a balance scan contacts besides the history source (for RAILGUN off the local
   * chain: `spendParties`, the Proof of Innocence node and the quick-sync indexer). Named in the detail text.
   */
  readonly alsoContacts?: readonly ExternalParty[];
}

const POI_SCAN_NOTE = 'After each scan the Proof of Innocence node receives the blinded commitments of your notes, with your IP address and timing.';

/** Determinate scan progress. Anything but `complete` keeps spending blocked (stale balances must not be spent). */
export function syncProgressView(i: SyncProgressInput): ProgressView & { readonly tone: Tone; readonly canSpend: boolean } {
  const raw = typeof i.progress === 'number' ? i.progress * 100 : 0;
  const complete = i.status === 'complete';
  const percent = complete ? 100 : i.status === 'not-started' ? 0 : Math.min(99, clampPercent(raw));
  const from = i.source === 'indexer' ? 'an indexer' : 'contract events read through your RPC provider';
  const TEXT: Readonly<Record<SyncStatus, readonly [string, string, Tone]>> = {
    'not-started': ['Not scanned yet', 'Your shielded balance is found by scanning the chain on this device. Start a scan to see it.', 'neutral'],
    started: ['Scanning the chain', `Reading ${from}. Your keys stay on this device; the source sees which blocks are requested.`, 'info'],
    updated: ['Scanning the chain', `Reading ${from}. Your keys stay on this device; the source sees which blocks are requested.`, 'info'],
    complete: ['Scan complete', 'Balances are up to date as of the last scanned block.', 'success'],
    incomplete: ['Scan stopped early', 'The scan did not reach the latest block. Balances may be missing; spending stays blocked until a scan completes.', 'warning'],
    failed: ['Scan failed', 'The chain could not be read. Check the RPC connection and try again. Spending stays blocked.', 'danger'],
  };
  if (!Object.hasOwn(TEXT, i.status)) {
    return freeze({
      percent: 0, label: say('Scan state not known'), valueText: say('Scan state not known'), detail: say('The scan reported a state this app version does not know. Spending stays blocked until a scan completes.'),
      tone: 'danger', canSpend: false, steps: freeze([]), estimated: false, done: false, failed: true,
    });
  }
  const [label, baseDetail, tone] = TEXT[i.status];
  const also = orderedParties([i.alsoContacts]);
  const detail = also.length === 0 ? baseDetail : [
    baseDetail,
    `The scan also contacts ${listText(also.map((p) => EXTERNAL_SERVICE_TEXT[p]))}.`,
    ...(also.includes('eligibility-service') ? [POI_SCAN_NOTE] : []),
  ].join(' ');
  return freeze({
    percent, label: say(label), valueText: say(`${label}, ${String(percent)} percent`), detail: say(detail), tone, canSpend: complete,
    steps: freeze([]), estimated: false, done: complete, failed: i.status === 'failed' || i.status === 'incomplete',
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Eligibility

/** `unknown`: the service returned a status this version does not know. */
export type EligibilityViewStatus = EligibilityStatus | 'stale' | 'not-checked' | 'unknown';

export interface EligibilityView {
  readonly status: EligibilityViewStatus;
  readonly label: string;
  readonly tone: Tone;
  /** Same answer as settlement-provider `authorizes()`; the UI must not override it. */
  readonly canSpend: boolean;
  readonly explanation: DisclosureText;
}

const ELIGIBILITY_TEXT: Readonly<Record<EligibilityViewStatus, readonly [string, Tone, string, readonly string[]]>> = freeze({
  verified: ['Eligible', 'success', 'The eligibility service reports these funds as eligible to spend.', [
    'For RAILGUN this is a Proof of Innocence (PPOI) result from the configured nodes. It is a statement by those nodes, checked again before each spend.',
  ]],
  pending: ['Waiting for eligibility', 'info', 'The eligibility check is not finished. These funds cannot be spent until it passes.', [
    // RAILGUN: POI_SHIELD_PENDING_SEC 3600 (mainnets) / POI_SHIELD_PENDING_SEC_TEST_NET 60 (shared-models 8.2.3,
    // docs/qualification/gp-railgun-01/RESEARCH.md section 9).
    'New RAILGUN shields first wait in a standby period (1 minute on test networks in the current SDK settings) during which they can only be unshielded back.',
    'Nothing is lost while waiting. Check again later.',
  ]],
  blocked: ['Not eligible', 'danger', 'The eligibility service did not approve these funds, so they cannot be spent through this provider.', [
    'If the provider offers a return to the original shielding address, that option is shown separately with its own disclosures.',
  ]],
  unavailable: ['Cannot check now', 'warning', 'The eligibility service could not be reached. Nothing will be sent until it can be checked.', [
    'This can be a network problem or the service being down. Try again later; the app never skips this check.',
  ]],
  unsupported: ['Not supported here', 'neutral', 'This provider cannot check eligibility on this network, so spending is not available here.', []],
  'not-required': ['Not required on this network', 'info', 'The provider declares that no eligibility check is needed on this network.', []],
  stale: ['Check is out of date', 'warning', 'The last eligibility result is too old or has an invalid time. Check again before spending.', []],
  unknown: ['Result not readable', 'danger', 'The eligibility check returned a status this app version does not know. Spending stays blocked.', []],
  'not-checked': ['Not checked yet', 'neutral', 'Eligibility has not been checked. It must be checked before spending.', []],
});

/**
 * @param maxAgeSeconds Freshness bound passed to `authorizes()`.
 * A `not-required` result on a chain where the provider requires a check is shown as not eligible (fail closed).
 */
export function eligibilityView(result: EligibilityResult | undefined, requirement: EligibilityRequirement, nowSeconds: number, maxAgeSeconds: number): EligibilityView {
  const canSpend = authorizes(result, requirement, nowSeconds, maxAgeSeconds);
  let status: EligibilityViewStatus;
  if (result === undefined || result === null || typeof result !== 'object') status = 'not-checked';
  else if (!authorizes({ ...result, status: 'verified' }, requirement, nowSeconds, maxAgeSeconds)) status = 'stale';
  else status = Object.hasOwn(ELIGIBILITY_TEXT, result.status) ? result.status : 'unknown';
  if (status === 'not-required' && requirement === 'required') {
    return freeze({
      status, label: say('Check required'), tone: 'danger', canSpend: false,
      explanation: disclosure('The provider requires an eligibility check on this network, but the result says it is not required. Spending stays blocked.'),
    });
  }
  const [label, tone, summary, details] = ELIGIBILITY_TEXT[status];
  return freeze({ status, label: say(label), tone, canSpend, explanation: disclosure(summary, details) });
}

// ---------------------------------------------------------------------------------------------------------------
// Transaction status

export interface TransactionStatusInput {
  readonly state: SettlementState;
  readonly confirmations?: number;
  readonly requiredConfirmations?: number;
  /** True when shown after a reload, crash or lost connection (start-up reconciliation). */
  readonly interrupted?: boolean;
  /**
   * The journal record's `everSubmitted` (R1, W6-04 / W6-13). With it the record is classified with settlement-provider
   * `classifyRecord`: an inconsistent record is shown as "check the chain first", and an intent abandoned after
   * submission as watched. When it is unknown, `abandoned` is shown as watched (fail closed: a signed copy may exist).
   */
  readonly everSubmitted?: boolean | undefined;
}

export interface TransactionStatusView {
  readonly state: SettlementState;
  readonly label: string;
  readonly tone: Tone;
  readonly terminal: boolean;
  readonly explanation: DisclosureText;
  /** One instruction for the user, or null when nothing is needed. */
  readonly nextAction: string | null;
}

const STATE_TEXT: Readonly<Record<SettlementState, readonly [string, Tone, string, string | null]>> = freeze({
  draft: ['Draft', 'neutral', 'Nothing has been prepared or sent.', null],
  quoted: ['Ready for review', 'info', 'Fees and details are ready for your review. Nothing has been sent.', 'Review the fees and details.'],
  authorized: ['Approved, not sent', 'info', 'You approved this attempt. Nothing has left this device yet.', null],
  proving: ['Generating proof', 'info', 'The proof is being generated on this device. Nothing has been sent.', 'Keep this page open.'],
  proved: ['Proof ready, not sent', 'info', 'The proof is ready. Nothing has been sent yet.', null],
  submitted: ['Sent, waiting for the chain', 'info', 'The transaction was sent and is waiting to be included in a block.', 'Do not send it again. The app checks the chain before any retry.'],
  included: ['Included in a block', 'info', 'The transaction is in a block and waiting for confirmations.', null],
  confirmed: [CONFIRMED_LABEL, 'success', CONFIRMED_SUMMARY, null],
  failed: ['Failed', 'danger', 'The attempt failed. The chain was checked, so a retry starts a new attempt.', 'You can start a new attempt.'],
  expired: ['Expired', 'warning', 'The quote or attempt expired before anything was sent.', 'Start a new attempt to get a fresh quote.'],
  abandoned: ['Cancelled', 'neutral', 'The attempt was cancelled before anything was sent.', null],
});

const INCONSISTENT_NEXT = 'Checking the chain for this transaction before anything else. Do not resend it.';

/**
 * Plain status of one attempt. Fails closed: an unknown state, a non-boolean `everSubmitted` or a record that breaks
 * the lifecycle invariant (settlement-provider `lifecycleInvariantViolation`) is shown as "Record inconsistent".
 */
export function transactionStatusView(i: TransactionStatusInput): TransactionStatusView {
  const known = SETTLEMENT_STATES.includes(i.state);
  const hasHistory = typeof i.everSubmitted === 'boolean';
  if (!known || (i.everSubmitted !== undefined && !hasHistory) || (hasHistory && lifecycleInvariantViolation({ state: i.state, everSubmitted: i.everSubmitted }) !== null)) {
    return freeze({
      state: i.state, label: say('Record inconsistent'), tone: 'danger', terminal: false,
      explanation: disclosure('The record of this attempt on this device contradicts itself, so the chain is checked before anything else.', [
        'The app never resends or retries an attempt until the chain shows what happened to it.',
      ]),
      nextAction: say(INCONSISTENT_NEXT),
    });
  }
  if (i.state === 'abandoned' && i.everSubmitted !== false) {
    return freeze({
      state: i.state, label: say(WATCHED_LABEL), tone: 'warning', terminal: false,
      explanation: disclosure(WATCHED_SUMMARY, [
        'Stopping does not cancel a transaction that was already signed. It has no deadline, so it can be included much later.',
      ]),
      nextAction: say(WATCHED_NEXT),
    });
  }
  const [label, tone, summary, next] = STATE_TEXT[i.state];
  const details: string[] = [];
  let nextAction = next;
  if (i.state === 'included' && Number.isSafeInteger(i.confirmations) && Number.isSafeInteger(i.requiredConfirmations)) {
    details.push(`${String(i.confirmations)} of ${String(i.requiredConfirmations)} confirmations.`);
  }
  if (i.interrupted === true) {
    const c: InterruptionClass = hasHistory ? classifyRecord({ state: i.state, everSubmitted: i.everSubmitted === true }) : classifyInterruption(i.state);
    if (c.action === 'reconcile-chain') {
      nextAction = INCONSISTENT_NEXT;
      details.push('The page closed after the transaction may have been sent, so the chain is checked first to avoid paying twice.');
    } else if (c.action === 'resume-or-abandon') {
      nextAction = 'Resume or cancel this attempt. Nothing was sent.';
    } else if (c.action === 'discard') {
      nextAction = 'This draft was not approved and can be discarded.';
    }
  }
  return freeze({
    state: i.state, label: say(label), tone, terminal: isTerminal(i.state), explanation: disclosure(summary, details),
    nextAction: nextAction === null ? null : say(nextAction),
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Recovery checklist

export interface RecoveryChecklistItem {
  readonly id: string;
  readonly title: string;
  readonly kindText: string;
  readonly statusText: string;
  readonly mandatory: boolean;
  readonly needsNetwork: boolean;
  readonly done: boolean;
}

export interface RecoveryChecklistView {
  readonly canSpend: boolean;
  readonly summary: string;
  readonly items: readonly RecoveryChecklistItem[];
  /** Set when the provider's requirements or the inventory are malformed; spending is then blocked. */
  readonly error: string | null;
  /**
   * R1 (W6-04): payments abandoned after submission that the spend gate still watches (RAILGUN
   * `SpendSafeguardResult.watchedIntents`), or null when there are none or the list is not given.
   */
  readonly watchedText: string | null;
}

export interface RecoveryChecklistOptions {
  /** Digests of intents abandoned after submission that stay watched (spend-gate result `watchedIntents`). */
  readonly watchedIntents?: readonly string[];
}

function watchedText(list: unknown): string | null {
  if (!Array.isArray(list) || list.length === 0) return null;
  const n = list.length;
  const head = n === 1 ? '1 payment you stopped waiting for is' : `${String(n)} payments you stopped waiting for are`;
  return say(`${head} still being checked on the chain. A signed copy may still be included later.`);
}

const RECOVERY_KIND_TEXT: Readonly<Record<RecoveryKind, string>> = freeze({
  'secret-material': 'Secret you keep offline',
  'local-record': 'Record kept on this device',
  'chain-state': 'Rebuilt from the chain',
  'external-service': 'Comes from an outside service',
});
const INVENTORY_TEXT: Readonly<Record<string, string>> = freeze({ verified: 'Checked', 'present-unverified': 'Present, not checked yet', missing: 'Missing' });

/** Spending stays blocked until every required item is checked (settlement-provider `checkRecoveryInventory`). */
export function recoveryChecklistView(reqs: readonly RecoveryRequirement[], inventory: RecoveryInventory, opts: RecoveryChecklistOptions = {}): RecoveryChecklistView {
  const watched = watchedText(typeof opts === 'object' && opts !== null ? opts.watchedIntents : undefined);
  let check: ReturnType<typeof checkRecoveryInventory>;
  try {
    check = checkRecoveryInventory(reqs, inventory);
  } catch {
    return freeze({
      canSpend: false, summary: say('The recovery checklist could not be read, so spending is blocked.'), items: freeze([]), error: say('Malformed recovery requirements or inventory.'),
      watchedText: watched,
    });
  }
  const status = (id: string): string => (Object.hasOwn(inventory, id) ? (inventory[id] ?? 'missing') : 'missing');
  const items = reqs.map((r) => freeze({
    id: r.id, title: say(r.description), kindText: say(RECOVERY_KIND_TEXT[r.kind]), statusText: say(INVENTORY_TEXT[status(r.id)] ?? 'Missing'),
    mandatory: r.mandatory, needsNetwork: check.needsNetwork.includes(r.id), done: status(r.id) === 'verified',
  }));
  const required = items.filter((x) => x.mandatory);
  const doneCount = required.filter((x) => x.done).length;
  const summary = check.complete
    ? `All ${String(required.length)} required recovery items are checked.`
    : `${String(doneCount)} of ${String(required.length)} required recovery items are checked. Spending stays blocked until all are checked.`;
  return freeze({ canSpend: check.complete, summary: say(summary), items: freeze(items), error: null, watchedText: watched });
}

// ---------------------------------------------------------------------------------------------------------------
// Unsupported runtime

/**
 * `hint`: from synchronous `detectRuntime` (cannot see a Content-Security-Policy that blocks WebAssembly compilation or
 * blob: workers, W5). `active`: from `detectRuntimeAsync` with the blob: worker probe ({@link probeRuntimeSupport}), run in
 * the page that runs the prover.
 */
export type RuntimeProbe = 'hint' | 'active';

export interface RuntimeSupportView {
  readonly supported: boolean;
  readonly probe: RuntimeProbe;
  readonly summary: string;
  readonly missing: readonly { readonly feature: RuntimeFeature; readonly text: string }[];
  readonly details: readonly string[];
}

export interface RuntimeSupportOptions {
  /**
   * How `report` was produced. Default `hint` (fail closed: proving features are then "not tested yet").
   * REG-INFO-2: a display hint. The view believes what the caller says here. Pass `active` only for a report from
   * `detectRuntimeAsync` in the page that runs the prover ({@link probeRuntimeSupport} does it), and never use the view as permission to prove or spend.
   */
  readonly probe?: RuntimeProbe;
}

/**
 * Tor Browser facts, checked 2026-12-16 (Tor Browser itself was NOT run in this qualification):
 * - Tor Project support page "Security settings" (https://support.torproject.org/security-settings/, formerly
 *   tb-manual.torproject.org/security-settings/): Safer disables JavaScript on non-HTTPS sites; Safest disables
 *   JavaScript by default on all sites. That page does not mention WebAssembly.
 * - Tor Project source change "BB 44242: Hand over Security Level's WebAssembly controls to NoScript" (tor-commits,
 *   2025-10-15, branch base-browser-128.14.0esr-14.5-1; tor-browser#44234/#44242): before it, the pref
 *   `javascript.options.wasm` was false at Safer and Safest; after it, the comment states NoScript disables
 *   WebAssembly at Safer and Safest. Which shipped release has which mechanism is [UNVERIFIED]; the observable
 *   result (no WebAssembly at Safer and Safest) is consistent across both and was not tested here.
 */
const TOR_NOTES: readonly string[] = freeze([
  'Tor Browser at the Safer or Safest security level turns WebAssembly off, according to Tor Project source code; at Safest JavaScript is off by default too. This was not tested in Tor Browser itself.',
  'Switching Tor Browser to Standard re-enables these features but weakens its protection against malicious sites. Only do that if you understand the trade-off.',
  'Using Tor hides your IP address from services. It does not change what is public on the chain.',
]);

const WASM_DETAIL = 'Proofs are generated on this device with WebAssembly. Without it, shielded transfers and unshields cannot be prepared here. Shielding from a public wallet does not need a proof.';
const CSP_WASM_DETAIL = "If the page is served with a Content-Security-Policy, that policy must allow 'wasm-unsafe-eval' for WebAssembly to compile.";
const CSP_WORKER_DETAIL = 'Proof generation runs in a worker started from a blob: URL. A Content-Security-Policy whose worker-src does not allow blob: blocks it.';
const IDB_DETAIL = 'Browser storage (IndexedDB) is blocked, for example by browser settings. Without it, an interrupted attempt cannot be recovered after a reload.';
/** Features a synchronous check can report present although a Content-Security-Policy blocks them (W5). */
const PROBE_ONLY: readonly RuntimeFeature[] = freeze(['webassembly', 'web-worker']);

const malformedRuntime = (probe: RuntimeProbe, summary: string): RuntimeSupportView =>
  freeze({ supported: false, probe, summary: say(summary), missing: freeze([]), details: freeze([]) });

/**
 * Plain explanation of missing browser features, with Tor Browser and Content-Security-Policy guidance when WebAssembly
 * or workers are missing. R1 (W5): a `hint` report never makes a provider that needs WebAssembly or workers
 * supported; only an `active` report ({@link probeRuntimeSupport}) can.
 * REG-INFO-2: for display only. A wrong `probe` shows a wrong text; it opens nothing, because `authorize` runs its own
 * activation and recovery checks and the proof checker its own self-test.
 */
export function runtimeSupportView(required: readonly RuntimeFeature[], report: RuntimeReport, opts: RuntimeSupportOptions = {}): RuntimeSupportView {
  const probe: RuntimeProbe = typeof opts === 'object' && opts !== null && opts.probe === 'active' ? 'active' : 'hint';
  let missingText: readonly string[];
  try {
    missingText = explainMissing(required, report);
  } catch {
    return malformedRuntime(probe, 'The browser feature check returned malformed data, so this feature stays off.');
  }
  const missingFeatures = required.filter((f) => report[f] !== true);
  const missing = missingFeatures.map((feature, idx) => freeze({ feature, text: say(missingText[idx] ?? feature) }));
  const wasm = missingFeatures.includes('webassembly');
  const details = [
    ...(wasm ? [WASM_DETAIL, ...TOR_NOTES, CSP_WASM_DETAIL] : []),
    ...(missingFeatures.includes('web-worker') ? [CSP_WORKER_DETAIL] : []),
    ...(missingFeatures.includes('indexeddb') ? [IDB_DETAIL] : []),
  ];
  if (missing.length > 0) {
    return freeze({ supported: false, probe, summary: say('This browser cannot run this provider.'), missing: freeze(missing), details: sayAll(details) });
  }
  if (probe === 'hint' && required.some((f) => PROBE_ONLY.includes(f))) {
    return freeze({
      supported: false, probe, missing: freeze([]),
      summary: say('This browser appears to have the features this provider needs, but they have not been tested yet. Proving stays off until the active check passes.'),
      details: sayAll([
        'A quick check cannot see a Content-Security-Policy that blocks WebAssembly or blob: workers.',
        'The active check compiles an empty WebAssembly module and starts one short-lived worker. Nothing is downloaded.',
      ]),
    });
  }
  return freeze({ supported: true, probe, summary: say('This browser has the features this provider needs.'), missing: freeze([]), details: freeze([]) });
}

export interface RuntimeProbeInput {
  /** Globals to probe; production passes nothing (uses `globalThis`). Tests pass a settlement-provider `RUNTIME_PROFILES` entry. */
  readonly globals?: RuntimeGlobals;
  /** Timeout per active probe, 1..60000 ms (settlement-provider default 3000). */
  readonly timeoutMs?: number;
}

/**
 * R1 (W5): runs settlement-provider `detectRuntimeAsync` with the blob: worker probe and returns an `active` view.
 * Side effects: one empty WebAssembly instance and one short-lived blob: worker; nothing is fetched. Never rejects:
 * bad options or a failed probe give an unsupported view (fail closed).
 * W4-COMPLETE-08: it tests the page it runs in. Call it in the frame that runs the prover. An app page whose policy forbids
 * WebAssembly and blob: workers always gets `unsupported`, also when the prover works in a frame with its own policy.
 */
export async function probeRuntimeSupport(required: readonly RuntimeFeature[], opts: RuntimeProbeInput = {}): Promise<RuntimeSupportView> {
  let report: RuntimeReport;
  try {
    report = await detectRuntimeAsync(opts.globals ?? globalThis, { blobWorker: true, ...(opts.timeoutMs === undefined ? {} : { timeoutMs: opts.timeoutMs }) });
  } catch {
    return malformedRuntime('active', 'The browser feature check could not run, so this feature stays off.');
  }
  return runtimeSupportView(required, report, { probe: 'active' });
}
