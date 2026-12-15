import { describe, expect, it } from 'vitest';
import * as F from './fixtures.testutil.js';
import {
  MAX_LABEL_BYTES,
  PaymentUriError,
  buildBitcoinUri,
  buildChainAddress,
  buildEip681Erc20,
  buildEip681Native,
  buildSolanaPay,
  buildTronUri,
  checkText,
  parseBitcoinUri,
  parseChainAddress,
  parseDecimal,
  parseEip681,
  parseEip681Number,
  parseInvoiceLink,
  parsePaymentUri,
  parseSolanaPay,
  parseTronUri,
  pctDecode,
  pctEncode,
  toAtomic,
} from './index.js';

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t ^= t + Math.imul(t ^ (t >>> 7), 61 | t);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const pick = <T>(r: () => number, xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;

describe('GP-INPUT-QA CI seeded fuzz (@ghostpay/payment-uri)', () => {
  it('seed 0x47505511: 1,500 payment URI mutations preserve safety & round-trip invariants', () => {
    const r = mulberry32(0x47505511);
    const sentinel = 'SENTINEL_URI_KEY_42';
    const seeds = [
      buildEip681Native({ address: F.EVM, chainId: 1, value: 123456n }),
      buildEip681Erc20({ token: F.EVM2, recipient: F.EVM3, chainId: 84532, amount: 777n }),
      buildBitcoinUri({ address: F.BTC_BECH32, amountSats: 25_000n, label: 'Cafe' }),
      buildSolanaPay({ recipient: F.SOL, amount: '1.25', splToken: F.SOL_MINT, references: [F.SOL_REF] }),
      buildTronUri({ recipient: F.TRX, amount: '4.5', network: 'nile' }),
      buildChainAddress(8453, F.EVM),
      `https://example.test/pay#gpi=v1.${'A'.repeat(24)}`,
    ];
    const inject = ['\u0000', '\u202e', '\uFFF9', '\u00A0', '%', '%00', '%2520', '@', '?', '&', '=', '#', '+', ' ', 'e01', '9', 'x', sentinel];

    for (let i = 0; i < 1500; i++) {
      const base = pick(r, seeds);
      const pos = Math.floor(r() * (base.length + 1));
      const del = Math.floor(r() * 4);
      const mutated = base.slice(0, pos) + pick(r, inject) + base.slice(pos + del);
      try {
        const parsed = parsePaymentUri(mutated);
        if (parsed.kind === 'eip681') {
          if (parsed.value.kind === 'native') {
            const rebuilt = buildEip681Native({
              address: parsed.value.recipient.canonical,
              ...(parsed.value.chainId === undefined ? {} : { chainId: parsed.value.chainId }),
              ...(parsed.value.value === undefined ? {} : { value: parsed.value.value }),
            });
            expect(parseEip681(rebuilt).recipient.canonical).toBe(parsed.value.recipient.canonical);
          } else {
            expect(parsed.value.recipient.canonical).toMatch(/^0x[0-9a-fA-F]{40}$/);
          }
        } else if (parsed.kind === 'bitcoin' && parsed.value.address && parsed.value.ignored.length === 0 && !parsed.value.lightning) {
          const rebuilt = buildBitcoinUri({
            address: parsed.value.address.canonical,
            ...(parsed.value.silentPayment ? { silentPayment: parsed.value.silentPayment.canonical } : {}),
            ...(parsed.value.amountSats === undefined ? {} : { amountSats: parsed.value.amountSats }),
            ...(parsed.value.label === undefined ? {} : { label: parsed.value.label }),
            ...(parsed.value.message === undefined ? {} : { message: parsed.value.message }),
          });
          expect(parseBitcoinUri(rebuilt).amountSats).toBe(parsed.value.amountSats);
        } else if (parsed.kind === 'solana-pay') {
          expect(parseSolanaPay(mutated).recipient.canonical).toBe(parsed.value.recipient.canonical);
        } else if (parsed.kind === 'tron') {
          expect(parseTronUri(mutated).recipient.canonical).toBe(parsed.value.recipient.canonical);
        } else if (parsed.kind === 'eip3770') {
          expect(parseChainAddress(mutated).address).toBe(parsed.value.address);
        } else if (parsed.kind === 'invoice-link') {
          expect(parseInvoiceLink(mutated).host).toBe(parsed.value.host);
        }
      } catch (err) {
        expect(err).toBeInstanceOf(PaymentUriError);
        expect((err as Error).message).not.toContain(sentinel);
      }
    }
  });

  it('seed 0x47504111: 1,500 amount/decimal & EIP-681 number boundaries enforce canonical exactness', () => {
    const r = mulberry32(0x47504111);
    const tokens = ['0', '0.0', '01', '-1', '+1', '1e0', '1e00', '1e01', '1.5e1', '1.55e1', '1e78', '1e-1', '1.', '.5', '9999999999999999999999999999', '0.000000001', 'Infinity', 'NaN', '1_000', '1,000', '1.25'];
    for (let i = 0; i < 1500; i++) {
      const a = pick(r, tokens) + (r() < 0.2 ? pick(r, ['0', '.', 'e', '00', ' ']) : '');
      const scale = Math.floor(r() * 20) - 1;
      try {
        const d = parseDecimal(a, scale, 10n ** 30n);
        expect(d.mantissa > 0n).toBe(true);
        expect(d.canonical).toMatch(/^(0|[1-9][0-9]*)(?:\.[0-9]*[1-9])?$/);
        expect(toAtomic(d, scale) > 0n).toBe(true);
      } catch (err) {
        expect(err).toBeInstanceOf(PaymentUriError);
      }

      try {
        const v = parseEip681Number(a);
        expect(v > 0n && v <= (1n << 256n) - 1n).toBe(true);
        expect(a).not.toMatch(/[eE]0[0-9]/);
      } catch (err) {
        expect(err).toBeInstanceOf(PaymentUriError);
      }
    }
  });

  it('seed 0x47504511: 1,500 Unicode/percent-encoding inputs enforce fail-closed text & encoding guards', () => {
    const r = mulberry32(0x47504511);
    const unsafe = ['\u0000', '\u000a', '\u0600', '\u070f', '\u00a0', '\u1680', '\u2000', '\u200b', '\u202e', '\u202f', '\u205f', '\ufff9', '\ufffd', '\ud800', 'e\u0301'];
    const safe = ['a', 'Z', '0', ' ', 'é', '漢', '😀'];
    for (let i = 0; i < 1500; i++) {
      const dirty = r() < 0.6;
      const body = Array.from({ length: 1 + Math.floor(r() * 12) }, () => (dirty && r() < 0.3 ? pick(r, unsafe) : pick(r, safe))).join('');
      if (dirty) {
        try {
          const checked = checkText(body, MAX_LABEL_BYTES);
          expect(checked).toBe(checked.normalize('NFC'));
          expect(unsafe.some((u) => checked.includes(u))).toBe(false);
        } catch (err) {
          expect(err).toBeInstanceOf(PaymentUriError);
        }
      } else {
        const encoded = pctEncode(body);
        expect(pctDecode(encoded)).toBe(body);
      }
    }
  });
});
