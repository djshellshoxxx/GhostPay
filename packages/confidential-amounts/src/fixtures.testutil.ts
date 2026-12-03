import { privateKeyToAccount } from 'viem/accounts';
import { getAddress, sha256, type Address, type Hex } from 'viem';
import type { ZamaFheKeyPins } from './backends/zama-sdk.js';
import type { CtPayParams, StealthSigner } from './types.js';

export const ROUTER: Address = getAddress('0x00000000000000000000000000000000000000a1');
export const TOKEN: Address = getAddress('0x00000000000000000000000000000000000000b2');
export const FEE_RECIPIENT: Address = getAddress('0x00000000000000000000000000000000000000c3');
export const PAYER: Address = getAddress('0x00000000000000000000000000000000000000d4');
export const OTHER: Address = getAddress('0x00000000000000000000000000000000000000e5');
export const DEST: Address = getAddress('0x00000000000000000000000000000000000000f6');
export const EPH: Hex = `0x02${'11'.repeat(32)}`;
export const NOW = 1_800_000_000;

/** A deterministic throw-away key (test only). */
export const STEALTH_KEY: Hex = `0x${'0a'.repeat(32)}`;
export const STEALTH: Address = privateKeyToAccount(STEALTH_KEY).address;

/** Signer that records whether its key was requested. */
export function makeSigner(key: Hex = STEALTH_KEY): StealthSigner & { calls: number } {
  const address = privateKeyToAccount(key).address;
  const s = {
    address,
    calls: 0,
    withKey: <T>(fn: (k: Hex) => Promise<T>): Promise<T> => {
      s.calls++;
      return fn(key);
    },
  };
  return s;
}

export function payParams(over: Partial<CtPayParams> = {}): CtPayParams {
  return {
    chainId: 31337,
    router: ROUTER,
    token: TOKEN,
    stealth: STEALTH,
    gross: 1_000_000n,
    deadline: BigInt(NOW + 3600),
    bufferWei: 0n,
    ephemeralPubKey: EPH,
    viewTag: 0xab,
    payer: PAYER,
    ...over,
  };
}

/** Deterministic handle source for the ledger: counter-based 32 bytes. */
export function counterRandom(): () => Uint8Array {
  let n = 0;
  return () => {
    n++;
    const b = new Uint8Array(32);
    new DataView(b.buffer).setUint32(28, n);
    b[0] = 0x99;
    return b;
  };
}

/**
 * Synthetic FHE key pins for Sepolia port tests (K-1): outside 31337 the port refuses to encrypt without pinned key material.
 * The bytes are stand-ins; the real key and CRS are ~50 MB and never fetched by tests.
 */
export function testFheKey(): ZamaFheKeyPins {
  const publicKey = Uint8Array.from({ length: 64 }, (_, i) => (i * 7 + 1) & 0xff);
  const crs = Uint8Array.from({ length: 48 }, (_, i) => (i * 13 + 5) & 0xff);
  return {
    publicKeySha256: sha256(publicKey),
    crsSha256: sha256(crs),
    load: () => Promise.resolve({ publicKeyId: 'pk-id-test', publicKey, crsId: 'crs-id-test', crs }),
  };
}

/**
 * What a fake `ZamaSDK.relayer.fetchFheEncryptionKeyBytes` returns for {@link testFheKey}: the key and CRS the SDK would
 * encrypt under, read back from its cache. The port compares them with the pins before the first encrypt (K-1).
 */
export async function testKeyInUse(): Promise<{ publicKeyBytes: { id: string; bytes: Uint8Array }; crsBytes: { id: string; capacity: number; bytes: Uint8Array } }> {
  const m = await testFheKey().load();
  return { publicKeyBytes: { id: m.publicKeyId, bytes: m.publicKey }, crsBytes: { id: m.crsId, capacity: 2048, bytes: m.crs } };
}
