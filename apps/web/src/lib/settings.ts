import { validateRpcUrl } from '@ghostpay/chain-adapters';
import { isValidV3OnionHost } from '@ghostpay/net-transport/browser';
import { MAX_DEVICE_SETTINGS_PINNED_SIGNERS, validateSettingsDelayRange } from '@ghostpay/qr-exchange';
import { UserFacingError } from './errors';

export const INVOICE_LINK_CLIPBOARD_DELAYS_SEC = [30, 60] as const;
type InvoiceLinkClipboardDelay = 0 | (typeof INVOICE_LINK_CLIPBOARD_DELAYS_SEC)[number];

export function invoiceLinkClipboardDelay(value: unknown): InvoiceLinkClipboardDelay {
  return INVOICE_LINK_CLIPBOARD_DELAYS_SEC.find((seconds) => seconds === value) ?? 0;
}

/** Non-secret preferences. RPC URLs are stored in plain text in this browser (unless marked session-only); the Settings page says so. */
export interface Settings {
  readonly rpcUrls: Readonly<Record<string, string>>;
  /** Optional independent second provider per chain; its answers are compared with the primary at every scan checkpoint. */
  readonly rpcUrlsSecondary: Readonly<Record<string, string>>;
  readonly relayerUrl: string;
  readonly delayMinSec: number;
  readonly delayMaxSec: number;
  readonly lockTimeoutMin: number;
  readonly theme: 'system' | 'light' | 'dark';
  readonly autoClearFragment: boolean;
  readonly invoiceLinkClipboardDelaySec: InvoiceLinkClipboardDelay;
  readonly pinnedSigners: readonly string[];
}

export const DEFAULT_SETTINGS: Settings = Object.freeze({
  rpcUrls: Object.freeze({}),
  rpcUrlsSecondary: Object.freeze({}),
  relayerUrl: '',
  delayMinSec: 120,
  delayMaxSec: 900,
  lockTimeoutMin: 15,
  theme: 'dark',
  autoClearFragment: true,
  invoiceLinkClipboardDelaySec: 0,
  pinnedSigners: Object.freeze([]),
});

export const SETTINGS_KEY = 'ghostpay.settings.v1';

/** Options for validating URLs when the web client is served from a Tor v3 `.onion` mirror. */
export interface OnionUrlValidationOptions {
  /** Permit canonical v3 `http://<56-base32>.onion` URLs. Defaults to {@link isOnionPageOrigin}. */
  readonly allowOnionHttp?: boolean;
}

/**
 * True when `origin` (defaulting to the current browser page origin) is a canonical Tor v3 `.onion` origin.
 * Never detects Tor Browser on clearnet pages; only recognises onion-hosted mirrors where `http://*.onion`
 * is authenticated end-to-end by the v3 onion public key inside Tor.
 */
export function isOnionPageOrigin(origin?: string): boolean {
  let raw = origin;
  if (raw === undefined) {
    try {
      raw = globalThis.location?.origin;
    } catch {
      return false;
    }
  }
  if (typeof raw !== 'string' || raw === '' || raw === 'null') return false;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
  return isValidV3OnionHost(u.hostname);
}

/**
 * Validates a user-entered RPC URL (https only, or canonical v3 `http://*.onion` when the page itself is served from a
 * v3 `.onion` origin; no credentials, no fragment). Returns the normalized URL.
 */
export function checkRpcUrl(raw: string, opts?: OnionUrlValidationOptions): string {
  const allowOnionHttp = opts?.allowOnionHttp ?? isOnionPageOrigin();
  try {
    return validateRpcUrl(raw.trim(), allowOnionHttp ? { allowOnionHttp: true } : {});
  } catch {
    throw new UserFacingError({ key: 'error.settings.rPCURLRejectedUseHttpsOrWssWithNoUsername' });
  }
}

function canonicalizeRpcUrl(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed === '') return '';
  try {
    const parsed = new URL(trimmed);
    parsed.hash = '';
    return parsed.href;
  } catch {
    return trimmed;
  }
}

/**
 * True when two configured RPC URLs resolve to the same endpoint after canonicalization (trim, lowercase scheme/host
 * including `.onion`, default `:443`/`:80` ports, root trailing slash). Returns false for undefined/empty strings and
 * keeps distinct paths, queries, and non-default ports separate. Never throws on malformed input.
 */
