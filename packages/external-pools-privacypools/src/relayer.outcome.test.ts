import { ExternalPoolError, json, stubTransport } from '@ghostpay/external-pools';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RelayOutcomeUnknownError, RelayerHttpError } from './errors.js';
import { RelayerClient, parseResult, type RelayRequestBody } from './relayer.js';

const A = '0x1111111111111111111111111111111111111111';
const URL_ = 'http://127.0.0.1:3000';
const HASH = `0x${'ab'.repeat(32)}` as const;
const BODY: RelayRequestBody = {
  chainId: 31337,
  scope: 7n,
  withdrawal: { processooor: A, data: '0x01' },
  proof: { pi_a: ['1'], pi_b: [['1']], pi_c: ['1'] },
  publicSignals: ['1'],
};

function client(handler: Parameters<typeof stubTransport>[0], extra: object = {}): RelayerClient {
  return new RelayerClient({ transport: stubTransport(handler).transport, baseUrl: URL_, allowed: [URL_], ...extra });
}
const answer = (status: number, body: unknown) => (): Response =>
  typeof body === 'string' ? new Response(body, { status }) : new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8' } });
const caught = async (p: Promise<unknown>): Promise<unknown> => p.then(() => undefined, (e: unknown) => e);

afterEach(() => vi.restoreAllMocks());

