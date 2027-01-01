/**
 * Shared plain-language text for the RAILGUN settlement view-models (ui-model.ts, ui-model-status.ts).
 *
 * Wording rules (docs/user/privacy-limits.md, .claude/skills/ghostpay-security-invariants): no anonymity,
 * untraceability or unlinkability claims, no "private" as a promise, no "audited", "deployed" or "mainnet-ready".
 * Every string a view-model returns goes through {@link say}, which applies the settlement-provider wording check.
 * Text is English; callers localise.
 */
import {
  EXTERNAL_PARTIES,
  assertNoForbiddenClaims,
  type DataItem,
  type ExternalParty,
  type LocalObserver,
  type Observer,
  type Operation,
  type ProviderFamily,
  type ProviderMaturity,
  type SubmissionMode,
} from '@ghostpay/settlement-provider';

/** Short summary first, details on request (progressive disclosure). */
export interface DisclosureText {
  readonly summary: string;
  readonly details: readonly string[];
}

/** Visual weight only. Components must also show the text: colour is never the only signal. */
export type Tone = 'neutral' | 'info' | 'success' | 'warning' | 'danger';

/**
 * Wording gate for every returned string (settlement-provider `assertNoForbiddenClaims`, 1..500 characters).
 * @throws SettlementError INVALID_INPUT when the text is empty, too long or makes a forbidden claim.
 */
export const say = (text: string): string => assertNoForbiddenClaims(text);

export const sayAll = (texts: readonly string[]): readonly string[] => Object.freeze(texts.map(say));

export const disclosure = (summary: string, details: readonly string[] = []): DisclosureText =>
  Object.freeze({ summary: say(summary), details: sayAll(details) });

export const NETWORK_NAMES: Readonly<Record<number, string>> = Object.freeze({
  31337: 'Local test chain (31337)',
  11155111: 'Ethereum Sepolia test network',
  84532: 'Base Sepolia test network',
});

export const networkName = (chainId: number): string => NETWORK_NAMES[chainId] ?? `Chain ${String(chainId)}`;

export const FAMILY_NAMES: Readonly<Record<ProviderFamily, string>> = Object.freeze({
  railgun: 'RAILGUN',
  'privacy-pools-v1': 'Privacy Pools v1',
  'privacy-pools-v2': 'Privacy Pools v2',
  mock: 'Synthetic test provider',
});

export const MATURITY_TEXT: Readonly<Record<ProviderMaturity, string>> = Object.freeze({
  'test-double': 'Test double for automated tests',
  research: 'Research integration, experimental',
  'testnet-candidate': 'Test network candidate, experimental',
});

export const OPERATION_TEXT: Readonly<Record<Operation, string>> = Object.freeze({
  deposit: 'Shield: move tokens from your public 0x address into the shielded pool',
  'private-transfer': 'Shielded transfer: send from your 0zk address to another 0zk address',
  withdrawal: 'Unshield: move tokens from the shielded pool to a public 0x address',
  'exit-to-origin': 'Return: send shielded tokens back to the public address that shielded them',
});

export const SUBMISSION_TEXT: Readonly<Record<SubmissionMode, string>> = Object.freeze({
  'self-submission': 'Sent by your own public wallet, which pays the network gas',
  'relayed-submission': 'Sent by a broadcaster, which pays the network gas and charges a fee',
});

/** What each data item means, from the user's point of view. */
export const DATA_ITEM_TEXT: Readonly<Record<DataItem, string>> = Object.freeze({
  'sender-public-address': 'your public 0x address',
  'recipient-public-address': "the recipient's public 0x address",
  'sender-shielded-address': 'your 0zk address',
  'recipient-shielded-address': "the recipient's 0zk address",
  amount: 'the amount',
  asset: 'which token',
  timing: 'when it happens',
  'deposit-withdrawal-link': 'which shield a later unshield came from',
  'sender-recipient-link': 'that you paid this recipient',
  'fee-amount': 'the fee paid',
  'ip-address': 'your IP address (network location)',
  'scan-range': 'which blocks your device scans',
  balance: 'your shielded balance',
});

