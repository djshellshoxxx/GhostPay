/**
 * GPZK-11 / GPZK-12 regressions against the real snarkjs 0.7.6 engine (no mocked cryptography).
 *
 * The always-on cases use the committed INSECURE DEV CEREMONY ragequit fixture and commitment vkey of
 * packages/pool-circuits (publicly forgeable keys; this checks encoding and lifecycle, not soundness).
 * The real-prove cases need the uncommitted circuit build and skip without it unless REQUIRE_CIRCUITS=1.
 */
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { afterAll, describe, expect, it } from 'vitest';
import {
  ProverError, prove, readProveResult, snarkjsEngine, terminateProver, verify,
  type Groth16Engine, type Groth16Proof, type ProverArtifacts,
} from './prover.js';

interface RagequitFixture {
  readonly pA: readonly [string, string];
  readonly pB: readonly [readonly [string, string], readonly [string, string]];
  readonly pC: readonly [string, string];
  readonly pubSignals: string[];
  readonly input: Record<string, string>;
}

const circuits = (p: string): string => fileURLToPath(new URL(`../../pool-circuits/${p}`, import.meta.url));
const json = <T>(p: string): T => JSON.parse(readFileSync(circuits(p), 'utf8')) as T;
const fixture = json<RagequitFixture>('fixtures/ragequit.json');
const vkey = json<unknown>('vkeys/commitment.vkey.json');
const signals = (): string[] => [...fixture.pubSignals];

const wasmPath = circuits('build/commitment_js/commitment.wasm');
const zkeyPath = circuits('build/commitment_final.zkey');
const HAVE_BUILD = existsSync(wasmPath) && existsSync(zkeyPath);
if (!HAVE_BUILD && process.env['REQUIRE_CIRCUITS'] === '1') throw new Error('REQUIRE_CIRCUITS=1 but the commitment circuit build is missing');
const realArtifacts = (): ProverArtifacts => ({
  wasmUrl: wasmPath,
  zkeyUrl: zkeyPath,
  sha256: { wasm: bytesToHex(sha256(readFileSync(wasmPath))), zkey: bytesToHex(sha256(readFileSync(zkeyPath))) },
  label: 'INSECURE-LOCAL',
});

/** snarkjs JSON of the committed proof: Solidity G2 limb order reversed, affine z = 1. */
const realProof = (): Groth16Proof => ({
  pi_a: [...fixture.pA, '1'],
  pi_b: [[fixture.pB[0][1], fixture.pB[0][0]], [fixture.pB[1][1], fixture.pB[1][0]], ['1', '0']],
  pi_c: [...fixture.pC, '1'],
  protocol: 'groth16',
  curve: 'bn128',
});

// Another representative of the same curve point: Jacobian (x·l², y·l³, l), which ffjavascript decodes.
const Q = 21888242871839275222246405745257275088696311157297823662689037894645226208583n;
const L = 7n;
const mod = (x: bigint): string => (((x % Q) + Q) % Q).toString();
const jacG1 = (p: readonly string[]): string[] => [mod(BigInt(p[0]!) * L ** 2n), mod(BigInt(p[1]!) * L ** 3n), L.toString()];
const jacG2 = (p: readonly (readonly string[])[]): string[][] => [
  p[0]!.map((v) => mod(BigInt(v) * L ** 2n)),
  p[1]!.map((v) => mod(BigInt(v) * L ** 3n)),
  [L.toString(), '0'],
];

/** Encodings that are not the affine x, y the chain verifier receives (toCalldataProof drops z). */
function nonAffine(): [string, Groth16Proof][] {
  const p = realProof();
  const [a0, a1] = [p.pi_a[0]!, p.pi_a[1]!];
  const [c0, c1] = [p.pi_c[0]!, p.pi_c[1]!];
  const b = (z: string[]): string[][] => [p.pi_b[0]!, p.pi_b[1]!, z];
  return [
    ['pi_a Jacobian z = 7', { ...p, pi_a: jacG1(p.pi_a) }],
    ['pi_b Jacobian z = [7, 0]', { ...p, pi_b: jacG2(p.pi_b) }],
    ['pi_c Jacobian z = 7', { ...p, pi_c: jacG1(p.pi_c) }],
    ['pi_a point at infinity [0, 1, 0]', { ...p, pi_a: ['0', '1', '0'] }],
    ['pi_a z = 0 with real x, y', { ...p, pi_a: [a0, a1, '0'] }],
    ['pi_c z = 0 with real x, y', { ...p, pi_c: [c0, c1, '0'] }],
    ['pi_c z = 2 with real x, y', { ...p, pi_c: [c0, c1, '2'] }],
    ['pi_b z = [0, 0]', { ...p, pi_b: b(['0', '0']) }],
    ['pi_b z = [1, 1]', { ...p, pi_b: b(['1', '1']) }],
    ['pi_b z = [0, 1]', { ...p, pi_b: b(['0', '1']) }],
  ];
}

