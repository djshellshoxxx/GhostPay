// W4 / B4.3: what the person is told when the RPC cannot be reached the way Tor makes it unreachable.
// Node only: NOT Tor Browser evidence.
import { ChainAdapterError, type RpcFailureInfo, type RpcFailureKind } from '@ghostpay/chain-adapters';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { captureUserMessage, userMessage } from '../errors';
import { SOURCE_TRANSLATOR } from '../../i18n/source';
import { classifyNetworkFailure, networkFailureDetail, networkFailureMessage, rpcUrlNotice, type NetworkFailure } from './networkFailure';

const t = SOURCE_TRANSLATOR.t;
const URL_WITH_KEY = 'https://rpc.example.org/v2/SECRET-ACCESS-KEY-123';

function failing(kind: RpcFailureKind, extra: Partial<RpcFailureInfo> = {}): ChainAdapterError {
  return new ChainAdapterError('RPC_FAILURE', `${kind} at ${URL_WITH_KEY}`, { failure: { kind, attempts: 1, outcomeUnknown: false, ...extra } });
}

const render = (f: NetworkFailure): string => t(networkFailureMessage(f).key, networkFailureMessage(f).values as never);

describe('classifyNetworkFailure', () => {
  it.each([
    ['timeout', 'timeout'],
    ['network', 'unreachable'],
    ['rate-limited', 'rate-limited'],
    ['http', 'http'],
    ['invalid-response', 'unusable'],
    ['cancelled', 'cancelled'],
  ] as const)('maps the client failure %s to %s', (clientKind, kind) => {
    expect(classifyNetworkFailure(failing(clientKind))?.kind).toBe(kind);
  });

  it('leaves a JSON-RPC error alone: the node answered, so the existing copy stays', () => {
    expect(classifyNetworkFailure(failing('rpc-error'))).toBeUndefined();
  });

  it('ignores errors without failure facts and values that are not errors', () => {
    expect(classifyNetworkFailure(new ChainAdapterError('CHAIN_MISMATCH', 'wrong chain'))).toBeUndefined();
    expect(classifyNetworkFailure(new Error('timeout'))).toBeUndefined();
    for (const v of [undefined, null, 0, 'timeout', {}, { failure: { kind: 'timeout' } }]) expect(classifyNetworkFailure(v)).toBeUndefined();
  });

  it('carries the HTTP status and a whole-second wait only when they are sane numbers', () => {
    expect(classifyNetworkFailure(failing('http', { httpStatus: 502 }))).toMatchObject({ kind: 'http', httpStatus: 502 });
    expect(classifyNetworkFailure(failing('rate-limited', { httpStatus: 429, retryAfterMs: 1500 }))).toMatchObject({ retryAfterSec: 2 });
    const hostile = classifyNetworkFailure(failing('http', { httpStatus: 99999, retryAfterMs: Number.NaN }));
    expect(hostile?.httpStatus).toBeUndefined();
    expect(hostile?.retryAfterSec).toBeUndefined();
    expect(classifyNetworkFailure(failing('rate-limited', { retryAfterMs: -5 }))?.retryAfterSec).toBeUndefined();
    expect(classifyNetworkFailure(failing('rate-limited', { retryAfterMs: Number.POSITIVE_INFINITY }))?.retryAfterSec).toBeUndefined();
  });

  it('keeps the unknown-outcome flag of a submission', () => {
    expect(classifyNetworkFailure(failing('network', { outcomeUnknown: true }))?.outcomeUnknown).toBe(true);
    expect(classifyNetworkFailure(failing('timeout'))?.outcomeUnknown).toBe(false);
  });

  it('survives a failure object whose fields throw or have the wrong type', () => {
    const e = failing('timeout');
    Object.defineProperty(e, 'failure', { get() { throw new Error('boom'); } });
    expect(classifyNetworkFailure(e)).toBeUndefined();
    const odd = failing('timeout');
    Object.defineProperty(odd, 'failure', { value: { kind: 7, attempts: 'x', outcomeUnknown: 'yes' } });
    expect(classifyNetworkFailure(odd)).toBeUndefined();
  });
});

