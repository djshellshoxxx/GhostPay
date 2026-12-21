/**
 * What this browser says about the durability and room of this site's storage, and one explicit way to ask for more.
 *
 * Nothing here is a backup and nothing here proves that data will survive. `persisted()` is the browser's own report,
 * `estimate()` is an approximation the browser makes imprecise on purpose, and `persist()` is a request the browser
 * may refuse (MDN, StorageManager). Persistent storage is still removed when the person clears site data, resets the
 * profile or uses a feature such as Tor Browser's New Identity; only a copy outside the browser survives that.
 *
 * Contract:
 * - `checkStorageHealth` only reads. It never calls `persist()`, never throws and never waits longer than
 *   `STORAGE_QUERY_TIMEOUT_MS` for a browser that does not answer.
 * - `requestPersistentStorage` is the only place that calls `persist()`. Call it from a user action (a button),
 *   never from a load or a timer. Browsers decide differently: Firefox asks the person, Chromium and Safari decide
 *   from site engagement without a prompt, so a user action neither is required nor makes the request succeed.
 * - Where storage is missing or refused (Tor Browser, private windows, an opaque origin) every answer degrades to
 *   `unsupported` and no figure; nothing is logged and no error reaches the caller.
 *
 * The module reads two standard browser APIs and sends nothing anywhere.
 */

export type StoragePersistence = 'persistent' | 'notPersistent' | 'unsupported';

export interface StorageHealth {
  /**
   * What `persisted()` said. `unsupported` means the browser has no such method or its answer could not be read; it
   * says nothing about whether the data is safe, and callers must not present it as if it were.
   */
  readonly persistence: StoragePersistence;
  /** `estimate()` says usage is at or above `LOW_HEADROOM_USED_PERCENT` of the quota (or the quota is zero). False when it did not answer. */
  readonly lowHeadroom: boolean;
  /** Whole percent of the quota in use (0 to 100, rounded down), or undefined when `estimate()` gave no usable figures. Approximate by nature. */
  readonly usedPercent: number | undefined;
  /** The browser offers `persist()`, so a request can be made. Says nothing about whether it would be granted. */
  readonly canRequestPersistence: boolean;
}

export type PersistRequestOutcome = 'granted' | 'notGranted' | 'unavailable';

export interface PersistRequestResult {
  /** `granted` and `notGranted` are the browser's answer to `persist()`; `unavailable` is no usable answer (missing, thrown, rejected, not a boolean). */
  readonly outcome: PersistRequestOutcome;
  /** The state read again after the request, which is what the browser reports now (it can differ from the answer). */
  readonly health: StorageHealth;
}

/** The parts of `StorageManager` used here, all optional because browsers differ and the object is untrusted input. */
export interface StorageManagerLike {
  readonly persisted?: () => Promise<boolean>;
  readonly persist?: () => Promise<boolean>;
  readonly estimate?: () => Promise<{ readonly usage?: number; readonly quota?: number }>;
}

export interface StorageHealthEnvironment {
  /** Omitted when the browser has no storage manager or refuses access to it. */
  readonly storage?: StorageManagerLike | undefined;
}

/** Usage at or above this whole percent of the quota counts as low headroom. */
export const LOW_HEADROOM_USED_PERCENT = 80;
/** Upper bound for `persisted()` and `estimate()`; a browser that never answers is reported as unsupported. `persist()` has none: a person may be deciding. */
export const STORAGE_QUERY_TIMEOUT_MS = 5_000;

const NO_ANSWER: unique symbol = Symbol('no answer');
type Method = 'persisted' | 'persist' | 'estimate';

/** Reads `navigator.storage` without trusting it: it may be absent, null, not an object or throw on access. */
export function storageHealthEnvironment(): StorageHealthEnvironment {
  try {
    const nav: Navigator | undefined = typeof navigator === 'undefined' ? undefined : navigator;
    const candidate: unknown = nav?.storage;
    if (typeof candidate === 'object' && candidate !== null) return { storage: candidate };
  } catch { /* Storage disabled or access refused: unsupported. */ }
  return {};
}

function has(storage: StorageManagerLike | undefined, name: Method): boolean {
  try { return typeof storage?.[name] === 'function'; } catch { return false; }
}

/**
 * Calls one method as a method (the browser's own methods throw "Illegal invocation" when detached) and returns its
 * answer, or NO_ANSWER when it is missing, throws, rejects or (with a deadline) takes too long. A late answer is ignored.
 */
function ask(storage: StorageManagerLike | undefined, name: Method, deadlineMs: number | undefined): Promise<unknown> {
  return new Promise((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (value: unknown): void => {
      if (timer !== undefined) clearTimeout(timer);
      resolve(value);
    };
    try {
      if (storage === undefined || !has(storage, name)) { finish(NO_ANSWER); return; }
      if (deadlineMs !== undefined) timer = setTimeout(() => { finish(NO_ANSWER); }, deadlineMs);
      Promise.resolve(storage[name]?.()).then(finish, () => { finish(NO_ANSWER); });
    } catch {
      finish(NO_ANSWER);
    }
  });
}

/** A byte count a browser can plausibly report: a finite, non-negative number that cannot overflow the percent arithmetic. */
function isByteCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER;
}

function headroom(estimate: unknown): Pick<StorageHealth, 'lowHeadroom' | 'usedPercent'> {
  const unknown = { lowHeadroom: false, usedPercent: undefined } as const;
  try {
    if (typeof estimate !== 'object' || estimate === null) return unknown;
    const { usage, quota } = estimate as { readonly usage?: unknown; readonly quota?: unknown };
    if (!isByteCount(usage) || !isByteCount(quota)) return unknown;
    // A zero quota leaves no room, so it reads as full; usage above the quota is capped at full.
    const percent = quota === 0 ? 100 : Math.min(100, Math.floor((usage * 100) / quota));
    return { lowHeadroom: percent >= LOW_HEADROOM_USED_PERCENT, usedPercent: percent };
  } catch {
    return unknown;
  }
}

/** Reads the persistence and headroom the browser reports. Never throws, never calls `persist()`. */
export async function checkStorageHealth(environment: StorageHealthEnvironment = storageHealthEnvironment()): Promise<StorageHealth> {
  const { storage } = environment;
  const [persisted, estimate] = await Promise.all([
    ask(storage, 'persisted', STORAGE_QUERY_TIMEOUT_MS),
    ask(storage, 'estimate', STORAGE_QUERY_TIMEOUT_MS),
  ]);
  return {
    persistence: persisted === true ? 'persistent' : persisted === false ? 'notPersistent' : 'unsupported',
    ...headroom(estimate),
    canRequestPersistence: has(storage, 'persist'),
  };
}

/**
 * Asks the browser to keep this site's storage. Call it only from an explicit user action. It waits for as long as the
 * browser takes, because a person may be answering a prompt, then reads the state again.
 */
export async function requestPersistentStorage(environment: StorageHealthEnvironment = storageHealthEnvironment()): Promise<PersistRequestResult> {
  const answer = await ask(environment.storage, 'persist', undefined);
  const outcome: PersistRequestOutcome = answer === true ? 'granted' : answer === false ? 'notGranted' : 'unavailable';
  return { outcome, health: await checkStorageHealth(environment) };
}
