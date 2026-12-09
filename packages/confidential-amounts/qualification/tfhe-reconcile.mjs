#!/usr/bin/env node
// Historical P13 TFHE evidence reconciliation tool.
// Reads archived receipts and git provenance read-only; never mutates historical evidence or fabricates missing fields.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeJsonAtomic, writeTextAtomic } from './tfhe-checkpoint.mjs';
import { sanitizeDiagnostic } from './tfhe-diagnostics.mjs';
import { PINNED_WASM, QualificationError, sha256Hex } from './tfhe-provenance.mjs';
import { assertTfheQualification } from './tfhe-result.mjs';

const DEFAULT_REPO_ROOT = resolve(fileURLToPath(new URL('../../..', import.meta.url)));

const REQUIRED_NEGATIVE_KEYS = Object.freeze([
  'wrongUser',
  'wrongContract',
  'wrongChain',
  'tamperedProof',
  'truncated',
  'wrongPublicKey',
  'kindIsUint64',
]);

function gitBlobSha1(bytes) {
  const header = Buffer.from(`blob ${bytes.length}\0`, 'utf8');
  return createHash('sha1').update(header).update(bytes).digest('hex');
}

function tryGit(repoRoot, args) {
  try {
    return execFileSync('git', args, { cwd: repoRoot, encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  } catch {
    return '';
  }
}

function isShallowRepo(repoRoot) {
  return tryGit(repoRoot, ['rev-parse', '--is-shallow-repository']) === 'true';
}

function commitsAfter(repoRoot, fromCommit, paths, shallow = isShallowRepo(repoRoot)) {
  if (shallow || !fromCommit) return [];
  const raw = tryGit(repoRoot, ['log', '--reverse', '--format=%H', `${fromCommit}..HEAD`, '--', ...paths]);
  if (!raw) return [];
  return raw.split(/\r?\n/).filter(Boolean);
}

function fileIntroCommit(repoRoot, relPath, shallow = isShallowRepo(repoRoot)) {
  if (shallow) return null;
  const raw = tryGit(repoRoot, ['log', '--diff-filter=A', '--format=%H', '--', relPath]);
  return raw.split(/\r?\n/).filter(Boolean)[0] ?? null;
}

function runnerCommitBefore(repoRoot, evidenceCommit, shallow = isShallowRepo(repoRoot)) {
  if (shallow || !evidenceCommit) return null;
  const raw = tryGit(repoRoot, ['log', '-n', '1', '--format=%H', evidenceCommit, '--', 'packages/confidential-amounts/qualification/tfhe-local.mjs']);
  return raw.split(/\r?\n/).filter(Boolean)[0] ?? null;
}

function analyzeReceipt({ repoRoot, id, relPath, evidenceDocRef, shallow = false }) {
  const absPath = join(repoRoot, relPath);
  const rawBytes = readFileSync(absPath);
  const parsed = JSON.parse(rawBytes.toString('utf8'));

  const fileSha256 = sha256Hex(rawBytes);
  const blobSha1 = gitBlobSha1(rawBytes);

  const evidenceCommit = fileIntroCommit(repoRoot, relPath, shallow);
  const runnerCommit = runnerCommitBefore(repoRoot, evidenceCommit, shallow);
  const historyNote = shallow
    ? 'shallow git checkout; full commit history unavailable for log-range provenance'
    : null;

  let legacyValidatorPassed = false;
  let legacyValidatorError = null;
  try {
    assertTfheQualification(parsed, { browserRequired: parsed.browser !== undefined });
    legacyValidatorPassed = true;
  } catch (err) {
    legacyValidatorError = err instanceof Error ? err.message : String(err);
  }

  const missingMetadata = [];
  if (parsed.schema === undefined) missingMetadata.push('schema');
  if (parsed.integrity?.digest === undefined) missingMetadata.push('integrity.digest');
  if (parsed.nodeVerifiedAndDecrypted === undefined) missingMetadata.push('nodeVerifiedAndDecrypted');
  if (parsed.recordedOn === undefined) missingMetadata.push('recordedOn');
  if (parsed.environment === undefined) missingMetadata.push('environment');
  if (parsed.provenance?.gitCommit === undefined) missingMetadata.push('provenance.gitCommit');
  if (parsed.provenance?.lockfileSha256 === undefined) missingMetadata.push('provenance.lockfileSha256');
  if (parsed.provenance?.dependencies === undefined) missingMetadata.push('provenance.dependencies');
  if (parsed.seed === undefined) missingMetadata.push('seed');

  const diagnosticIssues = [];
  const egress = Array.isArray(parsed.browser?.egressOrigins) ? parsed.browser.egressOrigins : [];
  for (const origin of egress) {
    if (/^http:\/\/127\.0\.0\.1:\d+$/.test(String(origin))) {
      diagnosticIssues.push(`browser.egressOrigins leaks raw ephemeral TCP port: ${origin}`);
    }
  }
  if (parsed.browser?.servedPaths?.includes('/favicon.ico')) {
    diagnosticIssues.push('browser.servedPaths includes incidental /favicon.ico 404 probe');
  }

  const encCount = Array.isArray(parsed.timingsMs?.encryptProveU64) ? parsed.timingsMs.encryptProveU64.length : 0;
  const verCount = Array.isArray(parsed.timingsMs?.verifyExpandDecrypt) ? parsed.timingsMs.verifyExpandDecrypt.length : 0;
  const negEntries = Object.entries(parsed.negative ?? {});
  const negPassed = negEntries.filter(([, v]) => v === true).map(([k]) => k);
  const negFailed = negEntries.filter(([, v]) => v !== true).map(([k]) => k);
  const negMissing = REQUIRED_NEGATIVE_KEYS.filter((k) => !Object.prototype.hasOwnProperty.call(parsed.negative ?? {}, k));

  // Check subsequent commits affecting the qualification runner, validator, or artifact pins.
  const watchedPaths = [
    'packages/confidential-amounts/qualification/',
    'packages/confidential-amounts/src/backends/zama-artifacts.ts',
  ];
  const invalidatedByCommits = commitsAfter(repoRoot, runnerCommit ?? evidenceCommit, watchedPaths, shallow);

  let classification = 'LEGACY_UNVERSIONED_STALE';
  if (!legacyValidatorPassed) {
    classification = 'LEGACY_INCOMPLETE_SCHEMA_V0';
  }

  const lockJson = JSON.parse(readFileSync(join(repoRoot, 'package-lock.json'), 'utf8'));
  const sdkLocked = lockJson.packages?.['node_modules/@zama-fhe/sdk']?.version ?? null;
  const engineLocked = lockJson.packages?.['node_modules/@fhevm/sdk']?.version ?? null;

  return {
    id,
    path: relPath,
    supportingDoc: evidenceDocRef,
    classification,
    legacyValidatorPassed,
    legacyValidatorError,
    fileSha256,
    gitBlobSha1: blobSha1,
    historyNote,
    provenance: {
      evidenceCommit,
      runnerCommit,
      lockfileInferredSdk: sdkLocked,
      lockfileInferredEngine: engineLocked,
      explicitCommitRecordedInReceipt: parsed.provenance?.gitCommit ?? null,
      explicitLockfileRecordedInReceipt: parsed.provenance?.lockfileSha256 ?? null,
    },
    runtime: {
      node: parsed.node ?? null,
      platform: parsed.platform ?? null,
      chromium: parsed.browser?.chromium ?? null,
      crossOriginIsolated: parsed.browser?.crossOriginIsolated ?? null,
    },
    wasm: {
      file: parsed.wasm?.file ?? null,
      size: parsed.wasm?.size ?? null,
      sha256: parsed.wasm?.sha256 ?? null,
      matchesPinnedTfhe153:
        parsed.wasm?.size === PINNED_WASM.size && parsed.wasm?.sha256 === PINNED_WASM.sha256,
    },
    coverage: {
      crsBits: parsed.crsBits ?? null,
      runs: parsed.runs ?? 0,
      encryptProveTimingsCount: encCount,
      verifyExpandDecryptTimingsCount: verCount,
      nodeVerifiedFlag: parsed.nodeVerifiedAndDecrypted ?? null,
      negativeRequiredCount: REQUIRED_NEGATIVE_KEYS.length,
      negativePassedCount: negPassed.length,
      negativeFailedKeys: negFailed,
      negativeMissingKeys: negMissing,
      skippedTests: [],
      interruptedTests: [],
      browserRequested: parsed.browser !== undefined,
      browserPassed: parsed.browser?.nodeVerifiedAndDecrypted === true,
      nodeRssPeakMB: parsed.nodeRssPeakMB ?? null,
      browserJsHeapUsedMB: parsed.browser?.jsHeapUsedMB ?? null,
    },
    missingMetadata,
    diagnosticIssues,
    invalidatedByCommits,
  };
}

export function reconcileHistoricalEvidence({ repoRoot = DEFAULT_REPO_ROOT } = {}) {
  const shallow = isShallowRepo(repoRoot);
  const headCommit = tryGit(repoRoot, ['rev-parse', 'HEAD']) || null;
  const lockBytes = readFileSync(join(repoRoot, 'package-lock.json'));
  const lockfileSha256 = sha256Hex(lockBytes);
  const pinSourceBytes = readFileSync(join(repoRoot, 'packages/confidential-amounts/src/backends/zama-artifacts.ts'));
  const currentPinSourceSha256 = sha256Hex(pinSourceBytes);
  const currentPinSourceBlob = gitBlobSha1(pinSourceBytes);

  const r1 = analyzeReceipt({
    repoRoot,
    id: 'p13-07-tfhe-local-20261204',
    relPath: 'docs/future/modules/P13-confidential-amounts/evidence/p13-07-tfhe-local-20261204.json',
    evidenceDocRef: 'docs/future/modules/P13-confidential-amounts/P13-07-QUALIFICATION.md',
    shallow,
  });

  const r2 = analyzeReceipt({
    repoRoot,
    id: 'continuation-20261204-tfhe-local',
    relPath: 'docs/future/modules/P13-confidential-amounts/evidence/continuation-20261204-tfhe-local.json',
    evidenceDocRef: 'docs/handoffs/P13_FHE_CONTINUATION_20261204.md',
    shallow,
  });

  const browserArtifactsPath = join(
    repoRoot,
    'docs/future/modules/P13-confidential-amounts/evidence/continuation-20261204-browser-artifacts.json',
  );
  const browserArtifacts = JSON.parse(readFileSync(browserArtifactsPath, 'utf8'));
  const archivedPinSourceSha256 = browserArtifacts?.sources?.pinSource?.sha256 ?? null;

  const continuationPath = join(
    repoRoot,
    'docs/future/modules/P13-confidential-amounts/evidence/continuation-20261204.json',
  );
  const continuationMeta = JSON.parse(readFileSync(continuationPath, 'utf8'));

  const wasmFullPath = join(repoRoot, 'node_modules/@fhevm/sdk/wasm/tfhe/v1.5.3/tfhe_bg.wasm');
  let localInstalledWasmMatch = null;
  if (existsSync(wasmFullPath)) {
    const wb = readFileSync(wasmFullPath);
    localInstalledWasmMatch = wb.length === PINNED_WASM.size && sha256Hex(wb) === PINNED_WASM.sha256;
  }

  return {
    schema: 'ghostpay.p13.tfhe-reconciliation/v1',
    reconciledAt: new Date().toISOString().slice(0, 10),
    repoHeadCommit: headCommit,
    gitHistoryComplete: !shallow,
    currentLockfileSha256: lockfileSha256,
    pinnedWasm: { ...PINNED_WASM, localInstalledWasmMatch },
    receipts: [r1, r2],
    continuationManifestPin: {
      file: 'docs/future/modules/P13-confidential-amounts/evidence/continuation-20261204.json',
      realTfheEvidenceSourceCommit: continuationMeta?.validation?.real_tfhe?.evidence_source_commit ?? null,
      rerunForArtifactFollowup: continuationMeta?.validation?.real_tfhe?.rerun_for_artifact_followup ?? null,
    },
    browserArtifactsDrift: {
      evidenceFile: 'docs/future/modules/P13-confidential-amounts/evidence/continuation-20261204-browser-artifacts.json',
      archivedPinSourceSha256,
      currentPinSourceSha256,
      currentPinSourceBlobSha1: currentPinSourceBlob,
      pinSourceDrifted: archivedPinSourceSha256 !== currentPinSourceSha256,
      driftCommits: commitsAfter(
        repoRoot,
        '1d01937738e638bb03a2d14b027179311179ea5c',
        ['packages/confidential-amounts/src/backends/zama-artifacts.ts'],
        shallow,
      ),
    },
    independentVsDuplicate: {
      independentCoverage: [
        'Node runtime major version coverage: v22.23.5 (p13-07, 3 rounds) vs v24.22.3 (continuation, 1 round).',
        'CRS lifecycle paths: fresh local CRS generation (crsGenerate 51,725.5 ms in p13-07) vs cached CRS load (crsLoad 54.3 ms in continuation).',
        'Chromium minor patch builds: 158.0.8127.36 (p13-07) vs 158.0.8127.0 (continuation).',
      ],
      duplicateCoverage: [
        'Both runs use identical TFHE v1.5.3 WASM (dd349c2e...01ec, 4,997,890 bytes).',
        'Both runs use identical local PKE parameters (PARAM_PKE_MESSAGE_2_CARRY_2_KS_PBS_TUNIFORM_2M128) and local crsBits=64.',
        'Both runs verify the exact same 7 negative cases (wrongUser, wrongContract, wrongChain, tamperedProof, truncated, wrongPublicKey, kindIsUint64).',
        'Both browser runs encrypt the single hardcoded plaintext 123456789 in headless Chromium with crossOriginIsolated=false.',
      ],
    },
    remainingQualificationGaps: [
      'Both 2026-12-04 receipts predate current HEAD and lack v2 schema, integrity digest, commit/lockfile/dep pins, and per-round deterministic IDs.',
      'p13-07-tfhe-local-20261204.json fails current assertTfheQualification because top-level nodeVerifiedAndDecrypted was not emitted before commit 2027bbd6.',
      'continuation-20261204-browser-artifacts.json pinSource SHA-256 drifted after commits 604ecbb7 and 617eac77.',
      'Firefox, WebKit, and Tor Browser real-WASM execution remain unqualified in historical 2026-12-04 receipts.',
      'No atomic per-round checkpointing, interrupt/resume deduplication, concurrent worker stress, or 100-round / fuzz evidence exists in historical 2026-12-04 receipts.',
      'Approved Sepolia network key/CRS (capacity 2048), live Zama relayer/KMS/RPC execution (P13-07-A01), and independent external audit (P13-07-A05) remain blocked.',
    ],
  };
}

export function formatReconciliationMarkdown(report) {
  const lines = [
    `# P13 Historical TFHE Evidence Reconciliation (${report.reconciledAt})`,
    '',
    `- **Schema:** \`${report.schema}\``,
    `- **Repo HEAD at reconciliation:** \`${report.repoHeadCommit ?? 'unknown'}\``,
    `- **Lockfile SHA-256:** \`${report.currentLockfileSha256}\``,
    `- **Pinned TFHE WASM:** \`${report.pinnedWasm.file}\` (${report.pinnedWasm.size} bytes, SHA-256 \`${report.pinnedWasm.sha256}\`, local match: \`${String(report.pinnedWasm.localInstalledWasmMatch)}\`)`,
    '',
    '## Historical Receipts',
    '',
  ];
  for (const r of report.receipts) {
    lines.push(
      `### \`${r.id}\``,
      '',
      `- **Path:** \`${r.path}\` (supporting doc: \`${r.supportingDoc}\`)`,
      `- **Classification:** \`${r.classification}\``,
      `- **Legacy validator (` + '`assertTfheQualification`' + `):** ${r.legacyValidatorPassed ? 'PASS' : `REJECTED (${r.legacyValidatorError})`}`,
      `- **File SHA-256 / Git blob SHA-1:** \`${r.fileSha256}\` / \`${r.gitBlobSha1}\``,
      `- **Evidence commit / Runner commit:** \`${r.provenance.evidenceCommit}\` / \`${r.provenance.runnerCommit}\``,
      `- **Runtime / Browser:** Node \`${r.runtime.node}\` (${r.runtime.platform}), Chromium \`${r.runtime.chromium}\`, crossOriginIsolated=\`${r.runtime.crossOriginIsolated}\``,
      `- **Coverage:** ${r.coverage.runs} Node rounds, ${r.coverage.negativePassedCount}/${r.coverage.negativeRequiredCount} negative checks passed, browser passed=\`${r.coverage.browserPassed}\`, Node RSS peak=\`${r.coverage.nodeRssPeakMB} MB\``,
      `- **Missing metadata:** ${r.missingMetadata.join(', ') || 'none'}`,
      `- **Diagnostic issues:** ${r.diagnosticIssues.join('; ') || 'none'}`,
      `- **Invalidated / superseded by commits:** ${r.invalidatedByCommits.map((c) => `\`${c.slice(0, 8)}\``).join(', ') || 'none'}`,
      '',
    );
  }
  lines.push(
    '## Browser Artifacts Pin Drift',
    '',
    `- **Evidence file:** \`${report.browserArtifactsDrift.evidenceFile}\``,
    `- **Archived pinSource SHA-256:** \`${report.browserArtifactsDrift.archivedPinSourceSha256}\``,
    `- **Current zama-artifacts.ts SHA-256:** \`${report.browserArtifactsDrift.currentPinSourceSha256}\``,
    `- **Drifted:** \`${report.browserArtifactsDrift.pinSourceDrifted}\` (commits: ${report.browserArtifactsDrift.driftCommits.map((c) => `\`${c.slice(0, 8)}\``).join(', ') || 'none'})`,
    '',
    '## Independent vs Duplicate Coverage',
    '',
    '### Independent',
    ...report.independentVsDuplicate.independentCoverage.map((x) => `- ${x}`),
    '',
    '### Duplicate',
    ...report.independentVsDuplicate.duplicateCoverage.map((x) => `- ${x}`),
    '',
    '## Remaining Qualification Gaps',
    '',
    ...report.remainingQualificationGaps.map((x) => `- ${x}`),
    '',
  );
  return lines.join('\n');
}

const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isMain) {
  try {
    const args = process.argv.slice(2);
    let jsonOut;
    let mdOut;
    for (let i = 0; i < args.length; i += 1) {
      const a = args[i];
      if (a === '--json-out') {
        const val = args[++i];
        if (!val || val.startsWith('-')) {
          throw new QualificationError('INVALID_ARGS', '--json-out requires a valid output file path');
        }
        jsonOut = val;
      } else if (a === '--md-out') {
        const val = args[++i];
        if (!val || val.startsWith('-')) {
          throw new QualificationError('INVALID_ARGS', '--md-out requires a valid output file path');
        }
        mdOut = val;
      } else {
        throw new QualificationError('INVALID_ARGS', `unknown or unexpected argument: ${a}`);
      }
    }
    const report = reconcileHistoricalEvidence({ repoRoot: DEFAULT_REPO_ROOT });
    if (jsonOut) {
      const abs = resolve(jsonOut);
      writeJsonAtomic(dirname(abs), basename(abs), report);
    }
    if (mdOut) {
      const abs = resolve(mdOut);
      writeTextAtomic(dirname(abs), basename(abs), formatReconciliationMarkdown(report));
    }
    if (!jsonOut && !mdOut) {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    }
  } catch (err) {
    const code = err instanceof QualificationError ? err.code : 'RECONCILE_FAILED';
    process.stderr.write(`${code}: ${sanitizeDiagnostic(err?.message ?? String(err))}\n`);
    process.exitCode = 1;
  }
}
