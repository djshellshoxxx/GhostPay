import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  BaseError, ContractFunctionRevertedError, createPublicClient, createWalletClient, getAddress, http,
  type Abi, type Address, type Hex, type HttpTransport, type PublicClient, type TransactionReceipt, type WalletClient,
} from 'viem';
import { privateKeyToAccount, type PrivateKeyAccount } from 'viem/accounts';
import type { PermitReader } from '@ghostpay/chain-adapters';
import { sha256 } from '@noble/hashes/sha2.js';
import { seededRng } from './stub.testutil.js';
import type { Sealer } from './store.js';
import type { ChainReader, HopQuote, RelayerClient, SweepSubmission } from './types.js';

// Test-only anvil harness for e2e.anvil.test.ts. Bytecode comes from `forge build` in packages/contracts (out/ is gitignored),
// the same mechanism as apps/relayer and packages/chain-adapters. Local keys are throwaway constants; nothing here touches a network.
const ANVIL = process.env['ANVIL_BIN'] ?? 'anvil';
const OUT = resolve(import.meta.dirname, '../../contracts/out');
export const ARTIFACTS = {
  sweepRelayer: `${OUT}/GhostPaySweepRelayer.sol/GhostPaySweepRelayer.json`,
  permitToken: `${OUT}/PermitToken.sol/PermitToken.json`,
  plainToken: `${OUT}/MockERC20.sol/MockERC20.json`,
} as const;

/** True when `anvil --version` runs. */
export const anvilOk = spawnSync(ANVIL, ['--version'], { stdio: 'ignore' }).status === 0;
/** True when every forge artifact this harness deploys exists. */
export const artifactsOk = Object.values(ARTIFACTS).every((p) => existsSync(p));
/** REQUIRE_ANVIL=1 (CI): a missing anvil or artifact is a hard failure, never a skip. */
export const requireAnvil = process.env['REQUIRE_ANVIL'] === '1';

const DEPLOYER_KEY: Hex = `0x${'dd'.repeat(32)}`;
const RELAYER_A_KEY: Hex = `0x${'a1'.repeat(32)}`;
const RELAYER_B_KEY: Hex = `0x${'b2'.repeat(32)}`;
const ATTACKER_KEY: Hex = `0x${'ad'.repeat(32)}`;
const ZERO_FEE_TO: Address = '0x000000000000000000000000000000000000fee0';
export const OWNER_KEY: Hex = `0x${'7a'.repeat(32)}`;

/** Distinguishes an injected crash from a real failure. */
export class CrashError extends Error {
  public constructor(point: string) {
    super(`injected crash: ${point}`);
    this.name = 'CrashError';
  }
}

function readArtifact(path: string): { abi: Abi; bytecode: Hex } {
  const j = JSON.parse(readFileSync(path, 'utf8')) as { abi: Abi; bytecode: { object: Hex } };
  return { abi: j.abi, bytecode: j.bytecode.object };
}

function startAnvil(): Promise<{ proc: ChildProcess; url: string }> {
  return new Promise((resolveP, reject) => {
    // stderr is not read: ignore it so an unread pipe can never fill up.
    const proc = spawn(ANVIL, ['--port', '0', '--host', '127.0.0.1', '--chain-id', '31337'], { stdio: ['ignore', 'pipe', 'ignore'] });
    let buf = '';
    let settled = false;
    const onData = (d: Buffer): void => {
      buf += d.toString();
      const m = /Listening on ([0-9.]+:[0-9]+)/.exec(buf);
      if (m?.[1] !== undefined) finish(() => { resolveP({ proc, url: `http://${m[1]}` }); });
    };
    const finish = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      proc.stdout?.off('data', onData);
      proc.stdout?.resume(); // keep draining after the match
      fn();
    };
    const timer = setTimeout(() => { finish(() => { proc.kill('SIGKILL'); reject(new Error('anvil did not start')); }); }, 20_000);
    proc.stdout?.on('data', onData);
    proc.once('error', (e) => { finish(() => { reject(e); }); });
    proc.once('exit', () => { finish(() => { reject(new Error('anvil exited')); }); });
  });
}

