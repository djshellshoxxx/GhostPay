// Offline consistency check only. Never import this script as an activation gate.
// Supply a separately reviewed, trusted pin. Do not derive it from the bundle under review.
import assert from 'node:assert/strict';
import { openSync, fstatSync, readSync, closeSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  MAX_MANIFEST_BYTES,
  canonicalAnnouncer,
  loadDeployment,
  manifestDigest,
  tokensForChain,
  verifyObjectManifestSignature,
} from '@ghostpay/chain-adapters';
import { parseReleaseKeys } from '../../apps/web/scripts/validate-deployments.mjs';

const chainId = 11155111;
const filename = '11155111.json';

function readManifest(path) {
  const fd = openSync(path, 'r');
  try {
    const info = fstatSync(fd);
    assert.ok(info.isFile() && info.size <= MAX_MANIFEST_BYTES, 'invalid manifest size or type');
    const bytes = Buffer.alloc(info.size);
    let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, null);
      assert.ok(count, 'manifest truncated');
      offset += count;
    }
    assert.equal(fstatSync(fd).size, offset, 'manifest changed');
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } finally {
    closeSync(fd);
  }
}

export function reviewSepolia(pin, directory, releaseKeyText) {
  assert.ok(pin && typeof pin === 'object', 'missing owner pin');
  const token = tokensForChain(chainId).find((row) => row.address === pin.token?.address);
  assert.ok(
    token?.symbol === 'USDC' &&
      token.decimals === 6 &&
      token.address === '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238',
    'unlisted Sepolia token',
  );
  assert.deepEqual(
    pin,
    {
      enabled: false,
      chainId,
      token,
      manifestDigest: pin.manifestDigest,
    },
    'expected a disabled Sepolia pin and exactly one complete matching token row',
  );
  assert.match(pin.manifestDigest, /^0x[0-9a-f]{64}$/);
  const files = readdirSync(directory, { withFileTypes: true });
  assert.ok(
    files.every((entry) => entry.isFile()),
    'non-file deployment entry',
  );
  assert.deepEqual(
    files.map((entry) => entry.name).filter((name) => name !== 'README.md'),
    [filename],
  );
  const manifest = loadDeployment(readManifest(join(directory, filename)), chainId);
  assert.equal(manifest.announcer, canonicalAnnouncer(chainId), 'unexpected announcer');
  assert.equal(manifest.policy, undefined, 'unexpected policy deployment in minimal beta');
  assert.ok(
    ![manifest.router, manifest.sweepRelayer, manifest.feeRecipient, manifest.announcer].some(
      (address) => address.toLowerCase() === token.address.toLowerCase(),
    ),
    'token overlaps a deployment role',
  );
  assert.equal(manifestDigest(manifest), pin.manifestDigest, 'deployment differs from pin');
  const keys = parseReleaseKeys(releaseKeyText, { production: true });
  assert.ok(keys.length, 'missing release verification keys');
  assert.equal(verifyObjectManifestSignature(manifest, keys).status, 'valid', 'manifest not authenticated');
  return { enabled: false, selectableAssets: [], paymentNetworks: [] };
}
