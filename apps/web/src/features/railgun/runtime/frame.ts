import type { RuntimeInstance } from '@ghostpay/settlement-railgun';
import type { HostDeps } from '../contract';

/** Codes of the runtime page (`manifest`, `worker`, `csp`) and of this side. */
export type RuntimeHostCode = 'no-runtime' | 'runtime-mismatch' | 'manifest' | 'worker' | 'csp' | 'timeout';

/** The runtime could not be started or ended. Holds a code only. */
export class RuntimeHostError extends Error {
  public override readonly name = 'RuntimeHostError';
  public constructor(public readonly code: RuntimeHostCode) {
    super(`the RAILGUN runtime did not start or end: ${code}`);
  }
}

const BASE = './railgun-runtime/';
const P = 'ghostpay.railgun-runtime.host';
const V = 1;
const ENGINE_LOCK = 'ghostpay.railgun.v1.engine';
const HEX = /^[0-9a-f]{64}$/;
/** Milliseconds. The page waits up to 30 s for its worker, so `started` has to be longer. */
const LIMIT = Object.freeze({ files: 10_000, ready: 10_000, started: 35_000, terminated: 5_000, lock: 10_000, lockStep: 100 });

const toHex = (b: ArrayBuffer | Uint8Array): string => Array.from(new Uint8Array(b), (x) => x.toString(16).padStart(2, '0')).join('');
const field = (v: unknown, key: string): unknown => (typeof v === 'object' && v !== null ? (v as Record<string, unknown>)[key] : undefined);
const hasKeys = (v: unknown, keys: string): v is Record<string, unknown> => typeof v === 'object' && v !== null && Object.keys(v).sort().join() === keys;

/**
 * Compares the runtime files that run before the worker with the pinned manifest: the manifest itself, the page and its script.
 * The page checks the worker and the proof files against the same manifest. A file that changes between this check and the load of
 * the frame is a change on the server during a start; the pinned build of the app is the limit of what this can show (T1).
 */
export async function checkRuntimeFiles(fetchFn: HostDeps['fetch'], pin: string, signal: AbortSignal): Promise<'ok' | 'no-runtime' | 'runtime-mismatch'> {
  const read = async (name: string): Promise<{ readonly bytes: ArrayBuffer; readonly hash: string } | null> => {
    try {
      const r = await fetchFn(`${BASE}${name}`, { signal, redirect: 'error', credentials: 'omit' });
      // A dev server answers an unknown path with the page of the app.
      if (!r.ok || (name === 'manifest.json' && r.headers.get('content-type')?.startsWith('text/html') === true)) return null;
      const bytes = await r.arrayBuffer();
      return { bytes, hash: toHex(await crypto.subtle.digest('SHA-256', bytes)) };
    } catch {
      return null;
    }
  };
  const manifest = await read('manifest.json');
  if (manifest === null) return 'no-runtime';
  if (manifest.hash !== pin) return 'runtime-mismatch';
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(manifest.bytes));
  } catch {
    return 'runtime-mismatch';
  }
  for (const [name, key] of [['index.html', 'index'], ['host.js', 'host']] as const) {
    const want = field(field(parsed, key), 'sha256');
    const file = typeof want === 'string' && HEX.test(want) ? await read(name) : null;
    if (file === null || file.hash !== want) return 'runtime-mismatch';
  }
  return 'ok';
}

/** Rejects with `timeout` after `ms`. */
function within<T>(ms: number, p: Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { reject(new RuntimeHostError('timeout')); }, ms);
    p.then(resolve, reject).finally(() => { clearTimeout(timer); }).catch(() => undefined);
  });
}

export interface FrameEnv {
  readonly window: Window;
  readonly fetch: HostDeps['fetch'];
  /** SHA-256 of the manifest, already checked for its form. */
  readonly pin: string;
  readonly locks: () => LockManager | undefined;
}

