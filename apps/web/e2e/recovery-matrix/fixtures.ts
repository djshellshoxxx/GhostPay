import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { test as base, expect, type BrowserContext, type Page, type Route } from '@playwright/test';
import { ANNOUNCEMENT_TOPIC, decodePaymentCalldata, findChain, type Address, type Hex } from '@ghostpay/chain-adapters';
import { getAddress } from 'viem';
import { ANVIL_ACCOUNTS, APP_RPC, Anvil, RpcError, loadDevnet, type DevnetState } from '../devnet/chain';
import { PAGES_BASE, PagesNetwork, PagesWallet, type PagesNetworkOptions } from '../devnet/pages';
import { generateKeys } from '../helpers';
import { nav } from '../devnet/ui';

/*
 * One fixture for every recovery-matrix case. run.sh deploys once and saves the chain; each case gets its own anvil
 * loaded from that file, its own network recorder and real on-disk browser profiles that it can close, kill and reopen.
 * Faults are injected only at the two process boundaries a user really has: the RPC connection and the wallet.
 */

export { expect };
export { ANVIL_ACCOUNTS, APP_RPC } from '../devnet/chain';
export const PRICE = 500_000_000_000_000_000n; // 0.5 ETH: every matrix invoice's fixed native amount
export const FEE = (PRICE * 25n) / 10_000n; // the router's fixed 25 bps
export const NET = PRICE - FEE;
export const FINALITY = findChain(84532)!.finalityDepth;
/**
 * Records a known defect that this case runs into and that is fixed in another file's own pull request. The case asserts
 * what still holds; `seen` is what the page shows now, so the runner reports the defect as open or as no longer there.
 * One that `depends` on timing stays listed as open when a run does not hit it.
 * With RECOVERY_MATRIX_STRICT=1 a defect that is seen fails its case: that is the failing test for the fix.
 */
export function openDefect(id: string, what: string, seen: boolean, depends?: 'timing'): void {
  const note = depends === undefined || seen ? '' : ' (depends on timing, not hit in this run)';
  base.info().annotations.push({ type: seen || note !== '' ? 'open-defect' : 'defect-not-seen', description: `${id}: ${what}${note}` });
  if (process.env['RECOVERY_MATRIX_STRICT'] === '1') expect.soft(seen, `${id}: ${what}`).toBe(false);
}
/** Public anvil default accounts (mnemonic "test test ... junk"). LOCAL ONLY; they hold nothing real. */
export const ACCOUNTS = {
  payer: ANVIL_ACCOUNTS.payer,
  secondPayer: ANVIL_ACCOUNTS.reloadPayer,
  stranger: getAddress('0xa0Ee7A142d267C1f36714E4a8F75612F20a79720'), // index 9
  destination: ANVIL_ACCOUNTS.destination,
  otherDestination: getAddress('0x14dC79964da2C08b23698B3D3cc7Ca32193d9955'), // index 7
} as const;

export interface MinedReceipt {
  readonly status: string;
  readonly blockNumber: Hex;
  readonly blockHash: Hex;
  readonly gasUsed: Hex;
  readonly effectiveGasPrice: Hex;
  readonly logs: readonly { readonly address: string; readonly topics: readonly string[] }[];
}

/** One router payment as the chain records it. */
export interface ChainPayment { readonly hash: Hex; readonly stealth: Address; readonly net: bigint; readonly from: Address }

/** The case's own chain. Assertions read it directly, never through the app. */
export class Chain extends Anvil {
  public constructor(rpcUrl: string, public readonly state: DevnetState) { super(rpcUrl); }

  /** A mined receipt; throws while the transaction is not on the canonical chain. */
  async mined(hash: string): Promise<MinedReceipt> {
    const r = await this.call<MinedReceipt | null>('eth_getTransactionReceipt', [hash]);
    if (r === null) throw new Error(`${hash} is not mined`);
    return r;
  }

  /** Exact gas cost of a mined transaction (the OP fee oracle on this chain answers 0). */
  async gasOf(hash: string): Promise<bigint> {
    const r = await this.mined(hash);
    return BigInt(r.gasUsed) * BigInt(r.effectiveGasPrice);
  }

  async pendingNonce(address: string): Promise<number> {
    return Number(BigInt(await this.call<string>('eth_getTransactionCount', [address, 'pending'])));
  }

