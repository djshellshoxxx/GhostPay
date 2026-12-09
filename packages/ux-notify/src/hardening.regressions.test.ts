import { describe, expect, it } from 'vitest';
import {
  DEFAULT_CACHE_CONFIG,
  NotificationQueue,
  auditPrecache,
  classifyRequest,
  containsAddress,
  containsSensitive,
  decideUpdate,
  dueNotificationInputs,
  generateManifest,
  hasSensitiveQuery,
  hasUnsafeTextChars,
  hasUrlCredentials,
  intIn,
  isRecord,
  isReminderDue,
  maskAddress,
  obsoleteCaches,
  onlyKeys,
  parseSnapshot,
  parseVersion,
  planFallback,
  reminderToNotificationInput,
  renderRecord,
  replaceLoneSurrogates,
  sanitizeLabel,
  shouldStoreResponse,
  validateManifest,
  validateParams,
  validateScheduledReminder,
  type NotificationRecord,
  type ScheduledReminder,
} from './index.js';

const ORIGIN = 'https://app.example';
const cfg = { origin: ORIGIN, ...DEFAULT_CACHE_CONFIG };
const JWS = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dGVzdHNpZ25hdHVyZTEyMzQ1Ng';

function withProtoProps(props: Record<string, unknown>, fn: () => void): void {
  const backup: Array<[string, PropertyDescriptor | undefined]> = [];
  try {
    for (const [k, v] of Object.entries(props)) {
      backup.push([k, Object.getOwnPropertyDescriptor(Object.prototype, k)]);
      Object.defineProperty(Object.prototype, k, {
        value: v,
        writable: true,
        enumerable: false,
        configurable: true,
      });
    }
    fn();
  } finally {
    for (const [k, desc] of backup.reverse()) {
      if (desc === undefined) {
        delete (Object.prototype as Record<string, unknown>)[k];
      } else {
        Object.defineProperty(Object.prototype, k, desc);
      }
    }
  }
}

describe('common hardening regressions', () => {
  it('isRecord rejects non-plain objects and catches Proxy getPrototypeOf traps', () => {
    expect(isRecord(Object.create(null))).toBe(true);
    expect(isRecord({})).toBe(true);
    expect(isRecord(new Date())).toBe(false);
    expect(isRecord(new Map())).toBe(false);
    expect(isRecord(new Set())).toBe(false);
    expect(isRecord(/abc/)).toBe(false);
    expect(isRecord(new Uint8Array(4))).toBe(false);
    expect(isRecord(Object.create({ inherited: 1 }))).toBe(false);

    const badProtoProxy = new Proxy(
      {},
      {
        getPrototypeOf() {
          throw new Error('proto trap');
        },
      },
    );
    expect(isRecord(badProtoProxy)).toBe(false);
  });

  it('onlyKeys catches Proxy ownKeys traps without throwing', () => {
    const badOwnKeys = new Proxy(
      { a: 1 },
      {
        ownKeys() {
          throw new Error('ownKeys trap');
        },
      },
    );
    expect(onlyKeys(badOwnKeys, ['a'])).toBe(false);
  });
});

describe('redact hardening regressions', () => {
  it('detects stealth meta-addresses, uppercase 0X, underscore-adjacent hashes, and xpubs', () => {
    expect(containsAddress(`st:eth:0x${'11'.repeat(66)}`)).toBe(true);
    expect(containsAddress(`ST:ETH:0X${'ab'.repeat(66)}`)).toBe(true);
    expect(containsAddress('st:eth:gp2:0x00')).toBe(true);
    expect(containsAddress(`0X${'ab'.repeat(20)}`)).toBe(true);
    expect(containsAddress('tx_deadbeefdeadbeefdeadbeef')).toBe(true);
    expect(containsAddress('to_bc1qxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx')).toBe(true);
    expect(containsAddress('pay_1BoatSLRHtKNngkdXEeobR76b53LETtpyT')).toBe(true);
    expect(
      containsAddress(
        'xpub6CUGRUonZSQ4TWtTMmzXdrXDtypWKiKrhko4egpiMZbpiaQL2jkwSB1icqYh2cfDfVxdx4df189oLKnC5fSwqPfgyP3hooxujYzAu3fDVmz',
      ),
    ).toBe(true);
  });

  it('detects JWTs with -/_/0, multi-space amounts, and avoids quadratic ReDoS', () => {
    expect(containsSensitive('tok eyJhbGciOiJIUzI1NiJ9.eyJhIjowfQ.sig_0-123456')).toBe(true);
    expect(containsSensitive('$  10')).toBe(true);
    expect(containsSensitive('10  €')).toBe(true);
    expect(containsSensitive('5  USDC')).toBe(true);

    const t0 = performance.now();
    expect(containsSensitive('1'.repeat(20_000))).toBe(true);
    // 20k consecutive digits triggers \b\d{3,}\b immediately; test non-digit-word ReDoS path too:
    const elapsed1 = performance.now() - t0;
    expect(elapsed1).toBeLessThan(100);

    // Classic polynomial ReDoS trigger for /\d[\d,_ ]*[.,]\d/: 20k '0's bounded by 'z' (no \b, non-hex, non-base58)
    const t1 = performance.now();
    expect(containsSensitive('z' + '0'.repeat(20_000) + 'z')).toBe(false);
    const elapsed2 = performance.now() - t1;
    expect(elapsed2).toBeLessThan(100);
  });

  it('fails closed on non-string runtime inputs without coercing toString()', () => {
    const evil = { toString: () => '0x1111111111111111111111111111111111111111' };
    expect(containsAddress(evil as never)).toBe(true);
    expect(containsAddress(null as never)).toBe(true);
    expect(containsSensitive(evil as never)).toBe(true);
    expect(maskAddress(evil as never)).toBe('••••');
    expect(maskAddress(undefined as never)).toBe('••••');
  });

  it('sanitizeLabel removes lone surrogates anywhere, extended bidi/format chars, trailing space after cut, and unsafe max', () => {
    expect(sanitizeLabel('a\uD800b')).toBe('a b');
    expect(sanitizeLabel('a\uDC00b')).toBe('a b');
    expect(sanitizeLabel('\uDC00\uD800')).toBe('');
    expect(sanitizeLabel('a\u061Cb\u00ADc\u2028d\u2029e\u2060f\uFEFFg')).toBe('a b c d e f g');
    expect(sanitizeLabel('a\u{E0001}\u{E0020}b')).toBe('a b');
    expect(sanitizeLabel('~'.repeat(38) + ' 🚀', 40)).toBe('~'.repeat(38));
    expect(sanitizeLabel('abcdef', -1)).toBe('');
    expect(sanitizeLabel('abcdef', Number.NaN)).toBe('');
    expect(sanitizeLabel('abcdef', Number.POSITIVE_INFINITY)).toBe('');
    expect(sanitizeLabel(null as never)).toBe('');
  });
});

