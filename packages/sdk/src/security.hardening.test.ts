import { describe, expect, it } from 'vitest';
import type { NewInvoice, ParseOptions, ParsedInvoice, SignedInvoice } from '@ghostpay/invoice-schema';
import { buildInvoice, encodeInvoiceLink, invoiceBuilder, parseInvoiceLink, signInvoiceWith } from './builder.js';
import { createClient, type ClientOptions } from './client.js';
import {
  SdkAbortedError,
  SdkConfigError,
  SdkHttpError,
  SdkInputError,
  SdkInvoiceError,
  SdkResponseError,
} from './errors.js';
import { TypedEmitter, type SdkEvent } from './events.js';
import { NOW, SIGNER, SIGNING_KEY, input, testRng } from './fixtures.testutil.js';
import {
  MAX_RESPONSE_CHARS,
  createMerchantApi,
  normalizeBaseUrl,
  type FetchLike,
  type MerchantConfig,
  type RegisterInvoiceRequest,
} from './merchant.js';
import { createReactHooks, type ReactLike, type VerdictState } from './react.js';
import { TEST_MEMO_PREFIX, verifyFragment, verifyInvoice } from './verify.js';

const NONCE_A = 'ab'.repeat(16);
const NONCE_B = 'cd'.repeat(16);

function reply(body: unknown, status = 200): ReturnType<FetchLike> {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return Promise.resolve({ status, ok: status >= 200 && status < 300, text: () => Promise.resolve(text) });
}

function fakeReact() {
  const slots: unknown[] = [];
  const effects: { deps: readonly unknown[] | undefined; cleanup: void | (() => void) }[] = [];
  const pendingEffects: (() => void)[] = [];
  let si = 0;
  let ei = 0;
  const react: ReactLike = {
    useState<S>(initial: S | (() => S)) {
      const i = si++;
      if (!(i in slots)) slots[i] = typeof initial === 'function' ? (initial as () => S)() : initial;
      return [
        slots[i] as S,
        (v) => {
          slots[i] = typeof v === 'function' ? (v as (p: S) => S)(slots[i] as S) : v;
        },
      ];
    },
    useEffect(effect, deps) {
      const i = ei++;
      const prev = effects[i];
      const changed =
        prev === undefined ||
        deps === undefined ||
        prev.deps === undefined ||
        deps.some((d, k) => !Object.is(d, prev.deps?.[k]));
      if (!changed) return;
      pendingEffects.push(() => {
        if (typeof prev?.cleanup === 'function') prev.cleanup();
        effects[i] = { deps, cleanup: effect() };
      });
    },
  };
  return {
    react,
    render: <T,>(fn: () => T): T => {
      si = 0;
      ei = 0;
      const out = fn();
      for (const e of pendingEffects.splice(0)) e();
      return out;
    },
  };
}

const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 10));

describe('SEC-SDK-01: baseUrl HTTPS-or-loopback & URL smuggling hardening', () => {
  it('encodeInvoiceLink rejects non-loopback http:// and allows loopback http://', async () => {
    const signed = signInvoiceWith(buildInvoice(input(), testRng()), SIGNING_KEY);
    for (const bad of [
      'http://pay.example.test/p',
      'http://localhost.evil.test/p',
      'http://0.0.0.0:8080/p',
      'http://[::ffff:127.0.0.1]/p',
    ]) {
      await expect(encodeInvoiceLink(signed, { baseUrl: bad })).rejects.toBeInstanceOf(SdkInputError);
    }
    for (const ok of ['http://localhost:5173/pay', 'http://127.0.0.1:8080/pay', 'http://[::1]:8080/pay']) {
      const link = await encodeInvoiceLink(signed, { baseUrl: ok });
      expect(link.startsWith(`${ok}#gpi=v1.`)).toBe(true);
    }
  });

  it('encodeInvoiceLink and normalizeBaseUrl reject empty ?/#, empty @ userinfo, whitespace, control chars, non-strings', async () => {
    const signed = signInvoiceWith(buildInvoice(input(), testRng()), SIGNING_KEY);
    const smuggled: unknown[] = [
      'https://m.example.test/?',
      'https://m.example.test/#',
      'https://@m.example.test/api',
      ' https://m.example.test/api',
      'https://m.example.test/api ',
      'https://m.example.test/api\r\n',
      'https://m.example.test/\tapi',
      'https://m.example.test/api\u0000',
      123,
      { toString: () => 'https://m.example.test/api' },
    ];
    for (const bad of smuggled) {
      expect(() => normalizeBaseUrl(bad as string)).toThrow(SdkConfigError);
      await expect(encodeInvoiceLink(signed, { baseUrl: bad as string })).rejects.toBeInstanceOf(SdkInputError);
    }
  });

  it('createMerchantApi validates/normalizes baseUrl directly and snapshots mutable config', async () => {
    const emitter = new TypedEmitter();
    expect(() =>
      createMerchantApi({
        baseUrl: 'http://remote.example.test/api',
        fetch: () => reply({ status: 'ok', version: '1' }),
        apiKey: undefined,
        nowMs: () => 0,
        emitter,
      }),
    ).toThrow(SdkConfigError);

    const urls: string[] = [];
    const auths: (string | undefined)[] = [];
    const cfg = {
      baseUrl: 'https://m.example.test/api/' as string | undefined,
      fetch: ((url, init) => {
        urls.push(url);
        auths.push(init.headers['authorization']);
        return reply({ status: 'ok', version: '1' });
      }) as FetchLike,
      apiKey: 'sk_valid_token' as string | undefined,
      nowMs: () => 0,
      emitter,
    };
    const api = createMerchantApi(cfg);
    // Post-construction mutation must not alter normalized baseUrl or apiKey
    cfg.baseUrl = 'http://evil.example.test';
    cfg.apiKey = 'evil\r\nX-Injected: 1';
    await api.health();
    expect(urls).toEqual(['https://m.example.test/api/v1/health']);
    expect(auths).toEqual(['Bearer sk_valid_token']);
  });
});

