/**
 * Seeded fuzz over the activity layer (mapper, formatter, query). Each case is generated from a mulberry32 PRNG with a
 * printed seed and checked against an oracle written independently of the implementation (string slicing instead of
 * division, character loops instead of regular expressions, a naive filter and tuple sort instead of the shipped ones).
 * A failure message names the seed and the case, so `SEED=<n>` reproduces it.
 */
import { describe, expect, it } from 'vitest';
import { describeAmount, buildExactAmount, formatCompactUnits, formatExactUnits, sanitizeSymbol, unknownAssetAmount } from './format';
import { createMapContext, finalityKey, rowFromReconciliationRecord, rowFromWalletAttempt, type MapContext } from './map';
import { acceptSnapshot, switchScope, type HistorySnapshot } from './scope';
import { applyActivityQuery, type ActivityQuery, type QueryOptions } from './query';
import {
  ACCOUNT, BASE_SEPOLIA, MAX_UINT256, SELLER, SEPOLIA, SEPOLIA_USDC, makeRow, mulberry32, recordId, resolution, validRecord,
} from './testkit.testutil';
import { ACTIVITY_STATUSES, MAX_ACTIVITY_ROWS, type ActivityAmount, type ActivityRow, type ActivityStatus } from './types';

const SEED = Number(process.env['ACTIVITY_FUZZ_SEED'] ?? 0x5eed2026) >>> 0;
const FORMAT_CASES = 9_000;
const MAPPER_CASES = 8_000;
const QUERY_CASES = 8_000;
let generated = 0;

type Rand = () => number;
const int = (rand: Rand, n: number): number => Math.floor(rand() * n);
const pick = <T,>(rand: Rand, xs: readonly T[]): T => xs[int(rand, xs.length)] as T;
const chance = (rand: Rand, p: number): boolean => rand() < p;
const tag = (label: string, i: number): string => `seed=${String(SEED)} ${label} case=${String(i)}`;

function randBig(rand: Rand, bits: number): bigint {
  let v = 0n;
  for (let i = 0; i < bits; i += 30) v = (v << 30n) | BigInt(int(rand, 2 ** 30));
  return v & ((1n << BigInt(bits)) - 1n);
}
function randHex(rand: Rand, bytes: number): string {
  let out = '0x';
  for (let i = 0; i < bytes; i += 1) out += int(rand, 256).toString(16).padStart(2, '0');
  return out;
}

/** Independent oracle: decimal point placed by slicing the digit string, no division or modulo. */
function oracleExact(value: bigint, decimals: number): string {
  const digits = value.toString().padStart(decimals + 1, '0');
  const whole = digits.slice(0, digits.length - decimals);
  const frac = digits.slice(digits.length - decimals).replace(/0+$/, '');
  return frac === '' ? whole : `${whole}.${frac}`;
}

/** Value of a compact string as an integer scaled by 10^scale, or undefined for the `<` bound. */
function compactScaled(compact: string, scale: number): bigint | undefined {
  if (compact.startsWith('<')) return undefined;
  const [mantissa = '', exponent] = compact.split('e+');
  const [whole = '', frac = ''] = mantissa.split('.');
  const shift = scale - frac.length + (exponent === undefined ? 0 : Number(exponent));
  if (shift < 0) throw new Error('scale too small');
  return BigInt(`${whole}${frac}`) * 10n ** BigInt(shift);
}

