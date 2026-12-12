import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import * as realSdk from '@0xbow/privacy-pools-core-sdk';

const FIELD = 21888242871839275222246405745257275088548364400416034343698204186575808495617n;
const calls: {
  withdraw?: unknown;
  commit?: unknown;
  verify?: unknown;
  proveCommitThrow?: boolean;
  proveWithdrawThrow?: boolean;
  verifyThrow?: boolean;
  lastWasm?: Uint8Array;
  lastCircuits?: { getWasm(n: string): Promise<Uint8Array> };
} = {};
vi.mock('@0xbow/privacy-pools-core-sdk', async (orig) => {
  const real = await orig<typeof realSdk>();
  class FakeSdk {
    public constructor(public circuits: { getWasm(n: string): Promise<Uint8Array>; getProvingKey(n: string): Promise<Uint8Array>; getVerificationKey(n: string): Promise<Uint8Array> }) {
      calls.lastCircuits = circuits;
    }
    public async proveWithdrawal(c: unknown, i: unknown): Promise<unknown> {
      calls.lastWasm = await this.circuits.getWasm('withdraw');
      calls.withdraw = { c, i };
      if (calls.proveWithdrawThrow === true) throw new Error('withdraw fail');
      return { proof: { pi_a: ['1', '2', '1'], pi_b: [['3', '4'], ['5', '6'], ['1', '0']], pi_c: ['7', '8', '1'] }, publicSignals: [1n, 2n] };
    }
    public async verifyWithdrawal(p: unknown): Promise<boolean> {
      await this.circuits.getVerificationKey('withdraw');
      calls.verify = p;
      if (calls.verifyThrow === true) throw new Error('verify error');
      return true;
    }
    public async proveCommitment(...a: unknown[]): Promise<unknown> {
      await this.circuits.getProvingKey('commitment');
      calls.commit = a;
      if (calls.proveCommitThrow === true) {
        const err = new Error('proof generation failed') as Error & { details?: unknown };
        err.details = { inputSignals: { value: a[0], label: a[1], nullifier: a[2] } };
        throw err;
      }
      return { proof: { pi_a: ['1', '2'], pi_b: [['3', '4'], ['5', '6']], pi_c: ['7', '8'] }, publicSignals: [9n] };
    }
  }
  return { ...real, PrivacyPoolSDK: FakeSdk };
});

const { createSdkCrypto, treeDepth } = await import('./sdk-crypto.js');

