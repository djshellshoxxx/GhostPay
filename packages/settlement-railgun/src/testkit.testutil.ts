import { railgunAbi } from '@ghostpay/external-pools-railgun';
import {
  InMemoryIntentJournal, SYNTHETIC_NOW, SYNTHETIC_TUSD, SettlementGuard, createNetworkPolicy, type NetworkPolicy, type Operation, type PreparedOperation,
  type SettlementIntent,
} from '@ghostpay/settlement-provider';
import { decodeFunctionData, encodeAbiParameters, encodeEventTopics, encodeFunctionData, encodeFunctionResult, keccak256, type Abi, type AbiParameter } from 'viem';
import { officialArtifactPins } from './artifacts.js';
import { decodeRailgunAddress } from './address.js';
import { approvalCalldata, decodeTransact, type RailgunTransaction, type ShieldRules, type TransactRules } from './calldata.js';
import { isRailgunError } from './errors.js';
import { EIP1967_IMPLEMENTATION_SLOT, RAILGUN_PAUSED_SLOT, erc20ViewAbi, railgunViewAbi } from './chain.js';
import { railgunDeploymentDigest, validateDeployment, type RailgunDeployment } from './deployment.js';
import { CAPTURE, type CapturedSpend, type CapturedTx } from './fixtures.testutil.js';
import type {
  BucketBalances, ChainLog, ChainReader, ChainReceipt, ChainTransaction, ProofVerifier, ProvedTransact, RailgunEnginePort, SnarkjsProof, UnsignedEvmTransaction,
} from './port.js';
import {
  RAILGUN_PROVIDER_VERSION, createRailgunSettlementProvider, type AuthorizeContext, type AuthorizedSubmission, type RailgunProviderOptions, type RailgunRecoveryState,
  type RailgunSettlementProvider,
} from './provider.js';
import {
  buildInventory, confirmRailgunBackup, decodeInventory, encodeInventory, intentClass, railgunWalletFingerprint, type InventoryIntent, type VerifiedRailgunInventory,
} from './recovery/index.js';
import { toBytes32, type Hex } from './util.js';

/** Synthetic runtime code for the fake chain (the anvil capture pins real hashes; the fake serves these). */
export const PROXY_CODE: Hex = '0x60806040526004361061001e5760003560e01c80635c60da1b14610023575b600080fd';
export const IMPL_CODE: Hex = '0x608060405234801561001057600080fd5b50600436106100365760003560e01c8063';

export const lower = (s: string): Hex => s.toLowerCase() as Hex;
export const PROXY = lower(CAPTURE.deployment.proxy);
export const IMPL = lower(CAPTURE.deployment.implementation);
export const TOKEN = lower(CAPTURE.token.address);
export const EXIT = lower(CAPTURE.eoas.exit);
export const SUBMITTER = lower(CAPTURE.eoas.submitter);
export const PAYER_0ZK = CAPTURE.wallets.payer.railgunAddress;
export const PAYEE_0ZK = CAPTURE.wallets.payee.railgunAddress;
/** Public EOA that signed the captured shield (the deposit submitter). */
export const DEPOSITOR = lower(CAPTURE.eoas.payer);
/** shared-models 8.2.3 `POI_REQUIRED_LISTS[0].key` (dist/models/proof-of-innocence.js L37-44). */
export const POI_LIST_KEY = 'efc6ddb59c098a13fb2b618fdae94c1c3a807abc8fb1837c93620c9143ee9e88';
export const PIN_01X02 = officialArtifactPins()['01x02'] as NonNullable<ReturnType<typeof officialArtifactPins>[string]>;

export function syntheticDeployment(over: Record<string, unknown> = {}): RailgunDeployment {
  return validateDeployment({
    id: 'anvil-synthetic', chainId: 31337, proxy: PROXY, proxyCodeHash: keccak256(PROXY_CODE), implementation: IMPL, implementationCodeHash: keccak256(IMPL_CODE),
    shieldFeeBpsMax: 25, unshieldFeeBpsMax: 25, artifacts: { '01x02': PIN_01X02 }, poiRequired: false, status: 'synthetic',
    provenance: ['packages/settlement-railgun/src/fixtures/anvil-capture.json (local anvil, unmodified upstream contracts)'], ...over,
  });
}