describe('urlsafety hardening regressions', () => {
  it('blocks partial malformed percent-encoding, double-encoding, null-bytes, and delimiter bypasses', () => {
    expect(hasSensitiveQuery('?%74oken%ZZ=1')).toBe(true);
    expect(hasSensitiveQuery(`?v=${JWS.replaceAll('.', '%2E')}%ZZ`)).toBe(true);
    expect(hasSensitiveQuery('?%2574oken=1')).toBe(true);
    expect(hasSensitiveQuery('?tok%00en=1')).toBe(true);
    expect(hasSensitiveQuery('?page=1;token=abc')).toBe(true);
    expect(hasSensitiveQuery('?page=1#token=abc')).toBe(true);
    expect(hasSensitiveQuery(`?page=1#${JWS}`)).toBe(true);
    expect(hasSensitiveQuery(`#${JWS}`)).toBe(true);
  });

  it('blocks bare opaque tokens, JWEs, alg=none JWTs, Bearer values, stealth addresses, and non-strings', () => {
    expect(hasSensitiveQuery('?' + 'A'.repeat(32))).toBe(true);
    expect(hasSensitiveQuery(`?${JWS}`)).toBe(true);
    expect(hasSensitiveQuery('?v=eyJhbGciOiJub25lIn0.eyJhIjoxfQ.')).toBe(true);
    expect(hasSensitiveQuery('?v=eyJhbGciOiJIUzI1NiJ9.ek123456.iv123456.ct123456.tag123456')).toBe(true);
    expect(hasSensitiveQuery(`?v=Bearer%20${JWS}`)).toBe(true);
    expect(hasSensitiveQuery('?v=Bearer+' + 'A'.repeat(32))).toBe(true);
    expect(hasSensitiveQuery('?v=' + '0_'.repeat(16) + '%ZZ')).toBe(true);
    expect(hasSensitiveQuery('?v=prefix:' + 'A'.repeat(32))).toBe(true);
    expect(hasSensitiveQuery(`?dest=st:eth:0x${'11'.repeat(20)}`)).toBe(true);
    expect(hasSensitiveQuery(`?dest=0X${'11'.repeat(20)}`)).toBe(true);
    expect(hasSensitiveQuery(null as never)).toBe(true);
  });
});

