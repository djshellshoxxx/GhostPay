/**
 * Local browser capability probes for restricted browsers (Tor Browser Standard, Safer and Safest, private windows,
 * hardened Firefox). Portable core: no DOM types, no React and no app imports; every browser global is injected.
 *
 * Privacy contract: probe results are consumed in this tab only. Nothing here is transmitted, stored or logged, and a
 * result carries only a capability id, a status and a code from a closed list, never a value, error message or any
 * browser-identifying detail. Probes never read the user agent, platform, screen, fonts, hardware or network state.
 */
export const CAPABILITY_IDS = [
  'secureContext',
  'webCrypto',
  'indexedDb',
  'localStorage',
  'sessionStorage',
  'storageEstimate',
  'worker',
  'blobDownload',
  'clipboardWrite',
  'clipboardRead',
  'canvasReadback',
  'camera',
  'webAssembly',
] as const;
export type CapabilityId = (typeof CAPABILITY_IDS)[number];

/**
 * available: works as GhostPay needs it. degraded: present but not fully trustworthy or usable. unavailable: absent,
 * refused or not answering. A capability is never reported available on a failed or untested path.
 */
export type CapabilityStatus = 'available' | 'unavailable' | 'degraded';

/** Closed reason list. `presence-only` means the API exists but was not exercised because using it prompts or has side effects. */
export const REASON_CODES = [
  'ok',
  'presence-only',
  'absent',
  'insecure-context',
  'access-denied',
  'quota-exceeded',
  'timeout',
  'mismatch',
  'cleanup-failed',
  'no-randomness',
  'readback-blank',
  'readback-altered',
  'partial',
  'threw',
] as const;
export type ReasonCode = (typeof REASON_CODES)[number];

export interface CapabilityResult {
  readonly id: CapabilityId;
  readonly status: CapabilityStatus;
  readonly reason: ReasonCode;
}

/** Any object exposing the browser globals under test (`window`, `globalThis`, or a restricted fake). Read defensively. */
export type CapabilityGlobals = object;

export interface ProbeOptions {
  /** Probes to run, in any order; the report is always in {@link CAPABILITY_IDS} order. Defaults to {@link PASSIVE_PROBES}. */
  readonly include?: readonly CapabilityId[];
  /** Upper bound for each asynchronous capability (digest, IndexedDB phase). Defaults to 5000 ms. */
  readonly timeoutMs?: number;
}