export function sameRpcUrl(a: string | undefined, b: string | undefined): boolean {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ca = canonicalizeRpcUrl(a);
  const cb = canonicalizeRpcUrl(b);
  return ca !== '' && cb !== '' && ca === cb;
}

/**
 * True only when both primary and secondary RPC endpoints are non-empty and canonicalize to distinct URLs (C5-NET-1).
 * Distinct URLs do not prove distinct operators, but identical URLs are guaranteed not to be independent.
 */
export function areIndependentRpcUrls(primary: string | undefined, secondary: string | undefined): boolean {
  if (typeof primary !== 'string' || typeof secondary !== 'string') return false;
  const ca = canonicalizeRpcUrl(primary);
  const cb = canonicalizeRpcUrl(secondary);
  return ca !== '' && cb !== '' && ca !== cb;
}

/** True when a chain's secondary RPC duplicates its primary RPC after URL canonicalization (C5-NET-1). */
export function hasDuplicateSecondaryRpc(settings: Settings, chainId: string): boolean {
  return sameRpcUrl(settings.rpcUrls[chainId], settings.rpcUrlsSecondary[chainId]);
}

// TM4 (salvaged from PR #222 72c4b533 and PR #249 221cfa0d): credential-looking endpoints and session-only retention.
const SECRET_QUERY_NAME = /^(?:key|apikey|api[-_]?key|token|access[-_]?token|auth|authorization|secret|password|passwd|jwt|sig|signature|project[-_]?id)$/i;
const SECRET_PATH_CONTEXT = /^(?:v[0-9]+|key|keys|token|apikey|api[-_]?key|auth|rpc|api)$/i;
const SECRET_PATH_LABEL = /^(?:key|keys|token|access[-_]?token|apikey|api[-_]?key|auth|authorization|secret|password|passwd|jwt)$/i;

function tokenLike(v: string, min: number): boolean {
  return v.length >= min && /^[A-Za-z0-9_+/=-]+$/.test(v) && /[0-9]/.test(v) && /[A-Za-z]/.test(v);
}

/**
 * Heuristic: does this RPC or relayer URL appear to carry a provider key in its path or query (`/v2/<token>`,
 * `?apikey=`, a long hex or base64 segment)? A hit means the key would sit in plain text in this browser and be shown on
 * screen. False negatives are possible; this is a warning aid, not a guarantee, and a miss is never treated as safe.
 */
export function rpcUrlLooksSecret(raw: string): boolean {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    return false;
  }
  for (const [name, value] of u.searchParams) {
    if (value !== '' && (SECRET_QUERY_NAME.test(name) || tokenLike(value, 20))) return true;
  }
  const segments = u.pathname.split('/').filter((x) => x !== '').map((segment) => {
    try { return decodeURIComponent(segment); } catch { return segment; }
  });
  return segments.some((seg, i) => {
    if (/^(?:0x)?[0-9a-f]{32,}$/i.test(seg)) return true;
    if (tokenLike(seg, 24)) return true;
    const prev = i > 0 ? segments[i - 1] : undefined;
    return prev !== undefined && (SECRET_PATH_LABEL.test(prev) || (SECRET_PATH_CONTEXT.test(prev) && tokenLike(seg, 12)));
  });
}

/**
 * Endpoints the user chose to keep for this page session only. Module memory, never written to storage: `saveSettings`
 * omits an entry whose slot, chain and normalized URL match, and settings exports omit it too. Reloading drops them.
 */
export type RpcSlot = 'primary' | 'secondary';
const sessionOnly = new Map<string, string>();
const sessionKey = (slot: RpcSlot, chainId: string): string => `${slot}:${chainId}`;

/** Marks (url) or unmarks (undefined or empty) the slot/chain endpoint as session-only. Throws on an invalid URL. */
export function setRpcSessionOnly(slot: RpcSlot, chainId: string, url: string | undefined): void {
  if (url === undefined || url.trim() === '') sessionOnly.delete(sessionKey(slot, chainId));
  else sessionOnly.set(sessionKey(slot, chainId), checkRpcUrl(url));
}

/** True when `url` (normalized) is the endpoint marked session-only for this slot and chain. */
export function isRpcSessionOnly(slot: RpcSlot, chainId: string, url: string): boolean {
  const saved = sessionOnly.get(sessionKey(slot, chainId));
  if (saved === undefined) return false;
  try { return saved === checkRpcUrl(url); } catch { return false; }
}

export function clearRpcSessionOnly(): void {
  sessionOnly.clear();
}

