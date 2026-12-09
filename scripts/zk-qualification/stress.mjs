#!/usr/bin/env node
// GP-ZK-FINAL stress campaign (real cryptography, no mocks). Original work for GhostPay (UNLICENSED).
//
// Uses the built dist/ of @ghostpay/pool-sdk and @ghostpay/pool-prover (rebuild them first) and the hash-pinned
// INSECURE-LOCAL circuit artifacts.
//   S1 large tree + recovery: 4096-leaf mirror (600 own notes interleaved with 3496 foreign deposits);
//      recoverNotes with the default maxIndex (200) must find all 600 (GPZK-04 at scale).
//   S2 bulk preparation: 2000 prepareWithdrawal calls on recovered notes; per call withdrawn + change = value,
//      distinct spent nullifiers, distinct change nullifiers.
//   S3 SDK -> prover end to end under concurrency: CONCURRENT real withdraw proofs from S2's witness inputs plus
//      commitment proofs, run at once; terminateProver() is issued while they run (GPZK-12): every proof must
//      settle and verify, and terminate must resolve only after them.
//   S4 leak check: LEAK sequential commitment prove+verify cycles; RSS sampled every 25 cycles.
//   S5 encrypted store: seal/open 10,000 records; 1,000 single-byte ciphertext corruptions must fail STORE_CORRUPT.
// Usage: node scripts/zk-qualification/stress.mjs [--seed N] [--concurrent 8] [--leak 200] [--out file]
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { ART, ROOT, commitmentInput, expectedRagequitPublic, requireArtifacts } from './lib/circuit.mjs';
import { Rng } from './lib/rng.mjs';

const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i < 0 ? d : process.argv[i + 1]; };
const SEED = Number(arg('seed', '20261209'));
const CONCURRENT = Number(arg('concurrent', '8'));
const LEAK = Number(arg('leak', '200'));
const OUT = arg('out', join(ROOT, 'docs/qualification/gp-zk-final/evidence/stress.json'));

const sdk = await import(join(ROOT, 'packages/pool-sdk/dist/index.js'));
const prover = await import(join(ROOT, 'packages/pool-prover/dist/index.js'));
const { getAddress } = await import('viem');
requireArtifacts('withdraw', ['wasm', 'zkey', 'vkey']);
requireArtifacts('commitment', ['wasm', 'zkey', 'vkey']);
const sha = (f) => createHash('sha256').update(readFileSync(f)).digest('hex');
const artifacts = {
  withdraw: { wasmUrl: ART.withdraw.wasm, zkeyUrl: ART.withdraw.zkey, sha256: { wasm: sha(ART.withdraw.wasm), zkey: sha(ART.withdraw.zkey) }, label: 'INSECURE-LOCAL' },
  commitment: { wasmUrl: ART.commitment.wasm, zkeyUrl: ART.commitment.zkey, sha256: { wasm: sha(ART.commitment.wasm), zkey: sha(ART.commitment.zkey) }, label: 'INSECURE-LOCAL' },
};
const vkeys = { withdraw: JSON.parse(readFileSync(ART.withdraw.vkey, 'utf8')), commitment: JSON.parse(readFileSync(ART.commitment.vkey, 'utf8')) };

const rng = new Rng(SEED, 77);
const SEEDBYTES = new Uint8Array(32).map((_, i) => (i * 7 + SEED) & 0xff);
const withSeed = (f) => f(SEEDBYTES.slice());
const POOL = getAddress('0x1000000000000000000000000000000000000001');
const DEPOSITOR = getAddress('0x00000000000000000000000000000000000000a1');
const OTHER = getAddress('0x00000000000000000000000000000000000000a2');
const RECIPIENT = getAddress('0x00000000000000000000000000000000000000d1');
const SUBMITTER = getAddress('0x00000000000000000000000000000000000000a3');
const TX = `0x${'ab'.repeat(32)}`;
const mb = (b) => Math.round((b / 1048576) * 100) / 100;
const res = { campaign: 'stress', seed: SEED, node: process.version, started: new Date().toISOString(), scenarios: {}, failures: [] };
const fail = (s, what) => { res.failures.push({ scenario: s, what }); console.log('FAIL', s, what); };

