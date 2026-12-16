/**
 * PARKED: nothing mounts this module. No view, component, service or entry point imports it and no production code
 * calls `runCapabilityProbes`, so none of its code or reason strings is in the built app (a search of the built assets
 * for `presence-only` and `readback-blank` finds nothing) and it has no runtime effect today. The checks that run in the
 * app are in `lib/browserChecks.ts`. This module stays, with its tests, as a tested building block. Its logic partly
 * overlaps `browserChecks.ts`, so the two can drift until one of them uses the other.
 *
 * If a consumer mounts it, the constraint is: only on an action the person starts (for example a "check this browser"
 * button), never at startup, on resume or on a timer. The passive set (`PASSIVE_PROBES`) never prompts. The canvas probe
 * (`INTERACTIVE_PROBES`) draws and reads back a canvas, which can prompt or return altered pixels in Tor Browser, so it
 * must be requested only after an explicit choice, and its result stays in this tab. Whether to mount it is an owner
 * decision (W5 review finding F-W1-02).
 */
import { PROBES } from './probes';
import { CAPABILITY_IDS, type CapabilityGlobals, type CapabilityId, type CapabilityResult, type ProbeOptions } from './types';

export { CAPABILITY_IDS, REASON_CODES } from './types';
export type { CapabilityGlobals, CapabilityId, CapabilityResult, CapabilityStatus, ProbeOptions, ReasonCode } from './types';

/**
 * Probes that need no user gesture and never prompt. canvasReadback is interactive: in Tor Browser a canvas data read can
 * trigger a permission prompt or return blank or altered pixels, so it is requested explicitly, never at startup.
 */
export const INTERACTIVE_PROBES: readonly CapabilityId[] = ['canvasReadback'];
export const PASSIVE_PROBES: readonly CapabilityId[] = CAPABILITY_IDS.filter((id) => !INTERACTIVE_PROBES.includes(id));

const DEFAULT_TIMEOUT_MS = 5_000;
const MAX_TIMEOUT_MS = 60_000;

function timeoutFrom(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.min(value, MAX_TIMEOUT_MS) : DEFAULT_TIMEOUT_MS;
}

/** Options come from callers and are untrusted: anything unusable falls back to the passive default rather than throwing. */
function requested(options: unknown): { readonly ids: ReadonlySet<CapabilityId>; readonly timeoutMs: number } {
  try {
    const include = typeof options === 'object' && options !== null ? (options as { include?: unknown }).include : undefined;
    const timeout = typeof options === 'object' && options !== null ? (options as { timeoutMs?: unknown }).timeoutMs : undefined;
    return { ids: new Set<CapabilityId>(Array.isArray(include) ? (include as CapabilityId[]) : PASSIVE_PROBES), timeoutMs: timeoutFrom(timeout) };
  } catch {
    return { ids: new Set<CapabilityId>(PASSIVE_PROBES), timeoutMs: DEFAULT_TIMEOUT_MS };
  }
}

async function runOne(id: CapabilityId, g: CapabilityGlobals, timeoutMs: number): Promise<CapabilityResult> {
  try {
    return await PROBES[id]({ g, timeoutMs });
  } catch {
    // Probes already contain their failures; this is the backstop that makes "never throws" unconditional.
    return { id, status: 'unavailable', reason: 'threw' };
  }
}

/**
 * Runs the requested capability probes against `g` (default: this page's globals) and returns one result per capability,
 * in {@link CAPABILITY_IDS} order. Never rejects. Results stay in this tab: nothing is sent, stored or logged.
 */
export async function runCapabilityProbes(g: CapabilityGlobals = globalThis, options: ProbeOptions = {}): Promise<readonly CapabilityResult[]> {
  const { ids: wanted, timeoutMs } = requested(options);
  const ids = CAPABILITY_IDS.filter((id) => wanted.has(id));
  return Promise.all(ids.map((id) => runOne(id, g, timeoutMs)));
}

/** The result for one capability, or undefined when it was not probed. */
export function findCapability(report: readonly CapabilityResult[], id: CapabilityId): CapabilityResult | undefined {
  return report.find((result) => result.id === id);
}
