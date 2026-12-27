import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

async function fixture(t, anchor = 'setup-1') {
  const root = await mkdtemp(join(tmpdir(), 'ghostpay-links-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'docs/tools'), { recursive: true });
  await copyFile(new URL('../../docs/tools/check-links.mjs', import.meta.url), join(root, 'docs/tools/check-links.mjs'));
  await writeFile(join(root, 'docs/guide.md'), '# Setup\n# Setup\n[bad](missing)\n[again]: missing\n');
  await writeFile(join(root, 'README.md'), `[guide](docs/guide.md#${anchor})\n[web](https://example.invalid/)\n`);
  return (...args) => spawnSync(process.execPath, ['docs/tools/check-links.mjs', ...args], { cwd: root, encoding: 'utf8' });
}

test('focused mode checks anchors in other files without scanning their outgoing links', async (t) => {
  const check = await fixture(t);
  const result = check('README.md', './README.md');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'checked 1 markdown files, 0 broken link(s)\n');
});

test('focused mode reports a missing anchor in a file outside the selection', async (t) => {
  const check = await fixture(t, 'setup-2');
  const result = check('README.md');
  assert.equal(result.status, 1);
  assert.match(result.stdout, /no heading with anchor "#setup-2" in docs\/guide\.md/);
  assert.doesNotMatch(result.stdout, /target file does not exist/);
});

test('default and explicit multi-file checks report every occurrence, including repeated missing targets', async (t) => {
  const check = await fixture(t);
  const full = check();
  assert.equal(full.status, 1);
  assert.equal(full.stdout, 'docs/guide.md:3: broken link "missing": target file does not exist\n' +
    'docs/guide.md:4: broken link "missing": target file does not exist\nchecked 2 markdown files, 2 broken link(s)\n');
  const selected = check('docs/guide.md', 'README.md');
  assert.equal(selected.status, 1);
  assert.equal(selected.stdout, full.stdout);
});

test('invalid arguments fail before scanning any files', async (t) => {
  const check = await fixture(t);
  for (const path of ['docs/missing.md', 'docs/tools/check-links.mjs', '../README.md', '--unknown']) {
    const result = check('README.md', path);
    assert.equal(result.status, 2, path);
    assert.ok(result.stderr.includes(path));
    assert.equal(result.stdout, '');
  }
});

test('outgoing link targets cannot escape the repository root via traversal or NUL byte', async (t) => {
  const base = await mkdtemp(join(tmpdir(), 'ghostpay-links-escape-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = join(base, 'repo');
  const outsideFile = join(base, 'secret.md');
  const siblingRepo = join(base, 'repo-sibling');
  await mkdir(join(root, 'docs/tools'), { recursive: true });
  await mkdir(siblingRepo, { recursive: true });
  await writeFile(outsideFile, '# Secret\n');
  await writeFile(join(siblingRepo, 'secret.md'), '# Sibling\n');
  await copyFile(new URL('../../docs/tools/check-links.mjs', import.meta.url), join(root, 'docs/tools/check-links.mjs'));
  await writeFile(join(root, 'README.md'), [
    '[rel](../secret.md#secret)',
    '[rel-missing](../does-not-exist.md)',
    '[sibling](../repo-sibling/secret.md)',
    '[root-rel](/../secret.md#secret)',
    '[encoded](%2e%2e/secret.md)',
    '[root-encoded](/%2e%2e/secret.md)',
    '[nul](docs/guide.md%00.md)',
  ].join('\n') + '\n');
  const result = spawnSync(process.execPath, ['docs/tools/check-links.mjs', 'README.md'], { cwd: root, encoding: 'utf8' });
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stdout, [
    'README.md:1: broken link "../secret.md#secret": target escapes repository root',
    'README.md:2: broken link "../does-not-exist.md": target escapes repository root',
    'README.md:3: broken link "../repo-sibling/secret.md": target escapes repository root',
    'README.md:4: broken link "/../secret.md#secret": target escapes repository root',
    'README.md:5: broken link "%2e%2e/secret.md": target escapes repository root',
    'README.md:6: broken link "/%2e%2e/secret.md": target escapes repository root',
    'README.md:7: broken link "docs/guide.md%00.md": target escapes repository root',
    'checked 1 markdown files, 7 broken link(s)',
  ].join('\n') + '\n');
});

test('symlinks escaping the repository root are rejected while internal symlinks are validated', async (t) => {
  const base = await mkdtemp(join(tmpdir(), 'ghostpay-links-symlink-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = join(base, 'repo');
  const outsideDir = join(base, 'outside');
  const outsideFile = join(outsideDir, 'secret.md');
  await mkdir(join(root, 'docs/tools'), { recursive: true });
  await mkdir(outsideDir, { recursive: true });
  await writeFile(outsideFile, '# Secret\n');
  await copyFile(new URL('../../docs/tools/check-links.mjs', import.meta.url), join(root, 'docs/tools/check-links.mjs'));
  await writeFile(join(root, 'docs/guide.md'), '# Setup\n');
  await symlink(outsideFile, join(root, 'docs/escape-file.md'));
  await symlink(outsideDir, join(root, 'docs/escape-dir'));
  await symlink(join(base, 'missing-outside.md'), join(root, 'docs/dangling-out.md'));
  await symlink(join(root, 'docs/guide.md'), join(root, 'docs/internal-link.md'));
  await symlink(join(root, 'docs'), join(root, 'docs/internal-dir'));
  await writeFile(join(root, 'README.md'), [
    '[out-file](docs/escape-file.md#secret)',
    '[out-dir](docs/escape-dir)',
    '[out-nested](docs/escape-dir/secret.md#secret)',
    '[out-dangling](docs/dangling-out.md)',
    '[in-file](docs/internal-link.md#setup)',
    '[in-file-bad-anchor](docs/internal-link.md#missing)',
    '[in-dir](docs/internal-dir)',
    '[root-self](/)',
  ].join('\n') + '\n');
  const result = spawnSync(process.execPath, ['docs/tools/check-links.mjs', 'README.md'], { cwd: root, encoding: 'utf8' });
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stdout, [
    'README.md:1: broken link "docs/escape-file.md#secret": target escapes repository root',
    'README.md:2: broken link "docs/escape-dir": target escapes repository root',
    'README.md:3: broken link "docs/escape-dir/secret.md#secret": target escapes repository root',
    'README.md:4: broken link "docs/dangling-out.md": target escapes repository root',
    'README.md:6: broken link "docs/internal-link.md#missing": no heading with anchor "#missing" in docs/guide.md',
    'checked 1 markdown files, 5 broken link(s)',
  ].join('\n') + '\n');
});

test('selectFiles works when repository root is reached through a symlink', async (t) => {
  const base = await mkdtemp(join(tmpdir(), 'ghostpay-links-root-sym-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const realRoot = join(base, 'real-repo');
  const symRoot = join(base, 'sym-repo');
  await mkdir(join(realRoot, 'docs/tools'), { recursive: true });
  await copyFile(new URL('../../docs/tools/check-links.mjs', import.meta.url), join(realRoot, 'docs/tools/check-links.mjs'));
  await writeFile(join(realRoot, 'docs/guide.md'), '# Setup\n');
  await writeFile(join(realRoot, 'README.md'), '[guide](docs/guide.md#setup)\n');
  await symlink(await realpath(realRoot), symRoot);
  const result = spawnSync(process.execPath, ['--preserve-symlinks-main', 'docs/tools/check-links.mjs', 'README.md'], { cwd: symRoot, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'checked 1 markdown files, 0 broken link(s)\n');
});
