import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runManifest } from '../release/verify-core-privacy-retention.mjs';
import { checkReportExclusions, checkSiteExclusions, verifyReleaseExclusions } from '../release/verify-release-exclusions.mjs';

function makeTempDir() {
  return mkdtempSync(join(tmpdir(), 'gp-release-gate-hardening-'));
}

function validReport(overrides = {}) {
  return {
    format: 'ghostpay-lean-build/1',
    profile: 'lean',
    chunks: [{ fileName: 'assets/app.js', modules: [{ id: 'src/AppLean.tsx', renderedLength: 10 }] }],
    workers: [{ chunks: [{ fileName: 'assets/worker.js', modules: [{ id: 'src/lib/scanner.worker.ts', renderedLength: 4 }] }] }],
    publicCopied: [],
    ...overrides,
  };
}

test('checkReportExclusions refuses reports with no rendered Worker module evidence', () => {
  const report = validReport({
    workers: [{ chunks: [{ fileName: 'assets/worker.js', modules: [{ id: 'src/lib/scanner.worker.ts', renderedLength: 0 }] }] }],
  });
  const res = checkReportExclusions(report);
  assert.ok(res.problems.some((p) => /no rendered Worker module evidence/.test(p)), res.problems.join('\n'));
});

test('checkSiteExclusions refuses symlinked site directory and non-directory path', () => {
  const dir = makeTempDir();
  try {
    const real = join(dir, 'site');
    const link = join(dir, 'site-link');
    const file = join(dir, 'not-a-dir');
    mkdirSync(real);
    symlinkSync(real, link);
    writeFileSync(file, 'hi');
    assert.ok(checkSiteExclusions(link, validReport()).problems.some((p) => /symlink/.test(p)));
    assert.ok(checkSiteExclusions(file, validReport()).problems.some((p) => /not a directory/.test(p)));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('verifyReleaseExclusions refuses symlinked report file and non-regular report', () => {
  const dir = makeTempDir();
  try {
    const real = join(dir, 'report.json');
    const link = join(dir, 'report-link.json');
    const sub = join(dir, 'report-dir');
    writeFileSync(real, JSON.stringify(validReport()));
    symlinkSync(real, link);
    mkdirSync(sub);
    assert.ok(verifyReleaseExclusions(link).problems.some((p) => /must not be a symlink/.test(p)));
    assert.ok(verifyReleaseExclusions(sub).problems.some((p) => /must be a regular file/.test(p)));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('verifyReleaseExclusions refuses FIFO special file in site output without hanging', () => {
  if (process.platform === 'win32') return;
  const dir = makeTempDir();
  try {
    const reportPath = join(dir, 'report.json');
    const siteDir = join(dir, 'site');
    mkdirSync(join(siteDir, 'assets'), { recursive: true });
    writeFileSync(join(siteDir, 'assets', 'app.js'), 'export const ok = true;\n');
    writeFileSync(join(siteDir, 'assets', 'worker.js'), 'export const w = true;\n');
    execFileSync('mkfifo', [join(siteDir, 'assets', 'pipe.txt')]);
    writeFileSync(reportPath, JSON.stringify(validReport()));

    const res = verifyReleaseExclusions(reportPath, siteDir);
    assert.ok(res.problems.some((p) => /assets\/pipe\.txt: special file/.test(p)), res.problems.join('\n'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runManifest skips Playwright when zero browser specs are cited', () => {
  const dir = makeTempDir();
  try {
    const res = runManifest({ mechanisms: [{ id: 'M-1', browserSpecs: [] }] }, dir, 'e2e');
    assert.deepEqual(res.problems, []);
    assert.deepEqual(res.record.playwright, { specs: 0, passed: 0, failed: 0, flaky: 0, skipped: 0 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runManifest reports corrupt vitest JSON report as a problem instead of throwing', () => {
  const dir = makeTempDir();
  const fakeBin = join(dir, 'bin');
  try {
    mkdirSync(fakeBin, { recursive: true });
    mkdirSync(join(dir, 'packages', 'demo'), { recursive: true });
    const fakeNpx = join(fakeBin, 'npx');
    writeFileSync(
      fakeNpx,
      '#!/usr/bin/env node\n'
      + 'const fs = require("node:fs");\n'
      + 'const outArg = process.argv.find((a) => a.startsWith("--outputFile="));\n'
      + 'if (outArg) fs.writeFileSync(outArg.slice("--outputFile=".length), "{not-valid-json");\n'
      + 'process.exit(0);\n',
      { mode: 0o755 },
    );
    const oldPath = process.env.PATH;
    process.env.PATH = `${fakeBin}:${oldPath ?? ''}`;
    try {
      const res = runManifest({
        mechanisms: [{ id: 'M-1', tests: [{ file: 'packages/demo/demo.test.ts', title: 'ok' }] }],
      }, dir, 'unit');
      assert.ok(res.problems.some((p) => /unreadable JSON report/.test(p)), res.problems.join('\n'));
    } finally {
      process.env.PATH = oldPath;
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { scanSiteContent, scanText } from '../release/emitted-content-scan.mjs';

const EXCLUSIONS_CLI = fileURLToPath(new URL('../release/verify-release-exclusions.mjs', import.meta.url));

test('scanSiteContent refuses symlinked, missing, or non-directory root without throwing or following symlinks', () => {
  const dir = makeTempDir();
  try {
    const real = join(dir, 'site');
    const link = join(dir, 'site-link');
    const file = join(dir, 'not-a-dir');
    mkdirSync(real);
    writeFileSync(join(real, 'index.html'), 'ok');
    symlinkSync(real, link);
    writeFileSync(file, 'hi');
    assert.ok(scanSiteContent(link).problems.some((p) => /symlink/.test(p)));
    assert.ok(scanSiteContent(file).problems.some((p) => /not a directory/.test(p)));
    assert.ok(scanSiteContent(join(dir, 'missing')).problems.some((p) => /cannot inspect site directory/.test(p)));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('verifyReleaseExclusions does not follow symlinked siteDir or crash on missing siteDir, and CLI rejects extra/empty args', () => {
  const dir = makeTempDir();
  try {
    const real = join(dir, 'site');
    const link = join(dir, 'site-link');
    const reportPath = join(dir, 'report.json');
    mkdirSync(join(real, 'assets'), { recursive: true });
    writeFileSync(join(real, 'index.html'), 'ok');
    writeFileSync(join(real, 'assets', 'app.js'), 'GhostID leaked');
    symlinkSync(real, link);
    writeFileSync(reportPath, JSON.stringify(validReport()));

    const resLink = verifyReleaseExclusions(reportPath, link);
    assert.ok(resLink.problems.some((p) => /symlink/.test(p)));
    assert.ok(!resLink.problems.some((p) => /GhostID leaked/.test(p)), `followed symlinked siteDir:\n${resLink.problems.join('\n')}`);

    const resMissing = verifyReleaseExclusions(reportPath, join(dir, 'missing'));
    assert.ok(resMissing.problems.some((p) => /cannot inspect site directory/.test(p)));

    const badExtra = spawnSync(process.execPath, [EXCLUSIONS_CLI, reportPath, real, 'extra'], { encoding: 'utf8' });
    assert.equal(badExtra.status, 2);
    const badEmpty = spawnSync(process.execPath, [EXCLUSIONS_CLI, ''], { encoding: 'utf8' });
    assert.equal(badEmpty.status, 2);
    const badEmptySite = spawnSync(process.execPath, [EXCLUSIONS_CLI, reportPath, ''], { encoding: 'utf8' });
    assert.equal(badEmptySite.status, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('emitted-content-scan matches #/multi-chain, #/multi_chain, and #/tipjar stopped routes', () => {
  for (const route of ['#/multi-chain', '#/multi_chain', '#/tipjar', '?view=multi-chain', '?view=tipjar']) {
    const hits = scanText(`<a href="${route}">go</a>`);
    assert.ok(hits.some((h) => h.rule === 'stopped-route'), `expected stopped-route hit for ${route}`);
  }
});
