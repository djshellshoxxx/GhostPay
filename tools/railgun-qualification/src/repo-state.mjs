// What an evidence file was made from: the commit, source files that differ from it, and the built adapter.
// The adapter runs from `dist/`, which git does not track. Build it on the named commit before a run that is kept.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { REPO_ROOT } from './paths.mjs';

/** The two packages that the harness loads and, from their manifests, every workspace that these need at run time. */
const needs = (dir) => Object.keys(JSON.parse(readFileSync(join(REPO_ROOT, dir, 'package.json'), 'utf8')).dependencies ?? {})
  .filter((name) => name.startsWith('@ghostpay/')).map((name) => name.replace('@ghostpay', 'packages'));
const found = new Set(['packages/settlement-provider', 'packages/settlement-railgun']);
for (const dir of found) for (const d of needs(dir)) found.add(d); // a Set also visits what is added on the way
export const ADAPTER = Object.freeze([...found].sort());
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
