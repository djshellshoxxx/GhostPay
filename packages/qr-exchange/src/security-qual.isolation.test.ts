/**
 * Lane D: transfer-session isolation. Fast tier: 500 cases. QR_SEC_FULL=1: 10,000 cases.
 * Every Assembler.add outcome is checked against an independent model (security-qual.testutil.ts RefAssembler).
 * Integrity here is NOT authenticity: the documented-limit tests assert that a full set of attacker frames succeeds.
 */
import { describe, expect, it } from 'vitest';
import { Assembler, DEFAULT_ASSEMBLY_MAX_AGE_MS, QrExchangeError, encodeMultipart, parseChunk, sessionIdOf } from './index.js';
import type { AddResult } from './index.js';
import {
  FULL,
  Prng,
  RefAssembler,
  checkError,
  frame,
  framesFor,
  refParse,
  refSessionId,
  snap,
  writeEvidence,
} from './security-qual.testutil.js';

const SEED = 0x150_1a7e;
const CASES = FULL ? 10_000 : 500;

const eq = (a: Uint8Array | undefined, b: Uint8Array): boolean => a !== undefined && Buffer.compare(Buffer.from(a), Buffer.from(b)) === 0;

interface Tracked {
  readonly asm: Assembler;
  readonly ref: RefAssembler;
  completions: Uint8Array[];
  errors: Record<string, number>;
}

function track(asm = new Assembler({ now: () => 0 })): Tracked {
  return { asm, ref: new RefAssembler(), completions: [], errors: {} };
}

/** Add one frame and assert the outcome equals the model's; foreign/conflicting frames must not change state. */
function step(t: Tracked, text: string): AddResult | undefined {
  const parsed = refParse(text);
  expect(parsed).not.toBeNull();
  const before = snap(t.asm);
  const out = t.ref.apply(parsed!);
  let result: AddResult | undefined;
  let error: unknown;
  try {
    result = t.asm.add(text);
  } catch (e) {
    error = e;
  }
  if (out.kind === 'error') {
    if (result !== undefined) {
      // main returns the cached completion for a different same-session body after completion; #890 throws.
      expect(out.codes).toContain('CHUNK_CONFLICT');
      expect(result.complete).toBe(true);
    } else {
      const code = checkError(error, out.codes, text);
      t.errors[code] = (t.errors[code] ?? 0) + 1;
    }
    if (!out.stateful) expect(snap(t.asm)).toEqual(before);
  } else {
    expect(error).toBeUndefined();
    if (out.kind === 'progress') {
      expect(result).toMatchObject({ complete: false, received: out.received, total: out.total });
    } else {
      expect(result?.complete).toBe(true);
      expect(eq(result?.payload, out.payload)).toBe(true);
      t.completions.push(result!.payload!.slice());
    }
  }
  expect(snap(t.asm)).toEqual({ session: t.ref.session, missing: t.ref.missing() });
  return result;
}

interface Universe {
  /** Genuine payloads by session id: the only bytes any Assembler may ever complete with for that session. */
  readonly bySession: Map<string, Uint8Array>;
}

function genuine(u: Universe, payload: Uint8Array, chunkChars: number): string[] {
  u.bySession.set(refSessionId(payload), payload);
  return framesFor(payload, chunkChars);
}

/** Payload family generators: random, same-prefix (identical leading chunks), same total. */
function family(p: Prng): { payloads: Uint8Array[]; chunkChars: number } {
  const chunkChars = 32 + p.int(64);
  const n = 2 + p.int(3);
  const baseLen = 60 + p.int(900);
  const base = p.bytes(baseLen);
  const payloads = Array.from({ length: n }, (_, i) => {
    switch (p.int(3)) {
      case 0: {
        // Same prefix, differs only in the last byte: identical data for every chunk but the last.
        const c = base.slice();
        c[c.length - 1] = (c[c.length - 1]! + 1 + i) & 255;
        return c;
      }
      case 1:
        return p.bytes(baseLen); // same length, so same total and same chunk sizes
      default:
        return p.bytes(1 + p.int(1200));
    }
  });
  return { payloads, chunkChars };
}

function assertCompletionsGenuine(u: Universe, t: Tracked): void {
  for (const c of t.completions) {
    const owner = u.bySession.get(refSessionId(c));
    expect(owner).toBeDefined();
    expect(eq(c, owner!)).toBe(true);
  }
}