/** Revert reason of a viem error: custom error name when decodable, else the short message. */
export function revertName(e: unknown): string {
  if (e instanceof BaseError) {
    const r = e.walk((x) => x instanceof ContractFunctionRevertedError);
    if (r instanceof ContractFunctionRevertedError) return r.data?.errorName ?? r.reason ?? r.shortMessage;
    return e.shortMessage;
  }
  return e instanceof Error ? e.message : String(e);
}

/** Per-relayer fee policy and key. `fee = max(amount * bps / 10_000, minFee)`. */
export interface RelayerPolicy {
  bps: bigint;
  minFee: bigint;
  feeTo: Address;
  readonly account: PrivateKeyAccount;
}

/** Hooks to inject faults around a relayer submission (crash points, tampering). */
export interface SubmitHooks {
  /** Runs before anything is sent; may throw {@link CrashError} (crash after persist-before-sign, before submit). */
  beforeSend?: (relayerId: string, body: SweepSubmission) => void | Promise<void>;
  /** Rewrites the body before it reaches the contract (tampering). */
  mutate?: (body: SweepSubmission) => SweepSubmission;
  /** Runs after the tx is mined; may throw {@link CrashError} (crash between mining and the `submitted` save). */
  afterMined?: (relayerId: string, body: SweepSubmission, txHash: Hex) => void | Promise<void>;
}

/** A confirmed relayer transaction. */
export interface MinedSweep {
  readonly relayerId: string;
  readonly body: SweepSubmission;
  readonly txHash: Hex;
}

/** The deployed rig: real `GhostPaySweepRelayer`, `PermitToken` (ERC-2612) and a plain ERC-20 without permit. */
export class Rig {
  public readonly pub: PublicClient;
  public readonly policies: Record<string, RelayerPolicy>;
  public readonly attacker = privateKeyToAccount(ATTACKER_KEY);
  public readonly owner = privateKeyToAccount(OWNER_KEY);
  public hooks: SubmitHooks = {};
  public ttlMs = 60_000;
  public readonly mined: MinedSweep[] = [];
  public readonly quoteLog: { relayerId: string; req: { chainId: number; token: Address; amount: string } }[] = [];
  public submitCalls = 0;
  public readReads = 0;
  /** Wall clock the hops package sees. Aligned to chain time by {@link advanceTo}. */
  public nowMs = 0;

  private constructor(
    public readonly url: string,
    public readonly proc: ChildProcess,
    public readonly sweepRelayer: Address,
    public readonly token: Address,
    public readonly plainToken: Address,
    public readonly abis: { sweepRelayer: Abi; permitToken: Abi; plainToken: Abi },
    private readonly deployer: PrivateKeyAccount,
  ) {
    this.pub = createPublicClient({ transport: http(url), pollingInterval: 25 });
    this.policies = {
      a: { bps: 50n, minFee: 0n, feeTo: ZERO_FEE_TO, account: privateKeyToAccount(RELAYER_A_KEY) },
      b: { bps: 50n, minFee: 0n, feeTo: ZERO_FEE_TO, account: privateKeyToAccount(RELAYER_B_KEY) },
    };
  }

