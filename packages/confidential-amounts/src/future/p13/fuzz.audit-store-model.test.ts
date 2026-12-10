/**
 * Audit model-based stateful fuzz (2026-12-09) of `ConfidentialRecordStore` with fast-check commands:
 * create / review / authorize / submit with and without a hash / unknown / verify / revert / reorg / cancel,
 * stale-revision writes, reconcile after reload, export, re-import, import into a second device, claim-salt removal
 * and restart (a new store instance on the same storage), in random interleavings, with a record cap of 3.
 *
 * The model restates the documented rules (lifecycle table, P13-45 one hash one record, P13-46 claim salt, cap,
 * create-after-seen refusal) and predicts every outcome code. After every command the real storage is checked:
 * - one record per id and no lost records (list equals the model, nothing corrupt);
 * - revisions and states equal the model (monotonic state machine);
 * - no transaction hash is held by two stored records, and claim keys equal the model's claims;
 * - only record keys, claim keys and the salt key exist; claim keys are never overwritten; the stored salt value never
 *   changes while claims exist;
 * - the salt (hex or base64url) and the transaction hashes appear in no key name, no stored value and no backup.
 * Synthetic records, in-memory storage, AES-GCM sealer; no network.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { encodeBase64Url } from '@ghostpay/invoice-schema';
import { P13Error } from './errors.js';
import { assetDigest } from './asset.js';
import { createAesGcmSealer, generateRecordKey, type RecordSealer } from './cipher.js';
import { CTM_ASSET, NOW } from './fixtures.testutil.js';
import { amountsFromGross, type ConfidentialRecordV1 } from './record.js';
import { ConfidentialRecordStore, createMemoryKv, type BackupV1, type RecordPatch } from './store.js';
import { auditAssertAsync, auditRuns, auditTimeout } from '../../audit-fuzz.testutil.js';

const NS = 'p13:audit-model:eip155-31337';
const SALT_KEY = `${NS}/claim-salt`;
const IDS = ['a1', 'b2', 'c3', 'd4'].map((p) => p.repeat(16));
const TXS = ['11', '22', '33'].map((p) => `0x${p.repeat(32)}`);
const CAP = 3;
type State = 'prepared' | 'reviewed' | 'authorized' | 'submitted' | 'unknown' | 'verified' | 'reverted' | 'cancelled';
/** Lifecycle restated from DEVIATIONS P13-12 / lifecycle docs. */
const NEXT: Record<State, State[]> = {
  prepared: ['reviewed', 'cancelled'],
  reviewed: ['authorized', 'prepared', 'cancelled'],
  authorized: ['submitted'],
  submitted: ['unknown', 'verified', 'reverted'],
  unknown: ['unknown', 'verified', 'reverted', 'submitted'],
  verified: ['submitted'],
  reverted: ['submitted'],
  cancelled: [],
};
type Op = 'review' | 'authorize' | 'unreview' | 'cancel' | 'submit-tx' | 'submit' | 'unknown-tx' | 'unknown' | 'verify' | 'revert' | 'verify-notx';
const OPS: Op[] = ['review', 'authorize', 'unreview', 'cancel', 'submit-tx', 'submit', 'unknown-tx', 'unknown', 'verify', 'revert', 'verify-notx'];
const TARGET: Record<Op, State> = {
  review: 'reviewed', authorize: 'authorized', unreview: 'prepared', cancel: 'cancelled', 'submit-tx': 'submitted', submit: 'submitted',
  'unknown-tx': 'unknown', unknown: 'unknown', verify: 'verified', revert: 'reverted', 'verify-notx': 'verified',
};

function newRecord(id: string, epoch: number): ConfidentialRecordV1 {
  return {
    schema: 'ghostpay.confidential-record/v1',
    recordId: id,
    revision: 1,
    state: 'prepared',
    protocolId: 'ctm-cleartext',
    asset: CTM_ASSET,
    assetDigest: assetDigest(CTM_ASSET),
    invoiceDigest: `keccak256:${id.slice(0, 2).repeat(32)}`,
    planDigest: `sha256:${id.slice(0, 2).repeat(32)}`,
    feePolicy: 'seller_pays',
    amounts: amountsFromGross(15_000_037n),
    sessionEpoch: epoch,
    createdAt: NOW,
    updatedAt: NOW,
  };
}