describe('transfer-session isolation (randomised, model-checked)', () => {
  it(`never mixes transfers over ${String(CASES)} deterministic cases (seed 0x${SEED.toString(16)})`, { timeout: FULL ? 900_000 : 60_000 }, () => {
    const stats = { interleave: 0, multiInstance: 0, forged: 0, replay: 0, adds: 0, completions: 0, errors: {} as Record<string, number> };
    const started = performance.now();
    for (let i = 0; i < CASES; i++) {
      const p = new Prng(SEED + i);
      const u: Universe = { bySession: new Map() };
      const { payloads, chunkChars } = family(p);
      const sets = payloads.map((b) => genuine(u, b, chunkChars));
      const kind = i % 4;
      const merge = (t: Tracked): void => {
        stats.completions += t.completions.length;
        for (const [k, v] of Object.entries(t.errors)) stats.errors[k] = (stats.errors[k] ?? 0) + v;
      };

      if (kind === 0) {
        // Interleave every frame of every payload (plus duplicates) into one Assembler.
        stats.interleave++;
        const stream = p.shuffle([...sets.flat(), ...sets.flat().filter(() => p.int(4) === 0)]);
        const t = track();
        for (const f of stream) {
          step(t, f);
          stats.adds++;
        }
        const first = refParse(stream[0])!.session;
        expect(t.asm.session).toBe(first);
        expect(t.completions.length).toBeGreaterThan(0);
        expect(eq(t.completions[0], u.bySession.get(first)!)).toBe(true);
        assertCompletionsGenuine(u, t);
        merge(t);
      } else if (kind === 1) {
        // One Assembler per payload, each fed the same shuffled stream after its own first frame.
        stats.multiInstance++;
        const stream = p.shuffle(sets.flat());
        sets.forEach((own, k) => {
          const t = track();
          step(t, own[p.int(own.length)]!);
          for (const f of stream) {
            step(t, f);
            stats.adds++;
          }
          expect(eq(t.completions[0], payloads[k]!)).toBe(true);
          assertCompletionsGenuine(u, t);
          merge(t);
        });
      } else if (kind === 2) {
        // Forged frames: other payloads' chunk data relabelled with the victim session/total and a valid CRC.
        stats.forged++;
        const victim = payloads[0]!;
        const victimSession = refSessionId(victim);
        const forged = payloads.slice(1).flatMap((b) => {
          const relabelled = framesFor(b, chunkChars, victimSession);
          return relabelled.filter((f) => refParse(f)!.total === sets[0]!.length);
        });
        const stream = p.shuffle([...sets[0]!, ...forged, ...sets[0]!]);
        const t = track();
        for (const f of stream) {
          step(t, f);
          stats.adds++;
        }
        // Whatever happened (conflict, integrity failure, completion), only the genuine victim bytes can complete.
        for (const c of t.completions) expect(eq(c, victim)).toBe(true);
        assertCompletionsGenuine(u, t);
        merge(t);
      } else {
        // Replay after reset, fresh copies, no residue.
        stats.replay++;
        const t = track();
        let last: AddResult | undefined;
        for (const f of p.shuffle([...sets[0]!])) last = step(t, f);
        expect(eq(last?.payload, payloads[0]!)).toBe(true);
        const held = last!.payload!;
        for (let j = 0; j < held.length; j++) held[j] = held[j]! ^ 0xff;
        const again = step(t, sets[0]![0]!);
        expect(eq(again?.payload, payloads[0]!)).toBe(true);
        expect(again?.payload).not.toBe(last?.payload);
        t.asm.reset();
        t.ref.reset();
        expect(t.asm.session).toBeNull();
        expect(t.asm.missing()).toEqual([]);
        // The next transfer starts from zero: one frame of payload 1 is 1 of n.
        const next = step(t, sets[1]![0]!);
        expect(next?.received).toBe(1);
        if (sets[1]!.length > 1) expect(next?.progress).toBeCloseTo(1 / sets[1]!.length);
        // Replayed frames of the reset transfer are foreign now and change nothing.
        for (const f of sets[0]!) step(t, f);
        assertCompletionsGenuine(u, t);
        merge(t);
      }
    }
    const durationMs = Math.round(performance.now() - started);
    writeEvidence(FULL ? 'isolation-results.json' : 'isolation-results.fast.json', {
      source: 'packages/qr-exchange/src/security-qual.isolation.test.ts',
      seed: `0x${SEED.toString(16)}`,
      tier: FULL ? 'full' : 'fast',
      cases: CASES,
      ...stats,
      durationMs,
      node: process.version,
    });
    expect(stats.errors['SESSION_MISMATCH']).toBeGreaterThan(0);
    expect(stats.errors['CHUNK_CONFLICT'] ?? 0).toBeGreaterThan(0);
  });
});

