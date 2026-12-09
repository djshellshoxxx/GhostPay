/**
 * Local-anvil harness for the contract-level differential (test-only, excluded from coverage).
 * Spawns anvil on 127.0.0.1, deploys the COMPILED announcer, router and mock tokens from packages/contracts/out,
 * and offers raw JSON-RPC helpers. Only synthetic data, only a local node.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { decodeErrorResult, decodeEventLog, encodeDeployData, encodeFunctionData, getAddress, keccak256, toHex, type Abi, type Address, type Hex } from 'viem';

export const ANVIL = process.env['ANVIL_BIN'] ?? (existsSync('/root/.foundry/bin/anvil') ? '/root/.foundry/bin/anvil' : 'anvil');
export const OUT = resolve(import.meta.dirname, '../../contracts/out');
export const ART = {
  router: `${OUT}/GhostPayRouter.sol/GhostPayRouter.json`,
  announcer: `${OUT}/ERC5564Announcer.sol/ERC5564Announcer.json`,
  token: `${OUT}/MockERC20.sol/MockERC20.json`,
};
export const REQUIRE_ANVIL = process.env['REQUIRE_ANVIL'] === '1';

function anvilOnPath(): boolean {
  if (ANVIL.includes('/')) return existsSync(ANVIL);
  return (process.env['PATH'] ?? '').split(':').some((d) => existsSync(`${d}/${ANVIL}`));
}
export const AVAILABLE = anvilOnPath() && Object.values(ART).every((p) => existsSync(p));

/** Anvil default accounts (public, well-known test keys; unlocked on the node, so no signing code is needed). */
export const DEPLOYER: Address = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';
export const FEE_RECIPIENT: Address = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
export const PAYER: Address = '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC';
export const NATIVE_ASSET: Address = '0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE';
export const ERC20_MARKER = 'a9059cbb';
export const NATIVE_MARKER = 'eeeeeeee';

interface Artifact {
  readonly abi: Abi;
  readonly bytecode: Hex;
}
function artifact(path: string): Artifact {
  const j = JSON.parse(readFileSync(path, 'utf8')) as { abi: Abi; bytecode: { object: Hex } };
  return { abi: j.abi, bytecode: j.bytecode.object };
}

export function startAnvil(): Promise<{ proc: ChildProcess; url: string }> {
  return new Promise((resolveP, reject) => {
    const proc = spawn(ANVIL, ['--port', '0', '--host', '127.0.0.1', '--chain-id', '31337'], { stdio: ['ignore', 'pipe', 'pipe'] });
    let buf = '';
    const timer = setTimeout(() => {
      reject(new Error('anvil did not start'));
    }, 20_000);
    proc.stdout?.on('data', (d: Buffer) => {
      buf += d.toString();
      const m = /Listening on ([0-9.]+:[0-9]+)/.exec(buf);
      if (m?.[1] !== undefined) {
        clearTimeout(timer);
        resolveP({ proc, url: `http://${m[1]}` });
      }
    });
    proc.once('error', reject);
    proc.once('exit', () => {
      reject(new Error('anvil exited'));
    });
  });
}

/** JSON-RPC error carrying the node's revert data when present. */
export class RpcError extends Error {
  public readonly data: Hex | undefined;
  public constructor(message: string, data: Hex | undefined) {
    super(message);
    this.data = data;
  }
}

export interface Env {
  readonly url: string;
  readonly router: Address;
  readonly announcer: Address;
  readonly tokens: Readonly<Record<6 | 18, Address>>;
  readonly routerAbi: Abi;
  readonly announcerAbi: Abi;
  readonly erc20Abi: Abi;
}

export async function rpc(url: string, method: string, params: unknown[] = []): Promise<unknown> {
  const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  const j = (await res.json()) as { result?: unknown; error?: { message: string; data?: unknown } };
  if (j.error !== undefined) {
    const d = j.error.data;
    throw new RpcError(j.error.message, typeof d === 'string' && d.startsWith('0x') ? (d as Hex) : undefined);
  }
  return j.result;
}

let minedTxs = 0;
/** Number of transactions sent through this module (deploy, mint, approve and every `send`), for the report only. */
export function minedTxCount(): number {
  return minedTxs;
}

async function mine(url: string, tx: Record<string, unknown>): Promise<Hex> {
  minedTxs += 1;
  const hash = (await rpc(url, 'eth_sendTransaction', [tx])) as Hex;
  for (let i = 0; i < 400; i += 1) {
    const r = (await rpc(url, 'eth_getTransactionReceipt', [hash])) as { status: Hex } | null;
    if (r !== null) return hash;
    await new Promise((res) => setTimeout(res, 5));
  }
  throw new Error('receipt timeout');
}

