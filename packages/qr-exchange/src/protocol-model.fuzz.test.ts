/**
 * GP-QR-OPTICAL-FINAL lane B: seeded state-transition fuzz of the real Assembler against the independent model.
 *
 * Fast tier (default): 2,000 cases. Full tier: QR_PROTO_FULL=1 runs 50,000 cases and writes
 * docs/handoffs/GP-QR-OPTICAL-FINAL/evidence/protocol/fuzz-results.json.
 * Env: QR_PROTO_SEED (base seed), QR_PROTO_CASES (override count), QR_PROTO_CASE (replay one case index).
 * After EVERY operation the real assembler and the model are compared (error code or result, session, received,
 * total, progress, complete, payload bytes, missing()). A mismatch prints the seed and a delta-debugged minimal
 * operation sequence.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { QrExchangeError } from './errors.js';
import { encodeMultipart } from './multipart.js';
import {
  FULL,
  Rng,
  buildPool,
  caseSeed,
  describeOp,
  formatMismatch,
  gcAccess,
  genCase,
  minimize,
  newStats,
  realSut,
  reportMismatch,
  runOps,
  sampleMemory,
} from './protocol-model.testutil.js';
import type { FuzzCaseOptions, FuzzMismatch, MemSample, SutFactory, SutLike } from './protocol-model.testutil.js';

const BASE_SEED = Number(process.env['QR_PROTO_SEED'] ?? 0x9d2c5680) >>> 0;
const CASES = Number(process.env['QR_PROTO_CASES'] ?? (FULL ? 50_000 : 2_000));
const ONLY = process.env['QR_PROTO_CASE'] === undefined ? undefined : Number(process.env['QR_PROTO_CASE']);
const POOL_SIZE = 160;
const EVIDENCE_DIR = fileURLToPath(new URL('../../../docs/handoffs/GP-QR-OPTICAL-FINAL/evidence/protocol/', import.meta.url));

const poolRng = (): Rng => new Rng(BASE_SEED ^ 0x00c0ffee);

/** Faulty SUTs used to prove the harness itself catches (and minimizes) each class of bug. */
function faulty(kind: 'swallowConflict' | 'missingDropsFirst' | 'boundaryPlusOne' | 'refreshOnReject' | 'sessionNeverMismatches'): SutFactory {
  return (options): SutLike => {
    if (kind === 'boundaryPlusOne') {
      return realSut({ now: options.now, maxAgeMs: (options.maxAgeMs ?? 600_000) + 1 });
    }
    const inner = realSut(options);
    let lastAccepted: string | undefined;
    return {
      get session(): string | null {
        return inner.session;
      },
      reset: () => {
        inner.reset();
        lastAccepted = undefined;
      },
      missing: () => (kind === 'missingDropsFirst' ? inner.missing().slice(1) : inner.missing()),
      add: (text: string) => {
        try {
          const r = inner.add(text);
          lastAccepted = text;
          if (r.complete || inner.session === null) lastAccepted = undefined;
          return r;
        } catch (e) {
          const code = e instanceof QrExchangeError ? e.code : '';
          if (kind === 'swallowConflict' && code === 'CHUNK_CONFLICT' && lastAccepted !== undefined) return inner.add(lastAccepted);
          if (kind === 'sessionNeverMismatches' && code === 'SESSION_MISMATCH' && lastAccepted !== undefined) return inner.add(lastAccepted);
          if (kind === 'refreshOnReject' && lastAccepted !== undefined) {
            try {
              inner.add(lastAccepted); // emulates "lastActivity = now before the rejection"
            } catch {
              /* ignore */
            }
          }
          throw e;
        }
      },
    };
  };
}

