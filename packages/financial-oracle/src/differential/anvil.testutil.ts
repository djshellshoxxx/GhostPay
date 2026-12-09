// Shared harness for the real-contract differential tests: spawn anvil, deploy forge artifacts, send
// transactions with explicit gas, decode reverts and events, and a deterministic bigint RNG.
// Synthetic funds on a local anvil only. Skips are decided by the callers via `anvilStatus`.
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  concatHex,
  decodeErrorResult,
  decodeFunctionResult,
  encodeDeployData,
  encodeFunctionData,
  getAddress,
  pad,
  parseAbi,
  parseEventLogs,
  toHex,
  type Abi,
  type Address,
  type Hex,
} from 'viem';
import { expect } from 'vitest';
import type { RouterOutcome } from '../oracle/router.js';

export const ANVIL_BIN = process.env['ANVIL_BIN'] ?? (existsSync('/root/.foundry/bin/anvil') ? '/root/.foundry/bin/anvil' : 'anvil');
export const REQUIRE_ANVIL = process.env['REQUIRE_ANVIL'] === '1';
export const OUT = resolve(import.meta.dirname, '../../../contracts/out');
export const CHAIN_ID = 31337;
export const NATIVE: Address = '0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE';
/** Valid compressed secp256k1 point (the generator), used as every ephemeral key. */
export const EPHEMERAL_KEY: Hex = '0x0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798';
export const FAR_DEADLINE = 4_000_000_000n;

export function artifactPath(name: string): string {
  return `${OUT}/${name}.sol/${name}.json`;
}

function anvilOnPath(): boolean {
  if (ANVIL_BIN.includes('/')) return existsSync(ANVIL_BIN);
  return (process.env['PATH'] ?? '').split(':').some((d) => d !== '' && existsSync(`${d}/${ANVIL_BIN}`));
}

/** Whether anvil and every named forge artifact exist, with the reason when not. */
export function anvilStatus(names: readonly string[]): { readonly available: boolean; readonly reason: string } {
  const missing = names.filter((n) => !existsSync(artifactPath(n)));
  if (!anvilOnPath()) return { available: false, reason: `anvil not found (${ANVIL_BIN})` };
  if (missing.length > 0) return { available: false, reason: `missing artifacts in packages/contracts/out: ${missing.join(', ')} (run forge build)` };
  return { available: true, reason: '' };
}

export interface Artifact {
  readonly abi: Abi;
  readonly bytecode: Hex;
}

export function loadArtifact(name: string): Artifact {
  const j = JSON.parse(readFileSync(artifactPath(name), 'utf8')) as { abi: Abi; bytecode: { object: Hex } };
  return { abi: j.abi, bytecode: j.bytecode.object };
}

export const erc20Abi = parseAbi([
  'function balanceOf(address) view returns (uint256)',
  'function allowance(address,address) view returns (uint256)',
  'function nonces(address) view returns (uint256)',
  'function mint(address,uint256)',
  'function approve(address,uint256) returns (bool)',
]);

/** Every custom error the contracts under test can raise, plus the OpenZeppelin ERC-20 errors. */
export const errorsAbi = parseAbi([
  'error ZeroAddress()',
  'error InvalidStealth()',
  'error Expired()',
  'error ZeroAmount()',
  'error SlippageExceeded()',
  'error InvalidEphemeralKey()',
  'error InvalidMetadata()',
  'error UnexpectedBalanceDelta()',
  'error NativeTransferFailed()',
  'error BufferTooLarge()',
  'error BufferRequired()',
  'error NoDirectETH()',
  'error NotPolicyAccount(address expected)',
  'error InvalidAmount()',
  'error InvalidSignature()',
  'error NonceAlreadyUsed()',
  'error PermitValueTooLow()',
  'error SelfAddress()',
  'error ERC20InsufficientBalance(address sender, uint256 balance, uint256 needed)',
  'error ERC20InsufficientAllowance(address spender, uint256 allowance, uint256 needed)',
]);

/** Label of a revert payload: custom error name, `Panic(0x..)`, `Error(string)` or `empty`. */
export function revertLabel(data: Hex | undefined): string {
  if (data === undefined || data === '0x') return 'empty';
  try {
    const d = decodeErrorResult({ abi: errorsAbi, data });
    if ((d.errorName as string) === 'Panic') return `Panic(0x${(d.args?.[0] as unknown as bigint).toString(16)})`;
    return d.errorName;
  } catch {
    return `unknown:${data.slice(0, 10)}`;
  }
}

