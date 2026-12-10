import { createProverWorker, proveInWorker } from '@ghostpay/pool-prover';
import { createBrowserPoolWallet } from '@ghostpay/pool-sdk/browser';
// Test fixture only. The runner passes synthetic inputs; do not log witness or proof material.
window.qualifyProof = request => proveInWorker(request, { timeoutMs: 180_000 });

let cancellation;
window.startCancellationProof = request => {
  if (cancellation) throw new Error('Cancellation case already started');
  const controller = new AbortController();
  const state = { controller, outcome: 'pending', replies: 0, abortAt: null, settledMs: null };
  cancellation = state;
  const settle = outcome => {
    state.outcome = outcome;
    if (state.abortAt !== null) state.settledMs = performance.now() - state.abortAt;
  };
  void proveInWorker(request, {
    signal: controller.signal, timeoutMs: 180_000,
    workerFactory: () => {
      const worker = createProverWorker();
      // Observe raw replies without replacing the real client's message handlers.
      worker.addEventListener('message', () => { state.replies++; });
      return worker;
    }
  }).then(() => settle('resolved'), error => settle(error?.code === 'ABORTED' ? 'ABORTED' : 'unexpected-error'));
};
window.abortCancellationProof = () => {
  if (!cancellation || cancellation.outcome !== 'pending' || cancellation.replies !== 0 || cancellation.abortAt !== null) {
    throw new Error('Proof is not pending at cancellation');
  }
  cancellation.abortAt = performance.now();
  cancellation.controller.abort();
};
window.cancellationSnapshot = () => {
  if (!cancellation) throw new Error('Cancellation case not started');
  const { outcome, replies, settledMs } = cancellation;
  return { outcome, replies, settledMs };
};

import { createPoolSeed, deriveNoteSecrets, exportSeedEncrypted, importSeedEncrypted, openNotes, restoreNotes, sealNotes, toRecord, noteCommitment, buildRagequitInputs, buildWithdrawInputs, expectedWithdrawSignals, PoolTree } from '@ghostpay/pool-sdk';

// Synthetic local-only notes. Only encrypted archives and public signals leave the page.
const recoveryPool = '0x0000000000000000000000000000000000000042';
const recoveryPassphrase = 'synthetic recovered proof qualification only';
const recoveryChain = 31337;
function recoveryRequests(access, note) {
  if (note.chainId !== recoveryChain || note.pool !== recoveryPool || note.index !== 2 || note.value !== 55n || note.label !== 9n || note.leafIndex !== 1 || note.spent === true) throw new Error('Unexpected synthetic record');
  const commitment = buildRagequitInputs(note);
  const tree = new PoolTree();
  tree.insert(1n);
  tree.insert(noteCommitment(note));
  const inputs = buildWithdrawInputs({ note, tree, withdrawnValue: 21n, newNote: deriveNoteSecrets(access, recoveryChain, recoveryPool, 3), context: 7n });
  return { commitment: { inputs: commitment.inputs, expectedSignals: commitment.expectedSignals.map(String) },
    withdraw: { inputs, expectedSignals: expectedWithdrawSignals(inputs).map(String) } };
}
window.exportRecoveryProofArchive = async () => {
  const box = createPoolSeed();
  const access = fn => box.use(fn);
  try {
    const note = { chainId: recoveryChain, pool: recoveryPool, index: 2, value: 55n, label: 9n, leafIndex: 1, ...deriveNoteSecrets(access, recoveryChain, recoveryPool, 2) };
    const requests = recoveryRequests(access, note);
    const seed = await exportSeedEncrypted(access, recoveryPassphrase);
    const notes = await sealNotes(access, [toRecord(note)]);
    localStorage.setItem('proof-recovery-canary', 'source');
    return { seed, notes, expected: { commitment: requests.commitment.expectedSignals, withdraw: requests.withdraw.expectedSignals } };
  } finally { box.dispose(); }
};
window.proveRecoveredArchive = async ({ archive, artifacts }) => {
  if (localStorage.getItem('proof-recovery-canary') !== null || typeof globalThis.Buffer !== 'undefined') throw new Error('Recovery context is not fresh browser storage');
  const box = await importSeedEncrypted(archive.seed, recoveryPassphrase);
  const access = fn => box.use(fn);
  try {
    const records = await openNotes(access, archive.notes);
    if (records.length !== 1) throw new Error('Unexpected recovered record count');
    const [note] = restoreNotes(access, records);
    const requests = recoveryRequests(access, note);
    const results = {};
    // Preflight the complete statement before starting either proof Worker.
    for (const kind of ['commitment', 'withdraw']) {
      if (JSON.stringify(requests[kind].expectedSignals) !== JSON.stringify(archive.expected[kind])) throw new Error('Recovered public signals differ from source');
    }
    for (const kind of ['commitment', 'withdraw']) {
      const { inputs, expectedSignals } = requests[kind];
      results[kind] = await proveInWorker({ kind, chainId: recoveryChain, inputs, expectedSignals, artifacts: artifacts[kind] }, { timeoutMs: 180_000 });
    }
    return results;
  } finally { box.dispose(); }
};