export const toUnsigned = (t: CapturedTx, chainId = 31337): UnsignedEvmTransaction => ({
  chainId, to: lower(t.to), data: t.data, value: BigInt(t.value), gasLimit: BigInt(t.gasLimit), maxFeePerGas: BigInt(t.maxFeePerGas),
  maxPriorityFeePerGas: BigInt(t.maxPriorityFeePerGas),
});

function proved(s: CapturedSpend, roles: readonly ('recipient' | 'change')[]): ProvedTransact {
  return {
    transaction: toUnsigned(s.transaction), nullifiers: s.nullifiers.map(lower),
    outputs: s.outputs.map((o, i) => ({ role: roles[i] as 'recipient', commitmentIndex: o.index, random: lower(o.random), value: BigInt(o.value) })),
  };
}
export const transferProved = (): ProvedTransact => proved(CAPTURE.transfer, ['recipient', 'change']);
export const unshieldProved = (): ProvedTransact => proved(CAPTURE.unshield, ['change']);

const big = (v: string): bigint => BigInt(v);
export function onChainVkeyResult() {
  const v = CAPTURE.onchainVkey01x02;
  const g2 = (p: { x: string[]; y: string[] }) => ({ x: [big(p.x[0] as string), big(p.x[1] as string)] as const, y: [big(p.y[0] as string), big(p.y[1] as string)] as const });
  return {
    artifactsIPFSHash: v.artifactsIPFSHash, alpha1: { x: big(v.alpha1.x), y: big(v.alpha1.y) }, beta2: g2(v.beta2), gamma2: g2(v.gamma2), delta2: g2(v.delta2),
    ic: v.ic.map((p) => ({ x: big(p.x), y: big(p.y) })),
  };
}

const FAKE_ABI = [...railgunViewAbi, ...erc20ViewAbi, ...railgunAbi] as const satisfies Abi;
const LOOSE_ABI: Abi = FAKE_ABI;

/** In-memory read-only chain. Every behaviour a test needs to break is a public field. */
export class FakeChain implements ChainReader {
  public chainId = 31337;
  public block = 1000n;
  public code = new Map<string, Hex>([[PROXY, PROXY_CODE], [IMPL, IMPL_CODE]]);
  public storage = new Map<string, Hex>([[`${PROXY}:${EIP1967_IMPLEMENTATION_SLOT}`, toBytes32(BigInt(IMPL))], [`${PROXY}:${RAILGUN_PAUSED_SLOT}`, toBytes32(0n)]]);
  public fees = { shieldFee: 25n, unshieldFee: 25n };
  public roots = new Set<string>([`0:${lower(CAPTURE.transfer.merkleRootAtSubmit)}`, `0:${lower(unshieldRoot())}`]);
  public spent = new Set<string>();
  public allowance = 0n;
  /** ERC-20 `balanceOf()` of every address. */
  public tokenBalance = 10n ** 30n;
  /** Tokens on the RAILGUN `tokenBlocklist`. */
  public blocked = new Set<string>();
  public vkey: ReturnType<typeof onChainVkeyResult> | null = onChainVkeyResult();
  public receipts = new Map<string, unknown>();
  public simulateOk = true;
  public down = new Set<keyof ChainReader | 'view'>();
  public garbage = new Set<string>();
  public calls: { readonly to: Hex; readonly data: Hex; readonly from?: Hex }[] = [];
  /** ERC-20 `decimals()` per token. */
  public decimals = new Map<string, number>([[TOKEN, CAPTURE.token.decimals], [SYNTHETIC_TUSD.address, SYNTHETIC_TUSD.decimals]]);
  /** `eth_estimateGas` per target (default {@link gasDefault}); `null` = the call would revert. */
  public gasEstimates = new Map<string, bigint | null>([[TOKEN, 46_000n]]);
  public gasDefault: bigint | null = 1_000_000n;
  public estimates: { readonly to: Hex; readonly from: Hex }[] = [];
  /** Transactions by hash (the three captured ones by default). */
  public txs = new Map<string, unknown>(capturedTransactions());
  public logQueries: { readonly fromBlock: bigint; readonly toBlock: bigint }[] = [];

