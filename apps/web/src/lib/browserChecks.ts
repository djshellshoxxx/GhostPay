/**
 * Local-only browser capability diagnostics.
 * These are NOT source-integrity attestation, wallet trust or payment verification.
 * The storage and IndexedDB probes contain no secrets and are removed before returning.
 *
 * Result semantics:
 * - `pass`: the capability exists and produced the expected result.
 * - `fail`: the capability exists (or the browser reported a definite negative) but misbehaved.
 * - `unavailable`: the browser does not offer, or refuses access to, the capability.
 * Neither `fail` nor `unavailable` is ever reported as a pass.
 */
export type BrowserCheckId = 'secure' | 'digest' | 'storage' | 'indexeddb' | 'locks';
export type BrowserCheckStatus = 'pass' | 'fail' | 'unavailable';
export type BrowserCheck = Readonly<{ id: BrowserCheckId; status: BrowserCheckStatus }>;

type ProbeStorage = Pick<Storage, 'setItem' | 'getItem' | 'removeItem'>;
type ProbeIndexedDb = Pick<IDBFactory, 'open' | 'deleteDatabase'>;
type ProbeLocks = {
  request(name: string, options: LockOptions, callback: (lock: Lock | null) => void): Promise<void>;
};

export interface BrowserCheckEnvironment {
  /** Omitted when the browser does not expose `isSecureContext`. */
  readonly secureContext?: boolean;
  readonly digest?: (input: ArrayBuffer) => Promise<ArrayBuffer>;
  readonly storage?: ProbeStorage;
  /** Omitted when IndexedDB is absent, null, throws on access or cannot delete databases. */
  readonly indexedDb?: ProbeIndexedDb;
  /** Omitted when the browser does not expose a callable, accessible Web Locks manager. */
  readonly locks?: ProbeLocks;
  /**
   * Random name for the temporary storage, database and lock probes. Omitted when the browser offers no
   * cryptographic randomness: named probes then report unavailable rather than use a name another tab could share.
   */
  readonly probeKey?: string;
}

const EXPECTED_ABC_SHA256 = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';
const PROBE_VALUE = 'ghostpay-capability-probe';
const IDB_STORE = 'probe';
const IDB_RECORD = 'probe';
/** Upper bound for the digest, lock request and each IndexedDB phase; a capability that never answers fails. */
const PROBE_TIMEOUT_MS = 5_000;
const PROBE_PREFIX = '__ghostpay_capability_';

/**
 * A probe name must not be shared with another tab of the same origin, which uses the same storage. A clock and a
 * per-tab counter can collide across tabs, so only cryptographic randomness is used. The ID names a transient, non-secret
 * probe; it is never a key or security token.
 */
