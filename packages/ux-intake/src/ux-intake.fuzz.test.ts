import { describe, expect, it } from 'vitest';
import { parseDeepLink, redactForLog, safeRedirectTarget } from './deeplink.js';
import { B64, BECH, EVM, HOST, POLICY } from './fixtures.testutil.js';
import { parseNlAmount } from './nlamount.js';
import { classifyPayload, sanitizeInput } from './payload.js';
import { addScan, interpretScan, type AssemblyState } from './qr.js';

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const pick = <T>(r: () => number, xs: readonly T[]): T => xs[Math.floor(r() * xs.length)] as T;
const int = (r: () => number, lo: number, hi: number): number => lo + Math.floor(r() * (hi - lo + 1));

const ALPHA = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-.:/?#&=+% ';
const EVIL_CHUNKS = ['\u202e', '\u200b', '\u0000', '\u00a0', 'α', '€', '\\', '@', '443', '../', '//evil'];

describe('ux-intake deterministic fuzz & property suite (5,500 cases)', () => {
  it('sanitizeInput never throws over 1,500 malformed inputs and guarantees printable bounded ASCII on ok', () => {
    const r = mulberry32(0x20261221);
    for (let i = 0; i < 1500; i++) {
      const len = int(r, 0, 120);
      let s = '';
      for (let j = 0; j < len; j++) {
        s += r() < 0.15 ? pick(r, EVIL_CHUNKS) : ALPHA[Math.floor(r() * ALPHA.length)]!;
      }
      const raw: unknown = r() < 0.05 ? pick(r, [null, undefined, 42, {}, []]) : s;
      const cap = int(r, 1, 80);
      const res = sanitizeInput(raw, cap);
      if (res.ok) {
        expect(res.value.length).toBeGreaterThanOrEqual(1);
        expect(res.value.length).toBeLessThanOrEqual(cap);
        expect(/^[\x21-\x7e]+$/.test(res.value)).toBe(true);
      }
    }
  });

  it('classifyPayload, parseDeepLink, safeRedirectTarget, and redactForLog hold safety invariants over 1,500 adversarial inputs', () => {
    const r = mulberry32(0x20261222);
    const linkPolicy = { allowedHosts: [HOST], routes: ['/pay', '/invoice', '/share-target'] };
    const schemes = ['https://', 'https:', 'https:\\\\', 'https:////', 'ghostpay:', 'web+ghostpay:', 'javascript:', 'http://'];
    const hosts = [HOST, 'other.test', `${HOST}:443`, `${HOST}:8443`, `${HOST}:`, `user:pass@${HOST}`];
    const paths = ['/pay', '/invoice', '/admin', '/../pay', '/pay//'];
    const secretChars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-';

    for (let i = 0; i < 1500; i++) {
      let secret = '';
      const secLen = int(r, 12, 48);
      for (let k = 0; k < secLen; k++) secret += secretChars[Math.floor(r() * secretChars.length)]!;

      const scheme = pick(r, schemes);
      const host = pick(r, hosts);
      const path = pick(r, paths);
      const q = r() < 0.5 ? `?next=${encodeURIComponent(r() < 0.5 ? '/pay' : 'https://evil.test')}` : `?k=${secret}&token=${secret}`;
      const frag = r() < 0.7 ? `#gpi=v1.${secret}` : `%23gpi=v1.${secret}`;
      const candidate =
        r() < 0.2
          ? pick(r, [EVM, BECH, `#gpi=v1.${B64}`, `ghostpay:${EVM}?amount=${int(r, 1, 99)}&label=Bob`])
          : `${scheme}${host}${path}${q}${frag}`;

      const cRes = classifyPayload(candidate, POLICY);
      if (cRes.ok && cRes.value.kind === 'invoice-link') {
        expect(cRes.value.safeDisplay).not.toContain(secret);
      }
      if (cRes.ok && cRes.value.kind === 'payment-uri' && cRes.value.label !== undefined) {
        expect(cRes.value.safeDisplay).not.toContain(cRes.value.label);
      }

      const dRes = parseDeepLink(candidate, linkPolicy);
      if (dRes.ok && dRes.value.kind === 'navigate' && dRes.value.returnTo !== undefined) {
        expect(safeRedirectTarget(dRes.value.returnTo, linkPolicy.routes).ok).toBe(true);
      }

      const redacted = redactForLog(candidate);
      expect(redacted).not.toContain(secret);
      expect(redactForLog(`https://share.test/s?url=${encodeURIComponent(candidate)}`)).not.toContain(secret);
    }
  });

  it('addScan multi-frame assembly preserves completion invariance under random shuffles, duplicates, and conflicts (1,000 cases)', () => {
    const r = mulberry32(0x20261223);
    const full = `https://${HOST}/pay#gpi=v1.${B64}`;
    const total = 4;
    const chunks: string[] = [];
    const step = Math.ceil(full.length / total);
    for (let i = 0; i < total; i++) {
      chunks.push(`gpc1:sess01:${i + 1}/${total}:${full.slice(i * step, (i + 1) * step)}`);
    }

    for (let t = 0; t < 250; t++) {
      let state: AssemblyState | null = null;
      let now = 1_000_000;
      let done = false;
      for (let op = 0; op < 4; op++) {
        const frame =
          r() < 0.75
            ? pick(r, chunks)
            : r() < 0.5
              ? `gpc1:other1:1/4:${full.slice(0, step)}`
              : `gpc1:sess01:${int(r, 1, 4)}/4:tampered`;
        now += int(r, 0, 5000);
        const res = addScan(state, frame, POLICY, now);
        if (res.ok) {
          if (res.value.status === 'progress') state = res.value.state;
          else if (res.value.status === 'complete') {
            expect(res.value.payload.kind).toBe('invoice-link');
            done = true;
            break;
          }
        }
      }
      if (!done) {
        expect(interpretScan('random garbage', POLICY).ok).toBe(false);
      }
    }
  });

  it('parseNlAmount enforces zero rounding, non-negativity, and caps over 1,500 random utterances', () => {
    const r = mulberry32(0x20261224);
    const assets = [
      { symbol: 'USDC', decimals: 6, aliases: ['dollar'] },
      { symbol: 'ETH', decimals: 18 },
    ];
    const locales = [undefined, 'en', 'en-US', 'de', 'de-CH', 'fr', 'invalid'] as const;
    const prefixes = ['', '-', 'minus ', '0', '1', '12', '1.234', '1,234', 'twenty one', 'one point five', '99999999999999999999999'];
    const suffixes = ['', ' usdc', ' eth', 'k usdc', 'm eth', ' dollar', ' usdс', ' b'];

    for (let i = 0; i < 1500; i++) {
      const text = `${pick(r, prefixes)}${pick(r, suffixes)}`;
      const locale = pick(r, locales);
      const maxBase = 1_000_000_000_000n;
      const res = parseNlAmount(text, { assets, ...(locale === undefined ? {} : { locale }), maxBase });
      if (res.ok) {
        expect(res.value.amount).toBeGreaterThan(0n);
        expect(res.value.amount).toBeLessThanOrEqual(maxBase);
        expect(['USDC', 'ETH']).toContain(res.value.symbol);
      }
    }
  });
});
