#!/usr/bin/env node
// GP-ZK-FINAL mutation campaign (qualification harness, not production code).
//
// Applies ONE source mutation at a time inside an isolated git worktree (never this working tree), runs the
// owning package's tests, records killed/survived, then restores the file with `git checkout` and checks the
// worktree is clean before the next mutant. Escalation: a mutant that survives the fast tier is re-run against
// the slow tier (real circuits / fuzz / invariant runs). Circuit mutants are recompiled into a temporary build
// dir and checked by the package's witness tests AND by witness-tamper.mjs (independent R1CS evaluator).
//
// Usage: node scripts/zk-qualification/mutation.mjs [--only id1,id2] [--out file] [--keep-worktree]
import { spawnSync, execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SCRATCH = process.env.ZKQ_SCRATCH ?? join(ROOT, '..', '.zkq-scratch');
const WT = join(SCRATCH, 'mut-wt');
const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, arr) => (a.startsWith('--') ? [...acc, [a.slice(2), arr[i + 1] ?? '']] : acc), []));
const ONLY = args.only ? new Set(args.only.split(',')) : null;
const OUT = args.out ?? join(ROOT, 'docs/qualification/gp-zk-final/evidence/mutation.json');
const POOL_PKGS = ['packages/pool-sdk', 'packages/pool-prover', 'packages/pool-contracts', 'packages/pool-circuits'];

const SDK = 'packages/pool-sdk/src';
const PRV = 'packages/pool-prover/src';
const SOL = 'packages/pool-contracts/src/GhostPayShieldedPool.sol';
const CIR = 'packages/pool-circuits/circuits';

