import { TESTNET_MANIFEST, parseManifest, ExternalPoolError, MemoryVaultStorage, Vault } from '@ghostpay/external-pools';
import { RelayOutcomeUnknownError, RelayQuoteExpiredError, RelayerBelowMinimumError, RelayerHttpError } from '@ghostpay/external-pools-privacypools';
import { describe, expect, it } from 'vitest';
import { UserFacingError } from '../../lib/errors';
import { poolAvailability } from './availability';
import { poolEngine } from './engine';
import { PrivatePathError, poolMessage } from './messages';
import { SEPOLIA } from './review';
import { setup } from './view.testutil';

const health = (lifecycle: string) => ({ health: () => Promise.resolve({ lifecycle } as never) });

describe('direct connections that are not allowed', () => {
  it('does not ask the approval list while blocked, and reports the search as incomplete', async () => {
    const s = setup();
    const asked: string[] = [];
    let blocked = true;
    const engine = poolEngine({
      manifest: s.runtime.manifest, rpc: s.rpc, crypto: await s.runtime.createCrypto(s.services.fetchFn, 'http://localhost/'), nowMs: () => 0,
      fetchFn: (url) => { asked.push(url); return Promise.reject(new Error('offline')); },
      assertMayConnect: () => { if (blocked) throw new PrivatePathError(); },
    });
    const vault = await Vault.create(new MemoryVaultStorage(), 'violet comet maple lantern', { N: 1 << 14, r: 8, p: 1 });
    // Saving a backup gives the vault the seed a search for notes needs.
    await engine.session(vault).exportBackup('violet comet maple lantern');
    await expect(engine.session(vault).recover(SEPOLIA)).resolves.toMatchObject({ complete: false });
    expect(asked).toEqual([]);

    blocked = false;
    await engine.session(vault).recover(SEPOLIA);
    expect(asked[0]).toMatch(/^https:\/\/dw\.0xbow\.io\//);
  });
});

describe('availability fails closed', () => {
  const ok = { manifest: TESTNET_MANIFEST, chains: [{ chainId: SEPOLIA }], adapter: health('active') };

  it.each([
    ['privacyPools.unavailable.chain', { ...ok, chains: [{ chainId: 84532 }] }],
    ['privacyPools.unavailable.manifest', { ...ok, manifest: parseManifest({ schema: 1, retrieved: '2026-10-21', entries: [] }) }],
    ['privacyPools.unavailable.manifest', { ...ok, manifest: parseManifest({ ...structuredClone(TESTNET_MANIFEST), entries: TESTNET_MANIFEST.entries.map((e) => ({ ...e, status: 'unverified' })) }) }],
    ['privacyPools.unavailable.rpc', { ...ok, adapter: undefined }],
  ])('%s', async (reason, input) => {
    await expect(poolAvailability(input)).resolves.toEqual({ status: 'blocked', reason });
  });

  it('allows deposits only for an active, verified deployment', async () => {
    await expect(poolAvailability({ ...ok, adapter: health('active') })).resolves.toEqual({ status: 'ready', deposits: true, relayedExit: true });
    await expect(poolAvailability({ ...ok, adapter: health('sunset') })).resolves.toEqual({ status: 'ready', deposits: false, relayedExit: true, notice: 'privacyPools.unavailable.sunset' });
    for (const adapter of [health('unknown'), { health: () => Promise.reject(new Error('rpc down')) }]) {
      await expect(poolAvailability({ ...ok, adapter })).resolves.toEqual({ status: 'ready', deposits: false, relayedExit: false, notice: 'privacyPools.unavailable.deployment' });
    }
  });
});

describe('error messages', () => {
  it.each([
    [new ExternalPoolError('VAULT_BAD_PASSPHRASE', 'x'), 'privacyPools.error.password'],
    [new ExternalPoolError('CODE_HASH_MISMATCH', 'x'), 'privacyPools.error.deployment'],
    [new ExternalPoolError('STATE_UNAVAILABLE', 'x'), 'privacyPools.error.state'],
    [new ExternalPoolError('ASP_UNAVAILABLE', 'x'), 'privacyPools.error.asp'],
    [new ExternalPoolError('INVALID_INPUT', 'x'), 'privacyPools.error.generic'],
    [new RelayOutcomeUnknownError('timeout'), 'privacyPools.error.relayUnknown'],
    [new PrivatePathError(), 'privacyPools.error.privatePath'],
    [new RelayerBelowMinimumError(5n), 'privacyPools.error.relayerMinimum'],
    [new RelayQuoteExpiredError('expired'), 'privacyPools.error.quoteExpired'],
    [new RelayerHttpError(400, 'X', 5n), 'privacyPools.error.relayerMinimum'],
    [new RelayerHttpError(500), 'privacyPools.error.relayer'],
    [new UserFacingError({ key: 'privacyPools.error.funds' }), 'privacyPools.error.funds'],
    [new Error('secret 123'), 'privacyPools.error.generic'],
  ])('maps %s without repeating its text', (error, key) => {
    expect(poolMessage(error)).toEqual({ key });
  });
});
