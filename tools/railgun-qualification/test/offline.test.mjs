// Offline checks of the harness itself (no anvil, no network). Run: node --test test/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getCreateAddress } from 'ethers';
import sharedModels from '@railgun-community/shared-models';
import * as C from '../src/contracts.mjs';
import { createArtifactStore, walletArtifactHashTable } from '../src/engine.mjs';
import { collectLicences } from '../src/licence-report.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const { NETWORK_CONFIG, NetworkName } = sharedModels;

test('formatVKey reproduces upstream helpers/logic/artifacts.ts (G2 coordinate swap, IC order)', () => {
  const vkey = {
    vk_alpha_1: ['1', '2', '1'],
    vk_beta_2: [['3', '4'], ['5', '6'], ['1', '0']],
    vk_gamma_2: [['7', '8'], ['9', '10'], ['1', '0']],
    vk_delta_2: [['11', '12'], ['13', '14'], ['1', '0']],
    IC: [['15', '16', '1'], ['17', '18', '1']],
  };
  const f = C.formatVKey(vkey, 'QmX');
  assert.deepEqual(f.alpha1, { x: 1n, y: 2n });
  assert.deepEqual(f.beta2, { x: [4n, 3n], y: [6n, 5n] });
  assert.deepEqual(f.gamma2, { x: [8n, 7n], y: [10n, 9n] });
  assert.deepEqual(f.delta2, { x: [12n, 11n], y: [14n, 13n] });
  assert.deepEqual(f.ic, [{ x: 15n, y: 16n }, { x: 17n, y: 18n }]);
  assert.equal(f.artifactsIPFSHash, 'QmX');
  assert.equal(C.sameSolidityVKey(f, f), true);
  assert.equal(C.sameSolidityVKey({ ...f, ic: [f.ic[0]] }, f), false);
  assert.equal(C.sameSolidityVKey({ ...f, beta2: { x: [3n, 4n], y: f.beta2.y } }, f), false);
});

test('upstream deploy plan lands the proxy at the shared-models Hardhat proxyContract', () => {
  const predicted = getCreateAddress({ from: C.HARDHAT_DEPLOYER, nonce: C.UPSTREAM_PROXY_NONCE });
  assert.equal(predicted, NETWORK_CONFIG[NetworkName.Hardhat].proxyContract);
  assert.equal(NETWORK_CONFIG[NetworkName.Hardhat].chain.id, 31337);
  assert.equal(NETWORK_CONFIG[NetworkName.Hardhat].poi, undefined, 'Hardhat has no POI config upstream');
  assert.notEqual(NETWORK_CONFIG[NetworkName.EthereumSepolia].poi, undefined, 'Sepolia requires POI upstream');
});

test('upstream artifactsIPFSHash table is read from the pinned upstream checkout', { skip: !existsSync(C.RG_SOURCE) && 'upstream fixture checkout missing' }, () => {
  assert.equal(C.upstreamArtifactsIPFSHash(1, 2), 'QmWFEVTTH3kdFxA8GLUKnCNZe5JwTVy7nJi2HgnzbVBLF4');
  assert.throws(() => C.upstreamArtifactsIPFSHash(14, 14));
  const prov = C.upstreamSourceProvenance();
  assert.equal(prov.commit, C.RG_EXPECTED_COMMIT);
  assert.equal(prov.workingTreeClean, true);
});

test('artifact store refuses paths outside its root', async () => {
  const store = createArtifactStore(join(ROOT, '.cache', 'store-test'));
  await assert.rejects(() => store.get('../../package.json'), /escapes store/);
  await assert.rejects(() => store.store('..', '../x', 'y'), /escapes store/);
  assert.equal(await store.exists('artifacts-v2.1/none'), false);
});

test('wallet artifact hash table covers the circuit shapes the E2E uses', async () => {
  const t = await walletArtifactHashTable();
  for (const s of ['01x02', '02x02']) {
    assert.match(t[s].zkey, /^[0-9a-f]{64}$/);
    assert.match(t[s].wasm, /^[0-9a-f]{64}$/);
  }
});

test('dependencies are exact pins and match the lockfile', () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  const lock = JSON.parse(readFileSync(join(ROOT, 'package-lock.json'), 'utf8'));
  for (const [name, v] of Object.entries(pkg.dependencies)) {
    assert.match(v, /^\d+\.\d+\.\d+$/, `${name} must be an exact pin`);
    assert.equal(lock.packages[`node_modules/${name}`].version, v, `${name} lockfile version`);
  }
  assert.equal(pkg.private, true);
  assert.equal(pkg.workspaces, undefined);
  for (const [path, meta] of Object.entries(lock.packages)) {
    if (path === '') continue;
    assert.ok(meta.resolved?.startsWith('https://registry.npmjs.org/'), `${path} must resolve from the npm registry`);
    assert.match(meta.integrity ?? '', /^sha512-/, `${path} integrity`);
  }
});

test('licence inventory flags the GPL-3.0 proving/hash libraries', () => {
  const r = collectLicences(ROOT);
  const gpl = new Set(r.rows.filter((x) => x.licence === 'GPL-3.0').map((x) => x.name));
  for (const n of ['snarkjs', 'circomlibjs', '@railgun-community/circomlibjs', 'ffjavascript']) assert.ok(gpl.has(n), `${n} GPL-3.0`);
  for (const n of ['@railgun-community/wallet', '@railgun-community/engine', '@railgun-community/shared-models']) {
    assert.equal(r.direct.find((d) => d.name === n)?.licence, 'MIT');
  }
});

test('evidence files carry no secret material', () => {
  const dir = join(ROOT, 'evidence');
  if (!existsSync(dir)) return;
  const wordlist = /\b(?:[a-z]{3,8} ){11,23}[a-z]{3,8}\b/; // BIP-39-like phrase
  for (const f of readdirSync(dir).filter((x) => x.endsWith('.json'))) {
    const text = readFileSync(join(dir, f), 'utf8');
    assert.doesNotMatch(text, wordlist, `${f} contains a mnemonic-like phrase`);
    assert.doesNotMatch(text, /"(?:mnemonic|privateKey|encryptionKey|shieldPrivateKey)"\s*:/i, `${f} contains a secret field`);
  }
});
