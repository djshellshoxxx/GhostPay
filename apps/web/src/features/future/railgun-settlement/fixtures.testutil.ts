// Synthetic props for the dormant RAILGUN settlement UI tests. Text copied from the outputs of
// packages/settlement-railgun/src/ui-model.ts for a local-chain (31337) mock operation; no real addresses or keys.
// R1: regenerated from the R1 view-models (fee block and caveat, contacts, local-device storage, abandon, restore,
// reconcile, error and runtime probe views); synthetic digests only. R2 fields added; the R2 views are in
// fixturesR2.testutil.ts.
import type {
  AbandonReviewProps, AuthorizationProps, EligibilityProps, FeeDisclosureProps, ProgressProps, ProviderEntryProps, ReconcileStatusProps, RecoveryChecklistProps,
  RestoreReportProps, RuntimeSupportProps, SettlementErrorProps, TransactionStatusProps,
} from './types';

/** Words the UI must never show (docs/user/privacy-limits.md). */
export const BANNED_COPY = /anonym|untraceab|unlinkab|\bmix(er|ing)?\b|\bprivate(ly)?\b|\baudited\b|\bdeployed\b|mainnet-ready|guarantee|verified seller/i;

export const GAS_PAYER = '0x7e57000000000000000000000000000000000abc';

export const ENTRIES: readonly ProviderEntryProps[] = [
  {
    id: 'railgun-v2', name: 'RAILGUN', maturityText: 'Research integration, experimental', selectable: false, badgeText: 'Dormant: off by default', tone: 'neutral',
    why: {
      summary: 'It is built but switched off by default. It stays off until the project owner approves it for a named test network, and every approval expires.',
      details: ['Owner decision D1: activation stays blocked until the BN254 proof-system security question has an independently verified resolution.'],
    },
  },
  {
    id: 'mock', name: 'Synthetic test provider', maturityText: 'Test double for automated tests', selectable: true, badgeText: 'Test networks only', tone: 'info',
    why: { summary: 'Available on Local test chain (31337) with test tokens only.', details: ['Experimental and pre-audit: no independent security review has been done.'] },
  },
  {
    id: 'mock-b', name: 'Second synthetic provider', maturityText: 'Test double for automated tests', selectable: true, badgeText: 'Test networks only', tone: 'info',
    why: { summary: 'Available on Local test chain (31337) with test tokens only.', details: [] },
  },
];

export const FEES: FeeDisclosureProps = {
  status: 'ready',
  summary: 'You send 1 tUSD; 0.9975 tUSD is credited after deducted fees; you also pay between 0.000001 and 0.000003 tETH on top.',
  totals: [
    { label: 'You send', value: '1 tUSD' },
    { label: 'Fees deducted from it', value: '0.0025 tUSD' },
    { label: 'Credited after deducted fees', value: '0.9975 tUSD' },
    { label: 'Also paid on top', value: 'between 0.000001 and 0.000003 tETH' },
  ],
  lines: [
    { kind: 'protocol-shield', label: 'RAILGUN shield fee', amountText: '0.0025 tUSD', rateText: '0.25%', howText: 'Deducted from the amount', payerText: 'Paid by you', sourceText: 'Read from the contract at block 1000', blocking: false },
    { kind: 'network-gas', label: 'Network gas', amountText: 'between 0.000001 and 0.000003 tETH', rateText: null, howText: 'Paid on top of the amount', payerText: 'Paid by you', sourceText: 'Estimated', blocking: false },
  ],
  blockingReasons: [],
  expiresText: 'This quote expires in 5 min 00 s.',
  asOfText: 'Contract fees as of block 1000.',
  caveats: [
    'Contract fees can change before your transaction is included: the RAILGUN contract owner can change them, up to 50%, or upgrade the contract.',
    'A signed RAILGUN transaction has no deadline, so it can be included much later, at the fees in force then.',
    'If the fee taken on the chain differs from this quote, the status check reports a fee difference.',
  ],
  details: ['Amounts are exact base units shown in token units; nothing is rounded.'],
};

