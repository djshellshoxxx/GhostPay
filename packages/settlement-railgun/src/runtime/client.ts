import type { EngineStatus, ProofVerifier, RailgunEnginePort, UnsignedEvmTransaction } from '../port.js';
import { railgunWalletFingerprint, type ActivityRange, type LocalEngineState } from '../recovery/index.js';
import type { Hex } from '../util.js';
import {
  PROGRESS_STEPS, RailgunRuntimeError, decodeRuntimeReply, encodeRuntimeRequest, type RuntimeArgs, type RuntimeOp, type RuntimeValues,
} from './protocol.js';

/** The part of `MessagePort` the client uses, so the package needs no DOM types. A browser `MessagePort` fits. */
export interface PortLike {
  postMessage(message: unknown, transfer: ArrayBuffer[]): void;
  // Method notation on purpose: a handler that takes a whole MessageEvent must fit.
  onmessage: { handle(event: { readonly data: unknown }): void }['handle'] | null;
  onmessageerror: { handle(event: unknown): void }['handle'] | null;
  start(): void;
  close(): void;
}

/** One started worker. */
export interface RuntimeInstance {
  readonly port: PortLike;
  /** 32 lowercase hex, new for every worker. */
  readonly epoch: string;
  /** Ends the worker. Resolves only when its engine lock was seen free again, else rejects after a bounded time. */
  terminate(): Promise<void>;
}

export interface RuntimeClientOptions {
  /** Starts a new worker. It must settle within its own limits, because {@link RuntimeClient.stop} waits for it. */
  readonly start: () => Promise<RuntimeInstance>;
  readonly boot: { readonly chainId: 31337; readonly proxy: Hex; readonly deploymentBlock: number };
  /** A fresh 32-byte copy for each boot. The client transfers it (the view is detached then) or wipes it. */
  readonly storeKey: () => Promise<Uint8Array<ArrayBuffer>>;
  /**
   * Milliseconds. `boot` (60 s) covers starting the worker and its boot, and a wipe. `light` (20 s) covers the reads.
   * `wallet` (60 s) covers the wallet calls, gas estimates, `populateShield` and the verifier. Scans and proofs have no
   * limit here: the caller aborts them with a signal. A call that runs out of time ends the runtime.
   */
  readonly timeouts?: Partial<Record<'boot' | 'wallet' | 'light', number>>;
}

/** `failed`: the runtime ended by itself, broke the protocol, ran out of time or could not be ended. `start` works again. */
export type RuntimeState = 'stopped' | 'starting' | 'ready' | 'busy' | 'failed';

/**
 * The app side of the isolated RAILGUN runtime. Everything the worker returns is untrusted: this client checks its shape,
 * and the provider checks its meaning. One call runs at a time; the others wait.
 *
 * Rejections are {@link RailgunRuntimeError}. Only errors of the `start`, `storeKey` and `checkpoint` callbacks pass
 * through unchanged.
 */
export interface RuntimeClient {
  /** Has no `poiLists` and no `outputPoiStatus`, so a chain that needs Private POI refuses spends. */
  readonly port: RailgunEnginePort;
  /** Runs in the same worker as the prover, so it is not an independent check of the proof. */
  readonly verifier: ProofVerifier;
  readonly wallet: {
    /** The seed words are UTF-8. The caller shows them once and wipes them. */
    create(creationBlock: number): Promise<{ readonly address: string; readonly mnemonic: Uint8Array<ArrayBuffer> }>;
    /** Takes `mnemonic`: it is transferred, or wiped when the call is refused. */
    import(req: { readonly mnemonic: Uint8Array<ArrayBuffer>; readonly creationBlock: number; readonly expectedAddress: string | null }): Promise<string>;
    load(expectedAddress: string): Promise<string>;
    /** Address of the words, without storing anything. Takes `mnemonic` like `import`. */
    derive(mnemonic: Uint8Array<ArrayBuffer>): Promise<string>;
    /**
     * Deletes the engine store. Ends the running worker first and does it in a fresh one that is not booted, so it also
     * works when the store is corrupt. The client is `stopped` afterwards.
     */
    wipe(): Promise<void>;
  };
  activity(chainId: number): Promise<(ActivityRange & { readonly scannedFromBlock: number }) | null>;
  localState(chainId: number): Promise<LocalEngineState>;
  /**
   * Scans from `fromBlock` to the head. Each stored block goes to `checkpoint`, one after the other. A checkpoint that
   * rejects ends the runtime, because the worker cannot stop a scan, and its error is thrown.
   */
  scan(chainId: number, fromBlock: number, checkpoint: (block: number) => Promise<void>, signal?: AbortSignal): Promise<number>;
  state(): RuntimeState;
  subscribe(listener: (s: RuntimeState) => void): () => void;
  start(): Promise<{ readonly store: 'empty' | 'opened'; readonly wallet: boolean; readonly shapes: readonly string[] }>;
  /** Rejects open calls with `stopped` and resolves when the worker is gone. Rejects with `timeout` when it stays. */
  stop(): Promise<void>;
}

