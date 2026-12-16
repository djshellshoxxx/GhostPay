import { describe, expect, it } from 'vitest';
import { SOURCE_CATALOG, type MessageKey } from '../../i18n/catalog';
import { NEUTRAL_KEYS, SECURITY_KEYS } from '../../i18n/securityKeys';

/**
 * Which backup keys may use an unreviewed (machine-drafted) catalog and which must stay on reviewed/source text.
 * The exhaustive classification test in src/i18n only proves every key is classified once; this pins the choice, so
 * a loss, recovery, tamper, verification or consent disclosure cannot be quietly moved to the neutral list.
 */
const NEUTRAL = [
  'journalBackup.heading',
  'journalBackup.summary',
  'journalBackup.records',
  'journalBackup.status.exporting',
  'journalBackup.status.checking',
  'journalBackup.export.heading',
  'journalBackup.export.passphrase',
  'journalBackup.export.button',
  'journalBackup.export.busy',
  'journalBackup.export.download',
  'journalBackup.restore.heading',
  'journalBackup.restore.file',
  'journalBackup.restore.passphrase',
  'journalBackup.restore.check',
  'journalBackup.restore.button',
  'journalBackup.failure.passphrase',
  'journalBackup.failure.busy',
  'journalBackup.failure.unknown',
] as const satisfies readonly MessageKey[];

const backupKeys = (): MessageKey[] =>
  (Object.keys(SOURCE_CATALOG.messages) as MessageKey[]).filter((key) => key.startsWith('journalBackup.'));

describe('journalBackup message classification', () => {
  it('keeps plain labels and progress text neutral', () => {
    for (const key of NEUTRAL) {
      expect(NEUTRAL_KEYS.has(key), key).toBe(true);
      expect(SECURITY_KEYS.has(key), key).toBe(false);
    }
  });

  it('treats every other backup message as a reviewed-only disclosure', () => {
    const critical = backupKeys().filter((key) => !(NEUTRAL as readonly string[]).includes(key));
    expect(critical.length).toBeGreaterThan(30);
    for (const key of critical) {
      expect(SECURITY_KEYS.has(key), key).toBe(true);
      expect(NEUTRAL_KEYS.has(key), key).toBe(false);
    }
  });

  it('names the disclosures that must never use unreviewed text', () => {
    const required: readonly MessageKey[] = [
      'journalBackup.explain',
      'journalBackup.limits',
      'journalBackup.warn.keep',
      'journalBackup.error.unavailable',
      'journalBackup.error.unreadable',
      'journalBackup.status.none',
      'journalBackup.status.verified',
      'journalBackup.status.stale',
      'journalBackup.status.coverage',
      'journalBackup.export.hint',
      'journalBackup.restore.preview',
      'journalBackup.restore.doneNotCurrent',
      'journalBackup.failure.wrongPassphraseOrModified',
      'journalBackup.failure.mergeConflict',
      'journalBackup.ack.body',
      'journalBackup.ack.checkbox',
      'journalBackup.gate.backupRequired',
      'journalBackup.gate.failed',
    ];
    for (const key of required) expect(SECURITY_KEYS.has(key), key).toBe(true);
  });
});
