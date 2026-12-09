import fc from 'fast-check';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { checkAsync, expectDetected } from '../test/torqaKit';
import * as session from './session';

// Milestone G (fuzz) session campaign: lock/suspend/clear/generate interleavings against a revision model of the guards.
const AREA = 'session';
beforeEach(() => { session.clearSession(); });
afterEach(() => { session.clearSession(); });

type Op =
  | { readonly t: 'generate' } | { readonly t: 'suspend' } | { readonly t: 'clear' } | { readonly t: 'arm' }
  | { readonly t: 'captureVersion' } | { readonly t: 'captureActive' } | { readonly t: 'captureBackup' } | { readonly t: 'captureHolder' }
  | { readonly t: 'run'; readonly pick: number };
const opArb: fc.Arbitrary<Op> = fc.oneof(
  { weight: 1, arbitrary: fc.constant({ t: 'generate' as const }) },
  { weight: 3, arbitrary: fc.constant({ t: 'suspend' as const }) },
  { weight: 2, arbitrary: fc.constant({ t: 'clear' as const }) },
  { weight: 2, arbitrary: fc.constant({ t: 'arm' as const }) },
  { weight: 2, arbitrary: fc.constant({ t: 'captureVersion' as const }) },
  { weight: 2, arbitrary: fc.constant({ t: 'captureActive' as const }) },
  { weight: 2, arbitrary: fc.constant({ t: 'captureBackup' as const }) },
  { weight: 2, arbitrary: fc.constant({ t: 'captureHolder' as const }) },
  { weight: 6, arbitrary: fc.record({ t: fc.constant('run' as const), pick: fc.nat() }) },
);

/** Model of the documented session semantics. Every suspend/clear/generate bumps the revision; guards throw after any bump. */
function runSession(ops: readonly Op[], api: typeof session = session): string[] {
  const v: string[] = [];
  let has = false; let suspended = false; let rev = 0; let armed = false; let modelArmed = false; let notified = 0;
  const guards: { readonly kind: string; readonly rev: number; readonly run: () => void }[] = [];
  const off = api.subscribeSession(() => { notified++; });
  let expectedNotified = 0;
  const offExpiry = api.subscribeSessionExpiryCheck(() => { if (armed) { armed = false; api.suspendSession(); } });
  const modelSuspend = (): void => { rev++; suspended = has; expectedNotified++; };
  const modelExpiry = (): void => { if (modelArmed) { modelArmed = false; modelSuspend(); } };
  const attempt = (fn: () => void): boolean => { try { fn(); return true; } catch (e) { if (!(e instanceof Error) || e.name !== 'UserFacingError') v.push(`untyped error ${String(e)}`); return false; } };
  try {
    for (const op of ops) {
      if (op.t === 'generate') { api.generateSession(); has = true; suspended = false; rev++; expectedNotified++; }
      else if (op.t === 'suspend') { api.suspendSession(); modelSuspend(); }
      else if (op.t === 'clear') { api.clearSession(); has = false; suspended = false; rev++; expectedNotified++; }
      else if (op.t === 'arm') { armed = true; modelArmed = true; }
      else if (op.t === 'captureVersion') { modelExpiry(); const g = api.captureSessionVersionGuard(); guards.push({ kind: 'version', rev, run: g }); }
      else if (op.t === 'captureActive') {
        modelExpiry();
        let g: (() => void) | undefined;
        const ok = attempt(() => { g = api.captureActiveSessionVersionGuard(); });
        if (ok !== !suspended) v.push(`captureActive ${ok ? 'granted' : 'refused'} while suspended=${String(suspended)}`);
        if (ok && g !== undefined) guards.push({ kind: 'active', rev, run: g });
      } else if (op.t === 'captureBackup') {
        modelExpiry();
        let g: (() => void) | undefined;
        const ok = attempt(() => { g = api.captureSessionBackupGuard(); });
        if (ok !== has) v.push('captureBackup availability does not follow key presence');
        if (ok && g !== undefined) guards.push({ kind: 'backup', rev, run: g });
      } else if (op.t === 'captureHolder') {
        modelExpiry();
        let g: (() => void) | undefined;
        const ok = attempt(() => { g = api.captureSessionGuard(); });
        if (ok !== (has && !suspended)) v.push('captureSessionGuard (ordinary key authority) granted for absent or suspended keys');
        if (ok && g !== undefined) guards.push({ kind: 'holder', rev, run: g });
      } else if (guards.length > 0) {
        const g = guards[op.pick % guards.length]!;
        modelExpiry();
        const fresh = attempt(g.run);
        if (fresh !== (g.rev === rev)) v.push(`${g.kind} guard from revision ${g.rev} is ${fresh ? 'still valid' : 'invalid'} at revision ${rev}`);
      }
      if (api.hasSession() !== has) v.push('hasSession mismatch');
      if (api.isSessionSuspended() !== suspended) v.push('isSessionSuspended mismatch');
      if (suspended && !api.hasSession()) v.push('suspended without keys');
      if (notified !== expectedNotified) v.push(`observers notified ${notified}x, expected ${expectedNotified}x`);
    }
  } finally { off(); offExpiry(); }
  return v;
}

describe('session lock/suspend/clear interleavings', () => {
  it('guards captured before any lock, suspend, clear or replacement stop authorizing; suspended keys grant no ordinary authority', async () => {
    await checkAsync({ area: AREA, property: 'session-sequences', campaign: 'storage-session', baseRuns: 200, seedOffset: 100 }, fc.array(opArb, { minLength: 1, maxLength: 30 }), (ops) => {
      session.clearSession();
      expect(runSession(ops)).toEqual([]);
      return Promise.resolve();
    });
  });

  it('control: facades with a no-op suspend or a never-expiring active guard are flagged by the same sequences', async () => {
    expect(runSession([{ t: 'generate' }, { t: 'captureActive' }, { t: 'suspend' }, { t: 'run', pick: 0 }, { t: 'captureActive' }])).toEqual([]);
    const noopSuspend = { ...session, suspendSession: (): void => undefined };
    const eternalGuard = { ...session, captureActiveSessionVersionGuard: (): (() => void) => () => undefined };
    const grantsWhenSuspended = { ...session, captureSessionGuard: (): (() => void) => () => undefined };
    for (const bad of [noopSuspend, eternalGuard, grantsWhenSuspended]) {
      await expectDetected(fc.array(opArb, { minLength: 1, maxLength: 20 }), (ops) => { session.clearSession(); const v = runSession(ops, bad); if (v.length > 0) throw new Error(v[0]); });
    }
  });
});
