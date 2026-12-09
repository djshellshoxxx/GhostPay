/**
 * Audit concurrency stress (2026-12-09): many concurrent claims and verdicts against one store and against several
 * store instances (tabs) sharing one storage backend, with seeded random yields inside every storage call, injected
 * storage failures (fail before applying, or apply and then lose the acknowledgement = crash mid-operation), concurrent
 * creates of one id, and claim-salt removal racing two claims.
 *
 * Invariants (P13-45/46, store docs): never two stored records holding one transaction hash; every stored record opens
 * and is a valid lifecycle state; no lost update (a record's revision equals its starting revision plus the updates that
 * committed); every refusal is a P13Error with a documented code (or the injected fault itself); every claim key under
 * the stored salt names the record that holds the hash (oracle recomputes claim keys from the stored salt).
 * Synthetic records, in-memory storage, AES-GCM sealer; no network.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { concat, sha256, stringToBytes } from 'viem';
import { P13Error } from './errors.js';
import { assetDigest } from './asset.js';
import { createAesGcmSealer, generateRecordKey, type RecordSealer } from './cipher.js';
import { CTM_ASSET, NOW } from './fixtures.testutil.js';
import { amountsFromGross, type ConfidentialRecordV1 } from './record.js';
import { ConfidentialRecordStore, createMemoryKv, type KvPort } from './store.js';
import { auditAssertAsync, auditNote, auditRuns, auditTimeout } from '../../audit-fuzz.testutil.js';

const NS = 'p13:audit-conc:eip155-31337';
const SALT_KEY = `${NS}/claim-salt`;
const TXS = ['7a', '8b'].map((p) => `0x${p.repeat(32)}`);
const idOf = (i: number): string => (i + 1).toString(16).padStart(32, '0');
type Op = 'submit-tx' | 'verify' | 'revert' | 'unknown-tx';

function record(id: string, planByte = 1): ConfidentialRecordV1 {
  return {
    schema: 'ghostpay.confidential-record/v1',
    recordId: id,
    revision: 1,
    state: 'prepared',
    protocolId: 'ctm-cleartext',
    asset: CTM_ASSET,
    assetDigest: assetDigest(CTM_ASSET),
    invoiceDigest: `keccak256:${id.slice(-2).repeat(32)}`,
    planDigest: `sha256:${planByte.toString(16).padStart(2, '0').repeat(32)}`,
    feePolicy: 'seller_pays',
    amounts: amountsFromGross(15_000_037n),
    sessionEpoch: 1,
    createdAt: NOW,
    updatedAt: NOW,
  };
}
function patch(op: Op, tx: string) {
  switch (op) {
    case 'submit-tx':
      return { state: 'submitted' as const, updatedAt: NOW + 10, evidence: { txHash: tx } };
    case 'unknown-tx':
      return { state: 'unknown' as const, updatedAt: NOW + 10, evidence: { txHash: tx } };
    case 'verify':
      return { state: 'verified' as const, updatedAt: NOW + 10, evidence: { txHash: tx, reason: 'delivered' as const } };
    case 'revert':
      return { state: 'reverted' as const, updatedAt: NOW + 10, evidence: { txHash: tx, reason: 'reverted' as const } };
  }
}

class InjectedFault extends Error {}

/** xorshift32 driven by a fast-check seed: reproducible interleavings. */
function prng(seed: number): () => number {
  let x = seed >>> 0 || 0x9e3779b9;
  return () => {
    x ^= x << 13;
    x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5;
    x >>>= 0;
    return x / 2 ** 32;
  };
}

