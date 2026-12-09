/**
 * Seeded model-based fuzz of `ConfidentialRecordStore` over random operation sequences (real WebCrypto AES-GCM,
 * synthetic records). Complements `fuzz.test.ts` (single-envelope mutation, hostile `importBackup` values),
 * `store.recovery-integrity.test.ts` (hand-written sequences) and `recovery.security-stress.test.ts` (shuffled
 * generations): here operations are drawn at random from write, cancel, authorize/submit/evidence, wipe of local
 * storage, import of older / equal / other-lineage / divergent / merged backups, corrupt envelopes, direct storage
 * tampering, reload and reconcile, and a monitor re-reads storage through a fresh store after every step.
 *
 * Invariants asserted after every step (per store session; cross-session rollback is documented P13-7):
 *  I1 a stored revision never falls below the highest revision the session has observed;
 *  I2 once a record was observed in an effect state (authorized or later) every later stored copy is in an effect state;
 *  I3 a recorded txHash never changes or disappears;
 *  I4 one revision never has two different contents, and a record id never changes lineage (plan digest);
 *  I5 an operation that throws never changes storage, and every throw is a P13Error with a fixed message (exception
 *     not reachable here: a settlement claim is written before the record compare-and-set, so a write that loses a race
 *     to another tab afterwards leaves its claim behind; a claim is never released and only refuses other records);
 *  I6 corrupted bytes (envelope in a backup, or stored) are never written over or repaired: backups containing
 *     them are refused whole, tampered stored bytes stay as they are;
 *  I7 no plaintext amount appears in stored bytes, exported backups, list summaries or error messages;
 *  I8 an export is the exact set of stored record envelopes (claim and claim-salt keys are not records); import
 *     reports add up;
 *  I9 no transaction hash is recorded on two stored records (one hash settles at most one record).
 * Storage also holds the claim keys (`<ns>/tx-<digest>`) and the claim salt (`<ns>/claim-salt`); the record checks skip
 * them, the amount scan and the tamper rules (I6) cover them.
 * A failing run prints its seed, step and the operation trace; rerun with that seed to reproduce.
 */
import { decodeBase64Url, encodeBase64Url } from '@ghostpay/invoice-schema';
import { describe, expect, it } from 'vitest';
import { assetDigest } from './asset.js';
import { createAesGcmSealer, generateRecordKey, type RecordSealer } from './cipher.js';
import { P13Error } from './errors.js';
import { CTM_ASSET, NOW, seededBytes } from './fixtures.testutil.js';
import { P13_STATES, assertTransition, mayHaveEffect, type P13State } from './lifecycle.js';
import { amountsFromGross, encodeRecord, type ConfidentialRecordV1, type EvidenceReason, type RecordEvidence } from './record.js';
import { ConfidentialRecordStore, createMemoryKv, type BackupV1 } from './store.js';

const NS = 'p13:model-fuzz:eip155-31337';
const SEEDS = [0x13_06_01, 0x13_06_02, 0x13_06_03, 0x13_06_04, 0x13_06_05, 0x13_06_06, 0x13_06_07, 0x13_06_08];
const STEPS = 240;
const IDS = [1, 2, 3, 4].map((i) => i.toString(16).padStart(32, '0'));
const NONTERMINAL_REASONS: EvidenceReason[] = ['no-receipt', 'confirmations', 'unverified-source', 'not-decrypted', 'zero-delivery', 'underpaid'];

function prng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const hex = (b: Uint8Array): string => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
const latin1 = (b: Uint8Array): string => Array.from(b, (x) => String.fromCharCode(x)).join('');
function flip(b: Uint8Array, i: number, mask: number): void {
  b[i] = (b[i] ?? 0) ^ mask;
}
const envId = (envelope: Uint8Array): string => hex(envelope.subarray(5, 21));
/** Record keys only: claim keys and the claim salt share the namespace prefix but are not records. */
const RECORD_KEY_RE = new RegExp(`^${NS}/[0-9a-f]{32}$`);
const isRecordKey = (key: string): boolean => RECORD_KEY_RE.test(key);

function snapshotKv(kv: { raw: Map<string, Uint8Array> }): string {
  return [...kv.raw].sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => `${k}=${hex(v)}`).join('\n');
}