describe('/request outcome (D7): a relay that may have been sent is never reported as refused', () => {
  it('waits far longer for /request than for /details, because the relayer only answers after the receipt', async () => {
    const spy = vi.spyOn(AbortSignal, 'timeout');
    const c = client((call) => (call.url.includes('details') ? json({ feeBPS: '1', feeReceiverAddress: A }) : json({ success: true, txHash: HASH })));
    await c.details(31337, A);
    await c.request(BODY);
    expect(spy.mock.calls.map((x) => x[0])).toEqual([15_000, 240_000]);
  });

  it('a custom request timeout aborts and reports an unknown outcome', async () => {
    const hang = ((_u: unknown, init?: RequestInit) =>
      new Promise<Response>((_res, rej) => init?.signal?.addEventListener('abort', () => rej(new Error('aborted'))))) as typeof fetch;
    const c = new RelayerClient({ transport: { fetch: hang, now: () => 0 }, baseUrl: URL_, allowed: [URL_], requestTimeoutMs: 10 });
    const e = await caught(c.request(BODY));
    expect(e).toBeInstanceOf(RelayOutcomeUnknownError);
    expect(e).toMatchObject({ code: 'STATE_UNAVAILABLE', outcomeUnknown: true });
  });

  it('rejects a non-positive request timeout', () => {
    expect(() => client(() => json({}), { requestTimeoutMs: 0 })).toThrow(/requestTimeoutMs/);
  });

  it.each([
    ['network failure', () => { throw new TypeError('fetch failed'); }],
    ['HTTP 500', answer(500, { message: 'Internal Server Error', code: 'UNKNOWN' })],
    ['HTTP 502 from a proxy', answer(502, '<html>')],
    ['HTTP 408', answer(408, '')],
    ['HTTP 409', answer(409, '')],
    ['HTTP 503 without a relayer body', answer(503, '<html>')],
    ['HTTP 503 with RPC_UNAVAILABLE', answer(503, { message: 'rpc down', code: 'RPC_UNAVAILABLE' })],
    ['HTTP 503 with RELAYER_BUSY', answer(503, { message: 'busy', code: 'RELAYER_BUSY' })],
    ['HTTP 503 with unknown proxy code', answer(503, { error: { code: 'UPSTREAM_ERROR' } })],
    ['not JSON', answer(200, '<html>')],
    ['unknown field', answer(200, { success: true, surprise: 1 })],
    ['oversized body', answer(200, 'x'.repeat(70_000))],
    ['success without a hash', answer(200, { success: true })],
  ] as const)('%s: outcome unknown', async (_n, h) => {
    await expect(client(h).request(BODY)).rejects.toBeInstanceOf(RelayOutcomeUnknownError);
  });

  it.each([
    ['BlockchainError::TRANSACTION_PENDING(Transaction was sent but not confirmed in time, {"hash":"' + HASH + '"})', HASH],
    ['BlockchainError::RELAYER_BUSY(Relayer is busy, retry in a few seconds, )', undefined],
    ['BlockchainError::RPC_UNAVAILABLE(Chain RPC is unavailable, retry later, )', undefined],
    ['BlockchainError::TRANSACTION_ERROR(Transaction failed, x)', undefined],
    ['WithdrawalValidationError::REQUEST_IN_FLIGHT(A relay for this note is already being processed, x)', undefined],
    ['some free text', undefined],
  ])('success:false "%s" leaves the outcome unknown', async (error, txHash) => {
    const e = await caught(client(answer(200, { success: false, error })).request(BODY));
    expect(e).toBeInstanceOf(RelayOutcomeUnknownError);
    expect((e as RelayOutcomeUnknownError).txHash).toBe(txHash);
    expect((e as Error).message).not.toContain('some free text');
  });

  it.each(['FEE_TOO_LOW', 'CONTEXT_MISMATCH', 'RELAYER_COMMITMENT_REJECTED', 'INVALID_PROOF', 'TRANSACTION_REVERTED', 'RELAYER_OUT_OF_FUNDS'])(
    'success:false with %s means no withdrawal happened and is returned as a result',
    async (code) => {
      const r = await client(answer(200, { success: false, error: `WithdrawalValidationError::${code}(nope, x)` })).request(BODY);
      expect(r).toMatchObject({ success: false });
    },
  );

  it.each([
    [400, { message: 'too small', code: 'FEE_TOO_HIGH', details: { suggestedMinAmount: '30696' } }, 'FEE_TOO_HIGH', 30696n],
    [400, { error: { name: 'RelayerError', message: 'Asset is not supported', code: 'ASSET_NOT_SUPPORTED' } }, 'ASSET_NOT_SUPPORTED', undefined],
    [429, { message: 'slow down', code: 'RATE_LIMITED' }, 'RATE_LIMITED', undefined],
    [503, { message: 'out of funds', code: 'RELAYER_OUT_OF_FUNDS', details: {} }, 'RELAYER_OUT_OF_FUNDS', undefined],
    [400, '<html>', undefined, undefined],
    [422, { code: 'lower case is not a code', details: { suggestedMinAmount: '-1' } }, undefined, undefined],
  ] as const)('HTTP %s is a refusal that carries the relayer code and minimum', async (status, body, relayerCode, min) => {
    const e = await caught(client(answer(status, body)).request(BODY));
    expect(e).toBeInstanceOf(RelayerHttpError);
    expect(e).not.toBeInstanceOf(RelayOutcomeUnknownError);
    expect(e).toMatchObject({ code: 'RELAYER_REJECTED', status, relayerCode, suggestedMinAmount: min });
    expect((e as Error).message).not.toContain('too small');
  });

  it('details and quote errors carry the same fields and stay ExternalPoolError', async () => {
    const c = client(answer(400, { message: 'm', code: 'FEE_TOO_HIGH', details: { suggestedMinAmount: '5' } }));
    for (const p of [c.details(31337, A), c.quote(31337, 1n, A, A)]) {
      const e = await caught(p);
      expect(e).toBeInstanceOf(ExternalPoolError);
      expect(e).toMatchObject({ status: 400, relayerCode: 'FEE_TOO_HIGH', suggestedMinAmount: 5n });
    }
  });

  it('accepts the upstream swapError key', () => {
    expect(parseResult({ success: true, txHash: HASH, swapError: 'no pool' })).toMatchObject({ success: true, swapError: 'no pool' });
    expect(() => parseResult({ success: true, swapError: 5 })).toThrow(/swapError/);
  });
});
