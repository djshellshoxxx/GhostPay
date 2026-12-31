// Regression tests for the paused/canceled/frozen/experimental module exclusion gate
// (2026-12-15 Owner Scope Decision, PR #1008 / PR #1009 item 4).
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  PAUSED_CONFIDENTIAL_MODULES,
  checkPausedReportExclusions,
  checkPausedSiteExclusions,
  checkReleaseWorkflows,
  pausedModuleForPath,
  verifyPausedExclusions,
} from '../release/verify-paused-exclusions.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const CLI = fileURLToPath(new URL('../release/verify-paused-exclusions.mjs', import.meta.url));
const RELEASE_BUILD_SH = fileURLToPath(new URL('../release-build.sh', import.meta.url));
const QUALIFY_LEAN_SH = fileURLToPath(new URL('../qualify-lean.sh', import.meta.url));

/** Representative paths for every paused, canceled, deferred, frozen, and experimental category. */
const PAUSED_SAMPLES = {
  'P13-FHE': [
    '../../packages/confidential-amounts/dist/index.js',
    '../../node_modules/@ghostpay/confidential-amounts/dist/index.js',
    '../../packages/confidential-contracts/src/index.ts',
    '../../node_modules/@ghostpay/confidential-contracts/dist/index.js',
    '../../node_modules/@zama-fhe/relayer-sdk/lib/web.js',
    '../../node_modules/@fhevm/sdk/dist/index.js',
    '../../node_modules/tfhe/tfhe.js',
    '../../node_modules/node-tfhe/index.js',
    '../../node_modules/tkms/pkg/tkms.js',
    '../../node_modules/fhevm/index.js',
    '../../node_modules/fhevmjs/dist/fhevmjs.js',
    'src/lib/fhevm.ts',
  ],
  RAILGUN: [
    '../../packages/external-pools-railgun/dist/index.js',
    '../../node_modules/@ghostpay/external-pools-railgun/dist/index.js',
    '../../node_modules/@railgun-community/wallet/dist/index.js',
    '../../packages/settlement-provider/dist/index.js',
    '../../node_modules/@ghostpay/settlement-provider/dist/index.js',
    '../../packages/settlement-railgun/dist/index.js',
    '../../node_modules/@ghostpay/settlement-railgun/dist/index.js',
    '../../tools/railgun-qualification/src/port-engine.mjs',
    '../../tools/railgun-runtime/src/worker.ts',
    'src/features/railgun/RailgunView.tsx',
    'src/features/future/railgun-settlement/ProviderSelector.tsx',
  ],
  'PRIVACY-POOLS': [
    'src/features/privacypools/PrivacyPoolsView.tsx',
    '../../packages/external-pools/dist/index.js',
    '../../node_modules/@ghostpay/external-pools/dist/index.js',
    '../../packages/external-pools-privacypools/dist/index.js',
    '../../node_modules/@ghostpay/external-pools-privacypools/dist/index.js',
    '../../packages/external-pools-custom/dist/index.js',
    '../../node_modules/@ghostpay/external-pools-custom/dist/index.js',
    '../../node_modules/@0xbow/privacy-pools-core-sdk/dist/index.js',
  ],
  'P14-SHIELDED-ZK': [
    '../../packages/pool-circuits/dist/index.js',
    '../../node_modules/@ghostpay/pool-circuits/dist/index.js',
    '../../packages/pool-contracts/src/index.ts',
    '../../node_modules/@ghostpay/pool-contracts/dist/index.js',
    '../../packages/pool-prover/dist/index.js',
    '../../node_modules/@ghostpay/pool-prover/dist/index.js',
    '../../packages/pool-sdk/dist/index.js',
    '../../node_modules/@ghostpay/pool-sdk/dist/index.js',
    '../../packages/pool-relayer/dist/index.js',
    '../../node_modules/@ghostpay/pool-relayer/dist/index.js',
    '../../packages/pool-custom/dist/index.js',
    'src/features/future/p14-shielded/ShieldedPoolDisclosure.tsx',
    '../../node_modules/snarkjs/build/snarkjs.min.js',
    '../../node_modules/ffjavascript/build/main.cjs',
    '../../node_modules/wasmcurves/src/build_f1m.js',
    '../../node_modules/wasmbuilder/src/protoboard.js',
    '../../node_modules/fastfile/build/main.cjs',
    '../../node_modules/r1csfile/build/main.cjs',
    '../../node_modules/@iden3/js-crypto/dist/esm/index.js',
    '../../node_modules/poseidon-lite/index.js',
    '../../node_modules/@zk-kit/imt/dist/index.js',
    '../../node_modules/circomlib/index.js',
  ],
  'EXPERIMENTAL-NON-BETA': [
    '../../packages/policy-scheme/dist/index.js',
    '../../node_modules/@ghostpay/policy-scheme/dist/index.js',
    '../../packages/payer-hiding-contracts/src/index.ts',
    '../../node_modules/@ghostpay/payer-hiding-contracts/dist/index.js',
    '../../packages/payer-sponsor/dist/index.js',
    '../../node_modules/@ghostpay/payer-sponsor/dist/index.js',
    '../../packages/pir-two-server/dist/index.js',
    '../../node_modules/@ghostpay/pir-two-server/dist/index.js',
    '../../packages/pir-custom/dist/index.js',
    'src/features/policy/PolicyView.tsx',
    'src/features/btc/BtcView.tsx',
    'src/features/solana/SolanaView.tsx',
    'src/features/tron/TronView.tsx',
    '../../packages/btc-silent-payments/dist/index.js',
    '../../node_modules/@ghostpay/btc-silent-payments/dist/index.js',
    '../../packages/btc-family/dist/index.js',
    '../../node_modules/@ghostpay/btc-family/dist/index.js',
    '../../packages/btc-payjoin/dist/index.js',
    '../../node_modules/@ghostpay/btc-payjoin/dist/index.js',
    '../../packages/chain-evm-extra/dist/index.js',
    '../../node_modules/@ghostpay/chain-evm-extra/dist/index.js',
    '../../packages/chain-solana/dist/index.js',
    '../../node_modules/@ghostpay/chain-solana/dist/index.js',
    '../../packages/chain-tron/dist/index.js',
    '../../node_modules/@ghostpay/chain-tron/dist/index.js',
    '../../packages/solana-stealth/dist/index.js',
    '../../node_modules/@ghostpay/solana-stealth/dist/index.js',
    '../../packages/tron-adapter/dist/index.js',
    '../../node_modules/@ghostpay/tron-adapter/dist/index.js',
    '../../apps/relayer/src/index.ts',
    'node:crypto',
    'virtual:node:fs',
    'browser-external:node:crypto',
    'virtual:browser-external:node:http',
    '\0node:path',
  ],
};