describe('cache-policy hardening regressions', () => {
  it('rejects empty userinfo credentials, bare #, control chars, // paths, matrix API paths, and dangerous schemes', () => {
    expect(classifyRequest(cfg, { url: 'https://@app.example/assets/a-12345678.js', method: 'GET' }).reason).toBe(
      'invalid_url',
    );
    expect(classifyRequest(cfg, { url: 'https://:@app.example/assets/a-12345678.js', method: 'GET' }).reason).toBe(
      'invalid_url',
    );
    expect(classifyRequest(cfg, { url: 'https:@app.example/assets/a-12345678.js', method: 'GET' }).reason).toBe(
      'invalid_url',
    );
    expect(classifyRequest(cfg, { url: `${ORIGIN}/assets/a-12345678.js#`, method: 'GET' })).toMatchObject({
      cacheable: false,
      reason: 'has_fragment',
    });
    expect(classifyRequest(cfg, { url: `${ORIGIN}/assets/a-12345678.js\n`, method: 'GET' }).reason).toBe(
      'invalid_url',
    );
    expect(classifyRequest(cfg, { url: `${ORIGIN}//api/secret`, method: 'GET' }).cacheable).toBe(false);
    expect(classifyRequest(cfg, { url: `${ORIGIN}//api/secret`, method: 'GET' }).reason).toBe('invalid_url');
    expect(classifyRequest(cfg, { url: `${ORIGIN}/assets//a-12345678.js`, method: 'GET' }).cacheable).toBe(false);
    expect(classifyRequest(cfg, { url: `${ORIGIN}/api;v=1/secret`, method: 'GET' }).reason).toBe('api_path');
    expect(classifyRequest(cfg, { url: `${ORIGIN}/assets/a%00-12345678.js`, method: 'GET' }).reason).toBe(
      'invalid_url',
    );
    expect(classifyRequest(cfg, { url: `${ORIGIN}/assets/%252f/a-12345678.js`, method: 'GET' }).reason).toBe(
      'invalid_url',
    );
    expect(classifyRequest(cfg, { url: `blob:${ORIGIN}/uuid`, method: 'GET' }).reason).toBe('insecure_scheme');
    expect(classifyRequest(cfg, { url: 'javascript:alert(1)', method: 'GET' }).reason).toBe('insecure_scheme');
    expect(classifyRequest(cfg, { url: 'data:text/javascript,1', method: 'GET' }).reason).toBe('insecure_scheme');
    expect(classifyRequest(cfg, { url: 'file:///etc/passwd', method: 'GET' }).reason).toBe('insecure_scheme');
  });

  it('handles throwing getters, non-string url/method, sparse cfg arrays, and prototype pollution in classifyRequest', () => {
    const throwingReq = {
      get url() {
        throw new Error('boom');
      },
      method: 'GET',
    };
    expect(classifyRequest(cfg, throwingReq as never).cacheable).toBe(false);
    expect(
      classifyRequest(cfg, { url: { toString: () => `${ORIGIN}/assets/a-12345678.js` } as never, method: 'GET' })
        .cacheable,
    ).toBe(false);
    expect(classifyRequest(cfg, { url: `${ORIGIN}/assets/a-12345678.js`, method: null as never }).cacheable).toBe(false);

    const sparseCfg = { ...cfg, apiPrefixes: new Array<string>(2) };
    sparseCfg.apiPrefixes[0] = '/api';
    expect(classifyRequest(sparseCfg, { url: `${ORIGIN}/assets/a-12345678.js`, method: 'GET' }).cacheable).toBe(false);

    withProtoProps({ mode: 'navigate', requireContentHash: false }, () => {
      const d = classifyRequest(cfg, { url: `${ORIGIN}/assets/unhashed.js`, method: 'GET' });
      expect(d.cacheable).toBe(false);
      expect(d.offlineFallback).toBe(false);
      expect(d.reason).toBe('unhashed_asset');
    });
  });

  it('shouldStoreResponse fails closed on malformed Cache-Control/Vary/Content-Type, throwing getters, and proto pollution', () => {
    const okDecision = classifyRequest(cfg, { url: `${ORIGIN}/assets/index-3f9a8c1d.js`, method: 'GET' });
    const baseRes = { status: 200, type: 'basic' as const, contentType: 'text/javascript' };

    for (const cc of [
      'public; no-store',
      'public no-store',
      'public, must-revalidate',
      'public, proxy-revalidate',
      'public, max-age=0',
      's-maxage=0, public',
      'public\r\nX-Inject: 1',
    ]) {
      expect(shouldStoreResponse(okDecision, { ...baseRes, cacheControl: cc }), cc).toBe(false);
    }
    expect(shouldStoreResponse(okDecision, { ...baseRes, cacheControl: 123 as never })).toBe(false);
    expect(shouldStoreResponse(okDecision, { ...baseRes, vary: 'Cookie' })).toBe(false);
    expect(shouldStoreResponse(okDecision, { ...baseRes, vary: 'Accept-Encoding, Authorization' })).toBe(false);
    expect(shouldStoreResponse(okDecision, { ...baseRes, vary: 'x\r\n' })).toBe(false);
    expect(shouldStoreResponse(okDecision, { ...baseRes, contentType: 'text/javascript\r\n' })).toBe(false);

    const badRes = {
      status: 200,
      type: 'basic' as const,
      get contentType(): string {
        throw new Error('boom');
      },
    };
    expect(shouldStoreResponse(okDecision, badRes)).toBe(false);

    withProtoProps({ contentType: 'text/javascript', cacheable: true }, () => {
      expect(shouldStoreResponse(okDecision, { status: 200, type: 'basic' })).toBe(false);
      expect(
        shouldStoreResponse(
          { strategy: 'network-only', offlineFallback: false, reason: 'api_path' } as never,
          baseRes,
        ),
      ).toBe(false);
    });
  });

  it('auditPrecache, obsoleteCaches, parseVersion, decideUpdate, planFallback handle hostile inputs safely', () => {
    const sparsePaths = new Array<string>(2);
    sparsePaths[0] = '/offline.html';
    expect(auditPrecache(cfg, sparsePaths).length).toBeGreaterThan(0);

    const sparseExisting = new Array<string>(3);
    sparseExisting[0] = 'app-static-1.0.0';
    sparseExisting[2] = null as never;
    expect(obsoleteCaches(sparseExisting, '1.2.3')).toEqual(['app-static-1.0.0']);

    expect(parseVersion({ toString: () => '1.2.3' } as never)).toBeNull();

    const badUpdate = {
      runningVersion: '0.9.0',
      waitingVersion: '1.2.0',
      minSupportedVersion: '1.0.0',
      openClients: 1,
    };
    withProtoProps({ inSensitiveFlow: false }, () => {
      expect(decideUpdate(badUpdate as never)).toEqual({ action: 'invalid', reason: 'bad_input' });
    });

    expect(planFallback(null as never)).toBe('error');
  });
});