describe('fuzz harness self-check (negative controls at the API boundary)', () => {
  const pool = buildPool(poolRng(), 40);
  it.each(['swallowConflict', 'missingDropsFirst', 'boundaryPlusOne', 'refreshOnReject', 'sessionNeverMismatches'] as const)(
    'detects and minimizes the injected fault %s',
    (kind) => {
      const sut = faulty(kind);
      let found: FuzzMismatch | undefined;
      let examined = 0;
      for (let i = 0; i < 5_000 && found === undefined; i++) {
        const c = genCase(new Rng(caseSeed(BASE_SEED, i)), pool);
        examined++;
        if (runOps(c.maxAgeMs, c.ops, sut) !== null) found = reportMismatch(BASE_SEED, i, c, sut);
      }
      expect(found, `${kind} not detected in ${String(examined)} cases`).toBeDefined();
      const m = found as FuzzMismatch;
      expect(m.minimized.length).toBeLessThanOrEqual(m.originalOps);
      expect(m.minimized.length).toBeLessThanOrEqual(10);
      // the minimized sequence really fails, and removing any single op makes it pass (1-minimal)
      expect(runOps(m.maxAgeMs, m.minimized, sut)).not.toBeNull();
      for (let k = 0; k < m.minimized.length; k++) {
        const smaller = [...m.minimized.slice(0, k), ...m.minimized.slice(k + 1)];
        if (smaller.length > 0) expect(runOps(m.maxAgeMs, smaller, sut), `op ${String(k)} is removable`).toBeNull();
      }
      // and the very same sequence passes against the real assembler
      expect(runOps(m.maxAgeMs, m.minimized)).toBeNull();
      expect(formatMismatch(m)).toContain(`seed=${String(BASE_SEED)}`);
    },
  );

  it('minimize() is a 1-minimal ddmin on a synthetic predicate', () => {
    const items = Array.from({ length: 200 }, (_v, i) => i);
    const out = minimize(items, (xs) => xs.includes(17) && xs.includes(133) && xs.indexOf(17) < xs.indexOf(133));
    expect(out).toEqual([17, 133]);
  });

  it('cases are deterministic functions of (seed, index) and independent of each other', () => {
    const a = genCase(new Rng(caseSeed(BASE_SEED, 7)), pool);
    const b = genCase(new Rng(caseSeed(BASE_SEED, 7)), pool);
    const c = genCase(new Rng(caseSeed(BASE_SEED, 8)), pool);
    expect(a.ops.map(describeOp)).toEqual(b.ops.map(describeOp));
    expect(a.ops.map(describeOp)).not.toEqual(c.ops.map(describeOp));
    expect(caseSeed(BASE_SEED, 7)).not.toBe(caseSeed(BASE_SEED, 8));
  });
});