describe('SEC-SDK-02: unsafe link prefix rejection in parseInvoiceLink and client.invoices.verify', () => {
  it('rejects javascript:, data:, file:, remote http:, credentials, whitespace and non-URL prefixes', async () => {
    const signed = signInvoiceWith(buildInvoice(input(), testRng()), SIGNING_KEY);
    const frag = await encodeInvoiceLink(signed);
    const client = createClient({ now: () => NOW * 1000 });
    const events: SdkEvent[] = [];
    client.on((e) => void events.push(e));

    const dangerous = [
      `javascript:alert(1)${frag}`,
      `data:text/html,<script>alert(1)</script>${frag}`,
      `file:///etc/passwd${frag}`,
      `http://remote.example.test/pay${frag}`,
      `https://user:pass@pay.example.test/pay${frag}`,
      `https://@pay.example.test/pay${frag}`,
      `not a url${frag}`,
      ` ${frag}`,
      `${frag} `,
      `https://pay.example.test/pay\r\n${frag}`,
    ];
    for (const bad of dangerous) {
      await expect(parseInvoiceLink(bad)).rejects.toBeInstanceOf(SdkInputError);
      const v = await client.invoices.verify(bad);
      expect(v).toEqual({ parsed: false, invoiceCode: 'FRAGMENT_FORMAT', verdict: undefined });
    }
    expect(events.filter((e) => e.type === 'invoice.rejected')).toHaveLength(dangerous.length);

    // Legitimate bare fragment, https link, and loopback http link still work
    for (const good of [frag, `https://pay.example.test/p${frag}`, `http://localhost:3000/p${frag}`]) {
      const parsed = await parseInvoiceLink(good);
      expect(parsed.trust).toBe('valid-signature');
      const verified = await client.invoices.verify(good);
      expect(verified.parsed && verified.verdict.ok).toBe(true);
    }
  });
});

describe('SEC-SDK-03: merchant API cross-invoice nonce mix-up rejection', () => {
  it('getInvoiceStatus and registerInvoice reject InvoiceStatus whose nonce does not match requested nonce', async () => {
    const wrongStatus = { nonce: NONCE_B, state: 'paid', receivedMinorUnits: '12345', updatedAt: NOW };
    const emitter = new TypedEmitter();
    const events: SdkEvent[] = [];
    emitter.on((e) => void events.push(e));
    const api = createMerchantApi({
      baseUrl: 'https://m.example.test',
      fetch: () => reply(wrongStatus),
      apiKey: undefined,
      nowMs: () => 1000,
      emitter,
    });
    await expect(api.getInvoiceStatus(NONCE_A)).rejects.toBeInstanceOf(SdkResponseError);
    await expect(
      api.registerInvoice({ nonce: NONCE_A, chainId: 8453, currency: 'USD', minorUnits: '12345', expiresAt: NOW + 3600 }),
    ).rejects.toBeInstanceOf(SdkResponseError);
    expect(events.filter((e) => e.type === 'http.error' && e.errorCode === 'RESPONSE')).toHaveLength(2);
  });
});

describe('SEC-SDK-04: registerInvoice wire data minimization & strict runtime input validation', () => {
  it('strips extra secret/private properties before serializing request body', async () => {
    const bodies: string[] = [];
    const api = createMerchantApi({
      baseUrl: 'https://m.example.test',
      fetch: (_url, init) => {
        if (init.body !== undefined) bodies.push(init.body);
        return reply({ nonce: NONCE_A, state: 'pending', receivedMinorUnits: '0', updatedAt: NOW });
      },
      apiKey: undefined,
      nowMs: () => 1000,
      emitter: new TypedEmitter(),
    });
    const overpopulated = {
      nonce: NONCE_A,
      chainId: 8453,
      currency: 'USD',
      minorUnits: '12345',
      expiresAt: NOW + 3600,
      fragment: '#gpi=v1.BEARER_SECRET',
      signingKey: 'deadbeef'.repeat(8),
      memo: 'Private medical bill',
      lineItems: [{ description: 'Secret', quantity: '1', unitMinorUnits: '12345' }],
    };
    await api.registerInvoice(overpopulated);
    expect(bodies).toHaveLength(1);
    const sent = JSON.parse(bodies[0] ?? '{}') as Record<string, unknown>;
    expect(Object.keys(sent).sort()).toEqual(['chainId', 'currency', 'expiresAt', 'minorUnits', 'nonce']);
    expect(bodies[0]).not.toContain('BEARER_SECRET');
    expect(bodies[0]).not.toContain('deadbeef');
    expect(bodies[0]).not.toContain('Private medical bill');
  });

  it('rejects null/non-object requests and non-string fields (including toString coercions) with SdkInputError before fetch', async () => {
    let fetched = 0;
    const api = createMerchantApi({
      baseUrl: 'https://m.example.test',
      fetch: () => {
        fetched++;
        return reply({});
      },
      apiKey: undefined,
      nowMs: () => 0,
      emitter: new TypedEmitter(),
    });
    const ok: RegisterInvoiceRequest = {
      nonce: NONCE_A,
      chainId: 8453,
      currency: 'USD',
      minorUnits: '100',
      expiresAt: NOW,
    };
    const nonceTrick = { toString: () => NONCE_A } as unknown as string;
    const currencyTrick = { toString: () => 'USD' } as unknown as string;
    const unitsTrick = { toString: () => '100' } as unknown as string;
    await expect(api.registerInvoice(null as unknown as RegisterInvoiceRequest)).rejects.toBeInstanceOf(SdkInputError);
    await expect(api.registerInvoice([] as unknown as RegisterInvoiceRequest)).rejects.toBeInstanceOf(SdkInputError);
    await expect(api.registerInvoice({ ...ok, nonce: nonceTrick })).rejects.toBeInstanceOf(SdkInputError);
    await expect(api.registerInvoice({ ...ok, currency: currencyTrick })).rejects.toBeInstanceOf(SdkInputError);
    await expect(api.registerInvoice({ ...ok, minorUnits: unitsTrick })).rejects.toBeInstanceOf(SdkInputError);
    await expect(api.getInvoiceStatus(nonceTrick)).rejects.toBeInstanceOf(SdkInputError);
    await expect(api.listPayments(nonceTrick)).rejects.toBeInstanceOf(SdkInputError);
    expect(fetched).toBe(0);
  });
});

