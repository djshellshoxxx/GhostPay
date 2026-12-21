import { describe, expect, it } from 'vitest';
import { parseDeepLink, redactForLog } from './deeplink.js';
import { FRAG, HOST, LINK, POLICY } from './fixtures.testutil.js';
import { parseNlAmount, separatorsForLocale } from './nlamount.js';
import { classifyPayload, sanitizeInput } from './payload.js';
import { addScan, interpretScan, type AssemblyState } from './qr.js';

describe('payload and policy boundary hardening', () => {
  it('rejects non-positive, fractional, NaN, and Infinity maxChars in sanitizeInput and classifyPayload', () => {
    for (const bad of [0, -1, 1.5, Number.NaN, Infinity, -Infinity]) {
      expect(() => sanitizeInput('hello', bad), String(bad)).toThrow(TypeError);
      expect(() => classifyPayload(LINK, { allowedHosts: [HOST], maxChars: bad }), String(bad)).toThrow(TypeError);
    }
  });

  it('snapshots policy getters once to defeat Proxy/getter TOCTOU', () => {
    let hostReads = 0;
    let schemeReads = 0;
    let maxCharsReads = 0;
    let routesReads = 0;
    const hostilePolicy = {
      get allowedHosts() {
        hostReads++;
        return hostReads === 1 ? [HOST] : ['attacker.invalid'];
      },
      get allowedSchemes() {
        schemeReads++;
        return schemeReads === 1 ? (['https', 'ghostpay'] as const) : (['https', 'ghostpay', 'javascript'] as const);
      },
      get maxChars() {
        maxCharsReads++;
        return maxCharsReads === 1 ? 2048 : 4;
      },
      get routes() {
        routesReads++;
        return ['/pay'];
      },
    };

    const scanRes = interpretScan(`https://${HOST}/pay${FRAG}`, hostilePolicy);
    expect(scanRes.ok).toBe(true);
    expect(maxCharsReads).toBe(1);
    expect(hostReads).toBe(1);

    hostReads = 0;
    const linkRes = parseDeepLink(`https://${HOST}/pay${FRAG}`, hostilePolicy);
    expect(linkRes.ok).toBe(true);
    expect(hostReads).toBe(1);
    expect(schemeReads).toBe(1);
    expect(routesReads).toBe(1);
  });
});

describe('redactForLog security hardening', () => {
  it('handles non-string inputs safely without throwing', () => {
    const badInputs: readonly unknown[] = [null, undefined, 123, {}, []];
    for (const bad of badInputs) {
      expect(() => redactForLog(bad as string)).not.toThrow();
      expect(redactForLog(bad as string)).toBe('');
    }
  });

  it('redacts percent-encoded fragments and short query secret parameters', () => {
    const shortKey = 'Short22CharSecret1234';
    expect(redactForLog(`https://pay.test/p?k=${shortKey}&v=1`)).not.toContain(shortKey);
    expect(redactForLog(`https://pay.test/p?k%3D${shortKey}`)).not.toContain(shortKey);
    expect(redactForLog(`https://pay.test/share?url=https%3A%2F%2Fpay.test%2Fp%3Fk%3D${shortKey}`)).not.toContain(shortKey);
    expect(redactForLog(`https://pay.test/p?a=1%26access_token%3D${shortKey}`)).not.toContain(shortKey);
    expect(redactForLog(`https://pay.test/p?privateKey=${shortKey}`)).not.toContain(shortKey);
    expect(redactForLog(`https://pay.test/p?token=${shortKey}`)).not.toContain(shortKey);
    expect(redactForLog(`https://pay.test/p?secret=${shortKey}`)).not.toContain(shortKey);
    expect(redactForLog(`https://pay.test/p?sig=${shortKey}`)).not.toContain(shortKey);
    expect(redactForLog('https://pay.test/p?gpi=v1.ShortSec')).not.toContain('ShortSec');
    expect(redactForLog('https://pay.test/p%23gpi=v1.HiddenFragSecret')).not.toContain('HiddenFragSecret');
    expect(redactForLog('https://pay.test/p%2523gpi=v1.DoubleEncFragSecret')).not.toContain('DoubleEncFragSecret');

    // Existing redaction guarantees remain intact
    expect(redactForLog(LINK)).toBe(`https://${HOST}/pay#[redacted]`);
  });
});