  private gate(m: keyof ChainReader | 'view'): void {
    if (this.down.has(m)) throw new Error('connection refused');
  }
  public getChainId(): Promise<number> {
    this.gate('getChainId');
    return Promise.resolve(this.chainId);
  }
  public getBlockNumber(): Promise<bigint> {
    this.gate('getBlockNumber');
    return Promise.resolve(this.block);
  }
  public getCode(a: Hex): Promise<Hex> {
    this.gate('getCode');
    return Promise.resolve(this.code.get(a.toLowerCase()) ?? '0x');
  }
  public getStorageAt(a: Hex, slot: Hex): Promise<Hex> {
    this.gate('getStorageAt');
    return Promise.resolve(this.storage.get(`${a.toLowerCase()}:${slot}`) ?? toBytes32(0n));
  }
  public estimateGas(req: { readonly to: Hex; readonly data: Hex; readonly from: Hex }): Promise<bigint> {
    this.estimates.push({ to: req.to, from: req.from });
    this.gate('estimateGas');
    const g = this.gasEstimates.has(req.to.toLowerCase()) ? this.gasEstimates.get(req.to.toLowerCase()) : this.gasDefault;
    return g === null || g === undefined ? Promise.reject(new Error('execution reverted')) : Promise.resolve(g);
  }
  public getTransaction(h: Hex): Promise<ChainTransaction | null> {
    this.gate('getTransaction');
    return Promise.resolve((this.txs.get(h.toLowerCase()) ?? null) as ChainTransaction | null);
  }
  /** Logs of every stored successful receipt, filtered like `eth_getLogs`. */
  public getLogs(req: { readonly address: Hex; readonly fromBlock: bigint; readonly toBlock: bigint; readonly topic0?: Hex }): Promise<readonly ChainLog[]> {
    this.logQueries.push({ fromBlock: req.fromBlock, toBlock: req.toBlock });
    this.gate('getLogs');
    const out: ChainLog[] = [];
    for (const raw of this.receipts.values()) {
      const r = raw as Partial<ChainReceipt> | null;
      if (r === null || r.status !== 'success' || typeof r.blockNumber !== 'bigint' || r.logs === undefined || r.blockNumber < req.fromBlock || r.blockNumber > req.toBlock) continue;
      for (const l of r.logs) {
        if (l.address.toLowerCase() !== req.address.toLowerCase() || (req.topic0 !== undefined && l.topics[0]?.toLowerCase() !== req.topic0.toLowerCase())) continue;
        out.push({ ...l, blockNumber: r.blockNumber, transactionHash: r.transactionHash as Hex });
      }
    }
    return Promise.resolve(out);
  }
  public getTransactionReceipt(h: Hex): Promise<ChainReceipt | null> {
    this.gate('getTransactionReceipt');
    return Promise.resolve((this.receipts.get(h.toLowerCase()) ?? null) as ChainReceipt | null);
  }
  public call(req: { readonly to: Hex; readonly data: Hex; readonly from?: Hex }): Promise<Hex> {
    this.calls.push(req);
    this.gate('call');
    const f = decodeFunctionData({ abi: FAKE_ABI, data: req.data });
    if (this.garbage.has(f.functionName)) return Promise.resolve('0x1234');
    const r = (result: unknown): Promise<Hex> => Promise.resolve(encodeFunctionResult({ abi: LOOSE_ABI, functionName: f.functionName, result }));
    const args = (f.args ?? []) as readonly unknown[];
    switch (f.functionName) {
      case 'rootHistory': return r(this.roots.has(`${String(args[0])}:${String(args[1]).toLowerCase()}`));
      case 'nullifiers': return r(this.spent.has(`${String(args[0])}:${String(args[1]).toLowerCase()}`));
      case 'treeNumber': return r(0n);
      case 'tokenBlocklist': return r(this.blocked.has(String(args[0]).toLowerCase()));
      case 'shieldFee': return r(this.fees.shieldFee);
      case 'unshieldFee': return r(this.fees.unshieldFee);
      case 'allowance': return r(this.allowance);
      case 'balanceOf': return r(this.tokenBalance);
      case 'decimals': {
        const dec = this.decimals.get(req.to.toLowerCase());
        if (dec === undefined) throw new Error('execution reverted');
        return r(dec);
      }
      case 'getVerificationKey':
        if (this.vkey === null) throw new Error('execution reverted');
        return r(this.vkey);
      case 'transact':
        if (!this.simulateOk) throw new Error('execution reverted: Invalid Snark Proof');
        return Promise.resolve('0x');
      default: throw new Error('execution reverted');
    }
  }
}

