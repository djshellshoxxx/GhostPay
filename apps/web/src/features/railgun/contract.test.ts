// @vitest-environment node
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, expectTypeOf, it, vi } from 'vitest';
import * as contract from './contract';
import { ACTION_PHASES, MAX_WORD_ATTEMPTS, PANELS, PHASE_KEYS, PHASE_PANEL, SEED_WORD_COUNT, type ActionName, type PhaseKey, type RailgunController, type ViewSnapshot } from './contract';
import { FAKE_PASSPHRASE, FAKE_WORDS, OTHER_PAYMENT, createFakeController, loadFakeSnapshots, type FakeSnapshots } from './controller.testutil';
import { BANNED_COPY } from './ui/fixtures.testutil';
import type {
  AbandonReviewProps, AuthorizationProps, BackupStatusProps, EligibilityProps, FeeDisclosureProps, JournalLossReviewProps, LocalStateProps, PossiblyPaidReviewProps, ProgressProps, ProviderEntryProps, ReconcileStatusProps, RecoveryChecklistProps, RestoreReportProps,
  SettlementErrorProps, TransactionStatusProps, UnreadableRecordsProps,
} from './ui/types';

let s: FakeSnapshots;
let all: (readonly [string, ViewSnapshot])[];
beforeAll(async () => {
  s = await loadFakeSnapshots();
  all = [...Object.entries(s.phases), ...Object.entries(s.variants)];
});

/** Every key and string of a value, and the paths of the ones that are not frozen or not plain data. */
function walk(v: unknown, path: string, out: { texts: string[]; keys: string[]; bad: string[] }): void {
  if (typeof v === 'string') out.texts.push(v);
  if (typeof v === 'function' || v instanceof Uint8Array || v instanceof ArrayBuffer) out.bad.push(`${path}: not plain data`);
  if (typeof v !== 'object' || v === null) return;
  if (!Object.isFrozen(v)) out.bad.push(`${path}: not frozen`);
  for (const [k, x] of Object.entries(v)) {
    out.keys.push(k);
    walk(x, `${path}.${k}`, out);
  }
}
const seen = (v: unknown): { texts: string[]; keys: string[]; bad: string[] } => {
  const out = { texts: [], keys: [], bad: [] };
  walk(v, 'snapshot', out);
  return out;
};

describe('RAILGUN view contract: lists', () => {
  it('names every phase once, with a known panel, and the phase list matches the panel table', () => {
    expect(new Set(PHASE_KEYS).size).toBe(PHASE_KEYS.length);
    expect([...PHASE_KEYS].sort()).toEqual(Object.keys(PHASE_PANEL).sort());
    for (const p of Object.values(PHASE_PANEL)) expect(PANELS).toContain(p);
  });

  it('allows each action in at least one known phase, and every phase that waits for the user has a way on', () => {
    for (const [name, phases] of Object.entries(ACTION_PHASES)) {
      expect(phases.length, name).toBeGreaterThan(0);
      for (const p of phases) expect(PHASE_KEYS, name).toContain(p);
    }
    const waitsForWork: readonly PhaseKey[] = ['checking', 'unlocking', 'wallet', 'reconciling', 'wiping'];
    const onward = (p: PhaseKey): string[] => Object.entries(ACTION_PHASES).filter(([n, l]) => n !== 'checkSepolia' && l.includes(p)).map(([n]) => n);
    for (const p of PHASE_KEYS) expect(onward(p).length > 0, p).toBe(!waitsForWork.includes(p));
  });

  it('exports frozen data only, no code', () => {
    for (const [name, v] of Object.entries(contract)) {
      expect(typeof v, name).not.toBe('function');
      expect(seen(v).bad, name).toEqual([]);
    }
  });
});

