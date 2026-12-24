#!/usr/bin/env node
// GP-ZK-FINAL campaign: pool-sdk client-side state machine, note recovery and note-store fuzzing.
// Original work for GhostPay (UNLICENSED).
//
// Sub-campaigns. Every case is replayable from (--seed, stream) via new Rng(seed, stream); `--replay sub:i` reruns one.
//   state-machine     2,000 sequences x 50 operations (stream = sequence index). Drives planDeposit, prepareWithdrawal
//                     and prepareRagequit against lib/oracle.mjs and the hand-written client predicate below, applies
//                     every accepted withdrawal to BOTH the oracle and a SyncedPool fed with synthetic Deposited /
//                     Withdrawn / Ragequit events, and after every operation checks oracle.checkInvariants(), the
//                     mirror root against lib RefLeanImt and the SDK spent view of every note against the oracle.
//   recovery          10,000 random histories (stream = 10,000,000 + i). recoverNotes against an independent lineage
//                     model whose unspent set is cross-checked with the oracle; injections: truncated history then
//                     extension, re-sent / internally duplicated / replayed events, shuffled and chunked batches,
//                     out-of-order batches, reorg by rollbackTo and by syncPool reorgDepth, foreign and empty seeds,
//                     wrong pool, unknown event kind.
//   record-corruption 4 probes per recovery history (stream = 40,000,000 + i): toRecord / restoreNotes round trip and
//                     random corruption of the serialized record (structured field mutations and JSON text edits).
//   encrypted-store   20 round trips (stream = 20,000,000 + i): sealNotes/openNotes and exportSeedEncrypted/
//                     importSeedEncrypted with bit-flipped ciphertexts, flipped IVs, wrong seeds, wrong passphrases.
//   derivation-spec   1,000 deriveNoteSecrets tuples (stream = 30,000,000 + i) against the spec formula
//                     (shielded-pool.md 6.3) and against the HKDF variant the implementation uses.
//
// Independence: expectations come from lib/oracle.mjs (value semantics), lib/circuit.mjs (poseidon-lite H, RefLeanImt,
// rootFromPath), node:crypto HKDF/HMAC (note-secret derivation), a hand-written ABI encoder with @noble keccak_256
// (context, deposit calldata) and the client predicate in expectWithdraw(), written from shielded-pool.md 6.1-6.3 and
// the documented prepareWithdrawal guards. Production code is called only as the system under test or to generate
// inputs (note secrets via deriveNoteSecrets as the task prescribes, SP-PAY announcements via buildSpPayAnnounce).
//
// Usage: node scripts/zk-qualification/fuzz-sdk-state.mjs [--seed N] [--scale F] [--restart] [--only sm,rec,enc,der]
//        [--out file] [--checkpoint file] [--replay sm:12|rec:7|enc:3|der:5]
import { createHash, createHmac, hkdfSync } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { getAddress } from 'viem';
import { DEPTH, H, P, ROOT, RefLeanImt, rootFromPath } from './lib/circuit.mjs';
import { MAX_VALUE, POOL as ORACLE_POOL, PoolOracle, feeCap } from './lib/oracle.mjs';
import { Rng } from './lib/rng.mjs';

const SDK_DIST = join(ROOT, 'packages/pool-sdk/dist');
/** SHA-256 over the loaded pool-sdk dist (*.js, sorted): pins the evidence to the exact build under test. */
function distHash() {
  const h = createHash('sha256');
  for (const f of readdirSync(SDK_DIST).filter((x) => x.endsWith('.js')).sort()) h.update(f).update(readFileSync(join(SDK_DIST, f)));
  return h.digest('hex');
}
const DIST_SHA256_AT_LOAD = distHash();
const sdk = await import(join(SDK_DIST, 'index.js'));
const cc = await import(join(ROOT, 'packages/core-crypto/dist/index.js'));
/**
 * Build detection. The PR #896 head build has none of the GPZK audit fixes; a build with them (findSettledWithdrawal,
 * RECOVERY_GAP exported) documents different crowd and recovery-scan contracts, which the references below follow.
 */