export async function deployEnv(url: string): Promise<Env> {
  const deploy = async (path: string, args: readonly unknown[] = []): Promise<{ address: Address; art: Artifact }> => {
    const art = artifact(path);
    const data = encodeDeployData({ abi: art.abi, bytecode: art.bytecode, args });
    const hash = await mine(url, { from: DEPLOYER, data });
    const r = (await rpc(url, 'eth_getTransactionReceipt', [hash])) as { contractAddress: Address; status: Hex };
    if (r.status !== '0x1') throw new Error(`deploy failed ${path}`);
    return { address: getAddress(r.contractAddress), art };
  };
  const ann = await deploy(ART.announcer);
  const rt = await deploy(ART.router, [ann.address, FEE_RECIPIENT]);
  const t6 = await deploy(ART.token, ['Mock USDC', 'mUSDC', 6]);
  const t18 = await deploy(ART.token, ['Mock DAI', 'mDAI', 18]);
  const env: Env = { url, router: rt.address, announcer: ann.address, tokens: { 6: t6.address, 18: t18.address }, routerAbi: rt.art.abi, announcerAbi: ann.art.abi, erc20Abi: t6.art.abi };
  // Total supply per token is 2^255, below 2^256 - 1; the largest router gross is about 2^251.7.
  const mintAmount = 1n << 255n;
  for (const t of [t6.address, t18.address]) {
    await mine(url, { from: DEPLOYER, to: t, data: encodeFunctionData({ abi: env.erc20Abi, functionName: 'mint', args: [PAYER, mintAmount] }) });
    await mine(url, { from: PAYER, to: t, data: encodeFunctionData({ abi: env.erc20Abi, functionName: 'approve', args: [env.router, (1n << 256n) - 1n] }) });
  }
  await rpc(url, 'anvil_setBalance', [PAYER, toHex(10n ** 30n)]);
  return env;
}

export async function erc20Balance(env: Env, token: Address, who: Address): Promise<bigint> {
  const data = encodeFunctionData({ abi: env.erc20Abi, functionName: 'balanceOf', args: [who] });
  return BigInt((await rpc(env.url, 'eth_call', [{ to: token, data }, 'latest'])) as Hex);
}

export async function nativeBalance(env: Env, who: Address): Promise<bigint> {
  return BigInt((await rpc(env.url, 'eth_getBalance', [who, 'latest'])) as Hex);
}

export async function latestTimestamp(env: Env): Promise<bigint> {
  const b = (await rpc(env.url, 'eth_getBlockByNumber', ['latest', false])) as { timestamp: Hex };
  return BigInt(b.timestamp);
}

/** Deterministic 20-byte address and 33-byte compressed-key-shaped value from a label (synthetic; not on-curve). */
export function deriveStealth(label: string): Address {
  return getAddress(`0x${keccak256(toHex(`stealth:${label}`)).slice(26)}`);
}
export function deriveEphemeral(label: string): Hex {
  const h = keccak256(toHex(`eph:${label}`));
  const prefix = BigInt(h) % 2n === 0n ? '02' : '03';
  return `0x${prefix}${keccak256(toHex(`ephx:${label}`)).slice(2)}`;
}

export function viewTagFor(label: string): string {
  return keccak256(toHex(`tag:${label}`)).slice(2, 4);
}

/** metadata = viewTag(1) || marker(4) || asset(20) || net(32, big-endian). */
export function encodeMetadata(viewTag: string, marker: string, asset: Address, net: bigint): Hex {
  if (net < 0n || net >= 1n << 256n) throw new RangeError('net out of uint256');
  return `0x${viewTag}${marker}${asset.slice(2).toLowerCase()}${net.toString(16).padStart(64, '0')}`;
}

export interface SendResult {
  readonly status: 'success' | 'reverted';
  readonly gasUsed: bigint;
  readonly effectiveGasPrice: bigint;
  readonly blockTimestamp: bigint;
  readonly feeCollected: readonly { asset: Address; fee: bigint }[];
  readonly announcements: readonly { stealth: Address; caller: Address; ephemeralPubKey: Hex; metadata: Hex }[];
  readonly hash: Hex;
}