/** The captured transactions as `eth_getTransactionByHash` returns them (from = the receipt sender). */
export function capturedTransactions(): [string, ChainTransaction][] {
  return [CAPTURE.shield, CAPTURE.transfer, CAPTURE.unshield].map((s) => [lower(s.receipt.transactionHash), {
    hash: lower(s.receipt.transactionHash), from: lower(s.receipt.from), to: lower(s.receipt.to), input: s.transaction.data,
  }]);
}

export function unshieldRoot(): Hex {
  const t = decodeFunctionData({ abi: railgunAbi, data: CAPTURE.unshield.transaction.data });
  return ((t.args[0] as readonly { merkleRoot: Hex }[])[0] as { merkleRoot: Hex }).merkleRoot;
}

/** Receipt as viem's `getTransactionReceipt` would map it, from a captured receipt. */
export function receiptOf(s: { receipt: CapturedSpend['receipt'] }, status: 'success' | 'reverted' = 'success'): ChainReceipt {
  const r = s.receipt;
  return {
    transactionHash: lower(r.transactionHash), status, blockNumber: BigInt(r.blockNumber), to: lower(r.to),
    logs: r.logs.map((l) => ({ address: lower(l.address), topics: l.topics.map(lower), data: l.data })),
  };
}

/** A proxy log of `name` with `args`, encoded as the contract emits it. */
export function eventLog(name: 'Nullified' | 'Transact', args: readonly unknown[]): ChainReceipt['logs'][number] {
  const ev = railgunViewAbi.find((x) => x.type === 'event' && x.name === name) as { readonly inputs: readonly AbiParameter[] };
  return { address: PROXY, topics: encodeEventTopics({ abi: railgunViewAbi, eventName: name }) as Hex[], data: encodeAbiParameters(ev.inputs, args) };
}
/** A successful transact receipt with one `Nullified` event per set and the inserted note commitments. */
export const spendReceipt = (hash: Hex, block: bigint, sets: readonly (readonly Hex[])[], commitments: readonly Hex[], tree = 0): ChainReceipt => ({
  transactionHash: hash, status: 'success', blockNumber: block, to: PROXY,
  logs: [...sets.map((n) => eventLog('Nullified', [tree, n])), eventLog('Transact', [BigInt(tree), 5n, commitments, []])],
});

/** Accepts exactly the proofs snarkjs verified at capture time (recorded in the fixture as `verified: true`). */
export const capturedVerifier: ProofVerifier = (_vk, signals, proof) => {
  const ok = [CAPTURE.transfer, CAPTURE.unshield].some((s) => s.snarkjs.verified && JSON.stringify(s.snarkjs.publicSignals) === JSON.stringify(signals) &&
    JSON.stringify(s.snarkjs.proof.pi_a) === JSON.stringify(proof.pi_a) && JSON.stringify(s.snarkjs.proof.pi_b) === JSON.stringify(proof.pi_b) &&
    JSON.stringify(s.snarkjs.proof.pi_c) === JSON.stringify(proof.pi_c));
  return Promise.resolve(ok);
};

export const balances = (spendable: bigint, over: Partial<Record<string, bigint>> = {}): BucketBalances => ({
  Spendable: spendable, ShieldPending: 0n, ProofSubmitted: 0n, MissingInternalPOI: 0n, MissingExternalPOI: 0n, ShieldBlocked: 0n, Spent: 0n, ...over,
});

export interface FakePortOptions {
  readonly wallet?: 'payer' | 'payee';
  readonly over?: Partial<RailgunEnginePort>;
}

export const GAS_ESTIMATES = Object.freeze({ shield: 1_000_000n, transfer: BigInt(CAPTURE.transfer.gasEstimate), unshield: BigInt(CAPTURE.unshield.gasEstimate) });