export const PARTY_TEXT: Readonly<Record<Observer, string>> = Object.freeze({
  'rpc-provider': 'The RPC provider (the blockchain node service this app talks to)',
  broadcaster: 'The broadcaster that submits the transaction for you',
  relayer: 'The relayer that submits the transaction for you',
  'eligibility-service': 'The eligibility service (for RAILGUN: Proof of Innocence nodes)',
  indexer: 'The indexer that serves chain history',
  'p2p-network': 'The peer-to-peer network used to reach broadcasters',
  'artifact-host': 'The host that serves the proof files (it sees which files you download)',
  recipient: 'The recipient',
});

/**
 * R1-INT (RG-PRIV-02): observers outside the network path. settlement-provider keeps them out of `Observer`
 * (`visibleTo`) and names them in `PrivacyGuarantees.atRest`, so the view-models render them in their own section.
 */
export const LOCAL_PARTY_TEXT: Readonly<Record<LocalObserver, string>> = Object.freeze({
  'local-device': "Anyone with access to this device's storage (another user or browser profile on this device, malware, or whoever holds a lost or copied device)",
});

export const EXTERNAL_SERVICE_TEXT: Readonly<Record<ExternalParty, string>> = Object.freeze({
  'rpc-provider': 'an RPC provider',
  broadcaster: 'a broadcaster',
  relayer: 'a relayer',
  'eligibility-service': 'the eligibility service (Proof of Innocence node)',
  indexer: 'an indexer',
  'p2p-network': 'the peer-to-peer broadcaster network',
  'artifact-host': 'the proof-file host',
});

/**
 * Known external parties from any list, de-duplicated, in settlement-provider `EXTERNAL_PARTIES` order (a fixed order,
 * so the consent text does not change with the order a provider lists them). Unknown values are dropped.
 */
export function orderedParties(lists: readonly (readonly unknown[] | undefined)[]): readonly ExternalParty[] {
  const seen = new Set<unknown>();
  for (const l of lists) if (Array.isArray(l)) for (const p of l) seen.add(p);
  return Object.freeze(EXTERNAL_PARTIES.filter((p) => seen.has(p)));
}

/**
 * W6-CRYPTO-01: "confirmed" is inclusion at the pinned depth, not delivery (the recipient's wallet scan is not
 * observed). Shared by the transaction, reconcile and restore views.
 */
export const CONFIRMED_LABEL = 'Confirmed on chain';
export const CONFIRMED_SUMMARY =
  'The transaction was included and reached the required number of confirmations. This does not show that the recipient has seen it in their wallet.';

/** W6-04: an intent abandoned after submission (or with unknown history) stays watched for late inclusion. */
export const WATCHED_LABEL = 'Stopped waiting, still watched';
export const WATCHED_SUMMARY =
  'You stopped waiting for this payment, but a signed copy may still be included later. The app keeps checking the chain for it.';
export const WATCHED_NEXT = 'If it is included, its status changes here. Check it before paying the same recipient again.';

/** AB2-R3-02: a spend given up although it may already have been paid. */
export const GIVEN_UP_PAID_LABEL = 'Given up, may already be paid';
export const GIVEN_UP_PAID_NEXT = 'Ask the recipient before you make this payment again.';
/** The two items to confirm before that, in the abandon review and in the restore (UI-V2-10). */
export const MAYBE_PAID_ACKS = Object.freeze({
  'maybe-paid': 'I understand this payment may already have been made.',
  'pay-twice': 'I understand that if I make this payment again, I may pay twice.',
});

/** "a, b and c". */
export function listText(items: readonly string[]): string {
  if (items.length <= 1) return items.join('');
  return `${items.slice(0, -1).join(', ')} and ${items[items.length - 1] ?? ''}`;
}

/** Exact duration text for a whole number of seconds ("4 min 05 s"); never negative. */
export function durationText(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  if (s < 60) return `${String(s)} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${String(m)} min ${String(s % 60).padStart(2, '0')} s`;
  return `${String(Math.floor(m / 60))} h ${String(m % 60).padStart(2, '0')} min`;
}

/** Integer percentage 0..100 from any number (NaN and infinities clamp). */
export function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return value === Infinity ? 100 : 0;
  return Math.min(100, Math.max(0, Math.round(value)));
}

/** Short form of a public address for display: first 6 and last 4 hex characters. */
export function shortAddress(address: string): string {
  return /^0x[0-9a-fA-F]{40}$/.test(address) ? `${address.slice(0, 6)}…${address.slice(-4)}` : address.slice(0, 12);
}
