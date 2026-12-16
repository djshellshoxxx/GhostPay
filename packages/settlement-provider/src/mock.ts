import type { EligibilityStatus } from './eligibility.js';
import { fail } from './errors.js';
import { feeFromBps, type FeeAsset, type FeeComponent } from './fees.js';
import { intentDigest, validateIntent, type Operation, type RandomFill, type SettlementIntent, type SubmissionMode } from './lifecycle.js';
import { UINT120_MAX, assertAmountInBounds, assertChainAllowed, type AssetEntry } from './network.js';
import {
  CAPABILITIES, CAPABILITY_METHOD, type Capability, type CapabilityMatrix, type CapabilityReport, type CapabilityStatus, type ExternalParty,
  type PreparedOperation, type PreparedStep, type PrivacyGuarantees, type ProviderDescriptor, type SettlementProvider,
} from './provider.js';
import type { RecoveryRequirement } from './recovery.js';

/** Fixed synthetic clock (2027-01-15T08:00:00Z) so fixtures are deterministic. */
export const SYNTHETIC_NOW = 1_800_000_000;

/** Synthetic 6-decimal token on the local chain. The address is a made-up pattern, not a deployment. */
export const SYNTHETIC_TUSD: AssetEntry = Object.freeze({ chainId: 31337, address: '0x7e57000000000000000000000000000000000001', decimals: 6, symbol: 'tUSD', status: 'synthetic' });

export interface ConformanceFixtures {
  readonly chainId: number;
  /** A testnet the provider under test does NOT support. */
  readonly unsupportedChainId: number;
  readonly asset: AssetEntry;
  readonly amount: bigint;
  /** Default recipient for every operation. */
  readonly recipient: string;
  /** R1 (W3-D3): per-operation recipients (e.g. a shielded address for a private transfer, a 0x address for a withdrawal). */
  readonly recipients?: Readonly<Partial<Record<Operation, string>>>;
  readonly nowSeconds: number;
  /** External parties the simulated user acknowledged. */
  readonly acknowledged: readonly ExternalParty[];
  readonly random?: RandomFill;
}

export const SYNTHETIC_FIXTURES: ConformanceFixtures = Object.freeze({
  chainId: 31337, unsupportedChainId: 84532, asset: SYNTHETIC_TUSD, amount: 1_000_000n,
  recipient: '0x7e570000000000000000000000000000000000aa', nowSeconds: SYNTHETIC_NOW, acknowledged: Object.freeze(['broadcaster', 'p2p-network'] as const),
});

const T_ETH: FeeAsset = Object.freeze({ id: 'native', symbol: 'tETH', decimals: 18 });
const TUSD: FeeAsset = Object.freeze({ id: SYNTHETIC_TUSD.address, symbol: 'tUSD', decimals: 6 });

const RECOVERY: readonly RecoveryRequirement[] = Object.freeze([
  { id: 'seed-phrase', kind: 'secret-material', description: 'Synthetic seed phrase, backed up offline and re-entered once', mandatory: true, offlineCapable: true },
  { id: 'intent-journal', kind: 'local-record', description: 'Encrypted intent journal export', mandatory: true, offlineCapable: true },
  { id: 'creation-block', kind: 'local-record', description: 'Wallet creation block, a scan start hint', mandatory: false, offlineCapable: true },
  { id: 'note-set', kind: 'chain-state', description: 'Notes rebuilt by scanning contract events', mandatory: true, offlineCapable: false },
  { id: 'eligibility-status', kind: 'external-service', description: 'Eligibility status from the provider service', mandatory: true, offlineCapable: false },
] as const);

const MODES: Readonly<Record<Operation, readonly SubmissionMode[]>> = {
  deposit: ['self-submission'], 'private-transfer': ['self-submission', 'relayed-submission'], withdrawal: ['self-submission', 'relayed-submission'], 'exit-to-origin': ['self-submission'],
};

const DEFAULT_STATUS: Readonly<Record<Capability, CapabilityStatus>> = {
  deposit: 'supported', 'private-transfer': 'supported', withdrawal: 'supported', 'exit-to-origin': 'unsupported',
  'balance-read': 'supported', 'eligibility-check': 'supported', 'self-submission': 'supported', 'relayed-submission': 'requires-external-service',
};

