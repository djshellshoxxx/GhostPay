import type { AttemptStorage, WalletAttempt } from '../duplicateAttemptJournal';
import { UserFacingError, type MessageDescriptor } from '../errors';
import { classifyOpenError, preflightBackupText } from './classify';
import { INITIAL_STATE, reduce, safeguardOf, type BackupEvent, type BackupState } from './machine';
import { readAck, readMarker, writeAck, writeMarker, type StorageGetter, type WriteResult } from './marker';
import { DEFAULT_POLICY, acknowledgementState, evaluateSafeguards, type AckState, type AttemptKind, type SafeguardDecision, type SafeguardPolicy } from './policy';
import { compareToLive, fingerprint, fingerprintSync, inventory, previewMerge, unionRecords, type JournalInventory, type LiveComparison, type MergePreview } from './records';
import type { FailureCode, VerifiedInfo } from './types';

export type JournalHealth = 'readable' | 'unreadable' | 'unavailable';

/** Everything the service needs from the browser and from the journal, injectable for tests. */
export interface BackupPorts {
  readonly now: () => number;
  /** Passive, lock-free status of the journal copies. Must not take the journal lock or write. */
  readonly health: () => Promise<JournalHealth>;
  /** Authoritative read under the journal lock (everything the journal knows). Rejects when the journal cannot be read. */
  readonly readLive: () => Promise<readonly WalletAttempt[]>;
  /** Same without the lock, for callers that already hold it. Defaults to `readLive`. */
  readonly readLivePassive?: () => Promise<readonly WalletAttempt[]>;
  /**
   * Synchronous read of everything the journal knows through the store the caller holds the journal lock with. Throws
   * when the journal cannot be read. Used only by the locked payment re-check, where nothing may be awaited.
   */
  readonly readLiveLocked: (storage: AttemptStorage) => readonly WalletAttempt[];
  readonly passphraseProblem: (passphrase: string) => MessageDescriptor | undefined;
  /** The journal's own encrypted export. */
  readonly seal: (passphrase: string) => Promise<string>;
  /** Decrypt only; never writes. */
  readonly open: (text: string, passphrase: string) => Promise<string>;
  /** Validate decrypted text with the journal's own record validators; throws on anything invalid. */
  readonly parse: (json: string) => { readonly active: readonly WalletAttempt[]; readonly dismissed: readonly WalletAttempt[] };
  /** The journal's own atomic, idempotent import. */
  readonly merge: (text: string, passphrase: string) => Promise<void>;
  readonly markerStorage: StorageGetter;
  readonly ackStorage: StorageGetter;
}

export type MarkerStatus = 'unknown' | 'absent' | 'present' | 'corrupt' | 'unavailable';

export interface ServiceSnapshot {
  readonly backup: BackupState;
  readonly health: JournalHealth | 'unknown';
  readonly marker: MarkerStatus;
  /** Whether the verified marker could be kept in this browser session (it never survives a restart). */
  readonly persistence: WriteResult | undefined;
  /** Counts only, from the last read of the live journal. */
  readonly live: JournalInventory | undefined;
  readonly ack: AckState | 'unknown';
}

export type ExportOutcome =
  | { readonly ok: true; readonly text: string; readonly byteLength: number; readonly matchesJournal: boolean; readonly counts: { readonly count: number; readonly submitted: number }; readonly persistence: WriteResult | undefined }
  | { readonly ok: false; readonly code: FailureCode; readonly message?: MessageDescriptor };

export interface RestorePlan {
  /** Normalized backup text, kept for the journal's own import. Never logged or stored. */
  readonly text: string;
  readonly records: readonly WalletAttempt[];
  readonly backup: JournalInventory;
  readonly live: JournalInventory;
  readonly merge: MergePreview;
  readonly relation: LiveComparison;
}
export type PreviewOutcome = { readonly ok: true; readonly plan: RestorePlan } | { readonly ok: false; readonly code: FailureCode };
export type RestoreOutcome =
  | { readonly ok: true; readonly merge: MergePreview; readonly journalCoversBackup: boolean; readonly backupIsCurrent: boolean }
  | { readonly ok: false; readonly code: FailureCode };

