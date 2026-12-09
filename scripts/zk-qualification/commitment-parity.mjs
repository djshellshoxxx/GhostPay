#!/usr/bin/env node
// GP-ZK-FINAL campaign: commitment / nullifier / derivation boundary cases.
// Original work for GhostPay (UNLICENSED).
//
// A "poseidon-vs-circuit": @ghostpay/pool-sdk commitment()/precommitment()/nullifierHash() (poseidon-lite) versus the
//   circuit's own witness calculator for CommitmentHasher (commitment.wasm, compiled from circomlib). Inputs are
//   boundary-biased: 0, 1, P-1, 2^128-1, 2^128, powers of two, uniform field elements.
// B "field-aliasing": every SDK hash input >= P or < 0 must be rejected (PoolSdkError), because the circuit reduces
//   inputs mod P: x and x+P would otherwise give the same commitment/nullifier (aliasing). The campaign also confirms
//   that the circuit itself aliases, so the SDK guard is load-bearing.
// C "derivation": deriveNoteSecrets() versus an independent node:crypto HKDF implementation of the documented
//   derivation (notes.ts JSDoc, SP-SDK-1); outputs in [1, P), nullifier != secret, distinct across index/chain/pool.
//
// Usage: node scripts/zk-qualification/commitment-parity.mjs [--seed N] [--parity 100000] [--alias 20000] [--derive 10000]
import { createHmac, hkdfSync } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { WitnessCalculatorBuilder } from 'circom_runtime';
import { ART, P, ROOT, requireArtifacts } from './lib/circuit.mjs';
import { Rng } from './lib/rng.mjs';

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, arr) => (a.startsWith('--') ? [...acc, [a.slice(2), arr[i + 1] ?? 'true']] : acc), []));
const SEED = Number(args.seed ?? 20261209);
const N_PARITY = Number(args.parity ?? 100_000);
const N_ALIAS = Number(args.alias ?? 20_000);
const N_DERIVE = Number(args.derive ?? 10_000);
const OUT = args.out ?? join(ROOT, 'docs/qualification/gp-zk-final/evidence/commitment-parity.json');
const sdk = await import(join(ROOT, 'packages/pool-sdk/dist/index.js'));
requireArtifacts('commitment', ['wasm']);
const wc = await WitnessCalculatorBuilder(readFileSync(ART.commitment.wasm));
const circuit = async (value, label, nullifier, secret) => {
  const w = await wc.calculateWitness({ value, label, nullifier, secret }, true);
  return { commitment: w[1], nullifierHash: w[2] };
};
const MAXV = (1n << 128n) - 1n;
const t0 = Date.now();
const findings = [];
const sub = {};

// ---- A ----
{
  let executed = 0;
  let passed = 0;
  for (let i = 0; i < N_PARITY; i++) {
    const r = new Rng(SEED, i);
    const fe = () => r.edgy(0n, P - 1n);
    const value = r.int(4) === 0 ? fe() : r.edgy(0n, MAXV);
    const label = fe();
    const nullifier = fe();
    const secret = fe();
    const c = await circuit(value, label, nullifier, secret);
    const pre = sdk.precommitment({ nullifier, secret });
    const com = sdk.commitment(value, label, pre);
    const nh = sdk.nullifierHash(nullifier);
    executed++;
    if (com === c.commitment && nh === c.nullifierHash) passed++;
    else if (findings.length < 20) findings.push({ sub: 'poseidon-vs-circuit', seed: SEED, index: i, value: String(value), label: String(label) });
  }
  sub['poseidon-vs-circuit'] = { target: N_PARITY, executed, passed, findings: findings.filter((f) => f.sub === 'poseidon-vs-circuit') };
}

// ---- B ----
{
  let executed = 0;
  let passed = 0;
  let circuitAliases = 0;
  const isSdkError = (e) => e instanceof sdk.PoolSdkError;
  for (let i = 0; i < N_ALIAS; i++) {
    const r = new Rng(SEED, 1_000_000 + i);
    const base = r.below(P);
    const bad = r.pick([base + P, base + 2n * P, (1n << 256n) - 1n - r.below(1000n), -1n - r.below(1000n), P]);
    const ok = r.below(P);
    const pos = r.int(6);
    let rejected = false;
    try {
      if (pos === 0) sdk.nullifierHash(bad);
      else if (pos === 1) sdk.precommitment({ nullifier: bad, secret: ok });
      else if (pos === 2) sdk.precommitment({ nullifier: ok, secret: bad });
      else if (pos === 3) sdk.commitment(bad, ok, ok);
      else if (pos === 4) sdk.commitment(ok, bad, ok);
      else sdk.commitment(ok, ok, bad);
    } catch (e) {
      rejected = isSdkError(e);
      if (!rejected && findings.length < 40) findings.push({ sub: 'field-aliasing', index: i, error: String(e) });
    }
    executed++;
    if (rejected) passed++;
    else if (findings.length < 40 && !findings.some((f) => f.index === i)) findings.push({ sub: 'field-aliasing', index: i, pos, bad: String(bad), note: 'accepted a non-field input' });
    // Show the circuit aliases (x vs x + P): every 100th case, for the evidence record.
    if (i % 100 === 0 && bad > 0n && bad >= P && bad < 4n * P) {
      const a = await circuit(1n, 2n, bad % P, 3n);
      const b = await circuit(1n, 2n, bad, 3n);
      if (a.nullifierHash === b.nullifierHash && a.commitment === b.commitment) circuitAliases++;
    }
  }
  sub['field-aliasing'] = { target: N_ALIAS, executed, passed, circuitAliasesObserved: circuitAliases, findings: findings.filter((f) => f.sub === 'field-aliasing') };
}