// S1 ------------------------------------------------------------------------------------------------------------
const OWN = 600;
const TOTAL = 4096;
let t0 = performance.now();
const events = [];
const ownEvery = Math.floor(TOTAL / OWN);
let own = 0;
for (let i = 0; i < TOTAL; i++) {
  const block = BigInt(1 + Math.floor(i / 16));
  const logIndex = i % 16;
  if (own < OWN && i % ownEvery === 0) {
    const pre = sdk.precommitment(sdk.deriveNoteSecrets(withSeed, 31337, POOL, own));
    const value = 1_000_000n + BigInt(own);
    const label = 10_000n + BigInt(own);
    events.push({ kind: 'deposit', blockNumber: block, logIndex, txHash: TX, depositor: DEPOSITOR, commitment: sdk.commitment(value, label, pre), label, value, precommitment: pre });
    own++;
  } else {
    const label = 900_000n + BigInt(i);
    const pre = 5_000_000n + BigInt(i);
    events.push({ kind: 'deposit', blockNumber: block, logIndex, txHash: TX, depositor: OTHER, commitment: sdk.commitment(100n, label, pre), label, value: 100n, precommitment: pre });
  }
}
const mirror = new sdk.SyncedPool(31337, POOL, 1n);
mirror.append(events, BigInt(1 + Math.floor(TOTAL / 16)));
const tAppend = performance.now() - t0;
t0 = performance.now();
const rec = sdk.recoverNotes(withSeed, mirror);
const tRecover = performance.now() - t0;
const live = rec.notes.filter((n) => !n.spent);
if (rec.notes.length !== OWN || rec.nextIndex !== OWN) fail('S1', `recovered ${rec.notes.length}/${OWN}, nextIndex ${rec.nextIndex}`);
res.scenarios.S1 = { leaves: TOTAL, own: OWN, recovered: rec.notes.length, nextIndex: rec.nextIndex, appendMs: Math.round(tAppend), recoverMs: Math.round(tRecover), rssMb: mb(process.memoryUsage().rss) };
console.log('S1', JSON.stringify(res.scenarios.S1));

// S2 ------------------------------------------------------------------------------------------------------------
const PREP = 2000;
t0 = performance.now();
const spent = new Set();
const change = new Set();
const prepared = [];
for (let i = 0; i < PREP; i++) {
  const note = live[i % live.length];
  const withdrawnValue = 1n + rng.below(note.value);
  const p = sdk.prepareWithdrawal({
    option: 'SP-EXIT', withSeed, synced: mirror, note, scope: 123n, withdrawnValue, recipient: RECIPIENT,
    submitter: { kind: 'self', submitter: SUBMITTER }, asp: { kind: 'none' }, deadline: 9_999_999_999n,
    newIndex: OWN + i, crowdConfirmed: true,
  });
  if (withdrawnValue + p.changeNote.value !== note.value) fail('S2', `conservation at ${i}`);
  if (i < live.length) { if (spent.has(p.expectedSignals[1])) fail('S2', `dup spent ${i}`); spent.add(p.expectedSignals[1]); }
  const cn = sdk.nullifierHash(p.changeNote.nullifier);
  if (change.has(cn)) fail('S2', `dup change nullifier ${i}`);
  change.add(cn);
  if (i < CONCURRENT) prepared.push(p);
}
res.scenarios.S2 = { prepared: PREP, distinctSpentNullifiers: spent.size, distinctChangeNullifiers: change.size, ms: Math.round(performance.now() - t0) };
console.log('S2', JSON.stringify(res.scenarios.S2));

// S3 ------------------------------------------------------------------------------------------------------------
const rssBefore = process.memoryUsage().rss;
t0 = performance.now();
const jobs = [];
for (const p of prepared) {
  jobs.push(prover.prove({ kind: 'withdraw', chainId: 31337, inputs: JSON.parse(JSON.stringify(p.inputs, (_, v) => (typeof v === 'bigint' ? v.toString() : v))), artifacts: artifacts.withdraw, expectedSignals: p.expectedSignals.map(String) })
    .then((r) => ({ kind: 'withdraw', r, settledAt: performance.now() })));
}
for (let i = 0; i < CONCURRENT; i++) {
  const n = { value: 1n + rng.below(1n << 100n), label: rng.below(1n << 250n), nullifier: rng.below(1n << 250n), secret: rng.below(1n << 250n) };
  jobs.push(prover.prove({ kind: 'commitment', chainId: 31337, inputs: commitmentInput(n), artifacts: artifacts.commitment, expectedSignals: expectedRagequitPublic(n).map(String) })
    .then((r) => ({ kind: 'commitment', r, settledAt: performance.now() })));
}
await new Promise((r) => setTimeout(r, 300));
const term = prover.terminateProver().then(() => performance.now());
const settled = await Promise.allSettled(jobs);
const termAt = await term;
let ok = 0;
let lastSettled = 0;
for (const s of settled) {
  if (s.status !== 'fulfilled') { fail('S3', `prove rejected: ${String(s.reason?.code ?? s.reason)}`); continue; }
  lastSettled = Math.max(lastSettled, s.value.settledAt);
  const good = await prover.verify(s.value.kind, vkeys[s.value.kind], s.value.r.proof, s.value.r.publicSignals);
  if (good) ok++; else fail('S3', `${s.value.kind} proof did not verify`);
}
if (termAt < lastSettled) fail('S3', 'terminateProver resolved before an in-flight proof settled');
await prover.terminateProver();
res.scenarios.S3 = { withdrawProofs: prepared.length, commitmentProofs: CONCURRENT, verified: ok, wallMs: Math.round(performance.now() - t0), terminateAfterLastProof: termAt >= lastSettled, rssDeltaMb: mb(process.memoryUsage().rss - rssBefore) };
console.log('S3', JSON.stringify(res.scenarios.S3));

