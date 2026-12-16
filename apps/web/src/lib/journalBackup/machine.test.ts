import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { INITIAL_STATE, reduce, safeguardOf, statusOf, type BackupEvent, type BackupState, type VerifiedInfo } from './machine';

const info = (fingerprint: string, via: VerifiedInfo['via'] = 'export'): VerifiedInfo => ({ at: 10, fingerprint, count: 2, submitted: 1, via });
const run = (events: readonly BackupEvent[], from: BackupState = INITIAL_STATE): BackupState => events.reduce(reduce, from);
const built: BackupEvent = { type: 'export-built', artifact: { byteLength: 400, builtAt: 5 } };

describe('backup state machine', () => {
  it('starts with no known backup', () => {
    expect(statusOf(INITIAL_STATE)).toBe('none');
    expect(safeguardOf(INITIAL_STATE)).toBe('none');
  });

  it('exports, then reports exported-unverified until the re-import comparison matched', () => {
    const exporting = run([{ type: 'export-started' }]);
    expect(statusOf(exporting)).toBe('exporting');
    const buildt = run([built], exporting);
    expect(statusOf(buildt)).toBe('exported-unverified');
    expect(safeguardOf(buildt)).toBe('exported-unverified');
    const verifying = run([{ type: 'verify-started' }], buildt);
    expect(statusOf(verifying)).toBe('verifying');
    expect(safeguardOf(verifying)).toBe('exported-unverified');
    const verified = run([{ type: 'verify-result', verified: info('aa'), matches: true }], verifying);
    expect(statusOf(verified)).toBe('verified');
    expect(safeguardOf(verified)).toBe('verified-fresh');
    expect(verified.artifact).toEqual({ byteLength: 400, builtAt: 5 });
  });

  it('becomes stale after any later journal change and fresh again only for identical content', () => {
    const verified = run([{ type: 'export-started' }, built, { type: 'verify-started' }, { type: 'verify-result', verified: info('aa'), matches: true }]);
    const stale = run([{ type: 'live-changed', liveFingerprint: 'bb' }], verified);
    expect(statusOf(stale)).toBe('stale');
    expect(safeguardOf(stale)).toBe('verified-stale');
    expect(statusOf(run([{ type: 'live-changed', liveFingerprint: 'aa' }], stale))).toBe('verified');
  });

  it('treats an unreadable journal as not fresh', () => {
    const verified = run([{ type: 'marker-loaded', verified: info('aa'), liveFingerprint: 'aa' }]);
    expect(statusOf(verified)).toBe('verified');
    expect(statusOf(run([{ type: 'live-changed', liveFingerprint: undefined }], verified))).toBe('stale');
  });

  it('reports stale when the journal changed between building and verifying the export', () => {
    const state = run([{ type: 'export-started' }, built, { type: 'verify-started' }, { type: 'verify-result', verified: info('aa'), matches: false }]);
    expect(statusOf(state)).toBe('stale');
    expect(safeguardOf(state)).toBe('verified-stale');
  });

  it('keeps an earlier verified backup when a later export fails, and reports the failure', () => {
    const verified = run([{ type: 'marker-loaded', verified: info('aa'), liveFingerprint: 'aa' }]);
    const failed = run([{ type: 'export-started' }, { type: 'failed', code: 'wrong-passphrase-or-modified' }], verified);
    expect(statusOf(failed)).toBe('failed');
    expect(failed.failure).toBe('wrong-passphrase-or-modified');
    expect(safeguardOf(failed)).toBe('verified-fresh');
    expect(failed.artifact).toBeUndefined();
  });

  it('after a restart nothing is known: no marker means no verified backup', () => {
    const state = run([{ type: 'marker-loaded', verified: undefined, liveFingerprint: 'aa' }]);
    expect(statusOf(state)).toBe('none');
    expect(safeguardOf(state)).toBe('none');
  });

  it('a marker whose journal differs loads as stale', () => {
    expect(statusOf(run([{ type: 'marker-loaded', verified: info('aa'), liveFingerprint: 'bb' }]))).toBe('stale');
  });

  it('a file the user chose and that matched the journal is a verified backup', () => {
    const state = run([{ type: 'file-confirmed', verified: info('aa', 'file') }]);
    expect(statusOf(state)).toBe('verified');
    expect(state.verified?.via).toBe('file');
  });

  it('ignores events that are illegal in the current phase', () => {
    const exporting = run([{ type: 'export-started' }]);
    expect(reduce(exporting, { type: 'export-started' })).toBe(exporting);
    expect(reduce(exporting, { type: 'verify-started' })).toBe(exporting);
    expect(reduce(exporting, { type: 'verify-result', verified: info('aa'), matches: true })).toBe(exporting);
    expect(reduce(INITIAL_STATE, built)).toBe(INITIAL_STATE);
    expect(reduce(INITIAL_STATE, { type: 'verify-started' })).toBe(INITIAL_STATE);
    expect(reduce(INITIAL_STATE, { type: 'verify-result', verified: info('aa'), matches: true })).toBe(INITIAL_STATE);
    const buildt = run([{ type: 'export-started' }, built]);
    expect(reduce(buildt, { type: 'file-confirmed', verified: info('aa', 'file') })).toBe(buildt);
    expect(reduce(buildt, { type: 'export-started' })).toBe(buildt);
  });

  it('reset returns to the initial state', () => {
    expect(run([{ type: 'export-started' }, { type: 'reset' }])).toEqual(INITIAL_STATE);
  });
});

