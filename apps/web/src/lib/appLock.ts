/**
 * App-wide lock signal. The tag vault and the EVM session are locked directly by the app; views that hold keys of
 * their own (the Bitcoin, Solana and TRON views) subscribe here and run their own lock: wipe the keys and scan
 * secrets, hide any backup and drop results that are still in flight. The backup component subscribes too, so that a
 * backup copied to the clipboard is emptied also after the view that showed it was left.
 */
export type AppLockReason = 'idle' | 'manual';

type Listener = (reason: AppLockReason) => void;

const listeners = new Set<Listener>();
/** A listener that locks again from inside a broadcast nests this deep at most; every outer broadcast still completes. */
const MAX_LOCK_DEPTH = 8;
/** Listeners subscribed while a broadcast runs are locked in later rounds; a chain of them is cut off after this many. */
const MAX_BROADCAST_ROUNDS = 8;
/**
 * What an unknown reason becomes. Subscribers are called without the reason (AppShell keeps it in its own state), so the
 * fallback only decides how the lock is announced; 'manual' is the explicit-lock wording, not the idle-timeout one.
 */
const FALLBACK_LOCK_REASON: AppLockReason = 'manual';
let activeLockDepth = 0;
let pendingLockReason: AppLockReason | undefined;
let broadcastingLock = false;

/** Marks `reason` as the active app-lock transition while `fn` revokes session authority and notifies listeners. */
export function runWithAppLockReason<T>(reason: AppLockReason, fn: () => T): T {
  const effective: AppLockReason = reason === 'idle' || reason === 'manual' ? reason : FALLBACK_LOCK_REASON;
  const previous = pendingLockReason;
  pendingLockReason = effective;
  try {
    return fn();
  } finally {
    pendingLockReason = previous;
  }
}

/** Reason for the app lock currently in progress (including synchronous `suspendSession` notifications), if any. */
export function getPendingAppLockReason(): AppLockReason | undefined {
  return pendingLockReason;
}

/** True while `notifyAppLock` is invoking lock listeners (as opposed to the preceding `suspendSession` call). */
export function isAppLockBroadcasting(): boolean {
  return broadcastingLock;
}

