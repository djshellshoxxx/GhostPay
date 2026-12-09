/**
 * Local-anvil harness for the hops contract qualification (spec test 3, acceptance 2 and 5).
 *
 * The anvil start-up and artifact loading follow `apps/relayer/src/e2e.anvil.test.ts` (same repo,
 * UNLICENSED). Everything here is synthetic: chain 31337 on 127.0.0.1, throwaway keys, a mock
 * ERC-2612 token. No public network is touched.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  createPublicClient,
  createWalletClient,
  decodeEventLog,
  getAddress,
  http,
  parseAbi,
  type Abi,
  type Address,
  type Hex,
  type PublicClient,
  type TransactionReceipt,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { unsafeRevealSecret, type SecretScalar } from '@ghostpay/core-crypto';
import type { ChainReader, HopQuote, RelayerClient, SweepSubmission } from '../src/types.js';

export const ANVIL = process.env['ANVIL_BIN'] ?? 'anvil';
const anvilVersion = spawnSync(ANVIL, ['--version'], { encoding: 'utf8' });
export const ANVIL_VERSION = anvilVersion.status === 0 ? anvilVersion.stdout.split('\n')[0] ?? '' : '';
export const OUT = resolve(import.meta.dirname, '../../contracts/out');
export const ARTIFACTS = {
  sweepRelayer: `${OUT}/GhostPaySweepRelayer.sol/GhostPaySweepRelayer.json`,
  token: `${OUT}/PermitToken.sol/PermitToken.json`,
  router: `${OUT}/GhostPayRouter.sol/GhostPayRouter.json`,
  announcer: `${OUT}/ERC5564Announcer.sol/ERC5564Announcer.json`,
} as const;
export const available = ANVIL_VERSION !== '' && Object.values(ARTIFACTS).every((p) => existsSync(p));
/** With REQUIRE_ANVIL=1 a missing anvil or artifact is a failure, never a silent skip. */
export const mustRun = process.env['REQUIRE_ANVIL'] === '1';
export const CHAIN_ID = 31337;

export interface Artifact {
  readonly abi: Abi;
  readonly bytecode: Hex;
  readonly deployedBytecode: Hex;
  readonly immutables: readonly { readonly start: number; readonly length: number }[];
  readonly sha256: string;
}

/** Loads a forge artifact and records the SHA-256 of the JSON file (artifact pinning evidence). */
export function artifact(path: string): Artifact {
  const raw = readFileSync(path);
  const j = JSON.parse(raw.toString('utf8')) as {
    abi: Abi;
    bytecode: { object: Hex };
    deployedBytecode: { object: Hex; immutableReferences?: Record<string, { start: number; length: number }[]> };
  };
  return {
    abi: j.abi,
    bytecode: j.bytecode.object,
    deployedBytecode: j.deployedBytecode.object,
    immutables: Object.values(j.deployedBytecode.immutableReferences ?? {}).flat(),
    sha256: createHash('sha256').update(raw).digest('hex'),
  };
}

/**
 * Artifacts read on first use, not at module or suite collection. Vitest runs a skipped suite's
 * factory while collecting, so an eager read fails with ENOENT on a checkout without
 * `packages/contracts/out` (CI shards that do not run forge build).
 */
export function lazyArtifacts<K extends string>(paths: Readonly<Record<K, string>>): Readonly<Record<K, Artifact>> {
  const cache = new Map<K, Artifact>();
  const out = {} as Record<K, Artifact>;
  for (const k of Object.keys(paths) as K[]) {
    Object.defineProperty(out, k, {
      enumerable: true,
      get: (): Artifact => {
        const hit = cache.get(k);
        if (hit !== undefined) return hit;
        const a = artifact(paths[k]);
        cache.set(k, a);
        return a;
      },
    });
  }
  return out;
}

/**
 * True when on-chain runtime code equals the artifact's runtime code with immutable slots masked
 * (constructor-set immutables such as the EIP-712 domain cache differ per deployment).
 */