describe('format fuzz', () => {
  it(`exact and compact amounts hold their invariants (${String(FORMAT_CASES / 3)} cases x 3 checks)`, () => {
    const rand = mulberry32(SEED);
    for (let i = 0; i < FORMAT_CASES / 3; i += 1) {
      const bits = chance(rand, 0.05) ? 257 + int(rand, 64) : int(rand, 257);
      const value = randBig(rand, bits);
      const decimals = int(rand, 37);
      const t = tag('amount', i);
      generated += 3;

      const exact = formatExactUnits(value, decimals);
      expect(exact, t).toBe(oracleExact(value, decimals));
      const [whole = '', frac = ''] = (exact as string).split('.');
      expect(BigInt(`${whole}${frac.padEnd(decimals, '0')}`), t).toBe(value);
      expect(/^(0|[1-9][0-9]*)(\.[0-9]*[1-9])?$/.test(exact as string), t).toBe(true);

      const compact = formatCompactUnits(value, decimals);
      expect(compact, t).toBeDefined();
      const { compact: text, isLossy } = compact as { compact: string; isLossy: boolean };
      expect(/[\p{Cc}\p{Cf}]|NaN|Infinity|e-/u.test(text), t).toBe(false);
      if (text.startsWith('<')) {
        // Tiny: strictly below 0.000001 and not zero.
        expect(isLossy, t).toBe(true);
        expect(value > 0n && value.toString().length <= decimals - 6, t).toBe(true);
      } else {
        const scale = decimals + 40;
        const shown = compactScaled(text, scale) as bigint;
        const real = value * 10n ** 40n;
        expect(shown <= real, `${t}: compact never overstates`).toBe(true);
        expect(isLossy, `${t}: lossy flag`).toBe(shown !== real);
        if (!isLossy && !text.includes('e+')) expect(text, t).toBe(exact);
      }
      // Oracle for the zero / tiny boundary, via digit counts.
      const expectTiny = value > 0n && decimals > 6 && value.toString().length <= decimals - 6;
      expect(text.startsWith('<'), t).toBe(expectTiny);
      expect(text === '0', t).toBe(value === 0n);
      // The amount builder agrees and keeps the integer exactly.
      const built = buildExactAmount(value, decimals, 'TKN');
      expect(built?.minorUnits, t).toBe(value);
      expect(built?.exact, t).toBe(exact);
    }
  });

  const HOSTILE = /[\p{Bidi_Control}\p{Default_Ignorable_Code_Point}\p{Co}\p{Cc}\p{Cs}\u{E0000}-\u{E007F}]/u;
  const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
  const PIECES: readonly string[] = [
    'A', 'B', 'U', 'S', 'D', 'C', 'e', 't', 'h', '0', '9', '$', '-', '.', ' ', '\n', '\t',
    String.fromCodePoint(0x200b), String.fromCodePoint(0x200d), String.fromCodePoint(0x200e), String.fromCodePoint(0x202e),
    String.fromCodePoint(0x2066), String.fromCodePoint(0x2069), String.fromCodePoint(0xfeff), String.fromCodePoint(0xe000),
    String.fromCodePoint(0xe0041), String.fromCodePoint(0x0007), String.fromCodePoint(0x0000), String.fromCodePoint(0x001b),
    String.fromCodePoint(0x007f), String.fromCodePoint(0x0085), String.fromCodePoint(0x0416), String.fromCodePoint(0x0391),
    String.fromCodePoint(0x1f600), String.fromCharCode(0xd800), String.fromCharCode(0xdc00), String.fromCodePoint(0x00e9),
  ];

  it(`hostile symbols never reach the output raw (${String(FORMAT_CASES / 3)} cases)`, () => {
    const rand = mulberry32(SEED ^ 0x1111);
    for (let i = 0; i < FORMAT_CASES / 3; i += 1) {
      const length = chance(rand, 0.1) ? 30 + int(rand, 40) : int(rand, 12);
      let raw = '';
      for (let k = 0; k < length; k += 1) raw += pick(rand, PIECES);
      const t = tag('symbol', i);
      generated += 1;
      const out = sanitizeSymbol(raw);
      if (out === undefined) continue;
      expect(HOSTILE.test(out.text), `${t}: hostile character in output`).toBe(false);
      expect(LONE_SURROGATE.test(out.text), `${t}: lone surrogate in output`).toBe(false);
      expect(out.text, t).toBe(out.text.trim());
      expect(out.text.length, t).toBeGreaterThan(0);
      expect(out.text.length, t).toBeLessThanOrEqual(32 * 12);
      if (HOSTILE.test(raw) || raw.length > 32 || raw.includes('\n') || raw.includes('\t')) expect(out.flagged, `${t}: must be flagged`).toBe(true);
    }
  });

  it(`masked output never contains a digit (${String(FORMAT_CASES / 3)} cases)`, () => {
    const rand = mulberry32(SEED ^ 0x2222);
    for (let i = 0; i < FORMAT_CASES / 3; i += 1) {
      const value = randBig(rand, int(rand, 257));
      const kind = int(rand, 3);
      const amount: ActivityAmount = kind === 0
        ? { kind: 'exact', ...(buildExactAmount(value, int(rand, 37), pick(rand, ['ETH', 'USDC', '1INCH', 'T0K3N'])) as object) } as ActivityAmount
        : kind === 1 ? unknownAssetAmount(value) : { kind: 'unknown' };
      const out = describeAmount(amount, { masked: true });
      generated += 1;
      expect(out.masked, tag('mask', i)).toBe(true);
      expect(JSON.stringify(out), tag('mask', i)).not.toMatch(/\p{Nd}/u);
      expect(describeAmount(amount).masked, tag('unmasked', i)).toBe(false);
    }
  });
});

// ---- mapper ---------------------------------------------------------------------------------------------------

const hexOk = (v: unknown, bytes: number): boolean => {
  if (typeof v !== 'string' || v.length !== 2 + bytes * 2 || v.slice(0, 2) !== '0x') return false;
  for (const c of v.slice(2)) if ('0123456789abcdef'.indexOf(c) < 0) return false;
  return true;
};
const digitsOk = (v: unknown): boolean => typeof v === 'string' && v.length >= 1 && v.length <= 16 && [...v].every((c) => c >= '0' && c <= '9') && (v === '0' || v[0] !== '0');
const posInt = (v: unknown): boolean => typeof v === 'number' && Number.isSafeInteger(v) && v > 0;
const msOk = (v: unknown): boolean => posInt(v) && (v as number) <= 8_640_000_000_000_000;
const amountOk = (v: unknown): boolean => typeof v === 'string' && v.length >= 1 && v.length <= 78 && [...v].every((c) => c >= '0' && c <= '9') &&
  v[0] !== '0' && BigInt(v) <= MAX_UINT256;

