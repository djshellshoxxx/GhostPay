import { describe, expect, it } from 'vitest';
import { parseStrictReceiptJson } from './strictJson.js';

const bad = (t: string): void => {
  expect(() => parseStrictReceiptJson(t), t).toThrow();
};

describe('parseStrictReceiptJson (GP-C10)', () => {
  it('parses valid JSON like JSON.parse', () => {
    const t = '{"a":[1,-2.5e3,true,false,null,"x\\n\\t\\r\\b\\f\\/\\\\\\"\\u00e9\\ud83d\\ude00"],"b":{}, "c":[]}';
    expect(JSON.parse(JSON.stringify(parseStrictReceiptJson(` ${t}\n`)))).toEqual(JSON.parse(t));
  });

  it('keeps __proto__ as an own key without mutating prototypes', () => {
    const v = parseStrictReceiptJson('{"__proto__":{"x":1}}') as Record<string, unknown>;
    expect(Object.hasOwn(v, '__proto__')).toBe(true);
    expect(({} as Record<string, unknown>)['x']).toBeUndefined();
  });

  it('rejects malformed, duplicate, ill-formed and hostile inputs', () => {
    for (const t of [
      '',
      '{"a":1,"a":2}',
      '{"a":1} x',
      '{"a":1,}',
      '{a:1}',
      '{"a" 1}',
      '{"a":1 "b":2}',
      '[1 2]',
      '[1,',
      'tru',
      'nul',
      '01',
      '1e999',
      '-',
      '"abc',
      '"\u0001"',
      '"\\x"',
      '"\\u12"',
      '"\\ud800"',
      '"\\ud800\\u0041"',
      '"\\ud800\\uzzzz"',
      '"\\udc00"',
      '"\ud800"',
      `${'['.repeat(40)}${']'.repeat(40)}`,
    ])
      bad(t);
  });
});
