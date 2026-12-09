import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { KEY_PAIRS, RUNS, SEED, confusedJsonValue, mutateJsonObject, mutateText, oracle } from './fuzz-r2.testutil.js';
import {
  exportDeviceSettingsExchange, exportSettingsExchange, parseDeviceSettingsExchange, parseSettingsExchange, SettingsExchangeError,
  type DeviceSettings, type DeviceSettingsOptions, type SharedSettings,
} from './settings-exchange.js';

const strictRpc = (raw: string): string => {
  const u = new URL(raw);
  if (u.protocol !== 'https:') throw new Error('scheme');
  return u.toString();
};
const strictRelayer = (raw: string): string => {
  const u = new URL(raw);
  if (u.protocol !== 'https:' || u.search !== '') throw new Error('relayer');
  return u.origin + u.pathname.replace(/\/+$/, '');
};
const ALLOWED = [1, 10, 8453, 84532, 11155111];
const strict: DeviceSettingsOptions = { allowedChainIds: ALLOWED, validateRpcUrl: strictRpc, validateRelayerUrl: strictRelayer };
/** A lax caller: identity validators. The package floor must still hold. */
const lax: DeviceSettingsOptions = { allowedChainIds: ALLOWED, validateRpcUrl: (u) => u, validateRelayerUrl: (u) => u };
/** A hostile caller whose validators "normalize" into forbidden shapes or non-strings. */
const hostile: DeviceSettingsOptions = {
  allowedChainIds: ALLOWED,
  validateRpcUrl: (u) => (u.length % 3 === 0 ? `${u}#frag` : u.length % 3 === 1 ? u.replace('://', '://user:pw@') : (u.length as unknown as string)),
  validateRelayerUrl: (u) => {
    if (u.length % 2 === 0) throw 'not an Error'; // eslint-disable-line @typescript-eslint/only-throw-error
    return `${u}?q=1`;
  },
};
const SIGNERS = KEY_PAIRS.flat();

const prefs: fc.Arbitrary<SharedSettings> = fc
  .tuple(fc.integer({ min: 0, max: 86_400 }), fc.integer({ min: 0, max: 86_400 }), fc.integer({ min: 1, max: 240 }),
    fc.constantFrom('system' as const, 'light' as const, 'dark' as const), fc.boolean())
  .map(([a, b, lockTimeoutMin, theme, autoClearFragment]) => ({
    delayMinSec: Math.min(a, b), delayMaxSec: Math.max(a, b), lockTimeoutMin, theme, autoClearFragment,
  }));
const host = fc.stringMatching(/^[a-z][a-z0-9]{0,11}$/).map((h) => `${h}.example`);
// The package floor is https-only (no transport speaks WebSocket); wss:// inputs live in badUrl below.
const rpcUrl = fc.tuple(host, fc.stringMatching(/^[a-zA-Z0-9_-]{0,16}$/)).map(([h, p]) => `https://${h}/${p}`);
const chainMap = fc.dictionary(fc.constantFrom(...ALLOWED.map(String)), rpcUrl, { minKeys: 1, maxKeys: 5 });
const selection: fc.Arbitrary<DeviceSettings> = fc.record({
  preferences: prefs, rpcUrls: chainMap, rpcUrlsSecondary: chainMap,
  relayerUrl: fc.oneof(fc.constant(''), host.map((h) => `https://${h}/r`)),
  pinnedSigners: fc.shuffledSubarray(SIGNERS, { maxLength: SIGNERS.length }),
}, { requiredKeys: [] }).filter((s) => Object.keys(s).length > 0);

const validV1 = prefs.map((p) => exportSettingsExchange(p));
const validV2 = selection.map((s) => exportDeviceSettingsExchange(s, strict));

/** URL confusions: userinfo, fragments, whitespace, bidi/zero-width, IDN, backslashes, IPs, schemes, oversize. */
const badUrl = fc.oneof(
  fc.constantFrom(
    'https://user@a.example/', 'https://:pw@a.example/', 'https://a.example/#x', 'https://a.example/ x', ' https://a.example/',
    'https://a.example/\u200b', 'https://\u0430.example/', 'https://a.example\u202e/', 'https:\\\\a.example\\', 'https:/a.example',
    'https://', 'https:///x', 'http://a.example/', 'javascript:alert(1)', 'data:text/plain,x', 'file:///etc/passwd', 'ws://a.example', 'wss://a.example/',
    'wss://a.example/?q=1', 'https://127.0.0.1/', 'https://[::1]/', 'https://a.example:99999/', 'https://a.example/%00',
    'HTTPS://A.EXAMPLE/', 'https://xn--80ak6aa92e.com/', `https://a.example/${'k'.repeat(1100)}`, '', ' ', '#',
  ),
  rpcUrl.chain((u) => mutateText(u)),
);