/**
 * This tab saved `saved` (a form save or an imported settings code): it is authoritative for this tab, so every
 * session-only entry whose slot and chain now hold a different endpoint, or none, is dropped. A mark can then never name
 * an endpoint the settings no longer use and later come back over another tab's save.
 */
export function retainSessionOnlyFor(saved: Settings): void {
  for (const [key, url] of [...sessionOnly]) {
    const [slot, chainId] = key.split(':') as [RpcSlot, string];
    const current = (slot === 'primary' ? saved.rpcUrls : saved.rpcUrlsSecondary)[chainId];
    let same: boolean;
    try { same = current !== undefined && current !== '' && sameRpcUrl(checkRpcUrl(current), url); } catch { same = false; }
    if (!same) sessionOnly.delete(key);
  }
}

/**
 * Another tab saved a different endpoint for a chain this tab keeps session-only: that tab's choice wins (see
 * {@link withSessionOnlyRpc}) and this tab's entry is dropped, so it cannot come back if that endpoint is removed later.
 */
export function pruneSessionOnlyAgainst(stored: Settings): void {
  for (const [key, url] of [...sessionOnly]) {
    const [slot, chainId] = key.split(':') as [RpcSlot, string];
    const other = (slot === 'primary' ? stored.rpcUrls : stored.rpcUrlsSecondary)[chainId];
    if (other !== undefined && other !== '' && !sameRpcUrl(other, url)) sessionOnly.delete(key);
  }
}

/**
 * `s` plus this tab's session-only endpoints for chains `s` has no endpoint for. Saved settings never hold them, so
 * anything that compares "the saved route" (Scan, Sweep, another tab's save) must look at this effective view or it
 * would not see the endpoint this tab actually uses. A stored endpoint for the same chain (another tab's choice) wins.
 */
export function withSessionOnlyRpc(s: Settings): Settings {
  if (sessionOnly.size === 0) return s;
  const rpcUrls: Record<string, string> = { ...s.rpcUrls };
  const rpcUrlsSecondary: Record<string, string> = { ...s.rpcUrlsSecondary };
  for (const [key, url] of sessionOnly) {
    const [slot, chainId] = key.split(':') as [RpcSlot, string];
    const map = slot === 'primary' ? rpcUrls : rpcUrlsSecondary;
    if (map[chainId] === undefined || map[chainId] === '') map[chainId] = url;
  }
  return { ...s, rpcUrls, rpcUrlsSecondary };
}

/** Saved settings as this tab uses them: storage plus this tab's session-only endpoints. */
export function loadEffectiveSettings(storage?: Pick<Storage, 'getItem'>): Settings {
  return withSessionOnlyRpc(loadSettings(storage));
}

/** Validates a relayer base URL (https only, no credentials, no query or fragment). */
export function checkRelayerUrl(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed === '') return '';
  let u: URL;
  try {
    u = new URL(trimmed);
  } catch {
    throw new UserFacingError({ key: 'error.settings.relayerURLIsNotAValidURL' });
  }
  if (u.protocol !== 'https:' || u.username !== '' || u.password !== '' || u.search !== '' || u.hash !== '') {
    throw new UserFacingError({ key: 'error.settings.relayerURLMustBeHttpsWithNoCredentialsQueryOr' });
  }
  return u.origin + u.pathname.replace(/\/+$/, '');
}

/** Delay bounds must be whole seconds, 0 <= min <= max <= 24 h. */
export function checkDelayRange(minSec: number, maxSec: number): void {
  try { validateSettingsDelayRange(minSec, maxSec); }
  catch {
    throw new UserFacingError({ key: 'error.settings.delayRangeMustBeWholeSecondsMinimumAtMostMaximum' });
  }
}

// A rejected secondary must survive another save without retaining unsafe text or naming an origin.
// Browsers already store this exact text, so it also stands for rejected values that are not WebSocket URLs.
const REJECTED_SECOND_RPC = 'rejected-websocket-second-rpc';