/** Fake engine port that replays the real SDK outputs of the anvil capture. */
export function fakePort(o: FakePortOptions = {}): RailgunEnginePort & { calls: string[] } {
  const calls: string[] = [];
  const log = <T>(name: string, v: T): Promise<T> => {
    calls.push(name);
    return Promise.resolve(v);
  };
  const base: RailgunEnginePort = {
    status: () => log('status', { ready: true, chainId: 31337, proxy: PROXY, poiRequired: false }),
    walletAddress: () => log('walletAddress', o.wallet === 'payee' ? PAYEE_0ZK : PAYER_0ZK),
    sync: (r) => {
      r.onProgress(0.5);
      r.onProgress(1);
      return log('sync', undefined);
    },
    balances: () => log('balances', balances(2_000_000n)),
    // Captured SDK estimates (transfer/unshield); the shield estimate is synthetic and below the captured gas limit.
    estimateGas: (r) => log('estimateGas', { gasLimit: GAS_ESTIMATES[r.operation], maxFeePerGas: 2_000_000_000n, maxPriorityFeePerGas: 1_000_000_000n }),
    populateShield: (r) => log('populateShield', {
      approval: { chainId: 31337, to: TOKEN, data: approvalCalldata(PROXY, r.amount), value: 0n, gasLimit: 60_000n, maxFeePerGas: 2_000_000_000n, maxPriorityFeePerGas: 1_000_000_000n },
      shield: toUnsigned(CAPTURE.shield.transaction), random: lower(CAPTURE.shield.random),
    }),
    proveTransfer: (r) => {
      r.onProgress(50);
      r.onProgress(100);
      return log('proveTransfer', transferProved());
    },
    proveUnshield: (r) => {
      r.onProgress(100);
      return log('proveUnshield', unshieldProved());
    },
    artifacts: () => log('artifacts', { vkey: CAPTURE.vkey01x02, zkeySha256: PIN_01X02.zkeySha256, wasmSha256: PIN_01X02.wasmSha256 }),
    poiNodeStatus: () => log('poiNodeStatus', 'not-configured' as const),
    poiLists: () => log('poiLists', { listKeys: [POI_LIST_KEY], refreshedAt: SYNTHETIC_NOW }),
  };
  return Object.assign(base, o.over ?? {}, { calls });
}

export const capturedProof = (s: CapturedSpend): SnarkjsProof => s.snarkjs.proof as unknown as SnarkjsProof;

const mpk = (zk: string): bigint => decodeRailgunAddress(zk).masterPublicKey;
export const PAYER = mpk(CAPTURE.wallets.payer.railgunAddress);
export const PAYEE = mpk(CAPTURE.wallets.payee.railgunAddress);

export const transferRules = (over: Partial<TransactRules> = {}): TransactRules => ({
  kind: 'transfer', chainId: 31337, proxy: PROXY, token: TOKEN, amount: 250_000n, minGasPrice: 0n, shapes: ['01x02'], senderMasterPublicKey: PAYER,
  recipientMasterPublicKey: PAYEE, ...over,
});
export const unshieldRules = (over: Partial<TransactRules> = {}): TransactRules => ({
  kind: 'unshield', chainId: 31337, proxy: PROXY, token: TOKEN, amount: 100_000n, minGasPrice: 0n, shapes: ['01x02'], senderMasterPublicKey: PAYEE,
  unshieldTo: EXIT, ...over,
});
export const shieldRules = (over: Partial<ShieldRules> = {}): ShieldRules => ({ chainId: 31337, proxy: PROXY, token: TOKEN, amount: 1_000_000n, recipientMasterPublicKey: PAYER, ...over });

/** The adapter reason of a refusal, `accepted`, or a `non-railgun:` marker. */
export async function reason(p: unknown): Promise<string> {
  try {
    await (typeof p === 'function' ? (p as () => unknown)() : p);
  } catch (e) {
    return isRailgunError(e) ? e.reason : `non-railgun:${(e as Error).name}:${(e as { code?: string }).code ?? ''}`;
  }
  return 'accepted';
}

