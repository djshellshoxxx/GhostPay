import { describe, expect, it } from 'vitest';
import type { NewInvoice, ParseOptions, ParsedInvoice, SignedInvoice } from '@ghostpay/invoice-schema';
import { buildInvoice, encodeInvoiceLink, invoiceBuilder, parseInvoiceLink, signInvoiceWith } from './builder.js';
import { createClient, type ClientOptions } from './client.js';
import { SdkConfigError, SdkInputError, SdkInvoiceError } from './errors.js';
import { TypedEmitter, type SdkEvent } from './events.js';
import { NOW, SIGNER, SIGNING_KEY, input, testRng } from './fixtures.testutil.js';
import type { FetchLike } from './merchant.js';
import { createReactHooks, type ReactLike, type VerdictState } from './react.js';
import { TEST_MEMO_PREFIX, verifyFragment, verifyInvoice } from './verify.js';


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

describe('SDK hardening regressions (ported from donor PR 1029, non-merchant)', () => {
  it('encodeInvoiceLink rejects non-loopback http and allows loopback http', async () => {
    const signed = signInvoiceWith(buildInvoice(input(), testRng()), SIGNING_KEY);
    for (const bad of ['http://pay.example.test/p', 'http://localhost.evil.test/p', 'http://0.0.0.0:8080/p', 'http://[::ffff:127.0.0.1]/p']) {
      await expect(encodeInvoiceLink(signed, { baseUrl: bad })).rejects.toBeInstanceOf(SdkInputError);
    }
    for (const ok of ['http://localhost:5173/pay', 'http://127.0.0.1:8080/pay', 'http://[::1]:8080/pay']) {
      expect((await encodeInvoiceLink(signed, { baseUrl: ok })).startsWith(`${ok}#gpi=v1.`)).toBe(true);
    }
  });

  it('encodeInvoiceLink rejects empty ?/#, empty userinfo, whitespace, control chars, non-strings', async () => {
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
      await expect(encodeInvoiceLink(signed, { baseUrl: bad as string })).rejects.toBeInstanceOf(SdkInputError);
    }
  });

  it('parseInvoiceLink and client.verify reject unsafe link prefixes', async () => {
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
      // A trailing-space fragment passes the prefix check and fails closed in the schema parser instead.
      await expect(parseInvoiceLink(bad)).rejects.toBeInstanceOf(bad === `${frag} ` ? SdkInvoiceError : SdkInputError);
      expect(await client.invoices.verify(bad)).toEqual({ parsed: false, invoiceCode: bad === `${frag} ` ? 'BASE64URL' : 'FRAGMENT_FORMAT', verdict: undefined });
    }
    expect(events.filter((e) => e.type === 'invoice.rejected')).toHaveLength(dangerous.length);
    for (const good of [frag, `https://pay.example.test/p${frag}`, `http://localhost:3000/p${frag}`]) {
      expect((await parseInvoiceLink(good)).trust).toBe('valid-signature');
      const verified = await client.invoices.verify(good);
      expect(verified.parsed && verified.verdict.ok).toBe(true);
    }
  });

  it('rejects WHATWG slash/backslash normalization bypasses and keeps valid URLs', async () => {
    const signed = signInvoiceWith(buildInvoice(input(), testRng()), SIGNING_KEY);
    const frag = await encodeInvoiceLink(signed);
    const client = createClient({ now: () => NOW * 1000 });
    for (const bad of [
      'https:///@example.com/pay',
      'https://\\@example.com/pay',
      'https:/@example.com/pay',
      'https:@example.com/pay',
      'https:\\\\@example.com/pay',
      'https:///:@example.com/pay',
      'https://pay.example.com\\@evil.com',
      'https:///example.com/pay',
      'https:example.com/pay',
    ]) {
      await expect(encodeInvoiceLink(signed, { baseUrl: bad })).rejects.toBeInstanceOf(SdkInputError);
      await expect(parseInvoiceLink(`${bad}${frag}`)).rejects.toBeInstanceOf(SdkInputError);
      expect(await client.invoices.verify(`${bad}${frag}`)).toEqual({ parsed: false, invoiceCode: 'FRAGMENT_FORMAT', verdict: undefined });
    }
    for (const okBase of ['HTTPS://pay.example.test/p', 'http://[::1]:8080/pay', 'https://pay.example.test/@handle']) {
      const link = await encodeInvoiceLink(signed, { baseUrl: okBase });
      expect((await parseInvoiceLink(link)).trust).toBe('valid-signature');
    }
    const queryLink = `https://pay.example.test/pay?email=a@b.com${frag}`;
    expect((await parseInvoiceLink(queryLink)).trust).toBe('valid-signature');
    const qv = await client.invoices.verify(queryLink);
    expect(qv.parsed && qv.verdict.ok).toBe(true);
  });

  it('verify fails closed on invalid mode and expectedChainId', async () => {
    const signed = signInvoiceWith(buildInvoice(input({ chainId: 31337, memo: `${TEST_MEMO_PREFIX}x` }), testRng()), SIGNING_KEY);
    const frag = await encodeInvoiceLink(signed);
    const parsed = await parseInvoiceLink(frag);
    for (const badMode of ['LIVE', 'prod', '', null, 42]) {
      expect(() => verifyInvoice(parsed, { nowSeconds: NOW, mode: badMode as 'live' })).toThrow(SdkInputError);
      await expect(verifyFragment(frag, { nowSeconds: NOW, mode: badMode as 'live' })).rejects.toBeInstanceOf(SdkInputError);
      await expect(verifyFragment('', { nowSeconds: NOW, mode: badMode as 'live' })).rejects.toBeInstanceOf(SdkInputError);
    }
    for (const badChain of [0, -1, 1.5, NaN, Infinity, '8453']) {
      expect(() => verifyInvoice(parsed, { nowSeconds: NOW, expectedChainId: badChain as number })).toThrow(SdkInputError);
      await expect(verifyFragment(frag, { nowSeconds: NOW, expectedChainId: badChain as number })).rejects.toBeInstanceOf(SdkInputError);
    }
    await expect(verifyFragment('', { nowSeconds: NaN })).rejects.toBeInstanceOf(SdkInvoiceError);
    await expect(verifyFragment('', { nowSeconds: -1 })).rejects.toBeInstanceOf(SdkInvoiceError);
    expect(() => verifyInvoice(parsed, null as unknown as { nowSeconds: number })).toThrow(SdkInputError);
    await expect(verifyFragment(frag, null as unknown as { nowSeconds: number })).rejects.toBeInstanceOf(SdkInputError);
  });

  it('rejects truthy-coerced flags and corrupt parsed invoices; freezes verdict arrays', async () => {
    const signed = signInvoiceWith(buildInvoice(input(), testRng()), SIGNING_KEY);
    const frag = await encodeInvoiceLink(signed);
    const good = await parseInvoiceLink(frag);
    const truthyForged = {
      ...good,
      encrypted: 'false' as unknown as boolean,
      verification: { signatureValid: 'false' as unknown as boolean, signerPinned: 'false' as unknown as boolean },
      trust: 'trusted-seller' as const,
    };
    const v = verifyInvoice(truthyForged, { nowSeconds: NOW });
    expect(v.ok).toBe(false);
    expect(v.trust).toBe('invalid-signature');
    expect(v.mayShowVerifiedSeller).toBe(false);
    expect(v.blockers).toEqual(['invalid-signature']);
    expect(v.warnings.map((x) => x.code)).toContain('unencrypted-private-part');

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
    for (const bp of badParsed) expect(() => verifyInvoice(bp as ParsedInvoice, { nowSeconds: NOW })).toThrow(SdkInputError);

    const r1 = await verifyFragment(frag, { nowSeconds: NOW, pinnedSigners: [SIGNER, 123 as unknown as string] });
    const r2 = await verifyFragment(frag, { nowSeconds: NOW, pinnedSigners: [123 as unknown as string, SIGNER] });
    expect(r1).toEqual({ parsed: false, invoiceCode: 'UNKNOWN', verdict: undefined });
    expect(r2).toEqual({ parsed: false, invoiceCode: 'UNKNOWN', verdict: undefined });

    const client = createClient({ now: () => (NOW + 7200) * 1000 });
    client.on((e) => {
      if (e.type === 'invoice.verified') (e.blockers as string[]).length = 0;
    });
    const res = await client.invoices.verify(frag);
    expect(res.parsed).toBe(true);
    if (res.parsed) {
      expect(res.verdict.blockers).toEqual(['invoice-expired']);
      expect(Object.isFrozen(res.verdict.blockers)).toBe(true);
      expect(Object.isFrozen(res.verdict.warnings)).toBe(true);
    }
  });

  it('invoiceBuilder snapshots nested input and rejects non-object arguments', async () => {
    const mutable = input();
    const base = invoiceBuilder(mutable);
    (mutable.fiat as { minorUnits: string }).minorUnits = '999999';
    (mutable.quote as { maxSlippageBps: number }).maxSlippageBps = 9999;
    (mutable.tax as { minorUnits: string }).minorUnits = '99999';
    (mutable.lineItems as unknown as { unitMinorUnits: string }[])[0]!.unitMinorUnits = '1';
    (mutable.lineItems as unknown as { description: string; quantity: string; unitMinorUnits: string }[]).push({ description: 'Injected', quantity: '1', unitMinorUnits: '1' });
    const built = base.build(testRng());
    expect(built.fiat.minorUnits).toBe('12345');
    expect(built.quote.maxSlippageBps).toBe(50);
    expect(built.tax.minorUnits).toBe('345');
    expect(built.lineItems).toHaveLength(1);
    expect(built.lineItems[0]?.unitMinorUnits).toBe('5000');

    const patch = { fiat: { currency: 'EUR', minorUnits: '2000' } };
    const derived = base.with(patch);
    patch.fiat.minorUnits = '1';
    expect(derived.build(testRng()).fiat).toEqual({ currency: 'EUR', minorUnits: '2000' });

    expect(() => buildInvoice(null as unknown as NewInvoice)).toThrow(SdkInvoiceError);
    expect(() => invoiceBuilder(null as unknown as Partial<NewInvoice>)).toThrow(SdkInvoiceError);
    expect(() => invoiceBuilder('abc' as unknown as Partial<NewInvoice>)).toThrow(SdkInvoiceError);
    expect(() => invoiceBuilder(input()).with(null as unknown as Partial<NewInvoice>)).toThrow(SdkInvoiceError);
    await expect(encodeInvoiceLink(null as unknown as SignedInvoice)).rejects.toBeInstanceOf(SdkInvoiceError);
    const signed = signInvoiceWith(buildInvoice(input(), testRng()), SIGNING_KEY);
    await expect(encodeInvoiceLink(signed, null as unknown as Record<string, never>)).rejects.toBeInstanceOf(SdkInputError);
  });

  it('useInvoiceVerdict detects colliding pin lists and handles non-array pins', async () => {
    const { react, render } = fakeReact();
    const hooks = createReactHooks(react);
    const signed = signInvoiceWith(buildInvoice(input(), testRng()), SIGNING_KEY);
    const frag = await encodeInvoiceLink(signed);
    const other = `02${'11'.repeat(32)}`;
    const use = (pins: readonly string[] | undefined): VerdictState =>
      render(() => hooks.useInvoiceVerdict(frag, { nowSeconds: NOW, ...(pins === undefined ? {} : { pinnedSigners: pins }) }));
    use([SIGNER, other]);
    await tick();
    const trusted = use([SIGNER, other]);
    expect(trusted.status === 'done' && trusted.result.parsed && trusted.result.verdict.mayShowVerifiedSeller).toBe(true);
    use([`${SIGNER},${other}`]);
    await tick();
    const revoked = use([`${SIGNER},${other}`]);
    expect(revoked.status === 'done' && revoked.result.parsed && revoked.result.verdict.mayShowVerifiedSeller).toBe(false);
    const badPins = { not: 'an array' } as unknown as readonly string[];
    expect(() => use(badPins)).not.toThrow();
    await tick();
    const failed = use(badPins);
    expect(failed.status === 'done' && failed.result).toEqual({ parsed: false, invoiceCode: 'UNKNOWN', verdict: undefined });
    expect(() => createReactHooks(null as unknown as ReactLike)).toThrow(SdkConfigError);
    expect(() => createReactHooks({} as unknown as ReactLike)).toThrow(SdkConfigError);
  });

  it('client.toLink emits encrypted true for passphrase links without leaking the passphrase', async () => {
    const events: SdkEvent[] = [];
    const client = createClient({ now: () => NOW * 1000, onEvent: (e) => void events.push(e) });
    const signed = client.invoices.sign(client.invoices.build(input(), testRng()), SIGNING_KEY);
    const secretPass = 'correct-horse-battery-staple-42';
    await client.invoices.toLink(signed, { passphrase: secretPass, scryptN: 32768, rng: testRng() });
    const linked = events.find((e) => e.type === 'invoice.linked');
    expect(linked?.type === 'invoice.linked' && linked.encrypted).toBe(true);
    expect(JSON.stringify(events)).not.toContain(secretPass);
  });

  it('createClient and TypedEmitter.on fail closed on invalid types; builder rejects cycles', () => {
    expect(() => createClient(null as unknown as ClientOptions)).toThrow(SdkConfigError);
    expect(() => createClient({ now: 123 as unknown as () => number })).toThrow(SdkConfigError);
    expect(() => createClient({ fetch: 'nope' as unknown as FetchLike })).toThrow(SdkConfigError);
    expect(() => createClient({ onEvent: 'nope' as unknown as (e: SdkEvent) => void })).toThrow(SdkConfigError);
    expect(() => new TypedEmitter().on('not-a-fn' as unknown as (e: SdkEvent) => void)).toThrow(SdkInputError);
    const cyclic: Record<string, unknown> = { memo: 'x' };
    cyclic['self'] = cyclic;
    expect(() => invoiceBuilder(cyclic as Partial<NewInvoice>)).toThrow(SdkInvoiceError);
    expect(() => invoiceBuilder({ memo: new Date() as unknown as string }).build()).toThrow(SdkInvoiceError);
  });

  it('verifyFragment snapshots policy options against async mutation', async () => {
    const signed = signInvoiceWith(buildInvoice(input({ chainId: 31337, memo: `${TEST_MEMO_PREFIX}x` }), testRng()), SIGNING_KEY);
    const encryptedFrag = await encodeInvoiceLink(signed, { encrypt: true, rng: testRng() });
    const opts: { nowSeconds: number; mode: 'live' | 'test' | 'any'; expectedChainId: number; pinnedSigners: string[] } = {
      nowSeconds: NOW, mode: 'live', expectedChainId: 8453, pinnedSigners: [],
    };
    const pending = verifyFragment(encryptedFrag, opts);
    opts.mode = 'any';
    opts.expectedChainId = 31337;
    opts.pinnedSigners.push(SIGNER);
    const res = await pending;
    expect(res.parsed).toBe(true);
    if (res.parsed) {
      expect(res.verdict.ok).toBe(false);
      expect(res.verdict.mayShowVerifiedSeller).toBe(false);
      expect(res.verdict.blockers).toContain('chain-mismatch');
      expect(res.verdict.blockers).toContain('test-invoice-in-live-mode');
    }
  });

  it('parseInvoiceLink validates options and snapshots pins', async () => {
    const signed = signInvoiceWith(buildInvoice(input(), testRng()), SIGNING_KEY);
    const encryptedFrag = await encodeInvoiceLink(signed, { encrypt: true, rng: testRng() });
    for (const bad of [null, [], 'bad']) {
      await expect(parseInvoiceLink(encryptedFrag, bad as unknown as ParseOptions)).rejects.toBeInstanceOf(SdkInputError);
    }
    await expect(parseInvoiceLink(encryptedFrag, { pinnedSigners: {} as unknown as readonly string[] })).rejects.toBeInstanceOf(SdkInputError);
    await expect(parseInvoiceLink(encryptedFrag, { pinnedSigners: [SIGNER, 123 as unknown as string] })).rejects.toBeInstanceOf(SdkInputError);
    await expect(parseInvoiceLink(encryptedFrag, { pinnedSigners: [123 as unknown as string, SIGNER] })).rejects.toBeInstanceOf(SdkInputError);
    const pins: string[] = [];
    const pending = parseInvoiceLink(encryptedFrag, { pinnedSigners: pins });
    pins.push(SIGNER);
    expect((await pending).trust).toBe('valid-signature');
  });

  it('useInvoiceVerdict snapshots options at render time', async () => {
    const slots: unknown[] = [];
    const effects: { deps: readonly unknown[] | undefined; cleanup: void | (() => void) }[] = [];
    const pendingEffects: (() => void)[] = [];
    let si = 0;
    let ei = 0;
    const react: ReactLike = {
      useState<S>(initial: S | (() => S)) {
        const i = si++;
        if (!(i in slots)) slots[i] = typeof initial === 'function' ? (initial as () => S)() : initial;
        return [slots[i] as S, (v) => { slots[i] = typeof v === 'function' ? (v as (p: S) => S)(slots[i] as S) : v; }];
      },
      useEffect(effect, deps) {
        const i = ei++;
        const prev = effects[i];
        const changed = prev === undefined || deps === undefined || prev.deps === undefined || deps.some((d, k) => !Object.is(d, prev.deps?.[k]));
        if (!changed) return;
        pendingEffects.push(() => {
          if (typeof prev?.cleanup === 'function') prev.cleanup();
          effects[i] = { deps, cleanup: effect() };
        });
      },
    };
    const renderOnly = <T,>(fn: () => T): T => { si = 0; ei = 0; return fn(); };
    const hooks = createReactHooks(react);
    const signed = signInvoiceWith(buildInvoice(input({ chainId: 31337, memo: `${TEST_MEMO_PREFIX}x` }), testRng()), SIGNING_KEY);
    const frag = await encodeInvoiceLink(signed);
    const opts: { nowSeconds: number; mode: 'live' | 'test' | 'any'; expectedChainId: number; pinnedSigners: string[] } = {
      nowSeconds: NOW, mode: 'live', expectedChainId: 8453, pinnedSigners: [],
    };
    renderOnly(() => hooks.useInvoiceVerdict(frag, opts));
    opts.mode = 'any';
    opts.expectedChainId = 31337;
    opts.pinnedSigners.push(SIGNER);
    for (const e of pendingEffects.splice(0)) e();
    await tick();
    const finalState = renderOnly(() => hooks.useInvoiceVerdict(frag, { nowSeconds: NOW, mode: 'live', expectedChainId: 8453, pinnedSigners: [] }));
    expect(finalState.status).toBe('done');
    if (finalState.status === 'done' && finalState.result.parsed) {
      expect(finalState.result.verdict.ok).toBe(false);
      expect(finalState.result.verdict.mayShowVerifiedSeller).toBe(false);
      expect(finalState.result.verdict.blockers).toContain('chain-mismatch');
      expect(finalState.result.verdict.blockers).toContain('test-invoice-in-live-mode');
    }
  });
});
