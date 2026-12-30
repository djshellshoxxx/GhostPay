#!/usr/bin/env node
// Copies evidence files into one folder, and only those that this run made from this commit and that show a pass:
//
//   node scripts/railgun/check-evidence.mjs <folder> <file.json>...
//
// The harness writes over files that git tracks. So a run that wrote nothing would leave the old file of an earlier
// commit there. Such a file, a failed result and a file of another kind are refused. With RUNTIME_SHA256 the browser
// evidence must name that runtime build.
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';

const HARNESS = Object.freeze(['railgun-sdk-local-e2e', 'railgun-adapter-real-sdk-port-e2e', 'railgun-recovery-real-sdk-e2e']);

/** @returns {string[]} Why the file must not be used. Empty when it is good. */
export function problemsOf(evidence, { head, runtimeSha256 }) {
  const problems = [];
  const want = (ok, text) => { if (!ok) problems.push(text); };
  if (HARNESS.includes(evidence?.kind)) {
    want(evidence.base?.commit === head, `made from commit ${evidence.base?.commit}, not ${head}`);
    want(Array.isArray(evidence.base?.changedFiles) && evidence.base.changedFiles.length === 0, 'the source had changes');
    want(evidence.result === 'PASS', `the result is ${evidence.result}`);
    want(evidence.checks?.length > 0 && evidence.checks.every((c) => c.pass === true), 'not every check passed');
  } else if (evidence?.format === 'ghostpay-railgun-browser/1') {
    want(evidence.commit === head, `made from commit ${evidence.commit}, not ${head}`);
    want(evidence.dirty === false, 'the source had changes');
    want(evidence.counts?.passed > 0 && evidence.counts.other === 0, 'not every spec passed');
    if (runtimeSha256) want(evidence.runtimeManifestSha256 === runtimeSha256, `the runtime is ${evidence.runtimeManifestSha256}, not ${runtimeSha256}`);
  } else if (evidence?.format === 'ghostpay-railgun-engine/1') {
    want(evidence.commit === head, `made from commit ${evidence.commit}, not ${head}`);
    want(evidence.dirty === false, 'the source had changes');
    want(['supported', 'unsupported browser'].includes(evidence.result) && evidence.problems?.length === 0, `the result is ${evidence.result}`);
  } else {
    problems.push('not an evidence file of the RAILGUN qualification');
  }
  return problems;
}

function main([folder, ...files]) {
  if (files.length === 0) throw new Error('usage: check-evidence.mjs <folder> <file.json>...');
  const head = execFileSync('git', ['-C', resolve(import.meta.dirname, '../..'), 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  for (const file of files) {
    const problems = problemsOf(JSON.parse(readFileSync(file, 'utf8')), { head, runtimeSha256: process.env.RUNTIME_SHA256 });
    if (problems.length > 0) throw new Error(`${file}: ${problems.join('; ')}`);
  }
  mkdirSync(folder, { recursive: true });
  for (const file of files) copyFileSync(file, join(folder, basename(file)));
  console.log(`${files.length} evidence file(s) of ${head} in ${folder}`);
}

if (process.argv[1] === import.meta.filename) {
  try { main(process.argv.slice(2)); } catch (e) { console.error(`::error::${e.message}`); process.exitCode = 1; }
}
