import { stubTransport, json } from '@ghostpay/external-pools';
import { describe, expect, it } from 'vitest';
import { RelayerClient, parseDetails, parseQuote, parseResult } from './relayer.js';

const A = '0x1111111111111111111111111111111111111111';
const fc = { expiration: 5, withdrawalData: '0x00', asset: A, signedRelayerCommitment: '0x11', extraGas: false, amount: '10' };
const c = (f: () => unknown): string => {
  try {
    f();
  } catch (e) {
    return (e as { code: string }).code;
  }
  return 'none';
};

describe('strict relayer parsers (EP-PP-8)', () => {
  it('parses details with optional fields, numbers and null gas price', () => {
    expect(parseDetails({ feeBPS: 50, feeReceiverAddress: A })).toEqual({ feeBPS: 50n, feeReceiverAddress: A });
    const d = parseDetails({ feeBPS: '50', feeReceiverAddress: A, chainId: 1, assetAddress: A, minWithdrawAmount: '7', maxGasPrice: null });
    expect(d).toMatchObject({ chainId: 1, minWithdrawAmount: 7n, maxGasPrice: null });
    expect(parseDetails({ feeBPS: '50', feeReceiverAddress: A, maxGasPrice: '9' }).maxGasPrice).toBe(9n);
  });
  it.each([
    ['not object', 5],
    ['array', []],
    ['unknown field', { feeBPS: '1', feeReceiverAddress: A, x: 1 }],
    ['negative', { feeBPS: -1, feeReceiverAddress: A }],
    ['float', { feeBPS: 1.5, feeReceiverAddress: A }],
    ['non-digit', { feeBPS: '1e3', feeReceiverAddress: A }],
    ['bad address', { feeBPS: '1', feeReceiverAddress: '0x12' }],
    ['non-string address', { feeBPS: '1', feeReceiverAddress: 5 }],
    ['bad chain', { feeBPS: '1', feeReceiverAddress: A, chainId: '1' }],
  ])('details drift: %s', (_n, raw) => expect(c(() => parseDetails(raw))).toBe('RELAYER_SCHEMA_DRIFT'));

  it('parses quotes with and without a commitment', () => {
    const q = parseQuote({ baseFeeBPS: '1', feeBPS: '2', gasPrice: '3', detail: { a: {} } });
    expect(q).toEqual({ baseFeeBPS: 1n, feeBPS: 2n, gasPrice: 3n });
    expect(parseQuote({ baseFeeBPS: '1', feeBPS: '2', gasPrice: '3', feeCommitment: fc }).feeCommitment?.amount).toBe(10n);
  });
  it.each([
    ['unknown field', { baseFeeBPS: '1', feeBPS: '2', gasPrice: '3', x: 1 }],
    ['detail not object', { baseFeeBPS: '1', feeBPS: '2', gasPrice: '3', detail: 5 }],
    ['commitment unknown field', { baseFeeBPS: '1', feeBPS: '2', gasPrice: '3', feeCommitment: { ...fc, y: 1 } }],
    ['commitment expiration', { baseFeeBPS: '1', feeBPS: '2', gasPrice: '3', feeCommitment: { ...fc, expiration: -1 } }],
    ['commitment expiration past the last date', { baseFeeBPS: '1', feeBPS: '2', gasPrice: '3', feeCommitment: { ...fc, expiration: 8_640_000_000_000_001 } }],
    ['commitment extraGas', { baseFeeBPS: '1', feeBPS: '2', gasPrice: '3', feeCommitment: { ...fc, extraGas: 'no' } }],
    ['commitment hex', { baseFeeBPS: '1', feeBPS: '2', gasPrice: '3', feeCommitment: { ...fc, withdrawalData: 'zz' } }],
    ['missing fee', { baseFeeBPS: '1', gasPrice: '3' }],
  ])('quote drift: %s', (_n, raw) => expect(c(() => parseQuote(raw))).toBe('RELAYER_SCHEMA_DRIFT'));

  it('accepts no expiry that a screen could not show as a date', () => {
    const q = parseQuote({ baseFeeBPS: '1', feeBPS: '2', gasPrice: '3', feeCommitment: { ...fc, expiration: 8_640_000_000_000_000 } });
    expect(new Date(q.feeCommitment!.expiration).toISOString()).toBe('+275760-09-13T00:00:00.000Z');
  });

  it('parses results', () => {
    const h = `0x${'ab'.repeat(32)}`;
    expect(parseResult({ success: true, timestamp: 1, requestId: 'x', txHash: h, txSwap: '0x01', error: 'e'.repeat(500) })).toMatchObject({ success: true, txHash: h });
    expect(parseResult({ success: true }).error).toBeUndefined();
    expect(parseResult({ success: false, error: 'e'.repeat(500) }).error).toHaveLength(200);
  });
  it.each([
    ['success type', { success: 'y' }],
    ['unknown', { success: true, z: 1 }],
    ['timestamp', { success: true, timestamp: 'x' }],
    ['requestId type', { success: true, requestId: 5 }],
    ['requestId long', { success: true, requestId: 'x'.repeat(101) }],
    ['txHash short', { success: true, txHash: '0x12' }],
    ['txHash type', { success: true, txHash: 5 }],
    ['error type', { success: true, error: 5 }],
  ])('result drift: %s', (_n, raw) => expect(c(() => parseResult(raw))).toBe('RELAYER_SCHEMA_DRIFT'));
});

