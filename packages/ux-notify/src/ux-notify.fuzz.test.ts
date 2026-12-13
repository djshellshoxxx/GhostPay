import { describe, expect, it } from 'vitest';
import {
  DEFAULT_CACHE_CONFIG,
  NOTIFICATION_KINDS,
  NotificationQueue,
  PRIORITIES,
  auditPrecache,
  classifyRequest,
  containsAddress,
  containsSensitive,
  decideUpdate,
  dueNotificationInputs,
  generateManifest,
  hasSensitiveQuery,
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
  sanitizeLabel,
  shouldStoreResponse,
  validateManifest,
  validateParams,
  validateScheduledReminder,
  type NotificationInput,
  type NotificationKind,
  type Priority,
  type ScheduledReminder,
} from './index.js';

export const FUZZ_SEED = 0x5f3759df;
export const FUZZ_TOTAL_CASES = 10_000;

function makeRng(seed: number): () => number {
  let s = seed | 0;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randInt(rng: () => number, min: number, max: number): number {
  return min + Math.floor(rng() * (max - min + 1));
}

function pick<T>(rng: () => number, items: readonly T[]): T {
  return items[Math.floor(rng() * items.length)] as T;
}

function randChars(rng: () => number, alphabet: string, len: number): string {
  let out = '';
  for (let i = 0; i < len; i++) out += alphabet[Math.floor(rng() * alphabet.length)];
  return out;
}

function hasLoneSurrogateOrControl(s: string): boolean {
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f-\u009f\u180e\u2028\u2029]|\p{Cf}/u.test(s)) return true;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const next = i + 1 < s.length ? s.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) return true;
      i += 1;
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      return true;
    }
  }
  return false;
}

const HEX_CHARS = '0123456789abcdefABCDEF';
const BASE58_CHARS = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const B64U_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-';
const ALNUM_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const ORIGIN = 'https://app.example';
const CACHE_CFG = { origin: ORIGIN, ...DEFAULT_CACHE_CONFIG };
const DAY = 86_400_000;

