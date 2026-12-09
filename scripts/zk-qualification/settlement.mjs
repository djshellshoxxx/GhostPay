#!/usr/bin/env node
// GP-ZK-FINAL campaign: on-chain settlement differential (contract vs independent oracle) with REAL proofs.
// Original work for GhostPay (UNLICENSED). Local anvil only (chain 31337), synthetic accounts, no real funds.
//
// Deploys the real GhostPayShieldedPoolERC20 (+ a second ERC20 pool and a native pool for replay tests) with the
// real Groth16 verifiers built from the pinned INSECURE-LOCAL dev ceremony, then executes a seeded random sequence of
// deposits, relayed and self-submitted partial/full withdrawals and ragequits. Proofs come from the production
// prover (@ghostpay/pool-prover) over witness inputs built here; the Withdrawal context is computed by an
// independent hand-written ABI encoder and cross-checked against @ghostpay/pool-sdk contextOf. After every step the
// driver compares the contract with lib/oracle.mjs: every token balance, pool balance, tree size, root (vs an
// independent LeanIMT), spent nullifiers, and for rejected operations the exact custom error.
// Adversarial steps: double spend, recipient/fee/deadline substitution under a valid proof, fee above cap, wrong
// relayer, expired deadline, stale root (> ROOT_HISTORY_SIZE inserts), cross-pool replay, cross-asset replay,
// tampered and non-canonical public signals, ragequit by a non-depositor, ragequit after spend, withdraw after
// ragequit.
//
// Usage: node scripts/zk-qualification/settlement.mjs [--seed N] [--steps N] [--out file]
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { createPublicClient, createWalletClient, decodeEventLog, getAddress, http } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { foundry } from 'viem/chains';
import { ART, DEPTH, H, P, ROOT, RefLeanImt, expectedWithdrawPublic, withdrawInput, commitmentInput, expectedRagequitPublic } from './lib/circuit.mjs';
import { PoolOracle, POOL, feeCap } from './lib/oracle.mjs';
import { Rng } from './lib/rng.mjs';

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, arr) => (a.startsWith('--') ? [...acc, [a.slice(2), arr[i + 1] ?? 'true']] : acc), []));
const SEED = Number(args.seed ?? 20261209);
const STEPS = Number(args.steps ?? 60);
const OUT = args.out ?? join(ROOT, 'docs/qualification/gp-zk-final/evidence/settlement.json');
const OUTDIR = join(ROOT, 'packages/pool-contracts/out');
const { prove, terminateProver } = await import(join(ROOT, 'packages/pool-prover/dist/index.js'));
const sdk = await import(join(ROOT, 'packages/pool-sdk/dist/index.js'));

const sha = (f) => createHash('sha256').update(readFileSync(f)).digest('hex');
const WART = { wasmUrl: ART.withdraw.wasm, zkeyUrl: ART.withdraw.zkey, sha256: { wasm: sha(ART.withdraw.wasm), zkey: sha(ART.withdraw.zkey) }, label: 'INSECURE-LOCAL' };
const CART = { wasmUrl: ART.commitment.wasm, zkeyUrl: ART.commitment.zkey, sha256: { wasm: sha(ART.commitment.wasm), zkey: sha(ART.commitment.zkey) }, label: 'INSECURE-LOCAL' };
const load = (name, file = name) => {
  const j = JSON.parse(readFileSync(join(OUTDIR, `${file}.sol/${name}.json`), 'utf8'));
  return { abi: j.abi, bytecode: j.bytecode.object };
};

