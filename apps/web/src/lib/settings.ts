import { validateRpcUrl } from '@ghostpay/chain-adapters';
import { isValidV3OnionHost, validateOnionUrl } from '@ghostpay/net-transport/browser';
import { validateSettingsDelayRange } from '@ghostpay/qr-exchange';
import { UserFacingError } from './errors';

export const INVOICE_LINK_CLIPBOARD_DELAYS_SEC = [30, 60] as const;
type InvoiceLinkClipboardDelay = 0 | (typeof INVOICE_LINK_CLIPBOARD_DELAYS_SEC)[number];

export function invoiceLinkClipboardDelay(value: unknown): InvoiceLinkClipboardDelay {
  return INVOICE_LINK_CLIPBOARD_DELAYS_SEC.find((seconds) => seconds === value) ?? 0;
}

/** Non-secret preferences. RPC URLs are stored in plain text in this browser; the Settings page says so. */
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

/** Validates a user-entered RPC URL (https/wss, or canonical v3 `http://*.onion` on an onion origin). Returns the normalized URL. */
export function checkRpcUrl(raw: string, opts?: OnionUrlValidationOptions): string {
  const allowOnionHttp = opts?.allowOnionHttp ?? isOnionPageOrigin();
  try {
    return validateRpcUrl(raw.trim(), allowOnionHttp ? { allowOnionHttp: true } : {});
  } catch {
    throw new UserFacingError({ key: 'error.settings.rPCURLRejectedUseHttpsOrWssWithNoUsername' });
  }
}

/** Validates a relayer base URL (https, or canonical v3 `http://*.onion` on an onion origin; no credentials, query or fragment). */
export function checkRelayerUrl(raw: string, opts?: OnionUrlValidationOptions): string {
  const trimmed = raw.trim();
  if (trimmed === '') return '';
  let u: URL;
  try {
    u = new URL(trimmed);
  } catch {
    throw new UserFacingError({ key: 'error.settings.relayerURLIsNotAValidURL' });
  }
  if (u.username !== '' || u.password !== '' || u.search !== '' || u.hash !== '') {
    throw new UserFacingError({ key: 'error.settings.relayerURLMustBeHttpsWithNoCredentialsQueryOr' });
  }
  const allowOnionHttp = opts?.allowOnionHttp ?? isOnionPageOrigin();
  const bareHost = u.hostname.toLowerCase().replace(/\.+$/, '');
  if (bareHost.endsWith('.onion')) {
    try {
      validateOnionUrl(trimmed, { allowHttp: allowOnionHttp });
    } catch {
      throw new UserFacingError({ key: 'error.settings.relayerURLMustBeHttpsWithNoCredentialsQueryOr' });
    }
  } else if (u.protocol !== 'https:') {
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

function sanitizeRpcMap(raw: unknown, opts?: OnionUrlValidationOptions): Record<string, string> {
  const out: Record<string, string> = {};
  if (typeof raw === 'object' && raw !== null && !Array.isArray(raw)) {
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      if (!/^[1-9][0-9]{0,15}$/.test(k) || typeof v !== 'string') continue;
      try {
        out[k] = checkRpcUrl(v, opts);
      } catch {
        /* drop invalid entry */
      }
    }
  }
  return out;
}

/** Coerces untrusted stored JSON to a valid `Settings`; anything unexpected falls back to defaults field by field. */
export function sanitizeSettings(raw: unknown, opts?: OnionUrlValidationOptions): Settings {
  const o = typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const rpcUrls = sanitizeRpcMap(o['rpcUrls'], opts);
  const rpcUrlsSecondary = sanitizeRpcMap(o['rpcUrlsSecondary'] ?? o['secondaryRpcUrls'], opts);
  let relayerUrl = '';
  if (typeof o['relayerUrl'] === 'string') {
    try {
      relayerUrl = checkRelayerUrl(o['relayerUrl'], opts);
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
    ? (o['pinnedSigners'] as unknown[]).filter((p): p is string => typeof p === 'string' && /^(?:02|03)[0-9a-f]{64}$/.test(p)).slice(0, 50)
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

/** Storage-failure-tolerant load. */
export function loadSettings(storage: Pick<Storage, 'getItem'> | undefined = safeLocalStorage()): Settings {
  try {
    const text = storage?.getItem(SETTINGS_KEY);
    return text === null || text === undefined ? DEFAULT_SETTINGS : sanitizeSettings(JSON.parse(text));
  } catch {
    return DEFAULT_SETTINGS;
  }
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

/** Saves only validated non-secret preferences. Returns false when storage is unavailable. */
export function saveSettings(s: Settings, storage: Pick<Storage, 'setItem'> | undefined = safeLocalStorage()): boolean {
  try {
    if (storage === undefined) return false;
    // Structural typing permits callers to carry extra fields. Never persist those fields or their
    // toJSON hooks: this storage boundary is deliberately separate from encrypted key backups.
    storage.setItem(SETTINGS_KEY, JSON.stringify(sanitizeSettings(s)));
    return true;
  } catch {
    return false;
  }
}

function safeLocalStorage(): Storage | undefined {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
}

// i18n-use: error.settings.rPCURLRejectedUseHttpsOrWssWithNoUsername error.settings.relayerURLIsNotAValidURL error.settings.relayerURLMustBeHttpsWithNoCredentialsQueryOr error.settings.delayRangeMustBeWholeSecondsMinimumAtMostMaximum
