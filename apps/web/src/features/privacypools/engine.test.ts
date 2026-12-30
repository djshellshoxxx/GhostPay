import { TESTNET_MANIFEST, parseManifest, ExternalPoolError } from '@ghostpay/external-pools';
import { RelayOutcomeUnknownError, RelayerHttpError } from '@ghostpay/external-pools-privacypools';
import { describe, expect, it } from 'vitest';
import { UserFacingError } from '../../lib/errors';
import { poolAvailability } from './availability';
import { poolMessage } from './messages';
import { SEPOLIA } from './review';

const health = (lifecycle: string) => ({ health: () => Promise.resolve({ lifecycle } as never) });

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
    [new RelayerHttpError(400, 'X', 5n), 'privacyPools.error.relayerMinimum'],
    [new RelayerHttpError(500), 'privacyPools.error.relayer'],
    [new UserFacingError({ key: 'privacyPools.error.funds' }), 'privacyPools.error.funds'],
    [new Error('secret 123'), 'privacyPools.error.generic'],
  ])('maps %s without repeating its text', (error, key) => {
    expect(poolMessage(error)).toEqual({ key });
  });
});
