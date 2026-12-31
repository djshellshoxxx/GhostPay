// Fakes for the flow tests: the chain and the runtime replay the anvil capture of the settlement-railgun test kit. Synthetic data only.
import { bytesToHex } from '@noble/hashes/utils.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { createRuntimeClient, runtimeSupportView, signRailgunRequest } from '@ghostpay/settlement-railgun';
import { decodeFunctionData, erc20Abi, type Hex } from 'viem';
import { expect, vi } from 'vitest';
import { CAPTURE } from '../../../../../../packages/settlement-railgun/src/fixtures.testutil';
import { FakeRuntime, Refusal, SEED_TEXT, seed, type FakeRuntimeOptions } from '../../../../../../packages/settlement-railgun/src/runtime/fake-runtime.testutil';
import { DEPOSITOR, FakeChain, NOW, PAYEE_0ZK, PAYER_0ZK, TOKEN, receiptOf } from '../../../../../../packages/settlement-railgun/src/testkit.testutil';
import { clearAttemptLocked, readAttempts } from '../../../lib/duplicateAttemptJournal';
import { connectWallet, observeConnectedWallet, pollReceipt, sendViaWallet, walletAttemptKey, type Eip1193Provider, type WalletAttemptOptions, type WalletInfo } from '../../../lib/wallet';
import type { WalletDisclosureRequest } from '../../../lib/walletDisclosure';
import { createTestLocks } from '../../../test/locks';
import { rawLocalConfig, type RawConfig } from '../config/config.testutil';
import type { FlowPolicy, HostDeps, JsonRpc, OpenedInvoice, PhaseKey, RailgunController, RailgunControllerDeps } from '../contract';
import { createVault, deleteAllRailgunData, exportRailgunBackup, importRailgunBackup, openVault, vaultExists, withRailgunTabLock, type AppVault } from '../storage';
import { FakeIndexedDb, cheapPassphraseKdf, installLocalStorage, installLocks } from '../storage/storage.testutil';
import { rpcOf } from './rpc.testutil';
import { createRailgunController } from './session';

export const PASS = 'correct horse battery';
export const FILE_PASS = 'another long passphrase';
export const WORDS = SEED_TEXT;
/** Valid words of another wallet, as far as the fake runtime knows. */
export const OTHER_WORDS = `${'zoo '.repeat(11)}wrong`;
export const APPROVAL_HASH: Hex = `0x${'a1'.repeat(32)}`;
export const SHIELD_HASH = receiptOf(CAPTURE.shield).transactionHash;
export const TRANSFER_HASH = receiptOf(CAPTURE.transfer).transactionHash;

/** The seller of the synthetic invoices: the scalar 7. */
export const SELLER_KEY = new Uint8Array(32).fill(7, 31);
export const SELLER = signRailgunRequest({ invoiceDigest: `0x${'00'.repeat(32)}`, chainId: 31337, token: TOKEN, amount: '1', railgunAddress: PAYEE_0ZK, issuedAt: 1, expiresAt: 2 }, SELLER_KEY).then((r) => r.signer);

/** The three files of a runtime build that the start checks read. */
function installedRuntime(): { readonly pin: string; readonly answer: (path: string) => Response } {
  const hash = (s: string): string => bytesToHex(sha256(new TextEncoder().encode(s)));
  const [page, script] = ['<!doctype html>', 'export {};'];
  const manifest = JSON.stringify({ host: { sha256: hash(script) }, index: { sha256: hash(page) } });
  return { pin: hash(manifest), answer: (path) => new Response(path.endsWith('manifest.json') ? manifest : path.endsWith('index.html') ? page : script) };
}

/** What the engine store of the browser holds. It outlives a worker. */
export interface EngineStore { address: string | null; scanned: number | null; corrupt: boolean }