const VALID_ICONS = [
  { src: '/icons/192.png', sizes: '192x192', type: 'image/png' },
  { src: '/icons/512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
  { src: '/icons/mask.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
];

describe(`@ghostpay/ux-notify deterministic fuzz suite (seed=0x${FUZZ_SEED.toString(16)}, ${FUZZ_TOTAL_CASES} cases)`, () => {
  it(`executes ${FUZZ_TOTAL_CASES} seeded adversarial and invariant cases within budget`, () => {
    const rng = makeRng(FUZZ_SEED);
    let executed = 0;

    // ------------------------------------------------------------------
    // Class 1 (1,700 cases): redact invariants
    // ------------------------------------------------------------------
    const dirtyTokens = [
      '\u0000',
      '\u001b',
      '\u007f',
      '\u0085',
      '\u061c',
      '\u00ad',
      '\u180e',
      '\u200b',
      '\u200e',
      '\u2028',
      '\u2029',
      '\u202e',
      '\u2066',
      '\ufeff',
      '\uD800',
      '\uDC00',
      '\u{E0001}',
      '🚀',
      '📬',
      '  ',
      '\t\n',
      'abc',
      '~',
    ];
    for (let c = 0; c < 1700; c++) {
      executed++;
      const kind = c % 5;
      if (kind === 0) {
        const prefix = pick(rng, ['0x', '0X', 'st:eth:0x', 'ST:ETH:0X', 'st:eth:gp2:0x', 'tx_', '']);
        const body = randChars(
          rng,
          HEX_CHARS,
          prefix === '' || prefix === 'tx_' ? randInt(rng, 16, 64) : randInt(rng, 8, 64),
        );
        const token = `${prefix}${body}`;
        const text = `${pick(rng, ['pay ', 'to ', ''])} ${token} ${pick(rng, ['now', ''])}`;
        expect(containsAddress(text)).toBe(true);
        expect(containsSensitive(text)).toBe(true);
      } else if (kind === 1) {
        const addr =
          rng() < 0.5
            ? `${pick(rng, ['bc1', 'tb1', 'sp1'])}${randChars(rng, '0123456789abcdefghjkmnpqrstuvwxyz', randInt(rng, 10, 42))}`
            : randChars(rng, BASE58_CHARS, randInt(rng, 26, 112));
        const sep = pick(rng, ['', ' ', 'to_', 'pay_']);
        expect(containsAddress(`${sep}${addr}`)).toBe(true);
      } else if (kind === 2) {
        const amt = pick(rng, [
          `$${randInt(rng, 1, 999)}`,
          `$  ${randInt(rng, 1, 999)}`,
          `${randInt(rng, 1, 999)}  €`,
          `${randInt(rng, 0, 999)}.${randInt(rng, 0, 99)}`,
          `${randInt(rng, 1, 999)}  USDC`,
          `${randInt(rng, 100, 999999)}`,
          `eyJ${randChars(rng, B64U_CHARS, 10)}.eyJ${randChars(rng, B64U_CHARS, 10)}.${randChars(rng, B64U_CHARS, 12)}`,
        ]);
        expect(containsSensitive(amt)).toBe(true);
      } else if (kind === 3) {
        const len = randInt(rng, 0, 6);
        let raw = '';
        for (let i = 0; i < len; i++) raw += pick(rng, dirtyTokens);
        const maxChoice = pick(rng, [-5, 0, 1, 5, 24, 40, Number.NaN, Number.POSITIVE_INFINITY]);
        const cleaned = sanitizeLabel(raw, maxChoice);
        expect(hasLoneSurrogateOrControl(cleaned)).toBe(false);
        expect(cleaned).toBe(cleaned.trim());
        if (Number.isFinite(maxChoice) && maxChoice > 0) {
          expect(cleaned.length).toBeLessThanOrEqual(Math.floor(maxChoice));
        } else {
          expect(cleaned).toBe('');
        }
      } else {
        const len = randInt(rng, 1, 140);
        const addr = randChars(rng, ALNUM_CHARS + '!@#', len);
        const masked = maskAddress(addr);
        expect(masked).not.toBe(addr);
        if (!/^[A-Za-z0-9]{12,128}$/.test(addr)) {
          expect(masked).toBe('••••');
        } else {
          expect(masked.length).toBeLessThanOrEqual(11);
        }
      }
    }

    // ------------------------------------------------------------------
    // Class 2 (1,700 cases): urlsafety invariants
    // ------------------------------------------------------------------
    const secretKeys = ['token', 'SECRET', 'apiKey', 'Auth', 'pass_phrase', 'Seed', 'jwt', 'invoiceId'];
    const benignQueries = [
      '',
      '?page=2&tab=overview',
      '?v=1.2.3&sort=asc',
      '?lang=en-US&theme=dark',
      '?flag',
      '?a=%E0%A4%A',
      '?%E0%A4%A=1',
      '?v=abcdefghijkl.efg.hijklmn',
      '?some_long_descriptive_parameter_name_ok=12',
    ];
    for (let c = 0; c < 1700; c++) {
      executed++;
      const kind = c % 4;
      if (kind === 0) {
        const key = pick(rng, secretKeys);
        const encodedKey =
          rng() < 0.33
            ? `%${key.charCodeAt(0).toString(16)}${key.slice(1)}`
            : rng() < 0.5
              ? `%25${key.charCodeAt(0).toString(16)}${key.slice(1)}`
              : key;
        const delim = pick(rng, ['?', '&', ';', '#']);
        const tail = rng() < 0.3 ? '%ZZ' : '';
        const q = delim === '?' ? `?${encodedKey}${tail}=1` : `?page=1${delim}${encodedKey}${tail}=1`;
        expect(hasSensitiveQuery(q)).toBe(true);
      } else if (kind === 1) {
        const val = pick(rng, [
          randChars(rng, B64U_CHARS, randInt(rng, 32, 64)),
          `eyJ${randChars(rng, B64U_CHARS, 10)}.eyJ${randChars(rng, B64U_CHARS, 10)}.${randChars(rng, B64U_CHARS, 12)}`,
          `eyJ${randChars(rng, B64U_CHARS, 10)}.eyJ${randChars(rng, B64U_CHARS, 8)}.`,
          `eyJ${randChars(rng, B64U_CHARS, 8)}.ek123456.iv123456.ct123456.tag123456`,
          `Bearer%20${randChars(rng, B64U_CHARS, 24)}`,
          `st:eth:0x${randChars(rng, HEX_CHARS, 40)}`,
          `0X${randChars(rng, HEX_CHARS, 40)}`,
        ]);
        const withDotsEncoded = rng() < 0.4 ? val.replaceAll('.', '%2E') : val;
        const q = rng() < 0.3 ? `?${withDotsEncoded}` : `?v=${withDotsEncoded}${rng() < 0.2 ? '%ZZ' : ''}`;
        expect(hasSensitiveQuery(q)).toBe(true);
      } else if (kind === 2) {
        expect(hasSensitiveQuery(pick(rng, benignQueries))).toBe(false);
      } else {
        const host = pick(rng, ['app.example', 'localhost:5173', '127.0.0.1:8080']);
        const credUrl = pick(rng, [
          `https://user:pass@${host}/assets/a-12345678.js`,
          `https://:pass@${host}/assets/a-12345678.js`,
          `https://user@${host}/assets/a-12345678.js`,
          `https://:@${host}/assets/a-12345678.js`,
          `https://@${host}/assets/a-12345678.js`,
          `https:@${host}/assets/a-12345678.js`,
        ]);
        expect(hasUrlCredentials(credUrl)).toBe(true);
        const safeUrl = `https://${host}/assets/@scope/pkg-12345678.js?email=a@b.com`;
        expect(hasUrlCredentials(safeUrl)).toBe(false);
      }
    }

    // ------------------------------------------------------------------
    // Class 3 (1,700 cases): cache-policy invariants
    // ------------------------------------------------------------------
    for (let c = 0; c < 1700; c++) {
      executed++;
      const kind = c % 4;
      if (kind === 0) {
        const url = pick(rng, [
          `${ORIGIN}/api/balance`,
          `${ORIGIN}/API;v=1/me`,
          `${ORIGIN}//api/me`,
          `${ORIGIN}/assets//a-12345678.js`,
          `${ORIGIN}/assets/a%2fb-12345678.js`,
          `${ORIGIN}/assets/a%00-12345678.js`,
          `${ORIGIN}/assets/a-12345678.js#`,
          `${ORIGIN}/assets/a-12345678.js#sec`,
          `${ORIGIN}/assets/a-12345678.js?token=1`,
          `${ORIGIN}/assets/a-12345678.js\n`,
          'https://@app.example/assets/a-12345678.js',
          'https://u:p@app.example/assets/a-12345678.js',
          'https://evil.example/assets/a-12345678.js',
          'http://app.example/assets/a-12345678.js',
          `blob:${ORIGIN}/uuid`,
          'javascript:alert(1)',
          'data:text/javascript,1',
          'file:///etc/passwd',
        ]);
        const d = classifyRequest(CACHE_CFG, {
          url,
          method: pick(rng, ['GET', 'POST']),
          mode: pick(rng, ['same-origin', 'navigate', 'no-cors']),
          hasAuthorization: rng() < 0.2,
          hasCookies: rng() < 0.2,
        });
        expect(d.cacheable).toBe(false);
      } else if (kind === 1) {
        const hash = randChars(rng, 'abcdef0123456789_', randInt(rng, 8, 16));
        const ext = pick(rng, ['js', 'css', 'woff2', 'png', 'svg', 'webp']);
        const assetUrl = `${ORIGIN}/assets/app-${hash}.${ext}?v=${randInt(rng, 1, 9)}.${randInt(rng, 0, 9)}`;
        const d = classifyRequest(CACHE_CFG, { url: assetUrl, method: 'GET', mode: 'same-origin' });
        expect(d.cacheable).toBe(true);
        const navD = classifyRequest(CACHE_CFG, { url: `${ORIGIN}/pay?v=1`, method: 'GET', mode: 'navigate' });
        expect(navD.cacheable).toBe(false);
        expect(navD.offlineFallback).toBe(true);
      } else if (kind === 2) {
        const okDecision = classifyRequest(CACHE_CFG, {
          url: `${ORIGIN}/assets/app-12345678.js`,
          method: 'GET',
        });
        const badCc = pick(rng, [
          'no-store',
          'public; no-store',
          'public no-cache',
          'private',
          'must-revalidate',
          'proxy-revalidate',
          'max-age=0',
          's-maxage=0',
          'public\r\nX: 1',
        ]);
        expect(
          shouldStoreResponse(okDecision, {
            status: 200,
            type: 'basic',
            contentType: 'text/javascript',
            cacheControl: badCc,
          }),
        ).toBe(false);
        expect(
          shouldStoreResponse(okDecision, {
            status: 200,
            type: 'basic',
            contentType: 'text/javascript',
            vary: pick(rng, ['*', 'Cookie', 'Authorization', 'Accept-Encoding, Cookie']),
          }),
        ).toBe(false);
      } else {
        const vStr = () => `${randInt(rng, 0, 4)}.${randInt(rng, 0, 9)}.${randInt(rng, 0, 9)}`;
        const u = decideUpdate({
          runningVersion: vStr(),
          waitingVersion: vStr(),
          minSupportedVersion: vStr(),
          openClients: randInt(rng, 0, 5),
          inSensitiveFlow: true,
        });
        expect(['none', 'defer', 'invalid']).toContain(u.action);
        expect(parseVersion('1.2.3')).toEqual([1, 2, 3]);
        const sparse: string[] = new Array<string>(2);
        sparse[0] = '/offline.html';
        expect(auditPrecache(CACHE_CFG, sparse).length).toBeGreaterThan(0);
        expect(obsoleteCaches(sparse, '1.0.0')).toEqual([]);
        expect(planFallback({ decision: { strategy: 'network-only', cacheable: false, offlineFallback: false, reason: 'api_path' }, networkOk: false, cachedAvailable: true, offlinePageCached: true })).toBe('error');
      }
    }

    // ------------------------------------------------------------------
    // Class 4 (1,700 cases): manifest invariants
    // ------------------------------------------------------------------
    for (let c = 0; c < 1700; c++) {
      executed++;
      const kind = c % 4;
      if (kind === 0) {
        const res = generateManifest({
          name: 'App ' + randChars(rng, 'abcdef', 4),
          shortName: 'App',
          themeColor: '#123456',
          backgroundColor: '#fff',
          description: 'Sensitive payment description',
          discreetIdentity: { name: 'Notes', shortName: 'Notes' },
          icons: VALID_ICONS,
        });
        expect(res.ok).toBe(true);
        if (res.ok) {
          expect(res.manifest.name).toBe('Notes');
          expect(res.manifest.description).toBeUndefined();
        }
      } else if (kind === 1) {
        const badManifest: Record<string, unknown> = {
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
          icons: VALID_ICONS,
        };
        const mutation = c % 8;
        if (mutation === 0) badManifest['share_target'] = { action: '/s' };
        else if (mutation === 1) badManifest['start_url'] = pick(rng, ['https://evil.example', '/a/%2e%2e/b', '/a/%252e/b', '/?token=1', '/a\u202eb']);
        else if (mutation === 2) badManifest['name'] = pick(rng, ['', 'Wallet\u202e', 'Wallet\uD800', '\u200b']);
        else if (mutation === 3) {
          const sparseCats = new Array<string>(2);
          sparseCats[0] = 'finance';
          badManifest['categories'] = sparseCats;
        } else if (mutation === 4) {
          badManifest['icons'] = [{ src: '/icon.constructor', sizes: '192x192', type: 'image/png' }, ...VALID_ICONS.slice(1)];
        } else if (mutation === 5) {
          badManifest['icons'] =
            rng() < 0.3
              ? [{ src: '/icons/96.png', sizes: '96x96', type: 'image/png' }]
              : [
                  { src: '/icons/00.png', sizes: pick(rng, ['00x00', '0192x0192', '192x96']), type: 'image/png' },
                  ...VALID_ICONS.slice(1),
                ];
        } else if (mutation === 6) {
          badManifest['shortcuts'] = [{ name: pick(rng, ['   ', 'Go\u202e']), url: '/go' }];
        } else {
          badManifest['scope'] = '/app';
          badManifest['start_url'] = '/apple';
        }
        const issues = validateManifest(badManifest);
        expect(issues.some((i) => i.severity === 'error')).toBe(true);
      } else if (kind === 2) {
        const hostile: unknown = pick(rng, [
          null,
          42,
          [],
          new Date(),
          new Proxy({}, { ownKeys: () => { throw new Error('boom'); } }),
          new Proxy({}, { getPrototypeOf: () => { throw new Error('boom'); } }),
        ]);
        expect(() => validateManifest(hostile)).not.toThrow();
        expect(validateManifest(hostile).some((i) => i.severity === 'error')).toBe(true);
      } else {
        const ws = pick(rng, [' ', '  ', '\t', '\n', '\r\n', '\f']);
        const issues = validateManifest({
          id: '/',
          name: 'Wallet',
          short_name: 'Wallet',
          start_url: '/',
          scope: '/',
          display: 'standalone',
          background_color: '#fff',
          theme_color: '#000',
          lang: 'en',
          dir: 'auto',
          icons: [
            ...VALID_ICONS.slice(0, 2),
            { src: '/icons/mask.png', sizes: '512x512', type: 'image/png', purpose: `maskable${ws}any` },
          ],
        });
        expect(issues).toEqual([]);
      }
    }

    // ------------------------------------------------------------------
    // Class 5 (1,600 cases): notification invariants
    // ------------------------------------------------------------------
    const clock = { t: 1_700_000_000_000 };
    const q = new NotificationQueue({ now: () => clock.t, maxSize: 12, discreet: true });
    for (let c = 0; c < 1600; c++) {
      executed++;
      const op = c % 8;
      if (op === 0 || op === 1) {
        const notifKind: NotificationKind = pick(rng, NOTIFICATION_KINDS);
        const priority: Priority = pick(rng, PRIORITIES);
        const evm = `0x${randChars(rng, HEX_CHARS, 40)}`;
        const amt = `${randInt(rng, 1, 999)}.${randInt(rng, 10, 99)}`;
        const asset = pick(rng, ['USDC', 'ETH', 'BTC']);
        const lbl = pick(rng, ['Sam', evm, `st:eth:${evm}`, 'a\uD800\u202eb', 'Rent']);
        const input: NotificationInput = {
          kind: notifKind,
          dedupeKey: `k_${randInt(rng, 0, 25)}_${c % 7}`,
          ...(rng() < 0.4 ? { coalesceKey: `cg_${c % 3}` } : {}),
          priority,
          params: { amount: amt, asset, address: evm, label: lbl },
          ttlMs: randInt(rng, 1000, DAY),
        };
        q.push(input);
        const lockViews = q.list('lockscreen');
        for (const v of lockViews) {
          expect(v.redacted).toBe(true);
          expect(v.args).toEqual({});
          expect(containsSensitive(`${v.title} ${v.body}`)).toBe(false);
          expect(`${v.title} ${v.body}`).not.toContain(evm);
          expect(`${v.title} ${v.body}`).not.toContain(amt);
        }
        if (q.discreet) {
          for (const v of q.list('inapp')) {
            expect(v.redacted).toBe(true);
            expect(v.args).toEqual({});
            expect(containsSensitive(`${v.title} ${v.body}`)).toBe(false);
          }
        } else {
          for (const v of q.list('inapp')) {
            expect(`${v.body}${JSON.stringify(v.args)}`).not.toContain(evm);
          }
        }
      } else if (op === 2) {
        q.setDiscreet(rng() < 0.7);
        q.setQuietHours(
          rng() < 0.2
            ? null
            : {
                startMinute: randInt(rng, 0, 1439),
                endMinute: randInt(rng, 0, 1439),
                utcOffsetMinutes: randInt(rng, -840, 840),
              },
        );
      } else if (op === 3) {
        const saved = clock.t;
        if (rng() < 0.2) {
          clock.t = pick(rng, [Number.NaN, -1, Number.POSITIVE_INFINITY]);
          expect(q.purgeExpired()).toBe(0);
          expect(q.push({ kind: 'sync_issue', dedupeKey: 'badclk' })).toEqual({
            outcome: 'rejected',
            reason: 'clock',
          });
          clock.t = saved;
        } else {
          clock.t += randInt(rng, 0, 50_000);
        }
      } else if (op === 4) {
        const quietNow = q.isQuietNow();
        const alerts = q.takeAlerts('lockscreen');
        for (const a of alerts) {
          expect(a.priority).not.toBe('low');
          if (quietNow) expect(a.priority).toBe('critical');
          expect(a.redacted).toBe(true);
          expect(a.args).toEqual({});
        }
      } else if (op === 5) {
        const snap = q.snapshot();
        const parsed = parseSnapshot(snap);
        expect(parsed.ok).toBe(true);
        const clone = new NotificationQueue({ now: () => clock.t, maxSize: 12 });
        expect(clone.restore(snap).ok).toBe(true);
        expect(clone.snapshot().records.length).toBeLessThanOrEqual(12);
      } else if (op === 6) {
        const before = q.snapshot();
        const badSnap = pick(rng, [
          null,
          { v: 1, seq: Number.MAX_SAFE_INTEGER, records: [] },
          { v: 2, seq: 0, records: [] },
          { v: 1, seq: 0, records: [{ id: 'n1', kind: 'sync_issue', dedupeKeys: ['a'], priority: 'normal', params: {}, count: 1, createdAt: 1, updatedAt: 1, expiresAt: 2, read: false, alerted: false }] },
        ]);
        expect(q.restore(badSnap).ok).toBe(false);
        expect(q.snapshot()).toEqual(before);
      } else {
        const hostileRec = q.snapshot().records[0];
        if (hostileRec) {
          const v1 = renderRecord(hostileRec, 'toast' as never, false, 'Inbox');
          expect(v1.surface).toBe('lockscreen');
          expect(v1.redacted).toBe(true);
          const v2 = renderRecord(hostileRec, 'inapp', undefined as never, 'Notification');
          expect(v2.redacted).toBe(true);
        }
        expect(validateParams(new Proxy({}, { ownKeys: () => { throw new Error('boom'); } })).ok).toBe(false);
        expect(isRecord(new Date())).toBe(false);
        expect(onlyKeys({ a: 1 }, ['a'])).toBe(true);
      }
    }

    // ------------------------------------------------------------------
    // Class 6 (1,600 cases): reminder-bridge invariants
    // ------------------------------------------------------------------
    for (let c = 0; c < 1600; c++) {
      executed++;
      const kind = c % 4;
      if (kind === 0) {
        const dueAtMs = randInt(rng, 0, 2_000_000);
        const graceMs = randInt(rng, 0, 100_000);
        const nowMs = dueAtMs + (rng() < 0.7 ? randInt(rng, 0, graceMs) + (rng() < 0.3 ? 0.5 : 0) : -1);
        const evm = `0x${randChars(rng, HEX_CHARS, 40)}`;
        const rem: ScheduledReminder = {
          v: 1,
          id: `rem_${c}`,
          dueAtMs,
          graceMs,
          amount: `${randInt(rng, 1, 500)}.25`,
          asset: 'USDC',
          address: evm,
          label: pick(rng, ['Rent', evm, 'a\uD800b']),
          priority: pick(rng, PRIORITIES),
        };
        const out = reminderToNotificationInput(rem, nowMs);
        if (nowMs >= dueAtMs && nowMs <= dueAtMs + graceMs) {
          expect(out).not.toBeNull();
          expect(intIn(out!.ttlMs, 1, 365 * DAY)).toBe(true);
          const rq = new NotificationQueue({ now: () => Math.floor(nowMs), discreet: true });
          const pushed = rq.push(out!);
          expect(pushed.outcome).toBe('added');
          expect(containsSensitive(`${rq.list('inapp')[0]!.title} ${rq.list('inapp')[0]!.body}`)).toBe(false);
        } else {
          expect(out).toBeNull();
        }
      } else if (kind === 1) {
        const badNow = pick(rng, [Number.NaN, -1, -0.1, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 9e15]);
        const rem: ScheduledReminder = { v: 1, id: 'r1', dueAtMs: 1000, graceMs: 1000 };
        expect(isReminderDue(rem, badNow)).toBe(false);
        expect(reminderToNotificationInput(rem, badNow)).toBeNull();
        expect(dueNotificationInputs([rem], badNow)).toEqual([]);
      } else if (kind === 2) {
        const sparse = new Array<ScheduledReminder>(5);
        sparse[0] = { v: 1, id: 'z', dueAtMs: 1000 };
        sparse[2] = { v: 1, id: 'a', dueAtMs: 1000 };
        sparse[4] = { v: 1, id: '../bad', dueAtMs: 1000 };
        const res = dueNotificationInputs(sparse, 1000);
        expect(res.map((x) => x.dedupeKey)).toEqual(['reminder:a:1000', 'reminder:z:1000']);
      } else {
        const hostile: unknown = pick(rng, [
          null,
          new Date(),
          { v: 1, id: 'ok', dueAtMs: 0, extra: 1 },
          { v: 1, get id() { throw new Error('boom'); } },
          new Proxy({ v: 1, id: 'a', dueAtMs: 0 }, { ownKeys: () => { throw new Error('boom'); } }),
        ]);
        expect(validateScheduledReminder(hostile).ok).toBe(false);
        expect(isReminderDue(hostile as ScheduledReminder, 0)).toBe(false);
        expect(reminderToNotificationInput(hostile as ScheduledReminder, 0)).toBeNull();
      }
    }

    expect(executed).toBe(FUZZ_TOTAL_CASES);
  });
});
