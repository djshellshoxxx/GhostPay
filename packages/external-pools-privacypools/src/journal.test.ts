/** D8: every attempt is in the encrypted vault before anything is sent. */
import { D1, MemoryVaultStorage, S1, Vault, computeNoteId } from '@ghostpay/external-pools';
import { utf8ToBytes } from '@noble/hashes/utils.js';
import type { Hex } from 'viem';
import { describe, expect, it } from 'vitest';
import {
  beginAttempt, depositId, depositIds, markSending, openAttempts, readAttempts, recordTxHash, settleAttempts, settleUnsent, type DepositIntent,
} from './journal.js';

const KDF = { N: 1 << 14, r: 8, p: 1 };
const PASS = 'correct horse battery';
const HASH: Hex = `0x${'ab'.repeat(32)}`;
const NOTE = `0x${'cd'.repeat(32)}`;
const intent: DepositIntent = { chainId: 31337, asset: 'native', depositor: S1, scope: 111n, index: 2, precommitment: 99n, amount: 1_000_000n };
const fresh = async (): Promise<{ storage: MemoryVaultStorage; vault: Vault }> => {
  const storage = new MemoryVaultStorage();
  return { storage, vault: await Vault.create(storage, PASS, KDF) };
};
const raw = async (storage: MemoryVaultStorage): Promise<string> => (await Promise.all((await storage.keys()).map((k) => storage.get(k)))).join('\n');