/** Retained lean-core modules that must never be flagged. */
const CORE_SAMPLES = [
  'src/AppLean.tsx',
  'src/AppShell.tsx',
  'src/views/Pay.tsx',
  'src/views/Scan.tsx',
  'src/views/CreateInvoice.tsx',
  'src/views/SellerKeys.tsx',
  'src/views/Sweep.tsx',
  'src/views/Settings.tsx',
  'src/views/Home.tsx',
  'src/views/About.tsx',
  'src/features/registry/RegistryView.tsx',
  'src/lib/qrClassify.ts',
  'src/lib/scanClient.ts',
  'src/lib/scanner.worker.ts',
  '../../packages/address-safety/dist/index.js',
  '../../packages/chain-adapters/dist/index.js',
  '../../packages/core-crypto/dist/index.js',
  '../../packages/invoice-schema/dist/index.js',
  '../../packages/net-transport/dist/index.js',
  '../../packages/payment-uri/dist/index.js',
  '../../packages/qr-exchange/dist/index.js',
  '../../packages/scan-source/dist/indexer.js',
  '../../packages/secret-box/dist/index.js',
  '../../packages/tx-review/dist/index.js',
  '../../packages/ux-vault/dist/portable.js',
  '../../node_modules/viem/_esm/index.js',
  '../../node_modules/@noble/hashes/sha2.js',
  '../../node_modules/tfhe-safe-helper/index.js',
  'virtual:vite/modulepreload-polyfill',
  '\0commonjsHelpers.js',
];

const EMITTED_MARKERS = [
  '@zama-fhe/relayer-sdk',
  '@zama-fhe/sdk',
  '@fhevm/sdk',
  'fhevmjs',
  '@0xbow/privacy-pools-core-sdk',
  '@railgun-community/',
  'ghostpay.railgun-deployment/v1', // W6-SHARED-3
  'ghostpay.settlement-intent/v1',
  'snarkjs.groth16',
  'groth16',
  'P13_SETTLEMENT_DISABLED',
  'policyHashOf',
  'GhostPayShieldedPool',
  'ghostpay/ext-pools/privacy-pools/v1',
  'ghostpay/ext-pools/railgun/v1',
];

function report(modules, extra = {}) {
  return {
    format: 'ghostpay-lean-build/1',
    profile: 'lean',
    chunks: [{ fileName: 'assets/index.js', modules: modules.map((id) => ({ id, renderedLength: 10, renderedExports: [] })) }],
    workers: [{ chunks: [{ fileName: 'assets/scanner.worker.js', modules: [{ id: 'src/lib/scanner.worker.ts', renderedLength: 4, renderedExports: [] }] }] }],
    publicCopied: ['help.css', 'appearance.css'],
    ...extra,
  };
}

function siteWithReport() {
  const dir = mkdtempSync(join(tmpdir(), 'gp-paused-site-'));
  mkdirSync(join(dir, 'assets'));
  writeFileSync(join(dir, 'index.html'), '<!doctype html><script type="module" src="./assets/index-abc.js"></script>');
  writeFileSync(join(dir, 'assets', 'index-abc.js'), 'export const ok = true;\n');
  writeFileSync(join(dir, 'assets', 'scanner.worker-def.js'), 'self.onmessage = () => {};\n');
  const r = report(['src/AppLean.tsx']);
  r.chunks[0].fileName = 'assets/index-abc.js';
  r.workers[0].chunks[0].fileName = 'assets/scanner.worker-def.js';
  return { dir, r };
}

test('PAUSED_CONFIDENTIAL_MODULES covers all 5 frozen categories (RAILGUN before PRIVACY-POOLS) and is deeply frozen', () => {
  const ids = PAUSED_CONFIDENTIAL_MODULES.map((m) => m.id);
  assert.deepEqual(ids, ['P13-FHE', 'RAILGUN', 'PRIVACY-POOLS', 'P14-SHIELDED-ZK', 'EXPERIMENTAL-NON-BETA']);
  assert.ok(Object.isFrozen(PAUSED_CONFIDENTIAL_MODULES));
  for (const entry of PAUSED_CONFIDENTIAL_MODULES) {
    assert.ok(Object.isFrozen(entry));
    assert.ok(Object.isFrozen(entry.modules));
    assert.ok(entry.modules.length > 0);
    assert.ok(entry.modules.every((re) => re instanceof RegExp));
  }
});

test('every paused, canceled, deferred, frozen, and experimental module path is matched', () => {
  for (const [id, samples] of Object.entries(PAUSED_SAMPLES)) {
    for (const sample of samples) {
      assert.equal(pausedModuleForPath(sample)?.id, id, `expected ${id} for ${sample}`);
    }
  }
  assert.equal(pausedModuleForPath('C:\\repo\\apps\\web\\src\\features\\policy\\PolicyView.tsx?v=1')?.id, 'EXPERIMENTAL-NON-BETA');
  assert.equal(pausedModuleForPath('/abs/node_modules/@0xbow/privacy-pools-core-sdk/dist/index.js?import')?.id, 'PRIVACY-POOLS');
});

test('path-normalization bypasses (slashes, dot segments, fragments, file:// URLs, .pnpm) cannot evade matching', () => {
  const bypassCases = [
    ['src//features/policy/PolicyView.tsx', 'EXPERIMENTAL-NON-BETA'],
    ['src/./features/btc/BtcView.tsx', 'EXPERIMENTAL-NON-BETA'],
    ['src/views/../features/solana/SolanaView.tsx', 'EXPERIMENTAL-NON-BETA'],
    ['../../packages/core-crypto/../../node_modules/snarkjs/index.js', 'P14-SHIELDED-ZK'],
    ['src/features/tron/TronView.tsx#section', 'EXPERIMENTAL-NON-BETA'],
    ['file://%400xbow/privacy-pools-core-sdk/dist/index.js', 'PRIVACY-POOLS'],
    ['file:///repo/node_modules/%400xbow/privacy-pools-core-sdk/dist/index.js?v=1#frag', 'PRIVACY-POOLS'],
    ['../../node_modules/.pnpm/snarkjs@0.7.0/node_modules/snarkjs/build/snarkjs.min.js', 'P14-SHIELDED-ZK'],
    ['../../node_modules/.pnpm/@0xbow+privacy-pools-core-sdk@1.5.0/node_modules/@0xbow/privacy-pools-core-sdk/dist/index.js', 'PRIVACY-POOLS'],
    ['../../node_modules/.pnpm/@fhevm+sdk@0.1.0/node_modules/@fhevm/sdk/index.js', 'P13-FHE'],
    ['../../node_modules/.pnpm/tkms@0.1.0/node_modules/tkms/index.js', 'P13-FHE'],
    ['../../node_modules/.pnpm/poseidon-lite@0.2.0/node_modules/poseidon-lite/index.js', 'P14-SHIELDED-ZK'],
    ['../../node_modules/.pnpm/@zk-kit+imt@1.0.0/node_modules/@zk-kit/imt/index.js', 'P14-SHIELDED-ZK'],
    ['../../node_modules/.pnpm/circomlib@0.5.5/node_modules/circomlib/index.js', 'P14-SHIELDED-ZK'],
  ];
  for (const [sample, expectedId] of bypassCases) {
    assert.equal(pausedModuleForPath(sample)?.id, expectedId, `expected ${expectedId} for bypass sample ${sample}`);
  }
});

