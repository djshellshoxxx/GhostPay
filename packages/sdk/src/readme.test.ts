import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { META, NOW, SIGNER, key } from './fixtures.testutil.js';

// readme:start seller
import { signerPublicKeyHex } from '@ghostpay/invoice-schema';
import { createClient, type NewInvoice } from './index.js';

const payPage = 'https://pay.example.test/GhostPay/';
const client = createClient();

async function makeLink(signingKey: Uint8Array, metaAddress: string, nowSeconds: number) {
  try {
    const expiresAt = nowSeconds + 3600;
    const fields: NewInvoice = {
      chainId: 84532,
      metaAddress,
      signer: signerPublicKeyHex(signingKey),
      token: 'native',
      amountPolicy: { mode: 'fixed_token', tokenAmount: '1000000000000000' },
      feePolicy: 'seller_pays',
      quote: { source: 'seller:fixed', timestamp: nowSeconds, expiresAt, maxSlippageBps: 0 },
      expiresAt,
      fiat: { currency: 'USD', minorUnits: '0' },
      tax: { rateBps: 0, minorUnits: '0' },
      lineItems: [],
    };
    const invoice = client.invoices.build(fields);
    const signed = client.invoices.sign(invoice, signingKey);
    return client.invoices.toLink(signed, { baseUrl: payPage, encrypt: true });
  } finally {
    signingKey.fill(0);
  }
}
// readme:end seller

// readme:start payer
async function reviewLink(link: string, trustedSigner: string, nowSeconds: number) {
  if (!link.startsWith(payPage + '#gpi=v1.')) return { status: 'wrong-page' } as const;
  const result = await client.invoices.verify(link, {
    nowSeconds,
    expectedChainId: 84532,
    pinnedSigners: [trustedSigner],
  });
  if (!result.parsed) return { status: 'rejected', code: result.invoiceCode } as const;
  const { verdict, invoice } = result;
  if (!verdict.ok) return { status: 'blocked', blockers: verdict.blockers } as const;
  if (!verdict.mayShowVerifiedSeller) return { status: 'unknown-key' } as const;
  return { status: 'review', invoice, warnings: verdict.warnings } as const;
}
// readme:end payer

// Check every TypeScript fence against the example that runs here. Use the local SDK
// entry point in tests so a pre-existing package build cannot hide source changes.
const source = readFileSync(new URL(import.meta.url), 'utf8');
const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
function region(name: string): string {
  const start = `// readme:start ${name}\n`;
  const end = `\n// readme:end ${name}`;
  const body = source.split(start)[1]?.split(end)[0];
  if (!body) throw new Error(`Missing example ${name}`);
  return body.replace("from './index.js'", "from '@ghostpay/sdk'");
}

describe('portable SDK guide', () => {
  it('matches every documented TypeScript example to the tested code', () => {
    const examples = [...readme.matchAll(/^```ts\n([\s\S]*?)\n```$/gm)].map((m) => m[1]);
    expect(examples).toEqual([region('seller'), region('payer')]);
  });

  it('reviews the encrypted testnet invoice locally and clears the supplied key', async () => {
    const signingKey = key(7);
    const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected network call'));
    try {
      const link = await makeLink(signingKey, META, NOW);
      expect(signingKey).toEqual(new Uint8Array(32));
      expect(await reviewLink(link, SIGNER, NOW)).toMatchObject({
        status: 'review', warnings: [],
        invoice: {
          chainId: 84532, metaAddress: META, signer: SIGNER, feePolicy: 'seller_pays',
          amountPolicy: { mode: 'fixed_token', tokenAmount: '1000000000000000' },
        },
      });
      const fragment = new URL(link).hash;
      expect(await client.invoices.parseLink(fragment)).toMatchObject({ encrypted: true });
      expect(await client.invoices.verify(fragment, { nowSeconds: NOW, expectedChainId: 11155111 }))
        .toMatchObject({ parsed: true, verdict: { blockers: ['chain-mismatch'] } });
      expect(fetch).not.toHaveBeenCalled();
    } finally { fetch.mockRestore(); }
  });

  it('clears the key even when an invalid recipient stops creation', async () => {
    const signingKey = key(7);
    await expect(makeLink(signingKey, 'bad', NOW)).rejects.toMatchObject({ code: 'INVOICE', invoiceCode: 'SCHEMA', path: 'metaAddress' });
    expect(signingKey).toEqual(new Uint8Array(32));
  });

  it('requires the exact checkout page and an independent pin even with a valid signature', async () => {
    const link = await makeLink(key(7), META, NOW);
    const fragment = new URL(link).hash;
    for (const prefix of ['https://other.example.test/GhostPay/', payPage + 'elsewhere', payPage + '?track=1', '']) {
      expect(await reviewLink(prefix + fragment, SIGNER, NOW)).toEqual({ status: 'wrong-page' });
    }
    expect(await reviewLink(link, signerPublicKeyHex(key(8)), NOW)).toEqual({ status: 'unknown-key' });
    expect(await reviewLink(link, SIGNER, NOW + 3600)).toEqual({ status: 'blocked', blockers: ['invoice-expired'] });
    expect(await reviewLink(payPage + '#gpi=v1.@@@', SIGNER, NOW)).toEqual({ status: 'rejected', code: 'BASE64URL' });
  });
});
