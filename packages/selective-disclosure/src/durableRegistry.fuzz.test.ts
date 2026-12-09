/**
 * Seeded model-based fuzz for the durable receipt-issuance registry. Test-only.
 *
 * Each case runs a random schedule over a small pool of (namespace, address spelling) pairs with fault injection,
 * overlapping calls from two "tabs", reloads (fresh instances over the surviving store) and persistent record
 * corruption. Invariants checked after every step, not just "no crash":
 *   I1 for one (namespace, address), `recorded` is never granted to both kinds, across reloads and faults;
 *   I2 a granted mark is persisted: the store holds exactly that kind's label for the key (unless corruption was injected);
 *   I3 the store holds only the two v1 labels or injected garbage; injected garbage is never overwritten;
 *   I4 a refusal ('already-*') is only returned when the opposite kind was granted earlier or is persisted;
 *   I5 only hashed keys under the registry prefix are written; no address text appears in a key;
 *   I6 namespaces never see each other's marks (only their own grants appear under their own keys).
 * Scale: GHOSTPAY_P12_FUZZ_SEEDS (default 20) x GHOSTPAY_P12_FUZZ_CASES (default 500 per seed). Replay one failure with
 * GHOSTPAY_P12_FUZZ_REPLAY=<seed>:<case>. Failing (seed, case) pairs appear in the assertion message.
 */
import { describe, expect, it } from 'vitest';
import { DURABLE_REGISTRY_KEY_PREFIX, DurableReceiptIssuanceRegistry } from './durableRegistry.js';
import { FaultStore, type Fault } from './testutil/faultStore.testutil.js';
import type { HexString } from './types.js';

const SEEDS = Number(process.env['GHOSTPAY_P12_FUZZ_SEEDS'] ?? 20);
const CASES = Number(process.env['GHOSTPAY_P12_FUZZ_CASES'] ?? 500);
const REPLAY = process.env['GHOSTPAY_P12_FUZZ_REPLAY'];
const BASE_SEED = 0x5d12_0001;

