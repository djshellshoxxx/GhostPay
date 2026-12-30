import type { RestoreSessionPort, RestoreSessionRecord } from '@ghostpay/settlement-railgun';
import { base64 } from '@scure/base';
import { vaultFail } from './errors';
import { decodeBytes, isVersion } from './journal';
import { asPromise, isBytes, shape } from './record';
import type { VaultCore } from './vault';

function encode(r: RestoreSessionRecord): { readonly key: string; readonly version: number; readonly payload: string } {
  const s = shape(r, ['key', 'version', 'payload'] satisfies (keyof RestoreSessionRecord)[]);
  if (s === null || typeof s.key !== 'string' || !isVersion(s.version) || !isBytes(s.payload)) return vaultFail('write-failed');
  return { key: s.key, version: s.version, payload: base64.encode(s.payload) };
}

function decode(v: unknown): RestoreSessionRecord {
  const s = shape(v, ['key', 'version', 'payload']);
  if (s === null || typeof s.key !== 'string' || !isVersion(s.version)) return vaultFail('corrupt');
  return Object.freeze({ key: s.key, version: s.version, payload: decodeBytes(s.payload) });
}

/** `RestoreSessionPort` over the vault, in its own store so the journal never lists a session. */
export function createSessions(core: VaultCore): RestoreSessionPort {
  const find = (key: string): RestoreSessionRecord | undefined => {
    const v = core.read('sessions', key);
    return v === undefined ? undefined : decode(v);
  };
  return Object.freeze({
    get: (key: string) => asPromise(() => find(key)),
    putIfAbsent: async (record: RestoreSessionRecord) => {
      const value = encode(record);
      return core.write(() => (find(value.key) === undefined ? [{ store: 'sessions', key: value.key, value }] : null));
    },
    compareAndSet: async (key: string, expectedVersion: number, next: RestoreSessionRecord) => {
      const value = encode(next);
      if (value.key !== key) vaultFail('write-failed');
      return core.write(() => (find(key)?.version === expectedVersion ? [{ store: 'sessions', key, value }] : null));
    },
  });
}