/** Differential oracle: would the shipped mapper accept this record, written without the mapper's tables or regexes. */
function oracleRecordOk(r: Record<string, unknown>, seller: string, chains: readonly number[]): boolean {
  const optional = (k: string, ok: (v: unknown) => boolean): boolean => r[k] === undefined || ok(r[k]);
  return r['version'] === 1 && typeof r['id'] === 'string' && r['id'].length >= 1 && r['id'].length <= 512 &&
    typeof r['sellerKeyId'] === 'string' && hexOk(`0x${r['sellerKeyId']}`, 32) && posInt(r['chainId']) &&
    hexOk(r['transactionHash'], 32) && digitsOk(r['blockNumber']) && hexOk(r['blockHash'], 32) && optional('blockTimestamp', digitsOk) &&
    typeof r['logIndex'] === 'number' && Number.isSafeInteger(r['logIndex']) && r['logIndex'] >= 0 && hexOk(r['stealthAddress'], 20) &&
    (r['asset'] === 'native' || hexOk(r['asset'], 20)) && amountOk(r['amountMinorUnits']) && typeof r['viewTagMatched'] === 'boolean' &&
    optional('invoiceDigest', (v) => hexOk(v, 32)) && msOk(r['recordedAt']) &&
    ['verified-at-scan', 'pending-at-scan', 'unverified-at-scan', 'invalidated-after-reorg'].includes(r['evidenceStatus'] as string) &&
    ['verified-router-scan', 'router-scan-candidate'].includes(r['evidenceSource'] as string) &&
    // The source couples a verified status to a verified scan and a pending one to a candidate scan.
    (r['evidenceStatus'] !== 'verified-at-scan' || r['evidenceSource'] === 'verified-router-scan') &&
    (r['evidenceStatus'] !== 'pending-at-scan' || r['evidenceSource'] === 'router-scan-candidate') &&
    optional('lateAcceptedAt', (v) => msOk(v) && r['invoiceDigest'] !== undefined && r['blockTimestamp'] !== undefined && r['evidenceSource'] === 'verified-router-scan') &&
    optional('provenance', (v) => v === 'live-scan' || v === 'imported-history') &&
    Object.keys(r).every((k) => RECORD_KEYS.includes(k)) &&
    r['id'] === `${String(r['sellerKeyId'])}:${String(r['chainId'])}:${String(r['transactionHash'])}:${String(r['stealthAddress'])}:${String(r['blockHash'])}:${String(r['logIndex'])}` &&
    r['sellerKeyId'] === seller && chains.includes(r['chainId'] as number);
}
const RECORD_KEYS = ['version', 'id', 'sellerKeyId', 'chainId', 'transactionHash', 'blockNumber', 'blockHash', 'logIndex', 'stealthAddress', 'asset',
  'amountMinorUnits', 'viewTagMatched', 'invoiceDigest', 'blockTimestamp', 'recordedAt', 'evidenceStatus', 'evidenceSource', 'lateAcceptedAt', 'provenance'];
const ATTEMPT_KEYS = ['id', 'key', 'chainId', 'account', 'kind', 'createdAt', 'status', 'hash', 'txDigest', 'nonce', 'replacements'];

function oracleAttemptOk(a: Record<string, unknown>, account: string, chains: readonly number[]): boolean {
  const uuidish = typeof a['id'] === 'string' && a['id'].length === 36 && [...a['id']].every((c) => '0123456789abcdef-'.includes(c));
  const submitted = a['status'] === 'submitted';
  const hashOk = submitted ? hexOk(a['hash'], 32) : a['hash'] === undefined;
  const nonceOk = a['nonce'] === undefined || (submitted && typeof a['nonce'] === 'number' && Number.isSafeInteger(a['nonce']) && a['nonce'] >= 0);
  let repOk = a['replacements'] === undefined;
  if (!repOk && a['nonce'] !== undefined && Array.isArray(a['replacements'])) {
    const reps = a['replacements'] as unknown[];
    repOk = reps.length >= 1 && reps.length <= 8 && reps.every((h) => hexOk(h, 32)) && new Set(reps).size === reps.length && !reps.includes(a['hash']);
  }
  return uuidish && hexOk(a['key'], 32) && posInt(a['chainId']) && hexOk(a['account'], 20) &&
    ['payment', 'approval', 'registry', 'transaction'].includes(a['kind'] as string) && msOk(a['createdAt']) &&
    (a['status'] === 'submitted' || a['status'] === 'unknown') && hashOk && (a['txDigest'] === undefined || hexOk(a['txDigest'], 32)) && nonceOk && repOk &&
    Object.keys(a).every((k) => ATTEMPT_KEYS.includes(k)) && a['account'] === account && chains.includes(a['chainId'] as number);
}

const THROWING = { get [Symbol.toPrimitive](): never { throw new Error('boom'); } };
const HOSTILE_VALUES: readonly unknown[] = [
  undefined, null, Number.NaN, Infinity, -Infinity, -1, 0, 1, 1.5, 2 ** 53, -0, '', ' ', '0', '-5', '1e5', '0x', '0X1', 'x'.repeat(300), '9'.repeat(79),
  '١٢٣', '5\n', true, false, 5n, {}, [], [1], () => 1, Symbol('s'), new String('5'), THROWING, Object.create(null), new Date(0), /x/,
];

