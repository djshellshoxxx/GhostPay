#!/usr/bin/env node
// Bundle the AUTHENTIC upstream RAILGUN SDK (wallet 11.3.5, engine 9.9.1, shared-models 8.2.3, snarkjs 0.7.6, ethers
// 6.14.3, all resolved from the harness ../node_modules exactly as installed by ../package-lock.json) for the browser
// with esbuild (exact pin in ./package.json). No SDK source is modified; only Node built-ins are mapped to the browser
// polyfills the wallet itself declares as dependencies, or to empty modules for code paths the flow never runs.
//
//   node src/build.mjs            -> dist/ + dist/build-report.json
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { brotliCompressSync, constants as zc, gzipSync } from 'node:zlib';
import * as esbuild from 'esbuild';
import { isMain } from '../../../../scripts/lib/is-main.mjs';

export const BROWSER_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const HARNESS_ROOT = resolve(BROWSER_ROOT, '..');
export const DIST = join(BROWSER_ROOT, 'dist');
const harnessRequire = createRequire(join(HARNESS_ROOT, 'package.json'));
const browserRequire = createRequire(join(BROWSER_ROOT, 'package.json'));
/** Package directory as installed (top level of the given node_modules; no hoisting assumptions beyond npm's). */
const pkgDir = (req, name) => {
  const base = req === harnessRequire ? HARNESS_ROOT : BROWSER_ROOT;
  const dir = join(base, 'node_modules', name);
  if (!existsSync(join(dir, 'package.json'))) throw new Error(`${name} not installed under ${base}/node_modules`);
  return dir;
};
const version = (req, name) => JSON.parse(readFileSync(join(pkgDir(req, name), 'package.json'), 'utf8')).version;

/** Node built-in -> browser module. Each entry is recorded in the build report. */
function builtinMap() {
  const h = (name) => pkgDir(harnessRequire, name);
  const empty = join(BROWSER_ROOT, 'src', 'empty-module.mjs');
  return {
    crypto: { path: harnessRequire.resolve('crypto-browserify'), why: 'crypto-browserify 3.12.0, declared dependency of @railgun-community/wallet (createHash for artifact SHA-256 checks, pbkdf2 helper)' },
    stream: { path: harnessRequire.resolve('stream-browserify'), why: 'stream-browserify 3.0.0, declared dependency of @railgun-community/wallet (cipher-base)' },
    path: { path: harnessRequire.resolve('path-browserify'), why: 'path-browserify (transitive)' },
    fs: { path: empty, why: 'empty: only the wasm-pack nodejs (pkg-cjs) loaders read files; the browser uses pkg-esm (see aliases)' },
    http: { path: empty, why: 'empty: micro-ftch via @ethereumjs/util provider.js fetchFromProvider, not called in this flow' },
    https: { path: empty, why: 'empty: micro-ftch (as http)' },
    zlib: { path: empty, why: 'empty: micro-ftch (as http)' },
    url: { path: empty, why: 'empty: micro-ftch (as http)' },
    os: { path: empty, why: 'empty: ffjavascript Node branch only (process.browser === true in the browser)' },
    _version: { h },
  };
}

/** Package aliases: point require() of the wasm-pack packages to their own browser builds (their `module` field). */
function packageAliases() {
  return {
    '@railgun-community/poseidon-hash-wasm': join(pkgDir(harnessRequire, '@railgun-community/poseidon-hash-wasm'), 'index.mjs'),
    '@railgun-community/curve25519-scalarmult-wasm': join(pkgDir(harnessRequire, '@railgun-community/curve25519-scalarmult-wasm'), 'pkg-esm', 'curve25519_scalarmult_wasm.js'),
  };
}

