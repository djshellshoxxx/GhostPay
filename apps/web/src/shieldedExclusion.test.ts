// @vitest-environment jsdom
import { createHash } from 'node:crypto';
import { canonicalize, encodeBase64Url, FRAGMENT_PREFIX, parseFragment } from '@ghostpay/invoice-schema';
import { screen } from '@testing-library/react';
import { createElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AppLean } from './AppLean';
import { makeServices, renderWith, setHash } from './test/render';

// Synthetic committed request from #963 ab7a125f, verified with verifyConfidentialRequest.
// Generated using sampleInvoice(), the test signing key and signConfidentialInvoice().
// Keep the cross-branch vector here so lean tests need no dormant runtime dependency.
const request = {
  signedInvoice: {
    schema: 'ghostpay.confidential-invoice/v1',
    invoice: {
      v: 1,
      chainId: 11155111,
      schemeId: 1,
      metaAddress:
        'st:eth:0x02f9308a019258c31049344f85f89d5229b531c845836f99b08601f113bce036f902e493dbf1c10d80f3581e4904930b1404cc6c13900ee0758474fa94abe8c4cd13',
      nonce: '53450ab8aa16cc8fbc6059b8bbcc9cd6',
      fiat: {
        currency: 'USD',
        minorUnits: '12345',
      },
      token: '0x4242424242424242424242424242424242424242',
      amountPolicy: {
        mode: 'fixed_token',
        tokenAmount: '1000000',
      },
      quote: {
        source: 'chainlink:usdc-usd',
        timestamp: 1800000000,
        expiresAt: 1800000600,
        maxSlippageBps: 50,
      },
      expiresAt: 1800003600,
      lineItems: [
        {
          description: 'Consulting, 2 hours',
          quantity: '2',
          unitMinorUnits: '5000',
        },
        {
          description: 'Café — état des lieux',
          quantity: '1',
          unitMinorUnits: '2000',
        },
      ],
      tax: {
        rateBps: 500,
        minorUnits: '345',
      },
      feePolicy: 'seller_pays',
      signer: '025cbdf0646e5db4eaa398f365f2ea7a0e3d419b7e0330e39ce92bddedcac4f9bc',
      memo: 'Thanks! Ref #42',
    },
    signature:
      '5bd76c771a6531954f786a11daac619465df98626f0171ad34cb839da39e8ef6538290c5521605ec345b5710dca8a73698eda28da56864a6d2ef6d8d2379c077',
    termsDigest: 'sha256:e89b7cafe64ede6ff2e75d9ce5da1eca5460481cc3d52f29f2073a9eb33a5a92',
  },
  terms: {
    schema: 'ghostpay.confidential-terms/v1',
    version: 1,
    invoiceDigest: '0xf1996ff25cf7343761248b12f45cace6cf36eb72c35dc842b65a4c600927c27b',
    chainId: 11155111,
    privacyMode: 'shielded-zk',
    asset: {
      protocolId: 'mock-pool',
      manifestDigest: 'sha256:acacacacacacacacacacacacacacacacacacacacacacacacacacacacacacacac',
    },
    signerPublicKey: '025cbdf0646e5db4eaa398f365f2ea7a0e3d419b7e0330e39ce92bddedcac4f9bc',
    signature:
      '1836e06f1ea7b814fadd51b185e6e310264964d43e9989d1c91fb295bde515e86a7562eb91d04ade83d71fbbcf2278556bb8748b166268aab365aa5441a843d7',
  },
};

afterEach(() => setHash(''));

function openInLean(value: unknown) {
  const services = makeServices();
  const rpc = vi.spyOn(services, 'createRpc');
  const wallets = vi.spyOn(services, 'discoverWallets');
  const fragment = FRAGMENT_PREFIX + encodeBase64Url(new TextEncoder().encode(canonicalize(value)));
  setHash(fragment);
  renderWith(createElement(AppLean), services);
  return { rpc, wallets, fragment };
}

describe('lean ordinary payments refuse committed shielded requests', () => {
  it('rejects a confidential envelope presented as an ordinary invoice', async () => {
    // Check the verified vector before asserting rejection, so a broken fixture cannot pass.
    expect(createHash('sha256').update(canonicalize(request)).digest('hex')).toBe(
      '472fcae43e5b0695e0617a6f7dfe7e79ea5d92953a02aaab9c851d97785a18e9',
    );
    const { rpc, wallets } = openInLean(request);
    expect(await screen.findByText('Invoice rejected')).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'Review payment' })).toBeNull();
    expect(window.location.hash).toBe('');
    expect(rpc).not.toHaveBeenCalled();
    expect(wallets).not.toHaveBeenCalled();
  });

  it('cannot reuse the envelope signature after stripping the privacy commitment', async () => {
    const { invoice, signature } = request.signedInvoice;
    const { rpc, wallets, fragment } = openInLean({ alg: 'none', inv: invoice, sig: signature });
    expect((await parseFragment(fragment)).trust).toBe('invalid-signature');
    expect((await screen.findAllByText(/signature is INVALID/)).length).toBeGreaterThan(0);
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Continue' }).disabled).toBe(true);
    expect(window.location.hash).toBe('');
    expect(rpc).not.toHaveBeenCalled();
    expect(wallets).not.toHaveBeenCalled();
  });
});
