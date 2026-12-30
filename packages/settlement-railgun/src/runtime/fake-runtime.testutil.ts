import type { SnarkjsProof } from '../port.js';
import { PAYEE_0ZK, PAYER_0ZK, PROXY, capturedVerifier, fakePort } from '../testkit.testutil.js';
import type { RuntimeClientOptions, RuntimeInstance } from './client.js';
import {
  RUNTIME_PROTOCOL, RUNTIME_PROTOCOL_VERSION, RailgunRuntimeError, decodeRuntimeRequest, type RuntimeArgs, type RuntimeErrorCode, type RuntimeOp, type RuntimeRequest,
} from './protocol.js';

/** What a handler may do besides returning its value. */
export interface HandlerContext {
  /** Sends an event for the open call. */
  readonly event: (kind: 'progress' | 'checkpoint', n: number) => void;
  readonly worker: FakeWorker;
}
type Handlers = { readonly [O in RuntimeOp]: (args: RuntimeArgs[O], c: HandlerContext) => unknown };

/** Throw from a handler to answer with a code. */
export class Refusal extends Error {
  public constructor(public readonly code: RuntimeErrorCode) {
    super(code);
  }
}
/** A handler result that is never sent. */
export const NEVER = new Promise<never>(() => undefined);

export const SEED_TEXT = 'abandon '.repeat(11) + 'about';
export const seed = (): Uint8Array<ArrayBuffer> => new TextEncoder().encode(SEED_TEXT);

/** The testkit's bigint values as the wire writes them. */
export const wire = (v: unknown): unknown => JSON.parse(JSON.stringify(v, (_k, x: unknown) => (typeof x === 'bigint' ? x.toString() : x)));

/** The worker of one started runtime. It answers over a real `MessageChannel`, so cloning and transfer are the real ones. */
export class FakeWorker {
  public readonly received: RuntimeRequest[] = [];
  public terminated = false;
  public readonly app: MessagePort;
  private readonly port: MessagePort;

  public constructor(public readonly epoch: string, handlers: Handlers) {
    const { port1, port2 } = new MessageChannel();
    this.app = port1;
    this.port = port2;
    port2.onmessage = (e: MessageEvent<unknown>) => void this.answer(e.data, handlers);
  }
  /** Sends any message, well formed or not. */
  public send(message: unknown): void {
    this.port.postMessage(message);
  }
  public reply(id: number, rest: object): void {
    this.send({ p: RUNTIME_PROTOCOL, v: RUNTIME_PROTOCOL_VERSION, epoch: this.epoch, id, ...rest });
  }
  public close(): void {
    this.terminated = true;
    this.port.close();
  }
  public ops(): RuntimeOp[] {
    return this.received.map((r) => r.op);
  }
  private async answer(message: unknown, handlers: Handlers): Promise<void> {
    const r = decodeRuntimeRequest(message, this.epoch);
    this.received.push(r);
    const event: HandlerContext['event'] = (kind, n) => this.reply(r.id, { t: 'evt', kind, n });
    try {
      const value = await (handlers[r.op] as (a: unknown, c: HandlerContext) => unknown)(r.args, { event, worker: this });
      this.reply(r.id, { t: 'res', ok: true, value });
    } catch (e) {
      if (!(e instanceof Refusal)) throw e;
      this.reply(r.id, { t: 'res', ok: false, code: e.code });
    }
  }
}

export interface FakeRuntimeOptions {
  readonly wallet?: 'payer' | 'payee';
  readonly on?: Partial<Handlers>;
  readonly terminate?: (w: FakeWorker) => Promise<void>;
}

/**
 * In-memory runtime that replays the anvil capture, like the testkit's `fakePort`, but behind the wire protocol. `on`
 * replaces the handler of an op.
 */
export class FakeRuntime {
  public readonly workers: FakeWorker[] = [];
  /** Buffers handed out as store keys, to check that none stays readable. */
  public readonly storeKeys: Uint8Array<ArrayBuffer>[] = [];
  private readonly handlers: Handlers;

