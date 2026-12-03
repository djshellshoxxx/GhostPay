/**
 * Seeded, bounded adversarial pass over encrypted note-record parsing and seed recovery.
 *
 * Every case is deterministic: the PRNG seeds below are the regression record. The lineage oracle is an
 * independent model of the event history; it never calls the recovery code it checks. Synthetic keys only.
 */
import { getAddress, type Address, type Hex } from 'viem';
import { describe, expect, it } from 'vitest';
import { scrypt } from '@noble/hashes/scrypt.js';
import { PoolSdkError } from './errors.js';
import { prepareWithdrawal, type PrepareWithdrawArgs } from './flows.js';
import { MAX_VALUE, SNARK_SCALAR_FIELD } from './field.js';
import { commitment, deriveNoteSecrets, nullifierHash, precommitment, type Note } from './notes.js';
import { recoverNotes, type RecoveredNotes } from './recover.js';
import { MAX_NOTE_RECORDS, MAX_NOTE_STORE_CHARS, exportSeedEncrypted, importSeedEncrypted, openNotes, restoreNotes, sealNotes, toRecord, type NoteRecord } from './store.js';
import { SyncedPool, type PoolEvt } from './sync.js';
import { A1, A2, POOL, SEED, dep, foreignDeposit, sealRawRecords, sealRawV1, wd, withOther, withSeed } from './fixtures.testutil.js';

/** Regression seeds. Add a minimized failing seed here rather than replacing an existing one. */
const SEEDS = [0x5eed0001, 0x5eed0002, 0x5eed0003, 0x0c0ffee5, 0x00817817, 0x00808808, 0x00802802, 0x7e57f00d];
const TX: Hex = `0x${'cd'.repeat(32)}`;
const OTHER_POOL: Address = getAddress('0x2000000000000000000000000000000000000002');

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
const pick = (rnd: () => number, n: number): number => Math.floor(rnd() * n);
function shuffle<T>(rnd: () => number, xs: readonly T[]): T[] {
  const out = [...xs];
  for (let i = out.length - 1; i > 0; i--) {
    const j = pick(rnd, i + 1);
    [out[i], out[j]] = [out[j] as T, out[i] as T];
  }
  return out;
}

type Use = 'live-deposit' | 'live-change' | 'withdrawn' | 'ragequit' | 'zero-change';
interface ModelNote { readonly index: number; readonly value: bigint; readonly label: bigint; readonly deposit: boolean }

const secretsAt = (index: number) => deriveNoteSecrets(withSeed, 31337, POOL, index);
const commitAt = (index: number, value: bigint, label: bigint): bigint => commitment(value, label, precommitment(secretsAt(index)));

/** Independent model: random deposits, partial/full withdrawals with fresh change, ragequits, foreign noise. */
function lineage(seed: number, steps: number) {
  const rnd = prng(seed);
  const events: PoolEvt[] = [];
  const live: ModelNote[] = [];
  const uses = new Map<number, Use>();
  let block = 1n;
  let next = 0;
  let label = 1_000_000n;
  let foreign = 0;
  for (let s = 0; s < steps; s++) {
    block++;
    const r = rnd();
    if (live.length === 0 || r < 0.3) {
      const value = BigInt(1 + pick(rnd, 1000));
      events.push(dep(withSeed, next, value, label, block));
      live.push({ index: next, value, label, deposit: true });
      uses.set(next, 'live-deposit');
      next++;
      label++;
    } else if (r < 0.4) {
      events.push(foreignDeposit(foreign++, block, BigInt(1 + pick(rnd, 1000))));
    } else if (r < 0.88) {
      const [n] = live.splice(pick(rnd, live.length), 1) as [ModelNote];
      const withdrawn = 1n + BigInt(pick(rnd, Number(n.value)));
      const rem = n.value - withdrawn;
      events.push(wd(nullifierHash(secretsAt(n.index).nullifier), withdrawn, commitAt(next, rem, n.label), block));
      uses.set(n.index, 'withdrawn');
      if (rem > 0n) {
        live.push({ index: next, value: rem, label: n.label, deposit: false });
        uses.set(next, 'live-change');
      } else {
        uses.set(next, 'zero-change');
      }
      next++;
    } else {
      const [n] = live.splice(pick(rnd, live.length), 1) as [ModelNote];
      events.push({ kind: 'ragequit', blockNumber: block, logIndex: 0, txHash: TX, depositor: A1, commitment: commitAt(n.index, n.value, n.label), label: n.label, value: n.value });
      uses.set(n.index, 'ragequit');
    }
  }
  return { events, head: block, live, uses, next };
}

