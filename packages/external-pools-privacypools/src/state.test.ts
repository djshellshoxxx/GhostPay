import { describe, expect, it } from 'vitest';
import { D2 } from '@ghostpay/external-pools';
import { decodeProofCache, encodeProofCache, readStateLeaves } from './state.js';
import { FIELD, PoolEnv, POOL } from './fakes.testutil.js';
import { rig } from './harness.testutil.js';

describe('proof cache (EP-VAULT-5)', () => {
  it('round-trips and rejects malformed data', () => {
    const c = { stateLeaves: [1n, 2n ** 200n], aspLeaves: [3n] };
    expect(decodeProofCache(encodeProofCache(c))).toEqual(c);
    const bad = (t: string): void => expect(() => decodeProofCache(new TextEncoder().encode(t))).toThrow(/malformed/);
    bad('nope');
    bad('{"v":2,"s":[],"a":[]}');
    bad('{"v":1,"s":"x","a":[]}');
    bad('{"v":1,"s":[1],"a":[]}');
    bad('{"v":1,"s":["x"],"a":[]}');
    bad('{"v":1,"s":[],"a":[-1]}');
  });

  it('rejects duplicate keys, prototype keys, unknown fields, overflowing bigints, sparse arrays, and SharedArrayBuffer', () => {
    const bad = (t: string): void => expect(() => decodeProofCache(new TextEncoder().encode(t))).toThrow(/malformed/);
    bad('{"v":1,"s":[],"a":[],"s":["1"]}');
    bad('{"v":1,"v":1,"s":[],"a":[]}');
    bad('{"v":1,"s":[],"a":[],"__proto__":{"x":1}}');
    bad('{"v":1,"s":[],"a":[],"\\u005f\\u005fproto\\u005f\\u005f":{"x":1}}');
    bad('{"v":1,"s":[],"a":[],"constructor":{}}');
    bad('{"v":1,"s":[],"a":[],"extra":1}');
    bad('{"v":1,"s":["01"],"a":[]}');
    bad(`{"v":1,"s":["${FIELD.toString()}"],"a":[]}`);
    bad(`{"v":1,"s":[],"a":["${(1n << 256n).toString()}"]}`);
    // Invalid UTF-8
    expect(() => decodeProofCache(new Uint8Array([0xff, 0xfe]))).toThrow(/malformed/);
    // SharedArrayBuffer-backed bytes
    const sab = new SharedArrayBuffer(32);
    const view = new Uint8Array(sab);
    const encoded = encodeProofCache({ stateLeaves: [1n], aspLeaves: [2n] });
    view.set(encoded);
    expect(() => decodeProofCache(view.subarray(0, encoded.length))).toThrow(/malformed/);

    // encodeProofCache rejects sparse arrays, negative, and >= SNARK_SCALAR_FIELD
    const sparse = new Array<bigint>(2);
    sparse[1] = 1n;
    expect(() => encodeProofCache({ stateLeaves: sparse, aspLeaves: [1n] })).toThrow();
    expect(() => encodeProofCache({ stateLeaves: [-1n], aspLeaves: [1n] })).toThrow();
    expect(() => encodeProofCache({ stateLeaves: [1n], aspLeaves: [FIELD] })).toThrow();
  });
});

describe('readStateLeaves', () => {
  it('detects duplicate and undecodable logs and clamps the last chunk', async () => {
    const r = rig();
    await r.enter();
    await r.enter();
    const reader = r.env.reader();
    const ok = await readStateLeaves(reader, 31337, POOL, 0n, 400n);
    expect(ok.leaves).toHaveLength(2);
    const leaf = r.env.logs.find((l) => l.address === POOL && l.topics.length === 1)!;
    r.env.logs.push({ ...leaf });
    await expect(readStateLeaves(reader, 31337, POOL, 0n)).rejects.toMatchObject({ code: 'STATE_UNAVAILABLE' });
    const env2 = new PoolEnv();
    env2.block = 5000n;
    env2.logs.push({ ...leaf, data: '0x12' });
    await expect(readStateLeaves(env2.reader(), 31337, POOL, 0n)).rejects.toMatchObject({ code: 'STATE_UNAVAILABLE' });
    const empty = await readStateLeaves(new PoolEnv().reader(), 31337, POOL, 0n);
    expect(empty).toEqual({ leaves: [], lastRoot: 0n });
  });

  it('rejects disallowed chains, invalid chunk/fromBlock/pool, mismatched log address, and out-of-field leaves', async () => {
    const r = rig();
    await r.enter();
    await expect(readStateLeaves(r.env.reader(), 1, POOL, 0n)).rejects.toMatchObject({ code: 'CHAIN_NOT_ALLOWED' });
    await expect(readStateLeaves(r.env.reader(), 31337, POOL, 0n, 0n)).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await expect(readStateLeaves(r.env.reader(), 31337, POOL, -1n)).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await expect(readStateLeaves(r.env.reader(), 31337, '0x0000000000000000000000000000000000000000', 0n)).rejects.toMatchObject({ code: 'INVALID_INPUT' });

    const leaf = r.env.logs.find((l) => l.address === POOL && l.topics.length === 1)!;
    // Hostile reader returns log from a different address
    const hostileReader = {
      ...r.env.reader(),
      getLogs: () => Promise.resolve([{ ...leaf, address: D2 }]),
    };
    await expect(readStateLeaves(hostileReader, 31337, POOL, 0n)).rejects.toMatchObject({ code: 'STATE_UNAVAILABLE' });

    // Out-of-field leaf >= SNARK_SCALAR_FIELD
    const { encodeAbiParameters } = await import('viem');
    const badLeafData = encodeAbiParameters([{ type: 'uint256' }, { type: 'uint256' }, { type: 'uint256' }], [1n, FIELD, 1n]);
    const fieldReader = {
      ...r.env.reader(),
      getLogs: () => Promise.resolve([{ ...leaf, data: badLeafData }]),
    };
    await expect(readStateLeaves(fieldReader, 31337, POOL, 0n)).rejects.toMatchObject({ code: 'STATE_UNAVAILABLE' });

    // _index = 0 rejected
    const zeroIdxData = encodeAbiParameters([{ type: 'uint256' }, { type: 'uint256' }, { type: 'uint256' }], [0n, 1n, 1n]);
    const zeroIdxReader = {
      ...r.env.reader(),
      getLogs: () => Promise.resolve([{ ...leaf, data: zeroIdxData }]),
    };
    await expect(readStateLeaves(zeroIdxReader, 31337, POOL, 0n)).rejects.toMatchObject({ code: 'STATE_UNAVAILABLE' });
  });

  it('rejects unknown fields in encodeProofCache and JSON array/syntax/depth edge cases in decodeProofCache', () => {
    expect(() => encodeProofCache({ stateLeaves: [1n], aspLeaves: [2n], extra: 1 } as never)).toThrow(/unexpected field/);
    const enc = new TextEncoder();
    for (const bad of [
      '{"v":1,"s":[],"a":[],}',
      '{"v":1,"s":[1,],"a":[]}',
      '{"v":1,"s":[1 2],"a":[]}',
      '{"v":1,"s":"\\',
      '{"v":1,"s":"abc',
      '{"v":1,"s":[[[[]]]],"a":[]}',
      '{"v":1,"s":[true],"a":[]}',
      '{"v":1,"s":[]',
      '{"v":1 "s":[]}',
      '{"v":1,"s":[]},',
    ]) {
      expect(() => decodeProofCache(enc.encode(bad))).toThrow(/malformed/);
    }
  });
});

