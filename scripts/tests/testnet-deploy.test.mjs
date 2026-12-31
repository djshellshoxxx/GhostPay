// Pure Node tests for scripts/testnet/deploy.sh (no network, no real Foundry binaries required).
// Uses isolated temp repo trees with recording forge/cast/anvil shims on PATH.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const DEPLOY_SH = resolve(here, '../testnet/deploy.sh');
const FEE_RECIPIENT = '0x1111111111111111111111111111111111111111';
const DEPLOYER = '0x2222222222222222222222222222222222222222';
const NON_DEV_KEY = '0x' + '11'.repeat(32);
const DEV_KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const PINNED_HASH = '0x' + 'ab'.repeat(32);
const LOCAL_RUNTIME = '0x6001600055';
const CANONICAL_RUNTIME = '0x6080604052';

const tmpRoot = mkdtempSync(join(tmpdir(), 'testnet-deploy-test-'));
after(() => rmSync(tmpRoot, { recursive: true, force: true }));
let counter = 0;

function readLines(file) {
  if (!existsSync(file)) return [];
  const text = readFileSync(file, 'utf8').trim();
  return text === '' ? [] : text.split('\n');
}

function runDeploy(args, env = {}, opts = {}) {
  const root = join(tmpRoot, `case-${counter++}`);
  const binDir = join(root, 'bin');
  const scriptsTestnet = join(root, 'scripts/testnet');
  const contractsDir = join(root, 'packages/contracts');
  const contractsScripts = join(contractsDir, 'scripts');
  const announcerDir = join(contractsDir, 'out/ERC5564Announcer.sol');
  const scratch = join(root, 'temporary files');
  mkdirSync(scratch, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  mkdirSync(scriptsTestnet, { recursive: true });
  mkdirSync(contractsScripts, { recursive: true });
  mkdirSync(announcerDir, { recursive: true });
  mkdirSync(join(root, 'deployments'), { recursive: true });

  copyFileSync(DEPLOY_SH, join(scriptsTestnet, 'deploy.sh'));
  chmodSync(join(scriptsTestnet, 'deploy.sh'), 0o755);

  if (opts.omitArtifact !== true) {
    writeFileSync(
      join(announcerDir, 'ERC5564Announcer.json'),
      JSON.stringify({ deployedBytecode: { object: opts.localRuntime ?? LOCAL_RUNTIME } }),
    );
  }

  const forgeLog = join(root, 'forge.log');
  const pathsLog = join(root, 'foundry-paths.log');
  const castLog = join(root, 'cast.log');
  const precheckLog = join(root, 'precheck.log');
  const rpcCheckLog = join(root, 'rpc-check.log');
  const chainIdAnswer = String(opts.chainId ?? '11155111');
  for (const [path, contents] of Object.entries(opts.existing ?? {})) {
    const file = join(contractsDir, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, contents);
  }

  // Stub pre-deploy-check.sh records env and exits 0 unless configured to fail.
  writeFileSync(
    join(contractsScripts, 'pre-deploy-check.sh'),
    `#!/usr/bin/env bash
set -euo pipefail
printf 'args=%s expected_hash=%s fee=%s sender=%s\\n' "$*" "\${EXPECTED_ANNOUNCER_CODEHASH-<UNSET>}" "\${FEE_RECIPIENT-}" "\${SENDER-}" >> "${precheckLog}"
exit ${opts.precheckExit ?? 0}
`,
  );
  chmodSync(join(contractsScripts, 'pre-deploy-check.sh'), 0o755);

  // The manifest must consume the deployment just written by the forge shim.
  writeFileSync(
    join(scriptsTestnet, 'make-manifest.mjs'),
    `import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
if (args.includes('--check-rpc')) {
  appendFileSync(${JSON.stringify(rpcCheckLog)}, args.join(' ') + '\\n');
  process.stdout.write(${JSON.stringify(opts.checkRpcOutput ?? `${chainIdAnswer}\n`)});
  process.exit(${opts.checkRpcExit ?? 0});
}
const outIdx = args.indexOf('--out');
if (outIdx === -1 || !args[outIdx + 1]) process.exit(2);
const input = args.indexOf('--broadcast');
if (input === -1 || readFileSync(args[input + 1], 'utf8') !== '{"transactions":[]}') process.exit(3);
const exitCode = ${opts.manifestExit ?? 0};
if (exitCode) process.exit(exitCode);
writeFileSync(args[outIdx + 1], JSON.stringify({
  router: '0x3333333333333333333333333333333333333333',
  sweepRelayer: '0x4444444444444444444444444444444444444444',
}));
`,
  );

  // Stub forge records arguments and EXPECTED_ANNOUNCER_CODEHASH visibility, and creates run-latest.json on broadcast.
  writeFileSync(
    join(binDir, 'forge'),
    `#!/usr/bin/env bash
set -euo pipefail
printf 'ARGS=%s | EXPECTED_ANNOUNCER_CODEHASH=%s\\n' "$*" "\${EXPECTED_ANNOUNCER_CODEHASH-<UNSET>}" >> "${forgeLog}"
broadcast="\${FOUNDRY_BROADCAST:-$PWD/broadcast}"
cache="\${FOUNDRY_CACHE_PATH:-$PWD/cache}"
printf '%s\\t%s\\n' "$broadcast" "$cache" >> "${pathsLog}"
if [[ "$*" == *"--broadcast"* ]]; then
  mkdir -p "$broadcast/Deploy.s.sol/${chainIdAnswer}" "$cache/Deploy.s.sol/${chainIdAnswer}"
  printf '{"transactions":[]}' > "$broadcast/Deploy.s.sol/${chainIdAnswer}/run-latest.json"
  printf 'new cache' > "$cache/Deploy.s.sol/${chainIdAnswer}/run-latest.json"
  exit ${opts.deployExit ?? 0}
elif [[ "$*" == *"SmokeSepolia.s.sol"* ]]; then
  exit ${opts.smokeExit ?? 0}
fi
`,
  );
  chmodSync(join(binDir, 'forge'), 0o755);

  // Stub cast records all calls and returns the configured chain id.
  writeFileSync(
    join(binDir, 'cast'),
    `#!/usr/bin/env bash
set -euo pipefail
printf '%s\\n' "$*" >> "${castLog}"
if [[ "\${1:-}" == "chain-id" ]]; then
  printf '%s\\n' "${chainIdAnswer}"
fi
`,
  );
  chmodSync(join(binDir, 'cast'), 0o755);

  // Stub anvil stays alive briefly until trap kills it.
  writeFileSync(
    join(binDir, 'anvil'),
    `#!/usr/bin/env bash
exec sleep 30
`,
  );
  chmodSync(join(binDir, 'anvil'), 0o755);

  const res = spawnSync('bash', [join(scriptsTestnet, 'deploy.sh'), ...args], {
    cwd: root,
    env: {
      PATH: `${binDir}:${process.env.PATH ?? '/usr/bin:/bin'}`,
      HOME: process.env.HOME ?? '/tmp',
      TMPDIR: scratch,
      ...env,
    },
    encoding: 'utf8',
    timeout: 15_000,
  });

  return {
    ...res,
    root,
    scratch,
    contractsDir,
    foundryPaths: readLines(pathsLog).map(line => line.split('\t')),
    forgeCalls: readLines(forgeLog),
    castCalls: readLines(castLog),
    precheckCalls: readLines(precheckLog),
    rpcChecks: readLines(rpcCheckLog),
  };
}

test('usage errors exit with code 2', () => {
  assert.equal(runDeploy([]).status, 2);
  assert.equal(runDeploy(['mainnet', 'simulate']).status, 2);
  assert.equal(runDeploy(['sepolia', 'explode']).status, 2);
});

test('invalid FEE_RECIPIENT is refused before invoking forge or cast', () => {
  for (const bad of ['', 'not-an-address', '0x1234', '0x1111111111111111111111111111111111111111; touch x']) {
    const r = runDeploy(['sepolia', 'simulate'], {
      FEE_RECIPIENT: bad,
      RPC_URL: 'https://rpc.example',
      DEPLOYER_ADDRESS: DEPLOYER,
    });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /REFUSED:.*FEE_RECIPIENT/);
    assert.equal(r.forgeCalls.length, 0);
  }
});

