#!/usr/bin/env node
// Mutation controls for the SecretBox browser and Node suites. Each mutant breaks one safeguard in a THROWAWAY copy under
// `.mutants/` (git-ignored, deleted afterwards); the working tree sources are never modified. A mutant is "killed" when the
// suite exits non-zero. Usage (from packages/secret-box, after `npm run build` is not required):
//   PLAYWRIGHT_BROWSERS_PATH=... node scripts/mutation-controls.mjs [--browser=chromium|firefox|webkit|none] [--only=M1,M2]
// Prints a JSON report; writes it to SECRETBOX_MUTATION_REPORT when set.
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const pkg = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const arg = (name, dflt) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? dflt;
const browser = arg('browser', 'chromium');
const only = arg('only', '')?.split(',').filter(Boolean);

const MUTANTS = [
  { id: 'M01-clone-leaks-bytes', file: 'secretBox.ts', find: 'STATE.set(this, { bytes, label });', replace: 'STATE.set(this, { bytes, label });\n    (this as unknown as { leak: Uint8Array }).leak = bytes;' },
  { id: 'M02-json-does-not-throw', file: 'secretBox.ts', find: "throw new SecretBoxError('SERIALIZE', 'a SecretBox must not be serialized');", replace: 'return undefined as never;' },
  { id: 'M03-string-path-prints-bytes', file: 'secretBox.ts', find: 'return `[SecretBox ${this.label} redacted]`;', replace: 'return `[SecretBox ${Array.from(live(this)).join(\',\')} redacted]`;' },
  { id: 'M04-use-does-not-wipe-copy', file: 'secretBox.ts', find: '      return r;\n    } finally {\n      wipe(copy);', replace: '      return r;\n    } finally {\n      void copy;' },
  { id: 'M05-useAsync-does-not-wipe-copy', file: 'secretBox.ts', find: '      return await fn(copy);\n    } finally {\n      wipe(copy);', replace: '      return await fn(copy);\n    } finally {\n      void copy;' },
  { id: 'M06-use-lends-internal-buffer', file: 'secretBox.ts', find: 'const copy = live(this).slice();\n    try {\n      const r = fn(copy);', replace: 'const copy = live(this);\n    try {\n      const r = fn(copy);' },
  { id: 'M07-take-leaves-box-live', file: 'secretBox.ts', find: 'stateOf(this).bytes = null;\n    return b;', replace: 'return b;' },
  { id: 'M08-dispose-does-not-wipe', file: 'secretBox.ts', find: 'wipe(s.bytes);\n    s.bytes = null;', replace: 's.bytes = null;' },
  { id: 'M09-guard-skips-nested-values', file: 'secretBox.ts', find: 'walk(d.value, depth + 1);', replace: 'void d;' },
  { id: 'M10-scope-close-skips-buffer-wipe', file: 'scope.ts', find: '      try {\n        wipe(b);', replace: '      try {\n        void b;' },
  { id: 'M11-withScope-no-close-on-throw', file: 'scope.ts', find: '  } catch (e) {\n    closeQuietly(scope);\n    throw e;\n  }\n  scope.close();\n  return result;\n}\n\n/** Closes while', replace: '  } catch (e) {\n    throw e;\n  }\n  scope.close();\n  return result;\n}\n\n/** Closes while' },
  { id: 'M12-use-leaves-async-rejection-unhandled', file: 'secretBox.ts', find: 'r.then(undefined, noop);', replace: 'void r;' },
  { id: 'M13-closed-scope-track-keeps-bytes', file: 'scope.ts', find: 'if (this.closed) {\n      wipe(buffer);\n      throw', replace: 'if (this.closed) {\n      throw' },
  { id: 'M14-copyOf-never-wipes-source', file: 'secretBox.ts', find: 'if (opts.wipeSource !== false) wipe(source);', replace: 'void source;' },
];

const sh = (cmd, args, opts = {}) => spawnSync(cmd, args, { cwd: pkg, encoding: 'utf8', ...opts });
const base = join(pkg, '.mutants');
const results = [];