  /** Starts anvil, funds the local actors with native gas, deploys the real contracts. */
  public static async start(): Promise<Rig> {
    const a = await startAnvil();
    try {
      const deployer = privateKeyToAccount(DEPLOYER_KEY);
      const fund = [DEPLOYER_KEY, RELAYER_A_KEY, RELAYER_B_KEY, ATTACKER_KEY].map((k) => privateKeyToAccount(k).address);
      for (const addr of fund) await rpcCall(a.url, 'anvil_setBalance', [addr, '0x56bc75e2d63100000']);
      const pub = createPublicClient({ transport: http(a.url), pollingInterval: 25 });
      const wallet = createWalletClient({ account: deployer, transport: http(a.url) });
      const deploy = async (path: string, args: readonly unknown[] = []): Promise<{ address: Address; abi: Abi }> => {
        const art = readArtifact(path);
        const hash = await wallet.deployContract({ abi: art.abi, bytecode: art.bytecode, args, chain: null });
        const r = await pub.waitForTransactionReceipt({ hash });
        return { address: getAddress(r.contractAddress as Address), abi: art.abi };
      };
      const sweep = await deploy(ARTIFACTS.sweepRelayer);
      const permit = await deploy(ARTIFACTS.permitToken, [6]);
      const plain = await deploy(ARTIFACTS.plainToken, ['Plain', 'PLN', 6]);
      return new Rig(a.url, a.proc, sweep.address, permit.address, plain.address, { sweepRelayer: sweep.abi, permitToken: permit.abi, plainToken: plain.abi }, deployer);
    } catch (e) {
      a.proc.kill('SIGKILL');
      throw e;
    }
  }

  /** Fee policy and key of relayer `id` ('a' or 'b'). */
  public policy(id: string): RelayerPolicy {
    const p = this.policies[id];
    if (p === undefined) throw new Error(`unknown relayer ${id}`);
    return p;
  }

  /** Resets per-test state: hooks, logs, counters, fee policies, and fee recipients unique to `seed` (so balances need no deltas). */
  public resetFor(seed: string, bps: { a: bigint; b: bigint } = { a: 50n, b: 50n }): void {
    this.hooks = {};
    this.ttlMs = 60_000;
    this.mined.length = 0;
    this.quoteLog.length = 0;
    this.submitCalls = 0;
    this.readReads = 0;
    for (const id of ['a', 'b'] as const) {
      const p = this.policy(id);
      p.bps = bps[id];
      p.minFee = 0n;
      p.feeTo = getAddress(`0x${Buffer.from(sha256(new TextEncoder().encode(`${seed}:feeTo:${id}`))).toString('hex').slice(0, 40)}`);
    }
  }

  /** Stops anvil. */
  public stop(): void {
    this.proc.kill('SIGKILL');
  }

  public get chainId(): number {
    return 31337;
  }

  /** Relayer ABI plus the token's custom errors, so reverts raised inside the token decode by name. */
  public get callAbi(): Abi {
    return [...this.abis.sweepRelayer, ...this.abis.permitToken.filter((i) => i.type === 'error')];
  }

  /** Wallet client signing locally with `account`. */
  public wallet(account: PrivateKeyAccount): WalletClient<HttpTransport, undefined, PrivateKeyAccount> {
    return createWalletClient({ account, transport: http(this.url) });
  }

  /** Mints `amount` of the permit token (or the plain token) to `to`: stands in for `P -> Router -> S1`. */
  public async mint(to: Address, amount: bigint, which: 'permit' | 'plain' = 'permit'): Promise<void> {
    const address = which === 'permit' ? this.token : this.plainToken;
    const abi = which === 'permit' ? this.abis.permitToken : this.abis.plainToken;
    const hash = await this.wallet(this.deployer).writeContract({ address, abi, functionName: 'mint', args: [to, amount], chain: null });
    await this.pub.waitForTransactionReceipt({ hash });
  }

  public async balanceOf(owner: Address, token: Address = this.token): Promise<bigint> {
    return (await this.pub.readContract({ address: token, abi: this.abis.permitToken, functionName: 'balanceOf', args: [owner] })) as bigint;
  }

  public async allowance(owner: Address, spender: Address = this.sweepRelayer): Promise<bigint> {
    return (await this.pub.readContract({ address: this.token, abi: this.abis.permitToken, functionName: 'allowance', args: [owner, spender] })) as bigint;
  }

  public async permitNonce(owner: Address): Promise<bigint> {
    return (await this.pub.readContract({ address: this.token, abi: this.abis.permitToken, functionName: 'nonces', args: [owner] })) as bigint;
  }

