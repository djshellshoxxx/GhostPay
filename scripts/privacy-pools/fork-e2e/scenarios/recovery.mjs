// Getting notes back: from the latest encrypted backup, and from a backup that holds only the root seed, without logs.
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { MemoryVaultStorage } from '@ghostpay/external-pools';
import { decodeNoteData, entrypointAbi, restoreBackup } from '@ghostpay/external-pools-privacypools';
import { decodeFunctionData } from 'viem';

import { CHAIN_ID } from '../context.mjs';
import { relayedExit } from './exits.mjs';
import { flipped } from './preflight.mjs';
import { assert, depositor, eth, freshAddress, noteOf, refused, requestFor } from './support.mjs';

const EXPECTED = {
  A: 'exited',
  B: 'exited',
  C: 'ragequit',
  D: 'exited',
  E: 'exited',
  F: 'ragequit',
  G: 'confirmed',
  H: 'ragequit',
};

async function restoreInto(h, file) {
  const storage = new MemoryVaultStorage();
  (await restoreBackup(storage, file, h.seller.passphrase)).lock();
  return storage;
}

export async function backupRestoreExit(h) {
  await h.recorder.step(
    'encrypted backup restores into an empty store only, and the restored note E exits (D5)',
    async () => {
      const file = join(mkdtempSync(join(tmpdir(), 'pp-fork-restore-')), 'backup.json');
      writeFileSync(file, await h.seller.session.exportBackup(h.seller.passphrase), { mode: 0o600 });
      const saved = readFileSync(file, 'utf8');
      await h.seller.session.verifyBackup(saved, h.seller.passphrase);

      const storage = new MemoryVaultStorage();
      const wrong = await refused(restoreBackup(storage, saved, 'not the passphrase'), {
        code: 'VAULT_BAD_PASSPHRASE',
      });
      const tampered = await refused(restoreBackup(storage, flipped(saved), h.seller.passphrase), {
        code: 'VAULT_CORRUPT',
      });
      assert.deepEqual(await storage.keys(), []);
      (await restoreBackup(storage, saved, h.seller.passphrase)).lock();
      const occupied = await refused(restoreBackup(storage, saved, h.seller.passphrase), {
        code: 'VAULT_CORRUPT',
      });

      const copy = await h.open(storage, h.seller.passphrase);
      const states = async (wallet) =>
        (await wallet.session.notes()).map((n) => `${n.note.noteId}:${n.note.state}`).sort();
      assert.deepEqual(await states(copy), await states(h.seller));
      assert.equal(await copy.session.backupVerified(), true);
      const exit = await relayedExit(h, copy, 'E');

      // The original vault hears of it from the chain and cannot spend it again.
      const report = await h.seller.session.reconcile();
      assert.deepEqual(report.updated, [{ noteId: h.notes.E.noteId, state: 'exited' }]);
      const again = await refused(
        h.seller.session.quoteExit(h.notes.E.noteId, { destination: freshAddress() }),
        { code: 'NOTE_STATE' },
      );
      return {
        wrongPassphrase: wrong.code,
        tampered: tampered.code,
        nonEmptyStore: occupied.code,
        restoredNotes: (await copy.session.notes()).length,
        exit,
        originalVault: again.code,
      };
    },
  );
}

/** A chain reader on which any log or receipt read fails. */
function withoutLogs(chain) {
  const reads = { count: 0 };
  const deny = () => {
    reads.count += 1;
    return Promise.reject(new Error('harness: no logs or receipts in this recovery'));
  };
  return { reads, reader: { ...chain, getLogs: deny, getTransactionLogs: deny } };
}

export async function logFreeRecovery(h) {
  await h.recorder.step(
    'log-free recovery from a backup holding only the seed: all eight notes, correct states',
    async () => {
      const storage = await restoreInto(h, h.seedOnlyBackup);
      const { reads, reader } = withoutLogs(h.deps.chain);
      const wallet = await h.open(storage, h.seller.passphrase, { chainReader: reader });
      assert.deepEqual(await wallet.session.notes(), []);
      const summary = await wallet.session.recover(CHAIN_ID);
      assert.deepEqual(
        { complete: summary.complete, unverified: summary.unverified, failures: summary.failures },
        { complete: true, unverified: 0, failures: [] },
      );
      assert.equal(summary.notes.length, Object.keys(EXPECTED).length);

      const found = new Map(
        (await wallet.session.notes()).map((n) => [decodeNoteData(n.note.adapterData).commitment, n.note]),
      );
      const recovered = {};
      for (const [key, state] of Object.entries(EXPECTED)) {
        const original = h.notes[key];
        const note = found.get(original.commitment);
        assert.ok(note, `note ${key} was recovered`);
        const data = decodeNoteData(note.adapterData);
        assert.equal(note.state, state, key);
        // Compared as a boolean so that a failure never prints a note's secrets.
        const sameSecrets = data.nullifier === original.nullifier && data.secret === original.secret;
        assert.ok(sameSecrets, `note ${key} was recovered with other secrets`);
        assert.equal(note.depositor, original.account.address);
        recovered[key] = state;
        original.recoveredId = note.noteId;
      }
      assert.equal(reads.count, 0);

      // What was recovered is spendable.
      h.notes.G.noteId = h.notes.G.recoveredId;
      const exit = await relayedExit(h, wallet, 'G');
      assert.equal((await noteOf(wallet, h.notes.G.noteId)).note.state, 'exited');

      // And the next deposit does not reuse an index.
      const account = await depositor(h, 'ETH', eth('0.004'));
      const plan = await wallet.session.prepareDeposit(requestFor('ETH', eth('0.004'), account));
      const [precommitment] = decodeFunctionData({ abi: entrypointAbi, data: plan.txs[0].data }).args;
      const used = await h.chain.pub.readContract({
        address: h.entry.contracts.entrypoint,
        abi: entrypointAbi,
        functionName: 'usedPrecommitments',
        args: [precommitment],
      });
      assert.equal(used, false);
      assert.ok(Object.values(h.notes).every((n) => n.precommitment !== precommitment));
      return {
        recovered,
        logOrReceiptReads: reads.count,
        recoveredNoteExited: exit,
        nextDepositUnused: true,
      };
    },
  );
}