// ---------- independent ABI encoding of abi.encode(Withdrawal, uint256) and keccak ----------
const hexToBytes = (h) => Uint8Array.from(Buffer.from(h.replace(/^0x/, ''), 'hex'));
const word = (x) => Buffer.from(BigInt(x).toString(16).padStart(64, '0'), 'hex');
const addrWord = (a) => word(BigInt(a));
function encodeWithdrawalAndScope(w, scope) {
  const ann = hexToBytes(w.announce);
  const annPadded = Buffer.concat([Buffer.from(ann), Buffer.alloc((32 - (ann.length % 32)) % 32)]);
  const tuple = Buffer.concat([
    addrWord(w.recipient), addrWord(w.relayer), word(w.relayerFee), addrWord(w.feeTo), word(w.deadline), addrWord(w.aspPublisher),
    word(7 * 32), word(ann.length), annPadded,
  ]);
  return Buffer.concat([word(64), word(scope), tuple]);
}
const contextIndependent = (w, scope) => BigInt('0x' + Buffer.from(keccak_256(encodeWithdrawalAndScope(w, scope))).toString('hex')) % P;
const keccakPacked = (...words) => BigInt('0x' + Buffer.from(keccak_256(Buffer.concat(words.map(word)))).toString('hex'));

// ---------- chain ----------
const KEYS = [
  '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80', '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d',
  '0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a', '0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6',
  '0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a', '0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba',
  '0x92db14e403b83dfe3df233f83dfa3a0d7096f21ca9b0d6d6b8d88b2b4ec1564e', '0x4bbbf85ce3377467afe5d46f804f221813b2bb87f24d81f60f1fcdbf7cbf4356',
  '0xdbda1821b80551c9d65939329250298aa3472ba22feea921c0cf5d620ea67b97', '0x2a871d0798f97d79848a013d4936a73bf4cc922c825d33c1cf7073dff6d409c6',
];
const acct = KEYS.map((k) => privateKeyToAccount(k));
const [deployer, relayer, feeTo, outsider, ...rest] = acct;
const depositors = rest.slice(0, 3);
const recipients = rest.slice(3, 6);
if (spawnSync('anvil', ['--version']).status !== 0) throw new Error('anvil not installed');
const port = 30000 + (Number(process.pid) % 20000);
const rpc = `http://127.0.0.1:${port}`;
const anvil = spawn('anvil', ['--port', String(port), '--chain-id', '31337', '--silent', '--accounts', '10'], { stdio: 'ignore' });
const cleanup = () => anvil.kill();
process.on('exit', cleanup);
const pub = createPublicClient({ chain: foundry, transport: http(rpc) });
const wallet = (a) => createWalletClient({ account: a, chain: foundry, transport: http(rpc) });
for (let i = 0; i < 100; i++) {
  try {
    await pub.getChainId();
    break;
  } catch {
    await new Promise((r) => setTimeout(r, 100));
  }
}
async function deploy(a, args = []) {
  const hash = await wallet(deployer).deployContract({ abi: a.abi, bytecode: a.bytecode, args });
  const r = await pub.waitForTransactionReceipt({ hash });
  return getAddress(r.contractAddress);
}

const mock = load('MockERC20');
const poolErc20 = load('GhostPayShieldedPoolERC20');
const poolNative = load('GhostPayShieldedPoolNative');
const abi = poolErc20.abi;
const tokenA = await deploy(mock, ['TokenA', 'TKA', 18]);
const tokenB = await deploy(mock, ['TokenB', 'TKB', 18]);
const t3 = await deploy(load('PoseidonT3'));
const t4 = await deploy(load('PoseidonT4'));
const announcer = await deploy(load('ERC5564Announcer'));
const registry = await deploy(load('GhostPayAssociationSetRegistry'));
const wv = await deploy(load('WithdrawVerifier'));
const rv = await deploy(load('RagequitVerifier'));
const MAX_DEPOSIT = 10n ** 30n;
const FEE_BPS = 1000n;
const cfg = (asset) => ({ asset, announcer, registry, withdrawVerifier: wv, ragequitVerifier: rv, poseidonT3: t3, poseidonT4: t4, denomination: 0n, maxDeposit: MAX_DEPOSIT, maxRelayerFeeBps: FEE_BPS, aspGraceSeconds: 600n });
const poolA = await deploy(poolErc20, [cfg(tokenA)]);
const poolA2 = await deploy(poolErc20, [cfg(tokenA)]); // same asset, different pool: cross-pool replay target
const poolB = await deploy(poolErc20, [cfg(tokenB)]); // other asset
const poolN = await deploy(poolNative, [cfg('0x0000000000000000000000000000000000000000')]);
const read = (pool, functionName, args = []) => pub.readContract({ address: pool, abi, functionName, args });
const tokenRead = (token, functionName, args = []) => pub.readContract({ address: token, abi: mock.abi, functionName, args });
const scopeA = await read(poolA, 'SCOPE');
const expectScope = (pool, asset) => BigInt('0x' + Buffer.from(keccak_256(Buffer.concat([addrWord(pool), word(31337), addrWord(asset)]))).toString('hex')) % P;