export function codeMatchesArtifact(onchain: Hex, art: Artifact): boolean {
  const a = Buffer.from(onchain.slice(2), 'hex');
  const b = Buffer.from(art.deployedBytecode.slice(2), 'hex');
  if (a.length !== b.length || a.length === 0) return false;
  for (const r of art.immutables) {
    a.fill(0, r.start, r.start + r.length);
    b.fill(0, r.start, r.start + r.length);
  }
  return a.equals(b);
}

/** Starts anvil on an ephemeral loopback port, chain id 31337. */
export function startAnvil(): Promise<{ proc: ChildProcess; url: string }> {
  return new Promise((resolveP, reject) => {
    const proc = spawn(ANVIL, ['--port', '0', '--host', '127.0.0.1', '--chain-id', String(CHAIN_ID)], { stdio: ['ignore', 'pipe', 'pipe'] });
    let buf = '';
    const timer = setTimeout(() => reject(new Error('anvil did not start')), 20_000);
    proc.stdout?.on('data', (d: Buffer) => {
      buf += d.toString();
      const m = /Listening on ([0-9.]+:[0-9]+)/.exec(buf);
      if (m?.[1] !== undefined) {
        clearTimeout(timer);
        resolveP({ proc, url: `http://${m[1]}` });
      }
    });
    proc.once('error', reject);
    proc.once('exit', () => reject(new Error('anvil exited')));
  });
}

/** Raw JSON-RPC call (anvil cheat methods). */
export async function rpc(url: string, method: string, params: unknown[] = []): Promise<unknown> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const j = (await res.json()) as { result?: unknown; error?: { message: string } };
  if (j.error !== undefined) throw new Error(`${method}: ${j.error.message}`);
  return j.result;
}

/** Private key hex of a test scalar (test-only; real code never reveals keys). */
export function keyHex(secret: SecretScalar): Hex {
  return `0x${Buffer.from(unsafeRevealSecret(secret)).toString('hex')}`;
}

export const ERC20 = parseAbi([
  'function balanceOf(address) view returns (uint256)',
  'function allowance(address,address) view returns (uint256)',
  'function nonces(address) view returns (uint256)',
  'function name() view returns (string)',
  'function DOMAIN_SEPARATOR() view returns (bytes32)',
  'function mint(address,uint256)',
  'function approve(address,uint256) returns (bool)',
  'event Transfer(address indexed from, address indexed to, uint256 value)',
]);

/** Test relayer: a hot key that submits `sweepWithPermit` itself, with a fixed bps fee and its own fee address. */
export interface TestRelayer {
  readonly id: string;
  readonly hotKey: Hex;
  readonly feeTo: Address;
  feeBps: bigint;
  quoteTtlMs: number;
  /** When set, `submit` sends the tx and then throws (ambiguous response after a landed order). */
  loseResponse: boolean;
  /** When set, `submit` throws before sending (relayer down). */
  down: boolean;
}

export interface SubmittedTx {
  readonly relayerId: string;
  readonly hash: Hex;
  readonly body: SweepSubmission;
}

/** RelayerClient over real anvil transactions. Quote: `fee = floor(amount * bps / 10_000)`. */
export function anvilRelayerClient(o: {
  readonly url: string;
  readonly sweepRelayer: () => Address;
  readonly abi: Abi;
  readonly relayers: readonly TestRelayer[];
  readonly clockMs: () => number;
  readonly log: SubmittedTx[];
  readonly quotes: { relayerId: string; req: object }[];
  /** Signed bodies a `down` relayer received but never sent (for contract-side checks). */
  readonly withheld?: SweepSubmission[];
}): RelayerClient {
  const find = (id: string): TestRelayer => {
    const r = o.relayers.find((x) => x.id === id);
    if (r === undefined) throw new Error('unknown relayer');
    return r;
  };
  return {
    quote: (relayerId, req): Promise<HopQuote> => {
      o.quotes.push({ relayerId, req });
      const r = find(relayerId);
      return Promise.resolve({ fee: (BigInt(req.amount) * r.feeBps) / 10_000n, feeTo: r.feeTo, expiresAtMs: o.clockMs() + r.quoteTtlMs });
    },
    submit: async (relayerId, body) => {
      const r = find(relayerId);
      if (r.down) {
        o.withheld?.push(body);
        throw new Error('relayer unavailable');
      }
      const hash = await sendSweep(o.url, o.sweepRelayer(), o.abi, r.hotKey, body);
      o.log.push({ relayerId, hash, body });
      if (r.loseResponse) throw new Error('response lost');
      return { txHash: hash };
    },
  };
}

