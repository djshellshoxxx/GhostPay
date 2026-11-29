// No network or package installation. Execute byte-exact preserved scanner sources.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const here = dirname(fileURLToPath(import.meta.url));
const inputs = [
  { name: 'main', ref: '0934ea094cb1db90293b74d2d1e9d9324e09a883', git_blob: '3d22991c284bc58ef0abe27671785ef768546259', source: resolve(here, 'inputs/main-scanner.txt') },
  { name: 'donor', ref: '73545f63112910d46002718354ab5e99f8652e1f', git_blob: '3ad466bae0d7d19187260e0696c0d29fb6a71293', source: resolve(here, 'inputs/donor-scanner.txt') },
];
const outcomes = [];
for (const input of inputs) {
  const bytes = readFileSync(input.source);
  const gitBlob = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
  assert.equal(gitBlob, input.git_blob, `${input.name} source Git blob`);
  const workspace = resolve(here, 'work', input.name);
  const dependency = resolve(workspace, 'node_modules/@ghostpay/core-crypto');
  mkdirSync(dependency, { recursive: true });
  copyFileSync(input.source, resolve(workspace, 'scannerCore.ts'));
  copyFileSync(resolve(here, 'core-crypto-double.mjs'), resolve(dependency, 'index.mjs'));
  writeFileSync(resolve(workspace, 'package.json'), '{"private":true,"type":"module"}\n');
  writeFileSync(resolve(dependency, 'package.json'), '{"name":"@ghostpay/core-crypto","private":true,"type":"module","exports":"./index.mjs"}\n');
  const resultFile = resolve(here, `${input.name}-results.json`);
  const child = spawnSync(process.execPath, [resolve(here, 'case-suite.mjs'), workspace, resultFile], { encoding: 'utf8', timeout: 15000 });
  writeFileSync(resolve(here, `${input.name}-stdout.log`), child.stdout ?? '');
  writeFileSync(resolve(here, `${input.name}-stderr.log`), child.stderr ?? '');
  assert.equal(child.signal, null, `${input.name} signal`);
  assert.equal(child.error, undefined, `${input.name} launch error`);
  const result = JSON.parse(readFileSync(resultFile, 'utf8'));
  outcomes.push({ name: input.name, ref: input.ref, git_blob: gitBlob, source_bytes: bytes.length, exit_code: child.status, ...result });
}
const report = { format: 'ghostpay-scanner-control-flow-comparison/1', checked_at_utc: new Date().toISOString(), command: 'node scanner-flow/run.mjs', outcomes };
writeFileSync(resolve(here, 'comparison.json'), `${JSON.stringify(report, null, 2)}\n`);
for (const outcome of outcomes) console.log(`${outcome.name}: ${outcome.passed} passed, ${outcome.failed} failed, exit ${outcome.exit_code}; blob ${outcome.git_blob}`);
assert.equal(outcomes[0].exit_code, 1, 'baseline exposes missing call-avoidance behavior');
assert.deepEqual(outcomes[0].results.filter((entry) => entry.status === 'failed').map((entry) => entry.name), outcomes[0].results.slice(0, 2).map((entry) => entry.name));
assert.equal(outcomes[0].passed, 6);
assert.equal(outcomes[1].exit_code, 0);
assert.equal(outcomes[1].passed, 8);
assert.equal(outcomes[1].failed, 0);
console.log('Expected source difference confirmed by the same eight bounded cases; this is not real-crypto or Vitest qualification.');
