/**
 * GP-QR-OPTICAL-FINAL lane B: lifecycle stress of the multipart protocol.
 *
 * Fast tier (default): ~300 lifecycle operations. Full tier: QR_PROTO_FULL=1 runs >= 10,000 lifecycle operations
 * (full encode -> shuffle -> assemble -> verify -> reset cycles incl. 64-frame / 32 KiB transfers, interleaved
 * attempts, invalid-frame bursts, repeated reset/restart, 1..50 concurrent independent Assembler instances with
 * interleaved adds, and a long-running session with periodic expiry) and writes
 * docs/handoffs/GP-QR-OPTICAL-FINAL/evidence/protocol/stress-results.json.
 *
 * Memory is reported as heapUsed / rss trends sampled per block, after a forced gc when one can be obtained.
 * These are trends only: nothing here claims that secret material is erased from memory.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { Assembler } from './assembler.js';
import { QrExchangeError } from './errors.js';
import { encodeMultipart } from './multipart.js';
import {
  FULL,
  LockStep,
  Rng,
  buildTemplate,
  corruptText,
  garbageText,
  gcAccess,
  modelFrameText,
  modelParse,
  sampleMemory,
} from './protocol-model.testutil.js';
import type { MemSample, Observed } from './protocol-model.testutil.js';

const SEED = Number(process.env['QR_PROTO_SEED'] ?? 0x57e55) >>> 0;
const EVIDENCE_DIR = fileURLToPath(new URL('../../../docs/handoffs/GP-QR-OPTICAL-FINAL/evidence/protocol/', import.meta.url));
/** scale factor: fast tier is ~1/80 of the full tier */
const SCALE = FULL ? 1 : 1 / 80;
const n = (full: number): number => Math.max(3, Math.round(full * SCALE));

const PLAN = {
  fullCycles: n(4200),
  interleaved: n(1500),
  bursts: n(1500),
  resetRestart: n(2000),
  concurrentRounds: n(420),
  longSession: n(2400),
};

const code = (f: () => unknown): string => {
  try {
    f();
  } catch (e) {
    return e instanceof QrExchangeError ? e.code : 'OTHER';
  }
  return 'NONE';
};
const pctl = (sorted: number[], p: number): number => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] ?? 0;
const range = (k: number): number[] => Array.from({ length: k }, (_v, i) => i);

interface Latency {
  samples: number[];
}
function timed<T>(lat: Latency, fn: () => T): T {
  const t0 = performance.now();
  const r = fn();
  lat.samples.push(performance.now() - t0);
  return r;
}
function summarize(lat: Latency): { count: number; p50Ms: number; p95Ms: number; p99Ms: number; maxMs: number } {
  const s = lat.samples.slice().sort((a, b) => a - b);
  const r = (x: number): number => Math.round(x * 1000) / 1000;
  return { count: s.length, p50Ms: r(pctl(s, 0.5)), p95Ms: r(pctl(s, 0.95)), p99Ms: r(pctl(s, 0.99)), maxMs: r(s[s.length - 1] ?? 0) };
}

const SIZES = [1, 2, 3, 100, 299, 300, 301, 399, 400, 401, 1024, 4096, 16384, 32767, 32768];

