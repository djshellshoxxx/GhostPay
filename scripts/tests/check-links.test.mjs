import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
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
