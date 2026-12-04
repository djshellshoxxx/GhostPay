// Hermetic test of build-pages.sh's "output must not be inside apps/web" guard: the script is copied into a temporary
// fake repo (it derives ROOT from its own path), so nothing depends on where the real checkout lives.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const real = fileURLToPath(new URL('./build-pages.sh', import.meta.url));
const tmp = mkdtempSync(join(tmpdir(), 'build-pages-guard-'));
after(() => rmSync(tmp, { recursive: true, force: true }));
const root = join(tmp, 'repo');
mkdirSync(join(root, 'scripts/pages'), { recursive: true });
mkdirSync(join(root, 'apps/web'), { recursive: true });
copyFileSync(real, join(root, 'scripts/pages/build-pages.sh'));
const script = join(root, 'scripts/pages/build-pages.sh');
const GUARD = /must not be inside apps\/web/;
const build = (out) => spawnSync('bash', [script, out], { encoding: 'utf8', cwd: tmp });

test('a plain path inside apps/web is refused', () => {
  const r = build(join(root, 'apps/web/out'));
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, GUARD);
});

test("'//' in the path does not bypass the guard", () => {
  for (const out of [`${root}//apps/web/out`, `${root}/apps//web/out`, `${root}/apps/web//out`]) {
    const r = build(out);
    assert.notEqual(r.status, 0, out);
    assert.match(r.stderr, GUARD, out);
  }
});

test('a symlinked parent that points into apps/web does not bypass the guard', () => {
  const link = join(tmp, 'link');
  symlinkSync(join(root, 'apps/web'), link);
  const r = build(join(link, 'out'));
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, GUARD);
});

test('a normal absolute path outside apps/web passes the guard', () => {
  const outside = join(tmp, 'elsewhere');
  mkdirSync(outside);
  const r = build(join(outside, 'out'));
  assert.doesNotMatch(r.stderr, GUARD); // it fails later (no node_modules in the fake repo), not at the guard
});