describe('QR multi-part clock and ScanState hardening', () => {
  it('rejects invalid non-finite or negative clock values in addScan', () => {
    for (const badNow of [Number.NaN, Infinity, -Infinity, -1]) {
      expect(() => addScan(null, 'gpc1:abcdef:1/2:eHl6', POLICY, badNow), String(badNow)).toThrow(TypeError);
    }
  });

  it('snapshots AssemblyState once to defeat mutating getters across addScan steps', () => {
    let totalReads = 0;
    let startedAtReads = 0;
    const hostileState = {
      id: 'abcdef',
      get total() {
        totalReads++;
        return totalReads === 1 ? 2 : 99;
      },
      get startedAt() {
        startedAtReads++;
        return startedAtReads === 1 ? 1000 : Number.NaN;
      },
      parts: [`https://${HOST}/pay`, null],
    };
    const res = addScan(hostileState, `gpc1:abcdef:2/2:${FRAG}`, POLICY, 2000);
    expect(res).toMatchObject({
      ok: true,
      value: { status: 'complete', payload: { kind: 'invoice-link' } },
    });
    expect(totalReads).toBe(1);
    expect(startedAtReads).toBe(1);
  });

  it('fails closed on corrupted or sparse caller ScanState without throwing or assembling partial payloads', () => {
    const sparse = new Array<string | null>(2);
    sparse[0] = 'part0';
    const corruptStates: readonly unknown[] = [
      { id: 'abcdef', total: 2, parts: sparse, startedAt: 1000 },
      { id: 'abcdef', total: 2, parts: ['onlyone'], startedAt: 1000 },
      { id: 'abcdef', total: 1, parts: ['a'], startedAt: 1000 },
      { id: 'abcdef', total: 2, parts: [null, null], startedAt: Number.NaN },
      { id: 123, total: 2, parts: [null, null], startedAt: 1000 },
    ];
    for (const cur of corruptStates) {
      expect(() => addScan(cur as AssemblyState, 'gpc1:abcdef:2/2:eHl6', POLICY, 2000)).not.toThrow();
      const out = addScan(cur as AssemblyState, 'gpc1:abcdef:2/2:eHl6', POLICY, 2000);
      expect(out.ok).toBe(false);
    }
  });
});

describe('natural-language amount parsing boundary hardening', () => {
  it('rejects invalid options, maxBase, and sparse asset aliases and handles non-string locale cleanly', () => {
    const assets = [{ symbol: 'USDC', decimals: 6 }];
    expect(() => parseNlAmount('1 usdc', null as unknown as { assets: typeof assets })).toThrow(TypeError);
    expect(() => parseNlAmount('1 usdc', { assets, maxBase: -1n })).toThrow(TypeError);
    expect(() => parseNlAmount('1 usdc', { assets, maxBase: 100 as unknown as bigint })).toThrow(TypeError);

    const sparseAliases = new Array<string>(2);
    sparseAliases[0] = 'usd coin';
    expect(() => parseNlAmount('1 usdc', { assets: [{ symbol: 'USDC', decimals: 6, aliases: sparseAliases }] })).toThrow(TypeError);

    expect(() => separatorsForLocale(null as unknown as string)).not.toThrow();
    expect(separatorsForLocale(null as unknown as string)).toBeNull();
    expect(() => parseDeepLink('javascript:alert(1)', POLICY)).not.toThrow();
  });

  it('ignores inherited Object.prototype properties during locale and asset lookups', () => {
    const proto = Object.prototype as Record<string, unknown>;
    proto['zz'] = { decimal: ':', groups: '_' };
    proto['q'] = 999n;
    try {
      expect(separatorsForLocale('zz')).toBeNull();
      expect(parseNlAmount('1q usdc', { assets: [{ symbol: 'USDC', decimals: 6 }] }).ok).toBe(false);
      expect(parseNlAmount('1 usdc', { assets: [{ symbol: 'USDC', decimals: 6 }] })).toMatchObject({
        ok: true,
        value: { amount: 1_000_000n },
      });
    } finally {
      delete proto['zz'];
      delete proto['q'];
    }
  });

  it('snapshots NlAmountOptions once against getter TOCTOU across validation and unit scaling', () => {
    let assetsReads = 0;
    let maxBaseReads = 0;
    let localeReads = 0;
    let defaultAssetReads = 0;
    const hostileOpts = {
      get assets() {
        assetsReads++;
        return assetsReads === 1 ? [{ symbol: 'USDC', decimals: 6 }] : [{ symbol: 'EVIL', decimals: 18 }];
      },
      get maxBase() {
        maxBaseReads++;
        return maxBaseReads === 1 ? 5_000_000n : -1n;
      },
      get locale() {
        localeReads++;
        return localeReads === 1 ? 'en' : 'bad-locale';
      },
      get defaultAsset() {
        defaultAssetReads++;
        return 'USDC';
      },
    };
    const r = parseNlAmount('2', hostileOpts);
    expect(r).toMatchObject({ ok: true, value: { symbol: 'USDC', amount: 2_000_000n } });
    expect(assetsReads).toBe(1);
    expect(maxBaseReads).toBe(1);
    expect(localeReads).toBe(1);
    expect(defaultAssetReads).toBe(1);
  });
});
