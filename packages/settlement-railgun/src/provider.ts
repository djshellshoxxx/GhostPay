import {
  CAPABILITIES, LOCAL_CHAIN_ID, OPERATIONS, SettlementGuard, UINT120_MAX, assertActivated, assertAmountInBounds, assertEligible,
  eligibilityRequirement, fail, feeFromBps, intentDigest, isSettlementError, requireOperation, resolveAsset, validateDescriptor, validateIntent,
  type AssetEntry, type BalanceReport, type Capability, type CapabilityMatrix, type CapabilityReport, type CapabilityStatus, type DataItem,
  type EligibilityResult, type ExternalParty, type FeeAsset, type FeeComponent, type FeeDisclosure, type IntentJournalPort, type JournalRecord,
  type NetworkPolicy, type Observer, type Operation, type OwnerApprovalRecord, type PreparedOperation, type PreparedStep, type PrivacyGuarantees,
  type ProviderAvailability, type ProviderDescriptor, type RecoveryRequirement, type SettlementIntent, type SettlementProvider, type SettlementState,
  type SubmissionMode,
} from '@ghostpay/settlement-provider';
import { decodeEventLog, keccak256 } from 'viem';
import { decodeRailgunAddressFor } from './address.js';
import type { Sha256Port } from './artifacts.js';
import { checkShieldTx, checkTransact, type TransactRules } from './calldata.js';
import { railgunAbi, railgunViewAbi, readAllowance, readNullifierSpent, readReceipt, rpc } from './chain.js';
import { verifyDeployment, type DeploymentCheck, type RailgunDeployment } from './deployment.js';
import { isRailgunError, rgFail, type RailgunErrorReason } from './errors.js';
import {
  checkBalances, checkBroadcasterQuote, checkGas, checkProved, checkShield, checkStatus, type BroadcasterQuote, type ChainReader, type ChainReceipt,
  type GasEstimate, type ProofVerifier, type RailgunBroadcasterPort, type RailgunEnginePort, type UnsignedEvmTransaction,
} from './port.js';
import { assertPoseidonVectors } from './poseidon.js';
import { address, seconds, type Hex } from './util.js';
import { verifyTransactChainState, verifyTransactProof } from './verify.js';

export const RAILGUN_PROVIDER_ID = 'railgun-v2';
export const RAILGUN_PROVIDER_VERSION = '0.1.0';
/** Gas bound added for the ERC-20 `approve` of a deposit (standard ERC-20 approve is far below this). */
export const APPROVAL_GAS_BOUND = 100_000n;
const QUOTE_TTL_SECONDS = 300;
const NATIVE: FeeAsset = Object.freeze({ id: 'native', symbol: 'tETH', decimals: 18 });

export interface RailgunProviderOptions {
  /** The single deployment this instance serves (`validateDeployment` output; 31337 ones are caller-injected). */
  readonly deployment: RailgunDeployment;
  /** Chain and asset allowlist (settlement-provider `createNetworkPolicy`). Off 31337 assets must be owner-approved. */
  readonly policy: NetworkPolicy;
  readonly port: RailgunEnginePort;
  readonly reader: ChainReader;
  /** Trusted Groth16 verifier (e.g. snarkjs `groth16.verify`). Every spend proof goes through it. */
  readonly verifier: ProofVerifier;
  readonly journal: IntentJournalPort;
  /** Encrypts the journal payload (nullifiers, tx digests) before storage; `open` reverses it. Supplied by the integration. */
  readonly seal: (plain: Uint8Array) => Promise<Uint8Array>;
  readonly open: (sealed: Uint8Array) => Promise<Uint8Array>;
  /** Owner approval record; without one `authorize` refuses (PROVIDER_DISABLED). */
  readonly approval?: OwnerApprovalRecord;
  /** Upstream Waku broadcaster client. Without it relayed submission is unsupported; it is never a fallback. */
  readonly broadcaster?: RailgunBroadcasterPort;
  /** Operations to offer (default deposit, private-transfer, withdrawal). */
  readonly operations?: readonly Operation[];
  /** Upper bound for a broadcaster fee, bps of the amount (EP-RG-5; default 100). */
  readonly maxBroadcasterFeeBps?: number;
  readonly eligibilityMaxAgeSeconds?: number;
  /** Confirmations before `confirmed` (default 1 on 31337, 2 elsewhere). */
  readonly minConfirmations?: number;
  readonly clock?: () => number;
  readonly subtle?: Sha256Port | null;
}

export interface ProgressEvent {
  readonly phase: 'sync' | 'prove';
  readonly fraction: number;
}
export interface AuthorizeContext {
  /** Public address that signs and pays gas. Required for self-submission (also the simulation origin). */
  readonly from?: string;
  /** External parties the user explicitly acknowledged (settlement-provider consent rule). */
  readonly acknowledged?: readonly ExternalParty[];
  readonly signal?: AbortSignal;
  readonly onProgress?: (e: ProgressEvent) => void;
}
export interface AuthorizedSubmission {
  readonly intentDigest: string;
  readonly journalVersion: number;
  readonly operation: Operation;
  readonly submission: SubmissionMode;
  /** Unsigned. Self-submission: sign and send in order with the user's wallet. Relayed: hand to the upstream broadcaster client. */
  readonly transactions: readonly UnsignedEvmTransaction[];
  readonly fees: FeeDisclosure;
}
export type ReconcileStatus = 'not-submitted' | 'pending' | 'included' | 'confirmed' | 'failed' | 'needs-scan';
export interface ReconcileResult {
  readonly intentDigest: string;
  readonly status: ReconcileStatus;
  readonly state: SettlementState;
  readonly journalVersion: number;
}

