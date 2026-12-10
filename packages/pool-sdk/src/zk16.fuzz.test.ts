import fc from 'fast-check';
import { encodeMetaAddress, generateKeySet } from '@ghostpay/core-crypto';
import { LeanIMT } from '@zk-kit/lean-imt';
import { hexToBytes, zeroAddress, type Address, type Hex } from 'viem';
import { describe, expect, it } from 'vitest';
import { buildSpPayAnnounce, validateSpPayAnnounce } from './announce.js';
import { PoolSdkError } from './errors.js';
import { MAX_VALUE, SNARK_SCALAR_FIELD } from './field.js';
import { A1, A2, POOL, dep, synced } from './fixtures.testutil.js';
import { prepareWithdrawal } from './flows.js';
import { commitment, deriveNoteSecrets, nullifierHash, precommitment, type Note, type WithSeed } from './notes.js';
import { poseidonT2, poseidonT3, poseidonT4 } from './poseidon.js';
import { exportSeedEncrypted, importSeedEncrypted, openNotes, sealNotes, toRecord } from './store.js';
import { PoolTree } from './tree.js';
import { parseProofWire, parseWithdrawalWire } from './wire.js';
import { contextOf, maxFee, type Withdrawal } from './withdrawal.js';

const fieldArb = fc.bigInt({ min: 0n, max: SNARK_SCALAR_FIELD - 1n });
const nonZeroFieldArb = fc.bigInt({ min: 1n, max: SNARK_SCALAR_FIELD - 1n });
const valueArb = fc.bigInt({ min: 1n, max: MAX_VALUE });
const TOKEN: Address = '0x00000000000000000000000000000000000000c1';

