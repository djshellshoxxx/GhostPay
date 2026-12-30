// What an evidence file was made from: the commit, source files that differ from it, and the built adapter.
// The adapter runs from `dist/`, which git does not track. Build it on the named commit before a run that is kept.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { REPO_ROOT } from './paths.mjs';

/** The adapter and the workspaces that its build imports. */
const ADAPTER = ['packages/settlement-provider', 'packages/settlement-railgun', 'packages/external-pools', 'packages/external-pools-railgun'];
const SOURCES = ['tools/railgun-qualification', 'tools/railgun-runtime', ...ADAPTER];
const sha256 = (b) => createHash('sha256').update(b).digest('hex');
const git = (...args) => execFileSync('git', ['-C', REPO_ROOT, ...args], { encoding: 'utf8' }).trim();

/** @returns {{commit: string, changedFiles: string[], adapterDistSha256: string}} `changedFiles` leaves out evidence files. */
export function repoState() {
  const names = [git('diff', '--name-only', 'HEAD', '--', ...SOURCES), git('ls-files', '--others', '--exclude-standard', '--', ...SOURCES)].join('\n');
  const dist = ADAPTER.flatMap((p) => readdirSync(join(REPO_ROOT, p, 'dist'), { recursive: true }).filter((f) => f.endsWith('.js')).map((f) => join(p, 'dist', f)).sort());
  return {
    commit: git('rev-parse', 'HEAD'),
    changedFiles: names.split('\n').filter((f) => f !== '' && !f.includes('/evidence/')).sort(),
    adapterDistSha256: sha256(dist.map((f) => `${sha256(readFileSync(join(REPO_ROOT, f)))}  ${f}\n`).join('')),
  };
}
