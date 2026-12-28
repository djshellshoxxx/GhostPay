import { describe, expect, it } from 'vitest';
import {
  SchemaError,
  encodeFragment,
  parseFragment,
  validateInvoice,
} from './index.js';
import { sampleInvoice, sampleSigned, seededRng } from './fixtures.testutil.js';

describe('invoice-schema hardening regressions (2026-12-27)', () => {
  it('encodeFragment reads options.rng once', async () => {
    const signed = sampleSigned();
    let rngReads = 0;
    const rng = seededRng('first read');
    const opts = {
      encrypt: true,
      get rng() {
        rngReads++;
        return rngReads === 1 ? rng : seededRng('subsequent read');
      },
    };
    const frag = await encodeFragment(signed, opts);
    expect(rngReads).toBe(1);
    const parsed = await parseFragment(frag);
    expect(parsed.encrypted).toBe(true);
  });

  it('validateInvoice emits SchemaError for throwing Proxy objects instead of leaking proxy error', () => {
    const boom = new Proxy(
      {},
      {
        getPrototypeOf(): object {
          throw new Error('secret-proxy-failure');
        },
      },
    );
    expect(() => validateInvoice(boom)).toThrow(SchemaError);

    const badLineItems = new Proxy([], {
      ownKeys(): (string | symbol)[] {
        throw new Error('secret-lineitems-failure');
      },
    });
    expect(() => validateInvoice({ ...sampleInvoice(), lineItems: badLineItems })).toThrow(SchemaError);
  });
});