test('invalid, out-of-range, or shell-injected GAS_MULTIPLIER is rejected fail-closed', () => {
  const sentinel = join(tmpRoot, 'PWNED_GAS');
  const badValues = [
    '0',
    '99',
    '1001',
    '9999',
    '0100',
    '-130',
    '130.5',
    'abc',
    ' 200',
    '200 ',
    `200; touch ${sentinel}`,
    `$(touch ${sentinel})`,
    '200 --broadcast',
  ];
  for (const val of badValues) {
    const r = runDeploy(['sepolia', 'simulate'], {
      FEE_RECIPIENT,
      RPC_URL: 'https://rpc.example',
      DEPLOYER_ADDRESS: DEPLOYER,
      GAS_MULTIPLIER: val,
    });
    assert.equal(r.status, 1, `expected refusal for GAS_MULTIPLIER=${JSON.stringify(val)}`);
    assert.match(r.stderr, /REFUSED:.*GAS_MULTIPLIER/);
    assert.equal(r.forgeCalls.length, 0, `forge must not run for GAS_MULTIPLIER=${JSON.stringify(val)}`);
    assert.equal(existsSync(sentinel), false, 'shell injection executed');
  }
});

test('simulate omits --gas-estimate-multiplier when GAS_MULTIPLIER is unset and forwards valid values (100, 800, 1000)', () => {
  const unset = runDeploy(['sepolia', 'simulate'], {
    FEE_RECIPIENT,
    RPC_URL: 'https://rpc.example',
    DEPLOYER_ADDRESS: DEPLOYER,
  });
  assert.equal(unset.status, 0, unset.stderr);
  assert.equal(unset.forgeCalls.length, 1);
  assert.doesNotMatch(unset.forgeCalls[0], /--gas-estimate-multiplier/);
  assert.doesNotMatch(unset.forgeCalls[0], /--broadcast/);

  for (const mult of ['100', '800', '1000']) {
    const r = runDeploy(['sepolia', 'simulate'], {
      FEE_RECIPIENT,
      RPC_URL: 'https://rpc.example',
      DEPLOYER_ADDRESS: DEPLOYER,
      GAS_MULTIPLIER: mult,
    });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.forgeCalls.length, 1);
    assert.match(r.forgeCalls[0], new RegExp(`--gas-estimate-multiplier ${mult}\\b`));
    assert.doesNotMatch(r.forgeCalls[0], /--broadcast/);
  }
});

