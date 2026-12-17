// Regression tests for the paused/canceled/frozen/experimental module exclusion gate
// (2026-12-15 Owner Scope Decision, PR #1008 / PR #1009 item 4).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  PAUSED_CONFIDENTIAL_MODULES,
  checkPausedReportExclusions,
  checkPausedSiteExclusions,
  pausedModuleForPath,
  verifyPausedExclusions,
} from '../release/verify-paused-exclusions.mjs';

const CLI = fileURLToPath(new URL('../release/verify-paused-exclusions.mjs', import.meta.url));
const RELEASE_BUILD_SH = fileURLToPath(new URL('../release-build.sh', import.meta.url));

/** Representative paths for every paused, canceled, deferred, frozen, and experimental category. */
const PAUSED_SAMPLES = {
  'P13-FHE': [
    '../../packages/confidential-amounts/dist/index.js',
    '../../node_modules/@ghostpay/confidential-amounts/dist/index.js',
    '../../packages/confidential-contracts/src/index.ts',
    '../../node_modules/@ghostpay/confidential-contracts/dist/index.js',
    '../../node_modules/@zama-fhe/relayer-sdk/lib/web.js',
    '../../node_modules/tfhe/tfhe.js',
    '../../node_modules/node-tfhe/index.js',
    '../../node_modules/fhevm/index.js',
    '../../node_modules/fhevmjs/dist/fhevmjs.js',
    'src/lib/fhevm.ts',
  ],
  'PRIVACY-POOLS': [
    '../../packages/external-pools/dist/index.js',
    '../../node_modules/@ghostpay/external-pools/dist/index.js',
    '../../packages/external-pools-privacypools/dist/index.js',
    '../../node_modules/@ghostpay/external-pools-privacypools/dist/index.js',
    '../../node_modules/@0xbow/privacy-pools-core-sdk/dist/index.js',
  ],
  RAILGUN: [
    '../../packages/external-pools-railgun/dist/index.js',
    '../../node_modules/@ghostpay/external-pools-railgun/dist/index.js',
    '../../node_modules/@railgun-community/wallet/dist/index.js',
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
    'src/features/future/p14-shielded/ShieldedPoolDisclosure.tsx',
    '../../node_modules/snarkjs/build/snarkjs.min.js',
    '../../node_modules/ffjavascript/build/main.cjs',
    '../../node_modules/wasmcurves/src/build_f1m.js',
    '../../node_modules/wasmbuilder/src/protoboard.js',
    '../../node_modules/fastfile/build/main.cjs',
    '../../node_modules/r1csfile/build/main.cjs',
    '../../node_modules/@iden3/js-crypto/dist/esm/index.js',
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
  'virtual:vite/modulepreload-polyfill',
  '\0commonjsHelpers.js',
];

const EMITTED_MARKERS = [
  '@zama-fhe/relayer-sdk',
  'fhevmjs',
  '@0xbow/privacy-pools-core-sdk',
  '@railgun-community/',
  'snarkjs.groth16',
  'P13_SETTLEMENT_DISABLED',
  'policyHashOf',
  'GhostPayShieldedPool',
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

test('PAUSED_CONFIDENTIAL_MODULES covers all 5 frozen categories and is deeply frozen', () => {
  const ids = PAUSED_CONFIDENTIAL_MODULES.map((m) => m.id);
  assert.deepEqual(ids, ['P13-FHE', 'PRIVACY-POOLS', 'RAILGUN', 'P14-SHIELDED-ZK', 'EXPERIMENTAL-NON-BETA']);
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

test('malformed, non-lean, or unproven reports fail closed', () => {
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

  assert.match(checkPausedReportExclusions(report(['src/AppLean.tsx'], { publicCopied: 'bad' })).problems.join('\n'), /publicCopied/);
  assert.match(checkPausedReportExclusions(report(['src/AppLean.tsx'], { publicCopied: [''] })).problems.join('\n'), /non-string or empty/);
  assert.match(
    checkPausedReportExclusions(report(['src/AppLean.tsx'], { publicCopied: ['confidential-amounts/abi.json'] })).problems.join('\n'),
    /P13-FHE/,
  );
});

test('site checks reject symlinks, special files, missing chunks, unproved executables, and emitted leaked markers', () => {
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

test('siteDir being missing or a symlink fails closed', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gp-paused-dir-'));
  try {
    const missing = join(dir, 'nope');
    assert.match(checkPausedSiteExclusions(missing).problems.join('\n'), /cannot inspect site directory|ENOENT/);
    const real = join(dir, 'real');
    mkdirSync(real);
    const link = join(dir, 'link');
    symlinkSync(real, link);
    assert.match(checkPausedSiteExclusions(link).problems.join('\n'), /symlink/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('verifyPausedExclusions fails closed on missing or invalid JSON report', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gp-paused-verify-'));
  try {
    assert.match(verifyPausedExclusions(join(dir, 'missing.json')).problems.join('\n'), /cannot read lean report/);
    const badJson = join(dir, 'bad.json');
    writeFileSync(badJson, '{not json');
    assert.match(verifyPausedExclusions(badJson).problems.join('\n'), /cannot read lean report/);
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

test('release-build.sh rejects invalid GP_BUILD_PROFILE and refuses full profile when GP_REQUIRE_RELEASE=1', () => {
  const resBogus = spawnSync('bash', [RELEASE_BUILD_SH], {
    encoding: 'utf8',
    env: { ...process.env, GP_BUILD_PROFILE: 'bogus' },
  });
  assert.notEqual(resBogus.status, 0);
  assert.match(resBogus.stderr, /GP_BUILD_PROFILE/);

  const resFullRelease = spawnSync('bash', [RELEASE_BUILD_SH], {
    encoding: 'utf8',
    env: { ...process.env, GP_BUILD_PROFILE: 'full', GP_REQUIRE_RELEASE: '1' },
  });
  assert.notEqual(resFullRelease.status, 0);
  assert.match(resFullRelease.stderr, /GP_BUILD_PROFILE=full|lean/);
});

test('release-build.sh defaults to lean, refuses full on channel=release, enforces both exclusion verifiers before tarball, and keeps report outside dist', () => {
  const script = readFileSync(RELEASE_BUILD_SH, 'utf8');
  assert.match(script, /GP_BUILD_PROFILE="\$\{GP_BUILD_PROFILE:-lean\}"/);
  assert.match(script, /channel.*release.*GP_BUILD_PROFILE/);
  assert.match(script, /GHOSTPAY_LOCAL_BUILD_PROFILE=lean/);
  assert.match(script, /GHOSTPAY_LOCAL_MODULE_REPORT=/);
  assert.match(script, /ghostpay-lean-build\.json/);

  const idxVerifyOld = script.indexOf('verify-release-exclusions.mjs');
  const idxVerifyPaused = script.indexOf('verify-paused-exclusions.mjs');
  const idxTar = script.indexOf('tar --sort=name');
  assert.ok(idxVerifyOld > 0, 'verify-release-exclusions.mjs call missing');
  assert.ok(idxVerifyPaused > 0, 'verify-paused-exclusions.mjs call missing');
  assert.ok(idxTar > 0, 'tar invocation missing');
  assert.ok(idxVerifyOld < idxTar, 'verify-release-exclusions.mjs must run before tar');
  assert.ok(idxVerifyPaused < idxTar, 'verify-paused-exclusions.mjs must run before tar');
});
