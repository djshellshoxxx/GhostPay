import fc from 'fast-check';
import type { Address, Hex } from 'viem';
import { describe, expect, it } from 'vitest';
import { PoolSdkError } from './errors.js';
import { commitment, deriveNoteSecrets, noteCommitment, nullifierHash, precommitment, type WithSeed } from './notes.js';
import { recoverNotes } from './recover.js';
import { PoolRelayerClient, type FetchLike } from './relayerClient.js';
import { SyncedPool, syncPool, type DepositEvt, type PoolEvt, type PoolRpc, type WithdrawEvt } from './sync.js';

const CHAIN = 31337;
const POOL: Address = '0x1000000000000000000000000000000000000001';
const OTHER: Address = '0x2000000000000000000000000000000000000002';
const TX: Hex = `0x${'cd'.repeat(32)}`;
const SEED = new Uint8Array(32).fill(19);
const withSeed: WithSeed = (f) => f(SEED);

function makeDep(blockNumber: bigint, logIndex: number, leaf: bigint, pre = 1n, val = 100n, label = 11n): DepositEvt {
  return { kind: 'deposit', blockNumber, logIndex, txHash: TX, depositor: OTHER, commitment: leaf, label, value: val, precommitment: pre };
}

function makeWd(blockNumber: bigint, logIndex: number, spentNullifier: bigint, newCommitment: bigint, value: bigint): WithdrawEvt {
  return {
    kind: 'withdraw',
    blockNumber,
    logIndex,
    txHash: TX,
    recipient: OTHER,
    value,
    relayerFee: 0n,
    spentNullifier,
    newCommitment,
    aspPublisher: '0x0000000000000000000000000000000000000000',
    aspRoot: 0n,
  };
}