function rngFor(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const ADDRS: readonly string[] = [
  '0x1111111111111111111111111111111111111111',
  '0xABCDEFabcdefABCDEFabcdefABCDEFabcdefABCD',
  '0xabcdefabcdefabcdefabcdefabcdefabcdefabcd', // same address as the line above, other spelling
  '0x00000000000000000000000000000000000000ff',
  '0xFFfFfFffFFfffFFfFFfFFFFFffFFFffffFfFFFfF',
];
const NAMESPACES = ['acct-a', 'acct-b', 'acct-c'] as const;
const FAULTS: readonly Fault[] = [
  'none',
  'none',
  'none',
  'none',
  'none',
  'none',
  'throw-before',
  'throw-after',
  'drop-write',
  'garbage-read',
  'bad-cas-type',
];
const GARBAGE = ['', 'v2:issued', 'garbage', 'v1:Issued', '\u0000'] as const;
const LABEL = { issued: 'v1:issued', exported: 'v1:exported' } as const;
type Kind = keyof typeof LABEL;

/** Returns a description of the first violated invariant, or null. */
async function runCase(seed: number, index: number): Promise<string | null> {
  const rnd = rngFor((Math.imul(seed, 0x9e3779b1) + index) >>> 0);
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)] as T;
  const store = new FaultStore();
  store.yields = () => Math.floor(rnd() * 4);
  const granted = new Map<string, Set<Kind>>(); // storage key -> kinds granted
  const garbage = new Map<string, string>(); // storage key -> injected garbage
  const keyOf = (ns: string, a: string): string =>
    new DurableReceiptIssuanceRegistry(store, ns).storageKey(a as HexString);

  const freshTabs = (): Map<string, DurableReceiptIssuanceRegistry>[] => [
    new Map<string, DurableReceiptIssuanceRegistry>(),
    new Map<string, DurableReceiptIssuanceRegistry>(),
  ];
  let tabs = freshTabs();
  const reg = (tab: number, ns: string): DurableReceiptIssuanceRegistry => {
    const m = tabs[tab] as Map<string, DurableReceiptIssuanceRegistry>;
    let r = m.get(ns);
    if (r === undefined) {
      r = new DurableReceiptIssuanceRegistry(store, ns);
      m.set(ns, r);
    }
    return r;
  };

  const steps = 2 + Math.floor(rnd() * 12);
  for (let s = 0; s < steps; s += 1) {
    const roll = rnd();
    if (roll < 0.1) {
      tabs = freshTabs(); // reload: in-memory state lost, store survives
      continue;
    }
    if (roll < 0.14) {
      const key = keyOf(pick(NAMESPACES), pick(ADDRS));
      const bad = pick(GARBAGE);
      if (!granted.has(key)) {
        store.data.set(key, bad);
        garbage.set(key, bad);
      }
      continue;
    }
    store.faults = Array.from({ length: 8 }, () => pick(FAULTS));
    const n = 1 + Math.floor(rnd() * 3);
    const calls: { key: string; kind: Kind; p: Promise<string> }[] = [];
    for (let i = 0; i < n; i += 1) {
      const ns = pick(NAMESPACES);
      const a = pick(ADDRS);
      const kind: Kind = rnd() < 0.5 ? 'issued' : 'exported';
      const r = reg(Math.floor(rnd() * 2), ns);
      const p = (kind === 'issued' ? r.markIssued(a as HexString) : r.markExported(a as HexString)).catch(
        () => 'threw' as const,
      );
      calls.push({ key: keyOf(ns, a), kind, p });
    }
    const results = await Promise.all(calls.map((c) => c.p));
    store.faults = [];
    for (let i = 0; i < calls.length; i += 1) {
      const { key, kind } = calls[i] as (typeof calls)[number];
      const res = results[i] as string;
      const other: Kind = kind === 'issued' ? 'exported' : 'issued';
      if (res === 'recorded') {
        if (garbage.has(key)) return `I3 granted over garbage ${key}`;
        const set = granted.get(key) ?? new Set<Kind>();
        set.add(kind);
        granted.set(key, set);
        if (set.size > 1) return `I1 both kinds granted for ${key}`;
        if (store.data.get(key) !== LABEL[kind]) return `I2 granted ${kind} not persisted for ${key}`;
      } else if (res === 'already-exported' || res === 'already-issued') {
        const expectOther: Kind = res === 'already-exported' ? 'exported' : 'issued';
        if (expectOther !== other) return `I4 wrong refusal kind ${res} for ${kind}`;
        if (store.data.get(key) !== LABEL[other]) return `I4 refusal without persisted ${other} for ${key}`;
      } else if (res !== 'threw') {
        return `unexpected result ${res}`;
      }
    }
    // Global state checks.
    for (const [key, value] of store.data) {
      if (!key.startsWith(DURABLE_REGISTRY_KEY_PREFIX) || !/^[a-z0-9/-]+$/.test(key))
        return `I5 bad key ${key}`;
      for (const a of ADDRS) if (key.includes(a.slice(2).toLowerCase())) return `I5 address in key ${key}`;
      const injected = garbage.get(key);
      if (injected !== undefined) {
        if (value !== injected) return `I3 garbage overwritten at ${key}`;
      } else if (value !== LABEL.issued && value !== LABEL.exported) {
        return `I3 foreign value at ${key}`;
      }
      const set = granted.get(key);
      if (set !== undefined) {
        const only = [...set][0] as Kind;
        if (value !== LABEL[only]) return `I2 granted ${only} but store holds ${value} at ${key}`;
      }
    }
    for (const key of granted.keys()) if (!store.data.has(key)) return `I2 granted mark vanished ${key}`;
  }
  // I6: grants under one namespace are visible only under that namespace's keys.
  for (const ns of NAMESPACES) {
    const keys = new Set(ADDRS.map((a) => keyOf(ns, a)));
    for (const other of NAMESPACES) {
      if (other === ns) continue;
      for (const a of ADDRS) if (keys.has(keyOf(other, a))) return `I6 key collision ${ns}/${other}`;
    }
  }
  return null;
}

describe('durable receipt registry model-based fuzz', () => {
  it(`holds invariants for ${SEEDS} seeds x ${CASES} cases`, async () => {
    const failures: string[] = [];
    let total = 0;
    if (REPLAY !== undefined) {
      const [s, c] = REPLAY.split(':').map(Number) as [number, number];
      expect(await runCase(s, c)).toBeNull();
      return;
    }
    for (let seedIdx = 0; seedIdx < SEEDS; seedIdx += 1) {
      const seed = BASE_SEED + seedIdx;
      for (let c = 0; c < CASES; c += 1) {
        total += 1;
        const bad = await runCase(seed, c);
        if (bad !== null) {
          failures.push(`seed=${seed} case=${c}: ${bad}`);
          if (failures.length >= 10) break;
        }
      }
      if (failures.length >= 10) break;
    }
    expect(failures).toEqual([]);
    expect(total).toBe(SEEDS * CASES);
    process.stdout.write(`p12 durable registry fuzz: ${total} cases, ${SEEDS} seeds, 0 failures\n`);
  }, 3_600_000);
});
