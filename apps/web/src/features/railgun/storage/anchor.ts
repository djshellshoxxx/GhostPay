import { vaultFail } from './errors';
import type { VaultKeys } from './keys';
import { shape, toHex, utf8 } from './record';

/**
 * Remembers the generation of the last commit outside the database, so an older copy of the database is noticed (T7).
 * A copy of the whole browser profile holds an older anchor too: that is not detectable on the device.
 */
export const ANCHOR_KEY = 'ghostpay.railgun.anchor';

/** `t` is the hex HMAC over vault id and generation. It binds the anchor to one vault and says nothing without its key. */
export interface Anchor { readonly v: 1; readonly g: number; readonly t: string }

const message = (keys: VaultKeys, g: number): Uint8Array<ArrayBuffer> => utf8(JSON.stringify(['ghostpay.railgun.anchor', 1, keys.vaultIdHex, g]));

export async function makeAnchor(keys: VaultKeys, g: number): Promise<Anchor> {
  return { v: 1, g, t: toHex(new Uint8Array(await crypto.subtle.sign('HMAC', keys.id, message(keys, g)))) };
}

/** Generation of the stored anchor, or null when there is none that this vault wrote. */
export async function readAnchor(keys: VaultKeys): Promise<number | null> {
  let stored: unknown;
  try { stored = JSON.parse(globalThis.localStorage.getItem(ANCHOR_KEY) ?? 'null'); } catch { return null; }
  const a = shape(stored, ['v', 'g', 't']);
  if (a === null || a.v !== 1 || typeof a.g !== 'number' || !Number.isSafeInteger(a.g) || a.g < 0) return null;
  return (await makeAnchor(keys, a.g)).t === a.t ? a.g : null;
}

/** Every anchor is stored with the length of the longest one, so a full localStorage still takes the next. */
const ANCHOR_CHARS = JSON.stringify({ v: 1, g: Number.MAX_SAFE_INTEGER, t: '0'.repeat(64) } satisfies Anchor).length;

/**
 * @returns Puts the earlier anchor back, unless another write came in between.
 * @throws RailgunVaultError `quota` or `write-failed`.
 */
export function writeAnchor(anchor: Anchor): () => void {
  const text = JSON.stringify(anchor).padEnd(ANCHOR_CHARS);
  try {
    const store = globalThis.localStorage;
    const before = store.getItem(ANCHOR_KEY);
    store.setItem(ANCHOR_KEY, text);
    return () => {
      try {
        if (store.getItem(ANCHOR_KEY) !== text) return;
        if (before === null) store.removeItem(ANCHOR_KEY); else store.setItem(ANCHOR_KEY, before);
      } catch { /* the anchor of a vault that was not made; a later one replaces it */ }
    };
  } catch (e) {
    return vaultFail((e as { readonly name?: unknown } | null)?.name === 'QuotaExceededError' ? 'quota' : 'write-failed');
  }
}

/** @throws RailgunVaultError `unavailable`. */
export function removeAnchor(): void {
  try { globalThis.localStorage.removeItem(ANCHOR_KEY); } catch { vaultFail('unavailable'); }
}