function mirror(events: readonly PoolEvt[], head: bigint, chainId = 31337, pool: Address = POOL): SyncedPool {
  const st = new SyncedPool(chainId, pool, 1n);
  st.append(events, head);
  return st;
}

const view = (r: RecoveredNotes) => ({
  nextIndex: r.nextIndex,
  notes: r.notes.map((n) => `${n.index}:${n.value}:${n.label}:${n.spent === true}:${n.leafIndex ?? -1}`).sort(),
});
const liveOf = (r: RecoveredNotes): string[] => r.notes.filter((n) => n.spent !== true).map((n) => `${n.index}:${n.value}:${n.label}`).sort();
const modelLive = (m: readonly ModelNote[]): string[] => m.map((n) => `${n.index}:${n.value}:${n.label}`).sort();

function codeOf(f: () => unknown): string {
  try { f(); return 'ok'; } catch (e) { return e instanceof PoolSdkError ? e.code : `foreign:${String(e)}`; }
}
async function asyncCodeOf(f: () => Promise<unknown>): Promise<string> {
  try { await f(); return 'ok'; } catch (e) { return e instanceof PoolSdkError ? e.code : `foreign:${String(e)}`; }
}

describe.each(SEEDS)('seeded lineage recovery %#', (seed) => {
  const m = lineage(seed, 24);
  const scan = m.next + 4;

  it('recovers exactly the model live set and the first unused index, independent of event order', () => {
    const rnd = prng(seed ^ 0xa5a5a5a5);
    const once = recoverNotes(withSeed, mirror(shuffle(rnd, m.events), m.head), scan);
    expect(liveOf(once)).toEqual(modelLive(m.live));
    expect(once.nextIndex).toBe(m.next);
    // No live value without a model counterpart; zero-value change never appears as a note.
    expect(once.notes.every((n) => n.value > 0n)).toBe(true);
    // Chunked synchronization at random block boundaries yields the same reconstruction.
    const chunked = new SyncedPool(31337, POOL, 1n);
    let from = 2n;
    while (from <= m.head) {
      const to = from + BigInt(pick(rnd, 5));
      const end = to > m.head ? m.head : to;
      chunked.append(shuffle(rnd, m.events.filter((e) => e.blockNumber >= from && e.blockNumber <= end)), end);
      from = end + 1n;
    }
    expect(view(recoverNotes(withSeed, chunked, scan))).toEqual(view(once));
  });

  it('recovers nothing under a wrong seed, pool or chain scope', () => {
    expect(recoverNotes(withOther, mirror(m.events, m.head), scan)).toEqual({ notes: [], nextIndex: 0 });
    expect(recoverNotes(withSeed, mirror(m.events, m.head, 31337, OTHER_POOL), scan)).toEqual({ notes: [], nextIndex: 0 });
    expect(recoverNotes(withSeed, mirror(m.events, m.head, 84532), scan)).toEqual({ notes: [], nextIndex: 0 });
  });

  it('refuses every detectably consumed change index and accepts the recovered next index', () => {
    const st = mirror(m.events, m.head);
    const input = m.live[0];
    if (input === undefined) return;
    const note: Note = { chainId: 31337, pool: POOL, index: input.index, value: input.value, label: input.label, ...secretsAt(input.index) };
    const args = (newIndex: number): PrepareWithdrawArgs => ({
      option: 'SP-EXIT', withSeed, synced: st, note, scope: 123n, withdrawnValue: 1n,
      recipient: '0x00000000000000000000000000000000000000d1', submitter: { kind: 'self', submitter: A2 },
      asp: { kind: 'none' }, deadline: 9999n, newIndex, minCrowd: 0,
    });
    const root = st.tree.root();
    const before = st.events.length;
    for (const [index, use] of m.uses) {
      // Spent, ragequit and deposit-held indices are visible in public events. An index used only by a live
      // or zero-value change note is not, which is why recoverNotes().nextIndex stays a caller obligation.
      if (use === 'live-change' || use === 'zero-change') continue;
      expect([index, use, codeOf(() => prepareWithdrawal(args(index)))]).toEqual([index, use, 'INVALID_INPUT']);
    }
    const fresh = recoverNotes(withSeed, st, scan).nextIndex;
    expect(codeOf(() => prepareWithdrawal(args(fresh)))).toBe('ok');
    expect(st.tree.root()).toBe(root);
    expect(st.events.length).toBe(before);
  });

  it('round-trips reordered and duplicated note records verbatim and rejects them under a wrong seed', async () => {
    const rnd = prng(seed ^ 0x3c3c3c3c);
    const recovered = recoverNotes(withSeed, mirror(m.events, m.head), scan).notes.map(toRecord);
    const records: NoteRecord[] = shuffle(rnd, [...recovered, ...recovered.filter(() => rnd() < 0.3)]);
    const blob = await sealNotes(withSeed, records);
    const back = await openNotes(withSeed, blob);
    // The store is a cache: no silent merge, reorder or drop; recovery from the seed stays the authority.
    expect(back).toEqual(records);
    for (const [i, n] of restoreNotes(withSeed, back).entries()) {
      expect(n.nullifier).toBe(secretsAt(records[i]?.index as number).nullifier);
    }
    expect(await asyncCodeOf(() => openNotes(withOther, blob))).toBe('STORE_CORRUPT');
  });
});