describe('RAILGUN view contract: fixtures', () => {
  it('has a fixture in every phase', () => {
    for (const k of PHASE_KEYS) expect(s.phases[k].phase.k).toBe(k);
  });

  it('every snapshot is deeply frozen plain data', () => {
    for (const [name, v] of all) expect(seen(v).bad, name).toEqual([]);
  });

  it('no snapshot holds a seed word, a passphrase or a key', () => {
    expect(FAKE_WORDS).toHaveLength(SEED_WORD_COUNT);
    const words = new RegExp(`\\b(${FAKE_WORDS.join('|')})\\b`, 'i');
    for (const [name, v] of all) {
      const { texts, keys } = seen(v);
      for (const t of texts) {
        expect(t, name).not.toMatch(words);
        expect(t, name).not.toContain(FAKE_PASSPHRASE);
      }
      expect(keys.filter((k) => /mnemonic|seed|secret|passphrase|private_?key|signing_?key|store_?key|^words$/i.test(k)), name).toEqual([]);
    }
    // The detector finds each kind (self-test).
    expect(seen({ a: { mnemonic: FAKE_WORDS[0] } })).toMatchObject({ keys: ['a', 'mnemonic'], texts: ['alfa'] });
    expect(seen({ a: new Uint8Array(1) }).bad.length).toBeGreaterThan(0);
  });

  it('the real ui-model accepted the synthetic data: no fixture shows its text for unreadable input', () => {
    const p = s.phases;
    expect(p.review.review).toMatchObject({ canContinue: true, blocked: null, fees: { status: 'ready' }, authorization: { blockedReason: null } });
    expect(p.review.review?.authorization.intentDigest).toBe(p.review.review?.intentDigest);
    expect(s.variants['review-fees-blocked'].review?.fees.status).toBe('blocked');
    expect(p['loss-review'].recovery?.loss?.review).toMatchObject({ kind: 'ready', allowed: true });
    expect(s.variants['loss-waiting'].recovery?.loss?.review).toMatchObject({ kind: 'waiting', allowed: false });
    expect(s.variants['loss-switched-off'].recovery?.loss?.review).toMatchObject({ kind: 'switched-off', allowed: false });
    expect(p['possibly-paid-review'].recovery?.possiblyPaid).toMatchObject({ allowed: true, needsLossAcceptance: true, consent: { possiblyPaidAcknowledged: [OTHER_PAYMENT] } });
    expect(s.variants['possibly-paid-loss-accepted'].recovery?.possiblyPaid).toMatchObject({ allowed: true, needsLossAcceptance: false });
    expect(p['possibly-paid-review'].recovery?.report?.items[0]?.acknowledgedExit).toBe('possibly-paid');
    expect(p['abandon-review'].abandon).toMatchObject({ allowed: true, payment: { intentDigest: p['abandon-review'].payment?.intentDigest } });
    expect(s.variants['abandon-blocked'].abandon?.allowed).toBe(false);
    expect(s.variants['ready-unreadable'].recovery?.unreadable?.records[0]?.action).toBe('repair');
    expect(s.variants['ready-backup-old'].recovery?.backup).toMatchObject({ status: 'too-old', blocksSpending: true });
    expect(p.ready.recovery?.checklist).toMatchObject({ canSpend: true, error: null });
    expect(p.ready.providers[0]?.selectable).toBe(true);
    for (const [name, v] of all) if (v.payment?.reconcile != null) expect(v.payment.reconcile.status, name).not.toBe('unknown');
    for (const [name, v] of all) for (const i of v.recovery?.report?.items ?? []) expect(i.outcome, name).not.toBe('unknown');
    for (const [name, v] of all) for (const t of seen(v).texts.filter((x) => x.includes(' '))) expect(t, name).not.toMatch(BANNED_COPY);
    expect(s.variants['compose-invalid'].compose?.check).toMatchObject({ selection: { ok: false }, recipient: 'not-0zk' });
    expect(p.quoting.compose?.check).toMatchObject({ selection: { ok: true }, recipient: 'ok' });
  });

  it('shows no wallet data before the words are confirmed and none while locked', () => {
    for (const k of ['seed-show', 'seed-confirm', 'locked', 'no-vault', 'unlocking', 'wiping', 'wipe-failed', 'failed'] as const) {
      expect(s.phases[k], k).toMatchObject({ wallet: null, recovery: null, payment: null, activity: [] });
    }
  });

  it('snapshot views go into the existing components without a cast', () => {
    type Recovery = NonNullable<ViewSnapshot['recovery']>;
    type Payment = NonNullable<ViewSnapshot['payment']>;
    type Review = NonNullable<ViewSnapshot['review']>;
    expectTypeOf<ViewSnapshot['providers'][number]>().toExtend<ProviderEntryProps>();
    expectTypeOf<Review['fees']>().toExtend<FeeDisclosureProps>();
    expectTypeOf<Review['authorization']>().toExtend<AuthorizationProps>();
    expectTypeOf<NonNullable<Review['eligibility']>>().toExtend<EligibilityProps>();
    expectTypeOf<NonNullable<ViewSnapshot['progress']>>().toExtend<ProgressProps>();
    expectTypeOf<NonNullable<ViewSnapshot['error']>['title']>().toExtend<SettlementErrorProps['title']>();
    expectTypeOf<NonNullable<ViewSnapshot['abandon']>>().toExtend<AbandonReviewProps>();
    expectTypeOf<Payment['status']>().toExtend<TransactionStatusProps>();
    expectTypeOf<NonNullable<Payment['reconcile']>>().toExtend<ReconcileStatusProps>();
    expectTypeOf<Recovery['checklist']>().toExtend<RecoveryChecklistProps>();
    expectTypeOf<Recovery['backup']>().toExtend<BackupStatusProps>();
    expectTypeOf<NonNullable<Recovery['local']>>().toExtend<LocalStateProps>();
    expectTypeOf<NonNullable<Recovery['report']>>().toExtend<RestoreReportProps>();
    expectTypeOf<NonNullable<Recovery['loss']>['review']>().toExtend<JournalLossReviewProps>();
    expectTypeOf<NonNullable<Recovery['possiblyPaid']>>().toExtend<PossiblyPaidReviewProps>();
    expectTypeOf<NonNullable<Recovery['unreadable']>>().toExtend<UnreadableRecordsProps>();
  });
});