interface OpenCall {
  readonly id: number;
  readonly op: RuntimeOp;
  readonly resolve: (value: never) => void;
  readonly reject: (e: RailgunRuntimeError) => void;
  readonly onEvent: (n: number) => void;
  readonly timer: ReturnType<typeof setTimeout> | undefined;
}
/** One worker from its start to its end. */
interface Run {
  readonly instance: Promise<RuntimeInstance>;
  /** End of the worker before this one. */
  readonly before: Promise<void>;
  link: RuntimeInstance | null;
  booted: boolean;
  nextId: number;
  open: OpenCall | null;
  /** Settles when the calls before the next one are done. */
  turn: Promise<unknown>;
  /** Rejects everything that waits for this run. */
  readonly waiting: Set<(e: unknown) => void>;
}
interface CallOptions {
  readonly transfer?: ArrayBuffer[];
  readonly limit?: number;
  readonly signal?: AbortSignal | undefined;
  readonly onEvent?: (n: number) => void;
}

const noop = (): void => undefined;
const quietly = (f: () => void): void => {
  try {
    f();
  } catch {
    // A listener of the app that throws must not break the runtime connection.
  }
};
const wipe = (b: ArrayBuffer): void => {
  // A transferred buffer has size 0.
  if (b.byteLength > 0) new Uint8Array(b).fill(0);
};
/** A buffer with exactly the bytes of `v`. When that needs a copy, `v` is wiped. */
function take(v: Uint8Array<ArrayBuffer>): ArrayBuffer {
  if (v.byteLength === v.buffer.byteLength) return v.buffer;
  const copy = v.slice();
  v.fill(0);
  return copy.buffer;
}
const low = (a: string): Hex => a.toLowerCase() as Hex;
const transaction = (t: RuntimeValues['engine.populateShield']['shield']): UnsignedEvmTransaction => ({
  chainId: t.chainId, to: t.to, data: t.data, value: BigInt(t.value), gasLimit: BigInt(t.gasLimit), maxFeePerGas: BigInt(t.maxFeePerGas), maxPriorityFeePerGas: BigInt(t.maxPriorityFeePerGas),
});

