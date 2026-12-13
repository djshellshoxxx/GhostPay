/**
 * Real Groth16 verification across the prover/SDK/contract-wire boundary. These tests deliberately
 * require the committed proofs and vkeys: absence is a failure, never a skipped security check.
 * They do not require circom or a zkey, and do not inject a replacement cryptographic engine.
 *
 * INSECURE DEV CEREMONY: these fixtures are publicly forgeable (see forgery.test.ts). Passing this
 * regression suite establishes binding/encoding behavior, not a sound production ceremony, deployed
 * settlement, single-use nullifiers, or completion of the shielded payment product.
 */
import { readFileSync } from 'node:fs';
import { terminateProver, verify, type CircuitKind, type Groth16Proof } from '@ghostpay/pool-prover';
import {
  assertSignals,
  contextOf,
  expectedWithdrawSignals,
  nullifierHash,
  parseProofWire,
  parseWithdrawalWire,
  proofToWire,
  toCalldataProof,
  type Withdrawal,
  type WithdrawalWire,
  type WithdrawCircuitInputs,
} from '@ghostpay/pool-sdk';
import { encodeAbiParameters, keccak256, zeroAddress, type Address } from 'viem';
import { afterAll, describe, expect, it } from 'vitest';
import {
  RAGEQUIT_PUBLIC_SIGNALS,
  SNARK_SCALAR_FIELD,
  WITHDRAW_PUBLIC_SIGNALS,
  toVerifierCalldata,
} from '../src/index.js';

interface ProofFixture {
  readonly kind: 'withdraw' | 'ragequit';
  readonly pA: readonly [string, string];
  readonly pB: readonly [readonly [string, string], readonly [string, string]];
  readonly pC: readonly [string, string];
  readonly pubSignals: readonly string[];
}

interface WithdrawFixture extends ProofFixture {
  readonly kind: 'withdraw';
  readonly input: WithdrawCircuitInputs;
}

interface ContractVector {
  readonly pool: Address;
  readonly asset: Address;
  readonly chainId: string;
  readonly scope: string;
  readonly withdrawal: WithdrawalWire;
  readonly context: string;
}

function json<T>(relative: string): T {
  return JSON.parse(readFileSync(new URL(relative, import.meta.url), 'utf8')) as T;
}

const partial = json<WithdrawFixture>('../fixtures/withdraw-asp.json');
const full = json<WithdrawFixture>('../fixtures/withdraw-noasp-full.json');
const ragequit = json<ProofFixture>('../fixtures/ragequit.json');
const withdrawKey = json<unknown>('../vkeys/withdraw32.vkey.json');
const commitmentKey = json<unknown>('../vkeys/commitment.vkey.json');
const contract = json<{ contract: ContractVector }>('../../../test-vectors/shielded-pool.json').contract;
const withdrawal = parseWithdrawalWire(contract.withdrawal);
const scope = BigInt(contract.scope);

const cases = [
  { name: 'partial withdrawal with ASP', fixture: partial, kind: 'withdraw', key: withdrawKey, names: WITHDRAW_PUBLIC_SIGNALS },
  { name: 'full withdrawal without ASP', fixture: full, kind: 'withdraw', key: withdrawKey, names: WITHDRAW_PUBLIC_SIGNALS },
  { name: 'ragequit', fixture: ragequit, kind: 'commitment', key: commitmentKey, names: RAGEQUIT_PUBLIC_SIGNALS },
] satisfies readonly { name: string; fixture: ProofFixture; kind: CircuitKind; key: unknown; names: readonly string[] }[];

/** Reverse the Solidity G2 limb order, keeping snarkjs's projective coordinates. */
function fromWire(fixture: ProofFixture): Groth16Proof {
  return {
    pi_a: [...fixture.pA, '1'],
    pi_b: [
      [fixture.pB[0][1], fixture.pB[0][0]],
      [fixture.pB[1][1], fixture.pB[1][0]],
      ['1', '0'],
    ],
    pi_c: [...fixture.pC, '1'],
    protocol: 'groth16',
    curve: 'bn128',
  };
}

