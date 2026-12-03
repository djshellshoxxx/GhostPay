import { describe, expect, it } from 'vitest';
import { canonicalize } from '@ghostpay/invoice-schema';
import { parseEnvelope, serializeEnvelope } from './envelope.js';
import { keyPossessionStatement } from './statements/keyPossession.js';
import type { StatementId, StatementModule } from './types.js';

const mods = new Map<StatementId, StatementModule>([[keyPossessionStatement.id, keyPossessionStatement]]);
const id = 'ghostpay.sd.key-possession' as const;
const env = (o: Record<string, unknown> = {}): string =>
  canonicalize({ schema: 'ghostpay.sd.envelope/v1', statement: id, version: 1, method: 'signature', body: {}, ...o });

describe('parseEnvelope', () => {
  it('accepts a well-formed envelope and round-trips serialize', () => {
    const t = serializeEnvelope(id, 1, 'signature', { a: 1 });
    const r = parseEnvelope(t, mods);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.env).toEqual({ statement: id, version: 1, method: 'signature', body: { a: 1 } });
  });
  it.each([
    [undefined, 'MALFORMED'],
    [42, 'MALFORMED'],
    [{}, 'MALFORMED'],
    ['{not json', 'MALFORMED'],
    ['', 'MALFORMED'],
    ['[]', 'ENVELOPE_SCHEMA'],
    [env({ schema: 'x' }), 'ENVELOPE_SCHEMA'],
    [env({ extra: 1 }), 'ENVELOPE_SCHEMA'],
    [env({ statement: 5 }), 'ENVELOPE_SCHEMA'],
    [canonicalize({ schema: 'ghostpay.sd.envelope/v1', statement: id, version: 1, method: 'signature' }), 'ENVELOPE_SCHEMA'],
  ] as const)('invalid %#', (input, reason) => {
    expect(parseEnvelope(input, mods)).toEqual({ ok: false, status: 'invalid', reason });
  });
  it('rejects oversize before parsing', () => {
    expect(parseEnvelope('x'.repeat(65_537), mods)).toEqual({ ok: false, status: 'invalid', reason: 'TOO_LARGE' });
  });
  it('rejects text above the module cap', () => {
    const t = env({ body: { pad: 'a'.repeat(9000) } });
    expect(parseEnvelope(t, mods)).toEqual({ ok: false, status: 'invalid', reason: 'TOO_LARGE' });
  });
  it('unsupported statement/version/method', () => {
    expect(parseEnvelope(env({ statement: 'ghostpay.sd.nope' }), mods)).toEqual({ ok: false, status: 'unsupported', reason: 'UNKNOWN_STATEMENT' });
    expect(parseEnvelope(env({ statement: '__proto__' }), mods)).toEqual({ ok: false, status: 'unsupported', reason: 'UNKNOWN_STATEMENT' });
    expect(parseEnvelope(env({ version: 2 }), mods)).toEqual({ ok: false, status: 'unsupported', reason: 'UNSUPPORTED_VERSION' });
    expect(parseEnvelope(env({ version: '1' }), mods)).toEqual({ ok: false, status: 'unsupported', reason: 'UNSUPPORTED_VERSION' });
    expect(parseEnvelope(env({ method: 'sigma-dleq+signature' }), mods)).toEqual({ ok: false, status: 'unsupported', reason: 'METHOD_MISMATCH' });
  });
  it('rejects prototype-poisoning keys', () => {
    const t = '{"schema":"ghostpay.sd.envelope/v1","statement":"ghostpay.sd.key-possession","version":1,"method":"signature","body":{},"__proto__":{"x":1}}';
    const r = parseEnvelope(t, mods);
    expect(r.ok).toBe(false);
    const t2 = '{"__proto__":{"statement":"ghostpay.sd.key-possession"},"schema":"ghostpay.sd.envelope/v1","statement":"ghostpay.sd.key-possession","version":1,"method":"signature","body":{}}';
    expect(parseEnvelope(t2, mods).ok).toBe(false);
  });
});

describe('R7 canonical text', () => {
  const good = serializeEnvelope(id, 1, 'signature', { a: 1 });
  it('canonical accepted', () => expect(parseEnvelope(good, mods).ok).toBe(true));
  it.each([
    ['trailing space', good + ' '],
    ['leading newline', '\n' + good],
    ['escaped key facts', good.replace('"body"', '"\\u0062ody"')],
    [
      'reordered keys',
      '{"statement":"ghostpay.sd.key-possession","schema":"ghostpay.sd.envelope/v1","version":1,"method":"signature","body":{"a":1}}',
    ],
    ['inner whitespace', good.replace('"body":', '"body": ')],
  ])('%s -> NON_CANONICAL', (_n, t) => {
    expect(parseEnvelope(t, mods)).toEqual({ ok: false, status: 'invalid', reason: 'NON_CANONICAL' });
  });
});