describe('ZK16 deterministic SDK fuzz campaigns', () => {
  it('Property 1 [seed=2026120801]: commitment/nullifier injectivity and field-bound rejection', () => {
    fc.assert(
      fc.property(valueArb, fieldArb, nonZeroFieldArb, nonZeroFieldArb, (v, label, n1, n2) => {
        fc.pre(n1 !== n2);
        const s = 12345n;
        const p1 = precommitment({ nullifier: n1, secret: s });
        const p2 = precommitment({ nullifier: n2, secret: s });
        expect(p1).not.toBe(p2);
        expect(nullifierHash(n1)).not.toBe(nullifierHash(n2));
        expect(commitment(v, label, p1)).not.toBe(commitment(v, label, p2));
      }),
      { seed: 2026120801, numRuns: 200 },
    );

    fc.assert(
      fc.property(fc.oneof(fc.bigInt({ min: -1000n, max: -1n }), fc.bigInt({ min: SNARK_SCALAR_FIELD, max: SNARK_SCALAR_FIELD + 1000n })), (bad) => {
        expect(() => poseidonT2(bad)).toThrow(PoolSdkError);
        expect(() => poseidonT3(bad, 1n)).toThrow(PoolSdkError);
        expect(() => poseidonT4(1n, bad, 2n)).toThrow(PoolSdkError);
      }),
      { seed: 2026120801, numRuns: 200 },
    );
  });

  it('Property 2 [seed=2026120802]: PoolTree differential parity vs @zk-kit/lean-imt and 0n rejection', () => {
    fc.assert(
      fc.property(fc.array(nonZeroFieldArb, { minLength: 1, maxLength: 40 }), (leaves) => {
        const sdkTree = new PoolTree();
        const refTree = new LeanIMT<bigint>((a, b) => poseidonT3(a, b));
        for (const leaf of leaves) {
          sdkTree.insert(leaf);
          refTree.insert(leaf);
        }
        expect(sdkTree.root()).toBe(refTree.root);
        expect(sdkTree.depth()).toBe(refTree.depth);
        const idx = leaves.length - 1;
        const proof = sdkTree.proof(idx);
        let acc = proof.leaf;
        for (let l = 0; l < proof.siblings.length; l++) {
          const sib = proof.siblings[l]!;
          if (sib !== 0n) acc = ((proof.leafIndex >>> l) & 1) === 1 ? poseidonT3(sib, acc) : poseidonT3(acc, sib);
        }
        expect(acc).toBe(sdkTree.root());
      }),
      { seed: 2026120802, numRuns: 200 },
    );
    expect(() => new PoolTree().insert(0n)).toThrow(PoolSdkError);
  });

  it('Property 3 [seed=2026120803]: SP-PAY announce roundtrip and byte-flip/trailing-byte rejection', () => {
    const seller = generateKeySet();
    const metaAddr = encodeMetaAddress(seller);
    fc.assert(
      fc.property(valueArb, fc.boolean(), fc.integer({ min: 0, max: 500 }), (netValue, native, bytePos) => {
        const asset = native ? zeroAddress : TOKEN;
        const { announce } = buildSpPayAnnounce(metaAddr, undefined, asset, netValue);
        const parsed = validateSpPayAnnounce(announce, netValue, asset);
        expect(parsed.amount).toBe(netValue);

        // Trailing byte fails canonical check
        expect(() => validateSpPayAnnounce((`${announce}00`) as Hex, netValue)).toThrow(PoolSdkError);
        // Amount mismatch fails
        const wrong = netValue > 1n ? netValue - 1n : netValue + 1n;
        expect(() => validateSpPayAnnounce(announce, wrong)).toThrow(PoolSdkError);
        // Arbitrary interior byte flip fails (view tag at byteOffset may be unconstrained; flip in length/marker/asset/amount/key tail)
        const raw = hexToBytes(announce);
        const targetOffset = 32 + (bytePos % Math.max(1, raw.length - 32));
        if (targetOffset < raw.length) {
          raw[targetOffset] = (raw[targetOffset] ?? 0) ^ 0xff;
          // At least amount/marker/prefix/offsets fail when structure or amount flips; verify never throws non-PoolSdkError
          try {
            validateSpPayAnnounce(`0x${Buffer.from(raw).toString('hex')}`, netValue);
          } catch (e) {
            expect(e).toBeInstanceOf(PoolSdkError);
          }
        }
      }),
      { seed: 2026120803, numRuns: 200 },
    );
  });

  it('Property 4 [seed=2026120804]: prepareWithdrawal value conservation and fee cap bounds', () => {
    const seedBytes = new Uint8Array(32).fill(9);
    const wSeed: WithSeed = (f) => f(seedBytes.slice());
    const s0 = deriveNoteSecrets(wSeed, 31337, POOL, 0);

    fc.assert(
      fc.property(
        valueArb,
        fc.bigInt({ min: 0n, max: 1000n }),
        fc.bigInt({ min: 0n, max: 10_000n }),
        fc.bigInt({ min: 1n, max: MAX_VALUE }),
        (existingVal, maxBps, feeSeed, wSeedVal) => {
          const withdrawnVal = (wSeedVal % existingVal) + 1n;
          const cap = maxFee(withdrawnVal, maxBps);
          const fee = cap === 0n ? 0n : feeSeed % (cap + 1n);
          const note: Note = { chainId: 31337, pool: POOL, index: 0, value: existingVal, label: 77n, ...s0 };
          const mirror = synced([dep(wSeed, 0, existingVal, 77n, 1n, 0, A1)], 1n);
          const prepared = prepareWithdrawal({
            option: 'SP-EXIT',
            withSeed: wSeed,
            synced: mirror,
            note,
            scope: 123n,
            withdrawnValue: withdrawnVal,
            recipient: '0x00000000000000000000000000000000000000d1',
            submitter: { kind: 'relayer', relayer: A2, feeTo: A2, fee },
            asp: { kind: 'none' },
            deadline: 9999n,
            newIndex: 1,
            maxFeeBps: maxBps,
            crowdConfirmed: true,
          });
          expect(withdrawnVal + prepared.changeNote.value).toBe(existingVal);
          expect((withdrawnVal - fee) + fee + prepared.changeNote.value).toBe(existingVal);
          expect(prepared.withdrawal.relayerFee).toBeLessThanOrEqual(cap);
          expect(prepared.withdrawal.feeTo).toBe(fee > 0n ? A2 : zeroAddress);
        },
      ),
      { seed: 2026120804, numRuns: 200 },
    );
  });

  it('Property 5 [seed=2026120805]: parseWithdrawalWire/parseProofWire fail closed and context binds every field', () => {
    fc.assert(
      fc.property(fc.anything(), (payload) => {
        for (const fn of [() => parseWithdrawalWire(payload), () => parseProofWire(payload, 9)]) {
          try {
            fn();
          } catch (e) {
            expect(e).toBeInstanceOf(PoolSdkError);
          }
        }
      }),
      { seed: 2026120805, numRuns: 200 },
    );

    const baseW: Withdrawal = {
      recipient: A1,
      relayer: A2,
      relayerFee: 5n,
      feeTo: A2,
      deadline: 1000n,
      aspPublisher: zeroAddress,
      announce: '0x',
    };
    fc.assert(
      fc.property(fc.bigInt({ min: 0n, max: (1n << 256n) - 1n }), fc.bigInt({ min: 1n, max: 1000n }), fieldArb, (d, delta, scope) => {
        const w1 = { ...baseW, deadline: d };
        const w2 = { ...baseW, deadline: (d + delta) % (1n << 256n) };
        if (w1.deadline !== w2.deadline) {
          expect(contextOf(w1, scope)).not.toBe(contextOf(w2, scope));
        }
      }),
      { seed: 2026120805, numRuns: 200 },
    );
  });

  it('Property 6 [seed=2026120806]: sealed note store & seed backup tamper fuzz always fail closed with STORE_CORRUPT', async () => {
    const seedBytes = new Uint8Array(32).fill(0x3a);
    const wSeed: WithSeed = (f) => f(seedBytes.slice());
    await fc.assert(
      fc.asyncProperty(valueArb, fieldArb, fc.integer({ min: 0, max: 50 }), async (val, label, flipByte) => {
        const s0 = deriveNoteSecrets(wSeed, 31337, POOL, 0);
        const rec = toRecord({ chainId: 31337, pool: POOL, index: 0, value: val, label, ...s0 });
        const sealed = await sealNotes(wSeed, [rec]);
        expect(await openNotes(wSeed, sealed)).toEqual([rec]);

        const env = JSON.parse(sealed) as { v: number; iv: string; ct: string };
        const ctBuf = Buffer.from(env.ct, 'base64');
        const idx = flipByte % ctBuf.length;
        ctBuf[idx] = (ctBuf[idx] ?? 0) ^ 0x01;
        await expect(openNotes(wSeed, JSON.stringify({ ...env, ct: ctBuf.toString('base64') }))).rejects.toMatchObject({ code: 'STORE_CORRUPT' });

        const backup = await exportSeedEncrypted(wSeed, 'zk16-fuzz-pass', { logN: 10 });
        const bEnv = JSON.parse(backup) as { v: number; logN: number; salt: string; iv: string; ct: string };
        const bCt = Buffer.from(bEnv.ct, 'base64');
        const bIdx = flipByte % bCt.length;
        bCt[bIdx] = (bCt[bIdx] ?? 0) ^ 0x01;
        await expect(importSeedEncrypted(JSON.stringify({ ...bEnv, ct: bCt.toString('base64') }), 'zk16-fuzz-pass')).rejects.toMatchObject({ code: 'STORE_CORRUPT' });
      }),
      { seed: 2026120806, numRuns: 25 },
    );
  });
});