interface Obs {
  readonly revision: number;
  readonly state: P13State;
  readonly tx: string | undefined;
  readonly plan: string;
}

class Violation extends Error {}

class Run {
  readonly rnd: () => number;
  readonly kv = createMemoryKv();
  readonly remoteKv = createMemoryKv();
  readonly trace: string[] = [];
  readonly secrets = new Set<string>();
  readonly floor = new Map<string, number>();
  readonly effect = new Set<string>();
  readonly tx = new Map<string, string>();
  readonly plan = new Map<string, string>();
  readonly bytesAt = new Map<string, string>();
  readonly tampered = new Map<string, Uint8Array>();
  readonly original = new Map<string, Uint8Array>();
  readonly rollbackKeys = new Set<string>();
  readonly pool: BackupV1[] = [];
  store!: ConfidentialRecordStore;
  remote!: ConfidentialRecordStore;
  sealer!: RecordSealer;
  step = 0;
  clock = NOW;
  counter = 0;
  txCounter = 0;
  errors: Record<string, number> = {};
  imports = { inserted: 0, replacedOlder: 0, keptNewerOrEqual: 0, conflicts: 0 };
  ops: Record<string, number> = {};
  /** Most settlement claim keys seen in storage at once (shows the claim path is exercised). */
  claims = 0;

  constructor(readonly seed: number) {
    this.rnd = prng(seed);
  }

  async init(): Promise<void> {
    this.sealer = createAesGcmSealer(await generateRecordKey(), { subtle: globalThis.crypto.subtle, rng: seededBytes(this.seed ^ 0xa5a5) });
    this.store = new ConfidentialRecordStore(this.kv, this.sealer, NS);
    this.remote = new ConfidentialRecordStore(this.remoteKv, this.sealer, NS);
  }

  pick<T>(xs: readonly T[]): T {
    return xs[Math.floor(this.rnd() * xs.length)] as T;
  }
  chance(p: number): boolean {
    return this.rnd() < p;
  }
  fail(msg: string): never {
    throw new Violation(`${msg}\n  seed=0x${this.seed.toString(16)} step=${String(this.step)}\n  trace (last 14):\n    ${this.trace.slice(-14).join('\n    ')}`);
  }
  log(s: string): void {
    this.trace.push(`#${String(this.step)} ${s}`);
  }

  newHash(): string {
    this.txCounter += 1;
    return `0x${((BigInt(this.seed) << 32n) + BigInt(this.txCounter)).toString(16).padStart(64, '0')}`;
  }

  record(id: string, planTag: string): ConfidentialRecordV1 {
    this.counter += 1;
    const gross = 7_000_000_000n + BigInt(this.counter) * 1_000_003n + BigInt(this.seed % 997);
    const amounts = amountsFromGross(gross);
    for (const a of [amounts.gross, amounts.net, amounts.fee]) {
      const s = a.reveal((v) => v.toString());
      if (s.length >= 9) this.secrets.add(s);
    }
    return {
      schema: 'ghostpay.confidential-record/v1', recordId: id, revision: 1, state: 'prepared', protocolId: 'ctm-cleartext',
      asset: CTM_ASSET, assetDigest: assetDigest(CTM_ASSET), invoiceDigest: `keccak256:${'ab'.repeat(32)}`,
      planDigest: `sha256:${planTag.padStart(64, '0')}`, feePolicy: 'seller_pays', amounts, sessionEpoch: 1, createdAt: NOW, updatedAt: NOW,
    };
  }

  /** Reads one stored record through a fresh store (no shared watermark). */
  async inspect(id: string): Promise<{ rec: ConfidentialRecordV1 | undefined; raw: Uint8Array | undefined }> {
    const raw = this.kv.raw.get(`${NS}/${id}`);
    if (raw === undefined) return { rec: undefined, raw };
    return { rec: await new ConfidentialRecordStore(this.kv, this.sealer, NS).load(id), raw };
  }

  scan(label: string, bytes: Uint8Array): void {
    const text = latin1(bytes);
    for (const s of this.secrets) if (text.includes(s)) this.fail(`I7 plaintext amount found in ${label}`);
  }

