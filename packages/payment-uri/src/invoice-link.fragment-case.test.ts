import { describe, expect, it } from 'vitest';
import { INVOICE_FRAGMENT_PREFIX, parseInvoiceLink } from './invoice-link.js';
import { parsePaymentUri } from './parse.js';

// `@ghostpay/invoice-schema` compares FRAGMENT_PREFIX ('#gpi=v1.') exactly, and a browser keeps the fragment's case
// in `location.hash`. A link whose marker is not exactly `#gpi=v1.` cannot be opened, so the parser must reject it
// rather than return a lowercased (repaired) fragment.
const MARKERS = ['#GPI=V1.', '#Gpi=v1.', '#gpi=V1.', '#gPi=v1.'];

describe('invoice link fragment marker is case-sensitive (reject, never repair)', () => {
  it.each(MARKERS)('parseInvoiceLink rejects marker %s', (marker) => {
    expect(() => parseInvoiceLink(`https://example.com/pay${marker}abcd`)).toThrow('Invalid invoice link.');
    expect(() => parseInvoiceLink(`HTTPS://Example.com/pay${marker}abcd`)).toThrow('Invalid invoice link.');
  });

  it.each(MARKERS)('parsePaymentUri rejects marker %s', (marker) => {
    expect(() => parsePaymentUri(`https://example.com/pay${marker}abcd`)).toThrow('Invalid invoice link.');
  });

  it('returned fragment is exactly the fragment the link carries', () => {
    const link = 'HTTPS://Example.com/pay#gpi=v1.abcd';
    const p = parseInvoiceLink(link);
    expect(link.endsWith(p.fragment)).toBe(true);
    expect(p.fragment.startsWith(INVOICE_FRAGMENT_PREFIX)).toBe(true);
  });

  it('still accepts upper-case scheme and host (the only case folding the parser should do)', () => {
    const p = parseInvoiceLink('HTTPS://Example.COM/pay#gpi=v1.abcd');
    expect(p.origin).toBe('https://example.com');
    expect(p.host).toBe('example.com');
    expect(p.fragment).toBe('#gpi=v1.abcd');
    expect(p.payload).toBe('abcd');
  });
});
