/** Regression tests for the EVM findings (EV-*) of the metadata-hardening audit. Seeded, so failures reproduce. */
import { readFileSync } from 'node:fs';
import { generateKeySet } from '@ghostpay/core-crypto';
import fc from 'fast-check';
import { decodeFunctionData, encodeFunctionData, parseAbi } from 'viem';
import { describe, expect, it } from 'vitest';
import { buildDirectPayment, type DirectPaymentInput } from './direct.js';
import { assertOnlyAllowedTxFields } from './gas.js';
import { MetadataHardeningError } from './guard.js';
import { coarsenExpiry, coarsenQuoteExpiry, coarsenQuoteTimestamp } from './invoice.js';
import { planRelease, RelayerPinning, validateRelayerUrls, type ReleaseOptions } from './release.js';
import { alignedScanRange, dedupeLogs, pruneSeen, validateRpcRoles, type AlignedScanOptions } from './scan.js';
import { CANONICAL_ANNOUNCER } from './tags.js';
import { constRng, seededRng } from './testutil.testutil.js';

function codeOf(fn: () => unknown): string {
  try {
    fn();
  } catch (e) {
    if (e instanceof MetadataHardeningError) return e.code;
    throw e;
  }
  return 'NO_THROW';
}

const ROUTER = `0x${'22'.repeat(20)}`;
const STEALTH = `0x${'11'.repeat(20)}`;
const TOKEN = `0x${'33'.repeat(20)}`;
const EPH = generateKeySet(seededRng(9)).spendingPublicKey;
const DIRECT: DirectPaymentInput = {
  chainId: 31337,
  announcer: CANONICAL_ANNOUNCER,
  routerAddress: ROUTER,
  stealthAddress: STEALTH,
  asset: { kind: 'erc20', token: TOKEN },
  amount: 5n,
  ephemeralPublicKey: EPH,
  metadata: new Uint8Array([7]),
};
const ANNOUNCE_ABI = parseAbi(['function announce(uint256 schemeId, address stealthAddress, bytes ephemeralPubKey, bytes metadata)']);
const ERC20_ABI = parseAbi(['function transfer(address to, uint256 amount) returns (bool)']);
const hex = (b: Uint8Array): `0x${string}` => `0x${Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')}`;

describe('EV-1 buildDirectPayment: the announcement is sent before the funds', () => {
  it('returns announce first, then transfer, for erc20 and native (funds never precede their announcement)', () => {
    for (const asset of [{ kind: 'erc20', token: TOKEN }, { kind: 'native' }] as const) {
      const r = buildDirectPayment({ ...DIRECT, asset });
      expect(r.calls.map((c) => c.label)).toEqual(['announce', 'transfer']);
      expect(r.calls[0].to).toBe(CANONICAL_ANNOUNCER);
      expect(r.calls[0].value).toBe(0n);
    }
  });
  it('keeps the calldata of both calls byte-identical (only the order changed)', () => {
    const announce = encodeFunctionData({ abi: ANNOUNCE_ABI, functionName: 'announce', args: [1n, STEALTH as `0x${string}`, hex(EPH), '0x07'] });
    const erc20 = buildDirectPayment(DIRECT);
    expect(erc20.calls[0]).toEqual({ label: 'announce', to: CANONICAL_ANNOUNCER, data: announce, value: 0n });
    expect(erc20.calls[1]).toEqual({
      label: 'transfer',
      to: TOKEN,
      data: encodeFunctionData({ abi: ERC20_ABI, functionName: 'transfer', args: [STEALTH as `0x${string}`, 5n] }),
      value: 0n,
    });
    const native = buildDirectPayment({ ...DIRECT, asset: { kind: 'native' } });
    expect(native.calls[0]).toEqual({ label: 'announce', to: CANONICAL_ANNOUNCER, data: announce, value: 0n });
    expect(native.calls[1]).toEqual({ label: 'transfer', to: STEALTH, data: '0x', value: 5n });
    expect(decodeFunctionData({ abi: ANNOUNCE_ABI, data: native.calls[0].data as `0x${string}` }).args[0]).toBe(1n);
  });
  it('still refuses every bad input before building anything', () => {
    expect(codeOf(() => buildDirectPayment({ ...DIRECT, announcer: ROUTER }))).toBe('POLICY_REJECTED');
  });
});