// ---------- results ----------
const res = { campaign: 'settlement', seed: SEED, steps: STEPS, node: process.version, contracts: { poolA, poolA2, poolB, poolN, tokenA, tokenB }, ops: {}, mismatches: [], checks: 0, proofs: { withdraw: 0, ragequit: 0 }, adversarial: {} };
const bump = (o, k) => (o[k] = (o[k] ?? 0) + 1);
const mismatch = (what, detail) => {
  res.mismatches.push({ what, ...detail });
  console.log('MISMATCH', what, JSON.stringify(detail, (_, v) => (typeof v === 'bigint' ? v.toString() : v)));
};
if (scopeA !== expectScope(poolA, tokenA)) mismatch('SCOPE formula', { got: scopeA });

// ---------- state ----------
const rng = new Rng(SEED, 7);
const balanceStart = 10n ** 32n;
const oracle = new PoolOracle({ maxRelayerFeeBps: FEE_BPS, maxDeposit: MAX_DEPOSIT }, Object.fromEntries(depositors.map((d) => [d.address, balanceStart])));
const tree = new RefLeanImt();
const notes = new Map(); // oracle id -> { value, label, nullifier, secret, leaf }
const leafHistory = []; // leaves in insertion order (for stale-root paths)
const watched = [...depositors, ...recipients, relayer, feeTo, outsider].map((a) => a.address);

for (const d of depositors) {
  await send(deployer, tokenA, mock.abi, 'mint', [d.address, balanceStart]);
  await send(d, tokenA, mock.abi, 'approve', [poolA, 2n ** 255n]);
}

async function send(from, to, abiX, functionName, fargs, value) {
  const hash = await wallet(from).writeContract({ address: to, abi: abiX, functionName, args: fargs, ...(value ? { value } : {}) });
  const r = await pub.waitForTransactionReceipt({ hash });
  if (r.status !== 'success') throw new Error(`${functionName} reverted unexpectedly`);
  return r;
}

/** Simulate then send; returns { ok, error, receipt }. */
async function attempt(from, pool, functionName, fargs, value) {
  try {
    await pub.simulateContract({ account: from, address: pool, abi, functionName, args: fargs, ...(value ? { value } : {}) });
  } catch (e) {
    const name = e?.cause?.data?.errorName ?? e?.cause?.reason ?? e?.shortMessage ?? String(e);
    return { ok: false, error: name };
  }
  const receipt = await send(from, pool, abi, functionName, fargs, value);
  return { ok: true, receipt };
}

async function compare(tag) {
  res.checks++;
  const poolBal = await tokenRead(tokenA, 'balanceOf', [poolA]);
  if (poolBal !== oracle.balance(POOL)) mismatch('pool balance', { tag, contract: poolBal, oracle: oracle.balance(POOL) });
  for (const a of watched) {
    const b = await tokenRead(tokenA, 'balanceOf', [a]);
    if (b !== oracle.balance(a)) mismatch('account balance', { tag, a, contract: b, oracle: oracle.balance(a) });
  }
  const size = await read(poolA, 'currentTreeSize');
  if (size !== oracle.size || BigInt(tree.size) !== size) mismatch('tree size', { tag, contract: size, oracle: oracle.size, ref: tree.size });
  if (tree.size > 0) {
    const root = await read(poolA, 'currentRoot');
    if (root !== tree.root()) mismatch('root vs independent LeanIMT', { tag, contract: root, ref: tree.root() });
  }
  try {
    oracle.checkInvariants();
  } catch (e) {
    mismatch('oracle invariant', { tag, e: e.message });
  }
}