function patchFor(op: Op, tx: string, at: number): RecordPatch {
  const state = TARGET[op];
  switch (op) {
    case 'submit-tx':
    case 'unknown-tx':
      return { state, updatedAt: at, evidence: { txHash: tx } };
    case 'verify':
      return { state, updatedAt: at, evidence: { txHash: tx, reason: 'delivered' } };
    case 'revert':
      return { state, updatedAt: at, evidence: { txHash: tx, reason: 'reverted' } };
    case 'verify-notx':
      return { state, updatedAt: at, evidence: { reason: 'delivered' } };
    default:
      return { state, updatedAt: at };
  }
}

interface MRec {
  state: State;
  revision: number;
  tx: string | undefined;
  updatedAt: number;
  epoch: number;
}
interface Model {
  recs: Map<string, MRec>;
  claims: Map<string, string>;
  seen: Set<string>;
  saltStored: number | undefined;
  instSalt: number | undefined;
  nextSalt: number;
  clock: number;
  backups: { backup: BackupV1; txs: number; ids: string[] }[];
}
interface Real {
  kv: ReturnType<typeof createMemoryKv>;
  store: ConfidentialRecordStore;
  sealer: RecordSealer;
  saltBytes: Map<number, string>;
  claimBytes: Map<string, string>;
  stats: Map<string, number>;
}

async function code(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return 'ok';
  } catch (e) {
    if (e instanceof P13Error) return e.code;
    throw e;
  }
}
const bump = (r: Real, k: string): void => void r.stats.set(k, (r.stats.get(k) ?? 0) + 1);

/** Model of the salt step of a claim (P13-46). Returns false when the claim must fail closed. */
function modelSalt(m: Model): boolean {
  if (m.saltStored !== undefined) {
    if (m.instSalt === undefined) m.instSalt = m.saltStored;
    return m.instSalt === m.saltStored;
  }
  if (m.instSalt !== undefined) {
    m.saltStored = m.instSalt; // put back the same salt
    return true;
  }
  if (m.claims.size > 0) return false; // claim keys without a salt: refuse
  m.saltStored = m.instSalt = m.nextSalt++;
  return true;
}

