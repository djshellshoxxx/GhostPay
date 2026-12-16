// Full local E2E (anvil 31337, upstream contracts, real Groth16 proofs). Gated: REQUIRE_ANVIL=1.
// Without REQUIRE_ANVIL=1 this test is SKIPPED. A skip is not a pass: it proves nothing about the SDK.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const REQUIRED = process.env.REQUIRE_ANVIL === '1';
const OUT = join(ROOT, 'evidence', 'test-run.tmp.json');
const SKIP = REQUIRED ? false : 'REQUIRE_ANVIL!=1: local E2E not run (SKIPPED, NOT A PASS)';

test('upstream RAILGUN SDK completes a synthetic private settlement on local anvil', { skip: SKIP, timeout: 15 * 60_000 }, async () => {
  const anvil = process.env.ANVIL_BIN ?? '/home/user/tools/anvil';
  assert.ok(existsSync(anvil), `anvil binary missing at ${anvil}`);
  rmSync(OUT, { force: true });
  const child = spawn(process.execPath, ['--disable-warning=UNDICI-EHPA', 'src/e2e.mjs', '--out', OUT, '--label', 'node-test'], {
    cwd: ROOT,
    env: { ...process.env, NODE_USE_ENV_PROXY: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (d) => { stdout += d; });
  child.stderr.on('data', (d) => { stderr += d; });
  const code = await new Promise((r) => child.on('close', r));
  assert.equal(code, 0, `e2e exited ${code}\n${stdout.slice(-4000)}\n${stderr.slice(-4000)}`);
  const ev = JSON.parse(readFileSync(OUT, 'utf8'));
  assert.equal(ev.result, 'PASS');
  const failed = ev.checks.filter((c) => !c.pass);
  assert.deepEqual(failed, []);
  assert.ok(ev.checks.length >= 50, `expected the full check list, got ${ev.checks.length}`);
  assert.deepEqual(ev.proofs.map((p) => p.kind), ['transfer', 'unshield', 'transfer-multi-input']);
  for (const p of ev.proofs) assert.ok(BigInt(p.gasUsed) > 0n, `${p.kind} mined with gas`);
  assert.ok(ev.negatives.length >= 15, `negatives: ${ev.negatives.length}`);
  for (const n of ev.negatives) assert.ok(n.pass && n.stateUnchanged, `negative ${n.id}`);
  assert.equal(ev.egress.poiSentinelRequests.length, 0);
});
