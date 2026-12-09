#!/usr/bin/env node
// GP-ZK-FINAL campaign: real Groth16 proof generation and verification (no mocks).
// Original work for GhostPay (UNLICENSED).
//
// Phases (each case is reproducible from --seed and its index; progress is checkpointed after every case):
//   valid-withdraw / valid-ragequit: production `prove()` from @ghostpay/pool-prover (hash-pinned artefacts), then
//     (a) public signals equal an independent recomputation (lib/circuit.mjs), (b) production `verify()` is true,
//     (c) raw snarkjs groth16.verify against the committed vkey is true, (d) every adversarial variant below is
//     rejected by production `verify()`.
//   Adversarial variants per valid proof: each public signal +1; each public signal +r (non-canonical encoding);
//     pi_a / pi_c negated; pi_a and pi_c swapped; pi_b coordinate swap; coordinate +1 (off-curve); proof substituted
//     onto the previous statement's public signals; proof checked against the other circuit's vkey.
//   invalid-witness: statements that violate the relation must make production `prove()` fail (PROVE_FAILED).
//   artifact-integrity: wrong pins, swapped wasm/zkey, truncated zkey, wrong label must fail before proving.
//
// Usage: node scripts/zk-qualification/real-proof.mjs --withdraw 1000 --ragequit 1000 [--seed N]
//        [--checkpoint file] [--out file] [--single-thread]
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import * as snarkjs from 'snarkjs';
import { ART, P, ROOT, H, expectedRagequitPublic, expectedWithdrawPublic, randomWithdrawStatement, requireArtifacts, withdrawInput, commitmentInput, DEPTH } from './lib/circuit.mjs';
import { Rng } from './lib/rng.mjs';

const prover = await import(join(ROOT, 'packages/pool-prover/dist/index.js'));
const { prove, verify, createSnarkjsEngine, ProverError, terminateProver } = prover;

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, arr) => (a.startsWith('--') ? [...acc, [a.slice(2), arr[i + 1] ?? 'true']] : acc), []));
const SEED = Number(args.seed ?? 20261209);
const N_W = Number(args.withdraw ?? 10);
const N_R = Number(args.ragequit ?? 10);
const CKPT = args.checkpoint ?? join(ROOT, 'docs/qualification/gp-zk-final/evidence/real-proof.checkpoint.json');
const OUT = args.out ?? join(ROOT, 'docs/qualification/gp-zk-final/evidence/real-proof.json');
const engine = args['single-thread'] ? createSnarkjsEngine(true) : undefined;
const opts = engine ? { engine } : {};

requireArtifacts('withdraw', ['wasm', 'zkey', 'vkey']);
requireArtifacts('commitment', ['wasm', 'zkey', 'vkey']);
const sha = (f) => createHash('sha256').update(readFileSync(f)).digest('hex');
const artifacts = {
  withdraw: { wasmUrl: ART.withdraw.wasm, zkeyUrl: ART.withdraw.zkey, sha256: { wasm: sha(ART.withdraw.wasm), zkey: sha(ART.withdraw.zkey) }, label: 'INSECURE-LOCAL' },
  commitment: { wasmUrl: ART.commitment.wasm, zkeyUrl: ART.commitment.zkey, sha256: { wasm: sha(ART.commitment.wasm), zkey: sha(ART.commitment.zkey) }, label: 'INSECURE-LOCAL' },
};
const vkeys = { withdraw: JSON.parse(readFileSync(ART.withdraw.vkey, 'utf8')), commitment: JSON.parse(readFileSync(ART.commitment.vkey, 'utf8')) };
// Base field of BN254 (proof coordinates).
const Q = 21888242871839275222246405745257275088696311157297823662689037894645226208583n;