test('retained core modules and bad inputs never false-positive', () => {
  for (const sample of CORE_SAMPLES) {
    assert.equal(pausedModuleForPath(sample), undefined, sample);
  }
  for (const bad of [undefined, null, '', 42, {}, []]) {
    assert.equal(pausedModuleForPath(bad), undefined);
  }
});

test('clean lean report passes and counts rendered app + worker modules', () => {
  const { problems, modules } = checkPausedReportExclusions(report(CORE_SAMPLES));
  assert.deepEqual(problems, []);
  assert.equal(modules, CORE_SAMPLES.length + 1);
});

test('every paused module with renderedLength > 0 fails closed in app or worker chunks', () => {
  for (const [id, samples] of Object.entries(PAUSED_SAMPLES)) {
    for (const sample of samples) {
      const appCheck = checkPausedReportExclusions(report(['src/AppLean.tsx', sample]));
      assert.equal(appCheck.problems.length, 1, `expected failure for ${sample}`);
      assert.match(appCheck.problems[0], new RegExp(id));

      const workerReport = report(['src/AppLean.tsx']);
      workerReport.workers[0].chunks[0].modules.push({ id: sample, renderedLength: 1 });
      const workerCheck = checkPausedReportExclusions(workerReport);
      assert.equal(workerCheck.problems.length, 1, `expected worker failure for ${sample}`);
      assert.match(workerCheck.problems[0], new RegExp(id));
    }
  }
});

test('tree-shaken paused modules (renderedLength === 0) do not false-positive', () => {
  const r = report(['src/AppLean.tsx']);
  for (const samples of Object.values(PAUSED_SAMPLES)) {
    for (const sample of samples) {
      r.chunks[0].modules.push({ id: sample, renderedLength: 0 });
    }
  }
  assert.deepEqual(checkPausedReportExclusions(r).problems, []);
});

test('malformed, non-lean, or unproven reports (including workerModules === 0) fail closed', () => {
  assert.deepEqual(checkPausedReportExclusions(null).problems, ['lean report is not an object']);
  assert.deepEqual(checkPausedReportExclusions([]).problems, ['lean report is not an object']);
  assert.match(checkPausedReportExclusions(report(['src/AppLean.tsx'], { format: 'other' })).problems.join('\n'), /format/);
  assert.match(checkPausedReportExclusions(report(['src/AppLean.tsx'], { profile: 'full' })).problems.join('\n'), /lean profile/);
  assert.match(checkPausedReportExclusions(report([], { chunks: [] })).problems.join('\n'), /no application chunks/);
  assert.match(checkPausedReportExclusions(report([], { workers: [] })).problems.join('\n'), /no Worker build evidence/);
  assert.match(checkPausedReportExclusions(report([], { chunks: [{ fileName: 'a.js', modules: [] }] })).problems.join('\n'), /empty module list/);
  assert.match(checkPausedReportExclusions(report([], { workers: [{ chunks: [] }] })).problems.join('\n'), /empty chunk list/);
  assert.match(checkPausedReportExclusions(report([], { chunks: [{ fileName: 'a.js', modules: [{ renderedLength: 1 }] }] })).problems.join('\n'), /without id/);

  for (const badLen of [undefined, null, -1, Number.NaN, Number.POSITIVE_INFINITY, '10']) {
    const r = report(['src/AppLean.tsx']);
    r.chunks[0].modules[0] = { id: 'src/AppLean.tsx', ...(badLen === undefined ? {} : { renderedLength: badLen }) };
    assert.match(checkPausedReportExclusions(r).problems.join('\n'), /renderedLength/, String(badLen));
  }

  const zeroApp = report(['src/AppLean.tsx']);
  zeroApp.chunks[0].modules[0].renderedLength = 0;
  assert.match(checkPausedReportExclusions(zeroApp).problems.join('\n'), /no rendered application module evidence/);

  const zeroWorker = report(['src/AppLean.tsx']);
  zeroWorker.workers[0].chunks[0].modules[0].renderedLength = 0;
  assert.match(checkPausedReportExclusions(zeroWorker).problems.join('\n'), /no rendered Worker module evidence/);

  assert.match(checkPausedReportExclusions(report(['src/AppLean.tsx'], { publicCopied: 'bad' })).problems.join('\n'), /publicCopied/);
  assert.match(checkPausedReportExclusions(report(['src/AppLean.tsx'], { publicCopied: [''] })).problems.join('\n'), /non-string or empty/);
  assert.match(
    checkPausedReportExclusions(report(['src/AppLean.tsx'], { publicCopied: ['confidential-amounts/abi.json'] })).problems.join('\n'),
    /P13-FHE/,
  );
});

