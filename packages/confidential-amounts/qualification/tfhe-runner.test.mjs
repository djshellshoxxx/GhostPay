import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  QualificationError,
} from './tfhe-provenance.mjs';
import {
  parseRunnerArgs,
  refusedWithDiagnostic,
} from './tfhe-runner.mjs';

test('parseRunnerArgs parses valid flags and rejects malformed, unknown, or unsafe arguments', () => {
  const parsed = parseRunnerArgs([
    '/tmp/out',
    '--runs',
    '5',
    '--crs-bits',
    '64',
    '--concurrency',
    '2',
    '--seed',
    '0123456789abcdef0123456789abcdef',
    '--browsers',
    'chromium,firefox',
    '--resume',
    '--allow-dirty',
    '--max-rss-mb',
    '2048',
    '--duration-seconds',
    '600',
  ]);
  assert.equal(parsed.outDir, '/tmp/out');
  assert.equal(parsed.runs, 5);
  assert.equal(parsed.crsBits, 64);
  assert.equal(parsed.concurrency, 2);
  assert.equal(parsed.seed, '0123456789abcdef0123456789abcdef');
  assert.deepEqual(parsed.browsers, ['chromium', 'firefox']);
  assert.equal(parsed.resume, true);
  assert.equal(parsed.allowDirty, true);
  assert.equal(parsed.maxRssMB, 2048);
  assert.equal(parsed.durationLimitSeconds, 600);

  const shorthand = parseRunnerArgs(['/tmp/out2', '--browser']);
  assert.deepEqual(shorthand.browsers, ['chromium']);
  assert.equal(shorthand.runs, 3);
  assert.equal(shorthand.crsBits, 64);

  for (const bad of [
    [],
    ['--runs', '1'],
    ['/tmp/out', '--runs', '0'],
    ['/tmp/out', '--runs', '-3'],
    ['/tmp/out', '--runs', '1.5'],
    ['/tmp/out', '--runs', 'NaN'],
    ['/tmp/out', '--runs'],
    ['/tmp/out', '--crs-bits', '32'],
    ['/tmp/out', '--concurrency', '9'],
    ['/tmp/out', '--concurrency', '0'],
    ['/tmp/out', '--seed', 'nothex'],
    ['/tmp/out', '--browsers', 'opera'],
    ['/tmp/out', '--unknown-flag'],
    ['/tmp/out', 'extra-positional'],
  ]) {
    assert.throws(
      () => parseRunnerArgs(bad),
      (e) => e instanceof QualificationError && e.code === 'INVALID_ARGS',
      `expected INVALID_ARGS for ${JSON.stringify(bad)}`,
    );
  }
});

test('refusedWithDiagnostic catches real rejections and never masks ReferenceError or SyntaxError bugs', () => {
  const okRefusal = refusedWithDiagnostic(() => {
    throw new Error('proof verification failed at offset 42');
  });
  assert.equal(okRefusal.refused, true);
  assert.match(okRefusal.diagnostic, /proof verification failed/);

  const accepted = refusedWithDiagnostic(() => 123n);
  assert.equal(accepted.refused, false);
  assert.equal(accepted.diagnostic, 'unexpectedly accepted');

  assert.throws(
    () =>
      refusedWithDiagnostic(() => {
        // eslint-disable-next-line no-undef
        return nonexistentVariableInHarness;
      }),
    ReferenceError,
  );
  assert.throws(
    () =>
      refusedWithDiagnostic(() => {
        throw new SyntaxError('broken syntax');
      }),
    SyntaxError,
  );
});
