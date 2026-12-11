import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { classifySubmissionOutcome } from './outcome';

const encode = (text: string) => new TextEncoder().encode(text);
const hash = `0x${'ab'.repeat(32)}`;
const result = JSON.stringify({ jsonrpc: '2.0', id: 7, result: hash });
const classify = (text: string) => classifySubmissionOutcome(7, hash, encode(text));

describe('P10 provider acknowledgements after a submission attempt', () => {
  it('acknowledges only the matching request and local transaction hash, in any field order', () => {
    expect(classify(`{ "result": "0x${'AB'.repeat(32)}", "id": 7, "jsonrpc": "2.0" }\r\n`)).toBe('acknowledged');
    expect(classifySubmissionOutcome(0, hash, encode(result.replace('"id":7', '"id":0')))).toBe('acknowledged');
    expect(classifySubmissionOutcome(8, hash, encode(result))).toBe('unknown');
    expect(classifySubmissionOutcome(7, `0x${'01'.repeat(32)}`, encode(result))).toBe('unknown');
  });

  it.each(['cancelled', 'unavailable', 'timeout'] as const)('keeps an attempted submission unknown after %s', (event) => {
    expect(classifySubmissionOutcome(7, hash, event)).toBe('unknown');
  });

  it('rejects error responses, batches, duplicates, extensions and incompatible envelopes', () => {
    for (const text of [
      '', 'null', '[]', `[${result}]`, result + result, '{"jsonrpc":"2.0","id":7,"error":{"code":-1}}',
      result.replace('2.0', '1.0'), result.replace('"result"', '"hash"'), result.replace('"id":7,', ''),
      result.replace('"id":7', '"id":"7"'), result.replace('"id":7', '"id":7.0000000000000001'),
      result.replace('"id":7', '"id":7e0'), result.replace('"id":7', '"id":8,"\\u0069d":7'),
      result.replace('"result":', '"result":null,"result":'), result.replace('"result":', '"error":null,"result":'),
      result.replace('"result":', '"final":true,"result":'), result.replace('"result":', '"__proto__":{},"result":'),
      result.replace(hash, hash.slice(0, -1)), result.replace(hash, hash + '0'), result.replace('0xab', '0xzz'),
      '\uFEFF' + result,
    ]) expect(classify(text), text).toBe('unknown');
  });

  it('rejects malformed local expectations even when the response repeats them', () => {
    for (const id of [NaN, Infinity, -1, -0, 7.5, Number.MAX_SAFE_INTEGER + 1]) {
      expect(classifySubmissionOutcome(id, hash, encode(JSON.stringify({ jsonrpc: '2.0', id, result: hash })))).toBe('unknown');
    }
    for (const expected of ['', '0xabc', hash + '\n', hash.slice(2), '0X' + hash.slice(2), 'g'.repeat(66)]) {
      expect(classifySubmissionOutcome(7, expected, encode(JSON.stringify({ jsonrpc: '2.0', id: 7, result: expected })))).toBe('unknown');
    }
  });

  it('bounds the supplied byte view before decoding, including at the exact cap', () => {
    const atLimit = encode(result.padEnd(64 * 1024, ' '));
    const oversized = new Uint8Array(atLimit.length + 1).fill(0x20);
    oversized.set(atLimit, 1);
    expect(classifySubmissionOutcome(7, hash, oversized)).toBe('unknown');
    expect(classifySubmissionOutcome(7, hash, oversized.subarray(1))).toBe('acknowledged');
    expect(classifySubmissionOutcome(7, hash, Uint8Array.from([...encode(result), 0xc0, 0x80]))).toBe('unknown');
  });

  it('binds every seeded response to one ID and one 32-byte value', () => {
    fc.assert(fc.property(fc.nat(), fc.uint8Array({ minLength: 32, maxLength: 32 }), (id, data) => {
      const expected = '0x' + Array.from(data, b => b.toString(16).padStart(2, '0')).join('');
      const response = encode(JSON.stringify({ jsonrpc: '2.0', id, result: expected }));
      const changed = expected.slice(0, -1) + (expected.endsWith('f') ? '0' : 'f');
      expect(classifySubmissionOutcome(id, expected, response)).toBe('acknowledged');
      expect(classifySubmissionOutcome(id + 1, expected, response)).toBe('unknown');
      expect(classifySubmissionOutcome(id, changed, response)).toBe('unknown');
    }), { seed: 101204, numRuns: 512 });
  });
});
