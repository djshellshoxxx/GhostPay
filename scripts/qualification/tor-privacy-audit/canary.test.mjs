// Unit and property tests for canary generation and encoding-aware matching. Synthetic values only.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import fc from 'fast-check';
import { bytesOf, findCanaries, makeCanaries, needlesFor, entropyBitsPerByte, classifyBytes, flattenValue, scrubCanaries } from './lib/canary.mjs';

test('makeCanaries returns distinct, well-formed, per-run values', () => {
  const a = makeCanaries();
  const b = makeCanaries();
  assert.match(a.spendKey, /^[0-9a-f]{64}$/);
  assert.match(a.viewKey, /^[0-9a-f]{64}$/);
  assert.match(a.signKey, /^[0-9a-f]{64}$/);
  assert.notEqual(a.spendKey, a.viewKey);
  assert.notEqual(a.spendKey, b.spendKey);
  for (const [k, v] of Object.entries(a)) assert.ok(v.length >= 16, `${k} is long enough to avoid accidental matches`);
  assert.equal(new Set(Object.values(a)).size, Object.keys(a).length);
});

test('finds a canary in each common encoding and in binary containers', () => {
  const c = { pass: 'GPAUDIT-pass-0123456789abcdef', key: 'ab12'.repeat(16) };
  const cases = [
    ['raw', `x${c.pass}y`, 'pass'],
    ['url-encoded', encodeURIComponent(`a b ${c.pass}`), 'pass'],
    ['json-escaped', JSON.stringify({ v: c.pass }), 'pass'],
    ['base64', Buffer.from(c.pass).toString('base64'), 'pass'],
    ['base64url', Buffer.from(c.pass).toString('base64url'), 'pass'],
    ['hex of text', Buffer.from(c.pass).toString('hex'), 'pass'],
    ['upper-case hex key', c.key.toUpperCase(), 'key'],
    ['0x-prefixed key', `0x${c.key}`, 'key'],
    ['key as base64 of its bytes', Buffer.from(c.key, 'hex').toString('base64'), 'key'],
    ['key as base64url of its bytes', Buffer.from(c.key, 'hex').toString('base64url'), 'key'],
    ['text embedded at base64 offset 1', Buffer.from(`Q${c.pass}`).toString('base64'), 'pass'],
    ['text embedded at base64 offset 2', Buffer.from(`QQ${c.pass}`).toString('base64'), 'pass'],
  ];
  for (const [name, haystack, want] of cases) assert.deepEqual(findCanaries(haystack, c), [want], name);
  assert.deepEqual(findCanaries(Buffer.from(c.pass, 'utf8'), c), ['pass']);
  assert.deepEqual(findCanaries(Buffer.from(c.key, 'hex'), c), ['key'], 'raw key bytes in a binary container');
  assert.deepEqual(findCanaries('nothing to see', c), []);
});

test('needlesFor never yields a needle shorter than 8 bytes', () => {
  for (const n of needlesFor('k', 'ab'.repeat(32))) assert.ok(n.length >= 8);
  assert.deepEqual(needlesFor('short', 'abc'), []);
});

test('property: any canary embedded in random surroundings is found under every encoding', () => {
  const c = makeCanaries();
  fc.assert(fc.property(fc.string({ maxLength: 40 }), fc.string({ maxLength: 40 }), fc.constantFrom(...Object.keys(c)), (pre, post, name) => {
    const v = c[name];
    const forms = [v, encodeURIComponent(v), JSON.stringify(v).slice(1, -1), Buffer.from(v).toString('base64'), Buffer.from(v).toString('base64url')];
    return forms.every((f) => findCanaries(`${pre}${f}${post}`, c).includes(name));
  }), { numRuns: 200, seed: 20261216 });
});

test('property: random text without a canary never matches', () => {
  const c = makeCanaries();
  fc.assert(fc.property(fc.string({ maxLength: 200 }), (s) => findCanaries(s, c).length === 0), { numRuns: 200, seed: 7 });
});

test('bytesOf, entropy and classification', () => {
  assert.equal(bytesOf('é').length, 2);
  assert.ok(entropyBitsPerByte(Buffer.alloc(64)) < 0.1);
  const random = Buffer.from(Array.from({ length: 256 }, (_, i) => i));
  assert.ok(entropyBitsPerByte(random) > 7.9);
  assert.equal(classifyBytes(Buffer.from('{"a":1,"b":[2]}')).kind, 'json');
  assert.deepEqual(classifyBytes(Buffer.from('{"a":1,"b":[2]}')).jsonKeys, ['a', 'b']);
  assert.equal(classifyBytes(Buffer.from('https://example.invalid/x')).kind, 'url');
  assert.equal(classifyBytes(Buffer.from(random)).kind, 'ciphertext-like');
  assert.equal(classifyBytes(Buffer.from(random.toString('base64'))).kind, 'ciphertext-like');
  assert.equal(classifyBytes(Buffer.from('hello world, plain text')).kind, 'text');
});

test('scrubCanaries removes every printable encoding and findCanaries then finds nothing', () => {
  const c = makeCanaries();
  const text = JSON.stringify({ a: c.spendKey, b: c.spendKey.toUpperCase(), c: encodeURIComponent(c.memo), d: Buffer.from(c.keystorePass).toString('base64'), e: `0x${c.viewKey}`, f: c.rpcKey });
  assert.ok(findCanaries(text, c).length >= 5);
  const scrubbed = scrubCanaries(text, c);
  assert.deepEqual(findCanaries(scrubbed, c), []);
  assert.match(scrubbed, /\[canary:spendKey\]/);
});

test('flattenValue reaches strings, nested keys and base64 typed arrays', () => {
  const c = makeCanaries();
  const v = { a: [{ b: c.memo }], z: { __b64: Buffer.from(c.viewKey, 'hex').toString('base64') }, n: 5 };
  assert.deepEqual(findCanaries(flattenValue(v), c), ['memo', 'viewKey']);
  assert.equal(flattenValue(null).length, 0);
});