const VALID: NoteRecord = { chainId: 31337, pool: POOL, index: 2, value: '55', label: '9', leafIndex: 4, spent: false };
const BAD_FIELDS: Record<string, readonly unknown[]> = {
  chainId: [1, '31337', 31337.5, null, -1, 2 ** 53],
  pool: [42, '0x123', 'not-an-address', null, `0x${'g'.repeat(40)}`],
  index: [-1, 1.5, 2 ** 32, '1', null, true],
  value: ['-1', '', '01', '0x1', (MAX_VALUE + 1n).toString(), 1, ' 1', '1e3', null],
  label: [SNARK_SCALAR_FIELD.toString(), '-0', 'abc', 5, '9 ', null],
  leafIndex: [-1, 2 ** 32, '3', 1.5, null, false],
  spent: ['false', 0, null, 1],
};

describe.each(SEEDS)('seeded note-store parsing %#', (seed) => {
  it('fails closed on every mutation of an authenticated envelope', async () => {
    const rnd = prng(seed);
    const blob = await sealNotes(withSeed, [VALID, { ...VALID, index: 3, leafIndex: 5 }]);
    const env = JSON.parse(blob) as { v: number; iv: string; ct: string };
    const ct = Uint8Array.from(atob(env.ct), (c) => c.charCodeAt(0));
    const enc = (u: Uint8Array): string => btoa(Array.from(u, (b) => String.fromCharCode(b)).join(''));
    const mutations: Array<() => string> = [
      () => { const c = ct.slice(); const i = pick(rnd, c.length); c[i] = (c[i] as number) ^ (1 << pick(rnd, 8)); return JSON.stringify({ ...env, ct: enc(c) }); },
      () => JSON.stringify({ ...env, ct: enc(ct.slice(0, pick(rnd, ct.length))) }),
      () => JSON.stringify({ ...env, ct: enc(Uint8Array.from([...ct, pick(rnd, 256)])) }),
      () => JSON.stringify({ ...env, iv: enc(new Uint8Array(pick(rnd, 2) === 0 ? 11 : 13)) }),
      () => { const iv = Uint8Array.from(atob(env.iv), (c) => c.charCodeAt(0)); const k = pick(rnd, 12); iv[k] = (iv[k] as number) ^ 1; return JSON.stringify({ ...env, iv: enc(iv) }); },
      () => JSON.stringify({ ...env, v: [0, 2, '1', null][pick(rnd, 4)] }),
      () => { const o: Record<string, unknown> = { ...env }; delete o[['v', 'iv', 'ct'][pick(rnd, 3)] as string]; return JSON.stringify(o); },
      () => JSON.stringify({ ...env, ct: `${env.ct.slice(0, -2)}!*` }),
      () => ['null', '[]', '1', '"x"', '{', '', 'true'][pick(rnd, 7)] as string,
      () => Array.from({ length: pick(rnd, 64) }, () => String.fromCharCode(pick(rnd, 128))).join(''),
    ];
    for (let i = 0; i < 60; i++) {
      const which = pick(rnd, mutations.length);
      const mutated = (mutations[which] as () => string)();
      expect([seed, i, which, await asyncCodeOf(() => openNotes(withSeed, mutated))]).toEqual([seed, i, which, 'STORE_CORRUPT']);
    }
  });

  it('rejects authenticated records with an invalid field and never seals them', async () => {
    const rnd = prng(seed ^ 0x0badf00d);
    const fields = Object.keys(BAD_FIELDS);
    for (let i = 0; i < 12; i++) {
      const field = fields[pick(rnd, fields.length)] as string;
      const values = BAD_FIELDS[field] as readonly unknown[];
      const bad = { ...VALID, [field]: values[pick(rnd, values.length)] };
      const records = shuffle(rnd, [VALID, bad, { ...VALID, index: 7 }]);
      expect([field, bad[field as keyof typeof bad], await asyncCodeOf(async () => openNotes(withSeed, await sealRawRecords(records)))])
        .toEqual([field, bad[field as keyof typeof bad], 'STORE_CORRUPT']);
      expect(await asyncCodeOf(() => sealNotes(withSeed, records))).toBe('INVALID_INPUT');
    }
  });
});