test('broadcast forwards valid GAS_MULTIPLIER and preserves EXPECTED_ANNOUNCER_CODEHASH', () => {
  const r = runDeploy(['sepolia', 'broadcast'], {
    FEE_RECIPIENT,
    RPC_URL: 'https://rpc.example',
    CONFIRM_BROADCAST: '1',
    KEYSTORE_ACCOUNT: 'testnet-deployer',
    GAS_MULTIPLIER: '800',
    EXPECTED_ANNOUNCER_CODEHASH: PINNED_HASH,
  });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.precheckCalls.length, 1);
  assert.match(r.precheckCalls[0], new RegExp(`expected_hash=${PINNED_HASH}`));
  assert.equal(r.forgeCalls.length, 2);
  assert.match(r.forgeCalls[0], /script\/Deploy\.s\.sol .*--broadcast --slow --account testnet-deployer --gas-estimate-multiplier 800/);
  assert.match(r.forgeCalls[0], new RegExp(`EXPECTED_ANNOUNCER_CODEHASH=${PINNED_HASH}$`));
  assert.match(r.forgeCalls[1], /script\/SmokeSepolia\.s\.sol/);
});

test('broadcast sends nothing when make-manifest.mjs could not read RPC_URL afterwards', () => {
  const env = { FEE_RECIPIENT, RPC_URL: 'https://rpc.example', CONFIRM_BROADCAST: '1', KEYSTORE_ACCOUNT: 'testnet-deployer' };
  const refused = runDeploy(['sepolia', 'broadcast'], env, { checkRpcExit: 1 });
  assert.equal(refused.status, 1, refused.stderr);
  assert.match(refused.stderr, /REFUSED:.*make-manifest\.mjs.*[Nn]othing was broadcast/);
  assert.deepEqual(refused.forgeCalls, []);
  const passed = runDeploy(['sepolia', 'broadcast'], env);
  assert.equal(passed.status, 0, passed.stderr);
  assert.deepEqual(passed.rpcChecks, ['--check-rpc --rpc https://rpc.example']);
  assert.equal(passed.forgeCalls.length, 2);
});

const BROADCAST_ENV = { FEE_RECIPIENT, RPC_URL: 'https://rpc.example', CONFIRM_BROADCAST: '1', KEYSTORE_ACCOUNT: 'testnet-deployer' };

test('broadcast sends nothing unless --check-rpc printed the expected chain id, even when it exits 0', () => {
  // A script that ran nothing exits 0 and prints nothing.
  for (const checkRpcOutput of ['', '1\n', '111551110\n', 'warning\n11155111\n']) {
    const r = runDeploy(['sepolia', 'broadcast'], BROADCAST_ENV, { checkRpcOutput });
    assert.equal(r.status, 1, `${JSON.stringify(checkRpcOutput)}: ${r.stderr}`);
    assert.match(r.stderr, /REFUSED:.*make-manifest\.mjs.*[Nn]othing was broadcast/);
    assert.deepEqual(r.forgeCalls, []);
  }
});

