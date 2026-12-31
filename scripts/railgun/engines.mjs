#!/usr/bin/env node
// Runs the browser tests RT-W01, RT-W02 and RT-W08 of tools/railgun-runtime in one engine of Playwright:
//
//   node scripts/railgun/engines.mjs firefox --out <file.json>
//
// First the unchanged runtime page starts in both header modes. When the runtime itself says `csp-not-enforced` in both, and
// it asked the chain nothing and stored nothing, the result is "unsupported browser". That is the only way around the
// tests. Everything else that is not a pass ends with exit code 1: another code, one mode that works and one that does not,
// a missing browser, a skipped or missing test.
import { execFileSync } from 'node:child_process';
import { appendFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { run } from 'node:test';
import { spec } from 'node:test/reporters';

const REPO = resolve(import.meta.dirname, '../..');
const TESTS = join(REPO, 'tools/railgun-runtime/test');
/** Chromium has the whole suite in its own job. It is here to try this script. */
export const ENGINES = Object.freeze(['firefox', 'webkit', 'chromium']);
/** Each ID with the number of its tests in runtime.browser.test.mjs. */
export const WANTED = Object.freeze({ 'RT-W01': 4, 'RT-W02': 2, 'RT-W08': 2 });

/**
 * @param {ReadonlyArray<{mode: string, started: string, code: string, fatal: string | null, rpc: number, databases: number}>} probes
 *   One start of the unchanged page for each header mode. `code` is `ok` or the refusal code of `boot`.
 * @returns {'supported' | 'unsupported browser'}
 */
export function judgeProbes(probes) {
  if (probes.length === 0) throw new Error('no probe ran');
  for (const p of probes) {
    const works = p.started === 'started' && p.code === 'ok' && p.fatal === null;
    const refuses = p.started === 'started' && p.code === 'csp-not-enforced' && p.fatal === 'csp-not-enforced' && p.rpc === 0 && p.databases === 0;
    if (!works && !refuses) throw new Error(`the runtime neither started nor refused by its own check: ${JSON.stringify(p)}`);
  }
  const codes = new Set(probes.map((p) => p.code));
  if (codes.size > 1) throw new Error(`the runtime starts in one header mode only: ${JSON.stringify(probes)}`);
  return codes.has('ok') ? 'supported' : 'unsupported browser';
}

/** @param {ReadonlyArray<{name: string, ok: boolean, skipped: boolean}>} tests @returns {string[]} Empty when every wanted test ran and passed. */
export function judgeTests(tests) {
  const problems = tests.filter((t) => !t.ok || t.skipped).map((t) => `${t.skipped ? 'skipped' : 'failed'}: ${t.name}`);
  for (const [id, count] of Object.entries(WANTED)) {
    const ran = tests.filter((t) => t.name.includes(id)).length;
    if (ran !== count) problems.push(`${id}: ${ran} of ${count} tests ran`);
  }
  return problems;
}

async function probe(engine) {
  const { HEADER_MODES, newKey, openPage, startAll } = await import(join(TESTS, 'browser.testutil.mjs'));
  const env = await startAll();
  try {
    const name = env.browser.browserType().name();
    if (name !== engine) throw new Error(`the test set-up started ${name}, not ${engine}: browser.testutil.mjs has to read RG_BROWSER`);
    const probes = [];
    for (const mode of HEADER_MODES) {
      const p = await openPage(env, mode);
      env.tap.methods.length = 0;
      const started = await p.rg('start', 'probe');
      const r = started === 'started' ? await p.call('probe', 'boot', p.bootArgs(newKey())) : { ok: false, code: started };
      if (!r.ok) await new Promise((done) => { setTimeout(done, 500); }); // `fatal` is a message of its own after the answer
      probes.push({
        mode, started, code: r.ok ? 'ok' : r.code, fatal: await p.rg('fatal', 'probe'), rpc: env.tap.methods.length,
        databases: await p.page.evaluate(async () => (await indexedDB.databases()).length),
      });
      await p.close();
    }
    return { version: env.browser.version(), probes };
  } finally {
    await env.close();
  }
}

async function runTests() {
  const tests = [];
  const stream = run({ files: [join(TESTS, 'runtime.browser.test.mjs')], testNamePatterns: Object.keys(WANTED).map((id) => new RegExp(id)), concurrency: false });
  // A failure outside of a test (a file that does not load, a hook) also comes as a failed entry, so it is kept.
  const add = (ok) => (e) => { if (e.nesting === 0) tests.push({ name: e.name, ok, skipped: e.skip !== undefined && e.skip !== false, durationMs: Math.round(e.details.duration_ms) }); };
  stream.on('test:pass', add(true));
  stream.on('test:fail', add(false));
  for await (const text of stream.compose(spec)) process.stdout.write(text);
  return tests;
}

async function main([engine, flag, out]) {
  if (!ENGINES.includes(engine) || (flag !== undefined && (flag !== '--out' || out === undefined))) throw new Error('usage: engines.mjs <firefox|webkit|chromium> [--out <file.json>]');
  process.env.RG_BROWSER = engine;
  const { version, probes } = await probe(engine);
  console.log(JSON.stringify({ engine, version, probes }, null, 2));
  const result = judgeProbes(probes);
  const tests = result === 'supported' ? await runTests() : [];
  const problems = result === 'supported' ? judgeTests(tests) : [];
  const lines = [
    `### RAILGUN runtime in ${engine} ${version}`, '',
    result === 'supported'
      ? `Supported: ${tests.filter((t) => t.ok && !t.skipped).length} passed, ${problems.length} problems (RT-W01, RT-W02, RT-W08).`
      : 'Unsupported browser: the runtime stopped with `csp-not-enforced` before it asked the chain or stored anything. RT-W01, RT-W02 and RT-W08 did not run.',
    ...problems.map((p) => `- ${p}`), '',
  ];
  console.log(lines.join('\n'));
  if (result !== 'supported') console.log(`::warning::RAILGUN runtime: ${engine} ${version} is an unsupported browser (csp-not-enforced)`);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${lines.join('\n')}\n`);
  if (out !== undefined) {
    const git = (...args) => execFileSync('git', ['-C', REPO, ...args], { encoding: 'utf8' }).trim();
    writeFileSync(out, `${JSON.stringify({
      format: 'ghostpay-railgun-engine/1', commit: git('rev-parse', 'HEAD'), dirty: git('status', '--porcelain') !== '',
      browser: { name: engine, version }, result: problems.length > 0 ? 'failed' : result, problems, probes, tests,
    }, null, 2)}\n`);
  }
  return problems.length > 0 ? 1 : 0;
}

if (process.argv[1] === import.meta.filename) {
  // Exits by itself: a handle that a failed start left open must not keep the job alive.
  main(process.argv.slice(2)).then((code) => process.exit(code), (e) => { console.error(e); process.exit(1); });
}
