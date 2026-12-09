#!/usr/bin/env node
// Milestone F mutation runner. Applies ONE temporary financial defect at a time to production source,
// rebuilds the affected workspace (or forge artifacts), runs the oracle tests that should catch it, and
// ALWAYS restores the original bytes and rebuild in `finally`. Mutated files are never committed: the
// runner refuses to start on a dirty target file and verifies `git diff --quiet` after each restore.
//
//   node packages/financial-oracle/scripts/mutation.mjs [--only M01,M02] [--out <dir>]
// Requires: built libs, forge on PATH for Solidity mutants, ANVIL_BIN for the anvil differential.
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '../../..');
const pkg = join(root, 'packages/financial-oracle');
const args = process.argv.slice(2);
const only = args.includes('--only') ? new Set(args[args.indexOf('--only') + 1].split(',')) : null;
const outDir = args.includes('--out') ? resolve(args[args.indexOf('--out') + 1]) : join(root, 'docs/handoffs/GP-FINANCIAL-ORACLE');

const TS = (ws) => ({ cmd: 'npm', args: ['run', 'build', '-w', ws] });
const FORGE = { cmd: 'forge', args: ['build'], cwd: join(root, 'packages/contracts') };
const DIFF_TS = ['src/differential/fees.differential.test.ts', 'src/fuzz/fees.fuzz.test.ts'];
const ANVIL = ['src/differential/router.anvil.test.ts', 'src/differential/sweep.anvil.test.ts', 'src/differential/policyRouter.anvil.test.ts'];
const CROSS = ['src/differential/crossfeature.test.ts', 'src/fuzz/crossfeature.fuzz.test.ts'];

/** Each mutant: exact single-occurrence replacement in one production file. */
const MUTANTS = [
  { id: 'M01', what: 'router fee rounds up instead of down (TS)', file: 'packages/chain-adapters/src/fees.ts',
    find: 'return (gross * FEE_SCHEDULE.ROUTER_FEE_BPS) / FEE_SCHEDULE.BPS;', replace: 'return (gross * FEE_SCHEDULE.ROUTER_FEE_BPS + FEE_SCHEDULE.BPS - 1n) / FEE_SCHEDULE.BPS;', build: TS('@ghostpay/chain-adapters'), tests: DIFF_TS },
  { id: 'M02', what: 'off-by-one fee for non-dust gross (TS)', file: 'packages/chain-adapters/src/fees.ts',
    find: 'return (gross * FEE_SCHEDULE.ROUTER_FEE_BPS) / FEE_SCHEDULE.BPS;', replace: 'return (gross * FEE_SCHEDULE.ROUTER_FEE_BPS) / FEE_SCHEDULE.BPS + (gross >= 400n ? 1n : 0n);', build: TS('@ghostpay/chain-adapters'), tests: DIFF_TS },
  { id: 'M03', what: 'recipient credited one unit too much (TS net)', file: 'packages/chain-adapters/src/fees.ts',
    find: 'return gross - routerFee(gross);', replace: 'return gross - routerFee(gross) + (gross > 1000n ? 1n : 0n);', build: TS('@ghostpay/chain-adapters'), tests: [...DIFF_TS, ...CROSS] },
  { id: 'M04', what: 'missing 300 bps sponsor cap (TS)', file: 'packages/chain-adapters/src/fees.ts',
    find: 'const capped = want > cap;', replace: 'const capped = false && want > cap;', build: TS('@ghostpay/chain-adapters'), tests: DIFF_TS },
  { id: 'M05', what: 'gross-for-net truncates (no upward adjustment) (TS)', file: 'packages/chain-adapters/src/fees.ts',
    find: '  while (g - (g * FEE_SCHEDULE.ROUTER_FEE_BPS) / FEE_SCHEDULE.BPS < net) g += 1n;\n', replace: '  g -= g > 2n && g % 7n === 0n ? 1n : 0n;\n', build: TS('@ghostpay/chain-adapters'), tests: [...DIFF_TS, ...CROSS] },
  { id: 'M06', what: 'wrong maximum gross bound (TS)', file: 'packages/chain-adapters/src/fees.ts',
    find: 'export const MAX_ROUTER_GROSS: bigint = MAX_UINT256 / FEE_SCHEDULE.ROUTER_FEE_BPS;', replace: 'export const MAX_ROUTER_GROSS: bigint = MAX_UINT256 / 24n;', build: TS('@ghostpay/chain-adapters'), tests: DIFF_TS },
  { id: 'M07', what: 'gas buffer rounds down (TS)', file: 'packages/chain-adapters/src/fees.ts',
    find: 'const out = (base * (FEE_SCHEDULE.BPS + input.safetyBps) + FEE_SCHEDULE.BPS - 1n) / FEE_SCHEDULE.BPS;', replace: 'const out = (base * (FEE_SCHEDULE.BPS + input.safetyBps)) / FEE_SCHEDULE.BPS;', build: TS('@ghostpay/chain-adapters'), tests: DIFF_TS },
  { id: 'M08', what: 'decimal scaling off by one digit (web parseUnits)', file: 'apps/web/src/lib/format.ts',
    find: "return BigInt(whole) * 10n ** BigInt(decimals) + BigInt(frac.padEnd(decimals, '0') || '0');", replace: "return BigInt(whole) * 10n ** BigInt(decimals) + BigInt(frac.padEnd(decimals, '0').slice(0, Math.max(0, decimals - 1)) || '0');", build: null, tests: ['src/differential/decimal.differential.test.ts', 'src/fuzz/decimal.fuzz.test.ts'] },
  { id: 'M09', what: 'duplicate settlement credit: router duplicates kept (TS)', file: 'packages/chain-adapters/src/payments.ts',
    find: '      if (routerLogs.has(log)) continue;\n', replace: '', build: TS('@ghostpay/chain-adapters'), tests: ['src/fuzz/ledger.fuzz.test.ts'] },
  { id: 'M10', what: 'authorization binding ignores calldata fields (TS preview check)', file: 'packages/chain-adapters/src/router.ts',
    find: '    if (!sameValue(p[k], a[k])) return fail(\'PREVIEW_MISMATCH\', `field ${k}`);\n', replace: '', build: TS('@ghostpay/chain-adapters'), tests: CROSS },
  { id: 'M11', what: 'partial payment accepted as a match (reconciliation)', file: 'packages/ux-vault/src/reconciliation-portable.ts',
    find: '    invoice.expectedNetMinorUnits === record.amountMinorUnits &&', replace: '    BigInt(invoice.expectedNetMinorUnits) >= BigInt(record.amountMinorUnits) &&', build: TS('@ghostpay/ux-vault'), tests: CROSS },
  { id: 'S01', what: 'contract fee rounds up (Solidity)', file: 'packages/contracts/src/GhostPayRouter.sol',
    find: '        fee = gross * FEE_BPS / BPS;', replace: '        fee = (gross * FEE_BPS + BPS - 1) / BPS;', build: FORGE, tests: ANVIL },
  { id: 'S02', what: 'contract FEE_BPS 26 (Solidity)', file: 'packages/contracts/src/GhostPayRouter.sol',
    find: '    uint256 public constant FEE_BPS = 25;', replace: '    uint256 public constant FEE_BPS = 26;', build: FORGE, tests: ANVIL },
  { id: 'S03', what: 'sweep relayer accepts fee == amount (Solidity)', file: 'packages/contracts/src/GhostPaySweepRelayer.sol',
    find: '        if (s.amount <= s.fee) revert InvalidAmount();', replace: '        if (s.amount < s.fee) revert InvalidAmount();', build: FORGE, tests: ['src/differential/sweep.anvil.test.ts'] },
  { id: 'S04', what: 'policy router fee rounds up (Solidity)', file: 'packages/contracts/src/GhostPayPolicyRouter.sol',
    find: '        fee = gross * FEE_BPS / BPS;', replace: '        fee = (gross * FEE_BPS + BPS - 1) / BPS;', build: FORGE, tests: ['src/differential/policyRouter.anvil.test.ts'] },
  { id: 'M12', what: 'receipt binding accepts an overpaid seller amount (web)', file: 'apps/web/src/lib/receipts.ts',
    find: '  if (match.metadata.netAmount !== expected) throw', replace: '  if (match.metadata.netAmount < expected) throw', build: null, tests: CROSS },
];

