// Static checks of this project: every script parses, every version is exact, and no source writes to the console.
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(import.meta.dirname, '..');
const files = ['.', 'src', 'serve', 'test', 'test/page'].flatMap((d) => readdirSync(join(ROOT, d)).filter((f) => /\.(?:mjs|cjs|js)$/.test(f)).map((f) => join(d, f)));
const problems = [];
for (const f of files) {
  try {
    execFileSync(process.execPath, ['--check', join(ROOT, f)], { stdio: 'pipe' });
  } catch (e) {
    problems.push(`${f}: ${String(e.stderr).split('\n').find((l) => l.includes('Error')) ?? 'does not parse'}`);
  }
  if (f.startsWith('src/') && /\bconsole\s*\./.test(readFileSync(join(ROOT, f), 'utf8'))) problems.push(`${f}: writes to the console`);
}
const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
const lock = JSON.parse(readFileSync(join(ROOT, 'package-lock.json'), 'utf8')).packages;
for (const [name, version] of Object.entries({ ...pkg.dependencies, ...pkg.devDependencies })) {
  if (!/^\d+\.\d+\.\d+$/.test(version)) problems.push(`${name}: ${version} is no exact version`);
  if (lock[`node_modules/${name}`]?.version !== version) problems.push(`${name}: the lockfile has another version`);
}
if (problems.length > 0) {
  console.error(problems.join('\n'));
  process.exit(1);
}
console.log(`${files.length} files and ${Object.keys({ ...pkg.dependencies, ...pkg.devDependencies }).length} pins checked`);