describe('SEC-SDK-05: apiKey CRLF / whitespace / empty / non-ASCII header injection rejection', () => {
  it('rejects unsafe apiKey values at construction without echoing the secret', () => {
    const badKeys: unknown[] = [
      '',
      '   ',
      'sk_test\r\nX-Injected: evil',
      'sk_test\nX-Evil: 1',
      'sk_test\r',
      'sk_test\u0000',
      'sk test with space',
      'sk\ttest',
      'sk_non_ascii_é',
      'a'.repeat(8193),
      12345,
      {},
    ];
    for (const apiKey of badKeys) {
      let caught: unknown;
      try {
        createClient({ baseUrl: 'https://m.example.test', apiKey: apiKey as string });
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(SdkConfigError);
      if (typeof apiKey === 'string' && apiKey.length > 0) {
        expect((caught as Error).message).not.toContain(apiKey);
      }
      expect(() =>
        createMerchantApi({
          baseUrl: 'https://m.example.test',
          fetch: () => reply({}),
          apiKey: apiKey as string,
          nowMs: () => 0,
          emitter: new TypedEmitter(),
        }),
      ).toThrow(SdkConfigError);
    }
  });
});

describe('SEC-SDK-06: verifyInvoice & verifyFragment fail-closed policy and structure validation', () => {
  it('fails closed on invalid mode and expectedChainId in both verifyInvoice and verifyFragment', async () => {
    const signed = signInvoiceWith(buildInvoice(input({ chainId: 31337, memo: `${TEST_MEMO_PREFIX}x` }), testRng()), SIGNING_KEY);
    const frag = await encodeInvoiceLink(signed);
    const parsed = await parseInvoiceLink(frag);

    // Invalid mode must NEVER silently fall through like mode: 'any'
    for (const badMode of ['LIVE', 'prod', '', null, 42]) {
      expect(() => verifyInvoice(parsed, { nowSeconds: NOW, mode: badMode as 'live' })).toThrow(SdkInputError);
      await expect(verifyFragment(frag, { nowSeconds: NOW, mode: badMode as 'live' })).rejects.toBeInstanceOf(SdkInputError);
      await expect(verifyFragment('', { nowSeconds: NOW, mode: badMode as 'live' })).rejects.toBeInstanceOf(SdkInputError);
    }
    for (const badChain of [0, -1, 1.5, NaN, Infinity, '8453']) {
      expect(() => verifyInvoice(parsed, { nowSeconds: NOW, expectedChainId: badChain as number })).toThrow(SdkInputError);
      await expect(verifyFragment(frag, { nowSeconds: NOW, expectedChainId: badChain as number })).rejects.toBeInstanceOf(SdkInputError);
      await expect(verifyFragment('', { nowSeconds: NOW, expectedChainId: badChain as number })).rejects.toBeInstanceOf(SdkInputError);
    }
    // Bad nowSeconds must throw even on malformed fragment
    await expect(verifyFragment('', { nowSeconds: NaN })).rejects.toBeInstanceOf(SdkInvoiceError);
    await expect(verifyFragment('', { nowSeconds: -1 })).rejects.toBeInstanceOf(SdkInvoiceError);
  });

  it('rejects truthy-coerced verification flags and NaN/corrupt ParsedInvoice fields; freezes verdict arrays', async () => {
    const signed = signInvoiceWith(buildInvoice(input(), testRng()), SIGNING_KEY);
    const frag = await encodeInvoiceLink(signed);
    const good = await parseInvoiceLink(frag);

    // Non-boolean truthy strings must NEVER pass as valid/trusted/encrypted
    const truthyForged = {
      ...good,
      encrypted: 'false' as unknown as boolean,
      verification: {
        signatureValid: 'false' as unknown as boolean,
        signerPinned: 'false' as unknown as boolean,
      },
      trust: 'trusted-seller' as const,
    };
    const v = verifyInvoice(truthyForged, { nowSeconds: NOW });
    expect(v.ok).toBe(false);
    expect(v.signature).toBe('invalid');
    expect(v.trust).toBe('invalid-signature');
    expect(v.mayShowVerifiedSeller).toBe(false);
    expect(v.blockers).toEqual(['invalid-signature']);
    expect(v.warnings.map((x) => x.code)).toContain('unencrypted-private-part');

    // Tampered timestamps/chainId/structure must throw SdkInputError, not bypass expiry with NaN!
    const badParsed: unknown[] = [
      null,
      {},
      { ...good, invoice: null },
      { ...good, verification: null },
      { ...good, invoice: { ...good.invoice, expiresAt: NaN } },
      { ...good, invoice: { ...good.invoice, quote: { ...good.invoice.quote, expiresAt: NaN } } },
      { ...good, invoice: { ...good.invoice, chainId: NaN } },
      { ...good, invoice: { ...good.invoice, chainId: 0 } },
      { ...good, invoice: { ...good.invoice, lineItems: null } },
      { ...good, invoice: { ...good.invoice, memo: 123 } },
    ];
    for (const bp of badParsed) {
      expect(() => verifyInvoice(bp as ParsedInvoice, { nowSeconds: NOW })).toThrow(SdkInputError);
    }

    // Order-independent failure on non-string elements in pinnedSigners
    const r1 = await verifyFragment(frag, { nowSeconds: NOW, pinnedSigners: [SIGNER, 123 as unknown as string] });
    const r2 = await verifyFragment(frag, { nowSeconds: NOW, pinnedSigners: [123 as unknown as string, SIGNER] });
    expect(r1).toEqual({ parsed: false, invoiceCode: 'UNKNOWN', verdict: undefined });
    expect(r2).toEqual({ parsed: false, invoiceCode: 'UNKNOWN', verdict: undefined });

    // Listener tampering with event.blockers cannot mutate returned Verdict.blockers
    const client = createClient({ now: () => (NOW + 7200) * 1000 });
    client.on((e) => {
      if (e.type === 'invoice.verified') {
        (e.blockers as string[]).length = 0;
      }
    });
    const res = await client.invoices.verify(frag);
    expect(res.parsed).toBe(true);
    if (res.parsed) {
      expect(res.verdict.blockers).toEqual(['invoice-expired']);
      expect(Object.isFrozen(res.verdict.blockers)).toBe(true);
      expect(Object.isFrozen(res.verdict.warnings)).toBe(true);
    }
  });
});

describe('SEC-SDK-07: merchant transport abort, streaming cap, malformed Response, and clock clamping', () => {
  it('pre-aborted signal fails with SdkAbortedError without calling fetch', async () => {
    let called = 0;
    const events: SdkEvent[] = [];
    const emitter = new TypedEmitter();
    emitter.on((e) => void events.push(e));
    const api = createMerchantApi({
      baseUrl: 'https://m.example.test',
      fetch: () => {
        called++;
        return reply({ status: 'ok', version: '1' });
      },
      apiKey: undefined,
      nowMs: () => 100,
      emitter,
    });
    const ac = new AbortController();
    ac.abort();
    await expect(api.health({ signal: ac.signal })).rejects.toBeInstanceOf(SdkAbortedError);
    expect(called).toBe(0);
    expect(events.filter((e) => e.type === 'http.error' && e.errorCode === 'ABORTED')).toHaveLength(1);
  });

  it('abort during res.text() body reading emits ABORTED and throws SdkAbortedError', async () => {
    const ac = new AbortController();
    const events: SdkEvent[] = [];
    const emitter = new TypedEmitter();
    emitter.on((e) => void events.push(e));
    const api = createMerchantApi({
      baseUrl: 'https://m.example.test',
      fetch: () =>
        Promise.resolve({
          status: 200,
          ok: true,
          text: () => {
            ac.abort();
            return Promise.reject(new DOMException('Aborted', 'AbortError'));
          },
        }),
      apiKey: undefined,
      nowMs: () => 100,
      emitter,
    });
    await expect(api.health({ signal: ac.signal })).rejects.toBeInstanceOf(SdkAbortedError);
    expect(events.filter((e) => e.type === 'http.error').map((e) => e.type === 'http.error' && e.errorCode)).toEqual(['ABORTED']);
  });

  it('caps streaming ReadableStream responses incrementally and rejects huge Content-Length before draining', async () => {
    // 1) Huge Content-Length rejected immediately without reading chunks
    let pullsCl = 0;
    let canceledCl = false;
    const clStream = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          pullsCl++;
          if (pullsCl > 2) {
            controller.close();
            return;
          }
          controller.enqueue(new Uint8Array(16));
        },
        cancel() {
          canceledCl = true;
        },
      },
      { highWaterMark: 0 },
    );
    const clApi = createMerchantApi({
      baseUrl: 'https://m.example.test',
      fetch: () =>
        Promise.resolve(
          new Response(clStream, { status: 200, headers: { 'content-length': String(MAX_RESPONSE_CHARS * 10) } }),
        ),
      apiKey: undefined,
      nowMs: () => 100,
      emitter: new TypedEmitter(),
    });
    await expect(clApi.health()).rejects.toBeInstanceOf(SdkResponseError);
    expect(pullsCl).toBe(0);
    expect(canceledCl).toBe(true);

    // 2) Oversized chunked stream without Content-Length is canceled right after crossing MAX_RESPONSE_CHARS
    let pulls = 0;
    let canceled = false;
    const chunk = new TextEncoder().encode('a'.repeat(65_536));
    const hugeStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (pulls >= 40) {
          controller.close();
          return;
        }
        pulls++;
        controller.enqueue(chunk);
      },
      cancel() {
        canceled = true;
      },
    });
    const streamApi = createMerchantApi({
      baseUrl: 'https://m.example.test',
      fetch: () => Promise.resolve(new Response(hugeStream, { status: 200 })),
      apiKey: undefined,
      nowMs: () => 100,
      emitter: new TypedEmitter(),
    });
    await expect(streamApi.health()).rejects.toBeInstanceOf(SdkResponseError);
    expect(canceled).toBe(true);
    expect(pulls).toBeLessThanOrEqual(20);

    // 3) Invalid UTF-8 in streamed response is rejected cleanly as SdkResponseError
    const badUtf8Api = createMerchantApi({
      baseUrl: 'https://m.example.test',
      fetch: () => Promise.resolve(new Response(new Uint8Array([0xff, 0xfe]), { status: 200 })),
      apiKey: undefined,
      nowMs: () => 100,
      emitter: new TypedEmitter(),
    });
    await expect(badUtf8Api.health()).rejects.toBeInstanceOf(SdkResponseError);

    // 4) Abort mid-stream emits ABORTED and throws SdkAbortedError
    const ac = new AbortController();
    let streamAbortedCancel = false;
    let midChunks = 0;
    const abortStream = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          midChunks++;
          if (midChunks === 1) {
            controller.enqueue(new TextEncoder().encode('{"status":'));
            ac.abort();
          } else {
            controller.close();
          }
        },
        cancel() {
          streamAbortedCancel = true;
        },
      },
      { highWaterMark: 0 },
    );
    const abortApi = createMerchantApi({
      baseUrl: 'https://m.example.test',
      fetch: () => Promise.resolve(new Response(abortStream, { status: 200 })),
      apiKey: undefined,
      nowMs: () => 100,
      emitter: new TypedEmitter(),
    });
    await expect(abortApi.health({ signal: ac.signal })).rejects.toBeInstanceOf(SdkAbortedError);
    expect(streamAbortedCancel).toBe(true);

    // 5) Valid streamed Response succeeds cleanly
    const okApi = createMerchantApi({
      baseUrl: 'https://m.example.test',
      fetch: () => Promise.resolve(new Response('{"status":"ok","version":"1.2.3"}', { status: 200 })),
      apiKey: undefined,
      nowMs: () => 100,
      emitter: new TypedEmitter(),
    });
    expect(await okApi.health()).toEqual({ status: 'ok', version: '1.2.3' });
  });

  it('handles malformed fetch responses, inconsistent status/ok, and backward clock jumps safely', async () => {
    for (const badRes of [
      null,
      { status: NaN, ok: true, text: () => Promise.resolve('{}') },
      { status: 999, ok: true, text: () => Promise.resolve('{}') },
      { status: 200, ok: 'yes', text: () => Promise.resolve('{}') },
    ]) {
      const api = createMerchantApi({
        baseUrl: 'https://m.example.test',
        fetch: () => Promise.resolve(badRes as Awaited<ReturnType<FetchLike>>),
        apiKey: undefined,
        nowMs: () => 100,
        emitter: new TypedEmitter(),
      });
      await expect(api.health()).rejects.toBeInstanceOf(SdkResponseError);
    }

    // Inconsistent ok: true with status: 500 must fail as SdkHttpError(500)
    const badStatusApi = createMerchantApi({
      baseUrl: 'https://m.example.test',
      fetch: () => Promise.resolve({ status: 500, ok: true, text: () => Promise.resolve('{"status":"ok","version":"1"}') }),
      apiKey: undefined,
      nowMs: () => 100,
      emitter: new TypedEmitter(),
    });
    await expect(badStatusApi.health()).rejects.toBeInstanceOf(SdkHttpError);

    // Backwards clock jump must clamp durationMs >= 0
    const times = [500, 500, 200];
    const events: SdkEvent[] = [];
    const emitter = new TypedEmitter();
    emitter.on((e) => void events.push(e));
    const clockApi = createMerchantApi({
      baseUrl: 'https://m.example.test',
      fetch: () => reply({ status: 'ok', version: '1' }),
      apiKey: undefined,
      nowMs: () => times.shift() ?? 200,
      emitter,
    });
    await clockApi.health();
    const resp = events.find((e) => e.type === 'http.response');
    expect(resp?.type === 'http.response' && resp.durationMs).toBe(0);
  });
});