  async timestamp(): Promise<number> {
    return Number(BigInt((await this.call<{ timestamp: Hex }>('eth_getBlockByNumber', ['latest', false])).timestamp));
  }

  /** Every router payment on the canonical chain, oldest first: the case's proof of "no second payment". */
  async payments(): Promise<readonly ChainPayment[]> {
    const logs = await this.call<{ transactionHash: Hex }[]>('eth_getLogs', [{
      fromBlock: '0x0', toBlock: 'latest', address: this.state.announcer, topics: [ANNOUNCEMENT_TOPIC],
    }]);
    const out: ChainPayment[] = [];
    for (const { transactionHash } of logs) {
      const tx = await this.tx(transactionHash);
      if (tx?.to?.toLowerCase() !== this.state.router.toLowerCase()) continue;
      const p = decodePaymentCalldata({ to: this.state.router, data: tx.input as Hex, value: BigInt(tx.value) }, 84532);
      out.push({ hash: transactionHash, stealth: p.stealth, net: p.net, from: getAddress(tx.from) });
    }
    return out;
  }

  /** Replaces the last `depth` blocks with empty ones at the same height; their transactions are gone from the node. */
  async reorg(depth: number, include: readonly (readonly [Hex, number])[] = []): Promise<void> {
    await this.call('anvil_reorg', [depth, include]);
  }

  async rawTx(hash: string): Promise<Hex> { return this.call<Hex>('eth_getRawTransactionByHash', [hash]); }
}

/**
 * What the RPC connection does to one JSON-RPC call:
 * - `drop`: the request never reaches the node, the browser sees a connection error;
 * - `lose`: the node executes it, the reply is lost (connection error after the fact);
 * - `error`: the node executes it, the reply is a JSON-RPC error;
 * - `answer`: the node is not asked; the RPC answers `result`;
 * - `forward`: another node answers, like a provider that starts serving a different chain (see `Matrix.foreignChain`);
 * - `hang`: the node executes it and the browser never gets an answer while the page is open.
 */
export type Fault =
  | { readonly kind: 'drop' | 'lose' | 'hang' }
  | { readonly kind: 'error'; readonly code: number; readonly message: string }
  | { readonly kind: 'answer'; readonly result: unknown }
  | { readonly kind: 'forward'; readonly to: Anvil };
export type FaultRule = (method: string, params: readonly unknown[]) => Fault | undefined;
const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': 'POST, OPTIONS' };

/** PagesNetwork (records everything, refuses foreign hosts) plus a fault rule on the app's RPC. */
export class MatrixNetwork extends PagesNetwork {
  /** Applies to every request while set. Return undefined to let a call through unchanged. */
  fault: FaultRule | undefined;
  /** Raw transactions the app tried to broadcast that never reached the case's own node (`drop`, `answer`, `forward`). */
  readonly withheldRaw: Hex[] = [];

  public constructor(state: DevnetState, siteOrigin: string, private readonly chain: Chain) { super(state, siteOrigin); }

  override async install(context: BrowserContext, options: PagesNetworkOptions = {}): Promise<void> {
    await super.install(context, options);
    // Registered after PagesNetwork's own handler, so it runs first; without a fault it hands over with fallback().
    await context.route(`${APP_RPC}/**`, (route) => this.maybeFault(route));
  }

  private async maybeFault(route: Route): Promise<void> {
    const body = route.request().postData();
    if (this.fault === undefined || route.request().method() !== 'POST' || body === null) return route.fallback();
    const parsed = JSON.parse(body) as { id: number; method: string; params?: unknown[] };
    // The app sends single calls. A batch here would silently escape the fault rule.
    if (Array.isArray(parsed)) throw new Error('recovery-matrix: unexpected JSON-RPC batch');
    const params = parsed.params ?? [];
    const fault = this.fault(parsed.method, params);
    if (fault === undefined) return route.fallback();
    this.methods.push(parsed.method);
    this.calls.push({ method: parsed.method, params });
    if (parsed.method === 'eth_sendRawTransaction') {
      const withheld = fault.kind === 'drop' || fault.kind === 'answer' || fault.kind === 'forward';
      (withheld ? this.withheldRaw : this.sentRaw).push(params[0] as Hex);
    }
    const reply = (value: object): Promise<void> => route.fulfill({
      status: 200, headers: CORS, contentType: 'application/json', body: JSON.stringify({ jsonrpc: '2.0', id: parsed.id, ...value }),
    });
    if (fault.kind === 'drop') return route.abort('connectionrefused');
    if (fault.kind === 'answer') return reply({ result: fault.result });
    if (fault.kind === 'forward') {
      try {
        return await reply({ result: await fault.to.call(parsed.method, params) });
      } catch (e) {
        if (!(e instanceof RpcError)) throw e;
        return reply({ error: { code: e.code, message: e.message } });
      }
    }
    await this.chain.call(parsed.method, params);
    if (fault.kind === 'lose') return route.abort('connectionreset');
    if (fault.kind === 'error') return reply({ error: { code: fault.code, message: fault.message } });
    // hang: leave the request open; closing the page or the context ends it.
  }
}