/** Re-encodes the captured transfer with one field changed. */
export function mutateTransact(base: Hex, f: (t: RailgunTransaction) => RailgunTransaction, count = 1): Hex {
  const t = decodeTransact(base);
  return encodeFunctionData({ abi: railgunAbi, functionName: 'transact', args: [Array.from({ length: count }, () => f(t))] });
}

// ------------------------------------------------------------------------------------------------ provider harness

export const NOW = SYNTHETIC_NOW;
export const FIX = Object.freeze({ chainId: 31337, address: TOKEN, decimals: CAPTURE.token.decimals, symbol: 'FIX', status: 'synthetic' as const });
/** Synthetic 32-byte content-key secret (test only). */
export const CONTENT_SECRET = new Uint8Array(32).fill(7);
export const identitySeal = (b: Uint8Array): Promise<Uint8Array> => Promise.resolve(b);

/**
 * A verified recovery inventory for `wallet` on `chainId` (journal complete). R1-INT: `export` (from the provider's
 * `recoveryBindings()`) supplies the intents, the journal record count and the wallet's own activity blocks.
 */
export async function verifiedInventory(
  wallet: string, chainId: number, scannedTo: number,
  exp: { readonly intents: readonly InventoryIntent[]; readonly journalRecordCount: number; readonly ownActivity: { readonly firstBlock: number; readonly lastBlock: number } | null } =
  { intents: [], journalRecordCount: 0, ownActivity: null },
  sequence = 1,
): Promise<{ readonly inventory: VerifiedRailgunInventory; readonly fingerprint: string }> {
  const fp = await railgunWalletFingerprint(wallet);
  const inv = buildInventory({
    walletFingerprint: fp, derivationIndex: 0, usesMnemonicPassword: false, sequence, journalCoverage: 'complete', journalRecordCount: exp.journalRecordCount,
    chains: [{
      chainId, creationBlock: 0, firstActivityBlock: exp.ownActivity?.firstBlock ?? null, lastFullScanBlock: scannedTo, lastFullScanAt: NOW,
      lastActivityBlock: exp.ownActivity?.lastBlock ?? null,
    }],
    intents: exp.intents,
  });
  return { inventory: await decodeInventory(await encodeInventory(inv)), fingerprint: fp };
}

export interface Harness {
  readonly chain: FakeChain;
  readonly journal: InMemoryIntentJournal;
  readonly port: ReturnType<typeof fakePort>;
  readonly provider: RailgunSettlementProvider;
  readonly guard: SettlementGuard;
  readonly deploymentDigest: string;
  readonly options: RailgunProviderOptions;
}

export interface HarnessOptions {
  readonly over?: Partial<RailgunProviderOptions>;
  readonly wallet?: 'payer' | 'payee';
  readonly portOver?: Partial<RailgunEnginePort>;
  readonly policy?: NetworkPolicy;
  readonly chain?: FakeChain;
  readonly journal?: InMemoryIntentJournal;
  /**
   * R1-INT: `live` (default) re-exports the inventory from `provider.recoveryBindings()` on every read, as the
   * integration must after each journal write; `snapshot` keeps the inventory exported when the harness was built.
   */
  readonly inventory?: 'live' | 'snapshot';
  /** R2 (REG-4): the last inventory from the vault or file; every re-export carries it forward. */
  readonly previousInventory?: VerifiedRailgunInventory;
}

type BindingsExport = NonNullable<Parameters<typeof verifiedInventory>[3]>;
/**
 * R2 (REG-4): what an integration must do on every re-export. A non-final intent of the previous inventory that the
 * journal does not know is kept, and the recorded journal count never goes down. (The recovery module's own helper
 * replaces this in an integration.)
 */
export function carryForward(previous: VerifiedRailgunInventory | undefined, b: BindingsExport & { readonly journal: readonly { readonly intentDigest: string }[] }): BindingsExport {
  if (previous === undefined) return b;
  const known = new Set(b.journal.map((j) => j.intentDigest));
  return {
    ...b, journalRecordCount: Math.max(b.journalRecordCount, previous.journalRecordCount ?? 0),
    intents: [...b.intents, ...previous.intents.filter((i) => intentClass(i) !== 'final' && !known.has(i.intentDigest))],
  };
}

