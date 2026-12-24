#!/usr/bin/env node
// Q-ART-3: build and inspect the existing browser SDK graph. Never open an SDK session or execute its output.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtemp, mkdir, readFile, rename, writeFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'vite';
import { ZAMA_SDK_PROVENANCE } from '../../dist/backends/zama-artifacts.js';
import { sha256, verifyOutput } from './verify.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const packageRoot = resolve(here, '../..');
const repositoryRoot = resolve(packageRoot, '../..');
const require = createRequire(import.meta.url);
const readJson = async (path) => JSON.parse(await readFile(path, 'utf8'));
const sourceName = (path) => relative(repositoryRoot, path).split('\\').join('/');
const digestFile = async (path) => ({ path: sourceName(path), size: (await stat(path)).size, sha256: sha256(await readFile(path)) });

async function sourceCatalog() {
  const sdkRoot = dirname(require.resolve('@zama-fhe/sdk/package.json'));
  const engineRoot = dirname(require.resolve('@fhevm/sdk/package.json'));
  const lockPath = join(repositoryRoot, 'package-lock.json');
  const lock = await readJson(lockPath);
  const packages = [];
  for (const name of ['@zama-fhe/sdk', '@fhevm/sdk', 'vite', 'rolldown']) {
    const path = require.resolve(`${name}/package.json`);
    const installed = await readJson(path);
    const locked = lock.packages[`node_modules/${name}`];
    assert.equal(installed.version, locked?.version, `${name} installed version differs from lockfile`);
    packages.push({ name, version: installed.version, lockIntegrity: locked.integrity, packageJson: await digestFile(path) });
  }
  assert.equal(packages[0].version, ZAMA_SDK_PROVENANCE.sdkVersion);
  assert.equal(packages[0].lockIntegrity, ZAMA_SDK_PROVENANCE.sdkLockIntegrity);
  assert.equal(packages[1].version, ZAMA_SDK_PROVENANCE.engineVersion);
  const tfhePath = join(engineRoot, '_esm/wasm/tfhe/loadTfheLib.js');
  const kmsPath = join(engineRoot, '_esm/wasm/tkms/loadKmsLib.js');
  // These loader modules only declare version tables/functions; no WASM, worker or provider is started.
  const tfhe = await import(pathToFileURL(tfhePath).href);
  const kms = await import(pathToFileURL(kmsPath).href);
  const catalog = [];
  for (const [family, versions, assetsForVersion] of [
    ['tfhe', tfhe.TFHE_VERSIONS, tfhe.tfheAssetsWithVersion],
    ['tkms', kms.KMS_VERSIONS, kms.kmsAssetsWithVersion],
  ]) {
    for (const version of versions) {
      const assets = assetsForVersion(version);
      for (const kind of ['wasm', 'worker']) {
        if (assets[kind] === undefined) continue;
        const source = await digestFile(join(engineRoot, '_esm/wasm', family, assets[kind].localRelativePath));
        assert.equal(source.sha256, assets[kind].sha256, `${family}/${version}/${kind} differs from the locked SDK's loader digest`);
        catalog.push({ id: `${family}/${version}/${kind}`, family, version, kind, size: source.size, sha256: source.sha256, source: source.path });
      }
    }
  }
  for (const [family, pin] of [['tfhe', ZAMA_SDK_PROVENANCE.tfheWasm], ['tkms', ZAMA_SDK_PROVENANCE.kmsWasm]]) {
    const item = catalog.find((candidate) => candidate.id === `${family}/${pin.version}/wasm`);
    assert.ok(item, `GhostPay pinned ${family} version is absent from the SDK catalog`);
    assert.equal(item.size, pin.size);
    assert.equal(item.sha256, pin.sha256);
  }
  return {
    packages, catalog,
    lockfile: await digestFile(lockPath),
    pinSource: await digestFile(join(packageRoot, 'src/backends/zama-artifacts.ts')),
    pinBuild: await digestFile(join(packageRoot, 'dist/backends/zama-artifacts.js')),
    loaders: await Promise.all([tfhePath, kmsPath].map(digestFile)),
    publishedWorker: await digestFile(join(sdkRoot, 'dist/esm/encrypt.worker.js')),
  };
}