/** A view of `base` whose every call yields a random number of macro/micro ticks and may fail. */
function chaoticKv(base: KvPort, rnd: () => number, faultRate: number, stats: { faults: number }, hook?: (where: string, key: string) => Promise<void>): KvPort {
  const yieldSome = async (): Promise<void> => {
    const n = Math.floor(rnd() * 4);
    for (let i = 0; i < n; i++) {
      if (rnd() < 0.5) await Promise.resolve();
      else await new Promise<void>((res) => setImmediate(res));
    }
  };
  const maybeFail = (): void => {
    if (rnd() < faultRate) {
      stats.faults++;
      throw new InjectedFault('injected storage failure');
    }
  };
  return {
    async get(key) {
      await hook?.('get', key);
      await yieldSome();
      maybeFail();
      const v = await base.get(key);
      await yieldSome();
      return v;
    },
    async compareAndSet(key, expected, next) {
      await hook?.('cas', key);
      await yieldSome();
      maybeFail(); // fail before applying
      const ok = await base.compareAndSet(key, expected, next);
      await yieldSome();
      if (ok && rnd() < faultRate) {
        stats.faults++;
        throw new InjectedFault('acknowledgement lost'); // applied, then crash
      }
      return ok;
    },
    async keys(prefix) {
      await yieldSome();
      maybeFail();
      return base.keys(prefix);
    },
  };
}

let sealer: RecordSealer;
beforeAll(async () => {
  sealer = createAesGcmSealer(await generateRecordKey());
});

async function authorize(store: ConfidentialRecordStore, id: string): Promise<void> {
  await store.create(record(id));
  await store.update(id, 1, { state: 'reviewed', updatedAt: NOW });
  await store.update(id, 2, { state: 'authorized', updatedAt: NOW });
}

/** Oracle: claim key of `tx` under the stored salt, and the record id it names (or undefined if absent). */
async function claimOwner(kv: ReturnType<typeof createMemoryKv>, tx: string): Promise<string | undefined> {
  const env = kv.raw.get(SALT_KEY);
  if (env === undefined) return undefined;
  const salt = await sealer.open(new TextEncoder().encode(`GhostPay/p13/tx-claim-salt/v1\n${SALT_KEY}`), env);
  const key = `${NS}/tx-${sha256(concat([stringToBytes('GhostPay/p13/tx-claim/v2\n'), salt, stringToBytes(`${NS}\n${tx}`)])).slice(2)}`;
  const held = kv.raw.get(key);
  if (held === undefined) return undefined;
  const id = await sealer.open(new TextEncoder().encode(`GhostPay/p13/tx-claim/v2\n${key}`), held);
  return Buffer.from(id).toString('hex');
}

async function storageInvariants(kv: ReturnType<typeof createMemoryKv>, ids: string[]): Promise<Map<string, ConfidentialRecordV1>> {
  const fresh = new ConfidentialRecordStore(kv, sealer, NS);
  const list = await fresh.list();
  expect(list.every((e) => e.status === 'ok'), 'corrupt record').toBe(true);
  const recs = new Map<string, ConfidentialRecordV1>();
  for (const id of ids) {
    const r = await fresh.load(id);
    if (r !== undefined) recs.set(id, r);
  }
  const holders = new Map<string, string>();
  for (const r of recs.values()) {
    const tx = r.evidence?.txHash;
    if (tx === undefined) continue;
    expect(holders.get(tx), `hash ${tx.slice(0, 8)} held by two records`).toBeUndefined();
    holders.set(tx, r.recordId);
  }
  // Every stored hash is claimed, under the stored salt, by the record that holds it.
  for (const [tx, id] of holders) expect(await claimOwner(kv, tx)).toBe(id);
  // Only record, claim and salt keys exist.
  for (const k of kv.raw.keys()) expect(/\/(?:[0-9a-f]{32}|tx-[0-9a-f]{64}|claim-salt)$/.test(k)).toBe(true);
  return recs;
}

const opArb = fc.record({
  tab: fc.nat(),
  rec: fc.nat(),
  op: fc.constantFrom<Op>('submit-tx', 'verify', 'revert', 'unknown-tx', 'verify', 'submit-tx'),
  tx: fc.integer({ min: 0, max: 1 }),
  retries: fc.integer({ min: 0, max: 2 }),
});

const HEAVY = auditRuns(60, 'heavy');
const T = auditTimeout(HEAVY, 25);

