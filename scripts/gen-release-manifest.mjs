#!/usr/bin/env node
// Writes release-manifest.json to stdout. Fields follow docs/SECURITY_QA_DEVOPS_PLAYBOOK.md "Release manifest".
// Anything the build cannot know (IPFS CID, onion hash, source verification, audit summaries, ...) is emitted as
// an explicit "not-recorded" entry and listed in `unrecordedFields`; nothing is invented.
// Usage: gen-release-manifest.mjs --out-dir D --tarball NAME --version V --commit C --source-date-epoch N
//                                 --lockfile PATH --sbom NAME [--tree-clean 1|0|unknown] [--tag-commit SHA|none]
//
// `channel` is "release" only if ALL hold: the version is a release tag name (vX.Y.Z[-pre]), --tag-commit equals
// --commit (the git tag exists and points at the built commit), and --tree-clean is 1. Otherwise it is
// "development" and `channelReasons` says why. scripts/verify-release.sh rejects development manifests, so a local
// or dirty build cannot be passed off as a release. Fields only ever get ADDED here (schemaVersion stays 1):
// .github/actions/release-verify/verify.sh and scripts/verify-release.sh read commit, checksumsFile and artifacts[].
// NOTE: Kept intentionally self-contained (stdlib only, no relative imports) so isolated tests can copy this script.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ALLOWED_FLAGS = new Set([
  'out-dir', 'tarball', 'version', 'commit', 'source-date-epoch', 'lockfile', 'sbom', 'tree-clean', 'tag-commit',
]);
const PLAIN_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const RELEASE_TAG = /^v[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z][0-9A-Za-z.-]*)?$/;
const MAX_EPOCH = 253402300799; // 9999-12-31T23:59:59Z

const argv = process.argv.slice(2);
if (argv.length % 2 !== 0) {
  console.error('every --flag requires a value');
  process.exit(2);
}
const args = {};
for (let i = 0; i < argv.length; i += 2) {
  const flag = argv[i];
  const val = argv[i + 1];
  if (!flag.startsWith('--')) {
    console.error(`unexpected argument: ${flag}`);
    process.exit(2);
  }
  const key = flag.slice(2);
  if (!ALLOWED_FLAGS.has(key)) {
    console.error(`unknown option: ${flag}`);
    process.exit(2);
  }
  if (Object.prototype.hasOwnProperty.call(args, key)) {
    console.error(`duplicate option: ${flag}`);
    process.exit(2);
  }
  if (val === undefined || val === '') {
    console.error(`empty value for ${flag}`);
    process.exit(2);
  }
  args[key] = val;
}

for (const k of ['out-dir', 'tarball', 'version', 'commit', 'source-date-epoch', 'lockfile', 'sbom']) {
  if (!args[k]) { console.error(`missing --${k}`); process.exit(2); }
}

const validPlain = (s) => PLAIN_NAME.test(s) && !s.includes('..') && !s.includes('/') && !s.includes('\\') && !s.endsWith('.');
if (!validPlain(args.tarball)) { console.error('--tarball must be a plain filename inside --out-dir'); process.exit(2); }
if (!validPlain(args.sbom)) { console.error('--sbom must be a plain filename inside --out-dir'); process.exit(2); }
if (!/^[0-9a-f]{40}$/.test(args.commit)) { console.error('--commit must be a 40-hex SHA'); process.exit(2); }
if (!/^[0-9]{1,12}$/.test(args['source-date-epoch'])) { console.error('--source-date-epoch must be a non-negative integer'); process.exit(2); }
const epochNum = Number(args['source-date-epoch']);
if (!Number.isSafeInteger(epochNum) || epochNum < 0 || epochNum > MAX_EPOCH) {
  console.error(`--source-date-epoch must be between 0 and ${MAX_EPOCH}`);
  process.exit(2);
}

const treeClean = args['tree-clean'] ?? 'unknown';
const tagCommit = args['tag-commit'] ?? 'none';
if (!['1', '0', 'unknown'].includes(treeClean)) { console.error('--tree-clean must be 1, 0 or unknown'); process.exit(2); }
if (tagCommit !== 'none' && !/^[0-9a-f]{40}$/.test(tagCommit)) { console.error('--tag-commit must be a 40-hex SHA or none'); process.exit(2); }