/** Replaces one section or one nested field of a valid v2 document with a raw JSON fragment. */
function nested(text: string): fc.Arbitrary<string> {
  const doc = JSON.parse(text) as { settings: Record<string, unknown> };
  const sections = Object.keys(doc.settings);
  const settingsText = (settings: string): string => `{"format":"ghostpay-settings","v":2,"settings":${settings}}`;
  return fc.oneof(
    mutateJsonObject(doc.settings).map(settingsText),
    fc.constantFrom(...sections).chain((section) => {
      const value = doc.settings[section];
      if (typeof value === 'object' && value !== null && !Array.isArray(value) && Object.keys(value).length > 0) {
        return mutateJsonObject(value as Record<string, unknown>).map((inner) =>
          settingsText(JSON.stringify(doc.settings).replace(JSON.stringify(value), inner)));
      }
      return confusedJsonValue.map((raw) => settingsText(JSON.stringify(doc.settings).replace(JSON.stringify(value), raw)));
    }),
    fc.tuple(fc.constantFrom('rpcUrls', 'rpcUrlsSecondary', 'relayerUrl'), fc.constantFrom(...ALLOWED.map(String), '0', '01', '-1', '1.0',
      '9007199254740993', '__proto__', 'constructor'), badUrl).map(([section, key, url]) =>
      settingsText(JSON.stringify(section === 'relayerUrl' ? { relayerUrl: url } : { [section]: { [key]: url } }))),
    fc.array(fc.oneof(fc.constantFrom(...SIGNERS), fc.constantFrom(SIGNERS[0]!.toUpperCase(), `04${SIGNERS[0]!.slice(2)}`,
      `02${'0'.repeat(64)}`, `03${'f'.repeat(64)}`, '', 1, null)), { maxLength: 60 }).map((pinned) => settingsText(JSON.stringify({ pinnedSigners: pinned }))),
  );
}

function checkV1(text: string): void {
  const r = oracle(() => parseSettingsExchange(text), SettingsExchangeError, 'SettingsExchangeError');
  if ('err' in r) return;
  expect(parseSettingsExchange(exportSettingsExchange(r.ok))).toEqual(r.ok);
  expect(Object.keys(r.ok).sort()).toEqual(['autoClearFragment', 'delayMaxSec', 'delayMinSec', 'lockTimeoutMin', 'theme']);
}

function checkV2(text: string, options: DeviceSettingsOptions): void {
  const r = oracle(() => parseDeviceSettingsExchange(text, options), SettingsExchangeError, 'SettingsExchangeError');
  if ('err' in r) return;
  const value = r.ok;
  const urls = [...Object.values(value.rpcUrls ?? {}), ...Object.values(value.rpcUrlsSecondary ?? {}),
    ...(value.relayerUrl === undefined || value.relayerUrl === '' ? [] : [value.relayerUrl])];
  for (const u of urls) {
    // The package floor holds whatever the injected validator did.
    // (The raw text is not canonicalised by a lax validator, e.g. 'https:\\\\h\\' is kept as typed; the parsed URL is what matters.)
    expect(u).toMatch(/^[\x21-\x7e]+$/);
    expect(u).not.toContain('#');
    const parsed = new URL(u);
    expect(parsed.protocol).toBe('https:');
    expect(parsed.username + parsed.password + parsed.hash).toBe('');
    expect(parsed.hostname).not.toBe('');
  }
  if (value.relayerUrl !== undefined && value.relayerUrl !== '') expect(new URL(value.relayerUrl).search).toBe('');
  const again = oracle(() => exportDeviceSettingsExchange(value, options), SettingsExchangeError, 'SettingsExchangeError');
  if ('err' in again) {
    // Only a size overflow may stop re-export of an accepted document (the v1 envelope is smaller than its v2 form).
    expect((again.err as SettingsExchangeError).code).toBe('SETTINGS_EXCHANGE_TOO_LARGE');
    return;
  }
  expect(parseDeviceSettingsExchange(again.ok, options)).toEqual(value);
}

describe('parseSettingsExchange fuzz (round 2)', () => {
  it('round-trips valid v1 documents', () => {
    fc.assert(fc.property(validV1, (text) => {
      expect(parseSettingsExchange(text)).toEqual((JSON.parse(text) as { settings: unknown }).settings);
      checkV1(text);
    }), { seed: SEED(20261230), numRuns: RUNS(200) });
  });

  it('rejects or exactly round-trips text, envelope and field mutations', () => {
    const mutated = validV1.chain((text) => {
      const doc = JSON.parse(text) as { settings: Record<string, unknown> };
      return fc.oneof(
        mutateText(text),
        mutateJsonObject(doc),
        mutateJsonObject(doc.settings).map((s) => `{"format":"ghostpay-settings","v":1,"settings":${s}}`),
      );
    });
    fc.assert(fc.property(mutated, checkV1), { seed: SEED(20261231), numRuns: RUNS(2000) });
    fc.assert(fc.property(fc.string({ unit: 'binary', maxLength: 5000 }), checkV1), { seed: SEED(20261232), numRuns: RUNS(200) });
  });
});

describe('parseDeviceSettingsExchange fuzz (round 2)', () => {
  it('round-trips valid v1 and v2 documents', () => {
    fc.assert(fc.property(fc.oneof(validV1, validV2), (text) => {
      checkV2(text, strict);
      expect(exportDeviceSettingsExchange(parseDeviceSettingsExchange(text, strict), strict)).toBe(text);
    }), { seed: SEED(20261233), numRuns: RUNS(200) });
  });

  it('rejects or round-trips text, envelope, section and field mutations under strict, lax and hostile validators', () => {
    const mutated = validV2.chain((text) => fc.oneof(
      mutateText(text),
      mutateJsonObject(JSON.parse(text) as Record<string, unknown>),
      nested(text),
    ));
    fc.assert(fc.property(mutated, fc.constantFrom(strict, lax, hostile), checkV2), { seed: SEED(20261234), numRuns: RUNS(2500) });
    fc.assert(fc.property(fc.string({ unit: 'binary', maxLength: 3200 }), (t) => checkV2(t, lax)), { seed: SEED(20261235), numRuns: RUNS(200) });
  });
});