function resolvePlugin(map, aliases) {
  return {
    name: 'ghostpay-browser-resolve',
    setup(build) {
      const names = Object.keys(map).filter((k) => !k.startsWith('_'));
      const re = new RegExp(`^(node:)?(${names.join('|')})(/.*)?$`);
      build.onResolve({ filter: re }, (args) => {
        const m = re.exec(args.path);
        if (m[3]) return undefined; // subpaths such as "path/posix" are not used
        return { path: map[m[2]].path };
      });
      const aliasRe = new RegExp(`^(${Object.keys(aliases).map((a) => a.replace(/[/@-]/g, (c) => `\\${c}`)).join('|')})$`);
      build.onResolve({ filter: aliasRe }, (args) => ({ path: aliases[args.path] }));
    },
  };
}

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');
const sizes = (buf) => ({
  rawBytes: buf.length,
  gzipBytes: gzipSync(buf, { level: 9 }).length,
  brotliBytes: brotliCompressSync(buf, { params: { [zc.BROTLI_PARAM_QUALITY]: 11 } }).length,
  sha256: sha256(buf),
});

export async function build({ minify = true } = {}) {
  rmSync(DIST, { recursive: true, force: true });
  mkdirSync(DIST, { recursive: true });
  const map = builtinMap();
  const aliases = packageAliases();
  const common = {
    bundle: true,
    platform: 'browser',
    target: 'es2022',
    minify,
    sourcemap: false,
    legalComments: 'none',
    define: { global: 'globalThis' },
    inject: [join(BROWSER_ROOT, 'src', 'shims.mjs')],
    plugins: [resolvePlugin(map, aliases)],
    logLevel: 'silent',
    metafile: true,
    absWorkingDir: BROWSER_ROOT,
  };
  const started = performance.now();
  const results = {};
  // ESM so wasm-pack --target web loaders keep `new URL('<name>_bg.wasm', import.meta.url)`.
  results.sdk = await esbuild.build({ ...common, entryPoints: [join(BROWSER_ROOT, 'src', 'entry.mjs')], format: 'esm', outfile: join(DIST, 'rg-sdk.js') });
  results.worker = await esbuild.build({ ...common, entryPoints: [join(BROWSER_ROOT, 'src', 'prove-worker.mjs')], format: 'esm', outfile: join(DIST, 'rg-prove-worker.js') });
  // Classic script, no SDK, no WebAssembly: runs before the SDK so the probe works even when the SDK cannot load.
  results.probe = await esbuild.build({
    ...common, inject: [], plugins: [], entryPoints: [join(BROWSER_ROOT, 'src', 'runtime-probe.mjs')], format: 'iife', outfile: join(DIST, 'runtime-probe.js'),
  });
  const buildMs = Math.round(performance.now() - started);
  // Provenance guard: every bundled input must come from the harness (../node_modules, this directory) or, for the
  // runtime probe only, from packages/settlement-provider/src. A module resolved from any other node_modules (for
  // example a workspace install at the repository root) fails the build.
  const repoProvider = resolve(HARNESS_ROOT, '..', '..', 'packages', 'settlement-provider', 'src');
  for (const [name, r] of Object.entries(results)) {
    for (const input of Object.keys(r.metafile.inputs)) {
      const abs = resolve(BROWSER_ROOT, input);
      const ok = abs.startsWith(HARNESS_ROOT + '/') || (name === 'probe' && abs.startsWith(repoProvider + '/'));
      if (!ok) throw new Error(`bundle input outside the harness: ${abs}`);
    }
  }
  // wasm-pack browser binaries next to the bundle (fetched by the loaders above).
  const wasmFiles = [
    join(pkgDir(harnessRequire, '@railgun-community/poseidon-hash-wasm'), 'pkg-esm', 'poseidon_hash_wasm_bg.wasm'),
    join(pkgDir(harnessRequire, '@railgun-community/curve25519-scalarmult-wasm'), 'pkg-esm', 'curve25519_scalarmult_wasm_bg.wasm'),
  ];
  for (const f of wasmFiles) copyFileSync(f, join(DIST, f.split('/').pop()));
  copyFileSync(join(BROWSER_ROOT, 'src', 'index.html'), join(DIST, 'index.html'));
  copyFileSync(join(BROWSER_ROOT, 'src', 'page.mjs'), join(DIST, 'page.js'));

  const files = {};
  for (const name of ['rg-sdk.js', 'rg-prove-worker.js', 'runtime-probe.js', 'poseidon_hash_wasm_bg.wasm', 'curve25519_scalarmult_wasm_bg.wasm', 'page.js', 'index.html']) {
    files[name] = sizes(readFileSync(join(DIST, name)));
  }
  const inputsByPackage = {};
  for (const [input, info] of Object.entries(results.sdk.metafile.inputs)) {
    const m = /node_modules\/((?:@[^/]+\/)?[^/]+)/.exec(input.replace(/.*node_modules\//, (s) => s));
    const key = m ? input.slice(input.lastIndexOf('node_modules/') + 13).split('/').slice(0, input.includes('node_modules/@') ? 2 : 1).join('/') : relative(BROWSER_ROOT, input);
    inputsByPackage[key] = (inputsByPackage[key] ?? 0) + info.bytes;
  }
  const topInputs = Object.entries(inputsByPackage).sort((a, b) => b[1] - a[1]).slice(0, 25).map(([pkg, bytes]) => ({ pkg, inputBytes: bytes }));
  const report = {
    esbuild: esbuild.version,
    minify,
    format: { sdk: 'esm', worker: 'esm (module worker)', probe: 'iife' },
    buildMs,
    files,
    sdkBundleTotal: ['rg-sdk.js', 'poseidon_hash_wasm_bg.wasm', 'curve25519_scalarmult_wasm_bg.wasm'].reduce((a, n) => ({
      rawBytes: a.rawBytes + files[n].rawBytes, gzipBytes: a.gzipBytes + files[n].gzipBytes, brotliBytes: a.brotliBytes + files[n].brotliBytes,
    }), { rawBytes: 0, gzipBytes: 0, brotliBytes: 0 }),
    sdkInputModules: Object.keys(results.sdk.metafile.inputs).length,
    topInputPackages: topInputs,
    warnings: [...new Set([...results.sdk.warnings, ...results.worker.warnings].map((w) => `${w.text} (${w.location?.file ?? '?'})`))],
    nodeBuiltins: Object.fromEntries(Object.entries(map).filter(([k]) => !k.startsWith('_')).map(([k, v]) => [k, v.why])),
    injectedGlobals: { Buffer: `buffer ${version(browserRequire, 'buffer')} (Buffer.from in wallet artifact-util)`, process: `process ${version(harnessRequire, 'process')} browser shim (process.browser === true for ffjavascript; process.versions.node undefined so the engine takes its browser paths)`, global: 'globalThis' },
    packageAliases: Object.fromEntries(Object.entries(aliases).map(([k, v]) => [k, relative(HARNESS_ROOT, v)])),
    packages: Object.fromEntries(['@railgun-community/wallet', '@railgun-community/engine', '@railgun-community/shared-models', 'snarkjs', 'ethers',
      '@railgun-community/poseidon-hash-wasm', '@railgun-community/curve25519-scalarmult-wasm', 'crypto-browserify', 'stream-browserify', 'buffer', 'events', 'assert', 'util', 'brotli'].map((n) => [n, version(harnessRequire, n)])),
    browserDevDependencies: { esbuild: version(browserRequire, 'esbuild'), 'level-js': version(browserRequire, 'level-js') },
    harnessLockfileSha256: sha256(readFileSync(join(HARNESS_ROOT, 'package-lock.json'))),
    browserLockfileSha256: sha256(readFileSync(join(BROWSER_ROOT, 'package-lock.json'))),
  };
  writeFileSync(join(DIST, 'build-report.json'), `${JSON.stringify(report, null, 2)}\n`);
  return report;
}

if (isMain(import.meta.url)) {
  build({ minify: !process.argv.includes('--no-minify') }).then((r) => {
    console.log(JSON.stringify({ buildMs: r.buildMs, files: r.files, sdkBundleTotal: r.sdkBundleTotal, warnings: r.warnings.length }, null, 2));
  }, (err) => {
    for (const e of err.errors ?? []) console.error(`${e.text} <= ${e.location?.file ?? '?'}`);
    if (!err.errors) console.error(err);
    process.exitCode = 1;
  });
}