describe('RelayerClient', () => {
  const mk = (baseUrl: string, allowed: string[], extra: object = {}, handler: Parameters<typeof stubTransport>[0] = () => json({})) => {
    const st = stubTransport(handler);
    return { st, client: new RelayerClient({ transport: st.transport, baseUrl, allowed, ...extra }) };
  };
  it('only accepts manifest hosts unless the developer flag is set', () => {
    expect(() => mk('https://a.example', ['https://b.example'])).toThrow(/not in the pinned manifest/);
    expect(() => mk('https://a.example', ['https://a.example/'])).not.toThrow();
    expect(() => mk('https://a.example', [], { allowCustomRelayer: true })).not.toThrow();
    expect(() => mk('nope', ['nope'])).toThrow(/not a URL/);
    expect(() => mk('https://u:p@a.example', ['https://u:p@a.example'])).toThrow(/credentials/);
    expect(() => mk('https://a.example/?q=1', ['https://a.example/?q=1'])).toThrow(/credentials, query/);
  });
  it('sends the documented bodies and uses only the injected fetch', async () => {
    const { st, client } = mk('https://a.example/api/', ['https://a.example/api'], { timeoutMs: 1000 }, (call) => {
      if (call.url.includes('details')) return json({ feeBPS: '1', feeReceiverAddress: A });
      if (call.url.includes('quote')) return json({ baseFeeBPS: '1', feeBPS: '2', gasPrice: '3' });
      return json({ success: true, txHash: `0x${'cd'.repeat(32)}` });
    });
    await client.details(31337, A);
    await client.quote(31337, 10n, A, A);
    await client.request({ chainId: 31337, scope: 7n, withdrawal: { processooor: A, data: '0x01' }, proof: { pi_a: ['1'], pi_b: [['1']], pi_c: ['1'] }, publicSignals: ['1'], feeCommitment: { expiration: 1, withdrawalData: '0x01', asset: A, signedRelayerCommitment: '0x02', extraGas: false, amount: 10n } });
    await client.request({ chainId: 31337, scope: 7n, withdrawal: { processooor: A, data: '0x01' }, proof: { pi_a: ['1'], pi_b: [['1']], pi_c: ['1'] }, publicSignals: ['1'] });
    expect(st.calls.map((x) => x.url)).toEqual([
      `https://a.example/api/relayer/details?chainId=31337&assetAddress=${A}`,
      'https://a.example/api/relayer/quote',
      'https://a.example/api/relayer/request',
      'https://a.example/api/relayer/request',
    ]);
    expect(JSON.parse(st.calls[1]!.body!)).toEqual({ chainId: 31337, amount: '10', asset: A, recipient: A, extraGas: false });
    const req = JSON.parse(st.calls[2]!.body!) as { scope: string; feeCommitment: { amount: string } };
    expect(req.scope).toBe('7');
    expect(req.feeCommitment.amount).toBe('10');
    expect(JSON.parse(st.calls[3]!.body!)).not.toHaveProperty('feeCommitment');
  });
  it('maps HTTP failures, bad JSON and oversized bodies', async () => {
    const mode = { v: 0 };
    const { client } = mk('https://a.example', ['https://a.example'], {}, () => {
      if (mode.v === 0) return new Response('x', { status: 502 });
      if (mode.v === 1) return new Response('{', { status: 200 });
      return new Response('x'.repeat(70_000));
    });
    await expect(client.details(1, A)).rejects.toMatchObject({ code: 'RELAYER_REJECTED' });
    mode.v = 1;
    await expect(client.details(1, A)).rejects.toMatchObject({ code: 'RELAYER_SCHEMA_DRIFT' });
    mode.v = 2;
    await expect(client.details(1, A)).rejects.toMatchObject({ code: 'RELAYER_SCHEMA_DRIFT' });
  });

  it('hardens parsers and client against overflowing fees/uint256, prototype pollution, duplicate JSON keys, ReDoS, protocol bypass, and URL injection', async () => {
    const ZERO = '0x0000000000000000000000000000000000000000';
    // Overflowing uint256, overflowing BPS, leading zeros, invalid chainId, zero address, NaN timestamp, empty hex
    expect(c(() => parseDetails({ feeBPS: '10001', feeReceiverAddress: A }))).toBe('RELAYER_SCHEMA_DRIFT');
    expect(c(() => parseDetails({ feeBPS: '01', feeReceiverAddress: A }))).toBe('RELAYER_SCHEMA_DRIFT');
    expect(c(() => parseDetails({ feeBPS: '1', feeReceiverAddress: ZERO }))).toBe('RELAYER_SCHEMA_DRIFT');
    expect(c(() => parseDetails({ feeBPS: '1', feeReceiverAddress: A, chainId: 0 }))).toBe('RELAYER_SCHEMA_DRIFT');
    expect(c(() => parseDetails({ feeBPS: '1', feeReceiverAddress: A, chainId: -1 }))).toBe('RELAYER_SCHEMA_DRIFT');
    expect(c(() => parseDetails({ feeBPS: '1', feeReceiverAddress: A, minWithdrawAmount: (1n << 256n).toString() }))).toBe('RELAYER_SCHEMA_DRIFT');
    expect(c(() => parseQuote({ baseFeeBPS: '10001', feeBPS: '2', gasPrice: '3' }))).toBe('RELAYER_SCHEMA_DRIFT');
    expect(c(() => parseQuote({ baseFeeBPS: '1', feeBPS: '10001', gasPrice: '3' }))).toBe('RELAYER_SCHEMA_DRIFT');
    expect(c(() => parseQuote({ baseFeeBPS: '1', feeBPS: '2', gasPrice: '3', feeCommitment: { ...fc, asset: ZERO } }))).toBe('RELAYER_SCHEMA_DRIFT');
    expect(c(() => parseQuote({ baseFeeBPS: '1', feeBPS: '2', gasPrice: '3', feeCommitment: { ...fc, withdrawalData: '0x' } }))).toBe('RELAYER_SCHEMA_DRIFT');
    expect(c(() => parseQuote({ baseFeeBPS: '1', feeBPS: '2', gasPrice: '3', feeCommitment: { ...fc, signedRelayerCommitment: '0x' } }))).toBe('RELAYER_SCHEMA_DRIFT');
    expect(c(() => parseResult({ success: true, timestamp: Number.NaN }))).toBe('RELAYER_SCHEMA_DRIFT');
    expect(c(() => parseResult({ success: true, timestamp: -1 }))).toBe('RELAYER_SCHEMA_DRIFT');
    expect(c(() => parseResult({ success: true, txSwap: '0x' }))).toBe('RELAYER_SCHEMA_DRIFT');

    // Prototype pollution in detail, non-plain objects, throwing getters
    const protoDetail = JSON.parse('{"baseFeeBPS":"1","feeBPS":"2","gasPrice":"3","detail":{"__proto__":{"polluted":true}}}') as unknown;
    expect(c(() => parseQuote(protoDetail))).toBe('RELAYER_SCHEMA_DRIFT');
    expect(c(() => parseDetails(new Date()))).toBe('RELAYER_SCHEMA_DRIFT');
    expect(c(() => parseDetails({ get feeBPS(): string { throw new Error('getter boom'); }, feeReceiverAddress: A }))).toBe('RELAYER_SCHEMA_DRIFT');
    const symObj = { feeBPS: '1', feeReceiverAddress: A, [Symbol('trap')]: 1 };
    expect(c(() => parseDetails(symObj))).toBe('RELAYER_SCHEMA_DRIFT');

    // Disallows plaintext HTTP on non-localhost and non-HTTPS schemes even with allowCustomRelayer
    expect(() => mk('http://evil.example', [], { allowCustomRelayer: true })).toThrow(/RELAYER_NOT_ALLOWED|https|allowed/i);
    expect(() => mk('ftp://a.example', [], { allowCustomRelayer: true })).toThrow(/RELAYER_NOT_ALLOWED|https|allowed/i);
    expect(() => mk('https://a.example', ['https://a.example'], { timeoutMs: 0 })).toThrow();

    // Linear time on ReDoS-shaped pathname
    const t0 = performance.now();
    const redosUrl = `https://a.example/${'/'.repeat(40_000)}a`;
    expect(() => mk(redosUrl, [redosUrl])).not.toThrow();
    expect(performance.now() - t0).toBeLessThan(200);

    // Duplicate keys and escaped __proto__ in JSON body rejected
    const dupRes = { v: '' };
    const { client } = mk('https://a.example', ['https://a.example'], {}, () => new Response(dupRes.v, { status: 200 }));
    dupRes.v = `{"feeBPS":"1","feeBPS":"500","feeReceiverAddress":"${A}"}`;
    await expect(client.details(31337, A)).rejects.toMatchObject({ code: 'RELAYER_SCHEMA_DRIFT' });
    dupRes.v = `{"feeBPS":"1","feeReceiverAddress":"${A}","\\u005f\\u005fproto\\u005f\\u005f":{}}`;
    await expect(client.details(31337, A)).rejects.toMatchObject({ code: 'RELAYER_SCHEMA_DRIFT' });

    // Query parameter / address injection rejected before fetch
    await expect(client.details(31337, `${A}&chainId=1`)).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await expect(client.details(0, A)).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await expect(client.quote(31337, -1n, A, A)).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await expect(client.quote(31337, 10n, ZERO, A)).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await expect(client.quote(31337, 10n, A, ZERO)).rejects.toMatchObject({ code: 'INVALID_INPUT' });

    // Oversized streaming body cancels early without reading unbounded chunks
    let chunksPulled = 0;
    const streamClient = new RelayerClient({
      baseUrl: 'https://a.example',
      allowed: ['https://a.example'],
      transport: {
        now: () => 0,
        fetch: () => {
          const stream = new ReadableStream<Uint8Array>({
            pull(ctrl) {
              chunksPulled += 1;
              if (chunksPulled > 10) {
                ctrl.close();
                return;
              }
              ctrl.enqueue(new Uint8Array(16_384).fill(0x78));
            },
          });
          return Promise.resolve(new Response(stream, { status: 200 }));
        },
      },
    });
    await expect(streamClient.details(31337, A)).rejects.toMatchObject({ code: 'RELAYER_SCHEMA_DRIFT' });
    expect(chunksPulled).toBeLessThanOrEqual(6);

    // Invalid UTF-8 bytes in ReadableStream triggers RELAYER_SCHEMA_DRIFT
    const badUtf8Client = new RelayerClient({
      baseUrl: 'https://a.example',
      allowed: ['https://a.example'],
      transport: {
        now: () => 0,
        fetch: () => {
          const stream = new ReadableStream<Uint8Array>({
            start(ctrl) {
              ctrl.enqueue(new Uint8Array([0xff, 0xfe]));
              ctrl.close();
            },
          });
          return Promise.resolve(new Response(stream, { status: 200 }));
        },
      },
    });
    await expect(badUtf8Client.details(31337, A)).rejects.toMatchObject({ code: 'RELAYER_SCHEMA_DRIFT' });

    // Response with null body falls back to res.text() with 64KB cap
    let bodyText = JSON.stringify({ feeBPS: '5', feeReceiverAddress: A });
    const nullBodyClient = new RelayerClient({
      baseUrl: 'https://a.example',
      allowed: ['https://a.example'],
      transport: {
        now: () => 0,
        fetch: () => {
          const res = new Response(bodyText, { status: 200 });
          Object.defineProperty(res, 'body', { value: null });
          return Promise.resolve(res);
        },
      },
    });
    await expect(nullBodyClient.details(31337, A)).resolves.toMatchObject({ feeBPS: 5n });
    bodyText = 'a'.repeat(65 * 1024);
    await expect(nullBodyClient.details(31337, A)).rejects.toMatchObject({ code: 'RELAYER_SCHEMA_DRIFT' });

    // RelayerClient.request input bounds
    const validProof = { pi_a: ['1', '2'], pi_b: [['3', '4'], ['5', '6']], pi_c: ['7', '8'] };
    await expect(client.request({ chainId: 0, scope: 1n, withdrawal: { processooor: A, data: '0x12' }, proof: validProof, publicSignals: ['1'] })).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await expect(client.request({ chainId: 31337, scope: -1n, withdrawal: { processooor: A, data: '0x12' }, proof: validProof, publicSignals: ['1'] })).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await expect(client.request({ chainId: 31337, scope: 1n, withdrawal: { processooor: A, data: '0x' }, proof: validProof, publicSignals: ['1'] })).rejects.toMatchObject({ code: 'INVALID_INPUT' });

    // parseQuote detail validation edge cases
    const sparseDetail = new Array<unknown>(2);
    sparseDetail[1] = 1;
    expect(c(() => parseQuote({ baseFeeBPS: '1', feeBPS: '2', gasPrice: '3', detail: { arr: sparseDetail } }))).toBe('RELAYER_SCHEMA_DRIFT');
    expect(c(() => parseQuote({ baseFeeBPS: '1', feeBPS: '2', gasPrice: '3', detail: { n: Number.POSITIVE_INFINITY } }))).toBe('RELAYER_SCHEMA_DRIFT');
    expect(c(() => parseQuote({ baseFeeBPS: '1', feeBPS: '2', gasPrice: '3', detail: { fn: () => 1 } }))).toBe('RELAYER_SCHEMA_DRIFT');
    expect(c(() => parseQuote({ baseFeeBPS: '1', feeBPS: '2', gasPrice: '3', detail: { d: new Date() } }))).toBe('RELAYER_SCHEMA_DRIFT');
    let deep: Record<string, unknown> = {};
    for (let i = 0; i < 18; i++) deep = { nested: deep };
    expect(c(() => parseQuote({ baseFeeBPS: '1', feeBPS: '2', gasPrice: '3', detail: deep }))).toBe('RELAYER_SCHEMA_DRIFT');
    expect(parseQuote({ baseFeeBPS: '1', feeBPS: '2', gasPrice: '3', detail: { ok: [1, 'x', true, null] } }).feeBPS).toBe(2n);

    // Non-2xx response cancels unread stream before body read and throws RELAYER_REJECTED (not RELAYER_SCHEMA_DRIFT)
    for (const [status, chunk] of [
      [502, new Uint8Array(128 * 1024).fill(0x3c)],
      [503, new Uint8Array([0xff, 0xfe])],
    ] as const) {
      let canceled = false;
      let pullCount = 0;
      const errStreamClient = new RelayerClient({
        baseUrl: 'https://a.example',
        allowed: ['https://a.example'],
        transport: {
          now: () => 0,
          fetch: () => {
            const stream = new ReadableStream<Uint8Array>({
              pull(ctrl) {
                pullCount += 1;
                ctrl.enqueue(chunk);
              },
              cancel() {
                canceled = true;
              },
            });
            return Promise.resolve(new Response(stream, { status }));
          },
        },
      });
      await expect(errStreamClient.details(31337, A)).rejects.toMatchObject({ code: 'RELAYER_REJECTED' });
      expect(canceled).toBe(true);
      expect(pullCount).toBe(1);
    }

    // res.body === null fallback enforces MAX_BODY in UTF-8 bytes, not UTF-16 code units (40k '€' = 120KB > 64KB)
    bodyText = '€'.repeat(40_000);
    await expect(nullBodyClient.details(31337, A)).rejects.toMatchObject({ code: 'RELAYER_SCHEMA_DRIFT' });

    // Trailing-dot HTTPS hostname rejected even with allowCustomRelayer
    expect(() => mk('https://a.example.', [], { allowCustomRelayer: true })).toThrow(/RELAYER_NOT_ALLOWED|hostname|allowed/i);
  });
});