function run(cmd, argv, cwd, env = {}) {
  const t0 = Date.now();
  const r = spawnSync(cmd, argv, { cwd, env: { ...process.env, ...env }, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return { status: r.status, ms: Date.now() - t0, tail: `${r.stdout ?? ''}${r.stderr ?? ''}`.split('\n').filter((l) => /Tests |Test Files|FAIL|×|Error/.test(l)).slice(-6).join(' | ') };
}

function build(b) {
  if (b === null) return { status: 0 };
  return run(b.cmd, b.args, b.cwd ?? root);
}

function clean(file) {
  return spawnSync('git', ['diff', '--quiet', '--', file], { cwd: root }).status === 0;
}

const results = [];
for (const m of MUTANTS) {
  if (only !== null && !only.has(m.id)) continue;
  const path = join(root, m.file);
  if (!clean(m.file)) throw new Error(`${m.file} is dirty before ${m.id}; refusing to mutate`);
  const original = readFileSync(path, 'utf8');
  const count = original.split(m.find).length - 1;
  if (count !== 1) {
    results.push({ id: m.id, what: m.what, status: 'NOT RUN', reason: `find text occurs ${count} times` });
    continue;
  }
  let rec;
  try {
    writeFileSync(path, original.replace(m.find, m.replace));
    const b = build(m.build);
    if (b.status !== 0) rec = { status: 'NOT RUN', reason: `mutant build failed: ${b.tail}` };
    else {
      const t = run('npx', ['vitest', 'run', ...m.tests, '--coverage=false'], pkg, { REQUIRE_ANVIL: '1' });
      rec = { status: t.status === 0 ? 'SURVIVED' : 'DETECTED', ms: t.ms, evidence: t.tail };
    }
  } finally {
    writeFileSync(path, original);
    const rb = build(m.build);
    if (rb.status !== 0 || !clean(m.file)) throw new Error(`restore of ${m.file} after ${m.id} failed; fix before continuing`);
  }
  results.push({ id: m.id, what: m.what, file: m.file, tests: m.tests, ...rec });
  console.log(`${m.id} ${rec.status} ${m.what}`);
}
mkdirSync(outDir, { recursive: true });
const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
writeFileSync(join(outDir, 'mutation-results.json'), `${JSON.stringify({ head, ranAt: new Date().toISOString(), results }, null, 2)}\n`);