function insertLeaf(leaf) {
  tree.insert(leaf);
  leafHistory.push(leaf);
}

async function doDeposit(d, value) {
  const nullifier = 1n + rng.below(P - 1n);
  const secret = rng.below(P);
  const pre = H.pre(nullifier, secret);
  const nonceBefore = oracle.nonce;
  const o = oracle.deposit(d.address, value);
  const r = await attempt(d, poolA, 'deposit', [value, pre]);
  bump(res.ops, `deposit:${o.ok ? 'ok' : o.reason}`);
  if (r.ok !== o.ok) return mismatch('deposit outcome', { value, contract: r.ok ? 'ok' : r.error, oracle: o.ok ? 'ok' : o.reason });
  if (!o.ok) {
    if (r.error !== o.reason) mismatch('deposit error', { contract: r.error, oracle: o.reason });
    return null;
  }
  const ev = r.receipt.logs.map((l) => { try { return decodeEventLog({ abi, ...l }); } catch { return null; } }).find((x) => x?.eventName === 'Deposited');
  const label = keccakPacked(scopeA, nonceBefore + 1n) % P;
  if (ev.args.label !== label) mismatch('label formula', { contract: ev.args.label, expected: label });
  const leaf = H.commitment(value, label, pre);
  if (ev.args.commitment !== leaf) mismatch('Solidity Poseidon commitment vs poseidon-lite', { contract: ev.args.commitment, expected: leaf });
  insertLeaf(leaf);
  notes.set(o.id, { value, label, nullifier, secret, leaf, depositor: d });
  return o.id;
}

function pathAt(version, leaf) {
  const t = new RefLeanImt();
  t.insertMany(leafHistory.slice(0, Number(version)));
  const i = leafHistory.indexOf(leaf);
  return t.path(i);
}

async function buildWithdraw({ noteId, withdrawnValue, recipient, relayerAddr, fee, feeToAddr, deadline, version, pool = poolA, scope = scopeA }) {
  const n = notes.get(noteId);
  const newNullifier = 1n + rng.below(P - 1n);
  const newSecret = rng.below(P);
  const w = { recipient, relayer: relayerAddr, relayerFee: fee, feeTo: feeToAddr, deadline, aspPublisher: '0x0000000000000000000000000000000000000000', announce: '0x' };
  const context = contextIndependent(w, scope);
  const sdkContext = sdk.contextOf(w, scope);
  if (sdkContext !== context) mismatch('SDK contextOf vs independent encoder', { sdk: sdkContext, independent: context });
  const state = pathAt(version, n.leaf);
  const s = { note: n, withdrawnValue, newNullifier, newSecret, context, state };
  const expected = expectedWithdrawPublic(s);
  const out = await prove({ kind: 'withdraw', chainId: 31337, inputs: withdrawInput(s), artifacts: WART, expectedSignals: expected.map(String) });
  res.proofs.withdraw++;
  const proof = sdk.toCalldataProof(out.proof, out.publicSignals, 9);
  return { w, proof, s, change: { value: n.value - withdrawnValue, label: n.label, nullifier: newNullifier, secret: newSecret, leaf: expected[0] } };
}