describe('SEC-SDK-08: invoiceBuilder deep immutability & builder runtime null-safety', () => {
  it('mutating nested objects/arrays passed to invoiceBuilder or .with does not alter built invoices', () => {
    const mutable = input();
    const base = invoiceBuilder(mutable);

    // Mutate caller's nested objects after constructing builder
    (mutable.fiat as { minorUnits: string }).minorUnits = '999999';
    (mutable.quote as { maxSlippageBps: number }).maxSlippageBps = 9999;
    (mutable.tax as { minorUnits: string }).minorUnits = '99999';
    (mutable.lineItems as { description: string; quantity: string; unitMinorUnits: string }[])[0]!.unitMinorUnits = '1';
    (mutable.lineItems as { description: string; quantity: string; unitMinorUnits: string }[]).push({
      description: 'Injected',
      quantity: '1',
      unitMinorUnits: '1',
    });

    const built = base.build(testRng());
    expect(built.fiat.minorUnits).toBe('12345');
    expect(built.quote.maxSlippageBps).toBe(50);
    expect(built.tax.minorUnits).toBe('345');
    expect(built.lineItems).toHaveLength(1);
    expect(built.lineItems[0]?.unitMinorUnits).toBe('5000');

    // Mutating patch nested objects after .with(patch) also must not affect derived builder
    const patch = { fiat: { currency: 'EUR', minorUnits: '2000' } };
    const derived = base.with(patch);
    patch.fiat.minorUnits = '1';
    expect(derived.build(testRng()).fiat).toEqual({ currency: 'EUR', minorUnits: '2000' });
  });

  it('rejects null/non-object arguments cleanly with SdkInputError', async () => {
    expect(() => buildInvoice(null as unknown as NewInvoice)).toThrow(SdkInputError);
    expect(() => invoiceBuilder(null as unknown as Partial<NewInvoice>)).toThrow(SdkInputError);
    expect(() => invoiceBuilder('abc' as unknown as Partial<NewInvoice>)).toThrow(SdkInputError);
    expect(() => invoiceBuilder(input()).with(null as unknown as Partial<NewInvoice>)).toThrow(SdkInputError);
    await expect(encodeInvoiceLink(null as unknown as SignedInvoice)).rejects.toBeInstanceOf(SdkInputError);
    const signed = signInvoiceWith(buildInvoice(input(), testRng()), SIGNING_KEY);
    await expect(encodeInvoiceLink(signed, null as unknown as Record<string, never>)).rejects.toBeInstanceOf(SdkInputError);
  });
});