const GPZK_BUILD = typeof sdk.findSettledWithdrawal === 'function' && typeof sdk.RECOVERY_GAP === 'number';
/** Documented gap (pool-sdk DEVIATIONS, GPZK-04: 20 unused indices), not read from the SDK; the export is checked. */
const DOC_RECOVERY_GAP = 20;
const RECOVERY_GAP = GPZK_BUILD ? DOC_RECOVERY_GAP : 0;
const SCRIPT_SHA256 = createHash('sha256').update(readFileSync(new URL(import.meta.url))).digest('hex');
function gitInfo() {
  try {
    const head = execFileSync('git', ['-C', ROOT, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    const branch = execFileSync('git', ['-C', ROOT, 'rev-parse', '--abbrev-ref', 'HEAD'], { encoding: 'utf8' }).trim();
    const dirty = execFileSync('git', ['-C', ROOT, 'status', '--porcelain', '--', 'packages/pool-sdk/src'], { encoding: 'utf8' }).trim();
    return { head, branch, poolSdkSrcDirtyFiles: dirty ? dirty.split('\n').length : 0 };
  } catch {
    return { head: 'unknown' };
  }
}

// ---------------------------------------------------------------------------------------------------------------
// CLI, targets, persistence
// ---------------------------------------------------------------------------------------------------------------
const argv = process.argv.slice(2);
const args = {};
for (let i = 0; i < argv.length; i++) {
  if (!argv[i].startsWith('--')) continue;
  const next = argv[i + 1];
  args[argv[i].slice(2)] = next === undefined || next.startsWith('--') ? 'true' : next;
}
const SEED = Number(args.seed ?? 20261209);
const SCALE = Number(args.scale ?? 1);
if (!Number.isInteger(SEED) || SEED < 0 || SEED > 0xffffffff) throw new Error('--seed must be a uint32');
if (!(SCALE > 0 && SCALE <= 1)) throw new Error('--scale must be in (0, 1]');
const OUT = args.out ?? join(ROOT, 'docs/qualification/gp-zk-final/evidence/fuzz-sdk-state.json');
const CKPT = args.checkpoint ?? OUT.replace(/\.json$/, '.checkpoint.json');
const ONLY = new Set((args.only ?? 'sm,rec,enc,der').split(','));

const SM_OPS = 50;
const BASE = { smSeq: 2_000, rec: 10_000, enc: 20, der: 1_000 };
const N = {
  smSeq: Math.ceil(BASE.smSeq * SCALE),
  rec: Math.ceil(BASE.rec * SCALE),
  enc: Math.ceil(BASE.enc * SCALE),
  der: Math.ceil(BASE.der * SCALE),
};
const PROBES_PER_REC = 4;
const STREAM = { sm: 0, rec: 10_000_000, enc: 20_000_000, der: 30_000_000, corrupt: 40_000_000, recCtl: 50_000_000, recFork: 60_000_000 };
const SUBS = {
  'state-machine': { target: N.smSeq * SM_OPS, unit: 'operations' },
  recovery: { target: N.rec, unit: 'histories' },
  'record-corruption': { target: N.rec * PROBES_PER_REC, unit: 'corruption probes' },
  'encrypted-store': { target: N.enc, unit: 'round trips' },
  'derivation-spec': { target: N.der, unit: 'derivation tuples' },
};

const freshState = () => ({
  version: 1,
  seed: SEED,
  scale: SCALE,
  started: new Date().toISOString(),
  elapsedMs: 0,
  next: { sm: 0, rec: 0, enc: 0, der: 0 },
  runs: [],
  subs: Object.fromEntries(Object.entries(SUBS).map(([k, v]) => [k, { target: v.target, unit: v.unit, executed: 0, passed: 0, findings: [], details: {} }])),
});

const REPLAY = args.replay;
let st = freshState();
if (!REPLAY && args.restart !== 'true' && existsSync(CKPT)) {
  const prev = JSON.parse(readFileSync(CKPT, 'utf8'));
  if (prev.version === 1 && prev.seed === SEED && prev.scale === SCALE) st = prev;
}
let runStart = Date.now();
if (!REPLAY) {
  st.runs ??= [];
  st.runs.push({ startedAt: new Date().toISOString(), distSha256: DIST_SHA256_AT_LOAD, resumeFrom: { ...st.next } });
  if (st.runs.some((r) => r.distSha256 !== DIST_SHA256_AT_LOAD)) {
    throw new Error('checkpoint was produced with a different pool-sdk dist; rerun with --restart');
  }
}
function saveCheckpoint() {
  st.elapsedMs += Date.now() - runStart;
  runStart = Date.now();
  mkdirSync(dirname(CKPT), { recursive: true });
  writeFileSync(`${CKPT}.tmp`, JSON.stringify(st, null, 1) + '\n');
  renameSync(`${CKPT}.tmp`, CKPT);
}

// ---------------------------------------------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------------------------------------------
const ZERO = '0x0000000000000000000000000000000000000000';
const CHAINS = [31337, 11155111, 84532];
const TX = `0x${'ab'.repeat(32)}`;
const lc = (a) => String(a).toLowerCase();
const hex = (u8) => Buffer.from(u8).toString('hex');
const randAddr = (rng) => `0x${hex(rng.bytes(20))}`;
const bmax = (a, b) => (a > b ? a : b);
function pickW(rng, pairs) {
  const total = pairs.reduce((s, [, w]) => s + w, 0);
  let r = rng.int(total);
  for (const [v, w] of pairs) {
    if (r < w) return v;
    r -= w;
  }
  return pairs[pairs.length - 1][0];
}
/** Formats an address as checksummed, lowercase or upper-hex (all denote the same 20 bytes). */
function fmtAddr(rng, a) {
  const r = rng.int(3);
  if (r === 0) return getAddress(a);
  if (r === 1) return lc(a);
  return `0x${lc(a).slice(2).toUpperCase()}`;
}
function rngSource(rng) {
  return {
    getRandomValues(a) {
      for (let i = 0; i < a.length; i++) a[i] = rng.u32() & 0xff;
      return a;
    },
  };
}
function shuffle(rng, xs) {
  const out = [...xs];
  for (let i = out.length - 1; i > 0; i--) {
    const j = rng.int(i + 1);
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}
/** JSON-safe deep copy (bigint -> decimal string, bytes -> hex). */
function js(x, depth = 0) {
  if (depth > 6) return '[deep]';
  if (typeof x === 'bigint') return x.toString();
  if (x instanceof Uint8Array) return `0x${hex(x)}`;
  if (Array.isArray(x)) return x.slice(0, 40).map((v) => js(v, depth + 1));
  if (x && typeof x === 'object') {
    const o = {};
    for (const [k, v] of Object.entries(x)) if (typeof v !== 'function') o[k] = js(v, depth + 1);
    return o;
  }
  if (typeof x === 'number' && !Number.isFinite(x)) return String(x);
  return x;
}
function attempt(f) {
  try {
    return { ok: true, value: f() };
  } catch (e) {
    return errOf(e);
  }
}
async function attemptAsync(f) {
  try {
    return { ok: true, value: await f() };
  } catch (e) {
    return errOf(e);
  }
}
function errOf(e) {
  const sdkErr = e instanceof sdk.PoolSdkError;
  return { ok: false, sdkErr, code: sdkErr ? e.code : `foreign:${e?.name ?? typeof e}`, msg: String(e?.message ?? e).split('\n')[0].slice(0, 160) };
}
const outcome = (r) => (r.ok ? 'accept' : r.code);

// ---------------------------------------------------------------------------------------------------------------
// Independent references
// ---------------------------------------------------------------------------------------------------------------
const u256 = (x) => {
  if (typeof x !== 'bigint' || x < 0n || x >= 1n << 256n) throw new Error(`u256 out of range: ${x}`);
  return x.toString(16).padStart(64, '0');
};
const encAddr = (a) => lc(a).slice(2).padStart(64, '0');
const keccakHex = (h) => hex(keccak_256(Buffer.from(h, 'hex')));
const DEPOSIT_SELECTOR = keccakHex(Buffer.from('deposit(uint256,uint256)').toString('hex')).slice(0, 8);

/** abi.encode(Withdrawal w, uint256 scope) by hand (dynamic tuple: 0x40 head offset, announce tail), keccak, mod P. */
function refContext(w, scope) {
  const ann = w.announce === '0x' ? '' : lc(w.announce).slice(2);
  const alen = ann.length / 2;
  const annPadded = ann.padEnd(Math.ceil(alen / 32) * 64, '0');
  const tuple = encAddr(w.recipient) + encAddr(w.relayer) + u256(w.relayerFee) + encAddr(w.feeTo) + u256(w.deadline) + encAddr(w.aspPublisher) + u256(0xe0n) + u256(BigInt(alen)) + annPadded;
  return BigInt(`0x${keccakHex(u256(0x40n) + u256(scope) + tuple)}`) % P;
}
const refDepositCalldata = (value, pre) => `0x${DEPOSIT_SELECTOR}${u256(value)}${u256(pre)}`;

const SALT = Buffer.from('ghostpay/shielded-pool/v1');
const u32be = (n) => {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n >>> 0);
  return b;
};
const os2ip = (b) => BigInt(`0x${Buffer.from(b).toString('hex')}`);
/** RFC 5869 HKDF-Expand only (the spec text: "HKDF-Expand(poolSeed, info, 64)"). */
function hkdfExpand(prk, info, len) {
  let t = Buffer.alloc(0);
  const out = [];
  for (let i = 1; out.length * 32 < len; i++) {
    t = createHmac('sha256', prk).update(Buffer.concat([t, info, Buffer.from([i])])).digest();
    out.push(t);
  }
  return Buffer.concat(out).subarray(0, len);
}
/**
 * Note-secret derivation written from shielded-pool.md 6.3 with node:crypto. variant 'spec' = HKDF-Expand(poolSeed, ...)
 * exactly as the spec, README and TSDoc state; variant 'impl' = full HKDF (Extract with an empty salt, then Expand),
 * which is what the implementation computes (see the derivation-spec sub-campaign).
 */
function refDerive(seed, chainId, pool, index, variant = 'impl') {
  const poolSeed = Buffer.from(hkdfSync('sha256', seed, SALT, Buffer.concat([u32be(chainId), Buffer.from(lc(pool).slice(2), 'hex')]), 32));
  const scalar = (tag) => {
    for (let ctr = 0; ctr < 256; ctr++) {
      const info = Buffer.concat([Buffer.from(tag), u32be(index), ctr === 0 ? Buffer.alloc(0) : Buffer.from([ctr])]);
      const okm = variant === 'spec' ? hkdfExpand(poolSeed, info, 64) : Buffer.from(hkdfSync('sha256', poolSeed, Buffer.alloc(0), info, 64));
      const v = os2ip(okm) % P;
      if (v !== 0n) return v;
    }
    throw new Error('derivation exhausted');
  };
  return { nullifier: scalar('n'), secret: scalar('s') };
}

/** NoteRecord v1 schema, written from the store format (store.ts docs / DEVIATIONS 15), independent of validateRecord. */
function canonDec(s, max) {
  return typeof s === 'string' && /^(0|[1-9][0-9]*)$/.test(s) && s.length <= max.toString().length && BigInt(s) <= max;
}
function recordSchemaValid(r) {
  if (typeof r !== 'object' || r === null || Array.isArray(r)) return false;
  if (typeof r.chainId !== 'number' || !CHAINS.includes(r.chainId)) return false;
  if (typeof r.pool !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(r.pool)) return false;
  if (typeof r.index !== 'number' || !Number.isInteger(r.index) || r.index < 0 || r.index > 0xffffffff) return false;
  if (!canonDec(r.value, MAX_VALUE) || !canonDec(r.label, P - 1n)) return false;
  if ('leafIndex' in r && r.leafIndex !== undefined && (typeof r.leafIndex !== 'number' || !Number.isInteger(r.leafIndex) || r.leafIndex < 0 || r.leafIndex >= 2 ** 32)) return false;
  return typeof r.spent === 'boolean';
}

// ---------------------------------------------------------------------------------------------------------------
// Findings
// ---------------------------------------------------------------------------------------------------------------
let VERBOSE = false;
const REPLAY_FINDINGS = [];
/** Aggregates by class; `breakdown` (optional) sub-classifies one root cause and keeps the first repro of each kind. */
function finding(ctx, cls, severity, description, inputs, breakdown) {
  ctx.failed = true;
  if (REPLAY) {
    REPLAY_FINDINGS.push({ class: cls, breakdown, severity, description, repro: ctx.repro, inputs: js(inputs) });
    return;
  }
  const sub = st.subs[ctx.sub];
  let f = sub.findings.find((x) => x.class === cls);
  if (!f) {
    f = { class: cls, severity, description, count: 0, firstRepro: { ...ctx.repro, inputs: js(inputs) } };
    sub.findings.push(f);
  }
  f.count++;
  if (breakdown !== undefined) {
    f.breakdown ??= {};
    f.breakdown[breakdown] ??= { count: 0, firstRepro: { ...ctx.repro, inputs: js(inputs) } };
    f.breakdown[breakdown].count++;
  }
  if (VERBOSE) console.error(`FINDING ${cls}`, JSON.stringify(js(inputs)).slice(0, 400));
}
function bump(sub, path, by = 1) {
  const d = st.subs[sub].details;
  const parts = path.split('.');
  let o = d;
  for (const p of parts.slice(0, -1)) o = o[p] ??= {};
  const last = parts[parts.length - 1];
  o[last] = (o[last] ?? 0) + by;
}

// ---------------------------------------------------------------------------------------------------------------
// C. State machine
// ---------------------------------------------------------------------------------------------------------------
const SM = 'state-machine';
const OTHER_CHAINS = (c) => [...CHAINS.filter((x) => x !== c), 1];

function smInit(rng) {
  const chainId = rng.pick(CHAINS);
  const pool = getAddress(randAddr(rng));
  const bps = rng.pick([0n, 1n, 7n, 100n, 250n, 999n, 1000n, 1000n]);
  const maxDeposit = rng.int(10) < 7 ? MAX_VALUE : rng.edgy(1_000_000n, MAX_VALUE);
  const seeds = { A: rng.bytes(16 + rng.int(49)), B: rng.bytes(32) };
  const withSeed = { A: (f) => f(seeds.A.slice()), B: (f) => f(seeds.B.slice()) };
  const depositors = { A: [randAddr(rng), randAddr(rng)], B: [randAddr(rng)], X: [randAddr(rng), randAddr(rng)] };
  const balances = {};
  for (const list of Object.values(depositors)) for (const a of list) balances[a] = 1n << 200n;
  return {
    chainId,
    pool,
    bps,
    maxDeposit,
    seeds,
    withSeed,
    scope: rng.below(P),
    depositors,
    relayers: [randAddr(rng), randAddr(rng)],
    feeTos: [randAddr(rng), randAddr(rng)],
    token: rng.bool() ? ZERO : randAddr(rng),
    oracle: new PoolOracle({ maxRelayerFeeBps: bps, maxDeposit }, balances),
    synced: new sdk.SyncedPool(chainId, pool, 1n),
    ref: new RefLeanImt(),
    block: 1n,
    lastBlock: 0n,
    notes: new Map(), // oracle id -> model note
    byNullifier: new Map(),
    byCommitment: new Map(),
    leafOf: new Map(), // commitment -> first leaf index
    withdrawn: new Set(),
    ragequit: new Set(),
    depositPres: new Set(),
    labelDep: new Map(), // label -> depositor exactly as written in the event
    labels: [],
    depositLog: [], // { value, block }
    usedIdx: { A: new Map(), B: new Map() },
    nextIdx: { A: 0, B: 0 },
    usedRecipients: [],
    derived: new Map(),
    meta: undefined,
  };
}

/** Owner note secrets: SDK deriveNoteSecrets (input generation, per the campaign brief) cross-checked with refDerive. */
function ownerSecrets(S, ctx, owner, index) {
  const key = `${owner}:${index}`;
  const hit = S.derived.get(key);
  if (hit) return hit;
  const s = sdk.deriveNoteSecrets(S.withSeed[owner], S.chainId, S.pool, index);
  const r = refDerive(S.seeds[owner], S.chainId, S.pool, index);
  if (s.nullifier !== r.nullifier || s.secret !== r.secret) {
    finding(ctx, 'derivation-differs-from-node-crypto-hkdf', 'high', 'deriveNoteSecrets differs from the independent node:crypto HKDF(extract+expand) derivation', { owner, index });
  }
  S.derived.set(key, r);
  return r;
}
const refSecrets = (S, owner, index) => {
  const key = `${owner}:${index}`;
  let r = S.derived.get(key);
  if (!r) {
    r = refDerive(S.seeds[owner], S.chainId, S.pool, index);
    S.derived.set(key, r);
  }
  return r;
};

function smAppend(S, evts) {
  S.synced.append(evts, S.block);
  S.lastBlock = S.block;
  S.block += 1n + BigInt(Math.floor(Number(S.block % 3n)));
}

function addNote(S, n) {
  n.pre = H.pre(n.nullifier, n.secret);
  n.commitment = H.commitment(n.value, n.label, n.pre);
  n.nh = H.nullifierHash(n.nullifier);
  n.leafIndex = S.ref.size;
  S.ref.insert(n.commitment);
  S.notes.set(n.id, n);
  S.byNullifier.set(n.nullifier, n);
  S.byCommitment.set(n.commitment, n);
  if (!S.leafOf.has(n.commitment)) S.leafOf.set(n.commitment, n.leafIndex);
  if (n.owner !== 'X') S.usedIdx[n.owner].set(n.index, n.id);
}

function genDepositValue(rng, S) {
  return pickW(rng, [
    [() => 1n + rng.below(1_000_000n), 40],
    [() => rng.edgy(1n, 1n << 64n), 20],
    [() => rng.edgy(1n, MAX_VALUE), 15],
    [() => S.maxDeposit, 5],
    [() => S.maxDeposit + 1n, 5],
    [() => 0n, 5],
    [() => MAX_VALUE + 1n, 5],
    [() => 1n, 5],
  ])();
}

function opDeposit(S, rng, ctx) {
  const owner = pickW(rng, [['A', 6], ['B', 2], ['X', 2]]);
  const value = genDepositValue(rng, S);
  const depositor = rng.pick(S.depositors[owner]);
  let secrets;
  let index = -1;
  if (owner === 'X') {
    secrets = { nullifier: 1n + rng.below(P - 1n), secret: 1n + rng.below(P - 1n) };
  } else {
    if (rng.int(25) === 0) {
      const bad = rng.pick([-1, 2 ** 32, 1.5, Number.NaN]);
      const r = attempt(() => sdk.planDeposit(S.withSeed[owner], S.chainId, S.pool, bad, 1n));
      bump(SM, 'deposit.badIndexProbes');
      if (outcome(r) !== 'INVALID_INPUT') finding(ctx, 'planDeposit-accepts-invalid-index', 'medium', 'planDeposit must refuse an index outside the uint32 range with INVALID_INPUT', { bad: String(bad), got: outcome(r), msg: r.msg });
    }
    index = S.nextIdx[owner];
    secrets = ownerSecrets(S, ctx, owner, index);
    const pre = H.pre(secrets.nullifier, secrets.secret);
    const clientValid = value > 0n && value <= MAX_VALUE;
    const r = attempt(() => sdk.planDeposit(S.withSeed[owner], S.chainId, fmtAddr(rng, S.pool), index, value));
    bump(SM, `deposit.planDeposit.${clientValid ? 'valid' : 'invalid'}.${outcome(r)}`);
    if (clientValid !== r.ok || (!r.ok && r.code !== 'INVALID_INPUT')) {
      finding(ctx, 'planDeposit-predicate-mismatch', 'high', 'planDeposit accept/reject differs from 0 < value <= MAX_VALUE', { value, index, got: outcome(r), msg: r.msg });
    } else if (r.ok) {
      const p = r.value;
      if (p.precommitment !== pre || lc(p.data) !== refDepositCalldata(value, pre) || p.index !== index) {
        finding(ctx, 'planDeposit-output-mismatch', 'high', 'planDeposit precommitment / calldata / index differ from Poseidon2(n,s) and the hand-encoded deposit(uint256,uint256)', { value, index, data: p.data, expected: refDepositCalldata(value, pre) });
      }
    }
  }
  const o = S.oracle.deposit(depositor, value);
  bump(SM, `deposit.oracle.${o.ok ? 'ok' : o.reason}`);
  if (!o.ok) return;
  const label = BigInt(`0x${keccakHex(u256(S.scope) + u256(S.oracle.nonce))}`) % P;
  const pre = H.pre(secrets.nullifier, secrets.secret);
  // Events from the SDK's viemPoolRpc carry checksummed depositors; a custom PoolRpc may pass them as returned (lowercase).
  const evDepositor = rng.int(5) === 0 ? lc(depositor) : getAddress(depositor);
  if (evDepositor !== getAddress(depositor)) bump(SM, 'deposit.lowercaseDepositorEvents');
  const note = { id: o.id, owner, index, value, label, nullifier: secrets.nullifier, secret: secrets.secret, kind: 'deposit', depositor, evDepositor };
  addNote(S, note);
  const evt = { kind: 'deposit', blockNumber: S.block, logIndex: rng.int(4), txHash: TX, depositor: evDepositor, commitment: note.commitment, label, value, precommitment: pre };
  smAppend(S, [evt]);
  S.depositPres.add(pre);
  if (!S.labelDep.has(label)) S.labelDep.set(label, evDepositor);
  S.labels.push(label);
  S.depositLog.push({ value, block: evt.blockNumber, label });
  if (owner !== 'X') S.nextIdx[owner] = Math.max(S.nextIdx[owner], index + 1);
}

const live = (S, n) => !S.withdrawn.has(n.id) && !S.ragequit.has(n.id);
function notesWhere(S, f) {
  return [...S.notes.values()].filter(f);
}
const sdkNote = (S, n, over = {}) => ({ chainId: S.chainId, pool: S.pool, index: n.index, value: n.value, label: n.label, nullifier: n.nullifier, secret: n.secret, leafIndex: n.leafIndex, ...over });

function genW(rng, v) {
  if (v <= 0n) return rng.pick([0n, 1n, 5n]);
  return pickW(rng, [
    [() => 1n + rng.below(v), 40],
    [() => v, 15],
    [() => 1n, 7],
    [() => v - 1n, 6],
    [() => v + 1n, 6],
    [() => 0n, 4],
    [() => MAX_VALUE, 3],
    [() => MAX_VALUE + 1n, 3],
    [() => -1n, 2],
    [() => rng.edgy(1n, v), 14],
  ])();
}
function genFee(rng, w, bps) {
  const cap = w > 0n ? feeCap(w, bps) : 0n;
  return pickW(rng, [
    [() => 0n, 30],
    [() => cap, 20],
    [() => cap + 1n, 12],
    [() => rng.below(cap + 1n), 15],
    [() => (cap > 0n ? cap - 1n : 0n), 5],
    [() => (w > 0n ? w : 1n), 5],
    [() => (w > 0n ? w + 1n : 2n), 4],
    [() => -1n, 3],
    [() => 1n << 255n, 3],
    [() => (w > 0n ? rng.below(w + 1n) : 0n), 3],
  ])();
}

/**
 * Client-checkable predicate of prepareWithdrawal, written from shielded-pool.md 6.1 (recipient != 0 and != pool,
 * withdrawnValue in (0, 2^128), fee <= floor(w * bps / 10000), feeTo != 0 when fee > 0), SP-SDK-6/7 and the documented
 * guards (spent / ragequit, seed and index continuity, change-index reuse visible in public events, note in tree,
 * ASP membership). Returns the SET of acceptable error codes (empty = must accept): check order is not a spec property.
 */
function expectWithdraw(S, I) {
  const codes = new Set();
  const why = [];
  const add = (c, r) => {
    codes.add(c);
    why.push(`${c}:${r}`);
  };
  const n = I.note;
  if (n.chainId !== S.chainId) add('WRONG_CHAIN', 'note chain');
  if (lc(n.pool) !== lc(S.pool)) add('INVALID_INPUT', 'note pool');
  const real = S.byNullifier.get(n.nullifier);
  if (n.spent === true) add('NOTE_SPENT', 'spent flag');
  if (real && S.withdrawn.has(real.id)) add('NOTE_SPENT', 'nullifier spent');
  if (real && S.ragequit.has(real.id)) add('NOTE_SPENT', 'ragequit');
  const w = I.withdrawnValue;
  const wValid = w > 0n && w <= MAX_VALUE;
  if (!wValid) add('INVALID_INPUT', 'withdrawnValue range');
  const rcp = lc(I.recipient);
  if (rcp === ZERO || rcp === lc(S.pool)) add('BAD_RECIPIENT', 'recipient zero/pool');
  if (I.option === 'SP-EXIT') {
    if (I.announce !== undefined && I.announce !== '0x') add('INVALID_INPUT', 'exit with announce');
    const dep = S.labelDep.get(n.label);
    const forb = new Set((I.forbidden ?? []).map(lc));
    if ((dep !== undefined && lc(dep) === rcp) || forb.has(rcp)) add('BAD_RECIPIENT', 'recipient linked to deposit or used');
  } else if (I.announce === undefined || I.announce === '0x') add('INVALID_INPUT', 'pay without announce');
  const bps = I.maxFeeBps ?? 1000n;
  const bpsValid = bps >= 0n && bps <= 1000n;
  if (!bpsValid) add('INVALID_INPUT', 'maxFeeBps');
  const fee = I.submitter.kind === 'relayer' ? I.submitter.fee : 0n;
  if (fee < 0n) add('INVALID_INPUT', 'negative fee');
  else if (bpsValid && wValid && (fee > feeCap(w, bps) || fee > w)) add('FEE_TOO_HIGH', 'fee bound');
  if (I.submitter.kind === 'relayer' && fee > 0n) {
    const ft = lc(I.submitter.feeTo);
    if (ft === ZERO || ft === lc(S.pool)) add('BAD_RECIPIENT', 'feeTo zero/pool');
  }
  if (I.option === 'SP-PAY' && I.announce !== undefined && I.announce !== '0x') {
    const net = w - fee;
    if (!(net > 0n && net <= MAX_VALUE) || I.announceAmount !== net) add('INVALID_INPUT', 'announce amount');
  }
  if (I.crowdConfirmed !== true && wValid) {
    const c = refCrowd(S, w, I.crowdWindowSec ?? 72 * 3600, I.blockTimeSec ?? 12, aspLabelsOf(I));
    if (c < (I.minCrowd ?? 50)) add('CROWD_TOO_SMALL', `crowd ${c}`);
  }
  if (I.asp.kind === 'publisher' && lc(I.asp.publisher) === ZERO) add('INVALID_INPUT', 'asp publisher zero');
  if (!(I.scope >= 0n && I.scope < P)) add('INVALID_INPUT', 'scope');
  const idxValid = Number.isInteger(n.index) && n.index >= 0 && n.index <= 0xffffffff;
  if (!idxValid) add('INVALID_INPUT', 'note index');
  else {
    const d = refSecrets(S, I.actor, n.index);
    if (d.nullifier !== n.nullifier || d.secret !== n.secret) add('INVALID_INPUT', 'note does not match seed and index');
  }
  let undetectable = false;
  const niValid = Number.isInteger(I.newIndex) && I.newIndex >= 0 && I.newIndex <= 0xffffffff;
  if (!niValid) add('INVALID_INPUT', 'change index');
  else {
    const cs = refSecrets(S, I.actor, I.newIndex);
    const holder = S.byNullifier.get(cs.nullifier);
    const cpre = H.pre(cs.nullifier, cs.secret);
    let detected = false;
    if (holder && !live(S, holder)) {
      add('INVALID_INPUT', 'change nullifier spent or ragequit');
      detected = true;
    }
    if (I.newIndex !== n.index && S.depositPres.has(cpre)) {
      add('INVALID_INPUT', 'change index holds a deposit');
      detected = true;
    }
    if (cs.nullifier === n.nullifier) {
      add('INVALID_INPUT', 'change nullifier equals input');
      detected = true;
    }
    // Documented limit (DEVIATIONS 14): an index used only by a live (or zero-value) change note is invisible in events.
    if (holder && !detected) undetectable = true;
  }
  if (!(n.value > 0n && n.value <= MAX_VALUE)) add('INVALID_INPUT', 'note value');
  else if (wValid && w > n.value) add('INVALID_INPUT', 'withdrawnValue > note value');
  const leaf = H.commitment(n.value, n.label, H.pre(n.nullifier, n.secret));
  if (!S.leafOf.has(leaf)) add('NOTE_NOT_FOUND', 'commitment not in tree');
  if (GPZK_BUILD) {
    // GPZK-03 (fixed build only): a larger deposit sharing this note's precommitment shadows it.
    const npre = H.pre(n.nullifier, n.secret);
    for (const m of S.notes.values()) if (m.kind === 'deposit' && m.pre === npre && m.commitment !== leaf && m.value > n.value) add('NOTE_SHADOWED', 'larger deposit shares nullifier');
  }
  if (I.asp.kind === 'publisher' && !I.asp.labels.includes(n.label)) add('INVALID_INPUT', 'label not in association set');
  return { codes, why, undetectable, leaf };
}

/**
 * Crowd count per the loaded build's documented estimatePoolCrowd contract: deposits with value >= w inside the window
 * (window converted to blocks with blockTimeSec, DEVIATIONS 6); the GPZK build also drops labels ended by a ragequit
 * and, for an ASP withdrawal, labels outside the association set (GPZK-09).
 */
function refCrowd(S, w, windowSec, bt, aspLabels) {
  const blocks = Math.ceil(windowSec / bt);
  const from = S.lastBlock - BigInt(Math.max(0, blocks));
  const ended = GPZK_BUILD ? new Set([...S.ragequit].map((id) => S.notes.get(id).label)) : new Set();
  const inSet = GPZK_BUILD && aspLabels ? new Set(aspLabels) : undefined;
  let c = 0;
  for (const d of S.depositLog) if (d.value >= w && d.block > from && !ended.has(d.label) && (!inSet || inSet.has(d.label))) c++;
  return c;
}
const aspLabelsOf = (I) => (I.asp.kind === 'publisher' ? I.asp.labels : undefined);
const crowdLabel = (c) => (c === 0 ? 'none' : c < 10 ? 'tiny' : c < 50 ? 'small' : 'larger');

function getMeta(S, rng) {
  if (!S.meta) S.meta = cc.encodeMetaAddress(cc.generateKeySet(rngSource(rng)));
  return S.meta;
}

const WCATS = [
  ['unspent', 52],
  ['spent', 6],
  ['ragequit', 5],
  ['zero', 3],
  ['foreign', 5],
  ['wrong-chain', 4],
  ['wrong-pool', 4],
  ['not-in-tree', 4],
  ['altered-value', 4],
  ['altered-label', 3],
  ['spent-flag', 3],
  ['index-mismatch', 3],
  ['linked-recipient', 4],
];

function buildIntent(S, rng) {
  const actor = rng.int(100) < 85 ? 'A' : 'B';
  const other = actor === 'A' ? 'B' : 'A';
  let cat = pickW(rng, WCATS);
  // About half of the plain intents are clean (every parameter valid) so sequences reach deep states; the rest
  // carry independent boundary / fault choices per parameter.
  const clean = cat === 'unspent' && rng.int(100) < 45;
  const ownedLive = notesWhere(S, (n) => n.owner === actor && live(S, n) && n.value > 0n);
  const pickFrom = (list) => (list.length ? rng.pick(list) : undefined);
  let base;
  let note;
  const unspent = () => pickFrom(ownedLive);
  switch (cat) {
    case 'spent':
      base = pickFrom(notesWhere(S, (n) => n.owner === actor && S.withdrawn.has(n.id)));
      break;
    case 'ragequit':
      base = pickFrom(notesWhere(S, (n) => n.owner === actor && S.ragequit.has(n.id)));
      break;
    case 'zero':
      base = pickFrom(notesWhere(S, (n) => n.owner === actor && live(S, n) && n.value === 0n));
      break;
    case 'foreign':
      base = pickFrom(notesWhere(S, (n) => n.owner === other && live(S, n) && n.value > 0n));
      break;
    case 'not-in-tree': {
      const index = S.nextIdx[actor] + 1 + rng.int(5);
      const s = refSecrets(S, actor, index);
      const label = S.labels.length && rng.bool() ? rng.pick(S.labels) : 1n + rng.below(P - 1n);
      note = { chainId: S.chainId, pool: S.pool, index, value: rng.edgy(1n, 1n << 70n), label, nullifier: s.nullifier, secret: s.secret };
      break;
    }
    default:
      base = unspent();
  }
  if (!note && !base) {
    cat = 'unspent';
    base = unspent();
  }
  if (!note && !base) return undefined;
  const isClean = clean && cat === 'unspent';
  if (!note) {
    note = sdkNote(S, base);
    if (cat === 'wrong-chain') note.chainId = rng.pick(OTHER_CHAINS(S.chainId));
    if (cat === 'wrong-pool') note.pool = randAddr(rng);
    if (cat === 'altered-value') {
      const nv = rng.pick([base.value + 1n, base.value - 1n, base.value * 2n, rng.edgy(1n, MAX_VALUE)]);
      note.value = nv > 0n && nv <= MAX_VALUE && nv !== base.value ? nv : base.value + 1n <= MAX_VALUE ? base.value + 1n : base.value - 1n;
    }
    if (cat === 'altered-label') note.label = S.labels.length > 1 ? rng.pick(S.labels.filter((l) => l !== base.label)) : (base.label + 1n) % P;
    if (cat === 'spent-flag') note.spent = true;
    if (cat === 'index-mismatch') note.index = base.index === 0 ? 1 + rng.int(4) : rng.pick([base.index - 1, base.index + 1, 0]);
    if (rng.int(4) === 0) note.pool = fmtAddr(rng, note.pool);
    if (rng.int(8) === 0) note.spent = note.spent ?? false;
    if (rng.int(6) === 0) delete note.leafIndex;
  }
  const v = note.value;
  const w = isClean ? (rng.int(5) === 0 ? v : 1n + rng.below(v)) : genW(rng, v);
  const option = rng.int(isClean ? 7 : 10) === 0 ? 'SP-PAY' : 'SP-EXIT';
  const kind = rng.int(10) < 7 ? 'relayer' : 'self';
  let fee = 0n;
  let submitter;
  const bpsChoice = isClean ? 'pool' : pickW(rng, [['pool', 88], ['omit', 6], ['bad', 6]]);
  let maxFeeBps = S.bps;
  if (bpsChoice === 'omit') maxFeeBps = S.bps === 1000n ? undefined : S.bps;
  if (bpsChoice === 'bad') maxFeeBps = rng.pick([-1n, 1001n, 10_000n]);
  if (kind === 'relayer') {
    fee = isClean ? (rng.bool() ? 0n : rng.below(feeCap(w, S.bps) + 1n)) : genFee(rng, w > 0n ? w : 0n, S.bps);
    const feeTo = isClean ? rng.pick(S.feeTos) : pickW(rng, [[() => rng.pick(S.feeTos), 86], [() => ZERO, 5], [() => S.pool, 5], [() => rng.pick(S.relayers), 4]])();
    const relayer = rng.int(12) === 0 ? ZERO : rng.pick(S.relayers);
    submitter = { kind: 'relayer', relayer: fmtAddr(rng, relayer), feeTo: fmtAddr(rng, feeTo), fee };
  } else {
    submitter = { kind: 'self', submitter: fmtAddr(rng, rng.pick(S.relayers)) };
  }
  let announce;
  let announceAmount;
  let recipient;
  const forbidden = S.usedRecipients.length && rng.bool() ? shuffle(rng, S.usedRecipients).slice(0, 1 + rng.int(3)) : [];
  if (option === 'SP-PAY') {
    const sub = isClean ? 'ok' : pickW(rng, [['ok', 80], ['missing', 7], ['wrong-amount', 8], ['empty', 5]]);
    const net = w - fee;
    const amt = sub === 'wrong-amount' ? (net + 1n > 0n && net + 1n <= MAX_VALUE ? net + 1n : 1n) : net > 0n && net <= MAX_VALUE ? net : 1n;
    if (sub === 'ok' || sub === 'wrong-amount') {
      const b = sdk.buildSpPayAnnounce(getMeta(S, rng), rngSource(rng), S.token, amt);
      announce = b.announce;
      announceAmount = amt;
      recipient = rng.int(10) < 8 ? b.recipient : randAddr(rng);
    } else {
      announce = sub === 'empty' ? '0x' : undefined;
      recipient = randAddr(rng);
    }
  } else {
    if (!isClean && rng.int(25) === 0) {
      announce = sdk.buildSpPayAnnounce(getMeta(S, rng), rngSource(rng), S.token, 1n).announce;
      announceAmount = 1n;
    } else if (!isClean && rng.int(10) === 0) announce = '0x';
    recipient = randAddr(rng);
  }
  const rcat = cat === 'linked-recipient' ? 'depositor' : isClean ? 'fresh' : pickW(rng, [['fresh', 82], ['zero', 4], ['pool', 4], ['depositor', 5], ['forbidden', 5]]);
  if (rcat === 'zero') recipient = ZERO;
  if (rcat === 'pool') recipient = S.pool;
  if (rcat === 'depositor') {
    const d = S.labelDep.get(note.label);
    if (d !== undefined) recipient = d;
  }
  if (rcat === 'forbidden' && forbidden.length) recipient = rng.pick(forbidden);
  recipient = fmtAddr(rng, recipient);
  const aspKind = isClean ? (rng.int(5) === 0 ? 'member' : 'none') : pickW(rng, [['none', 80], ['member', 12], ['nonmember', 4], ['zero-publisher', 4]]);
  let asp = { kind: 'none' };
  if (aspKind !== 'none') {
    let labels = shuffle(rng, S.labels).slice(0, 1 + rng.int(8));
    if (aspKind === 'nonmember') labels = labels.filter((l) => l !== note.label);
    else labels.push(note.label);
    if (labels.length === 0) labels.push(1n + rng.below(P - 1n));
    if (rng.int(5) === 0) labels.push(labels[rng.int(labels.length)]);
    labels = shuffle(rng, labels);
    asp = { kind: 'publisher', publisher: aspKind === 'zero-publisher' ? ZERO : fmtAddr(rng, randAddr(rng)), labels };
  }
  const nicat = isClean ? (rng.int(20) === 0 ? 'gap' : 'next') : pickW(rng, [['next', 72], ['same', 4], ['deposit', 5], ['spent', 3], ['ragequit', 3], ['live-change', 3], ['zero-change', 2], ['gap', 4], ['invalid', 2], ['other-seed-next', 2]]);
  let newIndex = S.nextIdx[actor];
  const usedBy = (f) => [...S.usedIdx[actor].entries()].filter(([, id]) => f(S.notes.get(id))).map(([i]) => i);
  const fromList = (list) => (list.length ? rng.pick(list) : undefined);
  if (nicat === 'same') newIndex = note.index;
  if (nicat === 'deposit') newIndex = fromList(usedBy((m) => m.kind === 'deposit')) ?? newIndex;
  if (nicat === 'spent') newIndex = fromList(usedBy((m) => S.withdrawn.has(m.id))) ?? newIndex;
  if (nicat === 'ragequit') newIndex = fromList(usedBy((m) => S.ragequit.has(m.id))) ?? newIndex;
  if (nicat === 'live-change') newIndex = fromList(usedBy((m) => m.kind === 'change' && live(S, m) && m.value > 0n)) ?? newIndex;
  if (nicat === 'zero-change') newIndex = fromList(usedBy((m) => m.kind === 'change' && m.value === 0n)) ?? newIndex;
  if (nicat === 'gap') newIndex = S.nextIdx[actor] + 1 + rng.int(3);
  if (nicat === 'invalid') newIndex = rng.pick([-1, 2 ** 32, 0.5]);
  if (nicat === 'other-seed-next') newIndex = S.nextIdx[other];
  const scope = !isClean && rng.int(50) === 0 ? rng.pick([P, P + 1n, (1n << 256n) - 1n]) : S.scope;
  const deadline = pickW(rng, [[() => rng.bits(40), 80], [() => 0n, 5], [() => (1n << 256n) - 1n, 5], [() => 1n << 64n, 10]])();
  return {
    actor,
    cat: isClean ? 'clean' : cat,
    base,
    note,
    withdrawnValue: w,
    option,
    recipient,
    rcat,
    submitter,
    maxFeeBps,
    announce,
    announceAmount,
    forbidden: forbidden.map((a) => fmtAddr(rng, a)),
    asp,
    nicat,
    newIndex,
    scope,
    deadline,
    crowdConfirmed: true,
  };
}

function intentArgs(S, I, over = {}) {
  const a = {
    option: I.option,
    withSeed: S.withSeed[I.actor],
    synced: S.synced,
    note: I.note,
    scope: I.scope,
    withdrawnValue: I.withdrawnValue,
    recipient: I.recipient,
    submitter: I.submitter,
    asp: I.asp,
    deadline: I.deadline,
    newIndex: I.newIndex,
    crowdConfirmed: I.crowdConfirmed,
    ...(I.announce === undefined ? {} : { announce: I.announce }),
    ...(I.forbidden.length ? { forbiddenRecipients: I.forbidden } : {}),
    ...(I.maxFeeBps === undefined ? {} : { maxFeeBps: I.maxFeeBps }),
    ...over,
  };
  return a;
}

const intentSummary = (S, I, exp, got) => ({
  actor: I.actor,
  category: I.cat,
  note: { index: I.note.index, value: I.note.value, label: I.note.label, chainId: I.note.chainId, pool: I.note.pool, spent: I.note.spent },
  noteDepositorEvent: S.labelDep.get(I.note.label),
  withdrawnValue: I.withdrawnValue,
  option: I.option,
  recipient: I.recipient,
  recipientKind: I.rcat,
  submitter: I.submitter,
  maxFeeBps: I.maxFeeBps,
  poolBps: S.bps,
  announceAmount: I.announceAmount,
  asp: I.asp.kind === 'publisher' ? { publisher: I.asp.publisher, labels: I.asp.labels.length } : 'none',
  newIndex: I.newIndex,
  newIndexKind: I.nicat,
  scope: I.scope,
  expected: exp ? [...exp.codes] : undefined,
  expectedWhy: exp?.why,
  got,
});

/** Output checks for an accepted prepareWithdrawal against independent recomputation. */
function checkAccepted(S, I, p, ctx, change) {
  const n = I.note;
  const bad = [];
  const fee = I.submitter.kind === 'relayer' ? I.submitter.fee : 0n;
  const relayer = I.submitter.kind === 'relayer' ? I.submitter.relayer : I.submitter.submitter;
  const expW = {
    recipient: lc(I.recipient),
    relayer: lc(relayer),
    relayerFee: fee,
    feeTo: I.submitter.kind === 'relayer' && fee > 0n ? lc(I.submitter.feeTo) : ZERO,
    deadline: I.deadline,
    aspPublisher: I.asp.kind === 'publisher' ? lc(I.asp.publisher) : ZERO,
    announce: I.option === 'SP-PAY' ? lc(I.announce) : '0x',
  };
  const w = p.withdrawal;
  for (const k of ['recipient', 'relayer', 'feeTo', 'aspPublisher']) if (lc(w[k]) !== expW[k]) bad.push(`withdrawal.${k}`);
  if (w.relayerFee !== expW.relayerFee) bad.push('withdrawal.relayerFee');
  if (w.deadline !== expW.deadline) bad.push('withdrawal.deadline');
  if (lc(w.announce) !== expW.announce) bad.push('withdrawal.announce');
  const ctxVal = refContext(expW, I.scope);
  if (p.context !== ctxVal) bad.push('context');
  const cs = refSecrets(S, I.actor, I.newIndex);
  const leafIndex = S.leafOf.get(H.commitment(n.value, n.label, H.pre(n.nullifier, n.secret)));
  const path = S.ref.path(leafIndex);
  let aspEnabled = 0n;
  let aspRoot = 0n;
  let aspDepth = 0n;
  let aspPath;
  let aspIdx = 0;
  if (I.asp.kind === 'publisher') {
    const t = new RefLeanImt();
    t.insertMany(I.asp.labels);
    aspIdx = I.asp.labels.indexOf(n.label);
    aspPath = t.path(aspIdx);
    aspEnabled = 1n;
    aspRoot = t.root();
    aspDepth = BigInt(t.depth);
  }
  const expSig = [H.commitment(change, n.label, H.pre(cs.nullifier, cs.secret)), H.nullifierHash(n.nullifier), I.withdrawnValue, S.ref.root(), BigInt(S.ref.depth), aspEnabled, aspRoot, aspDepth, ctxVal];
  if (p.expectedSignals.length !== 9) bad.push('expectedSignals.length');
  expSig.forEach((e, i) => {
    if (p.expectedSignals[i] !== e) bad.push(`expectedSignals[${i}]`);
  });
  const inp = p.inputs;
  const want = {
    withdrawnValue: I.withdrawnValue,
    stateRoot: S.ref.root(),
    stateTreeDepth: BigInt(S.ref.depth),
    aspEnabled,
    ASPRoot: aspRoot,
    ASPTreeDepth: aspDepth,
    context: ctxVal,
    label: n.label,
    existingValue: n.value,
    existingNullifier: n.nullifier,
    existingSecret: n.secret,
    newNullifier: cs.nullifier,
    newSecret: cs.secret,
    stateIndex: BigInt(leafIndex),
    ASPIndex: BigInt(I.asp.kind === 'publisher' ? aspIdx : 0),
  };
  for (const [k, v] of Object.entries(want)) if (inp[k] !== v.toString()) bad.push(`inputs.${k}`);
  const sib = inp.stateSiblings.map(BigInt);
  if (sib.length !== DEPTH || sib.some((x, i) => x !== path.siblings[i])) bad.push('inputs.stateSiblings');
  if (rootFromPath(H.commitment(n.value, n.label, H.pre(n.nullifier, n.secret)), { siblings: sib, depth: S.ref.depth, index: leafIndex }) !== S.ref.root()) bad.push('inputs.statePath');
  const aspSib = inp.ASPSiblings.map(BigInt);
  if (aspSib.length !== DEPTH) bad.push('inputs.ASPSiblings.length');
  else if (aspPath ? aspSib.some((x, i) => x !== aspPath.siblings[i]) || rootFromPath(n.label, { siblings: aspSib, depth: Number(aspDepth), index: aspIdx }) !== aspRoot : aspSib.some((x) => x !== 0n)) bad.push('inputs.ASPSiblings');
  const c = p.changeNote;
  if (c.value !== change || c.index !== I.newIndex || c.label !== n.label || c.nullifier !== cs.nullifier || c.secret !== cs.secret || c.chainId !== n.chainId || lc(c.pool) !== lc(n.pool)) bad.push('changeNote');
  const crowd = refCrowd(S, I.withdrawnValue, 72 * 3600, 12, aspLabelsOf(I));
  if (p.crowd.deposits !== crowd || p.crowd.label !== crowdLabel(crowd)) bad.push('crowd');
  if (bad.length) finding(ctx, 'prepareWithdrawal-output-mismatch', 'high', 'accepted prepareWithdrawal output differs from the independent recomputation (oracle change value, lib Poseidon, RefLeanImt, hand-encoded context)', { fields: bad, ...intentSummary(S, I, undefined, 'accept') });
  return { cs, aspRoot, expW };
}

function opWithdraw(S, rng, ctx) {
  const I = buildIntent(S, rng);
  if (!I) {
    // No live note for the actor: the op runs as a deposit (details.ops counts the drawn kind, not this fallback).
    bump(SM, 'withdraw.noLiveNoteRanAsDeposit');
    return opDeposit(S, rng, ctx);
  }
  bump(SM, `withdraw.category.${I.cat}`);
  const exp = expectWithdraw(S, I);
  const r = attempt(() => sdk.prepareWithdrawal(intentArgs(S, I)));
  const got = outcome(r);
  const expectAccept = exp.codes.size === 0;
  bump(SM, `withdraw.outcome.${got}`);
  if (I.option === 'SP-EXIT' && I.rcat === 'depositor' && S.labelDep.has(I.note.label)) {
    const d = S.labelDep.get(I.note.label);
    bump(SM, `withdraw.spExitRecipientIsDepositor.${d === getAddress(d) ? 'checksummedEvent' : 'lowercaseEvent'}.${got}`);
  }
  if (!r.ok && !r.sdkErr) {
    finding(ctx, 'prepareWithdrawal-non-sdk-error', 'medium', 'prepareWithdrawal threw a non-PoolSdkError on a type-valid intent', { ...intentSummary(S, I, exp, got), msg: r.msg });
    return;
  }
  if (r.ok && !expectAccept) {
    const linkedOnly = [...exp.codes].every((c) => c === 'BAD_RECIPIENT') && exp.why.some((x) => x.includes('linked'));
    const lowercaseDep = linkedOnly && S.labelDep.get(I.note.label) !== undefined && S.labelDep.get(I.note.label) !== getAddress(S.labelDep.get(I.note.label));
    if (lowercaseDep) {
      finding(ctx, 'sp-exit-depositor-guard-bypassed-by-non-checksummed-event', 'medium', 'SP-SDK-7 (MUST refuse an SP-EXIT recipient equal to the note depositor) is bypassed when the Deposited event carries the depositor in non-checksummed form: flows.ts adds dep.depositor to the refusal set without getAddress() while the recipient is checksummed, and SyncedPool.append stores event addresses unnormalised. The SDK\'s own viemPoolRpc checksums depositors, so the precondition is a custom PoolRpc (the PoolRpc / DepositEvt contract does not require checksummed addresses). Consequence: an SP-EXIT that pays the depositor address (re-linking deposit and exit) is prepared without BAD_RECIPIENT.', intentSummary(S, I, exp, got));
    } else {
      finding(ctx, 'prepareWithdrawal-accepts-invalid-intent', 'high', 'prepareWithdrawal accepted an intent the client predicate rejects', intentSummary(S, I, exp, got));
    }
    return;
  }
  if (!r.ok && expectAccept) {
    finding(ctx, 'prepareWithdrawal-rejects-valid-intent', 'high', 'prepareWithdrawal rejected an intent the client predicate accepts', { ...intentSummary(S, I, exp, got), msg: r.msg });
    return;
  }
  if (!r.ok) {
    if (!exp.codes.has(r.code)) finding(ctx, 'prepareWithdrawal-wrong-error-code', 'low', 'prepareWithdrawal rejected with a code outside the set of violated predicates', { ...intentSummary(S, I, exp, got), msg: r.msg });
    return;
  }
  // Accepted and expected. Crowd-gate sub-sample (state unchanged).
  if (rng.int(100) < 6) crowdProbe(S, I, rng, ctx);
  const specChange = I.note.value - I.withdrawnValue;
  if (exp.undetectable) {
    bump(SM, 'withdraw.undetectableChangeIndexReuseAccepted');
    checkAccepted(S, I, r.value, ctx, specChange);
    return; // documented caller obligation; never applied (it would burn the live note sharing that nullifier)
  }
  const real = S.byCommitment.get(exp.leaf);
  if (!real || real.owner !== I.actor || !live(S, real)) {
    finding(ctx, 'harness-model-inconsistency', 'harness', 'accepted intent does not resolve to a live model note', intentSummary(S, I, exp, got));
    return;
  }
  const fee = I.submitter.kind === 'relayer' ? I.submitter.fee : 0n;
  const relayerAddr = I.submitter.kind === 'relayer' ? lc(I.submitter.relayer) : lc(I.submitter.submitter);
  const oAcct = (a) => (lc(a) === lc(S.pool) ? ORACLE_POOL : lc(a) === ZERO ? null : lc(a));
  const cs = refSecrets(S, I.actor, I.newIndex);
  const o = S.oracle.withdraw({
    noteId: real.id,
    withdrawnValue: I.withdrawnValue,
    recipient: oAcct(I.recipient),
    relayer: relayerAddr === ZERO ? null : relayerAddr,
    sender: relayerAddr === ZERO ? lc(S.relayers[0]) : relayerAddr,
    fee,
    feeTo: fee > 0n ? oAcct(I.submitter.feeTo) : null,
    deadline: I.deadline,
    now: I.deadline,
    rootVersion: S.oracle.size,
    proofValid: true,
    changeKey: `nf:${cs.nullifier}`,
  });
  if (!o.ok) {
    finding(ctx, 'sdk-accepts-oracle-rejects', 'high', 'prepareWithdrawal accepted (current mirror, valid contract-only fields) but the spec oracle rejects the withdrawal', { ...intentSummary(S, I, exp, got), oracleReason: o.reason });
    return;
  }
  const { aspRoot, expW } = checkAccepted(S, I, r.value, ctx, o.change);
  if (o.change !== specChange) finding(ctx, 'oracle-change-arithmetic', 'harness', 'oracle change differs from note.value - withdrawnValue', { change: o.change, specChange });
  S.withdrawn.add(real.id);
  const change = { id: o.changeId, owner: I.actor, index: I.newIndex, value: o.change, label: real.label, nullifier: cs.nullifier, secret: cs.secret, kind: 'change', depositor: real.depositor };
  addNote(S, change);
  S.nextIdx[I.actor] = Math.max(S.nextIdx[I.actor], I.newIndex + 1);
  if (I.option === 'SP-EXIT') S.usedRecipients.push(I.recipient);
  const evt = {
    kind: 'withdraw',
    blockNumber: S.block,
    logIndex: rng.int(4),
    txHash: TX,
    recipient: getAddress(I.recipient),
    value: I.withdrawnValue,
    relayerFee: fee,
    spentNullifier: real.nh,
    newCommitment: change.commitment,
    aspPublisher: getAddress(expW.aspPublisher),
    aspRoot,
  };
  smAppend(S, [evt]);
  bump(SM, `withdraw.applied.${I.option}.${o.change === 0n ? 'full' : 'partial'}`);
}

function crowdProbe(S, I, rng, ctx) {
  const windowSec = rng.pick([0, 12, 13, 120, 3600, 72 * 3600]);
  const bt = rng.pick([12, 1, 5]);
  const c = refCrowd(S, I.withdrawnValue, windowSec, bt, aspLabelsOf(I));
  const minCrowd = rng.pick([undefined, 0, 1, c, c + 1, 50, rng.int(20)]);
  const confirmed = rng.pick([undefined, false]);
  const r = attempt(() => sdk.prepareWithdrawal(intentArgs(S, I, { crowdConfirmed: confirmed, minCrowd, crowdWindowSec: windowSec, blockTimeSec: bt })));
  const expectGate = c < (minCrowd ?? 50);
  bump(SM, `crowdGate.${expectGate ? 'expectRefuse' : 'expectAccept'}.${outcome(r)}`);
  const okOutcome = expectGate ? !r.ok && r.code === 'CROWD_TOO_SMALL' : r.ok && r.value.crowd.deposits === c && r.value.crowd.label === crowdLabel(c);
  if (!okOutcome) finding(ctx, 'crowd-gate-mismatch', 'medium', 'SP-SDK-6: without crowdConfirmed, CROWD_TOO_SMALL must be raised iff the deposit crowd (value >= w within the window) is below minCrowd', { windowSec, bt, minCrowd, crowd: c, got: outcome(r), sdkCrowd: r.ok ? r.value.crowd : undefined });
}

function opRagequit(S, rng, ctx) {
  const cands = pickW(rng, [
    [() => notesWhere(S, (n) => live(S, n) && n.value > 0n), 75],
    [() => notesWhere(S, (n) => !live(S, n)), 15],
    [() => notesWhere(S, (n) => n.value === 0n), 10],
  ])();
  const n = cands.length ? rng.pick(cands) : rng.pick([...S.notes.values()]);
  const byDepositor = rng.int(10) < 8;
  const caller = byDepositor ? n.depositor : rng.pick([...S.depositors.A, ...S.depositors.X].filter((a) => a !== n.depositor));
  if (n.owner !== 'X') {
    const spentFlag = rng.int(10) === 0;
    const chainId = rng.int(25) === 0 ? 1 : S.chainId;
    const note = sdkNote(S, n, { chainId, ...(spentFlag ? { spent: true } : {}) });
    const r = attempt(() => sdk.prepareRagequit(note));
    const expectOk = !spentFlag && chainId === S.chainId && n.value > 0n && n.value <= MAX_VALUE;
    bump(SM, `ragequit.prepare.${outcome(r)}`);
    const expCode = chainId !== S.chainId ? 'WRONG_CHAIN' : spentFlag ? 'NOTE_SPENT' : 'INVALID_INPUT';
    if (r.ok !== expectOk || (!r.ok && r.code !== expCode)) {
      finding(ctx, 'prepareRagequit-predicate-mismatch', 'high', 'prepareRagequit accept/reject differs from (testnet chain, spent flag unset, 0 < value <= MAX_VALUE)', { value: n.value, spentFlag, chainId, got: outcome(r), expected: expectOk ? 'accept' : expCode });
    } else if (r.ok) {
      const e = [n.commitment, n.nh, n.value, n.label];
      const i = r.value.inputs;
      if (r.value.expectedSignals.length !== 4 || e.some((x, k) => r.value.expectedSignals[k] !== x) || i.value !== n.value.toString() || i.label !== n.label.toString() || i.nullifier !== n.nullifier.toString() || i.secret !== n.secret.toString()) {
        finding(ctx, 'prepareRagequit-output-mismatch', 'high', 'prepareRagequit signals/inputs differ from [Poseidon3(v,l,Poseidon2(n,s)), Poseidon1(n), v, l]', { value: n.value, label: n.label });
      }
    }
  }
  const o = S.oracle.ragequit(n.id, caller);
  bump(SM, `ragequit.oracle.${o.ok ? 'ok' : o.reason}`);
  if (!o.ok) return;
  S.ragequit.add(n.id);
  smAppend(S, [{ kind: 'ragequit', blockNumber: S.block, logIndex: rng.int(4), txHash: TX, depositor: getAddress(caller), commitment: n.commitment, label: n.label, value: n.value }]);
}

function smCheck(S, ctx, opIndex) {
  try {
    S.oracle.checkInvariants();
  } catch (e) {
    finding(ctx, 'oracle-invariant-violated', 'high', 'oracle invariant failed after applying SDK-accepted operations', { error: e.message, opIndex });
  }
  const size = S.synced.tree.size;
  if (size !== S.ref.size || BigInt(size) !== S.oracle.size) finding(ctx, 'tree-size-mismatch', 'high', 'SyncedPool tree size differs from RefLeanImt / oracle tree size', { size, ref: S.ref.size, oracle: S.oracle.size });
  else if (size > 0 && S.synced.tree.root() !== S.ref.root()) finding(ctx, 'tree-root-mismatch', 'high', 'SyncedPool root differs from lib RefLeanImt over the same leaves', { size });
  const rq = new Set(S.synced.ragequits.map((r) => r.commitment));
  for (const n of S.notes.values()) {
    const sdkSpent = S.synced.isSpent(n.nh) || rq.has(n.commitment);
    const oSpent = S.oracle.notes.get(n.id).spent;
    if (sdkSpent !== oSpent) {
      finding(ctx, 'spent-view-mismatch', 'high', 'SyncedPool.isSpent / ragequit view differs from the oracle for a note', { note: n.id, owner: n.owner, sdkSpent, oSpent });
      break;
    }
    if (S.synced.leafIndexOf(n.commitment) !== S.leafOf.get(n.commitment)) {
      finding(ctx, 'leaf-index-mismatch', 'high', 'SyncedPool.leafIndexOf differs from the model leaf position', { note: n.id });
      break;
    }
  }
}

function runSmSequence(i) {
  const rng = new Rng(SEED, STREAM.sm + i);
  const S = smInit(rng);
  let failedOps = 0;
  for (let k = 0; k < SM_OPS; k++) {
    const ctx = { sub: SM, repro: { seed: SEED, stream: STREAM.sm + i, sequence: i, op: k }, failed: false };
    const kind = S.notes.size === 0 ? 'deposit' : pickW(rng, [['deposit', 28], ['withdraw', 60], ['ragequit', 12]]);
    try {
      if (kind === 'deposit') opDeposit(S, rng, ctx);
      else if (kind === 'withdraw') opWithdraw(S, rng, ctx);
      else opRagequit(S, rng, ctx);
      smCheck(S, ctx, k);
    } catch (e) {
      finding(ctx, 'harness-exception', 'harness', 'unexpected exception in the state-machine driver', { kind, error: String(e?.stack ?? e).slice(0, 600) });
    }
    if (VERBOSE) console.error(`sm ${i} op ${k} ${kind} ${ctx.failed ? 'FAIL' : 'ok'} size=${S.ref.size}`);
    bump(SM, `ops.${kind}`);
    if (ctx.failed) failedOps++;
  }
  return { executed: SM_OPS, passed: SM_OPS - failedOps };
}

// ---------------------------------------------------------------------------------------------------------------
// D. Recovery: honest random histories and an independent lineage model
// ---------------------------------------------------------------------------------------------------------------
const REC = 'recovery';
const COR = 'record-corruption';

function recSetup(rng) {
  const chainId = rng.pick(CHAINS);
  const pool = getAddress(randAddr(rng));
  const seeds = { A: rng.bytes(16 + rng.int(49)), B: rng.bytes(16 + rng.int(49)), C: rng.bytes(32) };
  const withSeed = { A: (f) => f(seeds.A.slice()), B: (f) => f(seeds.B.slice()), C: (f) => f(seeds.C.slice()) };
  return { chainId, pool, seeds, withSeed, bps: rng.pick([0n, 100n, 1000n]), depositors: { A: randAddr(rng), B: randAddr(rng), X: randAddr(rng) }, derived: new Map() };
}

function recSecrets(setup, ctx, owner, index) {
  const key = `${owner}:${index}`;
  let r = setup.derived.get(key);
  if (r) return r;
  const s = sdk.deriveNoteSecrets(setup.withSeed[owner], setup.chainId, setup.pool, index);
  r = refDerive(setup.seeds[owner], setup.chainId, setup.pool, index);
  if (s.nullifier !== r.nullifier || s.secret !== r.secret) finding(ctx, 'derivation-differs-from-node-crypto-hkdf', 'high', 'deriveNoteSecrets differs from the independent node:crypto HKDF(extract+expand) derivation', { owner, index });
  setup.derived.set(key, r);
  return r;
}

/**
 * Generates an honest history. rngFor(k) supplies the generator for op k (main stream, or a fork stream from the fork
 * point on). Ops at `boundaries` start a new block, and the oracle state before them is snapshotted.
 */
function genHistory(setup, ctx, steps, rngFor, boundaries) {
  const bal = {};
  for (const a of Object.values(setup.depositors)) bal[a] = 1n << 200n;
  const oracle = new PoolOracle({ maxRelayerFeeBps: setup.bps, maxDeposit: MAX_VALUE }, bal);
  const h = { oracle, notes: new Map(), order: [], events: [], next: { A: 0, B: 0 }, block: 1n, logIndex: 0, leafCount: 0, snapshots: new Map() };
  const addLeafNote = (n) => {
    n.pre = H.pre(n.nullifier, n.secret);
    n.commitment = H.commitment(n.value, n.label, n.pre);
    n.nh = H.nullifierHash(n.nullifier);
    n.leafPos = h.leafCount++;
    n.createdBlock = h.block;
    n.spentBlock = undefined;
    n.ragequitBlock = undefined;
    h.notes.set(n.id, n);
    h.order.push(n.id);
  };
  for (let k = 0; k < steps; k++) {
    const rng = rngFor(k);
    if (boundaries.has(k)) h.snapshots.set(k, { cutoff: h.block, unspent: oracle.unspentNotes().map((n) => n.id) });
    const same = rng.int(10) < 3;
    if (k === 0 || !same || boundaries.has(k)) {
      h.block += 1n + BigInt(rng.int(2));
      h.logIndex = 0;
    }
    const liveNotes = [...h.notes.values()].filter((n) => !oracle.notes.get(n.id).spent && n.value > 0n);
    const ownedLive = liveNotes.filter((n) => n.owner !== 'X');
    let kind = k === 0 ? 'deposit' : pickW(rng, [['deposit', 40], ['withdraw', 38], ['ragequit', 10], ['xwithdraw', 12]]);
    if (kind === 'withdraw' && ownedLive.length === 0) kind = 'deposit';
    if (kind === 'ragequit' && liveNotes.length === 0) kind = 'deposit';
    const xLive = liveNotes.filter((n) => n.owner === 'X');
    if (kind === 'xwithdraw' && xLive.length === 0) kind = 'deposit';
    if (kind === 'deposit') {
      const owner = k === 0 ? 'A' : pickW(rng, [['A', 50], ['B', 25], ['X', 25]]);
      const value = pickW(rng, [[() => 1n + rng.below(1_000_000n), 60], [() => rng.edgy(1n, MAX_VALUE), 30], [() => 1n, 10]])();
      const index = owner === 'X' ? -1 : h.next[owner]++;
      const s = owner === 'X' ? { nullifier: 1n + rng.below(P - 1n), secret: 1n + rng.below(P - 1n) } : recSecrets(setup, ctx, owner, index);
      const depositor = setup.depositors[owner];
      const o = oracle.deposit(depositor, value);
      if (!o.ok) throw new Error(`generator: oracle refused deposit ${o.reason}`);
      const label = BigInt(`0x${keccakHex(u256(BigInt(setup.chainId)) + u256(oracle.nonce) + encAddr(setup.pool))}`) % P;
      const n = { id: o.id, owner, index, value, label, nullifier: s.nullifier, secret: s.secret, kind: 'deposit', depositor };
      addLeafNote(n);
      h.events.push({ kind: 'deposit', blockNumber: h.block, logIndex: h.logIndex++, txHash: TX, depositor: getAddress(depositor), commitment: n.commitment, label, value, precommitment: n.pre });
    } else if (kind === 'withdraw' || kind === 'xwithdraw') {
      const parent = rng.pick(kind === 'withdraw' ? ownedLive : xLive);
      const v = parent.value;
      const w = pickW(rng, [[() => v, 25], [() => 1n + rng.below(v), 65], [() => 1n, 10]])();
      const fee = rng.bool() ? 0n : rng.below(feeCap(w, setup.bps) + 1n);
      let cs;
      let index = -1;
      if (parent.owner === 'X') cs = { nullifier: 1n + rng.below(P - 1n), secret: 1n + rng.below(P - 1n) };
      else {
        index = h.next[parent.owner] + (rng.int(10) === 0 ? rng.int(3) : 0);
        h.next[parent.owner] = index + 1;
        cs = recSecrets(setup, ctx, parent.owner, index);
      }
      const recipient = randAddr(rng);
      const o = oracle.withdraw({ noteId: parent.id, withdrawnValue: w, recipient, relayer: null, sender: recipient, fee, feeTo: fee > 0n ? randAddr(rng) : null, deadline: 10n, now: 1n, rootVersion: oracle.size, proofValid: true, changeKey: `nf:${cs.nullifier}` });
      if (!o.ok) throw new Error(`generator: oracle refused withdraw ${o.reason}`);
      parent.spentBlock = h.block;
      const c = { id: o.changeId, owner: parent.owner, index, value: o.change, label: parent.label, nullifier: cs.nullifier, secret: cs.secret, kind: 'change', parentId: parent.id, depositor: parent.depositor };
      addLeafNote(c);
      h.events.push({ kind: 'withdraw', blockNumber: h.block, logIndex: h.logIndex++, txHash: TX, recipient: getAddress(recipient), value: w, relayerFee: fee, spentNullifier: parent.nh, newCommitment: c.commitment, aspPublisher: ZERO, aspRoot: 0n });
    } else {
      const n = rng.pick(liveNotes);
      const o = oracle.ragequit(n.id, n.depositor);
      if (!o.ok) throw new Error(`generator: oracle refused ragequit ${o.reason}`);
      n.ragequitBlock = h.block;
      h.events.push({ kind: 'ragequit', blockNumber: h.block, logIndex: h.logIndex++, txHash: TX, depositor: getAddress(n.depositor), commitment: n.commitment, label: n.label, value: n.value });
    }
    oracle.checkInvariants();
  }
  h.head = h.block;
  h.snapshots.set(steps, { cutoff: h.block, unspent: oracle.unspentNotes().map((n) => n.id) });
  return h;
}

/**
 * Expected recoverNotes result for `owner`, scan bound M, events with block <= cutoff (lineage model, no SDK). PR #896
 * head scans exactly M indices; the GPZK build widens the bound until RECOVERY_GAP unused indices follow the highest
 * used one (GPZK-04), modelled here as a fixed point over the lineage.
 */
function expectedRecovery(h, setup, owner, M, cutoff) {
  if (!GPZK_BUILD) return expectedRecoveryAt(h, owner, M, cutoff);
  let limit = M;
  for (;;) {
    const e = expectedRecoveryAt(h, owner, limit, cutoff);
    if (e.nextIndex - 1 + RECOVERY_GAP < limit) return e;
    limit = e.nextIndex - 1 + RECOVERY_GAP + 1;
  }
}
function expectedRecoveryAt(h, owner, M, cutoff) {
  const reach = new Set();
  const used = new Set();
  const notes = new Map();
  for (const id of h.order) {
    const n = h.notes.get(id);
    if (n.owner !== owner || n.createdBlock > cutoff) continue;
    if (n.kind === 'deposit') {
      if (n.index < M) reach.add(id);
    } else if (reach.has(n.parentId) && n.index < M) {
      if (n.value > 0n) reach.add(id);
      else used.add(n.index);
    }
  }
  for (const id of reach) {
    const n = h.notes.get(id);
    used.add(n.index);
    const spent = (n.spentBlock !== undefined && n.spentBlock <= cutoff) || (n.ragequitBlock !== undefined && n.ragequitBlock <= cutoff);
    notes.set(`${n.index}:${n.commitment}`, { id, index: n.index, value: n.value, label: n.label, nullifier: n.nullifier, secret: n.secret, commitment: n.commitment, leafIndex: n.leafPos, spent });
  }
  let max = -1;
  for (const i of used) if (i > max) max = i;
  return { notes, nextIndex: max + 1, reach };
}

const canonRec = (rec) =>
  JSON.stringify({
    nextIndex: rec.nextIndex,
    notes: rec.notes.map((n) => `${n.index}|${n.value}|${n.label}|${n.nullifier}|${n.secret}|${n.chainId}|${lc(n.pool)}|${n.leafIndex ?? -1}|${n.spent === true}`).sort(),
  });

function compareRecovery(rec, exp, setup) {
  const bad = [];
  if (rec.nextIndex !== exp.nextIndex) bad.push(`nextIndex ${rec.nextIndex} != ${exp.nextIndex}`);
  const seen = new Set();
  for (const n of rec.notes) {
    const c = H.commitment(n.value, n.label, H.pre(n.nullifier, n.secret));
    const key = `${n.index}:${c}`;
    if (seen.has(key)) bad.push(`duplicate ${key.slice(0, 24)}`);
    seen.add(key);
    const e = exp.notes.get(key);
    if (!e) {
      bad.push(`unexpected note index ${n.index} value ${n.value}`);
      continue;
    }
    if (n.value !== e.value || n.label !== e.label || n.nullifier !== e.nullifier || n.secret !== e.secret) bad.push(`fields of index ${n.index}`);
    if (n.chainId !== setup.chainId || lc(n.pool) !== lc(setup.pool)) bad.push(`scope of index ${n.index}`);
    if (n.leafIndex !== e.leafIndex) bad.push(`leafIndex of index ${n.index}: ${n.leafIndex} != ${e.leafIndex}`);
    if ((n.spent === true) !== e.spent) bad.push(`spent of index ${n.index}: ${n.spent} != ${e.spent}`);
  }
  for (const k of exp.notes.keys()) if (!seen.has(k)) bad.push(`missing note ${k.split(':')[0]}`);
  return bad;
}

function mkMirror(setup, events, head, chainId = setup.chainId, pool = setup.pool) {
  const m = new sdk.SyncedPool(chainId, pool, 1n);
  m.append(events, head);
  return m;
}
const mirrorState = (m) => ({ last: m.lastBlock, len: m.events.length, root: m.tree.root(), size: m.tree.size });
const sameState = (a, b) => a.last === b.last && a.len === b.len && a.root === b.root && a.size === b.size;

function fakeRpc(chainId, events, head) {
  return {
    getChainId: () => Promise.resolve(chainId),
    getBlockNumber: () => Promise.resolve(head),
    getPoolEvents: ({ fromBlock, toBlock }) => Promise.resolve(events.filter((e) => e.blockNumber >= fromBlock && e.blockNumber <= toBlock).map((e) => ({ ...e }))),
    isKnownRoot: () => Promise.resolve(true),
  };
}

const INJECTIONS = ['shuffle', 'chunked', 'resend', 'in-batch-duplicate', 'replay', 'out-of-order', 'reorg-rollback', 'reorg-sync', 'wrong-pool', 'wrong-chain', 'unknown-kind', 'empty-seed', 'default-scan'];

async function runRecovery(i) {
  const ctl = new Rng(SEED, STREAM.recCtl + i);
  const genRng = new Rng(SEED, STREAM.rec + i);
  const ctx = { sub: REC, repro: { seed: SEED, stream: STREAM.rec + i, controlStream: STREAM.recCtl + i, forkStream: STREAM.recFork + i, history: i }, failed: false };
  const setup = recSetup(genRng);
  const steps = 6 + ctl.int(13);
  const kPrefix = ctl.int(steps + 1);
  const kFork = 1 + ctl.int(steps);
  const boundaries = new Set([kPrefix, kFork]);
  const h = genHistory(setup, ctx, steps, () => genRng, boundaries);
  const maxOwned = (o) => Math.max(-1, ...[...h.notes.values()].filter((n) => n.owner === o).map((n) => n.index));
  const full = maxOwned('A') + 1;
  const M = pickW(ctl, [[() => full + 1 + ctl.int(3), 82], [() => 1 + ctl.int(Math.max(1, full)), 18]])();
  const MB = maxOwned('B') + 2;
  const recA = (m, M2 = M) => sdk.recoverNotes(setup.withSeed.A, m, M2);
  const check = (label, rec, exp) => {
    const bad = compareRecovery(rec, exp, setup);
    bump(REC, `checks.${label}`);
    if (bad.length) finding(ctx, `recovery-mismatch:${label}`, 'high', `recoverNotes differs from the lineage model (${label})`, { M, steps, problems: bad.slice(0, 8) });
    return bad.length === 0;
  };
  const fullMirror = mkMirror(setup, h.events, h.head);
  const fullRec = recA(fullMirror);
  const fullExp = expectedRecovery(h, setup, 'A', M, h.head);
  check('full', fullRec, fullExp);
  // Model vs oracle: with a complete scan the expected unspent set must be the oracle's unspent owned notes.
  if (M > maxOwned('A')) {
    const oracleSet = new Set(h.snapshots.get(steps).unspent.filter((id) => h.notes.get(id).owner === 'A' && h.notes.get(id).value > 0n));
    const modelSet = new Set([...fullExp.notes.values()].filter((e) => !e.spent).map((e) => e.id));
    if (oracleSet.size !== modelSet.size || [...oracleSet].some((id) => !modelSet.has(id))) finding(ctx, 'harness-model-oracle-divergence', 'harness', 'lineage model unspent set differs from the oracle', {});
    bump(REC, 'checks.oracleUnspentCrossCheck');
  }
  // Foreign seed B: exactly B's notes, disjoint from A's.
  const recB = sdk.recoverNotes(setup.withSeed.B, fullMirror, MB);
  check('foreign-seed', recB, expectedRecovery(h, setup, 'B', MB, h.head));
  const aKeys = new Set(fullRec.notes.map((n) => n.nullifier));
  if (recB.notes.some((n) => aKeys.has(n.nullifier))) finding(ctx, 'recovery-foreign-overlap', 'high', 'a note was recovered under two seeds', {});
  // Truncated history, then extension of the same mirror.
  const snap = h.snapshots.get(kPrefix);
  const pre = mkMirror(setup, h.events.filter((e) => e.blockNumber <= snap.cutoff), snap.cutoff);
  const preRec = recA(pre);
  const preExp = expectedRecovery(h, setup, 'A', M, snap.cutoff);
  check('prefix', preRec, preExp);
  if (M > maxOwned('A')) {
    const oracleSet = new Set(snap.unspent.filter((id) => h.notes.get(id).owner === 'A' && h.notes.get(id).value > 0n));
    const modelSet = new Set([...preExp.notes.values()].filter((e) => !e.spent).map((e) => e.id));
    if (oracleSet.size !== modelSet.size || [...oracleSet].some((id) => !modelSet.has(id))) finding(ctx, 'harness-model-oracle-divergence', 'harness', 'lineage model unspent set differs from the oracle at the prefix', {});
  }
  pre.append(h.events.filter((e) => e.blockNumber > snap.cutoff), h.head);
  const extRec = recA(pre);
  check('prefix-extended', extRec, fullExp);
  const fullByKey = new Map(extRec.notes.map((n) => [`${n.index}:${n.nullifier}`, n]));
  for (const n of preRec.notes) {
    const m = fullByKey.get(`${n.index}:${n.nullifier}`);
    if (!m || m.value !== n.value || m.label !== n.label || m.leafIndex !== n.leafIndex || (n.spent === true && m.spent !== true)) {
      finding(ctx, 'recovery-prefix-not-monotone', 'high', 'a note recovered from a history prefix is missing or changed after extending the history', { index: n.index });
      break;
    }
  }
  if (preRec.nextIndex > extRec.nextIndex) finding(ctx, 'recovery-prefix-not-monotone', 'high', 'nextIndex decreased after extending the history', { pre: preRec.nextIndex, ext: extRec.nextIndex });
  // Injections.
  const nInj = 2 + ctl.int(3);
  const chosen = new Set();
  while (chosen.size < nInj) chosen.add(ctl.pick(INJECTIONS));
  const fullCanon = canonRec(fullRec);
  for (const inj of chosen) {
    bump(REC, `injections.${inj}`);
    try {
      await injection(inj, { ctl, setup, h, M, fullMirror, fullRec, fullExp, fullCanon, recA, check, ctx, kFork, steps, boundaries, i, maxOwned });
    } catch (e) {
      finding(ctx, `harness-exception:${inj}`, 'harness', 'unexpected exception while running an injection', { error: String(e?.stack ?? e).slice(0, 600) });
    }
  }
  return { ctx, setup, h, fullMirror, fullRec, M, maxOwned };
}

function expectReject(ctx, label, f, before, m) {
  const r = attempt(f);
  bump(REC, `rejections.${label}.${outcome(r)}`);
  if (r.ok || r.code !== 'INVALID_INPUT') finding(ctx, `batch-not-rejected:${label}`, 'high', `SyncedPool.append must refuse the ${label} batch with INVALID_INPUT`, { got: outcome(r), msg: r.msg });
  if (!sameState(before, mirrorState(m))) finding(ctx, `mirror-mutated-by-rejected-batch:${label}`, 'high', 'a refused batch changed the mirror', {});
}

async function injection(inj, c) {
  const { ctl, setup, h, M, fullExp, fullCanon, recA, check, ctx } = c;
  const evts = h.events;
  switch (inj) {
    case 'shuffle':
      check('shuffled-batch', recA(mkMirror(setup, shuffle(ctl, evts), h.head)), fullExp);
      break;
    case 'chunked': {
      const m = new sdk.SyncedPool(setup.chainId, setup.pool, 1n);
      let from = 1n;
      while (from <= h.head) {
        const end = bmax(from, from + BigInt(ctl.int(4)));
        const to = end > h.head ? h.head : end;
        m.append(shuffle(ctl, evts.filter((e) => e.blockNumber >= from && e.blockNumber <= to)), to);
        from = to + 1n;
      }
      check('chunked-batches', recA(m), fullExp);
      break;
    }
    case 'resend': {
      const m = mkMirror(setup, evts, h.head);
      const before = mirrorState(m);
      const sub = evts.filter(() => ctl.bool());
      const batch = sub.length ? sub : [evts[0]];
      expectReject(ctx, 'resent-synced-events', () => m.append(batch, h.head), before, m);
      if (canonRec(recA(m)) !== fullCanon) finding(ctx, 'recovery-changed-after-rejected-batch', 'high', 'recovery result changed after a refused re-sent batch', {});
      break;
    }
    case 'in-batch-duplicate': {
      const m = new sdk.SyncedPool(setup.chainId, setup.pool, 1n);
      const before = mirrorState(m);
      const dup = ctl.pick(evts);
      expectReject(ctx, 'in-batch-duplicate-position', () => m.append(shuffle(ctl, [...evts, { ...dup }]), h.head), before, m);
      break;
    }
    case 'replay': {
      // Same event content at a new position after the head (a lying RPC): must not double count.
      const ev = ctl.pick(evts);
      const extra = { ...ev, blockNumber: h.head + 1n + BigInt(ctl.int(3)), logIndex: ctl.int(5) };
      const m = mkMirror(setup, [...evts, extra], extra.blockNumber);
      bump(REC, `replayKind.${ev.kind}`);
      check(`replayed-${ev.kind}`, recA(m), fullExp);
      break;
    }
    case 'out-of-order': {
      const blocks = [...new Set(evts.map((e) => e.blockNumber))];
      if (blocks.length < 2) {
        bump(REC, 'skipped.out-of-order-single-block');
        break;
      }
      const cut = blocks[1 + ctl.int(blocks.length - 1)];
      const m = new sdk.SyncedPool(setup.chainId, setup.pool, 1n);
      m.append(evts.filter((e) => e.blockNumber >= cut), h.head);
      const before = mirrorState(m);
      expectReject(ctx, 'out-of-order-earlier-batch', () => m.append(evts.filter((e) => e.blockNumber < cut), cut - 1n), before, m);
      break;
    }
    case 'reorg-rollback':
    case 'reorg-sync': {
      const forkRng = new Rng(SEED, STREAM.recFork + c.i);
      const mainRng = new Rng(SEED, STREAM.rec + c.i);
      recSetup(mainRng); // consume the setup draws so op k sees the same generator state as the main history
      const fork = genHistory(setup, ctx, c.steps, (k) => (k < c.kFork ? mainRng : forkRng), c.boundaries);
      const forkPoint = fork.snapshots.get(c.kFork).cutoff;
      if (h.snapshots.get(c.kFork).cutoff !== forkPoint || canonEvents(h.events, forkPoint) !== canonEvents(fork.events, forkPoint)) {
        finding(ctx, 'harness-fork-prefix-differs', 'harness', 'fork replay does not reproduce the common prefix', {});
        break;
      }
      const M2 = Math.max(M, Math.max(-1, ...[...fork.notes.values()].filter((n) => n.owner === 'A').map((n) => n.index)) + 1 + (M > c.maxOwned('A') ? 0 : -1));
      const Mf = M > c.maxOwned('A') ? M2 : M;
      const forkExp = expectedRecovery(fork, setup, 'A', Mf, fork.head);
      if (inj === 'reorg-rollback') {
        const m = mkMirror(setup, evts, h.head);
        m.rollbackTo(forkPoint);
        m.append(fork.events.filter((e) => e.blockNumber > forkPoint), fork.head);
        check('reorg-rollbackTo', sdk.recoverNotes(setup.withSeed.A, m, Mf), forkExp);
      } else {
        const m = mkMirror(setup, evts, h.head);
        const depth = h.head - forkPoint + BigInt(ctl.int(3));
        const maxRange = BigInt(1 + ctl.int(8));
        const r = await attemptAsync(() => sdk.syncPool(fakeRpc(setup.chainId, fork.events, fork.head), setup.pool, 1n, { prior: m, reorgDepth: depth, maxRange }));
        if (!r.ok) finding(ctx, 'reorg-sync-failed', 'high', 'syncPool with a sufficient reorgDepth refused a valid fork', { got: outcome(r), msg: r.msg, depth, head: h.head, forkHead: fork.head, forkPoint });
        else {
          if (r.value !== m) finding(ctx, 'reorg-sync-not-in-place', 'low', 'syncPool with prior returned a different mirror object', {});
          check('reorg-syncPool', sdk.recoverNotes(setup.withSeed.A, r.value, Mf), forkExp);
          const fresh = mkMirror(setup, fork.events, fork.head);
          if (fresh.tree.root() !== r.value.tree.root() || fresh.events.length !== r.value.events.length) finding(ctx, 'reorg-sync-root-mismatch', 'high', 'mirror after syncPool reorg differs from a fresh sync of the fork', {});
        }
      }
      break;
    }
    case 'wrong-pool': {
      const r = recA(mkMirror(setup, evts, h.head, setup.chainId, getAddress(randAddr(ctl))));
      bump(REC, 'checks.wrong-pool');
      if (r.notes.length !== 0 || r.nextIndex !== 0) finding(ctx, 'recovery-wrong-pool-scope', 'high', 'notes recovered from a mirror of another pool', { n: r.notes.length });
      break;
    }
    case 'wrong-chain': {
      const r = recA(mkMirror(setup, evts, h.head, ctl.pick(CHAINS.filter((x) => x !== setup.chainId)), setup.pool));
      bump(REC, 'checks.wrong-chain');
      if (r.notes.length !== 0 || r.nextIndex !== 0) finding(ctx, 'recovery-wrong-chain-scope', 'high', 'notes recovered from a mirror on another chain', { n: r.notes.length });
      break;
    }
    case 'unknown-kind': {
      const m = new sdk.SyncedPool(setup.chainId, setup.pool, 1n);
      const before = mirrorState(m);
      const li = { kind: 'leafInserted', blockNumber: h.head, logIndex: 99, txHash: TX, leaf: 5n, index: 0n, root: 7n };
      expectReject(ctx, 'unknown-event-kind', () => m.append([...evts, li], h.head), before, m);
      break;
    }
    case 'empty-seed': {
      const r = sdk.recoverNotes(setup.withSeed.C, c.fullMirror, 1 + ctl.int(4));
      bump(REC, 'checks.empty-seed');
      if (r.notes.length !== 0 || r.nextIndex !== 0) finding(ctx, 'recovery-unrelated-seed', 'high', 'notes recovered under a seed that never deposited', { n: r.notes.length });
      break;
    }
    case 'default-scan': {
      // recoverNotes without maxIndex scans 200 indices; every history here uses fewer.
      check('default-scan-200', sdk.recoverNotes(setup.withSeed.A, c.fullMirror), expectedRecovery(h, setup, 'A', 200, h.head));
      break;
    }
    default:
      throw new Error(`unknown injection ${inj}`);
  }
}
const canonEvents = (evts, upTo) => JSON.stringify(js(evts.filter((e) => e.blockNumber <= upTo)));

// ---------------------------------------------------------------------------------------------------------------
// D'. Record corruption: toRecord / restoreNotes
// ---------------------------------------------------------------------------------------------------------------
const expRecordOf = (n) => ({ chainId: n.chainId, pool: n.pool, index: n.index, value: n.value.toString(), label: n.label.toString(), ...(n.leafIndex === undefined ? {} : { leafIndex: n.leafIndex }), spent: n.spent === true });
const noteKey = (n) => `${n.chainId}|${lc(n.pool)}|${n.index}|${n.value}|${n.label}|${n.nullifier}|${n.secret}|${n.leafIndex ?? 'u'}|${n.spent}`;

function mutateField(rng, rec, setup) {
  const fields = ['chainId', 'pool', 'index', 'value', 'label', 'leafIndex', 'spent', 'drop', 'extra'];
  const f = rng.pick(fields);
  const r = { ...rec };
  const v = BigInt(rec.value);
  const pickMut = (pairs) => pickW(rng, pairs)();
  let desc;
  switch (f) {
    case 'chainId':
      r.chainId = pickMut([[() => rng.pick(CHAINS.filter((x) => x !== rec.chainId)), 3], [() => rng.pick([1, '31337', 31337.5, null, -1, 2 ** 53, 0]), 3]]);
      break;
    case 'pool':
      r.pool = pickMut([[() => getAddress(randAddr(rng)), 2], [() => lc(rec.pool), 1], [() => `0x${lc(rec.pool).slice(2).toUpperCase()}`, 1], [() => rng.pick(['0x123', 'not-an-address', 42, null, `0x${'g'.repeat(40)}`, `${lc(rec.pool)}00`]), 3]]);
      break;
    case 'index':
      r.index = pickMut([[() => rec.index + 1 + rng.int(5), 2], [() => Number(rng.edgy(0n, 0xffffffffn)), 2], [() => rng.pick([-1, 1.5, 2 ** 32, '1', null, true, String(rec.index)]), 3]]);
      break;
    case 'value':
      r.value = pickMut([
        [() => (v + 1n).toString(), 2],
        [() => (v > 1n ? v - 1n : v + 2n).toString(), 1],
        [() => rng.edgy(0n, MAX_VALUE).toString(), 1],
        [() => `0x${v.toString(16)}`, 1],
        [() => ` ${rec.value}`, 1],
        [() => `${rec.value} `, 1],
        [() => `0${rec.value}`, 1],
        [() => (v <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(v) : rec.value + 'x'), 1],
        [() => rng.pick(['-1', '', 'abc', (MAX_VALUE + 1n).toString(), '1e3', null, `-${rec.value}`]), 3],
      ]);
      break;
    case 'label':
      r.label = pickMut([[() => (BigInt(rec.label) + 1n).toString(), 2], [() => rng.below(P).toString(), 1], [() => `0x${BigInt(rec.label).toString(16)}`, 1], [() => rng.pick([P.toString(), (P + 5n).toString(), '-0', 'abc', 5, `${rec.label} `, null]), 3]]);
      break;
    case 'leafIndex':
      if (rng.int(4) === 0) delete r.leafIndex;
      else r.leafIndex = pickMut([[() => (rec.leafIndex ?? 0) + 1 + rng.int(3), 2], [() => rng.pick([-1, 2 ** 32, '3', 1.5, null, false]), 2]]);
      break;
    case 'spent':
      r.spent = pickMut([[() => !rec.spent, 2], [() => rng.pick(['false', 'true', 0, 1, null]), 2]]);
      break;
    case 'drop':
      desc = rng.pick(['chainId', 'pool', 'index', 'value', 'label', 'spent']);
      delete r[desc];
      break;
    case 'extra':
      r[rng.pick(['nullifier', 'secret', 'note', 'v'])] = rng.pick(['1', 2, null]);
      break;
    default:
  }
  void setup;
  return { rec: r, field: f === 'drop' ? `drop-${desc}` : f };
}

const TEXT_CHARS = '0123456789abcdefxX-+ ".,:{}[]etruflsn';
function mutateText(rng, records, idx) {
  const text = JSON.stringify(records[idx]);
  const pos = rng.int(text.length);
  let ch = TEXT_CHARS[rng.int(TEXT_CHARS.length)];
  if (ch === text[pos]) ch = ch === '0' ? '1' : '0';
  const mutated = text.slice(0, pos) + ch + text.slice(pos + 1);
  let parsed;
  try {
    parsed = JSON.parse(mutated);
  } catch {
    return { unparseable: true };
  }
  const key = Object.keys(records[idx]).find((k) => {
    const before = JSON.stringify(records[idx][k]);
    return parsed === null || typeof parsed !== 'object' || JSON.stringify(parsed[k]) !== before;
  });
  return { rec: parsed, field: `text:${key ?? 'keys'}` };
}

/** Downstream use of a restored note: any accepted withdrawal must belong to a real live note with identical binding fields. */
function downstream(setup, h, mirror, owner, note, nextIndex) {
  const r = attempt(() =>
    sdk.prepareWithdrawal({
      option: 'SP-EXIT',
      withSeed: setup.withSeed[owner],
      synced: mirror,
      note,
      scope: 12345n,
      withdrawnValue: 1n,
      recipient: '0x00000000000000000000000000000000000d00d1',
      submitter: { kind: 'self', submitter: '0x00000000000000000000000000000000000e0e01' },
      asp: { kind: 'none' },
      deadline: 1n << 40n,
      newIndex: nextIndex,
      crowdConfirmed: true,
    }),
  );
  if (!r.ok) return { accepted: false, code: r.code, sdkErr: r.sdkErr };
  const real = [...h.notes.values()].find((m) => m.owner === owner && m.nullifier === note.nullifier);
  const liveReal = real && !h.oracle.notes.get(real.id).spent;
  const sameBinding = liveReal && real.value === note.value && real.label === note.label && real.secret === note.secret && note.chainId === setup.chainId && lc(note.pool) === lc(setup.pool);
  return { accepted: true, safe: Boolean(sameBinding) };
}

function runCorruption(i, rr) {
  const { setup, h, fullMirror, fullRec } = rr;
  const rng = new Rng(SEED, STREAM.corrupt + i);
  let owner = 'A';
  let notes = fullRec.notes;
  if (notes.length === 0) {
    const recB = sdk.recoverNotes(setup.withSeed.B, fullMirror, 200);
    if (recB.notes.length) {
      owner = 'B';
      notes = recB.notes;
    }
  }
  const results = { executed: 0, passed: 0 };
  const baseCtx = { sub: COR, repro: { seed: SEED, stream: STREAM.corrupt + i, history: i, historyStream: STREAM.rec + i } };
  // Round trip without corruption (counted in recovery details, findings go to record-corruption).
  {
    const ctx = { ...baseCtx, failed: false, repro: { ...baseCtx.repro, probe: 'roundtrip' } };
    const records = notes.map((n) => sdk.toRecord(n));
    records.forEach((r, k) => {
      if (JSON.stringify(r) !== JSON.stringify(expRecordOf(notes[k]))) finding(ctx, 'toRecord-mismatch', 'high', 'toRecord output differs from {chainId,pool,index,value,label,leafIndex?,spent}', { got: r, exp: expRecordOf(notes[k]) });
      if ('nullifier' in r || 'secret' in r) finding(ctx, 'toRecord-leaks-secret', 'high', 'toRecord kept a secret field', {});
    });
    const back = attempt(() => sdk.restoreNotes(setup.withSeed[owner], JSON.parse(JSON.stringify(records))));
    if (!back.ok || back.value.length !== notes.length || back.value.some((n, k) => noteKey(n) !== noteKey(notes[k]))) finding(ctx, 'restoreNotes-roundtrip-mismatch', 'high', 'restoreNotes(JSON(toRecord(notes))) does not reproduce the recovered notes', { got: outcome(back) });
    bump(REC, 'checks.record-roundtrip');
  }
  if (notes.length === 0) {
    // Cannot corrupt an empty record set; still counted as executed probes only if run. Never happens: op 0 deposits for A.
    bump(COR, 'skipped.noNotes', PROBES_PER_REC);
    return results;
  }
  const records = notes.map((n) => sdk.toRecord(n));
  const ownerMax = Math.max(-1, ...[...h.notes.values()].filter((n) => n.owner === owner).map((n) => n.index));
  const nextIndex = ownerMax + 1;
  const liveIdx = notes.map((n, k) => (n.spent ? -1 : k)).filter((k) => k >= 0);
  for (let p = 0; p < PROBES_PER_REC; p++) {
    const ctx = { ...baseCtx, failed: false, repro: { ...baseCtx.repro, probe: p } };
    const idx = liveIdx.length && rng.int(4) !== 0 ? rng.pick(liveIdx) : rng.int(records.length);
    let m = rng.int(3) === 0 ? mutateText(rng, records, idx) : mutateField(rng, records[idx], setup);
    // A text edit that JSON.parse rejects never reaches the SDK: redraw (deterministically) so that every counted
    // probe calls restoreNotes. The redraws are recorded in details, never counted as executed or passed.
    for (let t = 0; m.unparseable; t++) {
      bump(COR, 'outcome.textUnparseableByJsonParse_redrawn');
      m = t < 64 ? mutateText(rng, records, idx) : mutateField(rng, records[idx], setup);
    }
    results.executed++;
    const mutated = records.map((r, k) => (k === idx ? m.rec : r));
    const valid = recordSchemaValid(m.rec);
    const unchanged = JSON.stringify(m.rec) === JSON.stringify(records[idx]);
    const r = attempt(() => sdk.restoreNotes(setup.withSeed[owner], mutated));
    const fieldKey = m.field.replace(/^text:/, '');
    bump(COR, `outcome.${valid ? 'schemaValid' : 'schemaInvalid'}.${r.ok ? 'restored' : r.sdkErr ? 'PoolSdkError' : 'nonSdkError'}`);
    if (!r.ok) {
      if (valid && !unchanged) {
        // Every schema-valid record names a supported chain, an address and a uint32 index, so its secrets can be
        // re-derived: refusing it loses a restorable note (fails closed, availability only).
        bump(COR, 'outcome.validRecordRefused');
        finding(ctx, 'restoreNotes-refuses-schema-valid-record', 'low', 'restoreNotes refused a record that satisfies the NoteRecord v1 schema (supported chain, address, uint32 index, canonical decimals, boolean spent)', { field: m.field, mutated: m.rec, error: r.code, msg: r.msg });
      }
      if (!r.sdkErr) finding(ctx, 'restoreNotes-untyped-error-on-invalid-record', 'low', 'restoreNotes refuses some schema-invalid records only by accident of its parsing (BigInt SyntaxError/TypeError, viem InvalidAddressError) instead of a PoolSdkError: it fails closed but untyped, so callers cannot distinguish a corrupt store record from a programming error. Breakdown keys are field:error.', { field: m.field, mutated: m.rec, error: r.code, msg: r.msg }, `${fieldKey}:${r.code.replace(/^foreign:/, '')}`);
      if (r.ok === false && valid && unchanged) finding(ctx, 'restoreNotes-refuses-valid-record', 'high', 'restoreNotes refused an unmodified record', { field: m.field });
      if (!ctx.failed) results.passed++;
      continue;
    }
    const restored = r.value[idx];
    const original = notes[idx];
    const equivalent = restored.chainId === original.chainId && lc(restored.pool) === lc(original.pool) && restored.index === original.index && restored.value === original.value && restored.label === original.label && restored.leafIndex === original.leafIndex && restored.spent === original.spent;
    if (r.value.some((n, k) => k !== idx && noteKey(n) !== noteKey(notes[k]))) finding(ctx, 'restoreNotes-altered-other-record', 'high', 'corrupting one record changed another restored note', { field: m.field });
    if (valid) {
      // Faithful mapping of a well-formed record: fields as stored, secrets re-derived from (seed, chainId, pool, index).
      const d = refDerive(setup.seeds[owner], m.rec.chainId, m.rec.pool, m.rec.index);
      const faithful = restored.chainId === m.rec.chainId && lc(restored.pool) === lc(m.rec.pool) && restored.index === m.rec.index && restored.value === BigInt(m.rec.value) && restored.label === BigInt(m.rec.label) && restored.nullifier === d.nullifier && restored.secret === d.secret && restored.spent === m.rec.spent && restored.leafIndex === m.rec.leafIndex;
      if (!faithful) finding(ctx, 'restoreNotes-unfaithful-mapping', 'high', 'restoreNotes output for a well-formed record differs from the record fields plus seed re-derivation', { field: m.field, mutated: m.rec });
      bump(COR, `outcome.schemaValid.${unchanged ? 'unchanged' : equivalent ? 'equivalent' : 'altered'}`);
    } else {
      finding(ctx, 'restoreNotes-restores-schema-invalid-record', 'low', 'restoreNotes applies no NoteRecord validation (openNotes applies validateRecord; restoreNotes is exported and takes plain records): a record violating the v1 schema is restored instead of failing closed with PoolSdkError. Non-canonical encodings yield the identical note (value "0x..", " 123", "0123"); out-of-schema fields yield an altered note (leafIndex -1 / 2^32 / "3", spent "false" / 0 / missing, label "-0" -> 0, value "" -> 0, label >= P). Every altered binding field still failed closed downstream in prepareWithdrawal (details.downstream). Breakdown keys are field:identical-note|altered-note.', { field: m.field, mutated: m.rec, restored: { value: restored.value, label: restored.label, index: restored.index, chainId: restored.chainId, leafIndex: restored.leafIndex, spent: restored.spent } }, `${fieldKey}:${equivalent ? 'identical-note' : 'altered-note'}`);
    }
    if (!equivalent || !valid) {
      const ds = downstream(setup, h, fullMirror, owner, restored, nextIndex);
      bump(COR, `downstream.${ds.accepted ? (ds.safe ? 'acceptedRealNote' : 'ACCEPTED-ALTERED') : ds.code}`);
      if (ds.accepted && !ds.safe) finding(ctx, 'restored-altered-note-not-fail-closed', 'high', 'prepareWithdrawal accepted a restored note whose binding fields do not match a live on-chain note', { field: m.field, mutated: m.rec });
      if (!ds.accepted && !ds.sdkErr) finding(ctx, 'downstream-untyped-error-on-restored-note', 'low', 'prepareWithdrawal on a restored corrupted note failed with a non-PoolSdkError', { field: m.field, code: ds.code }, `${fieldKey}:${ds.code}`);
    }
    if (!ctx.failed) results.passed++;
  }
  return results;
}

// ---------------------------------------------------------------------------------------------------------------
// Encrypted store (sealNotes/openNotes, exportSeedEncrypted/importSeedEncrypted)
// ---------------------------------------------------------------------------------------------------------------
const ENC = 'encrypted-store';
const b64d = (s) => Uint8Array.from(Buffer.from(s, 'base64'));
const b64e = (u) => Buffer.from(u).toString('base64');

async function runEnc(i) {
  const rng = new Rng(SEED, STREAM.enc + i);
  const ctx = { sub: ENC, repro: { seed: SEED, stream: STREAM.enc + i, roundTrip: i }, failed: false };
  const setup = recSetup(rng);
  const h = genHistory(setup, ctx, 6 + rng.int(8), () => rng, new Set());
  const M = Math.max(-1, ...[...h.notes.values()].filter((n) => n.owner === 'A').map((n) => n.index)) + 2;
  const mirror = mkMirror(setup, h.events, h.head);
  const rec = sdk.recoverNotes(setup.withSeed.A, mirror, M);
  const bad = compareRecovery(rec, expectedRecovery(h, setup, 'A', M, h.head), setup);
  if (bad.length) finding(ctx, 'recovery-mismatch:encrypted-store-setup', 'high', 'recoverNotes differs from the lineage model', { problems: bad.slice(0, 5) });
  const records = rec.notes.map((n) => sdk.toRecord(n));
  const src = rngSource(rng);
  const probe = async (label, f, expectCode) => {
    const r = await attemptAsync(f);
    bump(ENC, `probes.${label}.${outcome(r)}`);
    if (r.ok || r.code !== expectCode) finding(ctx, `encrypted-store-not-fail-closed:${label}`, 'high', `expected ${expectCode}`, { got: outcome(r), msg: r.msg });
  };
  const blob = await sdk.sealNotes(setup.withSeed.A, records, src);
  const opened = await sdk.openNotes(setup.withSeed.A, blob);
  if (JSON.stringify(opened) !== JSON.stringify(records)) finding(ctx, 'openNotes-roundtrip-mismatch', 'high', 'openNotes(sealNotes(records)) differs from records', {});
  const restored = sdk.restoreNotes(setup.withSeed.A, opened);
  if (restored.length !== rec.notes.length || restored.some((n, k) => noteKey(n) !== noteKey(rec.notes[k]))) finding(ctx, 'sealed-restore-mismatch', 'high', 'restoreNotes(openNotes(sealNotes(toRecord(notes)))) differs from the recovered notes', {});
  const env = JSON.parse(blob);
  const ct = b64d(env.ct);
  const flip = (u) => {
    const c = u.slice();
    const k = rng.int(c.length);
    c[k] ^= 1 << rng.int(8);
    return c;
  };
  await probe('notes-ct-bitflip', () => sdk.openNotes(setup.withSeed.A, JSON.stringify({ ...env, ct: b64e(flip(ct)) })), 'STORE_CORRUPT');
  await probe('notes-iv-bitflip', () => sdk.openNotes(setup.withSeed.A, JSON.stringify({ ...env, iv: b64e(flip(b64d(env.iv))) })), 'STORE_CORRUPT');
  await probe('notes-ct-truncated', () => sdk.openNotes(setup.withSeed.A, JSON.stringify({ ...env, ct: b64e(ct.slice(0, rng.int(ct.length))) })), 'STORE_CORRUPT');
  await probe('notes-wrong-seed', () => sdk.openNotes(setup.withSeed.B, blob), 'STORE_CORRUPT');
  // Seed backup (scrypt): logN 15 (the default) on every tenth round trip, 10..12 otherwise.
  const logN = i % 10 === 0 ? 15 : 10 + rng.int(3);
  const pass = Array.from({ length: 8 + rng.int(17) }, () => String.fromCharCode(33 + rng.int(94))).join('');
  const sb = await sdk.exportSeedEncrypted(setup.withSeed.A, pass, { logN, rng: src });
  const box = await sdk.importSeedEncrypted(sb, pass);
  try {
    if (!box.equals(setup.seeds.A)) finding(ctx, 'seed-backup-roundtrip-mismatch', 'high', 'importSeedEncrypted(exportSeedEncrypted(seed)) != seed', { logN });
    const again = sdk.recoverNotes((f) => box.use(f), mirror, M);
    if (canonRec(again) !== canonRec(rec)) finding(ctx, 'seed-backup-recovery-mismatch', 'high', 'recovery with the imported seed differs', {});
  } finally {
    box.dispose();
  }
  const wrong = pass.length > 8 && rng.bool() ? pass.slice(0, -1) : pass.slice(0, -1) + String.fromCharCode(((pass.charCodeAt(pass.length - 1) - 33 + 1) % 94) + 33);
  await probe('seed-wrong-passphrase', () => sdk.importSeedEncrypted(sb, wrong), 'STORE_CORRUPT');
  const senv = JSON.parse(sb);
  await probe('seed-ct-bitflip', () => sdk.importSeedEncrypted(JSON.stringify({ ...senv, ct: b64e(flip(b64d(senv.ct))) }), pass), 'STORE_CORRUPT');
  await probe('seed-short-passphrase', () => sdk.exportSeedEncrypted(setup.withSeed.A, pass.slice(0, 7), { logN: 10 }), 'INVALID_INPUT');
  bump(ENC, `logN.${logN}`);
  return { executed: 1, passed: ctx.failed ? 0 : 1 };
}

// ---------------------------------------------------------------------------------------------------------------
// Derivation vs the spec formula
// ---------------------------------------------------------------------------------------------------------------
const DER = 'derivation-spec';
function runDer(i) {
  const rng = new Rng(SEED, STREAM.der + i);
  const ctx = { sub: DER, repro: { seed: SEED, stream: STREAM.der + i, tuple: i }, failed: false };
  const seed = rng.bytes(16 + rng.int(49));
  const chainId = rng.pick(CHAINS);
  const pool = randAddr(rng);
  const index = Number(rng.edgy(0n, 0xffffffffn));
  const s = sdk.deriveNoteSecrets((f) => f(seed.slice()), chainId, fmtAddr(rng, pool), index);
  const spec = refDerive(seed, chainId, pool, index, 'spec');
  const impl = refDerive(seed, chainId, pool, index, 'impl');
  const matchesSpec = s.nullifier === spec.nullifier && s.secret === spec.secret;
  const matchesImpl = s.nullifier === impl.nullifier && s.secret === impl.secret;
  // Reference: the formula as corrected by GPZK-01 (spec 6.3 / README / DEVIATIONS 16 in the working tree): full HKDF.
  // The PR #896 head text ("HKDF-Expand(poolSeed, ...)") is tracked as GPZK-01; agreement with it is counted, not judged.
  bump(DER, `matchesCorrectedFormula(fullHKDF).${matchesImpl}`);
  bump(DER, `matchesPr896HeadText(HKDF-Expand only).${matchesSpec}`);
  if (!matchesImpl) {
    finding(ctx, 'derivation-differs-from-documented-formula', 'high', 'deriveNoteSecrets differs from nullifier = OS2IP(HKDF-SHA256(ikm=poolSeed, salt="", info="n"||u32be(index), 64)) mod P computed with node:crypto', { seedHex: seed, chainId, pool, index, sdkNullifier: s.nullifier, refNullifier: impl.nullifier, matchesHkdfExpandOnly: matchesSpec });
  }
  return { executed: 1, passed: ctx.failed ? 0 : 1 };
}

// ---------------------------------------------------------------------------------------------------------------
// Driver
// ---------------------------------------------------------------------------------------------------------------
const LIMITATIONS = [
  'Client-side scope only: no proof is generated and no contract is executed. Contract-only predicates (deadline, msg.sender == relayer, root history, ASP registry, proof validity) are set valid when accepted intents are applied to the oracle; they are qualified by the settlement and real-proof campaigns.',
  'The oracle (lib/oracle.mjs) is a symbolic value model; Poseidon/LeanIMT expectations use lib/circuit.mjs, which uses the same poseidon-lite package as the SDK, so a shared defect inside poseidon-lite would not be detected here (it is covered by the witness/proof campaigns against circom).',
  'Note secrets of synthetic owners are generated with the production deriveNoteSecrets (as the campaign brief prescribes) and cross-checked against an independent node:crypto derivation of the documented formula. derivation-spec judges against the formula as corrected by GPZK-01 (full HKDF: Extract with an empty salt, then Expand); the PR #896 head text (HKDF-Expand only) is not what the code computes, which is GPZK-01 itself and is reported in details, not as a new finding.',
  GPZK_BUILD
    ? 'Build-dependent contracts: the loaded dist is a GPZK-fix build (build.sdkBuild, build.sdkDistSha256AtLoad), detected by its exports; the reference applies the GPZK-fix contracts (crowd excluding ragequit-ended and non-ASP labels, recovery extended until the documented RECOVERY_GAP of 20 unused indices, NOTE_SHADOWED) and checks the exported RECOVERY_GAP against the documented value. The PR #896-head branches of the reference are not exercised by this run.'
    : 'Build-dependent contracts: the loaded dist is a PR #896-head build (build.sdkBuild, build.sdkDistSha256AtLoad); the GPZK-fix branches of the reference (crowd excluding ragequit-ended / non-ASP labels, recovery gap, NOTE_SHADOWED) are not exercised by this run.',
  'The SDK consumes Deposited / Withdrawn / Ragequit only (DEVIATIONS 4); LeafInserted cannot be represented in PoolEvt and is exercised only as an unknown event kind that must be refused.',
  'Change-index reuse of an index used only by a live or zero-value change note is accepted by design (DEVIATIONS 14, caller must pass recoverNotes().nextIndex); such accepted intents are counted (details.withdraw.undetectableChangeIndexReuseAccepted) and never applied.',
  'The state machine keeps the mirror current after every operation; stale-mirror behaviour is covered by the recovery truncation and reorg injections, not by withdraw intents against a lagging mirror.',
  'Type-invalid inputs (malformed address strings, non-bigint amounts) are outside the state-machine predicate; prepareWithdrawal is typed and normalises addresses with viem getAddress.',
  'Rules added by the GPZK fix set that this campaign does not model (SP-EXIT self-submitter linkage GPZK-10, SP-PAY asset binding GPZK-08, minCrowd validation GPZK-07) are not exercised: the self-submitter is always an unlinked address, the SP-PAY asset always matches and minCrowd is always a valid integer.',
  'Passphrases in encrypted-store are printable ASCII, so NFKC normalisation (GPZK-06) is a no-op for them.',
  'record-corruption counts only probes whose mutated record reaches restoreNotes: a text edit that JSON.parse rejects is redrawn (details.outcome.textUnparseableByJsonParse_redrawn) and is never counted as executed or passed.',
  'Plaintext NoteRecords carry no integrity tag: a well-formed but altered record cannot be detected by restoreNotes itself. For those, the reference requires a faithful mapping and that prepareWithdrawal fails closed on the altered note; the authenticated path (sealNotes/openNotes) is covered by encrypted-store.',
  'encrypted-store runs 20 scrypt-backed round trips (logN 15 on every tenth, 10..12 otherwise) to keep the shared machine responsive; scrypt parameters beyond these are not exercised.',
  'Single-threaded, deterministic; findings are aggregated by class with the first (lowest-index) reproducing case. Replay one case with --seed S --replay sm:i | rec:i | enc:i | der:i.',
];

function finalize() {
  const subCampaigns = {};
  for (const [name, s] of Object.entries(st.subs)) subCampaigns[name] = { target: s.target, unit: s.unit, executed: s.executed, passed: s.passed, findings: s.findings, details: s.details };
  const verdict = Object.values(subCampaigns).every((s) => s.findings.length === 0 && s.executed >= s.target) ? 'PASS' : 'FAIL';
  return {
    campaign: 'fuzz-sdk-state',
    seed: SEED,
    scale: SCALE,
    node: process.version,
    durationSec: Math.round(st.elapsedMs / 1000),
    started: st.started,
    finished: new Date().toISOString(),
    streams: STREAM,
    build: {
      sdkDist: 'packages/pool-sdk/dist',
      sdkDistSha256AtLoad: DIST_SHA256_AT_LOAD,
      sdkDistSha256AtEnd: distHash(),
      sdkBuild: GPZK_BUILD ? 'with-GPZK-fixes' : 'pr896-head (no GPZK fixes)',
      recoveryGap: { reference: RECOVERY_GAP, sdkExport: sdk.RECOVERY_GAP ?? null },
      campaignScriptSha256: SCRIPT_SHA256,
      ...gitInfo(),
      note: 'Each process loads the dist once at start; resumed runs re-check the hash (see resumedRuns).',
    },
    resumedRuns: st.runs,
    subCampaigns,
    verdict,
    limitations: LIMITATIONS,
  };
}

async function replay(spec) {
  const [kind, idxStr] = spec.split(':');
  const i = Number(idxStr);
  VERBOSE = true;
  let res;
  if (kind === 'sm') res = runSmSequence(i);
  else if (kind === 'rec') {
    const rr = await runRecovery(i);
    res = runCorruption(i, rr);
  } else if (kind === 'enc') res = await runEnc(i);
  else if (kind === 'der') res = runDer(i);
  else throw new Error('replay: sm|rec|enc|der');
  console.log(JSON.stringify({ replay: spec, seed: SEED, result: res, findings: REPLAY_FINDINGS }, null, 1));
}

async function main() {
  if (REPLAY) return replay(REPLAY);
  const t0 = Date.now();
  const progress = (name, done, total) => process.stdout.write(`[${new Date().toISOString().slice(11, 19)}] ${name} ${done}/${total}\n`);
  if (ONLY.has('der')) {
    const every = Math.max(1, Math.floor(N.der / 20));
    for (let i = st.next.der; i < N.der; i++) {
      const r = runDer(i);
      st.subs[DER].executed += r.executed;
      st.subs[DER].passed += r.passed;
      st.next.der = i + 1;
      if ((i + 1) % every === 0 || i + 1 === N.der) saveCheckpoint();
    }
    progress('derivation-spec', st.next.der, N.der);
  }
  if (ONLY.has('enc')) {
    for (let i = st.next.enc; i < N.enc; i++) {
      const r = await runEnc(i);
      st.subs[ENC].executed += r.executed;
      st.subs[ENC].passed += r.passed;
      st.next.enc = i + 1;
      saveCheckpoint();
    }
    progress('encrypted-store', st.next.enc, N.enc);
  }
  if (ONLY.has('sm')) {
    const every = Math.max(1, Math.floor(N.smSeq / 20));
    for (let i = st.next.sm; i < N.smSeq; i++) {
      const r = runSmSequence(i);
      st.subs[SM].executed += r.executed;
      st.subs[SM].passed += r.passed;
      st.next.sm = i + 1;
      if ((i + 1) % every === 0 || i + 1 === N.smSeq) {
        saveCheckpoint();
        progress('state-machine sequences', i + 1, N.smSeq);
      }
    }
  }
  if (ONLY.has('rec')) {
    if (GPZK_BUILD && st.next.rec === 0 && sdk.RECOVERY_GAP !== DOC_RECOVERY_GAP) {
      finding({ sub: REC, repro: { seed: SEED, constant: 'RECOVERY_GAP' }, failed: false }, 'recovery-gap-differs-from-documented', 'medium', `pool-sdk exports RECOVERY_GAP ${sdk.RECOVERY_GAP}; pool-sdk DEVIATIONS (GPZK-04) documents ${DOC_RECOVERY_GAP}`, { sdkRecoveryGap: sdk.RECOVERY_GAP });
    }
    const every = Math.max(1, Math.floor(N.rec / 20));
    for (let i = st.next.rec; i < N.rec; i++) {
      let rr;
      try {
        rr = await runRecovery(i);
      } catch (e) {
        finding({ sub: REC, repro: { seed: SEED, stream: STREAM.rec + i, history: i } }, 'harness-exception', 'harness', 'unexpected exception in the recovery driver', { error: String(e?.stack ?? e).slice(0, 600) });
      }
      st.subs[REC].executed += 1;
      if (rr && !rr.ctx.failed) st.subs[REC].passed += 1;
      if (rr) {
        let c;
        try {
          c = runCorruption(i, rr);
        } catch (e) {
          finding({ sub: COR, repro: { seed: SEED, stream: STREAM.corrupt + i, history: i } }, 'harness-exception', 'harness', 'unexpected exception in the corruption driver', { error: String(e?.stack ?? e).slice(0, 600) });
          c = { executed: 0, passed: 0 };
        }
        st.subs[COR].executed += c.executed;
        st.subs[COR].passed += c.passed;
      }
      st.next.rec = i + 1;
      if ((i + 1) % every === 0 || i + 1 === N.rec) {
        saveCheckpoint();
        progress('recovery histories', i + 1, N.rec);
      }
    }
  }
  saveCheckpoint();
  const result = finalize();
  result.lastRunWallSec = Math.round((Date.now() - t0) / 1000);
  mkdirSync(dirname(OUT), { recursive: true });
  writeFileSync(OUT, JSON.stringify(result, null, 2) + '\n');
  const complete = ['sm', 'rec', 'enc', 'der'].every((k) => !ONLY.has(k) || st.next[k] >= N[k === 'sm' ? 'smSeq' : k]);
  if (complete && ONLY.size === 4) rmSync(CKPT, { force: true });
  console.log(JSON.stringify({ verdict: result.verdict, durationSec: result.durationSec, out: OUT, subCampaigns: Object.fromEntries(Object.entries(result.subCampaigns).map(([k, v]) => [k, { target: v.target, executed: v.executed, passed: v.passed, findings: v.findings.map((f) => `${f.class} x${f.count}`) }])) }, null, 1));
}

await main();