async function submitWithdraw(sender, built, oracleArgs, kind = 'valid') {
  const o = oracle.withdraw(oracleArgs);
  const r = await attempt(sender, oracleArgs.pool ?? poolA, 'withdraw', [built.w, { pA: built.proof.pA, pB: built.proof.pB, pC: built.proof.pC, pubSignals: built.proof.pubSignals }]);
  const key = `withdraw:${kind}:${o.ok ? 'ok' : o.reason}`;
  bump(res.ops, key);
  const contractOutcome = r.ok ? 'ok' : r.error;
  const oracleOutcome = o.ok ? 'ok' : o.reason;
  // The contract distinguishes ContextMismatch (statement bound to other Withdrawal fields) from InvalidProof; both
  // mean "no valid proof for this exact statement" in the oracle.
  const equivalent = contractOutcome === oracleOutcome || (oracleOutcome === 'InvalidProof' && contractOutcome === 'ContextMismatch');
  if (!equivalent) mismatch('withdraw outcome', { kind, contract: contractOutcome, oracle: oracleOutcome });
  if (o.ok && r.ok) {
    insertLeaf(built.change.leaf);
    notes.set(o.changeId, { ...built.change, depositor: notes.get(oracleArgs.noteId).depositor });
    const ev = r.receipt.logs.map((l) => { try { return decodeEventLog({ abi, ...l }); } catch { return null; } }).find((x) => x?.eventName === 'Withdrawn');
    if (!ev || ev.args.value !== oracleArgs.withdrawnValue || ev.args.relayerFee !== oracleArgs.fee) mismatch('Withdrawn event', { ev: ev?.args });
    const spent = await read(poolA, 'nullifierSpent', [H.nullifierHash(notes.get(oracleArgs.noteId).nullifier)]);
    if (!spent) mismatch('nullifier not marked spent', { noteId: oracleArgs.noteId });
  }
  return { o, r };
}

const now = async () => (await pub.getBlock()).timestamp;
const ZERO = '0x0000000000000000000000000000000000000000';

// ---------- seeded scenario ----------
const t0 = Date.now();
for (let i = 0; i < 6; i++) await doDeposit(depositors[i % 3], rng.edgy(1n, MAX_DEPOSIT));
await compare('initial deposits');
// Boundary deposits: cap, cap + 1 (rejected), zero (rejected).
await doDeposit(depositors[0], MAX_DEPOSIT);
await doDeposit(depositors[1], MAX_DEPOSIT + 1n);
await doDeposit(depositors[2], 0n);
await compare('boundary deposits');

