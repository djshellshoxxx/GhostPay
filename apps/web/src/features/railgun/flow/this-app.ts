import type { RecoveryRequirement } from '@ghostpay/settlement-provider';
import { RAILGUN_DISCLOSURE_TEXT, RAILGUN_RECOVERY_REQUIREMENTS, RAILGUN_REQUIREMENT_IDS as ID, type AuthorizationSummary, type RestoreReportView } from '@ghostpay/settlement-railgun';

/*
 * The settlement package describes RAILGUN with any store and any key handling. Where this app does something else, the text of the
 * package would be wrong here. This file has the texts for what this app does. Everything else is shown as the package says it.
 */

const WHO = 'Whoever has this device and your passphrase, or malware on this device while the wallet is open';
const KEPT = 'These items are encrypted with your passphrase. Whoever copies the storage of this browser needs the passphrase to open them, so a short or reused passphrase protects little. '
  + 'Not encrypted are the number, the size and the time of the records, and the list of wallet requests that GhostPay keeps for every payment: it holds your public address and the transaction hash.';
const KEPT_TICK = 'I understand that the items listed under "Kept on this device" are encrypted with my passphrase, and that my public address and the transaction hashes in this browser are not.';
const STORE = 'The store of the RAILGUN engine on this device is encrypted with a key that comes from your passphrase.';

/**
 * - The engine makes its shield key at random, so the wallet is never asked for a signature (ASMV-F4).
 * - The stores are encrypted (V3-ASM-F3). A summary that cannot be reviewed has nothing to change.
 */
export function reviewForThisApp(s: AuthorizationSummary): AuthorizationSummary {
  if (s.blockedReason !== null) return s;
  return {
    ...s, signs: s.signs.filter((x) => x.kind !== 'signature'), atRest: s.atRest.map((x) => ({ ...x, partyText: WHO })), atRestNote: KEPT,
    assumptions: s.assumptions.map((x) => (x === RAILGUN_DISCLOSURE_TEXT.atRest ? STORE : x)), acknowledgements: s.acknowledgements.map((x) => (x.id === 'device-storage' ? { ...x, text: KEPT_TICK } : x)),
  };
}

const KNOWN = 'The record of earlier payments on this device was lost or replaced. The payments that are still known are in this report or in the list "Payments" of the open wallet. Later ones may be missing, and one of them may still go through.';
const VIEW_ONLY_NEXT = 'Do not make a recent payment again before you have checked with the recipient. This version sends no payment from this wallet.';
/**
 * Where a loss cannot be accepted, the report must not send the user to that step (W4-PEOPLE-01). `listed`: whether the list of payments has
 * any. The report itself names only the open ones, so a good file with settled payments leaves it empty (V4-FIXAPP-1).
 */
export function reportForThisApp(r: RestoreReportView, { viewOnly, listed }: { readonly viewOnly: boolean; readonly listed: boolean }): RestoreReportView {
  return !viewOnly || r.journal !== 'lost' ? r : { ...r, journalWarning: listed || r.items.length > 0 ? KNOWN : r.journalWarning, journalNextAction: VIEW_ONLY_NEXT };
}

const RECOVERY_TEXT: Readonly<Record<string, string>> = {
  [ID.seed]: 'The 12 recovery words, typed in once to check them. They bring back the address and the balances of this wallet.',
  [ID.inventory]: 'The list of what a restore has to find: the wallet, its first block and its payments. It is encrypted on this device and part of the backup file.',
  [ID.journal]: 'The record of every payment that was sent. It is encrypted on this device and part of the backup file. Without it nobody can tell which payments were already made.',
  [ID.creationBlocks]: 'The block at which the scan of this wallet starts. Without it a scan starts at the first block of the RAILGUN contract and takes longer.',
  [ID.utxoTree]: 'All commitments of the RAILGUN contract, read from the chain again.',
  [ID.notes]: 'Your notes and balances, found with the keys of this wallet in the commitments.',
  [ID.nullifiers]: 'Which of your notes are spent and which of your payments landed, read from the chain.',
  [ID.txidTree]: 'The list of RAILGUN transaction ids from an outside service. This version does not use it, and the local test chain does not need it.',
  [ID.poi]: 'Proof-of-innocence status of your notes from an outside service. This version does not use it, and the local test chain does not need it.',
};
/** What a recovery needs in this app (V3-ASM-F5). The key of the engine store is left out: it comes from the passphrase, and nobody can see or keep it. */
export const RECOVERY_ITEMS: readonly RecoveryRequirement[] = Object.freeze(RAILGUN_RECOVERY_REQUIREMENTS.filter((r) => r.id !== ID.engineKey).map((r) => Object.freeze({ ...r, description: RECOVERY_TEXT[r.id] ?? r.description })));
