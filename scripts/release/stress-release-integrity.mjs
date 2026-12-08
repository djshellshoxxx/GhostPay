#!/usr/bin/env node
// Stress, concurrency, fault-injection, resource-growth, cleanup, and bounded soak harness
// for GhostPay offline release verification.
//
// Usage: node scripts/release/stress-release-integrity.mjs [--seed 20261208] [--soak-seconds 300] [--out path.json]
// Pass --soak-seconds 3600 for a full unattended 1-hour sustained workload.
import { createHash } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { gzipSync } from 'node:zlib';
import {
  verifyRelease,
  writeSanitizedReportAtomic,
} from './verify-release-core.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, '..', '..');
const VERIFY_CLI = join(here, 'verify-release.mjs');
const VERIFY_SH = join(repo, 'scripts', 'verify-release.sh');
const VERIFY_TAG = join(repo, 'scripts', 'verify-tag.sh');
const GEN_MANIFEST = join(repo, 'scripts', 'gen-release-manifest.mjs');

const COMMIT = 'e'.repeat(40);
const VERSION = 'v1.2.3';
const EPOCH = 1700000000;
const TARBALL_NAME = `ghostpay-web-${VERSION}.tar.gz`;

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');
const sha512Hex = (buf) => createHash('sha512').update(buf).digest('hex');
const sha512Sri = (buf) => `sha512-${createHash('sha512').update(buf).digest('base64')}`;

function makeTarHeader(name, size, type = '0', mode = 0o644) {
  const h = Buffer.alloc(512, 0);
  h.write(name, 0, Math.min(Buffer.byteLength(name), 100), 'utf8');
  h.write(`${mode.toString(8).padStart(7, '0')}\0`, 100, 8, 'ascii');
  h.write('0000000\0', 108, 8, 'ascii');
  h.write('0000000\0', 116, 8, 'ascii');
  h.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii');
  h.write(`${EPOCH.toString(8).padStart(11, '0')}\0`, 136, 12, 'ascii');
  h.fill(0x20, 148, 156);
  h.write(type, 156, 1, 'ascii');
  h.write('ustar\0', 257, 6, 'ascii');
  h.write('00', 263, 2, 'ascii');
  let sum = 0;
  for (const b of h) sum += b;
  h.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
  return h;
}

function tarEntry(name, data = null) {
  if (data === null) return makeTarHeader(name, 0, '5', 0o755);
  const pad = (512 - (data.length % 512)) % 512;
  return Buffer.concat([makeTarHeader(name, data.length, '0', 0o644), data, Buffer.alloc(pad, 0)]);
}

function buildTarGz(entries) {
  const chunks = [];
  for (const [name, data] of entries) chunks.push(tarEntry(name, data));
  chunks.push(Buffer.alloc(1024, 0));
  return gzipSync(Buffer.concat(chunks));
}

function makePrng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function fdCount() {
  try {
    return readdirSync('/proc/self/fd').length;
  } catch {
    return -1;
  }
}

function memMb() {
  const m = process.memoryUsage();
  return {
    rssMb: Number((m.rss / (1024 * 1024)).toFixed(2)),
    heapUsedMb: Number((m.heapUsed / (1024 * 1024)).toFixed(2)),
  };
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return Number(sorted[idx].toFixed(3));
}

if (!isMainThread) {
  const { mode, optsValid, optsBad, iterations, durationMs } = workerData;
  let passed = 0;
  let errors = 0;
  if (mode === 'fixed') {
    for (let i = 0; i < iterations; i++) {
      const target = i % 5 === 0 ? optsBad : optsValid;
      const expectOk = i % 5 !== 0;
      const res = verifyRelease(target);
      if (res.ok !== expectOk) errors++;
      else passed++;
    }
  } else {
    const end = Date.now() + durationMs;
    let i = 0;
    while (Date.now() < end) {
      const target = i % 4 === 0 ? optsBad : optsValid;
      const expectOk = i % 4 !== 0;
      const res = verifyRelease(target);
      if (res.ok !== expectOk) errors++;
      else passed++;
      i++;
    }
  }
  parentPort.postMessage({ passed, errors });
  process.exit(0);
}

