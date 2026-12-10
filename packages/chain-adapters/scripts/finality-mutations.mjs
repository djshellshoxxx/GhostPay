#!/usr/bin/env node
// Controlled mutation check for the finality assessment and its wallet-attempt integration. Each mutation is applied
// to the source in place, the focused suites run, and the original text is always written back (finally). A mutation
// counts as killed when the suites fail. One survivor is expected: "cancel not checked after a read" is an equivalent
// mutant, because the next read's check, every catch path and the check before returning raise the same cancel and no
// request is sent; removing the check before a read lets a request leave after a cancel and is killed. Run from root:
//   node packages/chain-adapters/scripts/finality-mutations.mjs [--json out.json]
// The web suite imports chain-adapters from dist, so web mutations target apps/web source only.
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const root = resolve(import.meta.dirname, '../../..');
const FIN = 'packages/chain-adapters/src/finality.ts';
const ATT = 'apps/web/src/lib/attemptStatus.ts';

const mutations = [
  ['chain id check removed', FIN, "if (client.chainId !== policy.chainId) fail('CHAIN_MISMATCH', 'client and finality policy target different chains');\n  const { signal }", 'const { signal }'],
  ['marker coverage off by one', FIN, 'm !== null && m.number >= n;', 'm !== null && m.number > n;'],
  ['final without finalized marker', FIN, "protocol === 'finalized' ? 'final' : 'accepted'", "protocol !== 'unavailable' ? 'final' : 'accepted'"],
  ['second block read ignored', FIN, "if (await hashAt(n) !== first) throw new Unknown('changed-during-read');", 'await hashAt(n);'],
  ['reorged from a single read', FIN, "throw new Unknown(await hashAt(n) === first ? 'reorged' : 'changed-during-read');", "throw new Unknown('reorged');"],
  ['covering marker not cross-checked', FIN, "if (covering !== null && markerSeen !== undefined && markerSeen !== covering.hash) throw new Unknown('marker-contradiction');", ''],
  ['combine accepts any required depth', FIN, "if (!Number.isSafeInteger(a.requiredDepth) || a.requiredDepth < 1) return false;", ''],
  ['combine accepts forged assessments', FIN, "if (!wellFormed(a)) fail('INVALID_INPUT', 'not an assessment produced by assessInclusion');", ''],
  ['no cancel check before a read', FIN, '  const step = async <T>(read: () => Promise<T>): Promise<T> => {\n    signal?.throwIfAborted();', '  const step = async <T>(read: () => Promise<T>): Promise<T> => {'],
  ['both cancel checks around a read removed', FIN, '    signal?.throwIfAborted();\n    try {\n      const value = await read();\n      signal?.throwIfAborted();\n      return value;', '    try {\n      const value = await read();\n      return value;'],
  ['combine picks the strongest status', FIN, '< STATUS_RANK[weakest.status as keyof typeof STATUS_RANK]', '> STATUS_RANK[weakest.status as keyof typeof STATUS_RANK]'],
  ['missing finalized tag counted as finalized', FIN, "fin === null ? 'unavailable'", "fin === null ? 'finalized'"],
  ['head plausibility removed', FIN, "if (head > MAX_PLAUSIBLE_HEAD) throw new Unknown('implausible-head');", ''],
  ['cancel not checked after a read', FIN, 'const value = await read();\n      signal?.throwIfAborted();', 'const value = await read();'],
  ['across stops at a reorged answer', FIN, "if (a.status === 'unknown') break;", "if (a.status === 'unknown' || a.status === 'reorged') break;"],
  ['provider disagreement accepted', FIN, "if (reorged > 0) return unknownOf(first.inclusion, policy, 'providers-disagree');", ''],
  ['marker hash conflict ignored', FIN, 'if (m !== null && m.number === n && m.hash !== inc.blockHash)', 'if (m !== null && m.number === n && m.hash === `0x${"z".repeat(64)}`)'],
  ['skewed finalized marker kept', FIN, 'if (fin !== null && fin.number > head) {', 'if (fin !== null && fin.number > head + 1_000_000n) {'],
  ['depth threshold off by one', FIN, 'confirmations >= BigInt(policy.depth)', 'confirmations > BigInt(policy.depth)'],
  ['combine keeps the largest depth', FIN, 'if (a.confirmations < confirmations)', 'if (a.confirmations > confirmations)'],
  ['attempt: stale block read believed over tx and receipt', ATT, "if (finality.status === 'reorged') return sameBlock ? unusable() : undefined;", "if (finality.status === 'reorged') return undefined;"],
  ['attempt: unknown finality accepted', ATT, "if (finality.status === 'unknown') return unusable();", ''],
  ['attempt: receipt hash binding removed', ATT, "if (typeof o['transactionHash'] !== 'string' || o['transactionHash'].toLowerCase() !== hash) return unusable();", ''],
];

const suites = {
  [FIN]: { cwd: 'packages/chain-adapters', args: ['vitest', 'run', 'src/finality.test.ts', 'src/finality.fuzz.test.ts', 'src/finality.stress.test.ts', '--coverage=false'] },
  [ATT]: { cwd: 'apps/web', args: ['vitest', 'run', 'src/lib/attemptStatus.test.ts', '--coverage=false'] },
};

const results = [];
for (const [name, file, from, to] of mutations) {
  const path = resolve(root, file);
  const original = readFileSync(path, 'utf8');
  if (original.split(from).length !== 2) throw new Error(`mutation "${name}": anchor not found exactly once`);
  let killed;
  try {
    writeFileSync(path, original.replace(from, to));
    const suite = suites[file];
    try {
      execFileSync('npx', suite.args, { cwd: resolve(root, suite.cwd), stdio: 'pipe', env: { ...process.env, FINALITY_STRESS_OPS: '2000' } });
      killed = false;
    } catch {
      killed = true;
    }
  } finally {
    writeFileSync(path, original);
  }
  results.push({ name, file, killed });
  console.log(`${killed ? 'KILLED  ' : 'SURVIVED'} ${name}`);
}
const out = process.argv.indexOf('--json');
if (out > 0) writeFileSync(process.argv[out + 1], `${JSON.stringify({ results, killed: results.filter((r) => r.killed).length, total: results.length }, null, 2)}\n`);
if (results.some((r) => !r.killed)) process.exitCode = 1;