function randomProbeId(browserCrypto: Crypto | undefined): string | undefined {
  try {
    if (typeof browserCrypto?.randomUUID === 'function') return browserCrypto.randomUUID().replaceAll('-', '');
  } catch { /* randomUUID needs a secure context; try getRandomValues. */ }
  try {
    if (typeof browserCrypto?.getRandomValues === 'function') {
      const bytes = browserCrypto.getRandomValues(new Uint8Array(16));
      return [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
    }
  } catch { /* No randomness: the storage probes report unavailable. */ }
  return undefined;
}

export function browserCheckEnvironment(): BrowserCheckEnvironment {
  let digest: BrowserCheckEnvironment['digest'];
  let storage: ProbeStorage | undefined;
  let indexedDb: ProbeIndexedDb | undefined;
  let locks: ProbeLocks | undefined;
  let browserCrypto: Crypto | undefined;
  try { browserCrypto = window.crypto; } catch { /* The check will report unavailable cryptography. */ }
  try {
    const subtle = browserCrypto?.subtle;
    if (typeof subtle?.digest === 'function') {
      digest = (data) => subtle.digest('SHA-256', data);
    }
  } catch { /* A throwing getter means WebCrypto is unavailable. */ }
  const randomId = randomProbeId(browserCrypto);
  try {
    // Some browsers return null instead of throwing when site storage is disabled.
    const local = window.localStorage as Storage | null | undefined;
    if (local !== null && local !== undefined) storage = local;
  } catch { /* Storage can be denied. */ }
  try {
    const factory = window.indexedDB as IDBFactory | null | undefined;
    // Without deleteDatabase the probe could not clean up after itself, so it is not attempted.
    if (factory !== null && factory !== undefined && typeof factory.open === 'function' && typeof factory.deleteDatabase === 'function') {
      indexedDb = factory;
    }
  } catch { /* IndexedDB access can be denied. */ }
  try {
    const manager = window.navigator?.locks as LockManager | null | undefined;
    if (manager !== null && manager !== undefined && typeof manager.request === 'function') locks = manager;
  } catch { /* Web Locks access can be denied. */ }
  let secureContext: unknown;
  try { secureContext = window.isSecureContext; } catch { /* A restricted browser may withhold this flag. */ }

  return {
    ...(typeof secureContext === 'boolean' ? { secureContext } : {}),
    ...(digest !== undefined ? { digest } : {}),
    ...(storage !== undefined ? { storage } : {}),
    ...(indexedDb !== undefined ? { indexedDb } : {}),
    ...(locks !== undefined ? { locks } : {}),
    ...(randomId !== undefined ? { probeKey: `${PROBE_PREFIX}${randomId}` } : {}),
  };
}

async function checkDigest(digest: BrowserCheckEnvironment['digest']): Promise<BrowserCheckStatus> {
  if (digest === undefined) return 'unavailable';
  try {
    const input = new ArrayBuffer(3);
    new Uint8Array(input).set([97, 98, 99]);
    const output = new Uint8Array(await digest(input));
    const actual = [...output].map((byte) => byte.toString(16).padStart(2, '0')).join('');
    return actual === EXPECTED_ABC_SHA256 ? 'pass' : 'fail';
  } catch {
    // Fail closed, without storing or rendering provider exception details.
    return 'fail';
  }
}

function checkStorage(storage: ProbeStorage | undefined, key: string): BrowserCheckStatus {
  if (storage === undefined) return 'unavailable';
  try {
    storage.setItem(key, PROBE_VALUE);
  } catch {
    // A refused write (private mode, quota, blocked site data) means storage is unavailable to this page.
    try { storage.removeItem(key); } catch { /* No sensitive value was stored. */ }
    return 'unavailable';
  }
  let equal = false;
  try { equal = storage.getItem(key) === PROBE_VALUE; } catch { /* A failed read is not evidence of usable storage. */ }
  try {
    storage.removeItem(key);
    // The round trip includes deletion: a probe that survives removal means storage is not behaving.
    if (storage.getItem(key) !== null) return 'fail';
  } catch {
    return 'fail';
  }
  return equal ? 'pass' : 'fail';
}

function withDeadline<T>(work: Promise<T>, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<T>((resolve) => { timer = setTimeout(() => { resolve(fallback); }, PROBE_TIMEOUT_MS); });
  return Promise.race([work, deadline]).finally(() => { clearTimeout(timer); });
}

async function checkLocks(locks: ProbeLocks | undefined, key: string): Promise<BrowserCheckStatus> {
  if (locks === undefined) return 'unavailable';
  let controller: AbortController | undefined;
  try {
    const cancellation = new AbortController();
    controller = cancellation;
    const name = `${key}:locks`;
    let acquired = false;
    // A separate random name cannot queue behind a payment operation. The callback performs no work and returns
    // synchronously; request resolution means the lock has been released. Do not inspect or acquire app locks.
    const request = locks.request(name, { mode: 'exclusive', signal: cancellation.signal }, (lock) => {
      if (cancellation.signal.aborted) return;
      acquired = lock !== null && lock.name === name && lock.mode === 'exclusive';
    });
    const released = request.then<BrowserCheckStatus, BrowserCheckStatus>(
      () => acquired ? 'pass' : 'fail',
      () => 'fail',
    );
    return await withDeadline(released, 'fail');
  } catch {
    return 'fail';
  } finally {
    // Cancel a queued request at the deadline. A late callback cannot change the settled diagnostic result.
    controller?.abort();
  }
}

// onblocked is not handled: the probe closes its only connection to a uniquely named database before deleting it, so a
// blocked delete cannot occur; if it ever did, the delete deadline reports the check as failed.
function settled(request: IDBRequest): Promise<boolean> {
  return new Promise((resolve) => {
    request.onsuccess = () => { resolve(true); };
    request.onerror = () => { resolve(false); };
  });
}

function roundTrip(db: IDBDatabase): Promise<boolean> {
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      const store = tx.objectStore(IDB_STORE);
      store.put(PROBE_VALUE, IDB_RECORD);
      const read = store.get(IDB_RECORD);
      let value: unknown;
      read.onsuccess = () => { value = read.result; };
      tx.oncomplete = () => { resolve(value === PROBE_VALUE); };
      tx.onerror = () => { resolve(false); };
      tx.onabort = () => { resolve(false); };
    } catch {
      resolve(false);
    }
  });
}

