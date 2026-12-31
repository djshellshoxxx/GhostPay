import { describe, expect, it, vi } from 'vitest';
import { browserRuntime } from './runtime';

describe('browser runtime', () => {
  it('derives deposit secrets on the page without fetching a proof file', async () => {
    const fetchFn = vi.fn(() => Promise.reject(new Error('not expected')));
    const crypto = await browserRuntime.createCrypto(fetchFn, 'https://app.test/');
    const secrets = crypto.depositSecrets(new Uint8Array(16).fill(7), 1n, 0n);
    expect(secrets.precommitment).toBe(crypto.precommitment(secrets.nullifier, secrets.secret));
    expect(fetchFn).not.toHaveBeenCalled();
    expect(browserRuntime.manifest.entries.some((e) => e.route === 'privacy-pools')).toBe(true);
    expect(browserRuntime.storage()).toMatchObject({ keys: expect.any(Function) as unknown });
  }, 60_000);
});