  public constructor(private readonly o: FakeRuntimeOptions = {}) {
    const port = fakePort({ wallet: o.wallet ?? 'payer' });
    const own = o.wallet === 'payee' ? PAYEE_0ZK : PAYER_0ZK;
    const quiet = { signal: new AbortController().signal, onProgress: () => undefined };
    this.handlers = {
      boot: () => ({ runtime: '0.1.0', sdk: { wallet: '11.3.5', engine: '9.9.1', sharedModels: '8.2.3', snarkjs: '0.7.6' }, store: 'opened', wallet: true, shapes: ['01x02', '02x02', '03x02'] }),
      'wallet.create': () => ({ address: own, mnemonic: seed().buffer }),
      'wallet.import': () => ({ address: own }),
      'wallet.load': () => ({ address: own }),
      'wallet.derive': () => ({ address: own }),
      'wallet.wipe': () => ({}),
      'engine.status': async () => wire(await port.status()),
      'engine.walletAddress': () => ({ address: own }),
      'engine.sync': (_a, c) => {
        c.event('progress', 5_000);
        c.event('progress', 10_000);
        return { scannedToBlock: 1000 };
      },
      'engine.balances': async (a) => wire(await port.balances(a)),
      'engine.estimateGas': async (a) => wire(await port.estimateGas({ ...a, amount: BigInt(a.amount) })),
      'engine.populateShield': async (a) => wire(await port.populateShield({ ...a, amount: BigInt(a.amount) })),
      'engine.proveTransfer': async (a, c) => {
        c.event('progress', 5_000);
        return wire(await port.proveTransfer({ ...a, ...quiet, amount: BigInt(a.amount), gas: { maxFeePerGas: 1n, maxPriorityFeePerGas: 1n } }));
      },
      'engine.proveUnshield': async (a) => wire(await port.proveUnshield({ ...a, ...quiet, amount: BigInt(a.amount), gas: { maxFeePerGas: 1n, maxPriorityFeePerGas: 1n } })),
      'engine.artifacts': async (a) => {
        const { vkey, ...digests } = await port.artifacts(a);
        return { vkey: JSON.stringify(vkey), ...digests };
      },
      'engine.poiNodeStatus': () => ({ status: 'not-configured' }),
      'engine.activity': () => ({ firstBlock: 5, lastBlock: 9, scannedFromBlock: 0 }),
      'restore.localState': () => ({ walletLoaded: true, scannedToBlock: 1000, scannedAt: 1_800_000_000, address: own, scannedFromBlock: 0 }),
      'restore.scan': (a, c) => {
        c.event('checkpoint', a.fromBlock + 1);
        c.event('checkpoint', 1000);
        return { scannedToBlock: 1000 };
      },
      'prover.verify': async (a) => ({ valid: await capturedVerifier(JSON.parse(a.vkey), a.publicSignals, JSON.parse(a.proof) as SnarkjsProof) }),
      ...o.on,
    };
  }
  /** The newest worker. */
  public get worker(): FakeWorker {
    const w = this.workers.at(-1);
    if (w === undefined) throw new Error('no worker was started');
    return w;
  }
  public readonly start = (): Promise<RuntimeInstance> => {
    const w = new FakeWorker((this.workers.length + 1).toString(16).padStart(32, '0'), this.handlers);
    this.workers.push(w);
    return Promise.resolve({
      port: w.app, epoch: w.epoch,
      terminate: () => {
        w.close();
        return this.o.terminate === undefined ? Promise.resolve() : this.o.terminate(w);
      },
    });
  };
  public options(over: Partial<RuntimeClientOptions> = {}): RuntimeClientOptions {
    return {
      start: this.start, boot: { chainId: 31337, proxy: PROXY, deploymentBlock: 3 },
      storeKey: () => {
        const k = new Uint8Array(32).fill(0x42);
        this.storeKeys.push(k);
        return Promise.resolve(k);
      },
      ...over,
    };
  }
}

/** The code of the refusal, `accepted`, or `other:` and the message. */
export async function codeOf(p: Promise<unknown> | (() => unknown)): Promise<string> {
  try {
    await (typeof p === 'function' ? p() : p);
  } catch (e) {
    return e instanceof RailgunRuntimeError ? e.code : `other:${(e as Error).message}`;
  }
  return 'accepted';
}