function genRecord(rand: Rand): Record<string, unknown> {
  const chainId = pick(rand, [SEPOLIA, BASE_SEPOLIA, 999_999, 1]);
  const evidence = pick(rand, [
    ['verified-at-scan', 'verified-router-scan'], ['pending-at-scan', 'router-scan-candidate'], ['unverified-at-scan', 'verified-router-scan'],
    ['unverified-at-scan', 'router-scan-candidate'], ['invalidated-after-reorg', 'verified-router-scan'],
  ] as const);
  const rec: Record<string, unknown> = {
    ...validRecord({
      chainId, transactionHash: randHex(rand, 32), blockHash: randHex(rand, 32), stealthAddress: randHex(rand, 20), logIndex: int(rand, 500),
      blockNumber: String(int(rand, 1e9)), asset: pick(rand, ['native', SEPOLIA_USDC, randHex(rand, 20)]),
      amountMinorUnits: (randBig(rand, 1 + int(rand, 256)) || 1n).toString(), recordedAt: 1 + int(rand, 2 ** 40), viewTagMatched: chance(rand, 0.5),
      evidenceStatus: evidence[0], evidenceSource: evidence[1],
      ...(chance(rand, 0.7) ? { blockTimestamp: chance(rand, 0.1) ? '9999999999999999' : String(int(rand, 2 ** 31)) } : {}),
      ...(chance(rand, 0.4) ? { invoiceDigest: randHex(rand, 32) } : {}),
    }),
  };
  if (!('blockTimestamp' in rec) || chance(rand, 0.3)) delete rec['blockTimestamp'];
  if (chance(rand, 0.3)) rec['provenance'] = pick(rand, ['live-scan', 'imported-history']);
  // Valid or not depending on the other fields (needs an invoice digest, a block time and a verified scan).
  if (chance(rand, 0.2)) rec['lateAcceptedAt'] = 1 + int(rand, 2 ** 40);
  rec['id'] = recordId(rec as never);
  return rec;
}

const MAP_CTX: MapContext = (() => {
  const made = createMapContext({ scope: { sellerKeyId: SELLER, account: ACCOUNT, chainIds: [SEPOLIA, BASE_SEPOLIA, 999_999] } });
  if (!made.ok) throw new Error('scope');
  return made.ctx;
})();

function snapshotOf(value: unknown): string {
  return JSON.stringify(value, (_k, v: unknown) => (typeof v === 'bigint' ? `${v.toString()}n` : v));
}

