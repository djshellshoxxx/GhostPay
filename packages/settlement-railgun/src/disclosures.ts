import type { DataItem, ExternalParty, LocalObserver, Observer, Operation, PrivacyGuarantees, SubmissionMode } from '@ghostpay/settlement-provider';

/**
 * Disclosure texts of the RAILGUN provider. settlement-provider `assertNoForbiddenClaims` validates every one of them.
 * R1 (RG-PRIV-01/02, W6-CRYPTO-01/04): POI node, quick-sync indexer, artifact host, local storage, delivery semantics and
 * the governance fee window are stated.
 */
export const TXT = {
  shield: 'Shield is a public transaction: your public address, the token, the amount and the time are visible on chain.',
  shieldFee: 'The RAILGUN contract deducts its shield fee (read from shieldFee()) from the amount on chain.',
  selfSubmit: 'Self-submission: your public address signs and pays gas, so it is publicly linked to this RAILGUN transaction.',
  poi: 'Private Proof of Innocence: after every balance scan the wallet engine sends the blinded commitments of your notes (received notes, shield origins and your own spends) to the POI node you configure. That node sees them together with your IP address and request timing, which can link a deposit to its depositor and a sender to a recipient. Phase-1 found the documented aggregator unreachable.',
  poiAsserted: 'Private POI status is asserted by the local RAILGUN wallet engine; this adapter checks the pinned POI list keys and refresh time, not the per-note status itself.',
  poiPending: 'Newly shielded funds stay pending until POI verification completes; they cannot be spent before.',
  broadcaster: 'Relayed submission uses the upstream RAILGUN Waku broadcaster network, not a GhostPay service. The broadcaster sees the fee, the token and the timing; Waku peers may see your IP address. Needs your explicit consent and is never used as a fallback.',
  broadcasterQuote: 'A relayed quote reads the broadcaster fees your Waku client has already received; starting that client joins the Waku network.',
  rpc: 'Your RPC provider sees your IP address, the blocks you scan and the transactions you read or send.',
  rpcPreSubmit: 'Before the transaction leaves this device, the adapter asks your RPC provider whether the merkle root is known and the spent notes are unspent and, for self-submission, to estimate gas for and simulate the exact transaction from your public address. Your RPC provider can therefore tie your IP address (and, for self-submission, your public address and the calldata) to this transaction before it is sent, even if you never send it.',
  recipientSeesSender: 'With self-submission the recipient can look up the transaction that created their note, and its sender is your public address: the recipient can link your public address to this payment.',
  indexer: 'The wallet engine syncs commitments and transaction ids from the upstream quick-sync indexer, which sees your IP address, timing and the block range you scan.',
  artifactHost: 'Circuit files are downloaded from the upstream artifact host (IPFS gateway), which sees your IP address, timing and which circuit sizes you use.',
  noTransferFee: 'RAILGUN V2 charges no protocol fee on private transfers (fees apply on shield and unshield only).',
  ghostpayFee: 'No GhostPay service fee is applied: the fee decision (D5) is open.',
  local: 'Local anvil chain 31337 only: synthetic assets, no Private POI requirement.',
  unshield: 'Unshield is visible on chain: the recipient address, the token, the amount and the time are public.',
  confirmed: 'Confirmed means the transaction was included and reached the pinned confirmation depth. It does not show that the recipient has scanned or decrypted the note.',
  atRest: 'The upstream wallet engine stores decrypted notes and history unencrypted in its local database unless the integration gives it an encrypting or in-memory store; anyone with access to this device storage can read them.',
  governance: 'Protocol fees are read on chain when quoted (as of the block in the quote). The RAILGUN contract owner can change them, up to 50%, or upgrade the contract before your transaction is included; a signed RAILGUN transaction has no deadline. Reconcile reports a fee discrepancy if the included fee differs.',
} as const;

const vis = (party: Observer, items: DataItem[]) => ({ party, items });

/**
 * R1-INT (RG-PRIV-02): what the upstream engine database keeps readable on the device (decrypted notes, nullifiers,
 * sender and recipient addresses and history: engine 9.9.1 abstract-wallet.js:535-577 via database.js:58 `put`, per the
 * W6 verifier). Stated unconditionally because this adapter cannot see whether the integration passed an encrypting or
 * in-memory store ({@link TXT.atRest}). Whether the shield record keeps the public sender address is [UNVERIFIED]; it
 * is listed to stay on the side of disclosing more.
 */