  async monitor(): Promise<void> {
    // I6: tampered bytes stay exactly as they were put there until the model untampers them.
    for (const [key, bytes] of this.tampered) {
      const now = this.kv.raw.get(key);
      if (now === undefined || hex(now) !== hex(bytes)) this.fail(`I6 tampered envelope was overwritten or removed: ${key}`);
    }
    const holders = new Map<string, string>();
    this.claims = Math.max(this.claims, [...this.kv.raw.keys()].filter((k) => k.startsWith(`${NS}/tx-`)).length);
    for (const [key, bytes] of this.kv.raw) {
      this.scan(`stored ${key}`, bytes);
      if (this.tampered.has(key) || !isRecordKey(key)) continue;
      const id = key.slice(NS.length + 1);
      let rec: ConfidentialRecordV1;
      try {
        rec = (await this.inspect(id)).rec as ConfidentialRecordV1;
      } catch (e) {
        return this.fail(`stored record ${id} is unreadable: ${(e as Error).message}`);
      }
      const obs: Obs = { revision: rec.revision, state: rec.state, tx: rec.evidence?.txHash, plan: rec.planDigest };
      if (obs.tx !== undefined) {
        const other = holders.get(obs.tx);
        if (other !== undefined) this.fail(`I9 one transaction hash is recorded on ${other} and ${id}`);
        holders.set(obs.tx, id);
      }
      const f = this.floor.get(id) ?? 0;
      if (obs.revision < f) this.fail(`I1 revision regressed for ${id}: stored ${String(obs.revision)} < observed ${String(f)}`);
      if (this.effect.has(id) && !mayHaveEffect(obs.state)) this.fail(`I2 possible effect lost for ${id}: now ${obs.state}`);
      const t = this.tx.get(id);
      if (t !== undefined && obs.tx !== t) this.fail(`I3 txHash changed or lost for ${id}: ${String(t)} -> ${String(obs.tx)}`);
      const p = this.plan.get(id);
      if (p !== undefined && obs.plan !== p) this.fail(`I4 lineage changed for ${id}`);
      const seen = this.bytesAt.get(`${id}@${String(obs.revision)}`);
      if (seen !== undefined && seen !== hex(bytes)) this.fail(`I4 revision ${String(obs.revision)} of ${id} has two different contents`);
      this.bytesAt.set(`${id}@${String(obs.revision)}`, hex(bytes));
      this.floor.set(id, Math.max(f, obs.revision));
      if (mayHaveEffect(obs.state)) this.effect.add(id);
      if (obs.tx !== undefined && t === undefined) this.tx.set(id, obs.tx);
      this.plan.set(id, obs.plan);
    }
  }

  /** Runs `fn`; a throw must be a P13Error with a fixed, amount-free message and must not change storage (I5). */
  async guard<T>(label: string, fn: () => Promise<T>): Promise<{ ok: true; value: T } | { ok: false; code: string }> {
    const before = snapshotKv(this.kv);
    try {
      const value = await fn();
      return { ok: true, value };
    } catch (e) {
      if (!(e instanceof P13Error)) this.fail(`I5 ${label} threw a non-P13 error: ${String(e)}`);
      for (const s of this.secrets) if (e.message.includes(s)) this.fail(`I7 error message of ${label} contains an amount`);
      if (e.message.length > 120) this.fail(`I5 ${label} error message is not a fixed short text`);
      if (snapshotKv(this.kv) !== before) this.fail(`I5 ${label} threw ${e.code} but changed storage`);
      this.errors[e.code] = (this.errors[e.code] ?? 0) + 1;
      return { ok: false, code: e.code };
    }
  }

  legalTargets(from: P13State): P13State[] {
    return P13_STATES.filter((s) => {
      try {
        assertTransition(from, s);
        return true;
      } catch {
        return false;
      }
    });
  }