/** The wallet side of a lost connection. `normal` answers with the hash as soon as the node accepted the transaction. */
export type WalletMode = 'normal' | 'hold' | 'broadcast-no-reply' | 'broadcast-then-error' | 'broadcast-bad-hash';

export class MatrixWallet extends PagesWallet {
  mode: WalletMode = 'normal';
  /** Requests the user has not decided yet (`hold`), and broadcast hashes the page was never told (`broadcast-*`). */
  readonly held: Record<string, unknown>[] = [];
  readonly unreported: Hex[] = [];
  /** Methods this wallet accepts and never answers, whatever the mode. */
  readonly silent = new Set<string>();

  public constructor(private readonly chain: Chain, account: Address, name?: string) { super(chain, account, name); }

  override async handle(method: string, params: unknown[]): ReturnType<PagesWallet['handle']> {
    if (this.silent.has(method)) {
      this.requests.push(method);
      return new Promise(() => undefined);
    }
    if (method !== 'eth_sendTransaction' || this.mode === 'normal') return super.handle(method, params);
    this.requests.push(method);
    const tx = params[0] as Record<string, unknown>;
    this.sends.push(tx);
    if (this.mode === 'hold') {
      this.held.push(tx);
      return new Promise(() => undefined);
    }
    this.unreported.push(await this.chain.call<Hex>('eth_sendTransaction', [tx]));
    if (this.mode === 'broadcast-no-reply') return new Promise(() => undefined);
    if (this.mode === 'broadcast-bad-hash') return { result: '0x' };
    return { error: { code: -32603, message: 'Internal JSON-RPC error.' } };
  }

  /** The user approves a held request in the wallet, possibly after the page that asked is gone. */
  async approveHeld(): Promise<Hex> {
    const tx = this.held.shift();
    if (tx === undefined) throw new Error('no held wallet request');
    const hash = await this.chain.call<Hex>('eth_sendTransaction', [tx]);
    this.unreported.push(hash);
    return hash;
  }
}

/** A real browser profile on disk: `close` and `kill` end the browser process, `open` starts a new one on the same files. */
export class Profile {
  private context: BrowserContext | undefined;
  public constructor(
    readonly name: string, readonly dir: string, readonly net: MatrixNetwork,
    private readonly launch: (dir: string) => Promise<BrowserContext>,
  ) {}

  async open(options: PagesNetworkOptions = {}): Promise<BrowserContext> {
    if (this.context !== undefined) throw new Error(`${this.name} is already open`);
    this.context = await this.launch(this.dir);
    await this.net.install(this.context, options);
    return this.context;
  }

  get current(): BrowserContext {
    if (this.context === undefined) throw new Error(`${this.name} is closed`);
    return this.context;
  }

  /** A new tab on the site's Home view. Opens the browser first when needed. */
  async tab(wallet?: MatrixWallet): Promise<Page> {
    const context = this.context ?? await this.open();
    const page = await context.newPage();
    if (wallet !== undefined) await wallet.inject(page);
    await page.goto('./');
    await expect(nav(page)).toBeVisible();
    return page;
  }

  /** A seller tab with fresh in-memory keys (the backup gate is waived as in helpers.generateKeys). */
  async seller(): Promise<Page> {
    const page = await this.tab();
    await generateKeys(page);
    return page;
  }

  async close(): Promise<void> {
    const context = this.context;
    this.context = undefined;
    await context?.close();
  }

  /** SIGKILL to this profile's browser: no unload handlers and no orderly flush, like a crash or a power loss. */
  async kill(): Promise<void> {
    const context = this.current;
    this.context = undefined;
    const closed = new Promise<void>((resolve) => { context.once('close', () => { resolve(); }); });
    const kill = spawn('pkill', ['-KILL', '-f', '--', `--user-data-dir=${this.dir}`]);
    await new Promise<void>((resolve, reject) => { kill.once('error', reject); kill.once('exit', () => { resolve(); }); });
    await closed;
  }
}

