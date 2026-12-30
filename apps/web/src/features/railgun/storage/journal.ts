import type { IntentJournalPort, JournalRecord, SealedFor, SettlementState } from '@ghostpay/settlement-provider';
import { base64 } from '@scure/base';
import { vaultFail } from './errors';
import { asPromise, isBytes, shape } from './record';
import type { VaultCore } from './vault';

const DIGEST = /^sha256:[0-9a-f]{64}$/;
/** Every field of the merged record type. A new field there fails to compile here, and an unknown one is refused at run time. */
const FIELDS = { intentDigest: true, version: true, state: true, everSubmitted: true, released: true, payload: true, contentKey: false, sealedFor: false } satisfies Record<keyof JournalRecord, boolean>;
const REQUIRED = (Object.keys(FIELDS) as (keyof typeof FIELDS)[]).filter((k) => FIELDS[k]);
const OPTIONAL = (Object.keys(FIELDS) as (keyof typeof FIELDS)[]).filter((k) => !FIELDS[k]);

export const isVersion = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 1;

function sealedForOf(v: unknown): SealedFor | null {
  const s = shape(v, ['version', 'state']);
  return s !== null && isVersion(s.version) && typeof s.state === 'string' ? { version: s.version, state: s.state as SettlementState } : null;
}

/** Fixed field order, payload apart, or null for anything that is not a journal record. The guard checks the lifecycle rules. */
function fields(v: unknown): Omit<JournalRecord, 'payload'> | null {
  const r = shape(v, REQUIRED, OPTIONAL);
  if (r === null) return null;
  const { intentDigest, version, state, everSubmitted, released, contentKey } = r;
  const sealedFor = r['sealedFor'] === undefined ? undefined : sealedForOf(r['sealedFor']);
  if (typeof intentDigest !== 'string' || !DIGEST.test(intentDigest) || !isVersion(version) || typeof state !== 'string' || typeof everSubmitted !== 'boolean' ||
    typeof released !== 'boolean' || (contentKey !== undefined && typeof contentKey !== 'string') || sealedFor === null) return null;
  return {
    intentDigest, version, state: state as SettlementState, everSubmitted, released, ...(contentKey === undefined ? {} : { contentKey }), ...(sealedFor === undefined ? {} : { sealedFor }),
  };
}

/** Stored form: the record with its payload as base64. @throws RailgunVaultError `write-failed` for a malformed record. */
export function encodeJournalRecord(r: JournalRecord): Readonly<Record<string, unknown>> {
  const f = fields(r);
  if (f === null || !isBytes(r.payload)) return vaultFail('write-failed');
  return { ...f, payload: base64.encode(r.payload) };
}

/** @throws RailgunVaultError `corrupt`. */
export function decodeJournalRecord(v: unknown): JournalRecord {
  const f = fields(v);
  return f === null ? vaultFail('corrupt') : Object.freeze({ ...f, payload: decodeBytes((v as { readonly payload: unknown }).payload) });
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
    get: (intentDigest: string) => asPromise(() => find(intentDigest)),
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
    list: () => asPromise(() => Object.freeze(core.list('journal').map((r) => decodeJournalRecord(r.value)))),
  });
}
