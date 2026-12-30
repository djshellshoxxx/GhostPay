/**
 * Model fuzz over the class of the third-pass findings (GP-RAILGUN-01, AB2-R3 and C2V2): submit, land, reorganise, abandon,
 * export, lose the journal, get it back, restore, repair and set the wallet up again, in any order, over the real provider and
 * recovery module. Whatever happened, no landed payment is reported as failed, forgotten or given up without a warning, nothing
 * is paid twice without a question, `abandon` does not refuse what `reconcile` just offered, and the documented way out ends
 * with no open payment, a passing spend gate and a wallet that can pay.
 * Fixed seed, fixed number of runs. RAILGUN_MODEL_RUNS and RAILGUN_MODEL_SEED search deeper locally.
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { FRAGMENTS, Model, type Event } from './model.testutil.js';

const RUNS = Number(process.env['RAILGUN_MODEL_RUNS'] ?? 600);
const SEED = Number(process.env['RAILGUN_MODEL_SEED'] ?? 20_261_230);

const run = async (events: readonly Event[]): Promise<Model> => {
  const m = await Model.start();
  try {
    for (const e of events) await m.step(e);
    await m.settle();
  } catch (e) {
    throw new Error(`${(e as Error).message}\n${m.trace.join('\n')}`, { cause: e });
  }
  return m;
};

/** Histories of the findings that a run can express, and what each has to reach so that it stays meaningful. */
const LOST: readonly Event[] = [['lose', 0, 1], ['restore', 0, 1], ['wait', 0, 3], ['wait', 0, 3], ['restore-accept', 0, 7]];
const LANDED: readonly Event[] = [['pay', 0, 3], ['own', 0, 0], ['wait', 0, 3], ['late-birth', 0, 0]];
const KNOWN: readonly (readonly [id: string, history: readonly Event[], reached: readonly string[]])[] = [
  ['AB2-R3-02: repaired, then another transaction spent the notes', [['pay', 0, 0], ['repair', 0, 0], ['other', 0, 0], ['wait', 0, 3]], ['repair', 'possibly-paid']],
  ['AB2-R3-02: given up, spent by an unknown transaction, then repaired', [['pay', 0, 0], ['wait', 0, 3], ['abandon', 0, 0], ['other', 0, 0], ['repair', 0, 0]], ['repair', 'possibly-paid']],
  ['AB2-R3-02: the journal is lost and another transaction spent the notes', [['pay', 0, 0], ['other', 0, 0], ...LOST], ['possibly-paid-acknowledged']],
  ['AB2-R3-03: a foreign copy landed, left the chain and reverts', [['pay', 0, 0], ['copy', 0, 0], ['reconcile', 0, 2], ['reorg', 0, 0], ['reconcile', 0, 0], ['copy-reverts', 0, 0]], ['included', 'abandoned']],
  ['AB2-R3-04: the own deposit reverted, a copy landed, the logs cannot be read', [['pay', 0, 3], ['own-reverts', 0, 0], ['copy', 0, 0], ['wait', 0, 3], ['logs-down', 0, 0], ['reconcile', 0, 1]], ['confirmed']],
  ['C2V2-01: a loss is accepted for a payment that never left, and the journal comes back', [['crash', 0, 0], ['export', 0, 0], ...LOST, ['back', 0, 0]], ['journal-loss-accepted', 'back']],
  ['C2V2-03: a loss is accepted for a submitted payment, and the journal comes back', [['pay', 0, 0], ...LOST, ['back', 0, 0], ['restore', 0, 1]], ['journal-loss-accepted', 'back']],
  ['C2V2-04: a retry with the same note is confirmed between two exports', [['pay', 0, 0], ...LOST, ['pay', 0, 9], ['own', 0, 0], ['wait', 0, 3], ['reconcile', 0, 1]], ['notes-spent-elsewhere']],
  ['C2V2-05: a wrapped deposit landed before the journal was lost', [['pay', 0, 3], ['wrap', 0, 0], ['lose', 0, 1], ['restore', 0, 1], ['wait', 0, 3], ['wait', 0, 3], ['restore-accept', 0, 1]], ['possibly-paid-acknowledged']],
  ['C2V2-05: a deposit landed, the journal is lost, the adapter has no lookup', [['pay', 0, 3], ['own', 0, 0], ['lose', 0, 1], ['restore', 0, 1], ['wait', 0, 3], ['wait', 0, 3], ['restore-accept', 0, 41]], ['shield-search-missing', 'confirmed']],
  ['C2V2-03: a loss is accepted but not stored, and the journal comes back', [['pay', 0, 0], ...LOST.slice(0, -1), ['restore-accept', 0, 40], ['back', 0, 0], ['restore', 0, 1]], ['journal-loss-accepted', 'back']],
  ['AB2-R3-02: the user said that it may be paid, and pays again', [['pay', 0, 0], ['repair', 0, 0], ['other', 0, 0], ['wait', 0, 3], ['reconcile', 0, 0], ['abandon-told', 0, 0], ['pay', 0, 5]], ['possibly-paid', 'repeat']],
  ['AB2-R3-02: wrapped, included, then repaired', [['pay', 0, 0], ['wrap', 0, 0], ['reconcile', 0, 3], ['export', 0, 0], ['repair', 0, 0]], ['repair', 'included']],
  ['R3SR-V2-01: the creation block is too late, with no activity recorded', [...LANDED, ['repair', 0, 0], ['wait', 0, 3], ['abandon', 0, 0]], ['repair', 'confirmed']],
  ['R3SR-V2-01: the same, with notes received and a payment included above it',
    [['pay', 0, 3], ...LOST, ...LANDED.slice(1), ['received', 0, 0], ['wait', 0, 3], ['pay', 0, 0], ['own', 0, 0], ['reconcile', 0, 1], ['export', 0, 0], ['back', 0, 0],
      ['repair', 1, 0], ['wait', 0, 3], ['abandon', 1, 0]], ['repair', 'included', 'confirmed']],
  ['R3SR-V2-03: the recorded transaction of a deposit reverts, a second one landed, the journal is lost, the adapter has no lookup',
    [['pay', 0, 3], ['copy', 0, 0], ['reconcile', 0, 2], ['reorg', 0, 0], ['reconcile', 0, 0], ['copy-reverts', 0, 0], ['export', 0, 0], ['own', 0, 0], ...LOST.slice(0, -1), ['restore-accept', 0, 41]], ['shield-search-missing', 'confirmed']],
  ['R3SR-V2-05: a foreign copy landed, left the chain and reverts in the newest block',
    [['pay', 0, 0], ['copy', 0, 0], ['reconcile', 0, 2], ['reorg', 0, 0], ['wait', 0, 3], ['copy-reverts', 0, 0], ['reconcile', 0, 0], ['abandon', 0, 0]], ['included', 'submitted', 'abandoned']],
  ['R3SR-V2-06: wrapped, included, then the journal is lost', [['pay', 0, 0], ['wrap', 0, 0], ['reconcile', 0, 3], ['export', 0, 0], ['lose', 0, 1], ['wait', 0, 3], ['restore', 0, 1]], ['included', 'restored']],
];

describe('model fuzz: no state without a way out, no double payment, no landed payment reported as failed', () => {
  it.each(KNOWN)('%s', async (_id, history, reached) => {
    expect([...(await run(history)).reached]).toEqual(expect.arrayContaining([...reached]));
  });

  it('AB2-R3 / C2V2: random histories of one wallet', async () => {
    const reached = new Set<string>();
    const history = fc.array(fc.constantFrom(...FRAGMENTS).chain((parts) => fc.nat(2).chain((who) => fc.tuple(...parts.map((p) =>
      (typeof p === 'string' ? fc.nat(59).map((n): Event => [p, who, n]) : fc.constant<Event>([p[0], who, p[1]])))))), { minLength: 1, maxLength: 12, size: 'max' });
    await fc.assert(fc.asyncProperty(history, async (fragments) => {
      for (const x of (await run(fragments.flat())).reached) reached.add(x);
    }), { numRuns: RUNS, seed: SEED });
    // the events are not all refused
    expect([...reached]).toEqual(expect.arrayContaining(['confirmed', 'failed', 'abandoned', 'repair', 'lose', 'back', 'restored', 'reconciling', 'journal-loss-accepted', 'possibly-paid', 'repeat']));
  }, 300_000);
});