async function invariants(m: Model, r: Real): Promise<void> {
  // Keys: only records, claims and the salt.
  const keys = [...r.kv.raw.keys()];
  const recordKeys = keys.filter((k) => /^p13:audit-model:eip155-31337\/[0-9a-f]{32}$/.test(k));
  const claimKeys = keys.filter((k) => /^p13:audit-model:eip155-31337\/tx-[0-9a-f]{64}$/.test(k));
  const saltKeys = keys.filter((k) => k === SALT_KEY);
  expect(recordKeys.length + claimKeys.length + saltKeys.length).toBe(keys.length);
  expect(recordKeys.length).toBe(m.recs.size);
  expect(claimKeys.length).toBe(m.claims.size);
  expect(saltKeys.length === 1).toBe(m.saltStored !== undefined);
  // Claim keys never overwritten.
  for (const k of claimKeys) {
    const v = encodeBase64Url(r.kv.raw.get(k) as Uint8Array);
    const prev = r.claimBytes.get(k);
    if (prev === undefined) r.claimBytes.set(k, v);
    else expect(v).toBe(prev);
  }
  // Salt value per salt identity never changes; claims exist only under the stored salt.
  let saltHex: string | undefined;
  if (m.saltStored !== undefined) {
    const env = r.kv.raw.get(SALT_KEY) as Uint8Array;
    const value = await r.sealer.open(new TextEncoder().encode(`GhostPay/p13/tx-claim-salt/v1\n${SALT_KEY}`), env);
    expect(value.length).toBe(32);
    saltHex = Buffer.from(value).toString('hex');
    const known = r.saltBytes.get(m.saltStored);
    if (known === undefined) {
      for (const other of r.saltBytes.values()) expect(other).not.toBe(saltHex);
      r.saltBytes.set(m.saltStored, saltHex);
    } else expect(saltHex).toBe(known);
  }
  // Records: equal to the model, at most one record per hash.
  const fresh = new ConfidentialRecordStore(r.kv, r.sealer, NS, { maxRecords: CAP });
  const list = await fresh.list();
  expect(list.every((e) => e.status === 'ok')).toBe(true);
  expect(list.length).toBe(m.recs.size);
  const owners = new Map<string, string>();
  for (const e of list) {
    if (e.status !== 'ok') continue;
    const want = m.recs.get(e.summary.recordId);
    expect(want).toBeDefined();
    expect(e.summary.state).toBe(want!.state);
    expect(e.summary.revision).toBe(want!.revision);
    const full = await fresh.load(e.summary.recordId);
    const tx = full?.evidence?.txHash;
    expect(tx).toBe(want!.tx);
    if (tx !== undefined) {
      expect(owners.has(tx), `hash on two records`).toBe(false);
      owners.set(tx, e.summary.recordId);
    }
  }
  // Leak scan: no hash or salt in key names or stored bytes.
  const needles = [...TXS.map((t) => t.slice(2)), ...TXS.map((t) => t.slice(2).toUpperCase())];
  if (saltHex !== undefined) needles.push(saltHex, Buffer.from(saltHex, 'hex').toString('base64url'));
  for (const [k, v] of r.kv.raw) {
    const text = Buffer.from(v).toString('latin1');
    for (const n of needles) {
      expect(k.includes(n)).toBe(false);
      expect(text.includes(n)).toBe(false);
    }
  }
  for (const b of m.backups) {
    const text = JSON.stringify(b.backup);
    for (const n of needles) expect(text.includes(n)).toBe(false);
    expect(text.includes('claim-salt')).toBe(false);
  }
}

// ---- commands ----------------------------------------------------------------------------------------------------------
class CreateCmd implements fc.AsyncCommand<Model, Real> {
  constructor(readonly idx: number, readonly epoch: number) {}
  check = (): boolean => true;
  async run(m: Model, r: Real): Promise<void> {
    const id = IDS[this.idx]!;
    let want: string;
    if (m.seen.has(id)) want = 'P13_RECORD_CONFLICT';
    else if (m.recs.size >= CAP) want = 'P13_RECORD_LIMIT';
    else if (m.recs.has(id)) want = 'P13_RECORD_CONFLICT';
    else want = 'ok';
    const got = await code(r.store.create(newRecord(id, this.epoch)));
    bump(r, `create:${got}`);
    expect(got).toBe(want);
    if (got === 'ok') {
      m.recs.set(id, { state: 'prepared', revision: 1, tx: undefined, updatedAt: NOW, epoch: this.epoch });
      m.seen.add(id);
    }
    await invariants(m, r);
  }
  toString = (): string => `create(${this.idx},e${this.epoch})`;
}