  evidenceFor(target: P13State, cur: ConfidentialRecordV1, hostile: boolean): RecordEvidence | undefined {
    const known = cur.evidence?.txHash;
    const hash = known ?? this.newHash();
    if (hostile && this.chance(0.5)) return { txHash: this.newHash(), ...(target === 'verified' ? { reason: 'delivered' as const } : {}) };
    if (target === 'submitted') return known === undefined ? { txHash: hash } : this.chance(0.5) ? { txHash: known } : undefined;
    if (target === 'verified') return { reason: hostile ? 'reverted' : 'delivered', ...(this.chance(0.8) || known !== undefined ? { txHash: hash } : {}) };
    if (target === 'reverted') return { reason: hostile ? 'delivered' : 'reverted', ...(this.chance(0.8) || known !== undefined ? { txHash: hash } : {}) };
    if (target === 'unknown') return this.chance(0.7) ? { reason: this.pick(NONTERMINAL_REASONS), ...(known !== undefined && this.chance(0.5) ? { txHash: known } : {}) } : undefined;
    return undefined;
  }

  async doCreate(): Promise<void> {
    const id = this.pick(IDS);
    const rec = this.record(id, this.pick(['aa', 'bb']));
    this.log(`create ${id.slice(-1)}`);
    await this.guard('create', () => this.store.create(rec));
  }

  async doAdvance(hostile: boolean, wrongHash = false): Promise<void> {
    const id = this.pick(IDS);
    let cur: ConfidentialRecordV1 | undefined;
    try {
      cur = (await this.inspect(id)).rec;
    } catch {
      cur = undefined;
    }
    if (cur === undefined) {
      this.log(`advance ${id.slice(-1)} (absent/unreadable)`);
      await this.guard('update-absent', () => this.store.update(id, 1, { state: 'reviewed', updatedAt: this.clock }));
      return;
    }
    const legal = this.legalTargets(cur.state);
    const target = hostile ? this.pick(P13_STATES) : legal.length === 0 ? cur.state : this.pick(legal);
    const evidence = wrongHash && cur.evidence?.txHash !== undefined && legal.length > 0
      ? ({ txHash: this.newHash(), ...(target === 'verified' ? { reason: 'delivered' as const } : target === 'reverted' ? { reason: 'reverted' as const } : {}) })
      : this.evidenceFor(target, cur, hostile);
    const expected = hostile && this.chance(0.3) ? cur.revision + this.pick([-1, 1, 5]) : cur.revision;
    this.clock = Math.max(this.clock, cur.updatedAt) + 1;
    this.log(`update ${id.slice(-1)} r${String(expected)} ${cur.state}->${target}${evidence?.txHash ? ' +tx' : ''}${evidence?.reason ? ` ${evidence.reason}` : ''}`);
    const r = await this.guard('update', () => this.store.update(id, expected, { state: target, updatedAt: this.clock, ...(evidence ? { evidence } : {}) }));
    if (r.ok && r.value.revision !== cur.revision + 1) this.fail('update returned an unexpected revision');
  }

  async doSnapshot(): Promise<void> {
    this.log('snapshot/export');
    const r = await this.guard('export', () => this.store.exportBackup());
    if (!r.ok) return;
    const raws = [...this.kv.raw].filter(([k]) => isRecordKey(k)).map(([, v]) => hex(v)).sort();
    const exported = r.value.records.map((x) => hex(decodeBase64Url(x))).sort();
    if (JSON.stringify(raws) !== JSON.stringify(exported)) this.fail('I8 export is not exactly the stored envelopes');
    for (const x of r.value.records) this.scan('exported backup', decodeBase64Url(x));
    const list = await this.store.list();
    const listText = JSON.stringify(list);
    for (const s of this.secrets) if (listText.includes(s)) this.fail('I7 list summary contains an amount');
    this.pool.push(r.value);
    if (this.pool.length > 14) this.pool.splice(Math.floor(this.rnd() * this.pool.length), 1);
  }