test('the preflight refusal asks for an http(s) URL and says how to see the reason without showing the URL', () => {
  const env = { ...BROADCAST_ENV, RPC_URL: 'wss://rpc.example/v2/hidden-key' };
  const r = runDeploy(['sepolia', 'broadcast'], env, { checkRpcExit: 1, checkRpcOutput: '' });
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, /must be an http\(s\) URL/);
  assert.ok(r.stderr.includes('node scripts/testnet/make-manifest.mjs --check-rpc --rpc "$RPC_URL"'), r.stderr);
  assert.match(r.stderr, /output can show the URL with its key/);
  assert.doesNotMatch(r.stderr, /hidden-key/);
});

test('simulate never bypasses EXPECTED_ANNOUNCER_CODEHASH', () => {
  const r = runDeploy(['sepolia', 'simulate'], {
    FEE_RECIPIENT,
    RPC_URL: 'https://rpc.example',
    DEPLOYER_ADDRESS: DEPLOYER,
    EXPECTED_ANNOUNCER_CODEHASH: PINNED_HASH,
  });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.precheckCalls.length, 1);
  assert.match(r.precheckCalls[0], new RegExp(`expected_hash=${PINNED_HASH}`));
  assert.equal(r.forgeCalls.length, 1);
  assert.match(r.forgeCalls[0], new RegExp(`EXPECTED_ANNOUNCER_CODEHASH=${PINNED_HASH}$`));
});

test('broadcast requires exact CONFIRM_BROADCAST=1', () => {
  for (const confirm of ['', '0', 'true', 'yes', '11']) {
    const r = runDeploy(['sepolia', 'broadcast'], {
      FEE_RECIPIENT,
      RPC_URL: 'https://rpc.example',
      CONFIRM_BROADCAST: confirm,
      KEYSTORE_ACCOUNT: 'testnet-deployer',
    });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /CONFIRM_BROADCAST=1/);
    assert.equal(r.forgeCalls.length, 0);
  }
});

test('broadcast refuses public anvil dev key in any casing or 0x form', () => {
  const devVariants = [DEV_KEY, DEV_KEY.toUpperCase().replace(/^0X/, '0x'), DEV_KEY.slice(2), DEV_KEY.slice(2).toUpperCase()];
  for (const key of devVariants) {
    const r = runDeploy(['sepolia', 'broadcast'], {
      FEE_RECIPIENT,
      RPC_URL: 'https://rpc.example',
      CONFIRM_BROADCAST: '1',
      PRIVATE_KEY: key,
    });
    assert.equal(r.status, 1, `expected refusal for dev key variant ${key.slice(0, 10)}`);
    assert.match(r.stderr, /dev key/i);
    assert.equal(r.forgeCalls.length, 0);
  }
});

test('broadcast refuses ambiguous or missing signer configuration', () => {
  const both = runDeploy(['sepolia', 'broadcast'], {
    FEE_RECIPIENT,
    RPC_URL: 'https://rpc.example',
    CONFIRM_BROADCAST: '1',
    KEYSTORE_ACCOUNT: 'acct',
    PRIVATE_KEY: NON_DEV_KEY,
  });
  assert.equal(both.status, 1);
  assert.match(both.stderr, /only one of KEYSTORE_ACCOUNT and PRIVATE_KEY/);
  assert.equal(both.forgeCalls.length, 0);

  const neither = runDeploy(['sepolia', 'broadcast'], {
    FEE_RECIPIENT,
    RPC_URL: 'https://rpc.example',
    CONFIRM_BROADCAST: '1',
  });
  assert.equal(neither.status, 1);
  assert.match(neither.stderr, /no signer/);
  assert.equal(neither.forgeCalls.length, 0);
});

test('rehearse warns and clears EXPECTED_ANNOUNCER_CODEHASH when etching local reference announcer', () => {
  const r = runDeploy(['base-sepolia', 'rehearse'], {
    FEE_RECIPIENT,
    EXPECTED_ANNOUNCER_CODEHASH: PINNED_HASH,
    GAS_MULTIPLIER: '150',
  }, { chainId: 84532 });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /WARN:.*EXPECTED_ANNOUNCER_CODEHASH/);
  assert.ok(r.castCalls.some((c) => c.includes(`anvil_setCode 0x55649E01B5Df198D18D95b5cc5051630cfD45564 ${LOCAL_RUNTIME}`)));
  assert.equal(r.forgeCalls.length, 2);
  assert.match(r.forgeCalls[0], /script\/Deploy\.s\.sol .*--gas-estimate-multiplier 150/);
  assert.match(r.forgeCalls[0], /EXPECTED_ANNOUNCER_CODEHASH=<UNSET>$/);
});

