import assert from 'node:assert/strict';
import test from 'node:test';
import { deserializeStrictProvenList } from '../tfhe-provenance.mjs';

const BYTES = Uint8Array.of(10, 20, 30, 40);

function fixture({ serialized = BYTES, serializeError, deserializeError, freeError } = {}) {
  const calls = { deserialize: 0, serialize: 0, free: 0 };
  const list = {
    safe_serialize() {
      calls.serialize++;
      if (serializeError) throw serializeError;
      return serialized;
    },
    free() {
      calls.free++;
      if (freeError) throw freeError;
    },
  };
  const tfhe = { ProvenCompactCiphertextList: { safe_deserialize() {
    calls.deserialize++;
    if (deserializeError) throw deserializeError;
    return list;
  } } };
  return { tfhe, list, calls };
}

test('canonical byte equality transfers ownership to the caller without freeing its list', () => {
  const f = fixture();
  assert.equal(deserializeStrictProvenList(f.tfhe, BYTES, 4n), f.list);
  assert.deepEqual(f.calls, { deserialize: 1, serialize: 1, free: 0 });
  f.list.free();
  assert.equal(f.calls.free, 1);
});

for (const [name, input] of [
  ['trailing zero', Uint8Array.of(10, 20, 30, 40, 0)],
  ['trailing nonzero', Uint8Array.of(10, 20, 30, 40, 255)],
  ['same length with a different byte', Uint8Array.of(10, 20, 30, 41)],
  ['subarray view respects its byte offset', Uint8Array.of(99, 10, 20, 30, 41, 88).subarray(1, 5)],
]) {
  test(`rejection frees exactly one WASM list: ${name}`, () => {
    const f = fixture();
    assert.throws(() => deserializeStrictProvenList(f.tfhe, input, 1024n), { code: 'NON_CANONICAL_PROOF' });
    assert.deepEqual(f.calls, { deserialize: 1, serialize: 1, free: 1 });
  });
}

test('a serialization failure releases the allocated list and preserves the original error', () => {
  const original = new Error('synthetic serializer failure');
  const f = fixture({ serializeError: original });
  assert.throws(() => deserializeStrictProvenList(f.tfhe, BYTES, 1024n), (e) => e === original);
  assert.equal(f.calls.free, 1);
});

test('cleanup failure cannot replace canonicality refusal', () => {
  const f = fixture({ freeError: new Error('synthetic free failure') });
  assert.throws(() => deserializeStrictProvenList(f.tfhe, Uint8Array.of(10, 20, 30, 41), 1024n), {
    code: 'NON_CANONICAL_PROOF',
  });
  assert.equal(f.calls.free, 1);
});

test('failed deserialization does not attempt to free an object that was never returned', () => {
  const original = new Error('synthetic decoder failure');
  const f = fixture({ deserializeError: original });
  assert.throws(() => deserializeStrictProvenList(f.tfhe, BYTES, 1024n), (e) => e === original);
  assert.deepEqual(f.calls, { deserialize: 1, serialize: 0, free: 0 });
});

test('empty and non-byte inputs are refused before reaching the SDK', () => {
  for (const input of [null, undefined, [], '0x1234', new ArrayBuffer(4), new Uint8Array()]) {
    const f = fixture();
    assert.throws(() => deserializeStrictProvenList(f.tfhe, input, 1024n), { code: 'NON_CANONICAL_PROOF' });
    assert.equal(f.calls.deserialize, 0);
  }
});

test('size and invalid limits are refused before SDK allocation; exact-size input remains valid', () => {
  for (const limit of [3n, 0n, -1n, 4, undefined, NaN, Infinity]) {
    const f = fixture();
    assert.throws(() => deserializeStrictProvenList(f.tfhe, BYTES, limit));
    assert.equal(f.calls.deserialize, 0);
  }
  const f = fixture();
  assert.equal(deserializeStrictProvenList(f.tfhe, BYTES, 4n), f.list);
  f.list.free();
});

test('bounded rejection stress releases every allocated list without freeing successful ownership', () => {
  const f = fixture();
  for (let i = 0; i < 2048; i++) {
    const input = Uint8Array.from(BYTES);
    input[i % input.length] ^= 1 + i % 255;
    assert.throws(() => deserializeStrictProvenList(f.tfhe, input, 1024n), { code: 'NON_CANONICAL_PROOF' });
  }
  assert.deepEqual(f.calls, { deserialize: 2048, serialize: 2048, free: 2048 });
});
