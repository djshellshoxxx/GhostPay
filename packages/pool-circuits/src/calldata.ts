import { BN254_BASE_FIELD, SNARK_SCALAR_FIELD } from './constants.js';
import { fail } from './errors.js';

/** snarkjs Groth16 proof JSON (bn128). */
export interface SnarkjsProof {
  readonly pi_a: readonly string[];
  readonly pi_b: readonly (readonly string[])[];
  readonly pi_c: readonly string[];
}

/** Arguments of `verifyProof(uint256[2], uint256[2][2], uint256[2], uint256[N])`, decimal strings. */
export interface VerifierCalldata {
  readonly pA: readonly [string, string];
  readonly pB: readonly [readonly [string, string], readonly [string, string]];
  readonly pC: readonly [string, string];
  readonly pubSignals: readonly string[];
}

const CANONICAL_DEC = /^(?:0|[1-9][0-9]{0,76})$/;
const isCircuitError = (e: unknown): boolean => e instanceof Error && e.name === 'PoolCircuitError';

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  const proto: unknown = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function ownDataElement(arr: unknown, i: number, msg: string): unknown {
  if (!Array.isArray(arr) || Object.getPrototypeOf(arr) !== Array.prototype) {
    fail('BAD_PROOF_SHAPE', msg);
  }
  const d = Object.getOwnPropertyDescriptor(arr, String(i));
  if (d === undefined || !('value' in d)) {
    fail('BAD_PROOF_SHAPE', msg);
  }
  return d.value;
}

function ownPlainDataField(obj: Record<string, unknown>, key: string): unknown {
  const d = Object.getOwnPropertyDescriptor(obj, key);
  if (d === undefined || !('value' in d) || d.enumerable !== true) {
    fail('BAD_PROOF_SHAPE', `proof ${key} missing or accessor property`);
  }
  return d.value;
}

function at(arr: unknown, i: number): string {
  const v = ownDataElement(arr, i, 'proof coordinate array missing entry');
  if (typeof v !== 'string' || !CANONICAL_DEC.test(v)) {
    fail('BAD_PROOF_SHAPE', 'proof coordinate missing or not canonical decimal');
  }
  if (BigInt(v) >= BN254_BASE_FIELD) {
    fail('NOT_FIELD', 'proof coordinate outside BN254 base field');
  }
  return v;
}

/**
 * Converts a snarkjs proof to verifier calldata. G2 coordinates are swapped (`[x1, x0]`), exactly as
 * `snarkjs zkey export soliditycalldata`.
 *
 * @security Public signals are checked to be canonical (`< P`) and proof coordinates `< BN254_BASE_FIELD`.
 * @throws PoolCircuitError `BAD_PROOF_SHAPE`, `NOT_FIELD`.
 */
export function toVerifierCalldata(
  proof: SnarkjsProof,
  publicSignals: readonly string[],
  expected: number,
): VerifierCalldata {
  try {
    if (!Number.isSafeInteger(expected) || expected < 0) {
      fail('BAD_PROOF_SHAPE', 'expected signal count must be a non-negative integer');
    }
    if (!Array.isArray(publicSignals) || Object.getPrototypeOf(publicSignals) !== Array.prototype) {
      fail('BAD_PROOF_SHAPE', 'publicSignals must be an array');
    }
    const lenDesc = Object.getOwnPropertyDescriptor(publicSignals, 'length');
    if (lenDesc === undefined || lenDesc.value !== expected) {
      fail('BAD_PROOF_SHAPE', `expected ${String(expected)} public signals`);
    }
    const signalsCopy: string[] = [];
    for (let i = 0; i < expected; i += 1) {
      const s = ownDataElement(publicSignals, i, 'publicSignals contains sparse or accessor slot');
      if (typeof s !== 'string' || !CANONICAL_DEC.test(s) || BigInt(s) >= SNARK_SCALAR_FIELD) {
        fail('NOT_FIELD', 'public signal not canonical');
      }
      signalsCopy.push(s);
    }
    if (!isPlainObject(proof)) {
      fail('BAD_PROOF_SHAPE', 'proof must be a plain object');
    }
    const piA = ownPlainDataField(proof, 'pi_a');
    const piB = ownPlainDataField(proof, 'pi_b');
    const piC = ownPlainDataField(proof, 'pi_c');
    const b0 = ownDataElement(piB, 0, 'proof pi_b missing coordinates');
    const b1 = ownDataElement(piB, 1, 'proof pi_b missing coordinates');
    return {
      pA: [at(piA, 0), at(piA, 1)],
      pB: [
        [at(b0, 1), at(b0, 0)],
        [at(b1, 1), at(b1, 0)],
      ],
      pC: [at(piC, 0), at(piC, 1)],
      pubSignals: signalsCopy,
    };
  } catch (err) {
    if (isCircuitError(err)) throw err;
    fail('BAD_PROOF_SHAPE', 'proof or publicSignals is unreadable');
  }
}