/** Illustrative guarantees for a synthetic shielded pool. They describe no real protocol. */
function guaranteesFor(op: Operation, submission: SubmissionMode): PrivacyGuarantees {
  const relayed = submission === 'relayed-submission';
  const submitter = relayed ? [] : (['sender-public-address'] as const);
  const base = { operation: op, submission, assumptions: ['Synthetic fixture: privacy depends on other users of the same pool, asset and chain.'] };
  const transport = relayed
    ? [{ party: 'broadcaster', items: ['timing', 'fee-amount'] }, { party: 'p2p-network', items: ['ip-address', 'timing'] }]
    : [{ party: 'rpc-provider', items: ['sender-public-address', 'ip-address', 'timing'] }];
  if (op === 'deposit') {
    return { ...base, hiddenOnChain: [], publiclyObservable: ['sender-public-address', 'amount', 'asset', 'timing'], visibleTo: [{ party: 'rpc-provider', items: ['sender-public-address', 'ip-address', 'timing'] }] };
  }
  if (op === 'private-transfer') {
    return {
      ...base, hiddenOnChain: ['sender-shielded-address', 'recipient-shielded-address', 'amount', 'asset', 'sender-recipient-link'],
      publiclyObservable: [...submitter, 'timing'], visibleTo: [...transport, { party: 'recipient', items: ['amount', 'asset', 'timing'] }],
    } as PrivacyGuarantees;
  }
  return { ...base, hiddenOnChain: ['deposit-withdrawal-link'], publiclyObservable: [...submitter, 'recipient-public-address', 'amount', 'asset', 'timing'], visibleTo: transport } as PrivacyGuarantees;
}

export interface MockProviderOptions {
  /** Override capability statuses. A method capability set to `unsupported` removes the method. */
  readonly capabilities?: Partial<Record<Capability, CapabilityStatus>>;
  readonly eligibility?: EligibilityStatus;
  readonly now?: () => number;
  readonly shieldFeeBps?: number;
}

/**
 * Synthetic, in-process provider on chain 31337 with the 6-decimal `tUSD` fixture. It touches no network, holds
 * no keys and produces no transactions; it exists so the contract and the conformance suite can be tested.
 */
