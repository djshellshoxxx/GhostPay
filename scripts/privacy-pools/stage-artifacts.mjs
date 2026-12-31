#!/usr/bin/env node
// Puts the six Privacy Pools V1 circuit files into a local build output. They are never committed or published.
//
// Usage: node scripts/privacy-pools/stage-artifacts.mjs <outDir> [--from <upstream checkout>]
//   Without --from the files are downloaded from raw.githubusercontent.com at the pinned upstream commit.
//   Behind a proxy, set NODE_USE_ENV_PROXY=1 so Node's fetch uses HTTPS_PROXY.
//   Writes <outDir>/pp-artifacts/ (the six files and NOTICES.txt) only after every SHA-256 matches the pin in
//   packages/external-pools/src/manifest-data.ts.
//
// Exit codes: 0 staged; 1 a file was missing, unreachable or did not match; 2 usage.
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

import { ARTIFACT_NAMES, readArtifactPins } from './manifest-pins.mjs';
import { artifactNotices } from './notices.mjs';
import { PINS } from './sepolia-pins.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const USAGE = 'usage: stage-artifacts.mjs <outDir> [--from <upstream checkout>]';

export const UPSTREAM_COMMIT = PINS.upstream.commit;

// The .wasm come from the circuit build, the keys from the trusted setup. build/<circuit>/groth16_pkey.zkey is a
// different development key that the deployed verifiers reject.
export const UPSTREAM_PATHS = Object.freeze(
  Object.fromEntries(
    ARTIFACT_NAMES.map((name) => {
      const [circuit, extension] = name.split('.');
      return [
        name,
        extension === 'wasm'
          ? `packages/circuits/build/${circuit}/${circuit}_js/${name}`
          : `packages/circuits/trusted-setup/final-keys/${name}`,
      ];
    }),
  ),
);

/** The path with symlinks resolved, including for a directory that does not exist yet. */
function canonical(path) {
  let head = resolve(path);
  const tail = [];
  while (!existsSync(head)) {
    tail.unshift(basename(head));
    head = dirname(head);
  }
  return join(realpathSync(head), ...tail);
}

/** The normal web build copies `public` and publishes `dist`, so neither may receive these files. */
function refusePublishedOutput(outDir, repoRoot) {
  const target = canonical(outDir);
  for (const published of ['public', 'dist']) {
    const forbidden = canonical(join(repoRoot, 'apps', 'web', published));
    if (target === forbidden || target.startsWith(`${forbidden}${sep}`)) {
      throw new Error(
        `${outDir} is published by the web build (apps/web/${published}); choose a local-only directory`,
      );
    }
  }
}

async function download(name, fetchImpl) {
  const url = `https://raw.githubusercontent.com/${PINS.upstream.repo}/${UPSTREAM_COMMIT}/${UPSTREAM_PATHS[name]}`;
  const response = await fetchImpl(url, { redirect: 'error', signal: AbortSignal.timeout(300_000) });
  if (!response.ok) throw new Error(`${name}: download failed with HTTP ${response.status}`);
  return Buffer.from(await response.arrayBuffer());
}

/** Swaps a finished directory into place, so readers never see a partial or mixed set. */
function replaceDirectory(staging, target) {
  const previous = `${staging}.previous`;
  if (existsSync(target)) renameSync(target, previous);
  renameSync(staging, target);
  rmSync(previous, { recursive: true, force: true });
}

export async function stageArtifacts({
  outDir,
  from,
  pins = readArtifactPins(),
  fetchImpl = fetch,
  repoRoot = ROOT,
}) {
  refusePublishedOutput(outDir, repoRoot);
  const files = [];
  // One at a time: the proving key is large and a failure should stop the run.
  for (const name of ARTIFACT_NAMES) {
    const bytes = from ? readFileSync(join(from, UPSTREAM_PATHS[name])) : await download(name, fetchImpl);
    const digest = createHash('sha256').update(bytes).digest('hex');
    if (digest !== pins[name])
      throw new Error(`${name}: SHA-256 ${digest} does not match the pinned ${pins[name]}`);
    files.push({ name, bytes });
  }

  mkdirSync(outDir, { recursive: true });
  const staging = mkdtempSync(join(outDir, '.pp-artifacts-'));
  const dir = join(outDir, 'pp-artifacts');
  try {
    for (const { name, bytes } of files) writeFileSync(join(staging, name), bytes);
    writeFileSync(join(staging, 'NOTICES.txt'), artifactNotices(pins));
    chmodSync(staging, 0o755);
    replaceDirectory(staging, dir);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
  return { dir, files: files.map(({ name }) => name) };
}

export async function main(argv, { log = console.error, pins } = {}) {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      strict: true,
      allowPositionals: true,
      options: { from: { type: 'string' } },
    });
    if (parsed.positionals.length !== 1) throw new Error('give exactly one output directory');
  } catch (error) {
    log(`${error.message}\n${USAGE}`);
    return 2;
  }
  try {
    const { dir, files } = await stageArtifacts({
      outDir: parsed.positionals[0],
      from: parsed.values.from,
      pins,
    });
    log(`staged ${files.length} verified files in ${dir}`);
    return 0;
  } catch (error) {
    log(`not staged: ${error.message}${error.cause?.code ? ` (${error.cause.code})` : ''}`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = await main(process.argv.slice(2));
}
