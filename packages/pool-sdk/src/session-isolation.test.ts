import { SecretBox, SecretBoxError } from '@ghostpay/secret-box';
import type { Hex } from 'viem';
import { describe, expect, it } from 'vitest';
import { PoolSdkError } from './errors.js';
import { prepareWithdrawal } from './flows.js';
import { commitment, deriveNoteSecrets, nullifierHash, precommitment, type Note, type WithSeed } from './notes.js';
import { recoverNotes } from './recover.js';
import { exportSeedEncrypted, importSeedEncrypted, openNotes, sealNotes, toRecord } from './store.js';
import { A1, A2, A3, POOL, dep, foreignDeposit, synced, wd } from './fixtures.testutil.js';

const TX: Hex = `0x${'ab'.repeat(32)}`;

describe('ZK11 recovery, backup, and session isolation', () => {
  it('fails closed on every SDK seed operation after SecretBox disposal', async () => {
    const box = SecretBox.random(32, { label: 'pool-session-dispose' });
    const withBox: WithSeed = (fn) => box.use(fn);
    const derived = deriveNoteSecrets(withBox, 31337, POOL, 0);
    const note: Note = { chainId: 31337, pool: POOL, index: 0, value: 1000n, label: 77n, ...derived };
    const evts = [foreignDeposit(1, 1n), dep(withBox, 0, 1000n, 77n, 2n, 0, A1)];
    const mirror = synced(evts, 2n);
    const sealed = await sealNotes(withBox, [toRecord(note)]);

    box.dispose();
    expect(box.disposed).toBe(true);

    expect(() => deriveNoteSecrets(withBox, 31337, POOL, 0)).toThrow(SecretBoxError);
    await expect(sealNotes(withBox, [toRecord(note)])).rejects.toThrow(/disposed/);
    await expect(openNotes(withBox, sealed)).rejects.toMatchObject({ code: 'STORE_CORRUPT' });
    await expect(exportSeedEncrypted(withBox, 'strong-passphrase', { logN: 10 })).rejects.toThrow(/disposed/);
    expect(() => recoverNotes(withBox, mirror)).toThrow(/disposed/);
    expect(() =>
      prepareWithdrawal({
        option: 'SP-EXIT',
        withSeed: withBox,
        synced: mirror,
        note,
        scope: 123n,
        withdrawnValue: 400n,
        recipient: '0x00000000000000000000000000000000000000d1',
        submitter: { kind: 'self', submitter: A3 },
        asp: { kind: 'none' },
        deadline: 9999n,
        newIndex: 1,
        crowdConfirmed: true,
      }),
    ).toThrow(/disposed/);
  });

  it('isolates note stores, derived secrets, and chain recovery across distinct sessions', async () => {
    const seedA = new Uint8Array(32).fill(0x11);
    const seedB = new Uint8Array(32).fill(0x22);
    const boxA = SecretBox.copyOf(seedA, { label: 'session-a' });
    const boxB = SecretBox.copyOf(seedB, { label: 'session-b' });
    const withA: WithSeed = (fn) => boxA.use(fn);
    const withB: WithSeed = (fn) => boxB.use(fn);
    try {
      const a0 = deriveNoteSecrets(withA, 31337, POOL, 0);
      const b0 = deriveNoteSecrets(withB, 31337, POOL, 0);
      expect(a0.nullifier).not.toBe(b0.nullifier);
      expect(a0.secret).not.toBe(b0.secret);

      const noteA: Note = { chainId: 31337, pool: POOL, index: 0, value: 1000n, label: 11n, ...a0 };
      const sealedA = await sealNotes(withA, [toRecord(noteA)]);
      await expect(openNotes(withB, sealedA)).rejects.toMatchObject({ code: 'STORE_CORRUPT' });

      const depositA = dep(withA, 0, 1000n, 11n, 1n, 0, A1);
      const depositB = dep(withB, 0, 500n, 22n, 1n, 1, A2);
      const mirror = synced([depositA, depositB], 1n);

      const recA = recoverNotes(withA, mirror, 10);
      const recB = recoverNotes(withB, mirror, 10);
      expect(recA.notes).toHaveLength(1);
      expect(recA.notes[0]?.value).toBe(1000n);
      expect(recB.notes).toHaveLength(1);
      expect(recB.notes[0]?.value).toBe(500n);
    } finally {
      boxA.dispose();
      boxB.dispose();
    }
  });

  it('rejects tampered backups and faithfully recovers full deposit/partial-change/ragequit lineage', async () => {
    const original = SecretBox.random(32, { label: 'backup-orig' });
    const withOrig: WithSeed = (fn) => original.use(fn);
    let restored: SecretBox | undefined;
    try {
      const s0 = deriveNoteSecrets(withOrig, 31337, POOL, 0);
      const s1 = deriveNoteSecrets(withOrig, 31337, POOL, 1);
      const s2 = deriveNoteSecrets(withOrig, 31337, POOL, 2);
      const s3 = deriveNoteSecrets(withOrig, 31337, POOL, 3);

      const n0: Note = { chainId: 31337, pool: POOL, index: 0, value: 1000n, label: 51n, ...s0 };
      const n1: Note = { chainId: 31337, pool: POOL, index: 1, value: 800n, label: 52n, ...s1 };
      const change0 = commitment(600n, 51n, precommitment(s2));
      const evts = [
        dep(withOrig, 0, 1000n, 51n, 1n, 0, A1),
        dep(withOrig, 1, 800n, 52n, 1n, 1, A1),
        wd(nullifierHash(n0.nullifier), 400n, change0, 2n, 0),
        wd(nullifierHash(n1.nullifier), 800n, commitment(0n, 52n, precommitment(s3)), 3n, 0),
        { kind: 'ragequit' as const, blockNumber: 4n, logIndex: 0, txHash: TX, depositor: A1, commitment: change0, label: 51n, value: 600n },
      ];
      const mirror = synced(evts, 4n);
      const preBackup = recoverNotes(withOrig, mirror, 10);

      const backup = await exportSeedEncrypted(withOrig, 'recover-passphrase-1', { logN: 10 });
      await expect(importSeedEncrypted(backup, 'wrong-passphrase-1')).rejects.toThrow(PoolSdkError);
      const env = JSON.parse(backup) as { v: number; logN: number; salt: string; iv: string; ct: string };
      await expect(importSeedEncrypted(JSON.stringify({ ...env, iv: 'AAAA'.repeat(4) }), 'recover-passphrase-1')).rejects.toMatchObject({ code: 'STORE_CORRUPT' });
      await expect(importSeedEncrypted(JSON.stringify({ ...env, salt: 'AAAA'.repeat(4) }), 'recover-passphrase-1')).rejects.toMatchObject({ code: 'STORE_CORRUPT' });

      restored = await importSeedEncrypted(backup, 'recover-passphrase-1');
      const postBackup = recoverNotes((fn) => restored!.use(fn), mirror, 10);
      expect(postBackup.nextIndex).toBe(preBackup.nextIndex);
      expect(postBackup.notes).toEqual(preBackup.notes);
      expect(postBackup.nextIndex).toBe(4);
      expect(postBackup.notes.map((n) => [n.index, n.value, n.spent])).toEqual([
        [0, 1000n, true],
        [1, 800n, true],
        [2, 600n, true],
      ]);
    } finally {
      original.dispose();
      restored?.dispose();
    }
  });

  it('F-05: marks duplicate-precommitment sibling deposits spent after one sibling is ragequit', () => {
    const s0 = deriveNoteSecrets(withOrigSeed, 31337, POOL, 0);
    const d1 = dep(withOrigSeed, 0, 500n, 71n, 1n, 0, A1);
    const d2 = dep(withOrigSeed, 0, 500n, 72n, 1n, 1, A1);
    const mirror = synced(
      [
        d1,
        d2,
        { kind: 'ragequit', blockNumber: 2n, logIndex: 0, txHash: TX, depositor: A1, commitment: commitment(500n, 71n, precommitment(s0)), label: 71n, value: 500n },
      ],
      2n,
    );
    const rec = recoverNotes(withOrigSeed, mirror, 10);
    expect(rec.notes.map((n) => n.spent)).toEqual([true, true]);
    const sibling: Note = { chainId: 31337, pool: POOL, index: 0, value: 500n, label: 72n, ...s0 };
    expect(() =>
      prepareWithdrawal({
        option: 'SP-EXIT',
        withSeed: withOrigSeed,
        synced: mirror,
        note: sibling,
        scope: 123n,
        withdrawnValue: 500n,
        recipient: '0x00000000000000000000000000000000000000d1',
        submitter: { kind: 'self', submitter: A1 },
        asp: { kind: 'none' },
        deadline: 9999n,
        newIndex: 1,
        crowdConfirmed: true,
      }),
    ).toThrow(/ragequit/);
  });
});

function withOrigSeed<T>(fn: (seed: Uint8Array) => T): T {
  return fn(new Uint8Array(32).fill(0x5a));
}