  public async nonceUsedOnChain(owner: Address, nonce: bigint): Promise<boolean> {
    return (await this.pub.readContract({ address: this.sweepRelayer, abi: this.abis.sweepRelayer, functionName: 'nonceUsed', args: [owner, nonce] })) as boolean;
  }

  public async nativeBalance(a: Address): Promise<bigint> {
    return this.pub.getBalance({ address: a });
  }

  public async txCount(a: Address): Promise<number> {
    return this.pub.getTransactionCount({ address: a });
  }

  public async chainTimeS(): Promise<bigint> {
    return (await this.pub.getBlock()).timestamp;
  }

  /** Decoded `Swept` logs of the real contract, oldest first. */
  public async sweptLogs(): Promise<{ token: Address; owner: Address; destination: Address; amount: bigint; fee: bigint; txHash: Hex }[]> {
    const logs = await this.pub.getContractEvents({ address: this.sweepRelayer, abi: this.abis.sweepRelayer, eventName: 'Swept', fromBlock: 0n });
    return logs.map((l) => {
      const a = l.args as { token: Address; owner: Address; destination: Address; amount: bigint; fee: bigint };
      return { token: getAddress(a.token), owner: getAddress(a.owner), destination: getAddress(a.destination), amount: a.amount, fee: a.fee, txHash: l.transactionHash };
    });
  }

  /** Aligns the wall clock to a freshly mined block (chain time) and returns it. */
  public async syncClock(): Promise<number> {
    await rpcCall(this.url, 'evm_mine', []);
    this.nowMs = Number(await this.chainTimeS()) * 1000;
    return this.nowMs;
  }

  /**
   * Moves the wall clock forward and mines a block at that time, so on-chain deadlines see it too.
   * With `mine: false` the next block (the next transaction) is pinned to exactly that second instead.
   */
  public async advanceTo(ms: number, opts: { mine?: boolean } = {}): Promise<void> {
    if (ms < this.nowMs) throw new Error('clock cannot go backwards');
    const latest = Number(await this.chainTimeS());
    const target = Math.max(Math.floor(ms / 1000), latest + 1);
    await rpcCall(this.url, 'evm_setNextBlockTimestamp', [target]);
    if (opts.mine !== false) await rpcCall(this.url, 'evm_mine', []);
    this.nowMs = Math.max(ms, target * 1000);
  }

  /** Fresh tx hash list helper: sends `sweepWithPermit` from relayer `relayerId`; reverts throw (viem simulates first) unless `forceMine`. */
  public async send(relayerId: string, body: SweepSubmission, opts: { forceMine?: boolean } = {}): Promise<{ hash: Hex; receipt: TransactionReceipt }> {
    const policy = this.policy(relayerId);
    const o = body.order;
    const hash = await this.wallet(policy.account).writeContract({
      address: this.sweepRelayer,
      abi: this.callAbi,
      functionName: 'sweepWithPermit',
      args: [
        { token: o.token, owner: o.owner, destination: o.destination, feeTo: o.feeTo, amount: BigInt(o.amount), fee: BigInt(o.fee), deadline: BigInt(o.deadline), nonce: BigInt(o.nonce) },
        body.signature,
        { value: BigInt(body.permit.value), deadline: BigInt(body.permit.deadline), v: body.permit.v, r: body.permit.r, s: body.permit.s },
      ],
      chain: null,
      ...(opts.forceMine === true ? { gas: 1_000_000n } : {}),
    });
    const receipt = await this.pub.waitForTransactionReceipt({ hash });
    return { hash, receipt };
  }