  async doRemoteBranch(): Promise<void> {
    // A second device: imports a snapshot, then diverges (own hashes, maybe a cancel), exports its branch.
    if (this.pool.length === 0) return;
    const base = this.pick(this.pool);
    this.remoteKv.raw.clear();
    this.remote = new ConfidentialRecordStore(this.remoteKv, this.sealer, NS);
    try {
      await this.remote.importBackup(base);
    } catch {
      return; // the snapshot carried a tampered envelope; the second device cannot open it either
    }
    for (const id of IDS) {
      let cur = await this.remote.load(id).catch(() => undefined);
      const pingPong = this.chance(0.3);
      for (let k = 0; cur !== undefined && k < (pingPong ? this.pick([3, 5, 8]) : this.pick([0, 1, 2, 3, 4])); k++) {
        const legal = this.legalTargets(cur.state);
        if (legal.length === 0) break;
        // Ping-pong prepared <-> reviewed climbs the revision without ever reaching an effect state.
        const target = pingPong && (cur.state === 'prepared' || cur.state === 'reviewed') ? (cur.state === 'prepared' ? 'reviewed' : 'prepared') : this.pick(legal);
        const ev = this.evidenceFor(target, cur, false);
        try {
          cur = await this.remote.update(id, cur.revision, { state: target, updatedAt: Math.max(cur.updatedAt, this.clock) + 1 + k, ...(ev ? { evidence: ev } : {}) });
        } catch {
          break;
        }
      }
    }
    const b = await this.remote.exportBackup();
    this.log(`remote-branch of pool ${String(this.pool.indexOf(base))} (${String(b.records.length)} records)`);
    this.pool.push(b);
  }

  async doRemoteOtherLineage(): Promise<void> {
    this.remoteKv.raw.clear();
    this.remote = new ConfidentialRecordStore(this.remoteKv, this.sealer, NS);
    const ids = IDS.filter(() => this.chance(0.6));
    for (const id of ids) {
      const rec = this.record(id, 'ee');
      await this.remote.create(rec);
      let cur: ConfidentialRecordV1 = rec;
      for (let k = 0; k < this.pick([0, 1, 2, 3, 4, 5]); k++) {
        const legal = this.legalTargets(cur.state);
        if (legal.length === 0) break;
        const target = this.pick(legal);
        const ev = this.evidenceFor(target, cur, false);
        try {
          cur = await this.remote.update(id, cur.revision, { state: target, updatedAt: cur.updatedAt + 1, ...(ev ? { evidence: ev } : {}) });
        } catch {
          break;
        }
      }
    }
    this.log(`remote-other-lineage (${String(ids.length)} records)`);
    this.pool.push(await this.remote.exportBackup());
  }

  /** Scripted attack on the import rules: a remote branch outruns a local record that has gone on to a possible effect. */
  async doDiverge(): Promise<void> {
    let id: string | undefined;
    for (const candidate of IDS) {
      const cur = await this.inspect(candidate).then((x) => x.rec, () => undefined);
      if (cur !== undefined && (cur.state === 'prepared' || cur.state === 'reviewed') && !this.tampered.has(`${NS}/${candidate}`)) id = candidate;
    }
    if (id === undefined) return;
    const snap = await this.guard('diverge-export', () => this.store.exportBackup());
    if (!snap.ok) return;
    const branches: BackupV1[] = [];
    for (const mode of ['effectless', 'other-hash'] as const) {
      this.remoteKv.raw.clear();
      this.remote = new ConfidentialRecordStore(this.remoteKv, this.sealer, NS);
      try {
        await this.remote.importBackup(snap.value);
      } catch {
        return; // a tampered envelope in the snapshot: the second device cannot open it
      }
      let cur = await this.remote.load(id);
      const walk: P13State[] = mode === 'effectless'
        ? Array.from({ length: 9 }, (_, k) => ((cur?.state === 'prepared') === (k % 2 === 0) ? 'reviewed' : 'prepared'))
        : ['reviewed', 'authorized', 'submitted', 'unknown', 'unknown', 'unknown', 'unknown', 'unknown'];
      for (const target of walk) {
        if (cur === undefined) break;
        try {
          if (mode === 'effectless') {
            if (target !== cur.state) cur = await this.remote.update(id, cur.revision, { state: target, updatedAt: cur.updatedAt + 1 });
          } else if (cur.state !== target || target === 'unknown') {
            const ev = target === 'submitted' ? { txHash: this.newHash() } : target === 'unknown' ? { reason: 'no-receipt' as const } : undefined;
            cur = await this.remote.update(id, cur.revision, { state: target, updatedAt: cur.updatedAt + 1, ...(ev ? { evidence: ev } : {}) });
          }
        } catch {
          // an illegal step in the scripted walk ends it
          break;
        }
      }
      branches.push(await this.remote.exportBackup());
    }
    // Local goes on to a possible effect with its own transaction.
    let local = await this.store.load(id).catch(() => undefined);
    // Stopping at `authorized` leaves a possible effect without a transaction hash: only the effect rule protects it.
    const path: P13State[] = this.chance(0.5) ? ['reviewed', 'authorized'] : ['reviewed', 'authorized', 'submitted'];
    for (const target of path) {
      if (local === undefined || local.state === target) continue;
      if (mayHaveEffect(local.state) && target !== 'submitted') continue;
      const ev = target === 'submitted' ? { txHash: this.newHash() } : undefined;
      local = await this.store.update(id, local.revision, { state: target, updatedAt: Math.max(this.clock, local.updatedAt) + 1, ...(ev ? { evidence: ev } : {}) }).catch(() => local);
    }
    this.log(`diverge ${id.slice(-1)} local ${local?.state ?? '?'} r${String(local?.revision ?? 0)}`);
    for (const b of branches) {
      this.pool.push(b);
      const r = await this.guard('diverge-import', () => this.store.importBackup(b));
      if (r.ok) for (const k of Object.keys(this.imports) as (keyof Run['imports'])[]) this.imports[k] += r.value[k];
    }
  }