describe('SEC-SDK-09: React hook pinKey collision & invalid runtime input safety', () => {
  it('useInvoiceVerdict detects pinnedSigners changes that collide under comma-joining and handles non-array pins safely', async () => {
    const { react, render } = fakeReact();
    const hooks = createReactHooks(react);
    const signed = signInvoiceWith(buildInvoice(input(), testRng()), SIGNING_KEY);
    const frag = await encodeInvoiceLink(signed);
    const other = `02${'11'.repeat(32)}`;

    // First render: trusted [SIGNER, other]
    const use = (pins: readonly string[] | undefined): VerdictState =>
      render(() => hooks.useInvoiceVerdict(frag, { nowSeconds: NOW, ...(pins === undefined ? {} : { pinnedSigners: pins }) }));

    use([SIGNER, other]);
    await tick();
    const trusted = use([SIGNER, other]);
    expect(trusted.status === 'done' && trusted.result.parsed && trusted.result.verdict.mayShowVerifiedSeller).toBe(true);

    // Next render: single malformed element `${SIGNER},${other}` — collides under .join(',')!
    use([`${SIGNER},${other}`]);
    await tick();
    const revoked = use([`${SIGNER},${other}`]);
    expect(revoked.status).toBe('done');
    expect(revoked.status === 'done' && revoked.result.parsed && revoked.result.verdict.mayShowVerifiedSeller).toBe(false);
    expect(revoked.status === 'done' && revoked.result.parsed && revoked.result.verdict.trust).toBe('valid-signature');

    // Non-array pinnedSigners must not crash during render
    const badPins = { not: 'an array' } as unknown as readonly string[];
    expect(() => use(badPins)).not.toThrow();
    await tick();
    const failed = use(badPins);
    expect(failed.status === 'done' && failed.result).toEqual({ parsed: false, invoiceCode: 'UNKNOWN', verdict: undefined });

    // Invalid React adapter fails closed at factory call
    expect(() => createReactHooks(null as unknown as ReactLike)).toThrow(SdkConfigError);
  });
});

describe('SEC-SDK-10: passphrase telemetry accuracy & client/emitter config validation', () => {
  it('client.invoices.toLink emits encrypted: true for passphrase-protected links without leaking passphrase', async () => {
    const events: SdkEvent[] = [];
    const client = createClient({ now: () => NOW * 1000, onEvent: (e) => void events.push(e) });
    const inv = client.invoices.build(input(), testRng());
    const signed = client.invoices.sign(inv, SIGNING_KEY);
    const secretPass = 'correct-horse-battery-staple-42';
    await client.invoices.toLink(signed, { passphrase: secretPass, scryptN: 32768, rng: testRng() });
    const linked = events.find((e) => e.type === 'invoice.linked');
    expect(linked?.type === 'invoice.linked' && linked.encrypted).toBe(true);
    expect(JSON.stringify(events)).not.toContain(secretPass);
  });

  it('createClient, createMerchantApi, and TypedEmitter.on fail closed on invalid option/listener types', async () => {
    expect(() => createClient(null as unknown as ClientOptions)).toThrow(SdkConfigError);
    expect(() => createClient({ now: 123 as unknown as () => number })).toThrow(SdkConfigError);
    expect(() => createClient({ fetch: 'nope' as unknown as FetchLike })).toThrow(SdkConfigError);
    expect(() => createClient({ onEvent: 'nope' as unknown as (e: SdkEvent) => void })).toThrow(SdkConfigError);
    expect(() =>
      createMerchantApi({
        baseUrl: 'https://m.example.test',
        fetch: 'nope' as unknown as FetchLike,
        apiKey: undefined,
        nowMs: () => 0,
        emitter: new TypedEmitter(),
      }),
    ).toThrow(SdkConfigError);
    const emitter = new TypedEmitter();
    expect(() => emitter.on('not-a-fn' as unknown as (e: SdkEvent) => void)).toThrow(SdkInputError);

    // Cyclic object and non-plain values in invoiceBuilder
    const cyclic: Record<string, unknown> = { memo: 'x' };
    cyclic['self'] = cyclic;
    expect(() => invoiceBuilder(cyclic as Partial<NewInvoice>)).toThrow(SdkInputError);
    const nonPlain = invoiceBuilder({ memo: new Date() as unknown as string });
    expect(() => nonPlain.build()).toThrow(SdkInvoiceError);

    // Null/non-object VerifyOptions fail closed
    const signed = signInvoiceWith(buildInvoice(input(), testRng()), SIGNING_KEY);
    const frag = await encodeInvoiceLink(signed);
    const parsed = await parseInvoiceLink(frag);
    expect(() => verifyInvoice(parsed, null as unknown as { nowSeconds: number })).toThrow(SdkInputError);
    await expect(verifyFragment(frag, null as unknown as { nowSeconds: number })).rejects.toBeInstanceOf(SdkInputError);

    // Abort triggered while fetch resolves (before reading response) fails as SdkAbortedError
    const ac = new AbortController();
    const postAbortApi = createMerchantApi({
      baseUrl: 'https://m.example.test',
      fetch: () => {
        ac.abort();
        return reply({ status: 'ok', version: '1' });
      },
      apiKey: undefined,
      nowMs: () => 0,
      emitter: new TypedEmitter(),
    });
    await expect(postAbortApi.health({ signal: ac.signal })).rejects.toBeInstanceOf(SdkAbortedError);

    // Single chunk exceeding MAX_RESPONSE_BYTES (3 * MAX_RESPONSE_CHARS) cancels stream before decoding
    let hugeChunkCanceled = false;
    const oneHugeChunk = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          controller.enqueue(new Uint8Array(MAX_RESPONSE_CHARS * 3 + 1));
        },
        cancel() {
          hugeChunkCanceled = true;
        },
      },
      { highWaterMark: 0 },
    );
    const byteCapApi = createMerchantApi({
      baseUrl: 'https://m.example.test',
      fetch: () => Promise.resolve(new Response(oneHugeChunk, { status: 200 })),
      apiKey: undefined,
      nowMs: () => 0,
      emitter: new TypedEmitter(),
    });
    await expect(byteCapApi.health()).rejects.toBeInstanceOf(SdkResponseError);
    expect(hugeChunkCanceled).toBe(true);
  });
});

