#!/usr/bin/env node
// Milestone G runner: concurrent model-level lanes, then a real interrupt (SIGKILL) and resume that must
// reproduce the uninterrupted digest. Writes stress-results.json; partial evidence survives a crash
// because every lane appends checkpoints as it goes.
//   node packages/financial-oracle/scripts/stress.mjs [--ops 100000] [--lanes 4] [--out <dir>]
import { spawn } from 'node:child_process';
import { deepStrictEqual } from 'node:assert';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const pkg = resolve(import.meta.dirname, '..');
const argv = process.argv.slice(2);
const opt = (k, d) => (argv.includes(k) ? argv[argv.indexOf(k) + 1] : d);
const OPS = Number.parseInt(opt('--ops', '100000'), 10);
const LANES = Number.parseInt(opt('--lanes', '4'), 10);
// Raw lane checkpoints go to a temporary directory (mkdtemp, always fresh); only the summary is written into the repository.
// An explicit --raw directory must not already hold files: stale checkpoints or resume.json would corrupt the evidence.
const rawArg = opt('--raw', undefined);
const OUT = resolve(rawArg ?? mkdtempSync(join(tmpdir(), 'gp-fin-stress-')));
if (rawArg !== undefined && existsSync(OUT) && readdirSync(OUT).length > 0) {
  console.error(`refusing non-empty --raw directory: ${OUT}`);
  process.exit(2);
}
const SUMMARY = resolve(opt('--out', join(pkg, '../../docs/handoffs/GP-FINANCIAL-ORACLE/stress-results.json')));

function lane(chunk, ops, out, { killAfterCheckpoints } = {}) {
  return new Promise((done) => {
    const t0 = Date.now();
    const child = spawn('npx', ['vitest', 'run', 'src/stress/model.stress.test.ts', '--coverage=false', '-t', 'operations with zero mismatches'], {
      cwd: pkg, env: { ...process.env, FIN_STRESS_OPS: String(ops), FIN_STRESS_CHUNK: String(chunk), FIN_STRESS_OUT: out }, stdio: ['ignore', 'pipe', 'pipe'], detached: true,
    });
    let log = '';
    child.stdout.on('data', (d) => { log += d; });
    child.stderr.on('data', (d) => { log += d; });
    let timer;
    if (killAfterCheckpoints !== undefined) {
      const cp = join(out, `lane${chunk}.checkpoints.jsonl`);
      timer = setInterval(() => {
        if (existsSync(cp) && readFileSync(cp, 'utf8').trim().split('\n').length >= killAfterCheckpoints) {
          clearInterval(timer);
          process.kill(-child.pid, 'SIGKILL');
        }
      }, 5);
    }
    child.on('exit', (code, signal) => {
      if (timer) clearInterval(timer);
      done({ chunk, code, signal, ms: Date.now() - t0, passed: /Tests\s+\d+ passed/.test(log) && !/failed/.test(log) });
    });
  });
}

mkdirSync(OUT, { recursive: true });
const concurrent = await Promise.all(Array.from({ length: LANES }, (_, i) => lane(i, OPS, join(OUT, 'concurrent'))));
const solo = await lane(0, OPS, join(OUT, 'solo'));
const read = (dir, c) => JSON.parse(readFileSync(join(OUT, dir, `lane${c}.result.json`), 'utf8'));
const deterministic = read('concurrent', 0).state.chain === read('solo', 0).state.chain;

// Interrupt: kill lane 9 after its 3rd checkpoint, resume from the last checkpoint on disk.
const IOPS = Math.max(OPS, 40_000);
const ref = await lane(9, IOPS, join(OUT, 'reference'));
const killed = await lane(9, IOPS, join(OUT, 'interrupted'), { killAfterCheckpoints: 3 });
const cps = readFileSync(join(OUT, 'interrupted', 'lane9.checkpoints.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
const last = cps[cps.length - 1];
writeFileSync(join(OUT, 'interrupted', 'lane9.resume.json'), JSON.stringify(last));
const resumed = await lane(9, IOPS, join(OUT, 'interrupted'));
const resumedResult = read('interrupted', 9);
const refResult = read('reference', 9);
const resumedChain = resumedResult.state.chain;
// 'identical' only counts when the kill really landed mid-run: SIGKILL delivered, checkpoint short of the end,
// the second run started from that checkpoint, and both the digest and the counters match the uninterrupted reference.
let countsEqual = false;
try { deepStrictEqual(resumedResult.state.counts, refResult.state.counts); countsEqual = true; } catch { countsEqual = false; }
const killedMidRun = killed.signal === 'SIGKILL' && last.op < IOPS;
const identical = killedMidRun && resumedResult.resumed === true && countsEqual && resumedChain === refResult.state.chain;
const summary = {
  ranAt: new Date().toISOString(), node: process.version, rawDir: OUT, opsPerLane: OPS, lanes: LANES,
  concurrent: concurrent.map((r) => ({ ...r, result: read('concurrent', r.chunk) })),
  solo: { ...solo, result: read('solo', 0) },
  deterministicUnderConcurrency: deterministic,
  interrupt: { opsPerLane: IOPS, killedSignal: killed.signal, killedPassed: killed.passed, checkpointsBeforeKill: cps.length, resumedFromOp: last.op, resumedPassed: resumed.passed, reference: refResult.state.chain, resumedChain, killedMidRun, resumedFlag: resumedResult.resumed === true, countsEqual, identical },
};
writeFileSync(SUMMARY, `${JSON.stringify(summary, null, 1)}\n`);
console.log(JSON.stringify({ deterministic, interruptIdentical: summary.interrupt.identical, allPassed: concurrent.every((r) => r.passed) && solo.passed && resumed.passed }));
if (!identical || !deterministic || !concurrent.every((r) => r.passed) || !solo.passed || !resumed.passed) process.exit(1);
