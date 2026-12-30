// Spawns a port/recovery evidence runner (src/port-e2e.mjs, src/port-recovery-e2e.mjs) for node:test files.
// The runner exits the process explicitly (engine timers, DEVIATIONS S7), so it runs as a child, not in-process.
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { anvilBin } from './anvil.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** @returns {Promise<{code:number|null, stdout:string, stderr:string, ev:object|null, anvilPresent:boolean}>} */
export async function runEvidenceChild(script, out, label) {
  const anvil = anvilBin();
  if (anvil === null) return { code: null, stdout: '', stderr: 'anvil binary missing (set ANVIL_BIN or put anvil on PATH)', ev: null, anvilPresent: false };
  const before = existsSync(out) ? readFileSync(out, 'utf8') : null;
  const child = spawn(process.execPath, ['--disable-warning=UNDICI-EHPA', script, '--out', out, '--label', label], {
    cwd: ROOT, env: { ...process.env, NODE_USE_ENV_PROXY: '1' }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (d) => { stdout += d; });
  child.stderr.on('data', (d) => { stderr += d; });
  const code = await new Promise((r) => child.on('close', r));
  const after = existsSync(out) ? readFileSync(out, 'utf8') : null;
  return { code, stdout, stderr, ev: after !== null && after !== before ? JSON.parse(after) : null, anvilPresent: true };
}