describe('mapper fuzz', () => {
  it(`reconciliation records: no throw, differential validity, exact money, status table (${String(MAPPER_CASES / 2)} cases)`, () => {
    const rand = mulberry32(SEED ^ 0x3333);
    let accepted = 0;
    let rejected = 0;
    let finalized = 0;
    for (let i = 0; i < MAPPER_CASES / 2; i += 1) {
      const rec = genRecord(rand);
      const mutate = chance(rand, 0.6);
      if (mutate) {
        const keys = Object.keys(rec);
        rec[pick(rand, keys)] = pick(rand, HOSTILE_VALUES);
        if (chance(rand, 0.2)) delete rec[pick(rand, keys)];
        if (chance(rand, 0.1)) rec['extra'] = 1;
        if (chance(rand, 0.1)) {
          const hex = pick(rand, ['transactionHash', 'blockHash', 'stealthAddress', 'asset', 'invoiceDigest', 'sellerKeyId']);
          if (typeof rec[hex] === 'string' && /[a-f]/.test(rec[hex])) rec[hex] = (rec[hex]).replace(/^0x/, '0x').toUpperCase().replace(/^0X/, '0x');
        }
      }
      generated += 1;
      const t = tag('record', i);
      const finalSet = new Set<string>();
      if (typeof rec['transactionHash'] === 'string' && typeof rec['chainId'] === 'number' && chance(rand, 0.5)) finalSet.add(finalityKey(rec['chainId'], rec['transactionHash']));
      const made = createMapContext({ scope: { sellerKeyId: SELLER, chainIds: [SEPOLIA, BASE_SEPOLIA, 999_999] }, verifiedFinalTx: finalSet });
      const ctx = made.ok ? made.ctx : MAP_CTX;
      const before = chance(rand, 0.2) ? snapshotOf(rec) : undefined;
      let result: ReturnType<typeof rowFromReconciliationRecord> | undefined;
      expect(() => { result = rowFromReconciliationRecord(rec, ctx); }, t).not.toThrow();
      if (before !== undefined) expect(snapshotOf(rec), `${t}: source altered`).toBe(before);
      const expectOk = (() => { try { return oracleRecordOk(rec, SELLER, [SEPOLIA, BASE_SEPOLIA, 999_999]); } catch { return false; } })();
      expect(result?.ok, `${t}: differential validity`).toBe(expectOk);
      if (result === undefined || !result.ok) {
        rejected += 1;
        expect(['not-an-object', 'unreadable', 'invalid-field', 'out-of-scope'], t).toContain(result?.reason);
        continue;
      }
      accepted += 1;
      const row = result.row;
      if (row.status === 'finalized') finalized += 1;
      expect(ACTIVITY_STATUSES, t).toContain(row.status);
      const evidence = rec['evidenceStatus'] as string;
      const eligible = finalSet.size > 0 && evidence === 'verified-at-scan' && rec['evidenceSource'] === 'verified-router-scan' && rec['provenance'] !== 'imported-history';
      const base: Record<string, ActivityStatus> = { 'verified-at-scan': 'observed', 'pending-at-scan': 'pending', 'unverified-at-scan': 'unverified', 'invalidated-after-reorg': 'needs-reconciliation' };
      expect(row.status, `${t}: status`).toBe(eligible ? 'finalized' : base[evidence]);
      const minor = BigInt(rec['amountMinorUnits'] as string);
      if (row.amount.kind === 'exact') {
        expect(row.amount.minorUnits, t).toBe(minor);
        expect(row.amount.exact, t).toBe(oracleExact(minor, row.amount.decimals));
      } else {
        expect(row.amount.kind, t).toBe('unknown-asset');
        expect(row.amount.kind === 'unknown-asset' ? row.amount.minorUnits : -1n, t).toBe(minor);
        expect('decimals' in row.amount, `${t}: invented decimals`).toBe(false);
      }
      expect(row.txRef, t).toBe((rec['transactionHash'] as string).toLowerCase());
      expect(row.ordinal, t).toBe(rec['logIndex']);
      expect(row.fee, t).toEqual({ kind: 'not-applicable' });
      expect(row.scopeKey, t).toBe(ctx.scope.key);
      const stamp = rec['blockTimestamp'];
      if (stamp === undefined) expect(row.time, t).toEqual({ kind: 'recorded', ms: rec['recordedAt'] });
      else if (BigInt(stamp as string) <= 8_640_000_000_000n) expect(row.time, t).toEqual({ kind: 'block', seconds: Number(stamp) });
      else expect(row.time, t).toEqual({ kind: 'unknown' });
    }
    // The generator must exercise both outcomes, otherwise the differential check proves little.
    expect(accepted, `seed=${String(SEED)} accepted records`).toBeGreaterThan(1000);
    expect(rejected, `seed=${String(SEED)} rejected records`).toBeGreaterThan(1000);
    expect(finalized, `seed=${String(SEED)} finalized only via the explicit input`).toBeGreaterThan(0);
  });

  const KNOWN_STATES = ['no-hash', 'not-found', 'pending', 'confirmed', 'reverted', 'mismatch', 'replaced', 'nonce-consumed', 'rpc-error'] as const;
  const ORACLE: Record<(typeof KNOWN_STATES)[number], ActivityStatus> = {
    'no-hash': 'unknown', 'not-found': 'unknown', pending: 'pending', confirmed: 'confirmed', reverted: 'failed', mismatch: 'needs-reconciliation',
    replaced: 'needs-reconciliation', 'nonce-consumed': 'needs-reconciliation', 'rpc-error': 'unknown',
  };
  function oracleAttemptStatus(hasHash: boolean, res: unknown): ActivityStatus {
    if (res === undefined) return hasHash ? 'submitted' : 'unknown';
    let state: unknown;
    let reorged: unknown;
    try { if (typeof res === 'object' && res !== null) { state = (res as Record<string, unknown>)['state']; reorged = (res as Record<string, unknown>)['reorged']; } } catch { state = undefined; }
    if (typeof state !== 'string' || !(KNOWN_STATES as readonly string[]).includes(state)) return 'unknown';
    if (!hasHash || state === 'no-hash') return 'unknown';
    if (state === 'not-found' || state === 'pending') {
      if (typeof reorged !== 'boolean') return 'unknown';
      if (reorged) return 'needs-reconciliation';
    }
    return ORACLE[state as (typeof KNOWN_STATES)[number]];
  }

  it(`wallet attempts: no throw, differential validity, amount always unknown, status oracle (${String(MAPPER_CASES / 2)} cases)`, () => {
    const rand = mulberry32(SEED ^ 0x4444);
    let accepted = 0;
    let rejected = 0;
    const seen = new Set<ActivityStatus>();
    for (let i = 0; i < MAPPER_CASES / 2; i += 1) {
      const submitted = chance(rand, 0.8);
      const hash = randHex(rand, 32);
      const nonce = chance(rand, 0.5) ? int(rand, 1000) : undefined;
      const attempt: Record<string, unknown> = {
        id: pick(rand, ['123e4567-e89b-12d3-a456-426614174000', '00000000-0000-0000-0000-000000000000', 'abcdefab-cdef-abcd-efab-cdefabcdefab']),
        key: randHex(rand, 32), chainId: pick(rand, [SEPOLIA, BASE_SEPOLIA, 999_999, 1]), account: ACCOUNT,
        kind: pick(rand, ['payment', 'approval', 'registry', 'transaction']), createdAt: 1 + int(rand, 2 ** 40), status: submitted ? 'submitted' : 'unknown',
        ...(submitted ? { hash, ...(nonce === undefined ? {} : { nonce, ...(chance(rand, 0.4) ? { replacements: [randHex(rand, 32)] } : {}) }) } : {}),
        ...(chance(rand, 0.3) ? { txDigest: randHex(rand, 32) } : {}),
      };
      if (chance(rand, 0.6)) {
        const keys = Object.keys(attempt);
        attempt[pick(rand, keys)] = pick(rand, HOSTILE_VALUES);
        if (chance(rand, 0.2)) delete attempt[pick(rand, keys)];
        if (chance(rand, 0.1)) attempt['extra'] = 1;
        if (chance(rand, 0.1) && typeof attempt['hash'] === 'string') attempt['hash'] = `0x${(attempt['hash']).slice(2).toUpperCase()}`;
      }
      let res: unknown;
      const roll = rand();
      if (roll < 0.2) res = undefined;
      else if (roll < 0.7) {
        const state = pick(rand, KNOWN_STATES);
        res = resolution(state, state === 'pending' || state === 'not-found' ? { reorged: chance(rand, 0.3) } : {});
      } else if (roll < 0.85) res = pick(rand, HOSTILE_VALUES);
      else res = { state: pick(rand, [...KNOWN_STATES, 'bogus', '__proto__', 7, null, undefined]), ...(chance(rand, 0.5) ? { reorged: pick(rand, [true, false, 'yes', 0, null]) } : {}) };
      generated += 1;
      const t = tag('attempt', i);
      let result: ReturnType<typeof rowFromWalletAttempt> | undefined;
      expect(() => { result = rowFromWalletAttempt(attempt, res, MAP_CTX); }, t).not.toThrow();
      const expectOk = (() => { try { return oracleAttemptOk(attempt, ACCOUNT, [SEPOLIA, BASE_SEPOLIA, 999_999]); } catch { return false; } })();
      expect(result?.ok, `${t}: differential validity`).toBe(expectOk);
      if (result === undefined || !result.ok) { rejected += 1; continue; }
      accepted += 1;
      const row: ActivityRow = result.row;
      seen.add(row.status);
      expect(row.amount, `${t}: an outgoing amount is never derived`).toEqual({ kind: 'unknown' });
      expect(row.fee, t).toEqual({ kind: 'not-recorded' });
      expect(row.invoiceRef, t).toBeUndefined();
      expect(row.privacyMode, t).toBe('unknown');
      expect(row.time, t).toEqual({ kind: 'recorded', ms: attempt['createdAt'] });
      expect(row.status, `${t}: status`).toBe(oracleAttemptStatus(attempt['hash'] !== undefined, res));
      expect(row.status, t).not.toBe('finalized');
      expect(row.statusSource.kind, t).toBe('wallet-attempt');
    }
    expect(accepted, `seed=${String(SEED)} accepted attempts`).toBeGreaterThan(1000);
    expect(rejected, `seed=${String(SEED)} rejected attempts`).toBeGreaterThan(1000);
    for (const status of ['submitted', 'pending', 'confirmed', 'failed', 'unknown', 'needs-reconciliation'] as const) expect(seen.has(status), `seed=${String(SEED)} never saw ${status}`).toBe(true);
    expect(seen.has('finalized')).toBe(false);
  });
});

