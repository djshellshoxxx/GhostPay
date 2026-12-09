// GP-ZK-FINAL qualification harness: independent R1CS reader and constraint evaluator.
// Original work for GhostPay (UNLICENSED). Written from the iden3 r1cs binary format description
// (github.com/iden3/r1csfile doc/r1cs_bin_format.md); it deliberately does not use snarkjs, r1csfile or
// ffjavascript, so a constraint-satisfaction verdict here is independent of the prover's own code.
import { readFileSync } from 'node:fs';

export const BN254_R = 21888242871839275222246405745257275088548364400416034343698204186575808495617n;

function leBig(buf, off, n) {
  let r = 0n;
  for (let i = n - 1; i >= 0; i--) r = (r << 8n) | BigInt(buf[off + i]);
  return r;
}

/**
 * Parses an .r1cs file. Returns { prime, nWires, nPubOut, nPubIn, nPrvIn, nLabels, constraints, wire2label }.
 * Each constraint is [A, B, C]; each linear combination is an array of [wireId, coeff] with coeff a bigint in [0, p).
 */
export function readR1cs(path) {
  const buf = readFileSync(path);
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  if (buf.subarray(0, 4).toString('latin1') !== 'r1cs') throw new Error('not an r1cs file');
  const version = dv.getUint32(4, true);
  if (version !== 1) throw new Error(`unsupported r1cs version ${version}`);
  const nSections = dv.getUint32(8, true);
  const sections = new Map();
  let p = 12;
  for (let s = 0; s < nSections; s++) {
    const type = dv.getUint32(p, true);
    const size = Number(dv.getBigUint64(p + 4, true));
    p += 12;
    if (sections.has(type)) throw new Error(`duplicate section ${type}`);
    sections.set(type, { off: p, size });
    p += size;
  }
  if (p !== buf.length) throw new Error('trailing bytes after last section');
  const h = sections.get(1);
  if (!h) throw new Error('missing header section');
  let q = h.off;
  const n8 = dv.getUint32(q, true);
  q += 4;
  const prime = leBig(buf, q, n8);
  q += n8;
  const nWires = dv.getUint32(q, true);
  const nPubOut = dv.getUint32(q + 4, true);
  const nPubIn = dv.getUint32(q + 8, true);
  const nPrvIn = dv.getUint32(q + 12, true);
  const nLabels = Number(dv.getBigUint64(q + 16, true));
  const nConstraints = dv.getUint32(q + 24, true);
  const cs = sections.get(2);
  if (!cs) throw new Error('missing constraints section');
  const constraints = new Array(nConstraints);
  let r = cs.off;
  const readLC = () => {
    const nnz = dv.getUint32(r, true);
    r += 4;
    const lc = new Array(nnz);
    for (let i = 0; i < nnz; i++) {
      const w = dv.getUint32(r, true);
      if (w >= nWires) throw new Error(`wire ${w} out of range`);
      const c = leBig(buf, r + 4, n8);
      if (c >= prime) throw new Error('non-canonical coefficient');
      lc[i] = [w, c];
      r += 4 + n8;
    }
    return lc;
  };
  for (let i = 0; i < nConstraints; i++) constraints[i] = [readLC(), readLC(), readLC()];
  if (r !== cs.off + cs.size) throw new Error('constraint section size mismatch');
  let wire2label = null;
  const wl = sections.get(3);
  if (wl) {
    wire2label = new Array(nWires);
    for (let i = 0; i < nWires; i++) wire2label[i] = Number(dv.getBigUint64(wl.off + 8 * i, true));
  }
  return { prime, nWires, nPubOut, nPubIn, nPrvIn, nLabels, constraints, wire2label };
}

const mod = (x, p) => {
  const r = x % p;
  return r < 0n ? r + p : r;
};

function evalLC(lc, w, p) {
  let s = 0n;
  for (const [i, c] of lc) s += c * w[i];
  return mod(s, p);
}

/** True iff constraint `c` holds for witness `w` (bigint array, w[0] = 1). */
export function holds(c, w, p) {
  return mod(evalLC(c[0], w, p) * evalLC(c[1], w, p) - evalLC(c[2], w, p), p) === 0n;
}

/** Indexes of every violated constraint (empty array = witness satisfies the system). */
export function violated(r1cs, w) {
  const bad = [];
  for (let i = 0; i < r1cs.constraints.length; i++) if (!holds(r1cs.constraints[i], w, r1cs.prime)) bad.push(i);
  return bad;
}

/** wire -> list of constraint indexes that reference it (any of A, B, C, any coefficient). */
export function wireIndex(r1cs) {
  const idx = Array.from({ length: r1cs.nWires }, () => []);
  r1cs.constraints.forEach((c, ci) => {
    const seen = new Set();
    for (const lc of c) for (const [w] of lc) if (!seen.has(w)) { seen.add(w); idx[w].push(ci); }
  });
  return idx;
}

/** True iff every constraint in `list` holds for `w`. */
export function allHold(r1cs, list, w) {
  for (const ci of list) if (!holds(r1cs.constraints[ci], w, r1cs.prime)) return false;
  return true;
}

/** Public-signal layout of a circom r1cs: wire 0 = 1, then outputs, then public inputs. */
export function publicWires(r1cs) {
  return Array.from({ length: r1cs.nPubOut + r1cs.nPubIn }, (_, i) => i + 1);
}
