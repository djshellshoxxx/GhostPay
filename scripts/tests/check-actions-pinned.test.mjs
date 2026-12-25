import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';

const SCRIPT = resolve('scripts/check-actions-pinned.sh');
const SHA_A = '1'.repeat(40);
const SHA_B = '2'.repeat(40);
const DIGEST = 'a'.repeat(64);

function runChecker(files) {
  const dir = mkdtempSync(join(tmpdir(), 'gp-actions-pin-'));
  try {
    for (const [rel, content] of Object.entries(files)) {
      const full = join(dir, rel);
      mkdirSync(join(full, '..'), { recursive: true });
      writeFileSync(full, content, 'utf8');
    }
    return spawnSync('bash', [SCRIPT, dir], { encoding: 'utf8' });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('accepts consistent SHA pins including subpaths, local actions, and sha256 docker refs', () => {
  const res = runChecker({
    '.github/workflows/a.yml': [
      'jobs:',
      '  build:',
      '    steps:',
      `      - uses: actions/cache@${SHA_A} # v6.1.0`,
      '      - uses: ./.github/actions/local',
      `      - uses: docker://ghcr.io/example/tool@sha256:${DIGEST}`,
      '',
    ].join('\n'),
    '.github/workflows/b.yml': [
      'jobs:',
      '  review:',
      '    steps:',
      `      - uses: actions/cache/restore@${SHA_A} # v6.1.0`,
      '',
    ].join('\n'),
  });
  assert.equal(res.status, 0, res.stderr || res.stdout);
  assert.match(res.stdout, /OK: 4 'uses:' reference\(s\) checked/);
});

test('rejects unpinned tags and pinned SHAs missing version comments', () => {
  const tagRes = runChecker({
    '.github/workflows/a.yml': '      - uses: actions/checkout@v4\n',
  });
  assert.notEqual(tagRes.status, 0);
  assert.match(tagRes.stdout, /not pinned to a 40-hex commit SHA/);

  const commentRes = runChecker({
    '.github/workflows/a.yml': `      - uses: actions/checkout@${SHA_A}\n`,
  });
  assert.notEqual(commentRes.status, 0);
  assert.match(commentRes.stdout, /no '# vX\.Y\.Z' version comment/);
});

test('rejects SHA skew across workflows and between root and subpath actions', () => {
  const crossFile = runChecker({
    '.github/workflows/a.yml': `      - uses: actions/setup-node@${SHA_A} # v7.2.0\n`,
    '.github/workflows/b.yml': `      - uses: actions/setup-node@${SHA_B} # v7.1.0\n`,
  });
  assert.notEqual(crossFile.status, 0);
  assert.match(crossFile.stdout, /SHA skew for actions\/setup-node/);

  const subpath = runChecker({
    '.github/workflows/a.yml': `      - uses: actions/cache@${SHA_A} # v6.1.0\n`,
    '.github/actions/sub/action.yml': `      - uses: actions/cache/restore@${SHA_B} # v6.0.0\n`,
  });
  assert.notEqual(subpath.status, 0);
  assert.match(subpath.stdout, /SHA skew for actions\/cache/);

  const spelling = runChecker({
    '.github/workflows/a.yml': `      - uses: actions/checkout@${SHA_A} # v7.0.1\n`,
    '.github/workflows/b.yml': `      - uses: Actions/Checkout@${SHA_B} # v7.0.0\n`,
  });
  assert.notEqual(spelling.status, 0);
  assert.match(spelling.stdout, /SHA skew for actions\/checkout/);
});