/** Runs `listener` on every app lock until the returned function is called. */
export function subscribeAppLock(listener: Listener): () => void {
  if (typeof listener !== 'function') throw new TypeError('App lock listener must be a function');
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Locks every subscribed view. This is the fail-closed lock path, so it never throws: an unknown reason locks with
 * {@link FALLBACK_LOCK_REASON} instead of leaving views unlocked, and a listener that throws does not keep the others
 * unlocked. A listener unsubscribed earlier in the same broadcast is skipped, a listener subscribed during it (a
 * synchronous effect re-run that swaps the old subscription for a new one) is locked in a following round, and a
 * re-entrant call is bounded instead of growing the stack.
 */
export function notifyAppLock(reason: AppLockReason): void {
  const effective: AppLockReason = reason === 'idle' || reason === 'manual' ? reason : FALLBACK_LOCK_REASON;
  if (activeLockDepth >= MAX_LOCK_DEPTH) return;
  activeLockDepth += 1;
  const prevBroadcasting = broadcastingLock;
  broadcastingLock = true;
  try {
    runWithAppLockReason(effective, () => {
      const locked = new Set<Listener>();
      for (let round = 0; round < MAX_BROADCAST_ROUNDS; round += 1) {
        const pending = [...listeners].filter((listener) => !locked.has(listener));
        if (pending.length === 0) break;
        for (const listener of pending) {
          if (!listeners.has(listener)) continue;
          locked.add(listener);
          try {
            listener(effective);
          } catch {
            // Best effort per view; the remaining views still lock.
          }
        }
      }
    });
  } finally {
    broadcastingLock = prevBroadcasting;
    activeLockDepth -= 1;
  }
}

/* ------------------------------------------------------------------ deliberate lock, every tab (#286 item 3) */

/** Same-origin channel for a deliberate lock. Messages carry a random nonce only: no key, address or state. */
export const APP_LOCK_CHANNEL = 'ghostpay.app-lock.v1';
/** The latest deliberate lock's nonce. A tab that was frozen or cached when it changed compares it on return. */
export const APP_LOCK_SIGNAL_KEY = 'ghostpay.app-lock.signal.v1';
const MESSAGE_TYPE = 'ghostpay-app-lock';
const MAX_SIGNAL_LENGTH = 64;
/** Enough to dedupe interleaved deliveries of concurrent requests; older nonces are never stored again. */
const SEEN_LIMIT = 32;

/** `local`: this tab's own Lock control. `remote`: another GhostPay tab of this browser profile. */
export type AppLockOrigin = 'local' | 'remote';
type RequestHandler = (origin: AppLockOrigin) => void;

const requestHandlers = new Set<RequestHandler>();
let attached: { readonly channel: BroadcastChannel | undefined; readonly detach: () => void } | undefined;
/** Nonces this tab has sent, acted on, or found stored when it started listening; oldest first. */
const seenSignals: string[] = [];
function markSeen(signal: string | null): void {
  if (signal === null || seenSignals.includes(signal)) return;
  seenSignals.push(signal);
  if (seenSignals.length > SEEN_LIMIT) seenSignals.shift();
}

function localStore(): Storage | undefined {
  try { return typeof window === 'undefined' ? undefined : window.localStorage; } catch { return undefined; }
}
function readSignal(): string | null {
  try { return localStore()?.getItem(APP_LOCK_SIGNAL_KEY) ?? null; } catch { return null; }
}
function newSignal(): string {
  const bytes = new Uint8Array(16);
  // getRandomValues, unlike randomUUID, also works outside a secure context.
  crypto.getRandomValues(bytes);
  return [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}
function runHandlers(origin: AppLockOrigin): void {
  for (const handler of [...requestHandlers]) {
    try { handler(origin); } catch { /* One failing handler cannot keep the others unlocked. */ }
  }
}
/** Acts on a nonce once, however many of channel, storage event and return check deliver it. */
function receive(signal: unknown): void {
  if (typeof signal !== 'string' || signal.length === 0 || signal.length > MAX_SIGNAL_LENGTH || seenSignals.includes(signal)) return;
  markSeen(signal);
  runHandlers('remote');
}

function attach(): NonNullable<typeof attached> {
  markSeen(readSignal());
  let channel: BroadcastChannel | undefined;
  try {
    if (typeof BroadcastChannel !== 'undefined') {
      channel = new BroadcastChannel(APP_LOCK_CHANNEL);
      channel.onmessage = (event: MessageEvent<unknown>): void => {
        const data = event.data;
        if (typeof data === 'object' && data !== null && (data as { type?: unknown }).type === MESSAGE_TYPE) {
          receive((data as { signal?: unknown }).signal);
        }
      };
    }
  } catch { channel = undefined; }
  // Removal (`newValue` null) and `clear()` (`key` null) are not lock requests.
  const onStorage = (event: StorageEvent): void => { if (event.key === APP_LOCK_SIGNAL_KEY) receive(event.newValue); };
  // A frozen, discarded or back/forward-cached page runs no script and receives no message or storage event.
  const onReturn = (): void => { receive(readSignal()); };
  window.addEventListener('storage', onStorage);
  window.addEventListener('pageshow', onReturn);
  window.addEventListener('focus', onReturn);
  document.addEventListener('visibilitychange', onReturn);
  document.addEventListener('resume', onReturn);
  return {
    channel,
    detach: () => {
      try { channel?.close(); } catch { /* Already closed. */ }
      window.removeEventListener('storage', onStorage);
      window.removeEventListener('pageshow', onReturn);
      window.removeEventListener('focus', onReturn);
      document.removeEventListener('visibilitychange', onReturn);
      document.removeEventListener('resume', onReturn);
    },
  };
}

/**
 * The app shell registers its lock here. While at least one handler is registered this tab also listens for a
 * deliberate lock from other tabs; each tab then runs its own lock, including its own sole-copy custody check.
 */
export function onAppLockRequest(handler: RequestHandler): () => void {
  requestHandlers.add(handler);
  attached ??= attach();
  return () => {
    if (!requestHandlers.delete(handler) || requestHandlers.size > 0) return;
    attached?.detach();
    attached = undefined;
    seenSignals.length = 0;
  };
}

/**
 * Locks this tab at once, then asks every other GhostPay tab of this browser profile to lock. Delivery to other tabs
 * is best effort: other browser profiles, private windows and other browsers are not reached.
 */
export function requestAppLock(): void {
  let signal: string | undefined;
  try { signal = newSignal(); } catch { signal = undefined; }
  if (signal !== undefined) markSeen(signal);
  runHandlers('local');
  if (signal === undefined) return;
  try { localStore()?.setItem(APP_LOCK_SIGNAL_KEY, signal); } catch { /* Storage denied: the channel still runs. */ }
  try { attached?.channel?.postMessage({ type: MESSAGE_TYPE, signal }); } catch { /* Closed or unsupported channel. */ }
}
