/**
 * SB-03 regression (audit 2026-12-09): the mutation harness refuses targets inside any git main working tree, whichever
 * copy of the script runs. Linked worktrees and plain non-git copies stay allowed. The script is copied to a temp dir
 * and imported; `main()` does not run on import. Local temp git repositories only; no network.
 */
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';

const PKG = resolve(__dirname, '..');
const OWN_STORE = join(PKG, 'src', 'future', 'p13', 'store.ts');
const tmp = mkdtempSync(join(tmpdir(), 'sb03-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

type Guard = { assertOutsideMainCheckout: (p: string) => void };

async function copiedGuard(): Promise<Guard> {
  const scripts = join(tmp, 'copy', 'packages', 'confidential-amounts', 'scripts');
  mkdirSync(scripts, { recursive: true });
  const copy = join(scripts, 'mutate-security.mjs');
  copyFileSync(join(PKG, 'scripts', 'mutate-security.mjs'), copy);
  return (await import(pathToFileURL(copy).href)) as Guard;
}

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', ['-C', cwd, ...args], { stdio: 'ignore', env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1' } });
}

describe('SB-03 regression: mutate-security guard depends on the target, not the running copy', () => {
  it('the running copy protects its own checkout and both copies refuse a primary checkout', async () => {
    const own = (await import(pathToFileURL(join(PKG, 'scripts', 'mutate-security.mjs')).href)) as Guard;
    expect(() => own.assertOutsideMainCheckout(OWN_STORE)).toThrow();
    // The developer may be running these tests from a linked worktree. Use a real primary checkout for this assertion.
    const primary = join(tmp, 'primary');
    mkdirSync(primary);
    git(primary, 'init', '-q');
    const target = join(primary, 'store.ts');
    writeFileSync(target, '');
    const copied = await copiedGuard();
    for (const guard of [own, copied]) {
      expect(() => guard.assertOutsideMainCheckout(target)).toThrow(/main git working tree/);
    }
  });

  it('a copy refuses another main working tree but allows its linked worktree and a non-git copy', async () => {
    const copied = await copiedGuard();
    const repo = join(tmp, 'repo');
    mkdirSync(repo, { recursive: true });
    git(repo, 'init', '-q');
    writeFileSync(join(repo, 'f.ts'), 'x\n');
    git(repo, 'add', 'f.ts');
    git(repo, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'init');
    const wt = join(tmp, 'wt');
    git(repo, 'worktree', 'add', '-q', '--detach', wt);
    expect(() => copied.assertOutsideMainCheckout(join(repo, 'f.ts'))).toThrow(/main git working tree/);
    expect(() => copied.assertOutsideMainCheckout(join(wt, 'f.ts'))).not.toThrow();
    const plain = join(tmp, 'plain');
    mkdirSync(plain, { recursive: true });
    writeFileSync(join(plain, 'f.ts'), 'x\n');
    expect(() => copied.assertOutsideMainCheckout(join(plain, 'f.ts'))).not.toThrow();
  });
});