/**
 * The start callback of `createRuntimeClient`. Each call makes one hidden frame, starts one worker in it under a new epoch and hands
 * over one message port. Every step has a time limit, because the client waits for this call when it stops.
 */
export function createRuntimeStarter(env: FrameEnv): () => Promise<RuntimeInstance> {
  const { window } = env;
  const { origin } = window.location;

  /** Resolves when the worker of an ended runtime has let go of its store. */
  async function engineFree(): Promise<void> {
    const locks = env.locks();
    for (let waited = 0; waited <= LIMIT.lock; waited += LIMIT.lockStep) {
      const free = await locks?.request(ENGINE_LOCK, { mode: 'exclusive', ifAvailable: true }, (lock) => lock !== null);
      if (free === true) return;
      await new Promise((r) => { setTimeout(r, LIMIT.lockStep); });
    }
    throw new RuntimeHostError('timeout');
  }

  return async () => {
    const files = new AbortController();
    const timer = setTimeout(() => { files.abort(); }, LIMIT.files);
    const checked = await checkRuntimeFiles(env.fetch, env.pin, files.signal);
    clearTimeout(timer);
    if (checked !== 'ok') throw new RuntimeHostError(checked);

    const epoch = toHex(crypto.getRandomValues(new Uint8Array(16)));
    const frame = window.document.createElement('iframe');
    frame.src = `${BASE}index.html`;
    frame.hidden = true;
    frame.tabIndex = -1;
    frame.setAttribute('aria-hidden', 'true');
    frame.title = 'RAILGUN runtime';

    let ready = (): void => undefined;
    let started = (): void => undefined;
    let refused: (e: RuntimeHostError) => void = () => undefined;
    let terminated = (): void => undefined;
    const isReady = new Promise<void>((r) => { ready = r; });
    const isStarted = new Promise<void>((yes, no) => { started = yes; refused = no; });
    const isTerminated = new Promise<void>((r) => { terminated = r; });
    isStarted.catch(() => undefined);

    const onMessage = ({ source, origin: from, data }: MessageEvent<unknown>): void => {
      if (frame.contentWindow === null || source !== frame.contentWindow || from !== origin || field(data, 'p') !== P || field(data, 'v') !== V) return;
      if (hasKeys(data, 'p,t,v') && data['t'] === 'host-ready') ready();
      else if (hasKeys(data, 'epoch,p,t,v') && data['epoch'] === epoch) {
        if (data['t'] === 'started') started();
        else if (data['t'] === 'terminated') terminated();
      } else if (hasKeys(data, 'code,epoch,p,t,v') && data['epoch'] === epoch && data['t'] === 'refused') {
        const { code } = data;
        refused(new RuntimeHostError(code === 'manifest' || code === 'csp' ? code : 'worker'));
      }
    };
    /** Without its page the worker ends too. */
    const remove = (): void => {
      window.removeEventListener('message', onMessage);
      frame.remove();
    };
    const post = (message: object, ports: MessagePort[]): void => {
      frame.contentWindow?.postMessage({ p: P, v: V, ...message }, origin, ports);
    };

    window.addEventListener('message', onMessage);
    window.document.body.append(frame);
    const { port1, port2 } = new MessageChannel();
    try {
      await within(LIMIT.ready, isReady);
      post({ t: 'start', epoch, manifestSha256: env.pin }, [port2]);
      await within(LIMIT.started, isStarted);
    } catch (e) {
      port1.close();
      remove();
      throw e;
    }
    let ended: Promise<void> | null = null;
    return {
      port: port1, epoch,
      terminate: () => ended ??= (async () => {
        frame.contentWindow?.postMessage({ p: P, v: V, t: 'terminate', epoch }, origin);
        // No answer is not a failure: the frame goes away in any case, and the lock below is the proof.
        await within(LIMIT.terminated, isTerminated).catch(() => undefined);
        remove();
        await engineFree();
      })(),
    };
  };
}