describe(`state-transition fuzz: real Assembler vs reference model (${FULL ? 'FULL' : 'fast'} tier)`, () => {
  it(
    `${String(ONLY === undefined ? CASES : 1)} seeded random operation sequences, compared after every operation`,
    () => {
      const gc = gcAccess();
      const rng = poolRng();
      const pool = buildPool(rng, POOL_SIZE);
      // the pool itself is a differential encode test: model frames == real encoder frames
      let encodeChecks = 0;
      for (const t of pool) {
        const real = encodeMultipart(t.payload, t.chunkChars === undefined ? {} : { chunkChars: t.chunkChars });
        expect(real).toEqual(t.frames);
        encodeChecks++;
      }
      const sizes = pool.map((t) => t.frames.length);
      const stats = newStats();
      const mismatches: FuzzMismatch[] = [];
      const memBefore = sampleMemory(true);
      const heapSamples: { atCase: number; heapUsed: number; rss: number }[] = [];
      const started = performance.now();
      const from = ONLY ?? 0;
      const to = ONLY === undefined ? CASES : ONLY + 1;
      const sampleEvery = Math.max(1, Math.floor((to - from) / 10));
      for (let i = from; i < to; i++) {
        const c: FuzzCaseOptions = genCase(new Rng(caseSeed(BASE_SEED, i)), pool);
        const fail = runOps(c.maxAgeMs, c.ops, realSut, stats);
        if (fail !== null) {
          mismatches.push(reportMismatch(BASE_SEED, i, c));
          if (mismatches.length >= 3) break;
        }
        if ((i - from) % sampleEvery === sampleEvery - 1) {
          const m = sampleMemory(true);
          heapSamples.push({ atCase: i + 1, heapUsed: m.heapUsed, rss: m.rss });
        }
      }
      const durationMs = performance.now() - started;
      const memAfter: MemSample = sampleMemory(true);

      const result = {
        tier: FULL ? 'full' : 'fast',
        baseSeed: BASE_SEED,
        seedHex: `0x${BASE_SEED.toString(16)}`,
        cases: to - from,
        operationsExecuted: stats.ops,
        addOperations: stats.adds,
        acceptedAdds: stats.accepted,
        completedTransfers: stats.newCompletions,
        resultsReportingComplete: stats.completions,
        expiredExactlyOneTickPastDeadline: stats.expiredOneTickPast,
        acceptedExactlyOnDeadline: stats.acceptedExactlyAtDeadline,
        rejectedByCode: stats.rejectedByCode,
        sessionExpiries: stats.expiries,
        integrityFailures: stats.integrityFailures,
        completedStateConflictReturnedCompleteResult: stats.altHits,
        addOperationsByLabel: stats.byLabel,
        templatePool: { size: pool.length, encodeDifferentialChecks: encodeChecks, singleFrameTemplates: sizes.filter((n) => n === 1).length, maxFrames: Math.max(...sizes) },
        mismatches: mismatches.length,
        durationMs: Math.round(durationMs),
        opsPerSecond: Math.round(stats.ops / (durationMs / 1000)),
        memory: {
          gcSource: gc.source,
          gcForcedBeforeSampling: memBefore.gc,
          heapUsedBefore: memBefore.heapUsed,
          heapUsedAfter: memAfter.heapUsed,
          rssBefore: memBefore.rss,
          rssAfter: memAfter.rss,
          heapSamples,
          note: 'trend only; no claim about memory erasure',
        },
        node: process.version,
      };
      if (FULL && ONLY === undefined && mismatches.length === 0) {
        mkdirSync(EVIDENCE_DIR, { recursive: true });
        writeFileSync(`${EVIDENCE_DIR}fuzz-results.json`, `${JSON.stringify({ ...result, generatedAt: new Date().toISOString() }, null, 2)}\n`);
      }
      if (process.env['QR_PROTO_VERBOSE'] === '1') console.log(JSON.stringify(result));

      // thrown (not expect().toBe) so the runner prints the whole seed + minimized sequence, never a truncated string
      if (mismatches.length > 0) throw new Error(`real Assembler diverged from the model\n${mismatches.map(formatMismatch).join('\n\n')}`);
      if (ONLY === undefined && CASES >= 1_000) {
        // domain coverage: every behavior class was actually exercised, not just generated
        expect(stats.newCompletions).toBeGreaterThan(0);
        expect(stats.expiredOneTickPast).toBeGreaterThan(0);
        expect(stats.acceptedExactlyAtDeadline).toBeGreaterThan(0);
        expect(stats.expiries).toBeGreaterThan(0);
        expect(stats.integrityFailures).toBeGreaterThan(0);
        for (const code of ['BAD_CHUNK', 'SESSION_MISMATCH', 'CHUNK_CONFLICT', 'SESSION_EXPIRED', 'INTEGRITY_FAILED']) {
          expect(stats.rejectedByCode[code] ?? 0, `${code} never produced`).toBeGreaterThan(0);
        }
        expect(stats.accepted).toBeGreaterThan(stats.adds * 0.2);
        expect(stats.ops).toBeGreaterThan(CASES * 10);
      }
    },
    FULL ? 3_600_000 : 120_000,
  );
});
