import { describe, expect, it } from 'vitest';
import { registryAssetResolver } from './assets';

describe('registryAssetResolver', () => {
  it('resolves a chain native asset with 18 decimals', () => {
    expect(registryAssetResolver(11155111, 'native')).toEqual({ symbol: 'ETH', decimals: 18 });
    expect(registryAssetResolver(80002, 'native')).toEqual({ symbol: 'POL', decimals: 18 });
  });
  it('resolves an allowlisted token by lowercase address with its registry decimals', () => {
    expect(registryAssetResolver(11155111, '0x1c7d4b196cb0c7b01d743fbc6116a902379c7238')).toEqual({ symbol: 'USDC', decimals: 6 });
    expect(registryAssetResolver(84532, '0x808456652fdb597867f38412077a9182bf77359f')).toEqual({ symbol: 'EURC', decimals: 6 });
  });
  it('knows nothing about an unlisted token, a token on the wrong chain, or an unknown chain', () => {
    expect(registryAssetResolver(11155111, `0x${'9a'.repeat(20)}`)).toBeUndefined();
    expect(registryAssetResolver(97, '0x1c7d4b196cb0c7b01d743fbc6116a902379c7238')).toBeUndefined();
    expect(registryAssetResolver(999_999, 'native')).toBeUndefined();
    expect(registryAssetResolver(999_999, '0x1c7d4b196cb0c7b01d743fbc6116a902379c7238')).toBeUndefined();
  });
});