describe('Security review follow-up fixes (REV-01..REV-06)', () => {
  it('REV-01: rejects WHATWG special-scheme slash/backslash normalization bypasses while preserving valid URLs', async () => {
    const signed = signInvoiceWith(buildInvoice(input(), testRng()), SIGNING_KEY);
    const frag = await encodeInvoiceLink(signed);
    const client = createClient({ now: () => NOW * 1000 });

    const bypasses = [
      'https:///@example.com/pay',
      'https://\\@example.com/pay',
      'https:/@example.com/pay',
      'https:@example.com/pay',
      'https:\\\\@example.com/pay',
      'https:///:@example.com/pay',
      'https://pay.example.com\\@evil.com',
      'https:///example.com/pay',
      'https:example.com/pay',
    ];
    for (const bad of bypasses) {
      expect(() => normalizeBaseUrl(bad)).toThrow(SdkConfigError);
      await expect(encodeInvoiceLink(signed, { baseUrl: bad })).rejects.toBeInstanceOf(SdkInputError);
      await expect(parseInvoiceLink(`${bad}${frag}`)).rejects.toBeInstanceOf(SdkInputError);
      const verified = await client.invoices.verify(`${bad}${frag}`);
      expect(verified).toEqual({ parsed: false, invoiceCode: 'FRAGMENT_FORMAT', verdict: undefined });
    }

    // Valid URLs must remain accepted
    expect(normalizeBaseUrl('HTTPS://pay.example.test/api/')).toBe('https://pay.example.test/api');
    expect(normalizeBaseUrl('http://[::1]:8080/api/')).toBe('http://[::1]:8080/api');
    expect(normalizeBaseUrl('https://pay.example.test/@handle/')).toBe('https://pay.example.test/@handle');

    for (const okBase of ['HTTPS://pay.example.test/p', 'http://[::1]:8080/pay', 'https://pay.example.test/@handle']) {
      const link = await encodeInvoiceLink(signed, { baseUrl: okBase });
      expect(link.includes('#gpi=v1.')).toBe(true);
      const parsed = await parseInvoiceLink(link);
      expect(parsed.trust).toBe('valid-signature');
    }

    // Query with @ remains accepted in parseInvoiceLink / client.invoices.verify
    const queryLink = `https://pay.example.test/pay?email=a@b.com${frag}`;
    expect((await parseInvoiceLink(queryLink)).trust).toBe('valid-signature');
    const qv = await client.invoices.verify(queryLink);
    expect(qv.parsed && qv.verdict.ok).toBe(true);
  });

  it('REV-02: readBoundedText cancels open stream on invalid UTF-8 and honors post-loop abort', async () => {
    // 1) Open stream emitting invalid UTF-8 must be canceled on decode failure
    let utf8Canceled = false;
    const badUtf8Stream = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          controller.enqueue(new Uint8Array([0xff, 0xfe]));
        },
        cancel() {
          utf8Canceled = true;
        },
      },
      { highWaterMark: 0 },
    );
    const badUtf8Api = createMerchantApi({
      baseUrl: 'https://m.example.test',
      fetch: () => Promise.resolve(new Response(badUtf8Stream, { status: 200 })),
      apiKey: undefined,
      nowMs: () => 100,
      emitter: new TypedEmitter(),
    });
    await expect(badUtf8Api.health()).rejects.toBeInstanceOf(SdkResponseError);
    expect(utf8Canceled).toBe(true);

    // 2) Signal aborted during final read (done: true) must reject with SdkAbortedError
    const ac = new AbortController();
    let step = 0;
    const postLoopAbortStream = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          step++;
          if (step === 1) {
            controller.enqueue(new TextEncoder().encode('{"status":"ok","version":"1"}'));
          } else {
            ac.abort();
            controller.close();
          }
        },
      },
      { highWaterMark: 0 },
    );
    const postLoopApi = createMerchantApi({
      baseUrl: 'https://m.example.test',
      fetch: () => Promise.resolve(new Response(postLoopAbortStream, { status: 200 })),
      apiKey: undefined,
      nowMs: () => 100,
      emitter: new TypedEmitter(),
    });
    await expect(postLoopApi.health({ signal: ac.signal })).rejects.toBeInstanceOf(SdkAbortedError);
  });

  it('REV-03: verifyFragment snapshots policy options upfront against async TOCTOU mutation', async () => {
    const signed = signInvoiceWith(
      buildInvoice(input({ chainId: 31337, memo: `${TEST_MEMO_PREFIX}x` }), testRng()),
      SIGNING_KEY,
    );
    const encryptedFrag = await encodeInvoiceLink(signed, { encrypt: true, rng: testRng() });
    const mutableOpts: { nowSeconds: number; mode: 'live' | 'test' | 'any'; expectedChainId: number; pinnedSigners: string[] } = {
      nowSeconds: NOW,
      mode: 'live',
      expectedChainId: 8453,
      pinnedSigners: [],
    };
    const pending = verifyFragment(encryptedFrag, mutableOpts);
    // Mutate options synchronously while parseFragment awaits WebCrypto AES-GCM decryption
    mutableOpts.mode = 'any';
    mutableOpts.expectedChainId = 31337;
    mutableOpts.pinnedSigners.push(SIGNER);

    const res = await pending;
    expect(res.parsed).toBe(true);
    if (res.parsed) {
      expect(res.verdict.ok).toBe(false);
      expect(res.verdict.mayShowVerifiedSeller).toBe(false);
      expect(res.verdict.blockers).toContain('chain-mismatch');
      expect(res.verdict.blockers).toContain('test-invoice-in-live-mode');
    }
  });

  it('REV-04: parseInvoiceLink validates options and pinnedSigners and defensively snapshots pins', async () => {
    const signed = signInvoiceWith(buildInvoice(input(), testRng()), SIGNING_KEY);
    const encryptedFrag = await encodeInvoiceLink(signed, { encrypt: true, rng: testRng() });

    await expect(parseInvoiceLink(encryptedFrag, null as unknown as ParseOptions)).rejects.toBeInstanceOf(SdkInputError);
    await expect(parseInvoiceLink(encryptedFrag, [] as unknown as ParseOptions)).rejects.toBeInstanceOf(SdkInputError);
    await expect(parseInvoiceLink(encryptedFrag, 'bad' as unknown as ParseOptions)).rejects.toBeInstanceOf(SdkInputError);
    await expect(
      parseInvoiceLink(encryptedFrag, { pinnedSigners: {} as unknown as readonly string[] }),
    ).rejects.toBeInstanceOf(SdkInputError);
    await expect(
      parseInvoiceLink(encryptedFrag, { pinnedSigners: [SIGNER, 123 as unknown as string] }),
    ).rejects.toBeInstanceOf(SdkInputError);
    await expect(
      parseInvoiceLink(encryptedFrag, { pinnedSigners: [123 as unknown as string, SIGNER] }),
    ).rejects.toBeInstanceOf(SdkInputError);

    // Mutating pinnedSigners array while async decryption is in flight must not elevate trust
    const pins: string[] = [];
    const pending = parseInvoiceLink(encryptedFrag, { pinnedSigners: pins });
    pins.push(SIGNER);
    const parsed = await pending;
    expect(parsed.trust).toBe('valid-signature');
  });

  it('REV-05: createMerchantApi validates config, nowMs, and emitter upfront with SdkConfigError', () => {
    expect(() => createMerchantApi(null as unknown as MerchantConfig)).toThrow(SdkConfigError);
    expect(() => createMerchantApi([] as unknown as MerchantConfig)).toThrow(SdkConfigError);
    expect(() =>
      createMerchantApi({
        baseUrl: 'https://m.example.test',
        fetch: undefined,
        apiKey: undefined,
        nowMs: 123 as unknown as () => number,
        emitter: new TypedEmitter(),
      }),
    ).toThrow(SdkConfigError);
    expect(() =>
      createMerchantApi({
        baseUrl: 'https://m.example.test',
        fetch: undefined,
        apiKey: undefined,
        nowMs: () => 0,
        emitter: null as unknown as TypedEmitter,
      }),
    ).toThrow(SdkConfigError);
    expect(() =>
      createMerchantApi({
        baseUrl: 'https://m.example.test',
        fetch: undefined,
        apiKey: undefined,
        nowMs: () => 0,
        emitter: {} as unknown as TypedEmitter,
      }),
    ).toThrow(SdkConfigError);
  });

  it('REV-06: useInvoiceVerdict snapshots options at render time so mutation before effect flush cannot bypass policy', async () => {
    // Minimal React harness that separates render from deferred effect flush
    const slots: unknown[] = [];
    const effects: { deps: readonly unknown[] | undefined; cleanup: void | (() => void) }[] = [];
    const pendingEffects: (() => void)[] = [];
    let si = 0;
    let ei = 0;
    const react: ReactLike = {
      useState<S>(initial: S | (() => S)) {
        const i = si++;
        if (!(i in slots)) slots[i] = typeof initial === 'function' ? (initial as () => S)() : initial;
        return [
          slots[i] as S,
          (v) => {
            slots[i] = typeof v === 'function' ? (v as (p: S) => S)(slots[i] as S) : v;
          },
        ];
      },
      useEffect(effect, deps) {
        const i = ei++;
        const prev = effects[i];
        const changed =
          prev === undefined ||
          deps === undefined ||
          prev.deps === undefined ||
          deps.some((d, k) => !Object.is(d, prev.deps?.[k]));
        if (!changed) return;
        pendingEffects.push(() => {
          if (typeof prev?.cleanup === 'function') prev.cleanup();
          effects[i] = { deps, cleanup: effect() };
        });
      },
    };
    const renderOnly = <T,>(fn: () => T): T => {
      si = 0;
      ei = 0;
      return fn();
    };
    const flushEffects = (): void => {
      for (const e of pendingEffects.splice(0)) e();
    };

    const hooks = createReactHooks(react);
    const signed = signInvoiceWith(
      buildInvoice(input({ chainId: 31337, memo: `${TEST_MEMO_PREFIX}x` }), testRng()),
      SIGNING_KEY,
    );
    const frag = await encodeInvoiceLink(signed);
    const opts: { nowSeconds: number; mode: 'live' | 'test' | 'any'; expectedChainId: number; pinnedSigners: string[] } = {
      nowSeconds: NOW,
      mode: 'live',
      expectedChainId: 8453,
      pinnedSigners: [],
    };

    // Render with strict live/8453/unpinned policy, then mutate opts BEFORE effects flush
    renderOnly(() => hooks.useInvoiceVerdict(frag, opts));
    opts.mode = 'any';
    opts.expectedChainId = 31337;
    opts.pinnedSigners.push(SIGNER);
    flushEffects();
    await tick();

    const finalState = renderOnly(() => hooks.useInvoiceVerdict(frag, { nowSeconds: NOW, mode: 'live', expectedChainId: 8453, pinnedSigners: [] }));
    expect(finalState.status).toBe('done');
    if (finalState.status === 'done') {
      expect(finalState.result.parsed).toBe(true);
      if (finalState.result.parsed) {
        expect(finalState.result.verdict.ok).toBe(false);
        expect(finalState.result.verdict.mayShowVerifiedSeller).toBe(false);
        expect(finalState.result.verdict.blockers).toContain('chain-mismatch');
        expect(finalState.result.verdict.blockers).toContain('test-invoice-in-live-mode');
      }
    }
  });
});