// ---- C ----
{
  const SALT = Buffer.from('ghostpay/shielded-pool/v1');
  const u32be = (n) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
  const os2ip = (b) => BigInt('0x' + Buffer.from(b).toString('hex'));
  // RFC 5869 HKDF via node:crypto (OpenSSL), independent of @noble/hashes used by the SDK.
  const refDerive = (seed, chainId, pool, index) => {
    const poolSeed = Buffer.from(hkdfSync('sha256', seed, SALT, Buffer.concat([u32be(chainId), Buffer.from(pool.slice(2), 'hex')]), 32));
    // GPZK-01: the spec text (shielded-pool.md 278, pool-sdk README, notes.ts JSDoc) says HKDF-Expand(poolSeed, ...),
    // but the implementation runs full HKDF (Extract with an empty salt, then Expand). The reference below follows the
    // implementation (the only behaviour that recovers existing notes); `specAsWritten` records the literal spec.
    const scalar = (tag, specAsWritten = false) => {
      for (let ctr = 0; ctr < 256; ctr++) {
        const info = Buffer.concat([Buffer.from(tag), u32be(index), ctr === 0 ? Buffer.alloc(0) : Buffer.from([ctr])]);
        const okm = specAsWritten ? hkdfExpand(poolSeed, info, 64) : Buffer.from(hkdfSync('sha256', poolSeed, Buffer.alloc(0), info, 64));
        const v = os2ip(okm) % P;
        if (v !== 0n) return v;
      }
      throw new Error('exhausted');
    };
    return { nullifier: scalar('n'), secret: scalar('s'), specAsWrittenNullifier: scalar('n', true) };
  };
  let executed = 0;
  let passed = 0;
  let specAsWrittenMatches = 0;
  const chains = sdk.POOL_CHAIN_IDS;
  for (let i = 0; i < N_DERIVE; i++) {
    const r = new Rng(SEED, 2_000_000 + i);
    const seed = r.bytes(16 + r.int(48));
    const chainId = r.pick(chains);
    const pool = '0x' + Buffer.from(r.bytes(20)).toString('hex');
    const index = r.int(4) === 0 ? r.pick([0, 1, 0xffffffff, 0xfffffffe]) : r.int(1_000_000);
    const got = sdk.deriveNoteSecrets((f) => f(new Uint8Array(seed)), chainId, pool, index);
    const want = refDerive(Buffer.from(seed), chainId, pool.toLowerCase(), index);
    const inRange = got.nullifier > 0n && got.nullifier < P && got.secret > 0n && got.secret < P && got.nullifier !== got.secret;
    // Domain separation: neighbouring index, other chain and other pool must all differ.
    const other = sdk.deriveNoteSecrets((f) => f(new Uint8Array(seed)), chainId, pool, index === 0xffffffff ? index - 1 : index + 1);
    const otherChain = chains.find((c) => c !== chainId);
    const oc = otherChain === undefined ? null : sdk.deriveNoteSecrets((f) => f(new Uint8Array(seed)), otherChain, pool, index);
    const separated = other.nullifier !== got.nullifier && (oc === null || oc.nullifier !== got.nullifier);
    if (want.specAsWrittenNullifier === got.nullifier) specAsWrittenMatches++;
    executed++;
    if (got.nullifier === want.nullifier && got.secret === want.secret && inRange && separated) passed++;
    else if (findings.length < 60) findings.push({ sub: 'derivation', index: i, match: got.nullifier === want.nullifier && got.secret === want.secret, inRange, separated });
  }
  sub.derivation = { target: N_DERIVE, executed, passed, specAsWrittenMatches, note: 'GPZK-01: literal spec (HKDF-Expand only) matches 0 cases; implementation = HKDF(salt=empty) Extract+Expand', findings: findings.filter((f) => f.sub === 'derivation') };
}

function hkdfExpand(prk, info, length) {
  // RFC 5869 section 2.3: T(0) = empty, T(i) = HMAC-SHA256(PRK, T(i-1) || info || i).
  let t = Buffer.alloc(0);
  const out = [];
  let have = 0;
  for (let i = 1; have < length; i++) {
    t = createHmac('sha256', prk).update(Buffer.concat([t, info, Buffer.from([i])])).digest();
    out.push(t);
    have += t.length;
  }
  return Buffer.concat(out).subarray(0, length);
}

const allPass = Object.values(sub).every((s) => s.executed >= s.target && s.passed === s.executed);
const result = {
  campaign: 'commitment-parity',
  seed: SEED,
  node: process.version,
  durationSec: Math.round((Date.now() - t0) / 1000),
  subCampaigns: sub,
  verdict: allPass ? 'PASS' : 'FAIL',
  limitations: ['Solidity PoseidonT3/T4 parity is covered by settlement.mjs (every deposit) and pool-contracts PoseidonAndTree.t.sol, not here.'],
};
mkdirSync(dirname(OUT), { recursive: true });
writeFileSync(OUT, JSON.stringify(result, null, 1) + '\n');
console.log(JSON.stringify({ verdict: result.verdict, durationSec: result.durationSec, sub: Object.fromEntries(Object.entries(sub).map(([k, v]) => [k, `${v.passed}/${v.executed} (target ${v.target})`])) }));
process.exit(allPass ? 0 : 1);