/** An injected wallet that signs as the depositor of the capture. */
export class FakeProvider implements Eip1193Provider {
  public account: string = DEPOSITOR;
  public chainId = 31337;
  /** Every request that reached the wallet. */
  public readonly methods: string[] = [];
  /** Transactions that reached the wallet. */
  public readonly asked: { readonly to: string; readonly data: string; readonly value: string }[] = [];
  /** Answers one `eth_sendTransaction`. Default: the hash of the capture, or the approval hash for the token. */
  public answer: (tx: { readonly to: string; readonly data: string }, n: number) => Promise<string> = (tx) =>
    Promise.resolve(tx.to.toLowerCase() === TOKEN ? APPROVAL_HASH : tx.data === CAPTURE.shield.transaction.data ? SHIELD_HASH : TRANSFER_HASH);
  /** What the user makes of the amount of an approval in the wallet. Default: nothing. */
  public approves: (amount: bigint) => bigint = (amount) => amount;
  /** The rig listens here: it puts the approved amount on the chain once the approval has a receipt. */
  public approved: (amount: bigint) => void = () => undefined;
  private readonly listeners = new Map<string, Set<(...a: never[]) => void>>();
  public on(event: string, f: (...a: never[]) => void): void {
    this.listeners.set(event, (this.listeners.get(event) ?? new Set()).add(f));
  }
  public removeListener(event: string, f: (...a: never[]) => void): void {
    this.listeners.get(event)?.delete(f);
  }
  public emit(event: string): void {
    for (const f of [...(this.listeners.get(event) ?? [])]) f();
  }
  public request({ method, params }: { readonly method: string; readonly params?: readonly unknown[] | object }): Promise<unknown> {
    this.methods.push(method);
    switch (method) {
      case 'eth_requestAccounts': case 'eth_accounts': return Promise.resolve([this.account]);
      case 'eth_chainId': return Promise.resolve(`0x${this.chainId.toString(16)}`);
      case 'net_version': return Promise.resolve(String(this.chainId));
      case 'wallet_switchEthereumChain': return Promise.reject(Object.assign(new Error('unknown chain'), { code: 4902 }));
      case 'eth_sendTransaction': {
        const tx = (params as [{ to: string; data: string; value: string }])[0];
        this.asked.push(tx);
        if (tx.to.toLowerCase() === TOKEN) this.approved(this.approves(decodeFunctionData({ abi: erc20Abi, data: tx.data as Hex }).args[1] as bigint));
        return this.answer(tx, this.asked.length);
      }
      default: return Promise.reject(new Error(`unexpected ${method}`));
    }
  }
}
export const rejects = (): Promise<never> => Promise.reject(Object.assign(new Error('user rejected'), { code: 4001 }));

export interface RigOptions {
  /** Handlers of the fake runtime, on top of the ones with a memory. */
  readonly on?: FakeRuntimeOptions['on'];
  readonly policy?: FlowPolicy;
  readonly wallet?: 'payer' | 'payee';
  readonly over?: Partial<RailgunControllerDeps>;
}
export interface Rig {
  readonly chain: FakeChain;
  readonly runtime: FakeRuntime;
  readonly engine: EngineStore;
  readonly idb: FakeIndexedDb;
  readonly locks: ReturnType<typeof installLocks>;
  /** The local config file. Null: the file is missing. */
  config: RawConfig | null;
  readonly provider: FakeProvider;
  readonly attempts: Map<string, string>;
  readonly seller: { signer: string | null };
  /** Answer of `invoice.open`. */
  invoice: OpenedInvoice;
  readonly page: { visible: boolean };
  readonly sepolia: { rpc: JsonRpc | undefined };
  readonly deps: RailgunControllerDeps;
  /** Moves the clock and runs the timers that are due. Nothing else: the page does not change. */
  readonly advance: (ms: number) => Promise<void>;
  /** The user leaves the page or comes back. */
  readonly turn: (visible: boolean) => Promise<void>;
  /** How many timers are due within `ms`. */
  readonly waiting: (ms: number) => number;
  /** A controller on the same browser data, like a reload. Waits until the start checks are over. */
  readonly open: (over?: Partial<RailgunControllerDeps>) => Promise<RailgunController>;
  /** The vault that was opened last, and a hook in front of every write of a document and every opened journal payload. */
  vault: AppVault | null;
  readonly tap: { put: (key: string) => void; open: (intentDigest: string, payload: Uint8Array) => void; /** The journal looks empty, while the inventory still lists its payments. */ noJournal: boolean; /** After a record has a new state. */ stored: (state: string) => void; /** The disclosure is shown for this request. */ disclose: (q: WalletDisclosureRequest) => Promise<void> };
  /** The receipt of a transaction, in block `block`. */
  readonly mine: (hash: Hex, o?: { readonly status?: 'success' | 'reverted'; readonly block?: bigint }) => void;
}