test('site checks reject symlinks, special files, ZK artifacts, paused paths, duplicate/unsafe chunks, unproved executables, and emitted markers', () => {
  const { dir, r } = siteWithReport();
  try {
    assert.deepEqual(checkPausedSiteExclusions(dir, r), { problems: [], files: 3 });

    // Symlink in site output fails closed
    symlinkSync(join(dir, 'index.html'), join(dir, 'assets', 'evil.js'));
    assert.match(checkPausedSiteExclusions(dir, r).problems.join('\n'), /symlink/);
    rmSync(join(dir, 'assets', 'evil.js'));

    // Special file (FIFO) in site output fails closed
    const fifoRes = spawnSync('mkfifo', [join(dir, 'assets', 'pipe.txt')]);
    if (fifoRes.status === 0) {
      assert.match(checkPausedSiteExclusions(dir, r).problems.join('\n'), /special file/);
      rmSync(join(dir, 'assets', 'pipe.txt'));
    }

    // Frozen ZK circuit artifacts (.zkey, .r1cs, .wtns) fail closed
    for (const ext of ['circuit.zkey', 'circuit.r1cs', 'witness.wtns']) {
      writeFileSync(join(dir, 'assets', ext), 'binary');
      assert.match(checkPausedSiteExclusions(dir, r).problems.join('\n'), /P14-SHIELDED-ZK.*circuit artifact/, ext);
      rmSync(join(dir, 'assets', ext));
    }

    // Emitted paused file path fails closed
    mkdirSync(join(dir, 'confidential-amounts'));
    writeFileSync(join(dir, 'confidential-amounts', 'abi.json'), '{}');
    assert.match(checkPausedSiteExclusions(dir, r).problems.join('\n'), /P13-FHE.*file emitted into the site/);
    rmSync(join(dir, 'confidential-amounts'), { recursive: true, force: true });

    // Duplicate chunk names fail closed
    const dup = structuredClone(r);
    dup.workers[0].chunks[0].fileName = 'assets/index-abc.js';
    assert.match(checkPausedSiteExclusions(dir, dup).problems.join('\n'), /listed twice/);

    // Unsafe traversal chunk names fail closed
    for (const badName of ['../evil.js', '/abs/index.js', 'assets\\index-abc.js', './assets/index-abc.js', 'assets/../x.js']) {
      const badReport = structuredClone(r);
      badReport.chunks[0].fileName = badName;
      assert.match(checkPausedSiteExclusions(dir, badReport).problems.join('\n'), /not a safe relative path/, badName);
    }

    // Unproved executables (.js, .mjs, .cjs, .wasm) fail closed
    for (const extra of ['assets/stray.js', 'assets/stray.mjs', 'assets/stray.cjs', 'assets/prover.wasm']) {
      writeFileSync(join(dir, extra), '/* stray */');
      assert.match(checkPausedSiteExclusions(dir, r).problems.join('\n'), /no lean report module proof/, extra);
      rmSync(join(dir, extra));
    }

    // Leaked runtime markers inside emitted .js and .mjs files fail closed
    for (const marker of EMITTED_MARKERS) {
      writeFileSync(join(dir, 'assets', 'index-abc.js'), `console.log(${JSON.stringify(marker)});\n`);
      const res = checkPausedSiteExclusions(dir, r);
      assert.ok(res.problems.some((p) => p.includes(marker)), `expected emitted marker failure for ${marker}`);
    }
    writeFileSync(join(dir, 'assets', 'index-abc.js'), 'export const ok = true;\n');
    const mjsReport = structuredClone(r);
    mjsReport.workers[0].chunks[0].fileName = 'assets/scanner.worker-def.mjs';
    rmSync(join(dir, 'assets', 'scanner.worker-def.js'));
    writeFileSync(join(dir, 'assets', 'scanner.worker-def.mjs'), 'export const s = "snarkjs.groth16";\n');
    assert.ok(checkPausedSiteExclusions(dir, mjsReport).problems.some((p) => p.includes('snarkjs.groth16')));
    rmSync(join(dir, 'assets', 'scanner.worker-def.mjs'));
    writeFileSync(join(dir, 'assets', 'scanner.worker-def.js'), 'self.onmessage = () => {};\n');

    // Missing report chunk in site fails closed
    rmSync(join(dir, 'assets', 'scanner.worker-def.js'));
    assert.match(checkPausedSiteExclusions(dir, r).problems.join('\n'), /was not emitted into the site/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('siteDir being missing, a non-directory file, or a symlink fails closed', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gp-paused-dir-'));
  try {
    const missing = join(dir, 'nope');
    assert.match(checkPausedSiteExclusions(missing).problems.join('\n'), /cannot inspect site directory|ENOENT/);
    const file = join(dir, 'plain.txt');
    writeFileSync(file, 'not a dir');
    assert.match(checkPausedSiteExclusions(file).problems.join('\n'), /not a directory/);
    const real = join(dir, 'real');
    mkdirSync(real);
    const link = join(dir, 'link');
    symlinkSync(real, link);
    assert.match(checkPausedSiteExclusions(link).problems.join('\n'), /symlink/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('verifyPausedExclusions fails closed on missing, invalid JSON, symlink, or directory reportPath', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gp-paused-verify-'));
  try {
    assert.match(verifyPausedExclusions(join(dir, 'missing.json')).problems.join('\n'), /cannot read lean report/);
    const badJson = join(dir, 'bad.json');
    writeFileSync(badJson, '{not json');
    assert.match(verifyPausedExclusions(badJson).problems.join('\n'), /cannot read lean report/);

    const real = join(dir, 'real.json');
    writeFileSync(real, JSON.stringify(report(['src/AppLean.tsx'])));
    const link = join(dir, 'link.json');
    symlinkSync(real, link);
    assert.match(verifyPausedExclusions(link).problems.join('\n'), /symlink/);

    const subdir = join(dir, 'subdir');
    mkdirSync(subdir);
    assert.match(verifyPausedExclusions(subdir).problems.join('\n'), /regular file/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI exits 0 on clean report+site, 1 listing every violation, and 2 on usage error', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gp-paused-cli-'));
  const { dir: siteDir, r } = siteWithReport();
  try {
    const clean = join(dir, 'clean.json');
    writeFileSync(clean, JSON.stringify(r));
    const ok = spawnSync(process.execPath, [CLI, clean, siteDir], { encoding: 'utf8' });
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(ok.stdout, /Paused-module exclusions verified:/);

    const dirty = join(dir, 'dirty.json');
    const dirtyReport = structuredClone(r);
    for (const samples of Object.values(PAUSED_SAMPLES)) {
      dirtyReport.chunks[0].modules.push({ id: samples[0], renderedLength: 10, renderedExports: [] });
    }
    writeFileSync(dirty, JSON.stringify(dirtyReport));
    const bad = spawnSync(process.execPath, [CLI, dirty, siteDir], { encoding: 'utf8' });
    assert.equal(bad.status, 1);
    assert.equal(bad.stderr.split('\n').filter((l) => l.startsWith(' - ')).length, Object.keys(PAUSED_SAMPLES).length);

    // Symlinked invocation must still execute the CLI gate
    const link = join(dir, 'paused-link.mjs');
    symlinkSync(CLI, link);
    const viaLink = spawnSync(process.execPath, [link, dirty], { encoding: 'utf8' });
    assert.equal(viaLink.status, 1);

    // Usage errors exit 2
    assert.equal(spawnSync(process.execPath, [CLI], { encoding: 'utf8' }).status, 2);
    assert.equal(spawnSync(process.execPath, [CLI, clean, siteDir, 'extra'], { encoding: 'utf8' }).status, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(siteDir, { recursive: true, force: true });
  }
});

test('release-build.sh rejects invalid GP_BUILD_PROFILE, full+GP_REQUIRE_RELEASE, and unsafe GP_LEAN_REPORT_OUT', () => {
  const stubDir = mkdtempSync(join(tmpdir(), 'gp-stub-npm-'));
  try {
    writeFileSync(join(stubDir, 'npm'), '#!/usr/bin/env bash\necho "ERR: npm must not be invoked" >&2\nexit 99\n', { mode: 0o755 });
    const runFastFail = (extraEnv) => spawnSync('bash', [RELEASE_BUILD_SH], {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${stubDir}:${process.env.PATH}`, GP_SKIP_INSTALL: '1', ...extraEnv },
      timeout: 5000,
    });

    const resBogus = runFastFail({ GP_BUILD_PROFILE: 'bogus' });
    assert.notEqual(resBogus.status, 0);
    assert.notEqual(resBogus.status, 99, 'npm must not run on bogus profile');
    assert.match(resBogus.stderr, /GP_BUILD_PROFILE/);

    const resFullRelease = runFastFail({ GP_BUILD_PROFILE: 'full', GP_REQUIRE_RELEASE: '1' });
    assert.notEqual(resFullRelease.status, 0);
    assert.notEqual(resFullRelease.status, 99, 'npm must not run on full+GP_REQUIRE_RELEASE=1');
    assert.match(resFullRelease.stderr, /GP_BUILD_PROFILE=full|lean/);

    const resRelOut = runFastFail({ GP_LEAN_REPORT_OUT: 'relative/report.json' });
    assert.notEqual(resRelOut.status, 0);
    assert.notEqual(resRelOut.status, 99, 'npm must not run on relative GP_LEAN_REPORT_OUT');
    assert.match(resRelOut.stderr, /GP_LEAN_REPORT_OUT.*absolute/);

    const resInsideDist = runFastFail({ GP_LEAN_REPORT_OUT: join(REPO_ROOT, 'apps', 'web', 'dist', 'ghostpay-lean-build.json') });
    assert.notEqual(resInsideDist.status, 0);
    assert.notEqual(resInsideDist.status, 99, 'npm must not run when GP_LEAN_REPORT_OUT is inside dist');
    assert.match(resInsideDist.stderr, /GP_LEAN_REPORT_OUT.*apps\/web\/dist/);

    const resTraversalDist = runFastFail({ GP_LEAN_REPORT_OUT: join(REPO_ROOT, 'apps', 'web', 'src', '..', 'dist', 'nested', 'r.json') });
    assert.notEqual(resTraversalDist.status, 0);
    assert.notEqual(resTraversalDist.status, 99, 'npm must not run when GP_LEAN_REPORT_OUT traverses into dist');
    assert.match(resTraversalDist.stderr, /GP_LEAN_REPORT_OUT.*apps\/web\/dist/);

    const resFullWithLeanOut = runFastFail({ GP_BUILD_PROFILE: 'full', GP_LEAN_REPORT_OUT: '/tmp/gp-never-written.json' });
    assert.notEqual(resFullWithLeanOut.status, 0);
    assert.notEqual(resFullWithLeanOut.status, 99, 'npm must not run when GP_LEAN_REPORT_OUT is set with full profile');
    assert.match(resFullWithLeanOut.stderr, /GP_LEAN_REPORT_OUT.*lean/);

    const real = join(stubDir, 'real.json');
    const link = join(stubDir, 'link.json');
    writeFileSync(real, '{}');
    symlinkSync(real, link);
    const resSym = runFastFail({ GP_LEAN_REPORT_OUT: link });
    assert.notEqual(resSym.status, 0);
    assert.notEqual(resSym.status, 99, 'npm must not run when GP_LEAN_REPORT_OUT is a symlink');
    assert.match(resSym.stderr, /GP_LEAN_REPORT_OUT.*symlink/);
  } finally {
    rmSync(stubDir, { recursive: true, force: true });
  }
});

test('release-build.sh non-comment lines enforce lean profile, cross-check, -iname removal, both verifiers before tar, and GP_LEAN_REPORT_OUT', () => {
  const nonCommentLines = readFileSync(RELEASE_BUILD_SH, 'utf8')
    .split('\n')
    .filter((l) => !/^\s*#/.test(l));
  const code = nonCommentLines.join('\n');

  assert.match(code, /GP_BUILD_PROFILE="\$\{GP_BUILD_PROFILE:-lean\}"/);
  assert.match(code, /channel.*release.*GP_BUILD_PROFILE/);
  assert.match(code, /GHOSTPAY_LOCAL_BUILD_PROFILE=lean/);
  assert.match(code, /GHOSTPAY_LOCAL_MODULE_REPORT=/);
  assert.match(code, /cd "\$tmp_report_dir" && pwd -P/);
  assert.match(code, /find apps\/web\/dist -iname 'ghostpay-lean-build\.json'/);
  assert.match(code, /a\.format !== "ghostpay-lean-build\/1"/);
  assert.match(code, /GP_LEAN_REPORT_OUT/);
  assert.doesNotMatch(code, /elif \[ -f "\$raw_report_file" \]/);

  const idxMove = nonCommentLines.findIndex((l) => l.includes('mv -- apps/web/dist/ghostpay-lean-build.json "$report_file"'));
  const idxVerifyOld = nonCommentLines.findIndex((l) => l.includes('verify-release-exclusions.mjs'));
  const idxVerifyPaused = nonCommentLines.findIndex((l) => l.includes('verify-paused-exclusions.mjs'));
  const idxCopyOut = nonCommentLines.findIndex((l) => l.includes('GP_LEAN_REPORT_OUT') && l.includes('report_file'));
  const idxTar = nonCommentLines.findIndex((l) => l.includes('tar --sort=name'));

  assert.ok(idxMove >= 0, 'move report out of dist line missing');
  assert.ok(idxVerifyOld >= 0, 'verify-release-exclusions.mjs call missing');
  assert.ok(idxVerifyPaused >= 0, 'verify-paused-exclusions.mjs call missing');
  assert.ok(idxCopyOut >= 0, 'GP_LEAN_REPORT_OUT copy missing');
  assert.ok(idxTar >= 0, 'tar invocation missing');
  assert.ok(idxMove < idxVerifyOld && idxVerifyOld < idxTar, 'verify-release-exclusions.mjs must run after moving report and before tar');
  assert.ok(idxMove < idxVerifyPaused && idxVerifyPaused < idxTar, 'verify-paused-exclusions.mjs must run after moving report and before tar');
  assert.ok(idxVerifyOld < idxCopyOut && idxVerifyPaused < idxCopyOut, 'GP_LEAN_REPORT_OUT copy must happen only after both verifiers pass');
});

test('qualify-lean.sh passes GP_LEAN_REPORT_OUT outside dist and exercises real release-build.sh + both verifiers cleanly', () => {
  const ql = readFileSync(QUALIFY_LEAN_SH, 'utf8');
  assert.match(ql, /GP_LEAN_REPORT_OUT=/);
  assert.doesNotMatch(ql, /apps\/web\/dist\/ghostpay-lean-build\.json/);

  // Behavioral end-to-end integration test in an isolated stub git repo using real release-build.sh,
  // qualify-lean.sh, gen-release-manifest.mjs, normalize-sbom.mjs, verify-release-exclusions.mjs, and verify-paused-exclusions.mjs.
  const scratch = mkdtempSync(join(tmpdir(), 'gp-qualify-int-'));
  try {
    const repo = join(scratch, 'repo');
    const stubBin = join(scratch, 'bin');
    const qualOut = join(scratch, 'qual-out');
    mkdirSync(join(repo, 'scripts', 'release'), { recursive: true });
    mkdirSync(join(repo, 'apps', 'web', 'scripts'), { recursive: true });
    mkdirSync(stubBin, { recursive: true });

    for (const rel of [
      'scripts/lib-common.sh',
      'scripts/release-build.sh',
      'scripts/qualify-lean.sh',
      'scripts/gen-release-manifest.mjs',
      'scripts/normalize-sbom.mjs',
      'scripts/release/verify-release-core.mjs',
      'scripts/release/verify-release-exclusions.mjs',
      'scripts/release/emitted-content-scan.mjs',
      'scripts/release/verify-paused-exclusions.mjs',
      'apps/web/scripts/stoppedProducts.mjs',
    ]) {
      copyFileSync(join(REPO_ROOT, rel), join(repo, rel));
    }
    chmodSync(join(repo, 'scripts', 'release-build.sh'), 0o755);
    chmodSync(join(repo, 'scripts', 'qualify-lean.sh'), 0o755);

    writeFileSync(join(repo, 'package.json'), JSON.stringify({ name: 'ghostpay-stub', private: true }) + '\n');
    writeFileSync(join(repo, 'package-lock.json'), JSON.stringify({ name: 'ghostpay-stub', lockfileVersion: 3, packages: {} }) + '\n');
    const pending = [{ path: 'chains[1].deployment', status: 'unverified', reason: 'Awaiting signature.' }];
    writeFileSync(join(repo, 'scripts', 'check-chain-matrix.mjs'), `console.log('${JSON.stringify(pending)}');\n`);
    for (const reader of ['offline-recovery', 'payment-journal-reader']) {
      const dir = join(repo, 'tools', reader);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'build.mjs'), `import { writeFileSync } from 'node:fs';
        writeFileSync(process.argv[2], '${reader}', { flag: 'wx' });`);
    }

    writeFileSync(join(stubBin, 'npm'), `#!/usr/bin/env node
import { mkdirSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('10.0.0-stub'); process.exit(0); }
if (args[0] === 'ci' || (args[0] === 'run' && args[1] === 'build:libs')) { process.exit(0); }
if (args[0] === 'run' && args[1] === 'build' && args.includes('@ghostpay/web')) {
  mkdirSync('apps/web/dist/assets', { recursive: true });
  writeFileSync('apps/web/dist/index.html', '<!doctype html><script type="module" src="./assets/index-1.js"></script>\\n');
  writeFileSync('apps/web/dist/assets/index-1.js', 'export const app = "lean";\\n');
  writeFileSync('apps/web/dist/assets/scanner.worker-1.js', 'self.onmessage = () => {};\\n');
  const coreReport = {
    profile: process.env.GHOSTPAY_LOCAL_BUILD_PROFILE,
    chunks: [{ fileName: 'assets/index-1.js', modules: [{ id: 'src/AppLean.tsx', renderedLength: 20, renderedExports: ['App'] }] }],
    workers: [{ chunks: [{ fileName: 'assets/scanner.worker-1.js', modules: [{ id: 'src/lib/scanner.worker.ts', renderedLength: 10, renderedExports: [] }] }] }],
    publicCopied: ['help.css'],
  };
  writeFileSync('apps/web/dist/ghostpay-lean-build.json', JSON.stringify({ format: 'ghostpay-lean-build/1', ...coreReport }, null, 2) + '\\n');
  if (process.env.GHOSTPAY_LOCAL_MODULE_REPORT) {
    writeFileSync(process.env.GHOSTPAY_LOCAL_MODULE_REPORT, JSON.stringify(coreReport, null, 2) + '\\n');
  }
  process.exit(0);
}
if (args[0] === 'sbom') {
  console.log(JSON.stringify({ bomFormat: 'CycloneDX', specVersion: '1.5', serialNumber: 'urn:uuid:00000000-0000-0000-0000-000000000000', metadata: { timestamp: '2026-01-01T00:00:00Z', component: { name: 'stub' } }, components: [] }));
  process.exit(0);
}
process.exit(1);
`, { mode: 0o755 });

    const gitEnv = {
      ...process.env,
      PATH: `${stubBin}:${process.env.PATH}`,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.invalid',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.invalid',
      GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z',
      GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z',
    };
    const g = (...args) => spawnSync('git', args, { cwd: repo, env: gitEnv, encoding: 'utf8' });
    assert.equal(g('init', '-q', '-b', 'main').status, 0);
    assert.equal(g('add', '.').status, 0);
    assert.equal(g('commit', '-q', '-m', 'init').status, 0);

    // Exercise the real pin check with the temporary checkout, even when CI exports its own SHA.
    const fixtureHead = g('rev-parse', 'HEAD');
    assert.equal(fixtureHead.status, 0);
    const q = spawnSync('bash', [join(repo, 'scripts', 'qualify-lean.sh'), qualOut], {
      cwd: repo,
      env: { ...gitEnv, GITHUB_SHA: fixtureHead.stdout.trim() },
      encoding: 'utf8',
    });
    assert.equal(q.status, 0, `${q.stdout}\n${q.stderr}`);
    assert.match(q.stdout, /Unsigned lean candidate comparison passed/);
    const copiedReport = JSON.parse(readFileSync(join(qualOut, 'candidate', 'ghostpay-lean-build.json'), 'utf8'));
    assert.equal(copiedReport.format, 'ghostpay-lean-build/1');
    assert.equal(copiedReport.profile, 'lean');
    const receipt = JSON.parse(readFileSync(join(qualOut, 'qualification.json'), 'utf8'));
    assert.deepEqual(receipt.pendingReleaseCells, pending);
    assert.deepEqual(receipt.offlineReaders.map(entry => entry.name),
      ['ghostpay-offline-recovery.html', 'payment-journal-reader.html']);
    const manifest = JSON.parse(readFileSync(join(qualOut, 'candidate', 'release-manifest.json'), 'utf8'));
    const web = manifest.artifacts.find(entry => entry.kind === 'web-bundle-tarball');
    const listing = spawnSync('tar', ['-tzf', join(qualOut, 'candidate', web.name)], { encoding: 'utf8' });
    assert.equal(listing.status, 0, listing.stderr);
    assert.match(listing.stdout, /index\.html/);
    for (const { name, sha256, bytes } of receipt.offlineReaders) {
      assert.ok(!listing.stdout.includes(name));
      assert.ok(!manifest.artifacts.some(entry => entry.name === name));
      const html = readFileSync(join(qualOut, 'offline', name));
      assert.equal(html.length, bytes);
      assert.equal(createHash('sha256').update(html).digest('hex'), sha256);
      assert.ok(!receipt.artifacts.some(entry => entry.name === name));
    }
    // A single nondeterministic reader must fail the whole comparison.
    writeFileSync(join(repo, 'tools', 'payment-journal-reader', 'build.mjs'),
      "import { writeFileSync } from 'node:fs'; writeFileSync(process.argv[2], import.meta.url);");
    assert.equal(g('add', '.').status, 0);
    assert.equal(g('commit', '-qm', 'vary reader by source directory').status, 0);
    const mismatch = spawnSync('bash', [join(repo, 'scripts', 'qualify-lean.sh'), qualOut + '-different'], {
      cwd: repo, env: { ...gitEnv, GITHUB_SHA: g('rev-parse', 'HEAD').stdout.trim() }, encoding: 'utf8',
    });
    assert.equal(mismatch.status, 1);
    assert.match(mismatch.stderr, /two clean builds differ: payment-journal-reader.html/);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test('checkPausedReportExclusions rejects exclusionTestOverride regardless of shape', () => {
  assert.ok(checkPausedReportExclusions(report(['src/AppLean.tsx'], { exclusionTestOverride: ['VITE_X'] })).problems.some((p) => /exclusionTestOverride/.test(p)));
  assert.ok(checkPausedReportExclusions(report(['src/AppLean.tsx'], { exclusionTestOverride: null })).problems.some((p) => /exclusionTestOverride/.test(p)));
});

test('checkPausedSiteExclusions detects paused markers in HTML/JSON/txt/map/CSS and with mixed case or entities/zero-width chars', () => {
  const cases = [
    ['index.html', '<!doctype html><script>/* Groth16 */</script>'],
    ['meta.json', '{"prover":"snarkjs.groth16"}'],
    ['notes.txt', 'P13&#95;SETTLEMENT_DISABLED'],
    ['assets/app.css', '/* @zama-fhe/re\u200blayer-sdk */'],
    ['assets/x.js.map', '{"sources":["@railgun-community/wallet"]}'],
  ];
  for (const [rel, body] of cases) {
    const { dir, r } = siteWithReport();
    try {
      mkdirSync(join(dir, rel, '..'), { recursive: true });
      writeFileSync(join(dir, rel), body);
      const res = checkPausedSiteExclusions(dir, r);
      assert.ok(res.problems.some((p) => p.includes(`${rel}: leaked paused-module marker`)), `expected marker hit for ${rel}: ${res.problems.join('; ')}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

// GP-1230-S8-RAILGUN, threat T15: the runtime is built locally and is never part of a published output.
test('RT-G01 a release or Pages output holds no RAILGUN runtime file and no local config', () => {
  for (const [rel, needle] of [
    ['railgun-runtime/index.html', /RAILGUN runtime file.*railgun-runtime\/index\.html/],
    ['railgun-runtime/manifest.json', /RAILGUN runtime file/],
    ['nested/Railgun-Runtime/artifacts/a.bin', /RAILGUN runtime file/],
    ['railgun-local.json', /RAILGUN runtime file.*railgun-local\.json/],
    ['nested/RAILGUN-LOCAL.JSON', /RAILGUN runtime file/],
  ]) {
    const { dir, r } = siteWithReport();
    try {
      mkdirSync(dirname(join(dir, rel)), { recursive: true });
      writeFileSync(join(dir, rel), '{}');
      assert.match(checkPausedSiteExclusions(dir, r).problems.join('\n'), needle, rel);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('RT-G01 the release and Pages workflows exist and do not mention tools/railgun-runtime', () => {
  for (const name of ['release.yml', 'pages.yml']) {
    assert.ok(readFileSync(join(REPO_ROOT, '.github', 'workflows', name), 'utf8').length > 0, name);
  }
  assert.deepEqual(checkReleaseWorkflows(REPO_ROOT), []);
  for (const name of ['release.yml', 'pages.yml']) {
    const root = mkdtempSync(join(tmpdir(), 'gp-workflows-'));
    try {
      mkdirSync(join(root, '.github', 'workflows'), { recursive: true });
      writeFileSync(join(root, '.github', 'workflows', name), 'steps:\n  - run: node tools/railgun-runtime/build.mjs\n');
      assert.deepEqual(checkReleaseWorkflows(root), [`.github/workflows/${name} mentions tools/railgun-runtime (the runtime is never built or published by it)`]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test('RT-G01 the gate command itself fails when its repository has a workflow that mentions the runtime', () => {
  const root = mkdtempSync(join(tmpdir(), 'gp-gate-cli-'));
  const { dir, r } = siteWithReport();
  try {
    for (const sub of ['scripts/release', '.github/workflows']) mkdirSync(join(root, sub), { recursive: true });
    const cli = join(root, 'scripts', 'release', 'verify-paused-exclusions.mjs');
    copyFileSync(CLI, cli);
    const reportPath = join(root, 'report.json');
    writeFileSync(reportPath, JSON.stringify(r));
    const run = () => spawnSync(process.execPath, [cli, reportPath, dir], { encoding: 'utf8' });
    assert.equal(run().status, 0, run().stderr);
    writeFileSync(join(root, '.github', 'workflows', 'pages.yml'), '# tools/railgun-runtime\n');
    const bad = run();
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /pages\.yml mentions tools\/railgun-runtime/);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});

// WP6-V1: the full profile has no module report, so the two exclusion verifiers do not run for it. The post-build scan of
// the web package does, in every profile. This runs the real release-build.sh with the real scan over a stub vite build.
test('WP6-V1 release-build.sh writes no full-profile tarball with a RAILGUN runtime file or the opt-in chunk', () => {
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'gp-release-full-')));
  try {
    const repo = join(scratch, 'repo');
    const stubBin = join(scratch, 'bin');
    const out = join(scratch, 'out');
    for (const dir of [stubBin, join(repo, 'scripts/release'), join(repo, 'apps/web/scripts'), join(repo, 'node_modules/@ghostpay/chain-adapters')]) {
      mkdirSync(dir, { recursive: true });
    }
    for (const rel of [
      'scripts/lib-common.sh',
      'scripts/release-build.sh',
      'scripts/gen-release-manifest.mjs',
      'scripts/normalize-sbom.mjs',
      'scripts/release/verify-release-core.mjs',
      'apps/web/package.json',
      'apps/web/scripts/scan-bundle.mjs',
      'apps/web/scripts/isMain.mjs',
      'apps/web/scripts/localBuildProfile.mjs',
      'apps/web/scripts/stoppedProducts.mjs',
      'apps/web/scripts/validate-deployments.mjs',
      'apps/web/scripts/apply-csp.mjs',
      'apps/web/scripts/csp.mjs',
    ]) {
      copyFileSync(join(REPO_ROOT, rel), join(repo, rel));
    }
    symlinkSync(join(REPO_ROOT, 'node_modules', 'typescript'), join(repo, 'node_modules', 'typescript'), 'dir');
    // No manifest is shipped here, so the validator only needs the import to resolve.
    writeFileSync(join(repo, 'node_modules/@ghostpay/chain-adapters/package.json'), '{"name":"@ghostpay/chain-adapters","type":"module","exports":"./index.js"}');
    writeFileSync(join(repo, 'node_modules/@ghostpay/chain-adapters/index.js'), 'export {};\n');
    writeFileSync(join(repo, 'package.json'), '{"name":"ghostpay-stub","private":true}\n');
    writeFileSync(join(repo, 'package-lock.json'), '{"name":"ghostpay-stub","lockfileVersion":3,"packages":{}}\n');
    writeFileSync(join(repo, 'scripts/check-chain-matrix.mjs'), '');
    writeFileSync(join(stubBin, 'npm'), `#!/usr/bin/env node
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
const args = process.argv.slice(2).join(' ');
if (args === 'run build:libs') process.exit(0);
if (args === 'run build --workspace @ghostpay/web') {
  const dist = 'apps/web/dist';
  mkdirSync(dist + '/assets', { recursive: true });
  writeFileSync(dist + '/index.html', '<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="default-src \\'self\\'; script-src \\'self\\'"><meta name="referrer" content="no-referrer"><script type="module" src="./assets/index-1.js"></script></head><body></body></html>');
  writeFileSync(dist + '/_headers', "/*\\n  Content-Security-Policy: default-src 'self'; script-src 'self'; object-src 'none'; frame-ancestors 'none'\\n  Referrer-Policy: no-referrer\\n  X-Content-Type-Options: nosniff\\n  Permissions-Policy: camera=()\\n");
  writeFileSync(dist + '/assets/index-1.js', 'export const app = 1;\\n');
  if (process.env.VITE_GHOSTPAY_EXPERIMENTAL_RAILGUN === '1') writeFileSync(dist + '/assets/RailgunView-1.js', 'export const p = "groth16", id = "privacy-pools";\\n');
  if (existsSync('apps/web/public')) cpSync('apps/web/public', dist, { recursive: true });
  const { postbuild } = JSON.parse(readFileSync('apps/web/package.json', 'utf8')).scripts;
  process.exit(spawnSync('sh', ['-c', postbuild], { cwd: 'apps/web', stdio: 'inherit' }).status ?? 1);
}
if (args.startsWith('sbom ')) {
  console.log(JSON.stringify({ bomFormat: 'CycloneDX', specVersion: '1.5', serialNumber: 'urn:uuid:00000000-0000-0000-0000-000000000000', metadata: { timestamp: '2026-01-01T00:00:00Z', component: { name: 'stub' } }, components: [] }));
  process.exit(0);
}
process.exit(1);
`, { mode: 0o755 });

    const build = (env = {}, publicFiles = []) => {
      rmSync(out, { recursive: true, force: true });
      rmSync(join(repo, 'apps/web/public'), { recursive: true, force: true });
      for (const rel of publicFiles) {
        const target = join(repo, 'apps/web/public', rel);
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, '{}');
      }
      const r = spawnSync('bash', [join(repo, 'scripts/release-build.sh')], {
        encoding: 'utf8',
        env: {
          PATH: `${stubBin}:${process.env.PATH}`, HOME: scratch, GIT_CONFIG_NOSYSTEM: '1', GIT_CEILING_DIRECTORIES: scratch,
          GP_SKIP_INSTALL: '1', GP_BUILD_PROFILE: 'full', GP_COMMIT: 'a'.repeat(40), SOURCE_DATE_EPOCH: '1767225600', VERSION: 'v0.0.0-test', OUT_DIR: out, ...env,
        },
      });
      return { status: r.status, output: `${r.stdout}${r.stderr}` };
    };

    const clean = build();
    assert.equal(clean.status, 0, clean.output);
    assert.match(clean.output, /Bundle scan passed/);
    assert.ok(existsSync(join(out, 'ghostpay-web-v0.0.0-test.tar.gz')));

    const FLAG = { VITE_GHOSTPAY_EXPERIMENTAL_RAILGUN: '1' };
    const RUNTIME = ['railgun-local.json', 'railgun-runtime/manifest.json'];
    for (const [name, env, files, needle] of [
      ['flag and runtime files', FLAG, RUNTIME, /railgun-runtime\/manifest\.json: RAILGUN runtime file/],
      ['runtime files only', {}, RUNTIME, /railgun-local\.json: RAILGUN runtime file/],
      ['flag only', FLAG, [], /RailgunView-1\.js: preserved-code marker "groth16"/],
      ['flag in a Pages development shell', { ...FLAG, GHOSTPAY_PAGES_DEV: '1' }, [], /RailgunView-1\.js: preserved-code marker "groth16"/],
    ]) {
      const r = build(env, files);
      assert.notEqual(r.status, 0, `${name}: ${r.output}`);
      assert.match(r.output, needle, name);
      assert.ok(!existsSync(out), `${name}: an output folder was written`);
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