const fresh = () => ({
  seed: SEED,
  started: new Date().toISOString(),
  artifactSha256: { withdraw: artifacts.withdraw.sha256, commitment: artifacts.commitment.sha256 },
  next: { withdraw: 0, ragequit: 0 },
  valid: { withdraw: 0, ragequit: 0 },
  adversarial: { cases: 0, rejected: 0, acceptedByProduction: [], rawSnarkjsAcceptedNonCanonical: 0 },
  invalidWitness: { cases: 0, rejected: 0, accepted: [] },
  artifactIntegrity: { cases: 0, rejected: 0, accepted: [] },
  failures: [],
  timingMs: { withdrawProve: [], withdrawVerify: [], ragequitProve: [], ragequitVerify: [] },
  boundaries: [],
});
let st = existsSync(CKPT) && args.restart !== 'true' ? JSON.parse(readFileSync(CKPT, 'utf8')) : fresh();
if (st.seed !== SEED) st = fresh();
const save = (file = CKPT) => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(st, null, 1) + '\n');
};

function negY(pt) {
  return [pt[0], ((Q - BigInt(pt[1])) % Q).toString(), pt[2]];
}

/** Production verify() must reject every variant. Returns the variant names that were (wrongly) accepted. */
async function adversarial(kind, proof, pub, prevPub) {
  const variants = [];
  pub.forEach((_, i) => {
    const plus1 = pub.slice();
    plus1[i] = ((BigInt(pub[i]) + 1n) % P).toString();
    variants.push([`pub[${i}]+1`, proof, plus1, kind]);
    const nonCanon = pub.slice();
    nonCanon[i] = (BigInt(pub[i]) + P).toString();
    variants.push([`pub[${i}]+r`, proof, nonCanon, kind]);
  });
  variants.push(['pi_a negated', { ...proof, pi_a: negY(proof.pi_a) }, pub, kind]);
  variants.push(['pi_c negated', { ...proof, pi_c: negY(proof.pi_c) }, pub, kind]);
  variants.push(['pi_a<->pi_c', { ...proof, pi_a: proof.pi_c, pi_c: proof.pi_a }, pub, kind]);
  variants.push(['pi_b row swap', { ...proof, pi_b: [proof.pi_b[1], proof.pi_b[0], proof.pi_b[2]] }, pub, kind]);
  variants.push(['pi_b coeff swap', { ...proof, pi_b: [[proof.pi_b[0][1], proof.pi_b[0][0]], proof.pi_b[1], proof.pi_b[2]] }, pub, kind]);
  variants.push(['pi_a.x+1 (off-curve)', { ...proof, pi_a: [((BigInt(proof.pi_a[0]) + 1n) % Q).toString(), proof.pi_a[1], proof.pi_a[2]] }, pub, kind]);
  variants.push(['pi_c.x>=q', { ...proof, pi_c: [(BigInt(proof.pi_c[0]) + Q).toString(), proof.pi_c[1], proof.pi_c[2]] }, pub, kind]);
  if (prevPub) variants.push(['proof substituted onto previous statement', proof, prevPub, kind]);
  variants.push(['other circuit vkey', proof, pub, kind === 'withdraw' ? 'commitment' : 'withdraw']);
  const accepted = [];
  for (const [name, pr, ps, vk] of variants) {
    st.adversarial.cases++;
    const ok = await verify(vk, vkeys[vk], pr, ps, opts);
    if (ok) accepted.push(name);
    else st.adversarial.rejected++;
    if (name.endsWith('+r')) {
      // Record whether raw snarkjs (without GhostPay's canonical-range wrapper) would accept a non-canonical signal.
      try {
        if (await snarkjs.groth16.verify(vkeys[vk], ps, pr, { info() {}, debug() {}, warn() {}, error() {} })) st.adversarial.rawSnarkjsAcceptedNonCanonical++;
      } catch {
        /* rejected */
      }
    }
  }
  return accepted;
}