describe('ZK20 QA2 Round-2 seeded fuzz campaigns (pool-sdk)', () => {
  it('Property 1 [seed=2026120901]: syncPool reorg atomicity, pre-head checks, and lock cleanup hold under random faults', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.bigInt({ min: 1n, max: 100000n }), { minLength: 1, maxLength: 6 }),
        fc.array(fc.bigInt({ min: 1n, max: 100000n }), { minLength: 1, maxLength: 6 }),
        fc.bigInt({ min: 0n, max: 6n }),
        fc.constantFrom<'ok' | 'rpc_error' | 'mutate_head' | 'mutate_events' | 'concurrent'>('ok', 'rpc_error', 'mutate_head', 'mutate_events', 'concurrent'),
        async (baseLeaves, tailLeaves, reorgDepth, mode) => {
          const initialEvts = baseLeaves.map((leaf, i) => makeDep(BigInt(i + 1), 0, leaf));
          const mirror = new SyncedPool(CHAIN, POOL, 1n);
          mirror.append(initialEvts, BigInt(initialEvts.length));

          const tailStart = baseLeaves.length + 1;
          const canonicalEvts: PoolEvt[] = [
            ...baseLeaves.map((leaf, i) => makeDep(BigInt(i + 1), 0, leaf + 1_000_000n)),
            ...tailLeaves.map((leaf, i) => makeDep(BigInt(tailStart + i), 0, leaf + 2_000_000n)),
          ];
          const headBlock = BigInt(baseLeaves.length + tailLeaves.length);
          const rootBefore = mirror.tree.root();
          const lastBefore = mirror.lastBlock;
          const eventsBefore = [...mirror.events];

          const sliceFor = (from: bigint, to: bigint) =>
            canonicalEvts.filter((e) => e.blockNumber >= from && e.blockNumber <= to);

          if (mode === 'concurrent') {
            let release!: () => void;
            const gate = new Promise<void>((r) => { release = r; });
            const slowRpc: PoolRpc = {
              getChainId: () => Promise.resolve(CHAIN),
              getBlockNumber: async () => {
                await gate;
                return headBlock;
              },
              getPoolEvents: ({ fromBlock, toBlock }) => Promise.resolve(sliceFor(fromBlock, toBlock)),
              isKnownRoot: () => Promise.resolve(true),
            };
            const first = syncPool(slowRpc, POOL, 1n, { prior: mirror, reorgDepth });
            await expect(syncPool(slowRpc, POOL, 1n, { prior: mirror, reorgDepth })).rejects.toMatchObject({ code: 'ROOT_MISMATCH' });
            release();
            await expect(first).resolves.toBe(mirror);
          } else if (mode === 'rpc_error') {
            const failRpc: PoolRpc = {
              getChainId: () => Promise.resolve(CHAIN),
              getBlockNumber: () => Promise.resolve(headBlock),
              getPoolEvents: () => Promise.reject(new Error('transient-rpc')),
              isKnownRoot: () => Promise.resolve(true),
            };
            await expect(syncPool(failRpc, POOL, 1n, { prior: mirror, reorgDepth })).rejects.toThrow('transient-rpc');
            if (reorgDepth > 0n) {
              expect(mirror.lastBlock).toBe(lastBefore);
              expect(mirror.events).toEqual(eventsBefore);
              expect(mirror.tree.root()).toBe(rootBefore);
            }
          } else if (mode === 'mutate_head') {
            const mutRpc: PoolRpc = {
              getChainId: () => Promise.resolve(CHAIN),
              getBlockNumber: () => {
                mirror.append([makeDep(lastBefore + 1n, 0, 999_999n)], lastBefore + 1n);
                return Promise.resolve(lastBefore + 2n);
              },
              getPoolEvents: () => Promise.resolve([]),
              isKnownRoot: () => Promise.resolve(true),
            };
            await expect(syncPool(mutRpc, POOL, 1n, { prior: mirror, reorgDepth })).rejects.toMatchObject({ code: 'ROOT_MISMATCH' });
          } else if (mode === 'mutate_events') {
            const mutEvtRpc: PoolRpc = {
              getChainId: () => Promise.resolve(CHAIN),
              getBlockNumber: () => Promise.resolve(headBlock),
              getPoolEvents: () => {
                mirror.append([makeDep(lastBefore + 1n, 0, 888_888n)], lastBefore + 1n);
                return Promise.resolve([]);
              },
              isKnownRoot: () => Promise.resolve(true),
            };
            await expect(syncPool(mutEvtRpc, POOL, 1n, { prior: mirror, reorgDepth })).rejects.toMatchObject({ code: 'ROOT_MISMATCH' });
          }

          // Rewind lock was released cleanly; a full canonical reorg converges to fresh canonical root
          const cleanRpc: PoolRpc = {
            getChainId: () => Promise.resolve(CHAIN),
            getBlockNumber: () => Promise.resolve(headBlock),
            getPoolEvents: ({ fromBlock, toBlock }) => Promise.resolve(sliceFor(fromBlock, toBlock)),
            isKnownRoot: () => Promise.resolve(true),
          };
          const fullReorgDepth = mirror.lastBlock + 1n;
          await expect(syncPool(cleanRpc, POOL, 1n, { prior: mirror, reorgDepth: fullReorgDepth })).resolves.toBe(mirror);
          const fresh = await syncPool(cleanRpc, POOL, 1n);
          expect(mirror.lastBlock).toBe(fresh.lastBlock);
          expect(mirror.events).toEqual(fresh.events);
          expect(mirror.tree.root()).toBe(fresh.tree.root());
        },
      ),
      { seed: 2026120901, numRuns: 50 },
    );
  });

  it('Property 2 [seed=2026120902]: PoolRelayerClient enforces fetch security policy, 64 KiB cap, and JSON validation across chunks', async () => {
    const encoder = new TextEncoder();
    const okBase = { chainIds: [CHAIN], pools: [{ chainId: CHAIN, pool: POOL }], relayer: POOL, feeTo: OTHER, maxFeeBps: 500 };

    await fc.assert(
      fc.asyncProperty(
        fc.boolean(),
        fc.integer({ min: 1, max: 16 }),
        fc.oneof(
          fc.constant<'valid'>('valid'),
          fc.constant<'oversized_stream'>('oversized_stream'),
          fc.constant<'oversized_text'>('oversized_text'),
          fc.constant<'non_object'>('non_object'),
          fc.constant<'bad_json'>('bad_json'),
        ),
        fc.integer({ min: 1, max: 300_000 }),
        async (redirected, chunkCount, kind, timeoutMs) => {
          let payloadStr = '';
          if (kind === 'valid') payloadStr = JSON.stringify({ ...okBase, version: `v-${String(timeoutMs)}` });
          else if (kind === 'oversized_stream' || kind === 'oversized_text') payloadStr = JSON.stringify({ ...okBase, version: 'x'.repeat(65 * 1024) });
          else if (kind === 'non_object') payloadStr = JSON.stringify([1, 2, 3]);
          else payloadStr = '{not-json';

          const payloadBytes = encoder.encode(payloadStr);
          let seenInit: Parameters<FetchLike>[1] | undefined;

          const fetchImpl: FetchLike = (_url, init) => {
            seenInit = init;
            if (kind === 'oversized_text') {
              return Promise.resolve({ status: 200, redirected, body: null, text: () => Promise.resolve(payloadStr) });
            }
            const step = Math.max(1, Math.ceil(payloadBytes.byteLength / chunkCount));
            let offset = 0;
            const stream = new ReadableStream<Uint8Array>({
              pull(ctrl) {
                if (offset < payloadBytes.byteLength) {
                  ctrl.enqueue(payloadBytes.subarray(offset, offset + step));
                  offset += step;
                } else {
                  ctrl.close();
                }
              },
            });
            return Promise.resolve({ status: 200, redirected, body: stream, text: () => Promise.resolve(payloadStr) });
          };

          const client = new PoolRelayerClient('https://relayer.example', { fetch: fetchImpl, timeoutMs });
          if (kind === 'valid' && !redirected) {
            const res = await client.info();
            expect(res.version).toBe(`v-${String(timeoutMs)}`);
          } else {
            await expect(client.info()).rejects.toMatchObject({ code: 'RELAYER_ERROR' });
          }
          expect(seenInit?.redirect).toBe('error');
          expect(seenInit?.credentials).toBe('omit');
          expect(seenInit?.referrerPolicy).toBe('no-referrer');
          expect(seenInit?.cache).toBe('no-store');
        },
      ),
      { seed: 2026120902, numRuns: 60 },
    );

    fc.assert(
      fc.property(
        fc.oneof(
          fc.constant(0),
          fc.constant(-1),
          fc.constant(Number.NaN),
          fc.constant(Number.POSITIVE_INFINITY),
          fc.double({ min: 1.1, max: 100.9, noNaN: true }).filter((n) => !Number.isInteger(n)),
          fc.integer({ min: 300_001, max: 10_000_000 }),
        ),
        (badTimeout) => {
          expect(() => new PoolRelayerClient('https://relayer.example', { timeoutMs: badTimeout })).toThrow(PoolSdkError);
        },
      ),
      { seed: 2026120902, numRuns: 50 },
    );
  });

  it('Property 3 [seed=2026120903]: recoverNotes terminates on arbitrary cyclic/reused-index graphs without duplicate notes', () => {
    const derived = Array.from({ length: 6 }, (_, i) => deriveNoteSecrets(withSeed, CHAIN, POOL, i));
    const pres = derived.map((s) => precommitment(s));
    const nhs = derived.map((s) => nullifierHash(s.nullifier));

    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            idx: fc.integer({ min: 0, max: 5 }),
            value: fc.bigInt({ min: 1n, max: 500n }),
            label: fc.bigInt({ min: 1n, max: 4n }),
          }),
          { minLength: 1, maxLength: 6 },
        ),
        fc.array(
          fc.record({
            fromIdx: fc.integer({ min: 0, max: 5 }),
            toIdx: fc.integer({ min: 0, max: 5 }),
            remValue: fc.bigInt({ min: 0n, max: 500n }),
            wdValue: fc.bigInt({ min: 0n, max: 500n }),
            label: fc.bigInt({ min: 1n, max: 4n }),
          }),
          { minLength: 0, maxLength: 6 },
        ),
        (deps, wds) => {
          const synced = new SyncedPool(CHAIN, POOL, 1n);
          const evts: PoolEvt[] = [];
          let block = 1n;

          for (const d of deps) {
            const p = pres[d.idx];
            if (p === undefined) continue;
            const c = commitment(d.value, d.label, p);
            evts.push(makeDep(block, 0, c, p, d.value, d.label));
            block += 1n;
          }

          const usedNullifiers = new Set<bigint>();
          for (const w of wds) {
            const nh = nhs[w.fromIdx];
            const toPre = pres[w.toIdx];
            if (nh === undefined || toPre === undefined || usedNullifiers.has(nh)) continue;
            usedNullifiers.add(nh);
            const nc = commitment(w.remValue, w.label, toPre);
            evts.push(makeWd(block, 0, nh, nc, w.wdValue));
            block += 1n;
          }

          synced.append(evts, block);
          const rec = recoverNotes(withSeed, synced, 6);

          const seen = new Set<string>();
          for (const n of rec.notes) {
            const k = `${String(n.index)}:${noteCommitment(n).toString()}`;
            expect(seen.has(k)).toBe(false);
            seen.add(k);
            expect(rec.nextIndex).toBeGreaterThan(n.index);
          }
          expect(rec.nextIndex).toBeGreaterThanOrEqual(0);
          expect(rec.nextIndex).toBeLessThanOrEqual(6);
        },
      ),
      { seed: 2026120903, numRuns: 80 },
    );
  });
});
