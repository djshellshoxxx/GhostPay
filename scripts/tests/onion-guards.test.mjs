import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { startFork } from '../privacy-pools/fork-e2e/anvil.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const DEPLOY_SH = resolve(here, '../testnet/deploy.sh');
const PRE_DEPLOY_SH = resolve(here, '../../packages/contracts/scripts/pre-deploy-check.sh');
const FEE_RECIPIENT = '0x1111111111111111111111111111111111111111';
const DEPLOYER = '0x2222222222222222222222222222222222222222';
const ONION_URLS = [
  'https://secretservice.onion/rpc',
  'https://secretservice.ONION./rpc',
  'http://user:pass@secretservice.onion:8545/',
  'secretservice.onion:8545',
  'secretservice.onion/rpc?next=http://example.com',
  'secretservice.onion:',
  '  secretservice.onion\\rpc  ',
  'https:/secretservice.onion/rpc',
  'http:/secretservice.onion/rpc',
  'HTTPS:/secretservice.onion/rpc',
  'https:\\\\secretservice.onion/rpc',
  'https:///secretservice.onion/rpc',
  '//secretservice.onion/rpc',
  'http:secretservice.onion:8545',
  'https://secretservice.%6fnion/rpc',
  'https://secretservice.onion%2e/rpc',
  'https://secretservice.onion\t/rpc',
  'https://secretservice.onion\r\n/rpc',
  'https://secretservice.onion:badport/rpc',
  'https://secretservice.onion\u3002/',
  'https://secretservice.o\u200bnion/',
  'https://[secretservice.onion]/',
];

const tmp = mkdtempSync(join(tmpdir(), 'onion-guards-'));
after(() => rmSync(tmp, { recursive: true, force: true }));

function makeShims(dir) {
  const bin = join(dir, 'bin');
  const log = join(dir, 'calls.log');
  mkdirSync(bin, { recursive: true });
  for (const name of ['cast', 'forge', 'anvil']) {
    const file = join(bin, name);
    writeFileSync(file, `#!/usr/bin/env bash\necho "${name} $*" >> "${log}"\nexit 99\n`);
    chmodSync(file, 0o755);
  }
  return { bin, log };
}

test('deploy.sh refuses .onion RPC_URL before calling cast or forge', () => {
  const dir = join(tmp, 'deploy');
  const { bin, log } = makeShims(dir);
  for (const url of ONION_URLS) {
    const res = spawnSync('bash', [DEPLOY_SH, 'sepolia', 'simulate'], {
      env: { PATH: `${bin}:${process.env.PATH}`, RPC_URL: url, FEE_RECIPIENT, DEPLOYER_ADDRESS: DEPLOYER },
      encoding: 'utf8',
    });
    assert.equal(res.status, 1, `expected exit 1 for ${url}: ${res.stderr}`);
    assert.match(res.stderr, /must not use a \.onion host/);
    assert.equal(res.stderr.includes('secretservice'), false, 'must not echo onion hostname');
  }
  assert.equal(spawnSync('test', ['-e', log]).status, 1, 'cast/forge must never run');
});

test('pre-deploy-check.sh refuses .onion RPC_URL before calling cast or forge (including DRY_RUN=1)', () => {
  const dir = join(tmp, 'predeploy');
  const { bin, log } = makeShims(dir);
  for (const url of ONION_URLS) {
    const res = spawnSync('bash', [PRE_DEPLOY_SH, 'router'], {
      env: { PATH: `${bin}:${process.env.PATH}`, RPC_URL: url, FEE_RECIPIENT, DRY_RUN: '1', SENDER: DEPLOYER },
      encoding: 'utf8',
    });
    assert.equal(res.status, 1, `expected exit 1 for ${url}: ${res.stdout}${res.stderr}`);
    assert.match(res.stdout, /FAIL\s+RPC_URL must not use a \.onion host/);
    assert.equal((res.stdout + res.stderr).includes('secretservice'), false, 'must not echo onion hostname');
  }
  assert.equal(spawnSync('test', ['-e', log]).status, 1, 'cast/forge must never run');
});

