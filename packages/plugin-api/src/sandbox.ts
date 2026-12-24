import { PluginError } from './errors.js';
import { HOST_RE, ID_RE, MAX_NETWORK_HOSTS } from './manifest.js';
import { ShapeError, readArray, readBool, readOwnData, readShape, readString } from './validate.js';

/** Maximum request body a plugin may send, in UTF-16 code units. */
export const MAX_REQUEST_BODY = 64 * 1024;
/** Maximum response body handed back to a plugin. */
export const MAX_RESPONSE_BODY = 1024 * 1024;
/** Maximum keys per plugin in storage. */
export const MAX_STORAGE_KEYS = 64;
/** Maximum value length per key. */
export const MAX_STORAGE_VALUE = 16 * 1024;

/** Host-provided network transport. The plugin never sees it directly. */
export interface NetworkPort {
  fetch(request: {
    readonly url: string;
    readonly method: 'GET' | 'POST';
    readonly body?: string;
  }): Promise<{ readonly status: number; readonly body: string }>;
}

/**
 * Host-provided key/value store. Keys are namespaced before reaching it.
 * Calls must settle only after their effect/read is complete. The host must
 * provide atomic per-key updates and coherent reads; a valid but torn index
 * cannot be detected by this interface. Share one port
 * instance across all contexts that access the same backing store in this realm.
 * Cross-process/realm writers require host-level serialization; this interface
 * does not provide database transactions or multi-process quota enforcement.
 */
export interface StoragePort {
  get(key: string): Promise<string | undefined>;
  set(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
}

/** Network API exposed to a plugin that was granted network access. */
export interface PluginNetwork {
  readonly fetch: (
    url: string,
    init?: { method?: 'GET' | 'POST'; body?: string },
  ) => Promise<{ status: number; body: string }>;
}

/** Storage API exposed to a plugin that was granted storage. Methods do not use `this`. */
export interface PluginStorage {
  readonly get: (key: string) => Promise<string | undefined>;
  readonly set: (key: string, value: string) => Promise<void>;
  readonly delete: (key: string) => Promise<void>;
}

/**
 * What a hook receives. Absent members mean "not granted": deny-by-default.
 * Every member stops working once the hook returns or times out.
 */
export interface PluginContext {
  readonly pluginId: string;
  /** Host clock, unix milliseconds. */
  now(): number;
  readonly network?: PluginNetwork;
  readonly storage?: PluginStorage;
}

/** Handle used by the registry to revoke a context. */
export interface ContextHandle {
  readonly context: PluginContext;
  revoke(): void;
}

const KEY_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const INDEX_KEY = '~index';
const MAX_URL_LENGTH = 2048;
// The longest valid serialized index: 64 quoted keys of 64 code units plus commas.
const MAX_INDEX_LENGTH = MAX_STORAGE_KEYS * 67 + 1;
const storageQueues = new WeakMap<StoragePort, Map<string, Promise<unknown>>>();

function hasAsciiControl(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function serialStorage<T>(store: StoragePort, pluginId: string, op: () => Promise<T>): Promise<T> {
  let queues = storageQueues.get(store);
  if (queues === undefined) {
    queues = new Map();
    storageQueues.set(store, queues);
  }
  const next = (queues.get(pluginId) ?? Promise.resolve()).then(op, op);
  const tail = next.catch(() => undefined);
  queues.set(pluginId, tail);
  void tail.then(() => {
    if (queues.get(pluginId) === tail) queues.delete(pluginId);
  });
  return next;
}

function namespaced(pluginId: string, key: string): string {
  return `plugin/${pluginId}/${key}`;
}

function checkUrl(raw: unknown, hosts: ReadonlySet<string>): string {
  if (typeof raw !== 'string' || raw.length > MAX_URL_LENGTH || hasAsciiControl(raw)) {
    throw new PluginError('PERMISSION', 'network.url');
  }
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new PluginError('PERMISSION', 'network.url');
  }
  // https only, exact host match, default port, no credentials, bounded normalized href.
  if (
    u.protocol !== 'https:' ||
    u.username !== '' ||
    u.password !== '' ||
    u.port !== '' ||
    u.href.length > MAX_URL_LENGTH ||
    !hosts.has(u.hostname)
  ) {
    throw new PluginError('PERMISSION', 'network.url');
  }
  return u.href;
}

async function readIndex(storeGet: StoragePort['get'], pluginId: string): Promise<string[]> {
  const raw = await storeGet(namespaced(pluginId, INDEX_KEY));
  if (raw === undefined) return [];
  if (typeof raw !== 'string' || raw.length > MAX_INDEX_LENGTH) throw new PluginError('LIMIT', 'storage.index');
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new PluginError('LIMIT', 'storage.index');
  }
  if (!Array.isArray(parsed) || parsed.length > MAX_STORAGE_KEYS || new Set(parsed).size !== parsed.length || !parsed.every((k) => typeof k === 'string' && KEY_RE.test(k))) {
    throw new PluginError('LIMIT', 'storage.index');
  }
  return parsed as string[];
}