function parseArgs(argv) {
  let seed = 20261208;
  let soakSeconds = 300;
  let outPath = null;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--seed') seed = Number(argv[++i]);
    else if (argv[i] === '--soak-seconds') soakSeconds = Number(argv[++i]);
    else if (argv[i] === '--out') outPath = argv[++i];
    else if (argv[i] === '-h' || argv[i] === '--help') {
      console.log('Usage: stress-release-integrity.mjs [--seed <uint32>] [--soak-seconds <N>] [--out <file>]');
      process.exit(0);
    } else throw new Error(`unknown option: ${argv[i]}`);
  }
  if (!Number.isInteger(seed) || seed < 0 || seed > 0xffffffff) throw new Error('invalid --seed');
  if (!Number.isInteger(soakSeconds) || soakSeconds < 0 || soakSeconds > 86400) throw new Error('invalid --soak-seconds');
  return { seed: seed >>> 0, soakSeconds, outPath };
}

function makeSignedReleaseFixture(root, name, {
  entries,
  sbomComponents = [],
  lockPackages = {},
  version = VERSION,
  commit = COMMIT,
  includeSignature = true,
} = {}) {
  const base = join(root, name);
  const artDir = join(base, 'art');
  const extDir = join(base, 'ext');
  mkdirSync(artDir, { recursive: true });
  mkdirSync(extDir, { recursive: true });

  const depBuf = Buffer.from('export const x = 1;\n');
  const lockObj = {
    name: 'ghostpay',
    lockfileVersion: 3,
    packages: {
      '': { name: 'ghostpay' },
      'node_modules/tiny-dep': { version: '1.0.0', integrity: sha512Sri(depBuf) },
      ...lockPackages,
    },
  };
  const lockPath = join(extDir, 'package-lock.json');
  const lockBytes = Buffer.from(`${JSON.stringify(lockObj)}\n`);
  writeFileSync(lockPath, lockBytes);
  const lockSha = sha256(lockBytes);

  const h = sha256(Buffer.from(`ghostpay-sbom:${lockSha}`));
  const serial = `urn:uuid:${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
  const sbomObj = {
    bomFormat: 'CycloneDX',
    specVersion: '1.5',
    serialNumber: serial,
    metadata: { timestamp: new Date(EPOCH * 1000).toISOString() },
    components: [
      { type: 'library', name: 'tiny-dep', version: '1.0.0', hashes: [{ alg: 'SHA-512', content: sha512Hex(depBuf) }] },
      ...sbomComponents,
    ],
  };

  const defaultEntries = [
    ['ghostpay-web/', null],
    ['ghostpay-web/assets/', null],
    ['ghostpay-web/assets/app.js', Buffer.from('console.log("stress");\n')],
    ['ghostpay-web/build-info.json', Buffer.from(`${JSON.stringify({ app: 'ghostpay-web', commit })}\n`)],
    ['ghostpay-web/index.html', Buffer.from(
      '<!doctype html><html><head>' +
      '<meta http-equiv="Content-Security-Policy" content="default-src \'self\'; script-src \'self\'; object-src \'none\'; base-uri \'none\'">' +
      '</head><body><script type="module" src="./assets/app.js"></script></body></html>\n',
    )],
  ];

  const tarName = `ghostpay-web-${version}.tar.gz`;
  const tarPath = join(artDir, tarName);
  writeFileSync(tarPath, buildTarGz(entries ?? defaultEntries));
  writeFileSync(join(artDir, 'sbom.cdx.json'), `${JSON.stringify(sbomObj)}\n`);

  const gm = spawnSync(process.execPath, [
    GEN_MANIFEST,
    '--out-dir', artDir,
    '--tarball', tarName,
    '--version', version,
    '--commit', commit,
    '--source-date-epoch', String(EPOCH),
    '--lockfile', lockPath,
    '--sbom', 'sbom.cdx.json',
    '--tree-clean', '1',
    '--tag-commit', commit,
  ], { encoding: 'utf8' });
  if (gm.status !== 0) throw new Error(`gen-manifest failed: ${gm.stderr}`);
  const manifestPath = join(artDir, 'release-manifest.json');
  writeFileSync(manifestPath, gm.stdout);

  const sumsPath = join(artDir, 'SHA256SUMS');
  writeFileSync(sumsPath, [tarName, 'sbom.cdx.json', 'release-manifest.json']
    .map((f) => `${sha256(readFileSync(join(artDir, f)))}  ${f}\n`).join(''));

  let signersPath = null;
  let sigPath = null;
  let policyPath = null;
  let policySigPath = null;
  let keyPath = null;

  if (includeSignature) {
    keyPath = join(extDir, 'id_rel');
    spawnSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'rel', '-f', keyPath]);
    const pub = readFileSync(`${keyPath}.pub`, 'utf8').trim();
    signersPath = join(extDir, 'allowed_signers');
    writeFileSync(signersPath, `releases@ghostpay.invalid namespaces="git,ghostpay-release,ghostpay-release-policy" ${pub}\n`);

    sigPath = join(artDir, 'SHA256SUMS.sig');
    const sig = spawnSync('ssh-keygen', ['-Y', 'sign', '-f', keyPath, '-n', 'ghostpay-release'], {
      input: readFileSync(sumsPath),
      encoding: 'utf8',
    });
    if (sig.status !== 0) throw new Error(sig.stderr);
    writeFileSync(sigPath, sig.stdout);

    policyPath = join(extDir, 'policy.json');
    policySigPath = join(extDir, 'policy.json.sig');
    writeFileSync(policyPath, JSON.stringify({
      schemaVersion: 1,
      generatedAt: '2026-12-08T00:00:00Z',
      expiresAt: '2027-12-08T00:00:00Z',
      minimumVersion: 'v1.0.0',
      latestVersion: version,
    }));
    const psig = spawnSync('ssh-keygen', ['-Y', 'sign', '-f', keyPath, '-n', 'ghostpay-release-policy'], {
      input: readFileSync(policyPath),
      encoding: 'utf8',
    });
    if (psig.status !== 0) throw new Error(psig.stderr);
    writeFileSync(policySigPath, psig.stdout);
  }

  return {
    base, artDir, extDir, lockPath, tarPath, sumsPath, manifestPath, signersPath, sigPath, policyPath, policySigPath, keyPath,
  };
}

function runLargeInventoryTests(stressRoot) {
  const invEntries = [
    ['ghostpay-web/', null],
    ['ghostpay-web/assets/', null],
    ['ghostpay-web/build-info.json', Buffer.from(`${JSON.stringify({ app: 'ghostpay-web', commit: COMMIT })}\n`)],
    ['ghostpay-web/index.html', Buffer.from('<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="default-src \'self\'; script-src \'self\'; object-src \'none\'; base-uri \'none\'"></head><body><script type="module" src="./assets/chunk-0000.js"></script></body></html>\n')],
  ];
  for (let i = 0; i < 5000; i++) {
    invEntries.push([`ghostpay-web/assets/chunk-${String(i).padStart(4, '0')}.js`, Buffer.from(`export const c${i}=${i};\n`)]);
  }
  const extraSbom = [];
  const extraLock = {};
  const sampleBuf = Buffer.from('dep');
  const sampleSri = sha512Sri(sampleBuf);
  const sampleHex = sha512Hex(sampleBuf);
  for (let i = 0; i < 2000; i++) {
    const name = `dep-${String(i).padStart(4, '0')}`;
    extraLock[`node_modules/${name}`] = { version: '1.0.0', integrity: sampleSri };
    extraSbom.push({ type: 'library', name, version: '1.0.0', hashes: [{ alg: 'SHA-512', content: sampleHex }] });
  }
  const largeInvFx = makeSignedReleaseFixture(stressRoot, 'large-inv', {
    entries: invEntries,
    sbomComponents: extraSbom,
    lockPackages: extraLock,
    includeSignature: false,
  });
  const tInv0 = Date.now();
  const largeInvRes = verifyRelease({
    tarballPath: largeInvFx.tarPath,
    sumsPath: largeInvFx.sumsPath,
    expectedCommit: COMMIT,
    manifestPath: largeInvFx.manifestPath,
    lockfilePath: largeInvFx.lockPath,
    strictBundle: true,
    strictDir: true,
  });
  const largeInventoryResult = {
    filesInTarball: 5002,
    sbomComponents: 2001,
    passed: largeInvRes.ok,
    elapsedMs: Date.now() - tInv0,
    errors: largeInvRes.errors,
  };

  const overEntries = [['ghostpay-web/', null], ['ghostpay-web/index.html', Buffer.from('<!doctype html>')]];
  for (let i = 0; i < 20050; i++) overEntries.push([`ghostpay-web/f${i}.txt`, Buffer.from('a')]);
  const overFx = makeSignedReleaseFixture(stressRoot, 'over-members', { entries: overEntries, includeSignature: false });
  const overRes = verifyRelease({
    tarballPath: overFx.tarPath, sumsPath: overFx.sumsPath, expectedCommit: COMMIT, manifestPath: overFx.manifestPath,
  });
  return { largeInventoryResult, over20000MembersRejected: !overRes.ok };
}

function runLargeArchiveAndBombTests(stressRoot, rng, lockPath, validSbomPath) {
  const bigAsset = Buffer.allocUnsafe(32 * 1024 * 1024);
  const seedChunk = Buffer.allocUnsafe(65536);
  for (let j = 0; j < seedChunk.length; j++) seedChunk[j] = 0x20 + Math.floor(rng() * 94);
  for (let off = 0; off < bigAsset.length; off += seedChunk.length) {
    seedChunk.copy(bigAsset, off);
    bigAsset[off] = (off >> 16) & 0x7f;
    if (off + 1 < bigAsset.length) bigAsset[off + 1] = (off >> 8) & 0x7f;
  }
  const bigFx = makeSignedReleaseFixture(stressRoot, 'big-32m', {
    entries: [
      ['ghostpay-web/', null],
      ['ghostpay-web/assets/', null],
      ['ghostpay-web/assets/app.js', Buffer.from('console.log("big");\n')],
      ['ghostpay-web/assets/data.bin', bigAsset],
      ['ghostpay-web/build-info.json', Buffer.from(`${JSON.stringify({ app: 'ghostpay-web', commit: COMMIT })}\n`)],
      ['ghostpay-web/index.html', Buffer.from('<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="default-src \'self\'; script-src \'self\'; object-src \'none\'; base-uri \'none\'"></head><body><script type="module" src="./assets/app.js"></script></body></html>\n')],
    ],
    includeSignature: false,
  });
  const tBig0 = Date.now();
  const bigRes = verifyRelease({
    tarballPath: bigFx.tarPath, sumsPath: bigFx.sumsPath, expectedCommit: COMMIT, manifestPath: bigFx.manifestPath, strictBundle: true, strictDir: true,
  });
  const largeArchiveValid = { bytes: bigAsset.length, passed: bigRes.ok, elapsedMs: Date.now() - tBig0, errors: bigRes.errors };

  // 300 MiB zero decompression bomb
  const bombTar = Buffer.concat([
    makeTarHeader('ghostpay-web/', 0, '5', 0o755),
    tarEntry('ghostpay-web/index.html', Buffer.from('<!doctype html>')),
    tarEntry('ghostpay-web/bomb.bin', Buffer.alloc(300 * 1024 * 1024, 0)),
    Buffer.alloc(1024, 0),
  ]);
  const bombGz = gzipSync(bombTar);
  const bombDir = join(stressRoot, 'bomb');
  mkdirSync(bombDir);
  const bombTarPath = join(bombDir, TARBALL_NAME);
  writeFileSync(bombTarPath, bombGz);
  writeFileSync(join(bombDir, 'sbom.cdx.json'), readFileSync(validSbomPath));
  const gmBomb = spawnSync(process.execPath, [
    GEN_MANIFEST, '--out-dir', bombDir, '--tarball', TARBALL_NAME, '--version', VERSION, '--commit', COMMIT,
    '--source-date-epoch', String(EPOCH), '--lockfile', lockPath, '--sbom', 'sbom.cdx.json', '--tree-clean', '1', '--tag-commit', COMMIT,
  ], { encoding: 'utf8' });
  writeFileSync(join(bombDir, 'release-manifest.json'), gmBomb.stdout);
  writeFileSync(join(bombDir, 'SHA256SUMS'), [TARBALL_NAME, 'sbom.cdx.json', 'release-manifest.json']
    .map((f) => `${sha256(readFileSync(join(bombDir, f)))}  ${f}\n`).join(''));

  const tBomb0 = Date.now();
  const bombRes = verifyRelease({
    tarballPath: bombTarPath, sumsPath: join(bombDir, 'SHA256SUMS'), expectedCommit: COMMIT, manifestPath: join(bombDir, 'release-manifest.json'),
  });
  const bombResult = {
    compressedBytes: bombGz.length,
    uncompressedBytes: 300 * 1024 * 1024,
    rejected: !bombRes.ok,
    elapsedMs: Date.now() - tBomb0,
    errors: bombRes.errors,
  };

  return { bigFx, largeArchiveValid, bombResult };
}

function runWorkerPool(concurrency, workerOpts) {
  return Promise.all(
    Array.from({ length: concurrency }, () => new Promise((resolvePromise, rejectPromise) => {
      const w = new Worker(fileURLToPath(import.meta.url), { workerData: workerOpts });
      w.on('message', resolvePromise);
      w.on('error', rejectPromise);
      w.on('exit', (code) => {
        if (code !== 0) rejectPromise(new Error(`worker exited ${code}`));
      });
    })),
  );
}

async function runInterruptTest(cliArgs, env, signal) {
  return new Promise((resolvePromise) => {
    const child = spawn(process.execPath, cliArgs, { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let killed = false;
    const timer = setTimeout(() => {
      killed = true;
      child.kill(signal);
    }, 35);
    child.on('exit', (code, sig) => {
      clearTimeout(timer);
      resolvePromise({ code, sig, interrupted: killed });
    });
  });
}

async function main() {
  const { seed, soakSeconds, outPath } = parseArgs(process.argv.slice(2));
  const rng = makePrng(seed);
  const stressRoot = mkdtempSync(join(tmpdir(), 'gp-stress-'));
  const childTmp = join(stressRoot, 'child-tmp');
  mkdirSync(childTmp, { mode: 0o700 });

  const restorePerm = [];
  const cleanupAll = () => {
    for (const [p, mode] of restorePerm) {
      try { chmodSync(p, mode); } catch { /* ignore */ }
    }
    try { rmSync(stressRoot, { recursive: true, force: true }); } catch { /* ignore */ }
  };
  process.on('exit', cleanupAll);
  process.on('SIGINT', () => { cleanupAll(); process.exit(130); });
  process.on('SIGTERM', () => { cleanupAll(); process.exit(143); });

  const prevTmp = process.env.TMPDIR;

  try {
    // Build all fixtures using default TMPDIR so childTmp measures ONLY verifier temp leftovers.
    const validFx = makeSignedReleaseFixture(stressRoot, 'valid', { includeSignature: true });
    const unsignedFx = makeSignedReleaseFixture(stressRoot, 'unsigned', { includeSignature: false });
    const permFx = makeSignedReleaseFixture(stressRoot, 'perm', { includeSignature: true });
    const badFx = makeSignedReleaseFixture(stressRoot, 'tampered', {
      entries: [
        ['ghostpay-web/', null],
        ['ghostpay-web/index.html', Buffer.from('<!doctype html><script>alert(1)</script>')],
      ],
      includeSignature: false,
    });
    const invSummary = runLargeInventoryTests(stressRoot);
    const { bigFx, largeArchiveValid, bombResult } = runLargeArchiveAndBombTests(
      stressRoot, rng, validFx.lockPath, join(validFx.artDir, 'sbom.cdx.json'),
    );

    if (typeof global.gc === 'function') global.gc();

    // Now isolate TMPDIR strictly to childTmp for verifier operations & fault injection.
    process.env.TMPDIR = childTmp;

    const optsValidSigned = {
      tarballPath: validFx.tarPath,
      sumsPath: validFx.sumsPath,
      expectedCommit: COMMIT,
      manifestPath: validFx.manifestPath,
      allowedSignersPath: validFx.signersPath,
      signaturePath: validFx.sigPath,
      lockfilePath: validFx.lockPath,
      policyPath: validFx.policyPath,
      policySigPath: validFx.policySigPath,
      nowMs: Date.parse('2026-12-08T12:00:00Z'),
      strictBundle: true,
      strictDir: true,
      requireAuthenticity: true,
    };
    const optsValidUnsigned = {
      tarballPath: unsignedFx.tarPath,
      sumsPath: unsignedFx.sumsPath,
      expectedCommit: COMMIT,
      manifestPath: unsignedFx.manifestPath,
      lockfilePath: unsignedFx.lockPath,
      strictBundle: true,
      strictDir: true,
    };
    const optsBad = {
      tarballPath: badFx.tarPath,
      sumsPath: badFx.sumsPath,
      expectedCommit: COMMIT,
      manifestPath: badFx.manifestPath,
      allowedSignersPath: validFx.signersPath,
      signaturePath: validFx.sigPath,
      requireAuthenticity: true,
    };

    // 1. 1,000 repeated verification operations (latency + memory + FD growth)
    const startMem = memMb();
    const startFds = fdCount();
    let peakRssMb = startMem.rssMb;
    const latencies = [];
    let repFailures = 0;
    const tRep0 = Date.now();
    for (let i = 0; i < 1000; i++) {
      const t0 = performance.now();
      const res = verifyRelease(i % 10 === 0 ? optsValidSigned : optsValidUnsigned);
      latencies.push(performance.now() - t0);
      if (!res.ok) repFailures++;
      if (i % 100 === 99) {
        const cur = memMb();
        if (cur.rssMb > peakRssMb) peakRssMb = cur.rssMb;
      }
    }
    const endMem = memMb();
    const endFds = fdCount();
    latencies.sort((a, b) => a - b);
    const repeated1000 = {
      operations: 1000,
      signedOperations: 100,
      failures: repFailures,
      elapsedMs: Date.now() - tRep0,
      latencyMs: {
        p50: percentile(latencies, 50),
        p95: percentile(latencies, 95),
        p99: percentile(latencies, 99),
        max: Number(latencies[latencies.length - 1].toFixed(3)),
      },
      memoryMb: { start: startMem, peakRssMb, end: endMem },
      fds: { start: startFds, end: endFds, leaked: endFds > 0 && startFds > 0 ? Math.max(0, endFds - startFds) : 0 },
    };

    // 2. Concurrency levels 1, 2, 4, 8
    const concurrencyResults = [];
    for (const level of [1, 2, 4, 8]) {
      const t0 = Date.now();
      const workerOuts = await runWorkerPool(level, {
        mode: 'fixed',
        optsValid: optsValidUnsigned,
        optsBad,
        iterations: 25,
      });
      const totalPassed = workerOuts.reduce((a, b) => a + b.passed, 0);
      const totalErrors = workerOuts.reduce((a, b) => a + b.errors, 0);
      concurrencyResults.push({ concurrency: level, operations: level * 25, passed: totalPassed, errors: totalErrors, elapsedMs: Date.now() - t0 });
    }

    // 3. Interrupted verification (SIGINT & SIGTERM)
    const childEnv = { ...process.env, TMPDIR: childTmp, NODE_DISABLE_COMPILE_CACHE: '1' };
    const intSigint = await runInterruptTest(
      [VERIFY_CLI, '--allowed-signers', validFx.signersPath, '--signature', validFx.sigPath, bigFx.tarPath, bigFx.sumsPath, COMMIT, bigFx.manifestPath],
      childEnv,
      'SIGINT',
    );
    const intSigterm = await runInterruptTest(
      [VERIFY_CLI, '--allowed-signers', validFx.signersPath, '--signature', validFx.sigPath, bigFx.tarPath, bigFx.sumsPath, COMMIT, bigFx.manifestPath],
      childEnv,
      'SIGTERM',
    );

    // 4. Disk exhaustion / read-only report dir / ulimit
    const roDir = join(stressRoot, 'ro-out');
    mkdirSync(roDir, { mode: 0o555 });
    restorePerm.push([roDir, 0o755]);
    const roReport = spawnSync(process.execPath, [
      VERIFY_CLI, '--report', join(roDir, 'report.json'), unsignedFx.tarPath, unsignedFx.sumsPath, COMMIT, unsignedFx.manifestPath,
    ], { encoding: 'utf8', env: childEnv });
    const roFiles = readdirSync(roDir);

    const ulimitDir = join(stressRoot, 'ulimit-out');
    mkdirSync(ulimitDir);
    const ulimitRes = spawnSync('bash', [
      '-c',
      `ulimit -f 1 && exec "${process.execPath}" "${VERIFY_CLI}" --report "${join(ulimitDir, 'report.json')}" "${unsignedFx.tarPath}" "${unsignedFx.sumsPath}" "${COMMIT}" "${unsignedFx.manifestPath}"`,
    ], { encoding: 'utf8', env: childEnv });
    const ulimitClean = !existsSync(join(ulimitDir, 'report.json')) && readdirSync(ulimitDir).filter((f) => f.startsWith('.gp-report-')).length === 0;

    // 5. Permission failures (chmod 000 on each input & trust root)
    const permCases = [];
    for (const [label, path] of [
      ['tarball', permFx.tarPath],
      ['SHA256SUMS', permFx.sumsPath],
      ['release-manifest.json', permFx.manifestPath],
      ['sbom.cdx.json', join(permFx.artDir, 'sbom.cdx.json')],
      ['allowed_signers', permFx.signersPath],
    ]) {
      chmodSync(path, 0o000);
      restorePerm.push([path, 0o644]);
      const r = spawnSync(process.execPath, [
        VERIFY_CLI, '--allowed-signers', permFx.signersPath, '--signature', permFx.sigPath,
        permFx.tarPath, permFx.sumsPath, COMMIT, permFx.manifestPath,
      ], { encoding: 'utf8', env: childEnv });
      chmodSync(path, 0o644);
      permCases.push({ target: label, rejected: r.status !== 0 });
    }

    // 6. Missing tools
    const emptyBin = join(stressRoot, 'empty-bin');
    mkdirSync(emptyBin);
    const missBoth = spawnSync('/bin/bash', [VERIFY_SH, unsignedFx.tarPath, unsignedFx.sumsPath, COMMIT, unsignedFx.manifestPath], {
      encoding: 'utf8',
      env: { PATH: emptyBin, NODE_DISABLE_COMPILE_CACHE: '1' },
    });
    const noSshBin = join(stressRoot, 'no-ssh-bin');
    mkdirSync(noSshBin);
    for (const tool of ['node', 'bash', 'dirname', 'command', 'git']) {
      const p = spawnSync('bash', ['-c', `command -v ${tool}`], { encoding: 'utf8' }).stdout.trim();
      if (p) { writeFileSync(join(noSshBin, tool), `#!/bin/sh\nexec "${p}" "$@"\n`); chmodSync(join(noSshBin, tool), 0o755); }
    }
    const missSsh = spawnSync(process.execPath, [
      VERIFY_CLI, '--allowed-signers', validFx.signersPath, '--signature', validFx.sigPath, '--require-authenticity',
      validFx.tarPath, validFx.sumsPath, COMMIT, validFx.manifestPath,
    ], { encoding: 'utf8', env: { PATH: noSshBin, TMPDIR: childTmp, NODE_DISABLE_COMPILE_CACHE: '1' } });
    const missTag = spawnSync(VERIFY_TAG, ['v1.2.3', COMMIT], { encoding: 'utf8', env: { PATH: emptyBin } });

    // 7. Unwritable and hostile metacharacter TMPDIR
    const unwriteTmp = join(stressRoot, 'unwrite-tmp');
    mkdirSync(unwriteTmp, { mode: 0o555 });
    restorePerm.push([unwriteTmp, 0o755]);
    const rUnwriteTmp = spawnSync(process.execPath, [
      VERIFY_CLI, '--allowed-signers', validFx.signersPath, '--signature', validFx.sigPath,
      validFx.tarPath, validFx.sumsPath, COMMIT, validFx.manifestPath,
    ], { encoding: 'utf8', env: { TMPDIR: unwriteTmp, NODE_DISABLE_COMPILE_CACHE: '1' } });

    const marker = join(stressRoot, 'hostile-marker');
    const hostileTmp = join(stressRoot, `t' $(touch hostile-marker) "ok`);
    mkdirSync(hostileTmp, { mode: 0o700 });
    const rHostileTmp = spawnSync(process.execPath, [
      VERIFY_CLI, '--allowed-signers', validFx.signersPath, '--signature', validFx.sigPath, '--require-authenticity',
      validFx.tarPath, validFx.sumsPath, COMMIT, validFx.manifestPath,
    ], { cwd: stressRoot, encoding: 'utf8', env: { ...process.env, TMPDIR: hostileTmp, NODE_DISABLE_COMPILE_CACHE: '1' } });

    // 8. Sustained bounded soak (--soak-seconds) at concurrency 4
    const soakStats = {
      soakSeconds,
      concurrency: 4,
      samples: [],
      totalOperations: 0,
      totalErrors: 0,
    };
    if (soakSeconds > 0) {
      const sliceSec = Math.min(30, soakSeconds);
      const tSoakStart = Date.now();
      while (true) {
        const elapsed = (Date.now() - tSoakStart) / 1000;
        const remaining = soakSeconds - elapsed;
        if (remaining <= 0) break;
        const runSec = Math.min(sliceSec, remaining);
        const outs = await runWorkerPool(4, {
          mode: 'soak',
          optsValid: optsValidUnsigned,
          optsBad,
          durationMs: Math.max(100, Math.round(runSec * 1000)),
        });
        const passed = outs.reduce((a, b) => a + b.passed, 0);
        const errors = outs.reduce((a, b) => a + b.errors, 0);
        soakStats.totalOperations += passed + errors;
        soakStats.totalErrors += errors;
        soakStats.samples.push({
          elapsedSeconds: Number(((Date.now() - tSoakStart) / 1000).toFixed(1)),
          opsInWindow: passed + errors,
          errors,
          ...memMb(),
          fds: fdCount(),
          leakedTempEntries: readdirSync(childTmp).length,
        });
      }
    }

    const leftoverTempEntries = readdirSync(childTmp);

    const allOk =
      repeated1000.failures === 0 &&
      concurrencyResults.every((c) => c.errors === 0) &&
      invSummary.largeInventoryResult.passed === true &&
      invSummary.over20000MembersRejected === true &&
      largeArchiveValid.passed === true &&
      bombResult.rejected === true &&
      (intSigint.code !== 0 || intSigint.sig !== null) &&
      (intSigterm.code !== 0 || intSigterm.sig !== null) &&
      roReport.status !== 0 && roFiles.length === 0 &&
      ulimitRes.status !== 0 && ulimitClean &&
      permCases.every((p) => p.rejected) &&
      missBoth.status !== 0 &&
      missSsh.status !== 0 &&
      missTag.status !== 0 &&
      rUnwriteTmp.status !== 0 &&
      rHostileTmp.status === 0 && !existsSync(marker) &&
      soakStats.totalErrors === 0 &&
      leftoverTempEntries.length === 0;

    const report = {
      milestone: 'M4',
      seed,
      environment: { os: `${process.platform}-${process.arch}`, node: process.version, offline: true },
      soakNote: soakSeconds < 3600
        ? `Bounded ${soakSeconds}s sustained soak executed in this run; pass --soak-seconds 3600 for unattended 1-hour execution.`
        : 'Full 3600s (1-hour) sustained soak executed.',
      passed: allOk,
      repeated1000,
      concurrency: concurrencyResults,
      largeInventory: {
        valid5000Files2000Deps: invSummary.largeInventoryResult,
        over20000MembersRejected: invSummary.over20000MembersRejected,
      },
      largeArchive: {
        valid32MiB: largeArchiveValid,
        bomb300MiB: bombResult,
      },
      faultInjection: {
        interruptedSigint: intSigint,
        interruptedSigterm: intSigterm,
        readOnlyReportDirRejected: roReport.status !== 0 && roFiles.length === 0,
        diskExhaustionUlimitClean: ulimitRes.status !== 0 && ulimitClean,
        permissionFailures: permCases,
        missingAllToolsExitNonzero: missBoth.status !== 0,
        missingSshKeygenExitNonzero: missSsh.status !== 0,
        missingToolsTagExitNonzero: missTag.status !== 0,
        unwritableTmpdirRejected: rUnwriteTmp.status !== 0,
        hostileMetacharTmpdirSafe: rHostileTmp.status === 0 && !existsSync(marker),
        leftoverTempEntriesCount: leftoverTempEntries.length,
      },
      sustainedSoak: soakStats,
    };

    if (outPath) {
      mkdirSync(dirname(resolve(outPath)), { recursive: true });
      writeSanitizedReportAtomic(outPath, report);
    }

    console.log(JSON.stringify(report, null, 2));
    if (!allOk) process.exit(1);
  } finally {
    if (prevTmp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = prevTmp;
    cleanupAll();
  }
}

main();
