// Builds dist/railgun-runtime: one worker file, the host page, the circuit files, a manifest and the licence list.
// The SDK source is not changed. Node built-ins map to browser packages or to an empty module, the quick-sync modules and
// GraphQL clients of the SDK map to a stub that throws, and both SDK wasm files are embedded.
//
//   node build.mjs [--out <dir>]
//
// The output holds GPL-3.0 and LGPL-3.0 code and circuit files without a known licence. It is for local use and CI
// only. Never publish it.
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, normalize } from 'node:path';
import { parseArgs } from 'node:util';
import * as esbuild from 'esbuild';
import { CACHE } from './fetch-artifacts.mjs';
import { FORMAT, serializeManifest } from './src/manifest.mjs';
import { ARTIFACTS, RUNTIME_VERSION, SDK_PACKAGES } from './src/pins.mjs';
import { isMain } from '../../scripts/lib/is-main.mjs';

export const ROOT = import.meta.dirname;
export const DIST = join(ROOT, 'dist', 'railgun-runtime');
const MODULES = join(ROOT, 'node_modules');
const SRC = join(ROOT, 'src');
const require = createRequire(join(ROOT, 'package.json'));
const sha256 = (b, enc = 'hex') => createHash('sha256').update(b).digest(enc);

const empty = join(SRC, 'empty.cjs');
const graphql = join(SRC, 'graphql-stub.cjs');
const BUILTINS = Object.freeze({
  crypto: require.resolve('crypto-browserify'), stream: require.resolve('stream-browserify'), path: require.resolve('path-browserify'),
  fs: empty, http: empty, https: empty, zlib: empty, url: empty, os: empty,
});
/** Loads the ESM loader of a wasm-pack package with the wasm bytes from the bundle instead of a second request. */
const wasmModule = (name, loader, wasm, names, argument) => `
import init, { ${names.join(', ')} } from ${JSON.stringify(join(MODULES, name, loader))};
import bytes from ${JSON.stringify(join(MODULES, name, wasm))};
export { ${names.join(', ')} };
export default () => init(${argument});
`;
const WASM = Object.freeze({
  '@railgun-community/poseidon-hash-wasm': ['index.mjs', 'pkg-esm/poseidon_hash_wasm_bg.wasm', ['poseidon', 'poseidonHex', 'initSync'], '{ module_or_path: bytes }'],
  '@railgun-community/curve25519-scalarmult-wasm': ['pkg-esm/curve25519_scalarmult_wasm.js', 'pkg-esm/curve25519_scalarmult_wasm_bg.wasm', ['scalarMultiply', 'initSync'], 'bytes'],
});

