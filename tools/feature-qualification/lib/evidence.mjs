import { realpathSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';

export function safeRepositoryFile(root, path) {
  if (typeof path !== 'string' || !path || /[:\\\0]/.test(path) || isAbsolute(path) ||
      path.split('/').some((p) => p === '..' || p === '.' || p === '')) throw new Error('PATH: invalid relative file');
  try {
    const base = realpathSync(root);
    const target = realpathSync(resolve(base, path));
    const offset = relative(base, target);
    if (offset.startsWith('..') || isAbsolute(offset) || !statSync(target).isFile()) throw new Error('PATH');
    return target;
  } catch { throw new Error('PATH: absent or outside repository'); }
}

export function interpretVitest(report, tag) {
  const result = { status: 'blocked', assertions: 0, skippedAssertions: 0, failedAssertions: 0 };
  if (!report || typeof report !== 'object' || !Array.isArray(report.testResults)) return result;
  for (const suite of report.testResults) {
    if (!Array.isArray(suite?.assertionResults)) continue;
    for (const assertion of suite.assertionResults) {
      if (typeof assertion?.fullName !== 'string' || !assertion.fullName.startsWith(`${tag} `)) continue;
      result.assertions += 1;
      if (assertion.status === 'passed') continue;
      if (['pending', 'skipped', 'todo'].includes(assertion.status)) result.skippedAssertions += 1;
      else result.failedAssertions += 1;
    }
  }
  if (result.failedAssertions > 0 || report.success === false) result.status = 'failed';
  else if (report.success === true && result.assertions > 0 && result.skippedAssertions === 0) result.status = 'passed';
  return result;
}