  /** `RelayerClient` over the real contract: a quote policy per relayer id, submissions mined by that relayer's own local key. */
  public readonly relayer: RelayerClient = {
    quote: (relayerId, req): Promise<HopQuote> => {
      this.quoteLog.push({ relayerId, req: { ...req } });
      const p = this.policy(relayerId);
      const raw = (BigInt(req.amount) * p.bps) / 10_000n;
      return Promise.resolve({ fee: raw > p.minFee ? raw : p.minFee, feeTo: p.feeTo, expiresAtMs: this.nowMs + this.ttlMs });
    },
    submit: async (relayerId, body) => {
      this.submitCalls++;
      await this.hooks.beforeSend?.(relayerId, body);
      const sent = this.hooks.mutate === undefined ? body : this.hooks.mutate(body);
      const { hash, receipt } = await this.send(relayerId, sent);
      if (receipt.status !== 'success') throw new Error('relayer tx reverted');
      this.mined.push({ relayerId, body: sent, txHash: hash });
      await this.hooks.afterMined?.(relayerId, sent, hash);
      return { txHash: hash };
    },
  };

  /** `ChainReader` over viem reads. `domainSeparator` makes the permit builder compare the token's real domain with the plan's chain id. */
  public chainReader(opts: { domainSeparator?: boolean } = {}): ChainReader {
    const reader: PermitReader = {
      name: async (token) => { this.readReads++; return (await this.pub.readContract({ address: token, abi: this.abis.permitToken, functionName: 'name' })) as string; },
      version: async (token) => {
        this.readReads++;
        const d = (await this.pub.readContract({ address: token, abi: this.abis.permitToken, functionName: 'eip712Domain' })) as readonly unknown[];
        return d[2] as string;
      },
      nonce: async (token, owner) => { this.readReads++; return (await this.pub.readContract({ address: token, abi: this.abis.permitToken, functionName: 'nonces', args: [owner] })) as bigint; },
      ...(opts.domainSeparator === false
        ? {}
        : {
          domainSeparator: async (token: Address): Promise<Hex> => {
            this.readReads++;
            return (await this.pub.readContract({ address: token, abi: this.abis.permitToken, functionName: 'DOMAIN_SEPARATOR' })) as Hex;
          },
        }),
    };
    return {
      tokenBalance: async (token, owner) => { this.readReads++; return this.balanceOf(owner, token); },
      nonceUsed: async (owner, nonce) => { this.readReads++; return this.nonceUsedOnChain(owner, nonce); },
      permitReader: reader,
    };
  }

  /** Caller-side ERC-2612 capability probe (HOP-REQ-10): `DOMAIN_SEPARATOR()` and `nonces(owner)` must both answer. */
  public async supportsPermit(token: Address): Promise<boolean> {
    try {
      await this.pub.readContract({ address: token, abi: this.abis.permitToken, functionName: 'DOMAIN_SEPARATOR' });
      await this.pub.readContract({ address: token, abi: this.abis.permitToken, functionName: 'nonces', args: [this.attacker.address] });
      return true;
    } catch {
      return false;
    }
  }
}

async function rpcCall(url: string, method: string, params: unknown[]): Promise<unknown> {
  const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  const j = (await res.json()) as { result?: unknown; error?: { message: string } };
  if (j.error !== undefined) throw new Error(`${method}: ${j.error.message}`);
  return j.result;
}

/** Deterministic AES-GCM sealer (key and IVs from seeds) for the sealed plan store; test-only stand-in for secret-box. */
export function aesSealer(keySeed: string, ivSeed: string): Sealer {
  const keyBytes = new Uint8Array(32);
  seededRng(`${keySeed}:key`).getRandomValues(keyBytes);
  const ivRng = seededRng(`${ivSeed}:iv`);
  const key = crypto.subtle.importKey('raw', keyBytes, 'AES-GCM', false, ['encrypt', 'decrypt']);
  return {
    seal: async (plain) => {
      const iv = new Uint8Array(12);
      ivRng.getRandomValues(iv);
      const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await key, Uint8Array.from(plain)));
      const out = new Uint8Array(iv.length + ct.length);
      out.set(iv);
      out.set(ct, iv.length);
      return out;
    },
    open: async (sealed) => new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: Uint8Array.from(sealed.subarray(0, 12)) }, await key, Uint8Array.from(sealed.subarray(12)))),
  };
}