test('pre-deploy-check.sh bash fallback refuses .onion when node is absent', () => {
  const dir = join(tmp, 'predeploy-nonode');
  const { bin, log } = makeShims(dir);
  const sysBin = join(dir, 'sysbin');
  mkdirSync(sysBin, { recursive: true });
  for (const cmd of ['bash', 'tr', 'dirname', 'cat']) {
    const found = spawnSync('which', [cmd], { encoding: 'utf8' }).stdout.trim();
    if (found) spawnSync('ln', ['-s', found, join(sysBin, cmd)]);
  }
  for (const url of ONION_URLS) {
    const res = spawnSync('bash', [PRE_DEPLOY_SH, 'router'], {
      env: { PATH: `${bin}:${sysBin}`, RPC_URL: url, FEE_RECIPIENT, DRY_RUN: '1' },
      encoding: 'utf8',
    });
    assert.equal(res.status, 1, `expected exit 1 for ${url}: ${res.stdout}${res.stderr}`);
    assert.match(res.stdout, /FAIL\s+RPC_URL must not use a \.onion host/);
    assert.equal((res.stdout + res.stderr).includes('secretservice'), false);
  }
  assert.equal(spawnSync('test', ['-e', log]).status, 1);
});

test('fork-e2e startFork refuses .onion URLs before spawning anvil', async () => {
  const dir = join(tmp, 'anvil');
  const { bin, log } = makeShims(dir);
  const fakeAnvil = join(bin, 'anvil');
  for (const url of ONION_URLS) {
    await assert.rejects(
      () => startFork({ bin: fakeAnvil, forkUrl: url, forkBlock: 1 }),
      (err) => /must not use a \.onion host/.test(err.message) && !err.message.includes('secretservice'),
    );
  }
  assert.equal(spawnSync('test', ['-e', log]).status, 1, `anvil must not run: ${(() => { try { return readFileSync(log, 'utf8'); } catch { return ''; } })()}`);
});

test('deploy.sh and pre-deploy-check.sh fail closed when node exits with code 1 or 2', () => {
  for (const code of [1, 2]) {
    const dir = join(tmp, `node-exit-${code}`);
    const { bin, log } = makeShims(dir);
    writeFileSync(join(bin, 'node'), `#!/usr/bin/env bash\nexit ${code}\n`);
    chmodSync(join(bin, 'node'), 0o755);

    const dep = spawnSync('bash', [DEPLOY_SH, 'sepolia', 'simulate'], {
      env: { PATH: `${bin}:${process.env.PATH}`, RPC_URL: 'https://example.invalid/rpc', FEE_RECIPIENT, DEPLOYER_ADDRESS: DEPLOYER },
      encoding: 'utf8',
    });
    assert.equal(dep.status, 1, `deploy.sh must refuse when node exits ${code}`);
    assert.match(dep.stderr, /must not use a \.onion host/);

    const pre = spawnSync('bash', [PRE_DEPLOY_SH, 'router'], {
      env: { PATH: `${bin}:${process.env.PATH}`, RPC_URL: 'https://example.invalid/rpc', FEE_RECIPIENT, DRY_RUN: '1', SENDER: DEPLOYER },
      encoding: 'utf8',
    });
    assert.equal(pre.status, 1, `pre-deploy-check.sh must refuse when node exits ${code}`);
    assert.match(pre.stdout, /FAIL\s+RPC_URL must not use a \.onion host/);
    assert.equal(spawnSync('test', ['-e', log]).status, 1, 'cast/forge must never run');
  }
});

test('bash fallback allows IPv4-mapped IPv6 RPC URLs when node is absent', () => {
  const dir = join(tmp, 'ipv4-mapped-nonode');
  const { bin, log } = makeShims(dir);
  const sysBin = join(dir, 'sysbin');
  mkdirSync(sysBin, { recursive: true });
  for (const cmd of ['bash', 'tr', 'dirname', 'cat']) {
    const found = spawnSync('which', [cmd], { encoding: 'utf8' }).stdout.trim();
    if (found) spawnSync('ln', ['-s', found, join(sysBin, cmd)]);
  }
  const url = 'http://[::ffff:127.0.0.1]:8545';
  const pre = spawnSync('bash', [PRE_DEPLOY_SH, 'router'], {
    env: { PATH: `${bin}:${sysBin}`, RPC_URL: url, FEE_RECIPIENT, DRY_RUN: '1', SENDER: DEPLOYER },
    encoding: 'utf8',
  });
  assert.equal(/\.onion/.test(pre.stdout + pre.stderr), false, `unexpected .onion rejection: ${pre.stdout}${pre.stderr}`);
  assert.match(readFileSync(log, 'utf8'), /cast chain-id/);

  const dep = spawnSync('bash', [DEPLOY_SH, 'sepolia', 'simulate'], {
    env: { PATH: `${bin}:${sysBin}`, RPC_URL: url, FEE_RECIPIENT, DEPLOYER_ADDRESS: DEPLOYER },
    encoding: 'utf8',
  });
  assert.equal(/\.onion/.test(dep.stdout + dep.stderr), false, `unexpected .onion rejection: ${dep.stdout}${dep.stderr}`);
});
