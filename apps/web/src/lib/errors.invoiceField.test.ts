import { createInvoice, ForbiddenCharacterError, InvoiceError, SchemaError } from '@ghostpay/invoice-schema';
import { describe, expect, it, vi } from 'vitest';
import { SOURCE_CATALOG } from '../i18n/catalog';
import { SECURITY_KEYS } from '../i18n/securityKeys';
import { SOURCE_TRANSLATOR } from '../i18n/source';
import { createTranslator } from '../i18n/translator';
import { captureUserMessage, displayMessage, userMessage } from './errors';

const VALID_INVOICE_INPUT = {
  chainId: 84532,
  metaAddress:
    'st:eth:0x0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f8179802c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5',
  fiat: { currency: 'USD', minorUnits: '10000' },
  token: 'native',
  amountPolicy: { mode: 'fixed_token', tokenAmount: '100000000000000000' },
  quote: { source: 'fixed', timestamp: 1_800_000_000, expiresAt: 1_800_000_900, maxSlippageBps: 50 },
  expiresAt: 1_800_086_400,
  lineItems: [
    { description: 'Consulting', quantity: '1', unitMinorUnits: '5000' },
    { description: 'Review', quantity: '1', unitMinorUnits: '5000' },
  ],
  tax: { rateBps: 0, minorUnits: '0' },
  feePolicy: 'seller_pays',
  signer: '0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798',
} as const;

describe('captureUserMessage and userMessage invoice field precision (C6 C2)', () => {
  it('formats allowlisted line-item and memo field paths via error.invoice.field', () => {
    const allowed = [
      'lineItems',
      'lineItems[0]',
      'lineItems[0].description',
      'lineItems[1].description',
      'lineItems[1].quantity',
      'lineItems[49].unitMinorUnits',
      'memo',
    ] as const;

    for (const field of allowed) {
      const captured = captureUserMessage(new SchemaError(field));
      expect(captured).toEqual({
        key: 'error.invoice.field',
        values: { message: { key: 'error.invoice.schema' }, field },
      });
      expect(displayMessage(captured)).toBe(`The invoice is not valid and was rejected. (field: ${field})`);
    }
  });

  it('preserves ForbiddenCharacterError allowlisted field paths for refused descriptions and memos', () => {
    const descErr = new ForbiddenCharacterError('lineItems[1].description');
    expect(captureUserMessage(descErr)).toEqual({
      key: 'error.invoice.field',
      values: { message: { key: 'error.invoice.rejected' }, field: 'lineItems[1].description' },
    });
    expect(userMessage(descErr)).toBe('The invoice was rejected. (field: lineItems[1].description)');

    const memoErr = new ForbiddenCharacterError('memo');
    expect(userMessage(memoErr)).toBe('The invoice was rejected. (field: memo)');
  });

  it('names the offending line item for real invoice-schema refusals (empty, ZWJ, ZWNJ)', () => {
    const badDescriptions = [
      '',
      'Photos \u{1f468}\u200d\u{1f469}\u200d\u{1f467}',
      '\u0645\u06cc\u200c\u062e\u0648\u0627\u0647\u0645',
    ];
    for (const description of badDescriptions) {
      let thrown: unknown;
      try {
        createInvoice({
          ...VALID_INVOICE_INPUT,
          lineItems: [
            VALID_INVOICE_INPUT.lineItems[0],
            { description, quantity: '1', unitMinorUnits: '5000' },
          ],
        });
      } catch (e) {
        thrown = e;
      }
      expect(thrown).toBeInstanceOf(InvoiceError);
      expect(userMessage(thrown)).toContain('(field: lineItems[1].description)');
    }
  });

  it('falls back safely without leaking hostile, secret-bearing, out-of-bounds, or unexpected field strings (#286 item 5)', () => {
    const disallowed = [
      '',
      'fiat.minorUnits',
      'invoice-winter-sample',
      '76219.843',
      `0x${'ab'.repeat(20)}`,
      `0x${'cd'.repeat(32)}`,
      'lineItems[50].description',
      'lineItems[999].description',
      'lineItems[01].description',
      'lineItems[-1].description',
      'lineItems[0].secret',
      'memo.extra',
      '__proto__',
      'constructor.prototype',
      'passphrase=hunter2',
      'lineItems[0].description\n<script>alert(1)</script>',
      'lineItems[0].description; drop table',
      'a'.repeat(120),
    ];

    for (const field of disallowed) {
      const captured = captureUserMessage(new SchemaError(field));
      expect(captured).toEqual({ key: 'error.invoice.schema' });
      const rendered = displayMessage(captured);
      expect(rendered).toBe('The invoice is not valid and was rejected.');
      if (field.length > 0) expect(rendered).not.toContain(field);
    }

    const mutated = new InvoiceError('SCHEMA', 'raw secret passphrase leak', 'secret-input-value');
    const renderedMutated = userMessage(mutated);
    expect(renderedMutated).toBe('The invoice is not valid and was rejected.');
    expect(renderedMutated).not.toContain('secret');
    expect(renderedMutated).not.toContain('passphrase');
  });

  it('keeps error.invoice.field on a security-protected catalog key across draft locales', () => {
    expect(SECURITY_KEYS.has('error.invoice.field')).toBe(true);
    const t = vi.fn(SOURCE_TRANSLATOR.t);
    const text = userMessage(new SchemaError('lineItems[0].description'), t);
    expect(text).toBe('The invoice is not valid and was rejected. (field: lineItems[0].description)');
    expect(t).toHaveBeenCalledWith('error.invoice.schema', undefined);
    expect(t).toHaveBeenCalledWith('error.invoice.field', {
      message: 'The invoice is not valid and was rejected.',
      field: 'lineItems[0].description',
    });

    for (const locale of ['es', 'ja', 'ar'] as const) {
      const tr = createTranslator(locale, [
        { locale, messages: { 'error.invoice.field': 'UNREVIEWED {message} {field}', 'error.invoice.schema': 'UNREVIEWED' } },
        { locale: 'en', messages: SOURCE_CATALOG.messages },
      ]);
      expect(userMessage(new SchemaError('lineItems[1].description'), tr.t)).toBe(
        'The invoice is not valid and was rejected. (field: lineItems[1].description)',
      );
    }
  });
});