type Settled<T> = { status: 'resolved'; value: T } | { status: 'rejected'; reason: unknown } | { status: 'hung' };
/** A hang is the defect under test, so bound the wait instead of relying on the test timeout. */
async function settleWithin<T>(p: Promise<T>, ms: number): Promise<Settled<T>> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const hung = new Promise<Settled<T>>((resolve) => { timer = setTimeout(() => { resolve({ status: 'hung' }); }, ms); });
  try {
    return await Promise.race([
      p.then((value): Settled<T> => ({ status: 'resolved', value }), (reason: unknown): Settled<T> => ({ status: 'rejected', reason })),
      hung,
    ]);
  } finally {
    clearTimeout(timer);
  }
}
const SETTLE_MS = 45_000;

interface ThreadManager { queueAction(...args: unknown[]): Promise<unknown> }
const pool = (): { tm?: ThreadManager } | null | undefined => (globalThis as { curve_bn128?: { tm?: ThreadManager } | null }).curve_bn128;

/** Calls terminateProver() exactly when the running operation hands its first task to the BN128 worker pool. */
function terminateOnFirstPoolTask(): () => Promise<void> | undefined {
  const tm = pool()?.tm;
  if (tm === undefined) throw new Error('test setup: the BN128 pool must be warm');
  const original = tm.queueAction.bind(tm);
  let term: Promise<void> | undefined;
  tm.queueAction = (...args: unknown[]): Promise<unknown> => {
    term ??= terminateProver();
    return original(...args);
  };
  return () => term;
}

const proverCode = (e: unknown): string => (e instanceof ProverError ? e.code : 'other');

afterAll(terminateProver);

describe('GPZK-11: only affine (z = 1) proof JSON crosses the prover boundary', () => {
  it('precondition: snarkjs 0.7.6 itself accepts Jacobian copies of a real proof, which the chain would reject', async () => {
    expect(await snarkjsEngine.verify(vkey, signals(), realProof())).toBe(true);
    for (const [name, p] of nonAffine().slice(0, 3)) {
      expect([name, await snarkjsEngine.verify(vkey, signals(), p)]).toEqual([name, true]);
    }
  });

  it('verify accepts the canonical real proof and returns false for every non-affine encoding', async () => {
    expect(await verify('commitment', vkey, realProof(), signals())).toBe(true);
    for (const [name, p] of nonAffine()) {
      expect([name, await verify('commitment', vkey, p, signals())]).toEqual([name, false]);
    }
  });

  it('verify refuses non-affine coordinates before calling the engine', async () => {
    let calls = 0;
    const engine: Groth16Engine = { fullProve: () => Promise.reject(new Error('unused')), verify: () => { calls++; return Promise.resolve(true); } };
    for (const [name, p] of nonAffine()) {
      expect([name, await verify('commitment', vkey, p, signals(), { engine })]).toEqual([name, false]);
    }
    expect(calls).toBe(0);
    expect(await verify('commitment', vkey, realProof(), signals(), { engine })).toBe(true);
    expect(calls).toBe(1);
  });

  it('readProveResult and prove refuse non-affine engine output with BAD_PROOF', async () => {
    expect(readProveResult({ proof: realProof(), publicSignals: signals() }, 'commitment', signals()).proof).toEqual(realProof());
    const loader = (): Promise<Uint8Array> => Promise.resolve(new Uint8Array([1]));
    const one = bytesToHex(sha256(new Uint8Array([1])));
    const artifacts: ProverArtifacts = { wasmUrl: 'mem:w', zkeyUrl: 'mem:z', sha256: { wasm: one, zkey: one }, label: 'INSECURE-LOCAL' };
    for (const [name, p] of nonAffine()) {
      let thrown: unknown;
      try {
        readProveResult({ proof: p, publicSignals: signals() }, 'commitment');
      } catch (e) {
        thrown = e;
      }
      expect([name, proverCode(thrown)]).toEqual([name, 'BAD_PROOF']);
      const engine: Groth16Engine = { fullProve: () => Promise.resolve({ proof: p, publicSignals: signals() }), verify: () => Promise.resolve(true) };
      const out = await settleWithin(prove({ kind: 'commitment', chainId: 31337, inputs: {}, artifacts }, { loader, engine }), SETTLE_MS);
      expect([name, out.status === 'rejected' ? proverCode(out.reason) : out.status]).toEqual([name, 'BAD_PROOF']);
    }
  });

  it.skipIf(!HAVE_BUILD)('real snarkjs 0.7.6 fullProve emits z = 1 and G2 z = [1, 0], so real proofs still pass', async () => {
    const r = await prove({ kind: 'commitment', chainId: 31337, inputs: fixture.input, artifacts: realArtifacts(), expectedSignals: signals() });
    expect([r.proof.pi_a[2], r.proof.pi_b[2], r.proof.pi_c[2]]).toEqual(['1', ['1', '0'], '1']);
    expect(await verify('commitment', vkey, r.proof, r.publicSignals)).toBe(true);
  });
});