for (let step = 0; step < STEPS; step++) {
  const unspent = oracle.unspentNotes().filter((n) => n.value > 0n);
  const roll = rng.int(100);
  const ts = await now();
  if (roll < 15 || unspent.length < 2) {
    await doDeposit(depositors[rng.int(3)], rng.edgy(1n, MAX_DEPOSIT));
  } else if (roll < 75) {
    // Valid withdrawal (relayed or self-submitted), then one adversarial follow-up on the same proof.
    const n = rng.pick(unspent);
    const withdrawnValue = rng.edgy(1n, n.value);
    const relayed = rng.bool();
    const cap = feeCap(withdrawnValue, FEE_BPS);
    const fee = relayed && cap > 0n ? rng.edgy(0n, cap) : 0n;
    const recipient = rng.pick(recipients).address;
    const args = { noteId: n.id, withdrawnValue, recipient, relayerAddr: relayed ? relayer.address : ZERO, fee, feeToAddr: fee > 0n ? feeTo.address : ZERO, deadline: ts + 3600n, version: oracle.size };
    const built = await buildWithdraw(args);
    const oArgs = (over = {}) => ({ noteId: n.id, withdrawnValue, recipient, relayer: relayed ? relayer.address : null, sender: relayed ? relayer.address : outsider.address, fee, feeTo: fee > 0n ? feeTo.address : null, deadline: ts + 3600n, now: ts + 1n, rootVersion: args.version, ...over });
    const adv = rng.int(9);
    // Substitution attacks are tried BEFORE the honest submission (the proof is still unspent).
    if (adv === 0) {
      const w2 = { ...built.w, recipient: outsider.address };
      bump(res.adversarial, 'recipient substitution');
      await submitWithdraw(relayed ? relayer : outsider, { ...built, w: w2 }, oArgs({ recipient: outsider.address, proofValid: false }), 'recipient-substitution');
    } else if (adv === 1 && fee > 0n && fee < cap) {
      bump(res.adversarial, 'fee substitution (higher fee, within cap)');
      await submitWithdraw(relayer, { ...built, w: { ...built.w, relayerFee: fee + 1n } }, oArgs({ fee: fee + 1n, proofValid: false }), 'fee-substitution');
    } else if (adv === 2) {
      bump(res.adversarial, 'fee above cap');
      await submitWithdraw(relayer, { ...built, w: { ...built.w, relayer: relayer.address, relayerFee: cap + 1n, feeTo: feeTo.address } }, oArgs({ relayer: relayer.address, sender: relayer.address, fee: cap + 1n, feeTo: feeTo.address }), 'fee-above-cap');
    } else if (adv === 3 && relayed) {
      bump(res.adversarial, 'wrong relayer submits');
      await submitWithdraw(outsider, built, oArgs({ sender: outsider.address }), 'wrong-relayer');
    } else if (adv === 4) {
      bump(res.adversarial, 'tampered public signal (withdrawnValue+1)');
      const ps = built.proof.pubSignals.slice();
      ps[2] = ps[2] + 1n;
      await submitWithdraw(relayed ? relayer : outsider, { ...built, proof: { ...built.proof, pubSignals: ps } }, oArgs({ withdrawnValue: withdrawnValue + 1n, proofValid: false }), 'tampered-signal');
    } else if (adv === 5) {
      bump(res.adversarial, 'non-canonical nullifier hash (+r)');
      const ps = built.proof.pubSignals.slice();
      ps[1] = ps[1] + P;
      await submitWithdraw(relayed ? relayer : outsider, { ...built, proof: { ...built.proof, pubSignals: ps } }, oArgs({ proofValid: false }), 'non-canonical-signal');
    } else if (adv === 6) {
      bump(res.adversarial, 'cross-pool replay (same asset)');
      const r = await attempt(relayed ? relayer : outsider, poolA2, 'withdraw', [built.w, { ...built.proof }]);
      if (r.ok || r.error !== 'ContextMismatch') mismatch('cross-pool replay', { got: r.ok ? 'ok' : r.error });
      bump(res.ops, 'replay:cross-pool:' + (r.ok ? 'ACCEPTED' : r.error));
    } else if (adv === 7) {
      bump(res.adversarial, 'cross-asset replay (ERC20 -> other token / native)');
      for (const target of [poolB, poolN]) {
        const r = await attempt(relayed ? relayer : outsider, target, 'withdraw', [built.w, { ...built.proof }]);
        if (r.ok || r.error !== 'ContextMismatch') mismatch('cross-asset replay', { target, got: r.ok ? 'ok' : r.error });
        bump(res.ops, 'replay:cross-asset:' + (r.ok ? 'ACCEPTED' : r.error));
      }
    } else if (adv === 8) {
      bump(res.adversarial, 'expired deadline');
      await pub.request({ method: 'evm_increaseTime', params: [7200] });
      await pub.request({ method: 'evm_mine', params: [] });
      const t2 = await now();
      await submitWithdraw(relayed ? relayer : outsider, built, oArgs({ now: t2 }), 'expired');
      // The honest submission below would also be expired: rebuild with a fresh deadline.
      const rebuilt = await buildWithdraw({ ...args, deadline: t2 + 3600n });
      const ok = await submitWithdraw(relayed ? relayer : outsider, rebuilt, oArgs({ deadline: t2 + 3600n, now: t2 + 1n }));
      if (ok.o.ok) {
        bump(res.adversarial, 'double spend (resubmit)');
        await submitWithdraw(relayed ? relayer : outsider, rebuilt, oArgs({ deadline: t2 + 3600n, now: t2 + 2n, rootVersion: args.version }), 'double-spend');
      }
      await compare(`step ${step}`);
      continue;
    }
    const honest = await submitWithdraw(relayed ? relayer : outsider, built, oArgs());
    if (honest.o.ok && rng.int(3) === 0) {
      bump(res.adversarial, 'double spend (resubmit)');
      await submitWithdraw(relayed ? relayer : outsider, built, oArgs({ now: ts + 2n }), 'double-spend');
    }
  } else if (roll < 85) {
    // Ragequit: by the depositor (valid), by an outsider (NotDepositor), or of a spent note.
    const any = [...notes.entries()];
    const [id, n] = rng.pick(any);
    const byOwner = rng.int(4) !== 0;
    const caller = byOwner ? n.depositor ?? depositors[0] : outsider;
    const out = await prove({ kind: 'commitment', chainId: 31337, inputs: commitmentInput(n), artifacts: CART, expectedSignals: expectedRagequitPublic(n).map(String) });
    res.proofs.ragequit++;
    const proof = sdk.toCalldataProof(out.proof, out.publicSignals, 4);
    const o = oracle.ragequit(id, caller.address);
    const r = await attempt(caller, poolA, 'ragequit', [{ pA: proof.pA, pB: proof.pB, pC: proof.pC, pubSignals: proof.pubSignals }]);
    const tag = `ragequit:${o.ok ? 'ok' : o.reason}`;
    bump(res.ops, tag);
    if (o.ok !== r.ok || (!o.ok && r.error !== o.reason)) mismatch('ragequit outcome', { contract: r.ok ? 'ok' : r.error, oracle: o.ok ? 'ok' : o.reason, byOwner, spent: oracle.notes.get(id)?.spent });
    if (o.ok) {
      // Withdraw-after-ragequit must fail on the shared nullifier.
      bump(res.adversarial, 'withdraw after ragequit');
      if (n.value > 0n) {
        const b = await buildWithdraw({ noteId: id, withdrawnValue: 1n, recipient: recipients[0].address, relayerAddr: ZERO, fee: 0n, feeToAddr: ZERO, deadline: (await now()) + 3600n, version: oracle.size });
        await submitWithdraw(outsider, b, { noteId: id, withdrawnValue: 1n, recipient: recipients[0].address, relayer: null, sender: outsider.address, fee: 0n, feeTo: null, deadline: (await now()) + 3600n, now: await now(), rootVersion: oracle.size }, 'after-ragequit');
      }
    }
  } else {
    // Stale root: prove against a root, then push it out of the 64-entry history.
    const n = rng.pick(unspent);
    const version = oracle.size;
    const args = { noteId: n.id, withdrawnValue: 1n, recipient: recipients[1].address, relayerAddr: ZERO, fee: 0n, feeToAddr: ZERO, deadline: ts + 100000n, version };
    const built = await buildWithdraw(args);
    for (let k = 0; k < 64; k++) await doDeposit(depositors[k % 3], 1n + rng.below(1000n));
    bump(res.adversarial, 'stale root (64 inserts later)');
    await submitWithdraw(outsider, built, { noteId: n.id, withdrawnValue: 1n, recipient: recipients[1].address, relayer: null, sender: outsider.address, fee: 0n, feeTo: null, deadline: ts + 100000n, now: await now(), rootVersion: version }, 'stale-root');
  }
  await compare(`step ${step}`);
  if ((step + 1) % 10 === 0) console.log(`step ${step + 1}/${STEPS} proofs=${JSON.stringify(res.proofs)} mismatches=${res.mismatches.length} leaves=${tree.size}`);
}
await compare('final');
await terminateProver();
res.durationSec = Math.round((Date.now() - t0) / 1000);
res.finalTreeSize = tree.size;
res.unspentNotes = oracle.unspentNotes().length;
res.verdict = res.mismatches.length === 0 ? 'PASS' : 'FAIL';
mkdirSync(dirname(OUT), { recursive: true });
writeFileSync(OUT, JSON.stringify(res, (_, v) => (typeof v === 'bigint' ? v.toString() : v), 1) + '\n');
console.log(JSON.stringify({ verdict: res.verdict, checks: res.checks, proofs: res.proofs, ops: res.ops, adversarial: res.adversarial, mismatches: res.mismatches.length, durationSec: res.durationSec }));
cleanup();
process.exit(res.verdict === 'PASS' ? 0 : 1);
