import { afterEach, describe, expect, it, vi } from 'vitest';
import * as adapters from '@ghostpay/chain-adapters';
import { buildInvoiceLink, tokenChoices, type InvoiceForm } from './invoiceCreate';
import { loadBundledManifest } from './manifest';
import { inSepoliaReview, matchesSepoliaCandidate } from './sepoliaReview';

const chainId = 11155111;
const usdc = '0x1c7d4b196cb0c7b01d743fbc6116a902379c7238';
const eurc = '0x08210f9170f89ab7658f0b5e3ff39b0e03c594d4';
const form: InvoiceForm = {
  chainId, token: usdc, currency: 'USD', lineItems: [], taxRatePercent: '0', feePolicy: 'payer_pays',
  amountMode: 'fixed_token', tokenAmount: '1', expiryHours: 1, quoteTtlMinutes: 5, maxSlippageBps: 50,
  memo: '', encrypt: false,
};

afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

describe('Sepolia review build', () => {
  it('leaves the general build unchanged', () => {
    expect(inSepoliaReview()).toBe(false);
    expect(tokenChoices(chainId).map((choice) => choice.value)).toEqual(['native', usdc, eurc]);
  });

  it('recognizes only the exact approved registry entry and refuses drift', () => {
    expect(matchesSepoliaCandidate(chainId, usdc)).toBe(true);
    const row = adapters.findToken(chainId, usdc);
    if (!row) throw new Error('missing Sepolia USDC');
    const lookup = vi.spyOn(adapters, 'findToken');
    for (const change of [{ decimals: 18 }, { symbol: 'EURC' }, { permit: false }, { blacklistCapable: false },
      { nonStandardApprove: true }, { chainId: 1 }]) {
      lookup.mockReturnValueOnce({ ...row, ...change });
      expect(matchesSepoliaCandidate(chainId, usdc)).toBe(false);
    }
    lookup.mockReturnValueOnce(undefined);
    expect(matchesSepoliaCandidate(chainId, usdc)).toBe(false);
  });

  it('disables every network before manifest access or key use, including the candidate', async () => {
    vi.stubEnv('MODE', 'sepolia-review');
    expect(inSepoliaReview()).toBe(true);
    for (const id of [...adapters.CHAINS.map((chain) => chain.chainId), 999999]) {
      const source = Object.defineProperty({}, String(id), { get() { throw new Error('unexpected manifest access'); } });
      expect(loadBundledManifest(id, source)).toEqual({ status: 'absent' });
      expect(tokenChoices(id)).toEqual([]);
    }
    await expect(buildInvoiceLink(form, 'https://example.invalid/', 1)).rejects.toMatchObject({
      translation: { key: 'pay.error.noManifest' },
    });
  });

  it('blocks restored or injected chain and token choices before invoice signing', async () => {
    vi.stubEnv('MODE', 'sepolia-review');
    for (const change of [{ chainId: 1 }, { chainId: 84532 }, { token: 'native' }, { token: eurc }, { token: usdc + '0' }]) {
      const draft = { ...form, ...change };
      expect(matchesSepoliaCandidate(draft.chainId, draft.token)).toBe(false);
      await expect(buildInvoiceLink(draft, 'https://example.invalid/', 1)).rejects.toMatchObject({
        translation: { key: 'error.invoiceCreate.thatTokenIsNotOnTheAllowlistForThisChain' },
      });
    }
  });
});
