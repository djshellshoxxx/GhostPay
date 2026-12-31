#!/usr/bin/env node
// Bytecode provenance of the Ethereum Sepolia RAILGUN V2 implementation (read-only).
//
//   NODE_USE_ENV_PROXY=1 node --disable-warning=UNDICI-EHPA src/provenance.mjs --out evidence/provenance-sepolia-<day>.json
//
// Builds RailgunSmartWallet from upstream commits with the upstream compiler settings (solc 0.8.17, optimizer 200
// runs, hardhat.config.ts of each commit) and compares its runtime bytecode with `eth_getCode` of the Sepolia
// implementation. Normalisation: library link placeholders are filled with the addresses read from the on-chain code
// at the build's linkReferences offsets; immutableReferences are masked on both sides; the CBOR metadata tail (whose
// hash covers source paths and compiler input, not code) is compared separately.
//
// Network: Sepolia JSON-RPC eth_chainId / eth_blockNumber / eth_getCode / eth_getStorageAt / eth_call only, plus the
// npm registry for OpenZeppelin tarballs whose sha512 must equal the commit's yarn.lock integrity. Nothing is ever
// sent to a public chain. Sources come from the read-only upstream fixture checkout via `git archive` (the checkout
// itself is not modified).
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { FIXTURES, FORGE_BIN, RG_SOURCE, UPSTREAM_OPTIMIZER_RUNS, UPSTREAM_SOLC } from './contracts.mjs';
import { repoState } from './repo-state.mjs';
import { isMain } from '../../../scripts/lib/is-main.mjs';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const SEPOLIA_RPC = 'https://ethereum-sepolia-rpc.publicnode.com';
export const SEPOLIA_PROXY = '0xecfcf3b4ec647c4ca6d49108b311b7a7c9543fea';
export const SEPOLIA_IMPLEMENTATION = '0x16dc2574cc30e4deecfb9ba22d95e5126a2fc0b3';
const EIP1967_IMPL_SLOT = '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc';
const POSEIDON_T3_1_2 = '0x115cc0f5e7d690413df64c6b9662e9cf2a3617f2743245519e19607a4417189a'; // circomlib vector
const MAX_BUILDS = 6;

/** Candidate upstream commits, newest logic change last. One per distinct RailgunSmartWallet/RailgunLogic state. */
export const CANDIDATES = [
  { commit: '4beb117f2dc1fd603364cddd5b642175cac9dffd', why: '2024-04-15 tree state, logic unchanged since 5076fe4 (2023-02-24); Sepolia deployment block 5784866 is ~2024-04; yarn.lock OZ 4.9.2' },
  { commit: '665a08e', why: '2025-06-05 optimisation pass revert (logic changes after 0d0eca7/ccda0ee)' },
  { commit: '7b2834d', why: '2025-07-01 "Event + unshield accuracy"' },
  { commit: '3921efd', why: '2026-03 "Add in Action event"' },
  { commit: '36bcf5e', why: 'harness pin RG_EXPECTED_COMMIT (2026-07/08)' },
];

const sha256 = (b) => createHash('sha256').update(b).digest('hex');
const git = (args, opts = {}) => execFileSync('git', ['-C', RG_SOURCE, ...args], { encoding: 'utf8', maxBuffer: 1 << 26, ...opts });

