import type { BackupSafeguardState } from './policy';
import type { ArtifactInfo, FailureCode, VerifiedInfo } from './types';

export type { ArtifactInfo, VerifiedInfo } from './types';

/**
 * Pure state of the payer-journal backup flow. `verified` only ever comes from a matching in-memory re-import, a stored
 * marker reloaded for the same journal content, or a saved file the user chose that matched; building an export or
 * starting a download never sets it. After a restart no marker survives and the state is `none`: freshness is unknown.
 */
export interface BackupState {
  readonly phase: 'idle' | 'exporting' | 'exported-unverified' | 'verifying' | 'failed';
  /** The newest backup content known to decrypt and compare equal to the journal at some point in this session. */
  readonly verified?: VerifiedInfo;
  /** `verified` content equals the journal as last observed. False when the journal changed or cannot be read. */
  readonly fresh: boolean;
  readonly artifact?: ArtifactInfo;
  readonly failure?: FailureCode;
}

export type BackupStatus = 'none' | 'exporting' | 'exported-unverified' | 'verifying' | 'verified' | 'stale' | 'failed';

export type BackupEvent =
  | { readonly type: 'marker-loaded'; readonly verified: VerifiedInfo | undefined; readonly liveFingerprint: string | undefined }
  | { readonly type: 'live-changed'; readonly liveFingerprint: string | undefined }
  | { readonly type: 'export-started' }
  | { readonly type: 'export-built'; readonly artifact: ArtifactInfo }
  | { readonly type: 'verify-started' }
  | { readonly type: 'verify-result'; readonly verified: VerifiedInfo; readonly matches: boolean }
  | { readonly type: 'failed'; readonly code: FailureCode }
  | { readonly type: 'file-confirmed'; readonly verified: VerifiedInfo }
  | { readonly type: 'reset' };

export const INITIAL_STATE: BackupState = Object.freeze({ phase: 'idle', fresh: false });

export function statusOf(state: BackupState): BackupStatus {
  if (state.phase === 'exporting' || state.phase === 'exported-unverified' || state.phase === 'verifying' || state.phase === 'failed') return state.phase;
  if (state.verified === undefined) return 'none';
  return state.fresh ? 'verified' : 'stale';
}

/** The backup input of the payment safeguard policy. */
export function safeguardOf(state: BackupState): BackupSafeguardState {
  if (state.verified !== undefined) return state.fresh ? 'verified-fresh' : 'verified-stale';
  return state.phase === 'exported-unverified' || state.phase === 'verifying' ? 'exported-unverified' : 'none';
}

const busy = (state: BackupState): boolean => state.phase === 'exporting' || state.phase === 'exported-unverified' || state.phase === 'verifying';

export function reduce(state: BackupState, event: BackupEvent): BackupState {
  switch (event.type) {
    case 'marker-loaded':
      // Only a fresh page may adopt a stored marker; it never overrides what this session verified.
      if (state.verified !== undefined || busy(state) || event.verified === undefined) return state;
      return { ...state, verified: event.verified, fresh: event.liveFingerprint === event.verified.fingerprint };
    case 'live-changed': {
      if (state.verified === undefined) return state;
      const fresh = event.liveFingerprint !== undefined && event.liveFingerprint === state.verified.fingerprint;
      return fresh === state.fresh ? state : { ...state, fresh };
    }
    case 'export-started':
      return state.phase === 'idle' || state.phase === 'failed'
        ? { phase: 'exporting', fresh: state.fresh, ...(state.verified === undefined ? {} : { verified: state.verified }) }
        : state;
    case 'export-built':
      return state.phase === 'exporting' ? { ...state, phase: 'exported-unverified', artifact: event.artifact } : state;
    case 'verify-started':
      return state.phase === 'exported-unverified' ? { ...state, phase: 'verifying' } : state;
    case 'verify-result':
      return state.phase === 'verifying' ? { ...state, phase: 'idle', verified: event.verified, fresh: event.matches } : state;
    case 'failed': {
      if (state.phase !== 'exporting' && state.phase !== 'verifying' && state.phase !== 'exported-unverified') return state;
      return { phase: 'failed', fresh: state.fresh, failure: event.code, ...(state.verified === undefined ? {} : { verified: state.verified }) };
    }
    case 'file-confirmed':
      return state.phase === 'idle' || state.phase === 'failed'
        ? { phase: 'idle', verified: event.verified, fresh: true }
        : state;
    case 'reset':
      return INITIAL_STATE;
  }
}