// S4 ------------------------------------------------------------------------------------------------------------
const samples = [];
t0 = performance.now();
for (let i = 0; i < LEAK; i++) {
  const n = { value: 1n + rng.below(1n << 64n), label: rng.below(1n << 250n), nullifier: rng.below(1n << 250n), secret: rng.below(1n << 250n) };
  const r = await prover.prove({ kind: 'commitment', chainId: 31337, inputs: commitmentInput(n), artifacts: artifacts.commitment, expectedSignals: expectedRagequitPublic(n).map(String) });
  if (!(await prover.verify('commitment', vkeys.commitment, r.proof, r.publicSignals))) fail('S4', `cycle ${i} did not verify`);
  if (i % 25 === 0 || i === LEAK - 1) {
    globalThis.gc?.();
    samples.push({ cycle: i, rssMb: mb(process.memoryUsage().rss), heapMb: mb(process.memoryUsage().heapUsed) });
  }
}
await prover.terminateProver();
const half = Math.floor(samples.length / 2);
const avg = (a) => a.reduce((x, s) => x + s.rssMb, 0) / a.length;
res.scenarios.S4 = { cycles: LEAK, ms: Math.round(performance.now() - t0), samples, rssFirstHalfAvgMb: Math.round(avg(samples.slice(1, half)) * 100) / 100, rssSecondHalfAvgMb: Math.round(avg(samples.slice(half)) * 100) / 100 };
console.log('S4', JSON.stringify({ ...res.scenarios.S4, samples: samples.length }));

// S5 ------------------------------------------------------------------------------------------------------------
t0 = performance.now();
const records = [];
for (let i = 0; i < 10_000; i++) records.push({ chainId: 31337, pool: POOL, index: i, value: String(1n + rng.below(1n << 100n)), label: String(rng.below(1n << 250n)), leafIndex: i, spent: rng.bool() });
const sealed = await sdk.sealNotes(withSeed, records);
const opened = await sdk.openNotes(withSeed, sealed);
if (JSON.stringify(opened) !== JSON.stringify(records)) fail('S5', 'round trip differs');
const tSeal = performance.now() - t0;
let corruptRejected = 0;
const small = await sdk.sealNotes(withSeed, records.slice(0, 50));
const raw = JSON.parse(small);
const field = Object.keys(raw).find((k) => typeof raw[k] === 'string' && raw[k].length > 100);
for (let i = 0; i < 1000; i++) {
  const bytes = Uint8Array.from(atob(raw[field]), (c) => c.charCodeAt(0));
  bytes[rng.int(bytes.length)] ^= 1 + rng.int(255);
  const bad = JSON.stringify({ ...raw, [field]: btoa(String.fromCharCode(...bytes)) });
  try { await sdk.openNotes(withSeed, bad); fail('S5', `corruption ${i} opened`); }
  catch (e) { if (e?.code === 'STORE_CORRUPT') corruptRejected++; else fail('S5', `corruption ${i}: ${String(e?.code ?? e)}`); }
}
res.scenarios.S5 = { records: records.length, sealedChars: sealed.length, roundTripMs: Math.round(tSeal), corruptions: 1000, rejectedStoreCorrupt: corruptRejected, field };
console.log('S5', JSON.stringify(res.scenarios.S5));

res.finished = new Date().toISOString();
res.peakRssMb = mb(process.resourceUsage().maxRSS * 1024);
res.verdict = res.failures.length === 0 ? 'PASS' : 'FAIL';
mkdirSync(dirname(OUT), { recursive: true });
writeFileSync(OUT, JSON.stringify(res, null, 1) + '\n');
console.log(JSON.stringify({ verdict: res.verdict, failures: res.failures.length, peakRssMb: res.peakRssMb }));
process.exit(res.verdict === 'PASS' ? 0 : 1);
