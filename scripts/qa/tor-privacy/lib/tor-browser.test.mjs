import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { killProcessGroup, descendantsOf, geckodriverSpawnSpec } from './tor-browser.mjs';

// a zombie (state Z, awaiting a reaper) is dead: it holds no resources and runs nothing
const alive = (pid) => { try { const st = fs.readFileSync(`/proc/${pid}/stat`, 'utf8'); return st.slice(st.lastIndexOf(')') + 2, st.lastIndexOf(')') + 3) !== 'Z'; } catch { return false; } };

test('killProcessGroup ends a detached wrapper AND its grandchildren, including ones that ignore SIGTERM (no orphan)', async () => {
  // wrapper -> child that traps TERM (stands in for geckodriver outliving a killed strace)
  const proc = spawn('sh', ['-c', "sh -c 'trap \"\" TERM; sleep 60' & sleep 60 & wait"], { stdio: 'ignore', detached: true });
  await new Promise((r) => setTimeout(r, 400));
  const kids = descendantsOf(proc.pid); assert.ok(kids.length >= 2, `expected descendants, saw ${kids.length}`);
  await killProcessGroup(proc, { graceMs: 600 });
  await new Promise((r) => setTimeout(r, 200));
  assert.deepEqual(kids.filter(alive), [], 'no descendant of the group may survive');
  assert.equal(alive(proc.pid), false);
});
test('killProcessGroup is a no-op for an already exited child', async () => {
  const proc = spawn('true', [], { stdio: 'ignore', detached: true });
  await new Promise((r) => proc.once('exit', r));
  await killProcessGroup(proc, { graceMs: 100 });
});

test('geckodriver runs under strace -f in its OWN process group (detached), so the whole browser tree can be killed as one group', () => {
  const spec = geckodriverSpawnSpec({ install: { geckodriver: '/gd', bin: '/ff' }, stracePath: '/t/strace.txt', gdPort: 1, mPort: 2, wsPort: 3, env: {} });
  assert.equal(spec.cmd, 'strace'); assert.equal(spec.options.detached, true);
  assert.ok(spec.args.includes('-f')); assert.equal(spec.args[spec.args.indexOf('-o') + 1], '/t/strace.txt');
  assert.match(spec.args[spec.args.indexOf('-e') + 1], /connect.*sendto.*sendmsg.*sendmmsg/);
});

// pids of non-zombie processes in process group pgid (Linux /proc)
const groupMembers = (pgid) => fs.readdirSync('/proc').filter((d) => /^\d+$/.test(d)).filter((d) => {
  try { const st = fs.readFileSync(`/proc/${d}/stat`, 'utf8'); const f = st.slice(st.lastIndexOf(')') + 2).split(' '); return Number(f[2]) === pgid && f[0] !== 'Z'; } catch { return false; }
});
const LIB = path.join(path.dirname(fileURLToPath(import.meta.url)), 'tor-browser.mjs');
async function harnessWithTrackedGroup(ending) {
  // a stand-in harness: tracks a detached group (like launchBrowser does) whose member ignores SIGTERM, then ends as `ending` says
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'torqa-reap-')); const script = path.join(dir, 'h.mjs');
  fs.writeFileSync(script, `import { spawn } from 'node:child_process'; import { trackProcessGroup } from ${JSON.stringify(LIB)};
const g = spawn('sh', ['-c', "trap '' TERM INT HUP; sleep 60 & sleep 60 & wait"], { stdio: 'ignore', detached: true }); trackProcessGroup(g);
console.log(g.pid); setInterval(() => {}, 1000);
${ending === 'throw' ? "setTimeout(() => { throw new Error('harness crashed'); }, 300);" : ending === 'exit' ? 'setTimeout(() => process.exit(1), 300);' : ''}`);
  const h = spawn(process.execPath, [script], { stdio: ['ignore', 'pipe', 'ignore'] });
  const pgid = Number(await new Promise((r) => h.stdout.once('data', (d) => r(String(d).trim()))));
  const until = async (cond, ms) => { const end = Date.now() + ms; while (!cond() && Date.now() < end) await new Promise((r) => setTimeout(r, 50)); return cond(); };
  assert.ok(await until(() => groupMembers(pgid).length >= 3, 5000), 'group (sh + 2 sleeps) is running');
  const exited = new Promise((r) => h.once('exit', (c, s) => r(s ?? c)));
  if (ending.startsWith('SIG')) h.kill(ending);
  const code = await exited;
  await until(() => groupMembers(pgid).length === 0, 3000); // SIGKILL delivery is asynchronous; a survivor stays visible here
  fs.rmSync(dir, { recursive: true, force: true });
  return { pgid, code, left: groupMembers(pgid) };
}
for (const ending of ['SIGTERM', 'SIGINT', 'SIGHUP', 'throw', 'exit']) {
  test(`a tracked browser group does not outlive the harness (${ending}); the signal still terminates the harness`, async () => {
    const { pgid, code, left } = await harnessWithTrackedGroup(ending);
    try { assert.deepEqual(left, [], 'no member of the detached group may survive the harness'); } finally { try { process.kill(-pgid, 'SIGKILL'); } catch { /* gone */ } }
    if (ending.startsWith('SIG')) assert.equal(code, ending); else assert.equal(code, 1);
  });
}
