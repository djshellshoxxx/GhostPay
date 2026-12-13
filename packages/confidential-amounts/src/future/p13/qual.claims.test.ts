/**
 * P13-21 qualification properties for settlement claims (P13-29) and the claim salt (P13-32 / R3-01):
 * - one transaction hash settles at most one record per namespace, across tabs (store instances on one storage) and
 *   under real interleaving of two concurrent claims, with every update's outcome predicted by a restated lifecycle;
 * - storage holds only record keys, claim keys and the sealed salt, and no key or value shows a transaction hash;
 * - a removed or replaced salt while claims exist fails closed for a fresh store and is never silently replaced.
 * Synthetic records, in-memory storage, AES-GCM sealer; no network.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { toResultAsync } from './errors.js';
import { assetDigest } from './asset.js';
import { createAesGcmSealer, generateRecordKey, type RecordSealer } from './cipher.js';
import { CTM_ASSET, NOW } from './fixtures.testutil.js';
import { amountsFromGross, type ConfidentialRecordV1 } from './record.js';
import { ConfidentialRecordStore, createMemoryKv } from './store.js';
import { QUAL_SEED, qualAssertAsync, qualRuns } from '../../qual.testutil.js';

const NS = 'p13:qual-claims:eip155-31337';
const IDS = ['aa'.repeat(16), 'bb'.repeat(16), 'cc'.repeat(16)] as const;
const TXS = [`0x${'5a'.repeat(32)}`, `0x${'6b'.repeat(32)}`] as const;
const SALT_KEY = `${NS}/claim-salt`;
type Op = 'submit-tx' | 'submit' | 'unknown-tx' | 'verify' | 'revert';

/** Lifecycle restated (DEVIATIONS / SPEC): states each operation may start from. */
const FROM: Readonly<Record<Op, readonly string[]>> = {
  'submit-tx': ['authorized', 'unknown', 'verified', 'reverted'],
  submit: ['authorized', 'unknown', 'verified', 'reverted'],
  'unknown-tx': ['submitted', 'unknown'],
  verify: ['submitted', 'unknown'],
  revert: ['submitted', 'unknown'],
};

function record(recordId: string): ConfidentialRecordV1 {
  return {
    schema: 'ghostpay.confidential-record/v1',
    recordId,
    revision: 1,
    state: 'prepared',
    protocolId: 'ctm-cleartext',
    asset: CTM_ASSET,
    assetDigest: assetDigest(CTM_ASSET),
    invoiceDigest: `keccak256:${recordId.slice(0, 2).repeat(32)}`,
    planDigest: `sha256:${recordId.slice(0, 2).repeat(32)}`,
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
      return { state: 'submitted' as const, updatedAt: NOW, evidence: { txHash: tx } };
    case 'submit':
      return { state: 'submitted' as const, updatedAt: NOW };
    case 'unknown-tx':
      return { state: 'unknown' as const, updatedAt: NOW, evidence: { txHash: tx } };
    case 'verify':
      return { state: 'verified' as const, updatedAt: NOW, evidence: { txHash: tx, reason: 'delivered' as const } };
    case 'revert':
      return { state: 'reverted' as const, updatedAt: NOW, evidence: { txHash: tx, reason: 'reverted' as const } };
  }
}

async function run(store: ConfidentialRecordStore, id: string, op: Op, tx: string): Promise<string> {
  const cur = await store.load(id);
  const r = await toResultAsync(() => store.update(id, cur!.revision, patch(op, tx)));
  return r.ok ? 'ok' : r.code;
}

async function authorize(store: ConfidentialRecordStore, id: string): Promise<void> {
  await store.create(record(id));
  await store.update(id, 1, { state: 'reviewed', updatedAt: NOW });
  await store.update(id, 2, { state: 'authorized', updatedAt: NOW });
}

let sealer: RecordSealer;
beforeAll(async () => {
  sealer = createAesGcmSealer(await generateRecordKey());
});

const RUNS = qualRuns(120);

