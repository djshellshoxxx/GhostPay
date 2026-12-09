#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { diagnosticContext, redactDiagnostics } from './redact.mjs';
import { ReplayArgsError, validateReplayArgs } from './replay-args.mjs';
import { resolveReplayLaunch } from './replay-launch.mjs';
import { captureBrowserRun } from './diagnostics.mjs';
import { finalExitCode, verifyResultsDir } from './results.mjs';

const root = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const config = fileURLToPath(new URL('./replay-browser.config.mts', import.meta.url));
const require = createRequire(resolve(root, 'apps/web/package.json'));
const context = diagnosticContext();

function browserVersion(name) {
  let managedExecutablePath;
  try {
    managedExecutablePath = require('playwright')[name].executablePath();
  } catch { /* Missing dependency is also refused before starting the replay. */ }
  let selection;
  try { selection = resolveReplayLaunch(name, { managedExecutablePath }); }
  catch { return { executable: null, version: 'unavailable' }; }
  const executable = selection.executablePath;
  const result = spawnSync(executable, ['--version'], { encoding: 'utf8', timeout: 5_000 });
  const output = redactDiagnostics(`${result.stdout ?? ''} ${result.stderr ?? ''}`, 220, context).trim();
  return {
    executable: redactDiagnostics(executable, 220, context),
    source: selection.source,
    version: result.status === 0 ? output || 'unknown' : `unavailable (${result.error?.code ?? result.status ?? 'launch-error'})`,
    ...(result.status === 0 || !output ? {} : { versionCheckOutput: output }),
  };
}

function processTree(rootPid) {
  if (process.platform !== 'linux') return { supported: false, processes: [] };
  const pending = [rootPid];
  const seen = new Set();
  const processes = [];
  while (pending.length && seen.size < 256) {
    const pid = pending.pop();
    if (!pid || seen.has(pid)) continue;
    seen.add(pid);
    try {
      const status = readFileSync(`/proc/${pid}/status`, 'utf8');
      const name = status.match(/^Name:\s*(.+)$/m)?.[1] ?? 'unknown';
      const ppid = Number(status.match(/^PPid:\s*(\d+)$/m)?.[1] ?? 0);
      const rssKb = Number(status.match(/^VmRSS:\s*(\d+)\s+kB$/m)?.[1] ?? 0);
      const virtualKb = Number(status.match(/^VmSize:\s*(\d+)\s+kB$/m)?.[1] ?? 0);
      processes.push({ pid, ppid, name, rssKb, virtualKb });
      const children = readFileSync(`/proc/${pid}/task/${pid}/children`, 'utf8').trim();
      if (children) pending.push(...children.split(/\s+/).map(Number));
    } catch {
      // A child can exit between enumerating it and reading /proc; the next sample covers live processes.
    }
  }
  return { supported: true, processes, totalRssKb: processes.reduce((sum, item) => sum + item.rssKb, 0) };
}

/** Refuse unusable arguments before anything is created or launched: exit 2, nothing on disk. */
function validatedArguments() {
  try {
    return validateReplayArgs(process.argv.slice(2));
  } catch (error) {
    if (!(error instanceof ReplayArgsError)) throw error;
    process.stderr.write(`STRESS replay-args-invalid ${JSON.stringify({ flag: error.flag, reason: error.reason })}\n`);
    return undefined;
  }
}

async function main() {
  const forwarded = validatedArguments();
  if (forwarded === undefined) return 2;
  const args = ['test', '--config', config, ...forwarded];
  const listOnly = forwarded.includes('--list');
  // An empty variable is unset; resolving '' would claim the current directory.
  const resultsDir = resolve(process.env.GHOSTPAY_RESULTS_DIR || 'stress-results');
  const expectedPlaywrightVersion = JSON.parse(readFileSync(resolve(root, 'apps/web/package.json'), 'utf8')).devDependencies['@playwright/test'];
  let installedPlaywright;
  try {
    installedPlaywright = require('playwright/package.json');
  } catch {
    installedPlaywright = undefined;
  }
  const debug = process.env.DEBUG ? `${process.env.DEBUG},pw:browser*` : 'pw:browser*';
  const childStatus = await captureBrowserRun({
    resultsDir,
    redactionContext: context,
    // The child leads its own process group so an interrupt also stops the web server and browsers it started.
    processGroup: process.platform !== 'win32',
    // Playwright tears down its web server on SIGINT but not on SIGTERM/SIGHUP.
    gracefulSignal: 'SIGINT',
    browserMetadata: function* () {
      for (const name of ['chromium', 'firefox', 'webkit']) {
        yield {
          type: 'browser', name,
          playwrightVersion: installedPlaywright?.version ?? 'unavailable',
          expectedPlaywrightVersion,
          ...browserVersion(name),
        };
      }
    },
    sampleProcesses: processTree,
    spawnChild: () => {
      if (!installedPlaywright) throw Object.assign(new Error('missing Playwright'), { code: 'PLAYWRIGHT_MISSING' });
      if (installedPlaywright.version !== expectedPlaywrightVersion) {
        throw Object.assign(new Error('Playwright version mismatch'), { code: 'PLAYWRIGHT_VERSION_MISMATCH' });
      }
      const packagePath = require.resolve('playwright/package.json');
      const bin = typeof installedPlaywright.bin === 'string' ? installedPlaywright.bin : installedPlaywright.bin?.playwright;
      if (!bin) throw Object.assign(new Error('missing Playwright CLI entry'), { code: 'PLAYWRIGHT_CLI_MISSING' });
      return spawn(process.execPath, [resolve(dirname(packagePath), bin), ...args], {
        cwd: root,
        env: { ...process.env, DEBUG: debug, GHOSTPAY_RESULTS_DIR: resultsDir },
        stdio: ['inherit', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
      });
    },
  });
  // A zero child status is not enough: the fsynced evidence must prove a complete run. A discovery-only run executes nothing.
  const verification = childStatus === 0 && !listOnly ? verifyResultsDir(resultsDir, { allowSkipped: true }) : undefined;
  if (listOnly && childStatus === 0) {
    process.stderr.write('STRESS discovery-only {"executed":0}\n');
  } else if (verification) {
    const { verdict, reasons, counts } = verification;
    process.stderr.write(`STRESS results-${verification.ok ? 'verified' : 'verification-failed'} ${JSON.stringify({ verdict, reasons, counts })}\n`);
  }
  return finalExitCode({ childCode: childStatus, listOnly, verification });
}

process.exitCode = await main();