export function createRuntimeClient(o: RuntimeClientOptions): RuntimeClient {
  const limits = { boot: 60_000, wallet: 60_000, light: 20_000, ...o.timeouts };
  const listeners = new Set<(s: RuntimeState) => void>();
  let state: RuntimeState = 'stopped';
  let run: Run | null = null;
  /** End of the last worker. */
  let ending: Promise<void> = Promise.resolve();

  const set = (s: RuntimeState): void => {
    if (s === state) return;
    state = s;
    for (const f of [...listeners]) quietly(() => f(s));
  };

  /** Ends `r` once. Everything that waits for it rejects with `why`. */
  function end(r: Run, next: 'stopped' | 'failed', why: unknown): void {
    if (run !== r) return;
    run = null;
    clearTimeout(r.open?.timer);
    r.open = null;
    ending = r.instance.then(async (i) => {
      i.port.onmessage = null;
      i.port.onmessageerror = null;
      i.port.close();
      try {
        await i.terminate();
      } catch {
        throw new RailgunRuntimeError('timeout');
      }
      // Without a worker of its own, the run ends when the one before it is gone.
    }, () => r.before);
    ending.catch(() => {
      if (run === null) set('failed');
    });
    set(next);
    for (const reject of r.waiting) reject(why);
  }

  /** `p`, or a rejection as soon as `r` ends. */
  function until<T>(r: Run, p: Promise<T>): Promise<T> {
    return new Promise((resolve, reject) => {
      if (run !== r) reject(new RailgunRuntimeError('stopped'));
      r.waiting.add(reject);
      p.then(resolve, reject).finally(() => r.waiting.delete(reject)).catch(noop);
    });
  }

  function receive(r: Run, data: unknown): void {
    if (run !== r) return;
    let m: ReturnType<typeof decodeRuntimeReply>;
    try {
      m = decodeRuntimeReply(data, r.link?.epoch ?? '', (id) => (r.open?.id === id ? r.open.op : undefined));
    } catch (e) {
      return end(r, 'failed', e);
    }
    if (m.t === 'fatal') return end(r, 'failed', new RailgunRuntimeError(m.code));
    const call = r.open as OpenCall;
    if (m.t === 'evt') return quietly(() => call.onEvent(m.n));
    r.open = null;
    clearTimeout(call.timer);
    if (m.ok) call.resolve(m.value as never);
    else if (m.code === 'busy' || m.code === 'fatal') return end(r, 'failed', new RailgunRuntimeError('fatal'));
    else call.reject(new RailgunRuntimeError(m.code));
    if (r.booted) set('ready');
  }

  /** Waits for its turn, sends one request and waits for the answer. */
  async function send<O extends RuntimeOp>(r: Run, op: O, args: RuntimeArgs[O], c: CallOptions = {}): Promise<RuntimeValues[O]> {
    const { signal } = c;
    if (signal?.aborted === true) throw new RailgunRuntimeError('aborted');
    const link = r.link as RuntimeInstance;
    // Checked now, so that a wrong call is refused before it waits.
    const message = encodeRuntimeRequest(link.epoch, 1, op, args);
    let id = 0;
    const answer = r.turn.then(() => new Promise<RuntimeValues[O]>((resolve, reject) => {
      if (run !== r || signal?.aborted === true) return reject(new RailgunRuntimeError('stopped'));
      id = r.nextId++;
      const timer = c.limit === undefined ? undefined : setTimeout(() => end(r, 'failed', new RailgunRuntimeError('timeout')), c.limit);
      r.open = { id, op, resolve, reject, onEvent: c.onEvent ?? noop, timer };
      if (r.booted) set('busy');
      try {
        link.port.postMessage({ ...message, id }, c.transfer ?? []);
      } catch {
        end(r, 'failed', new RailgunRuntimeError('protocol'));
      }
    }));
    r.turn = answer.catch(noop);
    return new Promise((resolve, reject) => {
      const onAbort = (): void => {
        reject(new RailgunRuntimeError('aborted'));
        if (id !== 0 && r.open?.id === id) end(r, 'stopped', new RailgunRuntimeError('stopped'));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      until(r, answer).then(resolve, reject).finally(() => signal?.removeEventListener('abort', onAbort)).catch(noop);
    });
  }

  function call<O extends RuntimeOp>(op: O, args: RuntimeArgs[O], c?: CallOptions): Promise<RuntimeValues[O]> {
    return run?.booted === true ? send(run, op, args, c) : Promise.reject(new RailgunRuntimeError('stopped'));
  }

  /** Starts a worker after the last one is gone and runs `first` on it, all within the boot limit. */
  async function launch<T>(first: (r: Run) => Promise<T>): Promise<T> {
    if (run !== null) throw new RailgunRuntimeError('already-booted');
    const before = ending;
    const instance = before.catch(noop).then(() => (run === r ? o.start() : Promise.reject(new RailgunRuntimeError('stopped'))));
    const r: Run = { instance, before, link: null, booted: false, nextId: 1, open: null, turn: Promise.resolve(), waiting: new Set() };
    run = r;
    set('starting');
    const timer = setTimeout(() => end(r, 'failed', new RailgunRuntimeError('timeout')), limits.boot);
    try {
      const link = await until(r, instance);
      if (!/^[0-9a-f]{32}$/.test(link.epoch)) throw new RailgunRuntimeError('protocol');
      r.link = link;
      link.port.onmessage = (e) => receive(r, e.data);
      link.port.onmessageerror = () => end(r, 'failed', new RailgunRuntimeError('protocol'));
      link.port.start();
      return await first(r);
    } catch (e) {
      end(r, 'failed', e);
      throw e;
    } finally {
      clearTimeout(timer);
    }
  }

  /** Runs `f` with the bytes of `v`, which are wiped unless they were transferred. */
  async function handOver<T>(v: Uint8Array<ArrayBuffer>, f: (b: ArrayBuffer) => Promise<T>): Promise<T> {
    const b = take(v);
    try {
      return await f(b);
    } finally {
      wipe(b);
    }
  }

  const start: RuntimeClient['start'] = () => launch(async (r) => {
    const key = o.storeKey().then((k) => {
      if (run !== r) k.fill(0);
      return k;
    });
    return handOver(await until(r, key), async (storeKey) => {
      const { chainId, proxy, deploymentBlock } = o.boot;
      const { store, wallet, shapes } = await send(r, 'boot', { chainId, proxy, deploymentBlock, rpcPath: '/rpc', storeKey }, { transfer: [storeKey] });
      r.booted = true;
      set('ready');
      return { store, wallet, shapes };
    });
  });

  async function stop(): Promise<void> {
    if (run !== null) end(run, 'stopped', new RailgunRuntimeError('stopped'));
    await ending;
    if (run === null) set('stopped');
  }

  /** The worker must name the wallet the caller expects. */
  function expected(address: string, wanted: string | null): string {
    if (wanted === null || address === wanted) return address;
    const e = new RailgunRuntimeError('wallet-mismatch');
    if (run !== null) end(run, 'failed', e);
    throw e;
  }

  const { light, wallet: heavy } = limits;
  const share = (n: number): number => n / PROGRESS_STEPS;

  async function prove(op: 'engine.proveTransfer' | 'engine.proveUnshield', req: Parameters<RailgunEnginePort['proveTransfer']>[0]): ReturnType<RailgunEnginePort['proveTransfer']> {
    // Relayed submission does not exist in v1. It is refused here because the wire has no field for it.
    if (req.broadcasterFee !== undefined || req.minGasPrice !== undefined) throw new RailgunRuntimeError('bad-request');
    const { maxFeePerGas, maxPriorityFeePerGas } = req.gas;
    const v = await call(op, {
      chainId: req.chainId as 31337, token: low(req.token), amount: req.amount.toString(), recipient: req.recipient as Hex, sendWithPublicWallet: req.sendWithPublicWallet as true,
      gas: { maxFeePerGas: maxFeePerGas.toString(), maxPriorityFeePerGas: maxPriorityFeePerGas.toString() },
    }, { signal: req.signal, onEvent: (n) => req.onProgress(share(n) * 100) });
    return { transaction: transaction(v.transaction), nullifiers: v.nullifiers, outputs: v.outputs.map((x) => ({ ...x, value: BigInt(x.value) })) };
  }

  const port: RailgunEnginePort = {
    status: (): Promise<EngineStatus> => call('engine.status', {}, { limit: light }),
    walletAddress: async () => (await call('engine.walletAddress', {}, { limit: light })).address,
    sync: async (req) => {
      await call('engine.sync', { chainId: req.chainId as 31337 }, { signal: req.signal, onEvent: (n) => req.onProgress(share(n)) });
    },
    balances: async (req) => {
      const b = await call('engine.balances', { chainId: req.chainId as 31337, token: low(req.token) }, { limit: light });
      return {
        Spendable: BigInt(b.Spendable), ShieldPending: BigInt(b.ShieldPending), ProofSubmitted: BigInt(b.ProofSubmitted), MissingInternalPOI: BigInt(b.MissingInternalPOI),
        MissingExternalPOI: BigInt(b.MissingExternalPOI), ShieldBlocked: BigInt(b.ShieldBlocked), Spent: BigInt(b.Spent),
      };
    },
    estimateGas: async (req) => {
      const g = await call('engine.estimateGas', {
        operation: req.operation, chainId: req.chainId as 31337, token: low(req.token), amount: req.amount.toString(),
        recipient: req.operation === 'unshield' ? low(req.recipient) : req.recipient, sendWithPublicWallet: req.sendWithPublicWallet as true,
      }, { limit: heavy });
      return { gasLimit: BigInt(g.gasLimit), maxFeePerGas: BigInt(g.maxFeePerGas), maxPriorityFeePerGas: BigInt(g.maxPriorityFeePerGas) };
    },
    populateShield: async (req) => {
      const s = await call('engine.populateShield', { chainId: req.chainId as 31337, token: low(req.token), amount: req.amount.toString(), recipient: req.recipient, from: low(req.from) }, { limit: heavy });
      return { approval: s.approval === null ? null : transaction(s.approval), shield: transaction(s.shield), random: s.random };
    },
    proveTransfer: (req) => prove('engine.proveTransfer', req),
    proveUnshield: (req) => prove('engine.proveUnshield', { ...req, recipient: low(req.recipient) }),
    artifacts: async ({ nullifiers, commitments }) => {
      const a = await call('engine.artifacts', { nullifiers, commitments }, { limit: light });
      return { vkey: JSON.parse(a.vkey) as unknown, zkeySha256: a.zkeySha256, wasmSha256: a.wasmSha256 };
    },
    poiNodeStatus: async (chainId) => (await call('engine.poiNodeStatus', { chainId: chainId as 31337 }, { limit: light })).status,
  };

  return Object.freeze<RuntimeClient>({
    port: Object.freeze(port),
    verifier: async (vkey, publicSignals, proof) =>
      (await call('prover.verify', { vkey: JSON.stringify(vkey), publicSignals: [...publicSignals], proof: JSON.stringify(proof) }, { limit: heavy })).valid,
    wallet: Object.freeze<RuntimeClient['wallet']>({
      create: async (creationBlock) => {
        const { address, mnemonic } = await call('wallet.create', { creationBlock }, { limit: heavy });
        return { address, mnemonic: new Uint8Array(mnemonic) };
      },
      import: ({ mnemonic: words, creationBlock, expectedAddress }) => handOver(words, async (mnemonic) =>
        expected((await call('wallet.import', { mnemonic, creationBlock, expectedAddress }, { transfer: [mnemonic], limit: heavy })).address, expectedAddress)),
      load: async (expectedAddress) => expected((await call('wallet.load', { expectedAddress }, { limit: heavy })).address, expectedAddress),
      derive: (words) => handOver(words, async (mnemonic) => (await call('wallet.derive', { mnemonic }, { transfer: [mnemonic], limit: heavy })).address),
      wipe: async () => {
        if (run !== null) end(run, 'stopped', new RailgunRuntimeError('stopped'));
        await launch(async (r) => {
          await send(r, 'wallet.wipe', {});
          end(r, 'stopped', new RailgunRuntimeError('stopped'));
        });
        await stop();
      },
    }),
    activity: (chainId) => call('engine.activity', { chainId: chainId as 31337 }, { limit: light }),
    localState: async (chainId) => {
      const { address, ...s } = await call('restore.localState', { chainId: chainId as 31337 }, { limit: light });
      return { ...s, ...(address === null ? {} : { walletFingerprint: await railgunWalletFingerprint(address) }) };
    },
    scan: async (chainId, fromBlock, checkpoint, signal) => {
      const failed = new AbortController();
      let failure: { readonly error: unknown } | undefined;
      let writes = Promise.resolve();
      const onEvent = (block: number): void => {
        writes = writes.then(() => checkpoint(block));
        writes.catch((error: unknown) => {
          failure ??= { error };
          failed.abort();
        });
      };
      try {
        const { scannedToBlock } = await call('restore.scan', { chainId: chainId as 31337, fromBlock }, {
          signal: signal === undefined ? failed.signal : AbortSignal.any([signal, failed.signal]), onEvent,
        });
        await writes;
        return scannedToBlock;
      } catch (e) {
        // `failure` holds the error of the checkpoint that ended the scan.
        throw failure === undefined ? e : failure.error;
      }
    },
    state: () => state,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    start,
    stop,
  });
}