function replaced(signals: readonly string[], index: number, value: bigint): string[] {
  return signals.map((signal, i) => i === index ? value.toString() : signal);
}

/** Independent ABI construction of the pool domain from the committed contract vector. */
function scopeOf(pool: Address, chainId: bigint, asset: Address): bigint {
  return BigInt(keccak256(encodeAbiParameters(
    [{ type: 'address' }, { type: 'uint256' }, { type: 'address' }],
    [pool, chainId, asset],
  ))) % SNARK_SCALAR_FIELD;
}

afterAll(terminateProver);

describe('required real-proof boundary acceptance (insecure development ceremony)', () => {
  for (const { name, fixture, kind, key, names } of cases) {
    describe(name, () => {
      it('verifies through the production prover and survives both calldata/wire roundtrips', async () => {
        const proof = fromWire(fixture);
        expect(fixture.pubSignals).toHaveLength(names.length);
        expect(await verify(kind, key, proof, fixture.pubSignals)).toBe(true);

        const calldata = toCalldataProof(proof, fixture.pubSignals, names.length);
        const wire = proofToWire(calldata);
        const expectedWire = { pA: fixture.pA, pB: fixture.pB, pC: fixture.pC, pubSignals: fixture.pubSignals };
        expect(wire).toEqual(expectedWire);
        expect(toVerifierCalldata(proof, fixture.pubSignals, names.length)).toEqual(expectedWire);

        const parsed = parseProofWire(JSON.parse(JSON.stringify(wire)) as unknown, names.length);
        expect(parsed).toEqual(calldata);
        const roundtripped = proofToWire(parsed);
        expect(await verify(kind, key, fromWire({
          ...fixture,
          pA: [roundtripped.pA[0]!, roundtripped.pA[1]!],
          pB: [
            [roundtripped.pB[0]![0]!, roundtripped.pB[0]![1]!],
            [roundtripped.pB[1]![0]!, roundtripped.pB[1]![1]!],
          ],
          pC: [roundtripped.pC[0]!, roundtripped.pC[1]!],
        }), roundtripped.pubSignals)).toBe(true);
      });

      names.forEach((signal, index) => {
        it(`rejects changing ${signal} while reusing the real proof`, async () => {
          const changed = (BigInt(fixture.pubSignals[index]!) + 1n) % SNARK_SCALAR_FIELD;
          expect(await verify(kind, key, fromWire(fixture), replaced(fixture.pubSignals, index, changed))).toBe(false);
        });

        it(`rejects the noncanonical ${signal} + scalar-field alias`, async () => {
          const alias = BigInt(fixture.pubSignals[index]!) + SNARK_SCALAR_FIELD;
          expect(await verify(kind, key, fromWire(fixture), replaced(fixture.pubSignals, index, alias))).toBe(false);
        });
      });

      it('rejects a wire proof whose G2 limbs were not converted back to snarkjs order', async () => {
        const proof = { ...fromWire(fixture), pi_b: [[...fixture.pB[0]], [...fixture.pB[1]], ['1', '0']] };
        expect(await verify(kind, key, proof, fixture.pubSignals)).toBe(false);
      });

      it('rejects the verification key for the other circuit', async () => {
        const wrongKey = kind === 'withdraw' ? commitmentKey : withdrawKey;
        expect(await verify(kind, wrongKey, fromWire(fixture), fixture.pubSignals)).toBe(false);
      });
    });
  }

  describe('SDK withdrawal intent bound to a real proof context', () => {
    it('anchors both SDK signal calculation and pool domain to the committed circuit statement', () => {
      expect(scopeOf(contract.pool, BigInt(contract.chainId), contract.asset)).toBe(scope);
      expect(contextOf(withdrawal, scope).toString()).toBe(contract.context);
      expect(full.pubSignals[8]).toBe(contract.context);
      for (const fixture of [partial, full]) {
        const expected = expectedWithdrawSignals(fixture.input);
        expect(expected.map(String)).toEqual(fixture.pubSignals);
        expect(() => assertSignals(expected, toCalldataProof(fromWire(fixture), fixture.pubSignals, 9))).not.toThrow();
      }
    });

    const changes: readonly { name: string; change: Partial<Withdrawal> }[] = [
      { name: 'recipient', change: { recipient: '0x00000000000000000000000000000000000000f1' } },
      { name: 'relayer', change: { relayer: '0x00000000000000000000000000000000000000f2' } },
      { name: 'relayer authorization to anyone', change: { relayer: zeroAddress } },
      { name: 'relayer fee', change: { relayerFee: withdrawal.relayerFee + 1n } },
      { name: 'relayer fee to zero', change: { relayerFee: 0n } },
      { name: 'fee recipient', change: { feeTo: '0x00000000000000000000000000000000000000f3' } },
      { name: 'deadline', change: { deadline: withdrawal.deadline + 1n } },
      { name: 'ASP publisher', change: { aspPublisher: '0x00000000000000000000000000000000000000f4' } },
      { name: 'empty announcement to a zero byte', change: { announce: '0x00' } },
      { name: 'announcement across an ABI word boundary', change: { announce: `0x${'12'.repeat(33)}` } },
    ];

    for (const { name, change } of changes) {
      it(`rejects reusing a proof after changing ${name}`, async () => {
        const context = contextOf({ ...withdrawal, ...change }, scope);
        expect(await verify('withdraw', withdrawKey, fromWire(full), replaced(full.pubSignals, 8, context))).toBe(false);
        expect(context.toString()).not.toBe(full.pubSignals[8]);
      });
    }

    const domains = [
      { name: 'chain', pool: contract.pool, chain: BigInt(contract.chainId) + 1n, asset: contract.asset },
      { name: 'pool', pool: '0x00000000000000000000000000000000000000f5' as const, chain: BigInt(contract.chainId), asset: contract.asset },
      { name: 'asset', pool: contract.pool, chain: BigInt(contract.chainId), asset: '0x00000000000000000000000000000000000000f6' as const },
    ];
    for (const domain of domains) {
      it(`rejects replay under a context for a different ${domain.name}`, async () => {
        const changedScope = scopeOf(domain.pool, domain.chain, domain.asset);
        expect(changedScope).not.toBe(scope);
        const context = contextOf(withdrawal, changedScope);
        expect(context.toString()).not.toBe(full.pubSignals[8]);
        expect(await verify('withdraw', withdrawKey, fromWire(full), replaced(full.pubSignals, 8, context))).toBe(false);
      });
    }
  });

  describe('two valid withdrawals of the same note', () => {
    it('preserves the same nullifier across different amounts, change notes, and ASP choices', () => {
      expect(partial.input.existingNullifier).toBe(full.input.existingNullifier);
      expect(partial.pubSignals[1]).toBe(full.pubSignals[1]);
      expect(full.pubSignals[1]).toBe(nullifierHash(BigInt(full.input.existingNullifier)).toString());
      for (const index of [0, 2, 5, 6, 7]) expect(partial.pubSignals[index]).not.toBe(full.pubSignals[index]);
      // Verifiers are stateless: the contract must separately reject spending this nullifier twice.
    });

    for (const [name, selected, stale] of [
      ['full withdrawal', full, partial],
      ['partial ASP withdrawal', partial, full],
    ] as const) {
      it(`rejects a valid stale proof for the ${name} intent`, async () => {
        const expected = expectedWithdrawSignals(selected.input);
        const staleCalldata = toCalldataProof(fromWire(stale), stale.pubSignals, 9);
        expect(() => assertSignals(expected, staleCalldata)).toThrow();
        expect(await verify('withdraw', withdrawKey, fromWire(stale), expected.map(String))).toBe(false);
      });

      for (const component of ['pi_a', 'pi_b', 'pi_c'] as const) {
        it(`rejects splicing ${component} from another valid proof into the ${name}`, async () => {
          const proof = { ...fromWire(selected), [component]: fromWire(stale)[component] };
          expect(await verify('withdraw', withdrawKey, proof, selected.pubSignals)).toBe(false);
        });
      }
    }
  });
});