describe('GPZK-12: terminateProver while real snarkjs work is in flight', () => {
  it('lets an in-flight verify settle, tears the pool down afterwards, and later calls still work', async () => {
    expect(await snarkjsEngine.verify(vkey, signals(), realProof())).toBe(true); // warm the BN128 pool
    const term = terminateOnFirstPoolTask();
    const inflight = await settleWithin(snarkjsEngine.verify(vkey, signals(), realProof()), SETTLE_MS);
    expect(inflight).toEqual({ status: 'resolved', value: true });
    const terminated = term();
    expect(terminated).toBeDefined();
    expect(await settleWithin(terminated!, SETTLE_MS)).toEqual({ status: 'resolved', value: undefined });
    expect(pool()).toBeNull();
    expect(await settleWithin(verify('commitment', vkey, realProof(), signals()), SETTLE_MS)).toEqual({ status: 'resolved', value: true });
    await terminateProver();
    expect(pool()).toBeNull();
  });

  it('operations that start while a termination is pending join the drain instead of hanging', async () => {
    expect(await snarkjsEngine.verify(vkey, signals(), realProof())).toBe(true);
    const term = terminateOnFirstPoolTask();
    const first = snarkjsEngine.verify(vkey, signals(), realProof());
    const second = snarkjsEngine.verify(vkey, signals(), realProof());
    const again = terminateProver();
    expect(await settleWithin(Promise.all([first, second]), SETTLE_MS)).toEqual({ status: 'resolved', value: [true, true] });
    expect(term()).toBeDefined(); // the pool the operations started on was still the one they used
    expect(await settleWithin(Promise.all([term()!, again]), SETTLE_MS)).toEqual({ status: 'resolved', value: [undefined, undefined] });
    expect(pool()).toBeNull();
  });

  it('resolves terminateProver only after the in-flight operations\' own promises have settled (stress S3)', async () => {
    expect(await snarkjsEngine.verify(vkey, signals(), realProof())).toBe(true);
    const order: string[] = [];
    const tm = pool()?.tm;
    if (tm === undefined) throw new Error('test setup: the BN128 pool must be warm');
    const original = tm.queueAction.bind(tm);
    let term: Promise<void> | undefined;
    tm.queueAction = (...args: unknown[]): Promise<unknown> => {
      term ??= terminateProver().then(() => { order.push('terminate'); });
      return original(...args);
    };
    const op = verify('commitment', vkey, realProof(), signals()).then((v) => { order.push('verify'); return v; });
    expect(await settleWithin(op, SETTLE_MS)).toEqual({ status: 'resolved', value: true });
    expect(term).toBeDefined();
    expect(await settleWithin(term!, SETTLE_MS)).toEqual({ status: 'resolved', value: undefined });
    // A caller that awaits terminateProver() and then exits must not lose results that were already computed.
    expect(order).toEqual(['verify', 'terminate']);
    expect(pool()).toBeNull();
  });

  it.skipIf(!HAVE_BUILD)('lets an in-flight real prove complete with a valid proof', async () => {
    expect(await snarkjsEngine.verify(vkey, signals(), realProof())).toBe(true);
    const term = terminateOnFirstPoolTask();
    const out = await settleWithin(prove({ kind: 'commitment', chainId: 31337, inputs: fixture.input, artifacts: realArtifacts(), expectedSignals: signals() }), SETTLE_MS);
    expect(out.status).toBe('resolved');
    expect(term()).toBeDefined();
    expect(await settleWithin(term()!, SETTLE_MS)).toEqual({ status: 'resolved', value: undefined });
    const proof = out.status === 'resolved' ? out.value.proof : realProof();
    expect(await verify('commitment', vkey, proof, signals())).toBe(true);
  });
});