async function moduleProvenance(moduleIds) {
  const modules = [];
  for (const id of [...new Set(moduleIds)].sort()) {
    if (id.includes('\0') || !id.startsWith(repositoryRoot + '/')) {
      modules.push({ virtual: id.replaceAll(repositoryRoot, '<repository>') });
    } else {
      modules.push(await digestFile(id));
    }
  }
  return { count: modules.length, sha256: sha256(JSON.stringify(modules)), modules };
}

async function buildFixture(directory) {
  const workers = [];
  const warnings = new Set();
  const result = await build({
    configFile: false, root: here, publicDir: false, base: './', logLevel: 'silent',
    build: {
      outDir: directory, emptyOutDir: true, minify: false, sourcemap: false, target: 'es2022', assetsInlineLimit: 0,
      lib: { entry: join(here, 'entry.mjs'), formats: ['es'], fileName: 'qualification' },
      rollupOptions: { onwarn(warning) { warnings.add(warning.message); }, output: { assetFileNames: 'assets/[name]-[hash][extname]' } },
    },
    worker: {
      format: 'es',
      plugins: () => [{
        name: 'p13-worker-build-provenance',
        generateBundle(_options, bundle) {
          for (const file of Object.values(bundle)) if (file.type === 'chunk') workers.push(file);
        },
      }],
    },
  });
  const outputs = (Array.isArray(result) ? result : [result]).flatMap((item) => item.output ?? []);
  const workerByName = new Map(workers.map((worker) => [worker.fileName, worker]));
  const files = [];
  const provenance = [];
  for (const file of outputs) {
    const bytes = file.type === 'chunk' ? Buffer.from(file.code) : Buffer.from(file.source);
    const chunk = file.type === 'chunk' ? file : workerByName.get(file.fileName);
    const modules = await moduleProvenance(chunk?.moduleIds ?? []);
    files.push({
      fileName: file.fileName, type: workerByName.has(file.fileName) ? 'worker' : file.type,
      size: bytes.length, sha256: sha256(bytes), imports: chunk?.imports ?? [], dynamicImports: chunk?.dynamicImports ?? [],
      sourceCount: modules.count, sourceInventorySha256: modules.sha256,
    });
    provenance.push({ fileName: file.fileName, facade: chunk?.facadeModuleId ? sourceName(chunk.facadeModuleId) : null, ...modules });
  }
  const entryFile = outputs.find((file) => file.type === 'chunk' && file.facadeModuleId === join(here, 'entry.mjs'))?.fileName;
  const workerEntries = workers.filter((worker) => worker.facadeModuleId?.endsWith('/@zama-fhe/sdk/dist/esm/encrypt.worker.js')).map((worker) => worker.fileName);
  assert.ok(entryFile, 'qualification entry was not emitted');
  return { files, entryFile, workerEntries, provenance, warnings: [...warnings].map((warning) => warning.replaceAll(repositoryRoot, '<repository>')) };
}