describe('Qualification review fixes (QUAL-01..QUAL-06)', () => {
  it('QUAL-01: non-function globalThis.fetch throws SdkConfigError without emitting NETWORK', async () => {
    const orig = (globalThis as { fetch?: unknown }).fetch;
    try {
      for (const badFetch of [null, 123, {}]) {
        (globalThis as { fetch?: unknown }).fetch = badFetch;
        const events: SdkEvent[] = [];
        const emitter = new TypedEmitter();
        emitter.on((e) => void events.push(e));
        const api = createMerchantApi({
          baseUrl: 'https://m.example.test',
          fetch: undefined,
          apiKey: undefined,
          nowMs: () => 0,
          emitter,
        });
        await expect(api.health()).rejects.toBeInstanceOf(SdkConfigError);
        expect(events).toEqual([]);
      }
    } finally {
      (globalThis as { fetch?: unknown }).fetch = orig;
    }
  });

  it('QUAL-02: cancels open response body stream on non-2xx, post-fetch abort, malformed response, and throwing content-length getter', async () => {
    const makeStream = () => {
      let canceled = false;
      const stream = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            controller.enqueue(new Uint8Array([0x7b, 0x7d]));
          },
          cancel() {
            canceled = true;
          },
        },
        { highWaterMark: 0 },
      );
      return { stream, isCanceled: () => canceled };
    };

    // 1) Non-2xx response
    const s1 = makeStream();
    const api1 = createMerchantApi({
      baseUrl: 'https://m.example.test',
      fetch: () => Promise.resolve(new Response(s1.stream, { status: 500 })),
      apiKey: undefined,
      nowMs: () => 0,
      emitter: new TypedEmitter(),
    });
    await expect(api1.health()).rejects.toBeInstanceOf(SdkHttpError);
    expect(s1.isCanceled()).toBe(true);

    // 2) Post-fetch abort
    const s2 = makeStream();
    const ac = new AbortController();
    const api2 = createMerchantApi({
      baseUrl: 'https://m.example.test',
      fetch: () => {
        ac.abort();
        return Promise.resolve(new Response(s2.stream, { status: 200 }));
      },
      apiKey: undefined,
      nowMs: () => 0,
      emitter: new TypedEmitter(),
    });
    await expect(api2.health({ signal: ac.signal })).rejects.toBeInstanceOf(SdkAbortedError);
    expect(s2.isCanceled()).toBe(true);

    // 3) Malformed response object with open body stream
    const s3 = makeStream();
    const api3 = createMerchantApi({
      baseUrl: 'https://m.example.test',
      fetch: () =>
        Promise.resolve({
          status: 999,
          ok: true,
          body: s3.stream,
          text: () => Promise.resolve('{}'),
        } as unknown as Awaited<ReturnType<FetchLike>>),
      apiKey: undefined,
      nowMs: () => 0,
      emitter: new TypedEmitter(),
    });
    await expect(api3.health()).rejects.toBeInstanceOf(SdkResponseError);
    expect(s3.isCanceled()).toBe(true);

    // 4) Throwing headers.get('content-length') with open body stream
    const s4 = makeStream();
    const api4 = createMerchantApi({
      baseUrl: 'https://m.example.test',
      fetch: () =>
        Promise.resolve({
          status: 200,
          ok: true,
          headers: {
            get: () => {
              throw new Error('header failure');
            },
          },
          body: s4.stream,
          text: () => Promise.resolve('{}'),
        } as unknown as Awaited<ReturnType<FetchLike>>),
      apiKey: undefined,
      nowMs: () => 0,
      emitter: new TypedEmitter(),
    });
    await expect(api4.health()).rejects.toBeInstanceOf(SdkResponseError);
    expect(s4.isCanceled()).toBe(true);
  });

  it('QUAL-03: aborting signal cancels a stalled reader.read() immediately and rejects with SdkAbortedError', async () => {
    const ac = new AbortController();
    let canceled = false;
    const stalledStream = new ReadableStream<Uint8Array>({
      pull() {
        return new Promise<void>(() => {
          // Never resolves unless canceled.
        });
      },
      cancel() {
        canceled = true;
      },
    });
    const events: SdkEvent[] = [];
    const emitter = new TypedEmitter();
    emitter.on((e) => void events.push(e));
    const api = createMerchantApi({
      baseUrl: 'https://m.example.test',
      fetch: () => Promise.resolve(new Response(stalledStream, { status: 200 })),
      apiKey: undefined,
      nowMs: () => 10,
      emitter,
    });
    const pending = api.health({ signal: ac.signal });
    setTimeout(() => ac.abort(), 15);
    await expect(pending).rejects.toBeInstanceOf(SdkAbortedError);
    expect(canceled).toBe(true);
    expect(events.filter((e) => e.type === 'http.error' && e.errorCode === 'ABORTED')).toHaveLength(1);
  }, 1500);

  it('QUAL-04: parseInvoiceLink reads options.pinnedSigners once against getter TOCTOU', async () => {
    const signed = signInvoiceWith(buildInvoice(input(), testRng()), SIGNING_KEY);
    const frag = await encodeInvoiceLink(signed);
    let reads = 0;
    const opts: ParseOptions = {};
    Object.defineProperty(opts, 'pinnedSigners', {
      enumerable: true,
      get() {
        reads++;
        return reads === 1 ? [SIGNER] : undefined;
      },
    });
    const parsed = await parseInvoiceLink(frag, opts);
    expect(reads).toBe(1);
    expect(parsed.trust).toBe('trusted-seller');
  });

  it('QUAL-05: verifyInvoice snapshots parsed fields once against getter TOCTOU and rejects array quote', async () => {
    const signed = signInvoiceWith(buildInvoice(input(), testRng()), SIGNING_KEY);
    const frag = await encodeInvoiceLink(signed);
    const good = await parseInvoiceLink(frag);

    let expiryReads = 0;
    let sigReads = 0;
    const forgedInvoice = { ...good.invoice };
    Object.defineProperty(forgedInvoice, 'expiresAt', {
      enumerable: true,
      get() {
        expiryReads++;
        return expiryReads === 1 ? NOW + 3600 : NaN;
      },
    });
    const forgedVerification = {};
    Object.defineProperty(forgedVerification, 'signatureValid', {
      enumerable: true,
      get() {
        sigReads++;
        return sigReads > 1;
      },
    });
    const forgedParsed = {
      ...good,
      invoice: forgedInvoice,
      verification: forgedVerification,
    } as ParsedInvoice;

    const v = verifyInvoice(forgedParsed, { nowSeconds: NOW });
    expect(expiryReads).toBe(1);
    expect(sigReads).toBe(1);
    expect(v.expired).toBe(false);
    expect(v.signature).toBe('invalid');
    expect(v.ok).toBe(false);
    expect(v.blockers).toEqual(['invalid-signature']);

    const arrayQuote = Object.assign([], { expiresAt: NOW + 3600 });
    expect(() =>
      verifyInvoice({ ...good, invoice: { ...good.invoice, quote: arrayQuote as unknown as typeof good.invoice.quote } }, { nowSeconds: NOW }),
    ).toThrow(SdkInputError);
  });

  it('QUAL-06: useInvoiceVerdict reads pinnedSigners elements once so dependency key and verified snapshot match', async () => {
    const { react, render } = fakeReact();
    const hooks = createReactHooks(react);
    const signed = signInvoiceWith(buildInvoice(input(), testRng()), SIGNING_KEY);
    const frag = await encodeInvoiceLink(signed);
    const other = `02${'22'.repeat(32)}`;
    let elementReads = 0;
    const getterPins: string[] = [];
    Object.defineProperty(getterPins, 0, {
      enumerable: true,
      configurable: true,
      get() {
        elementReads++;
        return elementReads === 1 ? SIGNER : other;
      },
    });
    getterPins.length = 1;

    render(() => hooks.useInvoiceVerdict(frag, { nowSeconds: NOW, pinnedSigners: getterPins }));
    await tick();
    expect(elementReads).toBe(1);
    const settled = render(() => hooks.useInvoiceVerdict(frag, { nowSeconds: NOW, pinnedSigners: [SIGNER] }));
    expect(settled.status === 'done' && settled.result.parsed && settled.result.verdict.mayShowVerifiedSeller).toBe(true);
  });
});
