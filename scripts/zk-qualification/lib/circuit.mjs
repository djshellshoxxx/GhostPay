// GP-ZK-FINAL qualification harness: circuit witness construction shared by the campaigns.
// Original work for GhostPay (UNLICENSED). Builds raw circom input JSON for Withdraw(32) and CommitmentHasher
// directly (no SDK guards), so boundary and invalid statements can be fed to the circuit itself.
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { poseidon1, poseidon2, poseidon3 } from 'poseidon-lite';
import * as snarkjs from 'snarkjs';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
export const CIRC = join(ROOT, 'packages/pool-circuits');
export const BUILD = process.env.POOL_CIRCUITS_BUILD ?? join(CIRC, 'build');
export const P = 21888242871839275222246405745257275088548364400416034343698204186575808495617n;
export const DEPTH = 32;
export const VALUE_BITS = 128n;

export const ART = {
  withdraw: {
    wasm: join(BUILD, 'withdraw32_js/withdraw32.wasm'),
    r1cs: join(BUILD, 'withdraw32.r1cs'),
    sym: join(BUILD, 'withdraw32.sym'),
    zkey: join(CIRC, 'build/withdraw32_final.zkey'),
    vkey: join(CIRC, 'vkeys/withdraw32.vkey.json'),
  },
  commitment: {
    wasm: join(BUILD, 'commitment_js/commitment.wasm'),
    r1cs: join(BUILD, 'commitment.r1cs'),
    sym: join(BUILD, 'commitment.sym'),
    zkey: join(CIRC, 'build/commitment_final.zkey'),
    vkey: join(CIRC, 'vkeys/commitment.vkey.json'),
  },
};

export function requireArtifacts(kind, keys) {
  const missing = keys.map((k) => ART[kind][k]).filter((f) => !existsSync(f));
  if (missing.length) throw new Error(`missing circuit artefacts (run npm run build:circuits -w @ghostpay/pool-circuits): ${missing.join(', ')}`);
}

// Hashes exactly as in the circuit comments: nullifierHash = Poseidon1(n), precommitment = Poseidon2(n, s),
// commitment = Poseidon3(value, label, precommitment), LeanIMT node = Poseidon2(left, right).
export const H = {
  nullifierHash: (n) => poseidon1([n]),
  pre: (n, s) => poseidon2([n, s]),
  commitment: (v, l, pre) => poseidon3([v, l, pre]),
  node: (l, r) => poseidon2([l, r]),
};

/**
 * Minimal LeanIMT (zk-kit semantics): a node without a right sibling is propagated unchanged. Independent of
 * packages/pool-circuits/src/leanImt.ts and packages/pool-sdk/src/tree.ts.
 */
export class RefLeanImt {
  constructor() {
    this.levels = [[]];
  }
  get size() {
    return this.levels[0].length;
  }
  get depth() {
    return this.levels.length - 1;
  }
  insert(leaf) {
    this.levels[0].push(leaf);
    this.rebuild();
  }
  insertMany(leaves) {
    this.levels[0].push(...leaves);
    this.rebuild();
  }
  rebuild() {
    const levels = [this.levels[0]];
    let cur = this.levels[0];
    while (cur.length > 1) {
      const next = [];
      for (let i = 0; i < cur.length; i += 2) next.push(i + 1 < cur.length ? H.node(cur[i], cur[i + 1]) : cur[i]);
      levels.push(next);
      cur = next;
    }
    this.levels = levels;
  }
  root() {
    if (this.size === 0) throw new Error('empty tree');
    return this.levels[this.levels.length - 1][0];
  }
  /** Bottom-up siblings (0 = no sibling), padded to DEPTH; `index` keeps only bits where a sibling exists. */
  path(i) {
    const siblings = [];
    let idx = i;
    let index = 0;
    for (let l = 0; l < this.depth; l++) {
      const row = this.levels[l];
      const isRight = idx % 2 === 1;
      const sibIdx = isRight ? idx - 1 : idx + 1;
      const sib = sibIdx < row.length ? row[sibIdx] : 0n;
      siblings.push(sib);
      if (isRight) index += 2 ** l;
      idx = Math.floor(idx / 2);
    }
    while (siblings.length < DEPTH) siblings.push(0n);
    return { root: this.root(), depth: this.depth, index, siblings };
  }
}

/** Recomputes a LeanIMT root from (leaf, path) the way the circuit does. */
export function rootFromPath(leaf, p) {
  let node = leaf;
  for (let l = 0; l < DEPTH; l++) {
    const sib = p.siblings[l];
    if (l >= p.depth || sib === 0n) continue;
    const bit = Math.floor(p.index / 2 ** l) % 2;
    node = bit === 1 ? H.node(sib, node) : H.node(node, sib);
  }
  return node;
}

/** Raw Withdraw(32) input JSON (decimal strings). No validation: callers build invalid statements on purpose. */
export function withdrawInput(s) {
  const asp = s.asp ?? { enabled: 0n, root: 0n, depth: 0, index: 0, siblings: new Array(DEPTH).fill(0n) };
  return {
    withdrawnValue: String(s.withdrawnValue),
    stateRoot: String(s.state.root),
    stateTreeDepth: String(s.state.depth),
    aspEnabled: String(asp.enabled),
    ASPRoot: String(asp.root),
    ASPTreeDepth: String(asp.depth),
    context: String(s.context),
    label: String(s.note.label),
    existingValue: String(s.note.value),
    existingNullifier: String(s.note.nullifier),
    existingSecret: String(s.note.secret),
    newNullifier: String(s.newNullifier),
    newSecret: String(s.newSecret),
    stateSiblings: s.state.siblings.map(String),
    stateIndex: String(s.state.index),
    ASPSiblings: asp.siblings.map(String),
    ASPIndex: String(asp.index),
  };
}