export interface Matrix {
  readonly chain: Chain;
  readonly net: MatrixNetwork;
  /** The site's base URL, ending in /GhostPay/. */
  readonly site: string;
  readonly profile: (name: string) => Profile;
  readonly wallet: (account: Address, name?: string) => MatrixWallet;
  /** A second local node with its own empty chain and chain id: what a misconfigured or switched RPC serves. */
  readonly foreignChain: (chainId: number) => Promise<Anvil>;
}

function workDir(): string {
  const work = process.env['RECOVERY_MATRIX_WORK'];
  if (work === undefined || !isAbsolute(work)) throw new Error('Run bash apps/web/e2e/recovery-matrix/run.sh.');
  return work;
}

async function startAnvil(chainId: number, extra: readonly string[]): Promise<{ readonly url: string; readonly process: ChildProcess }> {
  // Chain id 84532 alone switches anvil to Base mode, which charges an L1 fee this chain's zero-fee oracle does not report.
  const child = spawn('anvil', ['--host', '127.0.0.1', '--port', '0', '--network', 'ethereum', '--chain-id', String(chainId), ...extra], { stdio: ['ignore', 'pipe', 'pipe'] });
  const url = await new Promise<string>((resolve, reject) => {
    let out = '';
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('anvil did not start')); }, 20_000);
    child.stdout.on('data', (chunk: Buffer) => {
      if (out.length > 100_000) return;
      out += chunk.toString('utf8');
      const found = /Listening on (127\.0\.0\.1:\d+)/.exec(out);
      if (found !== null) { clearTimeout(timer); resolve(`http://${found[1] ?? ''}`); }
    });
    child.once('exit', (code) => { clearTimeout(timer); reject(new Error(`anvil exited with ${String(code)}`)); });
  });
  // Keep draining both pipes: a full pipe would block the node.
  child.stdout.resume();
  child.stderr.resume();
  return { url, process: child };
}

export const test = base.extend<{ matrix: Matrix }>({
  matrix: async ({ playwright, baseURL, launchOptions }, use) => {
    if (baseURL === undefined || !baseURL.endsWith(PAGES_BASE)) throw new Error('Expected the built /GhostPay/ Pages site.');
    process.env['GHOSTPAY_DEVNET_STATE'] = join(workDir(), 'devnet.json');
    // Deep reorg cases need the parent state of a finalized payment on the local chain.
    const anvil = await startAnvil(84532, [
      '--load-state', join(workDir(), 'chain.json'), '--prune-history', String(FINALITY + 256),
    ]);
    const others: ChildProcess[] = [];
    const root = mkdtempSync(join(tmpdir(), 'ghostpay-matrix-case-'));
    const profiles: Profile[] = [];
    try {
      const state: DevnetState = { ...loadDevnet(), rpcUrl: anvil.url };
      const chain = new Chain(anvil.url, state);
      const net = new MatrixNetwork(state, new URL(baseURL).origin, chain);
      const launch = (dir: string): Promise<BrowserContext> => playwright.chromium.launchPersistentContext(dir, {
        ...launchOptions, headless: true, baseURL, serviceWorkers: 'block', acceptDownloads: true,
      });
      await use({
        chain, net, site: baseURL,
        profile: (name) => {
          const p = new Profile(name, join(root, `${name}-${String(profiles.length)}`), net, launch);
          profiles.push(p);
          return p;
        },
        wallet: (account, name) => new MatrixWallet(chain, account, name),
        foreignChain: async (chainId) => {
          const other = await startAnvil(chainId, []);
          others.push(other.process);
          return new Anvil(other.url);
        },
      });
      net.expectClean();
    } finally {
      for (const p of profiles) await p.close().catch(() => undefined);
      for (const child of [anvil.process, ...others]) child.kill('SIGKILL');
      rmSync(root, { recursive: true, force: true });
    }
  },
});

/** Reads a downloaded file's exact bytes as text. */
export async function savedDownload(page: Page, click: () => Promise<void>): Promise<{ readonly name: string; readonly text: string }> {
  const pending = page.waitForEvent('download', { timeout: 60_000 });
  await click();
  const d = await pending;
  return { name: d.suggestedFilename(), text: readFileSync(await d.path(), 'utf8') };
}