export const BLOCKED_FEES: FeeDisclosureProps = {
  ...FEES,
  status: 'blocked',
  lines: [{ kind: 'network-gas', label: 'Network gas', amountText: 'Unknown', rateText: null, howText: 'Paid on top of the amount', payerText: 'Paid by you', sourceText: 'Estimated', blocking: true }],
  blockingReasons: ['A fee is unknown or not listed, so this cannot be authorized.'],
  expiresText: null,
  totals: [],
};

/** The payment of the synthetic reviews (UI-V2-07). */
export const PAYMENT = { intentDigest: `sha256:${'a1'.repeat(32)}`, text: 'Shield of 1.5 tUSD on Local test chain (31337)' };

export const AUTH: AuthorizationProps = {
  intentDigest: PAYMENT.intentDigest,
  blockedReason: null,
  headline: 'Shielded transfer of 1 tUSD to 0zk1synthetic on Local test chain (31337).',
  operationText: 'Shielded transfer: send from your 0zk address to another 0zk address',
  submissionText: 'Sent by your own public wallet, which pays the network gas',
  signs: [
    { kind: 'proof', kindText: 'Proof generated on this device', description: 'Generate the transfer proof' },
    { kind: 'evm-transaction', kindText: 'Transaction you sign', description: 'Submit the transfer transaction' },
  ],
  gasPayer: {
    address: GAS_PAYER,
    text: `${GAS_PAYER} signs this transaction and pays its network gas.`,
    linkWarning: `Anyone reading the chain sees that ${GAS_PAYER} sent this transaction. That publicly links this address to this transaction.`,
    payeeText: `The payee can look up the transaction that carries this payment and read the address that sent it, so the payee can likely learn ${GAS_PAYER}.`,
  },
  warnings: [],
  consent: {},
  hiddenOnChain: ['the amount', "the recipient's 0zk address"],
  observers: [
    { party: 'public-chain', partyText: 'Anyone reading the blockchain', sees: ['your public 0x address', 'when it happens'] },
    { party: 'rpc-provider', partyText: 'The RPC provider (the blockchain node service this app talks to)', sees: ['your IP address (network location)'] },
  ],
  contacts: ['rpc-provider'],
  atRest: [{
    party: 'local-device',
    partyText: "Anyone with access to this device's storage (another user or browser profile on this device, malware, or whoever holds a lost or copied device)",
    sees: ['your 0zk address', "the recipient's 0zk address", 'that you paid this recipient', 'the amount', 'your shielded balance'],
  }],
  atRestNote: "The wallet keeps these items readable in this device's storage. Anyone with access to the device storage can read them.",
  assumptions: ['Synthetic assumption for tests.'],
  acknowledgements: [
    { id: 'fees', text: 'I checked the fees, including network gas paid on top.' },
    { id: 'gas-payer-link', text: `I understand ${GAS_PAYER} pays the gas and becomes publicly linked to this transaction, and the payee can likely see it too.` },
    { id: 'observers', text: 'I understand what stays public on the chain and what each service can see.' },
    { id: 'external-services', text: 'I agree that this contacts an RPC provider.' },
    { id: 'device-storage', text: 'I understand the items listed under "Kept on this device" are readable in this device\'s storage.' },
    { id: 'testnet-experimental', text: 'I understand this is an experimental, pre-audit feature on a test network with test tokens only.' },
  ],
  details: [
    'Using Tor or a VPN can hide your IP address from services; it does not change what is public on the chain.',
    '"Confirmed on chain" means the transaction was included in a block and reached the required number of confirmations. It does not show that the recipient has seen it in their wallet.',
  ],
};

const STAGES = ['Downloading proof files', 'Checking proof file fingerprints', 'Preparing proof inputs from your keys on this device', 'Generating the proof on this device', 'Checking the proof on this device', 'Building the transaction'];
export function progress(current: number, over: Partial<ProgressProps> = {}): ProgressProps {
  return {
    percent: 55, label: 'Generating the proof on this device', valueText: 'Generating the proof on this device, about 55 percent',
    steps: STAGES.map((label, i) => ({ id: `s${String(i)}`, label, state: i < current ? 'done' : i === current ? 'current' : 'pending' })),
    detail: 'This takes about a second on a fast computer and longer on slower devices. Keep this page open.',
    estimated: true, done: false, failed: false, ...over,
  };
}