export function commitmentInput(n) {
  return { value: String(n.value), label: String(n.label), nullifier: String(n.nullifier), secret: String(n.secret) };
}

/**
 * Independent statement of the withdraw relation's public outputs (what a correct proof must expose):
 * [newCommitmentHash, existingNullifierHash, withdrawnValue, stateRoot, stateTreeDepth, aspEnabled, ASPRoot,
 *  ASPTreeDepth, context]. Order taken from packages/pool-circuits/INTERFACE.md section 2.
 */
export function expectedWithdrawPublic(s) {
  const asp = s.asp ?? { enabled: 0n, root: 0n, depth: 0 };
  const change = s.note.value - s.withdrawnValue;
  return [
    H.commitment(change, s.note.label, H.pre(s.newNullifier, s.newSecret)),
    H.nullifierHash(s.note.nullifier),
    s.withdrawnValue,
    s.state.root,
    BigInt(s.state.depth),
    asp.enabled,
    asp.root,
    BigInt(asp.depth),
    s.context,
  ];
}

/** Ragequit (CommitmentHasher) public signals: [commitment, nullifierHash, value, label]. */
export function expectedRagequitPublic(n) {
  return [H.commitment(n.value, n.label, H.pre(n.nullifier, n.secret)), H.nullifierHash(n.nullifier), n.value, n.label];
}

/** Full witness vector from the circuit's own witness calculator. Throws if an in-circuit assert fails. */
export async function witness(wasm, input) {
  const w = { type: 'mem' };
  await snarkjs.wtns.calculate(input, wasm, w);
  return { mem: w, vec: await snarkjs.wtns.exportJson(w) };
}

/** Witness generation outcome without console noise. */
export async function tryWitness(wasm, input) {
  const log = console.log;
  const err = console.error;
  console.log = () => undefined;
  console.error = () => undefined;
  try {
    return { ok: true, ...(await witness(wasm, input)) };
  } catch (e) {
    return { ok: false, error: String(e?.message ?? e).slice(0, 200) };
  } finally {
    console.log = log;
    console.error = err;
  }
}

/** Reads a circom .sym file into wire -> [signal names]. */
export function readSym(path) {
  const byWire = new Map();
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    if (!line) continue;
    const [, wireStr, , name] = line.split(',');
    const wire = Number(wireStr);
    if (wire < 0) continue;
    const list = byWire.get(wire) ?? [];
    list.push(name);
    byWire.set(wire, list);
  }
  return byWire;
}

/**
 * Random valid withdraw statement. `opts` selects boundary shapes; all randomness comes from `rng`.
 * Shapes: 'tree' (real LeanIMT with n leaves), 'deep' (synthetic full path of depth d up to 32),
 * 'single' (depth-0 tree: root = leaf). ASP on/off independently.
 */
export function randomWithdrawStatement(rng, opts = {}) {
  const field = () => rng.below(P);
  const maxV = (1n << VALUE_BITS) - 1n;
  const value = opts.value ?? rng.edgy(1n, maxV);
  const withdrawnValue = opts.withdrawnValue ?? rng.edgy(0n, value);
  const note = { value, label: opts.label ?? field(), nullifier: field(), secret: field() };
  let newNullifier = field();
  if (newNullifier === note.nullifier) newNullifier = (newNullifier + 1n) % P;
  const leaf = H.commitment(note.value, note.label, H.pre(note.nullifier, note.secret));
  const shape = opts.shape ?? rng.pick(['tree', 'tree', 'deep', 'single']);
  let state;
  if (shape === 'single') {
    state = { root: leaf, depth: 0, index: 0, siblings: new Array(DEPTH).fill(0n) };
  } else if (shape === 'deep') {
    const depth = opts.depth ?? 1 + rng.int(DEPTH);
    const siblings = [];
    let index = 0;
    let node = leaf;
    for (let l = 0; l < depth; l++) {
      const sib = 1n + rng.below(P - 1n);
      const bit = rng.int(2);
      index += bit * 2 ** l;
      node = bit ? H.node(sib, node) : H.node(node, sib);
      siblings.push(sib);
    }
    while (siblings.length < DEPTH) siblings.push(0n);
    state = { root: node, depth, index, siblings };
  } else {
    const t = new RefLeanImt();
    const n = opts.leaves ?? 1 + rng.int(40);
    const at = rng.int(n);
    const leaves = Array.from({ length: n }, (_, i) => (i === at ? leaf : 1n + rng.below(P - 1n)));
    t.insertMany(leaves);
    state = t.path(at);
  }
  let asp;
  if (opts.asp ?? rng.bool()) {
    const t = new RefLeanImt();
    const n = 1 + rng.int(20);
    const at = rng.int(n);
    t.insertMany(Array.from({ length: n }, (_, i) => (i === at ? note.label : 1n + rng.below(P - 1n))));
    const p = t.path(at);
    asp = { enabled: 1n, ...p };
  }
  return { note, withdrawnValue, newNullifier, newSecret: field(), context: field(), state, asp, shape };
}
