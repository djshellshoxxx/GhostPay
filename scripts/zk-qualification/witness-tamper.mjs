#!/usr/bin/env node
// GP-ZK-FINAL campaign: under-constraint detection by single-wire witness perturbation.
// Original work for GhostPay (UNLICENSED).
//
// For each valid witness (from the circuit's own witness calculator), every wire except the constant wire 0 is
// perturbed by several deltas and the constraints touching that wire are re-evaluated with the independent
// evaluator in lib/r1cs.mjs. A wire whose perturbation leaves every constraint satisfied is FREE in that witness:
// a malicious prover may set it arbitrarily. Free wires are reported with their signal names and classified.
// Limits: single-wire perturbation proves the absence of *isolated* free wires for the sampled witnesses; it does
// not exclude coordinated multi-wire alternative assignments (that needs an SMT-based tool such as Picus/Ecne).
//
// Usage: node scripts/zk-qualification/witness-tamper.mjs [--seed N] [--withdraw N] [--commitment N] [--out file]
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { ART, P, expectedRagequitPublic, expectedWithdrawPublic, randomWithdrawStatement, readSym, requireArtifacts, tryWitness, withdrawInput, commitmentInput } from './lib/circuit.mjs';
import { allHold, readR1cs, violated, wireIndex } from './lib/r1cs.mjs';
import { Rng } from './lib/rng.mjs';

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, arr) => (a.startsWith('--') ? [...acc, [a.slice(2), arr[i + 1]]] : acc), []));
const SEED = Number(args.seed ?? 20261209);
const N_WITHDRAW = Number(args.withdraw ?? 12);
const N_COMMIT = Number(args.commitment ?? 40);
const OUT = args.out;

/**
 * Benign freedom we can justify algebraically; anything else is a finding. A free wire is classified benign only
 * when, in EVERY constraint that references it, it occurs only in A or only in B (never in C) and the other factor
 * (B or A) evaluates to zero on this witness: then the wire's value cannot influence any constraint, hence no other
 * signal. This is exactly circomlib IsZero's `inv` hint when its input is 0 (out = 1 - in*inv, in*out = 0); the
 * check is algebraic, so it also covers IsZero instances whose `in`/`out` were folded away by --O2.
 */
function classify(names, w, r1cs, idx, wire) {
  const p = r1cs.prime;
  const lcVal = (lc) => {
    let acc = 0n;
    for (const [i, c] of lc) acc += c * w[i];
    return ((acc % p) + p) % p;
  };
  for (const ci of idx[wire]) {
    const [A, B, C] = r1cs.constraints[ci];
    const inA = A.some(([i]) => i === wire);
    const inB = B.some(([i]) => i === wire);
    const inC = C.some(([i]) => i === wire);
    if (inC || (inA && inB)) return 'UNEXPECTED';
    if (inA && lcVal(B) !== 0n) return 'UNEXPECTED';
    if (inB && lcVal(A) !== 0n) return 'UNEXPECTED';
  }
  return names.every((n) => /\.inv$/.test(n)) ? 'benign:IsZero.inv-times-zero-input' : 'benign:multiplied-by-zero';
}

