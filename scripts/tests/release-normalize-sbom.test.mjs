// Regression tests for scripts/normalize-sbom.mjs.
// Run: node --test scripts/tests/release-normalize-sbom.test.mjs
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const NORM = join(repo, 'scripts', 'normalize-sbom.mjs');
const LOCK_SHA = 'd'.repeat(64);
const EPOCH = '1700000000';

const root = mkdtempSync(join(tmpdir(), 'gp-nsbom-'));
after(() => rmSync(root, { recursive: true, force: true }));

test('normalizes CycloneDX serialNumber, timestamp, and root package name deterministically and idempotently', () => {
  const f1 = join(root, 'sbom1.json');
  const sbom = {
    bomFormat: 'CycloneDX',
    specVersion: '1.5',
    serialNumber: 'urn:uuid:11111111-1111-4111-8111-111111111111',
    metadata: {
      timestamp: '2026-12-08T00:00:00.000Z',
      component: { type: 'application', name: 'some-random-checkout-dir', version: '0.1.0' },
    },
    components: [
      {
        type: 'library',
        name: 'dep-a',
        version: '1.2.3',
        externalReferences: [{ type: 'distribution', url: 'https://registry.npmjs.org/dep-a/-/dep-a-1.2.3.tgz' }],
      },
    ],
  };
  writeFileSync(f1, JSON.stringify(sbom));
  const r1 = spawnSync(process.execPath, [NORM, f1, LOCK_SHA, EPOCH, 'ghostpay'], { encoding: 'utf8' });
  assert.equal(r1.status, 0, r1.stderr);
  const out = JSON.parse(r1.stdout);
  assert.match(out.serialNumber, /^urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(out.metadata.timestamp, new Date(Number(EPOCH) * 1000).toISOString());
  assert.equal(out.metadata.component.name, 'ghostpay');

  const f2 = join(root, 'sbom2.json');
  writeFileSync(f2, r1.stdout);
  const r2 = spawnSync(process.execPath, [NORM, f2, LOCK_SHA, EPOCH, 'ghostpay'], { encoding: 'utf8' });
  assert.equal(r2.status, 0, r2.stderr);
  assert.equal(r2.stdout, r1.stdout);
});

test('usage errors exit 2; symlink inputs and malformed SBOMs exit 1', () => {
  const badArgs = spawnSync(process.execPath, [NORM, 'only-one'], { encoding: 'utf8' });
  assert.equal(badArgs.status, 2);
  const badHex = spawnSync(process.execPath, [NORM, 'x.json', 'nothex', EPOCH], { encoding: 'utf8' });
  assert.equal(badHex.status, 2);
  const badEpoch = spawnSync(process.execPath, [NORM, 'x.json', LOCK_SHA, '99999999999999'], { encoding: 'utf8' });
  assert.equal(badEpoch.status, 2);

  const real = join(root, 'real-sbom.json');
  writeFileSync(real, JSON.stringify({ bomFormat: 'CycloneDX', specVersion: '1.5', components: [] }));
  const link = join(root, 'link-sbom.json');
  symlinkSync(real, link);
  const rSym = spawnSync(process.execPath, [NORM, link, LOCK_SHA, EPOCH], { encoding: 'utf8' });
  assert.equal(rSym.status, 1);
  assert.match(rSym.stderr, /non-symlink/);
});