export interface JournalBackupService {
  snapshot(): ServiceSnapshot;
  subscribe(listener: () => void): () => void;
  /** Adopt the stored marker (if its content matches the journal) and read the journal. */
  start(): Promise<void>;
  /** Re-read the journal and update freshness. Safe to call often; an older read never overrides a newer one. */
  refresh(): Promise<void>;
  exportBackup(passphrase: string): Promise<ExportOutcome>;
  previewRestore(file: unknown, passphrase: string): Promise<PreviewOutcome>;
  restore(plan: RestorePlan, passphrase: string): Promise<RestoreOutcome>;
  /** The chosen file decrypts and equals the journal: record it as a confirmed backup. */
  confirmFile(plan: RestorePlan): Promise<'verified' | 'not-current' | 'unreadable'>;
  /** Record an informed acknowledgement for this browser session (expires). */
  acknowledge(): Promise<WriteResult>;
  /** The payment safeguard decision. Never throws: any failure is a block. */
  evaluate(kind: AttemptKind, options?: { readonly lockHeld?: boolean }): Promise<SafeguardDecision>;
  /**
   * The same decision, re-taken synchronously inside the journal lock just before an attempt is written. It reads the
   * journal through `storage` and compares it with the verified backup itself, so it never relies on cached freshness
   * (another tab may have written since the last refresh), and it re-reads the clock for the acknowledgement. It
   * changes no state and notifies nobody. Never throws: any failure is a block.
   */
  evaluateLocked(kind: AttemptKind, storage: AttemptStorage): SafeguardDecision;
}

const OPERATION_ERROR = (error: unknown): boolean =>
  typeof error === 'object' && error !== null && (error as { readonly name?: unknown }).name === 'OperationError';

