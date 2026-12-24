import { ARACHNID_DEPLOYER, CANONICAL_ANNOUNCER, ERC5564_SALT, computeCreate2Address, isChecksumAddress } from './address.js';
import type { ExtraChainEntry } from './chains.js';
import { isHexBytes } from './hex.js';

/** One offline invariant violation. */
export interface ManifestIssue {
  readonly chainId: number | null;
  readonly code:
    | 'DUPLICATE_CHAIN_ID'
    | 'BAD_CHAIN_ID'
    | 'ENABLED'
    | 'BAD_NATIVE_DECIMALS'
    | 'BAD_CONSTANT'
    | 'ZKSYNC_MISCLASSIFIED'
    | 'BAD_NUMBER'
    | 'INIT_CODE_HASH_MALFORMED'
    | 'CREATE2_MISMATCH';
  readonly message: string;
}

/** Options for {@link validateManifests}. */
export interface ManifestCheckOptions {
  /**
   * keccak256 of the ERC5564Announcer creation code. NOT bundled: the init code could not be
   * obtained as a built artifact (only Solidity source is on raw GitHub; the exact compiler settings
   * are unknown), so it is an input. When given, the CREATE2 address is recomputed and must equal
   * the canonical announcer.
   */
  readonly announcerInitCodeHash?: string;
}

const MAX_MANIFEST_ENTRIES = 10_000;
const MAX_URL_LENGTH = 2048;
const MAX_HOST_LENGTH = 253;
const MAX_NOTES = 100;
const MAX_NOTE_LENGTH = 2048;
const SHA256_RE = /^(?:0x)?[0-9a-fA-F]{64}$/;
const EVM_TARGETS = new Set(['cancun', 'shanghai', 'paris', 'unverified']);
const LIST_STATUSES = new Set(['active', 'deprecated', 'incubating']);
const ZKSYNC_CHAIN_IDS = new Set([324, 300]);

function hasControlChar(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c <= 0x1f || c === 0x7f) return true;
  }
  return false;
}

function hasControlOrSpace(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c <= 0x20 || c === 0x7f) return true;
  }
  return false;
}

const HTTP_SCHEME_RE = /^https?:\/\//i;
const DNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
const NUMERIC_TLD_RE = /^[0-9]+$/;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function getDescriptorValue(target: object, desc: PropertyDescriptor): unknown {
  if (Object.hasOwn(desc, 'get')) {
    const getter: unknown = Reflect.get(desc, 'get');
    return typeof getter === 'function' ? Reflect.apply(getter, target, []) : undefined;
  }
  return Object.hasOwn(desc, 'value') ? desc.value : undefined;
}

function readOwn(target: object, key: PropertyKey): unknown {
  const desc = Object.getOwnPropertyDescriptor(target, key);
  return desc === undefined ? undefined : getDescriptorValue(target, desc);
}

function isCleanString(v: unknown, maxLen: number): v is string {
  return typeof v === 'string' && v.length > 0 && v.length <= maxLen && !hasControlChar(v);
}

