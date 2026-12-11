/**
 * Audit fuzz campaign (2026-12-09): the strict record codec and backup import as parsers of untrusted bytes.
 * - decodeRecord on byte mutations (bit flips, truncation, extension, insertion, BOM, digit edits) of valid canonical
 *   records: either a P13Error, or a record that an independent oracle accepts (own canonical JSON equals the text,
 *   router split restated as fee = floor(gross / 400), terminal states carry their evidence reason) and that re-encodes
 *   to exactly the input bytes;
 * - decodeRecord on uniformly random bytes and strings: P13Error only;
 * - importBackup with malformed backups (shape lies, sparse/extended arrays, bad base64url, truncated/flipped/foreign
 *   envelopes, oversize entries, duplicate ids): always a P13Error, and storage is byte-for-byte unchanged.
 * Synthetic records, in-memory storage, AES-GCM sealer; no network.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { encodeBase64Url } from '@ghostpay/invoice-schema';
import { P13Error } from './errors.js';
import { assetDigest } from './asset.js';
import { createAesGcmSealer, generateRecordKey, type RecordSealer } from './cipher.js';
import { CT1_ASSET, CTM_ASSET, NOW } from './fixtures.testutil.js';
import { amountsFromGross, decodeRecord, encodeRecord, type ConfidentialRecordV1 } from './record.js';
import { ConfidentialRecordStore, createMemoryKv, MAX_BACKUP_RECORDS } from './store.js';
import { auditAssert, auditAssertAsync, auditRuns, auditTimeout } from '../../audit-fuzz.testutil.js';

const NS = 'p13:audit-records:eip155-31337';
const STATES = ['prepared', 'reviewed', 'authorized', 'submitted', 'unknown', 'verified', 'reverted', 'cancelled'] as const;
const REASONS = ['no-receipt', 'confirmations', 'unverified-source', 'not-decrypted', 'zero-delivery', 'underpaid', 'delivered', 'reverted', 'reloaded'];

function rec(i: number, state: (typeof STATES)[number] = 'prepared', gross = 15_000_037n + BigInt(i)): ConfidentialRecordV1 {
  const id = (i + 1).toString(16).padStart(32, '0');
  const asset = i % 2 === 0 ? CTM_ASSET : CT1_ASSET;
  const ev =
    state === 'verified'
      ? { evidence: { txHash: `0x${'5a'.repeat(32)}`, reason: 'delivered' as const } }
      : state === 'reverted'
        ? { evidence: { txHash: `0x${'6b'.repeat(32)}`, reason: 'reverted' as const } }
        : state === 'unknown'
          ? { evidence: { reason: 'underpaid' as const } }
          : {};
  return {
    schema: 'ghostpay.confidential-record/v1',
    recordId: id,
    revision: 1 + (i % 5),
    state,
    protocolId: asset.protocolId,
    asset,
    assetDigest: assetDigest(asset),
    invoiceDigest: `keccak256:${(i % 256).toString(16).padStart(2, '0').repeat(32)}`,
    planDigest: `sha256:${((i * 7) % 256).toString(16).padStart(2, '0').repeat(32)}`,
    feePolicy: i % 3 === 0 ? 'payer_pays' : 'seller_pays',
    amounts: amountsFromGross(gross),
    sessionEpoch: i % 4,
    createdAt: NOW,
    updatedAt: NOW + i,
    ...ev,
  };
}

/** Oracle canonical JSON (keys sorted by code unit, no whitespace). */
function canon(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canon).join(',')}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o).sort().map((k) => `${JSON.stringify(k)}:${canon(o[k])}`).join(',')}}`;
}

/** Independent acceptance conditions a decoded record must satisfy (not a full re-implementation). */
function oracleAccepts(bytes: Uint8Array): boolean {
  let text: string;
  let j: Record<string, unknown>;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    j = JSON.parse(text) as Record<string, unknown>;
  } catch {
    return false;
  }
  if (canon(j) !== text) return false;
  if (!STATES.includes(j['state'] as never)) return false;
  const a = j['amounts'] as Record<string, string> | undefined;
  if (a === undefined || typeof a !== 'object') return false;
  const ev = j['evidence'] as Record<string, unknown> | undefined;
  if (j['state'] === 'verified' && ev?.['reason'] !== 'delivered') return false;
  if (j['state'] === 'reverted' && ev?.['reason'] !== 'reverted') return false;
  if (ev !== undefined && ev['reason'] !== undefined && !REASONS.includes(ev['reason'] as string)) return false;
  if (ev !== undefined && ev['txHash'] !== undefined && (typeof ev['txHash'] !== 'string' || !/^0x[0-9a-f]{64}$/.test(ev['txHash']))) return false;
  if (!/^[0-9a-f]{32}$/.test(String(j['recordId']))) return false;
  const c = j['createdAt'];
  const u = j['updatedAt'];
  if (typeof c !== 'number' || typeof u !== 'number' || u < c) return false;
  return true;
}

const POOL = STATES.flatMap((s, k) => [0, 1, 2].map((i) => rec(k * 3 + i, s, [1n, 399n, 400n, 15_000_037n, 0xffffffffffffffffn][(k + i) % 5] as bigint)));
const ENCODED = POOL.map((r) => encodeRecord(r));

const byteMut = fc.oneof(
  { weight: 3, arbitrary: fc.record({ kind: fc.constant('flip' as const), pos: fc.nat(), arg: fc.integer({ min: 0, max: 7 }) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant('trunc' as const), pos: fc.nat(), arg: fc.constant(0) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant('extend' as const), pos: fc.nat(), arg: fc.integer({ min: 0, max: 255 }) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant('insert' as const), pos: fc.nat(), arg: fc.integer({ min: 0, max: 255 }) }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant('digit' as const), pos: fc.nat(), arg: fc.integer({ min: 0, max: 9 }) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant('bom' as const), pos: fc.constant(0), arg: fc.constant(0) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant('delete' as const), pos: fc.nat(), arg: fc.integer({ min: 1, max: 4 }) }) },
);
function mutate(b: Uint8Array, m: { kind: string; pos: number; arg: number }): Uint8Array {
  const p = m.pos % b.length;
  switch (m.kind) {
    case 'flip': {
      const o = b.slice();
      o[p] = (o[p] as number) ^ (1 << m.arg);
      return o;
    }
    case 'trunc':
      return b.slice(0, p);
    case 'extend':
      return Uint8Array.from([...b, m.arg]);
    case 'insert':
      return Uint8Array.from([...b.slice(0, p), m.arg, ...b.slice(p)]);
    case 'digit': {
      // Replace the p-th ASCII digit with another digit (keeps JSON well-formed most of the time).
      const digits = [...b.keys()].filter((i) => (b[i] as number) >= 0x30 && (b[i] as number) <= 0x39);
      const o = b.slice();
      if (digits.length > 0) o[digits[m.pos % digits.length] as number] = 0x30 + m.arg;
      return o;
    }
    case 'bom':
      return Uint8Array.from([0xef, 0xbb, 0xbf, ...b]);
    case 'delete':
      return Uint8Array.from([...b.slice(0, p), ...b.slice(p + m.arg)]);
    default:
      return b;
  }
}

function decodeOutcome(bytes: Uint8Array): { code: string; r?: ConfidentialRecordV1 } {
  try {
    return { code: 'ok', r: decodeRecord(bytes) };
  } catch (e) {
    if (e instanceof P13Error) return { code: e.code };
    throw e;
  }
}

const CHEAP = auditRuns(200);
const HEAVY = auditRuns(60, 'heavy');

describe('audit fuzz: record codec', () => {
  it('controls: every pool record encodes, decodes and satisfies the oracle', () => {
    for (const b of ENCODED) {
      expect(oracleAccepts(b)).toBe(true);
      expect(decodeOutcome(b).code).toBe('ok');
    }
  });

  it('byte mutations of canonical records: refused with a P13Error, or accepted by the oracle and re-encoded exactly', () => {
    let accepted = 0;
    let refused = 0;
    auditAssert(
      'audit.records.decode-mutation',
      fc.property(fc.nat(), fc.array(byteMut, { minLength: 1, maxLength: 2 }), (i, muts) => {
        let b = ENCODED[i % ENCODED.length] as Uint8Array;
        for (const m of muts) b = mutate(b, m);
        const out = decodeOutcome(b);
        if (out.code === 'ok') {
          accepted++;
          expect(oracleAccepts(b)).toBe(true);
          const again = encodeRecord(out.r as ConfidentialRecordV1);
          expect(Buffer.from(again).equals(Buffer.from(b))).toBe(true);
          const g = (out.r as ConfidentialRecordV1).amounts.gross.reveal((x) => x);
          const f = (out.r as ConfidentialRecordV1).amounts.fee.reveal((x) => x);
          const n = (out.r as ConfidentialRecordV1).amounts.net.reveal((x) => x);
          expect(f).toBe(g / 400n);
          expect(f + n).toBe(g);
          expect(g >= 1n && g <= 0xffffffffffffffffn).toBe(true);
        } else {
          refused++;
          expect(out.code).toMatch(/^P13_[A-Z_]+$/);
        }
      }),
      CHEAP,
    );
    expect(accepted).toBeGreaterThan(0);
    expect(refused).toBeGreaterThan(0);
  }, auditTimeout(CHEAP, 0.5));

  it('random bytes and random JSON-ish text: P13Error only, never a raw error', () => {
    const enc = new TextEncoder();
    auditAssert(
      'audit.records.decode-random',
      fc.property(
        fc.oneof(
          fc.uint8Array({ maxLength: 600 }),
          fc.json({ maxDepth: 3 }).map((s) => enc.encode(s)),
          fc.string({ maxLength: 200 }).map((s) => enc.encode(s)),
          fc.constantFrom(new Uint8Array(0), new Uint8Array(64 * 1024 + 1), Uint8Array.from([0xef, 0xbb, 0xbf, 0x7b, 0x7d]), Uint8Array.from([0xc0, 0x80])),
        ),
        (b) => {
          const out = decodeOutcome(b);
          expect(out.code).not.toBe('ok');
        },
      ),
      CHEAP,
    );
  }, auditTimeout(CHEAP, 0.3));
});

describe('audit fuzz: importBackup with malformed backups', () => {
  let sealer: RecordSealer;
  let foreign: RecordSealer;
  beforeAll(async () => {
    sealer = createAesGcmSealer(await generateRecordKey());
    foreign = createAesGcmSealer(await generateRecordKey());
  });

  it('every malformed backup is refused with a P13Error and storage is unchanged', async () => {
    // A store with 3 records; a valid backup of it is the seed for mutations.
    const kv = createMemoryKv();
    const store = new ConfidentialRecordStore(kv, sealer, NS);
    for (let i = 0; i < 3; i++) await store.create({ ...rec(i * 2), revision: 1, state: 'prepared', updatedAt: NOW, sessionEpoch: 1 });
    const good = await store.exportBackup();
    const foreignStore = new ConfidentialRecordStore(createMemoryKv(), foreign, NS);
    await foreignStore.create({ ...rec(20), revision: 1, state: 'prepared', updatedAt: NOW });
    const foreignEnv = (await foreignStore.exportBackup()).records[0] as string;
    const otherNs = new ConfidentialRecordStore(createMemoryKv(), sealer, `${NS}-x`);
    await otherNs.create({ ...rec(22), revision: 1, state: 'prepared', updatedAt: NOW });
    const otherNsEnv = (await otherNs.exportBackup()).records[0] as string;
    const snapshot = (): string => canon([...kv.raw.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => [k, encodeBase64Url(v)]));
    const before = snapshot();

    const entryMut = fc.oneof(
      fc.record({ kind: fc.constant('flip' as const), idx: fc.nat(), pos: fc.nat(), bit: fc.integer({ min: 0, max: 7 }) }),
      fc.record({ kind: fc.constant('trunc' as const), idx: fc.nat(), pos: fc.nat(), bit: fc.constant(0) }),
      fc.record({ kind: fc.constant('b64' as const), idx: fc.nat(), pos: fc.nat(), bit: fc.integer({ min: 0, max: 5 }) }),
      fc.record({ kind: fc.constant('foreign' as const), idx: fc.nat(), pos: fc.constant(0), bit: fc.constant(0) }),
      fc.record({ kind: fc.constant('otherns' as const), idx: fc.nat(), pos: fc.constant(0), bit: fc.constant(0) }),
      fc.record({ kind: fc.constant('dup' as const), idx: fc.nat(), pos: fc.nat(), bit: fc.constant(0) }),
      fc.record({ kind: fc.constant('nonstring' as const), idx: fc.nat(), pos: fc.nat(), bit: fc.integer({ min: 0, max: 4 }) }),
    );
    const shapeMut = fc.oneof(
      fc.constant({ shape: 'schema' }),
      fc.constant({ shape: 'namespace' }),
      fc.constant({ shape: 'extra-key' }),
      fc.constant({ shape: 'missing-records' }),
      fc.constant({ shape: 'sparse' }),
      fc.constant({ shape: 'extended' }),
      fc.constant({ shape: 'too-long' }),
      fc.constant({ shape: 'accessor' }),
      fc.constant({ shape: 'class' }),
      fc.anything({ maxDepth: 2 }).map((v) => ({ shape: 'anything', v })),
    );
    const seenCodes = new Set<string>();
    await auditAssertAsync(
      'audit.records.backup-import-malformed',
      fc.asyncProperty(fc.oneof(entryMut.map((m) => ({ entry: m })), shapeMut.map((m) => ({ top: m }))), async (c) => {
        const records = [...good.records];
        let backup: unknown = { schema: good.schema, namespace: good.namespace, records };
        if ('entry' in c) {
          const m = c.entry;
          const i = m.idx % records.length;
          const env = Buffer.from(records[i] as string, 'base64url');
          switch (m.kind) {
            case 'flip':
              env[m.pos % env.length] = (env[m.pos % env.length] as number) ^ (1 << m.bit);
              records[i] = encodeBase64Url(env);
              break;
            case 'trunc':
              records[i] = encodeBase64Url(env.subarray(0, m.pos % env.length));
              break;
            case 'b64':
              records[i] = [(records[i] as string) + '=', (records[i] as string).replace(/[A-Za-z]/, '+'), (records[i] as string).replace(/[A-Za-z]/, '/'), ` ${records[i] as string}`, '', 'A'.repeat(87_457)][m.bit] as string;
              break;
            case 'foreign':
              records[i] = foreignEnv;
              break;
            case 'otherns':
              records[i] = otherNsEnv;
              break;
            case 'dup':
              records.push(records[m.pos % records.length] as string);
              break;
            case 'nonstring':
              (records as unknown[])[i] = [null, 1, {}, [records[i]], Buffer.from('x')][m.bit];
              break;
          }
          // A flip that lands on a byte AES-GCM does not cover cannot exist (header is in the AAD), so every entry
          // mutation above must be refused.
        } else {
          const t = c.top as { shape: string; v?: unknown };
          switch (t.shape) {
            case 'schema':
              backup = { ...(backup as object), schema: 'ghostpay.confidential-backup/v2' };
              break;
            case 'namespace':
              backup = { ...(backup as object), namespace: `${NS}x` };
              break;
            case 'extra-key':
              backup = { ...(backup as object), note: 1 };
              break;
            case 'missing-records':
              backup = { schema: good.schema, namespace: good.namespace };
              break;
            case 'sparse': {
              const a: string[] = [];
              a[2] = records[0] as string;
              backup = { schema: good.schema, namespace: good.namespace, records: a };
              break;
            }
            case 'extended': {
              const a = [...records] as string[] & { extra?: number };
              a.extra = 1;
              backup = { schema: good.schema, namespace: good.namespace, records: a };
              break;
            }
            case 'too-long':
              backup = { schema: good.schema, namespace: good.namespace, records: Array.from({ length: MAX_BACKUP_RECORDS + 1 }, () => records[0]) };
              break;
            case 'accessor':
              backup = Object.defineProperty({ schema: good.schema, namespace: good.namespace }, 'records', { get: () => records, enumerable: true });
              break;
            case 'class':
              backup = new (class B {
                schema = good.schema;
                namespace = good.namespace;
                records = records;
              })();
              break;
            default:
              backup = t.v;
          }
        }
        let got: string;
        try {
          await store.importBackup(backup);
          got = 'ok';
        } catch (e) {
          if (!(e instanceof P13Error)) throw e;
          got = e.code;
        }
        seenCodes.add(got);
        expect(got).not.toBe('ok');
        expect(snapshot()).toBe(before);
      }),
      HEAVY,
    );
    expect(seenCodes.size).toBeGreaterThan(2);
  }, auditTimeout(HEAVY, 6));
});
