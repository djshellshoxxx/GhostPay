import { describe, expect, it } from 'vitest';
import {
  SchemaError,
  encodeFragment,
  parseFragment,
  validateInvoice,
} from './index.js';
import { sampleInvoice, sampleSigned } from './fixtures.testutil.js';

describe('invoice-schema hardening regressions (2026-12-27)', () => {
  it('encodeFragment reads options.rng once', async () => {
    const signed = sampleSigned();
    let rngReads = 0;
    const makeRng = (fill: number) => ({
      getRandomValues<T extends ArrayBufferView | null>(arr: T): T {
        if (arr !== null) new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength).fill(fill);
        return arr;
      },
    });
    const rng1 = makeRng(0x42);
    const rng2 = makeRng(0x99);
    const opts = {
      encrypt: true,
      get rng() {
        rngReads++;
        return rngReads === 1 ? rng1 : rng2;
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