/** Map a router revert to the oracle's rule name; anything without an oracle counterpart keeps a `NO_ORACLE_RULE:` prefix. */
export function routerRuleOf(label: string): string {
  const map: Readonly<Record<string, string>> = {
    'Panic(0x11)': 'ArithmeticOverflow',
    ERC20InsufficientBalance: 'InsufficientBalance',
    ERC20InsufficientAllowance: 'InsufficientAllowance',
    ZeroAmount: 'ZeroAmount',
    SlippageExceeded: 'SlippageExceeded',
    InvalidMetadata: 'InvalidMetadata',
    BufferRequired: 'BufferRequired',
    BufferTooLarge: 'BufferTooLarge',
  };
  return map[label] ?? `NO_ORACLE_RULE:${label}`;
}

/** Map a sweep relayer revert to the oracle's rule name (see IGhostPaySweepRelayer errors). */
export function sweepRuleOf(label: string): string {
  const map: Readonly<Record<string, string>> = {
    InvalidAmount: 'FeeNotBelowAmount',
    PermitValueTooLow: 'PermitBelowAmount',
    ERC20InsufficientBalance: 'InsufficientBalance',
    ERC20InsufficientAllowance: 'InsufficientAllowance',
  };
  return map[label] ?? `NO_ORACLE_RULE:${label}`;
}

/** Deterministic xorshift128+ style generator over bigint (64-bit lanes). Same seed gives the same stream. */
export function makeRng(seed: bigint): { next64: () => bigint; below: (n: bigint) => bigint; bits: (n: number) => bigint } {
  const M = (1n << 64n) - 1n;
  let s0 = (seed * 0x9e3779b97f4a7c15n + 1n) & M;
  let s1 = (seed ^ 0xbf58476d1ce4e5b9n) & M;
  if (s0 === 0n && s1 === 0n) s1 = 1n;
  const next64 = (): bigint => {
    let a = s0;
    const b = s1;
    s0 = b;
    a ^= (a << 23n) & M;
    s1 = a ^ b ^ (a >> 18n) ^ (b >> 5n);
    return (s1 + b) & M;
  };
  const bits = (n: number): bigint => {
    let out = 0n;
    for (let got = 0; got < n; got += 64) out = (out << 64n) | next64();
    return out & ((1n << BigInt(n)) - 1n);
  };
  return { next64, below: (n) => bits(n.toString(2).length + 64) % n, bits };
}

export interface RawLog {
  readonly address: Address;
  readonly topics: readonly Hex[];
  readonly data: Hex;
}

export interface TxResult {
  readonly status: 'success' | 'reverted';
  /** Revert payload from `eth_call` (reverts only). */
  readonly revertData: Hex | undefined;
  readonly gasUsed: bigint;
  readonly effectiveGasPrice: bigint;
  readonly logs: readonly RawLog[];
}

export interface TxRequest {
  readonly from: Address;
  readonly to: Address;
  readonly data: Hex;
  readonly value?: bigint;
  readonly gas?: bigint;
}

interface RpcResponse {
  readonly result?: unknown;
  readonly error?: { readonly code: number; readonly message: string; readonly data?: Hex };
}

export class Anvil {
  accounts: Address[] = [];
  private id = 0;

  constructor(
    readonly url: string,
    private readonly proc: ChildProcess,
  ) {}

  stop(): void {
    this.proc.kill('SIGKILL');
  }