describe('manifest hardening regressions', () => {
  const validIcons = [
    { src: '/icons/192.png', sizes: '192x192', type: 'image/png' },
    { src: '/icons/512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
    { src: '/icons/mask.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
  ];
  const baseManifest = {
    id: '/',
    name: 'Wallet',
    short_name: 'Wallet',
    start_url: '/',
    scope: '/',
    display: 'standalone',
    background_color: '#ffffff',
    theme_color: '#000000',
    lang: 'en',
    dir: 'ltr',
    icons: validIcons,
  };

  it('rejects /icon.constructor via Object.hasOwn instead of Object.prototype lookup', () => {
    const issues = validateManifest({
      ...baseManifest,
      icons: [{ src: '/icon.constructor', sizes: '192x192', type: 'image/png' }, ...validIcons.slice(1)],
    });
    expect(issues).toContainEqual({ severity: 'error', path: 'icons[0].src', code: 'icon_extension' });
  });

  it('never throws on throwing getters, Proxy traps, or invalid generateManifest inputs', () => {
    const getterManifest = { ...baseManifest };
    Object.defineProperty(getterManifest, 'start_url', {
      enumerable: true,
      get() {
        throw new Error('boom');
      },
    });
    expect(() => validateManifest(getterManifest)).not.toThrow();
    expect(validateManifest(getterManifest).some((i) => i.severity === 'error')).toBe(true);

    const proxyManifest = new Proxy(baseManifest, {
      ownKeys() {
        throw new Error('ownKeys boom');
      },
    });
    expect(() => validateManifest(proxyManifest)).not.toThrow();
    expect(validateManifest(proxyManifest).some((i) => i.severity === 'error')).toBe(true);

    expect(() =>
      generateManifest({
        name: 'Wallet',
        shortName: 'Wallet',
        themeColor: '#000',
        backgroundColor: '#fff',
        icons: null as never,
      }),
    ).not.toThrow();
    expect(
      generateManifest({
        name: 'Wallet',
        shortName: 'Wallet',
        themeColor: '#000',
        backgroundColor: '#fff',
        icons: null as never,
      }).ok,
    ).toBe(false);
  });

  it('rejects sparse arrays in categories, icons, and shortcuts, and ignores prototype pollution', () => {
    const sparseCats = new Array<string>(2);
    sparseCats[0] = 'finance';
    expect(validateManifest({ ...baseManifest, categories: sparseCats })).toContainEqual({
      severity: 'error',
      path: 'categories',
      code: 'invalid_categories',
    });

    const sparseIcons = [...validIcons];
    sparseIcons.length = 4;
    expect(validateManifest({ ...baseManifest, icons: sparseIcons })).toContainEqual({
      severity: 'error',
      path: 'icons[3]',
      code: 'invalid_icon',
    });

    const sparseShortcuts = new Array(2);
    sparseShortcuts[0] = { name: 'Send', url: '/send' };
    expect(validateManifest({ ...baseManifest, shortcuts: sparseShortcuts })).toContainEqual({
      severity: 'error',
      path: 'shortcuts[1]',
      code: 'invalid_shortcut',
    });

    withProtoProps({ orientation: 'bogus', purpose: 'bogus', description: 123 }, () => {
      expect(validateManifest(baseManifest)).toEqual([]);
    });
  });

  it('rejects zero/leading-zero icon sizes, C1/bidi/lone-surrogate/control chars, double-encoded traversal, and blank shortcuts', () => {
    expect(
      validateManifest({
        ...baseManifest,
        icons: [{ src: '/icons/00.png', sizes: '00x00', type: 'image/png' }, ...validIcons.slice(1)],
      }),
    ).toContainEqual({ severity: 'error', path: 'icons[0].sizes', code: 'icon_sizes' });

    expect(
      validateManifest({
        ...baseManifest,
        icons: [{ src: '/icons/0192.png', sizes: '0192x0192', type: 'image/png' }, ...validIcons.slice(1)],
      }),
    ).toContainEqual({ severity: 'error', path: 'icons[0].sizes', code: 'icon_sizes' });

    expect(validateManifest({ ...baseManifest, name: 'Wallet\u202e' })).toContainEqual({
      severity: 'error',
      path: 'name',
      code: 'invalid_name',
    });
    expect(validateManifest({ ...baseManifest, short_name: '\u200b' })).toContainEqual({
      severity: 'error',
      path: 'short_name',
      code: 'invalid_short_name',
    });
    expect(validateManifest({ ...baseManifest, description: 'ok\uD800' })).toContainEqual({
      severity: 'error',
      path: 'description',
      code: 'invalid_description',
    });
    expect(validateManifest({ ...baseManifest, shortcuts: [{ name: '   ', url: '/send' }] })).toContainEqual({
      severity: 'error',
      path: 'shortcuts[0]',
      code: 'invalid_shortcut',
    });
    expect(validateManifest({ ...baseManifest, start_url: '/a/%252e%252e/b' })).toContainEqual({
      severity: 'error',
      path: 'start_url',
      code: 'path_traversal',
    });
    expect(validateManifest({ ...baseManifest, start_url: '/a\u0085b' })).toContainEqual({
      severity: 'error',
      path: 'start_url',
      code: 'invalid_url',
    });
    expect(validateManifest({ ...baseManifest, start_url: '/a\uD800b' })).toContainEqual({
      severity: 'error',
      path: 'start_url',
      code: 'invalid_url',
    });
  });
});

describe('notification hardening regressions', () => {
  it('validateParams resists throwing getters, TOCTOU double-reads, prototype pollution, and stealth/0X labels', () => {
    let reads = 0;
    const toctou = {
      get amount() {
        reads += 1;
        return reads <= 2 ? '12.50' : '<script>evil</script>';
      },
    };
    const res = validateParams(toctou);
    expect(res).toEqual({ ok: true, value: { amount: '12.50' } });
    expect(reads).toBe(1);

    const throwing = {
      get label() {
        throw new Error('boom');
      },
    };
    expect(validateParams(throwing)).toEqual({ ok: false, error: 'params_shape' });

    withProtoProps({ amount: '999', address: '0x1111111111111111111111111111111111111111' }, () => {
      expect(validateParams({})).toEqual({ ok: true, value: {} });
    });

    expect(validateParams({ label: 'st:eth:0x11111111' })).toEqual({ ok: true, value: {} });
    expect(validateParams({ label: `0X${'11'.repeat(20)}` })).toEqual({ ok: true, value: {} });
    expect(validateParams({ label: 'a\uD800b' })).toEqual({ ok: true, value: { label: 'a b' } });
  });

  it('prevents silent privacy downgrade via prototype pollution or non-boolean discreet / invalid surface', () => {
    withProtoProps({ discreet: false, lockScreenLabel: 'Inbox' }, () => {
      const q = new NotificationQueue({ now: () => 1_700_000_000_000 });
      expect(q.discreet).toBe(true);
      q.push({
        kind: 'payment_received',
        dedupeKey: 'k1',
        params: { amount: '50', asset: 'USDC', label: 'Alice' },
      });
      const v = q.list('inapp')[0]!;
      expect(v.redacted).toBe(true);
      expect(v.body).not.toContain('50');
      expect(q.list('lockscreen')[0]!.title).toBe('Notification');
    });

    const q = new NotificationQueue({ now: () => 1_700_000_000_000, discreet: false });
    q.setDiscreet(undefined as never);
    expect(q.discreet).toBe(true);

    const rec: NotificationRecord = {
      id: 'n1',
      kind: 'payment_received',
      dedupeKeys: ['k'],
      priority: 'normal',
      params: { amount: '99.99', asset: 'ETH', address: `0x${'22'.repeat(20)}`, label: 'Secret' },
      count: 1,
      createdAt: 1000,
      updatedAt: 1000,
      expiresAt: 2000,
      read: false,
      alerted: false,
    };
    const vDiscreet = renderRecord(rec, 'inapp', undefined as never, 'Notification');
    expect(vDiscreet.redacted).toBe(true);
    expect(vDiscreet.body).not.toContain('99.99');

    const vUnknownSurface = renderRecord(rec, 'toast' as never, false, 'Notification');
    expect(vUnknownSurface.surface).toBe('lockscreen');
    expect(vUnknownSurface.redacted).toBe(true);
    expect(vUnknownSurface.body).not.toContain('99.99');

    const vBadKind = renderRecord({ ...rec, kind: 'toString' as never }, 'inapp', false, 'Notification');
    expect(vBadKind.redacted).toBe(true);
    expect(vBadKind.body).not.toContain('99.99');
  });

  it('setQuietHours, push, and clock handling resist invalid timestamps, TOCTOU, and NaN clock wipe', () => {
    const clock = { t: 1_700_000_000_000 };
    const q = new NotificationQueue({ now: () => clock.t });
    expect(q.setQuietHours(undefined as never)).toBe(false);

    let minuteReads = 0;
    const toctouQuiet = {
      get startMinute() {
        minuteReads += 1;
        return minuteReads === 1 ? 600 : Number.NaN;
      },
      endMinute: 660,
      utcOffsetMinutes: 0,
    };
    expect(q.setQuietHours(toctouQuiet)).toBe(true);
    clock.t = Date.UTC(2024, 0, 1, 10, 30);
    expect(q.isQuietNow()).toBe(true);

    // Invalid clock does NOT wipe existing records in purgeExpired and fails closed in push / isQuietNow
    expect(q.push({ kind: 'payment_received', dedupeKey: 'keep' }).outcome).toBe('added');
    clock.t = Number.NaN;
    expect(q.purgeExpired()).toBe(0);
    expect(q.snapshot().records).toHaveLength(1);
    expect(q.isQuietNow()).toBe(true);
    expect(q.push({ kind: 'payment_received', dedupeKey: 'bad-clock' })).toEqual({
      outcome: 'rejected',
      reason: 'clock',
    });

    clock.t = -1;
    expect(q.push({ kind: 'payment_received', dedupeKey: 'neg-clock' })).toEqual({
      outcome: 'rejected',
      reason: 'clock',
    });

    clock.t = 1_700_000_000_000;
    let pushReads = 0;
    const toctouInput = {
      kind: 'sync_issue' as const,
      get dedupeKey() {
        pushReads += 1;
        return pushReads === 1 ? 'safe_key' : 'bad key!!';
      },
    };
    expect(q.push(toctouInput)).toMatchObject({ outcome: 'added' });
    expect(pushReads).toBe(1);
    expect(q.snapshot().records.find((r) => r.dedupeKeys.includes('bad key!!'))).toBeUndefined();
  });

  it('parseSnapshot and restore reject sparse dedupeKeys, n0/n01 ids, seq overflow, and purge expired before slicing', () => {
    const t = 1_700_000_000_000;
    const q = new NotificationQueue({ now: () => t });
    q.push({ kind: 'sync_issue', dedupeKey: 'a' });
    const snap = q.snapshot();
    const rec = snap.records[0]!;

    const sparseKeys = new Array<string>(2);
    sparseKeys[0] = 'a';
    expect(parseSnapshot({ ...snap, records: [{ ...rec, dedupeKeys: sparseKeys }] }).ok).toBe(false);
    expect(parseSnapshot({ ...snap, records: [{ ...rec, id: 'n0' }] }).ok).toBe(false);
    expect(parseSnapshot({ ...snap, records: [{ ...rec, id: 'n01' }] }).ok).toBe(false);
    expect(parseSnapshot({ v: 1, seq: Number.MAX_SAFE_INTEGER, records: [] }).ok).toBe(false);

    // Expired tail record must not displace a live record when truncating to maxSize
    const src = new NotificationQueue({ now: () => t });
    src.push({ kind: 'sync_issue', dedupeKey: 'live1', ttlMs: 10_000 });
    src.push({ kind: 'sync_issue', dedupeKey: 'live2', ttlMs: 10_000 });
    src.push({ kind: 'sync_issue', dedupeKey: 'expired_tail', ttlMs: 10 });
    const dst = new NotificationQueue({ now: () => t + 100, maxSize: 2 });
    expect(dst.restore(src.snapshot())).toEqual({ ok: true, value: 2 });
  });
});

describe('reminder-bridge hardening regressions', () => {
  it('validateScheduledReminder single-reads accessors, ignores proto pollution, and normalizes -0', () => {
    let idReads = 0;
    let dueReads = 0;
    const input = {
      v: 1,
      get id() {
        idReads += 1;
        return idReads === 1 ? 'rent-1' : '../evil';
      },
      get dueAtMs() {
        dueReads += 1;
        return dueReads === 1 ? 1000 : -999;
      },
    };
    const res = validateScheduledReminder(input);
    expect(res).toEqual({ ok: true, value: { v: 1, id: 'rent-1', dueAtMs: 1000 } });
    expect(idReads).toBe(1);
    expect(dueReads).toBe(1);

    withProtoProps({ priority: 'critical', graceMs: 1000, amount: '99' }, () => {
      expect(validateScheduledReminder({ v: 1, id: 'a', dueAtMs: 0 })).toEqual({
        ok: true,
        value: { v: 1, id: 'a', dueAtMs: 0 },
      });
    });

    const negZero = validateScheduledReminder({ v: 1, id: 'a', dueAtMs: -0, graceMs: -0 });
    expect(negZero.ok).toBe(true);
    if (negZero.ok) {
      expect(Object.is(negZero.value.dueAtMs, 0)).toBe(true);
      expect(Object.is(negZero.value.graceMs, 0)).toBe(true);
    }
  });

  it('isReminderDue and reminderToNotificationInput reject NaN/Infinity/negative timestamps, TOCTOU, and fractional ttlMs', () => {
    const valid: ScheduledReminder = { v: 1, id: 'r1', dueAtMs: 1000, graceMs: 5000 };
    expect(isReminderDue(valid, Number.NaN)).toBe(false);
    expect(isReminderDue(valid, Number.POSITIVE_INFINITY)).toBe(false);
    expect(isReminderDue(valid, -1)).toBe(false);
    expect(isReminderDue({ v: 1, id: 'bad', dueAtMs: Number.POSITIVE_INFINITY }, Number.POSITIVE_INFINITY)).toBe(
      false,
    );
    expect(isReminderDue({ v: 1, id: 'bad', dueAtMs: 0, graceMs: Number.POSITIVE_INFINITY }, 1000)).toBe(false);

    // Fractional nowMs must yield safe integer ttlMs accepted by NotificationQueue.push
    const inp = reminderToNotificationInput(valid, 1000.5);
    expect(inp).not.toBeNull();
    expect(intIn(inp!.ttlMs, 1, 365 * 86_400_000)).toBe(true);

    // Unvalidated tampered reminder must be rejected cleanly
    expect(reminderToNotificationInput({ v: 1, id: '../evil', dueAtMs: 1000 }, 1000)).toBeNull();

    let graceReads = 0;
    const toctouReminder: ScheduledReminder = {
      v: 1,
      id: 'r2',
      dueAtMs: 1000,
      get graceMs() {
        graceReads += 1;
        return graceReads === 1 ? 5000 : -9999;
      },
    };
    const out = reminderToNotificationInput(toctouReminder, 1000);
    expect(out).not.toBeNull();
    expect(out!.ttlMs).toBe(5000);
    expect(graceReads).toBe(1);
  });

  it('dueNotificationInputs handles sparse arrays, invalid entries, throwing getters, and deterministic order', () => {
    const sparse = new Array<ScheduledReminder>(3);
    sparse[0] = { v: 1, id: 'z', dueAtMs: 1000 };
    sparse[2] = { v: 1, id: 'a', dueAtMs: 1000 };
    expect(() => dueNotificationInputs(sparse, 1000)).not.toThrow();
    expect(dueNotificationInputs(sparse, 1000).map((x) => x.dedupeKey)).toEqual([
      'reminder:a:1000',
      'reminder:z:1000',
    ]);

    const throwingList = [
      {
        v: 1,
        id: 'x',
        get dueAtMs(): number {
          throw new Error('boom');
        },
      },
      { v: 1, id: 'ok', dueAtMs: 1000 },
    ] as unknown as ScheduledReminder[];
    expect(() => dueNotificationInputs(throwingList, 1000)).not.toThrow();
    expect(dueNotificationInputs(throwingList, 1000).map((x) => x.dedupeKey)).toEqual(['reminder:ok:1000']);
    expect(dueNotificationInputs(null as never, 1000)).toEqual([]);

    const throwingSlotList = new Array<ScheduledReminder>(2);
    Object.defineProperty(throwingSlotList, 0, {
      enumerable: true,
      get() {
        throw new Error('slot boom');
      },
    });
    throwingSlotList[1] = { v: 1, id: 'ok2', dueAtMs: 1000 };
    expect(dueNotificationInputs(throwingSlotList, 1000).map((x) => x.dedupeKey)).toEqual(['reminder:ok2:1000']);
  });

  it('covers defensive catch and malformed-input fallback branches across all modules', () => {
    // urlsafety.hasUrlCredentials invalid URL catch + non-string + cache-policy throwing cfg/array/update getters
    expect(hasUrlCredentials('http://[::1')).toBe(false);
    expect(hasUrlCredentials(null as never)).toBe(true);
    expect(hasSensitiveQuery('?v=1')).toBe(false);
    const badCfgArr = ['x'];
    Object.defineProperty(badCfgArr, 0, {
      enumerable: true,
      get() {
        throw new Error('cfg boom');
      },
    });
    expect(classifyRequest({ ...cfg, apiPrefixes: badCfgArr }, { url: `${ORIGIN}/assets/a-12345678.js`, method: 'GET' }).cacheable).toBe(false);
    expect(auditPrecache(cfg, ['relative', 123 as never])).toEqual(['relative', '']);
    expect(obsoleteCaches(badCfgArr, '1.0.0')).toEqual([]);
    expect(
      decideUpdate({
        get runningVersion(): string {
          throw new Error('boom');
        },
        minSupportedVersion: '1.0.0',
        openClients: 1,
        inSensitiveFlow: false,
      }),
    ).toEqual({ action: 'invalid', reason: 'bad_input' });

    // manifest: valid emoji in name + lone low surrogate + generateManifest edge failures
    expect(
      validateManifest({
        id: '/',
        name: 'Wallet 🚀',
        short_name: 'Wallet',
        start_url: '/',
        scope: '/',
        display: 'standalone',
        background_color: '#fff',
        theme_color: '#000',
        lang: 'en',
        dir: 'ltr',
        icons: [
          { src: '/icons/192.png', sizes: '192x192', type: 'image/png' },
          { src: '/icons/512.png', sizes: '512x512', type: 'image/png' },
          { src: '/icons/mask.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
        ],
      }),
    ).toEqual([]);
    expect(
      validateManifest({
        id: '/',
        name: 'Wallet\uDC00',
        short_name: 'Wallet',
        start_url: '/',
        scope: '/',
        display: 'standalone',
        background_color: '#fff',
        theme_color: '#000',
        lang: 'en',
        dir: 'ltr',
        icons: [{ src: '/icons/192.png', sizes: '192x192', type: 'image/png' }],
      }),
    ).toContainEqual({ severity: 'error', path: 'name', code: 'invalid_name' });

    const goodIcons = [
      { src: '/icons/192.png', sizes: '192x192', type: 'image/png' },
      { src: '/icons/512.png', sizes: '512x512', type: 'image/png' },
    ];
    expect(
      generateManifest({
        name: 'W',
        shortName: 'W',
        themeColor: '#000',
        backgroundColor: '#fff',
        icons: goodIcons,
        discreetIdentity: 'bad' as never,
      }).ok,
    ).toBe(false);
    expect(
      generateManifest({
        name: 'W',
        shortName: 'W',
        themeColor: '#000',
        backgroundColor: '#fff',
        icons: goodIcons,
        shortcuts: 'bad' as never,
      }).ok,
    ).toBe(false);
    const sparseSh = new Array(2);
    sparseSh[0] = { name: 'Go', url: '/go' };
    expect(
      generateManifest({
        name: 'W',
        shortName: 'W',
        themeColor: '#000',
        backgroundColor: '#fff',
        icons: goodIcons,
        shortcuts: sparseSh as never,
      }).ok,
    ).toBe(false);
    expect(
      generateManifest({
        get name(): string {
          throw new Error('gen boom');
        },
        shortName: 'W',
        themeColor: '#000',
        backgroundColor: '#fff',
        icons: goodIcons,
      }).ok,
    ).toBe(false);

    // notification: throwing quietHours, throwing clock, throwing push input, throwing snapshot
    const q = new NotificationQueue({
      now: () => {
        throw new Error('clock boom');
      },
    });
    expect(
      q.setQuietHours({
        get startMinute(): number {
          throw new Error('qh boom');
        },
        endMinute: 10,
        utcOffsetMinutes: 0,
      }),
    ).toBe(false);
    expect(q.push({ kind: 'sync_issue', dedupeKey: 'x' })).toEqual({ outcome: 'rejected', reason: 'clock' });

    const qOk = new NotificationQueue({ now: () => 1_700_000_000_000 });
    expect(
      qOk.push({
        get kind(): 'sync_issue' {
          throw new Error('input boom');
        },
        dedupeKey: 'x',
      }),
    ).toEqual({ outcome: 'rejected', reason: 'kind' });
    expect(
      parseSnapshot({
        v: 1,
        get seq(): number {
          throw new Error('snap boom');
        },
        records: [],
      }),
    ).toEqual({ ok: false, error: 'snapshot_shape' });
  });
});

describe('security review follow-up regressions', () => {
  it('handles revoked Proxies and throwing Proxy .length traps across common, cache-policy, reminder-bridge, and NotificationQueue', () => {
    const revObj = Proxy.revocable({}, {});
    revObj.revoke();
    const revArr = Proxy.revocable([] as string[], {});
    revArr.revoke();

    expect(() => isRecord(revObj.proxy)).not.toThrow();
    expect(isRecord(revObj.proxy)).toBe(false);
    expect(() => isRecord(revArr.proxy)).not.toThrow();
    expect(isRecord(revArr.proxy)).toBe(false);

    const throwingLenArr = new Proxy([] as string[], {
      get(_target, prop) {
        if (prop === 'length') throw new Error('length trap');
        return undefined;
      },
    });
    expect(() => classifyRequest({ ...cfg, apiPrefixes: revArr.proxy }, { url: `${ORIGIN}/assets/a-12345678.js`, method: 'GET' })).not.toThrow();
    expect(classifyRequest({ ...cfg, apiPrefixes: throwingLenArr }, { url: `${ORIGIN}/assets/a-12345678.js`, method: 'GET' }).cacheable).toBe(false);

    expect(() => auditPrecache(cfg, revArr.proxy)).not.toThrow();
    expect(auditPrecache(cfg, revArr.proxy)).toEqual(['']);
    expect(() => auditPrecache(cfg, throwingLenArr)).not.toThrow();
    expect(auditPrecache(cfg, throwingLenArr)).toEqual(['']);

    expect(() => obsoleteCaches(revArr.proxy, '1.0.0')).not.toThrow();
    expect(obsoleteCaches(revArr.proxy, '1.0.0')).toEqual([]);
    expect(() => obsoleteCaches(throwingLenArr, '1.0.0')).not.toThrow();
    expect(obsoleteCaches(throwingLenArr, '1.0.0')).toEqual([]);

    expect(() => dueNotificationInputs(revArr.proxy as never, 1000)).not.toThrow();
    expect(dueNotificationInputs(revArr.proxy as never, 1000)).toEqual([]);
    expect(() => dueNotificationInputs(throwingLenArr as never, 1000)).not.toThrow();
    expect(dueNotificationInputs(throwingLenArr as never, 1000)).toEqual([]);

    const throwingQueueCfg = {
      now: () => 1_700_000_000_000,
      get discreet(): boolean {
        throw new Error('cfg getter trap');
      },
    };
    expect(() => new NotificationQueue(throwingQueueCfg)).not.toThrow();
    const q = new NotificationQueue(throwingQueueCfg);
    expect(q.discreet).toBe(true);
    expect(q.push({ kind: 'sync_issue', dedupeKey: 'x' })).toEqual({ outcome: 'rejected', reason: 'clock' });
  });

  it('auditPrecache fails closed when cfg is invalid or origin is unreadable/non-string', () => {
    expect(auditPrecache(null as never, ['/offline.html', '/assets/a-12345678.js'])).toEqual([
      '/offline.html',
      '/assets/a-12345678.js',
    ]);
    expect(
      auditPrecache(
        {
          ...cfg,
          get origin(): string {
            throw new Error('origin trap');
          },
        },
        ['/offline.html'],
      ),
    ).toEqual(['/offline.html']);
    expect(auditPrecache({ ...cfg, origin: 123 as never }, ['/offline.html'])).toEqual(['/offline.html']);
    expect(auditPrecache(null as never, [])).toEqual(['']);
    expect(auditPrecache({ ...cfg, origin: '' }, null as never)).toEqual(['']);
  });

  it('renderRecord snapshots record fields once, resists throwing getters, and validates count/fields', () => {
    const validRec: NotificationRecord = {
      id: 'n1',
      kind: 'payment_received',
      dedupeKeys: ['k'],
      priority: 'normal',
      params: { amount: '50', asset: 'USDC', label: 'Alice' },
      count: 1,
      createdAt: 1000,
      updatedAt: 1000,
      expiresAt: 2000,
      read: false,
      alerted: false,
    };

    const throwingRec = {
      ...validRec,
      get count(): number {
        throw new Error('count trap');
      },
    };
    expect(() => renderRecord(throwingRec as never, 'inapp', false, 'Notification')).not.toThrow();
    expect(renderRecord(throwingRec as never, 'inapp', false, 'Notification')).toMatchObject({
      title: 'Notification',
      body: 'Open the app to see more.',
      redacted: true,
      args: {},
      surface: 'lockscreen',
    });

    let countReads = 0;
    const toctouRec: NotificationRecord = {
      ...validRec,
      get count() {
        countReads += 1;
        return countReads === 1 ? 1 : 99;
      },
    };
    const rendered = renderRecord(toctouRec, 'inapp', false, 'Notification');
    expect(countReads).toBe(1);
    expect(rendered.count).toBe(1);
    expect(rendered.title).toBe('Payment received');

    const stringCountRec = { ...validRec, count: '99' as unknown as number };
    const safeFromBadCount = renderRecord(stringCountRec, 'inapp', false, 'Notification');
    expect(safeFromBadCount.redacted).toBe(true);
    expect(safeFromBadCount.title).toBe('Notification');
    expect(safeFromBadCount.args).toEqual({});
  });

  it('urlsafety decodes ASCII/UTF-8 around invalid %80-%FF, flags Bearer+secret, and detects JWTs in query keys', () => {
    expect(hasSensitiveQuery('?%74%6F%6B%65%6E%FF=1')).toBe(true);
    expect(hasSensitiveQuery('?%FF%74%6F%6B%65%6E=1')).toBe(true);
    expect(hasSensitiveQuery('?%C3%A9%74oken%FF=1')).toBe(true);
    expect(hasSensitiveQuery('?%C3%74oken%FF=1')).toBe(true);
    expect(hasSensitiveQuery('?v=Bearer+secret')).toBe(true);
    expect(hasSensitiveQuery('?eyJhbGciOiJub25lIn0.eyJhIjoxfQ.=1')).toBe(true);
    // Still preserves redact.test.ts malformed %E0%A4%A expectation
    expect(hasSensitiveQuery('?a=%E0%A4%A')).toBe(false);
    expect(hasSensitiveQuery('?%E0%A4%A=1')).toBe(false);
  });

  it('redact non-string guards and manifest clonePlainOwn __proto__ safety', () => {
    expect(hasUnsafeTextChars(null as never)).toBe(true);
    expect(replaceLoneSurrogates(null as never)).toBe('');

    const protoIcon = JSON.parse(
      '{"src":"/icons/192.png","sizes":"192x192","type":"image/png","__proto__":{"polluted":true}}',
    ) as { src: string; sizes: string; type: string };
    const gen = generateManifest({
      name: 'Wallet',
      shortName: 'Wallet',
      themeColor: '#000',
      backgroundColor: '#fff',
      icons: [
        protoIcon,
        { src: '/icons/512.png', sizes: '512x512', type: 'image/png' },
        { src: '/icons/mask.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
      ],
    });
    expect(gen.ok).toBe(true);
    if (gen.ok) {
      const cloned = gen.manifest.icons[0]!;
      expect(Object.getPrototypeOf(cloned)).toBe(Object.prototype);
      expect(Object.hasOwn(cloned, '__proto__')).toBe(true);
      expect(({} as { polluted?: boolean }).polluted).toBeUndefined();
    }
  });
});