export const ELIGIBILITY_PENDING: EligibilityProps = {
  status: 'pending', label: 'Waiting for eligibility', tone: 'info', canSpend: false,
  explanation: { summary: 'The eligibility check is not finished. These funds cannot be spent until it passes.', details: ['Nothing is lost while waiting. Check again later.'] },
};
export const ELIGIBILITY_OK: EligibilityProps = {
  status: 'verified', label: 'Eligible', tone: 'success', canSpend: true,
  explanation: { summary: 'The eligibility service reports these funds as eligible to spend.', details: [] },
};

export const TX_SUBMITTED: TransactionStatusProps = {
  state: 'submitted', label: 'Sent, waiting for the chain', tone: 'info', terminal: false,
  explanation: { summary: 'The transaction was sent and is waiting to be included in a block.', details: ['The page closed after the transaction may have been sent, so the chain is checked first to avoid paying twice.'] },
  nextAction: 'Checking the chain for this transaction before anything else. Do not resend it.',
};
export const TX_CONFIRMED: TransactionStatusProps = {
  state: 'confirmed', label: 'Confirmed on chain', tone: 'success', terminal: true, nextAction: null,
  explanation: { summary: 'The transaction was included and reached the required number of confirmations. This does not show that the recipient has seen it in their wallet.', details: [] },
};
export const TX_WATCHED: TransactionStatusProps = {
  state: 'abandoned', label: 'Stopped waiting, still watched', tone: 'warning', terminal: false,
  explanation: {
    summary: 'You stopped waiting for this payment, but a signed copy may still be included later. The app keeps checking the chain for it.',
    details: ['Stopping does not cancel a transaction that was already signed. It has no deadline, so it can be included much later.'],
  },
  nextAction: 'If it is included, its status changes here. Check it before paying the same recipient again.',
};

export const RECONCILE_PENDING: ReconcileStatusProps = {
  status: 'pending', label: 'Sent, not on the chain yet', tone: 'info', canAbandon: true, acknowledgedExit: null, possiblyPaidIn: null, feeDifference: false, feeText: null,
  explanation: { summary: 'The transaction was sent, but the chain does not show it as included yet.', details: ["No receipt of this attempt's transaction was found."] },
  nextAction: 'Nothing was found after the required number of blocks. You can keep waiting, or stop waiting for it.',
};
export const RECONCILE_FEE: ReconcileStatusProps = {
  status: 'fee-discrepancy', label: 'Included, fee differs', tone: 'warning', canAbandon: false, acknowledgedExit: null, possiblyPaidIn: null, feeDifference: true,
  feeText: 'The fee or the amount credited on the chain differs from what you reviewed.',
  explanation: { summary: 'The transaction is on the chain, but the fee or the amount credited differs from what you reviewed.', details: ["A receipt of this attempt's own transaction was found."] },
  nextAction: 'Check the amounts on the chain before making another payment.',
};

export const ABANDON_DEPOSIT: AbandonReviewProps = {
  payment: PAYMENT, allowed: true, kind: 'no-receipt', title: 'Stop waiting for this payment?',
  summary: 'You can stop waiting, but that does not cancel the transaction on the chain.',
  warnings: [
    'Nothing was found on the chain at the required depth, but a signed copy may still exist, for example in your wallet or with a broadcaster. It has no deadline and can still be included later.',
    'If you shield again and the old transaction is included later, both shields execute and both amounts leave your public address.',
    'This payment keeps being checked on the chain. If it is included later, its status changes here.',
  ],
  acknowledgements: [
    { id: 'may-still-land', text: 'I understand the old transaction may still be included later.' },
    { id: 'double-shield', text: 'I understand that shielding again moves both amounts if the old shield is included later.' },
  ],
  consent: { userAcknowledged: true }, confirmText: 'Stop waiting', blockedReason: null,
};
export const ABANDON_BLOCKED: AbandonReviewProps = {
  payment: PAYMENT, allowed: false, kind: 'not-allowed', title: 'Cannot stop this attempt',
  summary: 'The transaction is already in a block, so it cannot be stopped. Wait for the confirmations.',
  warnings: [], acknowledgements: [], consent: null, confirmText: null,
  blockedReason: 'The transaction is already in a block, so it cannot be stopped. Wait for the confirmations.',
};

