import type { IntentJournalPort, JournalRecord } from '@ghostpay/settlement-provider';
import { base64 } from '@scure/base';
import { vaultFail } from './errors';
import { isBytes } from './record';
import type { VaultCore } from './vault';

export const isVersion = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 1;

/** Whether JSON gives `v` back unchanged. */
function isJson(v: unknown, depth = 0): boolean {
  if (v === null || typeof v === 'string' || typeof v === 'boolean') return true;
  if (typeof v === 'number') return Number.isFinite(v);
  if (typeof v !== 'object' || depth > 8) return false;
  return (Array.isArray(v) || Object.getPrototypeOf(v) === Object.prototype) && Object.values(v).every((x) => isJson(x, depth + 1));
}

/**
 * Stored form: the record with its payload as base64. Every other field is stored as it is, `sealedFor` included, also one
 * this code does not know: dropping a field in silence would break the payload context. `SettlementGuard` checks the
 * content each time it reads.
 * @throws RailgunVaultError `write-failed` for a record that cannot be stored as it is.
 */
export function encodeJournalRecord(r: JournalRecord): Readonly<Record<string, unknown>> {
  const { payload, ...rest } = (typeof r === 'object' && r !== null ? r : {}) as Partial<JournalRecord>;
  const fields = Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== undefined));
  if (!isBytes(payload) || typeof rest.intentDigest !== 'string' || !isVersion(rest.version) || !isJson(fields)) return vaultFail('write-failed');
  return { ...fields, payload: base64.encode(payload) };
}

export function decodeJournalRecord(v: unknown): JournalRecord {
  const r = v as Omit<JournalRecord, 'payload'> & { readonly payload: unknown };
  return Object.freeze({ ...r, payload: decodeBytes(r.payload) });
}

/** @throws RailgunVaultError `corrupt`. */
export function decodeBytes(v: unknown): Uint8Array<ArrayBuffer> {
  try { return new Uint8Array(base64.decode(v as string)); } catch { return vaultFail('corrupt'); }
}

/** `IntentJournalPort` over the vault. Each write is one strict transaction; writes run one after the other. */
export function createJournal(core: VaultCore): IntentJournalPort {
  const find = (digest: string): JournalRecord | undefined => {
    const v = core.read('journal', digest);
    return v === undefined ? undefined : decodeJournalRecord(v);
  };
  return Object.freeze({
    get: (intentDigest: string) => core.after(() => find(intentDigest)),
    putIfAbsent: async (record: JournalRecord) => {
      const value = encodeJournalRecord(record);
      const key = record.intentDigest;
      return core.write(() => (find(key) === undefined ? [{ store: 'journal', key, value }] : null));
    },
    compareAndSet: async (intentDigest: string, expectedVersion: number, next: JournalRecord) => {
      const value = encodeJournalRecord(next);
      if (value['intentDigest'] !== intentDigest) vaultFail('write-failed');
      return core.write(() => (find(intentDigest)?.version === expectedVersion ? [{ store: 'journal', key: intentDigest, value }] : null));
    },
    list: () => core.after(() => Object.freeze(core.list('journal').map((r) => decodeJournalRecord(r.value)))),
  });
}
