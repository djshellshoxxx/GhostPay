// Synthetic props for the dormant RAILGUN settlement UI tests. Text copied from the outputs of
// packages/settlement-railgun/src/ui-model.ts for a local-chain (31337) mock operation; no real addresses or keys.
import type {
  AuthorizationProps, EligibilityProps, FeeDisclosureProps, ProgressProps, ProviderEntryProps, RecoveryChecklistProps, RuntimeSupportProps, TransactionStatusProps,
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
    { kind: 'protocol-shield', label: 'RAILGUN shield fee', amountText: '0.0025 tUSD', rateText: '0.25%', howText: 'Deducted from the amount', payerText: 'Paid by you', sourceText: 'Read from the contract', blocking: false },
    { kind: 'network-gas', label: 'Network gas', amountText: 'between 0.000001 and 0.000003 tETH', rateText: null, howText: 'Paid on top of the amount', payerText: 'Paid by you', sourceText: 'Estimated', blocking: false },
  ],
  blockingReasons: [],
  expiresText: 'This quote expires in 5 min 00 s.',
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

export const AUTH: AuthorizationProps = {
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
  },
  hiddenOnChain: ['the amount', "the recipient's 0zk address"],
  observers: [
    { party: 'public-chain', partyText: 'Anyone reading the blockchain', sees: ['your public 0x address', 'when it happens'] },
    { party: 'rpc-provider', partyText: 'The RPC provider (the blockchain node service this app talks to)', sees: ['your IP address (network location)'] },
  ],
  assumptions: ['Synthetic assumption for tests.'],
  acknowledgements: [
    { id: 'fees', text: 'I checked the fees, including network gas paid on top.' },
    { id: 'gas-payer-link', text: `I understand ${GAS_PAYER} pays the gas and becomes publicly linked to this transaction.` },
    { id: 'observers', text: 'I understand what stays public on the chain and what each service can see.' },
    { id: 'testnet-experimental', text: 'I understand this is an experimental, pre-audit feature on a test network with test tokens only.' },
  ],
  details: ['Using Tor or a VPN can hide your IP address from services; it does not change what is public on the chain.'],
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
  state: 'confirmed', label: 'Confirmed', tone: 'success', terminal: true, explanation: { summary: 'The transaction is confirmed on the chain.', details: [] }, nextAction: null,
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
};

export const RUNTIME_NO_WASM: RuntimeSupportProps = {
  supported: false,
  summary: 'This browser cannot run this provider.',
  missing: [{ feature: 'webassembly', text: 'WebAssembly is unavailable or disabled (for example by a hardened browser security level); in-browser proving cannot run.' }],
  details: ['Using Tor hides your IP address from services. It does not change what is public on the chain.'],
};
