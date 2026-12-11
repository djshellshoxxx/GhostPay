import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { createBrowserArtifactLoader } from './browserArtifacts.js';
import { ProverError, readProveResult, verify, type CircuitKind, type Groth16Engine, type Groth16Proof, type ProverOptions } from './prover.js';

const SCALAR_FIELD = 21888242871839275222246405745257275088548364400416034343698204186575808495617n;
const BASE_FIELD = 21888242871839275222246405745257275088696311157297823662689037894645226208583n;

const neverEngine: Groth16Engine = {
  fullProve: () => {
    throw new Error('unexpected fullProve');
  },
  verify: () => {
    throw new Error('unexpected verify');
  },
};

const verifyUntrusted = verify as (kind: unknown, vkey: unknown, proof: unknown, publicSignals: unknown, opts?: ProverOptions) => Promise<boolean>;

describe('ZK16 deterministic prover fuzz campaigns', () => {
  it('Property 1 [seed=2026120811]: verify() fails closed on arbitrary/hostile/unreduced inputs without throwing', async () => {
    await fc.assert(
      fc.asyncProperty(fc.anything(), fc.anything(), fc.constantFrom<string>('commitment', 'withdraw', 'other'), async (proof, sigs, kind) => {
        const res = await verifyUntrusted(kind, {}, proof, sigs, { engine: neverEngine });
        expect(res).toBe(false);
      }),
      { seed: 2026120811, numRuns: 200 },
    );

    // Out-of-field base coordinate or scalar signal never reaches engine
    await fc.assert(
      fc.asyncProperty(
        fc.bigInt({ min: BASE_FIELD, max: BASE_FIELD + 10_000n }),
        fc.bigInt({ min: SCALAR_FIELD, max: SCALAR_FIELD + 10_000n }),
        async (badCoord, badSig) => {
          const badProof: Groth16Proof = { pi_a: [badCoord.toString(), '2', '1'], pi_b: [['3', '4'], ['5', '6'], ['1', '0']], pi_c: ['7', '8', '1'] };
          expect(await verify('commitment' satisfies CircuitKind, {}, badProof, ['1', '2', '3', '4'], { engine: neverEngine })).toBe(false);
          const okProof: Groth16Proof = { pi_a: ['1', '2', '1'], pi_b: [['3', '4'], ['5', '6'], ['1', '0']], pi_c: ['7', '8', '1'] };
          expect(await verify('commitment', {}, okProof, [badSig.toString(), '2', '3', '4'], { engine: neverEngine })).toBe(false);
        },
      ),
      { seed: 2026120811, numRuns: 200 },
    );
  });

  it('Property 2 [seed=2026120812]: readProveResult either throws ProverError or returns canonical field-checked copies', () => {
    fc.assert(
      fc.property(fc.anything(), (raw) => {
        try {
          const parsed = readProveResult(raw, 'commitment');
          for (const sig of parsed.publicSignals) {
            expect(/^(0|[1-9][0-9]*)$/.test(sig)).toBe(true);
            expect(BigInt(sig) < SCALAR_FIELD).toBe(true);
          }
          expect(BigInt(parsed.proof.pi_a[0]!) < BASE_FIELD).toBe(true);
        } catch (e) {
          expect(e).toBeInstanceOf(ProverError);
        }
      }),
      { seed: 2026120812, numRuns: 200 },
    );
  });

  it('Property 3 [seed=2026120813]: createBrowserArtifactLoader rejects cross-origin/credential/fragment/scheme URLs without calling fetch', async () => {
    const base = 'https://app.example/workers/prover.js';
    let fetched = 0;
    const noFetch: typeof fetch = () => {
      fetched++;
      return Promise.reject(new Error('should not fetch'));
    };
    const load = createBrowserArtifactLoader(base, noFetch);

    await fc.assert(
      fc.asyncProperty(
        fc.oneof(
          fc.constant('http://app.example/a.wasm'),
          fc.constant('https://evil.example/a.wasm'),
          fc.constant('https://user:pass@app.example/a.wasm'),
          fc.constant('https://app.example/a.wasm#frag'),
          fc.constant('file:///etc/passwd'),
          fc.constant('data:application/octet-stream,AA=='),
          fc.webUrl({ validSchemes: ['http'] }),
        ),
        async (badUrl) => {
          await expect(load(badUrl)).rejects.toMatchObject({ code: 'ARTIFACT_LOAD' });
        },
      ),
      { seed: 2026120813, numRuns: 200 },
    );
    expect(fetched).toBe(0);
  });
});