export function createMockProvider(o: MockProviderOptions = {}): SettlementProvider {
  const status: Record<Capability, CapabilityStatus> = { ...DEFAULT_STATUS, ...o.capabilities };
  const now = o.now ?? ((): number => SYNTHETIC_NOW);
  const bps = o.shieldFeeBps ?? 25;
  const descriptor: ProviderDescriptor = Object.freeze({
    id: 'mock-synthetic', family: 'mock', version: '0.1.0', interfaceVersion: 1, maturity: 'test-double', enabledByDefault: false,
    chainIds: Object.freeze([31337]), maxAmount: UINT120_MAX, eligibilityNotRequiredOn: Object.freeze([]),
    runtime: Object.freeze(['bigint', 'crypto-random', 'crypto-subtle'] as const),
    requiredFeeKinds: Object.freeze({ deposit: ['protocol-shield'], 'private-transfer': [], withdrawal: ['protocol-unshield'], 'exit-to-origin': [] } as const),
    provenance: Object.freeze(['synthetic fixture, no upstream']),
  });
  const matrix = (): CapabilityMatrix => Object.freeze(Object.fromEntries(CAPABILITIES.map((c): [Capability, CapabilityReport] => {
    const s = status[c];
    const ext: ExternalParty[] = s === 'requires-external-service' ? ['broadcaster', 'p2p-network'] : [];
    const modes = Object.hasOwn(MODES, c) && s !== 'unsupported' ? MODES[c as Operation] : [];
    const disclosures = ext.length > 0 ? ['The broadcaster sees the transaction it submits.'] : [];
    return [c, { capability: c, status: s, reason: `synthetic: ${s}`, disclosures, externalServices: ext, submissionModes: modes }];
  }))) as CapabilityMatrix;

  const gate = (c: Capability, submission?: SubmissionMode): void => {
    if (!Object.hasOwn(status, c)) fail('INVALID_INPUT', 'unknown capability');
    if (status[c] === 'unsupported') fail('CAPABILITY_UNSUPPORTED', `${c} is not supported by this provider`);
    if (status[c] === 'blocked') fail('CAPABILITY_BLOCKED', `${c} is blocked`);
    if (submission !== undefined) {
      if (!Object.hasOwn(MODES, c) || !MODES[c as Operation].includes(submission)) fail('CAPABILITY_UNSUPPORTED', `${c} does not accept ${submission}`);
      gate(submission);
    }
  };
  const checkTarget = (chainId: number, asset: string): void => {
    assertChainAllowed(chainId);
    if (!descriptor.chainIds.includes(chainId)) fail('PROVIDER_CHAIN_UNSUPPORTED', `provider does not support chain ${String(chainId)}`);
    if (asset !== SYNTHETIC_TUSD.address) fail('ASSET_UNKNOWN', 'asset is not the synthetic tUSD fixture');
  };

  const prepare = (op: Operation) => async (raw: SettlementIntent): Promise<PreparedOperation> => {
    gate(op);
    const intent = validateIntent(raw);
    if (intent.providerId !== descriptor.id || intent.operation !== op) fail('INVALID_INPUT', 'intent is for another provider or operation');
    checkTarget(intent.chainId, intent.asset);
    assertAmountInBounds(intent.amount, descriptor.maxAmount);
    gate(op, intent.submission);
    const fees: FeeComponent[] = [];
    const protocolKind = op === 'deposit' ? 'protocol-shield' : op === 'withdrawal' ? 'protocol-unshield' : undefined;
    if (protocolKind !== undefined) fees.push({ kind: protocolKind, payer: 'sender', asset: TUSD, amount: { kind: 'exact', value: feeFromBps(intent.amount, bps, 'floor') }, bps, deductedFromAmount: true, source: 'on-chain-read' });
    if (intent.submission === 'relayed-submission') fees.push({ kind: 'broadcaster', payer: 'sender', asset: TUSD, amount: { kind: 'exact', value: 1_000n }, deductedFromAmount: true, source: 'quote' });
    const gasPayer = intent.submission === 'relayed-submission' ? { kind: 'exact', value: 0n } as const : { kind: 'bounded', min: 10n ** 12n, max: 3n * 10n ** 12n } as const;
    fees.push({ kind: 'network-gas', payer: 'sender', asset: T_ETH, amount: gasPayer, deductedFromAmount: false, source: 'estimate' });
    fees.push({ kind: 'ghostpay-service', payer: 'sender', asset: TUSD, amount: { kind: 'exact', value: 0n }, deductedFromAmount: true, source: 'quote' });
    const deducted = fees.reduce((sum, f) => (f.deductedFromAmount && f.amount.kind === 'exact' ? sum + f.amount.value : sum), 0n);
    if (deducted >= intent.amount) fail('AMOUNT_OUT_OF_BOUNDS', 'amount does not cover the fees');
    const steps: PreparedStep[] = op === 'deposit'
      ? [{ kind: 'evm-transaction', description: 'Approve the synthetic pool to take tUSD' }, { kind: 'evm-transaction', description: 'Deposit tUSD into the synthetic pool' }]
      : [{ kind: 'proof', description: 'Generate a synthetic proof locally' }, { kind: 'evm-transaction', description: `Submit the ${op} transaction` }];
    return Object.freeze({
      intentDigest: await intentDigest(intent), operation: op, submission: intent.submission,
      fees: { asset: TUSD, grossAmount: intent.amount, netAmount: intent.amount - deducted, components: fees, expiresAt: now() + 300 },
      guarantees: guaranteesFor(op, intent.submission),
      steps,
      providerData: { fixture: 'synthetic' },
    });
  };

  const p: { -readonly [K in keyof SettlementProvider]: SettlementProvider[K] } = {
    descriptor,
    capabilities: (chainId) => {
      checkTarget(chainId, SYNTHETIC_TUSD.address);
      return matrix();
    },
    guarantees: (op, submission, chainId) => {
      if (chainId !== undefined) checkTarget(chainId, SYNTHETIC_TUSD.address);
      gate(op, submission);
      return guaranteesFor(op, submission);
    },
    availability: () => Promise.resolve({ status: 'available', reason: 'synthetic in-process provider', checkedAt: now(), dependsOn: [] }),
    recoveryRequirements: () => RECOVERY,
    checkEligibility: (q) => {
      gate('eligibility-check');
      checkTarget(q.chainId, q.asset);
      return Promise.resolve({ status: o.eligibility ?? 'verified', reason: 'synthetic fixture', source: 'synthetic', checkedAt: now() });
    },
    readBalance: (q) => {
      gate('balance-read');
      checkTarget(q.chainId, q.asset);
      return Promise.resolve({ chainId: q.chainId, asset: q.asset, spendable: 5_000_000n, pending: 0n, blocked: 0n });
    },
    prepareDeposit: prepare('deposit'),
    preparePrivateTransfer: prepare('private-transfer'),
    prepareWithdrawal: prepare('withdrawal'),
    prepareExitToOrigin: prepare('exit-to-origin'),
  };
  for (const c of CAPABILITIES) {
    const m = CAPABILITY_METHOD[c];
    if (m !== null && status[c] === 'unsupported') delete p[m];
  }
  return Object.freeze(p);
}
