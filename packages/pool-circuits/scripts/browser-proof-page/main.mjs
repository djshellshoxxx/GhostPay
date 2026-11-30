import { createProverWorker, proveInWorker } from '@ghostpay/pool-prover';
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
