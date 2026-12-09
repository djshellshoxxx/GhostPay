// GP-ZK-FINAL qualification harness: independent financial oracle for the shielded pool.
// Original work for GhostPay (UNLICENSED).
//
// A model of the pool's value semantics written from the specification (docs/remote/privacy-specs/shielded-pool.md
// sections 6.x, packages/pool-circuits/INTERFACE.md and the Withdraw relation in withdraw.circom), NOT from the
// production arithmetic: it imports nothing from packages/*. Notes are symbolic (an opaque id per commitment); hash
// correctness is qualified separately by the commitment-parity and witness campaigns. Every operation returns
// { ok, reason } and, when ok, the exact balance deltas, so a differential driver can compare the oracle with the
// SDK (client-side guards) and with the deployed contract (settlement).

export const BPS = 10_000n;
export const MAX_VALUE = (1n << 128n) - 1n;
export const ROOT_HISTORY_SIZE = 64n;
export const POOL = 'pool';

/** Spec-level rejection reasons; names mirror the contract's custom errors where one exists. */
export const R = Object.freeze({
  Expired: 'Expired',
  InvalidRelayer: 'InvalidRelayer',
  InvalidRecipient: 'InvalidRecipient',
  InvalidValue: 'InvalidValue',
  FeeTooHigh: 'FeeTooHigh',
  UnknownStateRoot: 'UnknownStateRoot',
  NullifierSpent: 'NullifierSpent',
  InvalidProof: 'InvalidProof',
  NotDepositor: 'NotDepositor',
  InvalidCommitment: 'InvalidCommitment',
  DepositCapExceeded: 'DepositCapExceeded',
  InsufficientFunds: 'InsufficientFunds',
  TreeFull: 'TreeFull',
});

export class PoolOracle {
  /**
   * @param {{ maxRelayerFeeBps: bigint, maxDeposit: bigint, denomination?: bigint, maxTreeSize?: bigint }} cfg
   * @param {Record<string, bigint>} initialBalances external accounts' starting balances (the asset)
   */
  constructor(cfg, initialBalances = {}) {
    if (cfg.maxRelayerFeeBps < 0n || cfg.maxRelayerFeeBps > 1_000n) throw new RangeError('maxRelayerFeeBps outside [0, 1000]');
    this.cfg = { denomination: 0n, maxTreeSize: 1n << 32n, ...cfg };
    this.bal = new Map(Object.entries(initialBalances).map(([k, v]) => [k, BigInt(v)]));
    this.bal.set(POOL, 0n);
    this.notes = new Map(); // id -> { value, label, nullifierKey, insertedAt (tree size after insert), spent }
    this.labels = new Map(); // label -> depositor
    this.spent = new Set(); // nullifier keys
    this.size = 0n; // leaves in the state tree
    this.nonce = 0n;
    this.nextId = 0;
    this.supply = [...this.bal.values()].reduce((a, b) => a + b, 0n);
    this.log = [];
  }

  balance(who) {
    return this.bal.get(who) ?? 0n;
  }