/** Converts a hops submission into contract call arguments. */
export function sweepArgs(body: SweepSubmission): readonly unknown[] {
  const s = body.order;
  return [
    {
      token: s.token, owner: s.owner, destination: s.destination, feeTo: s.feeTo,
      amount: BigInt(s.amount), fee: BigInt(s.fee), deadline: BigInt(s.deadline), nonce: BigInt(s.nonce),
    },
    body.signature,
    { value: BigInt(body.permit.value), deadline: BigInt(body.permit.deadline), v: body.permit.v, r: body.permit.r, s: body.permit.s },
  ];
}

/** Sends `sweepWithPermit` from `hotKey` with a fixed gas limit (so reverting orders still land as failed receipts). */
export async function sendSweep(url: string, contract: Address, abi: Abi, hotKey: Hex, body: SweepSubmission, gas = 400_000n): Promise<Hex> {
  const account = privateKeyToAccount(hotKey);
  const w = createWalletClient({ account, transport: http(url) });
  return w.writeContract({ address: contract, abi, functionName: 'sweepWithPermit', args: sweepArgs(body), chain: null, gas });
}

/** Simulates `sweepWithPermit`; returns the custom error name, or null when it would succeed. */
export async function simulateSweepError(pub: PublicClient, contract: Address, abi: Abi, from: Address, body: SweepSubmission): Promise<string | null> {
  try {
    await pub.simulateContract({ address: contract, abi, functionName: 'sweepWithPermit', args: sweepArgs(body), account: from });
    return null;
  } catch (e) {
    const err = e as { walk?: (fn: (x: unknown) => boolean) => unknown };
    const found = err.walk?.((x) => typeof x === 'object' && x !== null && 'data' in x && typeof (x as { data?: { errorName?: unknown } }).data?.errorName === 'string') as
      | { data: { errorName: string } }
      | undefined;
    return found?.data.errorName ?? 'UNKNOWN_REVERT';
  }
}

/** ChainReader backed by the real token and sweep contract. */
export function anvilChainReader(pub: PublicClient, sweepRelayer: () => Address, abi: Abi): ChainReader {
  return {
    tokenBalance: (token, owner) => pub.readContract({ address: token, abi: ERC20, functionName: 'balanceOf', args: [owner] }),
    nonceUsed: async (owner, nonce) =>
      (await pub.readContract({ address: sweepRelayer(), abi, functionName: 'nonceUsed', args: [owner, nonce] })) as boolean,
    permitReader: {
      name: (token) => pub.readContract({ address: token, abi: ERC20, functionName: 'name' }),
      version: () => Promise.resolve('1'),
      nonce: (token, owner) => pub.readContract({ address: token, abi: ERC20, functionName: 'nonces', args: [owner] }),
      domainSeparator: (token) => pub.readContract({ address: token, abi: ERC20, functionName: 'DOMAIN_SEPARATOR' }),
    },
  };
}

/** Decoded `Swept` events of a receipt. */
export function sweptEvents(receipt: TransactionReceipt, abi: Abi): { token: Address; owner: Address; destination: Address; amount: bigint; fee: bigint }[] {
  const out: { token: Address; owner: Address; destination: Address; amount: bigint; fee: bigint }[] = [];
  for (const log of receipt.logs) {
    try {
      const ev = decodeEventLog({ abi, data: log.data, topics: log.topics });
      if (ev.eventName === 'Swept') {
        const a = ev.args as unknown as { token: Address; owner: Address; destination: Address; amount: bigint; fee: bigint };
        out.push({ token: getAddress(a.token), owner: getAddress(a.owner), destination: getAddress(a.destination), amount: a.amount, fee: a.fee });
      }
    } catch {
      // not a relayer event
    }
  }
  return out;
}

export function publicClient(url: string): PublicClient {
  return createPublicClient({ transport: http(url), pollingInterval: 25 });
}