export interface RailgunSettlementProvider extends SettlementProvider {
  readonly deployment: RailgunDeployment;
  /**
   * Checks activation, consent, deployment pins, engine, eligibility and balance; records `authorized`; has the port
   * populate (and prove) the transaction; validates calldata, proof and chain state; records `submitted` BEFORE the
   * unsigned transaction leaves this function. A second call for the same intent is DUPLICATE_AUTHORIZATION.
   */
  authorize(intent: SettlementIntent, ctx?: AuthorizeContext): Promise<AuthorizedSubmission>;
  /** Reads the receipt (if a hash is known) and nullifier state and advances the journal. Required before any retry. */
  reconcile(q: { readonly intentDigest: string; readonly txHash?: string }): Promise<ReconcileResult>;
}

// ---------------------------------------------------------------------------------------------------------------
// Disclosure texts. settlement-provider `assertNoForbiddenClaims` validates every one of them.

const TXT = {
  shield: 'Shield is a public transaction: your public address, the token, the amount and the time are visible on chain.',
  shieldFee: 'The RAILGUN contract deducts its shield fee (read from shieldFee()) from the amount on chain.',
  selfSubmit: 'Self-submission: your public address signs and pays gas, so it is publicly linked to this RAILGUN transaction.',
  poi: 'Private Proof of Innocence: spends need the POI status of your notes from a POI node you configure; that node sees your IP address and request timing. Phase-1 found the documented aggregator unreachable.',
  poiPending: 'Newly shielded funds stay pending until POI verification completes; they cannot be spent before.',
  broadcaster: 'Relayed submission uses the upstream RAILGUN Waku broadcaster network, not a GhostPay service. The broadcaster sees the fee, the token and the timing; Waku peers may see your IP address. Needs your explicit consent and is never used as a fallback.',
  rpc: 'Your RPC provider sees your IP address, the blocks you scan and the transactions you read or send.',
  noTransferFee: 'RAILGUN V2 charges no protocol fee on private transfers (fees apply on shield and unshield only).',
  ghostpayFee: 'No GhostPay service fee is applied: the fee decision (D5) is open.',
  local: 'Local anvil chain 31337 only: synthetic assets, no Private POI requirement.',
  unshield: 'Unshield is visible on chain: the recipient address, the token, the amount and the time are public.',
} as const;

function guaranteeFor(op: Operation, mode: SubmissionMode, local: boolean): PrivacyGuarantees {
  const relayed = mode === 'relayed-submission';
  const vis = (party: Observer, items: DataItem[]) => ({ party, items });
  const rpc = vis('rpc-provider', ['ip-address', 'timing', 'scan-range', ...(relayed ? [] : (['sender-public-address'] as DataItem[]))]);
  const extra = [
    ...(local ? [] : [vis('eligibility-service', ['ip-address', 'timing'])]),
    ...(relayed ? [vis('broadcaster', ['fee-amount', 'asset', 'timing']), vis('p2p-network', ['ip-address', 'timing'])] : []),
  ];
  const assumptions = [
    'Statements follow the upstream contract and engine design and the phase-1 local evidence; no independent audit is implied.',
    'Amount and timing correlation between shields, transfers and unshields remains possible for an observer of the chain.',
    TXT.rpc,
    ...(relayed ? [TXT.broadcaster] : [TXT.selfSubmit]),
    ...(local ? [TXT.local] : [TXT.poi]),
  ];
  if (op === 'deposit') {
    return {
      operation: op, submission: mode, hiddenOnChain: ['recipient-shielded-address'],
      publiclyObservable: ['sender-public-address', 'amount', 'asset', 'timing', 'fee-amount'],
      visibleTo: [rpc, ...extra], assumptions: [TXT.shield, 'The note owner is a Poseidon hash with a random value; the encrypted note is readable with the recipient viewing key.', ...assumptions],
    };
  }
  if (op === 'private-transfer') {
    return {
      operation: op, submission: mode,
      hiddenOnChain: ['amount', 'asset', 'sender-shielded-address', 'recipient-shielded-address', 'sender-recipient-link', ...(relayed ? (['sender-public-address'] as DataItem[]) : [])],
      publiclyObservable: ['timing', ...(relayed ? [] : (['sender-public-address', 'fee-amount'] as DataItem[]))],
      visibleTo: [rpc, vis('recipient', ['amount', 'asset', 'timing']), ...extra], assumptions,
    };
  }
  return {
    operation: op, submission: mode, hiddenOnChain: ['sender-shielded-address'],
    publiclyObservable: ['recipient-public-address', 'amount', 'asset', 'timing', 'fee-amount', ...(relayed ? [] : (['sender-public-address'] as DataItem[]))],
    visibleTo: [rpc, ...extra], assumptions: [TXT.unshield, ...assumptions],
  };
}

// ---------------------------------------------------------------------------------------------------------------

const enc = (v: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(v));
const DEFAULT_OPS: readonly Operation[] = ['deposit', 'private-transfer', 'withdrawal'];