async function oneValid(kind, i) {
  const rng = new Rng(SEED, (kind === 'withdraw' ? 10_000 : 20_000_000) + i);
  let input;
  let expected;
  let boundary;
  if (kind === 'withdraw') {
    const MAXV = (1n << 128n) - 1n;
    const special = [
      { tag: 'max value, full withdrawal (change 0), depth 32, ASP on', o: { value: MAXV, withdrawnValue: MAXV, shape: 'deep', depth: 32, asp: true } },
      { tag: 'max value, withdraw 1', o: { value: MAXV, withdrawnValue: 1n, shape: 'tree', asp: false } },
      { tag: 'value 1, withdraw 1, depth 0', o: { value: 1n, withdrawnValue: 1n, shape: 'single', asp: false } },
      { tag: 'depth 32, max index path', o: { shape: 'deep', depth: 32, asp: false } },
    ];
    const sp = i < special.length ? special[i] : undefined;
    const s = randomWithdrawStatement(rng, sp ? sp.o : { shape: ['tree', 'deep', 'single'][i % 3], asp: i % 2 === 0 });
    if (s.withdrawnValue === 0n) s.withdrawnValue = 1n; // the pool rejects 0; boundary 0 is covered by witness-tamper
    if (sp?.tag === 'depth 32, max index path') {
      // Force every path bit to 1 (index 2^32-1) by recomputing the root with the leaf as the right child.
      let node = H.commitment(s.note.value, s.note.label, H.pre(s.note.nullifier, s.note.secret));
      for (let l = 0; l < DEPTH; l++) node = H.node(s.state.siblings[l], node);
      s.state = { ...s.state, root: node, index: 2 ** DEPTH - 1 };
    }
    input = withdrawInput(s);
    expected = expectedWithdrawPublic(s);
    boundary = sp?.tag;
  } else {
    const MAXV = (1n << 128n) - 1n;
    const n = { value: i === 0 ? MAXV : i === 1 ? 1n : rng.edgy(1n, MAXV), label: rng.below(P), nullifier: rng.below(P), secret: rng.below(P) };
    input = commitmentInput(n);
    expected = expectedRagequitPublic(n);
    boundary = i === 0 ? 'ragequit max value' : i === 1 ? 'ragequit value 1' : undefined;
  }
  const circuit = kind === 'withdraw' ? 'withdraw' : 'commitment';
  const t0 = performance.now();
  const res = await prove({ kind: circuit, chainId: 31337, inputs: input, artifacts: artifacts[circuit], expectedSignals: expected.map(String) }, opts);
  const t1 = performance.now();
  const okProd = await verify(circuit, vkeys[circuit], res.proof, res.publicSignals, opts);
  const t2 = performance.now();
  const okRaw = await snarkjs.groth16.verify(vkeys[circuit], res.publicSignals, res.proof);
  const sameSignals = res.publicSignals.length === expected.length && res.publicSignals.every((v, k) => BigInt(v) === expected[k]);
  st.timingMs[`${kind}Prove`].push(Math.round(t1 - t0));
  st.timingMs[`${kind}Verify`].push(Math.round(t2 - t1));
  if (!okProd || !okRaw || !sameSignals) st.failures.push({ kind, i, okProd, okRaw, sameSignals });
  else st.valid[kind]++;
  if (boundary) st.boundaries.push({ kind, i, tag: boundary, ok: okProd && okRaw && sameSignals });
  const accepted = await adversarial(circuit, res.proof, res.publicSignals, oneValid.prev[circuit]);
  if (accepted.length) st.adversarial.acceptedByProduction.push({ kind, i, accepted });
  oneValid.prev[circuit] = res.publicSignals;
}
oneValid.prev = {};

async function expectProveFailure(name, kind, inputs, art = artifacts[kind], bucket = 'invalidWitness', wantCode = 'PROVE_FAILED') {
  st[bucket].cases++;
  try {
    await prove({ kind, chainId: 31337, inputs, artifacts: art }, opts);
    st[bucket].accepted.push(name);
  } catch (e) {
    if (e instanceof ProverError && (wantCode === undefined || e.code === wantCode)) st[bucket].rejected++;
    else st[bucket].accepted.push(`${name}: unexpected error ${e?.code ?? e?.message}`);
  }
}

