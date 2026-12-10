import assert from 'node:assert/strict';
import { test } from 'node:test';
import { browsers, completeMatrix, specFile, titles, viewports } from './contract.mjs';
import Reporter from './reporter.mjs';

function fixture() {
  return browsers.flatMap(browserName => Object.entries(viewports).flatMap(([size, viewport]) =>
    titles.map(title => ({
      parent: { project: () => ({ name: `${browserName}-${size}`, use: { browserName, viewport } }) },
      title, location: { file: specFile }, expectedStatus: 'passed', outcome: () => 'expected',
      results: [{ status: 'passed', retry: 0, errors: [] }],
    }))));
}

test('accepts all four cases in each of six projects', () => {
  assert.equal(fixture().length, 24);
  assert.equal(completeMatrix(fixture()), true);
});
const invalid = {
  'missing project': cases => cases.splice(0, 4),
  'duplicate instead of missing case': cases => { cases[0] = cases[1]; },
  'test from another file': cases => { cases[0].location.file = '/other/c07-durable-attempts.spec.ts'; },
  'wrong engine for project': cases => { const p = cases[0].parent.project(); cases[0].parent.project = () => ({ ...p, use: { ...p.use, browserName: 'firefox' } }); },
  'wrong viewport for project': cases => { const p = cases[0].parent.project(); cases[0].parent.project = () => ({ ...p, use: { ...p.use, viewport: null } }); },
  'expected failure': cases => { cases[0].expectedStatus = 'failed'; },
  'case never started': cases => { cases[0].results = []; },
  'skipped case': cases => { cases[0].results[0].status = 'skipped'; },
  'flaky case': cases => { cases[0].outcome = () => 'flaky'; },
  'retried case': cases => { cases[0].results[0].retry = 1; },
  'multiple attempts': cases => { cases[0].results.push(cases[0].results[0]); },
  'worker error': cases => { cases[0].results[0].errors = [{}]; },
};
for (const [name, mutate] of Object.entries(invalid)) {
  test(`rejects ${name}`, () => {
    const cases = fixture();
    mutate(cases);
    assert.equal(completeMatrix(cases), false);
  });
}
test('reporter keeps a runner failure and fails a filtered green subset', () => {
  const reporter = new Reporter();
  reporter.onBegin({}, { allTests: () => fixture().slice(4) });
  assert.equal(reporter.onEnd({ status: 'failed' }), undefined);
  assert.deepEqual(reporter.onEnd({ status: 'passed' }), { status: 'failed' });
});