const resolver = {
  name: 'railgun-runtime',
  setup(b) {
    b.onResolve({ filter: new RegExp(`^(node:)?(${Object.keys(BUILTINS).join('|')})$`) }, (a) => ({ path: BUILTINS[a.path.replace('node:', '')] }));
    b.onResolve({ filter: /^@railgun-community\/(poseidon-hash-wasm|curve25519-scalarmult-wasm)$/ }, (a) => ({ path: a.path, namespace: 'virtual' }));
    b.onLoad({ filter: /.*/, namespace: 'virtual' }, (a) => ({ contents: wasmModule(a.path, ...WASM[a.path]), resolveDir: ROOT, loader: 'js' }));
    // The package exports only its index. This one function is not in it.
    b.onResolve({ filter: /^#engine-keys$/ }, () => ({ path: join(MODULES, '@railgun-community/engine/dist/utils/keys-utils.js') }));
    // A fallback for engines without Function.prototype.bind. It makes code from text, and it is never used.
    b.onResolve({ filter: /^\.\/implementation$/ }, (a) => (/node_modules\/function-bind$/.test(a.resolveDir) ? { path: empty } : undefined));
    b.onResolve({ filter: /^@graphql-mesh\/runtime$/ }, () => ({ path: graphql }));
    b.onResolve({ filter: /^\.\.\/quick-sync\/quick-sync-events$/ }, (a) => (/wallet\/dist\/services\/railgun\/core$/.test(a.resolveDir) ? { path: graphql } : undefined));
    b.onResolve({ filter: /^\.\/graphql$/ }, (a) => (/wallet\/dist\/services\/railgun\/railgun-txids$/.test(a.resolveDir) ? { path: graphql } : undefined));
  },
};

const bundle = (entry, more = {}) => esbuild.build({
  entryPoints: [join(SRC, entry)], bundle: true, write: false, platform: 'browser', format: 'esm', target: 'es2022', minify: true, sourcemap: false,
  legalComments: 'none', charset: 'ascii', logLevel: 'silent', metafile: true, absWorkingDir: ROOT, ...more,
});

/** Every input must come from src or from the node_modules of this directory. `(disabled):` marks a module left out. */
export function checkInputs(inputs) {
  for (const i of inputs) if (!i.startsWith('virtual:') && !/^(?:src|node_modules)\//.test(normalize(i.replace(/^\(disabled\):/, '')))) throw new Error(`bundle input outside this project: ${i}`);
}
/** `eval(a,b){` is a method that has this name (ffjavascript, polynomials). It is no call, so it is allowed. */
const FORBIDDEN = Object.freeze([/(?<![\w$.])import\s*\(/, /(?<![\w$.])eval\s*\((?![\w$,\s]*\)\s*\{)/, /(?:globalThis|window|self|global)\s*\.\s*(?:eval|Function)\b/, /(?<![\w$.])Function\s*\(/,
  /squids\.live|railgun\.org|thegraph\.com/, /sourceMappingURL/]);
/** Refuses code that loads or makes code at run time, the address of an indexer, and source maps. */
export function checkBundle(text) {
  for (const re of FORBIDDEN) if (re.test(text)) throw new Error(`the bundle holds forbidden text: ${re.source}`);
}

const LICENCE_FILE = /^(?:LICEN[CS]E|COPYING|NOTICE)(?:[.-].*)?$/i;
/** A file that already holds other packages. esbuild sees one file, so the dependencies are read from package.json. */
const PREBUILT = /^(.*node_modules\/(?:snarkjs|ffjavascript))\/build\//;
/** Adds what `dir` depends on, as Node would find it, and what that depends on. */
function addDependencies(dir, dirs) {
  const { dependencies = {} } = JSON.parse(readFileSync(join(ROOT, dir, 'package.json'), 'utf8'));
  for (const name of Object.keys(dependencies)) {
    let at = dir;
    while (!existsSync(join(ROOT, at, 'node_modules', name))) {
      if (at === '.') throw new Error(`${name}, a dependency of ${dir}, is not installed`);
      at = at.includes('/node_modules/') ? at.slice(0, at.lastIndexOf('/node_modules/')) : '.';
    }
    const found = normalize(join(at, 'node_modules', name));
    if (dirs.has(found)) continue;
    dirs.add(found);
    addDependencies(found, dirs);
  }
}

/**
 * One entry for each bundled package, from the files that are really in the output. For the two prebuilt files it lists
 * all their dependencies, so it can name a few packages that are not inside.
 */
function licences(inputs) {
  const dirs = new Set();
  for (const i of inputs) {
    if (i.startsWith('(disabled):')) continue;
    const m = /^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\//.exec(i);
    if (m !== null) dirs.add(m[1]);
  }
  for (const dir of [...new Set(inputs.map((i) => PREBUILT.exec(i)?.[1]).filter(Boolean))]) addDependencies(dir, dirs);
  for (const name of Object.keys(WASM)) dirs.add(`node_modules/${name}`);
  const rows = new Map();
  for (const dir of dirs) {
    const pkg = JSON.parse(readFileSync(join(ROOT, dir, 'package.json'), 'utf8'));
    const declared = typeof pkg.license === 'string' ? pkg.license : pkg.license?.type ?? pkg.licenses?.map((l) => l.type ?? l).join(' OR ') ?? 'no licence declared';
    const texts = readdirSync(join(ROOT, dir)).filter((f) => LICENCE_FILE.test(f)).sort().map((f) => readFileSync(join(ROOT, dir, f), 'utf8').replaceAll('\r\n', '\n').trim());
    rows.set(`${pkg.name}@${pkg.version} (${declared})`, texts);
  }
  const shapes = Object.keys(ARTIFACTS).join(', ');
  return [
    'Third-party code in this RAILGUN runtime build',
    '',
    'This build holds code under GPL-3.0 (snarkjs, ffjavascript, wasmcurves and others) and LGPL-3.0 together with GhostPay code that is UNLICENSED.',
    `The files artifacts/<shape>/* (${shapes}) are RAILGUN circuit files. No licence statement was found for them.`,
    'Use this build on your own computer and in CI only. Never publish, upload or host it.',
    '',
    ...[...rows.keys()].sort().flatMap((k) => [`== ${k}`, '', ...(rows.get(k).length === 0 ? ['No licence text was found in the package.'] : rows.get(k)), '']),
  ].join('\n');
}

/** @param {{out?: string, cache?: string}} [o] */
export async function build({ out = DIST, cache = CACHE } = {}) {
  const circuits = Object.entries(ARTIFACTS).flatMap(([shape, a]) => [['wasm', a.wasm], ['zkey', a.zkey], ['vkey.json', a.vkey]].map(([name, digest]) => ({ path: join(shape, name), digest })));
  for (const { path, digest } of circuits) {
    const file = join(cache, path);
    if (!existsSync(file) || sha256(readFileSync(file)) !== digest) throw new Error(`circuit file ${path} is missing or changed: run npm run artifacts`);
  }
  const sdk = Object.fromEntries(Object.entries(SDK_PACKAGES).map(([k, name]) => [k, JSON.parse(readFileSync(join(MODULES, name, 'package.json'), 'utf8')).version]));
  const pins = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).dependencies;
  for (const [k, name] of Object.entries(SDK_PACKAGES)) if (pins[name] !== sdk[k]) throw new Error(`${name} ${sdk[k]} is installed, ${pins[name]} is pinned: run npm ci`);

  const worker = await bundle('worker.mjs', {
    define: { global: 'globalThis', 'import.meta.url': '"embedded:"' }, inject: [join(SRC, 'shims.mjs')], loader: { '.wasm': 'binary' }, plugins: [resolver],
  });
  const host = await bundle('host-entry.mjs');
  const inputs = Object.keys(worker.metafile.inputs);
  checkInputs([...inputs, ...Object.keys(host.metafile.inputs)]);
  const [workerJs, hostJs] = [worker, host].map((r) => {
    checkBundle(r.outputFiles[0].text);
    return Buffer.from(r.outputFiles[0].contents);
  });
  const html = Buffer.from(readFileSync(join(SRC, 'index.html'), 'utf8').replace('__HOST_INTEGRITY__', `sha256-${sha256(hostJs, 'base64')}`));
  const file = `worker.${sha256(workerJs)}.js`;
  const manifest = serializeManifest({
    format: FORMAT, protocol: 1, runtime: RUNTIME_VERSION, sdk, index: { sha256: sha256(html) }, host: { sha256: sha256(hostJs) }, worker: { file, sha256: sha256(workerJs) }, artifacts: ARTIFACTS,
  });

  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  for (const { path } of circuits) {
    mkdirSync(join(out, 'artifacts', path, '..'), { recursive: true });
    copyFileSync(join(cache, path), join(out, 'artifacts', path));
  }
  writeFileSync(join(out, 'LICENSES.txt'), licences(inputs));
  writeFileSync(join(out, 'index.html'), html);
  writeFileSync(join(out, 'host.js'), hostJs);
  writeFileSync(join(out, file), workerJs);
  writeFileSync(join(out, 'manifest.json'), manifest);
  return { out, manifestSha256: sha256(manifest), workerSha256: sha256(workerJs), workerBytes: workerJs.length, modules: inputs.length };
}

if (isMain(import.meta.url)) {
  const { values } = parseArgs({ options: { out: { type: 'string' } } });
  const r = await build(values.out === undefined ? {} : { out: values.out });
  console.log(`${r.out}\nmanifest sha256 ${r.manifestSha256}\nworker sha256   ${r.workerSha256} (${r.workerBytes} bytes, ${r.modules} modules)`);
}