/** Waits until `test` holds. Real time: only `Date` is faked. */
export async function until(test: () => boolean, what = 'state'): Promise<void> {
  for (let i = 0; i < 2000; i += 1) {
    if (test()) return;
    await new Promise((r) => { setTimeout(r, 1); });
  }
  throw new Error(`timed out waiting for ${what}`);
}
export const at = (c: RailgunController, ...k: readonly PhaseKey[]): Promise<void> => until(() => k.includes(c.getSnapshot().phase.k), k.join(' or '));
/** Until no action runs and the runtime rests. */
export const idle = (c: RailgunController): Promise<void> => until(() => {
  const s = c.getSnapshot();
  return s.busy === null && s.runtime !== 'busy' && s.runtime !== 'starting' && s.wallet?.refreshing !== true;
}, 'idle');

const VISIBILITY = new Set<() => void>();
const LIVE: RailgunController[] = [];
/** For `beforeEach` and `afterEach`: the clock of the capture, and the end of every controller of the test. */
export const setUp = (): void => { vi.useFakeTimers({ toFake: ['Date'], now: NOW * 1000 }); };
export async function tearDown(): Promise<void> {
  for (const c of LIVE.splice(0)) await c.dispose();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
}

/** A new wallet whose words are confirmed, after its first scan. */
export async function ready(o: RigOptions = {}): Promise<{ readonly r: Rig; readonly c: RailgunController }> {
  const r = await rig(o);
  const c = await r.open();
  expect(await c.createWallet(PASS)).toEqual(OK);
  expect(c.seedWritten()).toEqual(OK);
  expect(await c.confirmSeed(WORDS)).toEqual(OK);
  await idle(c);
  return { r, c };
}
/** The same browser after a reload. */
export async function reload(r: Rig, c: RailgunController): Promise<RailgunController> {
  await c.dispose();
  return r.open();
}
export const OK = { ok: true, value: null };
/** The browser of one test: storage, locks, chain, wallet and runtime. Call it after `vi.useFakeTimers({ toFake: ['Date'] })`. */
export async function rig(o: RigOptions = {}): Promise<Rig> {
  const idb = new FakeIndexedDb().install();
  installLocalStorage();
  const locks = installLocks();
  cheapPassphraseKdf();
  VISIBILITY.clear();
  const chain = new FakeChain();
  const own = o.wallet === 'payee' ? PAYEE_0ZK : PAYER_0ZK;
  const other = o.wallet === 'payee' ? PAYER_0ZK : PAYEE_0ZK;
  const engine: EngineStore = { address: null, scanned: null, corrupt: false };
  const whose = (mnemonic: ArrayBuffer): string => {
    const words = new TextDecoder().decode(mnemonic);
    if (words === WORDS) return own;
    if (words === OTHER_WORDS) return other;
    throw new Refusal('bad-mnemonic');
  };
  const runtime = new FakeRuntime({
    wallet: o.wallet ?? 'payer',
    on: {
      boot: () => {
        if (engine.corrupt) throw new Refusal('store-corrupt');
        return { runtime: '0.1.0', sdk: { wallet: '11.3.5', engine: '9.9.1', sharedModels: '8.2.3', snarkjs: '0.7.6' }, store: engine.address === null ? 'empty' : 'opened', wallet: engine.address !== null, shapes: ['01x02', '02x02', '03x02'] };
      },
      'wallet.create': () => {
        if (engine.address !== null) throw new Refusal('wallet-exists');
        engine.address = own;
        return { address: own, mnemonic: seed().buffer };
      },
      'wallet.import': (a) => {
        if (engine.address !== null) throw new Refusal('wallet-exists');
        const address = whose(a.mnemonic);
        if (a.expectedAddress !== null && a.expectedAddress !== address) throw new Refusal('wallet-mismatch');
        engine.address = address;
        return { address };
      },
      'wallet.load': (a) => {
        if (engine.address === null) throw new Refusal('wallet-missing');
        if (engine.address !== a.expectedAddress) throw new Refusal('wallet-mismatch');
        return { address: engine.address };
      },
      'wallet.derive': (a) => ({ address: whose(a.mnemonic) }),
      'wallet.wipe': () => { Object.assign(engine, { address: null, scanned: null, corrupt: false }); return {}; },
      'engine.sync': (_a, c) => {
        c.event('progress', 10_000);
        engine.scanned = Number(chain.block);
        return { scannedToBlock: engine.scanned };
      },
      'engine.activity': () => (engine.scanned === null ? null : { firstBlock: 5, lastBlock: 9, scannedFromBlock: 0 }),
      'restore.localState': () => (engine.address === null
        ? { walletLoaded: false, scannedToBlock: null, scannedAt: null, address: null, scannedFromBlock: null }
        : { walletLoaded: true, scannedToBlock: engine.scanned, scannedAt: engine.scanned === null ? null : Math.floor(Date.now() / 1000), address: engine.address, scannedFromBlock: engine.scanned === null ? null : 0 }),
      'restore.scan': (a, c) => {
        c.event('checkpoint', a.fromBlock + 1);
        engine.scanned = Number(chain.block);
        c.event('checkpoint', engine.scanned);
        return { scannedToBlock: engine.scanned };
      },
      ...o.on,
    },
  });

  const timers = new Set<{ readonly due: number; readonly run: () => void }>();
  const provider = new FakeProvider();
  /** Like on a chain: a successful approval sets the allowance, once the wallet had it and it has a receipt. */
  const approval: { amount: bigint | null; landed: boolean } = { amount: null, landed: false };
  const grant = (): void => { if (approval.landed && approval.amount !== null) chain.allowance = approval.amount; };
  provider.approved = (amount) => { approval.amount = amount; grant(); };
  const attempts = new Map<string, string>();
  const journal = { storage: { getItem: (k: string) => attempts.get(k) ?? null, setItem: (k: string, v: string) => { attempts.set(k, v); } }, lockManager: createTestLocks() } as NonNullable<Parameters<typeof clearAttemptLocked>[2]>;
  let raw: AppVault | null = null;
  const real = (): AppVault => { if (raw === null) throw new Error('no vault'); return raw; };
  const tapped = async (p: Promise<AppVault>): Promise<AppVault> => {
    const v = raw = await p;
    return r.vault = {
      ...v, journal: {
        ...v.journal, compareAndSet: async (id, version, next) => { const done = await v.journal.compareAndSet(id, version, next); if (done) r.tap.stored(next.state); return done; }, get: (id) => (r.tap.noJournal ? Promise.resolve(undefined) : v.journal.get(id)), list: () => (r.tap.noJournal ? Promise.resolve([]) : v.journal.list()),
      },
      get freshness() { return v.freshness; }, contentKeySecret: () => v.contentKeySecret(), engineStoreKey: () => v.engineStoreKey(), acceptFreshness: (a, b) => v.acceptFreshness(a, b), failed: () => v.failed(), lock: () => { v.lock(); },
      open: (bytes, c) => { r.tap.open(c.intentDigest, bytes); return v.open(bytes, c); }, docs: { get: (k) => v.docs.get(k), put: async (k, b) => { r.tap.put(k); return v.docs.put(k, b); } },
    };
  };
  const info: WalletInfo = { id: 'fake-wallet', name: 'Test wallet', kind: 'injected', provider };
  const now = (): number => Math.floor(Date.now() / 1000);

  const r: Rig = {
    chain, runtime, engine, idb, locks, provider, attempts, config: await rawLocalConfig(), seller: { signer: await SELLER }, invoice: { status: 'missing' }, page: { visible: true },
    sepolia: { rpc: undefined }, vault: null, tap: { put: () => undefined, open: () => undefined, noJournal: false, stored: () => undefined, disclose: () => Promise.resolve() },
    deps: {
      host: {
        hostname: 'localhost', runtimePin: undefined,
        fetch: () => Promise.reject(new Error('replaced below')),
        probe: () => Promise.resolve(runtimeSupportView(['webassembly'], { bigint: true, 'crypto-random': true, 'crypto-subtle': true, webassembly: true, 'web-worker': true, 'shared-array-buffer': false, 'cross-origin-isolated': false, indexeddb: true }, { probe: 'active' })),
      },
      runtime: { start: runtime.start, createClient: createRuntimeClient, localRpc: () => rpcOf(chain) },
      storage: {
        withTabLock: withRailgunTabLock, vaultExists, createVault: (p) => tapped(createVault(p)), openVault: (p) => tapped(openVault(p)),
        exportBackup: (_v, ...rest) => exportRailgunBackup(real(), ...rest), importBackup: (_v, ...rest) => importRailgunBackup(real(), ...rest),
        deleteAll: async () => { await deleteAllRailgunData(); Object.assign(engine, { address: null, scanned: null, corrupt: false }); },
      },
      wallet: {
        discover: () => Promise.resolve([info]), connect: connectWallet, observe: observeConnectedWallet, pollReceipt, attemptKey: walletAttemptKey,
        send: (s, tx, current, options) => sendViaWallet(s, tx, current, { ...(options as WalletAttemptOptions), ...journal }),
        disclosure: (q) => r.tap.disclose(q).then(() => ({ assertCurrent: () => undefined })),
        readAttempts: () => readAttempts(journal.storage), clearAttempt: (key, ok) => clearAttemptLocked(key, ok, journal),
      },
      invoice: { open: () => Promise.resolve(r.invoice) },
      seller: { signer: () => r.seller.signer, sign: (body) => signRailgunRequest(body, SELLER_KEY) },
      sepoliaRpc: () => Promise.resolve(r.sepolia.rpc),
      clock: {
        now, visible: () => r.page.visible,
        after: (ms, run) => {
          const t = { due: Date.now() + ms, run };
          timers.add(t);
          return () => { timers.delete(t); };
        },
        onVisibility: (f) => { VISIBILITY.add(f); return () => { VISIBILITY.delete(f); }; },
      },
      policy: o.policy ?? { allowAcceptedJournalLoss: false },
    },
    advance: async (ms) => {
      vi.setSystemTime(Date.now() + ms);
      for (const t of [...timers]) if (t.due <= Date.now()) { timers.delete(t); t.run(); }
      await new Promise((done) => { setTimeout(done, 0); });
    },
    turn: async (visible) => {
      r.page.visible = visible;
      for (const f of [...VISIBILITY]) f();
      await new Promise((done) => { setTimeout(done, 0); });
    },
    waiting: (ms) => [...timers].filter((t) => t.due - Date.now() <= ms).length,
    open: async (over = {}) => {
      const c = createRailgunController({ ...r.deps, ...o.over, ...over });
      LIVE.push(c);
      await until(() => c.getSnapshot().phase.k !== 'checking', 'the start checks');
      return c;
    },
    mine: (hash, { status = 'success', block } = {}) => {
      const captured = [CAPTURE.shield, CAPTURE.transfer, CAPTURE.unshield].map((s) => receiptOf(s, status)).find((x) => x.transactionHash === hash);
      const mined = captured ?? { transactionHash: hash, status, blockNumber: chain.block, to: TOKEN, logs: [] };
      chain.receipts.set(hash, { ...mined, blockNumber: block ?? chain.block, logs: status === 'success' ? mined.logs : [] });
      if (captured === undefined) chain.txs.set(hash, { hash, from: DEPOSITOR.toLowerCase(), to: TOKEN, input: '0x' });
      if (hash === APPROVAL_HASH && status === 'success') { approval.landed = true; grant(); }
    },
  };
  const files = installedRuntime();
  const host: HostDeps = {
    ...r.deps.host, runtimePin: files.pin,
    fetch: (path) => Promise.resolve(path.endsWith('railgun-local.json')
      ? (r.config === null ? new Response('', { status: 404 }) : new Response(JSON.stringify(r.config), { headers: { 'content-type': 'application/json' } }))
      : files.answer(path)),
  };
  Object.assign(r.deps, { host });
  return r;
}