describe('failure copy', () => {
  const kinds = ['timeout', 'unreachable', 'rate-limited', 'http', 'unusable', 'cancelled'] as const;

  it.each(kinds)('says something specific for %s, and never the safety-check text', (kind) => {
    const text = render({ kind, outcomeUnknown: false, ...(kind === 'http' ? { httpStatus: 502 } : {}) });
    expect(text.length).toBeGreaterThan(10);
    expect(text).not.toMatch(/safety check/i);
  });

  it('gives each kind its own wording', () => {
    const texts = kinds.map((kind) => render({ kind, outcomeUnknown: false, httpStatus: 502 }));
    expect(new Set(texts).size).toBe(kinds.length);
  });

  it('shows the wait the provider asked for, in seconds and then minutes', () => {
    expect(render({ kind: 'rate-limited', outcomeUnknown: false, retryAfterSec: 1 })).toContain('1 second');
    expect(render({ kind: 'rate-limited', outcomeUnknown: false, retryAfterSec: 45 })).toContain('45 seconds');
    expect(render({ kind: 'rate-limited', outcomeUnknown: false, retryAfterSec: 600 })).toContain('10 minutes');
    expect(render({ kind: 'rate-limited', outcomeUnknown: false })).toMatch(/limiting requests/);
  });

  it('names the HTTP status without anything else from the response', () => {
    expect(render({ kind: 'http', outcomeUnknown: false, httpStatus: 503 })).toContain('503');
  });

  it('is honest that a browser cannot tell DNS, refused, proxy and blocked requests apart', () => {
    expect(render({ kind: 'unreachable', outcomeUnknown: false })).toMatch(/cannot tell/i);
  });

  it('never invites a second send when a submission may have gone through', () => {
    for (const kind of kinds) {
      const text = render({ kind, outcomeUnknown: true });
      expect(text, kind).toMatch(/may already have been sent/i);
      expect(text, kind).toMatch(/do not send it again/i);
      expect(text, kind).not.toMatch(/try again/i);
    }
  });

  it('offers a clause for the post-broadcast sentence for the kinds that need one', () => {
    for (const kind of ['timeout', 'unreachable', 'rate-limited', 'http', 'unusable'] as const) {
      const d = networkFailureDetail({ kind, outcomeUnknown: false });
      expect(d, kind).toBeDefined();
      expect(t(d?.key ?? 'error.unknown'), kind).toMatch(/^the RPC .+\.$/);
    }
    expect(networkFailureDetail({ kind: 'cancelled', outcomeUnknown: false })).toBeUndefined();
  });

  it('never carries a URL, a key, an error message or a code, whatever the failure was', () => {
    fc.assert(fc.property(
      fc.constantFrom<RpcFailureKind>('timeout', 'network', 'cancelled', 'rate-limited', 'http', 'invalid-response'),
      fc.option(fc.integer({ min: 100, max: 599 }), { nil: undefined }),
      fc.option(fc.integer({ min: 0, max: 100_000_000 }), { nil: undefined }),
      fc.boolean(),
      (kind, httpStatus, retryAfterMs, outcomeUnknown) => {
        const e = failing(kind, {
          outcomeUnknown,
          ...(httpStatus === undefined ? {} : { httpStatus }),
          ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
        });
        const text = userMessage(e, t);
        expect(text).not.toContain('SECRET');
        expect(text).not.toContain('rpc.example.org');
        expect(text).not.toContain('RPC_FAILURE');
      },
    ), { numRuns: 200 });
  });
});

describe('captureUserMessage', () => {
  it('replaces the misleading safety-check text for transport failures', () => {
    for (const kind of ['timeout', 'network', 'rate-limited', 'http', 'invalid-response', 'cancelled'] as const) {
      expect(captureUserMessage(failing(kind)), kind).not.toEqual({ key: 'error.chain', values: { code: 'RPC_FAILURE' } });
    }
  });

  it('keeps the existing text for everything else', () => {
    expect(captureUserMessage(new ChainAdapterError('CHAIN_MISMATCH', 'x'))).toEqual({ key: 'error.chain', values: { code: 'CHAIN_MISMATCH' } });
    expect(captureUserMessage(failing('rpc-error'))).toEqual({ key: 'error.chain', values: { code: 'RPC_FAILURE' } });
    expect(captureUserMessage(new ChainAdapterError('RPC_FAILURE', 'x'))).toEqual({ key: 'error.chain', values: { code: 'RPC_FAILURE' } });
  });
});

describe('rpcUrlNotice', () => {
  it('explains that wss is accepted in the field but cannot be used', () => {
    for (const raw of ['wss://rpc.example.org/ws', '  WSS://rpc.example.org  ', 'wss://rpc.example.org/v2/key']) {
      const notice = rpcUrlNotice(raw);
      expect(notice?.key, raw).toBe('torNetwork.rpc.wssUnusable');
      expect(t(notice?.key ?? 'error.unknown')).toMatch(/https:\/\//);
    }
  });

  it('says nothing for usable, empty or unusable-for-other-reasons input', () => {
    for (const raw of ['', '   ', 'https://rpc.example.org', 'http://localhost:8545', 'ws://localhost:8546', 'not a url', 'wss', 'javascript:alert(1)']) {
      expect(rpcUrlNotice(raw), raw).toBeUndefined();
    }
  });

  it('never echoes the URL', () => {
    const notice = rpcUrlNotice('wss://rpc.example.org/v2/SECRET-ACCESS-KEY-123');
    expect(JSON.stringify(notice)).not.toContain('SECRET');
    expect(JSON.stringify(notice)).not.toContain('rpc.example.org');
  });
});