async function campaign(kind, statements, expectedPublic, toInput) {
  requireArtifacts(kind, ['wasm', 'r1cs', 'sym']);
  const r1cs = readR1cs(ART[kind].r1cs);
  const idx = wireIndex(r1cs);
  const sym = readSym(ART[kind].sym);
  const byName = new Map();
  for (const [wire, names] of sym) for (const n of names) byName.set(n, wire);
  const unreferenced = [];
  for (let wv = 1; wv < r1cs.nWires; wv++) if (idx[wv].length === 0) unreferenced.push({ wire: wv, names: sym.get(wv) ?? [] });
  const free = new Map();
  let tamperCases = 0;
  let detected = 0;
  let witnesses = 0;
  const nPub = r1cs.nPubOut + r1cs.nPubIn;
  for (const s of statements) {
    const res = await tryWitness(ART[kind].wasm, toInput(s));
    if (!res.ok) throw new Error(`valid statement rejected by witness calculator: ${res.error}`);
    const w = res.vec;
    if (w.length !== r1cs.nWires) throw new Error(`witness length ${w.length} != r1cs wires ${r1cs.nWires}`);
    if (w[0] !== 1n) throw new Error('wire 0 is not 1');
    const bad = violated(r1cs, w);
    if (bad.length) throw new Error(`independent evaluator: valid witness violates ${bad.length} constraints (first ${bad[0]})`);
    const pub = w.slice(1, 1 + nPub);
    const exp = expectedPublic(s);
    if (pub.length !== exp.length || pub.some((v, i) => v !== exp[i])) throw new Error(`public signals differ from the independent expectation: ${JSON.stringify(pub.map(String))} vs ${JSON.stringify(exp.map(String))}`);
    witnesses++;
    const rng = new Rng(SEED, 1_000_000 + witnesses);
    for (let wire = 1; wire < r1cs.nWires; wire++) {
      const orig = w[wire];
      for (const delta of [1n, P - 1n, 1n + rng.below(P - 1n)]) {
        w[wire] = (orig + delta) % P;
        tamperCases++;
        if (allHold(r1cs, idx[wire], w)) {
          const names = sym.get(wire) ?? [`<wire ${wire}>`];
          const key = `${wire}`;
          const entry = free.get(key) ?? { wire, names: names.slice(0, 3), public: wire <= nPub, witnesses: 0, classification: classify(names, w, r1cs, idx, wire) };
          entry.witnesses++;
          free.set(key, entry);
        } else detected++;
      }
      w[wire] = orig;
    }
  }
  const freeList = [...free.values()];
  return {
    kind,
    r1cs: { wires: r1cs.nWires, constraints: r1cs.constraints.length, pubOut: r1cs.nPubOut, pubIn: r1cs.nPubIn, prvIn: r1cs.nPrvIn },
    witnesses,
    tamperCases,
    detected,
    freeWires: freeList.length,
    unexpectedFree: freeList.filter((f) => f.classification === 'UNEXPECTED'),
    publicFree: freeList.filter((f) => f.public),
    benignFreeByClass: freeList.reduce((m, f) => ({ ...m, [f.classification]: (m[f.classification] ?? 0) + 1 }), {}),
    benignFreeSample: freeList.filter((f) => f.classification !== 'UNEXPECTED').slice(0, 8),
    unreferencedWires: unreferenced,
  };
}

const t0 = Date.now();
const rng = new Rng(SEED, 1);
const shapes = ['single', 'tree', 'deep'];
const wStatements = Array.from({ length: N_WITHDRAW }, (_, i) =>
  randomWithdrawStatement(new Rng(SEED, 100 + i), { shape: shapes[i % 3], asp: i % 2 === 0, ...(i % 4 === 3 ? { depth: 32 } : {}) }));
// Explicit boundaries: full withdrawal (change 0), zero withdrawal, max value.
const MAXV = (1n << 128n) - 1n;
wStatements.push(randomWithdrawStatement(new Rng(SEED, 90), { value: MAXV, withdrawnValue: MAXV, shape: 'deep', depth: 32, asp: true }));
wStatements.push(randomWithdrawStatement(new Rng(SEED, 91), { value: MAXV, withdrawnValue: 0n, shape: 'tree', asp: false }));
wStatements.push(randomWithdrawStatement(new Rng(SEED, 92), { value: 1n, withdrawnValue: 1n, shape: 'single', asp: false }));
const cStatements = Array.from({ length: N_COMMIT }, (_, i) => {
  const r = new Rng(SEED, 5000 + i);
  return { value: r.edgy(0n, MAXV), label: r.below(P), nullifier: r.below(P), secret: r.below(P) };
});
void rng;

const withdraw = await campaign('withdraw', wStatements, expectedWithdrawPublic, withdrawInput);
const commitment = await campaign('commitment', cStatements, expectedRagequitPublic, commitmentInput);
const result = {
  campaign: 'witness-tamper',
  seed: SEED,
  node: process.version,
  durationSec: Math.round((Date.now() - t0) / 1000),
  withdraw,
  commitment,
  verdict: withdraw.unexpectedFree.length === 0 && commitment.unexpectedFree.length === 0 && withdraw.publicFree.length === 0 && commitment.publicFree.length === 0 && withdraw.unreferencedWires.length === 0 && commitment.unreferencedWires.length === 0 ? 'PASS' : 'FAIL',
  limitation: 'Single-wire perturbation on sampled witnesses; does not exclude coordinated multi-wire alternative assignments.',
};
const json = JSON.stringify(result, (_, v) => (typeof v === 'bigint' ? v.toString() : v), 2);
if (OUT) {
  mkdirSync(dirname(OUT), { recursive: true });
  writeFileSync(OUT, json + '\n');
}
console.log(JSON.stringify({ verdict: result.verdict, durationSec: result.durationSec, withdraw: { witnesses: withdraw.witnesses, tamperCases: withdraw.tamperCases, freeWires: withdraw.freeWires, unexpected: withdraw.unexpectedFree.length, classes: withdraw.benignFreeByClass }, commitment: { witnesses: commitment.witnesses, tamperCases: commitment.tamperCases, freeWires: commitment.freeWires, unexpected: commitment.unexpectedFree.length } }));
process.exit(result.verdict === 'PASS' ? 0 : 1);