// ---- query ----------------------------------------------------------------------------------------------------

const hashN = (n: number): string => `0x${n.toString(16).padStart(64, '0')}`;
const TX_POOL: readonly (string | undefined)[] = [undefined, hashN(0xa1), hashN(0xb2), hashN(0xc3), hashN(0xa1b2), hashN(0xfff)];
const INVOICE_POOL: readonly (string | undefined)[] = [undefined, undefined, hashN(0xd4), hashN(0x1234)];
const ASSET_POOL: readonly (string | undefined)[] = [undefined, 'native', SEPOLIA_USDC, `0x${'ab'.repeat(20)}`];

function genRows(rand: Rand, count: number): ActivityRow[] {
  return Array.from({ length: count }, (_, i) => {
    const kind = int(rand, 5);
    const time: ActivityRow['time'] = kind === 0 ? { kind: 'unknown' } : kind <= 2 ? { kind: 'block', seconds: int(rand, 8) * 100 } : { kind: 'recorded', ms: int(rand, 8) * 100_000 + int(rand, 1000) };
    return makeRow({
      id: chance(rand, 0.04) ? 'dup' : `r${String(i)}`, chainId: pick(rand, [1, 2, 3]), txRef: pick(rand, TX_POOL), invoiceRef: pick(rand, INVOICE_POOL),
      ordinal: pick(rand, [undefined, 0, 1, 2]), assetKey: pick(rand, ASSET_POOL), direction: pick(rand, ['incoming', 'outgoing'] as const),
      status: pick(rand, ACTIVITY_STATUSES), privacyMode: pick(rand, ['stealth', 'standard', 'unknown'] as const), time,
    });
  });
}

function genQuery(rand: Rand): { query: ActivityQuery; options: QueryOptions; expectedIssue: string | null } {
  const query: Record<string, unknown> = {};
  let expectedIssue: string | null = null;
  const subset = <T,>(xs: readonly T[]): T[] => xs.filter(() => chance(rand, 0.4));
  let malformed = false;
  // An unknown filter value is a malformed query (issue 'invalid-query'), injected rarely so most queries stay valid.
  const withBogus = <T,>(xs: readonly T[], bogus: T): T[] => {
    const picked = subset(xs);
    if (chance(rand, 0.06)) { picked.push(bogus); malformed = true; }
    return picked;
  };
  if (chance(rand, 0.35)) query['directions'] = withBogus(['incoming', 'outgoing'], 'sideways');
  if (chance(rand, 0.35)) query['chainIds'] = withBogus([1, 2, 3, 4], 1.5);
  if (chance(rand, 0.35)) query['statuses'] = withBogus([...ACTIVITY_STATUSES], 'bogus');
  if (chance(rand, 0.35)) query['privacyModes'] = withBogus(['stealth', 'standard', 'unknown'], 'other');
  if (chance(rand, 0.35)) query['assets'] = withBogus(['native', 'NATIVE', SEPOLIA_USDC.toUpperCase().replace('0X', '0x'), `0x${'ab'.repeat(20)}`], 'bogus');
  if (chance(rand, 0.45)) {
    const lo = chance(rand, 0.7) ? int(rand, 9) * 100 : undefined;
    const hi = chance(rand, 0.7) ? int(rand, 9) * 100 : undefined;
    query['dateRange'] = { ...(lo === undefined ? {} : { fromSeconds: lo }), ...(hi === undefined ? {} : { toSeconds: hi }) };
    if (lo !== undefined && hi !== undefined && lo > hi) expectedIssue = 'invalid-date-range';
  }
  if (chance(rand, 0.45)) {
    const fragments = ['a1', 'A1', '0xa1', 'B2', 'c3', 'a1b2', 'ffff', 'd4', '0x1234', '1234', '  b2 ', '', '0x', 'zz', '*', '.', 'a b', hashN(0xa1), hashN(0xd4).toUpperCase().replace('0X', '0x')];
    query['text'] = pick(rand, fragments);
    if (chance(rand, 0.03) && expectedIssue === null) { query['text'] = 'a'.repeat(131 + int(rand, 20)); expectedIssue = 'text-too-long'; }
  }
  if (malformed) expectedIssue = 'invalid-query';
  const options: Record<string, unknown> = {};
  if (chance(rand, 0.3)) options['maxRows'] = 1 + int(rand, 12);
  if (chance(rand, 0.3)) options['order'] = pick(rand, ['newest-first', 'oldest-first']);
  if (chance(rand, 0.3)) options['dateClock'] = pick(rand, ['any', 'block', 'recorded']);
  return { query, options, expectedIssue };
}