const fingerprints = fc.constantFrom('aa', 'bb', 'cc');
const eventArb: fc.Arbitrary<BackupEvent> = fc.oneof(
  fc.record({ type: fc.constant('marker-loaded' as const), verified: fc.option(fingerprints.map((f) => info(f)), { nil: undefined }), liveFingerprint: fc.option(fingerprints, { nil: undefined }) }),
  fc.record({ type: fc.constant('live-changed' as const), liveFingerprint: fc.option(fingerprints, { nil: undefined }) }),
  fc.constant<BackupEvent>({ type: 'export-started' }),
  fc.constant<BackupEvent>(built),
  fc.constant<BackupEvent>({ type: 'verify-started' }),
  fc.record({ type: fc.constant('verify-result' as const), verified: fingerprints.map((f) => info(f)), matches: fc.boolean() }),
  fc.constantFrom<BackupEvent>({ type: 'failed', code: 'journal-unavailable' }, { type: 'failed', code: 'wrong-passphrase-or-modified' }),
  fingerprints.map((f): BackupEvent => ({ type: 'file-confirmed', verified: info(f, 'file') })),
  fc.constant<BackupEvent>({ type: 'reset' }),
);

describe('backup state machine properties', () => {
  it('only a matching comparison, a loaded marker or a confirmed file can make a backup verified and fresh', () => {
    fc.assert(fc.property(fc.array(eventArb, { maxLength: 25 }), (events) => {
      let state = INITIAL_STATE;
      for (const event of events) {
        const next = reduce(state, event);
        if (statusOf(next) === 'verified' && statusOf(state) !== 'verified') {
          // Entering `verified` is only possible through these events.
          expect(['marker-loaded', 'live-changed', 'verify-result', 'file-confirmed']).toContain(event.type);
          if (event.type === 'verify-result') expect(event.matches).toBe(true);
          if (event.type === 'live-changed') expect(event.liveFingerprint).toBe(next.verified?.fingerprint);
          if (event.type === 'marker-loaded') expect(event.liveFingerprint).toBe(event.verified?.fingerprint);
        }
        // Building an export is never verification.
        if (event.type === 'export-built') expect(next.verified).toBe(state.verified);
        // Verified status always rests on a recorded fingerprint and a fresh flag.
        if (statusOf(next) === 'verified') { expect(next.verified).toBeDefined(); expect(next.fresh).toBe(true); }
        // The gate input follows the same facts.
        expect(safeguardOf(next) === 'verified-fresh').toBe(next.verified !== undefined && next.fresh);
        state = next;
      }
    }), { numRuns: 1000 });
  });

  it('a journal that differs from the verified content is never fresh', () => {
    fc.assert(fc.property(fc.array(eventArb, { maxLength: 25 }), fingerprints, (events, live) => {
      const state = reduce(events.reduce(reduce, INITIAL_STATE), { type: 'live-changed', liveFingerprint: live });
      if (state.verified !== undefined) expect(state.fresh).toBe(state.verified.fingerprint === live);
    }), { numRuns: 500 });
  });
});