function lanes(dir, id, port) {
  // Node lane: the package's own vitest suites (unit, killers, fuzz, stress) against the mutated sources.
  const node = sh('npx', ['vitest', 'run', '--root', dir, '--reporter=dot', '--coverage.enabled=false'], { env: { ...process.env, CI: '1' } });
  let browserCode = 'skipped';
  if (browser !== 'none') {
    const b = sh('npx', ['playwright', 'test', '-c', 'playwright.config.ts', `--project=${browser}`, '--reporter=dot'], {
      env: { ...process.env, SECRETBOX_DIST: join(dir, 'dist'), SECRETBOX_BROWSER_PORT: String(port) },
    });
    browserCode = b.status;
    var browserFailed = /(\d+) failed/.exec(`${b.stdout}${b.stderr}`)?.[1] ?? '0';
  }
  const plain = `${node.stdout}${node.stderr}`.replace(/\x1b\[[0-9;]*m/g, '');
  const nodeFailed = /Tests\s+(\d+) failed/.exec(plain)?.[1] ?? (node.status === 0 ? '0' : 'not-reported');
  const unhandled = /Unhandled (?:Rejection|Error)/i.test(plain);
  return { nodeExit: node.status, nodeSignal: node.signal, nodeUnhandledErrors: unhandled, nodeFailedTests: nodeFailed, browserExit: browserCode, browserFailedTests: browser === 'none' ? 'n/a' : browserFailed };
}

function prepare(id, mutant) {
  const dir = join(base, id);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  cpSync(join(pkg, 'src'), join(dir, 'src'), { recursive: true });
  if (mutant) {
    const p = join(dir, 'src', mutant.file);
    const src = readFileSync(p, 'utf8');
    const n = src.split(mutant.find).length - 1;
    if (n !== 1) throw new Error(`${id}: pattern matched ${n} times (expected exactly 1); the mutant is stale`);
    writeFileSync(p, src.replace(mutant.find, () => mutant.replace));
  }
  // Compile the (mutated) sources for the browser lane. Type errors in a mutant do not block emit.
  sh('npx', ['tsc', join(dir, 'src/index.ts'), '--outDir', join(dir, 'dist'), '--target', 'ES2022', '--module', 'ESNext', '--moduleResolution', 'bundler', '--lib', 'ES2022,DOM', '--skipLibCheck', '--types', 'node']);
  return dir;
}

try {
  let port = 4900;
  const baseline = lanes(prepare('baseline', undefined), 'baseline', port++);
  const baselineOk = baseline.nodeExit === 0 && (browser === 'none' || baseline.browserExit === 0);
  results.push({ id: 'baseline (unmutated control)', expected: 'pass', ...baseline, verdict: baselineOk ? 'PASS (control valid)' : 'FAIL (control invalid)' });
  if (baselineOk) {
    for (const m of MUTANTS.filter((x) => only.length === 0 || only.some((o) => x.id.startsWith(o)))) {
      const r = lanes(prepare(m.id, m), m.id, port++);
      const killedNode = r.nodeExit !== 0;
      const killedBrowser = browser === 'none' ? null : r.browserExit !== 0;
      results.push({ id: m.id, expected: 'killed', ...r, killedByNode: killedNode, killedByBrowser: killedBrowser, verdict: killedNode || killedBrowser ? 'KILLED' : 'SURVIVED' });
    }
  }
} finally {
  rmSync(base, { recursive: true, force: true });
}

const report = { browser, mutants: results.length - 1, killed: results.filter((r) => r.verdict === 'KILLED').length, survived: results.filter((r) => r.verdict === 'SURVIVED').map((r) => r.id), results };
const text = `${JSON.stringify(report, null, 2)}\n`;
if (process.env['SECRETBOX_MUTATION_REPORT']) writeFileSync(process.env['SECRETBOX_MUTATION_REPORT'], text);
process.stdout.write(text);
process.exit(report.survived.length === 0 && results[0].verdict.startsWith('PASS') ? 0 : 1);