describe('attempt journal', () => {
  it('starts empty', async () => {
    const { vault } = await fresh();
    expect(await readAttempts(vault, NOTE)).toEqual({ attempts: [] });
    expect(await openAttempts(vault, NOTE)).toEqual([]);
    expect(await depositIds(vault)).toEqual([]);
  });

  it('keeps an open attempt across a reopen, encrypted', async () => {
    const { storage, vault } = await fresh();
    await beginAttempt(vault, NOTE, 'exit', 1_700_000_123);
    await recordTxHash(vault, NOTE, HASH);
    const again = await Vault.open(storage, PASS);
    expect(await openAttempts(again, NOTE)).toEqual([{ kind: 'exit', status: 'open', startedAt: 1_699_999_200, txHash: HASH }]);
    const text = await raw(storage);
    for (const secret of ['exit', 'open', HASH.slice(2), 'ppv1-attempt']) expect(text).not.toContain(secret);
    expect(D1.length).toBe(42);
  });

  it('lists a deposit attempt with what is needed to find it again', async () => {
    const { vault } = await fresh();
    const id = depositId(31337, intent.precommitment);
    await beginAttempt(vault, id, 'deposit', 7200, intent);
    expect(await depositIds(vault)).toEqual([id]);
    expect((await readAttempts(vault, id)).deposit).toEqual(intent);
    await beginAttempt(vault, NOTE, 'ragequit', 7200);
    expect(await depositIds(vault)).toEqual([id]);
    // a second attempt for the same deposit does not list it twice
    await settleAttempts(vault, id, 'failed');
    await beginAttempt(vault, id, 'deposit', 7200, intent);
    expect(await depositIds(vault)).toEqual([id]);
  });

  it('derives a stable deposit id from the precommitment', () => {
    expect(depositId(31337, 99n)).toBe(computeNoteId('privacy-pools', 31337, `0x${'0'.repeat(62)}63`, 0));
  });

  it('settles only open attempts, and only of the kind asked for', async () => {
    const { vault } = await fresh();
    await beginAttempt(vault, NOTE, 'exit', 0);
    await beginAttempt(vault, NOTE, 'ragequit', 0);
    await settleAttempts(vault, NOTE, 'failed', 'ragequit');
    expect((await openAttempts(vault, NOTE)).map((a) => a.kind)).toEqual(['exit']);
    await settleAttempts(vault, NOTE, 'done');
    expect((await readAttempts(vault, NOTE)).attempts.map((a) => a.status)).toEqual(['done', 'failed']);
    // nothing open: neither settling nor a hash changes the history
    await settleAttempts(vault, NOTE, 'abandoned');
    await recordTxHash(vault, NOTE, HASH);
    expect((await readAttempts(vault, NOTE)).attempts).toEqual([
      { kind: 'exit', status: 'done', startedAt: 0 },
      { kind: 'ragequit', status: 'failed', startedAt: 0 },
    ]);
  });

  it('marks an unsent attempt as leaving once, after which it is not settled as never sent', async () => {
    const { vault } = await fresh();
    await beginAttempt(vault, NOTE, 'exit', 0, undefined, true);
    expect(await openAttempts(vault, NOTE)).toEqual([{ kind: 'exit', status: 'open', startedAt: 0, unsent: true }]);
    await markSending(vault, NOTE);
    await settleUnsent(vault, NOTE);
    expect(await openAttempts(vault, NOTE)).toStrictEqual([{ kind: 'exit', status: 'open', startedAt: 0 }]);
    await expect(markSending(vault, NOTE)).rejects.toMatchObject({ code: 'NOTE_STATE' });
  });

  it('closes only the attempts that never left, and then refuses to send them', async () => {
    const { vault } = await fresh();
    await beginAttempt(vault, NOTE, 'exit', 0, undefined, true);
    await beginAttempt(vault, NOTE, 'ragequit', 0);
    await settleUnsent(vault, NOTE);
    expect((await readAttempts(vault, NOTE)).attempts.map((a) => [a.kind, a.status])).toEqual([['exit', 'failed'], ['ragequit', 'open']]);
    await expect(markSending(vault, NOTE)).rejects.toMatchObject({ code: 'NOTE_STATE' });
  });

  it('drops the record of an attempt that sent nothing before one that may have been broadcast', async () => {
    const { vault } = await fresh();
    const id = depositId(31337, intent.precommitment);
    await beginAttempt(vault, id, 'deposit', 0, intent);
    await recordTxHash(vault, id, HASH);
    await settleAttempts(vault, id, 'abandoned');
    for (let i = 0; i < 12; i++) {
      await beginAttempt(vault, id, 'deposit', 0, intent);
      await settleAttempts(vault, id, 'failed');
    }
    const { attempts } = await readAttempts(vault, id);
    expect(attempts).toHaveLength(8);
    expect(attempts[0]).toMatchObject({ status: 'abandoned', txHash: HASH });
  });

  it('keeps a short history but never drops an open attempt', async () => {
    const { vault } = await fresh();
    await beginAttempt(vault, NOTE, 'exit', 0);
    for (let i = 0; i < 12; i++) {
      await beginAttempt(vault, NOTE, 'ragequit', 0);
      await settleAttempts(vault, NOTE, 'failed', 'ragequit');
    }
    const { attempts } = await readAttempts(vault, NOTE);
    expect(attempts).toHaveLength(8);
    expect(attempts.filter((a) => a.status === 'open').map((a) => a.kind)).toEqual(['exit']);
  });

  it('ignores a malformed transaction hash rather than storing it', async () => {
    const { vault } = await fresh();
    await beginAttempt(vault, NOTE, 'exit', 0);
    await recordTxHash(vault, NOTE, '0x12');
    await recordTxHash(vault, NOTE, undefined);
    expect((await openAttempts(vault, NOTE))[0]).not.toHaveProperty('txHash');
  });

  it('rejects, so that nothing is sent, when the write fails', async () => {
    const { storage, vault } = await fresh();
    storage.set = () => Promise.reject(new Error('quota exceeded'));
    await expect(beginAttempt(vault, NOTE, 'exit', 0)).rejects.toThrow('quota exceeded');
  });

  it('writes the deposit record before listing it', async () => {
    const { storage, vault } = await fresh();
    const set = storage.set.bind(storage);
    let writes = 0;
    storage.set = (k, v) => (++writes === 2 ? Promise.reject(new Error('crash')) : set(k, v));
    const id = depositId(31337, 1n);
    await expect(beginAttempt(vault, id, 'deposit', 0, intent)).rejects.toThrow('crash');
    expect(await depositIds(vault)).toEqual([]);
    expect((await openAttempts(vault, id)).map((a) => a.kind)).toEqual(['deposit']);
  });

  it.each([
    ['not JSON', 'nonsense'],
    ['another version', '{"v":2,"attempts":[]}'],
    ['no list', '{"v":1}'],
    ['a bad kind', '{"v":1,"attempts":[{"kind":"other","status":"open","startedAt":0}]}'],
    ['a bad status', '{"v":1,"attempts":[{"kind":"exit","status":"sent","startedAt":0}]}'],
    ['a bad time', '{"v":1,"attempts":[{"kind":"exit","status":"open","startedAt":-1}]}'],
    ['a bad unsent mark', '{"v":1,"attempts":[{"kind":"exit","status":"open","startedAt":0,"unsent":false}]}'],
    ['a bad hash', '{"v":1,"attempts":[{"kind":"exit","status":"open","startedAt":0,"txHash":"0x1"}]}'],
    ['a bad deposit', '{"v":1,"attempts":[],"deposit":{"chainId":1}}'],
    ['a bad asset', '{"v":1,"attempts":[],"deposit":{"chainId":31337,"asset":"x","depositor":"0x1111111111111111111111111111111111111111","scope":"1","index":0,"precommitment":"1","amount":"1"}}'],
  ])('refuses a stored record with %s', async (_n, text) => {
    const { vault } = await fresh();
    await vault.putCache(`ppv1-attempt:${NOTE}`, utf8ToBytes(text));
    await expect(readAttempts(vault, NOTE)).rejects.toMatchObject({ code: 'VAULT_CORRUPT' });
  });

  it('refuses a damaged deposit list', async () => {
    const { vault } = await fresh();
    await vault.putCache('ppv1-deposits', utf8ToBytes('{"v":1,"ids":[1]}'));
    await expect(depositIds(vault)).rejects.toMatchObject({ code: 'VAULT_CORRUPT' });
  });

  it('keeps two concurrent deposit records listed', async () => {
    const { vault } = await fresh();
    await Promise.all([beginAttempt(vault, depositId(31337, 1n), 'deposit', 0, intent), beginAttempt(vault, depositId(31337, 2n), 'deposit', 0, intent)]);
    expect(await depositIds(vault)).toHaveLength(2);
  });
});