async function invalidWitnessPhase() {
  if (st.invalidDone) return;
  st.invalidWitness = { cases: 0, rejected: 0, accepted: [] };
  const MAXV = (1n << 128n) - 1n;
  for (let i = 0; i < 40; i++) {
    const s = randomWithdrawStatement(new Rng(SEED, 30_000 + i), { shape: ['tree', 'deep'][i % 2], asp: i % 2 === 0 });
    const base = withdrawInput(s);
    const mk = (over) => ({ ...base, ...over });
    const cases = [
      ['withdrawn > existing (field wrap of change)', mk({ withdrawnValue: String(s.note.value + 1n) })],
      ['existing >= 2^128', mk({ existingValue: String(MAXV + 1n) })],
      ['withdrawn >= 2^128', mk({ withdrawnValue: String(MAXV + 1n) })],
      ['withdrawn = p - 1 (negative)', mk({ withdrawnValue: String(P - 1n) })],
      ['newNullifier == existingNullifier', mk({ newNullifier: base.existingNullifier })],
      ['wrong state root', mk({ stateRoot: String((s.state.root + 1n) % P) })],
      ['state sibling tampered', mk({ stateSiblings: base.stateSiblings.map((x, k) => (k === 0 && x !== '0' ? String((BigInt(x) + 1n) % P) : x)) })],
      ['depth 33', mk({ stateTreeDepth: '33' })],
      ['depth p-1 (wrap)', mk({ stateTreeDepth: String(P - 1n) })],
      ['non-zero sibling above depth', mk({ stateSiblings: base.stateSiblings.map((x, k) => (k === 31 ? '5' : x)), ...(s.state.depth === 32 ? { stateTreeDepth: '31' } : {}) })],
      ['index bit set on empty sibling', mk({ stateIndex: String(s.state.index + 2 ** 31) })],
      ['index >= 2^32', mk({ stateIndex: String(2 ** 32 + s.state.index) })],
      ['aspEnabled = 2', mk({ aspEnabled: '2' })],
      ['ASP disabled with non-zero ASPRoot', mk({ aspEnabled: '0', ASPRoot: '7', ASPTreeDepth: '0', ASPSiblings: new Array(DEPTH).fill('0'), ASPIndex: '0' })],
      ['ASP disabled with non-zero ASPTreeDepth', mk({ aspEnabled: '0', ASPRoot: '0', ASPTreeDepth: '1', ASPSiblings: new Array(DEPTH).fill('0'), ASPIndex: '0' })],
      ['ASP enabled, wrong ASP root', mk({ aspEnabled: '1', ASPRoot: String((BigInt(base.ASPRoot) + 1n) % P || 1n) })],
      ['wrong label (commitment mismatch)', mk({ label: String((s.note.label + 1n) % P) })],
      ['wrong existing secret', mk({ existingSecret: String((s.note.secret + 1n) % P) })],
      ['wrong existing value (inflate)', mk({ existingValue: String(s.note.value + 1n > MAXV ? s.note.value - 1n : s.note.value + 1n) })],
    ];
    for (const [name, inp] of cases) await expectProveFailure(`withdraw#${i}: ${name}`, 'withdraw', inp);
  }
  st.invalidDone = true;
  save();
}

async function artifactPhase() {
  if (st.artifactDone) return;
  st.artifactIntegrity = { cases: 0, rejected: 0, accepted: [] };
  const s = randomWithdrawStatement(new Rng(SEED, 40_000), { shape: 'tree', asp: false });
  const inp = withdrawInput(s);
  const w = artifacts.withdraw;
  const c = artifacts.commitment;
  const flip = (h) => (h[0] === '0' ? '1' : '0') + h.slice(1);
  const tmp = join(dirname(OUT), 'tmp-truncated.zkey');
  writeFileSync(tmp, readFileSync(w.zkeyUrl).subarray(0, 1 << 20));
  const cases = [
    ['wrong wasm pin', { ...w, sha256: { ...w.sha256, wasm: flip(w.sha256.wasm) } }, 'ARTIFACT_HASH'],
    ['wrong zkey pin', { ...w, sha256: { ...w.sha256, zkey: flip(w.sha256.zkey) } }, 'ARTIFACT_HASH'],
    ['commitment zkey with withdraw pins', { ...w, zkeyUrl: c.zkeyUrl }, 'ARTIFACT_HASH'],
    ['commitment wasm+zkey under withdraw pins', { ...w, wasmUrl: c.wasmUrl, zkeyUrl: c.zkeyUrl }, 'ARTIFACT_HASH'],
    ['swapped wasm/zkey', { ...w, wasmUrl: w.zkeyUrl, zkeyUrl: w.wasmUrl }, 'ARTIFACT_HASH'],
    ['truncated zkey (pin of truncated file)', { ...w, zkeyUrl: tmp, sha256: { ...w.sha256, zkey: sha(tmp) } }, 'PROVE_FAILED'],
    ['commitment artefacts with matching pins for withdraw statement', { ...c }, 'PROVE_FAILED'],
    ['unknown ceremony label', { ...w, label: 'PRODUCTION' }, 'ARTIFACT_LABEL'],
    ['missing file', { ...w, zkeyUrl: join(dirname(OUT), 'does-not-exist.zkey') }, 'ARTIFACT_LOAD'],
  ];
  try {
    for (const [name, art, code] of cases) await expectProveFailure(name, 'withdraw', inp, art, 'artifactIntegrity', code);
  } finally {
    rmSync(tmp, { force: true });
  }
  st.artifactDone = true;
  save();
}