class UpdateCmd implements fc.AsyncCommand<Model, Real> {
  constructor(readonly idx: number, readonly op: Op, readonly txIdx: number, readonly stale: boolean) {}
  check = (): boolean => true;
  async run(m: Model, r: Real): Promise<void> {
    const id = IDS[this.idx]!;
    const tx = TXS[this.txIdx]!;
    const cur = m.recs.get(id);
    const at = ++m.clock;
    let want: string;
    let claimTx: string | undefined;
    const patch = patchFor(this.op, tx, at);
    const patchTx = patch.evidence?.txHash;
    if (cur === undefined) want = 'P13_RECORD_INVALID';
    else {
      m.seen.add(id); // update observes the stored record before any other check
      const settles = this.op === 'verify' || this.op === 'revert' || this.op === 'verify-notx';
      if (this.stale) want = 'P13_RECORD_CONFLICT';
      else if (!NEXT[cur.state].includes(TARGET[this.op])) want = 'P13_TRANSITION';
      else if (cur.tx !== undefined && patchTx !== undefined && patchTx !== cur.tx) want = 'P13_TRANSITION';
      else if (cur.tx !== undefined && settles && patchTx !== cur.tx) want = 'P13_TRANSITION';
      else if (settles && (patchTx ?? cur.tx) === undefined) want = 'P13_TRANSITION';
      else {
        const effTx = patchTx ?? undefined;
        if (effTx !== undefined && (cur.tx === undefined || settles)) {
          claimTx = effTx;
          if (!modelSalt(m)) want = 'P13_RECORD_CONFLICT';
          else if (m.claims.has(effTx) && m.claims.get(effTx) !== id) want = 'P13_RECORD_CONFLICT';
          else want = 'ok';
        } else want = 'ok';
      }
    }
    const expected = cur === undefined ? 1 : this.stale ? cur.revision - 1 : cur.revision;
    const got = await code(r.store.update(id, expected, patch));
    bump(r, `update:${this.op}:${got}`);
    expect(got, `${this.op} on ${cur?.state ?? 'missing'}`).toBe(want);
    if (got === 'ok' && cur !== undefined) {
      if (claimTx !== undefined && !m.claims.has(claimTx)) m.claims.set(claimTx, id);
      m.recs.set(id, { ...cur, state: TARGET[this.op], revision: cur.revision + 1, tx: patchTx ?? cur.tx, updatedAt: at });
    }
    await invariants(m, r);
  }
  toString = (): string => `update(${this.idx},${this.op},tx${this.txIdx}${this.stale ? ',stale' : ''})`;
}

/** Takes the natural next step for the record's current model state (reaches verdicts in short sequences). */
class AdvanceCmd implements fc.AsyncCommand<Model, Real> {
  constructor(readonly idx: number, readonly txIdx: number, readonly alt: boolean) {}
  check = (): boolean => true;
  async run(m: Model, r: Real): Promise<void> {
    const st = m.recs.get(IDS[this.idx]!)?.state;
    const op: Op =
      st === 'prepared' ? 'review'
        : st === 'reviewed' ? 'authorize'
          : st === 'authorized' ? 'submit-tx'
            : st === 'submitted' || st === 'unknown' ? (this.alt ? 'revert' : 'verify')
              : st === 'verified' || st === 'reverted' ? 'submit'
                : 'review';
    await new UpdateCmd(this.idx, op, this.txIdx, false).run(m, r);
  }
  toString = (): string => `advance(${this.idx},tx${this.txIdx}${this.alt ? ',alt' : ''})`;
}

class ExportCmd implements fc.AsyncCommand<Model, Real> {
  check = (): boolean => true;
  async run(m: Model, r: Real): Promise<void> {
    const b = await r.store.exportBackup();
    expect(b.records.length).toBe(m.recs.size);
    m.backups.push({ backup: b, txs: [...m.recs.values()].filter((x) => x.tx !== undefined).length, ids: [...m.recs.keys()] });
    await invariants(m, r);
  }
  toString = (): string => 'export';
}

class ReimportCmd implements fc.AsyncCommand<Model, Real> {
  constructor(readonly k: number) {}
  check = (m: Readonly<Model>): boolean => m.backups.length > 0;
  async run(m: Model, r: Real): Promise<void> {
    const { backup, txs, ids } = m.backups[this.k % m.backups.length]!;
    // No record is ever deleted, so every backed-up record is present at an equal or newer revision: nothing changes.
    let want = 'ok';
    if (txs > 0 && !modelSalt(m)) want = 'P13_RECORD_CONFLICT';
    let report: unknown;
    const got = await code(r.store.importBackup(backup).then((x) => (report = x)));
    bump(r, `reimport:${got}`);
    expect(got).toBe(want);
    if (got === 'ok') {
      expect(report).toEqual({ inserted: 0, replacedOlder: 0, keptNewerOrEqual: backup.records.length, conflicts: 0 });
      for (const id of ids) m.seen.add(id);
    }
    await invariants(m, r);
  }
  toString = (): string => `reimport(${this.k})`;
}

