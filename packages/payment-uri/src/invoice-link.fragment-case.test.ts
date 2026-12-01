import { describe, expect, it } from 'vitest';
import { PaymentUriError } from './errors.js';
import { buildInvoiceLink, parseInvoiceLink } from './invoice-link.js';
import { parsePaymentUri } from './parse.js';

const PAYLOAD = 'AaZz09_-';
const PREFIX = '#gpi=v1.';

// Exhaust all 16 case variants of the four letters in the fixed fragment prefix.
const prefixes = Array.from({ length: 16 }, (_, mask) => {
  let bit = 0;
  return PREFIX.replace(/[a-z]/g, (letter) => (mask & (1 << bit++)) === 0 ? letter : letter.toUpperCase());
});

describe('invoice fragment prefix case', () => {
  it.each(prefixes.filter((prefix) => prefix !== PREFIX))('refuses noncanonical prefix %s without rewriting it', (prefix) => {
    const link = `https://invoice.example/pay${prefix}${PAYLOAD}`;
    const rejection = new PaymentUriError('INVALID_LINK');
    expect(() => parseInvoiceLink(link)).toThrow(rejection);
    expect(() => parsePaymentUri(link)).toThrow(rejection);
    expect(() => buildInvoiceLink('https://invoice.example', `${prefix}${PAYLOAD}`)).toThrow(rejection);
  });

  it.each(['https://Invoice.Example', 'HTTPS://INVOICE.EXAMPLE', 'hTtPs://invoice.example'])('preserves the browser hash and payload case for %s', (origin) => {
    const fragment = `${PREFIX}${PAYLOAD}`;
    const link = `${origin}/pay${fragment}`;
    const parsed = parseInvoiceLink(link, { allowedHosts: ['invoice.example'] });
    expect(parsed.fragment).toBe(new URL(link).hash);
    expect(parsed.payload).toBe(PAYLOAD);
    expect(parsed.origin).toBe('https://invoice.example');
    expect(buildInvoiceLink(origin, fragment)).toBe(`https://invoice.example/pay${fragment}`);
    expect(parsePaymentUri(link)).toEqual({ kind: 'invoice-link', value: parsed });
  });

  it('retains mixed-case local HTTP development links with the exact fragment', () => {
    const link = `HtTp://LOCALHOST:5173/pay${PREFIX}${PAYLOAD}`;
    const parsed = parseInvoiceLink(link, { allowLocalDev: true });
    expect(parsed.origin).toBe('http://localhost:5173');
    expect(parsed.fragment).toBe(new URL(link).hash);
    expect(parsed.payload).toBe(PAYLOAD);
    expect(() => parseInvoiceLink(link)).toThrow(new PaymentUriError('INVALID_LINK'));
  });
});