  async raw(method: string, params: readonly unknown[] = []): Promise<RpcResponse> {
    this.id += 1;
    const res = await fetch(this.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: this.id, method, params }),
    });
    return (await res.json()) as RpcResponse;
  }

  async rpc<T>(method: string, params: readonly unknown[] = []): Promise<T> {
    const r = await this.raw(method, params);
    if (r.error !== undefined) throw new Error(`${method}: ${r.error.message}`);
    return r.result as T;
  }

  async snapshot(): Promise<Hex> {
    return this.rpc<Hex>('evm_snapshot');
  }

  async revert(id: Hex): Promise<void> {
    if (!(await this.rpc<boolean>('evm_revert', [id]))) throw new Error('evm_revert failed');
  }

  /** Run `fn` and roll all chain state back afterwards. */
  async isolated<T>(fn: () => Promise<T>): Promise<T> {
    const id = await this.snapshot();
    try {
      return await fn();
    } finally {
      await this.revert(id);
    }
  }

  async setBalance(who: Address, wei: bigint): Promise<void> {
    await this.rpc('anvil_setBalance', [who, toHex(wei)]);
  }

  async impersonate(who: Address): Promise<void> {
    await this.rpc('anvil_impersonateAccount', [who]);
  }

  async nativeBalance(who: Address): Promise<bigint> {
    return BigInt(await this.rpc<Hex>('eth_getBalance', [who, 'latest']));
  }

  async blockTimestamp(): Promise<bigint> {
    return BigInt((await this.rpc<{ timestamp: Hex }>('eth_getBlockByNumber', ['latest', false])).timestamp);
  }

  /** `eth_call`; `revertData` is set when the call reverts. */
  async call(tx: TxRequest): Promise<{ readonly ok: boolean; readonly data: Hex | undefined }> {
    const r = await this.raw('eth_call', [txParams(tx), 'latest']);
    if (r.error === undefined) return { ok: true, data: r.result as Hex };
    return { ok: false, data: r.error.data };
  }

  /**
   * `eth_simulateV1` with `traceTransfers` and `validation:false`: executes `tx` against the latest state without mining,
   * so values above anvil's 2^128 mining limit can still be run. Native value moves are returned as synthetic ERC-7528
   * `Transfer` logs from {@link NATIVE}, alongside the contract's own logs.
   */
  async simulate(tx: TxRequest): Promise<SimResult> {
    const r = await this.raw('eth_simulateV1', [{ blockStateCalls: [{ calls: [txParams(tx)] }], traceTransfers: true, validation: false }, 'latest']);
    if (r.error !== undefined) throw new Error(`eth_simulateV1: ${r.error.message}`);
    const call = (r.result as { calls: { status: Hex; returnData?: Hex; logs?: RawLog[]; error?: { data?: Hex } }[] }[])[0]?.calls[0];
    if (call === undefined) throw new Error('eth_simulateV1: no call result');
    const status = call.status === '0x1' ? 'success' : 'reverted';
    const logs = call.logs ?? [];
    return { status, revertData: status === 'success' ? undefined : (call.error?.data ?? call.returnData), logs, transfers: nativeTransfers(logs) };
  }

  async read<T>(address: Address, abi: Abi, functionName: string, args: readonly unknown[] = []): Promise<T> {
    const data = encodeFunctionData({ abi, functionName, args });
    const r = await this.call({ from: this.accounts[0] as Address, to: address, data });
    if (!r.ok || r.data === undefined) throw new Error(`read ${functionName} reverted`);
    return decodeFunctionResult({ abi, functionName, data: r.data }) as T;
  }

  async tokenBalance(token: Address, who: Address): Promise<bigint> {
    return this.read<bigint>(token, erc20Abi, 'balanceOf', [who]);
  }

  /** Simulate with `eth_call` (to capture revert data), then mine the transaction with explicit gas. */
  async send(tx: TxRequest): Promise<TxResult> {
    const sim = await this.call(tx);
    const params = txParams({ ...tx, gas: tx.gas ?? 3_000_000n });
    const hash = await this.rpc<Hex>('eth_sendTransaction', [params]);
    const rc = await this.receipt<{ status: Hex; gasUsed: Hex; effectiveGasPrice: Hex; logs: RawLog[] }>(hash);
    const status = rc.status === '0x1' ? 'success' : 'reverted';
    if ((status === 'success') !== sim.ok) throw new Error(`eth_call and mined transaction disagree (call ok=${String(sim.ok)}, status=${status})`);
    return {
      status,
      revertData: sim.ok ? undefined : sim.data,
      gasUsed: BigInt(rc.gasUsed),
      effectiveGasPrice: BigInt(rc.effectiveGasPrice),
      logs: rc.logs,
    };
  }

  /** Poll for a receipt (anvil automines, so this normally returns on the first or second poll). */
  async receipt<T>(hash: Hex): Promise<T> {
    for (let i = 0; i < 2000; i += 1) {
      const r = await this.rpc<T | null>('eth_getTransactionReceipt', [hash]);
      if (r !== null) return r;
      await new Promise((res) => setTimeout(res, 5));
    }
    throw new Error(`no receipt for ${hash}`);
  }

  async deploy(name: string, args: readonly unknown[] = [], from?: Address): Promise<Address> {
    const art = loadArtifact(name);
    const data = encodeDeployData({ abi: art.abi, bytecode: art.bytecode, args });
    const sender = from ?? (this.accounts[0]);
    const hash = await this.rpc<Hex>('eth_sendTransaction', [{ from: sender, data, gas: toHex(12_000_000n) }]);
    const rc = await this.receipt<{ status: Hex; contractAddress: Address }>(hash);
    if (rc.status !== '0x1') throw new Error(`deploy ${name} failed`);
    return getAddress(rc.contractAddress);
  }

  async mint(token: Address, to: Address, amount: bigint): Promise<void> {
    const m = await this.send({ from: this.accounts[0] as Address, to: token, data: encodeFunctionData({ abi: erc20Abi, functionName: 'mint', args: [to, amount] }) });
    if (m.status !== 'success') throw new Error('mint failed');
  }

  async approve(token: Address, owner: Address, spender: Address, amount: bigint): Promise<void> {
    const r = await this.send({ from: owner, to: token, data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [spender, amount] }) });
    if (r.status !== 'success') throw new Error('approve failed');
  }

  /** Decode logs of `abi` emitted by `address` (all emitters when omitted). */
  events(abi: Abi, logs: readonly RawLog[], address?: Address): { eventName: string; args: Record<string, unknown> }[] {
    const own = address === undefined ? logs : logs.filter((l) => l.address.toLowerCase() === address.toLowerCase());
    return parseEventLogs({ abi, logs: own as never, strict: false }) as unknown as { eventName: string; args: Record<string, unknown> }[];
  }
}