/** Every mutant: exact-once `from` -> `to` in `file`. `intent` is the property the mutation breaks. */
const MUTANTS = [
  // pool-sdk: payment lifecycle, fees, context binding, recovery, storage, derivation.
  { id: 'sdk-spent-check-removed', pkg: 'sdk', file: `${SDK}/flows.ts`, from: "if (note.spent === true || a.synced.isSpent(nullifierHash(note.nullifier))) fail('NOTE_SPENT'", to: "if (false) fail('NOTE_SPENT'", intent: 'no double spend (client refuses spent note)' },
  { id: 'sdk-synced-spent-ignored', pkg: 'sdk', file: `${SDK}/flows.ts`, from: 'if (note.spent === true || a.synced.isSpent(nullifierHash(note.nullifier)))', to: 'if (note.spent === true)', intent: 'stale local note spent on chain (cross-tab) refused' },
  { id: 'sdk-fee-cap-off-by-one', pkg: 'sdk', file: `${SDK}/flows.ts`, from: 'if (fee > maxFee(a.withdrawnValue, maxBps) || fee > a.withdrawnValue)', to: 'if (fee > maxFee(a.withdrawnValue, maxBps) + 1n || fee > a.withdrawnValue)', intent: 'fee never exceeds the contract cap' },
  { id: 'sdk-context-not-reduced', pkg: 'sdk', file: `${SDK}/withdrawal.ts`, from: 'return BigInt(keccak256(data)) % SNARK_SCALAR_FIELD;', to: 'return BigInt(keccak256(data));', intent: 'context = keccak % p (binds proof to withdrawal)' },
  { id: 'sdk-withdrawn-gt-value', pkg: 'sdk', file: `${SDK}/inputs.ts`, from: "if (a.withdrawnValue > note.value) fail('INVALID_INPUT'", to: "if (false) fail('INVALID_INPUT'", intent: 'no value creation (withdrawn <= note value)' },
  { id: 'sdk-store-leafindex-bound', pkg: 'sdk', file: `${SDK}/store.ts`, from: 'leafIndex < 0 || leafIndex >= 2 ** MAX_TREE_DEPTH)', to: 'leafIndex < 0)', intent: 'store rejects out-of-range leaf index' },
  { id: 'sdk-store-value-bound', pkg: 'sdk', file: `${SDK}/store.ts`, from: 'if (!isCanonicalBoundedDecimal(value, MAX_VALUE) ||', to: 'if (!isCanonicalBoundedDecimal(value, SNARK_SCALAR_FIELD - 1n) ||', intent: 'store rejects note value above MAX_VALUE' },
  { id: 'sdk-sync-prior-chain', pkg: 'sdk', file: `${SDK}/sync.ts`, from: 'if (st.chainId !== chainId || st.pool !== getAddress(pool))', to: 'if (st.pool !== getAddress(pool))', intent: 'incremental sync refuses state from another chain' },
  { id: 'sdk-recover-wrong-chain', pkg: 'sdk', file: `${SDK}/sync.ts`, from: "if (chainId !== st.chainId) fail('WRONG_CHAIN'", to: "if (false) fail('WRONG_CHAIN'", intent: 'recovery mirror bound to chain' },
  { id: 'sdk-recover-ragequit-ignored', pkg: 'sdk', file: `${SDK}/recover.ts`, from: 'const spent = w !== undefined || ragequit.has(c) ||', to: 'const spent = w !== undefined || false ||', intent: 'recovery marks ragequit notes spent' },
  { id: 'sdk-nullifier-hash-domain', pkg: 'sdk', file: `${SDK}/notes.ts`, from: 'return poseidonT2(nullifier);', to: 'return poseidonT3(nullifier, 0n);', intent: 'nullifierHash = Poseidon1(nullifier) (circuit parity)' },
  { id: 'sdk-derivation-salt', pkg: 'sdk', file: `${SDK}/notes.ts`, from: "const SALT = new TextEncoder().encode('ghostpay/shielded-pool/v1');", to: "const SALT = new TextEncoder().encode('ghostpay/shielded-pool/v2');", intent: 'note derivation is stable (seed-only recovery)' },
  // pool-prover: artifact integrity, output binding, fail-closed verify.
  { id: 'prv-zkey-hash-skipped', pkg: 'prv', file: `${PRV}/prover.ts`, from: "if (!sameHex(bytesToHex(sha256(zkey)), zkeyHash)) throw new ProverError('ARTIFACT_HASH'", to: "if (false) throw new ProverError('ARTIFACT_HASH'", intent: 'proving key pinned by sha256' },
  { id: 'prv-signals-binding-skipped', pkg: 'prv', file: `${PRV}/prover.ts`, from: 'if (expectedList[i] !== publicSignalsSnap[i]) {', to: 'if (false) {', intent: 'prover output bound to requested public signals' },
  { id: 'prv-verify-truthy', pkg: 'prv', file: `${PRV}/prover.ts`, from: 'return (await engine.verify(vkey, signals, owned)) === true;', to: 'return Boolean(await engine.verify(vkey, signals, owned));', intent: 'verify fails closed on non-boolean engine output' },
  { id: 'prv-verify-field-check', pkg: 'prv', file: `${PRV}/prover.ts`, from: "if (owned === undefined || !isDecimalVector(signals, PUBLIC_SIGNAL_COUNT[kind], SCALAR_FIELD) || !isProof(owned)) return false;", to: 'if (owned === undefined) return false;', intent: 'verify rejects non-canonical signals / malformed proofs' },
  // pool-contracts: settlement authority.
  { id: 'sol-double-spend', pkg: 'sol', file: SOL, from: 'if (_spent[nullifierHash]) revert NullifierSpent();', to: 'if (false) revert NullifierSpent();', intent: 'no double spend (nullifier set)' },
  { id: 'sol-fee-cap-plus-one', pkg: 'sol', file: SOL, from: 'if (w.relayerFee > value * MAX_RELAYER_FEE_BPS / PoolConstants.BPS) revert FeeTooHigh();', to: 'if (w.relayerFee > value * MAX_RELAYER_FEE_BPS / PoolConstants.BPS + 1) revert FeeTooHigh();', intent: 'relayer fee cap exact' },
  { id: 'sol-feeto-self', pkg: 'sol', file: SOL, from: '(w.feeTo == address(0) || w.feeTo == address(this))', to: '(w.feeTo == address(0))', intent: 'fee cannot be routed back into the pool' },
  { id: 'sol-root-window', pkg: 'sol', file: SOL, from: 'return s != 0 && _tree.size - s < ROOT_HISTORY_SIZE;', to: 'return s != 0 && _tree.size - s <= ROOT_HISTORY_SIZE;', intent: 'root history window exactly 64' },
  { id: 'sol-context-unchecked', pkg: 'sol', file: SOL, from: '!= uint256(keccak256(abi.encode(w, SCOPE))) % PoolConstants.SNARK_SCALAR_FIELD\n        ) {\n            revert ContextMismatch();', to: '!= uint256(keccak256(abi.encode(w, SCOPE))) % PoolConstants.SNARK_SCALAR_FIELD && false\n        ) {\n            revert ContextMismatch();', intent: 'no recipient/fee substitution (context binding)' },
  { id: 'sol-ragequit-any-caller', pkg: 'sol', file: SOL, from: 'if (depositor == address(0) || depositor != msg.sender) revert NotDepositor();', to: 'if (depositor == address(0)) revert NotDepositor();', intent: 'only the depositor may ragequit' },
  { id: 'sol-deadline-unchecked', pkg: 'sol', file: SOL, from: 'if (block.timestamp > w.deadline) revert Expired();', to: 'if (false) revert Expired();', intent: 'expired withdrawal refused' },
  { id: 'sol-relayer-unchecked', pkg: 'sol', file: SOL, from: 'if (w.relayer != address(0) && msg.sender != w.relayer) revert InvalidRelayer();', to: 'if (false) revert InvalidRelayer();', intent: 'only the named relayer submits' },
  { id: 'sol-recipient-self', pkg: 'sol', file: SOL, from: 'if (w.recipient == address(0) || w.recipient == address(this)) revert InvalidRecipient();', to: 'if (w.recipient == address(0)) revert InvalidRecipient();', intent: 'recipient cannot be the pool' },
  { id: 'sol-unknown-root', pkg: 'sol', file: SOL, from: 'if (!_isKnownRoot(p.stateRoot())) revert UnknownStateRoot();', to: 'if (false) revert UnknownStateRoot();', intent: 'proof must use a known state root' },
  { id: 'sol-deposit-cap', pkg: 'sol', file: SOL, from: 'if (value > MAX_DEPOSIT) revert DepositCapExceeded();', to: 'if (value > MAX_DEPOSIT + 1) revert DepositCapExceeded();', intent: 'deposit cap exact' },
  { id: 'sol-ragequit-commitment', pkg: 'sol', file: SOL, from: 'if (!_tree.has(commitment)) revert InvalidCommitment();', to: 'if (false) revert InvalidCommitment();', intent: 'ragequit only for inserted commitments' },
  { id: 'sol-asp-disabled-root', pkg: 'sol', file: SOL, from: 'if (publisher != address(0) || aspRoot != 0 || p.aspTreeDepth() != 0) {', to: 'if (publisher != address(0)) {', intent: 'ASP-disabled proofs carry zero ASP signals' },
  // pool-circuits: soundness constraints (recompiled per mutant).
  { id: 'cir-remaining-range', pkg: 'cir', file: `${CIR}/withdraw.circom`, from: 'remainingBits.in <== remainingValue;', to: 'remainingBits.in <== 0;', intent: 'no value creation (remaining >= 0, 128-bit)' },
  { id: 'cir-same-nullifier', pkg: 'cir', file: `${CIR}/withdraw.circom`, from: 'sameNullifier.out === 0;', to: '', intent: 'change note nullifier differs from spent one' },
  { id: 'cir-state-root', pkg: 'cir', file: `${CIR}/withdraw.circom`, from: 'stateRoot === stateChecker.out;', to: '', intent: 'spent note is in the state tree (positive control: free public wire)' },
  { id: 'cir-asp-boolean', pkg: 'cir', file: `${CIR}/withdraw.circom`, from: 'aspEnabled * (1 - aspEnabled) === 0;', to: '', intent: 'aspEnabled is boolean' },
  { id: 'cir-sibling-above-depth', pkg: 'cir', file: `${CIR}/merkleTree.circom`, from: '(1 - active[i]) * siblings[i] === 0;', to: '', intent: 'canonical path: no siblings above depth' },
  { id: 'cir-empty-sibling-index', pkg: 'cir', file: `${CIR}/merkleTree.circom`, from: 'siblingIsEmpty[i].out * indices[i] === 0;', to: '', intent: 'canonical path: right child needs a left sibling' },
];

