import { describe, expect, it } from 'vitest';
import { MAX_PAYMASTER_CONTEXT_LENGTH, MAX_PAYMASTER_URL_LENGTH, PayerSponsorError, parsePaymasterEndpoint } from './index.js';

describe('parsePaymasterEndpoint', () => {
  it.each([
    ['https://api.paymaster.example/v2/11155111/rpc?apikey=k', 'https://api.paymaster.example'],
    ['https://paymaster.example:8443/rpc', 'https://paymaster.example:8443'],
    ['http://localhost:4337/rpc', 'http://localhost:4337'],
    ['http://127.0.0.1:4337', 'http://127.0.0.1:4337'],
    ['http://[::1]:4337/', 'http://[::1]:4337'],
  ])('accepts %s', (url, origin) => {
    const ep = parsePaymasterEndpoint({ url });
    expect(ep.origin).toBe(origin);
    expect(ep.context).toEqual({});
    expect(Object.isFrozen(ep) && Object.isFrozen(ep.context)).toBe(true);
  });

  it.each([
    ['not a string', 42],
    ['empty', ''],
    ['surrounding space', ' https://paymaster.example'],
    ['relative', '/rpc'],
    ['plain http', 'http://paymaster.example/rpc'],
    ['javascript scheme', 'javascript:alert(1)'],
    ['credentials', 'https://user:pass@paymaster.example/rpc'],
    ['fragment', 'https://paymaster.example/rpc#x'],
    ['empty fragment', 'https://paymaster.example/rpc#'],
    ['too long', `https://paymaster.example/${'a'.repeat(MAX_PAYMASTER_URL_LENGTH)}`],
  ])('rejects %s', (_name, url) => {
    expect(() => parsePaymasterEndpoint({ url })).toThrow(PayerSponsorError);
  });

  it('never echoes the URL in errors', () => {
    try {
      parsePaymasterEndpoint({ url: 'http://paymaster.example/?apikey=SECRET-KEY' });
      expect.unreachable();
    } catch (e) {
      expect((e as Error).message).not.toContain('SECRET-KEY');
    }
  });

  it('keeps a small plain JSON context, deep-frozen and detached from the input', () => {
    const context = { policyId: 'p', nested: { list: [1, true, null, 'x'] } };
    const ep = parsePaymasterEndpoint({ url: 'https://paymaster.example', context });
    context.nested.list.push('later');
    expect(ep.context).toEqual({ policyId: 'p', nested: { list: [1, true, null, 'x'] } });
    expect(Object.isFrozen((ep.context['nested'] as { list: unknown[] }).list)).toBe(true);
    expect(parsePaymasterEndpoint({ url: 'https://paymaster.example', context: Object.assign(Object.create(null) as object, { a: 1 }) }).context).toEqual({ a: 1 });
  });

  let deep: unknown = 'leaf';
  for (let i = 0; i < 10; i++) deep = { d: deep };
  it.each([
    ['array', [1]],
    ['null', null],
    ['string', 'policy'],
    ['class instance', new Date(0)],
    ['bigint', { a: 1n }],
    ['function', { a: () => 1 }],
    ['undefined member', { a: undefined }],
    ['NaN', { a: Number.NaN }],
    ['too deep', deep],
    ['too large', { a: 'x'.repeat(MAX_PAYMASTER_CONTEXT_LENGTH) }],
  ])('rejects a %s context', (_name, context) => {
    expect(() => parsePaymasterEndpoint({ url: 'https://paymaster.example', context })).toThrow(PayerSponsorError);
  });
});