/** Naive oracle: one pass of plain conditions and a tuple sort. */
function oracleQuery(rows: readonly ActivityRow[], query: ActivityQuery, options: QueryOptions): {
  ids: string[]; matched: number; unknownTime: number; unknownAsset: number; otherClock: number;
} {
  const q = query as Record<string, unknown[] | { fromSeconds?: number; toSeconds?: number } | string | undefined>;
  const dirs = q['directions'] as string[] | undefined;
  const chains = q['chainIds'] as number[] | undefined;
  const statuses = q['statuses'] as string[] | undefined;
  const modes = q['privacyModes'] as string[] | undefined;
  const assets = (q['assets'] as string[] | undefined)?.map((a) => a.toLowerCase());
  const range = q['dateRange'] as { fromSeconds?: number; toSeconds?: number } | undefined;
  const lowered = ((q['text'] as string | undefined) ?? '').trim().toLowerCase();
  const needle = lowered.slice(0, 2) === '0x' ? lowered.slice(2) : lowered;
  const clock = options.dateClock ?? 'any';
  let unknownTime = 0;
  let unknownAsset = 0;
  let otherClock = 0;
  const kept: { row: ActivityRow; ms: number | undefined }[] = [];
  for (const row of rows) {
    const ms = row.time.kind === 'block' ? row.time.seconds * 1000 : row.time.kind === 'recorded' ? row.time.ms : undefined;
    const secs = ms === undefined ? undefined : Math.floor(ms / 1000);
    const base = (dirs === undefined || dirs.length === 0 || dirs.includes(row.direction)) &&
      (chains === undefined || chains.length === 0 || chains.includes(row.chainId)) &&
      (statuses === undefined || statuses.length === 0 || statuses.includes(row.status)) &&
      (modes === undefined || modes.length === 0 || modes.includes(row.privacyMode)) &&
      (needle === '' || (row.txRef ?? '').slice(2).includes(needle) && row.txRef !== undefined || (row.invoiceRef ?? '').slice(2).includes(needle) && row.invoiceRef !== undefined);
    if (!base) continue;
    // Blockers: limitations that exclude a row only because the source does not say enough. A real mismatch drops the row
    // outright; a row with exactly one blocker is counted in that blocker's bucket; with none it is kept.
    const blockers: string[] = [];
    if (assets !== undefined && assets.length > 0) {
      if (row.assetKey === undefined) blockers.push('asset');
      else if (!assets.includes(row.assetKey)) continue;
    }
    if (range !== undefined && (range.fromSeconds !== undefined || range.toSeconds !== undefined)) {
      if (secs === undefined) blockers.push('time');
      else {
        if (range.fromSeconds !== undefined && secs < range.fromSeconds) continue;
        if (range.toSeconds !== undefined && secs > range.toSeconds) continue;
        if (clock !== 'any' && row.time.kind !== clock) blockers.push('clock');
      }
    }
    if (blockers.length === 0) kept.push({ row, ms });
    else if (blockers.length === 1) {
      if (blockers[0] === 'asset') unknownAsset += 1;
      else if (blockers[0] === 'time') unknownTime += 1;
      else otherClock += 1;
    }
  }
  const sign = (options.order ?? 'newest-first') === 'newest-first' ? -1 : 1;
  const keyOf = (e: { row: ActivityRow; ms: number | undefined }): (string | number)[] => [
    e.ms === undefined ? 1 : 0, e.ms === undefined ? 0 : sign * e.ms, e.row.chainId, e.row.txRef === undefined ? 1 : 0, e.row.txRef ?? '',
    e.row.ordinal === undefined ? 1 : 0, e.row.ordinal ?? 0, e.row.id,
  ];
  kept.sort((x, y) => {
    const a = keyOf(x);
    const b = keyOf(y);
    for (let k = 0; k < a.length; k += 1) {
      const av = a[k] as string | number;
      const bv = b[k] as string | number;
      if (av < bv) return -1;
      if (av > bv) return 1;
    }
    return 0;
  });
  const cap = options.maxRows ?? MAX_ACTIVITY_ROWS;
  return { ids: kept.slice(0, cap).map((e) => e.row.id), matched: kept.length, unknownTime, unknownAsset, otherClock };
}

