// @vitest-environment jsdom
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { memoryIndexedDb } from '../test/memoryIndexedDb';
import { encodeGuards } from './attemptJournalGuards';
import { openJournalBackup, sealJournal } from './attemptJournalPortable';
import { readJournalCopies } from './attemptJournalStorage';
import {
  importAttemptJournal, MAX_ATTEMPT_JOURNAL_PLAINTEXT_BYTES, parseAttemptJournalBackup, readAttempts, withAttemptJournal,
  type WalletAttempt,
} from './duplicateAttemptJournal';

// Frozen recovery vectors for the v1 journal backup, built with node:crypto only by
// test-vectors/generate-attempt-journal.mjs. A failure here means saved backups may stop opening.
interface Vectors {
  readonly valid: readonly {
    id: string; passphrase: string; openWith?: string; saltHex: string; ivHex: string; plaintext: string; file: string;
    /** Records the plaintext stands for, where its second list is compact guards. */
    records?: readonly [readonly WalletAttempt[], readonly WalletAttempt[]];
  }[];
  readonly invalid: readonly { id: string; passphrase: string; file: string; error: 'auth' | 'format' | 'records' }[];
}
// jsdom rewrites `new URL(..., import.meta.url)`, so the files are found from the workspace directory.
const vectorPath = (name: string): string => resolve(process.cwd(), '../../test-vectors', name);
const V = JSON.parse(readFileSync(vectorPath('attempt-journal-v1.json'), 'utf8')) as Vectors;
const REFUSED = { translation: { key: 'error.duplicateAttemptJournal.theWalletAttemptJournalIsUnavailableOrInvalidNoNew' } };
/** An empty profile for the import path. */
function freshProfile(): void {
  localStorage.clear();
  sessionStorage.clear();
  vi.stubGlobal('indexedDB', memoryIndexedDb());
}
const open = (file: string, passphrase: string): Promise<string> => openJournalBackup(file, passphrase, MAX_ATTEMPT_JOURNAL_PLAINTEXT_BYTES);
// Each derivation is scrypt N=2^17 in JavaScript.
const TIMEOUT = 60_000;

describe('wallet-attempt journal vectors (test-vectors/attempt-journal-v1.json)', () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  it('has the expected catalogue and matches its generator', () => {
    expect(V.valid.map((v) => v.id)).toEqual(['attempts-001', 'attempts-002', 'attempts-003']);
    expect(V.invalid.map((v) => v.id)).toEqual([1, 2, 3, 4, 5, 6, 7].map((n) => `attempts-bad-00${n}`));
    const generator = vectorPath('generate-attempt-journal.mjs');
    expect(() => execFileSync(process.execPath, [generator, '--check'], { stdio: 'pipe' })).not.toThrow();
  }, TIMEOUT);

  it('attempts-002 is opened with a spelling that NFC alone does not reduce to the sealed key input', () => {
    const v = V.valid[1]!;
    expect(v.openWith!.normalize('NFC')).not.toBe(v.openWith!.normalize('NFKC'));
    expect(v.openWith!.normalize('NFKC')).toBe(v.passphrase.normalize('NFKC'));
  });

  for (const v of V.valid) {
    it(`${v.id} opens to the exact plaintext and both lists are accepted`, async () => {
      const plain = await open(v.file, v.openWith ?? v.passphrase);
      expect(plain).toBe(v.plaintext);
      expect(parseAttemptJournalBackup(plain)).toEqual(v.records ?? JSON.parse(v.plaintext));
    }, TIMEOUT);
  }

  it('attempts-003 covers every guard row shape and is the form the current encoder writes', () => {
    const v = V.valid[2]!;
    const [active, { guards }] = JSON.parse(v.plaintext) as [unknown[], { guards: unknown[][] }];
    expect(guards.map((row) => row.length)).toEqual([9, 5, 6, 7, 8]);
    expect(guards[3]!.slice(5)).toEqual([null, expect.any(String)]);
    expect(guards[4]!.slice(5)).toEqual([null, expect.any(String), 4]);
    expect(`[${JSON.stringify(active)},${encodeGuards(v.records![1])}]`).toBe(v.plaintext);
  });

  it('attempts-003 is restored by the import path with every record and the same guard row', async () => {
    const v = V.valid[2]!;
    freshProfile();
    await importAttemptJournal(v.file, v.passphrase);
    const restored = await withAttemptJournal(readAttempts);
    expect(restored).toHaveLength(v.records!.flat().length);
    expect(restored).toEqual(expect.arrayContaining(v.records!.flat()));
    expect((await readJournalCopies()).dismissed).toBe(JSON.stringify((JSON.parse(v.plaintext) as unknown[])[1]));
  }, TIMEOUT);

  it('the codec writes the frozen file for the same salt, IV and plaintext', async () => {
    const v = V.valid[0]!;
    const fixed = [v.saltHex, v.ivHex].map((hex) => Uint8Array.from(Buffer.from(hex, 'hex')));
    vi.spyOn(crypto, 'getRandomValues').mockImplementation(<T extends ArrayBufferView | null>(array: T): T => {
      (array as unknown as Uint8Array).set(fixed.shift()!);
      return array;
    });
    expect(await sealJournal(v.passphrase, () => Promise.resolve(v.plaintext))).toBe(v.file);
  }, TIMEOUT);

  for (const v of V.invalid.filter((x) => x.error === 'records')) {
    it(`${v.id} authenticates and is refused by the import path`, async () => {
      expect(() => parseAttemptJournalBackup('[[],{"version":2,"guards":[]}]')).not.toThrow();
      const plain = await open(v.file, v.passphrase);
      expect(() => parseAttemptJournalBackup(plain)).toThrowError(expect.objectContaining(REFUSED));
      freshProfile();
      await expect(importAttemptJournal(v.file, v.passphrase)).rejects.toMatchObject(REFUSED);
      expect((await readJournalCopies()).dismissed).toBeUndefined();
      expect(await withAttemptJournal(readAttempts)).toEqual([]);
    }, TIMEOUT);
  }

  for (const v of V.invalid.filter((x) => x.error !== 'records')) {
    it(`${v.id} is refused (${v.error})`, async () => {
      // 'auth' is the Web Crypto GCM failure; 'format' is refused before any derivation.
      const expected = v.error === 'auth' ? { name: 'OperationError' } : { name: 'Error', message: 'Invalid journal backup' };
      await expect(open(v.file, v.passphrase)).rejects.toMatchObject(expected);
    }, TIMEOUT);
  }
});
