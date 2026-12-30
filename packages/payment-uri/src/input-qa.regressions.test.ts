import { afterEach, describe, expect, it, vi } from 'vitest';
import * as F from './fixtures.testutil.js';
import {
  MAX_LABEL_BYTES,
  MAX_MEMO_BYTES,
  MAX_MESSAGE_BYTES,
  MAX_URI_LENGTH,
  PaymentUriError,
  buildBitcoinUri,
  buildChainAddress,
  buildEip681Erc20,
  buildEip681Native,
  buildSolanaPay,
  buildTronUri,
  checkText,
  hasMixedScript,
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
  recipientInfo,
  solanaAtomic,
  toAtomic,
} from './index.js';
import { buildQuery, parseQuery } from './query.js';

function expectCode(fn: () => unknown, code: PaymentUriError['code']): void {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught, `expected PaymentUriError(${code})`).toBeInstanceOf(PaymentUriError);
  expect((caught as PaymentUriError).code).toBe(code);
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('GP-INPUT-QA Step 2 red-phase regressions (@ghostpay/payment-uri)', () => {
  describe('BUG-URI-01: decimal.ts cap/type validation and getter TOCTOU', () => {
    it('rejects non-bigint/non-positive max cap in parseDecimal instead of bypassing upper bound', () => {
      for (const badMax of [undefined, null, Number.NaN, '10', 10, 0n, -1n]) {
        expectCode(() => parseDecimal('999999999999', 8, badMax as unknown as bigint), 'INVALID_AMOUNT');
      }
    });

    it('rejects invalid Decimal objects, non-positive mantissa, invalid scale and getter TOCTOU in toAtomic/solanaAtomic', () => {
      for (const badDecimal of [
        null,
        undefined,
        '1',
        { mantissa: -1n, scale: 0, canonical: '-1' },
        { mantissa: 0n, scale: 0, canonical: '0' },
        { mantissa: '1', scale: 0, canonical: '1' },
        { mantissa: 1n, scale: -1, canonical: '10' },
        { mantissa: 1n, scale: Number.NaN, canonical: '1' },
        { mantissa: 1n, scale: 0.5, canonical: '1' },
        { mantissa: 1n, scale: 78, canonical: '1' },
      ]) {
        expectCode(() => toAtomic(badDecimal as never, 8), 'INVALID_AMOUNT');
        expectCode(() => solanaAtomic(badDecimal as never, 9), 'INVALID_AMOUNT');
      }

      let mantissaReads = 0;
      let scaleReads = 0;
      const mutable = {
        canonical: '1',
        get mantissa() {
          mantissaReads += 1;
          return mantissaReads === 1 ? 5n : -5n;
        },
        get scale() {
          scaleReads += 1;
          return scaleReads === 1 ? 0 : 9;
        },
      };
      expect(toAtomic(mutable, 8)).toBe(500_000_000n);
      expect(mantissaReads).toBe(1);
      expect(scaleReads).toBe(1);
    });
  });

  describe('BUG-URI-02: eip681.ts leading-zero exponents, option bounds and getter TOCTOU', () => {
    it('rejects leading-zero scientific exponents while retaining valid canonical exponents', () => {
      for (const bad of ['1e00', '1e01', '1e003', '0.5e01', '2e001']) {
        expectCode(() => parseEip681Number(bad), 'INVALID_AMOUNT');
      }
      expect(parseEip681Number('1e0')).toBe(1n);
      expect(parseEip681Number('1e3')).toBe(1000n);
      expect(parseEip681Number('0.5e1')).toBe(5n);
      expect(parseEip681Number('2.014e18')).toBe(2014000000000000000n);
    });

    it('rejects null/non-object inputs and options, and snapshots expectedChainId once', () => {
      expectCode(() => parseEip681(`ethereum:${F.EVM}@1`, null as never), 'INVALID_INPUT');
      expectCode(() => buildEip681Native(null as never), 'INVALID_INPUT');
      expectCode(() => buildEip681Erc20(null as never), 'INVALID_INPUT');

      let reads = 0;
      const parsed = parseEip681(`ethereum:${F.EVM}@1`, {
        get expectedChainId() {
          reads += 1;
          return reads === 1 ? 1 : 999;
        },
      });
      expect(parsed.chainId).toBe(1);
      expect(reads).toBe(1);
    });
  });

  describe('BUG-URI-03: text.ts Unicode format/confusable space rejection and maxBytes guard', () => {
    it('rejects Cf format chars and non-ASCII space separators while keeping ASCII space and ordinary Unicode', () => {
      for (const unsafe of [
        'pay\uFFF9now',
        'pay\uFFFAnow',
        'pay\uFFFBnow',
        'pay\u070Fnow',
        'pay\u0600now',
        'pay\u00A0now',
        'pay\u1680now',
        'pay\u2000now',
        'pay\u200Anow',
        'pay\u202Fnow',
        'pay\u205Fnow',
      ]) {
        expectCode(() => checkText(unsafe, MAX_LABEL_BYTES), 'UNSAFE_TEXT');
      }
      expect(checkText('Café 日本語 😀 pay now', MAX_LABEL_BYTES)).toBe('Café 日本語 😀 pay now');
    });

    it('rejects U+2800 and U+3000 while keeping ASCII space and visible Braille', () => {
      expectCode(() => checkText('pay\u2800now', MAX_LABEL_BYTES), 'UNSAFE_TEXT');
      expectCode(() => checkText('pay\u3000now', MAX_LABEL_BYTES), 'UNSAFE_TEXT');
      expect(checkText('pay now', MAX_LABEL_BYTES)).toBe('pay now');
      expect(checkText('\u2801', MAX_LABEL_BYTES)).toBe('\u2801');
    });

    it('rejects invalid maxBytes bounds and handles non-string hasMixedScript safely', () => {
      for (const badCap of [Number.NaN, 0, -1, 1.5, Number.POSITIVE_INFINITY, '128']) {
        expectCode(() => checkText('hello', badCap as unknown as number), 'INVALID_INPUT');
      }
      expect(hasMixedScript(null as unknown as string)).toBe(false);
    });
  });

  describe('BUG-URI-04: bitcoin.ts strict BOLT11 syntax, BIP-21/BOLT11 amount conflict and builder snapshots', () => {
    const q60 = 'q'.repeat(60);

    it('rejects mixed-case, missing-1 separator and invalid bech32 chars in BOLT11', () => {
      expectCode(() => parseBitcoinUri(`bitcoin:?lightning=LnBc1${q60}`), 'INVALID_ADDRESS');
      expectCode(() => parseBitcoinUri(`bitcoin:?lightning=lnbc${q60}`), 'INVALID_ADDRESS');
      expectCode(() => parseBitcoinUri(`bitcoin:?lightning=lnbc1b${q60}`), 'INVALID_ADDRESS');
      expectCode(() => parseBitcoinUri(`bitcoin:?lightning=lnbc1i${q60}`), 'INVALID_ADDRESS');
      expectCode(() => parseBitcoinUri(`bitcoin:?lightning=lnbc1o${q60}`), 'INVALID_ADDRESS');
      expectCode(() => parseBitcoinUri(`bitcoin:?lightning=lnbc01m1${q60}`), 'INVALID_ADDRESS');
      expectCode(() => parseBitcoinUri(`bitcoin:?lightning=lnbc5k1${q60}`), 'INVALID_ADDRESS');
      expect(parseBitcoinUri(`bitcoin:?lightning=${`lnbc1${q60}`.toUpperCase()}`).lightning).toBe(`lnbc1${q60}`);
    });

    it('rejects conflicting BIP-21 amount vs BOLT11 amount and accepts exact matches across multipliers', () => {
      expectCode(() => parseBitcoinUri(`bitcoin:${F.BTC_BECH32}?amount=1&lightning=lnbc500m1${q60}`), 'INVALID_AMOUNT');
      expectCode(() => parseBitcoinUri(`bitcoin:${F.BTC_BECH32}?amount=0.000001&lightning=lnbc15n1${q60}`), 'INVALID_AMOUNT');
      expectCode(() => parseBitcoinUri(`bitcoin:${F.BTC_BECH32}?amount=1&lightning=lnbc500000000p1${q60}`), 'INVALID_AMOUNT');
      expectCode(() => parseBitcoinUri(`bitcoin:?lightning=lnbc210000011${q60}`), 'AMOUNT_OVERFLOW');

      expect(parseBitcoinUri(`bitcoin:${F.BTC_BECH32}?amount=1&lightning=lnbc11${q60}`).amountSats).toBe(100_000_000n);
      expect(parseBitcoinUri(`bitcoin:${F.BTC_BECH32}?amount=0.5&lightning=lnbc500m1${q60}`).amountSats).toBe(50_000_000n);
      expect(parseBitcoinUri(`bitcoin:${F.BTC_BECH32}?amount=0.00005&lightning=lnbc50u1${q60}`).amountSats).toBe(5_000n);
      expect(parseBitcoinUri(`bitcoin:${F.BTC_BECH32}?amount=0.000001&lightning=lnbc1000n1${q60}`).amountSats).toBe(100n);
      expect(parseBitcoinUri(`bitcoin:${F.BTC_BECH32}?amount=0.000001&lightning=lnbc1000000p1${q60}`).amountSats).toBe(100n);
      expect(parseBitcoinUri(`bitcoin:${F.BTC_BECH32}?amount=1&lightning=lnbc1${q60}`).amountSats).toBe(100_000_000n);
    });

    it('accepts a signet lntbs invoice as network test and rejects it with a mainnet address', () => {
      const ln = `lntbs1${q60}`;
      expect(parseBitcoinUri(`bitcoin:?lightning=${ln}`)).toMatchObject({ network: 'test', lightning: ln });
      expect(parseBitcoinUri(`bitcoin:${F.BTC_TESTNET}?lightning=${ln}`)).toMatchObject({ network: 'test', lightning: ln });
      expectCode(() => parseBitcoinUri(`bitcoin:${F.BTC_BECH32}?lightning=${ln}`), 'NETWORK_MISMATCH');
    });

    it('rejects null options/params and snapshots buildBitcoinUri fields once', () => {
      expectCode(() => parseBitcoinUri(`bitcoin:${F.BTC_BECH32}`, null as never), 'INVALID_INPUT');
      expectCode(() => buildBitcoinUri(null as never), 'INVALID_INPUT');

      let addrReads = 0;
      let spReads = 0;
      let labelReads = 0;
      let msgReads = 0;
      const uri = buildBitcoinUri({
        get address() {
          addrReads += 1;
          return addrReads === 1 ? F.BTC_BECH32 : undefined;
        },
        get silentPayment() {
          spReads += 1;
          return spReads === 1 ? F.spAddr('sp') : undefined;
        },
        get label() {
          labelReads += 1;
          return labelReads === 1 ? 'Alice' : '\u202eEvil';
        },
        get message() {
          msgReads += 1;
          return msgReads === 1 ? 'Order 1' : '\u0000Bad';
        },
      } as unknown as Parameters<typeof buildBitcoinUri>[0]);
      expect(addrReads).toBe(1);
      expect(spReads).toBe(1);
      expect(labelReads).toBe(1);
      expect(msgReads).toBe(1);
      const reparsed = parseBitcoinUri(uri);
      expect(reparsed.address?.canonical).toBe(F.BTC_BECH32);
      expect(reparsed.label).toBe('Alice');
      expect(reparsed.message).toBe('Order 1');
    });
  });

  describe('BUG-URI-05: runtime boundary & snapshot hardening across solana/tron/eip3770/parse/query/recipient', () => {
    it('snapshots buildSolanaPay fields once and rejects non-array references or null params', () => {
      expectCode(() => buildSolanaPay(null as never), 'INVALID_INPUT');
      expectCode(() => buildSolanaPay({ recipient: F.SOL, references: { length: 1 } as never }), 'INVALID_QUERY');
      expectCode(() => buildSolanaPay({ recipient: F.SOL, references: 'abc' as never }), 'INVALID_QUERY');

      const reads = { recipient: 0, amount: 0, splToken: 0, references: 0, label: 0, message: 0, memo: 0 };
      const uri = buildSolanaPay({
        get recipient() { reads.recipient += 1; return reads.recipient === 1 ? F.SOL : F.SOL2; },
        get amount() { reads.amount += 1; return reads.amount === 1 ? '1.5' : '999'; },
        get splToken() { reads.splToken += 1; return reads.splToken === 1 ? F.SOL_MINT : F.SOL2; },
        get references() { reads.references += 1; return reads.references === 1 ? [F.SOL_REF] : [F.SOL_REF2]; },
        get label() { reads.label += 1; return reads.label === 1 ? 'Shop' : 'Evil'; },
        get message() { reads.message += 1; return reads.message === 1 ? 'Msg' : 'Other'; },
        get memo() { reads.memo += 1; return reads.memo === 1 ? 'Memo' : 'Bad'; },
      });
      expect(reads).toEqual({ recipient: 1, amount: 1, splToken: 1, references: 1, label: 1, message: 1, memo: 1 });
      const parsed = parseSolanaPay(uri);
      expect(parsed.recipient.canonical).toBe(F.SOL);
      expect(parsed.amount?.canonical).toBe('1.5');
      expect(parsed.references).toEqual([F.SOL_REF]);
    });

    it('rejects null params/options in tron, eip3770, parse, query and recipientInfo', () => {
      expectCode(() => buildTronUri(null as never), 'INVALID_INPUT');
      expectCode(() => parseChainAddress(`eth:${F.EVM}`, null as never), 'INVALID_INPUT');
      expectCode(() => buildChainAddress(1, F.EVM, null as never), 'INVALID_INPUT');
      expectCode(() => parsePaymentUri(`ethereum:${F.EVM}`, null as never), 'INVALID_INPUT');
      expectCode(() => pctDecode('a'.repeat(MAX_URI_LENGTH + 1)), 'TOO_LONG');
      expectCode(() => pctEncode('a'.repeat(MAX_URI_LENGTH + 1)), 'TOO_LONG');
      expectCode(() => parseQuery(`a=${'b'.repeat(MAX_URI_LENGTH)}`, { foldKeys: false }), 'TOO_LONG');
      expectCode(() => parseQuery('a=1', null as never), 'INVALID_INPUT');
      expectCode(() => parseQuery('a=1', { foldKeys: false, maxParams: 0 }), 'INVALID_INPUT');
      expectCode(() => buildQuery(null as never), 'INVALID_INPUT');
      expectCode(() => recipientInfo('bad' as never, F.EVM), 'INVALID_INPUT');
      expectCode(() => recipientInfo('evm', ''), 'INVALID_INPUT');
      expectCode(() => recipientInfo('evm', null as never), 'INVALID_INPUT');
    });
  });

  describe('§4 & §8 security/privacy controls', () => {
    it('never double-decodes percent escapes, rejects embedded credentials, null bytes, wrong-chain addresses and redirect confusion', () => {
      expect(parseBitcoinUri(`bitcoin:${F.BTC_BECH32}?label=%2520`).label).toBe('%20');
      expectCode(() => parseBitcoinUri(`bitcoin:${F.BTC_BECH32}?amount=%2531`), 'INVALID_AMOUNT');
      expectCode(() => parseBitcoinUri(`bitcoin:${F.BTC_BECH32}\u0000`), 'INVALID_ENCODING');
      expectCode(() => parseEip681(`ethereum:user@${F.EVM}`), 'INVALID_CHAIN_ID');
      expectCode(() => parseBitcoinUri(`bitcoin:user@${F.BTC_BECH32}`), 'INVALID_ADDRESS');
      expectCode(() => parseSolanaPay(`solana:user@${F.SOL}`), 'INVALID_ADDRESS');
      expectCode(() => parseTronUri(`tron:user@${F.TRX}`), 'INVALID_ADDRESS');
      expectCode(() => parsePaymentUri('https://a.example@evil.example/pay#gpi=v1.AAAA'), 'INVALID_LINK');
      expectCode(() => parsePaymentUri('https://a.example\\evil.example/pay#gpi=v1.AAAA'), 'INVALID_LINK');
      expectCode(() => parsePaymentUri('javascript:alert(1)'), 'INVALID_CHAIN_ID');
      expectCode(() => parseBitcoinUri(`bitcoin:${F.EVM}`), 'INVALID_ADDRESS');
      expectCode(() => parseEip681(`ethereum:${F.BTC_BECH32}`), 'INVALID_ADDRESS');
      expectCode(() => parseSolanaPay(`solana:${F.EVM}`), 'INVALID_ADDRESS');
      expectCode(() => parseTronUri(`tron:${F.EVM}`), 'INVALID_ADDRESS');
      expectCode(() => parseEip681(`ethereum:${F.EVM}@10`, { expectedChainId: 1 }), 'CHAIN_MISMATCH');
      expectCode(() => parseBitcoinUri(`bitcoin:${F.BTC_TESTNET}`, { expectedNetwork: 'main' }), 'NETWORK_MISMATCH');
      expect(MAX_MESSAGE_BYTES).toBe(512);
      expect(MAX_MEMO_BYTES).toBe(256);
    });

    it('makes zero network calls and zero console logs, and errors never echo secret sentinel inputs', () => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() => {
        throw new Error('network forbidden');
      });
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

      const sentinel = 'CANARY_SECRET_TOKEN_998877';
      expect(parseBitcoinUri(`bitcoin:${F.BTC_BECH32}?amount=1.25&label=Shop`).amountSats).toBe(125_000_000n);
      expect(parseInvoiceLink(`https://example.test/pay#gpi=v1.${'A'.repeat(24)}`).host).toBe('example.test');
      for (const bad of [
        `ethereum:${sentinel}`,
        `bitcoin:${sentinel}`,
        `solana:${sentinel}`,
        `tron:${sentinel}`,
        `https://${sentinel}.example/pay#gpi=v1.AAAA`,
        `eth:${sentinel}`,
      ]) {
        try {
          parsePaymentUri(bad);
        } catch (err) {
          expect(err).toBeInstanceOf(PaymentUriError);
          expect((err as Error).message).not.toContain(sentinel);
        }
      }

      expect(fetchSpy).not.toHaveBeenCalled();
      expect(logSpy).not.toHaveBeenCalled();
      expect(warnSpy).not.toHaveBeenCalled();
      expect(errSpy).not.toHaveBeenCalled();
    });
  });
});