interface Quote {
  readonly intent: SettlementIntent;
  readonly asset: AssetEntry;
  readonly prepared: PreparedOperation;
  readonly gas: GasEstimate;
  readonly broadcaster: BroadcasterQuote | null;
  readonly check: DeploymentCheck;
}

interface JournalPayload {
  readonly v: 1;
  readonly op: Operation;
  readonly tree: number;
  readonly nullifiers: readonly Hex[];
  readonly npk: Hex | null;
  readonly txKeccak: readonly Hex[];
}

/** Port call: transport failures become `reason`; adapter/settlement errors pass through. */
async function call<T>(f: () => Promise<T>, reason: RailgunErrorReason): Promise<T> {
  try {
    return await f();
  } catch (e) {
    if (isSettlementError(e)) throw e;
    return rgFail(reason, 'RAILGUN engine call failed');
  }
}

/**
 * Builds the RAILGUN settlement provider for one pinned deployment. Disabled by default: `authorize` needs an owner
 * approval record; quotes (`prepare*`) are read-only.
 */
export function createRailgunSettlementProvider(o: RailgunProviderOptions): RailgunSettlementProvider {
  assertPoseidonVectors();
  const d = o.deployment;
  const local = d.chainId === LOCAL_CHAIN_ID;
  const ops: readonly Operation[] = o.operations ?? DEFAULT_OPS;
  if (!Array.isArray(ops) || ops.some((x: Operation) => !DEFAULT_OPS.includes(x)) || new Set(ops).size !== ops.length || ops.length === 0) fail('INVALID_INPUT', 'operations must be a non-empty subset of deposit, private-transfer, withdrawal');
  if (!o.policy.chainIds.includes(d.chainId)) fail('INVALID_INPUT', 'network policy does not allow the deployment chain');
  const maxBrBps = o.maxBroadcasterFeeBps ?? 100;
  if (!Number.isInteger(maxBrBps) || maxBrBps < 0 || maxBrBps > 10_000) fail('INVALID_INPUT', 'maxBroadcasterFeeBps must be 0..10000');
  const maxAge = o.eligibilityMaxAgeSeconds ?? 300;
  const minConf = BigInt(o.minConfirmations ?? (local ? 1 : 2));
  if (minConf < 1n) fail('INVALID_INPUT', 'minConfirmations must be at least 1');
  const now = (): number => seconds((o.clock ?? Date.now)());
  const guard = new SettlementGuard(o.journal);
  const relayOffered = !local && o.broadcaster !== undefined;

  const descriptor: ProviderDescriptor = validateDescriptor({
    id: RAILGUN_PROVIDER_ID, family: 'railgun', version: RAILGUN_PROVIDER_VERSION, interfaceVersion: 1, maturity: 'research', enabledByDefault: false,
    chainIds: [d.chainId], maxAmount: UINT120_MAX, eligibilityNotRequiredOn: d.poiRequired ? [] : [d.chainId],
    runtime: ['bigint', 'crypto-random', 'crypto-subtle', 'webassembly'],
    requiredFeeKinds: { deposit: ['protocol-shield'], 'private-transfer': ['protocol-transfer'], withdrawal: ['protocol-unshield'], 'exit-to-origin': [] },
    provenance: [`deployment ${d.id} (${d.status})`, ...d.provenance, 'Railgun-Privacy/contract @36bcf5ed', '@railgun-community/wallet 11.3.5, engine 9.9.1 (W1 harness)'],
  });

  const rep = (capability: Capability, status: CapabilityStatus, reason: string, disclosures: string[] = [], externalServices: ExternalParty[] = [], submissionModes: SubmissionMode[] = []): CapabilityReport =>
    ({ capability, status, reason, disclosures, externalServices, submissionModes });
  const spendModes: SubmissionMode[] = relayOffered ? ['self-submission', 'relayed-submission'] : ['self-submission'];
  const spendServices: ExternalParty[] = local ? [] : ['eligibility-service'];
  const spendStatus: CapabilityStatus = local ? 'supported' : 'requires-external-service';
  const spendDisclosures = local ? [TXT.local] : [TXT.poi, TXT.poiPending];

  const ownMatrix: CapabilityMatrix = Object.freeze({
    deposit: ops.includes('deposit') ? rep('deposit', 'supported', 'Shield an ERC-20 test token into RAILGUN from your public wallet.', [TXT.shield, TXT.shieldFee, TXT.selfSubmit], [], ['self-submission'])
      : rep('deposit', 'unsupported', 'Not offered by this instance.'),
    'private-transfer': ops.includes('private-transfer') ? rep('private-transfer', spendStatus, 'Private transfer to a 0zk address with a locally generated proof.', [...spendDisclosures, TXT.noTransferFee], spendServices, spendModes)
      : rep('private-transfer', 'unsupported', 'Not offered by this instance.'),
    withdrawal: ops.includes('withdrawal') ? rep('withdrawal', spendStatus, 'Unshield to a public 0x address with a locally generated proof.', [...spendDisclosures, TXT.unshield], spendServices, spendModes)
      : rep('withdrawal', 'unsupported', 'Not offered by this instance.'),
    'exit-to-origin': rep('exit-to-origin', 'unsupported', 'Unshield-to-origin is not implemented by this adapter.'),
    'balance-read': rep('balance-read', 'supported', 'Balances per POI bucket from the local RAILGUN engine after a scan.', [TXT.rpc]),
    'eligibility-check': local ? rep('eligibility-check', 'supported', 'No Private POI requirement on the local chain: reports not-required.', [TXT.local])
      : rep('eligibility-check', 'requires-external-service', 'Private POI status from a POI node you configure.', [TXT.poi], ['eligibility-service']),
    'self-submission': rep('self-submission', 'supported', 'Your own wallet signs and sends the unsigned transaction.', [TXT.selfSubmit]),
    'relayed-submission': relayOffered ? rep('relayed-submission', 'requires-external-service', 'Upstream Waku broadcaster submits and pays gas for a fee note.', [TXT.broadcaster], ['broadcaster', 'p2p-network'])
      : rep('relayed-submission', 'unsupported', local ? 'No broadcaster network on the local chain.' : 'No broadcaster client configured.'),
  } satisfies Record<Capability, CapabilityReport>);
  const noneMatrix = Object.freeze(Object.fromEntries(CAPABILITIES.map((c) => [c, rep(c, 'unsupported', 'Chain not served by this provider instance.')]))) as CapabilityMatrix;
  const capabilities = (chainId: number): CapabilityMatrix => (chainId === d.chainId ? ownMatrix : noneMatrix);
  const offered = (op: Operation, mode: SubmissionMode): boolean => {
    const r = ownMatrix[op];
    return r.status !== 'unsupported' && r.status !== 'blocked' && r.submissionModes.includes(mode);
  };
  const guarantees = (op: Operation, mode: SubmissionMode): PrivacyGuarantees => {
    if (!OPERATIONS.includes(op) || !offered(op, mode)) return fail('CAPABILITY_UNSUPPORTED', `${String(op)} with ${String(mode)} is not offered`);
    return guaranteeFor(op, mode, local);
  };

  const assetFor = (chainId: number, a: string): AssetEntry => {
    if (chainId !== d.chainId) fail('PROVIDER_CHAIN_UNSUPPORTED', `provider instance does not serve chain ${String(chainId)}`);
    return resolveAsset(o.policy, descriptor, chainId, a);
  };
  const recipientCheck = (intent: SettlementIntent): bigint | Hex => {
    if (intent.operation === 'withdrawal') {
      const to = address(intent.recipient, 'ADDRESS_INVALID', 'withdrawal recipient');
      if (BigInt(to) === 0n || to === d.proxy) rgFail('ADDRESS_INVALID', 'withdrawal recipient must be a usable 0x address');
      return to;
    }
    return decodeRailgunAddressFor(intent.recipient, intent.chainId).masterPublicKey;
  };

  async function quote(op: Operation, raw: SettlementIntent): Promise<Quote> {
    const intent = validateIntent(raw);
    if (intent.providerId !== descriptor.id) fail('INVALID_INPUT', 'intent is for another provider');
    if (intent.operation !== op) fail('INVALID_INPUT', 'intent operation does not match the call');
    const asset = assetFor(intent.chainId, intent.asset);
    assertAmountInBounds(intent.amount, descriptor.maxAmount);
    const t = now();
    if (t >= intent.expiresAt) fail('QUOTE_EXPIRED', 'intent has expired');
    if (!offered(op, intent.submission)) fail('CAPABILITY_UNSUPPORTED', `${op} with ${intent.submission} is not offered`);
    recipientCheck(intent);
    const check = await verifyDeployment(o.reader, d);
    const relayed = intent.submission === 'relayed-submission';
    const gas = checkGas(await call(() => o.port.estimateGas({
      operation: op === 'deposit' ? 'shield' : op === 'withdrawal' ? 'unshield' : 'transfer', chainId: d.chainId, token: asset.address as Hex,
      amount: intent.amount, recipient: intent.recipient, sendWithPublicWallet: !relayed,
    }), 'WALLET_UNAVAILABLE'));
    let br: BroadcasterQuote | null = null;
    if (relayed) {
      const b = o.broadcaster ?? rgFail('BROADCASTER_UNAVAILABLE', 'no broadcaster client');
      br = checkBroadcasterQuote(await call(() => b.quote({ chainId: d.chainId, token: asset.address as Hex, gasLimit: gas.gasLimit }), 'BROADCASTER_UNAVAILABLE'));
      if (br.expiresAt <= t) rgFail('QUOTE_EXPIRED', 'broadcaster quote expired');
      if (br.feeAmount * 10_000n > BigInt(maxBrBps) * intent.amount) rgFail('BROADCASTER_FEE_TOO_HIGH', 'broadcaster fee above the configured limit');
      decodeRailgunAddressFor(br.railgunAddress, d.chainId);
    }
    const token: FeeAsset = { id: asset.address, symbol: asset.symbol, decimals: asset.decimals };
    const comp = (kind: FeeComponent['kind'], amount: FeeComponent['amount'], extra: Partial<FeeComponent> = {}): FeeComponent =>
      ({ kind, payer: 'sender', asset: token, amount, deductedFromAmount: false, source: 'quote', ...extra });
    const components: FeeComponent[] = [];
    let deducted = 0n;
    if (op === 'deposit' || op === 'withdrawal') {
      const bps = op === 'deposit' ? check.shieldFeeBps : check.unshieldFeeBps;
      const fee = feeFromBps(intent.amount, bps, 'floor');
      deducted = fee;
      components.push(comp(op === 'deposit' ? 'protocol-shield' : 'protocol-unshield', { kind: 'exact', value: fee }, { bps, deductedFromAmount: true, source: 'on-chain-read' }));
    } else {
      components.push(comp('protocol-transfer', { kind: 'exact', value: 0n }, { bps: 0, deductedFromAmount: true }));
    }
    const gasMax = (gas.gasLimit + (op === 'deposit' ? APPROVAL_GAS_BOUND : 0n)) * gas.maxFeePerGas;
    components.push(comp('network-gas', relayed ? { kind: 'exact', value: 0n } : { kind: 'bounded', min: 0n, max: gasMax }, { asset: NATIVE, source: 'estimate' }));
    if (br !== null) components.push(comp('broadcaster', { kind: 'exact', value: br.feeAmount }));
    components.push(comp('ghostpay-service', { kind: 'exact', value: 0n }));
    const fees: FeeDisclosure = {
      asset: token, grossAmount: intent.amount, netAmount: intent.amount - deducted, components,
      expiresAt: Math.min(intent.expiresAt, t + QUOTE_TTL_SECONDS, br === null ? Number.MAX_SAFE_INTEGER : br.expiresAt),
    };
    const steps: PreparedStep[] = op === 'deposit'
      ? [
          { kind: 'evm-transaction', description: 'ERC-20 approve(pinned RAILGUN proxy, exact amount) from your public wallet, when the allowance is short.' },
          { kind: 'signature', description: 'Shield key signature by your public wallet, requested by the RAILGUN engine.' },
          { kind: 'evm-transaction', description: 'RAILGUN shield() sent from your public wallet.' },
        ]
      : [
          { kind: 'proof', description: 'Groth16 proof generated on this device by the RAILGUN engine, then verified against the pinned key.' },
          { kind: 'evm-transaction', description: relayed ? 'transact() handed to the upstream broadcaster you chose.' : 'transact() signed and sent by your public wallet.' },
        ];
    const prepared: PreparedOperation = {
      intentDigest: await intentDigest(intent), operation: op, submission: intent.submission, fees, guarantees: guaranteeFor(op, intent.submission, local), steps,
      providerData: {
        deploymentId: d.id, deploymentStatus: d.status, proxy: d.proxy, blockNumber: check.blockNumber.toString(), shieldFeeBps: String(check.shieldFeeBps),
        unshieldFeeBps: String(check.unshieldFeeBps), ghostpayServiceFee: 'not applied (D5 open)',
      },
    };
    return { intent, asset, prepared, gas, broadcaster: br, check };
  }

  async function checkEligibility(q: { readonly chainId: number; readonly asset: string; readonly amount: bigint }): Promise<EligibilityResult> {
    const asset = assetFor(q.chainId, q.asset);
    assertAmountInBounds(q.amount, descriptor.maxAmount);
    const t = now();
    const r = (status: EligibilityResult['status'], reason: string, source: string): EligibilityResult => ({ status, reason, source, checkedAt: t });
    if (!d.poiRequired) return r('not-required', 'This deployment has no Private POI requirement.', `deployment:${d.id}`);
    let node: unknown;
    try {
      node = await o.port.poiNodeStatus(d.chainId);
    } catch {
      node = 'unreachable';
    }
    if (node !== 'reachable') return r('unavailable', 'No reachable Private POI node is configured.', 'poi-node');
    let b;
    try {
      b = checkBalances(await o.port.balances({ chainId: d.chainId, token: asset.address as Hex }));
    } catch {
      return r('unavailable', 'RAILGUN engine balances are unavailable.', 'railgun-engine');
    }
    const pending = b.ShieldPending + b.ProofSubmitted + b.MissingInternalPOI + b.MissingExternalPOI;
    if (b.Spendable >= q.amount) return r('verified', 'Enough balance has a valid POI status.', 'railgun-engine:poi-buckets');
    if (b.Spendable + pending >= q.amount) return r('pending', 'Part of the balance is still waiting for POI verification.', 'railgun-engine:poi-buckets');
    if (b.ShieldBlocked > 0n) return r('blocked', 'Part of the balance is blocked by the POI list.', 'railgun-engine:poi-buckets');
    return r('unavailable', 'Not enough private balance in any POI state.', 'railgun-engine:poi-buckets');
  }

  async function readBalance(q: { readonly chainId: number; readonly asset: string }): Promise<BalanceReport> {
    const asset = assetFor(q.chainId, q.asset);
    const b = checkBalances(await call(() => o.port.balances({ chainId: d.chainId, token: asset.address as Hex }), 'WALLET_UNAVAILABLE'));
    return {
      chainId: d.chainId, asset: asset.address, spendable: b.Spendable, blocked: b.ShieldBlocked,
      pending: b.ShieldPending + b.ProofSubmitted + b.MissingInternalPOI + b.MissingExternalPOI,
    };
  }

  async function availability(chainId: number): Promise<ProviderAvailability> {
    const t = now();
    const dependsOn: ExternalParty[] = ['rpc-provider', 'artifact-host', ...(local ? [] : (['eligibility-service'] as ExternalParty[])), ...(relayOffered ? (['broadcaster', 'p2p-network'] as ExternalParty[]) : [])];
    const out = (status: ProviderAvailability['status'], reason: string): ProviderAvailability => ({ status, reason, checkedAt: t, dependsOn });
    if (chainId !== d.chainId) return out('unavailable', 'This provider instance does not serve that chain.');
    try {
      await verifyDeployment(o.reader, d);
    } catch (e) {
      return out('unavailable', `Pinned deployment check failed (${isRailgunError(e) ? e.reason : 'error'}).`);
    }
    try {
      if (!checkStatus(await o.port.status()).ready) return out('unavailable', 'RAILGUN engine is not ready.');
    } catch {
      return out('unavailable', 'RAILGUN engine is unavailable.');
    }
    if (!local) {
      const node = await o.port.poiNodeStatus(d.chainId).catch(() => 'unreachable');
      if (node !== 'reachable') return out('degraded', 'No reachable Private POI node: spends wait until POI status can be read.');
    }
    return out('available', 'Pinned deployment verified and engine ready.');
  }

  const recoveryRequirements = (): readonly RecoveryRequirement[] => [
    { id: 'railgun-mnemonic', kind: 'secret-material', description: 'RAILGUN wallet mnemonic held by the engine port (synthetic only in this mission), backed up offline.', mandatory: true, offlineCapable: true },
    { id: 'wallet-creation-block', kind: 'local-record', description: 'Block the RAILGUN wallet was created at, a scan start hint.', mandatory: false, offlineCapable: true },
    { id: 'intent-journal', kind: 'local-record', description: 'Sealed intent journal: needed to reconcile submitted transactions before any retry.', mandatory: true, offlineCapable: true },
    { id: 'note-set', kind: 'chain-state', description: 'Notes rebuilt by scanning RAILGUN contract events from the creation block.', mandatory: true, offlineCapable: false },
    ...(local ? [] : [{ id: 'poi-status', kind: 'external-service' as const, description: 'Private POI status of your notes from a POI node, required before spends.', mandatory: true, offlineCapable: false }]),
  ];

  // ------------------------------------------------------------------------------------------------- authorize

  const seal = async (p: JournalPayload): Promise<Uint8Array> => {
    const s = await call(() => o.seal(enc(p)), 'WALLET_UNAVAILABLE');
    if (!(s instanceof Uint8Array)) rgFail('PORT_OUTPUT_INVALID', 'sealed payload must be bytes');
    return s;
  };
  const stub = (op: Operation): JournalPayload => ({ v: 1, op, tree: 0, nullifiers: [], npk: null, txKeccak: [] });

  async function engineReady(signal: AbortSignal): Promise<bigint> {
    if (signal.aborted) rgFail('ABORTED', 'aborted');
    const s = checkStatus(await call(() => o.port.status(), 'WALLET_UNAVAILABLE'));
    if (!s.ready) rgFail('WALLET_UNAVAILABLE', 'RAILGUN engine is not ready');
    if (s.chainId !== d.chainId || s.proxy !== d.proxy || s.poiRequired !== d.poiRequired) rgFail('ENGINE_MISMATCH', 'RAILGUN engine is configured for another deployment');
    const w = await call(() => o.port.walletAddress(), 'WALLET_UNAVAILABLE');
    return decodeRailgunAddressFor(w, d.chainId).masterPublicKey;
  }

  async function authorize(raw: SettlementIntent, ctx: AuthorizeContext = {}): Promise<AuthorizedSubmission> {
    // Activation and chain binding come first: a disabled provider makes no port or chain call.
    const pre = validateIntent(raw);
    if (pre.chainId !== d.chainId) fail('PROVIDER_CHAIN_UNSUPPORTED', `provider instance does not serve chain ${String(pre.chainId)}`);
    assertActivated(descriptor, pre.chainId, o.approval, now());
    const op = pre.operation;
    const q = await quote(op, raw);
    const { intent } = q;
    requireOperation(provider, intent.chainId, op, intent.submission, ctx.acknowledged ?? []);
    const signal = ctx.signal ?? new AbortController().signal;
    const progress = ctx.onProgress ?? (() => undefined);
    const self = intent.submission === 'self-submission';
    const from = self ? address(ctx.from, 'ADDRESS_INVALID', 'submitting address') : undefined;
    const senderMpk = await engineReady(signal);
    const token = q.asset.address as Hex;
    const digest = q.prepared.intentDigest;

    if (op === 'deposit') {
      const recipientMpk = recipientCheck(intent) as bigint;
      const rec = await guard.acquire(digest, await seal(stub(op)));
      try {
        const pop = checkShield(await call(() => o.port.populateShield({ chainId: d.chainId, token, amount: intent.amount, recipient: intent.recipient, from: from as Hex }), 'WALLET_UNAVAILABLE'), d.chainId);
        const req = checkShieldTx(pop.shield, pop.approval, pop.random, { chainId: d.chainId, proxy: d.proxy, token, amount: intent.amount, recipientMasterPublicKey: recipientMpk });
        const txs = pop.approval === null ? [pop.shield] : [pop.approval, pop.shield];
        assertGas(txs, q);
        if (pop.approval === null && (await readAllowance(o.reader, token, from as Hex, d.proxy)) < intent.amount) rgFail('CALLDATA_INVALID', 'allowance is short and no approval was populated');
        await verifyDeployment(o.reader, d);
        const sub = await guard.advance(digest, rec.version, 'submitted', await seal({ ...stub(op), npk: req.preimage.npk.toLowerCase() as Hex, txKeccak: txs.map((x) => keccak256(x.data)) }));
        return Object.freeze({ intentDigest: digest, journalVersion: sub.version, operation: op, submission: intent.submission, transactions: Object.freeze(txs), fees: q.prepared.fees });
      } catch (e) {
        await guard.advance(digest, rec.version, 'failed', await seal(stub(op)));
        throw e;
      }
    }

    // Spends: sync, eligibility, balance, then the write-ahead record.
    try {
      await o.port.sync({ chainId: d.chainId, signal, onProgress: (f) => progress({ phase: 'sync', fraction: f }) });
    } catch {
      return rgFail(signal.aborted ? 'ABORTED' : 'SYNC_FAILED', signal.aborted ? 'aborted' : 'RAILGUN scan failed');
    }
    if (signal.aborted) rgFail('ABORTED', 'aborted');
    const elig = await checkEligibility({ chainId: intent.chainId, asset: intent.asset, amount: intent.amount });
    assertEligible(elig, eligibilityRequirement(descriptor, intent.chainId), now(), maxAge);
    const bal = checkBalances(await call(() => o.port.balances({ chainId: d.chainId, token }), 'WALLET_UNAVAILABLE'));
    const br = q.broadcaster;
    if (bal.Spendable < intent.amount + (br?.feeAmount ?? 0n)) rgFail('INSUFFICIENT_BALANCE', 'spendable private balance is below the amount plus fees');

    let rec: JournalRecord = await guard.acquire(digest, await seal(stub(op)));
    rec = await guard.advance(digest, rec.version, 'proving', rec.payload);
    const common = {
      chainId: d.chainId, token, amount: intent.amount, sendWithPublicWallet: self, gas: { maxFeePerGas: q.gas.maxFeePerGas, maxPriorityFeePerGas: q.gas.maxPriorityFeePerGas },
      signal, onProgress: (p: number) => progress({ phase: 'prove', fraction: Math.min(1, Math.max(0, p / 100)) }),
      ...(br === null ? {} : { broadcasterFee: { token, amount: br.feeAmount, recipient: br.railgunAddress }, minGasPrice: br.minGasPrice }),
    };
    let raw2: unknown;
    try {
      raw2 = op === 'private-transfer' ? await o.port.proveTransfer({ ...common, recipient: intent.recipient }) : await o.port.proveUnshield({ ...common, recipient: recipientCheck(intent) as Hex });
      if (signal.aborted) throw new Error('aborted');
    } catch {
      const aborted = signal.aborted;
      await guard.advance(digest, rec.version, aborted ? 'abandoned' : 'failed', await seal(stub(op)));
      return rgFail(aborted ? 'ABORTED' : 'PROOF_GENERATION_FAILED', aborted ? 'aborted' : 'proof generation failed');
    }
    // Still `proving` until the proof is verified: a refused proof moves proving -> failed.
    try {
      const proved = checkProved(raw2, d.chainId);
      const rules: TransactRules = {
        kind: op === 'private-transfer' ? 'transfer' : 'unshield', chainId: d.chainId, proxy: d.proxy, token, amount: intent.amount,
        minGasPrice: br?.minGasPrice ?? 0n, shapes: Object.keys(d.artifacts), senderMasterPublicKey: senderMpk,
        ...(op === 'private-transfer' ? { recipientMasterPublicKey: recipientCheck(intent) as bigint } : { unshieldTo: recipientCheck(intent) as Hex }),
        ...(br === null ? {} : { broadcasterFee: { masterPublicKey: decodeRailgunAddressFor(br.railgunAddress, d.chainId).masterPublicKey, amount: br.feeAmount } }),
      };
      const checked = checkTransact(proved.transaction, proved, rules);
      if (self) assertGas([proved.transaction], q);
      await verifyTransactProof({ port: o.port, reader: o.reader, verifier: o.verifier, ...(o.subtle === undefined ? {} : { subtle: o.subtle }) }, d, checked);
      await verifyDeployment(o.reader, d);
      await verifyTransactChainState(o.reader, d.proxy, checked, from, proved.transaction.data);
      rec = await guard.advance(digest, rec.version, 'proved', rec.payload);
      const sub = await guard.advance(digest, rec.version, 'submitted', await seal({
        ...stub(op), tree: checked.transaction.boundParams.treeNumber, nullifiers: checked.nullifiers, txKeccak: [keccak256(proved.transaction.data)],
      }));
      return Object.freeze({ intentDigest: digest, journalVersion: sub.version, operation: op, submission: intent.submission, transactions: Object.freeze([proved.transaction]), fees: q.prepared.fees });
    } catch (e) {
      if (rec.state === 'proving') await guard.advance(digest, rec.version, 'failed', await seal(stub(op)));
      throw e;
    }
  }

  /** The populated gas must stay inside the disclosed network-gas upper bound. */
  function assertGas(txs: readonly UnsignedEvmTransaction[], q: Quote): void {
    const c = q.prepared.fees.components.find((x) => x.kind === 'network-gas');
    const max = c?.amount.kind === 'bounded' ? c.amount.max : 0n;
    if (txs.reduce((s, x) => s + x.gasLimit * x.maxFeePerGas, 0n) > max) rgFail('AMOUNT_MISMATCH', 'populated gas exceeds the disclosed upper bound');
  }

  // ------------------------------------------------------------------------------------------------- reconcile

  async function openPayload(r: JournalRecord): Promise<JournalPayload> {
    try {
      const p = JSON.parse(new TextDecoder().decode(await o.open(r.payload))) as JournalPayload;
      if (p.v !== 1 || !OPERATIONS.includes(p.op) || !Array.isArray(p.nullifiers) || !Array.isArray(p.txKeccak) || !Number.isSafeInteger(p.tree)) throw new Error('shape');
      return p;
    } catch {
      return fail('INVALID_INPUT', 'journal payload unreadable');
    }
  }

  /** Whether the receipt carries this intent's effect: our nullifiers (transact) or our note (shield) from the proxy. */
  function receiptMatches(rc: ChainReceipt, p: JournalPayload): boolean {
    if (rc.to === null || rc.to !== d.proxy) return false;
    const mine = rc.logs.filter((l) => l.address === d.proxy);
    if (p.op === 'deposit') {
      return mine.some((l) => {
        try {
          const ev = decodeEventLog({ abi: railgunAbi, eventName: 'Shield', data: l.data, topics: l.topics as [Hex] });
          return ev.args?.commitments.some((c) => c.npk.toLowerCase() === p.npk) === true;
        } catch {
          return false;
        }
      });
    }
    const seen = new Set<string>();
    for (const l of mine) {
      try {
        const ev = decodeEventLog({ abi: railgunViewAbi, eventName: 'Nullified', data: l.data, topics: l.topics as [Hex] });
        const a = ev.args;
        if (a !== undefined && BigInt(a.treeNumber) === BigInt(p.tree)) a.nullifier.forEach((n) => seen.add(n.toLowerCase()));
      } catch {
        /* other events */
      }
    }
    return p.nullifiers.length > 0 && p.nullifiers.every((n) => seen.has(n));
  }

  async function reconcile(q: { readonly intentDigest: string; readonly txHash?: string }): Promise<ReconcileResult> {
    let cur = await call(() => o.journal.get(q.intentDigest), 'WALLET_UNAVAILABLE');
    if (cur === undefined) return fail('INVALID_INPUT', 'no authorization recorded for this intent');
    const out = (status: ReconcileStatus, r: JournalRecord): ReconcileResult => Object.freeze({ intentDigest: q.intentDigest, status, state: r.state, journalVersion: r.version });
    if (cur.state !== 'submitted' && cur.state !== 'included') {
      return out(cur.state === 'confirmed' ? 'confirmed' : cur.state === 'failed' ? 'failed' : 'not-submitted', cur);
    }
    const p = await openPayload(cur);
    await verifyDeployment(o.reader, d);
    const hash = q.txHash === undefined ? undefined : (q.txHash.toLowerCase() as Hex);
    if (hash !== undefined && !/^0x[0-9a-f]{64}$/.test(hash)) fail('INVALID_INPUT', 'transaction hash');
    const rc = hash === undefined ? null : await readReceipt(o.reader, hash);
    if (rc !== null && rc.transactionHash !== hash) rgFail('RECEIPT_INVALID', 'receipt is for another transaction');
    const spent = async (): Promise<boolean> => {
      for (const n of p.nullifiers) if (await readNullifierSpent(o.reader, d.proxy, BigInt(p.tree), n)) return true;
      return false;
    };
    const step = async (to: SettlementState): Promise<JournalRecord> => (cur = await guard.advance(q.intentDigest, (cur as JournalRecord).version, to, (cur as JournalRecord).payload, { reconciled: true }));

    if (rc !== null && rc.status === 'success') {
      if (!receiptMatches(rc, p)) rgFail('RECEIPT_INVALID', 'receipt does not carry this intent\'s nullifiers or note');
      const block = await rpc(() => o.reader.getBlockNumber());
      if (cur.state === 'submitted') await step('included');
      if (block - rc.blockNumber + 1n >= minConf) return out('confirmed', await step('confirmed'));
      return out('included', cur);
    }
    if (rc !== null) {
      if (rc.to !== d.proxy) rgFail('RECEIPT_INVALID', 'receipt is not a RAILGUN proxy transaction');
      if (p.op !== 'deposit' && (await spent())) return out('needs-scan', cur);
      return out('failed', await step('failed'));
    }
    // No receipt (unknown hash, not mined, or dropped): nullifier state decides whether a retry could double-spend.
    if (p.op !== 'deposit' && (await spent())) return out('needs-scan', cur);
    if (cur.state === 'included') return out('pending', await step('submitted'));
    return out('pending', cur);
  }

  const provider: RailgunSettlementProvider = {
    descriptor, deployment: d, capabilities, guarantees, availability, recoveryRequirements, checkEligibility, readBalance, authorize, reconcile,
    ...(ops.includes('deposit') ? { prepareDeposit: async (i: SettlementIntent) => (await quote('deposit', i)).prepared } : {}),
    ...(ops.includes('private-transfer') ? { preparePrivateTransfer: async (i: SettlementIntent) => (await quote('private-transfer', i)).prepared } : {}),
    ...(ops.includes('withdrawal') ? { prepareWithdrawal: async (i: SettlementIntent) => (await quote('withdrawal', i)).prepared } : {}),
  };
  return Object.freeze(provider);
}
