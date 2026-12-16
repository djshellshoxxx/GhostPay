// @vitest-environment jsdom
import fc from 'fast-check';
import { beforeAll, describe, expect, it } from 'vitest';
import { openJournalBackup, sealJournal } from '../attemptJournalPortable';
import { MAX_BACKUP_FILE_BYTES, classifyOpenError, preflightBackupText } from './classify';

const PASSPHRASE = 'correct horse battery staple 7';
let sample = '';
const payload = JSON.stringify([[], []]);

beforeAll(async () => {
  sample = await sealJournal(PASSPHRASE, () => Promise.resolve(payload));
}, 60_000);

async function openCode(text: string, passphrase = PASSPHRASE): Promise<string> {
  const pre = preflightBackupText(text);
  if (!pre.ok) return pre.code;
  try { await openJournalBackup(pre.text, passphrase, 200_003); return 'opened'; } catch (e) { return classifyOpenError(e); }
}

describe('preflightBackupText', () => {
  it('accepts a real backup and normalises surrounding whitespace and a byte order mark', () => {
    expect(preflightBackupText(sample)).toEqual({ ok: true, text: sample });
    expect(preflightBackupText(`${String.fromCharCode(0xfeff)}  ${sample}\r\n`)).toEqual({ ok: true, text: sample });
  });

  it('rejects text that is not a journal backup at all', () => {
    for (const text of ['', 'hello', '{"v":1}', 'GhostPay.keystore.v1.abcdef', 'GhostPay.wallet-att', 42, null, undefined]) {
      expect(preflightBackupText(text)).toEqual({ ok: false, code: 'not-a-journal' });
    }
  });

  it('names a different version instead of calling the file corrupt', () => {
    expect(preflightBackupText(sample.replace('.v1.', '.v2.'))).toEqual({ ok: false, code: 'unsupported-version' });
    expect(preflightBackupText('GhostPay.wallet-attempts.v10.scrypt.aes.00')).toEqual({ ok: false, code: 'unsupported-version' });
  });

  it('detects truncated and non-hex bodies without a key derivation', () => {
    expect(preflightBackupText(sample.slice(0, -1))).toEqual({ ok: false, code: 'incomplete-or-damaged' });
    expect(preflightBackupText(sample.slice(0, sample.lastIndexOf('.') + 20))).toEqual({ ok: false, code: 'incomplete-or-damaged' });
    expect(preflightBackupText(sample.slice(0, sample.lastIndexOf('.') + 1))).toEqual({ ok: false, code: 'incomplete-or-damaged' });
    expect(preflightBackupText(`${sample.slice(0, -2)}zz`)).toEqual({ ok: false, code: 'incomplete-or-damaged' });
    expect(preflightBackupText(`${sample}0`)).toEqual({ ok: false, code: 'incomplete-or-damaged' });
  });

  it('refuses text larger than any backup this journal can produce', () => {
    expect(preflightBackupText(`${sample}${'0'.repeat(500_000)}`)).toEqual({ ok: false, code: 'too-large' });
  });

  it('never throws on arbitrary input', () => {
    fc.assert(fc.property(fc.oneof(fc.string(), fc.anything()), (value) => {
      const result = preflightBackupText(value);
      expect(typeof result.ok).toBe('boolean');
    }), { numRuns: 500 });
  });
});

describe('classifying what the real cipher reports', () => {
  it('opens the untouched backup', async () => {
    expect(await openCode(sample)).toBe('opened');
  }, 30_000);

  it('reports a wrong passphrase as wrong-passphrase-or-modified', async () => {
    expect(await openCode(sample, `${PASSPHRASE}x`)).toBe('wrong-passphrase-or-modified');
  }, 30_000);

  it('reports a flipped bit anywhere in the sealed body the same way (authentication failure)', async () => {
    const start = sample.lastIndexOf('.') + 1;
    for (const offset of [0, 33, 60, sample.length - start - 1]) {
      const index = start + offset;
      const flipped = `${sample.slice(0, index)}${sample[index] === '0' ? '1' : '0'}${sample.slice(index + 1)}`;
      expect(await openCode(flipped)).toBe('wrong-passphrase-or-modified');
    }
  }, 60_000);

  it('reports a tail cut on a byte boundary as an authentication failure, never as success', async () => {
    expect(await openCode(sample.slice(0, -2))).toBe('wrong-passphrase-or-modified');
  }, 30_000);

  it('reports an authentic payload that is not valid UTF-8 as invalid contents', () => {
    expect(classifyOpenError(new TypeError('The encoded data was not valid for encoding utf-8'))).toBe('invalid-contents');
  });

  it('reports the format error of a parameter variant within v1 as an unsupported version', () => {
    expect(classifyOpenError(new Error('Invalid journal backup'))).toBe('unsupported-version');
  });

  it('never leaks the error text and falls back to unknown', () => {
    expect(classifyOpenError(new Error('secret passphrase hunter2'))).toBe('unknown');
    expect(classifyOpenError(undefined)).toBe('unknown');
    expect(classifyOpenError({ name: 'OperationError' })).toBe('wrong-passphrase-or-modified');
  });

  it('sizes a chosen file so the largest backup the journal can produce is never turned away by size alone', () => {
    const prefix = 'GhostPay.wallet-attempts.v1.scrypt-131072-8-1.aes-256-gcm.';
    const largest = prefix + 'a'.repeat(2 * (200_003 + 44));
    expect(preflightBackupText(largest).ok).toBe(true);
    expect(largest.length).toBeLessThanOrEqual(MAX_BACKUP_FILE_BYTES);
    expect(MAX_BACKUP_FILE_BYTES).toBeLessThan(500_000);
  });
});