function hasRawUserinfo(urlStr: string): boolean {
  const schemeEnd = urlStr.indexOf('://');
  if (schemeEnd === -1) return true;
  const rest = urlStr.slice(schemeEnd + 3);
  const delim = rest.search(/[/?#]/);
  const authority = delim === -1 ? rest : rest.slice(0, delim);
  return authority.includes('@') || authority.includes('\\');
}

function isValidHttpUrl(v: unknown): boolean {
  if (typeof v !== 'string' || v.length === 0 || v.length > MAX_URL_LENGTH) return false;
  if (hasControlOrSpace(v) || !HTTP_SCHEME_RE.test(v) || hasRawUserinfo(v)) return false;
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    return false;
  }
  return (
    (u.protocol === 'https:' || u.protocol === 'http:') &&
    u.hostname !== '' &&
    u.username === '' &&
    u.password === ''
  );
}

function isValidExplorerHost(v: unknown): boolean {
  if (typeof v !== 'string' || v.length === 0 || v.length > MAX_HOST_LENGTH) return false;
  if (hasControlOrSpace(v) || /[/?#@\\:]/.test(v)) return false;
  const labels = v.split('.');
  if (labels.length < 2) return false;
  for (const label of labels) {
    if (!DNS_LABEL_RE.test(label)) return false;
  }
  const tld = (labels[labels.length - 1] as string).toLowerCase();
  if (NUMERIC_TLD_RE.test(tld) || tld === 'localhost') return false;
  let u: URL;
  try {
    u = new URL(`https://${v}`);
  } catch {
    return false;
  }
  return (
    u.hostname === v.toLowerCase() &&
    u.pathname === '/' &&
    u.search === '' &&
    u.hash === '' &&
    u.username === '' &&
    u.password === '' &&
    u.port === ''
  );
}

/**
 * Checks the repository-wide constants (announcer/deployer checksum, salt shape) and, if an init
 * code hash is supplied, that CREATE2(Arachnid, ERC salt, hash) equals the canonical announcer.
 *
 * @security Pure and offline. A failing result means the constants or the supplied hash are wrong.
 * @param opts Options.
 * @returns Issues (empty when consistent).
 * @throws {TypeError} When `opts` is provided and is not a non-null, non-array object.
 */
export function validateConstants(opts: ManifestCheckOptions = {}): readonly ManifestIssue[] {
  if (!isPlainObject(opts)) throw new TypeError('opts must be an object');
  const issues: ManifestIssue[] = [];
  const bad = (m: string): void => void issues.push({ chainId: null, code: 'BAD_CONSTANT', message: m });
  if (!isChecksumAddress(CANONICAL_ANNOUNCER)) bad('announcer address checksum invalid');
  if (!isChecksumAddress(ARACHNID_DEPLOYER)) bad('deployer address checksum invalid');
  if (!isHexBytes(ERC5564_SALT) || ERC5564_SALT.length !== 66) bad('salt malformed');
  const h = readOwn(opts, 'announcerInitCodeHash');
  if (h !== undefined) {
    if (typeof h !== 'string' || h.length !== 66 || !isHexBytes(h)) {
      issues.push({ chainId: null, code: 'INIT_CODE_HASH_MALFORMED', message: 'init code hash must be 32-byte hex' });
    } else if (computeCreate2Address(ARACHNID_DEPLOYER, ERC5564_SALT, h) !== CANONICAL_ANNOUNCER) {
      issues.push({ chainId: null, code: 'CREATE2_MISMATCH', message: 'CREATE2(Arachnid, ERC salt, hash) != canonical announcer' });
    }
  }
  return issues;
}

/**
 * Validates manifest invariants offline.
 *
 * @security Fail-closed policy: snapshots own property descriptors once to prevent getter/Proxy
 * TOCTOU and `Object.prototype` pollution bypasses. Any `enabled` entry, duplicate id, sparse
 * hole, malformed metadata/URL, or a chain whose bytecode model and CREATE2 flavour disagree
 * (zkSync must be `eravm` + `zksync-custom`, EVM chains must be `evm` + `standard`) is reported.
 * @param entries Manifests.
 * @param opts Options (see {@link validateConstants}).
 * @returns Issues (empty when valid).
 * @throws {TypeError} When `entries` is not an array or `opts` is invalid.
 * @throws {RangeError} When `entries` exceeds the safety cap.
 */
export function validateManifests(entries: readonly ExtraChainEntry[], opts: ManifestCheckOptions = {}): readonly ManifestIssue[] {
  const issues: ManifestIssue[] = [...validateConstants(opts)];
  if (!Array.isArray(entries)) throw new TypeError('entries must be an array');
  const len = entries.length;
  if (len > MAX_MANIFEST_ENTRIES) throw new RangeError('too many manifest entries');
  const seen = new Set<number>();
  for (let i = 0; i < len; i++) {
    const entryDesc = Object.getOwnPropertyDescriptor(entries, i);
    if (entryDesc === undefined) {
      issues.push({ chainId: null, code: 'BAD_CHAIN_ID', message: 'manifest entry must be an object' });
      continue;
    }
    const e = getDescriptorValue(entries, entryDesc);
    if (!isPlainObject(e)) {
      issues.push({ chainId: null, code: 'BAD_CHAIN_ID', message: 'manifest entry must be an object' });
      continue;
    }
    const chainId = readOwn(e, 'chainId');
    const name = readOwn(e, 'name');
    const nativeSymbol = readOwn(e, 'nativeSymbol');
    const nativeDecimals = readOwn(e, 'nativeDecimals');
    const testnet = readOwn(e, 'testnet');
    const enabled = readOwn(e, 'enabled');
    const explorerHost = readOwn(e, 'explorerHost');
    const listSource = readOwn(e, 'listSource');
    const finalityDepth = readOwn(e, 'finalityDepth');
    const getLogsMaxRange = readOwn(e, 'getLogsMaxRange');
    const blockTimeMs = readOwn(e, 'blockTimeMs');
    const evmTarget = readOwn(e, 'evmTarget');
    const bytecodeModel = readOwn(e, 'bytecodeModel');
    const create2 = readOwn(e, 'create2');
    const announcer = readOwn(e, 'announcer');
    const arachnidDeployer = readOwn(e, 'arachnidDeployer');
    const notes = readOwn(e, 'notes');

    const issueChainId = typeof chainId === 'number' && Number.isFinite(chainId) ? (chainId === 0 ? 0 : chainId) : null;
    const add = (code: ManifestIssue['code'], message: string): void => void issues.push({ chainId: issueChainId, code, message });

    if (typeof chainId !== 'number' || !Number.isSafeInteger(chainId) || chainId <= 0) {
      add('BAD_CHAIN_ID', 'chainId must be a positive safe integer');
    } else {
      if (seen.has(chainId)) add('DUPLICATE_CHAIN_ID', 'chainId appears more than once');
      seen.add(chainId);
    }
    // Runtime guard: the type says `false`, data may come from JSON.
    if (enabled !== false) add('ENABLED', 'enabled must be false in this package');
    if (nativeDecimals !== 18) add('BAD_NATIVE_DECIMALS', 'nativeDecimals must be 18');
    const isZkId = typeof chainId === 'number' && ZKSYNC_CHAIN_IDS.has(chainId);
    const zkOk =
      (bytecodeModel === 'eravm' && create2 === 'zksync-custom') ||
      (!isZkId && bytecodeModel === 'evm' && create2 === 'standard');
    if (!zkOk) add('ZKSYNC_MISCLASSIFIED', 'bytecodeModel and create2 flavour disagree');
    for (const [k, v] of [
      ['finalityDepth', finalityDepth],
      ['getLogsMaxRange', getLogsMaxRange],
      ['blockTimeMs', blockTimeMs],
    ] as const) {
      if (v !== null && (typeof v !== 'number' || !Number.isSafeInteger(v) || v <= 0)) {
        add('BAD_NUMBER', `${k} must be null or a positive integer`);
      }
    }
    if (typeof evmTarget !== 'string' || !EVM_TARGETS.has(evmTarget)) add('BAD_CONSTANT', 'evmTarget is invalid');
    if (announcer !== 'unverified') add('BAD_CONSTANT', 'announcer must be unverified');
    if (arachnidDeployer !== 'unverified') add('BAD_CONSTANT', 'arachnidDeployer must be unverified');
    if (typeof testnet !== 'boolean') add('BAD_CONSTANT', 'testnet must be a boolean');
    if (!isCleanString(name, 256)) add('BAD_CONSTANT', 'name must be a non-empty string without control characters');
    if (!isCleanString(nativeSymbol, 32)) add('BAD_CONSTANT', 'nativeSymbol must be a non-empty string without control characters');
    if (explorerHost !== null && !isValidExplorerHost(explorerHost)) add('BAD_CONSTANT', 'explorerHost must be null or a valid host');
    if (!isPlainObject(listSource)) {
      add('BAD_CONSTANT', 'listSource must be an object');
    } else {
      const lsUrl = readOwn(listSource, 'url');
      const lsRetrieved = readOwn(listSource, 'retrieved');
      const lsSha256 = readOwn(listSource, 'sha256');
      const lsStatus = readOwn(listSource, 'status');
      if (!isValidHttpUrl(lsUrl)) add('BAD_CONSTANT', 'listSource.url must be a valid http(s) URL without credentials or control characters');
      if (!isCleanString(lsRetrieved, 64)) add('BAD_CONSTANT', 'listSource.retrieved must be a non-empty string without control characters');
      if (lsSha256 !== null && (typeof lsSha256 !== 'string' || (lsSha256.length !== 64 && lsSha256.length !== 66) || !SHA256_RE.test(lsSha256))) {
        add('BAD_CONSTANT', 'listSource.sha256 must be null or a 32-byte hex digest');
      }
      if (lsStatus !== null && (typeof lsStatus !== 'string' || !LIST_STATUSES.has(lsStatus))) {
        add('BAD_CONSTANT', 'listSource.status is invalid');
      }
    }
    if (!Array.isArray(notes) || notes.length > MAX_NOTES) {
      add('BAD_CONSTANT', 'notes must be an array of strings');
    } else {
      const notesLen = notes.length;
      for (let j = 0; j < notesLen; j++) {
        const noteDesc = Object.getOwnPropertyDescriptor(notes, j);
        const note = noteDesc === undefined ? undefined : getDescriptorValue(notes, noteDesc);
        if (typeof note !== 'string' || note.length > MAX_NOTE_LENGTH || hasControlChar(note)) {
          add('BAD_CONSTANT', 'notes entries must be strings without control characters');
          break;
        }
      }
    }
  }
  return issues;
}