export interface NativeTransfer {
  readonly from: Address;
  readonly to: Address;
  readonly value: bigint;
}

export interface SimResult {
  readonly status: 'success' | 'reverted';
  readonly revertData: Hex | undefined;
  readonly logs: readonly RawLog[];
  /** Native value moves, decoded from the synthetic ERC-7528 Transfer logs (emitter 0xeeee..ee), in execution order. */
  readonly transfers: readonly NativeTransfer[];
}

const TRANSFER_TOPIC: Hex = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';

function nativeTransfers(logs: readonly RawLog[]): NativeTransfer[] {
  return logs
    .filter((l) => l.address.toLowerCase() === NATIVE.toLowerCase() && l.topics[0] === TRANSFER_TOPIC && l.topics.length === 3)
    .map((l) => ({
      from: getAddress(`0x${(l.topics[1] as Hex).slice(26)}`),
      to: getAddress(`0x${(l.topics[2] as Hex).slice(26)}`),
      value: BigInt(l.data),
    }));
}

function txParams(tx: TxRequest): Record<string, string> {
  const p: Record<string, string> = { from: tx.from, to: tx.to, data: tx.data };
  if (tx.value !== undefined && tx.value !== 0n) p['value'] = toHex(tx.value);
  if (tx.gas !== undefined) p['gas'] = toHex(tx.gas);
  return p;
}

/** Start a local anvil; `extraArgs` are appended (e.g. `['--load-state', file]` to resume a dumped chain). */
export function startAnvil(extraArgs: readonly string[] = []): Promise<Anvil> {
  return new Promise((resolveP, reject) => {
    const proc = spawn(ANVIL_BIN, ['--port', '0', '--host', '127.0.0.1', '--chain-id', String(CHAIN_ID), ...extraArgs], { stdio: ['ignore', 'pipe', 'pipe'] });
    let buf = '';
    const timer = setTimeout(() => {
      proc.kill('SIGKILL');
      reject(new Error('anvil did not start'));
    }, 20_000);
    proc.stdout.on('data', (d: Buffer) => {
      buf += d.toString();
      const m = /Listening on ([0-9.]+:[0-9]+)/.exec(buf);
      if (m?.[1] !== undefined) {
        clearTimeout(timer);
        const anvil = new Anvil(`http://${m[1]}`, proc);
        anvil
          .rpc<Address[]>('eth_accounts')
          .then((a) => {
            anvil.accounts = a.map((x) => getAddress(x));
            resolveP(anvil);
          })
          .catch(reject);
      }
    });
    proc.once('error', reject);
    proc.once('exit', () => {
      reject(new Error('anvil exited'));
    });
  });
}

/** Deterministic address that is neither a precompile nor a deployed contract: `0x00..tag` padded. */
export function syntheticAddress(tag: number): Address {
  return getAddress(pad(toHex(0xa000_0000_0000n + BigInt(tag)), { size: 20 }));
}

/** 57-byte router metadata: `viewTag || marker || asset || net`. */
export function routerMetadata(marker: 'erc20' | 'native', asset: Address, net: bigint, viewTag: Hex = '0xab'): Hex {
  return concatHex([viewTag, marker === 'erc20' ? '0xa9059cbb' : '0xeeeeeeee', asset, pad(toHex(net), { size: 32 })]);
}

/** The `net` amount encoded in the last 32 bytes of 57-byte metadata. */
export function metadataNet(metadata: Hex): bigint {
  return BigInt(`0x${metadata.slice(2 + 25 * 2)}`);
}

const eventsAbi = parseAbi([
  'event FeeCollected(address indexed token, uint256 amount)',
  'event Announcement(uint256 indexed schemeId, address indexed stealthAddress, address indexed caller, bytes ephemeralPubKey, bytes metadata)',
]);