/** Restores the latest backup into a second, empty device (same key and namespace): everything is inserted. */
class OtherDeviceCmd implements fc.AsyncCommand<Model, Real> {
  check = (m: Readonly<Model>): boolean => m.backups.length > 0;
  async run(m: Model, r: Real): Promise<void> {
    const { backup } = m.backups[m.backups.length - 1]!;
    const kv2 = createMemoryKv();
    const s2 = new ConfidentialRecordStore(kv2, r.sealer, NS, { maxRecords: CAP });
    const rep = await s2.importBackup(backup);
    expect(rep).toEqual({ inserted: backup.records.length, replacedOlder: 0, keptNewerOrEqual: 0, conflicts: 0 });
    // Same import again is a no-op; claims are made under the second device's own salt.
    expect(await s2.importBackup(backup)).toEqual({ inserted: 0, replacedOlder: 0, keptNewerOrEqual: backup.records.length, conflicts: 0 });
    const ids = (await s2.list()).map((e) => (e.status === 'ok' ? e.summary.recordId : 'corrupt'));
    expect(ids.length).toBe(backup.records.length);
    bump(r, 'other-device');
  }
  toString = (): string => 'other-device';
}

class RemoveSaltCmd implements fc.AsyncCommand<Model, Real> {
  check = (): boolean => true;
  async run(m: Model, r: Real): Promise<void> {
    r.kv.raw.delete(SALT_KEY);
    m.saltStored = undefined;
    bump(r, 'remove-salt');
    await invariants(m, r);
  }
  toString = (): string => 'remove-salt';
}

class RestartCmd implements fc.AsyncCommand<Model, Real> {
  check = (): boolean => true;
  async run(m: Model, r: Real): Promise<void> {
    r.store = new ConfidentialRecordStore(r.kv, r.sealer, NS, { maxRecords: CAP });
    m.instSalt = undefined;
    m.seen = new Set();
    bump(r, 'restart');
    await invariants(m, r);
  }
  toString = (): string => 'restart';
}

class ListCmd implements fc.AsyncCommand<Model, Real> {
  check = (): boolean => true;
  async run(m: Model, r: Real): Promise<void> {
    const l = await r.store.list();
    expect(l.length).toBe(m.recs.size);
    for (const id of m.recs.keys()) m.seen.add(id);
    await invariants(m, r);
  }
  toString = (): string => 'list';
}

class ReconcileCmd implements fc.AsyncCommand<Model, Real> {
  constructor(readonly epoch: number) {}
  check = (): boolean => true;
  async run(m: Model, r: Real): Promise<void> {
    const now = ++m.clock;
    const want = { total: m.recs.size, invalidatedReviews: 0, stalePlans: 0, needsReconciliation: 0, corrupt: 0 };
    for (const [id, x] of [...m.recs.entries()].sort(([a], [b]) => (a < b ? -1 : 1))) {
      const at = Math.max(now, x.updatedAt);
      if (x.state === 'reviewed' && x.epoch !== this.epoch) {
        m.recs.set(id, { ...x, state: 'prepared', revision: x.revision + 1, updatedAt: at });
        want.invalidatedReviews++;
        want.stalePlans++;
      } else if (x.state === 'prepared' && x.epoch !== this.epoch) want.stalePlans++;
      else if (x.state === 'submitted') {
        m.recs.set(id, { ...x, state: 'unknown', revision: x.revision + 1, updatedAt: at });
        want.needsReconciliation++;
      } else if (x.state === 'authorized' || x.state === 'unknown') want.needsReconciliation++;
      m.seen.add(id);
    }
    const got = await r.store.reconcileAfterReload(this.epoch, now);
    bump(r, 'reconcile');
    expect(got).toEqual(want);
    await invariants(m, r);
  }
  toString = (): string => `reconcile(e${this.epoch})`;
}