describe('query fuzz', () => {
  it(`matches a naive oracle, is a permutation, and is stable under input order (${String(QUERY_CASES)} cases)`, () => {
    const rand = mulberry32(SEED ^ 0x5555);
    let nonEmpty = 0;
    let refusedCount = 0;
    let truncatedCount = 0;
    for (let i = 0; i < QUERY_CASES; i += 1) {
      const rows = genRows(rand, int(rand, 41));
      const { query, options, expectedIssue } = genQuery(rand);
      generated += 1;
      const t = `${tag('query', i)} query=${JSON.stringify(query)} options=${JSON.stringify(options)}`;
      let result: ReturnType<typeof applyActivityQuery> | undefined;
      expect(() => { result = applyActivityQuery(rows, query, options); }, t).not.toThrow();
      const out = result as ReturnType<typeof applyActivityQuery>;
      expect(out.totalCount, t).toBe(rows.length);
      if (expectedIssue !== null) {
        expect(out.issue, t).toBe(expectedIssue);
        expect(out.rows, t).toEqual([]);
        expect(out.emptyKind, t).toBeNull();
        refusedCount += 1;
        continue;
      }
      expect(out.issue, t).toBeNull();
      if (out.rows.length > 0) nonEmpty += 1;
      if (out.truncated) truncatedCount += 1;
      const oracle = oracleQuery(rows, query, options);
      expect(out.rows.map((r) => r.id), `${t}: order`).toEqual(oracle.ids);
      expect(out.matchedCount, t).toBe(oracle.matched);
      expect(out.excludedUnknownTime, `${t}: unknown time`).toBe(oracle.unknownTime);
      expect(out.excludedUnknownAsset, `${t}: unknown asset`).toBe(oracle.unknownAsset);
      expect(out.excludedOtherClock, `${t}: other clock`).toBe(oracle.otherClock);
      expect(out.truncated, t).toBe(oracle.matched > oracle.ids.length);
      expect(out.truncatedCount, t).toBe(oracle.matched - oracle.ids.length);
      expect(out.emptyKind, t).toBe(rows.length === 0 ? 'empty-history' : oracle.matched === 0 ? 'no-matches' : null);
      // Output is a sub-multiset of the input (same objects), and the input is untouched.
      const pool = new Set(rows);
      expect(out.rows.every((r) => pool.has(r)), `${t}: foreign row`).toBe(true);
      expect(new Set(out.rows).size, t).toBe(out.rows.length);
      // Stable under a permutation of the input.
      const shuffled = [...rows];
      for (let k = shuffled.length - 1; k > 0; k -= 1) {
        const j = int(rand, k + 1);
        [shuffled[k], shuffled[j]] = [shuffled[j] as ActivityRow, shuffled[k] as ActivityRow];
      }
      expect(applyActivityQuery(shuffled, query, options).rows.map((r) => r.id), `${t}: permutation`).toEqual(out.rows.map((r) => r.id));
    }
    expect(nonEmpty, `seed=${String(SEED)} non-empty results`).toBeGreaterThan(2000);
    expect(refusedCount, `seed=${String(SEED)} refused queries`).toBeGreaterThan(50);
    expect(truncatedCount, `seed=${String(SEED)} truncated results`).toBeGreaterThan(50);
  });
});

describe('scope fuzz', () => {
  it('random switch/accept sequences never accept another scope or a non-newer generation', () => {
    const rand = mulberry32(SEED ^ 0x6666);
    const scopes = ['scope-a', 'scope-b', 'scope-c'];
    for (let run = 0; run < 400; run += 1) {
      let shown: HistorySnapshot = { scopeKey: 'scope-a', generation: 0, rows: [] };
      let minted = 0;
      const issued: HistorySnapshot[] = [];
      for (let step = 0; step < 25; step += 1) {
        generated += 1;
        const t = `${tag('scope', run)} step=${String(step)}`;
        const action = rand();
        if (action < 0.25) {
          minted += 1;
          const target = pick(rand, scopes);
          const switched = switchScope(shown, target, minted);
          expect(switched.accepted, t).toBe(true);
          if (switched.accepted) shown = switched.snapshot;
        } else if (action < 0.6) {
          minted += 1;
          issued.push({ scopeKey: pick(rand, scopes), generation: minted, rows: [makeRow({ id: `row${String(minted)}`, scopeKey: 'x' })] });
        } else if (issued.length > 0) {
          const incoming = issued.splice(int(rand, issued.length), 1)[0] as HistorySnapshot;
          const withRows = { ...incoming, rows: incoming.rows.map((r) => ({ ...r, scopeKey: chance(rand, 0.05) ? 'other' : incoming.scopeKey })) };
          const consistent = withRows.rows.every((r) => r.scopeKey === withRows.scopeKey);
          const expected = incoming.scopeKey === shown.scopeKey && incoming.generation > shown.generation && consistent;
          const result = acceptSnapshot(shown, withRows);
          expect(result.accepted, `${t}: expected ${String(expected)}`).toBe(expected);
          if (result.accepted) {
            expect(result.snapshot.scopeKey, t).toBe(shown.scopeKey);
            shown = result.snapshot;
          }
        }
        expect(shown.rows.every((r) => r.scopeKey === shown.scopeKey), `${t}: foreign row displayed`).toBe(true);
      }
    }
  });
});

describe('fuzz volume', () => {
  it('generated at least 25,000 cases', () => {
    process.stdout.write(`activity fuzz: seed=${String(SEED)} cases=${String(generated)}\n`);
    expect(generated).toBeGreaterThanOrEqual(25_000);
  });
});