/** Balances of the four parties of a payment, in token units (`token`) or wei (`'native'`). */
export interface PartyBalances {
  readonly payer: bigint;
  readonly stealth: bigint;
  readonly fee: bigint;
  readonly router: bigint;
}

export interface Parties {
  readonly payer: Address;
  readonly stealth: Address;
  readonly feeRecipient: Address;
  readonly router: Address;
}

export async function snapBalances(anvil: Anvil, token: Address | 'native', p: Parties): Promise<PartyBalances> {
  const get = (a: Address): Promise<bigint> => (token === 'native' ? anvil.nativeBalance(a) : anvil.tokenBalance(token, a));
  const [payer, stealth, fee, router] = await Promise.all([get(p.payer), get(p.stealth), get(p.feeRecipient), get(p.router)]);
  return { payer, stealth, fee, router };
}

export interface PaymentObservation {
  readonly label: string;
  readonly outcome: RouterOutcome;
  readonly tx: TxResult;
  readonly token: Address | 'native';
  readonly before: PartyBalances;
  readonly after: PartyBalances;
  readonly router: Address;
  readonly announcer: Address;
  /** Gas paid by the payer, native payments only (token balances never include gas). */
  readonly payerGasWei?: bigint;
}

/**
 * Assert that what the contract did equals what the oracle predicted: exact value movements and
 * events on success; a revert naming one of the oracle's violated rules and no state change otherwise.
 * Returns the revert rule (or 'success') for tallying.
 */
export function assertMatchesOracle(o: PaymentObservation): string {
  const { label, outcome, tx, before, after } = o;
  if (outcome.kind === 'invalid') throw new Error(`${label}: oracle rejected the input as invalid: ${outcome.reason}`);
  const gas = o.payerGasWei ?? 0n;
  if (outcome.kind === 'revert') {
    expect(tx.status, `${label}: oracle predicts revert ${outcome.violations.join('|')} but tx succeeded`).toBe('reverted');
    const rule = routerRuleOf(revertLabel(tx.revertData));
    expect(outcome.violations as readonly string[], `${label}: revert ${revertLabel(tx.revertData)} is not an oracle violation`).toContain(rule);
    expect(after.payer, `${label}: payer changed on revert`).toBe(before.payer - gas);
    expect(after.stealth, `${label}: stealth changed on revert`).toBe(before.stealth);
    expect(after.fee, `${label}: fee recipient changed on revert`).toBe(before.fee);
    expect(after.router, `${label}: router changed on revert`).toBe(before.router);
    expect(tx.logs.filter((l) => l.address.toLowerCase() === o.announcer.toLowerCase()), `${label}: announcement on revert`).toHaveLength(0);
    return rule;
  }
  expect(tx.status, `${label}: oracle predicts success but tx reverted with ${revertLabel(tx.revertData)}`).toBe('success');
  expect(before.payer - after.payer, `${label}: payer debit`).toBe(outcome.payerDebit + gas);
  expect(after.stealth - before.stealth, `${label}: stealth credit`).toBe(outcome.stealthCredit);
  expect(after.fee - before.fee, `${label}: fee recipient credit`).toBe(outcome.feeRecipientCredit);
  expect(after.router, `${label}: router must hold nothing`).toBe(0n);
  const fees = o.tx.logs.filter((l) => l.address.toLowerCase() === o.router.toLowerCase());
  const decodedFees = parseEventLogs({ abi: eventsAbi, logs: fees as never, strict: false }) as unknown as { eventName: string; args: { token: Address; amount: bigint } }[];
  const feeEvents = decodedFees.filter((e) => e.eventName === 'FeeCollected');
  if (outcome.feeEvent === null) expect(feeEvents, `${label}: FeeCollected must be absent when fee is 0`).toHaveLength(0);
  else {
    expect(feeEvents, `${label}: FeeCollected count`).toHaveLength(1);
    expect(feeEvents[0]?.args.amount, `${label}: FeeCollected amount`).toBe(outcome.feeEvent);
    expect(feeEvents[0]?.args.token.toLowerCase(), `${label}: FeeCollected token`).toBe((o.token === 'native' ? NATIVE : o.token).toLowerCase());
  }
  const ann = tx.logs.filter((l) => l.address.toLowerCase() === o.announcer.toLowerCase());
  const decoded = parseEventLogs({ abi: eventsAbi, logs: ann as never, strict: false }) as unknown as { eventName: string; args: { metadata: Hex } }[];
  expect(decoded, `${label}: exactly one announcement`).toHaveLength(1);
  expect(metadataNet(decoded[0]?.args.metadata as Hex), `${label}: announced net`).toBe(outcome.net);
  return 'success';
}