/**
 * Builds a capability-scoped context for one hook invocation.
 *
 * @param pluginId Validated plugin id.
 * @param grants Effective grants (manifest request intersected with host grant).
 * @param ports Host ports; a grant without a port still yields no API.
 * @param clock Injected clock.
 * @returns Context and a revoke function.
 * @security Trust boundary. Network: https, exact allowlisted host, default port,
 * no credentials, bounded bodies. Storage: per-plugin namespace, key regex, size
 * and key-count quota. This is capability discipline, not a JS isolation boundary:
 * code in the same realm can still reach globals (see audit).
 */
export function createContext(
  pluginId: string,
  grants: { readonly network: readonly string[]; readonly storage: boolean },
  ports: { readonly network?: NetworkPort | undefined; readonly storage?: StoragePort | undefined },
  clock: () => number,
): ContextHandle {
  if (typeof pluginId !== 'string' || !ID_RE.test(pluginId)) {
    throw new PluginError('CONFIG', 'pluginId');
  }
  if (typeof clock !== 'function') {
    throw new PluginError('CONFIG', 'clock');
  }
  let grantHosts: string[];
  let grantStorage: boolean;
  let netRaw: unknown;
  let storeRaw: unknown;
  try {
    const g = readShape(grants, ['network', 'storage'], ['downgrade'], 'grants');
    const netArr = readArray(g.network, MAX_NETWORK_HOSTS, 'grants.network');
    grantHosts = netArr.map((h, i) => readString(h, HOST_RE, `grants.network[${i}]`));
    grantStorage = readBool(g.storage, 'grants.storage');
    if (typeof ports !== 'object' || ports === null) throw new ShapeError('ports');
    netRaw = readOwnData(ports, 'network', 'ports.network').value;
    storeRaw = readOwnData(ports, 'storage', 'ports.storage').value;
  } catch (e) {
    if (e instanceof ShapeError) throw new PluginError('CONFIG', e.path);
    throw e;
  }

  let active = true;
  const guard = (): void => {
    if (!active) throw new PluginError('PERMISSION', 'revoked');
  };
  const ctx = Object.assign(Object.create(null) as {
    pluginId: string;
    now: () => number;
    network?: PluginNetwork;
    storage?: PluginStorage;
  }, {
    pluginId,
    now: () => {
      guard();
      return clock();
    },
  });

  if (grantHosts.length > 0 && typeof netRaw === 'object' && netRaw !== null) {
    const fetchFn = (netRaw as Partial<NetworkPort>).fetch;
    if (typeof fetchFn === 'function') {
      const netFetch = fetchFn.bind(netRaw);
      const hosts = new Set(grantHosts);
      ctx.network = Object.freeze({
        fetch: async (url: string, init?: { method?: 'GET' | 'POST'; body?: string }) => {
          guard();
          const href = checkUrl(url, hosts);
          let method: unknown = 'GET';
          let body: unknown = undefined;
          if (init !== undefined) {
            let initOut: Record<string, unknown>;
            try {
              initOut = readShape(init, [], ['method', 'body'], 'network.init');
            } catch (e) {
              if (e instanceof ShapeError) throw new PluginError('PERMISSION', e.path);
              throw e;
            }
            if (Object.hasOwn(initOut, 'method')) method = initOut.method === undefined ? 'GET' : initOut.method;
            if (Object.hasOwn(initOut, 'body')) body = initOut.body;
          }
          if (method !== 'GET' && method !== 'POST') throw new PluginError('PERMISSION', 'network.method');
          if (
            body !== undefined &&
            (typeof body !== 'string' || body.length > MAX_REQUEST_BODY || method === 'GET')
          ) {
            throw new PluginError('LIMIT', 'network.body');
          }
          const req = Object.freeze(body === undefined ? { url: href, method } : { url: href, method, body });
          const res: unknown = await netFetch(req);
          guard(); // a late response after revoke is not delivered
          if (typeof res !== 'object' || res === null) throw new PluginError('LIMIT', 'network.response');
          let resStatus: unknown;
          let resBody: unknown;
          try {
            resStatus = readOwnData(res, 'status', 'network.response').value;
            resBody = readOwnData(res, 'body', 'network.response').value;
          } catch (e) {
            if (e instanceof ShapeError) throw new PluginError('LIMIT', 'network.response');
            throw e;
          }
          if (
            typeof resStatus !== 'number' ||
            !Number.isSafeInteger(resStatus) ||
            typeof resBody !== 'string' ||
            resBody.length > MAX_RESPONSE_BODY
          ) {
            throw new PluginError('LIMIT', 'network.response');
          }
          return Object.freeze({ status: resStatus, body: resBody });
        },
      });
    }
  }

  if (grantStorage && typeof storeRaw === 'object' && storeRaw !== null) {
    const store = storeRaw as Partial<StoragePort>;
    const getFn = store.get;
    const setFn = store.set;
    const deleteFn = store.delete;
    if (typeof getFn === 'function' && typeof setFn === 'function' && typeof deleteFn === 'function') {
      const storeRef = storeRaw as StoragePort;
      const storeGet = getFn.bind(storeRaw);
      const storeSet = setFn.bind(storeRaw);
      const storeDelete = deleteFn.bind(storeRaw);
      const key = (k: unknown): string => {
        if (typeof k !== 'string' || !KEY_RE.test(k)) throw new PluginError('PERMISSION', 'storage.key');
        return k;
      };
      // Serialize mutations across invocations, not just calls in one context.
      const serial = <T>(op: () => Promise<T>): Promise<T> => serialStorage(storeRef, pluginId, op);
      ctx.storage = Object.freeze({
        get: async (k: string) => {
          guard();
          const value = await storeGet(namespaced(pluginId, key(k)));
          guard();
          if (value !== undefined && (typeof value !== 'string' || value.length > MAX_STORAGE_VALUE))
            throw new PluginError('LIMIT', 'storage.value');
          return value;
        },
        set: async (k: string, v: string) => {
          guard();
          const kk = key(k);
          if (typeof v !== 'string' || v.length > MAX_STORAGE_VALUE)
            throw new PluginError('LIMIT', 'storage.value');
          return serial(async () => {
            guard();
            const index = await readIndex(storeGet, pluginId);
            guard();
            if (!index.includes(kk)) {
              if (index.length >= MAX_STORAGE_KEYS) throw new PluginError('LIMIT', 'storage.keys');
              index.push(kk);
              await storeSet(namespaced(pluginId, INDEX_KEY), JSON.stringify(index.sort()));
            }
            guard();
            await storeSet(namespaced(pluginId, kk), v);
            guard();
          });
        },
        delete: async (k: string) => {
          guard();
          const kk = key(k);
          return serial(async () => {
            guard();
            const index = await readIndex(storeGet, pluginId);
            guard();
            await storeDelete(namespaced(pluginId, kk));
            guard();
            if (index.includes(kk)) {
              await storeSet(namespaced(pluginId, INDEX_KEY), JSON.stringify(index.filter((x) => x !== kk)));
              guard();
            }
          });
        },
      });
    }
  }

  return Object.freeze({
    context: Object.freeze(ctx),
    revoke: () => {
      active = false;
    },
  });
}