// Test-only SDK lifecycle. The RPC is in-memory; no chain or wallet is contacted.
import { planDeposit, commitment, nullifierHash, SyncedPool, syncPool, recoverNotes, assertRootMatches, prepareWithdrawal, assertSignals, toCalldataProof, encodeWithdrawCall } from '@ghostpay/pool-sdk';
const sdkDepositor = '0x0000000000000000000000000000000000000011';
const sdkRecipient = '0x0000000000000000000000000000000000000022';
const sdkSubmitter = '0x0000000000000000000000000000000000000033';
const sdkZero = '0x0000000000000000000000000000000000000000';
const sdkTx = '0x' + 'ab'.repeat(32);
const sdkPassphrase = 'synthetic SDK event recovery qualification only';
function sdkCheck(condition, message) {
  if (!condition) throw new Error('SDK journey: ' + message);
}
async function sdkReject(action, code, message) {
  try { await action(); } catch (error) {
    sdkCheck(error?.code === code && (message === undefined || error.message.includes(message)), 'unexpected rejection');
    return;
  }
  throw new Error('SDK journey: expected rejection did not occur');
}
function sdkDepositEvents(pre) {
  return [
    { kind: 'deposit', blockNumber: 1n, logIndex: 0, txHash: sdkTx, depositor: sdkSubmitter, value: 100n, label: 10n, precommitment: 777n, commitment: commitment(100n, 10n, 777n) },
    { kind: 'deposit', blockNumber: 2n, logIndex: 0, txHash: sdkTx, depositor: sdkDepositor, value: 55n, label: 9n, precommitment: pre, commitment: commitment(55n, 9n, pre) }
  ];
}
function sdkRpc(events, head, knownRoot) {
  return {
    getChainId: async () => recoveryChain,
    getBlockNumber: async () => head,
    getPoolEvents: async ({ pool, fromBlock, toBlock }) => {
      sdkCheck(pool === recoveryPool && fromBlock === toBlock, 'unexpected synthetic RPC range or pool');
      return events.filter(event => event.blockNumber >= fromBlock && event.blockNumber <= toBlock);
    },
    isKnownRoot: async (pool, root) => pool === recoveryPool && root === knownRoot
  };
}
function sdkDepositRoot(events) {
  const tree = new PoolTree();
  for (const event of events) tree.insert(event.commitment);
  return tree.root();
}
function sdkWithdrawalArgs(access, synced, note, newIndex) {
  return { option: 'SP-EXIT', withSeed: access, synced, note, scope: 123n, withdrawnValue: 21n,
    recipient: sdkRecipient, submitter: { kind: 'self', submitter: sdkSubmitter },
    asp: { kind: 'none' }, deadline: 9999n, newIndex, crowdConfirmed: true };
}
function sdkOriginal(access, synced) {
  const recovered = recoverNotes(access, synced, 4);
  sdkCheck(recovered.notes.length === 1 && recovered.nextIndex === 1, 'initial recovery count/index');
  const [note] = recovered.notes;
  sdkCheck(note.index === 0 && note.value === 55n && note.label === 9n && note.leafIndex === 1 && note.spent === false, 'initial recovered note');
  return { note, nextIndex: recovered.nextIndex };
}
window.runSdkJourneyProof = async artifacts => {
  sdkCheck(typeof globalThis.Buffer === 'undefined', 'unexpected Node global');
  const { seed: box, planner } = await createBrowserPoolWallet({ wallet: sdkDepositor, chainId: recoveryChain, pool: recoveryPool, signal: new AbortController().signal });
  const access = fn => box.use(fn);
  try {
    const deposit = await planner.planDeposit(55n);
    sdkCheck(deposit.index === 0 && /^0x[0-9a-f]+$/i.test(deposit.data), 'deposit plan');
    const events = sdkDepositEvents(deposit.precommitment);
    const root = sdkDepositRoot(events);
    const rpc = sdkRpc(events, 2n, root);
    const empty = new SyncedPool(recoveryChain, recoveryPool, 1n);
    await sdkReject(() => syncPool(sdkRpc([events[0], events[0]], 1n, root), recoveryPool, 1n, { prior: empty, maxRange: 1n }), 'INVALID_INPUT', 'duplicate event position');
    sdkCheck(empty.events.length === 0 && empty.tree.size === 0 && empty.lastBlock === 0n, 'malformed sync mutated mirror');
    const synced = await syncPool(rpc, recoveryPool, 1n, { maxRange: 1n });
    sdkCheck(synced.events.length === 2 && synced.lastBlock === 2n && synced.tree.root() === root, 'deposit sync');
    const { note, nextIndex } = sdkOriginal(access, synced);
    const args = sdkWithdrawalArgs(access, synced, note, nextIndex);
    await sdkReject(() => assertRootMatches(sdkRpc(events, 2n, root + 1n), synced), 'ROOT_MISMATCH');
    await assertRootMatches(rpc, synced);
    const other = createPoolSeed();
    try {
      await sdkReject(() => prepareWithdrawal({ ...args, withSeed: fn => other.use(fn) }), 'INVALID_INPUT', 'note does not match recovery seed and index');
    } finally { other.dispose(); }
    const prepared = await planner.prepareWithdrawal(args, nextIndex);
    sdkCheck(prepared.changeNote.index === 1 && prepared.changeNote.value === 34n && prepared.changeNote.label === 9n, 'change plan');
    const expected = prepared.expectedSignals.map(String);
    sdkCheck(expected[0] === noteCommitment(prepared.changeNote).toString() && expected[1] === nullifierHash(note.nullifier).toString() && expected[2] === '21' && expected[3] === root.toString() && expected[8] === prepared.context.toString(), 'prepared public statement');
    const proof = await proveInWorker({ kind: 'withdraw', chainId: recoveryChain, inputs: prepared.inputs, expectedSignals: expected, artifacts }, { timeoutMs: 180_000 });
    const calldataProof = toCalldataProof(proof.proof, proof.publicSignals, 9);
    assertSignals(prepared.expectedSignals, calldataProof);
    sdkCheck(/^0x[0-9a-f]+$/i.test(encodeWithdrawCall(prepared.withdrawal, calldataProof)), 'withdrawal calldata');
    const seed = await exportSeedEncrypted(access, sdkPassphrase);
    localStorage.setItem('sdk-journey-canary', 'source');
    return { seed, precommitment: deposit.precommitment.toString(), root: root.toString(), expected, proof };
  } finally { box.dispose(); }
};
window.restoreSdkJourney = async ({ seed, precommitment, root, verifiedSignals }) => {
  sdkCheck(localStorage.getItem('sdk-journey-canary') === null && typeof globalThis.Buffer === 'undefined', 'restore context not fresh');
  const box = await importSeedEncrypted(seed, sdkPassphrase);
  const access = fn => box.use(fn);
  try {
    const deposit = planDeposit(access, recoveryChain, recoveryPool, 0, 55n);
    sdkCheck(deposit.precommitment.toString() === precommitment, 'restored deposit identity');
    const events = sdkDepositEvents(deposit.precommitment);
    const expectedRoot = sdkDepositRoot(events);
    sdkCheck(expectedRoot.toString() === root, 'restored deposit root');
    const synced = await syncPool(sdkRpc(events, 2n, expectedRoot), recoveryPool, 1n, { maxRange: 1n });
    const { note, nextIndex } = sdkOriginal(access, synced);
    const args = sdkWithdrawalArgs(access, synced, note, nextIndex);
    const prepared = prepareWithdrawal(args);
    sdkCheck(verifiedSignals.length === 9 && prepared.expectedSignals.every((signal, i) => signal.toString() === verifiedSignals[i]), 'restored withdrawal statement');
    // The runner calls this only after independent positive and changed-signal verification.
    const event = { kind: 'withdraw', blockNumber: 3n, logIndex: 0, txHash: sdkTx,
      recipient: sdkRecipient, value: BigInt(verifiedSignals[2]), relayerFee: 0n,
      spentNullifier: BigInt(verifiedSignals[1]), newCommitment: BigInt(verifiedSignals[0]),
      aspPublisher: sdkZero, aspRoot: 0n };
    const postTree = new PoolTree();
    for (const depositEvent of events) postTree.insert(depositEvent.commitment);
    postTree.insert(event.newCommitment);
    const rpc = sdkRpc([...events, event], 3n, postTree.root());
    await syncPool(rpc, recoveryPool, 1n, { prior: synced, maxRange: 1n });
    await assertRootMatches(rpc, synced);
    sdkCheck(synced.lastBlock === 3n && synced.events.length === 3, 'withdrawal sync');
    let staleSeedAccesses = 0;
    await sdkReject(() => prepareWithdrawal({ ...args, withSeed: fn => { staleSeedAccesses++; return access(fn); } }), 'NOTE_SPENT');
    sdkCheck(staleSeedAccesses === 0, 'stale note reached seed access');
    const recovered = recoverNotes(access, synced, 4);
    const original = recovered.notes.find(n => n.index === 0);
    const change = recovered.notes.find(n => n.index === 1);
    sdkCheck(recovered.notes.length === 2 && recovered.nextIndex === 2, 'final recovery count/index');
    sdkCheck(original?.spent === true && original.value === 55n && original.leafIndex === 1 && noteCommitment(original) === noteCommitment(note), 'spent original');
    sdkCheck(change?.spent === false && change.value === 34n && change.label === 9n && change.leafIndex === 2 && noteCommitment(change) === event.newCommitment, 'recovered change');
    return { originalSpent: true, changeValue: change.value.toString(), nextIndex: recovered.nextIndex, staleSeedAccesses };
  } finally { box.dispose(); }
};