export function atRestFor(op: Operation): { readonly party: LocalObserver; readonly items: DataItem[] }[] {
  const common: DataItem[] = ['amount', 'asset', 'timing', 'balance'];
  const items: DataItem[] = op === 'deposit' ? ['sender-public-address', 'recipient-shielded-address', ...common]
    : op === 'private-transfer' ? ['sender-shielded-address', 'recipient-shielded-address', 'sender-recipient-link', 'fee-amount', ...common]
      : ['sender-shielded-address', 'recipient-public-address', 'deposit-withdrawal-link', 'fee-amount', ...common];
  return [{ party: 'local-device', items }];
}

/** External parties a spend contacts (balance scan, POI, artifacts) besides the RPC provider. */
export const spendParties = (local: boolean): ExternalParty[] => (local ? [] : ['eligibility-service', 'indexer', 'artifact-host']);

export function guaranteeFor(op: Operation, mode: SubmissionMode, local: boolean): PrivacyGuarantees {
  const relayed = mode === 'relayed-submission';
  // R2 (docs item 3): self-submission also sends the exact calldata to the RPC for gas estimation and simulation before
  // it is sent: the token and amount of a shield, and the recipient, token and amount of an unshield, are seen early.
  const preSubmit: DataItem[] = relayed ? [] : op === 'deposit' ? ['amount', 'asset'] : op === 'withdrawal' ? ['recipient-public-address', 'amount', 'asset'] : [];
  const rpc = vis('rpc-provider', ['ip-address', 'timing', 'scan-range', ...(relayed ? [] : (['sender-public-address'] as DataItem[])), ...preSubmit]);
  const remote = local ? [] : [
    vis('eligibility-service', ['ip-address', 'timing', 'sender-public-address', 'deposit-withdrawal-link', 'sender-recipient-link']),
    vis('indexer', ['ip-address', 'timing', 'scan-range']),
    ...(op === 'deposit' ? [] : [vis('artifact-host', ['ip-address', 'timing'])]),
  ];
  const extra = [...remote, ...(relayed ? [vis('broadcaster', ['fee-amount', 'asset', 'timing']), vis('p2p-network', ['ip-address', 'timing'])] : [])];
  const assumptions = [
    'Statements follow the upstream contract and engine design and the phase-1 local evidence; no independent audit is implied.',
    'Amount and timing correlation between shields, transfers and unshields remains possible for an observer of the chain.',
    TXT.rpc, TXT.rpcPreSubmit, TXT.confirmed, TXT.atRest, TXT.governance,
    ...(relayed ? [TXT.broadcaster, TXT.broadcasterQuote] : [TXT.selfSubmit]),
    ...(local ? [TXT.local] : [TXT.poi, TXT.poiAsserted, TXT.indexer, TXT.artifactHost]),
  ];
  if (op === 'deposit') {
    return {
      operation: op, submission: mode, hiddenOnChain: ['recipient-shielded-address'],
      publiclyObservable: ['sender-public-address', 'amount', 'asset', 'timing', 'fee-amount'],
      visibleTo: [rpc, ...extra], assumptions: [TXT.shield, 'The note owner is a Poseidon hash with a random value; the encrypted note is readable with the recipient viewing key.', ...assumptions],
      atRest: atRestFor(op),
    };
  }
  if (op === 'private-transfer') {
    return {
      operation: op, submission: mode,
      hiddenOnChain: ['amount', 'asset', 'sender-shielded-address', 'recipient-shielded-address', 'sender-recipient-link', ...(relayed ? (['sender-public-address'] as DataItem[]) : [])],
      publiclyObservable: ['timing', ...(relayed ? [] : (['sender-public-address', 'fee-amount'] as DataItem[]))],
      // R2 (docs item 4): with self-submission the transaction sender (the payer's public address) is visible to the recipient.
      visibleTo: [rpc, vis('recipient', ['amount', 'asset', 'timing', ...(relayed ? [] : (['sender-public-address'] as DataItem[]))]), ...extra],
      assumptions: relayed ? assumptions : [...assumptions, TXT.recipientSeesSender], atRest: atRestFor(op),
    };
  }
  return {
    operation: op, submission: mode, hiddenOnChain: ['sender-shielded-address'],
    publiclyObservable: ['recipient-public-address', 'amount', 'asset', 'timing', 'fee-amount', ...(relayed ? [] : (['sender-public-address'] as DataItem[]))],
    visibleTo: [rpc, ...extra], assumptions: [TXT.unshield, ...assumptions], atRest: atRestFor(op),
  };
}