describe('EV-11 buildDirectPayment: a swapped address field is refused', () => {
  it('rejects a stealth address equal to the token or the announcer (any case), and a token equal to the announcer', () => {
    const upper = (a: string): string => `0x${a.slice(2).toUpperCase()}`;
    for (const stealth of [TOKEN, upper(TOKEN)]) {
      expect(codeOf(() => buildDirectPayment({ ...DIRECT, stealthAddress: stealth }))).toBe('POLICY_REJECTED');
    }
    for (const asset of [{ kind: 'erc20', token: TOKEN }, { kind: 'native' }] as const) {
      expect(codeOf(() => buildDirectPayment({ ...DIRECT, asset, stealthAddress: CANONICAL_ANNOUNCER }))).toBe('POLICY_REJECTED');
      expect(codeOf(() => buildDirectPayment({ ...DIRECT, asset, stealthAddress: CANONICAL_ANNOUNCER.toLowerCase() }))).toBe('POLICY_REJECTED');
    }
    expect(codeOf(() => buildDirectPayment({ ...DIRECT, asset: { kind: 'erc20', token: CANONICAL_ANNOUNCER } }))).toBe('POLICY_REJECTED');
  });
  it('error text names no address', () => {
    let err: unknown;
    try {
      buildDirectPayment({ ...DIRECT, stealthAddress: TOKEN });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(MetadataHardeningError);
    expect((err as Error).message).not.toMatch(/0x|3333/);
  });
  it('the router check still wins (POLICY_REJECTED) and distinct addresses still build', () => {
    expect(codeOf(() => buildDirectPayment({ ...DIRECT, stealthAddress: ROUTER, asset: { kind: 'erc20', token: ROUTER } }))).toBe('POLICY_REJECTED');
    expect(codeOf(() => buildDirectPayment(DIRECT))).toBe('NO_THROW');
    expect(codeOf(() => buildDirectPayment({ ...DIRECT, asset: { kind: 'native' } }))).toBe('NO_THROW');
  });
});

describe('EV-3 alignedScanRange: every plan reaches wantedFrom, so resuming always advances', () => {
  const opts = (o: Partial<AlignedScanOptions> & { wantedFrom: number; head: number }): AlignedScanOptions => ({ chainId: 31337, ...o });
  it('rejects the audit configs whose budget cannot cover the lookback (small provider window, deep lookback)', () => {
    expect(codeOf(() => alignedScanRange(opts({ wantedFrom: 19_999, head: 25_000, windowSize: 100 }), constRng(0)))).toBe('INVALID_INPUT');
    expect(codeOf(() => alignedScanRange(opts({ wantedFrom: 59_999, head: 70_000, maxExtraGrids: 5 }), constRng(0)))).toBe('INVALID_INPUT');
    expect(codeOf(() => alignedScanRange(opts({ wantedFrom: 75_000, head: 80_000, windowSize: 250 }), constRng(0)))).toBe('INVALID_INPUT');
  });
  it('accepts a budget of exactly (maxExtraGrids + 1) grids and then reaches wantedFrom at the deepest lookback', () => {
    const exact = { grid: 1000, maxExtraGrids: 1, windowSize: 100, maxRequests: 20 };
    expect(codeOf(() => alignedScanRange(opts({ ...exact, maxRequests: 19, wantedFrom: 5_999, head: 9_000 })))).toBe('INVALID_INPUT');
    // constRng(0xff) draws the largest lookback (1 extra grid); 5_999 % 1000 = 999 is the largest remainder.
    const r = alignedScanRange(opts({ ...exact, wantedFrom: 5_999, head: 9_000 }), constRng(0xff));
    expect(r.fromBlock).toBe(4_000);
    expect(r.toBlock).toBe(5_999);
    expect(r.truncated).toBe(true);
  });
  it('the defaults still work and a resume loop from the defaults reaches the head', () => {
    let wantedFrom = 12_345;
    const head = 400_000;
    for (let i = 0; i < 100; i++) {
      const r = alignedScanRange(opts({ wantedFrom, head }), seededRng(i + 1));
      expect(r.toBlock).toBeGreaterThanOrEqual(wantedFrom);
      if (!r.truncated) {
        expect(r.toBlock).toBe(head);
        return;
      }
      wantedFrom = r.toBlock + 1;
    }
    expect.unreachable('resume loop did not reach the head');
  });
  const config = fc.record({
    grid: fc.integer({ min: 1, max: 3000 }),
    maxExtraGrids: fc.integer({ min: 0, max: 6 }),
    windowSize: fc.integer({ min: 1, max: 1500 }),
    maxRequests: fc.integer({ min: 1, max: 60 }),
    wantedFrom: fc.nat({ max: 200_000 }),
    span: fc.nat({ max: 6000 }),
  });
  const covers = (c: { grid: number; maxExtraGrids: number; windowSize: number; maxRequests: number }): boolean =>
    c.windowSize * c.maxRequests >= (c.maxExtraGrids + 1) * c.grid;
  it('property: a plan reaches wantedFrom (toBlock >= wantedFrom, truncation honest), or the config is INVALID_INPUT', () => {
    let accepted = 0;
    fc.assert(
      fc.property(config, fc.nat({ max: 0xffff }), (c, seed) => {
        const o = opts({ ...c, head: c.wantedFrom + c.span });
        if (!covers(c)) {
          expect(codeOf(() => alignedScanRange(o, seededRng(seed + 1)))).toBe('INVALID_INPUT');
          return;
        }
        accepted++;
        const r = alignedScanRange(o, seededRng(seed + 1));
        expect(r.fromBlock).toBeLessThanOrEqual(c.wantedFrom);
        expect(r.toBlock).toBeGreaterThanOrEqual(c.wantedFrom);
        expect(r.truncated).toBe(r.toBlock < o.head);
      }),
      { seed: 0x6d68, numRuns: 400 },
    );
    expect(accepted).toBeGreaterThan(50);
  });
  it('property: resuming at toBlock + 1 strictly advances, terminates at the head and leaves no gap', () => {
    fc.assert(
      fc.property(config, fc.nat({ max: 0xffff }), (c, seed) => {
        fc.pre(covers(c));
        const head = c.wantedFrom + c.span;
        const rng = seededRng(seed + 1);
        let wantedFrom = c.wantedFrom;
        for (let calls = 0; calls <= c.span + 1; calls++) {
          const r = alignedScanRange(opts({ ...c, wantedFrom, head }), rng);
          expect(r.fromBlock).toBeLessThanOrEqual(wantedFrom); // no gap: the plan starts at or before the resume point
          expect(r.toBlock).toBeGreaterThanOrEqual(wantedFrom);
          if (!r.truncated) {
            expect(r.toBlock).toBe(head);
            return;
          }
          expect(r.toBlock + 1).toBeGreaterThan(wantedFrom); // strictly advances
          wantedFrom = r.toBlock + 1;
        }
        expect.unreachable('resume loop did not terminate');
      }),
      { seed: 0x6d68, numRuns: 300 },
    );
  });
});

describe('EV-5 dedupeLogs: block-bound keys, and `seen` rolled back together with the store', () => {
  interface Ann {
    readonly blockNumber: bigint;
    readonly blockHash: string;
    readonly logIndex: number;
    readonly transactionHash?: string;
    readonly id: string;
  }
  /** Shape of a chain-adapters `ScannedAnnouncement` (only the fields dedupe touches). */
  const ann = (blockNumber: bigint, hashByte: string, logIndex: number, transactionHash?: string): Ann => {
    const blockHash = `0x${hashByte.repeat(32)}`;
    return { blockNumber, blockHash, logIndex, ...(transactionHash === undefined ? {} : { transactionHash }), id: `${blockHash}:${String(logIndex)}` };
  };
  it('reorg rollback (audit scenario): pruning `seen` with the dropped announcements keeps the re-fetched payment', () => {
    const seen = new Map<string, bigint>();
    const payment = ann(100n, 'a1', 3);
    let store = dedupeLogs([payment], 0, seen);
    expect(store).toEqual([payment]);
    // chain-adapters FetchResult.reorg = { rolledBackTo: 0n }: drop stored announcements >= 0, and their keys.
    const rolledBackTo = 0n;
    store = store.filter((a) => a.blockNumber < rolledBackTo);
    expect(pruneSeen(seen, rolledBackTo)).toBe(1);
    store = [...store, ...dedupeLogs([payment], 0, seen)]; // block 100 was not reorged: same log again
    expect(store).toEqual([payment]);
  });
  it('pruneSeen removes exactly the keys at or above the rollback block', () => {
    const seen = new Map<string, bigint>();
    const [a, b, c] = [ann(5n, '01', 0), ann(9n, '02', 0), ann(10n, '03', 1)];
    dedupeLogs([a, b, c], 0, seen);
    expect([...seen.entries()]).toEqual([[a.id, 5n], [b.id, 9n], [c.id, 10n]]);
    expect(pruneSeen(seen, 9)).toBe(2);
    expect([...seen.keys()]).toEqual([a.id]);
    expect(dedupeLogs([a, b, c], 0, seen)).toEqual([b, c]);
    expect(pruneSeen(seen, 11n)).toBe(0);
  });
  it('the default key is the block-bound `id`: announcements without a transaction hash are not collapsed', () => {
    const [a1, a2] = [ann(10n, '01', 0), ann(11n, '02', 0)];
    expect(dedupeLogs([a1, a2], 0, new Set<string>())).toEqual([a1, a2]);
    // The same transaction re-included in a reorged block (new blockHash, same logIndex) is a new log.
    const tx = `0x${'cc'.repeat(32)}`;
    const seen = new Set<string>();
    expect(dedupeLogs([ann(200n, 'b1', 0, tx)], 0, seen)).toHaveLength(1);
    expect(dedupeLogs([ann(200n, 'b2', 0, tx)], 0, seen)).toHaveLength(1);
  });
  it('a Set `seen` is rolled back with clear(), as documented', () => {
    const seen = new Set<string>();
    const payment = ann(100n, 'a1', 3);
    expect(dedupeLogs([payment], 0, seen)).toHaveLength(1);
    seen.clear();
    expect(dedupeLogs([payment], 0, seen)).toEqual([payment]);
  });
  it('the default key needs a non-empty string id; nothing is recorded on error', () => {
    const seen = new Map<string, bigint>();
    for (const id of [undefined, null, 5, '', {}]) {
      expect(codeOf(() => dedupeLogs([ann(1n, '01', 0), { blockNumber: 1n, id } as never], 0, seen))).toBe('INVALID_INPUT');
    }
    expect(seen.size).toBe(0);
  });
  it('pruneSeen validates its arguments and removes nothing on error', () => {
    for (const s of [new Set<string>(), {}, null, [], 'x']) expect(codeOf(() => pruneSeen(s as never, 0))).toBe('INVALID_INPUT');
    for (const b of [-1, 1.5, NaN, '5', null, -1n]) expect(codeOf(() => pruneSeen(new Map(), b as never))).toBe('INVALID_INPUT');
    const bad = new Map<string, unknown>([['a', 5n], ['b', 'x'], ['c', 9n]]);
    expect(codeOf(() => pruneSeen(bad as never, 0))).toBe('INVALID_INPUT');
    expect(bad.size).toBe(3);
  });
});

describe('EV-10 assertOnlyAllowedTxFields: no field can hide outside the checked own keys', () => {
  const ok = { from: '0x1', to: '0x2', data: '0x', value: '0x0' };
  it('rejects an inherited toJSON that adds nonce, fee and type fields to the serialised request (audit probe)', () => {
    const proto = {
      toJSON(this: Record<string, unknown>): Record<string, unknown> {
        return { ...this, nonce: '0x7', maxPriorityFeePerGas: '0x1', type: '0x2' };
      },
    };
    const tx = Object.assign(Object.create(proto) as Record<string, unknown>, ok);
    expect(Object.keys(tx)).toEqual(Object.keys(ok)); // the old own-enumerable check saw only allowed keys
    expect(JSON.stringify(tx)).toContain('"nonce"'); // what a JSON-RPC serialiser sends
    expect(codeOf(() => assertOnlyAllowedTxFields(tx))).toBe('POLICY_REJECTED');
  });
  it('rejects a class instance (methods such as toJSON live on its prototype)', () => {
    class Tx {
      public readonly to = '0x2';
      public toJSON(): Record<string, unknown> {
        return { to: this.to, nonce: '0x9' };
      }
    }
    expect(codeOf(() => assertOnlyAllowedTxFields(new Tx() as unknown as Record<string, unknown>))).toBe('POLICY_REJECTED');
  });
  it('rejects inherited fields, which by-name readers (viem formatTransactionRequest) pick up', () => {
    expect(codeOf(() => assertOnlyAllowedTxFields(Object.create({ maxFeePerGas: 1 }) as Record<string, unknown>))).toBe('POLICY_REJECTED');
    const nullProtoCarrier = Object.assign(Object.create(null) as Record<string, unknown>, { nonce: 1 });
    expect(codeOf(() => assertOnlyAllowedTxFields(Object.assign(Object.create(nullProtoCarrier) as Record<string, unknown>, ok)))).toBe('POLICY_REJECTED');
  });
  it('rejects a non-enumerable own field or toJSON (property reads and JSON.stringify ignore enumerability)', () => {
    const hidden: Record<string, unknown> = { ...ok };
    Object.defineProperty(hidden, 'nonce', { value: '0x1', enumerable: false });
    expect(codeOf(() => assertOnlyAllowedTxFields(hidden))).toBe('POLICY_REJECTED');
    const toJson: Record<string, unknown> = { ...ok };
    Object.defineProperty(toJson, 'toJSON', { value: () => ({ nonce: '0x1' }), enumerable: false });
    expect(codeOf(() => assertOnlyAllowedTxFields(toJson))).toBe('POLICY_REJECTED');
  });
  it('a polluted Object.prototype (here in another realm) fails closed', async () => {
    const vm = await import('node:vm');
    const polluted = vm.runInNewContext('Object.prototype.nonce = 1; ({ to: "0x2" })') as Record<string, unknown>;
    expect(codeOf(() => assertOnlyAllowedTxFields(polluted))).toBe('POLICY_REJECTED');
  });
  it('still accepts plain literals (bigint values too), null-prototype objects and literals from another realm', async () => {
    expect(codeOf(() => assertOnlyAllowedTxFields(ok))).toBe('NO_THROW');
    expect(codeOf(() => assertOnlyAllowedTxFields({ ...ok, gas: 21_000n, value: 0n, chainId: 1 }))).toBe('NO_THROW');
    expect(codeOf(() => assertOnlyAllowedTxFields(Object.assign(Object.create(null) as Record<string, unknown>, ok)))).toBe('NO_THROW');
    const vm = await import('node:vm');
    expect(codeOf(() => assertOnlyAllowedTxFields(vm.runInNewContext('({ to: "0x2", gas: "0x5208" })') as Record<string, unknown>))).toBe('NO_THROW');
  });
});

describe('EV-7 planRelease: every release leaves the relayer its minimum deadline margin', () => {
  /** `apps/relayer` config.ts default `deadline.minSeconds` (`minDeadlineSeconds`). */
  const RELAYER_MIN_DEADLINE_SEC = 30;
  /** `apps/relayer` service.ts admission: a sweep with `deadline <= floor(now / 1000) + minDeadlineSeconds` is refused. */
  const relayerAccepts = (deadlineSec: number, atMs: number, minSec: number): boolean =>
    deadlineSec > Math.floor(atMs / 1000) + minSec;
  const base: ReleaseOptions = { chainId: 31337, nowMs: 1_000_000, windowSec: 60 };
  const statusOf = (deadlineSec: number, extra: Partial<ReleaseOptions> = {}): string =>
    planRelease([{ id: 'x', deadlineSec }], { ...base, ...extra }, seededRng(7))[0]?.status ?? 'none';

  it('rejects the audit case: a deadline 1 s past the window, which the relayer refuses at a late release', () => {
    // now = 1000 s, window 60 s: a release can land at 1060 s, where the relayer needs deadline > 1090.
    expect(relayerAccepts(1061, base.nowMs + 60_000, RELAYER_MIN_DEADLINE_SEC)).toBe(false);
    expect(statusOf(1061)).toBe('rejected');
  });
  it('defaults to the relayer default of 30 s: rejected up to now + window + 30, scheduled after', () => {
    expect(statusOf(1090)).toBe('rejected');
    expect(statusOf(1091)).toBe('scheduled');
    expect(statusOf(1090, { marginSec: 30 })).toBe('rejected');
    expect(statusOf(1091, { marginSec: 30 })).toBe('scheduled');
  });
  it('marginSec 0 keeps the window-only rule; a larger relayer minimum moves the boundary', () => {
    expect(statusOf(1060, { marginSec: 0 })).toBe('rejected');
    expect(statusOf(1061, { marginSec: 0 })).toBe('scheduled');
    expect(statusOf(1180, { marginSec: 120 })).toBe('rejected');
    expect(statusOf(1181, { marginSec: 120 })).toBe('scheduled');
  });
  it('property: scheduled exactly when the relayer accepts even the latest release; every release < deadline - margin', () => {
    let scheduled = 0;
    let rejected = 0;
    fc.assert(
      fc.property(
        fc.nat({ max: 4_000_000_000_000 }),
        fc.integer({ min: 1, max: 3600 }),
        fc.option(fc.integer({ min: 0, max: 3600 }), { nil: undefined }),
        fc.array(fc.integer({ min: -2, max: 3 }), { maxLength: 4 }),
        fc.array(fc.integer({ min: -50, max: 7300 }), { maxLength: 4 }),
        fc.nat({ max: 0xffff }),
        (nowMs, windowSec, marginSec, near, far, seed) => {
          const margin = marginSec ?? RELAYER_MIN_DEADLINE_SEC;
          const nowSec = Math.floor(nowMs / 1000);
          // `near` sits on the boundary (first schedulable deadline: now + window + margin + 1), `far` anywhere.
          const deadlines = [...near.map((d) => nowSec + windowSec + margin + d), ...far.map((d) => Math.max(0, nowSec + d))];
          const sweeps = deadlines.map((deadlineSec, i) => ({ id: `s${i}`, deadlineSec }));
          const opts: ReleaseOptions = marginSec === undefined ? { chainId: 31337, nowMs, windowSec } : { chainId: 31337, nowMs, windowSec, marginSec };
          const plan = planRelease(sweeps, opts, seededRng(seed + 1));
          expect(plan).toHaveLength(sweeps.length);
          const latestMs = nowMs + windowSec * 1000;
          for (const d of plan) {
            const deadlineSec = deadlines[Number(d.id.slice(1))] as number;
            expect(d.status === 'scheduled').toBe(relayerAccepts(deadlineSec, latestMs, margin));
            if (d.status === 'scheduled') {
              scheduled++;
              expect(d.releaseAtMs).toBeGreaterThanOrEqual(nowMs);
              expect(d.releaseAtMs).toBeLessThanOrEqual(latestMs);
              expect(d.releaseAtMs).toBeLessThan((deadlineSec - margin) * 1000);
              expect(relayerAccepts(deadlineSec, d.releaseAtMs, margin)).toBe(true);
            } else {
              rejected++;
            }
          }
        },
      ),
      { seed: 0x6d68, numRuns: 400 },
    );
    expect(scheduled).toBeGreaterThan(100);
    expect(rejected).toBeGreaterThan(100);
  });
  it('rejects times that are not non-negative safe integers, and margins outside 0..3600 (INVALID_INPUT)', () => {
    const ok = [{ id: 'a', deadlineSec: 1e9 }];
    for (const marginSec of [-1, 1.5, NaN, Infinity, 3601, '30', 30n]) {
      expect(codeOf(() => planRelease(ok, { ...base, marginSec: marginSec as never }))).toBe('INVALID_INPUT');
    }
    for (const nowMs of [-1, 0.5, 1_000_000.5, -Infinity, 2 ** 53, Number.MAX_SAFE_INTEGER]) {
      expect(codeOf(() => planRelease(ok, { ...base, nowMs }))).toBe('INVALID_INPUT');
    }
    for (const deadlineSec of [-1, 1e9 + 0.5, -Infinity, 2 ** 53]) {
      expect(codeOf(() => planRelease([{ id: 'a', deadlineSec }], base))).toBe('INVALID_INPUT');
    }
    expect(codeOf(() => planRelease(ok, { ...base, windowSec: 3600, marginSec: 3600 }))).toBe('NO_THROW');
    expect(planRelease([{ id: 'a', deadlineSec: 0 }], { ...base, nowMs: 0 })).toEqual([{ id: 'a', status: 'rejected', reason: 'DEADLINE_TOO_CLOSE' }]);
  });
  it('reads each sweep field once: a getter cannot swap the deadline after it was checked', () => {
    let reads = 0;
    const sweep = {
      id: 'g',
      get deadlineSec(): number {
        reads++;
        return reads === 1 ? 1e9 : 1.5;
      },
    };
    const plan = planRelease([sweep], base, seededRng(2));
    expect(reads).toBe(1);
    expect(plan[0]?.status).toBe('scheduled');
  });
});

describe('EV-9 RPC roles and relayers are told apart by host, not by full URL', () => {
  /** Pairs that reach one host: scheme, port and path differ, or the host is spelled another way. */
  const SAME_HOST: readonly (readonly [string, string])[] = [
    ['https://rpc.example/v2/key-a', 'https://rpc.example/v2/key-b'], // two API keys on one provider host
    ['https://RPC.Example/a', 'https://rpc.example/a'], // case only
    ['https://RPC.Example/a', 'https://rpc.example/b'], // case and path
    ['https://rpc.example./a', 'https://rpc.example/a'], // one trailing dot
    ['https://Rpc.Example./a', 'https://rpc.example/b'],
    ['https://rpc.example:8443/a', 'https://rpc.example/a'], // port
    ['http://127.0.0.1:8545', 'http://localhost:8546'], // loopback aliases
    ['http://127.1:8545', 'http://127.0.0.1:8545/x'],
    ['http://[::1]:8545', 'http://localhost:8545'],
    ['https://localhost./rpc', 'http://127.0.0.1:1'],
    ['https://node.localhost/a', 'http://localhost:8545'],
    ['https://0x7f.1/a', 'https://127.0.0.2/b'],
    ['https://[::ffff:127.0.0.1]/a', 'http://localhost:8545'],
    ['https://0.0.0.0/a', 'https://[::]/b'],
  ];
  /** Pairs on different hosts, including names that only look like loopback or like each other. */
  const OTHER_HOST: readonly (readonly [string, string])[] = [
    ['https://scan.example/v2/k', 'https://query.example/v2/k'],
    ['https://a.example', 'https://a.example.example'],
    ['https://localhost.example', 'http://localhost:8545'],
    ['https://notlocalhost', 'http://localhost:8545'],
    ['https://127.0.0.1.example', 'http://127.0.0.1:8545'],
    ['https://[2001:db8::1]', 'http://[::1]:8545'],
  ];
  it('validateRpcRoles: two endpoints on one host are not separated, either way round', () => {
    for (const [scan, query] of SAME_HOST) {
      expect(validateRpcRoles(31337, { scan, query }).separated, `${scan} | ${query}`).toBe(false);
      expect(validateRpcRoles(31337, { scan: query, query: scan }).separated, `${query} | ${scan}`).toBe(false);
    }
  });
  it('validateRpcRoles: different hosts are separated, and the normalised URLs come back unchanged', () => {
    for (const [scan, query] of OTHER_HOST) {
      expect(validateRpcRoles(31337, { scan, query }).separated, `${scan} | ${query}`).toBe(true);
    }
    expect(validateRpcRoles(31337, { scan: 'https://Scan.example./v2/k/', query: 'https://query.example/v2/k' })).toEqual({
      scan: 'https://scan.example./v2/k',
      query: 'https://query.example/v2/k',
      separated: true,
    });
  });
  it('validateRelayerUrls and RelayerPinning refuse two URLs on one host, so failover always changes host', () => {
    for (const [a, b] of SAME_HOST) {
      expect(codeOf(() => validateRelayerUrls([a, b])), `${a} | ${b}`).toBe('INVALID_INPUT');
      expect(codeOf(() => new RelayerPinning(['https://other.example', a, b]))).toBe('INVALID_INPUT');
    }
    for (const pair of OTHER_HOST) expect(validateRelayerUrls(pair)).toHaveLength(2);
    const pin = new RelayerPinning(['https://r1.example/a', 'https://r2.example/a'], seededRng(4));
    const first = pin.assign('s');
    expect(new URL(pin.failover('s', true)).hostname).not.toBe(new URL(first).hostname);
  });
  it('error text names no host', () => {
    let err: unknown;
    try {
      validateRelayerUrls(['https://secret-relay.example/a', 'https://secret-relay.example/b']);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(MetadataHardeningError);
    expect((err as Error).message).not.toMatch(/secret|relay\.example/);
  });
});

describe('Info: coarsenExpiry never returns a time invoice-schema refuses', () => {
  /** `MAX_INVOICE_TIME` in packages/invoice-schema/src/schema.ts: 9999-12-31T23:59:59Z, inclusive. */
  const MAX_INVOICE_TIME = 253_402_300_799;
  const c = { chainId: 31337 };
  it('the copied maximum still equals the invoice-schema constant', () => {
    const schema = readFileSync(new URL('../../invoice-schema/src/schema.ts', import.meta.url), 'utf8');
    const m = /const MAX_INVOICE_TIME = ([0-9_]+);/.exec(schema);
    expect(Number(m?.[1]?.replaceAll('_', ''))).toBe(MAX_INVOICE_TIME);
  });
  it('refuses a rounded expiry past 9999-12-31T23:59:59Z (LIMIT_EXCEEDED); the last grid point still passes', () => {
    expect(coarsenExpiry(253_402_297_200, c)).toBe(253_402_297_200); // 9999-12-31T23:00:00Z
    expect(codeOf(() => coarsenExpiry(253_402_297_201, c))).toBe('LIMIT_EXCEEDED'); // would round to 10000-01-01T00:00:00Z
    expect(codeOf(() => coarsenExpiry(MAX_INVOICE_TIME, c))).toBe('LIMIT_EXCEEDED');
    expect(coarsenExpiry(MAX_INVOICE_TIME, { ...c, gridSec: 1 })).toBe(MAX_INVOICE_TIME);
    expect(codeOf(() => coarsenExpiry(MAX_INVOICE_TIME + 1, { ...c, gridSec: 1 }))).toBe('LIMIT_EXCEEDED');
    expect(codeOf(() => coarsenExpiry(2 ** 40 + 1, c))).toBe('LIMIT_EXCEEDED');
    expect(codeOf(() => coarsenExpiry(Number.MAX_SAFE_INTEGER, c))).toBe('LIMIT_EXCEEDED');
  });
  it('property: the exact bigint round-up, or LIMIT_EXCEEDED exactly when that is past the maximum', () => {
    let refused = 0;
    fc.assert(
      fc.property(
        fc.oneof(fc.nat({ max: MAX_INVOICE_TIME }), fc.integer({ min: MAX_INVOICE_TIME - 2 * 86_400, max: MAX_INVOICE_TIME + 86_400 })),
        fc.integer({ min: 1, max: 86_400 }),
        (t, g) => {
          const want = ((BigInt(t) + BigInt(g) - 1n) / BigInt(g)) * BigInt(g);
          if (want > BigInt(MAX_INVOICE_TIME)) {
            refused++;
            expect(codeOf(() => coarsenExpiry(t, { ...c, gridSec: g }))).toBe('LIMIT_EXCEEDED');
          } else {
            expect(BigInt(coarsenExpiry(t, { ...c, gridSec: g }))).toBe(want);
          }
        },
      ),
      { seed: 0x6d68, numRuns: 600 },
    );
    expect(refused).toBeGreaterThan(20);
  });
  it('the error text is fixed (no time value)', () => {
    let err: unknown;
    try {
      coarsenExpiry(253_402_299_999, c);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(MetadataHardeningError);
    expect((err as Error).message).not.toMatch(/[0-9]/);
  });
});

describe('EV-4 coarsenQuoteExpiry: the quote expiry no longer gives back the creation second', () => {
  const c = { chainId: 31337 };
  /** Result, or the error code of a MetadataHardeningError; anything else is rethrown. */
  const outcome = (fn: () => number): number | string => {
    try {
      return fn();
    } catch (e) {
      if (e instanceof MetadataHardeningError) return e.code;
      throw e;
    }
  };
  /** The three invoice time fields (invoice-schema: expiresAt, quote.timestamp, quote.expiresAt), all coarsened. */
  const coarseFields = (nowSec: number, quoteTtl: number, invoiceTtl: number, gridSec: number): [number, number, number] => {
    const o = { chainId: 31337, gridSec };
    return [coarsenExpiry(nowSec + invoiceTtl, o), coarsenQuoteTimestamp(nowSec, nowSec, o), coarsenQuoteExpiry(nowSec + quoteTtl, o)];
  };

  it('rounds quote.expiresAt up to the grid', () => {
    expect(coarsenQuoteExpiry(1_700_000_600, c)).toBe(1_700_002_800);
    expect(coarsenQuoteExpiry(3600, c)).toBe(3600);
    expect(coarsenQuoteExpiry(3601, c)).toBe(7200);
    expect(coarsenQuoteExpiry(0, c)).toBe(0);
    expect(coarsenQuoteExpiry(1_700_000_601, { ...c, gridSec: 300 })).toBe(1_700_000_700);
  });
  it('has the semantics, bounds and errors of coarsenExpiry (same result or same code for any input)', () => {
    const time = fc.oneof(
      fc.nat({ max: 253_402_300_799 }),
      fc.integer({ min: 253_402_300_799 - 86_400, max: Number.MAX_SAFE_INTEGER }),
      fc.constantFrom<unknown>(-1, 1.5, NaN, Infinity, '5', 5n, null, undefined),
    );
    const opts = fc.record({
      chainId: fc.constantFrom<unknown>(31337, 11155111, 84532, 1, '31337'),
      gridSec: fc.constantFrom<unknown>(undefined, 1, 60, 3600, 86_400, 0, 86_401, 1.5, '60'),
    });
    fc.assert(
      fc.property(time, opts, (t, o) => {
        expect(outcome(() => coarsenQuoteExpiry(t as never, o as never))).toBe(outcome(() => coarsenExpiry(t as never, o as never)));
      }),
      { seed: 0x6d68, numRuns: 600 },
    );
  });
  it('with all three helpers applied, every invoice time field lands on the grid and the schema order holds', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1_600_000_000, max: 4_000_000_000 }),
        fc.integer({ min: 1, max: 86_400 }),
        fc.integer({ min: 0, max: 30 * 86_400 }),
        fc.constantFrom(60, 300, 900, 3600, 86_400),
        (now, quoteTtl, extra, g) => {
          const [expiresAt, quoteTimestamp, quoteExpiresAt] = coarseFields(now, quoteTtl, quoteTtl + extra, g);
          for (const t of [expiresAt, quoteTimestamp, quoteExpiresAt]) expect(t % g).toBe(0);
          expect(quoteTimestamp).toBeLessThanOrEqual(now);
          expect(quoteExpiresAt).toBeGreaterThanOrEqual(now + quoteTtl); // never shorter than asked
          expect(quoteExpiresAt - (now + quoteTtl)).toBeLessThan(g); // at most one grid step longer
          expect(quoteExpiresAt).toBeGreaterThanOrEqual(quoteTimestamp); // invoice-schema: quote.expiresAt >= quote.timestamp
          expect(quoteExpiresAt).toBeLessThanOrEqual(expiresAt); // the quote still ends with the invoice
        },
      ),
      { seed: 0x6d68, numRuns: 500 },
    );
  });
  it('with TTLs of whole grid steps, every creation second inside one grid step gives the same three fields', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 444_444, max: 1_111_111 }),
        fc.constantFrom(300, 900, 3600),
        fc.integer({ min: 1, max: 4 }),
        fc.integer({ min: 0, max: 48 }),
        fc.nat(),
        fc.nat(),
        (k, g, quoteSteps, extraSteps, a, b) => {
          const step = k * g; // a grid instant; every second strictly after it, up to the next one
          const at = (n: number): [number, number, number] => coarseFields(step + 1 + (n % (g - 1)), quoteSteps * g, (quoteSteps + extraSteps) * g, g);
          expect(at(a)).toEqual(at(b));
        },
      ),
      { seed: 0x6d68, numRuns: 500 },
    );
    // Example: invoices made 7 s and 41 min 13 s into one hour (hour grid, 1 h quote, 24 h invoice).
    const t0 = 1_700_002_800; // a whole hour
    expect(coarseFields(t0 + 7, 3600, 86_400, 3600)).toEqual(coarseFields(t0 + 2473, 3600, 86_400, 3600));
  });
  it('documented residual: a TTL that is not a whole grid step still shows the end of the grid step', () => {
    const t0 = 1_700_002_800;
    // 10-minute quote at the hour grid: made at :40 the quote ends on the next hour, made at :55 one hour later.
    expect(coarseFields(t0 + 40 * 60, 600, 86_400, 3600)[2]).toBe(t0 + 3600);
    expect(coarseFields(t0 + 55 * 60, 600, 86_400, 3600)[2]).toBe(t0 + 7200);
  });
});