const digest = (b: string): string => `sha256:${b.repeat(32)}`;
export const RESTORE: RestoreReportProps = {
  phase: 'reconciling', phaseLabel: 'Checking earlier payments', tone: 'warning', canSpend: false,
  summary: 'Earlier payments are being checked on the chain. Spending is decided by the recovery checks, not by this report.',
  journal: 'unknown',
  journalWarning: 'Whether the record of earlier payments on this device is complete is not known.',
  journalNextAction: 'Restore again with the record of this device. Do not repeat a recent payment before that.',
  missingText: null,
  networks: ['Ethereum Sepolia test network: scanned from the start of the contract, block 5784774, to block 6000000.'],
  flags: ['Ethereum Sepolia test network: the first activity block is not recorded, so the scan starts at the contract deployment block.'],
  items: [
    {
      intentDigest: digest('ab'), outcome: 'abandoned-watched', label: 'Stopped waiting, still watched', tone: 'warning', final: true, watched: true, acknowledgedExit: null,
      explanation: { summary: 'You stopped waiting for this payment, but a signed copy may still be included later, so it keeps being checked on the chain.', details: ['Nothing for this payment was found on the chain.'] },
      nextAction: 'Check it before paying the same recipient again.',
    },
    {
      intentDigest: digest('01'), outcome: 'unresolved', label: 'Not settled yet', tone: 'warning', final: false, watched: false, acknowledgedExit: null,
      nextAction: 'Do not pay again. Check it again later.',
      explanation: {
        summary: 'There is no final chain evidence for this payment yet. It is checked again before any spend.',
        details: ['The recovery record shows this payment before sending, but the record on this device does not list it, so whether it was sent is not known.'],
      },
    },
  ],
  watchedCount: 1, unresolvedCount: 1,
};

export const ERROR_QUOTE: SettlementErrorProps = {
  code: 'QUOTE_CHANGED', reason: null, detail: null, title: 'Fees or terms changed', summary: 'The fees or terms changed since you reviewed them.',
  nextAction: 'Review the new quote before continuing.', tone: 'warning', retryable: true,
};
export const ERROR_UNKNOWN: SettlementErrorProps = {
  code: 'INVALID_INPUT', reason: null, detail: null, title: 'Unexpected error', summary: 'Something went wrong that the app does not recognise.',
  nextAction: 'Check the transaction status before trying again.', tone: 'danger', retryable: false,
};

export const RECOVERY: RecoveryChecklistProps = {
  canSpend: false,
  summary: '1 of 2 required recovery items are checked. Spending stays blocked until all are checked.',
  items: [
    { id: 'mnemonic', title: 'Recovery phrase written down offline', kindText: 'Secret you keep offline', statusText: 'Checked', mandatory: true, needsNetwork: false, done: true },
    { id: 'merkle', title: 'Merkle tree rebuilt from chain events', kindText: 'Rebuilt from the chain', statusText: 'Missing', mandatory: true, needsNetwork: true, done: false },
    { id: 'ppoi', title: 'Eligibility proofs from the PPOI nodes', kindText: 'Comes from an outside service', statusText: 'Missing', mandatory: false, needsNetwork: true, done: false },
  ],
  error: null,
  watchedText: null,
};

export const RUNTIME_NO_WASM: RuntimeSupportProps = {
  supported: false,
  probe: 'active',
  summary: 'This browser cannot run this provider.',
  missing: [{ feature: 'webassembly', text: 'WebAssembly is unavailable or disabled (for example by a hardened browser security level); in-browser proving cannot run.' }],
  details: ['Using Tor hides your IP address from services. It does not change what is public on the chain.'],
};

export const RUNTIME_HINT: RuntimeSupportProps = {
  supported: false, probe: 'hint', missing: [],
  summary: 'This browser appears to have the features this provider needs, but they have not been tested yet. Proving stays off until the active check passes.',
  details: [
    'A quick check cannot see a Content-Security-Policy that blocks WebAssembly or blob: workers.',
    'The active check compiles an empty WebAssembly module and starts one short-lived worker. Nothing is downloaded.',
  ],
};