async function checkIndexedDb(factory: ProbeIndexedDb | undefined, name: string): Promise<BrowserCheckStatus> {
  if (factory === undefined) return 'unavailable';
  let request: IDBOpenDBRequest;
  try {
    request = factory.open(name, 1);
  } catch {
    // A synchronous refusal (for example SecurityError when site data is blocked) creates nothing.
    return 'unavailable';
  }
  let abandoned = false;
  let db: IDBDatabase | undefined;
  const opened = new Promise<IDBDatabase | undefined>((resolve) => {
    request.onupgradeneeded = () => {
      try { request.result.createObjectStore(IDB_STORE); } catch { /* The round trip below then fails. */ }
    };
    request.onsuccess = () => {
      // A connection that arrives after the deadline is closed at once so the pending delete can proceed.
      if (abandoned) { try { request.result.close(); } catch { /* Nothing else to release. */ } return; }
      resolve(request.result);
    };
    request.onerror = () => { resolve(undefined); };
  });
  const probe = async (): Promise<BrowserCheckStatus> => {
    const connection = await opened;
    if (connection === undefined) return 'unavailable';
    db = connection;
    return (await roundTrip(connection)) ? 'pass' : 'fail';
  };
  const status = await withDeadline(probe(), 'fail');
  abandoned = true;
  try { db?.close(); } catch { /* Deletion below reports whether cleanup worked. */ }
  let removed: boolean;
  try {
    removed = await withDeadline(settled(factory.deleteDatabase(name)), false);
  } catch {
    removed = false;
  }
  // A refused open leaves nothing to delete; any other probe that cannot be removed is not usable storage.
  if (status === 'unavailable') return 'unavailable';
  return removed ? status : 'fail';
}

/** Error names browsers use when site storage is refused (private windows, blocked site data), not when it is full or broken. */
const REFUSAL_ERRORS = new Set(['InvalidStateError', 'SecurityError', 'NotAllowedError']);

/**
 * True only when this browser refuses IndexedDB outright: the factory is missing, or opening a fresh probe database is
 * refused with a storage-refusal error (for example a private window or a hardened profile that blocks site storage).
 * A quota, unknown or version error, a database that opens, a timeout, or no randomness for a probe name is NOT a
 * refusal: callers must keep failing closed.
 */
export async function indexedDbRefused(env: BrowserCheckEnvironment = browserCheckEnvironment()): Promise<boolean> {
  if (env.indexedDb === undefined) {
    try { return window.indexedDB === undefined || window.indexedDB === null; } catch { return true; }
  }
  if (env.probeKey === undefined) return false;
  const factory = env.indexedDb;
  const name = env.probeKey;
  let request: IDBOpenDBRequest;
  try {
    request = factory.open(name, 1);
  } catch (error) {
    return error instanceof DOMException && REFUSAL_ERRORS.has(error.name);
  }
  let deletion: Promise<boolean> | undefined;
  const outcome = await withDeadline(new Promise<'opened' | 'refused' | 'error'>((resolve) => {
    request.onsuccess = () => {
      // The open can still create a database after the deadline. Clean up on success even if the caller has left.
      try { request.result.close(); } catch { /* Still request deletion. */ }
      try { deletion = settled(factory.deleteDatabase(name)).catch(() => false); } catch { /* Best effort. */ }
      resolve('opened');
    };
    request.onerror = () => {
      let refused = false;
      try { refused = REFUSAL_ERRORS.has(request.error?.name ?? ''); } catch { /* unknown: not a refusal */ }
      resolve(refused ? 'refused' : 'error');
    };
  }), 'error' as const);
  if (deletion !== undefined) await withDeadline(deletion, false);
  return outcome === 'refused';
}

export async function runBrowserChecks(env: BrowserCheckEnvironment): Promise<readonly BrowserCheck[]> {
  const secure: BrowserCheckStatus = env.secureContext === undefined ? 'unavailable' : env.secureContext ? 'pass' : 'fail';
  const digest = await withDeadline(checkDigest(env.digest), 'fail');
  // Without a random probe name, writing or locking could collide with another tab's probe, so named probes do not run.
  const storage = env.probeKey === undefined ? 'unavailable' : checkStorage(env.storage, env.probeKey);
  const indexedDb = env.probeKey === undefined ? 'unavailable' : await checkIndexedDb(env.indexedDb, env.probeKey);
  const locks = env.probeKey === undefined ? 'unavailable' : await checkLocks(env.locks, env.probeKey);
  return [
    { id: 'secure', status: secure },
    { id: 'digest', status: digest },
    { id: 'storage', status: storage },
    { id: 'indexeddb', status: indexedDb },
    { id: 'locks', status: locks },
  ];
}
