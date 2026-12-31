import { createNetworkPolicy, type NetworkPolicy, type OwnerApprovalRecord } from '@ghostpay/settlement-provider';
import { railgunDeploymentDigest, validateDeployment, type RailgunDeployment } from '@ghostpay/settlement-railgun';
import type { HostDeps } from '../contract';

export const LOCAL_CHAIN = 31337;
const FILE = './railgun-local.json';
const FORMAT = 'ghostpay.railgun-local/v1';
const MAX_CHARS = 65_536;
const MAX_ASSETS = 4;

/** The test deployment on the local chain. The local stack of the runtime project makes the file. No other chain can be described. */
export interface LocalConfig {
  readonly rpcPath: '/rpc';
  readonly deploymentBlock: number;
  readonly deployment: RailgunDeployment;
  readonly deploymentDigest: string;
  readonly approval: OwnerApprovalRecord;
  readonly policy: NetworkPolicy;
}

/** A local config exists and is refused. */
export class LocalConfigError extends Error {
  public override readonly name = 'LocalConfigError';
  public constructor() {
    super('the local RAILGUN config is not valid');
  }
}

/** Exact names only: `127.0.0.2`, `0.0.0.0` and every other name count as public. */
export const isLoopbackHost = (hostname: string): boolean => ['localhost', '127.0.0.1', '[::1]'].includes(hostname);

const DEPLOYMENT_KEYS = [
  'id', 'chainId', 'proxy', 'proxyCodeHash', 'implementation', 'implementationCodeHash', 'shieldFeeBpsMax', 'unshieldFeeBpsMax', 'artifacts', 'poiRequired', 'poiListKeys', 'minConfirmations',
  'status', 'provenance',
];
const APPROVAL_KEYS = ['approvalId', 'scope', 'chainIds', 'issuedAt', 'expiresAt', 'deploymentDigest', 'providerVersion'];

/** Fails unless `v` is a plain object with only `keys`, and all of them when `all` is set. */
function shape(v: unknown, keys: readonly string[], all: boolean): Record<string, unknown> {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new LocalConfigError();
  const own = Object.keys(v);
  if (own.some((k) => !keys.includes(k)) || (all && own.length !== keys.length)) throw new LocalConfigError();
  return v as Record<string, unknown>;
}

/** @throws LocalConfigError for anything but the closed schema on chain 31337 with status `synthetic`, and another error when the browser cannot hash. */
export async function parseLocalConfig(raw: unknown): Promise<LocalConfig> {
  const c = shape(raw, ['format', 'chainId', 'rpcPath', 'deploymentBlock', 'deployment', 'approval', 'assets'], true);
  const { deploymentBlock, assets } = c;
  const approval = shape(c['approval'], APPROVAL_KEYS, true);
  const chains = approval['chainIds'];
  if (c['format'] !== FORMAT || c['chainId'] !== LOCAL_CHAIN || c['rpcPath'] !== '/rpc' || typeof deploymentBlock !== 'number' || !Number.isSafeInteger(deploymentBlock) || deploymentBlock < 0 ||
    !Array.isArray(chains) || chains.length !== 1 || chains[0] !== LOCAL_CHAIN || !Array.isArray(assets) || assets.length < 1 || assets.length > MAX_ASSETS) {
    throw new LocalConfigError();
  }
  const list = assets.map((a) => shape(a, ['address', 'symbol', 'decimals'], true));
  if (list.some((a) => a['address'] === 'native')) throw new LocalConfigError();
  let deployment: LocalConfig['deployment'];
  let policy: LocalConfig['policy'];
  try {
    deployment = validateDeployment(shape(c['deployment'], DEPLOYMENT_KEYS, false));
    if (deployment.chainId !== LOCAL_CHAIN) throw new LocalConfigError();
    policy = createNetworkPolicy({
      chainIds: [LOCAL_CHAIN], assets: list.map((a) => ({ chainId: LOCAL_CHAIN, address: a['address'] as string, symbol: a['symbol'] as string, decimals: a['decimals'] as number, status: 'synthetic' as const })),
    });
  } catch {
    throw new LocalConfigError();
  }
  return Object.freeze({
    rpcPath: '/rpc', deploymentBlock, deployment, deploymentDigest: await railgunDeploymentDigest(deployment), policy,
    approval: Object.freeze({ ...approval, chainIds: Object.freeze([LOCAL_CHAIN]) }) as unknown as OwnerApprovalRecord,
  });
}

/** Answers that say something about the server and nothing about the file. */
const isServerTrouble = (status: number): boolean => status >= 500 || status === 408 || status === 429;

/**
 * Reads the config of a local test chain. Only a loopback origin asks for it: on any other origin there is no request and no config,
 * so a hosted copy of the app can never leave the start screen.
 * @returns `none` when there is none, and `unread` when nobody can tell. Both give no permission for anything.
 * @throws LocalConfigError when there is one and it is refused.
 */
export async function readLocalConfig(host: Pick<HostDeps, 'hostname' | 'fetch'>, signal: AbortSignal): Promise<LocalConfig | 'none' | 'unread'> {
  if (!isLoopbackHost(host.hostname)) return 'none';
  let text: string;
  try {
    const r = await host.fetch(FILE, { signal, redirect: 'error', credentials: 'omit' });
    if (!r.ok && isServerTrouble(r.status)) return 'unread';
    // A dev server answers an unknown path with the page of the app.
    if (!r.ok || r.headers.get('content-type')?.startsWith('text/html') === true) return 'none';
    text = await r.text();
  } catch {
    return 'unread';
  }
  if (text.length > MAX_CHARS) throw new LocalConfigError();
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new LocalConfigError();
  }
  return parseLocalConfig(raw).catch((e: unknown) => {
    if (e instanceof LocalConfigError) throw e;
    return 'unread'; // the browser did not finish the checksum
  });
}
/** For the start checks, which go no further without a config. */
export async function loadLocalConfig(...a: Parameters<typeof readLocalConfig>): Promise<LocalConfig | null> {
  const c = await readLocalConfig(...a);
  return typeof c === 'string' ? null : c;
}