async function rpc(method, params = []) {
  const res = await fetch(SEPOLIA_RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  const j = await res.json();
  if (j.error) throw new Error(`${method}: ${j.error.message}`);
  return j.result;
}

/** yarn.lock entry for `name@^range` (version + integrity). */
function yarnLockEntry(lock, name) {
  const blocks = lock.split(/\n\n/);
  for (const b of blocks) {
    const header = b.split('\n')[0];
    if (!header.split(',').some((h) => h.trim().replace(/^"|"$/g, '').replace(/:$/, '').replace(/"$/, '').startsWith(`${name}@^`))) continue;
    const version = b.match(/\n\s+version "([^"]+)"/)?.[1];
    const integrity = b.match(/\n\s+integrity (sha512-[A-Za-z0-9+/=]+)/)?.[1];
    if (version && integrity) return { version, integrity };
  }
  throw new Error(`no yarn.lock entry for ${name}`);
}

/** OpenZeppelin package dir for `name@version`: the fixture copy for 4.9.6, else the npm tarball checked against yarn.lock. */
async function ozPackage(name, { version, integrity }, cacheDir) {
  const fixture = join(FIXTURES, 'dependencies', name.endsWith('-upgradeable') ? 'rg-oz-upgradeable' : 'rg-oz', 'package');
  if (existsSync(fixture) && JSON.parse(readFileSync(join(fixture, 'package.json'), 'utf8')).version === version) return { dir: fixture, source: 'fixture', version };
  const base = name.split('/')[1];
  const dir = join(cacheDir, `${base}-${version}`);
  const tgz = join(dir, 'pkg.tgz');
  mkdirSync(dir, { recursive: true });
  if (!existsSync(tgz)) {
    const url = `https://registry.npmjs.org/${name}/-/${base}-${version}.tgz`;
    const res = await fetch(url);
    if (!res.ok) throw new Error(`npm ${url}: ${res.status}`);
    writeFileSync(tgz, Buffer.from(await res.arrayBuffer()));
  }
  const got = `sha512-${createHash('sha512').update(readFileSync(tgz)).digest('base64')}`;
  if (got !== integrity) throw new Error(`${name}@${version} tarball sha512 ${got} != yarn.lock ${integrity}`);
  const out = join(dir, 'x');
  if (!existsSync(join(out, 'package', 'package.json'))) {
    mkdirSync(out, { recursive: true });
    execFileSync('tar', ['-xzf', tgz, '-C', out, '--no-same-owner']);
  }
  return { dir: join(out, 'package'), source: `registry.npmjs.org tarball, sha512 == yarn.lock`, version };
}

/** Hardhat solidity settings of a commit (must be 0.8.17 / optimizer 200 / no viaIR / no evmVersion). */
function hardhatSettings(commit) {
  const cfg = git(['show', `${commit}:hardhat.config.ts`]);
  const version = cfg.match(/version:\s*'([0-9.]+)'/)?.[1];
  const runs = Number(cfg.match(/runs:\s*(\d+)/)?.[1]);
  const viaIR = /^\s*viaIR:\s*true/m.test(cfg);
  const evm = cfg.match(/^\s*evmVersion:\s*'([a-z]+)'/m)?.[1] ?? null;
  return { version, runs, viaIR, evmVersion: evm };
}

function buildCommit(commit, oz, ozu, cacheDir) {
  const dir = join(cacheDir, `build-${commit.slice(0, 7)}`);
  rmSync(join(dir, 'src'), { recursive: true, force: true });
  mkdirSync(join(dir, 'src'), { recursive: true });
  const tar = execFileSync('git', ['-C', RG_SOURCE, 'archive', '--format=tar', commit, 'contracts'], { maxBuffer: 1 << 28 });
  execFileSync('tar', ['-xf', '-', '-C', join(dir, 'src'), '--no-same-owner'], { input: tar });
  writeFileSync(join(dir, 'foundry.toml'), [
    '[profile.default]', 'src = "src/contracts"', 'test = "no-tests"', 'script = "no-scripts"', 'out = "out"', 'libs = []',
    `solc = ${JSON.stringify(UPSTREAM_SOLC)}`, 'optimizer = true', `optimizer_runs = ${UPSTREAM_OPTIMIZER_RUNS}`,
    // solc 0.8.17's own default; hardhat.config.ts of every candidate leaves evmVersion unset.
    'evm_version = "london"',
    `remappings = ${JSON.stringify([`@openzeppelin/contracts/=${oz}/`, `@openzeppelin/contracts-upgradeable/=${ozu}/`])}`, '',
  ].join('\n'));
  const t0 = Date.now();
  execFileSync(FORGE_BIN, ['build', '--quiet', join(dir, 'src/contracts/logic/RailgunSmartWallet.sol')], { cwd: dir, stdio: ['ignore', 'ignore', 'pipe'] });
  const art = JSON.parse(readFileSync(join(dir, 'out', 'RailgunSmartWallet.sol', 'RailgunSmartWallet.json'), 'utf8'));
  return { art, buildMs: Date.now() - t0, sourceSha256: sha256(readFileSync(join(dir, 'src/contracts/logic/RailgunSmartWallet.sol'))) };
}

/** Split runtime hex (no 0x) into code and CBOR metadata tail (last two bytes = tail length). */
function splitCbor(hex) {
  const len = parseInt(hex.slice(-4), 16);
  const tailBytes = len + 2;
  if (!Number.isFinite(len) || tailBytes * 2 > hex.length) return { code: hex, tail: '' };
  return { code: hex.slice(0, hex.length - tailBytes * 2), tail: hex.slice(hex.length - tailBytes * 2) };
}

/** Byte-level comparison of the build against the on-chain runtime code. */
export function compareRuntime(buildHex, chainHex, deployed) {
  const b = buildHex.replace(/^0x/, '').toLowerCase();
  const c = chainHex.replace(/^0x/, '').toLowerCase();
  const links = {};
  let linked = b;
  for (const refs of Object.values(deployed.linkReferences ?? {})) {
    for (const [lib, spots] of Object.entries(refs)) {
      for (const s of spots) {
        const at = c.slice(s.start * 2, (s.start + s.length) * 2);
        links[lib] ??= new Set();
        links[lib].add(`0x${at}`);
        linked = linked.slice(0, s.start * 2) + at + linked.slice((s.start + s.length) * 2);
      }
    }
  }
  const immutables = Object.values(deployed.immutableReferences ?? {}).flat();
  const mask = (h) => {
    let out = h;
    for (const s of immutables) out = out.slice(0, s.start * 2) + '00'.repeat(s.length) + out.slice((s.start + s.length) * 2);
    return out;
  };
  const B = splitCbor(mask(linked));
  const C = splitCbor(mask(c));
  const sameLen = B.code.length === C.code.length;
  let diff = 0;
  let first = null;
  const n = Math.min(B.code.length, C.code.length) / 2;
  for (let i = 0; i < n; i++) {
    if (B.code.slice(i * 2, i * 2 + 2) !== C.code.slice(i * 2, i * 2 + 2)) {
      diff += 1;
      if (first === null) first = i;
    }
  }
  const codeEqual = sameLen && diff === 0;
  const exact = linked === c;
  const metadata = (t) => ({ bytes: t.length / 2, solcVersionTail: t.slice(-10, -4), ipfsMultihashSha256: t.match(/a264697066735822(1220[0-9a-f]{64})/)?.[1]?.slice(4) ?? null });
  return {
    verdict: exact ? 'EXACT MATCH' : codeEqual ? 'MATCH MODULO LINKS+METADATA' : 'MISMATCH',
    buildRuntimeBytes: b.length / 2,
    chainRuntimeBytes: c.length / 2,
    codeBytesExcludingMetadata: { build: B.code.length / 2, chain: C.code.length / 2 },
    differingCodeBytes: diff,
    firstDifferenceOffset: first,
    lengthDelta: (C.code.length - B.code.length) / 2,
    linkedLibraries: Object.fromEntries(Object.entries(links).map(([k, v]) => [k, [...v]])),
    immutableReferenceCount: immutables.length,
    metadata: { build: metadata(B.tail), chain: metadata(C.tail), equal: B.tail === C.tail },
  };
}

export async function runProvenance({ out, maxBuilds = MAX_BUILDS } = {}) {
  const t0 = performance.now();
  const cacheDir = join(ROOT, '.cache', 'provenance');
  mkdirSync(cacheDir, { recursive: true });
  const chainId = parseInt(await rpc('eth_chainId'), 16);
  if (chainId !== 11155111) throw new Error(`RPC is chain ${chainId}, expected Sepolia 11155111`);
  const block = await rpc('eth_blockNumber');
  const slot = await rpc('eth_getStorageAt', [SEPOLIA_PROXY, EIP1967_IMPL_SLOT, block]);
  const implFromProxy = `0x${slot.slice(-40)}`;
  const code = await rpc('eth_getCode', [SEPOLIA_IMPLEMENTATION, block]);
  const chainTail = splitCbor(code.slice(2)).tail;
  const ev = {
    schema: 1,
    kind: 'railgun-sepolia-implementation-provenance',
    generatedAt: new Date().toISOString(),
    base: repoState(),
    scope: 'Read-only: eth_chainId, eth_blockNumber, eth_getStorageAt, eth_getCode, eth_call on Ethereum Sepolia. No transaction was sent.',
    rpc: SEPOLIA_RPC,
    pinnedBlock: parseInt(block, 16),
    proxy: SEPOLIA_PROXY,
    implementation: SEPOLIA_IMPLEMENTATION,
    proxyImplementationSlotEqualsImplementation: implFromProxy.toLowerCase() === SEPOLIA_IMPLEMENTATION,
    chainRuntime: { bytes: code.length / 2 - 1, sha256: sha256(Buffer.from(code.slice(2), 'hex')), cborTail: chainTail, solcFromCbor: chainTail.match(/64736f6c6343([0-9a-f]{6})0033$/)?.[1]?.match(/../g)?.map((x) => parseInt(x, 16)).join('.') ?? null },
    upstreamRepository: 'https://github.com/Railgun-Privacy/contract',
    compiler: { solc: UPSTREAM_SOLC, optimizerRuns: UPSTREAM_OPTIMIZER_RUNS, evmVersion: 'london (solc 0.8.17 default; hardhat.config.ts sets none)', tool: execFileSync(FORGE_BIN, ['--version'], { encoding: 'utf8' }).split('\n')[0] },
    builds: [],
  };
  let builds = 0;
  for (const cand of CANDIDATES) {
    if (builds >= maxBuilds) break;
    const full = git(['rev-parse', cand.commit]).trim();
    const entry = { commit: full, date: git(['log', '-1', '--format=%cI', full]).trim(), why: cand.why };
    try {
      entry.hardhat = hardhatSettings(full);
      if (entry.hardhat.version !== UPSTREAM_SOLC || entry.hardhat.runs !== UPSTREAM_OPTIMIZER_RUNS || entry.hardhat.viaIR || entry.hardhat.evmVersion) throw new Error(`commit settings differ from 0.8.17/200: ${JSON.stringify(entry.hardhat)}`);
      const lock = git(['show', `${full}:yarn.lock`]);
      const ozE = yarnLockEntry(lock, '@openzeppelin/contracts');
      const ozuE = yarnLockEntry(lock, '@openzeppelin/contracts-upgradeable');
      const oz = await ozPackage('@openzeppelin/contracts', ozE, cacheDir);
      const ozu = await ozPackage('@openzeppelin/contracts-upgradeable', ozuE, cacheDir);
      entry.openzeppelin = { contracts: { version: oz.version, integrity: ozE.integrity, source: oz.source }, upgradeable: { version: ozu.version, integrity: ozuE.integrity, source: ozu.source } };
      const b = buildCommit(full, oz.dir, ozu.dir, cacheDir);
      builds += 1;
      entry.buildMs = b.buildMs;
      entry.railgunSmartWalletSolSha256 = b.sourceSha256;
      entry.compilerFromMetadata = b.art.metadata?.compiler?.version ?? null;
      entry.compare = compareRuntime(b.art.deployedBytecode.object, code, b.art.deployedBytecode);
    } catch (e) {
      entry.error = String(e?.message ?? e).slice(0, 400);
    }
    ev.builds.push(entry);
    // Keep building the remaining candidates (bounded by maxBuilds) as discrimination controls.
  }
  // Known-answer cross-check of the linked PoseidonT3 library on Sepolia (read-only eth_call).
  const t3 = ev.builds.map((b) => b.compare?.linkedLibraries?.PoseidonT3?.[0]).find(Boolean);
  if (t3) {
    const sel = '0x29a5f2f6'; // poseidon(uint256[2])
    const data = sel + 1n.toString(16).padStart(64, '0') + 2n.toString(16).padStart(64, '0');
    try {
      const r = await rpc('eth_call', [{ to: t3, data }, block]);
      ev.poseidonT3KnownAnswer = { address: t3, input: [1, 2], output: r, expected: POSEIDON_T3_1_2, equal: r.toLowerCase() === POSEIDON_T3_1_2 };
    } catch (e) {
      ev.poseidonT3KnownAnswer = { address: t3, error: String(e?.message ?? e).slice(0, 200) };
    }
  }
  const best = ev.builds.find((b) => b.compare?.verdict && b.compare.verdict !== 'MISMATCH');
  ev.verdict = best ? best.compare.verdict : 'MISMATCH';
  ev.matchingCommit = best?.commit ?? null;
  ev.buildsRun = builds;
  ev.elapsedMs = Math.round(performance.now() - t0);
  ev.notes = [
    'MATCH MODULO LINKS+METADATA means: identical opcodes and constants once library addresses are taken from the on-chain code and immutables masked; only the CBOR metadata tail (hash of compiler input incl. source paths) may differ. It is not an audit and does not prove the deployment process.',
    'Source text is taken from the upstream git history with `git archive`; OpenZeppelin is the version yarn.lock pins at that commit.',
  ];
  if (out) writeFileSync(out, JSON.stringify(ev, null, 2) + '\n');
  return ev;
}

if (isMain(import.meta.url)) {
  const { values } = parseArgs({ options: { out: { type: 'string' }, 'max-builds': { type: 'string' } } });
  const ev = await runProvenance({ out: values.out, maxBuilds: values['max-builds'] ? Number(values['max-builds']) : MAX_BUILDS });
  console.log(JSON.stringify({ verdict: ev.verdict, matchingCommit: ev.matchingCommit, builds: ev.builds.map((b) => ({ commit: b.commit.slice(0, 7), verdict: b.compare?.verdict, diff: b.compare?.differingCodeBytes, lengthDelta: b.compare?.lengthDelta, error: b.error })), poseidon: ev.poseidonT3KnownAnswer?.equal }, null, 1));
}