export function createJournalBackupService(ports: BackupPorts, policy: SafeguardPolicy = DEFAULT_POLICY): JournalBackupService {
  let backup: BackupState = INITIAL_STATE;
  let snapshot: ServiceSnapshot = { backup, health: 'unknown', marker: 'unknown', persistence: undefined, live: undefined, ack: 'unknown' };
  const listeners = new Set<() => void>();
  let refreshSeq = 0;

  const publish = (patch: Partial<Omit<ServiceSnapshot, 'backup'>> = {}, events: readonly BackupEvent[] = []): void => {
    const next = events.reduce(reduce, backup);
    const changed = next !== backup || Object.entries(patch).some(([key, value]) => snapshot[key as keyof ServiceSnapshot] !== value);
    if (!changed) return;
    backup = next;
    snapshot = { ...snapshot, ...patch, backup };
    for (const listener of [...listeners]) listener();
  };

  const busy = (): boolean => backup.phase === 'exporting' || backup.phase === 'exported-unverified' || backup.phase === 'verifying';

  const healthOf = async (): Promise<JournalHealth> => {
    try { return await ports.health(); } catch { return 'unavailable'; }
  };

  /** One observation of the journal. Only the newest observation may change freshness. */
  const observe = async (lockHeld = false): Promise<{ health: JournalHealth; live?: readonly WalletAttempt[]; fingerprint?: string }> => {
    const seq = ++refreshSeq;
    let health = await healthOf();
    let live: readonly WalletAttempt[] | undefined;
    let fp: string | undefined;
    if (health === 'readable') {
      try {
        live = await (lockHeld && ports.readLivePassive !== undefined ? ports.readLivePassive() : ports.readLive());
        fp = await fingerprint(live);
      } catch { health = 'unreadable'; live = undefined; }
    }
    if (seq === refreshSeq) {
      publish({ health, live: live === undefined ? undefined : inventory(live) }, [{ type: 'live-changed', liveFingerprint: fp }]);
    }
    return { health, ...(live === undefined ? {} : { live }), ...(fp === undefined ? {} : { fingerprint: fp }) };
  };

  const ackState = (): AckState => {
    const read = readAck(ports.ackStorage);
    return read.status === 'unavailable' ? 'unavailable' : acknowledgementState(read.status === 'present' ? { at: read.at } : undefined, ports.now());
  };

  const failExport = (code: FailureCode, message?: MessageDescriptor): ExportOutcome => {
    publish({}, [{ type: 'failed', code }]);
    return { ok: false, code, ...(message === undefined ? {} : { message }) };
  };

  const confirmRecords = async (records: readonly WalletAttempt[], via: VerifiedInfo['via']): Promise<{ info: VerifiedInfo; persistence: WriteResult }> => {
    const counts = inventory(records);
    const info: VerifiedInfo = { at: ports.now(), fingerprint: await fingerprint(records), count: counts.count, submitted: counts.submitted, via };
    return { info, persistence: writeMarker(ports.markerStorage, info) };
  };

  return {
    snapshot: () => snapshot,
    subscribe: (listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; },

    async start() {
      const marker = readMarker(ports.markerStorage);
      const seen = await observe();
      publish({ marker: marker.status, ack: ackState() }, marker.status === 'present' ? [{ type: 'marker-loaded', verified: marker.verified, liveFingerprint: seen.fingerprint }] : []);
    },

    async refresh() {
      await observe();
      publish({ ack: ackState() });
    },

    async exportBackup(passphrase) {
      if (busy()) return { ok: false, code: 'busy' };
      publish({ persistence: undefined }, [{ type: 'export-started' }]);
      const problem = ports.passphraseProblem(passphrase);
      if (problem !== undefined) return failExport('passphrase-rejected', problem);
      const health = await healthOf();
      if (health !== 'readable') return failExport(health === 'unavailable' ? 'journal-unavailable' : 'journal-unreadable');
      let text: string;
      try { text = await ports.seal(passphrase); } catch (error) {
        return failExport(error instanceof UserFacingError ? 'journal-unreadable' : 'unknown');
      }
      const byteLength = new TextEncoder().encode(text).byteLength;
      publish({}, [{ type: 'export-built', artifact: { byteLength, builtAt: ports.now() } }]);
      publish({}, [{ type: 'verify-started' }]);
      // Independent re-import: decrypt the produced bytes with the passphrase, validate every record with the journal's
      // own validators, then compare with the journal as it is now. Nothing here writes to the journal.
      let records: readonly WalletAttempt[];
      try {
        const parsed = ports.parse(await ports.open(text, passphrase));
        const union = unionRecords(parsed.active, parsed.dismissed);
        if (union === undefined) return failExport('invalid-contents');
        records = union;
      } catch (error) {
        return failExport(OPERATION_ERROR(error) ? 'wrong-passphrase-or-modified' : classifyOpenError(error) === 'unknown' ? 'invalid-contents' : classifyOpenError(error));
      }
      let live: readonly WalletAttempt[];
      try { live = await ports.readLive(); } catch { return failExport('journal-unreadable'); }
      const matches = compareToLive(live, records) === 'equal';
      const counts = inventory(records);
      const info: VerifiedInfo = { at: ports.now(), fingerprint: await fingerprint(records), count: counts.count, submitted: counts.submitted, via: 'export' };
      const persistence = matches ? writeMarker(ports.markerStorage, info) : undefined;
      publish({ persistence, marker: matches && persistence === 'saved' ? 'present' : snapshot.marker }, [{ type: 'verify-result', verified: info, matches }]);
      return { ok: true, text, byteLength, matchesJournal: matches, counts: { count: counts.count, submitted: counts.submitted }, persistence };
    },

    async previewRestore(file, passphrase) {
      const pre = preflightBackupText(file);
      if (!pre.ok) return pre;
      const health = await healthOf();
      if (health !== 'readable') return { ok: false, code: health === 'unavailable' ? 'journal-unavailable' : 'journal-unreadable' };
      let records: readonly WalletAttempt[];
      try {
        const parsed = ports.parse(await ports.open(pre.text, passphrase));
        const union = unionRecords(parsed.active, parsed.dismissed);
        if (union === undefined) return { ok: false, code: 'invalid-contents' };
        records = union;
      } catch (error) {
        const code = classifyOpenError(error);
        return { ok: false, code: code === 'unknown' ? 'invalid-contents' : code };
      }
      let live: readonly WalletAttempt[];
      try { live = await ports.readLive(); } catch { return { ok: false, code: 'journal-unreadable' }; }
      return { ok: true, plan: { text: pre.text, records, backup: inventory(records), live: inventory(live), merge: previewMerge(live, records), relation: compareToLive(live, records) } };
    },

    async restore(plan, passphrase) {
      if (plan.merge.conflicts > 0) return { ok: false, code: 'merge-conflict' };
      if (!plan.merge.withinLimits) return { ok: false, code: 'capacity' };
      const health = await healthOf();
      if (health !== 'readable') return { ok: false, code: health === 'unavailable' ? 'journal-unavailable' : 'journal-unreadable' };
      try { await ports.merge(plan.text, passphrase); } catch (error) {
        return { ok: false, code: OPERATION_ERROR(error) ? 'wrong-passphrase-or-modified' : error instanceof UserFacingError ? 'journal-rejected' : 'unknown' };
      }
      let live: readonly WalletAttempt[];
      try { live = await ports.readLive(); } catch {
        publish({}, [{ type: 'live-changed', liveFingerprint: undefined }]);
        return { ok: true, merge: plan.merge, journalCoversBackup: false, backupIsCurrent: false };
      }
      const relation = compareToLive(live, plan.records);
      const covers = relation === 'equal' || relation === 'backup-behind';
      if (relation === 'equal' && !busy()) {
        const { info, persistence } = await confirmRecords(live, 'file');
        publish({ persistence, marker: persistence === 'saved' ? 'present' : snapshot.marker, live: inventory(live) }, [{ type: 'file-confirmed', verified: info }]);
      } else {
        publish({ live: inventory(live) }, [{ type: 'live-changed', liveFingerprint: await fingerprint(live) }]);
      }
      return { ok: true, merge: plan.merge, journalCoversBackup: covers, backupIsCurrent: relation === 'equal' };
    },

    async confirmFile(plan) {
      let live: readonly WalletAttempt[];
      try { live = await ports.readLive(); } catch { return 'unreadable'; }
      if (compareToLive(live, plan.records) !== 'equal' || busy()) return 'not-current';
      const { info, persistence } = await confirmRecords(live, 'file');
      publish({ persistence, marker: persistence === 'saved' ? 'present' : snapshot.marker }, [{ type: 'file-confirmed', verified: info }]);
      return 'verified';
    },

    acknowledge() {
      const result = writeAck(ports.ackStorage, ports.now());
      publish({ ack: ackState() });
      return Promise.resolve(result);
    },

    async evaluate(kind, options = {}) {
      try {
        const seen = await observe(options.lockHeld === true);
        const ack = ackState();
        publish({ ack });
        const store = seen.health;
        return evaluateSafeguards({ kind, store, backup: safeguardOf(backup), ...(backup.verified === undefined ? {} : { backupVia: backup.verified.via }), ack }, policy);
      } catch {
        return { allow: false, reason: 'journal-unreadable', waivable: false };
      }
    },

    evaluateLocked(kind, storage) {
      try {
        // Under the lock the journal was just read through `storage`, so a read that works means a readable journal; one
        // that throws is never waivable. Freshness is decided here against the journal now, not from the cached flag.
        const live = ports.readLiveLocked(storage);
        const verified = backup.verified;
        const now: BackupState = verified === undefined ? backup : { ...backup, fresh: verified.fingerprint === fingerprintSync(live) };
        return evaluateSafeguards({ kind, store: 'readable', backup: safeguardOf(now), ...(verified === undefined ? {} : { backupVia: verified.via }), ack: ackState() }, policy);
      } catch {
        return { allow: false, reason: 'journal-unreadable', waivable: false };
      }
    },
  };
}