describe('note-store resource bounds', () => {
  it('strips unknown fields instead of carrying them through', async () => {
    const back = await openNotes(withSeed, await sealRawRecords([{ ...VALID, nullifier: '1', secret: '2' }]));
    expect(back).toEqual([VALID]);
    expect(Object.keys(back[0] as object).sort()).toEqual(Object.keys(VALID).sort());
  });

  it('bounds new exports only; a larger legacy v1 store still opens', async () => {
    expect(await asyncCodeOf(() => openNotes(withSeed, 5 as never))).toBe('STORE_CORRUPT');
    expect(await asyncCodeOf(() => openNotes(withSeed, ' '.repeat(MAX_NOTE_STORE_CHARS + 1)))).toBe('STORE_CORRUPT');
    // Earlier sealNotes had no record-count limit: an authenticated store above the export bound must open.
    const legacy = await sealRawRecords(new Array<NoteRecord>(MAX_NOTE_RECORDS + 1).fill(VALID));
    const back = await openNotes(withSeed, legacy);
    expect(back.length).toBe(MAX_NOTE_RECORDS + 1);
    expect(back[MAX_NOTE_RECORDS]).toEqual(VALID);
    // Invalid content is still refused after authentication, whatever the count.
    const many = await sealRawV1({ v: 1, records: new Array<number>(MAX_NOTE_RECORDS + 1).fill(0) });
    expect(await asyncCodeOf(() => openNotes(withSeed, many))).toBe('STORE_CORRUPT');
    const access = (): never => { throw new Error('unexpected seed access'); };
    expect(await asyncCodeOf(() => sealNotes(access as never, new Array<NoteRecord>(MAX_NOTE_RECORDS + 1).fill(VALID)))).toBe('INVALID_INPUT');
  });

  it('accepts the maximum record count it can seal', async () => {
    const records = new Array<NoteRecord>(MAX_NOTE_RECORDS).fill(VALID);
    const back = await openNotes(withSeed, await sealNotes(withSeed, records));
    expect(back.length).toBe(MAX_NOTE_RECORDS);
  });
});