function sh(cmd, argv, opts = {}) {
  const t0 = Date.now();
  const r = spawnSync(cmd, argv, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, timeout: opts.timeoutMs ?? 1_200_000, ...opts });
  return { code: r.status ?? (r.signal ? 128 : 1), signal: r.signal, out: `${r.stdout ?? ''}\n${r.stderr ?? ''}`, sec: Math.round((Date.now() - t0) / 100) / 10 };
}

/** First failing-test lines, for evidence. Vitest prints "FAIL"/"×", forge prints "[FAIL". */
function failLines(out) {
  // eslint-disable-next-line no-control-regex
  const clean = out.replace(/\x1b\[[0-9;]*m/g, '');
  return clean.split('\n').filter((l) => /(^|\s)(FAIL|×|✗)\s|\[FAIL|not ok |verdict.*FAIL|Error: /.test(l)).slice(0, 4).map((l) => l.trim().slice(0, 220));
}

function setupWorktree() {
  mkdirSync(SCRATCH, { recursive: true });
  if (existsSync(WT)) {
    execFileSync('git', ['-C', ROOT, 'worktree', 'remove', '--force', WT], { stdio: 'ignore' });
  }
  execFileSync('git', ['-C', ROOT, 'worktree', 'add', '--detach', WT, 'HEAD'], { stdio: 'ignore' });
  // Bring uncommitted pool-* edits and new tests into the worktree so the campaign tests the candidate, not HEAD.
  const changed = execFileSync('git', ['-C', ROOT, 'ls-files', '-m', '-o', '--exclude-standard', ...POOL_PKGS], { encoding: 'utf8' }).split('\n').filter(Boolean);
  for (const f of changed) if (existsSync(join(ROOT, f))) { mkdirSync(dirname(join(WT, f)), { recursive: true }); cpSync(join(ROOT, f), join(WT, f)); }
  execFileSync('git', ['-C', WT, 'add', '-A'], { stdio: 'ignore' });
  execFileSync('git', ['-C', WT, '-c', 'user.name=mutation', '-c', 'user.email=mutation@localhost', 'commit', '-q', '--allow-empty', '-m', 'candidate snapshot'], { stdio: 'ignore' });
  symlinkSync(join(ROOT, 'node_modules'), join(WT, 'node_modules'));
  symlinkSync(join(ROOT, 'packages/pool-circuits/build'), join(WT, 'packages/pool-circuits/build'));
  return { snapshot: execFileSync('git', ['-C', WT, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(), carried: changed.length };
}

const vitest = (pkg, files = [], env = {}) => () => sh('npx', ['vitest', 'run', '--coverage=false', '--reporter=dot', ...files], { cwd: join(WT, 'packages', pkg), env: { ...process.env, ...env } });
const forge = (extra, env = {}) => () => sh('forge', ['test', ...extra], { cwd: join(WT, 'packages/pool-contracts'), env: { ...process.env, ...env } });

let cirBuild = null;
function compileCircuit() {
  cirBuild = join(SCRATCH, 'mut-build');
  rmSync(cirBuild, { recursive: true, force: true });
  mkdirSync(cirBuild, { recursive: true });
  const r = sh('circom', ['circuits/main/withdraw32.circom', '--r1cs', '--wasm', '--sym', '-l', join(ROOT, 'node_modules'), '--O2', '-o', cirBuild], { cwd: join(WT, 'packages/pool-circuits') });
  // The commitment (ragequit) circuit is not mutated here: reuse the reference build.
  const ref = join(ROOT, 'packages/pool-circuits/build');
  for (const f of ['commitment.r1cs', 'commitment.sym', 'commitment_js']) if (existsSync(join(ref, f))) cpSync(join(ref, f), join(cirBuild, f), { recursive: true });
  return r;
}
const cirTests = () => sh('npx', ['vitest', 'run', '--coverage=false', '--reporter=dot', 'test/witness.test.ts', 'test/circuit-constraints.test.ts'], { cwd: join(WT, 'packages/pool-circuits'), env: { ...process.env, REQUIRE_CIRCUITS: '1', POOL_CIRCUITS_BUILD: cirBuild } });
const cirTamper = () => sh('node', [join(ROOT, 'scripts/zk-qualification/witness-tamper.mjs'), '--seed', '7', '--withdraw', '4', '--commitment', '0'], { env: { ...process.env, POOL_CIRCUITS_BUILD: cirBuild } });

/** Detector tiers per package: fast first, slow only for survivors. */
const TIERS = {
  sdk: [['vitest', vitest('pool-sdk')]],
  prv: [['vitest', vitest('pool-prover')], ['vitest+REQUIRE_CIRCUITS', vitest('pool-prover', [], { REQUIRE_CIRCUITS: '1' })]],
  sol: [['forge-unit', forge(['--no-match-test', 'testFuzz|invariant'])], ['forge-fuzz+invariant(2000/64)', forge(['--match-test', 'testFuzz|invariant'], { FOUNDRY_FUZZ_RUNS: '2000', FOUNDRY_INVARIANT_RUNS: '64' })]],
  cir: [['witness-tests', cirTests], ['witness-tamper', cirTamper]],
};

function applyMutant(m) {
  const p = join(WT, m.file);
  const src = readFileSync(p, 'utf8');
  const n = src.split(m.from).length - 1;
  if (n !== 1) throw new Error(`${m.id}: anchor found ${n} times in ${m.file}`);
  writeFileSync(p, src.replace(m.from, m.to));
  return src.slice(0, src.indexOf(m.from)).split('\n').length;
}

function restore(m) {
  execFileSync('git', ['-C', WT, 'checkout', '--', m.file]);
  const dirty = execFileSync('git', ['-C', WT, 'status', '--porcelain', '--untracked-files=no'], { encoding: 'utf8' }).trim();
  if (dirty) throw new Error(`worktree not clean after ${m.id}: ${dirty}`);
}

function runDetectors(m) {
  const tiers = TIERS[m.pkg];
  const ran = [];
  if (m.pkg === 'cir') {
    const c = compileCircuit();
    if (c.code !== 0) return { killed: true, killedBy: 'circom-compile', detail: failLines(c.out).concat(c.out.trim().split('\n').slice(-2)), ran: [{ tier: 'circom-compile', code: c.code, sec: c.sec }] };
  }
  for (const [name, run] of tiers) {
    const r = run();
    ran.push({ tier: name, code: r.code, sec: r.sec });
    if (r.code !== 0) return { killed: true, killedBy: name, detail: failLines(r.out), ran };
  }
  return { killed: false, killedBy: null, detail: [], ran };
}

if (args.check !== undefined) {
  // Anchor check only: every mutant must match exactly once in this working tree.
  let bad = 0;
  for (const m of MUTANTS) {
    const n = readFileSync(join(ROOT, m.file), 'utf8').split(m.from).length - 1;
    if (n !== 1) { bad += 1; console.error(`${m.id}: ${n} matches in ${m.file}`); }
  }
  console.log(`${MUTANTS.length - bad}/${MUTANTS.length} anchors unique`);
  process.exit(bad === 0 ? 0 : 1);
}

const t0 = Date.now();
const { snapshot, carried } = setupWorktree();
console.log(`worktree ${WT} snapshot ${snapshot.slice(0, 10)} (carried ${carried} uncommitted pool-* files)`);

// Baseline: every detector must pass unmutated, otherwise a "kill" means nothing.
const baseline = {};
for (const pkg of new Set(MUTANTS.filter((m) => !ONLY || ONLY.has(m.id)).map((m) => m.pkg))) {
  if (pkg === 'cir') { const c = compileCircuit(); if (c.code !== 0) throw new Error(`baseline circom failed:\n${c.out.slice(-2000)}`); }
  baseline[pkg] = [];
  for (const [name, run] of TIERS[pkg]) {
    const r = run();
    baseline[pkg].push({ tier: name, code: r.code, sec: r.sec });
    console.log(`baseline ${pkg}/${name}: exit ${r.code} (${r.sec}s)`);
    if (r.code !== 0) { console.error(r.out.slice(-4000)); throw new Error(`baseline ${pkg}/${name} failed`); }
  }
}

const results = [];
for (const m of MUTANTS) {
  if (ONLY && !ONLY.has(m.id)) continue;
  const line = applyMutant(m);
  let r;
  try { r = runDetectors(m); } finally { restore(m); }
  results.push({ id: m.id, pkg: m.pkg, file: m.file, line, intent: m.intent, from: m.from, to: m.to, ...r });
  console.log(`${r.killed ? 'KILLED ' : 'SURVIVED'} ${m.id} ${r.killedBy ? `by ${r.killedBy}` : ''} ${r.detail[0] ?? ''}`);
}

const killed = results.filter((r) => r.killed).length;
const report = {
  campaign: 'mutation',
  snapshot,
  carriedUncommittedFiles: carried,
  node: process.version,
  durationSec: Math.round((Date.now() - t0) / 1000),
  baseline,
  totals: { mutants: results.length, killed, survived: results.length - killed, score: results.length ? Math.round((killed / results.length) * 10000) / 100 : null },
  survivors: results.filter((r) => !r.killed).map((r) => r.id),
  results,
  notes: [
    'Each mutant is applied in an isolated git worktree and reverted with git checkout; the worktree is verified clean after every mutant and removed at the end.',
    'A kill means at least one detector exited non-zero with the mutant applied while every detector passed on the unmutated baseline.',
  ],
};
writeFileSync(OUT, `${JSON.stringify(report, null, 2)}\n`);
if (args['keep-worktree'] === undefined) {
  execFileSync('git', ['-C', ROOT, 'worktree', 'remove', '--force', WT], { stdio: 'ignore' });
  if (cirBuild) rmSync(cirBuild, { recursive: true, force: true });
}
console.log(`mutation: ${killed}/${results.length} killed; survivors: ${report.survivors.join(', ') || 'none'} -> ${OUT}`);