describe(`protocol lifecycle stress (${FULL ? 'FULL' : 'fast'} tier)`, () => {
  it(
    'runs every lifecycle phase against explicit expectations and the reference model',
    () => {
      const rng = new Rng(SEED);
      const gc = gcAccess();
      const phases: Record<string, { ops: number; frames: number; ms: number }> = {};
      const addLatency: Latency = { samples: [] };
      const completeLatency: Latency = { samples: [] };
      const blockSamples: { afterOps: number; heapUsed: number; rss: number; gc: boolean }[] = [];
      let ops = 0;
      let frames = 0;
      const memStart: MemSample = sampleMemory(true);
      const blockSize = FULL ? 1000 : 100;
      let nextBlock = blockSize;
      const tick = (): void => {
        while (ops >= nextBlock) {
          const m = sampleMemory(true);
          blockSamples.push({ afterOps: ops, heapUsed: m.heapUsed, rss: m.rss, gc: m.gc });
          nextBlock += blockSize;
        }
      };
      const phase = (name: string, count: number, body: (i: number) => number): void => {
        const t0 = performance.now();
        let f = 0;
        for (let i = 0; i < count; i++) {
          f += body(i);
          ops++;
          tick();
        }
        frames += f;
        phases[name] = { ops: count, frames: f, ms: Math.round(performance.now() - t0) };
      };

      // ----- A: full cycles on ONE long-lived assembler: encode -> shuffle (with repeats) -> assemble -> verify -> reset
      const reused = new Assembler({ maxAgeMs: 600_000 });
      let maxFramesSeen = 0;
      let maxPayloadSeen = 0;
      phase('A_fullCycles', PLAN.fullCycles, (i) => {
        const size = i % 10 === 0 ? 32768 : rng.pick(SIZES); // 10% max payload (64 frames)
        const payload = rng.bytes(size);
        const cc = rng.pick([undefined, undefined, 32, 100, 400, 700]);
        let chunks: string[];
        try {
          chunks = encodeMultipart(payload, cc === undefined ? {} : { chunkChars: cc });
        } catch (e) {
          expect((e as QrExchangeError).code).toBe('TOO_MANY_CHUNKS');
          chunks = encodeMultipart(payload);
        }
        maxFramesSeen = Math.max(maxFramesSeen, chunks.length);
        maxPayloadSeen = Math.max(maxPayloadSeen, size);
        const order = rng.shuffle([...range(chunks.length), ...range(chunks.length).filter(() => rng.chance(0.3))]);
        let done = false;
        let fed = 0;
        for (const idx of order) {
          const r = timed(addLatency, () => reused.add(chunks[idx] as string));
          fed++;
          if (r.complete && !done) {
            done = true;
            expect(r.payload).toEqual(payload);
            expect(r.received).toBe(chunks.length);
          }
        }
        expect(done).toBe(true);
        // time the completing add separately on a second pass (fresh assembler, completing frame last)
        const solo = new Assembler();
        for (let k = 0; k < chunks.length - 1; k++) solo.add(chunks[k] as string);
        const fin = timed(completeLatency, () => solo.add(chunks[chunks.length - 1] as string));
        expect(fin.complete).toBe(true);
        reused.reset();
        expect(reused.session).toBeNull();
        expect(reused.missing()).toEqual([]);
        return fed + chunks.length;
      });
      expect(maxFramesSeen).toBe(64);
      expect(maxPayloadSeen).toBe(32768);

      // ----- B: interleaved attempts on one assembler (two transfers shuffled together)
      phase('B_interleaved', PLAN.interleaved, () => {
        const a = buildTemplate(rng, rng.range(300, 3000), rng.pick([100, 200, 400]), false);
        const b = buildTemplate(rng, rng.range(300, 3000), rng.pick([100, 200, 400]), false);
        const asm = new Assembler();
        const mixed = rng.shuffle([...a.frames.map((f) => ({ f, own: true })), ...b.frames.map((f) => ({ f, own: false }))]);
        // the first frame decides which transfer owns the assembler
        const owner = mixed[0]?.own === true ? a : b;
        const ownerFrames = new Set(owner.frames);
        let done = false;
        let count = 0;
        for (const { f } of mixed) {
          count++;
          if (ownerFrames.has(f)) {
            const r = asm.add(f);
            if (r.complete) {
              expect(r.payload).toEqual(owner.payload);
              done = true;
            }
          } else {
            // another transfer: same session only if payloads collide (never); other total or session -> mismatch
            expect(code(() => asm.add(f))).toBe('SESSION_MISMATCH');
          }
        }
        expect(done).toBe(true);
        return count;
      });

      // ----- C: invalid-frame bursts between valid frames; state must be untouched by the bursts
      phase('C_invalidBursts', PLAN.bursts, () => {
        const t = buildTemplate(rng, rng.range(100, 4000), rng.pick([100, 200, 400]), false);
        const ls = new LockStep({ maxAgeMs: 1_000_000 });
        const held = new Set<number>();
        let count = 0;
        const bad = (text: unknown, allowed: readonly string[]): void => {
          count++;
          const r = ls.add(text);
          if (r.mismatch !== null) throw new Error(r.mismatch);
          if (r.outcome.ok) {
            // only legitimate once the transfer is already complete: a conflicting body then returns the completed result
            if (!ls.model.snapshot().complete) throw new Error('unexpected acceptance of a rejected frame');
          } else if (!allowed.includes(r.outcome.code)) throw new Error(`unexpected outcome ${r.outcome.code}`);
          expect([...ls.real.missing()]).toEqual(range(t.total).filter((x) => !held.has(x)));
        };
        const order = rng.shuffle(range(t.frames.length));
        let last: Observed | undefined;
        for (const idx of order) {
          if (held.size > 0) {
            for (let k = rng.range(0, 40); k > 0; k--) {
              const kind = rng.int(5);
              if (kind === 0) bad(garbageText(rng), ['BAD_CHUNK']);
              else if (kind === 1) {
                // corrupted copy of a genuine frame: a rare identity mutation is just a duplicate; the model decides
                count++;
                const text = corruptText(rng, t.frames[rng.int(t.frames.length)] as string);
                const r = ls.add(text);
                if (r.mismatch !== null) throw new Error(r.mismatch);
                const p = modelParse(text);
                if (r.outcome.ok && p !== null) held.add(p.index); // identity mutation (e.g. upper-casing an all-digit crc)
              } else if (kind === 2) bad(modelFrameText('0123456789abcdef', rng.int(t.total), t.total, 'A'.repeat(rng.range(1, 40))), ['SESSION_MISMATCH']);
              else if (kind === 3) bad(modelFrameText(t.session, 0, t.total + 1, 'A'), t.total === 64 ? ['BAD_CHUNK'] : ['SESSION_MISMATCH']);
              else {
                const h = [...held][rng.int(held.size)] as number;
                const p = modelParse(t.frames[h]);
                if (p !== null) bad(t.conflicts[h], ['CHUNK_CONFLICT']);
              }
            }
          }
          count++;
          const r = ls.add(t.frames[idx]);
          if (r.mismatch !== null) throw new Error(r.mismatch);
          if (!r.outcome.ok) throw new Error(`genuine frame rejected: ${r.outcome.code}`);
          held.add(idx);
          last = r.outcome;
        }
        expect(last?.ok === true && last.complete).toBe(true);
        expect(last?.ok === true ? last.payload : undefined).toEqual(t.payload);
        return count;
      });

      // ----- D: repeated reset / restart (some partial transfers are already expired when the next frame arrives)
      phase('D_resetRestart', PLAN.resetRestart, () => {
        let count = 0;
        let clock = 0;
        const a = new Assembler({ now: () => clock, maxAgeMs: 5 });
        const t = buildTemplate(rng, rng.range(100, 2000), rng.pick([100, 200]), false);
        for (let round = 0; round < 6; round++) {
          const cut = rng.int(t.frames.length);
          for (const idx of rng.shuffle(range(t.frames.length)).slice(0, cut)) {
            count++;
            try {
              a.add(t.frames[idx] as string);
            } catch (e) {
              if (!(e instanceof QrExchangeError) || e.code !== 'SESSION_EXPIRED') throw e;
              expect(a.session).toBeNull();
            }
          }
          clock += rng.chance(0.3) ? 6 : 1;
          if (rng.chance(0.7)) a.reset();
          if (rng.chance(0.2)) a.reset();
          if (a.session === null) expect(a.missing()).toEqual([]);
        }
        a.reset();
        let complete = false;
        for (const f of t.frames) {
          const r = a.add(f);
          count++;
          if (r.complete) {
            complete = true;
            expect(r.payload).toEqual(t.payload);
          }
        }
        expect(complete).toBe(true);
        return count;
      });

      // ----- E: 1..50 concurrent independent assemblers with interleaved adds on a shared clock
      let maxConcurrent = 0;
      let concurrentTransfers = 0;
      {
        const t0 = performance.now();
        let f = 0;
        const before = ops;
        for (let round = 0; round < PLAN.concurrentRounds; round++) {
          const k = round === 0 ? 50 : rng.range(1, 50);
          maxConcurrent = Math.max(maxConcurrent, k);
          const transfers = range(k).map(() => buildTemplate(rng, rng.range(1, 2500), rng.pick([undefined, 100, 200, 400]), false));
          const asms = range(k).map(() => new Assembler({ maxAgeMs: 100_000 }));
          const work = rng.shuffle(transfers.flatMap((t, who) => t.frames.map((frame) => ({ who, frame }))));
          const done = new Array<boolean>(k).fill(false);
          const started = new Array<boolean>(k).fill(false);
          for (const { who, frame } of work) {
            const r = (asms[who] as Assembler).add(frame);
            started[who] = true;
            f++;
            if (r.complete && !done[who]) {
              done[who] = true;
              expect(r.payload).toEqual((transfers[who] as { payload: Uint8Array }).payload);
            }
            if (rng.chance(0.05)) {
              // cross-feed a frame of another transfer to an assembler that has begun: must be a mismatch
              const other = rng.int(k);
              if (other !== who && started[other] === true) {
                const foreign = (transfers[who] as { frames: readonly string[] }).frames[0] as string;
                expect(code(() => (asms[other] as Assembler).add(foreign))).toBe('SESSION_MISMATCH');
                f++;
              }
            }
          }
          expect(done.every(Boolean)).toBe(true);
          for (let who = 0; who < k; who++) expect((asms[who] as Assembler).session).toBe((transfers[who] as { session: string }).session);
          concurrentTransfers += k;
          ops += k;
          tick();
        }
        frames += f;
        phases['E_concurrentInstances'] = { ops: ops - before, frames: f, ms: Math.round(performance.now() - t0) };
      }

      // ----- F: one long-running session with periodic expiry (lock-step against the model)
      let virtualMs = 0;
      phase('F_longRunningSession', PLAN.longSession, () => {
        const maxAge = 60_000;
        const ls = new LockStep({ maxAgeMs: maxAge, start: 0 });
        let count = 0;
        // the session lives across many transfers; every iteration in the phase is a mini-lifecycle on a fresh one
        const t = buildTemplate(rng, rng.range(50, 2000), rng.pick([100, 200]), false);
        const u = buildTemplate(rng, rng.range(50, 2000), rng.pick([100, 200]), false);
        for (let event = 0; event < 8; event++) {
          const src = rng.chance(0.5) ? t : u;
          const upto = rng.range(1, src.frames.length);
          for (const idx of rng.shuffle(range(src.frames.length)).slice(0, upto)) {
            const r = ls.add(src.frames[idx]);
            if (r.mismatch !== null) throw new Error(r.mismatch);
            count++;
          }
          const dt = rng.pick([1, 59_999, 60_000, 60_001, 120_000, 3_600_000]);
          ls.t += dt;
          virtualMs += dt;
          if (rng.chance(0.25)) {
            const m = ls.reset();
            if (m !== null) throw new Error(m);
          }
        }
        return count;
      });

      const durationMs = Object.values(phases).reduce((s, p) => s + p.ms, 0);
      const memEnd = sampleMemory(true);
      const heaps = blockSamples.map((s) => s.heapUsed);
      // least-squares slope of heapUsed vs op index (bytes per 1000 ops)
      const slope = ((): number => {
        if (blockSamples.length < 3) return 0;
        const xs = blockSamples.map((s) => s.afterOps);
        const mx = xs.reduce((a, b) => a + b, 0) / xs.length;
        const my = heaps.reduce((a, b) => a + b, 0) / heaps.length;
        let num = 0;
        let den = 0;
        xs.forEach((x, i) => {
          num += (x - mx) * ((heaps[i] ?? 0) - my);
          den += (x - mx) ** 2;
        });
        return den === 0 ? 0 : (num / den) * 1000;
      })();

      const totalOps = ops;
      const result = {
        tier: FULL ? 'full' : 'fast',
        seed: SEED,
        lifecycleOperations: totalOps,
        framesProcessed: frames,
        phases,
        concurrentAssemblers: { maxInstances: maxConcurrent, independentTransfers: concurrentTransfers },
        maxFramesInOneTransfer: maxFramesSeen,
        maxPayloadBytes: maxPayloadSeen,
        virtualClockMsSimulatedInLongSession: virtualMs,
        durationMs,
        opsPerSecond: Math.round(totalOps / (durationMs / 1000)),
        addLatency: summarize(addLatency),
        completingAddLatencyAllPhaseASizes: summarize(completeLatency),
        memory: {
          gcSource: gc.source,
          forcedGcBeforeEverySample: blockSamples.every((s) => s.gc),
          heapUsedStart: memStart.heapUsed,
          heapUsedEnd: memEnd.heapUsed,
          heapUsedMinBlock: Math.min(...heaps),
          heapUsedMaxBlock: Math.max(...heaps),
          heapSlopeBytesPer1000Ops: Math.round(slope),
          rssStart: memStart.rss,
          rssEnd: memEnd.rss,
          blockSamples,
          note: 'trend only; no claim about memory erasure',
        },
        node: process.version,
      };
      if (FULL) {
        mkdirSync(EVIDENCE_DIR, { recursive: true });
        writeFileSync(`${EVIDENCE_DIR}stress-results.json`, `${JSON.stringify({ ...result, generatedAt: new Date().toISOString() }, null, 2)}\n`);
      }
      if (process.env['QR_PROTO_VERBOSE'] === '1') console.log(JSON.stringify(result));

      expect(totalOps).toBeGreaterThanOrEqual(FULL ? 10_000 : 300);
      expect(concurrentTransfers).toBeGreaterThan(0);
      if (FULL) {
        expect(maxConcurrent).toBe(50);
        expect(summarize(addLatency).count).toBeGreaterThan(10_000);
      }
      // gross-leak guard only when gc is genuinely available: retained heap after gc must not grow by tens of MiB
      if (gc.fn !== null) expect(memEnd.heapUsed - memStart.heapUsed).toBeLessThan(48 * 1024 * 1024);
      // no add() should block the event loop for long: even the completing 64 x 683 char frame stays far below 1 s
      expect(summarize(addLatency).maxMs).toBeLessThan(1_000);
    },
    FULL ? 3_600_000 : 120_000,
  );
});