describe('seed backup resource bounds', () => {
  const passphrase = 'synthetic passphrase';

  it('rejects wrong salt or IV lengths before key derivation and tolerates padded legacy envelopes', async () => {
    const env = JSON.parse(await exportSeedEncrypted(withSeed, passphrase, { logN: 10 })) as Record<string, unknown>;
    const enc = (n: number): string => btoa(String.fromCharCode(...new Uint8Array(n)));
    for (const patch of [{ salt: enc(15) }, { salt: enc(17) }, { salt: enc(4096) }, { iv: enc(11) }, { iv: enc(16) }, { salt: '%%%' }]) {
      expect(await asyncCodeOf(() => importSeedEncrypted(JSON.stringify({ ...env, ...patch }), passphrase))).toBe('STORE_CORRUPT');
    }
    // No envelope-size ceiling: earlier exports had none, and size adds only linear work before the fixed-cost KDF.
    expect(await asyncCodeOf(async () => (await importSeedEncrypted(`${JSON.stringify(env)}${' '.repeat(4096)}`, passphrase)).dispose())).toBe('ok');
    expect(await asyncCodeOf(() => importSeedEncrypted('null', passphrase))).toBe('STORE_CORRUPT');
    expect(await asyncCodeOf(() => importSeedEncrypted(7 as never, passphrase))).toBe('STORE_CORRUPT');
  });

  it('imports a legacy backup of a seed longer than the export bound', async () => {
    // Independent re-implementation of the earlier exporter, which had no seed-length limit.
    const seed = new Uint8Array(2048).fill(9);
    const salt = new Uint8Array(16).fill(1);
    const iv = new Uint8Array(12).fill(2);
    const raw = scrypt(new TextEncoder().encode(passphrase), salt, { N: 2 ** 10, r: 8, p: 1, dkLen: 32 });
    const key = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt']);
    raw.fill(0);
    const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: new TextEncoder().encode('ghostpay/pool-notes/v1') }, key, seed);
    const b64 = (u: Uint8Array): string => Buffer.from(u).toString('base64');
    const blob = JSON.stringify({ v: 1, logN: 10, salt: b64(salt), iv: b64(iv), ct: b64(new Uint8Array(ct)) });
    expect(blob.length).toBeGreaterThan(2048);
    const box = await importSeedEncrypted(blob, passphrase);
    try { expect(box.equals(seed)).toBe(true); } finally { box.dispose(); }
  });

  it('bounds the seed length of new exports', async () => {
    for (const length of [1024, 1025]) {
      const seed = new Uint8Array(length).fill(5);
      const code = await asyncCodeOf(async () => {
        const box = await importSeedEncrypted(await exportSeedEncrypted((f) => f(seed), passphrase, { logN: 10 }), passphrase);
        try { expect(box.equals(seed)).toBe(true); } finally { box.dispose(); }
      });
      expect([length, code]).toEqual([length, length <= 1024 ? 'ok' : 'INVALID_INPUT']);
    }
  });

  it('wrong seed material never opens another seed’s note store', async () => {
    const box = await importSeedEncrypted(await exportSeedEncrypted((f) => f(SEED.slice()), passphrase, { logN: 10 }), passphrase);
    try {
      const blob = await sealNotes(withSeed, [VALID]);
      expect(await openNotes((f) => box.use(f), blob)).toEqual([VALID]);
      expect(await asyncCodeOf(() => openNotes(withOther, blob))).toBe('STORE_CORRUPT');
    } finally {
      box.dispose();
    }
  });
});