  async doImport(): Promise<void> {
    if (this.pool.length === 0) return;
    const parts = this.chance(0.35) ? [this.pick(this.pool), this.pick(this.pool)] : [this.pick(this.pool)];
    const byId = new Map<string, string>();
    for (const b of parts) for (const r of b.records) if (this.chance(0.9)) byId.set(envId(decodeBase64Url(r)), r);
    const records = [...byId.values()].sort(() => this.rnd() - 0.5);
    this.log(`import ${String(records.length)} records from ${String(parts.length)} backup(s)`);
    const r = await this.guard('import', () => this.store.importBackup({ schema: 'ghostpay.confidential-backup/v1', namespace: NS, records }));
    if (r.ok) {
      const sum = r.value.inserted + r.value.replacedOlder + r.value.keptNewerOrEqual + r.value.conflicts;
      for (const k of Object.keys(this.imports) as (keyof Run['imports'])[]) this.imports[k] += r.value[k];
      if (sum !== records.length) this.fail(`I8 import report does not add up: ${JSON.stringify(r.value)} vs ${String(records.length)}`);
    }
  }

  async doCorruptImport(): Promise<void> {
    if (this.pool.length === 0) return;
    const good = this.pick(this.pool);
    if (good.records.length === 0) return;
    const records = [...good.records];
    const target = Math.floor(this.rnd() * records.length);
    const bytes = Uint8Array.from(decodeBase64Url(records[target] as string));
    const kind = this.pick(['flip', 'flip-header', 'truncate', 'extend', 'garbage', 'dup', 'non-string', 'bad-char'] as const);
    let backup: unknown = { schema: 'ghostpay.confidential-backup/v1', namespace: NS, records };
    if (kind === 'flip') flip(bytes, Math.floor(this.rnd() * bytes.length), 1 << Math.floor(this.rnd() * 8));
    if (kind === 'flip-header') flip(bytes, Math.floor(this.rnd() * 25), 1 << Math.floor(this.rnd() * 8));
    if (kind === 'truncate') records[target] = encodeBase64Url(bytes.subarray(0, Math.floor(this.rnd() * bytes.length)));
    else if (kind === 'extend') records[target] = encodeBase64Url(Uint8Array.from([...bytes, 0]));
    else if (kind === 'garbage') records[target] = encodeBase64Url(seededBytes(this.seed + this.step)(bytes.length));
    else if (kind === 'dup') records.push(records[target] as string);
    else if (kind === 'non-string') records[target] = 12345 as unknown as string;
    else if (kind === 'bad-char') records[target] = `${records[target] as string}!`;
    else records[target] = encodeBase64Url(bytes);
    if (this.chance(0.2)) backup = { ...(backup as object), namespace: `${NS}x` };
    this.log(`corrupt-import ${kind} in ${String(records.length)} records`);
    const swapped = (backup as { namespace: string }).namespace !== NS;
    const r = await this.guard('corrupt-import', () => this.store.importBackup(backup));
    if (r.ok) this.fail(`I6 a backup with a corrupted envelope (${kind}${swapped ? ', swapped namespace' : ''}) was accepted`);
  }

