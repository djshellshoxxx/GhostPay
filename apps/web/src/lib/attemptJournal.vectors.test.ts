import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { openJournalBackup, sealJournal } from './attemptJournalPortable';
import { MAX_ATTEMPT_JOURNAL_PLAINTEXT_BYTES, parseAttemptJournalBackup } from './duplicateAttemptJournal';

// Frozen recovery vectors for the v1 journal backup, built with node:crypto only by
// test-vectors/generate-attempt-journal.mjs. A failure here means saved backups may stop opening.
interface Vectors {
  readonly valid: readonly {
    id: string; passphrase: string; openWith?: string; saltHex: string; ivHex: string; plaintext: string; file: string;
  }[];
  readonly invalid: readonly { id: string; passphrase: string; file: string; error: 'auth' | 'format' }[];
}
const V = JSON.parse(readFileSync(new URL('../../../../test-vectors/attempt-journal-v1.json', import.meta.url), 'utf8')) as Vectors;
const open = (file: string, passphrase: string): Promise<string> => openJournalBackup(file, passphrase, MAX_ATTEMPT_JOURNAL_PLAINTEXT_BYTES);
// Each derivation is scrypt N=2^17 in JavaScript.
const TIMEOUT = 60_000;

describe('wallet-attempt journal vectors (test-vectors/attempt-journal-v1.json)', () => {
  afterEach(() => vi.restoreAllMocks());

  it('has the expected catalogue and matches its generator', () => {
    expect(V.valid.map((v) => v.id)).toEqual(['attempts-001', 'attempts-002']);
    expect(V.invalid.map((v) => v.id)).toEqual([1, 2, 3, 4, 5, 6].map((n) => `attempts-bad-00${n}`));
    const generator = fileURLToPath(new URL('../../../../test-vectors/generate-attempt-journal.mjs', import.meta.url));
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
      expect(parseAttemptJournalBackup(plain)).toEqual(JSON.parse(v.plaintext));
    }, TIMEOUT);
  }

  it('the codec writes the frozen file for the same salt, IV and plaintext', async () => {
    const v = V.valid[0]!;
    const fixed = [v.saltHex, v.ivHex].map((hex) => Uint8Array.from(Buffer.from(hex, 'hex')));
    vi.spyOn(crypto, 'getRandomValues').mockImplementation(<T extends ArrayBufferView | null>(array: T): T => {
      (array as unknown as Uint8Array).set(fixed.shift()!);
      return array;
    });
    expect(await sealJournal(v.passphrase, () => Promise.resolve(v.plaintext))).toBe(v.file);
  }, TIMEOUT);

  for (const v of V.invalid) {
    it(`${v.id} is refused (${v.error})`, async () => {
      // 'auth' is the Web Crypto GCM failure; 'format' is refused before any derivation.
      const expected = v.error === 'auth' ? { name: 'OperationError' } : { name: 'Error', message: 'Invalid journal backup' };
      await expect(open(v.file, v.passphrase)).rejects.toMatchObject(expected);
    }, TIMEOUT);
  }
});