async function negativeChecks(input, verified) {
  const worker = input.workerEntries[0];
  const main = verified.checks.find((check) => check.group === 'main' && check.id.startsWith('tkms/')).files[0];
  const checks = [];
  for (const [role, fileName] of [['worker', worker], ['main-tkms', main]]) {
    const path = join(input.directory, fileName);
    const original = await readFile(path);
    for (const [mutation, expected] of [['missing', 'OUTPUT_MISSING'], ['tampered', 'OUTPUT_HASH_MISMATCH'], ['truncated', 'OUTPUT_SIZE_MISMATCH']]) {
      try {
        if (mutation === 'missing') {
          await rename(path, path + '.held');
        } else if (mutation === 'tampered') {
          const changed = Buffer.from(original); changed[0] ^= 1; await writeFile(path, changed);
        } else await writeFile(path, original.subarray(0, original.length - 1));
        let rejected;
        try { await verifyOutput(input); } catch (error) { rejected = error.code; }
        assert.equal(rejected, expected, `${role}/${mutation} did not fail at the expected artifact boundary`);
        checks.push({ role, mutation, status: 'refused', code: rejected });
      } finally {
        if (mutation === 'missing') {
          await rename(path + '.held', path);
        } else await writeFile(path, original);
      }
    }
    const selected = verified.checks.find((check) => check.group === (role === 'worker' ? 'worker' : 'main') && check.id.startsWith(role === 'worker' ? 'tfhe/' : 'tkms/') && check.id.endsWith('/wasm'));
    const payload = verified.embedded.find((item) => item.file === fileName && item.id === selected.id);
    const originalText = original.toString('utf8');
    const match = originalText.slice(payload.offset).match(/^(["'`])([A-Za-z0-9+/]{64,}={0,2})\1/);
    assert.ok(match, 'selected emitted payload must be a bounded literal');
    const removed = originalText.slice(0, payload.offset) + '""' + originalText.slice(payload.offset + match[0].length);
    try {
      await writeFile(path, removed);
      // Treat this as a newly generated bad bundle, so an output-manifest hash alone cannot satisfy the test.
      const files = input.files.map((file) => file.fileName === fileName ? { ...file, size: Buffer.byteLength(removed), sha256: sha256(removed) } : file);
      let rejected;
      try { await verifyOutput({ ...input, files }); } catch (error) { rejected = error.code; }
      assert.equal(rejected, 'REQUIRED_EMBEDDED_ARTIFACT_MISSING');
      checks.push({ role, mutation: 'required-payload-removed-with-recomputed-file-hash', status: 'refused', code: rejected });
    } finally { await writeFile(path, original); }
  }
  return checks;
}

const output = process.argv[2] === undefined ? await mkdtemp(join(tmpdir(), 'ghostpay-browser-artifacts-')) : resolve(process.argv[2]);
if (process.argv[2] !== undefined) await mkdir(output, { recursive: false });
const sources = await sourceCatalog();
const built = await buildFixture(join(output, 'dist'));
const tfheVersion = ZAMA_SDK_PROVENANCE.tfheWasm.version;
const kmsVersion = ZAMA_SDK_PROVENANCE.kmsWasm.version;
const required = { main: [`tfhe/${tfheVersion}/wasm`, `tfhe/${tfheVersion}/worker`, `tkms/${kmsVersion}/wasm`], worker: [`tfhe/${tfheVersion}/wasm`, `tfhe/${tfheVersion}/worker`] };
const input = { directory: join(output, 'dist'), ...built, catalog: sources.catalog, required };
const verified = await verifyOutput(input);
const negatives = await negativeChecks(input, verified);
await verifyOutput(input); // The qualification output is restored after every negative mutation.
const report = {
  schema: 'ghostpay.p13.browser-artifacts/v1', status: 'verified-offline-build',
  runtimeExecuted: false, liveSdkQualified: false, settlementEnabled: false,
  scope: 'Isolated SDK graph; emitted gzip/base64 WASM and embedded worker bytes. No SDK session, provider operation or application build.',
  limits: 'Static inventory proves payload presence/integrity in this build, not runtime module selection, worker execution, transport behavior, or a trusted release signature.',
  node: process.version, build: { target: 'es2022', format: 'es', minify: false, base: './' },
  qualificationSources: await Promise.all(['entry.mjs', 'run.mjs', 'verify.mjs', 'verify.test.mjs'].map((name) => digestFile(join(here, name)))), sources, required,
  files: built.files, workerEntries: built.workerEntries, warnings: built.warnings,
  verification: verified, negativeChecks: negatives,
};
await writeFile(join(output, 'build-provenance.json'), JSON.stringify(built.provenance, null, 2) + '\n');
await writeFile(join(output, 'report.json'), JSON.stringify(report, null, 2) + '\n');
console.log(JSON.stringify({ status: report.status, output, files: built.files.length, embeddedPayloads: verified.embedded.length, negativeChecks: negatives.length, runtimeExecuted: false }));
