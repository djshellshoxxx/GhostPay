// Dormant F18 storage boundary. Credential selection and browser storage are supplied by a future owner.
import { parseStrictJson } from '@ghostpay/invoice-schema';
import {
  inspectConfig, MAX_CONFIG_CHARS, parseConfig, serializeConfig, type ProfileConfig,
} from '@ghostpay/privacy-profiles';

export interface ProfileStorageBinding {
  /** Stable, opaque record identifier from the credential owner. Never derive this from public account data. */
  readonly slot: string;
  readonly profileId: string;
  readonly accountId: string;
  readonly role: 'payer' | 'seller';
  readonly sessionEpoch: number;
}

export interface ProfileCiphertextCodec {
  /** Authenticated encryption with a new nonce for every seal. The adapter owns credential and nonce policy. */
  seal(plaintext: Uint8Array<ArrayBuffer>, aad: Uint8Array<ArrayBuffer>): Promise<string>;
  /** Authenticates the ciphertext and AAD before returning a new, caller-owned plaintext buffer. */
  open(ciphertext: string, aad: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>>;
}

export interface ProfileCiphertextStore {
  read(slot: string): Promise<string | null>;
  /** Compare exact ciphertext and run the guard in the same transaction as the write, before put and before commit. */
  compareAndSwap(slot: string, expected: string | null, next: string, guard: () => void): Promise<boolean>;
}

export type ProfileStorageRead =
  | { readonly kind: 'absent'; readonly revision: 0 }
  | { readonly kind: 'restore'; readonly revision: number; readonly configText: string };

export type ProfileStorageErrorCode = 'INVALID_SCOPE' | 'STALE_SCOPE' | 'INVALID_STORED'
  | 'INVALID_CONFIG' | 'CIPHERTEXT_FAILURE' | 'STORAGE_FAILURE' | 'CONFLICT';

export class ProfileStorageError extends Error {
  constructor(readonly code: ProfileStorageErrorCode) {
    super(code);
    this.name = 'ProfileStorageError';
  }
}

const MAX_PLAINTEXT_BYTES = MAX_CONFIG_CHARS + 128;
const MAX_CIPHERTEXT_CHARS = 3 * MAX_PLAINTEXT_BYTES;
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function preferencesOnly(config: ProfileConfig): string {
  return serializeConfig({ ...config, acks: [], consents: [] });
}

function decodeStored(plaintext: Uint8Array<ArrayBuffer>): ProfileStorageRead {
  if (!plaintext.length || plaintext.length > MAX_PLAINTEXT_BYTES) throw new ProfileStorageError('INVALID_STORED');
  const value = parseStrictJson(decoder.decode(plaintext));
  if (typeof value !== 'object' || value === null || Array.isArray(value)
    || Object.keys(value).length !== 3 || !Object.hasOwn(value, 'v')
    || !Object.hasOwn(value, 'revision') || !Object.hasOwn(value, 'config')) {
    throw new ProfileStorageError('INVALID_STORED');
  }
  const record = value as Record<string, unknown>;
  const revision = record['revision'];
  const config = record['config'];
  if (record['v'] !== 1 || typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 1
    || typeof config !== 'object' || config === null || Array.isArray(config)) {
    throw new ProfileStorageError('INVALID_STORED');
  }
  const parsed = parseConfig(config);
  if (!parsed.ok) throw new ProfileStorageError('INVALID_STORED');
  return Object.freeze({ kind: 'restore', revision, configText: preferencesOnly(parsed.config) });
}

function isBoundedCiphertext(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_CIPHERTEXT_CHARS;
}

export function createProfileStorage(
  binding: ProfileStorageBinding,
  store: ProfileCiphertextStore,
  codec: ProfileCiphertextCodec,
  isCurrent: (binding: ProfileStorageBinding) => boolean,
) {
  const fixed = Object.freeze({ ...binding });
  if (typeof fixed.slot !== 'string' || !/^[A-Za-z0-9_-]{16,128}$/.test(fixed.slot) || typeof fixed.profileId !== 'string'
    || fixed.profileId.length < 1 || fixed.profileId.length > 256 || typeof fixed.accountId !== 'string'
    || fixed.accountId.length < 1 || fixed.accountId.length > 256
    || (fixed.role !== 'payer' && fixed.role !== 'seller')
    || !Number.isSafeInteger(fixed.sessionEpoch) || fixed.sessionEpoch < 0) {
    throw new ProfileStorageError('INVALID_SCOPE');
  }
  // Epoch is a live guard, not persisted AAD. An authorized later unlock can decrypt stable scope.
  const aad = () => encoder.encode(JSON.stringify(['ghostpay/f18/preferences/v1',
    fixed.slot, fixed.profileId, fixed.accountId, fixed.role]));
  const receipts = new WeakMap<ProfileStorageRead, string | null>();
  const guard = () => {
    try {
      if (isCurrent(fixed) === true) return;
    } catch { /* A failed session check has no authority. */ }
    throw new ProfileStorageError('STALE_SCOPE');
  };
  const storage = async <T>(operation: () => Promise<T>): Promise<T> => {
    guard();
    let result: T;
    try { result = await operation(); }
    catch (error) {
      guard();
      if (error instanceof ProfileStorageError && error.code === 'STALE_SCOPE') throw error;
      throw new ProfileStorageError('STORAGE_FAILURE');
    }
    guard();
    return result;
  };
  const read = async (): Promise<ProfileStorageRead> => {
    const encrypted = await storage(() => store.read(fixed.slot));
    guard();
    if (encrypted === null) {
      const absent: ProfileStorageRead = Object.freeze({ kind: 'absent', revision: 0 });
      receipts.set(absent, null);
      return absent;
    }
    if (!isBoundedCiphertext(encrypted)) throw new ProfileStorageError('INVALID_STORED');
    let plaintext: Uint8Array<ArrayBuffer> | undefined;
    try {
      plaintext = await codec.open(encrypted, aad());
      guard();
      const result = decodeStored(plaintext);
      receipts.set(result, encrypted);
      return result;
    } catch {
      guard();
      throw new ProfileStorageError('INVALID_STORED');
    } finally {
      plaintext?.fill(0);
    }
  };
  const save = async (expected: ProfileStorageRead, reviewedConfig: ProfileConfig): Promise<void> => {
    guard();
    const previous = receipts.get(expected);
    if (previous === undefined || expected.revision >= Number.MAX_SAFE_INTEGER) throw new ProfileStorageError('CONFLICT');
    const inspected = inspectConfig(reviewedConfig);
    if (inspected.errors.length > 0) throw new ProfileStorageError('INVALID_CONFIG');
    const plaintext = encoder.encode(`{"v":1,"revision":${String(expected.revision + 1)},"config":${preferencesOnly(inspected.config)}}`);
    let encrypted: string;
    try { encrypted = await codec.seal(plaintext, aad()); }
    catch {
      guard();
      throw new ProfileStorageError('CIPHERTEXT_FAILURE');
    } finally { plaintext.fill(0); }
    guard();
    if (!isBoundedCiphertext(encrypted)) throw new ProfileStorageError('CIPHERTEXT_FAILURE');
    const swapped = await storage(() => store.compareAndSwap(fixed.slot, previous, encrypted, guard));
    guard();
    if (!swapped) throw new ProfileStorageError('CONFLICT');
  };

  return { read, save };
}