describe('P13-21 one transaction hash settles at most one record: qualification property', () => {
  const step = fc.oneof(
    { weight: 4, arbitrary: fc.record({ kind: fc.constant('one' as const), rec: fc.integer({ min: 0, max: 2 }), op: fc.constantFrom<Op>('submit-tx', 'submit', 'unknown-tx', 'verify', 'revert'), tx: fc.integer({ min: 0, max: 1 }), tab: fc.integer({ min: 0, max: 1 }) }) },
    { weight: 1, arbitrary: fc.record({ kind: fc.constant('race' as const), recs: fc.constantFrom([0, 1], [1, 2], [0, 2]), ops: fc.tuple(fc.constantFrom<Op>('submit-tx', 'verify'), fc.constantFrom<Op>('submit-tx', 'verify')), tx: fc.integer({ min: 0, max: 1 }) }) },
  );

  it('every update outcome equals the restated lifecycle and claim model, across two tabs and concurrent claims', async () => {
    const seen = new Set<string>();
    await qualAssertAsync(
      'claims.one-hash-one-record',
      fc.asyncProperty(fc.array(step, { minLength: 1, maxLength: 8 }), async (steps) => {
        const kv = createMemoryKv();
        const tabs = [new ConfidentialRecordStore(kv, sealer, NS), new ConfidentialRecordStore(kv, sealer, NS)];
        for (const id of IDS) await authorize(tabs[0]!, id);
        const state = new Map<string, { state: string; tx: string | undefined }>(IDS.map((id) => [id, { state: 'authorized', tx: undefined }]));
        const owner = new Map<string, string>();

        /** The model's prediction for one update in isolation. */
        const predict = (id: string, op: Op, tx: string): string => {
          const cur = state.get(id)!;
          if (!FROM[op].includes(cur.state)) return 'P13_TRANSITION';
          if (op === 'submit') return 'ok';
          if (cur.tx !== undefined && cur.tx !== tx) return 'P13_TRANSITION';
          const claims = cur.tx === undefined || op === 'verify' || op === 'revert';
          const held = owner.get(tx);
          return claims && held !== undefined && held !== id ? 'P13_RECORD_CONFLICT' : 'ok';
        };
        const commit = (id: string, op: Op, tx: string): void => {
          const cur = state.get(id)!;
          const to = { 'submit-tx': 'submitted', submit: 'submitted', 'unknown-tx': 'unknown', verify: 'verified', revert: 'reverted' }[op];
          const nextTx = op === 'submit' ? cur.tx : tx;
          state.set(id, { state: to, tx: nextTx });
          if (nextTx !== undefined && !owner.has(nextTx)) owner.set(nextTx, id);
        };

        for (const s of steps) {
          if (s.kind === 'one') {
            const id = IDS[s.rec]!;
            const tx = TXS[s.tx]!;
            const want = predict(id, s.op, tx);
            const got = await run(tabs[s.tab]!, id, s.op, tx);
            seen.add(got);
            expect(got).toBe(want);
            if (got === 'ok') commit(id, s.op, tx);
          } else {
            const [x, y] = [IDS[s.recs[0]], IDS[s.recs[1]]];
            const tx = TXS[s.tx]!;
            const [wx, wy] = [predict(x, s.ops[0], tx), predict(y, s.ops[1], tx)];
            const [gx, gy] = await Promise.all([run(tabs[0]!, x, s.ops[0], tx), run(tabs[1]!, y, s.ops[1], tx)]);
            seen.add(`race:${[gx, gy].sort().join('+')}`);
            if (wx === 'ok' && wy === 'ok' && !owner.has(tx)) {
              // Both would claim a free hash: exactly one wins, the other is refused as a conflict.
              expect([gx, gy].sort()).toEqual(['P13_RECORD_CONFLICT', 'ok']);
            } else {
              expect([gx, gy]).toEqual([wx, wy]);
            }
            if (gx === 'ok') commit(x, s.ops[0], tx);
            if (gy === 'ok') commit(y, s.ops[1], tx);
          }
          // The stored records agree with the model, and no two records carry one hash.
          const carried = new Map<string, string>();
          for (const id of IDS) {
            const r = await tabs[0]!.load(id);
            expect(r?.state).toBe(state.get(id)!.state);
            const h = r?.evidence?.txHash;
            expect(h).toBe(state.get(id)!.tx);
            if (h !== undefined) {
              expect(carried.get(h)).toBeUndefined();
              carried.set(h, id);
              expect(owner.get(h)).toBe(id);
            }
          }
        }

        // Storage: only record keys, one claim key per claimed hash, and the salt once anything was claimed.
        const keys = [...kv.raw.keys()];
        const own = keys.map((k) => (k.startsWith(`${NS}/`) ? k.slice(NS.length + 1) : '\0foreign'));
        const records = own.filter((k) => /^[0-9a-f]{32}$/.test(k)).length;
        const claims = own.filter((k) => /^tx-[0-9a-f]{64}$/.test(k)).length;
        const salts = own.filter((k) => k === 'claim-salt').length;
        expect({ records, claims, salts, other: keys.length - records - claims - salts }).toEqual({ records: 3, claims: owner.size, salts: owner.size > 0 ? 1 : 0, other: 0 });
        const latin1 = new TextDecoder('latin1');
        for (const tx of TXS) {
          const hex = tx.slice(2);
          expect(keys.some((k) => k.includes(hex))).toBe(false);
          expect([...kv.raw.values()].some((v) => latin1.decode(v).includes(hex))).toBe(false);
        }
        // A fresh store on the same storage sees every claim: a new record cannot take a claimed hash.
        if (owner.size > 0) {
          const fresh = new ConfidentialRecordStore(kv, sealer, NS);
          const z = 'dd'.repeat(16);
          await authorize(fresh, z);
          for (const tx of owner.keys()) expect(await run(fresh, z, 'submit-tx', tx)).toBe('P13_RECORD_CONFLICT');
        }
      }),
      { seed: QUAL_SEED, numRuns: RUNS },
    );
    for (const o of ['ok', 'P13_TRANSITION', 'P13_RECORD_CONFLICT', 'race:P13_RECORD_CONFLICT+ok']) expect(seen).toContain(o);
  });
});