/** Sends a tx; with `forceGas` a reverting tx is mined (status reverted) instead of failing at estimation. */
export async function send(env: Env, tx: { to: Address; data: Hex; value?: bigint; forceGas?: boolean; nextTimestamp?: bigint }): Promise<SendResult> {
  if (tx.nextTimestamp !== undefined) await rpc(env.url, 'evm_setNextBlockTimestamp', [Number(tx.nextTimestamp)]);
  const body: Record<string, unknown> = { from: PAYER, to: tx.to, data: tx.data };
  if (tx.value !== undefined) body['value'] = toHex(tx.value);
  if (tx.forceGas === true) body['gas'] = toHex(8_000_000n);
  const hash = await mine(env.url, body);
  const r = (await rpc(env.url, 'eth_getTransactionReceipt', [hash])) as {
    status: Hex;
    gasUsed: Hex;
    effectiveGasPrice: Hex;
    blockNumber: Hex;
    logs: { address: Address; topics: Hex[]; data: Hex }[];
  };
  const block = (await rpc(env.url, 'eth_getBlockByNumber', [r.blockNumber, false])) as { timestamp: Hex };
  const feeCollected: { asset: Address; fee: bigint }[] = [];
  const announcements: { stealth: Address; caller: Address; ephemeralPubKey: Hex; metadata: Hex }[] = [];
  for (const l of r.logs) {
    if (l.address.toLowerCase() === env.router.toLowerCase()) {
      const ev = decodeEventLog({ abi: env.routerAbi, data: l.data, topics: l.topics as [Hex, ...Hex[]] });
      if (ev.eventName === 'FeeCollected') {
        const a = ev.args as unknown as { token: Address; amount: bigint };
        feeCollected.push({ asset: getAddress(a.token), fee: a.amount });
      }
    } else if (l.address.toLowerCase() === env.announcer.toLowerCase()) {
      const ev = decodeEventLog({ abi: env.announcerAbi, data: l.data, topics: l.topics as [Hex, ...Hex[]] });
      const a = ev.args as unknown as { stealthAddress: Address; caller: Address; ephemeralPubKey: Hex; metadata: Hex };
      announcements.push({ stealth: getAddress(a.stealthAddress), caller: getAddress(a.caller), ephemeralPubKey: a.ephemeralPubKey, metadata: a.metadata });
    }
  }
  return { status: r.status === '0x1' ? 'success' : 'reverted', gasUsed: BigInt(r.gasUsed), effectiveGasPrice: BigInt(r.effectiveGasPrice), blockTimestamp: BigInt(block.timestamp), feeCollected, announcements, hash };
}

/** Reason of a call that must revert, via eth_call: a custom error name or `Panic(0x..)`. */
export async function revertReason(env: Env, tx: { to: Address; data: Hex; value?: bigint }): Promise<string> {
  const body: Record<string, unknown> = { from: PAYER, to: tx.to, data: tx.data };
  if (tx.value !== undefined) body['value'] = toHex(tx.value);
  try {
    await rpc(env.url, 'eth_call', [body, 'latest']);
  } catch (e) {
    if (!(e instanceof RpcError) || e.data === undefined) throw e;
    const d = decodeErrorResult({ abi: env.routerAbi, data: e.data });
    if (d.errorName === 'Panic') return `Panic(0x${(d.args?.[0] as bigint).toString(16)})`;
    return d.errorName;
  }
  throw new Error('call did not revert');
}

export function payErc20Data(env: Env, a: { token: Address; stealth: Address; gross: bigint; minNet: bigint; deadline: bigint; eph: Hex; metadata: Hex }): Hex {
  return encodeFunctionData({ abi: env.routerAbi, functionName: 'payERC20', args: [a.token, a.stealth, a.gross, a.minNet, a.deadline, a.eph, a.metadata] });
}

export function payNativeData(env: Env, a: { stealth: Address; minNet: bigint; deadline: bigint; eph: Hex; metadata: Hex }): Hex {
  return encodeFunctionData({ abi: env.routerAbi, functionName: 'payNative', args: [a.stealth, a.minNet, a.deadline, a.eph, a.metadata] });
}

/** Revert reason of an already mined, reverted tx (callTracer output). */
export async function minedRevertReason(env: Env, hash: Hex): Promise<string> {
  const t = (await rpc(env.url, 'debug_traceTransaction', [hash, { tracer: 'callTracer' }])) as { output?: Hex; error?: string };
  if (t.output === undefined || t.output === '0x') throw new Error(`no revert data (${t.error ?? 'none'})`);
  const d = decodeErrorResult({ abi: env.routerAbi, data: t.output });
  if (d.errorName === 'Panic') return `Panic(0x${(d.args?.[0] as bigint).toString(16)})`;
  return d.errorName;
}