  async doTamper(): Promise<void> {
    const keys = [...this.kv.raw.keys()].filter((k) => isRecordKey(k) && !this.tampered.has(k));
    if (keys.length === 0) return;
    const key = this.pick(keys);
    const orig = Uint8Array.from(this.kv.raw.get(key) as Uint8Array);
    const id = key.slice(NS.length + 1);
    const older = [...this.bytesAt].filter(([k]) => k.startsWith(`${id}@`) && Number(k.slice(id.length + 1)) < this.floor.get(id)!);
    if (older.length > 0 && this.chance(0.5)) {
      // A storage writer restores an older, perfectly valid envelope. A session that has seen the newer one must refuse it.
      const seen = await this.guard('observe-before-rollback', () => this.store.load(id));
      const [, hexBytes] = this.pick(older);
      const bytes = Uint8Array.from((hexBytes).match(/../g)!.map((h) => parseInt(h, 16)));
      this.kv.raw.set(key, bytes);
      this.original.set(key, orig);
      this.tampered.set(key, bytes);
      this.rollbackKeys.add(key);
      this.log(`restore older envelope of ${id.slice(-1)}`);
      if (seen.ok) {
        const after = await this.guard('load-after-rollback', () => this.store.load(id));
        if (after.ok) this.fail('I1 an older envelope restored over a newer one was accepted by the session');
        if (after.code !== 'P13_RECORD_ROLLBACK') this.fail(`I1 older envelope was refused with ${after.code}, not P13_RECORD_ROLLBACK`);
      }
      return;
    }
    const bad = Uint8Array.from(orig);
    flip(bad, Math.floor(this.rnd() * bad.length), 0x40);
    this.kv.raw.set(key, bad);
    this.original.set(key, orig);
    this.tampered.set(key, bad);
    this.log(`tamper ${id.slice(-1)}`);
  }

  /** Flips a bit of a claim key or the claim salt. Claims then fail closed for that hash or namespace, never repaired (I6). */
  doTamperClaim(): void {
    const keys = [...this.kv.raw.keys()].filter((k) => !isRecordKey(k) && !this.tampered.has(k));
    if (keys.length === 0) return;
    const key = this.pick(keys);
    const orig = Uint8Array.from(this.kv.raw.get(key) as Uint8Array);
    const bad = Uint8Array.from(orig);
    flip(bad, Math.floor(this.rnd() * bad.length), 0x40);
    this.kv.raw.set(key, bad);
    this.original.set(key, orig);
    this.tampered.set(key, bad);
    this.log(`tamper ${key.endsWith('/claim-salt') ? 'claim salt' : 'claim'}`);
  }

  doUntamper(): void {
    const keys = [...this.tampered.keys()];
    if (keys.length === 0) return;
    const key = this.pick(keys);
    this.kv.raw.set(key, this.original.get(key) as Uint8Array);
    this.tampered.delete(key);
    this.rollbackKeys.delete(key);
    this.log(`untamper ${key.slice(-1)}`);
  }

  doWipe(): void {
    this.kv.raw.clear();
    this.tampered.clear();
    this.rollbackKeys.clear();
    this.log('wipe local storage');
  }

  async doReload(): Promise<void> {
    this.store = new ConfidentialRecordStore(this.kv, this.sealer, NS);
    for (const m of [this.floor, this.tx, this.plan, this.bytesAt] as Map<string, unknown>[]) m.clear();
    this.effect.clear();
    // A valid-but-older envelope is only detectable by a session that saw the newer one (P13-7): after a reload it is
    // an ordinary record, so the model stops treating it as tampered. Corrupt bytes stay protected.
    for (const k of this.rollbackKeys) this.tampered.delete(k);
    this.rollbackKeys.clear();
    this.log('reload (new session; watermarks reset)');
    await this.guard('reconcile', () => this.store.reconcileAfterReload(this.pick([1, 2]), this.clock));
  }

  async doReconcile(): Promise<void> {
    this.clock += 1;
    this.log('reconcile');
    await this.guard('reconcile', () => this.store.reconcileAfterReload(this.pick([1, 2]), this.clock));
  }