describe('P13-21 claim salt removed or replaced while claims exist (R3-01, ST31): qualification property', () => {
  it('a fresh store fails closed and writes no salt; the holding store restores only its own salt', async () => {
    const seen = new Set<string>();
    await qualAssertAsync(
      'claims.salt-removed-with-claims-fails-closed',
      fc.asyncProperty(
        fc.integer({ min: 1, max: 2 }),
        fc.constantFrom('remove', 'garbage', 'other-salt', 'truncate'),
        fc.constantFrom<Op>('submit-tx', 'verify'),
        async (settled, tamper, op) => {
          const kv = createMemoryKv();
          const holder = new ConfidentialRecordStore(kv, sealer, NS);
          for (let i = 0; i < settled; i++) {
            await authorize(holder, IDS[i]!);
            expect(await run(holder, IDS[i]!, 'submit-tx', TXS[i]!)).toBe('ok');
          }
          const z = IDS[2];
          await authorize(holder, z);
          if (op === 'verify') expect(await run(holder, z, 'submit', '')).toBe('ok');
          const original = kv.raw.get(SALT_KEY)!;
          expect(original).toBeDefined();
          if (tamper === 'remove') kv.raw.delete(SALT_KEY);
          else if (tamper === 'garbage') kv.raw.set(SALT_KEY, Uint8Array.from(original, (b) => b ^ 0x5a));
          else if (tamper === 'truncate') kv.raw.set(SALT_KEY, original.slice(0, original.length - 1));
          else {
            // The salt of another storage of the same namespace and record key (a valid envelope of a different salt).
            const otherKv = createMemoryKv();
            const other = new ConfidentialRecordStore(otherKv, sealer, NS);
            await authorize(other, IDS[0]);
            await run(other, IDS[0], 'submit-tx', TXS[0]);
            kv.raw.set(SALT_KEY, otherKv.raw.get(SALT_KEY)!);
          }
          const tampered = kv.raw.get(SALT_KEY);
          const NEW_TX = `0x${'7c'.repeat(32)}`;

          // A fresh store (another tab, a reload) refuses every claim and never writes a replacement salt.
          const fresh = new ConfidentialRecordStore(kv, sealer, NS);
          const got = await run(fresh, z, op, NEW_TX);
          seen.add(`fresh:${tamper}:${got}`);
          expect(got).toBe(tamper === 'other-salt' ? 'ok' : 'P13_RECORD_CONFLICT');
          if (tamper !== 'other-salt') expect(kv.raw.get(SALT_KEY)).toEqual(tampered);

          // The store that holds the salt puts the same salt back when the key is gone, and refuses a different one.
          if (tamper === 'other-salt') {
            // A store that holds no salt cannot tell a valid replacement from the original (documented residual): the
            // fresh store adopted it. The holding store refuses the different salt for any further claim.
            const w = 'ee'.repeat(16);
            await authorize(holder, w);
            const again = await run(holder, w, 'submit-tx', `0x${'8d'.repeat(32)}`);
            seen.add(`holder:${tamper}:${again}`);
            expect(again).toBe('P13_RECORD_CONFLICT');
            return;
          }
          const held = await run(holder, z, op, NEW_TX);
          seen.add(`holder:${tamper}:${held}`);
          expect(held).toBe(tamper === 'remove' ? 'ok' : 'P13_RECORD_CONFLICT');
          if (tamper === 'remove') {
            expect(kv.raw.has(SALT_KEY)).toBe(true);
            // Same salt: the earlier claims are still visible to a store that opens it afresh.
            const reopened = new ConfidentialRecordStore(kv, sealer, NS);
            const w = 'ee'.repeat(16);
            await authorize(reopened, w);
            for (let i = 0; i < settled; i++) expect(await run(reopened, w, 'submit-tx', TXS[i]!)).toBe('P13_RECORD_CONFLICT');
          } else {
            expect(kv.raw.get(SALT_KEY)).toEqual(tampered);
          }
        },
      ),
      { seed: QUAL_SEED, numRuns: qualRuns(80) },
    );
    for (const t of ['remove', 'garbage', 'truncate']) expect(seen).toContain(`fresh:${t}:P13_RECORD_CONFLICT`);
  });
});