describe('sdk glue argument mapping (SDK mocked, no artifacts)', () => {
  it('pads Merkle siblings to 32, derives depth and roots, and hashes artifacts as they load', async () => {
    const loaded: string[] = [];
    const c = await createSdkCrypto((circuit, kind) => {
      loaded.push(`${circuit}.${kind}`);
      return Promise.resolve(new TextEncoder().encode(`${circuit}.${kind}`));
    });
    const dep = c.depositSecrets(new Uint8Array(16).fill(2), 10n, 0n);
    const com = c.commitment(500n, 7n, dep.nullifier, dep.secret);
    const out = await c.proveWithdrawal({
      value: 500n, label: 7n, nullifier: dep.nullifier, secret: dep.secret, context: 99n, withdrawalAmount: 500n,
      stateLeaves: [11n, com.hash, 13n], aspLeaves: [7n, 8n], newNullifier: 5n, newSecret: 6n,
    });
    expect(out.publicSignals).toEqual(['1', '2']);
    const { i } = calls.withdraw as { i: { stateMerkleProof: { siblings: bigint[] }; aspMerkleProof: { siblings: bigint[] }; stateTreeDepth: bigint; aspTreeDepth: bigint; context: bigint; stateRoot: bigint } };
    expect(i.stateMerkleProof.siblings).toHaveLength(32);
    expect(i.aspMerkleProof.siblings).toHaveLength(32);
    expect(i.stateTreeDepth).toBe(2n);
    expect(i.aspTreeDepth).toBe(1n);
    expect(treeDepth(1)).toBe(0n);
    expect(treeDepth(4)).toBe(2n);
    expect(treeDepth(5)).toBe(3n);
    expect(i.context).toBe(99n);
    expect(await c.verifyWithdrawal(out)).toBe(true);
    const rq = await c.proveRagequit({ value: 1n, label: 2n, nullifier: 3n, secret: 4n });
    expect(rq.publicSignals).toEqual(['9']);
    expect(calls.commit).toEqual([1n, 2n, 3n, 4n]);
    const digests = await c.artifactDigests();
    expect(digests['withdraw.zkey']).toBe(createHash('sha256').update('withdraw.zkey').digest('hex'));
    expect(Object.keys(digests).sort()).toEqual(['commitment.vkey', 'commitment.wasm', 'commitment.zkey', 'withdraw.vkey', 'withdraw.wasm', 'withdraw.zkey']);
    const n = loaded.length;
    await c.artifactDigests();
    expect(loaded.length).toBe(n); // cached, each artifact is read once
  });

  it('sanitizes SDK errors so proveRagequit never leaks nullifier details and guards artifact TOCTOU', async () => {
    const provided = new Map<string, Uint8Array>();
    const c = await createSdkCrypto((circuit, kind) => {
      const buf = new TextEncoder().encode(`${circuit}.${kind}`);
      provided.set(`${circuit}.${kind}`, buf);
      return Promise.resolve(buf);
    });
    const secretNullifier = 9876543210123456789n;
    calls.proveCommitThrow = true;
    try {
      let caught: unknown;
      try {
        await c.proveRagequit({ value: 1n, label: 2n, nullifier: secretNullifier, secret: 4n });
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeDefined();
      expect((caught as { code?: string }).code).toBe('PROOF_INVALID');
      expect(JSON.stringify(caught)).not.toContain(secretNullifier.toString());
      expect((caught as { details?: unknown }).details).toBeUndefined();
    } finally {
      calls.proveCommitThrow = false;
    }

    // Mutating the caller's provided artifact buffer after artifactDigests() must not mutate cached bytes
    await c.artifactDigests();
    const expectedWasm = new TextEncoder().encode('withdraw.wasm');
    provided.get('withdraw.wasm')!.fill(0);
    const dep = c.depositSecrets(new Uint8Array(16).fill(2), 10n, 0n);
    const com = c.commitment(500n, 7n, dep.nullifier, dep.secret);
    await c.proveWithdrawal({
      value: 500n, label: 7n, nullifier: dep.nullifier, secret: dep.secret, context: 99n, withdrawalAmount: 500n,
      stateLeaves: [com.hash], aspLeaves: [7n], newNullifier: 5n, newSecret: 6n,
    });
    expect(calls.lastWasm).toEqual(expectedWasm);
  });

  it('rejects out-of-field leaves, empty/sparse leaf arrays, and malformed verification inputs', async () => {
    const c = await createSdkCrypto((circuit, kind) => Promise.resolve(new TextEncoder().encode(`${circuit}.${kind}`)));
    const dep = c.depositSecrets(new Uint8Array(16).fill(2), 10n, 0n);
    const com = c.commitment(500n, 7n, dep.nullifier, dep.secret);
    const sparse = new Array<bigint>(2);
    sparse[1] = com.hash;
    await expect(
      c.proveWithdrawal({
        value: 500n, label: 7n, nullifier: dep.nullifier, secret: dep.secret, context: 99n, withdrawalAmount: 500n,
        stateLeaves: [], aspLeaves: [7n], newNullifier: 5n, newSecret: 6n,
      }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await expect(
      c.proveWithdrawal({
        value: 500n, label: 7n, nullifier: dep.nullifier, secret: dep.secret, context: 99n, withdrawalAmount: 500n,
        stateLeaves: sparse, aspLeaves: [7n], newNullifier: 5n, newSecret: 6n,
      }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await expect(
      c.proveWithdrawal({
        value: 500n, label: 7n, nullifier: dep.nullifier, secret: dep.secret, context: 99n, withdrawalAmount: 500n,
        stateLeaves: [com.hash], aspLeaves: [7n, FIELD], newNullifier: 5n, newSecret: 6n,
      }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await expect(
      c.proveWithdrawal({
        value: 500n, label: 7n, nullifier: dep.nullifier, secret: dep.secret, context: 99n, withdrawalAmount: 500n,
        stateLeaves: [com.hash], aspLeaves: [], newNullifier: 5n, newSecret: 6n,
      }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    expect(await c.verifyWithdrawal({ proof: { pi_a: ['1', '2'], pi_b: [['3', '4'], ['5', '6']], pi_c: ['7', '8'] }, publicSignals: [FIELD.toString()] })).toBe(false);
    expect(await c.verifyWithdrawal({ proof: { pi_a: ['1', '2'], pi_b: [['3', '4'], ['5', '6']], pi_c: ['7', '8'] }, publicSignals: ['not-a-num'] })).toBe(false);

    expect(() => c.calculateContext({ processooor: '0x1111111111111111111111111111111111111111', data: '0xzz' }, 1n)).toThrow();
    expect(() => calls.lastCircuits!.getWasm('merkleTree')).toThrow(/unsupported circuit/);

    calls.proveWithdrawThrow = true;
    try {
      await expect(
        c.proveWithdrawal({
          value: 500n, label: 7n, nullifier: dep.nullifier, secret: dep.secret, context: 99n, withdrawalAmount: 500n,
          stateLeaves: [com.hash], aspLeaves: [7n], newNullifier: 5n, newSecret: 6n,
        }),
      ).rejects.toMatchObject({ code: 'PROOF_INVALID' });
    } finally {
      calls.proveWithdrawThrow = false;
    }

    calls.verifyThrow = true;
    try {
      expect(await c.verifyWithdrawal({ proof: { pi_a: ['1', '2'], pi_b: [['3', '4'], ['5', '6']], pi_c: ['7', '8'] }, publicSignals: ['1'] })).toBe(false);
    } finally {
      calls.verifyThrow = false;
    }

    // Throwing getter on proof must return false rather than propagating a raw getter error
    const throwingProof = {
      get pi_a(): string[] {
        throw new Error('getter trap');
      },
      pi_b: [['3', '4'], ['5', '6']],
      pi_c: ['7', '8'],
    };
    expect(await c.verifyWithdrawal({ proof: throwingProof, publicSignals: ['1'] })).toBe(false);

    // Concurrent artifact load() failure must clear inflight and allow immediate retry to succeed
    let commitmentWasmAttempts = 0;
    const retryCrypto = await createSdkCrypto((circuit, kind) => {
      if (circuit === 'commitment' && kind === 'wasm') {
        commitmentWasmAttempts += 1;
        if (commitmentWasmAttempts === 1) {
          return Promise.reject(new Error('transient artifact fetch error'));
        }
      }
      return Promise.resolve(new TextEncoder().encode(`${circuit}.${kind}`));
    });
    const [r1, r2] = await Promise.allSettled([retryCrypto.artifactDigests(), retryCrypto.artifactDigests()]);
    expect(r1.status).toBe('rejected');
    expect(r2.status).toBe('rejected');
    expect(commitmentWasmAttempts).toBe(1);
    const recoveredDigests = await retryCrypto.artifactDigests();
    expect(recoveredDigests['commitment.wasm']).toBe(createHash('sha256').update('commitment.wasm').digest('hex'));
    expect(commitmentWasmAttempts).toBe(2);
  });
});