function readRegular(p, label) {
  let st;
  try {
    st = lstatSync(p);
  } catch {
    console.error(`${label} does not exist: ${p}`);
    process.exit(1);
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    console.error(`${label} must be a regular non-symlink file: ${p}`);
    process.exit(1);
  }
  const bytes = readFileSync(p);
  return { bytes, size: st.size, sha256: createHash('sha256').update(bytes).digest('hex') };
}

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const tryExec = (cmd, a) => { try { return execFileSync(cmd, a, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim().split('\n')[0]; } catch { return 'not-installed'; } };

const nr = (reason) => ({ status: 'not-recorded', reason });
const tarPath = join(args['out-dir'], args.tarball);
const sbomPath = join(args['out-dir'], args.sbom);
const tarInfo = readRegular(tarPath, 'tarball');
const sbomInfo = readRegular(sbomPath, 'sbom');
const lockInfo = readRegular(args.lockfile, 'lockfile');

// Match the web build's actual input, rather than the separate contract deployment records.
const deployDir = process.env.GHOSTPAY_DEPLOYMENTS_DIR === undefined
  ? join(repo, 'apps/web/deployments') : resolve(repo, 'apps/web', process.env.GHOSTPAY_DEPLOYMENTS_DIR);
const deployments = existsSync(deployDir)
  ? readdirSync(deployDir).filter((f) => /^[1-9][0-9]{0,15}\.json$/.test(f)).sort((a, b) => Number(a.split('.')[0]) - Number(b.split('.')[0])).map((f) => {
      const df = readRegular(join(deployDir, f), `deployment manifest ${f}`);
      const j = JSON.parse(df.bytes.toString('utf8'));
      return { file: `bundled-deployments/${f}`, sha256: df.sha256, chainId: j.chainId, announcer: j.announcer, router: j.router,
        sweepRelayer: j.sweepRelayer, feeRecipient: j.feeRecipient, feeBps: j.feeBps, deployTx: j.deployTx, solcVersion: j.solcVersion, commit: j.commit };
    })
  : [];

const isTag = RELEASE_TAG.test(args.version) && !args.version.includes('..');
const channelReasons = [];
if (!isTag) channelReasons.push(`version "${args.version}" is not a release tag name (vX.Y.Z[-pre])`);
if (tagCommit === 'none') channelReasons.push(`no git tag refs/tags/${args.version} found at build time`);
else if (tagCommit !== args.commit) channelReasons.push(`tag ${args.version} points at ${tagCommit}, not the built commit`);
if (treeClean === '0') channelReasons.push('source tree was dirty (modified/untracked files, or HEAD != recorded commit)');
if (treeClean === 'unknown') channelReasons.push('source tree state unknown (no git metadata)');
const channel = channelReasons.length === 0 ? 'release' : 'development';
const ciRun = process.env.GITHUB_RUN_ID && process.env.GITHUB_SERVER_URL && process.env.GITHUB_REPOSITORY
  ? `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}` : null;

const manifest = {
  schemaVersion: 1,
  project: 'ghostpay-web',
  channel,
  ...(channel === 'development' ? { channelReasons } : {}),
  version: args.version,
  tag: channel === 'release' ? args.version : null,
  commit: args.commit,
  sourceTree: { clean: treeClean === 'unknown' ? null : treeClean === '1', tagCommit: tagCommit === 'none' ? null : tagCommit },
  sourceDateEpoch: epochNum,
  builtFromCommitTime: new Date(epochNum * 1000).toISOString(),
  tools: {
    node: process.version,
    npm: tryExec('npm', ['--version']),
    forge: tryExec('forge', ['--version']),
    solc: process.env.GP_SOLC_VERSION ?? 'not-recorded (CI pins 0.8.28 in .github/workflows/ci.yml)',
    tar: tryExec('tar', ['--version']),
    gzip: tryExec('gzip', ['--version']),
    os: `${process.platform}-${process.arch}`,
  },
  lockfile: { path: 'package-lock.json', sha256: lockInfo.sha256 },
  artifacts: [
    { name: args.tarball, kind: 'web-bundle-tarball', sha256: tarInfo.sha256, bytes: tarInfo.size },
    { name: args.sbom, kind: 'sbom', format: 'CycloneDX (npm sbom, production dependencies)', sha256: sbomInfo.sha256, bytes: sbomInfo.size },
  ],
  checksumsFile: 'SHA256SUMS',
  provenance: { attestation: 'not-recorded (the build cannot establish whether a later workflow attestation exists; verify it independently)', verifyWith: 'gh attestation verify <file> --repo <owner>/<repo>' },
  publication: {
    status: 'not-published',
    note: 'Hosting (IPFS, ENS, Tor, Pages) is intentionally not enabled. These artifacts are the only distribution.',
    ipfsCid: null,
    onionArtifactHash: null,
  },
  chains: { deploymentManifests: deployments, note: deployments.length === 0 ? 'no deployment manifests included in this web build' : undefined },
  ci: { runUrl: ciRun },
  evidence: {
    tests: nr('see the CI run for this commit; the build script does not run tests'),
    fuzz: nr('see nightly workflow runs; not captured in this manifest'),
    staticAnalysis: nr('Slither runs in CI/nightly; result not captured here'),
    audits: nr('see docs/audits at this commit'),
    sourceVerification: nr('no block-explorer verification recorded by the build'),
    supportedTokenOracleMatrix: nr('not generated by the build'),
  },
  knownLimitations: 'See open findings in docs/audits/* at the recorded commit.',
  signingKeyVerification: 'See docs/operators/release-and-verify.md (signed tag, SHA256SUMS, attestation).',
  unrecordedFields: ['provenance.attestation', 'publication.ipfsCid', 'publication.onionArtifactHash', 'evidence.*', 'tools.solc (unless GP_SOLC_VERSION set)'],
};
process.stdout.write(`${JSON.stringify(manifest, null, 2)}\n`);