  #move(from, to, amount) {
    if (amount < 0n) throw new Error('oracle bug: negative transfer');
    const f = this.balance(from);
    if (f < amount) throw new Error('oracle bug: overdraft');
    this.bal.set(from, f - amount);
    this.bal.set(to, this.balance(to) + amount);
  }

  #insert(note) {
    if (this.size >= this.cfg.maxTreeSize) return false;
    this.size += 1n;
    const id = `n${this.nextId++}`;
    this.notes.set(id, { ...note, insertedAt: this.size, spent: false });
    return id;
  }

  /** A root version is the tree size it was current at; known iff 1 <= v and size - v < ROOT_HISTORY_SIZE. */
  rootKnown(version) {
    return version >= 1n && version <= this.size && this.size - version < ROOT_HISTORY_SIZE;
  }

  deposit(from, value) {
    if (value === 0n) return { ok: false, reason: R.InvalidValue };
    if (value > this.cfg.maxDeposit) return { ok: false, reason: R.DepositCapExceeded };
    if (this.cfg.denomination !== 0n && value !== this.cfg.denomination) return { ok: false, reason: R.InvalidValue };
    if (this.balance(from) < value) return { ok: false, reason: R.InsufficientFunds };
    if (this.size >= this.cfg.maxTreeSize) return { ok: false, reason: R.TreeFull };
    this.nonce += 1n;
    const label = `L${this.nonce}`;
    this.labels.set(label, from);
    const id = this.#insert({ value, label, nullifierKey: `${label}/0` });
    this.#move(from, POOL, value);
    this.log.push({ op: 'deposit', from, value, id });
    return { ok: true, id, label };
  }

  /**
   * Withdraw (spec 6.1/6.3, circuit Withdraw(32)). `w` = { noteId, withdrawnValue, recipient, relayer, sender, fee,
   * feeTo, deadline, now, rootVersion, proofValid? , changeKey }. `proofValid === false` models a proof that does not
   * verify (forged / mismatched statement). The statement itself is valid iff the note exists in the tree at
   * `rootVersion`, is unspent and withdrawnValue <= note.value; otherwise no valid proof can exist.
   * Check order follows the contract so the first failing reason matches.
   */
  withdraw(w) {
    const note = this.notes.get(w.noteId);
    if (w.now > w.deadline) return { ok: false, reason: R.Expired };
    if (w.relayer !== null && w.sender !== w.relayer) return { ok: false, reason: R.InvalidRelayer };
    if (w.recipient === null || w.recipient === POOL) return { ok: false, reason: R.InvalidRecipient };
    if (w.withdrawnValue === 0n || w.withdrawnValue > MAX_VALUE) return { ok: false, reason: R.InvalidValue };
    if (w.fee > (w.withdrawnValue * this.cfg.maxRelayerFeeBps) / BPS) return { ok: false, reason: R.FeeTooHigh };
    if (w.fee !== 0n && (w.feeTo === null || w.feeTo === POOL)) return { ok: false, reason: R.InvalidRecipient };
    if (!this.rootKnown(w.rootVersion)) return { ok: false, reason: R.UnknownStateRoot };
    const statementValid = note !== undefined && note.insertedAt <= w.rootVersion && w.withdrawnValue <= note.value;
    if (!statementValid || w.proofValid === false) return { ok: false, reason: R.InvalidProof };
    if (this.spent.has(note.nullifierKey)) return { ok: false, reason: R.NullifierSpent };
    if (this.size >= this.cfg.maxTreeSize) return { ok: false, reason: R.TreeFull };
    this.spent.add(note.nullifierKey);
    note.spent = true;
    const change = note.value - w.withdrawnValue;
    const changeId = this.#insert({ value: change, label: note.label, nullifierKey: w.changeKey ?? `${w.noteId}/change` });
    const net = w.withdrawnValue - w.fee;
    this.#move(POOL, w.recipient, net);
    if (w.fee !== 0n) this.#move(POOL, w.feeTo, w.fee);
    this.log.push({ op: 'withdraw', ...w, net, changeId });
    return { ok: true, changeId, net, fee: w.fee, change };
  }

  /** Ragequit (spec 6.4): only the label's original depositor, whole note, public. */
  ragequit(noteId, caller, proofValid = true) {
    const note = this.notes.get(noteId);
    if (!note) return { ok: false, reason: R.NotDepositor };
    const depositor = this.labels.get(note.label);
    if (depositor === undefined || depositor !== caller) return { ok: false, reason: R.NotDepositor };
    if (note.value === 0n || note.value > MAX_VALUE) return { ok: false, reason: R.InvalidValue };
    if (!proofValid) return { ok: false, reason: R.InvalidProof };
    if (this.spent.has(note.nullifierKey)) return { ok: false, reason: R.NullifierSpent };
    this.spent.add(note.nullifierKey);
    note.spent = true;
    this.#move(POOL, caller, note.value);
    this.log.push({ op: 'ragequit', noteId, caller, value: note.value });
    return { ok: true, value: note.value };
  }

  /** Throws with a description on the first violated invariant. */
  checkInvariants() {
    let unspent = 0n;
    for (const n of this.notes.values()) {
      if (n.value < 0n || n.value > MAX_VALUE) throw new Error(`I6 note value out of range: ${n.value}`);
      if (!n.spent) unspent += n.value;
    }
    if (this.balance(POOL) !== unspent) throw new Error(`I1 conservation: pool ${this.balance(POOL)} != unspent ${unspent}`);
    let total = 0n;
    for (const [k, v] of this.bal) {
      if (v < 0n) throw new Error(`I3 negative balance ${k}`);
      total += v;
    }
    if (total !== this.supply) throw new Error(`I2 supply changed: ${total} != ${this.supply}`);
    const spentNotes = [...this.notes.values()].filter((n) => n.spent).length;
    if (spentNotes !== this.spent.size) throw new Error('I4 spent-note / nullifier count mismatch');
  }

  unspentNotes() {
    return [...this.notes.entries()].filter(([, n]) => !n.spent).map(([id, n]) => ({ id, ...n }));
  }
}

/** Fee cap in the spec: floor(value * bps / 10000). Written out here so drivers do not import production helpers. */
export function feeCap(value, bps) {
  return (value * bps) / BPS;
}