test('rehearse preserves EXPECTED_ANNOUNCER_CODEHASH when REHEARSE_ANNOUNCER_RUNTIME_HEX is provided', () => {
  const r = runDeploy(['base-sepolia', 'rehearse'], {
    FEE_RECIPIENT,
    EXPECTED_ANNOUNCER_CODEHASH: PINNED_HASH,
    REHEARSE_ANNOUNCER_RUNTIME_HEX: CANONICAL_RUNTIME,
  }, { chainId: 84532 });
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stderr, /ignoring EXPECTED_ANNOUNCER_CODEHASH/);
  assert.ok(r.castCalls.some((c) => c.includes(`anvil_setCode 0x55649E01B5Df198D18D95b5cc5051630cfD45564 ${CANONICAL_RUNTIME}`)));
  assert.equal(r.forgeCalls.length, 2);
  assert.match(r.forgeCalls[0], new RegExp(`EXPECTED_ANNOUNCER_CODEHASH=${PINNED_HASH}$`));
});

test('rehearse rejects malformed REHEARSE_ANNOUNCER_RUNTIME_HEX fail-closed', () => {
  for (const badHex of ['0x', '0x123', 'not-hex', '0x6000; touch x']) {
    const r = runDeploy(['base-sepolia', 'rehearse'], {
      FEE_RECIPIENT,
      REHEARSE_ANNOUNCER_RUNTIME_HEX: badHex,
    }, { chainId: 84532 });
    assert.equal(r.status, 1, `expected refusal for REHEARSE_ANNOUNCER_RUNTIME_HEX=${JSON.stringify(badHex)}`);
    assert.match(r.stderr, /REHEARSE_ANNOUNCER_RUNTIME_HEX/);
    assert.equal(r.forgeCalls.length, 0);
  }
});

const history = {
  'broadcast/Deploy.s.sol/84532/run-123.json': 'earlier deployment',
  'cache/Deploy.s.sol/84532/run-123.json': 'earlier cache',
  'cache/Deploy.s.sol/84532/run-latest.json': 'saved cache',
};

function checkExistingFiles(dir, expected) {
  const actual = {};
  for (const path of Object.keys(expected)) {
    const file = join(dir, path);
    actual[path] = existsSync(file) ? readFileSync(file, 'utf8') : null;
  }
  assert.deepEqual(actual, expected);
}

for (const [stage, failure, status, calls] of [
  ['success', {}, 0, 2],
  ['deploy failure', { deployExit: 7 }, 7, 1],
  ['manifest failure', { manifestExit: 8 }, 8, 1],
  ['smoke failure', { smokeExit: 9 }, 9, 2],
]) {
  test(`rehearse preserves broadcast and cache history on ${stage}`, () => {
    // The driver and the two Forge calls have different working directories.
    const r = runDeploy(['base-sepolia', 'rehearse'], { FEE_RECIPIENT, TMPDIR: 'temporary files' }, {
      chainId: 84532, existing: history, ...failure,
    });
    assert.equal(r.status, status, r.stderr);
    checkExistingFiles(r.contractsDir, history);
    assert.equal(existsSync(join(r.contractsDir, 'broadcast/Deploy.s.sol/84532/run-latest.json')), false);
    assert.equal(r.foundryPaths.length, calls);
    const tmp = dirname(r.foundryPaths[0][0]);
    assert.equal(dirname(tmp), r.scratch);
    for (const paths of r.foundryPaths) assert.deepEqual(paths, [join(tmp, 'broadcast'), join(tmp, 'cache')]);
    assert.deepEqual(readdirSync(r.scratch), []);
  });
}

test('rehearse refuses an existing run-latest.json before touching Foundry or prior records', () => {
  const existing = { ...history, 'broadcast/Deploy.s.sol/84532/run-latest.json': 'pending review' };
  const r = runDeploy(['base-sepolia', 'rehearse'], { FEE_RECIPIENT }, { chainId: 84532, existing });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /REFUSED:.*run-latest\.json exists/);
  assert.deepEqual(r.forgeCalls, []);
  assert.deepEqual(r.castCalls, []);
  checkExistingFiles(r.contractsDir, existing);
  assert.deepEqual(readdirSync(r.scratch), []);
});