const commands = [
  fc.tuple(fc.integer({ min: 0, max: 3 }), fc.integer({ min: 1, max: 2 })).map(([i, e]) => new CreateCmd(i, e)),
  fc.tuple(fc.integer({ min: 0, max: 3 }), fc.constantFrom(...OPS), fc.integer({ min: 0, max: 2 })).map(([i, op, t]) => new UpdateCmd(i, op, t, false)),
  fc.tuple(fc.integer({ min: 0, max: 3 }), fc.constantFrom<Op>('review', 'authorize', 'submit-tx', 'verify', 'revert', 'submit'), fc.integer({ min: 0, max: 2 })).map(([i, op, t]) => new UpdateCmd(i, op, t, false)),
  fc.tuple(fc.integer({ min: 0, max: 3 }), fc.constantFrom(...OPS)).map(([i, op]) => new UpdateCmd(i, op, 0, true)),
  fc.tuple(fc.integer({ min: 0, max: 3 }), fc.integer({ min: 0, max: 2 }), fc.boolean()).map(([i, t, a]) => new AdvanceCmd(i, t, a)),
  fc.tuple(fc.integer({ min: 0, max: 1 }), fc.integer({ min: 0, max: 1 }), fc.boolean()).map(([i, t, a]) => new AdvanceCmd(i, t, a)),
  fc.tuple(fc.integer({ min: 0, max: 1 }), fc.integer({ min: 0, max: 1 }), fc.boolean()).map(([i, t, a]) => new AdvanceCmd(i, t, a)),
  fc.tuple(fc.integer({ min: 0, max: 1 }), fc.integer({ min: 0, max: 1 }), fc.boolean()).map(([i, t, a]) => new AdvanceCmd(i, t, a)),
  fc.tuple(fc.integer({ min: 0, max: 1 }), fc.integer({ min: 0, max: 1 }), fc.boolean()).map(([i, t, a]) => new AdvanceCmd(i, t, a)),
  fc.constant(new ExportCmd()),
  fc.nat().map((k) => new ReimportCmd(k)),
  fc.constant(new OtherDeviceCmd()),
  fc.constant(new RemoveSaltCmd()),
  fc.constant(new RestartCmd()),
  fc.constant(new ListCmd()),
  fc.integer({ min: 1, max: 2 }).map((e) => new ReconcileCmd(e)),
];

const RUNS = auditRuns(40, 'heavy');

describe('audit model-based fuzz: P13 record store', () => {
  let sealer: RecordSealer;
  beforeAll(async () => {
    sealer = createAesGcmSealer(await generateRecordKey());
  });

  it('every outcome matches the restated model and storage invariants hold after every command', async () => {
    const stats = new Map<string, number>();
    await auditAssertAsync(
      'audit.store.model-commands',
      fc.asyncProperty(fc.commands(commands, { maxCommands: 25, size: '+1' }), async (cmds) => {
        const kv = createMemoryKv();
        const m: Model = { recs: new Map(), claims: new Map(), seen: new Set(), saltStored: undefined, instSalt: undefined, nextSalt: 1, clock: NOW, backups: [] };
        const r: Real = { kv, store: new ConfidentialRecordStore(kv, sealer, NS, { maxRecords: CAP }), sealer, saltBytes: new Map(), claimBytes: new Map(), stats };
        // Two records exist from the start so short sequences reach verdicts and claim conflicts.
        for (const id of IDS.slice(0, 2)) {
          await r.store.create(newRecord(id, 1));
          m.recs.set(id, { state: 'prepared', revision: 1, tx: undefined, updatedAt: NOW, epoch: 1 });
          m.seen.add(id);
        }
        await fc.asyncModelRun(() => ({ model: m, real: r }), cmds);
      }),
      RUNS,
    );
    // Coverage of the interesting outcomes across the campaign.
    const keys = [...stats.keys()];
    if (process.env["P13_AUDIT_DEBUG"]) console.log(JSON.stringify([...stats.entries()].sort()));
    for (const want of ['update:verify:ok', 'update:submit-tx:ok', 'update:revert:ok', 'remove-salt', 'restart', 'reconcile', 'create:ok']) {
      expect(keys, want).toContain(want);
    }
    if (RUNS >= 200) {
      for (const want of ['update:verify:P13_RECORD_CONFLICT', 'update:submit-tx:P13_RECORD_CONFLICT', 'create:P13_RECORD_LIMIT', 'other-device']) expect(keys, want).toContain(want);
    }
  }, auditTimeout(RUNS, 40));
});
