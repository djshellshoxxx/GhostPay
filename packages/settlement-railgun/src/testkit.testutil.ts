import { railgunAbi } from '@ghostpay/external-pools-railgun';
import { decodeFunctionData, encodeFunctionData, encodeFunctionResult, keccak256, type Abi } from 'viem';
import { officialArtifactPins } from './artifacts.js';
import { decodeRailgunAddress } from './address.js';
import { approvalCalldata, decodeTransact, type RailgunTransaction, type ShieldRules, type TransactRules } from './calldata.js';
import { isRailgunError } from './errors.js';
import { EIP1967_IMPLEMENTATION_SLOT, RAILGUN_PAUSED_SLOT, erc20ViewAbi, railgunViewAbi } from './chain.js';
import { validateDeployment, type RailgunDeployment } from './deployment.js';
import { CAPTURE, type CapturedSpend, type CapturedTx } from './fixtures.testutil.js';
import type {
  BucketBalances, ChainReader, ChainReceipt, ProofVerifier, ProvedTransact, RailgunEnginePort, SnarkjsProof, UnsignedEvmTransaction,
} from './port.js';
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
  public vkey: ReturnType<typeof onChainVkeyResult> | null = onChainVkeyResult();
  public receipts = new Map<string, unknown>();
  public simulateOk = true;
  public down = new Set<keyof ChainReader | 'view'>();
  public garbage = new Set<string>();
  public calls: { readonly to: Hex; readonly data: Hex; readonly from?: Hex }[] = [];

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
      case 'shieldFee': return r(this.fees.shieldFee);
      case 'unshieldFee': return r(this.fees.unshieldFee);
      case 'allowance': return r(this.allowance);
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
    estimateGas: () => log('estimateGas', { gasLimit: 1_500_000n, maxFeePerGas: 2_000_000_000n, maxPriorityFeePerGas: 1_000_000_000n }),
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
