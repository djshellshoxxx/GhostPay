#!/usr/bin/env node
// Milestone G runner: concurrent model-level lanes, then a real interrupt (SIGKILL) and resume that must
// reproduce the uninterrupted digest. Writes stress-results.json; partial evidence survives a crash
// because every lane appends checkpoints as it goes.
//   node packages/financial-oracle/scripts/stress.mjs [--ops 100000] [--lanes 4] [--out <dir>]
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const pkg = resolve(import.meta.dirname, '..');
const argv = process.argv.slice(2);
const opt = (k, d) => (argv.includes(k) ? argv[argv.indexOf(k) + 1] : d);
const OPS = Number.parseInt(opt('--ops', '100000'), 10);
const LANES = Number.parseInt(opt('--lanes', '4'), 10);
// Raw lane checkpoints go to a temporary directory; only the summary is written into the repository.
const OUT = resolve(opt('--raw', mkdtempSync(join(tmpdir(), 'gp-fin-stress-'))));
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
const resumedChain = read('interrupted', 9).state.chain;
const summary = {
  ranAt: new Date().toISOString(), node: process.version, rawDir: OUT, opsPerLane: OPS, lanes: LANES,
  concurrent: concurrent.map((r) => ({ ...r, result: read('concurrent', r.chunk) })),
  solo: { ...solo, result: read('solo', 0) },
  deterministicUnderConcurrency: deterministic,
  interrupt: { opsPerLane: IOPS, killedSignal: killed.signal, killedPassed: killed.passed, checkpointsBeforeKill: cps.length, resumedFromOp: last.op, resumedPassed: resumed.passed, reference: read('reference', 9).state.chain, resumedChain, identical: resumedChain === read('reference', 9).state.chain },
};
writeFileSync(SUMMARY, `${JSON.stringify(summary, null, 1)}\n`);
console.log(JSON.stringify({ deterministic, interruptIdentical: summary.interrupt.identical, allPassed: concurrent.every((r) => r.passed) && solo.passed && resumed.passed }));