describe('RAILGUN view contract: the fake controller', () => {
  it('has every action, records it, and refuses it outside its phases without a change', async () => {
    const f = await createFakeController();
    const call = (n: ActionName): unknown => (f.controller[n] as (...a: unknown[]) => unknown)({ arg: n });
    for (const n of Object.keys(ACTION_PHASES) as ActionName[]) {
      for (const k of PHASE_KEYS) {
        f.show({ ...f.snapshots.phases[k], busy: null });
        const before = f.controller.getSnapshot();
        const allowed = ACTION_PHASES[n].includes(k);
        expect(await call(n), `${n} in ${k}`).toMatchObject(allowed ? { ok: true } : { ok: false, why: 'not-allowed' });
        expect(f.actions.at(-1)).toEqual({ name: n, args: [{ arg: n }], allowed });
        expect(f.controller.getSnapshot()).toBe(before);
      }
    }
  });

  it('keeps one snapshot object until a change, and tells the subscribers once', async () => {
    const f = await createFakeController('review');
    const heard = vi.fn();
    const stop = f.controller.subscribe(heard);
    expect(f.controller.getSnapshot()).toBe(f.controller.getSnapshot());
    f.patch({ busy: 'authorize' });
    expect(heard).toHaveBeenCalledTimes(1);
    expect(Object.isFrozen(f.controller.getSnapshot())).toBe(true);
    expect(await f.controller.quote(null)).toEqual({ ok: false, why: 'not-allowed' });
    expect(await f.controller.authorize({ intentDigest: 'x', consent: {} })).toEqual({ ok: false, why: 'busy' });
    f.show('authorizing');
    expect(await f.controller.cancelWork()).toEqual({ ok: true, value: null });
    stop();
    f.show('compose');
    expect(heard).toHaveBeenCalledTimes(2);
    expect(f.listeners()).toBe(0);
  });

  it('gives the words only in seed-show, as a new array, and never after a lock', async () => {
    const f = await createFakeController('seed-show');
    const first = f.controller.revealSeed();
    expect(first).toEqual(FAKE_WORDS);
    expect(f.controller.revealSeed()).not.toBe(first);
    f.controller.lock();
    expect(f.controller.getSnapshot().phase).toEqual({ k: 'locked', error: null });
    for (const k of PHASE_KEYS.filter((p) => p !== 'seed-show')) {
      f.show(k);
      expect(f.controller.revealSeed(), k).toBeNull();
    }
  });

  it('answers as scripted, and refuses everything after dispose', async () => {
    const f = await createFakeController('seed-confirm');
    f.answer('confirmSeed', { ok: false, why: 'input', code: 'words-wrong' });
    expect(await f.controller.confirmSeed('a b')).toEqual({ ok: false, why: 'input', code: 'words-wrong' });
    f.answer('confirmSeed', () => { f.show('ready'); return { ok: true, value: null }; });
    expect(await f.controller.confirmSeed('a b')).toEqual({ ok: true, value: null });
    expect(f.controller.getSnapshot().phase.k).toBe('ready');
    expect(await f.controller.exportBackup('p')).toMatchObject({ ok: true, value: { fileName: 'ghostpay-railgun-backup.json' } });
    await f.controller.dispose();
    f.show('ready');
    expect(f.controller.startCompose('deposit')).toEqual({ ok: false, why: 'disposed' });
  });

  it('the methods that answer at once are the ones that the contract types as synchronous', async () => {
    const f = await createFakeController();
    const sync = (Object.keys(ACTION_PHASES) as ActionName[]).filter((n) => !((f.controller[n] as (...a: unknown[]) => unknown)() instanceof Promise)).sort();
    const typed: Record<{ [N in ActionName]: ReturnType<RailgunController[N]> extends Promise<unknown> ? never : N }[ActionName], true> = {
      seedWritten: true, showSeedAgain: true, recheckBackup: true, openPossiblyPaid: true, continueViewOnly: true, disconnectWallet: true, startCompose: true, openPayment: true, openAbandon: true, back: true,
    };
    expect(sync).toEqual(Object.keys(typed).sort());
    expect(s.phases['seed-confirm'].phase).toMatchObject({ attemptsLeft: MAX_WORD_ATTEMPTS });
  });
});

describe('RAILGUN view contract: test data stays in tests', () => {
  it('no app file imports the fake controller', () => {
    const source = readFileSync(fileURLToPath(new URL('./contract.ts', import.meta.url)), 'utf8');
    expect(source).not.toMatch(/from '[^']*testutil/);
    expect([...source.matchAll(/^import (?!type )/gm)]).toEqual([]);
  });
});