  async stepOnce(): Promise<void> {
    this.step += 1;
    const r = this.rnd();
    const ops: [number, string, () => Promise<void>][] = [
      [0.07, 'create', () => this.doCreate()],
      [0.35, 'advance', () => this.doAdvance(false)],
      [0.39, 'advance-hostile', () => this.doAdvance(true)],
      [0.41, 'advance-wrong-hash', () => this.doAdvance(false, true)],
      [0.47, 'diverge', () => this.doDiverge()],
      [0.52, 'snapshot', () => this.doSnapshot()],
      [0.63, 'remote-branch', () => this.doRemoteBranch()],
      [0.67, 'remote-other', () => this.doRemoteOtherLineage()],
      [0.83, 'import', () => this.doImport()],
      [0.88, 'corrupt-import', () => this.doCorruptImport()],
      [0.905, 'tamper', () => this.doTamper()],
      [0.915, 'tamper-claim', () => Promise.resolve(this.doTamperClaim())],
      [0.93, 'untamper', () => Promise.resolve(this.doUntamper())],
      [0.96, 'wipe', () => Promise.resolve(this.doWipe())],
      [0.975, 'reload', () => this.doReload()],
      [1.01, 'reconcile', () => this.doReconcile()],
    ];
    const [, name, fn] = ops.find(([p]) => r < p) as [number, string, () => Promise<void>];
    this.ops[name] = (this.ops[name] ?? 0) + 1;
    await fn();
    await this.monitor();
  }
}

async function run(seed: number): Promise<Run> {
  const r = new Run(seed);
  await r.init();
  // Seed the world so early steps have something to act on.
  for (let i = 0; i < 2; i++) {
    r.step += 1;
    await r.doCreate();
    await r.monitor();
  }
  while (r.step < STEPS) await r.stepOnce();
  return r;
}

const totals: { seed: number; ops: Record<string, number>; errors: Record<string, number>; imports: Record<string, number>; effect: number; ids: number; claims: number }[] = [];

describe('model-based fuzz: ConfidentialRecordStore over random operation sequences', () => {
  it('positive control: the plaintext scanner would see an amount in unsealed record bytes', async () => {
    const r = new Run(1);
    await r.init();
    const rec = r.record(IDS[0] as string, 'aa');
    r.fail = ((m: string) => {
      throw new Violation(m);
    });
    expect(() => r.scan('plaintext record', encodeRecord(rec))).toThrow(/I7 plaintext amount/);
  });

  it.each(SEEDS)('keeps every store invariant across random operation sequences, seed %i', async (seed) => {
    const r = await run(seed);
    totals.push({ seed, ops: r.ops, errors: r.errors, imports: r.imports, effect: r.effect.size, ids: r.floor.size, claims: r.claims });
  }, 50_000);

  it('the generators reach wipe, import, corrupt-import, tamper, authorize and terminal states across the seeds', () => {
    const sum = (f: (t: (typeof totals)[number]) => number): number => totals.reduce((n, t) => n + f(t), 0);
    for (const op of ['create', 'advance', 'advance-hostile', 'snapshot', 'import', 'corrupt-import', 'tamper', 'tamper-claim', 'wipe', 'reload', 'reconcile']) {
      expect(sum((t) => t.ops[op] ?? 0), op).toBeGreaterThan(0);
    }
    for (const code of ['P13_TRANSITION', 'P13_RECORD_CONFLICT', 'P13_RECORD_AUTH']) {
      expect(sum((t) => t.errors[code] ?? 0), code).toBeGreaterThan(0);
    }
    for (const k of ['inserted', 'replacedOlder', 'keptNewerOrEqual', 'conflicts']) expect(sum((t) => t.imports[k] ?? 0), k).toBeGreaterThan(0);
    expect(sum((t) => t.effect)).toBeGreaterThan(0);
    expect(sum((t) => t.claims), 'settlement claims').toBeGreaterThan(0);
    console.info(`[P13 store model fuzz] ${JSON.stringify(totals.map((t) => ({ seed: t.seed, imports: t.imports, errors: t.errors })))}`);
  });
});