describe('audit concurrency stress: settlement claims', () => {
  it('concurrent claims and verdicts on shared storage: one hash one record, no lost update, documented refusals', async () => {
    let wins = 0;
    let conflicts = 0;
    let falseRollbacks = 0;
    await auditAssertAsync(
      'audit.concurrency.claims-race',
      fc.asyncProperty(fc.integer({ min: 1, max: 4 }), fc.integer({ min: 2, max: 4 }), fc.array(opArb, { minLength: 2, maxLength: 12 }), fc.integer(), async (tabsN, recsN, ops, seed) => {
        const kv = createMemoryKv();
        const rnd = prng(seed);
        const stats = { faults: 0 };
        const tabs = Array.from({ length: tabsN }, () => new ConfidentialRecordStore(chaoticKv(kv, rnd, 0, stats), sealer, NS));
        const setup = new ConfidentialRecordStore(kv, sealer, NS);
        const ids = Array.from({ length: recsN }, (_, i) => idOf(i));
        for (const id of ids) await authorize(setup, id);
        const commits = new Map<string, number>(ids.map((id) => [id, 0]));
        const rollbacks = new Map<string, number>();
        const results = await Promise.all(
          ops.map(async (o) => {
            const store = tabs[o.tab % tabs.length]!;
            const id = ids[o.rec % ids.length]!;
            for (let attempt = 0; ; attempt++) {
              try {
                const cur = await store.load(id);
                await store.update(id, cur!.revision, patch(o.op, TXS[o.tx]!));
                commits.set(id, (commits.get(id) ?? 0) + 1);
                return 'ok';
              } catch (e) {
                if (!(e instanceof P13Error)) throw e;
                if (e.retryable && attempt < o.retries) continue;
                if (e.code === 'P13_RECORD_ROLLBACK') rollbacks.set(id, (rollbacks.get(id) ?? 0) + 1);
                return e.code;
              }
            }
          }),
        );
        // No P13_RECORD_ROLLBACK: same-store concurrency is not a rollback (FZ-02/FZ-03 regression; before the fix the
        // 100k campaign counted 598 such reports here).
        for (const r of results) expect(['ok', 'P13_RECORD_CONFLICT', 'P13_TRANSITION']).toContain(r);
        wins += results.filter((r) => r === 'ok').length;
        conflicts += results.filter((r) => r === 'P13_RECORD_CONFLICT').length;
        falseRollbacks += results.filter((r) => r === 'P13_RECORD_ROLLBACK').length;
        const recs = await storageInvariants(kv, ids);
        for (const id of ids) {
          const rev = recs.get(id)?.revision ?? 0;
          // No lost update and no phantom update: the stored revision counts exactly the reported successes.
          expect(rev, 'lost update').toBeGreaterThanOrEqual(3 + (commits.get(id) ?? 0));
          expect(rev, 'phantom update').toBeLessThanOrEqual(3 + (commits.get(id) ?? 0) + (rollbacks.get(id) ?? 0));
        }
        // One salt for everybody.
        expect(kv.raw.has(SALT_KEY) || [...recs.values()].every((r) => r.evidence?.txHash === undefined)).toBe(true);
      }),
      HEAVY,
    );
    expect(wins).toBeGreaterThan(0);
    expect(conflicts).toBeGreaterThan(0);
    auditNote('audit.concurrency.claims-race.false-rollbacks', { falseRollbacks, wins, conflicts });
  }, T);

  it('injected storage failures and lost acknowledgements: fail closed, never two records per hash, everything still opens', async () => {
    let faults = 0;
    await auditAssertAsync(
      'audit.concurrency.faults',
      fc.asyncProperty(fc.integer({ min: 1, max: 3 }), fc.array(opArb, { minLength: 2, maxLength: 10 }), fc.integer(), fc.constantFrom(0.02, 0.05, 0.15), async (tabsN, ops, seed, rate) => {
        const kv = createMemoryKv();
        const rnd = prng(seed);
        const stats = { faults: 0 };
        const setup = new ConfidentialRecordStore(kv, sealer, NS);
        const ids = [idOf(0), idOf(1), idOf(2)];
        for (const id of ids) await authorize(setup, id);
        const tabs = Array.from({ length: tabsN }, () => new ConfidentialRecordStore(chaoticKv(kv, rnd, rate, stats), sealer, NS));
        const attempts = new Map<string, number>(ids.map((id) => [id, 0]));
        const returned = new Map<string, number>();
        await Promise.all(
          ops.map(async (o) => {
            const store = tabs[o.tab % tabs.length]!;
            const id = ids[o.rec % ids.length]!;
            attempts.set(id, (attempts.get(id) ?? 0) + 1);
            try {
              const cur = await store.load(id);
              if (cur === undefined) throw new Error('record vanished');
              const next = await store.update(id, cur.revision, patch(o.op, TXS[o.tx]!));
              returned.set(id, Math.max(returned.get(id) ?? 0, next.revision));
            } catch (e) {
              if (e instanceof InjectedFault) return;
              if (!(e instanceof P13Error)) throw e;
              expect(['P13_RECORD_CONFLICT', 'P13_TRANSITION', 'P13_RECORD_ROLLBACK']).toContain(e.code);
            }
          }),
        );
        faults += stats.faults;
        const recs = await storageInvariants(kv, ids);
        for (const id of ids) {
          const rev = recs.get(id)?.revision ?? 0;
          expect(rev).toBeGreaterThanOrEqual(3);
          expect(rev).toBeLessThanOrEqual(3 + (attempts.get(id) ?? 0));
          // A reported success is durable.
          expect(rev).toBeGreaterThanOrEqual(returned.get(id) ?? 0);
        }
        // After the crash: a restarted tab can still move a free record forward (no wedged namespace unless the salt is
        // the documented lost-salt case, which this campaign never creates).
        const restarted = new ConfidentialRecordStore(kv, sealer, NS);
        const freeTx = `0x${'9c'.repeat(32)}`;
        for (const id of ids) {
          const r = recs.get(id)!;
          if (r.state === 'authorized') {
            await restarted.update(id, r.revision, patch('submit-tx', freeTx));
            break;
          }
        }
        await storageInvariants(kv, ids);
      }),
      HEAVY,
    );
    expect(faults).toBeGreaterThan(0);
  }, T);

  it('concurrent creates of one id from many tabs: exactly one wins and its record is stored intact', async () => {
    await auditAssertAsync(
      'audit.concurrency.create-same-id',
      fc.asyncProperty(fc.integer({ min: 2, max: 12 }), fc.integer(), async (n, seed) => {
        const kv = createMemoryKv();
        const rnd = prng(seed);
        const stats = { faults: 0 };
        const id = idOf(7);
        const results = await Promise.all(
          Array.from({ length: n }, async (_, i) => {
            try {
              await new ConfidentialRecordStore(chaoticKv(kv, rnd, 0, stats), sealer, NS).create(record(id, i + 1));
              return i;
            } catch (e) {
              if (!(e instanceof P13Error)) throw e;
              expect(e.code).toBe('P13_RECORD_CONFLICT');
              return -1;
            }
          }),
        );
        const winners = results.filter((r) => r >= 0);
        expect(winners).toHaveLength(1);
        const stored = await new ConfidentialRecordStore(kv, sealer, NS).load(id);
        expect(stored?.planDigest).toBe(`sha256:${((winners[0] as number) + 1).toString(16).padStart(2, '0').repeat(32)}`);
      }),
      HEAVY,
    );
  }, T);

  it('many concurrent claims through ONE store instance (shared salt resolution) on fresh storage', async () => {
    let burstRollbacks = 0;
    await auditAssertAsync(
      'audit.concurrency.single-store-burst',
      fc.asyncProperty(fc.array(opArb, { minLength: 2, maxLength: 16 }), fc.integer(), async (ops, seed) => {
        const kv = createMemoryKv();
        const rnd = prng(seed);
        const setup = new ConfidentialRecordStore(kv, sealer, NS);
        const ids = [idOf(0), idOf(1), idOf(2), idOf(3)];
        for (const id of ids) await authorize(setup, id);
        const store = new ConfidentialRecordStore(chaoticKv(kv, rnd, 0, { faults: 0 }), sealer, NS);
        const out = await Promise.all(
          ops.map(async (o) => {
            const id = ids[o.rec % ids.length]!;
            try {
              const cur = await store.load(id);
              await store.update(id, cur!.revision, patch(o.op, TXS[o.tx]!));
              return 'ok';
            } catch (e) {
              if (!(e instanceof P13Error)) throw e;
              return e.code;
            }
          }),
        );
        // No P13_RECORD_ROLLBACK (FZ-02/FZ-03 regression; 1,151 reports in the pre-fix 100k campaign).
        for (const r of out) expect(['ok', 'P13_RECORD_CONFLICT', 'P13_TRANSITION']).toContain(r);
        burstRollbacks += out.filter((r) => r === 'P13_RECORD_ROLLBACK').length;
        await storageInvariants(kv, ids);
      }),
      HEAVY,
    );
    auditNote('audit.concurrency.single-store-burst.false-rollbacks', { burstRollbacks });
  }, T);

  // FZ-01 (2026-12-09 audit): failed at case 14 before the post-claim salt re-read and still fails at case 866 of 100k
  // after it (counterexample [3, 9, false]: the salt key deleted from outside between two fresh tabs' claims). The CI
  // default run count passes. Open residual: see AUDIT_20261209.md and DEVIATIONS P13-55. The deterministic case the
  // re-read does close is `regression.audit-FZ-01.test.ts`.
  it('claim-salt removal racing two claims for one hash from two tabs never leaves two records holding the hash', async () => {
    let bothCommitted = 0;
    await auditAssertAsync(
      'audit.concurrency.salt-removal-race',
      fc.asyncProperty(fc.integer(), fc.integer({ min: 0, max: 40 }), fc.boolean(), async (seed, removeAt, preSalt) => {
        const kv = createMemoryKv();
        const rnd = prng(seed);
        const setup = new ConfidentialRecordStore(kv, sealer, NS);
        const [x, y] = [idOf(0), idOf(1)];
        await authorize(setup, x);
        await authorize(setup, y);
        if (preSalt) {
          // A salt exists but no claim key yet (e.g. a claim whose write was lost): set up through a third record whose
          // claim key is then removed, which is the documented storage-loss case for claim keys.
          const z = idOf(2);
          await authorize(setup, z);
          await setup.update(z, 3, patch('submit-tx', `0x${'ee'.repeat(32)}`));
          for (const k of [...kv.raw.keys()]) if (k.includes('/tx-')) kv.raw.delete(k);
        }
        let calls = 0;
        const hook = (): Promise<void> => {
          if (++calls === removeAt) kv.raw.delete(SALT_KEY);
          return Promise.resolve();
        };
        const a = new ConfidentialRecordStore(chaoticKv(kv, rnd, 0, { faults: 0 }, hook), sealer, NS);
        const b = new ConfidentialRecordStore(chaoticKv(kv, rnd, 0, { faults: 0 }, hook), sealer, NS);
        const tx = TXS[0]!;
        const res = await Promise.all(
          [[a, x], [b, y]].map(async ([s, id]) => {
            try {
              await (s as ConfidentialRecordStore).update(id as string, 3, patch('submit-tx', tx));
              return 'ok';
            } catch (e) {
              if (!(e instanceof P13Error)) throw e;
              return e.code;
            }
          }),
        );
        if (res[0] === 'ok' && res[1] === 'ok') bothCommitted++;
        // Never two records with one hash (P13-45), whatever happened to the salt key.
        const fresh = new ConfidentialRecordStore(kv, sealer, NS);
        const rx = await fresh.load(x);
        const ry = await fresh.load(y);
        expect(rx?.evidence?.txHash === tx && ry?.evidence?.txHash === tx, `both records hold the hash: ${JSON.stringify(res)}`).toBe(false);
      }),
      HEAVY,
    );
    void bothCommitted;
  }, T);
});
