import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import {
  formatReconciliationMarkdown,
  reconcileHistoricalEvidence,
} from './tfhe-reconcile.mjs';

const REPO_ROOT = resolve(fileURLToPath(new URL('../../..', import.meta.url)));

test('reconciles both 2026-12-04 TFHE receipts truthfully without mutating files or manufacturing fields', () => {
  const p13Path = join(REPO_ROOT, 'docs/future/modules/P13-confidential-amounts/evidence/p13-07-tfhe-local-20261204.json');
  const contPath = join(REPO_ROOT, 'docs/future/modules/P13-confidential-amounts/evidence/continuation-20261204-tfhe-local.json');
  const p13Before = readFileSync(p13Path, 'utf8');
  const contBefore = readFileSync(contPath, 'utf8');

  const report = reconcileHistoricalEvidence({ repoRoot: REPO_ROOT });

  // Historical evidence must never be altered or retroactively fixed.
  assert.equal(readFileSync(p13Path, 'utf8'), p13Before);
  assert.equal(readFileSync(contPath, 'utf8'), contBefore);

  assert.equal(report.schema, 'ghostpay.p13.tfhe-reconciliation/v1');
  assert.equal(typeof report.gitHistoryComplete, 'boolean');
  assert.equal(report.receipts.length, 2);

  const r1 = report.receipts.find((r) => r.id === 'p13-07-tfhe-local-20261204');
  assert.ok(r1, 'missing p13-07-tfhe-local-20261204 reconciliation entry');
  assert.equal(r1.classification, 'LEGACY_INCOMPLETE_SCHEMA_V0');
  assert.equal(r1.legacyValidatorPassed, false);
  assert.match(r1.legacyValidatorError, /TFHE Node verification and decryption did not pass/);
  assert.equal(r1.fileSha256, '4c03a79e4f3fcb7125dee2d41c6ffdb4e4f2c1a7fddd935c49cd51bade5a2956');
  assert.equal(r1.gitBlobSha1, '5aedc08eb1e489f16ac949a6465221619f5a6789');
  assert.equal(r1.runtime.node, 'v22.23.5');
  assert.equal(r1.runtime.chromium, '158.0.8127.36');
  assert.equal(r1.wasm.sha256, 'dd349c2e34834527890a80e1b70bf5ee57a02aabb7f65e32a1bca654db9201ec');
  assert.equal(r1.coverage.runs, 3);
  assert.equal(r1.coverage.negativePassedCount, 7);
  assert.equal(r1.coverage.browserPassed, true);
  assert.ok(r1.missingMetadata.includes('nodeVerifiedAndDecrypted'));
  assert.ok(r1.missingMetadata.includes('integrity.digest'));

  const r2 = report.receipts.find((r) => r.id === 'continuation-20261204-tfhe-local');
  assert.ok(r2, 'missing continuation-20261204-tfhe-local reconciliation entry');
  assert.equal(r2.classification, 'LEGACY_UNVERSIONED_STALE');
  assert.equal(r2.legacyValidatorPassed, true);
  assert.equal(r2.legacyValidatorError, null);
  assert.equal(r2.fileSha256, '978025ac2c48cd9cf867a3dda16ab6cdd6df658423a7ba203cc8488368d28a09');
  assert.equal(r2.gitBlobSha1, '28d0362469ce8264dd1bee284221124cc0b697ba');
  assert.equal(r2.runtime.node, 'v24.22.3');
  assert.equal(r2.runtime.chromium, '158.0.8127.0');
  assert.equal(r2.coverage.runs, 1);
  assert.ok(r2.diagnosticIssues.some((issue) => /36579|ephemeral port/i.test(issue)));

  if (report.gitHistoryComplete) {
    assert.equal(r1.provenance.evidenceCommit, '69e5d872c5a409e41ebc77a590095f8e68ab52ef');
    assert.equal(r1.provenance.runnerCommit, '6507ca9b0b0b4ff55da5078c5a6964d41d87ade3');
    assert.ok(r1.invalidatedByCommits.includes('2027bbd6b8180e69a549874c86b2f3315ae4134e'));
    assert.ok(r1.invalidatedByCommits.includes('3714fc989fe65b29bd2d6fbafc00c979dcea824a'));
    assert.equal(r2.provenance.evidenceCommit, '2027bbd6b8180e69a549874c86b2f3315ae4134e');
    assert.ok(r2.invalidatedByCommits.includes('3714fc989fe65b29bd2d6fbafc00c979dcea824a'));
  } else {
    assert.equal(r1.provenance.evidenceCommit, null);
    assert.equal(r1.provenance.runnerCommit, null);
    assert.deepEqual(r1.invalidatedByCommits, []);
    assert.equal(r2.provenance.evidenceCommit, null);
    assert.deepEqual(r2.invalidatedByCommits, []);
  }

  const currentPinSourceSha256 = createHash('sha256')
    .update(readFileSync(join(REPO_ROOT, 'packages/confidential-amounts/src/backends/zama-artifacts.ts')))
    .digest('hex');

  assert.equal(report.browserArtifactsDrift.pinSourceDrifted, true);
  assert.equal(
    report.browserArtifactsDrift.archivedPinSourceSha256,
    '6c4384375c723436ae3679fc94c4d5e86651155f38fe992d3b60398b6a37e285',
  );
  assert.match(currentPinSourceSha256, /^[0-9a-f]{64}$/);
  assert.notEqual(currentPinSourceSha256, report.browserArtifactsDrift.archivedPinSourceSha256);
  assert.equal(report.browserArtifactsDrift.currentPinSourceSha256, currentPinSourceSha256);

  assert.ok(report.independentVsDuplicate.independentCoverage.length >= 3);
  assert.ok(report.independentVsDuplicate.duplicateCoverage.length >= 3);
  assert.ok(report.remainingQualificationGaps.length >= 5);

  const md = formatReconciliationMarkdown(report);
  assert.match(md, /LEGACY_INCOMPLETE_SCHEMA_V0/);
  assert.match(md, /LEGACY_UNVERSIONED_STALE/);
  assert.ok(md.includes(currentPinSourceSha256));
});

test('reconcileHistoricalEvidence degrades git log provenance cleanly in shallow clones without fabricating commits', (t) => {
  const shallowDir = mkdtempSync(join(tmpdir(), 'p13-shallow-clone-'));
  t.after(() => rmSync(shallowDir, { recursive: true, force: true }));

  execFileSync('git', ['clone', '--depth', '1', '--quiet', `file://${REPO_ROOT}`, shallowDir], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const report = reconcileHistoricalEvidence({ repoRoot: shallowDir });
  assert.equal(report.gitHistoryComplete, false);
  for (const r of report.receipts) {
    assert.equal(r.provenance.evidenceCommit, null);
    assert.equal(r.provenance.runnerCommit, null);
    assert.deepEqual(r.invalidatedByCommits, []);
    assert.match(r.historyNote ?? '', /shallow/i);
  }
  assert.deepEqual(report.browserArtifactsDrift.driftCommits, []);
  assert.equal(report.browserArtifactsDrift.pinSourceDrifted, true);
});

test('Wave C: tfhe-reconcile CLI rejects unknown flags and missing output values with INVALID_ARGS', async () => {
  const { spawnSync } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const script = fileURLToPath(new URL('./tfhe-reconcile.mjs', import.meta.url));

  for (const args of [['--unknown-flag'], ['--json-out'], ['--md-out', '--json-out']]) {
    const run = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', timeout: 3000 });
    assert.notEqual(run.status, 0);
    assert.match(run.stderr, /INVALID_ARGS/);
  }
});
