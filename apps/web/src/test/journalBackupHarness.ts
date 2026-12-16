import { memoryStorage } from './journalFixtures';
import type { AttemptStorage, WalletAttempt } from '../lib/duplicateAttemptJournal';
import { unionRecords } from '../lib/journalBackup/records';
import { createJournalBackupService, type BackupPorts, type JournalBackupService, type JournalHealth } from '../lib/journalBackup/service';

/** A readable fake cipher: `FAKE|<passphrase>|<json>`. The real cipher is exercised in the integration test. */
const sealFake = (passphrase: string, json: string): string => `GhostPay.wallet-attempts.v1.fake.${Buffer.from(`${passphrase}|${json}`).toString('hex')}`;

export interface Harness {
  readonly service: JournalBackupService;
  readonly ports: BackupPorts;
  live: WalletAttempt[];
  dismissed: WalletAttempt[];
  health: JournalHealth;
  clock: number;
  readonly local: ReturnType<typeof memoryStorage>;
  readonly session: ReturnType<typeof memoryStorage>;
  readonly calls: { seal: number; open: number; merge: number; readLive: number; readLiveLocked: number };
  /** The stores handed to the synchronous locked read, in order. */
  readonly lockedStores: AttemptStorage[];
  /** Called inside `seal`, after the snapshot is taken: lets a test change the journal mid-export. */
  onSeal?: () => void;
}

export function harness(options: { live?: WalletAttempt[]; local?: ReturnType<typeof memoryStorage>; session?: ReturnType<typeof memoryStorage> } = {}): Harness {
  const h: Harness = {
    live: options.live ?? [],
    dismissed: [],
    health: 'readable',
    clock: 1_800_000_000_000,
    local: options.local ?? memoryStorage(),
    session: options.session ?? memoryStorage(),
    calls: { seal: 0, open: 0, merge: 0, readLive: 0, readLiveLocked: 0 },
    lockedStores: [],
    service: undefined as unknown as JournalBackupService,
    ports: undefined as unknown as BackupPorts,
  };
  const ports: BackupPorts = {
    now: () => h.clock,
    health: () => Promise.resolve(h.health),
    readLive: () => {
      h.calls.readLive += 1;
      return h.health === 'readable' ? Promise.resolve(unionRecords(h.live, h.dismissed) ?? []) : Promise.reject(new Error('journal unreadable'));
    },
    readLiveLocked: (storage) => {
      h.calls.readLiveLocked += 1;
      h.lockedStores.push(storage);
      if (h.health !== 'readable') throw new Error('journal unreadable');
      return unionRecords(h.live, h.dismissed) ?? [];
    },
    passphraseProblem: (passphrase) => (passphrase.length < 8 ? { key: 'error.keystore.passphraseShort', values: { minimum: '8' } } : undefined),
    seal: (passphrase) => {
      h.calls.seal += 1;
      const text = sealFake(passphrase, JSON.stringify([h.live, h.dismissed]));
      h.onSeal?.();
      return Promise.resolve(text);
    },
    open: (text, passphrase) => {
      h.calls.open += 1;
      const hex = text.slice(text.lastIndexOf('.') + 1);
      const plain = Buffer.from(hex, 'hex').toString('utf8');
      if (!plain.startsWith(`${passphrase}|`)) return Promise.reject(Object.assign(new Error('x'), { name: 'OperationError' }));
      return Promise.resolve(plain.slice(passphrase.length + 1));
    },
    parse: (json) => {
      const parsed = JSON.parse(json) as [WalletAttempt[], WalletAttempt[]];
      return { active: parsed[0], dismissed: parsed[1] };
    },
    merge: (text, passphrase) => {
      h.calls.merge += 1;
      const plain = Buffer.from(text.slice(text.lastIndexOf('.') + 1), 'hex').toString('utf8');
      if (!plain.startsWith(`${passphrase}|`)) return Promise.reject(new Error('x'));
      const [active] = JSON.parse(plain.slice(passphrase.length + 1)) as [WalletAttempt[], WalletAttempt[]];
      const merged = unionRecords(h.live, active);
      if (merged === undefined || merged.length > 128) return Promise.reject(new Error('refused'));
      h.live = [...merged];
      return Promise.resolve();
    },
    markerStorage: () => h.local,
    ackStorage: () => h.session,
  };
  Object.assign(h, { ports, service: createJournalBackupService(ports) });
  return h;
}