const t0 = Date.now();
await artifactPhase();
await invalidWitnessPhase();
for (let i = st.next.withdraw; i < N_W; i++) {
  await oneValid('withdraw', i);
  st.next.withdraw = i + 1;
  save();
  if ((i + 1) % 25 === 0) console.log(`withdraw ${i + 1}/${N_W} valid=${st.valid.withdraw} adv=${st.adversarial.rejected}/${st.adversarial.cases} rss=${Math.round(process.memoryUsage().rss / 2 ** 20)}MB`);
}
for (let i = st.next.ragequit; i < N_R; i++) {
  await oneValid('ragequit', i);
  st.next.ragequit = i + 1;
  if ((i + 1) % 50 === 0 || i + 1 === N_R) {
    save();
    console.log(`ragequit ${i + 1}/${N_R} valid=${st.valid.ragequit} adv=${st.adversarial.rejected}/${st.adversarial.cases}`);
  }
}
await terminateProver();
const stats = (a) => (a.length ? { n: a.length, min: Math.min(...a), p50: a.slice().sort((x, y) => x - y)[Math.floor(a.length / 2)], p95: a.slice().sort((x, y) => x - y)[Math.floor(a.length * 0.95)], max: Math.max(...a) } : null);
const summary = {
  campaign: 'real-proof',
  seed: SEED,
  node: process.version,
  engine: engine ? 'snarkjs single-thread (browser worker engine)' : 'snarkjs default (multi-thread)',
  cpus: (await import('node:os')).cpus().length,
  sessionSec: Math.round((Date.now() - t0) / 1000),
  artifactSha256: st.artifactSha256,
  validCycles: st.valid,
  failures: st.failures,
  adversarial: st.adversarial,
  invalidWitness: st.invalidWitness,
  artifactIntegrity: st.artifactIntegrity,
  boundaries: st.boundaries,
  timingMs: Object.fromEntries(Object.entries(st.timingMs).map(([k, v]) => [k, stats(v)])),
  verdict: st.failures.length === 0 && st.adversarial.acceptedByProduction.length === 0 && st.invalidWitness.accepted.length === 0 && st.artifactIntegrity.accepted.length === 0 ? 'PASS' : 'FAIL',
  ceremony: 'INSECURE-LOCAL deterministic dev ceremony: valid for soundness-of-implementation testing only; keys are forgeable by design (C-1).',
};
mkdirSync(dirname(OUT), { recursive: true });
writeFileSync(OUT, JSON.stringify(summary, null, 1) + '\n');
console.log(JSON.stringify({ verdict: summary.verdict, valid: summary.validCycles, adversarial: `${st.adversarial.rejected}/${st.adversarial.cases}`, invalidWitness: `${st.invalidWitness.rejected}/${st.invalidWitness.cases}`, artifact: `${st.artifactIntegrity.rejected}/${st.artifactIntegrity.cases}`, timing: summary.timingMs }));
process.exit(summary.verdict === 'PASS' ? 0 : 1);
