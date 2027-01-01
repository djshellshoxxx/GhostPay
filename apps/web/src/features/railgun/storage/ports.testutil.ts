import type { IntentJournalPort, JournalRecord } from '@ghostpay/settlement-provider';
import type { RestoreSessionPort, RestoreSessionRecord } from '@ghostpay/settlement-railgun';
import { type AppVault, createVault } from './index';
import { FakeIndexedDb, cheapPassphraseKdf, installLocalStorage } from './storage.testutil';

/**
 * Stand-ins for the reference classes of the merged packages (`InMemoryIntentJournal`, `InMemoryRestoreSessionStore`): same
 * constructor, but the records live in a new vault. The contract tests put them in place of the reference classes and
 * then run the packages' own suites unchanged.
 */
let prepared = false;
function newVault(): Promise<AppVault> {
  if (!prepared) { prepared = true; installLocalStorage(); cheapPassphraseKdf(); }
  new FakeIndexedDb().install(); // createVault picks up this database before its first await
  return createVault('correct horse battery');
}

export class VaultJournal implements IntentJournalPort {
  private readonly vault = newVault();
  public async get(digest: string): Promise<JournalRecord | undefined> { return (await this.vault).journal.get(digest); }
  public async putIfAbsent(r: JournalRecord): Promise<boolean> { return (await this.vault).journal.putIfAbsent(r); }
  public async compareAndSet(digest: string, version: number, next: JournalRecord): Promise<boolean> { return (await this.vault).journal.compareAndSet(digest, version, next); }
  public async list(): Promise<readonly JournalRecord[]> { return (await this.vault).journal.list(); }
}

export class VaultSessions implements RestoreSessionPort {
  private readonly vault = newVault();
  public async get(key: string): Promise<RestoreSessionRecord | undefined> { return (await this.vault).sessions.get(key); }
  public async putIfAbsent(r: RestoreSessionRecord): Promise<boolean> { return (await this.vault).sessions.putIfAbsent(r); }
  public async compareAndSet(key: string, version: number, next: RestoreSessionRecord): Promise<boolean> { return (await this.vault).sessions.compareAndSet(key, version, next); }
}