/** A fully wired 31337 provider over the fakes: bound approval, wallet pin, content key, recovery gate. */
export async function harness(h: HarnessOptions = {}): Promise<Harness> {
  const chain = h.chain ?? new FakeChain();
  const journal = h.journal ?? new InMemoryIntentJournal();
  const port = fakePort({ wallet: h.wallet ?? 'payer', over: h.portOver ?? {} });
  const deployment = h.over?.deployment ?? syntheticDeployment();
  chain.chainId = deployment.chainId;
  const deploymentDigest = await railgunDeploymentDigest(deployment);
  const wallet = h.wallet === 'payee' ? PAYEE_0ZK : PAYER_0ZK;
  // R1-INT (RG-REC-03): the branded confirmation comes from re-deriving the wallet (here: the synthetic capture address).
  const fingerprint = await railgunWalletFingerprint(wallet);
  const backupConfirmation = await confirmRailgunBackup({ walletFingerprint: fingerprint, port: { deriveRailgunAddress: () => Promise.resolve(wallet) }, now: NOW - 60 });
  const self: { provider?: RailgunSettlementProvider } = {};
  let sequence = 1;
  let previous = h.previousInventory;
  const exportNow = async () => {
    const v = await verifiedInventory(wallet, deployment.chainId, Number(chain.block),
      self.provider === undefined ? undefined : carryForward(previous, await self.provider.recoveryBindings()), sequence++);
    if (self.provider !== undefined) previous = v.inventory;
    return v;
  };
  const snapshot = (await exportNow()).inventory;
  const recoveryState = async (): Promise<RailgunRecoveryState> => ({
    inventory: h.inventory === 'snapshot' ? snapshot : (await exportNow()).inventory, backupConfirmation,
    // R1-INT (RG-REC-03/04): the engine names the loaded wallet and the block it decrypted from (synthetic: genesis).
    local: { walletLoaded: true, scannedToBlock: Number(chain.block), scannedAt: NOW, walletFingerprint: fingerprint, scannedFromBlock: 0 }, restorePhase: null,
  });
  const options: RailgunProviderOptions = {
    deployment, policy: h.policy ?? createNetworkPolicy({ chainIds: [31337], assets: [FIX, SYNTHETIC_TUSD] }), port, reader: chain, verifier: capturedVerifier, journal,
    seal: identitySeal, open: identitySeal, expectedWallet: wallet, contentKeySecret: CONTENT_SECRET, recoveryState,
    approval: {
      approvalId: 'owner-approval-r1-test', scope: 'railgun-v2', chainIds: [deployment.chainId], expiresAt: NOW + 3600, issuedAt: NOW - 60, deploymentDigest,
      providerVersion: RAILGUN_PROVIDER_VERSION,
    },
    clock: () => NOW * 1000, ...h.over,
  };
  const provider = await createRailgunSettlementProvider(options);
  self.provider = provider;
  return { chain, journal, port, provider, guard: new SettlementGuard(journal), deploymentDigest, options };
}

/** The provider's own quote for `i` (what the UI shows the user). */
export function prepare(p: RailgunSettlementProvider, i: SettlementIntent): Promise<PreparedOperation> {
  const m = ({ deposit: p.prepareDeposit, 'private-transfer': p.preparePrivateTransfer, withdrawal: p.prepareWithdrawal } as Partial<Record<Operation, (x: SettlementIntent) => Promise<PreparedOperation>>>)[i.operation];
  if (m === undefined) return Promise.reject(new Error('operation not offered'));
  return m(i);
}

/**
 * Authorizes `i` with the quote the user reviewed (prepared first, then port and chain call logs cleared). When the
 * quote itself is refused, authorizes without one, so the refusal under test comes from `authorize`.
 */
export async function authorizeReviewed(h: Pick<Harness, 'provider' | 'port' | 'chain'>, i: SettlementIntent, ctx: AuthorizeContext = {}): Promise<AuthorizedSubmission> {
  const reviewed = await prepare(h.provider, i).catch(() => undefined);
  h.port.calls.length = 0;
  h.chain.calls.length = 0;
  return h.provider.authorize(i, { ...(reviewed === undefined ? {} : { reviewed }), ...ctx });
}