describe('stale and expired transfers', () => {
  const payload = Uint8Array.from({ length: 600 }, (_, i) => (i * 11) & 255);
  const frames = encodeMultipart(payload, { chunkChars: 64 });

  it('an idle transfer past maxAgeMs is discarded and its old parts cannot complete it', () => {
    let now = 1_000;
    const a = new Assembler({ now: () => now, maxAgeMs: 5_000 });
    const early = frames.slice(0, -1);
    for (const f of early) a.add(f);
    now += 5_001;
    let code: string | undefined;
    try {
      a.add(frames.at(-1)!);
    } catch (e) {
      code = checkError(e, ['SESSION_EXPIRED'], frames.at(-1));
    }
    expect(code).toBe('SESSION_EXPIRED');
    expect(snap(a)).toEqual({ session: null, missing: [] });
    // The final frame that triggered expiry was dropped; replaying only the pre-expiry parts never completes.
    let r: AddResult | undefined;
    for (const f of early) r = a.add(f);
    expect(r?.complete).toBe(false);
    expect(r?.received).toBe(early.length);
    expect(a.missing()).toEqual([frames.length - 1]);
  });

  it('exactly maxAgeMs idle is still accepted (strict greater-than)', () => {
    let now = 0;
    const a = new Assembler({ now: () => now, maxAgeMs: 5_000 });
    a.add(frames[0]!);
    now = 5_000;
    expect(a.add(frames[1]!).received).toBe(2);
  });

  it('rejected foreign frames do not refresh the idle deadline', () => {
    let now = 0;
    const a = new Assembler({ now: () => now, maxAgeMs: 5_000 });
    a.add(frames[0]!);
    const other = encodeMultipart(Uint8Array.of(1, 2, 3));
    now = 4_999;
    expect(() => a.add(other[0]!)).toThrow(QrExchangeError);
    now = 5_001;
    expect(() => a.add(frames[1]!)).toThrow(expect.objectContaining({ code: 'SESSION_EXPIRED' }));
  });

  it('completed transfers never expire (documented) but keep returning only their own bytes', () => {
    let now = 0;
    const a = new Assembler({ now: () => now, maxAgeMs: 5_000 });
    for (const f of frames) a.add(f);
    now = DEFAULT_ASSEMBLY_MAX_AGE_MS * 10;
    expect(eq(a.add(frames[0]!).payload, payload)).toBe(true);
    expect(() => a.add(encodeMultipart(Uint8Array.of(9))[0]!)).toThrow(expect.objectContaining({ code: 'SESSION_MISMATCH' }));
  });
});

describe('documented limit: integrity is not authenticity', () => {
  it('an attacker who supplies every frame with a matching session id gets their payload accepted', () => {
    const evil = new TextEncoder().encode('{"attacker":"controlled payload"}');
    const a = new Assembler();
    let r: AddResult | undefined;
    for (const f of encodeMultipart(evil, { chunkChars: 32 })) r = a.add(f);
    expect(r?.complete).toBe(true);
    expect(eq(r?.payload, evil)).toBe(true);
    // Hand-built frames (no package encoder) with valid CRC and sessionIdOf(evil) work the same way.
    const b = new Assembler();
    let r2: AddResult | undefined;
    for (const f of framesFor(evil, 40, sessionIdOf(evil))) r2 = b.add(f);
    expect(eq(r2?.payload, evil)).toBe(true);
  });

  it('attacker bytes under the victim session id fail the 64-bit SHA-256 prefix check (INTEGRITY_FAILED)', () => {
    const victim = Uint8Array.from({ length: 300 }, (_, i) => i & 255);
    const evil = Uint8Array.from({ length: 300 }, (_, i) => (i * 3) & 255);
    const a = new Assembler();
    const forged = framesFor(evil, 64, sessionIdOf(victim));
    let code: string | undefined;
    try {
      for (const f of forged) a.add(f);
    } catch (e) {
      code = checkError(e, ['INTEGRITY_FAILED'], undefined);
    }
    expect(code).toBe('INTEGRITY_FAILED');
    expect(snap(a)).toEqual({ session: null, missing: [] });
  });

  it('a forged first frame with the victim session but another total blocks the genuine transfer until reset (DoS only)', () => {
    const victim = Uint8Array.from({ length: 300 }, (_, i) => i & 255);
    const genuineFrames = encodeMultipart(victim, { chunkChars: 64 });
    const poisoned = framesFor(victim, 32, sessionIdOf(victim))[0]!; // same session, different total
    expect(parseChunk(poisoned).total).not.toBe(parseChunk(genuineFrames[0]!).total);
    const a = new Assembler();
    a.add(poisoned);
    for (const f of genuineFrames) expect(() => a.add(f)).toThrow(expect.objectContaining({ code: 'SESSION_MISMATCH' }));
    a.reset();
    let r: AddResult | undefined;
    for (const f of genuineFrames) r = a.add(f);
    expect(eq(r?.payload, victim)).toBe(true);
  });
});

describe('documented canonical chunking', () => {
  it('a genuine payload split into unequal non-last chunks is refused (INTEGRITY_FAILED), even with its own session id', () => {
    const payload = Uint8Array.from({ length: 150 }, (_, i) => (i * 5) & 255);
    const body = Buffer.from(payload).toString('base64url'); // 200 chars
    const session = sessionIdOf(payload);
    const cuts = [0, 60, 140, body.length]; // 60 / 80 / 60: joins to the exact body, but sizes are not canonical
    const a = new Assembler();
    let code: string | undefined;
    try {
      for (let i = 0; i < 3; i++) a.add(frame(session, String(i), '3', body.slice(cuts[i], cuts[i + 1])));
    } catch (e) {
      code = checkError(e, ['INTEGRITY_FAILED'], undefined);
    }
    expect(code).toBe('INTEGRITY_FAILED');
    expect(snap(a)).toEqual({ session: null, missing: [] });
  });
});