function storedSocketSecondary(raw: string): string | undefined {
  const value = raw.trim();
  if (value === REJECTED_SECOND_RPC) return value;
  // Recognize the scheme even if controls split it. Never show the repaired spelling as a choice.
  const stripped = raw.replace(/[\p{Cc}\p{Bidi_Control}]/gu, '');
  if (!/^wss?:/i.test(stripped.trim())) return undefined;
  // URL can turn a path into a host and report an empty fragment as no hash.
  if (stripped !== raw || !/^wss?:\/\/[^/\\?#]/i.test(value) || value.includes('#')) return REJECTED_SECOND_RPC;
  try {
    const u = new URL(value);
    return !u.hostname || u.username || u.password ? REJECTED_SECOND_RPC : value;
  } catch {
    return REJECTED_SECOND_RPC;
  }
}

/**
 * Keep formerly valid choices blocked until the user repairs or removes them. Dropping one can
 * substitute a session-only provider or silently disable the second provider's cross-check.
 * This never authorizes a connection. Both opening and editing the route still validate it.
 */
function keepBlockedI2pRpc(v: string): boolean {
  try {
    const u = new URL(v.trim());
    if (u.protocol !== 'https:' || u.username || u.password || u.hash) return false;
    const host = u.hostname.replace(/\.+$/, '');
    return host === 'i2p' || host.endsWith('.i2p');
  } catch {
    return false;
  }
}

/** The inert value retained on load for a rejected endpoint, if any. */
export function storedRpcBlocker(value: string, secondary: boolean): string | undefined {
  const socket = secondary ? storedSocketSecondary(value) : undefined;
  return socket ?? (keepBlockedI2pRpc(value) ? value.trim() : undefined);
}

/**
 * A second RPC that was refused for its host, credentials or fragment, or that cannot be read as a URL, is still a
 * second provider the user asked for. Dropping it would leave one provider, or a session-only one, without a word.
 * Only the marker is kept, because the text may hold a password or key. A plain URL of another scheme is dropped.
 */
function refusedSecondary(raw: string): string | undefined {
  const value = raw.trim();
  if (value === '') return undefined;
  try {
    const u = new URL(value);
    return u.protocol === 'https:' || u.username || u.password || u.hash ? REJECTED_SECOND_RPC : undefined;
  } catch {
    return REJECTED_SECOND_RPC;
  }
}

function sanitizeRpcMap(raw: unknown, secondary: boolean, opts?: OnionUrlValidationOptions): Record<string, string> {
  const out: Record<string, string> = {};
  if (typeof raw === 'object' && raw !== null && !Array.isArray(raw)) {
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      if (!/^[1-9][0-9]{0,15}$/.test(k) || typeof v !== 'string') continue;
      try {
        out[k] = checkRpcUrl(v, opts);
      } catch {
        const blocker = storedRpcBlocker(v, secondary) ?? (secondary ? refusedSecondary(v) : undefined);
        if (blocker !== undefined) out[k] = blocker;
      }
    }
  }
  return out;
}

/** Coerces untrusted stored JSON to a valid `Settings`; anything unexpected falls back to defaults field by field. */
export function sanitizeSettings(raw: unknown, opts?: OnionUrlValidationOptions): Settings {
  const o = typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const rpcUrls = sanitizeRpcMap(o['rpcUrls'], false, opts);
  const rpcUrlsSecondary = sanitizeRpcMap(o['rpcUrlsSecondary'] ?? o['secondaryRpcUrls'], true, opts);
  let relayerUrl = '';
  if (typeof o['relayerUrl'] === 'string') {
    try {
      relayerUrl = checkRelayerUrl(o['relayerUrl']);
    } catch {
      relayerUrl = '';
    }
  }
  let delayMinSec: number = DEFAULT_SETTINGS.delayMinSec;
  let delayMaxSec: number = DEFAULT_SETTINGS.delayMaxSec;
  try {
    const a = o['delayMinSec'];
    const b = o['delayMaxSec'];
    if (typeof a === 'number' && typeof b === 'number') {
      checkDelayRange(a, b);
      delayMinSec = a;
      delayMaxSec = b;
    }
  } catch {
    /* keep defaults */
  }
  const lock = o['lockTimeoutMin'];
  const lockTimeoutMin = typeof lock === 'number' && Number.isInteger(lock) && lock >= 1 && lock <= 240 ? lock : DEFAULT_SETTINGS.lockTimeoutMin;
  const t = o['theme'];
  const theme = t === 'light' || t === 'dark' || t === 'system' ? t : DEFAULT_SETTINGS.theme;
  const pins = Array.isArray(o['pinnedSigners'])
    ? (o['pinnedSigners'] as unknown[]).filter((p): p is string => typeof p === 'string' && /^(?:02|03)[0-9a-f]{64}$/.test(p)).slice(0, MAX_DEVICE_SETTINGS_PINNED_SIGNERS)
    : [];
  return {
    rpcUrls,
    rpcUrlsSecondary,
    relayerUrl,
    delayMinSec,
    delayMaxSec,
    lockTimeoutMin,
    theme,
    autoClearFragment: typeof o['autoClearFragment'] === 'boolean' ? o['autoClearFragment'] : true,
    invoiceLinkClipboardDelaySec: invoiceLinkClipboardDelay(o['invoiceLinkClipboardDelaySec']),
    pinnedSigners: pins,
  };
}

/** Parse one storage snapshot so the accepted preferences and their version describe the same read. */
export function settingsFromText(text: string | null | undefined): Settings {
  try {
    return text == null ? DEFAULT_SETTINGS : sanitizeSettings(JSON.parse(text));
  } catch {
    return DEFAULT_SETTINGS;
  }
}

/** Storage-failure-tolerant load. */
export function loadSettings(storage: Pick<Storage, 'getItem'> | undefined = safeLocalStorage()): Settings {
  return settingsFromText(storedSettingsText(storage));
}

/** The stored preference text as it is now: `null` when nothing is saved, `undefined` when storage cannot be read. */
export function storedSettingsText(storage: Pick<Storage, 'getItem'> | undefined = safeLocalStorage()): string | null | undefined {
  try {
    return storage?.getItem(SETTINGS_KEY);
  } catch {
    return undefined;
  }
}

/**
 * `next`, keeping the identity of every value that `current` already holds, so that only what changed invalidates work
 * bound to it (an RPC client, a reviewed invoice). Returns `current` itself when nothing differs.
 */
export function mergeSettings(current: Settings, next: Settings): Settings {
  const out: Record<string, unknown> = { ...next };
  let changed = false;
  for (const key of Object.keys(next) as (keyof Settings)[]) {
    if (JSON.stringify(current[key]) === JSON.stringify(next[key])) out[key] = current[key];
    else changed = true;
  }
  return changed ? (out as unknown as Settings) : current;
}

type SettingsStorage = Pick<Storage, 'getItem' | 'setItem'>;

type SettingsWrite = { readonly status: 'saved'; readonly text: string } | { readonly status: 'refused' | 'indeterminate' };

/** Only a rejected write or an unchanged, readable baseline permits a tab-only override. */
export function writeSettings(s: Settings, previous: string | null | undefined, storage: SettingsStorage | undefined = safeLocalStorage()): SettingsWrite {
  try {
    // Read old snapshots defensively, but never report a truncated signer list as a successful save.
    if (storage === undefined || s.pinnedSigners.length > MAX_DEVICE_SETTINGS_PINNED_SIGNERS) return { status: 'refused' };
    // Structural typing permits callers to carry extra fields. Never persist those fields or their
    // toJSON hooks: this storage boundary is deliberately separate from encrypted key backups.
    const clean = sanitizeSettings(s);
    // TM4: a session-only endpoint never reaches storage; every other endpoint is saved as before.
    const strip = (slot: RpcSlot, map: Readonly<Record<string, string>>): Record<string, string> =>
      Object.fromEntries(Object.entries(map).filter(([k, v]) => !isRpcSessionOnly(slot, k, v)));
    const text = JSON.stringify({ ...clean, rpcUrls: strip('primary', clean.rpcUrls), rpcUrlsSecondary: strip('secondary', clean.rpcUrlsSecondary) });
    storage.setItem(SETTINGS_KEY, text);
    const actual = storedSettingsText(storage);
    if (actual === text) return { status: 'saved', text };
    return { status: actual !== undefined && actual === previous ? 'refused' : 'indeterminate' };
  } catch {
    return { status: 'refused' };
  }
}

/** Return the exact persisted version for this tab's change checks, or undefined if the write could not be verified. */
export function saveSettingsAndReadBack(s: Settings, storage?: SettingsStorage): string | undefined {
  const result = writeSettings(s, undefined, storage);
  return result.status === 'saved' ? result.text : undefined;
}

/** A silent refusal, a competing write or an unreadable result is not a confirmed save. */
export function saveSettings(s: Settings, storage?: SettingsStorage): boolean {
  return saveSettingsAndReadBack(s, storage) !== undefined;
}

function safeLocalStorage(): Storage | undefined {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
}

// i18n-use: error.settings.rPCURLRejectedUseHttpsOrWssWithNoUsername error.settings.relayerURLIsNotAValidURL error.settings.relayerURLMustBeHttpsWithNoCredentialsQueryOr error.settings.delayRangeMustBeWholeSecondsMinimumAtMostMaximum
