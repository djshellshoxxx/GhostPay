import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  MAX_MANIFEST_BYTES,
  CANONICAL_ANNOUNCER,
  loadDeployment,
  manifestDigest,
  tokensForChain,
} from '@ghostpay/chain-adapters';
import { PUBLIC_TEST_RELEASE_KEYS } from '../../apps/web/scripts/validate-deployments.mjs';
import { reviewSepolia } from './review-sepolia.mjs';

// Local fixture only. No key creation, signing or network access.
const chainId = 11155111;
const fixture = JSON.parse(readFileSync(new URL('../../deployments/31337.json', import.meta.url), 'utf8'));
const manifest = { ...fixture, chainId, announcer: CANONICAL_ANNOUNCER };
const token = tokensForChain(chainId).find((row) => row.symbol === 'USDC');
const pin = {
  enabled: false,
  chainId,
  token,
  manifestDigest: manifestDigest(loadDeployment(JSON.stringify(manifest), chainId)),
};

test('reject missing, active, multi-network and inconsistent asset pins', () => {
  for (const delta of [
    { enabled: true },
    { chainId: 1 },
    { chainId: 84532 },
    { native: true },
    { tokens: tokensForChain(chainId) },
    { token: null },
    { token: tokensForChain(chainId).find((row) => row.symbol === 'EURC') },
    { token: 'native' },
    { token: tokensForChain(84532)[0] },
    { token: { ...token, decimals: 18 } },
    { token: { ...token, symbol: 'other' } },
  ])
    assert.throws(() => reviewSepolia({ ...pin, ...delta }), assert.AssertionError);
  assert.throws(() => reviewSepolia(), /missing owner pin/);
});

test('require an exact singleton authenticated deployment matching the reviewed digest', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'gp-review-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const save = (m) => writeFileSync(join(dir, '11155111.json'), JSON.stringify(m));
  assert.throws(() => reviewSepolia(pin, dir), assert.AssertionError);
  writeFileSync(join(dir, '11155111.json'), Buffer.alloc(MAX_MANIFEST_BYTES + 1));
  assert.throws(() => reviewSepolia(pin, dir), /manifest size/);
  writeFileSync(join(dir, '11155111.json'), Buffer.from([0xff]));
  assert.throws(() => reviewSepolia(pin, dir), { code: 'ERR_ENCODING_INVALID_ENCODED_DATA' });
  save(fixture);
  assert.throws(() => reviewSepolia(pin, dir), /chainId/);
  save({ ...manifest, announcer: fixture.announcer });
  assert.throws(() => reviewSepolia(pin, dir), /unexpected announcer/);
  save({ ...manifest, router: manifest.sweepRelayer, sweepRelayer: manifest.router });
  assert.throws(() => reviewSepolia(pin, dir), /differs from pin/);
  save({ ...manifest, router: token.address });
  assert.throws(() => reviewSepolia(pin, dir), /token overlaps/);
  save(manifest);
  assert.throws(() => reviewSepolia(pin, dir), /missing release verification keys/);
  assert.throws(() => reviewSepolia(pin, dir, PUBLIC_TEST_RELEASE_KEYS[0]), /public test key/);
  writeFileSync(join(dir, '84532.json'), '{}');
  assert.throws(() => reviewSepolia(pin, dir), /84532.json/);
});
