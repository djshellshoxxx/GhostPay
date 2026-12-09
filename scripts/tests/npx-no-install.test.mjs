// node --test scripts/tests/npx-no-install.test.mjs
// `npx <pkg>` / `npm exec <pkg>` download from the registry when the package is not installed locally. In scripts, CI,
// Dockerfiles and package.json scripts that is an unpinned on-demand install (SonarCloud S6505/S6506, 51a50695). Every
// invocation must pass --no (alias --no-install) so a missing local binary fails instead of fetching.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const SELF = 'scripts/tests/npx-no-install.test.mjs';
// Prose docs are out of scope; the one executable script under docs/ is checked.
const SKIP_PATH = /(?:^|\/)node_modules\/|\.md$|package-lock\.json$|^docs\/(?!remote\/pages-site\/build-site\.sh$)|\.(?:png|jpe?g|gif|ico|woff2?|pdf|zip|gz|wasm|bin|webp|svg)$/i;
const COMMENT = /^\s*(?:#|\/\/|\*|\/\*)/;
// Explicit per-line exemption for a line that names npx without running it (for example a test that creates a stub
// executable). A reason is required after the colon so every exemption explains itself in review.
const EXEMPT = /\/\/\s*npx-guard-ok:\s*\S/;
// `npx`; `npm exec` / `npm x`, also after npm options (`npm --yes exec`); and the child_process argv form
// `spawn('npm', ['exec', ...])`.
const INVOKE = /\bnpx\b|\bnpm(?:\s+-{1,2}[\w-]+(?:=\S+)?)*\s+(?:exec|x)\b|['"`]npm['"`]\s*,\s*\[\s*['"`](?:exec|x)['"`]/g;
// Directly after the command: `--no ...` (shell) or `', ['--no', ...` (child_process argv form).
const NO_INSTALL = /^['"`]?\s*,?\s*\[?\s*['"`]?\s*--(?:no|no-install|offline)(?![\w-])/;

export function violations(path, text) {
  const out = [];
  text.split('\n').forEach((line, i) => {
    if (COMMENT.test(line) || EXEMPT.test(line)) return;
    for (const m of line.matchAll(INVOKE)) {
      if (!NO_INSTALL.test(line.slice(m.index + m[0].length))) {
        out.push(`${path}:${String(i + 1)}: ${line.trim().slice(0, 120)}`);
        break;
      }
    }
  });
  return out;
}

test('detector accepts --no forms and rejects bare npx / npm exec', () => {
  for (const ok of ['npx --no -- vitest run', 'npx --no-install tsc', 'npm exec --no -- foo', "execFileSync('npx', ['--no', '--', 'vite'])", "spawnSync('npm', ['exec', '--no', '--', 'tsc'])", 'npm --silent exec --no -- tsc',
    '# npx anything in a comment', '  // npx x', 'cmd: `npx --no -- tsc && npx --no -- vite build`',
    "writeFileSync(join(bin, 'npx'), stub); // npx-guard-ok: creates a stub"]) {
    assert.deepEqual(violations('f', ok), [], ok);
  }
  for (const bad of ['npx vitest run', 'npm exec foo', 'npm x foo', "spawnSync('npx', ['vitest'])", 'npx --no -- a && npx b', 'exec npx vite preview', 'npx --nope x', 'npm --yes exec foo', 'npm -y x foo', 'npm --loglevel=silent exec foo', "spawnSync('npm', ['exec', 'foo'])", "spawn(\"npm\", [\"x\", \"foo\"])",
    'npx vitest // npx-guard-ok:', 'npx vitest // npx-guard-ok', 'npx vitest # npx-guard-ok: shell comments do not exempt']) {
    assert.equal(violations('f', bad).length, 1, bad);
  }
});

test('no tracked script, workflow, Dockerfile or package.json runs npx / npm exec without --no', () => {
  const files = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).split('\0').filter(Boolean);
  const bad = [];
  for (const f of files) {
    if (f === SELF || SKIP_PATH.test(f)) continue;
    let text;
    try {
      text = readFileSync(resolve(root, f), 'utf8');
    } catch {
      continue; // deleted in the working tree
    }
    bad.push(...violations(f, text));
  }
  assert.deepEqual(bad, [], 'add --no (e.g. `npx --no -- vitest`) so a missing local binary fails instead of installing');
});
