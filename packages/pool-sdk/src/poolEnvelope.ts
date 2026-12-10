import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import type { RandomSource } from '@ghostpay/secret-box';
import type { WithSeed } from './notes.js';

const IV_BYTES = 12;

// Standard padded base64, identical to v1 exports, without a Node-only Buffer global.
// Use a loop rather than a spread so larger note stores do not exceed argument limits.
export const b64 = (u: Uint8Array): string => {
  let binary = '';
  for (const byte of u) binary += String.fromCharCode(byte);
  return btoa(binary);
};
export const unb64 = (s: string): Uint8Array<ArrayBuffer> => {
  const binary = atob(s);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
};

async function storeKey(withSeed: WithSeed, salt: Uint8Array, usage: KeyUsage[]): Promise<CryptoKey> {
  const raw = withSeed((seed) => hkdf(sha256, seed, salt, new Uint8Array(0), 32));
  try {
    return await globalThis.crypto.subtle.importKey('raw', raw, 'AES-GCM', false, usage);
  } finally {
    raw.fill(0);
  }
}

/** Internal v1 note-store envelope. Each caller supplies its own HKDF salt and authenticated domain. */
export async function sealPoolEnvelope(
  withSeed: WithSeed,
  salt: Uint8Array,
  aad: Uint8Array<ArrayBuffer>,
  payload: unknown,
  rng: RandomSource = globalThis.crypto,
): Promise<string> {
  const key = await storeKey(withSeed, salt, ['encrypt']);
  const iv = new Uint8Array(IV_BYTES);
  rng.getRandomValues(iv);
  const pt = new TextEncoder().encode(JSON.stringify(payload));
  const ct = new Uint8Array(
    await globalThis.crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad }, key, pt),
  );
  return JSON.stringify({ v: 1, iv: b64(iv), ct: b64(ct) });
}

export async function openPoolEnvelope(
  withSeed: WithSeed,
  salt: Uint8Array,
  aad: Uint8Array<ArrayBuffer>,
  blob: string,
): Promise<unknown> {
  if (typeof blob !== 'string') throw new Error('type');
  const o = JSON.parse(blob) as { v?: unknown; iv?: unknown; ct?: unknown };
  if (
    typeof o !== 'object' ||
    o === null ||
    o.v !== 1 ||
    typeof o.iv !== 'string' ||
    typeof o.ct !== 'string'
  )
    throw new Error('shape');
  const iv = unb64(o.iv);
  if (iv.length !== IV_BYTES) throw new Error('iv');
  const key = await storeKey(withSeed, salt, ['decrypt']);
  const pt = await globalThis.crypto.subtle.decrypt(
    { name: 'AES-GCM', iv, additionalData: aad },
    key,
    unb64(o.ct),
  );
  return JSON.parse(new TextDecoder().decode(pt)) as unknown;
}