// Disposable local-chain acceptance only. The browser owns both generated keys.
// The host receives public parameters, signed transaction bytes and an encrypted backup.
import { encodeFunctionData, erc20Abi, getAddress } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
const chainPassphrase = 'synthetic local chain acceptance only';
const chainRecipient = '0x0000000000000000000000000000000000000055';
let chainSession;
function chainMirror(pool, events, head, root) {
  const mirror = new SyncedPool(31337, pool, 0n);
  mirror.append(events, head);
  sdkCheck(mirror.tree.root() === root, 'local chain event root');
  return mirror;
}
function closeChainSession(s) {
  s.controller.abort();
  s.box?.dispose();
  if (chainSession === s) chainSession = undefined;
}
window.addEventListener('pagehide', () => { if (chainSession) closeChainSession(chainSession); });
async function chainSign(s, to, data, nonce, gasPrice) {
  s.controller.signal.throwIfAborted();
  sdkCheck(Number.isSafeInteger(nonce) && nonce >= 0 && typeof gasPrice === 'bigint' && gasPrice > 0n, 'local transaction parameters');
  const signed = await s.account.signTransaction({ type: 'legacy', chainId: 31337, to, data, nonce, gasPrice, gas: 3_000_000n, value: 0n });
  s.controller.signal.throwIfAborted();
  return signed;
}
window.startChainQualification = async ({ chainId, pool, token }) => {
  sdkCheck(!chainSession && chainId === 31337, 'local chain only');
  const account = privateKeyToAccount(generatePrivateKey());
  pool = getAddress(pool);
  token = getAddress(token);
  sdkCheck(pool !== token && pool !== account.address && token !== account.address, 'local fixture addresses');
  const s = { account, pool, token, controller: new AbortController(), stage: 'opening' };
  chainSession = s;
  try {
    const { seed, planner } = await createBrowserPoolWallet({ wallet: account.address, chainId, pool, signal: s.controller.signal });
    s.box = seed; s.planner = planner;
    s.controller.signal.throwIfAborted();
    s.stage = 'ready';
    return account.address;
  } catch (error) { closeChainSession(s); throw error; }
};
window.signChainDeposit = async ({ nonce, gasPrice }) => {
  const s = chainSession;
  sdkCheck(s?.stage === 'ready', 'deposit signing state');
  s.stage = 'deposit';
  try {
    const deposit = await s.planner.planDeposit(55n);
    const approve = encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [s.pool, 55n] });
    const approval = await chainSign(s, s.token, approve, nonce, gasPrice);
    const signed = await chainSign(s, s.pool, deposit.data, nonce + 1, gasPrice);
    s.controller.signal.throwIfAborted();
    s.stage = 'funded';
    return { approval, signed, precommitment: deposit.precommitment };
  } catch (error) { closeChainSession(s); throw error; }
};
window.signChainWithdrawal = async ({ events, head, root, scope, deadline, nonce, gasPrice, artifacts }) => {
  const s = chainSession;
  sdkCheck(s?.stage === 'funded', 'withdrawal signing state');
  s.stage = 'withdrawal';
  const access = fn => s.box.use(fn);
  try {
    const mirror = chainMirror(s.pool, events, head, root);
    const recovered = recoverNotes(access, mirror, 4);
    const [note] = recovered.notes;
    sdkCheck(recovered.notes.length === 1 && recovered.nextIndex === 1 && note.index === 0 &&
      note.value === 55n && note.spent === false && mirror.deposits.length === 1 &&
      mirror.deposits[0].depositor === s.account.address, 'local chain deposit recovery');
    const prepared = await s.planner.prepareWithdrawal({ option: 'SP-EXIT', synced: mirror, note,
      scope, withdrawnValue: 21n, recipient: chainRecipient, submitter: { kind: 'self', submitter: s.account.address },
      asp: { kind: 'none' }, deadline, crowdConfirmed: true }, recovered.nextIndex);
    const expected = prepared.expectedSignals.map(String);
    const proof = await proveInWorker({ kind: 'withdraw', chainId: 31337, inputs: prepared.inputs, expectedSignals: expected, artifacts }, { timeoutMs: 180_000, signal: s.controller.signal });
    const calldata = toCalldataProof(proof.proof, proof.publicSignals, 9);
    assertSignals(prepared.expectedSignals, calldata);
    const signed = await chainSign(s, s.pool, encodeWithdrawCall(prepared.withdrawal, calldata), nonce, gasPrice);
    const seed = await exportSeedEncrypted(access, chainPassphrase);
    s.controller.signal.throwIfAborted();
    localStorage.setItem('local-chain-recovery-canary', 'source');
    return { signed, seed, expected, proof };
  } finally { closeChainSession(s); }
};
window.restoreChainQualification = async ({ pool, events, head, root, seed }) => {
  sdkCheck(localStorage.getItem('local-chain-recovery-canary') === null && !chainSession && typeof globalThis.Buffer === 'undefined', 'local chain fresh restore context');
  const box = await importSeedEncrypted(seed, chainPassphrase);
  try {
    const mirror = chainMirror(pool, events, head, root);
    const recovered = recoverNotes(fn => box.use(fn), mirror, 4);
    const original = recovered.notes.find(n => n.index === 0);
    const change = recovered.notes.find(n => n.index === 1);
    sdkCheck(mirror.deposits.length === 1 && mirror.withdrawals.length === 1 && recovered.notes.length === 2 &&
      recovered.nextIndex === 2 && original?.spent === true && original.value === 55n &&
      change?.spent === false && change.value === 34n &&
      noteCommitment(change) === mirror.withdrawals[0].newCommitment, 'local chain fresh recovery');
    return { originalSpent: true, changeValue: change.value.toString(), nextIndex: recovered.nextIndex };
  } finally { box.dispose(); }
};
