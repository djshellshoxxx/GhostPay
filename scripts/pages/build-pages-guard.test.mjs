// node --test scripts/pages/build-pages-guard.test.mjs
// Verifies build-pages.sh resolves symlinks, duplicate slashes, and parent traversals before refusing apps/web (#835).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(new URL('./build-pages.sh', import.meta.url));
const ROOT = fileURLToPath(new URL('../..', import.meta.url));

function runBuild(out) {
  return spawnSync('bash', [SCRIPT, out], { encoding: 'utf8', timeout: 10_000 });
}

test('build-pages.sh refuses output paths inside apps/web via //, traversal, or symlinked parent', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'gp-pages-guard-'));
  const linkToWeb = join(tmp, 'web-alias');
  symlinkSync(join(ROOT, 'apps', 'web'), linkToWeb);
  try {
    const cases = [
      join(ROOT, 'apps', 'web', 'new-out-guard-test'),
      `${ROOT}//apps/web/new-out-guard-test`,
      `${ROOT}/apps/other/../web/new-out-guard-test`,
      join(linkToWeb, 'new-out-guard-test'),
    ];
    for (const out of cases) {
      const r = runBuild(out);
      assert.equal(r.status, 1, `out=${out} status=${String(r.status)} stderr=${r.stderr}`);
      assert.match(r.stderr, /output must not be inside apps\/web/, `out=${out} stderr=${r.stderr}`);
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
