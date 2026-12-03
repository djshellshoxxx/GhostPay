import type { Address, Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { buildSweepTypedData } from '@ghostpay/chain-adapters';
import type { ChainClient, MinedReceipt, OrderState, PermitTokenState, ReceiptSummary, SendOptions, SimulationResult, SweepCall } from './chain.js';
import type { RelayerConfig } from './config.js';
import { SendOutcomeUnknown, SendRefused, SimulationRevert } from './errors.js';
import type { AlertSink } from './alerts.js';
import { createLogger, type Logger } from './log.js';
import type { PolicyGate } from './policy.js';
import { buildRelayer, type Relayer, type RuntimeDeps } from './runtime.js';
import type { QuoteResponse } from './service.js';
import type { StateJournal } from './stateStore.js';

export const CHAIN_ID = 11155111;
export const SWEEP_CONTRACT: Address = '0x5FbDB2315678afecb367f032d93F642f64180aa3';
export const FEE_TO: Address = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
export const HOT_ADDRESS: Address = '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC';
export const USDC: Address = '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238';
export const NOPERMIT: Address = '0x90F79bf6EB2c4f870365E785982E1f101E93b906';
export const STRANGER: Address = '0xa0Ee7A142d267C1f36714E4a8F75612F20a79720';
export const DEST: Address = '0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65';
export const ORIGIN = 'https://app.example';
export const OWNER_KEY: Hex = `0x${'11'.repeat(32)}`;
export const OTHER_KEY: Hex = `0x${'22'.repeat(32)}`;
export const OWNER: Address = privateKeyToAccount(OWNER_KEY).address;
export const NOW_MS = 1_900_000_000_000;
export const NOW_SEC = NOW_MS / 1000;

/** Fully scriptable chain used instead of an RPC. */
export class FakeChain implements ChainClient {
  public readonly relayerAddress: Address = HOT_ADDRESS;
  public gasPrice = 1_000_000_000n;
  public balance = 10n ** 18n;
  public pendingNonce = 7;
  public gasLimit = 150_000n;
  public gasEstimate = 125_000n;
  public ownerBalance = 10n ** 30n;
  public allowance = 10n ** 30n;
  public receipt: ReceiptSummary = { status: 'success', gasUsed: 100_000n };
  public rpcDown = false;
  /** The node refuses the transaction: `sendSweep` throws {@link SendRefused} (provably not broadcast). */
  public sendFails = false;
  /**
   * Outcome-unknown send: `accepted` records the transaction as broadcast before throwing (the node took it, the
   * answer was lost); otherwise nothing reached the node. Neither changes `pendingNonce`: tests set the node's view.
   * `withHash` throws {@link SendOutcomeUnknown} with the signed hash like the viem client; otherwise a plain error.
   */
  public sendUnknown: { readonly accepted: boolean; readonly withHash?: boolean } | undefined;
  /** Native fee beyond gas * price (the OP Stack L1 data fee) reported by `quoteExtraFee` and `estimateExtraFee`. */
  public extraFee = 0n;
  /** The extra fee cannot be read: both methods reject. */
  public extraFeeFails = false;
  public simulateError: Error | undefined;
  public readonly simulationFailures = new Map<number, Error>();
  /** Awaited inside simulation; useful for testing admission races before reservation. */
  public simulateGate: Promise<void> | undefined;
  public receiptError: Error | undefined;
  /** Awaited inside `sendSweep`; lets tests hold a transaction open. */
  public sendGate: Promise<void> | undefined;
  /** Awaited inside `waitForReceipt`. */
  public receiptGate: Promise<void> | undefined;
  /** What a later `getReceipt` lookup finds (`null`: not mined yet). */
  public lookup: MinedReceipt | null = null;
  public lookups = 0;
  public readonly sent: { call: SweepCall; opts: SendOptions }[] = [];
  public readonly used = new Set<string>();
  public inFlight = 0;
  public maxInFlight = 0;
  public simulations = 0;
  private counter = 0;

  public constructor(public readonly chainId: number = CHAIN_ID) {}

  public getGasPrice(): Promise<bigint> {
    return this.rpcDown ? Promise.reject(new Error('down')) : Promise.resolve(this.gasPrice);
  }
  public getBalance(): Promise<bigint> {
    return this.rpcDown ? Promise.reject(new Error('down')) : Promise.resolve(this.balance);
  }
  public getPendingNonce(): Promise<number> {
    return Promise.resolve(this.pendingNonce);
  }
  public readOrderState(call: SweepCall): Promise<OrderState> {
    if (this.rpcDown) return Promise.reject(new Error('down'));
    return Promise.resolve({
      ownerBalance: this.ownerBalance,
      allowance: this.allowance,
      nonceUsed: this.used.has(`${call.sweep.owner}:${call.sweep.nonce.toString()}`),
    });
  }
  public simulateSweep(call: SweepCall): Promise<SimulationResult> {
    this.simulations += 1;
    if (this.simulateGate !== undefined) return this.simulateGate.then(() => this.simulateResult(call));
    return Promise.resolve(this.simulateResult(call));
  }
  private simulateResult(call: SweepCall): SimulationResult {
    if (this.rpcDown) throw new Error('down');
    const numberedFailure = this.simulationFailures.get(this.simulations);
    if (numberedFailure !== undefined) throw numberedFailure;
    if (this.simulateError !== undefined) throw this.simulateError;
    if (this.used.has(`${call.sweep.owner}:${call.sweep.nonce.toString()}`)) throw new SimulationRevert('NonceAlreadyUsed');
    return { gasLimit: this.gasLimit, gasEstimate: this.gasEstimate };
  }
  /** Hashes passed to `onSigned`, in order (the journal must see each one before its broadcast). */
  public readonly signed: Hex[] = [];
  public quoteExtraFee(): Promise<bigint> {
    return this.extraFeeFails ? Promise.reject(new Error('rpc_failure')) : Promise.resolve(this.extraFee);
  }
  public estimateExtraFee(): Promise<bigint> {
    return this.extraFeeFails ? Promise.reject(new Error('rpc_failure')) : Promise.resolve(this.extraFee);
  }
  public async sendSweep(call: SweepCall, opts: SendOptions): Promise<Hex> {
    this.inFlight += 1;
    this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
    if (this.sendGate !== undefined) await this.sendGate;
    // Like the viem client: the hash is known once signed, before anything reaches the node.
    const next: Hex = `0x${(this.counter + 1).toString(16).padStart(64, '0')}`;
    const signedHash: Hex = this.sendFails ? `0x${'ff'.repeat(31)}${(this.counter & 0xff).toString(16).padStart(2, '0')}` : next;
    try {
      opts.onSigned?.(signedHash);
    } catch {
      this.inFlight -= 1;
      throw new SendRefused();
    }
    this.signed.push(signedHash);
    if (this.sendFails) {
      this.inFlight -= 1;
      throw new SendRefused();
    }
    if (this.sendUnknown !== undefined) {
      this.inFlight -= 1;
      const { accepted, withHash } = this.sendUnknown;
      this.counter += 1;
      const hash: Hex = `0x${this.counter.toString(16).padStart(64, '0')}`;
      if (accepted) {
        this.sent.push({ call, opts });
        this.used.add(`${call.sweep.owner}:${call.sweep.nonce.toString()}`);
      }
      throw withHash === true ? new SendOutcomeUnknown(hash) : new Error('socket hang up');
    }
    this.sent.push({ call, opts });
    this.used.add(`${call.sweep.owner}:${call.sweep.nonce.toString()}`);
    this.counter += 1;
    return `0x${this.counter.toString(16).padStart(64, '0')}`;
  }
  public async waitForReceipt(): Promise<ReceiptSummary> {
    if (this.receiptGate !== undefined) await this.receiptGate;
    if (this.receiptError !== undefined) {
      this.inFlight -= 1;
      throw this.receiptError;
    }
    this.inFlight -= 1;
    return this.receipt;
  }
  /** What `readPermitState` answers (nulls: that token call reverted); `rpcDown` rejects like a transport failure. */
  public permitState: PermitTokenState = { nonce: 0n, domainSeparator: null };
  public readPermitState(): Promise<PermitTokenState> {
    return this.rpcDown ? Promise.reject(new Error('down')) : Promise.resolve(this.permitState);
  }
  /** Per-hash lookup results; a hash without an entry falls back to {@link lookup}. */
  public readonly lookupByHash = new Map<Hex, MinedReceipt | null>();
  public getReceipt(hash?: Hex): Promise<MinedReceipt | null> {
    this.lookups += 1;
    if (this.rpcDown) return Promise.reject(new Error('down'));
    return Promise.resolve(hash !== undefined && this.lookupByHash.has(hash) ? (this.lookupByHash.get(hash) ?? null) : this.lookup);
  }
}

export function testConfig(over: Partial<RelayerConfig> = {}): RelayerConfig {
  return {
    host: '127.0.0.1',
    port: 0,
    allowedOrigins: [ORIGIN],
    allowInsecureLocalhostRpc: false,
    trustedProxies: [],
    allowFeeToHotKey: false,
    gas: { coverPercent: 100, maxMovePercent: 25, quoteCacheSeconds: 3 },
    quoteTtlSeconds: 120,
    minDeadlineSeconds: 30,
    maxDeadlineSeconds: 1800,
    rateLimit: { ipPerMinute: 600, ipBurst: 100, ownerPerMinute: 60, ownerBurst: 20, maxKeys: 100, saltRotationHours: 24, quoteGlobalPerMinute: 6000, quoteGlobalBurst: 1000, quoteGroupPerMinute: 6000, quoteGroupBurst: 1000 },
    breaker: { windowSize: 10, minSamples: 3, failureRatio: 0.5, cooldownSeconds: 60, probeTimeoutSeconds: 60 },
    lossBudget: { windowSeconds: 3600, perKeyWei: 10n ** 16n, globalWei: 10n ** 17n, maxKeys: 100 },
    queue: { maxPending: 4, receiptTimeoutSeconds: 30 },
    shutdownGraceSeconds: 2,
    metricsEnabled: false,
    metricsBind: '127.0.0.1',
    metricsPort: 0,
    chains: [
      {
        chainId: CHAIN_ID,
        name: 'Ethereum Sepolia',
        rpcUrl: 'https://rpc.example/',
        sweepRelayer: SWEEP_CONTRACT,
        feeTo: FEE_TO,
        tokens: [
          { address: USDC, symbol: 'USDC', decimals: 6, permit: true, usdStable: true },
          { address: NOPERMIT, symbol: 'USDX', decimals: 6, permit: false, usdStable: true },
        ],
        nativeUsdMicro: 3_000_000_000n,
        gasUnits: { sweep: 100_000n, sweepWithPermit: 130_000n },
        maxGasLimit: 400_000n,
        maxGasPriceWei: 50_000_000_000n,
        dailyBudgetWei: 10n ** 17n,
        minBalanceWei: 10n ** 15n,
      },
    ],
    ...over,
  };
}

export interface Harness {
  readonly relayer: Relayer;
  readonly fake: FakeChain;
  readonly url: string;
  readonly metricsUrl?: string;
  readonly logs: string[];
  readonly clock: { ms: number };
  stop(): Promise<void>;
}

export interface HarnessOptions {
  readonly config?: Partial<RelayerConfig>;
  readonly policy?: PolicyGate;
  readonly fake?: FakeChain;
  readonly alerts?: AlertSink;
  readonly journal?: StateJournal;
  readonly sourceClients?: RuntimeDeps['sourceClients'];
}

export async function startHarness(o: HarnessOptions = {}): Promise<Harness> {
  const fake = o.fake ?? new FakeChain();
  const clock = { ms: NOW_MS };
  const logs: string[] = [];
  const logger: Logger = createLogger((l) => logs.push(l), () => clock.ms);
  const relayer = await buildRelayer({
    config: testConfig(o.config),
    hotKey: new Uint8Array(32).fill(3),
    quoteSecret: new Uint8Array(32).fill(9),
    logger,
    clients: new Map([[CHAIN_ID, fake]]),
    now: () => clock.ms,
    ...(o.policy === undefined ? {} : { policy: o.policy }),
    ...(o.alerts === undefined ? {} : { alerts: o.alerts }),
    ...(o.journal === undefined ? {} : { journal: o.journal }),
    ...(o.sourceClients === undefined ? {} : { sourceClients: o.sourceClients }),
  });
  const addr = await relayer.server.listen();
  const metricsAddr = relayer.metricsServer === undefined ? undefined : await relayer.metricsServer.listen();
  return {
    relayer,
    fake,
    url: `http://127.0.0.1:${String(addr.port)}`,
    ...(metricsAddr === undefined ? {} : { metricsUrl: `http://127.0.0.1:${String(metricsAddr.port)}` }),
    logs,
    clock,
    stop: async () => {
      await relayer.server.close();
      await relayer.metricsServer?.close();
      relayer.dispose();
    },
  };
}

export interface Reply {
  readonly status: number;
  readonly json: unknown;
  readonly headers: Headers;
}

export async function call(h: Harness, method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Reply> {
  const init: RequestInit = {
    method,
    headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
    ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
  };
  const res = await fetch(`${h.url}${path}`, init);
  const text = await res.text();
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    json = text;
  }
  return { status: res.status, json, headers: res.headers };
}

export function errCode(r: Reply): string {
  return ((r.json as { error: { code: string } }).error).code;
}

export interface PrepareOptions {
  amount?: bigint;
  fee?: bigint;
  feeTo?: Address;
  token?: Address;
  permit?: boolean;
  deadlineOffset?: number;
  nonce?: bigint;
  signerKey?: Hex;
  /** Key of the order's owner (default {@link OWNER_KEY}); also the default signer. */
  ownerKey?: Hex;
  chainId?: number;
  destination?: Address;
  permitValue?: bigint;
}

export interface Prepared {
  readonly body: Record<string, unknown>;
  readonly quote: QuoteResponse;
}

/** Quotes and signs a sweep; options deliberately allow producing every invalid variant. */
export async function prepare(h: Harness, o: PrepareOptions = {}): Promise<Prepared> {
  const amount = o.amount ?? 100_000_000n;
  const token = o.token ?? USDC;
  const destination = o.destination ?? DEST;
  const ownerKey = o.ownerKey ?? OWNER_KEY;
  const owner = o.ownerKey === undefined ? OWNER : privateKeyToAccount(ownerKey).address;
  const quote = await h.relayer.service.quote({ chainId: CHAIN_ID, token, owner, destination, amount });
  const fee = o.fee ?? BigInt(quote.fee);
  const feeTo = o.feeTo ?? quote.feeTo;
  const deadline = BigInt(Math.floor(h.clock.ms / 1000) + (o.deadlineOffset ?? 600));
  const order = { token, owner, destination, feeTo, amount, fee, deadline, nonce: o.nonce ?? 1n };
  const td = buildSweepTypedData(o.chainId ?? CHAIN_ID, SWEEP_CONTRACT, order);
  const sig = await privateKeyToAccount(o.signerKey ?? ownerKey).signTypedData({ domain: td.domain, types: td.types, primaryType: td.primaryType, message: td.message });
  const body: Record<string, unknown> = {
    chainId: CHAIN_ID,
    sweep: {
      token, owner, destination, feeTo,
      amount: amount.toString(), fee: fee.toString(), deadline: deadline.toString(), nonce: order.nonce.toString(),
    },
    sweepSig: sig,
    quoteToken: quote.quoteToken,
  };
  if (o.permit === true) {
    body['permit'] = { value: (o.permitValue ?? amount).toString(), deadline: deadline.toString(), v: 27, r: `0x${'aa'.repeat(32)}`, s: `0x${'bb'.repeat(32)}` };
  }
  return { body, quote };
}
